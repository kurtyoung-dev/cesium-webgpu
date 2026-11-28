/**
 * @purpose Pins that the render pipeline cache, where its rule is on, creates pipelines that share a fragment stage one after another: a creation whose fragment module and entry point another creation is still compiling reaches the device only when that one has settled, every waiting creation then starts at once, a different module or entry point is not held back, a failed leader does not fail its followers, a follower refuses a device that was lost while it waited, and a pipeline with no fragment stage never waits. Also pins where the rule is on (by default only in a Chromium browser on Windows, where the reuse of a compiled stage was measured) and what ends it, one fragment stage at a time (a creation that waited for that stage and still took a large share of its leader's time ends the rule for that stage and for no other). Pure Node: the real cache on a recording device.
 * @status ACTIVE
 *
 * A browser reuses a shader stage once it is compiled, and compiles it again
 * for every pipeline that asks while that compile is still running. The globe
 * asks for its opaque, blend and second-layout pipelines within one frame, all
 * with one fragment stage; measured in a browser, a twin created after the
 * first has settled takes about a twentieth of the time it takes beside it.
 * These tests drive the real cache and read the ORDER in which creations
 * reach the device, which is the behaviour that saves the compiles.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const engineWebGPU = resolve(
  directory,
  "../../packages/engine/Source/Renderer/WebGPU",
);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      specifier.endsWith(".js") &&
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file:")
    ) {
      const asJs = new URL(specifier, context.parentURL);
      if (
        asJs.pathname.includes("/packages/engine/Source/Shaders/") &&
        !fs.existsSync(fileURLToPath(asJs))
      ) {
        return {
          url: "data:text/javascript,export default%20%22%22%3B",
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".ts")) {
      const source = fs.readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            verbatimModuleSyntax: false,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

enableEngineTsResolution();

const { markDeviceLost } = await import(
  pathToFileURL(resolve(engineWebGPU, "WebGPUDeviceInvalidationBus.ts")).href
);
const { WebGPURenderPipelineCache, fragmentStageReuseExpected } = await import(
  pathToFileURL(resolve(engineWebGPU, "WebGPURenderPipelineCache.ts")).href
);

/**
 * A cache with the rule on, as it is by default in a browser known to reuse a
 * compiled fragment stage.
 *
 * @param {object} device The device.
 * @param {string} id The context id.
 * @param {object} [options] Further cache options.
 * @returns {object} The cache.
 */
const sequencingCache = (device, id, options = {}) =>
  new WebGPURenderPipelineCache(device, id, undefined, null, {
    sequenceSharedFragmentStages: true,
    ...options,
  });

/**
 * A device whose asynchronous creations settle only when the test says so.
 * `started` lists the pipeline names in the order their creation reached the
 * device; `settle(name)` and `fail(name)` end one of them.
 */
function recordingDevice(name) {
  const waiting = new Map();
  const device = {
    name,
    features: new Set(),
    limits: {},
    started: [],
    lost: new Promise(() => {}),
    destroy() {},
    createShaderModule: () => ({ kind: "shaderModule" }),
    createRenderPipelineAsync(descriptor) {
      device.started.push(descriptor.label);
      return new Promise((resolvePipeline, rejectPipeline) => {
        waiting.set(descriptor.label, { resolvePipeline, rejectPipeline });
      });
    },
    settle(label) {
      waiting.get(label).resolvePipeline({ kind: "renderPipeline", label });
      waiting.delete(label);
    },
    fail(label) {
      waiting
        .get(label)
        .rejectPipeline(new Error(`${label} failed to compile`));
      waiting.delete(label);
    },
  };
  return device;
}

const descriptor = (name, fragmentModule, extra = {}) => ({
  name,
  layout: "auto",
  vertex: {
    module: extra.vertexModule ?? fragmentModule,
    entryPoint: extra.vertexEntry ?? "vs",
  },
  fragment: {
    module: fragmentModule,
    entryPoint: extra.fragmentEntry ?? "fs",
    targets: [
      { format: "bgra8unorm", ...(extra.blend ? { blend: extra.blend } : {}) },
    ],
  },
  ...(extra.primitive ? { primitive: extra.primitive } : {}),
});

// A cache that drops the rule leaves a waiting test without its settle: the
// timeout turns that into a failure instead of a run that never ends.
const TEST_TIMEOUT_MS = 5000;

async function settleMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

const ALPHA = {
  color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};

test(
  "a pipeline that shares its fragment stage with one in flight reaches the device when that one settles",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("globe");
    const cache = sequencingCache(device, "ctx-a");
    const module = device.createShaderModule();

    const opaque = cache.getPipeline(descriptor("opaque", module));
    const blend = cache.getPipeline(
      descriptor("blend", module, { blend: ALPHA }),
    );
    await settleMicrotasks();
    assert.deepEqual(
      device.started,
      ["opaque"],
      "the twin must not start while the first compiles the stage",
    );

    device.settle("opaque");
    await settleMicrotasks();
    assert.deepEqual(device.started, ["opaque", "blend"]);

    device.settle("blend");
    assert.equal((await opaque).label, "opaque");
    assert.equal((await blend).label, "blend");
  },
);

test(
  "every pipeline that waited starts when the leader settles, not one after another",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("globe");
    const cache = sequencingCache(device, "ctx-b");
    const module = device.createShaderModule();

    cache.getPipeline(descriptor("opaque", module));
    cache.getPipeline(descriptor("blend", module, { blend: ALPHA }));
    cache.getPipeline(
      descriptor("second layout", module, { vertexEntry: "vsNormals" }),
    );
    cache.getPipeline(
      descriptor("no cull", module, { primitive: { cullMode: "none" } }),
    );
    await settleMicrotasks();
    assert.deepEqual(device.started, ["opaque"]);

    device.settle("opaque");
    await settleMicrotasks();
    assert.deepEqual(
      [...device.started].sort(),
      ["blend", "no cull", "opaque", "second layout"],
      "the three followers start together once the stage is compiled",
    );
  },
);

test(
  "a different fragment module, or another entry point of the same module, is not held back",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("mixed");
    const cache = sequencingCache(device, "ctx-c");
    const globe = device.createShaderModule();
    const clouds = device.createShaderModule();

    cache.getPipeline(descriptor("globe", globe));
    cache.getPipeline(descriptor("clouds", clouds));
    cache.getPipeline(
      descriptor("globe debug", globe, { fragmentEntry: "fsDebug" }),
    );
    await settleMicrotasks();
    assert.deepEqual(device.started, ["globe", "clouds", "globe debug"]);
  },
);

test(
  "a speculative warm waits behind the stage like a request does",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("warm");
    const cache = sequencingCache(device, "ctx-d");
    const module = device.createShaderModule();

    cache.warm(descriptor("first layout", module));
    cache.warm(
      descriptor("second layout", module, { vertexEntry: "vsNormals" }),
    );
    await settleMicrotasks();
    assert.deepEqual(device.started, ["first layout"]);

    device.settle("first layout");
    await settleMicrotasks();
    assert.deepEqual(device.started, ["first layout", "second layout"]);
  },
);

test(
  "a leader that fails does not fail the pipelines that waited for it",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("failing");
    const cache = sequencingCache(device, "ctx-e");
    const module = device.createShaderModule();
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.map(String).join(" "));
    try {
      const leader = cache.getPipeline(descriptor("opaque", module));
      const follower = cache.getPipeline(
        descriptor("blend", module, { blend: ALPHA }),
      );
      await settleMicrotasks();
      device.fail("opaque");
      await assert.rejects(leader, /opaque failed to compile/);
      await settleMicrotasks();
      assert.deepEqual(
        device.started,
        ["opaque", "blend"],
        "the follower compiles on its own after the leader's failure",
      );
      device.settle("blend");
      assert.equal((await follower).label, "blend");
    } finally {
      console.error = originalError;
    }
    assert.equal(errors.length, 1, "only the failed creation is reported");
  },
);

test(
  "once the stage's compile has settled, a new creation starts at once and leads the next ones",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("later");
    const cache = sequencingCache(device, "ctx-f");
    const module = device.createShaderModule();

    const first = cache.getPipeline(descriptor("opaque", module));
    await settleMicrotasks();
    device.settle("opaque");
    await first;
    await settleMicrotasks();

    cache.getPipeline(descriptor("blend", module, { blend: ALPHA }));
    await settleMicrotasks();
    assert.deepEqual(
      device.started,
      ["opaque", "blend"],
      "no leader is left behind",
    );

    cache.getPipeline(
      descriptor("no cull", module, { primitive: { cullMode: "none" } }),
    );
    await settleMicrotasks();
    assert.deepEqual(
      device.started,
      ["opaque", "blend"],
      "the creation in flight leads again",
    );
    device.settle("blend");
    await settleMicrotasks();
    assert.deepEqual(device.started, ["opaque", "blend", "no cull"]);
  },
);

test(
  "pipelines that waited refuse a device that was lost meanwhile, without touching it, and are reported as one refusal",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("lost");
    const cache = sequencingCache(device, "ctx-g");
    const module = device.createShaderModule();
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args.map(String).join(" "));
    try {
      const leader = cache.getPipeline(descriptor("opaque", module));
      const follower = cache.getPipeline(
        descriptor("blend", module, { blend: ALPHA }),
      );
      const second = cache.getPipeline(
        descriptor("no cull", module, { primitive: { cullMode: "none" } }),
      );
      await settleMicrotasks();
      markDeviceLost(device);
      device.fail("opaque");
      await assert.rejects(leader);
      await settleMicrotasks();
      // Read before the followers are awaited: a follower that reached the
      // device would never settle here.
      assert.deepEqual(
        device.started,
        ["opaque"],
        "the lost device must not be handed a follower's creation",
      );
      await assert.rejects(follower, /GPUDevice is lost/);
      await assert.rejects(second, /GPUDevice is lost/);
    } finally {
      console.error = originalError;
    }
    // The leader's own rejection is a failed creation. The two refusals are a
    // lost device's, which the cache reports once however many it refuses: a
    // line per refused pipeline would bury the loss.
    const failed = errors.filter((line) =>
      line.includes("Failed to create pipeline"),
    );
    const refused = errors.filter((line) =>
      line.includes("Device lost - refusing pipeline creation"),
    );
    assert.equal(failed.length, 1, errors.join("\n"));
    assert.match(failed[0], /"opaque"/);
    assert.equal(refused.length, 1, errors.join("\n"));
    assert.equal(errors.length, 2, errors.join("\n"));
  },
);

test(
  "a pipeline with no fragment stage never waits",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("depth");
    const cache = sequencingCache(device, "ctx-h");
    const module = device.createShaderModule();
    const depthOnly = (name, entry) => ({
      name,
      layout: "auto",
      vertex: { module, entryPoint: entry },
    });

    cache.getPipeline(depthOnly("shadow a", "vsA"));
    cache.getPipeline(depthOnly("shadow b", "vsB"));
    await settleMicrotasks();
    assert.deepEqual(device.started, ["shadow a", "shadow b"]);
  },
);

test(
  "a descriptor whose fragment stage names no module reaches the device as before and holds nothing back",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("no module");
    const cache = sequencingCache(device, "ctx-i");
    // What a caller that left the module out hands over: the device is the
    // one to refuse it, with its own message.
    const first = cache.getPipeline(
      descriptor("first", undefined, {
        vertexModule: device.createShaderModule(),
      }),
    );
    const second = cache.getPipeline(
      descriptor("second", undefined, {
        vertexModule: device.createShaderModule(),
        blend: ALPHA,
      }),
    );
    first.catch(() => {});
    second.catch(() => {});
    await settleMicrotasks();
    assert.deepEqual(device.started, ["first", "second"]);
    assert.deepEqual(cache.getFragmentStageSequencing(), {
      active: true,
      waits: 0,
      endedStages: 0,
    });
  },
);

// ───────── Where the rule is on, and what ends it for a fragment stage ──────────
//
// The rule rests on a behaviour of the browser's shader compiler that was
// measured in one family of browsers. Where a compiled stage is not reused,
// creating pipelines one after another only delays them, so the rule is on by
// default only where the reuse was measured, and a cache stops sequencing a
// fragment stage for good when a creation that waited for it took a large
// share of its leader's time. That reading also comes from a creation that was
// held up by something else, so it ends the rule for the stage it was taken on
// and for no other.

const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
const WEBKIT = "AppleWebKit/537.36 (KHTML, like Gecko)";
/** User agents, whether the rule is on by default under each, and what each is. */
const USER_AGENTS = [
  [`${WINDOWS} ${WEBKIT} Chrome/130.0.0.0 Safari/537.36`, true, "Chrome"],
  [
    `${WINDOWS} ${WEBKIT} Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0`,
    true,
    "Edge",
  ],
  [
    `${WINDOWS} ${WEBKIT} HeadlessChrome/130.0.0.0 Safari/537.36`,
    true,
    "a headless Chromium",
  ],
  [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
    false,
    "another browser on Windows",
  ],
  [
    `${MAC} ${WEBKIT} Chrome/130.0.0.0 Safari/537.36`,
    false,
    "Chromium on another system",
  ],
  [
    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
    false,
    "Chromium on a phone",
  ],
  [
    `${MAC} AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15`,
    false,
    "Safari",
  ],
  ["", false, "no user agent"],
];

test("the rule is on by default only in a Chromium browser on Windows", () => {
  for (const [userAgent, expected, what] of USER_AGENTS) {
    assert.equal(fragmentStageReuseExpected(userAgent), expected, what);
  }
  assert.equal(
    fragmentStageReuseExpected(),
    false,
    "this runtime is not a browser at all",
  );
});

/**
 * Run `body` in a runtime whose `navigator` names `userAgent`, and give the
 * runtime its own back.
 *
 * @param {string} userAgent The user agent the runtime reports.
 * @param {Function} body What to run.
 * @returns {*} What `body` returned.
 */
function underUserAgent(userAgent, body) {
  const own = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent },
    configurable: true,
    writable: true,
  });
  try {
    return body();
  } finally {
    if (own) {
      Object.defineProperty(globalThis, "navigator", own);
    } else {
      delete globalThis.navigator;
    }
  }
}

test(
  "a cache made with no options takes the rule from the runtime's own user agent",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    for (const [userAgent, active, what] of USER_AGENTS) {
      const device = recordingDevice("default");
      const cache = underUserAgent(
        userAgent,
        () => new WebGPURenderPipelineCache(device, "ctx-runtime"),
      );
      assert.equal(cache.getFragmentStageSequencing().active, active, what);
      const module = device.createShaderModule();
      cache.getPipeline(descriptor("opaque", module));
      cache.getPipeline(descriptor("blend", module, { blend: ALPHA }));
      await settleMicrotasks();
      assert.deepEqual(
        device.started,
        active ? ["opaque"] : ["opaque", "blend"],
        what,
      );
    }
  },
);

test(
  "with the rule off, pipelines that share a fragment stage reach the device together",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    for (const [what, make] of [
      [
        "by default in a runtime where the reuse was not measured",
        (device) => new WebGPURenderPipelineCache(device, "ctx-default"),
      ],
      [
        "by the option",
        (device) =>
          new WebGPURenderPipelineCache(device, "ctx-off", undefined, null, {
            sequenceSharedFragmentStages: false,
          }),
      ],
    ]) {
      const device = recordingDevice("off");
      const cache = make(device);
      const module = device.createShaderModule();
      cache.getPipeline(descriptor("opaque", module));
      cache.getPipeline(descriptor("blend", module, { blend: ALPHA }));
      await settleMicrotasks();
      assert.deepEqual(device.started, ["opaque", "blend"], what);
      assert.deepEqual(
        cache.getFragmentStageSequencing(),
        { active: false, waits: 0, endedStages: 0 },
        what,
      );
    }
  },
);

/**
 * One leader and one follower on a clock the test moves: the leader takes
 * `leaderMs`, and the follower takes `followerMs` for itself once it has
 * reached the device.
 *
 * @param {object} run The cache, device, clock and shader module.
 * @param {string[]} names The leader's and the follower's pipeline names.
 * @param {number} leaderMs The leader's creation time.
 * @param {number} followerMs The follower's own creation time.
 * @param {object} [stage] The fragment stage the two share, and the leader's
 *   outcome.
 * @param {object} [stage.module] The shader module; the run's own by default.
 * @param {string} [stage.fragmentEntry] The fragment entry point.
 * @param {boolean} [stage.failLeader] Whether the leader's creation fails.
 * @returns {Promise<string[]>} Which of the two had reached the device before
 *   the leader settled.
 */
async function leaderAndFollower(
  run,
  names,
  leaderMs,
  followerMs,
  { module = run.module, fragmentEntry, failLeader = false } = {},
) {
  const { cache, device, clock } = run;
  const [leaderName, followerName] = names;
  const leader = cache.getPipeline(
    descriptor(leaderName, module, { fragmentEntry }),
  );
  const follower = cache.getPipeline(
    descriptor(followerName, module, { blend: ALPHA, fragmentEntry }),
  );
  leader.catch(() => {});
  await settleMicrotasks();
  const beforeTheLeaderSettled = device.started.filter((name) =>
    names.includes(name),
  );
  clock.ms += leaderMs;
  if (failLeader) {
    device.fail(leaderName);
  } else {
    device.settle(leaderName);
  }
  await settleMicrotasks();
  clock.ms += followerMs;
  device.settle(followerName);
  await follower;
  await settleMicrotasks();
  return beforeTheLeaderSettled;
}

/**
 * A cache with the rule on and a clock the test moves, with the console's
 * lines, warnings and errors collected.
 *
 * @param {string} id The context id.
 * @param {object} [options]
 * @param {boolean} [options.runtimeClock] Hand the cache no clock, and move
 *   the runtime's own (`performance.now`) instead.
 * @returns {object} The cache, device, clock, module, the collected lines
 *   (those written as warnings also in `warnings`) and a function that gives
 *   the console and the runtime's clock back.
 */
function clockedRun(id, { runtimeClock = false } = {}) {
  const device = recordingDevice(id);
  const clock = { ms: 0 };
  const lines = [];
  const warnings = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  const collect = (...args) => lines.push(args.map(String).join(" "));
  console.log = collect;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(" "));
    collect(...args);
  };
  console.error = collect;
  if (runtimeClock) {
    // An own property over the prototype's method; deleting it gives the
    // runtime its clock back.
    performance.now = () => clock.ms;
  }
  return {
    device,
    clock,
    lines,
    warnings,
    module: device.createShaderModule(),
    cache: sequencingCache(
      device,
      id,
      runtimeClock ? {} : { clock: () => clock.ms },
    ),
    restore() {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
      if (runtimeClock) {
        delete performance.now;
      }
    },
  };
}

test(
  "a follower that finds the stage compiled keeps the rule for its stage; one that took a large share of its leader's time ends it for that stage and for no other",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const run = clockedRun("ctx-judge");
    const otherModule = run.device.createShaderModule();
    try {
      // As measured where the rule is on: a twentieth of the leader's time.
      assert.deepEqual(
        await leaderAndFollower(run, ["a", "a blend"], 2000, 100),
        ["a"],
      );
      assert.deepEqual(run.cache.getFragmentStageSequencing(), {
        active: true,
        waits: 1,
        endedStages: 0,
      });
      // Just under the share that ends it.
      assert.deepEqual(
        await leaderAndFollower(run, ["b", "b blend"], 2000, 999),
        ["b"],
      );
      assert.equal(run.cache.getFragmentStageSequencing().endedStages, 0);
      assert.equal(run.lines.length, 0, run.lines.join("\n"));

      // The follower took half of its leader's time for itself.
      assert.deepEqual(
        await leaderAndFollower(run, ["c", "c blend"], 2000, 1000),
        ["c"],
        "the creation that shows it had still waited",
      );
      assert.deepEqual(run.cache.getFragmentStageSequencing(), {
        active: true,
        waits: 3,
        endedStages: 1,
      });
      // From then on nothing waits for that stage, whatever the next readings
      // would say.
      assert.deepEqual(
        await leaderAndFollower(run, ["d", "d blend"], 2000, 100),
        ["d", "d blend"],
        "the ended stage's next pair reaches the device together",
      );
      assert.equal(run.cache.getFragmentStageSequencing().waits, 3);

      // Every other stage is sequenced as before: another entry point of the
      // same module, and another module.
      assert.deepEqual(
        await leaderAndFollower(run, ["e", "e blend"], 2000, 100, {
          fragmentEntry: "fsDebug",
        }),
        ["e"],
        "another entry point of the module whose stage ended",
      );
      assert.deepEqual(
        await leaderAndFollower(run, ["f", "f blend"], 2000, 100, {
          module: otherModule,
        }),
        ["f"],
        "another module",
      );
      assert.deepEqual(run.cache.getFragmentStageSequencing(), {
        active: true,
        waits: 5,
        endedStages: 1,
      });
    } finally {
      run.restore();
    }
    assert.equal(run.lines.length, 1, run.lines.join("\n"));
    assert.match(
      run.lines[0],
      /share this stage are no longer created one after another/,
    );
    assert.match(run.lines[0], /1000 ms after a 2000 ms/);
    // A creation held up by a busy device gives the same reading, so the line
    // is not a warning.
    assert.deepEqual(run.warnings, []);
  },
);

test(
  "two creations that waited for one leader and both took a large share of its time end their stage once",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const run = clockedRun("ctx-once");
    try {
      const { cache, device, clock, module } = run;
      cache.getPipeline(descriptor("a", module));
      const blend = cache.getPipeline(
        descriptor("a blend", module, { blend: ALPHA }),
      );
      const noCull = cache.getPipeline(
        descriptor("a no cull", module, { primitive: { cullMode: "none" } }),
      );
      await settleMicrotasks();
      assert.deepEqual(device.started, ["a"]);
      clock.ms += 2000;
      device.settle("a");
      await settleMicrotasks();
      assert.deepEqual(device.started, ["a", "a blend", "a no cull"]);
      clock.ms += 1500;
      device.settle("a blend");
      device.settle("a no cull");
      await Promise.all([blend, noCull]);
      await settleMicrotasks();
      assert.deepEqual(cache.getFragmentStageSequencing(), {
        active: true,
        waits: 2,
        endedStages: 1,
      });
    } finally {
      run.restore();
    }
    assert.equal(run.lines.length, 1, run.lines.join("\n"));
  },
);

test(
  "a leader too short to tell, and a leader that failed, are not judged",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const run = clockedRun("ctx-unjudged");
    try {
      // Under the judged length a follower's own time says nothing.
      assert.deepEqual(
        await leaderAndFollower(run, ["a", "a blend"], 499, 499),
        ["a"],
      );
      assert.equal(run.cache.getFragmentStageSequencing().endedStages, 0);
      // A failed leader compiled nothing its follower could have reused.
      assert.deepEqual(
        await leaderAndFollower(run, ["b", "b blend"], 2000, 1900, {
          failLeader: true,
        }),
        ["b"],
      );
      assert.equal(run.cache.getFragmentStageSequencing().endedStages, 0);
      // At the judged length the share decides.
      assert.deepEqual(
        await leaderAndFollower(run, ["c", "c blend"], 500, 250),
        ["c"],
      );
      assert.equal(run.cache.getFragmentStageSequencing().endedStages, 1);
    } finally {
      run.restore();
    }
    assert.equal(
      run.lines.filter((line) => line.includes("Failed to create pipeline"))
        .length,
      1,
      "the failed leader is reported as any failed creation is",
    );
  },
);

test(
  "a cache handed no clock judges by the runtime's own",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const run = clockedRun("ctx-runtime-clock", { runtimeClock: true });
    try {
      run.clock.ms = 5000;
      assert.deepEqual(
        await leaderAndFollower(run, ["a", "a blend"], 2000, 100),
        ["a"],
      );
      assert.equal(run.cache.getFragmentStageSequencing().endedStages, 0);
      assert.deepEqual(
        await leaderAndFollower(run, ["b", "b blend"], 2000, 1500),
        ["b"],
      );
      assert.equal(
        run.cache.getFragmentStageSequencing().endedStages,
        1,
        "a follower that took three quarters of its leader's time, read on the runtime's clock, ends the rule for its stage",
      );
    } finally {
      run.restore();
    }
    assert.equal(typeof performance.now(), "number");
    assert.equal(Object.hasOwn(performance, "now"), false);
  },
);

// ───────────────────── Two arrivals that must not wait ─────────────────────

test(
  "a creation that arrives while the followers are in flight is sent at once",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const device = recordingDevice("late");
    const cache = sequencingCache(device, "ctx-j");
    const module = device.createShaderModule();

    cache.getPipeline(descriptor("opaque", module));
    cache.getPipeline(descriptor("blend", module, { blend: ALPHA }));
    await settleMicrotasks();
    device.settle("opaque");
    await settleMicrotasks();
    assert.deepEqual(
      device.started,
      ["opaque", "blend"],
      "the follower is in flight",
    );

    // The stage is compiled: a follower in flight holds nothing back.
    cache.getPipeline(
      descriptor("no cull", module, { primitive: { cullMode: "none" } }),
    );
    await settleMicrotasks();
    assert.deepEqual(device.started, ["opaque", "blend", "no cull"]);
  },
);

test(
  "after a stage has ended, a creation does not wait for a leader of that stage recorded before the end",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const run = clockedRun("ctx-ended");
    try {
      const { cache, device, clock, module } = run;
      // A leader on another stage is recorded and stays in flight throughout.
      const other = device.createShaderModule();
      cache.getPipeline(descriptor("x", other)).catch(() => {});

      cache.getPipeline(descriptor("a", module));
      const blend = cache.getPipeline(
        descriptor("a blend", module, { blend: ALPHA }),
      );
      await settleMicrotasks();
      assert.deepEqual(device.started, ["x", "a"]);
      clock.ms += 2000;
      device.settle("a");
      await settleMicrotasks();
      assert.deepEqual(device.started, ["x", "a", "a blend"]);

      // With its follower in flight the stage has no leader: the next creation
      // is sent at once, and leads.
      cache
        .getPipeline(
          descriptor("a no cull", module, { primitive: { cullMode: "none" } }),
        )
        .catch(() => {});
      await settleMicrotasks();
      assert.deepEqual(device.started, ["x", "a", "a blend", "a no cull"]);

      // The follower took half of its leader's time: the stage ends while
      // "a no cull" is still compiling it.
      clock.ms += 1000;
      device.settle("a blend");
      await blend;
      await settleMicrotasks();
      assert.equal(cache.getFragmentStageSequencing().endedStages, 1);

      // A creation that shares the ended stage is sent at once all the same.
      cache
        .getPipeline(
          descriptor("a front", module, { primitive: { cullMode: "front" } }),
        )
        .catch(() => {});
      await settleMicrotasks();
      assert.deepEqual(device.started, [
        "x",
        "a",
        "a blend",
        "a no cull",
        "a front",
      ]);

      // The other stage is untouched: its leader still holds a follower back.
      cache
        .getPipeline(descriptor("x blend", other, { blend: ALPHA }))
        .catch(() => {});
      await settleMicrotasks();
      assert.deepEqual(
        device.started,
        ["x", "a", "a blend", "a no cull", "a front"],
        "the creation that shares the other stage waits for its leader",
      );
      assert.equal(cache.getFragmentStageSequencing().waits, 2);
    } finally {
      run.restore();
    }
  },
);
