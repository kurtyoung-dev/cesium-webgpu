// landing-water-sequence-paths.spec.mjs - the frame-sequence proof kind's settle, debug-view paths, line reading and head.
// @purpose Pin lib/landing-water-proof-sequence.mjs on made sequences through the verdict entry (fixtures/water-sequence-frames-support.mjs): the window (the frames between a change and the water path's settle) is a class of its own, never classified, still checked for the D2 pattern, and the order reads kept, then the window, then lidded; a reference whose second capture differs beyond the repeat band (lib/water-settle.mjs) is NOT RUN `reference-not-settled`; the land control decides a debug view's path (drawn: the leg as written, whatever the console says; not drawn: "kept" NOT RUN `debug-view-not-drawn` with the console line as the reason, the production frames judged lidded, NOT RUN where they cannot be classified); under a wireframe overlay a line pixel over open water fails `seq-ocean-line-free` in any frame and either log mode, the line census kept as data, and the line pixels are left out of the ocean's comparison and the pattern's census while a wide patch is not; the cold page's head is a reading; and the pure masks (lib/water-frame-masks.mjs) and land decision.
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.
//
// THE FRAMES: fixtures/water-sequence-frames-support.mjs. BODY is the
// open-water body and the globe-hidden frame, SEABED the lidded column, GREY
// like neither, PATTERN the D2 pattern's thin bluer lines, LINES the
// overlay's white lines (192 px), PATCH a 12 x 12 seabed-coloured square
// (144 px), LAND / LAND_VIEW a land control with a view off and drawn.

import assert from "node:assert/strict";
import test from "node:test";

import {
  COLUMN_REFS,
  frame,
  IMAGES,
  CELL,
  REF_PAGES,
  refPage,
  seqPage,
  change,
  F1_PHASES,
  judge,
  byId,
  assertPass,
  assertFail,
  assertNotRun,
  f1Column,
  F1_CHANGES,
  SEQUENCES,
} from "./fixtures/water-sequence-frames-support.mjs";
import {
  DEBUG_REFUSAL_LINE,
  KEPT,
  LIDDED,
  WINDOW,
  debugViewDrawn,
} from "./lib/landing-water-proof-sequence.mjs";
import {
  lineMaskOf,
  meanDeltaOutside,
  withMaskFrom,
} from "./lib/water-frame-masks.mjs";

test("[rule:window] the window's frames are never classified; the order reads kept, then the window, then lidded", () => {
  const sequences = [
    {
      page: "e3",
      pose: "column",
      ...COLUMN_REFS,
      phases: [{ after: null, until: null, expect: "kept-then-lidded" }],
    },
  ];
  const W_ = (image, labels = ["flip"]) => [image, labels, 0, 0, false];
  const judgeFrames = (frames) =>
    judge(sequences, [
      ...REF_PAGES,
      seqPage("e3", frames, { changes: [change("flip", 2)] }),
    ]);
  // Kept, the window (frames that look kept and lidded), lidded: a pass.
  const clean = judgeFrames([
    ["BODY"],
    ["BODY"],
    W_("BODY"),
    W_("GREY"),
    W_("SEABED"),
    ["SEABED", ["flip"]],
    ["SEABED", ["flip"]],
  ]);
  assertPass(byId(clean, "e3", "seq-order"), "[rule:window]");
  const rows = clean.readings.find(
    (r) => r.id === `${CELL}:webgpu:e3:run0:frames`,
  ).rows;
  assert.deepEqual(
    rows.map((r) => r.cls),
    [KEPT, KEPT, WINDOW, WINDOW, WINDOW, LIDDED, LIDDED],
    "[rule:window-class] the window is a class of its own",
  );
  const window = clean.readings.find(
    (r) => r.id === `${CELL}:webgpu:e3:run0:window`,
  );
  assert.equal(window.firstSettledFrame, 5);
  assert.equal(window.settledMilliseconds, 48);
  // A window frame after a lidded one, a kept frame after the window began.
  assertFail(
    byId(
      judgeFrames([["BODY"], ["SEABED"], W_("GREY"), ["SEABED", ["flip"]]]),
      "e3",
      "seq-order",
    ),
    /frame 2 in a transition after a lidded frame/,
    "[rule:window-order]",
  );
  assertFail(
    byId(
      judgeFrames([["BODY"], W_("GREY"), ["BODY", ["flip"]], ["SEABED"]]),
      "e3",
      "seq-order",
    ),
    /frame 2 kept after the transition began/,
    "[rule:window-kept]",
  );
  // A strict kept phase: the window right after the view on is not counted.
  const strict = judge(SEQUENCES, [
    ...REF_PAGES,
    seqPage(
      "col",
      [
        ["SEABED"],
        ["SEABED"],
        ["SEABED", ["on"], 0, 0, false],
        ["GREY", ["on"], 0, 0, false],
        ["BODY", ["on"]],
        ["SEABED", ["on", "off"]],
      ],
      { changes: [change("on", 2), change("off", 5)] },
    ),
    seqPage("wat", [["BODY"]]),
  ]);
  assertPass(byId(strict, "col", "seq-order"), "[rule:window-strict]");
  // The window's frames are still checked for the D2 pattern.
  const pattern = judgeFrames([
    ["BODY"],
    ["BODY"],
    W_("PATTERN"),
    ["SEABED", ["flip"]],
  ]);
  assertFail(
    byId(pattern, "e3", "seq-pattern"),
    /frame\(s\): 2/,
    "[rule:window-pattern]",
  );
});

test("[rule:reference-not-settled] a reference whose second capture differs beyond the repeat band is NOT RUN, never a pass", () => {
  const pages = (again) => [
    refPage("iso-col", "BODY", again),
    refPage("lid-col", "SEABED"),
    refPage("iso-wat", "BODY"),
    seqPage("col", f1Column(), { changes: F1_CHANGES }),
    seqPage("wat", [["BODY"]]),
  ];
  const moved = judge(SEQUENCES, pages("OFF_BODY"));
  for (const check of ["seq-order", "seq-pattern"]) {
    assertNotRun(
      byId(moved, "col", check),
      /reference-not-settled: the reference page "iso-col" changed between two captures 500 ms apart \(1536 px beyond 1, max delta 5\)/,
      "[rule:reference-not-settled]",
    );
  }
  // Within the band (max delta 1): settled.
  assertPass(
    byId(judge(SEQUENCES, pages("NEAR_BODY")), "col", "seq-order"),
    "[rule:reference-not-settled] within the band",
  );
  // The same picture: settled.
  assertPass(
    byId(judge(SEQUENCES, pages("BODY")), "col", "seq-order"),
    "[rule:reference-not-settled] the same",
  );
});

/** The F1 column with its land control: `land` the view-on frame of the land page. */
function landRun({ land, column = {}, consoleLine = false, sequence = {} }) {
  const sequences = [
    {
      page: "col",
      pose: "column",
      ...COLUMN_REFS,
      phases: F1_PHASES,
      debugView: { landPage: "land" },
      ...sequence,
    },
  ];
  const consoleLines = {
    totalLines: 3,
    byType: { error: consoleLine ? 1 : 0 },
    patterns: [
      {
        ...DEBUG_REFUSAL_LINE,
        count: consoleLine ? 1 : 0,
        byType: consoleLine ? { error: 1 } : {},
        firstSeq: consoleLine ? 2 : null,
        first: consoleLine
          ? "error: Error compiling GlobeTerrain (debug variants)"
          : null,
      },
    ],
  };
  const pages = [
    ...REF_PAGES,
    seqPage("col", f1Column(column), { changes: F1_CHANGES }),
    seqPage(
      "land",
      [
        ["LAND", [], 0, 0, false],
        ["LAND"],
        ["LAND", ["view-on"], 0, 0, false],
        [land, ["view-on"]],
      ],
      { changes: [change("view-on", 2)], extra: { consoleLines } },
    ),
  ];
  return judge(sequences, pages);
}

const PRODUCTION = { 2: "SEABED", 3: "SEABED", 4: "SEABED" };

test("[rule:land-control] a view that draws on the land control gives the leg as written, whatever the console says", () => {
  for (const consoleLine of [false, true]) {
    const result = landRun({ land: "LAND_VIEW", consoleLine });
    const view = byId(result, "col", "seq-view");
    assertPass(view, `[rule:land-drawn] console ${consoleLine}`);
    assert.equal(view.land.drawn, true);
    assert.deepEqual(view.land.frames, [1, 3]);
    assertPass(byId(result, "col", "seq-order"), "[rule:land-drawn] order");
    // The view draws: production frames under it fail "kept".
    assertFail(
      byId(
        landRun({ land: "LAND_VIEW", consoleLine, column: PRODUCTION }),
        "col",
        "seq-view",
      ),
      /frame 2 lidded/,
      "[rule:land-drawn] kept",
    );
  }
});

test("[rule:view-not-drawn] a view that does not draw: 'kept' is NOT RUN debug-view-not-drawn naming the console line, the production frames judged lidded", () => {
  const result = landRun({
    land: "LAND",
    consoleLine: true,
    column: PRODUCTION,
  });
  const view = byId(result, "col", "seq-view");
  assertNotRun(
    view,
    /^debug-view-not-drawn: the land control's frames 1 and 3 differ on 0 of the pixels; error: Error compiling GlobeTerrain \(debug variants\)$/,
    "[rule:view-not-drawn]",
  );
  assert.equal(view.land.drawn, false);
  const order = byId(result, "col", "seq-order");
  assertPass(order, "[rule:view-not-drawn] production lidded");
  assert.equal(order.path, "production");
  // No console line: still the land control's decision, the reason says so.
  assertNotRun(
    byId(landRun({ land: "LAND", column: PRODUCTION }), "col", "seq-view"),
    /debug-view-not-drawn: .*no console line names a refusal/,
    "[rule:view-not-drawn] no line",
  );
  // A kept frame on the production path fails.
  assertFail(
    byId(
      landRun({
        land: "LAND",
        column: { 2: "SEABED", 3: "BODY", 4: "SEABED" },
      }),
      "col",
      "seq-order",
    ),
    /frame 3 kept/,
    "[rule:view-not-drawn] kept on production",
  );
  // A settled frame like neither reference on the production path is not
  // lidded: the path is strict.
  assertFail(
    byId(
      landRun({
        land: "LAND",
        column: { 2: "SEABED", 3: "GREY", 4: "SEABED" },
      }),
      "col",
      "seq-order",
    ),
    /frame 3 unclassified/,
    "[rule:view-not-drawn] unclassified on production",
  );
  // The translucent back face: the production frames cannot be classified.
  assertNotRun(
    byId(
      landRun({
        land: "LAND",
        column: PRODUCTION,
        sequence: { productionClassified: false },
      }),
      "col",
      "seq-order",
    ),
    /cannot be classified by the column/,
    "[rule:view-not-drawn] back face",
  );
  // A land control with no settled frame after the change: NOT RUN.
  const unread = judge(
    [
      {
        page: "col",
        pose: "column",
        ...COLUMN_REFS,
        phases: F1_PHASES,
        debugView: { landPage: "land" },
      },
    ],
    [
      ...REF_PAGES,
      seqPage("col", f1Column(), { changes: F1_CHANGES }),
      seqPage(
        "land",
        [
          ["LAND", ["view-on"]],
          ["LAND", ["view-on"]],
        ],
        {
          changes: [change("view-on", 0)],
        },
      ),
    ],
  );
  assertNotRun(
    byId(unread, "col", "seq-view"),
    /has no settled frame on both sides of "view-on"/,
    "[rule:land-unread]",
  );
  // C6: unread, only "kept under the view" waits; the view-off phase is judged.
  assertPass(byId(unread, "col", "seq-order"), "[rule:land-unread] view off");
  const stillKept = judge(
    [
      {
        page: "col",
        pose: "column",
        ...COLUMN_REFS,
        phases: F1_PHASES,
        debugView: { landPage: "land-missing" },
      },
    ],
    [
      ...REF_PAGES,
      seqPage("col", f1Column({ 5: "BODY", 6: "BODY" }), {
        changes: F1_CHANGES,
      }),
    ],
  );
  assertNotRun(
    byId(stillKept, "col", "seq-view"),
    /land control "land-missing" is missing from the run/,
    "[rule:land-missing]",
  );
  assertFail(
    byId(stillKept, "col", "seq-order"),
    /the first classified frame \(5\) is kept/,
    "[rule:land-missing] view off still judged",
  );
});

test("[rule:lines-verdict] under a wireframe overlay a line pixel over open water fails seq-ocean-line-free in any frame and either log mode; the census stays a reading", () => {
  const sequences = (logDepth) => [
    {
      page: "flip",
      pose: "open-water",
      isoPage: "iso-wat",
      lines: { tolerance: 8, maxLinePx: 0 },
      logDepth,
      oceanScope: "every-frame",
    },
  ];
  const run = (images, logDepth = false) =>
    judge(sequences(logDepth), [
      ...REF_PAGES,
      seqPage(
        "flip",
        images.map((image, index) => [
          image,
          index >= 2 ? ["flip"] : [],
          0,
          0,
          // Frames 2 and 3 are the window after the flip.
          index < 2 || index > 3,
        ]),
        { changes: [change("flip", 2)] },
      ),
    ]);
  const withLines = run(["BODY", "BODY", "BODY", "LINES", "LINES"]);
  const without = run(["BODY", "BODY", "BODY", "BODY", "BODY"]);
  for (const logDepth of [false, true]) {
    const lined = run(["BODY", "BODY", "BODY", "LINES", "LINES"], logDepth);
    assertFail(
      byId(lined, "flip", "seq-ocean-line-free"),
      /line pixels over open water in 2 of 5 frame\(s\): 3 \(192 px\), 4 \(192 px\) \(limit 0 px; log depth/,
      `[rule:lines-verdict] log depth ${logDepth}`,
    );
    assert.deepEqual(byId(lined, "flip", "seq-ocean-line-free").frames, [3, 4]);
  }
  assertPass(
    byId(without, "flip", "seq-ocean-line-free"),
    "[rule:lines-verdict] no line pixel",
  );
  // A window frame's line pixels count too.
  assertFail(
    byId(
      run(["BODY", "BODY", "LINES", "BODY", "BODY"]),
      "flip",
      "seq-ocean-line-free",
    ),
    /in 1 of 5 frame\(s\): 2 /,
    "[rule:lines-verdict] window",
  );
  // The water between the lines and the pattern are judged outside them.
  for (const result of [withLines, without]) {
    assertPass(byId(result, "flip", "seq-ocean"), "[rule:lines-reading] ocean");
    assertPass(
      byId(result, "flip", "seq-pattern"),
      "[rule:lines-reading] pattern",
    );
  }
  // The census stays in the record as data.
  const reading = withLines.readings.find(
    (r) => r.id === `${CELL}:webgpu:flip:run0:lines`,
  );
  assert.equal(reading?.judged, false);
  assert.equal(reading.logDepth, false);
  assert.deepEqual(
    reading.rows.map((r) => r.linePx),
    [0, 0, 0, 192, 192],
  );
  assert.deepEqual(reading.rows[3].bbox, { x0: 4, y0: 0, x1: 45, y1: 32 });
  // A wide patch beside the lines stays in the comparison: the ocean fails.
  const patched = run(["LINES", "BODY", "BODY", "LINES_PATCH", "LINES"]);
  assertFail(
    byId(patched, "flip", "seq-ocean"),
    /a wide difference from the globe-hidden frame over open water in 1 frame\(s\): 3 \(144 px\)/,
    "[rule:lines-patch]",
  );
  assert.equal(
    patched.readings.find((r) => r.id === `${CELL}:webgpu:flip:run0:lines`)
      .rows[3].patchPx,
    144,
  );
});

test("[rule:head] the cold page's head is a reading: the frames and milliseconds before its first captured frame", () => {
  const sequences = [
    {
      page: "cold",
      pose: "column",
      ...COLUMN_REFS,
      phases: [{ after: null, until: null, expect: "kept-then-lidded" }],
      head: true,
      headSettleFrames: 1,
    },
  ];
  const result = judge(sequences, [
    ...REF_PAGES,
    seqPage("cold", [["BODY", [], 0, 0, false], ["SEABED"]], {
      extra: { startup: { frames: 12, firstFrameAtMs: 640 } },
    }),
  ]);
  const head = result.readings.find(
    (r) => r.id === `${CELL}:webgpu:cold:run0:head`,
  );
  assert.deepEqual(
    {
      judged: head?.judged,
      startupFrames: head?.startupFrames,
      settleFrames: head?.settleFrames,
      framesBefore: head?.framesBefore,
      msBefore: head?.msBefore,
      firstCapturedFrame: head?.firstCapturedFrame,
    },
    {
      judged: false,
      startupFrames: 12,
      settleFrames: 1,
      framesBefore: 13,
      msBefore: 360,
      firstCapturedFrame: 0,
    },
  );
  assert.ok(result.verdicts.every((v) => !/head/.test(v.id)));
});

test("lineMaskOf, withMaskFrom, meanDeltaOutside, debugViewDrawn: thin differences are lines, a wide patch is not", () => {
  const lines = lineMaskOf(IMAGES.LINES, IMAGES.BODY, 8);
  assert.equal(lines.count, 192);
  assert.equal(lines.patchPx, 0);
  assert.equal(meanDeltaOutside(IMAGES.LINES, IMAGES.BODY, lines.mask), 0);
  assert.ok(meanDeltaOutside(IMAGES.LINES, IMAGES.BODY) > 2);
  const patched = lineMaskOf(IMAGES.LINES_PATCH, IMAGES.BODY, 8);
  assert.equal(patched.patchPx, 144);
  // The two line columns through the patch lie inside it: not lines.
  assert.equal(patched.count, 192 - 2 * 12);
  const restored = withMaskFrom(IMAGES.LINES, IMAGES.BODY, lines.mask);
  assert.deepEqual([...restored.data], [...IMAGES.BODY.data]);
  assert.equal(lineMaskOf(IMAGES.BODY, { width: 2, height: 2 }, 8), null);
  assert.equal(debugViewDrawn(IMAGES.LAND, IMAGES.LAND_VIEW).drawn, true);
  assert.equal(debugViewDrawn(IMAGES.LAND, IMAGES.LAND).drawn, false);
});

// ---------------------------------------------------------------------------
// Round 3k: never settled (B1), kept before the change (B2), the window's blend
// (C9), the overlay's drawn control (ruling 4), a wide line (C5)
// ---------------------------------------------------------------------------

/** An overlay sequence over open water, optionally with its drawn control. */
const overlaySequence = (control) => ({
  page: "ov",
  pose: "open-water",
  isoPage: "iso-wat",
  lines: { tolerance: 8, maxLinePx: 0 },
  logDepth: false,
  oceanScope: "every-frame",
  ...(control === undefined ? {} : { overlayControl: { landPage: control } }),
});
const OV_CHECKS = ["seq-pattern", "seq-ocean", "seq-ocean-line-free"];

IMAGES.LAND_LINES = frame([90, 80, 60], [255, 255, 255]);
IMAGES.SEABED_NET = frame([40, 80, 100], [40, 80, 130]);
IMAGES.BODY_D2 = frame([20, 40, 90], [20, 40, 120]);
// The cross-fade halfway between BODY and SEABED_NET.
IMAGES.FADE = frame([30, 60, 95], [30, 60, 110]);
IMAGES.STRIPE5 = (() => {
  const image = frame([20, 40, 90]);
  for (let y = 0; y < image.height; y++) {
    for (let x = 20; x < 25; x++) {
      image.data.set([255, 255, 255], (y * image.width + x) * 4);
    }
  }
  return image;
})();

test("[rule:never-settled] a sequence page, a reference, a land control and an overlay control that did not settle are NOT RUN, never judged", () => {
  const frames = [["BODY"], ["BODY"], ["BODY", ["flip"], 1, 1, false]];
  const page = (mutate) => {
    const made = seqPage(
      "ov",
      frames.map((f, i) => (i < 2 ? f : [...f])),
      {
        changes: [change("flip", 2)],
      },
    );
    mutate?.(made);
    return made;
  };
  // Stopped at max-frames: every check of the page (C1a).
  const capped = judge(
    [overlaySequence()],
    [
      ...REF_PAGES,
      page((p) => {
        p.frameSequence.stop = { reason: "max-frames", frames: 3 };
      }),
    ],
  );
  for (const check of OV_CHECKS) {
    assertNotRun(
      byId(capped, "ov", check),
      /water-not-settled: the sequence stopped on max-frames after 3 frames without settling/,
      "[rule:never-settled] page",
    );
  }
  // Resolved, but the last frame is in the window.
  assertNotRun(
    byId(judge([overlaySequence()], [...REF_PAGES, page()]), "ov", "seq-ocean"),
    /last frame \(2\) is in the window/,
    "[rule:never-settled] last frame",
  );
  // A frame that threw while rendering.
  const threw = page((p) => {
    p.frameSequence.frames[2].settled = true;
    p.frameSequence.frames[1].renderError = "lost the device";
  });
  assertNotRun(
    byId(
      judge([overlaySequence()], [...REF_PAGES, threw]),
      "ov",
      "seq-pattern",
    ),
    /render-error: frame 1 threw while rendering \(lost the device\)/,
    "[rule:never-settled] render error",
  );
  // A reference that never settled, though its two captures repeat (C1b).
  const settledPage = page((p) => {
    p.frameSequence.frames[2].settled = true;
  });
  const iso = refPage("iso-wat", "BODY", "BODY");
  iso.frameSequence.frames[0].settled = false;
  iso.frameSequence.stop = { reason: "max-frames", frames: 600 };
  assertNotRun(
    byId(
      judge(
        [overlaySequence()],
        [refPage("iso-col", "BODY"), iso, settledPage],
      ),
      "ov",
      "seq-ocean",
    ),
    /reference-not-settled: the reference page "iso-wat": water-not-settled: the sequence stopped on max-frames/,
    "[rule:never-settled] reference",
  );
  // A second capture taken too soon proves nothing.
  const soon = refPage("iso-wat", "BODY", "BODY");
  soon.frameSequence.stability.gapMs = 120;
  assertNotRun(
    byId(
      judge(
        [overlaySequence()],
        [refPage("iso-col", "BODY"), soon, settledPage],
      ),
      "ov",
      "seq-ocean",
    ),
    /came 120 ms after the first, under 500 ms/,
    "[rule:never-settled] gap",
  );
  // An overlay control that never settled.
  const land = seqPage("oland", [["LAND"], ["LAND_LINES", ["overlay-on"]]], {
    changes: [change("overlay-on", 1)],
  });
  land.frameSequence.stop = { reason: "max-frames", frames: 2 };
  assertNotRun(
    byId(
      judge([overlaySequence("oland")], [...REF_PAGES, settledPage, land]),
      "ov",
      "seq-ocean-line-free",
    ),
    /the land control "oland": water-not-settled/,
    "[rule:never-settled] overlay control",
  );
});

test("[rule:overlay-control] an overlay page is judged only where its land control shows the overlay drawing; else NOT RUN overlay-not-drawn", () => {
  const ov = seqPage("ov", [["BODY"], ["LINES", ["flip"]]], {
    changes: [change("flip", 1)],
  });
  const land = (on) =>
    seqPage("oland", [["LAND"], [on, ["overlay-on"]]], {
      changes: [change("overlay-on", 1)],
    });
  const drawn = judge(
    [overlaySequence("oland")],
    [...REF_PAGES, ov, land("LAND_LINES")],
  );
  assertFail(
    byId(drawn, "ov", "seq-ocean-line-free"),
    /line pixels over open water in 1 of 2 frame\(s\): 1/,
    "[rule:overlay-control] drawn",
  );
  const reading = drawn.readings.find(
    (r) => r.id === `${CELL}:webgpu:ov:run0:lines`,
  );
  assert.deepEqual(reading.control.frames, [0, 1]);
  const blank = judge(
    [overlaySequence("oland")],
    [...REF_PAGES, ov, land("LAND")],
  );
  for (const check of OV_CHECKS) {
    assertNotRun(
      byId(blank, "ov", check),
      /^overlay-not-drawn: the land control "oland" frames 0 and 1 differ on 0 of the pixels/,
      "[rule:overlay-control] not drawn",
    );
  }
  assertNotRun(
    byId(
      judge([overlaySequence("oland")], [...REF_PAGES, ov]),
      "ov",
      "seq-ocean",
    ),
    /the land control "oland" is missing from the run/,
    "[rule:overlay-control] missing",
  );
});

test("[rule:kept-before] kept-then-lidded opened at a change reads kept on the settled frames before it; window-then-lidded allows no kept frame", () => {
  const sequences = (expect, after = "enhanced-on") => [
    {
      page: "col",
      pose: "column",
      ...COLUMN_REFS,
      phases: [{ after, until: null, expect }],
    },
  ];
  const frames = (before) => [
    ["SEABED", [], 1, 1, false],
    ["SEABED", [], 0, 0, false],
    [before],
    ["BODY", ["enhanced-on"], 1, 1, false],
    ["BODY", ["enhanced-on"], 0, 0, false],
    ["SEABED", ["enhanced-on"]],
    ["SEABED", ["enhanced-on"]],
  ];
  const run = (expect, before) =>
    judge(sequences(expect), [
      ...REF_PAGES,
      seqPage("col", frames(before), { changes: [change("enhanced-on", 3)] }),
    ]);
  // C2: the settled frame before the flip shows the seabed.
  assertFail(
    byId(run("kept-then-lidded", "SEABED"), "col", "seq-order"),
    /frame 2 lidded before "enhanced-on" \(kept expected\)/,
    "[rule:kept-before]",
  );
  const kept = byId(run("kept-then-lidded", "BODY"), "col", "seq-order");
  assertPass(kept, "[rule:kept-before] kept");
  assert.equal(kept.phases[0].keptBefore, 1);
  // Nothing settled before the change: "kept" cannot be asserted.
  const none = judge(sequences("kept-then-lidded"), [
    ...REF_PAGES,
    seqPage(
      "col",
      frames("SEABED").map((f, i) => (i === 2 ? ["BODY", [], 0, 0, false] : f)),
      { changes: [change("enhanced-on", 3)] },
    ),
  ]);
  assertNotRun(
    byId(none, "col", "seq-order"),
    /no settled kept frame before "enhanced-on"/,
    "[rule:kept-before] none",
  );
  // A page already lidded before its change (E3's key).
  assertPass(
    byId(run("window-then-lidded", "SEABED"), "col", "seq-order"),
    "[rule:window-then-lidded]",
  );
  const keptAfter = judge(sequences("window-then-lidded"), [
    ...REF_PAGES,
    seqPage(
      "col",
      [
        ...frames("SEABED").slice(0, 5),
        ["BODY", ["enhanced-on"]],
        ["SEABED", ["enhanced-on"]],
      ],
      { changes: [change("enhanced-on", 3)] },
    ),
  ]);
  assertFail(
    byId(keptAfter, "col", "seq-order"),
    /frame 5 kept after "enhanced-on"/,
    "[rule:window-then-lidded] kept",
  );
});

test("[rule:window-blend] a column page's window frame is judged against the nearest blend of its two references: a D2 frame fails, a cross-fade does not", () => {
  const refs = [
    refPage("iso-col", "BODY"),
    refPage("lid-net", "SEABED_NET"),
    refPage("iso-wat", "BODY"),
  ];
  const sequences = [
    {
      page: "col",
      pose: "column",
      keptPage: "iso-col",
      liddedPage: "lid-net",
      phases: [
        { after: "enhanced-on", until: null, expect: "kept-then-lidded" },
      ],
    },
  ];
  const run = (windowImage) =>
    judge(sequences, [
      ...refs,
      seqPage(
        "col",
        [
          ["BODY"],
          [windowImage, ["enhanced-on"], 1, 1, false],
          [windowImage, ["enhanced-on"], 0, 0, false],
          ["SEABED_NET", ["enhanced-on"]],
        ],
        { changes: [change("enhanced-on", 1)] },
      ),
    ]);
  // C9: the D2 lines in the window, under the lidded reference's own web.
  const d2 = run("BODY_D2");
  assertFail(
    byId(d2, "col", "seq-pattern"),
    /the D2 pattern shows in 2 frame\(s\): 1 \(\+\d+ line px\), 2/,
    "[rule:window-blend]",
  );
  const rows = d2.readings.find(
    (r) => r.id === `${CELL}:webgpu:col:run0:frames`,
  ).rows;
  assert.equal(rows[1].patternRef, "blend");
  // The cross-fade halfway between the two looks reads as itself.
  const fade = run("FADE");
  assertPass(byId(fade, "col", "seq-pattern"), "[rule:window-blend] fade");
  const fadeRows = fade.readings.find(
    (r) => r.id === `${CELL}:webgpu:col:run0:frames`,
  ).rows;
  assert.equal(fadeRows[1].blendAlpha, 0.5);
  assert.equal(fadeRows[1].extraLinePx, 0);
});

test("[rule:wide-line] on an overlay page a line 5 px wide is no line pixel, and it fails seq-ocean", () => {
  const result = judge(
    [overlaySequence()],
    [...REF_PAGES, seqPage("ov", [["STRIPE5"], ["STRIPE5"]])],
  );
  assertFail(
    byId(result, "ov", "seq-ocean"),
    /a wide difference from the globe-hidden frame over open water in 2 frame\(s\): 0 \(160 px\), 1 \(160 px\)/,
    "[rule:wide-line]",
  );
  assertPass(
    byId(result, "ov", "seq-ocean-line-free"),
    "[rule:wide-line] not a line",
  );
});
