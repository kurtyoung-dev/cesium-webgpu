/// <reference types="@webgpu/types" />
/**
 * Converts cache-keyed `WebGPURenderPipelineDescriptor` descriptions back
 * into native WebGPU `GPURenderPipelineDescriptor` structs for direct pipeline
 * creation fallbacks.
 *
 * @module WebGPUPipelineDescriptorUtils
 */

import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";

/**
 * Converts a `WebGPURenderPipelineDescriptor` into a native WebGPU descriptor.
 * When `device` is provided, resolves scene depth-stencil state via
 * `resolveSceneDepthStencil`.
 */
export function descriptorToGPU(
  d: WebGPURenderPipelineDescriptor,
  device?: GPUDevice | null,
): GPURenderPipelineDescriptor {
  return {
    label: d.name,
    layout: d.layout ?? "auto",
    vertex: {
      module: d.vertex.module,
      entryPoint: d.vertex.entryPoint,
      buffers: d.vertex.buffers,
      ...(d.vertex.constants ? { constants: d.vertex.constants } : {}),
    },
    fragment: d.fragment
      ? {
          module: d.fragment.module,
          entryPoint: d.fragment.entryPoint,
          targets: d.fragment.targets,
          ...(d.fragment.constants ? { constants: d.fragment.constants } : {}),
        }
      : undefined,
    primitive: d.primitive,
    depthStencil: device
      ? (resolveSceneDepthStencil(
          device,
          d.depthStencil,
        ) as GPUDepthStencilState)
      : d.depthStencil,
    multisample: d.multisample,
  };
}
