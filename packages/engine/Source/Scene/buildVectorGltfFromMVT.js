// @ts-check

import {
  Cartesian2,
  Cartesian3,
  ComponentDatatype,
  PolygonPipeline,
  PrimitiveType,
  Rectangle,
  WebGLConstants,
  defined,
  oneTimeWarning,
} from "@cesium/core";
import WebMercatorTilingScheme from "../Core/WebMercatorTilingScheme.js";
import {
  buildGlb,
  buildStructuralMetadata,
  concatChunks,
  getOrAssignAutoFeatureId,
  groupPolygonRings,
} from "./buildVectorGltfMetadataHelpers.js";
import { getSharedWasmMvtBridge } from "./decodeMVT.js";
import { isCesiumWasmAccelerationEnabled } from "./WasmLoader.js";
import MetadataType from "./MetadataType.js";

/** @import { TypedArray } from "@cesium/core"; */

/** @ignore */
const DEFAULT_HEIGHT = 0;

const scratchWorld = new Cartesian3();
const scratchLocal = new Cartesian3();
const tilingScheme = new WebMercatorTilingScheme();

/**
 * @typedef {object} VectorTilePoint
 * @property {number} x Tile-local x (0–extent)
 * @property {number} y Tile-local y (0–extent)
 * @ignore
 */

/**
 * @typedef {object} VectorTileFeature
 * @property {"Point"|"LineString"|"Polygon"|"Unknown"} type
 * @property {Array<VectorTilePoint>|Array<Array<VectorTilePoint>>} geometry
 * @property {object} [properties]
 * @ignore
 */

/**
 * @typedef {object} VectorTileLayer
 * @property {string} [name]
 * @property {number} extent
 * @property {VectorTileFeature[]} features
 * @ignore
 */

/**
 * @typedef {object} DecodedVectorTile
 * @property {VectorTileLayer[]} layers
 * @ignore
 */

/**
 * @typedef {object} PolygonRingGroup
 * @property {Array.<VectorTilePoint>} outerRing
 * @property {Array.<Array.<VectorTilePoint>>} holes
 * @ignore
 */

/**
 * @typedef {object} BuildVectorGltfOptions
 * @property {string} [featureIdProperty] MVT property name to use as feature ID.
 * @ignore
 */

/**
 * Build a vector glTF payload from decoded tile-local vector geometry.
 * Each MVT layer produces a separate glTF node (named after the layer),
 * enabling layer-specific styling in the future.
 *
 * @param {DecodedVectorTile} decoded
 * @param {{tileX:number, tileY:number, tileZ:number}} tileCoordinates
 * @param {BuildVectorGltfOptions} [options]
 * @returns {Uint8Array|undefined}
 *
 * @ignore
 */
function buildVectorGltfFromMVT(decoded, tileCoordinates, options) {
  const tileX = tileCoordinates.tileX;
  const tileY = tileCoordinates.tileY;
  const tileZ = tileCoordinates.tileZ;
  const featureIdProperty = options?.featureIdProperty;

  const tileRect = tilingScheme.tileXYToRectangle(tileX, tileY, tileZ);
  const tileCenter = Rectangle.center(tileRect);
  const origin = Cartesian3.fromRadians(
    tileCenter.longitude,
    tileCenter.latitude,
    0,
  );
  // Maximum value of a Uint32; used as sentinel for null feature IDs and primitive restart indices.
  const MAX_INT_U32 = 0xffffffff;
  const nullFeatureId = MAX_INT_U32;
  const primitiveRestartIndex = MAX_INT_U32;
  // Maps a property value (or auto-increment key) to a compact integer feature ID.
  const featureIdLookup = new Map();

  // Maps featureId -> properties object (first-seen wins for ID collisions).
  /** @type {Map<number, Object.<string, *>>} */
  const featureProperties = new Map();

  /** @type {object[]} */
  const bufferViews = [];
  /** @type {object[]} */
  const accessors = [];
  /** @type {Uint8Array[]} */
  const chunks = [];
  let byteLength = 0;

  function addPadding() {
    const padding = (4 - (byteLength % 4)) % 4;
    if (padding > 0) {
      chunks.push(new Uint8Array(padding));
      byteLength += padding;
    }
  }

  /**
   * @param {TypedArray} typedArray
   * @param {number} target
   * @returns {number}
   */
  function addBufferView(typedArray, target) {
    addPadding();
    const byteOffset = byteLength;
    chunks.push(
      new Uint8Array(
        typedArray.buffer,
        typedArray.byteOffset,
        typedArray.byteLength,
      ),
    );
    byteLength += typedArray.byteLength;
    const bufferViewIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: byteOffset,
      byteLength: typedArray.byteLength,
      target: target,
    });
    return bufferViewIndex;
  }

  /**
   * @param {TypedArray} typedArray
   * @param {object} options
   * @param {string} options.type
   * @param {number} options.componentType
   * @param {number} options.target
   * @param {number[]} [options.min]
   * @param {number[]} [options.max]
   * @returns {number}
   */
  function addAccessor(typedArray, options) {
    const bufferView = addBufferView(typedArray, options.target);
    const componentCount = /** @type {*} */ (MetadataType).getComponentCount(
      options.type,
    );
    const accessor = /** @type {*} */ ({
      bufferView: bufferView,
      byteOffset: 0,
      componentType: options.componentType,
      count: typedArray.length / componentCount,
      type: options.type,
    });
    if (defined(options.min)) {
      accessor.min = options.min;
    }
    if (defined(options.max)) {
      accessor.max = options.max;
    }
    const accessorIndex = accessors.length;
    accessors.push(accessor);
    return accessorIndex;
  }

  /**
   * @param {Float32Array} positions
   * @returns {{min:number[],max:number[]}}
   */
  function computeMinMax(positions) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i];
      const y = positions[i + 1];
      const z = positions[i + 2];
      if (x < minX) {
        minX = x;
      }
      if (y < minY) {
        minY = y;
      }
      if (z < minZ) {
        minZ = z;
      }
      if (x > maxX) {
        maxX = x;
      }
      if (y > maxY) {
        maxY = y;
      }
      if (z > maxZ) {
        maxZ = z;
      }
    }

    return {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    };
  }

  /**
   * @param {*} attributes
   * @param {*} extensions
   * @param {number[]} featureIdValues
   */
  function addFeatureIdsToPrimitive(attributes, extensions, featureIdValues) {
    if (featureIdValues.length === 0) {
      return;
    }
    const featureIds = new Uint32Array(featureIdValues);
    const featureAccessor = addAccessor(featureIds, {
      type: "SCALAR",
      componentType: ComponentDatatype.UNSIGNED_INT,
      target: WebGLConstants.ARRAY_BUFFER,
    });
    attributes._FEATURE_ID_0 = featureAccessor;
    /** @type {*} */
    const featureIdDef = {
      featureCount: featureIdLookup.size,
      nullFeatureId: nullFeatureId,
      attribute: 0,
    };
    if (featureProperties.size > 0) {
      featureIdDef.propertyTable = 0;
    }
    extensions.EXT_mesh_features = {
      featureIds: [featureIdDef],
    };
  }

  /**
   * Adds a raw buffer view for metadata (no accessor target).
   * @param {Uint8Array} bytes
   * @param {number} [alignment=4] Required byte alignment (e.g., 8 for Float64).
   * @returns {number} bufferView index
   */
  function addMetadataBufferView(bytes, alignment) {
    alignment = alignment ?? 4;
    // Align to the required boundary.
    const pad = (alignment - (byteLength % alignment)) % alignment;
    if (pad > 0) {
      chunks.push(new Uint8Array(pad));
      byteLength += pad;
    }
    const byteOffset = byteLength;
    chunks.push(bytes);
    byteLength += bytes.byteLength;
    const bufferViewIndex = bufferViews.length;
    bufferViews.push({
      buffer: 0,
      byteOffset: byteOffset,
      byteLength: bytes.byteLength,
    });
    return bufferViewIndex;
  }

  /** @type {object[]} */
  const meshes = [];
  /** @type {object[]} */
  const nodes = [];
  const translation = [origin.x, origin.y, origin.z];
  const mvtBridge = isCesiumWasmAccelerationEnabled()
    ? getSharedWasmMvtBridge()
    : undefined;

  for (const [layerIndex, layer] of decoded.layers.entries()) {
    const extent = layer.extent;

    /** @type {number[]} */
    const pointPositions = [];
    /** @type {number[]} */
    const pointFeatureIds = [];

    /** @type {number[]} */
    const linePositions = [];
    /** @type {number[]} */
    const lineFeatureIds = [];
    /** @type {number[]} */
    const lineIndices = [];
    let lineCount = 0;

    /** @type {number[]} */
    const polygonPositions = [];
    /** @type {number[]} */
    const polygonFeatureIds = [];
    /** @type {number[]} */
    const polygonIndices = [];
    /** @type {number[]} */
    const polygonAttributeOffsets = [];
    /** @type {number[]} */
    const polygonIndicesOffsets = [];
    /** @type {number[]} */
    const polygonHoleCounts = [];
    /** @type {number[]} */
    const polygonHoleOffsets = [];
    let polygonCount = 0;

    for (const feature of layer.features) {
      const currentFeatureId = defined(featureIdProperty)
        ? (mapFeatureIdFromProperty(
            feature,
            featureIdProperty,
            layerIndex,
            featureIdLookup,
          ) ?? nullFeatureId)
        : getOrAssignAutoFeatureId(feature, featureIdLookup);

      // Collect properties for the property table (first-seen wins).
      if (
        currentFeatureId !== nullFeatureId &&
        !featureProperties.has(currentFeatureId)
      ) {
        /** @type {Object.<string, *>} */
        const props = Object.assign({}, feature.properties);
        props["_layer"] = layer.name ?? "";
        featureProperties.set(currentFeatureId, props);
      }

      if (feature.type === "Point") {
        const points = /** @type {VectorTilePoint[]} */ (feature.geometry);
        for (const point of points) {
          appendTilePointAsLocalPosition(
            point,
            tileX,
            tileY,
            tileZ,
            extent,
            DEFAULT_HEIGHT,
            origin,
            pointPositions,
          );
          pointFeatureIds.push(currentFeatureId);
        }
        continue;
      }

      if (feature.type === "LineString") {
        const lines = /** @type {VectorTilePoint[][]} */ (feature.geometry);
        for (const line of lines) {
          const lineStart = linePositions.length / 3;
          for (const point of line) {
            appendTilePointAsLocalPosition(
              point,
              tileX,
              tileY,
              tileZ,
              extent,
              DEFAULT_HEIGHT,
              origin,
              linePositions,
            );
            lineFeatureIds.push(currentFeatureId);
          }

          for (let i = 0; i < line.length; i++) {
            lineIndices.push(lineStart + i);
          }
          lineIndices.push(primitiveRestartIndex);
          lineCount++;
        }
        continue;
      }

      if (feature.type === "Polygon") {
        const rawRings = /** @type {VectorTilePoint[][]} */ (feature.geometry);
        const groups = groupPolygonRings(rawRings);

        for (const group of groups) {
          const rings = [group.outerRing, ...group.holes];
          /** @type {Cartesian2[]} */
          const positions2D = [];
          /** @type {number[]} */
          const polygonPositionComponents = [];
          /** @type {number[]} */
          const holeOffsets = [];
          let vertexOffset = 0;

          for (let ringIndex = 0; ringIndex < rings.length; ringIndex++) {
            const ring = rings[ringIndex];
            if (ringIndex > 0) {
              holeOffsets.push(vertexOffset);
            }

            for (const point of ring) {
              positions2D.push(new Cartesian2(point.x, point.y));
              vertexOffset++;
            }
          }

          if (positions2D.length < 3) {
            continue;
          }

          if (defined(mvtBridge) && positions2D.length >= mvtBridge.threshold) {
            const xyPairs = new Int32Array(positions2D.length * 2);
            for (let p = 0; p < positions2D.length; p++) {
              xyPairs[p * 2] = positions2D[p].x;
              xyPairs[p * 2 + 1] = positions2D[p].y;
            }
            const rtc = mvtBridge.projectTileCoordsToRTC(
              xyPairs,
              extent,
              tileCoordinates,
              origin,
              DEFAULT_HEIGHT,
            );
            for (let k = 0; k < rtc.length; k++) {
              polygonPositionComponents.push(rtc[k]);
            }
          } else {
            for (let p = 0; p < positions2D.length; p++) {
              appendTilePointAsLocalPosition(
                positions2D[p],
                tileX,
                tileY,
                tileZ,
                extent,
                DEFAULT_HEIGHT,
                origin,
                polygonPositionComponents,
              );
            }
          }

          /** @type {number[]|Uint32Array|undefined} */
          let triangles;
          if (
            defined(mvtBridge) &&
            mvtBridge.wasmReady &&
            positions2D.length >= 8
          ) {
            const xyFlat = new Float64Array(positions2D.length * 2);
            for (let p = 0; p < positions2D.length; p++) {
              xyFlat[p * 2] = positions2D[p].x;
              xyFlat[p * 2 + 1] = positions2D[p].y;
            }
            triangles = mvtBridge.triangulatePolygon2D(
              xyFlat,
              holeOffsets.length > 0 ? holeOffsets : undefined,
            );
          } else {
            triangles = PolygonPipeline.triangulate(
              positions2D,
              holeOffsets.length > 0 ? holeOffsets : undefined,
            );
          }

          if (!defined(triangles) || triangles.length === 0) {
            oneTimeWarning(
              "buildVectorGltfFromMVT-triangulation-failed",
              "Polygon triangulation failed; skipping polygon.",
            );
            continue;
          }

          const globalVertexStart = polygonPositions.length / 3;
          const globalIndexStart = polygonIndices.length;
          polygonAttributeOffsets.push(globalVertexStart);
          polygonIndicesOffsets.push(globalIndexStart);
          polygonHoleCounts.push(holeOffsets.length);
          for (let i = 0; i < holeOffsets.length; i++) {
            polygonHoleOffsets.push(globalVertexStart + holeOffsets[i]);
          }

          for (let i = 0; i < polygonPositionComponents.length; i++) {
            polygonPositions.push(polygonPositionComponents[i]);
          }
          for (let i = 0; i < polygonPositionComponents.length / 3; i++) {
            polygonFeatureIds.push(currentFeatureId);
          }
          for (let i = 0; i < triangles.length; i++) {
            polygonIndices.push(triangles[i] + globalVertexStart);
          }
          polygonCount++;
        }
      }
    }

    // Skip layers with no geometry.
    if (
      pointPositions.length === 0 &&
      linePositions.length === 0 &&
      polygonPositions.length === 0
    ) {
      continue;
    }

    if (
      lineIndices.length > 0 &&
      lineIndices[lineIndices.length - 1] === primitiveRestartIndex
    ) {
      lineIndices.pop();
    }

    /** @type {object[]} */
    const primitives = [];

    if (pointPositions.length > 0) {
      const positions = new Float32Array(pointPositions);
      const minMax = computeMinMax(positions);

      const positionAccessor = addAccessor(positions, {
        type: "VEC3",
        componentType: ComponentDatatype.FLOAT,
        target: WebGLConstants.ARRAY_BUFFER,
        min: minMax.min,
        max: minMax.max,
      });
      const attributes = /** @type {*} */ ({
        POSITION: positionAccessor,
      });
      const extensions = /** @type {*} */ ({
        CESIUM_mesh_vector: {
          vector: true,
          count: positions.length / 3,
        },
      });
      addFeatureIdsToPrimitive(attributes, extensions, pointFeatureIds);

      primitives.push({
        mode: PrimitiveType.POINTS,
        attributes: attributes,
        extensions: extensions,
      });
    }

    if (linePositions.length > 0 && lineIndices.length > 1) {
      const positions = new Float32Array(linePositions);
      const indices = new Uint32Array(lineIndices);
      const minMax = computeMinMax(positions);

      const positionAccessor = addAccessor(positions, {
        type: "VEC3",
        componentType: ComponentDatatype.FLOAT,
        target: WebGLConstants.ARRAY_BUFFER,
        min: minMax.min,
        max: minMax.max,
      });
      const indicesAccessor = addAccessor(indices, {
        type: "SCALAR",
        componentType: ComponentDatatype.UNSIGNED_INT,
        target: WebGLConstants.ELEMENT_ARRAY_BUFFER,
      });
      const attributes = /** @type {*} */ ({
        POSITION: positionAccessor,
      });
      const extensions = /** @type {*} */ ({
        CESIUM_mesh_vector: {
          vector: true,
          count: lineCount,
        },
      });
      addFeatureIdsToPrimitive(attributes, extensions, lineFeatureIds);

      primitives.push({
        mode: PrimitiveType.LINE_STRIP,
        indices: indicesAccessor,
        attributes: attributes,
        extensions: extensions,
      });
    }

    if (polygonPositions.length > 0 && polygonIndices.length >= 3) {
      const positions = new Float32Array(polygonPositions);
      const indices = new Uint32Array(polygonIndices);
      const attributeOffsets = new Uint32Array(polygonAttributeOffsets);
      const indicesOffsets = new Uint32Array(polygonIndicesOffsets);
      const hasPolygonHoles = polygonHoleOffsets.length > 0;
      const holeCounts = hasPolygonHoles
        ? new Uint32Array(polygonHoleCounts)
        : undefined;
      const holeOffsets = hasPolygonHoles
        ? new Uint32Array(polygonHoleOffsets)
        : undefined;
      const minMax = computeMinMax(positions);

      const positionAccessor = addAccessor(positions, {
        type: "VEC3",
        componentType: ComponentDatatype.FLOAT,
        target: WebGLConstants.ARRAY_BUFFER,
        min: minMax.min,
        max: minMax.max,
      });
      const indicesAccessor = addAccessor(indices, {
        type: "SCALAR",
        componentType: ComponentDatatype.UNSIGNED_INT,
        target: WebGLConstants.ELEMENT_ARRAY_BUFFER,
      });
      const attributeOffsetsAccessor = addAccessor(attributeOffsets, {
        type: "SCALAR",
        componentType: ComponentDatatype.UNSIGNED_INT,
        target: WebGLConstants.ARRAY_BUFFER,
      });
      const indicesOffsetsAccessor = addAccessor(indicesOffsets, {
        type: "SCALAR",
        componentType: ComponentDatatype.UNSIGNED_INT,
        target: WebGLConstants.ARRAY_BUFFER,
      });
      const holeCountsAccessor = defined(holeCounts)
        ? addAccessor(holeCounts, {
            type: "SCALAR",
            componentType: ComponentDatatype.UNSIGNED_INT,
            target: WebGLConstants.ARRAY_BUFFER,
          })
        : undefined;
      const holeOffsetsAccessor = defined(holeOffsets)
        ? addAccessor(holeOffsets, {
            type: "SCALAR",
            componentType: ComponentDatatype.UNSIGNED_INT,
            target: WebGLConstants.ARRAY_BUFFER,
          })
        : undefined;
      const attributes = /** @type {*} */ ({
        POSITION: positionAccessor,
      });
      const extensions = /** @type {*} */ ({
        CESIUM_mesh_vector: {
          vector: true,
          count: polygonCount,
          polygonAttributeOffsets: attributeOffsetsAccessor,
          polygonIndicesOffsets: indicesOffsetsAccessor,
        },
      });
      if (hasPolygonHoles) {
        extensions.CESIUM_mesh_vector.polygonHoleCounts = holeCountsAccessor;
        extensions.CESIUM_mesh_vector.polygonHoleOffsets = holeOffsetsAccessor;
      }
      addFeatureIdsToPrimitive(attributes, extensions, polygonFeatureIds);

      primitives.push({
        mode: PrimitiveType.TRIANGLES,
        indices: indicesAccessor,
        attributes: attributes,
        extensions: extensions,
      });
    }

    if (primitives.length === 0) {
      continue;
    }

    const meshIndex = meshes.length;
    meshes.push({ primitives: primitives });
    nodes.push({
      name: layer.name,
      mesh: meshIndex,
      translation: translation,
    });
  }

  if (nodes.length === 0) {
    return undefined;
  }

  // Build property table AFTER primitives (adds metadata buffer views).
  const structuralMetadata = buildStructuralMetadata(
    featureProperties,
    featureIdLookup.size,
    addMetadataBufferView,
  );

  const binaryChunk = concatChunks(chunks, byteLength);
  const extensionsUsed = ["CESIUM_mesh_vector"];
  if (featureIdLookup.size > 0) {
    extensionsUsed.push("EXT_mesh_features");
  }
  if (defined(structuralMetadata)) {
    extensionsUsed.push("EXT_structural_metadata");
  }

  const nodeIndices = nodes.map((_, i) => i);

  const gltfJson = {
    asset: {
      version: "2.0",
    },
    extensionsUsed: extensionsUsed,
    scene: 0,
    scenes: [
      {
        nodes: nodeIndices,
      },
    ],
    nodes: nodes,
    meshes: meshes,
    accessors: accessors,
    bufferViews: bufferViews,
    buffers: [
      {
        byteLength: binaryChunk.byteLength,
      },
    ],
    extensions: /** @type {object|undefined} */ (undefined),
  };

  if (defined(structuralMetadata)) {
    gltfJson.extensions = {
      EXT_structural_metadata: structuralMetadata,
    };
  }

  return buildGlb(gltfJson, binaryChunk);
}

/**
 * Features in different source layers never share an ID, even when their
 * property values match.
 *
 * @param {VectorTileFeature} feature
 * @param {string} featureIdProperty
 * @param {number} layerIndex
 * @param {Map<string, number>} featureIdLookup
 * @returns {number|undefined}
 * @ignore
 */
function mapFeatureIdFromProperty(
  feature,
  featureIdProperty,
  layerIndex,
  featureIdLookup,
) {
  const properties = feature.properties;
  if (!defined(properties)) {
    return undefined;
  }
  const propertyValue = /** @type {*} */ (properties)[featureIdProperty];
  if (!defined(propertyValue)) {
    return undefined;
  }
  if (
    typeof propertyValue !== "string" &&
    typeof propertyValue !== "number" &&
    typeof propertyValue !== "boolean"
  ) {
    return undefined;
  }
  if (typeof propertyValue === "number" && !Number.isFinite(propertyValue)) {
    return undefined;
  }
  const mapKey = `${layerIndex}:${typeof propertyValue}:${propertyValue}`;
  let mappedFeatureId = featureIdLookup.get(mapKey);
  if (defined(mappedFeatureId)) {
    return mappedFeatureId;
  }
  mappedFeatureId = featureIdLookup.size;
  featureIdLookup.set(mapKey, mappedFeatureId);
  return mappedFeatureId;
}

/**
 * @param {VectorTilePoint} point
 * @param {number} tileX
 * @param {number} tileY
 * @param {number} tileZ
 * @param {number} extent
 * @param {number} height
 * @param {Cartesian3} origin
 * @param {number[]} out
 * @ignore
 */
function appendTilePointAsLocalPosition(
  point,
  tileX,
  tileY,
  tileZ,
  extent,
  height,
  origin,
  out,
) {
  const n = 1 << tileZ;
  const u = (tileX + point.x / extent) / n;
  const v = (tileY + point.y / extent) / n;
  const lon = u * 2 * Math.PI - Math.PI;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * v)));

  Cartesian3.fromRadians(lon, lat, height, undefined, scratchWorld);
  Cartesian3.subtract(scratchWorld, origin, scratchLocal);
  out.push(scratchLocal.x, scratchLocal.y, scratchLocal.z);
}

export default buildVectorGltfFromMVT;
