/**
 * Backend-agnostic resolution of structural metadata property attributes and
 * property-table layouts for glTF/3D Tiles primitives.
 *
 * Extracted from `WebGPUModelMetadata` so Scene-layer WGSL codegen stages
 * (`MetadataWGSLPipelineStage`) consume pure Scene/Core data helpers with zero
 * direct imports from `Renderer/WebGPU/`.
 *
 * @private
 * @module ModelPropertyAttributeData
 */
import { AttributeType, defined, Matrix3 } from "@cesium/core";
import ModelComponents from "../ModelComponents.js";
import ModelUtility from "./ModelUtility.js";
import { ensureFloat32 } from "./ModelPrimitiveGeometry.js";

/**
 * The first group-1 binding of the property-texture block.
 *
 * @private
 */
const PROPERTY_TEXTURE_BINDING_BASE = 39;

/**
 * Cap on the number of unique physical property textures a primitive's
 * material bind-group layout will bind.
 *
 * @private
 */
const MAX_PROPERTY_TEXTURES = 4;

/**
 * Binding of the single shared property-texture sampler, which sits just past
 * the {@link MAX_PROPERTY_TEXTURES} texture bindings.
 *
 * @private
 */
const PROPERTY_TEXTURE_SAMPLER_BINDING =
  PROPERTY_TEXTURE_BINDING_BASE + MAX_PROPERTY_TEXTURES;

/**
 * Group-1 binding of the single property-table texture (sits directly past
 * property-texture slots 39..42 and their shared sampler at 43).
 *
 * @private
 */
const PROPERTY_TABLE_BINDING = PROPERTY_TEXTURE_SAMPLER_BINDING + 1;

/**
 * Group-1 binding of the property-table's sampler placeholder.
 *
 * @private
 */
const PROPERTY_TABLE_SAMPLER_BINDING = PROPERTY_TABLE_BINDING + 1;

// Property-table textures are always 4 channels (RGBA8), matching
// `parseStructuralMetadata.NUM_CHANNELS`.
const PROPERTY_TABLE_NUM_CHANNELS = 4;

/**
 * Resolve the first GPU-compatible property ATTRIBUTE on a primitive and
 * return its per-vertex data packed as vec4 (Float32Array of length
 * `vertexCount * 4`, vertex slot 9's `float32x4` layout, or 4 vec4s for MAT3/MAT4).
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @returns {{ data: Float32Array, propertyId: string, attributeName: string, componentCount: number, vec4Count: number }|undefined}
 * @private
 */
function resolvePropertyAttributeVec4(model, primitive) {
  const structuralMetadata = model.structuralMetadata;
  if (!defined(structuralMetadata)) {
    return undefined;
  }
  const propertyAttributes = structuralMetadata.propertyAttributes;
  if (!defined(propertyAttributes) || propertyAttributes.length === 0) {
    return undefined;
  }
  if (!defined(primitive) || !defined(primitive.attributes)) {
    return undefined;
  }

  for (let i = 0; i < propertyAttributes.length; i++) {
    const propertyAttribute = propertyAttributes[i];
    const properties = propertyAttribute.properties;
    if (!defined(properties)) {
      continue;
    }
    const entries = Object.entries(properties);
    for (let p = 0; p < entries.length; p++) {
      const [propertyId, property] = entries[p];
      const attributeName = property.attribute;
      if (!defined(attributeName)) {
        continue;
      }
      const modelAttribute = ModelUtility.getAttributeByName(
        primitive,
        attributeName,
      );
      if (!defined(modelAttribute)) {
        continue;
      }
      const raw = modelAttribute.typedArray || modelAttribute.buffer;
      if (!defined(raw)) {
        continue;
      }

      const componentCount = AttributeType.getNumberOfComponents(
        modelAttribute.type,
      );
      const decoded = ensureFloat32(raw, modelAttribute, componentCount);
      const vertexCount = Math.floor(decoded.length / componentCount);
      if (vertexCount <= 0) {
        continue;
      }
      const isMatTransport =
        modelAttribute.type === AttributeType.MAT3 ||
        modelAttribute.type === AttributeType.MAT4;
      const vec4Count = isMatTransport ? 4 : 1;
      const packWidth = vec4Count * 4;
      const transported = Math.min(componentCount, packWidth);
      const packed = new Float32Array(vertexCount * packWidth);
      for (let v = 0; v < vertexCount; v++) {
        for (let c = 0; c < transported; c++) {
          packed[v * packWidth + c] = decoded[v * componentCount + c];
        }
      }
      return {
        data: packed,
        propertyId: propertyId,
        attributeName: attributeName,
        componentCount: transported,
        vec4Count: vec4Count,
      };
    }
  }
  return undefined;
}

/**
 * Returns true when the primitive maps to >= 1 property ATTRIBUTE whose
 * backing glTF attribute is present with readable per-vertex data.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @returns {boolean}
 * @private
 */
function primitiveHasPropertyAttribute(model, primitive) {
  return defined(resolvePropertyAttributeVec4(model, primitive));
}

function isSelectedPrimitiveFeatureIdSet(model, primitive, featureIds) {
  const selected = ModelUtility.getFeatureIdsByLabel(
    primitive.featureIds,
    model.featureIdLabel,
  );
  return defined(selected) && selected === featureIds;
}

function modelHasFeatureTable(model) {
  const featureTableId = model.featureTableId;
  const featureTables = model.featureTables;
  return (
    defined(featureTableId) &&
    defined(featureTables) &&
    featureTables.length > featureTableId &&
    featureTables[featureTableId].featuresLength > 0
  );
}

function findInstancePropertyTable(model, runtimeNode, propertyTables) {
  if (!defined(runtimeNode)) {
    return undefined;
  }
  const node = runtimeNode.node || runtimeNode._node;
  if (!defined(node) || !defined(node.instances)) {
    return undefined;
  }
  const instanceFeatureIds = node.instances.featureIds;
  if (!defined(instanceFeatureIds) || instanceFeatureIds.length === 0) {
    return undefined;
  }
  const selected = ModelUtility.getFeatureIdsByLabel(
    instanceFeatureIds,
    model.instanceFeatureIdLabel,
  );
  if (!defined(selected)) {
    return undefined;
  }
  const propertyTableId = selected.propertyTableId;
  if (!defined(propertyTableId)) {
    return undefined;
  }
  if (
    !(selected instanceof ModelComponents.FeatureIdAttribute) &&
    !(selected instanceof ModelComponents.FeatureIdImplicitRange)
  ) {
    return undefined;
  }

  for (let t = 0; t < propertyTables.length; t++) {
    const propertyTable = propertyTables[t];
    if (
      defined(propertyTable.class) &&
      String(propertyTable.id) === String(propertyTableId)
    ) {
      return {
        propertyTable,
        featureIdSource: "instance",
        featureIdWgslVariable: "featureId0",
        featureIdTexCoord: 0,
        featureIdChannelCount: 1,
      };
    }
  }
  return undefined;
}

function findPropertyTableForPrimitive(model, primitive, runtimeNode) {
  const structuralMetadata = model.structuralMetadata;
  if (!defined(structuralMetadata)) {
    return undefined;
  }
  const propertyTables = structuralMetadata.propertyTables;
  if (!defined(propertyTables) || propertyTables.length === 0) {
    return undefined;
  }

  const instanceMatch = findInstancePropertyTable(
    model,
    runtimeNode,
    propertyTables,
  );
  if (defined(instanceMatch)) {
    return instanceMatch;
  }

  if (!defined(primitive) || !defined(primitive.featureIds)) {
    return undefined;
  }

  const primitiveFeatureIds = primitive.featureIds;
  for (let i = 0; i < primitiveFeatureIds.length; i++) {
    const featureIds = primitiveFeatureIds[i];
    if (!defined(featureIds)) {
      continue;
    }
    const propertyTableId = featureIds.propertyTableId;
    if (!defined(propertyTableId)) {
      continue;
    }

    let featureIdSource;
    let featureIdTexCoord = 0;
    let featureIdChannelCount = 1;
    if (featureIds instanceof ModelComponents.FeatureIdAttribute) {
      featureIdSource = "attribute";
    } else if (featureIds instanceof ModelComponents.FeatureIdTexture) {
      const textureReader = featureIds.textureReader;
      if (!defined(textureReader) || !defined(textureReader.texture)) {
        continue;
      }
      if (
        !isSelectedPrimitiveFeatureIdSet(model, primitive, featureIds) ||
        !modelHasFeatureTable(model)
      ) {
        continue;
      }
      featureIdSource = "texture";
      featureIdTexCoord = defined(textureReader.texCoord)
        ? textureReader.texCoord
        : 0;
      featureIdChannelCount =
        defined(textureReader.channels) && textureReader.channels.length > 0
          ? textureReader.channels.length
          : 1;
    } else if (featureIds instanceof ModelComponents.FeatureIdImplicitRange) {
      if (!isSelectedPrimitiveFeatureIdSet(model, primitive, featureIds)) {
        continue;
      }
      featureIdSource = "implicit";
    } else {
      continue;
    }

    for (let t = 0; t < propertyTables.length; t++) {
      const propertyTable = propertyTables[t];
      if (
        defined(propertyTable.class) &&
        String(propertyTable.id) === String(propertyTableId)
      ) {
        return {
          propertyTable,
          featureIdSource,
          featureIdWgslVariable: "featureId0",
          featureIdTexCoord,
          featureIdChannelCount,
        };
      }
    }
  }
  return undefined;
}

/**
 * Resolve the shared property-table layout for a primitive.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {ModelRuntimeNode} [runtimeNode]
 * @returns {object|undefined}
 * @private
 */
function resolvePropertyTableLayout(model, primitive, runtimeNode) {
  const match = findPropertyTableForPrimitive(model, primitive, runtimeNode);
  if (!defined(match)) {
    return undefined;
  }
  const {
    propertyTable,
    featureIdSource,
    featureIdWgslVariable,
    featureIdTexCoord,
    featureIdChannelCount,
  } = match;

  const texture = propertyTable.texture;
  if (!defined(texture) || !defined(texture._propertyTableTextureData)) {
    return undefined;
  }
  const textureData = texture._propertyTableTextureData;

  const classDefinition = propertyTable.class;
  const classProperties = classDefinition?.properties;
  if (!defined(classProperties)) {
    return undefined;
  }

  const tableProperties = propertyTable.properties;

  const properties = [];
  let propertyInfoIndex = 0;
  const entries = Object.entries(classProperties);
  for (let i = 0; i < entries.length; i++) {
    const [propertyId, classProperty] = entries[i];
    if (!classProperty.isGpuCompatible(PROPERTY_TABLE_NUM_CHANNELS)) {
      continue;
    }
    const tableProperty = defined(tableProperties)
      ? tableProperties[propertyId]
      : undefined;
    properties.push({
      propertyId,
      classProperty,
      transformProperty: defined(tableProperty) ? tableProperty : classProperty,
      propertyInfoIndex,
    });
    propertyInfoIndex++;
  }

  if (properties.length === 0) {
    return undefined;
  }

  return {
    propertyTable,
    textureData,
    featureIdSource,
    featureIdWgslVariable,
    featureIdTexCoord,
    featureIdChannelCount,
    textureBinding: PROPERTY_TABLE_BINDING,
    samplerBinding: PROPERTY_TABLE_SAMPLER_BINDING,
    properties,
  };
}

/**
 * Returns true when the primitive maps to a GPU-compatible property TABLE.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {ModelRuntimeNode} [runtimeNode]
 * @returns {boolean}
 * @private
 */
function primitiveHasPropertyTable(model, primitive, runtimeNode) {
  return defined(resolvePropertyTableLayout(model, primitive, runtimeNode));
}

/**
 * Resolve the shared property-texture layout for a primitive.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {number} [maxTextures=MAX_PROPERTY_TEXTURES]
 * @returns {object|undefined}
 * @private
 */
function resolvePropertyTextureLayout(model, primitive, maxTextures) {
  const cap = defined(maxTextures) ? maxTextures : MAX_PROPERTY_TEXTURES;
  const structuralMetadata = model.structuralMetadata;
  if (!defined(structuralMetadata)) {
    return undefined;
  }
  const propertyTextures = structuralMetadata.propertyTextures;
  if (!defined(propertyTextures) || propertyTextures.length === 0) {
    return undefined;
  }
  if (!defined(primitive)) {
    return undefined;
  }

  const physicalTextures = [];
  const textureSlotByObject = new Map();
  const properties = [];
  const seenPropertyIds = new Set();
  let overflowCount = 0;

  for (let i = 0; i < propertyTextures.length; i++) {
    const propertyTexture = propertyTextures[i];
    const props = propertyTexture.properties;
    if (!defined(props)) {
      continue;
    }
    const entries = Object.entries(props);
    for (let p = 0; p < entries.length; p++) {
      const [propertyId, property] = entries[p];
      const classProperty = property.classProperty;
      const textureReader = property.textureReader;
      if (!defined(classProperty) || !defined(textureReader)) {
        continue;
      }
      const channels = textureReader.channels;
      if (!defined(channels) || channels.length === 0) {
        continue;
      }
      if (!classProperty.isGpuCompatible(channels.length)) {
        continue;
      }
      if (seenPropertyIds.has(propertyId)) {
        continue;
      }

      const physical = textureReader.texture;
      if (!defined(physical)) {
        continue;
      }

      let slot = textureSlotByObject.get(physical);
      if (!defined(slot)) {
        if (physicalTextures.length >= cap) {
          overflowCount++;
          continue;
        }
        slot = physicalTextures.length;
        const textureBinding = PROPERTY_TEXTURE_BINDING_BASE + slot;
        physicalTextures.push({
          reader: textureReader,
          textureBinding,
          samplerBinding: PROPERTY_TEXTURE_SAMPLER_BINDING,
        });
        textureSlotByObject.set(physical, slot);
      }

      const entry = physicalTextures[slot];
      const transform = textureReader.transform;
      const hasTransform =
        defined(transform) && !Matrix3.equals(transform, Matrix3.IDENTITY);
      seenPropertyIds.add(propertyId);
      properties.push({
        propertyId,
        classProperty,
        textureBinding: entry.textureBinding,
        samplerBinding: entry.samplerBinding,
        channels: channels,
        texCoord: defined(textureReader.texCoord) ? textureReader.texCoord : 0,
        transform: hasTransform ? transform : undefined,
        hasTransform,
      });
    }
  }

  if (physicalTextures.length === 0) {
    return undefined;
  }
  return { textures: physicalTextures, properties, overflowCount };
}

/**
 * Returns true when the primitive maps to >= 1 GPU-compatible property TEXTURE.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @returns {boolean}
 * @private
 */
function primitiveHasPropertyTexture(model, primitive) {
  return defined(resolvePropertyTextureLayout(model, primitive));
}

export {
  PROPERTY_TEXTURE_BINDING_BASE,
  MAX_PROPERTY_TEXTURES,
  PROPERTY_TEXTURE_SAMPLER_BINDING,
  PROPERTY_TABLE_BINDING,
  PROPERTY_TABLE_SAMPLER_BINDING,
  resolvePropertyAttributeVec4,
  resolvePropertyAttributeVec4 as resolveMetadataAttributeData,
  primitiveHasPropertyAttribute,
  resolvePropertyTextureLayout,
  primitiveHasPropertyTexture,
  resolvePropertyTableLayout,
  primitiveHasPropertyTable,
};

export default {
  PROPERTY_TEXTURE_BINDING_BASE,
  MAX_PROPERTY_TEXTURES,
  PROPERTY_TEXTURE_SAMPLER_BINDING,
  PROPERTY_TABLE_BINDING,
  PROPERTY_TABLE_SAMPLER_BINDING,
  resolvePropertyAttributeVec4,
  resolveMetadataAttributeData: resolvePropertyAttributeVec4,
  primitiveHasPropertyAttribute,
  resolvePropertyTextureLayout,
  primitiveHasPropertyTexture,
  resolvePropertyTableLayout,
  primitiveHasPropertyTable,
};
