import type { CloudCache } from "./WebGPUCloudCacheTypes.js";
import type { WebGPURenderFrameConfig } from "./WebGPUSceneRenderer.js";
import type { PostFrustumChainHost } from "./WebGPUSceneRendererPostFrustumChain.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import type {
  ProceduralCloudFrameRenderer,
  ResolvedCloudFramePlan,
} from "./WebGPUSceneRendererEnvironmentalEffects.js";

/** A single traversal owns the weather, shadow and subsequent mask resolution. */
export interface GlobeCloudFrame {
  readonly context: WebGPUContext;
  readonly plan: ResolvedCloudFramePlan;
  readonly renderer: ProceduralCloudFrameRenderer;
  attempt: unknown;
  result?: unknown;
}

const frames = new WeakMap<object, GlobeCloudFrame>();

export function recordGlobeCloudFrame(
  view: object,
  frame: GlobeCloudFrame,
  abandon: () => void,
  state: CesiumFrameState,
): void {
  frames.set(view, frame);
  // An exception or a skipped draw can bypass the post-frustum chain.
  state.afterRender.push(() => {
    if (frames.get(view) === frame) {
      frames.delete(view);
      abandon();
    }
    return undefined;
  });
}

/** A resolved request still needs a draw and canonical scene depth. */
export function hasGlobeCloudFrame(
  view: object | undefined,
  frameNumber: number | undefined,
  context: object,
): boolean {
  const frame = view && frames.get(view);
  return (
    !!frame &&
    frame.context === context &&
    frame.plan.frameNumber === frameNumber &&
    frame.plan.active
  );
}

export function globeCloudFrame(
  scene: CesiumScene,
  context: WebGPUContext,
  consume = false,
): GlobeCloudFrame | undefined {
  const frame = frames.get(scene._view);
  if (
    frame?.context !== context ||
    frame.plan.frameNumber !== scene._frameState.frameNumber
  ) {
    return undefined;
  }
  if (consume) {
    frames.delete(scene._view);
  }
  return frame;
}

/** Stop receivers sampling the last deck without evicting reusable shadow maps. */
export function withdrawCloudShadows(context: WebGPUContext): void {
  const cache = (
    context as WebGPUContext & {
      _cloudCache?: Pick<CloudCache, "shadowActive" | "shadowCascadeActive">;
    }
  )._cloudCache;
  if (cache) {
    cache.shadowActive = false;
    cache.shadowCascadeActive = false;
  }
}

/** Only a new color traversal may replace the view's lighting publication. */
export function beginGlobeCloudTraversal(
  scene: CesiumScene,
  context: WebGPUContext,
  demand: boolean,
): boolean {
  const state = scene._frameState;
  const passes = state.passes;
  if (
    !passes.render ||
    passes.pick ||
    passes.pickVoxel ||
    passes.offscreen ||
    !scene._view ||
    state.context !== context ||
    globeCloudFrame(scene, context)
  ) {
    return false;
  }

  // Direct reverse-Z selection may depend on a later frustum clear. Leave
  // active late-only views on their usual path until their plan resolves.
  const early =
    state.mode === 3 &&
    !scene._environmentState.useWebVR &&
    !!context.device &&
    !context._currentRenderPassEncoder &&
    !!context._currentCommandEncoder &&
    !!context._sceneColorView &&
    !!context._depthStencilView &&
    !(
      context._reverseZ &&
      !scene._environmentState.clearGlobeDepth &&
      context._msaaSamples === 1
    );
  if (!demand || early) {
    withdrawCloudShadows(context);
  }
  return demand && early;
}

export function cloudHdrEligible(
  host: PostFrustumChainHost,
  config: Pick<WebGPURenderFrameConfig, "scene" | "usePostProcess">,
): boolean {
  const frameStateHdrCheck = config.scene._frameState as {
    debugShowDepthAsColor?: boolean;
    debugShowGBufferNormals?: boolean;
    debugShowFrustums?: boolean;
    debugShowCommands?: boolean;
  };
  // The pre-tonemap path is opt-in: without `scene.unifiedLinearHdr` the
  // clouds march to the canvas format and the environmental effects composite
  // after the tone map.
  const hdrScene = config.scene as {
    highDynamicRange?: boolean;
    unifiedLinearHdr?: boolean;
  };
  return (
    hdrScene.unifiedLinearHdr === true &&
    hdrScene.highDynamicRange === true &&
    config.usePostProcess === true &&
    !!host._postProcess &&
    !frameStateHdrCheck?.debugShowDepthAsColor &&
    !frameStateHdrCheck?.debugShowGBufferNormals &&
    !frameStateHdrCheck?.debugShowFrustums &&
    !frameStateHdrCheck?.debugShowCommands
  );
}
