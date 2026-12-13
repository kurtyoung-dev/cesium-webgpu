// oklab-parity-metric.spec.mjs — Pure Node tests for Oklab perceptual parity metric.
//
// @purpose Verifies computeOklabParityMetric reports zero deltaE on identical RGBA buffers, isolates sky-region color shifts from surface-region metrics, and rejects mismatched dimensions.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";

import { computeOklabParityMetric } from "./oklab-parity-metric.mjs";

function makeSolidRgba(width, height, r, g, b, a = 255) {
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = a;
  }
  return out;
}

test("identical RGBA buffers yield zero deltaE across full, sky, and surface regions", () => {
  const a = makeSolidRgba(10, 20, 64, 128, 192);
  const b = makeSolidRgba(10, 20, 64, 128, 192);
  const res = computeOklabParityMetric(a, b, 10, 20);
  assert.equal(res.full.meanDeltaE, 0);
  assert.equal(res.full.p95DeltaE, 0);
  assert.equal(res.full.maxDeltaE, 0);
  assert.equal(res.sky.meanDeltaE, 0);
  assert.equal(res.surface.meanDeltaE, 0);
});

test("sky-only tint raises sky.meanDeltaE while keeping surface.meanDeltaE zero", () => {
  const width = 10;
  const height = 20;
  const a = makeSolidRgba(width, height, 40, 80, 120);
  const b = makeSolidRgba(width, height, 40, 80, 120);
  // Tint top 3 rows (strictly inside top 35% sky band).
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      b[idx] = 220;
      b[idx + 1] = 110;
      b[idx + 2] = 60;
    }
  }
  const res = computeOklabParityMetric(a, b, width, height);
  assert.ok(res.sky.meanDeltaE > 0.05);
  assert.ok(res.full.meanDeltaE > 0);
  assert.equal(res.surface.meanDeltaE, 0);
  assert.equal(res.surface.maxDeltaE, 0);
});

test("mismatched buffer sizes throw RangeError", () => {
  const a = makeSolidRgba(4, 4, 10, 20, 30);
  const b = makeSolidRgba(4, 5, 10, 20, 30);
  assert.throws(() => computeOklabParityMetric(a, b, 4, 4), RangeError);
});
