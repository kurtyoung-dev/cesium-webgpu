/**
 * Field resolution, WGSL struct/type emission, and value-transform helpers for
 * {@link MetadataWGSLPipelineStage}.
 *
 * @private
 * @module MetadataWGSLCodegenHelpers
 */
import defined from "../../Core/defined.js";
import ModelUtility from "./ModelUtility.js";
import MetadataType from "../MetadataType.js";
import {
  resolvePropertyTextureLayout,
  resolvePropertyTableLayout,
} from "../../Renderer/WebGPU/WebGPUModelMetadata.js";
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
 * Resolve the ordered list of GPU-compatible property-ATTRIBUTE infos for a
 * primitive, mirroring `MetadataPipelineStage.getPropertyAttributesInfo`
 * (MetadataPipelineStage.js:149) — same `property.attribute` →
 * `ModelUtility.getAttributeByName` name resolution + class-property type
 * info. Only properties whose backing glTF attribute is present on the
 * primitive AND whose class type maps to a WGSL type are included (so the
 * generated struct only declares fields the shader can populate).
 *
 * The FIRST element of the returned array is the property the vec4 vertex
 * transport actually carries (up to four components —
 * METADATA-MULTICOMPONENT), so the codegen and the GPU upload agree on which
 * property the `@location(9)` slot feeds.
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
      // Sanitize the propertyId into a valid WGSL identifier (same intent
      // as ModelUtility.sanitizeGlslIdentifier — WGSL shares the C-style
      // identifier grammar, so the GLSL sanitizer is byte-compatible).
      let fieldName = ModelUtility.sanitizeGlslIdentifier(propertyId);
      // Guard against collisions after sanitization (rare).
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
 * METADATA-MULTICOMPONENT — index a possibly-array offset/scale by scalar
 * component. Class-property offset/scale are stored as flat `number[]` (or a
 * plain number for scalars); component `i` is `value[i]`. Mirrors
 * `transformComponentAt` in MetadataWGSLHelpers (kept local — that one is
 * private to the pick builder).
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
 * The transport carries up to four components of the property — see
 * `WebGPUModelMetadata.resolvePropertyAttributeVec4` — so:
 *
 *   - `f32`        → `vecExpr.x`
 *   - `vec2<f32>`  → `vecExpr.xy`      (both components real)
 *   - `vec3<f32>`  → `vecExpr.xyz`
 *   - `vec4<f32>`  → `vecExpr`
 *   - `mat2x2<f32>`→ all four components, column-major, matching the glTF
 *                    accessor's column-major element order
 *   - `mat3x3/mat4x4` → when `matTransport` is true, all 9 or 16 elements are
 *                    reassembled from the widened four-vec4 transport
 *                    (`metadataValue` plus `metadataValue1..3`, column-major).
 *                    When false, the single-vec4 transport supplies the first
 *                    four components and the rest are zero.
 *   - integer families → converted from the transported f32 numeric values.
 *                    The CPU decode keeps unnormalized integers numeric, and
 *                    the EXT_structural_metadata specification forbids offset
 *                    and scale on non-float-interpretable types, so no
 *                    transform applies.
 *
 * The value transform, `scale * value + offset` as in `czm_valueTransform`, is
 * applied per component: for scalars and vectors through
 * {@link applyValueTransform}, since WGSL `*` and `+` are component-wise on
 * vectors; and for matrices per element, since WGSL `mat * mat` is a matrix
 * product rather than component-wise, so the transform is baked into each
 * constructor argument.
 *
 * @param {string} wgslType
 * @param {string} vecExpr a WGSL `vec4<f32>` expression (the transport).
 *   When `matTransport` is true this must be the literal parameter name
 *   `metadataValue`: the extended element reads derive the sibling parameter
 *   names (`metadataValue1..3`) from it by suffixing.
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
  // vecN<f32> — swizzle the transported components, transform component-wise.
  const vecMatch = /^vec([234])<f32>$/.exec(wgslType);
  if (vecMatch) {
    const n = parseInt(vecMatch[1], 10);
    const raw = n === 4 ? vecExpr : `${vecExpr}.${"xyzw".slice(0, n)}`;
    return applyValueTransform(raw, wgslType, classProperty);
  }
  // Integer families — construct from the transported numeric floats. No
  // value transform (spec forbids offset/scale on integer-valued types).
  if (wgslType === "i32" || wgslType === "u32") {
    return `${wgslType}(${vecExpr}.x)`;
  }
  const intVecMatch = /^vec([234])<[iu]32>$/.exec(wgslType);
  if (intVecMatch) {
    const n = parseInt(intVecMatch[1], 10);
    const raw = n === 4 ? vecExpr : `${vecExpr}.${"xyzw".slice(0, n)}`;
    return `${wgslType}(${raw})`;
  }
  // matNxN<f32> — fill the elements from the transport in column-major order,
  // baking the per-element transform. Under the widened transport every element
  // is real: element k reads component k%4 of the (k/4)-th transport vec4.
  // Under the single-vec4 transport, which is MAT2's only path, the first four
  // elements are real and the rest are zero.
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
  // Unknown type — zero-construct (keeps the codegen total).
  return `${wgslType}()`;
}

/**
 * Build a WGSL expression reading the first scalar component out of a value
 * of `wgslType` (the inverse of {@link constructFromScalar}, used by the
 * debug accessor to recover the proven scalar in `[0,1]` regardless of the
 * resolved property's vector/matrix shape).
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
    // mat[c][r] — first column, first row.
    return `${fieldExpr}[0][0]`;
  }
  // Integer field — cast to f32 for the debug visualization.
  return `f32(${fieldExpr})`;
}

/**
 * Build the per-property-texture accessor info the codegen needs: the resolved
 * WGSL type, the sanitized field name, and the shared layout entry carrying
 * binding numbers, channels, texCoord and transform. The layout comes from
 * {@link resolvePropertyTextureLayout}, the same structure the binding side
 * consumes, so the generated `@binding` numbers match the bind-group layout.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {Set<string>} usedFieldNames field names already taken by property
 *   attributes (so a texture property colliding on its sanitized name is
 *   disambiguated)
 * @returns {{ layout: object, fields: object[] }|undefined}
 * @private
 */
function getPropertyTextureFields(
  model,
  primitive,
  usedFieldNames,
  resolvedLayout,
) {
  const layout =
    arguments.length >= 4
      ? resolvedLayout
      : resolvePropertyTextureLayout(model, primitive);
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
 * Build the per-property-table accessor info the codegen needs: the resolved
 * WGSL type, the sanitized field name, and the shared layout entry carrying the
 * texture binding, the per-property `propertyInfoIndex` row, and the feature-ID
 * variable. The layout comes from {@link resolvePropertyTableLayout}, the same
 * structure the binding side consumes, so the generated `@binding` number and
 * `propertyInfoIndex` rows match the packed texture.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {Set<string>} usedFieldNames field names already taken by property
 *   attributes or textures, so a table property colliding on its sanitized name
 *   is disambiguated
 * @param {ModelRuntimeNode} [runtimeNode] enables the instance-sourced
 *   feature-ID path
 * @returns {{ layout: object, fields: object[] }|undefined}
 * @private
 */
function getPropertyTableFields(
  model,
  primitive,
  usedFieldNames,
  runtimeNode,
  resolvedLayout,
) {
  const layout =
    arguments.length >= 5
      ? resolvedLayout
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
      // The property whose offset/scale value-transform should apply — the
      // per-table-property instance when present, else the class property
      // (mirrors GLSL `property ?? classProperty`).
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
 * table — using the same field-name disambiguation
 * {@link generateMetadataWGSL} applies, so the metadata-pick stage references
 * the exact field names the display chunk emitted. Returns `[]` for primitives
 * with no metadata.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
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
 * `wgslType` as an `f32`. Vectors index by `.x`, `.y`, `.z` and `.w`; matrices
 * are read column-major, component k mapping to `[k/rows][k%rows]`, which
 * matches the array-based component order
 * `MetadataPicking.decodeRawMetadataValues` expects. Integer fields are cast to
 * `f32`, since the pick packing operates in float space.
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
  // Scalar fallback.
  return `f32(${fieldExpr})`;
}

/**
 * Field renamings and statistics fields for the `<type>MetadataClass` and
 * `<type>MetadataStatistics` structs, mirroring
 * `MetadataPipelineStage.METADATA_CLASS_FIELDS` and
 * `METADATA_STATISTICS_FIELDS`. `floatStat: true` marks a statistics field that
 * is float-component even for integer property types: mean, standardDeviation
 * and variance.
 * @private
 */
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

/**
 * Convert a WGSL type with integer components to the float-component type of the
 * same dimension, mirroring `convertToFloatComponents`, for the always-float
 * MetadataStatistics fields. `f32` and `vecN<f32>` pass through.
 * @param {string} wgslType
 * @returns {string}
 * @private
 */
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

/**
 * Build a WGSL-safe struct-name fragment from a WGSL type: `f32` stays `f32`,
 * `vec3<u32>` becomes `vec3u32`, `mat2x2<f32>` becomes `mat2x2f32`. Stripping
 * the angle brackets makes the result a valid identifier prefix for the
 * `<type>MetadataClass` and `<type>MetadataStatistics` struct names.
 * @param {string} wgslType
 * @returns {string}
 * @private
 */
function wgslTypeTag(wgslType) {
  return wgslType.replace(/[<>]/g, "");
}

/**
 * Emit `<type>MetadataClass` and `<type>MetadataStatistics` struct declarations
 * for each distinct property type across all property infos, mirroring
 * `MetadataPipelineStage.declareMetadataTypeStructs`. The CustomShader and
 * pickMetadata consumers read these types; the display path reads `Metadata`
 * directly. Statistics structs are emitted only for non-ENUM types, because an
 * ENUM's "occurrences" statistic is unimplemented in the GLSL path as well.
 *
 * @param {string[]} lines the WGSL line buffer to append to
 * @param {object[]} propertyInfos all property infos — attribute, texture and
 *   table — each carrying `{ wgslType, classProperty }`
 * @private
 */
function emitMetadataTypeStructs(lines, propertyInfos) {
  const classTypes = new Set();
  const statisticsTypes = new Set();
  for (let i = 0; i < propertyInfos.length; i++) {
    const info = propertyInfos[i];
    const wgslType = info.wgslType;
    classTypes.add(wgslType);
    // ENUM properties don't get a statistics struct (matches the GLSL path).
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

/**
 * Map a property-texture binding number back to its slot index (0..N-1) in the
 * layout's `textures` array, so the generated sampling code references the
 * matching `metadataPropertyTexture${slot}` / `metadataPropertySampler${slot}`
 * declaration.
 *
 * @param {object} layout the property-texture layout
 * @param {number} textureBinding the property's texture binding number
 * @returns {number}
 * @private
 */
function textureSlotForBinding(layout, textureBinding) {
  for (let i = 0; i < layout.textures.length; i++) {
    if (layout.textures[i].textureBinding === textureBinding) {
      return i;
    }
  }
  return 0;
}

/**
 * WGSL zero literal for a field type (used to default non-transported
 * fields).
 *
 * @param {string} wgslType
 * @returns {string}
 * @private
 */
function zeroLiteral(wgslType) {
  if (wgslType === "f32") {
    return "0.0";
  }
  if (
    /^vec[234]<f32>$/.test(wgslType) ||
    /^mat[234]x[234]<f32>$/.test(wgslType)
  ) {
    return `${wgslType}()`;
  }
  if (/^vec[234]<[iu]32>$/.test(wgslType)) {
    return `${wgslType}()`;
  }
  return `${wgslType}()`;
}

/**
 * Build a WGSL `f32` expression recovering the raw transported scalar in `[0,1]`
 * from a possibly offset and scaled field's first component, by inverting
 * `czm_valueTransform`: `raw = (transformed - offset) / scale`. Mirrors the
 * inverse of `getSourceValueStringComponent`. When the property carries no value
 * transform, the field already holds the raw value.
 *
 * @param {string} valueExpr a WGSL `f32` (the field's first component)
 * @param {MetadataClassProperty} classProperty
 * @returns {string}
 * @private
 */
function invertValueTransform(valueExpr, classProperty) {
  if (!classProperty.hasValueTransform) {
    return valueExpr;
  }
  // offset/scale may be scalar or array; the first component drives the
  // first scalar's inverse.
  const offset = firstScalar(classProperty.offset);
  const scale = firstScalar(classProperty.scale);
  if (scale === 0) {
    return valueExpr;
  }
  return `((${valueExpr} - ${floatLit(offset)}) / ${floatLit(scale)})`;
}

/**
 * METADATA-MULTICOMPONENT — per-component sibling of
 * {@link invertValueTransform}: recover the RAW transported component in
 * `[0,1]` from a (possibly offset/scaled) field component, by inverting
 * `czm_valueTransform` at `componentIndex` — `raw_i = (transformed_i -
 * offset_i) / scale_i`. Used by the generated `metadataDebugColor` so a
 * VEC2/3/4 property paints its raw per-component values as RGB.
 *
 * @param {string} valueExpr a WGSL `f32` (the field's `componentIndex`-th component)
 * @param {MetadataClassProperty} classProperty
 * @param {number} componentIndex 0..3
 * @returns {string}
 * @private
 */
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
 * Returns `true` when the primitive maps to ≥1 GPU-compatible property
 * attribute OR property texture OR property table (the codegen would produce a
 * chunk). Cheap presence predicate for callers that only need the gate.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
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
