// landing-water-proof-sequence.spec.mjs - the frame-sequence proof kind on made sequences, and the frame-sequence cells.
// @purpose Pin lib/landing-water-proof-sequence.mjs through the verdict entry (`waterProofReadings`, lib/landing-water-proof-verdicts.mjs, with a test cell and frames made in memory by fixtures/water-sequence-frames-support.mjs): a clean sequence PASSES; the D2 pattern in one frame FAILS; a frame lidded while pipelines were pending FAILS; a sequence whose every frame after the change is unclassified is NOT RUN; a kept frame after a lidded one, a sequence never lidded, a strict kept phase with a debug-coloured column and the ocean off the globe-hidden frame FAIL, the ocean judged on the settled frames by default; references that do not separate, a change that did not apply and an unreadable frame are NOT RUN; and lib/landing-water-sequence-cells.mjs (every E-SEQ page plans on its rig and stages, every page a proof reads is a page of its cell, every reference carries the direct check, the overlay cell runs both wireframe overlays and allows no line pixel, F1 names its console line and its land controls, E3's cold page reads its head). The settle, the debug-view paths, the line verdict and the head: landing-water-sequence-paths.spec.mjs.
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.
//
// THE FRAMES: fixtures/water-sequence-frames-support.mjs (48 x 32 frames of
// one colour; a sequence frame is settled unless its row says otherwise).

import assert from "node:assert/strict";
import test from "node:test";

import { planLandingCells, rigForPage } from "./lib/landing-cell-table.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  DEBUG_REFUSAL_LINE,
  KEPT,
  LIDDED,
  UNCLASSIFIED,
  classifyColumnFrame,
  orderVerdictOf,
} from "./lib/landing-water-proof-sequence.mjs";
import { waterProofReadings } from "./lib/landing-water-proof-verdicts.mjs";
import {
  COLUMN_READING,
  SEQUENCE_RIG,
  WATER_SEQUENCE_CELLS,
} from "./lib/landing-water-sequence-cells.mjs";
import { WATER_PROOF_CELLS } from "./lib/landing-water-proof-cells.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";
import {
  COLUMN_REFS,
  IMAGES,
  CELL,
  REF_PAGES,
  refPage,
  seqPage,
  change,
  judge,
  byId,
  assertPass,
  assertFail,
  assertNotRun,
  f1Column,
  F1_CHANGES,
  SEQUENCES,
  f1Run,
} from "./fixtures/water-sequence-frames-support.mjs";

// ---------------------------------------------------------------------------
// The four cases the round names, and the rest of the rules
// ---------------------------------------------------------------------------

test("[case:clean] a clean sequence passes every check, provisional", () => {
  const result = judge(SEQUENCES, f1Run());
  for (const [page, check] of [
    ["col", "seq-order"],
    ["col", "seq-pattern"],
    ["wat", "seq-pattern"],
    ["wat", "seq-ocean"],
  ]) {
    const v = byId(result, page, check);
    assertPass(v, "[rule:clean]");
    assert.equal(v.provisional, true);
  }
  const rows = result.readings.find(
    (r) => r.id === `${CELL}:webgpu:col:run0:frames`,
  ).rows;
  assert.deepEqual(
    rows.map((r) => r.cls),
    [LIDDED, LIDDED, KEPT, KEPT, KEPT, LIDDED, LIDDED],
    "[rule:classify] the column's classes",
  );
  const window = result.readings.find(
    (r) => r.id === `${CELL}:webgpu:col:run0:window`,
  );
  assert.equal(window.from, "off");
  assert.equal(window.frames, 0);
  assert.equal(window.milliseconds, 0);
});

test("[case:pattern-one-frame] the D2 pattern in one frame fails the pattern check, naming the frame", () => {
  const result = judge(SEQUENCES, f1Run({ water: { 3: "PATTERN" } }));
  const v = byId(result, "wat", "seq-pattern");
  assertFail(
    v,
    /D2 pattern shows in 1 frame\(s\): 3 \(\+192 line px\)/,
    "[rule:pattern]",
  );
  assert.deepEqual(v.frames, [3]);
  // The pattern frame stays inside the ocean's limit: only the pattern check sees it.
  assertPass(byId(result, "wat", "seq-ocean"), "[rule:pattern] ocean");
  // On the column too, against the class's own reference.
  const col = judge(SEQUENCES, f1Run({ column: { 3: "PATTERN" } }));
  assertFail(
    byId(col, "col", "seq-pattern"),
    /frame\(s\): 3/,
    "[rule:pattern] column",
  );
});

test("[case:lidded-while-fallback] a frame lidded while pipelines were pending fails a kept-then-lidded phase", () => {
  const sequences = [
    {
      page: "e3",
      pose: "column",
      ...COLUMN_REFS,
      phases: [{ after: "flip", until: null, expect: "kept-then-lidded" }],
    },
  ];
  const pages = (third) => [
    ...REF_PAGES,
    seqPage(
      "e3",
      [
        ["BODY", [], 0, 0],
        ["BODY", ["flip"], 3, 2],
        ["BODY", ["flip"], 2, 1],
        third,
        ["SEABED", ["flip"], 0, 0],
      ],
      { changes: [change("flip", 1)] },
    ),
  ];
  const failing = judge(sequences, pages(["SEABED", ["flip"], 1, 0]));
  assertFail(
    byId(failing, "e3", "seq-order"),
    /frame 3 lidded while 1 pipelines were pending \(a fallback may still draw\)/,
    "[rule:pending]",
  );
  const passing = judge(sequences, pages(["SEABED", ["flip"], 0, 0]));
  assertPass(byId(passing, "e3", "seq-order"), "[rule:pending] control");
  const window = passing.readings.find(
    (r) => r.id === `${CELL}:webgpu:e3:run0:window`,
  );
  assert.equal(window.firstLiddedFrame, 3);
  assert.equal(window.frames, 2);
  assert.equal(window.milliseconds, 32);
});

test("[case:all-unclassified] a sequence whose every frame after the change is unclassified is NOT RUN, never a pass", () => {
  const sequences = [
    {
      page: "e3",
      pose: "column",
      ...COLUMN_REFS,
      phases: [{ after: "flip", until: null, expect: "kept-then-lidded" }],
    },
  ];
  const result = judge(sequences, [
    ...REF_PAGES,
    seqPage(
      "e3",
      [["SEABED"], ["GREY", ["flip"]], ["GREY", ["flip"]], ["DEBUG", ["flip"]]],
      { changes: [change("flip", 1)] },
    ),
  ]);
  assertNotRun(
    byId(result, "e3", "seq-order"),
    /phase flip\.\.end has no settled classified frame/,
    "[rule:no-classified]",
  );
});

test("[rule:order] a kept frame after a lidded one and a sequence never lidded fail kept-then-lidded", () => {
  const sequences = [
    {
      page: "e3",
      pose: "column",
      ...COLUMN_REFS,
      phases: [{ after: null, until: null, expect: "kept-then-lidded" }],
    },
  ];
  const back = judge(sequences, [
    ...REF_PAGES,
    seqPage("e3", [["BODY"], ["SEABED"], ["BODY"], ["SEABED"]]),
  ]);
  assertFail(
    byId(back, "e3", "seq-order"),
    /frame 2 kept after a lidded frame/,
    "[rule:kept-after-lidded]",
  );
  const never = judge(sequences, [
    ...REF_PAGES,
    seqPage("e3", [["BODY"], ["BODY"], ["GREY"]]),
  ]);
  assertFail(
    byId(never, "e3", "seq-order"),
    /the last classified frame is kept \(never lidded\)/,
    "[rule:never-lidded]",
  );
});

test("[rule:strict] a strict kept phase fails on a column like neither reference, and first-lidded fails on a kept frame", () => {
  const debug = judge(SEQUENCES, f1Run({ column: { 3: "DEBUG" } }));
  assertFail(
    byId(debug, "col", "seq-order"),
    /frame 3 unclassified/,
    "[rule:strict]",
  );
  const lidded = judge(SEQUENCES, f1Run({ column: { 4: "SEABED" } }));
  assertFail(byId(lidded, "col", "seq-order"), /frame 4 lidded/, "[rule:kept]");
  const notFirst = judge(SEQUENCES, f1Run({ column: { 5: "BODY" } }));
  assertFail(
    byId(notFirst, "col", "seq-order"),
    /the first classified frame \(5\) is kept/,
    "[rule:first-lidded]",
  );
});

test("[rule:separation] references that do not separate make the order NOT RUN", () => {
  const result = judge(SEQUENCES, [
    refPage("iso-col", "BODY"),
    refPage("lid-col", "NEAR_BODY"),
    refPage("iso-wat", "BODY"),
    seqPage("col", f1Column(), { changes: F1_CHANGES }),
    seqPage("wat", [["BODY"]]),
  ]);
  assertNotRun(
    byId(result, "col", "seq-order"),
    /differ by 1 over the column, not more than the limit 2/,
    "[rule:separation]",
  );
});

test("[rule:not-applied] a change that did not apply, a page that did not run and a missing reference make every check NOT RUN", () => {
  const notApplied = judge(SEQUENCES, [
    ...REF_PAGES,
    seqPage("col", f1Column(), {
      changes: F1_CHANGES,
      notApplied: ["on:debugShowTerrainLOD"],
    }),
    seqPage("wat", [["BODY"]], { notApplied: ["on:never-applied"] }),
  ]);
  for (const [page, check] of [
    ["col", "seq-order"],
    ["col", "seq-pattern"],
    ["wat", "seq-pattern"],
    ["wat", "seq-ocean"],
  ]) {
    assertNotRun(
      byId(notApplied, page, check),
      /a change of the sequence did not apply/,
      "[rule:not-applied]",
    );
  }
  const stopped = judge(SEQUENCES, [
    ...REF_PAGES,
    { ...seqPage("col", f1Column(), { changes: F1_CHANGES }), notRun: "boom" },
  ]);
  assertNotRun(
    byId(stopped, "col", "seq-order"),
    /did not run: boom/,
    "[rule:not-applied] stopped",
  );
  assertNotRun(
    byId(stopped, "wat", "seq-ocean"),
    /missing from the run/,
    "[rule:not-applied] missing",
  );
  const noRef = judge(SEQUENCES, [
    refPage("iso-col", "BODY"),
    refPage("iso-wat", "BODY"),
    seqPage("col", f1Column(), { changes: F1_CHANGES }),
  ]);
  assertNotRun(
    byId(noRef, "col", "seq-order"),
    /lidded reference page "lid-col"/,
    "[rule:not-applied] reference",
  );
  // A water or scene dial of the stage that did not apply: the verdict file's own gate.
  const dial = seqPage("wat", [["BODY"]]);
  dial.stage = { notApplied: ["logarithmicDepthBuffer"], dials: {} };
  const unapplied = judge(SEQUENCES, [...REF_PAGES, dial]);
  assertNotRun(
    byId(unapplied, "wat", "seq-ocean"),
    /water and scene dials did not apply/,
    "[rule:not-applied] stage",
  );
});

test("[rule:ocean] the ocean over open water off the globe-hidden frame fails; the default scope judges only the settled frames", () => {
  const sequences = (scope) => [
    {
      page: "wat",
      pose: "open-water",
      isoPage: "iso-wat",
      ...(scope === undefined ? {} : { oceanScope: scope }),
    },
  ];
  // Two window frames off the globe-hidden frame, then two settled ones on it.
  const frames = [
    ["OFF_BODY", [], 0, 0, false],
    ["OFF_BODY", [], 0, 0, false],
    ["BODY"],
    ["BODY"],
  ];
  const every = judge(sequences("every-frame"), [
    ...REF_PAGES,
    seqPage("wat", frames),
  ]);
  assertFail(
    byId(every, "wat", "seq-ocean"),
    /differs from the globe-hidden frame in 2 frame\(s\): 0 \(mean \|delta\| 5\)/,
    "[rule:ocean]",
  );
  for (const scope of ["settled", undefined]) {
    const settled = judge(sequences(scope), [
      ...REF_PAGES,
      seqPage("wat", frames),
    ]);
    const v = byId(settled, "wat", "seq-ocean");
    assertPass(v, `[rule:ocean-scope] ${scope ?? "default"}`);
    assert.equal(v.frames, 2);
  }
  const never = judge(sequences("settled"), [
    ...REF_PAGES,
    seqPage(
      "wat",
      frames.map(([image]) => [image, [], 0, 0, false]),
    ),
  ]);
  assertNotRun(
    byId(never, "wat", "seq-ocean"),
    /water-not-settled: the sequence's last frame \(3\) is in the window/,
    "[rule:ocean-scope] never settled",
  );
});

test("[rule:unreadable] an unreadable frame is not counted: the pattern check is NOT RUN unless another frame fails", () => {
  const pages = (other) => [
    ...REF_PAGES,
    seqPage("wat", [["BODY"], ["MISSING"], [other]]),
  ];
  const sequences = [{ page: "wat", pose: "open-water", isoPage: "iso-wat" }];
  assertNotRun(
    byId(judge(sequences, pages("BODY")), "wat", "seq-pattern"),
    /frame 1: the capture could not be read/,
    "[rule:unreadable]",
  );
  assertFail(
    byId(judge(sequences, pages("PATTERN")), "wat", "seq-pattern"),
    /frame\(s\): 2/,
    "[rule:unreadable] another fails",
  );
});

// ---------------------------------------------------------------------------
// The pure pieces
// ---------------------------------------------------------------------------

test("classifyColumnFrame: kept, lidded, or neither, by the column reading within the limit", () => {
  const refs = { kept: IMAGES.BODY, lidded: IMAGES.SEABED };
  const column = { roi: null, maxMeanAbsDelta: 2 };
  assert.equal(classifyColumnFrame(IMAGES.BODY, refs, column).cls, KEPT);
  assert.equal(classifyColumnFrame(IMAGES.NEAR_BODY, refs, column).cls, KEPT);
  assert.equal(classifyColumnFrame(IMAGES.SEABED, refs, column).cls, LIDDED);
  assert.equal(
    classifyColumnFrame(IMAGES.GREY, refs, column).cls,
    UNCLASSIFIED,
  );
  const near = classifyColumnFrame(
    IMAGES.BODY,
    { kept: IMAGES.BODY, lidded: IMAGES.NEAR_BODY },
    column,
  );
  assert.equal(near.cls, UNCLASSIFIED, "within the limit of both references");
  const small = { width: 2, height: 2, data: new Uint8ClampedArray(16) };
  assert.equal(classifyColumnFrame(small, refs, column).cls, UNCLASSIFIED);
});

test("orderVerdictOf: an unknown rule fails, and a failing phase outranks a phase with no classified frame", () => {
  const rows = [
    { index: 0, cls: KEPT, changes: [] },
    { index: 1, cls: UNCLASSIFIED, changes: ["x"] },
  ];
  assert.match(
    orderVerdictOf(rows, [{ after: null, until: null, expect: "sideways" }])
      .reason,
    /the rule "sideways" is not known/,
  );
  const mixed = orderVerdictOf(rows, [
    { after: null, until: "x", expect: "lidded" },
    { after: "x", until: null, expect: "kept" },
  ]);
  assert.equal(mixed.pass, false);
  assert.notEqual(mixed.notRun, true);
});

// ---------------------------------------------------------------------------
// The cells
// ---------------------------------------------------------------------------

test("the frame-sequence cells: five, WebGPU only, each page planned on the sequence rig and staged, each page a proof reads a page of its cell", async () => {
  assert.deepEqual(Object.keys(WATER_SEQUENCE_CELLS), [
    "E-SEQ-F1",
    "E-SEQ-E3",
    "E-SEQ-F2",
    "E-SEQ-F2-back",
    "E-SEQ-OVERLAY",
  ]);
  // The column reading is E-FFT-column's.
  assert.deepEqual(
    COLUMN_READING.roi,
    WATER_PROOF_CELLS["E-FFT-column"].proof.readingRoi,
  );
  assert.equal(
    COLUMN_READING.maxMeanAbsDelta,
    WATER_PROOF_CELLS["E-FFT-column"].proof.maxMeanAbsDelta,
  );
  const rigs = await loadRigs();
  const rigsById = new Map(rigs.map((rig) => [rig.id, rig]));
  assert.deepEqual(rigsById.get(SEQUENCE_RIG).renderers, ["webgpu"]);
  const pageCounts = {};
  for (const [cellId, cell] of Object.entries(WATER_SEQUENCE_CELLS)) {
    assert.equal(cell.kind, "frame-sequence");
    assert.equal(cell.proof.kind, "frame-sequence");
    assert.equal(cell.proof.provisional, true);
    const plan = planLandingCells({ cells: cellId }, rigsById);
    pageCounts[cellId] = plan.length;
    assert.ok(plan.every((entry) => entry.renderer === "webgpu"));
    const names = new Set(plan.map((entry) => entry.page));
    const read = new Set();
    for (const entry of plan) {
      const payload = landingStagePayload(
        rigForPage(rigsById.get(entry.rigId), entry),
      );
      assert.ok(
        payload.stepDials.includes("frameSequence"),
        `${cellId}/${entry.page}`,
      );
    }
    for (const seq of cell.proof.sequences) {
      for (const name of [
        seq.page,
        seq.isoPage,
        seq.keptPage,
        seq.liddedPage,
        seq.debugView?.landPage,
        seq.overlayControl?.landPage,
      ]) {
        if (name !== undefined) {
          assert.ok(
            names.has(name),
            `${cellId}: ${name} is a page of the cell`,
          );
          read.add(name);
        }
      }
      if (seq.pose === "column" && Array.isArray(seq.phases)) {
        assert.ok(
          seq.keptPage && seq.liddedPage,
          `${cellId}/${seq.page} has both references`,
        );
      }
      assert.equal(seq.lines?.referencePage, undefined);
      if (seq.lines !== undefined) {
        assert.equal(seq.phases, undefined, `${cellId}: no phase rule`);
        assert.equal(seq.lines.maxLinePx, 0, `${cellId}: no line pixel`);
      }
      if (cellId === "E-SEQ-F1" && seq.pose === "column") {
        assert.ok(seq.debugView?.landPage, `${cellId}/${seq.page} land`);
      }
    }
    assert.deepEqual(
      [...names].filter((name) => !read.has(name)),
      [],
      `${cellId}: every page is read`,
    );
    // Every reference page carries the direct check.
    for (const [name, variant] of Object.entries(cell.variants)) {
      if (variant.frameSequence?.captureFrom === "last") {
        assert.equal(
          variant.frameSequence.stability,
          true,
          `${cellId}/${name}`,
        );
      }
    }
  }
  // Both wireframe overlays: the tile provider's and the scene's own.
  const overlay = WATER_SEQUENCE_CELLS["E-SEQ-OVERLAY"];
  assert.deepEqual(
    [...new Set(overlay.proof.sequences.map((seq) => seq.overlay))].sort(),
    ["scene", "tile"],
  );
  assert.equal(
    overlay.variants["scene-flip-nolog-water"].debugShowGlobeWireframe,
    true,
  );
  assert.equal(overlay.variants["flip-nolog-water"].globeTileWireframe, true);
  // Each overlay page has its land control; the load pages record their head.
  for (const seq of overlay.proof.sequences) {
    assert.match(
      seq.overlayControl?.landPage ?? "",
      /^land-(tile|scene)-(log|nolog)$/,
      seq.page,
    );
    assert.equal(
      seq.head === true,
      seq.page.includes("load-"),
      `${seq.page} head`,
    );
  }
  // B2: the flip pages read kept before their change; the key page is lidded before it.
  const e3 = WATER_SEQUENCE_CELLS["E-SEQ-E3"].proof.sequences;
  assert.deepEqual(
    e3
      .find((seq) => seq.page === "flip-column")
      .phases.map((p) => [p.after, p.expect]),
    [["enhanced-on", "kept-then-lidded"]],
  );
  assert.deepEqual(
    e3
      .find((seq) => seq.page === "key-column")
      .phases.map((p) => [p.after, p.until, p.expect]),
    [
      [null, "log-off", "lidded"],
      ["log-off", null, "window-then-lidded"],
    ],
  );
  // Ruling 10: the nopi pages request their device without primitive-index.
  const f1 = WATER_SEQUENCE_CELLS["E-SEQ-F1"];
  const nopi = Object.keys(f1.variants).filter((name) =>
    name.endsWith("-nopi"),
  );
  assert.equal(nopi.length, 12);
  for (const name of nopi) {
    assert.deepEqual(
      [...f1.variants[name].deviceWithoutFeatures],
      ["primitive-index"],
      name,
    );
  }
  assert.equal(f1.variants["tri-log-column"].deviceWithoutFeatures, undefined);
  assert.deepEqual(WATER_SEQUENCE_CELLS["E-SEQ-F1"].consoleLines, [
    { ...DEBUG_REFUSAL_LINE },
  ]);
  const cold = WATER_SEQUENCE_CELLS["E-SEQ-E3"].proof.sequences.find(
    (seq) => seq.page === "cold-column",
  );
  assert.equal(cold.head, true);
  assert.equal(
    cold.headSettleFrames,
    rigsById.get(SEQUENCE_RIG).readiness.frames,
  );
  assert.deepEqual(pageCounts, {
    "E-SEQ-F1": 46,
    "E-SEQ-E3": 12,
    "E-SEQ-F2": 5,
    "E-SEQ-F2-back": 4,
    "E-SEQ-OVERLAY": 14,
  });
});

test("a real cell's verdicts go through the verdict entry: a page that did not run reads NOT RUN under the cell's ids", () => {
  const result = waterProofReadings([
    {
      cell: "E-SEQ-F2-back",
      renderer: "webgpu",
      run: 0,
      page: "flip-water",
      notRun: "the stage did not apply globeTranslucency",
    },
  ]);
  const ids = result.verdicts.map((v) => v.id).sort();
  assert.deepEqual(ids, [
    "E-SEQ-F2-back:webgpu:flip-column:run0:seq-pattern",
    "E-SEQ-F2-back:webgpu:flip-water:run0:seq-ocean",
    "E-SEQ-F2-back:webgpu:flip-water:run0:seq-pattern",
  ]);
  for (const v of result.verdicts) {
    assert.equal(v.notRun, true, v.id);
    assert.equal(v.provisional, true, v.id);
  }
});

// ---------------------------------------------------------------------------
// The ruled declarations of the frame-sequence cells: one table, one loop
// ---------------------------------------------------------------------------

// Every value below is written from the rulings that set it (S-1113-68, -69,
// -71, -77), not read from the cells file: the poses and base dials, the
// references' frame sequence and direct check, each page's dials and frame
// sequence (where each change and control switches: "resolved", never a frame
// number; its warm-up), each sequence's references, phases and their
// `strict`, ocean scope, controls, lines test, log mode and head, the feature
// dial of the `-nopi` pages, and each cell's own fields. The loop compares
// every cell, page and sequence whole, so a declaration added, dropped or
// changed without a row here fails.
const RULED = (() => {
  const BASE = { globeShowWaterEffect: true };
  const WATER = {
    terrain: "ellipsoid",
    camera: { height: 600, pitch: -Math.PI / 2 },
  };
  const LOGS = { log: {}, nolog: { logarithmicDepthBuffer: false } };
  const TL = (back) => ({
    globeTranslucency: {
      enabled: true,
      frontFaceAlpha: 0.5,
      backFaceAlpha: back,
    },
  });
  const LAND = { globalWaterMask: false, waterOceanEnabled: false };
  const NOPI = { deviceWithoutFeatures: ["primitive-index"] };
  const REFERENCE = {
    afterResolvedFrames: 3,
    maxFrames: 600,
    settleReads: 2,
    captureFrom: "last",
    stability: true,
  };
  const resolved = (label, dials) => ({ label, at: "resolved", dials });
  const frames = (changes, extra = {}) => ({
    warmupFrames: 2,
    changes,
    afterResolvedFrames: 3,
    maxFrames: 150,
    settleReads: 2,
    ...extra,
  });
  const LAND_FRAMES = (label, dials) =>
    frames([resolved(label, dials)], {
      warmupFrames: 0,
      afterResolvedFrames: 2,
    });
  const page = (pose, dials, frameSequence) => ({
    ...(pose === "water" ? WATER : {}),
    ...BASE,
    ...dials,
    frameSequence,
  });
  const references = (
    logs,
    { lidded = true, extra = {}, columns = true } = {},
  ) => {
    const out = {};
    for (const log of logs) {
      out[`iso-${log}-water`] = page(
        "water",
        { ...LOGS[log], globeShow: false },
        REFERENCE,
      );
      if (columns) {
        out[`iso-${log}-column`] = page(
          "column",
          { ...LOGS[log], globeShow: false },
          REFERENCE,
        );
      }
      if (lidded) {
        out[`lid-${log}-column`] = page(
          "column",
          { ...LOGS[log], ...extra },
          REFERENCE,
        );
      }
    }
    return out;
  };
  const PROOF = {
    kind: "frame-sequence",
    column: { roi: { x0: 440, y0: 400, x1: 840, y1: 680 }, maxMeanAbsDelta: 2 },
    openWater: { roi: null, maxMeanAbsDelta: 2 },
    pattern: {
      roi: null,
      radius: 2,
      threshold: 6,
      minComponentPx: 1,
      maxExtraLinePx: 500,
    },
    provisional: true,
  };
  const cell = (waitPipelines, variants, sequences, extra = {}) => ({
    fields: {
      rig: SEQUENCE_RIG,
      kind: "frame-sequence",
      waitPipelines,
      ...extra,
    },
    proof: PROOF,
    variants,
    sequences,
  });

  // E-SEQ-F1 (S-1113-68; land controls and strict production S-1113-69 3a-3c;
  // the nopi pages S-1113-77 ruling 10).
  const VIEWS = {
    tri: "debugShowTriangulation",
    lod: "debugShowTerrainLOD",
    nrm: "debugShowTerrainNormals",
  };
  const BACKS = { b1: 1, "b0.5": 0.5 };
  const KEPT_UNDER_VIEW = {
    after: "view-on",
    until: "view-off",
    expect: "kept",
    strict: true,
  };
  const VIEW_OFF = { after: "view-off", until: null, expect: "first-lidded" };
  const f1v = {
    ...references(["log", "nolog"]),
    "lid-tl-b1-column": page("column", TL(1), REFERENCE),
  };
  const f1s = [];
  for (const [view, dial] of Object.entries(VIEWS)) {
    const onOff = frames([
      resolved("view-on", { [dial]: true }),
      resolved("view-off", { [dial]: false }),
    ]);
    f1v[`land-${view}`] = page(
      "column",
      LAND,
      LAND_FRAMES("view-on", { [dial]: true }),
    );
    f1v[`land-${view}-nopi`] = { ...f1v[`land-${view}`], ...NOPI };
    const column = (name, kept, lidded, phases, extra = {}) => [
      {
        page: name,
        pose: "column",
        keptPage: kept,
        liddedPage: lidded,
        debugView: { landPage: `land-${view}` },
        ...extra,
        phases,
      },
      {
        page: `${name}-nopi`,
        pose: "column",
        keptPage: kept,
        liddedPage: lidded,
        debugView: { landPage: `land-${view}-nopi` },
        ...extra,
        phases,
      },
    ];
    for (const log of Object.keys(LOGS)) {
      f1v[`${view}-${log}-water`] = page("water", LOGS[log], onOff);
      f1v[`${view}-${log}-column`] = page("column", LOGS[log], onOff);
      f1s.push({
        page: `${view}-${log}-water`,
        pose: "open-water",
        isoPage: `iso-${log}-water`,
      });
      const [opaque, opaqueNopi] = column(
        `${view}-${log}-column`,
        `iso-${log}-column`,
        `lid-${log}-column`,
        [KEPT_UNDER_VIEW, VIEW_OFF],
      );
      f1s.push(opaque);
      if (log === "log") {
        f1v[`${view}-log-column-nopi`] = {
          ...f1v[`${view}-log-column`],
          ...NOPI,
        };
        f1s.push(opaqueNopi);
      }
    }
    for (const [back, alpha] of Object.entries(BACKS)) {
      f1v[`${view}-tl-${back}-water`] = page("water", TL(alpha), onOff);
      f1v[`${view}-tl-${back}-column`] = page("column", TL(alpha), onOff);
      f1v[`${view}-tl-${back}-column-nopi`] = {
        ...f1v[`${view}-tl-${back}-column`],
        ...NOPI,
      };
      f1s.push({
        page: `${view}-tl-${back}-water`,
        pose: "open-water",
        isoPage: "iso-log-water",
      });
      f1s.push(
        ...column(
          `${view}-tl-${back}-column`,
          "iso-log-column",
          back === "b1" ? "lid-tl-b1-column" : "lid-log-column",
          [KEPT_UNDER_VIEW],
          back === "b1" ? {} : { productionClassified: false },
        ),
      );
    }
  }

  // E-SEQ-E3 (S-1113-68; the window and settled scope S-1113-69 2d; the head
  // ruling 5; kept before the change and the key page S-1113-77 ruling 2).
  const e3v = references(["log", "nolog"]);
  const e3s = [];
  const E3 = {
    cold: {
      dials: {},
      changes: [],
      refs: "log",
      phases: [{ after: null, until: null, expect: "kept-then-lidded" }],
    },
    flip: {
      dials: { enableEnhancedOcean: false },
      changes: [resolved("enhanced-on", { enableEnhancedOcean: true })],
      refs: "log",
      phases: [
        { after: "enhanced-on", until: null, expect: "kept-then-lidded" },
      ],
    },
    key: {
      dials: {},
      changes: [resolved("log-off", { logarithmicDepthBuffer: false })],
      refs: "nolog",
      phases: [
        { after: null, until: "log-off", expect: "lidded" },
        { after: "log-off", until: null, expect: "window-then-lidded" },
      ],
    },
  };
  for (const [name, w] of Object.entries(E3)) {
    for (const pose of ["water", "column"]) {
      e3v[`${name}-${pose}`] = page(
        pose,
        w.dials,
        frames(w.changes, {
          warmupFrames: 0,
          afterResolvedFrames: 5,
          maxFrames: 180,
        }),
      );
    }
    e3s.push(
      {
        page: `${name}-water`,
        pose: "open-water",
        isoPage: `iso-${w.refs}-water`,
        oceanScope: "settled",
      },
      {
        page: `${name}-column`,
        pose: "column",
        keptPage: `iso-${w.refs}-column`,
        liddedPage: `lid-${w.refs}-column`,
        phases: w.phases,
        ...(name === "cold" ? { head: true, headSettleFrames: 1 } : {}),
      },
    );
  }

  // E-SEQ-F2 and E-SEQ-F2-back (S-1113-68; kept before the flip S-1113-77).
  const f2 = (back) => {
    const classify = back === 1;
    const variants = references(["log"], { lidded: classify, extra: TL(back) });
    const flip = frames([
      resolved("enhanced-on", { enableEnhancedOcean: true }),
    ]);
    for (const pose of ["water", "column"]) {
      variants[`flip-${pose}`] = page(
        pose,
        { ...TL(back), enableEnhancedOcean: false },
        flip,
      );
    }
    const sequences = [
      {
        page: "flip-water",
        pose: "open-water",
        isoPage: "iso-log-water",
        oceanScope: "settled",
      },
      classify
        ? {
            page: "flip-column",
            pose: "column",
            keptPage: "iso-log-column",
            liddedPage: "lid-log-column",
            phases: [
              { after: "enhanced-on", until: null, expect: "kept-then-lidded" },
            ],
          }
        : { page: "flip-column", pose: "column", isoPage: "iso-log-column" },
    ];
    return [variants, sequences];
  };

  // E-SEQ-OVERLAY (S-1113-71 rulings 1-3: both overlays, no line pixel, every
  // frame; S-1113-77 ruling 4 the land controls, C4 the load pages' head).
  const OVERLAYS = {
    tile: { globeTileWireframe: true },
    scene: { debugShowGlobeWireframe: true },
  };
  const ovv = references(["log", "nolog"], { lidded: false, columns: false });
  const ovs = [];
  for (const [overlay, dials] of Object.entries(OVERLAYS)) {
    const prefix = overlay === "tile" ? "" : `${overlay}-`;
    for (const log of Object.keys(LOGS)) {
      const landPage = `land-${overlay}-${log}`;
      ovv[landPage] = page(
        "water",
        { ...LOGS[log], ...LAND },
        LAND_FRAMES("overlay-on", dials),
      );
      ovv[`${prefix}load-${log}-water`] = page(
        "water",
        { ...LOGS[log], ...dials },
        frames([], {
          warmupFrames: 0,
          afterResolvedFrames: 12,
          maxFrames: 180,
        }),
      );
      ovv[`${prefix}flip-${log}-water`] = page(
        "water",
        { ...LOGS[log], ...dials, enableEnhancedOcean: false },
        frames([resolved("enhanced-on", { enableEnhancedOcean: true })], {
          afterResolvedFrames: 12,
          maxFrames: 240,
        }),
      );
      for (const kind of ["flip", "load"]) {
        ovs.push({
          page: `${prefix}${kind}-${log}-water`,
          pose: "open-water",
          isoPage: `iso-${log}-water`,
          overlay,
          overlayControl: { landPage },
          lines: { tolerance: 8, maxLinePx: 0 },
          logDepth: log === "log",
          oceanScope: "every-frame",
          ...(kind === "load" ? { head: true, headSettleFrames: 1 } : {}),
        });
      }
    }
  }

  const [f2v, f2s] = f2(1);
  const [f2bv, f2bs] = f2(0.5);
  return {
    "E-SEQ-F1": cell(true, f1v, f1s, {
      consoleLines: [{ name: "debug-module-refused", text: "(debug variants" }],
    }),
    "E-SEQ-E3": cell(false, e3v, e3s),
    "E-SEQ-F2": cell(true, f2v, f2s),
    "E-SEQ-F2-back": cell(true, f2bv, f2bs),
    "E-SEQ-OVERLAY": cell(false, ovv, ovs),
  };
})();

test("the frame-sequence cells' ruled declarations: one table, every cell, page and sequence compared whole", () => {
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const kind = (v) =>
    Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
  const show = (v) => JSON.stringify(v)?.slice(0, 100) ?? "absent";
  // Walks both whole and fails on the first path that differs, in one line naming the path and both values: an added,
  // dropped or changed declaration anywhere in a cell, its proof, a page or a sequence.
  const same = (actual, ruled, where) => {
    const nested = kind(ruled) === "object" || kind(ruled) === "array";
    if (kind(actual) !== kind(ruled) || (!nested && actual !== ruled)) {
      assert.fail(
        `[table] ${where}: the cells have ${show(actual)}, the rulings ${show(ruled)}`,
      );
    }
    if (nested) {
      for (const key of new Set([
        ...Object.keys(actual),
        ...Object.keys(ruled),
      ])) {
        same(actual[key], ruled[key], `${where}.${key}`);
      }
    }
  };
  // The sequences keyed by page, so each page has exactly one and the table's order is free.
  const byPage = (sequences, where) => {
    const pages = Object.fromEntries(sequences.map((seq) => [seq.page, seq]));
    assert.equal(
      Object.keys(pages).length,
      sequences.length,
      `[table] ${where}: one sequence per page`,
    );
    return pages;
  };
  same(Object.keys(WATER_SEQUENCE_CELLS), Object.keys(RULED), "the cells");
  for (const [cellId, ruled] of Object.entries(RULED)) {
    const { proof, ...fields } = plain(WATER_SEQUENCE_CELLS[cellId]);
    const actual = {
      ...fields,
      proof: { ...proof, sequences: byPage(proof.sequences, cellId) },
    };
    const table = {
      ...plain(ruled.fields),
      variants: plain(ruled.variants),
      proof: {
        ...plain(ruled.proof),
        sequences: byPage(plain(ruled.sequences), `${cellId} (table)`),
      },
    };
    same(actual, table, cellId);
  }
});
