/// <reference types="@webgpu/types" />
import { releaseScalarZeroView } from "./WebGPUCloudScalarZeroMarch.js";
import { releaseCloudPreviewView } from "./WebGPUCloudPreviewContinuity.js";
import type { CloudSpatialProxyReaderOptions } from "./WebGPUCloudSpatialProxyQuery.js";
import {
  buildCloudQualityInputs,
  shouldDefaultPhysicalAerial,
  type CloudQualityConfigLike,
} from "./WebGPUCloudTierPresets.js";
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import {
  destroyCloudShadowTargets,
  invalidateCloudShadowSchedule,
} from "./WebGPUCloudShadowTargets.js";
import { releaseCloudAttachmentGeneration } from "./WebGPUCloudReconstructionAttachments.js";
import {
  createCloudTemporalHistorySample,
  createCloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";
import {
  CLOUD_HALF_FORMAT,
  cloudFrameAttempts,
  cloudResourceGeneration,
  currentCloudEncoder,
  openCloudFrameAttempts,
  openCloudPreparationLeases,
  type CloudCache,
  type CloudFrameAttempt,
  type CloudFrameOutcome,
  type CloudMaskResourceEpoch,
  type CloudNegativeReason,
  type CloudPreparationLease,
  type NegativeCloudFrameOutcome,
} from "./WebGPUCloudCacheTypes.js";

/**
 * Context-tagged error reporter for the WebGPU cloud-frame chain.
 */
export function reportCloudLifecycleError(
  context: CesiumGraphicsContext,
  message: string,
  error: unknown,
): void {
  console.error(`[CesiumJS:webgpu:ctx-${context.id ?? "?"}] ${message}`, error);
}

export function destroyCloudGpuResource(
  context: CesiumGraphicsContext,
  resource: { destroy(): void } | null | undefined,
  label: string,
): void {
  if (!resource) {
    return;
  }
  try {
    resource.destroy();
  } catch (error: unknown) {
    reportCloudLifecycleError(context, `${label} destroy failed.`, error);
  }
}

/** Retire a superseded weather texture or its metadata after queued draws release it. */
export function retireRegionalWeatherResource(
  context: CesiumGraphicsContext,
  resource: GPUTexture | GPUBuffer,
): void {
  if (context.scheduleCloudResourceDestroy) {
    context.scheduleCloudResourceDestroy(resource, (success) => {
      if (!success) {
        reportCloudLifecycleError(
          context,
          "Regional weather resource destroy failed.",
          resource.label,
        );
      }
    });
  } else {
    destroyCloudGpuResource(context, resource, "Regional weather resource");
  }
}

export function negativeCloudFrameOutcome(
  plan: object,
  reason: CloudNegativeReason,
  attempt: CloudFrameAttempt | null = null,
): NegativeCloudFrameOutcome {
  return Object.freeze({
    kind: "negative",
    plan,
    reason,
    maskView: null,
    attempt,
  });
}

export function endCloudAttemptTotal(attempt: CloudFrameAttempt): void {
  if (attempt.totalEnded) {
    return;
  }
  attempt.totalEnded = true;
  attempt.totalPaused = false;
  try {
    attempt.cpuStages.endStage(CloudCpuStage.TOTAL, attempt.totalGeneration);
  } catch (error: unknown) {
    reportCloudLifecycleError(
      attempt.context,
      "Cloud total timing settlement failed.",
      error,
    );
  }
}

export function retireCloudMaskEpoch(
  lease: CloudPreparationLease,
  epoch: CloudMaskResourceEpoch,
): void {
  if (epoch.destroyAttempted) {
    lease.retiredMaskEpochs.delete(epoch);
    return;
  }
  epoch.terminal = true;
  epoch.destroyAttempted = true;
  lease.retiredMaskEpochs.delete(epoch);
  for (const texture of [epoch.texture, epoch.radianceTexture]) {
    if (!texture) {
      continue;
    }
    try {
      texture.destroy();
    } catch (error: unknown) {
      reportCloudLifecycleError(
        lease.context,
        "Cloud mask retirement destroy failed.",
        error,
      );
    }
  }
}

export function tryRetireCloudPreparation(lease: CloudPreparationLease): void {
  if (
    lease.terminal ||
    lease.pendingEncoders.size !== 0 ||
    lease.godRayFutureOpen ||
    lease.lateVisibleFutureOpen
  ) {
    return;
  }
  lease.terminal = true;
  const cache = lease.cache;
  if (cache?.openPreparationLease === lease) {
    cache.openPreparationLease = null;
  }
  if (openCloudPreparationLeases.get(lease.context) === lease) {
    openCloudPreparationLeases.delete(lease.context);
  }
  if (openCloudFrameAttempts.get(lease.context) === lease.attempt) {
    openCloudFrameAttempts.delete(lease.context);
  }
  for (const epoch of lease.retiredMaskEpochs) {
    retireCloudMaskEpoch(lease, epoch);
  }
}

export function cancelCloudPreparationLease(
  lease: CloudPreparationLease,
): void {
  lease.godRayFutureOpen = false;
  lease.lateVisibleFutureOpen = false;
  endCloudAttemptTotal(lease.attempt);
  lease.attempt.finalized = true;
  tryRetireCloudPreparation(lease);
}

export function enrollCloudPreparationEncoder(
  lease: CloudPreparationLease,
  encoder: GPUCommandEncoder,
): boolean {
  if (
    lease.terminal ||
    !lease.usable ||
    lease.pendingEncoders.has(encoder) ||
    lease.submittedEncoders.has(encoder)
  ) {
    return lease.pendingEncoders.has(encoder);
  }
  const enqueue = lease.context.enqueueAfterCommandEncoderSubmit;
  if (typeof enqueue !== "function") {
    return false;
  }
  lease.pendingEncoders.add(encoder);
  let accepted = false;
  try {
    accepted = enqueue.call(
      lease.context,
      encoder,
      (submitted: boolean): void => {
        try {
          if (!lease.pendingEncoders.delete(encoder)) {
            return;
          }
          // Recording a shadow updates its projection before the atlas is submitted.
          // Only the matching lease and its actual writing encoder may publish it.
          const cache = lease.cache;
          if (cache?.weatherPendingEncoder === encoder) {
            cache.weatherPendingEncoder = undefined;
            if (!submitted) {
              cache.weatherContentVersion = -2;
              cache.weatherDispatchedFrame = undefined;
              cache.toroidalClipmap?.invalidateColumns();
              invalidateCloudShadowSchedule(cache);
            }
          }
          const pending = cache?.shadowPendingWrite;
          if (
            cache &&
            pending?.lease === lease &&
            pending.encoder === encoder
          ) {
            cache.shadowPendingWrite = null;
            if (!submitted) {
              // The matrices and cache keys describe texels the GPU never
              // received. Force a complete refresh on the next usable frame.
              cache.shadowActive = false;
              cache.shadowCascadeActive = false;
              cache.shadowPublicationFrame = undefined;
              cache.shadowPublicationView = null;
              invalidateCloudShadowSchedule(cache);
              cache.shadowRenderedFrame = undefined;
            }
          }
          if (submitted) {
            lease.submittedEncoders.add(encoder);
          } else {
            lease.abandonedEncoders.add(encoder);
            lease.usable = false;
            lease.godRayFutureOpen = false;
            lease.lateVisibleFutureOpen = false;
            endCloudAttemptTotal(lease.attempt);
          }
          tryRetireCloudPreparation(lease);
        } catch (error: unknown) {
          reportCloudLifecycleError(
            lease.context,
            "Cloud encoder disposition settlement failed.",
            error,
          );
          lease.pendingEncoders.delete(encoder);
          lease.usable = false;
          lease.godRayFutureOpen = false;
          lease.lateVisibleFutureOpen = false;
          try {
            endCloudAttemptTotal(lease.attempt);
            tryRetireCloudPreparation(lease);
          } catch (settlementError: unknown) {
            reportCloudLifecycleError(
              lease.context,
              "Cloud encoder fallback settlement failed.",
              settlementError,
            );
          }
        }
      },
    );
  } catch (error: unknown) {
    reportCloudLifecycleError(
      lease.context,
      "Cloud encoder enrollment failed.",
      error,
    );
  }
  if (!accepted) {
    lease.pendingEncoders.delete(encoder);
  }
  return accepted;
}

export function beginCloudPreparationLease(
  context: CesiumGraphicsContext,
  attempt: CloudFrameAttempt,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
): CloudPreparationLease | null {
  if (
    openCloudPreparationLeases.has(context) ||
    context._cloudCache?.openPreparationLease
  ) {
    return null;
  }
  const lease = {} as CloudPreparationLease;
  Object.assign(lease, {
    attempt,
    context,
    device,
    resourceGeneration: cloudResourceGeneration(context),
    producerEncoder: encoder,
    pendingEncoders: new Set<GPUCommandEncoder>(),
    submittedEncoders: new Set<GPUCommandEncoder>(),
    abandonedEncoders: new Set<GPUCommandEncoder>(),
    retiredMaskEpochs: new Set<CloudMaskResourceEpoch>(),
    cache: null,
    receipt: null,
    godRayFutureOpen: false,
    lateVisibleFutureOpen: true,
    usable: true,
    terminal: false,
  });
  attempt.lease = lease;
  openCloudPreparationLeases.set(context, lease);
  if (!enrollCloudPreparationEncoder(lease, encoder)) {
    openCloudPreparationLeases.delete(context);
    lease.usable = false;
    lease.lateVisibleFutureOpen = false;
    lease.terminal = true;
    return null;
  }
  return lease;
}

export function verifyCloudMutationLease(
  cache: Pick<CloudCache, "openPreparationLease">,
  lease: CloudPreparationLease | undefined,
): void {
  const openLease = cache.openPreparationLease ?? null;
  if (openLease !== null && openLease !== lease) {
    throw new Error("Cloud GPU resources are held by another preparation.");
  }
  if (lease && (lease.terminal || !lease.usable)) {
    throw new Error("Cloud preparation is no longer usable.");
  }
}

export function invalidateCloudFrameMask(context: CesiumGraphicsContext): void {
  const cache = context._cloudCache;
  if (!cache) {
    return;
  }
  cache.maskRenderedThisFrame = false;
  cache.primaryReuseApplied = false;
  cache.currentMaskReceipt = null;
  cache.maskFrameNumber = -1;
  cache.maskReceiptGeneration = 0;
}

/**
 * Whether the planet-centred cloud shell lies wholly outside one frustum plane
 * (plane.w < -outerR), so the frame has no cloud to march.
 */
export function cloudShellOutsideFrustum(
  frameState: CesiumFrameState,
  config: CloudVolumetricsConfig,
): boolean {
  const planes = frameState.cullingVolume?.planes;
  if (planes === undefined || planes.length === 0) {
    return false;
  }
  const outerR =
    6378137.0 +
    Math.max(
      config.cloudLayerTop ?? 4000.0,
      config.cloudIndependentWeatherLayers === true ? 32768.0 : 0.0,
    );
  for (let p = 0; p < planes.length; p++) {
    if (planes[p].w < -outerR) {
      return true;
    }
  }
  return false;
}

export function finishNegativeCloudFrameAttempt(
  value: unknown,
  reason: CloudNegativeReason,
): CloudFrameOutcome {
  if (
    typeof value !== "object" ||
    value === null ||
    !cloudFrameAttempts.has(value as CloudFrameAttempt)
  ) {
    return negativeCloudFrameOutcome(Object.freeze({}), reason);
  }
  const attempt = value as CloudFrameAttempt;
  if (attempt.negativeOutcome) {
    return attempt.negativeOutcome;
  }
  if (attempt.lease) {
    cancelCloudPreparationLease(attempt.lease);
  } else {
    endCloudAttemptTotal(attempt);
    attempt.finalized = true;
  }
  if (openCloudFrameAttempts.get(attempt.context) === attempt) {
    openCloudFrameAttempts.delete(attempt.context);
  }
  const outcome = negativeCloudFrameOutcome(attempt.plan, reason, attempt);
  attempt.negativeOutcome = outcome;
  return outcome;
}

export function clearCloudCompositeBindGroupCaches(
  cache: Pick<
    CloudCache,
    | "mainBindGroups"
    | "mainBindGroupNextSlot"
    | "upscaleBindGroups"
    | "upscaleBindGroupNextSlot"
    | "openPreparationLease"
  >,
  lease?: CloudPreparationLease,
): void {
  verifyCloudMutationLease(cache, lease);
  cache.mainBindGroups = [null, null];
  cache.mainBindGroupNextSlot = 0;
  cache.upscaleBindGroups = [null, null];
  cache.upscaleBindGroupNextSlot = 0;
}

export function releaseCloudAttachmentResources(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  lease?: CloudPreparationLease,
): void {
  verifyCloudMutationLease(cache, lease);
  for (let i = 0; i < cache.attachmentTextures.length; i++) {
    destroyCloudGpuResource(
      context,
      cache.attachmentTextures[i],
      `Cloud reconstruction attachment ${i}`,
    );
    cache.attachmentTextures[i] = null;
    cache.attachmentViews[i] = null;
  }
  cache.attachmentBindGroup = null;
  cache.attachmentBindGroupSourceView = null;
  cache.attachmentRenderedThisFrame = false;
  cache.attachmentEmitBindGroup = null;
  cache.attachmentEmitBindGroupSourceView = null;
  cache.attachmentEmitBindGroupDepthView = null;
  cache.temporalConsumeBindGroups = [null, null];
  cache.temporalConsumeBindGroupSourceView = null;
  cache.temporalConsumeAttachmentGeneration = 0;
  cache.reconstructionEmittedThisFrame = false;
  cache.reconstructionConsumedThisFrame = false;
  releaseCloudAttachmentGeneration(cache.attachmentGeneration);
}

/** Detach regional demand on a skipped cloud frame without retiring the View. */
export function releaseCloudRegionalCoverage(
  context: CesiumGraphicsContext,
  view: object,
): void {
  context._cloudCache?.regionalResources?.setCoverageProvider(view, undefined);
}

export function releaseCloudViewResources(
  context: CesiumGraphicsContext,
  view: object,
): void {
  releaseCloudPreviewView(context, view);
  const attempt = openCloudFrameAttempts.get(context);
  if (attempt?.view === view) {
    attempt.shadowViewReleased = true;
  }
  const cache = context._cloudCache;
  if (cache) {
    if (cache.shadowPublicationView === view) {
      // The submission callback loses its ticket with this owner. The next
      // view must refresh any map and atlas whose writes are still pending.
      if (cache.shadowPendingWrite) {
        invalidateCloudShadowSchedule(cache);
        cache.shadowRenderedFrame = undefined;
        cache.shadowActive = false;
        cache.shadowCascadeActive = false;
        cache.shadowPublicationFrame = undefined;
      }
      cache.shadowPublicationView = null;
      cache.shadowPendingWrite = null;
    }
    releaseCloudRegionalCoverage(context, view);
    releaseScalarZeroView(cache, view);
    cache.releaseWaterReflection?.(view);
    cache.spatialRootBridge?.releaseView(view);
  }
}

export function destroyProceduralCloudResources(
  context: CesiumGraphicsContext,
  lease?: CloudPreparationLease,
): void {
  const cache = context._cloudCache;
  if (cache) {
    const openAttempt = openCloudFrameAttempts.get(context);
    if (openAttempt && openAttempt.lease !== lease) {
      throw new Error("Cloud resources are held by an open frame attempt.");
    }
    verifyCloudMutationLease(cache, lease);
    const spatialRootBridge = cache.spatialRootBridge;
    cache.spatialRootBridge = null;
    try {
      spatialRootBridge?.destroy();
    } catch (error: unknown) {
      reportCloudLifecycleError(
        context,
        "Cloud spatial resource cleanup failed.",
        error,
      );
    }
    destroyCloudGpuResource(
      context,
      cache.uniformBuffer,
      "Cloud uniform buffer",
    );
    cache.materialFlow.destroy();
    cache.typedWeather?.destroy();
    cache.typedWeather = null;
    cache.weatherMaterialsRequested = false;
    cache.weatherTransition?.destroy();
    cache.weatherTransition = null;
    cache.weatherTransitionRequested = false;
    cache.weatherTransitionActive = false;
    cache.regionalResources?.destroy();
    cache.regionalResources = null;
    cache.regionalCoverageActive = false;
    cache.regionalCondensateActive = false;
    cache.regionalFormationGuideActive = false;
    cache.regionalPrepared = null;
    cache.weatherPreviousFlow = undefined;
    cache.weatherFlow = undefined;
    cache.geographicWindRequested = false;
    cache.spatialOccupancy?.destroy();
    cache.spatialOccupancy = null;
    cache.spatialOccupancyActive = false;
    cache.weatherBounds?.destroy();
    cache.weatherBounds = null;
    cache.weatherBoundsActive = false;
    cache.densityCache?.destroy();
    cache.densityCache = null;
    cache.densityCacheActive = false;
    cache.primaryDensityActive = false;
    cache.lightingBudget?.destroy();
    cache.lightingBudget = null;
    cache.contributionLightingActive = false;
    cache.deepShadowCache?.destroy();
    cache.deepShadowCache = null;
    cache.deepShadowActive = false;
    cache.directionalLightingRequested = false;
    cache.densityMoments?.destroy();
    cache.densityMoments = null;
    cache.densityMomentsEnabled = false;
    if (cache.sampledShape) {
      if (context.scheduleCloudResourceDestroy) {
        context.scheduleCloudResourceDestroy(cache.sampledShape, () => {});
      } else {
        destroyCloudGpuResource(
          context,
          cache.sampledShape,
          "Sampled cloud shape",
        );
      }
      cache.sampledShape = undefined;
    }
    cache.noisePreparation?.destroy();
    cache.noisePreparation = null;
    cache.noise = null;
    cache.noiseBaked = false;
    cache.selectedMarchPipeline = null;
    cache.marchRequestGuard.invalidate();
    cache.marchPipelines.clear();
    cache.marchModules = null;
    cache.marchPipelineLayout = null;
    cache.marchPipelineLayoutClipmap = null;
    cache.releaseWaterReflection?.();
    cache.toroidalClipmap?.destroy();
    cache.toroidalClipmap = null;
    if (cache.quarterTexture) {
      destroyCloudGpuResource(
        context,
        cache.quarterTexture,
        "Cloud quarter-res checkerboard target",
      );
      cache.quarterTexture = null;
      cache.quarterView = null;
      cache.quarterWidth = 0;
      cache.quarterHeight = 0;
    }
    if (cache.quarterDepthTexture) {
      destroyCloudGpuResource(
        context,
        cache.quarterDepthTexture,
        "Cloud checkerboard depth",
      );
      cache.quarterDepthTexture = null;
      cache.quarterDepthView = null;
    }
    cache.checkerboardActive = false;
    cache.temporalCheckerboardPipeline = null;
    cache.temporalCheckerboardBgl = null;
    cache.temporalCheckerboardBindGroups = [null, null];
    cache.temporalCheckerboardSourceView = null;
    cache.temporalCheckerboardDepthView = null;
    cache.pipeline = null;
    cache.uniformBuffer = null;
    cache.bindGroupLayout = null;
    cache.sampler = null;
    destroyCloudGpuResource(
      context,
      cache.weatherTexture,
      "Cloud weather texture",
    );
    destroyCloudGpuResource(
      context,
      cache.weatherFallbackTexture,
      "Cloud weather fallback",
    );
    cache.weatherTexture = null;
    cache.weatherTextureLayers = 0;
    cache.weatherPendingEncoder = undefined;
    cache.weatherVertical = undefined;
    cache.weatherVerticalRequested = false;
    cache.weatherPopulations = undefined;
    cache.weatherPopulationsRequested = false;
    cache.weatherView = null;
    cache.weatherFallbackTexture = null;
    cache.weatherFallbackView = null;
    cache.proceduralWeatherBytes = null;
    cache.weatherProviderVersion = -2;
    cache.weatherContentVersion = -2;
    cache.weatherProviderBytes = null;
    destroyCloudGpuResource(context, cache.halfTexture, "Cloud half target");
    cache.halfTexture = null;
    cache.halfView = null;
    cache.halfWidth = 0;
    cache.halfHeight = 0;
    cache.halfPipeline = null;
    destroyCloudGpuResource(
      context,
      cache.upscaleUniformBuffer,
      "Cloud upscale uniform buffer",
    );
    cache.upscaleUniformBuffer = null;
    cache.upscalePipeline = null;
    cache.upscalePipelineFormat = undefined;
    cache.upscaleBindGroupLayout = null;
    cache.upscaleSampler = null;
    clearCloudCompositeBindGroupCaches(cache, lease);
    destroyCloudGpuResource(
      context,
      cache.temporalHistory[0],
      "Cloud history 0",
    );
    destroyCloudGpuResource(
      context,
      cache.temporalHistory[1],
      "Cloud history 1",
    );
    cache.temporalHistory = [null, null];
    cache.temporalHistoryView = [null, null];
    cache.temporalWidth = 0;
    cache.temporalHeight = 0;
    cache.temporalRead = 0;
    cache.temporalFirstFrame = true;
    destroyCloudGpuResource(
      context,
      cache.temporalUniformBuffer,
      "Cloud temporal uniform buffer",
    );
    cache.temporalUniformBuffer = null;
    cache.temporalPipeline = null;
    cache.temporalBindGroupLayout = null;
    cache.temporalBindGroups = [null, null];
    cache.temporalBindGroupSourceView = null;
    cache.temporalSampler = null;
    cache.temporalHistoryState = createCloudTemporalHistoryState();
    cache.temporalHistorySample = createCloudTemporalHistorySample();
    cache.temporalHistoryLatchedResetReasons = 0;
    cache.temporalHistoryPendingResetReasons = 0;
    cache.temporalHistoryGeneration = 0;
    cache.temporalHistoryResetReasons = 0;
    cache.temporalHistoryResetCount = 0;
    cache.temporalHistoryAcceptedFrames = 0;
    destroyCloudGpuResource(
      context,
      cache.lutPlaceholderTexture,
      "Cloud LUT placeholder",
    );
    cache.lutPlaceholderTexture = null;
    cache.lutPlaceholderView = null;
    cache.lutSampler = null;
    destroyCloudShadowTargets(context, cache, destroyCloudGpuResource);
    destroyCloudGpuResource(context, cache.maskTexture, "Cloud mask texture");
    destroyCloudGpuResource(
      context,
      cache.maskResourceEpoch?.radianceTexture ?? null,
      "Cloud primary radiance",
    );
    cache.primaryReuse?.destroy();
    cache.primaryReuse = null;
    cache.maskTexture = null;
    cache.maskView = null;
    cache.maskWidth = 0;
    cache.maskHeight = 0;
    cache.maskPipeline = null;
    cache.maskShaderModule = null;
    cache.maskRenderedThisFrame = false;
    releaseCloudAttachmentResources(context, cache, lease);
    cache.attachmentPipeline = null;
    cache.attachmentBindGroupLayout = null;
    destroyCloudGpuResource(
      context,
      cache.attachmentUniformBuffer,
      "Cloud attachment uniform buffer",
    );
    cache.attachmentUniformBuffer = null;
    cache.halfEmitPipeline = null;
    cache.attachmentEmitPipeline = null;
    cache.attachmentEmitBindGroupLayout = null;
    cache.temporalConsumePipeline = null;
    cache.temporalConsumeBindGroupLayout = null;
    cache.initialized = false;
    cache.device = null;
    context._cloudCache = undefined;
  }
}

export function destroyCloudContextResources(
  context: CesiumGraphicsContext,
): void {
  const lease = openCloudPreparationLeases.get(context);
  const attempt = openCloudFrameAttempts.get(context);
  if (attempt) {
    finishNegativeCloudFrameAttempt(attempt, "resource-not-ready");
  } else if (lease) {
    cancelCloudPreparationLease(lease);
  }
  if (lease && lease.pendingEncoders.size !== 0) {
    throw new Error("Cloud context cleanup still holds an unsettled encoder.");
  }
  destroyProceduralCloudResources(context);
}

export type CloudPreparationSlotResult =
  | { readonly abortedOutcome: CloudFrameOutcome }
  | {
      readonly ready: {
        readonly attempt: CloudFrameAttempt;
        readonly planIdentity: object;
        readonly device: GPUDevice;
        readonly encoder: GPUCommandEncoder;
        readonly lease: CloudPreparationLease;
      };
    };

export function acquireCloudPreparationSlot(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  attemptValue: unknown,
): CloudPreparationSlotResult {
  if (
    typeof attemptValue !== "object" ||
    attemptValue === null ||
    !cloudFrameAttempts.has(attemptValue as CloudFrameAttempt)
  ) {
    return {
      abortedOutcome: negativeCloudFrameOutcome(
        Object.freeze({}),
        "resource-not-ready",
      ),
    };
  }
  const attempt = attemptValue as CloudFrameAttempt;
  const planIdentity = attempt.plan;
  if (
    attempt.context !== context ||
    attempt.frameNumber !== frameState.frameNumber ||
    attempt.finalized
  ) {
    return {
      abortedOutcome: finishNegativeCloudFrameAttempt(
        attempt,
        "resource-not-ready",
      ),
    };
  }
  if (attempt.busy) {
    return {
      abortedOutcome: finishNegativeCloudFrameAttempt(
        attempt,
        "preparation-busy",
      ),
    };
  }
  const device = context._device;
  if (!device) {
    return {
      abortedOutcome: finishNegativeCloudFrameAttempt(
        attempt,
        "missing-device",
      ),
    };
  }
  const encoder = currentCloudEncoder(context);
  if (!encoder) {
    return {
      abortedOutcome: finishNegativeCloudFrameAttempt(
        attempt,
        "missing-encoder",
      ),
    };
  }
  const existingLease = context._cloudCache?.openPreparationLease ?? null;
  if (openCloudPreparationLeases.has(context) || existingLease !== null) {
    return {
      abortedOutcome: finishNegativeCloudFrameAttempt(
        attempt,
        "preparation-busy",
      ),
    };
  }
  const lease = beginCloudPreparationLease(context, attempt, device, encoder);
  if (!lease) {
    return {
      abortedOutcome: finishNegativeCloudFrameAttempt(
        attempt,
        "encoder-mismatch",
      ),
    };
  }
  invalidateCloudFrameMask(context);
  return {
    ready: { attempt, planIdentity, device, encoder, lease },
  };
}

export function ensureCloudMaskResources(
  device: GPUDevice,
  cache: CloudCache,
  width: number,
  height: number,
  lease: CloudPreparationLease,
  radiance = false,
  requireMaskPipeline = true,
): CloudMaskResourceEpoch | null {
  verifyCloudMutationLease(cache, lease);
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  if (
    !cache.maskTexture ||
    cache.maskWidth !== w ||
    cache.maskHeight !== h ||
    !!cache.maskResourceEpoch?.radianceTexture !== radiance
  ) {
    let maskTex: GPUTexture | null = null;
    let radianceTexture: GPUTexture | null = null;
    let radianceView: GPUTextureView | null = null;
    let view: GPUTextureView;
    try {
      maskTex = device.createTexture({
        label: "ProceduralClouds transmittance mask",
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: "r8unorm",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      view = maskTex.createView();
      if (radiance) {
        radianceTexture = device.createTexture({
          label: "Cloud primary radiance",
          size: { width: w, height: h, depthOrArrayLayers: 1 },
          format: CLOUD_HALF_FORMAT,
          usage:
            GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        radianceView = radianceTexture.createView();
      }
    } catch (error: unknown) {
      for (const allocated of [maskTex, radianceTexture]) {
        if (!allocated) {
          continue;
        }
        try {
          allocated.destroy();
        } catch (destroyError: unknown) {
          reportCloudLifecycleError(
            lease.context,
            "Cloud mask allocation rollback destroy failed.",
            destroyError,
          );
        }
      }
      throw error;
    }
    const oldEpoch = cache.maskResourceEpoch;
    cache.maskGeneration++;
    const nextEpoch: CloudMaskResourceEpoch = {
      generation: cache.maskGeneration,
      texture: maskTex,
      view,
      radianceTexture,
      radianceView,
      width: w,
      height: h,
      device,
      resourceGeneration: lease.resourceGeneration,
      destroyAttempted: false,
      terminal: false,
    };
    cache.maskTexture = maskTex;
    cache.maskView = view;
    cache.maskWidth = w;
    cache.maskHeight = h;
    cache.maskResourceEpoch = nextEpoch;
    if (oldEpoch) {
      lease.retiredMaskEpochs.add(oldEpoch);
    }
  }
  if (
    requireMaskPipeline &&
    !cache.maskPipeline &&
    cache.maskShaderModule &&
    cache.bindGroupLayout
  ) {
    const useClipmapGroup1 =
      ((cache.selectedMarchDefinesExt2 ?? 0) &
        ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP) !==
        0 && Boolean(cache.toroidalClipmap?.bindGroupLayout);
    const layout = device.createPipelineLayout({
      label: "ProceduralClouds mask pipeline layout",
      bindGroupLayouts: useClipmapGroup1
        ? [cache.bindGroupLayout, cache.toroidalClipmap!.bindGroupLayout]
        : [cache.bindGroupLayout],
    });
    cache.maskPipeline = device.createRenderPipeline({
      label: "ProceduralClouds mask pipeline",
      layout,
      vertex: { module: cache.maskShaderModule, entryPoint: "vertexMain" },
      fragment: {
        module: cache.maskShaderModule,
        entryPoint: "fragmentCloudMaskMain",
        targets: [{ format: "r8unorm" }],
      },
      primitive: { topology: "triangle-list" },
    });
  }
  return cache.maskResourceEpoch;
}

export function initializeCloudAttemptCacheAndSpatial(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  attempt: CloudFrameAttempt,
  lease: CloudPreparationLease,
  config: CloudVolumetricsConfig,
  ensureCloudCacheFn: (
    ctx: CesiumGraphicsContext,
    leaseArg: CloudPreparationLease,
  ) => CloudCache,
): { cache: CloudCache; spatialRequested: boolean } {
  const spatialOptions = config as CloudVolumetricsConfig &
    CloudSpatialProxyReaderOptions;
  let cache: CloudCache;
  try {
    cache = ensureCloudCacheFn(context, lease);
    const cameraHeightM = frameState.camera?.positionCartographic?.height ?? 0;
    const earlyQualityInputs = buildCloudQualityInputs(
      config as unknown as CloudQualityConfigLike,
      cameraHeightM,
    );
    if (!shouldDefaultPhysicalAerial(earlyQualityInputs) && attempt.view) {
      // Retire this View's admission before empty, culled and non-half-res early exits.
      releaseScalarZeroView(cache, attempt.view);
    }
    if (cache.cpuStages !== attempt.cpuStages) {
      cache.cpuStages = attempt.cpuStages;
    }
    if (cache.observability !== attempt.counters) {
      cache.observability = attempt.counters;
    }
    attempt.cache = cache;
    const spatialRequested =
      spatialOptions.cloudSpatialHlod === true ||
      spatialOptions.cloudSpatialImpostor === true;
    if (!spatialRequested) {
      cache.spatialRootBridge?.cancel();
    }
    //>>includeStart('debug', pragmas.debug);
    cache.startupStartedAt ??= performance.now();
    //>>includeEnd('debug');
    return { cache, spatialRequested };
  } catch (error: unknown) {
    attempt.originalError = error;
    cancelCloudPreparationLease(lease);
    throw error;
  }
}
