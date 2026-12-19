/// <reference types="@webgpu/types" />

import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import type { ShaderDefineLoMask } from "./WebGPUShaderDefines.js";
/**
 * WebGPU Post-Process Effects
 *
 * Complex multi-pass post-processing effects that manage their own
 * intermediate textures and render passes. Each effect implements the
 * same interface for integration with WebGPUPostProcessPipeline.
 *
 * Effects:
 * - BloomEffect: BrightPass → GaussianBlur (H+V) → BloomComposite
 * - AmbientOcclusionEffect: SSAO Generate → GaussianBlur (H+V) → AO Modulate
 * - DepthOfFieldEffect: GaussianBlur (H+V) → DoF Composite
 *
 * @private
 */

// Effect classes live in per-effect files. This file retains the shared
// helper layer, the `PostProcessEffect` interface, and re-exports of the
// public-API symbols, so external callers continue to resolve through the
// parent module.
//
// Per-effect files:
//   - WebGPUBloomEffect.ts            (BloomConfig, BloomEffect)
//   - WebGPUAmbientOcclusionEffect.ts (AmbientOcclusionConfig, AOAlgorithm,
//                                      AmbientOcclusionEffect)
//   - WebGPUDepthOfFieldEffect.ts     (DepthOfFieldConfig, DepthOfFieldEffect)
//   - WebGPUGodRayEffect.ts           (GodRayConfig, GodRayEffect)

// ======================================================================
//  Shared helpers
// ======================================================================

/** Create a standard fullscreen render pipeline from WGSL source. */
export function createFullscreenPipeline(
  device: GPUDevice,
  label: string,
  wgsl: string,
  format: GPUTextureFormat,
  bindGroupLayout: GPUBindGroupLayout,
): GPURenderPipeline {
  const resolvedCode =
    typeof wgsl === "string"
      ? preprocess(wgsl, 0 as ShaderDefineLoMask, 0, 0)
      : wgsl;
  const module = device.createShaderModule({
    label: `${label}-Shader`,
    code: resolvedCode,
  });
  const pipelineLayout = device.createPipelineLayout({
    label: `${label}-PipelineLayout`,
    bindGroupLayouts: [bindGroupLayout],
  });
  return device.createRenderPipeline({
    label: `${label}-Pipeline`,
    layout: pipelineLayout,
    vertex: { module, entryPoint: "vertexMain" },
    fragment: { module, entryPoint: "fragmentMain", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });
}

/**
 * Compiles a render pipeline asynchronously via `device.createRenderPipelineAsync`
 * when supported by the device, invoking `onResolved` once ready so callers can
 * pass through unmodified frames while compilation completes off the main thread.
 * Falls back synchronously to `device.createRenderPipeline` on minimal mock
 * devices that omit `createRenderPipelineAsync`. A failed asynchronous compile
 * is logged here, unless `onRejected` is given: then it receives the error and
 * the caller reports the failure.
 */
export function createRenderPipelinePreferAsync(
  device: GPUDevice,
  descriptor: GPURenderPipelineDescriptor,
  onResolved: (pipeline: GPURenderPipeline) => void,
  onRejected?: (error: unknown) => void,
): GPURenderPipeline | null {
  if (typeof device.createRenderPipelineAsync === "function") {
    const pending = device.createRenderPipelineAsync(descriptor);
    if (
      pending &&
      typeof (pending as Promise<GPURenderPipeline>).then === "function"
    ) {
      pending
        .then((pipeline) => {
          onResolved(pipeline);
        })
        .catch((err) => {
          if (onRejected) {
            onRejected(err);
            return;
          }
          console.error(
            `[CesiumJS:PostProcess] Async pipeline '${descriptor.label ?? "unnamed"}' failed:`,
            err,
          );
        });
      return null;
    }
    const syncFromProxy = pending as unknown as GPURenderPipeline;
    if (syncFromProxy) {
      onResolved(syncFromProxy);
    }
    return syncFromProxy ?? null;
  }
  const syncPipeline = device.createRenderPipeline(descriptor);
  onResolved(syncPipeline);
  return syncPipeline;
}

/**
 * Compiles a compute pipeline asynchronously via `device.createComputePipelineAsync`
 * when supported by the device, invoking `onResolved` once ready and falling back
 * synchronously on minimal mock devices.
 */
export function createComputePipelinePreferAsync(
  device: GPUDevice,
  descriptor: GPUComputePipelineDescriptor,
  onResolved: (pipeline: GPUComputePipeline) => void,
): GPUComputePipeline | null {
  if (typeof device.createComputePipelineAsync === "function") {
    const pending = device.createComputePipelineAsync(descriptor);
    if (
      pending &&
      typeof (pending as Promise<GPUComputePipeline>).then === "function"
    ) {
      pending
        .then((pipeline) => {
          onResolved(pipeline);
        })
        .catch((err) => {
          console.error(
            `[CesiumJS:WebGPU] Async compute pipeline '${descriptor.label ?? "unnamed"}' failed:`,
            err,
          );
        });
      return null;
    }
    const syncFromProxy = pending as unknown as GPUComputePipeline;
    if (syncFromProxy) {
      onResolved(syncFromProxy);
    }
    return syncFromProxy ?? null;
  }
  const syncPipeline = device.createComputePipeline(descriptor);
  onResolved(syncPipeline);
  return syncPipeline;
}

/**
 * Asynchronous counterpart to {@link createFullscreenPipeline}. Compiles off-thread
 * via {@link createRenderPipelinePreferAsync} when available, falling back
 * synchronously on mock test devices.
 */
export function createFullscreenPipelineAsync(
  device: GPUDevice,
  label: string,
  wgsl: string,
  format: GPUTextureFormat,
  bindGroupLayout: GPUBindGroupLayout,
  onResolved: (pipeline: GPURenderPipeline) => void,
  fragmentConstants?: Record<string, GPUPipelineConstantValue>,
): GPURenderPipeline | null {
  const resolvedCode =
    typeof wgsl === "string"
      ? preprocess(wgsl, 0 as ShaderDefineLoMask, 0, 0)
      : wgsl;
  const module = device.createShaderModule({
    label: `${label}-Shader`,
    code: resolvedCode,
  });
  const pipelineLayout = device.createPipelineLayout({
    label: `${label}-PipelineLayout`,
    bindGroupLayouts: [bindGroupLayout],
  });
  return createRenderPipelinePreferAsync(
    device,
    {
      label: `${label}-Pipeline`,
      layout: pipelineLayout,
      vertex: { module, entryPoint: "vertexMain" },
      fragment: {
        module,
        entryPoint: "fragmentMain",
        targets: [{ format }],
        constants: fragmentConstants,
      },
      primitive: { topology: "triangle-list" },
    },
    onResolved,
  );
}

export function createTexture(
  device: GPUDevice,
  label: string,
  width: number,
  height: number,
  format: GPUTextureFormat,
): GPUTexture {
  return device.createTexture({
    label,
    size: { width, height },
    format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
}

export function createUniformBuffer(
  device: GPUDevice,
  label: string,
  data: Float32Array,
): GPUBuffer {
  const buf = device.createBuffer({
    label,
    size: Math.max(data.byteLength, 16),
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buf, 0, data as Float32Array<ArrayBuffer>);
  return buf;
}

export function executePass(
  encoder: GPUCommandEncoder,
  label: string,
  pipeline: GPURenderPipeline,
  bindGroup: GPUBindGroup,
  targetView: GPUTextureView,
  timestampProvider?: WebGPUPassTimestampProvider,
): void {
  const descriptor: GPURenderPassDescriptor = {
    label,
    colorAttachments: [
      {
        view: targetView,
        loadOp: "clear" as GPULoadOp,
        storeOp: "store" as GPUStoreOp,
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  };
  const pass = encoder.beginRenderPass(
    timestampProvider?.withRenderPassTimestamps(descriptor) ?? descriptor,
  );
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
}

// ======================================================================
//  PostProcessEffect interface
// ======================================================================

export interface PostProcessEffect {
  readonly name: string;
  enabled: boolean;
  useSharedOutputTarget?: boolean;
  initialize(
    device: GPUDevice,
    width: number,
    height: number,
    format: GPUTextureFormat,
  ): void;
  resize(width: number, height: number): void;
  /**
   * Execute the effect. Returns the texture view containing the result.
   * @param encoder - Command encoder
   * @param sourceView - Scene color input
   * @param depthView - Scene depth input (may be null for effects that don't need depth)
   * @param sampler - Shared linear sampler
   */
  execute(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    depthView: GPUTextureView | null,
    sampler: GPUSampler,
  ): GPUTextureView;
  destroy(): void;
}

// Re-exports from per-effect modules

export { BloomEffect } from "./WebGPUBloomEffect.js";
export type { BloomConfig } from "./WebGPUBloomEffect.js";

export { AmbientOcclusionEffect } from "./WebGPUAmbientOcclusionEffect.js";
export type {
  AmbientOcclusionConfig,
  AOAlgorithm,
} from "./WebGPUAmbientOcclusionEffect.js";

export { DepthOfFieldEffect } from "./WebGPUDepthOfFieldEffect.js";
export type { DepthOfFieldConfig } from "./WebGPUDepthOfFieldEffect.js";

export { GodRayEffect } from "./WebGPUGodRayEffect.js";
export type { GodRayConfig } from "./WebGPUGodRayEffect.js";

export { HeatShimmerEffect } from "./WebGPUHeatShimmerEffect.js";
export type { HeatShimmerConfig } from "./WebGPUHeatShimmerEffect.js";

export { ColdOpticsEffect } from "./WebGPUColdOpticsEffect.js";
export type { ColdOpticsConfig } from "./WebGPUColdOpticsEffect.js";
