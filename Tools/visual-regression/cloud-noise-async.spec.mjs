// @purpose Exercises async cloud-noise preparation with deferred GPU promises and compares ready bake output to the unchanged dispatch base.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";
import {
  assertNoBake,
  bakeSnapshot,
  fakeDevice,
  flushPromises,
  loadCloudModules,
  rendererNoiseFrame,
  sceneRenderReady,
} from "./cloud-noise-async-test-support.mjs";

test("pipeline preparation deduplicates in-flight and ready requests without a synchronous compile", async () => {
  const { prepareCloudNoisePipelines } = loadCloudModules().pipelines();
  const gpu = fakeDevice();
  const first = prepareCloudNoisePipelines(gpu.device, false);
  const duplicate = prepareCloudNoisePipelines(gpu.device, false);
  assert.strictEqual(duplicate, first);
  await flushPromises();
  assert.equal(gpu.requests.length, 3);
  assertNoBake(gpu);
  let ready = false;
  void first.then(() => {
    ready = true;
  });
  gpu.settle(gpu.requests[0]);
  gpu.settle(gpu.requests[1]);
  await flushPromises();
  assert.equal(
    ready,
    false,
    "two of three compute pipelines cannot make a ready bake",
  );
  assertNoBake(gpu);
  gpu.settle(gpu.requests[2]);
  const pipelines = await first;
  assert.equal(ready, true);
  assert.equal(pipelines.device, gpu.device);
  assert.equal(pipelines.shapePWPipeline, null);
  assert.strictEqual(prepareCloudNoisePipelines(gpu.device, false), first);
});

test("Perlin-Worley preparation reuses base pipelines and waits for its extra pipeline", async () => {
  const { prepareCloudNoisePipelines } = loadCloudModules().pipelines();
  const gpu = fakeDevice();
  const base = prepareCloudNoisePipelines(gpu.device, false);
  await gpu.resolveAll();
  const initial = await base;
  const upgraded = prepareCloudNoisePipelines(gpu.device, true);
  const duplicate = prepareCloudNoisePipelines(gpu.device, true);
  assert.strictEqual(upgraded, duplicate);
  await flushPromises();
  assert.equal(gpu.requests.length, 4);
  assert.equal(gpu.pending().length, 1);
  assert.equal(gpu.pending()[0].descriptor.compute.entryPoint, "bakeShapePW");
  let ready = false;
  void upgraded.then(() => {
    ready = true;
  });
  await flushPromises();
  assert.equal(ready, false);
  await gpu.resolveAll();
  const pw = await upgraded;
  assert.equal(pw.shapePipeline, initial.shapePipeline);
  assert.equal(pw.detailPipeline, initial.detailPipeline);
  assert.equal(pw.mipPipeline, initial.mipPipeline);
  assert.ok(pw.shapePWPipeline);
  assertNoBake(gpu);
});

test("pipeline preparation is isolated per device and reports a failed compile", async () => {
  const { prepareCloudNoisePipelines } = loadCloudModules().pipelines();
  const left = fakeDevice();
  const right = fakeDevice();
  const failed = prepareCloudNoisePipelines(left.device, false);
  const expected = new Error("test compile failed");
  const rejection = assert.rejects(failed, /test compile failed/);
  await flushPromises();
  left.settle(left.requests[0], expected);
  await rejection;
  const independent = prepareCloudNoisePipelines(right.device, false);
  await right.resolveAll();
  const ready = await independent;
  assert.equal(ready.device, right.device);
  assertNoBake(left);
  assertNoBake(right);
  await left.resolveAll();
});

for (const perlinWorley of [false, true]) {
  test(`ready ${perlinWorley ? "Perlin-Worley" : "default"} bake preserves the original descriptors, texture views and command order`, async () => {
    const modules = loadCloudModules();
    const baselineGpu = fakeDevice({ forbidSync: false });
    const reference = modules
      .baseline()
      .buildCloudNoiseResources(baselineGpu.device, 128, 32, perlinWorley);
    const gpu = fakeDevice();
    const preparation = modules
      .pipelines()
      .prepareCloudNoisePipelines(gpu.device, perlinWorley);
    assertNoBake(gpu);
    await gpu.resolveAll();
    const pipelines = await preparation;
    const resources = modules
      .resources()
      .buildCloudNoiseResources(gpu.device, 128, 32, perlinWorley, pipelines);
    assert.deepEqual(
      bakeSnapshot(gpu, resources),
      bakeSnapshot(baselineGpu, reference),
    );
  });
}

test("owner publishes the selected bake only after all pipelines resolve and a subsequent prepare", async () => {
  const modules = loadCloudModules();
  const { CloudNoisePreparation } = modules.owner();
  const gpu = fakeDevice();
  const owner = new CloudNoisePreparation(gpu.device);
  assert.equal(owner.prepare(false), null);
  assert.equal(owner.prepare(false), null);
  await flushPromises();
  assert.equal(gpu.requests.length, 3);
  assertNoBake(gpu);
  gpu.settle(gpu.requests[0]);
  gpu.settle(gpu.requests[1]);
  await flushPromises();
  assert.equal(owner.prepare(false), null);
  assertNoBake(gpu);
  await gpu.resolveAll();
  assertNoBake(gpu);
  const ready = owner.prepare(false);
  assert.ok(ready);
  assert.equal(ready.shapePWSampleView, null);
  assert.strictEqual(owner.prepare(false), ready);
  assert.equal(
    gpu.trace.commands.filter(([kind]) => kind === "submit").length,
    1,
  );
});

test("owner upgrades to requested Perlin-Worley without publishing the value-noise substitute", async () => {
  const { CloudNoisePreparation } = loadCloudModules().owner();
  const gpu = fakeDevice();
  const retired = [];
  const owner = new CloudNoisePreparation(gpu.device, (texture) =>
    retired.push(texture),
  );
  assert.equal(owner.prepare(false), null);
  await gpu.resolveAll();
  const original = owner.prepare(false);
  assert.ok(original);
  const commandsBefore = gpu.trace.commands.length;
  assert.equal(
    owner.prepare(true),
    null,
    "wrong morphology must not substitute for the requested PW bake",
  );
  assert.equal(
    retired.length,
    0,
    "keep old resources alive until the replacement is ready",
  );
  assert.equal(gpu.trace.commands.length, commandsBefore);
  await gpu.resolveAll();
  assert.equal(
    gpu.trace.commands.length,
    commandsBefore,
    "promise completion does not submit outside a frame prepare",
  );
  const upgraded = owner.prepare(true);
  assert.ok(upgraded.shapePWSampleView);
  assert.notStrictEqual(upgraded, original);
  assert.deepEqual(retired, [original.shapeTexture, original.detailTexture]);
  assert.equal(
    gpu.trace.commands.filter(([kind]) => kind === "submit").length,
    2,
  );
  assert.strictEqual(
    owner.prepare(false),
    upgraded,
    "a PW bake already retains the original value-noise result",
  );
  assert.strictEqual(owner.prepare(true), upgraded);
});

test("destroyed owner cannot allocate, submit or publish a late pipeline completion", async () => {
  const { CloudNoisePreparation } = loadCloudModules().owner();
  const gpu = fakeDevice();
  const owner = new CloudNoisePreparation(gpu.device);
  assert.equal(owner.prepare(true), null);
  owner.destroy();
  owner.destroy();
  await gpu.resolveAll();
  assert.equal(owner.prepare(true), null);
  assert.equal(gpu.trace.textures.length, 0);
  assertNoBake(gpu);
});

test("destroy retires every ready texture exactly once", async () => {
  const { CloudNoisePreparation } = loadCloudModules().owner();
  const gpu = fakeDevice();
  const retired = [];
  const owner = new CloudNoisePreparation(gpu.device, (texture) =>
    retired.push(texture),
  );
  assert.equal(owner.prepare(true), null);
  await gpu.resolveAll();
  const ready = owner.prepare(true);
  assert.ok(ready);
  owner.destroy();
  owner.destroy();
  assert.equal(owner.prepare(false), null);
  assert.equal(retired.length, 3);
  assert.equal(new Set(retired).size, 3);
  assert.ok(retired.includes(ready.shapeTexture));
  assert.ok(retired.includes(ready.detailTexture));
  assert.ok(retired.includes(ready.shapePWTexture));
});

test("owner surfaces a rejected pipeline on the next prepare without publishing a fallback", async () => {
  const { CloudNoisePreparation } = loadCloudModules().owner();
  const gpu = fakeDevice();
  const owner = new CloudNoisePreparation(gpu.device);
  assert.equal(owner.prepare(false), null);
  await flushPromises();
  gpu.settle(gpu.requests[0], new Error("noise compile rejected"));
  await flushPromises();
  assert.throws(() => owner.prepare(false), /noise compile rejected/);
  assertNoBake(gpu);
  assert.equal(gpu.trace.textures.length, 0);
  owner.destroy();
  await gpu.resolveAll();
  assert.equal(owner.prepare(false), null);
});

test("mutant: synchronously compiling the requested pipelines is detected", async () => {
  const modules = loadCloudModules({
    "WebGPUCloudNoisePipelines.ts": (source) => {
      assert.ok(source.includes("createComputePipelineAsync"));
      return source.replaceAll(
        "createComputePipelineAsync",
        "createComputePipeline",
      );
    },
  });
  const gpu = fakeDevice();
  await assert.rejects(async () => {
    await modules.pipelines().prepareCloudNoisePipelines(gpu.device, false);
  }, /must not synchronously compile/);
  assertNoBake(gpu);
});

test("resource builder refuses a wrong device or missing requested morphology before allocation", async () => {
  const modules = loadCloudModules();
  const gpu = fakeDevice();
  const other = fakeDevice();
  const preparing = modules
    .pipelines()
    .prepareCloudNoisePipelines(gpu.device, false);
  await gpu.resolveAll();
  const ready = await preparing;
  const build = modules.resources().buildCloudNoiseResources;
  assert.throws(() => build(other.device, 128, 32, false, ready), /device/i);
  assert.equal(other.trace.textures.length, 0);
  assertNoBake(other);
  assert.throws(
    () => build(gpu.device, 128, 32, true, ready),
    /Perlin|Worley|PW/,
  );
  assert.equal(gpu.trace.textures.length, 0);
  assertNoBake(gpu);
});

test("a superseded pending morphology request cannot replace the currently requested value bake", async () => {
  const { CloudNoisePreparation } = loadCloudModules().owner();
  const gpu = fakeDevice();
  const owner = new CloudNoisePreparation(gpu.device);
  assert.equal(owner.prepare(true), null);
  await flushPromises();
  assert.equal(gpu.requests.length, 4);
  for (const request of gpu.pending()) {
    if (request.descriptor.compute.entryPoint !== "bakeShapePW")
      gpu.settle(request);
  }
  await flushPromises();
  assert.equal(owner.prepare(false), null);
  await flushPromises();
  const ready = owner.prepare(false);
  assert.ok(ready);
  assert.equal(ready.shapePWSampleView, null);
  const commandCount = gpu.trace.commands.length;
  await gpu.resolveAll();
  assert.strictEqual(owner.prepare(false), ready);
  assert.equal(gpu.trace.commands.length, commandCount);
  owner.destroy();
});

for (const morphology of ["value", "perlin-worley"]) {
  test(`renderer's actual noise gate schedules another frame and cannot pack ${morphology} before readiness`, async () => {
    const modules = loadCloudModules();
    const prepareFrame = rendererNoiseFrame(modules);
    const gpu = fakeDevice();
    const cache = {
      noise: null,
      noiseBaked: false,
      noisePreparation: null,
      inactiveCount: 0,
    };
    const frame = { afterRender: [], commandsDeferred: 0 };
    const lease = { cache, context: {} };
    const config = { cloudNoiseMorphology: morphology };
    const pending = prepareFrame(gpu.device, cache, config, frame, lease, {});
    assert.equal(
      pending.packed,
      false,
      "pending noise must not pack or march a substitute",
    );
    assert.equal(pending.reason, "resource-not-ready");
    assert.equal(cache.noiseBaked, false);
    assert.equal(cache.inactiveCount, 1);
    assert.equal(frame.afterRender.length, 1);
    assert.equal(frame.endedStage, "pack");
    assert.equal(frame.commandsDeferred, 1);
    assert.equal(sceneRenderReady(frame, 0), false);
    assert.equal(frame.afterRender[0](), true);
    assertNoBake(gpu);
    await gpu.resolveAll();
    const readyFrame = { afterRender: [], commandsDeferred: 0 };
    const ready = prepareFrame(
      gpu.device,
      cache,
      config,
      readyFrame,
      lease,
      {},
    );
    assert.equal(ready.packed, true);
    assert.equal(readyFrame.commandsDeferred, 0);
    assert.equal(sceneRenderReady(readyFrame, 0), true);
    assert.equal(cache.noiseBaked, true);
    assert.equal(
      Boolean(cache.noise.shapePWSampleView),
      morphology === "perlin-worley",
    );
    assert.equal(readyFrame.afterRender.length, 0);
    assert.equal(
      gpu.trace.commands.filter(([kind]) => kind === "submit").length,
      1,
    );
  });
}

test("mutant: making the renderer's pending readiness gate inert is detected", () => {
  const modules = loadCloudModules();
  const prepareFrame = rendererNoiseFrame(modules, {
    disableReadinessGate: true,
  });
  const gpu = fakeDevice();
  const cache = {
    noise: null,
    noiseBaked: false,
    noisePreparation: null,
    inactiveCount: 0,
  };
  assert.throws(() => {
    const outcome = prepareFrame(
      gpu.device,
      cache,
      {},
      { afterRender: [] },
      { cache, context: {} },
      {},
    );
    assert.equal(
      outcome.packed,
      false,
      "pending noise must not pack or march a substitute",
    );
  }, /pending noise must not pack/);
  assertNoBake(gpu);
  cache.noisePreparation.destroy();
});

async function assertWarmMorphologyReadiness(modules, prepareFrame) {
  const gpu = fakeDevice();
  const cache = {
    noise: null,
    noiseBaked: false,
    noisePreparation: null,
    inactiveCount: 0,
  };
  const lease = { cache, context: {} };
  const nextFrame = () => ({ afterRender: [], commandsDeferred: 0 });
  prepareFrame(
    gpu.device,
    cache,
    { cloudNoiseMorphology: "value" },
    nextFrame(),
    lease,
    {},
  );
  await gpu.resolveAll();
  const baseFrame = nextFrame();
  assert.equal(
    prepareFrame(
      gpu.device,
      cache,
      { cloudNoiseMorphology: "value" },
      baseFrame,
      lease,
      {},
    ).packed,
    true,
  );
  assert.equal(sceneRenderReady(baseFrame, 0), true);
  const submissionsBefore = gpu.trace.commands.filter(
    ([kind]) => kind === "submit",
  ).length;
  const waitingFrame = nextFrame();
  const waiting = prepareFrame(
    gpu.device,
    cache,
    { cloudNoiseMorphology: "perlin-worley" },
    waitingFrame,
    lease,
    {},
  );
  assert.equal(waiting.packed, false);
  assert.equal(waiting.reason, "resource-not-ready");
  assert.equal(
    sceneRenderReady(waitingFrame, 0),
    false,
    "a warm morphology switch cannot report scene render-ready while clouds are withheld",
  );
  assert.equal(
    waitingFrame.commandsDeferred,
    1,
    "pending requested noise must defer exactly one cloud command",
  );
  assert.equal(
    gpu.trace.commands.filter(([kind]) => kind === "submit").length,
    submissionsBefore,
  );
  assert.equal(waitingFrame.afterRender.length, 1);
  await gpu.resolveAll();
  const readyFrame = nextFrame();
  const ready = prepareFrame(
    gpu.device,
    cache,
    { cloudNoiseMorphology: "perlin-worley" },
    readyFrame,
    lease,
    {},
  );
  assert.equal(ready.packed, true);
  assert.ok(cache.noise.shapePWSampleView);
  assert.equal(
    readyFrame.commandsDeferred,
    0,
    "the next-frame reset must remain zero once the requested bake is ready",
  );
  assert.equal(sceneRenderReady(readyFrame, 0), true);
  assert.equal(readyFrame.afterRender.length, 0);
  cache.noisePreparation.destroy();
}

test("a warm value-to-PW switch keeps Scene.renderReady false until the requested bake is ready", async () => {
  const modules = loadCloudModules();
  await assertWarmMorphologyReadiness(modules, rendererNoiseFrame(modules));
});

test("mutant: an inert cloud-noise deferred-command signal is detected by Scene.renderReady", async () => {
  const modules = loadCloudModules();
  await assert.rejects(
    assertWarmMorphologyReadiness(
      modules,
      rendererNoiseFrame(modules, { disableDeferredSignal: true }),
    ),
    /a warm morphology switch cannot report scene render-ready/,
  );
});
