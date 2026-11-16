// water-proof-metrics.spec.mjs — an independent behaviour spec for the water proof metrics.
// @purpose Pin the water proof metrics (ROI luma stability, the lamp's contribution under a pan with its lamp-drawn and steady-floor controls, changed-pixel count, frustum row-band means, rebase jump ratio, altitude agreement, Hs ratio, B-G line census) against values derived here from Rec. 709 luma and a naive reference census, with a round-1 negative control and an inertness mutant per metric.
// @status ACTIVE
// @module Tools/visual-regression/water-proof-metrics.spec.mjs
// Runner home: test-visual-regression-node
//
// Run: node --test Tools/visual-regression/water-proof-metrics.spec.mjs
//
// Every expected value below is computed in this file from the behaviour the
// metrics promise (luma = Rec. 709 on bytes, per-metre normalisation, the
// median of the other pairs, the per-pixel max channel, the B-G box census),
// never read back from the module under test. The real-frame cases decode two
// archived round-1 captures read-only and skip with a message when absent.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";
import { luminance } from "./lib/metrics/luminance.mjs";
import {
  altitudeAgreement,
  changedPixels,
  frustumBandMeans,
  hsRatio,
  LINE_CENSUS_CALIBRATION,
  jumpRatio,
  lineCensus,
  roiLumaDifferenceStability,
  roiLumaStability,
  roiMeanLuma,
} from "./lib/metrics/water-proof-metrics.mjs";
import { readPng } from "../lib/png-decode.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.join(
  HERE,
  "lib",
  "metrics",
  "water-proof-metrics.mjs",
);

const ARCHIVE_ROOT =
  "F:/Dev/GH/cesium-webgpu-worker-archive/lanes-2026-11-06/b2-water-cirdan/edge/round1-identity/b2-water-identity";
const TIP_FRAME = `${ARCHIVE_ROOT}/tip/fft/E-FFT-ifft-webgpu-run0-stockham.png`;
const BEFORE_FRAME = `${ARCHIVE_ROOT}/before/fft/E-FFT-ifft-webgpu-run0-stockham.png`;

// ---------------------------------------------------------------------------
// Image builders (RGBA bytes, the kit's image shape)
// ---------------------------------------------------------------------------

/**
 * Build an image from a per-pixel colour function.
 *
 * @param {number} width Width in pixels.
 * @param {number} height Height in pixels.
 * @param {(x: number, y: number) => number[]} colourAt Returns [r, g, b].
 * @returns {{width: number, height: number, data: Uint8ClampedArray}} Image.
 */
function makeImage(width, height, colourAt) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = colourAt(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

/** Mean Rec. 709 luma over a half-open ROI, computed here, never by the module. */
function referenceMeanLuma(image, roi) {
  let sum = 0;
  let count = 0;
  for (let y = roi.y0; y < roi.y1; y++) {
    for (let x = roi.x0; x < roi.x1; x++) {
      const i = (y * image.width + x) * 4;
      sum += luminance(image.data[i], image.data[i + 1], image.data[i + 2]);
      count++;
    }
  }
  return sum / count;
}

// ---------------------------------------------------------------------------
// 1. roiLumaStability
// ---------------------------------------------------------------------------

const LAMP_ROI = { x0: 8, y0: 8, x1: 24, y1: 24 };

/**
 * A 32x32 frame whose lamp ROI is grey 100, with the first `brightPixels`
 * ROI pixels (row-major) one level brighter, so the ROI mean is
 * 100 + brightPixels / 256. `outside` is the grey of every pixel outside the ROI.
 */
function lampFrame(brightPixels, outside = 40) {
  let seen = 0;
  return makeImage(32, 32, (x, y) => {
    const inside =
      x >= LAMP_ROI.x0 &&
      x < LAMP_ROI.x1 &&
      y >= LAMP_ROI.y0 &&
      y < LAMP_ROI.y1;
    if (!inside) {
      return [outside, outside, outside];
    }
    const v = seen++ < brightPixels ? 101 : 100;
    return [v, v, v];
  });
}

/** A frame whose ROI is a flat grey `level`. */
function flatLampFrame(level) {
  return makeImage(32, 32, (x, y) => {
    const inside =
      x >= LAMP_ROI.x0 &&
      x < LAMP_ROI.x1 &&
      y >= LAMP_ROI.y0 &&
      y < LAMP_ROI.y1;
    return inside ? [level, level, level] : [40, 40, 40];
  });
}

test("roiMeanLuma: the mean is Rec. 709 luma of the ROI pixels only", () => {
  const image = makeImage(32, 32, (x, y) =>
    x >= 8 && x < 24 && y >= 8 && y < 24 ? [255, 0, 0] : [0, 255, 0],
  );
  const result = roiMeanLuma(image, LAMP_ROI);
  assert.equal(result.measured, true);
  assert.ok(Math.abs(result.mean - 0.2126 * 255) < 1e-9, `mean ${result.mean}`);
  assert.equal(result.pixels, 256);
  assert.deepEqual(result.roi, LAMP_ROI);
});

test("roiMeanLuma: an ROI outside the image reads measured false", () => {
  const image = flatLampFrame(100);
  const result = roiMeanLuma(image, { x0: 100, y0: 100, x1: 120, y1: 120 });
  assert.equal(result.measured, false);
  assert.equal(typeof result.reason, "string");
});

test("roiLumaStability pass: five lamp frames within 0.5 luma pass maxRange 1", () => {
  const frames = [0, 64, 128, 64, 0].map((n) => lampFrame(n));
  const expectedMeans = frames.map((f) => referenceMeanLuma(f, LAMP_ROI));
  assert.deepEqual(expectedMeans, [100, 100.25, 100.5, 100.25, 100]);
  const result = roiLumaStability(frames, { roi: LAMP_ROI, maxRange: 1 });
  assert.equal(result.measured, true);
  assert.equal(result.pass, true);
  assert.equal(result.means.length, 5);
  result.means.forEach((m, i) => {
    assert.ok(Math.abs(m - expectedMeans[i]) < 1e-9, `mean ${i}: ${m}`);
  });
  assert.ok(Math.abs(result.range - 0.5) < 1e-9, `range ${result.range}`);
  assert.ok(result.maxStep <= result.range + 1e-9);
});

test("roiLumaStability negative control: the lamp ROI flickering by 12 luma fails", () => {
  const frames = [100, 112, 100, 112, 100].map((v) => flatLampFrame(v));
  const result = roiLumaStability(frames, { roi: LAMP_ROI, maxRange: 1 });
  assert.equal(result.measured, true);
  assert.equal(result.pass, false);
  assert.ok(Math.abs(result.range - 12) < 1e-9, `range ${result.range}`);
  assert.ok(Math.abs(result.maxStep - 12) < 1e-9, `maxStep ${result.maxStep}`);
});

test("roiLumaStability: only the ROI counts, a flicker outside it does not fail", () => {
  const frames = [40, 200, 40, 200, 40].map((outside) => lampFrame(0, outside));
  const result = roiLumaStability(frames, { roi: LAMP_ROI, maxRange: 1 });
  assert.equal(result.pass, true);
  assert.ok(Math.abs(result.range) < 1e-9);
});

test("roiLumaStability: an ROI outside the image reads measured false", () => {
  const frames = [0, 64, 128].map((n) => lampFrame(n));
  const result = roiLumaStability(frames, {
    roi: { x0: 100, y0: 100, x1: 120, y1: 120 },
    maxRange: 1,
  });
  assert.equal(result.measured, false);
  assert.notEqual(result.pass, true);
});

// ---------------------------------------------------------------------------
// 2. jumpRatio
// ---------------------------------------------------------------------------

const SCROLL_OFFSETS = [0, 11998, 11999, 12000.5, 12001.5];
const SCROLL_W = 64;
const SCROLL_H = 16;

/** A triangle wave of period 128 and slope 3.9 grey levels per pixel. */
function triangle(u) {
  const m = ((u % 128) + 128) % 128;
  return Math.abs(m - 64) * 3.9;
}

/**
 * A frame scrolled by `offset` pixels (one pixel per metre). Rows at or below
 * `phaseFromRow` get an extra phase of `phase` pixels, a different texture.
 */
function scrollFrame(offset, { phase = 0, phaseFromRow = SCROLL_H } = {}) {
  return makeImage(SCROLL_W, SCROLL_H, (x, y) => {
    const g = Math.round(
      triangle(x + offset + (y >= phaseFromRow ? phase : 0)),
    );
    return [g, g, g];
  });
}

/** `steps` built from offsets, with one optional frame index replaced. */
function scrollSteps(options = {}, jumpIndex = -1) {
  return SCROLL_OFFSETS.map((offsetMeters, i) => ({
    offsetMeters,
    image: scrollFrame(
      offsetMeters,
      i === jumpIndex ? { phaseFromRow: 0, ...options } : {},
    ),
  }));
}

/**
 * Reference per-pair per-metre change and the rebase ratio, written here from
 * the behaviour: mean |luma difference| over the ROI divided by the metres
 * between the two frames; ratio = rebase pair / median of the other pairs.
 */
function referenceJump(steps, roi, rebaseStepIndex) {
  const perMetre = [];
  for (let i = 1; i < steps.length; i++) {
    const a = steps[i - 1].image;
    const b = steps[i].image;
    const r = roi ?? { x0: 0, y0: 0, x1: a.width, y1: a.height };
    let sum = 0;
    let count = 0;
    for (let y = r.y0; y < r.y1; y++) {
      for (let x = r.x0; x < r.x1; x++) {
        const k = (y * a.width + x) * 4;
        sum += Math.abs(
          luminance(b.data[k], b.data[k + 1], b.data[k + 2]) -
            luminance(a.data[k], a.data[k + 1], a.data[k + 2]),
        );
        count++;
      }
    }
    perMetre.push(
      sum / count / Math.abs(steps[i].offsetMeters - steps[i - 1].offsetMeters),
    );
  }
  const rebase = perMetre[rebaseStepIndex - 1];
  const others = perMetre
    .filter((_, i) => i !== rebaseStepIndex - 1)
    .sort((x, y) => x - y);
  const mid = others.length >> 1;
  const median =
    others.length % 2 === 1 ? others[mid] : (others[mid - 1] + others[mid]) / 2;
  return { perMetre, median, ratio: rebase / median };
}

function relClose(actual, expected, rel = 1e-6) {
  return Math.abs(actual - expected) <= rel * Math.max(1, Math.abs(expected));
}

test("jumpRatio pass: a smooth scroll (1 px per metre) has a ratio near 1 and passes maxRatio 2", () => {
  const steps = scrollSteps();
  const expected = referenceJump(steps, null, 3);
  assert.ok(
    expected.ratio > 0.85 && expected.ratio < 1.15,
    `ref ${expected.ratio}`,
  );
  const result = jumpRatio(steps, { rebaseStepIndex: 3, maxRatio: 2 });
  assert.equal(result.measured, true);
  assert.equal(result.pass, true);
  assert.ok(
    relClose(result.ratio, expected.ratio),
    `ratio ${result.ratio} vs ${expected.ratio}`,
  );
  assert.equal(result.perMetre.length, 4);
  result.perMetre.forEach((d, i) => {
    assert.ok(relClose(d, expected.perMetre[i]), `perMetre[${i}] ${d}`);
  });
});

test("jumpRatio negative control: a phase jump at the rebase pair gives a ratio far above 2 and fails", () => {
  const steps = scrollSteps({ phase: 37 }, 3);
  const expected = referenceJump(steps, null, 3);
  assert.ok(expected.ratio > 4, `ref ${expected.ratio}`);
  const result = jumpRatio(steps, { rebaseStepIndex: 3, maxRatio: 2 });
  assert.equal(result.measured, true);
  assert.equal(result.pass, false);
  assert.ok(
    relClose(result.ratio, expected.ratio),
    `ratio ${result.ratio} vs ${expected.ratio}`,
  );
});

test("jumpRatio: rebaseStepIndex picks the pair, so the same jump elsewhere is not the rebase pair", () => {
  // The jump sits in frame 3 but the rebase pair is declared as the one that
  // ends at frame 1: the declared pair is smooth (and 11998 m long), so it passes.
  const steps = scrollSteps({ phase: 37 }, 3);
  const expected = referenceJump(steps, null, 1);
  const result = jumpRatio(steps, { rebaseStepIndex: 1, maxRatio: 2 });
  assert.equal(result.measured, true);
  assert.ok(
    relClose(result.ratio, expected.ratio),
    `ratio ${result.ratio} vs ${expected.ratio}`,
  );
  assert.ok(result.ratio < 0.5);
  assert.equal(result.pass, true);
});

test("jumpRatio: a jump confined outside the ROI does not count", () => {
  // The phase jump is in the lower eight rows; the ROI is the upper eight.
  const steps = scrollSteps({ phase: 37, phaseFromRow: 8 }, 3);
  const roi = { x0: 0, y0: 0, x1: SCROLL_W, y1: 8 };
  const expected = referenceJump(steps, roi, 3);
  assert.ok(expected.ratio > 0.85 && expected.ratio < 1.15);
  const result = jumpRatio(steps, { roi, rebaseStepIndex: 3, maxRatio: 2 });
  assert.equal(result.pass, true);
  assert.ok(relClose(result.ratio, expected.ratio));
  const whole = jumpRatio(steps, { rebaseStepIndex: 3, maxRatio: 2 });
  assert.equal(whole.pass, false);
});

test("jumpRatio: a frozen sequence (all frames identical) reads measured false", () => {
  const frozen = scrollFrame(0);
  const steps = SCROLL_OFFSETS.map((offsetMeters) => ({
    offsetMeters,
    image: frozen,
  }));
  const result = jumpRatio(steps, { rebaseStepIndex: 3, maxRatio: 2 });
  assert.equal(result.measured, false);
  assert.equal(typeof result.reason, "string");
  assert.notEqual(result.pass, true);
});

// ---------------------------------------------------------------------------
// 3. altitudeAgreement
// ---------------------------------------------------------------------------

const AGREE_ROI = { x0: 4, y0: 4, x1: 12, y1: 12 };

function columnImage() {
  return makeImage(16, 16, (x, y) => [x * 10, y * 10, 100]);
}

/** `columnImage()` with `delta` added to channel `channel` over `rows` ROI rows (of 8) and `outside` added outside the ROI. */
function perturbed(delta, { channel = 0, rows = 8, outside = 0 } = {}) {
  return makeImage(16, 16, (x, y) => {
    const base = [x * 10, y * 10, 100];
    const inRoi =
      x >= AGREE_ROI.x0 &&
      x < AGREE_ROI.x1 &&
      y >= AGREE_ROI.y0 &&
      y < AGREE_ROI.y1;
    if (inRoi && y < AGREE_ROI.y0 + rows) {
      base[channel] += delta;
    } else if (!inRoi) {
      base[0] += outside;
    }
    return base;
  });
}

test("altitudeAgreement pass: both altitudes within 1 per channel agree under maxMeanAbsDelta 2", () => {
  const pairs = [
    {
      altitudeMeters: 40,
      defaultImage: columnImage(),
      depthTestImage: perturbed(1, { outside: 100 }),
    },
    {
      altitudeMeters: 600,
      defaultImage: columnImage(),
      depthTestImage: perturbed(1),
    },
  ];
  const result = altitudeAgreement(pairs, {
    roi: AGREE_ROI,
    maxMeanAbsDelta: 2,
  });
  assert.equal(result.measured, true);
  assert.equal(result.agree, true);
  assert.deepEqual(
    result.rows.map((r) => r.altitudeMeters),
    [40, 600],
  );
  result.rows.forEach((row) => {
    assert.equal(row.agree, true);
    assert.ok(
      Math.abs(row.meanAbsDelta - 1) < 1e-9,
      `delta ${row.meanAbsDelta}`,
    );
  });
});

test("altitudeAgreement negative control: agree at 40 m, differ by 30 at 600 m fails on row 600", () => {
  const pairs = [
    {
      altitudeMeters: 40,
      defaultImage: columnImage(),
      depthTestImage: perturbed(1),
    },
    {
      altitudeMeters: 600,
      defaultImage: columnImage(),
      depthTestImage: perturbed(30, { channel: 1 }),
    },
  ];
  const result = altitudeAgreement(pairs, {
    roi: AGREE_ROI,
    maxMeanAbsDelta: 2,
  });
  assert.equal(result.measured, true);
  assert.equal(result.agree, false);
  const row40 = result.rows.find((r) => r.altitudeMeters === 40);
  const row600 = result.rows.find((r) => r.altitudeMeters === 600);
  assert.equal(row40.agree, true);
  assert.equal(row600.agree, false);
  assert.ok(
    Math.abs(row600.meanAbsDelta - 30) < 1e-9,
    `delta ${row600.meanAbsDelta}`,
  );
});

test("altitudeAgreement: the delta is the per-pixel MAX channel, averaged over the ROI", () => {
  // 3 levels in ONE channel on every ROI pixel: a per-channel mean would read 1,
  // the max-channel rule reads 3 and fails maxMeanAbsDelta 2.
  const one = altitudeAgreement(
    [
      {
        altitudeMeters: 40,
        defaultImage: columnImage(),
        depthTestImage: perturbed(3, { channel: 2 }),
      },
    ],
    { roi: AGREE_ROI, maxMeanAbsDelta: 2 },
  );
  assert.ok(
    Math.abs(one.rows[0].meanAbsDelta - 3) < 1e-9,
    `delta ${one.rows[0].meanAbsDelta}`,
  );
  assert.equal(one.agree, false);
  // 30 levels on half the ROI rows: mean over ROI pixels is 15.
  const half = altitudeAgreement(
    [
      {
        altitudeMeters: 40,
        defaultImage: columnImage(),
        depthTestImage: perturbed(30, { rows: 4 }),
      },
    ],
    { roi: AGREE_ROI, maxMeanAbsDelta: 2 },
  );
  assert.ok(
    Math.abs(half.rows[0].meanAbsDelta - 15) < 1e-9,
    `delta ${half.rows[0].meanAbsDelta}`,
  );
});

test("altitudeAgreement: a negative per-channel delta counts as its magnitude", () => {
  const result = altitudeAgreement(
    [
      {
        altitudeMeters: 40,
        defaultImage: perturbed(30),
        depthTestImage: columnImage(),
      },
    ],
    { roi: AGREE_ROI, maxMeanAbsDelta: 2 },
  );
  assert.ok(Math.abs(result.rows[0].meanAbsDelta - 30) < 1e-9);
  assert.equal(result.agree, false);
});

// ---------------------------------------------------------------------------
// 4. hsRatio
// ---------------------------------------------------------------------------

/** A wave-field readback record shaped as the readback's `hs` (available + combined Hs). */
function hsRecord(combined) {
  return { available: true, hs: { perLayer: [combined], combined } };
}

const HS_OPTIONS = {
  expectedHsM: 3.35,
  band: [0.8, 1.2],
  minRelDifference: 0.1,
};

test("hsRatio pass: jonswap 3.30 against phillips 2.10, expected 3.35, is in band and the models differ", () => {
  const result = hsRatio(
    { jonswap: hsRecord(3.3), phillips: hsRecord(2.1) },
    HS_OPTIONS,
  );
  assert.equal(result.measured, true);
  assert.equal(result.hsJonswap, 3.3);
  assert.equal(result.hsPhillips, 2.1);
  assert.ok(Math.abs(result.realisedOverExpected - 3.3 / 3.35) < 1e-9);
  assert.equal(result.inBand, true);
  assert.equal(result.modelsDiffer, true);
  // |3.30 - 2.10| over 3.30, 2.70 or 2.10 is 0.36 to 0.57, whichever base is used.
  assert.ok(
    result.relDifference > 0.3 && result.relDifference < 0.6,
    `rel ${result.relDifference}`,
  );
  assert.equal(result.pass, true);
});

test("hsRatio negative control (a): identical Hs for both models (the selector had no effect) fails", () => {
  const result = hsRatio(
    { jonswap: hsRecord(3.3), phillips: hsRecord(3.3) },
    HS_OPTIONS,
  );
  assert.equal(result.measured, true);
  assert.equal(result.inBand, true);
  assert.equal(result.modelsDiffer, false);
  assert.equal(result.relDifference, 0);
  assert.equal(result.pass, false);
});

test("hsRatio: models within 1% of each other do not differ, even in band", () => {
  const result = hsRatio(
    { jonswap: hsRecord(3.3), phillips: hsRecord(3.28) },
    HS_OPTIONS,
  );
  assert.equal(result.modelsDiffer, false);
  assert.equal(result.pass, false);
});

test("hsRatio negative control (b): jonswap 0.33 (a wrong normalisation) is out of band and fails", () => {
  const result = hsRatio(
    { jonswap: hsRecord(0.33), phillips: hsRecord(2.1) },
    HS_OPTIONS,
  );
  assert.equal(result.measured, true);
  assert.ok(Math.abs(result.realisedOverExpected - 0.33 / 3.35) < 1e-9);
  assert.equal(result.inBand, false);
  assert.equal(result.modelsDiffer, true);
  assert.equal(result.pass, false);
});

test("hsRatio: an Hs too high for the band (4.5 against 3.35) is out of band and fails", () => {
  const result = hsRatio(
    { jonswap: hsRecord(4.5), phillips: hsRecord(2.1) },
    HS_OPTIONS,
  );
  assert.equal(result.inBand, false);
  assert.equal(result.pass, false);
});

test("hsRatio negative control (c): a record that is not available reads measured false", () => {
  const unavailable = { available: false, reason: "no texture", hs: null };
  for (const records of [
    { jonswap: unavailable, phillips: hsRecord(2.1) },
    { jonswap: hsRecord(3.3), phillips: unavailable },
  ]) {
    const result = hsRatio(records, HS_OPTIONS);
    assert.equal(result.measured, false);
    assert.notEqual(result.pass, true);
  }
});

// ---------------------------------------------------------------------------
// 5. lineCensus
// ---------------------------------------------------------------------------

const NAVY = [10, 20, 60]; // b - g = 40
const LINE = [10, 20, 72]; // b - g = 52, 12 above the field

/**
 * Reference census written here: per pixel q = b - g; a line pixel has
 * q minus the mean of q over the clamped (2r+1)^2 box, the pixel excluded,
 * at least `threshold`. `region` limits only which pixels are tested.
 */
function referenceCensus(
  image,
  { region = null, radius = 2, threshold = 6 } = {},
) {
  const { width, height, data } = image;
  const r = region ?? { x0: 0, y0: 0, x1: width, y1: height };
  const q = new Float64Array(width * height);
  for (let i = 0; i < width * height; i++) {
    q[i] = data[i * 4 + 2] - data[i * 4 + 1];
  }
  let linePx = 0;
  let totalPx = 0;
  const hits = [];
  for (let y = r.y0; y < r.y1; y++) {
    for (let x = r.x0; x < r.x1; x++) {
      totalPx++;
      let sum = 0;
      let count = 0;
      for (
        let yy = Math.max(0, y - radius);
        yy <= Math.min(height - 1, y + radius);
        yy++
      ) {
        for (
          let xx = Math.max(0, x - radius);
          xx <= Math.min(width - 1, x + radius);
          xx++
        ) {
          if (xx === x && yy === y) continue;
          sum += q[yy * width + xx];
          count++;
        }
      }
      if (q[y * width + x] - sum / count >= threshold) {
        linePx++;
        hits.push([x, y]);
      }
    }
  }
  return { linePx, totalPx, hits };
}

/** A 64x64 navy field with a 1-px horizontal line at row `row`, x 8..55. */
function navyWithLine(row, colour = LINE) {
  return makeImage(64, 64, (x, y) =>
    y === row && x >= 8 && x <= 55 ? colour : NAVY,
  );
}

test("lineCensus: a 1-px line 12 above the field counts its 48 pixels and the bbox sits on the line", () => {
  const image = navyWithLine(32);
  const result = lineCensus(image, {});
  assert.equal(result.measured, true);
  assert.equal(result.linePx, 48);
  assert.equal(result.totalPx, 64 * 64);
  assert.ok(Math.abs(result.fraction - 48 / 4096) < 1e-12);
  assert.equal(result.bbox.x0, 8);
  assert.equal(result.bbox.y0, 32);
  // The box may be inclusive (55, 32) or half-open (56, 33); either way it ends on the line.
  const inclusive = result.bbox.x1 === 55 && result.bbox.y1 === 32;
  const halfOpen = result.bbox.x1 === 56 && result.bbox.y1 === 33;
  assert.ok(inclusive || halfOpen, JSON.stringify(result.bbox));
  const reference = referenceCensus(image);
  assert.equal(reference.linePx, 48);
});

test("lineCensus: radius 1 and radius 2 both find the line", () => {
  const image = navyWithLine(32);
  assert.equal(lineCensus(image, { radius: 1 }).linePx, 48);
  assert.equal(lineCensus(image, { radius: 2 }).linePx, 48);
});

test("lineCensus negative control: white glints (all channels +100) are not line pixels", () => {
  const glint = [NAVY[0] + 100, NAVY[1] + 100, NAVY[2] + 100];
  const image = makeImage(64, 64, (x, y) => {
    const onGlint =
      (y === 32 && x >= 8 && x <= 55) ||
      (x === 20 && y === 10) ||
      (x === 41 && y === 50);
    return onGlint ? glint : NAVY;
  });
  const result = lineCensus(image, {});
  assert.equal(result.measured, true);
  assert.equal(result.linePx, 0);
  assert.equal(result.bbox, null);
});

test("lineCensus: a uniform field has no line pixels, border pixels included", () => {
  const image = makeImage(64, 64, () => NAVY);
  assert.equal(lineCensus(image, {}).linePx, 0);
  assert.equal(lineCensus(image, { radius: 1 }).linePx, 0);
});

test("lineCensus: a line on the image edge is counted with the box clamped to the image", () => {
  const image = navyWithLine(0);
  assert.equal(referenceCensus(image).linePx, 48);
  assert.equal(lineCensus(image, {}).linePx, 48);
});

test("lineCensus: a line only 4 above the field stays under the default threshold 6, over threshold 3", () => {
  const faint = navyWithLine(32, [10, 20, 64]);
  assert.equal(lineCensus(faint, {}).linePx, 0);
  assert.equal(lineCensus(faint, { threshold: 3 }).linePx, 48);
  const strong = navyWithLine(32);
  assert.equal(lineCensus(strong, { threshold: 20 }).linePx, 0);
});

test("lineCensus: region limits only the tested pixels and totalPx", () => {
  const image = navyWithLine(32);
  const inside = lineCensus(image, {
    region: { x0: 0, y0: 28, x1: 64, y1: 36 },
  });
  assert.equal(inside.linePx, 48);
  assert.equal(inside.totalPx, 64 * 8);
  const outside = lineCensus(image, {
    region: { x0: 0, y0: 40, x1: 64, y1: 64 },
  });
  assert.equal(outside.linePx, 0);
  assert.equal(outside.totalPx, 64 * 24);
});

test("lineCensus: the module agrees with the reference census on a noisy synthetic frame", () => {
  let seed = 12345;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const image = makeImage(48, 48, (x, y) => {
    const n = Math.floor(next() * 5);
    return y === 20 ? [10, 20 + n, 70 + n] : [10, 20 + n, 60 + n];
  });
  for (const options of [
    { radius: 2, threshold: 6 },
    { radius: 1, threshold: 4 },
    { radius: 3, threshold: 8 },
  ]) {
    const expected = referenceCensus(image, options);
    const actual = lineCensus(image, options);
    assert.equal(actual.linePx, expected.linePx, JSON.stringify(options));
    assert.equal(actual.totalPx, expected.totalPx);
  }
});

// Real round-1 frames, read-only.

const STRIP = { x0: 360, y0: 480, x1: 730, y1: 580 };
const APEX = { x0: 510, y0: 545, x1: 551, y1: 586 };

test("lineCensus on the round-1 TIP frame reads the V-shaped line in rows 480-580 (round-1 negative control)", (t) => {
  if (!fs.existsSync(TIP_FRAME)) {
    t.skip(`archived round-1 TIP frame absent: ${TIP_FRAME}`);
    return;
  }
  const image = readPng(TIP_FRAME);
  assert.equal(image.width, 1280);
  assert.equal(image.height, 720);
  const strip = lineCensus(image, { region: STRIP });
  const reference = referenceCensus(image, { region: STRIP });
  t.diagnostic(
    `TIP strip: linePx ${strip.linePx} of ${strip.totalPx}; reference ${reference.linePx}`,
  );
  assert.equal(strip.measured, true);
  assert.equal(strip.totalPx, 370 * 100);
  assert.ok(strip.linePx >= 200, `linePx ${strip.linePx}`);
  assert.equal(strip.linePx, reference.linePx);
  // The V apex near x530 y565 is in the frame: line pixels sit within 20 px of it.
  const apex = lineCensus(image, { region: APEX });
  assert.ok(apex.linePx >= 20, `apex linePx ${apex.linePx}`);
  // Where the pixels are: the strip's bbox lies inside the strip.
  assert.ok(strip.bbox.x0 >= STRIP.x0 && strip.bbox.y0 >= STRIP.y0);
  assert.ok(strip.bbox.y1 <= STRIP.y1 && strip.bbox.x1 <= STRIP.x1);
});

test("lineCensus on the round-1 BEFORE frame: count recorded, not asserted", (t) => {
  if (!fs.existsSync(BEFORE_FRAME)) {
    t.skip(`archived BEFORE frame absent: ${BEFORE_FRAME}`);
    return;
  }
  const image = readPng(BEFORE_FRAME);
  const strip = lineCensus(image, { region: STRIP });
  const reference = referenceCensus(image, { region: STRIP });
  t.diagnostic(
    `BEFORE strip: linePx ${strip.linePx} of ${strip.totalPx}; reference ${reference.linePx}`,
  );
  assert.equal(strip.measured, true);
  assert.equal(strip.linePx, reference.linePx);
});

test("lineCensus is recorded, not judged: its result carries counts and no verdict key, and the calibration names no chosen setting", () => {
  const image = navyWithLine(32);
  const result = lineCensus(image, {});
  assert.equal(result.measured, true);
  for (const key of ["pass", "fail", "verdict", "ok", "judged", "band"]) {
    assert.equal(
      Object.hasOwn(result, key),
      false,
      `the census result must not carry \`${key}\``,
    );
  }
  assert.equal(LINE_CENSUS_CALIBRATION.chosen, null);
});

test("mutant: a census that returns a pass key is caught by the recorded-not-judged pin", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "    components: { count: componentCount, largest },\n  };",
      "    components: { count: componentCount, largest },\n    pass: linePx === 0,\n  };",
    ],
  ]);
  const image = navyWithLine(32);
  assert.equal(Object.hasOwn(lineCensus(image, {}), "pass"), false);
  assert.equal(Object.hasOwn(mutated.lineCensus(image, {}), "pass"), true);
});

// ---------------------------------------------------------------------------
// Inertness mutants (anchors in the module, one per metric)
// ---------------------------------------------------------------------------

// Each mutant makes one clause of the module unreachable or wrong and runs the
// same case as the live spec; the real module must satisfy the expectation and
// the mutant must not. The module's own anchors are matched exactly once.

test("mutant: jumpRatio without the per-metre normalisation no longer matches the reference ratio", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["perMetre.push(sum / pixels / metres);", "perMetre.push(sum / pixels);"],
  ]);
  const steps = scrollSteps();
  const expected = referenceJump(steps, null, 3).ratio;
  const options = { rebaseStepIndex: 3, maxRatio: 2 };
  assert.ok(relClose(jumpRatio(steps, options).ratio, expected));
  assert.ok(!relClose(mutated.jumpRatio(steps, options).ratio, expected));
});

test("mutant: jumpRatio taking the pair that STARTS at rebaseStepIndex no longer matches the reference", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "const rebasePair = rebaseStepIndex - 1;",
      "const rebasePair = rebaseStepIndex;",
    ],
  ]);
  const steps = scrollSteps({ phase: 37 }, 3);
  const expected = referenceJump(steps, null, 3).ratio;
  const options = { rebaseStepIndex: 3, maxRatio: 2 };
  assert.ok(relClose(jumpRatio(steps, options).ratio, expected));
  assert.ok(!relClose(mutated.jumpRatio(steps, options).ratio, expected));
});

test("mutant: lineCensus with an unreachable threshold test counts no line pixels", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "if (value - mean >= threshold) {",
      "if (false && value - mean >= threshold) {",
    ],
  ]);
  const image = navyWithLine(32);
  assert.equal(lineCensus(image, {}).linePx, 48);
  assert.equal(mutated.lineCensus(image, {}).linePx, 0);
});

test("mutant: lineCensus with an unclamped box loses the line on the image edge", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["const xa = Math.max(0, x - radius);", "const xa = x - radius;"],
  ]);
  const image = navyWithLine(0);
  assert.equal(lineCensus(image, {}).linePx, 48);
  assert.notEqual(mutated.lineCensus(image, {}).linePx, 48);
});

test("mutant: hsRatio with modelsDiffer forced true passes identical spectra", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "const modelsDiffer = relDifference >= minRelDifference;",
      "const modelsDiffer = true;",
    ],
  ]);
  const records = { jonswap: hsRecord(3.3), phillips: hsRecord(3.3) };
  assert.equal(hsRatio(records, HS_OPTIONS).pass, false);
  assert.equal(mutated.hsRatio(records, HS_OPTIONS).pass, true);
});

test("mutant: hsRatio with inBand forced true passes a wrong normalisation", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "band[0] <= realisedOverExpected && realisedOverExpected <= band[1];",
      "true;",
    ],
  ]);
  const records = { jonswap: hsRecord(0.33), phillips: hsRecord(2.1) };
  assert.equal(hsRatio(records, HS_OPTIONS).pass, false);
  assert.equal(mutated.hsRatio(records, HS_OPTIONS).pass, true);
});

test("mutant: roiLumaStability with the range test forced true passes a flicker", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["pass: range <= maxRange,", "pass: true,"],
  ]);
  const frames = [100, 112, 100, 112, 100].map((v) => flatLampFrame(v));
  assert.equal(
    roiLumaStability(frames, { roi: LAMP_ROI, maxRange: 1 }).pass,
    false,
  );
  assert.equal(
    mutated.roiLumaStability(frames, { roi: LAMP_ROI, maxRange: 1 }).pass,
    true,
  );
});

test("mutant: altitudeAgreement with the row test forced true passes a 30-level difference", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["agree: meanAbsDelta <= maxMeanAbsDelta,", "agree: true,"],
  ]);
  const pairs = [
    {
      altitudeMeters: 600,
      defaultImage: columnImage(),
      depthTestImage: perturbed(30, { channel: 1 }),
    },
  ];
  const options = { roi: AGREE_ROI, maxMeanAbsDelta: 2 };
  assert.equal(altitudeAgreement(pairs, options).agree, false);
  assert.equal(mutated.altitudeAgreement(pairs, options).agree, true);
});

test("mutant: altitudeAgreement ignoring the blue channel misses a blue-only difference", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["Math.abs(a.data[i + 2] - b.data[i + 2]),", "0,"],
  ]);
  const pairs = [
    {
      altitudeMeters: 40,
      defaultImage: columnImage(),
      depthTestImage: perturbed(3, { channel: 2 }),
    },
  ];
  const options = { roi: AGREE_ROI, maxMeanAbsDelta: 2 };
  assert.ok(
    Math.abs(altitudeAgreement(pairs, options).rows[0].meanAbsDelta - 3) < 1e-9,
  );
  assert.ok(
    Math.abs(mutated.altitudeAgreement(pairs, options).rows[0].meanAbsDelta) <
      1e-9,
  );
});

test("mutant: lineCensus with an unreachable threshold test reads no line on the real TIP frame", async (t) => {
  if (!fs.existsSync(TIP_FRAME)) {
    t.skip(`archived round-1 TIP frame absent: ${TIP_FRAME}`);
    return;
  }
  const mutated = await importMutated(MODULE_PATH, [
    [
      "if (value - mean >= threshold) {",
      "if (false && value - mean >= threshold) {",
    ],
  ]);
  const image = readPng(TIP_FRAME);
  assert.ok(lineCensus(image, { region: STRIP }).linePx >= 200);
  assert.equal(mutated.lineCensus(image, { region: STRIP }).linePx, 0);
});

// ---------------------------------------------------------------------------
// roiLumaDifferenceStability: the lamp's own contribution under a pan
// (round 3, Parthgalen: the five tests of the water Edge job's third
// diagnosis, kept as they are for the pure subtraction, plus the controls the
// cell adds: the lamp is drawn, and the floor under it holds still)
// ---------------------------------------------------------------------------

/**
 * A 32x32 frame of a world-locked stripe pattern scrolled by `shift` pixels
 * (a pan moving the seabed through the ROI), plus a lamp of `lamp` grey levels
 * added over the whole ROI. The pattern's ROI mean changes with `shift`.
 */
function pannedSeabedFrame(shift, lamp) {
  return makeImage(32, 32, (x, y) => {
    const stripe = Math.floor((x + shift) / 6) % 3;
    const base = [60, 100, 140][stripe];
    const inside =
      x >= LAMP_ROI.x0 &&
      x < LAMP_ROI.x1 &&
      y >= LAMP_ROI.y0 &&
      y < LAMP_ROI.y1;
    const v = base + (inside ? lamp : 0);
    return [v, v, v];
  });
}

/** A frame whose ROI is the flat grey `floor` plus `lamp` (a floor of steady albedo). */
function steadyFloorFrame(floor, lamp) {
  return flatLampFrame(floor + lamp);
}

const PAN_SHIFTS = [0, 2, 4, 6, 8];
const LAMP_OPTIONS = { roi: LAMP_ROI, maxRange: 1, minContribution: 0.5 };

test("roiLumaDifferenceStability: a steady lamp over a seabed that moves under the pan PASSES while the ROI itself moves (no floor control asked)", () => {
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 20));
  const off = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  // Control: the ROI alone (the old reading) moves by more than the limit.
  const roiAlone = roiLumaStability(on, { roi: LAMP_ROI, maxRange: 1 });
  assert.equal(
    roiAlone.pass,
    false,
    `the pan moves the ROI (${roiAlone.range})`,
  );
  const result = roiLumaDifferenceStability(on, off, LAMP_OPTIONS);
  assert.equal(result.measured, true);
  assert.equal(result.pass, true, result.reason ?? "the steady lamp passes");
  for (const [i, c] of result.contributions.entries()) {
    const expected =
      referenceMeanLuma(on[i], LAMP_ROI) - referenceMeanLuma(off[i], LAMP_ROI);
    assert.ok(Math.abs(c - expected) < 1e-9, `step ${i}: ${c} vs ${expected}`);
    assert.ok(Math.abs(c - 20) < 1e-9, `the lamp adds 20 at step ${i}`);
  }
  assert.ok(result.range < 1e-9);
  assert.ok(Math.abs(result.onRange - roiAlone.range) < 1e-9);
  // Both pages' own means and ranges come back for the record.
  assert.equal(result.onMeans.length, 5);
  assert.equal(result.offMeans.length, 5);
  assert.ok(result.offRange > 1, `the lamp-off floor moves ${result.offRange}`);
});

test("roiLumaDifferenceStability negative control: a lamp whose light follows the camera position FAILS", () => {
  const lamps = [20, 26, 20, 14, 20];
  const on = PAN_SHIFTS.map((s, i) => pannedSeabedFrame(s, lamps[i]));
  const off = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  const result = roiLumaDifferenceStability(on, off, LAMP_OPTIONS);
  assert.equal(result.measured, true);
  assert.equal(result.pass, false);
  assert.ok(Math.abs(result.range - 12) < 1e-9, `range ${result.range}`);
});

test("roiLumaDifferenceStability control: a lamp that is not drawn in the ROI is not measured, and the readings stay", () => {
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  const off = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  const result = roiLumaDifferenceStability(on, off, LAMP_OPTIONS);
  assert.equal(result.measured, false);
  assert.equal(result.gate, "lamp-not-drawn");
  assert.match(result.reason, /the lamp is not drawn in the region/);
  assert.notEqual(result.pass, true);
  assert.deepEqual(result.contributions, [0, 0, 0, 0, 0]);
  assert.equal(result.onMeans.length, 5);
});

test("roiLumaDifferenceStability: pages of different lengths are not measured", () => {
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 20));
  const off = PAN_SHIFTS.slice(1).map((s) => pannedSeabedFrame(s, 0));
  const result = roiLumaDifferenceStability(on, off, LAMP_OPTIONS);
  assert.equal(result.measured, false);
  assert.match(result.reason, /different numbers of steps/);
});

test("roiLumaDifferenceStability: a floor that moves under the pan is NOT measured (the contribution carries its albedo), with the contributions and ranges kept", () => {
  // The same steady lamp as the first test, but now the cell asks for the floor control.
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 20));
  const off = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  const offRange = roiLumaStability(off, { roi: LAMP_ROI, maxRange: 1 }).range;
  assert.ok(offRange > 1);
  const result = roiLumaDifferenceStability(on, off, {
    ...LAMP_OPTIONS,
    maxFloorRange: 1,
  });
  assert.equal(result.measured, false);
  assert.equal(result.gate, "floor-moves");
  assert.match(result.reason, /the floor under the lamp moves under the pan/);
  assert.notEqual(result.pass, true);
  assert.ok(Math.abs(result.offRange - offRange) < 1e-9);
  assert.ok(Math.abs(result.meanContribution - 20) < 1e-9);
  assert.ok(result.range < 1e-9, "the contribution range is still recorded");
  assert.equal(result.maxFloorRange, 1);
});

test("roiLumaDifferenceStability: a floor of steady albedo is measured under the floor control; the bound is inclusive", () => {
  // The floor is flat grey 60 at four poses and 61 at the fifth: its range is exactly 1.
  const floors = [60, 60, 60, 60, 61];
  const lamps = [20, 20, 20, 20, 20];
  const on = floors.map((f, i) => steadyFloorFrame(f, lamps[i]));
  const off = floors.map((f) => steadyFloorFrame(f, 0));
  const atBound = roiLumaDifferenceStability(on, off, {
    ...LAMP_OPTIONS,
    maxFloorRange: 1,
  });
  assert.equal(atBound.measured, true, atBound.reason);
  assert.equal(atBound.pass, true);
  assert.ok(Math.abs(atBound.offRange - 1) < 1e-9);
  // A bound below the floor's range refuses the same frames.
  const below = roiLumaDifferenceStability(on, off, {
    ...LAMP_OPTIONS,
    maxFloorRange: 0.9,
  });
  assert.equal(below.measured, false);
  assert.equal(below.gate, "floor-moves");
  // The lamp that follows the pose is still red on a steady floor.
  const following = [20, 26, 20, 14, 20].map((l) => steadyFloorFrame(60, l));
  const steadyOff = floors.map(() => steadyFloorFrame(60, 0));
  const red = roiLumaDifferenceStability(following, steadyOff, {
    ...LAMP_OPTIONS,
    maxFloorRange: 1,
  });
  assert.equal(red.measured, true);
  assert.equal(red.pass, false);
});

test("roiLumaDifferenceStability: the lamp-drawn control comes before the floor control", () => {
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  const off = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  const result = roiLumaDifferenceStability(on, off, {
    ...LAMP_OPTIONS,
    maxFloorRange: 1,
  });
  assert.equal(result.gate, "lamp-not-drawn");
});

test("roiLumaDifferenceStability: a non-finite floor bound is a caller error", () => {
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 20));
  assert.throws(
    () =>
      roiLumaDifferenceStability(on, on, {
        ...LAMP_OPTIONS,
        maxFloorRange: Number.NaN,
      }),
    TypeError,
  );
});

test("MUTANT ML1: with the lamp-off page's means unread (the subtraction made unreachable), the steady lamp over a moving seabed reads RED", async () => {
  const mutant = await importMutated(MODULE_PATH, [
    [
      "const contributions = on.means.map((mean, i) => mean - off.means[i]);",
      "const contributions = on.means.map((mean, i) => mean - (false ? off.means[i] : 0));",
    ],
  ]);
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 20));
  const off = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  assert.equal(roiLumaDifferenceStability(on, off, LAMP_OPTIONS).pass, true);
  const result = mutant.roiLumaDifferenceStability(on, off, LAMP_OPTIONS);
  assert.equal(result.pass, false);
});

test("MUTANT ML2: with the floor control unreachable, the steady lamp over a moving floor is judged instead of refused", async () => {
  const mutant = await importMutated(MODULE_PATH, [
    [
      "if (maxFloorRange !== null && !(off.range <= maxFloorRange)) {",
      "if (false && maxFloorRange !== null && !(off.range <= maxFloorRange)) {",
    ],
  ]);
  const on = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 20));
  const off = PAN_SHIFTS.map((s) => pannedSeabedFrame(s, 0));
  const options = { ...LAMP_OPTIONS, maxFloorRange: 1 };
  assert.equal(roiLumaDifferenceStability(on, off, options).measured, false);
  const result = mutant.roiLumaDifferenceStability(on, off, options);
  assert.equal(result.measured, true, "the mutant judges a floor that moves");
});

// ---------------------------------------------------------------------------
// changedPixels
// ---------------------------------------------------------------------------

test("changedPixels: counts pixels whose largest channel difference exceeds the tolerance, in the region only", () => {
  const a = makeImage(10, 10, () => [50, 50, 50]);
  // Three pixels differ by 2 (green), two by 3 (blue), one by 9 (red, outside the region).
  const b = makeImage(10, 10, (x, y) => {
    if (y === 0 && x < 3) return [50, 52, 50];
    if (y === 1 && x < 2) return [50, 50, 53];
    if (x === 9 && y === 9) return [59, 50, 50];
    return [50, 50, 50];
  });
  const region = { x0: 0, y0: 0, x1: 9, y1: 9 };
  const at2 = changedPixels(a, b, { region, tolerance: 2 });
  assert.equal(at2.measured, true);
  assert.equal(
    at2.changedPx,
    2,
    "a difference of exactly the tolerance does not count",
  );
  assert.equal(at2.totalPx, 81);
  assert.equal(at2.maxDelta, 3);
  assert.ok(Math.abs(at2.fraction - 2 / 81) < 1e-12);
  assert.equal(changedPixels(a, b, { region, tolerance: 1 }).changedPx, 5);
  assert.equal(changedPixels(a, b, { region, tolerance: 3 }).changedPx, 0);
  // The whole frame sees the red pixel at (9, 9).
  const whole = changedPixels(a, b, { tolerance: 2 });
  assert.equal(whole.changedPx, 3);
  assert.equal(whole.maxDelta, 9);
  // Identical frames agree on every pixel.
  assert.equal(changedPixels(a, a, { tolerance: 0 }).changedPx, 0);
});

test("changedPixels: frames of different sizes and an empty region are not measured; alpha is not read", () => {
  const a = makeImage(4, 4, () => [10, 10, 10]);
  const wide = makeImage(5, 4, () => [10, 10, 10]);
  assert.equal(changedPixels(a, wide, { tolerance: 2 }).measured, false);
  assert.equal(
    changedPixels(a, a, {
      tolerance: 2,
      region: { x0: 10, y0: 10, x1: 20, y1: 20 },
    }).measured,
    false,
  );
  const alpha = makeImage(4, 4, () => [10, 10, 10]);
  alpha.data[3] = 0;
  assert.equal(changedPixels(a, alpha, { tolerance: 0 }).changedPx, 0);
  assert.throws(() => changedPixels(a, a, {}), TypeError);
});

test("MUTANT: changedPixels counting a difference of exactly the tolerance reads the 2-level frame as changed", async () => {
  const mutant = await importMutated(MODULE_PATH, [
    ["if (delta > tolerance) {", "if (delta >= tolerance) {"],
  ]);
  const a = makeImage(4, 4, () => [50, 50, 50]);
  const b = makeImage(4, 4, () => [52, 50, 50]);
  assert.equal(changedPixels(a, b, { tolerance: 2 }).changedPx, 0);
  assert.equal(mutant.changedPixels(a, b, { tolerance: 2 }).changedPx, 16);
});

// ---------------------------------------------------------------------------
// frustumBandMeans
// ---------------------------------------------------------------------------

/** A frame whose row y is the flat grey `greyAt(y)`. */
const rowFrame = (height, greyAt) =>
  makeImage(6, height, (x, y) => [greyAt(y), greyAt(y), greyAt(y)]);

test("frustumBandMeans: one band per frustum, cut at the crossings in ascending split order, each band's mean read from its own rows", () => {
  // Rows 0-39 grey 30, rows 40-99 grey 90, rows 100-119 grey 200.
  const image = rowFrame(120, (y) => (y < 40 ? 30 : y < 100 ? 90 : 200));
  const result = frustumBandMeans(image, [
    // Given out of order: the reader sorts by split.
    { split: 1e5, firstRowNearer: 40 },
    { split: 100, firstRowNearer: 100 },
  ]);
  assert.equal(result.measured, true);
  assert.deepEqual(
    result.bands.map((b) => [b.index, b.y0, b.y1, b.nearerThan]),
    [
      [0, 100, 120, 100],
      [1, 40, 100, 1e5],
      [2, 0, 40, null],
    ],
  );
  const expected = [200, 90, 30].map((g) =>
    referenceMeanLuma(
      rowFrame(1, () => g),
      { x0: 0, y0: 0, x1: 6, y1: 1 },
    ),
  );
  result.bands.forEach((band, i) =>
    assert.ok(Math.abs(band.meanLuma - expected[i]) < 1e-9, `band ${i}`),
  );
});

test("frustumBandMeans: a crossing the plane never reaches ends the bands, the rows above belong to the first unreached split's side", () => {
  const image = rowFrame(120, (y) => (y < 100 ? 90 : 200));
  const result = frustumBandMeans(image, [
    { split: 100, firstRowNearer: 100 },
    { split: 1e5, firstRowNearer: null },
    { split: 1e8, firstRowNearer: null },
  ]);
  assert.equal(result.measured, true);
  assert.deepEqual(
    result.bands.map((b) => [b.index, b.y0, b.y1, b.nearerThan]),
    [
      [0, 100, 120, 100],
      [1, 0, 100, 1e5],
    ],
  );
  // No crossing at all: the whole frame is the nearest frustum.
  const none = frustumBandMeans(image, [{ split: 100, firstRowNearer: null }]);
  assert.deepEqual(
    none.bands.map((b) => [b.index, b.y0, b.y1, b.nearerThan]),
    [[0, 0, 120, 100]],
  );
});

test("frustumBandMeans: two splits crossed at one row leave no empty band; a row of 0 is the whole frame nearer", () => {
  const image = rowFrame(120, () => 90);
  const same = frustumBandMeans(image, [
    { split: 100, firstRowNearer: 50 },
    { split: 1e5, firstRowNearer: 50 },
  ]);
  assert.deepEqual(
    same.bands.map((b) => [b.index, b.y0, b.y1]),
    [
      [0, 50, 120],
      [2, 0, 50],
    ],
  );
  const zero = frustumBandMeans(image, [{ split: 100, firstRowNearer: 0 }]);
  assert.deepEqual(
    zero.bands.map((b) => [b.index, b.y0, b.y1, b.nearerThan]),
    [[0, 0, 120, 100]],
  );
});

test("frustumBandMeans: crossings out of order or outside the frame, and a crossing without a split, are not measured", () => {
  const image = rowFrame(120, () => 90);
  assert.equal(
    frustumBandMeans(image, [
      { split: 100, firstRowNearer: 40 },
      { split: 1e5, firstRowNearer: 90 },
    ]).measured,
    false,
  );
  assert.equal(
    frustumBandMeans(image, [{ split: 100, firstRowNearer: 121 }]).measured,
    false,
  );
  assert.equal(
    frustumBandMeans(image, [{ split: 100, firstRowNearer: 1.5 }]).measured,
    false,
  );
  assert.equal(
    frustumBandMeans(image, [{ firstRowNearer: 40 }]).measured,
    false,
  );
});

test("MUTANT: frustumBandMeans that does not sort by split reads the bands of an out-of-order list wrong", async () => {
  const mutant = await importMutated(MODULE_PATH, [
    ["ordered.sort((p, q) => p.split - q.split);", ""],
  ]);
  const image = rowFrame(120, () => 90);
  const crossings = [
    { split: 1e5, firstRowNearer: 40 },
    { split: 100, firstRowNearer: 100 },
  ];
  assert.equal(frustumBandMeans(image, crossings).measured, true);
  assert.equal(mutant.frustumBandMeans(image, crossings).measured, false);
});

test("altitudeAgreement: a pair's label is carried into its row, and a pair without one adds no key", () => {
  const image = columnImage();
  const [row] = altitudeAgreement(
    [
      {
        altitudeMeters: 40,
        label: "default-40",
        defaultImage: image,
        depthTestImage: image,
      },
    ],
    { maxMeanAbsDelta: 2 },
  ).rows;
  assert.equal(row.label, "default-40");
  const [plain] = altitudeAgreement(
    [{ altitudeMeters: 40, defaultImage: image, depthTestImage: image }],
    { maxMeanAbsDelta: 2 },
  ).rows;
  assert.equal(Object.hasOwn(plain, "label"), false);
});
