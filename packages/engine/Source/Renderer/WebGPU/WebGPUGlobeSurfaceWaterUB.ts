/// <reference types="@webgpu/types" />
/**
 * Companion water camera-uniform resolver and tail packer for
 * `WebGPUGlobeSurfaceCameraUB` and `WebGPUGlobeSurfaceRenderer`.
 *
 * Isolates the water-specific camera uniform controls, once-per-frame geoid
 * undulation and active 3D FFT-ocean core-radius resolution, per-tile f64
 * coarse wave-group phase folding, and submerged terrain-skirt retention so
 * `WebGPUGlobeSurfaceCameraUB` stays focused on the core camera matrices and
 * lighting lanes.
 *
 * @module WebGPUGlobeSurfaceWaterUB
 */

import GeoidUndulationGrid from "../../Core/GeoidUndulationGrid.js";
import VerticalDatum from "../../Core/VerticalDatum.js";
import { fractionalPart } from "./WebGPUAlignmentAndMathUtils.js";
import {
  COASTAL_SWE_ROLLER_FOAM_OFFSET,
  COASTAL_SWE_SWASH_RUNUP_OFFSET,
  EMERGENCE_WETNESS_OFFSET,
  ROV_SPOTLIGHT_GAIN_OFFSET,
  WATER_CAMERA_TAIL_FLOATS,
} from "./WebGPUGlobeSurfaceTypes.js";

const ONE_OVER_TWO_PI = 0.15915494309189535;
const ONE_OVER_PI = 0.3183098861837907;
const DEFAULT_FFT_CORE_RADIUS_METERS = 2100.0;

/**
 * Exact integer repeat count around the equatorial circumference (`~1.2 km`
 * wave-group period: `40,075,017 m / 33,396 ≈ 1,200 m`). Keeping the repeat
 * count an exact integer makes per-tile f64 `fract(originUV * 33396.0)` fold
 * without phase jumps across quadtree tile boundaries or the `±180°`
 * antimeridian while breaking the `150 m` normal-map grid periodicity.
 */
export const OCEAN_GROUP_REPEATS = 33396.0;

/**
 * Exact integer repeat count of the seabed lattice around the equatorial
 * circumference (`40,075,017 m / 1,000 ≈ 40 km` east, half that north). The
 * enhanced ocean's dive reads metres within one cell for its seabed layers,
 * so the per-tile f64 `fract(originUV * 1000.0)` keeps that coordinate
 * continuous across tile boundaries and the `±180°` antimeridian; it wraps only
 * on the cell lines.
 */
export const OCEAN_SEABED_REPEATS = 1000.0;

/**
 * The tile-provider fields the globe camera UB reads for the water controls.
 * `Globe.beginFrame` mirrors them from `globe.water` every frame.
 */
export interface WaterCameraControlSource {
  waterQualityPreset?: string;
  waterSubmersibleLightEnabled?: boolean;
  waterSubmersibleLightIntensity?: number;
  waterBathymetricReliefBoost?: number;
  waterEmergenceWetness?: number;
  waterVesselWakeIntensity?: number;
  // True only when a consumer uploads vessel-wake emitter positions to the
  // globe shader. Nothing sets it yet until emitter buffers are wired,
  // so the wake gate below stays exactly 0.
  waterVesselWakeEmittersWired?: boolean;
  waterNearSurfaceTransparency?: number;
  waterDiveDepthMeters?: number;
}

/** The camera-UB lanes the water controls fill. */
export interface WaterCameraControls {
  /** `CameraUniforms.vesselWakeGate`: 0 unless a wake can actually be drawn. */
  vesselWakeGate: number;
  /** `hdrControl.z`: detail bias from the quality preset plus the relief boost. */
  detailBias: number;
  /** `CameraUniforms.rovSpotlightGain` (float 262): ROV headlamp gain when enabled, 0 otherwise. */
  rovSpotlightGain: number;
  /** `CameraUniforms.emergenceWetness` (float 263): emergence lens wetness in [0, 1]. */
  emergenceWetness: number;
  /** `waterCameraControl.x` (float 264): near-surface water transparency in [0, 1]. */
  nearSurfaceTransparency: number;
  /** `waterCameraControl.y` (float 265): dive depth in metres. */
  diveDepthMeters: number;
}

/** Frame-invariant water camera lanes resolved once per rendered frame. */
export interface WaterCameraLanes {
  controls: WaterCameraControls;
  fftOceanCoreRadiusMeters: number;
  geoidUndulationMeters: number;
  coastalSweSwashRunupM?: number;
  coastalSweRollerFoam?: number;
}

interface WaterCameraFrameCache {
  frameState: CesiumFrameState;
  frameNumber: number;
  tileProvider: CesiumGlobeTileProvider;
  enhancedOceanActive: boolean;
  sceneMode: number;
  cartoLive: boolean;
  eyeLon: number;
  eyeLat: number;
  eyeHeight: number;
  oceanFftActive: boolean;
  oceanFftCoreRadiusM: number;
  sweSwashRunupM: number;
  sweRollerFoam: number;
  lanes: WaterCameraLanes;
}

interface VerticalDatumModule {
  readonly AUTO: string;
  readonly ELLIPSOID: string;
  readonly GEOID: string;
  resolve(datum: string, terrainProvider?: unknown): string;
}

const verticalDatumApi = VerticalDatum as unknown as VerticalDatumModule;
const frameCacheByHost = new WeakMap<object, WaterCameraFrameCache>();

/**
 * Resolve the water-control lanes of the camera UB.
 *
 * The wake gate is its own lane so the preset and the relief boost can never
 * raise it: `hdrControl.z` used to carry preset + relief + wake in one float,
 * and the shader's wake gate read that float, so a HIGH preset alone drew a
 * wake with the wake feature off. `rovSpotlightGain` and `emergenceWetness`
 * occupy separate tail scalars so activating the ROV headlamp never zeroes an
 * in-progress camera emergence lens-wetness decay.
 */
export function resolveWaterCameraControls(
  source: WaterCameraControlSource,
): WaterCameraControls {
  const presetDelta =
    source.waterQualityPreset === "LOW"
      ? -0.35
      : source.waterQualityPreset === "HIGH"
        ? 0.45
        : 0.0;
  const reliefDelta =
    Math.max(0.0, source.waterBathymetricReliefBoost ?? 0.0) * 0.5;
  const wakeIntensity = Math.max(0.0, source.waterVesselWakeIntensity ?? 0.0);
  const rovActive = source.waterSubmersibleLightEnabled === true;
  const emergenceWet = Math.max(
    0.0,
    Math.min(1.0, source.waterEmergenceWetness ?? 0.0),
  );
  return {
    vesselWakeGate:
      source.waterVesselWakeEmittersWired === true
        ? Math.min(1.0, wakeIntensity * 0.5)
        : 0.0,
    detailBias: presetDelta + reliefDelta,
    rovSpotlightGain: rovActive
      ? Math.max(0.05, source.waterSubmersibleLightIntensity ?? 1.0)
      : 0.0,
    emergenceWetness: emergenceWet > 0.001 ? emergenceWet : 0.0,
    nearSurfaceTransparency: Math.max(
      0.0,
      Math.min(1.0, source.waterNearSurfaceTransparency ?? 0.0),
    ),
    diveDepthMeters: Math.max(0.0, source.waterDiveDepthMeters ?? 0.0),
  };
}

function isEyeCartographicLive(
  uniformState: CesiumUniformState | undefined,
): boolean {
  const carto = uniformState?.eyeCartographic;
  return (
    carto !== undefined &&
    Number.isFinite(carto.x) &&
    Number.isFinite(carto.y) &&
    Number.isFinite(carto.z) &&
    carto.z === uniformState?.eyeHeight
  );
}

interface CoastalSweSourceLike {
  _coastalSweEnabled?: boolean;
  coastalSweEnabled?: boolean;
  _coastalSweSwashRunupM?: number;
  _coastalSweRollerFoam?: number;
  coastalSweSolver?: {
    maxSwashRunupMeters?: number;
    activeRollerFoamMean?: number;
  };
}

const scratchSweState = {
  runup: 0.0,
  foam: 0.0,
};

function resolveCoastalSweSwashAndFoam(
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState | undefined,
): { runup: number; foam: number } {
  const fsAny = frameState as
    | {
        _oceanSceneWaterPrimitive?: CoastalSweSourceLike;
        oceanSurfacePrimitive?: CoastalSweSourceLike;
      }
    | undefined;
  const swePrim =
    fsAny?._oceanSceneWaterPrimitive ??
    fsAny?.oceanSurfacePrimitive ??
    (tileProvider._oceanPrimitive as CoastalSweSourceLike | undefined);
  const sweActive =
    swePrim?._coastalSweEnabled === true || swePrim?.coastalSweEnabled === true;
  if (!sweActive) {
    scratchSweState.runup = 0.0;
    scratchSweState.foam = 0.0;
    return scratchSweState;
  }
  const runup =
    swePrim?._coastalSweSwashRunupM ??
    swePrim?.coastalSweSolver?.maxSwashRunupMeters ??
    0.0;
  const foam =
    swePrim?._coastalSweRollerFoam ??
    swePrim?.coastalSweSolver?.activeRollerFoamMean ??
    0.0;
  scratchSweState.runup = Number.isFinite(runup) ? Math.max(0.0, runup) : 0.0;
  scratchSweState.foam = Number.isFinite(foam) ? Math.max(0.0, foam) : 0.0;
  return scratchSweState;
}

function computeWaterCameraLanes(
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState | undefined,
  frameState: CesiumFrameState | undefined,
  enhancedOceanActive: boolean,
  sceneMode: number,
  cartoLive: boolean,
  eyeLon: number,
  eyeLat: number,
  eyeHeight: number | undefined,
  coastalSweSwashRunupM: number,
  coastalSweRollerFoam: number,
): WaterCameraLanes {
  const controls = resolveWaterCameraControls(
    tileProvider as unknown as WaterCameraControlSource,
  );

  let geoidUndulationMeters = 0.0;
  if (enhancedOceanActive && cartoLive) {
    const resolvedDatum = verticalDatumApi.resolve(
      tileProvider.oceanVerticalDatum ?? verticalDatumApi.AUTO,
      tileProvider.terrainProvider,
    );
    if (resolvedDatum === verticalDatumApi.GEOID) {
      const grid = GeoidUndulationGrid.getEgm2008();
      if (grid !== undefined && typeof grid.sample === "function") {
        const sampled = grid.sample(eyeLon, eyeLat);
        if (typeof sampled === "number" && Number.isFinite(sampled)) {
          geoidUndulationMeters = sampled;
        }
      }
    }
  }

  let fftOceanCoreRadiusMeters = 0.0;
  if (
    enhancedOceanActive &&
    sceneMode === 3 &&
    frameState?.oceanFftActive === true
  ) {
    const rawCoreRadius = frameState.oceanFftCoreRadiusM;
    fftOceanCoreRadiusMeters =
      typeof rawCoreRadius === "number" &&
      Number.isFinite(rawCoreRadius) &&
      rawCoreRadius > 0.0
        ? rawCoreRadius
        : DEFAULT_FFT_CORE_RADIUS_METERS;
    if (fftOceanCoreRadiusMeters > 0.0 && eyeHeight !== undefined) {
      const altAboveSea = Math.max(0.0, eyeHeight - geoidUndulationMeters);
      const lidT = Math.max(
        0.0,
        Math.min(1.0, (altAboveSea - 3500.0) / 1000.0),
      );
      const lidAltKeep = 1.0 - lidT * lidT * (3.0 - 2.0 * lidT);
      fftOceanCoreRadiusMeters *= lidAltKeep;
    }
  }

  return {
    controls,
    fftOceanCoreRadiusMeters,
    geoidUndulationMeters,
    coastalSweSwashRunupM,
    coastalSweRollerFoam,
  };
}

/**
 * Resolve frame-invariant water camera lanes once per rendered frame per host,
 * avoiding redundant per-tile datum resolution and EGM2008 grid sampling while
 * bypassing the cache when `frameState` has no finite `frameNumber`.
 */
export function resolveWaterCameraLanes(
  host: object | undefined,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState | undefined,
  frameState: CesiumFrameState | undefined,
): WaterCameraLanes {
  const enhancedOceanActive = tileProvider.enableEnhancedOcean === true;
  const sceneMode = frameState?.mode ?? 3;
  const cartoLive = isEyeCartographicLive(uniformState);
  const carto = uniformState?.eyeCartographic;
  const eyeLon = cartoLive && carto !== undefined ? carto.x : 0.0;
  const eyeLat = cartoLive && carto !== undefined ? carto.y : 0.0;
  const rawEyeHeight =
    cartoLive && carto !== undefined
      ? carto.z
      : typeof uniformState?.eyeHeight === "number" &&
          Number.isFinite(uniformState.eyeHeight)
        ? uniformState.eyeHeight
        : undefined;
  const cacheEyeHeight = rawEyeHeight ?? Number.NaN;
  const sweState = resolveCoastalSweSwashAndFoam(tileProvider, frameState);
  const sweSwashRunupM = sweState.runup;
  const sweRollerFoam = sweState.foam;

  const frameNumber = (frameState as { frameNumber?: number } | undefined)
    ?.frameNumber;
  const canCache =
    host !== undefined &&
    frameState !== undefined &&
    typeof frameNumber === "number" &&
    Number.isFinite(frameNumber);

  const oceanFftActive = frameState?.oceanFftActive === true;
  const oceanFftCoreRadiusM =
    typeof frameState?.oceanFftCoreRadiusM === "number" &&
    Number.isFinite(frameState.oceanFftCoreRadiusM)
      ? frameState.oceanFftCoreRadiusM
      : 0.0;

  if (canCache) {
    const cached = frameCacheByHost.get(host);
    if (
      cached !== undefined &&
      cached.frameState === frameState &&
      cached.frameNumber === frameNumber &&
      cached.tileProvider === tileProvider &&
      cached.enhancedOceanActive === enhancedOceanActive &&
      cached.sceneMode === sceneMode &&
      cached.cartoLive === cartoLive &&
      cached.eyeLon === eyeLon &&
      cached.eyeLat === eyeLat &&
      Object.is(cached.eyeHeight, cacheEyeHeight) &&
      cached.oceanFftActive === oceanFftActive &&
      cached.oceanFftCoreRadiusM === oceanFftCoreRadiusM &&
      cached.sweSwashRunupM === sweSwashRunupM &&
      cached.sweRollerFoam === sweRollerFoam
    ) {
      return cached.lanes;
    }
  }

  const lanes = computeWaterCameraLanes(
    tileProvider,
    uniformState,
    frameState,
    enhancedOceanActive,
    sceneMode,
    cartoLive,
    eyeLon,
    eyeLat,
    rawEyeHeight,
    sweSwashRunupM,
    sweRollerFoam,
  );

  if (canCache) {
    frameCacheByHost.set(host, {
      frameState,
      frameNumber,
      tileProvider,
      enhancedOceanActive,
      sceneMode,
      cartoLive,
      eyeLon,
      eyeLat,
      eyeHeight: cacheEyeHeight,
      oceanFftActive,
      oceanFftCoreRadiusM,
      sweSwashRunupM,
      sweRollerFoam,
      lanes,
    });
  }

  return lanes;
}

/**
 * Write `rovSpotlightGain` (`262`), `emergenceWetness` (`263`),
 * `waterCameraControl` (`264..267`), and per-tile `waterWaveGroupControl`
 * (`268..271`: the wave-group phase, then the seabed-lattice phase) into the
 * camera uniform scratch buffer. The two per-tile phases are written only for
 * an enhanced-ocean tile; every other tile gets zeros.
 */
export function writeWaterCameraTail(
  data: Float32Array,
  offset: number,
  lanes: WaterCameraLanes,
  tile:
    | { level: number; x: number; y: number; rectangle: CesiumRectangle }
    | undefined,
  enhancedOceanActive: boolean,
): void {
  data[ROV_SPOTLIGHT_GAIN_OFFSET] = lanes.controls.rovSpotlightGain;
  data[EMERGENCE_WETNESS_OFFSET] = lanes.controls.emergenceWetness;

  data[offset] = lanes.controls.nearSurfaceTransparency;
  data[offset + 1] = lanes.controls.diveDepthMeters;
  data[offset + 2] = lanes.fftOceanCoreRadiusMeters;
  data[offset + 3] = lanes.geoidUndulationMeters;

  const rect = tile?.rectangle;
  if (
    enhancedOceanActive &&
    rect !== undefined &&
    Number.isFinite(rect.west) &&
    Number.isFinite(rect.south)
  ) {
    const originU = rect.west * ONE_OVER_TWO_PI + 0.5;
    const originV = rect.south * ONE_OVER_PI + 0.5;
    data[offset + 4] = fractionalPart(originU * OCEAN_GROUP_REPEATS);
    data[offset + 5] = fractionalPart(originV * OCEAN_GROUP_REPEATS);
    data[offset + 6] = fractionalPart(originU * OCEAN_SEABED_REPEATS);
    data[offset + 7] = fractionalPart(originV * OCEAN_SEABED_REPEATS);
    data[COASTAL_SWE_SWASH_RUNUP_OFFSET] = lanes.coastalSweSwashRunupM ?? 0.0;
    data[COASTAL_SWE_ROLLER_FOAM_OFFSET] = lanes.coastalSweRollerFoam ?? 0.0;
  } else {
    data[offset + 4] = 0.0;
    data[offset + 5] = 0.0;
    data[offset + 6] = 0.0;
    data[offset + 7] = 0.0;
    data[COASTAL_SWE_SWASH_RUNUP_OFFSET] = 0.0;
    data[COASTAL_SWE_ROLLER_FOAM_OFFSET] = 0.0;
  }
  void WATER_CAMERA_TAIL_FLOATS;
}

/**
 * Retain terrain tile skirts under enhanced ocean when the camera is submerged
 * below datum-corrected sea level (`eyeWaterAltitude < 0.5 m` or explicit
 * `diveDepthMeters > 0`), preventing inter-LOD cracks in underwater views while
 * keeping default underground skirt suppression unchanged.
 */
export interface OceanSkirtSurfaceTileLike {
  waterMaskTexture?: unknown;
  _waterMaskEvaluated?: boolean;
  renderedMesh?:
    | { maximumHeight?: number; encoding?: { maximumHeight?: number } }
    | undefined;
  mesh?:
    | { maximumHeight?: number; encoding?: { maximumHeight?: number } }
    | undefined;
}

function isSubmergedWaterSkirtTile(
  tileProvider: CesiumGlobeTileProvider,
  surfaceTile: OceanSkirtSurfaceTileLike | null | undefined,
  geoidUndulationMeters: number,
): boolean {
  if (!surfaceTile) {
    return true;
  }
  const mesh = surfaceTile.renderedMesh ?? surfaceTile.mesh;
  const tileMaxHeight = mesh?.maximumHeight ?? mesh?.encoding?.maximumHeight;
  if (
    typeof tileMaxHeight === "number" &&
    Number.isFinite(tileMaxHeight) &&
    tileMaxHeight > geoidUndulationMeters + 2.5
  ) {
    return false;
  }
  const tpFlags = tileProvider as {
    hasWaterMask?: boolean;
    showWaterMask?: boolean;
    terrainProvider?: { hasWaterMask?: boolean };
  };
  const waterMaskKnown =
    tpFlags.hasWaterMask === true ||
    tpFlags.showWaterMask === true ||
    tpFlags.terrainProvider?.hasWaterMask === true ||
    surfaceTile._waterMaskEvaluated === true;
  if (waterMaskKnown && !surfaceTile.waterMaskTexture) {
    return false;
  }
  return true;
}

export function shouldRetainSubmergedOceanSkirts(
  host: object | undefined,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState | undefined,
  frameState: CesiumFrameState | undefined,
  surfaceTile?: OceanSkirtSurfaceTileLike | null,
): boolean {
  if (tileProvider.enableEnhancedOcean !== true) {
    return false;
  }
  const lanes = resolveWaterCameraLanes(
    host,
    tileProvider,
    uniformState,
    frameState,
  );
  if (lanes.controls.diveDepthMeters > 0.0) {
    return isSubmergedWaterSkirtTile(
      tileProvider,
      surfaceTile,
      lanes.geoidUndulationMeters,
    );
  }
  const cartoLive = isEyeCartographicLive(uniformState);
  const rawEyeHeight = cartoLive
    ? uniformState?.eyeCartographic?.z
    : typeof uniformState?.eyeHeight === "number" &&
        Number.isFinite(uniformState.eyeHeight)
      ? uniformState.eyeHeight
      : undefined;
  if (rawEyeHeight === undefined) {
    return false;
  }
  const eyeWaterAltitude = rawEyeHeight - lanes.geoidUndulationMeters;
  if (eyeWaterAltitude < 0.5) {
    return isSubmergedWaterSkirtTile(
      tileProvider,
      surfaceTile,
      lanes.geoidUndulationMeters,
    );
  }
  const tileMaxHeight =
    surfaceTile?.renderedMesh?.maximumHeight ??
    surfaceTile?.renderedMesh?.encoding?.maximumHeight;
  return (
    Boolean(surfaceTile?.waterMaskTexture) &&
    typeof tileMaxHeight === "number" &&
    Number.isFinite(tileMaxHeight) &&
    rawEyeHeight > tileMaxHeight + 4.0
  );
}
