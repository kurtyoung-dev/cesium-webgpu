import defined from "../Core/defined.js";
import OrthographicFrustum from "../Core/OrthographicFrustum.js";
import OrthographicOffCenterFrustum from "../Core/OrthographicOffCenterFrustum.js";

interface GlobeWarmupContext {
  readonly device?: object | null;
}
interface GlobeWarmupFrame {
  readonly useLogDepth?: boolean;
}
interface GlobeWarmupScene {
  readonly globe?: { readonly enableEnhancedOcean?: boolean } | null;
  readonly frameState?: GlobeWarmupFrame;
}
interface GlobeWarmupRenderer {
  readonly isInitialized: boolean;
  isDestroyed(): boolean;
  prewarmDefaultPipelines(
    context: GlobeWarmupContext,
    frameState: GlobeWarmupFrame | undefined,
    options: { enhancedOcean: boolean },
  ): number;
}
export function warmUpGlobePipelineVariants(
  renderers: Pick<WeakMap<object, GlobeWarmupRenderer>, "get">,
  context: GlobeWarmupContext | null | undefined,
  scene: GlobeWarmupScene | null | undefined,
): number {
  const device = context && context.device;
  if (!device || !defined(scene) || !defined(scene!.globe)) {
    return 0;
  }
  const renderer = renderers.get(device);
  if (
    !defined(renderer) ||
    renderer!.isDestroyed() ||
    !renderer!.isInitialized ||
    typeof renderer!.prewarmDefaultPipelines !== "function"
  ) {
    return 0;
  }
  return renderer!.prewarmDefaultPipelines(context!, scene!.frameState, {
    enhancedOcean: scene!.globe!.enableEnhancedOcean === true,
  });
}

/** What a scene asks its first frame's target for. */
interface GlobeExpectedSceneTarget {
  readonly msaaSamples?: number;
  readonly taaEnabled: boolean;
  readonly highDynamicRange: boolean;
  readonly useLogDepth: boolean;
  readonly enhancedOcean: boolean;
}
interface GlobeExpectedScene extends GlobeWarmupScene {
  readonly msaaSamples?: number;
  readonly taaEnabled?: boolean;
  readonly highDynamicRange?: boolean;
  readonly logarithmicDepthBuffer?: boolean;
  readonly camera?: { readonly frustum?: object | null } | null;
}
interface GlobeExpectedRenderer {
  readonly isInitialized: boolean;
  isDestroyed(): boolean;
  prewarmExpectedPipelines?(
    context: GlobeWarmupContext,
    expected: GlobeExpectedSceneTarget,
  ): number;
}

/**
 * Ask for the pipelines a globe draws its first tiles with at the moment the
 * globe is attached to its scene, ahead of the scene's first frame. The first
 * frame has not written the scene's target state onto the context yet, so the
 * renderer is handed what the scene itself asks for: its sample count,
 * temporal anti-aliasing, dynamic range and depth encoding, read the way the
 * frame will read them.
 *
 * Returns 0 and does nothing where there is nothing to warm: a context with
 * no device, a scene with no globe, a device whose globe renderer does not
 * exist yet or was destroyed, and a renderer that takes no such request.
 *
 * @param renderers The globe renderer of each device.
 * @param context The context the scene renders into.
 * @param scene The scene the globe was attached to.
 * @returns How many variants were offered to the pipeline cache.
 */
export function warmUpExpectedGlobePipelineVariants(
  renderers: Pick<WeakMap<object, GlobeExpectedRenderer>, "get">,
  context: GlobeWarmupContext | null | undefined,
  scene: GlobeExpectedScene | null | undefined,
): number {
  const device = context && context.device;
  if (!device || !defined(scene) || !defined(scene!.globe)) {
    return 0;
  }
  const renderer = renderers.get(device);
  if (
    !defined(renderer) ||
    renderer!.isDestroyed() ||
    !renderer!.isInitialized ||
    typeof renderer!.prewarmExpectedPipelines !== "function"
  ) {
    return 0;
  }
  const frustum = scene!.camera?.frustum;
  return renderer!.prewarmExpectedPipelines(context!, {
    msaaSamples: scene!.msaaSamples,
    taaEnabled: scene!.taaEnabled === true,
    highDynamicRange: scene!.highDynamicRange === true,
    // A frame under an orthographic frustum does not use logarithmic depth.
    useLogDepth:
      scene!.logarithmicDepthBuffer === true &&
      !(
        frustum instanceof OrthographicFrustum ||
        frustum instanceof OrthographicOffCenterFrustum
      ),
    enhancedOcean: scene!.globe!.enableEnhancedOcean === true,
  });
}
