import FeatureRendererKey from "../FeatureRendererKey.js";

/**
 * Registers Wave 3 feature renderers (`VEGETATION_SCATTER` and `AURORA`) while
 * keeping `WebGPUFeatureRenderers.ts` strictly below the `< 1,000`-line limit.
 *
 * @param {object} context WebGPU context exposing `registerFeatureRendererLoader`.
 */
export function registerWave3FeatureRenderers(context: {
  registerFeatureRendererLoader(
    key: number,
    loader: () => Promise<unknown>,
  ): void;
}): void {
  context.registerFeatureRendererLoader(
    FeatureRendererKey.VEGETATION_SCATTER,
    async () => {
      const mod = await import("./WebGPUVegetationScatterRenderer.js");
      return {
        update: (collection: unknown, frameState?: Record<string, unknown>) =>
          mod.updateWebGPUVegetationScatter(
            context as { _device?: GPUDevice },
            collection as Parameters<
              typeof mod.updateWebGPUVegetationScatter
            >[1],
            frameState,
          ),
        render: mod.renderWebGPUVegetationScatter,
        destroy: () => mod.destroyWebGPUVegetationResources(context),
        destroyContext: () => mod.destroyWebGPUVegetationResources(context),
      };
    },
  );

  context.registerFeatureRendererLoader(FeatureRendererKey.AURORA, async () => {
    const mod = await import("./WebGPUAuroraRenderer.js");
    return {
      execute: mod.executeWebGPUAurora,
      destroy: () => mod.destroyAuroraResources(context),
      destroyContext: () => mod.destroyAuroraResources(context),
    };
  });
}
