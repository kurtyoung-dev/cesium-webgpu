// water-line-census-components.spec.mjs — behaviour spec for the connected-component filter of the water line census.
// @purpose Pin `lineCensus({minComponentPx})`: a long thin connected line survives while isolated pixels drop out, 8-connectivity, region scope, input validation, and the recorded measurements on the archived round-1 frames, each with an inertness mutant.
// @status ACTIVE
// @module Tools/visual-regression/water-line-census-components.spec.mjs
// Runner home: test-visual-regression-node
//
// Run: node --test Tools/visual-regression/water-line-census-components.spec.mjs
//
// The expected counts of the synthetic cases are laid out here by construction
// (a 40-pixel line, 30 isolated pixels) and the component grouping is
// re-derived by a union-find written in this file, never read back from the
// module. The real-frame cases decode the archived round-1 captures read-only
// and skip with a message when the archive is absent.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";
import {
  LINE_CENSUS_CALIBRATION,
  lineCensus,
} from "./lib/metrics/water-proof-metrics.mjs";
import { readPng } from "../lib/png-decode.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.join(
  HERE,
  "lib",
  "metrics",
  "water-proof-metrics.mjs",
);

const CAL = LINE_CENSUS_CALIBRATION;
const TIP_PATHS = CAL.tipFrames.map((name) => `${CAL.archiveRoot}/${name}`);
const ARCHIVE_PRESENT = TIP_PATHS.every((p) => fs.existsSync(p));
const SKIP_REAL = ARCHIVE_PRESENT
  ? false
  : `archived round-1 TIP frames absent under ${CAL.archiveRoot}`;

// ---------------------------------------------------------------------------
// Synthetic images
// ---------------------------------------------------------------------------

const NAVY = [10, 20, 60]; // b - g = 40
const LINE = [10, 20, 72]; // b - g = 52, 12 above the field

/**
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

/** Row 30, x 10..49: a 40-pixel horizontal 1-px line. */
function inLine(x, y) {
  return y === 30 && x >= 10 && x <= 49;
}

/** 30 isolated pixels: x = 6, 12, ..., 60 on rows 8, 48 and 58 (each 6 apart). */
function isIsolated(x, y) {
  return (y === 8 || y === 48 || y === 58) && x >= 6 && x <= 60 && x % 6 === 0;
}

const LINE_AND_NOISE = makeImage(64, 64, (x, y) =>
  inLine(x, y) || isIsolated(x, y) ? LINE : NAVY,
);
const NOISE_ONLY = makeImage(64, 64, (x, y) =>
  isIsolated(x, y) ? LINE : NAVY,
);

/** Diagonal 1-px line, 30 pixels: (10 + i, 10 + i). */
const DIAGONAL = makeImage(64, 64, (x, y) =>
  x === y && x >= 10 && x < 40 ? LINE : NAVY,
);

/**
 * Independent reference: the high-pass hits of the whole image (naive box,
 * centre excluded, clamped to the image), grouped by union-find over the 8
 * neighbours, kept when the group has at least `minComponentPx` members.
 */
function referenceComponents(
  image,
  { region = null, radius = 2, threshold = 6, minComponentPx = 1 } = {},
) {
  const { width, height, data } = image;
  const r = region ?? { x0: 0, y0: 0, x1: width, y1: height };
  const q = (x, y) =>
    data[(y * width + x) * 4 + 2] - data[(y * width + x) * 4 + 1];
  const hit = new Set();
  for (let y = r.y0; y < r.y1; y++) {
    for (let x = r.x0; x < r.x1; x++) {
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
          sum += q(xx, yy);
          count++;
        }
      }
      if (q(x, y) - sum / count >= threshold) hit.add(y * width + x);
    }
  }
  const parent = new Map();
  for (const key of hit) parent.set(key, key);
  const find = (key) => {
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root);
    return root;
  };
  for (const key of hit) {
    const x = key % width;
    const y = (key - x) / width;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const other = (y + dy) * width + (x + dx);
        if ((dx !== 0 || dy !== 0) && hit.has(other)) {
          parent.set(find(key), find(other));
        }
      }
    }
  }
  const sizes = new Map();
  for (const key of hit) {
    const root = find(key);
    sizes.set(root, (sizes.get(root) ?? 0) + 1);
  }
  const kept = [...sizes.values()].filter((size) => size >= minComponentPx);
  return {
    linePx: kept.reduce((a, b) => a + b, 0),
    count: kept.length,
    largest: kept.length > 0 ? Math.max(...kept) : 0,
  };
}

// ---------------------------------------------------------------------------
// Synthetic behaviour
// ---------------------------------------------------------------------------

test("lineCensus minComponentPx: a 40-pixel line plus 30 isolated pixels reads 70 at 1 and 40 at 16", () => {
  const all = lineCensus(LINE_AND_NOISE, {});
  assert.equal(all.linePx, 70);
  assert.deepEqual(all.components, { count: 31, largest: 40 });
  const filtered = lineCensus(LINE_AND_NOISE, { minComponentPx: 16 });
  assert.equal(filtered.linePx, 40);
  assert.deepEqual(filtered.components, { count: 1, largest: 40 });
  assert.deepEqual(filtered.bbox, { x0: 10, y0: 30, x1: 50, y1: 31 });
  assert.equal(filtered.fraction, 40 / (64 * 64));
});

test("lineCensus minComponentPx: the default is 1 and equals the explicit 1", () => {
  assert.deepEqual(
    lineCensus(LINE_AND_NOISE, {}),
    lineCensus(LINE_AND_NOISE, { minComponentPx: 1 }),
  );
  assert.equal(lineCensus(LINE_AND_NOISE, {}).minComponentPx, 1);
});

test("lineCensus minComponentPx negative control: isolated pixels alone read 30 at 1 and 0 at 16", () => {
  assert.equal(lineCensus(NOISE_ONLY, {}).linePx, 30);
  const filtered = lineCensus(NOISE_ONLY, { minComponentPx: 16 });
  assert.equal(filtered.linePx, 0);
  assert.equal(filtered.bbox, null);
  assert.deepEqual(filtered.components, { count: 0, largest: 0 });
});

test("lineCensus minComponentPx: the line is kept at its own size and dropped one above", () => {
  assert.equal(lineCensus(LINE_AND_NOISE, { minComponentPx: 40 }).linePx, 40);
  assert.equal(lineCensus(LINE_AND_NOISE, { minComponentPx: 41 }).linePx, 0);
});

test("lineCensus minComponentPx: a diagonal line is one 8-connected component", () => {
  const result = lineCensus(DIAGONAL, { minComponentPx: 16 });
  assert.equal(result.linePx, 30);
  assert.deepEqual(result.components, { count: 1, largest: 30 });
});

test("lineCensus minComponentPx: components are formed over the region's line pixels only", () => {
  // The region cuts the 40-pixel line to its 10 pixels at x 10..19.
  const region = { x0: 0, y0: 20, x1: 20, y1: 40 };
  const cut = lineCensus(LINE_AND_NOISE, { region, minComponentPx: 1 });
  assert.equal(cut.linePx, 10);
  assert.equal(
    lineCensus(LINE_AND_NOISE, { region, minComponentPx: 16 }).linePx,
    0,
  );
});

test("lineCensus minComponentPx: the module agrees with the union-find reference on a noisy frame", () => {
  let seed = 7;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const image = makeImage(80, 60, (x, y) => {
    const noiseG = Math.floor(next() * 5);
    const noiseB = Math.floor(next() * 5);
    const bump = y === 30 && x >= 5 && x < 70 ? 10 : 0;
    return [10, 20 + noiseG, 60 + noiseB + bump];
  });
  for (const options of [
    { threshold: 4, minComponentPx: 1 },
    { threshold: 4, minComponentPx: 8 },
    { threshold: 4, minComponentPx: 16 },
    { threshold: 6, minComponentPx: 30 },
    { radius: 1, threshold: 4, minComponentPx: 12 },
  ]) {
    const expected = referenceComponents(image, options);
    const actual = lineCensus(image, options);
    assert.equal(actual.linePx, expected.linePx, JSON.stringify(options));
    assert.equal(
      actual.components.count,
      expected.count,
      JSON.stringify(options),
    );
    assert.equal(
      actual.components.largest,
      expected.largest,
      JSON.stringify(options),
    );
  }
  // The filter bites on this frame: more pixels at 1 than at 30.
  assert.ok(
    lineCensus(image, { threshold: 4, minComponentPx: 1 }).linePx >
      lineCensus(image, { threshold: 4, minComponentPx: 30 }).linePx,
  );
});

test("lineCensus minComponentPx: a value that is not an integer of at least 1 is a caller error", () => {
  for (const bad of [0, -3, 1.5]) {
    assert.throws(
      () => lineCensus(LINE_AND_NOISE, { minComponentPx: bad }),
      TypeError,
      String(bad),
    );
  }
  assert.throws(
    () => lineCensus(LINE_AND_NOISE, { minComponentPx: NaN }),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// Inertness mutants (synthetic)
// ---------------------------------------------------------------------------

test("mutant: the component size filter unreachable keeps the 30 isolated pixels", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["if (size >= minComponentPx) {", "if (true || size >= minComponentPx) {"],
  ]);
  assert.equal(lineCensus(LINE_AND_NOISE, { minComponentPx: 16 }).linePx, 40);
  assert.equal(
    mutated.lineCensus(LINE_AND_NOISE, { minComponentPx: 16 }).linePx,
    70,
  );
  assert.equal(
    mutated.lineCensus(NOISE_ONLY, { minComponentPx: 16 }).linePx,
    30,
  );
});

test("mutant: 4-connectivity splits the diagonal line and drops it at 16", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "const nx = px + dx;",
      "const nx = px + dx;\n            if (dx !== 0 && dy !== 0) continue;",
    ],
  ]);
  assert.equal(lineCensus(DIAGONAL, { minComponentPx: 16 }).linePx, 30);
  assert.equal(mutated.lineCensus(DIAGONAL, { minComponentPx: 16 }).linePx, 0);
  assert.equal(
    mutated.lineCensus(LINE_AND_NOISE, { minComponentPx: 16 }).linePx,
    40,
  );
});

// ---------------------------------------------------------------------------
// Real round-1 frames (read-only): the recorded measurement
// ---------------------------------------------------------------------------

let tipFrames = null;
function loadTipFrames() {
  tipFrames ??= TIP_PATHS.map((p) => readPng(p));
  return tipFrames;
}

const cal = (key, threshold, minComponentPx) =>
  CAL.rows.find(
    (row) =>
      row.threshold === threshold && row.minComponentPx === minComponentPx,
  )[key];

test(
  "calibration record: the stored counts reproduce on the four TIP frames",
  { skip: SKIP_REAL },
  (t) => {
    const frames = loadTipFrames();
    assert.equal(frames.length, 4);
    for (const row of CAL.rows) {
      for (const key of ["strip", "whole", "above", "sea"]) {
        const live = frames.map(
          (image) =>
            lineCensus(image, {
              region: CAL.regions[key],
              threshold: row.threshold,
              minComponentPx: row.minComponentPx,
            }).linePx,
        );
        assert.deepEqual(
          live,
          row[key],
          `${key} threshold ${row.threshold} minComponentPx ${row.minComponentPx}`,
        );
      }
    }
    t.diagnostic(
      `reproduced ${CAL.rows.length} recorded settings x 4 regions x 4 frames`,
    );
  },
);

test(
  "round-1 negative control: the census at threshold 6 catches the lattice on all four TIP frames at 1 and at 64",
  { skip: SKIP_REAL },
  () => {
    for (const image of loadTipFrames()) {
      const strip1 = lineCensus(image, { region: CAL.regions.strip });
      assert.ok(strip1.linePx >= 100, `strip linePx ${strip1.linePx}`);
      const strip64 = lineCensus(image, {
        region: CAL.regions.strip,
        minComponentPx: 64,
      });
      assert.ok(strip64.linePx > 0, `strip linePx at 64: ${strip64.linePx}`);
    }
  },
);

test(
  "the recorded finding: no recorded setting reads the y 0-320 control 0 on all four TIP frames",
  { skip: SKIP_REAL },
  () => {
    for (const row of CAL.rows) {
      assert.ok(
        Math.max(...row.above) > 0,
        `threshold ${row.threshold} minComponentPx ${row.minComponentPx} zeroes the control: ${row.above}`,
      );
    }
    // What the control holds at the strictest recorded setting is the horizon band.
    const frames = loadTipFrames();
    const horizon = frames.map(
      (image) =>
        lineCensus(image, {
          region: { x0: 0, y0: 100, x1: 1280, y1: 130 },
          threshold: 8,
          minComponentPx: 64,
        }).linePx,
    );
    assert.ok(
      horizon.every((px) => px >= 2300),
      `horizon band linePx ${horizon}`,
    );
  },
);

test(
  "the far sea (y 130-320) reads 0 only from minComponentPx 135 at threshold 6, where the lattice strip also reads 0",
  { skip: SKIP_REAL },
  () => {
    for (const image of loadTipFrames()) {
      const at = (minComponentPx, region) =>
        lineCensus(image, { region, minComponentPx }).linePx;
      assert.equal(at(135, CAL.regions.sea), 0);
      assert.ok(at(133, CAL.regions.sea) > 0);
      assert.equal(at(135, CAL.regions.strip), 0);
    }
    assert.equal(CAL.chosen, null);
  },
);

test(
  "mutant: the component filter unreachable leaves the far sea reading > 0 at the setting that zeroes it",
  { skip: SKIP_REAL },
  async () => {
    const mutated = await importMutated(MODULE_PATH, [
      [
        "if (size >= minComponentPx) {",
        "if (true || size >= minComponentPx) {",
      ],
    ]);
    const image = loadTipFrames()[0];
    const options = { region: CAL.regions.sea, minComponentPx: 135 };
    assert.equal(lineCensus(image, options).linePx, 0);
    assert.equal(
      mutated.lineCensus(image, options).linePx,
      cal("sea", 6, 1)[0],
    );
  },
);
