/// <reference types="@webgpu/types" />
/**
 * A context's lease on the caches it shares, per `GPUDevice`, with every other
 * context on the same device.
 *
 * The effects placeholder cache counts the contexts that own it on each
 * device. The release that empties that count is the device's last owner
 * letting go: the context is destroyed, or device-loss recovery has moved it
 * off a lost device, or a recovery candidate is discarded. The other caches
 * keyed on the device are released in the same step: the clustered-lighting
 * placeholders the effects bind group binds, and the surface-track clipmap. A
 * release that leaves an owner behind keeps them for the contexts still
 * drawing with them.
 *
 * @private
 */
import { releaseEffectsPlaceholderCacheForContext } from "./WebGPUEffectsBindGroup.js";
import { clearClusteredLightingPlaceholdersForDevice } from "./WebGPUClusteredLightingBGL.js";
import { destroySurfaceTrackClipmap } from "./WebGPUSurfaceTrackClipmap.js";

/**
 * Releases `owner`'s lease on the per-device caches of `device`.
 *
 * @returns `true` only when this release was the device's last owner and the
 *   per-device caches were released with it.
 */
export function releaseDeviceCachesForContext(
  device: GPUDevice,
  owner: object,
): boolean {
  if (!releaseEffectsPlaceholderCacheForContext(device, owner)) {
    return false;
  }
  clearClusteredLightingPlaceholdersForDevice(device);
  destroySurfaceTrackClipmap(device);
  return true;
}
