/**
 * Unified two-ring global + camera-local ocean current, barotropic tidal
 * current, and surface-tide clipmap (`288 KiB` default / `384 KiB` high).
 *
 * Evaluates ocean circulation (from streamed PMTiles v3 `CFW1` tiles or the
 * built-in deterministic global gyre model) plus time-of-day harmonic or
 * equilibrium tides and barotropic tidal currents (via `HarmonicTideModel` /
 * `TideConstituentGrid` / `TideModel`, locked to scene `JulianDate`).
 *
 * Produces one single packed `f16x4` GPU buffer (for WebGPU read-only storage
 * shared between globe terrain and spectral ocean) and one compact `RGBA8`
 * atlas (for WebGL2 parity), with zero per-frame heap allocations.
 *
 * @module Scene/HydroFlowClipmap
 */

import { defined, JulianDate } from "@cesium/core";
import type { FlowSampleResult } from "../Core/HydroFlowTileCodec.js";
import type TideConstituentGrid from "../Core/TideConstituentGrid.js";
import { HydroFlowArchiveCache } from "./HydroFlowArchiveCache.js";
import {
  buildRing0BasePrior,
  clamp,
  evaluateAnalyticEquilibriumTide,
  evaluateProceduralOceanCurrent,
  float32ToFloat16,
  HALF_PI,
  HYDRO_FLOW_WEBGL_SHIFT_MAX_M,
  HYDRO_FLOW_WEBGL_VEL_MAX_MPS,
  packHalf2x16,
  packHydroWebGLAtlasBytes,
  prepareEquilibriumTideFrame,
  RAD_TO_DEG,
  sampleTwoRingClipmap,
  SECONDS_PER_YEAR,
  TWO_PI,
  WGS84_MEAN_RADIUS_M,
  wrapLonRad,
  type AnalyticTideSample,
  type EquilibriumTideFrame,
} from "./HydroFlowEvaluator.js";
import type {
  CreditDisplayFrameStateLike,
  PMTilesHydroArchive,
} from "./PMTilesHydroArchive.js";

export {
  evaluateProceduralOceanCurrent,
  float32ToFloat16,
  HYDRO_FLOW_WEBGL_SHIFT_MAX_M,
  HYDRO_FLOW_WEBGL_VEL_MAX_MPS,
  packHalf2x16,
};

export const HYDRO_FLOW_RING0_WIDTH = 256;
export const HYDRO_FLOW_RING0_HEIGHT = 128;
export const HYDRO_FLOW_RING1_DEFAULT_SIZE = 64;
export const HYDRO_FLOW_RING1_HIGH_SIZE = 128;
export const HYDRO_FLOW_HEADER_FLOATS = 16;
export const HYDRO_FLOW_HEADER_BYTES = HYDRO_FLOW_HEADER_FLOATS * 4;

export interface HydroFlowSample {
  uMps: number;
  vMps: number;
  surfaceShiftM: number;
  turbulence: number;
}

export interface HydroFlowClipmapOptions {
  /** Local ring width/height (`64` default = 288 KiB total; `128` high = 384 KiB). */
  ring1Size?: number;
  /** Half-span of camera-local Ring 1 in metres (`25000` default = +-25 km). */
  ring1HalfSpanMeters?: number;
  /** Minimum scene-time interval (seconds) between full clipmap refreshes (`60` default). */
  refreshIntervalSeconds?: number;
  /** Minimum wall-clock interval (ms) for pure simulation-time refreshes in active render loops (`80` default; `0` disables). */
  minWallClockRefreshMs?: number;
  /** Minimum camera ground displacement (metres) triggering Ring 1 recentering (`1000` default). */
  rebaseDistanceMeters?: number;
  /** Optional PMTiles v3 archive supplying `FLOW_CURRENTS` (`101`) tiles. */
  flowArchive?: PMTilesHydroArchive | null;
  /** Optional PMTiles v3 archive supplying `TIDE_HARMONICS_TCG1` (`102`) tiles. */
  tideArchive?: PMTilesHydroArchive | null;
  /** Optional loaded global/regional elevation harmonic grid (`TideConstituentGrid`). */
  tideElevationAtlas?: TideConstituentGrid | null;
  /** Optional eastward barotropic tidal current harmonic grid (`TideConstituentGrid`). */
  tideCurrentUAtlas?: TideConstituentGrid | null;
  /** Optional northward barotropic tidal current harmonic grid (`TideConstituentGrid`). */
  tideCurrentVAtlas?: TideConstituentGrid | null;
  /** Maximum decoded PMTiles flow/tide tiles kept in CPU LRU memory (`48` default). */
  maxCachedTiles?: number;
  /** Global multiplier on ocean current flow visual advection (`1.0` default). */
  oceanFlowScale?: number;
  /** Global multiplier on river flow visual advection (`1.0` default). */
  riverFlowScale?: number;
  /** Global multiplier on intertidal surface-shift modulation (`1.0` default). */
  surfaceShiftScale?: number;
}

export interface HydroFlowFrameLike extends CreditDisplayFrameStateLike {
  time?: JulianDate;
  frameNumber?: number;
  camera?: {
    positionCartographic?: {
      longitude: number;
      latitude: number;
      height?: number;
    };
  };
}

const scratchFlowSample: FlowSampleResult = {
  uMps: 0.0,
  vMps: 0.0,
  turbulence: 0.0,
  tidalWeight: 1.0,
  valid: false,
};
const scratchTideFrame: EquilibriumTideFrame = {
  valid: false,
  mX: 0.0,
  mY: 0.0,
  mZ: 0.0,
  sX: 0.0,
  sY: 0.0,
  sZ: 0.0,
  ampMoon: 0.0,
  ampSun: 0.0,
  ampPerm: 0.0,
};
const scratchAnalyticTide: AnalyticTideSample = {
  etaM: 0.0,
  dEtaDLon: 0.0,
  dEtaDLat: 0.0,
};
const scratchHydroSample: HydroFlowSample = {
  uMps: 0.0,
  vMps: 0.0,
  surfaceShiftM: 0.0,
  turbulence: 0.0,
};

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export class HydroFlowClipmap {
  readonly ring0Width = HYDRO_FLOW_RING0_WIDTH;
  readonly ring0Height = HYDRO_FLOW_RING0_HEIGHT;
  readonly ring1Size: number;
  readonly webglAtlasWidth = HYDRO_FLOW_RING0_WIDTH;
  readonly webglAtlasHeight: number;

  ring1HalfSpanMeters: number;
  refreshIntervalSeconds: number;
  minWallClockRefreshMs: number;
  rebaseDistanceMeters: number;
  oceanFlowScale: number;
  riverFlowScale: number;
  surfaceShiftScale: number;

  private _enabled = false;
  private readonly _archiveCache: HydroFlowArchiveCache;
  private _tideElevationAtlas: TideConstituentGrid | null;
  private _tideCurrentUAtlas: TideConstituentGrid | null;
  private _tideCurrentVAtlas: TideConstituentGrid | null;

  // Single GPU buffer (64 B header + (ring0 + ring1) * 8 B f16x4)
  private readonly _gpuBuffer: ArrayBuffer;
  private readonly _gpuBytes: Uint8Array;
  private readonly _headerF32: Float32Array;
  private readonly _texelsU32: Uint32Array;

  // CPU float32 mirror for exact zero-allocation sampleAt() queries
  private readonly _ring0F32: Float32Array;
  private readonly _ring1F32: Float32Array;

  // Cached static procedural circulation prior + trig LUTs for Ring 0 & Ring 1
  private _ring0BaseF32: Float32Array | null = null;
  private _ring1BaseF32: Float32Array | null = null;
  private _ring1BaseValid = false;
  private readonly _ring0CosLon: Float64Array;
  private readonly _ring0SinLon: Float64Array;
  private readonly _ring0CosLat: Float64Array;
  private readonly _ring0SinLat: Float64Array;
  private readonly _ring0CosLatSafe: Float64Array;
  private readonly _ring1CosLon: Float64Array;
  private readonly _ring1SinLon: Float64Array;

  // Compact WebGL2 RGBA8 atlas (lazily packed only when requested)
  private readonly _webglBytes: Uint8Array;
  private _webglBytesDirty = true;

  // Ring 1 geographic bounds
  private _ring1WestRad = 0.0;
  private _ring1SouthRad = 0.0;
  private _ring1InvSpanLon = 0.0;
  private _ring1InvSpanLat = 0.0;
  private _ring1CenterLonRad = NaN;
  private _ring1CenterLatRad = NaN;
  private _ring1Ready = false;

  // Throttling and version state
  private _lastEvalDayNumber = NaN;
  private _lastEvalSecondsOfDay = NaN;
  private _lastWallClockRefreshMs = -Infinity;
  private _lastRefreshFrameNumber = -1;
  private _lastTimeSeconds = 0.0;
  private _lastTideEnabled = true;
  private _lastTideExaggeration = 1.0;
  private _dirty = true;
  private _version = 0;
  private _destroyed = false;

  constructor(options: HydroFlowClipmapOptions = {}) {
    this.ring1Size =
      options.ring1Size === HYDRO_FLOW_RING1_HIGH_SIZE
        ? HYDRO_FLOW_RING1_HIGH_SIZE
        : HYDRO_FLOW_RING1_DEFAULT_SIZE;
    this.webglAtlasHeight = this.ring0Height + this.ring1Size;
    this.ring1HalfSpanMeters = Math.max(
      1500.0,
      options.ring1HalfSpanMeters ?? 25000.0,
    );
    this.refreshIntervalSeconds = Math.max(
      0.0,
      options.refreshIntervalSeconds ?? 60.0,
    );
    this.minWallClockRefreshMs = Math.max(
      0.0,
      options.minWallClockRefreshMs ?? 200.0,
    );
    this.rebaseDistanceMeters = Math.max(
      100.0,
      options.rebaseDistanceMeters ?? 1000.0,
    );
    this.oceanFlowScale = options.oceanFlowScale ?? 1.0;
    this.riverFlowScale = options.riverFlowScale ?? 1.0;
    this.surfaceShiftScale = options.surfaceShiftScale ?? 1.0;

    this._tideElevationAtlas = options.tideElevationAtlas ?? null;
    this._tideCurrentUAtlas = options.tideCurrentUAtlas ?? null;
    this._tideCurrentVAtlas = options.tideCurrentVAtlas ?? null;
    this._archiveCache = new HydroFlowArchiveCache(
      options.flowArchive ?? null,
      options.tideArchive ?? null,
      Math.max(4, Math.trunc(options.maxCachedTiles ?? 48)),
      () => {
        this._dirty = true;
      },
      () => this._destroyed,
    );

    const totalTexels =
      this.ring0Width * this.ring0Height + this.ring1Size * this.ring1Size;
    const totalBytes = HYDRO_FLOW_HEADER_BYTES + totalTexels * 8;
    this._gpuBuffer = new ArrayBuffer(totalBytes);
    this._gpuBytes = new Uint8Array(this._gpuBuffer);
    this._headerF32 = new Float32Array(
      this._gpuBuffer,
      0,
      HYDRO_FLOW_HEADER_FLOATS,
    );
    this._texelsU32 = new Uint32Array(
      this._gpuBuffer,
      HYDRO_FLOW_HEADER_BYTES,
      totalTexels * 2,
    );

    this._ring0F32 = new Float32Array(this.ring0Width * this.ring0Height * 4);
    this._ring1F32 = new Float32Array(this.ring1Size * this.ring1Size * 4);
    this._webglBytes = new Uint8Array(
      this.webglAtlasWidth * this.webglAtlasHeight * 4,
    );

    this._ring0CosLon = new Float64Array(this.ring0Width);
    this._ring0SinLon = new Float64Array(this.ring0Width);
    for (let x = 0; x < this.ring0Width; x++) {
      const lonR = -Math.PI + ((x + 0.5) / this.ring0Width) * TWO_PI;
      this._ring0CosLon[x] = Math.cos(lonR);
      this._ring0SinLon[x] = Math.sin(lonR);
    }
    this._ring0CosLat = new Float64Array(this.ring0Height);
    this._ring0SinLat = new Float64Array(this.ring0Height);
    this._ring0CosLatSafe = new Float64Array(this.ring0Height);
    for (let y = 0; y < this.ring0Height; y++) {
      const latR = clamp(
        -HALF_PI + ((y + 0.5) / this.ring0Height) * Math.PI,
        -HALF_PI + 1.0e-4,
        HALF_PI - 1.0e-4,
      );
      const c = Math.cos(latR);
      this._ring0CosLat[y] = c;
      this._ring0SinLat[y] = Math.sin(latR);
      this._ring0CosLatSafe[y] = Math.max(0.15, c);
    }
    this._ring1CosLon = new Float64Array(this.ring1Size);
    this._ring1SinLon = new Float64Array(this.ring1Size);

    this._writeHeader(0.0, 0.0, 0.0, 0.0);
  }

  get enabled(): boolean {
    return this._enabled;
  }

  set enabled(value: boolean) {
    const next = Boolean(value);
    if (next !== this._enabled) {
      this._enabled = next;
      this._headerF32[0] = next ? 1.0 : 0.0;
      this._dirty = true;
      this._version++;
    }
  }

  get version(): number {
    return this._version;
  }

  get gpuByteLength(): number {
    return this._gpuBuffer.byteLength;
  }

  get webglByteLength(): number {
    return this._webglBytes.byteLength;
  }

  get flowArchive(): PMTilesHydroArchive | null {
    return this._archiveCache.flowArchive;
  }

  set flowArchive(value: PMTilesHydroArchive | null) {
    this._archiveCache.flowArchive = value ?? null;
  }

  get tideArchive(): PMTilesHydroArchive | null {
    return this._archiveCache.tideArchive;
  }

  set tideArchive(value: PMTilesHydroArchive | null) {
    this._archiveCache.tideArchive = value ?? null;
  }

  get tideElevationAtlas(): TideConstituentGrid | null {
    return this._tideElevationAtlas;
  }

  set tideElevationAtlas(value: TideConstituentGrid | null) {
    if (value !== this._tideElevationAtlas) {
      this._tideElevationAtlas = value ?? null;
      this._dirty = true;
    }
  }

  get tideCurrentUAtlas(): TideConstituentGrid | null {
    return this._tideCurrentUAtlas;
  }

  set tideCurrentUAtlas(value: TideConstituentGrid | null) {
    if (value !== this._tideCurrentUAtlas) {
      this._tideCurrentUAtlas = value ?? null;
      this._dirty = true;
    }
  }

  get tideCurrentVAtlas(): TideConstituentGrid | null {
    return this._tideCurrentVAtlas;
  }

  set tideCurrentVAtlas(value: TideConstituentGrid | null) {
    if (value !== this._tideCurrentVAtlas) {
      this._tideCurrentVAtlas = value ?? null;
      this._dirty = true;
    }
  }

  get ring1WestRad(): number {
    return this._ring1WestRad;
  }

  get ring1SouthRad(): number {
    return this._ring1SouthRad;
  }

  get ring1InvSpanLon(): number {
    return this._ring1InvSpanLon;
  }

  get ring1InvSpanLat(): number {
    return this._ring1InvSpanLat;
  }

  get anchorCurrentEastMps(): number {
    return this._headerF32[8];
  }

  get anchorCurrentNorthMps(): number {
    return this._headerF32[9];
  }

  get anchorTurbulence(): number {
    return this._headerF32[10];
  }

  get anchorSurfaceShiftM(): number {
    return this._headerF32[11];
  }

  getGpuBufferBytes(): Uint8Array {
    return this._gpuBytes;
  }

  getHeaderFloats(): Float32Array {
    return this._headerF32;
  }

  getWebGLAtlasBytes(): Uint8Array {
    if (this._webglBytesDirty) {
      packHydroWebGLAtlasBytes(
        this.ring0Width,
        this.ring0Height,
        this.ring1Size,
        this.webglAtlasWidth,
        this._ring0F32,
        this._ring1F32,
        this._webglBytes,
      );
      this._webglBytesDirty = false;
    }
    return this._webglBytes;
  }

  private _ensureRing0BasePrior(): Float32Array {
    if (this._ring0BaseF32 === null) {
      this._ring0BaseF32 = buildRing0BasePrior(
        this.ring0Width,
        this.ring0Height,
        scratchFlowSample,
      );
    }
    return this._ring0BaseF32;
  }

  markDirty(): void {
    this._dirty = true;
  }

  isDestroyed(): boolean {
    return this._destroyed;
  }

  destroy(): void {
    this._destroyed = true;
    this._archiveCache.clear();
  }

  private _writeHeader(
    anchorU: number,
    anchorV: number,
    anchorTurb: number,
    anchorShiftM: number,
  ): void {
    const h = this._headerF32;
    h[0] = this._enabled ? 1.0 : 0.0;
    h[1] = this.ring0Width;
    h[2] = this.ring0Height;
    h[3] = this.ring1Size;
    h[4] = this._ring1WestRad;
    h[5] = this._ring1SouthRad;
    h[6] = this._ring1Ready ? this._ring1InvSpanLon : 0.0;
    h[7] = this._ring1Ready ? this._ring1InvSpanLat : 0.0;
    h[8] = anchorU;
    h[9] = anchorV;
    h[10] = anchorTurb;
    h[11] = anchorShiftM;
    h[12] = this._lastTimeSeconds;
    h[13] = this.oceanFlowScale;
    h[14] = this.riverFlowScale;
    h[15] = this.surfaceShiftScale;
  }

  /**
   * Evaluates combined `(uSea, vSea, etaSurface, turbulence)` at a geographic
   * point and scene clock without heap allocation, using precomputed per-frame
   * ephemeris and trig values when available.
   */
  private _evaluatePointFast(
    lonRad: number,
    latRad: number,
    cosLon: number,
    sinLon: number,
    cosLat: number,
    sinLat: number,
    cosLatSafe: number,
    time: JulianDate | undefined,
    seasonPhase01: number,
    tideEnabled: boolean,
    tideExaggeration: number,
    tideFrame: EquilibriumTideFrame,
    hasHarmonicSources: boolean,
    hasStreamedFlow: boolean,
    ring0Base: Float32Array | null,
    ring0BaseOffset: number,
    out: HydroFlowSample,
  ): void {
    let u: number;
    let v: number;
    let turb: number;
    let tidalWeight: number;

    // 1. Ocean surface circulation: streamed PMTiles flow tile -> cached prior -> procedural prior.
    if (
      hasStreamedFlow &&
      this._archiveCache.lookupStreamedFlow(
        lonRad,
        latRad,
        seasonPhase01,
        scratchFlowSample,
      )
    ) {
      u = scratchFlowSample.uMps;
      v = scratchFlowSample.vMps;
      turb = scratchFlowSample.turbulence;
      tidalWeight = scratchFlowSample.tidalWeight;
    } else if (ring0Base !== null) {
      u = ring0Base[ring0BaseOffset];
      v = ring0Base[ring0BaseOffset + 1];
      turb = ring0Base[ring0BaseOffset + 2];
      tidalWeight = ring0Base[ring0BaseOffset + 3];
    } else {
      evaluateProceduralOceanCurrent(lonRad, latRad, scratchFlowSample);
      u = scratchFlowSample.uMps;
      v = scratchFlowSample.vMps;
      turb = scratchFlowSample.turbulence;
      tidalWeight = scratchFlowSample.tidalWeight;
    }

    let eta = 0.0;

    // 2. Time-of-day tides + barotropic tidal currents (harmonic atlas -> fast analytic equilibrium).
    if (tideEnabled && tideFrame.valid) {
      let etaSample = NaN;
      let uTide = NaN;
      let vTide = NaN;

      if (hasHarmonicSources && defined(time)) {
        const lonDeg = lonRad * RAD_TO_DEG;
        const latDeg = latRad * RAD_TO_DEG;
        const tideTile = this._archiveCache.lookupStreamedTideTile(
          lonRad,
          latRad,
        );
        etaSample = this._archiveCache.sampleHarmonicGrid(
          tideTile?.etaGrid ?? this._tideElevationAtlas,
          lonDeg,
          latDeg,
          time,
        );
        uTide = this._archiveCache.sampleHarmonicGrid(
          tideTile?.uGrid ?? this._tideCurrentUAtlas,
          lonDeg,
          latDeg,
          time,
        );
        vTide = this._archiveCache.sampleHarmonicGrid(
          tideTile?.vGrid ?? this._tideCurrentVAtlas,
          lonDeg,
          latDeg,
          time,
        );
      }

      if (
        !Number.isFinite(etaSample) ||
        !Number.isFinite(uTide) ||
        !Number.isFinite(vTide)
      ) {
        evaluateAnalyticEquilibriumTide(
          tideFrame,
          cosLat,
          sinLat,
          cosLon,
          sinLon,
          scratchAnalyticTide,
        );
        if (!Number.isFinite(etaSample)) {
          etaSample = scratchAnalyticTide.etaM;
        }
        const barotropicGain = 0.55 * tidalWeight;
        if (!Number.isFinite(uTide)) {
          uTide = clamp(
            (-scratchAnalyticTide.dEtaDLon / cosLatSafe) * barotropicGain,
            -1.5,
            1.5,
          );
        }
        if (!Number.isFinite(vTide)) {
          vTide = clamp(
            -scratchAnalyticTide.dEtaDLat * barotropicGain,
            -1.5,
            1.5,
          );
        }
      }

      eta = etaSample * tideExaggeration;
      u += uTide * tideExaggeration;
      v += vTide * tideExaggeration;
      const tideSpeed = Math.hypot(uTide, vTide);
      turb = clamp(turb + tideSpeed * 0.28, 0.0, 1.0);
    }

    out.uMps = u;
    out.vMps = v;
    out.surfaceShiftM = eta;
    out.turbulence = turb;
  }

  private _writeTexel(
    ring0: boolean,
    tx: number,
    ty: number,
    sample: HydroFlowSample,
  ): void {
    const r0Count = this.ring0Width * this.ring0Height;
    const localIdx = ring0
      ? ty * this.ring0Width + tx
      : ty * this.ring1Size + tx;
    const gpuIdx = (ring0 ? localIdx : r0Count + localIdx) * 2;
    this._texelsU32[gpuIdx] = packHalf2x16(sample.uMps, sample.vMps);
    this._texelsU32[gpuIdx + 1] = packHalf2x16(
      sample.surfaceShiftM,
      sample.turbulence,
    );

    const cpuArr = ring0 ? this._ring0F32 : this._ring1F32;
    const c4 = localIdx * 4;
    cpuArr[c4] = sample.uMps;
    cpuArr[c4 + 1] = sample.vMps;
    cpuArr[c4 + 2] = sample.surfaceShiftM;
    cpuArr[c4 + 3] = sample.turbulence;
  }

  /**
   * Advances the two-ring clipmap when scene time crosses `refreshIntervalSeconds`,
   * the camera moves beyond `rebaseDistanceMeters`, or streamed tiles arrive.
   * Returns `true` when GPU/WebGL buffers changed (`version` incremented).
   */
  updateForFrame(
    cameraLonRad: number,
    cameraLatRad: number,
    frameState?: HydroFlowFrameLike | null,
    tideEnabled = true,
    tideExaggeration = 1.0,
  ): boolean {
    if (this._destroyed || !this._enabled) {
      return false;
    }

    this._archiveCache.flowArchive?.addCreditsToFrame(frameState);
    this._archiveCache.tideArchive?.addCreditsToFrame(frameState);

    const time = frameState?.time;
    const lon = Number.isFinite(cameraLonRad) ? wrapLonRad(cameraLonRad) : 0.0;
    const lat = Number.isFinite(cameraLatRad)
      ? clamp(cameraLatRad, -HALF_PI + 1.0e-3, HALF_PI - 1.0e-3)
      : 0.0;

    // Trigger asynchronous PMTiles range fetches for current viewport tile if configured.
    if (this._archiveCache.flowArchive || this._archiveCache.tideArchive) {
      const camHeight =
        frameState?.camera?.positionCartographic?.height ?? 50000.0;
      const targetZoom = camHeight < 80000.0 ? 5 : camHeight < 600000.0 ? 3 : 1;
      this._archiveCache.requestTilesForPoint(lon, lat, targetZoom);
    }

    let timeDeltaSec = Infinity;
    let seasonPhase01 = 0.0;
    if (defined(time)) {
      const absSec = (time.dayNumber - 2451545) * 86400.0 + time.secondsOfDay;
      this._lastTimeSeconds = ((absSec % 86400.0) + 86400.0) % 86400.0;
      seasonPhase01 = (((absSec / SECONDS_PER_YEAR) % 1.0) + 1.0) % 1.0;
      if (
        Number.isFinite(this._lastEvalDayNumber) &&
        Number.isFinite(this._lastEvalSecondsOfDay)
      ) {
        timeDeltaSec = Math.abs(
          (time.dayNumber - this._lastEvalDayNumber) * 86400.0 +
            (time.secondsOfDay - this._lastEvalSecondsOfDay),
        );
      }
    }

    let camMoveM = Infinity;
    if (
      Number.isFinite(this._ring1CenterLonRad) &&
      Number.isFinite(this._ring1CenterLatRad)
    ) {
      const dLatM = (lat - this._ring1CenterLatRad) * WGS84_MEAN_RADIUS_M;
      const dLonM =
        wrapLonRad(lon - this._ring1CenterLonRad) *
        WGS84_MEAN_RADIUS_M *
        Math.max(0.15, Math.cos(lat));
      camMoveM = Math.hypot(dLonM, dLatM);
    }

    const tideSettingsChanged =
      tideEnabled !== this._lastTideEnabled ||
      tideExaggeration !== this._lastTideExaggeration;
    const frameNumber = frameState?.frameNumber;
    const wallNow = nowMs();
    // Gate pure simulation-time refreshes in active render loops so 600x-86400x
    // time multipliers update smoothly (~12 Hz) without entering a CPU spiral.
    const wallClockThrottled =
      typeof frameNumber === "number" &&
      this._lastRefreshFrameNumber >= 0 &&
      frameNumber > this._lastRefreshFrameNumber &&
      this.minWallClockRefreshMs > 0.0 &&
      wallNow - this._lastWallClockRefreshMs < this.minWallClockRefreshMs;
    const timeRefreshDue =
      timeDeltaSec >= this.refreshIntervalSeconds && !wallClockThrottled;
    const needRing0 = this._dirty || tideSettingsChanged || timeRefreshDue;
    const needRing1 = needRing0 || camMoveM >= this.rebaseDistanceMeters;

    if (!needRing0 && !needRing1) {
      // Keep the monotonic wave clock in header[12] fresh without re-evaluating grids.
      this._headerF32[12] = this._lastTimeSeconds;
      return false;
    }

    // Precompute Moon/Sun ephemeris and degree-2 amplitudes ONCE for this refresh.
    if (tideEnabled && defined(time)) {
      prepareEquilibriumTideFrame(time, scratchTideFrame);
    } else {
      scratchTideFrame.valid = false;
    }
    const hasHarmonicSources =
      this._archiveCache.hasTideTiles ||
      this._tideElevationAtlas !== null ||
      this._tideCurrentUAtlas !== null ||
      this._tideCurrentVAtlas !== null;
    const hasStreamedFlow = this._archiveCache.hasFlowTiles;
    const scratchSample = scratchHydroSample;

    if (needRing0) {
      const w0 = this.ring0Width;
      const h0 = this.ring0Height;
      const ring0Base = this._ensureRing0BasePrior();
      const cosLonArr = this._ring0CosLon;
      const sinLonArr = this._ring0SinLon;
      const cosLatArr = this._ring0CosLat;
      const sinLatArr = this._ring0SinLat;
      const cosLatSafeArr = this._ring0CosLatSafe;
      for (let y = 0; y < h0; y++) {
        const latR = clamp(
          -HALF_PI + ((y + 0.5) / h0) * Math.PI,
          -HALF_PI + 1.0e-4,
          HALF_PI - 1.0e-4,
        );
        const cosLat = cosLatArr[y];
        const sinLat = sinLatArr[y];
        const cosLatSafe = cosLatSafeArr[y];
        const rowOff = y * w0;
        for (let x = 0; x < w0; x++) {
          const lonR = -Math.PI + ((x + 0.5) / w0) * TWO_PI;
          this._evaluatePointFast(
            lonR,
            latR,
            cosLonArr[x],
            sinLonArr[x],
            cosLat,
            sinLat,
            cosLatSafe,
            time,
            seasonPhase01,
            tideEnabled,
            tideExaggeration,
            scratchTideFrame,
            hasHarmonicSources,
            hasStreamedFlow,
            ring0Base,
            (rowOff + x) * 4,
            scratchSample,
          );
          this._writeTexel(true, x, y, scratchSample);
        }
      }
      if (defined(time)) {
        this._lastEvalDayNumber = time.dayNumber;
        this._lastEvalSecondsOfDay = time.secondsOfDay;
      }
      this._lastWallClockRefreshMs = wallNow;
      if (typeof frameNumber === "number") {
        this._lastRefreshFrameNumber = frameNumber;
      }
      this._lastTideEnabled = tideEnabled;
      this._lastTideExaggeration = tideExaggeration;
      this._dirty = false;
    }

    if (needRing1) {
      const n1 = this.ring1Size;
      const cosLatCam = Math.max(0.2, Math.cos(lat));
      const halfSpanLat = Math.min(
        HALF_PI * 0.45,
        this.ring1HalfSpanMeters / WGS84_MEAN_RADIUS_M,
      );
      const halfSpanLon = Math.min(
        Math.PI * 0.45,
        this.ring1HalfSpanMeters / (WGS84_MEAN_RADIUS_M * cosLatCam),
      );
      const spanLon = halfSpanLon * 2.0;
      const spanLat = halfSpanLat * 2.0;
      const stepLon = spanLon / n1;
      const stepLat = spanLat / n1;
      // Snap Ring 1 origin to texel steps to prevent shimmering while panning.
      const snappedCenterLon = Math.round(lon / stepLon) * stepLon;
      const snappedCenterLat = clamp(
        Math.round(lat / stepLat) * stepLat,
        -HALF_PI + halfSpanLat,
        HALF_PI - halfSpanLat,
      );
      const nextWestRad = snappedCenterLon - halfSpanLon;
      const nextSouthRad = snappedCenterLat - halfSpanLat;
      const nextInvSpanLon = 1.0 / spanLon;
      const nextInvSpanLat = 1.0 / spanLat;
      const ring1Moved =
        !this._ring1BaseValid ||
        this._ring1BaseF32 === null ||
        nextWestRad !== this._ring1WestRad ||
        nextSouthRad !== this._ring1SouthRad ||
        nextInvSpanLon !== this._ring1InvSpanLon ||
        nextInvSpanLat !== this._ring1InvSpanLat;

      this._ring1WestRad = nextWestRad;
      this._ring1SouthRad = nextSouthRad;
      this._ring1InvSpanLon = nextInvSpanLon;
      this._ring1InvSpanLat = nextInvSpanLat;
      this._ring1CenterLonRad = snappedCenterLon;
      this._ring1CenterLatRad = snappedCenterLat;
      this._ring1Ready = true;

      const cosLon1 = this._ring1CosLon;
      const sinLon1 = this._ring1SinLon;
      if (ring1Moved) {
        if (this._ring1BaseF32 === null) {
          this._ring1BaseF32 = new Float32Array(n1 * n1 * 4);
        }
        const r1Base = this._ring1BaseF32;
        for (let x = 0; x < n1; x++) {
          const lonR = wrapLonRad(nextWestRad + ((x + 0.5) / n1) * spanLon);
          cosLon1[x] = Math.cos(lonR);
          sinLon1[x] = Math.sin(lonR);
        }
        for (let y = 0; y < n1; y++) {
          const latR = clamp(
            nextSouthRad + ((y + 0.5) / n1) * spanLat,
            -HALF_PI + 1.0e-4,
            HALF_PI - 1.0e-4,
          );
          const rowOff = y * n1;
          for (let x = 0; x < n1; x++) {
            const lonR = wrapLonRad(nextWestRad + ((x + 0.5) / n1) * spanLon);
            evaluateProceduralOceanCurrent(lonR, latR, scratchFlowSample);
            const o4 = (rowOff + x) * 4;
            r1Base[o4] = scratchFlowSample.uMps;
            r1Base[o4 + 1] = scratchFlowSample.vMps;
            r1Base[o4 + 2] = scratchFlowSample.turbulence;
            r1Base[o4 + 3] = scratchFlowSample.tidalWeight;
          }
        }
        this._ring1BaseValid = true;
      }

      const ring1Base = this._ring1BaseF32;
      for (let y = 0; y < n1; y++) {
        const latR = clamp(
          nextSouthRad + ((y + 0.5) / n1) * spanLat,
          -HALF_PI + 1.0e-4,
          HALF_PI - 1.0e-4,
        );
        const cosLat = Math.cos(latR);
        const sinLat = Math.sin(latR);
        const cosLatSafe = Math.max(0.15, cosLat);
        const rowOff = y * n1;
        for (let x = 0; x < n1; x++) {
          const lonR = wrapLonRad(nextWestRad + ((x + 0.5) / n1) * spanLon);
          this._evaluatePointFast(
            lonR,
            latR,
            cosLon1[x],
            sinLon1[x],
            cosLat,
            sinLat,
            cosLatSafe,
            time,
            seasonPhase01,
            tideEnabled,
            tideExaggeration,
            scratchTideFrame,
            hasHarmonicSources,
            hasStreamedFlow,
            ring1Base,
            (rowOff + x) * 4,
            scratchSample,
          );
          this._writeTexel(false, x, y, scratchSample);
        }
      }
    }

    this._webglBytesDirty = true;

    // Evaluate anchor summary right at the camera point for FFT Ocean / SWE uniforms.
    this.sampleAt(lon, lat, scratchSample);
    this._writeHeader(
      scratchSample.uMps,
      scratchSample.vMps,
      scratchSample.turbulence,
      scratchSample.surfaceShiftM,
    );
    this._version++;
    return true;
  }

  /**
   * Bilinearly samples the active 2-ring clipmap (Ring 1 with smooth 15%
   * border feather into Ring 0), matching the WGSL and GLSL lookup identically.
   * Zero allocations when `result` is provided.
   */
  sampleAt(
    lonRad: number,
    latRad: number,
    result?: HydroFlowSample,
  ): HydroFlowSample {
    const out: HydroFlowSample = result ?? {
      uMps: 0.0,
      vMps: 0.0,
      surfaceShiftM: 0.0,
      turbulence: 0.0,
    };
    if (
      !this._enabled ||
      !Number.isFinite(lonRad) ||
      !Number.isFinite(latRad)
    ) {
      out.uMps = 0.0;
      out.vMps = 0.0;
      out.surfaceShiftM = 0.0;
      out.turbulence = 0.0;
      return out;
    }
    sampleTwoRingClipmap(
      lonRad,
      latRad,
      this.ring0Width,
      this.ring0Height,
      this._ring0F32,
      this._ring1Ready,
      this.ring1Size,
      this._ring1WestRad,
      this._ring1SouthRad,
      this._ring1InvSpanLon,
      this._ring1InvSpanLat,
      this._ring1F32,
      out,
    );
    return out;
  }
}

export default HydroFlowClipmap;
