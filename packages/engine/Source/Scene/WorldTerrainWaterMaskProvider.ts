/**
 * Backend-agnostic {@link WaterClassificationProvider} that feeds loaded
 * World Terrain per-tile 30 m water-mask buffers into an ocean-only
 * {@link ToroidalHydroClipmap}, giving `OceanSurface.wgsl` pixel-exact
 * coastal boundaries and continuous bathymetric shoaling without altering
 * `GlobeTerrain.wgsl`'s own per-tile water mask.
 *
 * Strictly stays inside `Scene/` with zero WebGPU imports (`CLAUDE.md`
 * Principle 2).
 *
 * @module Scene/WorldTerrainWaterMaskProvider
 * @private
 */
import {
  getGlobalBundledBathymetryTensor,
  type BathymetryTensorSet,
} from "./BathymetryTensorMap.js";
import type {
  GeographicRectangle,
  WaterClassificationProvider,
  WaterMaskWithHydroData,
} from "./WaterClassificationProvider.js";

export interface WorldTerrainTileLike {
  readonly level: number;
  readonly x: number;
  readonly y: number;
  readonly rectangle?: GeographicRectangle;
  readonly data?: {
    readonly terrainData?: {
      readonly waterMask?: Uint8Array | Uint8ClampedArray;
    };
    readonly waterMaskTexture?: {
      readonly _webgpuSource?: {
        readonly arrayBufferView?: Uint8Array | Uint8ClampedArray;
        readonly waterProviderMask?: boolean;
      };
    };
  };
}

export interface QuadtreeSurfaceLike {
  readonly _tilesToRender?: ReadonlyArray<WorldTerrainTileLike>;
  forEachLoadedTile?: (callback: (tile: WorldTerrainTileLike) => void) => void;
}

export interface ClipmapInvalidatorLike {
  invalidateRectangle(rect: GeographicRectangle): number;
}

interface IndexedTerrainMask {
  readonly key: string;
  readonly level: number;
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
  readonly bytes: Uint8Array | Uint8ClampedArray;
  readonly dim: number;
  readonly isSingleByte: boolean;
  readonly singleByteWater: number;
}

const MAX_INDEXED_TILES = 768;
const TWO_PI = Math.PI * 2.0;
const HALF_PI = Math.PI * 0.5;
const BATHY_MAX_DEPTH_M = 11000.0;

/**
 * Zero-allocation bilinear depth-only lookup into a packed BathymetryTensorSet
 * (matches `sampleBathymetryTensor` R-channel decode without per-pixel object
 * or closure allocations inside 256×256 clipmap bakes).
 */
function sampleBathymetryDepthFast(
  tensor: BathymetryTensorSet,
  lonRad: number,
  latRad: number,
): number {
  const w = tensor.width;
  const h = tensor.height;
  const buf = tensor.bathymetryBytes;
  if (!(w > 0) || !(h > 0) || !buf || buf.length < w * h * 4) {
    return 40.0;
  }
  let u = (lonRad + Math.PI) / TWO_PI;
  u -= Math.floor(u);
  let v = (HALF_PI - latRad) / Math.PI;
  v = v < 0.0 ? 0.0 : v > 1.0 ? 1.0 : v;
  const fx = u * w - 0.5;
  let fy = v * h - 0.5;
  fy = fy < 0.0 ? 0.0 : fy > h - 1.0 ? h - 1.0 : fy;
  const ix0 = Math.floor(fx);
  const x0 = ((ix0 % w) + w) % w;
  const x1 = (x0 + 1) % w;
  const y0 = Math.floor(fy);
  const y1 = y0 + 1 < h ? y0 + 1 : h - 1;
  const wx = fx - ix0;
  const wy = fy - y0;
  const r00 = buf[(y0 * w + x0) * 4];
  const r10 = buf[(y0 * w + x1) * 4];
  const r01 = buf[(y1 * w + x0) * 4];
  const r11 = buf[(y1 * w + x1) * 4];
  const top = r00 + (r10 - r00) * wx;
  const bot = r01 + (r11 - r01) * wx;
  const norm = (top + (bot - top) * wy) / 255.0;
  return norm * norm * BATHY_MAX_DEPTH_M;
}

function extractTileWaterMaskBytes(
  tile: WorldTerrainTileLike,
): Uint8Array | Uint8ClampedArray | undefined {
  const raw = tile.data?.terrainData?.waterMask;
  if (raw instanceof Uint8Array || raw instanceof Uint8ClampedArray) {
    if (raw.length > 0) {
      return raw;
    }
  }
  const src = tile.data?.waterMaskTexture?._webgpuSource;
  if (
    src &&
    src.waterProviderMask !== true &&
    (src.arrayBufferView instanceof Uint8Array ||
      src.arrayBufferView instanceof Uint8ClampedArray) &&
    src.arrayBufferView.length > 0
  ) {
    return src.arrayBufferView;
  }
  return undefined;
}

function rectsOverlap(
  aWest: number,
  aSouth: number,
  aEast: number,
  aNorth: number,
  b: GeographicRectangle,
): boolean {
  return (
    aWest < b.east && aEast > b.west && aSouth < b.north && aNorth > b.south
  );
}

/**
 * Samples a single tile's quantized-mesh water mask (`row 0 = north`,
 * `row dim-1 = south`, `0 = land`, `255 = water`) with bilinear filtering.
 */
function sampleTileMask(
  entry: IndexedTerrainMask,
  lon: number,
  lat: number,
): number {
  if (entry.isSingleByte) {
    return entry.singleByteWater;
  }
  const spanLon = entry.east - entry.west;
  const spanLat = entry.north - entry.south;
  if (!(spanLon > 0.0) || !(spanLat > 0.0)) {
    return 0;
  }
  const dim = entry.dim;
  const maxIdx = dim - 1;
  const u = (lon - entry.west) / spanLon;
  // Quantized-mesh waterMask row 0 = north, row dim-1 = south.
  const v = (entry.north - lat) / spanLat;
  const fx = Math.max(0.0, Math.min(maxIdx, u * dim - 0.5));
  const fy = Math.max(0.0, Math.min(maxIdx, v * dim - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(maxIdx, x0 + 1);
  const y1 = Math.min(maxIdx, y0 + 1);
  const wx = fx - x0;
  const wy = fy - y0;
  const bytes = entry.bytes;
  const m00 = bytes[y0 * dim + x0];
  const m10 = bytes[y0 * dim + x1];
  const m01 = bytes[y1 * dim + x0];
  const m11 = bytes[y1 * dim + x1];
  const top = m00 + (m10 - m00) * wx;
  const bot = m01 + (m11 - m01) * wx;
  return Math.round(top + (bot - top) * wy);
}

function sampleNearestTileEdge(
  candidates: readonly IndexedTerrainMask[],
  lon: number,
  lat: number,
): number {
  let bestIdx = 0;
  let bestDistSq = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const t = candidates[i];
    const cLon = lon < t.west ? t.west : lon > t.east ? t.east : lon;
    const cLat = lat < t.south ? t.south : lat > t.north ? t.north : lat;
    const dLon = lon - cLon;
    const dLat = lat - cLat;
    const distSq = dLon * dLon + dLat * dLat;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestIdx = i;
    }
  }
  const nearest = candidates[bestIdx];
  const clampedLon =
    lon < nearest.west ? nearest.west : lon > nearest.east ? nearest.east : lon;
  const clampedLat =
    lat < nearest.south
      ? nearest.south
      : lat > nearest.north
        ? nearest.north
        : lat;
  return sampleTileMask(nearest, clampedLon, clampedLat);
}

export class WorldTerrainWaterMaskProvider implements WaterClassificationProvider {
  private _tilesByKey = new Map<string, IndexedTerrainMask>();
  private _sortedTiles: IndexedTerrainMask[] = [];
  private _fallbackProvider: WaterClassificationProvider | null = null;
  private _bathymetryTensor: BathymetryTensorSet | null = null;
  private _epoch = 0;
  private _dirtySort = false;

  get ready(): boolean {
    return this._tilesByKey.size > 0 || Boolean(this._fallbackProvider?.ready);
  }

  get epoch(): number {
    return this._epoch;
  }

  get tileCount(): number {
    return this._tilesByKey.size;
  }

  setFallbackProvider(provider: WaterClassificationProvider | null): void {
    this._fallbackProvider = provider;
  }

  setBathymetryTensor(tensor: BathymetryTensorSet | null): void {
    this._bathymetryTensor = tensor;
  }

  /**
   * Scans currently loaded/rendered quadtree tiles for decoded 30 m World
   * Terrain water masks, indexing any new or refined tiles and invalidating
   * their exact rectangles in `clipmap` so toroidal Rings 0–2 re-bake
   * automatically.
   */
  syncFromQuadtree(
    surface: QuadtreeSurfaceLike | undefined,
    clipmap: ClipmapInvalidatorLike | undefined,
  ): number {
    if (!surface) {
      return 0;
    }
    const newlyAdded: GeographicRectangle[] = [];
    const seenKeys = new Set<string>();

    const inspectTile = (tile: WorldTerrainTileLike): void => {
      const rect = tile.rectangle;
      if (!rect) {
        return;
      }
      const bytes = extractTileWaterMaskBytes(tile);
      if (!bytes) {
        return;
      }
      const key = `${tile.level}_${tile.x}_${tile.y}`;
      seenKeys.add(key);
      const existing = this._tilesByKey.get(key);
      if (existing && existing.bytes === bytes) {
        return;
      }
      const isSingle = bytes.length === 1;
      const dim = isSingle
        ? 1
        : Math.max(1, Math.round(Math.sqrt(bytes.length)));
      if (!isSingle && dim * dim !== bytes.length) {
        return;
      }
      const entry: IndexedTerrainMask = {
        key,
        level: tile.level | 0,
        west: rect.west,
        south: rect.south,
        east: rect.east,
        north: rect.north,
        bytes,
        dim,
        isSingleByte: isSingle,
        singleByteWater: isSingle ? (bytes[0] !== 0 ? 255 : 0) : 0,
      };
      this._tilesByKey.set(key, entry);
      this._dirtySort = true;
      newlyAdded.push({
        west: rect.west,
        south: rect.south,
        east: rect.east,
        north: rect.north,
      });
    };

    if (typeof surface.forEachLoadedTile === "function") {
      surface.forEachLoadedTile(inspectTile);
    } else if (Array.isArray(surface._tilesToRender)) {
      for (let i = 0; i < surface._tilesToRender.length; i++) {
        inspectTile(surface._tilesToRender[i]);
      }
    }

    // Evict stale high-detail tiles beyond MAX_INDEXED_TILES, always retaining
    // base coarse tiles (level <= 11) so camera altitude teleports never leave
    // open ocean unindexed inside Ring 0.
    if (this._tilesByKey.size > MAX_INDEXED_TILES) {
      for (const [key, entry] of this._tilesByKey.entries()) {
        if (
          entry.level > 11 &&
          !seenKeys.has(key) &&
          this._tilesByKey.size > MAX_INDEXED_TILES
        ) {
          this._tilesByKey.delete(key);
          this._dirtySort = true;
        }
      }
    }

    if (this._dirtySort) {
      this._sortedTiles = Array.from(this._tilesByKey.values()).sort(
        (a, b) => b.level - a.level,
      );
      this._dirtySort = false;
    }

    if (newlyAdded.length > 0) {
      this._epoch++;
      if (clipmap) {
        if (newlyAdded.length === 1) {
          clipmap.invalidateRectangle(newlyAdded[0]);
        } else {
          // Coalesce burst quadtree tile loads into one union rect only when they
          // stay on one side of the antimeridian and avoid sparse area blowup.
          let uWest = Infinity;
          let uSouth = Infinity;
          let uEast = -Infinity;
          let uNorth = -Infinity;
          let sumArea = 0.0;
          for (let i = 0; i < newlyAdded.length; i++) {
            const r = newlyAdded[i];
            if (r.west < uWest) {
              uWest = r.west;
            }
            if (r.south < uSouth) {
              uSouth = r.south;
            }
            if (r.east > uEast) {
              uEast = r.east;
            }
            if (r.north > uNorth) {
              uNorth = r.north;
            }
            sumArea +=
              Math.max(0.0, r.east - r.west) * Math.max(0.0, r.north - r.south);
          }
          const uSpanLon = uEast - uWest;
          const uArea =
            Math.max(0.0, uSpanLon) * Math.max(0.0, uNorth - uSouth);
          if (uSpanLon < Math.PI && uArea <= 2.0 * sumArea) {
            clipmap.invalidateRectangle({
              west: uWest,
              south: uSouth,
              east: uEast,
              north: uNorth,
            });
          } else {
            for (let i = 0; i < newlyAdded.length; i++) {
              clipmap.invalidateRectangle(newlyAdded[i]);
            }
          }
        }
      }
    }
    return newlyAdded.length;
  }

  intersectsRectangle(rectangle: GeographicRectangle): boolean {
    if (this._sortedTiles.length > 0) {
      for (let i = 0; i < this._sortedTiles.length; i++) {
        const t = this._sortedTiles[i];
        if (rectsOverlap(t.west, t.south, t.east, t.north, rectangle)) {
          return true;
        }
      }
    }
    return this._fallbackProvider?.intersectsRectangle(rectangle) ?? true;
  }

  augmentWaterMask(
    providerMask: Uint8Array | Uint8ClampedArray,
    rectangle: GeographicRectangle,
    expandedSize = 256,
  ): WaterMaskWithHydroData | undefined {
    const size = Math.max(16, Math.min(256, expandedSize | 0));
    const candidates: IndexedTerrainMask[] = [];
    for (let i = 0; i < this._sortedTiles.length; i++) {
      const t = this._sortedTiles[i];
      if (rectsOverlap(t.west, t.south, t.east, t.north, rectangle)) {
        candidates.push(t);
      }
    }

    // Query fallback (inland lakes/rivers or coastline outside loaded terrain).
    let fallbackMask: Uint8Array | undefined;
    let fallbackDim = 1;
    let fallbackRgba: Uint8Array | undefined;
    let fallbackHasOcean = false;
    if (this._fallbackProvider?.ready) {
      const fb = this._fallbackProvider.augmentWaterMask(
        providerMask,
        rectangle,
        size,
      ) as WaterMaskWithHydroData | undefined;
      if (fb && fb.length > 0) {
        fallbackMask = fb;
        fallbackDim =
          fb.length === 1 ? 1 : Math.max(1, Math.round(Math.sqrt(fb.length)));
        fallbackRgba = fb._rgbaHydroData;
        // GlobalCoastlineWaterClassificationProvider leaves _hasOceanWater undefined;
        // only lake/river-only providers explicitly set _hasOceanWater === false.
        fallbackHasOcean = fb._hasOceanWater !== false;
      }
    }

    if (candidates.length === 0 && !fallbackMask) {
      return undefined;
    }

    const mask = new Uint8Array(size * size) as WaterMaskWithHydroData;
    const rgba = new Uint8Array(size * size * 4);
    const spanLon = rectangle.east - rectangle.west;
    const spanLat = rectangle.north - rectangle.south;
    const tensor =
      this._bathymetryTensor ?? getGlobalBundledBathymetryTensor() ?? null;

    for (let row = 0; row < size; row++) {
      // Output row 0 = NORTH, row size-1 = SOUTH (matches ToroidalHydroHelpers).
      const lat = rectangle.north - ((row + 0.5) / size) * spanLat;
      const rowOff = row * size;
      const fbRow =
        fallbackDim > 1
          ? Math.min(
              fallbackDim - 1,
              Math.floor(((row + 0.5) / size) * fallbackDim),
            )
          : 0;
      for (let col = 0; col < size; col++) {
        const lon = rectangle.west + ((col + 0.5) / size) * spanLon;
        let sampled = -1;
        let sampledLevel = -1;
        for (let c = 0; c < candidates.length; c++) {
          const t = candidates[c];
          if (
            lon >= t.west &&
            lon <= t.east &&
            lat >= t.south &&
            lat <= t.north
          ) {
            sampled = sampleTileMask(t, lon, lat);
            sampledLevel = t.level;
            break;
          }
        }

        let fbVal = 0;
        let waterTypeCode = 1; // ocean default
        let opticalByte = 255;
        if (fallbackMask) {
          const fbCol =
            fallbackDim > 1
              ? Math.min(
                  fallbackDim - 1,
                  Math.floor(((col + 0.5) / size) * fallbackDim),
                )
              : 0;
          const fbIdx = fallbackDim > 1 ? fbRow * fallbackDim + fbCol : 0;
          fbVal = fallbackMask[fbIdx] ?? 0;
          if (fallbackRgba && fallbackRgba.length >= (fbIdx + 1) * 4) {
            const fbCode = fallbackRgba[fbIdx * 4 + 1] & 0x0f;
            // Suppress coarse 1:10m Natural Earth river centerlines where high-res
            // (>= L11) 30 m World Terrain masks already define exact coastal/estuary water.
            const suppressCoarseRiver = fbCode === 9 && sampledLevel >= 11;
            if (fbVal >= 128 && fbCode >= 2 && !suppressCoarseRiver) {
              waterTypeCode = fbCode;
              opticalByte = fallbackRgba[fbIdx * 4 + 3];
            }
          }
        }

        let finalWater: number;
        if (sampled >= 0) {
          finalWater = Math.max(
            sampled,
            fbVal >= 128 && waterTypeCode >= 2 ? fbVal : 0,
          );
        } else if (fallbackMask && fallbackHasOcean) {
          finalWater = fbVal;
        } else if (fbVal >= 128 && waterTypeCode >= 2) {
          finalWater = fbVal;
        } else if (candidates.length > 0) {
          // Extend nearest loaded World Terrain tile edge seamlessly across
          // unindexed ocean or inland rims so tile boundaries never fabricate
          // straight artificial coastlines or flood inland valleys.
          finalWater = sampleNearestTileEdge(candidates, lon, lat);
        } else if (tensor) {
          const priorDepth = sampleBathymetryDepthFast(tensor, lon, lat);
          finalWater =
            Number.isFinite(priorDepth) && priorDepth > 1.0 ? 255 : 0;
        } else {
          finalWater = 0;
        }

        const idx = rowOff + col;
        mask[idx] = finalWater;
        const o = idx * 4;
        rgba[o] = finalWater;
        rgba[o + 1] = finalWater >= 128 ? waterTypeCode : 0;
        // Pack macro bathymetry depth prior (only when loaded) into B channel;
        // coastal 0..25 m shoaling is derived continuously from the 30 m EDT SDF.
        let depthM = 40.0;
        if (tensor && finalWater >= 128 && waterTypeCode === 1) {
          const sampledDepth = sampleBathymetryDepthFast(tensor, lon, lat);
          if (Number.isFinite(sampledDepth)) {
            depthM = Math.max(2.0, sampledDepth);
          }
        } else if (finalWater < 128) {
          depthM = 0.0;
        }
        rgba[o + 2] = Math.round(
          Math.max(0.0, Math.min(1.0, Math.sqrt(depthM / 11000.0))) * 255.0,
        );
        rgba[o + 3] = opticalByte;
      }
    }

    mask._rgbaHydroData = rgba;
    mask._hasOceanWater = true;
    return mask;
  }

  clear(): void {
    this._tilesByKey.clear();
    this._sortedTiles.length = 0;
    this._dirtySort = false;
  }
}

export default WorldTerrainWaterMaskProvider;
