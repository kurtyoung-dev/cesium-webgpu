import assert from "node:assert/strict";
import test from "node:test";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
enableEngineTsResolution();
const { default: Cartesian3 } =
  await import("../../packages/engine/Source/Core/Cartesian3.js");
const { default: JulianDate } =
  await import("../../packages/engine/Source/Core/JulianDate.js");
const { default: SceneMode } =
  await import("../../packages/engine/Source/Scene/SceneMode.js");
const { releaseViewFeatureResources } =
  await import("../../packages/engine/Source/Scene/ViewFeatureResources.js");
const { default: FeatureRendererKey } =
  await import("../../packages/engine/Source/Renderer/FeatureRendererKey.js");
const {
  updateWeatherParticles,
  renderWeatherParticles,
  releaseWeatherView,
  destroyWeatherResources,
} =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUWeatherRenderer.ts");
globalThis.GPUBufferUsage = {
  STORAGE: 128,
  COPY_DST: 8,
  UNIFORM: 64,
  VERTEX: 32,
};
const epoch = JulianDate.fromIso8601("2025-06-15T18:07:35Z");
const at = (seconds) => JulianDate.addSeconds(epoch, seconds, new JulianDate());
function camera(lon = 0, lat = 0, height = 100) {
  return { positionWC: Cartesian3.fromDegrees(lon, lat, height) };
}
function fixture() {
  const writes = [],
    buffers = [],
    passes = [],
    draws = [];
  const identity = Array.from({ length: 16 }, (_, i) => (i % 5 === 0 ? 1 : 0));
  const encoder = {
    beginComputePass() {
      const pass = {};
      passes.push(pass);
      return {
        setPipeline(p) {
          pass.entry = p.compute.entryPoint;
        },
        setBindGroup() {},
        dispatchWorkgroups(n) {
          pass.groups = n;
        },
        end() {},
      };
    },
    finish() {
      return {};
    },
  };
  const device = {
    queue: {
      writeBuffer(buffer, _offset, data) {
        writes.push({ buffer, data: [...data] });
      },
      submit() {},
    },
    createBuffer(desc) {
      const buffer = {
        ...desc,
        destroyed: 0,
        destroy() {
          this.destroyed++;
        },
      };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroup: (d) => d,
    createBindGroupLayout: (d) => d,
    createPipelineLayout: (d) => d,
    createShaderModule: (d) => d,
    createComputePipeline: (d) => d,
    createRenderPipeline: (d) => d,
    createCommandEncoder: () => encoder,
  };
  const ctx = {
    _device: device,
    _currentCommandEncoder: encoder,
    uniformState: {
      viewProjectionRelativeToEye: identity,
      modelViewProjectionRelativeToEye: Array(16).fill(7),
    },
  };
  const view = {},
    frame = { camera: camera(), time: at(0), mode: SceneMode.SCENE3D };
  const config = {
    view,
    enabled: true,
    maxParticles: 257,
    intensity: 0.5,
    groundAltitude: 0,
    windDirection: { x: 3, y: 4, z: 0 },
    windSpeed: 10,
  };
  const renderPass = {
    setPipeline() {},
    setBindGroup(_index, bindings) {
      draws.push(bindings.entries[0].resource.buffer);
    },
    draw() {},
  };
  return {
    ctx,
    config,
    frame,
    writes,
    buffers,
    passes,
    draws,
    encoder,
    update() {
      const before = writes.length;
      updateWeatherParticles(ctx, frame, config);
      return writes.length === before ? undefined : writes.at(-1).data;
    },
    render() {
      return renderWeatherParticles(ctx, frame, config, renderPass);
    },
  };
}
function near(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, i) =>
    assert.ok(Math.abs(v - expected[i]) < 1e-4, `${actual} vs ${expected}`),
  );
}
test("terrain height, gravity and EN wind use the camera tangent frame at Earth longitudes, pole and altitude", () => {
  const f = fixture();
  for (const [lon, lat, height, down, wind, east] of [
    [0, 0, 100, [-1, 0, 0], [0, 0.6, 0.8], [0, 1, 0]],
    [-90, 0, 100, [0, 1, 0], [0.6, 0, 0.8], [1, 0, 0]],
    [90, 0, 1000, [0, -1, 0], [-0.6, 0, 0.8], [-1, 0, 0]],
    [0, 90, 100, [0, 0, -1], [-0.8, 0.6, 0], [0, 1, 0]],
  ]) {
    f.frame.camera = camera(lon, lat, height);
    f.config.groundAltitude = 28;
    const v = f.update();
    near(v.slice(8, 12), [...down, 9.81]);
    near(v.slice(4, 8), [...wind, 10]);
    near(v.slice(24, 27), east);
    near([v[20]], [28 - height]);
    assert.equal(v[27], -1);
  }
  f.frame.mode = SceneMode.COLUMBUS_VIEW;
  f.frame.camera = { positionWC: { x: 300, y: 8123123, z: -1393193 } };
  const v = f.update();
  near(v.slice(8, 11), [-1, 0, 0]);
  near(v.slice(4, 7), [0, 0.6, 0.8]);
  near([v[20]], [-272]);
});
test("held UTC skips work, translates once on motion, and refreshes changed type, terrain, density and spawn volume", () => {
  const f = fixture();
  let v = f.update();
  assert.equal(v[27], -1);
  assert.equal(f.update(), undefined);
  f.frame.camera = camera(0, 0, 105);
  v = f.update();
  near(v.slice(0, 4), [5, 0, 0, 0]);
  assert.equal(v[27], 0);
  assert.equal(f.update(), undefined);
  f.config.groundAltitude = 29;
  assert.equal(f.update()[27], 0);
  for (const [prop, value] of [
    ["type", "snow"],
    ["intensity", 0],
    ["intensity", 0.75],
    ["spawnRadius", 25],
    ["type", "hail"],
  ]) {
    f.config[prop] = value;
    const next = f.update();
    assert.equal(next[27], -1);
    assert.equal(next[3], 0);
  }
  assert.equal(f.update(), undefined);
  assert.equal(f.passes.length, 8);
  assert.ok(
    f.passes.every(
      ({ entry, groups }) => entry === "updateParticles" && groups === 2,
    ),
  );
  assert.deepEqual(
    f.buffers.map(({ label }) => label),
    ["Weather particles", "Weather params UB"],
  );
  assert.equal(f.render(), true);
  assert.equal(f.writes.at(-1).data[0], 1);
  assert.equal(f.writes.at(-1).data[1], 0);
});
test("real Julian dates drive 60 identical ticks at 30/120Hz, bounded seek, no-time hold and explicit delta", () => {
  function trace(rate) {
    const f = fixture(),
      first = f.update(),
      ticks = [];
    for (let i = 1; i <= rate; i++) {
      f.frame.time = at(i / rate);
      const v = f.update();
      if (v) {
        assert.ok(v[27] > 0 && v[27] <= 30);
        near([v[3]], [1 / 60]);
        for (let j = v[27] - 1; j >= 0; j--)
          ticks.push((v[23] - j + 16777216) % 16777216);
      }
    }
    assert.equal(ticks.length, 60);
    assert.equal(ticks[0], (first[23] + 1) % 16777216);
    return ticks;
  }
  assert.deepEqual(trace(30), trace(120));
  const f = fixture();
  f.update();
  f.frame.time = at(-3);
  assert.equal(f.update()[27], -1);
  f.frame.time = at(70000);
  assert.equal(f.update()[27], -1);
  delete f.frame.time;
  assert.equal(f.update()[27], -1);
  assert.equal(f.update(), undefined);
  f.frame.deltaTime = 1 / 120;
  assert.equal(f.update(), undefined);
  assert.equal(f.update()[27], 1);
});
test("disabled and isolated views, scene teardown and rejected encodes preserve owners and pending tick", () => {
  const f = fixture();
  f.config.enabled = false;
  assert.equal(f.update(), undefined);
  assert.equal(f.buffers.length, 0);
  f.config.enabled = true;
  const viewA = f.config.view,
    viewB = {};
  const encode = f.encoder.beginComputePass;
  f.encoder.beginComputePass = () => {
    throw new Error("closed encoder");
  };
  assert.throws(() => f.update(), /closed encoder/);
  f.encoder.beginComputePass = encode;
  assert.equal(f.update()[27], -1);
  f.render();
  const a = f.draws.at(-1);
  f.config.enabled = false;
  const warmBufferCount = f.buffers.length;
  assert.equal(f.update(), undefined);
  f.config.enabled = true;
  assert.equal(f.render(), false);
  assert.equal(f.update()[27], -1);
  assert.equal(f.buffers.length, warmBufferCount);
  f.config.view = viewB;
  assert.equal(f.update()[27], -1);
  f.render();
  const b = f.draws.at(-1);
  assert.notEqual(a, b);
  f.frame.time = at(0.25);
  f.encoder.beginComputePass = () => {
    throw new Error("closed encoder");
  };
  assert.throws(() => f.update(), /closed encoder/);
  f.encoder.beginComputePass = encode;
  assert.equal(f.update()[27], 15);
  f.config.view = viewA;
  f.frame.time = at(0);
  assert.equal(f.update(), undefined);
  f.render();
  assert.equal(f.draws.at(-1), a);
  const errors = [],
    keys = [];
  f.ctx.log = (_level, message) => errors.push(message);
  f.ctx.getFeatureRendererStatus = (key) => {
    keys.push(key);
    if (key === FeatureRendererKey.PROCEDURAL_CLOUDS)
      throw new Error("broken cloud");
    return key === FeatureRendererKey.WEATHER_PARTICLES
      ? {
          kind: "ready",
          renderer: {
            releaseView(view) {
              releaseWeatherView(f.ctx, view);
            },
          },
        }
      : { kind: "cold" };
  };
  releaseViewFeatureResources(viewA, f.ctx);
  assert.deepEqual(keys, [
    FeatureRendererKey.PROCEDURAL_CLOUDS,
    FeatureRendererKey.FFT_OCEAN,
    FeatureRendererKey.WEATHER_PARTICLES,
  ]);
  assert.equal(errors.length, 1);
  assert.equal(a.destroyed, 1);
  assert.equal(b.destroyed, 0);
  assert.equal(f.render(), false);
  f.config.view = viewB;
  assert.equal(f.render(), true);
  destroyWeatherResources(f.ctx);
  assert.equal(b.destroyed, 1);
  destroyWeatherResources(f.ctx);
  assert.equal(b.destroyed, 1);
});

function sharedFixture() {
  const f = fixture(),
    callbacks = new Map();
  f.ctx.enqueueAfterCommandEncoderSubmit = (encoder, cb) => {
    assert.equal(encoder, f.ctx._currentCommandEncoder);
    assert.ok(!callbacks.has(encoder));
    callbacks.set(encoder, cb);
    return true;
  };
  return Object.assign(f, {
    nextEncoder() {
      f.ctx._currentCommandEncoder = { ...f.encoder };
      return f.ctx._currentCommandEncoder;
    },
    settle(encoder, submitted) {
      const cb = callbacks.get(encoder);
      assert.ok(cb);
      callbacks.delete(encoder);
      cb(submitted);
      return cb;
    },
    callbacks,
  });
}
test("exact submission commits the view; abandoned initial, advanced and motion-only dispatches replay unchanged", () => {
  const f = sharedFixture();
  const first = f.update();
  assert.equal(f.render(), true);
  assert.equal(f.update(), undefined);
  assert.equal(f.passes.length, 1);
  f.settle(f.encoder, false);
  assert.equal(f.render(), false);
  let next = f.nextEncoder();
  assert.deepEqual(f.update(), first);
  f.settle(next, true);
  f.nextEncoder();
  assert.equal(f.update(), undefined);
  assert.equal(f.render(), true);
  assert.equal(f.callbacks.size, 0);
  for (const action of ["time", "camera"]) {
    if (action === "time") f.frame.time = at(0.25);
    else f.frame.camera = camera(0, 0, 105);
    const before = f.update();
    assert.equal(before[27], action === "time" ? 15 : 0);
    f.settle(f.ctx._currentCommandEncoder, false);
    assert.equal(f.render(), false);
    next = f.nextEncoder();
    assert.deepEqual(f.update(), before);
    f.settle(next, true);
    f.nextEncoder();
    assert.equal(f.update(), undefined);
    assert.equal(f.render(), true);
  }
  f.frame.camera = { positionWC: { x: NaN, y: 0, z: 0 } };
  assert.equal(f.update(), undefined);
  assert.equal(f.render(), false);
});
test("late disposition cannot change newer storage or restore a released View; refused encoding suppresses stale draws", () => {
  for (const submitted of [false, true]) {
    const f = sharedFixture();
    const old = f.encoder;
    f.update();
    f.render();
    const original = f.draws.at(-1);
    const current = f.nextEncoder();
    assert.equal(f.render(), false);
    assert.equal(f.update()[27], -1);
    f.render();
    const replacement = f.draws.at(-1);
    assert.notEqual(replacement, original);
    f.settle(current, true);
    assert.equal(original.destroyed, 0);
    const late = f.settle(old, submitted);
    late(!submitted);
    assert.equal(original.destroyed, 1);
    assert.equal(replacement.destroyed, 0);
    f.nextEncoder();
    assert.equal(f.update(), undefined);
    assert.equal(f.render(), true);
    const enlist = f.ctx.enqueueAfterCommandEncoderSubmit;
    f.ctx.enqueueAfterCommandEncoderSubmit = () => false;
    f.frame.time = at(0.25);
    assert.equal(f.update(), undefined);
    assert.equal(f.render(), false);
    f.ctx.enqueueAfterCommandEncoderSubmit = enlist;
    const last = f.nextEncoder();
    assert.equal(f.update()[27], 15);
    releaseWeatherView(f.ctx, f.config.view);
    assert.equal(replacement.destroyed, 0);
    assert.equal(f.render(), false);
    f.settle(last, submitted);
    assert.equal(replacement.destroyed, 1);
    assert.equal(f.render(), false);
    assert.equal(f.callbacks.size, 0);
  }
});
