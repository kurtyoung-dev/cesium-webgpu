/**
 * Backend-agnostic planetary biome vegetation scatter collection, ENU frame
 * helper, double-float RTE encoder, Crysis main-bend wind evaluator, and
 * deterministic CPU twin / WebGL2 fallback matching `VegetationScatter.wgsl`.
 *
 * Strictly opt-in (`show = false` or zero collections allocate nothing) and free
 * of `Renderer/WebGPU` imports.
 *
 * @module Scene/VegetationScatterCollection
 */

import { Cartesian3, Cartographic, Ellipsoid } from "@cesium/core";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import { renderWebGLVegetationScatter } from "./WebGLVegetationScatterRenderer.js";
import {
  selectModelLodStage,
  type ModelLodSelectionResult,
} from "./Model/ModelLodChain.js";
import {
  computeSnappedGlobalVegetationCell,
  resolveGlobalVegetationBiome,
  sampleGlobalVegetationGrid,
  type VegetationGlobalTileData,
  type VegetationStreamingStats,
  type VegetationTileProvider,
} from "./VegetationGlobalStreaming.js";

export {
  computeSnappedGlobalVegetationCell,
  resolveGlobalVegetationBiome,
  sampleGlobalVegetationGrid,
  type VegetationGlobalTileData,
  type VegetationStreamingStats,
  type VegetationTileProvider,
};

/** Hard per-batch ceiling matching `WebGPUGPUCuller` (65,536 instances). */
export const VEGETATION_MAX_INSTANCES = 65536;

/** Byte size of one vegetation instance record in GPU and CPU buffers. */
export const VEGETATION_INSTANCE_STRIDE_BYTES = 48;

/** Number of 32-bit scalar slots per vegetation instance record. */
export const VEGETATION_INSTANCE_FLOATS = 12;

export type VegetationBiomeProfile =
  | "temperate-forest"
  | "boreal-conifer"
  | "tropical-canopy"
  | "chaparral-shrub"
  | "alpine-rock";

export interface VegetationSpeciesConfig {
  readonly speciesId: number;
  readonly url?: string;
  readonly weight?: number;
  readonly minHeightMeters?: number;
  readonly maxHeightMeters?: number;
  readonly isGrassCard?: boolean;
}

export interface VegetationScatterOptions {
  show?: boolean;
  west?: number;
  south?: number;
  east?: number;
  north?: number;
  seed?: number;
  gridCols?: number;
  gridRows?: number;
  maxInstances?: number;
  biome?: VegetationBiomeProfile;
  species?: readonly VegetationSpeciesConfig[];
  demHeightsMeters?: Float32Array | readonly number[];
  canopyHeightsMeters?: Float32Array | readonly number[];
  worldCoverClasses?: Uint8Array | readonly number[];
  gridWidth?: number;
  gridHeight?: number;
  windX?: number;
  windY?: number;
  bendScale?: number;
  /**
   * [WIP] Enables camera-following snapped global streaming cells with
   * automatic latitude/elevation biome classification, terrain height
   * clamping (`globe.getHeight`), ocean-water exclusion, and optional async
   * `tileProvider` land-cover streaming.
   */
  globalStreaming?: boolean;
  /** World-locked cell snap step in meters when `globalStreaming` is enabled. */
  cellStepMeters?: number;
  /** Active scatter window width/height in meters around the snapped cell. */
  activeSpanMeters?: number;
  /** Altitude above terrain (meters) beyond which near-field scatter hides. */
  maxStreamingAltitudeMeters?: number;
  /** Minimum terrain elevation (meters) treated as land when no `waterSampler` is set. */
  minLandElevationMeters?: number;
  /** Resolution of the per-cell terrain/water sampling grid (`sampleGridSize x sampleGridSize`). */
  sampleGridSize?: number;
  /** When `true` (default in `globalStreaming`), biome/species adapt to camera latitude & elevation. */
  autoBiome?: boolean;
  /** Optional synchronous terrain elevation sampler `(lonRad, latRad) => meters | undefined`. */
  elevationSampler?: (lonRad: number, latRad: number) => number | undefined;
  /** Optional synchronous water-exclusion predicate `(lonRad, latRad) => boolean`. */
  waterSampler?: (lonRad: number, latRad: number) => boolean;
  /** Optional async ESA WorldCover / Overture Landcover streaming provider hook. */
  tileProvider?: VegetationTileProvider;
  /** Optional explicit Globe reference for `globe.getHeight` sampling when not on `frameState`. */
  globe?: { getHeight?: (cartographic: Cartographic) => number | undefined };
}

export interface GeodeticEnuFrame {
  readonly east: readonly [number, number, number];
  readonly north: readonly [number, number, number];
  readonly up: readonly [number, number, number];
}

export interface RteHighLowSplit {
  readonly high: readonly [number, number, number];
  readonly low: readonly [number, number, number];
}

export interface VegetationScatterInstanceBuffer {
  readonly instanceCount: number;
  readonly buffer: ArrayBuffer;
  readonly floatView: Float32Array;
  readonly uintView: Uint32Array;
  readonly regionOriginHigh: readonly [number, number, number];
  readonly regionOriginLow: readonly [number, number, number];
  readonly enuFrame: GeodeticEnuFrame;
}

export interface WebGL2VegetationFallbackBatch {
  readonly instanceCount: number;
  readonly castsCsmShadow: boolean;
  readonly windOffsetXY: readonly [number, number];
  readonly dominantLod: ModelLodSelectionResult;
  readonly instanceData: VegetationScatterInstanceBuffer;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Computes orthonormal local WGS84 East/North/Up basis at ECEF position `(x, y, z)`. */
export function computeGeodeticEnuFrame(
  ecefX: number,
  ecefY: number,
  ecefZ: number,
): GeodeticEnuFrame {
  const pos = new Cartesian3(ecefX, ecefY, ecefZ);
  const up = Ellipsoid.WGS84.geodeticSurfaceNormal(pos, new Cartesian3());
  if (!up) {
    return {
      east: [1, 0, 0],
      north: [0, 1, 0],
      up: [0, 0, 1],
    };
  }
  const east = new Cartesian3(-up.y, up.x, 0.0);
  if (Cartesian3.magnitudeSquared(east) < 1e-12) {
    Cartesian3.clone(Cartesian3.UNIT_X, east);
  } else {
    Cartesian3.normalize(east, east);
  }
  const north = Cartesian3.cross(up, east, new Cartesian3());
  Cartesian3.normalize(north, north);
  return {
    east: [east.x, east.y, east.z],
    north: [north.x, north.y, north.z],
    up: [up.x, up.y, up.z],
  };
}

/** Splits an ECEF `f64` coordinate into exact double-float `(high, low)` `f32` RTE parts. */
export function encodeRteHighLow(
  x: number,
  y: number,
  z: number,
): RteHighLowSplit {
  const hx = Math.fround(x);
  const hy = Math.fround(y);
  const hz = Math.fround(z);
  return {
    high: [hx, hy, hz],
    low: [Math.fround(x - hx), Math.fround(y - hy), Math.fround(z - hz)],
  };
}

/**
 * Evaluates length-preserving Crysis main-bend stem displacement in local ENU
 * coordinates (`localZ` is vertical along `geodeticSurfaceNormal`).
 */
export function evaluateCrysisMainBend(
  localX: number,
  localY: number,
  localZ: number,
  windX: number,
  windY: number,
  bendScale = 0.08,
): [number, number, number] {
  const origLen = Math.hypot(localX, localY, localZ);
  if (origLen <= 1e-6 || localZ <= 0.0) {
    return [localX, localY, localZ];
  }
  const bendFactor = Math.max(0.0, localZ) * Math.max(0.0, localZ) * bendScale;
  const bx = localX + windX * bendFactor;
  const by = localY + windY * bendFactor;
  const newLen = Math.hypot(bx, by, localZ) || 1.0;
  const preserve = origLen / newLen;
  return [bx * preserve, by * preserve, localZ * preserve];
}

/**
 * Deterministic PCG integer hash matching `VegetationScatter.wgsl` (`pcg_hash`)
 * so GPU compute and WebGL2 CPU twin scatter identical placements.
 */
export function pcgHashU32(input: number): number {
  const state = (Math.imul(input >>> 0, 747796405) + 2891336453) >>> 0;
  const shift = ((state >>> 28) + 4) >>> 0;
  let word = Math.imul((state >>> shift) ^ state, 277803737) >>> 0;
  word = ((word >>> 22) ^ word) >>> 0;
  return word;
}

function hashToUnitFloat(u32: number): number {
  return (u32 & 0xffffff) / 16777216.0;
}

function resolveBiomeDensityMultiplier(worldCoverCode: number): number {
  if (worldCoverCode === 10) {
    return 1.0;
  }
  if (worldCoverCode === 20) {
    return 0.7;
  }
  if (worldCoverCode === 30) {
    return 0.45;
  }
  if (worldCoverCode === 60) {
    return 0.15;
  }
  if (worldCoverCode === 80 || worldCoverCode === 50) {
    return 0.0;
  }
  return 0.65;
}

/**
 * Runs deterministic jittered-grid CPU scatter over the geographic rectangle,
 * writing packed 48-byte RTE records matching `VegetationScatter.wgsl`.
 */
export function scatterVegetationCpuTwin(
  options: VegetationScatterOptions,
): VegetationScatterInstanceBuffer {
  const maxInst = clamp(
    Math.floor(options.maxInstances ?? VEGETATION_MAX_INSTANCES),
    0,
    VEGETATION_MAX_INSTANCES,
  );
  const cols = Math.max(1, Math.floor(options.gridCols ?? 32));
  const rows = Math.max(1, Math.floor(options.gridRows ?? 32));
  const seed = (options.seed ?? 1337) >>> 0;

  const west = options.west ?? -2.138;
  const south = options.south ?? 0.659;
  const east = options.east ?? -2.137;
  const north = options.north ?? 0.66;
  const midLon = 0.5 * (west + east);
  const midLat = 0.5 * (south + north);
  const midEcef = Cartesian3.fromRadians(midLon, midLat, 0.0);
  const originSplit = encodeRteHighLow(midEcef.x, midEcef.y, midEcef.z);
  const enuFrame = computeGeodeticEnuFrame(midEcef.x, midEcef.y, midEcef.z);

  const speciesList =
    options.species && options.species.length > 0
      ? options.species
      : [
          {
            speciesId: 0,
            weight: 1.0,
            minHeightMeters: 4.0,
            maxHeightMeters: 14.0,
          },
        ];

  const gridW = Math.max(1, Math.floor(options.gridWidth ?? 0));
  const gridH = Math.max(1, Math.floor(options.gridHeight ?? 0));
  const dLon = east - west;
  const dLat = north - south;

  const buffer = new ArrayBuffer(maxInst * VEGETATION_INSTANCE_STRIDE_BYTES);
  const floatView = new Float32Array(buffer);
  const uintView = new Uint32Array(buffer);

  let count = 0;
  for (let gy = 0; gy < rows && count < maxInst; gy++) {
    for (let gx = 0; gx < cols && count < maxInst; gx++) {
      const cellId = gy * cols + gx;
      const h0 = pcgHashU32(cellId ^ seed);
      const h1 = pcgHashU32(h0 ^ 0x9e3779b9);
      const h2 = pcgHashU32(h1 ^ 0x85ebca6b);

      const uCell = (gx + 0.15 + 0.7 * hashToUnitFloat(h0)) / cols;
      const vCell = (gy + 0.15 + 0.7 * hashToUnitFloat(h1)) / rows;
      const lon = west + uCell * dLon;
      const lat = south + vCell * dLat;

      let heightM = 0.0;
      let canopyScale = 1.0;
      let densityGate = 1.0;

      if (gridW > 0 && gridH > 0) {
        const sx = clamp(Math.floor(uCell * gridW), 0, gridW - 1);
        const sy = clamp(Math.floor(vCell * gridH), 0, gridH - 1);
        const gIdx = sy * gridW + sx;
        if (
          options.demHeightsMeters &&
          gIdx < options.demHeightsMeters.length
        ) {
          heightM = options.demHeightsMeters[gIdx] ?? 0.0;
        }
        if (
          options.worldCoverClasses &&
          gIdx < options.worldCoverClasses.length
        ) {
          densityGate = resolveBiomeDensityMultiplier(
            options.worldCoverClasses[gIdx] ?? 10,
          );
        }
        if (
          options.canopyHeightsMeters &&
          gIdx < options.canopyHeightsMeters.length
        ) {
          canopyScale = clamp(
            (options.canopyHeightsMeters[gIdx] ?? 8.0) / 10.0,
            0.25,
            2.5,
          );
        }
      }

      if (hashToUnitFloat(h2) > densityGate) {
        continue;
      }

      const pos = Cartesian3.fromRadians(lon, lat, heightM);
      const rte = encodeRteHighLow(pos.x, pos.y, pos.z);
      const speciesIdx = h1 % speciesList.length;
      const sp = speciesList[speciesIdx];
      const baseScale =
        ((sp.minHeightMeters ?? 4.0) +
          hashToUnitFloat(h0 >>> 8) *
            Math.max(
              0.5,
              (sp.maxHeightMeters ?? 14.0) - (sp.minHeightMeters ?? 4.0),
            )) /
        10.0;

      const fOff = count * VEGETATION_INSTANCE_FLOATS;
      floatView[fOff + 0] = rte.high[0];
      floatView[fOff + 1] = rte.high[1];
      floatView[fOff + 2] = rte.high[2];
      floatView[fOff + 3] = rte.low[0];
      floatView[fOff + 4] = rte.low[1];
      floatView[fOff + 5] = rte.low[2];
      floatView[fOff + 6] = hashToUnitFloat(h2) * Math.PI * 2.0;
      floatView[fOff + 7] = clamp(baseScale * canopyScale, 0.25, 3.0);
      uintView[fOff + 8] = (sp.speciesId ?? speciesIdx) >>> 0;
      uintView[fOff + 9] = cellId >>> 0;
      floatView[fOff + 10] = hashToUnitFloat(h1 >>> 4) * Math.PI * 2.0;
      uintView[fOff + 11] = sp.isGrassCard ? 1 : 0;
      count += 1;
    }
  }

  return {
    instanceCount: count,
    buffer,
    floatView,
    uintView,
    regionOriginHigh: originSplit.high,
    regionOriginLow: originSplit.low,
    enuFrame,
  };
}

/**
 * Scene-layer planetary vegetation scatter collection supporting compute-driven
 * WebGPU rendering, deterministic WebGL2 CPU-instanced fallback, and `[WIP]`
 * camera-following global streaming (`globalStreaming: true`).
 */
export class VegetationScatterCollection {
  show: boolean;
  readonly options: VegetationScatterOptions;
  private _cpuCache: VegetationScatterInstanceBuffer | null = null;
  private _dirty = true;
  private _destroyed = false;
  /** @internal */
  _contentRevision = 0;
  /** @internal */
  _cpuSyncedBuffer: VegetationScatterInstanceBuffer | null = null;
  private _activeCellKey = "";
  private _lastElevationHash = -1;
  private _framesSinceTerrainSample = 999;
  private _baseSeed: number;
  private _scratchDem: Float32Array | undefined;
  private _scratchCover: Uint8Array | undefined;
  private _scratchTarget = new Cartesian3();
  private _scratchCarto = new Cartographic();
  private _tileCache = new Map<string, VegetationGlobalTileData | null>();
  private _tileInFlight = new Set<string>();
  private _streamingStats: VegetationStreamingStats;

  constructor(options: VegetationScatterOptions) {
    this.show = options.show === true;
    this._baseSeed = (options.seed ?? 1337) >>> 0;
    this.options = {
      west: -2.138,
      south: 0.659,
      east: -2.137,
      north: 0.66,
      ...options,
      maxInstances: clamp(
        options.maxInstances ?? VEGETATION_MAX_INSTANCES,
        0,
        VEGETATION_MAX_INSTANCES,
      ),
    };
    this._streamingStats = {
      wip: true,
      mode: this.options.globalStreaming ? "global-streaming" : "static-patch",
      active: this.show,
      activeCellKey: this.options.globalStreaming ? "" : "static",
      biome: this.options.biome ?? "temperate-forest",
      instanceCount: 0,
      waterRejectedCells: 0,
      meanElevationMeters: 0.0,
      terrainSampled: false,
      providerActive: typeof this.options.tileProvider === "function",
    };
  }

  /** Live telemetry for the active static or `[WIP]` global streaming vegetation window. */
  get streamingStats(): VegetationStreamingStats {
    return this._streamingStats;
  }

  isDestroyed(): boolean {
    return this._destroyed;
  }

  destroy(): undefined {
    this._cpuCache = null;
    this._cpuSyncedBuffer = null;
    this._tileCache.clear();
    this._tileInFlight.clear();
    this._destroyed = true;
    return undefined;
  }

  markDirty(): void {
    this._dirty = true;
    this._lastElevationHash = -1;
    this._contentRevision += 1;
  }

  private _updateGlobalStreaming(frameState: {
    camera?: {
      positionWC?: Cartesian3;
      directionWC?: Cartesian3;
      positionCartographic?: Cartographic;
    };
    scene?: {
      globe?: { getHeight?: (c: Cartographic) => number | undefined };
    };
  }): void {
    const cam = frameState?.camera;
    const camPos = cam?.positionWC;
    if (!camPos) {
      return;
    }
    const camCarto =
      cam?.positionCartographic ??
      Ellipsoid.WGS84.cartesianToCartographic(camPos, this._scratchCarto);
    if (!camCarto) {
      return;
    }

    const globe = this.options.globe ?? frameState?.scene?.globe;
    const maxAlt = this.options.maxStreamingAltitudeMeters ?? 8500.0;

    // Anchor slightly ahead of the camera along view direction (projected onto
    // ellipsoid horizon range) so trees populate the ground in front of the view.
    let anchorLon = camCarto.longitude;
    let anchorLat = camCarto.latitude;
    const camDir = cam?.directionWC;
    if (camDir && camCarto.height < maxAlt) {
      const lookAheadM = clamp(camCarto.height * 1.35, 60.0, 420.0);
      this._scratchTarget.x = camPos.x + camDir.x * lookAheadM;
      this._scratchTarget.y = camPos.y + camDir.y * lookAheadM;
      this._scratchTarget.z = camPos.z + camDir.z * lookAheadM;
      const ahead = Ellipsoid.WGS84.cartesianToCartographic(
        this._scratchTarget,
        this._scratchCarto,
      );
      if (ahead) {
        anchorLon = ahead.longitude;
        anchorLat = ahead.latitude;
      }
    }

    const cell = computeSnappedGlobalVegetationCell(
      anchorLon,
      anchorLat,
      this.options.cellStepMeters ?? 240.0,
      this.options.activeSpanMeters ?? 950.0,
      this._baseSeed,
    );
    const cellChanged = cell.cellKey !== this._activeCellKey;
    this._framesSinceTerrainSample += 1;

    // Re-sample terrain elevation immediately on cell change, or every 15 frames
    // while World Terrain tiles progressively refine underneath the camera.
    const shouldResample =
      cellChanged ||
      this._dirty ||
      this._cpuSyncedBuffer === null ||
      this._framesSinceTerrainSample >= 15;
    if (!shouldResample) {
      return;
    }
    this._framesSinceTerrainSample = 0;

    const sampleN = clamp(Math.floor(this.options.sampleGridSize ?? 18), 4, 48);
    const total = sampleN * sampleN;
    if (!this._scratchDem || this._scratchDem.length !== total) {
      this._scratchDem = new Float32Array(total);
      this._scratchCover = new Uint8Array(total);
    }

    // Preliminary biome check at cell center, refined once mean elevation is sampled.
    const roughBiome = resolveGlobalVegetationBiome(
      cell.centerLonRad,
      cell.centerLatRad,
      this._streamingStats.meanElevationMeters,
    );

    const grid = sampleGlobalVegetationGrid(cell, sampleN, sampleN, {
      defaultWorldCoverCode: roughBiome.worldCoverCode,
      minLandElevationMeters: this.options.minLandElevationMeters ?? 1.0,
      elevationSampler: this.options.elevationSampler,
      waterSampler: this.options.waterSampler,
      globe,
      demOut: this._scratchDem,
      coverOut: this._scratchCover,
    });

    const aglMeters = camCarto.height - grid.meanElevationMeters;
    if (aglMeters > maxAlt) {
      this._streamingStats = {
        wip: true,
        mode: "global-streaming",
        active: false,
        activeCellKey: cell.cellKey,
        biome: roughBiome.biome,
        instanceCount: 0,
        waterRejectedCells: grid.waterRejectedCells,
        meanElevationMeters: grid.meanElevationMeters,
        terrainSampled: grid.terrainSampled,
        providerActive: typeof this.options.tileProvider === "function",
      };
      return;
    }

    const resolvedBiome =
      this.options.autoBiome === false
        ? {
            biome: this.options.biome ?? roughBiome.biome,
            worldCoverCode: roughBiome.worldCoverCode,
            species: this.options.species ?? roughBiome.species,
          }
        : resolveGlobalVegetationBiome(
            cell.centerLonRad,
            cell.centerLatRad,
            grid.meanElevationMeters,
          );

    // Optional async tileProvider hook (bounded 16-cell LRU).
    const provider = this.options.tileProvider;
    const cachedTile = this._tileCache.get(cell.cellKey);
    if (
      typeof provider === "function" &&
      cachedTile === undefined &&
      !this._tileInFlight.has(cell.cellKey)
    ) {
      this._tileInFlight.add(cell.cellKey);
      Promise.resolve(
        provider({
          west: cell.west,
          south: cell.south,
          east: cell.east,
          north: cell.north,
          cellKey: cell.cellKey,
          biome: resolvedBiome.biome,
        }),
      )
        .then((tile) => {
          this._tileInFlight.delete(cell.cellKey);
          if (this._destroyed) {
            return;
          }
          if (this._tileCache.size >= 16) {
            const oldest = this._tileCache.keys().next().value;
            if (oldest !== undefined) {
              this._tileCache.delete(oldest);
            }
          }
          this._tileCache.set(cell.cellKey, tile ?? null);
          if (tile && this._activeCellKey === cell.cellKey) {
            this.markDirty();
          }
        })
        .catch(() => {
          this._tileInFlight.delete(cell.cellKey);
          this._tileCache.set(cell.cellKey, null);
        });
    }

    if (
      !cellChanged &&
      !this._dirty &&
      grid.elevationHash === this._lastElevationHash &&
      this._cpuSyncedBuffer !== null
    ) {
      return;
    }

    this._activeCellKey = cell.cellKey;
    this._lastElevationHash = grid.elevationHash;
    this.options.west = cell.west;
    this.options.south = cell.south;
    this.options.east = cell.east;
    this.options.north = cell.north;
    this.options.seed = cell.cellSeed;
    this.options.biome = resolvedBiome.biome;
    if (this.options.autoBiome !== false) {
      this.options.species = resolvedBiome.species;
    }
    this.options.gridWidth = cachedTile?.gridWidth ?? grid.gridWidth;
    this.options.gridHeight = cachedTile?.gridHeight ?? grid.gridHeight;
    this.options.demHeightsMeters =
      cachedTile?.demHeightsMeters ?? grid.demHeightsMeters;
    this.options.worldCoverClasses =
      cachedTile?.worldCoverClasses ?? grid.worldCoverClasses;
    this.options.canopyHeightsMeters = cachedTile?.canopyHeightsMeters;

    this._cpuSyncedBuffer = scatterVegetationCpuTwin(this.options);
    this._cpuCache = this._cpuSyncedBuffer;
    this._dirty = false;
    this._contentRevision += 1;

    this._streamingStats = {
      wip: true,
      mode: "global-streaming",
      active: true,
      activeCellKey: cell.cellKey,
      biome: resolvedBiome.biome,
      instanceCount: this._cpuSyncedBuffer.instanceCount,
      waterRejectedCells: grid.waterRejectedCells,
      meanElevationMeters: grid.meanElevationMeters,
      terrainSampled: grid.terrainSampled,
      providerActive: typeof provider === "function",
    };
  }

  /** Evaluates the WebGL2 CPU fallback batch using CPU LOD selection and Crysis bend. */
  buildWebGL2Fallback(
    cameraDistanceMeters: number,
    screenSizePixels: number,
  ): WebGL2VegetationFallbackBatch | null {
    if (
      this._destroyed ||
      !this.show ||
      (this.options.maxInstances ?? 0) <= 0
    ) {
      return null;
    }
    if (!this._cpuCache || this._dirty) {
      this._cpuCache = scatterVegetationCpuTwin(this.options);
      this._dirty = false;
    }
    const dominantLod = selectModelLodStage(
      screenSizePixels,
      cameraDistanceMeters,
    );
    const bent = evaluateCrysisMainBend(
      0.0,
      0.0,
      1.0,
      this.options.windX ?? 3.0,
      this.options.windY ?? 1.0,
      this.options.bendScale ?? 0.08,
    );
    return {
      instanceCount: this._cpuCache.instanceCount,
      castsCsmShadow: dominantLod.castsCsmShadow,
      windOffsetXY: [bent[0], bent[1]],
      dominantLod,
      instanceData: this._cpuCache,
    };
  }

  update(frameState: {
    context?: {
      getFeatureRenderer?: (
        key: number,
      ) => { update?: (c: unknown, fs: unknown) => void } | undefined;
    };
    camera?: {
      positionWC?: Cartesian3;
      directionWC?: Cartesian3;
      positionCartographic?: Cartographic;
    };
    scene?: {
      globe?: { getHeight?: (c: Cartographic) => number | undefined };
    };
  }): void {
    if (this._destroyed || !this.show) {
      return;
    }
    if (this.options.globalStreaming === true) {
      this._updateGlobalStreaming(frameState);
      if (!this._streamingStats.active) {
        return;
      }
    }
    const fr = frameState.context?.getFeatureRenderer?.(
      FeatureRendererKey.VEGETATION_SCATTER,
    );
    if (fr && typeof fr.update === "function") {
      fr.update(this, frameState);
      this._dirty = false;
      return;
    }
    renderWebGLVegetationScatter(this, frameState);
  }
}
