import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  loadInputs,
  settle,
  gpuFixture,
  bakedNoise,
  requestFixture,
  root,
  engine,
} from "./cloud-view-resource-lifecycle.support.mjs";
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
const shared = loadInputs([], true);
async function subject(mutations = []) {
  return mutations.length ? loadInputs(mutations, true) : shared;
}
function context(api) {
  const ctx = new api.GraphicsContext(),
    errors = [];
  ctx.log = (level, message) => errors.push({ level, message });
  ctx.isDestroyed = () => false; // Required abstract context fixture surface.
  return { ctx, errors };
}
function view(api, ctx, camera = {}, override) {
  const value = Object.create(api.View.prototype),
    counts = { ordinary: 0 };
  Object.assign(value, {
    _scene: { context: ctx },
    _graphicsContext: override,
    _destroying: false,
    _featureResourcesReleased: false,
    _releasingFeatureResources: false,
    _changingGraphicsContext: false,
    camera,
    pickDepths: [],
    pickFramebuffer: {
      destroy() {
        counts.ordinary++;
        return undefined;
      },
    },
  });
  return { value, counts };
}
test("actual View destruction never starts a cold feature loader", async () => {
  const { api } = await subject(),
    { ctx } = context(api);
  let starts = 0;
  ctx.registerFeatureRendererLoader(
    api.FeatureRendererKey.PROCEDURAL_CLOUDS,
    async () => {
      starts++;
      return {
        releaseView() {
          assert.fail("cold");
        },
      };
    },
  );
  const a = view(api, ctx);
  a.value.destroy();
  await settle();
  assert.equal(starts, 0);
  assert.equal(a.counts.ordinary, 1);
  assert.equal(
    ctx.getFeatureRendererStatus(api.FeatureRendererKey.PROCEDURAL_CLOUDS).kind,
    "unsupported",
  );
});
test("actual same-camera Views release their own identity and old effective context only", async () => {
  const { api } = await subject(),
    a = context(api),
    b = context(api),
    camera = {},
    callsA = [],
    callsB = [];
  a.ctx.registerFeatureRenderer(api.FeatureRendererKey.PROCEDURAL_CLOUDS, {
    releaseView(value) {
      callsA.push(value);
    },
  });
  b.ctx.registerFeatureRenderer(api.FeatureRendererKey.PROCEDURAL_CLOUDS, {
    releaseView(value) {
      callsB.push(value);
    },
  });
  const first = view(api, a.ctx, camera),
    second = view(api, a.ctx, camera);
  first.value.graphicsContext = a.ctx;
  assert.equal(callsA.length, 0);
  first.value.graphicsContext = b.ctx;
  assert.deepEqual(callsA, [first.value]);
  assert.equal(callsB.length, 0);
  first.value.destroy();
  assert.deepEqual(callsB, [first.value]);
  assert.equal(first.counts.ordinary, 1);
  second.value.destroy();
  assert.deepEqual(callsA, [first.value, second.value]);
  assert.equal(second.counts.ordinary, 1);
});
test("foreign release failure remains visible and cannot block context swap or ordinary destruction", async () => {
  const { api } = await subject(),
    a = context(api),
    b = context(api);
  let calls = 0;
  a.ctx.registerFeatureRenderer(api.FeatureRendererKey.PROCEDURAL_CLOUDS, {
    releaseView() {
      calls++;
      throw Error("foreign release");
    },
  });
  const first = view(api, a.ctx);
  first.value.graphicsContext = b.ctx;
  assert.equal(first.value.graphicsContext, b.ctx);
  assert.equal(calls, 1);
  assert.match(a.errors[0].message, /foreign release/);
  const second = view(api, a.ctx);
  second.value.destroy();
  assert.equal(second.counts.ordinary, 1);
  assert.equal(calls, 2);
  assert.equal(second.value._destroying, false);
});
test("reentrant actual destroy releases once and preserves ordinary cleanup", async () => {
  const { api } = await subject(),
    { ctx } = context(api);
  let calls = 0;
  ctx.registerFeatureRenderer(api.FeatureRendererKey.PROCEDURAL_CLOUDS, {
    releaseView(value) {
      calls++;
      value.destroy();
    },
  });
  const a = view(api, ctx);
  a.value.destroy();
  a.value.destroy();
  assert.equal(calls, 1);
  assert.equal(a.counts.ordinary, 1);
});
test("actual cloud frame plan captures real View once and never invents a camera identity", async () => {
  const { api } = await subject(),
    a = context(api),
    camera = {},
    first = view(api, a.ctx, camera).value,
    second = view(api, a.ctx, camera).value;
  const scene = { _frameState: { frameNumber: 7, camera }, _view: first };
  const config = {
    scene,
    context: {
      consumeVolumetricCloudRequest() {
        return { enabled: true };
      },
      noteVolumetricCloudFrame() {},
    },
  };
  const plan = api.resolveCloudFramePlan(config, true);
  assert(Object.isFrozen(plan));
  assert.equal(plan.view, first);
  scene._view = second;
  assert.equal(plan.view, first);
  delete scene._view;
  assert.equal(api.resolveCloudFramePlan(config, true).view, null);
});

async function bridgeFixture(api) {
  const gpu = gpuFixture();
  gpu.device.pushErrorScope = () => {};
  gpu.device.popErrorScope = async () => null;
  gpu.device.createRenderPipelineAsync = async (descriptor) => ({ descriptor });
  const baked = await bakedNoise(api, gpu),
    input = requestFixture(api, gpu, baked),
    ctx = new api.GraphicsContext(),
    errors = [];
  Object.setPrototypeOf(ctx, api.WebGPUContext.prototype);
  Object.assign(ctx, {
    _device: gpu.device,
    _isDestroyed: false,
    _isTerminallyLost: false,
    _timestampProfiler: null,
    _pendingTextureDestroys: [],
    _afterCommandEncoderSubmitCallbacks: new Map(),
    _commandEncoderSubmitCallbacksDraining: false,
    _afterFrameSubmitCallbacks: [],
    _currentCommandEncoder: null,
    log(level, message) {
      errors.push({ level, message });
    },
  });
  Object.defineProperty(ctx, "webgpuPipelineCache", {
    value: new api.WebGPURenderPipelineCache(gpu.device, "view-lifecycle"),
  });
  api.registerWebGPUFeatureRenderers(ctx);
  const descriptor = await ctx.getFeatureRendererAsync(
    api.FeatureRendererKey.PROCEDURAL_CLOUDS,
  );
  assert.equal(
    typeof descriptor.releaseView,
    "function",
    "actual registered cloud descriptor exposes the hook",
  );
  const { composeRendererTemplate } = await import(
    pathToFileURL(
      path.join(root, "Tools/visual-regression/lib/engine-shader-source.mjs"),
    )
  );
  const source = composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (relative) => fs.readFileSync(path.join(engine, relative), "utf8"),
  );
  const hi = api.cloudMarchDefines(input.request.data, {}, false, 0),
    entries = api.cloudMainBindGroupLayoutEntries();
  const ordinaryCache = {
    bindGroupLayout: gpu.device.createBindGroupLayout({ entries }),
    marchModules: null,
    marchPipelines: new Map(),
    marchPipelineLayout: null,
    marchRequestGuard: new api.WebGPUPipelineRequestGuard(),
  };
  ctx._cloudCache = ordinaryCache;
  const recipe = { format: "rgba16float", definesHi: hi, definesExt: 0 };
  api.prepareCloudMarchVariant(ctx, ordinaryCache, source, recipe, "r32float");
  await settle();
  const ordinary = api.prepareCloudMarchVariant(
    ctx,
    ordinaryCache,
    source,
    recipe,
    "r32float",
  );
  assert(ordinary.pipeline);
  const bridge = new api.CloudSpatialProxyRootBridge(
    ctx,
    (resource, done, failed) =>
      ctx.scheduleCloudResourceDestroy(resource, (success) => {
        if (success) done();
        else failed?.();
      }),
  );
  ctx._cloudCache = { spatialRootBridge: bridge };
  const texture = (array = false) =>
    gpu.device
      .createTexture({
        size: [8, 4, 1],
        format: "rgba8unorm",
        dimension: "2d",
        mipLevelCount: 1,
        sampleCount: 1,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      .createView(array ? { dimension: "2d-array" } : {});
  const sampler = gpu.device.createSampler({}),
    uniform = gpu.device.createBuffer({
      size: 784,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  const camera = {},
    first = view(api, ctx, camera),
    second = view(api, ctx, camera);
  const frame = {
    device: gpu.device,
    resourceGeneration: 1,
    frameNumber: 0,
    scope: ctx,
    viewKey: first.value,
    config: input.request.options,
    source,
    selectedPipeline: ordinary.pipeline,
    selectedDefinesHi: hi,
    requestedDefinesHi: hi,
    selectedDefinesExt: 0,
    requestedDefinesExt: 0,
    preview: false,
    detailedLayoutEntries: entries,
    data: input.request.data,
    wind: input.request.wind,
    publication: input.request.inputs.publication,
    weatherView: texture(true),
    weatherSampler: sampler,
    noiseOwner: baked.owner,
    noise: baked.noise,
    perlinWorley: false,
    shapeView: baked.noise.shapeSampleView,
    detailView: baked.noise.detailSampleView,
    noiseSampler: baked.noise.sampler3d,
    typedRequested: false,
    materialActive: false,
    materialCoherent: true,
    bindings: {
      depth: texture(),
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
        targets: ordinary.pipeline.descriptor.fragment.targets,
        primitive: ordinary.pipeline.descriptor.primitive,
      },
      mask: {
        targets: [{ format: "r8unorm" }],
        primitive: { topology: "triangle-list" },
      },
    },
    sourceCurrent() {
      return true;
    },
    encoderCurrent(encoder) {
      return ctx._currentCommandEncoder === encoder;
    },
  };
  async function ready(key) {
    frame.viewKey = key;
    let family;
    for (let n = 0; n < 100 && !family; n++) {
      frame.frameNumber++;
      family = bridge.prepare(frame);
      await settle();
    }
    assert(family, String(bridge.error));
    return family;
  }
  async function flush() {
    api.submitDeferredResourceDestroys(
      ctx._pendingTextureDestroys,
      gpu.device.queue,
    );
    await settle();
  }
  return {
    api,
    gpu,
    baked,
    ctx,
    errors,
    bridge,
    frame,
    first,
    second,
    descriptor,
    ready,
    flush,
  };
}
async function assertRealReaderLifecycle(mutations = []) {
  const { api } = await subject(mutations),
    f = await bridgeFixture(api);
  try {
    const familyB = await f.ready(f.second.value),
      familyA = await f.ready(f.first.value),
      unit = f.bridge.unit;
    const readerA = unit.adapter.readers.get(f.first.value),
      readerB = unit.adapter.readers.get(f.second.value);
    assert(readerA && readerB);
    assert.notEqual(readerA, readerB);
    const encoder = f.gpu.device.createCommandEncoder();
    f.ctx._currentCommandEncoder = encoder;
    const draw = familyA.forEncoder(encoder, {});
    assert(draw);
    assert.equal(
      f.ctx._afterCommandEncoderSubmitCallbacks.get(encoder).length,
      1,
    );
    f.first.value.destroy();
    assert.equal(unit.adapter.readers.has(f.first.value), false);
    assert.equal(unit.adapter.readers.get(f.second.value), readerB);
    assert.equal(familyA.current(), false);
    assert(familyB.current());
    assert.equal(readerA.bytes, 48);
    assert.equal(
      draw.query.destroys,
      0,
      "exact encoder still holds the retired query",
    );
    f.ctx._drainCommandEncoderSubmitCallbacks(encoder, false);
    f.ctx._currentCommandEncoder = null;
    assert.equal(
      readerA.bytes,
      48,
      "native acknowledgement is still outstanding",
    );
    await f.flush();
    assert.equal(readerA.bytes, 0);
    assert.equal(draw.query.destroys, 1);
    assert(readerB.ready);
    assert.equal(f.first.counts.ordinary, 1);
    f.second.value.destroy();
    await f.flush();
    assert.equal(readerB.bytes, 0);
    assert.equal(f.errors.length, 0);
  } finally {
    f.ctx._drainAfterCommandEncoderSubmitCallbacks(false);
    f.ctx._currentCommandEncoder = null;
    f.first.value.destroy();
    f.second.value.destroy();
    f.bridge.destroy();
    await f.flush();
    f.baked.owner.destroy();
  }
}
test("actual registered View hook releases only one real reader and waits exact native encoder disposition and ACK", async () => {
  await assertRealReaderLifecycle();
});
test("captured View liveness fails closed on destruction, context change and unavailable getters", async () => {
  const { api } = await subject(),
    a = context(api),
    b = context(api),
    v = view(api, a.ctx).value;
  assert(api.isViewFeatureResourcesCurrent(v, a.ctx));
  v.graphicsContext = b.ctx;
  assert.equal(api.isViewFeatureResourcesCurrent(v, a.ctx), false);
  assert(api.isViewFeatureResourcesCurrent(v, b.ctx));
  v.destroy();
  let reads = 0;
  Object.defineProperty(v, "effectiveContext", {
    get() {
      reads++;
      throw Error("must not read terminal context");
    },
  });
  assert.equal(api.isViewFeatureResourcesCurrent(v, b.ctx), false);
  assert.equal(reads, 0);
  const other = view(api, a.ctx).value;
  Object.defineProperty(other, "effectiveContext", {
    get() {
      throw Error("unavailable");
    },
  });
  assert.equal(api.isViewFeatureResourcesCurrent(other, a.ctx), false);
});
test("reentrant context change detaches before callbacks and blocks intermediate View admission", async () => {
  const { api } = await subject(),
    a = context(api),
    b = context(api),
    c = context(api),
    v = view(api, a.ctx).value,
    seen = [];
  a.ctx.registerFeatureRenderer(api.FeatureRendererKey.PROCEDURAL_CLOUDS, {
    releaseView(value) {
      seen.push(value.effectiveContext);
      assert.equal(api.isViewFeatureResourcesCurrent(value, b.ctx), false);
      value.graphicsContext = c.ctx;
    },
  });
  v.graphicsContext = b.ctx;
  assert.deepEqual(seen, [b.ctx]);
  assert.equal(v.effectiveContext, c.ctx);
  assert(api.isViewFeatureResourcesCurrent(v, c.ctx));
  assert.equal(v._changingGraphicsContext, false);
  v.destroy();
});
test("actual attempt retains the immutable plan View after later active View changes", async () => {
  const { api } = await subject(),
    { ctx } = context(api),
    one = view(api, ctx).value,
    two = view(api, ctx).value;
  const scene = { _frameState: { frameNumber: 91 }, _view: one };
  const plan = api.resolveCloudFramePlan(
    {
      scene,
      context: {
        consumeVolumetricCloudRequest() {
          return { enabled: true };
        },
        noteVolumetricCloudFrame() {},
      },
    },
    false,
  );
  scene._view = two;
  const attempt = api.beginResolvedCloudFrameAttempt(
    { scene, context: ctx },
    plan,
  );
  assert.equal(attempt.view, one);
  assert.equal(attempt.plan, plan);
  api.finishResolvedCloudFrameAttempt(attempt, "resource-not-ready");
});

test("real reader-release predicate rejects an unreachable backend-neutral lifecycle hook", async () => {
  await assert.rejects(
    () =>
      assertRealReaderLifecycle([
        {
          file: "ViewFeatureResources.js",
          before: "status.renderer.releaseView?.(view);",
          after: "if (false) status.renderer.releaseView?.(view);",
        },
      ]),
    { code: "ERR_ASSERTION" },
  );
});
test("cold-loader predicate rejects using the starting readiness accessor", async () => {
  const { api } = await subject([
    {
      file: "ViewFeatureResources.js",
      before: "getFeatureRendererStatus?.(",
      after: "getFeatureRendererReadiness?.(",
    },
  ]);
  const { ctx } = context(api);
  let starts = 0;
  ctx.registerFeatureRendererLoader(
    api.FeatureRendererKey.PROCEDURAL_CLOUDS,
    async () => {
      starts++;
      return {};
    },
  );
  view(api, ctx).value.destroy();
  await settle();
  assert.notEqual(
    starts,
    0,
    "the unchanged zero-start predicate detects this wrong accessor",
  );
});

test("throwing effective context lookup cannot strand ordinary View destruction", async () => {
  const { api } = await subject(),
    { ctx } = context(api),
    v = view(api, ctx),
    errors = [],
    original = console.error;
  Object.defineProperty(v.value, "effectiveContext", {
    get() {
      throw Error("foreign context lookup");
    },
  });
  console.error = (...args) => errors.push(args);
  try {
    assert.doesNotThrow(() => v.value.destroy());
    assert.equal(v.counts.ordinary, 1);
    assert.equal(errors.length, 1);
  } finally {
    console.error = original;
  }
});

test("unavailable prior Scene context cannot block an explicit valid context assignment", async () => {
  const { api } = await subject(),
    { ctx } = context(api),
    v = view(api, ctx),
    errors = [],
    original = console.error;
  Object.defineProperty(v.value._scene, "context", {
    get() {
      throw Error("foreign previous context lookup");
    },
  });
  console.error = (...args) => errors.push(args);
  try {
    assert.doesNotThrow(() => {
      v.value.graphicsContext = ctx;
    });
    assert.equal(v.value.effectiveContext, ctx);
    assert.equal(errors.length, 1);
    assert.equal(v.value._changingGraphicsContext, false);
  } finally {
    console.error = original;
  }
  v.value.destroy();
  assert.equal(v.counts.ordinary, 1);
});

test("foreign logger and identity getter failure still reports the release error and completes cleanup", async () => {
  const { api } = await subject(),
    { ctx } = context(api),
    v = view(api, ctx),
    errors = [],
    original = console.error,
    error = Error("actual release failure");
  ctx.registerFeatureRenderer(api.FeatureRendererKey.PROCEDURAL_CLOUDS, {
    releaseView() {
      throw error;
    },
  });
  ctx.log = () => {
    throw Error("foreign logger");
  };
  Object.defineProperty(ctx, "id", {
    get() {
      throw Error("foreign identity");
    },
  });
  console.error = (...args) => errors.push(args);
  try {
    assert.doesNotThrow(() => v.value.destroy());
    assert.equal(v.counts.ordinary, 1);
    assert.equal(errors.length, 1);
    assert.equal(
      errors[0][0],
      "[CesiumJS:unknown:ctx-unknown] View feature resource release failed.",
    );
    assert.equal(errors[0][1], error);
  } finally {
    console.error = original;
  }
});

function reenterSceneContext(api, value, context, mode) {
  const other = new api.GraphicsContext();
  other.isDestroyed = () => false;
  other.log = () => {};
  let once = true;
  Object.defineProperty(value._scene, "context", {
    configurable: true,
    get() {
      if (once) {
        once = false;
        if (mode === "destroy") value.destroy();
        else value.graphicsContext = other;
      }
      return context;
    },
  });
  return other;
}
async function assertGetterReaderReentry(mode, mutations = []) {
  const { api } = await subject(mutations),
    f = await bridgeFixture(api);
  try {
    const otherFamily = await f.ready(f.second.value);
    await f.ready(f.first.value);
    const adapter = f.bridge.unit.adapter,
      prior = adapter.readers.get(f.first.value);
    assert(prior);
    reenterSceneContext(api, f.first.value, f.ctx, mode);
    const admitted = api.isViewFeatureResourcesCurrent(f.first.value, f.ctx);
    const released = !adapter.readers.has(f.first.value);
    const recreated = admitted ? await f.ready(f.first.value) : null;
    assert.equal(released, true, "actual lifecycle released the old reader");
    assert.equal(f.frame.sourceCurrent(), true);
    assert(otherFamily.current());
    const retained = adapter.readers.get(f.first.value);
    f.first.value.destroy();
    assert.equal(
      adapter.readers.has(f.first.value),
      false,
      "no reader may be recreated for the stale View",
    );
    assert.equal(admitted, false);
    assert.equal(recreated, null);
    assert.equal(retained, undefined);
  } finally {
    f.ctx._drainAfterCommandEncoderSubmitCallbacks(false);
    f.ctx._currentCommandEncoder = null;
    f.first.value.destroy();
    f.second.value.destroy();
    f.bridge.destroy();
    await f.flush();
    f.baked.owner.destroy();
  }
}
for (const mode of ["destroy", "swap"])
  test(
    "successful context lookup reentry rejects actual View " + mode,
    async () => {
      const { api } = await subject(),
        { ctx } = context(api),
        v = view(api, ctx);
      reenterSceneContext(api, v.value, ctx, mode);
      assert.equal(
        api.isViewFeatureResourcesCurrent(v.value, ctx),
        false,
        mode,
      );
      v.value.destroy();
    },
  );
for (const mode of ["destroy", "swap"])
  test(
    "actual reader chain cannot recreate a reader after lookup " + mode,
    async () => {
      await assertGetterReaderReentry(mode);
    },
  );
test("real stale-reader predicate rejects bypassing terminal or completed-swap postchecks", async () => {
  for (const [mode, before, after] of [
    ["destroy", "state._featureResourcesReleased !== true &&", "true &&"],
    ["swap", "state._graphicsContext === override &&", "true &&"],
  ]) {
    await assert.rejects(
      () =>
        assertGetterReaderReentry(mode, [
          { file: "ViewFeatureResources.js", before, after },
        ]),
      { code: "ERR_ASSERTION" },
    );
  }
});
