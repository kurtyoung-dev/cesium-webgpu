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

import { Cartesian3, Ellipsoid } from "@cesium/core";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import { renderWebGLVegetationScatter } from "./WebGLVegetationScatterRenderer.js";
import {
  selectModelLodStage,
  type ModelLodSelectionResult,
} from "./Model/ModelLodChain.js";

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
  west: number;
  south: number;
  east: number;
  north: number;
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

  const midLon = 0.5 * (options.west + options.east);
  const midLat = 0.5 * (options.south + options.north);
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
  const dLon = options.east - options.west;
  const dLat = options.north - options.south;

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
      const lon = options.west + uCell * dLon;
      const lat = options.south + vCell * dLat;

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
 * WebGPU rendering and deterministic WebGL2 CPU-instanced fallback.
 */
export class VegetationScatterCollection {
  show: boolean;
  readonly options: VegetationScatterOptions;
  private _cpuCache: VegetationScatterInstanceBuffer | null = null;
  private _dirty = true;
  private _destroyed = false;

  constructor(options: VegetationScatterOptions) {
    this.show = options.show === true;
    this.options = {
      ...options,
      maxInstances: clamp(
        options.maxInstances ?? VEGETATION_MAX_INSTANCES,
        0,
        VEGETATION_MAX_INSTANCES,
      ),
    };
  }

  isDestroyed(): boolean {
    return this._destroyed;
  }

  destroy(): undefined {
    this._cpuCache = null;
    this._destroyed = true;
    return undefined;
  }

  markDirty(): void {
    this._dirty = true;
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
  }): void {
    if (this._destroyed || !this.show) {
      return;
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
