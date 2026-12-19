/**
 * Globe cloud preparation: resolves the frame's cloud plan once, after
 * primitive updates and before tile traversal, and encodes the cloud shadow
 * mask early when the plan casts shadows.
 *
 * @private
 */
import type { WebGPUContext } from "./WebGPUContext.js";
import FeatureRendererKey from "../FeatureRendererKey.js";
import {
  beginCloudPreviewFrame,
  finishCloudPreviewFrame,
} from "./WebGPUCloudPreviewContinuity.js";
import { reportCloudLifecycleError } from "./WebGPUProceduralCloudRenderer.js";
import {
  beginGlobeCloudTraversal,
  cloudHdrEligible,
  recordGlobeCloudFrame,
  type GlobeCloudFrame,
} from "./WebGPUSceneRendererGlobePreparation.js";
import { hasVolumetricCloudDemand } from "./WebGPUSceneRendererEnvironmentDemand.js";
import {
  beginResolvedCloudFrameAttempt,
  publishResolvedCloudFrameIbl,
  resolveCloudFramePlan,
  type ProceduralCloudFrameRenderer,
} from "./WebGPUSceneRendererEnvironmentalEffects.js";
import {
  finishCloudFrameAttempt,
  type PostFrustumChainHost,
} from "./WebGPUSceneRendererPostFrustumChain.js";

/** Resolve the weather once, after primitive updates and before tile traversal. */
export function prepareGlobeClouds(
  host: PostFrustumChainHost,
  scene: CesiumScene,
  context: WebGPUContext,
): void {
  const state = scene._frameState;
  const env = scene._environmentState;
  if (
    !beginGlobeCloudTraversal(
      scene,
      context,
      hasVolumetricCloudDemand(scene, context),
    )
  ) {
    return;
  }
  const ready = context.getFeatureRendererReadiness(
    FeatureRendererKey.PROCEDURAL_CLOUDS,
  );
  if (ready.kind !== "ready") {
    return;
  }
  const renderer = ready.renderer as ProceduralCloudFrameRenderer;
  if (!renderer.prepareCloudFrameAndEncodeMask) {
    return;
  }
  const config = { scene, context, usePostProcess: env.usePostProcess };
  const mask =
    host._postProcess?.godRayEffect?.enabled === true &&
    scene.godRayCloudAware === true;
  const plan = resolveCloudFramePlan(config, mask);
  const frame: GlobeCloudFrame = { context, plan, renderer, attempt: null };
  recordGlobeCloudFrame(
    scene._view,
    frame,
    () => {
      if (frame.attempt) {
        finishCloudFrameAttempt(frame.attempt, "encoder-abandoned");
        finishCloudPreviewFrame(context, plan);
      }
    },
    state,
  );
  if (!plan.active || plan.config?.cloudCastShadows !== true) {
    return;
  }
  beginCloudPreviewFrame(context, plan);
  try {
    frame.attempt = beginResolvedCloudFrameAttempt(config, plan);
    // The lighting publication clears stale wind. It must precede the
    // upload that supplies this frame's displacement to fog and water.
    publishResolvedCloudFrameIbl(config, plan);
    frame.result = renderer.prepareCloudFrameAndEncodeMask(
      context,
      state,
      frame.attempt,
      context._sceneColorView,
      context._depthStencilView,
      plan.config,
      plan.captureRequested,
      cloudHdrEligible(host, config) ? "rgba16float" : undefined,
      true,
    );
  } catch (error: unknown) {
    reportCloudLifecycleError(
      context,
      "Globe cloud preparation failed.",
      error,
    );
    frame.result = finishCloudFrameAttempt(frame.attempt, "resource-not-ready");
  }
}
