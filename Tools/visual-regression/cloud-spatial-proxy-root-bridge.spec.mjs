import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { pathToFileURL } from "node:url";
import {
  loadInputs,
  gpuFixture,
  bakedNoise,
  requestFixture,
  settle,
  deferred,
  asynchronousRetirements,
  root,
  engine,
} from "./cloud-spatial-proxy-root-bridge-support.mjs";
globalThis.GPUTextureUsage = {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage = {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
};
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
Error.stackTraceLimit = 0;
const immediate = (resource, done) => {
  resource.destroy();
  done();
};
async function fixture(options = {}, mutations = []) {
  const { api } = await loadInputs(mutations, true),
    gpu = gpuFixture(),
    baked = await bakedNoise(api, gpu);
  gpu.device.pushErrorScope = () => {};
  gpu.device.popErrorScope = async () => null;
  const render = [],
    renderGates = [];
  gpu.device.createRenderPipelineAsync = (descriptor) => {
    render.push(descriptor);
    if (!gpu.device.deferRender) return Promise.resolve({ descriptor });
    const gate = deferred();
    renderGates.push(gate);
    return gate.promise.then(() => ({ descriptor }));
  };
  const input = requestFixture(api, gpu, baked, options);
  const { composeRendererTemplate } = await import(
    pathToFileURL(
      path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
    )
  );
  input.request.inputs.source = composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (relative) => fs.readFileSync(path.join(engine, relative), "utf8"),
  );
  const open = new Set(),
    callbacks = [];
  const context = {
    _device: gpu.device,
    resourceGeneration: 1,
    webgpuPipelineCache: new api.WebGPURenderPipelineCache(
      gpu.device,
      "bridge-test",
    ),
    enqueueAfterCommandEncoderSubmit(encoder, callback) {
      if (!open.has(encoder)) return false;
      callbacks.push({ encoder, callback });
      return true;
    },
    scheduleCloudResourceDestroy(resource, ack) {
      resource.destroy();
      ack(true);
    },
  };
  const typed = new api.CloudTypedWeather(gpu.device, context);
  typed.prepare(
    input.request.inputs.publication,
    undefined,
    !!options.populations,
    0,
    !!options.typed,
    input.request.inputs.publication.bytes,
  );
  const uniform = gpu.device.createBuffer({
    size: 784,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const texture = (format = "rgba8unorm", array = false) =>
    gpu.device
      .createTexture({
        size: [8, 4, 1],
        format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        dimension: "2d",
        mipLevelCount: 1,
        sampleCount: 1,
      })
      .createView(array ? { dimension: "2d-array" } : {});
  const weather = texture("rgba8unorm", true),
    sampler = gpu.device.createSampler({});
  const hi = api.cloudMarchDefines(
    input.request.data,
    { vertical: !!options.vertical, populations: !!options.populations },
    !!options.geographic,
    0,
  );
  const detailedLayoutEntries = api.cloudMainBindGroupLayoutEntries();
  const ordinaryCache = {
    bindGroupLayout: gpu.device.createBindGroupLayout({
      entries: detailedLayoutEntries,
    }),
    marchModules: null,
    marchPipelines: new Map(),
    marchPipelineLayout: null,
    marchRequestGuard: new api.WebGPUPipelineRequestGuard(),
  };
  context._cloudCache = ordinaryCache;
  const recipe = {
    format: "rgba16float",
    definesHi: hi,
    definesExt: input.request.inputs.definesExt,
  };
  api.prepareCloudMarchVariant(
    context,
    ordinaryCache,
    input.request.inputs.source,
    recipe,
    "r32float",
  );
  await settle();
  const ordinary = api.prepareCloudMarchVariant(
    context,
    ordinaryCache,
    input.request.inputs.source,
    recipe,
    "r32float",
  );
  assert(ordinary?.pipeline);
  const actualMain = ordinary.pipeline.descriptor;
  // The mask pipeline is created by ensureCloudMaskResources in the cloud
  // renderer's destroy-lifecycle companion.
  const rendererSource = fs.readFileSync(
    path.join(engine, "Renderer/WebGPU/WebGPUCloudDestroyLifecycle.ts"),
    "utf8",
  );
  const parsed = ts.createSourceFile(
    "renderer.ts",
    rendererSource,
    ts.ScriptTarget.Latest,
    true,
  );
  let maskExpression;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "createRenderPipeline"
    ) {
      const object = node.arguments[0];
      if (
        object &&
        ts.isObjectLiteralExpression(object) &&
        object.properties.some(
          (prop) =>
            ts.isPropertyAssignment(prop) &&
            prop.name.getText(parsed) === "label" &&
            prop.initializer.getText(parsed) ===
              '"ProceduralClouds mask pipeline"',
        )
      )
        maskExpression = object.getText(parsed);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  assert(maskExpression);
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const actualMask = Function(
    "cache",
    "layout",
    "return (" + maskExpression + ")",
  )({ maskShaderModule: ordinary.module }, {});

  const frame = {
    device: gpu.device,
    resourceGeneration: 1,
    frameNumber: 0,
    scope: context,
    viewKey: {},
    config: { ...input.request.options },
    source: input.request.inputs.source,
    selectedPipeline: ordinary.pipeline,
    selectedDefinesHi: hi,
    requestedDefinesHi: hi,
    selectedDefinesExt: input.request.inputs.definesExt,
    requestedDefinesExt: input.request.inputs.definesExt,
    preview: false,
    detailedLayoutEntries,
    data: input.request.data,
    wind: input.request.wind,
    publication: input.request.inputs.publication,
    weatherView: weather,
    weatherSampler: sampler,
    noiseOwner: baked.owner,
    noise: baked.noise,
    perlinWorley: false,
    shapeView: baked.noise.shapeSampleView,
    detailView: baked.noise.detailSampleView,
    noiseSampler: baked.noise.sampler3d,
    typedRequested: !!options.typed,
    materialActive: typed.active,
    materialCoherent: !!options.typed,
    materialBuffer: typed.buffer,
    bindings: {
      depth: texture("rgba32float"),
      mainSampler: sampler,
      uniform: {
        buffer: uniform,
        offset: 0,
        byteLength: 784,
        device: gpu.device,
        resourceGeneration: 1,
      },
      skyView: texture(),
      multipleScatter: texture(),
      transmittance: texture(),
      lutSampler: sampler,
    },
    state: {
      main: {
        targets: actualMain.fragment.targets,
        primitive: actualMain.primitive,
        multisample: actualMain.multisample,
        depthStencil: actualMain.depthStencil,
      },
      mask: {
        targets: actualMask.fragment.targets,
        primitive: actualMask.primitive,
        multisample: actualMask.multisample,
        depthStencil: actualMask.depthStencil,
      },
    },
    sourceCurrent() {
      return true;
    },
    encoderCurrent(encoder) {
      return open.has(encoder);
    },
  };
  const bridge = new api.CloudSpatialProxyRootBridge(context, immediate);
  const modules = {
    adapter: { CloudSpatialProxyRootAdapter: api.CloudSpatialProxyRootAdapter },
    epoch: { CloudSpatialProxyRootEpoch: api.CloudSpatialProxyRootEpoch },
    options: { cloudSpatialProxyRootOptions: api.cloudSpatialProxyRootOptions },
    pipelines: { CloudSpatialProxyPipelines: api.CloudSpatialProxyPipelines },
  };
  return {
    api,
    gpu,
    baked,
    input,
    typed,
    context,
    open,
    callbacks,
    frame,
    bridge,
    modules,
    render,
    renderGates,
  };
}
async function ready(f) {
  let family;
  for (let turn = 0; turn < 100 && !family; turn++) {
    f.frame.frameNumber++;
    family = f.bridge.prepare(f.frame);
    await settle();
  }
  assert(family, String(f.bridge.error));
  return family;
}
function close(f) {
  f.bridge.destroy();
  for (const { callback } of f.callbacks) callback(false);
  f.typed.destroy();
  f.baked.owner.destroy();
}

test("OFF and incomplete requested detail/noise/material never enter lazy loader or optional allocation", async () => {
  const f = await fixture(),
    calls = [];
  f.bridge.destroy();
  f.bridge = new f.api.CloudSpatialProxyRootBridge(f.context, immediate, () => {
    calls.push(1);
    return Promise.resolve(f.modules);
  });
  const before = f.gpu.creates;
  for (const changes of [
    { config: { cloudSpatialHlod: false } },
    { selectedPipeline: null },
    { preview: true },
    { noise: null },
    { requestedDefinesExt: 1 },
    { publication: null },
    { typedRequested: true, materialActive: false },
    { shapeView: f.baked.noise.detailSampleView },
  ]) {
    assert.equal(f.bridge.prepare({ ...f.frame, ...changes }), null);
    await settle();
  }
  assert.equal(calls.length, 0);
  assert.equal(f.gpu.creates, before);
  close(f);
});
test("cancel before lazy microtask and late resolution cannot publish stale device work", async () => {
  const f = await fixture(),
    gate = deferred();
  let calls = 0;
  f.bridge.destroy();
  f.bridge = new f.api.CloudSpatialProxyRootBridge(f.context, immediate, () => {
    calls++;
    return gate.promise;
  });
  assert.equal(f.bridge.prepare(f.frame), null);
  f.bridge.cancel();
  await settle();
  assert.equal(calls, 0);
  assert.equal(f.bridge.prepare(f.frame), null);
  await settle();
  assert.equal(calls, 1);
  f.context._device = null;
  gate.resolve(f.modules);
  await settle();
  assert.equal(f.bridge.needsFrame, false);
  const before = f.gpu.creates;
  assert.equal(f.bridge.prepare(f.frame), null);
  assert.equal(f.gpu.creates, before);
  close(f);
});
test("actual stable producer locks one spatial family and binds owned weather plus one query pair per exact encoder", async () => {
  const f = await fixture(),
    family = await ready(f),
    encoder = f.gpu.device.createCommandEncoder(),
    successor = f.gpu.device.createCommandEncoder();
  const color = { color: 1 },
    lateColor = { color: 2 };
  assert.equal(family.forEncoder(encoder, color), null);
  f.open.add(encoder);
  const mask = family.forEncoder(encoder, color);
  assert(mask);
  assert.equal(family.forEncoder(encoder, color), mask);
  const main = family.forEncoder(encoder, lateColor);
  assert(main);
  assert.equal(main.query, mask.query);
  assert.equal(main.view, mask.view);
  assert.equal(f.callbacks.length, 1);
  assert.notEqual(
    main.entries.find((entry) => entry.binding === 4).resource,
    f.frame.weatherView,
    "immutable owned weather is bound",
  );
  assert.equal(
    main.entries.find((entry) => entry.binding === 4).resource,
    f.bridge.unit.adapter.last.request.inputs.weather,
  );
  assert.equal(
    main.entries.find((entry) => entry.binding === 27).resource,
    main.view,
  );
  assert.equal(
    main.entries.find((entry) => entry.binding === 28).resource.buffer,
    main.query,
  );
  assert.equal(
    main.entries.find((entry) => entry.binding === 28).resource.size,
    48,
  );
  assert.equal(
    main.entries.find((entry) => entry.binding === 3).resource.size,
    784,
  );
  assert.equal(main.mainPipeline, family.mainPipeline);
  assert.equal(main.maskPipeline, family.maskPipeline);
  f.open.delete(encoder);
  assert.equal(family.forEncoder(encoder, color), null);
  f.open.add(successor);
  const next = family.forEncoder(successor, lateColor);
  assert(next);
  assert.equal(f.callbacks.length, 2);
  f.bridge.cancel();
  assert.equal(family.current(), false);
  assert.equal(family.forEncoder(successor, color), null);
  close(f);
});
test("mutable cache data is copied while matching physics frames retain the actual producer epoch", async () => {
  const f = await fixture();
  assert.equal(f.bridge.prepare(f.frame), null);
  await settle();
  f.bridge.prepare(f.frame);
  await settle();
  const unit = f.bridge.unit;
  assert(unit);
  const first = unit.adapter.last?.request;
  assert(first);
  assert.notEqual(first.data, f.frame.data);
  f.frame.data[0] = 42;
  assert.notEqual(first.data[0], 42);
  const family = await ready(f);
  assert(family);
  const next = unit.adapter.last.request;
  assert.equal(
    next.inputs.current,
    first.inputs.current,
    "frame array copy does not create a new physics epoch",
  );
  const frozenUniform = f.frame.bindings.uniform;
  f.frame.bindings.uniform = {
    ...frozenUniform,
    buffer: f.gpu.device.createBuffer({
      size: 784,
      usage: GPUBufferUsage.UNIFORM,
    }),
  };
  const encoder = f.gpu.device.createCommandEncoder();
  f.open.add(encoder);
  assert.equal(
    family.forEncoder(encoder, {}).entries.find((entry) => entry.binding === 3)
      .resource.buffer,
    frozenUniform.buffer,
  );
  close(f);
});
test("real typed owner and geographic flow bind the CPU-coherent owned material and flow buffers", async () => {
  const f = await fixture({ typed: true, geographic: true }),
    family = await ready(f);
  assert(f.typed.active);
  const encoder = f.gpu.device.createCommandEncoder();
  f.open.add(encoder);
  const draw = family.forEncoder(encoder, {});
  assert(draw);
  const material = draw.entries.find((entry) => entry.binding === 31).resource
    .buffer;
  const flow = draw.entries.find((entry) => entry.binding === 15).resource
    .buffer;
  assert.notEqual(material, f.typed.buffer);
  assert(material.size >= 160);
  assert(flow.size >= 48);
  assert.deepEqual(material.data, f.typed.buffer.data);
  close(f);
});
test("reflection budgets come from actual main layout and unsupported transitions/joint stay detailed", async () => {
  const f = await fixture();
  let imports = 0;
  f.bridge.destroy();
  f.bridge = new f.api.CloudSpatialProxyRootBridge(f.context, immediate, () => {
    imports++;
    return Promise.resolve(f.modules);
  });
  f.gpu.device.limits.maxSampledTexturesPerShaderStage = 13;
  assert.equal(f.bridge.prepare(f.frame), null);
  await settle();
  assert.equal(imports, 0);
  f.gpu.device.limits.maxSampledTexturesPerShaderStage = 16;
  for (const change of [
    { config: { ...f.frame.config, cloudSpatialProxyJointDecks: true } },
    {
      selectedDefinesHi:
        f.frame.selectedDefinesHi | f.api.H.CLOUD_WEATHER_TRANSITION,
      requestedDefinesHi:
        f.frame.requestedDefinesHi | f.api.H.CLOUD_WEATHER_TRANSITION,
    },
  ])
    assert.equal(f.bridge.prepare({ ...f.frame, ...change }), null);
  assert.equal(imports, 0);
  close(f);
});
test("one family waits for both actual main/mask pipelines and late failure leaves ordinary fallback", async () => {
  const f = await fixture();
  f.gpu.device.deferRender = true;
  let family;
  for (let turn = 0; turn < 80 && f.renderGates.length < 2; turn++) {
    f.frame.frameNumber++;
    family = f.bridge.prepare(f.frame);
    assert.equal(family, null);
    await settle();
  }
  assert.equal(f.renderGates.length, 2);
  f.renderGates[0].resolve();
  await settle();
  assert.equal(f.bridge.prepare(f.frame), null);
  f.renderGates[1].resolve();
  await settle();
  assert(f.bridge.prepare(f.frame));
  close(f);
});
test("moving wind invalidates prior family without temporal tolerance and second context stays independent", async () => {
  const f = await fixture(),
    family = await ready(f),
    other = await fixture(),
    otherFamily = await ready(other);
  f.frame.wind = [1, 0, 0];
  f.frame.frameNumber++;
  assert.equal(f.bridge.prepare(f.frame), null);
  assert.equal(family.current(), false);
  assert(otherFamily.current());
  for (let turn = 0; turn < 12; turn++) {
    f.frame.wind = [turn + 2, 0, 0];
    f.frame.frameNumber++;
    assert.equal(f.bridge.prepare(f.frame), null);
    await settle();
  }
  close(f);
  assert(otherFamily.current());
  close(other);
});
test("context teardown keeps exact encoder and failed ACK debt until explicit native-success retry", async () => {
  const f = await fixture();
  f.bridge.destroy();
  const acknowledgements = asynchronousRetirements(f.api);
  f.bridge = new f.api.CloudSpatialProxyRootBridge(
    f.context,
    acknowledgements.retire,
  );
  const family = await ready(f),
    encoder = f.gpu.device.createCommandEncoder();
  f.open.add(encoder);
  assert(family.forEncoder(encoder, {}));
  f.bridge.destroy();
  assert(f.bridge.retainedForRetirement);
  f.callbacks[0].callback(false);
  assert(acknowledgements.attempts.length > 0);
  const first = acknowledgements.attempts[0];
  first.resource.fail = true;
  assert.equal(await first.complete(), false);
  assert(f.bridge.retainedForRetirement);
  first.resource.fail = false;
  f.bridge.retryRetirement();
  for (const attempt of acknowledgements.attempts)
    if (attempt.result === undefined) await attempt.complete();
  f.bridge.retryRetirement();
  assert.equal(f.bridge.retainedForRetirement, false);
  f.typed.destroy();
  f.baked.owner.destroy();
});

test("live source-pointer invalidation reaches retained producer and frozen family without a frame-lease witness", async () => {
  const f = await fixture(),
    family = await ready(f),
    unit = f.bridge.unit;
  assert(unit);
  const before = unit.adapter.last.request.inputs.current;
  let valid = true;
  f.frame.sourceCurrent = () => valid;
  f.frame.frameNumber++;
  assert(f.bridge.prepare(f.frame));
  assert.equal(unit.adapter.last.request.inputs.current, before);
  valid = false;
  assert.equal(before(), false);
  assert.equal(family.current(), false);
  const encoder = f.gpu.device.createCommandEncoder();
  f.open.add(encoder);
  assert.equal(family.forEncoder(encoder, {}), null);
  assert.equal(f.bridge.prepare(f.frame), null);
  close(f);
});

test("lazy failure is suppressed until explicit OFF and actual pipeline failure keeps whole ordinary fallback", async () => {
  const f = await fixture(),
    failure = Error("injected lazy load");
  let calls = 0;
  f.bridge.destroy();
  f.bridge = new f.api.CloudSpatialProxyRootBridge(f.context, immediate, () => {
    calls++;
    return Promise.reject(failure);
  });
  f.bridge.prepare(f.frame);
  await settle();
  assert.equal(f.bridge.error, failure);
  assert.equal(f.bridge.needsFrame, false);
  for (let n = 0; n < 4; n++) assert.equal(f.bridge.prepare(f.frame), null);
  assert.equal(calls, 1);
  f.bridge.prepare({ ...f.frame, config: { cloudSpatialHlod: false } });
  f.bridge.prepare(f.frame);
  await settle();
  assert.equal(calls, 2);
  close(f);
  const g = await fixture();
  g.gpu.device.deferRender = true;
  for (let n = 0; n < 80 && g.renderGates.length < 2; n++) {
    g.frame.frameNumber++;
    assert.equal(g.bridge.prepare(g.frame), null);
    await settle();
  }
  const compileError = Error("injected native optional pipeline failure");
  g.renderGates[0].resolve();
  g.renderGates[1].reject(compileError);
  await settle();
  assert.equal(g.bridge.prepare(g.frame), null);
  assert.equal(g.bridge.error, compileError);
  assert.equal(g.bridge.needsFrame, false);
  const compiles = g.render.length;
  for (let n = 0; n < 4; n++) assert.equal(g.bridge.prepare(g.frame), null);
  assert.equal(g.render.length, compiles);
  close(g);
});
async function assertPartialFamily(mutations = []) {
  const f = await fixture({}, mutations);
  f.gpu.device.deferRender = true;
  try {
    for (let n = 0; n < 80 && f.renderGates.length < 2; n++) {
      f.frame.frameNumber++;
      assert.equal(f.bridge.prepare(f.frame), null);
      await settle();
    }
    assert.equal(f.renderGates.length, 2);
    f.renderGates[0].resolve();
    await settle();
    assert.equal(
      f.bridge.prepare(f.frame),
      null,
      "one ready mate cannot select a spatial family",
    );
  } finally {
    for (const gate of f.renderGates) gate.resolve();
    await settle();
    close(f);
  }
}
test("family-lock predicate rejects an unreachable mask-readiness guard", async () => {
  await assert.rejects(
    () =>
      assertPartialFamily([
        {
          file: "WebGPUCloudSpatialProxyRootBridge.ts",
          before:
            "if (\n        !selected?.main ||\n        !selected.mask ||\n        selected.bindGroupLayouts.length !== 1\n      ) {\n        return null;\n      }",
          after:
            "if (\n        !selected?.main ||\n        selected.bindGroupLayouts.length !== 1\n      ) {\n        return null;\n      }",
        },
      ]),
    { code: "ERR_ASSERTION" },
  );
});
async function assertImmutableScratch(mutations = []) {
  const f = await fixture({}, mutations);
  try {
    f.bridge.prepare(f.frame);
    await settle();
    f.bridge.prepare(f.frame);
    await settle();
    const retained = f.bridge.unit.adapter.last.gpu;
    assert(retained.current());
    f.frame.data[41] += 100;
    assert.equal(
      retained.current(),
      true,
      "later scratch packing cannot invalidate immutable captured physics",
    );
  } finally {
    close(f);
  }
}
test("immutable request predicate rejects bypassing the actual per-frame float copy", async () => {
  await assertImmutableScratch();
  await assert.rejects(
    () =>
      assertImmutableScratch([
        {
          file: "WebGPUCloudSpatialProxyRootBridge.ts",
          before: "data: frame.data.slice()",
          after: "data: frame.data",
        },
      ]),
    { code: "ERR_ASSERTION" },
  );
});
test("bridge exact-encoder predicate rejects a cached binding admitted after that encoder closes", async () => {
  const f = await fixture({}, [
    {
      file: "WebGPUCloudSpatialProxyRootBridge.ts",
      before:
        "if (!current() || !encoderCurrent(encoder)) {\n            return null;\n          }\n          const prior =",
      after:
        "if (!current()) {\n            return null;\n          }\n          const prior =",
    },
  ]);
  try {
    const family = await ready(f),
      encoder = f.gpu.device.createCommandEncoder(),
      color = {};
    f.open.add(encoder);
    assert(family.forEncoder(encoder, color));
    f.open.delete(encoder);
    assert.notEqual(
      family.forEncoder(encoder, color),
      null,
      "unchanged closed-encoder null predicate detects the bypass",
    );
  } finally {
    close(f);
  }
});

test("detached owners remain externally retryable with exact context isolation and terminal pruning", async () => {
  const f = await fixture();
  f.bridge.destroy();
  const ackA = asynchronousRetirements(f.api),
    ackB = asynchronousRetirements(f.api);
  f.bridge = new f.api.CloudSpatialProxyRootBridge(f.context, ackA.retire);
  const familyA = await ready(f);
  const encoderA = f.gpu.device.createCommandEncoder();
  f.open.add(encoderA);
  assert(familyA.forEncoder(encoderA, {}));
  const bakedB = await bakedNoise(f.api, f.gpu),
    openB = new Set(),
    callbacksB = [];
  const contextB = {
    ...f.context,
    webgpuPipelineCache: new f.api.WebGPURenderPipelineCache(
      f.gpu.device,
      "bridge-other",
    ),
    enqueueAfterCommandEncoderSubmit(encoder, callback) {
      if (!openB.has(encoder)) return false;
      callbacksB.push(callback);
      return true;
    },
  };
  const frameB = {
    ...f.frame,
    scope: contextB,
    viewKey: {},
    noiseOwner: bakedB.owner,
    noise: bakedB.noise,
    shapeView: bakedB.noise.shapeSampleView,
    detailView: bakedB.noise.detailSampleView,
    noiseSampler: bakedB.noise.sampler3d,
    encoderCurrent(encoder) {
      return openB.has(encoder);
    },
  };
  const bridgeB = new f.api.CloudSpatialProxyRootBridge(contextB, ackB.retire);
  const familyB = await ready({ ...f, bridge: bridgeB, frame: frameB });
  const encoderB = f.gpu.device.createCommandEncoder();
  openB.add(encoderB);
  assert(familyB.forEncoder(encoderB, {}));
  f.bridge.destroy();
  bridgeB.destroy();
  f.bridge = null;
  f.callbacks.at(-1).callback(false);
  callbacksB[0](false);
  f.callbacks.length = 0;
  callbacksB.length = 0;
  for (const attempt of [...ackA.attempts, ...ackB.attempts])
    attempt.resource.fail = true;
  for (const attempt of [...ackA.attempts, ...ackB.attempts])
    await attempt.complete();
  for (const attempt of [...ackA.attempts, ...ackB.attempts])
    attempt.resource.fail = false;
  const countA = ackA.attempts.length,
    countB = ackB.attempts.length;
  await settle();
  assert.equal(ackA.attempts.length, countA);
  assert.equal(ackB.attempts.length, countB);
  assert.equal(f.api.CloudSpatialProxyRootBridge.retryRetired(f.context), 1);
  assert(ackA.attempts.length > countA);
  assert.equal(ackB.attempts.length, countB);
  for (const attempt of ackA.attempts)
    if (attempt.result === undefined) await attempt.complete();
  assert.equal(f.api.CloudSpatialProxyRootBridge.retryRetired(f.context), 0);
  assert.equal(f.api.CloudSpatialProxyRootBridge.retryRetired(contextB), 1);
  for (const attempt of ackB.attempts)
    if (attempt.result === undefined) await attempt.complete();
  assert.equal(f.api.CloudSpatialProxyRootBridge.retryRetired(contextB), 0);
  assert.equal(f.api.CloudSpatialProxyRootBridge.retryRetired(), 0);
  f.typed.destroy();
  f.baked.owner.destroy();
  bakedB.owner.destroy();
});

async function assertCancelReentry(mutations = []) {
  const f = await fixture({}, mutations);
  f.bridge.destroy();
  let attempted = false,
    reentered;
  f.bridge = new f.api.CloudSpatialProxyRootBridge(
    f.context,
    (resource, done) => {
      if (!attempted) {
        attempted = true;
        reentered = f.bridge.prepare(f.frame);
      }
      resource.destroy();
      done();
    },
  );
  try {
    await ready(f);
    const before = f.gpu.creates;
    f.bridge.cancel();
    assert(attempted);
    assert.equal(reentered, null);
    assert.equal(
      f.gpu.creates,
      before,
      "native ACK reentry cannot allocate a successor optional epoch",
    );
    assert.equal(f.bridge.unit, null);
  } finally {
    close(f);
  }
}
test("cancellation rejects native retirement reentry, and removing that guard is detected", async () => {
  await assertCancelReentry();
  await assert.rejects(
    () =>
      assertCancelReentry([
        {
          file: "WebGPUCloudSpatialProxyRootBridge.ts",
          before:
            "if (this.disposed || this.mutating) {\n      return null;\n    }",
          after: "if (this.disposed) {\n      return null;\n    }",
        },
      ]),
    { code: "ERR_ASSERTION" },
  );
});
