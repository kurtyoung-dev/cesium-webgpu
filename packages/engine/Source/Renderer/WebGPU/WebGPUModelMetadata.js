/**
 * WebGPU structural-metadata GPU upload and binding.
 *
 * The counterpart of {@link WebGPUModelFeatureId} for `EXT_structural_metadata`.
 * Three metadata sources are carried to the GPU, each with its own binding
 * shape:
 *
 *   - **Property attributes.** `model.structuralMetadata` and the primitive's
 *     property-attributes are read, each property's backing glTF vertex
 *     attribute is resolved through
 *     `MetadataPipelineStage.getPropertyAttributesInfo` (where
 *     `property.attribute` is the glTF attribute name, such as
 *     `_TEMPERATURES`), and a per-vertex vec4 — up to four components of the
 *     first GPU-compatible property attribute, zero-padded for scalars — is
 *     uploaded into vertex slot 9, feeding `ModelPBRComplete.wgsl`'s
 *     `@location(9) metadataValue: vec4<f32>`. `MODEL_HAS_METADATA` presence
 *     detection lets the renderer set the ShaderDefine bit and bind the extra
 *     vertex slot only for primitives that actually carry one.
 *   - **Property textures.** `resolvePropertyTextureLayout` is the shared
 *     layout that both the binding side — this module and the renderer — and
 *     the codegen in `MetadataWGSLPipelineStage` consume. It iterates the same
 *     GPU-compatible property textures `MetadataPipelineStage.getPropertyTexturesInfo`
 *     does, de-duplicates the physical textures (many properties share one
 *     image), assigns each unique physical texture a contiguous
 *     texture-and-sampler slot from `PROPERTY_TEXTURE_BINDING_BASE`, and
 *     returns per-property accessor info: binding index, channel swizzle,
 *     texCoord set, optional KHR_texture_transform, and offset/scale. Both
 *     sides must agree on that ordering, which is why it lives in one
 *     function. `ensurePropertyTextureResources` then uploads each unique
 *     physical texture and creates a sampler, mirroring how the model's PBR
 *     textures are created, and is idempotent per primitive cache.
 *   - **Property tables.** `resolvePropertyTableLayout` and
 *     `ensurePropertyTableResources` re-upload the loader's retained packed
 *     bytes into one rgba8unorm GPUTexture, indexed by
 *     `(featureId, propertyInfoIndex)` through `textureLoad`.
 *
 * @private
 * @module WebGPUModelMetadata
 */
import { defined } from "@cesium/core";
import {
  MAX_PROPERTY_TEXTURES,
  PROPERTY_TABLE_BINDING,
  PROPERTY_TABLE_SAMPLER_BINDING,
  PROPERTY_TEXTURE_BINDING_BASE,
  PROPERTY_TEXTURE_SAMPLER_BINDING,
  primitiveHasPropertyAttribute,
  primitiveHasPropertyTable,
  primitiveHasPropertyTexture,
  resolvePropertyAttributeVec4,
  resolvePropertyTableLayout,
  resolvePropertyTextureLayout,
} from "../../Scene/Model/ModelPropertyAttributeData.js";

/**
 * One UNIQUE physical property texture and the contiguous (texture, sampler)
 * binding slot pair it was assigned.
 *
 * @typedef {object} PropertyTextureBinding
 * @property {object} reader The glTF `textureReader` the slot samples.
 * @property {number} textureBinding
 * @property {number} samplerBinding
 * @private
 */

/**
 * Per-property accessor info: which physical slot to sample and how to read a
 * value out of it.
 *
 * @typedef {object} PropertyTextureAccessor
 * @property {string} propertyId
 * @property {MetadataClassProperty} classProperty
 * @property {number} textureBinding
 * @property {number} samplerBinding
 * @property {string} channels Channel swizzle, e.g. `"rg"`.
 * @property {number} texCoord Which texCoord set the property samples at.
 * @property {Matrix3|undefined} transform Baked KHR_texture_transform matrix.
 * @property {boolean} hasTransform False when the transform is identity.
 * @private
 */

/**
 * The SHARED property-TEXTURE layout the binding side and the codegen both
 * consume. See {@link resolvePropertyTextureLayout}.
 *
 * @typedef {object} PropertyTextureLayout
 * @property {PropertyTextureBinding[]} textures
 * @property {PropertyTextureAccessor[]} properties
 * @property {number} overflowCount Properties dropped by the texture cap.
 * @private
 */

/**
 * The tightly-packed property-table image: rows = properties, columns =
 * features.
 *
 * @typedef {object} PropertyTableTextureData
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} data
 * @private
 */

/**
 * Per-property accessor info for the property TABLE: the texture ROW the
 * property's packed bytes live on.
 *
 * @typedef {object} PropertyTableAccessor
 * @property {string} propertyId
 * @property {MetadataClassProperty} classProperty
 * @property {number} propertyInfoIndex
 * @private
 */

/**
 * The SHARED property-TABLE layout the binding side and the codegen both
 * consume. See {@link resolvePropertyTableLayout}.
 *
 * @typedef {object} PropertyTableLayout
 * @property {PropertyTable} propertyTable
 * @property {PropertyTableTextureData} textureData
 * @property {string} featureIdSource
 * @property {string} featureIdWgslVariable
 * @property {number} featureIdTexCoord
 * @property {number} featureIdChannelCount
 * @property {number} textureBinding
 * @property {number} samplerBinding
 * @property {PropertyTableAccessor[]} properties
 * @private
 */

/**
 * One bind-group entry the metadata block contributes to the material BGL.
 *
 * @typedef {object} MetadataBindGroupEntry
 * @property {number} binding
 * @property {GPUTextureView|GPUSampler} resource
 * @private
 */

/**
 * The bind-group entries a metadata block splices into the material bind
 * group.
 *
 * @typedef {object} MetadataBindGroupEntries
 * @property {MetadataBindGroupEntry[]} entries
 * @private
 */

/**
 * A GPU texture plus explicit ownership reporting, so the caller knows whether
 * it must release the texture.
 *
 * @typedef {object} OwnedGpuTexture
 * @property {GPUTexture|null} texture
 * @property {boolean} owned
 * @property {Function} [release]
 * @private
 */

/**
 * Builds a GPU texture from a glTF texture reader. Passed in by the renderer
 * to avoid a circular import. May report ownership explicitly, or return the
 * bare texture when the caller does not own it.
 *
 * @callback CreateGpuTextureCallback
 * @param {object} reader
 * @returns {OwnedGpuTexture|GPUTexture|null}
 * @private
 */

/**
 * Creates (or returns cached) GPU resources for the property-ATTRIBUTE
 * metadata path on a primitive. Mirrors
 * {@link WebGPUModelFeatureId.ensureFeatureIdResources}: idempotent,
 * stamps a per-primitive cache slot, returns the metadata vertex buffer +
 * a presence flag the renderer folds into the `MODEL_HAS_METADATA`
 * pipeline variant. The per-vertex vec4-packed data is pre-resolved at the
 * `extractPrimitiveGeometry` call site (via
 * {@link resolvePropertyAttributeVec4}) and threaded in as
 * `metadataData` so this function — like the featureId-buffer creation —
 * only owns the GPU upload, keeping the heavy attribute resolution off
 * the per-frame path.
 *
 * @param {GPUDevice} device
 * @param {object} primCache - per-primitive cache slot from WebGPUModelRenderer
 * @param {Float32Array} metadataData - per-vertex vec4-packed metadata values
 * @returns {{ metadataBuffer: GPUBuffer, hasMetadata: boolean }|undefined}
 * @private
 */
function ensureMetadataResources(device, primCache, metadataData) {
  // Idempotent cache hit — return the previously-built buffer.
  if (defined(primCache._metadataBuffer)) {
    return {
      metadataBuffer: primCache._metadataBuffer,
      hasMetadata: true,
    };
  }
  if (!defined(metadataData) || metadataData.length === 0) {
    return undefined;
  }

  // WebGPU requires `writeBuffer` source byteLength to be a multiple of
  // 4. A Float32Array is always 4-aligned, so no padding is needed; the
  // buffer size matches the typed array's byteLength.
  const metadataBuffer = device.createBuffer({
    label: `Model metadata attribute (slot 9, vec4)`,
    size: Math.max(metadataData.byteLength, 4),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  try {
    device.queue.writeBuffer(metadataBuffer, 0, metadataData);
  } catch (error) {
    try {
      metadataBuffer.destroy();
    } catch {
      // Preserve the upload failure; the buffer was never published.
    }
    throw error;
  }

  primCache._metadataBuffer = metadataBuffer;

  return {
    metadataBuffer: metadataBuffer,
    hasMetadata: true,
  };
}

/**
 * Create, or return cached, GPU resources for a primitive's property-texture
 * block: one GPU texture view and one sampler per unique physical property
 * texture in `layout.textures`. Idempotent, stamping
 * `primCache._propertyTextureResources`.
 *
 * The GPU texture is sourced from the glTF `textureReader.texture` exactly as
 * the model's PBR textures are; that builder arrives as `createGpuTexture`
 * rather than being imported, to avoid a circular import. Property-texture data
 * is `rgba8unorm` and never `-srgb`: metadata channel values are raw bytes, not
 * gamma-encoded, so the sampler must not auto-decode sRGB.
 *
 * @param {GPUDevice} device
 * @param {object} primCache per-primitive cache slot
 * @param {PropertyTextureLayout} layout the layout from {@link resolvePropertyTextureLayout}
 * @param {CreateGpuTextureCallback} createGpuTexture builds a GPU texture from
 *   a glTF texture reader and explicitly reports ownership
 * @param {GPUTexture} fallbackTexture 1×1 placeholder used while a reader's
 *   image hasn't resolved yet
 * @param {GPUSampler} sampler a non-filtering / linear sampler shared by all
 *   property textures (created once on the pipeline cache)
 * @returns {MetadataBindGroupEntries|undefined}
 * @private
 */
function ensurePropertyTextureResources(
  device,
  primCache,
  layout,
  createGpuTexture,
  fallbackTexture,
  sampler,
) {
  if (!defined(layout) || layout.textures.length === 0) {
    return undefined;
  }
  // Idempotent — return the cached bind-group entries.
  if (defined(primCache._propertyTextureResources)) {
    return primCache._propertyTextureResources;
  }

  const created = [];
  const entries = [];
  try {
    for (let i = 0; i < layout.textures.length; i++) {
      const t = layout.textures[i];
      const result = createGpuTexture(t.reader);
      const hasOwnershipRecord =
        defined(result) &&
        result !== null &&
        typeof result === "object" &&
        Object.prototype.hasOwnProperty.call(result, "texture");
      const gpuTexture = hasOwnershipRecord ? result.texture : result;
      if (hasOwnershipRecord && result.owned && defined(gpuTexture)) {
        created.push({
          texture: gpuTexture,
          release:
            result.release ??
            function () {
              gpuTexture.destroy();
            },
        });
      }
      const view = defined(gpuTexture)
        ? gpuTexture.createView()
        : fallbackTexture.createView();
      entries.push({ binding: t.textureBinding, resource: view });
    }
    // Single SHARED sampler binding for every property texture.
    entries.push({
      binding: PROPERTY_TEXTURE_SAMPLER_BINDING,
      resource: sampler,
    });

    const resources = { entries, created };
    primCache._propertyTextureResources = resources;
    return resources;
  } catch (error) {
    for (let i = created.length - 1; i >= 0; --i) {
      try {
        created[i].release();
      } catch {
        // Preserve the construction failure; candidates are unpublished.
      }
    }
    throw error;
  }
}

/**
 * Create, or return cached, GPU resources for a primitive's property-table
 * block: one `rgba8unorm` GPUTexture holding the tightly-packed table, with
 * rows for properties and columns for features, plus one non-filtering sampler
 * placeholder. Idempotent, stamping `primCache._propertyTableResources`.
 *
 * The packed bytes come from the retained `texture._propertyTableTextureData`
 * that `parseStructuralMetadata.createTextureForPropertyTable` stashes; the
 * source buffer views are freed after load, so that retained copy is the only
 * readable source here.
 *
 * The table is `rgba8unorm` and never `-srgb`, because the packed property
 * bytes are raw little-endian data rather than gamma-encoded colour, so
 * `textureLoad` returns the normalized channels the codegen reassembles into
 * the raw value.
 *
 * @param {GPUDevice} device
 * @param {object} primCache per-primitive cache slot
 * @param {PropertyTableLayout} layout the layout from {@link resolvePropertyTableLayout}
 * @param {GPUSampler} sampler a non-filtering sampler (shared, unused by
 *   textureLoad but bound to satisfy the BGL)
 * @returns {MetadataBindGroupEntries|undefined}
 * @private
 */
function ensurePropertyTableResources(device, primCache, layout, sampler) {
  if (!defined(layout) || !defined(layout.textureData)) {
    return undefined;
  }
  if (defined(primCache._propertyTableResources)) {
    return primCache._propertyTableResources;
  }

  const { width, height, data } = layout.textureData;
  if (!(width > 0) || !(height > 0) || !defined(data)) {
    return undefined;
  }

  const gpuTexture = device.createTexture({
    label: `Property table texture ${width}x${height}`,
    size: [width, height, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  try {
    device.queue.writeTexture(
      { texture: gpuTexture },
      data,
      { bytesPerRow: width * 4, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    );

    const entries = [
      { binding: layout.textureBinding, resource: gpuTexture.createView() },
      { binding: layout.samplerBinding, resource: sampler },
    ];

    const resources = { entries, gpuTexture };
    primCache._propertyTableResources = resources;
    return resources;
  } catch (error) {
    try {
      gpuTexture.destroy();
    } catch {
      // Preserve the upload/view failure; the texture was never published.
    }
    throw error;
  }
}

/**
 * Destroys metadata GPU resources on a primitive cache.
 * @param {object} primCache
 * @private
 */
function destroyMetadataResources(primCache) {
  let firstDestroyError;
  let hasDestroyError = false;
  const destroyBestEffort = (resource) => {
    if (!defined(resource)) {
      return;
    }
    try {
      resource.destroy();
    } catch (error) {
      if (!hasDestroyError) {
        firstDestroyError = error;
        hasDestroyError = true;
      }
    }
  };

  const metadataBuffer = primCache._metadataBuffer;
  const propertyTextures = primCache._propertyTextureResources?.created;
  const propertyTableTexture = primCache._propertyTableResources?.gpuTexture;
  primCache._metadataBuffer = undefined;
  // Drop the cached generated WGSL chunk and class hash; these are plain
  // references with no GPU resource to destroy.
  primCache._metadataWGSL = undefined;
  primCache._metadataClassHash = 0;
  // Reset the widened-transport flag so a rebuild re-derives it from the fresh
  // codegen result.
  primCache._metadataMatTransport = false;
  // Views and the shared sampler have no explicit destroy operation.
  // Stub-backed textures remain externally owned, while fallback textures
  // created for this primitive carry an explicit release record and are
  // drained below. Drop the cached entries first so a throwing native release
  // cannot leave dangling resources reachable through the primitive cache.
  primCache._propertyTextureResources = undefined;
  // The property-table GPUTexture is allocated here, re-uploaded from the
  // loader's retained bytes, so it must be destroyed.
  primCache._propertyTableResources = undefined;

  destroyBestEffort(metadataBuffer);
  if (defined(propertyTextures)) {
    for (let i = 0; i < propertyTextures.length; ++i) {
      try {
        propertyTextures[i].release();
      } catch (error) {
        if (!hasDestroyError) {
          firstDestroyError = error;
          hasDestroyError = true;
        }
      }
    }
  }
  destroyBestEffort(propertyTableTexture);

  if (hasDestroyError) {
    throw firstDestroyError;
  }
}

export {
  ensureMetadataResources,
  destroyMetadataResources,
  primitiveHasPropertyAttribute,
  resolvePropertyAttributeVec4 as resolveMetadataAttributeData,
  // Property textures.
  resolvePropertyTextureLayout,
  primitiveHasPropertyTexture,
  ensurePropertyTextureResources,
  PROPERTY_TEXTURE_BINDING_BASE,
  PROPERTY_TEXTURE_SAMPLER_BINDING,
  MAX_PROPERTY_TEXTURES,
  // Property tables.
  resolvePropertyTableLayout,
  primitiveHasPropertyTable,
  ensurePropertyTableResources,
  PROPERTY_TABLE_BINDING,
  PROPERTY_TABLE_SAMPLER_BINDING,
};
export default {
  ensureMetadataResources,
  destroyMetadataResources,
  primitiveHasPropertyAttribute,
  resolveMetadataAttributeData: resolvePropertyAttributeVec4,
  resolvePropertyTextureLayout,
  primitiveHasPropertyTexture,
  ensurePropertyTextureResources,
  PROPERTY_TEXTURE_BINDING_BASE,
  PROPERTY_TEXTURE_SAMPLER_BINDING,
  MAX_PROPERTY_TEXTURES,
  resolvePropertyTableLayout,
  primitiveHasPropertyTable,
  ensurePropertyTableResources,
  PROPERTY_TABLE_BINDING,
  PROPERTY_TABLE_SAMPLER_BINDING,
};
