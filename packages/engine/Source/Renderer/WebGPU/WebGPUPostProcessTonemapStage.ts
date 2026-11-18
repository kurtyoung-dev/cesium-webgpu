/// <reference types="@webgpu/types" />
/**
 * The tonemapping stage of the WebGPU post-process pipeline: its uniform
 * layout and creation, the runtime writes of its mode, exposure and dither,
 * and the auto-exposure dispatch that feeds the exposure uniform.
 *
 * @module WebGPUPostProcessTonemapStage
 */

import TonemappingWGSL from "../../Shaders/WebGPU/PostProcess/Tonemapping.js";
// Hand-tuned f16 variant of the tonemapping shader. Selected at compile time
// when the device grants `shader-f16` and the caller passes the f16 source via
// addTonemapping(..., { f16WgslCode }).
import TonemappingF16WGSL from "../../Shaders/WebGPU/PostProcess/Tonemapping_f16.js";
import {
  TonemapMode,
  normalizeTonemapMode,
} from "./WebGPUPostProcessTonemapMode.js";
import type { WebGPUAutoExposure } from "./WebGPUAutoExposure.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";
import type { CompiledStage } from "./WebGPUPostProcessSinglePassStages.js";

/**
 * The pipeline state the tonemapping stage reads and writes.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface TonemapStageHost {
  _compileStage(
    device: GPUDevice,
    name: string,
    wgslCode: string,
    targetFormat: GPUTextureFormat,
    uniforms?: Float32Array,
    fallbackWgslCode?: string,
  ): CompiledStage;
  _device: GPUDevice | null;
  _intermediateFormat: GPUTextureFormat;
  _manualExposure: number;
  _tonemapDitherStrength: number;
  _tonemapStage: CompiledStage | null;
  _tonemapUniformMode: number;
  _tonemapUploadedExposure: number;
  _writeTonemappingExposure(exposure: number): void;
}

/**
 * The pipeline state the auto-exposure dispatch reads and writes.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface AutoExposureDispatchHost {
  _autoExposure: WebGPUAutoExposure | null;
  _device: GPUDevice | null;
  _lastSceneColorTexture: GPUTexture | null;
  _manualExposure: number;
  _pingTexture: GPUTexture | null;
  _pingView: GPUTextureView | null;
  _pongTexture: GPUTexture | null;
  _pongView: GPUTextureView | null;
  readonly _timestampProvider: WebGPUPassTimestampProvider | null;
  _tonemapStage: CompiledStage | null;
  _writeTonemappingExposure(exposure: number): void;
}

function normalizeTonemapDitherStrength(strength: number): number {
  return Number.isFinite(strength) ? Math.fround(strength) : 0.0;
}

function normalizeTonemapExposure(exposure: number): number {
  // Compare the value the f32 uniform will actually observe. This treats two
  // JavaScript numbers that quantize to the same GPU value as unchanged and
  // keeps invalid input from publishing NaN/Infinity into the tone curve.
  return Number.isFinite(exposure) ? Math.fround(exposure) : 1.0;
}

/**
 * Add built-in tonemapping stage using external Tonemapping.wgsl shader.
 * Supports multiple operators via mode uniform.
 */
export function addTonemappingStage(
  host: TonemapStageHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  mode: number = TonemapMode.REINHARD,
  exposure: number = 1.0,
  gamma: number = 2.2,
  useShaderF16: boolean = false,
): void {
  if (host._tonemapStage) return;
  const normalizedMode = normalizeTonemapMode(mode);
  const normalizedExposure = normalizeTonemapExposure(exposure);
  // Uniforms: exposure, gamma, mode, whitePoint
  // `whitePoint` defaults to 1.0 to match WebGL's
  // ModifiedReinhardTonemapping `white` uniform (Color.WHITE → (1,1,1));
  // the operator divides by `white` (not white²).
  // Layout: [exposure, gamma, mode, whitePoint, ditherStrength, pad, pad, pad]
  // `ditherStrength` defaults to 0.0, so the tonemap output is unchanged
  // until the caller opts in via `setTonemapDither()`. The three trailing
  // pads keep the UBO 16-byte aligned (32 bytes total).
  const uniforms = new Float32Array([
    normalizedExposure,
    gamma,
    normalizedMode,
    1.0,
    0.0,
    0.0,
    0.0,
    0.0,
  ]);
  // Phase 5 WGF-3: pick the hand-tuned f16 source when the caller has
  // confirmed the device granted `shader-f16`. The f16 variant is
  // binary-compatible with the f32 uniform layout above so the same
  // packer feeds both. If the augmented compile fails on the device
  // (driver bug, missing feature) `_compileStage` falls back to the
  // f32 source under the hood.
  const wgslSource = useShaderF16 ? TonemappingF16WGSL : TonemappingWGSL;
  // HDR fix: stage pipelines must target the intermediate format
  // (rgba16float when HDR, canvasFormat when SDR) because their
  // render passes write to ping-pong textures, not the canvas.
  const stageFormat = host._intermediateFormat || canvasFormat;
  host._tonemapStage = host._compileStage(
    device,
    useShaderF16 ? "Tonemap (f16)" : "Tonemap",
    wgslSource,
    stageFormat,
    uniforms,
    useShaderF16 ? TonemappingWGSL : undefined,
  );
  host._manualExposure = normalizedExposure;
  host._tonemapUploadedExposure = normalizedExposure;
  host._tonemapUniformMode = normalizedMode;
  host._tonemapDitherStrength = 0.0;
}

/**
 * Set the tonemapping operator mode at runtime.
 */
export function setTonemappingModeUniform(
  host: TonemapStageHost,
  mode: number,
): void {
  if (!host._tonemapStage?.uniformBuffer || !host._device) return;
  const normalizedMode = normalizeTonemapMode(mode);
  if (host._tonemapUniformMode === normalizedMode) return;
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    8,
    new Float32Array([normalizedMode]) as Float32Array<ArrayBuffer>,
  );
  host._tonemapUniformMode = normalizedMode;
}

/**
 * Update tonemapping exposure.
 */
export function setTonemappingExposureUniform(
  host: TonemapStageHost,
  exposure: number,
): void {
  const normalizedExposure = normalizeTonemapExposure(exposure);
  host._manualExposure = normalizedExposure;
  if (host._tonemapUploadedExposure === normalizedExposure) return;
  host._writeTonemappingExposure(normalizedExposure);
}

/**
 * Publish an exposure without applying the fixed/manual dirty gate.
 * Auto-exposure calls this with its genuinely changing adapted value.
 */
export function writeTonemappingExposure(
  host: TonemapStageHost,
  exposure: number,
): void {
  if (!host._tonemapStage?.uniformBuffer || !host._device) return;
  const normalizedExposure = normalizeTonemapExposure(exposure);
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    0,
    new Float32Array([normalizedExposure]) as Float32Array<ArrayBuffer>,
  );
  host._tonemapUploadedExposure = normalizedExposure;
}

/**
 * Set the triangular-PDF dither amplitude on the
 * tonemap stage. `strength` is in units of 8-bit LSBs (0 = off / byte-
 * identical, 1 = ±1 LSB peak triangular noise). Writes to the fifth float
 * (byte offset 16) of TonemapUniforms. No-op if the tonemap stage or device
 * is unavailable. Effective in the HDR post-process pipeline (rgba16float
 * intermediates); a documented no-op benefit in the fully-8-bit SDR chain
 * where the scene framebuffer is already quantized before post-process.
 */
export function setTonemapDitherUniform(
  host: TonemapStageHost,
  strength: number,
): void {
  if (!host._tonemapStage?.uniformBuffer || !host._device) return;
  const normalizedStrength = normalizeTonemapDitherStrength(strength);
  if (host._tonemapDitherStrength === normalizedStrength) return;
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    16,
    new Float32Array([normalizedStrength]) as Float32Array<ArrayBuffer>,
  );
  host._tonemapDitherStrength = normalizedStrength;
}

/**
 * The auto-exposure dispatch of `WebGPUPostProcessPipeline.execute` and its
 * feed into the tonemap exposure uniform. `currentView` is the chain's view
 * at this point and `sourceView` the frame's original source; the dispatch
 * compares the two to find the texture it reduces.
 */
export function dispatchAutoExposureToTonemap(
  host: AutoExposureDispatchHost,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  sourceView: GPUTextureView,
): void {
  // 3.5 Auto-exposure: dispatch compute passes BEFORE tonemapping so
  // the averaged luminance is available for the exposure multiplier.
  // The auto-exposure reads the current scene color (HDR when on) and
  // writes a single f32 result. On the next line, we feed that result
  // into the tonemapping uniform so the scene adapts to brightness.
  if (host._autoExposure?.enabled && host._device) {
    // `currentView` points to the scene color texture at this point
    // (post AO/bloom/DoF). We need the actual GPUTexture, not the
    // view. The sourceView's texture is the ping-pong or the scene FB.
    // We reconstruct it from the pipeline's stored references: if
    // currentView === sourceView, the texture is the scene FB; if it's
    // a ping-pong view, it's the ping or pong texture.
    let sceneColorTexture: GPUTexture | null = null;
    if (currentView === sourceView) {
      // Scene framebuffer — the caller owns it; pass via a stored ref.
      sceneColorTexture = host._lastSceneColorTexture ?? null;
    } else if (currentView === host._pingView) {
      sceneColorTexture = host._pingTexture;
    } else if (currentView === host._pongView) {
      sceneColorTexture = host._pongTexture;
    }
    if (sceneColorTexture) {
      host._autoExposure.dispatch(
        encoder,
        sceneColorTexture,
        host._timestampProvider ?? undefined,
      );

      // Feed the averaged luminance into the tonemapping exposure uniform.
      // The tonemapping shader reads `params.exposure` at uniform offset 0.
      // We multiply the user's exposure value by the auto-exposure
      // multiplier so the scene adapts to brightness while preserving the
      // user's manual bias.
      if (host._tonemapStage?.uniformBuffer) {
        const autoMultiplier = host._autoExposure.getExposureMultiplier();
        // Read the current manual exposure from the stored uniform data.
        // The manual exposure was set by setTonemappingExposure() and lives
        // at float offset 0 of the tonemapping uniform buffer. We don't
        // have a CPU-side copy, so we store it separately.
        const manualExposure = host._manualExposure ?? 1.0;
        const adaptedExposure = manualExposure * autoMultiplier;
        host._writeTonemappingExposure(adaptedExposure);
      }
    }
  }
}
