import defined from "../Core/defined.js";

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
