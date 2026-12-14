/// <reference types="@webgpu/types" />
/**
 * Modular physical bridge coupling active Nubis3 {@link CloudStormRegistry}
 * storms (Hurricanes, Supercells, Tornadoes) into FFT Ocean uniforms (rain
 * ripple intensity, storm shadow darkening, whitecap surge) and WebGPU Weather
 * Particles (precipitation intensity + cyclonic wind streaks).
 *
 * @private
 */
import type { Cartesian3 } from "@cesium/core";
import type { CloudStormRegistry } from "../../Scene/CloudStormRegistry.js";

interface ActiveStormCouplingState {
  registry: CloudStormRegistry | null;
  timeSeconds: number;
}

const activeStormByContext = new WeakMap<object, ActiveStormCouplingState>();
const scratchCamPos = { x: 0, y: 0, z: 0 } as Cartesian3;

export function publishActiveCloudStormRegistry(
  context: object,
  registry: CloudStormRegistry | undefined | null,
  timeSeconds: number,
): void {
  if (!registry || registry.count === 0) {
    activeStormByContext.delete(context);
    return;
  }
  let entry = activeStormByContext.get(context);
  if (!entry) {
    entry = { registry, timeSeconds };
    activeStormByContext.set(context, entry);
  } else {
    entry.registry = registry;
    entry.timeSeconds = timeSeconds;
  }
}

/**
 * Samples active storms at the camera position and modulates ocean atmosphere
 * uniform slots `ad[19]` (synoptic cloud transmittance) and `ad[23]` (rain
 * splash / ripple roughness boost in [0..0.08]).
 */
export function applyStormCouplingToOceanAtmosphere(
  context: object,
  camPos: { x: number; y: number; z: number } | undefined | null,
  ad: Float32Array,
): void {
  const state = activeStormByContext.get(context);
  if (!state?.registry || state.registry.count === 0 || !camPos) {
    return;
  }
  scratchCamPos.x = camPos.x;
  scratchCamPos.y = camPos.y;
  scratchCamPos.z = camPos.z;
  const sample = state.registry.sampleStormWeatherAt(
    scratchCamPos,
    state.timeSeconds,
  );
  if (sample.rainIntensity <= 0.005 && sample.windSpeedMps <= 1.0) {
    return;
  }
  // Rain ripple & splash roughness boost (ad[23] in [0..0.08]).
  const stormRainBoost = Math.min(0.08, sample.rainIntensity * 0.075);
  if (stormRainBoost > ad[23]) {
    ad[23] = stormRainBoost;
  }
  // Deepen ocean storm shadow transmittance under active Hurricane / Supercell cores.
  const stormDarken = Math.max(
    0.22,
    1.0 -
      sample.rainIntensity * 0.62 -
      Math.min(sample.windSpeedMps / 70.0, 0.25),
  );
  if (stormDarken < ad[19]) {
    ad[19] = stormDarken;
  }
}

/**
 * Evaluates extended-reach lightning ground/ocean bounce intensity [0..1] from
 * active storms (`outerRadius * 2.5` optical reach). Returns 0 when no storms
 * are flashing so steady-state globe/ocean renders remain bit-identical.
 */
export function sampleActiveStormLightningBounce(
  context: object | undefined | null,
  camPos: { x: number; y: number; z: number } | undefined | null,
): number {
  if (!context || !camPos) {
    return 0.0;
  }
  const state = activeStormByContext.get(context);
  if (!state?.registry || state.registry.count === 0) {
    return 0.0;
  }
  scratchCamPos.x = camPos.x;
  scratchCamPos.y = camPos.y;
  scratchCamPos.z = camPos.z;
  return state.registry.sampleStormLightningBounce(
    scratchCamPos,
    state.timeSeconds,
  );
}

/**
 * Applies synchronized cool blue-white storm lightning specular bounce directly
 * onto ocean sky zenith/horizon tints (`ad[40..46]`) after sky probe packing,
 * adding 0 lines to `OceanSurface.wgsl` (`< 950L` ceiling preserved).
 */
export function applyStormLightningToOceanSky(
  context: object | undefined | null,
  camPos: { x: number; y: number; z: number } | undefined | null,
  ad: Float32Array,
): void {
  const bounce = sampleActiveStormLightningBounce(context, camPos);
  if (bounce <= 0.002) {
    return;
  }
  const flash = bounce * 0.92;
  ad[40] += 0.46 * flash;
  ad[41] += 0.6 * flash;
  ad[42] += 1.0 * flash;
  ad[43] = Math.max(ad[43], Math.min(1.0, bounce * 0.68));
  ad[44] += 0.38 * flash;
  ad[45] += 0.5 * flash;
  ad[46] += 0.86 * flash;
}

/**
 * Returns storm-driven spindrift sea-spray boost strictly when the camera lies
 * inside an active Nubis3 Hurricane / Supercell wind core (`active: false`
 * outside storms so calm/non-storm ocean renders stay at 0 spindrift overhead).
 */
export function sampleActiveStormSpindriftDrive(
  context: object | undefined | null,
  camPos: { x: number; y: number; z: number } | undefined | null,
): { active: boolean; windSpeedMps: number; intensity: number } {
  if (!context || !camPos) {
    return { active: false, windSpeedMps: 0.0, intensity: 0.0 };
  }
  const state = activeStormByContext.get(context);
  if (!state?.registry || state.registry.count === 0) {
    return { active: false, windSpeedMps: 0.0, intensity: 0.0 };
  }
  scratchCamPos.x = camPos.x;
  scratchCamPos.y = camPos.y;
  scratchCamPos.z = camPos.z;
  const sample = state.registry.sampleStormWeatherAt(
    scratchCamPos,
    state.timeSeconds,
  );
  if (sample.windSpeedMps < 14.0 && sample.rainIntensity < 0.25) {
    return { active: false, windSpeedMps: 0.0, intensity: 0.0 };
  }
  const inten = Math.min(
    1.5,
    Math.max(
      0.25,
      (sample.windSpeedMps - 10.0) / 18.0 + sample.rainIntensity * 0.45,
    ),
  );
  return { active: true, windSpeedMps: sample.windSpeedMps, intensity: inten };
}

/**
 * Amplifies weather particle rain intensity & wind speed when the camera sits
 * inside an active Supercell or Hurricane rain shaft.
 */
export function resolveStormCoupledWeatherConfig(
  context: object,
  frameState: CesiumFrameState,
  weatherConfig: CesiumWeatherConfig,
): CesiumWeatherConfig {
  const state = activeStormByContext.get(context);
  const cam = frameState.camera?.positionWC;
  if (!state?.registry || state.registry.count === 0 || !cam) {
    return weatherConfig;
  }
  scratchCamPos.x = cam.x;
  scratchCamPos.y = cam.y;
  scratchCamPos.z = cam.z;
  const sample = state.registry.sampleStormWeatherAt(
    scratchCamPos,
    state.timeSeconds,
  );
  if (sample.rainIntensity <= 0.02 && sample.windSpeedMps <= 2.0) {
    return weatherConfig;
  }
  const baseIntensity = weatherConfig.intensity ?? 0.5;
  const baseWind = weatherConfig.windSpeed ?? 5.0;
  return {
    ...weatherConfig,
    intensity: Math.min(1.0, Math.max(baseIntensity, sample.rainIntensity)),
    windSpeed: Math.max(baseWind, sample.windSpeedMps * 0.45),
  };
}
