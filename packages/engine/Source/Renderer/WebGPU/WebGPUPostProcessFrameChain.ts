/// <reference types="@webgpu/types" />
/**
 * The frame chain of `WebGPUPostProcessPipeline.execute`: the pre-tonemap
 * linear chain, in the order the pipeline's module header documents, and the
 * display tail from tonemap to the final blit.
 *
 * @module WebGPUPostProcessFrameChain
 */

import type {
  BloomEffect,
  AmbientOcclusionEffect,
  DepthOfFieldEffect,
} from "./WebGPUPostProcessEffects.js";
import type { WebGPUTAAEffect } from "./WebGPUTAAEffect.js";
import type { WebGPUMotionBlurEffect } from "./WebGPUMotionBlurEffect.js";
import type { WebGPUUserPostProcessStage } from "./WebGPUUserPostProcessStage.js";
import type { WebGPULibraryPostProcessStage } from "./WebGPULibraryPostProcessStage.js";
import type { GodRayEffect } from "./WebGPUGodRayEffect.js";
import type { SunHaloEffect } from "./WebGPUSunHaloEffect.js";
import type { SunBloomEffect } from "./WebGPUSunBloomEffect.js";
import type { HeatShimmerEffect } from "./WebGPUHeatShimmerEffect.js";
import type { ColdOpticsEffect } from "./WebGPUColdOpticsEffect.js";
import type { AerialPerspectiveEffect } from "./WebGPUAerialPerspectiveEffect.js";
import type { WebGPUAutoExposure } from "./WebGPUAutoExposure.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";
import type { CompiledStage } from "./WebGPUPostProcessSinglePassStages.js";
import { dispatchAutoExposureToTonemap } from "./WebGPUPostProcessTonemapStage.js";

/**
 * The pipeline state the frame chain reads, including what the auto-exposure
 * dispatch it calls reads.
 * `WebGPUPostProcessPipeline` satisfies it and passes itself.
 */
export interface FrameChainHost {
  _aerialPerspectiveEffect: AerialPerspectiveEffect | null;
  _aoEffect: AmbientOcclusionEffect | null;
  _autoExposure: WebGPUAutoExposure | null;
  _bloomEffect: BloomEffect | null;
  _coldOpticsEffect: ColdOpticsEffect | null;
  _colorGradingStage: CompiledStage | null;
  _customStages: CompiledStage[];
  _device: GPUDevice | null;
  _dofEffect: DepthOfFieldEffect | null;
  _executeCopyStage(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void;
  _executeSinglePassStage(
    encoder: GPUCommandEncoder,
    stage: CompiledStage,
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
  ): void;
  _fxaaStage: CompiledStage | null;
  _godRayEffect: GodRayEffect | null;
  _heatShimmerEffect: HeatShimmerEffect | null;
  _lastSceneColorTexture: GPUTexture | null;
  _libraryStages: WebGPULibraryPostProcessStage[];
  _manualExposure: number;
  _motionBlurEffect: WebGPUMotionBlurEffect | null;
  _pingTexture: GPUTexture | null;
  _pingView: GPUTextureView | null;
  _pongTexture: GPUTexture | null;
  _pongView: GPUTextureView | null;
  _sampler: GPUSampler | null;
  _sunBloomEffect: SunBloomEffect | null;
  _sunHaloEffect: SunHaloEffect | null;
  _taaEffect: WebGPUTAAEffect | null;
  readonly _timestampProvider: WebGPUPassTimestampProvider | null;
  _tonemapStage: CompiledStage | null;
  _userStages: WebGPUUserPostProcessStage[];
  _writeTonemappingExposure(exposure: number): void;
}

/**
 * The pre-tonemap chain of `WebGPUPostProcessPipeline.execute`: aerial
 * perspective through motion blur, in the frame's order, with the
 * auto-exposure dispatch at its place. Returns the view the chain ends on.
 */
export function executeLinearChain(
  host: FrameChainHost,
  encoder: GPUCommandEncoder,
  sourceView: GPUTextureView,
  depth: GPUTextureView | null,
  motionView: GPUTextureView | null | undefined,
  gBufferNormalView: GPUTextureView | null | undefined,
): GPUTextureView {
  let currentView = sourceView;

  // 0. Aerial Perspective — unified per-pixel atmosphere over the whole
  // scene. Runs first so the distance haze and inscatter participate in AO,
  // bloom and tonemap downstream, matching how WebGL applies the ground
  // atmosphere inside the globe fragment shader before post-process. Needs
  // depth to recover per-pixel distance, and passes through unmodified when
  // depth is null.
  if (host._aerialPerspectiveEffect?.enabled && depth) {
    currentView = host._aerialPerspectiveEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
    );
  }

  // 0.4 SunBloom — the bright-pass glow around the Sun. Runs BEFORE the
  // halo, mirroring the WebGL chain, where the halo is the last stage of
  // `SunPostProcess` precisely so it is never fed back into the bright pass.
  // The two terms are then separable: the glow is the display's response to
  // the scene's supra-white luminance, the halo is scattering inside the
  // observer's optics, and neither reads the other's output. The effect
  // self-skips (returns `sourceView` untouched) while the Sun's projected
  // geometry is unusable.
  if (host._sunBloomEffect?.enabled) {
    currentView = host._sunBloomEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      host._timestampProvider ?? undefined,
    );
  }

  // 0.5 SunHalo — screen-space solar veiling glare.
  // Runs BEFORE AO/bloom/tonemap, mirroring WebGL, where `SunPostProcess`
  // executes during environment rendering and copies into the scene
  // framebuffer, so everything downstream sees the halo. Needs no depth:
  // veiling glare is scattering inside the observer's optics and is
  // deliberately not occluded by scene geometry. The effect self-skips
  // (returns `sourceView` untouched) when its amplitude is exactly 0, so
  // an eclipsed or disabled halo costs one branch, not a pass.
  if (host._sunHaloEffect?.enabled) {
    currentView = host._sunHaloEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
    );
  }

  // 1. Ambient Occlusion. Needs depth, and optionally reads the G-buffer
  // normal.
  if (host._aoEffect?.enabled && depth) {
    currentView = host._aoEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      gBufferNormalView ?? null,
      host._timestampProvider ?? undefined,
    );
  }

  // 2. Bloom
  if (host._bloomEffect?.enabled) {
    currentView = host._bloomEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      host._timestampProvider ?? undefined,
    );
  }

  // 2.5 GodRays, AFTER Bloom — so the shaft does NOT participate in the
  // bloom. (This comment used to claim the opposite of the order it sits in.)
  // The pass is still before Tonemapping, so the buffer it adds into is
  // pre-tonemap scene colour, which is the space `GodRayConfig.sunRadiance`
  // is expressed in. Whether the shaft SHOULD bloom, and which colour space
  // the emitter belongs in, is a reviewed ordering contract that has not been
  // written yet, and it is tracked in the ledger. Do not reorder here.
  // Needs depth to gate the chord march on sky versus geometry.
  if (host._godRayEffect?.enabled && depth) {
    currentView = host._godRayEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
    );
  }

  // 3. Depth of Field (needs depth)
  if (host._dofEffect?.enabled && depth) {
    currentView = host._dofEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      host._timestampProvider ?? undefined,
    );
  }

  dispatchAutoExposureToTonemap(host, encoder, currentView, sourceView);

  // 3.7 HeatShimmer, an animated screen-space UV warp. Placed after aerial
  // perspective, AO, bloom, godray and DoF but before TAA and tonemap, so
  // the warp lives in the HDR scene colour and participates in temporal AA
  // and the tone curve. A warp applied post-tonemap would shimmer the SDR
  // signal and miss TAA accumulation entirely. Depth is passed through but
  // tolerated as null: the warp is depth-independent unless the depth fade
  // is configured.
  if (host._heatShimmerEffect?.enabled) {
    currentView = host._heatShimmerEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
    );
  }

  // 3.8 ColdOptics, the 22-degree ice-crystal halo and sun-dog sky overlay.
  // Placed alongside the other sky and atmosphere overlays, after aerial
  // perspective and heat shimmer but before TAA and tonemap, so the additive
  // halo lives in the HDR scene colour and participates in temporal AA and
  // the tone curve. Reads depth to draw only on sky pixels, letting geometry
  // pass through, and tolerates a null depth view.
  if (host._coldOpticsEffect?.enabled) {
    currentView = host._coldOpticsEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
    );
  }

  // TAA executes here, before the tonemap at step 4, so it always operates
  // on the pre-tonemap linear `currentView`. TAA's internal reversible Karis
  // tonemap weighting requires linear input; the module docstring carries
  // the full argument.
  if (host._taaEffect?.enabled) {
    // The per-pixel motion-vector view is passed through. When the scene
    // renderer has not run a velocity pass, because model velocity output is
    // disabled, `motionView` is null and the TAA effect binds its 1×1 zero
    // placeholder, so the fragment stage falls through to depth reprojection
    // for that frame.
    //
    // `gBufferNormalView` lets TAA's disocclusion test reject on normal
    // divergence at silhouette pixels. It is null until the G-buffer
    // framebuffer is allocated, and the TAA shader's sentinel check handles
    // the placeholder transparently.
    currentView = host._taaEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      motionView ?? null,
      gBufferNormalView ?? null,
    );
  }

  // 3.9 Velocity-buffer motion blur. Runs after TAA so it smears the
  // temporally-resolved colour, and before tonemap so the depth texture's
  // projection stays consistent with the effect's unproject. Needs depth;
  // when depth is null or the effect is inert, with `intensity <= 0`, it
  // passes `currentView` through unchanged and records no pass. Reuses the
  // same `motionView` MRT velocity that TAA consumes.
  if (host._motionBlurEffect?.enabled && depth) {
    currentView = host._motionBlurEffect.execute(
      encoder,
      currentView,
      depth,
      host._sampler!,
      motionView ?? null,
    );
  }

  return currentView;
}

/**
 * The tail of `WebGPUPostProcessPipeline.execute`: tonemap, the user and
 * library stages, ColorGrading, custom stages and FXAA, then the final
 * blit to `destView`.
 */
export function executeDisplayTail(
  host: FrameChainHost,
  encoder: GPUCommandEncoder,
  currentView: GPUTextureView,
  destView: GPUTextureView,
  depth: GPUTextureView | null,
): void {
  // 4. Tonemapping → user/library stages → ColorGrading + Custom + FXAA.
  //
  // The tail order matches WebGL's `PostProcessStageCollection.execute()`:
  // ao/bloom, then autoExposure, then tonemap, then the added stages, then
  // FXAA. Tonemap therefore executes first — when it is enabled, meaning an
  // HDR render to an SDR canvas — so user and library stages receive the
  // tonemapped SDR frame exactly as they do on WebGL. Running them ahead of
  // the tonemap instead would hand them unbounded linear colour, which
  // diverges from WebGL under HDR.
  //
  // Ping-pong bookkeeping spans the whole tail: `viewIndex` alternates
  // ping/pong across tonemap + the ColorGrading/custom/FXAA chain.
  // User/library stages own their output textures, so they don't
  // consume a ping-pong slot (no read/write hazard either way).
  //
  // Every single-pass stage's pipeline is compiled with
  // `targets: [{ format: _intermediateFormat }]`; see the `_compileStage`
  // callers. Under HDR that format is `rgba16float` while the canvas swap
  // chain stays at the canvas format, so writing the last stage straight to
  // `destView` would mismatch pipeline against attachment and render a black
  // canvas with a validation warning.
  //
  // Instead every single-pass stage writes to a ping-pong view, which
  // matches `_intermediateFormat`, and a final identity blit downconverts to
  // `destView`. The blit is one fullscreen-triangle pass with no uniforms.
  // In SDR `_intermediateFormat === canvasFormat`, so the blit is redundant
  // there, at a cost far below one stage's worth of fragment shading.
  const views = [host._pingView!, host._pongView!];
  let viewIndex = 0;

  if (host._tonemapStage?.enabled) {
    const targetView = views[viewIndex];
    host._executeSinglePassStage(
      encoder,
      host._tonemapStage,
      currentView,
      targetView,
    );
    currentView = targetView;
    viewIndex = (viewIndex + 1) % 2;
  }

  // 4.1 User-supplied WGSL post-process stages run after tonemap and before
  // ColorGrading and FXAA, matching the WebGL backend's insertion point for
  // `scene.postProcessStages.add(...)` stages, where
  // `PostProcessStageCollection.execute` runs `_stages` on the tonemapped
  // output ahead of FXAA. Each stage chains through the standard
  // `execute(encoder, source, depth, sampler) → newView` contract.
  for (const stage of host._userStages) {
    if (stage.enabled) {
      currentView = stage.execute(encoder, currentView, depth, host._sampler!);
    }
  }

  // 4.2 Intercepted PostProcessStageLibrary built-ins: the BlackAndWhite,
  // Brightness, NightVision, Silhouette, EdgeDetection, LensFlare and
  // DepthView WGSL twins. Same chain slot as the user WGSL stages,
  // post-tonemap and pre-FXAA, matching WebGL's insertion point for
  // `scene.postProcessStages.add(...)` stages. The depth-dependent ones —
  // DepthView, EdgeDetection, Silhouette — pass through unchanged when the
  // sampleable depth copy is unavailable.
  for (const stage of host._libraryStages) {
    if (stage.enabled) {
      currentView = stage.execute(encoder, currentView, depth, host._sampler!);
    }
  }

  // 4.3 ColorGrading + Custom stages + FXAA (single-pass chain)
  const singlePassStages: CompiledStage[] = [];
  // ColorGrading and FXAA stay in the chain under HDR canvas output:
  // `setHDROutputMode()` flips each stage's `hdrMode` uniform so the shaders
  // switch to a Reinhard-compressed working space, where the grading pivots
  // and the FXAA edge luma operate on [0, 1) again while the output stays
  // linear HDR. Without that switch their SDR-calibrated pivots and
  // thresholds misbehave on a raw HDR signal. Tonemap remains bypassed; that
  // gate lives in the collection's enabled sync.
  if (host._colorGradingStage?.enabled) {
    // Runs after tonemap, so it sees SDR, and before the custom stages and
    // FXAA, so the AA pass smooths any contrast-boosted edges.
    singlePassStages.push(host._colorGradingStage);
  }

  for (const s of host._customStages) {
    if (s.enabled) singlePassStages.push(s);
  }
  if (host._fxaaStage?.enabled) {
    singlePassStages.push(host._fxaaStage);
  }

  for (let i = 0; i < singlePassStages.length; i++) {
    const stage = singlePassStages[i];
    const targetView = views[viewIndex];

    host._executeSinglePassStage(encoder, stage, currentView, targetView);

    currentView = targetView;
    viewIndex = (viewIndex + 1) % 2;
  }

  // Final blit: ping-pong view → canvas. Uses the identity-blit
  // pipeline, which `initialize()` builds against the current canvas
  // format. Runs unconditionally — even when nothing past the
  // `hasActiveStages` guard executed, WebGPU still needs the identity
  // blit from the scene framebuffer to the canvas swap chain.
  host._executeCopyStage(encoder, currentView, destView);
}
