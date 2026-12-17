// water-capture-reads.spec.mjs - which water proof verdicts read a steady page's captures, and the band a second capture is judged by.
// @purpose Pin the second capture's reach and band (lib/water-settle.mjs `captureStabilityStop`, `WATER_STEADY_BAND`; lib/landing-water-proof-verdicts.mjs `loadCapture`): one table of every water proof verdict kind and the captures it reads (`READS`), asserted by one sweep over a run of every steady proof cell and the frozen-clock cell (with one page's captures moved between their two captures, every verdict that reads that page's pixels is NOT RUN `capture-not-settled` naming its capture, and every other verdict reads exactly as with nothing moved; every verdict has one row and every row a verdict); and the steady band against the shapes of the banked pairs (one sparkling pixel and two twinkling pixels steady, the fade's smallest banked pair moved, the limit's edge, the references keeping their repeat band, a banked row judged by the band of the code that reads it).
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.

import assert from "node:assert/strict";
import test from "node:test";

import { LANDING_CELLS } from "./lib/landing-cell-table.mjs";
import { WATER_PROOF_CELLS } from "./lib/landing-water-proof-cells.mjs";
import { waterProofReadings } from "./lib/landing-water-proof-verdicts.mjs";
import { WATER_SEQUENCE_CELLS } from "./lib/landing-water-sequence-cells.mjs";
import {
  WATER_STABILITY,
  WATER_STEADY_BAND,
  captureStabilityStop,
  secondCaptureApplies,
  stabilityOf,
} from "./lib/water-settle.mjs";

// ---------------------------------------------------------------------------
// The table: every water proof verdict kind, and the pages whose captures it reads ([] reads none).
// ---------------------------------------------------------------------------

const pairOf = (list, prefix, name) =>
  list.find((pair) => `${prefix}${pair.name}` === name);
/** A relief land verdict reads its own land pair and every control page of the cell. */
const reliefLand = (proof, pair) => [
  pair.landPage,
  ...proof.pairs.flatMap((p) => [p.landOffPage, p.seaPage, p.seaOffPage]),
];
const READS = Object.freeze([
  ["lid-red", ({ proof }) => [proof.redPage]],
  ["red", ({ page }) => [page]],
  ["seabed-drawn", ({ proof }) => [proof.redPage, proof.plainPage]],
  [
    "lamp-stable-<pair>",
    ({ proof, name }) => {
      const pair = pairOf(proof.pairs, "lamp-stable-", name);
      return [pair.onPage, pair.offPage];
    },
  ],
  ["globe-drawn", ({ proof }) => [proof.controlPage]],
  ["globe-independence-red", ({ proof }) => [proof.redPage, proof.controlPage]],
  [
    "globe-independence-<pair>",
    ({ proof, name }) => {
      const pair = pairOf(proof.pairs, "globe-independence-", name);
      return [pair.shownPage, pair.hiddenPage, proof.controlPage];
    },
  ],
  [
    "column-<group or twin>",
    ({ proof, name }) => {
      const twin = pairOf(proof.twins ?? [], "column-", name);
      if (twin !== undefined) {
        return twin.pairs.flatMap((pair) => [pair.logPage, pair.noLogPage]);
      }
      const group = pairOf(proof.groups, "column-", name);
      return group.pairs.flatMap((pair) => [
        pair.defaultPage,
        pair.depthTestPage,
      ]);
    },
  ],
  [
    "relief-globe-drawn-<pair>",
    ({ proof, name }) => [
      pairOf(proof.pairs, "relief-globe-drawn-", name).landOffPage,
    ],
  ],
  [
    "relief-ocean-drawn-<pair>",
    ({ proof, name }) => {
      const pair = pairOf(proof.pairs, "relief-ocean-drawn-", name);
      return [pair.seaPage, pair.seaOffPage];
    },
  ],
  [
    "relief-agree-<pair>",
    ({ proof, name }) =>
      reliefLand(proof, pairOf(proof.pairs, "relief-agree-", name)),
  ],
  [
    "relief-red-<pair>",
    ({ proof, name }) =>
      reliefLand(proof, pairOf(proof.pairs, "relief-red-", name)),
  ],
  ["ocean-every-frame", () => []],
  ["rebase-cascades", () => []],
  ["foam-continuous", () => []],
  ["hs-ratio", () => []],
  ["dive-gate-path", () => []],
  ["geoid-receipt", () => []],
  ["frozen-clock-no-ocean-pass", () => []],
]);
const patternOf = (kind) =>
  new RegExp(
    `^${kind
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/<[^>]+>/, "(?!red$).+")}$`,
  );
/** The table row of a verdict id, and the pages it reads; a verdict with no row, or two, fails. */
function readsOf(id) {
  const parts = id.split(":");
  const name = parts[parts.length - 1];
  const rows = READS.filter(([kind]) => patternOf(kind).test(name));
  assert.equal(rows.length, 1, `[reads] ${id}: ${rows.length} table rows`);
  const [cellId] = parts;
  const proof = WATER_PROOF_CELLS[cellId]?.proof ?? null;
  return {
    kind: rows[0][0],
    pages: rows[0][1]({ proof, name, page: parts[2] }),
  };
}

// ---------------------------------------------------------------------------
// One run of every steady proof cell: records as the probe writes them, every capture with its second capture's row.
// ---------------------------------------------------------------------------

const W = 32;
const H = 18;
const RECEIPT_OK = Object.freeze({
  available: true,
  gridLoaded: true,
  gridMeters: -103.53,
  facadeMeters: -103.51,
  deltaGridM: 0.02,
  deltaFacadeM: 0.04,
  withinTolerance: true,
});
const DIVE_GATE = Object.freeze({
  step: {
    lateral: {
      steps: [
        {
          label: "sea",
          globeHeightWindow: { relativeTo: "geoid", min: -5, max: 5 },
        },
        { label: "bluff-a" },
      ],
    },
  },
  record: null,
  outcome: {
    readable: true,
    receipt: {
      lateral: [
        { label: "sea", gate: "allow", globeHeight: -103.43 },
        { label: "bluff-a", gate: "refuse", globeHeight: -83.53 },
      ],
    },
  },
  expected: "refuse",
  expectedPath: ["allow", "refuse"],
  frames: null,
});
const row = (name, changedPx) => ({
  name,
  again: `${name}-stable`,
  gapMs: 520,
  frames: 30,
  stable: changedPx === 0,
  changedPx,
  maxDelta: changedPx === 0 ? 1 : 40,
  totalPx: W * H,
  tolerance: 1,
});
const STEPS = ["O", "e1", "e2"];

function pageRecord(cellId, pageName, extra = {}) {
  const base = `${cellId}-webgpu-run1-${pageName}`;
  const capture = (name) => ({
    name,
    path: `${name}.png`,
    width: W,
    height: H,
  });
  const steps = STEPS.map((label, index) => ({
    label,
    offset: { east: index * 10 },
    capture: capture(`${base}-${label}`),
  }));
  return {
    run: 1,
    cell: cellId,
    rig: `rig-of-${cellId}`,
    kind: "capture",
    renderer: "webgpu",
    page: pageName,
    notRun: null,
    stage: {
      notApplied: [],
      dials: {},
      waterSettle: { applies: true },
      syntheticTerrain: { bakedAt: { lon: 78, lat: 2, geoidMeters: -103.53 } },
    },
    capture: capture(base),
    cameraSteps: { mode: "steps", steps },
    captureStability: [base, ...steps.map((step) => step.capture.name)].map(
      (name) => row(name, 0),
    ),
    fftCore: { available: true, boundaryRow: 2 },
    geoidReceipt: RECEIPT_OK,
    ...extra,
  };
}

function judgedRun() {
  const run = [];
  for (const [cellId, cell] of Object.entries(WATER_PROOF_CELLS)) {
    if (!cell.proof && !cell.geoidReceipt) {
      continue;
    }
    for (const pageName of Object.keys(cell.variants ?? { scene: null })) {
      run.push(
        pageRecord(
          cellId,
          pageName,
          cellId.startsWith("E-DG-")
            ? { kind: "dive-gate", diveGate: DIVE_GATE }
            : {},
        ),
      );
    }
  }
  const ifft = LANDING_CELLS["E-FFT-ifft"];
  for (const pageName of Object.keys(ifft.variants)) {
    const profile = (names) => ({
      enabled: true,
      frameAvgMs: 2,
      frameCount: 30,
      passes: Object.fromEntries(names.map((n) => [n, { avgMs: 0.3 }])),
    });
    run.push(
      pageRecord("E-FFT-ifft", pageName, {
        perf: {
          clockStepSeconds: 1 / 60,
          passCost: profile([ifft.perfPass, "Globe"]),
          frozenPassCost: profile(["Globe"]),
        },
        oceanSkip: { available: true, hasSkip: true },
      }),
    );
  }
  return run;
}

/** Sea everywhere, the globe cell's force-red control all red (its positive control). */
const image = (rgb) => {
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data.set([...rgb, 255], i * 4);
  }
  return { width: W, height: H, data };
};
const SEA = image([20, 60, 120]);
const RED = image([255, 0, 0]);
const CONTROL = `-run1-${WATER_PROOF_CELLS["E-FFT-nadir-globe"].proof.controlPage}`;
const readImage = (file) => (String(file).includes(CONTROL) ? RED : SEA);

const movedPage = (record) => ({
  ...record,
  captureStability: record.captureStability.map((r) => row(r.name, W * H)),
});
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("[reads] one table of every water proof verdict kind and the captures it reads: a moved page stops exactly the verdicts that read its pixels; every other verdict reads as if nothing moved", (t) => {
  const run = judgedRun();
  const control = waterProofReadings(run, { readImage }).verdicts;
  const ids = control.map((v) => v.id);
  assert.equal(new Set(ids).size, ids.length, "[reads] one verdict per id");
  const byId = new Map(control.map((v) => [v.id, v]));
  // Every verdict has one row, and every row a verdict of the run.
  const kinds = new Set(control.map((v) => readsOf(v.id).kind));
  assert.deepEqual(
    [...kinds].sort(),
    READS.map(([kind]) => kind).sort(),
    "[reads] the table's rows and the run's verdicts",
  );
  for (const v of control) {
    assert.doesNotMatch(
      v.reason ?? "",
      /capture-not-settled/,
      `[reads] ${v.id}: nothing moved`,
    );
  }
  const stoppedIds = new Set();
  for (const [index, record] of run.entries()) {
    const pages = run.map((other, i) =>
      i === index ? movedPage(other) : other,
    );
    const result = waterProofReadings(pages, { readImage }).verdicts;
    assert.deepEqual(result.map((v) => v.id).sort(), [...ids].sort());
    const named = new RegExp(
      `capture-not-settled: the capture "${escapeRe(`${record.cell}-webgpu-run1-${record.page}`)}(-(${STEPS.join("|")}))?"`,
    );
    for (const v of result) {
      const [cellId] = v.id.split(":");
      const reads =
        cellId === record.cell && readsOf(v.id).pages.includes(record.page);
      if (reads) {
        assert.equal(
          v.notRun,
          true,
          `[reads] ${v.id} reads page ${record.page}: ${JSON.stringify(v)}`,
        );
        assert.match(
          v.reason,
          named,
          `[reads] ${v.id}: the reason names the moved capture`,
        );
        stoppedIds.add(v.id);
      } else {
        assert.deepEqual(
          v,
          byId.get(v.id),
          `[reads] ${v.id} does not read page ${record.page} of ${record.cell}`,
        );
      }
    }
  }
  // Every verdict that reads a capture was stopped by one; every one that reads none never was.
  const readers = ids.filter((id) => readsOf(id).pages.length > 0);
  assert.deepEqual(
    [...stoppedIds].sort(),
    readers.sort(),
    "[reads] the capture readers",
  );
  assert.ok(readers.length > 0 && readers.length < ids.length);
  t.diagnostic(
    `${ids.length} verdicts over ${run.length} pages; ${readers.length} read captures, ${ids.length - readers.length} read none`,
  );
});

test("[reads] the frame-sequence cells take no second capture: their references keep the repeat band (reference-not-settled)", () => {
  const rig = { dials: { waterSimulationEpoch: "2026-06-21T21:00:00Z" } };
  const record = { stage: { waterSettle: { applies: true } } };
  assert.ok(Object.keys(WATER_SEQUENCE_CELLS).length > 0);
  for (const cell of Object.values(WATER_SEQUENCE_CELLS)) {
    assert.equal(cell.kind, "frame-sequence");
    assert.equal(secondCaptureApplies({ rig, record, kind: cell.kind }), false);
  }
  assert.equal(secondCaptureApplies({ rig, record, kind: "capture" }), true);
  assert.equal(
    secondCaptureApplies({ rig, record, kind: "camera-steps" }),
    true,
  );
});

// ---------------------------------------------------------------------------
// The steady band, on the shapes of the banked pairs (1280 x 720 frames).
// ---------------------------------------------------------------------------

const FW = 1280;
const FH = 720;
/** A grey frame, and its copy with `count` pixels `delta` levels brighter (from the top-left). */
function pairWith(count, delta) {
  const first = new Uint8Array(FW * FH * 4).fill(100);
  const second = new Uint8Array(first);
  for (let i = 0; i < count; i += 1) {
    second[i * 4] = 100 + delta;
  }
  return [
    { width: FW, height: FH, data: first },
    { width: FW, height: FH, data: second },
  ];
}

test("[band] the steady band: a tolerance of 1 level and 0.001 % of the frame (9 px of 1280 x 720); the references keep 0 px", () => {
  assert.deepEqual(WATER_STEADY_BAND, {
    gapMs: 500,
    tolerance: 1,
    maxChangedShare: 0.00001,
  });
  assert.deepEqual(WATER_STABILITY, {
    gapMs: 500,
    tolerance: 1,
    maxChangedPx: 0,
  });
  const steady = (count, delta) =>
    stabilityOf(...pairWith(count, delta), WATER_STEADY_BAND);
  // Tonight's steady pages: the sparkle at one screen pixel (1 px, delta 2); E-FFT-column BEFORE (2 px, deltas to 3).
  assert.deepEqual(steady(1, 2), {
    stable: true,
    changedPx: 1,
    maxDelta: 2,
    totalPx: FW * FH,
    tolerance: 1,
  });
  assert.equal(steady(2, 3).stable, true);
  // The limit's edge, and a whole frame within 1 level.
  assert.equal(steady(9, 9).stable, true);
  assert.equal(steady(10, 9).stable, false);
  assert.equal(steady(FW * FH, 1).stable, true);
  // The banked pairs at the fade's tail: 59 px beyond 1 (max delta 2) at 0.26 % of the blend left, 186 at 0.31 %.
  assert.equal(steady(59, 2).stable, false);
  assert.equal(steady(186, 2).stable, false);
  // A reference pair keeps the repeat band: one pixel two levels off is moved.
  assert.equal(stabilityOf(...pairWith(1, 2)).stable, false);
});

test("[band] a banked row is judged by the band of the code that reads it, from its pixel counts and the frame's size", () => {
  const capture = {
    name: "cell-page",
    path: "cell-page.png",
    width: FW,
    height: FH,
  };
  const record = (over) => ({
    capture,
    captureStability: [
      {
        name: "cell-page",
        again: "cell-page-stable",
        gapMs: 515,
        frames: 30,
        ...over,
      },
    ],
  });
  // As the sitting banked them: `stable: false` under the old 0 px band, no totalPx, no tolerance (counted beyond 1).
  assert.equal(
    captureStabilityStop(
      record({ stable: false, changedPx: 2, maxDelta: 3 }),
      capture,
    ),
    null,
  );
  assert.equal(
    captureStabilityStop(
      record({ stable: false, changedPx: 9, maxDelta: 4 }),
      capture,
    ),
    null,
  );
  assert.match(
    captureStabilityStop(
      record({ stable: false, changedPx: 1347, maxDelta: 4 }),
      capture,
    ),
    /^capture-not-settled: the capture "cell-page" and its second capture 515 ms later differ \(1347 px beyond 1, max delta 4; the steady band allows 9 of 921600 px\)$/,
  );
  // A row that says stable but counts beyond the band is moved: the counts are judged, not the word.
  assert.match(
    captureStabilityStop(
      record({ stable: true, changedPx: 10, maxDelta: 2 }),
      capture,
    ),
    /^capture-not-settled/,
  );
  // Not compared, under the gap, counted at another tolerance, or with no frame size: moved unless 0 px.
  assert.match(
    captureStabilityStop(
      record({
        stable: false,
        changedPx: null,
        maxDelta: null,
        reason: "the frames differ in size",
      }),
      capture,
    ),
    /the frames differ in size/,
  );
  assert.match(
    captureStabilityStop(
      record({ stable: true, changedPx: 0, maxDelta: 0, gapMs: 499 }),
      capture,
    ),
    /under the 500 ms gap/,
  );
  assert.match(
    captureStabilityStop(
      record({ stable: true, changedPx: 3, maxDelta: 4, tolerance: 2 }),
      capture,
    ),
    /counted beyond 2, not 1/,
  );
  const sizeless = { name: "cell-page", path: "cell-page.png" };
  const bare = {
    captureStability: [
      { name: "cell-page", gapMs: 515, changedPx: 1, maxDelta: 2 },
    ],
  };
  assert.match(captureStabilityStop(bare, sizeless), /allows 0 of \? px/);
  assert.equal(
    captureStabilityStop(
      {
        captureStability: [
          { name: "cell-page", gapMs: 515, changedPx: 0, maxDelta: 1 },
        ],
      },
      sizeless,
    ),
    null,
  );
  // Only the rows of the capture asked about; with none asked, any row of the page.
  const two = {
    capture,
    captureStability: [
      record({ changedPx: 0 }).captureStability[0],
      { name: "other", gapMs: 515, changedPx: 900 },
    ],
  };
  assert.equal(captureStabilityStop(two, capture), null);
  assert.match(captureStabilityStop(two), /the capture "other"/);
});
