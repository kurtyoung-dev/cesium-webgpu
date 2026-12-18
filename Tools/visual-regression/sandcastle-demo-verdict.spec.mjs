// @purpose Prevents quiet settle windows from being reported as completed demos.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EVALUATE_TIMEOUT,
  buildSandcastle2Url,
  enumerateGalleryIds,
  evaluateFrameGate,
  evaluateRendererGate,
  evaluateWithDeadline,
  readRendererStateInPage,
  stripJsSourceComments,
} from "./lib/sandcastle2-renderer-gate.mjs";
import {
  computeSandcastle2Origins,
  OriginRewriteRefusal,
} from "./lib/sandcastle2-origin-rewrite.mjs";

const source = fs.readFileSync(
  new URL("./sandcastle-smoke.mjs", import.meta.url),
  "utf8",
);
const start = source.indexOf("async function readDemoReadinessInPage(");
const end = source.indexOf("async function writeSweepReport(", start);
assert.ok(start > 0 && end > start);

async function runStub({
  settle = 40,
  ready,
  renderer = "webgpu",
  frameNumber = 50,
  mutate = (s) => s,
} = {}) {
  let elapsed = 0;
  let emitted = 0;
  let closed = 0;
  const handlers = new Map();
  const failAt = settle + 1000;
  const advance = (ms) => {
    elapsed += ms;
    if (elapsed >= failAt && emitted === 0) {
      emitted++;
      handlers.get("pageerror")?.(new Error("delayed demo fault"));
    }
  };
  const page = {
    setDefaultTimeout() {},
    addInitScript: async () => {},
    on: (event, callback) => handlers.set(event, callback),
    waitForTimeout: async (ms) => advance(ms),
    close: async () => {
      closed++;
    },
  };
  const context = {
    exposeBinding: async () => {},
    close: async () => {
      closed++;
    },
  };
  const globals = {
    Cesium: {
      GraphicsContext: {
        registry: {
          all: new Map([["one", { id: "one", rendererType: renderer }]]),
        },
      },
    },
    __sandcastleInstances: [{ scene: { frameState: { frameNumber } } }],
    __sandcastleSmokeReady: ready,
  };
  const frame = {
    evaluate: (fn) => vm.runInNewContext("(" + fn.toString() + ")()", globals),
    $: async () => null,
  };
  const run = vm.runInNewContext(
    mutate(source.slice(start, end)) + "\nrunSweepDemoBody;",
    {
      URL,
      path,
      BASE: "http://localhost:8096",
      SANDCASTLE2_BUCKET_BASE: "http://localhost:8097",
      SWEEP_OUTPUT_DIR: "unused",
      NAV_TIMEOUT_MS: 1000,
      SETTLE_MS: settle,
      EVALUATE_TIMEOUT_MS: 20,
      computeSandcastle2Origins,
      OriginRewriteRefusal,
      createGuardedPage: async () => page,
      openSandcastle2Url: async () => ({ bucketFrame: frame }),
      attachConsoleErrorGate: () => [],
      collectGateErrors: async () => ({ errors: [], deviceLost: null }),
      SUPPRESSED_CONSOLE: [],
      isExternalResourceFailure: () => false,
      errorGateInit: () => {},
      // Every free name runSweepDemoBody reads must be listed here; the
      // watchdog spec's two runSweepDemoBody harnesses keep lists of their own.
      installSweepFrameHeartbeat: () => {},
      isNoViewerId: () => false,
      buildSandcastle2Url,
      EVALUATE_TIMEOUT,
      evaluateFrameGate,
      evaluateRendererGate,
      evaluateWithDeadline,
      readRendererStateInPage,
    },
  );
  const result = await run(
    { newContext: async () => context },
    "late-fault",
    { renderer: "webgpu" },
    { lastFrameNumber: null },
  );
  return { result, advance, emitted: () => emitted, closed };
}

async function assertLateFaultIsNotPass(settle, mutate) {
  const fixture = await runStub({ settle, mutate });
  assert.equal(
    fixture.emitted(),
    0,
    "the fault is beyond the complete observation window",
  );
  assert.equal(
    fixture.result.ok,
    false,
    "quiet observation does not prove demo completion",
  );
  assert.equal(fixture.result.outcome, "FAIL");
  assert.match(fixture.result.errors[0], /INCONCLUSIVE/);
  assert.equal(fixture.closed, 2);
  fixture.advance(1001);
  assert.equal(fixture.emitted(), 1, "the stub really has a delayed failure");
}

for (const settle of [40, 80]) {
  test(
    "a fault after the " + settle + "ms settle window cannot earn PASS",
    () => assertLateFaultIsNotPass(settle),
  );
}

test("the late-fault assertion rejects the old quiet-window verdict", async () => {
  await assert.rejects(
    assertLateFaultIsNotPass(40, (text) => {
      const anchor = 'return ready === true ? "PASS" : "INCONCLUSIVE";';
      assert.equal(text.split(anchor).length - 1, 1);
      return text.replace(anchor, 'return "PASS";');
    }),
    /quiet observation does not prove demo completion/,
  );
});

test("a declared completion predicate and healthy gates can earn PASS", async () => {
  let called = 0;
  const { result } = await runStub({
    ready: async () => {
      called++;
      return true;
    },
  });
  assert.equal(called, 1);
  assert.equal(result.outcome, "PASS");
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result), [
    "id",
    "url",
    "outcome",
    "ok",
    "timedOut",
    "expectNoViewer",
    "rendererGate",
    "frameGate",
    "errors",
    "suppressedCount",
    "pngPath",
  ]);
});

test("a false completion predicate is inconclusive", async () => {
  const { result } = await runStub({ ready: () => false });
  assert.equal(result.outcome, "FAIL");
  assert.match(result.errors[0], /INCONCLUSIVE/);
});

test("a boolean flag is not a demo completion predicate", async () => {
  const { result } = await runStub({ ready: true });
  assert.equal(result.outcome, "FAIL");
  assert.match(result.errors[0], /INCONCLUSIVE/);
});

test("a declared predicate that throws is a failure", async () => {
  const { result } = await runStub({
    ready: () => {
      throw new Error("completion failed");
    },
  });
  assert.equal(result.outcome, "FAIL");
  assert.match(result.errors[0], /completion failed/);
});

test("a declared predicate that never settles is a timeout", async () => {
  const { result } = await runStub({ ready: () => new Promise(() => {}) });
  assert.equal(result.outcome, "TIMEOUT");
  assert.equal(result.timedOut, true);
});

test("completion evidence cannot override a wrong backend or stopped frame loop", async () => {
  for (const options of [{ renderer: "webgl" }, { frameNumber: 0 }]) {
    const { result } = await runStub({ ...options, ready: () => true });
    assert.equal(result.outcome, "FAIL");
    assert.equal(result.ok, false);
  }
});

// Readiness declarations. A demo can earn PASS only once it declares
// `__sandcastleSmokeReady`, so the gallery demos that do not declare it are the
// floor of the sweep's INCONCLUSIVE count. The baseline lists them, and the list
// may only shrink: a demo outside it must declare, and a demo that declares must
// leave it. A declaration counts only as a top-level statement of the demo's own
// code, so it runs only after every statement above it has completed.

const GALLERY_DIR = new URL(
  "../../packages/sandcastle/gallery/",
  import.meta.url,
);
const READINESS_BASELINE = new URL(
  "./sandcastle2-readiness-baseline.json",
  import.meta.url,
);
const DECLARATION = /^globalThis\.__sandcastleSmokeReady\s*=/m;

function declaresReadiness(source) {
  return DECLARATION.test(stripJsSourceComments(source));
}

function readinessRatchet(demos, baseline) {
  const ids = new Set(demos.map((demo) => demo.id));
  const listed = new Set(baseline);
  const undeclared = demos
    .filter((demo) => !declaresReadiness(demo.source))
    .map((demo) => demo.id);
  return {
    undeclared,
    unlisted: undeclared.filter((id) => !listed.has(id)),
    stale: baseline.filter((id) => !ids.has(id) || !undeclared.includes(id)),
    duplicated: baseline.filter((id, index) => baseline.indexOf(id) !== index),
  };
}

function assertRatchetHolds(result) {
  assert.deepEqual(
    result.unlisted,
    [],
    "a gallery demo that does not declare __sandcastleSmokeReady is not in the readiness baseline",
  );
  assert.deepEqual(
    result.stale,
    [],
    "the readiness baseline lists a demo that declares __sandcastleSmokeReady or no longer exists",
  );
  assert.deepEqual(
    result.duplicated,
    [],
    "the readiness baseline lists a demo twice",
  );
}

function galleryDemos() {
  return enumerateGalleryIds(fileURLToPath(GALLERY_DIR)).map((id) => ({
    id,
    source: fs.readFileSync(new URL(`${id}/main.js`, GALLERY_DIR), "utf8"),
  }));
}

function readReadinessBaseline() {
  return JSON.parse(fs.readFileSync(READINESS_BASELINE, "utf8"));
}

test("readiness ratchet: the gallery demos that cannot earn PASS are exactly the baseline", () => {
  const baseline = readReadinessBaseline();
  const familyIds = Object.values(baseline.families).flat();
  assertRatchetHolds(readinessRatchet(galleryDemos(), baseline.undeclared));
  for (const id of familyIds) {
    assert.ok(
      !baseline.undeclared.includes(id),
      `${id} is both undeclared and in a readiness family`,
    );
  }
});

test("readiness ratchet: a new demo that never declares readiness turns it red", () => {
  const demos = [
    {
      id: "declares",
      source: "globalThis.__sandcastleSmokeReady = () => true;\n",
    },
    { id: "never-declares", source: "const viewer = {};\n" },
    {
      id: "comment-only",
      source: "// globalThis.__sandcastleSmokeReady = () => true;\n",
    },
    {
      id: "in-a-callback",
      source:
        "on(() => {\n  globalThis.__sandcastleSmokeReady = () => true;\n});\n",
    },
  ];
  const quiet = ["never-declares", "comment-only", "in-a-callback"];
  assert.deepEqual(readinessRatchet(demos, []).unlisted, quiet);
  assert.throws(
    () => assertRatchetHolds(readinessRatchet(demos, [])),
    /not in the readiness baseline/,
  );
  assertRatchetHolds(readinessRatchet(demos, quiet));
  assert.throws(
    () => assertRatchetHolds(readinessRatchet(demos, [...quiet, "declares"])),
    /lists a demo that declares/,
  );
  assert.throws(
    () =>
      assertRatchetHolds(readinessRatchet(demos, [...quiet, "removed-demo"])),
    /no longer exists/,
  );
});

// The adversarial stub demo: each variant is demo code that never leaves a
// readable declaration behind. It runs as the demo frame's own code, and the
// sweep's verdict function scores the frame it leaves.
function declaredByDemo(source, bindings) {
  const frame = vm.createContext({ ...bindings });
  vm.runInContext(source, frame);
  return frame.__sandcastleSmokeReady;
}

const loadedViewer = {
  scene: { globe: { tilesLoaded: true } },
  dataSourceDisplay: { ready: true },
  entities: { add: (entity) => entity },
};

const NEVER_DECLARES = [
  'viewer.entities.add({ name: "box" });\n',
  "// globalThis.__sandcastleSmokeReady = () => true;\n",
  "globalThis.__sandcastleSmokeReadyLater = () => true;\n",
  "const later = () => {\n  globalThis.__sandcastleSmokeReady = () => true;\n};\n",
];

for (const settle of [40, 80]) {
  test(`a stub demo that never declares readiness stays INCONCLUSIVE at a ${settle}ms settle`, async () => {
    for (const source of NEVER_DECLARES) {
      const { result } = await runStub({
        settle,
        ready: declaredByDemo(source, { viewer: loadedViewer }),
      });
      assert.equal(
        result.ok,
        false,
        `a demo that never declares readiness earned PASS: ${source}`,
      );
      assert.equal(result.outcome, "FAIL");
      assert.match(result.errors[0], /^INCONCLUSIVE/);
    }
  });
}

// Each readiness family's declaration is run against stand-ins for the public
// objects it reads, in every state where the demo is still loading (each must
// stay INCONCLUSIVE) and in the loaded state (PASS).
const FAMILY_STATES = {
  "globe-entities": {
    loading: [
      [false, true],
      [true, false],
      [false, false],
    ].map(([tilesLoaded, ready]) => ({
      label: `globe.tilesLoaded=${tilesLoaded}, dataSourceDisplay.ready=${ready}`,
      bindings: {
        viewer: {
          scene: { globe: { tilesLoaded } },
          dataSourceDisplay: { ready },
        },
      },
    })),
    loaded: { bindings: { viewer: loadedViewer } },
  },
};

function declarationOf(id) {
  const source = stripJsSourceComments(
    fs.readFileSync(new URL(`${id}/main.js`, GALLERY_DIR), "utf8"),
  );
  const start = source.search(DECLARATION);
  assert.ok(start >= 0, `${id} does not declare __sandcastleSmokeReady`);
  const end = source.indexOf(";", start);
  return source.slice(start, end + 1);
}

test("readiness families: every member's predicate reads live loading state", async () => {
  const { families } = readReadinessBaseline();
  for (const [family, ids] of Object.entries(families)) {
    const states = FAMILY_STATES[family];
    assert.ok(states, `no loading states for the readiness family ${family}`);
    for (const id of ids) {
      const declaration = declarationOf(id);
      for (const settle of [40, 80]) {
        for (const { label, bindings } of states.loading) {
          const { result } = await runStub({
            settle,
            ready: declaredByDemo(declaration, bindings),
          });
          assert.equal(
            result.ok,
            false,
            `${id} reported ready while still loading (${label})`,
          );
          assert.match(result.errors[0], /^INCONCLUSIVE/);
        }
        const { result } = await runStub({
          settle,
          ready: declaredByDemo(declaration, states.loaded.bindings),
        });
        assert.equal(result.outcome, "PASS", `${id} never reported ready`);
      }
    }
  }
});
