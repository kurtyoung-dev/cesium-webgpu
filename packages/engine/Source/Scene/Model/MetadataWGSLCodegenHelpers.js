/**
 * Field resolution, WGSL struct/type emission, and value-transform helpers for
 * {@link MetadataWGSLPipelineStage}.
 *
 * @private
 * @module MetadataWGSLCodegenHelpers
 */
import { defined } from "@cesium/core";
import ModelUtility from "./ModelUtility.js";
import MetadataType from "../MetadataType.js";
import {
  resolvePropertyTextureLayout,
  resolvePropertyTableLayout,
} from "./ModelPropertyAttributeData.js";
import {
  getWgslType,
  isWgslCompatible,
  applyValueTransform,
} from "./MetadataWGSLHelpers.js";

/**
 * One row of the generated `struct Metadata`: the source property plus the
 * disambiguated WGSL field name and type the codegen declares for it.
 *
 * @typedef {object} MetadataStructField
 * @property {string} propertyId
 * @property {string} fieldName
 * @property {MetadataClassProperty} classProperty
 * @property {string} wgslType
 * @private
 */

/**
 * Resolve the ordered list of GPU-compatible property-attribute infos for a
 * primitive, mirroring `MetadataPipelineStage.getPropertyAttributesInfo`:
 * `property.attribute` resolves via `ModelUtility.getAttributeByName` alongside
 * class-property type info. Only properties whose backing glTF attribute is
 * present on the primitive and whose class type maps to a WGSL type are
 * included, so the generated struct only declares fields the shader can populate.
 *
 * The first element of the returned array is the property the vec4 vertex
 * transport carries (up to four components), so the codegen and the GPU upload
 * agree on which property the `@location(9)` slot feeds.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @returns {MetadataStructField[]}
 * @private
 */
function getPropertyAttributeFields(model, primitive) {
  const fields = [];
  const structuralMetadata = model.structuralMetadata;
  if (!defined(structuralMetadata)) {
    return fields;
  }
  const propertyAttributes = structuralMetadata.propertyAttributes;
  if (!defined(propertyAttributes) || propertyAttributes.length === 0) {
    return fields;
  }
  if (!defined(primitive) || !defined(primitive.attributes)) {
    return fields;
  }

  const seenFieldNames = new Set();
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
      const classProperty = property.classProperty;
      if (!defined(classProperty) || !isWgslCompatible(classProperty)) {
        continue;
      }
      const wgslType = getWgslType(classProperty);
      let fieldName = ModelUtility.sanitizeGlslIdentifier(propertyId);
      if (seenFieldNames.has(fieldName)) {
        fieldName = `${fieldName}_${i}_${p}`;
      }
      seenFieldNames.add(fieldName);
      fields.push({
        propertyId,
        fieldName,
        classProperty,
        wgslType,
      });
    }
  }
  return fields;
}

/**
 * Index a possibly-array offset or scale by scalar component. Class-property
 * offset and scale are stored as flat `number[]` or a plain number for scalars.
 *
 * @param {number|number[]|undefined} value
 * @param {number} componentIndex
 * @returns {number}
 * @private
 */
function componentAt(value, componentIndex) {
  if (Array.isArray(value)) {
    if (value.length === 1) {
      return value[0];
    }
    return componentIndex < value.length ? value[componentIndex] : 0;
  }
  return defined(value) ? value : 0;
}

/**
 * Build a WGSL expression that constructs a value of `wgslType` from the
 * vec4 transport (`vecExpr`, the `@location(9)` per-vertex value), applying
 * the property's offset/scale value transform component-wise.
 *
 * @param {string} wgslType
 * @param {string} vecExpr a WGSL `vec4<f32>` expression (the transport).
 * @param {MetadataClassProperty} classProperty
 * @param {boolean} [matTransport=false] true when the widened four-vec4
 *   transport carries the full matrix.
 * @returns {string}
 * @private
 */
function constructFromTransport(
  wgslType,
  vecExpr,
  classProperty,
  matTransport,
) {
  if (wgslType === "f32") {
    return applyValueTransform(`${vecExpr}.x`, "f32", classProperty);
  }
  const vecMatch = /^vec([234])<f32>$/.exec(wgslType);
  if (vecMatch) {
    const n = parseInt(vecMatch[1], 10);
    const raw = n === 4 ? vecExpr : `${vecExpr}.${"xyzw".slice(0, n)}`;
    return applyValueTransform(raw, wgslType, classProperty);
  }
  if (wgslType === "i32" || wgslType === "u32") {
    return `${wgslType}(${vecExpr}.x)`;
  }
  const intVecMatch = /^vec([234])<[iu]32>$/.exec(wgslType);
  if (intVecMatch) {
    const n = parseInt(intVecMatch[1], 10);
    const raw = n === 4 ? vecExpr : `${vecExpr}.${"xyzw".slice(0, n)}`;
    return `${wgslType}(${raw})`;
  }
  const matMatch = /^mat([234])x\1<f32>$/.exec(wgslType);
  if (matMatch) {
    const n = parseInt(matMatch[1], 10);
    const total = n * n;
    const hasTransform = classProperty.hasValueTransform === true;
    const carried = matTransport === true ? Math.min(total, 16) : 4;
    const comps = [];
    for (let k = 0; k < total; k++) {
      if (k < carried) {
        const slot = k >> 2;
        const vecName = slot === 0 ? vecExpr : `${vecExpr}${slot}`;
        const raw = `${vecName}.${"xyzw".charAt(k & 3)}`;
        if (hasTransform) {
          const offset = componentAt(classProperty.offset, k);
          const scale = componentAt(classProperty.scale, k);
          comps.push(`(${floatLit(scale)} * ${raw} + ${floatLit(offset)})`);
        } else {
          comps.push(raw);
        }
      } else {
        comps.push("0.0");
      }
    }
    return `${wgslType}(${comps.join(", ")})`;
  }
  return `${wgslType}()`;
}

/**
 * Build a WGSL expression reading the first scalar component out of a value
 * of `wgslType`.
 *
 * @param {string} fieldExpr e.g. `metadata.temperatures`
 * @param {string} wgslType
 * @returns {string} a WGSL `f32` expression
 * @private
 */
function firstComponentExpr(fieldExpr, wgslType) {
  if (wgslType === "f32") {
    return fieldExpr;
  }
  if (/^vec[234]<f32>$/.test(wgslType)) {
    return `${fieldExpr}.x`;
  }
  if (/^mat[234]x[234]<f32>$/.test(wgslType)) {
    return `${fieldExpr}[0][0]`;
  }
  return `f32(${fieldExpr})`;
}

/**
 * Build the per-property-texture accessor info the codegen needs.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {Set<string>} usedFieldNames
 * @param {...object} rest optional pre-resolved layout
 * @returns {{ layout: object, fields: object[] }|undefined}
 * @private
 */
function getPropertyTextureFields(model, primitive, usedFieldNames, ...rest) {
  const layout =
    rest.length >= 1 ? rest[0] : resolvePropertyTextureLayout(model, primitive);
  if (!defined(layout)) {
    return undefined;
  }
  const fields = [];
  for (let i = 0; i < layout.properties.length; i++) {
    const prop = layout.properties[i];
    const wgslType = getWgslType(prop.classProperty);
    if (!defined(wgslType)) {
      continue;
    }
    let fieldName = ModelUtility.sanitizeGlslIdentifier(prop.propertyId);
    if (usedFieldNames.has(fieldName)) {
      fieldName = `${fieldName}_pt_${i}`;
    }
    usedFieldNames.add(fieldName);
    fields.push({
      propertyId: prop.propertyId,
      fieldName,
      classProperty: prop.classProperty,
      wgslType,
      textureBinding: prop.textureBinding,
      samplerBinding: prop.samplerBinding,
      channels: prop.channels,
      texCoord: prop.texCoord,
      transform: prop.transform,
      hasTransform: prop.hasTransform,
    });
  }
  if (fields.length === 0) {
    return undefined;
  }
  return { layout, fields };
}

/**
 * Build the per-property-table accessor info the codegen needs.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {Set<string>} usedFieldNames
 * @param {ModelRuntimeNode} [runtimeNode]
 * @param {...object} rest optional pre-resolved layout
 * @returns {{ layout: object, fields: object[] }|undefined}
 * @private
 */
function getPropertyTableFields(
  model,
  primitive,
  usedFieldNames,
  runtimeNode,
  ...rest
) {
  const layout =
    rest.length >= 1
      ? rest[0]
      : resolvePropertyTableLayout(model, primitive, runtimeNode);
  if (!defined(layout)) {
    return undefined;
  }
  const fields = [];
  for (let i = 0; i < layout.properties.length; i++) {
    const prop = layout.properties[i];
    const wgslType = getWgslType(prop.classProperty);
    if (!defined(wgslType)) {
      continue;
    }
    let fieldName = ModelUtility.sanitizeGlslIdentifier(prop.propertyId);
    if (usedFieldNames.has(fieldName)) {
      fieldName = `${fieldName}_tbl_${i}`;
    }
    usedFieldNames.add(fieldName);
    fields.push({
      propertyId: prop.propertyId,
      fieldName,
      classProperty: prop.classProperty,
      transformProperty: prop.transformProperty ?? prop.classProperty,
      wgslType,
      propertyInfoIndex: prop.propertyInfoIndex,
    });
  }
  if (fields.length === 0) {
    return undefined;
  }
  return { layout, fields };
}

/**
 * Resolve the combined ordered field list a primitive's generated
 * `struct Metadata` declares — property attributes, then textures, then the
 * table.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {ModelRuntimeNode} [runtimeNode]
 * @returns {MetadataStructField[]}
 * @private
 */
function getAllMetadataFields(model, primitive, runtimeNode) {
  const attributeFields = getPropertyAttributeFields(model, primitive);
  const usedFieldNames = new Set(attributeFields.map((f) => f.fieldName));
  const textureResult = getPropertyTextureFields(
    model,
    primitive,
    usedFieldNames,
  );
  const tableResult = getPropertyTableFields(
    model,
    primitive,
    usedFieldNames,
    runtimeNode,
  );
  return attributeFields
    .concat(textureResult?.fields ?? [])
    .concat(tableResult?.fields ?? []);
}

/**
 * WGSL expression reading the `componentIndex`-th scalar component of a value of
 * `wgslType` as an `f32`.
 *
 * @param {string} fieldExpr e.g. `metadata.color`
 * @param {string} wgslType
 * @param {number} componentIndex 0-based
 * @returns {string} a WGSL `f32` expression
 * @private
 */
function componentAccessExpr(fieldExpr, wgslType, componentIndex) {
  const vecMatch = /^vec([234])<([fiu]32)>$/.exec(wgslType);
  if (vecMatch) {
    const comp = ["x", "y", "z", "w"][componentIndex];
    return `f32(${fieldExpr}.${comp})`;
  }
  const matMatch = /^mat([234])x\1<f32>$/.exec(wgslType);
  if (matMatch) {
    const dim = parseInt(matMatch[1], 10);
    const col = Math.floor(componentIndex / dim);
    const row = componentIndex % dim;
    return `f32(${fieldExpr}[${col}][${row}])`;
  }
  return `f32(${fieldExpr})`;
}

const METADATA_CLASS_FIELD_NAMES = [
  "noData",
  "defaultValue",
  "minValue",
  "maxValue",
];
const METADATA_STATISTICS_FIELD_DEFS = [
  { name: "minValue", floatStat: false },
  { name: "maxValue", floatStat: false },
  { name: "mean", floatStat: true },
  { name: "median", floatStat: false },
  { name: "standardDeviation", floatStat: true },
  { name: "variance", floatStat: true },
  { name: "sum", floatStat: false },
];

function wgslToFloatComponents(wgslType) {
  if (wgslType === "i32" || wgslType === "u32") {
    return "f32";
  }
  const m = /^vec([234])<[iu]32>$/.exec(wgslType);
  if (m) {
    return `vec${m[1]}<f32>`;
  }
  return wgslType;
}

function wgslTypeTag(wgslType) {
  return wgslType.replace(/[<>]/g, "");
}

/**
 * Emit `<type>MetadataClass` and `<type>MetadataStatistics` struct declarations
 * for each distinct property type across all property infos.
 *
 * @param {string[]} lines
 * @param {object[]} propertyInfos
 * @private
 */
function emitMetadataTypeStructs(lines, propertyInfos) {
  const classTypes = new Set();
  const statisticsTypes = new Set();
  for (let i = 0; i < propertyInfos.length; i++) {
    const info = propertyInfos[i];
    const wgslType = info.wgslType;
    classTypes.add(wgslType);
    if (info.classProperty.type !== MetadataType.ENUM) {
      statisticsTypes.add(wgslType);
    }
  }

  for (const wgslType of classTypes) {
    const structName = `${wgslTypeTag(wgslType)}MetadataClass`;
    lines.push(`struct ${structName} {`);
    for (let i = 0; i < METADATA_CLASS_FIELD_NAMES.length; i++) {
      lines.push(`  ${METADATA_CLASS_FIELD_NAMES[i]}: ${wgslType},`);
    }
    lines.push("};");
    lines.push("");
  }

  for (const wgslType of statisticsTypes) {
    const structName = `${wgslTypeTag(wgslType)}MetadataStatistics`;
    const floatType = wgslToFloatComponents(wgslType);
    lines.push(`struct ${structName} {`);
    for (let i = 0; i < METADATA_STATISTICS_FIELD_DEFS.length; i++) {
      const f = METADATA_STATISTICS_FIELD_DEFS[i];
      const fieldType = f.floatStat ? floatType : wgslType;
      lines.push(`  ${f.name}: ${fieldType},`);
    }
    lines.push("};");
    lines.push("");
  }
}

function textureSlotForBinding(layout, textureBinding) {
  for (let i = 0; i < layout.textures.length; i++) {
    if (layout.textures[i].textureBinding === textureBinding) {
      return i;
    }
  }
  return 0;
}

function zeroLiteral(wgslType) {
  if (wgslType === "f32") {
    return "0.0";
  }
  return `${wgslType}()`;
}

function invertValueTransform(valueExpr, classProperty) {
  if (!classProperty.hasValueTransform) {
    return valueExpr;
  }
  const offset = firstScalar(classProperty.offset);
  const scale = firstScalar(classProperty.scale);
  if (scale === 0) {
    return valueExpr;
  }
  return `((${valueExpr} - ${floatLit(offset)}) / ${floatLit(scale)})`;
}

function invertValueTransformComponent(
  valueExpr,
  classProperty,
  componentIndex,
) {
  if (!classProperty.hasValueTransform) {
    return valueExpr;
  }
  const offset = componentAt(classProperty.offset, componentIndex);
  const scale = componentAt(classProperty.scale, componentIndex);
  if (scale === 0) {
    return valueExpr;
  }
  return `((${valueExpr} - ${floatLit(offset)}) / ${floatLit(scale)})`;
}

function firstScalar(v) {
  if (Array.isArray(v)) {
    return v.length > 0 ? v[0] : 0;
  }
  return defined(v) ? v : 0;
}

function floatLit(n) {
  const s = String(n);
  return /[.eE]/.test(s) ? s : `${s}.0`;
}

/**
 * Returns `true` when the primitive maps to at least one GPU-compatible property
 * attribute, property texture, or property table.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {ModelRuntimeNode} [runtimeNode]
 * @returns {boolean}
 * @private
 */
function primitiveHasMetadataWGSL(model, primitive, runtimeNode) {
  if (getPropertyAttributeFields(model, primitive).length > 0) {
    return true;
  }
  if (defined(resolvePropertyTextureLayout(model, primitive))) {
    return true;
  }
  return defined(resolvePropertyTableLayout(model, primitive, runtimeNode));
}

export {
  componentAccessExpr,
  componentAt,
  constructFromTransport,
  emitMetadataTypeStructs,
  firstComponentExpr,
  firstScalar,
  floatLit,
  getAllMetadataFields,
  getPropertyAttributeFields,
  getPropertyTableFields,
  getPropertyTextureFields,
  invertValueTransform,
  invertValueTransformComponent,
  primitiveHasMetadataWGSL,
  textureSlotForBinding,
  wgslToFloatComponents,
  wgslTypeTag,
  zeroLiteral,
};
export default Object.freeze({
  componentAccessExpr,
  componentAt,
  constructFromTransport,
  emitMetadataTypeStructs,
  firstComponentExpr,
  firstScalar,
  floatLit,
  getAllMetadataFields,
  getPropertyAttributeFields,
  getPropertyTableFields,
  getPropertyTextureFields,
  invertValueTransform,
  invertValueTransformComponent,
  primitiveHasMetadataWGSL,
  textureSlotForBinding,
  wgslToFloatComponents,
  wgslTypeTag,
  zeroLiteral,
});
