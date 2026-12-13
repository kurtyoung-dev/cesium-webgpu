// derive-agx-tone-mapper.mjs
//
// @purpose Derives every number of the engine's AgX-family tone mapper (Tonemapper.AGX) from public colorimetry and stated look parameters, holds the reference operator in JavaScript, re-runs the deterministic gamut search, and prints the constant blocks the four shader copies hold.
// @status ACTIVE
//
// WHERE THE NUMBERS COME FROM. The operator follows the approach of Troy
// Sobotka's AgX (an inset matrix, a log2 exposure encoding, a sigmoid, an
// outset matrix). No matrix, coefficient, range or curve parameter is taken
// from any AgX implementation. Every value this file is GIVEN is one of two
// kinds; every other number is derived from them by the code below.
//   (a) A standard of colour science, named beside it:
//       - the Rec. 709 primaries and the D65 white point (ITU-R BT.709-6);
//       - the CIE 1976 u'v' chromaticity transform (CIE 15:2004);
//       - the engine's display encode, which every tone-mapping arm's result
//         passes through: display-linear y is shown as the 8-bit code
//         255 * y^(1 / gamma), with gamma Scene.gamma's default 2.2
//         (Scene.js; czm_inverseGamma, Tonemapping.wgsl's inverseGamma);
//       - 18 % middle grey (the photographic grey card's reflectance);
//       - Bjorn Ottosson's Oklab matrices M1 and M2 (Oklab, 2020; their
//         inverses are derived here).
//   (b) A setting of ours: a target of a curve criterion below; a setting of a
//       search (its bounds, starts, steps, rounds, rounding, the amplification
//       limit, the objective's samples, exposures, schedule and scales); or a
//       setting of the look (hue keeping, saturation, roll-off and its start,
//       the chroma floor), which the shipped look holds at "no change".
//
// THE CURVE CRITERIA. The curve shapes the signal the engine shows: the 8-bit
// code divided by 255 after the engine's display encode at its default gamma.
// The signal is decoded to display-linear with the power gamma, so the next
// stage's encode shows exactly the curve's signal and every code named below
// is a code the engine shows. Its numbers follow from four criteria, solved by
// `searchCurve()` (closed form and bisection, no random numbers) and stored in
// CURVE:
//   1. Middle grey shows as middle grey, and at middle grey a scene stop is a
//      display stop (unit contrast): the pivot and the slope.
//   2. The bottom of the encoding is the scene value that the engine shows as
//      code 1, its first step above black, when nothing tone-maps it:
//      stopsBelow. Chosen because code 1 is the one fact of the display that
//      fixes a range end.
//   3. The stop next to each end of the range spans one 8-bit code: the toe
//      power from the bottom end. Chosen because it is the sharpest knee for
//      which every stop the encoding keeps is still a visible step.
//   4. A perfect diffuse white (scene 1.0) shows as code 205, and the shoulder
//      meets criterion 3 at the top end: stopsAbove and the shoulder power.
//      Chosen because diffuse white's code is what a viewer judges a shoulder
//      by, and it leaves the highlights above it fifty codes.
// A page that sets another Scene.gamma gets the same display-linear result,
// encoded with its own gamma, as every other arm does; the criteria are exact
// at the default. Following another gamma would need the curve derived for it
// at run time (uniforms fed by an engine port of `curve()`).
// The gamut parameters in GAMUT are the result of `searchGamut()`, a
// coordinate descent from fixed starts with halving steps and no random
// numbers, which minimises a stated objective: hue kept along the path to
// white, saturation following a stated schedule against exposure (falling to
// zero at the top of the range), and no channel leaving the display range,
// under an outset amplification limit.
//
// THE OPERATOR (`operator()`, and the same steps in each shader copy).
// Scene-linear Rec. 709 in, display-linear [0, 1] out; the caller applies the
// display encoding.
//   0. the scene colour is clamped to [0, SCENE_MAX]: every channel at or above
//      SCENE_MAX already puts all three inset channels at the top of the
//      encoding, so no finite result changes and an infinite channel gives a
//      finite one (white when all three are infinite);
//   1. inset: each channel is mixed toward the others (rows sum to one, so a
//      grey stays grey);
//   2. log encoding: u = clamp(log2(x) * LOG_SCALE + LOG_OFFSET, 0, 1) over
//      [middle grey - stopsBelow, middle grey + stopsAbove];
//   3. the curve: a piecewise algebraic sigmoid t / (1 + (|t| / L)^p)^(1 / p)
//      through the pivot, toe below and shoulder above, giving the signal the
//      engine shows, then the power DISPLAY_GAMMA back to display-linear;
//   4. outset: a matrix that restores part of the purity the inset removed;
//   5. in Oklab, the result keeps its lightness and chroma and takes the scene
//      colour's hue; a colour with a negative channel is moved toward its own
//      luminance until the channel is zero, then the result is clamped.
//
// USAGE
//   node Tools/derive-agx-tone-mapper.mjs            every constant, the look's objective numbers
//   node Tools/derive-agx-tone-mapper.mjs --search   re-run the gamut search and compare with GAMUT
//   node Tools/derive-agx-tone-mapper.mjs --wgsl     the WGSL constant block (prefix AGX_)
//   node Tools/derive-agx-tone-mapper.mjs --wgsl-chunk   the same with prefix CSM_AGX_
//   node Tools/derive-agx-tone-mapper.mjs --glsl     the GLSL constant block
//   node Tools/derive-agx-tone-mapper.mjs --json     the constants as JSON
// Exit codes: 0 done; 1 `--search` did not reproduce GAMUT; 2 bad arguments.
import { fileURLToPath, pathToFileURL } from "node:url";

// ---- (a) public colorimetry -------------------------------------------------

/** D65 white point, CIE 1931 xy (ITU-R BT.709). */
export const D65 = Object.freeze([0.3127, 0.329]);

/** Rec. 709 primaries R, G, B, CIE 1931 xy (ITU-R BT.709). */
export const REC709 = Object.freeze([
  [0.64, 0.33],
  [0.3, 0.6],
  [0.15, 0.06],
]);

/** Oklab: linear sRGB to LMS (Ottosson, 2020). */
export const OKLAB_M1 = Object.freeze([
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
]);

/** Oklab: cube-rooted LMS to Lab (Ottosson, 2020). */
export const OKLAB_M2 = Object.freeze([
  [0.2104542553, 0.793617785, -0.0040720468],
  [1.9779984951, -2.428592205, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.808675766],
]);

/**
 * The engine's display gamma: Scene.gamma's default. The next stage shows
 * display-linear y as the code 255 * y^(1 / gamma).
 */
export const DISPLAY_GAMMA = 2.2;

/** The largest 8-bit code. */
export const CODE_MAX = 255;

/** Middle grey: the photographic grey card's reflectance. */
export const MID_GREY = 0.18;

/** The signal the engine shows (code / 255) to display-linear. */
export const signalToLinear = (v) => Math.pow(v, DISPLAY_GAMMA);

/** Display-linear to the signal the engine shows (code / 255). */
export const linearToSignal = (y) => Math.pow(y, 1 / DISPLAY_GAMMA);

/** The code the engine shows for display-linear y, unrounded. */
export const engineCode = (y) => CODE_MAX * linearToSignal(y);

// ---- small linear algebra ----------------------------------------------------

const mulV = (m, v) => m.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const mul3 = (a, b) =>
  a.map((r) =>
    [0, 1, 2].map((j) => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j]),
  );

/**
 * Inverse of a 3x3 matrix given as rows.
 *
 * @param {number[][]} m The matrix.
 * @returns {number[][]} Its inverse.
 */
export function inv3(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

/** Oklab inverse matrices, derived from the published forward ones. */
export const OKLAB_M2_INV = Object.freeze(inv3(OKLAB_M2));
export const OKLAB_M1_INV = Object.freeze(inv3(OKLAB_M1));

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smoothstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/**
 * Linear Rec. 709 to Oklab, with the cube root taken of non-negative LMS as
 * the shaders take it.
 *
 * @param {number[]} rgb Linear Rec. 709.
 * @returns {number[]} L, a, b.
 */
export const toOklab = (rgb) =>
  mulV(
    OKLAB_M2,
    mulV(OKLAB_M1, rgb).map((v) => Math.cbrt(Math.max(v, 0))),
  );

/**
 * Oklab to linear Rec. 709.
 *
 * @param {number[]} lab L, a, b.
 * @returns {number[]} Linear Rec. 709 (may leave [0, 1]).
 */
export const fromOklab = (lab) =>
  mulV(
    OKLAB_M1_INV,
    mulV(OKLAB_M2_INV, lab).map((v) => v * v * v),
  );

// ---- (c) the matrices, derived ------------------------------------------------

const xyToUv = ([x, y]) => {
  const d = -2 * x + 12 * y + 3;
  return [(4 * x) / d, (9 * y) / d];
};
const uvToXy = ([u, v]) => {
  const d = 6 * u - 16 * v + 12;
  return [(9 * u) / d, (4 * v) / d];
};

/**
 * RGB to XYZ for a set of primaries and a white point: the columns are the
 * primaries' XYZ, scaled so that RGB (1, 1, 1) is the white point at Y = 1.
 *
 * @param {number[][]} prims Primaries, xy.
 * @param {number[]} white White point, xy.
 * @returns {number[][]} The matrix, rows.
 */
export function rgbToXyz(prims, white) {
  const xyz = ([x, y]) => [x / y, 1, (1 - x - y) / y];
  const P = prims.map(xyz);
  const M = [0, 1, 2].map((row) => P.map((p) => p[row]));
  const S = mulV(inv3(M), xyz(white));
  return M.map((r) => r.map((v, i) => v * S[i]));
}

/** Luminance weights: the Y row of Rec. 709 to XYZ. */
export const LUMA = Object.freeze(rgbToXyz(REC709, D65)[1]);

// Each Rec. 709 primary moved in u'v': scaled toward the white point by k
// (1 = unmoved) and turned about it by rot degrees.
function movedPrimaries(k, rotDeg) {
  const w = xyToUv(D65);
  return REC709.map((p, i) => {
    const q = xyToUv(p);
    const dx = q[0] - w[0];
    const dy = q[1] - w[1];
    const a = (rotDeg[i] * Math.PI) / 180;
    return uvToXy([
      w[0] + k[i] * (Math.cos(a) * dx - Math.sin(a) * dy),
      w[1] + k[i] * (Math.sin(a) * dx + Math.cos(a) * dy),
    ]);
  });
}

/**
 * The inset reads an RGB triple as if its primaries were the moved ones and
 * expresses it in Rec. 709: a desaturating matrix whose rows sum to one. The
 * outset undoes a weaker, unturned inset (k_out = 1 - restore * (1 - k)), so
 * part of the purity comes back and the turn stays.
 *
 * @param {{k: number[], rot: number[], restore: number[]}} g Gamut parameters.
 * @returns {{inset: number[][], outset: number[][]}} Rows.
 */
export function matrices(g) {
  const toRec709 = inv3(rgbToXyz(REC709, D65));
  const inset = mul3(toRec709, rgbToXyz(movedPrimaries(g.k, g.rot), D65));
  const kOut = g.k.map((k, i) => 1 - g.restore[i] * (1 - k));
  const outset = inv3(
    mul3(toRec709, rgbToXyz(movedPrimaries(kOut, [0, 0, 0]), D65)),
  );
  return { inset, outset };
}

/** Largest row sum of absolute values: how much a matrix can amplify an error. */
export const amplification = (m) =>
  Math.max(...m.map((r) => Math.abs(r[0]) + Math.abs(r[1]) + Math.abs(r[2])));

/** The outset may not amplify a channel error by more than this. */
export const AMPLIFICATION_LIMIT = 1.5;

// ---- (c) the curve, derived -----------------------------------------------------

/**
 * The curve's numbers for a look. u is log2 exposure normalised over
 * [middle grey - stopsBelow, middle grey + stopsAbove]; the curve gives the
 * signal the engine shows and passes through (0, 0), the pivot (pivotIn, pivotOut) and
 * (1, 1). Each side is the algebraic sigmoid t / (1 + (|t| / L)^p)^(1 / p),
 * whose scale L follows from "reach the end exactly". pivotOut is middle
 * grey's signal; the slope makes `contrast` the photographic contrast at middle
 * grey after the decode (1 = a scene stop is a display stop there).
 *
 * @param {object} look A look (see LOOKS).
 * @returns {object} The curve's numbers.
 */
export function curve(look) {
  const range = look.stopsBelow + look.stopsAbove;
  const pivotIn = look.stopsBelow / range;
  const pivotOut = linearToSignal(MID_GREY);
  const slope = (look.contrast * pivotOut * Math.LN2 * range) / DISPLAY_GAMMA;
  const scale = (a, h, p) => a / Math.pow(Math.pow(a / h, p) - 1, 1 / p);
  return {
    logFloor: MID_GREY * Math.pow(2, -look.stopsBelow),
    logScale: 1 / range,
    logOffset: (look.stopsBelow - Math.log2(MID_GREY)) / range,
    pivotIn,
    pivotOut,
    slope,
    toeScale: scale(slope * pivotIn, pivotOut, look.toe),
    shoulderScale: scale(slope * (1 - pivotIn), 1 - pivotOut, look.shoulder),
  };
}

// ---- (b) the settings, and what the searches found ---------------------------------

/** Criterion 1: the photographic contrast at middle grey. */
export const CONTRAST = 1.0;

/** Criterion 2: the code an untone-mapped display shows at the bottom end. */
export const BOTTOM_CODE = 1;

/** Criterion 3: the 8-bit codes the stop next to each end spans. */
export const END_STOP_CODES = 1;

/** Criterion 4: the code a perfect diffuse white (scene 1.0) shows as. */
export const DIFFUSE_WHITE_CODE = 205;

/**
 * The curve's range and powers: the result of `searchCurve()` (run
 * `--search`; the spec requires the search to reproduce these exactly).
 */
export const CURVE = Object.freeze({
  stopsBelow: 15.1136,
  stopsAbove: 7.9102,
  toe: 1.3565,
  shoulder: 4.2964,
});

/**
 * The gamut parameters: the result of `searchGamut()` (run `--search`; the
 * spec requires the search to reproduce these exactly).
 */
export const GAMUT = Object.freeze({
  k: [0.6538, 0.8, 0.68],
  rot: [0.813, -0.75, -1.188],
  restore: [1, 1, 1],
});

const BASE = Object.freeze({
  ...CURVE,
  contrast: CONTRAST,
  hueKeep: 0.0,
  saturation: 1.0,
  rolloff: 0.0,
  rolloffStart: 0.85,
  // Below this Oklab chroma a hue direction is not normalised: above the f32
  // rounding of a grey's chroma (at most 2.7e-7 over greys in (0, 1]).
  chromaFloor: 1e-6,
});

/**
 * The looks. `core` is the bare operator the gamut search optimises (no hue
 * keeping); `neutral` is the look the shaders hold.
 */
export const LOOKS = Object.freeze({
  core: BASE,
  neutral: Object.freeze({ ...BASE, hueKeep: 1.0 }),
});

/** The look the shaders hold. */
export const SHIPPED_LOOK = "neutral";

// ---- the operator ---------------------------------------------------------------

/**
 * A colour with a negative channel is moved toward its own luminance grey
 * until that channel is zero: the hue's direction is kept where a plain clamp
 * would turn it.
 *
 * @param {number[]} c Linear Rec. 709.
 * @returns {number[]} The fitted colour.
 */
export function fitGamut(c) {
  const lowest = Math.min(c[0], c[1], c[2]);
  if (lowest >= 0) return c;
  const y = LUMA[0] * c[0] + LUMA[1] * c[1] + LUMA[2] * c[2];
  if (y <= 0) return [0, 0, 0];
  const t = y / (y - lowest);
  return c.map((v) => y + (v - y) * t);
}

// The curve's signal (the code the engine shows, over 255) for an encoded u.
const curveSignal = (u, c, look) => {
  const t = c.slope * (u - c.pivotIn);
  const below = t < 0;
  const scale = below ? c.toeScale : c.shoulderScale;
  const power = below ? look.toe : look.shoulder;
  return (
    c.pivotOut +
    t / Math.pow(1 + Math.pow(Math.abs(t) / scale, power), 1 / power)
  );
};

const curveChannel = (u, c, look) =>
  signalToLinear(Math.max(curveSignal(u, c, look), 0));

/**
 * The 8-bit code a display shows for a grey `stops` over middle grey, before
 * the inset and outset (which leave a grey grey).
 *
 * @param {object} look A look.
 * @param {number} stops Stops over middle grey.
 * @returns {number} The code, unrounded.
 */
export function greyCode(look, stops) {
  const u = clamp01(
    (stops + look.stopsBelow) / (look.stopsBelow + look.stopsAbove),
  );
  return CODE_MAX * Math.max(curveSignal(u, curve(look), look), 0);
}

/**
 * The scene value from which every inset channel is at the top of the
 * encoding: the top of the range over the inset's smallest entry. Clamping a
 * channel to it changes no finite result. An inset with an entry that is not
 * positive has no such value (Infinity: the gamut search meets some; the
 * shipped inset has none, and `shaderConstants()` refuses one).
 *
 * @param {{k: number[], rot: number[], restore: number[]}} g Gamut parameters.
 * @param {object} look A look.
 * @returns {number} The value.
 */
export function sceneMax(g, look) {
  const smallest = Math.min(...matrices(g).inset.flat());
  return smallest > 0
    ? (MID_GREY * Math.pow(2, look.stopsAbove)) / smallest
    : Infinity;
}

/**
 * The reference operator, step for step as the shaders run it.
 *
 * @param {{k: number[], rot: number[], restore: number[]}} g Gamut parameters.
 * @param {object} look A look.
 * @returns {Function} rgb => display-linear rgb in [0, 1]; `.raw(rgb)` is the
 *   outset's result before the gamut fit (the objective's out-of-range term).
 */
export function operator(g, look) {
  const { inset, outset } = matrices(g);
  const c = curve(look);
  const top = sceneMax(g, look);
  const bounded = (rgb) => rgb.map((v) => Math.min(Math.max(v, 0), top));
  const outsetOf = (scene) => {
    const encoded = mulV(inset, scene).map((v) =>
      clamp01(Math.log2(Math.max(v, c.logFloor)) * c.logScale + c.logOffset),
    );
    return mulV(
      outset,
      encoded.map((u) => curveChannel(u, c, look)),
    );
  };
  const final = (rgbIn) => {
    const scene = bounded(rgbIn);
    if (scene[0] + scene[1] + scene[2] <= 0) return [0, 0, 0];
    const [L, a, b] = toOklab(fitGamut(outsetOf(scene)));
    const [, sa, sb] = toOklab(scene);
    const chroma = Math.hypot(a, b);
    const sceneChroma = Math.hypot(sa, sb);
    const own = [a, b].map((v) => v / Math.max(chroma, look.chromaFloor));
    const kept = [sa, sb].map(
      (v) => v / Math.max(sceneChroma, look.chromaFloor),
    );
    // The hue direction: the result's own, turned toward the scene colour's by
    // hueKeep (the shaders blend unconditionally; at hueKeep 0 that is `own`).
    let dir = own;
    if (look.hueKeep > 0) {
      dir = [0, 1].map(
        (i) => own[i] * (1 - look.hueKeep) + kept[i] * look.hueKeep,
      );
    }
    const rolloff = 1 - look.rolloff * smoothstep(look.rolloffStart, 1, L);
    const s =
      (chroma * look.saturation * rolloff) /
      Math.max(Math.hypot(dir[0], dir[1]), look.chromaFloor);
    return fitGamut(fromOklab([L, dir[0] * s, dir[1] * s])).map(clamp01);
  };
  final.raw = (rgbIn) => outsetOf(bounded(rgbIn));
  return final;
}

// ---- the objective --------------------------------------------------------------
// Samples: twelve hues at three saturations, each at exposures from -4 to +7
// stops (the brightest channel against middle grey). Terms, for the
// display-linear result in Oklab:
//   hue   chroma-weighted RMS difference between the result's hue and the scene
//         colour's hue, in degrees;
//   sat   RMS of (result saturation / scene saturation) - schedule(exposure);
//         saturation = chroma / lightness; the schedule holds 1 up to +1 stop
//         and falls smoothly to 0 at the top of the range;
//   clip  mean distance by which an outset channel left [0, 1], up to +3 stops.

const hueToRgb = (h) => {
  const k = (n) => (n + h * 6) % 6;
  const f = (n) => 1 - Math.max(0, Math.min(k(n), 4 - k(n), 1));
  return [f(5), f(3), f(1)];
};

/** The objective's sample colours (scene-linear, brightest channel 1). */
export const SAMPLES = Object.freeze(
  Array.from({ length: 12 }, (unused, i) =>
    [1, 0.6, 0.3].map((s) => hueToRgb(i / 12).map((v) => v * s + (1 - s))),
  ).flat(),
);

/** The objective's exposures, stops over middle grey. */
export const EXPOSURES = Object.freeze(
  Array.from({ length: 23 }, (unused, i) => -4 + 0.5 * i),
);

/** The saturation schedule against exposure. */
export const schedule = (e, top) => 1 - smoothstep(1, top, e);

/**
 * The objective's terms for an operator.
 *
 * @param {Function} op rgb => rgb, optionally with `.raw`.
 * @param {number} [top] The schedule's top, stops: the top of the range.
 * @returns {{hue: number, sat: number, clip: number, cost: number}} Terms.
 */
export function evaluate(op, top = CURVE.stopsAbove) {
  let hueNum = 0;
  let hueDen = 0;
  let sat = 0;
  let satN = 0;
  let clip = 0;
  let clipN = 0;
  for (const base of SAMPLES) {
    const [Li, ai, bi] = toOklab(base);
    const sIn = Math.hypot(ai, bi) / Li;
    const hIn = Math.atan2(bi, ai);
    for (const e of EXPOSURES) {
      const x = base.map((v) => v * 0.18 * Math.pow(2, e));
      const [L, a, b] = toOklab(op(x));
      const C = Math.hypot(a, b);
      if (C > 1e-5) {
        let dh = Math.atan2(b, a) - hIn;
        dh = Math.atan2(Math.sin(dh), Math.cos(dh));
        hueNum += C * dh * dh;
        hueDen += C;
      }
      if (L > 0.02) {
        const d = C / L / sIn - schedule(e, top);
        sat += d * d;
        satN += 1;
      }
      if (e <= 3 && op.raw) {
        for (const v of op.raw(x)) {
          clip += Math.max(0, v - 1) + Math.max(0, -v);
          clipN += 1;
        }
      }
    }
  }
  const hue = (Math.sqrt(hueNum / Math.max(hueDen, 1e-9)) * 180) / Math.PI;
  const satRms = Math.sqrt(sat / Math.max(satN, 1));
  const clipMean = clipN ? clip / clipN : NaN;
  return {
    hue,
    sat: satRms,
    clip: clipMean,
    cost:
      (hue / 5) ** 2 +
      (satRms / 0.1) ** 2 +
      (clipN ? (clipMean / 0.005) ** 2 : 0),
  };
}

/**
 * Mean saturation kept (result chroma / lightness over the scene colour's) over
 * the samples at one exposure.
 *
 * @param {Function} op The operator.
 * @param {number} stops Stops over middle grey.
 * @returns {number} The mean ratio.
 */
export function saturationKept(op, stops) {
  let sum = 0;
  for (const base of SAMPLES) {
    const [Li, ai, bi] = toOklab(base);
    const [L, a, b] = toOklab(op(base.map((v) => v * 0.18 * 2 ** stops)));
    sum += L > 1e-4 ? Math.hypot(a, b) / L / (Math.hypot(ai, bi) / Li) : 0;
  }
  return sum / SAMPLES.length;
}

// ---- the searches ----------------------------------------------------------------

// A root of f between lo and hi, where f changes sign: 100 halvings.
function bisect(f, lo, hi) {
  let fLo = f(lo);
  if (Math.sign(fLo) === Math.sign(f(hi))) {
    throw new Error(`no root between ${lo} and ${hi}`);
  }
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    const fMid = f(mid);
    if (Math.sign(fMid) === Math.sign(fLo)) {
      lo = mid;
      fLo = fMid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}

/**
 * The curve search: the four criteria of the header, solved in turn (the
 * bottom end in closed form, the rest by bisection; each side of the curve
 * depends only on its own end and power). Every result is rounded to four
 * decimals.
 *
 * @returns {{stopsBelow: number, stopsAbove: number, toe: number, shoulder: number}} The curve's range and powers.
 */
export function searchCurve() {
  const round = (v) => Number(v.toFixed(4));
  const look = (stopsBelow, stopsAbove, toe, shoulder) => ({
    stopsBelow,
    stopsAbove,
    toe,
    shoulder,
    contrast: CONTRAST,
  });
  const powers = [1.01, 12];
  // 2. The engine shows code 1 for the linear value signalToLinear(1 / 255).
  const stopsBelow = round(
    Math.log2(MID_GREY / signalToLinear(BOTTOM_CODE / CODE_MAX)),
  );
  // 3 at the top end gives the shoulder power for a top; 4 gives the top.
  const shoulderFor = (top) =>
    bisect(
      (p) =>
        CODE_MAX -
        greyCode(look(stopsBelow, top, 2, p), top - 1) -
        END_STOP_CODES,
      ...powers,
    );
  const stopsAbove = round(
    bisect(
      (top) =>
        greyCode(
          look(stopsBelow, top, 2, shoulderFor(top)),
          Math.log2(1 / MID_GREY),
        ) - DIFFUSE_WHITE_CODE,
      6,
      12,
    ),
  );
  const shoulder = round(shoulderFor(stopsAbove));
  // 3 at the bottom end: the stop above the bottom spans END_STOP_CODES.
  const toe = round(
    bisect(
      (p) =>
        greyCode(look(stopsBelow, stopsAbove, p, shoulder), 1 - stopsBelow) -
        END_STOP_CODES,
      ...powers,
    ),
  );
  return { stopsBelow, stopsAbove, toe, shoulder };
}

/**
 * The gamut search: coordinate descent with halving steps from three fixed
 * starts, no random numbers, on the `core` look. The outset's amplification
 * above AMPLIFICATION_LIMIT is penalised; the result is rounded (k and restore
 * to 4 decimals, rot to 3).
 *
 * @param {Function} [log] Progress sink.
 * @returns {{k: number[], rot: number[], restore: number[]}} The parameters.
 */
export function searchGamut(log = () => {}) {
  const look = LOOKS.core;
  const bounds = { k: [0.45, 0.98], rot: [-12, 12], restore: [0, 1] };
  const cost = (g) => {
    const over = Math.max(
      0,
      amplification(matrices(g).outset) - AMPLIFICATION_LIMIT,
    );
    return evaluate(operator(g, look)).cost + (over / 0.02) ** 2;
  };
  let best = null;
  for (const start of [
    { k: [0.8, 0.8, 0.8], rot: [0, 0, 0], restore: [0.5, 0.5, 0.5] },
    { k: [0.65, 0.65, 0.65], rot: [0, 0, 0], restore: [0.8, 0.8, 0.8] },
    { k: [0.9, 0.9, 0.9], rot: [0, 0, 0], restore: [0.2, 0.2, 0.2] },
  ]) {
    const g = JSON.parse(JSON.stringify(start));
    let c = cost(g);
    const step = { k: 0.08, rot: 4, restore: 0.2 };
    for (let round = 0; round < 7; round++) {
      let improved = true;
      while (improved) {
        improved = false;
        for (const key of ["k", "rot", "restore"]) {
          for (let i = 0; i < 3; i++) {
            for (const dir of [1, -1]) {
              const v = Math.min(
                bounds[key][1],
                Math.max(bounds[key][0], g[key][i] + dir * step[key]),
              );
              if (v === g[key][i]) continue;
              const old = g[key][i];
              g[key][i] = v;
              const c2 = cost(g);
              if (c2 < c - 1e-9) {
                c = c2;
                improved = true;
              } else {
                g[key][i] = old;
              }
            }
          }
        }
      }
      for (const key of Object.keys(step)) step[key] /= 2;
    }
    log(`start k=${start.k[0]}: cost ${c.toFixed(4)}`);
    if (!best || c < best.c) best = { g, c };
  }
  const round = (v, d) => Number(v.toFixed(d));
  return {
    k: best.g.k.map((v) => round(v, 4)),
    rot: best.g.rot.map((v) => round(v, 3)),
    restore: best.g.restore.map((v) => round(v, 4)),
  };
}

// ---- the constants the shaders hold -------------------------------------------------

/**
 * Every constant a shader copy holds, in the order the copies declare them.
 * `kind` is "derived" (computed here from the standards and the settings),
 * "searched" (found by `searchCurve()` and stored in CURVE), "standard" (the
 * engine's display gamma and Ottosson's Oklab matrices; their inverses are
 * derived) or "setting" (a look setting).
 *
 * @param {{k: number[], rot: number[], restore: number[]}} [g] Gamut parameters.
 * @param {object} [look] The look.
 * @returns {Array<{name: string, kind: string, value: number|number[]}>} Constants.
 */
export function shaderConstants(g = GAMUT, look = LOOKS[SHIPPED_LOOK]) {
  const { inset, outset } = matrices(g);
  const c = curve(look);
  const top = sceneMax(g, look);
  if (!Number.isFinite(top)) {
    throw new Error("the inset has an entry that is not positive");
  }
  const rows = (name, kind, m) =>
    m.map((r, i) => ({ name: `${name}_${i}`, kind, value: [...r] }));
  return [
    ...rows("INSET", "derived", inset),
    ...rows("OUTSET", "derived", outset),
    { name: "LUMA", kind: "derived", value: [...LUMA] },
    { name: "SCENE_MAX", kind: "derived", value: top },
    { name: "LOG_FLOOR", kind: "derived", value: c.logFloor },
    { name: "LOG_SCALE", kind: "derived", value: c.logScale },
    { name: "LOG_OFFSET", kind: "derived", value: c.logOffset },
    { name: "PIVOT_IN", kind: "derived", value: c.pivotIn },
    { name: "PIVOT_OUT", kind: "derived", value: c.pivotOut },
    { name: "SLOPE", kind: "derived", value: c.slope },
    { name: "TOE_SCALE", kind: "derived", value: c.toeScale },
    { name: "TOE_POWER", kind: "searched", value: look.toe },
    { name: "SHOULDER_SCALE", kind: "derived", value: c.shoulderScale },
    { name: "SHOULDER_POWER", kind: "searched", value: look.shoulder },
    { name: "DISPLAY_GAMMA", kind: "standard", value: DISPLAY_GAMMA },
    { name: "HUE_KEEP", kind: "setting", value: look.hueKeep },
    { name: "SATURATION", kind: "setting", value: look.saturation },
    { name: "ROLLOFF", kind: "setting", value: look.rolloff },
    { name: "ROLLOFF_START", kind: "setting", value: look.rolloffStart },
    { name: "CHROMA_FLOOR", kind: "setting", value: look.chromaFloor },
    ...rows("OKLAB_M1", "standard", OKLAB_M1),
    ...rows("OKLAB_M2", "standard", OKLAB_M2),
    ...rows("OKLAB_M2_INV", "derived", OKLAB_M2_INV),
    ...rows("OKLAB_M1_INV", "derived", OKLAB_M1_INV),
  ];
}

/**
 * A number as a shader literal: nine significant digits (enough for f32),
 * always with a decimal point so GLSL reads it as a float.
 *
 * @param {number} v The number.
 * @returns {string} The literal.
 */
export function formatLiteral(v) {
  let s = String(Number(v.toPrecision(9)));
  if (s === "-0") s = "0";
  if (/e/.test(s)) {
    const [mant, exp] = s.split("e");
    return `${mant.includes(".") ? mant : `${mant}.0`}e${exp}`;
  }
  return s.includes(".") ? s : `${s}.0`;
}

/**
 * The constant block a shader copy holds.
 *
 * @param {"wgsl"|"glsl"} language The language.
 * @param {string} prefix Name prefix (AGX_ or CSM_AGX_).
 * @returns {string} The block, one declaration per line.
 */
export function constantBlock(language, prefix = "AGX_") {
  return shaderConstants()
    .map(({ name, value }) => {
      const vector = Array.isArray(value);
      const text = vector
        ? `${language === "wgsl" ? "vec3<f32>" : "vec3"}(${value.map(formatLiteral).join(", ")})`
        : formatLiteral(value);
      return language === "wgsl"
        ? `const ${prefix}${name}: ${vector ? "vec3<f32>" : "f32"} = ${text};`
        : `const ${vector ? "vec3" : "float"} ${prefix}${name} = ${text};`;
    })
    .join("\n");
}

// ---- CLI ---------------------------------------------------------------------------

function sameGamut(a, b) {
  return ["k", "rot", "restore"].every((key) =>
    a[key].every((v, i) => v === b[key][i]),
  );
}

function main(args) {
  const known = ["--search", "--wgsl", "--wgsl-chunk", "--glsl", "--json"];
  const unknown = args.filter((a) => !known.includes(a));
  if (unknown.length > 0) {
    console.error(`unknown argument(s): ${unknown.join(" ")}`);
    return 2;
  }
  if (args.includes("--wgsl")) {
    console.log(constantBlock("wgsl", "AGX_"));
    return 0;
  }
  if (args.includes("--wgsl-chunk")) {
    console.log(constantBlock("wgsl", "CSM_AGX_"));
    return 0;
  }
  if (args.includes("--glsl")) {
    console.log(constantBlock("glsl", "AGX_"));
    return 0;
  }
  if (args.includes("--json")) {
    console.log(JSON.stringify({ gamut: GAMUT, constants: shaderConstants() }));
    return 0;
  }
  if (args.includes("--search")) {
    const t0 = Date.now();
    const curveFound = searchCurve();
    console.log(`curve found:  ${JSON.stringify(curveFound)}`);
    console.log(`curve stored: ${JSON.stringify(CURVE)}`);
    const curveSame = ["stopsBelow", "stopsAbove", "toe", "shoulder"].every(
      (key) => curveFound[key] === CURVE[key],
    );
    console.log(curveSame ? "the search reproduces CURVE" : "CURVE DIFFERS");
    const found = searchGamut((s) => console.log(s));
    console.log(`search took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    console.log(`found:  ${JSON.stringify(found)}`);
    console.log(`stored: ${JSON.stringify(GAMUT)}`);
    const same = sameGamut(found, GAMUT);
    console.log(same ? "the search reproduces GAMUT" : "GAMUT DIFFERS");
    return same && curveSame ? 0 : 1;
  }
  const { outset } = matrices(GAMUT);
  const shipped = LOOKS[SHIPPED_LOOK];
  console.log(`curve: ${JSON.stringify(CURVE)}`);
  console.log(
    `criteria: middle grey shows as code ${greyCode(shipped, 0).toFixed(3)}; diffuse white as code ${greyCode(shipped, Math.log2(1 / MID_GREY)).toFixed(3)} (target ${DIFFUSE_WHITE_CODE}); the stop above the bottom spans ${greyCode(shipped, 1 - shipped.stopsBelow).toFixed(3)} codes, the stop below the top ${(CODE_MAX - greyCode(shipped, shipped.stopsAbove - 1)).toFixed(3)} (target ${END_STOP_CODES})`,
  );
  console.log(`gamut parameters: ${JSON.stringify(GAMUT)}`);
  console.log(
    `outset amplification ${amplification(outset).toFixed(6)} (limit ${AMPLIFICATION_LIMIT})`,
  );
  for (const { name, kind, value } of shaderConstants()) {
    const text = Array.isArray(value)
      ? value.map(formatLiteral).join(", ")
      : formatLiteral(value);
    console.log(`${kind.padEnd(8)} ${name.padEnd(16)} ${text}`);
  }
  for (const [name, look] of Object.entries(LOOKS)) {
    const op = operator(GAMUT, look);
    const e = evaluate(op);
    console.log(
      `look ${name.padEnd(8)} hue ${e.hue.toFixed(2)} deg, sat ${e.sat.toFixed(3)}, clip ${e.clip.toFixed(4)}, cost ${e.cost.toFixed(3)}, saturation kept at middle grey ${saturationKept(op, 0).toFixed(2)}`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main(process.argv.slice(2));
}

export const GENERATOR_PATH = fileURLToPath(import.meta.url);
