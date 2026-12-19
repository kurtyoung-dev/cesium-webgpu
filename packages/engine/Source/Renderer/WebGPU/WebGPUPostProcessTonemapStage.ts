/// <reference types="@webgpu/types" />
/**
 * The tonemapping stage of the WebGPU post-process pipeline: its uniform
 * layout and creation, the runtime writes of its mode, exposure and dither,
 * and the auto-exposure dispatch that feeds the exposure uniform.
 *
 * @module WebGPUPostProcessTonemapStage
 */

import TonemappingWGSL from "../../Shaders/WebGPU/PostProcess/Tonemapping.js";
import { resolvePostProcessF16Source } from "./WebGPUPostProcessF16Templates.js";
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
  _tonemapPurkinjeStrength?: number;
  _tonemapScotopicTintStrength?: number;
  _tonemapPreExposureInvScale?: number;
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
  const wgslSource = resolvePostProcessF16Source(TonemappingWGSL, useShaderF16);
  const f32FallbackSource = useShaderF16
    ? resolvePostProcessF16Source(TonemappingWGSL, false)
    : undefined;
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
    f32FallbackSource,
  );
  host._manualExposure = normalizedExposure;
  host._tonemapUploadedExposure = normalizedExposure;
  host._tonemapUniformMode = normalizedMode;
  host._tonemapDitherStrength = 0.0;
  host._tonemapPurkinjeStrength = 0.0;
  host._tonemapScotopicTintStrength = 0.0;
  host._tonemapPreExposureInvScale = 0.0;
}

/**
 * Set the tonemapping operator mode at runtime.
 */
const scratchTonemapF1 = new Float32Array(1);
const scratchTonemapF2 = new Float32Array(2);

export function setTonemappingModeUniform(
  host: TonemapStageHost,
  mode: number,
): void {
  if (!host._tonemapStage?.uniformBuffer || !host._device) return;
  const normalizedMode = normalizeTonemapMode(mode);
  if (host._tonemapUniformMode === normalizedMode) return;
  scratchTonemapF1[0] = normalizedMode;
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    8,
    scratchTonemapF1 as Float32Array<ArrayBuffer>,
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
  scratchTonemapF1[0] = normalizedExposure;
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    0,
    scratchTonemapF1 as Float32Array<ArrayBuffer>,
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
  scratchTonemapF1[0] = normalizedStrength;
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    16,
    scratchTonemapF1 as Float32Array<ArrayBuffer>,
  );
  host._tonemapDitherStrength = normalizedStrength;
}

/**
 * Set mesopic Purkinje rod-cone shift strength (`[0, 1]`, byte offset 20) and
 * scotopic tint strength (`[0, 1]`, byte offset 24) on the tonemap stage.
 * Zero-work gated when unchanged.
 */
export function setTonemapPurkinjeUniform(
  host: TonemapStageHost,
  purkinjeStrength: number,
  scotopicTintStrength: number = 0.65,
): void {
  if (!host._tonemapStage?.uniformBuffer || !host._device) {
    return;
  }
  const normStrength =
    Number.isFinite(purkinjeStrength) && purkinjeStrength > 0.0
      ? Math.fround(Math.min(purkinjeStrength, 1.0))
      : 0.0;
  const normTint =
    normStrength > 0.0 &&
    Number.isFinite(scotopicTintStrength) &&
    scotopicTintStrength > 0.0
      ? Math.fround(Math.min(scotopicTintStrength, 1.0))
      : 0.0;
  if (
    (host._tonemapPurkinjeStrength ?? 0.0) === normStrength &&
    (host._tonemapScotopicTintStrength ?? 0.0) === normTint
  ) {
    return;
  }
  scratchTonemapF2[0] = normStrength;
  scratchTonemapF2[1] = normTint;
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    20,
    scratchTonemapF2 as Float32Array<ArrayBuffer>,
  );
  host._tonemapPurkinjeStrength = normStrength;
  host._tonemapScotopicTintStrength = normTint;
}

/**
 * Set whole-stop `f16` pre-exposure inverse scale (`2^-P`, byte offset 28) on
 * the tonemap stage. `0.0` or `1.0` leaves the linear scene radiance unchanged.
 */
export function setTonemapPreExposureInvScaleUniform(
  host: TonemapStageHost,
  invScale: number,
): void {
  if (!host._tonemapStage?.uniformBuffer || !host._device) {
    return;
  }
  const normInv =
    Number.isFinite(invScale) && invScale > 0.0 && invScale !== 1.0
      ? Math.fround(invScale)
      : 0.0;
  if ((host._tonemapPreExposureInvScale ?? 0.0) === normInv) {
    return;
  }
  scratchTonemapF1[0] = normInv;
  host._device.queue.writeBuffer(
    host._tonemapStage.uniformBuffer,
    28,
    scratchTonemapF1 as Float32Array<ArrayBuffer>,
  );
  host._tonemapPreExposureInvScale = normInv;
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
    // When `currentView` is still the untouched scene source view and the
    // caller supplied `_lastSceneColorTexture`, reduce that texture's memoized
    // view; otherwise (including after AO, Bloom, DoF, GodRay, or
    // AerialPerspective, which output their own internal `GPUTextureView`)
    // reduce `currentView` directly so upstream HDR effects never disable
    // auto-exposure adaptation.
    const tsProvider = host._timestampProvider ?? undefined;
    if (currentView === sourceView && host._lastSceneColorTexture) {
      host._autoExposure.dispatch(
        encoder,
        host._lastSceneColorTexture,
        tsProvider,
      );
    } else {
      host._autoExposure.dispatchView(encoder, currentView, tsProvider);
    }

    // Feed the averaged luminance into the tonemapping exposure uniform.
    // The tonemapping shader reads `params.exposure` at uniform offset 0.
    // We multiply the user's exposure value by the auto-exposure
    // multiplier so the scene adapts to brightness while preserving the
    // user's manual bias.
    if (host._tonemapStage?.uniformBuffer) {
      const autoMultiplier = host._autoExposure.getExposureMultiplier();
      const manualExposure = host._manualExposure ?? 1.0;
      const adaptedExposure = manualExposure * autoMultiplier;
      host._writeTonemappingExposure(adaptedExposure);
    }
  }
}
