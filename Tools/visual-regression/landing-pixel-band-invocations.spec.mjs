// landing-pixel-band-invocations.spec.mjs - the pixel band's floor from separate invocations, and the arm split's permutation rank. Pure Node: no browser, no GPU.
// @purpose Asserts that repeatFloor reads only pairs of captures from different invocations, that a one-invocation arm has no floor (unmeasured, never OVER on noise), and that armSplitRank counts every split of the frames (126 for 5 + 5), ranks the true split with ties counted against it, and holds only at p < 0.05 with a constant-within-arm pixel; and that an arm pair reads not-repeatable (no pass, no fail) when twice the larger repeat floor reaches 1 % of the frame (9,216 px at 1280 x 720), and keeps its band's verdict just under it.
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.
//
// The fakes are PNG frames written to a lane temp directory and read back by the real readPng. The
// per-pixel colour rule they follow is the one the kit's own diff applies: tolerance 0, a pixel
// changed when any RGB channel differs (Tools/visual-regression/lib/image-diff.mjs, diffImages).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { compareArms } from "./lib/landing-verdicts.mjs";
import { groupArms } from "./lib/metrics/merge-landing-reports.mjs";
import {
  PIXEL_PAIR_TOLERANCE,
  armSplitRank,
  pixelBand,
  pixelDiff,
  repeatFloor,
} from "./lib/metrics/landing-pixel-band.mjs";

const MODULE_PATH = fileURLToPath(
  new URL("./lib/metrics/landing-pixel-band.mjs", import.meta.url),
);

const WIDTH = 8;
const HEIGHT = 4;
const PIXELS = WIDTH * HEIGHT;
const GRAY = [100, 100, 100];
const PALETTE = [
  [10, 20, 30],
  [200, 100, 50],
  [0, 255, 0],
];

let TEMP_ROOT = "";
let counter = 0;

before(() => {
  TEMP_ROOT = mkLaneTmp("pixel-band-invocations-");
});

after(() => {
  removeLaneTmp(TEMP_ROOT);
});

/**
 * Write a WIDTH x HEIGHT PNG whose pixel `px` has the RGB `colorOf(px)`.
 *
 * @param {(px: number) => number[]} colorOf
 * @returns {string} The PNG's path.
 */
function writeFrame(colorOf) {
  const bytes = new Uint8Array(PIXELS * 4);
  for (let px = 0; px < PIXELS; px++) {
    const [r, g, b] = colorOf(px);
    bytes.set([r, g, b, 255], px * 4);
  }
  const file = path.join(TEMP_ROOT, `frame-${counter++}.png`);
  fs.writeFileSync(file, encodeRgbaPng(bytes, WIDTH, HEIGHT));
  return file;
}

/** A frame that is GRAY except for the listed pixels, which are painted. */
function frameWith(painted) {
  return writeFrame((px) => painted[px] ?? GRAY);
}

/** A capture record, with an optional invocation tag. */
function capture(name, file, invocation) {
  return invocation === undefined
    ? { name, path: file }
    : { name, path: file, invocation };
}

/**
 * Ten runs, interleaved base, tip, base, tip...: run r is a base frame when
 * r is even. `rules[px]` maps a run index to a palette index for pixel px; a
 * pixel with no rule stays gray in every run.
 *
 * @param {Array<((run: number) => number)|undefined>} rules
 * @param {number} [runs]
 */
function interleavedArms(rules, runs = 10) {
  const base = [];
  const tip = [];
  for (let r = 0; r < runs; r++) {
    const file = writeFrame((px) => (rules[px] ? PALETTE[rules[px](r)] : GRAY));
    (r % 2 === 0 ? base : tip).push(capture(`run${r}`, file, `inv${r}`));
  }
  return { base, tip };
}

/** A rule that follows the arm: base runs 0, tip runs 1. */
const followsArm = (r) => r % 2;

/** A rule that follows exactly the runs in `set` (palette 1), others palette 0. */
const followsSet = (set) => (r) => (set.has(r) ? 1 : 0);

/** The first `count` 5-subsets of runs 0-9 that hold run 0 and are not the even runs. */
function otherSplits(count) {
  const out = [];
  for (let mask = 1; mask < 1 << 10 && out.length < count; mask++) {
    const set = new Set();
    for (let r = 0; r < 10; r++) {
      if (mask & (1 << r)) set.add(r);
    }
    const isEven = [...set].every((r) => r % 2 === 0);
    if (set.size === 5 && set.has(0) && !isEven) out.push(set);
  }
  return out;
}

// The round-1 situation: two arms, each from ONE invocation, byte-identical
// inside it; the arms differ by 2 px that also differ between the invocations.
// The old rule (run 0 against run k) gave floor 0 and read OVER on 2 px.
function roundOneControl(mod) {
  const baseFile = frameWith({});
  const tipFile = frameWith({ 3: PALETTE[1], 4: PALETTE[1] });
  const baseArm = {
    captures: [
      capture("base0", baseFile, "inv-a"),
      capture("base1", baseFile, "inv-a"),
    ],
  };
  const tipArm = {
    captures: [
      capture("tip0", tipFile, "inv-b"),
      capture("tip1", tipFile, "inv-b"),
    ],
  };
  const band = mod.pixelBand({
    renderer: "webgl",
    changedPx: 2,
    baseArm,
    tipArm,
  });
  assert.equal(band.baseFloor.floorPx, null);
  assert.equal(band.tipFloor.floorPx, null);
  assert.match(
    band.baseFloor.reason,
    /come from one invocation \(2 runs\): the WebGL floor needs separate invocations/,
  );
  assert.equal(band.verdict, "unmeasured");
  assert.equal(band.limitPx, null);
  return band;
}

test("a one-invocation arm has no floor and a 2 px pair reads unmeasured, not OVER", () => {
  const band = roundOneControl({ pixelBand });
  assert.equal(band.baseFloor.withinInvocationPairs, 1);
  assert.equal(band.baseFloor.crossInvocationPairs, 0);
  assert.deepEqual(band.baseFloor.invocations, ["inv-a"]);
});

test("mutant: with the invocation filter removed the round-1 control reads OVER again", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "if (!hasInvocation(shots[i]) || !hasInvocation(shots[j])) {",
      "if (false) {",
    ],
    ["if (shots[i].invocation === shots[j].invocation) {", "if (false) {"],
    ["if (invocations.length < 2) {", "if (false) {"],
  ]);
  const baseFile = frameWith({});
  const tipFile = frameWith({ 3: PALETTE[1], 4: PALETTE[1] });
  const band = mutated.pixelBand({
    renderer: "webgl",
    changedPx: 2,
    baseArm: {
      captures: [
        capture("b0", baseFile, "inv-a"),
        capture("b1", baseFile, "inv-a"),
      ],
    },
    tipArm: {
      captures: [
        capture("t0", tipFile, "inv-b"),
        capture("t1", tipFile, "inv-b"),
      ],
    },
  });
  assert.equal(band.verdict, "over");
  assert.throws(() => roundOneControl(mutated), assert.AssertionError);
});

test("untagged captures give no floor, and a single capture has fewer than two runs", () => {
  const file = frameWith({});
  const untagged = repeatFloor({
    captures: [capture("a", file), capture("b", file)],
  });
  assert.equal(untagged.floorPx, null);
  assert.deepEqual(untagged.invocations, []);
  assert.equal(untagged.crossInvocationPairs, 0);
  assert.equal(untagged.withinInvocationPairs, 0);
  const lone = repeatFloor({ captures: [capture("a", file, "inv-a")] });
  assert.equal(lone.floorPx, null);
  assert.equal(lone.reason, "fewer than two runs");
});

// c0 and c1 (invocation a) differ by 9 px; c2 (invocation b) matches c1 on
// pixels 0-3 and c0 on 4-8, so the cross pairs are 4 and 5 and the within pair
// 9 must not raise the floor.
function crossArm() {
  const painted = (n) =>
    Object.fromEntries(Array.from({ length: n }, (_, k) => [k, PALETTE[1]]));
  const c0 = frameWith({});
  const c1 = frameWith(painted(9));
  const c2 = frameWith(painted(4));
  return {
    captures: [
      capture("c0", c0, "a"),
      capture("c1", c1, "a"),
      capture("c2", c2, "b"),
    ],
  };
}

function assertCrossOnly(floor) {
  assert.equal(floor.floorPx, 5);
  assert.deepEqual([...floor.pairs].sort(), [4, 5]);
  assert.equal(floor.crossInvocationPairs, 2);
  assert.equal(floor.withinInvocationPairs, 1);
  assert.deepEqual(floor.invocations, ["a", "b"]);
}

test("repeatFloor uses only cross-invocation pairs; a large within-invocation pair does not raise it", () => {
  assertCrossOnly(repeatFloor(crossArm()));
});

test("mutant: counting same-invocation pairs raises the floor to the within pair", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["if (shots[i].invocation === shots[j].invocation) {", "if (false) {"],
  ]);
  const floor = mutated.repeatFloor(crossArm());
  assert.equal(floor.floorPx, 9);
  assert.throws(() => assertCrossOnly(floor));
});

test("a WebGL arm pair with two invocations per arm is within at 2 x the cross floor and over above it", () => {
  const base = frameWith({});
  const base1 = frameWith({ 0: PALETTE[1] });
  const tip = frameWith({ 5: PALETTE[1] });
  const tip1 = frameWith({ 5: PALETTE[1], 6: PALETTE[1] });
  const baseArm = {
    captures: [capture("b0", base, "i1"), capture("b1", base1, "i2")],
  };
  const tipArm = {
    captures: [capture("t0", tip, "i3"), capture("t1", tip1, "i4")],
  };
  const at = pixelBand({ renderer: "webgl", changedPx: 2, baseArm, tipArm });
  assert.equal(at.floorPx, 1);
  assert.equal(at.limitPx, 2);
  assert.equal(at.verdict, "within");
  assert.equal(at.armSplit.measured, true);
  assert.equal(at.armSplit.splits, 3);
  const over = pixelBand({ renderer: "webgl", changedPx: 3, baseArm, tipArm });
  assert.equal(over.verdict, "over");
});

test("pixelBand adds armSplit only to a WebGL arm pair with two captures each", () => {
  const file = frameWith({});
  const one = { captures: [capture("a", file, "i1")] };
  assert.equal(
    pixelBand({ renderer: "webgl", changedPx: 0, baseArm: one, tipArm: one })
      .armSplit,
    undefined,
  );
  const two = {
    captures: [capture("a", file, "i1"), capture("b", file, "i2")],
  };
  const webgl = pixelBand({
    renderer: "webgl",
    changedPx: 0,
    baseArm: two,
    tipArm: two,
  });
  assert.equal(webgl.armSplit.measured, true);
  assert.equal(webgl.armSplit.splits, 3);
  const webgpu = pixelBand({
    renderer: "webgpu",
    changedPx: 0,
    baseArm: two,
    tipArm: two,
  });
  assert.equal(webgpu.armSplit, undefined);
  assert.equal(webgpu.rule, "identical");
});

// The arm split ---------------------------------------------------------------

test("a pixel constant within each arm and different between them in all 10 frames ranks first at p = 1/126 and holds", () => {
  const { base, tip } = interleavedArms([followsArm]);
  const split = armSplitRank(base, tip);
  assert.equal(split.measured, true);
  assert.equal(split.splits, 126);
  assert.equal(split.statistic, 1);
  assert.equal(split.constantSplitPx, 1);
  assert.equal(split.rank, 1);
  assert.equal(split.p, 1 / 126);
  assert.equal(split.hold, true);
});

test("pixels that follow the run index, not the arm, read p well above 0.05 and do not hold", () => {
  // One arm-following pixel plus twenty pixels, each following a different
  // other split of the runs: twenty-one splits share the statistic 1.
  const others = otherSplits(20);
  assert.equal(others.length, 20);
  const rules = [followsArm, ...others.map(followsSet)];
  const { base, tip } = interleavedArms(rules);
  const split = armSplitRank(base, tip);
  assert.equal(split.splits, 126);
  assert.equal(split.statistic, 1);
  assert.equal(split.p, 21 / 126);
  assert.ok(split.p > 0.15);
  assert.equal(split.hold, false);
});

test("a pixel that follows the first five runs against the last five gives the arm split no support", () => {
  const drift = (r) => (r < 5 ? 0 : 1);
  const { base, tip } = interleavedArms([drift, drift]);
  const split = armSplitRank(base, tip);
  assert.equal(split.statistic, 0);
  assert.equal(split.p, 1);
  assert.equal(split.hold, false);
});

test("ties count as statistic >= true: one other split with the same statistic makes p = 2/126", () => {
  const [other] = otherSplits(1);
  const { base, tip } = interleavedArms([followsArm, followsSet(other)]);
  const split = armSplitRank(base, tip);
  assert.equal(split.statistic, 1);
  assert.equal(split.rank, 1);
  assert.equal(split.p, 2 / 126);
  assert.equal(split.hold, true);
});

test("a split with a larger statistic pushes the true split to rank 2", () => {
  const [other] = otherSplits(1);
  const rules = [followsArm, followsSet(other), followsSet(other)];
  const { base, tip } = interleavedArms(rules);
  const split = armSplitRank(base, tip);
  assert.equal(split.statistic, 1);
  assert.equal(split.rank, 2);
  assert.equal(split.p, 2 / 126);
});

test("the statistic counts every qualifying pixel", () => {
  const { base, tip } = interleavedArms([followsArm, followsArm, followsArm]);
  const split = armSplitRank(base, tip);
  assert.equal(split.statistic, 3);
  assert.equal(split.constantSplitPx, 3);
  assert.equal(split.rank, 1);
  assert.equal(split.p, 1 / 126);
});

test("a pixel with a third colour in one frame is not constant within its arm and counts for no split", () => {
  const stray = (r) => (r === 4 ? 2 : r % 2);
  const { base, tip } = interleavedArms([stray]);
  const split = armSplitRank(base, tip);
  assert.equal(split.statistic, 0);
  assert.equal(split.hold, false);
});

test("arms of different sizes are not halved: 3 + 4 frames make C(7,3) = 35 splits", () => {
  const { base, tip } = interleavedArms([followsArm], 7);
  assert.equal(base.length, 4);
  assert.equal(tip.length, 3);
  const split = armSplitRank(tip, base);
  assert.equal(split.splits, 35);
  assert.equal(split.statistic, 1);
  assert.equal(split.p, 1 / 35);
  assert.equal(split.hold, true);
});

test("the arm split refuses more than 16 frames and frames of different sizes", () => {
  const file = frameWith({});
  const frames = (n) =>
    Array.from({ length: n }, (_, k) => capture(`f${k}`, file));
  const over = armSplitRank(frames(9), frames(8));
  assert.equal(over.measured, false);
  assert.match(over.reason, /17 frames exceed the 16-frame bound/);
  const atBound = armSplitRank(frames(8), frames(8));
  assert.equal(atBound.measured, true);
  assert.equal(atBound.splits, 6435);
  const small = path.join(TEMP_ROOT, `frame-small-${counter++}.png`);
  fs.writeFileSync(small, encodeRgbaPng(new Uint8Array(4 * 4), 2, 2));
  const mismatch = armSplitRank([capture("a", file)], [capture("b", small)]);
  assert.equal(mismatch.measured, false);
  assert.match(mismatch.reason, /differ in size/);
  assert.equal(armSplitRank([], frames(2)).measured, false);
});

test("mutant: without the halving for equal-sized arms the 5 + 5 split count is 252, not 126", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["const unordered = nB === nT;", "const unordered = false;"],
  ]);
  const { base, tip } = interleavedArms([followsArm]);
  const split = mutated.armSplitRank(base, tip);
  assert.equal(split.splits, 252);
  assert.notEqual(split.splits, armSplitRank(base, tip).splits);
});

test("mutant: p from > instead of >= reads the tie case as 0 and no longer 2/126", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    ["if (value >= statistic) {", "if (value > statistic) {"],
  ]);
  const [other] = otherSplits(1);
  const { base, tip } = interleavedArms([followsArm, followsSet(other)]);
  const split = mutated.armSplitRank(base, tip);
  assert.notEqual(split.p, 2 / 126);
  assert.equal(split.p, 0);
});

test("the pair tolerance is 0: one level of one channel in one pixel is a changed pixel, and the WebGPU band is 0 without a floor, 2 x the floor with one", () => {
  assert.equal(PIXEL_PAIR_TOLERANCE, 0);
  const base = frameWith({});
  const oneLevel = frameWith({ 5: [GRAY[0], GRAY[1], GRAY[2] + 1] });
  const diff = pixelDiff({ path: base }, { path: oneLevel });
  assert.equal(diff.measured, true);
  assert.equal(diff.changedPx, 1);
  assert.equal(diff.framePx, PIXELS);
  assert.equal(pixelDiff({ path: base }, { path: frameWith({}) }).changedPx, 0);
  // The band that pair meets: 0 with no floor, 2 with a floor of 1.
  const bare = pixelBand({
    renderer: "webgpu",
    changedPx: diff.changedPx,
    baseArm: {},
    tipArm: {},
  });
  assert.equal(bare.limitPx, 0);
  assert.equal(bare.verdict, "over");
  const floored = pixelBand({
    renderer: "webgpu",
    changedPx: diff.changedPx,
    baseArm: armWithFloor(1, "b"),
    tipArm: armWithFloor(1, "t"),
  });
  assert.equal(floored.limitPx, 2);
  assert.equal(floored.verdict, "within");
});

// The same-build repeat floor on WebGPU, and the arm pair that cannot be repeated -----------------

/**
 * An arm whose two captures come from different invocations and differ by
 * exactly `floor` pixels, so the arm's repeat floor is `floor`.
 */
function armWithFloor(floor, tag) {
  const painted = Object.fromEntries(
    Array.from({ length: floor }, (_, k) => [k, PALETTE[1]]),
  );
  return {
    captures: [
      capture(`${tag}0`, frameWith({}), `${tag}-i0`),
      capture(`${tag}1`, frameWith(painted), `${tag}-i1`),
    ],
  };
}

/** An arm with one capture: no floor (fewer than two runs). */
function armWithoutFloor(tag) {
  return { captures: [capture(`${tag}0`, frameWith({}), `${tag}-i0`)] };
}

/** B1's assertions, run over a `pixelBand` (the real one, or a mutant's). */
function assertWebgpuReadsTheFloor(bandOf) {
  const floorOne = (renderer, changedPx) =>
    bandOf({
      renderer,
      changedPx,
      baseArm: armWithFloor(1, "b"),
      tipArm: armWithFloor(1, "t"),
    });
  // I1's shape: a floor of 1 from the same-build repeats, a pair of 1 px.
  const within = floorOne("webgpu", 1);
  assert.equal(within.floorPx, 1);
  assert.equal(within.limitPx, 2);
  assert.equal(within.verdict, "within");
  assert.equal(within.rule, "webgpu-repeat-floor");
  assert.equal(within.floorApplied, true);
  assert.equal(within.passedUnderFloor, true);
  assert.equal(floorOne("webgpu", 2).verdict, "within");
  const over = floorOne("webgpu", 3);
  assert.equal(over.verdict, "over");
  assert.match(over.reasons[0], /exceeds 2 x the repeat floor 1 px = 2 px/);
  assert.equal(over.passedUnderFloor, false);
  // A pair of 0 passes without needing the floor.
  const zero = floorOne("webgpu", 0);
  assert.equal(zero.verdict, "within");
  assert.equal(zero.passedUnderFloor, false);
  assert.equal(zero.floorApplied, true);
  // WebGPU has no armSplit: that rank is WebGL's.
  assert.equal(within.armSplit, undefined);
}

test("B1: a WebGPU pair is within at 2 x the same-build repeat floor when both arms have one, and over above it", () => {
  assertWebgpuReadsTheFloor(pixelBand);
});

test("B1: a WebGPU pair with no floor, a floor of 0 or a floor on one arm only keeps the band 0", () => {
  const bare = pixelBand({
    renderer: "webgpu",
    changedPx: 1,
    baseArm: {},
    tipArm: {},
  });
  assert.equal(bare.verdict, "over");
  assert.equal(bare.limitPx, 0);
  assert.equal(bare.rule, "identical");
  assert.equal(bare.floorApplied, false);
  assert.match(bare.reasons[0], /the band is 0/);
  assert.equal(
    pixelBand({ renderer: "webgpu", changedPx: 0, baseArm: {}, tipArm: {} })
      .verdict,
    "within",
  );
  // Repeats identical on both arms: a floor of 0 gives a band of 0.
  const identical = pixelBand({
    renderer: "webgpu",
    changedPx: 1,
    baseArm: armWithFloor(0, "b"),
    tipArm: armWithFloor(0, "t"),
  });
  assert.equal(identical.floorPx, 0);
  assert.equal(identical.limitPx, 0);
  assert.equal(identical.rule, "identical");
  assert.equal(identical.floorApplied, false);
  assert.equal(identical.verdict, "over");
  // A floor on the base arm only is not the WebGL rule's two floors.
  const oneArm = pixelBand({
    renderer: "webgpu",
    changedPx: 1,
    baseArm: armWithFloor(1, "b"),
    tipArm: armWithoutFloor("t"),
  });
  assert.equal(oneArm.floorPx, null);
  assert.equal(oneArm.limitPx, 0);
  assert.equal(oneArm.verdict, "over");
});

test("B1: WebGL keeps its rule and records the floor it passed under; without a floor a non-zero pair is unmeasured", () => {
  const webgl = (changedPx, baseArm, tipArm) =>
    pixelBand({ renderer: "webgl", changedPx, baseArm, tipArm });
  const within = webgl(2, armWithFloor(1, "b"), armWithFloor(1, "t"));
  assert.equal(within.rule, "webgl-repeat-floor");
  assert.equal(within.verdict, "within");
  assert.equal(within.floorApplied, true);
  assert.equal(within.passedUnderFloor, true);
  assert.equal(
    webgl(3, armWithFloor(1, "b"), armWithFloor(1, "t")).verdict,
    "over",
  );
  const bare = webgl(1, {}, {});
  assert.equal(bare.verdict, "unmeasured");
  assert.equal(bare.limitPx, null);
  assert.equal(webgl(0, {}, {}).verdict, "within");
});

test("mutant: with the WebGPU floor ignored the I1 pair reads over and B1 goes red", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "if (floors.length === 2) {",
      'if (floors.length === 2 && renderer === "webgl") {',
    ],
  ]);
  assert.equal(
    mutated.pixelBand({
      renderer: "webgpu",
      changedPx: 1,
      baseArm: armWithFloor(1, "b"),
      tipArm: armWithFloor(1, "t"),
    }).verdict,
    "over",
  );
  assert.throws(
    () => assertWebgpuReadsTheFloor(mutated.pixelBand),
    assert.AssertionError,
  );
});

/** B2's assertions, run over a `pixelBand` (the real one, or a mutant's). */
function assertNotRepeatable(bandOf) {
  // A frame of 32 px and a floor of 16: twice the floor reaches the whole
  // frame, and so 1 % of it (0.32 px).
  for (const renderer of ["webgpu", "webgl"]) {
    for (const changedPx of [0, 5, 31]) {
      const band = bandOf({
        renderer,
        changedPx,
        baseArm: armWithFloor(16, "b"),
        tipArm: armWithFloor(16, "t"),
        framePx: PIXELS,
      });
      const label = `${renderer} ${changedPx} px`;
      assert.equal(band.verdict, "not-repeatable", label);
      assert.equal(band.floorPx, 16, label);
      assert.equal(band.floorFraction, 0.5, label);
      assert.equal(band.notRepeatable.floorPx, 16, label);
      assert.equal(band.notRepeatable.ceilingPx, PIXELS / 100, label);
      assert.equal(band.notRepeatable.ceilingPercent, 1, label);
      assert.match(
        band.notRepeatable.ceilingSource,
        /maintainer's ruling of 2026-11-14/,
        label,
      );
      assert.match(band.reasons[0], /50\.0 %/, label);
    }
  }
  // A floor of 0 (identical repeats) never reaches a ceiling: judged as
  // before, the ceiling it was read against recorded.
  const identical = (changedPx) =>
    bandOf({
      renderer: "webgpu",
      changedPx,
      baseArm: armWithFloor(0, "b"),
      tipArm: armWithFloor(0, "t"),
      framePx: PIXELS,
    });
  assert.equal(identical(0).verdict, "within");
  assert.equal(identical(1).verdict, "over");
  assert.equal(identical(1).ceiling.ceilingPx, PIXELS / 100);
  // One arm alone whose repeats move that much is enough.
  const oneArm = bandOf({
    renderer: "webgpu",
    changedPx: 1,
    baseArm: armWithFloor(16, "b"),
    tipArm: armWithoutFloor("t"),
    framePx: PIXELS,
  });
  assert.equal(oneArm.verdict, "not-repeatable");
}

test("B2: a floor whose double reaches 1 % of the frame's pixel count reads not-repeatable with the floor's share and the ceiling it read, on both renderers", () => {
  assertNotRepeatable(pixelBand);
});

// The not-repeatable ceiling at 1 % of the frame (the maintainer's ruling of 2026-11-14: twice the
// larger same-build repeat floor against 1 % of the frame's pixel count, every identity cell, both
// renderers). At 1280 x 720 1 % is 9,216 px: a floor of 4,607 px doubles to 9,214, under it; a floor of
// 4,608 px doubles to 9,216, at it. The frames are real 1280 x 720 PNGs and the frame size is taken
// from the captures, as compareArms hands it on a landing page.

const HD_WIDTH = 1280;
const HD_HEIGHT = 720;
const HD_ONE_PERCENT = 9216;
const hdFrames = new Map();

/** A 1280 x 720 frame whose first `painted` pixels are white, written once per count. */
function hdFrame(painted) {
  if (!hdFrames.has(painted)) {
    hdFrames.set(painted, writeSizedFrame(HD_WIDTH, HD_HEIGHT, painted));
  }
  return hdFrames.get(painted);
}

/** A 1280 x 720 arm whose two captures (separate invocations) differ by exactly `floor` pixels. */
function hdArm(floor, tag) {
  const sized = (name, file, invocation) => ({
    ...capture(name, file, invocation),
    width: HD_WIDTH,
    height: HD_HEIGHT,
  });
  return {
    captures: [
      sized(`${tag}0`, hdFrame(0), `${tag}-i0`),
      sized(`${tag}1`, hdFrame(floor), `${tag}-i1`),
    ],
  };
}

/** RR-2's assertions at 1280 x 720, run over a `pixelBand` (the real one, or a mutant's). */
function assertCeilingAtOnePercent(bandOf) {
  for (const renderer of ["webgpu", "webgl"]) {
    // At 1 %: no pass and no fail, whatever the pair changed.
    for (const changedPx of [0, HD_ONE_PERCENT, 500158]) {
      const label = `${renderer} at 1 % (${changedPx} px)`;
      const at = bandOf({
        renderer,
        changedPx,
        baseArm: hdArm(4608, "b"),
        tipArm: hdArm(4608, "t"),
      });
      assert.equal(at.verdict, "not-repeatable", label);
      assert.notEqual(at.verdict, "within", label);
      assert.notEqual(at.verdict, "over", label);
      assert.equal(at.passedUnderFloor, false, label);
      assert.equal(at.framePx, HD_WIDTH * HD_HEIGHT, label);
      assert.equal(at.notRepeatable.floorPx, 4608, label);
      assert.equal(at.notRepeatable.ceilingPx, HD_ONE_PERCENT, label);
      assert.match(
        at.reasons[0],
        /2 x that reaches 1 % of the frame \(9216 px\)/,
        label,
      );
    }
    // One arm at 1 % is enough, whatever the other arm's floor.
    const oneArm = bandOf({
      renderer,
      changedPx: 1,
      baseArm: hdArm(0, "b"),
      tipArm: hdArm(4608, "t"),
    });
    assert.equal(
      oneArm.verdict,
      "not-repeatable",
      `${renderer} one arm at 1 %`,
    );
    // Just under 1 %: the band judges, and the record names the ceiling.
    const under = (changedPx) =>
      bandOf({
        renderer,
        changedPx,
        baseArm: hdArm(4607, "b"),
        tipArm: hdArm(4607, "t"),
      });
    const atBand = under(9214);
    const label = `${renderer} under 1 %`;
    assert.equal(atBand.verdict, "within", label);
    assert.equal(atBand.limitPx, 9214, label);
    assert.equal(atBand.passedUnderFloor, true, label);
    assert.equal(atBand.notRepeatable, undefined, label);
    assert.equal(atBand.ceiling.ceilingPx, HD_ONE_PERCENT, label);
    assert.equal(atBand.ceiling.percent, 1, label);
    assert.match(atBand.ceiling.source, /maintainer's ruling of 2026-11-14/);
    assert.equal(under(9215).verdict, "over", label);
  }
}

test("RR-2: at 1280 x 720 a floor whose double is just under 1 % of the frame keeps its band's verdict; at 1 % the pair reads not-repeatable, no pass and no fail, on both renderers", () => {
  assertCeilingAtOnePercent(pixelBand);
});

test("mutant: with the ceiling back at the whole frame the 4,608 px floor reads within and the RR-2 case goes red on its own assertion", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "export const NOT_REPEATABLE_CEILING_PERCENT = 1;",
      "export const NOT_REPEATABLE_CEILING_PERCENT = 100;",
    ],
  ]);
  const band = mutated.pixelBand({
    renderer: "webgpu",
    changedPx: HD_ONE_PERCENT,
    baseArm: hdArm(4608, "b"),
    tipArm: hdArm(4608, "t"),
  });
  assert.equal(band.verdict, "within");
  assert.throws(
    () => assertCeilingAtOnePercent(mutated.pixelBand),
    (error) =>
      error instanceof assert.AssertionError &&
      /webgpu at 1 % \(0 px\)/.test(error.message) &&
      error.actual === "within" &&
      error.expected === "not-repeatable",
  );
});

/** A width x height PNG whose first `painted` pixels are white and the rest gray. */
function writeSizedFrame(width, height, painted) {
  const bytes = new Uint8Array(width * height * 4);
  for (let px = 0; px < width * height; px++) {
    bytes.set(px < painted ? [255, 255, 255, 255] : [...GRAY, 255], px * 4);
  }
  const file = path.join(TEMP_ROOT, `frame-sized-${counter++}.png`);
  fs.writeFileSync(file, encodeRgbaPng(bytes, width, height));
  return file;
}

test("B2: the L13 shape (a 921,600 px frame, a floor of 509,841) reads not-repeatable on both renderers, the frame size taken from the captures", () => {
  const frames = [
    writeSizedFrame(1280, 720, 0),
    writeSizedFrame(1280, 720, 509841),
  ];
  const sized = (name, file, invocation) => ({
    ...capture(name, file, invocation),
    width: 1280,
    height: 720,
  });
  const arm = (tag) => ({
    captures: [
      sized(`${tag}0`, frames[0], `${tag}-i0`),
      sized(`${tag}1`, frames[1], `${tag}-i1`),
    ],
  });
  for (const renderer of ["webgpu", "webgl"]) {
    const band = pixelBand({
      renderer,
      changedPx: 394063,
      baseArm: arm("b"),
      tipArm: arm("t"),
    });
    assert.equal(band.verdict, "not-repeatable", renderer);
    assert.equal(band.floorPx, 509841, renderer);
    assert.equal(band.framePx, 921600, renderer);
    assert.ok(Math.abs(band.floorFraction - 509841 / 921600) < 1e-12);
    assert.equal(band.limitPx, 1019682, renderer);
  }
});

test("B2: compareArms hands the diff's frame size to the band", () => {
  const frame = frameWith({});
  const painted = Object.fromEntries(
    Array.from({ length: 16 }, (_, k) => [k, PALETTE[1]]),
  );
  const page = (renderer, run, name, file, invocation) => ({
    run,
    cell: "E-D",
    rig: "default-3d-pinned",
    kind: "capture",
    renderer,
    page: "scene",
    notRun: null,
    capture: capture(name, file, invocation),
  });
  const base = groupArms([
    page("webgpu", 0, "b0", frame, "b-i0"),
    page("webgpu", 1, "b1", frameWith(painted), "b-i1"),
  ]);
  const tip = groupArms([page("webgpu", 0, "t0", frame, "t-i0")]);
  const pixels = compareArms(tip, base, {})["E-D|webgpu|scene"].pixels;
  assert.equal(pixels.changedPx, 0);
  assert.equal(pixels.band.framePx, PIXELS);
  assert.equal(pixels.verdict, "not-repeatable");
});

test("mutant: with the not-repeatable branch unreachable the 16 px floor reads within or over and B2 and RR-2 go red", async () => {
  const mutated = await importMutated(MODULE_PATH, [
    [
      "100 * WEBGL_PIXEL_FLOOR_FACTOR * widest >=",
      "false && 100 * WEBGL_PIXEL_FLOOR_FACTOR * widest >=",
    ],
  ]);
  assert.throws(
    () => assertCeilingAtOnePercent(mutated.pixelBand),
    assert.AssertionError,
  );
  const band = mutated.pixelBand({
    renderer: "webgpu",
    changedPx: 5,
    baseArm: armWithFloor(16, "b"),
    tipArm: armWithFloor(16, "t"),
    framePx: PIXELS,
  });
  assert.equal(band.verdict, "within");
  assert.throws(
    () => assertNotRepeatable(mutated.pixelBand),
    assert.AssertionError,
  );
});
