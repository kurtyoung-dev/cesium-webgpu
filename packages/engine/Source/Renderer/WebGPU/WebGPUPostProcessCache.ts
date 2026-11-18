/**
 * The per-collection state the WebGPU post-process bridge keeps on
 * `PostProcessStageCollection._webgpuCache`, and its defaults.
 *
 * @module WebGPUPostProcessCache
 */

import { TonemapMode } from "./WebGPUPostProcessTonemapMode.js";
import type {
  AmbientOcclusionConfigValues,
  ConfigPropagationOutcome,
  DepthOfFieldConfigValues,
} from "./WebGPUPostProcessConfigSync.js";

export interface PostProcessCache {
  initialized: boolean;
  fxaaEnabled: boolean;
  tonemappingEnabled: boolean;
  tonemapMode: number;
  ambientOcclusionEnabled: boolean;
  bloomEnabled: boolean;
  depthOfFieldEnabled: boolean;
  // GodRay (volumetric light scattering) post-process. Activated by
  // `scene.godRayEnabled = true`, with an optional `scene.godRayConfig`; the
  // per-frame configure pass updates the sun screen UV from
  // `scene.sun.position` projected through the view-projection. A frame whose
  // sun is behind the camera, non-finite or grazing the camera plane skips
  // both passes unless `scene.godRayBehindCamera` opts back in — default off.
  godRayEnabled: boolean;
  godRayInitialized: boolean;
  // Screen-space solar halo, driven by `scene.sunBloom`, which defaults true
  // and is the same flag that gates WebGL's `SunPostProcess`. On WebGPU
  // `supportsLegacySunBloom` returns false, so the legacy allocation is
  // skipped and this effect is what consumes the flag.
  sunHaloEnabled: boolean;
  sunHaloInitialized: boolean;
  // The bright-pass glow half of the same chain, on the SAME `scene.sunBloom`
  // flag and the same visibility test. Both backends therefore carry the glow
  // at the shipped default, which is what makes their sun-region response
  // comparable at all.
  sunBloomEnabled: boolean;
  sunBloomInitialized: boolean;
  // HeatShimmer, an animated screen-space UV warp. Activated by
  // `scene.heatShimmerEnabled = true`, with intensity from
  // `scene.heatShimmerIntensity`; both are scene flags the atmospheric
  // auto-master pushes. The per-frame configure pass pushes the
  // elapsed-seconds clock and intensity and keeps the scene rendering.
  heatShimmerEnabled: boolean;
  heatShimmerInitialized: boolean;
  // ColdOptics, the 22-degree ice-crystal halo and sun-dog sky overlay.
  // Activated by `scene.coldOpticsEnabled = true`, with intensity from
  // `scene.coldOpticsIntensity`; both are scene flags the atmospheric
  // auto-master pushes from a sub-freezing temperature. The per-frame
  // configure pass pushes the camera, sun and inverse-matrix uniforms and
  // keeps the scene rendering.
  coldOpticsEnabled: boolean;
  coldOpticsInitialized: boolean;
  // Unified per-pixel atmosphere. Activated by `scene.aerialPerspective =
  // true`, with an optional `scene.aerialPerspectiveConfig`. The per-frame
  // configure pass pushes the camera, sun and atmosphere uniforms and the
  // Bruneton transmittance LUT view.
  aerialPerspectiveEnabled: boolean;
  aerialPerspectiveInitialized: boolean;
  // ColorGrading stage, a scene-level opt-in through
  // `scene.colorGradingEnabled = true` with an optional
  // `scene.colorGradingConfig`. Upstream `PostProcessStageCollection` has no
  // grading slot — WebGL only reaches grading through user-added custom
  // stages — so this mirrors the godRay scene-flag pattern instead. The stage
  // runs after Tonemap in the pipeline's single-pass chain; see the
  // ColorGrading.wgsl header and `WebGPUPostProcessPipeline.execute()`.
  colorGradingEnabled: boolean;
  colorGradingInitialized: boolean;
  // Last-applied config object reference — a NEW object assigned to
  // `scene.colorGradingConfig` at runtime replaces the full uniform block
  // via updateColorGradingUniforms() (identity check, so per-frame reads
  // of a stable object cost nothing).
  _colorGradingConfigRef?: object;
  // Track whether complex effects have been initialized on the pipeline
  bloomInitialized: boolean;
  aoInitialized: boolean;
  dofInitialized: boolean;
  // Track bloom and AO uniform values for dirty checking. The bloom set
  // mirrors all six `scene.postProcessStages.bloom.uniforms` one to one.
  // Written only by the configure pass: if
  // `updateWebGPUPostProcessStages` refreshed them, the configure-side dirty
  // check could never fire.
  bloomContrast: number;
  bloomBrightness: number;
  bloomDelta: number;
  bloomSigma: number;
  bloomStepSize: number;
  bloomGlowOnly: boolean;
  // The AO intensity and bias last pushed to the effect. Written by the
  // configure pass, which owns the AO dirty check for the same reason it owns
  // bloom's: refreshing them from the earlier-running sync pass would compare
  // fresh reads against values that pass has already updated, and no runtime
  // change could ever fire.
  aoIntensity: number;
  aoBias: number;
  // The full effect configuration last applied, and the scratch record each
  // frame's read fills. Two stable records per effect keep the per-frame
  // comparison off the allocation path; `undefined` until the effect is added.
  _aoConfigApplied?: AmbientOcclusionConfigValues;
  _aoConfigScratch?: AmbientOcclusionConfigValues;
  _dofConfigApplied?: DepthOfFieldConfigValues;
  _dofConfigScratch?: DepthOfFieldConfigValues;
  // The record each propagation attempt fills. Held per effect for the same
  // reason as the two above: the configure pass runs every frame, so returning
  // a fresh outcome object would be steady-state garbage.
  _aoConfigOutcome?: ConfigPropagationOutcome;
  _dofConfigOutcome?: ConfigPropagationOutcome;
  // Whether `_userStages` on the pipeline has been populated from
  // `scene.postProcessStages._stages`. Set on the first build and reset when the
  // user collection's stage list empties so the configure pass rebuilds.
  _userStagesBuilt?: boolean;
  // The user-stage list length last consumed by a (re)build, `undefined`
  // until the first one. Rebuilding only on the first build or on an emptied
  // list misses a runtime `postProcessStages.add(...)` — a list going from 1
  // to 2, or the first add after an empty-list first frame has already set
  // `_userStagesBuilt` — so neither the runtime WGSL stage compiles nor the
  // GLSL-drop warning fires. Tracking the length lets the configure pass
  // detect any add or remove and re-scan.
  _userStagesCount?: number;
  // The stage instances last consumed by a (re)build, `undefined` until the
  // first one. Count-only detection misses a same-frame `remove()` then
  // `add()` swap, where the count goes 1 to 0 to 1 between configure calls
  // and the previous stage's WGSL twin keeps running — cycling library
  // builtins through `stages.remove(old); stages.add(new)` renders the old
  // effect. Comparing element-wise identity against the live list catches any
  // composition change at equal length.
  _userStagesRefs?: unknown[];
}

export function getDefaultCache(): PostProcessCache {
  return {
    initialized: false,
    fxaaEnabled: false,
    // False by default, matching WebGL's `PostProcessStageCollection`, whose
    // constructor sets `tonemapping.enabled = false` and lets `update` turn it
    // on when needed.
    //
    // Defaulting to true instead makes the Tonemap stage run Reinhard plus an
    // sRGB encode on every frame of an SDR bgra8unorm pipeline: linear globe
    // imagery at (0.1, 0.2, 0.4) reaches the canvas as roughly
    // (0.725, 0.831, 0.902), which is the whole frame washed out.
    //
    // WebGL flips `tonemap.enabled` to true only when `useHdr` is true. The
    // sync layer below honours that through the `_tonemapping.enabled` read,
    // but if the WebGL collection has never been touched — for instance when
    // the WebGPU feature renderer for the post-process collection runs before
    // `PostProcessStageCollection`'s constructor has finished setting
    // `_tonemapping` — the cache keeps this default. False matches
    // SDR-by-default, and HDR turns it on through the `cache.tonemappingEnabled`
    // read below.
    tonemappingEnabled: false,
    tonemapMode: TonemapMode.REINHARD,
    ambientOcclusionEnabled: false,
    bloomEnabled: false,
    depthOfFieldEnabled: false,
    godRayEnabled: false,
    godRayInitialized: false,
    sunHaloEnabled: false,
    sunHaloInitialized: false,
    sunBloomEnabled: false,
    sunBloomInitialized: false,
    heatShimmerEnabled: false,
    heatShimmerInitialized: false,
    coldOpticsEnabled: false,
    coldOpticsInitialized: false,
    aerialPerspectiveEnabled: false,
    aerialPerspectiveInitialized: false,
    colorGradingEnabled: false,
    colorGradingInitialized: false,
    bloomInitialized: false,
    aoInitialized: false,
    dofInitialized: false,
    // WebGL defaults from PostProcessStageLibrary.createBloomStage
    // (contrast/brightness) + createBlur (delta/sigma/stepSize).
    bloomContrast: 128.0,
    bloomBrightness: -0.3,
    bloomDelta: 1.0,
    bloomSigma: 2.0,
    bloomStepSize: 1.0,
    bloomGlowOnly: false,
    aoIntensity: 3.0,
    aoBias: 0.1,
  };
}
