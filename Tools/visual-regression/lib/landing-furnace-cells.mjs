/**
 * The white-furnace cell of the landing probe: ten white spheres lit only by
 * a uniform white environment, captured with HDR off and on, and over black
 * for the mask, on both renderers; and the one place its band is declared.
 * @purpose Cell-table piece for probe-landing-cells.mjs: FURNACE_CELLS (spread into LANDING_CELLS by lib/landing-cell-table.mjs), the cell E-FURNACE on rig `model-white-furnace` (a `capture` cell that waits for pending pipelines, both renderers, the WebGPU capture of each page diffed against the same run's WebGL capture), pages sdr (HDR off, white background), hdr (HDR on) and locator (HDR off over black); FURNACE_ENVIRONMENT (the uniform environment the rig must carry: radiance 1, SH L00 = 1 and the rest 0, a cube of 255 texels, scene light 0, dynamic environment map off) and FURNACE_BAND, the cell's one declared band that lib/metrics/furnace-uniformity.mjs readFurnacePages reads (locator floor 24, rim erosion 3 px, tolerance 2 levels and 2 of tint, at least 400 mask pixels, sdr against the computed PBR Neutral level 239, hdr against its own corners); furnaceRigViolations, the pure check that a rig carries that environment. Sees a missing multiple-scattering term only on the rough metals (roughness 0.5 and up) and a doubled specular term; blind to the BRDF lookup table, the Fresnel curve, an f90 of 0.5 or more, and energy errors under about 6 % of radiance.
 * @status ACTIVE
 *
 * THE PREDICTION, HDR OFF. With HDR off both renderers tone-map a model
 * inline: the Khronos PBR Neutral curve, then the 1/2.2 power
 * (`tonemapAndGamma` in ModelPBRComplete.wgsl; `czm_pbrNeutralTonemapping`
 * then `czm_linearToSrgb` in LightingStageFS.glsl). Radiance 1.0 maps to
 * 0.86909 and 0.86909^(1/2.2) * 255 = 239.2, stored 239
 * (`predictedSdrLevel`, computed from FURNACE_ENVIRONMENT.radiance, never
 * typed). The background is written as given, 255, so on this page the
 * spheres read the predicted value rather than vanish.
 *
 * HDR ON. The model writes linear radiance and the post-process tone stage
 * maps the whole frame, background included, so the spheres must vanish into
 * the background: the reference is the frame's own corners, and the operator,
 * the exposure and the target's rounding cancel.
 *
 * WHAT THE BAND CAN SEE. Two levels about 239 is -6.3 % / +7.1 % of radiance
 * (0.37 of a level per 1 % on the PBR Neutral shoulder). Over the judged range
 * (each disc about 44 px in radius, eroded 3 px, so NdotV from 0.36 to 1),
 * with the engine's LUT integration: removing the multiple-scattering term
 * moves the metal row by 0 / 1 / 10 / 39 / 99 levels at roughness
 * 0 / .25 / .5 / .75 / 1, and the dielectric row by 0 (its
 * `1 - FssEss - FmsEms` weight absorbs it); doubling the specular term moves
 * every metal by 9 to 11; f90 forced to 0 moves the metals by 4 to 5 at the
 * mask's edge, f90 0.5 by 2 (inside the band); a specular cube 6 % dark moves
 * them by at most 2. With albedo 1 the LUT and the Fresnel curve cancel on
 * both rows, and white is a fixed point of every transfer curve, so a
 * linear-versus-sRGB decode of the cube is invisible.
 *
 * WHO READS THE BAND. lib/metrics/furnace-uniformity.mjs `readFurnacePages`
 * takes every band value from FURNACE_BAND (it has no defaults for them);
 * furnace-uniformity.spec.mjs pins each value and this rig's environment. No
 * verdict module of the probe reads the block yet: the probe captures the
 * three pages and diffs WebGPU against WebGL per page, and the furnace reading
 * is `readFurnacePages` over the saved frames.
 *
 * @module Tools/visual-regression/lib/landing-furnace-cells
 */

import { predictedSdrLevel } from "./metrics/furnace-uniformity.mjs";

/** The rig the cell stages. */
export const FURNACE_RIG = "model-white-furnace";

/** The cell's name. */
export const FURNACE_CELL = "E-FURNACE";

const freeze = (value) => Object.freeze(value);

/**
 * The uniform environment the rig must carry: outgoing radiance `radiance`
 * for an albedo-1 surface, as nine SH coefficients (L00 = radiance, the rest
 * 0) and a specular cube whose every texel is `cubeTexel` (radiance * 255 on
 * the RGBA8 UNORM scale), with no direct light and no dynamic environment.
 */
export const FURNACE_ENVIRONMENT = freeze({
  radiance: 1,
  cubeTexel: 255,
  specularEnvironmentMaps:
    "Apps/SampleData/models/WhiteFurnace/WhiteFurnaceEnvironment.ktx2",
  imageBasedLightingFactor: freeze([1, 1]),
  sceneLightIntensity: 0,
  environmentMapEnabled: false,
});

/** The cell's one declared band (see WHAT THE BAND CAN SEE). */
export const FURNACE_BAND = freeze({
  environment: FURNACE_ENVIRONMENT,
  locatorPage: "locator",
  locator: freeze({ floor: 24, erodePx: 3 }),
  tolerance: freeze({ maxDeviation: 2, maxTint: 2 }),
  minSubjectPixels: 400,
  pages: freeze({
    sdr: freeze({ reference: "predicted" }),
    hdr: freeze({ reference: "corners" }),
  }),
});

/** The value of every sphere on the HDR-off page, computed. */
export const FURNACE_PREDICTED_SDR = freeze({
  r: predictedSdrLevel(FURNACE_ENVIRONMENT.radiance),
  g: predictedSdrLevel(FURNACE_ENVIRONMENT.radiance),
  b: predictedSdrLevel(FURNACE_ENVIRONMENT.radiance),
});

/**
 * PURE. What keeps a rig from being this cell's furnace: its model dial's
 * lighting must be FURNACE_ENVIRONMENT's, field for field.
 *
 * @param {{dials?: {model?: object}}} rig
 * @returns {string[]}
 */
export function furnaceRigViolations(rig) {
  const out = [];
  const model = rig?.dials?.model;
  const env = FURNACE_ENVIRONMENT;
  if (!model) {
    return ["the rig has no model dial"];
  }
  if (model.sceneLightIntensity !== env.sceneLightIntensity) {
    out.push(`sceneLightIntensity must be ${env.sceneLightIntensity}`);
  }
  if (model.environmentMapEnabled !== env.environmentMapEnabled) {
    out.push(`environmentMapEnabled must be ${env.environmentMapEnabled}`);
  }
  if (model.lightColor !== undefined) {
    out.push("lightColor must be absent (the scene light carries the zero)");
  }
  const ibl = model.imageBasedLighting ?? {};
  const sh = ibl.sphericalHarmonicCoefficients;
  const wantSh = [[env.radiance, env.radiance, env.radiance]].concat(
    Array.from({ length: 8 }, () => [0, 0, 0]),
  );
  if (JSON.stringify(sh) !== JSON.stringify(wantSh)) {
    out.push(`sphericalHarmonicCoefficients must be ${JSON.stringify(wantSh)}`);
  }
  if (ibl.specularEnvironmentMaps !== env.specularEnvironmentMaps) {
    out.push(`specularEnvironmentMaps must be ${env.specularEnvironmentMaps}`);
  }
  if (
    JSON.stringify(ibl.imageBasedLightingFactor) !==
    JSON.stringify(env.imageBasedLightingFactor)
  ) {
    out.push("imageBasedLightingFactor must be [1, 1]");
  }
  if (env.cubeTexel !== Math.round(env.radiance * 255)) {
    out.push("the cube texel must be the radiance on the 0..255 scale");
  }
  return out;
}

export const FURNACE_CELLS = Object.freeze({
  [FURNACE_CELL]: freeze({
    rig: FURNACE_RIG,
    kind: "capture",
    waitPipelines: true,
    crossRenderer: true,
    variants: freeze({
      sdr: freeze({}),
      hdr: freeze({ highDynamicRange: true }),
      locator: freeze({ backgroundColor: "rgb(0,0,0)" }),
    }),
    furnace: FURNACE_BAND,
  }),
});
