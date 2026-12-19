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
import GeoidUndulationGrid from "../Core/GeoidUndulationGrid.js";
import {
  getGlobalBundledBathymetryTensor,
  type BathymetryTensorSet,
} from "./BathymetryTensorMap.js";
import {
  getGlobalBundledOceanBasinTensor,
  ORTHOMETRIC_OCEAN_FUSE_METERS,
  sampleOceanBasinFastPacked,
  type OceanBasinTensorSet,
} from "./OceanBasinTensorMap.js";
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
    readonly tileBoundingRegion?: {
      readonly minimumHeight?: number;
      readonly maximumHeight?: number;
    };
    readonly terrainData?: {
      readonly waterMask?: Uint8Array | Uint8ClampedArray;
      readonly _minimumHeight?: number;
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
  readonly minHeightM: number;
}

const MAX_INDEXED_TILES = 768;
const TWO_PI = Math.PI * 2.0;
const HALF_PI = Math.PI * 0.5;
const BATHY_MIN_NORM_BYTE = Math.round(Math.sqrt(2.0 / 11000.0) * 255.0);
const DEFAULT_OCEAN_NORM_BYTE = Math.round(Math.sqrt(40.0 / 11000.0) * 255.0);
const BURST_INVALIDATE_COALESCE_MS = 220;

/**
 * Zero-allocation bilinear lookup returning the packed `[0..255]` sqrt-depth
 * byte directly from a `BathymetryTensorSet` (avoiding the redundant
 * `norm*norm*11000 -> Math.sqrt(depth/11000)` round-trip inside 256×256 bakes).
 */
function sampleBathymetryNormByteFast(
  tensor: BathymetryTensorSet,
  lonRad: number,
  latRad: number,
): number {
  const w = tensor.width;
  const h = tensor.height;
  const buf = tensor.bathymetryBytes;
  if (!(w > 0) || !(h > 0) || !buf || buf.length < w * h * 4) {
    return DEFAULT_OCEAN_NORM_BYTE;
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
  const row0 = y0 * w;
  const row1 = y1 * w;
  const r00 = buf[(row0 + x0) * 4];
  const r10 = buf[(row0 + x1) * 4];
  const r01 = buf[(row1 + x0) * 4];
  const r11 = buf[(row1 + x1) * 4];
  const top = r00 + (r10 - r00) * wx;
  const bot = r01 + (r11 - r01) * wx;
  return Math.round(top + (bot - top) * wy);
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
  private _oceanBasinTensor: OceanBasinTensorSet | null = null;
  private _epoch = 0;
  private _dirtySort = false;
  private _pendingInvalidations: GeographicRectangle[] = [];
  private _lastInvalidationMs = -Infinity;

  private _flushInvalidations(
    clipmap: ClipmapInvalidatorLike | undefined,
    rects: GeographicRectangle[],
    nowMs: number,
  ): void {
    if (!clipmap || rects.length === 0) {
      return;
    }
    this._lastInvalidationMs = nowMs;
    if (rects.length === 1) {
      clipmap.invalidateRectangle(rects[0]);
      return;
    }
    let uWest = Infinity;
    let uSouth = Infinity;
    let uEast = -Infinity;
    let uNorth = -Infinity;
    let sumArea = 0.0;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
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
    const uArea = Math.max(0.0, uSpanLon) * Math.max(0.0, uNorth - uSouth);
    if (uSpanLon < Math.PI && uArea <= 2.5 * sumArea) {
      clipmap.invalidateRectangle({
        west: uWest,
        south: uSouth,
        east: uEast,
        north: uNorth,
      });
    } else {
      for (let i = 0; i < rects.length; i++) {
        clipmap.invalidateRectangle(rects[i]);
      }
    }
  }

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

  setOceanBasinTensor(tensor: OceanBasinTensorSet | null): void {
    this._oceanBasinTensor = tensor;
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
    const hadTilesBefore = this._tilesByKey.size > 0;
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
      const rawMinH =
        tile.data?.tileBoundingRegion?.minimumHeight ??
        tile.data?.terrainData?._minimumHeight;
      const minHeightM =
        typeof rawMinH === "number" && Number.isFinite(rawMinH) ? rawMinH : NaN;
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
        minHeightM,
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

    const nowMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();
    if (newlyAdded.length > 0) {
      this._epoch++;
      for (let i = 0; i < newlyAdded.length; i++) {
        this._pendingInvalidations.push(newlyAdded[i]);
      }
      // Flush immediately on the very first tile batch (zero cold-start lag) or
      // once the burst-coalescing window elapses; otherwise defer so rapid
      // Ion tile arrivals coalesce into 1 clipmap bake instead of 10+ 300ms stalls.
      if (
        !hadTilesBefore ||
        nowMs - this._lastInvalidationMs >= BURST_INVALIDATE_COALESCE_MS
      ) {
        const batch = this._pendingInvalidations;
        this._pendingInvalidations = [];
        this._flushInvalidations(clipmap, batch, nowMs);
      }
    } else if (this._pendingInvalidations.length > 0 && clipmap) {
      // As soon as the streaming burst pauses (0 new tiles this frame), flush
      // the remaining refined rects so the final 30 m coastline lands cleanly.
      const batch = this._pendingInvalidations;
      this._pendingInvalidations = [];
      this._flushInvalidations(clipmap, batch, nowMs);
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

    // Query fallback (inland lakes/rivers or coastline outside loaded terrain),
    // skipping expensive CPU polygon rasterization when it cannot intersect `rectangle`.
    let fallbackMask: Uint8Array | undefined;
    let fallbackDim = 1;
    let fallbackRgba: Uint8Array | undefined;
    let fallbackHasOcean = false;
    if (
      this._fallbackProvider?.ready &&
      this._fallbackProvider.intersectsRectangle(rectangle)
    ) {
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
    const basinTensor =
      this._oceanBasinTensor ?? getGlobalBundledOceanBasinTensor() ?? null;
    const geoidGrid = GeoidUndulationGrid.getEgm2008();
    const rowCandidates: IndexedTerrainMask[] = [];

    for (let row = 0; row < size; row++) {
      // Output row 0 = NORTH, row size-1 = SOUTH (matches ToroidalHydroHelpers).
      const lat = rectangle.north - ((row + 0.5) / size) * spanLat;
      const rowOff = row * size;
      rowCandidates.length = 0;
      for (let c = 0; c < candidates.length; c++) {
        const t = candidates[c];
        if (lat >= t.south && lat <= t.north) {
          rowCandidates.push(t);
        }
      }
      const rowCandLen = rowCandidates.length;
      const fbRow =
        fallbackDim > 1
          ? Math.min(
              fallbackDim - 1,
              Math.floor(((row + 0.5) / size) * fallbackDim),
            )
          : 0;
      let lastHitIdx = -1;
      for (let col = 0; col < size; col++) {
        const lon = rectangle.west + ((col + 0.5) / size) * spanLon;
        let sampled = -1;
        let sampledLevel = -1;
        let sampledMinHeightM = NaN;
        // O(1) scanline coherence: check last hit tile only if no higher-level
        // candidate precedes it, falling back to the compact row-filtered list.
        if (lastHitIdx === 0 && rowCandLen > 0) {
          const t0 = rowCandidates[0];
          if (lon >= t0.west && lon <= t0.east) {
            sampled = sampleTileMask(t0, lon, lat);
            sampledLevel = t0.level;
            sampledMinHeightM = t0.minHeightM;
          }
        }
        if (sampled < 0) {
          for (let c = 0; c < rowCandLen; c++) {
            const t = rowCandidates[c];
            if (lon >= t.west && lon <= t.east) {
              sampled = sampleTileMask(t, lon, lat);
              sampledLevel = t.level;
              sampledMinHeightM = t.minHeightM;
              lastHitIdx = c;
              break;
            }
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
            // Suppress dry-bank coarse 1:10m Natural Earth river overhang at >= L11
            // while preserving river classification (code 9) wherever 30 m World
            // Terrain actually marks the channel wet.
            const suppressCoarseRiver =
              fbCode === 9 && sampledLevel >= 11 && sampled < 128;
            if (fbVal >= 128 && fbCode >= 2 && !suppressCoarseRiver) {
              waterTypeCode = fbCode;
              opticalByte = fallbackRgba[fbIdx * 4 + 3];
            } else if (fbVal >= 128 && fbCode === 1 && !fallbackHasOcean) {
              // Freshwater lakes from lake-only providers emit code 1; map to
              // inland freshwater lake/reservoir (code 7) so ocean surf stays off.
              waterTypeCode = 7;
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
          const priorNormByte = sampleBathymetryNormByteFast(tensor, lon, lat);
          finalWater = priorNormByte >= 3 ? 255 : 0;
        } else {
          finalWater = 0;
        }

        // Authoritative ocean/inland classification + CPU EGM2008 +12 m orthometric
        // elevation fuse so calm inland lakes, endorheic seas (Caspian/Dead Sea),
        // rivers, and unmapped alpine reservoirs never receive ocean swell/breakers.
        // Leave upper nibble 0 when no OBT1 tensor is installed (backward-compatible
        // raw byte 1; WGSL decodeOceanFetchExposure treats nibble 0 as default 1.0).
        let fetchNibble = 0;
        if (finalWater >= 128 && waterTypeCode === 1) {
          if (basinTensor) {
            const packed = sampleOceanBasinFastPacked(basinTensor, lon, lat);
            const oceanMembership = (packed >>> 16) & 0xff;
            const fetchByte = (packed >>> 8) & 0xff;
            const canonicalCode = packed & 0xff;
            if (oceanMembership < 128) {
              waterTypeCode =
                canonicalCode >= 2 && canonicalCode <= 9 ? canonicalCode : 7;
              fetchNibble = 0;
            } else {
              fetchNibble = Math.max(
                1,
                Math.min(15, Math.round((fetchByte / 255.0) * 15.0)),
              );
            }
          }
          if (waterTypeCode === 1 && Number.isFinite(sampledMinHeightM)) {
            const geoidM = geoidGrid ? geoidGrid.sample(lon, lat) : 0.0;
            const orthometricM = sampledMinHeightM - geoidM;
            if (orthometricM > ORTHOMETRIC_OCEAN_FUSE_METERS) {
              waterTypeCode = 7;
              fetchNibble = 0;
            }
          }
        }

        const idx = rowOff + col;
        mask[idx] = finalWater;
        const o = idx * 4;
        rgba[o] = finalWater;
        rgba[o + 1] =
          finalWater >= 128 ? waterTypeCode | (fetchNibble << 4) : 0;
        // Pack macro bathymetry sqrt-depth prior directly (zero Math.sqrt).
        let depthByte = DEFAULT_OCEAN_NORM_BYTE;
        if (finalWater < 128) {
          depthByte = 0;
        } else if (tensor && waterTypeCode === 1) {
          const sampledByte = sampleBathymetryNormByteFast(tensor, lon, lat);
          depthByte =
            sampledByte > BATHY_MIN_NORM_BYTE
              ? sampledByte
              : BATHY_MIN_NORM_BYTE;
        }
        rgba[o + 2] = depthByte;
        rgba[o + 3] = opticalByte;
      }
    }

    // Sub-rect-independent, non-dilating world-space marine corner-shaver
    // (code === 1 only, size >= 24, regional/coastal tiles spanLat < 0.25).
    // Queries `this._sortedTiles` directly at fixed 14 m world steps so full rings,
    // pan L-strips, and tile invalidations produce identical bytes with ZERO tile
    // cutout seams and ZERO dry-side inland dilation (dry sand always stays 0).
    if (size >= 24 && spanLat < 0.25 && candidates.length > 0) {
      const sortedAll = this._sortedTiles;
      const sampleWorldRaw = (qLon: number, qLat: number): number => {
        for (let k = 0; k < sortedAll.length; k++) {
          const t = sortedAll[k];
          if (
            qLat >= t.south &&
            qLat <= t.north &&
            qLon >= t.west &&
            qLon <= t.east
          ) {
            return sampleTileMask(t, qLon, qLat);
          }
        }
        return -1;
      };
      const stepLat = 14.0 / 6378137.0;
      for (let row = 0; row < size; row++) {
        const lat = rectangle.north - ((row + 0.5) / size) * spanLat;
        const stepLon = stepLat / Math.max(Math.cos(lat), 0.15);
        const rowOff = row * size;
        for (let col = 0; col < size; col++) {
          const idx = rowOff + col;
          const o = idx * 4;
          const val = rgba[o];
          if (val < 128 || (rgba[o + 1] & 15) !== 1) {
            continue;
          }
          // Only inspect cells near a dry neighbor in the baked buffer to stay O(perimeter).
          const hasLocalDry =
            (col > 0 && rgba[o - 4] < 128) ||
            (col + 1 < size && rgba[o + 4] < 128) ||
            (row > 0 && rgba[o - size * 4] < 128) ||
            (row + 1 < size && rgba[o + size * 4] < 128) ||
            col === 0 ||
            col === size - 1 ||
            row === 0 ||
            row === size - 1;
          if (!hasLocalDry) {
            continue;
          }
          const lon = rectangle.west + ((col + 0.5) / size) * spanLon;
          const nE = sampleWorldRaw(lon + stepLon, lat);
          const nW = sampleWorldRaw(lon - stepLon, lat);
          const nN = sampleWorldRaw(lon, lat + stepLat);
          const nS = sampleWorldRaw(lon, lat - stepLat);
          if (nE < 0 || nW < 0 || nN < 0 || nS < 0) {
            continue;
          }
          // Shave isolated protruding 90-deg wet corners jutting onto dry beach sand
          // (>=3 of 4 orthogonal 14 m neighbors dry) while NEVER promoting dry sand.
          const avg = (4 * val + nE + nW + nN + nS) >> 3;
          if (avg < 128) {
            mask[idx] = 0;
            rgba[o] = 0;
            rgba[o + 1] = 0;
            rgba[o + 2] = 0;
          }
        }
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
    this._pendingInvalidations.length = 0;
    this._lastInvalidationMs = -Infinity;
  }
}

export default WorldTerrainWaterMaskProvider;
