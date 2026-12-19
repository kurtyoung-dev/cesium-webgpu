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
import type { WebGPUContext } from "./WebGPUContext.js";
import type { OceanCache, OceanDrawState } from "./WebGPUOceanComputeChain.js";
import { resolveLiveToroidalClipmapView } from "./WebGPUOceanToroidalClipmap.js";
import {
  releaseOceanReflectionProbeResources,
  resolveOceanReflectionProbeBinding,
} from "./WebGPUOceanReflectionProbe.js";
import {
  isDeviceReverseZ,
  resolveSceneDepthStencil,
} from "./WebGPUDeviceInvalidationBus.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

export interface OceanLogContext {
  id?: string;
  log?: (level: "error", message: string) => void;
}

export interface OceanDynamicUploadAndCompositeCache {
  _underwaterCompositeActive?: boolean;
  underwaterCompositeBGL?: GPUBindGroupLayout | null;
  underwaterCompositeBindGroup?: GPUBindGroup | null;
  underwaterCompositePipelines?: Map<string, GPURenderPipeline> | null;
  _lastUnderwaterCompositeUpsampledView?: GPUTextureView | null;
  _lastUnderwaterCompositeParamsBuffer?: GPUBuffer | null;
  _vesselUploadInit?: boolean;
  _lastVesselWakeCount?: number;
  _lastVesselWakeDigest?: number;
  _hullUploadInit?: boolean;
  _lastHullExclusionCount?: number;
  _lastHullExclusionDigest?: number;
}

const scratchDigestF32 = new Float32Array(1);
const scratchDigestU32 = new Uint32Array(scratchDigestF32.buffer);

/**
 * Compute an allocation-free 32-bit FNV-1a digest over the active float prefix
 * of a storage-buffer staging array (`activeCount * floatsPerItem`).
 */
export function computeActiveFloat32Digest(
  data: Float32Array,
  activeFloats: number,
): number {
  const limit = Math.max(0, Math.min(data.length, activeFloats | 0));
  let hash = 0x811c9dc5;
  for (let i = 0; i < limit; i++) {
    scratchDigestF32[0] = data[i];
    const bits = scratchDigestU32[0] === 0x80000000 ? 0 : scratchDigestU32[0];
    hash = Math.imul(hash ^ bits, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Dirty-gate for dynamic storage-buffer uploads (`vesselEmitterBuffer` and
 * `hullExclusionBuffer`): skips `queue.writeBuffer` in `O(1)` on consecutive
 * zero-item frames and skips static non-empty frames whose FNV-1a float digest
 * matches the prior uploaded payload.
 */
export function shouldUploadVesselWakeBuffer(
  cache: OceanDynamicUploadAndCompositeCache,
  data: Float32Array,
  rawCount: number | undefined,
  floatsPerItem: number,
): boolean {
  const count =
    typeof rawCount === "number" && Number.isFinite(rawCount)
      ? Math.max(0, rawCount | 0)
      : Math.floor(data.length / floatsPerItem);
  if (
    count === 0 &&
    cache._vesselUploadInit === true &&
    cache._lastVesselWakeCount === 0
  ) {
    return false;
  }
  const digest =
    count > 0 ? computeActiveFloat32Digest(data, count * floatsPerItem) : 0;
  if (
    cache._vesselUploadInit === true &&
    cache._lastVesselWakeCount === count &&
    cache._lastVesselWakeDigest === digest
  ) {
    return false;
  }
  cache._vesselUploadInit = true;
  cache._lastVesselWakeCount = count;
  cache._lastVesselWakeDigest = digest;
  return true;
}

export function shouldUploadHullExclusionBuffer(
  cache: OceanDynamicUploadAndCompositeCache,
  data: Float32Array,
  rawCount: number | undefined,
  floatsPerItem: number,
): boolean {
  const count =
    typeof rawCount === "number" && Number.isFinite(rawCount)
      ? Math.max(0, rawCount | 0)
      : Math.floor(data.length / floatsPerItem);
  if (
    count === 0 &&
    cache._hullUploadInit === true &&
    cache._lastHullExclusionCount === 0
  ) {
    return false;
  }
  const digest =
    count > 0 ? computeActiveFloat32Digest(data, count * floatsPerItem) : 0;
  if (
    cache._hullUploadInit === true &&
    cache._lastHullExclusionCount === count &&
    cache._lastHullExclusionDigest === digest
  ) {
    return false;
  }
  cache._hullUploadInit = true;
  cache._lastHullExclusionCount = count;
  cache._lastHullExclusionDigest = digest;
  return true;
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

export function destroyOceanDrawHandles(cache: OceanDrawState): void {
  releaseOceanReflectionProbeResources(cache);
  cache.renderPipelineGeneration++;
  cache.logicalView = undefined;
  safeDestroyGpuHandle(cache.cameraUniformBuffer);
  safeDestroyGpuHandle(cache.oceanUniformBuffer);
  safeDestroyGpuHandle(cache.vesselEmitterBuffer);
  for (const slots of [cache.sliceSlots, cache.cdlodSliceSlots]) {
    if (slots) {
      for (const slot of slots.values()) {
        safeDestroyGpuHandle(slot.cameraUB);
        safeDestroyGpuHandle(slot.oceanUB);
      }
      slots.clear();
    }
  }
  cache.cameraUniformBuffer = null;
  cache.oceanUniformBuffer = null;
  cache.vesselEmitterBuffer = null;
  cache.renderShaderModule = null;
  cache.command = null;
  cache.renderPipeline = null;
  cache.submergedRenderPipeline = null;
  cache.renderPipelineDescriptor = null;
  cache.submergedRenderPipelineDescriptor = null;
  cache.renderPipelineRequestPending = false;
  cache.submergedRenderPipelineRequestPending = false;
  cache.renderPipelineFailed = false;
  cache.submergedRenderPipelineFailed = false;
  cache._submergedDepthM = 0;
  cache.renderBindGroup = null;
  cache.renderBindGroups = [null, null];
  cache.cdlodBindGroup = null;
  cache.cdlodBindGroups = undefined;
  cache.sliceSlots = undefined;
  cache.cdlodSliceSlots = undefined;
  cache._atmoSource = undefined;
  cache._scenePipelineFormat = undefined;
  cache._msaaSamples = undefined;
  cache._pipelineFormatGeneration = undefined;
  cache._logDepthEnabled = undefined;
  cache._mrtActive = undefined;
  cache._wholeEarthCdlod = undefined;
  cache._useShaderF16 = undefined;
  cache._lastRefractionView = undefined;
  cache._lastGlobeDepthView = undefined;
  cache._lastCloudShadowView = undefined;
  cache._lastOceanCloudShadowView = undefined;
  cache._lastOceanCloudShadowSampler = undefined;
  cache._lastUnderwaterGodRaysView = undefined;
  cache._lastCoastalSweView = undefined;
  cache._lastWakeFieldView = undefined;
  cache._lastToroidalClipmapView = undefined;
  cache._lastSkyCloudProbeView = undefined;
  cache._lastCdlodRefractionView = undefined;
  cache._lastCdlodGlobeDepthView = undefined;
  cache._lastCdlodCloudShadowView = undefined;
  cache._lastCdlodUnderwaterGodRaysView = undefined;
  cache._lastCdlodCoastalSweView = undefined;
  cache._lastCdlodWakeFieldView = undefined;
  cache._lastCdlodToroidalClipmapView = undefined;
  cache._lastCdlodSkyCloudProbeView = undefined;
}

/**
 * Release GPU textures, views, bind groups, and uniform buffers owned by the
 * opt-in coastal 2D SWE compute solver on `cache`.
 */
export function destroyShallowWaterComputeHandles(cache: OceanCache): void {
  if (cache.coastalSweStateTextures) {
    safeDestroyGpuHandle(cache.coastalSweStateTextures[0]);
    safeDestroyGpuHandle(cache.coastalSweStateTextures[1]);
  }
  safeDestroyGpuHandle(cache.coastalSweBedTexture);
  safeDestroyGpuHandle(cache.coastalSweSurfaceTexture);
  safeDestroyGpuHandle(cache.coastalSweParamsBuffer);
  cache.coastalSweStateTextures = cache.coastalSweStateViews = undefined;
  cache.coastalSweBedTexture = cache.coastalSweSurfaceTexture = null;
  cache.coastalSweBedView = null;
  cache.coastalSweSurfaceSampleView = cache.coastalSweSurfaceStorageView = null;
  cache.coastalSweSurfaceView = null;
  cache.coastalSweActive = cache.coastalSweStateInitialized = false;
  cache.coastalSweHalfExtentM = cache.coastalSweGridSize = 0;
  cache.coastalSwePingIndex = 0;
  cache.coastalSweParamsBuffer = null;
  cache.coastalSweInitBGL =
    cache.coastalSweStepBGL =
    cache.coastalSwePackBGL =
      null;
  cache.coastalSweInitPipeline =
    cache.coastalSweStepPipeline =
    cache.coastalSwePackPipeline =
      null;
  cache.coastalSwePipelinesReady =
    cache.coastalSwePipelinesRequested =
    cache.coastalSwePipelinesFailed =
      false;
  cache.coastalSweInitBindGroup = null;
  cache.coastalSweStepBindGroups = cache.coastalSwePackBindGroups = undefined;
  cache._coastalSweBedVer = cache._coastalSweResetVer = -1;
  cache._coastalSwePassInFlight = cache._coastalSweReentryLogged = false;
  cache._lastCoastalSweView = cache._lastCdlodCoastalSweView = undefined;
}

/**
 * Release GPU textures and uniform buffers owned by the underwater volumetric
 * god-ray pass on `cache`.
 */
export function destroyUnderwaterVolumePassHandles(cache: OceanCache): void {
  safeDestroyGpuHandle(cache.underwaterQuarterTexture);
  safeDestroyGpuHandle(cache.underwaterUpsampledTexture);
  safeDestroyGpuHandle(cache.underwaterParamsBuffer);
  cache.underwaterQuarterTexture = null;
  cache.underwaterQuarterSampleView = null;
  cache.underwaterQuarterStorageView = null;
  cache.underwaterUpsampledTexture = null;
  cache.underwaterUpsampledSampleView = null;
  cache.underwaterUpsampledStorageView = null;
  cache.underwaterQuarterWidth = 0;
  cache.underwaterQuarterHeight = 0;
  cache.underwaterFullWidth = 0;
  cache.underwaterFullHeight = 0;
  cache.underwaterParamsBuffer = null;
  cache.underwaterMarchBGL = null;
  cache.underwaterUpsampleBGL = null;
  cache.underwaterMarchPipeline = null;
  cache.underwaterUpsamplePipeline = null;
  cache.underwaterPipelinesReady = false;
  cache.underwaterPipelinesRequested = false;
  cache.underwaterPipelinesFailed = false;
  cache.underwaterMarchBindGroup = null;
  cache.underwaterUpsampleBindGroup = null;
  cache.underwaterGodRaysView = null;
  cache.underwaterGodRaysActive = false;
  cache._lastUnderwaterDepthView = undefined;
  cache._lastUnderwaterSlopeView = undefined;
  cache._lastUnderwaterGodRaysView = undefined;
  cache._lastCdlodUnderwaterGodRaysView = undefined;
  cache._underwaterPassInFlight = false;
  cache._underwaterReentryLogged = false;
  cache._underwaterMissingSlopeLogged = false;
  cache._underwaterCompositeActive = false;
  cache.underwaterCompositeBGL = null;
  cache.underwaterCompositeBindGroup = null;
  cache.underwaterCompositePipelines?.clear();
  cache.underwaterCompositePipelines = null;
  cache._lastUnderwaterCompositeUpsampledView = null;
  cache._lastUnderwaterCompositeParamsBuffer = null;
}

/**
 * Release every GPU texture and buffer owned by `cache` and clear its GPU
 * object references while keeping CPU-side uniform scratch arrays intact for
 * re-initialisation on a replacement device.
 */
export function destroyOceanGpuHandles(cache: OceanCache): void {
  (
    cache as { _destroySpindriftAndWakes?: () => void }
  )._destroySpindriftAndWakes?.();
  (cache as { _destroyShoreRibbons?: () => void })._destroyShoreRibbons?.();
  destroyShallowWaterComputeHandles(cache);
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
  safeDestroyGpuHandle(cache.cdlodGridVertexBuffer);
  safeDestroyGpuHandle(cache.cdlodGridIndexBuffer);
  safeDestroyGpuHandle(cache.cdlodNodeBuffer);
  safeDestroyGpuHandle(cache.cdlodCandidateBuffer);
  safeDestroyGpuHandle(cache.cdlodIndirectArgsBuffer);
  safeDestroyGpuHandle(cache.cdlodCullUniformBuffer);
  safeDestroyGpuHandle(cache.cdlodFallbackOccupancyTex);
  safeDestroyGpuHandle(cache.hullExclusionBuffer);
  destroyUnderwaterVolumePassHandles(cache);
  safeDestroyGpuHandle(cache.initParamsBuffer);
  safeDestroyGpuHandle(cache.twiddleParamsBuffer);
  safeDestroyGpuHandle(cache.timeParamsBuffer);
  safeDestroyGpuHandle(cache.stockhamParamsBuffer);
  safeDestroyGpuHandle(cache.mergeParamsBuffer);
  safeDestroyGpuHandle(cache.foamAdvectParamsBuffer);
  safeDestroyGpuHandle(cache.hydroFlowPlaceholder);
  cache.hydroFlowPlaceholder = null;
  cache.hydroFlowBuffer = null;
  for (const buf of [
    ...(cache.spdMipParamsBuffers ?? []),
    ...cache.stepBuffers,
    ...cache.mipStepBuffers,
  ]) {
    safeDestroyGpuHandle(buf);
  }
  destroyOceanDrawHandles(cache);

  cache.device = null;
  cache.initialized = cache.hasValidBake = false;
  cache.lastDispatchedTime = Number.NaN;
  cache.activeFoamIndex = 0;
  cache.noiseTexture = cache.h0Texture = cache.twiddleTexture = null;
  cache.field1 = [];
  cache.field2 = [];
  cache.displacementTexture = cache.slopeTexture = null;
  cache.displacementSampleView = cache.displacementFallback2DView = null;
  cache.slopeSampleView = null;
  cache.foamHistory = [];
  cache.foamSampleViews = [null, null];
  cache.displacementSampler = null;

  cache.initPipeline = cache.twiddlePipeline = cache.evolvePipeline = null;
  cache.ifftHPipeline = cache.ifftVPipeline = null;
  cache.stockhamHPipeline = cache.stockhamVPipeline = null;
  cache.mergePipeline = cache.foamAdvectPipeline = cache.spdMipPipeline = null;
  cache.computePipelinesReady = cache.computePipelinesFailed = false;
  cache.renderPipelineFailed = false;
  cache.readyFrames = 0;

  cache.initBindGroup = cache.twiddleBindGroup = cache.evolveBindGroup = null;
  cache.ifftBindGroups1 = [];
  cache.ifftBindGroups2 = [];
  cache.stockhamHBindGroup = cache.stockhamVBindGroup = null;
  cache.mergeBindGroup = cache.ifftBGL = null;
  cache.mipBindGroups = [];
  cache.spdMipBindGroups = [];
  cache.foamAdvectBindGroups = [null, null];

  cache.initParamsBuffer = cache.twiddleParamsBuffer = null;
  cache.timeParamsBuffer = cache.stockhamParamsBuffer = null;
  cache.mergeParamsBuffer = cache.foamAdvectParamsBuffer = null;
  cache.spdMipParamsBuffers = [];
  cache.multiRateStep = cache.firstCascadeLayer = 0;
  cache.activeCascadeLayers = cache.lastLayerFoamTime = undefined;
  cache._lastMultiRateCamera = cache._lastMultiRateAnchor = undefined;
  cache.stepBuffers = [];
  cache.mipStepBuffers = [];

  cache.gridVertexBuffer = cache.gridIndexBuffer = null;
  cache.gridIndexCount = 0;
  cache.cameraUniformBuffer = cache.oceanUniformBuffer = null;
  cache.vesselEmitterBuffer = null;
  cache.renderShaderModule = null;
  cache.renderBindGroupLayout = null;
  cache.renderPipelineLayout = null;
  cache.renderBindGroup = null;
  cache.renderBindGroups = [null, null];
  cache.renderPipeline = cache.submergedRenderPipeline = null;
  cache.renderPipelineDescriptor = cache.submergedRenderPipelineDescriptor =
    null;
  cache.renderPipelineRequestPending =
    cache.submergedRenderPipelineRequestPending = false;
  cache.submergedRenderPipelineFailed = false;
  cache._submergedDepthM = 0;
  cache._vesselUploadInit = cache._hullUploadInit = false;
  cache._lastVesselWakeCount = cache._lastVesselWakeDigest = 0;
  cache._lastHullExclusionCount = cache._lastHullExclusionDigest = 0;
  cache.command = null;
  cache._scenePipelineFormat = undefined;
  cache._msaaSamples = undefined;
  cache._pipelineFormatGeneration = undefined;
  cache._logDepthEnabled = undefined;
  cache._mrtActive = undefined;
  cache._lastRefractionView = undefined;
  cache._lastGlobeDepthView = undefined;
  cache._lastCloudShadowView = undefined;
  cache._atmoSource = undefined;
  cache.sliceSlots = undefined;
  cache.cdlodGridVertexBuffer = null;
  cache.cdlodGridIndexBuffer = null;
  cache.cdlodGridIndexCount = 0;
  cache.cdlodNodeBuffer = null;
  cache.hullExclusionBuffer = null;
  cache.cdlodBindGroupLayout = null;
  cache.cdlodPipelineLayout = null;
  cache.cdlodBindGroup = null;
  cache.cdlodBindGroups = undefined;
  cache.cdlodSliceSlots = undefined;
  cache._lastCdlodRefractionView = undefined;
  cache._lastCdlodGlobeDepthView = undefined;
  cache._lastCdlodCloudShadowView = undefined;
  cache._wholeEarthCdlod = undefined;
  cache._useShaderF16 = undefined;
  cache.cdlodCandidateBuffer = null;
  cache.cdlodIndirectArgsBuffer = null;
  cache.cdlodCullUniformBuffer = null;
  cache.cdlodFallbackOccupancyTex = null;
  cache.cdlodFallbackOccupancyView = null;
  cache.cdlodIndirectResetPipeline = null;
  cache.cdlodIndirectCullPipeline = null;
  cache.cdlodIndirectBGL = null;
  cache.cdlodIndirectBindGroup = null;
  cache._lastCdlodOccupancyView = undefined;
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
  cache.timeParamsScratch = cache.mergeParamsScratch = null;
  cache.foamAdvectParamsScratch = cache.cdlodCullUniformScratch = null;
  cache.underwaterParamsScratch = cache.coastalSweParamsScratch = null;
  cache.timeParamsU32 =
    cache.mergeParamsU32 =
    cache.foamAdvectParamsU32 =
      undefined;
  cache.timeParamsF32 =
    cache.mergeParamsF32 =
    cache.foamAdvectParamsF32 =
      undefined;
  cache.stockhamParamsScratch = cache.spdMipParamsScratch = undefined;
  cache.underwaterParamsU32 = cache.underwaterParamsF32 = undefined;
  cache.coastalSweParamsU32 = cache.coastalSweParamsF32 = undefined;
}

export function createOceanDrawState(
  cameraUniformData: Float32Array,
  oceanUniformData: Float32Array,
): OceanDrawState {
  return {
    renderPipelineGeneration: 0,
    readyFrames: 0,
    renderPipelineFailed: false,
    cameraUniformBuffer: null,
    cameraUniformData,
    oceanUniformBuffer: null,
    oceanUniformData,
    oceanAtmoData: new Float32Array(52),
    vesselEmitterBuffer: null,
    renderShaderModule: null,
    renderBindGroup: null,
    renderBindGroups: [null, null],
    renderPipeline: null,
    renderPipelineDescriptor: null,
    renderPipelineRequestPending: false,
    submergedRenderPipeline: null,
    submergedRenderPipelineDescriptor: null,
    submergedRenderPipelineRequestPending: false,
    submergedRenderPipelineFailed: false,
    command: null,
  };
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
    computeGeneration: 0,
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
    foamAdvectParamsScratch: new ArrayBuffer(64),
    stepBuffers: [],
    mipStepBuffers: [],
    gridVertexBuffer: null,
    gridIndexBuffer: null,
    gridIndexCount: 0,
    renderBindGroupLayout: null,
    renderPipelineLayout: null,
    ...createOceanDrawState(cameraUniformData, oceanUniformData),
  };
}

const OCEAN_HALF_F32_DECLARATION =
  "alias OceanHalf = f32;\nalias OceanHalf3 = vec3<f32>;";
const OCEAN_HALF_F16_DECLARATION =
  "alias OceanHalf = f16;\nalias OceanHalf3 = vec3<f16>;";

/**
 * True when both the active graphics context opts into `useShaderF16` and the
 * underlying `GPUDevice` enabled the WebGPU `"shader-f16"` feature.
 */
export function isOceanShaderF16Active(
  context: unknown,
  device: GPUDevice,
): boolean {
  return (
    Boolean(
      (context as { useShaderF16?: boolean } | null | undefined)?.useShaderF16,
    ) && Boolean(device?.features?.has?.("shader-f16"))
  );
}

/**
 * Resolve `OceanSurface.wgsl` source for either the default `f32` path or the
 * hardware `enable f16;` half-precision optics path.
 */
export function resolveOceanSurfaceShaderSource(
  baseWgsl: string,
  useShaderF16: boolean,
): string {
  if (!useShaderF16) {
    return baseWgsl;
  }
  return `enable f16;\n${baseWgsl.replace(OCEAN_HALF_F32_DECLARATION, OCEAN_HALF_F16_DECLARATION)}`;
}

export function getOceanFragmentConstants(
  device: GPUDevice,
  logDepthActive: boolean,
): Record<string, number> | undefined {
  return !logDepthActive && isDeviceReverseZ(device) === true
    ? { OVR_REVERSE_Z: 1 }
    : undefined;
}

/**
 * True when any render-target or logarithmic-depth axis of `cache` differs from
 * the current frame's state on the same `GPUDevice`.
 */
export function hasOceanRenderStateChanged(
  cache: OceanDrawState,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  sceneGen: number,
  logDepthActive: boolean,
  mrtActive?: boolean,
  wholeEarthCdlod?: boolean,
  useShaderF16?: boolean,
): boolean {
  return (
    cache._scenePipelineFormat !== sceneFormat ||
    cache._msaaSamples !== sampleCount ||
    cache._pipelineFormatGeneration !== sceneGen ||
    cache._logDepthEnabled !== logDepthActive ||
    (mrtActive !== undefined && cache._mrtActive !== mrtActive) ||
    (wholeEarthCdlod !== undefined &&
      Boolean(cache._wholeEarthCdlod) !== wholeEarthCdlod) ||
    (useShaderF16 !== undefined &&
      Boolean(cache._useShaderF16) !== useShaderF16)
  );
}

/**
 * Transition `cache` to a new render pipeline descriptor on the same device
 * without touching simulation textures, buffers, compute pipelines, or the
 * persistent render bind group.
 */
export function rebuildOceanRenderPipelineState(
  cache: OceanDrawState,
  renderModule: GPUShaderModule,
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor,
  sceneFormat: GPUTextureFormat,
  sampleCount: number,
  sceneGen: number,
  logDepthActive: boolean,
  mrtActive?: boolean,
  wholeEarthCdlod?: boolean,
  useShaderF16?: boolean,
): void {
  cache.renderPipelineGeneration += 1;
  cache.renderShaderModule = renderModule;
  cache.renderPipelineDescriptor = renderPipelineDescriptor;
  cache.renderPipeline = null;
  cache.submergedRenderPipeline = null;
  cache.submergedRenderPipelineDescriptor = null;
  cache.renderPipelineFailed = cache.submergedRenderPipelineFailed = false;
  cache.renderPipelineRequestPending =
    cache.submergedRenderPipelineRequestPending = false;
  cache._scenePipelineFormat = sceneFormat;
  cache._msaaSamples = sampleCount;
  cache._pipelineFormatGeneration = sceneGen;
  cache._logDepthEnabled = logDepthActive;
  if (mrtActive !== undefined) {
    cache._mrtActive = mrtActive;
  }
  if (wholeEarthCdlod !== undefined) {
    cache._wholeEarthCdlod = wholeEarthCdlod;
  }
  if (useShaderF16 !== undefined) {
    cache._useShaderF16 = useShaderF16;
  }
}

/**
 * Derive the underside submerged wave-ceiling render pipeline descriptor with
 * `/submerged=1` (+ `/ez=1` for Hardware Early-Z under Reverse-Z single-frustum
 * `View.js:636` paired with `depthTestAgainstTerrain`), underside culling
 * (`frontFace: "cw"`, `cullMode: "front"`), and `depthWriteEnabled: true`.
 */
export function buildOceanSubmergedPipelineDescriptor(
  airborneDescriptor: WebGPURenderPipelineDescriptor,
): WebGPURenderPipelineDescriptor {
  const airFrag = airborneDescriptor.fragment;
  const useEarlyZ =
    airFrag?.constants?.OVR_REVERSE_Z === 1 ||
    airFrag?.entryPoint === "fragmentMainEarlyZ" ||
    airFrag?.entryPoint === "fragmentMainMrtEarlyZ";
  const tag = useEarlyZ ? "/submerged=1/ez=1" : "/submerged=1";
  const base = airborneDescriptor.name ?? "Ocean pipeline";
  const name = base.endsWith("]")
    ? `${base.slice(0, -1)}${tag}]`
    : `${base}${tag}`;
  const baseDepthStencil = airborneDescriptor.depthStencil ?? {
    format: "depth24plus-stencil8" as GPUTextureFormat,
    depthWriteEnabled: true,
    depthCompare: "less-equal" as GPUCompareFunction,
  };
  const subFrag = airFrag
    ? {
        ...airFrag,
        entryPoint:
          airFrag.entryPoint === "fragmentMain" ||
          airFrag.entryPoint === "fragmentMainEarlyZ"
            ? useEarlyZ
              ? "fragmentMainSubmergedEarlyZ"
              : "fragmentMainSubmerged"
            : airFrag.entryPoint === "fragmentMainMrt" ||
                airFrag.entryPoint === "fragmentMainMrtEarlyZ"
              ? useEarlyZ
                ? "fragmentMainMrtSubmergedEarlyZ"
                : "fragmentMainMrtSubmerged"
              : airFrag.entryPoint,
      }
    : airFrag;
  return {
    ...airborneDescriptor,
    name,
    fragment: subFrag,
    primitive: {
      ...(airborneDescriptor.primitive ?? {}),
      topology: "triangle-list",
      frontFace: "cw",
      cullMode: "front",
    },
    depthStencil: {
      ...baseDepthStencil,
      depthWriteEnabled: true,
    },
  };
}

/**
 * Lazily request and resolve the cached two-sided submerged ocean ceiling
 * pipeline on `cache`, returning `null` while an async compile is in flight.
 */
export function tryResolveSubmergedRenderPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  cache: OceanCache,
  context: OceanLogContext,
  draw: OceanDrawState = cache,
): GPURenderPipeline | null {
  if (draw.submergedRenderPipeline) {
    return draw.submergedRenderPipeline;
  }
  const baseDesc =
    draw.renderPipelineDescriptor ?? cache.renderPipelineDescriptor;
  if (draw.submergedRenderPipelineFailed || !baseDesc) {
    return null;
  }
  const desc =
    draw.submergedRenderPipelineDescriptor ??
    (draw.submergedRenderPipelineDescriptor =
      buildOceanSubmergedPipelineDescriptor(baseDesc));
  const generation = draw.renderPipelineGeneration;
  const resolved = (p: GPURenderPipeline): void => {
    if (draw.renderPipelineGeneration === generation) {
      draw.submergedRenderPipeline = p;
      draw.submergedRenderPipelineRequestPending = false;
    }
  };
  const failed = (error: unknown): void => {
    if (draw.renderPipelineGeneration === generation) {
      draw.submergedRenderPipelineRequestPending = false;
      draw.submergedRenderPipelineFailed = true;
      reportOceanPipelineFailure(
        context,
        desc.name ?? "Ocean submerged",
        error,
      );
    }
  };
  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(desc);
    if (sync) {
      draw.submergedRenderPipeline = sync;
      draw.submergedRenderPipelineRequestPending = false;
      return sync;
    }
    if (!draw.submergedRenderPipelineRequestPending) {
      draw.submergedRenderPipelineRequestPending = true;
      pipelineCache.getPipeline(desc).then(resolved).catch(failed);
    }
    return null;
  }
  const resolvedSubDs = resolveSceneDepthStencil(device, desc.depthStencil);
  const gpuDesc: GPURenderPipelineDescriptor = {
    label: desc.name,
    layout: desc.layout ?? "auto",
    vertex: desc.vertex,
    fragment: desc.fragment,
    primitive: desc.primitive,
    depthStencil:
      resolvedSubDs && typeof resolvedSubDs.format === "string"
        ? resolvedSubDs
        : desc.depthStencil,
    multisample: desc.multisample,
  };
  if (typeof device.createRenderPipelineAsync === "function") {
    if (!draw.submergedRenderPipelineRequestPending) {
      draw.submergedRenderPipelineRequestPending = true;
      device.createRenderPipelineAsync(gpuDesc).then(resolved).catch(failed);
    }
    return null;
  }
  draw.submergedRenderPipeline = device.createRenderPipeline(gpuDesc);
  return draw.submergedRenderPipeline;
}

/** Allocate and populate the radial CDLOD-graded planar ocean grid buffers. */
export function createOceanGrid(device: GPUDevice, cache: OceanCache): void {
  const res = 200;
  const verts = new Float32Array((res + 1) * (res + 1) * 2);
  let vi = 0;
  for (let j = 0; j <= res; j++) {
    const ty = (j / res) * 2.0 - 1.0;
    const cdlodRadialY = Math.sign(ty) * (0.35 * Math.abs(ty) + 0.65 * ty * ty);
    for (let i = 0; i <= res; i++) {
      const tx = (i / res) * 2.0 - 1.0;
      verts[vi++] = Math.sign(tx) * (0.35 * Math.abs(tx) + 0.65 * tx * tx);
      verts[vi++] = cdlodRadialY;
    }
  }
  const indices = new Uint32Array(res * res * 6);
  let ii = 0;
  const stride = res + 1;
  for (let j = 0; j < res; j++) {
    for (let i = 0; i < res; i++) {
      const a = j * stride + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      if (((i + j) & 1) === 0) {
        indices[ii++] = a;
        indices[ii++] = c;
        indices[ii++] = b;
        indices[ii++] = b;
        indices[ii++] = c;
        indices[ii++] = d;
      } else {
        indices[ii++] = a;
        indices[ii++] = c;
        indices[ii++] = d;
        indices[ii++] = a;
        indices[ii++] = d;
        indices[ii++] = b;
      }
    }
  }
  const vb = device.createBuffer({
    label: "Ocean grid VB",
    size: verts.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(vb, 0, verts);
  const ib = device.createBuffer({
    label: "Ocean grid IB",
    size: indices.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(ib, 0, indices);
  cache.gridVertexBuffer = vb;
  cache.gridIndexBuffer = ib;
  cache.gridIndexCount = indices.length;
}

export const CDLOD_GRID_VERTEX_LAYOUT: GPUVertexBufferLayout[] = [
  {
    arrayStride: 8,
    stepMode: "vertex",
    attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
  },
];

export function hasOceanCdlodViewHandlesChanged(
  draw: OceanDrawState,
  wgpuContext: WebGPUContext,
  device: GPUDevice,
  cache: OceanCache,
  resolveDepthView: (ctx: WebGPUContext) => GPUTextureView | null | undefined,
  resolveCloudShadowView: (
    ctx: WebGPUContext,
    dev: GPUDevice,
    d: OceanDrawState,
  ) => GPUTextureView | null,
): boolean {
  return (
    draw._lastCdlodRefractionView !==
      (wgpuContext._refractionSceneView ?? null) ||
    draw._lastCdlodGlobeDepthView !== (resolveDepthView(wgpuContext) ?? null) ||
    draw._lastCdlodCloudShadowView !==
      resolveCloudShadowView(wgpuContext, device, draw) ||
    draw._lastCdlodUnderwaterGodRaysView !==
      (cache.underwaterGodRaysView ?? null) ||
    draw._lastCdlodCoastalSweView !== (cache.coastalSweSurfaceView ?? null) ||
    draw._lastCdlodWakeFieldView !== (cache.wakeFieldView ?? null) ||
    draw._lastCdlodToroidalClipmapView !==
      resolveLiveToroidalClipmapView(wgpuContext) ||
    draw._lastCdlodSkyCloudProbeView !==
      resolveOceanReflectionProbeBinding(device, draw).probeView
  );
}
