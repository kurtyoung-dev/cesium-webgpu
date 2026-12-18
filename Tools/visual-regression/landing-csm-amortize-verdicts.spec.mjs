// landing-csm-amortize-verdicts.spec.mjs - Pure Node checks for lib/landing-csm-amortize-verdicts.mjs (no browser).
//
// @purpose Drives the far-cascade amortization cell's verdicts over synthetic page records: frame identity against the switch-off page frame by frame, a deficit of 0 in every cascade's cast passes on every frame the camera moved, and the still frames' casts against the redraw schedule written out by hand from WebGPUShadowCascadeAmortizer (cascade 2 every 2 frames, cascade 3 every 4, every cascade every frame with the switch off or the camera moving); NOT RUN without the encoder-calls window, with an unpinned frame number, or with a control page that cannot show a deficit; the verdicts reach lib/landing-verdicts.mjs; and an inertness mutant per check (frame identity, the deficit, the schedule) goes red.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";
import {
  CSM_AMORTIZE_CELL,
  CSM_AMORTIZE_CELLS,
  CSM_AMORTIZE_FRAMES,
  CSM_AMORTIZE_START_FRAME_NUMBER,
} from "./lib/landing-csm-amortize-cells.mjs";
import * as verdictsModule from "./lib/landing-csm-amortize-verdicts.mjs";
import { landingVerdicts } from "./lib/landing-verdicts.mjs";

const { CSM_AMORTIZE_VERDICT_NAMES, csmAmortizeCellVerdicts, movedFrames } =
  verdictsModule;

const here = path.dirname(fileURLToPath(import.meta.url));
const VERDICTS_FILE = path.join(here, "lib/landing-csm-amortize-verdicts.mjs");

const CELL = CSM_AMORTIZE_CELLS[CSM_AMORTIZE_CELL];
const BLOCK = CELL.csmAmortize;
const N = CSM_AMORTIZE_FRAMES;

// The cast schedules, written out by hand from the amortizer's rule (one
// character a frame: 1 the cascade's cast pass began, 0 it kept its layer).
// Frames 0-7 still, 8-19 the pan, 20-31 still.
const ALL = "1".repeat(N);
const SCHEDULES = Object.freeze({
  // The switch on throughout; cascade 2 kept a layer 1 frame old at frame 0,
  // cascade 3 none.
  "amortize-on": [
    ALL,
    ALL,
    "01010101" + "111111111111" + "010101010101",
    "10001000" + "111111111111" + "000100010001",
  ],
  // Off at 0-1, on before 2, off before 6, on again before 24.
  toggle: [
    ALL,
    ALL,
    "11101011" + "111111111111" + "111110101010",
    "11100011" + "111111111111" + "111110001000",
  ],
  "amortize-off": [ALL, ALL, ALL, ALL],
});

const SWITCH = BLOCK.switchDial;

const changesOf = (page) =>
  page === "toggle"
    ? [
        ["on", 2, true],
        ["off", 6, false],
        ["on-again", 24, true],
      ].map(([label, frame, value]) => ({
        label,
        appliedBeforeFrame: frame,
        dials: {
          [SWITCH]: { requested: value, observed: value, applied: true },
        },
        notApplied: [],
      }))
    : [];

/** A page record as the probe writes it, with every frame drawn and read. */
function pageRecord(
  page,
  { schedule = SCHEDULES[page], digests, readers = true, run = 1 } = {},
) {
  const frames = Array.from({ length: N }, (_, index) => ({
    index,
    pendingBefore: 0,
    pendingAfter: 0,
    capture: { path: `${page}-f${index}.png`, sha256: `frame-${index}` },
  }));
  const record = {
    cell: CSM_AMORTIZE_CELL,
    page,
    renderer: "webgpu",
    run,
    notRun: null,
    frameSequence: {
      frames,
      changes: changesOf(page),
      notApplied: [],
      cameraMotion: { spec: BLOCK.motion, failure: null },
      frameNumber: {
        target: CSM_AMORTIZE_START_FRAME_NUMBER,
        available: true,
        pinned: true,
        start: CSM_AMORTIZE_START_FRAME_NUMBER,
        end: CSM_AMORTIZE_START_FRAME_NUMBER + N - 1,
      },
    },
    capture: {
      path: `${page}-f${N - 1}.png`,
      sequence: digests ?? frames.map((f) => f.capture.sha256),
    },
  };
  if (readers) {
    record.readers = {
      encoderCalls: {
        available: true,
        sequence: {
          available: true,
          labelPrefix: "CSM_Cascade_",
          start: CSM_AMORTIZE_START_FRAME_NUMBER,
          end: CSM_AMORTIZE_START_FRAME_NUMBER + N - 1,
          frameCount: N,
          perFrame: frames.map((f) => {
            const labels = {};
            schedule.forEach((casts, c) => {
              if (casts[f.index] === "1") {
                labels[`CSM_Cascade_${c}_CastPass`] = 1;
              }
            });
            return {
              index: f.index,
              frame: CSM_AMORTIZE_START_FRAME_NUMBER + f.index,
              renderPass: 10,
              labels,
            };
          }),
        },
      },
    };
  }
  return record;
}

const RECORDS = () => [
  pageRecord("amortize-off"),
  pageRecord("amortize-on"),
  pageRecord("toggle"),
];

const byId = (verdicts) => new Map(verdicts.map((v) => [v.id, v]));
const ID = (page, name) => `${CSM_AMORTIZE_CELL}:webgpu:run1:${page}:${name}`;

/** A schedule with frame `frame` of cascade `cascade` set to `value`. */
const withCast = (schedule, cascade, frame, value) =>
  schedule.map((casts, c) =>
    c === cascade
      ? casts.slice(0, frame) + value + casts.slice(frame + 1)
      : casts,
  );

test("the cell carries the verdicts' block and asks for the encoder-calls window", () => {
  assert.deepEqual(CELL.encoderCallsWindow, { labelPrefix: "CSM_Cascade_" });
  assert.equal(BLOCK.controlPage, CELL.controlPage);
  assert.deepEqual([...BLOCK.pages], ["amortize-on", "toggle"]);
  assert.equal(BLOCK.frames, N);
  assert.equal(BLOCK.castPassLabel, "CSM_Cascade_{cascade}_CastPass");
  assert.deepEqual([...BLOCK.intervals], [1, 1, 2, 4]);
  assert.equal(BLOCK.alwaysCast, 2);
  // The pan frames are 8-19, from the cell's own motion.
  assert.deepEqual(
    movedFrames(BLOCK.motion, N).flatMap((m, i) => (m ? [i] : [])),
    [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19],
  );
});

test("pages that follow the schedule and match the switch-off page pass every verdict", () => {
  const verdicts = csmAmortizeCellVerdicts(RECORDS());
  assert.deepEqual(
    verdicts.map((v) => v.id),
    ["amortize-on", "toggle"].flatMap((page) =>
      CSM_AMORTIZE_VERDICT_NAMES.map((name) => ID(page, name)),
    ),
  );
  for (const verdict of verdicts) {
    assert.equal(verdict.pass, true, `${verdict.id}: ${verdict.reason}`);
  }
  const still = byId(verdicts).get(ID("amortize-on", "still-schedule"));
  assert.deepEqual(
    still.readings.cascades.map((c) => [c.cascade, c.keptAge ?? null]),
    [
      [0, null],
      [1, null],
      [2, 1],
      [3, null],
    ],
  );
});

const checkIdentity = (module) => {
  const digests = Array.from({ length: N }, (_, i) =>
    i === 13 ? "swum" : `frame-${i}`,
  );
  const records = RECORDS();
  records[1] = pageRecord("amortize-on", { digests });
  const verdict = byId(module.csmAmortizeCellVerdicts(records)).get(
    ID("amortize-on", "frames-identical"),
  );
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, undefined);
  assert.equal(verdict.readings.firstDifferent, 13);
  assert.match(verdict.reason, /1 of 32 frames differ .* frame 13/);
};

test("a frame that differs from the switch-off page's fails frames-identical, naming it", () => {
  checkIdentity(verdictsModule);
});

const checkDeficit = (module) => {
  const records = RECORDS();
  // Cascade 3 keeps its layer on pan frame 12.
  records[1] = pageRecord("amortize-on", {
    schedule: withCast(SCHEDULES["amortize-on"], 3, 12, "0"),
  });
  const verdicts = byId(module.csmAmortizeCellVerdicts(records));
  const pan = verdicts.get(ID("amortize-on", "pan-casts"));
  assert.equal(pan.pass, false);
  assert.equal(pan.notRun, undefined);
  assert.deepEqual(pan.readings.deficits, [
    { cascade: 3, frame: 12, control: 1, page: 0 },
  ]);
  assert.match(pan.reason, /cascade 3 frame 12 \(0 against 1\)/);
  // The still frames still follow the rule.
  assert.equal(verdicts.get(ID("amortize-on", "still-schedule")).pass, true);
};

test("a cascade that skips its cast on a frame the camera moved fails pan-casts", () => {
  checkDeficit(verdictsModule);
});

test("a cascade on the toggle page that skips a cast with the switch off fails", () => {
  const records = RECORDS();
  records[2] = pageRecord("toggle", {
    schedule: withCast(SCHEDULES.toggle, 2, 10, "0"),
  });
  const verdicts = byId(csmAmortizeCellVerdicts(records));
  assert.equal(verdicts.get(ID("toggle", "pan-casts")).pass, false);
  // Off at frame 22 (still): the schedule says cast.
  const off = RECORDS();
  off[2] = pageRecord("toggle", {
    schedule: withCast(SCHEDULES.toggle, 3, 22, "0"),
  });
  const still = byId(csmAmortizeCellVerdicts(off)).get(
    ID("toggle", "still-schedule"),
  );
  assert.equal(still.pass, false);
  assert.match(still.reason, /cascade 3: frame 22 cast 0, the rule 1/);
});

const checkSchedule = (module) => {
  const records = RECORDS();
  // The switch on but every cascade drawn every frame: nothing kept.
  records[1] = pageRecord("amortize-on", {
    schedule: SCHEDULES["amortize-off"],
  });
  const verdicts = byId(module.csmAmortizeCellVerdicts(records));
  const still = verdicts.get(ID("amortize-on", "still-schedule"));
  assert.equal(still.pass, false);
  assert.equal(still.notRun, undefined);
  assert.match(still.reason, /cascade 2: .*cascade 3: /);
  assert.equal(verdicts.get(ID("amortize-on", "pan-casts")).pass, true);
};

test("a page with the switch on that never keeps a layer fails still-schedule, not pan-casts", () => {
  checkSchedule(verdictsModule);
});

test("a layer kept one frame too long on a still frame fails still-schedule", () => {
  const records = RECORDS();
  // Cascade 3 should draw at frame 27 (4 frames after 23).
  records[1] = pageRecord("amortize-on", {
    schedule: withCast(SCHEDULES["amortize-on"], 3, 27, "0"),
  });
  const still = byId(csmAmortizeCellVerdicts(records)).get(
    ID("amortize-on", "still-schedule"),
  );
  assert.equal(still.pass, false);
  assert.match(still.reason, /cascade 3: .*frame 27 cast 0, the rule 1/);
});

test("without the encoder-calls window the cast verdicts read NOT RUN, naming the reader; identity is still judged", () => {
  const records = [
    pageRecord("amortize-off", { readers: false }),
    pageRecord("amortize-on", { readers: false }),
    pageRecord("toggle", { readers: false }),
  ];
  const verdicts = byId(csmAmortizeCellVerdicts(records));
  for (const page of ["amortize-on", "toggle"]) {
    assert.equal(verdicts.get(ID(page, "frames-identical")).pass, true);
    for (const name of ["pan-casts", "still-schedule"]) {
      const verdict = verdicts.get(ID(page, name));
      assert.equal(verdict.notRun, true);
      assert.match(verdict.reason, /--readers encoder-calls/);
    }
  }
});

test("a control page without a cast pass on a pan frame reads NOT RUN, never a vacuous pass", () => {
  const records = RECORDS();
  records[0] = pageRecord("amortize-off", {
    schedule: withCast(SCHEDULES["amortize-off"], 3, 9, "0"),
  });
  const verdicts = byId(csmAmortizeCellVerdicts(records));
  const pan = verdicts.get(ID("amortize-on", "pan-casts"));
  assert.equal(pan.notRun, true);
  assert.match(pan.reason, /cascade 3 frame 9/);
  assert.equal(verdicts.get(ID("amortize-on", "still-schedule")).notRun, true);
});

test("an unpinned frame number, a short sequence or a missing page reads NOT RUN on all three", () => {
  const unpinned = RECORDS();
  unpinned[1].frameSequence.frameNumber.end += 3;
  const short = RECORDS();
  short[2].frameSequence.frames.pop();
  const noControl = RECORDS().slice(1);
  for (const [records, page, pattern] of [
    [unpinned, "amortize-on", /frame-number-mismatch/],
    [short, "toggle", /drew 31 frames, not 32/],
    [noControl, "toggle", /amortize-off: the page did not run/],
  ]) {
    const verdicts = byId(csmAmortizeCellVerdicts(records));
    for (const name of CSM_AMORTIZE_VERDICT_NAMES) {
      const verdict = verdicts.get(ID(page, name));
      assert.equal(verdict.notRun, true, `${page} ${name}`);
      assert.match(verdict.reason, pattern);
    }
  }
});

test("the verdicts reach the landing probe's verdict list", () => {
  const ids = landingVerdicts(RECORDS(), null).map((v) => v.id);
  for (const page of ["amortize-on", "toggle"]) {
    for (const name of CSM_AMORTIZE_VERDICT_NAMES) {
      assert.ok(ids.includes(ID(page, name)), ID(page, name));
    }
  }
});

test("mutant: frame identity skipped goes red", async () => {
  const mutant = await importMutated(VERDICTS_FILE, [
    ["    pass: identity.identical,\n", "    pass: true,\n"],
  ]);
  checkIdentity(verdictsModule);
  assert.throws(() => checkIdentity(mutant), assert.AssertionError);
});

test("mutant: the deficit check skipped goes red", async () => {
  const mutant = await importMutated(VERDICTS_FILE, [
    [
      "  if (deficits.length === 0) {",
      "  if (true || deficits.length === 0) {",
    ],
  ]);
  checkDeficit(verdictsModule);
  assert.throws(() => checkDeficit(mutant), assert.AssertionError);
});

test("mutant: the still-frame schedule check skipped goes red", async () => {
  const mutant = await importMutated(VERDICTS_FILE, [
    [
      "      if (wrong.length === 0) {",
      "      if (true || wrong.length === 0) {",
    ],
  ]);
  checkSchedule(verdictsModule);
  assert.throws(() => checkSchedule(mutant), assert.AssertionError);
});
