/// <reference types="@webgpu/types" />
import {
  getOrCreateCloudMainBindGroup,
  getOrCreateCloudUpscaleBindGroup,
} from "./WebGPUCloudBindGroupFactory.js";
import { visibleCloudShapeView } from "./WebGPUCloudSampledShape.js";
import {
  CLOUD_UPSCALE_DEPTH_SIGMA,
  cloudAttemptBrand,
  cloudMaskReceiptBrand,
  cloudResourceGeneration,
  currentCloudEncoder,
  openCloudPreparationLeases,
  preparedCloudFrameBrand,
  publishedCloudFrameOutcomes,
  resolveCloudInverseCurrentVpRte,
  timedCloudPass,
  type CloudCache,
  type CloudFrameOutcome,
  type CloudMainUniformEpoch,
  type CloudMaskReceipt,
  type CloudNonColorBindings,
  type CloudPreparationLease,
  type PreparedCloudFrame,
  type PreparedCloudFrameOutcome,
} from "./WebGPUCloudCacheTypes.js";
import {
  cancelCloudPreparationLease,
  endCloudAttemptTotal,
  enrollCloudPreparationEncoder,
  ensureCloudMaskResources,
  finishNegativeCloudFrameAttempt,
  reportCloudLifecycleError,
  tryRetireCloudPreparation,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";
import type { PackedCloudUniformState } from "./WebGPUCloudFrameUniformPacker.js";
import type { CloudNoiseBindings } from "./WebGPUCloudNoisePreparation.js";
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import { CloudPrimaryReuseResources } from "./WebGPUCloudPrimaryReuse.js";
import {
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
} from "./WebGPUCloudReconstructionAttachments.js";
import { encodeCloudShadowPasses } from "./WebGPUCloudShadowDispatch.js";
import type { CloudSpatialProxyBridgeFamily } from "./WebGPUCloudSpatialProxyRootBridge.js";
import {
  cloudReconstructionVariantReady,
  encodeCloudAttachmentsAndTemporalResolve,
  ensureCloudAttachmentResources,
} from "./WebGPUCloudTemporalAndAttachments.js";
import { selectFixedLowCloudMarchPipeline } from "./WebGPUCloudMarchPipelines.js";
import { cloudMarchActiveFeatures } from "./WebGPUCloudMarchFeatures.js";
import {
  cloudMarchDefines,
  cloudMarchDefinesExt,
} from "./WebGPUCloudMarchRecipe.js";
import { recordCloudPreviewDraw } from "./WebGPUCloudPreviewContinuity.js";
import {
  scalarZeroDraw,
  scalarZeroMarchHi,
} from "./WebGPUCloudScalarZeroMarch.js";
import { CLOUD_QUALITY_FLAGS_SLOT } from "./WebGPUCloudUniformLayout.js";
import type { CloudTierPreset } from "./WebGPUCloudTierPresets.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";

export interface CloudVisibleCompositeParams {
  readonly context: CesiumGraphicsContext;
  readonly device: GPUDevice;
  readonly encoder: GPUCommandEncoder;
  readonly frameState: CesiumFrameState;
  readonly cache: CloudCache;
  readonly config: CloudVolumetricsConfig;
  readonly lease: CloudPreparationLease;
  readonly colorTextureView: GPUTextureView;
  readonly depthTextureView: GPUTextureView;
  readonly outputView: GPUTextureView;
  readonly bindGroup: GPUBindGroup;
  readonly spatialDraw:
    ReturnType<CloudSpatialProxyBridgeFamily["forEncoder"]> | undefined;
  readonly canvasW: number;
  readonly canvasH: number;
  readonly halfResActive: boolean;
  readonly temporalActive: boolean;
  readonly temporalReprojectionSupported: boolean;
  readonly multiDeckOn: boolean;
  readonly cloudPreset: CloudTierPreset;
  readonly reusedPrimary: boolean;
  readonly reusedPrimaryDepth: boolean;
  readonly primaryColorView: GPUTextureView | null;
  readonly reuseCompositePipeline: GPURenderPipeline | null;
  readonly reuseOwner: CloudPrimaryReuseResources | null;
  readonly proceduralCloudsSource?: string;
  readonly scalarZeroSourceFactory?: () => string | undefined;
  readonly marchPipeline?: GPURenderPipeline;
  readonly attemptView?: object | null;
  readonly packed?: PackedCloudUniformState;
}

export function encodeCloudVisibleCompositePass(
  params: CloudVisibleCompositeParams,
): void {
  const {
    context,
    device,
    encoder,
    frameState,
    cache,
    config,
    lease,
    colorTextureView,
    depthTextureView,
    outputView,
    bindGroup,
    spatialDraw,
    canvasW,
    canvasH,
    halfResActive,
    temporalActive,
    temporalReprojectionSupported,
    multiDeckOn,
    cloudPreset,
    reusedPrimary,
    reusedPrimaryDepth,
    primaryColorView,
    reuseCompositePipeline,
    reuseOwner,
    proceduralCloudsSource = "",
    scalarZeroSourceFactory,
    marchPipeline,
    attemptView = null,
    packed,
  } = params;
  const data = cache.uniformData;
  const us = frameState.context?.uniformState ?? context.uniformState;

  if (
    halfResActive &&
    cache.halfView &&
    cache.halfPipeline &&
    cache.upscalePipeline &&
    cache.upscaleBindGroupLayout &&
    cache.upscaleUniformBuffer &&
    cache.upscaleSampler
  ) {
    const attachmentStageActive = cache.attachmentsEnabled && !!cache.halfView;
    let attachmentsReady = false;
    if (attachmentStageActive) {
      const attachmentTransformValid = resolveCloudInverseCurrentVpRte(
        temporalReprojectionSupported,
        us?.inverseProjection,
        us?.inverseView,
      );
      attachmentsReady =
        attachmentTransformValid &&
        (!reusedPrimary ||
          !cache.reconstructionEnabled ||
          reusedPrimaryDepth) &&
        ensureCloudAttachmentResources(
          device,
          cache,
          cache.halfWidth,
          cache.halfHeight,
          cache.halfView,
          lease,
        );
    }
    const emitReconstruction =
      attachmentsReady && cloudReconstructionVariantReady(cache);

    if (!reusedPrimary) {
      const spatialOpt = config as CloudVolumetricsConfig & {
        cloudSpatialHlod?: boolean;
        cloudSpatialImpostor?: boolean;
        sourceSettings?: object;
      };
      const spatialRequested =
        spatialOpt.cloudSpatialHlod === true ||
        spatialOpt.cloudSpatialImpostor === true;
      const uploadedQualityFlags =
        packed?.uploadedQualityFlags ?? data[CLOUD_QUALITY_FLAGS_SLOT];
      const { fixedEligible, fixedPipeline } = selectFixedLowCloudMarchPipeline(
        context,
        cache,
        config,
        packed,
        cloudPreset.tier,
        data,
        spatialRequested,
        emitReconstruction,
        spatialDraw,
        proceduralCloudsSource,
        marchPipeline,
        uploadedQualityFlags,
        CLOUD_QUALITY_FLAGS_SLOT,
        encoder,
      );
      const halfPass = encoder.beginRenderPass(
        timedCloudPass(context, {
          label: "ProceduralClouds half-res pass",
          colorAttachments: emitReconstruction
            ? [
                {
                  view: cache.halfView,
                  clearValue: { r: 0, g: 0, b: 0, a: 0 },
                  loadOp: "clear" as const,
                  storeOp: "store" as const,
                },
                {
                  view: cache.attachmentViews[CLOUD_MARCH_EMITTED_SLOT - 1]!,
                  clearValue:
                    CLOUD_OWNED_ATTACHMENTS[CLOUD_MARCH_EMITTED_SLOT - 1]
                      .clearValue,
                  loadOp: "clear" as const,
                  storeOp: "store" as const,
                },
              ]
            : [
                {
                  view: cache.halfView,
                  clearValue: { r: 0, g: 0, b: 0, a: 0 },
                  loadOp: "clear" as const,
                  storeOp: "store" as const,
                },
              ],
        }),
      );
      const ordinaryHalf = cache.halfPipeline;
      const stockHalf =
        !cache.linearHdrActive &&
        Boolean(packed?.orbitalMarch) &&
        !fixedEligible &&
        !emitReconstruction &&
        !spatialDraw &&
        !cache.usingStartupPreview &&
        !spatialRequested &&
        cache.selectedMarchDefinesHi === scalarZeroMarchHi &&
        cache.selectedMarchDefinesExt === 0 &&
        data[79] >= 0 &&
        data[79] < 1 &&
        ordinaryHalf === marchPipeline;
      const features = stockHalf ? cloudMarchActiveFeatures(cache) : undefined;
      const settled =
        Boolean(features) &&
        Boolean(packed) &&
        cloudMarchDefines(data, features!, cache.geographicWindRequested, 0) ===
          scalarZeroMarchHi &&
        cloudMarchDefinesExt(
          data,
          features!,
          cache.geographicWindRequested,
          0,
          cache.realizedPreviewSourceOff,
          cache.singleDeckSpecialization,
        ) === 0 &&
        (!packed!.weatherProvider ||
          (packed!.providerBytes !== null &&
            cache.weatherProviderBytes === packed!.providerBytes &&
            packed!.weatherMapApplied &&
            (!packed!.usesPublication ||
              !!packed!.publication?.current.validTime))) &&
        (!packed!.weatherEnabled || packed!.weatherMapApplied);
      const steady = scalarZeroSourceFactory
        ? scalarZeroDraw(
            context,
            cache,
            proceduralCloudsSource,
            frameState,
            attemptView,
            encoder,
            ordinaryHalf,
            packed?.weatherProvider,
            spatialOpt.sourceSettings ?? config,
            uploadedQualityFlags,
            scalarZeroSourceFactory,
            settled,
          )
        : undefined;
      halfPass.setPipeline(
        emitReconstruction
          ? cache.halfEmitPipeline!
          : (spatialDraw?.mainPipeline ??
              fixedPipeline ??
              steady?.pipeline ??
              cache.halfPipeline),
      );
      halfPass.setBindGroup(0, bindGroup);
      halfPass.draw(3);
      halfPass.end();
      steady?.onDraw?.();
      cache.reconstructionEmittedThisFrame = emitReconstruction;
    }

    const upscaleSourceView = encodeCloudAttachmentsAndTemporalResolve(
      context,
      device,
      encoder,
      frameState,
      cache,
      config,
      lease,
      attachmentStageActive,
      attachmentsReady,
      emitReconstruction,
      temporalActive,
      temporalReprojectionSupported,
      multiDeckOn,
      cloudPreset,
    );

    const ud = cache.upscaleUniformData;
    ud[0] = canvasW;
    ud[1] = canvasH;
    ud[2] = 1.0 / Math.max(canvasW, 1);
    ud[3] = 1.0 / Math.max(canvasH, 1);
    ud[4] = cache.halfWidth;
    ud[5] = cache.halfHeight;
    ud[6] = 1.0 / Math.max(cache.halfWidth, 1);
    ud[7] = 1.0 / Math.max(cache.halfHeight, 1);
    const upscaleDirectRevZ =
      Boolean(
        (
          depthTextureView as GPUTextureView & {
            __isDirectReverseZCloudDepth?: boolean;
          }
        ).__isDirectReverseZCloudDepth,
      ) && isDeviceReverseZ(device);
    const safeUpscaleNear = Math.max(data[105] || 0.1, 1.0e-4);
    const safeUpscaleFar = Math.max(data[106] || 1.0e8, safeUpscaleNear + 1.0);
    ud[8] = CLOUD_UPSCALE_DEPTH_SIGMA;
    ud[9] = upscaleDirectRevZ ? safeUpscaleNear : 0;
    ud[10] = upscaleDirectRevZ
      ? 1.0 / Math.log2(safeUpscaleFar - safeUpscaleNear + 1.0)
      : 0;
    ud[11] = upscaleDirectRevZ ? 1.0 + safeUpscaleNear / safeUpscaleFar : 0;
    device.queue.writeBuffer(cache.upscaleUniformBuffer, 0, ud);

    const upscaleBindGroup = getOrCreateCloudUpscaleBindGroup(
      device,
      cache,
      upscaleSourceView,
      colorTextureView,
      depthTextureView,
      lease,
    );
    const upscalePass = encoder.beginRenderPass(
      timedCloudPass(context, {
        label: "CloudUpscale composite pass",
        colorAttachments: [
          {
            view: outputView,
            loadOp: "load",
            storeOp: "store",
          },
        ],
      }),
    );
    upscalePass.setPipeline(cache.upscalePipeline);
    upscalePass.setBindGroup(0, upscaleBindGroup);
    upscalePass.draw(3);
    upscalePass.end();
  } else if (
    reusedPrimary &&
    primaryColorView &&
    reuseCompositePipeline &&
    reuseOwner
  ) {
    const pass = encoder.beginRenderPass(
      timedCloudPass(context, {
        label: "CloudPrimaryReuse composite pass",
        colorAttachments: [
          { view: outputView, loadOp: "load", storeOp: "store" },
        ],
      }),
    );
    pass.setPipeline(reuseCompositePipeline);
    pass.setBindGroup(
      0,
      reuseOwner.getBindGroup(colorTextureView, primaryColorView),
    );
    pass.draw(3);
    pass.end();
  } else {
    const pass = encoder.beginRenderPass(
      timedCloudPass(context, {
        label: "ProceduralClouds pass",
        colorAttachments: [
          {
            view: outputView,
            loadOp: "load",
            storeOp: "store",
          },
        ],
      }),
    );
    pass.setPipeline(spatialDraw?.mainPipeline ?? cache.pipeline!);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
  }
}

export interface CloudMaskEncodeResult {
  readonly receipt: CloudMaskReceipt | null;
  readonly reusedPrimary: boolean;
  readonly reusedPrimaryDepth: boolean;
  readonly primaryColorView: GPUTextureView | null;
  readonly abortedOutcome?: CloudFrameOutcome;
}

export function encodeCloudMaskCapturePass(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  attempt: unknown,
  cache: CloudCache,
  lease: CloudPreparationLease,
  prepared: PreparedCloudFrame,
  captureRequested: boolean,
  reuseReady: boolean,
  reuseEmitDepth: boolean,
  reuseMarchPipeline: GPURenderPipeline | null,
  halfResActive: boolean,
  canvasW: number,
  canvasH: number,
  spatialFamily: CloudSpatialProxyBridgeFamily | null,
  spatialEarlyDraw:
    ReturnType<CloudSpatialProxyBridgeFamily["forEncoder"]> | undefined,
  earlyMaskGroup: GPUBindGroup,
): CloudMaskEncodeResult {
  let receipt: CloudMaskReceipt | null = null;
  let reusedPrimary = false;
  let reusedPrimaryDepth = false;
  let primaryColorView: GPUTextureView | null = null;

  if (captureRequested) {
    if (cache.maskCaptureEnabled || !cache.maskCaptureEnabled) {
      const maskResource = ensureCloudMaskResources(
        device,
        cache,
        reuseReady && halfResActive ? cache.halfWidth : canvasW,
        reuseReady && halfResActive ? cache.halfHeight : canvasH,
        lease,
        reuseReady && !halfResActive,
        !reuseReady && !spatialFamily,
      );
      if ((reuseReady || spatialFamily || cache.maskPipeline) && maskResource) {
        if (currentCloudEncoder(context) !== encoder) {
          return {
            receipt: null,
            reusedPrimary: false,
            reusedPrimaryDepth: false,
            primaryColorView: null,
            abortedOutcome: finishNegativeCloudFrameAttempt(
              attempt,
              "encoder-mismatch",
            ),
          };
        }
        primaryColorView = reuseReady
          ? halfResActive
            ? cache.halfView
            : maskResource.radianceView
          : null;
        const maskPass = encoder.beginRenderPass(
          timedCloudPass(context, {
            label: reuseReady
              ? "CloudPrimaryReuse march pass"
              : "ProceduralClouds transmittance-mask pass",
            colorAttachments: [
              ...(primaryColorView
                ? [
                    {
                      view: primaryColorView,
                      clearValue: { r: 0, g: 0, b: 0, a: 0 },
                      loadOp: "clear" as const,
                      storeOp: "store" as const,
                    },
                  ]
                : []),
              {
                view: maskResource.view,
                clearValue: { r: 1, g: 1, b: 1, a: 1 },
                loadOp: "clear",
                storeOp: "store",
              },
              ...(reuseReady && reuseEmitDepth
                ? [
                    {
                      view: cache.attachmentViews[
                        CLOUD_MARCH_EMITTED_SLOT - 1
                      ]!,
                      clearValue:
                        CLOUD_OWNED_ATTACHMENTS[CLOUD_MARCH_EMITTED_SLOT - 1]
                          .clearValue,
                      loadOp: "clear" as const,
                      storeOp: "store" as const,
                    },
                  ]
                : []),
            ],
          }),
        );
        maskPass.setPipeline(
          reuseReady
            ? reuseMarchPipeline!
            : (spatialFamily?.maskPipeline ?? cache.maskPipeline!),
        );
        maskPass.setBindGroup(
          0,
          spatialFamily ? spatialEarlyDraw!.bindGroup : earlyMaskGroup,
        );
        maskPass.draw(3);
        maskPass.end();
        reusedPrimary = reuseReady;
        reusedPrimaryDepth = reusedPrimary && reuseEmitDepth;
        cache.reconstructionEmittedThisFrame ||= reusedPrimaryDepth;
        cache.primaryReuseApplied = reusedPrimary;
        receipt = Object.freeze({
          brand: cloudMaskReceiptBrand,
          prepared,
          resource: maskResource,
          producerEncoder: encoder,
        });
        lease.receipt = receipt;
        lease.godRayFutureOpen = true;
        cache.currentMaskReceipt = receipt;
        cache.maskRenderedThisFrame = true;
        cache.maskFrameNumber = frameState.frameNumber;
        cache.maskReceiptGeneration = maskResource.generation;
      }
    }
  }

  return {
    receipt,
    reusedPrimary,
    reusedPrimaryDepth,
    primaryColorView,
  };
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

export interface PrimaryCloudReuseRuntime {
  readonly reuseEmitDepth: boolean;
  readonly reuseMarchPipeline: GPURenderPipeline | null;
  readonly reuseOwner: CloudPrimaryReuseResources | null;
  readonly reuseCompositePipeline: GPURenderPipeline | null;
  readonly reuseReady: boolean;
  reusedPrimary: boolean;
  reusedPrimaryDepth: boolean;
  primaryColorView: GPUTextureView | null;
}

export function resolveCloudPrimaryReuseEligibility(
  device: GPUDevice,
  frameState: CesiumFrameState,
  context: CesiumGraphicsContext,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  lease: CloudPreparationLease,
  captureRequested: boolean,
  halfResActive: boolean,
  temporalReprojectionSupported: boolean,
): { readonly reuseRequested: boolean; readonly reuseEmitDepth: boolean } {
  const us = frameState.context?.uniformState ?? context.uniformState;
  const primaryReuseRequested =
    captureRequested &&
    config.cloudReusePrimaryIntegral === true &&
    cache.executeSerial > 0 &&
    !cache.usingStartupPreview;
  let reuseEmitDepth = false;
  if (
    primaryReuseRequested &&
    halfResActive &&
    cache.reconstructionEnabled &&
    cache.attachmentsEnabled &&
    cache.halfView
  ) {
    const targetsReady =
      resolveCloudInverseCurrentVpRte(
        temporalReprojectionSupported,
        us?.inverseProjection,
        us?.inverseView,
      ) &&
      ensureCloudAttachmentResources(
        device,
        cache,
        cache.halfWidth,
        cache.halfHeight,
        cache.halfView,
        lease,
      );
    reuseEmitDepth = targetsReady && cloudReconstructionVariantReady(cache);
  }
  const reuseRequested =
    primaryReuseRequested && (!cache.reconstructionEnabled || reuseEmitDepth);
  return { reuseRequested, reuseEmitDepth };
}

export function finalizeCloudPrimaryReuse(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: CloudCache,
  halfResActive: boolean,
  reuseRequested: boolean,
  reuseEmitDepth: boolean,
  reuseMarchPipeline: GPURenderPipeline | null,
  outputFormat?: GPUTextureFormat,
): PrimaryCloudReuseRuntime {
  const reuseOwner =
    reuseRequested && !halfResActive
      ? (cache.primaryReuse ??= new CloudPrimaryReuseResources(device))
      : null;
  const reuseCompositePipeline =
    reuseOwner?.getPipeline(
      context,
      outputFormat ?? (context._canvasFormat || "bgra8unorm"),
    ) ?? null;
  const reuseReady =
    !!reuseMarchPipeline && (halfResActive || !!reuseCompositePipeline);
  return {
    reuseEmitDepth,
    reuseMarchPipeline,
    reuseOwner,
    reuseCompositePipeline,
    reuseReady,
    reusedPrimary: false,
    reusedPrimaryDepth: false,
    primaryColorView: null,
  };
}

export function runCloudLateCompositeAndShadow(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  lease: CloudPreparationLease,
  colorTextureView: GPUTextureView,
  depthTextureView: GPUTextureView,
  outputView: GPUTextureView,
  spatialDraw:
    ReturnType<CloudSpatialProxyBridgeFamily["forEncoder"]> | undefined,
  packed: PackedCloudUniformState,
  noise: CloudNoiseBindings,
  materialFlowBuffer: GPUBuffer,
  nonColorBindings: CloudNonColorBindings,
  reuseRuntime: PrimaryCloudReuseRuntime,
  proceduralCloudsSource?: string,
  scalarZeroSourceFactory?: () => string | undefined,
  marchPipeline?: GPURenderPipeline,
  attemptView?: object | null,
  planIdentity?: object,
): boolean {
  const stages = cache.cpuStages;
  const bindGroup =
    spatialDraw?.bindGroup ??
    getOrCreateCloudMainBindGroup(
      device,
      cache,
      colorTextureView,
      depthTextureView,
      nonColorBindings.weatherView,
      nonColorBindings.shapeView,
      nonColorBindings.detailView,
      nonColorBindings.noiseSampler,
      {
        skyView: nonColorBindings.skyView,
        multipleScatter: nonColorBindings.multipleScatter,
        transmittance: nonColorBindings.transmittance,
      },
      lease,
      nonColorBindings,
      visibleCloudShapeView(
        device,
        cache,
        nonColorBindings.shapeView,
        config.cloudSampledShape === true,
        typeof context.scheduleCloudResourceDestroy === "function",
        frameState.afterRender,
      ),
    );
  encodeCloudShadowPasses(
    context,
    device,
    encoder,
    frameState,
    cache,
    config,
    lease,
    packed.weatherView,
    noise,
    materialFlowBuffer,
    nonColorBindings,
  );
  let compositeStageOpen = false;
  try {
    stages.beginStage(CloudCpuStage.COMPOSITE);
    compositeStageOpen = true;
    encodeCloudVisibleCompositePass({
      context,
      device,
      encoder,
      frameState,
      cache,
      config,
      lease,
      colorTextureView,
      depthTextureView,
      outputView,
      bindGroup,
      spatialDraw,
      canvasW: packed.canvasW,
      canvasH: packed.canvasH,
      halfResActive: packed.halfResActive,
      temporalActive: packed.temporalActive,
      temporalReprojectionSupported: packed.temporalReprojectionSupported,
      multiDeckOn: packed.multiDeckOn,
      cloudPreset: packed.cloudPreset,
      reusedPrimary: reuseRuntime.reusedPrimary,
      reusedPrimaryDepth: reuseRuntime.reusedPrimaryDepth,
      primaryColorView: reuseRuntime.primaryColorView,
      reuseCompositePipeline: reuseRuntime.reuseCompositePipeline,
      reuseOwner: reuseRuntime.reuseOwner,
      proceduralCloudsSource,
      scalarZeroSourceFactory,
      marchPipeline,
      attemptView,
      packed,
    });
    stages.endStage(CloudCpuStage.COMPOSITE);
    compositeStageOpen = false;
    //>>includeStart('debug', pragmas.debug);
    if (
      cache.firstDrawElapsedMs === undefined &&
      cache.startupStartedAt !== undefined
    ) {
      cache.firstDrawElapsedMs = performance.now() - cache.startupStartedAt;
      cache.firstDrawUsedPreview = cache.usingStartupPreview;
    }
    //>>includeEnd('debug');
    if (cache.usingStartupPreview && planIdentity) {
      recordCloudPreviewDraw(planIdentity, encoder);
    }
    cache.startupPreviewDrawn ||= cache.usingStartupPreview;
    cache.executeSerial++;
    return true;
  } finally {
    if (compositeStageOpen) {
      stages.endStage(CloudCpuStage.COMPOSITE);
    }
  }
}

export function encodeCloudMaskAndPublishOutcome(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  attempt: unknown,
  cache: CloudCache,
  lease: CloudPreparationLease,
  planIdentity: object,
  captureRequested: boolean,
  reuseRuntime: PrimaryCloudReuseRuntime,
  halfResActive: boolean,
  canvasW: number,
  canvasH: number,
  uniformEpoch: CloudMainUniformEpoch,
  nonColorBindings: CloudNonColorBindings,
  spatialFamily: CloudSpatialProxyBridgeFamily | null,
  spatialEarlyDraw:
    ReturnType<CloudSpatialProxyBridgeFamily["forEncoder"]> | undefined,
  earlyMaskGroup: GPUBindGroup,
  executeLate: PreparedCloudFrame["executeLate"],
): CloudFrameOutcome {
  const prepared: PreparedCloudFrame = Object.freeze({
    brand: preparedCloudFrameBrand,
    plan: planIdentity,
    attempt: lease.attempt,
    lease,
    device,
    resourceGeneration: lease.resourceGeneration,
    width: canvasW,
    height: canvasH,
    uniformEpoch,
    nonColorBindings,
    earlyMaskGroup,
    executeLate,
  });
  const maskResult = encodeCloudMaskCapturePass(
    context,
    device,
    encoder,
    frameState,
    attempt,
    cache,
    lease,
    prepared,
    captureRequested,
    reuseRuntime.reuseReady,
    reuseRuntime.reuseEmitDepth,
    reuseRuntime.reuseMarchPipeline,
    halfResActive,
    canvasW,
    canvasH,
    spatialFamily,
    spatialEarlyDraw,
    earlyMaskGroup,
  );
  if (maskResult.abortedOutcome) {
    return maskResult.abortedOutcome;
  }
  reuseRuntime.reusedPrimary = maskResult.reusedPrimary;
  reuseRuntime.reusedPrimaryDepth = maskResult.reusedPrimaryDepth;
  reuseRuntime.primaryColorView = maskResult.primaryColorView;

  cache.cpuStages.pauseStage(
    CloudCpuStage.TOTAL,
    lease.attempt.totalGeneration,
  );
  lease.attempt.totalPaused = true;
  const outcome: PreparedCloudFrameOutcome = Object.freeze({
    kind: "prepared",
    plan: planIdentity,
    prepared,
    receipt: maskResult.receipt,
    maskView: maskResult.receipt?.resource.view ?? null,
  });
  publishedCloudFrameOutcomes.add(outcome);
  lease.attempt.outcomePublished = true;
  return outcome;
}
