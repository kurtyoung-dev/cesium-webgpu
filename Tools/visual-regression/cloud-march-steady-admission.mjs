// @purpose Exercises submitted steady-cloud admission, retirement and validation retry on the production pipeline cache.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const renderer = path.resolve(
  import.meta.dirname,
  "../../packages/engine/Source/Renderer/WebGPU",
);
const engine = bundle({
  path: path.join(renderer, "CloudSteadyAdmissionHarness.ts"),
  source: [
    'export { scalarZeroDraw, releaseScalarZeroView } from "./WebGPUCloudScalarZeroMarch.js";',
    'export { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";',
    'export { buildCloudQualityInputs, shouldDefaultPhysicalAerial } from "./WebGPUCloudTierPresets.js";',
  ].join("\n"),
  real: [
    "WebGPUCloudScalarZeroMarch.ts",
    "WebGPURenderPipelineCache.ts",
    "WebGPURenderPipelineDescriptorBuilder.ts",
    "WebGPUDeviceInvalidationBus.ts",
    "WebGPUShaderDefines.ts",
    "WebGPUCloudTierPresets.ts",
    "ViewFeatureResources.js",
  ],
  stubSources: {
    "./WebGPUCloudCacheTypes.js":
      "export const cloudResourceGeneration = context => context.resourceGeneration;",
    "../../Shaders/WebGPU/Environment/CloudScalarZeroMacro.js":
      'export default "";',
    "../../Shaders/WebGPU/Environment/CloudScalarZeroDetail.js":
      'export default "";',
  },
});

const settings = {};
const factory = () => "enhanced fragment";
const turn = () => new Promise((resolve) => setImmediate(resolve));

async function fixture() {
  const api = await engine;
  const requests = [];
  const device = {
    features: new Set(),
    limits: {},
    createRenderPipelineAsync(descriptor) {
      let fulfill;
      let reject;
      const promise = new Promise((yes, no) => {
        fulfill = yes;
        reject = no;
      });
      requests.push({ descriptor, fulfill, reject });
      return promise;
    },
  };
  const pipelines = new api.WebGPURenderPipelineCache(
    device,
    "cloud steady test",
    16,
    null,
    { sequenceSharedFragmentStages: false },
  );
  const stock = {},
    warm = {},
    vertex = {};
  const cache = {
    device,
    marchPipelines: new Map([["rgba16float:768", stock]]),
    maskShaderModule: vertex,
    marchPipelineLayout: {},
    marchModules: { getOrCreate: () => ({}) },
    weatherProviderBytes: null,
    uniformData: new Float32Array(80),
  };
  const callbacks = new Map();
  const frame = {
    frameNumber: 0,
    passes: { render: true },
    commandsDeferred: 0,
    globeVisible: true,
  };
  const context = {
    _device: device,
    _cloudCache: cache,
    pendingResourceCount: 0,
    webgpuPipelineCache: pipelines,
    resourceGeneration: 1,
    enqueueAfterCommandEncoderSubmit(encoder, fn) {
      callbacks.set(encoder, fn);
      return true;
    },
  };
  const globe = { show: true, tilesLoaded: true, _renderedSurfaceTiles: [{}] };
  const scene = { frameState: frame, globe };
  function view() {
    return { effectiveContext: context, scene };
  }
  function record(owner, number, eligible = true, qualityFlags = 0) {
    cache.uniformData[74] = qualityFlags;
    frame.frameNumber = number;
    scene.view = owner;
    const encoder = {};
    const draw = api.scalarZeroDraw(
      context,
      cache,
      "ordinary source",
      frame,
      owner,
      encoder,
      stock,
      undefined,
      settings,
      qualityFlags,
      factory,
      eligible,
    );
    draw?.onDraw?.();
    return {
      pipeline: draw?.pipeline ?? stock,
      settle: (submitted) => callbacks.get(encoder)?.(submitted),
    };
  }
  return {
    api,
    cache,
    context,
    globe,
    view,
    record,
    requests,
    vertex,
    stock,
    warm,
  };
}

test("scalar-zero waits for two distinct submitted useful frames per view", async () => {
  const f = await fixture();
  const a = f.view(),
    b = f.view();
  f.globe.tilesLoaded = false;
  f.record(a, 1).settle(true);
  f.globe.tilesLoaded = true;
  f.record(a, 2).settle(false);
  f.record(a, 3).settle(true);
  f.record(a, 3).settle(true);
  await turn();
  assert.equal(f.requests.length, 0);
  const committed = f.record(a, 4);
  assert.equal(committed.pipeline, f.stock);
  assert.equal(f.requests.length, 0);
  committed.settle(true);
  await turn();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].descriptor.vertex.module, f.vertex);
  f.requests[0].fulfill(f.warm);
  await turn();
  assert.equal(f.record(a, 5).pipeline, f.warm);
  assert.equal(f.record(b, 6).pipeline, f.stock);
  const stale = f.record(b, 7);
  f.api.releaseScalarZeroView(f.cache, b);
  stale.settle(true);
  assert.equal(f.record(b, 8).pipeline, f.stock);
  assert.equal(f.record(a, 9).pipeline, f.warm);
});

test("the orbital policy retires a rendered lower view and qualifies its return", async () => {
  const f = await fixture();
  const a = f.view();
  const orbital = (height) =>
    f.api.shouldDefaultPhysicalAerial(
      f.api.buildCloudQualityInputs({}, height),
    );
  assert.deepEqual([99999, 100000, 100001].map(orbital), [false, true, true]);
  f.record(a, 1, orbital(200000)).settle(true);
  f.record(a, 2, orbital(200000)).settle(true);
  await turn();
  f.requests[0].fulfill(f.warm);
  await turn();
  assert.equal(f.record(a, 3, orbital(200000)).pipeline, f.warm);
  assert.equal(f.record(a, 4, orbital(1000)).pipeline, f.stock);
  const returning = f.record(a, 5, orbital(200000));
  assert.equal(returning.pipeline, f.stock);
  returning.settle(true);
  const second = f.record(a, 6, orbital(200000));
  assert.equal(second.pipeline, f.stock);
  second.settle(true);
  assert.equal(f.record(a, 7, orbital(200000)).pipeline, f.warm);
});

test("validation failure leaves ordinary available and stops identical speculation", async () => {
  const f = await fixture();
  const a = f.view();
  f.record(a, 1).settle(true);
  f.record(a, 2).settle(true);
  await turn();
  f.requests[0].reject(
    Object.assign(new Error("invalid steady test descriptor"), {
      reason: "validation",
    }),
  );
  await turn();
  for (let n = 3; n < 10; n++) {
    const draw = f.record(a, n);
    assert.equal(draw.pipeline, f.stock);
    draw.settle(true);
    await turn();
  }
  assert.equal(f.requests.length, 1);
  f.context.resourceGeneration++;
  f.record(a, 10).settle(true);
  f.record(a, 11).settle(true);
  await turn();
  assert.equal(
    f.requests.length,
    2,
    "a replacement generation may try independently",
  );
  f.requests[1].fulfill(f.warm);
  await turn();
});

test("a rejected fixed orbital shader recovers the generic shader at the same uploaded quality", async () => {
  const f = await fixture();
  const owner = f.view();
  const flags = 13615;
  const draw = (number) => {
    const recorded = f.record(owner, number, true, flags);
    recorded.settle(true);
    return recorded.pipeline;
  };

  assert.equal(draw(1), f.stock);
  assert.equal(f.requests.length, 0);
  assert.equal(draw(2), f.stock);
  await turn();
  assert.equal(f.requests.length, 1);
  const fixed = f.requests[0];
  fixed.reject(
    Object.assign(new Error("invalid orbital program"), {
      reason: "validation",
    }),
  );
  await turn();
  assert.equal(draw(3), f.stock);
  await turn();
  assert.equal(
    f.requests.length,
    2,
    "the same view requests a fallback for the same word",
  );
  const generic = f.requests[1];
  assert.notEqual(
    generic.descriptor.fragment.module,
    fixed.descriptor.fragment.module,
  );
  assert.equal(
    generic.descriptor.vertex.module,
    fixed.descriptor.vertex.module,
  );
  generic.fulfill(f.warm);
  await turn();
  assert.equal(draw(4), f.warm);
  assert.equal(draw(5), f.warm);
  assert.equal(f.requests.length, 2);
});

test("a qualified fixed-quality view keeps a resident generic shader during compilation and after rejection", async () => {
  const f = await fixture();
  const genericView = f.view();
  const fixedView = f.view();
  const draw = (owner, number, flags) => {
    const recorded = f.record(owner, number, true, flags);
    recorded.settle(true);
    return recorded.pipeline;
  };

  assert.equal(draw(genericView, 1, 16175), f.stock);
  assert.equal(draw(genericView, 2, 16175), f.stock);
  await turn();
  assert.equal(f.requests.length, 1);
  f.requests[0].fulfill(f.warm);
  await turn();
  assert.equal(draw(genericView, 3, 16175), f.warm);
  assert.equal(draw(fixedView, 4, 13615), f.stock);
  assert.equal(draw(fixedView, 5, 13615), f.stock);
  await turn();
  assert.equal(f.requests.length, 2);
  assert.equal(draw(fixedView, 6, 13615), f.warm);
  f.requests[1].reject(
    Object.assign(new Error("invalid orbital program"), {
      reason: "validation",
    }),
  );
  await turn();
  assert.equal(draw(fixedView, 7, 13615), f.warm);
  assert.equal(draw(genericView, 8, 16175), f.warm);
  assert.equal(f.requests.length, 2);
});
