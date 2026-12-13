/**
 * @purpose Pins that the volumetric fog composite pipeline is asked of the central render pipeline cache only in the format the composite draws to (bgra8unorm, rgba16float, rgba8unorm), never in the descriptor's bgra8unorm placeholder on a page drawing to another format; that the request is made in the first fog frame and counted among the cache's pending pipelines (the count the probe kit's pending-pipeline wait reads); and that the composite draws with the cached pipeline once it is ready.
 * @status ACTIVE
 *
 * Drives the real fog renderer and the real render pipeline cache over a
 * recording device whose asynchronous pipeline creations resolve only when the
 * test releases them. Each frame runs the fog's update and then its composite,
 * the order the environmental-effects chain calls them in.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  installWebGPUModuleHooks,
  recordingDevice,
} from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const engineSource = resolve(directory, "../../packages/engine/Source");
const load = (path) => import(pathToFileURL(resolve(engineSource, path)).href);

const fogRenderer = await load(
  "Renderer/WebGPU/WebGPUVolumetricFogRenderer.ts",
);
const { WebGPURenderPipelineCache } = await load(
  "Renderer/WebGPU/WebGPURenderPipelineCache.ts",
);

const COMPOSITE_PIPELINE = "VolumetricFog_CompositePipeline";
const CACHE_REQUESTS = ["getPipeline", "getPipelineSync", "warm", "warmAsync"];

const targetFormatOf = (descriptor) =>
  descriptor?.fragment?.targets?.[0]?.format;

/** Lets every settled promise run its reactions. */
async function flush() {
  for (let i = 0; i < 8; i++) {
    await new Promise((done) => setImmediate(done));
  }
}

/**
 * Runs two fog frames whose composite draws to `outputFormat`, releasing the
 * pipeline creations between them, and records every request for the fog
 * composite pipeline the cache and the device received.
 */
async function fogCompositeFrames(outputFormat) {
  const { device, passes } = recordingDevice({
    limits: {
      maxStorageBufferBindingSize: 2 ** 31,
      maxComputeInvocationsPerWorkgroup: 1024,
    },
  });
  const deviceCompositeCreations = [];
  const asyncCreations = [];
  const releases = [];
  device.createRenderPipelineAsync = (descriptor) => {
    asyncCreations.push(descriptor.label);
    if (descriptor.label === COMPOSITE_PIPELINE) {
      deviceCompositeCreations.push(targetFormatOf(descriptor));
    }
    return new Promise((done) => {
      releases.push(() => done(device.createRenderPipeline(descriptor)));
    });
  };
  const cache = new WebGPURenderPipelineCache(
    device,
    "fog-spec",
    undefined,
    null,
    {
      sequenceSharedFragmentStages: false,
    },
  );
  const cacheCompositeRequests = [];
  for (const method of CACHE_REQUESTS) {
    const original = cache[method]?.bind(cache);
    if (!original) {
      continue;
    }
    cache[method] = (descriptor, ...rest) => {
      if (descriptor?.name === COMPOSITE_PIPELINE) {
        cacheCompositeRequests.push(targetFormatOf(descriptor));
      }
      return original(descriptor, ...rest);
    };
  }
  const context = {
    device,
    webgpuComputePipelineCache: null,
    webgpuPipelineCache: cache,
    drawingBufferWidth: 64,
    drawingBufferHeight: 64,
  };
  const frameState = {
    context,
    atmosphericConditions: { volumetricFog: { enabled: true } },
    camera: {
      positionWC: { x: 6378137.0 + 6000.0, y: 0.0, z: 0.0 },
      frustum: { near: 1.0, far: 1.0e7 },
    },
    sunDirectionWC: { x: 0.0, y: 0.6, z: 0.8 },
  };
  const frame = () => {
    try {
      fogRenderer.updateWebGPUVolumetricFog(context, frameState, {});
    } catch {
      // Dispatch encoding past the resource build may need a real device.
    }
    return fogRenderer.compositeWebGPUVolumetricFog(
      context,
      frameState,
      { label: "scene colour" },
      { label: "scene depth" },
      { label: "fog output" },
      outputFormat,
    );
  };
  try {
    const firstFrameDrew = frame();
    const afterFirstFrame = {
      cacheRequests: [...cacheCompositeRequests],
      pending: cache.getStats().pending,
      asyncCreations: asyncCreations.length,
    };
    for (const release of releases.splice(0)) {
      release();
    }
    await flush();
    const secondFrameDrew = frame();
    const compositePass = passes.find(
      (pass) => pass.label === "VolumetricFog_CompositePass",
    );
    return {
      firstFrameDrew,
      afterFirstFrame,
      secondFrameDrew,
      requestedFormats: [
        ...new Set([...cacheCompositeRequests, ...deviceCompositeCreations]),
      ],
      cachedNames: cache.getCachedPipelineNames(),
      compositePipelines: compositePass?.pipelines.map((p) => p.label) ?? [],
      compositeTarget: targetFormatOf(compositePass?.pipelines[0]?.descriptor),
    };
  } finally {
    fogRenderer.destroyWebGPUVolumetricFog(context);
  }
}

test("the fog composite pipeline is asked of the cache in the first fog frame and drawn once ready (bgra8unorm)", async () => {
  const run = await fogCompositeFrames("bgra8unorm");
  assert.equal(run.firstFrameDrew, false);
  assert.ok(
    run.afterFirstFrame.cacheRequests.includes("bgra8unorm"),
    "fog composite: asked of the cache in the first fog frame",
  );
  assert.equal(
    run.afterFirstFrame.pending,
    run.afterFirstFrame.asyncCreations,
    "fog composite: every asynchronous compile is counted among the render pipeline cache's pending pipelines",
  );
  assert.deepEqual(run.requestedFormats, ["bgra8unorm"]);
  assert.ok(run.cachedNames.includes(COMPOSITE_PIPELINE));
  assert.equal(run.secondFrameDrew, true);
  assert.deepEqual(run.compositePipelines, [COMPOSITE_PIPELINE]);
  assert.equal(run.compositeTarget, "bgra8unorm");
});

for (const outputFormat of ["rgba16float", "rgba8unorm"]) {
  test(`the fog composite pipeline is never asked for in the bgra8unorm placeholder on a ${outputFormat} page`, async () => {
    const run = await fogCompositeFrames(outputFormat);
    assert.deepEqual(
      run.requestedFormats,
      [outputFormat],
      `fog composite on a ${outputFormat} page: only its own format is requested`,
    );
    assert.ok(run.afterFirstFrame.cacheRequests.includes(outputFormat));
    assert.equal(run.secondFrameDrew, true);
    assert.equal(run.compositeTarget, outputFormat);
  });
}
