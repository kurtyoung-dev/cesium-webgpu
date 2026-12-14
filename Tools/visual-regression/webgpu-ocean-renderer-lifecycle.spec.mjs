// webgpu-ocean-renderer-lifecycle.spec.mjs — lifecycle, shader-cache deduplication,
// decoupled render-state transitions, steady-state zero-churn, and device-loss
// teardown verification for WebGPUOceanRenderer on top of ocean-fft-device-harness.
//
// @purpose Pins WebGPUOceanRenderer shader-module cache deduplication, decoupled computeGeneration vs renderPipelineGeneration across target-format/MSAA/log-depth toggles, zero per-frame resource churn, and exception-safe GPU handle release on device swap and teardown, with behavioural AssertionError mutants.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/webgpu-ocean-renderer-lifecycle.spec.mjs

import assert from "node:assert/strict";
import test from "node:test";

import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
} from "./lib/ocean-fft-device-harness.mjs";

const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

// GPU buffers one ocean primitive holds on a device, whatever spdMipPyramid
// says: the 26 of the per-level mip merge loop, plus the two downsample
// parameter buffers and the Stockham layer-parameter buffer, plus the two the
// delivered surface shader binds without a define (hydro flow, binding 16;
// toroidal clipmap UBO, binding 17).
const OCEAN_BUFFERS = 31;
const OCEAN_BUFFERS_NOTE =
  '31 live GPU buffers: the merge loop\'s 26, the two downsample parameter buffers, the Stockham layer-parameter buffer, "Ocean hydro-flow disabled placeholder (80 B)" and "Ocean toroidal clipmap UBO (192 B)"';

// Textures one ocean primitive holds on a device: the 11 simulation textures,
// plus the three the delivered surface shader binds without a define (toroidal
// clipmap fallback, binding 18; foam-lace LUT, binding 19; sky probe fallback,
// binding 20).
const OCEAN_TEXTURES = 14;
const OCEAN_TEXTURES_NOTE =
  '14 live textures: the 11 simulation textures, plus "Ocean toroidal clipmap inactive fallback (1x1x10)", "Ocean cellular foam-lace LUT (128x128)" and "Ocean probe unbaked 1x1 rgba16float fallback"';

// Shader modules and compute pipelines one ocean primitive creates on a
// device, whatever spdMipPyramid says: MAIN's set plus the downsample module
// and its compute pipeline.
const OCEAN_SHADER_MODULES = 9;
const OCEAN_SHADER_MODULES_NOTE =
  "9 shader modules: MAIN's 8 (7 compute + 1 surface), plus the downsample module 'Ocean SPD mip', created on both spdMipPyramid arms";
const OCEAN_COMPUTE_PIPELINES = 10;
const OCEAN_COMPUTE_PIPELINES_NOTE =
  "10 compute pipelines: MAIN's 9, plus the downsample pipeline 'Ocean SPD mip pipeline', created on both spdMipPyramid arms";

// Bind groups one ocean primitive creates on a device, whatever spdMipPyramid
// says: the 34 of the per-level mip merge loop, plus the four downsample bind
// groups.
const OCEAN_BIND_GROUPS = 38;
const OCEAN_BIND_GROUPS_NOTE =
  '38 bind groups: MAIN\'s 34, plus the 4 downsample bind groups "Ocean disp SPD mip BG A", "Ocean disp SPD mip BG B", "Ocean slope SPD mip BG A" and "Ocean slope SPD mip BG B", created on both spdMipPyramid arms';

/**
 * Build a controllable recording `GPUDevice` on top of `ocean-fft-device-harness.mjs`'s
 * `createRecordingDevice`, adding shader-module, pipeline-layout, and queue-write
 * counters plus optional deferred async compute/render pipeline queues and
 * throwing `.destroy()` simulation for lost devices.
 *
 * @param {object} [options] Device options.
 * @param {boolean} [options.deferredCompute] Queue `createComputePipelineAsync` promises manually.
 * @param {boolean} [options.deferredRender] Queue `createRenderPipelineAsync` promises manually.
 * @param {boolean} [options.throwOnDestroy] Throw after marking textures/buffers destroyed.
 * @returns {object} Controllable harness device and recorded logs.
 */
function createControllableOceanDevice({
  deferredCompute = false,
  deferredRender = false,
  throwOnDestroy = false,
} = {}) {
  const { device, log } = createRecordingDevice({ asyncPipelines: false });
  const shaderModules = [];
  const pipelineLayouts = [];
  const bufferWrites = [];
  const pendingCompute = [];
  const pendingRender = [];

  const baseCreateShaderModule = device.createShaderModule.bind(device);
  device.createShaderModule = (descriptor) => {
    const mod = baseCreateShaderModule(descriptor);
    shaderModules.push(mod);
    return mod;
  };

  const baseCreatePipelineLayout = device.createPipelineLayout.bind(device);
  device.createPipelineLayout = (descriptor) => {
    const layout = baseCreatePipelineLayout(descriptor);
    pipelineLayouts.push(layout);
    return layout;
  };

  const baseWriteBuffer = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (buffer, bufferOffset, data, dataOffset, size) => {
    bufferWrites.push({ buffer, bufferOffset });
    baseWriteBuffer(buffer, bufferOffset, data, dataOffset, size);
  };

  if (throwOnDestroy) {
    const baseCreateTexture = device.createTexture.bind(device);
    device.createTexture = (descriptor) => {
      const texture = baseCreateTexture(descriptor);
      const baseDestroy = texture.destroy.bind(texture);
      texture.destroy = () => {
        baseDestroy();
        throw new Error(`Device lost before destroying ${texture.label}`);
      };
      return texture;
    };

    const baseCreateBuffer = device.createBuffer.bind(device);
    device.createBuffer = (descriptor) => {
      const buffer = baseCreateBuffer(descriptor);
      const baseDestroy = buffer.destroy.bind(buffer);
      buffer.destroy = () => {
        baseDestroy();
        throw new Error(`Device lost before destroying ${buffer.label}`);
      };
      return buffer;
    };
  }

  device.createComputePipelineAsync = (descriptor) => {
    if (deferredCompute) {
      return new Promise((res, rej) => {
        pendingCompute.push({
          descriptor,
          resolve: () => res(device.createComputePipeline(descriptor)),
          reject: (err) => rej(err),
        });
      });
    }
    return Promise.resolve().then(() =>
      device.createComputePipeline(descriptor),
    );
  };

  device.createRenderPipelineAsync = (descriptor) => {
    if (deferredRender) {
      return new Promise((res, rej) => {
        pendingRender.push({
          descriptor,
          resolve: () => res(device.createRenderPipeline(descriptor)),
          reject: (err) => rej(err),
        });
      });
    }
    return Promise.resolve().then(() =>
      device.createRenderPipeline(descriptor),
    );
  };

  return {
    device,
    log,
    shaderModules,
    pipelineLayouts,
    bufferWrites,
    pendingCompute,
    pendingRender,
  };
}

/**
 * Build a `makeOceanFrameState` with explicit render-state overrides.
 *
 * @param {object} device Recording `GPUDevice`.
 * @param {object} [options] Frame-state and context overrides.
 * @returns {object} Frame state accepted by `updateWebGPUOcean`.
 */
function makeToggledFrameState(
  device,
  {
    frameNumber = 0,
    scenePipelineFormat = "rgba16float",
    msaaSamples = 1,
    formatGeneration = 0,
    useLogDepth = false,
  } = {},
) {
  const fs = makeOceanFrameState(device, {
    frameNumber,
    seconds: frameNumber / 60,
  });
  fs.context.scenePipelineFormat = scenePipelineFormat;
  fs.context._msaaSamples = msaaSamples;
  fs.context._scenePipelineFormatGeneration = formatGeneration;
  fs.context._logDepthWriteEnabled = true;
  fs.useLogDepth = useLogDepth;
  return fs;
}

/**
 * Create a transform for `loadOceanRenderer` that replaces one exact occurrence
 * in the file matching `suffix`.
 *
 * @param {string} suffix File path suffix.
 * @param {string} from Exact substring expected once.
 * @param {string} to Replacement substring.
 * @returns {Function} Transform callable with `.applied()` count.
 */
function mutation(suffix, from, to) {
  let applied = 0;
  const transform = (file, text) => {
    if (!file.endsWith(suffix)) {
      return text;
    }
    const normalized = text.replace(/\r\n/g, "\n");
    const parts = normalized.split(from);
    assert.equal(parts.length, 2, `mutation anchor in ${suffix}: ${from}`);
    applied += 1;
    return parts.join(to);
  };
  transform.applied = () => applied;
  return transform;
}

/**
 * Verify shader-module cache deduplication across multiple ocean primitives on
 * the same device, `useLogDepth` variant compilation, and isolation across
 * distinct devices.
 *
 * @param {object} api Loaded `WebGPUOceanRenderer` module.
 */
async function verifyShaderModuleDeduplication(api) {
  const dev1 = createControllableOceanDevice();
  const primA = makeOceanPrimitive();
  const primB = makeOceanPrimitive();

  api.updateWebGPUOcean(
    primA,
    makeToggledFrameState(dev1.device, {
      frameNumber: 0,
      useLogDepth: false,
    }),
  );
  await flushAsync();
  // 8 compute shaders (init, twiddle, evolve, ping-pong IFFT, Stockham IFFT, merge, foamAdvect, spdMip)
  // + 1 surface render shader (defines = 0) = 9 unique shader modules (OCEAN_CDLOD_INDIRECT stays lazy until gpuIndirectCull = true).
  assert.equal(
    dev1.shaderModules.length,
    OCEAN_SHADER_MODULES,
    `cold initialisation on a device must compile every ocean module: ${OCEAN_SHADER_MODULES_NOTE}`,
  );

  api.updateWebGPUOcean(
    primB,
    makeToggledFrameState(dev1.device, {
      frameNumber: 0,
      useLogDepth: false,
    }),
  );
  await flushAsync();
  assert.equal(
    dev1.shaderModules.length,
    OCEAN_SHADER_MODULES,
    `a second ocean primitive on the same device must reuse every cached module: ${OCEAN_SHADER_MODULES_NOTE}`,
  );

  // Flipping useLogDepth compiles only the LOG_DEPTH variant of OCEAN_SURFACE (+1 = 10).
  api.updateWebGPUOcean(
    primA,
    makeToggledFrameState(dev1.device, {
      frameNumber: 1,
      useLogDepth: true,
    }),
  );
  await flushAsync();
  assert.equal(
    dev1.shaderModules.length,
    OCEAN_SHADER_MODULES + 1,
    `enabling log depth must compile only the LOG_DEPTH surface variant (+1 module): ${OCEAN_SHADER_MODULES_NOTE}`,
  );

  // Flipping primB to log depth and round-tripping primA must hit the cache (0 new compiles).
  api.updateWebGPUOcean(
    primB,
    makeToggledFrameState(dev1.device, {
      frameNumber: 1,
      useLogDepth: true,
    }),
  );
  api.updateWebGPUOcean(
    primA,
    makeToggledFrameState(dev1.device, {
      frameNumber: 2,
      useLogDepth: false,
    }),
  );
  api.updateWebGPUOcean(
    primA,
    makeToggledFrameState(dev1.device, {
      frameNumber: 3,
      useLogDepth: true,
    }),
  );
  await flushAsync();
  assert.equal(
    dev1.shaderModules.length,
    OCEAN_SHADER_MODULES + 1,
    `subsequent log-depth round-trips across primitives on the same device must hit the module cache: ${OCEAN_SHADER_MODULES_NOTE}`,
  );

  // A separate GPUDevice maintains its own module cache rather than sharing handles across devices.
  const dev2 = createControllableOceanDevice();
  const primC = makeOceanPrimitive();
  api.updateWebGPUOcean(
    primC,
    makeToggledFrameState(dev2.device, { frameNumber: 0, useLogDepth: false }),
  );
  await flushAsync();
  assert.equal(
    dev2.shaderModules.length,
    OCEAN_SHADER_MODULES,
    `a distinct GPUDevice must compile its own modules: ${OCEAN_SHADER_MODULES_NOTE}`,
  );

  api.destroyWebGPUOceanResources(primA);
  api.destroyWebGPUOceanResources(primB);
  api.destroyWebGPUOceanResources(primC);
}

/**
 * Verify decoupled render-state transitions:
 *   - pre-toggle resolved render pipeline is NOT drawn on the frame after a toggle;
 *   - older async render pipeline resolving after a toggle is NOT adopted;
 *   - drawn pipeline descriptor reflects exact format, `_msaaSamples`, and `LOG_DEPTH`;
 *   - 20 rapid toggles while compute pipelines are in-flight allocate 0 textures/buffers/bind-groups
 *     and preserve the in-flight compute compilation.
 *
 * @param {object} api Loaded `WebGPUOceanRenderer` module.
 */
async function verifyRenderStateTransitionsAndAsyncGuards(api) {
  const h = createControllableOceanDevice({
    deferredCompute: true,
    deferredRender: true,
  });
  const prim = makeOceanPrimitive();

  // Frame 0: initial cold request (rgba16float, ms=1, ld=0).
  const fs0 = makeToggledFrameState(h.device, {
    frameNumber: 0,
    scenePipelineFormat: "rgba16float",
    msaaSamples: 1,
    formatGeneration: 1,
    useLogDepth: false,
  });
  api.updateWebGPUOcean(prim, fs0);
  assert.equal(
    h.log.liveTextures().length,
    OCEAN_TEXTURES,
    OCEAN_TEXTURES_NOTE,
  );
  assert.equal(h.log.liveBuffers().length, OCEAN_BUFFERS, OCEAN_BUFFERS_NOTE);
  assert.equal(
    h.pendingCompute.length,
    OCEAN_COMPUTE_PIPELINES,
    OCEAN_COMPUTE_PIPELINES_NOTE,
  );
  assert.equal(h.pendingRender.length, 1, "initial render pipeline requested");
  assert.equal(fs0.commandList.length, 0, "no draw before pipelines resolve");

  // Resolve initial compute + render pipelines and draw Frame 1.
  for (const req of h.pendingCompute) {
    req.resolve();
  }
  h.pendingRender[0].resolve();
  await flushAsync();

  const fs1 = makeToggledFrameState(h.device, {
    frameNumber: 1,
    scenePipelineFormat: "rgba16float",
    msaaSamples: 1,
    formatGeneration: 1,
    useLogDepth: false,
  });
  api.updateWebGPUOcean(prim, fs1);
  assert.equal(
    fs1.commandList.length,
    1,
    "draws once initial pipelines resolve",
  );
  const firstDesc = fs1.commandList[0].pipeline.descriptor;
  assert.equal(firstDesc.fragment.targets[0].format, "rgba16float");
  assert.equal(firstDesc.multisample?.count ?? 1, 1);
  assert.equal(
    firstDesc.vertex.module.code.includes("fn csm_writeLogDepth("),
    false,
    "initial non-log-depth surface module must omit csm_writeLogDepth",
  );

  // Frame 2: toggle ONLY context._msaaSamples (1 -> 4) without changing formatGeneration.
  // The pre-toggle ms=1 pipeline MUST NOT be drawn while the ms=4 pipeline is pending.
  const fs2 = makeToggledFrameState(h.device, {
    frameNumber: 2,
    scenePipelineFormat: "rgba16float",
    msaaSamples: 4,
    formatGeneration: 1,
    useLogDepth: false,
  });
  api.updateWebGPUOcean(prim, fs2);
  assert.equal(
    h.log.textures.length,
    OCEAN_TEXTURES,
    `MSAA toggle must reuse its FFT textures (${OCEAN_TEXTURES_NOTE})`,
  );
  assert.equal(
    fs2.commandList.length,
    0,
    "pre-toggle resolved render pipeline must NOT be drawn on the frame immediately after a toggle",
  );
  assert.equal(
    h.pendingRender.length,
    2,
    "MSAA toggle on context._msaaSamples must enqueue a new render pipeline request",
  );

  // Frame 3: before pendingRender[1] (ms=4, rgba16float, ld=0) resolves, toggle again to
  // bgra8unorm + useLogDepth=true (pendingRender[2]).
  const fs3 = makeToggledFrameState(h.device, {
    frameNumber: 3,
    scenePipelineFormat: "bgra8unorm",
    msaaSamples: 4,
    formatGeneration: 2,
    useLogDepth: true,
  });
  api.updateWebGPUOcean(prim, fs3);
  assert.equal(h.pendingRender.length, 3);

  // Resolve the superseded pendingRender[1] AFTER the second toggle: it must NOT be adopted.
  h.pendingRender[1].resolve();
  await flushAsync();
  assert.equal(
    prim._webgpuCache.renderPipeline,
    null,
    "superseded async render pipeline resolving after a toggle must NOT be adopted",
  );
  assert.equal(
    prim._webgpuCache.renderPipelineRequestPending,
    true,
    "superseded resolution must leave the live request's pending flag intact",
  );

  const fs4 = makeToggledFrameState(h.device, {
    frameNumber: 4,
    scenePipelineFormat: "bgra8unorm",
    msaaSamples: 4,
    formatGeneration: 2,
    useLogDepth: true,
  });
  api.updateWebGPUOcean(prim, fs4);
  assert.equal(
    fs4.commandList.length,
    0,
    "superseded render pipeline must not be drawn before the current generation resolves",
  );

  // Now resolve the live request pendingRender[2] and verify the drawn pipeline descriptor.
  h.pendingRender[2].resolve();
  await flushAsync();
  const fs5 = makeToggledFrameState(h.device, {
    frameNumber: 5,
    scenePipelineFormat: "bgra8unorm",
    msaaSamples: 4,
    formatGeneration: 2,
    useLogDepth: true,
  });
  api.updateWebGPUOcean(prim, fs5);
  assert.equal(fs5.commandList.length, 1, "draws once current toggle resolves");
  const toggledDesc = fs5.commandList[0].pipeline.descriptor;
  assert.equal(
    toggledDesc.fragment.targets[0].format,
    "bgra8unorm",
    "drawn pipeline target format must match toggled context.scenePipelineFormat",
  );
  assert.equal(
    toggledDesc.multisample?.count ?? 1,
    4,
    "drawn pipeline multisample.count must match toggled context._msaaSamples",
  );
  assert.equal(
    toggledDesc.vertex.module.code.includes("fn csm_writeLogDepth("),
    true,
    "drawn pipeline shader module must include LOG_DEPTH code when useLogDepth is true",
  );
  assert.equal(
    h.log.textures.length,
    OCEAN_TEXTURES,
    `zero texture churn across toggles (${OCEAN_TEXTURES_NOTE})`,
  );
  assert.equal(
    h.log.buffers.length,
    OCEAN_BUFFERS,
    "zero buffer churn across toggles",
  );
  api.destroyWebGPUOceanResources(prim);

  // Now verify 20 rapid toggles WHILE initial compute pipelines are still in-flight:
  // zero resource growth and compute compilation survives uninterrupted.
  const hInFlight = createControllableOceanDevice({
    deferredCompute: true,
    deferredRender: true,
  });
  const primInFlight = makeOceanPrimitive();
  api.updateWebGPUOcean(
    primInFlight,
    makeToggledFrameState(hInFlight.device, {
      frameNumber: 0,
      scenePipelineFormat: "rgba16float",
      msaaSamples: 1,
      formatGeneration: 0,
      useLogDepth: false,
    }),
  );
  const baseTextures = hInFlight.log.textures.length;
  const baseBuffers = hInFlight.log.buffers.length;
  const baseBindGroups = hInFlight.log.bindGroups.length;
  const baseLayouts = hInFlight.pipelineLayouts.length;
  const coldRenderGeneration =
    primInFlight._webgpuCache.renderPipelineGeneration;
  assert.equal(hInFlight.pendingRender.length, 1);
  assert.equal(baseTextures, OCEAN_TEXTURES, OCEAN_TEXTURES_NOTE);
  assert.equal(baseBuffers, OCEAN_BUFFERS, OCEAN_BUFFERS_NOTE);
  assert.equal(baseBindGroups, OCEAN_BIND_GROUPS, OCEAN_BIND_GROUPS_NOTE);

  for (let i = 1; i <= 20; i++) {
    api.updateWebGPUOcean(
      primInFlight,
      makeToggledFrameState(hInFlight.device, {
        frameNumber: i,
        scenePipelineFormat: i % 2 === 0 ? "rgba16float" : "bgra8unorm",
        msaaSamples: i % 3 === 0 ? 4 : 1,
        formatGeneration: i,
        useLogDepth: i % 2 === 1,
      }),
    );
  }

  assert.equal(
    hInFlight.log.textures.length,
    baseTextures,
    "20 render-state toggles must allocate 0 GPUTextures",
  );
  assert.equal(
    hInFlight.log.liveTextures().length,
    OCEAN_TEXTURES,
    `all ${OCEAN_TEXTURES} GPUTextures remain live across 20 toggles (${OCEAN_TEXTURES_NOTE})`,
  );
  assert.equal(
    hInFlight.log.buffers.length,
    baseBuffers,
    "20 render-state toggles must allocate 0 GPUBuffers",
  );
  assert.equal(
    hInFlight.log.liveBuffers().length,
    OCEAN_BUFFERS,
    `all ${OCEAN_BUFFERS} GPUBuffers remain live across 20 toggles`,
  );
  assert.equal(
    hInFlight.log.bindGroups.length,
    baseBindGroups,
    "20 render-state toggles must allocate 0 GPUBindGroups",
  );
  assert.equal(
    hInFlight.pipelineLayouts.length,
    baseLayouts,
    "20 render-state toggles must reuse the existing GPUPipelineLayout",
  );
  assert.equal(
    hInFlight.pendingCompute.length,
    OCEAN_COMPUTE_PIPELINES,
    `20 render-state toggles must not re-request compute pipelines: ${OCEAN_COMPUTE_PIPELINES_NOTE}`,
  );
  assert.equal(primInFlight._webgpuCache.computeGeneration, 1);
  assert.equal(
    primInFlight._webgpuCache.renderPipelineGeneration,
    coldRenderGeneration + 20,
  );
  assert.equal(
    hInFlight.pendingRender.length,
    21,
    "one initial request and one per toggle",
  );

  // Resolve the original 9 compute promises and the final render promise: ocean draws!
  for (const req of hInFlight.pendingCompute) {
    req.resolve();
  }
  hInFlight.pendingRender.at(-1).resolve();
  await flushAsync();

  const fsAfter20 = makeToggledFrameState(hInFlight.device, {
    frameNumber: 21,
    scenePipelineFormat: "rgba16float",
    msaaSamples: 1,
    formatGeneration: 20,
    useLogDepth: false,
  });
  api.updateWebGPUOcean(primInFlight, fsAfter20);
  assert.equal(
    primInFlight._webgpuCache.computePipelinesReady,
    true,
    "in-flight compute pipelines from before render-state toggles must still adopt cleanly",
  );
  assert.equal(fsAfter20.commandList.length, 1);
  api.destroyWebGPUOceanResources(primInFlight);
}

/**
 * Verify 10 steady-state frames produce zero buffer/bind-group/texture allocations,
 * update the persistent 256 B `cameraUniformBuffer` via `queue.writeBuffer`, and
 * reuse the single persistent `renderBindGroup`.
 *
 * @param {object} api Loaded `WebGPUOceanRenderer` module.
 */
async function verifySteadyStateZeroChurn(api) {
  const h = createControllableOceanDevice();
  const prim = makeOceanPrimitive();

  // Frame 0 requests async pipelines; flush resolves them; Frame 1 runs first bake + draw.
  api.updateWebGPUOcean(
    prim,
    makeToggledFrameState(h.device, { frameNumber: 0 }),
  );
  await flushAsync();
  const fsWarm = makeToggledFrameState(h.device, { frameNumber: 1 });
  api.updateWebGPUOcean(prim, fsWarm);
  assert.equal(fsWarm.commandList.length, 1);

  const persistentRenderBGs = [...prim._webgpuCache.renderBindGroups];
  assert.equal(persistentRenderBGs.length, 2);
  assert.ok(persistentRenderBGs[0] && persistentRenderBGs[1]);
  assert.notEqual(persistentRenderBGs[0], persistentRenderBGs[1]);
  assert.ok(persistentRenderBGs.includes(fsWarm.commandList[0].bindGroups[0]));
  const cameraUB = h.log.buffers.find((b) => b.label === "Ocean camera UB");
  assert.ok(cameraUB, "persistent cameraUniformBuffer must exist");
  assert.equal(cameraUB.size, 256, "cameraUniformBuffer must be 256 bytes");

  const texBefore = h.log.textures.length;
  const bufBefore = h.log.buffers.length;
  const bgBefore = h.log.bindGroups.length;
  const plBefore = h.log.pipelines.length;
  const cameraWritesBefore = h.bufferWrites.filter(
    (w) => w.buffer === cameraUB,
  ).length;

  for (let f = 2; f < 12; f++) {
    const fs = makeToggledFrameState(h.device, { frameNumber: f });
    api.updateWebGPUOcean(prim, fs);
    assert.equal(fs.commandList.length, 1);
    assert.equal(
      fs.commandList[0],
      fsWarm.commandList[0],
      "one live View reuses its draw command",
    );
    assert.ok(
      persistentRenderBGs.includes(fs.commandList[0].bindGroups[0]),
      `steady-state frame ${f} must reuse the pre-built ping-pong renderBindGroups`,
    );
  }

  const cameraWritesAfter = h.bufferWrites.filter(
    (w) => w.buffer === cameraUB,
  ).length;
  assert.equal(
    h.log.textures.length,
    texBefore,
    "0 GPUTexture allocations across 10 steady-state frames",
  );
  assert.equal(
    h.log.buffers.length,
    bufBefore,
    "0 GPUBuffer allocations across 10 steady-state frames",
  );
  assert.equal(
    h.log.bindGroups.length,
    bgBefore,
    "0 GPUBindGroup allocations across 10 steady-state frames",
  );
  assert.equal(
    h.log.pipelines.length,
    plBefore,
    "0 pipeline compilations across 10 steady-state frames",
  );
  assert.equal(
    cameraWritesAfter - cameraWritesBefore,
    10,
    "cameraUniformBuffer must be updated via queue.writeBuffer once per steady-state frame",
  );
  const resolved = fsWarm.commandList[0].bindGroupResolvers[0]();
  assert.ok(persistentRenderBGs.includes(resolved));
  assert.equal(
    h.log.bindGroups.length,
    bgBefore,
    "resolving the active draw must reuse its persistent group",
  );
  assert.deepEqual(
    h.log.bindGroups
      .filter((group) => group.label.startsWith("Ocean render BG"))
      .map((group) => group.label),
    ["Ocean render BG [0]", "Ocean render BG [1]"],
  );
  assert.equal(
    resolved.resolvedEntries.find((entry) => entry.binding === 0).buffer,
    cameraUB,
  );
  assert.equal(cameraUB.destroyed, false);

  api.destroyWebGPUOceanResources(prim);
  assert.equal(cameraUB.destroyed, true);
}

/**
 * Verify replacing the device on one persistent context and destroying its primitive
 * destroy all 14 `GPUTexture`s and 31 `GPUBuffer`s even when `.destroy()` throws on
 * a lost device.
 *
 * @param {object} api Loaded `WebGPUOceanRenderer` module.
 */
async function verifyDeviceSwapAndTeardown(api) {
  const dev1 = createControllableOceanDevice({ throwOnDestroy: true });
  const dev2 = createControllableOceanDevice({ throwOnDestroy: true });
  const prim = makeOceanPrimitive();
  const fs0 = makeToggledFrameState(dev1.device);
  const context = fs0.context;
  const view = {};
  fs0.view = view;
  const frame = (frameNumber) => {
    const next = makeToggledFrameState(context.device, { frameNumber });
    next.context = context;
    next.view = view;
    return next;
  };
  api.updateWebGPUOcean(prim, fs0);
  await flushAsync();
  const fs1 = frame(1);
  api.updateWebGPUOcean(prim, fs1);
  assert.equal(fs1.commandList.length, 1);
  assert.equal(
    dev1.log.liveTextures().length,
    OCEAN_TEXTURES,
    OCEAN_TEXTURES_NOTE,
  );
  assert.equal(dev1.log.liveBuffers().length, OCEAN_BUFFERS);

  context.device = dev2.device;
  assert.doesNotThrow(
    () => api.updateWebGPUOcean(prim, frame(2)),
    "device-swap re-initialisation must swallow lost-device .destroy() exceptions",
  );
  assert.equal(
    dev1.log.liveTextures().length,
    0,
    `device swap must destroy all ${OCEAN_TEXTURES} GPUTextures on the retired device before reallocating (${OCEAN_TEXTURES_NOTE})`,
  );
  assert.equal(
    dev1.log.liveBuffers().length,
    0,
    `device swap must destroy all ${OCEAN_BUFFERS} GPUBuffers on the retired device before reallocating`,
  );
  assert.equal(
    dev2.log.liveTextures().length,
    OCEAN_TEXTURES,
    OCEAN_TEXTURES_NOTE,
  );
  assert.equal(dev2.log.liveBuffers().length, OCEAN_BUFFERS);

  await flushAsync();
  const fs2 = frame(3);
  api.updateWebGPUOcean(prim, fs2);
  assert.equal(
    fs2.commandList.length,
    1,
    "primitive must draw cleanly after recovering onto replacement GPUDevice",
  );

  assert.doesNotThrow(
    () => api.destroyWebGPUOceanResources(prim),
    "destroyWebGPUOceanResources must swallow lost-device .destroy() exceptions",
  );
  assert.equal(prim._webgpuCache, undefined);
  assert.equal(
    dev2.log.liveTextures().length,
    0,
    "destroyWebGPUOceanResources must leave 0 live GPUTextures",
  );
  assert.equal(
    dev2.log.liveBuffers().length,
    0,
    "destroyWebGPUOceanResources must leave 0 live GPUBuffers",
  );
}

/**
 * Run the complete behavioural lifecycle contract against `api`.
 *
 * @param {object} api Loaded `WebGPUOceanRenderer` module.
 */
async function verifyFullLifecycleContract(api) {
  await verifyShaderModuleDeduplication(api);
  await verifyRenderStateTransitionsAndAsyncGuards(api);
  await verifySteadyStateZeroChurn(api);
  await verifyDeviceSwapAndTeardown(api);
}

test("1. shader module cache deduplicates all 6 compute shaders and OCEAN_SURFACE variants per GPUDevice", async () => {
  const api = await loadOceanRenderer();
  await verifyShaderModuleDeduplication(api);
});

test("2. render-state transitions decouple renderPipelineGeneration from computeGeneration, reject stale async resolutions, and draw matching descriptors", async () => {
  const api = await loadOceanRenderer();
  await verifyRenderStateTransitionsAndAsyncGuards(api);
});

test("3. steady-state frames allocate zero textures/buffers/bind-groups and update persistent 256B cameraUniformBuffer", async () => {
  const api = await loadOceanRenderer();
  await verifySteadyStateZeroChurn(api);
});

test("4. device replacement on one context and primitive teardown release 11 textures and 26 buffers even when destroy throws", async () => {
  const api = await loadOceanRenderer();
  await verifyDeviceSwapAndTeardown(api);
});

test("destroying the primitive releases the mip resources of both spdMipPyramid arms: the merge loop's step buffers and the downsample parameter buffers", async () => {
  const api = await loadOceanRenderer();
  for (const overrides of [{}, { spdMipPyramid: true }]) {
    const h = createControllableOceanDevice();
    const buffersBefore = h.log.liveBuffers().length;
    const texturesBefore = h.log.liveTextures().length;
    const prim = makeOceanPrimitive(overrides);
    api.updateWebGPUOcean(prim, makeToggledFrameState(h.device));
    await flushAsync();
    api.updateWebGPUOcean(
      prim,
      makeToggledFrameState(h.device, { frameNumber: 1 }),
    );
    const live = h.log.liveBuffers().map((b) => b.label);
    assert.equal(
      live.filter((label) => /^Ocean slope mip \d$/.test(label)).length,
      8,
      "one merge step buffer per mip level",
    );
    assert.equal(
      live.filter((label) => label.startsWith("Ocean SPD mip params")).length,
      2,
      "the two downsample parameter buffers",
    );
    assert.equal(h.log.liveBuffers().length, buffersBefore + OCEAN_BUFFERS);

    // The bind-group census of one cold initialisation, pipelines in flight.
    const cold = createControllableOceanDevice({
      deferredCompute: true,
      deferredRender: true,
    });
    const coldPrim = makeOceanPrimitive(overrides);
    api.updateWebGPUOcean(coldPrim, makeToggledFrameState(cold.device));
    assert.equal(
      cold.log.bindGroups.length,
      OCEAN_BIND_GROUPS,
      OCEAN_BIND_GROUPS_NOTE,
    );
    api.destroyWebGPUOceanResources(coldPrim);

    api.destroyWebGPUOceanResources(prim);
    assert.equal(h.log.liveBuffers().length, buffersBefore);
    assert.equal(h.log.liveTextures().length, texturesBefore);
  }
});

test("replacing one context's device preserves the peer View's original surface and draw bindings", async () => {
  const api = await loadOceanRenderer();
  const old = createControllableOceanDevice({ throwOnDestroy: true });
  const next = createControllableOceanDevice();
  const prim = makeOceanPrimitive();
  const migrant = makeToggledFrameState(old.device);
  const peer = makeToggledFrameState(old.device);
  migrant.view = {};
  peer.view = {};
  function update(frame) {
    frame.commandList.length = 0;
    api.updateWebGPUOcean(prim, frame);
    return frame.commandList[0];
  }
  update(migrant);
  await flushAsync();
  const migrantDraw = update(migrant);
  const peerDraw = update(peer);
  const peerGroup = peerDraw.bindGroups[0];
  const get = (group, index) =>
    group.resolvedEntries.find((entry) => entry.binding === index);
  const params = get(peerGroup, 0).buffer;
  const surface = get(peerGroup, 2).texture;
  const retired = get(migrantDraw.bindGroups[0], 0).buffer;
  assert.notEqual(params, retired);
  assert.equal(get(migrantDraw.bindGroups[0], 2).texture, surface);
  assert.equal(old.log.liveBuffers().length, OCEAN_BUFFERS + 3);

  migrant.context.device = next.device;
  update(migrant);
  assert.equal(retired.destroyed, true);
  assert.equal(params.destroyed, false);
  assert.equal(surface.destroyed, false);
  assert.equal(
    old.log.liveTextures().length,
    OCEAN_TEXTURES,
    OCEAN_TEXTURES_NOTE,
  );
  assert.equal(old.log.liveBuffers().length, OCEAN_BUFFERS);
  assert.equal(update(peer), peerDraw);
  assert.equal(peerDraw.bindGroupResolvers[0](), peerGroup);

  await flushAsync();
  const replacement = update(migrant);
  assert.notEqual(get(replacement.bindGroups[0], 2).texture, surface);
  assert.equal(
    next.log.liveTextures().length,
    OCEAN_TEXTURES,
    OCEAN_TEXTURES_NOTE,
  );
  api.releaseOceanViewResources(peer.context, peer.view);
  assert.equal(old.log.liveTextures().length + old.log.liveBuffers().length, 0);
  assert.equal(update(migrant), replacement);
  api.destroyWebGPUOceanResources(prim);
  assert.equal(
    next.log.liveTextures().length + next.log.liveBuffers().length,
    0,
  );
});

// ───────────────────── Behavioural Mutant Suite (ERR_ASSERTION) ─────────────────────

const RENDERER = "Renderer/WebGPU/WebGPUOceanRenderer.ts";
const OWNERSHIP = "Renderer/WebGPU/WebGPUOceanOwnership.ts";
const CHAIN = "Renderer/WebGPU/WebGPUOceanComputeChain.ts";
const LIFECYCLE = "Renderer/WebGPU/WebGPUOceanLifecycle.ts";
// The render-pipeline resolve and the surface descriptor (its shader defines)
// are built here for the renderer.
const PIPELINE_SETUP = "Renderer/WebGPU/WebGPUOceanPipelineSetup.ts";

/**
 * Assert that a source mutation compiles cleanly, applies exactly once, and
 * fails the behavioural lifecycle contract with `assert.AssertionError`
 * (`ERR_ASSERTION`), never `TypeError` or a build error.
 *
 * @param {string} label Mutant identifier.
 * @param {Function} transform `mutation(...)` transform.
 * @param {Function} [verify] Contract that exercises the mutation.
 * @param {RegExp} [expectedFailure] Expected behavioural failure.
 */
async function assertMutantFailsWithAssertionError(
  label,
  transform,
  verify = verifyFullLifecycleContract,
  expectedFailure,
) {
  const mutatedApi = await loadOceanRenderer({ transform });
  assert.equal(
    transform.applied(),
    1,
    `${label}: mutation anchor must apply once`,
  );
  await assert.rejects(
    () => verify(mutatedApi),
    (err) => {
      assert.ok(
        err instanceof assert.AssertionError,
        `${label} must fail with AssertionError, got ${err?.constructor?.name}: ${err?.message}`,
      );
      assert.equal(err.code, "ERR_ASSERTION");
      if (expectedFailure) {
        assert.match(err.message, expectedFailure);
      }
      return true;
    },
  );
}

test("MUTANT MA: keeping stale cache.renderPipeline across a render-state toggle fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "MA (stale renderPipeline drawn post-toggle)",
    mutation(
      LIFECYCLE,
      "  cache.renderPipelineDescriptor = renderPipelineDescriptor;\n  cache.renderPipeline = null;",
      "  cache.renderPipelineDescriptor = renderPipelineDescriptor;\n  // cache.renderPipeline kept non-null",
    ),
  );
});

test("MUTANT MB: guarding tryResolveRenderPipeline on computeGeneration instead of renderPipelineGeneration fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "MB (superseded async render pipeline adopted)",
    mutation(
      PIPELINE_SETUP,
      "  const generation = cache.renderPipelineGeneration;\n  const resolved = (p: GPURenderPipeline): void => {\n    if (cache.renderPipelineGeneration !== generation) {",
      "  const generation = cache.computeGeneration;\n  const resolved = (p: GPURenderPipeline): void => {\n    if (cache.computeGeneration !== generation) {",
    ),
  );
});

test("MUTANT MD: omitting the outgoing context release on device replacement leaks its textures", async () => {
  await assertMutantFailsWithAssertionError(
    "MD (device-swap leak)",
    mutation(
      OWNERSHIP,
      "    destroyOceanContextResources(context);\n    contextState = undefined;",
      "    contextState = undefined;",
    ),
    verifyDeviceSwapAndTeardown,
    /device swap must destroy all 14 GPUTextures/,
  );
});

test("MUTANT MF2a: disabling same-device render-only transition branch fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "MF2a (inert render-state transition)",
    mutation(
      RENDERER,
      "  if (\n    hasOceanRenderStateChanged(\n      draw,",
      "  if (\n    !draw.renderPipelineDescriptor && hasOceanRenderStateChanged(\n      draw,",
    ),
    verifyRenderStateTransitionsAndAsyncGuards,
    /pre-toggle resolved render pipeline must NOT be drawn/,
  );
});

test("MUTANT MF2b: reverting render-state toggle to full initializeOceanResources allocates compute resources and fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "MF2b (full re-init on render-state toggle)",
    mutation(
      RENDERER,
      "    rebuildOceanRenderPipelineState(\n      draw,",
      "    if (draw.renderPipelineDescriptor) initializeOceanResources(context, device, cache);\n    rebuildOceanRenderPipelineState(\n      draw,",
    ),
    verifyRenderStateTransitionsAndAsyncGuards,
    /MSAA toggle must reuse its FFT textures/,
  );
});

test("MUTANT MH: bumping computeGeneration on render-only transition drops in-flight compute pipelines and fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "MH (computeGeneration coupled to render transition)",
    mutation(
      LIFECYCLE,
      "  cache.renderPipelineGeneration += 1;\n  cache.renderShaderModule = renderModule;",
      "  cache.computeGeneration += 1;\n  cache.renderPipelineGeneration += 1;\n  cache.renderShaderModule = renderModule;",
    ),
  );
});

test("MUTANT MJa: omitting ShaderDefine.LOG_DEPTH on OCEAN_SURFACE fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "MJa (missing LOG_DEPTH define)",
    mutation(
      PIPELINE_SETUP,
      "    logDepthActive ? ShaderDefine.LOG_DEPTH : 0,",
      "    false && logDepthActive ? ShaderDefine.LOG_DEPTH : 0,",
    ),
  );
});

test("MUTANT MJb: ignoring context._msaaSamples fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "MJb (ignoring context._msaaSamples)",
    mutation(
      RENDERER,
      "  const sampleCount = ctxState._msaaSamples ?? 1;",
      "  const sampleCount = 1;",
    ),
  );
});

test("MUTANT ML-dedupe: bypassing per-device shader-module cache deduplication fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "ML-dedupe (per-primitive shader module recompilation)",
    mutation(
      CHAIN,
      "  let cache = _oceanShaderModuleCaches.get(device);",
      "  let cache = undefined && _oceanShaderModuleCaches.get(device);",
    ),
  );
});

test("MUTANT M-churn: re-creating renderBindGroup per steady-state frame fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "M-churn (per-frame createBindGroup)",
    mutation(
      "Renderer/WebGPU/WebGPUOceanPipelineSetup.ts",
      "  if (!draw.renderBindGroup) {",
      "  if (true || !draw.renderBindGroup) {",
    ),
    verifySteadyStateZeroChurn,
    /must reuse the pre-built ping-pong renderBindGroups/,
  );
});

test("MUTANT M-destroy-throw: unguarded .destroy() on lost-device handles fails with AssertionError", async () => {
  await assertMutantFailsWithAssertionError(
    "M-destroy-throw (unguarded handle.destroy)",
    mutation(
      LIFECYCLE,
      "  try {\n    handle.destroy();\n  } catch {\n    // Lost-device handles may throw on destroy; continue releasing remaining resources.\n  }",
      "  handle.destroy();",
    ),
  );
});
