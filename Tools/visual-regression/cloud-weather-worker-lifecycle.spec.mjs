// @purpose Actual provider leases and Core TaskProcessor/worker-envelope drain behavior.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  flush,
  lifecycleFixture,
  loadLifecycleApi,
  tinyField,
} from "./cloud-weather-worker-lifecycle-support.mjs";

Error.stackTraceLimit = 0;

async function assertTwoOwnedProviders(f) {
  const first = f.state(),
    second = f.state();
  const task = f.pack();
  await flush();
  assert.equal(f.workers.length, 1);
  await f.workers[0].deliver();
  assert((await task).bytes.byteLength > 0);
  assert.equal(
    f.workers[0].terminations,
    0,
    "active owners retain one shared worker",
  );
  first.destroy();
  first.destroy();
  assert.equal(
    f.workers[0].terminations,
    0,
    "destroying one viewer must not kill a survivor's shared worker",
  );
  await f.pump(second.provider);
  assert.equal(f.workers.length, 1);
  second.destroy();
  second.destroy();
  assert.equal(
    f.workers[0].terminations,
    1,
    "the last idle owner retires exactly once",
  );
}

test("two actual owned providers share one worker and the last idle owner retires it", async (t) => {
  await assertTwoOwnedProviders(await lifecycleFixture(t));
});

test("destroying borrowed viewers does not end an external provider's worker lifetime", async (t) => {
  const f = await lifecycleFixture(t),
    external = f.provider();
  const first = f.state(external),
    second = f.state(external);
  await f.pump(external);
  assert.equal(f.workers.length, 1);
  first.destroy();
  second.destroy();
  assert.equal(f.workers[0].terminations, 0);
  external.refresh();
  const publication = await f.pump(external);
  assert(publication.current.bytes.byteLength > 0);
  assert.equal(f.workers.length, 1);
  external.setSource(null);
  assert.equal(f.workers[0].terminations, 1);
});

async function assertManagedPrefetch(f) {
  const state = f.state();
  const provider = state.provider;
  try {
    const request = state.prefetchPublication;
    request(4, 3, () => true);
    request(4, 3, () => true);
    assert.equal(
      provider.isPreparing,
      false,
      "no provider work in the calling render",
    );
    await flush();
    assert.equal(
      provider.isPreparing,
      true,
      "the first eligible request starts the real provider",
    );
    assert.equal(f.workers.length, 1);
    assert.equal(f.workers[0].queue.length, 1, "one shared source fetch");
    const publication = await f.pump(provider);
    assert.equal(
      provider.getPackedPublication(4, 3).current,
      publication.current,
    );
  } finally {
    state.destroy();
  }
}

test("the first managed weather request starts once after the render", async (t) => {
  await assertManagedPrefetch(await lifecycleFixture(t));
});

test("stale and borrowed weather owners do no prefetch work", async (t) => {
  const f = await lifecycleFixture(t);
  const stale = f.state();
  stale.prefetchPublication(4, 3, () => false);
  const retired = f.state();
  retired.prefetchPublication(4, 3, () => true);
  retired.destroy();
  const external = f.provider();
  const borrowed = f.state(external);
  assert.equal(borrowed.prefetchPublication, undefined);
  await flush();
  assert.equal(f.workers.length, 0);
  borrowed.destroy();
  external.setSource(null);
  stale.destroy();
});

const SCENE_TIME = new Date("2026-01-01T00:00:00Z");
function sceneFrame(f) {
  return { time: f.api.JulianDate.fromDate(SCENE_TIME), afterRender: [] };
}
// A source whose fetches are counted, so a row observes whether the prefetch
// started provider work.
function countedSource(fail = false) {
  const source = {
    fetches: 0,
    async fetchField() {
      source.fetches++;
      if (fail) throw new Error("injected source failure");
      return tinyField();
    },
  };
  return source;
}

// Each row is the one case in which its check alone stands between the request
// and the wrong outcome.
const PREFETCH_STATE_ROWS = [
  [
    "a stale render leaves the hook armed and the next eligible request starts the provider once",
    async (f, name) => {
      const state = f.state();
      const source = countedSource();
      state.provider.setSource(source);
      const hook = state.prefetchPublication;
      hook(4, 3, () => false);
      await flush();
      assert.equal(source.fetches, 0, name + ": a stale render starts nothing");
      assert.equal(state.prefetchPublication, hook, name + ": still armed");
      hook(4, 3, () => true);
      hook(4, 3, () => true);
      await flush();
      assert.equal(source.fetches, 1, name + ": one start");
      assert.equal(state.prefetchPublication, undefined, name + ": withdrawn");
      hook(4, 3, () => true);
      await flush();
      assert.equal(
        source.fetches,
        1,
        name + ": a started request is not repeated",
      );
      state.destroy();
    },
  ],
  [
    "a request queued before the owner was replaced leaves the new owner's hook armed",
    async (f, name) => {
      const state = f.state();
      const first = state.provider;
      state.prefetchPublication(4, 3, () => true);
      state.update(
        {
          cloudWeatherMap: true,
          cloudWeatherWorkers: true,
          cloudWeatherSeed: 2,
        },
        sceneFrame(f),
      );
      const next = state.prefetchPublication;
      assert.notEqual(state.provider, first, name);
      await flush();
      assert.equal(state.prefetchPublication, next, name + ": new hook armed");
      const source = countedSource();
      state.provider.setSource(source);
      next(4, 3, () => true);
      await flush();
      assert.equal(source.fetches, 1, name + ": the new owner starts");
      assert.equal(first.isPreparing, false, name + ": the old owner does not");
      state.destroy();
    },
  ],
  [
    "the weather map off withdraws the hook",
    async (f, name) => {
      const state = f.state();
      state.update({ cloudWeatherMap: false }, sceneFrame(f));
      assert.equal(state.prefetchPublication, undefined, name);
      state.destroy();
    },
  ],
  [
    "an external provider withdraws the hook",
    async (f, name) => {
      const state = f.state();
      const external = f.provider();
      state.update(
        { cloudWeatherMap: true, weatherProvider: external },
        sceneFrame(f),
      );
      assert.equal(state.prefetchPublication, undefined, name);
      state.destroy();
      external.setSource(null);
    },
  ],
  [
    "destroy withdraws the hook",
    async (f, name) => {
      const state = f.state();
      state.destroy();
      assert.equal(state.prefetchPublication, undefined, name);
    },
  ],
  [
    "a provider already preparing starts no second fetch",
    async (f, name) => {
      const state = f.state();
      const provider = state.provider;
      const source = countedSource();
      provider.setSource(source);
      provider.getPackedPublication(4, 3);
      assert.equal(
        provider.isPreparing,
        true,
        name + ": the render started it",
      );
      state.prefetchPublication(4, 3, () => true);
      await flush();
      assert.equal(source.fetches, 1, name + ": one fetch");
      state.destroy();
    },
  ],
  [
    "a provider that already holds data is left to the render path",
    async (f, name) => {
      const state = f.state();
      const provider = state.provider;
      const source = countedSource();
      provider.setSource(source);
      await f.pump(provider);
      provider.tickSceneTime(SCENE_TIME.getTime() + 3600000);
      const fetches = source.fetches;
      state.prefetchPublication(4, 3, () => true);
      await flush();
      assert.equal(source.fetches, fetches, name + ": no slice fetch");
      state.destroy();
    },
  ],
  [
    "a provider whose fetch failed is not retried by the prefetch",
    async (f, name) => {
      const state = f.state();
      const provider = state.provider;
      const source = countedSource(true);
      provider.setSource(source);
      provider.getPackedPublication(4, 3);
      await flush();
      assert.ok(provider.lastError, name + ": the render path failed");
      state.prefetchPublication(4, 3, () => true);
      await flush();
      assert.equal(source.fetches, 1, name + ": no retry");
      state.destroy();
    },
  ],
];

test("the managed weather prefetch asks again after a stale check and never starts withdrawn, filled or failed work", async (t) => {
  const f = await lifecycleFixture(t);
  for (const [name, run] of PREFETCH_STATE_ROWS) await run(f, name);
});

async function assertInFlightDrain(f) {
  const state = f.state(),
    provider = state.provider;
  provider.getPackedPublication(4, 3);
  await flush();
  assert.equal(f.workers.length, 1);
  const worker = f.workers[0];
  assert.equal(worker.queue.length, 1);
  state.destroy();
  const version = provider.version;
  assert.equal(
    worker.terminations,
    0,
    "last release must not strand the admitted Core TaskProcessor promise",
  );
  await worker.deliver();
  await flush();
  assert.equal(
    worker.terminations,
    1,
    "the settled reply drains the final worker lease",
  );
  assert.equal(
    provider.isPreparing,
    false,
    "the real provider await/finally settled",
  );
  assert.equal(
    provider.getPackedPublication(4, 3),
    null,
    "late results cannot publish a destroyed owned provider",
  );
  assert.equal(
    provider.version,
    version,
    "stale reply cannot publish a new generation",
  );
}

test("last release drains admitted replies before terminate and never republishes a destroyed provider", async (t) => {
  await assertInFlightDrain(await lifecycleFixture(t));
});

test("rapid re-retain keeps a newly owned generation alive while an old reply drains", async (t) => {
  const f = await lifecycleFixture(t),
    old = f.provider();
  old.getPackedPublication(4, 3);
  await flush();
  const worker = f.workers[0];
  old.setSource(null);
  const current = f.provider();
  await worker.deliver();
  await flush();
  assert.equal(worker.terminations, 0);
  assert.equal(old.getPackedPublication(4, 3), null);
  assert((await f.pump(current)).current.bytes.byteLength > 0);
  assert.equal(f.workers.length, 1);
  current.useWorkers = false;
  assert.equal(worker.terminations, 1);
});

test("healthy ownership re-creates lazily after the previous processor closes", async (t) => {
  const f = await lifecycleFixture(t),
    first = f.provider();
  const old = await f.pump(first),
    bytes = old.current.bytes.slice();
  first.setSource(null);
  assert.equal(f.workers[0].terminations, 1);
  const second = f.provider();
  assert.equal(
    f.workers.length,
    1,
    "retaining alone does not create a native worker",
  );
  await f.pump(second);
  assert.equal(f.workers.length, 2);
  assert.equal(f.workers[0].terminations, 1);
  assert.deepEqual(
    old.current.bytes,
    bytes,
    "closing the native worker never detaches published output",
  );
  second.setSource(null);
  assert.equal(f.workers[1].terminations, 1);
});

test("real Core admission remains bounded at one and busy fallback cannot retire the admitted job", async (t) => {
  const f = await lifecycleFixture(t),
    provider = f.provider();
  const first = f.pack();
  await flush();
  assert.equal(await f.pack(), undefined);
  assert.equal(f.workers.length, 1);
  assert.equal(f.workers[0].queue.length, 1);
  assert.equal(f.workers[0].terminations, 0);
  await f.workers[0].deliver();
  await first;
  assert.equal(f.workers[0].terminations, 0);
  provider.useWorkers = false;
  assert.equal(f.workers[0].terminations, 1);
});

async function assertStickyFailure(f) {
  const provider = f.provider(),
    pending = f.pack();
  await flush();
  f.workers[0].fail();
  assert.equal(
    await pending,
    undefined,
    "actual Core error settles through the cooperative fallback channel",
  );
  assert.equal(f.workers[0].terminations, 1);
  assert.equal(f.errors.length, 1);
  assert.equal(f.warnings.length, 1);
  const later = f.pack();
  await flush();
  assert.equal(f.workers.length, 1, "the existing error policy remains sticky");
  assert.equal(await later, undefined);
  provider.setSource(null);
  const next = f.provider();
  assert(
    (await f.pump(next)).current.bytes.byteLength > 0,
    "a later owner still has cooperative weather",
  );
  assert.equal(f.workers.length, 1);
  next.setSource(null);
  assert.equal(f.workers[0].terminations, 1);
}

test("worker error settles the real task, closes once and preserves sticky cooperative fallback", async (t) => {
  await assertStickyFailure(await lifecycleFixture(t));
});

test("no opt-in or no native Worker creates zero workers", async (t) => {
  const f = await lifecycleFixture(t);
  const provider = new f.api.WeatherProvider({
    fetchField: async () => ({
      gridWidth: 2,
      gridHeight: 2,
      coverage: new Float32Array(4).fill(0.5),
      bounds: {
        west: -Math.PI,
        east: Math.PI,
        south: -Math.PI / 2,
        north: Math.PI / 2,
      },
    }),
  });
  await f.pump(provider);
  assert.equal(f.workers.length, 0);
  delete globalThis.Worker;
  const unavailable = f.provider();
  await f.pump(unavailable);
  unavailable.setSource(null);
  assert.equal(f.workers.length, 0);
});

async function assertIdempotentOwnership(f) {
  const provider = f.provider();
  for (let i = 0; i < 12; i++) provider.useWorkers = true;
  const task = f.pack();
  await flush();
  await f.workers[0].deliver();
  await task;
  provider.useWorkers = false;
  provider.useWorkers = false;
  assert.equal(
    f.workers[0].terminations,
    1,
    "repeated policy updates own exactly one provider lease",
  );
  const a = f.api.retainWeatherWorker(),
    b = f.api.retainWeatherWorker();
  const next = f.pack();
  await flush();
  await f.workers[1].deliver();
  await next;
  a();
  a();
  assert.equal(
    f.workers[1].terminations,
    0,
    "double release cannot close another owner's lease",
  );
  b();
  b();
  assert.equal(f.workers[1].terminations, 1);
}

test("provider policy and explicit leases are idempotent and standalone work has task-scoped lifetime", async (t) => {
  const f = await lifecycleFixture(t);
  await assertIdempotentOwnership(f);
  const standalone = f.pack();
  await flush();
  const worker = f.workers.at(-1);
  assert.equal(worker.terminations, 0);
  await worker.deliver();
  assert((await standalone).bytes.byteLength > 0);
  assert.equal(worker.terminations, 1);
});

test("unknown real helper imports fail the census before behavior can be substituted", async () => {
  const before = 'import TaskProcessor from "../../Core/TaskProcessor.js";';
  for (const added of [
    'import { validPackedWeatherCloudMaterial } from "./WeatherCloudMaterialCodec.js";',
    'import "./WeatherCloudMaterialCodec.js";',
  ]) {
    await assert.rejects(
      () =>
        loadLifecycleApi([
          {
            file: "Scene/Weather/WeatherTaskProcessor.ts",
            before,
            after: before + "\n" + added,
          },
        ]),
      /fail-closed real import census/,
    );
  }
});

const mutants = [
  [
    "unreachable managed publication request",
    "Scene/CloudWeatherState.js",
    "owned.getPackedPublication(width, height);",
    "if (false) owned.getPackedPublication(width, height);",
    assertManagedPrefetch,
  ],
  [
    "unreachable provider admission",
    "Scene/Weather/WeatherProvider.ts",
    "this._useWorkers = value === true;\n    this._syncWorkerOwner();",
    "this._useWorkers = value === true;\n    if (false) this._syncWorkerOwner();",
    assertTwoOwnedProviders,
  ],
  [
    "unreachable source release",
    "Scene/Weather/WeatherProvider.ts",
    "this._source = source;\n    this._syncWorkerOwner();",
    "this._source = source;\n    if (false) this._syncWorkerOwner();",
    assertTwoOwnedProviders,
  ],
  [
    "unreachable last release",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "owners--;\n    retireIdleProcessor();",
    "owners--;\n    if (false) retireIdleProcessor();",
    assertTwoOwnedProviders,
  ],
  [
    "closing another owner",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "owners !== 0 || inFlight !== 0 || !processor",
    "false || inFlight !== 0 || !processor",
    assertTwoOwnedProviders,
  ],
  [
    "ignoring admitted tasks",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "owners !== 0 || inFlight !== 0 || !processor",
    "owners !== 0 || false || !processor",
    assertInFlightDrain,
  ],
  [
    "unreachable reply retirement",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "      inFlight--;\n    }\n    retireIdleProcessor();",
    "      inFlight--;\n    }\n    if (false) retireIdleProcessor();",
    assertInFlightDrain,
  ],
  [
    "unreachable task accounting",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "      inFlight++;",
    "      if (false) inFlight++;",
    assertInFlightDrain,
  ],
  [
    "non-idempotent explicit release",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "if (!retained)",
    "if (false && !retained)",
    assertIdempotentOwnership,
  ],
  [
    "duplicate provider leases",
    "Scene/Weather/WeatherProvider.ts",
    "this._releaseWorker ??= retainWeatherWorker();",
    "this._releaseWorker = retainWeatherWorker();",
    assertIdempotentOwnership,
  ],
  [
    "unreachable error latch",
    "Scene/Weather/WeatherTaskProcessor.ts",
    "unavailable = true;",
    "if (false) unavailable = true;",
    assertStickyFailure,
  ],
];
for (const [name, file, before, after, verify] of mutants) {
  test("production inertness: " + name, async (t) => {
    const f = await lifecycleFixture(t, [{ file, before, after }]);
    await assert.rejects(() => verify(f), assert.AssertionError);
  });
}

test("owner accounting fails safely at its integer bound and rejects an unreachable bound guard", async (t) => {
  const f = await lifecycleFixture(t, [
    {
      file: "Scene/Weather/WeatherTaskProcessor.ts",
      before: "let owners = 0;",
      after: "let owners = Number.MAX_SAFE_INTEGER;",
    },
  ]);
  assert.throws(() => f.api.retainWeatherWorker(), RangeError);
  assert.equal(f.workers.length, 0);
  const mutant = await loadLifecycleApi([
    {
      file: "Scene/Weather/WeatherTaskProcessor.ts",
      before: "let owners = 0;",
      after: "let owners = Number.MAX_SAFE_INTEGER;",
    },
    {
      file: "Scene/Weather/WeatherTaskProcessor.ts",
      before: "if (owners >= Number.MAX_SAFE_INTEGER)",
      after: "if (false && owners >= Number.MAX_SAFE_INTEGER)",
    },
  ]);
  assert.throws(
    () => assert.throws(() => mutant.api.retainWeatherWorker(), RangeError),
    assert.AssertionError,
  );
});
