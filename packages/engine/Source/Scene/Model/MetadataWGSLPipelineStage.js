/**
 * Per-model WGSL codegen for `EXT_structural_metadata`.
 *
 * The WGSL sibling of the GLSL {@link MetadataPipelineStage}: it iterates the
 * same property attributes, textures and tables a primitive maps to, and emits
 * a WGSL string declaring
 *
 *   struct Metadata { <field per GPU-compatible property> };
 *   fn initializeMetadata(...) -> Metadata { ... }
 *   fn metadataDebugScalar(metadata: Metadata) -> f32 { ... }
 *
 * The string is prepended at the single injection point in
 * `WebGPUModelPipelineCache._getOrCreateShaderModule`. The
 * `//>>ifdef MODEL_HAS_METADATA` call site in `ModelPBRComplete.wgsl` — the
 * debug fragment-colour override — reads `metadataDebugScalar(metadata)`, an
 * asset-independent accessor the codegen emits, so it exercises the generated
 * struct and initializer rather than anything hand-written.
 *
 * **Property attributes** transport through the vec4 vertex path,
 * `@location(9) metadataValue: vec4<f32>`. Up to four components of the first
 * GPU-compatible property attribute reach the shader: SCALAR pads, and VEC2,
 * VEC3, VEC4 and MAT2 transport fully. MAT3 and MAT4 carry all their elements
 * only under the widened four-vec4 transport. The generated struct names its
 * field after the resolved property and applies the property's offset and scale
 * component-wise through baked WGSL constants, mirroring `czm_valueTransform`.
 *
 * **Property textures** are sampled in the fragment stage at the property's
 * interpolated `texCoord`. The chunk declares one texture-and-sampler binding
 * pair per unique physical property texture, with binding numbers taken from
 * the shared `WebGPUModelMetadata.resolvePropertyTextureLayout` so they match
 * the bind-group-layout manifest the renderer allocates. `initializeMetadata`
 * then does a `textureSample` at the property's texCoord — with an optional
 * baked KHR_texture_transform 3x3 multiply, skipped for identity — followed by
 * the channel swizzle, the `unpackTextureInShader` equivalent, and offset and
 * scale. Mirrors `MetadataPipelineStage.addPropertyTexturePropertyMetadata`.
 *
 * **Property tables** are keyed by attribute, texture, implicit or
 * instance-sourced feature IDs; the instance path
 * (EXT_mesh_gpu_instancing with EXT_instance_features) is threaded through the
 * optional `runtimeNode` parameter.
 *
 * This module runs only when the primitive maps to at least one property
 * attribute with readable per-vertex data, or at least one GPU-compatible
 * property texture — the same predicates that set `MODEL_HAS_METADATA` and
 * `MODEL_HAS_PROPERTY_TEXTURES`. Otherwise it returns `undefined`, no chunk is
 * prepended, the bit stays clear, and the preprocessed WGSL is byte-identical
 * to a model with no metadata at all.
 *
 * @private
 * @module MetadataWGSLPipelineStage
 */
import { defined } from "@cesium/core";
import MetadataComponentType from "../MetadataComponentType.js";
import { resolvePropertyAttributeVec4 as resolveMetadataAttributeData } from "./ModelPropertyAttributeData.js";
import {
  applyValueTransform,
  hashStringFNV1a,
  buildTexCoordExpr,
  buildPropertyTextureUnpack,
  buildPropertyTableUnpack,
  buildPickSourceComponent,
  getComponentCount,
} from "./MetadataWGSLHelpers.js";
import {
  componentAccessExpr,
  constructFromTransport,
  emitMetadataTypeStructs,
  firstComponentExpr,
  floatLit,
  getAllMetadataFields,
  getPropertyAttributeFields,
  getPropertyTableFields,
  getPropertyTextureFields,
  invertValueTransform,
  invertValueTransformComponent,
  primitiveHasMetadataWGSL,
  textureSlotForBinding,
  zeroLiteral,
} from "./MetadataWGSLCodegenHelpers.js";

/**
 * Generate the WGSL metadata chunk for a primitive, or `undefined` when the
 * primitive carries no GPU-compatible property attribute OR property texture
 * OR property table.
 *
 * The generated chunk:
 *   1. `@group(1) @binding(N) var propTexK: texture_2d<f32>;` plus sampler
 *      declarations for each unique physical property texture, and
 *      `@group(1) @binding(44) var metadataPropertyTableTexture:
 *      texture_2d<f32>;` for the single tightly-packed property table. The
 *      binding numbers match the manifest the renderer allocates.
 *   2. `<type>MetadataClass` and `<type>MetadataStatistics` structs for each
 *      distinct property type, mirroring `declareMetadataTypeStructs`, then
 *      `struct Metadata { <field per property attribute, texture and table> }`.
 *   3. `fn initializeMetadata(metadataValue: vec4<f32>, texCoord0: vec2<f32>,
 *      texCoord1: vec2<f32>, metadataFeatureId: f32) -> Metadata`, which
 *      assigns the property-attribute vec4 transport into the property's real
 *      WGSL type with offset and scale applied component-wise, samples each
 *      property texture at its texCoord, and `textureLoad`s each property-table
 *      row at `(featureId, propertyInfoIndex)` before unpacking and applying
 *      offset and scale.
 *   4. `fn metadataDebugScalar(metadata: Metadata) -> f32`, returning a scalar
 *      in `[0,1]`: the raw transported attribute scalar when a property
 *      attribute exists, otherwise the first property-texture or property-table
 *      property's first component, so the debug override renders a value that
 *      varies with the metadata.
 *   5. `fn metadataDebugColor(metadata: Metadata) -> vec4<f32>`, the
 *      fragment-shader debug paint: raw per-component RGB for a VEC2, VEC3 or
 *      VEC4 transported property, and a `vec4(s, 0, 1-s, 1)` gradient around
 *      `metadataDebugScalar` for every other shape.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {ModelRuntimeNode} [runtimeNode] enables the instance-sourced
 *   property-table feature-ID path.
 * @param {object} [resolved] Optional pre-resolved CPU metadata inputs. The
 *   renderer hot path supplies these so layouts and attribute packing are
 *   built once per source generation rather than again inside codegen.
 * @returns {{ wgsl: string, classHash: number, fields: object[],
 *   propertyTextureLayout: object|undefined,
 *   propertyTableLayout: object|undefined,
 *   matTransport: boolean }|undefined}
 * @private
 */
function generateMetadataWGSL(model, primitive, runtimeNode, resolved) {
  const attributeFields = getPropertyAttributeFields(model, primitive);
  const usedFieldNames = new Set(attributeFields.map((f) => f.fieldName));
  const textureResult = defined(resolved)
    ? getPropertyTextureFields(
        model,
        primitive,
        usedFieldNames,
        resolved.propertyTextureLayout,
      )
    : getPropertyTextureFields(model, primitive, usedFieldNames);
  const textureFields = textureResult?.fields ?? [];
  const propertyTextureLayout = textureResult?.layout;
  // Property tables, resolved after attributes and textures so the table field
  // names disambiguate against any earlier collision.
  const tableResult = defined(resolved)
    ? getPropertyTableFields(
        model,
        primitive,
        usedFieldNames,
        runtimeNode,
        resolved.propertyTableLayout,
      )
    : getPropertyTableFields(model, primitive, usedFieldNames, runtimeNode);
  const tableFields = tableResult?.fields ?? [];
  const propertyTableLayout = tableResult?.layout;

  if (
    attributeFields.length === 0 &&
    textureFields.length === 0 &&
    tableFields.length === 0
  ) {
    return undefined;
  }

  // The transported attribute property is the FIRST resolvable attribute field
  // — matches `WebGPUModelMetadata.resolveMetadataAttributeData`, which packs
  // up to four components of the first GPU-compatible property attribute into
  // vertex slot 9 (vec4). May be undefined for texture-/table-only models.
  const transported =
    attributeFields.length > 0 ? attributeFields[0] : undefined;

  // The widened four-vec4 transport engages only when the transported property
  // is a MAT3 or MAT4 and the CPU pack in `resolveMetadataAttributeData`
  // widened to 16 floats for that same property. Deriving both sides from one
  // resolve keeps the vertex layout (`arrayStride = 64`, locations 9-12) and
  // this generated signature in lockstep, so they cannot disagree on a
  // well-formed or a malformed asset. Scalar, vector and MAT2 properties, and
  // texture- or table-only models, keep `matTransport === false`.
  let matTransport = false;
  if (
    defined(transported) &&
    /^mat[34]x[34]<f32>$/.test(transported.wgslType)
  ) {
    const resolvedPack = defined(resolved)
      ? resolved.metadataAttributeData
      : resolveMetadataAttributeData(model, primitive);
    matTransport =
      defined(resolvedPack) &&
      resolvedPack.vec4Count === 4 &&
      resolvedPack.propertyId === transported.propertyId;
  }

  const lines = [];
  lines.push(
    "// GENERATED structural-metadata chunk: property attributes, textures, and tables.",
  );
  lines.push("// GENERATED structural-metadata declarations for this class.");

  // 1a. Property-texture binding declarations: one texture per unique physical
  //     property texture plus one shared sampler. Binding numbers come from the
  //     shared layout, so they match the bind-group layout the renderer builds.
  if (defined(propertyTextureLayout)) {
    for (let i = 0; i < propertyTextureLayout.textures.length; i++) {
      const t = propertyTextureLayout.textures[i];
      lines.push(
        `@group(1) @binding(${t.textureBinding}) var metadataPropertyTexture${i}: texture_2d<f32>;`,
      );
    }
    // Single shared sampler for every property texture (all share the same
    // samplerBinding from the layout).
    const samplerBinding = propertyTextureLayout.textures[0].samplerBinding;
    lines.push(
      `@group(1) @binding(${samplerBinding}) var metadataPropertySampler: sampler;`,
    );
    lines.push("");
  }

  // 1b. Property-table binding declaration: one tightly-packed RGBA8 texture,
  //     rows for properties and columns for features, read through
  //     `textureLoad` with no sampler. The layout still binds a sampler
  //     placeholder at the next slot, so declare it to keep the binding shape
  //     matched; the fragment shader never samples it.
  if (defined(propertyTableLayout)) {
    lines.push(
      `@group(1) @binding(${propertyTableLayout.textureBinding}) var metadataPropertyTableTexture: texture_2d<f32>;`,
    );
    lines.push(
      `@group(1) @binding(${propertyTableLayout.samplerBinding}) var metadataPropertyTableSampler: sampler;`,
    );
    lines.push("");
  }

  // 2a. `<type>MetadataClass` and `<type>MetadataStatistics` structs, which the
  //     CustomShader and pickMetadata consumers read. Mirrors
  //     `MetadataPipelineStage.declareMetadataTypeStructs`, with the field
  //     renamings `default` to `defaultValue`, `min`/`max` to
  //     `minValue`/`maxValue`, and integer statistics fields widened to float.
  const allClassFields = attributeFields
    .concat(textureFields)
    .concat(tableFields);
  emitMetadataTypeStructs(lines, allClassFields);

  // 2b. struct Metadata — attribute fields, then texture fields, then table.
  lines.push("struct Metadata {");
  for (let i = 0; i < attributeFields.length; i++) {
    lines.push(
      `  ${attributeFields[i].fieldName}: ${attributeFields[i].wgslType},`,
    );
  }
  for (let i = 0; i < textureFields.length; i++) {
    lines.push(
      `  ${textureFields[i].fieldName}: ${textureFields[i].wgslType},`,
    );
  }
  for (let i = 0; i < tableFields.length; i++) {
    lines.push(`  ${tableFields[i].fieldName}: ${tableFields[i].wgslType},`);
  }
  lines.push("};");
  lines.push("");

  // 3. initializeMetadata. Texture sampling needs the interpolated texCoords,
  //    so the signature carries texCoord0 and texCoord1; texCoord1 falls back
  //    to texCoord0 at the call site when the primitive lacks TEXCOORD_1.
  //    `metadataValue` is the vec4 attribute transport — up to four components
  //    of the first GPU-compatible property attribute, and a zero vec4 for
  //    texture- or table-only primitives. `metadataFeatureId` is the
  //    flat-interpolated per-vertex feature ID that indexes the property-table
  //    column, and is 0.0 when the primitive has no table.
  //
  //    The matrix-transport variant takes three extra vec4 parameters,
  //    `metadataValue1..3` at the widened locations 10-12, so the full 9- or
  //    16-element matrix reassembles. The four-argument signature applies to
  //    every other chunk, and the call sites in ModelPBRComplete.wgsl switch on
  //    `//>>ifdef MODEL_METADATA_MAT_TRANSPORT`.
  const matParams = matTransport
    ? "metadataValue1: vec4<f32>, metadataValue2: vec4<f32>, metadataValue3: vec4<f32>, "
    : "";
  lines.push(
    `fn initializeMetadata(metadataValue: vec4<f32>, ${matParams}metadataTexCoord0: vec2<f32>, metadataTexCoord1: vec2<f32>, metadataFeatureId: f32) -> Metadata {`,
  );
  lines.push("  var metadata: Metadata;");
  // Attribute fields. METADATA-MULTICOMPONENT — the transported property is
  // constructed from the vec4 transport with every carried component real
  // (offset/scale applied component-wise).
  for (let i = 0; i < attributeFields.length; i++) {
    const f = attributeFields[i];
    if (f === transported) {
      const constructed = constructFromTransport(
        f.wgslType,
        "metadataValue",
        f.classProperty,
        matTransport,
      );
      lines.push(`  metadata.${f.fieldName} = ${constructed};`);
    } else {
      lines.push(`  metadata.${f.fieldName} = ${zeroLiteral(f.wgslType)};`);
    }
  }
  // Texture fields: sample, then swizzle and unpack, then offset and scale.
  for (let i = 0; i < textureFields.length; i++) {
    const f = textureFields[i];
    const slot = textureSlotForBinding(propertyTextureLayout, f.textureBinding);
    const rawTexCoord =
      f.texCoord === 1 ? "metadataTexCoord1" : "metadataTexCoord0";
    const texCoordExpr = buildTexCoordExpr(rawTexCoord, f.transform);
    // `textureSampleLevel(..., 0.0)` (explicit LOD 0, no implicit derivatives)
    // instead of `textureSample`: (1) WGSL forbids `textureSample` outside
    // UNIFORM control flow — the metadata debug call site (and any future
    // styling/CustomShader consumer) samples inside conditional branches, which
    // is non-uniform; (2) metadata is DATA, not color — mipmapping a packed
    // byte texture would corrupt the value, so the base level is the correct
    // (and only sane) sample. Matches WebGL's effective behaviour (property
    // textures use NEAREST + no mip in the GLSL path).
    const sampleExpr = `textureSampleLevel(metadataPropertyTexture${slot}, metadataPropertySampler, ${texCoordExpr}, 0.0)`;
    const unpacked = buildPropertyTextureUnpack(
      `(${sampleExpr})`,
      f.channels,
      f.classProperty,
      f.wgslType,
    );
    const transformed = applyValueTransform(
      unpacked,
      f.wgslType,
      f.classProperty,
    );
    lines.push(`  metadata.${f.fieldName} = ${transformed};`);
  }
  // Table fields: `textureLoad(table, (featureId, row))`, then a little-endian
  // RGBA-to-u32 unpack, then bit-reinterpret or normalize, then offset and
  // scale.
  if (defined(propertyTableLayout) && tableFields.length > 0) {
    // The feature ID indexes the table COLUMN; the row is the per-property
    // `propertyInfoIndex`. `textureLoad` ignores filtering (raw texel fetch),
    // matching the GLSL `texelFetch(table, ivec2(featureId, propertyInfoIndex))`.
    if (propertyTableLayout.featureIdSource === "texture") {
      // METADATA-TABLE-SOURCES — TEXTURE-sourced feature IDs. Sample the
      // model's feature-ID texture (the SAME group-1 binding-26 resource
      // `ensureFeatureIdResources` uploads — declared at module scope in
      // ModelPBRComplete.wgsl; WGSL module-scope declarations are
      // order-independent, so this prepended chunk may reference it) at the
      // reader's texCoord and unpack the little-endian channel ID with the
      // module-scope `unpackFeatureId` — the same sample+unpack the FS batch
      // path performs, keeping the two feature-ID resolutions identical.
      // `textureSampleLevel(..., 0.0)` because initializeMetadata is called
      // from non-uniform control flow (same rationale as property textures).
      const tc =
        propertyTableLayout.featureIdTexCoord === 1
          ? "metadataTexCoord1"
          : "metadataTexCoord0";
      const channelCount = propertyTableLayout.featureIdChannelCount | 0;
      lines.push(
        `  let metadataTableFidSample = textureSampleLevel(featureIdTexture, featureIdSampler, ${tc}, 0.0);`,
      );
      lines.push(
        `  let metadataTableCol = unpackFeatureId(metadataTableFidSample, ${channelCount});`,
      );
    } else {
      // ATTRIBUTE / IMPLICIT — the per-vertex feature ID arrives as the
      // flat-interpolated `metadataFeatureId` parameter (`input.featureId0`;
      // implicit ranges are synthesized into the same vertex slot).
      lines.push("  let metadataTableCol = i32(metadataFeatureId);");
    }
    for (let i = 0; i < tableFields.length; i++) {
      const f = tableFields[i];
      const loadExpr = `textureLoad(metadataPropertyTableTexture, vec2<i32>(metadataTableCol, ${f.propertyInfoIndex}), 0)`;
      const unpacked = buildPropertyTableUnpack(
        `(${loadExpr})`,
        f.classProperty,
        f.wgslType,
      );
      // Value transform from the per-table-property instance (overrides the
      // class offset/scale), matching GLSL `property ?? classProperty`.
      const transformed = applyValueTransform(
        unpacked,
        f.wgslType,
        f.transformProperty,
      );
      lines.push(`  metadata.${f.fieldName} = ${transformed};`);
    }
  }
  lines.push("  return metadata;");
  lines.push("}");
  lines.push("");

  // 4. metadataDebugScalar prefers the attribute scalar, then the first texture
  //    property, then the first table property. The result is mapped to [0,1]
  //    so the fragment-shader debug override paints a gradient that varies with
  //    the resolved metadata value.
  let debugBody;
  if (defined(transported)) {
    const rawScalar = firstComponentExpr(
      `metadata.${transported.fieldName}`,
      transported.wgslType,
    );
    debugBody = invertValueTransform(rawScalar, transported.classProperty);
  } else if (textureFields.length > 0) {
    const proofField = textureFields[0];
    const rawScalar = firstComponentExpr(
      `metadata.${proofField.fieldName}`,
      proofField.wgslType,
    );
    // Property-TEXTURE float values are normalized samples already in [0,1];
    // integer values are the raw decoded value → rescale to [0,1] by the
    // component type's max (METADATA-UINT16-32: 255 for UINT8 — byte-identical
    // to the historical `/ 255.0` — 65535 for UINT16, etc.) for the gradient.
    const inverted = invertValueTransform(rawScalar, proofField.classProperty);
    const isFloat = proofField.wgslType.indexOf("f32") !== -1;
    const debugMax = Number(
      MetadataComponentType.getMaximum(
        MetadataComponentType.gpuComponentType(
          proofField.classProperty.valueType,
        ),
      ),
    );
    debugBody = isFloat
      ? inverted
      : `clamp(f32(${inverted}) / ${floatLit(debugMax)}, 0.0, 1.0)`;
  } else {
    // Property-TABLE proof. Unlike property textures, table float values are
    // the RAW property value (e.g. building heights 78..86), not normalized —
    // so map them into a visible [0,1] gradient with `fract(abs(...))` (per-
    // feature distinct values → distinct fractional parts → distinct colors).
    // Integers are taken modulo 256 → [0,1] the same way the texture path does.
    const proofField = tableFields[0];
    const rawScalar = firstComponentExpr(
      `metadata.${proofField.fieldName}`,
      proofField.wgslType,
    );
    const isFloat = proofField.wgslType.indexOf("f32") !== -1;
    debugBody = isFloat
      ? `fract(abs(${rawScalar}))`
      : `clamp(f32(${rawScalar} % 256) / 255.0, 0.0, 1.0)`;
  }
  lines.push("fn metadataDebugScalar(metadata: Metadata) -> f32 {");
  lines.push(`  return ${debugBody};`);
  lines.push("}");
  lines.push("");

  // 5. metadataDebugColor — the debug-paint accessor the FS call site uses
  //    (METADATA-MULTICOMPONENT). For a VEC2/3/4 transported property it
  //    paints the RAW per-component values as RGB (offset/scale inverted per
  //    component) so all transported components are visually verifiable; for
  //    every other shape it wraps `metadataDebugScalar` in the historical
  //    red/blue gradient `vec4(s, 0, 1-s, 1)` — byte-identical paint to the
  //    pre-multicomponent path for scalar/matrix/texture/table proofs.
  lines.push("fn metadataDebugColor(metadata: Metadata) -> vec4<f32> {");
  const vecMatch = defined(transported)
    ? /^vec([234])<f32>$/.exec(transported.wgslType)
    : null;
  const matDebugMatch =
    matTransport && defined(transported)
      ? /^mat([34])x\1<f32>$/.exec(transported.wgslType)
      : null;
  if (matDebugMatch) {
    // Column-sum paint over the full matrix, reading the post-value-transform
    // field that WebGL's CustomShader exposes as `fsInput.metadata.<field>`, so
    // a WebGL custom shader computing the same column sums paints an identical
    // colour and the two backends can be compared directly. MAT3 gives
    // `rgb = fract(abs(colSum0..2))`; MAT4 folds column 3 into every channel so
    // a zero-filled tail shifts all three channels visibly. `fract(abs(...))`
    // is the convention for unbounded raw values.
    const n = parseInt(matDebugMatch[1], 10);
    const fieldExpr = `metadata.${transported.fieldName}`;
    const colSum = (c) => {
      const terms = [];
      for (let r = 0; r < n; r++) {
        terms.push(`${fieldExpr}[${c}][${r}]`);
      }
      return terms.join(" + ");
    };
    const tail = n === 4 ? ` + (${colSum(3)})` : "";
    lines.push(
      `  return vec4<f32>(fract(abs((${colSum(0)})${tail})), fract(abs((${colSum(1)})${tail})), fract(abs((${colSum(2)})${tail})), 1.0);`,
    );
  } else if (vecMatch) {
    const n = parseInt(vecMatch[1], 10);
    const comps = [];
    for (let c = 0; c < 3; c++) {
      if (c < n) {
        const compExpr = `metadata.${transported.fieldName}.${"xyz".charAt(c)}`;
        comps.push(
          invertValueTransformComponent(compExpr, transported.classProperty, c),
        );
      } else {
        comps.push("0.0");
      }
    }
    lines.push(`  return vec4<f32>(${comps.join(", ")}, 1.0);`);
  } else {
    lines.push("  let s = metadataDebugScalar(metadata);");
    lines.push("  return vec4<f32>(s, 0.0, 1.0 - s, 1.0);");
  }
  lines.push("}");
  lines.push("");

  // 6. Declarative 3D Tiles style WGSL codegen: emit TileStyleUniforms and
  //    applyMetadataTileStyle so ModelPBRComplete.wgsl evaluates compiled
  //    declarative show/color rules directly in the fragment shader.
  lines.push("struct TileStyleUniforms {");
  lines.push("  params: array<vec4<f32>, 4>,");
  lines.push("};");
  lines.push("");
  let wgslStyleSchemaKey = "";
  for (let i = 0; i < allClassFields.length; i++) {
    const p = allClassFields[i];
    wgslStyleSchemaKey += `${p.propertyId}:${p.fieldName}:${p.wgslType}|`;
  }
  const styleEngine =
    model?._content?._tileset?._styleEngine ?? model?._styleEngine;
  const compiledStyle =
    defined(styleEngine) &&
    typeof styleEngine.getCompiledWgslStyle === "function"
      ? styleEngine.getCompiledWgslStyle(allClassFields)
      : undefined;
  if (defined(compiledStyle) && compiledStyle.compilable === true) {
    const nonTableFields = attributeFields.concat(textureFields);
    compiledStyle.usesNonTableMetadata = nonTableFields.some((f) =>
      compiledStyle.wgslCode.includes(`metadata.${f.fieldName}`),
    );
    const bodyWithoutStruct = compiledStyle.wgslCode.replace(
      /struct\s+TileStyleUniforms\s*\{[\s\S]*?\};\s*/,
      "",
    );
    lines.push("// GENERATED declarative tile-style evaluators.");
    lines.push(bodyWithoutStruct);
    lines.push("");
    lines.push(
      "fn applyMetadataTileStyle(metadata: Metadata, baseColor: vec4<f32>, uStyle: TileStyleUniforms) -> vec4<f32> {",
    );
    lines.push("  if (!evaluateTileStyleShow(metadata, uStyle)) {");
    lines.push("    return vec4<f32>(0.0, 0.0, 0.0, -1.0);");
    lines.push("  }");
    lines.push("  let sc = evaluateTileStyleColor(metadata, uStyle);");
    lines.push(
      "  return vec4<f32>(baseColor.rgb * sc.rgb, baseColor.a * sc.a);",
    );
    lines.push("}");
    lines.push("");
  } else {
    lines.push(
      "fn applyMetadataTileStyle(_metadata: Metadata, baseColor: vec4<f32>, _uStyle: TileStyleUniforms) -> vec4<f32> {",
    );
    lines.push("  return baseColor;");
    lines.push("}");
    lines.push("");
  }

  const wgsl = lines.join("\n");

  // The cache-key hash keys the equivalence class of generated modules. The
  // generated WGSL string is the canonical, complete fingerprint (it folds in
  // every field name, type, baked transform, the property-texture binding
  // numbers, AND the property-table rows), so hashing it is both stable and
  // exact: identical WGSL ⇒ identical compiled module.
  const classHash = hashStringFNV1a(wgsl);

  return {
    wgsl,
    classHash,
    fields: attributeFields,
    propertyTextureLayout,
    propertyTableLayout,
    // True when the chunk was generated with the widened four-vec4 matrix
    // transport. The renderer forwards this to the pipeline cache's sticky
    // `metadataMatTransport` state, which drives the vertex layout, the
    // `MODEL_METADATA_MAT_TRANSPORT` preprocess bit, and the `:m34` pipeline
    // keys.
    matTransport,
    wgslStyleSchemaKey,
  };
}

/**
 * Generate the WGSL metadata chunk for `scene.pickMetadata`.
 *
 * The codegen sibling of the GLSL `MetadataPickingPipelineStage` and
 * `DerivedCommand.getPickMetadataShaderProgram`. It produces the same display
 * chunk as {@link generateMetadataWGSL}, so the pick variant declares an
 * identical `struct Metadata` and `initializeMetadata` and the pick command
 * reuses the populated metadata exactly, then appends a
 *
 *   fn metadataPickingStage(metadata: Metadata) -> vec4<f32>
 *
 * that reads the picked property's field, un-applies its offset, scale and
 * normalization per component — mirroring `getSourceValueStringComponent` and
 * `getSourceValueStringScalar`, see {@link buildPickSourceComponent} — and packs
 * the [0,1] component values into the RGBA channels the pick framebuffer
 * encodes as bytes. `MetadataPicking.decodeMetadataValues` re-applies the
 * transform on readback, so the round trip matches the WebGL byte path.
 *
 * The picked property is resolved by name against the same combined field list
 * the display chunk emits. An absent property — a non-GPU-compatible STRING, or
 * a class with no GPU-readable property of that name — makes the stage write
 * `vec4<f32>(0.0)`, so the pick decodes to a benign zero rather than failing,
 * matching the GLSL default of `metadataValues = vec4(0.0)`.
 *
 * The returned `classHash` folds in the picked property name, so the pick
 * module is cached per base-module-class and picked-property pair: one compiled
 * module serves every pick of that property regardless of pick coordinate, and
 * baking the property-specific packing into a single per-property module avoids
 * a per-component pipeline explosion. The WGSL module cache keys those modules
 * apart through this hash.
 *
 * @param {Model} model
 * @param {ModelComponents.Primitive} primitive
 * @param {string} propertyName the picked metadata property name (class property id)
 * @param {ModelRuntimeNode} [runtimeNode] enables the instance-sourced
 *   feature-ID path
 * @returns {{ wgsl: string, classHash: number, found: boolean }|undefined}
 *   `undefined` when the primitive carries no GPU-readable metadata at all.
 * @private
 */
function generateMetadataPickWGSL(model, primitive, propertyName, runtimeNode) {
  const display = generateMetadataWGSL(model, primitive, runtimeNode);
  if (!defined(display)) {
    return undefined;
  }

  // Resolve the picked property to its generated struct field.
  const allFields = getAllMetadataFields(model, primitive, runtimeNode);
  let picked;
  for (let i = 0; i < allFields.length; i++) {
    if (allFields[i].propertyId === propertyName) {
      picked = allFields[i];
      break;
    }
  }

  const lines = [];
  lines.push("");
  lines.push(
    "// GENERATED metadata-pick stage: produces values for scene.pickMetadata queries.",
  );
  lines.push(
    `// Picked property: ${propertyName}${defined(picked) ? "" : " (NOT GPU-readable — writes 0)"}`,
  );
  lines.push("fn metadataPickingStage(metadata: Metadata) -> vec4<f32> {");
  lines.push("  var metadataValues = vec4<f32>(0.0, 0.0, 0.0, 0.0);");

  if (defined(picked)) {
    const fieldExpr = `metadata.${picked.fieldName}`;
    const wgslType = picked.wgslType;
    const componentCount = getComponentCount(picked.classProperty);
    const channelNames = ["x", "y", "z", "w"];
    if (componentCount <= 1) {
      // Scalar — pack into channel x (mirrors getSourceValueStringScalar +
      // `metadataValues.x = ...`). The field value's first scalar drives it.
      const scalarExpr = firstComponentExpr(fieldExpr, wgslType);
      const packed = buildPickSourceComponent(
        picked.classProperty,
        0,
        scalarExpr,
      );
      lines.push(`  metadataValues.x = ${packed};`);
    } else {
      // Vector/matrix — pack up to 4 components into x/y/z/w (mirrors the
      // componentNames loop in getPickMetadataShaderProgram). WGSL vec/mat
      // index syntax: vecN uses `.x/.y/...`; matrices are flattened column-major
      // into the [0..componentCount) components the readback DataView expects.
      const n = Math.min(componentCount, 4);
      for (let c = 0; c < n; c++) {
        const compExpr = componentAccessExpr(fieldExpr, wgslType, c);
        const packed = buildPickSourceComponent(
          picked.classProperty,
          c,
          compExpr,
        );
        lines.push(`  metadataValues.${channelNames[c]} = ${packed};`);
      }
    }
  }

  lines.push("  return metadataValues;");
  lines.push("}");
  lines.push("");

  const wgsl = display.wgsl + lines.join("\n");
  // Fold the picked property into the cache key so the pick module is distinct
  // from the display module AND from a different picked property's module.
  const classHash = hashStringFNV1a(`${wgsl}::pick::${propertyName}`);

  return { wgsl, classHash, found: defined(picked) };
}

export {
  generateMetadataWGSL,
  generateMetadataPickWGSL,
  getPropertyAttributeFields,
  getPropertyTextureFields,
  getPropertyTableFields,
  primitiveHasMetadataWGSL,
};
export default {
  generateMetadataWGSL,
  generateMetadataPickWGSL,
  getPropertyAttributeFields,
  getPropertyTextureFields,
  getPropertyTableFields,
  primitiveHasMetadataWGSL,
};
