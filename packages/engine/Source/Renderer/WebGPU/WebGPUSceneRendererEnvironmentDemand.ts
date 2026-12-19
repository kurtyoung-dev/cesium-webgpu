/**
 * Side-effect-free demand checks for the WebGPU post-frustum environmental
 * chain. Kept separate from the effect implementations so the scene renderer
 * can make its empty-frustum scheduling decision without loading or executing
 * any effect.
 *
 * @module WebGPUSceneRendererEnvironmentDemand
 */

import { hasGlobeCloudFrame } from "./WebGPUSceneRendererGlobePreparation.js";
import { hasViewPrecipitationDemand } from "../../Scene/AtmosphericEffects.js";

interface EnvironmentalEffectDemandScene {
  _view?: object;
  _enableSSR?: boolean;
  _enableNPROutlines?: boolean;
  _enableContactShadows?: boolean;
  aerialPerspective?: boolean;
  aurora?: { enabled?: boolean };
  globe?: {
    defaultCloudCollection?: {
      show?: boolean;
      renderMode?: number;
      volumetric?: { enabled?: boolean };
    };
  };
  _frameState?: {
    frameNumber?: number;
    camera?: object;
    atmosphericConditions?: {
      volumetricFog?: { enabled?: boolean };
      effects?: { groundFog?: { enabled?: boolean } };
    };
  };
}

interface EnvironmentalEffectDemandContext {
  readonly hasVolumetricCloudRequest?: boolean;
  readonly _options?: {
    retainCloudVisibilityDepth?: boolean;
    retainCanonicalVisibilityDepth?: boolean;
  };
}

// A view that drew particles needs one final visit to suspend them when its weather clears.
const activeWeatherViews = new WeakMap<object, WeakSet<object>>();

export function markWeatherViewActive(context: object, view: object): void {
  let views = activeWeatherViews.get(context);
  if (!views) {
    views = new WeakSet<object>();
    activeWeatherViews.set(context, views);
  }
  views.add(view);
}

export function consumeActiveWeatherView(
  context: object,
  view: object,
): boolean {
  return activeWeatherViews.get(context)?.delete(view) === true;
}

/** Whether a queued collection or the managed volumetric deck requests clouds. */
export function hasVolumetricCloudDemand(
  scene: unknown,
  context: EnvironmentalEffectDemandContext,
): boolean {
  const owner = scene as EnvironmentalEffectDemandScene;
  const managedClouds = owner.globe?.defaultCloudCollection;
  return (
    context.hasVolumetricCloudRequest === true ||
    hasGlobeCloudFrame(owner._view, owner._frameState?.frameNumber, context) ||
    (managedClouds?.renderMode === 1 &&
      managedClouds.show !== false &&
      managedClouds.volumetric?.enabled === true)
  );
}

/**
 * Whether any post-frustum consumer (volumetric clouds, volumetric fog, ground
 * fog, or fullscreen aerial perspective) needs multi-frustum canonical merged
 * log-depth preserved across destructive frustum clears.
 */
export function hasCanonicalDepthDemand(
  scene: unknown,
  context: EnvironmentalEffectDemandContext,
): boolean {
  const demandScene = scene as EnvironmentalEffectDemandScene;
  const ac = demandScene._frameState?.atmosphericConditions;
  return (
    hasVolumetricCloudDemand(scene, context) ||
    ac?.volumetricFog?.enabled === true ||
    ac?.effects?.groundFog?.enabled === true ||
    demandScene.aerialPerspective === true ||
    (demandScene.aurora?.enabled === true &&
      context._options?.retainCloudVisibilityDepth === true &&
      context._options?.retainCanonicalVisibilityDepth === true)
  );
}

/**
 * Whether the current frame has an environmental consumer that needs the
 * post-frustum canvas chain. This includes both managed and user-published
 * volumetric cloud decks.
 *
 * @param scene - Scene feature flags for the current frame.
 * @param context - Graphics context carrying per-frame cloud demand.
 * @returns `true` when skipping the post-frustum chain would suppress an
 *   enabled effect.
 */
export function hasEnvironmentalEffectDemand(
  scene: unknown,
  context: EnvironmentalEffectDemandContext,
): boolean {
  const demandScene = scene as EnvironmentalEffectDemandScene;
  const atmosphericConditions = demandScene._frameState?.atmosphericConditions;

  return (
    hasVolumetricCloudDemand(scene, context) ||
    demandScene._enableSSR === true ||
    demandScene._enableNPROutlines === true ||
    demandScene._enableContactShadows === true ||
    hasViewPrecipitationDemand(
      scene as Parameters<typeof hasViewPrecipitationDemand>[0],
    ) ||
    atmosphericConditions?.volumetricFog?.enabled === true ||
    atmosphericConditions?.effects?.groundFog?.enabled === true ||
    activeWeatherViews
      .get(context)
      ?.has(demandScene._view ?? demandScene._frameState?.camera ?? context) ===
      true
  );
}

/**
 * Empty geometry must not suppress a demanded environmental frame. Conversely,
 * a genuinely empty frame with no consumers retains the existing zero-work
 * fast path.
 *
 * @param numFrustums - Number of geometry/environment command frustums.
 * @param scene - Scene feature flags for the current frame.
 * @param context - Graphics context carrying per-frame cloud demand.
 * @returns Whether the WebGPU canvas/post-frustum chain must run.
 */
export function shouldExecuteWebGPUSceneFrame(
  numFrustums: number,
  scene: unknown,
  context: EnvironmentalEffectDemandContext,
): boolean {
  return numFrustums > 0 || hasEnvironmentalEffectDemand(scene, context);
}
