/// <reference types="@webgpu/types" />
import { shouldRebuildForDevice } from "./WebGPUDeviceInvalidationBus.js";
import { beginCloudCommandFrame } from "./WebGPUCloudCommandLedger.js";
import { CloudMaterialFlowResources } from "./WebGPUCloudMaterialFlow.js";
import {
  CloudCpuStage,
  CloudCpuStageAccumulator,
  createCloudFrameCounters,
  resetCloudFrameCounters,
  type CloudFrameCounters,
} from "./WebGPUCloudObservability.js";
import { createCloudShadowFrame } from "./WebGPUCloudShadowFrame.js";
import { createCloudShadowBindGroupCache } from "./WebGPUCloudShadowBindGroupCache.js";
import {
  CLOUD_ATTACHMENT_UNIFORM_FLOATS,
  CLOUD_OWNED_ATTACHMENTS,
  createCloudAttachmentGeneration,
} from "./WebGPUCloudReconstructionAttachments.js";
import { WebGPUPipelineRequestGuard } from "./WebGPUPipelineRequestGuard.js";
import {
  createCloudTemporalHistorySample,
  createCloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";
import {
  CLOUD_SHADOW_CASCADE_COUNT,
  CLOUD_SHADOW_CASCADE_STRIDE_FLOATS,
  CLOUD_SHADOW_UNIFORM_FLOATS,
  CLOUD_UNIFORM_FLOATS,
  type CloudCache,
  type CloudFrameAttempt,
  type CloudLutViews,
  type CloudNonColorBindings,
  type CloudPreparationLease,
  TEMPORAL_UNIFORM_FLOATS,
  UPSCALE_UNIFORM_FLOATS,
  cloudAttemptBrand,
  cloudFrameAttempts,
  createCloudAttachmentUniformInputs,
  openCloudFrameAttempts,
  openCloudPreparationLeases,
} from "./WebGPUCloudCacheTypes.js";
import {
  destroyProceduralCloudResources,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";

// Exported alongside the other cloud-cache helpers so the device-identity
// contract can be exercised without standing up a device; the render paths
// remain its only production callers.
export function ensureCloudCache(
  context: CesiumGraphicsContext,
  lease?: CloudPreparationLease,
): CloudCache {
  const openAttempt = openCloudFrameAttempts.get(context);
  if (openAttempt && openAttempt.lease !== lease) {
    if (context._cloudCache) {
      return context._cloudCache;
    }
    throw new Error("Cloud cache creation is held by an open frame attempt.");
  }
  // A recovered device reuses this context, so a surviving cache would pass a
  // presence-only check while every pipeline, sampler, texture and bind group
  // in it belongs to the device that was lost. Drop the whole cache in that
  // case and let the normal lazy paths rebuild it; the shared teardown already
  // knows the disposal order and clears the context slot.
  const liveDevice = context.device ?? null;
  const existing = context._cloudCache;
  if (
    existing &&
    liveDevice !== null &&
    existing.device !== null &&
    shouldRebuildForDevice(existing as { device: GPUDevice }, liveDevice)
  ) {
    verifyCloudMutationLease(existing, lease);
    destroyProceduralCloudResources(context, lease);
  }
  if (!context._cloudCache) {
    context._cloudCache = {
      device: liveDevice,
      pipeline: null,
      startupPreviewDrawn: false,
      usingStartupPreview: false,
      selectedMarchPipeline: null,
      selectedMarchFormat: null,
      selectedMarchDefinesHi: 0,
      selectedMarchDefinesExt: 0,
      typedWeather: null,
      spatialRootBridge: null,
      weatherMaterialsRequested: false,
      realizedPreviewSourceOff: false,
      singleDeckSpecialization: false,
      spatialOccupancy: null,
      spatialOccupancyActive: false,
      weatherBounds: null,
      weatherBoundsActive: false,
      densityCache: null,
      densityCacheActive: false,
      primaryDensityActive: false,
      lightingBudget: null,
      contributionLightingActive: false,
      directionalLightingRequested: false,
      deepShadowCache: null,
      deepShadowActive: false,
      densityMoments: null,
      densityMomentsEnabled: false,
      marchPipelines: new Map(),
      marchModules: null,
      marchPipelineLayout: null,
      marchRequestGuard: new WebGPUPipelineRequestGuard<CloudCache>(),
      uniformBuffer: null,
      bindGroupLayout: null,
      sampler: null,
      uniformData: new Float32Array(CLOUD_UNIFORM_FLOATS),
      uniformEpochSerial: 0,
      openPreparationLease: null,
      mainBindGroups: [null, null],
      mainBindGroupNextSlot: 0,
      initialized: false,
      timeEpoch: null,
      weatherTexture: null,
      weatherTextureLayers: 0,
      weatherVertical: undefined,
      weatherVerticalRequested: false,
      weatherPopulations: undefined,
      weatherPopulationsRequested: false,
      weatherView: null,
      weatherFallbackTexture: null,
      weatherFallbackView: null,
      weatherSampler: null,
      weatherProviderVersion: -2,
      weatherContentVersion: -2,
      weatherProviderBytes: null,
      weatherFlow: undefined,
      materialFlow: new CloudMaterialFlowResources(),
      weatherTransition: null,
      weatherTransitionRequested: false,
      weatherTransitionActive: false,
      weatherPreviousFlow: undefined,
      geographicWindRequested: false,
      proceduralWeatherBytes: null,
      proceduralWeatherPending: false,
      proceduralWeatherFailed: false,
      noise: null,
      noiseBaked: false,
      noisePreparation: null,
      noiseFallbackTexture: null,
      noiseFallbackView: null,
      noiseFallbackSampler: null,
      halfTexture: null,
      halfView: null,
      halfWidth: 0,
      halfHeight: 0,
      halfPipeline: null,
      upscalePipeline: null,
      upscaleBindGroupLayout: null,
      upscaleUniformBuffer: null,
      upscaleUniformData: new Float32Array(UPSCALE_UNIFORM_FLOATS),
      upscaleSampler: null,
      upscaleBindGroups: [null, null],
      upscaleBindGroupNextSlot: 0,
      frameCounter: 0,
      executeSerial: 0,
      temporalHistory: [null, null],
      temporalHistoryView: [null, null],
      temporalWidth: 0,
      temporalHeight: 0,
      temporalRead: 0,
      temporalFirstFrame: true,
      temporalPipeline: null,
      temporalBindGroupLayout: null,
      temporalBindGroups: [null, null],
      temporalBindGroupSourceView: null,
      temporalUniformBuffer: null,
      temporalUniformData: new Float32Array(TEMPORAL_UNIFORM_FLOATS),
      temporalSampler: null,
      temporalHistoryState: createCloudTemporalHistoryState(),
      temporalHistorySample: createCloudTemporalHistorySample(),
      temporalHistoryLatchedResetReasons: 0,
      temporalHistoryPendingResetReasons: 0,
      temporalHistoryGeneration: 0,
      temporalHistoryResetReasons: 0,
      temporalHistoryResetCount: 0,
      temporalHistoryAcceptedFrames: 0,
      lutPlaceholderTexture: null,
      lutPlaceholderView: null,
      lutSampler: null,
      shadowTexture: null,
      shadowView: null,
      shadowPlaceholderTexture: null,
      shadowPlaceholderView: null,
      shadowSampler: null,
      shadowPipeline: null,
      shadowBindGroupLayout: null,
      shadowBindGroups: createCloudShadowBindGroupCache(),
      shadowUniformBuffer: null,
      shadowUniformData: new Float32Array(CLOUD_SHADOW_UNIFORM_FLOATS),
      shadowSize: 0,
      shadowSunViewVP: new Float32Array(16),
      shadowFrame: createCloudShadowFrame(),
      shadowCascadeFrames: [
        createCloudShadowFrame(),
        createCloudShadowFrame(),
        createCloudShadowFrame(),
      ],
      shadowActive: false,
      shadowAbsorption: 0.04,
      shadowStrength: 1.0,
      shadowCascadeTexture: null,
      shadowCascadeView: null,
      shadowCascadeUniformBuffer: null,
      shadowCascadeUniformData: new Float32Array(
        CLOUD_SHADOW_CASCADE_COUNT * CLOUD_SHADOW_CASCADE_STRIDE_FLOATS,
      ),
      shadowCascadeVP: new Float32Array(CLOUD_SHADOW_CASCADE_COUNT * 16),
      shadowCascadeActive: false,
      shadowCascadeSize: 0,
      iblCoverage: 0.0,
      // Seeded with the Globe constructor defaults so a read taken before the
      // first publish still matches the visible deck.
      iblDeckBottom: 1500.0,
      iblDeckTop: 4000.0,
      iblWindX: 0.7,
      iblWindY: 0.3,
      iblWindSpeed: 15.0,
      iblTimeSeconds: 0.0,
      iblDensity: 0.3,
      iblPuffSize: 0.45,
      iblPWActive: false,
      iblContributesIbl: false,
      iblRevision: 0,
      iblRevisionAdvectionX: Number.NaN,
      iblRevisionAdvectionZ: Number.NaN,
      maskCaptureEnabled: false,
      primaryReuse: null,
      primaryReuseApplied: false,
      maskTexture: null,
      maskView: null,
      maskWidth: 0,
      maskHeight: 0,
      maskPipeline: null,
      maskShaderModule: null,
      maskRenderedThisFrame: false,
      maskGeneration: 0,
      maskResourceEpoch: null,
      currentMaskReceipt: null,
      maskFrameNumber: -1,
      maskReceiptGeneration: 0,
      attachmentsEnabled: false,
      attachmentTextures: new Array<GPUTexture | null>(
        CLOUD_OWNED_ATTACHMENTS.length,
      ).fill(null),
      attachmentViews: new Array<GPUTextureView | null>(
        CLOUD_OWNED_ATTACHMENTS.length,
      ).fill(null),
      attachmentGeneration: createCloudAttachmentGeneration(),
      attachmentPipeline: null,
      attachmentBindGroupLayout: null,
      attachmentBindGroup: null,
      attachmentBindGroupSourceView: null,
      attachmentUniformBuffer: null,
      attachmentUniformData: new Float32Array(CLOUD_ATTACHMENT_UNIFORM_FLOATS),
      attachmentUniformInputs: createCloudAttachmentUniformInputs(),
      attachmentRenderedThisFrame: false,
      reconstructionEnabled: false,
      halfEmitPipeline: null,
      attachmentEmitPipeline: null,
      attachmentEmitBindGroupLayout: null,
      attachmentEmitBindGroup: null,
      attachmentEmitBindGroupSourceView: null,
      attachmentEmitBindGroupDepthView: null,
      temporalConsumePipeline: null,
      temporalConsumeBindGroupLayout: null,
      temporalConsumeBindGroups: [null, null],
      temporalConsumeBindGroupSourceView: null,
      temporalConsumeAttachmentGeneration: 0,
      reconstructionEmittedThisFrame: false,
      reconstructionConsumedThisFrame: false,
      observability: createCloudFrameCounters(),
      cpuStages: new CloudCpuStageAccumulator(),
    };
  }
  // The first caller can arrive before the context has a device — the cache is
  // still useful for the flag fields consumers set on it. Adopt the device as
  // soon as one exists so the identity check above has something to compare.
  const cache = context._cloudCache;
  verifyCloudMutationLease(cache, lease);
  if (lease) {
    if (cache.openPreparationLease === null) {
      cache.openPreparationLease = lease;
    }
    lease.cache = cache;
  }
  if (cache.device === null && liveDevice !== null) {
    cache.device = liveDevice;
  }
  return cache;
}

/** Resolve the cloud march bind group from a bounded exact-identity cache. */
export function getOrCreateCloudMainBindGroup(
  device: GPUDevice,
  cache: CloudCache,
  colorView: GPUTextureView,
  depthView: GPUTextureView,
  weatherView: GPUTextureView,
  shapeView: GPUTextureView,
  detailView: GPUTextureView,
  noiseSampler: GPUSampler,
  lutViews: CloudLutViews,
  lease?: CloudPreparationLease,
  exactBindings?: CloudNonColorBindings,
): GPUBindGroup {
  verifyCloudMutationLease(cache, lease);
  const mainSampler = exactBindings?.mainSampler ?? cache.sampler!;
  const weatherSampler = exactBindings?.weatherSampler ?? cache.weatherSampler!;
  const lutSampler = exactBindings?.lutSampler ?? cache.lutSampler!;
  const layout = cache.bindGroupLayout!;
  const uniformBuffer = exactBindings?.uniform.buffer ?? cache.uniformBuffer!;
  const exactDepthView = exactBindings?.depth ?? depthView;
  const exactWeatherView = exactBindings?.weatherView ?? weatherView;
  const exactShapeView = exactBindings?.shapeView ?? shapeView;
  const exactDetailView = exactBindings?.detailView ?? detailView;
  const exactNoiseSampler = exactBindings?.noiseSampler ?? noiseSampler;
  const densityMomentsView = exactBindings?.densityMomentsView ?? shapeView;
  const materialFlowBuffer =
    exactBindings?.materialFlowBuffer ?? cache.materialFlow.buffer!;
  const weatherTransition = exactBindings?.weatherTransition;
  const weatherMaterialBuffer =
    exactBindings?.weatherMaterialBuffer ?? cache.typedWeather!.buffer!;
  const occupancyView = exactBindings?.occupancyView ?? shapeView;
  const occupancyUniformBuffer =
    exactBindings?.occupancyUniformBuffer ?? cache.uniformBuffer!;
  const weatherBoundsBuffer =
    exactBindings?.weatherBoundsBuffer ?? materialFlowBuffer;
  const densityCacheView = exactBindings?.densityCacheView ?? shapeView;
  const densityCacheUniform =
    exactBindings?.densityCacheUniform ?? cache.uniformBuffer!;
  const deepShadowView = exactBindings?.deepShadowView ?? shapeView;
  const deepShadowUniform =
    exactBindings?.deepShadowUniform ?? cache.uniformBuffer!;
  const lightingBudgetUniform =
    exactBindings?.lightingBudgetUniform ?? cache.uniformBuffer!;
  const exactSkyView = exactBindings?.skyView ?? lutViews.skyView;
  const exactMultipleScatter =
    exactBindings?.multipleScatter ?? lutViews.multipleScatter;
  const exactTransmittance =
    exactBindings?.transmittance ?? lutViews.transmittance;
  for (let i = 0; i < cache.mainBindGroups.length; i++) {
    const entry = cache.mainBindGroups[i];
    if (
      entry?.layout === layout &&
      entry.uniformBuffer === uniformBuffer &&
      entry.colorView === colorView &&
      entry.depthView === exactDepthView &&
      entry.mainSampler === mainSampler &&
      entry.weatherView === exactWeatherView &&
      entry.weatherSampler === weatherSampler &&
      entry.shapeView === exactShapeView &&
      entry.detailView === exactDetailView &&
      entry.noiseSampler === exactNoiseSampler &&
      entry.skyView === exactSkyView &&
      entry.multipleScatterView === exactMultipleScatter &&
      entry.transmittanceView === exactTransmittance &&
      entry.lutSampler === lutSampler &&
      entry.densityMomentsView === densityMomentsView &&
      entry.materialFlowBuffer === materialFlowBuffer &&
      entry.weatherTransition === weatherTransition &&
      entry.weatherMaterialBuffer === weatherMaterialBuffer &&
      entry.occupancyView === occupancyView &&
      entry.occupancyUniformBuffer === occupancyUniformBuffer &&
      entry.weatherBoundsBuffer === weatherBoundsBuffer &&
      entry.densityCacheView === densityCacheView &&
      entry.densityCacheUniform === densityCacheUniform &&
      entry.deepShadowView === deepShadowView &&
      entry.deepShadowUniform === deepShadowUniform &&
      entry.lightingBudgetUniform === lightingBudgetUniform
    ) {
      return entry.bindGroup;
    }
  }

  const bindGroup = device.createBindGroup({
    layout,
    entries: [
      { binding: 0, resource: colorView },
      { binding: 1, resource: exactDepthView },
      { binding: 2, resource: mainSampler },
      { binding: 3, resource: { buffer: uniformBuffer } },
      { binding: 4, resource: exactWeatherView },
      { binding: 5, resource: weatherSampler },
      { binding: 6, resource: exactShapeView },
      { binding: 7, resource: exactDetailView },
      { binding: 8, resource: exactNoiseSampler },
      { binding: 9, resource: exactSkyView },
      { binding: 10, resource: exactMultipleScatter },
      { binding: 11, resource: exactTransmittance },
      { binding: 12, resource: lutSampler },
      { binding: 14, resource: densityMomentsView },
      { binding: 15, resource: { buffer: materialFlowBuffer } },
      { binding: 17, resource: occupancyView },
      { binding: 18, resource: { buffer: occupancyUniformBuffer, size: 32 } },
      { binding: 19, resource: { buffer: weatherBoundsBuffer } },
      { binding: 20, resource: densityCacheView },
      { binding: 21, resource: { buffer: densityCacheUniform, size: 48 } },
      { binding: 22, resource: deepShadowView },
      { binding: 23, resource: { buffer: deepShadowUniform, size: 112 } },
      { binding: 26, resource: { buffer: lightingBudgetUniform, size: 16 } },
      { binding: 31, resource: { buffer: weatherMaterialBuffer } },
      {
        binding: 29,
        resource: weatherTransition?.weatherView ?? exactWeatherView,
      },
      {
        binding: 30,
        resource: {
          buffer: weatherTransition?.materialFlowBuffer ?? materialFlowBuffer,
        },
      },
    ],
  });
  const slot = cache.mainBindGroupNextSlot;
  cache.mainBindGroups[slot] = {
    layout,
    uniformBuffer,
    colorView,
    depthView: exactDepthView,
    mainSampler,
    weatherView: exactWeatherView,
    weatherSampler,
    shapeView: exactShapeView,
    detailView: exactDetailView,
    noiseSampler: exactNoiseSampler,
    skyView: exactSkyView,
    multipleScatterView: exactMultipleScatter,
    transmittanceView: exactTransmittance,
    lutSampler,
    densityMomentsView,
    materialFlowBuffer,
    weatherTransition,
    weatherMaterialBuffer,
    occupancyView,
    occupancyUniformBuffer,
    weatherBoundsBuffer,
    densityCacheView,
    densityCacheUniform,
    deepShadowView,
    deepShadowUniform,
    lightingBudgetUniform,
    bindGroup,
  };
  cache.mainBindGroupNextSlot = (slot + 1) & 1;
  return bindGroup;
}

/** Resolve the temporal-upscale bind group without parity-frame churn. */
export function getOrCreateCloudUpscaleBindGroup(
  device: GPUDevice,
  cache: CloudCache,
  upscaleSourceView: GPUTextureView,
  colorView: GPUTextureView,
  depthView: GPUTextureView,
  lease?: CloudPreparationLease,
): GPUBindGroup {
  verifyCloudMutationLease(cache, lease);
  const sampler = cache.upscaleSampler!;
  const layout = cache.upscaleBindGroupLayout!;
  const uniformBuffer = cache.upscaleUniformBuffer!;
  for (let i = 0; i < cache.upscaleBindGroups.length; i++) {
    const entry = cache.upscaleBindGroups[i];
    if (
      entry?.layout === layout &&
      entry.uniformBuffer === uniformBuffer &&
      entry.upscaleSourceView === upscaleSourceView &&
      entry.colorView === colorView &&
      entry.depthView === depthView &&
      entry.sampler === sampler
    ) {
      return entry.bindGroup;
    }
  }

  const bindGroup = device.createBindGroup({
    layout,
    entries: [
      { binding: 0, resource: upscaleSourceView },
      { binding: 1, resource: colorView },
      { binding: 2, resource: depthView },
      { binding: 3, resource: sampler },
      { binding: 4, resource: { buffer: uniformBuffer } },
    ],
  });
  const slot = cache.upscaleBindGroupNextSlot;
  cache.upscaleBindGroups[slot] = {
    layout,
    uniformBuffer,
    upscaleSourceView,
    colorView,
    depthView,
    sampler,
    bindGroup,
  };
  cache.upscaleBindGroupNextSlot = (slot + 1) & 1;
  return bindGroup;
}

export function beginCloudFrameAttempt(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  planIdentity: object,
): unknown {
  const existingCache = context._cloudCache;
  const existingLease = existingCache?.openPreparationLease ?? null;
  const busy =
    openCloudPreparationLeases.has(context) ||
    existingLease !== null ||
    openCloudFrameAttempts.has(context);
  let cache = existingCache ?? null;
  let cpuStages: CloudCpuStageAccumulator;
  let counters: CloudFrameCounters;
  if (busy) {
    cpuStages = new CloudCpuStageAccumulator();
    if (existingCache?.cpuStages.snapshot().enabled === true) {
      cpuStages.setEnabled(true);
    }
    counters = createCloudFrameCounters();
  } else {
    cache = existingCache ?? ensureCloudCache(context);
    cpuStages = cache.cpuStages;
    counters = cache.observability;
  }
  resetCloudFrameCounters(counters);
  //>>includeStart('debug', pragmas.debug);
  if (!busy) {
    beginCloudCommandFrame(context, frameState.frameNumber);
  }
  //>>includeEnd('debug');
  const planView = (planIdentity as { readonly view?: unknown }).view;
  const view =
    typeof planView === "object" && planView !== null ? planView : null;
  const attempt: CloudFrameAttempt = {
    brand: cloudAttemptBrand,
    plan: planIdentity,
    view,
    context,
    frameNumber: frameState.frameNumber,
    cpuStages,
    counters,
    cache,
    busy,
    lease: null,
    totalGeneration: cpuStages.beginStage(CloudCpuStage.TOTAL),
    totalPaused: false,
    totalEnded: false,
    outcomePublished: false,
    finalized: false,
    originalError: undefined,
    negativeOutcome: null,
  };
  cloudFrameAttempts.add(attempt);
  if (!busy) {
    openCloudFrameAttempts.set(context, attempt);
  }
  return attempt;
}
