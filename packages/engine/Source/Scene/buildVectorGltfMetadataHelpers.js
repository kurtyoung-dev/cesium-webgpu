import { defined } from "@cesium/core";
// @ts-check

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
 * @typedef {object} PolygonRingGroup
 * @property {Array.<VectorTilePoint>} outerRing
 * @property {Array.<Array.<VectorTilePoint>>} holes
 * @ignore
 */

/**
 * Builds the EXT_structural_metadata extension object with schema and
 * property table from the collected feature properties.
 *
 * @param {Map<number, Object.<string, *>>} featureProperties
 * @param {number} featureCount
 * @param {Function} addMetadataBufferView
 * @returns {object|undefined}
 * @ignore
 */
function buildStructuralMetadata(
  featureProperties,
  featureCount,
  addMetadataBufferView,
) {
  if (featureProperties.size === 0) {
    return undefined;
  }

  /** @type {Map<string, string>} */
  const propertyTypes = new Map();

  for (const props of featureProperties.values()) {
    for (const [key, value] of Object.entries(props)) {
      if (!defined(value)) {
        continue;
      }
      const jsType = typeof value;
      let metaType;
      if (jsType === "string") {
        metaType = "STRING";
      } else if (jsType === "number") {
        metaType = "SCALAR";
      } else if (jsType === "boolean") {
        metaType = "BOOLEAN";
      } else {
        metaType = "STRING";
      }

      const existing = propertyTypes.get(key);
      if (!defined(existing)) {
        propertyTypes.set(key, metaType);
      } else if (existing !== metaType) {
        propertyTypes.set(key, "STRING");
      }
    }
  }

  if (propertyTypes.size === 0) {
    return undefined;
  }

  /** @type {Object.<string, *>} */
  const classProperties = {};
  for (const [name, type] of propertyTypes) {
    if (type === "SCALAR") {
      classProperties[name] = {
        type: "SCALAR",
        componentType: "FLOAT64",
      };
    } else if (type === "BOOLEAN") {
      classProperties[name] = {
        type: "BOOLEAN",
      };
    } else {
      classProperties[name] = {
        type: "STRING",
      };
    }
  }

  /** @type {Object.<string, *>} */
  const tableProperties = {};
  const count = featureCount;

  for (const [name, type] of propertyTypes) {
    if (type === "SCALAR") {
      const values = new Float64Array(count);
      for (let i = 0; i < count; i++) {
        const props = featureProperties.get(i);
        const raw = props?.[name];
        values[i] = typeof raw === "number" && Number.isFinite(raw) ? raw : NaN;
      }
      const bvIndex = addMetadataBufferView(
        new Uint8Array(values.buffer, values.byteOffset, values.byteLength),
        8,
      );
      tableProperties[name] = { values: bvIndex };
    } else if (type === "BOOLEAN") {
      const byteCount = Math.ceil(count / 8);
      const values = new Uint8Array(byteCount);
      for (let i = 0; i < count; i++) {
        const props = featureProperties.get(i);
        const raw = props?.[name];
        if (raw) {
          values[i >> 3] |= 1 << (i & 7);
        }
      }
      const bvIndex = addMetadataBufferView(values);
      tableProperties[name] = { values: bvIndex };
    } else {
      const encoder = new TextEncoder();
      /** @type {Uint8Array[]} */
      const stringParts = [];
      const offsets = new Uint32Array(count + 1);
      let totalBytes = 0;

      for (let i = 0; i < count; i++) {
        offsets[i] = totalBytes;
        const props = featureProperties.get(i);
        const raw = props?.[name];
        let str;
        if (raw === null || raw === undefined) {
          str = "";
        } else if (typeof raw === "string") {
          str = raw;
        } else {
          str = String(raw);
        }
        const encoded = encoder.encode(str);
        stringParts.push(encoded);
        totalBytes += encoded.byteLength;
      }
      offsets[count] = totalBytes;

      const valuesBuffer = new Uint8Array(totalBytes);
      let writeOffset = 0;
      for (const part of stringParts) {
        valuesBuffer.set(part, writeOffset);
        writeOffset += part.byteLength;
      }

      const valuesBv = addMetadataBufferView(valuesBuffer);
      const offsetsBv = addMetadataBufferView(
        new Uint8Array(offsets.buffer, offsets.byteOffset, offsets.byteLength),
      );
      tableProperties[name] = {
        values: valuesBv,
        stringOffsets: offsetsBv,
        stringOffsetType: "UINT32",
      };
    }
  }

  return {
    schema: {
      classes: {
        mvt_feature: {
          properties: classProperties,
        },
      },
    },
    propertyTables: [
      {
        class: "mvt_feature",
        count: count,
        properties: tableProperties,
      },
    ],
  };
}

/**
 * Assigns a stable auto-incrementing integer ID to each unique feature.
 *
 * @param {VectorTileFeature} feature
 * @param {Map<*, number>} featureIdLookup
 * @returns {number}
 * @ignore
 */
function getOrAssignAutoFeatureId(feature, featureIdLookup) {
  let id = featureIdLookup.get(feature);
  if (!defined(id)) {
    id = featureIdLookup.size;
    featureIdLookup.set(feature, id);
  }
  return id;
}

/**
 * @param {VectorTileFeature} feature
 * @param {string} featureIdProperty
 * @param {Map<*, number>} featureIdLookup
 * @returns {number|undefined}
 * @ignore
 */
function mapFeatureIdFromProperty(feature, featureIdProperty, featureIdLookup) {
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
  const mapKey = `${typeof propertyValue}:${propertyValue}`;
  let mappedFeatureId = featureIdLookup.get(mapKey);
  if (defined(mappedFeatureId)) {
    return mappedFeatureId;
  }
  mappedFeatureId = featureIdLookup.size;
  featureIdLookup.set(mapKey, mappedFeatureId);
  return mappedFeatureId;
}

/**
 * @param {VectorTilePoint[]} ring
 * @returns {number}
 * @ignore
 */
function ringSignedArea(ring) {
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += (ring[j].x + ring[i].x) * (ring[j].y - ring[i].y);
  }
  return area / 2;
}

/**
 * @param {VectorTilePoint[]} ring
 * @returns {VectorTilePoint[]}
 * @ignore
 */
function stripClosingVertex(ring) {
  if (
    ring.length > 1 &&
    ring[0].x === ring[ring.length - 1].x &&
    ring[0].y === ring[ring.length - 1].y
  ) {
    return ring.slice(0, ring.length - 1);
  }
  return ring;
}

/**
 * @param {VectorTilePoint[][]} rawRings
 * @returns {Array.<PolygonRingGroup>}
 * @ignore
 */
function groupPolygonRings(rawRings) {
  /** @type {Array.<PolygonRingGroup>} */
  const groups = [];
  for (const rawRing of rawRings) {
    const ring = stripClosingVertex(rawRing);
    if (ring.length < 3) {
      continue;
    }
    const area = ringSignedArea(ring);
    if (area <= 0) {
      groups.push({ outerRing: ring, holes: [] });
    } else if (groups.length > 0) {
      groups[groups.length - 1].holes.push(ring);
    }
  }
  return groups;
}

/**
 * @param {Uint8Array[]} chunks
 * @param {number} totalByteLength
 * @returns {Uint8Array}
 * @ignore
 */
function concatChunks(chunks, totalByteLength) {
  const out = new Uint8Array(totalByteLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Packs a glTF JSON object and binary buffer into a GLB (Binary glTF) Uint8Array.
 *
 * @param {object} gltfJson
 * @param {Uint8Array} binaryChunk
 * @returns {Uint8Array}
 * @ignore
 */
function buildGlb(gltfJson, binaryChunk) {
  const GLB_MAGIC = 0x46546c67;
  const GLB_VERSION = 2;
  const CHUNK_TYPE_JSON = 0x4e4f534a;
  const CHUNK_TYPE_BIN = 0x004e4942;

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPaddedLength = Math.ceil(jsonBytes.length / 4) * 4;
  const jsonChunk = new Uint8Array(jsonPaddedLength);
  jsonChunk.fill(0x20);
  jsonChunk.set(jsonBytes);

  const binPaddedLength = Math.ceil(binaryChunk.byteLength / 4) * 4;
  const binChunk = new Uint8Array(binPaddedLength);
  binChunk.set(binaryChunk);

  const totalLength = 12 + 8 + jsonPaddedLength + 8 + binPaddedLength;
  const glb = new Uint8Array(totalLength);
  const view = new DataView(glb.buffer);
  let offset = 0;

  view.setUint32(offset, GLB_MAGIC, true);
  offset += 4;
  view.setUint32(offset, GLB_VERSION, true);
  offset += 4;
  view.setUint32(offset, totalLength, true);
  offset += 4;

  view.setUint32(offset, jsonPaddedLength, true);
  offset += 4;
  view.setUint32(offset, CHUNK_TYPE_JSON, true);
  offset += 4;
  glb.set(jsonChunk, offset);
  offset += jsonPaddedLength;

  view.setUint32(offset, binPaddedLength, true);
  offset += 4;
  view.setUint32(offset, CHUNK_TYPE_BIN, true);
  offset += 4;
  glb.set(binChunk, offset);

  return glb;
}

const buildVectorGltfMetadataHelpers = Object.freeze({
  buildStructuralMetadata,
  getOrAssignAutoFeatureId,
  mapFeatureIdFromProperty,
  groupPolygonRings,
  concatChunks,
  buildGlb,
});

export {
  buildStructuralMetadata,
  getOrAssignAutoFeatureId,
  mapFeatureIdFromProperty,
  groupPolygonRings,
  concatChunks,
  buildGlb,
};
export default buildVectorGltfMetadataHelpers;
