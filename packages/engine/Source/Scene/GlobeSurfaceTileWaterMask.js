import { defined } from "@cesium/core";

/**
 * Drops this tile's reference to its water-mask texture and destroys the
 * texture when it was the last one.
 *
 * @param {GlobeSurfaceTile} surfaceTile
 * @ignore
 */
function releaseWaterMaskTexture(surfaceTile) {
  surfaceTile._resolvedWaterMask = undefined;
  const texture = surfaceTile.waterMaskTexture;
  if (!defined(texture)) {
    return;
  }
  --texture.referenceCount;
  if (texture.referenceCount === 0) {
    // Release the WebGPU renderer's cached GPU copy of this mask, registered by
    // `WebGPUGlobeSurfaceTextures.getOrCreateWaterMaskTexture` and never set on
    // the WebGL backend.
    if (defined(texture._webgpuTextureCacheCleanup)) {
      texture._webgpuTextureCacheCleanup();
    }
    texture.destroy();
  }
  surfaceTile.waterMaskTexture = undefined;
}

export default releaseWaterMaskTexture;
