// @purpose Proves that one wedged Sandcastle demo cannot stall a sweep leg.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { OriginRewriteRefusal } from "./lib/sandcastle2-origin-rewrite.mjs";
import { installSweepFrameHeartbeat } from "./lib/sandcastle2-renderer-gate.mjs";
import { errorGateInit } from "../lib/webgpu-error-gate.mjs";

const source = fs.readFileSync(
  new URL("./sandcastle-smoke.mjs", import.meta.url),
  "utf8",
);

function load(run, mutate = (text) => text) {
  const start = source.indexOf("async function withDemoDeadline(");
  const end = source.indexOf("async function runSweepDemoBody(", start);
  assert.ok(start > 0 && end > start);
  return vm.runInNewContext(
    mutate(source.slice(start, end)) + "\n({withDemoDeadline, runSweepDemo});",
    {
      setTimeout,
      clearTimeout,
      OriginRewriteRefusal,
      DEMO_TIMEOUT_MS: 20,
      BASE: "http://localhost:8096",
      buildSandcastle2Url: ({ id }) => "http://localhost:8096/" + id,
      isNoViewerId: () => false,
      runSweepDemoBody: run,
    },
  );
}

async function assertBounded(runSweepDemo) {
  let timer;
  try {
    const result = await Promise.race([
      runSweepDemo({}, "wedged", { renderer: "webgpu" }),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("still pending"), 300);
      }),
    ]);
    assert.notEqual(
      result,
      "still pending",
      "the demo completes within the outer test bound",
    );
    assert.equal(result.outcome, "TIMEOUT");
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, true);
    assert.match(
      result.errors[0],
      /FAILED-TIMEOUT: demo=wedged; bound=20ms; lastFrameNumber=17/,
    );
    return result;
  } finally {
    clearTimeout(timer);
  }
}

test("a non-settling demo records its last frame, closes, and lets the next demo run", async () => {
  const closed = [];
  const { runSweepDemo } = load((_browser, id, _options, progress) => {
    progress.close = async () => {
      closed.push(id);
    };
    if (id === "next") return { outcome: "PASS", ok: true };
    progress.lastFrameNumber = 17;
    return new Promise(() => {});
  });
  await assertBounded(runSweepDemo);
  assert.deepEqual(closed, ["wedged"]);
  assert.equal((await runSweepDemo({}, "next", {})).outcome, "PASS");
});

test("the same bounded assertion rejects an inert deadline", async () => {
  const { runSweepDemo } = load(
    (_browser, _id, _options, progress) => {
      progress.lastFrameNumber = 17;
      return new Promise(() => {});
    },
    (text) => {
      const anchor = "timer = setTimeout(() => resolve(expired), timeoutMs);";
      assert.equal(text.split(anchor).length - 1, 1);
      return text.replace(anchor, "timer = setTimeout(() => {}, timeoutMs);");
    },
  );
  await assert.rejects(
    assertBounded(runSweepDemo),
    /the demo completes within the outer test bound/,
  );
});

test("a startup that never creates a context also reaches the deadline", async () => {
  const { runSweepDemo } = load(() => new Promise(() => {}));
  const result = await runSweepDemo({}, "startup", {});
  assert.equal(result.outcome, "TIMEOUT");
  assert.match(result.errors[0], /lastFrameNumber=unobserved/);
});

test("origin refusal before the deadline is preserved", async () => {
  const refusal = new OriginRewriteRefusal(
    "WRONG_ORIGIN",
    "fixture origin breach",
  );
  const { withDemoDeadline } = load();
  await assert.rejects(
    withDemoDeadline(
      () => {
        throw refusal;
      },
      {},
      20,
    ),
    (error) => error === refusal,
  );
});

test("origin refusal from timeout cleanup is preserved", async () => {
  const refusal = new OriginRewriteRefusal(
    "WRONG_ORIGIN",
    "cleanup origin breach",
  );
  const { withDemoDeadline } = load();
  await assert.rejects(
    withDemoDeadline(
      () => new Promise(() => {}),
      {
        close: async () => {
          throw refusal;
        },
      },
      10,
    ),
    (error) => error === refusal,
  );
});

test("unresponsive cleanup has its own bound and refuses the unverified origin", async () => {
  const { withDemoDeadline } = load();
  await assert.rejects(
    withDemoDeadline(
      () => new Promise(() => {}),
      { close: () => new Promise(() => {}) },
      10,
      10,
    ),
    (error) => error.code === "DEMO_CLEANUP_TIMEOUT",
  );
});

test("invalid deadline values are rejected", async () => {
  const { withDemoDeadline } = load();
  for (const value of [0, -1, Infinity, NaN]) {
    await assert.rejects(
      withDemoDeadline(() => {}, {}, value),
      /positive finite/,
    );
  }
});

// The frame heartbeat. Playwright runs every init script in every frame of the
// page; a timer started in a frame sandboxed without allow-scripts is refused at
// each tick, and Chromium logs the refusal as a console error that the sweep
// counts against the demo. An init script is run here the way Playwright runs
// it, `(${source})(undefined)`, in a vm context standing in for the frame's
// global object; the context records every timer it is asked to start.

const INFOBOX_SANDBOX = "allow-same-origin allow-popups allow-forms"; // packages/widgets/Source/InfoBox/InfoBox.js
const BUCKET_SANDBOX = "allow-scripts allow-same-origin"; // packages/sandcastle/src/Bucket.tsx

const hostWithSandbox = (value) => () => ({
  getAttribute: (name) => (name === "sandbox" ? value : null),
});
const crossOriginParent = () => null;

function runInFrame(scripts, readFrameElement, instances = []) {
  const timers = [];
  const reported = [];
  const scope = {
    setInterval: (callback, ms) =>
      timers.push({ kind: "interval", callback, ms }),
    setTimeout: (callback, ms) =>
      timers.push({ kind: "timeout", callback, ms }),
    requestAnimationFrame: (callback) =>
      timers.push({ kind: "frame", callback }),
    __sandcastleInstances: instances,
    __sandcastleSmokeFrame: (number) => {
      reported.push(number);
      return Promise.resolve();
    },
  };
  Object.defineProperty(scope, "frameElement", { get: readFrameElement });
  scope.window = scope;
  const context = vm.createContext(scope);
  for (const script of scripts) {
    const source =
      typeof script === "function"
        ? `(${script.toString()})(undefined)`
        : (script.content ?? String(script));
    vm.runInContext(source, context);
  }
  return { timers, reported };
}

// Drives the sweep's own per-demo setup (`runSweepDemoBody`) against stand-ins
// up to its first navigation, and returns every init script it installed.
async function sweepInitScripts() {
  const start = source.indexOf("async function runSweepDemoBody(");
  const end = source.indexOf("async function writeSweepReport(", start);
  assert.ok(start > 0 && end > start);
  const installed = [];
  const page = {
    setDefaultTimeout() {},
    on() {},
    addInitScript: async (script) => {
      installed.push(script);
    },
    close: async () => {},
  };
  const context = {
    exposeBinding: async () => {},
    addInitScript: async (script) => {
      installed.push(script);
    },
    close: async () => {},
  };
  const { runSweepDemoBody } = vm.runInNewContext(
    source.slice(start, end) + "\n({runSweepDemoBody});",
    {
      URL,
      BASE: "http://localhost:8094",
      SANDCASTLE2_BUCKET_BASE: "http://localhost:8095",
      NAV_TIMEOUT_MS: 1000,
      SWEEP_OUTPUT_DIR: "out",
      SUPPRESSED_CONSOLE: [],
      OriginRewriteRefusal,
      errorGateInit,
      installSweepFrameHeartbeat,
      path: { join: (...parts) => parts.join("/") },
      computeSandcastle2Origins: () => ({}),
      createGuardedPage: async () => page,
      attachConsoleErrorGate: () => [],
      isExternalResourceFailure: () => false,
      isNoViewerId: () => false,
      buildSandcastle2Url: ({ id }) => "http://localhost:8094/" + id,
      openSandcastle2Url: async () => {
        throw new Error("stand-in navigation stops here");
      },
    },
  );
  const result = await runSweepDemoBody(
    { newContext: async () => context },
    "hello-world",
    { renderer: "webgl", standalone: false },
    { lastFrameNumber: null, expired: false },
  );
  assert.match(result.errors.join("\n"), /stand-in navigation stops here/);
  return installed;
}

test("heartbeat: no timer in a frame sandboxed without allow-scripts, as the InfoBox frame is", () => {
  for (const sandbox of [INFOBOX_SANDBOX, ""]) {
    const { timers } = runInFrame(
      [installSweepFrameHeartbeat],
      hostWithSandbox(sandbox),
    );
    assert.deepEqual(
      timers.map((timer) => timer.kind),
      [],
      `the heartbeat started a timer under sandbox="${sandbox}"`,
    );
  }
});

test("heartbeat: the bucket frame reports each instance's frame number every 250 ms", () => {
  const instances = [
    { scene: { frameState: { frameNumber: 42 } } },
    { scene: undefined },
    { scene: { frameState: { frameNumber: Number.NaN } } },
  ];
  for (const read of [
    crossOriginParent,
    hostWithSandbox(BUCKET_SANDBOX),
    hostWithSandbox("ALLOW-SCRIPTS allow-same-origin"),
  ]) {
    const { timers, reported } = runInFrame(
      [installSweepFrameHeartbeat],
      read,
      instances,
    );
    assert.equal(
      timers.length,
      1,
      "the heartbeat did not start in a frame that may run script",
    );
    assert.equal(timers[0].kind, "interval");
    assert.equal(timers[0].ms, 250);
    timers[0].callback();
    assert.deepEqual(reported, [42]);
  }
  // A host element whose read throws keeps the heartbeat. A vm context cannot
  // model a throwing global getter, so the frame's global is passed directly.
  const timers = [];
  const scope = {
    get frameElement() {
      throw new Error("SecurityError");
    },
    setInterval: (callback, ms) => timers.push({ callback, ms }),
  };
  assert.equal(
    installSweepFrameHeartbeat(undefined, scope),
    true,
    "the heartbeat did not start in a frame that may run script",
  );
  assert.equal(timers.length, 1);
});

test("heartbeat: the frame emulation sees the timer the pre-guard heartbeat started in the InfoBox frame", () => {
  // The heartbeat as the sweep installed it before the guard: the positive
  // control that shows this emulation can see what Chromium refuses.
  const unguarded = () => {
    setInterval(() => {
      for (const instance of globalThis.__sandcastleInstances ?? []) {
        const frame = instance?.scene?.frameState?.frameNumber;
        if (Number.isFinite(frame)) {
          globalThis.__sandcastleSmokeFrame(frame).catch(() => {});
        }
      }
    }, 250);
  };
  const { timers } = runInFrame([unguarded], hostWithSandbox(INFOBOX_SANDBOX));
  assert.equal(timers.length, 1);
});

test("heartbeat: no init script the sweep installs starts a timer in the InfoBox frame, and the bucket frame keeps its heartbeat", async () => {
  const scripts = await sweepInitScripts();
  assert.ok(
    scripts.length >= 2,
    "the sweep installed fewer init scripts than the gate and the heartbeat",
  );
  const infoBox = runInFrame(scripts, hostWithSandbox(INFOBOX_SANDBOX));
  assert.deepEqual(
    infoBox.timers.map((timer) => timer.kind),
    [],
    "an init script the sweep installs started a timer in the InfoBox frame",
  );
  const bucket = runInFrame(scripts, crossOriginParent, [
    { scene: { frameState: { frameNumber: 7 } } },
  ]);
  const heartbeats = bucket.timers.filter(
    (timer) => timer.kind === "interval" && timer.ms === 250,
  );
  assert.equal(heartbeats.length, 1, "the bucket frame lost its heartbeat");
  heartbeats[0].callback();
  assert.deepEqual(bucket.reported, [7]);
});

test("heartbeat: the top-level page and an unsandboxed same-origin frame keep the heartbeat", () => {
  // The top-level page has no host element; a same-origin child frame whose
  // host element has no sandbox attribute may run script.
  const noSandboxAttribute = () => ({ getAttribute: () => null });
  for (const read of [crossOriginParent, noSandboxAttribute]) {
    const { timers, reported } = runInFrame(
      [installSweepFrameHeartbeat],
      read,
      [{ scene: { frameState: { frameNumber: 3 } } }],
    );
    assert.deepEqual(
      timers.map((timer) => `${timer.kind}:${timer.ms}`),
      ["interval:250"],
      "the heartbeat did not start in a frame without a no-scripts sandbox",
    );
    timers[0].callback();
    assert.deepEqual(reported, [3]);
  }
});

// Drives the sweep's per-demo setup with its real console filter
// (SUPPRESSED_CONSOLE and isExternalResourceFailure, cut from the same source)
// and replays console messages through the listener it registers. The verdict
// spec and sweepInitScripts above run the same function against their own
// lists of globals: a new free name in runSweepDemoBody goes in all three.
async function sweepConsoleErrors(messages) {
  const filterStart = source.indexOf("const SUPPRESSED_CONSOLE = [");
  const filterEnd = source.indexOf("function demoUrl(", filterStart);
  const start = source.indexOf("async function runSweepDemoBody(");
  const end = source.indexOf("async function writeSweepReport(", start);
  assert.ok(filterStart > 0 && filterEnd > filterStart);
  assert.ok(start > 0 && end > start);
  const handlers = new Map();
  const page = {
    setDefaultTimeout() {},
    on: (event, callback) => handlers.set(event, callback),
    addInitScript: async () => {},
    close: async () => {},
  };
  const context = {
    exposeBinding: async () => {},
    addInitScript: async () => {},
    close: async () => {},
  };
  const { runSweepDemoBody } = vm.runInNewContext(
    source.slice(filterStart, filterEnd) +
      source.slice(start, end) +
      "\n({runSweepDemoBody});",
    {
      URL,
      BASE: "http://localhost:8094",
      SANDCASTLE2_BUCKET_BASE: "http://localhost:8095",
      NAV_TIMEOUT_MS: 1000,
      SWEEP_OUTPUT_DIR: "out",
      OriginRewriteRefusal,
      errorGateInit,
      installSweepFrameHeartbeat,
      path: { join: (...parts) => parts.join("/") },
      computeSandcastle2Origins: () => ({}),
      createGuardedPage: async () => page,
      attachConsoleErrorGate: () => [],
      isNoViewerId: () => false,
      buildSandcastle2Url: ({ id }) => "http://localhost:8094/" + id,
      openSandcastle2Url: async () => {
        for (const { type, text, url } of messages) {
          handlers.get("console")({
            type: () => type,
            text: () => text,
            location: () => ({ url }),
          });
        }
        throw new Error("stand-in navigation stops here");
      },
    },
  );
  const result = await runSweepDemoBody(
    { newContext: async () => context },
    "hello-world",
    { renderer: "webgl", standalone: false },
    { lastFrameNumber: null, expired: false },
  );
  // Array.from gives an array of this realm, so deepEqual compares contents.
  return Array.from(result.errors).filter((error) =>
    error.startsWith("console."),
  );
}

test("console: an error raised inside the demo's own frame still fails the demo, a sandbox refusal included", async () => {
  const refusal =
    "Blocked script execution in 'about:blank' because the document's frame is sandboxed and the 'allow-scripts' permission is not set.";
  const errors = await sweepConsoleErrors([
    { type: "error", text: refusal, url: "about:blank" },
    {
      type: "error",
      text: "Uncaught TypeError: demo fault",
      url: "http://localhost:8095/bucket.html",
    },
    { type: "warning", text: "a warning is not counted", url: "" },
    { type: "error", text: "[WebGPU:pipeline] debug pragma line", url: "" },
  ]);
  assert.deepEqual(
    errors,
    [
      `console.error: ${refusal}`,
      "console.error: Uncaught TypeError: demo fault",
    ],
    "a console error raised inside the demo's frame was not counted against the demo",
  );
});
