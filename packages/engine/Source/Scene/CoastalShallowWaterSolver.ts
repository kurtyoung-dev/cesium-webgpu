import { Cartographic, defined } from "@cesium/core";
import {
  SWE_CUTOFF_DEPTH_M,
  type SweWorkBuffers,
  applyCoastalSwePostStep,
  bilinearSampleSweGrid,
  clampSwe01,
  computeCoastalSweSpatialRhs,
  createSweWorkBuffers,
  desingularizeSweVelocity,
  evaluateSweLakeAtRestResidual,
} from "./CoastalShallowWaterKernel.ts";

/** Axis-aligned coastal or harbor obstacle box in local patch metres (`x` east, `y` north). */
export interface CoastalObstacleBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  crestElevationMeters: number;
}

/** Incident spectral swell forcing injected into the outer seaward sponge ring. */
export interface CoastalIncidentSwell {
  amplitudeMeters: number;
  wavelengthMeters: number;
  directionX: number;
  directionY: number;
  phaseRadians?: number;
}

/** Returns bed elevation `B(x, y)` in metres relative to mean sea level (`B < 0` submerged). */
export type CoastalBathymetryCallback = (
  localXMeters: number,
  localYMeters: number,
) => number;

/** Backend-agnostic duck-typed bathymetry sampler (`ToroidalHydroClipmap` or tensor). */
export interface HydroBathymetrySampler {
  readonly ready?: boolean;
  sampleBathymetryDepthMeters?(lonRad: number, latRad: number): number;
  sample?(lonRad: number, latRad: number): { depthMeters?: number } | undefined;
}

/** Configuration options for {@link CoastalShallowWaterSolver}. */
export interface CoastalShallowWaterOptions {
  gridSize?: number;
  cellSizeMeters?: number;
  gravity?: number;
  manningN?: number;
  seaLevelMeters?: number;
  spongeStrength?: number;
  spongeWidthTexels?: number;
  foamDecayTauSeconds?: number;
  desingularizationEpsMeters?: number;
  cfl?: number;
  maxSubsteps?: number;
  useSecondOrderTime?: boolean;
}

/** Sampled nearshore shallow-water state at a local `(x, y)` coordinate. */
export interface CoastalShallowWaterSample {
  etaMeters: number;
  depthMeters: number;
  bedMeters: number;
  u: number;
  v: number;
  rollerFoam: number;
}

/** Diagnostic summary for lake-at-rest well-balanced and positivity checks. */
export interface CoastalLakeAtRestReport {
  maxSurfaceError: number;
  maxSpeed: number;
  minDepth: number;
  hasNonFinite: boolean;
}

export const DEFAULT_COASTAL_SWE_GRID_SIZE = 256;
export const MIN_COASTAL_SWE_CELL_SIZE_M = 0.5;
export const MAX_COASTAL_SWE_CELL_SIZE_M = 2.0;
export const DEFAULT_COASTAL_SWE_CELL_SIZE_M = 1.0;
export const COASTAL_SWE_SPONGE_WIDTH = 16;
export const COASTAL_SWE_CFL = 0.45;
export const COASTAL_SWE_MAX_SUBSTEPS = 8;

const DEFAULT_PLANET_RADIUS_M = 6378137.0;
const scratchSweCarto = new Cartographic();

/** Clamps a requested SWE cell size in metres to `[0.5, 2.0]`. */
export function clampCoastalSweCellSizeMeters(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_COASTAL_SWE_CELL_SIZE_M;
  }
  return Math.max(
    MIN_COASTAL_SWE_CELL_SIZE_M,
    Math.min(MAX_COASTAL_SWE_CELL_SIZE_M, value),
  );
}

function finiteOr(
  v: number | undefined,
  fallback: number,
  min = -Infinity,
): number {
  return typeof v === "number" && Number.isFinite(v) && v >= min ? v : fallback;
}

/**
 * Backend-agnostic 2nd-order well-balanced positivity-preserving Kurganov-Petrova
 * 2D Shallow-Water Equations (SWE) controller and reference solver (`256x256` default).
 */
export class CoastalShallowWaterSolver {
  readonly gridSize: number;
  readonly gravity: number;
  readonly spongeWidthTexels: number;
  readonly foamDecayTauSeconds: number;
  manningN: number;
  seaLevelMeters: number;
  spongeStrength: number;
  simulationTimeSeconds = 0.0;
  maxSwashRunupMeters = 0.0;
  activeRollerFoamMean = 0.0;
  bathymetryVersion = 1;
  resetVersion = 1;
  uploadedResetVersion = -1;
  stateVersion = 1;
  incidentSwell: CoastalIncidentSwell | undefined;

  private _cellSizeMeters: number;
  private _userSwellPinned = false;
  private readonly _epsH4: number;
  private readonly _cfl: number;
  private readonly _maxSubsteps: number;
  private readonly _useSecondOrderTime: boolean;
  private _originXMeters = 0.0;
  private _originYMeters = 0.0;
  private readonly _bed: Float64Array;
  private readonly _h: Float64Array;
  private readonly _qx: Float64Array;
  private readonly _qy: Float64Array;
  private readonly _foam: Float64Array;
  private readonly _w: SweWorkBuffers;
  private readonly _bedF32: Float32Array<ArrayBuffer>;
  private readonly _stateRgba32: Float32Array<ArrayBuffer>;
  private _bedF32Ver = -1;
  private _stateRgba32Ver = -1;
  private _bathymetryCallback: CoastalBathymetryCallback | undefined;
  private readonly _obstacles: CoastalObstacleBox[] = [];
  private _destroyed = false;

  constructor(options: CoastalShallowWaterOptions = {}) {
    const rawGrid = finiteOr(
      options.gridSize,
      DEFAULT_COASTAL_SWE_GRID_SIZE,
      16,
    );
    const gSize = Math.max(16, Math.min(512, Math.floor(rawGrid)));
    this.gridSize = gSize;
    this._cellSizeMeters = clampCoastalSweCellSizeMeters(
      options.cellSizeMeters,
    );
    this.gravity = finiteOr(options.gravity, 9.81, 1.0e-4);
    this.manningN = finiteOr(options.manningN, 0.022, 0.0);
    this.seaLevelMeters = finiteOr(options.seaLevelMeters, 0.0);
    this.spongeStrength = finiteOr(options.spongeStrength, 0.65, 0.0);
    const rawSw = finiteOr(
      options.spongeWidthTexels,
      COASTAL_SWE_SPONGE_WIDTH,
      0,
    );
    this.spongeWidthTexels = Math.floor(rawSw);
    this.foamDecayTauSeconds = finiteOr(
      options.foamDecayTauSeconds,
      2.5,
      1.0e-3,
    );
    const epsH = finiteOr(options.desingularizationEpsMeters, 1.0e-4, 1.0e-9);
    this._epsH4 = epsH * epsH * epsH * epsH;
    const rawCfl = finiteOr(options.cfl, COASTAL_SWE_CFL, 1.0e-3);
    this._cfl = rawCfl <= 0.9 ? rawCfl : COASTAL_SWE_CFL;
    const rawSub = finiteOr(options.maxSubsteps, COASTAL_SWE_MAX_SUBSTEPS, 1);
    this._maxSubsteps = Math.min(32, Math.floor(rawSub));
    this._useSecondOrderTime = !(options.useSecondOrderTime === false);

    const n2 = gSize * gSize;
    this._bed = new Float64Array(n2);
    this._h = new Float64Array(n2);
    this._qx = new Float64Array(n2);
    this._qy = new Float64Array(n2);
    this._foam = new Float64Array(n2);
    this._w = createSweWorkBuffers(gSize);
    this._bedF32 = new Float32Array(new ArrayBuffer(n2 * 4));
    this._stateRgba32 = new Float32Array(new ArrayBuffer(n2 * 16));
    this._bed.fill(-4.0);
    this.initializeLakeAtRest(this.seaLevelMeters);
  }

  get cellSizeMeters(): number {
    return this._cellSizeMeters;
  }
  set cellSizeMeters(value: number) {
    const clamped = clampCoastalSweCellSizeMeters(value);
    if (clamped !== this._cellSizeMeters) {
      this._cellSizeMeters = clamped;
      this.bathymetryVersion += 1;
    }
  }
  get halfExtentMeters(): number {
    return 0.5 * this.gridSize * this._cellSizeMeters;
  }

  cellCenterX(ix: number): number {
    return (
      this._originXMeters +
      (ix + 0.5 - 0.5 * this.gridSize) * this._cellSizeMeters
    );
  }
  cellCenterY(iy: number): number {
    return (
      this._originYMeters +
      (iy + 0.5 - 0.5 * this.gridSize) * this._cellSizeMeters
    );
  }

  /** Kurganov & Petrova (2007) desingularized velocity. */
  desingularizeVelocity(h: number, q: number): number {
    return desingularizeSweVelocity(h, q, this._epsH4);
  }

  setBathymetryCallback(callback: CoastalBathymetryCallback | undefined): void {
    this._bathymetryCallback = callback;
    this.bathymetryVersion += 1;
  }

  addObstacleBox(box: CoastalObstacleBox): void {
    const sum = defined(box)
      ? box.minX + box.maxX + box.minY + box.maxY + box.crestElevationMeters
      : Number.NaN;
    if (!Number.isFinite(sum)) {
      return;
    }
    this._obstacles.push({
      minX: Math.min(box.minX, box.maxX),
      maxX: Math.max(box.minX, box.maxX),
      minY: Math.min(box.minY, box.maxY),
      maxY: Math.max(box.minY, box.maxY),
      crestElevationMeters: box.crestElevationMeters,
    });
    const N = this.gridSize;
    for (let iy = 0; iy < N; iy++) {
      const y = this.cellCenterY(iy);
      for (let ix = 0; ix < N; ix++) {
        const idx = iy * N + ix;
        this._bed[idx] = this._applyObstaclesAt(
          this.cellCenterX(ix),
          y,
          this._bed[idx],
        );
      }
    }
    this.bathymetryVersion += 1;
  }

  clearObstacles(): void {
    this._obstacles.length = 0;
    this.bathymetryVersion += 1;
  }

  setIncidentSwell(
    swell: CoastalIncidentSwell | undefined,
    pinUserOverride = true,
  ): void {
    if (!defined(swell)) {
      this.incidentSwell = undefined;
      this._userSwellPinned = false;
      return;
    }
    this._userSwellPinned = pinUserOverride;
    const dirMag = Math.hypot(swell.directionX, swell.directionY);
    this.incidentSwell = {
      amplitudeMeters: Math.max(0.0, swell.amplitudeMeters),
      wavelengthMeters: Math.max(2.0, swell.wavelengthMeters),
      directionX: dirMag > 1.0e-6 ? swell.directionX / dirMag : 1.0,
      directionY: dirMag > 1.0e-6 ? swell.directionY / dirMag : 0.0,
      phaseRadians: swell.phaseRadians ?? 0.0,
    };
  }

  get hasPinnedUserSwell(): boolean {
    return this._userSwellPinned;
  }

  private _applyObstaclesAt(x: number, y: number, bed: number): number {
    let out = bed;
    for (let k = 0; k < this._obstacles.length; k++) {
      const ob = this._obstacles[k];
      if (x >= ob.minX && x <= ob.maxX && y >= ob.minY && y <= ob.maxY) {
        out = Math.max(out, ob.crestElevationMeters);
      }
    }
    return out;
  }

  private _evaluateBedAt(xM: number, yM: number): number {
    const raw = defined(this._bathymetryCallback)
      ? this._bathymetryCallback(xM, yM)
      : -4.0;
    return this._applyObstaclesAt(xM, yM, Number.isFinite(raw) ? raw : -4.0);
  }

  /** Rebuilds bed elevation `B(x, y)` from clipmap bathymetry (`-depthM`), callback, and obstacles. */
  rebuildBathymetryFromClipmap(
    clipmap?: HydroBathymetrySampler | null,
    centerLonRad = 0.0,
    centerLatRad = 0.0,
    planetRadiusM = DEFAULT_PLANET_RADIUS_M,
    fallbackDepthMeters = 4.0,
  ): void {
    const N = this.gridSize;
    const invR = 1.0 / Math.max(1.0, planetRadiusM);
    const cosLat = Math.max(1.0e-4, Math.cos(centerLatRad));
    const hasDepthFn =
      defined(clipmap) &&
      clipmap !== null &&
      typeof clipmap.sampleBathymetryDepthMeters === "function" &&
      !(clipmap.ready === false);
    const hasSampleFn =
      !hasDepthFn &&
      defined(clipmap) &&
      clipmap !== null &&
      typeof clipmap.sample === "function";
    const augmentProvider = clipmap as
      | (HydroBathymetrySampler & {
          augmentWaterMask?: (
            providerMask: Uint8Array,
            rect: { west: number; south: number; east: number; north: number },
            size: number,
          ) => (Uint8Array & { _rgbaHydroData?: Uint8Array }) | undefined;
        })
      | null
      | undefined;
    const hasAugmentFn =
      !hasDepthFn &&
      !hasSampleFn &&
      defined(augmentProvider) &&
      typeof augmentProvider?.augmentWaterMask === "function";
    let augmentedRgba: Uint8Array | undefined;
    if (hasAugmentFn) {
      const halfSpanLat = this.halfExtentMeters * invR;
      const halfSpanLon = (this.halfExtentMeters * invR) / cosLat;
      const mask = augmentProvider!.augmentWaterMask!(
        new Uint8Array([0]),
        {
          west: centerLonRad - halfSpanLon,
          south: centerLatRad - halfSpanLat,
          east: centerLonRad + halfSpanLon,
          north: centerLatRad + halfSpanLat,
        },
        N,
      );
      augmentedRgba = mask?._rgbaHydroData;
    }
    const defaultBed = -Math.max(0.25, fallbackDepthMeters);

    for (let iy = 0; iy < N; iy++) {
      const y = this.cellCenterY(iy);
      const lat = centerLatRad + y * invR;
      const rowOff = iy * N;
      // augmentWaterMask uses row 0 = north, row N-1 = south.
      const augRowOff = (N - 1 - iy) * N;
      for (let ix = 0; ix < N; ix++) {
        const x = this.cellCenterX(ix);
        const lon = centerLonRad + (x * invR) / cosLat;
        let bed = defaultBed;
        if (hasDepthFn) {
          const d = clipmap!.sampleBathymetryDepthMeters!(lon, lat);
          if (Number.isFinite(d)) {
            bed = -d;
          }
        } else if (hasSampleFn) {
          const d = clipmap!.sample!(lon, lat)?.depthMeters;
          if (typeof d === "number" && Number.isFinite(d)) {
            bed = -d;
          }
        } else if (augmentedRgba && augmentedRgba.length >= N * N * 4) {
          const o = (augRowOff + ix) * 4;
          const wet = augmentedRgba[o];
          if (wet < 128) {
            bed = 1.5; // dry beach/land above sea level
          } else {
            const normSqrt = augmentedRgba[o + 2] / 255.0;
            const depthM = Math.max(0.25, normSqrt * normSqrt * 11000.0);
            bed = -Math.min(depthM, 40.0);
          }
        }
        if (defined(this._bathymetryCallback)) {
          const cb = this._bathymetryCallback(x, y);
          if (Number.isFinite(cb)) {
            bed = cb;
          }
        }
        this._bed[rowOff + ix] = this._applyObstaclesAt(x, y, bed);
      }
    }
    this.bathymetryVersion += 1;
  }

  /** Initializes hydrostatic lake-at-rest equilibrium (`h = max(0, seaLevel - B)`). */
  initializeLakeAtRest(seaLevelMeters = this.seaLevelMeters): void {
    if (Number.isFinite(seaLevelMeters)) {
      this.seaLevelMeters = seaLevelMeters;
    }
    for (let i = 0, n = this.gridSize * this.gridSize; i < n; i++) {
      this._h[i] = Math.max(0.0, this.seaLevelMeters - this._bed[i]);
    }
    this._qx.fill(0.0);
    this._qy.fill(0.0);
    this._foam.fill(0.0);
    this.simulationTimeSeconds = 0.0;
    this.maxSwashRunupMeters = 0.0;
    this.activeRollerFoamMean = 0.0;
    this.resetVersion += 1;
    this.stateVersion += 1;
  }

  setBedElevation(ix: number, iy: number, bedMeters: number): void {
    const N = this.gridSize;
    if (ix >= 0 && ix < N && iy >= 0 && iy < N && Number.isFinite(bedMeters)) {
      this._bed[iy * N + ix] = bedMeters;
      this.bathymetryVersion += 1;
    }
  }

  setCellState(
    ix: number,
    iy: number,
    h: number,
    qx: number,
    qy: number,
    foam = 0.0,
  ): void {
    const N = this.gridSize;
    if (ix >= 0 && ix < N && iy >= 0 && iy < N) {
      const idx = iy * N + ix;
      this._h[idx] = Math.max(0.0, h);
      this._qx[idx] = qx;
      this._qy[idx] = qy;
      this._foam[idx] = clampSwe01(foam);
      this.resetVersion += 1;
      this.stateVersion += 1;
    }
  }

  getCellDepth(ix: number, iy: number): number {
    return this._h[iy * this.gridSize + ix];
  }
  getCellBed(ix: number, iy: number): number {
    return this._bed[iy * this.gridSize + ix];
  }
  getCellDischargeX(ix: number, iy: number): number {
    return this._qx[iy * this.gridSize + ix];
  }
  getCellDischargeY(ix: number, iy: number): number {
    return this._qy[iy * this.gridSize + ix];
  }
  getCellFoam(ix: number, iy: number): number {
    return this._foam[iy * this.gridSize + ix];
  }

  /** Shifts the solver window by an integer number of cells when the anchor moves. */
  applyToroidalOriginShift(deltaXMeters: number, deltaYMeters: number): void {
    const dx = this._cellSizeMeters;
    const shiftX = Math.trunc(deltaXMeters / dx);
    const shiftY = Math.trunc(deltaYMeters / dx);
    if (shiftX === 0 && shiftY === 0) {
      return;
    }
    this._originXMeters += shiftX * dx;
    this._originYMeters += shiftY * dx;
    const N = this.gridSize;
    const w = this._w;
    w.hStage.set(this._h);
    w.qxStage.set(this._qx);
    w.qyStage.set(this._qy);
    w.foamStage.set(this._foam);
    w.rH.set(this._bed);

    for (let iy = 0; iy < N; iy++) {
      const srcY = iy + shiftY;
      const row = iy * N;
      for (let ix = 0; ix < N; ix++) {
        const srcX = ix + shiftX;
        const dst = row + ix;
        if (srcX >= 0 && srcX < N && srcY >= 0 && srcY < N) {
          const src = srcY * N + srcX;
          this._bed[dst] = w.rH[src];
          this._h[dst] = w.hStage[src];
          this._qx[dst] = w.qxStage[src];
          this._qy[dst] = w.qyStage[src];
          this._foam[dst] = w.foamStage[src];
        } else {
          const bed = this._evaluateBedAt(
            this.cellCenterX(ix),
            this.cellCenterY(iy),
          );
          this._bed[dst] = bed;
          this._h[dst] = Math.max(0.0, this.seaLevelMeters - bed);
          this._qx[dst] = 0.0;
          this._qy[dst] = 0.0;
          this._foam[dst] = 0.0;
        }
      }
    }
    this.bathymetryVersion += 1;
    this.resetVersion += 1;
    this.stateVersion += 1;
  }

  /** Computes the CFL-stable substep count and substep duration for a frame delta. */
  computeStableStepPlan(
    frameDtSeconds: number,
    maxSubsteps = this._maxSubsteps,
  ): { substeps: number; substepDt: number; maxWaveSpeed: number } {
    const g = this.gravity;
    const eps4 = this._epsH4;
    let maxWaveSpeed = Math.sqrt(g * 0.1);
    const swell = this.incidentSwell;
    if (defined(swell) && swell.amplitudeMeters > 0.0) {
      maxWaveSpeed = Math.max(
        maxWaveSpeed,
        Math.sqrt(g * (4.0 + swell.amplitudeMeters)),
      );
    }
    for (let i = 0, n = this.gridSize * this.gridSize; i < n; i++) {
      const h = this._h[i];
      if (h > SWE_CUTOFF_DEPTH_M) {
        const u = Math.abs(desingularizeSweVelocity(h, this._qx[i], eps4));
        const v = Math.abs(desingularizeSweVelocity(h, this._qy[i], eps4));
        maxWaveSpeed = Math.max(
          maxWaveSpeed,
          Math.max(u, v) + Math.sqrt(g * h),
        );
      }
    }
    const dtMax = (0.5 * this._cfl * this._cellSizeMeters) / maxWaveSpeed;
    if (!(frameDtSeconds > 0.0) || !Number.isFinite(frameDtSeconds)) {
      return { substeps: 0, substepDt: 0.0, maxWaveSpeed };
    }
    const cap = Math.max(1, maxSubsteps);
    const substeps = Math.min(
      cap,
      Math.max(1, Math.ceil(frameDtSeconds / dtMax)),
    );
    return {
      substeps,
      substepDt: Math.min(frameDtSeconds / substeps, dtMax),
      maxWaveSpeed,
    };
  }

  private _computeSpatialRhs(
    hArr: Float64Array,
    qxArr: Float64Array,
    qyArr: Float64Array,
  ): void {
    computeCoastalSweSpatialRhs(
      this.gridSize,
      this.gravity,
      this._cellSizeMeters,
      this._epsH4,
      this.spongeStrength <= 0.0,
      this._bed,
      hArr,
      qxArr,
      qyArr,
      this._w,
    );
  }

  /** Executes one positivity-preserving well-balanced SWE substep of duration `dtSeconds`. */
  stepSubstep(dtSeconds: number): void {
    if (!(dtSeconds > 0.0) || !Number.isFinite(dtSeconds)) {
      return;
    }
    const n = this.gridSize * this.gridSize;
    const w = this._w;
    this._computeSpatialRhs(this._h, this._qx, this._qy);
    if (this._useSecondOrderTime) {
      for (let i = 0; i < n; i++) {
        w.hStage[i] = this._h[i] + dtSeconds * w.rH[i];
        w.qxStage[i] = this._qx[i] + dtSeconds * w.rQx[i];
        w.qyStage[i] = this._qy[i] + dtSeconds * w.rQy[i];
      }
      this._computeSpatialRhs(w.hStage, w.qxStage, w.qyStage);
      for (let i = 0; i < n; i++) {
        w.hNext[i] = 0.5 * (this._h[i] + w.hStage[i] + dtSeconds * w.rH[i]);
        w.qxNext[i] = 0.5 * (this._qx[i] + w.qxStage[i] + dtSeconds * w.rQx[i]);
        w.qyNext[i] = 0.5 * (this._qy[i] + w.qyStage[i] + dtSeconds * w.rQy[i]);
      }
      this._h.set(w.hNext);
      this._qx.set(w.qxNext);
      this._qy.set(w.qyNext);
    } else {
      for (let i = 0; i < n; i++) {
        this._h[i] += dtSeconds * w.rH[i];
        this._qx[i] += dtSeconds * w.rQx[i];
        this._qy[i] += dtSeconds * w.rQy[i];
      }
    }
    this.simulationTimeSeconds += dtSeconds;
    const post = applyCoastalSwePostStep(
      {
        N: this.gridSize,
        dt: dtSeconds,
        gravity: this.gravity,
        cellSizeMeters: this._cellSizeMeters,
        originXMeters: this._originXMeters,
        originYMeters: this._originYMeters,
        epsH4: this._epsH4,
        manningN: this.manningN,
        seaLevelMeters: this.seaLevelMeters,
        spongeStrength: this.spongeStrength,
        spongeWidthTexels: this.spongeWidthTexels,
        foamDecayTauSeconds: this.foamDecayTauSeconds,
        simulationTimeSeconds: this.simulationTimeSeconds,
        incidentSwell: this.incidentSwell,
      },
      this._bed,
      this._h,
      this._qx,
      this._qy,
      this._foam,
      w,
      this.maxSwashRunupMeters,
    );
    this.activeRollerFoamMean = post.rollerFoamMean;
    this.maxSwashRunupMeters = post.maxSwashRunupMeters;
    this.stateVersion += 1;
  }

  /** Advances the SWE state over `durationSeconds`, automatically substepping under CFL. */
  advance(durationSeconds: number, maxSubsteps = this._maxSubsteps): number {
    if (!(durationSeconds > 0.0) || !Number.isFinite(durationSeconds)) {
      return 0;
    }
    if (!Number.isFinite(maxSubsteps)) {
      let rem = durationSeconds;
      let steps = 0;
      while (rem > 1.0e-12 && steps < 100000) {
        const dt = Math.min(rem, this.computeStableStepPlan(rem, 1).substepDt);
        if (!(dt > 0.0)) {
          break;
        }
        this.stepSubstep(dt);
        rem -= dt;
        steps += 1;
      }
      return steps;
    }
    const plan = this.computeStableStepPlan(durationSeconds, maxSubsteps);
    for (let s = 0; s < plan.substeps; s++) {
      this.stepSubstep(plan.substepDt);
    }
    return plan.substeps;
  }

  /** Bilinearly samples free-surface elevation, depth, velocity, and breaking roller foam. */
  sampleHeightAndFoam(
    localXMeters: number,
    localYMeters: number,
  ): CoastalShallowWaterSample {
    return bilinearSampleSweGrid(
      this.gridSize,
      this._cellSizeMeters,
      this._originXMeters,
      this._originYMeters,
      this._epsH4,
      this._bed,
      this._h,
      this._qx,
      this._qy,
      this._foam,
      localXMeters,
      localYMeters,
    );
  }

  /** Integrates discrete total water volume `sum(h) * dx^2` across the domain. */
  computeTotalVolume(): number {
    let sumH = 0.0;
    for (let i = 0, n = this.gridSize * this.gridSize; i < n; i++) {
      sumH += this._h[i];
    }
    return sumH * this._cellSizeMeters * this._cellSizeMeters;
  }

  /** Evaluates lake-at-rest equilibrium residuals and dry-bed positivity bounds. */
  computeLakeAtRestResidual(
    targetEtaMeters = this.seaLevelMeters,
  ): CoastalLakeAtRestReport {
    return evaluateSweLakeAtRestResidual(
      this.gridSize * this.gridSize,
      this._epsH4,
      targetEtaMeters,
      this._bed,
      this._h,
      this._qx,
      this._qy,
      this._foam,
    );
  }

  /** Returns a pre-allocated `Float32Array` containing bed elevations `B(x, y)` (`r32float`). */
  getBedFloat32Buffer(): Float32Array<ArrayBuffer> {
    if (this._bedF32Ver !== this.bathymetryVersion) {
      for (let i = 0, n = this.gridSize * this.gridSize; i < n; i++) {
        this._bedF32[i] = this._bed[i];
      }
      this._bedF32Ver = this.bathymetryVersion;
    }
    return this._bedF32;
  }

  /** Returns a pre-allocated `Float32Array` containing `(h, qx, qy, foam)` (`rgba32float`). */
  getStateRgba32Buffer(): Float32Array<ArrayBuffer> {
    if (this._stateRgba32Ver !== this.stateVersion) {
      for (let i = 0, n = this.gridSize * this.gridSize; i < n; i++) {
        const o = i * 4;
        this._stateRgba32[o] = this._h[i];
        this._stateRgba32[o + 1] = this._qx[i];
        this._stateRgba32[o + 2] = this._qy[i];
        this._stateRgba32[o + 3] = this._foam[i];
      }
      this._stateRgba32Ver = this.stateVersion;
    }
    return this._stateRgba32;
  }

  isDestroyed(): boolean {
    return this._destroyed;
  }

  destroy(): void {
    this._obstacles.length = 0;
    this._bathymetryCallback = undefined;
    this.incidentSwell = undefined;
    this._destroyed = true;
  }
}

/** Minimal scene-side host contract for {@link updateOceanPrimitiveCoastalSwe}. */
export interface OceanPrimitiveCoastalSweHost {
  _coastalSweEnabled?: boolean;
  _coastalSweCellSizeM?: number;
  _coastalSweSolver?: CoastalShallowWaterSolver;
  _coastalSweSwashRunupM?: number;
  _coastalSweRollerFoam?: number;
  _coastalSweFrameDt?: number;
  _coastalSweLastSimSeconds?: number;
  _coastalSweBathymetrySynced?: boolean;
  _coastalSweLastLon?: number;
  _coastalSweLastLat?: number;
  _anchor?: { x: number; y: number; z: number };
  _windSpeed?: number;
  _windDirX?: number;
  _windDirZ?: number;
  _amplitude?: number;
  _bathymetryDepthM?: number;
  _globe?: {
    toroidalHydroClipmap?: HydroBathymetrySampler;
    _globalBathymetryTensor?: HydroBathymetrySampler;
  };
}

export interface SweEllipsoidLike {
  maximumRadius?: number;
  cartesianToCartographic(
    cartesian: { x: number; y: number; z: number },
    result?: Cartographic,
  ): Cartographic | undefined;
}

/**
 * Scene-side opt-in SWE frame controller called from `OceanSurfacePrimitive.update`.
 * Performs zero allocation and zero work when `_coastalSweEnabled !== true`.
 */
export function updateOceanPrimitiveCoastalSwe(
  primitive: OceanPrimitiveCoastalSweHost,
  simulationSeconds: number,
  ellipsoid: SweEllipsoidLike,
  gpuAuthoritative = false,
): void {
  if (primitive._coastalSweEnabled !== true) {
    primitive._coastalSweSwashRunupM = 0.0;
    primitive._coastalSweRollerFoam = 0.0;
    primitive._coastalSweFrameDt = 0.0;
    return;
  }

  let solver = primitive._coastalSweSolver;
  if (!defined(solver) || solver.isDestroyed()) {
    solver = new CoastalShallowWaterSolver({
      cellSizeMeters: primitive._coastalSweCellSizeM,
    });
    primitive._coastalSweSolver = solver;
    primitive._coastalSweBathymetrySynced = false;
  }
  solver.cellSizeMeters = clampCoastalSweCellSizeMeters(
    primitive._coastalSweCellSizeM,
  );

  const planetR = ellipsoid.maximumRadius ?? DEFAULT_PLANET_RADIUS_M;
  const carto = defined(primitive._anchor)
    ? ellipsoid.cartesianToCartographic(primitive._anchor, scratchSweCarto)
    : undefined;
  if (defined(carto)) {
    const lon = carto.longitude;
    const lat = carto.latitude;
    const sampler =
      primitive._globe?.toroidalHydroClipmap ??
      primitive._globe?._globalBathymetryTensor;
    if (primitive._coastalSweBathymetrySynced !== true) {
      if (defined(sampler)) {
        solver.rebuildBathymetryFromClipmap(
          sampler,
          lon,
          lat,
          planetR,
          primitive._bathymetryDepthM ?? 4.0,
        );
        solver.initializeLakeAtRest(solver.seaLevelMeters);
      }
      primitive._coastalSweLastLon = lon;
      primitive._coastalSweLastLat = lat;
      primitive._coastalSweBathymetrySynced = true;
    } else if (
      typeof primitive._coastalSweLastLon === "number" &&
      typeof primitive._coastalSweLastLat === "number"
    ) {
      const cosLat = Math.max(1.0e-4, Math.cos(lat));
      const dEast = (lon - primitive._coastalSweLastLon) * planetR * cosLat;
      const dNorth = (lat - primitive._coastalSweLastLat) * planetR;
      if (
        Math.abs(dEast) >= solver.cellSizeMeters ||
        Math.abs(dNorth) >= solver.cellSizeMeters
      ) {
        solver.applyToroidalOriginShift(dEast, dNorth);
        primitive._coastalSweLastLon = lon;
        primitive._coastalSweLastLat = lat;
      }
    }
  }

  if (!solver.hasPinnedUserSwell) {
    const u10 = Math.max(0.5, primitive._windSpeed ?? 12.0);
    const ampScale = Math.max(0.0, primitive._amplitude ?? 1.0);
    solver.setIncidentSwell(
      {
        amplitudeMeters: Math.min(
          1.2,
          0.06 * ampScale * Math.min(2.5, u10 / 8.0),
        ),
        wavelengthMeters: Math.max(
          12.0,
          Math.min(120.0, (2.0 * Math.PI * u10 * u10) / 9.81),
        ),
        directionX: primitive._windDirX ?? 1.0,
        directionY: primitive._windDirZ ?? 0.0,
      },
      false,
    );
  }

  const prevSim = primitive._coastalSweLastSimSeconds;
  const rawDt =
    typeof prevSim === "number" && Number.isFinite(prevSim)
      ? Math.max(0.0, Math.min(0.1, simulationSeconds - prevSim))
      : 1.0 / 60.0;
  primitive._coastalSweLastSimSeconds = simulationSeconds;
  const frameDt = rawDt > 0.0 ? rawDt : 1.0 / 60.0;
  primitive._coastalSweFrameDt = frameDt;
  if (gpuAuthoritative) {
    solver.simulationTimeSeconds += frameDt;
  } else {
    solver.advance(frameDt, COASTAL_SWE_MAX_SUBSTEPS);
  }
  primitive._coastalSweSwashRunupM = solver.maxSwashRunupMeters;
  primitive._coastalSweRollerFoam = solver.activeRollerFoamMean;
}

export default CoastalShallowWaterSolver;
