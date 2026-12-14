/**
 * [WIP] Global camera-following vegetation streaming groundwork for
 * {@link VegetationScatterCollection}.
 *
 * Provides deterministic snapped WGS84 streaming cells, latitude/elevation
 * procedural biome resolution, terrain elevation & ocean-water exclusion grid
 * sampling, and a bounded async `tileProvider` hook for future ESA WorldCover /
 * Overture Landcover PMTiles streaming.
 *
 * Strictly free of `Renderer/WebGPU` imports.
 *
 * @experimental [WIP] Global vegetation streaming groundwork; full planetary
 *   land-cover PMTiles streaming and multi-LOD foliage meshes are in progress.
 * @module Scene/VegetationGlobalStreaming
 */

import { Cartographic } from "@cesium/core";
import type {
  VegetationBiomeProfile,
  VegetationSpeciesConfig,
} from "./VegetationScatterCollection.js";

const EARTH_RADIUS_M = 6378137.0;
const DEG_PER_RAD = 180.0 / Math.PI;
const MAX_STREAMING_LAT_RAD = (84.0 * Math.PI) / 180.0;

/** Permissive external land-cover/DEM tile payload returned by an async `tileProvider`. */
export interface VegetationGlobalTileData {
  readonly demHeightsMeters?: Float32Array | readonly number[];
  readonly worldCoverClasses?: Uint8Array | readonly number[];
  readonly canopyHeightsMeters?: Float32Array | readonly number[];
  readonly gridWidth: number;
  readonly gridHeight: number;
}

/** Async streaming hook for plugging ESA WorldCover / Overture Landcover tiles into global scatter. */
export type VegetationTileProvider = (request: {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
  readonly cellKey: string;
  readonly biome: VegetationBiomeProfile;
}) => Promise<VegetationGlobalTileData | null>;

export interface GlobalBiomeResolution {
  readonly biome: VegetationBiomeProfile;
  readonly worldCoverCode: number;
  readonly species: readonly VegetationSpeciesConfig[];
}

export interface SnappedGlobalVegetationCell {
  readonly cellLonIdx: number;
  readonly cellLatIdx: number;
  readonly cellKey: string;
  readonly cellSeed: number;
  readonly centerLonRad: number;
  readonly centerLatRad: number;
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
}

export interface SampledGlobalVegetationGrid {
  readonly gridWidth: number;
  readonly gridHeight: number;
  readonly demHeightsMeters: Float32Array;
  readonly worldCoverClasses: Uint8Array;
  readonly meanElevationMeters: number;
  readonly waterRejectedCells: number;
  readonly terrainSampled: boolean;
  readonly elevationHash: number;
}

export interface VegetationStreamingStats {
  readonly wip: true;
  readonly mode: "global-streaming" | "static-patch";
  readonly active: boolean;
  readonly activeCellKey: string;
  readonly biome: VegetationBiomeProfile;
  readonly instanceCount: number;
  readonly waterRejectedCells: number;
  readonly meanElevationMeters: number;
  readonly terrainSampled: boolean;
  readonly providerActive: boolean;
}

const BIOME_SPECIES: Record<
  VegetationBiomeProfile,
  readonly VegetationSpeciesConfig[]
> = {
  "tropical-canopy": [
    {
      speciesId: 1,
      weight: 0.55,
      minHeightMeters: 12.0,
      maxHeightMeters: 26.0,
    },
    { speciesId: 0, weight: 0.45, minHeightMeters: 7.0, maxHeightMeters: 16.0 },
  ],
  "chaparral-shrub": [
    { speciesId: 2, weight: 0.6, minHeightMeters: 3.0, maxHeightMeters: 8.5 },
    { speciesId: 3, weight: 0.4, minHeightMeters: 1.8, maxHeightMeters: 5.0 },
  ],
  "temperate-forest": [
    { speciesId: 0, weight: 0.45, minHeightMeters: 7.0, maxHeightMeters: 18.0 },
    { speciesId: 1, weight: 0.35, minHeightMeters: 5.0, maxHeightMeters: 13.0 },
    { speciesId: 2, weight: 0.2, minHeightMeters: 3.0, maxHeightMeters: 8.0 },
  ],
  "boreal-conifer": [
    { speciesId: 0, weight: 0.75, minHeightMeters: 8.0, maxHeightMeters: 19.0 },
    { speciesId: 1, weight: 0.25, minHeightMeters: 4.0, maxHeightMeters: 10.0 },
  ],
  "alpine-rock": [
    { speciesId: 3, weight: 0.65, minHeightMeters: 1.8, maxHeightMeters: 4.5 },
    { speciesId: 0, weight: 0.35, minHeightMeters: 2.5, maxHeightMeters: 6.0 },
  ],
};

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function hashGridPair(a: number, b: number, baseSeed: number): number {
  let h =
    (Math.imul(a | 0, 73856093) ^ Math.imul(b | 0, 19349663) ^ baseSeed) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * [WIP] Resolves a latitude- and elevation-driven global biome profile anywhere
 * on Earth until replaced by streamed ESA WorldCover / Overture land-cover tiles.
 */
export function resolveGlobalVegetationBiome(
  _lonRad: number,
  latRad: number,
  elevationMeters = 0.0,
): GlobalBiomeResolution {
  const absLatDeg = Math.abs(latRad * DEG_PER_RAD);
  if (elevationMeters > 2600.0 || absLatDeg > 68.0) {
    return {
      biome: "alpine-rock",
      worldCoverCode: 60,
      species: BIOME_SPECIES["alpine-rock"],
    };
  }
  if (absLatDeg < 18.0) {
    return {
      biome: "tropical-canopy",
      worldCoverCode: 10,
      species: BIOME_SPECIES["tropical-canopy"],
    };
  }
  if (absLatDeg < 30.0) {
    return {
      biome: "chaparral-shrub",
      worldCoverCode: 20,
      species: BIOME_SPECIES["chaparral-shrub"],
    };
  }
  if (absLatDeg < 53.0) {
    return {
      biome: "temperate-forest",
      worldCoverCode: 10,
      species: BIOME_SPECIES["temperate-forest"],
    };
  }
  return {
    biome: "boreal-conifer",
    worldCoverCode: 10,
    species: BIOME_SPECIES["boreal-conifer"],
  };
}

/**
 * Quantizes any WGS84 `(lonRad, latRad)` onto a world-locked global cell grid so
 * panning inside a cell never causes instances to swim, while flying to a new
 * region seamlessly re-anchors the scatter window.
 */
export function computeSnappedGlobalVegetationCell(
  lonRad: number,
  latRad: number,
  cellStepMeters = 240.0,
  activeSpanMeters = 950.0,
  baseSeed = 2026,
): SnappedGlobalVegetationCell {
  const safeLat = clampNum(
    latRad,
    -MAX_STREAMING_LAT_RAD,
    MAX_STREAMING_LAT_RAD,
  );
  const stepM = Math.max(40.0, cellStepMeters);
  const spanM = Math.max(stepM, activeSpanMeters);

  const stepLatRad = stepM / EARTH_RADIUS_M;
  const cellLatIdx = Math.round(safeLat / stepLatRad);
  const centerLatRad = clampNum(
    cellLatIdx * stepLatRad,
    -MAX_STREAMING_LAT_RAD,
    MAX_STREAMING_LAT_RAD,
  );
  const cosLat = Math.max(0.15, Math.cos(centerLatRad));
  const stepLonRad = stepM / (EARTH_RADIUS_M * cosLat);
  const cellLonIdx = Math.round(lonRad / stepLonRad);
  const centerLonRad = cellLonIdx * stepLonRad;

  const halfLat = (0.5 * spanM) / EARTH_RADIUS_M;
  const halfLon = (0.5 * spanM) / (EARTH_RADIUS_M * cosLat);

  return {
    cellLonIdx,
    cellLatIdx,
    cellKey: `${cellLonIdx}:${cellLatIdx}`,
    cellSeed: hashGridPair(cellLonIdx, cellLatIdx, baseSeed),
    centerLonRad,
    centerLatRad,
    west: centerLonRad - halfLon,
    south: clampNum(
      centerLatRad - halfLat,
      -MAX_STREAMING_LAT_RAD,
      MAX_STREAMING_LAT_RAD,
    ),
    east: centerLonRad + halfLon,
    north: clampNum(
      centerLatRad + halfLat,
      -MAX_STREAMING_LAT_RAD,
      MAX_STREAMING_LAT_RAD,
    ),
  };
}

const _scratchCarto = new Cartographic();

export interface GlobalGridSampleOptions {
  readonly defaultWorldCoverCode: number;
  readonly minLandElevationMeters?: number;
  readonly elevationSampler?: (
    lonRad: number,
    latRad: number,
  ) => number | undefined;
  readonly waterSampler?: (lonRad: number, latRad: number) => boolean;
  readonly globe?: {
    getHeight?: (cartographic: Cartographic) => number | undefined;
  };
  readonly demOut?: Float32Array;
  readonly coverOut?: Uint8Array;
}

/**
 * Samples terrain elevations and water-exclusion classes over an active global
 * streaming cell. Marks submerged/water cells with ESA WorldCover class `80`
 * (permanent water → zero vegetation density).
 */
export function sampleGlobalVegetationGrid(
  bounds: {
    readonly west: number;
    readonly south: number;
    readonly east: number;
    readonly north: number;
  },
  gridWidth: number,
  gridHeight: number,
  options: GlobalGridSampleOptions,
): SampledGlobalVegetationGrid {
  const gw = Math.max(2, Math.floor(gridWidth));
  const gh = Math.max(2, Math.floor(gridHeight));
  const total = gw * gh;
  const dem =
    options.demOut && options.demOut.length === total
      ? options.demOut
      : new Float32Array(total);
  const cover =
    options.coverOut && options.coverOut.length === total
      ? options.coverOut
      : new Uint8Array(total);

  const dLon = bounds.east - bounds.west;
  const dLat = bounds.north - bounds.south;
  const minLandElev = options.minLandElevationMeters ?? 1.0;
  const defaultCode = options.defaultWorldCoverCode;

  let sampledCount = 0;
  let elevSum = 0.0;
  let waterRejected = 0;
  let hash = 2166136261 >>> 0;

  for (let sy = 0; sy < gh; sy++) {
    const lat = bounds.south + ((sy + 0.5) / gh) * dLat;
    for (let sx = 0; sx < gw; sx++) {
      const lon = bounds.west + ((sx + 0.5) / gw) * dLon;
      const idx = sy * gw + sx;

      let h: number | undefined;
      if (options.elevationSampler) {
        h = options.elevationSampler(lon, lat);
      } else if (
        options.globe &&
        typeof options.globe.getHeight === "function"
      ) {
        _scratchCarto.longitude = lon;
        _scratchCarto.latitude = lat;
        _scratchCarto.height = 0.0;
        h = options.globe.getHeight(_scratchCarto);
      }

      const hasElev = typeof h === "number" && Number.isFinite(h);
      const elev = hasElev ? h! : 0.0;
      dem[idx] = elev;
      if (hasElev) {
        sampledCount += 1;
        elevSum += elev;
      }

      let isWater = false;
      if (options.waterSampler) {
        isWater = options.waterSampler(lon, lat) === true;
      } else if (hasElev && elev <= minLandElev) {
        isWater = true;
      }

      if (isWater) {
        cover[idx] = 80;
        waterRejected += 1;
      } else {
        cover[idx] = defaultCode;
      }

      const qElev = Math.round(elev * 4.0) | 0;
      hash =
        Math.imul(hash ^ (qElev & 0xffff) ^ (cover[idx] << 16), 16777619) >>> 0;
    }
  }

  return {
    gridWidth: gw,
    gridHeight: gh,
    demHeightsMeters: dem,
    worldCoverClasses: cover,
    meanElevationMeters: sampledCount > 0 ? elevSum / sampledCount : 0.0,
    waterRejectedCells: waterRejected,
    terrainSampled: sampledCount > 0,
    elevationHash: hash,
  };
}
