// frame-time-governor.spec.mjs — the frame-time governor holds a level inside its dead band, steps one level at a time, never re-enters a level it has dropped from through a ceiling move, and settles on a periodic failure instead of cycling.
// @purpose Drives the pure FrameTimeGovernor (packages/engine/Source/Scene/FrameTimeGovernor.ts) with scripted, seeded frame-time traces through a plant model with readback latency, and pins its observable behaviour: a bounded signal window, no change inside the hysteresis band or on an alternation around the target, one level per update, a sustained overload settles on the level that fits, single spikes never move it, a panic drops fast and never below the floor, stale samples after a change never drop a second level (by count, and by frame index at any latency), a level that does not fit is retried with a growing hold-out, a periodic failure settles within minutes, a predicted cost that does not fit refuses the rise, the level follows a ceiling exactly while it keeps its budget, never passes through it a level that failed until a measured re-try of that level has held, keeps the record of failures across a new time base, a gap or a backward or non-finite time never freezes it, and invalid samples are ignored.
// @status ACTIVE
//
// The governor is wired to nothing yet. Its first consumer is cloud quality
// `"auto"`: an ordered ladder of cloud tiers, the altitude band as the ceiling.
// What a page sees once it is wired is the Edge leg's to measure; this file
// proves only the control law the wiring will hand frames to.
//
// Run: node --test Tools/visual-regression/frame-time-governor.spec.mjs

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const MODULE = "packages/engine/Source/Scene/FrameTimeGovernor.ts";
const { FrameTimeGovernor, MAX_HISTORY_SIZE } = await import(
  pathToFileURL(path.join(root, MODULE)).href
);

const TARGET = 33.3;

/** Seeded PRNG (mulberry32), so every trace is the same on every run. */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A trace that runs longer than this has a per-sample cost that grows with
 * the trace (an unbounded window): it fails, and so does every trace after it,
 * so a run against such a module ends instead of running for hours.
 */
const TRACE_BUDGET_MS = 10000;
let overBudget = false;

/**
 * Run a governor against a plant. Frame i is drawn at the level the governor
 * held when it began and costs `plant(level, i, t)`; its measurement arrives
 * `latency` frames later, as a timestamp readback does, so the first
 * `latency` frames bring no sample. Time advances by the frame's own cost,
 * never less than one 60 Hz vsync. With `indices`, every sample and ceiling
 * move carries its frame index.
 */
function simulate({
  governor,
  plant,
  frames,
  latency = 3,
  noise = 0.1,
  seed = 7,
  ceilingAt,
  predict,
  gapAt,
  indices = false,
}) {
  if (overBudget) {
    throw new Error("an earlier trace ran over its time budget");
  }
  const started = performance.now();
  const rand = prng(seed);
  const costs = [];
  const log = [];
  let t = 0;
  for (let i = 0; i < frames; i++) {
    if ((i & 1023) === 0 && performance.now() - started > TRACE_BUDGET_MS) {
      overBudget = true;
      throw new Error(`the trace ran over ${TRACE_BUDGET_MS} ms at frame ${i}`);
    }
    let followed = false;
    if (ceilingAt) {
      const c = ceilingAt(i, t);
      if (c !== governor.ceiling) {
        const before = governor.level;
        governor.setCeiling(c, t, indices ? i : undefined);
        followed = governor.level > before;
      }
    }
    const levelBefore = governor.level;
    costs.push(plant(levelBefore, i, t));
    t += Math.max(16.7, costs[i]) + (gapAt?.(i) ?? 0);
    const j = i - latency;
    if (j < 0) {
      log.push({
        i,
        t,
        levelBefore,
        followed,
        ceiling: governor.ceiling,
        level: levelBefore,
        direction: 0,
        reason: "none",
      });
      continue;
    }
    const ms = costs[j] * (1 + noise * (2 * rand() - 1));
    const d = governor.update({
      timeMs: t,
      frameTimeMs: ms,
      predictedUpFrameTimeMs: predict ? predict(governor.level) : undefined,
      frameIndex: indices ? j : undefined,
      nextFrameIndex: indices ? i + 1 : undefined,
    });
    log.push({
      i,
      t,
      ms,
      levelBefore,
      followed,
      ceiling: governor.ceiling,
      ...d,
    });
  }
  return log;
}

const changes = (log) => log.filter((e) => e.direction !== 0);
const moves = (log) => changes(log).map((e) => e.levelBefore + "->" + e.level);
const byLevel = (costs) => (level) => costs[level];

/** Feed `count` samples of `ms`, one per frame; returns the last time. */
function feed(governor, ms, t, count) {
  for (let k = 0; k < count; k++) {
    t += Math.max(16.7, ms);
    governor.update({ timeMs: t, frameTimeMs: ms });
  }
  return t;
}

/** Feed `ms` samples every `ms` until the governor steps; returns the time. */
function driveUntilStep(governor, ms, t = 0, limit = 5000) {
  while (t < limit) {
    t += ms;
    if (governor.update({ timeMs: t, frameTimeMs: ms }).direction !== 0) {
      return t;
    }
  }
  return undefined;
}

/**
 * A three-frame 60 ms hitch every `periodS` seconds, at the top level only or
 * at every level: a periodic re-bake or a streaming burst.
 */
function burstPlant(costs, periodS, topOnly) {
  let nextBurst = periodS * 1000;
  let left = 0;
  return (level, i, t) => {
    if (t >= nextBurst) {
      left = 3;
      nextBurst += periodS * 1000;
    }
    const burst = left > 0;
    if (left > 0) {
      left--;
    }
    return burst && (!topOnly || level === costs.length - 1)
      ? 60
      : costs[level];
  };
}

test("A. inside the dead band the level never moves", () => {
  // Level 1 runs at 0.85 x target with +/-20 % noise; level 2 would not fit.
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    initialLevel: 1,
  });
  const log = simulate({
    governor,
    plant: byLevel([10, 0.85 * TARGET, 1.3 * TARGET]),
    frames: 6000,
    noise: 0.2,
  });
  assert.equal(
    changes(log).length,
    0,
    "the hysteresis band must hold the level",
  );
  assert.equal(governor.level, 1);
});

test("B. a sustained overload steps down one level and settles there", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: byLevel([12, 25, 45]),
    frames: 6000,
  });
  assert.deepEqual(
    moves(log),
    ["2->1"],
    "one drop from the level that does not fit, then nothing",
  );
  assert.equal(governor.level, 1);
});

test("C. one level per update, and the cooldowns hold between changes", () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const rand = prng(seed * 101);
    const costs = [
      5 + 10 * rand(),
      15 + 30 * rand(),
      30 + 60 * rand(),
      50 + 90 * rand(),
    ];
    const governor = new FrameTimeGovernor({
      levelCount: 4,
      targetFrameTimeMs: TARGET,
    });
    const log = simulate({
      governor,
      plant: (level, i) => costs[level] * (i % 2000 < 1000 ? 1 : 0.4),
      frames: 8000,
      noise: 0.3,
      seed,
    });
    let lastChange = Number.NEGATIVE_INFINITY;
    for (const e of log) {
      assert.ok(
        Math.abs(e.level - e.levelBefore) <= 1,
        `seed ${seed} frame ${e.i}: ${e.levelBefore}->${e.level}`,
      );
      if (e.direction < 0 && e.reason === "down") {
        assert.ok(
          e.t - lastChange >= 500,
          `seed ${seed}: a drop ${e.t - lastChange} ms after a change`,
        );
      }
      if (e.direction > 0) {
        assert.ok(
          e.t - lastChange >= 3000,
          `seed ${seed}: a rise ${e.t - lastChange} ms after a change`,
        );
      }
      if (e.direction !== 0) {
        lastChange = e.t;
      }
    }
  }
});

test("D. single spikes never move the level", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    initialLevel: 1,
  });
  const log = simulate({
    governor,
    plant: (level, i) =>
      i % 60 === 0 ? 8 * TARGET : [10, 0.8 * TARGET, 1.5 * TARGET][level],
    frames: 4000,
  });
  assert.equal(changes(log).length, 0, "a one-frame spike is not an overload");
});

test("E. a sudden heavy overload drops through the panic path before the signal would", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const JUMP = 600;
  const log = simulate({
    governor,
    plant: (level, i) => (i < JUMP ? [8, 12, 20][level] : [8, 12, 100][level]),
    frames: 1200,
    noise: 0.05,
  });
  const first = changes(log)[0];
  assert.ok(first, "the overload must drop a level");
  assert.equal(first.reason, "panic");
  assert.ok(
    first.i - JUMP <= 3 + 3,
    `the panic drop came ${first.i - JUMP} frames after the jump`,
  );
});

test("F. samples measured before a change never drop a second level", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: byLevel([10, 25, 60]),
    frames: 3000,
    latency: 3,
    noise: 0.05,
  });
  assert.deepEqual(
    moves(log),
    ["2->1"],
    "the stale 60 ms samples must settle, not drop again",
  );
  assert.equal(governor.level, 1);
});

test("G. a level that does not fit is retried with a doubling hold-out", () => {
  // Level 1 has headroom (15 ms), level 2 does not (40 ms) and nothing predicts it.
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: byLevel([8, 15, 40]),
    frames: 30000,
    noise: 0.05,
  });
  const rises = changes(log).filter((e) => e.direction > 0);
  const minutes = log[log.length - 1].t / 60000;
  assert.ok(minutes > 8, `the trace covers ${minutes.toFixed(1)} minutes`);
  assert.ok(rises.length >= 2, "the governor still retries the level");
  assert.ok(
    rises.length <= 6,
    `${rises.length} rises in ${minutes.toFixed(1)} minutes is oscillation`,
  );
  const gaps = rises.slice(1).map((e, k) => e.t - rises[k].t);
  for (let k = 1; k < gaps.length; k++) {
    assert.ok(
      gaps[k] >= 1.5 * gaps[k - 1],
      `retry gaps must grow: ${gaps.map((g) => Math.round(g)).join(", ")}`,
    );
  }
});

test("H. a predicted next-level time that does not fit refuses the rise", () => {
  const costs = [8, 15, 40];
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: byLevel(costs),
    frames: 20000,
    noise: 0.05,
    predict: (level) => costs[Math.min(level + 1, costs.length - 1)],
  });
  assert.equal(
    changes(log).filter((e) => e.direction > 0).length,
    0,
    "no rise into a level predicted over budget",
  );
  assert.ok(
    log.some((e) => e.reason === "up-refused"),
    "the refusal is reported",
  );
  assert.equal(governor.level, 1);
});

test("I. while it keeps its budget the level follows the ceiling exactly", () => {
  // An altitude sweep: orbit, descent, ground, climb, ground again.
  const schedule = [0, 1, 2, 1, 0, 2, 0, 1];
  const ceilingAt = (i) => schedule[Math.floor(i / 500) % schedule.length];
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    ceiling: 0,
  });
  const log = simulate({
    governor,
    plant: byLevel([4, 6, 9]),
    frames: 4000,
    ceilingAt,
  });
  for (const e of log) {
    assert.equal(
      e.levelBefore,
      ceilingAt(e.i),
      `frame ${e.i}: level ${e.levelBefore}, ceiling ${ceilingAt(e.i)}`,
    );
  }
});

test("J. a ceiling follow never re-enters a level the governor has dropped from", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const t = driveUntilStep(governor, 45);
  assert.equal(governor.level, 1, "the overload drops level 2");
  assert.equal(governor.setCeiling(0, t + 100), 0, "a falling ceiling clamps");
  assert.equal(
    governor.setCeiling(2, t + 600000),
    1,
    "ten minutes on, the follow still stops below the level it dropped from",
  );
  assert.equal(governor.hasDroppedFrom(2), true);
  assert.equal(governor.hasDroppedFrom(1), false);

  const fresh = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    ceiling: 0,
  });
  assert.equal(
    fresh.setCeiling(2, 0),
    2,
    "a level never dropped from is followed at once",
  );
  const throttled = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    initialLevel: 0,
    ceiling: 1,
  });
  assert.equal(
    throttled.setCeiling(2, 0),
    0,
    "a level below the ceiling is only clamped",
  );
});

test("K. a gap clears the history; the level is kept", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    initialLevel: 1,
  });
  const log = simulate({
    governor,
    plant: byLevel([10, 20, 60]),
    frames: 100,
    noise: 0,
    gapAt: (i) => (i === 50 ? 5000 : 0),
  });
  const after = log.filter((e) => e.i >= 50).slice(0, 4);
  assert.deepEqual(
    after.map((e) => e.reason),
    ["warmup", "warmup", "warmup", "warmup"],
  );
  assert.equal(governor.level, 1);
});

test("L. invalid samples are ignored and never reach the signal", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    initialLevel: 1,
  });
  let t = 0;
  for (const bad of [
    Number.NaN,
    0,
    -5,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    t += 16;
    const d = governor.update({ timeMs: t, frameTimeMs: bad });
    assert.equal(d.reason, "invalid");
    assert.equal(d.level, 1);
  }
  const reasons = [];
  for (let k = 0; k < 5; k++) {
    t += 16;
    reasons.push(governor.update({ timeMs: t, frameTimeMs: 20 }).reason);
  }
  assert.deepEqual(reasons, ["warmup", "warmup", "warmup", "warmup", "hold"]);
});

test("M. successive rises are spaced by the up cooldown", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 4,
    targetFrameTimeMs: TARGET,
    initialLevel: 0,
    ceiling: 3,
  });
  const log = simulate({
    governor,
    plant: byLevel([4, 5, 6, 7]),
    frames: 1500,
    noise: 0,
  });
  const rises = changes(log).filter((e) => e.direction > 0);
  assert.deepEqual(
    rises.map((e) => e.level),
    [1, 2, 3],
    "it climbs back to the ceiling one level at a time",
  );
  for (let k = 1; k < rises.length; k++) {
    assert.ok(
      rises[k].t - rises[k - 1].t >= 3000,
      `rise ${k} came ${Math.round(rises[k].t - rises[k - 1].t)} ms after the last`,
    );
  }
});

test("N. successive drops are spaced by the down cooldown", () => {
  // Every level is over budget, none enough to panic.
  const governor = new FrameTimeGovernor({
    levelCount: 4,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({ governor, plant: () => 45, frames: 400, noise: 0 });
  const drops = changes(log);
  assert.deepEqual(
    drops.map((e) => e.level),
    [2, 1, 0],
  );
  assert.ok(drops.every((e) => e.reason === "down"));
  for (let k = 1; k < drops.length; k++) {
    assert.ok(
      drops[k].t - drops[k - 1].t >= 500,
      `drop ${k} came ${Math.round(drops[k].t - drops[k - 1].t)} ms after the last`,
    );
  }
});

test("O. a ceiling round trip does not re-enter a level that does not fit", () => {
  // The ceiling swings between orbit (0) and the ground (3) every 40 s; the
  // top level costs 120 ms. Only the first follow, before any drop, enters it.
  const costs = [5, 8, 15, 120];
  const ceilingAt = (_i, t) => (Math.floor(t / 40000) % 2 ? 3 : 0);
  for (const predicted of [true, false]) {
    const governor = new FrameTimeGovernor({
      levelCount: 4,
      targetFrameTimeMs: TARGET,
      ceiling: 0,
    });
    const log = simulate({
      governor,
      plant: byLevel(costs),
      frames: 20000,
      noise: 0.05,
      ceilingAt,
      predict: predicted ? (level) => costs[Math.min(level + 1, 3)] : undefined,
    });
    const minutes = log[log.length - 1].t / 60000;
    assert.ok(minutes > 5, `the trace covers ${minutes.toFixed(1)} minutes`);
    const entries = log.filter(
      (e, k) => k > 0 && e.levelBefore === 3 && log[k - 1].levelBefore !== 3,
    );
    assert.equal(
      entries.filter((e) => e.followed).length,
      1,
      `prediction ${predicted}: only the first follow enters level 3`,
    );
    if (predicted) {
      assert.equal(entries.length, 1, "the prediction refuses every rise");
    } else {
      assert.ok(
        entries.length <= 5,
        `${entries.length} entries into level 3 in ${minutes.toFixed(1)} minutes`,
      );
    }
  }
});

test("P. a periodic failure settles within minutes instead of cycling", () => {
  for (const topOnly of [true, false]) {
    for (const period of [12, 20, 30]) {
      const governor = new FrameTimeGovernor({
        levelCount: 4,
        targetFrameTimeMs: TARGET,
      });
      const log = simulate({
        governor,
        plant: burstPlant([5, 8, 12, 15], period, topOnly),
        frames: 40000,
        noise: 0.05,
      });
      assert.ok(log[log.length - 1].t >= 600000, "the trace covers 10 min");
      const second = changes(log).filter((e) => e.t >= 300000 && e.t < 600000);
      assert.ok(
        second.length <= 4,
        `${topOnly ? "top level" : "every level"}, a hitch every ${period} s: ${second.length} changes in the second five minutes`,
      );
    }
  }
  // A slower period at the top level only: a repeated drop keeps doubling.
  const governor = new FrameTimeGovernor({
    levelCount: 4,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: burstPlant([5, 8, 12, 15], 60, true),
    frames: 56000,
    noise: 0.05,
  });
  assert.ok(log[log.length - 1].t >= 900000, "the trace covers 15 min");
  const third = changes(log).filter((e) => e.t >= 600000 && e.t < 900000);
  assert.ok(
    third.length <= 3,
    `a hitch every 60 s: ${third.length} changes in the third five minutes`,
  );
});

test("Q. with frame indices, stale samples never drop a second level at any readback latency", () => {
  for (const latency of [3, 7, 10, 12]) {
    const governor = new FrameTimeGovernor({
      levelCount: 4,
      targetFrameTimeMs: TARGET,
    });
    const log = simulate({
      governor,
      plant: byLevel([8, 12, 25, 60]),
      frames: 3000,
      latency,
      noise: 0.05,
      indices: true,
    });
    assert.deepEqual(moves(log), ["3->2"], `latency ${latency} frames`);
  }
});

test("R. a non-finite or backward time starts a new time base instead of freezing the governor", () => {
  // A ceiling moved with no time, then a level at 1.35 x target (under panic).
  for (const bad of [Number.NaN, undefined]) {
    const governor = new FrameTimeGovernor({
      levelCount: 4,
      targetFrameTimeMs: TARGET,
      ceiling: 0,
    });
    assert.equal(governor.setCeiling(3, bad), 3);
    const t = driveUntilStep(governor, 45);
    assert.ok(t !== undefined && t < 1000, `time ${bad}: no drop by ${t} ms`);
  }

  // A ceiling moved with no time after samples: the move is timed at the
  // last sample, so the drop that follows still waits the down cooldown.
  const late = new FrameTimeGovernor({
    levelCount: 4,
    targetFrameTimeMs: TARGET,
    ceiling: 0,
  });
  let last = 0;
  for (let k = 0; k < 60; k++) {
    last += 16.7;
    late.update({ timeMs: last, frameTimeMs: 5 });
  }
  assert.equal(late.setCeiling(3, Number.NaN), 3);
  const dropped = driveUntilStep(late, 45, last);
  assert.ok(
    dropped !== undefined && dropped - last >= 500 && dropped - last < 1500,
    `the drop came ${dropped - last} ms after the move`,
  );

  // A ceiling moved on a clock ahead of the samples.
  const ahead = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    ceiling: 0,
  });
  assert.equal(ahead.setCeiling(2, 1.7e12), 2);
  const t = driveUntilStep(ahead, 45);
  assert.ok(t !== undefined && t < 1000, `ahead clock: no drop by ${t} ms`);

  // A clock-domain switch: wall-clock stamps, then page-time stamps.
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    initialLevel: 0,
  });
  const EPOCH = 1.7e12;
  let now = 0;
  for (let k = 0; k < 120; k++) {
    now += 16.7;
    governor.update({ timeMs: EPOCH + now, frameTimeMs: 10 });
  }
  assert.equal(governor.level, 1, "headroom lifts the level once");
  const reasons = [];
  const switchedAt = now;
  while (governor.level < 2 && now - switchedAt < 10000) {
    now += 16.7;
    reasons.push(governor.update({ timeMs: now, frameTimeMs: 10 }).reason);
  }
  assert.equal(governor.level, 2, "the level still rises after the switch");
  assert.deepEqual(
    reasons.slice(0, 4),
    ["warmup", "warmup", "warmup", "warmup"],
    "samples on the old time base are dropped",
  );

  // A backward jump with no change on record: the old samples are dropped.
  const steady = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  for (let k = 1; k <= 300; k++) {
    steady.update({ timeMs: k * 16.7, frameTimeMs: 25 });
  }
  const back = [];
  for (let k = 1; k <= 4; k++) {
    back.push(
      steady.update({ timeMs: 1000 + k * 16.7, frameTimeMs: 25 }).reason,
    );
  }
  assert.deepEqual(back, ["warmup", "warmup", "warmup", "warmup"]);
});

test("S. a level whose frames alternate around the target holds", () => {
  // Mean 0.85 x target: heavy and light frames alternate at the top level.
  const governor = new FrameTimeGovernor({
    levelCount: 4,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: (level, i) => (level === 3 ? (i % 2 ? 0.55 : 1.15) * TARGET : 10),
    frames: 6000,
    noise: 0,
  });
  assert.deepEqual(moves(log), [], "the alternation fits on average");
});

test("T. a level that fails soon after the rise into it is held out longer, however long ago it last failed", () => {
  // Level 2 fails at once, level 1 then has no headroom for 700 s. When it
  // has, level 2 is retried and fails again 20 s after the rise: a failed
  // rise inside twice the last hold-out, so the hold-out doubles to 30 s.
  const plant = (level, i, t) => {
    if (level === 0) {
      return 8;
    }
    if (level === 1) {
      return t < 700000 ? 25 : 15;
    }
    return t < 700000 || (t >= 720000 && t < 722000) ? 45 : 15;
  };
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({ governor, plant, frames: 36000, noise: 0.05 });
  assert.ok(log[log.length - 1].t > 760000, "the trace covers 760 s");
  const steps = changes(log);
  assert.deepEqual(
    steps.slice(0, 4).map((e) => e.levelBefore + "->" + e.level),
    ["2->1", "1->2", "2->1", "1->2"],
  );
  const [, rise, drop, retry] = steps;
  assert.ok(drop.t - rise.t > 10000, "the failure comes after 10 s");
  assert.ok(
    retry.t - drop.t >= 29000,
    `the retry came ${Math.round(retry.t - drop.t)} ms after the failure`,
  );
});

test("U. a panic at the floor leaves the level at the floor", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    initialLevel: 0,
  });
  const log = simulate({ governor, plant: () => 100, frames: 300, noise: 0 });
  assert.ok(log.every((e) => e.level === 0));
  assert.deepEqual(moves(log), []);
});

test("V. an ordinary drop holds the level it left out for the base hold-out", () => {
  // Level 2 is heavy for 2 s only; the governor may not climb back for 15 s.
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: (level, i, t) => (level === 2 && t < 2000 ? 45 : 10),
    frames: 3000,
    noise: 0.05,
  });
  const steps = changes(log);
  assert.deepEqual(moves(log).slice(0, 2), ["2->1", "1->2"]);
  assert.ok(
    steps[1].t - steps[0].t >= 15000,
    `the rise came ${Math.round(steps[1].t - steps[0].t)} ms after the drop`,
  );
});

test("W. reset() forgets the measurements, the hold-outs and the drops", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const t = driveUntilStep(governor, 45);
  assert.equal(governor.setCeiling(0, t + 1), 0);
  governor.reset();
  assert.equal(governor.hasDroppedFrom(2), false);
  assert.equal(
    governor.setCeiling(2, t + 2),
    2,
    "after reset() the follow enters the level again",
  );
  assert.equal(
    governor.update({ timeMs: t + 3, frameTimeMs: 20 }).reason,
    "settle",
  );
});

test("X. the initial level is clamped to the ceiling", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    ceiling: 1,
    initialLevel: 2,
  });
  assert.equal(governor.level, 1);
  assert.equal(governor.ceiling, 1);
});

test("Y. the panic count restarts after a step and after a gap", () => {
  // After a panic drop, the next drop needs three fresh panic samples again.
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: byLevel([10, 60, 100]),
    frames: 200,
    noise: 0,
  });
  const drops = changes(log);
  assert.deepEqual(
    drops.map((e) => e.reason),
    ["panic", "panic"],
  );
  const counted = log.filter(
    (e) => e.i > drops[0].i && e.i <= drops[1].i && e.reason !== "settle",
  );
  assert.ok(counted.length >= 3, `${counted.length} fresh samples between`);

  // Two panic samples, a gap, one more: no panic.
  const gapped = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  gapped.update({ timeMs: 100, frameTimeMs: 100 });
  gapped.update({ timeMs: 200, frameTimeMs: 100 });
  const d = gapped.update({ timeMs: 5200, frameTimeMs: 100 });
  assert.equal(d.direction, 0);
  assert.equal(gapped.level, 2);
});

test("Z. a ceiling move discards the samples measured before it", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  let t = 0;
  for (let i = 3; i < 23; i++) {
    t += 20;
    governor.update({
      timeMs: t,
      frameTimeMs: 20,
      frameIndex: i - 3,
      nextFrameIndex: i + 1,
    });
  }
  assert.equal(governor.setCeiling(0, t, 23), 0);
  const reasons = [];
  for (let i = 23; i < 29; i++) {
    t += 16.7;
    reasons.push(
      governor.update({
        timeMs: t,
        frameTimeMs: i - 3 < 23 ? 20 : 8,
        frameIndex: i - 3,
        nextFrameIndex: i + 1,
      }).reason,
    );
  }
  assert.deepEqual(
    reasons,
    ["settle", "settle", "settle", "warmup", "warmup", "warmup"],
    "stale samples settle; every fresh one counts",
  );
});

test("AA. a ceiling follow never passes a level that failed into a costlier one it has not tried", () => {
  // The seat's cloud ladder [1, 2, 4, 3] as levels 0 to 3 and its altitude
  // bands as ceilings: orbit 0, between the altitudes 1, the ground 3. Tier 2
  // fails in the middle band, tier 4 fails at the ground, tier 3 (120 ms) is
  // never tried. Orbit, then back to the ground at 130 s.
  const ceilingAt = (_i, t) =>
    t < 5000 ? 0 : t < 20000 ? 1 : t < 120000 ? 3 : t < 130000 ? 0 : 3;
  const plant = (level, i, t) => [8, t < 20000 ? 45 : 15, 45, 120][level];
  const governor = new FrameTimeGovernor({
    levelCount: 4,
    targetFrameTimeMs: TARGET,
    ceiling: 0,
  });
  const log = simulate({
    governor,
    plant,
    frames: 12000,
    noise: 0.05,
    ceilingAt,
  });
  assert.ok(log[log.length - 1].t > 160000, "the trace covers 160 s");
  assert.equal(
    log.filter((e) => e.levelBefore === 3).length,
    0,
    "tier 3 is never drawn",
  );
  const back = log.find((e) => e.t > 130000 && e.ceiling === 3);
  assert.equal(
    back.levelBefore,
    1,
    "the return stops below tier 4, which failed, at tier 2, whose re-try held",
  );
});

test("AB. a time-base reset keeps the record of which levels failed", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const dropped = driveUntilStep(governor, 45);
  assert.equal(governor.level, 1);
  // The stamps jump back 10 s: a new time base. 25 ms at level 1 holds.
  const t = feed(governor, 25, dropped - 10000, 10);
  assert.equal(governor.hasDroppedFrom(2), true);
  assert.equal(governor.setCeiling(0, t + 1), 0);
  assert.equal(
    governor.setCeiling(2, t + 2),
    1,
    "the follow still stops below the level that failed",
  );
});

test("AC. a clock switch after a drop does not freeze the hold-out", () => {
  // A drop on wall-clock stamps, then page-time stamps: level 2 is cheap now.
  const EPOCH = 1.7e12;
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  driveUntilStep(governor, 45, EPOCH, EPOCH + 5000);
  assert.equal(governor.level, 1);
  let now = 1000;
  let rose;
  for (let k = 0; k < 3000 && rose === undefined; k++) {
    now += 16.7;
    if (governor.update({ timeMs: now, frameTimeMs: 10 }).direction > 0) {
      rose = now;
    }
  }
  assert.ok(
    rose !== undefined && rose - 1000 < 20000,
    `the level rose at ${rose} ms on the new clock`,
  );
});

test("AD. the signal covers a bounded window: an overload after a long steady run drops at once", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  let t = feed(governor, 10, 0, 1000);
  let heavy = 0;
  let d;
  do {
    t += 45;
    heavy++;
    d = governor.update({ timeMs: t, frameTimeMs: 45 });
  } while (d.direction === 0 && heavy < 200);
  assert.equal(d.reason, "down");
  assert.ok(heavy <= 15, `${heavy} samples at 45 ms before the drop`);
});

test("AE. a requested window longer than the maximum is clamped to it", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
    historySize: 1000,
  });
  let t = feed(governor, 10, 0, 200);
  let heavy = 0;
  let d;
  do {
    t += 45;
    heavy++;
    d = governor.update({ timeMs: t, frameTimeMs: 45 });
  } while (d.direction === 0 && heavy < 400);
  assert.equal(d.reason, "down");
  assert.ok(heavy <= 31, `${heavy} samples at 45 ms before the drop`);
  assert.equal(MAX_HISTORY_SIZE, 31);
});

test("AF. a level that fails again within twice the longest hold-out is held out longer", () => {
  // A hitch at the top level every 300 s: the second drop comes 300 s after
  // the first, long after the rise, and still doubles the hold-out to 30 s.
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  const log = simulate({
    governor,
    plant: burstPlant([8, 12, 15], 300, true),
    frames: 39000,
    noise: 0.05,
  });
  assert.ok(log[log.length - 1].t > 640000, "the trace covers 640 s");
  const steps = changes(log);
  assert.deepEqual(
    steps.slice(0, 4).map((e) => e.levelBefore + "->" + e.level),
    ["2->1", "1->2", "2->1", "1->2"],
  );
  const [, rise, drop, retry] = steps;
  assert.ok(drop.t - rise.t > 60000, "the second failure is not a failed rise");
  assert.ok(
    retry.t - drop.t >= 29000,
    `the retry came ${Math.round(retry.t - drop.t)} ms after the second failure`,
  );
});

test("AG. a follow re-enters a failed level only after a measured re-try of it has held", () => {
  const governor = new FrameTimeGovernor({
    levelCount: 3,
    targetFrameTimeMs: TARGET,
  });
  let t = driveUntilStep(governor, 45);
  assert.equal(governor.level, 1);
  const riseOnce = () => {
    let d;
    do {
      t += 16.7;
      d = governor.update({ timeMs: t, frameTimeMs: 10 });
    } while (d.direction === 0 && t < 120000);
    return d;
  };
  assert.equal(riseOnce().level, 2, "the measured re-try");
  // A moment at level 2, well inside its failed-rise window, then away and back.
  t = feed(governor, 10, t, 10);
  governor.setCeiling(0, t + 100);
  t += 200;
  assert.equal(
    governor.setCeiling(2, t),
    1,
    "inside the failed-rise window the follow stops below the level",
  );
  assert.equal(riseOnce().level, 2, "a second measured re-try");
  t = feed(governor, 10, t, 2000);
  assert.equal(governor.level, 2, "the re-try held for over 30 s");
  governor.setCeiling(0, t + 100);
  assert.equal(
    governor.setCeiling(2, t + 200),
    2,
    "after it held, the follow enters the level again",
  );
});
