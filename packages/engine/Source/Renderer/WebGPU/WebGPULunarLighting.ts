import { getLunarEclipseMoonlightFactor } from "../../Scene/EclipseState.js";
import { computeMoonPhaseBrightness } from "../../Scene/MoonPhaseBrightness.js";

interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

interface LunarFrame {
  moonDirectionWC?: Vec3Like;
  moonPositionWC?: Vec3Like;
  celestialEphemerisSample?: { moonPositionWC?: Vec3Like };
  camera?: { positionWC?: Vec3Like };
  moonPhaseFraction?: number;
  lunarEclipse?: { inProgress?: boolean; discLuminanceFactor?: number };
  atmosphericConditions?: {
    lighting?: {
      enableMoonLight?: boolean;
      enableDualLightAtmosphere?: boolean;
      enableLunarEclipse?: boolean;
      moonIntensity?: number;
    };
  };
}

const _scratchTopocentricSkyCos: Vec3Like = { x: 0, y: 0, z: 1 };
const _scratchTopocentricPack: Vec3Like = { x: 0, y: 0, z: 1 };

/** Resolve topocentric Moon direction from observer to Moon center, falling back to geocentric moonDirectionWC. */
export function resolveTopocentricMoonDirection(
  frame: LunarFrame | undefined,
  result?: Vec3Like,
  observerPositionWC?: Vec3Like,
): Vec3Like | undefined {
  if (!frame) {
    return undefined;
  }
  const moonPos =
    frame.moonPositionWC ?? frame.celestialEphemerisSample?.moonPositionWC;
  const camPos = observerPositionWC ?? frame.camera?.positionWC;
  if (
    moonPos &&
    camPos &&
    typeof moonPos.x === "number" &&
    typeof moonPos.y === "number" &&
    typeof moonPos.z === "number" &&
    typeof camPos.x === "number" &&
    typeof camPos.y === "number" &&
    typeof camPos.z === "number"
  ) {
    const dx = moonPos.x - camPos.x;
    const dy = moonPos.y - camPos.y;
    const dz = moonPos.z - camPos.z;
    const lenSq = dx * dx + dy * dy + dz * dz;
    if (Number.isFinite(lenSq) && lenSq > 1.0) {
      const invLen = 1.0 / Math.sqrt(lenSq);
      const out = result ?? { x: 0, y: 0, z: 1 };
      out.x = dx * invLen;
      out.y = dy * invLen;
      out.z = dz * invLen;
      return out;
    }
  }
  return frame.moonDirectionWC;
}

/**
 * Resolve the incident moonlight before local horizon and cloud occlusion.
 * The strength follows the Moon's brightness with phase rather than its lit
 * area: the full Moon gives the configured intensity, a half-lit one about a
 * tenth of it, and a frame without a Moon (a lit fraction of zero) gives none.
 */
export function lunarLightStrength(frame: LunarFrame): number {
  const lighting = frame.atmosphericConditions?.lighting;
  const direction = frame.moonDirectionWC;
  const phase = frame.moonPhaseFraction ?? 0;
  const intensity = lighting?.moonIntensity ?? 0.05;
  if (
    !direction ||
    lighting?.enableMoonLight !== true ||
    !(phase > 0 && phase <= 1) ||
    !(intensity > 0 && Number.isFinite(intensity))
  ) {
    return 0;
  }
  const { x, y, z } = direction;
  if (!(Math.abs(x * x + y * y + z * z - 1) < 1e-4)) {
    return 0;
  }
  return (
    intensity *
    computeMoonPhaseBrightness(phase) *
    getLunarEclipseMoonlightFactor(frame.lunarEclipse, lighting)
  );
}

/** The lunar sky switch leaves direct illumination of clouds and fog intact. */
export function lunarSkyEnabled(frame: LunarFrame): boolean {
  const lighting = frame.atmosphericConditions?.lighting;
  return !!lighting && lighting.enableDualLightAtmosphere !== false;
}

/** Return the observer-relative zenith used by the azimuthal sky texture. */
export function moonSkyViewCosine(
  frame: LunarFrame,
  position: { x: number; y: number; z: number } | undefined,
  solarCosine: number | undefined,
  altitude: number,
  radius: number,
): number | undefined {
  const moon = resolveTopocentricMoonDirection(
    frame,
    _scratchTopocentricSkyCos,
    position,
  );
  if (
    !position ||
    !moon ||
    !lunarSkyEnabled(frame) ||
    lunarLightStrength(frame) <= 0 ||
    solarCosine === undefined ||
    solarCosine > 0.01
  ) {
    return undefined;
  }
  const distance = Math.hypot(position.x, position.y, position.z);
  if (!(distance > 1 && radius > 0)) {
    return undefined;
  }
  const cosine =
    (moon.x * position.x + moon.y * position.y + moon.z * position.z) /
    distance;
  // Keep the bake ready just before moonrise. The fragment shader fades
  // visibility at the local ellipsoid horizon, including the observer dip.
  const ratio = radius / (radius + Math.max(0, altitude));
  const dip = Math.sqrt(Math.max(0, 1 - ratio * ratio));
  return cosine + dip > -0.04 ? Math.min(1, Math.max(-1, cosine)) : undefined;
}

// Sine of the depth below the observer's horizon at which no moonlight is
// left for the clouds, about 2.3 degrees.
const MOONSET_FADE_SINE = 0.04;

/**
 * The share of the incident moonlight that the clouds around an observer
 * receive, from where the Moon stands against the observer's horizon. It is 1
 * while the Moon's centre is on or above the horizon the observer sees (the
 * dip of that horizon at the observer's height included), 0 once the sine of
 * its depth below that horizon reaches 0.04, and a smooth step between, so
 * moonlight neither appears nor vanishes at once as the Moon rises or sets.
 * Without a Moon direction or an observer position there is no horizon to
 * test, and the share is 1.
 */
export function moonHorizonVisibility(
  moon: Vec3Like | null | undefined,
  position: Vec3Like | null | undefined,
  height: number,
): number {
  if (!moon || !position) {
    return 1;
  }
  const distance = Math.hypot(position.x, position.y, position.z);
  if (!(distance > 1)) {
    return 1;
  }
  const cosine =
    (moon.x * position.x + moon.y * position.y + moon.z * position.z) /
    distance;
  const ratio = height > 0 ? Math.max(0, distance - height) / distance : 1;
  const dip = Math.sqrt(Math.max(0, 1 - ratio * ratio));
  const above = (cosine + dip) / MOONSET_FADE_SINE + 1;
  if (!(above < 1)) {
    return 1;
  }
  if (!(above > 0)) {
    return 0;
  }
  return above * above * (3 - 2 * above);
}

/** Keep the analytic fallback independent of the solar sky-view lookup. */
export function packSkyMoonlight(
  data: Float32Array,
  frame: LunarFrame,
  solarSkyView: boolean,
  dualLightInline: boolean,
  moonSkyViewReady = false,
): void {
  const lighting = frame.atmosphericConditions?.lighting;
  const moon = resolveTopocentricMoonDirection(frame, _scratchTopocentricPack);
  data[108] = moon?.x ?? 0;
  data[109] = moon?.y ?? 0;
  data[110] = moon?.z ?? 1;
  data[112] = dualLightInline ? (frame.moonPhaseFraction ?? 1) : 0;
  data[113] = lighting?.moonIntensity ?? 0.12;
  data[114] =
    solarSkyView && lunarSkyEnabled(frame) ? lunarLightStrength(frame) : 0;
  data[115] = moonSkyViewReady && data[114]! > 0 ? 1 : 0;
}
