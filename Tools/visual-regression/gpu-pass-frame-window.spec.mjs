// gpu-pass-frame-window.spec.mjs - the per-frame GPU pass window of the landing performance leg.
// @purpose Drives lib/frame-timing-steps.mjs pageSampleGpuPassFrames against the engine's REAL WebGPUTimestampProfiler (transpiled from packages/engine) on a fake device, queue and scene, and pins by tables of cases that close each class: per-frame attribution (N frames give N records in order, each read frame with its own intervals, pass sums and span; a late readback is never credited to a later frame; a render must arm exactly one profiled frame, checked right after it, and an arm from outside the render is never read), every bound reported when it runs out, every access the window makes on a stand-in, recorded in clean runs of the four prior states and of windows that end early and then failed one at a time (the result is returned and names the failure, exit.errors names a failed exit step and nothing else, every other exit step still runs, exit.drain is what the drain returned, the page is as found), with a check that every member any window run reached was failed, what the result says on each way out (reasons, result.error, exit.aggregateReset, exit.drain; cpuMs and workDoneMs on a scripted page clock), a non-WebGPU page named by its renderer, a JSON-safe result with its meaning; that pageSampleGpuPassCost leaves an on profiler on; that lib/cpu-sampler.mjs leaves a paused stretch out and both series sample again after a window whose page call rejects or throws; and that the landing probe's --pass-frame-window is opt-in (the report without it equals the probe with the flag removed), refused without a performance leg or above its cap, and with it adds only perf.passFrameWindow, the CPU series unmasked and unchanged.
// @status ACTIVE
//
// The runner home is `test-visual-probe-contracts`, beside `ocean-pass-clock.spec.mjs`, which drives the same piece's
// page functions against a fake page world, and the probe specs that run the landing descriptor on the fake browser.
//
// THE FAKE GPU. The profiler is the engine's own class. The fake device gives it query sets and buffers; a pass that
// the profiler arms gets its begin and end timestamps written straight into the readback buffer of the ring slot the
// profiler chose, and each readback's map settles when the plan of that frame says: with the frame's submitted work
// (`prompt`), at the next animation frame (`late-raf`, after the frame's own drain ran out and before the next frame's
// reset), at the start of the next render (`late-next-render`, after the next frame's reset), never, or rejected.
//
// RUN: CESIUM_LANE=<lane> node --test Tools/visual-regression/gpu-pass-frame-window.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import * as timing from "./lib/frame-timing-steps.mjs";
import { startCpuSampler, summarizeCpuSamples } from "./lib/cpu-sampler.mjs";
import { makeFakeBrowser } from "./lib/landing-fake-browser.mjs";
import { runProbe } from "./lib/probe-runtime.mjs";
import { p14Log } from "./fixtures/probe-landing-cells-support.mjs";
import { descriptor } from "./probe-landing-cells.mjs";

// ---------------------------------------------------------------------------
// No real time inside a case
// ---------------------------------------------------------------------------
//
// Every case runs on one virtual clock its world owns (`makeTime`): the page
// function's `setTimeout`, `clearTimeout`, `requestAnimationFrame` and
// `performance.now`, the stand-in world's own timers and the engine
// profiler's drain bound all read and schedule on it, and `inPage` advances it
// from one timer to the next only when nothing else can happen. While a case
// runs, a NAMED LIST of real timer entry points is guarded, and nothing beyond
// that list: the globals `setTimeout`, `setInterval`, `setImmediate` and
// `requestAnimationFrame`; `node:timers` `setTimeout`, `setInterval`,
// `setImmediate`; `node:timers/promises` `setTimeout`, `setInterval`,
// `setImmediate`, `scheduler.wait`, `scheduler.yield`; and
// `AbortSignal.timeout`. A call of one of them whose caller is the page
// function (lib/frame-timing-steps.mjs), this file (the stand-in world) or the
// transpiled engine profiler (a `data:` module) fails the case, by name. The
// test runner's own timers live in Node's internals, whose frames are none of
// those, and pass through. Unseen: every other way to wait on real time (a
// socket, file or worker timeout, `Atomics.wait`, an `events.once` on
// something that fires later), and a listed function a module copied into a
// variable when it was evaluated (a statically imported module runs before
// this file's body, so such a copy is the real function); named ES imports of
// the built-ins are live bindings and see the guards.

const requireBuiltin = createRequire(import.meta.url);
const nodeTimers = requireBuiltin("node:timers");
const nodeTimerPromises = requireBuiltin("node:timers/promises");
/** The harness's own turn of the event loop, taken before the guards exist. */
const harnessImmediate = globalThis.setImmediate;
const CASE = { active: false, violations: [] };
const IN_CASE_FILES = [
  "frame-timing-steps.mjs",
  "gpu-pass-frame-window.spec.mjs",
  "data:text/javascript",
];
const realTimerGuard = (name, real) =>
  function (...args) {
    // [Error, this guard, the code that called it]
    const caller = (String(new Error().stack).split("\n")[2] ?? "").trim();
    if (CASE.active && IN_CASE_FILES.some((file) => caller.includes(file))) {
      const line = `a real ${name} was called inside a case: ${caller}`;
      CASE.violations.push(line);
      throw new Error(line);
    }
    if (typeof real !== "function") {
      throw new Error(`there is no real ${name} in Node`);
    }
    return real.apply(this, args);
  };
for (const name of ["setTimeout", "setInterval", "setImmediate"]) {
  globalThis[name] = realTimerGuard(name, globalThis[name]);
  nodeTimers[name] = realTimerGuard(name, nodeTimers[name]);
  nodeTimerPromises[name] = realTimerGuard(
    `timers/promises ${name}`,
    nodeTimerPromises[name],
  );
}
for (const name of ["wait", "yield"]) {
  nodeTimerPromises.scheduler[name] = realTimerGuard(
    `timers/promises scheduler.${name}`,
    nodeTimerPromises.scheduler[name],
  );
}
AbortSignal.timeout = realTimerGuard(
  "AbortSignal.timeout",
  AbortSignal.timeout,
);
globalThis.requestAnimationFrame = realTimerGuard(
  "requestAnimationFrame",
  undefined,
);
syncBuiltinESMExports();

/**
 * One virtual clock: `now` in milliseconds, and timers that fire in order of
 * their time (then of their scheduling) when `fireNext` is called.
 */
function makeTime() {
  const queue = [];
  let seq = 0;
  const time = {
    now: 1000,
    setTimeout(fn, ms = 0, ...args) {
      const delay = Number.isFinite(Number(ms)) ? Math.max(0, Number(ms)) : 0;
      const timer = { at: time.now + delay, seq: seq++, fn, args };
      queue.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const at = queue.indexOf(timer);
      if (at !== -1) {
        queue.splice(at, 1);
      }
    },
    /** Fire the earliest timer, moving `now` to its time; false if none. */
    fireNext() {
      if (queue.length === 0) {
        return false;
      }
      let first = 0;
      for (let i = 1; i < queue.length; i++) {
        const a = queue[i];
        const b = queue[first];
        if (a.at < b.at || (a.at === b.at && a.seq < b.seq)) {
          first = i;
        }
      }
      const [timer] = queue.splice(first, 1);
      time.now = Math.max(time.now, timer.at);
      timer.fn(...timer.args);
      return true;
    },
  };
  return time;
}

/**
 * Run `body` as a case: the real-timer guard watches it, and a few turns of
 * the event loop after it (the harness's own, taken before the guards) let a
 * continuation it scheduled, such as a dynamic import, run while it watches.
 */
async function inCase(body) {
  CASE.active = true;
  CASE.violations = [];
  try {
    return await body();
  } finally {
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => harnessImmediate(resolve));
    }
    CASE.active = false;
    assert.deepEqual(
      CASE.violations,
      [],
      "a case of this spec called a real timer",
    );
  }
}

/**
 * Microtask turns `inPage` lets run before it fires the next timer: enough
 * for the deepest promise chain of the page function and the profiler to
 * settle. A count of turns, not a wall-clock wait.
 */
const SETTLE_TURNS = 200;
const settleMicrotasks = async () => {
  for (let i = 0; i < SETTLE_TURNS; i++) {
    await null;
  }
};

enableEngineTsResolution();
const { default: JulianDate } =
  await import("../../packages/engine/Source/Core/JulianDate.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const engineWebGPU = path.resolve(
  here,
  "../../packages/engine/Source/Renderer/WebGPU",
);
const PROBE_MODULE = path.join(here, "probe-landing-cells.mjs");

// ---------------------------------------------------------------------------
// The engine's profiler, transpiled
// ---------------------------------------------------------------------------

const toDataUrl = (code) =>
  `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
async function transpile(source) {
  const { code } = await transform(source, {
    loader: "ts",
    format: "esm",
    target: "es2022",
  });
  return toDataUrl(code);
}
const accountingUrl = await transpile(
  await readFile(
    path.join(engineWebGPU, "WebGPUTimestampAccounting.ts"),
    "utf8",
  ),
);
const profilerSource = (
  await readFile(path.join(engineWebGPU, "WebGPUTimestampProfiler.ts"), "utf8")
).replaceAll("./WebGPUTimestampAccounting.js", accountingUrl);
const { WebGPUTimestampProfiler } = await import(
  await transpile(profilerSource)
);
globalThis.GPUBufferUsage ??= {
  QUERY_RESOLVE: 0x0200,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  MAP_READ: 0x0001,
};
globalThis.GPUMapMode ??= { READ: 0x0001, WRITE: 0x0002 };

// ---------------------------------------------------------------------------
// The fake page world
// ---------------------------------------------------------------------------

const ORIGIN_NS = 7_000_000_000n;
const START_ISO = "2026-06-21T12:00:00Z";
const BOUND_MS = 20;
/** On the scripted page clock: what a render and a submitted-work wait take. */
const RENDER_MS = 3;
const WORK_MS = 5;
/** On the virtual clock: an animation frame comes this long after it is asked for. */
const FRAME_MS = 16;
const FAST = {
  workDoneTimeoutMs: BOUND_MS,
  drainTimeoutMs: BOUND_MS,
  windowTimeoutMs: 20000,
};

/** The pass intervals frame `k` of a window writes: [name, beginNs, endNs]. */
const passesOf = (k) => {
  const m = k + 1;
  return [
    ["Globe tiles", 0, 100_000 * m],
    ["Clouds", 100_000 * m + 1_000, 150_000 * m + 1_000],
    ["Shadow", 200_000 * m, 210_000 * m],
    ["Shadow", 220_000 * m, 240_000 * m],
  ];
};

/** What a read frame `k` must report: each pass summed over its intervals. */
function expectedPasses(intervals) {
  const passes = [];
  for (const [name, beginNs, endNs] of intervals) {
    let pass = passes.find((entry) => entry.name === name);
    if (!pass) {
      pass = { name, ms: 0, intervals: 0 };
      passes.push(pass);
    }
    pass.ms += (endNs - beginNs) / 1e6;
    pass.intervals++;
  }
  return passes;
}

class FakeBuffer {
  constructor(descriptor, onMap) {
    this.size = descriptor.size;
    this.mapState = "unmapped";
    this.array = new BigUint64Array(descriptor.size / 8);
    this.pending = null;
    this.onMap = onMap;
  }
  mapAsync() {
    this.mapState = "pending";
    const promise = new Promise((resolve, reject) => {
      this.pending = {
        resolve: () => {
          this.pending = null;
          this.mapState = "mapped";
          resolve();
        },
        reject: (error) => {
          this.pending = null;
          this.mapState = "unmapped";
          reject(error);
        },
      };
    });
    this.onMap(this);
    return promise;
  }
  getMappedRange() {
    return this.array.buffer;
  }
  unmap() {
    this.mapState = "unmapped";
  }
  destroy() {}
}

/**
 * A staged WebGPU page: a viewer whose render loop may run, a clock holding a
 * real JulianDate, a context with the profiler switch and the engine's
 * profiler, and a scene whose render arms the profiler the way the context
 * does (`beginFrame`, the passes' timestamp writes, `endFrame`, submit,
 * `afterSubmit`).
 *
 * @param {object} [options]
 * @param {"webgpu"|"webgl"} [options.renderer]
 * @param {boolean} [options.timestampQuery] The device has the feature.
 * @param {boolean} [options.profilerOn] The switch before the window.
 * @param {boolean} [options.loopOn] The viewer's own render loop runs.
 * @param {boolean} [options.tickClockOnRender] Every render moves the clock by
 *   one second, as another animation-frame callback landing between frames
 *   would.
 * @param {(k: number) => object} [options.plan] Frame `k`'s plan: `readback`
 *   (`prompt`, `late-raf`, `late-next-render`, `never`, `fail`), `work`
 *   (`prompt`, `never`, `reject`), `profiledFrames` (default 1), `passes`,
 *   `throws`, `foreignArm` (something outside the render, a pick mini-frame,
 *   arms the profiler once during the frame's submitted-work wait).
 * @param {"prompt"|"never"} [options.raf]
 * @param {string[]} [options.hideProfilerMembers]
 * @param {string} [options.rendererType] What a WebGL context reports.
 *
 * The world owns the virtual clock (`world.time`): a render takes
 * `RENDER_MS` of it, submitted work is done `WORK_MS` after it is asked for,
 * and an animation frame comes `FRAME_MS` after it is requested.
 */
function makeWorld({
  renderer = "webgpu",
  timestampQuery = true,
  profilerOn = false,
  loopOn = false,
  tickClockOnRender = false,
  plan = () => ({}),
  raf = "prompt",
  hideProfilerMembers = [],
  rendererType = undefined,
} = {}) {
  const time = makeTime();
  const startTime = JulianDate.fromIso8601(START_ISO);
  const clock = {
    currentTime: JulianDate.clone(startTime),
    shouldAnimate: false,
  };
  let profilingOn = profilerOn;
  const config = {
    get timestampProfiling() {
      return profilingOn;
    },
    set timestampProfiling(value) {
      profilingOn = value;
    },
  };
  const world = {
    startTime,
    clock,
    config,
    renders: [],
    ownRenders: 0,
    promptMaps: [],
    lateRaf: [],
    lateNextRender: [],
    resets: 0,
    drains: [],
    time,
  };
  let mapMode = "prompt";
  let workMode = "prompt";
  let foreignArmPending = false;
  const onMap = (buffer) => {
    if (mapMode === "prompt") {
      world.promptMaps.push(buffer);
    } else if (mapMode === "late-raf") {
      world.lateRaf.push(buffer);
    } else if (mapMode === "late-next-render") {
      world.lateNextRender.push(buffer);
    } else if (mapMode === "fail") {
      time.setTimeout(() => buffer.pending?.reject(new Error("map failed")), 0);
    }
  };
  const device = {
    querySets: [],
    buffers: [],
    features: { has: (name) => timestampQuery && name === "timestamp-query" },
    createQuerySet(descriptor) {
      const querySet = { ...descriptor, destroy() {} };
      this.querySets.push(querySet);
      return querySet;
    },
    createBuffer(descriptor) {
      const buffer = new FakeBuffer(descriptor, onMap);
      this.buffers.push(buffer);
      return buffer;
    },
    queue: {
      onSubmittedWorkDone() {
        const mode = workMode;
        if (mode === "reject") {
          return Promise.reject(new Error("device lost"));
        }
        if (mode === "never") {
          return new Promise(() => {});
        }
        return new Promise((resolve) =>
          time.setTimeout(() => {
            // The viewer's own loop, while it runs, lands a frame here.
            if (world.viewer.useDefaultRenderLoop === true) {
              foreignFrame();
            }
            if (foreignArmPending) {
              foreignArmPending = false;
              armFrame([["Pick", 0, 5_000]], "prompt");
            }
            for (const buffer of world.promptMaps.splice(0)) {
              buffer.pending?.resolve();
            }
            resolve();
          }, WORK_MS),
        );
      },
    },
  };
  const profiler = timestampQuery
    ? new WebGPUTimestampProfiler(device, true)
    : null;
  for (const name of hideProfilerMembers) {
    profiler[name] = undefined;
  }
  if (profiler) {
    const reset = profiler.reset.bind(profiler);
    profiler.reset = () => {
      reset();
      world.resets++;
    };
    const drain = profiler.drainPendingReadbacks?.bind(profiler);
    if (drain) {
      profiler.drainPendingReadbacks = (ms) => {
        const pending = drain(ms);
        pending.then((value) => world.drains.push(value));
        return pending;
      };
    }
  }
  const encoder = { resolveQuerySet() {}, copyBufferToBuffer() {} };
  // One profiled frame with these intervals, as the context arms one.
  const armFrame = (intervals, readbackMode) => {
    profiler.beginFrame();
    for (const [name, beginNs, endNs] of intervals) {
      const writes = profiler.getPassTimestampWrites(name);
      if (writes) {
        const slot = device.querySets.indexOf(writes.querySet);
        const readback = device.buffers[slot * 2 + 1];
        readback.array[writes.beginningOfPassWriteIndex] =
          ORIGIN_NS + BigInt(beginNs);
        readback.array[writes.endOfPassWriteIndex] = ORIGIN_NS + BigInt(endNs);
      }
    }
    profiler.endFrame(encoder);
    mapMode = readbackMode;
    profiler.afterSubmit();
  };

  const renderFrame = (time, foreign) => {
    const k = foreign ? null : world.ownRenders++;
    if (!foreign) {
      world.time.now += RENDER_MS;
      for (const buffer of world.lateNextRender.splice(0)) {
        buffer.pending?.resolve();
      }
    }
    const frame = foreign ? {} : plan(k);
    world.renders.push({
      foreign,
      seconds: JulianDate.secondsDifference(time, startTime),
    });
    if (frame.throws) {
      throw new Error(`render failure at frame ${k}`);
    }
    const intervals = frame.passes ?? passesOf(foreign ? 0 : k);
    for (let f = 0; f < (frame.profiledFrames ?? 1); f++) {
      if (!config.timestampProfiling) {
        continue;
      }
      armFrame(intervals, foreign ? "prompt" : (frame.readback ?? "prompt"));
    }
    workMode = foreign ? "prompt" : (frame.work ?? "prompt");
    if (!foreign && frame.foreignArm) {
      foreignArmPending = true;
    }
    if (tickClockOnRender) {
      clock.currentTime = JulianDate.addSeconds(
        clock.currentTime,
        1,
        new JulianDate(),
      );
    }
  };
  const foreignFrame = () => renderFrame(clock.currentTime, true);

  const context =
    renderer === "webgpu"
      ? {
          _device: device,
          performanceManager: { config },
          get timestampProfiler() {
            return profiler;
          },
        }
      : rendererType === undefined
        ? { _gl: {} }
        : { _gl: {}, rendererType };
  const scene = {
    context,
    render: (time) => renderFrame(time, false),
  };
  let loop = loopOn;
  world.viewer = {
    scene,
    clock,
    get useDefaultRenderLoop() {
      return loop;
    },
    set useDefaultRenderLoop(value) {
      loop = value;
    },
  };
  world.profiler = profiler;
  world.requestAnimationFrame = (callback) => {
    if (raf === "never") {
      return 0;
    }
    time.setTimeout(() => {
      for (const buffer of world.lateRaf.splice(0)) {
        buffer.pending?.resolve();
      }
      if (world.viewer.useDefaultRenderLoop === true) {
        foreignFrame();
      }
      callback(time.now);
    }, FRAME_MS);
    return 1;
  };
  return world;
}

// ---------------------------------------------------------------------------
// The stand-in layer: every member the page function touches, recorded
// ---------------------------------------------------------------------------
//
// The page function reaches the page only through its globals: `viewer` (and
// every object it reaches from it: the scene, its context, the device and its
// queue, the performance manager's config, the profiler, the clock, its time
// and the time's class), `requestAnimationFrame`, `setTimeout`,
// `clearTimeout` and `performance.now`. Each is handed to it behind a proxy
// that records every get, set, `in` test, call and construction the page
// function's OWN code makes (the caller's frame is in lib/frame-timing-steps.mjs;
// the world's and the engine profiler's own accesses pass through unrecorded),
// keyed by kind and member, counted per key. A `control.fault` of
// `{key, nth, mode}` makes that one access throw (or, for a call, return a
// rejected promise when `mode` is "reject").

const PAGE_FILE = "frame-timing-steps.mjs";

/** Whether the access being trapped was made by the page function's code. */
function fromPage() {
  // [Error, fromPage, the trap or wrapper, the code that made the access]
  const lines = String(new Error().stack).split("\n");
  return (lines[3] ?? "").includes(PAGE_FILE);
}

/** A fresh recording; `fault` makes one recorded access fail. */
function makeControl(fault = null, collect = true) {
  return { events: [], counts: new Map(), fault, fired: false, collect };
}

/** Every member any window run of this file reached, and the test it was in. */
const REACHED = new Map();
/**
 * What the generated fault loop did, written as it happens and judged by the
 * file's last test: per scenario the clean run's recording and places, and
 * every fault run with the place it failed and the mode it failed in.
 */
const LOOP_RECORDS = { clean: {}, runs: [] };

const faultTextOf = (fault) =>
  `stand-in fault at ${fault.key} #${fault.nth} (${fault.mode})`;

function makeStandIns(world, control) {
  const touch = (key) => {
    const nth = (control.counts.get(key) ?? 0) + 1;
    control.counts.set(key, nth);
    const event = { key, nth, thenable: false };
    control.events.push(event);
    if (control.collect && !REACHED.has(key)) {
      REACHED.set(key, control.where ?? "");
    }
    const fault = control.fault;
    const failing = fault !== null && fault.key === key && fault.nth === nth;
    if (failing) {
      control.fired = true;
      control.firedAt = { key, nth };
    }
    return { event, failing };
  };
  // `control.failedAs` is set here, by the branch that fails the access:
  // "reject" where a rejected promise is returned, "throw" everywhere else.
  const failure = (failedAs = "throw") => {
    control.failedAs = failedAs;
    return new Error(faultTextOf(control.fault));
  };
  const wrappers = new Map();
  const wrapFunction = (fn, name, thisArg) => {
    const cacheKey = `${name}`;
    if (wrappers.has(cacheKey) && wrappers.get(cacheKey).fn === fn) {
      return wrappers.get(cacheKey).wrapper;
    }
    const wrapper = function (...args) {
      if (!fromPage()) {
        return fn.apply(thisArg, args);
      }
      const { event, failing } = touch(`call ${name}`);
      if (failing) {
        if (control.fault.mode === "reject") {
          return Promise.reject(failure("reject"));
        }
        throw failure();
      }
      const value = fn.apply(thisArg, args);
      event.thenable = !!value && typeof value.then === "function";
      return value;
    };
    wrappers.set(cacheKey, { fn, wrapper });
    return wrapper;
  };
  const proxies = new WeakMap();
  const standInClass = (cls, name) =>
    new Proxy(cls, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof key === "symbol" || !fromPage()) {
          return value;
        }
        if (typeof value === "function") {
          return wrapFunction(value, `${name}.${String(key)}`, target);
        }
        if (touch(`get ${name}.${String(key)}`).failing) {
          throw failure();
        }
        return value;
      },
      construct(target, args) {
        if (fromPage() && touch(`construct ${name}`).failing) {
          throw failure();
        }
        return Reflect.construct(target, args);
      },
    });
  const standIn = (target, path) => {
    if (proxies.has(target)) {
      return proxies.get(target);
    }
    const proxy = new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key);
        if (typeof key === "symbol" || !fromPage()) {
          return value;
        }
        const name = `${path}.${String(key)}`;
        if (typeof value === "function") {
          if (key === "constructor") {
            if (touch(`get ${name}`).failing) {
              throw failure();
            }
            return standInClass(value, name);
          }
          return wrapFunction(value, name, object);
        }
        if (touch(`get ${name}`).failing) {
          throw failure();
        }
        return value !== null &&
          typeof value === "object" &&
          !Array.isArray(value)
          ? standIn(value, name)
          : value;
      },
      set(object, key, value) {
        if (fromPage() && touch(`set ${path}.${String(key)}`).failing) {
          throw failure();
        }
        return Reflect.set(object, key, value);
      },
      has(object, key) {
        if (fromPage() && touch(`in ${path}.${String(key)}`).failing) {
          throw failure();
        }
        return Reflect.has(object, key);
      },
    });
    proxies.set(target, proxy);
    return proxy;
  };
  const now = function () {
    if (fromPage() && touch("call performance.now").failing) {
      throw failure();
    }
    return world.time.now;
  };
  const performanceStandIn = new Proxy(performance, {
    get(target, key) {
      if (key === "now") {
        return now;
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const viewer = standIn(world.viewer, "viewer");
  return {
    viewer: () => {
      if (fromPage() && touch("get viewer").failing) {
        throw failure();
      }
      return viewer;
    },
    requestAnimationFrame: wrapFunction(
      world.requestAnimationFrame,
      "requestAnimationFrame",
      undefined,
    ),
    setTimeout: wrapFunction(world.time.setTimeout, "setTimeout", world.time),
    clearTimeout: wrapFunction(
      world.time.clearTimeout,
      "clearTimeout",
      world.time,
    ),
    performance: performanceStandIn,
  };
}

/**
 * Run `body` with the world installed as the page's globals, behind the
 * stand-in layer above (`control` records and can fault it). `debug` is
 * `"absent"`, `"trap"` (an object that counts every property read: the window
 * must never reach it) or `"engine"` (a `gpuPassCost` that switches the
 * profiler as `Scene/CesiumDebug.js:500-545` does). `console.log` is a
 * recorder for the duration.
 */
async function inPage(
  world,
  body,
  { debug = "trap", control = makeControl() } = {},
) {
  const names = [
    "viewer",
    "CesiumDebug",
    "requestAnimationFrame",
    "setTimeout",
    "clearTimeout",
    "performance",
  ];
  const saved = new Map(
    names.map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  const savedLog = console.log;
  const logged = [];
  const recorder = (...args) => logged.push(args);
  const touches = [];
  const standIns = makeStandIns(world, control);
  Object.defineProperty(globalThis, "viewer", {
    get: standIns.viewer,
    configurable: true,
  });
  for (const name of ["requestAnimationFrame", "setTimeout", "clearTimeout"]) {
    Object.defineProperty(globalThis, name, {
      value: standIns[name],
      configurable: true,
      writable: true,
    });
  }
  Object.defineProperty(globalThis, "performance", {
    value: standIns.performance,
    configurable: true,
    writable: true,
  });
  if (debug === "absent") {
    delete globalThis.CesiumDebug;
  } else if (debug === "engine") {
    globalThis.CesiumDebug = {
      gpuPassCost(enabled) {
        if (!world.viewer.scene.context._device) {
          return undefined;
        }
        if (typeof enabled === "boolean") {
          world.config.timestampProfiling = enabled;
          if (!enabled) {
            console.log("[CesiumDebug] GPU pass profiling disabled");
            return undefined;
          }
        }
        if (!world.config.timestampProfiling) {
          return undefined;
        }
        if (!world.profiler) {
          world.config.timestampProfiling = false;
          return undefined;
        }
        if (enabled === true) {
          world.profiler.reset();
        }
        console.log("[CesiumDebug] GPU pass cost");
        return world.profiler.getResults();
      },
    };
  } else {
    globalThis.CesiumDebug = new Proxy(
      {},
      {
        get(_target, key) {
          touches.push(String(key));
          return undefined;
        },
      },
    );
  }
  console.log = recorder;
  CASE.active = true;
  CASE.violations = [];
  let outcome;
  try {
    // The body runs; whenever nothing else can happen the earliest virtual
    // timer fires, so a bound runs out exactly when no promise can win it.
    let done = false;
    Promise.resolve()
      .then(body)
      .then(
        (value) => {
          outcome = { value };
        },
        (error) => {
          outcome = { error };
        },
      )
      .finally(() => {
        done = true;
      });
    while (!done) {
      await settleMicrotasks();
      if (!done && !world.time.fireNext()) {
        outcome = {
          error: new Error(
            "the case is stuck: nothing is scheduled on the virtual clock and the page function has not returned",
          ),
        };
        break;
      }
    }
  } finally {
    CASE.active = false;
    const logAfter = console.log;
    console.log = savedLog;
    for (const [name, descriptorOf] of saved) {
      if (descriptorOf) {
        Object.defineProperty(globalThis, name, descriptorOf);
      } else {
        delete globalThis[name];
      }
    }
    world.page = { logAfter, recorder, logged, touches };
  }
  assert.deepEqual(
    CASE.violations,
    [],
    "a case of this spec called a real timer",
  );
  if (outcome.error !== undefined) {
    throw outcome.error;
  }
  return outcome.value;
}

const sample = (world, args = {}, options) =>
  inPage(
    world,
    () => timing.pageSampleGpuPassFrames({ frames: 3, ...FAST, ...args }),
    options,
  );

/** The result survives a JSON round trip unchanged and says what it means. */
function assertJsonSafeWithMeaning(result, where) {
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, where);
  assert.match(result.meaning, /not throughput/i, where);
  assert.match(result.meaning, /not start-up time/i, where);
  assert.match(result.meaning, /not an average/i, where);
}

/** Every read frame carries exactly its own intervals and pass sums. */
function assertOwnSamples(world, result, plan, where, offset = 0) {
  for (const row of result.frames.filter((r) => r.status === "read")) {
    const k = offset + row.index;
    const intervals = plan(k).passes ?? passesOf(k);
    assert.deepEqual(
      row.intervals,
      intervals.map(([name, beginNs, endNs]) => ({ name, beginNs, endNs })),
      `${where}: frame ${row.index} carries its own intervals`,
    );
    assert.deepEqual(
      row.passes,
      expectedPasses(intervals),
      `${where}: frame ${row.index} carries its own pass sums`,
    );
    const begins = intervals.map(([, beginNs]) => beginNs);
    const ends = intervals.map(([, , endNs]) => endNs);
    assert.equal(
      row.spanMs,
      (Math.max(...ends) - Math.min(...begins)) / 1e6,
      `${where}: frame ${row.index} spans its first begin to its last end`,
    );
    {
      // On the virtual clock a render takes RENDER_MS and the wait for its
      // submitted work WORK_MS more.
      assert.equal(row.cpuMs, RENDER_MS, `${where}: frame ${row.index} cpuMs`);
      assert.equal(
        row.workDoneMs,
        RENDER_MS + WORK_MS,
        `${where}: frame ${row.index} workDoneMs`,
      );
    }
  }
}

/**
 * What the result says on a way out: every frame not read says why, the
 * exception's text is in `result.error` (and in the reason of the frame it
 * stopped) or there is no `result.error`, `exit.aggregateReset` is true
 * exactly when a reset happened, and `exit.drain` is what the exit drain
 * returned.
 */
function assertWhatItSays(world, result, where, errorText) {
  for (const row of result.frames) {
    if (row.status !== "read") {
      assert.equal(
        typeof row.reason,
        "string",
        `${where}: frame ${row.index} says why`,
      );
      assert.ok(row.reason.length > 0, `${where}: frame ${row.index} says why`);
    }
  }
  if (errorText === null) {
    assert.equal(result.error, undefined, `${where}: no error`);
  } else {
    assert.ok(
      String(result.error).includes(errorText),
      `${where}: result.error carries the exception's text`,
    );
    const open = result.frames.at(-1);
    if (open && open.status !== "read") {
      assert.ok(
        open.reason.includes(errorText),
        `${where}: the frame it stopped names the cause`,
      );
    }
  }
  assert.equal(
    result.exit.aggregateReset,
    world.resets > 0,
    `${where}: exit.aggregateReset`,
  );
  assert.deepEqual(
    result.exit.drain,
    world.drains.length > 0 ? world.drains.at(-1) : null,
    `${where}: exit.drain`,
  );
}

/** The page function's result; a throw is a failed assertion, not an error. */
async function sampleReturning(world, args, options, where) {
  try {
    return await sample(world, args, options);
  } catch (error) {
    assert.fail(`${where}: the page function threw: ${error.message}`);
  }
}

let TEMP_ROOT = "";
before(() => {
  TEMP_ROOT = mkLaneTmp("gpu-pass-frame-window-");
});
after(() => {
  removeLaneTmp(TEMP_ROOT);
});

// ---------------------------------------------------------------------------
// 1. Per-frame attribution
// ---------------------------------------------------------------------------

const only = (index, frame) => (k) => (k === index ? frame : {});

// Each row: the frames, the plan, the expected statuses, and the reason of each
// frame not read. Frame passes are distinct per frame (`passesOf`), so a sample
// credited to the wrong frame shows.
const ATTRIBUTION_CASES = [
  {
    name: "every readback prompt: N records in order, all read",
    frames: 4,
    plan: () => ({}),
    statuses: ["read", "read", "read", "read"],
  },
  {
    name: "a render that arms nothing while something outside it arms the profiler during the wait is not read with the foreign samples",
    frames: 3,
    plan: only(1, { profiledFrames: 0, foreignArm: true }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /the render armed no profiled frame/ },
  },
  {
    name: "a render that makes two profiled frames is not read",
    frames: 3,
    plan: only(1, { profiledFrames: 2 }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /made 2 profiled frames/ },
  },
  {
    name: "a render that arms one frame while something outside it arms another during the wait is not read",
    frames: 3,
    plan: only(1, { foreignArm: true }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /armed outside the render \(2 attempted by the read/ },
  },
  {
    name: "a readback resolving at the next animation frame (before the next reset) is not this frame's, and the next frame reads its own",
    frames: 3,
    plan: only(1, { readback: "late-raf" }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /readback drain ran out/ },
  },
  {
    name: "a readback resolving after the next frame started is never credited to it",
    frames: 3,
    plan: only(1, { readback: "late-next-render" }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /readback drain ran out/ },
  },
  {
    name: "a readback that never resolves leaves its frame not read and the later frames read",
    frames: 4,
    plan: only(1, { readback: "never" }),
    statuses: ["read", "not-read", "read", "read"],
    reasons: { 1: /readback drain ran out/ },
  },
  {
    name: "a rejected readback is a frame not read",
    frames: 3,
    plan: only(1, { readback: "fail" }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /readback failed/ },
  },
  {
    name: "a render that makes no profiled frame is not read",
    frames: 3,
    plan: only(1, { profiledFrames: 0 }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /no profiled frame/ },
  },
  {
    name: "an armed frame with no timed pass is not read",
    frames: 3,
    plan: only(1, { passes: [] }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /no timed pass ran/ },
  },
  {
    name: "three readbacks that never resolve hold the ring; the fourth frame has no slot",
    frames: 4,
    plan: (k) => (k < 3 ? { readback: "never" } : {}),
    statuses: ["not-read", "not-read", "not-read", "not-read"],
    reasons: { 0: /drain ran out/, 3: /no free slot/ },
  },
  {
    name: "a rejected submitted-work wait is a frame not read",
    frames: 3,
    plan: only(1, { work: "reject" }),
    statuses: ["read", "not-read", "read"],
    reasons: { 1: /submitted-work wait failed: device lost/ },
  },
  {
    name: "an inverted interval is read and counted, not dropped",
    frames: 2,
    plan: only(1, {
      passes: [
        ["Globe tiles", 0, 50_000],
        ["Clouds", 90_000, 60_000],
      ],
    }),
    statuses: ["read", "read"],
    inverted: { 0: 0, 1: 1 },
  },
];

test("attribution: every case gives one record per frame, in order, each read frame with its own samples", async () => {
  for (const c of ATTRIBUTION_CASES) {
    const world = makeWorld({ plan: c.plan });
    const result = await sample(world, { frames: c.frames });
    const where = c.name;
    assert.equal(result.available, true, where);
    assert.deepEqual(
      result.frames.map((row) => row.index),
      [...Array(c.frames).keys()],
      `${where}: one record per frame, in order`,
    );
    assert.deepEqual(
      result.frames.map((row) => row.status),
      c.statuses,
      `${where}: statuses`,
    );
    assert.equal(
      result.framesRead,
      c.statuses.filter((s) => s === "read").length,
      `${where}: framesRead`,
    );
    for (const row of result.frames) {
      if (row.status === "read") {
        assert.equal(row.reason, null, `${where}: a read frame has no reason`);
        assert.equal(row.ledger.attempted, 1, where);
        assert.equal(row.ledger.sampled, 1, where);
      } else {
        assert.equal(
          typeof row.reason,
          "string",
          `${where}: frame ${row.index} says why`,
        );
        assert.ok(row.reason.length > 0, where);
        assert.deepEqual(
          row.passes,
          [],
          `${where}: no samples on a frame not read`,
        );
      }
    }
    for (const [index, pattern] of Object.entries(c.reasons ?? {})) {
      assert.match(
        result.frames[index].reason,
        pattern,
        `${where}: frame ${index}`,
      );
    }
    for (const [index, count] of Object.entries(c.inverted ?? {})) {
      assert.equal(result.frames[index].invertedIntervals, count, where);
    }
    assertOwnSamples(world, result, c.plan, where);
    assertJsonSafeWithMeaning(result, where);
    assert.equal(world.renders.filter((r) => r.foreign).length, 0, where);
  }
});

test("attribution: a stepped window renders frame i at the entry time plus i steps", async () => {
  const world = makeWorld();
  const result = await sample(world, { frames: 4, clockStepSeconds: 0.5 });
  assert.deepEqual(
    world.renders.map((r) => r.seconds),
    [0, 0.5, 1, 1.5],
  );
  assert.equal(result.clockStepSeconds, 0.5);
  const frozen = makeWorld();
  await sample(frozen, { frames: 3 });
  assert.deepEqual(
    frozen.renders.map((r) => r.seconds),
    [0, 0, 0],
  );
});

// ---------------------------------------------------------------------------
// 2. Every bound
// ---------------------------------------------------------------------------

const BOUND_CASES = [
  // First: the drain bounds the profiler reports itself (`timedOut`), with an
  // assertion of their own.
  {
    name: "the readback drains (own, next pre-drain) and the exit drain",
    world: { plan: only(1, { readback: "never" }) },
    ranOut: [
      { bound: "readback-drain", frame: 1, limitMs: BOUND_MS },
      { bound: "pre-drain", frame: 2, limitMs: BOUND_MS },
      { bound: "readback-drain", frame: 2, limitMs: BOUND_MS },
      { bound: "exit-drain", frame: null, limitMs: BOUND_MS },
    ],
    outcome: "done",
    statuses: ["read", "not-read", "read"],
    pendingAtExit: 1,
  },
  {
    name: "the submitted-work wait",
    world: { plan: only(1, { work: "never" }) },
    // The frame's readback waits on that work too: the next pre-drain runs out.
    ranOut: [
      { bound: "work-done", frame: 1, limitMs: BOUND_MS },
      { bound: "pre-drain", frame: 2, limitMs: BOUND_MS },
    ],
    outcome: "done",
    statuses: ["read", "not-read", "read"],
  },
  {
    name: "the animation frame between two frames",
    world: { raf: "never" },
    ranOut: [
      { bound: "animation-frame", frame: 0, limitMs: BOUND_MS },
      { bound: "animation-frame", frame: 1, limitMs: BOUND_MS },
    ],
    outcome: "done",
    statuses: ["read", "read", "read"],
  },
  {
    name: "the whole window",
    world: { plan: () => ({ work: "never" }) },
    args: { workDoneTimeoutMs: 5000, windowTimeoutMs: 60 },
    // The frame's readback never resolves either: the exit drain runs out
    // on its own bound, and the readback left in flight is counted.
    ranOut: [
      { bound: "window", frame: 0, limitMs: 60 },
      { bound: "exit-drain", frame: null, limitMs: BOUND_MS },
    ],
    outcome: "window-ran-out",
    statuses: ["not-read"],
    pendingAtExit: 1,
  },
];

test("bounds: each bound that runs out is listed in the result, and the window goes on or stops as the bound says", async () => {
  for (const c of BOUND_CASES) {
    const world = makeWorld(c.world);
    const result = await sample(world, c.args ?? {});
    const where = c.name;
    assert.equal(result.outcome, c.outcome, where);
    assert.deepEqual(result.bounds.ranOut, c.ranOut, `${where}: ranOut`);
    assert.deepEqual(
      result.frames.map((row) => row.status),
      c.statuses,
      `${where}: statuses`,
    );
    if (c.pendingAtExit !== undefined) {
      assert.equal(result.exit.pendingReadbacks, c.pendingAtExit, where);
      assert.equal(result.exit.drain.timedOut, true, where);
    } else {
      assert.equal(result.exit.pendingReadbacks, 0, where);
    }
    assertJsonSafeWithMeaning(result, where);
  }
});

// ---------------------------------------------------------------------------
// 3. The page as found on every way out
// ---------------------------------------------------------------------------

const WAYS_OUT = [
  {
    way: "success",
    world: {},
    expect: { available: true, outcome: "done", framesRead: 3 },
  },
  {
    way: "an exception at the first frame",
    world: { plan: only(0, { throws: true }) },
    expect: {
      available: true,
      outcome: "render-error",
      framesRead: 0,
      error: "render failure at frame 0",
    },
  },
  {
    way: "an exception at a later frame",
    world: { plan: only(2, { throws: true }) },
    expect: {
      available: true,
      outcome: "render-error",
      framesRead: 2,
      error: "render failure at frame 2",
    },
  },
  {
    way: "a bound runs out",
    world: { plan: only(1, { work: "never" }) },
    expect: { available: true, outcome: "done", framesRead: 2 },
  },
  {
    way: "no timestamp-query",
    world: { timestampQuery: false },
    expect: { available: false, reason: /no timestamp-query/ },
  },
  {
    way: "WebGL",
    world: { renderer: "webgl" },
    expect: { available: false, reason: /renders with webgl, not WebGPU/ },
  },
  {
    way: "no CesiumDebug (the window does not need it)",
    world: {},
    debug: "absent",
    expect: { available: true, outcome: "done", framesRead: 3 },
  },
];

test("restore: on every way out, with the profiler on or off before and the render loop running or not, the page is as found", async () => {
  for (const out of WAYS_OUT) {
    for (const profilerOn of [false, true]) {
      for (const loopOn of [false, true]) {
        const where = `${out.way}, profiler ${profilerOn ? "on" : "off"} before, loop ${loopOn ? "on" : "off"}`;
        const world = makeWorld({
          ...out.world,
          profilerOn,
          loopOn,
          tickClockOnRender: true,
        });
        const entry = JulianDate.clone(world.clock.currentTime);
        const result = await sampleReturning(
          world,
          { clockStepSeconds: 2 },
          { debug: out.debug ?? "trap" },
          where,
        );
        assert.equal(result.available, out.expect.available, where);
        if (out.expect.available) {
          assert.equal(result.outcome, out.expect.outcome, where);
          assert.equal(result.framesRead, out.expect.framesRead, where);
          assertWhatItSays(world, result, where, out.expect.error ?? null);
          assert.equal(result.exit.profilerWasOn, profilerOn, where);
          assert.equal(result.exit.profilerOnAfter, profilerOn, where);
          assert.equal(result.exit.renderLoopWasOn, loopOn, where);
          assert.equal(result.exit.renderLoopOnAfter, loopOn, where);
          assert.equal(result.exit.clockRestored, true, where);
          assert.equal(typeof result.exit.pendingReadbacks, "number", where);
          assert.deepEqual(result.exit.errors, [], where);
          assert.equal(
            world.renders.filter((r) => r.foreign).length,
            0,
            `${where}: no frame of the viewer's own loop inside the window`,
          );
        } else {
          assert.match(result.reason, out.expect.reason, where);
        }
        assert.equal(
          world.config.timestampProfiling,
          profilerOn,
          `${where}: the profiler switch`,
        );
        assert.equal(
          world.viewer.useDefaultRenderLoop,
          loopOn,
          `${where}: the render loop`,
        );
        assert.ok(
          JulianDate.equals(world.clock.currentTime, entry),
          `${where}: the clock is back at its entry time`,
        );
        assert.equal(
          world.page.logAfter,
          world.page.recorder,
          `${where}: console.log`,
        );
        assert.deepEqual(world.page.logged, [], `${where}: nothing printed`);
        assert.deepEqual(
          world.page.touches,
          [],
          `${where}: CesiumDebug never reached`,
        );
        assertJsonSafeWithMeaning(result, where);
      }
    }
  }
});

// The fault places are not written by hand. A clean run of each scenario
// records every access the page function makes on a stand-in (above); then
// each recorded access is failed alone, as a throw and, for a call whose clean
// result was a promise, as a rejection, and one loop asserts what every way out
// must hold. The scenarios are the four prior states {profiler on, off} x
// {render loop on, off} of a stepped two-frame window with a clock that moves
// on every render, and windows that end early (a WebGL page, no
// timestamp-query, a profiler without the drain, a render that throws, a
// window bound that runs out), so that every member the page function reaches
// on any path is among the places.

const EXIT_STEPS = [
  "exit drain",
  "pending read",
  "profiler switch",
  "render loop",
  "clock",
  "elapsed time",
];

const FAULT_STATES = [false, true].flatMap((profilerOn) =>
  [false, true].map((loopOn) => ({
    name: `profiler ${profilerOn ? "on" : "off"}, loop ${loopOn ? "on" : "off"}`,
    world: { profilerOn, loopOn, tickClockOnRender: true },
    args: { frames: 2, clockStepSeconds: 2 },
  })),
);
const EARLY_ENDS = [
  { name: "a WebGL page", world: { renderer: "webgl", rendererType: "webgl" } },
  {
    name: "a WebGL page that reports no renderer type",
    world: { renderer: "webgl" },
  },
  { name: "no timestamp-query", world: { timestampQuery: false } },
  {
    name: "a profiler without the drain",
    world: { hideProfilerMembers: ["drainPendingReadbacks"] },
  },
  {
    name: "a render that throws",
    world: { plan: only(1, { throws: true }), tickClockOnRender: true },
    args: { frames: 2, clockStepSeconds: 2 },
  },
  {
    name: "a window bound that runs out",
    world: { plan: () => ({ work: "never" }) },
    args: { frames: 2, workDoneTimeoutMs: 5000, windowTimeoutMs: 60 },
  },
];

async function runScenario(scenario, fault) {
  const world = makeWorld(scenario.world);
  const entry = JulianDate.clone(world.clock.currentTime);
  const control = makeControl(fault);
  const result = await inPage(
    world,
    () =>
      timing.pageSampleGpuPassFrames({
        frames: 2,
        ...FAST,
        ...scenario.args,
      }),
    { control },
  );
  return { world, entry, control, result };
}

/** What one failed access must leave: asserted the same way for every place. */
function assertFailedAccess(tag, scenario, clean, run) {
  const { world, entry, control, result } = run;
  const priorOn = scenario.world.profilerOn === true;
  const priorLoop = scenario.world.loopOn === true;
  const failure = faultTextOf(control.fault);
  assert.ok(control.fired, `${tag}: the failed access is reached`);
  assert.ok(
    JSON.stringify(result).includes(failure),
    `${tag}: the result names the failure`,
  );
  let step = null;
  if (result.available === false) {
    assert.ok(
      result.reason.includes(failure),
      `${tag}: unavailable, with the failure as the reason`,
    );
  } else {
    const errors = result.exit.errors;
    assert.ok(
      errors.length <= 1 && errors.every((line) => line.includes(failure)),
      `${tag}: exit.errors names the failure or nothing: ${JSON.stringify(errors)}`,
    );
    if (errors.length === 1) {
      step = errors[0].slice(0, errors[0].indexOf(":"));
      assert.ok(EXIT_STEPS.includes(step), `${tag}: exit.errors names a step`);
    }
    if (String(result.error ?? "").includes(failure)) {
      assert.ok(
        ["error", "render-error"].includes(result.outcome),
        `${tag}: outcome`,
      );
    } else {
      assert.equal(result.outcome, clean.result.outcome, `${tag}: outcome`);
    }
    // A frame not read names the failure, or the clean run did not read it
    // either, or it comes after a frame that named the failure (the failure
    // changed how far the window got).
    let named = false;
    for (const row of result.frames) {
      if (row.status !== "read" && !row.reason.includes(failure) && !named) {
        const before = clean.result.frames[row.index];
        assert.ok(
          before !== undefined && before.status !== "read",
          `${tag}: frame ${row.index} is not read and does not name the failure: ${row.reason}`,
        );
      }
      named = named || String(row.reason).includes(failure);
    }
    // Every exit step other than the failed one still ran.
    if (step !== "profiler switch") {
      assert.equal(
        result.exit.profilerOnAfter,
        priorOn,
        `${tag}: the profiler switch step`,
      );
    }
    if (step !== "render loop") {
      assert.equal(
        result.exit.renderLoopOnAfter,
        priorLoop,
        `${tag}: the render loop step`,
      );
    }
    if (step !== "clock") {
      assert.equal(
        result.exit.clockRestored,
        clean.result.exit.clockRestored,
        `${tag}: the clock step`,
      );
    }
    if (step === "pending read") {
      assert.equal(result.exit.pendingReadbacks, null, `${tag}: pending`);
    } else {
      assert.equal(
        typeof result.exit.pendingReadbacks,
        "number",
        `${tag}: pending readbacks are reported`,
      );
    }
    if (step === "exit drain") {
      assert.equal(result.exit.drain, null, `${tag}: exit.drain`);
    } else {
      assert.deepEqual(
        result.exit.drain,
        world.drains.length > 0 ? world.drains.at(-1) : null,
        `${tag}: exit.drain is what the exit drain returned`,
      );
    }
  }
  // The page as found, but for the one step named as failed.
  if (step !== "profiler switch") {
    assert.equal(
      world.config.timestampProfiling,
      priorOn,
      `${tag}: the page's profiler switch`,
    );
  }
  if (step !== "render loop") {
    assert.equal(
      world.viewer.useDefaultRenderLoop,
      priorLoop,
      `${tag}: the page's render loop`,
    );
  }
  if (step !== "clock") {
    assert.ok(
      JulianDate.equals(world.clock.currentTime, entry),
      `${tag}: the page's clock`,
    );
  }
  assert.deepEqual(world.page.touches, [], `${tag}: CesiumDebug`);
  assert.deepEqual(world.page.logged, [], `${tag}: nothing printed`);
  assertJsonSafeWithMeaning(result, tag);
}

// THE ACCOUNT. What the page function touches, written out here and not
// computed from the recorder: every member of a stand-in it reaches, and, per
// scenario, how many accesses a clean run makes and how many fault places
// (one per access, two where the clean call returned a promise) follow from
// them. The recording of every clean run is checked against it in both
// directions, and the loop must fail exactly that many places. A change of the
// page function that touches a new member, drops one or changes how often it
// calls one costs an update of this account in the same change; that cost is
// wanted, because it is what lets a recorder that loses accesses (a caller
// filter, a stack format, a page access moved into a helper of another file)
// or a loop that skips them fail, instead of shrinking the table unseen.
const ACCOUNT_MEMBERS = Object.freeze([
  "call clearTimeout",
  "call performance.now",
  "call requestAnimationFrame",
  "call setTimeout",
  "call viewer.clock.currentTime.constructor.addSeconds",
  "call viewer.clock.currentTime.constructor.clone",
  "call viewer.clock.currentTime.constructor.equals",
  "call viewer.scene.context._device.queue.onSubmittedWorkDone",
  "call viewer.scene.context.timestampProfiler.drainPendingReadbacks",
  "call viewer.scene.context.timestampProfiler.getResults",
  "call viewer.scene.context.timestampProfiler.reset",
  "call viewer.scene.render",
  "construct viewer.clock.currentTime.constructor",
  "get viewer",
  "get viewer.clock",
  "get viewer.clock.currentTime",
  "get viewer.clock.currentTime.constructor",
  "get viewer.scene",
  "get viewer.scene.context",
  "get viewer.scene.context._device",
  "get viewer.scene.context._device.queue",
  "get viewer.scene.context._gl",
  "get viewer.scene.context.performanceManager",
  "get viewer.scene.context.performanceManager.config",
  "get viewer.scene.context.performanceManager.config.timestampProfiling",
  "get viewer.scene.context.rendererType",
  "get viewer.scene.context.timestampProfiler",
  "get viewer.scene.context.timestampProfiler.drainPendingReadbacks",
  "get viewer.scene.context.timestampProfiler.enabled",
  "get viewer.scene.context.timestampProfiler.latestFrameSamples",
  "get viewer.useDefaultRenderLoop",
  "in viewer.scene.context.timestampProfiler.latestFrameSamples",
  "set viewer.clock.currentTime",
  "set viewer.scene.context.performanceManager.config.timestampProfiling",
  "set viewer.useDefaultRenderLoop",
]);
const ACCOUNT_PLACES = Object.freeze({
  "profiler off, loop off": { accesses: 89, places: 96 },
  "profiler off, loop on": { accesses: 91, places: 98 },
  "profiler on, loop off": { accesses: 87, places: 94 },
  "profiler on, loop on": { accesses: 89, places: 96 },
  "a WebGL page": { accesses: 8, places: 8 },
  "a WebGL page that reports no renderer type": { accesses: 7, places: 7 },
  "no timestamp-query": { accesses: 9, places: 9 },
  "a profiler without the drain": { accesses: 12, places: 12 },
  "a render that throws": { accesses: 74, places: 79 },
  "a window bound that runs out": { accesses: 52, places: 55 },
});

/** A clean run's recording against the account: throws naming what differs. */
function checkRecording(name, events, places) {
  const account = ACCOUNT_PLACES[name];
  if (account === undefined) {
    assert.fail(`${name}: the account has no row for this scenario`);
  }
  if (events.length !== account.accesses || places.length !== account.places) {
    assert.fail(
      `${name}: the recording differs from the account: ${events.length} accesses and ${places.length} places recorded, ${account.accesses} and ${account.places} written`,
    );
  }
}

/** The members every clean run recorded against the account, both ways. */
function checkMembers(recorded) {
  const written = new Set(ACCOUNT_MEMBERS);
  const extra = [...recorded].filter((key) => !written.has(key)).sort();
  const missing = ACCOUNT_MEMBERS.filter((key) => !recorded.has(key));
  if (extra.length > 0 || missing.length > 0) {
    assert.fail(
      `the recorded members differ from the account: recorded and not written [${extra.join(", ")}]; written and not recorded [${missing.join(", ")}]`,
    );
  }
}

/** The fault runs a scenario performed: each place exactly once, by count. */
function checkFaultRuns(name, places, performed) {
  const keys = performed.map(
    ([event, mode]) => `${event.key} #${event.nth} ${mode}`,
  );
  const wanted = places.map(
    ([event, mode]) => `${event.key} #${event.nth} ${mode}`,
  );
  const once = new Set(keys);
  const skipped = wanted.filter((key) => !once.has(key));
  if (
    keys.length !== wanted.length ||
    once.size !== keys.length ||
    skipped.length > 0
  ) {
    assert.fail(
      `${name}: ${keys.length} fault runs for ${wanted.length} places (${once.size} distinct); not failed: [${skipped.slice(0, 5).join(", ")}]`,
    );
  }
}

/**
 * What one fault run says it did, read from its own recording: the place it
 * was given and the access its fault fired on, as `[event, mode]`, or null
 * when the fault did not fire or fired elsewhere. Taken only after
 * `assertFailedAccess` returned for that run.
 */
function evidenceOf(run) {
  const control = run?.control;
  const fault = control?.fault;
  if (
    !fault ||
    control.fired !== true ||
    control.firedAt?.key !== fault.key ||
    control.firedAt?.nth !== fault.nth ||
    (control.failedAs !== "throw" && control.failedAs !== "reject")
  ) {
    return null;
  }
  return [
    { key: control.firedAt.key, nth: control.firedAt.nth },
    control.failedAs,
  ];
}

/** The scenarios whose fault runs were checked, against the account's rows. */
function checkScenarios(checked) {
  const rows = Object.keys(ACCOUNT_PLACES);
  const missing = rows.filter((name) => !checked.includes(name));
  const extra = checked.filter((name) => !rows.includes(name));
  if (
    missing.length > 0 ||
    extra.length > 0 ||
    new Set(checked).size !== checked.length
  ) {
    assert.fail(
      `the scenarios run differ from the account: not run [${missing.join(", ")}]; run without a row [${extra.join(", ")}]; ${checked.length} checked for ${new Set(checked).size} scenarios`,
    );
  }
}

test("restore: every access the window makes on a stand-in, failed alone in every prior state and early end, returns, says what failed, and every other exit step still runs", async (t) => {
  const recorded = new Set();
  const checked = [];
  for (const scenario of [...FAULT_STATES, ...EARLY_ENDS]) {
    const clean = await runScenario(scenario, null);
    for (const event of clean.control.events) {
      recorded.add(event.key);
    }
    const places = clean.control.events.flatMap((event) =>
      event.thenable
        ? [
            [event, "throw"],
            [event, "reject"],
          ]
        : [[event, "throw"]],
    );
    t.diagnostic(
      `${scenario.name}: ${clean.control.events.length} accesses, ${places.length} fault places, ${new Set(clean.control.events.map((e) => e.key)).size} members`,
    );
    LOOP_RECORDS.clean[scenario.name] = {
      events: clean.control.events,
      places,
    };
    // `performed` lists the loop's turns; what counts is the record of each
    // run's own evidence, written after its assertions held.
    const performed = [];
    const ran = [];
    for (const [event, mode] of places) {
      performed.push([event, mode]);
      const fault = { key: event.key, nth: event.nth, mode };
      const tag = `${scenario.name}: ${event.key} #${event.nth} ${mode}`;
      let run;
      try {
        run = await runScenario(scenario, fault);
      } catch (error) {
        assert.fail(
          `${tag}: the page function returns, but threw: ${error.message}`,
        );
      }
      assertFailedAccess(tag, scenario, clean, run);
      const evidence = evidenceOf(run);
      if (evidence !== null) {
        ran.push(evidence);
        LOOP_RECORDS.runs.push({
          scenario: scenario.name,
          key: evidence[0].key,
          nth: evidence[0].nth,
          mode: evidence[1],
        });
      }
    }
    t.diagnostic(
      `${scenario.name}: ${performed.length} turns, ${ran.length} fault runs`,
    );
    checked.push(scenario.name);
  }
  t.diagnostic(`scenarios run: ${checked.join(", ")}`);
  t.diagnostic(`members recorded: ${[...recorded].sort().join(", ")}`);
});

/**
 * The records of the fault loop against the account: the scenarios recorded
 * equal its rows both ways; each scenario's clean recording equals its row;
 * every place of each scenario was failed exactly once in each of its modes,
 * the mode being the one the stand-in failed it in; the members recorded
 * equal the account's both ways. Throws naming what differs.
 */
function judgeRecords(records) {
  checkScenarios(Object.keys(records.clean));
  for (const [name, clean] of Object.entries(records.clean)) {
    checkRecording(name, clean.events, clean.places);
    const runs = records.runs
      .filter((run) => run.scenario === name)
      .map((run) => [{ key: run.key, nth: run.nth }, run.mode]);
    checkFaultRuns(name, clean.places, runs);
  }
  checkMembers(
    new Set(
      Object.values(records.clean).flatMap((clean) =>
        clean.events.map((event) => event.key),
      ),
    ),
  );
}

test("restore: the account's checks refuse a recording or a loop that lost a place, a member or a mode", () => {
  const event = (key, nth) => ({ key, nth, thenable: false });
  const name = "profiler off, loop off";
  const { accesses, places } = ACCOUNT_PLACES[name];
  const fill = (count) =>
    Array.from({ length: count }, (_, i) => [
      event("call setTimeout", i + 1),
      "throw",
    ]);
  // A recording one access short, or one place short, is refused.
  assert.throws(
    () => checkRecording(name, fill(accesses - 1), fill(places)),
    /the recording differs from the account: 88 accesses/,
  );
  assert.throws(
    () => checkRecording(name, fill(accesses), fill(places - 1)),
    /the recording differs from the account: 89 accesses and 95 places/,
  );
  assert.throws(
    () => checkRecording("an unknown scenario", [], []),
    /the account has no row/,
  );
  assert.doesNotThrow(() => checkRecording(name, fill(accesses), fill(places)));
  // A member missing from the recording, or one recorded and not written.
  const all = new Set(ACCOUNT_MEMBERS);
  const short = new Set(ACCOUNT_MEMBERS.slice(1));
  assert.throws(
    () => checkMembers(short),
    /written and not recorded \[call clearTimeout\]/,
  );
  assert.throws(
    () => checkMembers(new Set([...all, "get viewer.extra"])),
    /recorded and not written \[get viewer.extra\]/,
  );
  assert.doesNotThrow(() => checkMembers(all));
  // A skipped occurrence, a skipped mode, or a place failed twice.
  const wanted = [
    [event("call setTimeout", 1), "throw"],
    [event("call setTimeout", 2), "throw"],
    [
      event("call viewer.scene.context._device.queue.onSubmittedWorkDone", 1),
      "throw",
    ],
    [
      event("call viewer.scene.context._device.queue.onSubmittedWorkDone", 1),
      "reject",
    ],
  ];
  assert.throws(
    () => checkFaultRuns(name, wanted, wanted.slice(1)),
    /3 fault runs for 4 places/,
  );
  assert.throws(
    () => checkFaultRuns(name, wanted, wanted.slice(0, 3)),
    /not failed: \[call viewer.scene.context._device.queue.onSubmittedWorkDone #1 reject\]/,
  );
  assert.throws(
    () =>
      checkFaultRuns(name, wanted, [
        wanted[0],
        wanted[0],
        wanted[2],
        wanted[3],
      ]),
    /4 fault runs for 4 places \(3 distinct\)/,
  );
  assert.doesNotThrow(() => checkFaultRuns(name, wanted, wanted));
  // A run whose fault did not fire, or fired on another access, is no evidence;
  // a place recorded and not run is then named by the count.
  const given = { key: "call setTimeout", nth: 2, mode: "throw" };
  const runOf = (fired, firedAt, failedAs = "throw", fault = given) => ({
    control: { fault, fired, firedAt, failedAs },
  });
  assert.deepEqual(
    evidenceOf(runOf(true, { key: "call setTimeout", nth: 2 })),
    [{ key: "call setTimeout", nth: 2 }, "throw"],
  );
  assert.equal(
    evidenceOf(runOf(false, undefined)),
    null,
    "a fault that did not fire",
  );
  assert.equal(
    evidenceOf(runOf(true, { key: "call setTimeout", nth: 1 })),
    null,
    "a fault that fired on another access",
  );
  assert.throws(
    () => checkFaultRuns(name, wanted, [wanted[0], wanted[2], wanted[3]]),
    /not failed: \[call setTimeout #2 throw\]/,
  );
  // A row of the account whose scenario did not run, one run without a row, or
  // one checked twice, is refused by name.
  const rows = Object.keys(ACCOUNT_PLACES);
  assert.throws(
    () =>
      checkScenarios(
        rows.filter((one) => one !== "a window bound that runs out"),
      ),
    /not run \[a window bound that runs out\]/,
  );
  assert.throws(
    () => checkScenarios([...rows, "an extra scenario"]),
    /run without a row \[an extra scenario\]/,
  );
  assert.throws(
    () => checkScenarios([...rows, rows[0]]),
    /11 checked for 10 scenarios/,
  );
  assert.doesNotThrow(() => checkScenarios(rows));
  // The mode is the one the access failed in: a place asked to reject and
  // failed by a throw is a throw run, and the reject place is then not failed.
  const askedToReject = { key: "call setTimeout", nth: 2, mode: "reject" };
  const at = { key: "call setTimeout", nth: 2 };
  assert.deepEqual(
    evidenceOf(runOf(true, at, "throw", askedToReject)),
    [{ key: "call setTimeout", nth: 2 }, "throw"],
    "a requested mode that did not happen",
  );
  assert.equal(
    evidenceOf(runOf(true, at, null)),
    null,
    "a run that does not say how it failed",
  );
  // The judge, over records doctored one way at a time.
  const goodRecords = () => {
    const records = { clean: {}, runs: [] };
    for (const [scenario, row] of Object.entries(ACCOUNT_PLACES)) {
      const events = [];
      const places = [];
      for (let i = 0; i < row.accesses; i++) {
        const thenable = i < row.places - row.accesses;
        const one = {
          key: ACCOUNT_MEMBERS[i % ACCOUNT_MEMBERS.length],
          nth: i + 1,
          thenable,
        };
        events.push(one);
        places.push([one, "throw"]);
        if (thenable) {
          places.push([one, "reject"]);
        }
      }
      records.clean[scenario] = { events, places };
      for (const [one, mode] of places) {
        records.runs.push({ scenario, key: one.key, nth: one.nth, mode });
      }
    }
    // The 89 accesses of the first row reach all 35 members.
    return records;
  };
  assert.doesNotThrow(() => judgeRecords(goodRecords()));
  assert.throws(
    () => judgeRecords({ clean: {}, runs: [] }),
    /the scenarios run differ from the account: not run \[profiler off, loop off/,
    "a loop that recorded nothing",
  );
  const shortRun = goodRecords();
  shortRun.runs.pop();
  assert.throws(
    () => judgeRecords(shortRun),
    /not failed: \[/,
    "a run missing",
  );
  const threw = goodRecords();
  const reject = threw.runs.find((run) => run.mode === "reject");
  reject.mode = "throw";
  assert.throws(
    () => judgeRecords(threw),
    /not failed: \[.* reject\]/,
    "a reject place failed by a throw",
  );
  const dropped = goodRecords();
  delete dropped.clean["a window bound that runs out"];
  assert.throws(
    () => judgeRecords(dropped),
    /not run \[a window bound that runs out\]/,
    "a scenario that did not run",
  );
});

test("restore: a page that is not WebGPU is unavailable with a reason that names its renderer", async () => {
  for (const [rendererType, named] of [
    [undefined, "webgl"],
    ["webgl", "webgl"],
    ["webgl2", "webgl2"],
  ]) {
    const result = await sampleReturning(
      makeWorld({ renderer: "webgl", rendererType }),
      {},
      {},
      String(rendererType),
    );
    assert.equal(result.available, false);
    assert.equal(
      result.reason,
      `the page renders with ${named}, not WebGPU: no GPU timestamp profiler`,
    );
  }
});

test("restore: a profiler without the per-frame members is unavailable and nothing is switched", async () => {
  const world = makeWorld({ hideProfilerMembers: ["drainPendingReadbacks"] });
  const result = await sample(world);
  assert.equal(result.available, false);
  assert.match(result.reason, /lacks drainPendingReadbacks/);
  assert.equal(world.config.timestampProfiling, false);
  assert.equal(world.renders.length, 0);
  for (const frames of [0, 1.5, -1]) {
    const bad = await sample(makeWorld(), { frames });
    assert.equal(bad.available, false, String(frames));
  }
  const unbounded = await sample(makeWorld(), { windowTimeoutMs: Infinity });
  assert.equal(unbounded.available, false);
  assert.match(unbounded.reason, /windowTimeoutMs/);
});

// ---------------------------------------------------------------------------
// 4. The aggregate sampler leaves an on profiler on
// ---------------------------------------------------------------------------

test("pageSampleGpuPassCost: a profiler on before is on after, one off before is off after, also when the render throws", async () => {
  for (const profilerOn of [false, true]) {
    for (const throws of [false, true]) {
      const where = `profiler ${profilerOn ? "on" : "off"} before, render ${throws ? "throws" : "succeeds"}`;
      const world = makeWorld({
        profilerOn,
        plan: throws ? only(1, { throws: true }) : () => ({}),
      });
      const result = await inPage(
        world,
        () =>
          timing.pageSampleGpuPassCost({
            frames: 2,
            drainFrames: 1,
            workDoneTimeoutMs: BOUND_MS,
          }),
        { debug: "engine", control: makeControl(null, false) },
      );
      assert.equal(result.available !== false, !throws, where);
      assert.equal(world.config.timestampProfiling, profilerOn, where);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. measureLandingPerformance: opt-in
// ---------------------------------------------------------------------------

test("measureLandingPerformance: no per-frame call and no key without the opt-in; one call under passFrameWindow with it", async () => {
  for (const passFrameWindow of [undefined, 0, 3]) {
    const calls = [];
    const page = {
      evaluate: async (fn, arg) => {
        calls.push([fn.name, arg]);
        return { available: true, args: arg };
      },
    };
    const result = await timing.measureLandingPerformance({
      page,
      readCensus: async () => ({}),
      frames: 3,
      warmupFrames: 2,
      passFrames: 4,
      clockStepSeconds: 0.25,
      ...(passFrameWindow === undefined ? {} : { passFrameWindow }),
    });
    const where = `passFrameWindow ${passFrameWindow}`;
    const windows = calls.filter(
      ([name]) => name === "pageSampleGpuPassFrames",
    );
    if (passFrameWindow > 0) {
      assert.deepEqual(
        windows.map(([, arg]) => arg),
        [
          {
            frames: 3,
            workDoneTimeoutMs: 10000,
            windowTimeoutMs: timing.PASS_FRAME_WINDOW_TIMEOUT_MS,
            clockStepSeconds: 0.25,
          },
        ],
        where,
      );
      assert.deepEqual(result.passFrameWindow, {
        available: true,
        args: windows[0][1],
      });
      assert.equal(
        calls.at(-1)[0],
        "pageSampleGpuPassFrames",
        "it is the last window",
      );
    } else {
      assert.deepEqual(windows, [], where);
      assert.equal("passFrameWindow" in result, false, where);
    }
  }
});

test("measureLandingPerformance on the fake world: the per-frame window reads after the other windows and leaves the profiler off", async () => {
  const world = makeWorld();
  const perf = await inPage(
    world,
    () =>
      timing.measureLandingPerformance({
        page: { evaluate: async (fn, arg) => fn(arg) },
        readCensus: async () => ({}),
        frames: 2,
        warmupFrames: 1,
        passFrames: 2,
        drainFrames: 1,
        workDoneTimeoutMs: BOUND_MS,
        passFrameWindow: 3,
      }),
    { debug: "engine", control: makeControl(null, false) },
  );
  assert.equal(perf.passFrameWindow.available, true);
  assert.equal(perf.passFrameWindow.framesRead, 3);
  // The world counts its renders across the windows; these are the last three.
  assertOwnSamples(
    world,
    perf.passFrameWindow,
    () => ({}),
    "fake world",
    world.ownRenders - 3,
  );
  assert.equal(world.config.timestampProfiling, false);
});

// ---------------------------------------------------------------------------
// 5b. The machine-CPU series leaves the window's stretch out
// ---------------------------------------------------------------------------

/** A machine whose busy share each second is the load given, and its timer. */
function fakeMachine() {
  const times = { busy: 0, total: 0 };
  const machine = {
    callback: null,
    readTimes: () => ({ ...times }),
    timers: {
      setInterval: (callback) => {
        machine.callback = callback;
        return { unref() {} };
      },
      clearInterval: () => {
        machine.callback = null;
      },
    },
    second(load) {
      times.busy += load;
      times.total += 100;
      machine.callback?.();
    },
  };
  return machine;
}
const pcts = (series) => series.samples.map((sample) => sample.pct);

test("cpu series: a paused stretch is in no sample, the first sample after resume starts at the resume, and a stop while paused adds none", () => {
  const machine = fakeMachine();
  const series = startCpuSampler(machine);
  machine.second(10);
  machine.second(20);
  series.pause();
  machine.second(90);
  machine.second(90);
  series.resume();
  machine.second(30);
  assert.deepEqual(pcts(series.stop()), [10, 20, 30], "paused, then resumed");

  const stopped = fakeMachine();
  const paused = startCpuSampler(stopped);
  stopped.second(10);
  paused.pause();
  stopped.second(90);
  assert.deepEqual(pcts(paused.stop()), [10], "stopped while paused");

  const plain = fakeMachine();
  const unpaused = startCpuSampler(plain);
  plain.second(10);
  unpaused.resume();
  plain.second(40);
  assert.deepEqual(pcts(unpaused.stop()), [10, 40], "resume without pause");
});

// ---------------------------------------------------------------------------
// 6. The landing probe's opt-in flag
// ---------------------------------------------------------------------------

const PROBE_ARGS = [
  "--cells",
  "E-F",
  "--perf",
  "--frames",
  "4",
  "--warmup",
  "2",
  "--pass-frames",
  "3",
];
const VOLATILE_KEYS = new Set([
  "generatedAt",
  "startedAt",
  "elapsedMs",
  "capturedAt",
  "acquiredAt",
  "lockPath",
  "closeMs",
  "browserCloseMs",
  "durationMs",
  "repositoryRoot",
  "outputDirectory",
  "invocation",
]);
// The machine-CPU series are NOT masked: every run here samples through the
// fake series below, so they are as deterministic as the rest of the report.
/** The report with the fields that differ between two identical runs masked. */
function masked(value) {
  if (Array.isArray(value)) {
    return value.map(masked);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [
        key,
        VOLATILE_KEYS.has(key) ? "<volatile>" : masked(inner),
      ]),
    );
  }
  return value;
}

const CANNED_WINDOW = Object.freeze({
  available: true,
  outcome: "done",
  framesRequested: 3,
  framesRead: 3,
  frames: [],
});

/**
 * A machine-CPU series (the shape `lib/cpu-sampler.mjs` returns) whose samples
 * are the page calls made while it ran, minus those made while it was paused:
 * a window whose call is not left out shows as one more sample.
 */
function fakeCpuSeries(log) {
  return () => {
    const from = log.evaluated.length;
    const skipped = [];
    let pausedAt = null;
    let result = null;
    return {
      pause() {
        if (pausedAt === null && result === null) {
          pausedAt = log.evaluated.length;
        }
      },
      resume() {
        if (pausedAt !== null && result === null) {
          skipped.push([pausedAt, log.evaluated.length]);
          pausedAt = null;
        }
      },
      stop() {
        if (result !== null) {
          return result;
        }
        const to = log.evaluated.length;
        if (pausedAt !== null) {
          skipped.push([pausedAt, to]);
        }
        const samples = [];
        for (let i = from; i < to; i++) {
          if (!skipped.some(([a, b]) => i >= a && i < b)) {
            samples.push({
              at: `${samples.length}: ${log.evaluated[i].name}`,
              pct: 10 + (samples.length % 7),
            });
          }
        }
        result = {
          samples,
          ...summarizeCpuSamples(samples),
          startedAt: "fake",
          endedAt: "fake",
          intervalMs: 1000,
        };
        return result;
      },
    };
  };
}

async function probeRun(name, args, { probe = descriptor, fake = {} } = {}) {
  const dir = path.join(TEMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  // One output folder for every run, so the report's paths compare equal.
  const out = path.join(TEMP_ROOT, "out");
  fs.rmSync(out, { recursive: true, force: true });
  const log = { ...p14Log(), evaluated: [], passFrameWindows: [] };
  probe.cpuSampler = fakeCpuSeries(log);
  const code = await runProbe(probe, {
    argv: [
      "--repository-root",
      dir,
      "--output",
      out,
      "--runs",
      "1",
      "--no-serve-built",
      ...args,
    ],
    launch: async () => makeFakeBrowser(log, fake),
    preflight: async () => ({ ok: true, records: [] }),
  }).finally(() => {
    delete probe.cpuSampler;
  });
  const report = JSON.parse(
    fs.readFileSync(path.join(out, "landing-cells-report.json"), "utf8"),
  );
  return { code, report, log };
}

/** The probe as it was before the flag: its declaration and its use removed. */
const probeWithoutFlag = async () =>
  (
    await importMutated(PROBE_MODULE, [
      ["          passFrameWindow: options.passFrameWindow ?? 0,\n", ""],
      [
        '      {\n        flag: "--pass-frame-window",\n        key: "passFrameWindow",\n        kind: "positive-integer",\n      },\n',
        "",
      ],
    ])
  ).descriptor;

test("probe: without --pass-frame-window the report is the report of the probe with the flag removed, and no per-frame window is asked for", async () => {
  const off = await probeRun("off", PROBE_ARGS);
  const before = await probeRun("before", PROBE_ARGS, {
    probe: await probeWithoutFlag(),
  });
  assert.equal(off.code, before.code);
  assert.deepEqual(
    off.log.evaluated.map((entry) => entry.name),
    before.log.evaluated.map((entry) => entry.name),
    "the same page calls",
  );
  assert.deepEqual(off.log.passFrameWindows, []);
  assert.equal("passFrameWindow" in off.report.options, false);
  const page = off.report.pages.find((record) => record.perf);
  assert.ok(page, "a page ran the performance leg");
  assert.equal("passFrameWindow" in page.perf, false);
  assert.deepEqual(masked(off.report), masked(before.report));
});

test("probe: --pass-frame-window N adds the window under perf.passFrameWindow and changes nothing else, no verdict included", async () => {
  const fake = { passFrames: CANNED_WINDOW };
  const off = await probeRun("on-base", PROBE_ARGS, { fake });
  const on = await probeRun("on", [...PROBE_ARGS, "--pass-frame-window", "3"], {
    fake,
  });
  assert.equal(on.code, off.code);
  assert.deepEqual(on.log.passFrameWindows, [
    {
      frames: 3,
      workDoneTimeoutMs: 10000,
      windowTimeoutMs: timing.PASS_FRAME_WINDOW_TIMEOUT_MS,
      clockStepSeconds: 0,
    },
  ]);
  assert.equal(on.report.options.passFrameWindow, 3);
  const pages = on.report.pages.filter((record) => record.perf);
  assert.ok(pages.length > 0);
  for (const page of pages) {
    assert.deepEqual(page.perf.passFrameWindow, {
      ...CANNED_WINDOW,
      clockStepSeconds: 0,
    });
  }
  // Take the window and the option out: what is left is the report without
  // the flag, verdicts and arms included.
  const stripped = JSON.parse(JSON.stringify(on.report));
  delete stripped.options.passFrameWindow;
  for (const page of [
    ...stripped.pages,
    ...Object.values(stripped.arms).flatMap((arm) => arm.pages ?? []),
  ]) {
    if (page?.perf) {
      delete page.perf.passFrameWindow;
    }
  }
  assert.deepEqual(masked(stripped).verdicts, masked(off.report).verdicts);
  // The window's time is in neither CPU series: the page's and the run's.
  assert.deepEqual(
    on.report.pages.map((page) => page.cpu),
    off.report.pages.map((page) => page.cpu),
    "each page's CPU series is the series without the window",
  );
  assert.deepEqual(
    on.report.cpuSeries,
    off.report.cpuSeries,
    "the run's CPU series is the series without the window",
  );
  assert.deepEqual(masked(stripped), masked(off.report));
});

test("probe: --pass-frame-window without a performance leg, or above the cap, is refused before any browser", async () => {
  const finalize = (parsed) =>
    descriptor.args.finalize(parsed, { explicit: new Set() });
  const cap = timing.PASS_FRAME_WINDOW_MAX_FRAMES;
  for (const [parsed, refused] of [
    [{ cells: "E-F", passFrameWindow: 3 }, /--pass-frame-window needs --perf/],
    [
      { cells: "E-FFT-ifft", noCellPerf: true, passFrameWindow: 3 },
      /--pass-frame-window needs --perf/,
    ],
    [
      { cells: "E-F", perf: true, passFrameWindow: cap + 1 },
      new RegExp(`--pass-frame-window must be at most ${cap}, got ${cap + 1}`),
    ],
    [{ cells: "E-F", perf: true, passFrameWindow: 3 }, null],
    [{ cells: "E-F", perf: true, passFrameWindow: cap }, null],
    [{ cells: "E-FFT-ifft", passFrameWindow: 3 }, null],
    [{ cells: "E-F" }, null],
  ]) {
    const where = JSON.stringify(parsed);
    if (refused) {
      assert.throws(() => finalize(parsed), refused, where);
      assert.throws(() => finalize(parsed), { name: "ProbeUsageError" }, where);
    } else {
      assert.doesNotThrow(() => finalize(parsed), where);
    }
  }
  let launched = false;
  const code = await runProbe(descriptor, {
    argv: ["--cells", "E-F", "--pass-frame-window", "3", "--no-serve-built"],
    launch: async () => {
      launched = true;
      throw new Error("no browser may be launched");
    },
    preflight: async () => ({ ok: true, records: [] }),
  });
  assert.equal(code, 2, "a usage error");
  assert.equal(launched, false);
});

// ---------------------------------------------------------------------------
// 7. The CPU series around a window that fails, and the reach of the loop
// ---------------------------------------------------------------------------

/** A series that records its pauses and resumes. */
const recordingSeries = (name, { pauseThrows = false } = {}) => ({
  name,
  paused: false,
  pauses: 0,
  resumes: 0,
  pause() {
    this.pauses++;
    if (pauseThrows) {
      throw new Error(`${name} pause failed`);
    }
    this.paused = true;
  },
  resume() {
    this.resumes++;
    this.paused = false;
  },
});

test("cpu series: after a window whose page call rejects or throws, both series sample again and the leg says what happened; a pause that throws leaves none paused", async () => {
  const leg = (evaluate, seriesToPause) =>
    inCase(() =>
      timing.measureLandingPerformance({
        page: { evaluate },
        readCensus: async () => ({}),
        frames: 1,
        warmupFrames: 0,
        passFrames: 1,
        passFrameWindow: 2,
        seriesToPause,
      }),
    );
  for (const [how, evaluate, said] of [
    [
      "a page call that rejects",
      async (fn) => {
        if (fn.name === "pageSampleGpuPassFrames") {
          throw new Error("page closed");
        }
        return { available: true };
      },
      "the per-frame window failed: page closed",
    ],
    [
      "a page call that throws",
      (fn) => {
        if (fn.name === "pageSampleGpuPassFrames") {
          throw new Error("page crashed");
        }
        return Promise.resolve({ available: true });
      },
      "the per-frame window failed: page crashed",
    ],
  ]) {
    const series = [recordingSeries("page"), recordingSeries("run")];
    let result;
    try {
      result = await leg(evaluate, series);
    } catch (error) {
      assert.fail(`${how}: the leg returns, but threw: ${error.message}`);
    }
    for (const one of series) {
      assert.equal(
        one.paused,
        false,
        `${how}: the ${one.name} series samples again`,
      );
      assert.deepEqual([one.pauses, one.resumes], [1, 1], how);
    }
    assert.equal(result.passFrameWindow.available, false, how);
    assert.equal(result.passFrameWindow.reason, said, how);
    assert.deepEqual(result.passFrameWindow.frames, [], how);
    assert.deepEqual(
      result.passCost,
      { available: true },
      `${how}: the other windows are kept`,
    );
  }
  const series = [
    recordingSeries("page"),
    recordingSeries("run", { pauseThrows: true }),
  ];
  await assert.rejects(
    leg(async () => ({ available: true }), series),
    /run pause failed/,
  );
  assert.equal(
    series[0].paused,
    false,
    "a pause that throws: the page series samples again",
  );
});

// THE LAST TEST OF THE FILE judges what the fault loop recorded against the
// account, whatever way the loop test ended: a `return`, `break`,
// `continue`, thrown error or dropped element inside it leaves the records
// short, and this test fails naming what is missing. The boundary of what the
// spec can witness: deleting or skipping this test, or the negative-control
// test above, is outside it; no spec can see its own deletion, and the
// runner's count of tests in the gate record is what shows it.
test("restore: the fault loop's records equal the account, and every member a window run reached is in it (the file's last test)", () => {
  judgeRecords(LOOP_RECORDS);
  const written = new Set(ACCOUNT_MEMBERS);
  assert.deepEqual(
    [...REACHED.keys()].filter((key) => !written.has(key)).sort(),
    [],
    "members a window reached that the account does not name",
  );
});
