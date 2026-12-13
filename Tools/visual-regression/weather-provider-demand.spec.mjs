import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();
const { WeatherProvider } =
  await import("../../packages/engine/Source/Scene/Weather/WeatherProvider.ts");
const { packWeatherFieldDetailed } =
  await import("../../packages/engine/Source/Scene/Weather/WeatherTexPacker.ts");

const { default: TaskProcessor } =
  await import("../../packages/engine/Source/Core/TaskProcessor.js");
const { SynopticWeatherSource } =
  await import("../../packages/engine/Source/Scene/Weather/SynopticWeatherSource.ts");

const time = Date.UTC(2026, 0, 1);
const west = -Math.PI / 2;
const east = Math.PI / 2;

function field(date = time, wetCode = 73) {
  return {
    source: "stations",
    validTime: new Date(date).toISOString(),
    gridWidth: 2,
    gridHeight: 1,
    registration: "cell",
    bounds: {
      west: -Math.PI,
      east: Math.PI,
      north: Math.PI / 2,
      south: -Math.PI / 2,
    },
    coverage: new Float32Array([0.125, 0.875]),
    ww: new Float32Array([0, wetCode]),
    visibilityKm: 4,
  };
}

function open(t, fetchField, fetchPackedParent) {
  const source = {
    getCapabilities: () => ({
      id: "stations",
      label: "Stations",
      supportsTime: true,
    }),
    fetchField,
    fetchPackedParent,
  };
  const provider = new WeatherProvider(source);
  t.after(() => {
    provider.useWorkers = false;
    provider.setSource(null);
  });
  provider.useWorkers = true;
  provider.setQuantizeHours(0);
  provider.setTimeMode("scene");
  provider.tickSceneTime(time);
  return provider;
}

// Both admission and publication notify consumers through the provider event.
async function whenAvailable(provider, read) {
  for (;;) {
    const changed = Promise.withResolvers();
    const remove = provider.changed.addEventListener(changed.resolve);
    try {
      const result = read();
      if (result) return result;
      if (provider.lastError) throw Error(provider.lastError);
      await changed.promise;
    } finally {
      remove();
    }
  }
}

function local(provider, longitude) {
  return provider.getPresentWeatherAt(longitude, 0);
}

function assertLocalOnly(provider) {
  assert.equal(provider.hasData, false);
  assert.equal(provider.currentScenePublication, undefined);
  assert.equal(provider.getPackStats(), null);
  assert.equal(provider.getEnvironmentalTensors(), null);
  assert.equal(provider.getFlowField(), undefined);
}

test("two observing views share native weather; a later cloud packs the original field at the requested size", async (t) => {
  const raw = field();
  const expected = packWeatherFieldDetailed(raw, 12, 6);
  const requests = [];
  const pending = Promise.withResolvers();
  const provider = open(t, (request) => {
    requests.push(request);
    return pending.promise;
  });
  assert.equal(local(provider, east), null);
  assert.equal(local(provider, west), null);
  pending.resolve(raw);
  const wet = await whenAvailable(provider, () => local(provider, east));
  assert.deepEqual(wet, { ww: 73, visibilityKm: 4 });
  assert.deepEqual(local(provider, west), { ww: 0, visibilityKm: 4 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].useWorkers, true);
  assertLocalOnly(provider);
  raw.ww.fill(95);
  raw.coverage.fill(0);
  const publication = await whenAvailable(provider, () =>
    provider.getPackedPublication(12, 6),
  );
  assert.equal(publication.current.width, 12);
  assert.equal(publication.current.height, 6);
  assert.deepEqual(publication.current.bytes, expected.bytes);
  assert.equal(requests.length, 1);
  assert.equal(local(provider, east).ww, 73);
});

test("local weather with typed clouds enabled and base-only clouds both leave optional material planes unread", async (t) => {
  const raw = field();
  raw.layers = [1, 4, 8].map((type) => ({
    coverage: raw.coverage.slice(),
    type: new Float32Array(2).fill(type),
    baseMeters: new Float32Array(2).fill(1000),
    topMeters: new Float32Array(2).fill(2000),
  }));
  const reads = [];
  for (const part of [raw, ...raw.layers]) {
    for (const property of ["material", "opticalDepth"]) {
      Object.defineProperty(part, property, {
        enumerable: true,
        get() {
          reads.push(property);
          return undefined;
        },
      });
    }
  }
  const provider = open(t, async () => raw);
  provider.typedMaterials = true;
  await whenAvailable(provider, () => local(provider, east));
  assertLocalOnly(provider);
  assert.deepEqual(reads, []);
  provider.typedMaterials = false;
  const publication = await whenAvailable(provider, () =>
    provider.getPackedPublication(8, 4),
  );
  assert.ok(publication.current.layers);
  assert.equal(publication.current.material, undefined);
  assert.deepEqual(reads, []);
});

for (const first of ["local", "cloud"]) {
  test(`the real Synoptic source honors worker policy with ${first} demand first`, async (t) => {
    // Record real task admissions at the worker boundary. Returning undefined
    // exercises the production CPU fallback without creating a browser worker.
    const tasks = [];
    t.mock.method(TaskProcessor.prototype, "scheduleTask", ({ kind }) => {
      tasks.push(kind);
    });
    const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const savedWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    Object.defineProperty(globalThis, "window", {
      value: globalThis,
      configurable: true,
    });
    Object.defineProperty(globalThis, "Worker", {
      value: class {},
      configurable: true,
    });
    t.after(() => {
      if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
      else delete globalThis.window;
      if (savedWorker) Object.defineProperty(globalThis, "Worker", savedWorker);
      else delete globalThis.Worker;
    });

    for (const [providerWorkers, requestWorkers] of [
      [true, true],
      [true, false],
      [false, true],
    ]) {
      tasks.length = 0;
      const requests = [];
      const source = new SynopticWeatherSource(19, 8, 4);
      const provider = open(t, (request) => {
        requests.push(request.useWorkers);
        return source.fetchField(request);
      });
      provider.useWorkers = providerWorkers;
      provider.setRequest({ useWorkers: requestWorkers });
      const workers = providerWorkers && requestWorkers;
      if (first === "local") {
        const ready = Promise.withResolvers();
        const remove = provider.changed.addEventListener(ready.resolve);
        try {
          assert.equal(local(provider, east), null);
          await ready.promise;
        } finally {
          remove();
        }
        assert.deepEqual(tasks, workers ? ["synoptic"] : []);
        assertLocalOnly(provider);
      }
      const publication = await whenAvailable(provider, () =>
        provider.getPackedPublication(8, 4),
      );
      assert.equal(publication.current.bytes.length, 128);
      assert.equal(local(provider, east), null);
      assert.deepEqual(requests, [workers]);
      assert.deepEqual(tasks, workers ? ["synoptic", "pack", "flow"] : []);
    }
  });
}

test("a verified packed parent and camera-local weather can arrive independently", async (t) => {
  let fields = 0;
  let parents = 0;
  const received = Promise.withResolvers();
  const parent = Promise.withResolvers();
  const provider = open(
    t,
    async () => {
      fields++;
      return field();
    },
    (request) => {
      parents++;
      received.resolve(request);
      return parent.promise;
    },
  );
  assert.equal(provider.getPackedTexture(8, 4), null);
  const request = await received.promise;
  assert.equal(fields, 0);
  assert.equal(
    (await whenAvailable(provider, () => local(provider, east))).ww,
    73,
  );
  assertLocalOnly(provider);
  const bytes = new Uint8Array(8 * 4 * 4).fill(99);
  parent.resolve({
    encoding: "weather-rgba8-global-cell-v1",
    source: "stations",
    timeMs: request.timeMs,
    width: 8,
    height: 4,
    bytes,
    decodedSha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const publication = await whenAvailable(provider, () =>
    provider.getPackedPublication(8, 4),
  );
  assert.deepEqual(publication.current.bytes, bytes);
  assert.equal(local(provider, west).ww, 0);
  assert.equal(local(provider, east).ww, 73);
  assert.equal(fields, 1);
  assert.equal(parents, 1);
});

test("a delayed source at an older scene date cannot replace the observed weather after a seek", async (t) => {
  const later = time + 3600000;
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const dates = [];
  const provider = open(t, (request) => {
    const date = request.time.getTime();
    dates.push(date);
    if (date === time) {
      started.resolve(request.signal);
      return first.promise;
    }
    return Promise.resolve(field(later, 61));
  });
  assert.equal(local(provider, east), null);
  const obsolete = await started.promise;
  provider.tickSceneTime(later);
  assert.equal(
    (await whenAvailable(provider, () => local(provider, east))).ww,
    61,
  );
  assert.equal(obsolete.aborted, true);
  first.resolve(field(time, 95));
  await setImmediate();
  assert.equal(local(provider, east).ww, 61);
  assert.deepEqual(dates, [time, later]);
  assertLocalOnly(provider);
});
