/// <reference types="@webgpu/types" />
/**
 * WebGPU Post-Processing Pipeline
 *
 * Manages a chain of fullscreen post-processing effects. Each stage reads
 * from a source texture and writes to a destination texture (ping-pong pattern).
 *
 * Pipeline execution order:
 * 0. Aerial Perspective (per-pixel atmosphere, depth-gated)
 * 1. Ambient Occlusion (complex multi-pass effect)
 * 2. Bloom + GodRays (complex multi-pass effects)
 * 3. Depth of Field (complex multi-pass effect, depth-gated)
 * 3.5 AutoExposure (compute, feeds Tonemap exposure uniform)
 * 3.7 HeatShimmer + ColdOptics (single-pass overlays, linear/HDR domain)
 * 4. TAA — runs in the linear/HDR domain, before Tonemap. `TAA.wgsl`'s
 *    resolve applies its own reversible tonemap weighting, `tonemapWeight` =
 *    c/(1+luma), the Karis anti-firefly map from [0,∞) to [0,1), before the
 *    neighbourhood-AABB clamp and blend, then `inverseTonemapWeight` =
 *    c/(1-luma) to recover HDR. That weighting is well defined only for
 *    linear input: on already-tonemapped SDR the inverse divides by (1-luma),
 *    which approaches zero and then goes negative as highlights approach
 *    luma = 1, yielding Inf or NaN. The clamp therefore lives in
 *    tonemap-weight space rather than raw HDR, which is why its constants —
 *    3×3 AABB, 0.1 blend, 0.13 normal divergence, 0.1 motion-length gate —
 *    suit linear input as they stand. Resolving after the tonemap would also
 *    double-apply a tone curve and clamp highlights in the 8/16-bit history
 *    that the tonemapper had not yet rolled off. History buffers accordingly
 *    use `_intermediateFormat`, rgba16float under HDR; see addTAA.
 * 5. Tonemapping / HDR (single-pass, mode-selectable operator)
 * 6. User WGSL stages + intercepted library builtins. These run POST-tonemap
 *    to match WebGL's `PostProcessStageCollection.execute()`, which runs the
 *    stages added through `scene.postProcessStages.add(...)` on the tonemapped
 *    SDR output, before FXAA. Under HDR canvas output the tonemap stage is
 *    bypassed and these stages see linear HDR; that mode has no WebGL
 *    counterpart.
 * 7. ColorGrading (single-pass LUT)
 * 8. Custom stages (user-added via addCustomStage)
 * 9. FXAA (single-pass anti-aliasing, always last)
 *
 * Architecture:
 * - Two ping-pong textures (A, B) alternate as source/destination
 * - Complex effects (Bloom, AO, DoF) manage their own intermediate textures
 *   via WebGPUPostProcessEffects.ts
 * - The final stage writes to the canvas (or Scene framebuffer)
 *
 * Tonemapping modes (set via setTonemappingMode):
 *   0 = Reinhard, 1 = ACES Filmic, 2 = Uncharted 2 Filmic,
 *   3 = Modified Reinhard (with white point), 4 = PBR Neutral
 *
 * @private
 */

import { TonemapMode } from "./WebGPUPostProcessTonemapMode.js";
import type { IdentityBlitColorModeValue } from "./WebGPUPostProcessFormatPipelines.js";
import {
  addTonemappingStage,
  setTonemapDitherUniform,
  setTonemappingExposureUniform,
  setTonemappingModeUniform,
  setTonemapPreExposureInvScaleUniform,
  setTonemapPurkinjeUniform,
  writeTonemappingExposure,
} from "./WebGPUPostProcessTonemapStage.js";
import {
  addColorGradingStage,
  addFXAAStage,
  compileSinglePassStage,
  executeIdentityBlit,
  executeSinglePassStage,
  packColorGradingUniforms,
  setColorGradingStageScalar,
  setSinglePassHDROutputMode,
  updateColorGradingStageUniforms,
  updateSinglePassStageUniforms,
  type ColorGradingConfig,
  type CompiledStage,
  type PostProcessStageDesc,
} from "./WebGPUPostProcessSinglePassStages.js";
import {
  clearLibraryStageList,
  clearUserWGSLStageList,
  registerAerialPerspective,
  registerAmbientOcclusion,
  registerAutoExposure,
  registerBloom,
  registerColdOptics,
  registerCustomStage,
  registerDepthOfField,
  registerGodRay,
  registerHeatShimmer,
  registerLibraryStage,
  registerMotionBlur,
  registerSunBloom,
  registerSunHalo,
  registerTAA,
  registerUserWGSLStage,
  setSunBloomEffectFrameState,
  setSunHaloEffectFrameState,
  syncRegisteredLibraryStage,
} from "./WebGPUPostProcessEffectRegistration.js";
import {
  executeDisplayTail,
  executeLinearChain,
} from "./WebGPUPostProcessFrameChain.js";
import { hasActiveRealismStages } from "./WebGPUPostProcessRealismChain.js";
import {
  destroyPipeline,
  destroyPipelineTextures,
  followCanvasFormat,
  initializePipeline,
  resizePipeline,
} from "./WebGPUPostProcessLifecycle.js";
import {
  WebGPUPostProcessFrameGraph,
  type PostProcessFrameGraphStats,
} from "./WebGPUPostProcessFrameGraph.js";
import {
  type BloomEffect,
  type BloomConfig,
  type AmbientOcclusionEffect,
  type AmbientOcclusionConfig,
  type DepthOfFieldEffect,
  type DepthOfFieldConfig,
} from "./WebGPUPostProcessEffects.js";
import type { WebGPUTAAEffect } from "./WebGPUTAAEffect.js";
import type { WebGPUMotionBlurEffect } from "./WebGPUMotionBlurEffect.js";
import type { WebGPUUserPostProcessStage } from "./WebGPUUserPostProcessStage.js";
import type { WebGPULibraryPostProcessStage } from "./WebGPULibraryPostProcessStage.js";
import type { GodRayEffect, GodRayConfig } from "./WebGPUGodRayEffect.js";
import type {
  SunHaloEffect,
  SunHaloFrameState,
} from "./WebGPUSunHaloEffect.js";
import type {
  SunBloomEffect,
  SunBloomFrameState,
} from "./WebGPUSunBloomEffect.js";
import type {
  HeatShimmerEffect,
  HeatShimmerConfig,
} from "./WebGPUHeatShimmerEffect.js";
import type {
  ColdOpticsEffect,
  ColdOpticsConfig,
} from "./WebGPUColdOpticsEffect.js";
import type {
  AerialPerspectiveEffect,
  AerialPerspectiveConfig,
} from "./WebGPUAerialPerspectiveEffect.js";
import type {
  WebGPUAutoExposure,
  AutoExposureConfig,
} from "./WebGPUAutoExposure.js";
// Bind-group cache stats surfaced through
// `WebGPUContext.getRendererStatistics()` and `CesiumDebug.cacheStats()`.
import type { BindGroupCacheStats } from "./WebGPUBindGroupCache.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

// Re-export effect configs for consumers
export type {
  BloomConfig,
  AmbientOcclusionConfig,
  DepthOfFieldConfig,
  AutoExposureConfig,
  AerialPerspectiveConfig,
  HeatShimmerConfig,
  ColdOpticsConfig,
};

// The tone-mapping mode, the colour-grading packer and the stage types are
// defined beside the code that uses them and re-exported for consumers.
export { TonemapMode, packColorGradingUniforms };
export type { ColorGradingConfig, PostProcessStageDesc };

export class WebGPUPostProcessPipeline {
  readonly _timestampProvider: WebGPUPassTimestampProvider | null;
  _device: GPUDevice | null = null;
  _width = 0;
  _height = 0;
  _initialized = false;
  _canvasFormat: GPUTextureFormat = "bgra8unorm";
  _hdr = false;
  // The format used by ping-pong textures. Matches canvasFormat in SDR
  // mode, switches to rgba16float in HDR mode so the full dynamic range
  // survives through the post-process chain. Stage pipelines MUST target
  // this format (not canvasFormat) for their fragment output.
  _intermediateFormat: GPUTextureFormat = "bgra8unorm";

  // Ping-pong textures for single-pass stage chaining
  _pingTexture: GPUTexture | null = null;
  _pongTexture: GPUTexture | null = null;
  _pingView: GPUTextureView | null = null;
  _pongView: GPUTextureView | null = null;
  _frameGraph: WebGPUPostProcessFrameGraph = new WebGPUPostProcessFrameGraph();
  // Display-tail fusion: when true, the last display stage writes straight to
  // the canvas and the final blit is skipped. Set from the context's
  // `fuseDisplayTail` option when the pipeline is created.
  _fuseDisplayTail = false;

  // Shared sampler
  _sampler: GPUSampler | null = null;

  // Dedicated identity-blit pipeline
  // Always available after initialize(). Used to copy the scene
  // framebuffer to the canvas swap chain when zero post-process effects
  // are enabled. This is the ONLY path that makes rendered content
  // visible on WebGPU — without it the canvas stays black.
  _identityPipeline: GPURenderPipeline | null = null;
  _identityBGL: GPUBindGroupLayout | null = null;
  _identityFormat: GPUTextureFormat = "bgra8unorm";
  _identityColorMode: IdentityBlitColorModeValue = 0;
  _identityPipelineByMode: Map<IdentityBlitColorModeValue, GPURenderPipeline> =
    new Map();
  // Cached BG for `_executeCopyStage` — stable as long as the source
  // view reference matches the one we built the BG with. Identical
  // pattern to `CompiledStage.cachedBindGroup`; see that comment.
  _identityCachedBindGroup: GPUBindGroup | null = null;
  _identityCachedSourceView: GPUTextureView | null = null;

  // Built-in single-pass stages
  _tonemapStage: CompiledStage | null = null;
  // Phase 4 — color grading single-pass stage. Inserted between
  // tonemapping and FXAA in the execute chain so it operates on SDR
  // color (already tonemapped) and the FXAA pass smooths any
  // contrast-boosted edges.
  _colorGradingStage: CompiledStage | null = null;
  _fxaaStage: CompiledStage | null = null;
  _customStages: CompiledStage[] = [];

  // Complex multi-pass effects
  _bloomEffect: BloomEffect | null = null;
  // Screen-space solar veiling glare.
  _sunHaloEffect: SunHaloEffect | null = null;
  _sunBloomEffect: SunBloomEffect | null = null;
  _aoEffect: AmbientOcclusionEffect | null = null;
  _dofEffect: DepthOfFieldEffect | null = null;
  _taaEffect: WebGPUTAAEffect | null = null;
  // Velocity-buffer motion blur, opt-in through `scene.motionBlur` and off by
  // default. Runs after TAA, so it blurs the resolved colour, but before
  // tonemap, reusing the same MRT velocity view, depth, and current/previous
  // relative-to-eye view-projection that TAA consumes. Sized and formatted
  // against `_intermediateFormat`, so the recreate-reset block drops it.
  _motionBlurEffect: WebGPUMotionBlurEffect | null = null;
  // User-supplied WGSL fragment-shader stages added through
  // `Scene.postProcessStages.add()`, run as a chain after the built-in stages
  // so user effects operate on the post-bloom/AO/DoF output.
  _userStages: WebGPUUserPostProcessStage[] = [];
  // Intercepted PostProcessStageLibrary built-ins: WGSL twins of the named
  // GLSL library stages. Built by the configure pass's user-stage scan
  // alongside `_userStages`; their enabled flag and uniforms are synced each
  // frame through `syncLibraryStage`.
  _libraryStages: WebGPULibraryPostProcessStage[] = [];
  // GodRay (volumetric light scattering) post-process. Activated through
  // `addGodRay` and the configure-pipeline sync; the per-frame sun screen UV
  // arrives through `setSunScreenUV` from the scene-level configure pass.
  _godRayEffect: GodRayEffect | null = null;
  // HeatShimmer, an animated screen-space UV warp. Activated through
  // `addHeatShimmer` and the configure-pipeline sync; the per-frame
  // elapsed-seconds clock and intensity are pushed by the scene-level
  // configure pass. Sized and formatted against the HDR-aware intermediate
  // format, so the recreate-reset block drops it.
  _heatShimmerEffect: HeatShimmerEffect | null = null;
  // ColdOptics, the 22-degree ice-crystal halo and sun-dog sky overlay.
  // Activated through `addColdOptics` and the configure-pipeline sync; the
  // per-frame camera, sun and inverse-matrix uniforms are pushed by the
  // scene-level configure pass. Sized and formatted against the HDR-aware
  // intermediate format, so the recreate-reset block drops it.
  _coldOpticsEffect: ColdOpticsEffect | null = null;
  // Unified per-pixel atmosphere. Runs first in the depth-dependent chain,
  // ahead of AO and bloom, so the haze participates in bloom and tonemap, the
  // way WebGL applies the ground atmosphere in the globe fragment shader
  // before post-process. The per-frame camera, sun and atmosphere uniforms and
  // the transmittance LUT view are pushed by the configure pass.
  _aerialPerspectiveEffect: AerialPerspectiveEffect | null = null;
  // HDR auto-exposure: compute-based luminance reduction that feeds
  // the tonemapping stage's exposure multiplier. Dispatched before
  // tonemapping in the execute chain.
  _autoExposure: WebGPUAutoExposure | null = null;
  // The scene color texture from the most recent execute() call, stored
  // so auto-exposure can dispatch against it when the current view is
  // still the unmodified source.
  _lastSceneColorTexture: GPUTexture | null = null;
  // Manual exposure value set by the user via setTonemappingExposure().
  // Stored separately so auto-exposure can multiply against it without
  // losing the user's bias.
  _manualExposure: number = 1.0;
  // Last value actually resident in the GPU tonemap slot. Auto exposure writes
  // an adapted value into the same slot, so the fixed setter must compare
  // against this value rather than only against the user's manual preference.
  _tonemapUploadedExposure: number = 1.0;
  // The values actually resident in the tonemap uniform buffer. The configure
  // pass calls the setters every frame, so these guards keep an unchanged mode
  // and a default-off dither at zero allocations and zero queue writes.
  _tonemapUniformMode: number = TonemapMode.REINHARD;
  _tonemapDitherStrength: number = 0.0;
  _tonemapPurkinjeStrength: number = 0.0;
  _tonemapScotopicTintStrength: number = 0.0;
  _tonemapPreExposureInvScale: number = 0.0;
  _colorGradingOklab: boolean = false;

  // When the canvas is configured for extended-dynamic-range output,
  // tonemapping is skipped so the swap chain receives the raw HDR signal.
  // ColorGrading and FXAA still run, switched into HDR-aware math by an
  // `hdrMode` uniform that puts them in a Reinhard-compressed working space;
  // see the ColorGrading.wgsl and FXAA.wgsl headers. Their SDR-tuned pivots
  // and thresholds misbehave on an unbounded signal, which is what that
  // working space exists to avoid. False, the default, leaves the SDR path
  // bit-for-bit unchanged. Driven per frame by
  // `WebGPUPostProcessStageCollection.update()`.
  _hdrOutputMode = false;

  _isDestroyed = false;

  // True when the object handed to the constructor, which is the WebGPU
  // context in the scene renderer, was created with `pruneFrustumSliceWork`.
  // Only then may an enabled but inert sun stage stop holding the chain.
  private readonly _pruneInertSunStages: boolean;

  constructor(timestampProvider?: WebGPUPassTimestampProvider) {
    this._timestampProvider = timestampProvider ?? null;
    this._pruneInertSunStages =
      (
        timestampProvider as
          { _options?: { pruneFrustumSliceWork?: boolean } } | undefined
      )?._options?.pruneFrustumSliceWork === true;
  }

  /**
   * Whether any post-processing stages or effects are enabled.
   */
  get hasActiveStages(): boolean {
    // The halo alone must be able to keep the chain alive: on a default scene
    // with no other effect enabled it is the only stage between the scene
    // framebuffer and the canvas that draws anything.
    if (this._sunHaloEffect?.enabled) return true;
    if (this._sunBloomEffect?.enabled) return true;
    return this._hasNonSunActiveStages;
  }

  /**
   * The answer the identity-blit decision and the renderer's chain bypass
   * read. It equals `hasActiveStages` unless the context was created with
   * `pruneFrustumSliceWork`; with that option an enabled sun stage counts
   * only while it would draw something.
   */
  get hasNonInertActiveStages(): boolean {
    if (!this._pruneInertSunStages) {
      return this.hasActiveStages;
    }
    if (this._sunHaloEffect?.enabled && !this._sunHaloEffect.inert) {
      return true;
    }
    if (this._sunBloomEffect?.enabled && !this._sunBloomEffect.inert) {
      return true;
    }
    return this._hasNonSunActiveStages;
  }

  private get _hasNonSunActiveStages(): boolean {
    if (this._tonemapStage?.enabled) return true;
    if (this._colorGradingStage?.enabled) return true;
    if (this._fxaaStage?.enabled) return true;
    if (this._taaEffect?.enabled) return true;
    if (this._motionBlurEffect?.enabled) return true;
    if (this._bloomEffect?.enabled) return true;
    if (this._aoEffect?.enabled) return true;
    if (this._dofEffect?.enabled) return true;
    if (this._godRayEffect?.enabled) return true;
    if (this._heatShimmerEffect?.enabled) return true;
    if (this._coldOpticsEffect?.enabled) return true;
    if (this._aerialPerspectiveEffect?.enabled) return true;
    // User-supplied WGSL stages.
    if (this._userStages.some((s) => s.enabled)) return true;
    // Intercepted library built-ins.
    if (this._libraryStages.some((s) => s.enabled)) return true;
    return (
      this._customStages.some((s) => s.enabled) || hasActiveRealismStages(this)
    );
  }

  get bloomEffect(): BloomEffect | null {
    return this._bloomEffect;
  }

  get sunHaloEffect(): SunHaloEffect | null {
    return this._sunHaloEffect;
  }

  get sunBloomEffect(): SunBloomEffect | null {
    return this._sunBloomEffect;
  }

  get ambientOcclusionEffect(): AmbientOcclusionEffect | null {
    return this._aoEffect;
  }

  get autoExposure(): WebGPUAutoExposure | null {
    return this._autoExposure;
  }

  /**
   * Aggregate the per-effect `WebGPUBindGroupCache` counters — hits, misses
   * and hit rate — for the context debug surface, with `null` for an effect
   * that has not been added to the pipeline. A pure read: the caches already
   * pay for this bookkeeping on their normal lookup path.
   */
  getBindGroupCacheStats(): {
    bloom: BindGroupCacheStats | null;
    ambientOcclusion: BindGroupCacheStats | null;
    autoExposure: BindGroupCacheStats | null;
  } {
    return {
      bloom: this._bloomEffect?.getBindGroupCacheStats() ?? null,
      ambientOcclusion: this._aoEffect?.getBindGroupCacheStats() ?? null,
      autoExposure: this._autoExposure?.getBindGroupCacheStats() ?? null,
    };
  }

  /** Declarative render-graph and 5-axis transient pool diagnostics. */
  getFrameGraphStats(): PostProcessFrameGraphStats {
    this._frameGraph ??= new WebGPUPostProcessFrameGraph();
    return this._frameGraph.getStats();
  }

  get depthOfFieldEffect(): DepthOfFieldEffect | null {
    return this._dofEffect;
  }

  /** GodRay effect, or null if it has not been added. */
  get godRayEffect(): GodRayEffect | null {
    return this._godRayEffect;
  }

  /**
   * HeatShimmer effect, or null if it has not been added. The configure pass
   * uses this to push the per-frame elapsed-seconds clock and intensity.
   */
  get heatShimmerEffect(): HeatShimmerEffect | null {
    return this._heatShimmerEffect;
  }

  /**
   * ColdOptics effect, or null if it has not been added. The configure pass
   * uses this to push the per-frame camera, sun and inverse-matrix uniforms.
   */
  get coldOpticsEffect(): ColdOpticsEffect | null {
    return this._coldOpticsEffect;
  }

  /**
   * Unified aerial-perspective atmosphere effect, or null if it has not been
   * added. The configure pass uses this to push the per-frame camera, sun and
   * atmosphere uniforms and the transmittance LUT view.
   */
  get aerialPerspectiveEffect(): AerialPerspectiveEffect | null {
    return this._aerialPerspectiveEffect;
  }

  // ================================================================
  //  Initialization
  // ================================================================

  /** Initialize the pipeline with device and viewport: {@link initializePipeline}. */
  initialize(
    device: GPUDevice,
    width: number,
    height: number,
    canvasFormat: GPUTextureFormat,
    highDynamicRange: boolean = false,
  ): void {
    initializePipeline(
      this,
      device,
      width,
      height,
      canvasFormat,
      highDynamicRange,
    );
  }

  // ================================================================
  //  Built-in stages: Tonemapping
  // ================================================================

  /** Add the built-in tonemapping stage: {@link addTonemappingStage}. */
  addTonemapping(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    mode: number = TonemapMode.REINHARD,
    exposure: number = 1.0,
    gamma: number = 2.2,
    useShaderF16: boolean = false,
  ): void {
    addTonemappingStage(
      this,
      device,
      canvasFormat,
      mode,
      exposure,
      gamma,
      useShaderF16,
    );
  }

  /** Set the tonemapping operator mode at runtime: {@link setTonemappingModeUniform}. */
  setTonemappingMode(mode: number): void {
    setTonemappingModeUniform(this, mode);
  }

  /** Update tonemapping exposure: {@link setTonemappingExposureUniform}. */
  setTonemappingExposure(exposure: number): void {
    setTonemappingExposureUniform(this, exposure);
  }

  /** Publish an exposure without the fixed dirty gate: {@link writeTonemappingExposure}. */
  _writeTonemappingExposure(exposure: number): void {
    writeTonemappingExposure(this, exposure);
  }

  /** Set the tonemap stage's dither amplitude: {@link setTonemapDitherUniform}. */
  setTonemapDither(strength: number): void {
    setTonemapDitherUniform(this, strength);
  }

  /** Set mesopic Purkinje rod-cone shift dials on the tonemap stage. */
  setTonemapPurkinje(
    purkinjeStrength: number,
    scotopicTintStrength: number = 0.65,
  ): void {
    setTonemapPurkinjeUniform(this, purkinjeStrength, scotopicTintStrength);
  }

  /** Set whole-stop `f16` pre-exposure inverse scale (`2^-P`) on tonemap. */
  setTonemapPreExposureInvScale(invScale: number): void {
    setTonemapPreExposureInvScaleUniform(this, invScale);
  }

  // ================================================================
  //  Built-in stages: Color Grading (Phase 4)
  // ================================================================

  /** Add the built-in color grading stage: {@link addColorGradingStage}. */
  addColorGrading(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: ColorGradingConfig,
    useShaderF16: boolean = false,
  ): void {
    addColorGradingStage(this, device, canvasFormat, config, useShaderF16);
  }

  /** Replace the full color grading uniform block: {@link updateColorGradingStageUniforms}. */
  updateColorGradingUniforms(config: ColorGradingConfig): void {
    updateColorGradingStageUniforms(this, config);
  }

  /** Set one color grading scalar by index: {@link setColorGradingStageScalar}. */
  setColorGradingScalar(fieldIndex: number, value: number): void {
    setColorGradingStageScalar(this, fieldIndex, value);
  }

  // ================================================================
  //  Built-in stages: FXAA
  // ================================================================

  /** Add the built-in FXAA stage: {@link addFXAAStage}. */
  addFXAA(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    useShaderF16: boolean = false,
  ): void {
    addFXAAStage(this, device, canvasFormat, useShaderF16);
  }

  // ================================================================
  //  Built-in stages: TAA
  // ================================================================

  /** Add Temporal Anti-Aliasing: {@link registerTAA}. */
  addTAA(device: GPUDevice, canvasFormat: GPUTextureFormat): void {
    registerTAA(this, device, canvasFormat);
  }

  get taaEffect(): WebGPUTAAEffect | null {
    return this._taaEffect;
  }

  // ================================================================
  //  Built-in stages: Motion Blur
  // ================================================================

  /** Add velocity-buffer motion blur: {@link registerMotionBlur}. */
  addMotionBlur(device: GPUDevice, canvasFormat: GPUTextureFormat): void {
    registerMotionBlur(this, device, canvasFormat);
  }

  get motionBlurEffect(): WebGPUMotionBlurEffect | null {
    return this._motionBlurEffect;
  }

  // ================================================================
  //  Built-in stages: Auto-Exposure (HDR parity with WebGL)
  // ================================================================

  /** Add GPU compute auto-exposure: {@link registerAutoExposure}. */
  addAutoExposure(
    device: GPUDevice,
    config?: AutoExposureConfig,
    computePipelineCache:
      | import("./WebGPUComputePipelineCache.js").WebGPUComputePipelineCache
      | null = null,
  ): void {
    registerAutoExposure(this, device, config, computePipelineCache);
  }

  /**
   * Enable or disable auto-exposure at runtime.
   */
  set autoExposureEnabled(value: boolean) {
    if (this._autoExposure) {
      this._autoExposure.enabled = value;
    }
  }

  get autoExposureEnabled(): boolean {
    return this._autoExposure?.enabled ?? false;
  }

  // ================================================================
  //  Complex multi-pass effects
  // ================================================================

  /** Add the bloom effect: {@link registerBloom}. */
  addBloom(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: BloomConfig,
    useShaderF16: boolean = false,
  ): void {
    registerBloom(this, device, canvasFormat, config, useShaderF16);
  }

  /** Add the screen-space solar halo: {@link registerSunHalo}. */
  addSunHalo(device: GPUDevice, canvasFormat: GPUTextureFormat): void {
    registerSunHalo(this, device, canvasFormat);
  }

  /** Push this frame's halo state: {@link setSunHaloEffectFrameState}. */
  setSunHaloFrameState(state: SunHaloFrameState): void {
    setSunHaloEffectFrameState(this, state);
  }

  /** Add the sun bright-pass glow: {@link registerSunBloom}. */
  addSunBloom(device: GPUDevice, canvasFormat: GPUTextureFormat): void {
    registerSunBloom(this, device, canvasFormat);
  }

  /** Push this frame's glow state: {@link setSunBloomEffectFrameState}. */
  setSunBloomFrameState(state: SunBloomFrameState): void {
    setSunBloomEffectFrameState(this, state);
  }

  /** Add the ambient occlusion effect: {@link registerAmbientOcclusion}. */
  addAmbientOcclusion(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: AmbientOcclusionConfig,
    useShaderF16: boolean = false,
  ): void {
    registerAmbientOcclusion(this, device, canvasFormat, config, useShaderF16);
  }

  /** Add a user-supplied WGSL stage: {@link registerUserWGSLStage}. */
  addUserWGSLStage(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    name: string,
    fragmentSource: string,
    uniformValues: Record<string, number | number[]>,
    schema?: import("./WebGPUUserPostProcessStage.js").UniformSchema,
    numberOfPasses?: number,
  ): void {
    registerUserWGSLStage(
      this,
      device,
      canvasFormat,
      name,
      fragmentSource,
      uniformValues,
      schema,
      numberOfPasses,
    );
  }

  /** Drop all user-added WGSL stages: {@link clearUserWGSLStageList}. */
  clearUserWGSLStages(): void {
    clearUserWGSLStageList(this);
  }

  /** Add an intercepted library built-in: {@link registerLibraryStage}. */
  addLibraryStage(
    device: GPUDevice,
    name: string,
  ): WebGPULibraryPostProcessStage | null {
    return registerLibraryStage(this, device, name);
  }

  /** Synchronize one intercepted library stage: {@link syncRegisteredLibraryStage}. */
  syncLibraryStage(
    name: string,
    enabled: boolean,
    uniforms: Record<string, unknown>,
    frame: import("./WebGPULibraryPostProcessStage.js").LibraryStageFrameContext,
  ): void {
    syncRegisteredLibraryStage(this, name, enabled, uniforms, frame);
  }

  /** Drop all intercepted library stages: {@link clearLibraryStageList}. */
  clearLibraryStages(): void {
    clearLibraryStageList(this);
  }

  /** Add the depth-of-field effect: {@link registerDepthOfField}. */
  addDepthOfField(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: DepthOfFieldConfig,
    useShaderF16: boolean = false,
  ): void {
    registerDepthOfField(this, device, canvasFormat, config, useShaderF16);
  }

  /** Add the GodRay effect: {@link registerGodRay}. */
  addGodRay(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: GodRayConfig,
    useShaderF16: boolean = false,
  ): void {
    registerGodRay(this, device, canvasFormat, config, useShaderF16);
  }

  /** Add the HeatShimmer effect: {@link registerHeatShimmer}. */
  addHeatShimmer(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: HeatShimmerConfig,
  ): void {
    registerHeatShimmer(this, device, canvasFormat, config);
  }

  /** Add the ColdOptics effect: {@link registerColdOptics}. */
  addColdOptics(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: ColdOpticsConfig,
  ): void {
    registerColdOptics(this, device, canvasFormat, config);
  }

  /** Add the aerial-perspective effect: {@link registerAerialPerspective}. */
  addAerialPerspective(
    device: GPUDevice,
    canvasFormat: GPUTextureFormat,
    config?: AerialPerspectiveConfig,
  ): void {
    registerAerialPerspective(this, device, canvasFormat, config);
  }

  // ================================================================
  //  Custom stages
  // ================================================================

  /** Add a custom single-pass stage: {@link registerCustomStage}. */
  addCustomStage(
    device: GPUDevice,
    desc: PostProcessStageDesc,
    canvasFormat: GPUTextureFormat,
  ): void {
    registerCustomStage(this, device, desc, canvasFormat);
  }

  // ================================================================
  //  Execution
  // ================================================================

  /**
   * Execute all enabled stages/effects in the correct order.
   * Pipeline order: AO → Bloom → DoF → Tonemapping → Custom → FXAA
   *
   * @param encoder - GPU command encoder
   * @param sourceView - Scene color texture to post-process
   * @param destView - Final output texture (canvas or framebuffer)
   * @param depthView - Scene depth texture (needed for AO and DoF)
   */
  execute(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    destView: GPUTextureView,
    depthView?: GPUTextureView | null,
    sourceTexture?: GPUTexture | null,
    motionView?: GPUTextureView | null,
    // When non-null, AO — and the SSR and clustered-lighting paths that share
    // it — reads surface normals from this G-buffer view instead of
    // reconstructing them from depth. The caller wires it only when
    // `scene.deferredLighting === true` and the producer ran this frame;
    // null or undefined keeps the depth-reconstruction fallback active.
    gBufferNormalView?: GPUTextureView | null,
  ): void {
    // Store the scene color texture for auto-exposure dispatch.
    // When sourceTexture is provided, auto-exposure can dispatch its
    // compute passes against the raw scene framebuffer.
    if (sourceTexture) {
      this._lastSceneColorTexture = sourceTexture;
    }
    // Permanent sentinel: catch null views, which would otherwise produce a
    // black canvas with no error message at all. Deliberately not debug-only,
    // because a null view here always means broken output.
    if (!sourceView || !destView) {
      console.error(
        `[CesiumJS:PostProcess] execute() called with null views — ` +
          `source=${!!sourceView} dest=${!!destView}. ` +
          `The canvas will be BLACK. Check that the scene framebuffer ` +
          `is initialized and the canvas swap chain texture is valid.`,
      );
      return;
    }

    const fg = this._frameGraph;
    if (fg && !fg.beginFrame()) {
      return;
    }
    try {
      // WebGPU ALWAYS needs at least an identity blit from the scene
      // framebuffer to the canvas swap chain — even when zero post-process
      // effects are enabled. WebGL can render directly to the backbuffer,
      // but WebGPU renders to an offscreen scene FB and the post-process
      // pipeline is the ONLY path that copies it to the visible canvas.
      // Without this guard the canvas stays black when no effects are on.
      if (
        !this.hasNonInertActiveStages &&
        !this._autoExposure?.enabled &&
        (fg?.auxiliaryNodes.length ?? 0) === 0
      ) {
        fg?.getOrCompilePlan(
          `identity|${this._width}x${this._height}|${this._intermediateFormat}|${this._canvasFormat}|${this._identityColorMode}`,
          () => ({
            nodes: [
              {
                id: "PostProcess-IdentityBlit",
                reads: ["scene_color"],
                writes: ["canvas_present"],
                nonCullable: true,
              },
            ],
            resources: new Map([
              [
                "scene_color",
                {
                  id: "scene_color",
                  imported: true,
                  virtualOnly: false,
                  historyPersistent: false,
                  transientDesc: null,
                },
              ],
              [
                "canvas_present",
                {
                  id: "canvas_present",
                  imported: true,
                  virtualOnly: false,
                  historyPersistent: false,
                  transientDesc: null,
                },
              ],
            ]),
          }),
        );
        this._executeCopyStage(encoder, sourceView, destView);
        return;
      }

      const depth = depthView ?? null;
      const currentView = executeLinearChain(
        this,
        encoder,
        sourceView,
        depth,
        motionView,
        gBufferNormalView,
      );
      executeDisplayTail(this, encoder, currentView, destView, depth);
    } finally {
      fg?.endFrame();
    }
  }

  // ================================================================
  //  Resize
  // ================================================================

  /** Resize all pipeline textures and effects: {@link resizePipeline}. */
  resize(width: number, height: number): void {
    resizePipeline(this, width, height);
  }

  /** Follow a presentation-format change: {@link followCanvasFormat}. */
  setCanvasFormat(canvasFormat: GPUTextureFormat): void {
    followCanvasFormat(this, canvasFormat);
  }

  /** Whether the ColorGrading stage exists; the configure pass re-adds it when not. */
  get hasColorGradingStage(): boolean {
    return this._colorGradingStage !== null;
  }

  // ================================================================
  //  Stage enable/disable and uniform update
  // ================================================================

  /**
   * Enable/disable a stage by name.
   * Works for built-in stages and custom stages.
   */
  setStageEnabled(name: string, enabled: boolean): void {
    if (name === "Tonemap" && this._tonemapStage) {
      this._tonemapStage.enabled = enabled;
    } else if (name === "ColorGrading" && this._colorGradingStage) {
      this._colorGradingStage.enabled = enabled;
    } else if (name === "FXAA" && this._fxaaStage) {
      this._fxaaStage.enabled = enabled;
    } else if (name === "TAA" && this._taaEffect) {
      this._taaEffect.enabled = enabled;
    } else if (name === "MotionBlur" && this._motionBlurEffect) {
      this._motionBlurEffect.enabled = enabled;
    } else if (name === "Bloom" && this._bloomEffect) {
      this._bloomEffect.enabled = enabled;
    } else if (name === "AmbientOcclusion" && this._aoEffect) {
      this._aoEffect.enabled = enabled;
    } else if (name === "DepthOfField" && this._dofEffect) {
      this._dofEffect.enabled = enabled;
    } else if (name === "SunHalo" && this._sunHaloEffect) {
      this._sunHaloEffect.enabled = enabled;
    } else if (name === "SunBloom" && this._sunBloomEffect) {
      this._sunBloomEffect.enabled = enabled;
    } else {
      const stage = this._customStages.find((s) => s.name === name);
      if (stage) stage.enabled = enabled;
    }
  }

  /** Switch ColorGrading and FXAA between SDR and HDR math: {@link setSinglePassHDROutputMode}. */
  setHDROutputMode(enabled: boolean): void {
    setSinglePassHDROutputMode(this, enabled);
  }

  /** Select the swapchain color-space conversion variant for the terminal canvas blit. */
  setIdentityBlitColorMode(mode: IdentityBlitColorModeValue): void {
    this._identityColorMode = mode;
  }

  /** Update uniforms for a single-pass stage: {@link updateSinglePassStageUniforms}. */
  updateStageUniforms(name: string, data: Float32Array): void {
    updateSinglePassStageUniforms(this, name, data);
  }

  // ================================================================
  //  Private helpers
  // ================================================================

  /** Run one single-pass stage: {@link executeSinglePassStage}. */
  _executeSinglePassStage(
    encoder: GPUCommandEncoder,
    stage: CompiledStage,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void {
    executeSinglePassStage(this, encoder, stage, sourceView, targetView);
  }

  /** Copy a view to the target through the identity blit: {@link executeIdentityBlit}. */
  _executeCopyStage(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void {
    executeIdentityBlit(this, encoder, sourceView, targetView);
  }

  /** Compile one single-pass stage: {@link compileSinglePassStage}. */
  _compileStage(
    device: GPUDevice,
    name: string,
    wgslCode: string,
    targetFormat: GPUTextureFormat,
    uniforms?: Float32Array,
    fallbackWgslCode?: string,
  ): CompiledStage {
    return compileSinglePassStage(
      device,
      name,
      wgslCode,
      targetFormat,
      uniforms,
      fallbackWgslCode,
    );
  }

  /** Destroy the ping-pong textures: {@link destroyPipelineTextures}. */
  _destroyTextures(): void {
    destroyPipelineTextures(this);
  }

  /** Destroy every resource the pipeline holds: {@link destroyPipeline}. */
  destroy(): void {
    destroyPipeline(this);
  }

  get isDestroyed(): boolean {
    return this._isDestroyed;
  }
}
