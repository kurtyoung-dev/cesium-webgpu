/// <reference types="@webgpu/types" />
// The glTF-mode → WebGPU-topology decision lives in a single module. This
// renderer does not know which modes map where; it stores what it is handed.
import { defined } from "@cesium/core";
import { getDeviceRuntimeCapabilities } from "./WebGPUDeviceRuntimeCapabilities.js";
import {
  packNormalsToSnorm1010102,
  packTangentsToSnorm1010102,
  shouldPackModelNormalsTangents,
} from "./WebGPUModelVertexPacking.js";
import { realizeModelPrimitiveTopology } from "./WebGPUModelTopology.js";
import { AlphaModes } from "../../Scene/Model/ModelMaterialInfo.js";
import { normalizeColorData } from "../../Scene/Model/ModelPrimitiveGeometry.js";
import {
  ensureMetadataResources,
  ensurePropertyTextureResources,
  ensurePropertyTableResources,
} from "./WebGPUModelMetadata.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import {
  applyPrimitiveMetadataToPipelineCache,
  createGPUTextureFromReader,
  createVertexBuffer,
  expandColorsToRGBA,
  getCustomShaderEntries,
  isTextureOwnedByCompatibilityStub,
} from "./WebGPUModelBuffersAndCustomShaders.js";
import { destroyPrimitiveCacheResources } from "./WebGPUModelCacheCleanup.js";
import {
  createMaterialTextures,
  destroyOwnedModelTextureBestEffort,
} from "./WebGPUModelMaterialTextures.js";
import {
  computeMaterialDefines,
  type CancelMipFn,
  type EnqueueMipFn,
  type MaterialInfo,
  type ModelWebGPUCache,
  type PipelineCacheLike,
  type PrimitiveGeometry,
  type PrimitiveRenderData,
} from "./WebGPUModelTypes.js";

/**
 * Creates or retrieves cached GPU resources for a single primitive.
 * @private
 */
export function ensurePrimitiveCache(
  device: GPUDevice,
  cache: ModelWebGPUCache,
  pipelineCache: PipelineCacheLike,
  primKey: string | number,
  geometry: PrimitiveGeometry,
  matInfo: MaterialInfo,
  enqueueMip?: EnqueueMipFn,
  cancelMip?: CancelMipFn,
): PrimitiveRenderData {
  if (defined(cache.primitives[primKey])) {
    return cache.primitives[primKey];
  }

  // The topology realization, computed once per primitive here in preparation
  // and never revisited at draw time. It resolves the glTF draw mode to a
  // WebGPU topology, decides the strip index format, repairs uint8
  // primitive-restart sentinels for the restart-capable modes, closes
  // LINE_LOOPs, expands TRIANGLE_FANs, and synthesizes indices for the
  // non-indexed modes that need them. Everything downstream — the index
  // buffer, every pipeline descriptor, every pipeline cache key, and the
  // shadow cast key — reads this record rather than re-deriving any of it.
  const topologyRealization = realizeModelPrimitiveTopology({
    primitiveType: geometry.primitiveType,
    indexData: geometry.indexData,
    vertexCount: geometry.vertexCount,
    indexSourceComponentBytes: geometry.indexSourceComponentBytes,
  });

  const primCache: PrimitiveRenderData = {
    positionBuffer: null,
    normalBuffer: null,
    tangentBuffer: null,
    uvBuffer: null,
    colorBuffer: null,
    jointsBuffer: null,
    weightsBuffer: null,
    featureIdBuffer: null,
    // Per-vertex scalar metadata buffer (EXT_structural_metadata property
    // attribute), bound at vertex slot 9 when MODEL_HAS_METADATA is set.
    // Created from `geometry.metadataData` below; owned by
    // `WebGPUModelMetadata.ensureMetadataResources` for the GPU upload.
    _metadataBuffer: null,
    // True when the slot-9 buffer carries the widened 16-float MAT3/MAT4
    // transport (stride 64, locations 9-12). Persisted from
    // `geometry.metadataMatTransport` below and fed to the pipeline cache's
    // sticky state on every pipeline (re)build.
    _metadataMatTransport: false,
    // Property-texture bind-group entries (bindings 39..), resolved and
    // uploaded by `ensurePropertyTextureResources`. Spliced into the merged
    // group-1 bind group when MODEL_HAS_PROPERTY_TEXTURES is set.
    _propertyTextureResources: null,
    propertyTextureEntries: null,
    // Property-table bind-group entries (bindings 44-45), resolved and
    // uploaded by `ensurePropertyTableResources`. Spliced into the merged
    // group-1 bind group when MODEL_HAS_PROPERTY_TABLES is set.
    _propertyTableResources: null,
    propertyTableEntries: null,
    indexBuffer: null,
    indexCount: 0,
    indexFormat: "uint16",
    vertexCount: geometry.vertexCount,
    // The realized topology axis. Every pipeline (re)build for this primitive
    // feeds both fields to the pipeline cache via
    // `applyPrimitiveMetadataToPipelineCache`.
    topology: topologyRealization.topology,
    stripIndexFormat: topologyRealization.stripIndexFormat,
    materialBindGroup: null,
    textureBindGroup: null,
    pipeline: null,
    gpuTextures: [],
    hasSkinningAttributes: false,
  };

  try {
    // Position buffer (model-space, 3 floats per vertex, not a high/low split)
    primCache.positionBuffer = createVertexBuffer(
      device,
      geometry.positionData,
      `Prim position`,
    );

    const packNormalsTangents = shouldPackModelNormalsTangents(
      device,
      getDeviceRuntimeCapabilities(device).snorm1010102,
    );

    // Normal buffer
    if (geometry.hasNormals) {
      const normalUploadData =
        packNormalsTangents && defined(geometry.normalData)
          ? packNormalsToSnorm1010102(geometry.normalData)
          : geometry.normalData;
      primCache.normalBuffer = createVertexBuffer(
        device,
        normalUploadData,
        `Prim normal`,
      );
    }

    // Tangent buffer
    if (geometry.hasTangents) {
      const tangentUploadData =
        packNormalsTangents && defined(geometry.tangentData)
          ? packTangentsToSnorm1010102(geometry.tangentData)
          : geometry.tangentData;
      primCache.tangentBuffer = createVertexBuffer(
        device,
        tangentUploadData,
        `Prim tangent`,
      );
    }

    // TexCoord0 buffer
    if (geometry.hasTexCoord0) {
      primCache.uvBuffer = createVertexBuffer(
        device,
        geometry.texCoord0Data,
        `Prim uv0`,
      );
    }

    // TexCoord1 buffer — glTF textureInfos carry a `texCoord: 0|1` flag,
    // so occlusion + clearcoat-normal frequently want TEXCOORD_1 while the
    // base color stays on TEXCOORD_0. Upload the slot whenever the primitive
    // provided it; the pipeline layout + shader consumer wire it to the
    // binding used by textures whose texCoord == 1 (see
    // WebGPUModelPipelineCache.js vertex-layout slot 7 / TEXCOORD_1).
    if (geometry.hasTexCoord1 && defined(geometry.texCoord1Data)) {
      primCache.uv1Buffer = createVertexBuffer(
        device,
        geometry.texCoord1Data,
        `Prim uv1`,
      );
    }

    // Color0 buffer (normalize to float32)
    if (geometry.hasColor0) {
      const colorFloat = normalizeColorData(
        geometry.color0Data,
        geometry.color0ComponentType,
        geometry.color0Normalized,
      );
      // The slot-4 vertex layout is float32x4 (16-byte stride), but a glTF
      // COLOR_0 accessor may be VEC3 (12-byte stride). `normalizeColorData`
      // converts the component type but preserves the component count, so a
      // VEC3 source produces a 12-byte-stride buffer that the GPU reads at a
      // 16-byte stride, giving progressively shifted, corrupted vertex colors.
      // Widen RGB→RGBA (alpha = 1.0) so the stride matches the layout,
      // mirroring the edge emitter's path; `expandColorsToRGBA` is a no-op for
      // VEC4 sources.
      // Component count is detected from the buffer length (the geometry's
      // `color0ComponentCount` is not plumbed through the WebGPU path).
      const color0Components =
        defined(colorFloat) && geometry.vertexCount > 0
          ? Math.round(colorFloat.length / geometry.vertexCount)
          : 4;
      const rgba = expandColorsToRGBA(
        colorFloat,
        color0Components,
        geometry.vertexCount,
      );
      primCache.colorBuffer = createVertexBuffer(
        device,
        rgba ?? colorFloat,
        `Prim color`,
      );
    }

    // Joints0 buffer (for skinning)
    if (geometry.hasJoints && defined(geometry.joints0Data)) {
      // JOINTS_0 must be uint32x4 for the shader
      let jointsData = geometry.joints0Data;
      if (!(jointsData instanceof Uint32Array)) {
        // Convert from Uint8Array or Uint16Array to Uint32Array
        jointsData = new Uint32Array(jointsData);
      }
      primCache.jointsBuffer = createVertexBuffer(
        device,
        jointsData,
        `Prim joints`,
      );
      primCache.hasSkinningAttributes = true;
    }

    // Weights0 buffer (for skinning)
    if (defined(geometry.weights0Data)) {
      primCache.weightsBuffer = createVertexBuffer(
        device,
        geometry.weights0Data,
        `Prim weights`,
      );
    }

    // `_FEATURE_ID_0` (b3dm `_BATCHID`) vertex
    // buffer. Required for per-feature pick / per-feature styling on
    // tilesets that encode feature IDs as a vertex attribute (the
    // dominant b3dm case). Without this slot bound, the FS pick path
    // can only resolve features when the source uses the
    // EXT_mesh_features texture variant — almost no production tileset
    // does.
    if (geometry.hasFeatureId0 && defined(geometry.featureId0Data)) {
      primCache.featureIdBuffer = createVertexBuffer(
        device,
        geometry.featureId0Data,
        `Prim featureId`,
      );
    }

    // EXT_structural_metadata property-attribute vertex buffer (slot 9).
    // `geometry.metadataData` is the per-vertex scalar resolved at the
    // extractPrimitiveGeometry call site; the GPU upload is owned by
    // `WebGPUModelMetadata.ensureMetadataResources`, parallel to how the
    // featureId path splits buffer ownership. Only present when the model
    // has structural metadata mapping to this primitive — otherwise
    // `geometry.metadataData` is undefined and slot 9 is omitted from the
    // layout, keeping non-metadata models byte-identical.
    if (geometry.hasMetadata && defined(geometry.metadataData)) {
      ensureMetadataResources(
        device,
        primCache,
        geometry.metadataData as Float32Array,
      );
    }
    // Property-texture GPU resources. Upload each unique physical property
    // texture (sourced from the glTF texture reader, like PBR textures) plus
    // the shared property sampler, producing the bind-group entries spliced
    // into group 1 below. Only when the primitive maps at least one property
    // texture; non-property-texture models leave `propertyTextureEntries` null
    // and stay byte-identical.
    if (
      geometry.hasPropertyTextures &&
      defined(geometry.propertyTextureLayout)
    ) {
      const ptResources = ensurePropertyTextureResources(
        device,
        primCache,
        geometry.propertyTextureLayout,
        (reader) => {
          const texture = createGPUTextureFromReader(
            device,
            cache.resourceGeneration,
            reader,
            "linear",
            enqueueMip,
            cancelMip,
          );
          const owned =
            defined(texture) &&
            !isTextureOwnedByCompatibilityStub(
              device,
              cache.resourceGeneration,
              reader,
              texture,
            );
          return {
            texture,
            owned,
            release:
              owned && defined(texture)
                ? () => destroyOwnedModelTextureBestEffort(texture, cancelMip)
                : undefined,
          };
        },
        pipelineCache.defaultPropertyTexture,
        pipelineCache.propertyTextureSampler,
      );
      if (defined(ptResources)) {
        // Pad to the full MAX_PROPERTY_TEXTURES BGL slot count with placeholders.
        primCache.propertyTextureEntries = pipelineCache.propertyTextureEntries(
          ptResources.entries,
        );
      }
    }
    // Property-table GPU resources. Re-upload the loader's retained packed
    // RGBA8 bytes into a single rgba8unorm GPUTexture (rows = properties,
    // columns = features), producing the (texture, sampler) bind-group entries
    // spliced into group 1 below. Only when the primitive maps a GPU-compatible
    // property table via an attribute feature-ID set; non-property-table models
    // leave `propertyTableEntries` null and stay byte-identical.
    if (geometry.hasPropertyTables && defined(geometry.propertyTableLayout)) {
      const tblResources = ensurePropertyTableResources(
        device,
        primCache,
        geometry.propertyTableLayout,
        pipelineCache.propertyTextureSampler,
      );
      if (defined(tblResources)) {
        primCache.propertyTableEntries = pipelineCache.propertyTableEntries(
          tblResources.entries,
        );
      }
    }
    // Persist the generated WGSL chunk and class hash on the primitive cache so
    // every pipeline (re)build for this primitive (color / pick / depth-write /
    // velocity / classification) prepends the same chunk and keys its module by
    // the same class. The renderer feeds them to the pipeline cache via
    // `setMetadataWGSL` immediately before each `getPipeline*` call below.
    // Persisted when the primitive has either attributes or textures.
    if (
      (geometry.hasMetadata ||
        geometry.hasPropertyTextures ||
        geometry.hasPropertyTables) &&
      defined(geometry.metadataWGSL)
    ) {
      primCache._metadataWGSL = geometry.metadataWGSL;
      primCache._metadataClassHash = geometry.metadataClassHash | 0;
      // Persist the widened-transport flag so every pipeline (re)build for this
      // primitive feeds the pipeline cache's sticky `metadataMatTransport`
      // state alongside the chunk.
      primCache._metadataMatTransport = geometry.metadataMatTransport === true;
    }

    // The realized index list. `realizedIndexData` is the source array by
    // reference whenever nothing had to change, so the TRIANGLES and
    // already-native paths allocate nothing here.
    //
    // Index synthesis covers every non-indexed mode except TRIANGLES, because
    // WebGPU validates a non-indexed `draw(vertexCount)` CPU-side against every
    // vertex-step buffer's bound size, and the missing-attribute slots
    // (normal/tangent/uv/joints/weights on a typical point cloud) bind the
    // pipeline cache's 1-element default buffers. That is fine for
    // `drawIndexed`, whose out-of-range vertex fetches clamp to zero via robust
    // access, but a hard validation error for `draw()` ("Vertex range requires
    // a larger buffer"). Sequential indices are GPU-equivalent for every
    // topology. Non-indexed TRIANGLES primitives keep the plain draw() path and
    // share the same validation gap when attributes are missing.
    //
    // The realized list is written to the geometry view, never to the cached
    // base descriptor — `resetPrimitiveGeometryView` restores these three
    // fields from the base on every reuse — so downstream readers see the list
    // that was actually uploaded.
    const realizedIndexData = topologyRealization.indexData;
    if (defined(realizedIndexData)) {
      geometry.indexData = realizedIndexData;
      geometry.indexCount = topologyRealization.indexCount;
      geometry.indexType =
        topologyRealization.indexFormat === "uint32"
          ? "UNSIGNED_INT"
          : "UNSIGNED_SHORT";

      primCache.indexFormat = topologyRealization.indexFormat;
      primCache.indexCount = topologyRealization.indexCount;
      // WebGPU requires the `writeBuffer` source byteLength to be a
      // multiple of 4. Uint16 index buffers with an odd index count
      // produce `byteLength % 4 === 2`, which `writeBuffer` rejects, and
      // real glTF assets have them — CZML Model Articulations is one.
      // Pad both the buffer and the source to the nearest 4 bytes; the
      // extra slot is never read, because `indexCount` stays at the
      // geometry's authoritative value.
      const indexByteLength = realizedIndexData.byteLength;
      const alignedIndexByteLength = (indexByteLength + 3) & ~3;
      primCache.indexBuffer = device.createBuffer({
        label: `Prim index`,
        size: Math.max(alignedIndexByteLength, 4),
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      if (alignedIndexByteLength === indexByteLength) {
        device.queue.writeBuffer(primCache.indexBuffer, 0, realizedIndexData);
      } else {
        const padded = new Uint8Array(alignedIndexByteLength);
        padded.set(
          new Uint8Array(
            realizedIndexData.buffer,
            realizedIndexData.byteOffset,
            indexByteLength,
          ),
        );
        device.queue.writeBuffer(primCache.indexBuffer, 0, padded);
      }
    }

    // Pipeline (varies by alpha mode and double-sided).
    // Select the materialDefines bitmask from the primitive's material
    // flags. The value is tracked on primCache so subsequent pipeline
    // lookups (pick, velocity, classification, depth-write) stay
    // consistent across passes for this primitive. It also filters the
    // texture-entries array and selects the matching per-variant
    // materialBGL when building the merged group 1 bind group below.
    //
    // The primitive's TEXCOORD_1 attribute presence drives
    // MODEL_HAS_TEXCOORD_1. When unset, the pipeline omits vertex buffer
    // slot 7 (an 8-slot layout, fitting Edge's adapter cap of
    // `maxVertexBuffers = 8`); when set, the layout includes slot 7
    // (9 slots, requiring an adapter with 9 or more).
    //
    // Slot 8 (featureId0) works the same way. With both flags off — the
    // common case for standard glTF models without multi-UV or batched
    // feature IDs — the pipeline lands at 7 slots, leaving headroom on
    // Edge's adapter. The implicit-range synthesis above sets
    // `geometry.hasFeatureId0 = true` when a batched 3D Tile expects
    // feature IDs but the glTF accessor is missing, so this read sees the
    // final, post-synthesis value.
    let materialDefines = computeMaterialDefines(matInfo.materialFlags);
    if (geometry.hasTexCoord1) {
      materialDefines |= ShaderDefine.MODEL_HAS_TEXCOORD_1;
    }
    if (geometry.hasFeatureId0) {
      materialDefines |= ShaderDefine.MODEL_HAS_FEATURE_ID_0;
    }
    // Presence gate. Flip MODEL_HAS_METADATA only when the primitive
    // actually carries a property-attribute scalar (resolved into
    // `geometry.metadataData` upstream and uploaded above). That adds vertex
    // slot 9 to the layout and activates the WGSL metadata ifdef blocks. When
    // unset (the common case), the bit is absent, the layout omits slot 9,
    // the WGSL preprocessor strips every metadata block, and the model is
    // byte-identical to a build without metadata support.
    if (geometry.hasMetadata && defined(primCache._metadataBuffer)) {
      materialDefines |= ShaderDefine.MODEL_HAS_METADATA;
    }
    // Presence gate. Flip MODEL_HAS_PROPERTY_TEXTURES only when the primitive
    // maps at least one GPU-compatible property texture and its bind-group
    // entries resolved. That selects the property-texture materialBGL variant
    // (extra sampled-texture bindings 39..) and activates the generated chunk's
    // binding/sampling code. It is independent of MODEL_HAS_METADATA: a model
    // can have property textures without property attributes, and vice versa.
    // When unset (the common case), the bit is absent, the minimal materialBGL
    // is used, and the model is byte-identical to a build without property
    // textures.
    if (
      geometry.hasPropertyTextures &&
      defined(primCache.propertyTextureEntries)
    ) {
      materialDefines |= ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES;
    }
    // Presence gate. Flip MODEL_HAS_PROPERTY_TABLES only when the primitive
    // maps a GPU-compatible property table and its bind-group entries
    // resolved. That selects the property-table materialBGL variant (extra
    // sampled-texture binding 44 and sampler 45) and activates the generated
    // chunk's textureLoad code. It is independent of the attribute and texture
    // metadata bits. When unset (the common case), the bit is absent, the
    // minimal materialBGL is used, and the model is byte-identical to a build
    // without property tables.
    if (geometry.hasPropertyTables && defined(primCache.propertyTableEntries)) {
      materialDefines |= ShaderDefine.MODEL_HAS_PROPERTY_TABLES;
    }
    // OR in the model-level customShader defines (MODEL_HAS_WGSL_CUSTOM_SHADER
    // plus an optional _VERTEX) and stash the generated chunk and hash on the
    // primitive, so every pipeline (re)build for this primitive prepends it and
    // keys its module by the customShader class. When the model has no
    // native-WGSL customShader, `cache._customShader` is null: no bits, no
    // chunk, byte-identical.
    if (defined(cache._customShader)) {
      materialDefines |= cache._customShader.defines;
      primCache._customShaderWGSL = cache._customShader.chunk;
      primCache._customShaderClassHash = cache._customShader.classHash | 0;
    }
    primCache.materialDefines = materialDefines;
    // Feed the generated metadata chunk and class hash to the pipeline cache
    // before the build; this is a no-op clear for non-metadata primitives.
    applyPrimitiveMetadataToPipelineCache(pipelineCache, primCache);
    primCache.pipeline = pipelineCache.getPipeline(
      matInfo.alphaMode,
      matInfo.isDoubleSided,
      materialDefines,
    );

    // Translucent BLEND primitives eagerly cache the depth-write variant
    // too. A 3D-tile model whose content carries this primitive may set
    // `depthForTranslucentClassification = true` on its WebGPUDrawCommand
    // (per `Cesium3DTile.update`); when that flag is set the command will
    // bind this variant in `WebGPUDrawCommand.execute()` so the tile
    // surface populates the scene-FB depth attachment, letting the
    // stencil-based GroundPrimitive classifier clip against the tile.
    // OPAQUE/MASK primitives already write depth, so the variant only
    // matters for BLEND.
    if (matInfo.alphaMode === AlphaModes.BLEND) {
      primCache.depthWritePipeline = pipelineCache.getDepthWritePipeline(
        matInfo.alphaMode,
        matInfo.isDoubleSided,
        materialDefines,
      );
    }

    // Create GPU textures from glTF image sources
    const textures = createMaterialTextures(
      device,
      cache.resourceGeneration,
      pipelineCache,
      matInfo,
      enqueueMip,
      cancelMip,
    );
    primCache.gpuTextures = textures.created;
    // Stash matInfo + placeholderSlots so the per-frame
    // refreshDeferredModelTextures helper can poll the readers and
    // upgrade fallback-textured slots when the real images finish
    // loading. See refreshDeferredModelTextures() comment.
    primCache.matInfo = matInfo;
    primCache.placeholderSlots = textures.placeholderSlots;

    // Texture bind group — one sampler per slot, resolved from the glTF
    // textureInfo's sampler block so per-texture magFilter / wrapS / wrapT
    // actually propagate. Missing samplers fall back to defaultSampler
    // (linear / linear / repeat) which matches the glTF spec default.
    const defSampler = pipelineCache.defaultSampler;
    const baseSampler = pipelineCache.getSamplerForReader(
      matInfo.baseColorTextureReader || matInfo.diffuseTextureReader,
    );
    const normalSampler = pipelineCache.getSamplerForReader(
      matInfo.normalTextureReader,
    );
    const mrSampler = pipelineCache.getSamplerForReader(
      matInfo.metallicRoughnessTextureReader || matInfo.specGlossTextureReader,
    );
    const emissiveSampler = pipelineCache.getSamplerForReader(
      matInfo.emissiveTextureReader,
    );
    const occlusionSampler = pipelineCache.getSamplerForReader(
      matInfo.occlusionTextureReader,
    );
    // Cache per-binding views and samplers on the prim cache so the
    // texture bind group can be rebuilt cheaply when the SceneRenderer's
    // refraction capture publishes a new `_refractionSceneView`. Without
    // this cache the rebuild would have to re-create the views every
    // frame from `textures.*`.
    primCache.textureViews = {
      baseColor: pipelineCache.getDefaultTextureView(textures.baseColor),
      normal: pipelineCache.getDefaultTextureView(textures.normal),
      metallicRoughness: pipelineCache.getDefaultTextureView(
        textures.metallicRoughness,
      ),
      emissive: pipelineCache.getDefaultTextureView(textures.emissive),
      occlusion: pipelineCache.getDefaultTextureView(textures.occlusion),
      clearcoat: pipelineCache.getDefaultTextureView(textures.clearcoat),
      specularColor: pipelineCache.getDefaultTextureView(
        textures.specularColor,
      ),
      anisotropy: pipelineCache.getDefaultTextureView(textures.anisotropy),
      iridescence: pipelineCache.getDefaultTextureView(textures.iridescence),
      sheenColor: pipelineCache.getDefaultTextureView(textures.sheenColor),
      thickness: pipelineCache.getDefaultTextureView(textures.thickness),
      clearcoatRoughness: pipelineCache.getDefaultTextureView(
        textures.clearcoatRoughness,
      ),
      clearcoatNormal: pipelineCache.getDefaultTextureView(
        textures.clearcoatNormal,
      ),
      sheenRoughness: pipelineCache.getDefaultTextureView(
        textures.sheenRoughness,
      ),
      specularFactor: pipelineCache.getDefaultTextureView(
        textures.specularFactor,
      ),
      iridescenceThickness: pipelineCache.getDefaultTextureView(
        textures.iridescenceThickness,
      ),
      transmission: pipelineCache.getDefaultTextureView(textures.transmission),
      refractionPlaceholder: pipelineCache.getDefaultTextureView(
        textures.refractionScene,
      ),
    };
    primCache.textureSamplers = {
      base: baseSampler || defSampler,
      normal: normalSampler || defSampler,
      mr: mrSampler || defSampler,
      emissive: emissiveSampler || defSampler,
      occlusion: occlusionSampler || defSampler,
      def: defSampler,
    };
    // A slot whose texture has not arrived yet was given the default sampler
    // above. The deferred refresh resolves the texture's own sampler through
    // this when the texture arrives, so the slot's sampler follows its texture.
    primCache.resolveTextureSampler = (reader) =>
      pipelineCache.getSamplerForReader(reader);
    // Track texture entries on the primCache. The full merged group 1
    // bind group is built per frame at the draw command emission site;
    // this is just the cached texture portion.
    // Entries are filtered by `primCache.materialDefines`: the basic
    // variant emits bindings 2-11 only, the full variant emits 2-25.
    // The matching per-variant `materialBGL` is selected at bind-group
    // construction time via `pipelineCache.getOrCreateMaterialBGL(materialDefines)`.
    primCache.textureEntries = getModelTextureEntries(
      primCache,
      null,
      materialDefines,
      getCustomShaderEntries(cache, pipelineCache),
    );
    primCache.refractionViewBound = null;

    cache.primitives[primKey] = primCache;
    return primCache;
  } catch (error) {
    // Primitive realization is one ownership transaction. Nothing is visible
    // through cache.primitives until every buffer, texture view and bind-group
    // entry has been built. If any later allocation/publication step fails,
    // drain everything already attached to the unpublished cache while
    // preserving the construction error that triggered rollback.
    try {
      destroyPrimitiveCacheResources(primCache, cancelMip);
    } catch {
      // Best-effort rollback: the primary realization failure is authoritative.
    }
    throw error;
  }
}

/**
 * Returns the texture portion of the merged group 1 bind group as an
 * `entries[]` array. Bindings 0-1 (material+light UBOs) and 26-32 (featureId)
 * are spliced in at the renderer's per-frame draw-command emission site.
 * Texture binding numbers start at 2 because slots 0-1 are occupied by the
 * merged material/light UBOs.
 *
 * The texture entries for bindings 12-25 are gated on the variant's
 * `materialDefines` mask: the basic variant (`materialDefines = 0`) emits PBR
 * bindings 2-11 only, while the full variant (`MODEL_HAS_KHR_TEXTURES` set)
 * emits 2-25. The returned array must match the layout of the per-variant
 * `materialBGL` fetched via
 * `pipelineCache.getOrCreateMaterialBGL(materialDefines)`, or
 * `device.createBindGroup` will reject the entry list.
 *
 * @private
 * @param {object} primCache
 * @param {GPUTextureView | null} refractionView - Optional refraction
 *   capture view from the SceneRenderer; bound at slot 25 when the
 *   variant includes it, else falls back to the cached placeholder.
 * @param {number} materialDefines - Variant mask (bitmask of
 *   ShaderDefine bits). When `MODEL_HAS_KHR_TEXTURES` is set, the
 *   KHR slots (12-25) are emitted; when clear they're omitted.
 */
export function getModelTextureEntries(
  primCache: PrimitiveRenderData,
  refractionView: GPUTextureView | null,
  materialDefines: number,
  customShaderEntries: GPUBindGroupEntry[] | null | undefined,
) {
  const v = primCache.textureViews;
  const s = primCache.textureSamplers;
  const entries: GPUBindGroupEntry[] = [
    // 2-11: PBR (always, both basic and full variants)
    { binding: 2, resource: v.baseColor },
    { binding: 3, resource: s.base },
    { binding: 4, resource: v.normal },
    { binding: 5, resource: s.normal },
    { binding: 6, resource: v.metallicRoughness },
    { binding: 7, resource: s.mr },
    { binding: 8, resource: v.emissive },
    { binding: 9, resource: s.emissive },
    { binding: 10, resource: v.occlusion },
    { binding: 11, resource: s.occlusion },
  ];

  // 12-25: KHR — gated on materialDefines. Emitted only when the
  // matching gate define is set. Every KHR slot shares a single gate
  // (`MODEL_HAS_KHR_TEXTURES`); once the WGSL ifdefs are split
  // per-extension this branching mirrors the manifest in the pipeline
  // cache so each KHR group's slots only emit when its specific gate
  // bit is in the variant.
  if ((materialDefines & ShaderDefine.MODEL_HAS_KHR_TEXTURES) !== 0) {
    entries.push(
      { binding: 12, resource: v.clearcoat },
      { binding: 13, resource: v.specularColor },
      { binding: 14, resource: v.anisotropy },
      { binding: 15, resource: v.iridescence },
      { binding: 16, resource: v.sheenColor },
      { binding: 17, resource: v.thickness },
      { binding: 18, resource: v.clearcoatRoughness },
      { binding: 19, resource: v.clearcoatNormal },
      { binding: 20, resource: v.sheenRoughness },
      { binding: 21, resource: v.specularFactor },
      { binding: 22, resource: v.iridescenceThickness },
      { binding: 23, resource: s.def },
      { binding: 24, resource: v.transmission },
      // Binding 25: refractionSceneTexture. When the SceneRenderer's
      // capture pass has published a view, use it. Otherwise fall back
      // to the cached white placeholder (the FS gates this sample on
      // FLAG_HAS_TRANSMISSION).
      {
        binding: 25,
        resource: refractionView ?? v.refractionPlaceholder,
      },
    );
  }

  // 39..: property-texture block. The renderer resolved and padded these to
  // the full MAX_PROPERTY_TEXTURES slot count (real textures plus 1×1
  // placeholders) in `ensurePrimitiveCache`. Emitted only when the variant
  // includes MODEL_HAS_PROPERTY_TEXTURES so non-property-texture models keep
  // the minimal entry list matching their materialBGL.
  if (
    (materialDefines & ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES) !== 0 &&
    defined(primCache.propertyTextureEntries)
  ) {
    for (let i = 0; i < primCache.propertyTextureEntries.length; i++) {
      entries.push(primCache.propertyTextureEntries[i]);
    }
  }

  // 44-45: property-table block (texture + sampler). Emitted only when
  // the variant includes MODEL_HAS_PROPERTY_TABLES so non-property-table models
  // keep the minimal entry list matching their materialBGL.
  if (
    (materialDefines & ShaderDefine.MODEL_HAS_PROPERTY_TABLES) !== 0 &&
    defined(primCache.propertyTableEntries)
  ) {
    for (let i = 0; i < primCache.propertyTableEntries.length; i++) {
      entries.push(primCache.propertyTableEntries[i]);
    }
  }

  // 50+: customShader UBO plus custom texture pairs.
  // Emitted only when the variant includes MODEL_HAS_WGSL_CUSTOM_SHADER so
  // non-customShader models keep the minimal entry list matching their
  // materialBGL. `customShaderEntries` is built per-frame by
  // `getCustomShaderEntries` (references the live UBO + resolved texture views).
  if (
    (materialDefines & ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER) !== 0 &&
    defined(customShaderEntries)
  ) {
    for (let i = 0; i < customShaderEntries.length; i++) {
      entries.push(customShaderEntries[i]);
    }
  }

  return entries;
}
