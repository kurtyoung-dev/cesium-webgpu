/// <reference types="@webgpu/types" />
import { defined } from "@cesium/core";
import { srgbViewFormatFor } from "./Stubs/WebGLStubTextureUploadHelpers.js";
import {
  createGPUTextureFromReader,
  isTextureOwnedByCompatibilityStub,
} from "./WebGPUModelBuffersAndCustomShaders.js";
import { disposeWebGPUModelCache } from "./WebGPUModelCacheCleanup.js";
import type {
  CancelMipFn,
  EnqueueMipFn,
  MaterialInfo,
  ModelLike,
  ModelRenderContext,
  ModelWebGPUCache,
  PipelineCacheLike,
  PrimitiveRenderData,
  ReaderOrNull,
} from "./WebGPUModelTypes.js";

/**
 * Creates GPU textures for a material, falling back to defaults.
 * @private
 */
/**
 * Creates a slot texture view, selecting an sRGB view format when the slot is
 * sRGB and the backing texture carries an UNORM sibling format (for example,
 * WebGLStubTexture allocations with `viewFormats: [rgba8unorm-srgb]`).
 */
export function createSrgbAwareTextureView(
  tex: GPUTexture,
  colorSpace: string,
): GPUTextureView {
  if (colorSpace === "srgb") {
    const srgbFmt = srgbViewFormatFor(tex.format);
    if (defined(srgbFmt)) {
      try {
        return tex.createView({ format: srgbFmt });
      } catch {
        // Fallback when an external/mock texture omitted `viewFormats`.
      }
    }
  }
  return tex.createView();
}

/**
 * Resolves a model material texture view, reusing pipeline-cache fallback views
 * and requesting an sRGB view for sRGB slots.
 */
export function createModelSlotTextureView(
  pipelineCache: PipelineCacheLike,
  tex: GPUTexture,
  colorSpace: string,
): GPUTextureView {
  if (
    tex === pipelineCache.defaultWhiteTexture ||
    tex === pipelineCache.defaultBlackTexture ||
    tex === pipelineCache.defaultNormalTexture
  ) {
    return pipelineCache.getDefaultTextureView(tex);
  }
  if (colorSpace === "srgb") {
    const srgbFmt = srgbViewFormatFor(tex.format);
    if (defined(srgbFmt)) {
      try {
        return tex.createView({ format: srgbFmt });
      } catch {
        // Fallback when the backing texture did not declare `viewFormats`.
      }
    }
  }
  return pipelineCache.getDefaultTextureView(tex);
}

export function destroyOwnedModelTextureBestEffort(
  texture: GPUTexture,
  cancelMip?: CancelMipFn,
): void {
  try {
    cancelMip?.(texture);
  } catch {
    // Cancellation is advisory bookkeeping; native ownership still drains.
  }
  try {
    texture.destroy();
  } catch {
    // Rollback callers preserve the allocation/publication error.
  }
}

export function createMaterialTextures(
  device: GPUDevice,
  resourceGeneration: number,
  pipelineCache: PipelineCacheLike,
  matInfo: MaterialInfo,
  enqueueMip?: EnqueueMipFn,
  cancelMip?: CancelMipFn,
) {
  const created: GPUTexture[] = [];
  const defWhite = pipelineCache.defaultWhiteTexture;
  const defNormal = pipelineCache.defaultNormalTexture;
  const defBlack = pipelineCache.defaultBlackTexture;
  // Track which slots fell back to the default placeholder texture
  // because the matching reader had not resolved its image source yet.
  // The per-frame `refreshDeferredTextures` helper polls these slots
  // and swaps in the real GPUTexture as soon as the reader is ready.
  // Without this, models whose textures load after the first
  // `ensurePrimitiveCache` call render with white-fallback bind groups
  // for their entire lifetime.
  const placeholderSlots = new Set<string>();

  function tryCreate(
    slot: string,
    reader: ReaderOrNull,
    fallback: GPUTexture,
    colorSpace: string,
  ) {
    if (!defined(reader)) {
      return fallback;
    }
    const tex = createGPUTextureFromReader(
      device,
      resourceGeneration,
      reader,
      colorSpace,
      enqueueMip,
      cancelMip,
    );
    if (defined(tex)) {
      // Only push to `created` (which the primCache destroys later) if
      // this WebGPU texture was allocated *here* via copyExternalImageToTexture.
      // When the CesiumJS Texture is backed by a WebGLStubTexture, the GPU
      // texture is owned by that stub and reused by reference; pushing it to
      // `created` would cause a double-destroy. The stub-owned check uses
      // the same path createGPUTextureFromReader took for ownership detection.
      const reusedFromStub = isTextureOwnedByCompatibilityStub(
        device,
        resourceGeneration,
        reader,
        tex,
      );
      if (!reusedFromStub) {
        created.push(tex);
      }
      return tex;
    }
    placeholderSlots.add(slot);
    return fallback;
  }

  // Slot color-space classification (per glTF spec):
  //   srgb: baseColor (and specGloss diffuse), emissive.
  //   linear: normal, metallic-roughness (and specGloss specular), occlusion.
  // Storing sRGB slots as `rgba8unorm-srgb` makes the GPU sampler auto-decode
  // gamma, which is both perceptually correct for linear filtering and
  // removes the need for an in-shader pow(2.2) approximation.
  //
  // KHR extension texture color-space defaults, per the relevant Khronos
  // extension specs:
  //   srgb: specularColor (chromatic F0 tint), sheenColor.
  //   linear: clearcoat (intensity scalar), anisotropy (RG = direction
  //           encoded as f32 trig), iridescence (R = factor scalar),
  //           thickness (G = volume thickness scalar).
  try {
    return {
      baseColor: tryCreate(
        "baseColor",
        matInfo.baseColorTextureReader || matInfo.diffuseTextureReader,
        defWhite,
        "srgb",
      ),
      normal: tryCreate(
        "normal",
        matInfo.normalTextureReader,
        defNormal,
        "linear",
      ),
      metallicRoughness: tryCreate(
        "metallicRoughness",
        matInfo.metallicRoughnessTextureReader ||
          matInfo.specGlossTextureReader,
        defWhite,
        "linear",
      ),
      emissive: tryCreate(
        "emissive",
        matInfo.emissiveTextureReader,
        defBlack,
        "srgb",
      ),
      occlusion: tryCreate(
        "occlusion",
        matInfo.occlusionTextureReader,
        defWhite,
        "linear",
      ),
      clearcoat: tryCreate(
        "clearcoat",
        matInfo.clearcoatTextureReader,
        defWhite,
        "linear",
      ),
      specularColor: tryCreate(
        "specularColor",
        matInfo.specularExtColorTextureReader,
        defWhite,
        "srgb",
      ),
      anisotropy: tryCreate(
        "anisotropy",
        matInfo.anisotropyTextureReader,
        defWhite,
        "linear",
      ),
      iridescence: tryCreate(
        "iridescence",
        matInfo.iridescenceTextureReader,
        defWhite,
        "linear",
      ),
      sheenColor: tryCreate(
        "sheenColor",
        matInfo.sheenColorTextureReader,
        defWhite,
        "srgb",
      ),
      thickness: tryCreate(
        "thickness",
        matInfo.thicknessTextureReader,
        defWhite,
        "linear",
      ),
      // KHR secondary maps. Each
      // is linear-encoded scalar/normal data per the relevant Khronos
      // extension specs (clearcoat normal uses the standard normal-map
      // default placeholder so the FS perturbNormal call passes through
      // identity when the asset omits the texture).
      clearcoatRoughness: tryCreate(
        "clearcoatRoughness",
        matInfo.clearcoatRoughnessTextureReader,
        defWhite,
        "linear",
      ),
      clearcoatNormal: tryCreate(
        "clearcoatNormal",
        matInfo.clearcoatNormalTextureReader,
        defNormal,
        "linear",
      ),
      sheenRoughness: tryCreate(
        "sheenRoughness",
        matInfo.sheenRoughnessTextureReader,
        defWhite,
        "linear",
      ),
      specularFactor: tryCreate(
        "specularFactor",
        matInfo.specularExtTextureReader,
        defWhite,
        "linear",
      ),
      iridescenceThickness: tryCreate(
        "iridescenceThickness",
        matInfo.iridescenceThicknessTextureReader,
        defWhite,
        "linear",
      ),
      // Transmission texture (R = factor scalar) plus the refraction
      // scene-color sample source. The refractionScene fallback is the
      // white placeholder; the actual refraction MRT populated by the
      // SceneRenderer is bound through a separate per-frame rebuild in
      // update(). Stamping the placeholder here keeps the bind group
      // valid at all times.
      transmission: tryCreate(
        "transmission",
        matInfo.transmissionTextureReader,
        defWhite,
        "linear",
      ),
      refractionScene: defWhite,
      created,
      placeholderSlots,
    };
  } catch (error) {
    // A later material slot can fail after earlier slots already allocated
    // textures and queued their mip jobs. Roll back the unpublished set as a
    // unit; do not replace the originating upload/allocation failure with a
    // cleanup error from a lost device.
    for (let i = 0; i < created.length; ++i) {
      destroyOwnedModelTextureBestEffort(created[i], cancelMip);
    }
    created.length = 0;
    throw error;
  }
}

// Mapping of slot name → which matInfo reader field + colorSpace.
// Used by `refreshDeferredModelTextures` to refresh slots that were
// initially fallback-textured because the reader hadn't loaded yet.
// Mirrors the schema in createMaterialTextures so the two stay in sync.
const TEXTURE_SLOT_SCHEMA = [
  {
    slot: "baseColor",
    readers: ["baseColorTextureReader", "diffuseTextureReader"],
    colorSpace: "srgb",
  },
  { slot: "normal", readers: ["normalTextureReader"], colorSpace: "linear" },
  {
    slot: "metallicRoughness",
    readers: ["metallicRoughnessTextureReader", "specGlossTextureReader"],
    colorSpace: "linear",
  },
  { slot: "emissive", readers: ["emissiveTextureReader"], colorSpace: "srgb" },
  {
    slot: "occlusion",
    readers: ["occlusionTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "clearcoat",
    readers: ["clearcoatTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "specularColor",
    readers: ["specularExtColorTextureReader"],
    colorSpace: "srgb",
  },
  {
    slot: "anisotropy",
    readers: ["anisotropyTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "iridescence",
    readers: ["iridescenceTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "sheenColor",
    readers: ["sheenColorTextureReader"],
    colorSpace: "srgb",
  },
  {
    slot: "thickness",
    readers: ["thicknessTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "clearcoatRoughness",
    readers: ["clearcoatRoughnessTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "clearcoatNormal",
    readers: ["clearcoatNormalTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "sheenRoughness",
    readers: ["sheenRoughnessTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "specularFactor",
    readers: ["specularExtTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "iridescenceThickness",
    readers: ["iridescenceThicknessTextureReader"],
    colorSpace: "linear",
  },
  {
    slot: "transmission",
    readers: ["transmissionTextureReader"],
    colorSpace: "linear",
  },
];

/**
 * Per-frame poll: for each slot that was filled with a fallback
 * placeholder when this primitive was first set up, check if the
 * matching glTF texture reader has now resolved its image source.
 * If so, upload the real GPU texture and update primCache.textureViews
 * + gpuTextures so the next bind group rebuild picks it up.
 *
 * Returns true if any slot was upgraded, signaling the caller to
 * rebuild `primCache.textureEntries` so the bind group references
 * the new view instead of the white placeholder.
 *
 * Without this poll the bind group would be built once from whatever
 * textures had loaded by the first frame and never refreshed, leaving
 * late-loading assets solid white.
 *
 * @private
 */
export function refreshDeferredModelTextures(
  device: GPUDevice,
  resourceGeneration: number,
  primCache: PrimitiveRenderData,
  matInfo: MaterialInfo,
  enqueueMip?: EnqueueMipFn,
  cancelMip?: CancelMipFn,
) {
  const placeholders = primCache.placeholderSlots;
  if (!placeholders || placeholders.size === 0) {
    return false;
  }
  let changed = false;
  for (const schema of TEXTURE_SLOT_SCHEMA) {
    if (!placeholders.has(schema.slot)) {
      continue;
    }
    let reader = null;
    for (const r of schema.readers) {
      if (defined((matInfo as unknown as Record<string, ReaderOrNull>)[r])) {
        reader = (matInfo as unknown as Record<string, ReaderOrNull>)[r];
        break;
      }
    }
    if (!defined(reader)) {
      continue;
    }
    const tex = createGPUTextureFromReader(
      device,
      resourceGeneration,
      reader,
      schema.colorSpace,
      enqueueMip,
      cancelMip,
    );
    if (!defined(tex)) {
      continue;
    }
    // Only track in gpuTextures when this renderer owns the lifetime —
    // see tryCreate for the same stub-ownership check. Stub-owned
    // GPUTextures are shared with the CesiumJS Texture wrapper and would
    // double-destroy.
    const reusedFromStub = isTextureOwnedByCompatibilityStub(
      device,
      resourceGeneration,
      reader,
      tex,
    );
    let view: GPUTextureView;
    try {
      // The view is part of publication. Do not append an owned texture or
      // retire its placeholder until this succeeds: createView can throw on a
      // lost device or invalid descriptor after the upload/mip job exists.
      view = createSrgbAwareTextureView(tex, schema.colorSpace);
    } catch (error) {
      if (!reusedFromStub) {
        destroyOwnedModelTextureBestEffort(tex, cancelMip);
      }
      throw error;
    }
    if (!reusedFromStub) {
      primCache.gpuTextures.push(tex);
    }
    primCache.textureViews[schema.slot] = view;
    placeholders.delete(schema.slot);
    changed = true;
  }
  return changed;
}

// Main entry points.

/**
 * Drop a cache whose native ownership tuple no longer matches the context.
 * This is the polling fallback for contexts that predate the invalidation bus
 * and also closes the interval before/after a recovery notification.
 *
 * Callers must run their admission gate before invoking this helper: reading
 * `context.device` is deliberately not part of rejected-model preparation.
 */
export function disposeStaleWebGPUModelCache(
  model: ModelLike,
  device: GPUDevice,
  resourceGeneration: number,
): void {
  const cache = model._webgpuCache;
  if (
    !defined(cache) ||
    (cache.device === device && cache.resourceGeneration === resourceGeneration)
  ) {
    return;
  }
  disposeWebGPUModelCache(model, cache);
}

/** Install the exact-cache invalidation subscription after construction. */
export function subscribeWebGPUModelCacheInvalidation(
  model: ModelLike,
  cache: ModelWebGPUCache,
  context: ModelRenderContext,
): void {
  if (typeof context.onDeviceInvalidated !== "function") {
    return;
  }

  const ownedDevice = cache.device;
  const ownedGeneration = cache.resourceGeneration;
  cache._deviceInvalidationUnsub = context.onDeviceInvalidated(() => {
    // The scene-level recovery walk can clear the public slot before this
    // subscriber runs. Undefined therefore still means this captured cache
    // must be drained; a different live cache is the identity that must never
    // be destroyed by a delayed old-generation callback.
    const activeCache = model._webgpuCache;
    if (
      (defined(activeCache) && activeCache !== cache) ||
      cache.device !== ownedDevice ||
      cache.resourceGeneration !== ownedGeneration
    ) {
      return;
    }
    disposeWebGPUModelCache(model, cache);
  });
}
