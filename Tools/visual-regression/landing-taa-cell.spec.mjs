// landing-taa-cell.spec.mjs: the TAA cell's scores, refusals and verdicts on synthetic frames with known answers.
//
// @purpose Node spec of two classes, in one case table asserted by one loop: "an acceptance score that cannot tell a ghosting resolve from a clean one" and "a score that reads sub-pixel position as ghosting energy or as blur width" (no ghost; a ghost of known size; a sharp 2 px and 1 px trail; a whole-image shift either way and between phases; a ghost 4 px behind; a rightward motion; a still frame with known noise; a rotated sky; an ideal step, a box blur and a Gaussian blur at several sub-pixel phases; a frame-number mismatch between runs; frames drawn between the kit's; a wrong motion step; pipelines pending; the other renderer; a refused camera step; a renderer without TAA; the translation not judged; a set that measures nothing; a dial given a bad value; the private dial off the control's rig) through lib/landing-taa-verdicts.mjs and the landing stage, the still window's per-frame M3 and still displacement (mean, minimum, maximum), a set's frame differences, and the refusals of a score measured over nothing (no still object, no sky, a faint bar, no motion, bars too close, a short sequence); plus the flat quads and the dial response by their registered criteria, the paired base-report comparison (better, within, worse, mixed; one row per rule), the cell's registration (judging phases, the still window, the quads between the windows, the geometry's answer), the geometry against the calibration frames, the base frames scored, the frame digest identity and the wiring through lib/landing-verdicts.mjs.
// @status ACTIVE
//
// THE FRAMES. 128x6 RGBA, built from coverage: a neutral sky and two bars 10 px
// wide of green chroma 200 at x 40 and 80, each pixel the covered fraction of
// its box (an ideal anti-aliased frame, so a sub-pixel phase is exact), the
// bars moving 2 px a motion step. Three still frames, four motion frames, the
// scores read from motion step 2 (frames 4 to 6). Every frame lives in memory;
// `readImage` maps a capture path to it. Each case lays a known change over the
// TAA-off frames for its TAA-on page and names the number the scores must read.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import nodePath from "node:path";
import test from "node:test";

import {
  compareKind,
  dialResponseVerdict,
  knownQuadVerdict,
  NO_TAA_REASON,
  taaCellVerdicts,
} from "./lib/landing-taa-verdicts.mjs";
import { frameSequenceDigestIdentity } from "./lib/frame-sequence-steps.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  TAA_CALIBRATION_PHASES,
  TAA_CELLS,
  TAA_CONTROL_CRITERIA,
  TAA_FLAT_QUADS,
  TAA_MOTION_FRAMES,
  TAA_QUAD_BARS,
  TAA_QUAD_EXPECTED,
  TAA_QUAD_VIEW,
  TAA_SCORED_FROM_STEP,
  TAA_SCORE_TERMS,
  TAA_START_PHASES,
  TAA_STILL_FRAMES,
  TAA_YAW_RADIANS_PER_FRAME,
} from "./lib/landing-taa-cells.mjs";
import { quadDialViolations } from "./lib/landing-quad-dial.mjs";
import {
  expectedQuadGrowth,
  quadExtents,
  screenColumn,
} from "./lib/taa-quad-geometry.mjs";
import { compareArms, landingVerdicts } from "./lib/landing-verdicts.mjs";
import { groupArms } from "./lib/metrics/merge-landing-reports.mjs";
import {
  boxedEdge,
  samplingAliasTerm,
} from "./lib/metrics/taa-resolve-scores.mjs";
import {
  relativizeFramePaths,
  resolveFramePaths,
} from "./lib/report-frame-paths.mjs";
import rig from "./rigs/taa-sky-bars.mjs";

const W = 128;
const H = 6;
const SKY = 10;
const BAR = 200;
const BARS = [40, 80];
const BAR_WIDTH = 10;
const SHIFT = 2;
const STILL = 3;
const MOTION = 4;
const FRAMES = STILL + MOTION;
const stepOf = (index) => Math.min(MOTION, Math.max(0, index - STILL + 1));
const isStill = (index) => index < STILL;

/** The covered fraction of the pixel [x, x + 1) by [a, b). */
const box = (a, b) => (x) => Math.max(0, Math.min(b, x + 1) - Math.max(a, x));

/** Bars shifted by `shift`, `width` wide, with extra coverage laid over. */
const barsAt =
  (shift, { width = BAR_WIDTH, extra = () => 0 } = {}) =>
  (x) =>
    Math.min(
      1,
      BARS.reduce((s, a) => s + box(a + shift, a + shift + width)(x), 0) +
        extra(x),
    );

/** Bars whose edges are blurred: Gaussian `sigma`, or a box `boxWidth` px. */
const blurredBars =
  (shift, { sigma = null, boxWidth = null }) =>
  (x) => {
    let sum = 0;
    for (const a of BARS) {
      const lo = a + shift;
      const hi = lo + BAR_WIDTH;
      if (sigma !== null) {
        sum += boxedEdge(x, lo, sigma) - boxedEdge(x, hi, sigma);
      } else {
        const n = 2000;
        for (let k = 0; k < n; k++) {
          const t = x + (k + 0.5) / n;
          sum +=
            Math.max(
              0,
              Math.min(hi, t + boxWidth / 2) - Math.max(lo, t - boxWidth / 2),
            ) /
            boxWidth /
            n;
        }
      }
    }
    return Math.min(1, sum);
  };

/**
 * A frame: a sky (`sky(x)`, neutral, `skyGreen` more on green) and green
 * coverage `cover(x)` of level `bar`, `lift` on every channel; the rows of
 * `fullRows` covered whole.
 */
function frame(
  cover,
  { sky = () => SKY, lift = 0, bar = BAR, skyGreen = 0, fullRows = [] } = {},
) {
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const f = fullRows.includes(y) ? 1 : cover(x);
      const s = sky(x);
      const rb = Math.round(s * (1 - f)) + lift;
      const g = Math.round((s + skyGreen) * (1 - f) + f * bar) + lift;
      data.set([rb, g, rb, 255], (y * W + x) * 4);
    }
  }
  return { width: W, height: H, data };
}

const sha = (f) => crypto.createHash("sha256").update(f.data).digest("hex");

/**
 * One set's records and in-memory frames. `pages` maps a page name to
 * `{role, kind?, phase?, taaOn?, frameOf(index), patch?(record)}`; the
 * reference's frames are the default TAA-off bars moving `direction * SHIFT`
 * px a step.
 */
function buildSet({
  pages,
  direction = -1,
  run = 0,
  renderer = "webgpu",
  cell = "E-TAA-test",
  motion = "yaw",
  store,
  extraTaa = {},
  tag = "",
  root = null,
  differences = [],
}) {
  const offFrame = (index) => frame(barsAt(direction * SHIFT * stepOf(index)));
  const records = [];
  const scoredPages = [];
  const variants = {};
  for (const [name, spec] of Object.entries(pages)) {
    const phase = spec.phase ?? 600;
    if (spec.role === "scored") {
      scoredPages.push({ page: name, kind: spec.kind ?? "on", phase });
    }
    variants[name] = { taaEnabled: spec.taaOn === true };
    const frames = [];
    for (let i = 0; i < FRAMES; i++) {
      const f = spec.frameOf ? spec.frameOf(i, offFrame) : offFrame(i);
      const path =
        root === null
          ? `mem:${tag}${cell}:${run}:${renderer}:${name}:${i}`
          : nodePath.join(root, `${name}-f${i}.png`);
      store.set(path, f);
      frames.push({
        index: i,
        pendingBefore: 0,
        pendingAfter: 0,
        motionStep: stepOf(i),
        capture: { name: `${name}-f${i}`, path, sha256: sha(f) },
      });
    }
    const record = {
      run,
      cell,
      renderer,
      page: name,
      notRun: null,
      capture: {
        ...frames.at(-1).capture,
        sequence: frames.map((f) => f.capture.sha256),
        sequencePaths: frames.map((f) => f.capture.path),
      },
      frameSequence: {
        frames,
        frameNumber: {
          target: phase,
          available: true,
          pinned: true,
          before: 120,
          after: phase - 1,
          rendered: phase - 121,
          start: phase,
          end: phase + FRAMES - 1,
        },
        cameraMotion: { spec: {}, failure: null },
        stop: { reason: "max-frames", frames: FRAMES },
      },
    };
    spec.patch?.(record);
    records.push(record);
  }
  const taa = {
    stillFrames: STILL,
    motionFrames: MOTION,
    scoredFromStep: 2,
    terms: TAA_SCORE_TERMS,
    sets: [
      {
        name: "forward",
        motion,
        referencePage: "off-a",
        floorPage: "off-b",
        referencePhase: 600,
        scoredPages,
        differences,
      },
    ],
    ...extraTaa,
  };
  return { records, cells: { [cell]: { taa, variants } } };
}

/** The TAA-on page of a case: frame `index` from `cover(index)`; still frames marked so they are not the TAA-off ones. */
const onPage = (frameOf, extra = {}) => ({
  role: "scored",
  taaOn: true,
  frameOf: (i, off) => {
    const f = frameOf(i, off);
    if (isStill(i)) {
      f.data[0] += 1;
    }
    return f;
  },
  ...extra,
});

const OFF_PAGES = Object.freeze({
  "off-a": { role: "reference" },
  "off-b": { role: "floor" },
});

/** Score one TAA-on page against the default set; the verdicts. */
function scoreOn(frameOf, { direction = -1, extra = {}, patchOn } = {}) {
  const store = new Map();
  const { records, cells } = buildSet({
    pages: {
      ...OFF_PAGES,
      "on-p600": onPage(frameOf, patchOn ? { patch: patchOn } : {}),
    },
    direction,
    store,
    ...extra,
  });
  return taaCellVerdicts(records, null, {
    cells,
    readImage: (path) => store.get(path),
  });
}

/** A motion frame of the case, the still frames left as the TAA-off ones. */
const inMotion = (cover) => (i, off) =>
  isStill(i) ? off(i) : frame(cover(-SHIFT * stepOf(i)));

const at = (object, path) =>
  path.split(".").reduce((value, key) => value?.[key], object);

const MEASURED = "E-TAA-test:webgpu:run0:forward:taa-scores-measured";
const ON = "scores.pages.on-p600";
const K8_WIDTH = (2.5631 * 2) / Math.sqrt(12);
const G6_WIDTH = 2.5631 * 0.6;

/**
 * A base run written into one folder, its report relativised as the probe's
 * receipt writes it, then read from another folder (the bank) as
 * `--base-report` reads it; the tip run compares against it. `moveFrames`:
 * the frames moved with the report, or left behind.
 */
function bankedBase({ moveFrames }) {
  const written = nodePath.resolve("lane-output-of-the-base-run");
  const bank = nodePath.resolve("bank-of-the-base-run");
  const baseStore = new Map();
  const base = buildSet({
    pages: { ...OFF_PAGES, "on-p600": onPage((i, off) => off(i)) },
    store: baseStore,
    root: written,
  });
  const report = { pages: relativizeFramePaths(base.records, written) };
  const read = resolveFramePaths(
    report,
    nodePath.join(bank, "landing-cells-report.json"),
  );
  const store = new Map();
  if (moveFrames) {
    for (const [file, f] of baseStore) {
      store.set(nodePath.join(bank, nodePath.relative(written, file)), f);
    }
  }
  const tip = buildSet({
    pages: { ...OFF_PAGES, "on-p600": onPage((i, off) => off(i)) },
    store,
    tag: "tip:",
  });
  const comparison = compareArms(
    groupArms(tip.records),
    groupArms(read.pages),
    {},
  );
  return taaCellVerdicts(tip.records, comparison, {
    cells: tip.cells,
    readImage: (file) => {
      if (!store.has(file)) {
        throw Object.assign(new Error(`ENOENT: no such file ${file}`), {
          code: "ENOENT",
          path: file,
        });
      }
      return store.get(file);
    },
  });
}

// THE TWO CLASSES: a score that cannot tell a ghosting resolve from a clean
// one, and a score that reads sub-pixel position as energy or as width. Each
// row: how the case is made, and what must be read (`tolerance` 1e-3 unless
// named).
const CASES = [
  {
    name: "no ghost: the TAA-on bars are the TAA-off bars",
    run: () => scoreOn((i, off) => off(i)),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.growth`]: 0,
      [`${ON}.m1.trail`]: 0,
      [`${ON}.m1.lead`]: 0,
      [`${ON}.displacement.lead`]: 0,
      [`${ON}.displacement.trail`]: 0,
      "scores.floor.m1.growth": 0,
      "scores.shiftPx": -2,
      "scores.scoredFrames": 3,
    },
  },
  {
    name: "a ghost of known size: a half-chroma line 2 px wide, 4 px behind, reads M1 trail 1 and moves no edge",
    run: () =>
      scoreOn(
        inMotion((s) =>
          barsAt(s, {
            extra: (x) =>
              BARS.some(
                (a) => box(a + s + BAR_WIDTH + 4, a + s + BAR_WIDTH + 6)(x) > 0,
              )
                ? 0.5
                : 0,
          }),
        ),
      ),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.trail`]: 1,
      [`${ON}.m1.lead`]: 0,
      [`${ON}.displacement.lead`]: 0,
      [`${ON}.displacement.trail`]: 0,
    },
  },
  {
    name: "K1 a sharp 2 px trail reads M1 trail 2 and moves the trailing edge 2 px",
    run: () => scoreOn(inMotion((s) => barsAt(s, { width: BAR_WIDTH + 2 }))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.trail`]: 2,
      [`${ON}.displacement.trail`]: 2,
      [`${ON}.displacement.lead`]: 0,
    },
  },
  {
    name: "K2 a sharp 1 px trail reads its energy: M1 trail 1",
    run: () => scoreOn(inMotion((s) => barsAt(s, { width: BAR_WIDTH + 1 }))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.trail`]: 1,
      [`${ON}.m1.lead`]: 0,
      [`${ON}.displacement.trail`]: 1,
    },
  },
  {
    name: "K3 a whole-image shift of 1.5 px toward the trail, no ghost: M1 trail 0 and lead 0, the shift in the displacement alone",
    run: () => scoreOn(inMotion((s) => barsAt(s + 1.5))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.trail`]: 0,
      [`${ON}.m1.lead`]: 0,
      [`${ON}.displacement.lead`]: 1.5,
      [`${ON}.displacement.trail`]: 1.5,
    },
  },
  {
    name: "K3 a whole-image shift of 1.5 px toward the lead, no ghost: M1 0 and 0, the displacement -1.5",
    run: () => scoreOn(inMotion((s) => barsAt(s - 1.5))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.trail`]: 0,
      [`${ON}.m1.lead`]: 0,
      [`${ON}.displacement.lead`]: -1.5,
      [`${ON}.displacement.trail`]: -1.5,
    },
  },
  {
    name: "a whole-image shift of a quarter pixel between the phases: M1 0, the displacement 0.25",
    run: () => scoreOn(inMotion((s) => barsAt(s + 0.25))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.trail`]: 0,
      [`${ON}.displacement.lead`]: 0.25,
      [`${ON}.displacement.trail`]: 0.25,
    },
  },
  {
    name: "K4 a half-chroma ghost 1 px wide, 4 px behind, reads M1 trail 0.5",
    run: () =>
      scoreOn(
        inMotion((s) =>
          barsAt(s, {
            extra: (x) =>
              BARS.some(
                (a) => box(a + s + BAR_WIDTH + 4, a + s + BAR_WIDTH + 5)(x) > 0,
              )
                ? 0.5
                : 0,
          }),
        ),
      ),
    verdict: MEASURED,
    numbers: { [`${ON}.m1.trail`]: 0.5, [`${ON}.displacement.trail`]: 0 },
  },
  {
    name: "K5 a rightward motion: a sharp 2 px trail on the LEFT reads M1 trail 2 and the trailing edge 2 px behind",
    run: () =>
      scoreOn(
        (i, off) => {
          if (isStill(i)) {
            return off(i);
          }
          const s = SHIFT * stepOf(i);
          return frame(barsAt(s - 2, { width: BAR_WIDTH + 2 }));
        },
        { direction: 1 },
      ),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.trail`]: 2,
      [`${ON}.displacement.trail`]: 2,
      [`${ON}.displacement.lead`]: 0,
      "scores.shiftPx": 2,
    },
  },
  {
    name: "a still frame with known noise: luma {0, 20, 0} over the three still frames reads M2 20 sqrt(2) / 3",
    run: () =>
      scoreOn((i, off) => (i === 1 ? frame(barsAt(0), { lift: 20 }) : off(i))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m2.meanStd`]: (20 * Math.SQRT2) / 3,
      [`${ON}.m2.edgeStd`]: (20 * Math.SQRT2) / 3,
      "scores.floor.m2.meanStd": 0,
    },
  },
  {
    name: "a rotated sky: the TAA-on sky one pixel over the TAA-off sky reads M4 20 on every scored frame",
    run: () => {
      const sky = (s) => (x) => SKY + 20 * ((x + s) % 2);
      const store = new Map();
      const { records, cells } = buildSet({
        pages: {
          "off-a": {
            role: "reference",
            frameOf: (i) => frame(barsAt(-SHIFT * stepOf(i)), { sky: sky(0) }),
          },
          "off-b": {
            role: "floor",
            frameOf: (i) => frame(barsAt(-SHIFT * stepOf(i)), { sky: sky(0) }),
          },
          "on-p600": onPage((i) =>
            frame(barsAt(-SHIFT * stepOf(i)), { sky: sky(1) }),
          ),
        },
        store,
      });
      return taaCellVerdicts(records, null, {
        cells,
        readImage: (p) => store.get(p),
      });
    },
    verdict: MEASURED,
    numbers: {
      [`${ON}.m4.mean`]: 20,
      [`${ON}.m4.max`]: 20,
      "scores.floor.m4.mean": 0,
    },
  },
  ...[0, 0.25, 0.5].map((phase) => ({
    name: `K7 an ideal anti-aliased step at sub-pixel phase ${phase} reads M3 width 0`,
    run: () =>
      scoreOn((i, off) => (isStill(i) ? frame(barsAt(phase)) : off(i))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m3.widthOn`]: 0,
      [`${ON}.m3.widthOff`]: 0,
      [`${ON}.m3.deltaMax`]: 0,
      // Every still frame moved by the phase.
      [`${ON}.displacement.still.left`]: phase,
      [`${ON}.displacement.still.right`]: phase,
      [`${ON}.displacement.still.leftMin`]: phase,
      [`${ON}.displacement.still.leftMax`]: phase,
    },
  })),
  ...[0, 0.25, 0.5, 0.75].map((phase) => ({
    name: `K8 one 2 px box blur at sub-pixel phase ${phase} reads one width: ${K8_WIDTH.toFixed(3)} px within 0.04`,
    run: () =>
      scoreOn((i, off) =>
        isStill(i) ? frame(blurredBars(phase, { boxWidth: 2 })) : off(i),
      ),
    verdict: MEASURED,
    tolerance: 0.04,
    numbers: { [`${ON}.m3.widthOn`]: K8_WIDTH },
  })),
  ...[0, 0.5].map((phase) => ({
    name: `one Gaussian blur of 0.6 px at sub-pixel phase ${phase} reads ${G6_WIDTH.toFixed(3)} px within 0.06`,
    run: () =>
      scoreOn((i, off) =>
        isStill(i) ? frame(blurredBars(phase, { sigma: 0.6 })) : off(i),
      ),
    verdict: MEASURED,
    tolerance: 0.06,
    numbers: { [`${ON}.m3.widthOn`]: G6_WIDTH },
  })),
  ...[
    [0.2, 0],
    [0.3, 0],
    [0.3, 0.5],
  ].map(([sigma, phase]) => ({
    name: `a light Gaussian blur of ${sigma} px at sub-pixel phase ${phase} reads ${(2.5631 * sigma).toFixed(3)} px within 0.06`,
    run: () =>
      scoreOn((i, off) =>
        isStill(i) ? frame(blurredBars(phase, { sigma })) : off(i),
      ),
    verdict: MEASURED,
    tolerance: 0.06,
    numbers: { [`${ON}.m3.widthOn`]: 2.5631 * sigma },
  })),
  {
    name: "a deficit: the TAA-on bar 1 px short at its leading edge reads M1 lead 1 and moves the leading edge 1 px",
    run: () =>
      scoreOn(inMotion((s) => barsAt(s + 1, { width: BAR_WIDTH - 1 }))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.m1.lead`]: 1,
      [`${ON}.m1.trail`]: 0,
      [`${ON}.displacement.lead`]: 1,
      [`${ON}.displacement.trail`]: 0,
    },
  },
  {
    name: "the still window, M3 on each frame: a 2 px box blur on one of the three still frames reads its width as the maximum, 0 as the minimum and a third as the mean",
    run: () =>
      scoreOn((i, off) =>
        i === 1 ? frame(blurredBars(0, { boxWidth: 2 })) : off(i),
      ),
    verdict: MEASURED,
    tolerance: 0.04,
    numbers: {
      [`${ON}.m3.deltaMax`]: K8_WIDTH,
      [`${ON}.m3.deltaMin`]: 0,
      [`${ON}.m3.delta`]: K8_WIDTH / 3,
      [`${ON}.m3.frames`]: STILL,
    },
  },
  {
    name: "the still window, the still displacement on each frame: one of the three still frames shifted 0.5 px reads 0.5 as the maximum, 0 as the minimum and a third as the mean",
    run: () => scoreOn((i, off) => (i === 2 ? frame(barsAt(0.5)) : off(i))),
    verdict: MEASURED,
    numbers: {
      [`${ON}.displacement.still.leftMax`]: 0.5,
      [`${ON}.displacement.still.leftMin`]: 0,
      [`${ON}.displacement.still.left`]: 0.5 / 3,
      [`${ON}.displacement.still.rightMax`]: 0.5,
      [`${ON}.displacement.still.swing`]: 0.5,
    },
  },
  {
    name: "the frame differences of a set: a page 10 levels brighter than another over the motion reads 10 over the edge region",
    run: () =>
      scoreOn(
        (i, off) =>
          isStill(i) ? off(i) : frame(barsAt(-SHIFT * stepOf(i)), { lift: 10 }),
        {
          extra: {
            differences: [
              {
                page: "on-p600",
                against: "off-b",
                kind: "on",
                againstKind: "off",
                phase: 600,
              },
            ],
          },
        },
      ),
    verdict: MEASURED,
    numbers: {
      "scores.differences.0.mean": 10,
      "scores.differences.0.frames": 3,
    },
  },
  ...[
    ["M2 over 0 edge pixels"],
    ["M3 over 0 edges"],
    ["the still displacement over 0 frames"],
  ].map(([clause]) => ({
    name: `a set whose still frames carry no object measures part of nothing: NOT RUN naming "${clause}"`,
    run: () => {
      const store = new Map();
      const bare = (i) =>
        isStill(i) ? frame(() => 0) : frame(barsAt(-SHIFT * stepOf(i)));
      const { records, cells } = buildSet({
        pages: {
          "off-a": { role: "reference", frameOf: bare },
          "off-b": { role: "floor", frameOf: bare },
          "on-p600": onPage(bare),
        },
        store,
      });
      return taaCellVerdicts(records, null, {
        cells,
        readImage: (p) => store.get(p),
      });
    },
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: clause,
  })),
  {
    name: "a set with no sky clear of the objects measures M4 over nothing: NOT RUN",
    run: () => {
      const store = new Map();
      const boxed = (i) =>
        frame(barsAt(-SHIFT * stepOf(i)), { fullRows: [0, H - 1] });
      const { records, cells } = buildSet({
        pages: {
          "off-a": { role: "reference", frameOf: boxed },
          "off-b": { role: "floor", frameOf: boxed },
          "on-p600": onPage(boxed),
        },
        store,
      });
      return taaCellVerdicts(records, null, {
        cells,
        readImage: (p) => store.get(p),
      });
    },
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "M4 over 0 sky pixels",
  },
  {
    name: "a bar standing less than the object level above its sky is not read: NOT RUN",
    run: () => {
      const store = new Map();
      const faint = (i) =>
        frame(barsAt(-SHIFT * stepOf(i)), { bar: 80, skyGreen: 50 });
      const { records, cells } = buildSet({
        pages: {
          "off-a": { role: "reference", frameOf: faint },
          "off-b": { role: "floor", frameOf: faint },
          "on-p600": onPage(faint),
        },
        store,
      });
      return taaCellVerdicts(records, null, {
        cells,
        readImage: (p) => store.get(p),
      });
    },
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "M1 and the displacement over 0 frames",
  },
  {
    name: "a motion whose TAA-off objects do not move measures no M1: NOT RUN",
    run: () => scoreOn((i, off) => off(i), { direction: 0 }),
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "M1 and the displacement over 0 frames",
  },
  {
    name: "bars closer than the span's clear margin are not read: NOT RUN",
    run: () => {
      const store = new Map();
      const close = (i) => {
        const s = -SHIFT * stepOf(i);
        return frame((x) =>
          Math.min(1, box(40 + s, 50 + s)(x) + box(56 + s, 66 + s)(x)),
        );
      };
      const { records, cells } = buildSet({
        pages: {
          "off-a": { role: "reference", frameOf: close },
          "off-b": { role: "floor", frameOf: close },
          "on-p600": onPage(close),
        },
        store,
      });
      return taaCellVerdicts(records, null, {
        cells,
        readImage: (p) => store.get(p),
      });
    },
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "measured over nothing",
  },
  {
    name: "a sequence short of its frames is NOT RUN",
    run: () =>
      scoreOn((i, off) => off(i), {
        patchOn: (r) => {
          r.frameSequence.frames.pop();
        },
      }),
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: `drew ${FRAMES - 1} of ${FRAMES} frames`,
  },
  {
    name: "a banked base report moved together with its frames still compares: its frame paths resolve against the report read",
    run: () => bankedBase({ moveFrames: true }),
    verdict: "E-TAA-test:webgpu:forward:on:m1.growth:vs-base",
    numbers: { meanChange: 0, "perPhase.0.tip": 0, "perPhase.0.base": 0 },
  },
  {
    name: "a banked base report whose frames are missing: its comparison reads NOT RUN base-frames-missing",
    run: () => bankedBase({ moveFrames: false }),
    verdict: "E-TAA-test:webgpu:forward:vs-base",
    notRun: true,
    reasonIncludes: "base-frames-missing",
  },
  {
    name: "a frame-number mismatch between runs: run 1's TAA-on page drew from 601, so run 1 is NOT RUN and run 0 is measured",
    run: () => {
      const store = new Map();
      const sets = [0, 1].map((run) =>
        buildSet({
          pages: {
            ...OFF_PAGES,
            "on-p600": onPage((i, off) => off(i), {
              patch:
                run === 1
                  ? (r) => {
                      r.frameSequence.frameNumber.start = 601;
                      r.frameSequence.frameNumber.after = 600;
                      r.frameSequence.frameNumber.end = 607;
                    }
                  : undefined,
            }),
          },
          run,
          store,
        }),
      );
      return taaCellVerdicts(
        sets.flatMap((s) => s.records),
        null,
        { cells: sets[0].cells, readImage: (p) => store.get(p) },
      );
    },
    verdict: "E-TAA-test:webgpu:run1:forward:taa-scores-measured",
    notRun: true,
    reasonIncludes: "on-p600: frame-number-mismatch",
    alsoMeasured: MEASURED,
  },
  {
    name: "frames drawn between the kit's frames: the pin's end reads one more than the frames, NOT RUN",
    run: () =>
      scoreOn((i, off) => off(i), {
        patchOn: (r) => {
          r.frameSequence.frameNumber.end += 1;
        },
      }),
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "frame-number-mismatch",
  },
  {
    name: "a frame drawn at the wrong motion step is NOT RUN",
    run: () =>
      scoreOn((i, off) => off(i), {
        patchOn: (r) => {
          r.frameSequence.frames[5].motionStep = 4;
        },
      }),
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "drew motion step",
  },
  {
    name: "a frame drawn with pipelines pending is NOT RUN",
    run: () =>
      scoreOn((i, off) => off(i), {
        patchOn: (r) => {
          r.frameSequence.frames[4].pendingBefore = 2;
        },
      }),
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "pipelines pending",
  },
  {
    name: "a page that ran on the other renderer is NOT RUN",
    run: () =>
      scoreOn((i, off) => off(i), {
        patchOn: (r) => {
          r.rendererCheck = { match: false, reason: "renderer-mismatch" };
        },
      }),
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "another renderer",
  },
  {
    name: "a page whose camera step was refused is NOT RUN",
    run: () =>
      scoreOn((i, off) => off(i), {
        patchOn: (r) => {
          r.frameSequence.cameraMotion.failure = {
            frame: 3,
            reason: "no camera",
          };
        },
      }),
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "camera-motion-refused",
  },
  {
    name: "a renderer without TAA: a WebGL set is NOT RUN, never a PASS or a FAIL",
    run: () => scoreOn((i, off) => off(i), { extra: { renderer: "webgl" } }),
    verdict: "E-TAA-test:webgl:run0:forward:taa",
    notRun: true,
    reasonIncludes: NO_TAA_REASON,
  },
  {
    name: "the translation, while NEW-GA-P0-173 is open: measured and NOT RUN naming the row",
    run: () =>
      scoreOn((i, off) => off(i), {
        extra: {
          motion: "translate",
          extraTaa: { notJudged: { row: "NEW-GA-P0-173", why: "test" } },
        },
      }),
    verdict: "E-TAA-test:webgpu:run0:forward:taa-m1-translate",
    notRun: true,
    reasonIncludes: "NEW-GA-P0-173",
  },
  {
    name: "K10 a set whose TAA-off frames carry no object measures nothing: NOT RUN, not a PASS",
    run: () => {
      const store = new Map();
      const empty = () => frame(() => 0);
      const { records, cells } = buildSet({
        pages: {
          "off-a": { role: "reference", frameOf: empty },
          "off-b": { role: "floor", frameOf: empty },
          "on-p600": onPage(empty),
        },
        store,
      });
      return taaCellVerdicts(records, null, {
        cells,
        readImage: (p) => store.get(p),
      });
    },
    verdict: MEASURED,
    notRun: true,
    reasonIncludes: "measured over nothing",
  },
  {
    name: "a dial given a bad value: a blend weight of 1.5 is refused by the stage before a browser",
    run: () =>
      refusalOf({
        ...rig,
        id: "taa-sky-bars-control",
        dials: {
          ...rig.dials,
          taaEnabled: true,
          taaBlendWeightNegativeControl: 1.5,
        },
      }),
    refusal: "rig-dial-unsupported",
    messageIncludes: "taaBlendWeightNegativeControl=1.5",
  },
  {
    name: "K11 the private blend-weight dial on the yaw rig is refused: it is the negative control's only",
    run: () =>
      refusalOf({
        ...rig,
        dials: {
          ...rig.dials,
          taaEnabled: true,
          taaBlendWeightNegativeControl: 0.05,
        },
      }),
    refusal: "rig-dial-unsupported",
    messageIncludes: "negative control's only",
  },
];

/** The stage's answer to a rig: refused (its reason and message) or not. */
function refusalOf(stagedRig) {
  try {
    landingStagePayload(stagedRig);
    return { refused: false };
  } catch (error) {
    return { refused: true, reason: error.reason, message: error.message };
  }
}

for (const c of CASES) {
  test(`TAA cell class: ${c.name}`, () => {
    const outcome = c.run();
    if (c.refusal !== undefined) {
      assert.equal(outcome.refused, true, "the stage must refuse");
      assert.equal(outcome.reason, c.refusal);
      assert.ok(
        outcome.message.includes(c.messageIncludes),
        `the refusal names ${c.messageIncludes}: ${outcome.message}`,
      );
      return;
    }
    const verdict = outcome.find((v) => v.id === c.verdict);
    assert.ok(
      verdict,
      `no verdict ${c.verdict} among ${outcome.map((v) => v.id).join(", ")}`,
    );
    if (c.notRun) {
      assert.equal(verdict.notRun, true, `${c.verdict} must be NOT RUN`);
      assert.equal(verdict.pass, false);
      assert.ok(
        String(verdict.reason).includes(c.reasonIncludes),
        `the reason names ${c.reasonIncludes}: ${verdict.reason}`,
      );
    } else {
      assert.equal(
        verdict.pass,
        true,
        verdict.reason ?? JSON.stringify(verdict),
      );
      assert.equal(verdict.notRun, undefined);
    }
    for (const [path, want] of Object.entries(c.numbers ?? {})) {
      const got = at(verdict, path);
      assert.ok(
        Number.isFinite(got) && Math.abs(got - want) <= (c.tolerance ?? 1e-3),
        `${path} reads ${got}, the case's known answer is ${want} within ${c.tolerance ?? 1e-3}`,
      );
    }
    if (c.alsoMeasured !== undefined) {
      const other = outcome.find((v) => v.id === c.alsoMeasured);
      assert.equal(other?.pass, true, `${c.alsoMeasured} stays measured`);
    }
  });
}

test("a TAA-on page that drew the TAA-off frames is NOT RUN taa-not-observed", () => {
  const store = new Map();
  const { records, cells } = buildSet({
    pages: { ...OFF_PAGES, "on-p600": { role: "scored", taaOn: true } },
    store,
  });
  const verdict = taaCellVerdicts(records, null, {
    cells,
    readImage: (p) => store.get(p),
  }).find((v) => v.id === MEASURED);
  assert.equal(verdict?.notRun, true);
  assert.match(String(verdict?.reason), /taa-not-observed/);
});

test("the sampling alias term's light branch, a Poisson sum, equals its series", () => {
  for (const sigma of [0.005, 0.015, 0.03]) {
    for (const p of [0.1, 0.37, 0.5, 0.83]) {
      const a = 2 * Math.PI * Math.PI * sigma * sigma;
      let series = p * (1 - p) - 1 / 6;
      for (let k = 1; k <= 20000; k++) {
        series +=
          ((1 - Math.exp(-a * k * k)) * Math.cos(2 * Math.PI * k * p)) /
          (Math.PI * Math.PI * k * k);
      }
      const got = samplingAliasTerm(sigma, p);
      assert.ok(
        Math.abs(got - series) <= 2e-5,
        `sigma ${sigma} p ${p}: ${got} against the series' ${series}`,
      );
    }
  }
  assert.equal(samplingAliasTerm(0, 0.25), 0.25 * 0.75 - 1 / 6);
});

test("the flat quads by the registered criteria: the geometry's answer over the frames M1 measured passes, each miss fails, no quad page is NOT RUN", () => {
  const expected = {
    perStep: [
      { step: 2, growth: 3 },
      { step: 3, growth: 2.5 },
      { step: 4, growth: 3.5 },
    ],
  };
  const control = {
    criteria: TAA_CONTROL_CRITERIA,
    quadKind: "quad",
    expected,
  };
  // Frames 4 and 5 are motion steps 2 and 3 of a three-frame still window.
  const quadPage = (growth, { lead = 0, dl = 0, dt = 0 } = {}) => ({
    stillFrames: STILL,
    pages: {
      "quad-p600": {
        kind: "quad",
        phase: 600,
        m1: { growth, lead, indices: [4, 5], frames: 2 },
        displacement: { lead: dl, trail: dt },
      },
    },
  });
  const ok = knownQuadVerdict("q", control, quadPage(2.8));
  assert.equal(ok.pass, true, ok.reason ?? JSON.stringify(ok));
  assert.equal(ok.expected, 2.75, "the mean of steps 2 and 3, not of 2 to 4");
  assert.match(ok.says, /does not prove/);
  for (const [label, scores, check] of [
    ["a count off by 0.2 px", quadPage(2.95), "growth"],
    ["a deficit", quadPage(2.75, { lead: 0.01 }), "lead"],
    ["a moved leading edge", quadPage(2.75, { dl: 0.01 }), "displacement"],
    ["a moved trailing edge", quadPage(2.75, { dt: -0.01 }), "displacement"],
  ]) {
    const v = knownQuadVerdict("q", control, scores);
    assert.equal(v.pass, false, label);
    assert.equal(v.checks[check], false, label);
  }
  assert.equal(
    knownQuadVerdict("q", control, { stillFrames: STILL, pages: {} }).notRun,
    true,
  );
});

test("the dial response by the registered criteria: frames apart from the history-off frames and in order pass, each miss fails", () => {
  const control = {
    criteria: TAA_CONTROL_CRITERIA,
    floorKind: "bw-1",
    defaultKind: "bw-0.1",
    lowerKind: "bw-0.03",
  };
  const rows = (pairs) => ({
    differences: [603, 609, 615].flatMap((phase, i) => [
      { kind: "bw-0.1", againstKind: "bw-1", phase, mean: pairs[i][0] },
      { kind: "bw-0.03", againstKind: "bw-1", phase, mean: pairs[i][1] },
    ]),
  });
  const dial = (pairs) => dialResponseVerdict("d", control, rows(pairs));
  const ok = dial([
    [2, 2.5],
    [3, 3],
    [1, 1.5],
  ]);
  assert.equal(ok.pass, true, ok.reason ?? JSON.stringify(ok));
  assert.match(ok.says, /reaches the resolve/);
  for (const [label, pairs, check] of [
    [
      "the default weight within rounding of the history off",
      [
        [0.5, 2],
        [3, 3],
        [2, 2],
      ],
      "differsDefault",
    ],
    [
      "the lower weight within rounding of the history off",
      [
        [2, 3],
        [3, 3],
        [0.9, 0.95],
      ],
      "differsLower",
    ],
    [
      "more history moving the frames less",
      [
        [2, 3],
        [3, 2.9],
        [2, 2],
      ],
      "ordered",
    ],
  ]) {
    const v = dial(pairs);
    assert.equal(v.pass, false, label);
    assert.equal(v.checks[check], false, label);
  }
  assert.equal(dialResponseVerdict("d", control, {}).notRun, true);
});

// The paired comparison, one row per rule: tip and base by start phase.
const COMPARE_CASES = [
  {
    name: "identical builds read within on every phase",
    tip: [0.1, 0.2, 0.3],
    base: [0.1, 0.2, 0.3],
    word: "within",
  },
  {
    name: "a change under the floor reads within",
    tip: [0.11, 0.19, 0.31],
    base: [0.1, 0.2, 0.3],
    word: "within",
  },
  {
    name: "one sign at every phase and the floor reached: better",
    tip: [0.07, 0.17, 0.27],
    base: [0.1, 0.2, 0.3],
    word: "better",
  },
  {
    name: "one sign at every phase and the floor reached: worse, the FAIL",
    tip: [0.13, 0.23, 0.33],
    base: [0.1, 0.2, 0.3],
    word: "worse",
    pass: false,
  },
  {
    name: "over the floor with signs that disagree: mixed",
    tip: [0.05, 0.25, 0.3],
    base: [0.1, 0.2, 0.3],
    word: "mixed",
  },
  {
    name: "worse at two phases and unchanged at the third: mixed, and it fails (the changes average past the floor the worse way)",
    tip: [0.6, 0.6, 0.1],
    base: [0.1, 0.1, 0.1],
    word: "mixed",
    pass: false,
  },
  {
    name: "the phase swing cancels: a base whose phases swing 1 px and a tip 0.03 lower at each reads better",
    tip: [0.97, 0.47, -0.03],
    base: [1, 0.5, 0],
    word: "better",
  },
  {
    name: "a signed displacement is judged by its size: -0.6 against +0.2 is worse",
    term: "displacement.lead",
    tip: [-0.6, -0.6, -0.6],
    base: [0.2, 0.2, 0.2],
    word: "worse",
    pass: false,
  },
  {
    name: "a signed displacement is judged by its size: -0.1 against +0.5 is better",
    term: "displacement.lead",
    tip: [-0.1, -0.1, -0.1],
    base: [0.5, 0.5, 0.5],
    word: "better",
  },
  {
    name: "a term registered as required better fails on within",
    required: "better",
    tip: [0.1, 0.2, 0.3],
    base: [0.1, 0.2, 0.3],
    word: "within",
    pass: false,
  },
  {
    name: "a phase with no base phase to pair with is NOT RUN",
    tip: [0.1, 0.2, 0.3],
    base: [0.1, 0.2, 0.3],
    basePhases: [603, 609, 621],
    notRun: true,
  },
  {
    name: "a base with a phase the tip lacks is NOT RUN",
    tip: [0.1, 0.2, 0.3],
    base: [0.1, 0.2, 0.3, 0.4],
    basePhases: [603, 609, 615, 621],
    notRun: true,
  },
];

for (const c of COMPARE_CASES) {
  test(`against a base report, paired by phase: ${c.name}`, () => {
    const term = c.term ?? "m1.growth";
    const better = term.startsWith("displacement") ? "nearZero" : "lower";
    const terms = {
      [term]: {
        floor: 0.02,
        better,
        ...(c.required ? { required: c.required } : {}),
      },
    };
    const [head, key] = term.split(".");
    const page = (value, phase) => ({ phase, [head]: { [key]: value } });
    const phases = [603, 609, 615];
    const verdict = compareKind(
      "k",
      terms,
      c.tip.map((v, i) => page(v, phases[i])),
      c.base.map((v, i) => page(v, (c.basePhases ?? phases)[i])),
    )[0];
    if (c.notRun) {
      assert.equal(verdict.notRun, true);
      return;
    }
    assert.equal(verdict.word, c.word, JSON.stringify(verdict));
    assert.equal(
      verdict.pass,
      c.pass ?? true,
      verdict.reason ?? JSON.stringify(verdict),
    );
    assert.equal(verdict.perPhase.length, 3);
  });
}

test("the cell's registration: the judging phases were never scored, the still window spans two ramp periods, the quads stay between the windows at every scored heading and the known answer is the geometry's", () => {
  assert.deepEqual([...TAA_START_PHASES], [603, 609, 615]);
  for (const phase of TAA_START_PHASES) {
    assert.equal(TAA_CALIBRATION_PHASES.includes(phase), false, `${phase}`);
  }
  assert.ok(TAA_STILL_FRAMES >= 2 * 17.8, `${TAA_STILL_FRAMES} frames`);
  for (const [cell, row] of Object.entries(TAA_CELLS)) {
    assert.equal(row.taa.stillFrames, TAA_STILL_FRAMES, cell);
    for (const [page, variant] of Object.entries(row.variants)) {
      assert.equal(
        variant.frameSequence.maxFrames,
        TAA_STILL_FRAMES + TAA_MOTION_FRAMES,
        `${cell} ${page}`,
      );
    }
  }
  const steps = [];
  for (let step = TAA_SCORED_FROM_STEP; step <= TAA_MOTION_FRAMES; step++) {
    steps.push(step);
  }
  assert.equal(TAA_QUAD_EXPECTED.perStep.length, steps.length);
  for (const step of steps) {
    const heading = step * TAA_YAW_RADIANS_PER_FRAME;
    for (const bar of TAA_QUAD_BARS) {
      const q = quadExtents(TAA_QUAD_VIEW, heading, bar);
      assert.ok(
        q.near - q.edge >= 3.4 - 1e-6,
        `step ${step}: near ${q.near - q.edge}`,
      );
      assert.ok(
        q.far - q.edge <= 6.9 + 1e-6,
        `step ${step}: far ${q.far - q.edge}`,
      );
    }
    const row = TAA_QUAD_EXPECTED.perStep.find((r) => r.step === step);
    assert.equal(
      row.growth,
      expectedQuadGrowth(TAA_QUAD_VIEW, heading, TAA_QUAD_BARS),
    );
  }
  assert.ok(Math.abs(TAA_QUAD_EXPECTED.growth - 2.9785) < 1e-3);
  const quadPage = TAA_CELLS["E-TAA-control"].variants["quad-p603"];
  assert.equal(quadPage.taaEnabled, false);
  assert.deepEqual(quadPage.flatQuads, TAA_FLAT_QUADS);
  assert.equal(quadDialViolations(quadPage.flatQuads).length, 0);
});

test("the geometry: a level camera's screen column of the rig's bars matches the calibration frames' bar runs", () => {
  // Bar centres read off the calibration run's TAA-off frames (run ends a + b over 2).
  for (const [step, centres] of [
    [0, [360, 440, 520, 600, 680, 760]],
    [43, [209, 294, 376.5, 456, 533, 608]],
  ]) {
    TAA_QUAD_BARS.forEach((bar, i) => {
      const { x } = screenColumn(
        TAA_QUAD_VIEW,
        step * TAA_YAW_RADIANS_PER_FRAME,
        { lon: bar.lon, lat: bar.lat, height: bar.bottom },
      );
      assert.ok(Math.abs(x - centres[i]) <= 0.6, `step ${step} bar ${i}: ${x}`);
    });
  }
});

test("a base report's frames are scored: the same frames read within on every term, a ghost added reads worse", () => {
  const ghosted = inMotion((s) => barsAt(s, { width: BAR_WIDTH + 2 }));
  const run = (frameOf, tag) => {
    const store = new Map();
    const built = buildSet({
      pages: { ...OFF_PAGES, "on-p600": onPage(frameOf) },
      store,
      tag,
    });
    return { ...built, store };
  };
  const base = run((i, off) => off(i), "base:");
  const comparisonFor = () =>
    Object.fromEntries(
      base.records.map((r) => [
        `${r.cell}|${r.renderer}|${r.page}`,
        { sequenceFrames: { base: r.capture.sequencePaths } },
      ]),
    );
  for (const [label, frameOf, want] of [
    ["the same frames", (i, off) => off(i), "within"],
    ["a 2 px trail", ghosted, "worse"],
  ]) {
    const tip = run(frameOf, "tip:");
    const store = new Map([...base.store, ...tip.store]);
    const verdicts = taaCellVerdicts(tip.records, comparisonFor(), {
      cells: tip.cells,
      readImage: (p) => store.get(p),
    });
    const v = verdicts.find(
      (x) => x.id === "E-TAA-test:webgpu:forward:on:m1.growth:vs-base",
    );
    assert.equal(v?.word, want, `${label}: ${JSON.stringify(v)}`);
  }
});

test("the frame digest identity: equal lists are identical, a changed frame is named", () => {
  assert.equal(frameSequenceDigestIdentity(null, ["a"]), null);
  assert.deepEqual(frameSequenceDigestIdentity(["a", "b"], ["a", "b"]), {
    identical: true,
    baseFrames: 2,
    tipFrames: 2,
    differentFrames: 0,
    firstDifferent: null,
  });
  const changed = frameSequenceDigestIdentity(["a", "b", "c"], ["a", "x", "c"]);
  assert.equal(changed.identical, false);
  assert.equal(changed.firstDifferent, 1);
  assert.equal(frameSequenceDigestIdentity(["a"], ["a", "b"]).identical, false);
});

test("the wiring: compareArms compares the frame digests and carries the base frames, and landingVerdicts returns the TAA verdicts, M5 among them", () => {
  // The real cell's names, so the probe's own verdict path picks the pages up;
  // seven frames are not the cell's, so its scores read NOT RUN, while M5
  // reads the digests of the TAA-off pages against the base report's.
  const realPages = {
    "off-a": { role: "reference" },
    "off-b": { role: "floor" },
    "on-p603": onPage((i, off) => off(i), { phase: 603 }),
  };
  const tip = buildSet({
    pages: realPages,
    cell: "E-TAA-yaw",
    store: new Map(),
  });
  const sameBase = buildSet({
    pages: realPages,
    cell: "E-TAA-yaw",
    store: new Map(),
  });
  const changedBase = buildSet({
    pages: {
      ...realPages,
      "off-b": {
        role: "floor",
        frameOf: (i, off) => {
          const f = off(i);
          if (i === 3) {
            f.data[4] += 5;
          }
          return f;
        },
      },
    },
    cell: "E-TAA-yaw",
    store: new Map(),
  });
  const verdictsAgainst = (base) => {
    const comparison = compareArms(
      groupArms(tip.records),
      groupArms(base.records),
      {},
    );
    return { comparison, verdicts: landingVerdicts(tip.records, comparison) };
  };
  const same = verdictsAgainst(sameBase);
  assert.equal(
    same.comparison["E-TAA-yaw|webgpu|off-a"]?.sequence?.identical,
    true,
  );
  assert.equal(
    same.comparison["E-TAA-yaw|webgpu|off-a"]?.sequenceFrames?.base?.length,
    FRAMES,
  );
  const m5 = same.verdicts.find(
    (v) => v.id === "E-TAA-yaw:webgpu:off-a:taa-m5-identity",
  );
  assert.equal(m5?.pass, true, "M5 passes on identical digests");
  const scores = same.verdicts.find(
    (v) => v.id === "E-TAA-yaw:webgpu:run0:forward:taa-scores-measured",
  );
  assert.equal(scores?.notRun, true);
  assert.match(
    String(scores?.reason),
    new RegExp(`drew 7 of ${TAA_STILL_FRAMES + TAA_MOTION_FRAMES} frames`),
  );
  assert.equal(
    same.verdicts.some(
      (v) => v.id === "E-TAA-yaw:webgpu:on-p603:taa-m5-identity",
    ),
    false,
    "no M5 for a TAA-on page",
  );
  const changed = verdictsAgainst(changedBase);
  const offB = changed.verdicts.find(
    (v) => v.id === "E-TAA-yaw:webgpu:off-b:taa-m5-identity",
  );
  assert.equal(offB?.pass, false, "M5 fails on a changed frame");
  assert.equal(offB?.firstDifferent, 3);
  assert.equal(offB?.differentFrames, 1);
});
