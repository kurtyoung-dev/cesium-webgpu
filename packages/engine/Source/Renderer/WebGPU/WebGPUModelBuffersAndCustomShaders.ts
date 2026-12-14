/// <reference types="@webgpu/types" />
import { defined } from "@cesium/core";
import { getWebGPUTextureForDevice } from "./Stubs/WebGLStubTexture.js";
import {
  resetMaterialInfoView,
  AlphaModes,
  MaterialFlags,
} from "../../Scene/Model/ModelMaterialInfo.js";
import {
  createPrimitiveGeometryView,
  resetPrimitiveGeometryView,
} from "../../Scene/Model/ModelPrimitiveGeometry.js";
import {
  generateCustomShaderWGSL,
  packUniformBuffer,
  CUSTOM_SHADER_UBO_BINDING,
  CUSTOM_SHADER_TEXTURE_BINDING_BASE,
  CUSTOM_SHADER_SAMPLER_BINDING,
  MAX_CUSTOM_TEXTURES,
} from "../../Scene/Model/CustomShaderWGSLPipelineStage.js";
import CustomShaderTranslucencyMode from "../../Scene/Model/CustomShaderTranslucencyMode.js";
import {
  WebGPUMipmapGenerator,
  isComputeMipGenerationEnabled,
} from "./WebGPUMipmapGenerator.js";
import { requestModelCustomShaderTranspile } from "./WebGPUModelCustomShaderTranspiler.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import type { StubTextureWrapper } from "./Stubs/WebGLStubTypes.js";
import type {
  CancelMipFn,
  CustomShaderLike,
  EnqueueMipFn,
  MaterialInfo,
  ModelLike,
  ModelWebGPUCache,
  NodeCache,
  PipelineCacheLike,
  PrimitiveGeometry,
  PrimitiveGeometryViewRecord,
  PrimitiveRenderData,
  ReaderOrNull,
  SkinData,
  TypedArray,
} from "./WebGPUModelTypes.js";

// GPU texture creation from a glTF TextureReader.

/**
 * True when the reader's glTF/CesiumJS sampler requests a mipmapped
 * minification filter (the four `*_MIPMAP_*` variants, GL 9984-9987). Mirrors
 * `GltfTextureLoader`'s `samplerRequiresMipmap` / `WebGLStubTexture`'s
 * `wantsMipmaps` gate so the fallback allocation path matches WebGL parity: it
 * only builds a chain for textures WebGL would mipmap, and leaves LINEAR /
 * NEAREST (and all data-lookup) textures single-level.
 */
export function readerRequestsMipmap(textureReader: ReaderOrNull): boolean {
  const sampler =
    textureReader?.texture?._sampler ||
    textureReader?.texture?.sampler ||
    textureReader?.sampler;
  const minFilter = sampler?.minificationFilter ?? sampler?.minFilter;
  // 9984 NEAREST_MIPMAP_NEAREST .. 9987 LINEAR_MIPMAP_LINEAR
  return (
    typeof minFilter === "number" && minFilter >= 9984 && minFilter <= 9987
  );
}

export function createGPUTextureFromReader(
  device: GPUDevice,
  resourceGeneration: number,
  textureReader: ReaderOrNull,
  colorSpace: string,
  enqueueMip?: EnqueueMipFn,
  cancelMip?: CancelMipFn,
): GPUTexture | null {
  if (!defined(textureReader)) {
    return null;
  }

  // Try to get the image source from the CesiumJS Texture
  const cesiumTexture = textureReader.texture;
  if (!defined(cesiumTexture)) {
    return null;
  }

  // In WebGPU mode the CesiumJS Texture is backed by WebGLStubTexture, which
  // uploads the image to a real `GPUTexture` and stashes it on
  // `texture._texture._webgpuTexture.texture`. That upload must be consulted
  // first: `cesiumTexture._source` (the original ImageBitmap) is not retained
  // after upload, so reading only that slot leaves every glTF / 3D Tiles
  // texture on the white placeholder.
  const stubWrapper = cesiumTexture._texture;
  const stubGPU = getWebGPUTextureForDevice(
    stubWrapper,
    device,
    resourceGeneration,
  );
  if (stubGPU && stubGPU.texture) {
    return stubGPU.texture;
  }

  // The CesiumJS Texture._source holds the original ImageBitmap/HTMLImageElement
  const source =
    cesiumTexture._source || cesiumTexture.source || cesiumTexture._image;
  if (!defined(source)) {
    return null;
  }

  // Determine dimensions
  const width = source.width || source.naturalWidth || 1;
  const height = source.height || source.naturalHeight || 1;
  if (width === 0 || height === 0) {
    return null;
  }

  // Every slot stores the image's bytes as `rgba8unorm`, whatever its
  // `colorSpace`, exactly as the compatibility stub and WebGL store them. The
  // model shader decodes the sRGB slots (base colour, diffuse, emissive,
  // specular colour, sheen colour) after filtering, so an `-srgb` format here
  // would decode them a second time.
  const format: GPUTextureFormat = "rgba8unorm";

  // Secondary allocation path, reached only when the CesiumJS Texture has no
  // stub-owned `_webgpuTexture`; the stub path above already allocates and
  // generates a real chain for mipmap-sampler textures. This branch gets a real
  // mip chain too when the source sampler requests mipmaps, so distant tiles
  // trilinear-filter instead of aliasing mip 0, matching the stub path and
  // WebGL. The source here is always an uncompressed ImageBitmap — compressed
  // KTX2 arrives with `internalFormat` and takes `Texture.create` with its own
  // transcoded chain, never this branch — so `rgba8unorm` is
  // RENDER_ATTACHMENT-capable for the blit, which averages the stored bytes as
  // the stub path and WebGL's generateMipmap do. Mip generation is routed through
  // the frame-owned `enqueueTextureMipGeneration`, never a private submit from
  // draw emission. Falls back to a single level when no sink is provided or
  // mipmaps are not requested.
  const wantsMips = defined(enqueueMip) && readerRequestsMipmap(textureReader);
  const mipLevelCount = wantsMips
    ? WebGPUMipmapGenerator.calculateMipLevelCount(width, height)
    : 1;

  const canUseSpdStorage =
    isComputeMipGenerationEnabled(device) &&
    mipLevelCount > 1 &&
    format === "rgba8unorm" &&
    width > 0 &&
    (width & (width - 1)) === 0 &&
    height > 0 &&
    (height & (height - 1)) === 0;

  let gpuTexture: GPUTexture | undefined;
  try {
    gpuTexture = device.createTexture({
      label: `Model glTF texture ${width}x${height} (${format})${
        mipLevelCount > 1 ? ` mip${mipLevelCount}` : ""
      }`,
      size: [width, height, 1],
      format,
      mipLevelCount,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT |
        (canUseSpdStorage ? GPUTextureUsage.STORAGE_BINDING : 0),
    });

    device.queue.copyExternalImageToTexture(
      { source: source as ImageBitmap, flipY: false },
      { texture: gpuTexture },
      { width, height },
    );

    // Enqueue the down-blit of levels 1..N-1 into the shared pre-frame submit.
    // The `copyExternalImageToTexture` of level 0 above is queued first, so it
    // completes before the blit reads it (queue submission order).
    if (mipLevelCount > 1 && defined(enqueueMip)) {
      const accepted = enqueueMip(gpuTexture, format, mipLevelCount);
      if (accepted === false) {
        try {
          gpuTexture.destroy();
        } catch {
          // Rejected work is unpublished; retirement is cleanup-only.
        }
        return null;
      }
    }

    return gpuTexture;
  } catch {
    if (defined(gpuTexture) && defined(cancelMip)) {
      try {
        cancelMip(gpuTexture);
      } catch {
        // Cancellation is bookkeeping; candidate destruction remains owned.
      }
    }
    try {
      gpuTexture?.destroy();
    } catch {
      // Preserve the upload failure contract. The candidate has never been
      // published, so a lost-device destroy error is cleanup-only.
    }
    // Image source may not be usable (e.g., already transferred)
    return null;
  }
}

export function isTextureOwnedByCompatibilityStub(
  device: GPUDevice,
  resourceGeneration: number,
  textureReader: ReaderOrNull,
  texture: GPUTexture,
): boolean {
  return (
    getWebGPUTextureForDevice(
      textureReader?.texture?._texture,
      device,
      resourceGeneration,
    )?.texture === texture
  );
}

// Vertex buffer creation.

export function createVertexBuffer(
  device: GPUDevice,
  data: TypedArray,
  label: string,
): GPUBuffer {
  const buffer = device.createBuffer({
    label,
    size: Math.max(data.byteLength, 4),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  try {
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  } catch (error) {
    try {
      buffer.destroy();
    } catch {
      // Preserve the upload failure; the buffer was never published.
    }
    throw error;
  }
}

/**
 * Expands a flat per-vertex color array to dense RGBA (4 floats per vertex).
 * glTF COLOR_0 may be VEC3 (RGB,
 * opaque) or VEC4 (RGBA); the edge emitter expects RGBA. RGB sources get an
 * implicit alpha of 1.0 (matching WebGL `collectVertexColors`, which pads
 * 3-component colors to opaque).
 *
 * @param {Float32Array} colorFloat Normalized color data (3 or 4 components per vertex).
 * @param {number} components 3 or 4.
 * @param {number} vertexCount Number of vertices.
 * @returns {Float32Array|null} `vertexCount * 4` RGBA floats, or null if unusable.
 * @private
 */
export function expandColorsToRGBA(
  colorFloat: Float32Array | null | undefined,
  components: number,
  vertexCount: number,
): Float32Array | null {
  if (!defined(colorFloat) || !(components === 3 || components === 4)) {
    return null;
  }
  if (!defined(vertexCount) || vertexCount === 0) {
    return null;
  }
  if (colorFloat.length < vertexCount * components) {
    return null;
  }
  if (components === 4) {
    // Already RGBA — return a view sliced to the expected length to drop
    // any trailing padding.
    return colorFloat.length === vertexCount * 4
      ? colorFloat
      : colorFloat.subarray(0, vertexCount * 4);
  }
  const rgba = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    const src = i * 3;
    const dst = i * 4;
    rgba[dst] = colorFloat[src];
    rgba[dst + 1] = colorFloat[src + 1];
    rgba[dst + 2] = colorFloat[src + 2];
    rgba[dst + 3] = 1.0;
  }
  return rgba;
}

// Joint matrix buffer.

/**
 * Creates or updates GPU storage buffer for joint matrices.
 * @private
 */
export function ensureJointMatricesBuffer(
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  nodeCache: NodeCache,
  skinData: SkinData,
) {
  const byteLength = skinData.byteLength;

  // Create storage buffer if it doesn't exist or joint count changed
  if (
    !defined(nodeCache.jointBuffer) ||
    nodeCache.jointBufferSize !== byteLength
  ) {
    if (defined(nodeCache.jointBuffer)) {
      nodeCache.jointBuffer.destroy();
    }
    nodeCache.jointBuffer = device.createBuffer({
      label: `Joint matrices (${skinData.jointCount} joints)`,
      size: byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    nodeCache.jointBufferSize = byteLength;
    // There is no standalone skinning bind group: the renderer composes the
    // merged group 2 bind group per frame from `nodeCache.jointBuffer`
    // directly.
  }

  // Upload joint matrices
  device.queue.writeBuffer(
    nodeCache.jointBuffer,
    0,
    skinData.packedJointMatrices,
  );
}

/**
 * Lazily allocates the per-node prev-frame
 * joint matrix storage buffer that the WGSL velocity pass binds
 * at group(2) binding(4). Sized to match the current `jointBuffer`
 * (`prevPackedJointMatrices` length × 4 bytes); recreated when the
 * skin's joint count changes (skin swaps are rare but legal in glTF).
 *
 * @private
 */
export function ensurePrevJointMatricesBuffer(
  device: GPUDevice,
  nodeCache: NodeCache,
) {
  const byteLength = nodeCache.prevPackedJointMatrices.byteLength;
  if (
    !defined(nodeCache.prevJointBuffer) ||
    nodeCache.prevJointBuffer.size !== byteLength
  ) {
    if (defined(nodeCache.prevJointBuffer)) {
      nodeCache.prevJointBuffer.destroy();
    }
    nodeCache.prevJointBuffer = device.createBuffer({
      label: `Prev joint matrices`,
      size: byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
}

// Per-primitive cache.

/**
 * Pushes a primitive's generated metadata WGSL chunk and class hash into the
 * per-Model pipeline cache immediately before any `getPipeline*` build, so the
 * compiled module prepends the right `struct Metadata` and is keyed by the
 * right class. For non-metadata primitives this clears the cache's metadata
 * state so a stale chunk from a sibling metadata primitive cannot leak in. It
 * costs two field writes, and must run before every pipeline (re)build that
 * could compile a fresh module for this primitive.
 *
 * @param {WebGPUModelPipelineCache} pipelineCache
 * @param {object} primCache per-primitive cache slot
 * @private
 */
export function applyPrimitiveMetadataToPipelineCache(
  pipelineCache: PipelineCacheLike,
  primCache: PrimitiveRenderData,
) {
  // Sticky topology rides the same "set before every getPipeline* build"
  // contract as the metadata/customShader chunks below. Both halves of the axis
  // are replayed together; the decision itself is made once in preparation by
  // `realizeModelPrimitiveTopology`. Defaults to triangle-list for records that
  // carry no topology field.
  pipelineCache.setPrimitiveTopology(
    primCache?.topology ?? "triangle-list",
    primCache?.stripIndexFormat,
  );
  if (defined(primCache?._metadataWGSL)) {
    pipelineCache.setMetadataWGSL(
      primCache._metadataWGSL,
      primCache._metadataClassHash | 0,
      primCache._metadataMatTransport === true,
    );
  } else {
    pipelineCache.clearMetadataWGSL();
  }
  // Set/clear the customShader chunk the same way, so
  // `_getOrCreateShaderModule` prepends it and keys the module by the
  // customShader class for every pipeline (re)build of this primitive.
  if (defined(primCache?._customShaderWGSL)) {
    pipelineCache.setCustomShaderWGSL(
      primCache._customShaderWGSL,
      primCache._customShaderClassHash | 0,
    );
  } else {
    pipelineCache.clearCustomShaderWGSL();
  }
}

/**
 * (Re)builds the model-level native-WGSL customShader resources onto
 * `cache._customShader`:
 *   - `chunk` / `classHash` — the generated WGSL (prepended per-primitive).
 *   - `defines` — MODEL_HAS_WGSL_CUSTOM_SHADER (+ _VERTEX) OR-mask.
 *   - `uboBuffer` — the packed uniforms UBO (refreshed every frame from the
 *     customShader's live uniform values, so `setUniform` takes effect).
 *   - `textureFields` — resolved custom-texture uniform fields.
 *
 * The generated chunk is rebuilt only when the customShader reference (or its
 * WGSL class hash) changes; the UBO contents are re-uploaded every frame (cheap:
 * a handful of vec4s). When the model has no native-WGSL customShader, clears
 * the slot so `defines === 0` and every primitive stays byte-identical.
 *
 * @private
 */
/**
 * A model's {@link CustomShader#translucencyMode} overrides the primitive's
 * effective alpha mode, matching WebGL's {@link CustomShaderPipelineStage}
 * (which sets `alphaOptions.pass`). TRANSLUCENT forces the primitive into the
 * blended translucent pass; OPAQUE forces the opaque pass; INHERIT (the
 * default) leaves the glTF material's alpha mode untouched.
 *
 * `baseInfo` is an immutable renderer-neutral descriptor. `matInfo` is a
 * renderer-owned view for exactly one model primitive generation. Resetting its
 * effective alpha from the base on every update makes a dynamic transition from
 * TRANSLUCENT/OPAQUE back to INHERIT correct without rebuilding the base or
 * leaking mutable state into another view. The effective alpha cascades to every
 * downstream consumer: pipeline blend state, tile-batch passClass, draw-pass
 * selection, and the BLEND depth-write variant.
 *
 * A model with no customShader, or one whose translucencyMode is INHERIT, takes
 * the early return, so matInfo is unchanged and the primitive keeps its
 * authored alpha mode.
 *
 * @param {object} matInfo renderer-owned effective view
 * @param {object} baseInfo immutable authored material descriptor
 * @param {import("../../Scene/Model/Model.js").default} model
 * @private
 */
export function resolveCustomShaderAlphaMode(
  authoredAlphaMode: number,
  model: ModelLike,
): number {
  const customShader = model.customShader;
  if (!defined(customShader)) {
    return authoredAlphaMode;
  }
  const mode = customShader.translucencyMode;
  if (mode === CustomShaderTranslucencyMode.TRANSLUCENT) {
    return AlphaModes.BLEND;
  }
  if (mode === CustomShaderTranslucencyMode.OPAQUE) {
    return AlphaModes.OPAQUE;
  }
  return authoredAlphaMode;
}

export function applyCustomShaderTranslucency(
  matInfo: MaterialInfo,
  baseInfo: MaterialInfo,
  model: ModelLike,
  effectiveAlphaMode = resolveCustomShaderAlphaMode(baseInfo.alphaMode, model),
) {
  resetMaterialInfoView(matInfo, baseInfo);
  matInfo.alphaMode = effectiveAlphaMode;
  // Alpha mode is represented twice: the CPU pass/pipeline classification
  // reads `alphaMode`, while every WGSL variant reads these material flag
  // bits. Keep the renderer-owned view coherent without mutating the cached
  // authored base. Otherwise a forced BLEND pipeline would still shade with
  // authored OPAQUE/MASK alpha semantics (and INHERIT could retain a stale
  // override from the previous frame).
  matInfo.materialFlags =
    baseInfo.materialFlags &
    ~(MaterialFlags.ALPHA_MODE_MASK | MaterialFlags.ALPHA_MODE_BLEND);
  if (effectiveAlphaMode === AlphaModes.MASK) {
    matInfo.materialFlags |= MaterialFlags.ALPHA_MODE_MASK;
  } else if (effectiveAlphaMode === AlphaModes.BLEND) {
    matInfo.materialFlags |= MaterialFlags.ALPHA_MODE_BLEND;
  }
}

/**
 * Native pipelines and every lazy derived variant are keyed by effective alpha
 * semantics. A same-object CustomShader can change translucencyMode without
 * changing either immutable descriptor identity, so the effective value is an
 * explicit primitive-generation signature.
 *
 * @private
 */
export function hasMaterialGenerationChanged(
  primCache: PrimitiveRenderData,
  baseInfo: MaterialInfo,
  effectiveAlphaMode: number,
): boolean {
  return (
    primCache._materialBase !== baseInfo ||
    primCache._effectiveAlphaMode !== effectiveAlphaMode
  );
}

function invalidatePrimitiveCustomShaderBindGroups(
  cache: ModelWebGPUCache,
): void {
  for (const key in cache.primitives) {
    if (!Object.prototype.hasOwnProperty.call(cache.primitives, key)) {
      continue;
    }
    const prim = cache.primitives[key];
    if (!defined(prim)) {
      continue;
    }
    prim.textureEntries = null;
    prim._mergedMaterialBindGroupCache = undefined;
    prim._mergedMaterialBindGroupCacheSilhouette = undefined;
    prim._mergedMaterialBindGroupCacheTranslucent = undefined;
  }
}

function syncPrimitivesCustomShaderState(cache: ModelWebGPUCache): void {
  const cs = cache._customShader;
  const customMask =
    ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER |
    ShaderDefine.MODEL_HAS_WGSL_CUSTOM_VERTEX;
  for (const key in cache.primitives) {
    if (!Object.prototype.hasOwnProperty.call(cache.primitives, key)) {
      continue;
    }
    const prim = cache.primitives[key];
    if (!defined(prim)) {
      continue;
    }
    const nextDefines = defined(cs)
      ? ((prim.materialDefines | 0) & ~customMask) | cs.defines
      : (prim.materialDefines | 0) & ~customMask;
    const nextWgsl = defined(cs) ? cs.chunk : null;
    const nextHash = defined(cs) ? cs.classHash | 0 : 0;
    if (
      prim.materialDefines !== nextDefines ||
      prim._customShaderWGSL !== nextWgsl ||
      (prim._customShaderClassHash | 0) !== nextHash
    ) {
      prim.materialDefines = nextDefines;
      prim._customShaderWGSL = nextWgsl;
      prim._customShaderClassHash = nextHash;
      prim._pipelineNeedsRefetch = true;
      prim.textureEntries = null;
      prim.depthWritePipeline = null;
      prim.pickPipeline = null;
      prim.snapPipeline = null;
      prim.pickHoverPipeline = null;
      prim.pickPrecisePass1Pipeline = null;
      prim.pickPrecisePass2Pipeline = null;
      prim.silhouettePipeline = null;
      prim.silhouetteColorPipeline = null;
      prim.translucentPipeline = null;
      prim.velocityPipeline = null;
      prim._mergedMaterialBindGroupCache = undefined;
      prim._mergedMaterialBindGroupCacheSilhouette = undefined;
      prim._mergedMaterialBindGroupCacheTranslucent = undefined;
    }
  }
}

export function ensureModelCustomShaderResources(
  device: GPUDevice,
  model: ModelLike,
  cache: ModelWebGPUCache,
  _pipelineCache?: PipelineCacheLike,
): "ready" | "pending" | "failed" | "none" {
  void _pipelineCache;
  const customShader = model.customShader;
  let effectiveCustomShader: CustomShaderLike | null | undefined = customShader;
  let transpileStatus: "ready" | "pending" | "failed" | "none" = "none";
  let hasWgsl =
    defined(customShader) &&
    (defined(customShader.wgslFragmentShaderText) ||
      defined(customShader.wgslVertexShaderText));
  if (
    !hasWgsl &&
    defined(customShader) &&
    typeof customShader.fragmentShaderText === "string"
  ) {
    const transpileEntry = requestModelCustomShaderTranspile(
      customShader,
      () => {
        if (cache._customShader?.customShader !== customShader) {
          cache._customShader = null;
        }
      },
    );
    transpileStatus = transpileEntry.status;
    if (
      transpileEntry.status === "ready" &&
      defined(transpileEntry.wgslFragment)
    ) {
      effectiveCustomShader = Object.assign(
        Object.create(Object.getPrototypeOf(customShader)),
        customShader,
        { wgslFragmentShaderText: transpileEntry.wgslFragment },
      ) as CustomShaderLike;
      hasWgsl = true;
    }
  }
  if (!hasWgsl) {
    // Release any prior resources (customShader removed / swapped to pending or unsupported GLSL).
    if (defined(cache._customShader?.uboBuffer)) {
      cache._customShader.uboBuffer.destroy();
    }
    // Keep the common no-custom-shader path write-free. `undefined` and null
    // are both absence states throughout this renderer; only stamp null when
    // a live native resource was actually retired.
    if (defined(cache._customShader)) {
      cache._customShader = null;
      syncPrimitivesCustomShaderState(cache);
    }
    return defined(customShader) && transpileStatus !== "pending"
      ? "failed"
      : transpileStatus;
  }

  let cs = cache._customShader;
  // Rebuild the generated chunk when the customShader reference changes.
  if (!defined(cs) || cs.customShader !== customShader) {
    const generated = generateCustomShaderWGSL(
      effectiveCustomShader as unknown as Parameters<
        typeof generateCustomShaderWGSL
      >[0],
    );
    if (!defined(generated)) {
      // Native-WGSL vertex-only without a fragment body isn't supported by the
      // generator (needs a fragment body); fall back to no customShader.
      if (defined(cs?.uboBuffer)) {
        cs.uboBuffer.destroy();
      }
      cache._customShader = null;
      syncPrimitivesCustomShaderState(cache);
      return "failed";
    }
    if (defined(cs?.uboBuffer)) {
      cs.uboBuffer.destroy();
    }
    let defines = ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER;
    if (generated.hasVertex) {
      defines |= ShaderDefine.MODEL_HAS_WGSL_CUSTOM_VERTEX;
    }
    cs = {
      customShader: customShader!,
      chunk: generated.wgsl,
      classHash: generated.classHash | 0,
      defines,
      uboFields: generated.uboFields,
      textureFields: generated.textureFields as Array<{ uniformName: string }>,
      uboBuffer: null,
      uboByteLength: 0,
    };
    cache._customShader = cs;
    syncPrimitivesCustomShaderState(cache);
  }

  // (Re)pack + upload the uniforms UBO from the live uniform values every frame.
  const packed = packUniformBuffer(
    cs.uboFields as object[],
    customShader as unknown as Parameters<typeof packUniformBuffer>[1],
  );
  if (!defined(cs.uboBuffer) || cs.uboByteLength !== packed.byteLength) {
    if (defined(cs.uboBuffer)) {
      cs.uboBuffer.destroy();
    }
    cs.uboBuffer = device.createBuffer({
      label: "CustomShader uniforms UBO",
      size: packed.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    cs.uboByteLength = packed.byteLength;
  }
  device.queue.writeBuffer(cs.uboBuffer, 0, packed);

  // Refresh per-primitive custom texture entries when async URL/video
  // TextureUniforms resolve or swap backing GPUTextureViews.
  const textureFields = cs.textureFields ?? [];
  if (textureFields.length > 0) {
    const resolvedViews: Array<GPUTextureView | null> = new Array(
      textureFields.length,
    );
    let viewsChanged =
      !defined(cs._boundTextureViews) ||
      cs._boundTextureViews.length !== textureFields.length;
    for (let k = 0; k < textureFields.length; k++) {
      const tex = cs.customShader?._textureManager?.getTexture(
        textureFields[k].uniformName,
      );
      const stubTexture = getWebGPUTextureForDevice(
        tex?._texture ?? (tex as unknown as StubTextureWrapper),
        cache.device,
        cache.resourceGeneration,
      );
      const view = stubTexture?.view ?? null;
      resolvedViews[k] = view;
      if (!viewsChanged && cs._boundTextureViews![k] !== view) {
        viewsChanged = true;
      }
    }
    if (viewsChanged) {
      cs._boundTextureViews = resolvedViews;
      invalidatePrimitiveCustomShaderBindGroups(cache);
    }
  }
  return "ready";
}

/**
 * Returns true only when native custom-shader resources can exist or need to
 * be retired. The default representative-content path has neither a custom
 * shader nor a cached native realization, so it can skip the function call
 * and all of its feature checks. Native WGSL text always enters, including an
 * in-place GLSL-to-WGSL mutation, and a cached realization always enters so
 * runtime removal or a WGSL-to-GLSL mutation still destroys its GPU buffer.
 */
export function shouldPrepareModelCustomShaderResources(
  model: ModelLike,
  cache: ModelWebGPUCache,
): boolean {
  const customShader = model.customShader;
  return (
    defined(cache._customShader) ||
    defined(customShader?.wgslFragmentShaderText) ||
    defined(customShader?.wgslVertexShaderText) ||
    typeof customShader?.fragmentShaderText === "string"
  );
}

/**
 * Builds the customShader group-1 bind-group entries
 * (UBO at binding 50 + `MAX_CUSTOM_TEXTURES` texture/sampler pairs at 51+). Real
 * custom textures are resolved from the customShader's TextureManager (WebGPU
 * view); unused / not-yet-loaded slots fall back to the pipeline cache's 1×1
 * white placeholder + default sampler so every BGL entry is satisfied. Returns
 * `[]` when the model has no native-WGSL customShader (so the entry list matches
 * the minimal materialBGL).
 *
 * @private
 */
export function getCustomShaderEntries(
  cache: ModelWebGPUCache,
  pipelineCache: PipelineCacheLike,
) {
  const cs = cache._customShader;
  if (!defined(cs) || !defined(cs.uboBuffer)) {
    return [];
  }
  const entries: GPUBindGroupEntry[] = [
    { binding: CUSTOM_SHADER_UBO_BINDING, resource: { buffer: cs.uboBuffer } },
  ];
  const placeholderView = pipelineCache.getDefaultTextureView(
    pipelineCache.defaultWhiteTexture,
  );
  const textureFields = cs.textureFields ?? [];
  for (let k = 0; k < MAX_CUSTOM_TEXTURES; k++) {
    let view = placeholderView;
    if (k < textureFields.length) {
      const tex = cs.customShader._textureManager?.getTexture(
        textureFields[k].uniformName,
      );
      const stubTexture = getWebGPUTextureForDevice(
        tex?._texture ?? (tex as unknown as StubTextureWrapper),
        cache.device,
        cache.resourceGeneration,
      );
      const wgpuView = stubTexture?.view;
      if (defined(wgpuView)) {
        view = wgpuView;
      }
    }
    entries.push({
      binding: CUSTOM_SHADER_TEXTURE_BINDING_BASE + k,
      resource: view,
    });
  }
  // A single shared sampler serves all custom textures.
  entries.push({
    binding: CUSTOM_SHADER_SAMPLER_BINDING,
    resource: pipelineCache.defaultSampler,
  });
  return entries;
}

export function getPrimitiveGeometryView(
  cache: ModelWebGPUCache,
  primKey: string,
  base: PrimitiveGeometry,
): PrimitiveGeometryViewRecord {
  const geometryViews = (cache.geometryViews ??= {});
  let record = geometryViews[primKey];
  if (!defined(record) || record.base !== base) {
    record = {
      base,
      view: createPrimitiveGeometryView(base) as PrimitiveGeometry,
    };
    geometryViews[primKey] = record;
  } else {
    resetPrimitiveGeometryView(record.view, base);
  }
  return record;
}

export function getGeometryAnnotationMask(geometry: PrimitiveGeometry): number {
  return (
    (geometry.hasFeatureId0 ? 1 : 0) |
    (geometry.hasMetadata ? 2 : 0) |
    (geometry.hasPropertyTextures ? 4 : 0) |
    (geometry.hasPropertyTables ? 8 : 0) |
    (geometry.metadataMatTransport ? 16 : 0)
  );
}
