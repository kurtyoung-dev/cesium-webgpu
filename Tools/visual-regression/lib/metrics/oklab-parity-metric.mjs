// oklab-parity-metric.mjs — Perceptual Oklab RGBA parity metric (full, sky, surface).
//
// @purpose Pure Node RGBA metric using Oklab conversions from oklab-region-look-fitter.mjs to compute full-frame, sky (top 35%), and surface (bottom 50%) meanDeltaE, p95DeltaE, maxDeltaE, deltaL, and deltaChroma between two PNG/RGBA frames.
// @status ACTIVE

import { readPng } from "../../../lib/png-decode.mjs";
import {
  computeRegionOklabStats,
  srgbToOklab,
} from "../oklab-region-look-fitter.mjs";

const SKY_HEIGHT_FRACTION = 0.35;
const SURFACE_TOP_FRACTION = 0.5;

function round6(value) {
  return Number(value.toFixed(6));
}

function summarizeRegion(rgbaA, rgbaB, width, height, rect) {
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect.x)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect.y)));
  const x1 = Math.max(x0 + 1, Math.min(width, x0 + Math.floor(rect.width)));
  const y1 = Math.max(y0 + 1, Math.min(height, y0 + Math.floor(rect.height)));

  const pixelCount = (x1 - x0) * (y1 - y0);
  const deltas = new Float64Array(pixelCount);
  let sumDeltaE = 0;
  let maxDeltaE = 0;
  let cursor = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      const a = srgbToOklab(
        rgbaA[idx] / 255,
        rgbaA[idx + 1] / 255,
        rgbaA[idx + 2] / 255,
      );
      const b = srgbToOklab(
        rgbaB[idx] / 255,
        rgbaB[idx + 1] / 255,
        rgbaB[idx + 2] / 255,
      );
      const dE = Math.hypot(b.L - a.L, b.a - a.a, b.b - a.b);
      deltas[cursor++] = dE;
      sumDeltaE += dE;
      if (dE > maxDeltaE) {
        maxDeltaE = dE;
      }
    }
  }

  deltas.sort();
  const p95Idx = Math.min(
    pixelCount - 1,
    Math.floor(0.95 * Math.max(0, pixelCount - 1)),
  );
  const statsA = computeRegionOklabStats(rgbaA, width, height, rect);
  const statsB = computeRegionOklabStats(rgbaB, width, height, rect);

  return {
    pixelCount,
    meanDeltaE: round6(sumDeltaE / Math.max(1, pixelCount)),
    p95DeltaE: round6(deltas[p95Idx] ?? 0),
    maxDeltaE: round6(maxDeltaE),
    deltaL: round6(statsB.meanL - statsA.meanL),
    deltaChroma: round6(statsB.meanChroma - statsA.meanChroma),
  };
}

/**
 * Computes Oklab perceptual parity metrics between two same-sized RGBA frames.
 *
 * @param {Uint8Array|Uint8ClampedArray} rgbaA Reference RGBA buffer.
 * @param {Uint8Array|Uint8ClampedArray} rgbaB Candidate RGBA buffer.
 * @param {number} width Frame width in pixels.
 * @param {number} height Frame height in pixels.
 * @param {{skyFraction?: number, surfaceTopFraction?: number}} [options]
 * @returns {{width: number, height: number, full: object, sky: object, surface: object}}
 */
export function computeOklabParityMetric(
  rgbaA,
  rgbaB,
  width,
  height,
  options = {},
) {
  if (
    !Number.isInteger(width) ||
    width <= 0 ||
    !Number.isInteger(height) ||
    height <= 0
  ) {
    throw new RangeError(
      `Expected positive integer dimensions, got ${width}x${height}`,
    );
  }
  const expectedLength = width * height * 4;
  if (!rgbaA || rgbaA.length !== expectedLength) {
    throw new RangeError(
      `rgbaA byte length ${rgbaA?.length ?? 0} does not match ${width}x${height}x4 (${expectedLength})`,
    );
  }
  if (!rgbaB || rgbaB.length !== expectedLength) {
    throw new RangeError(
      `rgbaB byte length ${rgbaB?.length ?? 0} does not match ${width}x${height}x4 (${expectedLength})`,
    );
  }

  const skyHeight = Math.max(
    1,
    Math.round(height * (options.skyFraction ?? SKY_HEIGHT_FRACTION)),
  );
  const surfaceY = Math.max(
    0,
    Math.min(
      height - 1,
      Math.floor(height * (options.surfaceTopFraction ?? SURFACE_TOP_FRACTION)),
    ),
  );
  const surfaceHeight = Math.max(1, height - surfaceY);

  return {
    width,
    height,
    full: summarizeRegion(rgbaA, rgbaB, width, height, {
      x: 0,
      y: 0,
      width,
      height,
    }),
    sky: summarizeRegion(rgbaA, rgbaB, width, height, {
      x: 0,
      y: 0,
      width,
      height: skyHeight,
    }),
    surface: summarizeRegion(rgbaA, rgbaB, width, height, {
      x: 0,
      y: surfaceY,
      width,
      height: surfaceHeight,
    }),
  };
}

/**
 * Decodes two PNG files and computes Oklab perceptual parity metrics.
 *
 * @param {string} pngPathA
 * @param {string} pngPathB
 * @param {{skyFraction?: number, surfaceTopFraction?: number}} [options]
 */
export function computeOklabParityFromPngs(pngPathA, pngPathB, options = {}) {
  const a = readPng(pngPathA);
  const b = readPng(pngPathB);
  if (a.width !== b.width || a.height !== b.height) {
    throw new RangeError(
      `PNG dimension mismatch: ${pngPathA} is ${a.width}x${a.height}, ${pngPathB} is ${b.width}x${b.height}`,
    );
  }
  return computeOklabParityMetric(a.data, b.data, a.width, b.height, options);
}
