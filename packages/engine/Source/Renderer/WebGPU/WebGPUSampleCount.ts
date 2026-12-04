/**
 * The sample count WebGPU textures and pipelines are created with for a
 * requested multisample rate. A leaf module, so the scene renderer, the WebGL
 * compatibility stub and the feature renderers share it without importing one
 * another.
 *
 * @private
 */

/** The one multisample count WebGPU textures and pipelines accept besides 1. */
const MULTISAMPLE_COUNT = 4;

/**
 * The sample count a WebGPU texture or pipeline is created with for a
 * requested multisample rate. WebGPU accepts 1 and 4 only, so any request
 * above 1 (2, 3, 8, a fraction such as 1.5) is given 4, the one multisampled
 * count WebGPU takes, and anything else (undefined, NaN, 0, a negative number,
 * 1, a fraction at or below 1) is given 1. This follows `Scene.msaaSamples`,
 * whose values greater than 1 enable multisampling.
 *
 * @param requested The requested sample count.
 * @returns 1 or 4.
 */
export function webgpuSampleCount(requested: number | undefined): number {
  return typeof requested === "number" && requested > 1 ? MULTISAMPLE_COUNT : 1;
}
