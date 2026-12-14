/// <reference types="@webgpu/types" />
import {
  OrthographicFrustum,
  OrthographicOffCenterFrustum,
} from "@cesium/core";
import CloudTypeProfile from "../../Scene/CloudTypeProfile.js";
import SceneMode from "../../Scene/SceneMode.js";
import CloudReconstructionAttachmentsWGSL from "../../Shaders/WebGPU/Environment/CloudReconstructionAttachments.js";
import CloudTemporalResolveWGSL from "../../Shaders/WebGPU/Environment/CloudTemporalResolve.js";
import CloudUpscaleWGSL from "../../Shaders/WebGPU/Environment/CloudUpscale.js";
import {
  makeBindGroupLayout,
  sampler,
  Stage,
  texture,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ensureCloudCache } from "./WebGPUCloudBindGroupFactory.js";
import {
  CLOUD_HALF_FORMAT,
  CLOUD_MARCH_EMIT_DEFINES_HI,
  CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI,
  CLOUD_TEMPORAL_FORMAT,
  TEMPORAL_UNIFORM_BYTES,
  UPSCALE_UNIFORM_BYTES,
  cloudCameraPairIsFinite,
  cloudMaskReceiptBrand,
  matrix4IsFinite,
  openCloudFrameAttempts,
  resolveCloudInverseCurrentVpRte,
  scratchInverseCurrentViewProjectionRelativeToEye,
  timedCloudPass,
  type CloudCache,
  type CloudPreparationLease,
  type MutableCloudAttachmentUniformInputs,
} from "./WebGPUCloudCacheTypes.js";
import {
  releaseCloudAttachmentResources,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import {
  computeCloudWindAdvectionDelta,
  resolveCheckerboardBayerSlot,
} from "./WebGPUCloudCheckerboard.js";
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";
import {
  CLOUD_ATTACHMENT_DEFAULT_DEPTH_NORMALIZATION_METERS,
  CLOUD_ATTACHMENT_UNIFORM_BYTES,
  CLOUD_EMITTED_ATTACHMENTS,
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
  cloudAttachmentsNeedAllocation,
  cloudBindGroupsNeedRebuild,
  commitCloudAttachmentGeneration,
  packCloudAttachmentUniforms,
} from "./WebGPUCloudReconstructionAttachments.js";
import {
  CLOUD_TEMPORAL_RESET_RESOURCE,
  classifyCloudTemporalHistoryReset,
  cloudTemporalResetStartsGeneration,
  commitCloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";
import type { CloudTierPreset } from "./WebGPUCloudTierPresets.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";

export function setCloudTransmittanceCapture(
  context: CesiumGraphicsContext,
  enabled: boolean,
): void {
  const cache = context._cloudCache;
  if (!cache) {
    if (enabled) {
      ensureCloudCache(context).maskCaptureEnabled = true;
    }
    return;
  }
  cache.maskCaptureEnabled = enabled;
}

export function getCloudTransmittanceView(
  context: CesiumGraphicsContext,
): GPUTextureView | null {
  const cache = context._cloudCache;
  const receipt = cache?.currentMaskReceipt;
  if (
    !cache ||
    !cache.maskRenderedThisFrame ||
    !receipt ||
    receipt.brand !== cloudMaskReceiptBrand ||
    receipt.resource !== cache.maskResourceEpoch ||
    receipt.resource.generation !== cache.maskReceiptGeneration ||
    receipt.resource.view !== cache.maskView
  ) {
    return null;
  }
  return receipt.resource.view;
}

export function setCloudReconstructionAttachments(
  context: CesiumGraphicsContext,
  enabled: boolean,
): void {
  const cache = context._cloudCache;
  if (!cache) {
    if (enabled) {
      ensureCloudCache(context).attachmentsEnabled = true;
    }
    return;
  }
  cache.attachmentsEnabled = enabled;
  if (!enabled) {
    cache.reconstructionEnabled = false;
    if (
      cache.openPreparationLease === null &&
      !openCloudFrameAttempts.has(context)
    ) {
      releaseCloudAttachmentResources(context, cache);
    }
  }
}

export function setCloudReconstruction(
  context: CesiumGraphicsContext,
  enabled: boolean,
): void {
  const cache = context._cloudCache;
  if (!cache) {
    if (enabled) {
      const created = ensureCloudCache(context);
      created.attachmentsEnabled = true;
      created.reconstructionEnabled = true;
    }
    return;
  }
  cache.reconstructionEnabled = enabled;
  if (enabled) {
    cache.attachmentsEnabled = true;
  }
}

export function getCloudReconstructionAttachmentView(
  context: CesiumGraphicsContext,
  slot: number,
): GPUTextureView | null {
  const cache = context._cloudCache;
  if (!cache || !cache.attachmentRenderedThisFrame) {
    return null;
  }
  const index = slot - 1;
  if (index < 0 || index >= cache.attachmentViews.length) {
    return null;
  }
  return cache.attachmentViews[index];
}

export function getCloudReconstructionAttachmentGeneration(
  context: CesiumGraphicsContext,
): number {
  return context._cloudCache?.attachmentGeneration.generation ?? 0;
}

export function markCloudTemporalInactive(cache: CloudCache): void {
  if (
    !cache.temporalHistoryState.temporalActive &&
    !cache.temporalHistorySample.temporalActive
  ) {
    return;
  }
  cache.temporalHistorySample.temporalActive = false;
  commitCloudTemporalHistoryState(
    cache.temporalHistoryState,
    cache.temporalHistorySample,
    false,
  );
  cache.temporalHistoryLatchedResetReasons = 0;
}

export function ensureTemporalResources(
  device: GPUDevice,
  cache: CloudCache,
  halfW: number,
  halfH: number,
  lease: CloudPreparationLease,
): boolean {
  verifyCloudMutationLease(cache, lease);
  if (
    !cache.temporalHistory[0] ||
    !cache.temporalHistory[1] ||
    cache.temporalWidth !== halfW ||
    cache.temporalHeight !== halfH
  ) {
    cache.temporalHistory[0]?.destroy();
    cache.temporalHistory[1]?.destroy();
    for (let i = 0; i < 2; i++) {
      const tex = device.createTexture({
        label: `ProceduralClouds Temporal History ${i}`,
        size: { width: halfW, height: halfH, depthOrArrayLayers: 1 },
        format: CLOUD_TEMPORAL_FORMAT,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      cache.temporalHistory[i] = tex;
      cache.temporalHistoryView[i] = tex.createView();
    }
    cache.temporalWidth = halfW;
    cache.temporalHeight = halfH;
    cache.temporalRead = 0;
    cache.temporalBindGroups = [null, null];
    cache.temporalBindGroupSourceView = null;
    cache.temporalConsumeBindGroups = [null, null];
    cache.temporalConsumeBindGroupSourceView = null;
    cache.temporalConsumeAttachmentGeneration = 0;
    cache.temporalFirstFrame = true;
    cache.temporalHistoryPendingResetReasons |= CLOUD_TEMPORAL_RESET_RESOURCE;
  }

  if (!cache.temporalPipeline) {
    cache.temporalBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudTemporalResolve BGL",
      [
        texture(0, Stage.FRAGMENT),
        texture(1, Stage.FRAGMENT),
        sampler(2, Stage.FRAGMENT),
        uniformBuffer(3, Stage.FRAGMENT),
      ],
    );
    const resolveModule = device.createShaderModule({
      label: "CloudTemporalResolve shader",
      code: preprocess(CloudTemporalResolveWGSL, 0, 0),
    });
    cache.temporalPipeline = device.createRenderPipeline({
      label: "CloudTemporalResolve pipeline",
      layout: device.createPipelineLayout({
        label: "CloudTemporalResolve pipeline layout",
        bindGroupLayouts: [cache.temporalBindGroupLayout],
      }),
      vertex: { module: resolveModule, entryPoint: "vertexMain" },
      fragment: {
        module: resolveModule,
        entryPoint: "fragmentMain",
        targets: [{ format: CLOUD_TEMPORAL_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });
    cache.temporalUniformBuffer = device.createBuffer({
      label: "CloudTemporalResolve UB",
      size: Math.max(TEMPORAL_UNIFORM_BYTES, 256),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    cache.temporalSampler = device.createSampler({
      label: "CloudTemporalResolve Sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }

  if (
    cache.halfView &&
    cache.temporalBindGroupLayout &&
    cache.temporalUniformBuffer &&
    cache.temporalSampler &&
    cache.temporalHistoryView[0] &&
    cache.temporalHistoryView[1] &&
    cloudBindGroupsNeedRebuild(
      cache.temporalBindGroups,
      cache.temporalBindGroupSourceView,
      cache.halfView,
    )
  ) {
    for (let readIndex = 0; readIndex < 2; readIndex++) {
      cache.temporalBindGroups[readIndex] = device.createBindGroup({
        label: `CloudTemporalResolve bind group (read ${readIndex})`,
        layout: cache.temporalBindGroupLayout,
        entries: [
          { binding: 0, resource: cache.halfView },
          {
            binding: 1,
            resource: cache.temporalHistoryView[readIndex]!,
          },
          { binding: 2, resource: cache.temporalSampler },
          { binding: 3, resource: { buffer: cache.temporalUniformBuffer } },
        ],
      });
    }
    cache.temporalBindGroupSourceView = cache.halfView;
  }

  if (cache.reconstructionEnabled && !cache.temporalConsumePipeline) {
    cache.temporalConsumeBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudTemporalResolve consume BGL",
      [
        texture(0, Stage.FRAGMENT),
        texture(1, Stage.FRAGMENT),
        sampler(2, Stage.FRAGMENT),
        uniformBuffer(3, Stage.FRAGMENT),
        texture(4, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
        texture(5, Stage.FRAGMENT),
        texture(6, Stage.FRAGMENT),
      ],
    );
    const consumeModule = device.createShaderModule({
      label: `CloudTemporalResolve shader (consume, definesHi=0x${CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI.toString(16)})`,
      code: preprocess(
        CloudTemporalResolveWGSL,
        0,
        CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI,
      ),
    });
    cache.temporalConsumePipeline = device.createRenderPipeline({
      label: "CloudTemporalResolve pipeline (consume)",
      layout: device.createPipelineLayout({
        label: "CloudTemporalResolve consume pipeline layout",
        bindGroupLayouts: [cache.temporalConsumeBindGroupLayout],
      }),
      vertex: { module: consumeModule, entryPoint: "vertexMain" },
      fragment: {
        module: consumeModule,
        entryPoint: "fragmentMain",
        targets: [{ format: CLOUD_TEMPORAL_FORMAT }],
      },
      primitive: { topology: "triangle-list" },
    });
  }

  return (
    !!cache.temporalHistoryView[0] &&
    !!cache.temporalHistoryView[1] &&
    !!cache.temporalPipeline &&
    !!cache.temporalBindGroups[0] &&
    !!cache.temporalBindGroups[1]
  );
}

export function ensureCloudTemporalConsumeBindGroups(
  device: GPUDevice,
  cache: CloudCache,
  lease: CloudPreparationLease,
): boolean {
  verifyCloudMutationLease(cache, lease);
  const generation = cache.attachmentGeneration.generation;
  if (
    !cache.reconstructionEnabled ||
    !cache.temporalConsumePipeline ||
    !cache.temporalConsumeBindGroupLayout ||
    !cache.halfView ||
    !cache.temporalUniformBuffer ||
    !cache.temporalSampler ||
    !cache.temporalHistoryView[0] ||
    !cache.temporalHistoryView[1] ||
    generation <= 0 ||
    !cache.attachmentViews[0] ||
    !cache.attachmentViews[1] ||
    !cache.attachmentViews[2]
  ) {
    return false;
  }
  if (
    cloudBindGroupsNeedRebuild(
      cache.temporalConsumeBindGroups,
      cache.temporalConsumeBindGroupSourceView,
      cache.halfView,
    ) ||
    cache.temporalConsumeAttachmentGeneration !== generation
  ) {
    for (let readIndex = 0; readIndex < 2; readIndex++) {
      cache.temporalConsumeBindGroups[readIndex] = device.createBindGroup({
        label: `CloudTemporalResolve bind group (consume, read ${readIndex})`,
        layout: cache.temporalConsumeBindGroupLayout,
        entries: [
          { binding: 0, resource: cache.halfView },
          { binding: 1, resource: cache.temporalHistoryView[readIndex]! },
          { binding: 2, resource: cache.temporalSampler },
          { binding: 3, resource: { buffer: cache.temporalUniformBuffer } },
          { binding: 4, resource: cache.attachmentViews[0]! },
          { binding: 5, resource: cache.attachmentViews[1]! },
          { binding: 6, resource: cache.attachmentViews[2]! },
        ],
      });
    }
    cache.temporalConsumeAttachmentGeneration = generation;
    cache.temporalConsumeBindGroupSourceView = cache.halfView;
  }
  return (
    !!cache.temporalConsumeBindGroups[0] && !!cache.temporalConsumeBindGroups[1]
  );
}

export function ensureCloudAttachmentResources(
  device: GPUDevice,
  cache: CloudCache,
  width: number,
  height: number,
  sourceView: GPUTextureView,
  lease: CloudPreparationLease,
): boolean {
  verifyCloudMutationLease(cache, lease);
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));

  if (
    cloudAttachmentsNeedAllocation(cache.attachmentGeneration, w, h, device)
  ) {
    for (let i = 0; i < CLOUD_OWNED_ATTACHMENTS.length; i++) {
      const spec = CLOUD_OWNED_ATTACHMENTS[i];
      cache.attachmentTextures[i]?.destroy();
      const attachmentTexture = device.createTexture({
        label: `ProceduralClouds Reconstruction ${spec.key}`,
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: spec.format,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
      cache.attachmentTextures[i] = attachmentTexture;
      cache.attachmentViews[i] = attachmentTexture.createView();
    }
    commitCloudAttachmentGeneration(cache.attachmentGeneration, w, h, device);
    cache.attachmentBindGroup = null;
  }

  if (!cache.attachmentPipeline) {
    cache.attachmentBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudReconstructionAttachments BGL",
      [texture(0, Stage.FRAGMENT), uniformBuffer(1, Stage.FRAGMENT)],
    );
    const attachmentModule = device.createShaderModule({
      label: "CloudReconstructionAttachments shader",
      code: preprocess(CloudReconstructionAttachmentsWGSL, 0, 0),
    });
    cache.attachmentPipeline = device.createRenderPipeline({
      label: "CloudReconstructionAttachments pipeline",
      layout: device.createPipelineLayout({
        label: "CloudReconstructionAttachments pipeline layout",
        bindGroupLayouts: [cache.attachmentBindGroupLayout],
      }),
      vertex: { module: attachmentModule, entryPoint: "vertexMain" },
      fragment: {
        module: attachmentModule,
        entryPoint: "fragmentMain",
        targets: CLOUD_OWNED_ATTACHMENTS.map((spec) => ({
          format: spec.format,
        })),
      },
      primitive: { topology: "triangle-list" },
    });
    cache.attachmentUniformBuffer = device.createBuffer({
      label: "CloudReconstructionAttachments UB",
      size: Math.max(CLOUD_ATTACHMENT_UNIFORM_BYTES, 256),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  if (
    cache.attachmentBindGroupLayout &&
    cache.attachmentUniformBuffer &&
    (!cache.attachmentBindGroup ||
      cache.attachmentBindGroupSourceView !== sourceView)
  ) {
    cache.attachmentBindGroup = device.createBindGroup({
      label: "CloudReconstructionAttachments bind group",
      layout: cache.attachmentBindGroupLayout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: cache.attachmentUniformBuffer } },
      ],
    });
    cache.attachmentBindGroupSourceView = sourceView;
  }

  if (cache.reconstructionEnabled && !cache.attachmentEmitPipeline) {
    cache.attachmentEmitBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudReconstructionAttachments emit BGL",
      [
        texture(0, Stage.FRAGMENT),
        uniformBuffer(1, Stage.FRAGMENT),
        texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      ],
    );
    const emitModule = device.createShaderModule({
      label: `CloudReconstructionAttachments shader (emit, definesHi=0x${CLOUD_MARCH_EMIT_DEFINES_HI.toString(16)})`,
      code: preprocess(
        CloudReconstructionAttachmentsWGSL,
        0,
        CLOUD_MARCH_EMIT_DEFINES_HI,
      ),
    });
    cache.attachmentEmitPipeline = device.createRenderPipeline({
      label: "CloudReconstructionAttachments pipeline (emit)",
      layout: device.createPipelineLayout({
        label: "CloudReconstructionAttachments emit pipeline layout",
        bindGroupLayouts: [cache.attachmentEmitBindGroupLayout],
      }),
      vertex: { module: emitModule, entryPoint: "vertexMain" },
      fragment: {
        module: emitModule,
        entryPoint: "fragmentMain",
        targets: CLOUD_EMITTED_ATTACHMENTS.map((spec) => ({
          format: spec.format,
        })),
      },
      primitive: { topology: "triangle-list" },
    });
  }

  const emittedDepthView = cache.attachmentViews[CLOUD_MARCH_EMITTED_SLOT - 1];
  if (
    cache.reconstructionEnabled &&
    cache.attachmentEmitBindGroupLayout &&
    cache.attachmentUniformBuffer &&
    emittedDepthView &&
    (!cache.attachmentEmitBindGroup ||
      cache.attachmentEmitBindGroupSourceView !== sourceView ||
      cache.attachmentEmitBindGroupDepthView !== emittedDepthView)
  ) {
    cache.attachmentEmitBindGroup = device.createBindGroup({
      label: "CloudReconstructionAttachments bind group (emit)",
      layout: cache.attachmentEmitBindGroupLayout,
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: { buffer: cache.attachmentUniformBuffer } },
        { binding: 2, resource: emittedDepthView },
      ],
    });
    cache.attachmentEmitBindGroupSourceView = sourceView;
    cache.attachmentEmitBindGroupDepthView = emittedDepthView;
  }

  if (!cache.attachmentPipeline || !cache.attachmentBindGroup) {
    return false;
  }
  for (let i = 0; i < cache.attachmentViews.length; i++) {
    if (!cache.attachmentViews[i]) {
      return false;
    }
  }
  return true;
}

export function cloudReconstructionVariantReady(cache: CloudCache): boolean {
  return (
    cache.reconstructionEnabled &&
    !!cache.halfEmitPipeline &&
    !!cache.attachmentEmitPipeline &&
    !!cache.attachmentEmitBindGroup &&
    !!cache.attachmentViews[CLOUD_MARCH_EMITTED_SLOT - 1]
  );
}

export function ensureHalfResResources(
  device: GPUDevice,
  cache: CloudCache,
  fullWidth: number,
  fullHeight: number,
  scale: number,
  canvasFormat: GPUTextureFormat,
  lease: CloudPreparationLease,
): boolean {
  verifyCloudMutationLease(cache, lease);
  const halfW = Math.max(1, Math.floor(fullWidth * scale));
  const halfH = Math.max(1, Math.floor(fullHeight * scale));

  if (
    !cache.halfTexture ||
    cache.halfWidth !== halfW ||
    cache.halfHeight !== halfH
  ) {
    cache.halfTexture?.destroy();
    cache.halfTexture = device.createTexture({
      label: "ProceduralClouds Half-Res Target",
      size: { width: halfW, height: halfH, depthOrArrayLayers: 1 },
      format: CLOUD_HALF_FORMAT,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    cache.halfView = cache.halfTexture.createView();
    cache.halfWidth = halfW;
    cache.halfHeight = halfH;
  }

  if (!cache.upscaleBindGroupLayout) {
    cache.upscaleBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudUpscale BGL",
      [
        texture(0, Stage.FRAGMENT),
        texture(1, Stage.FRAGMENT),
        texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
        sampler(3, Stage.FRAGMENT),
        uniformBuffer(4, Stage.FRAGMENT),
      ],
    );
    cache.upscaleUniformBuffer = device.createBuffer({
      label: "CloudUpscale UB",
      size: Math.max(UPSCALE_UNIFORM_BYTES, 256),
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    cache.upscaleSampler = device.createSampler({
      label: "CloudUpscale Sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }

  if (
    (!cache.upscalePipeline || cache.upscalePipelineFormat !== canvasFormat) &&
    cache.upscaleBindGroupLayout
  ) {
    const upscaleModule = device.createShaderModule({
      label: "CloudUpscale shader",
      code: CloudUpscaleWGSL,
    });
    cache.upscalePipeline = device.createRenderPipeline({
      label: "CloudUpscale pipeline",
      layout: device.createPipelineLayout({
        label: "CloudUpscale pipeline layout",
        bindGroupLayouts: [cache.upscaleBindGroupLayout],
      }),
      vertex: { module: upscaleModule, entryPoint: "vertexMain" },
      fragment: {
        module: upscaleModule,
        entryPoint: "fragmentMain",
        targets: [{ format: canvasFormat }],
      },
      primitive: { topology: "triangle-list" },
    });
    cache.upscalePipelineFormat = canvasFormat;
  }

  return !!cache.halfView && !!cache.upscalePipeline;
}

export { warmCloudTemporalPipelinesAsync } from "./WebGPUCloudBindGroupFactory.js";

export function encodeCloudAttachmentsAndTemporalResolve(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  lease: CloudPreparationLease,
  attachmentStageActive: boolean,
  attachmentsReady: boolean,
  emitReconstruction: boolean,
  temporalActive: boolean,
  temporalReprojectionSupported: boolean,
  multiDeckOn: boolean,
  cloudPreset: CloudTierPreset,
  useCheckerboard = false,
): GPUTextureView {
  const counters = cache.observability;
  const stages = cache.cpuStages;
  const data = cache.uniformData;
  const us = frameState.context?.uniformState ?? context.uniformState;
  const camPos = frameState.camera?.positionWC;
  const deckBounds = CloudTypeProfile.CloudDeck.bounds as number[][];
  const temporalFrustum = frameState.camera?.frustum;
  const temporalProjectionOrthographic =
    temporalFrustum instanceof OrthographicFrustum ||
    temporalFrustum instanceof OrthographicOffCenterFrustum;

  const curCameraPos = us?.cameraPosition ?? camPos;
  const windAdv = computeCloudWindAdvectionDelta(
    cache,
    config,
    cloudPreset,
    curCameraPos,
    temporalActive || attachmentStageActive,
    data[35],
  );

  if (attachmentStageActive) {
    if (attachmentsReady && cache.attachmentUniformBuffer) {
      const attachmentCurrentCamera = curCameraPos;
      const attachmentPreviousCamera = us?.previousCameraPosition;
      const attachmentReprojectionValid =
        matrix4IsFinite(us?.previousViewProjectionRelativeToEye) &&
        cloudCameraPairIsFinite(
          attachmentCurrentCamera,
          attachmentPreviousCamera,
        );
      const inputs =
        cache.attachmentUniformInputs as MutableCloudAttachmentUniformInputs;
      inputs.previousViewProjectionRelativeToEye = attachmentReprojectionValid
        ? (us?.previousViewProjectionRelativeToEye ?? null)
        : null;
      inputs.inverseCurrentViewProjectionRelativeToEye =
        scratchInverseCurrentViewProjectionRelativeToEye;
      inputs.encodedCameraHighX = data[120];
      inputs.encodedCameraHighY = data[121];
      inputs.encodedCameraHighZ = data[122];
      inputs.encodedCameraLowX = data[124];
      inputs.encodedCameraLowY = data[125];
      inputs.encodedCameraLowZ = data[126];
      inputs.cameraGeodeticHeight =
        frameState.camera?.positionCartographic?.height ?? 0.0;
      inputs.cameraDeltaX = attachmentReprojectionValid
        ? attachmentCurrentCamera!.x - attachmentPreviousCamera!.x - windAdv.wdx
        : 0.0;
      inputs.cameraDeltaY = attachmentReprojectionValid
        ? attachmentCurrentCamera!.y - attachmentPreviousCamera!.y - windAdv.wdy
        : 0.0;
      inputs.cameraDeltaZ = attachmentReprojectionValid
        ? attachmentCurrentCamera!.z - attachmentPreviousCamera!.z - windAdv.wdz
        : 0.0;
      inputs.depthNormalizationMeters =
        data[145] > 0.0
          ? data[145]
          : CLOUD_ATTACHMENT_DEFAULT_DEPTH_NORMALIZATION_METERS;
      inputs.width = cache.halfWidth;
      inputs.height = cache.halfHeight;
      inputs.reprojectionValid = attachmentReprojectionValid;
      inputs.deckBottom = config.cloudLayerBottom ?? 1500.0;
      inputs.deckTop = config.cloudLayerTop ?? 4000.0;
      inputs.deckLowBottom = deckBounds[0][0];
      inputs.deckLowTop = deckBounds[0][1];
      inputs.deckMidBottom = deckBounds[1][0];
      inputs.deckMidTop = deckBounds[1][1];
      inputs.deckHighBottom = deckBounds[2][0];
      inputs.deckHighTop = deckBounds[2][1];
      inputs.multiDeck = multiDeckOn;
      inputs.generation = cache.attachmentGeneration.generation;
      packCloudAttachmentUniforms(cache.attachmentUniformData, inputs);
      device.queue.writeBuffer(
        cache.attachmentUniformBuffer,
        0,
        cache.attachmentUniformData,
      );

      const producedAttachments = emitReconstruction
        ? CLOUD_EMITTED_ATTACHMENTS
        : CLOUD_OWNED_ATTACHMENTS;
      const producedViewOffset = emitReconstruction ? 1 : 0;
      const attachmentPass = encoder.beginRenderPass(
        timedCloudPass(context, {
          label: "CloudReconstructionAttachments pass",
          colorAttachments: producedAttachments.map((spec, index) => ({
            view: cache.attachmentViews[index + producedViewOffset]!,
            clearValue: spec.clearValue,
            loadOp: "clear" as const,
            storeOp: "store" as const,
          })),
        }),
      );
      attachmentPass.setPipeline(
        emitReconstruction
          ? cache.attachmentEmitPipeline!
          : cache.attachmentPipeline!,
      );
      attachmentPass.setBindGroup(
        0,
        emitReconstruction
          ? cache.attachmentEmitBindGroup!
          : cache.attachmentBindGroup!,
      );
      attachmentPass.draw(3);
      attachmentPass.end();
      cache.attachmentRenderedThisFrame = true;

      counters.attachmentWidth = cache.halfWidth;
      counters.attachmentHeight = cache.halfHeight;
      counters.attachmentPixels = cache.halfWidth * cache.halfHeight;
      counters.attachmentCount = cache.attachmentViews.length;
      counters.attachmentGeneration = cache.attachmentGeneration.generation;
      counters.reconstructionEmitted = emitReconstruction ? 1 : 0;
      counters.reconstructionProducerTargets = producedAttachments.length;
    }
  }

  let upscaleSourceView: GPUTextureView = cache.halfView!;
  if (
    temporalActive &&
    cache.temporalPipeline &&
    cache.temporalBindGroupLayout &&
    cache.temporalUniformBuffer &&
    cache.temporalSampler &&
    cache.temporalHistoryView[0] &&
    cache.temporalHistoryView[1] &&
    cache.temporalBindGroups[0] &&
    cache.temporalBindGroups[1]
  ) {
    let temporalStageOpen = false;
    try {
      stages.beginStage(CloudCpuStage.TEMPORAL);
      temporalStageOpen = true;
      const readIdx = cache.temporalRead & 1;
      const writeIdx = readIdx ^ 1;
      const writeView = cache.temporalHistoryView[writeIdx]!;

      const previousVpRte = us?.previousViewProjectionRelativeToEye;
      const inverseProjection = us?.inverseProjection;
      const inverseView = us?.inverseView;
      const currentCamera = us?.cameraPosition ?? camPos;
      const previousCamera = us?.previousCameraPosition;
      const inverseCurrentVpRteValid =
        matrix4IsFinite(previousVpRte) &&
        resolveCloudInverseCurrentVpRte(
          temporalReprojectionSupported,
          inverseProjection,
          inverseView,
        );

      const transformsValid =
        inverseCurrentVpRteValid &&
        currentCamera !== undefined &&
        previousCamera !== undefined &&
        Number.isFinite(currentCamera.x) &&
        Number.isFinite(currentCamera.y) &&
        Number.isFinite(currentCamera.z) &&
        Number.isFinite(previousCamera.x) &&
        Number.isFinite(previousCamera.y) &&
        Number.isFinite(previousCamera.z);
      const cameraDeltaX = transformsValid
        ? currentCamera.x - previousCamera.x - windAdv.wdx
        : 0.0;
      const cameraDeltaY = transformsValid
        ? currentCamera.y - previousCamera.y - windAdv.wdy
        : 0.0;
      const cameraDeltaZ = transformsValid
        ? currentCamera.z - previousCamera.z - windAdv.wdz
        : 0.0;
      const adaptiveBlend = windAdv.adaptiveBlend;
      const layerBottom = config.cloudLayerBottom ?? 1500.0;
      const layerTop = config.cloudLayerTop ?? 4000.0;
      const historySample = cache.temporalHistorySample;
      historySample.frameNumber = frameState.frameNumber;
      historySample.temporalActive = true;
      historySample.transformValid = transformsValid;
      historySample.cameraX = currentCamera?.x ?? 0.0;
      historySample.cameraY = currentCamera?.y ?? 0.0;
      historySample.cameraZ = currentCamera?.z ?? 0.0;
      historySample.sceneMode = frameState.mode;
      historySample.morphing = frameState.mode === SceneMode.MORPHING;
      historySample.projectionType = temporalProjectionOrthographic ? 1 : 0;
      historySample.deckBottom = layerBottom;
      historySample.deckTop = layerTop;
      historySample.multiDeck = multiDeckOn;

      const temporalResetReasons =
        classifyCloudTemporalHistoryReset(
          cache.temporalHistoryState,
          historySample,
        ) | cache.temporalHistoryPendingResetReasons;
      cache.temporalHistoryPendingResetReasons = 0;
      counters.historyResetReasons = temporalResetReasons;
      if (temporalResetReasons !== 0) {
        cache.temporalFirstFrame = true;
        counters.historyRejected = 1;
        if (
          cloudTemporalResetStartsGeneration(
            cache.temporalHistoryLatchedResetReasons,
            temporalResetReasons,
          )
        ) {
          cache.temporalHistoryGeneration++;
          cache.temporalHistoryResetCount++;
          counters.historyReset = 1;
        }
        cache.temporalHistoryLatchedResetReasons |= temporalResetReasons;
      } else if (!cache.temporalFirstFrame) {
        cache.temporalHistoryAcceptedFrames++;
        cache.temporalHistoryLatchedResetReasons = 0;
        counters.historyAccepted = 1;
      }
      cache.temporalHistoryResetReasons = temporalResetReasons;

      const td = cache.temporalUniformData;
      td.fill(0.0);
      let to = 0;
      if (matrix4IsFinite(previousVpRte)) {
        for (let i = 0; i < 16; i++) {
          td[to++] = previousVpRte[i];
        }
      } else {
        to += 16;
      }
      if (inverseCurrentVpRteValid) {
        for (let i = 0; i < 16; i++) {
          td[to++] = scratchInverseCurrentViewProjectionRelativeToEye[i];
        }
      } else {
        to += 16;
      }
      td[to++] = data[120];
      td[to++] = data[121];
      td[to++] = data[122];
      td[to++] = adaptiveBlend;
      td[to++] = data[124];
      td[to++] = data[125];
      td[to++] = data[126];
      td[to++] = frameState.camera?.positionCartographic?.height ?? 0.0;
      td[to++] = cameraDeltaX;
      td[to++] = cameraDeltaY;
      td[to++] = cameraDeltaZ;
      td[to++] = cache.halfWidth;
      td[to++] = layerBottom;
      td[to++] = layerTop;
      td[to++] = cache.halfHeight;
      td[to++] = resolveCheckerboardBayerSlot(
        useCheckerboard,
        Math.round(data[76]),
      );
      td[to++] = deckBounds[0][0];
      td[to++] = deckBounds[0][1];
      td[to++] = deckBounds[1][0];
      td[to++] = deckBounds[1][1];
      td[to++] = deckBounds[2][0];
      td[to++] = deckBounds[2][1];
      td[to++] = multiDeckOn ? 1.0 : 0.0;
      td[to++] = cache.temporalFirstFrame ? 1.0 : 0.0;
      td[to++] = cache.temporalHistoryGeneration;
      td[to++] = temporalResetReasons;
      td[to++] = frameState.frameNumber;
      td[to++] = 0.0;
      stageFrameBufferWrite(device, cache.temporalUniformBuffer, 0, td);

      const consumeReconstruction =
        !useCheckerboard &&
        cache.reconstructionEnabled &&
        cache.attachmentRenderedThisFrame &&
        ensureCloudTemporalConsumeBindGroups(device, cache, lease);
      const checkerboardReady =
        useCheckerboard &&
        !!cache.temporalCheckerboardPipeline &&
        !!cache.temporalCheckerboardBindGroups?.[readIdx];
      const temporalBindGroup = checkerboardReady
        ? cache.temporalCheckerboardBindGroups![readIdx]!
        : consumeReconstruction
          ? cache.temporalConsumeBindGroups[readIdx]!
          : cache.temporalBindGroups[readIdx]!;
      const temporalPass = encoder.beginRenderPass(
        timedCloudPass(context, {
          label: checkerboardReady
            ? "CloudTemporalResolve checkerboard pass"
            : "CloudTemporalResolve pass",
          colorAttachments: [
            {
              view: writeView,
              loadOp: "load",
              storeOp: "store",
            },
          ],
        }),
      );
      temporalPass.setPipeline(
        checkerboardReady
          ? cache.temporalCheckerboardPipeline!
          : consumeReconstruction
            ? cache.temporalConsumePipeline!
            : cache.temporalPipeline,
      );
      temporalPass.setBindGroup(0, temporalBindGroup);
      temporalPass.draw(3);
      temporalPass.end();
      cache.reconstructionConsumedThisFrame = consumeReconstruction;
      counters.reconstructionConsumed = consumeReconstruction ? 1 : 0;

      upscaleSourceView = writeView;
      cache.temporalRead = writeIdx;
      commitCloudTemporalHistoryState(
        cache.temporalHistoryState,
        historySample,
        true,
      );
      cache.temporalFirstFrame = false;
      stages.endStage(CloudCpuStage.TEMPORAL);
      temporalStageOpen = false;
    } finally {
      if (temporalStageOpen) {
        stages.endStage(CloudCpuStage.TEMPORAL);
      }
    }
  }

  return upscaleSourceView;
}
