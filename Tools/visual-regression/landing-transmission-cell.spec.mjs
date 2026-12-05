// landing-transmission-cell.spec.mjs - the transmission cell of the landing
// probe, in Node: its pages stage, and its verdicts judge synthetic frames.
//
// @purpose Asserts lib/landing-transmission-cells.mjs and lib/landing-transmission-verdicts.mjs without a browser: every page of E-KHR-transmission stages through the landing stage (its frame sequence and change dial accepted, the subjects each page declares, the label added after the model, every sequence drawing exactly its frames), and the three frame judgements over synthetic frames built to the rig's layout: the glass that shows the ground's change in the same frame passes and the glass a frame late fails (backdrop-same-frame), a rim passes and a silhouette fill over the body fails (silhouette-rim-only), a label on top passes and a label under the glass fails (label-over-glass), each premise missing reads NOT RUN, the identity verdicts read the base comparison's frame digests, and inertness mutants of each judgement's pass bar let the defect through.
// @status ACTIVE
//
// RUN: node --test Tools/visual-regression/landing-transmission-cell.spec.mjs

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { frameSequenceViolations } from "./lib/frame-sequence-steps.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import { LANDING_CELLS, rigForPage } from "./lib/landing-cell-table.mjs";
import { SUBJECT_DIALS } from "./lib/landing-subject-dials.mjs";
import {
  TRANSMISSION_CELL,
  TRANSMISSION_CELLS,
  TRANSMISSION_CHANGE_FRAME,
  TRANSMISSION_CRITERIA,
  TRANSMISSION_READ_FRAME,
} from "./lib/landing-transmission-cells.mjs";
import {
  judgeBackdrop,
  judgeLabel,
  judgeSilhouette,
  transmissionCellVerdicts,
} from "./lib/landing-transmission-verdicts.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERDICTS_FILE = path.join(
  HERE,
  "lib",
  "landing-transmission-verdicts.mjs",
);

const rigs = new Map((await loadRigs()).map((rig) => [rig.id, rig]));
const CELL = TRANSMISSION_CELLS[TRANSMISSION_CELL];

// ---------------------------------------------------------------------------
// The pages
// ---------------------------------------------------------------------------

test("every page of the cell stages, with the subjects it declares, and draws exactly its frames", () => {
  assert.equal(LANDING_CELLS[TRANSMISSION_CELL], CELL);
  const rig = rigs.get(CELL.rig);
  assert.ok(rig, "the rig is in the registry");
  const subjectsOf = {};
  for (const page of Object.keys(CELL.variants)) {
    const staged = rigForPage(rig, { cell: TRANSMISSION_CELL, page });
    const payload = landingStagePayload(staged);
    subjectsOf[page] = Object.keys(payload.subjects ?? {});
    const sequence = staged.dials.frameSequence;
    assert.deepEqual(frameSequenceViolations(sequence), [], page);
    // Never resolves inside its frames: every page draws maxFrames frames.
    assert.ok(sequence.settleReads > sequence.maxFrames, page);
    assert.equal(sequence.digest, true, page);
  }
  assert.deepEqual(subjectsOf, {
    control: [],
    glass: ["model"],
    silhouette: ["model"],
    "label-only": ["label"],
    label: ["model", "label"],
    change: ["model"],
  });
  // The label is added after the model, so its commands follow the glass's.
  assert.ok(SUBJECT_DIALS.indexOf("label") > SUBJECT_DIALS.indexOf("model"));
  // The read frames lie inside every still page's capture, the change's
  // frames inside the change page's.
  const still = CELL.variants.glass.frameSequence;
  assert.ok(still.captureFrom.frame <= TRANSMISSION_READ_FRAME);
  assert.equal(still.maxFrames, TRANSMISSION_READ_FRAME + 1);
  const change = CELL.variants.change.frameSequence;
  assert.ok(change.captureFrom.frame <= TRANSMISSION_CHANGE_FRAME - 2);
  assert.ok(change.maxFrames > TRANSMISSION_CHANGE_FRAME + 1);
  assert.deepEqual(change.changes[0].at, { frame: TRANSMISSION_CHANGE_FRAME });
  // The silhouette page is the glass page's model with the silhouette on.
  const silhouette = rigForPage(rig, {
    cell: TRANSMISSION_CELL,
    page: "silhouette",
  }).dials.model;
  assert.deepEqual(
    { ...silhouette, silhouetteSize: undefined, silhouetteColor: undefined },
    {
      ...rig.dials.model,
      silhouetteSize: undefined,
      silhouetteColor: undefined,
    },
  );
  assert.ok(silhouette.silhouetteSize > 0);
});

// ---------------------------------------------------------------------------
// Synthetic frames, laid out as the rig's frame is (scaled down)
// ---------------------------------------------------------------------------

const W = 320;
const H = 200;
const GREY = [128, 128, 128];
const BLUE = [13, 38, 217];
const RED = [255, 0, 0];
const MAGENTA = [255, 0, 255];
const WHITE = [255, 255, 255];
// The glass passes (0.53, 0.91, 0.69) of what lies behind it.
const tint = (c) => [
  Math.round(c[0] * 0.53),
  Math.round(c[1] * 0.91),
  Math.round(c[2] * 0.69),
];
const FOOTPRINT = { x0: 100, y0: 40, x1: 219, y1: 159 };
const RIM = { x0: 96, y0: 36, x1: 223, y1: 163 };
const LABEL_BOX = { x0: 130, y0: 85, x1: 189, y1: 114 };
const GLYPH = { x0: 150, y0: 92, x1: 169, y1: 107 };

function frame(ground) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    data.set([...ground, 255], i * 4);
  }
  return { width: W, height: H, data };
}

/** Paints `rect` of `f` with `colour`, or with `colour(existing)` when a function. */
function paint(f, rect, colour) {
  for (let y = rect.y0; y <= rect.y1; y++) {
    for (let x = rect.x0; x <= rect.x1; x++) {
      const i = (y * W + x) * 4;
      const was = [f.data[i], f.data[i + 1], f.data[i + 2]];
      f.data.set(typeof colour === "function" ? colour(was) : colour, i);
    }
  }
  return f;
}

const withLabel = (f) => paint(paint(f, LABEL_BOX, MAGENTA), GLYPH, WHITE);
const control = () => frame(GREY);
const glass = (ground = GREY, behind = ground) =>
  paint(frame(ground), FOOTPRINT, tint(behind));
const silhouette = () => {
  const f = paint(frame(GREY), RIM, RED);
  return paint(f, FOOTPRINT, tint(GREY));
};
const silhouetteFill = () => paint(frame(GREY), RIM, RED);
const labelOnly = () => withLabel(frame(GREY));
const labelOnTop = () => withLabel(glass());
// The label drawn before the glass: the glass refracts it.
const labelUnder = () => paint(withLabel(glass()), LABEL_BOX, tint);

const C = TRANSMISSION_CRITERIA;

test("backdrop-same-frame: the glass that shows the ground's change in the same frame passes; a frame late fails", () => {
  const same = judgeBackdrop(
    {
      beforeLast: glass(),
      last: glass(),
      changed: glass(BLUE),
      next: glass(BLUE),
    },
    control(),
    C,
  );
  assert.equal(same.verdict, "pass", same.reason);
  assert.ok(
    same.readings.responseShare > 0.7,
    String(same.readings.responseShare),
  );
  assert.deepEqual(same.readings.footprint, FOOTPRINT);

  // A frame late: the frame the ground changes still shows the old ground.
  const late = judgeBackdrop(
    {
      beforeLast: glass(),
      last: glass(),
      changed: glass(BLUE, GREY),
      next: glass(BLUE),
    },
    control(),
    C,
  );
  assert.equal(late.verdict, "fail");
  assert.match(late.reason, /a share of 0, under 0\.25/);
  assert.match(late.reason, /more in the next frame/);

  // A glass that flickers before the change fails too.
  const flicker = judgeBackdrop(
    {
      beforeLast: glass(GREY, [100, 100, 100]),
      last: glass(),
      changed: glass(BLUE),
      next: glass(BLUE),
    },
    control(),
    C,
  );
  assert.equal(flicker.verdict, "fail");
  assert.match(flicker.reason, /before the change/);
});

test("backdrop-same-frame: NOT RUN when the ground did not change, had not settled, or no glass is in the frame", () => {
  const unchanged = judgeBackdrop(
    { beforeLast: glass(), last: glass(), changed: glass(), next: glass() },
    control(),
    C,
  );
  assert.equal(unchanged.verdict, "not-run");
  assert.match(unchanged.reason, /did not reach the ground/);

  const moving = judgeBackdrop(
    {
      beforeLast: glass(),
      last: glass(),
      changed: glass(BLUE),
      next: glass([0, 0, 255]),
    },
    control(),
    C,
  );
  assert.equal(moving.verdict, "not-run");
  assert.match(moving.reason, /had not settled/);

  const none = judgeBackdrop(
    {
      beforeLast: control(),
      last: control(),
      changed: frame(BLUE),
      next: frame(BLUE),
    },
    control(),
    C,
  );
  assert.equal(none.verdict, "not-run");
  assert.match(none.reason, /draws nothing/);
});

test("silhouette-rim-only: a rim passes, a fill over the body fails, no rim fails", () => {
  const rim = judgeSilhouette(
    { glass: glass(), silhouette: silhouette(), control: control() },
    C,
  );
  assert.equal(rim.verdict, "pass", rim.reason);
  assert.equal(rim.readings.rimPx, 128 * 128 - 120 * 120);

  const fill = judgeSilhouette(
    { glass: glass(), silhouette: silhouetteFill(), control: control() },
    C,
  );
  assert.equal(fill.verdict, "fail");
  assert.match(fill.reason, /inside the footprint 100 % of the pixels/);

  const none = judgeSilhouette(
    { glass: glass(), silhouette: glass(), control: control() },
    C,
  );
  assert.equal(none.verdict, "fail");
  assert.match(none.reason, /holds 0 silhouette pixels/);
});

test("label-over-glass: a label on top passes, a label under the glass fails, and its premises read NOT RUN", () => {
  const frames = (label) => ({
    label,
    labelOnly: labelOnly(),
    glass: glass(),
    control: control(),
  });
  const top = judgeLabel(frames(labelOnTop()), C);
  assert.equal(top.verdict, "pass", top.reason);
  assert.deepEqual(top.readings.box, { x0: 134, y0: 89, x1: 185, y1: 110 });

  const under = judgeLabel(frames(labelUnder()), C);
  assert.equal(under.verdict, "fail");
  assert.match(under.reason, /of the label's pixels moved/);

  // The label did not draw on the label page.
  const missing = judgeLabel(frames(glass()), C);
  assert.equal(missing.verdict, "not-run");
  assert.match(missing.reason, /the label did not draw/);

  // The label is not over the glass.
  const away = judgeLabel({ ...frames(labelOnTop()), glass: control() }, C);
  assert.equal(away.verdict, "not-run");
  assert.match(away.reason, /the glass lies behind 0 %/);
});

// ---------------------------------------------------------------------------
// The verdicts over page records
// ---------------------------------------------------------------------------

function pageRecord(page, frames, { renderer = "webgpu", change } = {}) {
  return {
    cell: TRANSMISSION_CELL,
    page,
    renderer,
    run: 0,
    notRun: null,
    frameSequence: {
      frames: Object.keys(frames).map((index) => ({
        index: Number(index),
        capture: { path: `${renderer}/${page}/${index}` },
        pendingBefore: 0,
      })),
      notApplied: [],
      changes:
        change === undefined
          ? []
          : [{ label: "ground", appliedBeforeFrame: change }],
    },
  };
}

function run({ labelPage = labelOnTop(), changed = glass(BLUE) } = {}) {
  const images = new Map();
  const records = [];
  const add = (page, frames, options) => {
    for (const [index, f] of Object.entries(frames)) {
      images.set(`${options?.renderer ?? "webgpu"}/${page}/${index}`, f);
    }
    records.push(pageRecord(page, frames, options));
  };
  const at = (f) => ({ 9: f, 10: f, 11: f });
  add("control", at(control()));
  add("glass", at(glass()));
  add("silhouette", at(silhouette()));
  add("label-only", at(labelOnly()));
  add("label", at(labelPage));
  add(
    "change",
    { 8: glass(), 9: glass(), 10: changed, 11: glass(BLUE) },
    { change: TRANSMISSION_CHANGE_FRAME },
  );
  return { records, readImage: (p) => images.get(p) };
}

test("the verdicts over a run's records: three frame judgements per WebGPU run, by id", () => {
  const { records, readImage } = run();
  const verdicts = transmissionCellVerdicts(records, null, { readImage });
  assert.deepEqual(
    verdicts.map((v) => [v.id, v.pass]),
    [
      [`${TRANSMISSION_CELL}:webgpu:run0:backdrop-same-frame`, true],
      [`${TRANSMISSION_CELL}:webgpu:run0:silhouette-rim-only`, true],
      [`${TRANSMISSION_CELL}:webgpu:run0:label-over-glass`, true],
    ],
  );

  const bad = run({ labelPage: labelUnder(), changed: glass(BLUE, GREY) });
  const failed = transmissionCellVerdicts(bad.records, null, {
    readImage: bad.readImage,
  });
  assert.deepEqual(
    failed.map((v) => [v.id.split(":").at(-1), v.pass, v.notRun ?? false]),
    [
      ["backdrop-same-frame", false, false],
      ["silhouette-rim-only", true, false],
      ["label-over-glass", false, false],
    ],
  );

  // A page that did not run, a change applied before another frame, a frame
  // drawn with pipelines pending: NOT RUN, naming the page.
  const broken = run();
  broken.records.find((r) => r.page === "label").notRun = "stage";
  broken.records.find(
    (r) => r.page === "change",
  ).frameSequence.changes[0].appliedBeforeFrame = 12;
  broken.records
    .find((r) => r.page === "silhouette")
    .frameSequence.frames.at(-1).pendingBefore = 2;
  const stopped = transmissionCellVerdicts(broken.records, null, {
    readImage: broken.readImage,
  });
  assert.deepEqual(
    stopped.map((v) => [v.notRun, v.reason]),
    [
      [true, "the change applied before frame 12, not 10"],
      [true, "silhouette: frame 11 drew with 2 pipelines pending"],
      [true, "label: the page is NOT RUN: stage"],
    ],
  );

  // A WebGL group has no frame judgement.
  const webgl = records.map((r) => ({ ...r, renderer: "webgl" }));
  assert.deepEqual(transmissionCellVerdicts(webgl, null, { readImage }), []);
});

test("the identities read the base comparison: the page without glass on each renderer, every other page on WebGL", () => {
  const same = {
    identical: true,
    baseFrames: 3,
    tipFrames: 3,
    differentFrames: 0,
    firstDifferent: null,
  };
  const comparison = {
    [`${TRANSMISSION_CELL}|webgpu|control`]: { sequence: same },
    [`${TRANSMISSION_CELL}|webgl|control`]: { sequence: same },
    [`${TRANSMISSION_CELL}|webgpu|glass`]: { sequence: same },
    [`${TRANSMISSION_CELL}|webgl|glass`]: {
      sequence: {
        ...same,
        identical: false,
        differentFrames: 1,
        firstDifferent: 2,
      },
    },
    [`${TRANSMISSION_CELL}|webgl|label`]: {},
    [`${TRANSMISSION_CELL}|webgl|change`]: { base: "absent" },
    "E-D|webgpu|scene": { sequence: same },
  };
  const verdicts = transmissionCellVerdicts([], comparison);
  assert.deepEqual(
    verdicts.map((v) => [v.id, v.pass, v.notRun ?? false]),
    [
      [`${TRANSMISSION_CELL}:webgpu:control:no-glass-identity`, true, false],
      [`${TRANSMISSION_CELL}:webgl:control:no-glass-identity`, true, false],
      [`${TRANSMISSION_CELL}:webgl:glass:webgl-identity`, false, false],
      [`${TRANSMISSION_CELL}:webgl:label:webgl-identity`, false, true],
    ],
  );
  assert.match(verdicts[2].reason, /1 of 3 frames differ/);
});

// ---------------------------------------------------------------------------
// Inertness: each pass bar made unreachable lets its defect through
// ---------------------------------------------------------------------------

test("mutant: the same-frame share made unreachable, the glass a frame late passes", async () => {
  const mutated = await importMutated(VERDICTS_FILE, [
    [
      "if (!(share >= c.responseShareMin)) {",
      "if (false && !(share >= c.responseShareMin)) {",
    ],
    [
      "if (Math.abs(settle) > settleMax) {",
      "if (false && Math.abs(settle) > settleMax) {",
    ],
  ]);
  const late = mutated.judgeBackdrop(
    {
      beforeLast: glass(),
      last: glass(),
      changed: glass(BLUE, GREY),
      next: glass(BLUE),
    },
    control(),
    C,
  );
  assert.equal(late.verdict, "pass");
});

test("mutant: the inside of the footprint not read, a silhouette fill passes", async () => {
  const mutated = await importMutated(VERDICTS_FILE, [
    [
      "if (innerMoved.share > c.innerMovedMax) {",
      "if (false && innerMoved.share > c.innerMovedMax) {",
    ],
    [
      "if (innerChanged.share > c.innerChangedMax) {",
      "if (false && innerChanged.share > c.innerChangedMax) {",
    ],
  ]);
  const fill = mutated.judgeSilhouette(
    { glass: glass(), silhouette: silhouetteFill(), control: control() },
    C,
  );
  assert.equal(fill.verdict, "pass");
});

test("mutant: the label's pixels not compared, a label under the glass passes", async () => {
  const mutated = await importMutated(VERDICTS_FILE, [
    [
      "if (moved.share > c.movedMax) {",
      "if (false && moved.share > c.movedMax) {",
    ],
    [
      "if (changed.share > c.changedMax) {",
      "if (false && changed.share > c.changedMax) {",
    ],
  ]);
  const under = mutated.judgeLabel(
    {
      label: labelUnder(),
      labelOnly: labelOnly(),
      glass: glass(),
      control: control(),
    },
    C,
  );
  assert.equal(under.verdict, "pass");
});
