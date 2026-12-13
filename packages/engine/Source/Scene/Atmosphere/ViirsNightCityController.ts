/**
 * Scene-layer controller for opt-in VIIRS Black Marble + Overture Maps linear
 * pre-tonemap city illumination and skyglow contributors.
 *
 * Strictly free of `Renderer/WebGPU` imports so both WebGPU and WebGL scenes
 * observe the same deterministic state on `frameState.nightCityLights`.
 *
 * @module Scene/Atmosphere/ViirsNightCityController
 */

import {
  evaluateViirsSurfaceEmission,
  extractViirsSkyGlowContributors,
  packViirsSkyGlowUniformsRTE,
  type ViirsCityCellInput,
  type ViirsSurfaceEmissionResult,
} from "./ViirsBlackMarbleCoupler.js";
import {
  MAX_SKYGLOW_CONTRIBUTORS,
  type SkyGlowContributor,
} from "./BlackMarbleSkyGlow.js";

export interface NightCityLightsConfig {
  enabled?: boolean;
  cells?: ReadonlyArray<ViirsCityCellInput>;
  representativeRadianceNwCm2Sr?: number;
  roadDensity?: number;
  buildingFraction?: number;
  ledFraction?: number;
}

export interface PublishedNightCityLightsState {
  readonly enabled: boolean;
  readonly contributorCount: number;
  readonly contributors: ReadonlyArray<SkyGlowContributor>;
  readonly skyGlowUniformsRTE: Float32Array;
  readonly surfaceEmission: ViirsSurfaceEmissionResult;
}

const _packedByScene = new WeakMap<object, Float32Array>();

/**
 * Updates opt-in VIIRS night-city lighting state on `frameState.nightCityLights`.
 * Strict no-op unless `scene.nightCityLights?.enabled === true`.
 */
export function updateSceneNightCityLights(
  scene: {
    nightCityLights?: NightCityLightsConfig;
    _frameState?: Record<string, unknown>;
  },
  frameState: Record<string, unknown> & {
    camera?: { positionWC?: { x: number; y: number; z: number } };
    context?: {
      uniformState?: { sunDirectionWC?: { x: number; y: number; z: number } };
    };
  },
): PublishedNightCityLightsState | null {
  const cfg = scene?.nightCityLights;
  if (!cfg || cfg.enabled !== true) {
    if (frameState) {
      frameState.nightCityLights = undefined;
    }
    return null;
  }

  let packed = _packedByScene.get(scene);
  if (!packed) {
    packed = new Float32Array(MAX_SKYGLOW_CONTRIBUTORS * 4);
    _packedByScene.set(scene, packed);
  }
  packed.fill(0);

  const camPos = frameState.camera?.positionWC ?? {
    x: 6378137.0,
    y: 0.0,
    z: 0.0,
  };
  const cells = cfg.cells ?? [];
  const contributors = extractViirsSkyGlowContributors(cells, camPos);
  const packedCount = packViirsSkyGlowUniformsRTE(cells, camPos, packed);

  const camLen = Math.hypot(camPos.x, camPos.y, camPos.z) || 1.0;
  const sunDir = frameState.context?.uniformState?.sunDirectionWC ?? {
    x: 0.0,
    y: 1.0,
    z: 0.0,
  };
  const sunLen = Math.hypot(sunDir.x, sunDir.y, sunDir.z) || 1.0;
  const sunElevationSin =
    (sunDir.x * camPos.x + sunDir.y * camPos.y + sunDir.z * camPos.z) /
    (sunLen * camLen);
  const surfaceEmission = evaluateViirsSurfaceEmission({
    viirsRadianceNwCm2Sr:
      cfg.representativeRadianceNwCm2Sr ??
      (contributors.length > 0 ? contributors[0].radiance * 60.0 : 0.0),
    roadDensity: cfg.roadDensity ?? 0.5,
    buildingFraction: cfg.buildingFraction ?? 0.4,
    cameraDistanceMeters: Math.max(10.0, camLen - 6371000.0),
    sunElevationSin,
    ledFraction: cfg.ledFraction ?? 0.35,
  });

  const published: PublishedNightCityLightsState = {
    enabled: true,
    contributorCount: Math.min(contributors.length, packedCount),
    contributors,
    skyGlowUniformsRTE: packed,
    surfaceEmission,
  };
  frameState.nightCityLights = published;
  return published;
}
