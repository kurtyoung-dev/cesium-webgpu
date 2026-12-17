import { defined } from "@cesium/core";
import {
  ensureFloat32,
  getComponentTypeName,
  normalizeColorData,
} from "./ModelAttributeConversion.js";
import {
  bumpGeometryRevision,
  captureGeometrySignature,
  geometryDeepWalkMatches,
  geometryRevisionFastPathMatches,
  getGeometryRevision,
  getSourceAttributes,
} from "./ModelPrimitiveGeometrySignature.js";
/**
 * Renderer-agnostic geometry descriptor for glTF model primitives.
 * Extracts vertex attribute metadata and typed arrays from ModelRuntimePrimitive
 * render resources, so both WebGL and WebGPU renderers can consume them.
 *
 * This separates "what geometry data does this primitive have?"
 * (shared logic) from "how do we create GPU buffers for it?"
 * (renderer-specific: WebGL VertexArray vs WebGPU GPUBuffer).
 *
 * @private
 * @module ModelPrimitiveGeometry
 */

/**
 * Semantic constants for vertex attributes.
 */
const AttributeSemantic = Object.freeze({
  POSITION: "POSITION",
  NORMAL: "NORMAL",
  TANGENT: "TANGENT",
  TEXCOORD_0: "TEXCOORD_0",
  TEXCOORD_1: "TEXCOORD_1",
  COLOR_0: "COLOR_0",
  JOINTS_0: "JOINTS_0",
  WEIGHTS_0: "WEIGHTS_0",
  _FEATURE_ID_0: "_FEATURE_ID_0",
});

let primitiveGeometryCache = new WeakMap();
const primitiveGeometryCacheDiagnostics = {
  hitCount: 0,
  missCount: 0,
  invalidationCount: 0,
  descriptorBuildCount: 0,
  attributeConversionCount: 0,
  morphAttributeConversionCount: 0,
  uint8IndexUpcastCount: 0,
  // Attribution for positive-path validation. A cache hit the loader-owned
  // revision tokens proved without the deep field walk increments
  // `revisionHitCount`; a hit that still needed the full signature walk —
  // because some attribute, index or morph token was absent, i.e. an
  // uninstrumented producer — increments `walkHitCount`. On settled frames of
  // fully-instrumented glTF primitives `revisionHitCount` should climb while
  // `walkHitCount` stays flat.
  revisionHitCount: 0,
  walkHitCount: 0,
};

function geometrySignatureMatches(
  signature,
  runtimePrimitive,
  source,
  gltfPrimitive,
) {
  if (
    signature.runtimeRevision !== getGeometryRevision(runtimePrimitive) ||
    signature.source !== source ||
    signature.sourceRevision !== getGeometryRevision(source) ||
    signature.gltfPrimitive !== gltfPrimitive ||
    signature.gltfPrimitiveRevision !== getGeometryRevision(gltfPrimitive) ||
    signature.primitiveType !== source?.primitiveType ||
    signature.fallbackPrimitiveType !== gltfPrimitive?.primitiveType
  ) {
    return false;
  }

  const attributes = getSourceAttributes(source);
  if (
    signature.attributes !== attributes ||
    signature.attributeSignatures.length !== attributes.length
  ) {
    return false;
  }

  // Positive path: when the loader-owned revision tokens prove the geometry is
  // unchanged, skip the deep per-field walk entirely.
  if (
    geometryRevisionFastPathMatches(
      signature,
      source,
      gltfPrimitive,
      attributes,
    )
  ) {
    //>>includeStart('debug', pragmas.debug);
    // Revision-hit MUST imply signature-match. A divergence here means a
    // geometry mutation site is missing a bumpGeometryRevision stamp — loud in
    // dev, stripped from release.
    if (
      !geometryDeepWalkMatches(signature, source, gltfPrimitive, attributes)
    ) {
      console.error(
        "[CesiumJS:ModelPrimitiveGeometry] revision fast-path reported a HIT but the deep signature walk diverged — a geometry mutation site is missing a bumpGeometryRevision stamp",
      );
    }
    //>>includeEnd('debug');
    primitiveGeometryCacheDiagnostics.revisionHitCount++;
    return true;
  }

  const matches = geometryDeepWalkMatches(
    signature,
    source,
    gltfPrimitive,
    attributes,
  );
  if (matches) {
    primitiveGeometryCacheDiagnostics.walkHitCount++;
  }
  return matches;
}

function convertAttributeToFloat32(data, attribute, components, morph) {
  const converted = ensureFloat32(data, attribute, components);
  if (converted !== data) {
    if (morph) {
      primitiveGeometryCacheDiagnostics.morphAttributeConversionCount++;
    } else {
      primitiveGeometryCacheDiagnostics.attributeConversionCount++;
    }
  }
  return converted;
}

function freezeGeometryDescriptor(geometry) {
  if (!defined(geometry)) {
    return geometry;
  }
  const morphTargets = geometry.morphTargets;
  for (let i = 0; i < morphTargets.length; i++) {
    Object.freeze(morphTargets[i]);
  }
  Object.freeze(morphTargets);
  return Object.freeze(geometry);
}

/**
 * Builds geometry info from a ModelRuntimePrimitive's render resources.
 * Callers should use {@link extractPrimitiveGeometry}, which memoizes this
 * conversion against source identity and revision state.
 *
 * @param {ModelRuntimePrimitive} runtimePrimitive
 * @returns {ModelPrimitiveGeometry|null} Geometry descriptor, or null if no position data
 */
function buildPrimitiveGeometry(runtimePrimitive, source, gltfPrim) {
  // 2026-04-30 — `runtimePrimitive.renderResources` is never assigned
  // anywhere in the codebase (a `PrimitiveRenderResources` is built in
  // `ModelSceneGraph.js:256` but stored on the parent's
  // `nodeRenderResources.primitiveRenderResources[j]`, NOT mirrored back
  // onto the runtime primitive). The original WebGPU model code assumed
  // the slot existed, so this function unconditionally returned null —
  // breaking ALL model rendering on WebGPU (silent: no errors, no
  // command list entries, just an empty `cache.primitives`).
  //
  // Fallback path: read directly from `runtimePrimitive.primitive`
  // (the underlying `ModelComponents.Primitive`), whose `.attributes`
  // and `.indices` carry the same shape downstream code expects (each
  // attribute has `.semantic`, `.typedArray`, `.buffer`,
  // `.componentDatatype`, etc.). This pairs with the
  // `loadTypedArrayForWebGPU` retention added to `GltfLoader.js`
  // (2026-04-30) so the typed arrays are still present when this
  // function runs on WebGPU.
  if (!defined(source)) {
    return null;
  }

  const attrs = source.attributes || source._attributes || [];
  const result = {
    // Typed arrays for each attribute (null if not present)
    positionData: null,
    normalData: null,
    tangentData: null,
    texCoord0Data: null,
    texCoord1Data: null,
    color0Data: null,
    joints0Data: null,
    weights0Data: null,
    // _FEATURE_ID_0 vertex attribute (b3dm `_BATCHID` is renamed to
    // `_FEATURE_ID_0` by the loader). When the primitive carries a
    // FeatureIdAttribute selection, the WebGPU model renderer uploads
    // this typed array as a per-vertex f32 attribute and the FS uses
    // it to index the batch / feature-pick textures. Audit B.2 (Batch
    // 130) — without this the per-feature pick + batch styling paths
    // were stuck on the texture-only branch, which b3dm tilesets never
    // hit (they encode IDs as a vertex attribute, not a texture).
    featureId0Data: null,
    featureId0SetIndex: -1,

    // Metadata
    vertexCount: 0,
    hasNormals: false,
    hasTangents: false,
    hasTexCoord0: false,
    hasTexCoord1: false,
    hasColor0: false,
    hasJoints: false,
    hasFeatureId0: false,
    hasMetadata: false,
    hasPropertyTables: false,
    hasPropertyTextures: false,

    // Renderer-only annotations use neutral values on the immutable base.
    featureId0Synthesized: false,
    metadataData: null,
    metadataClassHash: 0,
    metadataWGSL: null,
    metadataMatTransport: false,
    propertyTableLayout: null,
    propertyTextureLayout: null,

    // Color component type (for proper conversion)
    color0ComponentType: null, // "FLOAT", "UNSIGNED_BYTE", "UNSIGNED_SHORT"
    color0Normalized: false,

    // Index data
    indexData: null,
    indexCount: 0,
    indexType: null, // "UNSIGNED_SHORT" or "UNSIGNED_INT"

    // Byte width of the original glTF index accessor (1, 2 or 4), recorded
    // because `indexType` cannot express it: WebGPU has no uint8 index format,
    // so an UNSIGNED_BYTE accessor is upcast to Uint16Array below and its type
    // is reported as "UNSIGNED_SHORT". That upcast turns the uint8
    // primitive-restart sentinel 0xFF into the ordinary index 0x00FF. Repairing
    // it is the renderer's decision — it applies only to the modes
    // `KHR_mesh_primitive_restart` permits — so the extractor records the fact
    // and stays backend-agnostic.
    indexSourceComponentBytes: 0,

    // GLTF-POINTS-MODE — the glTF primitive draw mode (`PrimitiveType` /
    // WebGL enum: POINTS=0, ..., TRIANGLES=4). WebGL consumes it via
    // `PrimitiveRenderResources.primitiveType` → `DrawCommand.primitiveType`;
    // the WebGPU model renderer maps it to a GPUPrimitiveTopology so
    // mode-0 POINTS primitives build point-list pipelines instead of the
    // hardcoded triangle-list. undefined (→ triangles) when the source
    // doesn't carry it — note POINTS is 0, so use defined() not truthiness.
    primitiveType: defined(source.primitiveType)
      ? source.primitiveType
      : gltfPrim?.primitiveType,

    // Attribute count info
    positionComponentCount: 3,
    normalComponentCount: 3,
    tangentComponentCount: 4,
    texCoord0ComponentCount: 2,
    color0ComponentCount: 4,
  };

  // Extract attributes by semantic
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    const semantic = attr.semantic || attr.name || "";
    const data = attr.typedArray || attr.buffer;

    if (!defined(data)) {
      continue;
    }

    switch (semantic) {
      case AttributeSemantic.POSITION:
        result.positionData = convertAttributeToFloat32(data, attr, 3, false);
        // Vertex count derives from the dequantized length so it stays
        // correct even when the raw source is interleaved/strided.
        result.vertexCount = Math.floor(result.positionData.length / 3);
        break;
      case AttributeSemantic.NORMAL:
        result.normalData = convertAttributeToFloat32(data, attr, 3, false);
        result.hasNormals = true;
        break;
      case AttributeSemantic.TANGENT:
        result.tangentData = convertAttributeToFloat32(data, attr, 4, false);
        result.hasTangents = true;
        break;
      case AttributeSemantic.TEXCOORD_0:
      case "TEXCOORD":
        result.texCoord0Data = convertAttributeToFloat32(data, attr, 2, false);
        result.hasTexCoord0 = true;
        break;
      case AttributeSemantic.TEXCOORD_1:
        result.texCoord1Data = convertAttributeToFloat32(data, attr, 2, false);
        result.hasTexCoord1 = true;
        break;
      case AttributeSemantic.COLOR_0:
      case "COLOR": {
        const colorComponents = defined(attr.componentsPerAttribute)
          ? attr.componentsPerAttribute
          : 4;
        result.color0ComponentCount = colorComponents;
        if (
          defined(attr.quantization) ||
          (defined(attr.byteStride) && attr.byteStride > 0) ||
          (defined(attr.byteOffset) && attr.byteOffset > 0)
        ) {
          result.color0Data = convertAttributeToFloat32(
            data,
            attr,
            colorComponents,
            false,
          );
          result.color0ComponentType = "FLOAT";
          result.color0Normalized = false;
        } else {
          result.color0Data = data;
          result.color0ComponentType = getComponentTypeName(data);
          result.color0Normalized = attr.normalized === true;
        }
        result.hasColor0 = true;
        break;
      }
      // Cesium's `ModelComponents` stores skinning semantics in their bare
      // `VertexAttributeSemantic` form (`"JOINTS"` / `"WEIGHTS"` with a
      // separate `setIndex`), NOT the combined `"JOINTS_0"` string — the
      // same convention that makes POSITION/NORMAL and the `"TEXCOORD"` /
      // `"COLOR"` aliases above match. Without the bare-form cases the
      // joint/weight buffers were never extracted, so `hasJoints` stayed
      // false, `FLAG_HAS_SKINNING` was never set, and every skinned model
      // rendered frozen in its rest pose on WebGPU (WebGL was unaffected —
      // it uses the GltfLoader vertex-buffer path, not this extractor).
      case AttributeSemantic.JOINTS_0:
      case "JOINTS":
        result.joints0Data = data;
        result.hasJoints = true;
        break;
      case AttributeSemantic.WEIGHTS_0:
      case "WEIGHTS":
        result.weights0Data = convertAttributeToFloat32(data, attr, 4, false);
        break;
      case AttributeSemantic._FEATURE_ID_0:
      case "_FEATURE_ID":
        // The loader stores b3dm's `_BATCHID` as `_FEATURE_ID_0`. Cast
        // to f32 so the FS can read it as a flat varying without an
        // explicit integer-attribute pipeline path.
        result.featureId0Data = convertAttributeToFloat32(data, attr, 1, false);
        result.featureId0SetIndex = Number.isInteger(attr.setIndex)
          ? attr.setIndex
          : semantic === "_FEATURE_ID_0"
            ? 0
            : -1;
        result.hasFeatureId0 = true;
        break;
    }
  }

  // Position is required
  if (!defined(result.positionData) || result.vertexCount === 0) {
    return null;
  }

  // Extract morph target data from the glTF primitive
  result.morphTargets = [];
  result.morphTargetCount = 0;
  const prim = gltfPrim;
  if (defined(prim) && defined(prim.morphTargets)) {
    const targets = prim.morphTargets;
    for (let t = 0; t < targets.length; t++) {
      const target = targets[t];
      const targetAttrs = target.attributes || [];
      const morphTarget = {
        positionData: null,
        normalData: null,
        tangentData: null,
      };
      for (let a = 0; a < targetAttrs.length; a++) {
        const tAttr = targetAttrs[a];
        const tSemantic = tAttr.semantic || tAttr.name || "";
        const tData = tAttr.typedArray || tAttr.buffer;
        if (!defined(tData)) {
          continue;
        }
        // Morph target deltas also honor KHR_mesh_quantization when the
        // source accessor carries quantization metadata; otherwise the
        // deltas reconstruct exaggerated (scaled-up integer) values.
        if (tSemantic === "POSITION") {
          morphTarget.positionData = convertAttributeToFloat32(
            tData,
            tAttr,
            3,
            true,
          );
        } else if (tSemantic === "NORMAL") {
          morphTarget.normalData = convertAttributeToFloat32(
            tData,
            tAttr,
            3,
            true,
          );
        } else if (tSemantic === "TANGENT") {
          // glTF morph TANGENT deltas are VEC3 — the .w handedness is not
          // morphed — so extract 3 components, matching getMorphedTangent.
          // Otherwise a normal-mapped morphed mesh keeps its rest-pose tangent
          // frame and the tangent-space normal drifts as the mesh deforms.
          morphTarget.tangentData = convertAttributeToFloat32(
            tData,
            tAttr,
            3,
            true,
          );
        }
      }
      if (defined(morphTarget.positionData)) {
        result.morphTargets.push(morphTarget);
      }
    }
    result.morphTargetCount = result.morphTargets.length;
  }

  // Extract index data — same fallback as attributes above.
  const indices = source.indices;
  if (defined(indices)) {
    let idxData = indices.typedArray || indices.buffer;
    if (defined(idxData)) {
      // glTF allows UNSIGNED_BYTE indices (componentType 5121), but WebGPU's
      // `IndexFormat` accepts only "uint16" and "uint32" — there is no uint8
      // path. Upcast Uint8Array to Uint16Array at extract time so the cache
      // build site (`primCache.indexBuffer`) sizes the GPU buffer at 2 bytes
      // per index rather than 1. Without the upcast the buffer is sized for
      // `idxData.byteLength` (equal to the index count) padded to a multiple of
      // 4, while the draw command tags the format as uint16 and walks 2 bytes
      // per index, overflowing the buffer on the first draw call.
      //
      // Record the original accessor width before the upcast erases it.
      // `indexType` below can only report "UNSIGNED_SHORT" or "UNSIGNED_INT",
      // so without it the restart-sentinel repair downstream cannot tell that a
      // 0x00FF used to be a 0xFF restart.
      result.indexSourceComponentBytes = idxData.BYTES_PER_ELEMENT;
      if (idxData instanceof Uint8Array) {
        const upcast = new Uint16Array(idxData.length);
        for (let i = 0; i < idxData.length; i++) {
          upcast[i] = idxData[i];
        }
        idxData = upcast;
        primitiveGeometryCacheDiagnostics.uint8IndexUpcastCount++;
      }
      result.indexData = idxData;
      result.indexCount = idxData.length;
      result.indexType =
        idxData instanceof Uint32Array ? "UNSIGNED_INT" : "UNSIGNED_SHORT";
    }
  }

  const outlineAttr =
    gltfPrim?.outlineCoordinates ?? source?.outlineCoordinates;
  const outlineData = outlineAttr?.typedArray;
  result.outlineCoordinates =
    outlineData instanceof Float32Array ? outlineData : null;

  return result;
}

/**
 * Returns a cached immutable base descriptor for a runtime primitive.
 * Validation is allocation-free on cache hits and observes the identities,
 * revisions, conversion metadata, morph sources, and index source that affect
 * the extracted result. Weak keys allow dead model scene graphs to be
 * collected without an explicit cache teardown.
 *
 * @param {ModelRuntimePrimitive} runtimePrimitive
 * @returns {ModelPrimitiveGeometry|null}
 */
function extractPrimitiveGeometry(runtimePrimitive) {
  if (!defined(runtimePrimitive)) {
    return null;
  }

  const gltfPrimitive =
    runtimePrimitive.primitive || runtimePrimitive._primitive;
  const renderResources =
    runtimePrimitive.renderResources || runtimePrimitive._renderResources;
  const source = defined(renderResources) ? renderResources : gltfPrimitive;

  if (
    (typeof runtimePrimitive !== "object" || runtimePrimitive === null) &&
    typeof runtimePrimitive !== "function"
  ) {
    primitiveGeometryCacheDiagnostics.missCount++;
    primitiveGeometryCacheDiagnostics.descriptorBuildCount++;
    return freezeGeometryDescriptor(
      buildPrimitiveGeometry(runtimePrimitive, source, gltfPrimitive),
    );
  }

  const cached = primitiveGeometryCache.get(runtimePrimitive);
  if (
    defined(cached) &&
    geometrySignatureMatches(
      cached.signature,
      runtimePrimitive,
      source,
      gltfPrimitive,
    )
  ) {
    primitiveGeometryCacheDiagnostics.hitCount++;
    return cached.geometry;
  }

  if (defined(cached)) {
    primitiveGeometryCacheDiagnostics.invalidationCount++;
  }
  primitiveGeometryCacheDiagnostics.missCount++;
  primitiveGeometryCacheDiagnostics.descriptorBuildCount++;

  const signature = captureGeometrySignature(
    runtimePrimitive,
    source,
    gltfPrimitive,
  );
  const geometry = freezeGeometryDescriptor(
    buildPrimitiveGeometry(runtimePrimitive, source, gltfPrimitive),
  );
  primitiveGeometryCache.set(runtimePrimitive, { signature, geometry });
  return geometry;
}

/**
 * Creates a mutable renderer view over an immutable cached base. This is a
 * shallow, once-per-source-generation copy: typed arrays and frozen morph
 * descriptors remain shared, while renderer annotations can be replaced.
 *
 * @param {ModelPrimitiveGeometry} baseGeometry
 * @returns {ModelPrimitiveGeometry}
 */
function createPrimitiveGeometryView(baseGeometry) {
  return { ...baseGeometry };
}

/**
 * Clears fields that WebGPUModelRenderer may annotate or synthesize. Reusing
 * the same view avoids a per-frame descriptor copy while ensuring late
 * metadata and implicit feature-ID decisions never contaminate the base.
 *
 * @param {ModelPrimitiveGeometry} view
 * @param {ModelPrimitiveGeometry} baseGeometry
 * @returns {ModelPrimitiveGeometry}
 */
function resetPrimitiveGeometryView(view, baseGeometry) {
  view.indexData = baseGeometry.indexData;
  view.indexCount = baseGeometry.indexCount;
  view.indexType = baseGeometry.indexType;
  // Restored with the rest of the index tuple, so a renderer that rewrites the
  // view's index list — LINE_LOOP closure, TRIANGLE_FAN expansion, restart
  // repair, non-indexed synthesis — can never leave the view claiming a source
  // width that no longer describes `view.indexData`.
  view.indexSourceComponentBytes = baseGeometry.indexSourceComponentBytes;
  view.featureId0Data = baseGeometry.featureId0Data;
  view.featureId0SetIndex = baseGeometry.featureId0SetIndex;
  view.hasFeatureId0 = baseGeometry.hasFeatureId0;
  view.featureId0Synthesized = false;
  view.metadataData = null;
  view.metadataClassHash = 0;
  view.metadataWGSL = null;
  view.metadataMatTransport = false;
  view.hasMetadata = false;
  view.propertyTableLayout = null;
  view.propertyTextureLayout = null;
  view.hasPropertyTables = false;
  view.hasPropertyTextures = false;
  return view;
}

function getPrimitiveGeometryCacheDiagnostics() {
  return Object.freeze({ ...primitiveGeometryCacheDiagnostics });
}

function resetPrimitiveGeometryCacheForSpecs() {
  primitiveGeometryCache = new WeakMap();
  for (const key in primitiveGeometryCacheDiagnostics) {
    if (Object.hasOwn(primitiveGeometryCacheDiagnostics, key)) {
      primitiveGeometryCacheDiagnostics[key] = 0;
    }
  }
}

export {
  extractPrimitiveGeometry,
  createPrimitiveGeometryView,
  resetPrimitiveGeometryView,
  getPrimitiveGeometryCacheDiagnostics,
  resetPrimitiveGeometryCacheForSpecs,
  bumpGeometryRevision,
  normalizeColorData,
  ensureFloat32,
  AttributeSemantic,
};
export default {
  extractPrimitiveGeometry,
  createPrimitiveGeometryView,
  resetPrimitiveGeometryView,
  getPrimitiveGeometryCacheDiagnostics,
  normalizeColorData,
  AttributeSemantic,
};
