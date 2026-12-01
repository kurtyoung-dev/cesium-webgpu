/// <reference types="@webgpu/types" />
import {
  makeBindGroupLayout,
  uniformBuffer,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
// Half-resolution bilateral-upscale composite shader.
import CloudUpscaleWGSL from "../../Shaders/WebGPU/Environment/CloudUpscale.js";
// Temporal reprojection and accumulation resolve shader.
import CloudTemporalResolveWGSL from "../../Shaders/WebGPU/Environment/CloudTemporalResolve.js";
// The reconstruction attachment producer, kept in its own shader module and its
// own pipeline. WGSL register allocation is static across a module, so folding
// this into `ProceduralClouds.wgsl` would charge every march variant for
// registers only the attachment producer uses.
import CloudReconstructionAttachmentsWGSL from "../../Shaders/WebGPU/Environment/CloudReconstructionAttachments.js";
import {
  CLOUD_ATTACHMENT_UNIFORM_BYTES,
  CLOUD_EMITTED_ATTACHMENTS,
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
  cloudAttachmentsNeedAllocation,
  cloudBindGroupsNeedRebuild,
  commitCloudAttachmentGeneration,
} from "./WebGPUCloudReconstructionAttachments.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  CLOUD_TEMPORAL_RESET_RESOURCE,
  commitCloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";
import { ensureCloudCache } from "./WebGPUCloudBindGroupFactory.js";
import {
  CLOUD_HALF_FORMAT,
  CLOUD_MARCH_EMIT_DEFINES_HI,
  CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI,
  CLOUD_TEMPORAL_FORMAT,
  type CloudCache,
  type CloudPreparationLease,
  TEMPORAL_UNIFORM_BYTES,
  UPSCALE_UNIFORM_BYTES,
  cloudMaskReceiptBrand,
  openCloudFrameAttempts,
} from "./WebGPUCloudCacheTypes.js";
import {
  releaseCloudAttachmentResources,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";

/**
 * Requests or releases the per-frame screen-space cloud transmittance mask. The
 * post-process god-ray pass turns this on when cloud-aware god rays are active
 * and procedural clouds are enabled; the cloud renderer then renders the
 * `fragmentCloudMaskMain` pass into a dedicated full-resolution r8unorm target
 * before postprocessing. While it is off, no mask pipeline or texture is
 * allocated and the cloud render is unaffected.
 */
export function setCloudTransmittanceCapture(
  context: CesiumGraphicsContext,
  enabled: boolean,
): void {
  const cache = context._cloudCache;
  if (!cache) {
    // No cloud cache yet — stash the request on a lazily-created cache so the
    // first cloud frame honors it.
    if (enabled) {
      ensureCloudCache(context).maskCaptureEnabled = true;
    }
    return;
  }
  cache.maskCaptureEnabled = enabled;
}

/**
 * The screen-space cloud transmittance view rendered this frame, or null when
 * capture is off or no cloud pass ran, in which case the god-ray pass falls back
 * to its white 1×1 texture and applies no attenuation. `maskRenderedThisFrame`
 * is what stops a consumer reading a stale map on a frame the cloud march was
 * culled.
 */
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

/**
 * Requests or releases the reconstruction attachment set.
 *
 * Off by default: nothing allocates and no pass is encoded, so the cloud lane
 * is unchanged in both pixels and cost. Turning it on runs the producer and
 * populates the counters, but on its own it changes no output, because nothing
 * samples the set until {@link setCloudReconstruction} is also on.
 *
 * @param context The owning graphics context.
 * @param enabled True to allocate and produce the attachments.
 */
export function setCloudReconstructionAttachments(
  context: CesiumGraphicsContext,
  enabled: boolean,
): void {
  const cache = context._cloudCache;
  if (!cache) {
    // No cloud cache yet — stash the request on a lazily-created cache so the
    // first cloud frame honors it (the transmittance-capture convention).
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

/**
 * Requests or releases march-emitted reconstruction and its first consumer.
 *
 * A second opt-in layered on {@link setCloudReconstructionAttachments}, kept
 * separate so a build exists that produces the attachment set without consuming
 * it — with both behind one switch, the produced-but-unread state would not be
 * reachable and could not be tested. With this flag set:
 *
 *   - the half-resolution march compiles with
 *     `ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION` and writes contract slot
 *     1 itself, accumulating true transmittance-weighted depth from the same
 *     weights its radiance uses rather than leaving the producer to estimate it
 *     from the resolved alpha;
 *   - the producer compiles with the same bit, reads that target, and drops the
 *     depth slot from its own MRT, since a pass cannot sample what it writes;
 *   - the temporal resolve compiles with
 *     `ShaderDefineHi.CLOUD_RECONSTRUCTION_CONSUME` and validates history
 *     against the set.
 *
 * Output can change while this is on, since it is the only configuration in
 * which anything reads the attachments; with it clear, producing the set leaves
 * the composite untouched.
 *
 * Enabling implies {@link setCloudReconstructionAttachments}: the consumer
 * cannot read a set that was never allocated.
 *
 * @param context The owning graphics context.
 * @param enabled True to compile and run the emitting and consuming variants.
 */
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

/**
 * The attachment view for `slot`, or null when the set was not produced this
 * frame. `attachmentRenderedThisFrame` is what stops a consumer reading a stale
 * generation on a frame the cloud march was culled or the tier resolved to the
 * full-resolution path.
 *
 * @param context The owning graphics context.
 * @param slot A {@link CloudAttachmentSlot} value. Slot 0 (the shared march
 *   target) is not owned here and always returns null.
 */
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

/**
 * The generation the resident attachment set was built under, or 0 when nothing
 * is resident. Monotonic across resize and device swap, so a retained bind group
 * captured under an earlier generation is recognisable as stale rather than
 * being served.
 *
 * @param context The owning graphics context.
 */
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
  // Reactivation is a new discontinuity even if the prior active frame was
  // itself invalid (for example, the user toggles tiers during a morph).
  cache.temporalHistoryLatchedResetReasons = 0;
}

/**
 * Allocates or reallocates the ping-pong half-resolution history targets and the
 * reproject, clamp and blend resolve pipeline. Called only while a temporal tier
 * is active; the cinematic tier and the escape hatch keep temporal off, so none
 * of this allocates there. The history pair is sized to the half-resolution
 * target, since it accumulates the premultiplied half-resolution cloud, and is
 * recreated on resize. On reallocation the first-frame flag is reset so the next
 * resolve seeds identity history and no flash is visible. Returns false when
 * anything cannot be built, and the caller then falls back to plain
 * half-resolution.
 */
export function ensureTemporalResources(
  device: GPUDevice,
  cache: CloudCache,
  halfW: number,
  halfH: number,
  lease: CloudPreparationLease,
): boolean {
  verifyCloudMutationLease(cache, lease);
  // (Re)allocate the ping-pong history pair on first use or half-res resize.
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
    // The consuming groups reference the same history views.
    cache.temporalConsumeBindGroups = [null, null];
    cache.temporalConsumeBindGroupSourceView = null;
    cache.temporalConsumeAttachmentGeneration = 0;
    // History contents are undefined after (re)allocation — seed identity next frame.
    cache.temporalFirstFrame = true;
    cache.temporalHistoryPendingResetReasons |= CLOUD_TEMPORAL_RESET_RESOURCE;
  }

  if (!cache.temporalPipeline) {
    cache.temporalBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudTemporalResolve BGL",
      [
        texture(0, Stage.FRAGMENT), // current freshly-marched half-res cloud
        texture(1, Stage.FRAGMENT), // previous accumulated history
        sampler(2, Stage.FRAGMENT),
        uniformBuffer(3, Stage.FRAGMENT),
      ],
    );
    const resolveModule = device.createShaderModule({
      label: "CloudTemporalResolve shader",
      // The source carries preprocessor blocks, so its raw text is both
      // branches concatenated and is not valid WGSL — it redeclares
      // `previousUv`. Preprocessing with no defines emits the else branch.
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

  // The consuming resolve, built alongside the base pipeline rather than
  // replacing it. Its extra bindings are the attachment set; the base bind group
  // cannot be reused because a bind-group layout is part of a pipeline's
  // identity.
  if (cache.reconstructionEnabled && !cache.temporalConsumePipeline) {
    cache.temporalConsumeBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudTemporalResolve consume BGL",
      [
        texture(0, Stage.FRAGMENT), // current freshly-marched half-res cloud
        texture(1, Stage.FRAGMENT), // previous accumulated history
        sampler(2, Stage.FRAGMENT),
        uniformBuffer(3, Stage.FRAGMENT),
        texture(4, Stage.FRAGMENT, { sampleType: "unfilterable-float" }), // contract slot 1 — depth
        texture(5, Stage.FRAGMENT), // contract slot 2 — velocity
        texture(6, Stage.FRAGMENT), // contract slot 3 — moments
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

/**
 * Rebuilds the consuming resolve's bind groups and reports whether this frame
 * may use them.
 *
 * Called from the composite block after the producer has run, not from
 * `ensureTemporalResources`: the attachment textures do not exist when the
 * temporal gate is resolved, so building the groups there would leave the first
 * enabled frame silently on the non-consuming path.
 *
 * The groups are keyed on the attachment generation rather than on merely being
 * non-null. A resize or a device swap advances that counter and reallocates the
 * three textures the groups reference, and the counter is monotonic —
 * `releaseCloudAttachmentGeneration` never rewinds it — so a group captured
 * under one generation can never key as current under a later one.
 */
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

/**
 * Allocates or reallocates the owned reconstruction attachments and the producer
 * pipeline, and rebuilds the one bind group that reads the current march target.
 *
 * Three cases advance the set:
 *
 *   Creation — the first enabled frame. The generation goes from 0 to 1 and the
 *     live-byte figure the debug surface reports becomes non-zero.
 *   Resize — the half-resolution target changed size, through a canvas resize or
 *     a tier that resolved a different `renderResScale`. Every owned texture is
 *     destroyed and recreated and the generation advances, because the previous
 *     contents describe a different pixel grid and a consumer must not blend
 *     across it.
 *   Device swap — the `deviceKey` identity differs. Textures created on a lost
 *     device are unusable even at an unchanged size, so the comparison is on
 *     identity rather than size. The teardown path additionally drops the
 *     pipeline.
 *
 * `sourceView` is the freshly marched half-resolution target: the bind group is
 * rebuilt whenever that view is reallocated, which the identity check against
 * `attachmentBindGroupSourceView` detects.
 *
 * @returns True when a producer pass can be encoded this frame.
 */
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
    // Committed only after every owned texture exists, so a partially built set
    // never advertises itself as a complete generation.
    commitCloudAttachmentGeneration(cache.attachmentGeneration, w, h, device);
    cache.attachmentBindGroup = null;
  }

  if (!cache.attachmentPipeline) {
    cache.attachmentBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudReconstructionAttachments BGL",
      [
        texture(0, Stage.FRAGMENT), // freshly marched half-res cloud
        uniformBuffer(1, Stage.FRAGMENT),
      ],
    );
    const attachmentModule = device.createShaderModule({
      label: "CloudReconstructionAttachments shader",
      // The source carries preprocessor blocks, so its raw text is not valid
      // WGSL; preprocessing with no defines emits the estimating branch.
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

  // The emitting producer, built beside the estimating one rather than in place
  // of it, so clearing the flag returns to exactly the estimating pipeline.
  // Binding 2 is the depth attachment the march wrote this frame, so the pass
  // writes only the remaining two targets: sampling an attachment it also writes
  // is not expressible in a single render pass, and duplicating the target to
  // make it expressible would cost 8 bytes per texel for the copy.
  if (cache.reconstructionEnabled && !cache.attachmentEmitPipeline) {
    cache.attachmentEmitBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudReconstructionAttachments emit BGL",
      [
        texture(0, Stage.FRAGMENT), // freshly marched half-res cloud
        uniformBuffer(1, Stage.FRAGMENT),
        texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }), // contract slot 1, written by the march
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

/**
 * True when the emitting and consuming variant is fully built and usable this
 * frame.
 *
 * Both halves of the handshake are required together: a march that emits into a
 * depth target no producer reads leaves the attachment stale, and a producer
 * compiled for the emitting layout cannot run against a march that did not write
 * slot 1. Anything missing falls the whole frame back to the estimator path,
 * which is always correct, rather than to a half-applied variant.
 */
export function cloudReconstructionVariantReady(cache: CloudCache): boolean {
  return (
    cache.reconstructionEnabled &&
    !!cache.halfEmitPipeline &&
    !!cache.attachmentEmitPipeline &&
    !!cache.attachmentEmitBindGroup &&
    !!cache.attachmentViews[CLOUD_MARCH_EMITTED_SLOT - 1]
  );
}

/**
 * Allocates or reallocates the half-resolution cloud target at
 * `floor(w·scale) × floor(h·scale)`, recreating it on canvas resize. A null
 * device or a zero size is a no-op and the caller falls back to full resolution.
 * The half-resolution pipeline and the upscale pipeline, bind-group layout,
 * uniform buffer and sampler are built once, lazily.
 */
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

  // (Re)allocate the half-res color target on first use or canvas resize.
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

  // The bilateral-upscale composite pipeline (new shader).
  if (!cache.upscalePipeline) {
    cache.upscaleBindGroupLayout = makeBindGroupLayout(
      device,
      "CloudUpscale BGL",
      [
        texture(0, Stage.FRAGMENT), // half-res cloud (premultiplied)
        texture(1, Stage.FRAGMENT), // full-res scene color
        texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }), // full-res scene depth
        sampler(3, Stage.FRAGMENT),
        uniformBuffer(4, Stage.FRAGMENT),
      ],
    );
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

  return !!cache.halfView && !!cache.upscalePipeline;
}
