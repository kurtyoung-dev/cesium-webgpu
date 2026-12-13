import { defined, destroyObject } from "@cesium/core";
import ImageryState from "./ImageryState.js";

/**
 * Stores details about a tile of imagery.
 *
 * @alias Imagery
 * @private
 */
class Imagery {
  constructor(imageryLayer, x, y, level, rectangle) {
    this.imageryLayer = imageryLayer;
    this.x = x;
    this.y = y;
    this.level = level;
    this.request = undefined;
    this.parent = undefined;

    if (level !== 0) {
      const parentX = (x / 2) | 0;
      const parentY = (y / 2) | 0;
      const parentLevel = level - 1;
      this.parent = imageryLayer.getImageryFromCache(
        parentX,
        parentY,
        parentLevel,
      );
    }

    this.state = ImageryState.UNLOADED;
    this.imageUrl = undefined;
    this.image = undefined;
    this.texture = undefined;
    this.textureWebMercator = undefined;
    this.credits = undefined;
    this.referenceCount = 0;
    this._webgpuTextureCacheCleanup = undefined;
    this._webgpuContext = undefined;
    this._webgpuReprojectedTexture = undefined;
    this._webgpuMercatorTexture = undefined;

    if (!defined(rectangle) && imageryLayer.ready) {
      const tilingScheme = imageryLayer.imageryProvider.tilingScheme;
      rectangle = tilingScheme.tileXYToRectangle(x, y, level);
    }

    this.rectangle = rectangle;
  }

  addReference() {
    ++this.referenceCount;
  }

  releaseReference() {
    --this.referenceCount;

    if (this.referenceCount === 0) {
      this.imageryLayer.removeImageryFromCache(this);

      if (defined(this.parent)) {
        this.parent.releaseReference();
      }

      if (defined(this.image) && defined(this.image.destroy)) {
        this.image.destroy();
      }

      if (defined(this.texture)) {
        this.texture.destroy();
      }

      if (
        defined(this.textureWebMercator) &&
        this.texture !== this.textureWebMercator
      ) {
        this.textureWebMercator.destroy();
      }

      // Release the WebGPU dual-texture pair, mirroring the WebGL
      // textureWebMercator / texture destruction above. The release has to be
      // deferred rather than inline: eviction can run mid-frame — LRU under
      // memory pressure, split-screen for instance — while the current frame's
      // globe-tile draw still binds the texture in a command buffer that has
      // not been submitted, which surfaces as "Destroyed texture
      // [ImageryMercatorSource] used in a submit".
      // `scheduleTextureDestroy` frees the texture only after the in-flight
      // frame's GPU work completes; an inline destroy is the fallback when no
      // context was recorded, as when the device is already torn down.
      //
      // This imagery's renderer texture-cache entries go first. The cache
      // outlives the imagery object and is keyed by tile x/y/level, so a
      // re-created same-key imagery must rebuild from its own live texture
      // rather than serve a cached view onto the texture about to be freed.
      if (typeof this._webgpuTextureCacheCleanup === "function") {
        this._webgpuTextureCacheCleanup();
        this._webgpuTextureCacheCleanup = undefined;
      }
      const webgpuContext = this._webgpuContext;
      if (defined(this._webgpuReprojectedTexture)) {
        if (defined(webgpuContext)) {
          webgpuContext.scheduleTextureDestroy(this._webgpuReprojectedTexture);
        } else {
          this._webgpuReprojectedTexture.destroy();
        }
        this._webgpuReprojectedTexture = undefined;
      }
      if (defined(this._webgpuMercatorTexture)) {
        if (defined(webgpuContext)) {
          webgpuContext.scheduleTextureDestroy(this._webgpuMercatorTexture);
        } else {
          this._webgpuMercatorTexture.destroy();
        }
        this._webgpuMercatorTexture = undefined;
      }
      this._webgpuContext = undefined;

      destroyObject(this);

      return 0;
    }

    return this.referenceCount;
  }

  processStateMachine(frameState, needGeographicProjection, skipLoading) {
    if (this.state === ImageryState.UNLOADED && !skipLoading) {
      this.state = ImageryState.TRANSITIONING;
      this.imageryLayer._requestImagery(this, frameState.context);
    }

    if (this.state === ImageryState.RECEIVED) {
      this.state = ImageryState.TRANSITIONING;
      try {
        this.imageryLayer._createTexture(frameState.context, this);
      } catch (e) {
        console.error("[WebGPU:Imagery] _createTexture failed:", e);
        this.state = ImageryState.FAILED;
        return;
      }
    }

    // If the imagery is already ready, but we need a geographic version and don't have it yet,
    // we still need to do the reprojection step. This can happen if the Web Mercator version
    // is fine initially, but the geographic one is needed later.
    const needsReprojection =
      this.state === ImageryState.READY &&
      needGeographicProjection &&
      !this.texture;

    if (this.state === ImageryState.TEXTURE_LOADED || needsReprojection) {
      this.state = ImageryState.TRANSITIONING;
      try {
        this.imageryLayer._reprojectTexture(
          frameState,
          this,
          needGeographicProjection,
        );
      } catch (e) {
        console.error("[WebGPU:Imagery] _reprojectTexture failed:", e);
        // Reset to TEXTURE_LOADED so reprojection is retried on the next frame.
        // Previous code left state as TRANSITIONING which was a dead-end —
        // neither TEXTURE_LOADED nor READY conditions would re-enter this block.
        this.state = ImageryState.TEXTURE_LOADED;
      }
    }
  }
}

Imagery.createPlaceholder = function (imageryLayer) {
  const result = new Imagery(imageryLayer, 0, 0, 0);
  result.addReference();
  result.state = ImageryState.PLACEHOLDER;
  return result;
};

export default Imagery;
