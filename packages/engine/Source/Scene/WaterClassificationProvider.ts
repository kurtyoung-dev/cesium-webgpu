/**
 * A water classification provider augments the terrain provider's per-tile
 * water mask with a supplementary client-side water dataset. Concrete
 * implementations: {@link LakeWaterClassificationProvider} (Natural Earth 1:10m
 * lakes), {@link GlobalCoastlineWaterClassificationProvider} (vector coastline),
 * {@link RiverWaterClassificationProvider} (river centerlines),
 * {@link CompositeWaterClassificationProvider} (combines the others plus the
 * bathymetry prior and user regions) and two experimental tile-streaming
 * providers ({@link PMTilesWaterAndBathymetryProvider},
 * {@link CloudTiledWaterAndBathymetryProvider}).
 *
 * The lake provider composites Natural Earth 1:10m lake polygons (public
 * domain) over the provider mask so large inland lakes — the Great Lakes,
 * Great Salt Lake, Baikal, Victoria and so on — get the animated water-mask
 * effect that Cesium World Terrain's ocean-only mask denies them.
 *
 * Natural Earth classes the Caspian Sea as ocean, so it is absent from the
 * lakes files and `lakeWaterMask` does not add it. The largest bundled bodies
 * are Baikal, the Great Lakes, Great Bear, Great Slave, Winnipeg, Tanganyika,
 * Victoria and Balkhash.
 *
 * The seam is renderer-agnostic by construction: it operates on the CPU-side
 * mask bytes inside the single upload point both backends share
 * (`GlobeSurfaceTile.js` → `createWaterMaskTextureIfNeeded`), so WebGL and
 * WebGPU consume identical texels. It sits behind the opt-in
 * `globe.lakeWaterMask` flag, which defaults off.
 *
 * Providers backed by finer datasets, such as the ~30 m public-domain SRTMSWBD
 * raster, can be added behind the same interface.
 */

import {
  GlobalCoastlineWaterClassificationProvider,
  applyCoastalSignedDistanceField,
} from "./GlobalCoastlineWaterClassificationProvider.js";
import { getGlobalBundledBathymetryTensor } from "./BathymetryTensorMap.js";
import {
  LakeWaterClassificationProvider,
  MAGIC_LWM1,
  MAGIC_LWM2,
  getPaddedLakeScratchBytes,
  rasterizePolygon,
  type LakePolygon,
} from "./LakeWaterClassificationProvider.js";
import {
  DEFAULT_EXPANDED_SIZE,
  MAGIC_NE1R,
  RiverWaterClassificationProvider,
  SpatialBoundingGridIndex,
  rasterizeRiverPolyline,
  type RiverPolyline,
} from "./RiverWaterClassificationProvider.js";
import {
  PMTilesWaterAndBathymetryProvider,
  type PMTilesHydrographyTileEntry,
} from "./PMTilesWaterAndBathymetryProvider.js";
import {
  CloudTiledWaterAndBathymetryProvider,
  MAGIC_CWT1,
  type CWT1DirectoryEntry,
  type DecodedCWT1Cell,
} from "./CloudTiledWaterAndBathymetryProvider.js";

/**
 * Minimal structural shape of a geographic rectangle in RADIANS —
 * matches `Core/Rectangle` without needing its (untyped) import.
 */
export interface GeographicRectangle {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * The Phase-1 water classification seam. Implementations rasterize
 * supplementary water coverage into a tile's water-mask texels.
 */
export interface WaterClassificationProvider {
  /** True once the backing dataset is decoded and usable. */
  readonly ready: boolean;

  /**
   * Optional monotonically increasing counter incremented whenever async
   * tiles decode or regional overrides invalidate cached masks, allowing
   * loaded globe tiles to upgrade pending or stale water masks.
   */
  readonly epoch?: number;

  /**
   * Fast bounding-box test: does any supplementary water body intersect
   * the tile rectangle (radians)? Used to keep the all-land 1-byte
   * fast path for the (vast majority of) tiles with no lake.
   */
  intersectsRectangle(rectangle: GeographicRectangle): boolean;

  /**
   * OR-composite supplementary water coverage over the terrain
   * provider's mask for the tile rectangle. The input is never mutated,
   * because the provider mask may be shared with, or upsampled into,
   * other tiles. Returns a new combined mask, or `undefined` when the
   * composite would change nothing, in which case the caller keeps the
   * original mask and its fast paths.
   *
   * A 1-byte all-land mask expands to `expandedSize`² when a lake
   * intersects; an N×N provider mask keeps its resolution.
   */
  augmentWaterMask(
    providerMask: Uint8Array | Uint8ClampedArray,
    rectangle: GeographicRectangle,
    expandedSize?: number,
  ): Uint8Array | undefined;

  /**
   * Generates a base water mask for a tile that does not possess one
   * (e.g., EllipsoidTerrainProvider or terrain without baked water masks).
   *
   * @param rectangle Geographic tile bounds in radians.
   * @param size Mask dimension (width and height), default 256.
   * @returns Generated 1-byte or size×size mask, or `undefined` when async tile data is still pending.
   */
  generateWaterMask?(
    rectangle: GeographicRectangle,
    size?: number,
  ): Uint8Array | undefined;

  loadWasm?(glueUrl?: string): Promise<boolean>;
}

export interface WaterMaskWithHydroData extends Uint8Array {
  /**
   * Optional packed RGBA8 hydrography metadata (`size * size * 4` bytes).
   * Every producer must maintain `rgbaHydroData[i * 4] === mask[i]` (red
   * channel equals the luminance water-coverage byte) so WebGL's
   * `PixelFormat.LUMINANCE` sampler and WebGPU's `rgba8unorm.r` / `r8unorm.r`
   * samplers read identical water coverage at every texel.
   */
  _rgbaHydroData?: Uint8Array;
  _hasOceanWater?: boolean;
}

const MAX_COMPOSITE_TILE_CACHE = 1024;
/**
 * Upper bound on composite cache bytes. An entry is a mask plus its optional
 * rgba hydro data (up to 64 KiB + 256 KiB at 256x256), so the count bound alone
 * would allow about 330 MB.
 */
const MAX_COMPOSITE_TILE_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * A composite water classification provider that coordinates multiple
 * water datasets (e.g. global ocean coastlines and inland lakes) into a
 * unified water mask without data conflicts or duplication.
 */
function makeCompositeTileCacheKey(
  rect: GeographicRectangle,
  size: number,
): string {
  return `${size}:${rect.west.toFixed(10)}:${rect.south.toFixed(10)}:${rect.east.toFixed(10)}:${rect.north.toFixed(10)}`;
}

function mapWaterTypeStringToCode(waterType: string | undefined): number {
  switch (String(waterType ?? "").toUpperCase()) {
    case "OCEAN":
    case "SEA":
      return 0;
    case "DEEP_GLACIAL_LAKE":
      return 2;
    case "ANCIENT_RIFT_LAKE":
      return 3;
    case "HYPERSALINE_LAKE":
      return 4;
    case "SWAMP":
    case "WETLAND":
    case "BLACKWATER_RIVER":
    case "ESTUARY":
      return 6;
    case "RIVER_AREA":
    case "RIVER_LINE":
      return 9;
    default:
      return 1;
  }
}

export interface BathymetryGridSource {
  width: number;
  height: number;
  bathymetryBytes: Uint8Array;
  west?: number;
  south?: number;
  east?: number;
  north?: number;
}

export interface WaterRegionOverrideItem {
  west: number;
  south: number;
  east: number;
  north: number;
  waterType?: string;
  jerlovType?: number;
  maxDepthMeters?: number;
  /**
   * When true, overrides optical and bathymetric metadata only on texels that
   * already carry positive water coverage (`mask[i] > 0`), leaving dry land
   * (`mask[i] === 0`) untouched. Defaults to false (paints synthetic water).
   */
  preserveLandMask?: boolean;
}

export interface WaterRegionOverrideCollection {
  readonly length?: number;
  /**
   * Monotonically increasing edit counter bumped by add, remove, clear and
   * in-place edits. When present it is the whole cache-invalidation signature.
   */
  readonly version?: number;
  readonly _regions?: WaterRegionOverrideItem[];
  query?(lonRad: number, latRad: number): WaterRegionOverrideItem | undefined;
}

/** @internal */
export function computeWaterRegionsSignature(
  regions: WaterRegionOverrideCollection | undefined,
): string {
  if (regions === undefined) {
    return "";
  }
  const list = regions._regions;
  const count = Array.isArray(list) ? list.length : 0;
  if (typeof regions.version === "number") {
    return `v${regions.version}:${count}`;
  }
  if (!Array.isArray(list) || count === 0) {
    return "";
  }
  // No version counter: fall back to every region's bounds and attributes, so
  // an edit anywhere in the list (not only the first or last entry) is seen.
  let signature = `${count}`;
  for (let i = 0; i < count; i++) {
    const r = list[i];
    signature += `|${r.west}:${r.south}:${r.east}:${r.north}:${r.waterType ?? ""}:${r.jerlovType ?? ""}:${r.maxDepthMeters ?? ""}:${r.preserveLandMask === true ? 1 : 0}`;
  }
  return signature;
}

function cachedMaskBytes(mask: Uint8Array): number {
  return (
    mask.byteLength +
    ((mask as WaterMaskWithHydroData)._rgbaHydroData?.byteLength ?? 0)
  );
}

const _scratchBathyColMap = new Int32Array(256);

export class CompositeWaterClassificationProvider implements WaterClassificationProvider {
  private _providers: WaterClassificationProvider[];
  private _tileCache = new Map<string, Uint8Array>();
  private _tileCacheBytes = 0;
  private _bathymetryTensor?: BathymetryGridSource;
  private _waterRegions?: WaterRegionOverrideCollection;
  private _waterRegionsSignature = "";
  private _epoch = 0;
  private _lastSubProvidersEpoch = 0;

  constructor(
    providers: (WaterClassificationProvider | undefined)[],
    options?: {
      bathymetryTensor?: BathymetryGridSource;
      waterRegions?: WaterRegionOverrideCollection;
    },
  ) {
    this._providers = providers.filter(
      (p): p is WaterClassificationProvider => p !== undefined && p !== null,
    );
    this._bathymetryTensor = options?.bathymetryTensor;
    this._waterRegions = options?.waterRegions;
    this._waterRegionsSignature = computeWaterRegionsSignature(
      options?.waterRegions,
    );
    this._lastSubProvidersEpoch = this._computeSubProvidersEpoch();
  }

  get providers(): WaterClassificationProvider[] {
    return this._providers;
  }

  get bathymetryTensor(): BathymetryGridSource | undefined {
    return this._bathymetryTensor ?? getGlobalBundledBathymetryTensor();
  }

  setBathymetryTensor(tensor: BathymetryGridSource | undefined): void {
    if (this._bathymetryTensor !== tensor) {
      this._bathymetryTensor = tensor;
      this._clearTileCache();
    }
  }

  setWaterRegions(regions: WaterRegionOverrideCollection | undefined): void {
    this._waterRegions = regions;
    this._refreshRegionsSignature();
  }

  private _clearTileCache(): void {
    this._tileCache.clear();
    this._tileCacheBytes = 0;
    this._epoch++;
  }

  /**
   * Aggregates the `epoch` counters of all sub-providers so async tile
   * decodes invalidate stale composite cache entries and advance `epoch`.
   */
  private _computeSubProvidersEpoch(): number {
    let sum = 0;
    for (let i = 0; i < this._providers.length; i++) {
      sum += this._providers[i].epoch ?? 0;
    }
    return sum;
  }

  private _syncSubProvidersEpoch(): void {
    const subEpoch = this._computeSubProvidersEpoch();
    if (subEpoch !== this._lastSubProvidersEpoch) {
      this._lastSubProvidersEpoch = subEpoch;
      this._clearTileCache();
    }
  }

  /**
   * Re-reads the regions signature and drops the tile cache when it changed.
   * Called on every tile request, so an edit made after `setWaterRegions` is
   * seen by the next tile (O(1) when the collection carries a `version`).
   */
  private _refreshRegionsSignature(): void {
    const nextSig = computeWaterRegionsSignature(this._waterRegions);
    if (this._waterRegionsSignature !== nextSig) {
      this._waterRegionsSignature = nextSig;
      this._clearTileCache();
    }
  }

  private _cacheStore(key: string, mask: Uint8Array): void {
    const bytes = cachedMaskBytes(mask);
    const replaced = this._tileCache.get(key);
    if (replaced !== undefined) {
      this._tileCache.delete(key);
      this._tileCacheBytes -= cachedMaskBytes(replaced);
    }
    while (
      this._tileCache.size > 0 &&
      (this._tileCache.size >= MAX_COMPOSITE_TILE_CACHE ||
        this._tileCacheBytes + bytes > MAX_COMPOSITE_TILE_CACHE_BYTES)
    ) {
      const oldestKey = this._tileCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this._tileCacheBytes -= cachedMaskBytes(this._tileCache.get(oldestKey)!);
      this._tileCache.delete(oldestKey);
    }
    this._tileCache.set(key, mask);
    this._tileCacheBytes += bytes;
  }

  get ready(): boolean {
    return this._providers.length > 0 && this._providers.every((p) => p.ready);
  }

  get epoch(): number {
    this._refreshRegionsSignature();
    this._syncSubProvidersEpoch();
    return this._epoch;
  }

  get cachedTileCount(): number {
    return this._tileCache.size;
  }

  /** Bytes held by the tile cache (masks plus rgba hydro data). */
  get cachedTileBytes(): number {
    return this._tileCacheBytes;
  }

  intersectsRectangle(rectangle: GeographicRectangle): boolean {
    const regionsColl = this._waterRegions as
      | (typeof this._waterRegions & {
          intersectsRectangle?: (rect: GeographicRectangle) => boolean;
        })
      | undefined;
    if (typeof regionsColl?.intersectsRectangle === "function") {
      if (regionsColl.intersectsRectangle(rectangle)) {
        return true;
      }
    } else {
      const regions = this._waterRegions?._regions;
      if (Array.isArray(regions)) {
        for (let i = 0; i < regions.length; i++) {
          const reg = regions[i];
          if (rectangle.north < reg.south || rectangle.south > reg.north) {
            continue;
          }
          const lonHit =
            reg.west <= reg.east
              ? rectangle.east >= reg.west && rectangle.west <= reg.east
              : (rectangle.east >= reg.west && rectangle.west <= Math.PI) ||
                (rectangle.east >= -Math.PI && rectangle.west <= reg.east);
          if (lonHit) {
            return true;
          }
        }
      }
    }
    for (let i = 0; i < this._providers.length; i++) {
      if (this._providers[i].intersectsRectangle(rectangle)) {
        return true;
      }
    }
    return false;
  }

  private _applyBathymetryAndRegionMetadata(
    mask: Uint8Array,
    rectangle: GeographicRectangle,
    size: number,
  ): Uint8Array {
    const tensor = this.bathymetryTensor;
    const regionsColl = this._waterRegions as
      | (typeof this._waterRegions & {
          queryRectangle?: (
            rect: GeographicRectangle,
          ) => WaterRegionOverrideItem[];
        })
      | undefined;
    let overlappingRegions: WaterRegionOverrideItem[] = [];
    if (typeof regionsColl?.queryRectangle === "function") {
      overlappingRegions = regionsColl.queryRectangle(rectangle);
    } else {
      const regionsList = this._waterRegions?._regions;
      if (Array.isArray(regionsList)) {
        for (let i = 0; i < regionsList.length; i++) {
          const reg = regionsList[i];
          if (rectangle.north < reg.south || rectangle.south > reg.north) {
            continue;
          }
          if (reg.west <= reg.east) {
            if (rectangle.east >= reg.west && rectangle.west <= reg.east) {
              overlappingRegions.push(reg);
            }
          } else {
            if (rectangle.east >= reg.west && rectangle.west <= Math.PI) {
              overlappingRegions.push({ ...reg, east: Math.PI });
            }
            if (rectangle.east >= -Math.PI && rectangle.west <= reg.east) {
              overlappingRegions.push({ ...reg, west: -Math.PI });
            }
          }
        }
      }
    }

    if (!tensor && overlappingRegions.length === 0) {
      return mask;
    }

    const hydroMask = mask as WaterMaskWithHydroData;

    // 1-byte pure land or pure open-ocean tile with no regional override stays 1-byte
    // so GlobeSurfaceTile takes its all-land path (no texture) or reuses the shared
    // allWaterTexture, without allocating per-tile GPU textures during quadtree zoom traversal.
    if (mask.length === 1 && overlappingRegions.length === 0) {
      return mask;
    }
    if (
      mask.length === 1 &&
      mask[0] === 0 &&
      overlappingRegions.length > 0 &&
      overlappingRegions.every((r) => r.preserveLandMask === true)
    ) {
      return mask;
    }

    // Pure coastline SDF mask with no lakes, coral reefs, rivers, or regional overrides
    // stays 1-channel Uint8Array (4x smaller GPU upload, zero 65,536-texel JS loop).
    if (
      overlappingRegions.length === 0 &&
      hydroMask._rgbaHydroData === undefined
    ) {
      return mask;
    }

    // Expand 1-byte mask if overlapping regions exist
    const actualSize =
      mask.length === 1 ? size : Math.round(Math.sqrt(mask.length));
    // Copy-on-write: `mask` can be a sub-provider's cached tile or the terrain
    // provider's own mask, both shared. Everything below writes into `out` and
    // `rgba`, never into `mask`, and never attaches hydro data to `mask`.
    let out: WaterMaskWithHydroData;
    let prevRgba: Uint8Array | undefined;
    if (mask.length === 1) {
      out = new Uint8Array(actualSize * actualSize);
      if (mask[0] !== 0) {
        out.fill(mask[0]);
      }
    } else {
      out = new Uint8Array(mask);
      out._hasOceanWater = hydroMask._hasOceanWater;
      prevRgba = hydroMask._rgbaHydroData;
    }

    let rgba: Uint8Array;
    if (
      prevRgba !== undefined &&
      prevRgba.length === actualSize * actualSize * 4
    ) {
      rgba = new Uint8Array(prevRgba);
    } else {
      rgba = new Uint8Array(actualSize * actualSize * 4);
      for (let i = 0; i < actualSize * actualSize; i++) {
        const o4 = i * 4;
        rgba[o4] = out[i];
        rgba[o4 + 1] = 0;
        rgba[o4 + 2] = 128;
        rgba[o4 + 3] = 125;
      }
    }
    out._rgbaHydroData = rgba;

    const dLon = (rectangle.east - rectangle.west) / actualSize;
    const dLat = (rectangle.north - rectangle.south) / actualSize;

    // Populate Ocean / Shelf bathymetry on water pixels with hydroTypeCode == 0
    if (
      tensor &&
      !(mask.length === 1 && mask[0] === 0) &&
      out._hasOceanWater !== false
    ) {
      const tw = tensor.width;
      const th = tensor.height;
      const tWest = tensor.west ?? -Math.PI;
      const tEast = tensor.east ?? Math.PI;
      const tSouth = tensor.south ?? -Math.PI * 0.5;
      const tNorth = tensor.north ?? Math.PI * 0.5;
      const tLonSpan = Math.max(tEast - tWest, 1e-9);
      const tLatSpan = Math.max(tNorth - tSouth, 1e-9);
      const tBytes = tensor.bathymetryBytes;
      const colMap =
        actualSize <= _scratchBathyColMap.length
          ? _scratchBathyColMap
          : new Int32Array(actualSize);
      const isGlobalLon = tLonSpan >= Math.PI * 2.0 - 1.0e-6;
      for (let c = 0; c < actualSize; c++) {
        const lon = rectangle.west + (c + 0.5) * dLon;
        const relLon = isGlobalLon
          ? (((lon - tWest) % tLonSpan) + tLonSpan) % tLonSpan
          : lon - tWest;
        const rawCol = Math.floor((relLon / tLonSpan) * tw);
        colMap[c] = isGlobalLon
          ? ((rawCol % tw) + tw) % tw
          : Math.max(0, Math.min(tw - 1, rawCol));
      }
      for (let r = 0; r < actualSize; r++) {
        const lat = rectangle.north - (r + 0.5) * dLat;
        const tr = Math.max(
          0,
          Math.min(th - 1, Math.floor(((tNorth - lat) / tLatSpan) * th)),
        );
        const tRowOff = tr * tw;
        const rowOff = r * actualSize;
        for (let c = 0; c < actualSize; c++) {
          const idx = rowOff + c;
          const waterVal = out[idx];
          const o4 = idx * 4;
          // Keep red channel synchronized with the luminance mask (`rgba[i * 4] === out[i]`)
          // so single-texture RGBA8 uploads preserve exact luminance water coverage.
          rgba[o4] = waterVal;
          if (waterVal > 0 && (rgba[o4 + 1] & 0x0f) === 0) {
            const tIdx = (tRowOff + colMap[c]) * 4;
            const depthByte = tBytes[tIdx];
            const jerlovByte = tBytes[tIdx + 1];
            rgba[o4 + 1] = 0;
            rgba[o4 + 2] = depthByte;
            rgba[o4 + 3] = Math.max(
              1,
              Math.min(249, Math.round((1.0 - jerlovByte / 255.0) * 248) + 1),
            );
          }
        }
      }
    }

    // Apply user-authored WaterRegionCollection spatial overrides
    for (let i = 0; i < overlappingRegions.length; i++) {
      const reg = overlappingRegions[i];
      const code = mapWaterTypeStringToCode(reg.waterType);
      // A region without `maxDepthMeters` takes its type default (18 m for an
      // estuary, 45 m otherwise); a depth the region supplies is used as given.
      const isEstuary = String(reg.waterType ?? "").toUpperCase() === "ESTUARY";
      const depthM = reg.maxDepthMeters ?? (isEstuary ? 18.0 : 45.0);
      const depthNibble = Math.max(
        1,
        Math.min(
          15,
          Math.round(Math.sqrt(Math.max(depthM, 0.0) / 1650.0) * 15),
        ),
      );
      const jerlov = reg.jerlovType ?? 2;
      const clarityByte = Math.max(
        1,
        Math.min(249, Math.round((1.0 - jerlov / 9.0) * 248) + 1),
      );
      const c0 = Math.max(0, Math.floor((reg.west - rectangle.west) / dLon));
      const c1 = Math.min(
        actualSize - 1,
        Math.ceil((reg.east - rectangle.west) / dLon) - 1,
      );
      const r0 = Math.max(0, Math.floor((rectangle.north - reg.north) / dLat));
      const r1 = Math.min(
        actualSize - 1,
        Math.ceil((rectangle.north - reg.south) / dLat) - 1,
      );
      for (let r = r0; r <= r1; r++) {
        const rowOff = r * actualSize;
        for (let c = c0; c <= c1; c++) {
          const idx = rowOff + c;
          if (reg.preserveLandMask === true && out[idx] === 0) {
            continue;
          }
          if (reg.preserveLandMask !== true || out[idx] >= 128) {
            out[idx] = 255;
          }
          const o4 = idx * 4;
          rgba[o4] = out[idx];
          rgba[o4 + 1] = (code & 0x0f) | (depthNibble << 4);
          rgba[o4 + 2] = Math.round(
            Math.sqrt(Math.min(depthM, 11000.0) / 11000.0) * 255,
          );
          rgba[o4 + 3] = clarityByte;
        }
      }
    }

    return out;
  }

  generateWaterMask(
    rectangle: GeographicRectangle,
    size: number = DEFAULT_EXPANDED_SIZE,
  ): Uint8Array | undefined {
    this._refreshRegionsSignature();
    this._syncSubProvidersEpoch();
    const cacheKey = makeCompositeTileCacheKey(rectangle, size);
    const cached = this._tileCache.get(cacheKey);
    if (cached !== undefined) {
      this._tileCache.delete(cacheKey);
      this._tileCache.set(cacheKey, cached);
      return cached;
    }

    let mask: Uint8Array | undefined;
    let generatorIndex = -1;
    for (let i = 0; i < this._providers.length; i++) {
      const p = this._providers[i];
      if (typeof p.generateWaterMask === "function") {
        mask = p.generateWaterMask(rectangle, size);
        generatorIndex = i;
        break;
      }
    }
    if (generatorIndex >= 0 && mask === undefined) {
      return undefined;
    }
    if (!mask) {
      mask = new Uint8Array([0]);
    }

    for (let i = 0; i < this._providers.length; i++) {
      if (i === generatorIndex) {
        continue;
      }
      const p = this._providers[i];
      if (p.intersectsRectangle(rectangle)) {
        const augmented = p.augmentWaterMask(mask, rectangle, size);
        if (augmented) {
          mask = augmented;
        }
      }
    }
    mask = this._applyBathymetryAndRegionMetadata(mask, rectangle, size);
    this._cacheStore(cacheKey, mask);
    return mask;
  }

  augmentWaterMask(
    providerMask: Uint8Array | Uint8ClampedArray,
    rectangle: GeographicRectangle,
    expandedSize?: number,
  ): Uint8Array | undefined {
    this._refreshRegionsSignature();
    this._syncSubProvidersEpoch();
    let currentMask: Uint8Array | Uint8ClampedArray = providerMask;
    let anyChanged = false;
    for (let i = 0; i < this._providers.length; i++) {
      const p = this._providers[i];
      if (p.intersectsRectangle(rectangle)) {
        const augmented = p.augmentWaterMask(
          currentMask,
          rectangle,
          expandedSize,
        );
        if (augmented) {
          currentMask = augmented;
          anyChanged = true;
        }
      }
    }
    const size = expandedSize ?? DEFAULT_EXPANDED_SIZE;
    const withMeta = this._applyBathymetryAndRegionMetadata(
      currentMask as Uint8Array,
      rectangle,
      size,
    );
    if (
      anyChanged ||
      (withMeta as WaterMaskWithHydroData)._rgbaHydroData !== undefined
    ) {
      return withMeta;
    }
    return undefined;
  }
}

export {
  CloudTiledWaterAndBathymetryProvider,
  GlobalCoastlineWaterClassificationProvider,
  LakeWaterClassificationProvider,
  MAGIC_CWT1,
  MAGIC_LWM1,
  MAGIC_LWM2,
  MAGIC_NE1R,
  PMTilesWaterAndBathymetryProvider,
  RiverWaterClassificationProvider,
  SpatialBoundingGridIndex,
  applyCoastalSignedDistanceField,
  getPaddedLakeScratchBytes,
  rasterizePolygon,
  rasterizeRiverPolyline,
};
export type {
  CWT1DirectoryEntry,
  DecodedCWT1Cell,
  LakePolygon,
  PMTilesHydrographyTileEntry,
  RiverPolyline,
};

export default LakeWaterClassificationProvider;
