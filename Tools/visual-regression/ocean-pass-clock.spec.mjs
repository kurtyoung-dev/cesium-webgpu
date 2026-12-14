// @purpose Pins the stepped clock of the landing performance windows and the two ocean-pass clock verdicts against a fake page world whose ocean copies the fork tip's frozen-clock compute skip and the main tree's dispatch-every-frame rule, and requires that fake to agree frame by frame with the skip decision and dispatch bookkeeping lifted from the engine's own renderer text (a clause removed from a scratch copy of the renderer breaks the agreement).
// @status ACTIVE
//
// The runner home is `test-visual-probe-contracts`.
//
// THE FAKE PAGE WORLD copies two engine rules and one profiler shape:
//   - the scene-time-to-seconds rule, `resolveOceanSimulationSeconds`
//     (`packages/engine/Source/Scene/OceanSurfacePrimitive.js:284-296`): the
//     first frame fixes the epoch and reads 0, later frames read the seconds
//     since it (the engine's own JulianDate does the arithmetic);
//   - the tip's skip, `pausedSceneTime`
//     (`packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts:634-642`):
//     skip when a valid bake exists, no bake is pending, the kernel is the
//     one last dispatched, the time is defined and within 1e-6 of the last
//     dispatched time; a dispatch records `hasValidBake`, the time and the
//     kernel (`:758-760`) and clears the pending bake (`:750-752`); the
//     last tests of the file lift those statements out of the renderer text
//     and require the fake to agree with them frame by frame;
//   - main's rule, dispatch every frame
//     (`git show HEAD:packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts`,
//     `:636-666`), on a cache that has no `hasValidBake` key;
//   - the profiler's result shape, the fields `summarizePassCost` reads
//     (`lib/metrics/gpu-pass-cost.mjs:65-110`) as `CesiumDebug.gpuPassCost`
//     returns them (`packages/engine/Source/Scene/CesiumDebug.js:500-545`): a
//     pass is listed only once a frame rendered while the profiler was on
//     dispatched it, `gpuPassCost(true)` resets, `gpuPassCost(false)` returns
//     nothing;
//   - the viewer loop's clock tick, `Clock.tick`
//     (`packages/core/Source/Clock.js:151`): it replaces
//     `currentTime` with a new JulianDate; the world can run one after every
//     render, the way an animation-frame callback landing between two awaited
//     frames would.
// The globe's public `water` accessor throws in the fake: it creates the
// facade in the engine (`Scene/Globe.js:734-739`), so the capability read must
// not touch it.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import * as timing from "./lib/frame-timing-steps.mjs";
import * as verdicts from "./lib/ocean-pass-clock-verdicts.mjs";
import { perfPassTiming } from "./lib/landing-verdicts.mjs";
import { OCEAN_COMPUTE_PASS_LABEL } from "./lib/landing-cell-table.mjs";

enableEngineTsResolution();
const { default: JulianDate } =
  await import("../../packages/core/Source/JulianDate.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const TIMING_FILE = path.join(here, "lib", "frame-timing-steps.mjs");
const VERDICTS_FILE = path.join(here, "lib", "ocean-pass-clock-verdicts.mjs");

const CELL = "E-FFT-ifft";
const OCEAN = OCEAN_COMPUTE_PASS_LABEL;
const GLOBE_PASS = "Globe tiles";
const START_ISO = "2026-06-21T12:00:00Z";
const WORK_DONE_TIMEOUT_MS = 20;

/**
 * A fake staged page: a clock holding a real JulianDate, a scene whose render
 * runs the fake ocean, and a `CesiumDebug.gpuPassCost`.
 *
 * @param {{tree?: "tip"|"main", tickClockOnRender?: boolean,
 *   throwOnRender?: number, brokenSkip?: boolean, emptyProfiler?: boolean}} options
 */
function makeWorld({
  tree = "tip",
  tickClockOnRender = false,
  throwOnRender = 0,
  brokenSkip = false,
  emptyProfiler = false,
} = {}) {
  const startTime = JulianDate.fromIso8601(START_ISO);
  const clock = { currentTime: JulianDate.clone(startTime) };
  const cache =
    tree === "tip"
      ? {
          hasValidBake: false,
          lastDispatchedTime: Number.NaN,
          lastDispatchedKernel: undefined,
        }
      : { frameNumber: 0 };
  const ocean = {
    epoch: undefined,
    paramsDirty: true,
    kernel: "stockham",
    timeSpeed: 1,
  };
  const profiler = { on: false, passes: new Map(), frames: 0 };
  const world = {
    startTime,
    clock,
    cache,
    ocean,
    renderTimes: [],
    dispatchFlags: [],
    renderCalls: 0,
  };

  const sample = (name, avgMs) => {
    const row = profiler.passes.get(name) ?? { total: 0, count: 0 };
    row.total += avgMs;
    row.count += 1;
    profiler.passes.set(name, row);
  };

  // Returns whether this frame dispatches the ocean compute pass.
  const oceanFrame = (time) => {
    // OceanSurfacePrimitive.js:284-296
    let elapsed;
    if (ocean.epoch === undefined) {
      ocean.epoch = JulianDate.clone(time, new JulianDate());
      elapsed = 0;
    } else {
      elapsed = JulianDate.secondsDifference(time, ocean.epoch);
    }
    const seconds = elapsed * ocean.timeSpeed;
    const bake = ocean.paramsDirty;
    // WebGPUOceanRenderer.ts:634-642 (tip only; main has no such rule)
    const paused =
      tree === "tip" &&
      !brokenSkip &&
      cache.hasValidBake === true &&
      !bake &&
      cache.lastDispatchedKernel === ocean.kernel &&
      elapsed !== undefined &&
      Math.abs(seconds - cache.lastDispatchedTime) <= 1.0e-6;
    if (paused) {
      return false;
    }
    if (bake) {
      ocean.paramsDirty = false; // WebGPUOceanRenderer.ts:750-752
    }
    if (tree === "tip") {
      cache.hasValidBake = true; // WebGPUOceanRenderer.ts:758-760
      cache.lastDispatchedTime = seconds;
      cache.lastDispatchedKernel = ocean.kernel;
    }
    return true;
  };

  const scene = {
    context: {
      _device: { queue: { onSubmittedWorkDone: () => Promise.resolve() } },
    },
    globe: {
      _water: { _ocean: { _primitive: { _webgpuCache: cache } } },
      get water() {
        throw new Error("globe.water creates the facade");
      },
    },
    render(time) {
      world.renderCalls++;
      if (throwOnRender > 0 && world.renderCalls === throwOnRender) {
        throw new Error("fake render failure");
      }
      world.renderTimes.push(JulianDate.clone(time, new JulianDate()));
      const dispatched = oceanFrame(time);
      world.dispatchFlags.push(dispatched);
      if (profiler.on) {
        profiler.frames++;
        if (!emptyProfiler) {
          sample(GLOBE_PASS, 0.8);
          if (dispatched) {
            sample(OCEAN, 0.05);
          }
        }
      }
      if (tickClockOnRender) {
        // Clock.js:151 replaces currentTime with a new JulianDate.
        clock.currentTime = JulianDate.addSeconds(
          clock.currentTime,
          1,
          new JulianDate(),
        );
      }
    },
  };

  const debug = {
    gpuPassCost(enabled) {
      if (enabled === true) {
        profiler.on = true;
        profiler.passes = new Map();
        profiler.frames = 0;
      } else if (enabled === false) {
        profiler.on = false;
        return undefined;
      }
      const passes = {};
      for (const [name, row] of profiler.passes) {
        const avgMs = row.total / row.count;
        passes[name] = { avgMs, lastMs: avgMs, minMs: avgMs, maxMs: avgMs };
      }
      return {
        enabled: profiler.on,
        frameAvgMs: 1.2,
        frameCount: profiler.frames,
        passes,
        sampleLedgerBalanced: true,
        coverageRatio: 1,
      };
    },
  };

  world.viewer = { clock, scene };
  world.debug = debug;
  return world;
}

/** Run `body` with the fake world installed as the page's globals. */
async function inPage(world, body) {
  const names = ["viewer", "CesiumDebug", "requestAnimationFrame"];
  const saved = new Map(
    names.map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  globalThis.viewer = world.viewer;
  globalThis.CesiumDebug = world.debug;
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  try {
    return await body({ evaluate: async (fn, arg) => fn(arg) });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) {
        Object.defineProperty(globalThis, name, descriptor);
      } else {
        delete globalThis[name];
      }
    }
  }
}

const readCensus = async () => ({});

/** One landing page record over a fresh world, as the probe would build it. */
async function runRecord(worldOptions, performanceArgs, module = timing) {
  const world = makeWorld(worldOptions);
  const record = await inPage(world, async (page) => {
    const perf = await module.measureLandingPerformance({
      page,
      readCensus,
      workDoneTimeoutMs: WORK_DONE_TIMEOUT_MS,
      ...performanceArgs,
    });
    const oceanSkip = await page.evaluate(module.pageReadOceanSkipCapability);
    return { cell: CELL, renderer: "webgpu", perf, oceanSkip };
  });
  return { world, record };
}

const secondsFromStart = (world) =>
  world.renderTimes.map(
    (time) =>
      Math.round(JulianDate.secondsDifference(time, world.startTime) * 1e6) /
      1e6,
  );

const STEPPED = {
  frames: 3,
  warmupFrames: 2,
  passFrames: 4,
  drainFrames: 2,
  clockStepSeconds: 0.5,
  frozenPassFrames: 3,
};
const FROZEN = { ...STEPPED, clockStepSeconds: 0 };

// ---------------------------------------------------------------------------
// The tip: a frozen window lists no ocean pass, a stepped one does.
// ---------------------------------------------------------------------------

test("tip + frozen window: the pass is untimed (the reading fails) and the frozen verdict passes", async () => {
  const { record } = await runRecord({ tree: "tip" }, FROZEN);
  assert.deepEqual(record.oceanSkip, { available: true, hasSkip: true });
  const timed = perfPassTiming(record);
  assert.equal(timed.available, true);
  assert.equal(timed.timed, false, "a frozen tip window lists no ocean pass");
  const frozen = verdicts.frozenClockNoOceanPassVerdict(CELL, record, OCEAN);
  assert.equal(frozen.id, `${CELL}:frozen-clock-no-ocean-pass`);
  assert.equal(frozen.pass, true, JSON.stringify(frozen));
  assert.equal(frozen.notRun, undefined);
  assert.ok(frozen.listedPasses.includes(GLOBE_PASS));
});

test("tip + stepped window: the ocean pass is listed and the stepped verdict passes; the frozen window after it lists none", async () => {
  const { world, record } = await runRecord({ tree: "tip" }, STEPPED);
  assert.equal(record.perf.clockStepSeconds, 0.5);
  assert.equal(record.perf.passCost.clockStepSeconds, 0.5);
  assert.equal(record.perf.frameTimes.clockStepSeconds, 0.5);
  assert.equal(record.perf.frozenPassCost.clockStepSeconds, 0);
  assert.equal(perfPassTiming(record).timed, true);
  const stepped = verdicts.steppedPassVerdict(CELL, record, OCEAN);
  assert.equal(stepped.id, `${CELL}:perf-pass-stepped`);
  assert.equal(stepped.pass, true, JSON.stringify(stepped));
  assert.ok(Math.abs(stepped.avgMs - 0.05) < 1e-9, String(stepped.avgMs));
  const frozen = verdicts.frozenClockNoOceanPassVerdict(CELL, record, OCEAN);
  assert.equal(frozen.pass, true, JSON.stringify(frozen));
  // Warm-up 0, .5; frame window 0, .5, 1; pass window (4 + 2 drain) 0..2.5;
  // two unmeasured frozen frames; the frozen window (3 + 2 drain) all at 0.
  assert.deepEqual(
    secondsFromStart(world),
    [0, 0.5, 0, 0.5, 1, 0, 0.5, 1, 1.5, 2, 2.5, 0, 0, 0, 0, 0, 0, 0],
  );
});

test("main + frozen window: the pass is listed, and the frozen verdict is NOT RUN tip-only", async () => {
  const { record } = await runRecord({ tree: "main" }, FROZEN);
  assert.deepEqual(record.oceanSkip, { available: true, hasSkip: false });
  assert.equal(perfPassTiming(record).timed, true);
  const frozenSummary = record.perf.frozenPassCost.passes;
  assert.ok(OCEAN in frozenSummary, "main dispatches the ocean every frame");
  const frozen = verdicts.frozenClockNoOceanPassVerdict(CELL, record, OCEAN);
  assert.equal(frozen.pass, false);
  assert.equal(frozen.notRun, true);
  assert.equal(
    frozen.reason,
    "tip-only: this tree has no frozen-clock compute skip (no OceanCache.hasValidBake)",
  );
});

test("main + stepped window: the stepped verdict passes", async () => {
  const { record } = await runRecord({ tree: "main" }, STEPPED);
  const stepped = verdicts.steppedPassVerdict(CELL, record, OCEAN);
  assert.equal(stepped.pass, true, JSON.stringify(stepped));
});

// ---------------------------------------------------------------------------
// The clock: restored after a window, and unchanged by a step of 0.
// ---------------------------------------------------------------------------

test("a stepped frame window and a stepped pass window restore the clock, also when the render throws mid-window", async () => {
  for (const [label, run, options] of [
    [
      "frame window",
      timing.pageSampleFrameTimes,
      { frames: 4, warmupFrames: 2, clockStepSeconds: 2 },
    ],
    [
      "pass window",
      timing.pageSampleGpuPassCost,
      { frames: 4, drainFrames: 2, clockStepSeconds: 2 },
    ],
  ]) {
    for (const throwOnRender of [0, 3]) {
      const world = makeWorld({ tickClockOnRender: true, throwOnRender });
      const entry = JulianDate.clone(world.clock.currentTime, new JulianDate());
      const result = await inPage(world, () =>
        run({ ...options, workDoneTimeoutMs: WORK_DONE_TIMEOUT_MS }),
      );
      const where = `${label}, throwOnRender ${throwOnRender}`;
      assert.ok(world.renderCalls >= 3, where);
      assert.equal(
        JulianDate.compare(world.clock.currentTime, entry),
        0,
        `the clock is back at its entry time (${where})`,
      );
      assert.notEqual(
        world.clock.currentTime,
        entry,
        "a clone, not the original",
      );
      // The render times counted on from the entry time, not from the ticks.
      const rendered = secondsFromStart(world);
      assert.deepEqual(
        rendered,
        rendered.map((_, index) => index * 2),
        where,
      );
      if (throwOnRender > 0) {
        const failed = result.outcome === "render-error" || !result.available;
        assert.ok(failed, `the throw is reported (${where})`);
      }
    }
  }
});

test("step 0 renders the clock's current time on every frame and never touches the clock", async () => {
  const still = makeWorld();
  await inPage(still, () =>
    timing.pageSampleFrameTimes({
      frames: 3,
      warmupFrames: 2,
      workDoneTimeoutMs: WORK_DONE_TIMEOUT_MS,
    }),
  );
  assert.deepEqual(secondsFromStart(still), [0, 0, 0, 0, 0]);
  assert.equal(still.renderTimes.length, 5);

  // With the loop ticking the clock between frames, step 0 follows it
  // (`viewer.clock.currentTime` is read per frame) and leaves it where the
  // ticks put it.
  const ticking = makeWorld({ tickClockOnRender: true });
  const result = await inPage(ticking, () =>
    timing.pageSampleGpuPassCost({
      frames: 3,
      drainFrames: 1,
      workDoneTimeoutMs: WORK_DONE_TIMEOUT_MS,
    }),
  );
  assert.deepEqual(secondsFromStart(ticking), [0, 1, 2, 3]);
  assert.equal(
    JulianDate.secondsDifference(ticking.clock.currentTime, ticking.startTime),
    4,
  );
  assert.equal(result.clockStepSeconds, 0);
});

test("a step below or at 0, or not a number, is a frozen window", async () => {
  for (const clockStepSeconds of [0, -1, Number.NaN, undefined]) {
    const world = makeWorld();
    const result = await inPage(world, () =>
      timing.pageSampleFrameTimes({
        frames: 2,
        warmupFrames: 0,
        workDoneTimeoutMs: WORK_DONE_TIMEOUT_MS,
        clockStepSeconds,
      }),
    );
    assert.deepEqual(secondsFromStart(world), [0, 0]);
    assert.equal(result.clockStepSeconds, 0);
  }
});

// ---------------------------------------------------------------------------
// Round-1 negative control: the round-1 kit (step 0, no frozen window).
// ---------------------------------------------------------------------------

test("round-1 negative control: a step-0 tip record is NOT RUN for the stepped verdict, never a pass", async () => {
  const { record } = await runRecord(
    { tree: "tip" },
    { frames: 3, warmupFrames: 2, passFrames: 4, drainFrames: 2 },
  );
  assert.equal(record.perf.clockStepSeconds, 0);
  assert.equal(record.perf.frozenPassCost.available, false);
  assert.equal(
    perfPassTiming(record).timed,
    false,
    "the round-1 reading: the ocean pass is untimed",
  );
  const stepped = verdicts.steppedPassVerdict(CELL, record, OCEAN);
  assert.equal(stepped.notRun, true, JSON.stringify(stepped));
  assert.equal(stepped.pass, false);
  assert.match(stepped.reason, /not stepped/);
  // A record from a kit that never wrote the field reads the same.
  const legacy = {
    ...record,
    perf: { ...record.perf, clockStepSeconds: undefined },
  };
  const legacyVerdict = verdicts.steppedPassVerdict(CELL, legacy, OCEAN);
  assert.equal(legacyVerdict.notRun, true);
  // And no frozen window was taken, so the frozen verdict cannot read.
  const frozen = verdicts.frozenClockNoOceanPassVerdict(CELL, record, OCEAN);
  assert.equal(frozen.notRun, true);
  assert.match(frozen.reason, /no frozen-clock per-pass window was requested/);
});

// ---------------------------------------------------------------------------
// Verdict negative controls: inputs that must read RED, and unreadable ones.
// ---------------------------------------------------------------------------

test("a stepped window that does not list the pass reads RED, not NOT RUN", async () => {
  const { record } = await runRecord({ tree: "tip" }, FROZEN);
  const asIfStepped = {
    ...record,
    perf: { ...record.perf, clockStepSeconds: 0.5 },
  };
  const verdict = verdicts.steppedPassVerdict(CELL, asIfStepped, OCEAN);
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, undefined);
  assert.match(verdict.reason, /does not list/);
});

test("a tip whose compute skip does not hold reads RED on the frozen verdict", async () => {
  // The cache carries the key, but the pass runs on every frame.
  const { record } = await runRecord(
    { tree: "tip", brokenSkip: true },
    STEPPED,
  );
  assert.deepEqual(record.oceanSkip, { available: true, hasSkip: true });
  const verdict = verdicts.frozenClockNoOceanPassVerdict(CELL, record, OCEAN);
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, undefined);
  assert.match(verdict.reason, /lists .* although this tree skips/);
});

test("unreadable inputs are NOT RUN: no profiler, no capability, no window, an empty window", async () => {
  const { record } = await runRecord({ tree: "tip" }, STEPPED);
  const withPerf = (patch) => ({
    ...record,
    perf: { ...record.perf, ...patch },
  });

  const noProfiler = withPerf({
    passCost: { available: false, reason: "no timestamp-query" },
  });
  assert.equal(
    verdicts.steppedPassVerdict(CELL, noProfiler, OCEAN).notRun,
    true,
  );
  assert.equal(
    verdicts.steppedPassVerdict(CELL, { cell: CELL }, OCEAN).notRun,
    true,
  );

  const noCapability = {
    ...record,
    oceanSkip: { available: false, hasSkip: false, reason: "no primitive" },
  };
  const unread = verdicts.frozenClockNoOceanPassVerdict(
    CELL,
    noCapability,
    OCEAN,
  );
  assert.equal(unread.notRun, true);
  assert.match(unread.reason, /no primitive/);
  assert.equal(
    verdicts.frozenClockNoOceanPassVerdict(CELL, { perf: record.perf }, OCEAN)
      .notRun,
    true,
  );

  const noFrozen = withPerf({ frozenPassCost: undefined });
  assert.equal(
    verdicts.frozenClockNoOceanPassVerdict(CELL, noFrozen, OCEAN).notRun,
    true,
  );
  const frozenUnavailable = withPerf({
    frozenPassCost: { available: false, reason: "profiler off" },
  });
  assert.equal(
    verdicts.frozenClockNoOceanPassVerdict(CELL, frozenUnavailable, OCEAN)
      .notRun,
    true,
  );

  // A profiler that lists nothing at all proves nothing about one pass.
  const empty = await runRecord({ tree: "tip", emptyProfiler: true }, STEPPED);
  const emptyVerdict = verdicts.frozenClockNoOceanPassVerdict(
    CELL,
    empty.record,
    OCEAN,
  );
  assert.equal(emptyVerdict.notRun, true, JSON.stringify(emptyVerdict));
});

// ---------------------------------------------------------------------------
// The capability read.
// ---------------------------------------------------------------------------

test("pageReadOceanSkipCapability reads private fields only: tip has the skip, main does not, no primitive or cache is unavailable", async () => {
  for (const [tree, hasSkip] of [
    ["tip", true],
    ["main", false],
  ]) {
    const world = makeWorld({ tree });
    const read = await inPage(world, () =>
      timing.pageReadOceanSkipCapability(),
    );
    assert.deepEqual(read, { available: true, hasSkip }, tree);
  }

  const noPrimitive = makeWorld();
  noPrimitive.viewer.scene.globe._water._ocean._primitive = undefined;
  const a = await inPage(noPrimitive, () =>
    timing.pageReadOceanSkipCapability(),
  );
  assert.equal(a.available, false);
  assert.equal(a.hasSkip, false);
  assert.ok(a.reason);

  const noCache = makeWorld();
  noCache.viewer.scene.globe._water._ocean._primitive._webgpuCache = undefined;
  const b = await inPage(noCache, () => timing.pageReadOceanSkipCapability());
  assert.equal(b.available, false);
  assert.ok(b.reason);

  const noOcean = makeWorld();
  noOcean.viewer.scene.globe._water = undefined;
  const c = await inPage(noOcean, () => timing.pageReadOceanSkipCapability());
  assert.equal(c.available, false);
});

test("measureLandingPerformance adds the two fields and no extra page call at the defaults", async () => {
  const calls = [];
  const page = {
    evaluate: async (fn, arg) => {
      calls.push([fn.name, arg]);
      return { available: true, args: arg };
    },
  };
  const result = await timing.measureLandingPerformance({
    page,
    readCensus,
    frames: 3,
    warmupFrames: 2,
    passFrames: 4,
  });
  assert.deepEqual(
    calls.map(([name]) => name),
    ["pageSampleFrameTimes", "pageSampleFrameTimes", "pageSampleGpuPassCost"],
  );
  assert.ok(calls.every(([, arg]) => arg.clockStepSeconds === 0));
  assert.equal(result.clockStepSeconds, 0);
  assert.equal(result.frozenPassCost.available, false);
  assert.deepEqual(Object.keys(result).sort(), [
    "census",
    "clockStepSeconds",
    "frameTimes",
    "frozenPassCost",
    "passCost",
    "warmup",
  ]);
});

// ---------------------------------------------------------------------------
// Inertness mutants: each makes the clause unreachable and shows the key
// reading change.
// ---------------------------------------------------------------------------

test("mutant: the per-frame time step removed -> the stepped tip window loses the pass", async () => {
  const stepAnchors = [
    // pageSampleFrameTimes
    [
      "? JD.addSeconds(start, i * step, new JD())\n        : viewer.clock.currentTime;\n      const t0",
      "? JD.addSeconds(start, 0 * step, new JD())\n        : viewer.clock.currentTime;\n      const t0",
    ],
    // pageSampleGpuPassCost
    [
      "? JD.addSeconds(start, i * step, new JD())\n        : viewer.clock.currentTime;\n      scene.render(time);\n      await Promise.race",
      "? JD.addSeconds(start, 0 * step, new JD())\n        : viewer.clock.currentTime;\n      scene.render(time);\n      await Promise.race",
    ],
  ];
  const mutated = await importMutated(TIMING_FILE, stepAnchors);
  const { record } = await runRecord({ tree: "tip" }, STEPPED, mutated);
  // The unmutated module lists the pass here (case "tip + stepped").
  const stepped = verdicts.steppedPassVerdict(CELL, record, OCEAN);
  assert.equal(
    stepped.pass,
    false,
    "the pass is gone once frames stop stepping",
  );
  assert.equal(perfPassTiming(record).timed, false);
});

test("mutant: the clock restore removed -> the restore case goes red", async () => {
  const mutated = await importMutated(TIMING_FILE, [
    ["  } finally {\n    if (JD) {", "  } finally {\n    if (false && JD) {"],
    [
      "is not a measurement.\n    }\n    if (JD) {",
      "is not a measurement.\n    }\n    if (false && JD) {",
    ],
  ]);
  for (const [run, options] of [
    [mutated.pageSampleFrameTimes, { frames: 4, warmupFrames: 2 }],
    [mutated.pageSampleGpuPassCost, { frames: 4, drainFrames: 2 }],
  ]) {
    const world = makeWorld({ tickClockOnRender: true });
    const entry = JulianDate.clone(world.clock.currentTime, new JulianDate());
    await inPage(world, () =>
      run({
        ...options,
        clockStepSeconds: 2,
        workDoneTimeoutMs: WORK_DONE_TIMEOUT_MS,
      }),
    );
    assert.notEqual(
      JulianDate.compare(world.clock.currentTime, entry),
      0,
      "without the restore the ticks leave the clock moved",
    );
  }
});

test("mutant: the frozen verdict's hasSkip branch unreachable -> the main case goes red", async () => {
  const mutated = await importMutated(VERDICTS_FILE, [
    ["if (skip.hasSkip !== true) {", "if (false && skip.hasSkip !== true) {"],
  ]);
  const { record } = await runRecord({ tree: "main" }, FROZEN);
  const verdict = mutated.frozenClockNoOceanPassVerdict(CELL, record, OCEAN);
  assert.notEqual(verdict.notRun, true, "the tip-only branch no longer fires");
  assert.equal(verdict.pass, false, "main's frozen window lists the pass");
});

test("mutant: the stepped gate unreachable -> the round-1 record is no longer NOT RUN", async () => {
  const mutated = await importMutated(VERDICTS_FILE, [
    [
      'if (!(typeof step === "number" && Number.isFinite(step) && step > 0)) {',
      "if (false) {",
    ],
  ]);
  const { record } = await runRecord(
    { tree: "tip" },
    { frames: 3, warmupFrames: 2, passFrames: 4, drainFrames: 2 },
  );
  const verdict = mutated.steppedPassVerdict(CELL, record, OCEAN);
  assert.notEqual(verdict.notRun, true);
});

test("mutant: the frozen priming frames removed -> the tip frozen window lists the pass and the verdict goes red", async () => {
  const mutated = await importMutated(TIMING_FILE, [
    ["warmupFrames: FROZEN_PRIME_FRAMES,", "warmupFrames: 0,"],
  ]);
  const { record } = await runRecord({ tree: "tip" }, STEPPED, mutated);
  assert.ok(
    OCEAN in record.perf.frozenPassCost.passes,
    "the first frozen frame moved time back and dispatched",
  );
  const verdict = verdicts.frozenClockNoOceanPassVerdict(CELL, record, OCEAN);
  assert.equal(verdict.pass, false);
});

// ---------------------------------------------------------------------------
// The fake's skip rule against the engine's own text.
// ---------------------------------------------------------------------------
//
// The fake world above copies the renderer's skip decision and its bookkeeping.
// A copy can drift, so these tests lift the engine's own statements out of
// WebGPUOceanRenderer.ts (each anchor must occur exactly once), run them on a
// cache and a primitive as plain JavaScript, and require the fake and the lifted
// engine text to agree frame by frame over a script that freezes, steps, changes
// the kernel, dirties the parameters and changes the time speed.

const RENDERER_FILE = path.join(
  here,
  "..",
  "..",
  "packages",
  "engine",
  "Source",
  "Renderer",
  "WebGPU",
  "WebGPUOceanRenderer.ts",
);
const COMPUTE_CHAIN_FILE = path.join(
  here,
  "..",
  "..",
  "packages",
  "engine",
  "Source",
  "Renderer",
  "WebGPU",
  "WebGPUOceanComputeChain.ts",
);

function liftFrom(source, start, end) {
  const first = source.indexOf(start);
  assert.notEqual(first, -1, `lift anchor missing: ${start}`);
  assert.equal(
    source.indexOf(start, first + start.length),
    -1,
    `lift anchor is not unique: ${start}`,
  );
  const last = source.indexOf(end, first);
  assert.notEqual(last, -1, `lift end missing: ${end}`);
  return source.slice(first, last + end.length);
}

/**
 * The engine's frame bookkeeping, lifted from the renderer: the scene-seconds
 * rule, the bake flag, the skip decision and, for a frame that is not skipped,
 * the dirty-flag clear and the dispatch stamp. Returns a function
 * `(cache, p, elapsedSeconds) => dispatched`.
 */
function liftEngineFrame(rendererText = null, chainText = null) {
  const renderer = (
    rendererText ?? fs.readFileSync(RENDERER_FILE, "utf8")
  ).replace(/\r\n/g, "\n");
  const chain = (
    chainText ?? fs.readFileSync(COMPUTE_CHAIN_FILE, "utf8")
  ).replace(/\r\n/g, "\n");
  const kernelRule = liftFrom(
    chain,
    'return value === "pingpong" ? "pingpong" : "stockham";',
    '"stockham";',
  );
  const simulation = liftFrom(
    renderer,
    "cache.simulationSeconds =\n    elapsedSeconds !== undefined",
    "FALLBACK_FRAME_SECONDS;",
  );
  const timeLines = liftFrom(
    renderer,
    "const timeSpeed = p._timeSpeed ?? 1.0;",
    "cache.simulationSeconds * timeSpeed;",
  );
  const bake = liftFrom(
    renderer,
    "const wantsBake = cache.paramsDirty || p._paramsDirty === true;",
    "nowBakeMs - (cache._lastH0BakeWallMs ?? -1e9) >= 120.0;\n  }",
  );
  const kernel = liftFrom(
    renderer,
    "const activeKernel = resolveOceanIfftKernel(p._ifftKernel);",
    "(p._ifftKernel);",
  );
  const paused = liftFrom(renderer, "const pausedSceneTime =", "1.0e-6;");
  const clear = liftFrom(
    renderer,
    "if (bake) {\n      cache.paramsDirty = false;",
    "cache._lastH0BakeWallMs = nowBakeMs;\n      }\n    }",
  );
  const stamp = liftFrom(
    renderer,
    "cache.hasValidBake = true;\n    cache.lastDispatchedTime = time;",
    "cache.lastDispatchedKernel = activeKernel;",
  );
  const body = `
    const FALLBACK_FRAME_SECONDS = 1.0 / 60.0;
    const resolveOceanIfftKernel = (value) => { ${kernelRule} };
    ${simulation}
    ${timeLines}
    ${bake}
    ${kernel}
    ${paused}
    if (!pausedSceneTime) {
      ${clear}
      ${stamp}
    }
    return !pausedSceneTime;`;
  // eslint-disable-next-line no-new-func
  return new Function("cache", "p", "elapsedSeconds", body);
}

/** One scripted step: a render at `seconds`, or a change made before the next. */
const DRIFT_SCRIPT = [
  { seconds: 0 },
  { seconds: 0 }, // frozen: skipped
  { seconds: 0.5 },
  { seconds: 0.5 }, // frozen again: skipped
  { kernel: "pingpong" },
  { seconds: 0.5 }, // the kernel changed: dispatched
  { seconds: 0.5 }, // skipped
  { dirty: true },
  { seconds: 0.5 }, // a parameter changed: dispatched
  { seconds: 1 },
  { speed: 2 },
  { seconds: 1 }, // the scaled time moved: dispatched
  { seconds: 1 }, // skipped
  { seconds: 1.25 },
  { seconds: 1.25 }, // skipped
];

/** Run the script on the fake world and on a lifted engine frame. */
function runDrift(world, frame) {
  const cache = {
    paramsDirty: true,
    hasValidBake: false,
    lastDispatchedTime: Number.NaN,
    lastDispatchedKernel: undefined,
    simulationSeconds: 0,
  };
  const p = { _ifftKernel: "stockham", _paramsDirty: false, _timeSpeed: 1 };
  const fake = [];
  const engine = [];
  let epoch;
  for (const step of DRIFT_SCRIPT) {
    if (step.kernel !== undefined) {
      world.ocean.kernel = step.kernel;
      p._ifftKernel = step.kernel;
    } else if (step.dirty === true) {
      world.ocean.paramsDirty = true;
      p._paramsDirty = true;
    } else if (step.speed !== undefined) {
      world.ocean.timeSpeed = step.speed;
      p._timeSpeed = step.speed;
    } else {
      const time = JulianDate.addSeconds(
        world.startTime,
        step.seconds,
        new JulianDate(),
      );
      const before = world.dispatchFlags.length;
      world.viewer.scene.render(time);
      fake.push({
        dispatched: world.dispatchFlags[before],
        hasValidBake: world.cache.hasValidBake,
        lastDispatchedTime: world.cache.lastDispatchedTime,
        lastDispatchedKernel: world.cache.lastDispatchedKernel,
      });
      // The engine's scene-seconds rule: the first frame fixes the epoch.
      epoch ??= time;
      const elapsed = JulianDate.secondsDifference(time, epoch);
      const dispatched = frame(cache, p, elapsed);
      engine.push({
        dispatched,
        hasValidBake: cache.hasValidBake,
        lastDispatchedTime: cache.lastDispatchedTime,
        lastDispatchedKernel: cache.lastDispatchedKernel,
      });
    }
  }
  return { fake, engine };
}

test("the fake ocean's skip and bookkeeping agree, frame by frame, with the engine's own renderer text", () => {
  const { fake, engine } = runDrift(
    makeWorld({ tree: "tip" }),
    liftEngineFrame(),
  );
  assert.deepEqual(fake, engine);
  // The script exercises both outcomes the verdicts rest on.
  assert.deepEqual(
    engine.map((row) => row.dispatched),
    [
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      true,
      true,
      false,
      true,
      false,
    ],
  );
});

test("a frame with no scene time is never skipped, in the engine's own text", () => {
  const frame = liftEngineFrame();
  const cache = {
    paramsDirty: false,
    hasValidBake: true,
    lastDispatchedTime: 0,
    lastDispatchedKernel: "stockham",
    simulationSeconds: 0,
  };
  const p = { _ifftKernel: "stockham", _paramsDirty: false, _timeSpeed: 1 };
  assert.equal(frame(cache, p, 0), false, "a frozen defined time is skipped");
  assert.equal(frame(cache, p, undefined), true, "no clock: dispatched");
  assert.ok(cache.simulationSeconds > 0, "and the phase advanced by a step");
});

test("MUTANT: with the kernel clause removed from a scratch copy of the renderer the lifted frame no longer agrees with the fake", () => {
  const renderer = fs
    .readFileSync(RENDERER_FILE, "utf8")
    .replace(/\r\n/g, "\n");
  const anchor = "    cache.lastDispatchedKernel === activeKernel &&\n";
  assert.equal(renderer.split(anchor).length - 1, 1, "the anchor occurs once");
  const mutated = renderer.replace(anchor, () => "");
  const { fake, engine } = runDrift(
    makeWorld({ tree: "tip" }),
    liftEngineFrame(mutated),
  );
  assert.notDeepEqual(
    fake,
    engine,
    "the kernel change is no longer a dispatch",
  );
});

test("MUTANT: with the frozen-time tolerance widened in a scratch copy of the renderer the lifted frame no longer agrees with the fake", () => {
  const renderer = fs
    .readFileSync(RENDERER_FILE, "utf8")
    .replace(/\r\n/g, "\n");
  const anchor = "Math.abs(time - cache.lastDispatchedTime) <= 1.0e-6;";
  assert.equal(renderer.split(anchor).length - 1, 1, "the anchor occurs once");
  const mutated = renderer.replace(
    anchor,
    () => "Math.abs(time - cache.lastDispatchedTime) <= 1.0 + 1.0e-6;",
  );
  const { fake, engine } = runDrift(
    makeWorld({ tree: "tip" }),
    liftEngineFrame(mutated),
  );
  assert.notDeepEqual(fake, engine, "a half-second step is skipped");
});
