/**
 * Whole-stop binary16 pre-exposure, CIE 1951 mesopic Purkinje rod-cone shift,
 * and Björn Ottosson Oklab perceptual color-grading math shared across CPU
 * preparation and GPU post-process stages.
 *
 * Pre-exposure scales linear scene radiance by an exact power of two `2^P`
 * (`P` in `[-14, 14]`), shifting only the IEEE-754 floating-point exponent by
 * `P` with zero mantissa rounding error so extreme night and solar scenes stay
 * centered inside the normal range of `rgba16float` framebuffers (`[2^-14, 65504]`),
 * then multiplies by `2^-P` immediately before tonemapping.
 *
 * References:
 *   - Lagarde & de Rousiers, "Moving Frostbite to Physically Based Rendering 3.0" (SIGGRAPH 2014).
 *   - Rolandjg/fableflight (MIT; see LICENSE.md): whole-stop pre-exposure.
 *   - CIE 1951 scotopic luminous efficiency `V'(lambda)` & Kirk / Thompson mesopic rod-cone model;
 *     HuberyLL/ponlai (MIT).
 *   - Björn Ottosson, "A perceptual color space for image processing" (Oklab, 2020, MIT).
 */

export interface ScenePreExposureState {
  readonly enabled: boolean;
  readonly preExposureStops: number;
  readonly preExposureScale: number;
  readonly preExposureInvScale: number;
}

const NEUTRAL_PRE_EXPOSURE: ScenePreExposureState = Object.freeze({
  enabled: false,
  preExposureStops: 0,
  preExposureScale: 1.0,
  preExposureInvScale: 1.0,
});

function smoothstepScalar(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0.0, Math.min(1.0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/**
 * Computes an exact power-of-two `f16`-safe pre-exposure factor from either an
 * explicit stop offset or an estimated average scene luminance (`cd/m^2` / linear unit).
 */
export function computeScenePreExposure(options?: {
  enabled?: boolean;
  evStops?: number;
  averageLuminance?: number;
  middleGrey?: number;
}): ScenePreExposureState {
  if (!options || options.enabled !== true) {
    return NEUTRAL_PRE_EXPOSURE;
  }
  let rawStops = 0.0;
  if (typeof options.evStops === "number" && Number.isFinite(options.evStops)) {
    rawStops = options.evStops;
  } else if (
    typeof options.averageLuminance === "number" &&
    Number.isFinite(options.averageLuminance) &&
    options.averageLuminance > 0.0
  ) {
    const key =
      typeof options.middleGrey === "number" && options.middleGrey > 0.0
        ? options.middleGrey
        : 0.18;
    rawStops = Math.log2(key / Math.max(options.averageLuminance, 1.0e-8));
  }
  const stops = Math.max(-14, Math.min(14, Math.round(rawStops)));
  if (stops === 0) {
    return {
      enabled: true,
      preExposureStops: 0,
      preExposureScale: 1.0,
      preExposureInvScale: 1.0,
    };
  }
  const scale = Math.pow(2.0, stops);
  return {
    enabled: true,
    preExposureStops: stops,
    preExposureScale: scale,
    preExposureInvScale: 1.0 / scale,
  };
}

/**
 * Evaluates the non-negative, energy-bounded CIE 1951 mesopic Purkinje rod-cone
 * shift on a linear RGB triplet. Above photopic luminance `Y >= 0.04`, the rod
 * weight is identically `0.0`.
 */
export function evaluateMesopicPurkinjeShift(
  rgb: readonly [number, number, number],
  purkinjeStrength: number,
  scotopicTintStrength: number = 0.65,
): [number, number, number] {
  const r = Math.max(0.0, rgb[0]);
  const g = Math.max(0.0, rgb[1]);
  const b = Math.max(0.0, rgb[2]);
  if (!(purkinjeStrength > 0.0)) {
    return [r, g, b];
  }
  const photopicY = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (photopicY >= 0.04) {
    return [r, g, b];
  }
  const mesopicWeight =
    (1.0 - smoothstepScalar(0.0004, 0.04, photopicY)) *
    Math.max(0.0, Math.min(1.0, purkinjeStrength));
  const scotopicY = 0.062 * r + 0.608 * g + 0.33 * b;
  const tintMix = Math.max(0.0, Math.min(1.0, scotopicTintStrength));
  const rodR = scotopicY * (1.0 + (0.72 - 1.0) * tintMix);
  const rodG = scotopicY * (1.0 + (0.96 - 1.0) * tintMix);
  const rodB = scotopicY * (1.0 + (1.38 - 1.0) * tintMix);
  return [
    Math.max(0.0, r + (rodR - r) * mesopicWeight),
    Math.max(0.0, g + (rodG - g) * mesopicWeight),
    Math.max(0.0, b + (rodB - b) * mesopicWeight),
  ];
}

export function linearSrgbToOklab(
  rIn: number,
  gIn: number,
  bIn: number,
): [number, number, number] {
  const r = Math.max(0.0, rIn);
  const g = Math.max(0.0, gIn);
  const b = Math.max(0.0, bIn);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabToLinearSrgb(
  L: number,
  a: number,
  b: number,
): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    Math.max(0.0, 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    Math.max(0.0, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    Math.max(0.0, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/**
 * Evaluates perceptual Oklab brightness, smooth hyperbolic contrast, and
 * constant-hue chroma saturation matching `ColorGrading.wgsl` (`oklabMode`).
 */
export function evaluateOklabBcs(
  rgb: readonly [number, number, number],
  brightness: number,
  contrast: number,
  saturation: number,
): [number, number, number] {
  let [L, a, b] = linearSrgbToOklab(rgb[0], rgb[1], rgb[2]);
  L = Math.max(0.0, L + brightness * 0.5);
  const pivot = 0.58;
  const dL = L - pivot;
  const k = Math.max(contrast, 0.0);
  const shapedDL =
    (dL * k) / (1.0 + Math.abs(dL) * Math.max(k - 1.0, 0.0) * 0.85);
  L = Math.max(0.0, pivot + shapedDL);
  const sat = Math.max(saturation, 0.0);
  a *= sat;
  b *= sat;
  return oklabToLinearSrgb(L, a, b);
}

export default {
  computeScenePreExposure,
  evaluateMesopicPurkinjeShift,
  linearSrgbToOklab,
  oklabToLinearSrgb,
  evaluateOklabBcs,
};
