/**
 * Environmental-effects orchestration for `WebGPUSceneRenderer`.
 *
 * Composites onto the post-processed scene snapshot after all geometry and
 * display-space post-processing passes. Order is fixed:
 *
 *   1. Procedural Clouds — volumetric ray-marched clouds
 *      (atmosphere-level, behind geometry).
 *   2. NPR outlines and contact shadows — optional screen-space overlays.
 *   3. Screen-Space Reflections — surface reflections.
 *   4. Weather Particles — GPU compute rain/snow/fog/hail + render.
 *   5. Volumetric Fog — froxel-grid populate + composite.
 *
 * Pre-tonemap HDR frames composite before the tone map instead, in a
 * different order: contact shadows and SSR, which shade the opaque surface,
 * run first; the caller's aerial-perspective stage follows; then the clouds
 * and the stages in the air or on the screen.
 *
 * Each stage is independently feature-gated:
 *   - Procedural Clouds: a VOLUMETRIC `CloudCollection` (the managed
 *     `globe.defaultCloudCollection` or a user collection).
 *   - SSR: `scene._enableSSR`.
 *   - Weather particles: manual weather or precipitation observed at the active camera.
 *   - Volumetric Fog: `frameState.atmosphericConditions.volumetricFog.enabled`
 *     (default false, so unsubscribed users pay zero cost).
 *
 * Each stage is wrapped in its own try/catch so one failing effect
 * doesn't take down the rest of the chain — failures are logged via
 * `context.log("warn", ...)` and the default render pass resumes
 * even on the catch path so subsequent passes see a consistent state.
 *
 * The function takes no `this` dependencies on the scene renderer, so it is a
 * pure free function over the render-frame config.
 *
 * @module WebGPUSceneRendererEnvironmentalEffects
 */

import { withdrawCloudShadows } from "./WebGPUSceneRendererGlobePreparation.js";
import type { CloudFogCapture } from "./WebGPUCloudCacheTypes.js";
import FeatureRendererKey from "../FeatureRendererKey.js";
import { isConvertedCloudLogDepth } from "./WebGPUDepthConfig.js";
import { attachCloudPreviewPresentation } from "./WebGPUCloudPreviewContinuity.js";
import {
  hasViewPrecipitationDemand,
  resolveViewPrecipitation,
} from "../../Scene/AtmosphericEffects.js";
import type {
  FeatureRenderer,
  VolumetricCloudRequest,
} from "../GraphicsContext.js";
import {
  beginCloudFrameAttempt,
  finishNegativeCloudFrameAttempt,
  publishCloudIblCoverage,
  reportCloudLifecycleError,
} from "./WebGPUProceduralCloudRenderer.js";
import {
  beginEnvironmentalEffectsComposition,
  beginPreTonemapHdrEnvironmentalComposition,
  commitEnvironmentalFullscreenStage,
  commitEnvironmentalInPlaceStage,
  presentEnvironmentalEffectsComposition,
  resolvePreTonemapHdrCompositionResult,
  selectEnvironmentalWeatherRoute,
  type EnvironmentalCompositionState,
  type PreTonemapHdrCompositionResult,
} from "./WebGPUEnvironmentalEffectsCompositor.js";
import {
  consumeActiveWeatherView,
  markWeatherViewActive,
} from "./WebGPUSceneRendererEnvironmentDemand.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRenderer.js";

export interface ResolvedCloudFramePlan {
  readonly frameNumber: number;
  readonly view: object | null;
  readonly request: VolumetricCloudRequest | null;
  readonly config: CloudVolumetricsConfig | undefined;
  readonly active: boolean;
  readonly captureRequested: boolean;
}

export interface CloudFramePreparationOutcome {
  readonly kind: "prepared" | "negative";
  readonly plan: ResolvedCloudFramePlan;
  readonly maskView: GPUTextureView | null;
  readonly reason?: CloudFrameNegativeReason;
}

export type CloudFrameNegativeReason =
  | "feature-not-ready"
  | "missing-device"
  | "missing-encoder"
  | "missing-raw-color"
  | "missing-depth"
  | "culled"
  | "march-budget-exceeded"
  | "resource-not-ready"
  | "preparation-busy"
  | "encoder-mismatch"
  | "encoder-abandoned";

export type CloudFrameOutcomeNegativeReason =
  CloudFrameNegativeReason | "inactive" | "preparation-failed";

export interface ProceduralCloudFrameRenderer {
  prepareCloudFrameAndEncodeMask?(
    context: WebGPURenderFrameConfig["context"],
    frameState: CesiumFrameState,
    attempt: unknown,
    rawColorView: GPUTextureView,
    depthView: GPUTextureView,
    config: CloudVolumetricsConfig,
    captureRequested: boolean,
    outputFormat?: GPUTextureFormat,
    beforeGlobe?: boolean,
  ): unknown;
  isPreparedCloudFrame?(
    outcome: CloudFramePreparationOutcome,
    plan: ResolvedCloudFramePlan,
  ): boolean;
  completePreparedCloudMask?(outcome: CloudFramePreparationOutcome): void;
  executePreparedCloudFrame?(
    context: WebGPURenderFrameConfig["context"],
    frameState: CesiumFrameState,
    displayColorView: GPUTextureView,
    depthView: GPUTextureView,
    outputView: GPUTextureView,
    outcome: CloudFramePreparationOutcome,
    fog?: CloudFogCapture,
  ): boolean;
  cancelPreparedCloudFrame?(outcome: CloudFramePreparationOutcome): void;
}

export interface EnvironmentalCloudFrameOutcome {
  readonly plan: ResolvedCloudFramePlan;
  readonly renderer: ProceduralCloudFrameRenderer | null;
  readonly preparation: CloudFramePreparationOutcome | null;
  readonly negativeReason: CloudFrameOutcomeNegativeReason | null;
  readonly displaySnapshotView: GPUTextureView | null;
  readonly fullscreenStages?: EnvironmentalFullscreenStages | null;
  readonly depthView?: GPUTextureView | null;
}

interface EnvironmentalFullscreenStages {
  readonly cloud: boolean;
  readonly normals: GPUTextureView | null;
  readonly outlines?: FeatureRenderer;
  readonly contact?: FeatureRenderer;
  readonly reflections?: FeatureRenderer;
  readonly aurora?: FeatureRenderer;
  readonly fog?: FeatureRenderer;
}

/** Selects eligible readers once, after post-processing has settled the cloud preparation. */
export function resolveEnvironmentalFullscreenStages(
  config: WebGPURenderFrameConfig,
  cloudFrame: EnvironmentalCloudFrameOutcome,
): EnvironmentalFullscreenStages | null {
  const { scene, context } = config;
  if (!context._depthStencilView || !context.currentTextureView) {
    return null;
  }
  const effects = scene as typeof scene & {
    _enableNPROutlines?: boolean;
    _enableContactShadows?: boolean;
    _view: {
      gBufferFramebuffer?: { normalRoughnessTexture?: GPUTextureView | null };
    };
  };
  const normals =
    effects._view?.gBufferFramebuffer?.normalRoughnessTexture ?? null;
  const conditions = scene._frameState.atmosphericConditions;
  const outlines =
    effects._enableNPROutlines && normals
      ? context.getFeatureRenderer(FeatureRendererKey.NPR_OUTLINES)
      : undefined;
  const contact =
    effects._enableContactShadows && normals
      ? context.getFeatureRenderer(FeatureRendererKey.CONTACT_SHADOWS)
      : undefined;
  const reflections = scene._enableSSR
    ? context.getFeatureRenderer(FeatureRendererKey.SCREEN_SPACE_REFLECTIONS)
    : undefined;
  const aurora =
    (scene as { aurora?: { enabled?: boolean } }).aurora?.enabled === true
      ? context.getFeatureRenderer(FeatureRendererKey.AURORA)
      : undefined;
  const fog =
    conditions?.volumetricFog?.enabled ||
    conditions?.effects?.groundFog?.enabled
      ? context.getFeatureRenderer(FeatureRendererKey.VOLUMETRIC_FOG)
      : undefined;
  const cloud = isPreparedCloudFrameOutcome(cloudFrame);
  if (!(
    cloud ||
    outlines?.execute ||
    contact?.execute ||
    reflections?.execute ||
    aurora?.execute ||
    (fog?.update && fog.composite)
  )) {
    return null;
  }
  return { cloud, normals, outlines, contact, reflections, aurora, fog };
}

export function isPreparedCloudFrameOutcome(
  outcome: EnvironmentalCloudFrameOutcome,
): boolean {
  return (
    outcome.preparation !== null &&
    outcome.renderer?.isPreparedCloudFrame?.(
      outcome.preparation,
      outcome.plan,
    ) === true &&
    typeof outcome.renderer?.executePreparedCloudFrame === "function"
  );
}

export function resolveCloudFramePlan(
  config: Pick<WebGPURenderFrameConfig, "scene" | "context">,
  captureRequested: boolean,
): ResolvedCloudFramePlan {
  const { scene, context } = config;
  const frameState = scene._frameState;
  const view = scene._view ?? null;
  const request = context.consumeVolumetricCloudRequest();
  let chosenRequest: VolumetricCloudRequest | null = null;
  let cloudConfig: CloudVolumetricsConfig | undefined;

  if (request?.enabled === true) {
    chosenRequest = request;
    cloudConfig = request as unknown as CloudVolumetricsConfig;
  } else {
    const managed = (
      scene.globe as unknown as {
        defaultCloudCollection?: {
          show?: boolean;
          renderMode?: number;
          volumetric?: { enabled?: boolean };
          _resolveVolumetricConfig?: () => CloudVolumetricsConfig;
        };
      }
    )?.defaultCloudCollection;
    if (
      managed?.renderMode === 1 &&
      managed.show !== false &&
      managed.volumetric?.enabled === true &&
      managed._resolveVolumetricConfig
    ) {
      try {
        cloudConfig = managed._resolveVolumetricConfig();
      } catch (error: unknown) {
        reportCloudLifecycleError(
          context,
          "Managed cloud configuration resolution failed.",
          error,
        );
      }
    }
  }

  const active = cloudConfig !== undefined;
  // Views without a globe or an early terrain pass first resolve here.
  if (cloudConfig?.cloudCastShadows !== true) {
    withdrawCloudShadows(context);
  }
  // The sky atmosphere updates before primitives publish next frame's request
  // and after this pass consumed this frame's, so it reads this record
  // (WebGPUSkyAtmosphereRenderer volumetricCloudsActive) instead of the
  // request. Clouds off never records, so the sky keeps the base path.
  if (active) {
    context.noteVolumetricCloudFrame?.(frameState.frameNumber);
  }
  return Object.freeze({
    frameNumber: frameState.frameNumber,
    view,
    request: chosenRequest,
    config: cloudConfig,
    active,
    captureRequested: active && captureRequested,
  });
}

export function beginResolvedCloudFrameAttempt(
  config: Pick<WebGPURenderFrameConfig, "scene" | "context">,
  plan: ResolvedCloudFramePlan,
): unknown {
  return beginCloudFrameAttempt(config.context, config.scene._frameState, plan);
}

export function finishResolvedCloudFrameAttempt(
  attempt: unknown,
  reason: CloudFrameNegativeReason,
): unknown {
  return finishNegativeCloudFrameAttempt(attempt, reason);
}

export function publishResolvedCloudFrameIbl(
  config: Pick<WebGPURenderFrameConfig, "scene" | "context">,
  plan: ResolvedCloudFramePlan,
): void {
  publishCloudIblCoverage(
    config.context,
    plan.active ? plan.config : undefined,
    config.scene._frameState,
  );
}

/**
 * Legacy flat `scene.weatherType` index → renderer particle-type string. Matches
 * the documented `0=rain, 1=snow, 2=fog, 3=hail` convention (see `Scene.js`
 * `weatherType` JSDoc) and the renderer's own `WEATHER_TYPES` map. Out-of-range
 * → `"rain"` (the renderer's own fallback). Kept local because it's the legacy
 * flat-field convention; the hierarchy's `PrecipitationType` (0=none) mapping
 * lives in `AtmosphericEffects.ts`.
 */
const WEATHER_TYPE_STRINGS: readonly string[] = ["rain", "snow", "fog", "hail"];

interface SceneWeatherTuningFields {
  weatherType?: number | string;
  weatherMaxParticles?: number;
  weatherParticleLifetime?: number;
  weatherParticleSize?: number;
  weatherTurbulence?: number;
  weatherSpawnRadius?: number;
  weatherGroundAltitude?: number;
  weatherHumidity?: number;
}

function resolveWeatherTypeName(
  rawType: number | string | undefined,
): "rain" | "snow" | "fog" | "hail" {
  if (typeof rawType === "string") {
    const normalized = rawType.trim().toLowerCase();
    if (
      normalized === "rain" ||
      normalized === "snow" ||
      normalized === "fog" ||
      normalized === "hail"
    ) {
      return normalized;
    }
  }
  if (typeof rawType === "number" && Number.isFinite(rawType)) {
    const mapped = WEATHER_TYPE_STRINGS[rawType | 0];
    if (
      mapped === "rain" ||
      mapped === "snow" ||
      mapped === "fog" ||
      mapped === "hail"
    ) {
      return mapped;
    }
  }
  return "rain";
}

/**
 * Build the WebGPU weather renderer's `CesiumWeatherConfig` from the flat
 * `scene.weather*` fields. These are the fields the
 * `atmosphericConditions.weather` facade writes and the automatic precipitation
 * master pushes, so this is the single control surface that drives the particle
 * renderer for both the manual and automatic paths.
 *
 * @param scene - The Cesium scene carrying the flat weather fields.
 * @returns A `CesiumWeatherConfig` the renderer can read directly.
 */
export function buildWeatherConfig(
  scene: WebGPURenderFrameConfig["scene"],
  precipitation: ReturnType<typeof resolveViewPrecipitation>,
  view: object,
): CesiumWeatherConfig {
  const tuning = scene as unknown as SceneWeatherTuningFields;
  const position = scene._frameState?.camera?.positionCartographic;
  const globe = scene.globe as
    | (CesiumGlobe & {
        getHeight?(
          position: CesiumCamera["positionCartographic"],
        ): number | undefined;
      })
    | undefined;
  const height = position && globe?.getHeight?.(position);
  const wind = scene.weatherWindDirection;
  return {
    ...precipitation,
    view,
    enabled: precipitation?.enabled ?? scene._enableWeather === true,
    type: resolveWeatherTypeName(precipitation?.type ?? tuning.weatherType),
    intensity: precipitation?.intensity ?? scene.weatherIntensity ?? 0.5,
    windSpeed: scene.weatherWindSpeed ?? 10.0,
    windDirection: {
      x: wind?.x ?? 1,
      y: wind?.y ?? 0,
      z: wind?.z ?? 0,
    } as CesiumCartesian3,
    maxParticles: tuning.weatherMaxParticles ?? 50000,
    particleLifetime: tuning.weatherParticleLifetime ?? 5.0,
    particleSize: tuning.weatherParticleSize ?? 1.0,
    turbulence: tuning.weatherTurbulence ?? 0.3,
    spawnRadius: tuning.weatherSpawnRadius ?? 500,
    groundAltitude:
      tuning.weatherGroundAltitude ??
      (typeof height === "number" && Number.isFinite(height) ? height : 0),
    humidity: tuning.weatherHumidity ?? 0.5,
    densityScale: scene.weatherDensityScale,
    snowCover: scene.weatherSnowCover,
    cloudBaseMeters: scene.weatherCloudBaseMeters,
  };
}

export interface EnvironmentalEffectsExecutionOptions {
  readonly preTonemapHdr?: boolean;
  readonly preTonemapSourceView?: GPUTextureView;
  readonly width?: number;
  readonly height?: number;
  /**
   * Draws aerial perspective from `sourceView` into `targetView` and returns
   * true when it recorded the pass. Pre-tonemap HDR frames run it after
   * contact shadows and SSR and before the clouds.
   */
  readonly applyAerialPerspective?: (
    sourceView: GPUTextureView,
    targetView: GPUTextureView,
    targetFormat: GPUTextureFormat,
  ) => boolean;
}

export type PreTonemapHdrEnvironmentalResult = PreTonemapHdrCompositionResult;

/** Returns true when any environmental or cloud pass has active demand this frame. */
export function hasActiveEnvironmentalEffects(
  config: WebGPURenderFrameConfig,
  cloudFrame: EnvironmentalCloudFrameOutcome,
  fullscreenStages?: EnvironmentalFullscreenStages | null,
): boolean {
  const resolved =
    fullscreenStages === undefined
      ? resolveEnvironmentalFullscreenStages(config, cloudFrame)
      : fullscreenStages;
  if (resolved !== null) {
    return true;
  }
  const { scene, context } = config;
  const weatherScene = scene as Parameters<typeof resolveViewPrecipitation>[0];
  if (hasViewPrecipitationDemand(weatherScene)) {
    const precipitation = resolveViewPrecipitation(
      weatherScene,
      scene._frameState?.camera?.positionCartographic,
    );
    if (
      precipitation?.enabled &&
      context.getFeatureRenderer(FeatureRendererKey.WEATHER_PARTICLES)?.update
    ) {
      return true;
    }
  }
  if ((scene as { aurora?: { enabled?: boolean } }).aurora?.enabled === true) {
    return true;
  }
  return false;
}

/**
 * Runs the stages that shade the opaque surface: contact shadows, then
 * screen-space reflections. Each reads the composition's current source.
 */
function runSurfaceShadingStages(
  config: WebGPURenderFrameConfig,
  fullscreen: EnvironmentalFullscreenStages | null | undefined,
  composition: EnvironmentalCompositionState | null,
  depthView: GPUTextureView,
  targetFormat: GPUTextureFormat,
): void {
  if (!fullscreen || !composition) {
    return;
  }
  const { scene, context } = config;
  const frameState = scene._frameState;
  const normalView = fullscreen.normals;
  if (fullscreen.contact && normalView) {
    const contactFR = fullscreen.contact;
    if (contactFR?.execute) {
      try {
        const recorded =
          (contactFR.execute as unknown as (...args: unknown[]) => unknown)(
            context,
            frameState,
            composition.sourceView,
            depthView,
            normalView,
            composition.targetView,
            scene,
            targetFormat,
          ) === true;
        commitEnvironmentalFullscreenStage(composition, recorded);
      } catch (e: unknown) {
        context.log?.(
          "warn",
          `Contact shadows failed: ${(e as Error).message}`,
        );
      }
    }
  }

  if (fullscreen.reflections) {
    const ssrFR = fullscreen.reflections;
    if (ssrFR?.execute) {
      try {
        const recorded =
          (ssrFR.execute as unknown as (...args: unknown[]) => unknown)(
            context,
            frameState,
            composition.sourceView,
            depthView,
            normalView ?? undefined,
            composition.targetView,
            scene,
            targetFormat,
          ) === true;
        commitEnvironmentalFullscreenStage(composition, recorded);
      } catch (e: unknown) {
        context.log?.("warn", `SSR failed: ${(e as Error).message}`);
      }
    }
  }
}

/**
 * Run the environmental-effects chain for the current frame.
 *
 * @param config - The render-frame config emitted by `executeCommands`.
 *   `config.context` must have an active default render pass (the
 *   chain ends/resumes around effects that need to sample depth).
 */
export function executeEnvironmentalEffects(
  config: WebGPURenderFrameConfig,
  cloudFrame: EnvironmentalCloudFrameOutcome,
  options?: EnvironmentalEffectsExecutionOptions,
): PreTonemapHdrEnvironmentalResult | null {
  const { scene, context } = config;
  const frameState = scene._frameState;
  const preTonemapHdr = options?.preTonemapHdr === true;
  const targetFormat: GPUTextureFormat = preTonemapHdr
    ? "rgba16float"
    : context.presentationFormat || "bgra8unorm";

  // Texture views needed by all environmental effects.
  //
  // The caller supplies this view only after copying the current post-processed
  // canvas into it. A missing view disables full-screen environmental stages;
  // they must not consume a previous frame's snapshot or raw scene color.
  const snapshotView = cloudFrame.displaySnapshotView ?? undefined;
  const depthView: GPUTextureView | undefined = context._depthStencilView;
  const outputView: GPUTextureView | undefined = context.currentTextureView;

  if (!depthView || !outputView) {
    return null;
  }

  // The post-frustum snapshot copy normally leaves no pass active. End one
  // defensively once here, then keep every offscreen effect on the shared frame
  // encoder. The canvas is resumed at most once, at the composition tail.
  context.endCurrentRenderPass?.();

  const fullscreen =
    !snapshotView && !preTonemapHdr
      ? null
      : cloudFrame.fullscreenStages === undefined
        ? resolveEnvironmentalFullscreenStages(config, cloudFrame)
        : cloudFrame.fullscreenStages;
  const normalView = fullscreen?.normals;
  const fogActive = !!(fullscreen?.fog?.update && fullscreen.fog.composite);

  // Only the real post-process snapshot has the RENDER_ATTACHMENT usage needed
  // to serve as side A. A missing snapshot is an early-frame readiness case;
  // full-screen effects wait rather than sample/render aliasing the canvas.
  let composition: EnvironmentalCompositionState | null = null;
  if (preTonemapHdr) {
    const hdrCtx = context as unknown as {
      _canvas?: { width?: number; height?: number };
    };
    const hdrW = options?.width ?? hdrCtx._canvas?.width ?? 0;
    const hdrH = options?.height ?? hdrCtx._canvas?.height ?? 0;
    if (options?.preTonemapSourceView && hdrW > 0 && hdrH > 0) {
      composition = beginPreTonemapHdrEnvironmentalComposition(
        context,
        options.preTonemapSourceView,
        hdrW,
        hdrH,
      );
    }
  } else if (fullscreen && snapshotView) {
    composition = beginEnvironmentalEffectsComposition(context, snapshotView);
  }
  let compositionPresented = false;
  let cloudContributed = false;
  let fogCapture: CloudFogCapture | undefined;

  // Pre-tonemap HDR frames shade the opaque surface first, then apply aerial
  // perspective over it, so the clouds and the stages in the air or on the
  // screen composite over the hazed surface and are not hazed themselves.
  if (preTonemapHdr) {
    runSurfaceShadingStages(
      config,
      fullscreen,
      composition,
      depthView,
      targetFormat,
    );
    const applyAerialPerspective = options?.applyAerialPerspective;
    if (
      applyAerialPerspective &&
      composition?.sourceView &&
      composition.targetView
    ) {
      try {
        commitEnvironmentalFullscreenStage(
          composition,
          applyAerialPerspective(
            composition.sourceView,
            composition.targetView,
            targetFormat,
          ),
        );
      } catch (e: unknown) {
        context.log?.(
          "warn",
          `Aerial perspective failed: ${(e as Error).message}`,
        );
      }
    }
  }

  // 1. Procedural clouds. Every full-screen stage consumes the previous graph
  // result and writes the opposite texture. A culled/not-ready stage returns
  // false and therefore does not advance the graph. Where the context was
  // created with `pruneFrustumSliceWork` and clouds are the sole SDR
  // environmental stage, with no following fullscreen or precipitation stage,
  // they composite straight into the swapchain view, which skips the ping
  // target and the terminal canvas blit.
  if (fullscreen?.cloud && composition) {
    const cloudFR = cloudFrame.renderer;
    const preparation = cloudFrame.preparation;
    if (cloudFR?.executePreparedCloudFrame && preparation) {
      const weatherSceneCheck = scene as Parameters<
        typeof resolveViewPrecipitation
      >[0];
      // Separate cloud light from the background only when no intermediate
      // layer can replace the contribution before fog is composed.
      const uninterruptedCloud =
        !fullscreen.outlines &&
        !fullscreen.contact &&
        !fullscreen.reflections &&
        !fullscreen.aurora &&
        !hasViewPrecipitationDemand(weatherSceneCheck);
      if (fogActive && uninterruptedCloud) {
        fogCapture = {};
      }
      const soleCloudDirectCanvas =
        context._options?.pruneFrustumSliceWork === true &&
        !preTonemapHdr &&
        !fogActive &&
        uninterruptedCloud &&
        context.currentTextureView !== null &&
        context.currentTextureView !== undefined &&
        composition.sourceView !== context.currentTextureView;
      const cloudTargetView = soleCloudDirectCanvas
        ? context.currentTextureView!
        : composition.targetView;
      try {
        const recorded = cloudFR.executePreparedCloudFrame(
          context,
          frameState,
          composition.sourceView,
          cloudFrame.depthView ?? depthView,
          cloudTargetView,
          preparation,
          fogCapture,
        );
        cloudContributed = recorded;
        if (soleCloudDirectCanvas && recorded) {
          compositionPresented = true;
          context.markCanvasContentWritten?.();
        } else {
          commitEnvironmentalFullscreenStage(composition, recorded);
        }
      } catch (e: unknown) {
        reportCloudLifecycleError(
          context,
          "Procedural cloud composite failed.",
          e,
        );
      }
    }
  }

  // 2. NPR outlines. In frames composited after the tone map, contact shadows
  // and then SSR follow them below; pre-tonemap HDR frames ran those two
  // before aerial perspective and the clouds. Each stage sees the prior result.
  if (fullscreen?.outlines && normalView && composition) {
    const nprFR = fullscreen.outlines;
    if (nprFR?.execute) {
      try {
        const recorded =
          (nprFR.execute as unknown as (...args: unknown[]) => unknown)(
            context,
            frameState,
            composition.sourceView,
            depthView,
            normalView,
            composition.targetView,
            scene,
            targetFormat,
          ) === true;
        commitEnvironmentalFullscreenStage(composition, recorded);
      } catch (e: unknown) {
        context.log?.("warn", `NPR outlines failed: ${(e as Error).message}`);
      }
    }
  }

  // Pre-tonemap HDR frames ran contact shadows and SSR before the clouds.
  if (!preTonemapHdr) {
    runSurfaceShadingStages(
      config,
      fullscreen,
      composition,
      depthView,
      targetFormat,
    );
  }

  // 3. Weather geometry has an explicit composition point before fog: after
  // SSR in frames composited after the tone map, after the NPR outlines in
  // pre-tonemap HDR frames.
  // It does not sample scene color, so when fog follows it draws in-place into
  // the graph's current side. With no following fog the fast path applies:
  // weather alone draws directly to the canvas with no ping texture or final
  // blit; when prior full-screen effects exist, they are presented once and
  // weather is appended to that same tail canvas pass.
  const weatherScene = scene as Parameters<typeof resolveViewPrecipitation>[0];
  const weatherView = scene._view ?? frameState.camera ?? context;
  try {
    const precipitation = hasViewPrecipitationDemand(weatherScene)
      ? resolveViewPrecipitation(
          weatherScene,
          frameState.camera?.positionCartographic,
        )
      : undefined;
    if (precipitation?.enabled) {
      const weatherFR = context.getFeatureRenderer(
        FeatureRendererKey.WEATHER_PARTICLES,
      );
      if (weatherFR?.update) {
        const weatherConfig = buildWeatherConfig(
          scene,
          precipitation,
          weatherView,
        );
        weatherFR.update(context, frameState, weatherConfig);
        markWeatherViewActive(context, weatherView);
        if (weatherFR.render) {
          const weatherRoute =
            preTonemapHdr && composition
              ? "offscreen-before-fog"
              : selectEnvironmentalWeatherRoute(
                  fogActive,
                  composition !== null,
                  composition?.wrote === true,
                );
          if (weatherRoute === "offscreen-before-fog" && composition) {
            const weatherContext = context as unknown as {
              _depthTextureView?: GPUTextureView | null;
              depthFormat?: GPUTextureFormat;
              _clearDepth?: number;
            };
            const weatherDepth = weatherContext._depthTextureView;
            if (weatherDepth && composition.sourceView) {
              const depthFormat =
                weatherContext.depthFormat ?? "depth24plus-stencil8";
              const depthAttachment: GPURenderPassDepthStencilAttachment = {
                view: weatherDepth,
                depthLoadOp: "load",
                depthStoreOp: "store",
              };
              if (depthFormat.includes("stencil")) {
                depthAttachment.stencilLoadOp = "load";
                depthAttachment.stencilStoreOp = "store";
              }
              const pass = context.beginRenderPass({
                label: "EnvironmentalEffects weather composition pass",
                colorAttachments: [
                  {
                    view: composition.sourceView,
                    loadOp: "load",
                    storeOp: "store",
                  },
                ],
                depthStencilAttachment: depthAttachment,
              });
              if (pass) {
                const recorded =
                  (
                    weatherFR.render as unknown as (
                      ...args: unknown[]
                    ) => unknown
                  )(context, frameState, weatherConfig, pass, targetFormat) ===
                  true;
                context.endCurrentRenderPass();
                commitEnvironmentalInPlaceStage(composition, recorded);
              }
            }
          } else {
            if (weatherRoute === "present-then-canvas" && composition) {
              compositionPresented = presentEnvironmentalEffectsComposition(
                context,
                composition,
              );
            }
            const priorCompositionReady =
              composition?.wrote !== true || compositionPresented;
            if (priorCompositionReady) {
              const pass =
                context.currentRenderPassEncoder ??
                context.resumeDefaultRenderPass();
              if (pass) {
                (
                  weatherFR.render as unknown as (...args: unknown[]) => unknown
                )(context, frameState, weatherConfig, pass);
              }
            }
          }
        }
      }
    } else if (consumeActiveWeatherView(context, weatherView)) {
      const current = context.getFeatureRendererStatus?.(
        FeatureRendererKey.WEATHER_PARTICLES,
      );
      if (current?.kind === "ready") {
        current.renderer.suspendView?.(weatherView);
      }
    }
  } catch (e: unknown) {
    context.endCurrentRenderPass?.();
    context.log?.("warn", `Weather update failed: ${(e as Error).message}`);
  }

  // 3b. Auroral curtains (opt-in; runs after weather particles, before fog).
  if (fullscreen?.aurora && composition) {
    const auroraFR = fullscreen.aurora;
    if (auroraFR?.execute) {
      try {
        const recorded =
          (auroraFR.execute as unknown as (...args: unknown[]) => unknown)(
            context,
            frameState,
            composition.sourceView,
            cloudFrame.depthView ?? depthView,
            composition.targetView,
            scene,
            targetFormat,
          ) === true;
        commitEnvironmentalFullscreenStage(composition, recorded);
      } catch (e: unknown) {
        context.log?.("warn", `Aurora pass failed: ${(e as Error).message}`);
      }
    }
  }

  // 4. Volumetric fog consumes the fully accumulated clouds/outlines/contact/
  // SSR/weather/aurora result. Its compute passes and composite stay on the
  // frame encoder; only the composite advances the texture graph.
  if (fogActive && composition) {
    const fogFR = fullscreen?.fog;
    if (fogFR?.update) {
      try {
        fogFR.update(context, frameState, scene);
        if (fogFR.composite) {
          const fogDepthView = cloudFrame.depthView ?? depthView;
          const usingCanonicalLogDepth = isConvertedCloudLogDepth(fogDepthView);
          const recorded =
            (fogFR.composite as unknown as (...args: unknown[]) => unknown)(
              context,
              frameState,
              composition.sourceView,
              fogDepthView,
              composition.targetView,
              targetFormat,
              usingCanonicalLogDepth,
              cloudContributed ? fogCapture?.layer : undefined,
            ) === true;
          commitEnvironmentalFullscreenStage(composition, recorded);
        }
      } catch (e: unknown) {
        context.log?.("warn", `Volumetric fog failed: ${(e as Error).message}`);
      }
    }
  }

  if (preTonemapHdr) {
    return resolvePreTonemapHdrCompositionResult(context, composition);
  }
  if (composition && !compositionPresented) {
    compositionPresented = presentEnvironmentalEffectsComposition(
      context,
      composition,
    );
  }
  if (cloudContributed && compositionPresented) {
    attachCloudPreviewPresentation(context, cloudFrame.plan, outputView);
  }
  return null;
}
