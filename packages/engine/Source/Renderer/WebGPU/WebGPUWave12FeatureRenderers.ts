import FeatureRendererKey from "../FeatureRendererKey.js";
import {
  updateWebGPUVolumetricPlume,
  destroyWebGPUVolumetricPlumeResources,
  getWebGPUVolumetricPlumeStatistics,
} from "./WebGPUVolumetricPlumeRenderer.js";
import {
  updateWebGPUAmbientProbeVolume,
  destroyWebGPUAmbientProbeVolumeResources,
  getWebGPUAmbientProbeVolumeStatistics,
} from "./WebGPUAmbientProbeVolumeRenderer.js";

/**
 * Registers Wave 12 volumetric plume and dynamic SH ambient probe volume
 * feature renderers on a `WebGPUContext`. Kept in a companion module so
 * `WebGPUFeatureRenderers.ts` remains well below the `< 980` line limit.
 *
 * @param {object} context WebGPU context exposing `registerFeatureRenderer`.
 */
export function registerWave12FeatureRenderers(context: {
  registerFeatureRenderer(key: number, renderer: unknown): void;
}): void {
  context.registerFeatureRenderer(FeatureRendererKey.VOLUMETRIC_PLUME, {
    update: updateWebGPUVolumetricPlume,
    destroy: destroyWebGPUVolumetricPlumeResources,
    getStatistics: getWebGPUVolumetricPlumeStatistics,
  });

  context.registerFeatureRenderer(FeatureRendererKey.AMBIENT_PROBE_VOLUME, {
    update: updateWebGPUAmbientProbeVolume,
    destroy: destroyWebGPUAmbientProbeVolumeResources,
    getStatistics: getWebGPUAmbientProbeVolumeStatistics,
  });
}
