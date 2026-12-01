/// <reference types="@webgpu/types" />
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import { createCloudShadowBindGroupCache } from "./WebGPUCloudShadowBindGroupCache.js";
import { releaseCloudAttachmentGeneration } from "./WebGPUCloudReconstructionAttachments.js";
import {
  createCloudTemporalHistorySample,
  createCloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";
import {
  type CloudCache,
  type CloudFrameAttempt,
  type CloudFrameOutcome,
  type CloudMaskResourceEpoch,
  type CloudNegativeReason,
  type CloudPreparationLease,
  type NegativeCloudFrameOutcome,
  cloudFrameAttempts,
  cloudResourceGeneration,
  openCloudFrameAttempts,
  openCloudPreparationLeases,
} from "./WebGPUCloudCacheTypes.js";

/**
 * Context-tagged error reporter for the whole WebGPU cloud-frame chain: this
 * module, the post-frustum chain that brackets the frame, and the
 * environmental-effects stage that composites its result. Principle 3 requires
 * the context id to reach the message so a multi-context session can tell which
 * context failed; `GraphicsContext.log` takes a string only, so the prefix is
 * built here instead and the thrown value is passed through unstringified,
 * keeping its stack — and, for a non-Error throw, its identity — inspectable in
 * the console. Never pragma-wrapped: every caller is a real failure that
 * produces broken output.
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

function retireCloudMaskEpoch(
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

/**
 * Releases the owned reconstruction attachments without rewinding the generation
 * counter.
 *
 * Rewinding would let a retired bind group's key collide with a future one. The
 * pipeline, layout and uniform buffer are independent of both size and device,
 * so they survive a resize; only a device teardown through
 * `destroyProceduralCloudResources` drops them.
 */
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
  // The emitting group and both consuming groups reference textures that were
  // just destroyed. Dropping them here rather than relying on the generation
  // check is what keeps a resize from submitting a bind group whose depth
  // attachment no longer exists.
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

export function releaseCloudViewResources(
  context: CesiumGraphicsContext,
  view: object,
): void {
  context._cloudCache?.spatialRootBridge?.releaseView(view);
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
    cache.noisePreparation?.destroy();
    cache.noisePreparation = null;
    cache.noise = null;
    cache.noiseBaked = false;
    cache.selectedMarchPipeline = null;
    cache.marchRequestGuard.invalidate();
    cache.marchPipelines.clear();
    cache.marchModules = null;
    cache.marchPipelineLayout = null;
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
    // Half-resolution target and upscale resources.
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
    cache.upscaleBindGroupLayout = null;
    cache.upscaleSampler = null;
    clearCloudCompositeBindGroupCaches(cache, lease);
    // Temporal ping-pong history and resolve resources.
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
    // The LUT placeholder and its sampler. The real LUT textures are owned by
    // the performance manager, not by this cache.
    destroyCloudGpuResource(
      context,
      cache.lutPlaceholderTexture,
      "Cloud LUT placeholder",
    );
    cache.lutPlaceholderTexture = null;
    cache.lutPlaceholderView = null;
    cache.lutSampler = null;
    // Beer shadow map resources.
    destroyCloudGpuResource(
      context,
      cache.shadowTexture,
      "Cloud shadow texture",
    );
    cache.shadowTexture = null;
    cache.shadowView = null;
    destroyCloudGpuResource(
      context,
      cache.shadowPlaceholderTexture,
      "Cloud shadow placeholder",
    );
    cache.shadowPlaceholderTexture = null;
    cache.shadowPlaceholderView = null;
    cache.shadowSampler = null;
    cache.shadowPipeline = null;
    cache.shadowBindGroupLayout = null;
    cache.shadowBindGroups = createCloudShadowBindGroupCache();
    destroyCloudGpuResource(
      context,
      cache.shadowUniformBuffer,
      "Cloud shadow uniform buffer",
    );
    cache.shadowUniformBuffer = null;
    cache.shadowSize = 0;
    cache.shadowActive = false;
    // Cascade atlas and its uniform buffer.
    destroyCloudGpuResource(
      context,
      cache.shadowCascadeTexture,
      "Cloud shadow cascade texture",
    );
    cache.shadowCascadeTexture = null;
    cache.shadowCascadeView = null;
    destroyCloudGpuResource(
      context,
      cache.shadowCascadeUniformBuffer,
      "Cloud shadow cascade uniform buffer",
    );
    cache.shadowCascadeUniformBuffer = null;
    cache.shadowCascadeActive = false;
    cache.shadowCascadeSize = 0;
    // Transmittance-mask target and pipeline.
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
    // Reconstruction attachments. The targets and the bind group go through the
    // shared release, which keeps the generation counter monotonic so a retired
    // bind group's key can never be reused; the pipeline, layout and uniform
    // buffer are device-owned and only a teardown drops them.
    releaseCloudAttachmentResources(context, cache, lease);
    cache.attachmentPipeline = null;
    cache.attachmentBindGroupLayout = null;
    destroyCloudGpuResource(
      context,
      cache.attachmentUniformBuffer,
      "Cloud attachment uniform buffer",
    );
    cache.attachmentUniformBuffer = null;
    // The variant pipelines and layouts are device-owned exactly as the base
    // ones are, so they are dropped here and only here. Destroying them on a
    // flag flip would rebuild a pipeline on a user toggle, which is the hitch
    // the separate-object design avoids.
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
