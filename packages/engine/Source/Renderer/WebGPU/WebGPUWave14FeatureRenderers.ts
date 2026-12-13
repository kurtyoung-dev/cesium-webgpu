import FeatureRendererKey from "../FeatureRendererKey.js";
import {
  updateWebGPUHtmlBillboardCollection,
  destroyWebGPUHtmlBillboardCollectionResources,
  getWebGPUHtmlBillboardCollectionStatistics,
} from "./WebGPUHtmlBillboardRenderer.js";

/**
 * Registers Wave 14 feature renderers (`HTML_BILLBOARD_COLLECTION`) while
 * keeping `WebGPUFeatureRenderers.ts` strictly below the `< 980`-line limit.
 *
 * @param {object} context WebGPU context exposing `registerFeatureRenderer`.
 */
export function registerWave14FeatureRenderers(context: {
  registerFeatureRenderer(key: number, renderer: unknown): void;
}): void {
  context.registerFeatureRenderer(
    FeatureRendererKey.HTML_BILLBOARD_COLLECTION,
    {
      update: updateWebGPUHtmlBillboardCollection,
      destroy: destroyWebGPUHtmlBillboardCollectionResources,
      getStatistics: getWebGPUHtmlBillboardCollectionStatistics,
    },
  );
}
