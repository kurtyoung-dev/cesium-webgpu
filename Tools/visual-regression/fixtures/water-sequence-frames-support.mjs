// water-sequence-frames-support.mjs - frames and records made in memory for the frame-sequence proof kind's specs.
// @purpose Spec fixture for landing-water-proof-sequence.spec.mjs and landing-water-sequence-paths.spec.mjs: 48 x 32 RGBA frames of one colour (the open-water body, the seabed, a debug colour, grey, the D2 pattern's thin bluer lines, the overlay's white lines, a wide seabed-coloured patch, a land control's frames), a test cell around given sequences with the real cells' limits, reference and sequence page records (a frame's row settled unless it says otherwise; a reference with an optional second capture), the F1-like column and open-water pages, `judge` through the verdict entry (`waterProofReadings`) and the verdict assertions.
// @status ACTIVE
//
// Each record's capture path names a frame; `readImage` returns it. Nothing
// here is the engine.

import assert from "node:assert/strict";

import { waterProofReadings } from "../lib/landing-water-proof-verdicts.mjs";

export const W = 48;
export const H = 32;

export function frame(rgb, lines = null, patch = null) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const inPatch = patch !== null && x >= 18 && x < 30 && y >= 10 && y < 22;
      const c = inPatch ? patch : lines !== null && x % 8 === 4 ? lines : rgb;
      data[i] = c[0];
      data[i + 1] = c[1];
      data[i + 2] = c[2];
      data[i + 3] = 255;
    }
  }
  return { width: W, height: H, data };
}

export const BODY_RGB = [20, 40, 90];
export const IMAGES = {
  BODY: frame(BODY_RGB),
  NEAR_BODY: frame([21, 41, 91]),
  OFF_BODY: frame([25, 45, 95]),
  SEABED: frame([40, 80, 100]),
  DEBUG: frame([200, 60, 60]),
  GREY: frame([100, 100, 100]),
  PATTERN: frame(BODY_RGB, [20, 40, 102]),
  LINES: frame(BODY_RGB, [255, 255, 255]),
  PATCH: frame(BODY_RGB, null, [40, 80, 100]),
  LINES_PATCH: frame(BODY_RGB, [255, 255, 255], [40, 80, 100]),
  LAND: frame([90, 80, 60]),
  LAND_VIEW: frame([200, 60, 60]),
};
export const readImage = (file) => {
  const name = file.replace(/^\/frames\//, "").replace(/#.*$/, "");
  if (!Object.hasOwn(IMAGES, name)) {
    throw new Error(`no such frame ${file}`);
  }
  return IMAGES[name];
};
export const shot = (name, index = 0) => ({ path: `/frames/${name}#${index}` });

export const CELL = "T-SEQ";

/** A test cell around `sequences`, with the real cells' limits. */
export function cellOf(sequences, pattern = {}) {
  return {
    [CELL]: {
      rig: "unused",
      kind: "frame-sequence",
      proof: {
        kind: "frame-sequence",
        sequences,
        column: { roi: null, maxMeanAbsDelta: 2 },
        openWater: { roi: null, maxMeanAbsDelta: 2 },
        pattern: {
          roi: null,
          radius: 2,
          threshold: 6,
          minComponentPx: 1,
          maxExtraLinePx: 20,
          ...pattern,
        },
        provisional: true,
      },
    },
  };
}

export function record(page, extra) {
  return {
    cell: CELL,
    renderer: "webgpu",
    run: 0,
    page,
    notRun: null,
    stage: { notApplied: [], dials: {} },
    ...extra,
  };
}

/**
 * A reference page: its capture is the named frame; `again` names the second
 * capture of the direct check.
 */
export const refPage = (page, image, again = null) =>
  record(page, {
    capture: shot(image),
    ...(again === null
      ? {}
      : {
          frameSequence: {
            frames: [{ index: 0, settled: true, capture: shot(image) }],
            changes: [],
            notApplied: [],
            resolvedAtFrame: 0,
            stop: { reason: "resolved", frames: 1 },
            stability: { gapMs: 500, frames: 30, capture: shot(again, 1) },
          },
        }),
  });

/**
 * A sequence page. `frames` is a list of [image, changes, pendingBefore,
 * pendingAfter, settled]; `changes` the change records; `extra` more of
 * the record (startup, consoleLines).
 */
export function seqPage(
  page,
  frames,
  { changes = [], resolvedAtFrame = null, notApplied = [], extra = {} } = {},
) {
  const rows = frames.map(
    ([image, labels = [], before = 0, after = 0, settled = true], index) => ({
      index,
      pageTimeMs: 1000 + 16 * index,
      pendingBefore: before,
      pendingAfter: after,
      changes: labels,
      settled,
      capture: image === null ? null : shot(image, index),
    }),
  );
  return record(page, {
    ...extra,
    capture: rows.at(-1).capture,
    frameSequence: {
      frames: rows,
      changes,
      notApplied,
      resolvedAtFrame,
      stop: { reason: "resolved", frames: rows.length },
    },
  });
}

export const change = (label, appliedBeforeFrame, dials = {}) => ({
  label,
  appliedBeforeFrame,
  pageTimeMs: 1000,
  dials,
  notApplied: [],
});

export const COLUMN_REFS = { keptPage: "iso-col", liddedPage: "lid-col" };
export const REF_PAGES = [
  refPage("iso-col", "BODY"),
  refPage("lid-col", "SEABED"),
  refPage("iso-wat", "BODY"),
];

export const F1_PHASES = [
  { after: "on", until: "off", expect: "kept", strict: true },
  { after: "off", until: null, expect: "first-lidded" },
];

export function judge(sequences, pages, pattern) {
  return waterProofReadings(pages, {
    readImage,
    cells: cellOf(sequences, pattern),
  });
}

export const byId = (result, page, check) => {
  const id = `${CELL}:webgpu:${page}:run0:${check}`;
  const found = result.verdicts.filter((v) => v.id === id);
  assert.equal(found.length, 1, `one verdict ${id}`);
  return found[0];
};

export const assertPass = (v, tag) => {
  assert.equal(v.pass, true, `${tag}: ${v.id} ${v.reason ?? ""}`);
  assert.notEqual(v.notRun, true, tag);
};
export const assertFail = (v, re, tag) => {
  assert.equal(v.pass, false, `${tag}: ${v.id} passed`);
  assert.notEqual(v.notRun, true, `${tag}: ${v.id} is NOT RUN: ${v.reason}`);
  assert.match(v.reason, re, tag);
};
export const assertNotRun = (v, re, tag) => {
  assert.equal(v.pass, false, tag);
  assert.equal(v.notRun, true, `${tag}: ${v.id} judged: ${v.reason}`);
  assert.match(v.reason, re, tag);
};

/** The F1-like column page: seabed, the view on (body), the view off (seabed). */
export const f1Column = (overrides = {}) => {
  const frames = [
    ["SEABED"],
    ["SEABED"],
    ["BODY", ["on"]],
    ["BODY", ["on"]],
    ["BODY", ["on"]],
    ["SEABED", ["on", "off"]],
    ["SEABED", ["on", "off"]],
  ];
  for (const [index, image] of Object.entries(overrides)) {
    frames[index] = [image, frames[index][1]];
  }
  return frames;
};
export const F1_CHANGES = [change("on", 2), change("off", 5)];

export const SEQUENCES = [
  { page: "col", pose: "column", ...COLUMN_REFS, phases: F1_PHASES },
  { page: "wat", pose: "open-water", isoPage: "iso-wat" },
];

export function f1Run({ column = {}, water = {}, changes = F1_CHANGES } = {}) {
  const waterFrames = Array.from({ length: 7 }, (_, i) => [
    water[i] ?? "BODY",
    i >= 5 ? ["on", "off"] : i >= 2 ? ["on"] : [],
  ]);
  return [
    ...REF_PAGES,
    seqPage("col", f1Column(column), { changes }),
    seqPage("wat", waterFrames, { changes: F1_CHANGES }),
  ];
}
