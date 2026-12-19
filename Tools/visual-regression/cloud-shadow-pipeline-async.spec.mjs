// @purpose Drives the asynchronous cloud shadow pipeline (ensureShadowResources, encodeCloudShadowPasses, requestCloudShadowPipeline, createRenderPipelinePreferAsync) on a fake device whose asynchronous compile the test resolves or rejects by hand.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEBGPU = path.resolve(
  here,
  "../../packages/engine/Source/Renderer/WebGPU",
);
const DISPATCH = "WebGPUCloudShadowDispatch.ts";
const read = (name) =>
  fs.readFileSync(path.join(WEBGPU, name), "utf8").split("\r\n").join("\n");

// The shadow path's own modules run real; everything else the dispatch file
// imports is a stub. The cache-type module is replaced by its constants, since
// the stub Proxy cannot stand in for a number.
const REAL = [
  "WebGPUCloudShadowTargets",
  "WebGPUPostProcessEffects",
  "WebGPUBindGroupLayoutHelpers",
  "WebGPUShaderDefines",
];
const CACHE_TYPES_STUB = `
export const CLOUD_SHADOW_CASCADE_COUNT = 3;
export const CLOUD_SHADOW_CASCADE_FOOTPRINTS_M = [60000, 240000, 960000];
export const CLOUD_SHADOW_CASCADE_STEPS = [16, 12, 8];
export const CLOUD_SHADOW_CASCADE_STRIDE_BYTES = 256;
export const CLOUD_SHADOW_CASCADE_STRIDE_FLOATS = 64;
export const CLOUD_SHADOW_FOOTPRINT_M = 60000;
export const CLOUD_SHADOW_FORMAT = "r16float";
export const CLOUD_SHADOW_LIGHT_STEPS = 16;
export const CLOUD_SHADOW_SIZE = 512;
export const CLOUD_SHADOW_UNIFORM_BYTES = 80;
export const WEATHER_TEX_H = 721;
export const WEATHER_TEX_W = 1440;
export const WGS84_EQUATORIAL_RADIUS = 6378137;
export const WGS84_POLAR_RADIUS = 6356752.314245;
export const openCloudFrameAttempts = new WeakMap();
export function timedCloudPass() {}
`;

globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage ??= {
  COPY_SRC: 4,
  COPY_DST: 8,
  UNIFORM: 64,
  STORAGE: 128,
};

// A mutation edits one shipped file as it loads, and its anchor must occur in
// that file exactly once.
function anchored(file, before, after) {
  return (text) => {
    assert.equal(
      text.split(before).length - 1,
      1,
      `${file}: the mutation anchor occurs exactly once`,
    );
    return text.replace(before, () => after);
  };
}

async function loadShadowPath(mutation) {
  const options = {
    path: path.join(WEBGPU, DISPATCH),
    source: read(DISPATCH),
    real: REAL,
    stubSources: { "./WebGPUCloudCacheTypes.js": CACHE_TYPES_STUB },
  };
  if (mutation && mutation.file === DISPATCH) {
    options.mutate = anchored(mutation.file, mutation.before, mutation.after);
    options.label = mutation.label;
  } else if (mutation) {
    options.overrides = [
      {
        basename: mutation.file,
        mutate: anchored(mutation.file, mutation.before, mutation.after),
        label: mutation.label,
      },
    ];
  }
  return bundle(options);
}

const shadowPath = await loadShadowPath();
// The dispatch file imports the monitor as a type only; the context's monitor
// is the real class.
const { AsyncResourceMonitor } = await bundle({
  path: path.join(WEBGPU, "AsyncResourceMonitor.ts"),
  source: read("AsyncResourceMonitor.ts"),
  real: [],
});
const { ShaderDefineExt2 } = await bundle({
  path: path.join(WEBGPU, "WebGPUShaderDefines.ts"),
  source: read("WebGPUShaderDefines.ts"),
  real: [],
});
const CLIPMAP_BIT = ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP;
const CONTEXT_ID = "shadow-spec";
const CONTEXT_LINE = /^\[CesiumJS:webgpu:ctx-shadow-spec\] /;

// Runs every queued promise reaction, so a resolve or reject made by the test
// has reached the engine's handlers when this returns.
const settle = () => new Promise((resolve) => setImmediate(resolve));

function fakeDevice({ asyncCompile = true } = {}) {
  const device = {
    requests: [],
    syncCompiles: [],
    queue: { writeTexture() {} },
    createTexture: (descriptor) => ({
      descriptor,
      createView: () => ({ texture: descriptor.label }),
      destroy() {},
    }),
    createSampler: (descriptor) => ({ descriptor }),
    createBuffer: (descriptor) => ({ descriptor }),
    createBindGroupLayout: (descriptor) => ({ descriptor }),
    createPipelineLayout: (descriptor) => ({ descriptor }),
    createRenderPipeline: (descriptor) => {
      device.syncCompiles.push(descriptor);
      return { descriptor, sync: true };
    },
  };
  if (asyncCompile) {
    device.createRenderPipelineAsync = (descriptor) =>
      new Promise((resolve, reject) => {
        device.requests.push({ descriptor, resolve, reject });
      });
  }
  return device;
}

function cloudCache(device) {
  return {
    device,
    maskShaderModule: { label: "march module A" },
    toroidalClipmap: null,
    selectedMarchDefinesExt2: 0,
    shadowLastRenderKey: "drawn",
    shadowCascadeInitialized: true,
    observability: {},
    cpuStages: { beginStage() {}, endStage() {} },
  };
}

// The same writes the march selection makes when a new march module is
// selected (WebGPUCloudMarchPipelines, requestCloudMarchVariant); it touches no
// shadow state, and the last test pins that block.
function selectMarchModule(cache, module) {
  cache.maskShaderModule = module;
  cache.maskPipeline = null;
}

const LEASE = { usable: true, terminal: false };

function shadowFrame(mod, device, cache, monitor) {
  mod.encodeCloudShadowPasses(
    { id: CONTEXT_ID, asyncResources: monitor },
    device,
    {},
    {},
    cache,
    { cloudCastShadows: true },
    LEASE,
  );
}

async function withErrors(body) {
  const lines = [];
  const original = console.error;
  console.error = (...args) => {
    lines.push(args);
  };
  try {
    return await body(lines);
  } finally {
    console.error = original;
  }
}

const contextLines = (lines) =>
  lines.filter(
    (args) => typeof args[0] === "string" && CONTEXT_LINE.test(args[0]),
  );

async function checkStartup(mod) {
  await withErrors(async (lines) => {
    const device = fakeDevice();
    const cache = cloudCache(device);
    assert.equal(
      mod.ensureShadowResources(device, cache, LEASE),
      false,
      "B3: no shadow pipeline is usable before the first compile resolves",
    );
    shadowFrame(mod, device, cache);
    shadowFrame(mod, device, cache);
    assert.equal(lines.length, 0, "B3: nothing is logged while it compiles");
    assert.equal(device.requests.length, 1, "B2: one request is in flight");
    device.requests[0].resolve({ label: "pipeline A" });
    await settle();
    assert.equal(
      mod.ensureShadowResources(device, cache, LEASE),
      true,
      "B3: the call after the resolve returns true",
    );
    assert.equal(cache.shadowPipeline.label, "pipeline A");
    assert.equal(cache.shadowPipelineRequests.size, 0);
    assert.equal(
      device.syncCompiles.length,
      0,
      "B1: the synchronous compile is never called",
    );
  });
}

async function checkInFlight(mod) {
  const device = fakeDevice();
  const cache = cloudCache(device);
  for (let frame = 0; frame < 4; frame++) {
    mod.ensureShadowResources(device, cache, LEASE);
  }
  assert.equal(
    device.requests.length,
    1,
    "B2: later frames start no second request for the module in flight",
  );
  assert.equal(
    device.requests[0].descriptor.vertex.module,
    cache.maskShaderModule,
  );
}

async function checkRejection(mod) {
  await withErrors(async (lines) => {
    const device = fakeDevice();
    const cache = cloudCache(device);
    shadowFrame(mod, device, cache);
    device.requests[0].reject(new Error("shadow compile failed"));
    await settle();
    assert.equal(
      cache.shadowPipelineRequests.size,
      0,
      "B4: the rejection clears the pending state",
    );
    for (let frame = 0; frame < 3; frame++) {
      shadowFrame(mod, device, cache);
    }
    assert.equal(
      lines.length,
      1,
      "B4: one rejected compile writes exactly one error line in total",
    );
    assert.equal(
      contextLines(lines).length,
      1,
      "B4: that line is in the context form",
    );
    assert.equal(
      device.requests.length,
      1,
      "B4: later frames start no new request for the failed module",
    );
    const next = { label: "march module B" };
    selectMarchModule(cache, next);
    shadowFrame(mod, device, cache);
    assert.equal(
      device.requests.length,
      2,
      "B4: a new march module is requested",
    );
    assert.equal(device.requests[1].descriptor.vertex.module, next);
  });
}

const requestsFor = (device, module) =>
  device.requests.filter(
    (request) => request.descriptor.vertex.module === module,
  );

async function checkModuleFlip(mod) {
  await withErrors(async (lines) => {
    // A, B, A before A settles: A is compiled once and installed on resolve.
    {
      const device = fakeDevice();
      const cache = cloudCache(device);
      const a = cache.maskShaderModule;
      const b = { label: "march module B" };
      shadowFrame(mod, device, cache);
      selectMarchModule(cache, b);
      shadowFrame(mod, device, cache);
      selectMarchModule(cache, a);
      shadowFrame(mod, device, cache);
      assert.equal(
        requestsFor(device, a).length,
        1,
        "G3: flipping back to a module in flight compiles it once",
      );
      assert.equal(device.requests.length, 2);
      requestsFor(device, a)[0].resolve({ label: "pipeline A" });
      await settle();
      assert.equal(
        cache.shadowPipeline?.label,
        "pipeline A",
        "G3: the first compile is installed when it resolves while its module is current",
      );
      requestsFor(device, b)[0].resolve({ label: "pipeline B" });
      await settle();
      assert.equal(cache.shadowPipeline.label, "pipeline A");
    }
    // A fails, the march moves to B and back: A is neither compiled nor logged again.
    {
      const device = fakeDevice();
      const cache = cloudCache(device);
      const a = cache.maskShaderModule;
      shadowFrame(mod, device, cache);
      requestsFor(device, a)[0].reject(new Error("A failed"));
      await settle();
      shadowFrame(mod, device, cache);
      selectMarchModule(cache, { label: "march module B" });
      shadowFrame(mod, device, cache);
      selectMarchModule(cache, a);
      shadowFrame(mod, device, cache);
      shadowFrame(mod, device, cache);
      assert.equal(
        requestsFor(device, a).length,
        1,
        "G3: a failed module is not compiled again when the march flips back",
      );
      assert.equal(lines.length, 1, "G3: nor is it logged again");
    }
    // A fails while B is current: logged once, not compiled again.
    {
      const device = fakeDevice();
      const cache = cloudCache(device);
      const a = cache.maskShaderModule;
      const linesBefore = lines.length;
      shadowFrame(mod, device, cache);
      selectMarchModule(cache, { label: "march module B" });
      shadowFrame(mod, device, cache);
      requestsFor(device, a)[0].reject(new Error("A failed late"));
      await settle();
      shadowFrame(mod, device, cache);
      selectMarchModule(cache, a);
      shadowFrame(mod, device, cache);
      assert.equal(
        requestsFor(device, a).length,
        1,
        "G3: a module that failed while another was current is not compiled again",
      );
      assert.equal(lines.length - linesBefore, 1, "G3: it is logged once");
      // A new cache (a new device brings one) tries the module again.
      const fresh = cloudCache(device);
      fresh.maskShaderModule = a;
      shadowFrame(mod, device, fresh);
      assert.equal(
        requestsFor(device, a).length,
        2,
        "G3: a new cache requests the module again",
      );
    }
  });
}

async function checkMonitor(mod) {
  const monitor = new AsyncResourceMonitor(CONTEXT_ID);
  const events = [];
  monitor.subscribe((event) => events.push(event.kind));
  const device = fakeDevice();
  const cache = cloudCache(device);
  for (let frame = 0; frame < 3; frame++) {
    shadowFrame(mod, device, cache, monitor);
  }
  assert.equal(
    monitor.pendingCount,
    1,
    "G2: the request in flight is registered with the context's monitor",
  );
  assert.deepEqual(events, ["started"], "G2: it is begun once per request");
  device.requests[0].resolve({ label: "pipeline A" });
  await settle();
  assert.equal(monitor.pendingCount, 0, "G2: the resolve settles its token");
  assert.deepEqual(events, ["started", "resolved"]);
  await withErrors(async () => {
    // A second cloud program with nothing drawn yet, so the frame stops at
    // the request.
    const second = cloudCache(device);
    second.maskShaderModule = { label: "march module B" };
    shadowFrame(mod, device, second, monitor);
    assert.equal(monitor.pendingCount, 1);
    device.requests[1].reject(new Error("B failed"));
    await settle();
  });
  assert.equal(monitor.pendingCount, 0, "G2: the rejection settles its token");
  assert.deepEqual(events, ["started", "resolved", "started", "rejected"]);
}

async function checkKeepLastGood(mod) {
  const device = fakeDevice();
  const cache = cloudCache(device);
  mod.ensureShadowResources(device, cache, LEASE);
  device.requests[0].resolve({ label: "pipeline A" });
  await settle();
  cache.shadowLastRenderKey = "drawn";
  cache.shadowCascadeInitialized = true;
  const next = { label: "march module B" };
  selectMarchModule(cache, next);
  for (let frame = 0; frame < 2; frame++) {
    assert.equal(
      mod.ensureShadowResources(device, cache, LEASE),
      true,
      "B5: the pipeline in use stays usable while the new module compiles",
    );
    assert.equal(cache.shadowPipeline.label, "pipeline A");
  }
  assert.equal(cache.shadowLastRenderKey, "drawn");
  assert.equal(
    device.requests.length,
    2,
    "B5: the new module is requested once",
  );
  const layout = device.requests[1].descriptor.layout;
  assert.deepEqual(layout.descriptor.bindGroupLayouts, [
    cache.shadowBindGroupLayout,
  ]);
  device.requests[1].resolve({ label: "pipeline B" });
  await settle();
  assert.equal(cache.shadowPipeline.label, "pipeline B");
  assert.equal(cache.shadowPipelineModule, next);
  assert.equal(
    cache.shadowLastRenderKey,
    undefined,
    "B5: the shadow map is marked for redraw at the swap",
  );
  assert.equal(cache.shadowCascadeInitialized, false);
  assert.equal(device.syncCompiles.length, 0, "B1");
}

async function checkClipmapDrop(mod) {
  const device = fakeDevice();
  const cache = cloudCache(device);
  mod.ensureShadowResources(device, cache, LEASE);
  device.requests[0].resolve({ label: "pipeline A" });
  await settle();
  cache.toroidalClipmap = { bindGroupLayout: { label: "clipmap group 1" } };
  cache.selectedMarchDefinesExt2 = CLIPMAP_BIT;
  selectMarchModule(cache, { label: "march module B" });
  assert.equal(
    mod.ensureShadowResources(device, cache, LEASE),
    false,
    "B5: a pipeline built without clipmap group 1 is dropped when the draw binds it",
  );
  assert.equal(cache.shadowPipeline, null);
  assert.deepEqual(
    device.requests[1].descriptor.layout.descriptor.bindGroupLayouts,
    [cache.shadowBindGroupLayout, cache.toroidalClipmap.bindGroupLayout],
  );
}

async function checkStale(mod) {
  await withErrors(async (lines) => {
    // A resolve for a module that is no longer current.
    {
      const device = fakeDevice();
      const cache = cloudCache(device);
      mod.ensureShadowResources(device, cache, LEASE);
      const next = { label: "march module B" };
      selectMarchModule(cache, next);
      mod.ensureShadowResources(device, cache, LEASE);
      const requestB = cache.shadowPipelineRequests.get(next);
      device.requests[0].resolve({ label: "pipeline A" });
      await settle();
      assert.equal(
        cache.shadowPipeline ?? null,
        null,
        "B6: a stale resolve is discarded",
      );
      assert.deepEqual(
        [...cache.shadowPipelineRequests.entries()],
        [[next, requestB]],
        "B6: it leaves no pending state of its own",
      );
      assert.equal(cache.shadowPipelineFailures.size, 0);
      device.requests[1].resolve({ label: "pipeline B" });
      await settle();
      assert.equal(cache.shadowPipeline.label, "pipeline B");
    }
    // A resolve for a group-0 layout that was replaced while it compiled.
    {
      const device = fakeDevice();
      const cache = cloudCache(device);
      mod.ensureShadowResources(device, cache, LEASE);
      cache.shadowBindGroupLayout = null;
      mod.ensureShadowResources(device, cache, LEASE);
      assert.equal(
        device.requests.length,
        2,
        "B6: the current layout is requested at once",
      );
      assert.deepEqual(
        device.requests[1].descriptor.layout.descriptor.bindGroupLayouts,
        [cache.shadowBindGroupLayout],
      );
      device.requests[0].resolve({ label: "pipeline for the old layout" });
      await settle();
      assert.equal(
        cache.shadowPipeline ?? null,
        null,
        "B6: a stale-layout resolve is discarded",
      );
      assert.equal(
        cache.shadowPipelineRequests.size,
        1,
        "B6: only the current layout's request is in flight",
      );
      device.requests[1].resolve({ label: "pipeline for the new layout" });
      await settle();
      assert.equal(cache.shadowPipeline.label, "pipeline for the new layout");
      assert.equal(cache.shadowPipelineRequests.size, 0);
    }
    // A rejection for a device that is no longer current.
    {
      const device = fakeDevice();
      const cache = cloudCache(device);
      mod.ensureShadowResources(device, cache, LEASE);
      cache.device = fakeDevice();
      device.requests[0].reject(new Error("device lost"));
      await settle();
      assert.equal(
        cache.shadowPipelineRequests.size,
        0,
        "B6: a stale rejection leaves no pending state",
      );
      assert.equal(
        cache.shadowPipelineFailures.size,
        0,
        "B6: a stale rejection records no failure",
      );
    }
    assert.equal(contextLines(lines).length, 0);
  });
}

async function checkSyncFallback(mod) {
  const device = fakeDevice({ asyncCompile: false });
  const cache = cloudCache(device);
  assert.equal(
    mod.ensureShadowResources(device, cache, LEASE),
    true,
    "B7: without an asynchronous compile the pipeline is there after the call",
  );
  assert.equal(device.syncCompiles.length, 1);
  mod.ensureShadowResources(device, cache, LEASE);
  assert.equal(device.syncCompiles.length, 1, "B7: it is compiled once");
}

test("B1 and B3: start-up compiles asynchronously, returns false and logs nothing until the pipeline resolves", () =>
  checkStartup(shadowPath));

test("B2: a request in flight for the current module starts no second one", () =>
  checkInFlight(shadowPath));

test("B4: a rejected compile clears pending, writes one error line in total, is not retried, and a new module is requested", () =>
  checkRejection(shadowPath));

test("B5: the last good pipeline draws until the new module's resolves, then pipeline, module and schedule switch together", () =>
  checkKeepLastGood(shadowPath));

// The shadow draw's bind groups come from `cache.shadowBindGroups`, keyed by
// `cache.shadowBindGroupLayout` (WebGPUCloudShadowDispatch, the
// getOrCreateCloudShadowBindGroup calls), and group 1 is the clipmap's. A
// pipeline built with those same layout objects accepts those bind groups.
async function checkLayoutIdentity(mod) {
  const device = fakeDevice();
  const cache = cloudCache(device);
  const install = async (index, label) => {
    const request = device.requests[index];
    request.resolve({ label, layout: request.descriptor.layout });
    await settle();
  };
  mod.ensureShadowResources(device, cache, LEASE);
  await install(0, "pipeline A");
  const groupZero = cache.shadowBindGroupLayout;
  selectMarchModule(cache, { label: "march module B" });
  mod.ensureShadowResources(device, cache, LEASE);
  await install(1, "pipeline B");
  assert.equal(cache.shadowPipeline.label, "pipeline B");
  assert.equal(cache.shadowBindGroupLayout, groupZero);
  assert.deepEqual(
    cache.shadowPipeline.layout.descriptor.bindGroupLayouts,
    [groupZero],
    "B5: the new module's pipeline is built with the group-0 layout the bind groups are keyed by",
  );
  cache.toroidalClipmap = { bindGroupLayout: { label: "clipmap group 1" } };
  cache.selectedMarchDefinesExt2 = CLIPMAP_BIT;
  selectMarchModule(cache, { label: "march module C" });
  mod.ensureShadowResources(device, cache, LEASE);
  await install(2, "pipeline C");
  assert.equal(cache.shadowPipeline.label, "pipeline C");
  const [zero, one] = cache.shadowPipeline.layout.descriptor.bindGroupLayouts;
  assert.ok(
    zero === groupZero && one === cache.toroidalClipmap.bindGroupLayout,
    "B5: with the clipmap in use, the pipeline also has the clipmap layout the draw binds",
  );
}

test("B5: the pipeline installed for a new module accepts the bind groups the shadow draw uses", () =>
  checkLayoutIdentity(shadowPath));

test("G3: a module flip compiles each module once, and a failed module is neither compiled nor logged again", () =>
  checkModuleFlip(shadowPath));

test("G2: each request is registered with the context's async monitor and settled with it", () =>
  checkMonitor(shadowPath));

test("B5: an old pipeline whose clipmap group no longer matches the draw is dropped at the swap", () =>
  checkClipmapDrop(shadowPath));

test("B6: a resolve or rejection for inputs that are no longer current is discarded and leaves no state", () =>
  checkStale(shadowPath));

test("B7: a device without an asynchronous compile has the pipeline after the same call", () =>
  checkSyncFallback(shadowPath));

const MUTANTS = [
  {
    label: "rejection handler unreachable",
    file: "WebGPUCloudShadowTargets.ts",
    before: "        if (settle() && cache.device === device) {",
    after: "        if (false && settle() && cache.device === device) {",
    check: checkRejection,
    expected: /B4/,
  },
  {
    label: "keep-last-good unreachable",
    file: "WebGPUCloudShadowTargets.ts",
    before:
      "    cache.shadowPipeline &&\n    (cache.shadowPipelineClipmapLayout ?? null) !== clipmapLayout\n  ) {",
    after:
      "    cache.shadowPipeline &&\n    (cache.shadowPipelineModule !== cache.maskShaderModule ||\n      (cache.shadowPipelineClipmapLayout ?? null) !== clipmapLayout)\n  ) {",
    check: checkKeepLastGood,
    expected: /B5/,
  },
  {
    label: "in-flight guard removed",
    file: "WebGPUCloudShadowTargets.ts",
    before: "    (existing?.device === device &&",
    after: "    (false &&\n      existing?.device === device &&",
    check: checkInFlight,
    expected: /B2/,
  },
  {
    label: "in-flight request not re-adopted on a flip back",
    file: "WebGPUCloudShadowTargets.ts",
    before: "    (existing?.device === device &&",
    after: "    (false &&\n      existing?.device === device &&",
    check: checkModuleFlip,
    expected: /G3/,
  },
  {
    label: "failed module retried",
    file: "WebGPUCloudShadowTargets.ts",
    before: "    failures.has(module) ||\n",
    after: "",
    check: checkModuleFlip,
    expected: /G3/,
  },
  {
    label: "module currency inert",
    file: "WebGPUCloudShadowTargets.ts",
    before: "          cache.maskShaderModule === module &&\n",
    after: "",
    check: checkStale,
    expected: /B6/,
  },
  {
    label: "monitor never begun",
    file: "WebGPUCloudShadowTargets.ts",
    before: "  const token = monitor?.begin({",
    after: "  const token = false && monitor?.begin({",
    check: checkMonitor,
    expected: /G2/,
  },
  {
    label: "monitor never resolved",
    file: "WebGPUCloudShadowTargets.ts",
    before: "        if (token) {\n          monitor!.resolve(token);",
    after: "        if (false && token) {\n          monitor!.resolve(token);",
    check: checkMonitor,
    expected: /G2/,
  },
  {
    label: "pipeline built with a different group-0 layout",
    file: "WebGPUCloudShadowTargets.ts",
    before: "      clipmapLayout ? [layout, clipmapLayout] : [layout],",
    after:
      "      clipmapLayout ? [{ ...layout }, clipmapLayout] : [{ ...layout }],",
    check: checkLayoutIdentity,
    expected: /B5/,
  },
  {
    label: "clipmap drop unreachable",
    file: "WebGPUCloudShadowTargets.ts",
    before:
      "    cache.shadowPipeline &&\n    (cache.shadowPipelineClipmapLayout ?? null) !== clipmapLayout\n  ) {",
    after:
      "    false &&\n    cache.shadowPipeline &&\n    (cache.shadowPipelineClipmapLayout ?? null) !== clipmapLayout\n  ) {",
    check: checkClipmapDrop,
    expected: /B5/,
  },
  {
    label: "the compile helper also logs when the caller reports",
    file: "WebGPUPostProcessEffects.ts",
    before: "            onRejected(err);\n            return;\n",
    after: "            onRejected(err);\n",
    check: checkRejection,
    expected: /B4/,
  },
  {
    label: "failure log unreachable",
    file: DISPATCH,
    before: "      if (failure) {",
    after: "      if (false && failure) {",
    check: checkRejection,
    expected: /B4/,
  },
];

for (const mutant of MUTANTS) {
  test(`mutant (${mutant.label}) turns its behaviour red`, async () => {
    const mutated = await loadShadowPath(mutant);
    await assert.rejects(() => mutant.check(mutated), mutant.expected);
  });
}

test("source pin: selecting a new march module writes no shadow state", () => {
  const text = read("WebGPUCloudMarchPipelines.ts");
  const head =
    "if (ready && !emit && !primaryReuse && cache.maskShaderModule !== module) {";
  assert.equal(
    text.split(head).length - 1,
    1,
    "the module swap block is unique",
  );
  const block = text.slice(
    text.indexOf(head),
    text.indexOf("\n  }\n", text.indexOf(head)),
  );
  // The block's writes, comments left out, are exactly the ones
  // selectMarchModule copies.
  const writes = block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^cache\.\w+\s*=/.test(line));
  assert.deepEqual(writes, [
    "cache.maskShaderModule = module;",
    "cache.maskPipeline = null;",
  ]);
  assert.doesNotMatch(block, /shadowPipeline/);
});
