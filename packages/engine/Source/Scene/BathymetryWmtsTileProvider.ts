/**
 * WMTS-style LOD-streaming bathymetry and hydrological tensor tile provider
 * and synthetic regional patch catalog.
 *
 * @module Scene/BathymetryWmtsTileProvider
 */

import {
  blendBathymetryLOD,
  buildProceduralBathymetryTensor,
  decodeDepth,
  decodeJerlovType,
  decodeSubstrate,
  decodeTidalRange,
  encodeDepth,
  encodeJerlovType,
  encodeSubstrate,
  encodeTidalRange,
  getGlobalBundledBathymetryTensor,
  JerlovWaterType,
  sampleBathymetryTensor,
  SeabedSubstrateType,
  wmtsCoordAtLonLat,
  wmtsTileRectangle,
  type BathymetryTensorSet,
  type DecodedBathymetryState,
  type WMTSBathymetryTileCoord,
  type WMTSTileRectangle,
} from "./BathymetryTensorMap.js";

export { wmtsCoordAtLonLat, wmtsTileRectangle };
export type { WMTSBathymetryTileCoord, WMTSTileRectangle };

/**
 * Regional hand-placed, synthetic depth and hydro-optical patch. The values are
 * invented for plausibility; they are not survey measurements.
 */
export interface WMTSRegionalBathymetrySurvey {
  id: string;
  west: number;
  south: number;
  east: number;
  north: number;
  centerLonRad: number;
  centerLatRad: number;
  radiusRad: number;
  maxDepthMeters: number;
  shelfDepthMeters: number;
  jerlovType: number;
  substrateType: number;
  tidalRangeMeters: number;
}

/** Per-tile WMTS bathymetric and hydrological RGBA8 tensor tile. */
export interface WMTSBathymetryTensorTile extends BathymetryTensorSet {
  level: number;
  x: number;
  y: number;
  rectangle: WMTSTileRectangle;
  surveysEvaluated: number;
  upsampledFromParent: boolean;
}

const DEG_TO_RAD_WMTS = Math.PI / 180.0;
const WMTS_GRID_COLS = 36;
const WMTS_GRID_ROWS = 18;

function clamp(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

function createSurveyPatch(
  id: string,
  centerLonDeg: number,
  centerLatDeg: number,
  radiusDeg: number,
  maxDepthMeters: number,
  shelfDepthMeters: number,
  jerlovType: number,
  substrateType: number,
  tidalRangeMeters: number,
): WMTSRegionalBathymetrySurvey {
  const cLon = centerLonDeg * DEG_TO_RAD_WMTS;
  const cLat = centerLatDeg * DEG_TO_RAD_WMTS;
  const rRad = radiusDeg * DEG_TO_RAD_WMTS;
  return Object.freeze({
    id,
    west: Math.max(-Math.PI, cLon - rRad * 1.35),
    south: Math.max(-Math.PI * 0.5, cLat - rRad),
    east: Math.min(Math.PI, cLon + rRad * 1.35),
    north: Math.min(Math.PI * 0.5, cLat + rRad),
    centerLonRad: cLon,
    centerLatRad: cLat,
    radiusRad: rRad,
    maxDepthMeters,
    shelfDepthMeters,
    jerlovType,
    substrateType,
    tidalRangeMeters,
  });
}

let _cachedGlobalWmtsSurveys:
  ReadonlyArray<WMTSRegionalBathymetrySurvey> | undefined;

/**
 * Lazily constructs and memoizes the catalog of 47 hand-placed SYNTHETIC
 * regional depth and bio-optical patches on first call, returning a plain
 * frozen array without Proxy indirection.
 */
export function getGlobalWmtsBathymetrySurveys(): ReadonlyArray<WMTSRegionalBathymetrySurvey> {
  if (_cachedGlobalWmtsSurveys !== undefined) {
    return _cachedGlobalWmtsSurveys;
  }
  const p = createSurveyPatch;
  const {
    TYPE_I: I,
    TYPE_IA: IA,
    TYPE_IB: IB,
    TYPE_II: II,
    TYPE_III: III,
    COASTAL_1: C1,
    COASTAL_3: C3,
    COASTAL_5: C5,
    COASTAL_7: C7,
    COASTAL_9: C9,
  } = JerlovWaterType;
  const {
    SAND,
    SILT_MUD: SILT,
    CORAL_REEF: REEF,
    ROCK_BASALT: ROCK,
    ABYSSAL_SEDIMENT: ABYS,
  } = SeabedSubstrateType;
  _cachedGlobalWmtsSurveys = Object.freeze([
    p("volcanic-fringing-reef-01", -159.5, 22.2, 1.4, 26, 2.2, IA, REEF, 0.6),
    p("carbonate-platform-shoal-01", -77.5, 24.5, 4.5, 12, 1.8, IA, SAND, 0.9),
    p("rift-fringing-coral-01", 34, 27.2, 3.2, 18, 2, IA, REEF, 0.7),
    p("continental-shelf-barrier-reef-01", 147, -18, 6, 18, 2.5, IB, REEF, 2.4),
    p("oligotrophic-archipelago-sea-01", 25.4, 36.4, 5.5, 260, 8, I, ROCK, 0.4),
    p("endorheic-inland-basin-south-01", 50, 40.4, 4, 38, 4, C3, SILT, 0.1),
    p(
      "endorheic-inland-shelf-north-01",
      48,
      45.7,
      3.4,
      6.5,
      1.5,
      C7,
      SILT,
      0.1,
    ),
    p("hadal-subduction-trench-01", 142.2, 11.35, 4, 10920, 3500, I, ABYS, 0.8),
    p(
      "macro-tidal-estuary-bay-01",
      -1.51,
      48.65,
      1.5,
      8.5,
      1.2,
      C7,
      SILT,
      13.5,
    ),
    p("drowned-river-valley-estuary-01", -76.3, 37, 2.4, 9, 1.5, C7, SILT, 1.2),
    p("equatorial-macro-delta-01", -49.5, -0.5, 5, 18, 2.5, C9, SILT, 4.5),
    p("alluvial-birdfoot-delta-01", -90, 29.9, 3.2, 14, 2, C9, SILT, 0.6),
    p(
      "boreal-tectonic-rift-graben-01",
      107.4,
      53.1,
      4.2,
      1642,
      3.5,
      I,
      ROCK,
      0.05,
    ),
    p(
      "equatorial-tectonic-rift-graben-01",
      29.5,
      -6.5,
      3.4,
      1470,
      3.5,
      I,
      ROCK,
      0.05,
    ),
    p("cratonic-glacial-basin-01", -88, 47.5, 4.5, 405, 4, IA, ROCK, 0.08),
    p(
      "subtropical-sawgrass-slough-01",
      -80.82,
      26.2,
      3.4,
      2.2,
      0.4,
      C9,
      SILT,
      0.5,
    ),
    p("alluvial-cypress-swamp-01", -91.5, 30.2, 2.5, 3, 0.6, C9, SILT, 0.4),
    p(
      "temperate-reed-delta-wetland-01",
      29.55,
      45.15,
      2.2,
      4.5,
      0.8,
      C7,
      SILT,
      0.3,
    ),
    p("equatorial-humic-blackwater-01", -60.55, -3, 2, 22, 2.5, C9, SILT, 0.1),
    p(
      "cordillera-rock-flour-glacial-01",
      -116.55,
      50.5,
      3.4,
      95,
      2,
      C5,
      ROCK,
      0,
    ),
    p("southern-alps-proglacial-01", 170.16, -44.12, 2.6, 70, 1.8, C5, ROCK, 0),
    p(
      "hypersaline-rift-graben-brine-01",
      35.46,
      31.5,
      2.4,
      304,
      1.5,
      C3,
      SAND,
      0,
    ),
    p("endorheic-playa-brine-01", -112.5, 41.1, 2.5, 10, 0.8, C5, SAND, 0),
    p(
      "subtropical-barrier-lagoon-01",
      -80.145,
      25.825,
      1.6,
      4.5,
      1.2,
      C1,
      SAND,
      0.8,
    ),
    p(
      "estuarine-barrier-sound-01",
      -82.035,
      26.475,
      1.6,
      5.5,
      1,
      C7,
      SAND,
      1.1,
    ),
    p(
      "subtropical-coastal-embayment-01",
      -82.655,
      27.625,
      1.8,
      11,
      1.4,
      C5,
      SAND,
      0.9,
    ),
    p(
      "tectonic-coastal-estuary-bay-01",
      -122.465,
      37.82,
      2.2,
      36,
      2.5,
      C7,
      SILT,
      1.8,
    ),
    p(
      "oligotrophic-glacial-trough-lake-01",
      -73.625,
      43.565,
      1.2,
      60,
      2.5,
      IA,
      ROCK,
      0,
    ),
    p(
      "montane-dimictic-basin-lake-01",
      -73.982,
      44.298,
      1,
      46,
      2.2,
      IB,
      ROCK,
      0,
    ),
    p(
      "large-river-sediment-confluence-01",
      -89.133,
      36.982,
      2.2,
      16,
      2,
      C9,
      SILT,
      0.1,
    ),
    p(
      "temperate-coastal-fjord-sound-01",
      -125.905,
      49.152,
      2.8,
      180,
      6,
      III,
      ROCK,
      3.8,
    ),
    p(
      "resonant-macro-tidal-funnel-bay-01",
      -64.35,
      45.32,
      2.4,
      28,
      1.5,
      C9,
      SILT,
      15,
    ),
    p(
      "enclosed-brackish-marsh-lagoon-01",
      12.332,
      45.438,
      1.6,
      6.5,
      0.9,
      C5,
      SILT,
      1.1,
    ),
    p(
      "prealpine-glacial-fjord-lake-01",
      9.262,
      46.002,
      1.6,
      425,
      4.5,
      IB,
      ROCK,
      0,
    ),
    p(
      "high-latitude-deep-sill-fjord-01",
      7.095,
      62.105,
      2.4,
      580,
      12,
      II,
      ROCK,
      1.8,
    ),
    p(
      "intertidal-barrier-mudflat-sea-01",
      8.42,
      54.88,
      2.6,
      7.5,
      0.8,
      C7,
      SAND,
      3.4,
    ),
    p(
      "karst-travertine-cascade-lakes-01",
      15.61,
      44.88,
      1.4,
      46,
      1.5,
      C1,
      SAND,
      0,
    ),
    p(
      "mesotidal-barrier-island-lagoon-01",
      -7.86,
      36.99,
      1.8,
      9,
      1.2,
      C3,
      SAND,
      3.2,
    ),
    p(
      "submerged-tower-karst-embayment-01",
      107.085,
      20.845,
      2.4,
      18,
      2.2,
      C3,
      SILT,
      2.2,
    ),
    p(
      "endorheic-inland-alluvial-fan-01",
      22.92,
      -19.28,
      2.8,
      4,
      0.6,
      C7,
      SAND,
      0,
    ),
    p(
      "tropical-monsoon-brackish-lagoon-01",
      76.38,
      9.62,
      2,
      5.5,
      0.9,
      C7,
      SILT,
      1,
    ),
    p(
      "equatorial-karst-coral-archipelago-01",
      130.02,
      -0.16,
      2.8,
      16,
      1.8,
      IA,
      REEF,
      1.6,
    ),
    p(
      "metahaline-seagrass-carbonate-embayment-01",
      113.82,
      -25.92,
      2.6,
      9,
      1.1,
      C1,
      SAND,
      1.2,
    ),
    p(
      "temperate-tannin-stratified-fjord-01",
      167.89,
      -44.64,
      2.2,
      290,
      8,
      C5,
      ROCK,
      2.1,
    ),
    p(
      "coastal-interdunal-freshwater-lagoon-01",
      -43.12,
      -2.48,
      1.8,
      3.5,
      0.6,
      C1,
      SAND,
      2.4,
    ),
    p(
      "canyon-bedrock-river-gorge-01",
      110.82,
      30.98,
      2.8,
      120,
      4,
      C7,
      SILT,
      0.2,
    ),
    p(
      "monsoon-flood-pulse-floodplain-lake-01",
      104.05,
      12.88,
      2.6,
      10,
      1.2,
      C9,
      SILT,
      0.4,
    ),
  ]);
  return _cachedGlobalWmtsSurveys;
}

function wmtsLonToCol(lonRad: number): number {
  const col = Math.floor(
    ((lonRad + Math.PI) / (2.0 * Math.PI)) * WMTS_GRID_COLS,
  );
  return col < 0 ? 0 : col >= WMTS_GRID_COLS ? WMTS_GRID_COLS - 1 : col;
}

function wmtsLatToRow(latRad: number): number {
  const row = Math.floor(((latRad + Math.PI * 0.5) / Math.PI) * WMTS_GRID_ROWS);
  return row < 0 ? 0 : row >= WMTS_GRID_ROWS ? WMTS_GRID_ROWS - 1 : row;
}

/**
 * WMTS-style LOD-Streaming Bathymetry & Hydrological Tensor Tile Provider.
 *
 * Streams and computes per-tile `(level, x, y)` RGBA8 bathymetric & optical
 * tensors on demand as quadtree LOD tiles refine, backed by:
 * - A coarse Level-0 planetary substrate (`360x181`)
 * - A 36x18 (10-degree) 2D Spatial Grid Index over the synthetic regional patches
 * - Bounded LRU tile caching (`maxCachedTiles`, default 256) with automatic eviction
 * - Parent-to-child quadtree sub-tile upsampling (`upsampleParentTileTensor`)
 *   for zero-stall CLOD transitions while child LOD tiles compute/stream.
 *
 * @experimental Scaffolding for WMTS bathymetry streaming; not yet consumed by any renderer.
 */
export class WMTSBathymetryTensorTileProvider {
  private _tileSize: number;
  private _maxCachedTiles: number;
  private _basePlanetTensor?: BathymetryTensorSet;
  private _surveys: ReadonlyArray<WMTSRegionalBathymetrySurvey>;
  private _gridCells: number[][];
  private _seenStamp: Uint32Array;
  private _currentStamp = 0;
  private _tileCache = new Map<string, WMTSBathymetryTensorTile>();

  constructor(options?: {
    tileSize?: number;
    maxCachedTiles?: number;
    basePlanetTensor?: BathymetryTensorSet;
    surveys?: ReadonlyArray<WMTSRegionalBathymetrySurvey>;
  }) {
    this._tileSize = Math.max(8, Math.min(256, options?.tileSize ?? 64));
    this._maxCachedTiles = Math.max(16, options?.maxCachedTiles ?? 256);
    this._basePlanetTensor = options?.basePlanetTensor;
    this._surveys = options?.surveys ?? getGlobalWmtsBathymetrySurveys();

    const cells: number[][] = new Array(WMTS_GRID_COLS * WMTS_GRID_ROWS);
    for (let i = 0; i < cells.length; i++) {
      cells[i] = [];
    }
    for (let i = 0; i < this._surveys.length; i++) {
      const s = this._surveys[i];
      const c0 = wmtsLonToCol(s.west);
      const c1 = wmtsLonToCol(s.east);
      const r0 = wmtsLatToRow(s.south);
      const r1 = wmtsLatToRow(s.north);
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * WMTS_GRID_COLS;
        for (let c = c0; c <= c1; c++) {
          cells[rowBase + c].push(i);
        }
      }
    }
    this._gridCells = cells;
    this._seenStamp = new Uint32Array(this._surveys.length);
  }

  get tileSize(): number {
    return this._tileSize;
  }

  get maxCachedTiles(): number {
    return this._maxCachedTiles;
  }

  get cachedTileCount(): number {
    return this._tileCache.size;
  }

  private _ensureBasePlanetTensor(): BathymetryTensorSet {
    const globalBundled = getGlobalBundledBathymetryTensor();
    if (globalBundled !== undefined) {
      return globalBundled;
    }
    if (!this._basePlanetTensor) {
      this._basePlanetTensor = buildProceduralBathymetryTensor(360, 181);
    }
    return this._basePlanetTensor;
  }

  /**
   * Queries the 2D spatial grid index for regional surveys intersecting `rect` in O(1) time.
   */
  queryIntersectingSurveys(
    rect: WMTSTileRectangle,
  ): WMTSRegionalBathymetrySurvey[] {
    const c0 = wmtsLonToCol(rect.west);
    const c1 = wmtsLonToCol(rect.east);
    const r0 = wmtsLatToRow(rect.south);
    const r1 = wmtsLatToRow(rect.north);

    this._currentStamp = (this._currentStamp + 1) >>> 0;
    if (this._currentStamp === 0) {
      this._seenStamp.fill(0);
      this._currentStamp = 1;
    }
    const stamp = this._currentStamp;
    const seen = this._seenStamp;
    const out: WMTSRegionalBathymetrySurvey[] = [];

    for (let r = r0; r <= r1; r++) {
      const rowBase = r * WMTS_GRID_COLS;
      for (let c = c0; c <= c1; c++) {
        const bucket = this._gridCells[rowBase + c];
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          if (seen[idx] === stamp) {
            continue;
          }
          seen[idx] = stamp;
          const s = this._surveys[idx];
          if (
            rect.east >= s.west &&
            rect.west <= s.east &&
            rect.north >= s.south &&
            rect.south <= s.north
          ) {
            out.push(s);
          }
        }
      }
    }
    return out;
  }

  /**
   * Requests or computes a WMTS bathymetric tensor tile `(level, x, y)` on demand.
   * Uses the LRU cache for O(1) hits and evicts oldest tiles when exceeding `maxCachedTiles`.
   */
  requestTileTensor(
    x: number,
    y: number,
    level: number,
    waterMask?: Uint8Array,
  ): WMTSBathymetryTensorTile {
    const safeLevel = Math.max(0, Math.min(24, Math.floor(level)));
    const key = `L${safeLevel}_X${x}_Y${y}`;
    const existing = this._tileCache.get(key);
    if (existing !== undefined && waterMask === undefined) {
      this._tileCache.delete(key);
      this._tileCache.set(key, existing);
      return existing;
    }

    const rectangle = wmtsTileRectangle(x, y, safeLevel);
    const intersectingSurveys = this.queryIntersectingSurveys(rectangle);
    const basePlanet = this._ensureBasePlanetTensor();
    const size = this._tileSize;
    const bytes = new Uint8Array(size * size * 4);

    // LOD blend weight increases with quadtree level so regional surveys smoothly
    // sharpen from coarse planetary level 0 into high-detail coastal levels (L3..L14).
    const lodDetailFactor = clamp((safeLevel - 1.0) / 6.0, 0.25, 1.0);
    const dLon = (rectangle.east - rectangle.west) / size;
    const dLat = (rectangle.north - rectangle.south) / size;
    const maskSize =
      waterMask && waterMask.length > 1
        ? Math.round(Math.sqrt(waterMask.length))
        : 1;

    for (let row = 0; row < size; row++) {
      const latRad = rectangle.north - (row + 0.5) * dLat;
      for (let col = 0; col < size; col++) {
        const lonRad = rectangle.west + (col + 0.5) * dLon;
        let state = sampleBathymetryTensor(basePlanet, lonRad, latRad);

        // Evaluate only the spatially-indexed regional surveys overlapping this tile
        for (let sIdx = 0; sIdx < intersectingSurveys.length; sIdx++) {
          const s = intersectingSurveys[sIdx];
          if (
            lonRad < s.west ||
            lonRad > s.east ||
            latRad < s.south ||
            latRad > s.north
          ) {
            continue;
          }
          const distRad = Math.hypot(
            lonRad - s.centerLonRad,
            latRad - s.centerLatRad,
          );
          if (distRad < s.radiusRad) {
            const radialWeight = 1.0 - distRad / s.radiusRad;
            const smoothWeight =
              radialWeight * radialWeight * (3.0 - 2.0 * radialWeight);
            const surveyState: DecodedBathymetryState = {
              depthMeters:
                s.shelfDepthMeters +
                (s.maxDepthMeters - s.shelfDepthMeters) * smoothWeight,
              jerlovType: s.jerlovType,
              substrateType: s.substrateType,
              tidalRangeMeters: s.tidalRangeMeters,
            };
            state = blendBathymetryLOD(
              state,
              surveyState,
              smoothWeight * lodDetailFactor,
            );
          }
        }

        // Couple with tile water-mask SDF if provided (shoreline -> continental shelf)
        if (waterMask !== undefined) {
          let maskVal = 255;
          if (waterMask.length === 1) {
            maskVal = waterMask[0];
          } else if (maskSize > 1) {
            const mr = Math.min(
              maskSize - 1,
              Math.floor((row / size) * maskSize),
            );
            const mc = Math.min(
              maskSize - 1,
              Math.floor((col / size) * maskSize),
            );
            maskVal = waterMask[mr * maskSize + mc];
          }
          if (maskVal <= 112) {
            state.depthMeters = 0.0;
          } else if (maskVal < 168) {
            const shoreRamp = (maskVal - 112) / (168 - 112);
            state.depthMeters *= shoreRamp * shoreRamp;
          }
        }

        const dst = (row * size + col) * 4;
        bytes[dst] = encodeDepth(state.depthMeters);
        bytes[dst + 1] = encodeJerlovType(state.jerlovType);
        bytes[dst + 2] = encodeSubstrate(state.substrateType);
        bytes[dst + 3] = encodeTidalRange(state.tidalRangeMeters);
      }
    }

    const tile: WMTSBathymetryTensorTile = {
      level: safeLevel,
      x,
      y,
      width: size,
      height: size,
      rectangle,
      bathymetryBytes: bytes,
      surveysEvaluated: intersectingSurveys.length,
      upsampledFromParent: false,
    };

    if (waterMask === undefined) {
      if (this._tileCache.size >= this._maxCachedTiles) {
        const oldestKey = this._tileCache.keys().next().value;
        if (oldestKey !== undefined) {
          this._tileCache.delete(oldestKey);
        }
      }
      this._tileCache.set(key, tile);
    }
    return tile;
  }

  /**
   * Bilinearly upsamples an ancestor WMTS tensor tile `(parentTile.level, parentTile.x, parentTile.y)`
   * into a descendant quadtree tile `(childLevel, childX, childY)`.
   *
   * Matches Cesium's `waterMaskTranslationAndScale` quadtree fallback so child
   * terrain tiles render with immediate, continuous bathymetry while their own
   * higher-LOD tensor tile streams asynchronously.
   */
  upsampleParentTileTensor(
    parentTile: WMTSBathymetryTensorTile,
    childX: number,
    childY: number,
    childLevel: number,
  ): WMTSBathymetryTensorTile {
    const levelDelta = Math.max(0, childLevel - parentTile.level);
    const scale = 1.0 / Math.pow(2, levelDelta);
    const localX = childX - (parentTile.x << levelDelta);
    const localY = childY - (parentTile.y << levelDelta);
    const uOffset = clamp(localX * scale, 0.0, 1.0 - scale);
    const vOffset = clamp(localY * scale, 0.0, 1.0 - scale);

    const w = parentTile.width;
    const h = parentTile.height;
    const src = parentTile.bathymetryBytes;
    const dst = new Uint8Array(w * h * 4);

    for (let row = 0; row < h; row++) {
      const v = vOffset + ((row + 0.5) / h) * scale;
      const fy = clamp(v * h - 0.5, 0.0, h - 1.0);
      const y0 = Math.floor(fy);
      const y1 = Math.min(y0 + 1, h - 1);
      const wy = fy - y0;

      for (let col = 0; col < w; col++) {
        const u = uOffset + ((col + 0.5) / w) * scale;
        const fx = clamp(u * w - 0.5, 0.0, w - 1.0);
        const x0 = Math.floor(fx);
        const x1 = Math.min(x0 + 1, w - 1);
        const wx = fx - x0;

        const i00 = (y0 * w + x0) * 4;
        const i10 = (y0 * w + x1) * 4;
        const i01 = (y1 * w + x0) * 4;
        const i11 = (y1 * w + x1) * 4;
        const nearest =
          wy >= 0.5 ? (wx >= 0.5 ? i11 : i01) : wx >= 0.5 ? i10 : i00;
        const outIdx = (row * w + col) * 4;

        for (let c = 0; c < 4; c++) {
          if (c === 1 || c === 2) {
            dst[outIdx + c] = src[nearest + c];
          } else {
            const top = src[i00 + c] * (1.0 - wx) + src[i10 + c] * wx;
            const bot = src[i01 + c] * (1.0 - wx) + src[i11 + c] * wx;
            dst[outIdx + c] = Math.round(top * (1.0 - wy) + bot * wy);
          }
        }
      }
    }

    return {
      level: childLevel,
      x: childX,
      y: childY,
      width: w,
      height: h,
      rectangle: wmtsTileRectangle(childX, childY, childLevel),
      bathymetryBytes: dst,
      surveysEvaluated: parentTile.surveysEvaluated,
      upsampledFromParent: true,
    };
  }

  /**
   * Samples the LOD-appropriate WMTS tensor tile at `(longitudeRad, latitudeRad, level)`.
   */
  sampleAtLonLat(
    longitudeRad: number,
    latitudeRad: number,
    level: number,
  ): DecodedBathymetryState {
    const coord = wmtsCoordAtLonLat(longitudeRad, latitudeRad, level);
    const tile = this.requestTileTensor(coord.x, coord.y, coord.level);
    const rect = tile.rectangle;
    const u = clamp(
      (longitudeRad - rect.west) / Math.max(rect.east - rect.west, 1e-12),
      0.0,
      1.0,
    );
    const v = clamp(
      (rect.north - latitudeRad) / Math.max(rect.north - rect.south, 1e-12),
      0.0,
      1.0,
    );
    const w = tile.width;
    const h = tile.height;
    const fx = clamp(u * w - 0.5, 0.0, w - 1.0);
    const fy = clamp(v * h - 0.5, 0.0, h - 1.0);
    const x0 = Math.floor(fx);
    const x1 = Math.min(x0 + 1, w - 1);
    const y0 = Math.floor(fy);
    const y1 = Math.min(y0 + 1, h - 1);
    const wx = fx - x0;
    const wy = fy - y0;
    const buf = tile.bathymetryBytes;
    const i00 = (y0 * w + x0) * 4;
    const i10 = (y0 * w + x1) * 4;
    const i01 = (y1 * w + x0) * 4;
    const i11 = (y1 * w + x1) * 4;
    const nearest = wy >= 0.5 ? (wx >= 0.5 ? i11 : i01) : wx >= 0.5 ? i10 : i00;
    const sampleChan = (c: number): number => {
      const top = buf[i00 + c] * (1.0 - wx) + buf[i10 + c] * wx;
      const bot = buf[i01 + c] * (1.0 - wx) + buf[i11 + c] * wx;
      return top * (1.0 - wy) + bot * wy;
    };
    return {
      depthMeters: decodeDepth(sampleChan(0)),
      jerlovType: decodeJerlovType(buf[nearest + 1]),
      substrateType: decodeSubstrate(buf[nearest + 2]),
      tidalRangeMeters: decodeTidalRange(sampleChan(3)),
    };
  }
}
