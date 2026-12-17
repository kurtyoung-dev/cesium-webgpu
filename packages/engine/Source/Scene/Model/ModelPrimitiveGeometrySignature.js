import { defined } from "@cesium/core";
/**
 * Cache-validation signatures for {@link ModelPrimitiveGeometry}: the
 * geometry revision tokens loaders stamp, and the capture and comparison of
 * the fields a cached geometry descriptor was built from.
 *
 * @private
 * @module ModelPrimitiveGeometrySignature
 */

const EMPTY_ARRAY = Object.freeze([]);

function getGeometryRevision(value) {
  if (!defined(value)) {
    return undefined;
  }
  return (
    value._webgpuGeometryRevision ??
    value._geometryRevision ??
    value.geometryRevision ??
    value._webgpuGeneration ??
    value._generation ??
    value.generation
  );
}

/**
 * Stamps the loader-owned monotonic geometry revision token.
 *
 * Producers that replace a primitive attribute's or index accessor's typed
 * array or buffer — GltfLoader's finalize callbacks, PntsLoader's attribute
 * build, and the CESIUM_primitive_outline post-process in PrimitiveLoadPlan —
 * call this after the mutation, so the positive-path validation in
 * {@link geometrySignatureMatches} can short-circuit the deep per-field walk
 * when nothing has mutated since the signature was captured.
 *
 * The stamped field name (`_webgpuGeometryRevision`) is centralized here so it
 * can never drift from the {@link getGeometryRevision} probe chain, which reads
 * it first. Monotonic per-object increment (never resets) so equality with a
 * captured value proves "no mutation since capture" without an ABA hazard.
 *
 * @param {object} [target] attribute / indices / accessor source object
 * @private
 */
function bumpGeometryRevision(target) {
  if (!defined(target)) {
    return;
  }
  target._webgpuGeometryRevision = (target._webgpuGeometryRevision ?? 0) + 1;
}

function getAttributeData(attribute) {
  return attribute?.typedArray || attribute?.buffer;
}

function getSourceAttributes(source) {
  return source?.attributes || source?._attributes || EMPTY_ARRAY;
}

function getMorphTargets(primitive) {
  return primitive?.morphTargets || EMPTY_ARRAY;
}

function getTargetAttributes(target) {
  return target?.attributes || EMPTY_ARRAY;
}

function vectorComponent(vector, index) {
  if (!defined(vector)) {
    return undefined;
  }
  if (Array.isArray(vector) || ArrayBuffer.isView(vector)) {
    return vector[index];
  }
  switch (index) {
    case 0:
      return vector.x;
    case 1:
      return vector.y;
    case 2:
      return vector.z;
    case 3:
      return vector.w;
    default:
      return undefined;
  }
}

function captureAttributeSignature(attribute) {
  const data = getAttributeData(attribute);
  const quantization = attribute?.quantization;
  const offset = quantization?.quantizedVolumeOffset;
  const step = quantization?.quantizedVolumeStepSize;
  return {
    attribute,
    attributeRevision: getGeometryRevision(attribute),
    data,
    dataRevision: getGeometryRevision(data),
    semantic: attribute?.semantic,
    name: attribute?.name,
    setIndex: attribute?.setIndex,
    componentDatatype: attribute?.componentDatatype,
    componentsPerAttribute: attribute?.componentsPerAttribute,
    normalized: attribute?.normalized,
    count: attribute?.count,
    byteOffset: attribute?.byteOffset,
    byteStride: attribute?.byteStride,
    quantization,
    quantizationRevision: getGeometryRevision(quantization),
    octEncoded: quantization?.octEncoded,
    octEncodedZXY: quantization?.octEncodedZXY,
    normalizationRange: quantization?.normalizationRange,
    offset,
    offsetRevision: getGeometryRevision(offset),
    offset0: vectorComponent(offset, 0),
    offset1: vectorComponent(offset, 1),
    offset2: vectorComponent(offset, 2),
    offset3: vectorComponent(offset, 3),
    step,
    stepRevision: getGeometryRevision(step),
    step0: vectorComponent(step, 0),
    step1: vectorComponent(step, 1),
    step2: vectorComponent(step, 2),
    step3: vectorComponent(step, 3),
  };
}

function attributeSignatureMatches(signature, attribute) {
  const data = getAttributeData(attribute);
  const quantization = attribute?.quantization;
  if (
    signature.attribute !== attribute ||
    signature.attributeRevision !== getGeometryRevision(attribute) ||
    signature.data !== data ||
    signature.dataRevision !== getGeometryRevision(data) ||
    signature.semantic !== attribute?.semantic ||
    signature.name !== attribute?.name ||
    signature.setIndex !== attribute?.setIndex ||
    signature.componentDatatype !== attribute?.componentDatatype ||
    signature.componentsPerAttribute !== attribute?.componentsPerAttribute ||
    signature.normalized !== attribute?.normalized ||
    signature.count !== attribute?.count ||
    signature.byteOffset !== attribute?.byteOffset ||
    signature.byteStride !== attribute?.byteStride ||
    signature.quantization !== quantization ||
    signature.quantizationRevision !== getGeometryRevision(quantization)
  ) {
    return false;
  }
  if (!defined(quantization)) {
    return true;
  }
  if (
    signature.octEncoded !== quantization.octEncoded ||
    signature.octEncodedZXY !== quantization.octEncodedZXY ||
    signature.normalizationRange !== quantization.normalizationRange
  ) {
    return false;
  }

  const offset = quantization.quantizedVolumeOffset;
  const step = quantization.quantizedVolumeStepSize;
  return (
    signature.offset === offset &&
    signature.offsetRevision === getGeometryRevision(offset) &&
    signature.offset0 === vectorComponent(offset, 0) &&
    signature.offset1 === vectorComponent(offset, 1) &&
    signature.offset2 === vectorComponent(offset, 2) &&
    signature.offset3 === vectorComponent(offset, 3) &&
    signature.step === step &&
    signature.stepRevision === getGeometryRevision(step) &&
    signature.step0 === vectorComponent(step, 0) &&
    signature.step1 === vectorComponent(step, 1) &&
    signature.step2 === vectorComponent(step, 2) &&
    signature.step3 === vectorComponent(step, 3)
  );
}

function captureGeometrySignature(runtimePrimitive, source, gltfPrimitive) {
  const attributes = getSourceAttributes(source);
  const attributeSignatures = new Array(attributes.length);
  for (let i = 0; i < attributes.length; i++) {
    attributeSignatures[i] = captureAttributeSignature(attributes[i]);
  }

  const indices = source?.indices;
  const indexData = indices?.typedArray || indices?.buffer;
  const morphTargets = getMorphTargets(gltfPrimitive);
  const morphTargetSignatures = new Array(morphTargets.length);
  for (let i = 0; i < morphTargets.length; i++) {
    const target = morphTargets[i];
    const targetAttributes = getTargetAttributes(target);
    const targetAttributeSignatures = new Array(targetAttributes.length);
    for (let j = 0; j < targetAttributes.length; j++) {
      targetAttributeSignatures[j] = captureAttributeSignature(
        targetAttributes[j],
      );
    }
    morphTargetSignatures[i] = {
      target,
      targetRevision: getGeometryRevision(target),
      attributes: targetAttributes,
      attributeSignatures: targetAttributeSignatures,
    };
  }

  return {
    runtimeRevision: getGeometryRevision(runtimePrimitive),
    source,
    sourceRevision: getGeometryRevision(source),
    gltfPrimitive,
    gltfPrimitiveRevision: getGeometryRevision(gltfPrimitive),
    attributes,
    attributeSignatures,
    indices,
    indicesRevision: getGeometryRevision(indices),
    indexData,
    indexDataRevision: getGeometryRevision(indexData),
    outlineAttr:
      gltfPrimitive?.outlineCoordinates ?? source?.outlineCoordinates,
    outlineData: (
      gltfPrimitive?.outlineCoordinates ?? source?.outlineCoordinates
    )?.typedArray,
    outlineRevision: getGeometryRevision(
      gltfPrimitive?.outlineCoordinates ?? source?.outlineCoordinates,
    ),
    primitiveType: source?.primitiveType,
    fallbackPrimitiveType: gltfPrimitive?.primitiveType,
    morphTargets,
    morphTargetSignatures,
  };
}

/**
 * Positive-path revision check for one attribute signature.
 *
 * A hit requires the loader to have stamped a defined revision, and the
 * attribute and its data (typed array or buffer) to still hold the captured
 * identity. An absent revision means an uninstrumented producer, so this
 * returns false and the caller falls back to the deep field walk.
 * @private
 */
function attributeRevisionMatches(signature, attribute) {
  const revision = getGeometryRevision(attribute);
  return (
    defined(revision) &&
    signature.attribute === attribute &&
    signature.attributeRevision === revision &&
    signature.data === getAttributeData(attribute)
  );
}

/**
 * The deep per-field signature walk over attributes, indices and morph targets.
 *
 * Correct for every producer, instrumented or not; this is the
 * O(attributes × fields) fallback and the debug cross-check oracle. Assumes the
 * caller already validated the top-level identities and the attributes-array
 * identity and length.
 * @private
 */
function geometryDeepWalkMatches(signature, source, gltfPrimitive, attributes) {
  for (let i = 0; i < attributes.length; i++) {
    if (
      !attributeSignatureMatches(
        signature.attributeSignatures[i],
        attributes[i],
      )
    ) {
      return false;
    }
  }

  const indices = source?.indices;
  const indexData = indices?.typedArray || indices?.buffer;
  if (
    signature.indices !== indices ||
    signature.indicesRevision !== getGeometryRevision(indices) ||
    signature.indexData !== indexData ||
    signature.indexDataRevision !== getGeometryRevision(indexData)
  ) {
    return false;
  }

  const morphTargets = getMorphTargets(gltfPrimitive);
  if (
    signature.morphTargets !== morphTargets ||
    signature.morphTargetSignatures.length !== morphTargets.length
  ) {
    return false;
  }
  for (let i = 0; i < morphTargets.length; i++) {
    const target = morphTargets[i];
    const targetSignature = signature.morphTargetSignatures[i];
    const targetAttributes = getTargetAttributes(target);
    if (
      targetSignature.target !== target ||
      targetSignature.targetRevision !== getGeometryRevision(target) ||
      targetSignature.attributes !== targetAttributes ||
      targetSignature.attributeSignatures.length !== targetAttributes.length
    ) {
      return false;
    }
    for (let j = 0; j < targetAttributes.length; j++) {
      if (
        !attributeSignatureMatches(
          targetSignature.attributeSignatures[j],
          targetAttributes[j],
        )
      ) {
        return false;
      }
    }
  }

  const currentOutline =
    gltfPrimitive?.outlineCoordinates ?? source?.outlineCoordinates;
  if (
    signature.outlineAttr !== currentOutline ||
    signature.outlineData !== currentOutline?.typedArray ||
    signature.outlineRevision !== getGeometryRevision(currentOutline)
  ) {
    return false;
  }

  return true;
}

/**
 * The O(objects) positive-path fast path.
 *
 * Returns true only when every attribute — base and morph — and the index
 * accessor carry a defined, unchanged loader-owned revision token, and every
 * captured object identity still holds. That implies the deep field walk would
 * also match, so the per-field and per-quantization-component comparisons are
 * skipped. It returns false the instant any token is absent or any identity or
 * revision differs, so an uninstrumented producer or a genuine mutation always
 * falls through to the walk. Assumes the caller already validated the top-level
 * identities and the attributes-array identity and length.
 * @private
 */
function geometryRevisionFastPathMatches(
  signature,
  source,
  gltfPrimitive,
  attributes,
) {
  for (let i = 0; i < attributes.length; i++) {
    if (
      !attributeRevisionMatches(signature.attributeSignatures[i], attributes[i])
    ) {
      return false;
    }
  }

  const indices = source?.indices;
  if (signature.indices !== indices) {
    return false;
  }
  if (defined(indices)) {
    const indicesRevision = getGeometryRevision(indices);
    if (
      !defined(indicesRevision) ||
      signature.indicesRevision !== indicesRevision ||
      signature.indexData !== (indices.typedArray || indices.buffer)
    ) {
      return false;
    }
  } else if (defined(signature.indexData)) {
    return false;
  }

  const morphTargets = getMorphTargets(gltfPrimitive);
  if (
    signature.morphTargets !== morphTargets ||
    signature.morphTargetSignatures.length !== morphTargets.length
  ) {
    return false;
  }
  for (let i = 0; i < morphTargets.length; i++) {
    const target = morphTargets[i];
    const targetSignature = signature.morphTargetSignatures[i];
    const targetAttributes = getTargetAttributes(target);
    // The MorphTarget wrapper is never re-stamped (only its attributes'
    // typed arrays mutate), so its identity + its attributes' revisions are
    // the invalidation tokens; targetRevision equality stays permissive.
    if (
      targetSignature.target !== target ||
      targetSignature.targetRevision !== getGeometryRevision(target) ||
      targetSignature.attributes !== targetAttributes ||
      targetSignature.attributeSignatures.length !== targetAttributes.length
    ) {
      return false;
    }
    for (let j = 0; j < targetAttributes.length; j++) {
      if (
        !attributeRevisionMatches(
          targetSignature.attributeSignatures[j],
          targetAttributes[j],
        )
      ) {
        return false;
      }
    }
  }

  const currentOutline =
    gltfPrimitive?.outlineCoordinates ?? source?.outlineCoordinates;
  if (
    signature.outlineAttr !== currentOutline ||
    signature.outlineData !== currentOutline?.typedArray ||
    signature.outlineRevision !== getGeometryRevision(currentOutline)
  ) {
    return false;
  }

  return true;
}

export {
  bumpGeometryRevision,
  captureGeometrySignature,
  geometryDeepWalkMatches,
  geometryRevisionFastPathMatches,
  getGeometryRevision,
  getSourceAttributes,
};
export default Object.freeze({
  bumpGeometryRevision,
  captureGeometrySignature,
  geometryDeepWalkMatches,
  geometryRevisionFastPathMatches,
  getGeometryRevision,
  getSourceAttributes,
});
