/// <reference types="@webgpu/types" />
/**
 * Screen-space diffuse global illumination (SSILVB visibility-bitmask) pipeline
 * creation, uniform packing, and four-pass execution helpers for
 * `AmbientOcclusionEffect` (`algorithm: "ssgi"`).
 *
 * @module WebGPUAmbientOcclusionSSGI
 */

import SSGIGenerateWGSL from "../../Shaders/WebGPU/PostProcess/SSGIGenerate.js";
import BilateralBlur1DWGSL from "../../Shaders/WebGPU/PostProcess/BilateralBlur1D.js";
import SSGICompositeWGSL from "../../Shaders/WebGPU/PostProcess/SSGIComposite.js";
import {
  makeBindGroupLayout,
  sampler,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type WebGPUBindGroupCache from "./WebGPUBindGroupCache.js";
import {
  createFullscreenPipelineAsync,
  createUniformBuffer,
  executePass,
} from "./WebGPUPostProcessEffects.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

/**
 * Ambient-occlusion algorithm selector.
 *
 *   "hbao" — Horizon-Based AO (legacy default). Discrete horizon-angle
 *            max over N directions. Fast, slightly over-darkens silhouettes.
 *   "gtao" — Ground-Truth AO (Jimenez 2016). Analytic cos-weighted horizon
 *            integral per direction. Matches the reference integral
 *            exactly; modern standard in AAA engines (UE5, Unity HDRP,
 *            Frostbite). ~10-15% more ALU than HBAO for visibly better
 *            silhouettes and grazing-angle response.
 *   "ssgi" — Screen-Space Global Illumination using the SSILVB visibility
 *            bitmask. This opt-in WebGPU path extends GTAO's horizon scan to
 *            produce both a thin-surface-aware AO term and diffuse indirect
 *            color in one pass. The `rgba16float` result passes through a
 *            depth-aware bilateral blur before an additive composite.
 *            Selecting it replaces the HBAO/GTAO generation-and-modulation
 *            chain.
 *
 * References:
 *   - Therrien, Levesque, and Gilet, "Screen Space Indirect Lighting with
 *     Visibility Bitmask" (The Visual Computer 2023, arXiv:2301.11376) — the
 *     visibility-bitmask technique, reimplemented without copied source.
 */
export type AOAlgorithm = "hbao" | "gtao" | "ssgi" | "xegtao";

export interface AmbientOcclusionConfig {
  /** AO algorithm — defaults to "hbao" for backwards compatibility. */
  algorithm?: AOAlgorithm;
  intensity?: number; // AO intensity (default 3.0)
  bias?: number; // Depth bias to avoid self-occlusion (default 0.1)
  lengthCap?: number; // Max sample radius in eye space (default 0.26)
  stepCount?: number; // Radial steps per direction (default 32; legacy 4)
  directionCount?: number; // Sample directions (default 8; legacy 4)
  blurSigma?: number; // Blur sigma (default 2.0)
  ambientOcclusionOnly?: boolean; // Debug: show AO only
  /** Run XeGTAO/SSGI generation & bilateral filtering at half screen resolution. */
  halfResolution?: boolean;

  // The following fields are consumed only by the `"ssgi"` algorithm.
  /** Indirect-bounce brightness multiplier (default 1.0). */
  giIntensity?: number;
  /** SSGI slice count — overrides directionCount for ssgi (default 2). */
  sliceCount?: number;
  /** SSGI radial step count — overrides stepCount for ssgi (default 8). */
  ssgiStepCount?: number;
  /** Screen-space sample reach in pixels (default 32). */
  radiusPixels?: number;
  /** Eye-space radius cap in metres — orbit-view no-op guard (default 500). */
  maxWorldRadius?: number;
  /** Minimum linear thickness in metres (default 1.0). */
  thicknessMin?: number;
  /** Linear thickness fraction of view distance (default 0.005). */
  thicknessK?: number;
  /** HDR firefly luminance clamp (default 7.0). */
  luminanceClamp?: number;
  /** Exponential step distribution factor (default 2.0). */
  expFactor?: number;
  /** SSGI composite AO weight [0,1] (default 1.0). */
  aoWeight?: number;
  /** SSGI debug: 0 composite / 1 AO-only / 2 GI-only / 3 scene (default 0). */
  ssgiDebugMode?: number;
}

export interface SSGIExecutionContext {
  device: GPUDevice;
  bgCache: WebGPUBindGroupCache;
  generateLayout: GPUBindGroupLayout;
  ssgiBlurLayout: GPUBindGroupLayout;
  modulateLayout: GPUBindGroupLayout;
  generatePipeline: GPURenderPipeline;
  blurHPipeline: GPURenderPipeline;
  blurVPipeline: GPURenderPipeline;
  modulatePipeline: GPURenderPipeline;
  generateUniforms: GPUBuffer;
  blurHUniforms: GPUBuffer;
  blurVUniforms: GPUBuffer;
  modulateUniforms: GPUBuffer;
  randomView: GPUTextureView;
  aoRawView: GPUTextureView;
  aoBlurTempView: GPUTextureView;
  aoBlurredView: GPUTextureView;
  outputView: GPUTextureView;
}

export function createSSGIPipelines(
  device: GPUDevice,
  format: GPUTextureFormat,
  generateLayout: GPUBindGroupLayout,
  modulateLayout: GPUBindGroupLayout,
  isCurrentEpoch: () => boolean,
  callbacks: {
    onGenerate: (p: GPURenderPipeline) => void;
    onBlurH: (p: GPURenderPipeline) => void;
    onBlurV: (p: GPURenderPipeline) => void;
    onComposite: (p: GPURenderPipeline) => void;
  },
): GPUBindGroupLayout {
  const interFormat: GPUTextureFormat = "rgba16float";
  const ssgiBlurLayout = makeBindGroupLayout(device, "SSGI-Blur-BGL", [
    texture(0, Stage.FRAGMENT),
    texture(1, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    sampler(2, Stage.FRAGMENT),
    uniformBuffer(3, Stage.FRAGMENT),
  ]);
  createFullscreenPipelineAsync(
    device,
    "SSGI-Generate",
    SSGIGenerateWGSL,
    interFormat,
    generateLayout,
    (p) => {
      if (isCurrentEpoch()) {
        callbacks.onGenerate(p);
      }
    },
  );
  createFullscreenPipelineAsync(
    device,
    "SSGI-BlurH",
    BilateralBlur1DWGSL,
    interFormat,
    ssgiBlurLayout,
    (p) => {
      if (isCurrentEpoch()) {
        callbacks.onBlurH(p);
      }
    },
  );
  createFullscreenPipelineAsync(
    device,
    "SSGI-BlurV",
    BilateralBlur1DWGSL,
    interFormat,
    ssgiBlurLayout,
    (p) => {
      if (isCurrentEpoch()) {
        callbacks.onBlurV(p);
      }
    },
  );
  createFullscreenPipelineAsync(
    device,
    "SSGI-Composite",
    SSGICompositeWGSL,
    format,
    modulateLayout,
    (p) => {
      if (isCurrentEpoch()) {
        callbacks.onComposite(p);
      }
    },
  );
  return ssgiBlurLayout;
}

export function createSSGIUniforms(
  device: GPUDevice,
  cfg: Required<AmbientOcclusionConfig>,
  width: number,
  height: number,
  near: number,
  far: number,
  logActive: number,
  altitudeFade: number,
  frameCounter: number,
): {
  generateUniforms: GPUBuffer;
  blurHUniforms: GPUBuffer;
  blurVUniforms: GPUBuffer;
  modulateUniforms: GPUBuffer;
} {
  const generateUniforms = createUniformBuffer(
    device,
    "SSGI-Generate-UB",
    new Float32Array([
      cfg.intensity,
      cfg.bias,
      altitudeFade,
      cfg.ssgiStepCount,
      cfg.sliceCount,
      1.0 / width,
      1.0 / height,
      4.0,
      near,
      far,
      logActive,
      0.0,
      cfg.giIntensity,
      cfg.luminanceClamp,
      cfg.thicknessMin,
      cfg.thicknessK,
      cfg.radiusPixels,
      cfg.maxWorldRadius,
      frameCounter,
      cfg.expFactor,
    ]),
  );
  const depthTol = 0.01;
  const blurHUniforms = createUniformBuffer(
    device,
    "SSGI-BlurH-UB",
    new Float32Array([
      1.0,
      0.0,
      cfg.blurSigma,
      2.0,
      1.0 / width,
      1.0 / height,
      depthTol,
      0.0,
      near,
      far,
      logActive,
      0.0,
    ]),
  );
  const blurVUniforms = createUniformBuffer(
    device,
    "SSGI-BlurV-UB",
    new Float32Array([
      0.0,
      1.0,
      cfg.blurSigma,
      2.0,
      1.0 / width,
      1.0 / height,
      depthTol,
      0.0,
      near,
      far,
      logActive,
      0.0,
    ]),
  );
  const modulateUniforms = createUniformBuffer(
    device,
    "SSGI-Composite-UB",
    new Float32Array([cfg.ssgiDebugMode, cfg.aoWeight, 0.0, 0.0]),
  );
  return {
    generateUniforms,
    blurHUniforms,
    blurVUniforms,
    modulateUniforms,
  };
}

export function executeSSGIChain(
  ctx: SSGIExecutionContext,
  encoder: GPUCommandEncoder,
  sourceView: GPUTextureView,
  depthView: GPUTextureView,
  linearSampler: GPUSampler,
  timestampProvider?: WebGPUPassTimestampProvider,
): GPUTextureView {
  const genBG = ctx.bgCache.getOrCreate(
    ctx.device,
    "SSGI-Generate-BG",
    ctx.generateLayout,
    [
      { binding: 0, resource: depthView },
      { binding: 1, resource: ctx.randomView },
      { binding: 2, resource: linearSampler },
      { binding: 3, resource: { buffer: ctx.generateUniforms } },
      { binding: 4, resource: sourceView },
    ],
  );
  executePass(
    encoder,
    "SSGI-Generate",
    ctx.generatePipeline,
    genBG,
    ctx.aoRawView,
    timestampProvider,
  );

  const blurHBG = ctx.bgCache.getOrCreate(
    ctx.device,
    "SSGI-BlurH-BG",
    ctx.ssgiBlurLayout,
    [
      { binding: 0, resource: ctx.aoRawView },
      { binding: 1, resource: depthView },
      { binding: 2, resource: linearSampler },
      { binding: 3, resource: { buffer: ctx.blurHUniforms } },
    ],
  );
  executePass(
    encoder,
    "SSGI-BlurH",
    ctx.blurHPipeline,
    blurHBG,
    ctx.aoBlurTempView,
    timestampProvider,
  );

  const blurVBG = ctx.bgCache.getOrCreate(
    ctx.device,
    "SSGI-BlurV-BG",
    ctx.ssgiBlurLayout,
    [
      { binding: 0, resource: ctx.aoBlurTempView },
      { binding: 1, resource: depthView },
      { binding: 2, resource: linearSampler },
      { binding: 3, resource: { buffer: ctx.blurVUniforms } },
    ],
  );
  executePass(
    encoder,
    "SSGI-BlurV",
    ctx.blurVPipeline,
    blurVBG,
    ctx.aoBlurredView,
    timestampProvider,
  );

  const compBG = ctx.bgCache.getOrCreate(
    ctx.device,
    "SSGI-Composite-BG",
    ctx.modulateLayout,
    [
      { binding: 0, resource: sourceView },
      { binding: 1, resource: ctx.aoBlurredView },
      { binding: 2, resource: linearSampler },
      { binding: 3, resource: { buffer: ctx.modulateUniforms } },
    ],
  );
  executePass(
    encoder,
    "SSGI-Composite",
    ctx.modulatePipeline,
    compBG,
    ctx.outputView,
    timestampProvider,
  );

  return ctx.outputView;
}

export default executeSSGIChain;
