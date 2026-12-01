/// <reference types="@webgpu/types" />
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import {
  CLOUD_HALF_FORMAT,
  type CloudCache,
  type CloudMaskResourceEpoch,
  type CloudPreparationLease,
  type PreparedCloudFrameOutcome,
  cloudAttemptBrand,
  cloudResourceGeneration,
  currentCloudEncoder,
  openCloudPreparationLeases,
  preparedCloudFrameBrand,
  publishedCloudFrameOutcomes,
} from "./WebGPUCloudCacheTypes.js";
import {
  cancelCloudPreparationLease,
  endCloudAttemptTotal,
  enrollCloudPreparationEncoder,
  reportCloudLifecycleError,
  tryRetireCloudPreparation,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";

/**
 * Lazily allocates the transmittance-mask target and pipeline; only reached once
 * a consumer has enabled capture. The r8unorm target is recreated on canvas
 * resize, while the pipeline is size-independent and is built once from the
 * retained cloud shader module and the shared cloud bind-group layout.
 */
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
    let texture: GPUTexture | null = null;
    let radianceTexture: GPUTexture | null = null;
    let radianceView: GPUTextureView | null = null;
    let view: GPUTextureView;
    try {
      texture = device.createTexture({
        label: "ProceduralClouds transmittance mask",
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: "r8unorm",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      view = texture.createView();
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
      for (const allocated of [texture, radianceTexture]) {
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
      texture,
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
    cache.maskTexture = texture;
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
    const layout = device.createPipelineLayout({
      label: "ProceduralClouds mask pipeline layout",
      bindGroupLayouts: [cache.bindGroupLayout],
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

function asPublishedPreparedOutcome(
  outcome: unknown,
): PreparedCloudFrameOutcome | null {
  if (
    typeof outcome !== "object" ||
    outcome === null ||
    !publishedCloudFrameOutcomes.has(outcome as PreparedCloudFrameOutcome)
  ) {
    return null;
  }
  const preparedOutcome = outcome as PreparedCloudFrameOutcome;
  const prepared = preparedOutcome.prepared;
  if (
    preparedOutcome.kind !== "prepared" ||
    prepared.brand !== preparedCloudFrameBrand ||
    prepared.attempt.brand !== cloudAttemptBrand ||
    prepared.lease !== prepared.attempt.lease
  ) {
    return null;
  }
  return preparedOutcome;
}

export function isPreparedCloudFrame(
  outcome: unknown,
  planIdentity: object,
): boolean {
  const preparedOutcome = asPublishedPreparedOutcome(outcome);
  if (!preparedOutcome || preparedOutcome.plan !== planIdentity) {
    return false;
  }
  const prepared = preparedOutcome.prepared;
  const lease = prepared.lease;
  return (
    prepared.plan === planIdentity &&
    prepared.attempt.plan === planIdentity &&
    prepared.device === lease.device &&
    prepared.device === prepared.attempt.context._device &&
    prepared.resourceGeneration === lease.resourceGeneration &&
    prepared.resourceGeneration ===
      cloudResourceGeneration(prepared.attempt.context) &&
    lease.cache?.openPreparationLease === lease &&
    openCloudPreparationLeases.get(prepared.attempt.context) === lease &&
    lease.usable &&
    !lease.terminal &&
    lease.lateVisibleFutureOpen
  );
}

export function completePreparedCloudMask(outcome: unknown): void {
  const preparedOutcome = asPublishedPreparedOutcome(outcome);
  if (!preparedOutcome) {
    return;
  }
  const lease = preparedOutcome.prepared.lease;
  lease.godRayFutureOpen = false;
  try {
    tryRetireCloudPreparation(lease);
  } catch (error: unknown) {
    reportCloudLifecycleError(
      lease.context,
      "Cloud mask future settlement failed.",
      error,
    );
  }
}

export function executePreparedCloudFrame(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  colorTextureView: GPUTextureView,
  depthTextureView: GPUTextureView,
  outputView: GPUTextureView,
  outcome: unknown,
): boolean {
  const preparedOutcome = asPublishedPreparedOutcome(outcome);
  if (!preparedOutcome) {
    return false;
  }
  const prepared = preparedOutcome.prepared;
  const lease = prepared.lease;
  try {
    if (
      !isPreparedCloudFrame(preparedOutcome, preparedOutcome.plan) ||
      context !== prepared.attempt.context ||
      frameState.frameNumber !== prepared.attempt.frameNumber ||
      depthTextureView !== prepared.nonColorBindings.depth ||
      !colorTextureView ||
      !outputView
    ) {
      return false;
    }
    const encoder = currentCloudEncoder(context);
    if (!encoder) {
      return false;
    }
    if (encoder !== lease.producerEncoder) {
      if (
        !lease.submittedEncoders.has(lease.producerEncoder) ||
        lease.abandonedEncoders.has(lease.producerEncoder) ||
        !enrollCloudPreparationEncoder(lease, encoder)
      ) {
        return false;
      }
    } else if (!lease.pendingEncoders.has(encoder)) {
      return false;
    }
    verifyCloudMutationLease(prepared.lease.cache!, lease);
    if (prepared.attempt.totalPaused) {
      prepared.lease.cache!.cpuStages.resumeStage(
        CloudCpuStage.TOTAL,
        prepared.attempt.totalGeneration,
      );
      prepared.attempt.totalPaused = false;
    }
    return prepared.executeLate(
      colorTextureView,
      depthTextureView,
      outputView,
      encoder,
    );
  } finally {
    lease.lateVisibleFutureOpen = false;
    endCloudAttemptTotal(prepared.attempt);
    tryRetireCloudPreparation(lease);
  }
}

export function cancelPreparedCloudFrame(outcome: unknown): void {
  const preparedOutcome = asPublishedPreparedOutcome(outcome);
  if (!preparedOutcome) {
    return;
  }
  try {
    cancelCloudPreparationLease(preparedOutcome.prepared.lease);
  } catch (error: unknown) {
    reportCloudLifecycleError(
      preparedOutcome.prepared.attempt.context,
      "Cloud preparation cancellation failed.",
      error,
    );
  }
}
