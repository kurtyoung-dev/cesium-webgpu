/// <reference types="@webgpu/types" />
/**
 * Lifecycle, error-reporting, GPU handle release, and decoupled render-only
 * state-transition helpers for `WebGPUOceanRenderer.ts`.
 *
 * Separating compute-resource lifetime (`computeGeneration`) from render-state
 * transitions (`renderPipelineGeneration`) lets scene target-format, MSAA
 * sample-count, and logarithmic-depth toggles rebuild only the surface render
 * pipeline descriptor while preserving the simulation textures, uniform and
 * mesh buffers, persistent render bind group, and any in-flight compute
 * pipeline compilations. On device change or primitive destruction, every owned
 * GPU texture and buffer handle is destroyed behind an exception guard so a
 * lost device cannot wedge recovery.
 *
 * @private
 */
import type { OceanCache } from "./WebGPUOceanComputeChain.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";

export interface OceanLogContext {
  id?: string;
  log?: (level: "error", message: string) => void;
}

/**
 * Report a rejected pipeline creation. Permanent (no debug pragma): a pipeline
 * that never compiles leaves the ocean silently absent, and this line is the
 * only way anyone finds out. The caller logs once and then stays failed, so a
 * broken shader cannot become one error per frame.
 */
export function reportOceanPipelineFailure(
  context: OceanLogContext,
  label: string,
  error: unknown,
): void {
  const reason = error instanceof Error ? error.message : String(error);
  const message = `${label} pipeline creation failed; the FFT ocean will not draw until its resources are re-initialised: ${reason}`;
  if (typeof context.log === "function") {
    context.log("error", message);
  } else {
    console.error(`[CesiumJS:webgpu:${context.id ?? "unknown"}] ${message}`);
  }
}

/**
 * Destroy a GPU texture or buffer handle, swallowing synchronous exceptions
 * thrown by lost or synthetic devices so remaining handles still release.
 */
export function safeDestroyGpuHandle(
  handle: { destroy?: () => void } | null | undefined,
): void {
  if (!handle || typeof handle.destroy !== "function") {
    return;
  }
  try {
    handle.destroy();
  } catch {
    // Lost-device handles may throw on destroy; continue releasing remaining resources.
  }
}

/**
 * Release every GPU texture and buffer owned by `cache` and clear its GPU
 * object references while keeping CPU-side uniform scratch arrays intact for
 * re-initialisation on a replacement device.
 */
export function destroyOceanGpuHandles(cache: OceanCache): void {
  safeDestroyGpuHandle(cache.noiseTexture);
  safeDestroyGpuHandle(cache.h0Texture);
  safeDestroyGpuHandle(cache.twiddleTexture);
  for (const tex of cache.field1) {
    safeDestroyGpuHandle(tex);
  }
  for (const tex of cache.field2) {
    safeDestroyGpuHandle(tex);
  }
  safeDestroyGpuHandle(cache.displacementTexture);
  safeDestroyGpuHandle(cache.slopeTexture);
  for (const tex of cache.foamHistory) {
    safeDestroyGpuHandle(tex);
  }

  safeDestroyGpuHandle(cache.gridVertexBuffer);
  safeDestroyGpuHandle(cache.gridIndexBuffer);
  safeDestroyGpuHandle(cache.cameraUniformBuffer);
  safeDestroyGpuHandle(cache.oceanUniformBuffer);
  safeDestroyGpuHandle(cache.vesselEmitterBuffer);
  safeDestroyGpuHandle(cache.initParamsBuffer);
  safeDestroyGpuHandle(cache.twiddleParamsBuffer);
  safeDestroyGpuHandle(cache.timeParamsBuffer);
  safeDestroyGpuHandle(cache.mergeParamsBuffer);
  safeDestroyGpuHandle(cache.foamAdvectParamsBuffer);
  for (const buf of cache.stepBuffers) {
    safeDestroyGpuHandle(buf);
  }
  for (const buf of cache.mipStepBuffers) {
    safeDestroyGpuHandle(buf);
  }
  if (cache.sliceSlots) {
    for (const slot of cache.sliceSlots.values()) {
      safeDestroyGpuHandle(slot.cameraUB);
      safeDestroyGpuHandle(slot.oceanUB);
    }
    cache.sliceSlots.clear();
  }

  cache.device = null;
  cache.initialized = false;
  cache.hasValidBake = false;
  cache.lastDispatchedTime = Number.NaN;
  cache.activeFoamIndex = 0;
  cache.noiseTexture = null;
  cache.h0Texture = null;
  cache.twiddleTexture = null;
  cache.field1 = [];
  cache.field2 = [];
  cache.displacementTexture = null;
  cache.displacementSampleView = null;
  cache.displacementFallback2DView = null;
  cache.slopeTexture = null;
  cache.slopeSampleView = null;
  cache.foamHistory = [];
  cache.foamSampleViews = [null, null];
  cache.displacementSampler = null;

  cache.initPipeline = null;
  cache.twiddlePipeline = null;
  cache.evolvePipeline = null;
  cache.ifftHPipeline = null;
  cache.ifftVPipeline = null;
  cache.stockhamHPipeline = null;
  cache.stockhamVPipeline = null;
  cache.mergePipeline = null;
  cache.foamAdvectPipeline = null;
  cache.computePipelinesReady = false;
  cache.computePipelinesFailed = false;
  cache.renderPipelineFailed = false;
  cache.readyFrames = 0;

  cache.initBindGroup = null;
  cache.twiddleBindGroup = null;
  cache.evolveBindGroup = null;
  cache.ifftBindGroups1 = [];
  cache.ifftBindGroups2 = [];
  cache.stockhamHBindGroup = null;
  cache.stockhamVBindGroup = null;
  cache.mergeBindGroup = null;
  cache.mipBindGroups = [];
  cache.foamAdvectBindGroups = [null, null];
  cache.ifftBGL = null;

  cache.initParamsBuffer = null;
  cache.twiddleParamsBuffer = null;
  cache.timeParamsBuffer = null;
  cache.mergeParamsBuffer = null;
  cache.foamAdvectParamsBuffer = null;
  cache.stepBuffers = [];
  cache.mipStepBuffers = [];

  cache.gridVertexBuffer = null;
  cache.gridIndexBuffer = null;
  cache.gridIndexCount = 0;
  cache.cameraUniformBuffer = null;
  cache.oceanUniformBuffer = null;
  cache.vesselEmitterBuffer = null;
  cache.renderShaderModule = null;
  cache.renderBindGroupLayout = null;
  cache.renderPipelineLayout = null;
  cache.renderBindGroup = null;
  cache.renderBindGroups = [null, null];
  cache.renderPipeline = null;
  cache.renderPipelineDescriptor = null;
  cache.renderPipelineRequestPending = false;
  cache.command = null;
  cache._scenePipelineFormat = undefined;
  cache._msaaSamples = undefined;
  cache._pipelineFormatGeneration = undefined;
  cache._logDepthEnabled = undefined;
  cache._mrtActive = undefined;
  cache._lastRefractionView = undefined;
  cache._lastGlobeDepthView = undefined;
  cache.sliceSlots = undefined;
}

/**
 * Full teardown for `destroyWebGPUOceanResources`: invalidates any in-flight
 * async pipeline resolutions, releases all GPU handles, and drops CPU scratch
 * buffers.
 */
export function teardownOceanCache(cache: OceanCache): void {
  cache.computeGeneration += 1;
  cache.renderPipelineGeneration += 1;
  destroyOceanGpuHandles(cache);
  cache.timeParamsScratch = null;
  cache.timeParamsU32 = undefined;
  cache.timeParamsF32 = undefined;
  cache.mergeParamsScratch = null;
  cache.mergeParamsU32 = undefined;
  cache.mergeParamsF32 = undefined;
  cache.foamAdvectParamsScratch = null;
  cache.foamAdvectParamsU32 = undefined;
  cache.foamAdvectParamsF32 = undefined;
}

/**
 * Allocate an uninitialised per-primitive `OceanCache` with pre-sized CPU
 * uniform staging buffers.
 */
export function createEmptyOceanCache(
  cameraUniformData: Float32Array,
  oceanUniformData: Float32Array,
): OceanCache {
  return {
    device: null,
    initialized: false,
    paramsDirty: true,
    frameNumber: 0,
    simulationSeconds: 0,
    hasValidBake: false,
    lastDispatchedTime: Number.NaN,
    activeFoamIndex: 0,
    noiseTexture: null,
    h0Texture: null,
    twiddleTexture: null,
    field1: [],
    field2: [],
    displacementTexture: null,
    displacementSampleView: null,
    displacementFallback2DView: null,
    slopeTexture: null,
    slopeSampleView: null,
    foamHistory: [],
    foamSampleViews: [null, null],
    displacementSampler: null,
    initPipeline: null,
    twiddlePipeline: null,
    evolvePipeline: null,
    ifftHPipeline: null,
    ifftVPipeline: null,
    stockhamHPipeline: null,
    stockhamVPipeline: null,
    mergePipeline: null,
    foamAdvectPipeline: null,
    computePipelinesReady: false,
    computePipelinesFailed: false,
    renderPipelineFailed: false,
    computeGeneration: 0,
    renderPipelineGeneration: 0,
    readyFrames: 0,
    initBindGroup: null,
    twiddleBindGroup: null,
    evolveBindGroup: null,
    ifftBindGroups1: [],
    ifftBindGroups2: [],
    stockhamHBindGroup: null,
    stockhamVBindGroup: null,
    mergeBindGroup: null,
    mipBindGroups: [],
    foamAdvectBindGroups: [null, null],
    ifftBGL: null,
    initParamsBuffer: null,
    twiddleParamsBuffer: null,
    timeParamsBuffer: null,
    mergeParamsBuffer: null,
    foamAdvectParamsBuffer: null,
    timeParamsScratch: new ArrayBuffer(48),
    mergeParamsScratch: new ArrayBuffer(48),
    foamAdvectParamsScratch: new ArrayBuffer(48),
    stepBuffers: [],
    mipStepBuffers: [],
    gridVertexBuffer: null,
    gridIndexBuffer: null,
    gridIndexCount: 0,
    cameraUniformBuffer: null,
    cameraUniformData,
    oceanUniformBuffer: null,
    oceanUniformData,
    vesselEmitterBuffer: null,
    renderShaderModule: null,
    renderBindGroupLayout: null,
    renderPipelineLayout: null,
    renderBindGroup: null,
    renderBindGroups: [null, null],
    renderPipeline: null,
    renderPipelineDescriptor: null,
    renderPipelineRequestPending: false,
    command: null,
  };
}

/**
 * True when any render-target or logarithmic-depth axis of `cache` differs from
 * the current frame's state on the same `GPUDevice`.
 */
export function hasOceanRenderStateChanged(
  cache: OceanCache,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  sceneGen: number,
  logDepthActive: boolean,
  mrtActive?: boolean,
): boolean {
  return (
    cache._scenePipelineFormat !== sceneFormat ||
    cache._msaaSamples !== sampleCount ||
    cache._pipelineFormatGeneration !== sceneGen ||
    cache._logDepthEnabled !== logDepthActive ||
    (mrtActive !== undefined && cache._mrtActive !== mrtActive)
  );
}

/**
 * Transition `cache` to a new render pipeline descriptor on the same device
 * without touching simulation textures, buffers, compute pipelines, or the
 * persistent render bind group.
 */
export function rebuildOceanRenderPipelineState(
  cache: OceanCache,
  renderModule: GPUShaderModule,
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  sceneGen: number,
  logDepthActive: boolean,
  mrtActive?: boolean,
): void {
  cache.renderPipelineGeneration += 1;
  cache.renderShaderModule = renderModule;
  cache.renderPipelineDescriptor = renderPipelineDescriptor;
  cache.renderPipeline = null;
  cache.renderPipelineFailed = false;
  cache.renderPipelineRequestPending = false;
  cache._scenePipelineFormat = sceneFormat;
  cache._msaaSamples = sampleCount;
  cache._pipelineFormatGeneration = sceneGen;
  cache._logDepthEnabled = logDepthActive;
  if (mrtActive !== undefined) {
    cache._mrtActive = mrtActive;
  }
}
