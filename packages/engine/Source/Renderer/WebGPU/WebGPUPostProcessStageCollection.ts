/**
 * WebGPU Post-Process Stage Collection
 *
 * Integration layer that connects PostProcessStageCollection.js to the
 * WebGPUPostProcessPipeline infrastructure.
 *
 * This module has two roles:
 *
 * 1. **Feature renderer sync** (`updateWebGPUPostProcessStages`):
 *    Called by PostProcessStageCollection.update() via the feature renderer
 *    pattern (FeatureRendererKey.POST_PROCESS_COLLECTION). Caches the enabled/
 *    disabled state so the pipeline can read it without touching scene-layer objects.
 *
 * 2. **Pipeline configuration** (`configureWebGPUPostProcessPipeline`):
 *    Called by WebGPUSceneRenderer._ensureResources() to lazily initialize
 *    WebGPU effects (bloom, AO, DoF) on the pipeline when first enabled,
 *    and to sync enable/disable state each frame.
 *
 * Effects are fullscreen image-space operations — they apply to everything
 * in the rendered scene buffer (terrain, 3D tiles, Gaussian splats, models, etc.)
 * after the scene is composited. Users control them via the standard CesiumJS API:
 *
 *   scene.postProcessStages.fxaa.enabled = true;
 *   scene.postProcessStages.bloom.enabled = true;
 *   scene.postProcessStages.ambientOcclusion.enabled = true;
 *
 * @module WebGPUPostProcessStageCollection
 */

import type { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";
import type {
  HdrCanvasColorSpace,
  NegotiatedCanvasColorSpace,
} from "./WebGPUContextCanvasConfig.js";
import { resolveIdentityBlitColorMode } from "./WebGPUPostProcessFormatPipelines.js";
import { mapTonemapType } from "./WebGPUPostProcessTonemapMode.js";
import {
  destroyRealismStages,
  hasActiveRealismStages,
  syncRealismStages,
} from "./WebGPUPostProcessRealismChain.js";
// Reads an effect's configuration out of the live stage uniforms and pushes a
// change to the effect that already holds it, so a runtime uniform write is not
// lost to the first-enable latch.
import {
  AMBIENT_OCCLUSION_BUILD_ONLY_KEYS,
  AMBIENT_OCCLUSION_CONFIG_KEYS,
  DEPTH_OF_FIELD_CONFIG_KEYS,
  numU,
  propagateConfigIfChanged,
  readAmbientOcclusionConfigInto,
  readDepthOfFieldConfigInto,
  type AmbientOcclusionConfigValues,
  type DepthOfFieldConfigValues,
} from "./WebGPUPostProcessConfigSync.js";
import {
  rebuildAmbientOcclusion,
  type EffectRegistrationHost,
} from "./WebGPUPostProcessEffectRegistration.js";
import {
  getDefaultCache,
  type PostProcessCache,
} from "./WebGPUPostProcessCache.js";
import { syncUserPostProcessStages } from "./WebGPUPostProcessUserStages.js";
import {
  pushSunBloomFrameState,
  pushSunHaloFrameState,
  updateAerialPerspectiveFrameData,
  updateAmbientOcclusionFrameData,
  updateColdOpticsFrameData,
  updateDepthOfFieldFrameData,
  updateGodRaySunUV,
  updateHeatShimmerFrameData,
  updateTemporalEffectsFrameData,
} from "./WebGPUPostProcessFrameData.js";

// The cache type is defined beside its defaults and re-exported for consumers.
export type { PostProcessCache };

/**
 * Locate the upstream depth-of-field composite stage by name.
 *
 * Upstream `PostProcessStageCollection` exposes no `_depthOfField` slot: DoF
 * is only available through
 * `scene.postProcessStages.add(PostProcessStageLibrary.createDepthOfFieldStage())`.
 * That helper returns a `PostProcessStageComposite` with the well-known name
 * `czm_depth_of_field`, whose own `enabled` flag controls visibility, so a
 * `collection._depthOfField?.enabled` read is always false.
 *
 * Returns the composite stage if present, otherwise `null`. The caller uses it
 * to drive `cache.depthOfFieldEnabled` and to source the DoF uniforms during
 * lazy init.
 */
function findDepthOfFieldStage(collection: unknown): {
  enabled: boolean;
  uniforms: {
    focalDistance?: number;
    delta?: number;
    sigma?: number;
    stepSize?: number;
  };
} | null {
  const stages = (
    collection as {
      _stages?: Array<{
        name?: string;
        enabled?: boolean;
        uniforms?: Record<string, unknown>;
      }>;
    }
  )._stages;
  if (!Array.isArray(stages)) return null;
  for (const s of stages) {
    if (!s) continue;
    if (s.name === "czm_depth_of_field") {
      return {
        enabled: !!s.enabled,
        uniforms: (s.uniforms ?? {}) as {
          focalDistance?: number;
          delta?: number;
          sigma?: number;
          stepSize?: number;
        },
      };
    }
  }
  return null;
}

/**
 * Feature renderer sync — called by PostProcessStageCollection.update()
 * via FeatureRendererKey.POST_PROCESS_COLLECTION.
 *
 * Caches the current enabled/disabled state of all post-processing stages.
 * Does NOT touch the WebGPU pipeline — that's configureWebGPUPostProcessPipeline's job.
 */
function updateWebGPUPostProcessStages(
  collection: CesiumObjectWithWebGPUCache,
  frameState: CesiumFrameState,
): void {
  if (!collection._webgpuCache) {
    collection._webgpuCache = getDefaultCache();
  }

  // Compact removed stages. Upstream's `PostProcessStageCollection.update()`
  // only runs its private `removeStages()` after the feature-renderer
  // early-return, so on WebGPU a `postProcessStages.remove(stage)` leaves an
  // `undefined` hole and `_stages.length` never shrinks. The length-based
  // rebuild gate in the configure pass would then miss removals entirely and
  // leak both user WGSL stages and intercepted library stages until the next
  // add. This mirrors the upstream compaction, including its `_index`
  // re-derivation.
  const col = collection as unknown as {
    _stagesRemoved?: boolean;
    _stages?: Array<{ _index?: number } | undefined>;
  };
  if (col._stagesRemoved === true && Array.isArray(col._stages)) {
    col._stagesRemoved = false;
    const newStages: Array<{ _index?: number }> = [];
    let j = 0;
    for (const st of col._stages) {
      if (st) {
        st._index = j++;
        newStages.push(st);
      }
    }
    col._stages = newStages;
  }

  const cache = collection._webgpuCache as PostProcessCache;

  // Read current state from the CesiumJS collection
  cache.fxaaEnabled = collection.fxaa?.enabled ?? false;
  cache.tonemappingEnabled = collection._tonemapping?.enabled ?? true;
  cache.tonemapMode = mapTonemapType(collection);
  cache.bloomEnabled = collection.bloom?.enabled ?? false;
  cache.ambientOcclusionEnabled = collection.ambientOcclusion?.enabled ?? false;
  // Upstream DoF lives in `collection._stages`, not on a dedicated slot. Walk
  // the list for the well-known composite.
  const dofStage = findDepthOfFieldStage(collection);
  cache.depthOfFieldEnabled = dofStage?.enabled ?? false;

  // Neither the AO nor the bloom uniforms are cached here.
  // `configureWebGPUPostProcessPipeline` owns both dirty checks, and refreshing
  // the cache in this earlier-running sync masks every runtime uniform change,
  // because the configure pass then compares fresh reads against values this
  // function has already updated.

  collection._activeStagesChanged = false;
  cache.initialized = true;
}

/**
 * Configure the WebGPU post-process pipeline based on cached collection state.
 * Called by WebGPUSceneRenderer._ensureResources() each frame.
 *
 * Lazily initializes complex effects (bloom, AO, DoF) on the pipeline when
 * they are first enabled. Syncs enabled/disabled state and tonemapping mode.
 *
 * @param pipeline - The WebGPU post-process pipeline
 * @param collection - The CesiumJS PostProcessStageCollection
 * @param device - The GPU device
 * @param canvasFormat - The canvas texture format
 */
function configureWebGPUPostProcessPipeline(
  pipeline: WebGPUPostProcessPipeline,
  collection: CesiumPostProcessStageCollection,
  device: GPUDevice,
  canvasFormat: GPUTextureFormat,
  scene?: CesiumScene,
): void {
  const cache = (collection._webgpuCache ??
    getDefaultCache()) as PostProcessCache;

  // Follow a presentation-format change first: a `useHDRCanvasOutput` toggle
  // reconfigures the canvas without recreating this pipeline, and its blit to
  // the canvas must match the new format. Any effect the recreate drops is
  // re-added by the live-slot gates below on this same frame.
  pipeline.setCanvasFormat(canvasFormat);

  // Resolve the f16 post-process opt-in once.
  // True only when the scene's context both opted in (`useShaderF16`) and
  // the device granted `shader-f16`. Threaded into the multi-pass effects'
  // add* methods so they compile the hand-tuned f16 shader variants.
  // Default false → the f32 shaders are selected unchanged (byte-identical
  // off-gate). Effects are only initialized once (guarded by their
  // `*Initialized` cache flags), so flipping this after init requires a
  // pipeline rebuild — matching how every other stage-shape choice works.
  const f16Context = (
    scene as unknown as {
      context?: { useShaderF16?: boolean; hasFeature?: (n: string) => boolean };
    }
  )?.context;
  const useShaderF16 =
    !!f16Context?.useShaderF16 && !!f16Context?.hasFeature?.("shader-f16");

  // GodRay enabled flag, read at scene level because upstream
  // `PostProcessStageCollection` has no slot for this fork addition. Mirrors
  // the `scene.taaEnabled` pattern.
  cache.godRayEnabled =
    (scene as unknown as { godRayEnabled?: boolean })?.godRayEnabled === true;

  // The screen-space solar halo rides `scene.sunBloom`, the same public flag
  // WebGL's `SunPostProcess` rides, and the same
  // `environmentState.isSunVisible` occlusion test that gates the WebGL
  // chain: a Sun behind the Earth must not paint a halo through it.
  // `frameState.sunHalo.visible` additionally covers the behind-camera and
  // degenerate-geometry cases; `Sun.update` publishes it before the backend
  // branch, in `Scene/SunHaloAppearance.js`.
  cache.sunHaloEnabled =
    (scene as unknown as { sunBloom?: boolean })?.sunBloom === true &&
    (scene as unknown as { _environmentState?: { isSunVisible?: boolean } })
      ?._environmentState?.isSunVisible !== false;

  // The glow rides the same two conditions. It is deliberately NOT gated on
  // `enableScreenSpaceSunHalo`: the two stages are independent members of one
  // chain, and the WebGL twin transfers the bright-pass tuning even on frames
  // where the halo stage is off.
  cache.sunBloomEnabled = cache.sunHaloEnabled;

  // HeatShimmer enabled flag, read at scene level from
  // `scene.heatShimmerEnabled`, which the atmospheric auto-master pushes.
  // Mirrors the godRay scene-flag read.
  cache.heatShimmerEnabled =
    (scene as unknown as { heatShimmerEnabled?: boolean })
      ?.heatShimmerEnabled === true;

  // ColdOptics enabled flag, read at scene level from
  // `scene.coldOpticsEnabled`, which the atmospheric auto-master pushes from
  // a sub-freezing temperature. Mirrors the heatShimmer scene-flag read.
  cache.coldOpticsEnabled =
    (scene as unknown as { coldOpticsEnabled?: boolean })?.coldOpticsEnabled ===
    true;

  // TAA is controlled by `scene.taaEnabled`, not by the collection. The
  // effect is added lazily on the first enabled frame, mirroring the bloom,
  // AO and DoF lazy inits below. Without that, `setStageEnabled("TAA", true)`
  // no-ops on a null `_taaEffect` and `scene.taaEnabled = true` pays for the
  // velocity passes and the MSAA downgrade while producing no temporal
  // accumulation at all.
  //
  // The gate checks the live `pipeline.taaEffect` slot — `addTAA` is itself
  // idempotent — rather than a sticky `cache.taaInitialized` flag, so the
  // effect transparently re-adds after any pipeline recreate that nulls the
  // slot: an HDR toggle, a resize, or a device loss.
  const taaEnabled = scene?.taaEnabled === true;
  if (taaEnabled && !pipeline.taaEffect) {
    pipeline.addTAA(device, canvasFormat);
  }
  // Toggle-off is a clean bypass: `enabled = false` drops the effect
  // out of `execute()` and `hasActiveStages` while keeping the history
  // textures allocated (same policy as disabled bloom). On the
  // off→on rising edge, invalidate the stale history so the first
  // re-enabled frame doesn't blend 90% of an old scene back in.
  const taaFx = pipeline.taaEffect;
  if (taaFx && taaEnabled && !taaFx.enabled) {
    taaFx.resetHistory();
  }
  if (taaFx) {
    const taaUniforms = (
      collection as unknown as { taa?: { uniforms?: { tsrEnabled?: boolean } } }
    )?.taa?.uniforms;
    taaFx.tsrEnabled = Boolean(
      (scene as unknown as { tsrEnabled?: boolean })?.tsrEnabled ??
      taaUniforms?.tsrEnabled ??
      false,
    );
  }
  pipeline.setStageEnabled("TAA", taaEnabled);

  // Lazily create the WebGPU velocity-buffer motion-blur effect when
  // `scene.motionBlur` is true. Checking the live `pipeline.motionBlurEffect`
  // slot lets a pipeline recreation add it again. With the default false gate,
  // the effect is neither instantiated nor executed.
  const motionBlurEnabled =
    (scene as unknown as { motionBlur?: boolean })?.motionBlur === true;
  if (motionBlurEnabled && !pipeline.motionBlurEffect) {
    pipeline.addMotionBlur(device, canvasFormat);
  }
  pipeline.setStageEnabled("MotionBlur", motionBlurEnabled);
  if (taaEnabled || motionBlurEnabled) {
    updateTemporalEffectsFrameData(pipeline, scene);
  }

  // When TAA is active, disable FXAA (TAA provides superior AA).
  const fxaaEnabled = taaEnabled ? false : cache.fxaaEnabled;

  // --- FXAA ---
  pipeline.setStageEnabled("FXAA", fxaaEnabled);

  // HDR canvas output mode. When the user opts into wide-gamut HDR canvas
  // output the OS and display handle the gamut and tone curve, so:
  //
  // - tonemap is bypassed, since compressing HDR to SDR defeats the point;
  // - colorGrading and FXAA keep running with HDR-aware math, because the
  //   pipeline's `setHDROutputMode()` flips each stage's `hdrMode` uniform so
  //   the shaders grade and edge-detect in a Reinhard-compressed [0, 1)
  //   working space and emit linear HDR. Skipping them outright instead would
  //   cost the user grading and anti-aliasing entirely in HDR mode.
  //
  // HDR mode is opt-in through `scene.useHDRCanvasOutput = true` and requires
  // `scene.highDynamicRange = true`, the latter because it is what makes the
  // scene framebuffer rgba16float so the HDR data exists to forward. With
  // either gate off this falls through to the standard SDR pipeline.
  const sceneAny = scene as
    | {
        useHDRCanvasOutput?: boolean;
        highDynamicRange?: boolean;
        hdrCanvasColorSpace?: HdrCanvasColorSpace;
        context?: {
          hdrCanvasOutput?: boolean;
          negotiatedCanvasColorSpace?: NegotiatedCanvasColorSpace;
          setHDRCanvasColorSpace?: (cs: HdrCanvasColorSpace) => void;
        };
      }
    | undefined;
  if (
    sceneAny?.hdrCanvasColorSpace === "srgb-linear" ||
    sceneAny?.hdrCanvasColorSpace === "display-p3-linear"
  ) {
    sceneAny.context?.setHDRCanvasColorSpace?.(sceneAny.hdrCanvasColorSpace);
  }
  const hdrCanvasActive =
    sceneAny?.context?.hdrCanvasOutput !== undefined
      ? Boolean(sceneAny.context.hdrCanvasOutput)
      : sceneAny?.useHDRCanvasOutput === true;
  const hdrOutputMode = hdrCanvasActive && sceneAny?.highDynamicRange === true;
  pipeline.setHDROutputMode(hdrOutputMode);
  const negotiatedColorSpace: NegotiatedCanvasColorSpace =
    sceneAny?.context?.negotiatedCanvasColorSpace ??
    (hdrCanvasActive ? "srgb-linear" : "srgb");
  pipeline.setIdentityBlitColorMode(
    resolveIdentityBlitColorMode(
      hdrCanvasActive,
      hdrOutputMode,
      negotiatedColorSpace,
    ),
  );
  // WebGL's `PostProcessStageCollection.update()` assigns
  // `tonemapping.enabled = useHdr` every frame, but on WebGPU that update
  // early-returns into this feature renderer before the assignment, so the
  // tonemap gate would never engage under `scene.highDynamicRange = true` and
  // an un-tonemapped HDR frame would reach the SDR canvas. The same rule is
  // applied here and mirrored onto the collection's stage object and the
  // cache, so every observer agrees — the early sync's `_tonemapping.enabled`
  // read and `hasActiveWebGPUPostProcessStages` included. With
  // `highDynamicRange === false` the stage stays disabled.
  const useHdr = sceneAny?.highDynamicRange === true;
  if (collection._tonemapping) {
    collection._tonemapping.enabled = useHdr;
  }
  cache.tonemappingEnabled = useHdr;
  pipeline.setStageEnabled("Tonemap", useHdr && !hdrOutputMode);
  pipeline.setTonemappingMode(cache.tonemapMode);
  // Mirror `PostProcessStageCollection._exposure` into WebGPU tonemapping. The
  // collection defaults to 1.0; auto exposure multiplies its adaptive value by
  // this manual base.
  const userExposure = (collection as unknown as { _exposure?: number })
    ._exposure;
  pipeline.setTonemappingExposure(
    typeof userExposure === "number" ? userExposure : 1.0,
  );

  // Optional triangular-PDF dither runs in tonemapping before conversion to an
  // 8-bit canvas. `scene.ditherEnabled` defaults false; the disabled path writes
  // zero strength and leaves output unchanged. An rgba16float intermediate
  // preserves the sub-LSB noise until the final conversion, whereas a fully
  // 8-bit scene chain has already quantized its gradients before post-process.
  const ditherScene = scene as unknown as {
    ditherEnabled?: boolean;
    ditherStrength?: number;
  };
  const ditherOn = ditherScene?.ditherEnabled === true;
  const ditherStrength = ditherOn
    ? typeof ditherScene.ditherStrength === "number"
      ? ditherScene.ditherStrength
      : 1.0
    : 0.0;
  pipeline.setTonemapDither(ditherStrength);

  const lookScene = scene as unknown as {
    purkinjeEnabled?: boolean;
    purkinjeStrength?: number;
    scotopicTintStrength?: number;
    preExposureInvScale?: number;
  };
  const purkinjeStrength =
    lookScene?.purkinjeEnabled === true
      ? typeof lookScene.purkinjeStrength === "number"
        ? lookScene.purkinjeStrength
        : 0.65
      : typeof lookScene?.purkinjeStrength === "number"
        ? lookScene.purkinjeStrength
        : 0.0;
  if (
    purkinjeStrength > 0.0 ||
    (pipeline._tonemapPurkinjeStrength ?? 0.0) !== 0.0
  ) {
    pipeline.setTonemapPurkinje(
      purkinjeStrength,
      typeof lookScene?.scotopicTintStrength === "number"
        ? lookScene.scotopicTintStrength
        : 0.65,
    );
  }
  const preExpInv =
    typeof lookScene?.preExposureInvScale === "number"
      ? lookScene.preExposureInvScale
      : 0.0;
  if (
    (preExpInv > 0.0 && preExpInv !== 1.0) ||
    (pipeline._tonemapPreExposureInvScale ?? 0.0) !== 0.0
  ) {
    pipeline.setTonemapPreExposureInvScale(preExpInv);
  }

  // Color grading: lazily initialized on first enable. A scene-level opt-in
  // through `scene.colorGradingEnabled`, with an optional
  // `scene.colorGradingConfig`, mirroring the godRay scene-flag pattern. Off
  // by default, and the stage is not compiled or added until the first
  // enabled frame, so untouched scenes are unaffected. Runs after Tonemap in
  // the pipeline's single-pass chain; under HDR canvas output the pipeline's
  // `setHDROutputMode()` flips the stage into HDR-aware math.
  cache.colorGradingEnabled =
    (scene as unknown as { colorGradingEnabled?: boolean })
      ?.colorGradingEnabled === true;
  const colorGradingConfig = (
    scene as unknown as {
      colorGradingConfig?: import("./WebGPUPostProcessPipeline.js").ColorGradingConfig;
    }
  )?.colorGradingConfig;
  // Gated on the live stage slot, not a once-only latch: the resource
  // allocator replaces this whole pipeline on a `highDynamicRange` toggle, and
  // the replacement must get the stage back.
  if (cache.colorGradingEnabled && !pipeline.hasColorGradingStage) {
    pipeline.addColorGrading(
      device,
      canvasFormat,
      colorGradingConfig,
      useShaderF16,
    );
    cache.colorGradingInitialized = true;
    cache._colorGradingConfigRef = colorGradingConfig;
  } else if (
    cache.colorGradingEnabled &&
    colorGradingConfig !== cache._colorGradingConfigRef
  ) {
    // Runtime re-grade: assigning a NEW config object to
    // `scene.colorGradingConfig` replaces the full uniform block
    // (updateColorGradingUniforms preserves the pipeline-managed
    // hdrMode flag). Identity comparison keeps steady-state frames free.
    if (colorGradingConfig) {
      pipeline.updateColorGradingUniforms(colorGradingConfig);
    }
    cache._colorGradingConfigRef = colorGradingConfig;
  }
  pipeline.setStageEnabled("ColorGrading", cache.colorGradingEnabled);

  // Auto-exposure follows WebGL, which only runs the reduction when the user
  // opts in through `PostProcessStageCollection._autoExposureEnabled`,
  // default false. `addAutoExposure` is wired unconditionally on WebGPU and
  // `WebGPUAutoExposure.enabled` defaults true, so without syncing the flag
  // down WebGPU auto-exposes every frame. On a near-black HDR night sky the
  // adaptive exposure then collapses the whole frame to black — a measured
  // maximum luminance of 0 with it on, against 761 and five saturated
  // bloom-feeding star points with it off — crushing the bright catalog stars
  // and their bloom halos. Honouring the same opt-in flag WebGL uses makes
  // the two backends expose identically by default. Users who set
  // `autoExposure = true` get the adaptive path on both.
  pipeline.autoExposureEnabled =
    (collection as unknown as { _autoExposureEnabled?: boolean })
      ._autoExposureEnabled === true;

  // Bloom: lazily initialized on first enable, and again whenever the slot is
  // empty. Every re-add gate for the eleven effect slots that
  // `WebGPUPostProcessPipeline.initialize()` nulls tests the LIVE
  // `pipeline.*Effect` slot rather than a sticky `cache.*Initialized` flag: it
  // drops all eleven on a resize or HDR toggle, and a latch that only ever
  // fires once would leave the effect destroyed and unrevivable for the life
  // of the viewer (AR-009). ColorGrading's gate above tests its live stage
  // slot the same way. The `addX` methods are themselves idempotent, so the live-slot test is the
  // whole gate. All six WebGL bloom uniforms —
  // contrast, brightness, glowOnly, delta, sigma, stepSize — map one to one
  // onto the WebGPU effect. Feeding WebGL's brightness, which defaults to
  // -0.3, into a luminance threshold instead gives a negative threshold that
  // passes every pixel and blooms the whole scene at default uniforms.
  // `intensity` is a fork extra, an altitude-gate lever; 1.0 matches WebGL's
  // plain `bloom + color` composite.
  if (cache.bloomEnabled && !pipeline.bloomEffect) {
    const bloom = collection.bloom;
    pipeline.addBloom(
      device,
      canvasFormat,
      {
        contrast: numU(bloom?.uniforms?.contrast, 128.0),
        brightness: numU(bloom?.uniforms?.brightness, -0.3),
        delta: numU(bloom?.uniforms?.delta, 1.0),
        sigma: numU(bloom?.uniforms?.sigma, 2.0),
        stepSize: numU(bloom?.uniforms?.stepSize, 1.0),
        glowOnly: Boolean(bloom?.uniforms?.glowOnly ?? false),
        intensity: 1.0,
        useComputePyramid: Boolean(bloom?.uniforms?.useComputePyramid ?? false),
      },
      useShaderF16,
    );
    cache.bloomInitialized = true;
  }
  pipeline.setStageEnabled("Bloom", cache.bloomEnabled);

  // Update bloom config if it changed
  if (cache.bloomEnabled && pipeline.bloomEffect) {
    const bloom = collection.bloom;
    const newContrast = numU(bloom?.uniforms?.contrast, 128.0);
    const newBrightness = numU(bloom?.uniforms?.brightness, -0.3);
    const newDelta = numU(bloom?.uniforms?.delta, 1.0);
    const newSigma = numU(bloom?.uniforms?.sigma, 2.0);
    const newStepSize = numU(bloom?.uniforms?.stepSize, 1.0);
    const newGlowOnly = Boolean(bloom?.uniforms?.glowOnly ?? false);
    if (
      newContrast !== cache.bloomContrast ||
      newBrightness !== cache.bloomBrightness ||
      newDelta !== cache.bloomDelta ||
      newSigma !== cache.bloomSigma ||
      newStepSize !== cache.bloomStepSize ||
      newGlowOnly !== cache.bloomGlowOnly
    ) {
      pipeline.bloomEffect.updateConfig({
        contrast: newContrast,
        brightness: newBrightness,
        delta: newDelta,
        sigma: newSigma,
        stepSize: newStepSize,
        glowOnly: newGlowOnly,
      });
      cache.bloomContrast = newContrast;
      cache.bloomBrightness = newBrightness;
      cache.bloomDelta = newDelta;
      cache.bloomSigma = newSigma;
      cache.bloomStepSize = newStepSize;
      cache.bloomGlowOnly = newGlowOnly;
    }
  }

  // Lazily initialize ambient occlusion on first enable, then keep the effect
  // in step with the stage's uniforms. The add is gated on the LIVE
  // `pipeline.ambientOcclusionEffect` slot, so it fires again after a pipeline
  // recreate (resize, HDR toggle, device loss) nulls it; the config re-read on
  // that branch also refreshes `aoApplied`, so the diff baseline stays honest.
  // The gate must not latch the configuration too, or every write after the
  // first enabled frame is lost.
  if (cache.ambientOcclusionEnabled) {
    const aoApplied = (cache._aoConfigApplied ??=
      {} as AmbientOcclusionConfigValues);
    if (!pipeline.ambientOcclusionEffect) {
      readAmbientOcclusionConfigInto(collection.ambientOcclusion, aoApplied);
      pipeline.addAmbientOcclusion(
        device,
        canvasFormat,
        aoApplied,
        useShaderF16,
      );
      cache.aoIntensity = aoApplied.intensity;
      cache.aoBias = aoApplied.bias;
      cache.aoInitialized = true;
    } else {
      const aoNext = readAmbientOcclusionConfigInto(
        collection.ambientOcclusion,
        (cache._aoConfigScratch ??= {} as AmbientOcclusionConfigValues),
      );
      const outcome = propagateConfigIfChanged(
        pipeline.ambientOcclusionEffect,
        aoNext,
        aoApplied,
        AMBIENT_OCCLUSION_CONFIG_KEYS,
        (cache._aoConfigOutcome ??= {
          changed: false,
          buildOnlyChanged: null,
        }),
        AMBIENT_OCCLUSION_BUILD_ONLY_KEYS,
      );
      if (outcome.changed) {
        cache.aoIntensity = aoApplied.intensity;
        cache.aoBias = aoApplied.bias;
      }
      if (outcome.buildOnlyChanged !== null) {
        if (outcome.buildOnlyChanged === "algorithm") {
          rebuildAmbientOcclusion(
            pipeline as unknown as EffectRegistrationHost,
            device,
            canvasFormat,
            aoNext,
            useShaderF16,
          );
          Object.assign(aoApplied, aoNext);
          cache.aoIntensity = aoApplied.intensity;
          cache.aoBias = aoApplied.bias;
        }
      }
    }
  }
  pipeline.setStageEnabled("AmbientOcclusion", cache.ambientOcclusionEnabled);
  // Refresh the enabled effect with the overall camera frustum and the current
  // renderer-wide log-depth state.
  if (cache.ambientOcclusionEnabled) {
    updateAmbientOcclusionFrameData(pipeline, scene);
  }

  // Depth of Field: lazily initialized on first enable and re-added whenever
  // the live slot is empty, then kept in step with the stage's uniforms the
  // same way. Its uniforms come from the upstream DoF
  // composite stage located by `findDepthOfFieldStage`, since there is no
  // `collection._depthOfField` slot to read.
  if (cache.depthOfFieldEnabled) {
    const dof = findDepthOfFieldStage(collection);
    const dofApplied = (cache._dofConfigApplied ??=
      {} as DepthOfFieldConfigValues);
    if (!pipeline.depthOfFieldEffect) {
      readDepthOfFieldConfigInto(dof, dofApplied);
      pipeline.addDepthOfField(device, canvasFormat, dofApplied, useShaderF16);
      cache.dofInitialized = true;
    } else {
      const dofNext = readDepthOfFieldConfigInto(
        dof,
        (cache._dofConfigScratch ??= {} as DepthOfFieldConfigValues),
      );
      propagateConfigIfChanged(
        pipeline.depthOfFieldEffect,
        dofNext,
        dofApplied,
        DEPTH_OF_FIELD_CONFIG_KEYS,
        (cache._dofConfigOutcome ??= {
          changed: false,
          buildOnlyChanged: null,
        }),
      );
    }
  }
  pipeline.setStageEnabled("DepthOfField", cache.depthOfFieldEnabled);
  // Refresh the enabled effect with the overall camera frustum and the current
  // renderer-wide log-depth state.
  if (cache.depthOfFieldEnabled) {
    updateDepthOfFieldFrameData(pipeline, scene);
  }

  // User-supplied WGSL stages and the intercepted library built-ins.
  syncUserPostProcessStages(
    pipeline,
    collection,
    cache,
    device,
    canvasFormat,
    scene,
  );

  // SunHalo lazy init and per-frame state push. The gate checks the live
  // `pipeline.sunHaloEffect` slot rather than a sticky cache flag, so the
  // effect transparently re-adds after any pipeline recreate that nulls it —
  // an HDR toggle, a resize, a device loss — the same pattern the TAA
  // lazy-add uses.
  if (cache.sunHaloEnabled && !pipeline.sunHaloEffect) {
    pipeline.addSunHalo(device, canvasFormat);
    cache.sunHaloInitialized = true;
  }
  if (pipeline.sunHaloEffect) {
    pipeline.sunHaloEffect.enabled = cache.sunHaloEnabled;
    if (cache.sunHaloEnabled) {
      pushSunHaloFrameState(pipeline, scene);
    }
  }

  // The glow, added and pushed on the same live-slot pattern.
  if (cache.sunBloomEnabled && !pipeline.sunBloomEffect) {
    pipeline.addSunBloom(device, canvasFormat);
    cache.sunBloomInitialized = true;
  }
  if (pipeline.sunBloomEffect) {
    pipeline.sunBloomEffect.enabled = cache.sunBloomEnabled;
    if (cache.sunBloomEnabled) {
      pushSunBloomFrameState(pipeline, scene);
    }
  }

  // GodRay lazy init and per-frame sun UV update. Config can be supplied
  // through `scene.godRayConfig`. Skipped when the scene has no sun
  // configured, because the effect needs the sun's screen-space position to
  // orient the radial blur.
  const godRayConfig = (
    scene as unknown as {
      godRayConfig?: import("./WebGPUGodRayEffect.js").GodRayConfig;
    }
  )?.godRayConfig;
  if (cache.godRayEnabled && !pipeline.godRayEffect) {
    pipeline.addGodRay(device, canvasFormat, godRayConfig, useShaderF16);
    cache.godRayInitialized = true;
  }
  // GodRay's enable rides `pipeline.godRayEffect.enabled` directly.
  // `setStageEnabled` only recognizes the named slot stages — TAA, FXAA,
  // Bloom, Tonemap and the rest — and falls through to a no-op for any other
  // name, so routing the god ray through it would be a silent no-op and a
  // second, misleading enable surface.
  if (cache.godRayEnabled && pipeline.godRayEffect) {
    pipeline.godRayEffect.updateConfig(godRayConfig);
    // One determination, two consumers. `updateGodRaySunUV` publishes the
    // boolean to the shader as `params3.y` and returns it here, where it also
    // decides whether the two passes run.
    //
    // A sun the shaft cannot be built from normally skips both passes, which
    // is the cheap path and keeps default parity. `scene.godRayBehindCamera`
    // is the opt-in that keeps them running instead — additive WebGPU behind a
    // toggle, default off — so that a shader arm for the behind-camera case
    // has a live pass to run in. It is not a quality switch: with it off the
    // frame is identical to one with no god ray at all.
    const sunUsable = updateGodRaySunUV(pipeline, scene);
    const behindCameraOptIn =
      (scene as unknown as { godRayBehindCamera?: boolean })
        ?.godRayBehindCamera === true;
    pipeline.godRayEffect.enabled = sunUsable || behindCameraOptIn;
  } else if (pipeline.godRayEffect) {
    pipeline.godRayEffect.enabled = false;
  }

  // HeatShimmer lazy init, plus the per-frame clock, intensity and
  // continuous-render drive. Config can be supplied through
  // `scene.heatShimmerConfig`.
  if (cache.heatShimmerEnabled && !pipeline.heatShimmerEffect) {
    const cfg = (
      scene as unknown as {
        heatShimmerConfig?: import("./WebGPUHeatShimmerEffect.js").HeatShimmerConfig;
      }
    )?.heatShimmerConfig;
    pipeline.addHeatShimmer(device, canvasFormat, cfg);
    cache.heatShimmerInitialized = true;
  }
  if (cache.heatShimmerEnabled && pipeline.heatShimmerEffect) {
    pipeline.heatShimmerEffect.enabled = true;
    updateHeatShimmerFrameData(pipeline, scene);
  } else if (pipeline.heatShimmerEffect) {
    pipeline.heatShimmerEffect.enabled = false;
  }

  // ColdOptics lazy init, plus the per-frame camera, sun and inverse-matrix
  // push. Config can be supplied through `scene.coldOpticsConfig`.
  if (cache.coldOpticsEnabled && !pipeline.coldOpticsEffect) {
    const cfg = (
      scene as unknown as {
        coldOpticsConfig?: import("./WebGPUColdOpticsEffect.js").ColdOpticsConfig;
      }
    )?.coldOpticsConfig;
    pipeline.addColdOptics(device, canvasFormat, cfg);
    cache.coldOpticsInitialized = true;
  }
  if (cache.coldOpticsEnabled && pipeline.coldOpticsEffect) {
    pipeline.coldOpticsEffect.enabled = true;
    updateColdOpticsFrameData(pipeline, scene);
  } else if (pipeline.coldOpticsEffect) {
    pipeline.coldOpticsEffect.enabled = false;
  }

  // Unified aerial-perspective atmosphere, driven by the scene-level
  // `scene.aerialPerspective` flag, since upstream
  // `PostProcessStageCollection` has no slot for it. Lazily initialized on
  // first enable; per frame the configure pass pushes the camera, sun and
  // atmosphere uniforms and the Bruneton transmittance LUT view.
  cache.aerialPerspectiveEnabled =
    (scene as unknown as { aerialPerspective?: boolean })?.aerialPerspective ===
    true;
  if (cache.aerialPerspectiveEnabled && !pipeline.aerialPerspectiveEffect) {
    const cfg = (
      scene as unknown as {
        aerialPerspectiveConfig?: import("./WebGPUAerialPerspectiveEffect.js").AerialPerspectiveConfig;
      }
    )?.aerialPerspectiveConfig;
    pipeline.addAerialPerspective(device, canvasFormat, cfg);
    cache.aerialPerspectiveInitialized = true;
  }
  if (cache.aerialPerspectiveEnabled && pipeline.aerialPerspectiveEffect) {
    pipeline.aerialPerspectiveEffect.enabled = true;
    updateAerialPerspectiveFrameData(pipeline, scene);
  } else if (pipeline.aerialPerspectiveEffect) {
    pipeline.aerialPerspectiveEffect.enabled = false;
  }

  syncRealismStages(pipeline, scene, collection);
}

/**
 * Destroy WebGPU post-process resources.
 */
function destroyWebGPUPostProcessResources(
  collection: CesiumObjectWithWebGPUCache,
): void {
  destroyRealismStages(collection);
  collection._webgpuCache = undefined;
}

/**
 * Check if any post-process stages are active for WebGPU.
 */
function hasActiveWebGPUPostProcessStages(
  collection: CesiumObjectWithWebGPUCache,
): boolean {
  const cache = collection._webgpuCache as PostProcessCache | undefined;
  if (!cache || !cache.initialized) {
    return false;
  }
  return (
    cache.fxaaEnabled ||
    cache.tonemappingEnabled ||
    cache.ambientOcclusionEnabled ||
    cache.bloomEnabled ||
    cache.depthOfFieldEnabled ||
    cache.godRayEnabled ||
    cache.heatShimmerEnabled ||
    cache.coldOpticsEnabled ||
    cache.aerialPerspectiveEnabled ||
    cache.colorGradingEnabled ||
    hasActiveRealismStages(collection)
  );
}

export {
  updateWebGPUPostProcessStages,
  configureWebGPUPostProcessPipeline,
  destroyWebGPUPostProcessResources,
  hasActiveWebGPUPostProcessStages,
};
export default {
  updateWebGPUPostProcessStages,
  configureWebGPUPostProcessPipeline,
  destroyWebGPUPostProcessResources,
  hasActiveWebGPUPostProcessStages,
};
