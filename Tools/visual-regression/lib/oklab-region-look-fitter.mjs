// oklab-region-look-fitter.mjs — Perceptual Oklab regional statistics & bounded look-fit evaluator.
// @purpose Converts sRGB RGBA pixels into Bjorn Ottosson Oklab (L, a, b), computes per-region sky/water/terrain/cloud look statistics, and fits bounded perceptual look offsets for WebGPU/WebGL2 visual parity.
// @status ACTIVE

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Converts normalized sRGB `[0..1]` into perceptual Oklab `{ L, a, b }`.
 */
export function srgbToOklab(r, g, b) {
  const lr = srgbToLinear(Math.max(0, Math.min(1, r)));
  const lg = srgbToLinear(Math.max(0, Math.min(1, g)));
  const lb = srgbToLinear(Math.max(0, Math.min(1, b)));

  const l = Math.cbrt(
    0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb,
  );
  const m = Math.cbrt(
    0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb,
  );
  const s = Math.cbrt(
    0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb,
  );

  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

/**
 * Converts Oklab `(L, a, b)` back to unclamped linear RGB `[r, g, b]`.
 */
export function oklabToLinearSrgb(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  return {
    r: +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  };
}

/**
 * Computes mean Oklab `(L, a, b)` and chroma statistics over an RGBA rectangle.
 */
export function computeRegionOklabStats(rgba, width, height, rect = null) {
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect?.x ?? 0)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect?.y ?? 0)));
  const x1 = Math.max(
    x0 + 1,
    Math.min(width, x0 + Math.floor(rect?.width ?? width)),
  );
  const y1 = Math.max(
    y0 + 1,
    Math.min(height, y0 + Math.floor(rect?.height ?? height)),
  );

  let sumL = 0;
  let sumA = 0;
  let sumB = 0;
  let sumC = 0;
  let count = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const lab = srgbToOklab(
        rgba[idx] / 255,
        rgba[idx + 1] / 255,
        rgba[idx + 2] / 255,
      );
      sumL += lab.L;
      sumA += lab.a;
      sumB += lab.b;
      sumC += Math.hypot(lab.a, lab.b);
      count++;
    }
  }
  const denom = Math.max(1, count);
  return {
    sampleCount: count,
    meanL: sumL / denom,
    meanA: sumA / denom,
    meanB: sumB / denom,
    meanChroma: sumC / denom,
  };
}

/**
 * Fits bounded perceptual Oklab gain, lightness offset, and chroma scale from
 * `sourceStats` toward `targetStats`, preventing shadow/highlight clipping.
 */
export function fitRegionalOklabLook(sourceStats, targetStats, bounds = {}) {
  const minGain = bounds.minGain ?? 0.78;
  const maxGain = bounds.maxGain ?? 1.28;
  const maxLOffset = bounds.maxLOffset ?? 0.14;
  const minChroma = bounds.minChromaScale ?? 0.75;
  const maxChroma = bounds.maxChromaScale ?? 1.3;

  const rawGain = targetStats.meanL / Math.max(0.05, sourceStats.meanL);
  const lGain = Math.max(minGain, Math.min(maxGain, rawGain));
  const rawOffset = targetStats.meanL - sourceStats.meanL * lGain;
  const lOffset = Math.max(-maxLOffset, Math.min(maxLOffset, rawOffset));

  const rawChroma =
    targetStats.meanChroma / Math.max(0.015, sourceStats.meanChroma);
  const chromaScale = Math.max(minChroma, Math.min(maxChroma, rawChroma));

  return {
    lGain,
    lOffset,
    chromaScale,
    deltaAB: Math.hypot(
      targetStats.meanA - sourceStats.meanA,
      targetStats.meanB - sourceStats.meanB,
    ),
  };
}

/**
 * Evaluates Oklab perceptual parity between two equal-sized RGBA captures.
 */
export function evaluateOklabRegionParity(
  rgbaA,
  rgbaB,
  width,
  height,
  rect = null,
  maxDeltaE = 0.25,
) {
  const a = computeRegionOklabStats(rgbaA, width, height, rect);
  const b = computeRegionOklabStats(rgbaB, width, height, rect);
  const deltaE = Math.hypot(
    a.meanL - b.meanL,
    a.meanA - b.meanA,
    a.meanB - b.meanB,
  );
  return {
    deltaE,
    meanL_A: a.meanL,
    meanL_B: b.meanL,
    chromaA: a.meanChroma,
    chromaB: b.meanChroma,
    withinGate: deltaE <= maxDeltaE,
  };
}
