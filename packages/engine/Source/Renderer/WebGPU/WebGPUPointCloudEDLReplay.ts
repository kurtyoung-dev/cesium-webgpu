/// <reference types="@webgpu/types" />
/**
 * The replay half of WebGPU point-cloud eye-dome lighting: the pipelines and
 * the draw that re-issue a point cloud's instanced draw into the off-screen
 * color + eye/device-depth target. An ordinary cloud replays through the point
 * draw shader itself under `POINT_CLOUD_EDL_DEPTH`, in its aux variant for a
 * cloud with normals or a style, so the replay keeps the cloud's normal
 * shading, style, clipping and shadows. A GPU-LOD cloud replays through
 * `PointCloudEDLDepth.wgsl`. The targets, the composite and the per-frame
 * logic live in `WebGPUPointCloudEyeDomeLighting.ts`.
 *
 * @module WebGPUPointCloudEDLReplay
 */

import {
  makeBindGroupLayout,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  ShaderSourceId,
  ShaderDefine,
  ShaderDefineExt2,
} from "./WebGPUShaderDefines.js";
import { makeDeviceShaderModuleCacheAccessor } from "./WebGPUCollectionRendererBase.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import { POINT_CLOUD_WGSL } from "./WebGPUPointCloudShaders.js";
import PointCloudEDLDepthWGSL from "../../Shaders/WebGPU/PointCloud/PointCloudEDLDepth.js";
import type { PointCloudEDLSource } from "./WebGPUPointCloudRenderer.js";
import type { PointCloudEDLCache } from "./WebGPUPointCloudEyeDomeLighting.js";

export const getPointCloudEDLShaderModuleCache =
  makeDeviceShaderModuleCacheAccessor();

/**
 * Build (once) the depth-writing point pipeline. Dual color targets:
 *   slot 0 — point color (scene color format)
 *   slot 1 — eye-space + exact scene device depth (rg32float)
 * Depth-stencil matches the point draw's `depth24plus-stencil8` / less-equal.
 */
export function ensureDepthPipeline(
  cache: PointCloudEDLCache,
  effectsBGL: GPUBindGroupLayout,
): void {
  if (cache.depthPipeline && cache.depthEffectsBGL === effectsBGL) {
    return;
  }
  cache.depthPipeline = null;
  cache.depthPipelineAux = null;
  cache.lodDepthPipeline = null;
  cache.lodDepthStorageBGL = null;
  cache.depthEffectsBGL = effectsBGL;
  const device = cache.device;
  if (!cache.depthShaderModule) {
    const moduleCache = getPointCloudEDLShaderModuleCache(device);
    cache.depthShaderModule = moduleCache.getOrCreate(
      ShaderSourceId.POINT_CLOUD_EDL_DEPTH,
      PointCloudEDLDepthWGSL,
      ShaderDefine.POINT_CLOUD_EDL_DEPTH,
      "PointCloudEDL depth shader",
    );
  }
  if (!cache.depthUniformBGL) {
    cache.depthUniformBGL = makeBindGroupLayout(
      device,
      "PointCloudEDL depth uniform BGL",
      // VERTEX_FRAGMENT: FS reads log-depth controls and atmosphere inputs.
      [uniformBuffer(0, Stage.VERTEX_FRAGMENT)],
    );
  }
  cache.depthPipeline = createReplayPipeline(cache, effectsBGL, false);
}

/**
 * Build a replay pipeline from the point draw shader under
 * `POINT_CLOUD_EDL_DEPTH`: the replay draws what the cloud's color command
 * draws (normal shading, style, clipping and shadows included) and also
 * writes eye and device depth to the second target. `hasAuxAttrs` selects the
 * variant that reads the per-point normal and style buffer in slot 2.
 */
function createReplayPipeline(
  cache: PointCloudEDLCache,
  effectsBGL: GPUBindGroupLayout,
  hasAuxAttrs: boolean,
): GPURenderPipeline {
  const device = cache.device;
  const module = getPointCloudEDLShaderModuleCache(device).getOrCreate(
    ShaderSourceId.POINT_CLOUD,
    POINT_CLOUD_WGSL,
    ShaderDefine.POINT_CLOUD_EDL_DEPTH,
    hasAuxAttrs
      ? "PointCloudEDL replay shader (aux)"
      : "PointCloudEDL replay shader",
    0,
    0,
    0,
    hasAuxAttrs ? ShaderDefineExt2.POINT_CLOUD_HAS_AUX_ATTRS : 0,
  );
  const buffers: GPUVertexBufferLayout[] = [
    {
      arrayStride: 8,
      stepMode: "vertex",
      attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
    },
    {
      arrayStride: 40,
      stepMode: "instance",
      attributes: [
        { shaderLocation: 1, offset: 0, format: "float32x3" },
        { shaderLocation: 2, offset: 12, format: "float32x3" },
        { shaderLocation: 3, offset: 24, format: "float32x4" },
      ],
    },
  ];
  if (hasAuxAttrs) {
    buffers.push({
      arrayStride: 32,
      stepMode: "instance",
      attributes: [
        { shaderLocation: 4, offset: 0, format: "float32x4" },
        { shaderLocation: 5, offset: 16, format: "float32x4" },
      ],
    });
  }
  return device.createRenderPipeline({
    label: hasAuxAttrs
      ? "PointCloudEDL depth pipeline (aux)"
      : "PointCloudEDL depth pipeline",
    layout: device.createPipelineLayout({
      bindGroupLayouts: [cache.depthUniformBGL!, effectsBGL],
    }),
    vertex: { module, entryPoint: "vertexMain", buffers },
    fragment: {
      module,
      entryPoint: "fragmentMain",
      targets: [
        // slot 0 — point color, standard alpha blend.
        {
          format: cache.colorFormat,
          blend: {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
          },
        },
        // slot 1 — raw eye-space + exact device depth (rg32float), no blend.
        { format: "rg32float" },
      ],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: resolveSceneDepthStencil(device, {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    }),
  });
}

/** Build the aux replay pipeline the first time a cloud with normals or a style needs it. */
export function ensureDepthPipelineAux(
  cache: PointCloudEDLCache,
  effectsBGL: GPUBindGroupLayout,
): void {
  ensureDepthPipeline(cache, effectsBGL);
  if (!cache.depthPipelineAux) {
    cache.depthPipelineAux = createReplayPipeline(cache, effectsBGL, true);
  }
}

/** Build the storage/indirect sibling used by GPU-LOD point clouds. */
export function ensureLodDepthPipeline(
  cache: PointCloudEDLCache,
  effectsBGL: GPUBindGroupLayout,
  storageBGL: GPUBindGroupLayout,
): void {
  ensureDepthPipeline(cache, effectsBGL);
  if (cache.lodDepthPipeline && cache.lodDepthStorageBGL === storageBGL) {
    return;
  }
  cache.lodDepthStorageBGL = storageBGL;
  cache.lodDepthPipeline = cache.device.createRenderPipeline({
    label: "PointCloudEDL LOD depth pipeline",
    layout: cache.device.createPipelineLayout({
      bindGroupLayouts: [cache.depthUniformBGL!, effectsBGL, storageBGL],
    }),
    vertex: {
      module: cache.depthShaderModule!,
      entryPoint: "vertexMainLOD",
      buffers: [
        {
          arrayStride: 8,
          stepMode: "vertex",
          attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
        },
      ],
    },
    fragment: {
      module: cache.depthShaderModule!,
      entryPoint: "fragmentMain",
      targets: [{ format: cache.colorFormat }, { format: "rg32float" }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: resolveSceneDepthStencil(cache.device, {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    }),
  });
}

export function ensureDepthUniformBindGroup(
  cache: PointCloudEDLCache,
  source: PointCloudEDLSource,
): GPUBindGroup | null {
  const uniformBuffer = source.uniformBuffer;
  if (!uniformBuffer || !cache.depthUniformBGL) {
    return null;
  }
  let bindGroup = cache.depthUniformBindGroups.get(uniformBuffer);
  if (!bindGroup) {
    bindGroup = cache.device.createBindGroup({
      label: "PointCloudEDL depth uniform BG",
      layout: cache.depthUniformBGL,
      entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
    });
    cache.depthUniformBindGroups.set(uniformBuffer, bindGroup);
  }
  return bindGroup;
}

/**
 * Encode one point cloud's replay into the eye-dome lighting target: the
 * instanced draw the cloud's color command makes, through the replay pipeline.
 * A cloud with normals or a style draws through the aux variant with its aux
 * buffer in slot 2. A GPU-LOD cloud draws indirectly through its storage
 * indirection.
 *
 * @private
 */
export function encodePointCloudEDLReplayDraw(
  passEncoder: GPURenderPassEncoder,
  cache: PointCloudEDLCache,
  source: PointCloudEDLSource,
): void {
  ensureDepthPipeline(cache, source.effectsBindGroupLayout!);
  const uniformBindGroup = ensureDepthUniformBindGroup(cache, source)!;
  passEncoder.setBindGroup(0, uniformBindGroup);
  passEncoder.setBindGroup(1, source.effectsBindGroup!);
  passEncoder.setVertexBuffer(0, source.quadVertexBuffer!);
  if (
    source.lodStorageBindGroup &&
    source.lodStorageBindGroupLayout &&
    source.drawIndirectBuffer
  ) {
    ensureLodDepthPipeline(
      cache,
      source.effectsBindGroupLayout!,
      source.lodStorageBindGroupLayout,
    );
    passEncoder.setPipeline(cache.lodDepthPipeline!);
    passEncoder.setBindGroup(2, source.lodStorageBindGroup);
    passEncoder.drawIndirect(source.drawIndirectBuffer, 0);
    return;
  }
  const aux = source.auxInstanceBuffer ?? null;
  if (aux) {
    ensureDepthPipelineAux(cache, source.effectsBindGroupLayout!);
  }
  passEncoder.setPipeline(aux ? cache.depthPipelineAux! : cache.depthPipeline!);
  passEncoder.setVertexBuffer(1, source.instanceBuffer!);
  if (aux) {
    passEncoder.setVertexBuffer(2, aux);
  }
  passEncoder.draw(6, source.instanceCount, 0, 0);
}
