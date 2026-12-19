/// <reference types="@webgpu/types" />
/**
 * The procedural clouds' temporal history resources: the two half-resolution
 * history textures, the temporal resolve pipeline with its layout, uniform
 * buffer and sampler, the per-read bind groups, and the reconstruction-consuming
 * resolve pipeline. Also owns the per-device shader-module cache the temporal
 * and attachment passes compile through.
 *
 * @private
 */
import CloudTemporalResolveWGSL from "../../Shaders/WebGPU/Environment/CloudTemporalResolve.js";
import {
  makeBindGroupLayout,
  sampler,
  Stage,
  texture,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI,
  CLOUD_TEMPORAL_FORMAT,
  TEMPORAL_UNIFORM_BYTES,
  type CloudCache,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import { verifyCloudMutationLease } from "./WebGPUCloudDestroyLifecycle.js";
import { cloudBindGroupsNeedRebuild } from "./WebGPUCloudReconstructionAttachments.js";
import { CLOUD_TEMPORAL_RESET_RESOURCE } from "./WebGPUCloudTemporalHistory.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const cloudTemporalModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();
/** The shader-module cache of the temporal and attachment passes. @private */
export const getCloudTemporalModuleCache = (
  device: GPUDevice,
): WebGPUShaderModuleCache => {
  let c = cloudTemporalModuleCaches.get(device);
  if (!c) {
    c = new WebGPUShaderModuleCache(device);
    cloudTemporalModuleCaches.set(device, c);
  }
  return c;
};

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
    // An odd half-width can change without changing the quarter target.
    // Both checkerboard groups still refer to the replaced history views.
    cache.temporalCheckerboardBindGroups = [null, null];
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
    const resolveModule = getCloudTemporalModuleCache(device).getOrCreate(
      ShaderSourceId.PROCEDURAL_CLOUDS,
      CloudTemporalResolveWGSL,
      0,
      "CloudTemporalResolve shader",
      0x43545231,
    );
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
    const consumeModule = getCloudTemporalModuleCache(device).getOrCreate(
      ShaderSourceId.PROCEDURAL_CLOUDS,
      CloudTemporalResolveWGSL,
      0,
      `CloudTemporalResolve shader (consume, definesHi=0x${CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI.toString(16)})`,
      0x43545231,
      CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI,
    );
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
