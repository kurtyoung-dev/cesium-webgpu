/// <reference types="@webgpu/types" />
/**
 * Canonical lightweight WebGPU value and slice interfaces shared across
 * renderers, primitives, post-processing stages, and cloud/atmosphere passes.
 *
 * @module WebGPUSharedTypes
 */

export type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

/**
 * Byte-addressed slice inside a WebGPU uniform or storage buffer.
 */
export interface GPUBufferSlice {
  buffer: GPUBuffer;
  offset: number;
  size: number;
}

/**
 * Minimal RGBA color structural interface compatible with Cesium `Color`.
 */
export interface ColorLike {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

/**
 * View handles exposed by `performanceManager.ensureAtmosphereLUTResources()`.
 */
export interface AtmosphereLUTViews {
  transmittanceView: GPUTextureView;
  inscatterView: GPUTextureView;
  moonTransmittanceView?: GPUTextureView;
  moonInscatterView?: GPUTextureView;
  multipleScatterView?: GPUTextureView;
  skyViewView?: GPUTextureView;
}

/**
 * Contract for WebAssembly RTE high/low position batch-encoding bridges.
 */
export interface WasmRTEBridgeInstance {
  loadWasm(): Promise<boolean>;
  batchEncodeRange(
    positions: Float64Array,
    srcOffset: number,
    count: number,
    outHigh: Float32Array,
    outLow: Float32Array,
    dstOffset: number,
  ): void;
  destroy(): void;
}
