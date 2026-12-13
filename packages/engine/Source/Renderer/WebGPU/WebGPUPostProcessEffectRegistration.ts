/// <reference types="@webgpu/types" />
/**
 * The add-once registration of the WebGPU post-process pipeline's effects
 * and stages: the multi-pass effects, TAA, motion blur and auto-exposure,
 * the user WGSL and intercepted library stages, and custom stages.
 *
 * @module WebGPUPostProcessEffectRegistration
 */

import {
  BloomEffect,
  type BloomConfig,
  AmbientOcclusionEffect,
  type AmbientOcclusionConfig,
  DepthOfFieldEffect,
  type DepthOfFieldConfig,
} from "./WebGPUPostProcessEffects.js";
import { WebGPUTAAEffect } from "./WebGPUTAAEffect.js";
import { WebGPUMotionBlurEffect } from "./WebGPUMotionBlurEffect.js";
import { WebGPUUserPostProcessStage } from "./WebGPUUserPostProcessStage.js";
// Named PostProcessStageLibrary built-ins — BlackAndWhite, Brightness,
// NightVision, Silhouette, EdgeDetection, LensFlare, DepthView — substituted
// with their WGSL twins.
import {
  WebGPULibraryPostProcessStage,
  getLibraryStageKey,
} from "./WebGPULibraryPostProcessStage.js";
// Pipeline-level GodRay registration.
import { GodRayEffect, type GodRayConfig } from "./WebGPUGodRayEffect.js";
// Pipeline-level SunHalo registration, the WebGPU consumer of
// `scene.sunBloom`; see WebGPUSunHaloEffect.ts.
import {
  SunHaloEffect,
  type SunHaloFrameState,
} from "./WebGPUSunHaloEffect.js";
// The bright-pass glow half of the same chain. Runs before the halo so the
// halo is never bright-passed; see WebGPUSunBloomEffect.ts.
import {
  SunBloomEffect,
  type SunBloomFrameState,
} from "./WebGPUSunBloomEffect.js";
// Pipeline-level HeatShimmer registration. Single-pass animated UV warp;
// mirrors the GodRay touchpoints.
import {
  HeatShimmerEffect,
  type HeatShimmerConfig,
} from "./WebGPUHeatShimmerEffect.js";
// Pipeline-level ColdOptics registration — the 22-degree ice-crystal halo and
// sun dogs. Single-pass sky overlay; mirrors the HeatShimmer touchpoints.
import {
  ColdOpticsEffect,
  type ColdOpticsConfig,
} from "./WebGPUColdOpticsEffect.js";
// Unified per-pixel atmosphere over the whole scene.
import {
  AerialPerspectiveEffect,
  type AerialPerspectiveConfig,
} from "./WebGPUAerialPerspectiveEffect.js";
import {
  WebGPUAutoExposure,
  type AutoExposureConfig,
} from "./WebGPUAutoExposure.js";
import type {
  CompiledStage,
  PostProcessStageDesc,
} from "./WebGPUPostProcessSinglePassStages.js";

/**
 * The pipeline state the effect registration reads and writes.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface EffectRegistrationHost {
  _aerialPerspectiveEffect: AerialPerspectiveEffect | null;
  _aoEffect: AmbientOcclusionEffect | null;
  _autoExposure: WebGPUAutoExposure | null;
  _bloomEffect: BloomEffect | null;
  _coldOpticsEffect: ColdOpticsEffect | null;
  _compileStage(
    device: GPUDevice,
    name: string,
    wgslCode: string,
    targetFormat: GPUTextureFormat,
    uniforms?: Float32Array,
    fallbackWgslCode?: string,
  ): CompiledStage;
  _customStages: CompiledStage[];
  _dofEffect: DepthOfFieldEffect | null;
  _godRayEffect: GodRayEffect | null;
  _heatShimmerEffect: HeatShimmerEffect | null;
  _height: number;
  _intermediateFormat: GPUTextureFormat;
  _libraryStages: WebGPULibraryPostProcessStage[];
  _motionBlurEffect: WebGPUMotionBlurEffect | null;
  _sunBloomEffect: SunBloomEffect | null;
  _sunHaloEffect: SunHaloEffect | null;
  _taaEffect: WebGPUTAAEffect | null;
  _userStages: WebGPUUserPostProcessStage[];
  _width: number;
}

/**
 * Add Temporal Anti-Aliasing effect. Runs in the linear/HDR domain
 * BEFORE Tonemap (see the pipeline-order header). Requires sub-pixel
 * jitter on the projection matrix (see WebGPUTAAEffect.computeJitter).
 * Disabled by default and toggled through `scene.taaEnabled`, which drives
 * the lazy-add in `configureWebGPUPostProcessPipeline`. That lazy-add is the
 * only caller: without it the resolve stage never runs.
 */
export function registerTAA(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
): void {
  if (host._taaEffect) {
    return;
  }
  host._taaEffect = new WebGPUTAAEffect();
  // The intermediate format, rgba16float under HDR, for the same reason as
  // the other built-in effects: TAA runs pre-tonemap, so an 8-bit history
  // would clamp HDR highlights before the tonemapper sees them. In SDR this
  // is the canvas format, so the common path is unaffected.
  host._taaEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add velocity-buffer motion blur. WebGPU-only, opt-in via
 * `scene.motionBlur` (default off). Runs in the linear/HDR domain AFTER
 * TAA and BEFORE tonemap. Lazily added by the configure pass on the first
 * `scene.motionBlur` frame (mirrors the TAA lazy-add), so this method is
 * internally idempotent and re-adds transparently after any pipeline
 * recreate that nulls the slot.
 */
export function registerMotionBlur(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
): void {
  if (host._motionBlurEffect) {
    return;
  }
  host._motionBlurEffect = new WebGPUMotionBlurEffect();
  host._motionBlurEffect.useSharedOutputTarget = true;
  // The intermediate format, rgba16float under HDR, for the same reason as
  // TAA: the effect runs pre-tonemap, so an 8-bit output would clamp HDR
  // highlights.
  host._motionBlurEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add GPU compute-based auto-exposure. Dispatches a two-pass parallel
 * luminance reduction before tonemapping and feeds the result into the
 * tonemapping exposure uniform. This is the WebGPU equivalent of the
 * WebGL `AutoExposure.js` multi-pass framebuffer reduction.
 *
 * Auto-exposure only has visible effect when HDR is on — in SDR mode
 * the scene framebuffer values are already [0,1] and the average
 * luminance is always ~0.3-0.5, so the adaptive multiplier changes
 * nothing meaningful.
 *
 * @param config Optional tuning parameters (min/max luminance, adaptation speed)
 */
export function registerAutoExposure(
  host: EffectRegistrationHost,
  device: GPUDevice,
  config?: AutoExposureConfig,
  computePipelineCache:
    | import("./WebGPUComputePipelineCache.js").WebGPUComputePipelineCache
    | null = null,
): void {
  if (host._autoExposure) return;
  host._autoExposure = new WebGPUAutoExposure(config);
  host._autoExposure.initialize(
    device,
    host._width,
    host._height,
    computePipelineCache,
  );
}

/**
 * Add bloom effect (BrightPass → GaussianBlur → Composite).
 */
export function registerBloom(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: BloomConfig,
  useShaderF16: boolean = false,
): void {
  if (host._bloomEffect) return;
  host._bloomEffect = new BloomEffect(config);
  host._bloomEffect.useSharedOutputTarget = true;
  host._bloomEffect.useSharedHalfResScratch = true;
  // Set the flag before initialize() so _createPipelines
  // compiles the f16 variants. Default false = byte-identical f32.
  host._bloomEffect.useShaderF16 = useShaderF16;
  // Use the intermediate format, rgba16float under HDR, so bloom's
  // bright-pass and blur chain preserves HDR highlights instead of clamping
  // them at 8 bits. In SDR this equals the canvas format.
  host._bloomEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add the screen-space solar halo, a single fullscreen pass.
 *
 * Idempotent like the other `add*` methods, and it uses the intermediate
 * format for the same reason bloom does: the halo is additive HDR energy,
 * and clamping it at 8 bits before tonemap flattens its tail.
 */
export function registerSunHalo(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
): void {
  if (host._sunHaloEffect) return;
  host._sunHaloEffect = new SunHaloEffect();
  host._sunHaloEffect.useSharedOutputTarget = true;
  host._sunHaloEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Push this frame's resolved halo state (`frameState.sunHalo`). A no-op when
 * the effect has not been added, so callers need no guard.
 */
export function setSunHaloEffectFrameState(
  host: EffectRegistrationHost,
  state: SunHaloFrameState,
): void {
  host._sunHaloEffect?.setFrameState(state);
}

/**
 * Add the sun bright-pass glow (bright pass, two blurs, additive composite).
 *
 * Idempotent like the other `add*` methods, and it uses the intermediate
 * format for the reason bloom and the halo do: the glow is additive HDR
 * energy, and clamping it at 8 bits before tonemap would flatten it.
 */
export function registerSunBloom(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
): void {
  if (host._sunBloomEffect) return;
  host._sunBloomEffect = new SunBloomEffect();
  host._sunBloomEffect.useSharedOutputTarget = true;
  host._sunBloomEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Push this frame's resolved glow state (`frameState.sunHalo`, whose
 * bright-pass pair and screen geometry both stages read). No-op when the
 * effect has not been added, so callers need no guard.
 */
export function setSunBloomEffectFrameState(
  host: EffectRegistrationHost,
  state: SunBloomFrameState,
): void {
  host._sunBloomEffect?.setFrameState(state);
}

/**
 * Add ambient occlusion effect (SSAO Generate → Blur → Modulate).
 * Requires depth texture to function.
 */
export function registerAmbientOcclusion(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: AmbientOcclusionConfig,
  useShaderF16: boolean = false,
): void {
  if (host._aoEffect) return;
  host._aoEffect = new AmbientOcclusionEffect(config);
  host._aoEffect.useSharedOutputTarget = true;
  // Defaults to false for a byte-identical f32 path.
  host._aoEffect.useShaderF16 = useShaderF16;
  // Intermediate format (rgba16float in HDR) — see addBloom. SDR = canvasFormat.
  host._aoEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Tear down and rebuild the ambient occlusion effect when its `algorithm`
 * changes at runtime so generation/blur pipelines and buffers match.
 */
export function rebuildAmbientOcclusion(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: AmbientOcclusionConfig,
  useShaderF16: boolean = false,
): void {
  if (host._aoEffect) {
    host._aoEffect.destroy();
    host._aoEffect = null;
  }
  registerAmbientOcclusion(host, device, canvasFormat, config, useShaderF16);
}

/**
 * Add a user-supplied WGSL post-process stage to the pipeline. The stage is
 * appended to the `_userStages` chain and runs after the built-in stages —
 * Bloom, AO, DoF, GodRay — and after the auto-exposure dispatch, but before
 * TAA and tonemap: the same insertion point the WebGL backend uses for
 * `scene.postProcessStages.add()` stages.
 *
 * The user provides a WGSL fragment shader source (declares
 * `fragmentMain` returning vec4 + bindings per the convention in
 * `WebGPUUserPostProcessStage`'s module doc) and a numeric uniforms
 * map. The stage compiles the user FS, builds a single-bind-group
 * pipeline (source texture + sampler + 64-byte UBO), and renders
 * fullscreen into its own intermediate texture.
 *
 * The stage's intermediate texture uses `_intermediateFormat` — rgba16float
 * in HDR mode, the canvas format in SDR — rather than the caller-passed
 * `canvasFormat`, because allocating it at the canvas format downconverts
 * user-stage output to 8 bits under HDR. `canvasFormat` remains on the API
 * surface for backwards compatibility but does not size the intermediate.
 *
 * @param device GPUDevice
 * @param canvasFormat Canvas color format (kept for API compat; the
 *   stage internally uses `_intermediateFormat` to preserve HDR)
 * @param name User-friendly stage name for debugging / labels
 * @param fragmentSource WGSL fragment shader source string
 * @param uniformValues Numeric uniforms map (packed in iteration order)
 */
export function registerUserWGSLStage(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  name: string,
  fragmentSource: string,
  uniformValues: Record<string, number | number[]>,
  schema?: import("./WebGPUUserPostProcessStage.js").UniformSchema,
  numberOfPasses?: number,
): void {
  const stage = new WebGPUUserPostProcessStage(
    name,
    fragmentSource,
    uniformValues,
    schema,
    numberOfPasses,
  );
  // The HDR-aware `_intermediateFormat` keeps user-stage precision when HDR
  // is on. The `canvasFormat` parameter stays on the API for backwards
  // compatibility but is unused here.
  void canvasFormat;
  const stageFormat = host._intermediateFormat;
  stage.initialize(device, host._width, host._height, stageFormat);
  host._userStages.push(stage);
}

/**
 * Drop all user-added WGSL stages. Called by the configure step when the
 * user collection's `_stages` array changes, on either an add or a remove.
 */
export function clearUserWGSLStageList(host: EffectRegistrationHost): void {
  for (const stage of host._userStages) {
    stage.destroy();
  }
  host._userStages.length = 0;
}

/**
 * Add an intercepted PostProcessStageLibrary built-in by its well-known
 * `czm_*` stage name. Returns the created
 * stage, or null when the name isn't a recognized library built-in.
 * Runs in the same chain slot as user WGSL stages (after the built-in
 * multi-pass effects, before TAA + tonemap) — the same insertion point
 * WebGL uses for `scene.postProcessStages.add(...)` stages.
 *
 * The stage's intermediate textures use `_intermediateFormat`
 * (rgba16float in HDR mode) so HDR precision survives, mirroring
 * `addUserWGSLStage`.
 */
export function registerLibraryStage(
  host: EffectRegistrationHost,
  device: GPUDevice,
  name: string,
): WebGPULibraryPostProcessStage | null {
  const key = getLibraryStageKey(name);
  if (key === null) return null;
  const stage = new WebGPULibraryPostProcessStage(name, key);
  stage.initialize(device, host._width, host._height, host._intermediateFormat);
  host._libraryStages.push(stage);
  return stage;
}

/**
 * Synchronize one intercepted library stage each frame, matched by its
 * collection-stage name. Push the live enabled flag, the stage's uniform
 * values, and the frame context
 * (czm_frameNumber / czm_pixelRatio equivalents).
 */
export function syncRegisteredLibraryStage(
  host: EffectRegistrationHost,
  name: string,
  enabled: boolean,
  uniforms: Record<string, unknown>,
  frame: import("./WebGPULibraryPostProcessStage.js").LibraryStageFrameContext,
): void {
  for (const stage of host._libraryStages) {
    if (stage.name === name) {
      stage.enabled = enabled;
      stage.setUniformValues(uniforms);
      stage.setFrameContext(frame);
      return;
    }
  }
}

/**
 * Drop all intercepted library stages.
 * Called by the configure step alongside `clearUserWGSLStages` when the
 * user collection's `_stages` array changes.
 */
export function clearLibraryStageList(host: EffectRegistrationHost): void {
  for (const stage of host._libraryStages) {
    stage.destroy();
  }
  host._libraryStages.length = 0;
}

/**
 * Add depth-of-field effect (GaussianBlur → DoF Composite).
 * Requires depth texture to function.
 */
export function registerDepthOfField(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: DepthOfFieldConfig,
  useShaderF16: boolean = false,
): void {
  if (host._dofEffect) return;
  host._dofEffect = new DepthOfFieldEffect(config);
  host._dofEffect.useSharedOutputTarget = true;
  // Defaults to false for a byte-identical f32 path.
  host._dofEffect.useShaderF16 = useShaderF16;
  // Intermediate format (rgba16float in HDR) — see addBloom. SDR = canvasFormat.
  host._dofEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add the GodRay effect: a chord march toward the sun, then a composite.
 * Two passes, a half-resolution ray generate followed by a full-resolution
 * composite. The generate pass measures how much of each pixel's chord to
 * the sun is unobstructed and modulates an isolated sun emitter by it; it
 * does not read the scene colour. The caller feeds the per-frame sun
 * screen UV through
 * `pipeline.godRayEffect.setSunScreenUV(u, v)`, which the
 * `WebGPUPostProcessStageCollection` configure path does when the scene has
 * a sun configured. A depth texture is required: the generate pass uses
 * depth as its sky-versus-geometry gate.
 */
export function registerGodRay(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: GodRayConfig,
  useShaderF16: boolean = false,
): void {
  if (host._godRayEffect) return;
  host._godRayEffect = new GodRayEffect(config);
  host._godRayEffect.useSharedOutputTarget = true;
  host._godRayEffect.useSharedHalfResScratch = true;
  // False, the default, keeps the f32 shader.
  host._godRayEffect.useShaderF16 = useShaderF16;
  // Intermediate format, rgba16float under HDR; see addBloom. In SDR this is
  // the canvas format.
  host._godRayEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add the HeatShimmer effect, a single-pass animated UV warp. The configure
 * pass pushes the per-frame elapsed-seconds clock through
 * `pipeline.heatShimmerEffect.setTime(...)` and the intensity through
 * `setIntensity(...)`. Depth is optional, since the warp is depth-independent
 * by default, and the effect tolerates a null depth view.
 */
export function registerHeatShimmer(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: HeatShimmerConfig,
): void {
  if (host._heatShimmerEffect) return;
  host._heatShimmerEffect = new HeatShimmerEffect(config);
  host._heatShimmerEffect.useSharedOutputTarget = true;
  // Intermediate format, rgba16float under HDR; see addBloom. In SDR this is
  // the canvas format.
  host._heatShimmerEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add the ColdOptics effect, a single-pass 22-degree halo and sun-dog sky
 * overlay. The configure pass pushes the per-frame camera, sun and
 * inverse-matrix uniforms through
 * `pipeline.coldOpticsEffect.setFrameData(...)`. Depth gates the draw to sky
 * pixels; a null depth view is tolerated and the optics simply do not draw.
 */
export function registerColdOptics(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: ColdOpticsConfig,
): void {
  if (host._coldOpticsEffect) return;
  host._coldOpticsEffect = new ColdOpticsEffect(config);
  host._coldOpticsEffect.useSharedOutputTarget = true;
  // Intermediate format, rgba16float under HDR; see addBloom. In SDR this is
  // the canvas format.
  host._coldOpticsEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add the unified aerial-perspective atmosphere effect. Runs first in the
 * depth-dependent chain so the haze participates in bloom and tonemap. It
 * needs the scene depth texture, the per-frame camera, sun and atmosphere
 * uniforms, and the Bruneton transmittance LUT view, all pushed by the
 * configure pass.
 *
 * Uses the intermediate format, rgba16float under HDR, like the other
 * built-in effects, so HDR highlights survive into the inscatter add.
 */
export function registerAerialPerspective(
  host: EffectRegistrationHost,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  config?: AerialPerspectiveConfig,
): void {
  if (host._aerialPerspectiveEffect) return;
  host._aerialPerspectiveEffect = new AerialPerspectiveEffect(config);
  host._aerialPerspectiveEffect.useSharedOutputTarget = true;
  host._aerialPerspectiveEffect.initialize(
    device,
    host._width,
    host._height,
    host._intermediateFormat || canvasFormat,
  );
}

/**
 * Add a custom single-pass post-processing stage.
 */
export function registerCustomStage(
  host: EffectRegistrationHost,
  device: GPUDevice,
  desc: PostProcessStageDesc,
  canvasFormat: GPUTextureFormat,
): void {
  const stageFormat = host._intermediateFormat || canvasFormat;
  const stage = host._compileStage(
    device,
    desc.name,
    desc.wgslCode,
    stageFormat,
    desc.uniforms,
  );
  stage.enabled = desc.enabled ?? true;
  host._customStages.push(stage);
}
