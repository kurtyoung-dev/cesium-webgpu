/**
 * Pure main-thread-safe and worker-safe GeoJSON / CZML coordinate projection
 * kernel shared by `Workers/ingestDataSource.js` and `DataSourceIngestClient`.
 *
 * Keeps zero references to `self`, `window`, or `createTaskProcessorWorker` so
 * Node CommonJS (`Build/Cesium/index.cjs`), ESM, and browser main-thread
 * bundles never touch `onmessage` at module evaluation time.
 *
 * @module ingestDataSourceKernel
 */

const WGS84_A = 6378137.0;
const WGS84_B = 6356752.3142451793;
const WGS84_A2 = WGS84_A * WGS84_A;
const WGS84_B2 = WGS84_B * WGS84_B;
const DEG_TO_RAD = Math.PI / 180.0;

const utf8Decoder =
  typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : undefined;

export interface ProjectedGeoJsonFeatureMeta {
  id?: string | number;
  properties: Record<string, unknown> | null;
}

export interface ProjectedGeoJsonBatch {
  format: "geojson";
  featureCount: number;
  totalVertices: number;
  ecefPositions: Float64Array;
  ringVertexCounts: Uint32Array;
  featureRingCounts: Uint32Array;
  featureKinds: Uint8Array;
  metadata: ProjectedGeoJsonFeatureMeta[];
}

export type CzmlProjectionMode = "static3" | "numericTimed4" | "isoTimed4";

export interface CzmlPacketProjectionEntry {
  packetIndex: number;
  mode: CzmlProjectionMode;
  startOffset: number;
  floatCount: number;
  sampleCount: number;
  isoTimestamps?: string[];
}

export interface ProjectedCzmlBatch {
  format: "czml";
  packets: Array<Record<string, unknown>>;
  ecefBuffer: Float64Array;
  projectedByPacket: CzmlPacketProjectionEntry[];
  totalProjectedSamples: number;
}

export interface DataSourceKernelInput {
  payload: unknown;
  format?: "geojson" | "czml";
}

interface GeoJsonRecord {
  kind: "Point" | "LineString" | "Polygon";
  rings: number[][][];
  properties: Record<string, unknown> | null;
  id: string | number | undefined;
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (utf8Decoder) {
    return utf8Decoder.decode(bytes);
  }
  let out = "";
  const chunkSize = 8192;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.length);
    let chunk = "";
    for (let i = offset; i < end; i++) {
      chunk += String.fromCharCode(bytes[i]);
    }
    out += chunk;
  }
  return out;
}

function decodeInput(payload: unknown): unknown {
  if (typeof payload === "string") {
    return JSON.parse(payload);
  }
  if (payload instanceof ArrayBuffer) {
    return JSON.parse(decodeUtf8Bytes(new Uint8Array(payload)));
  }
  if (ArrayBuffer.isView(payload)) {
    const view = new Uint8Array(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    );
    return JSON.parse(decodeUtf8Bytes(view));
  }
  if (payload !== null && typeof payload === "object") {
    return payload;
  }
  throw new Error(
    "ingestDataSource expected JSON text, ArrayBuffer, or object.",
  );
}

/**
 * Projects `(lonDeg, latDeg, heightMeters)` onto WGS84 ECEF using the exact
 * `Ellipsoid.WGS84.cartographicToCartesian` geodetic surface normal formulation.
 */
export function projectLonLatHeightToEcef(
  lonDeg: number,
  latDeg: number,
  heightMeters: number,
  out: Float64Array,
  outOffset: number,
): void {
  const lon = lonDeg * DEG_TO_RAD;
  const lat = latDeg * DEG_TO_RAD;
  const cosLat = Math.cos(lat);
  const nx = cosLat * Math.cos(lon);
  const ny = cosLat * Math.sin(lon);
  const nz = Math.sin(lat);

  const kx = WGS84_A2 * nx;
  const ky = WGS84_A2 * ny;
  const kz = WGS84_B2 * nz;
  const gamma = Math.sqrt(nx * kx + ny * ky + nz * kz);
  const h = Number.isFinite(heightMeters) ? heightMeters : 0.0;

  out[outOffset + 0] = kx / gamma + h * nx;
  out[outOffset + 1] = ky / gamma + h * ny;
  out[outOffset + 2] = kz / gamma + h * nz;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function collectGeoJsonGeometries(
  node: unknown,
  inheritedProps: Record<string, unknown> | null,
  inheritedId: string | number | undefined,
  records: GeoJsonRecord[],
): void {
  if (!isRecord(node)) {
    return;
  }
  switch (node.type) {
    case "FeatureCollection": {
      if (Array.isArray(node.features)) {
        for (let i = 0; i < node.features.length; i++) {
          collectGeoJsonGeometries(node.features[i], null, undefined, records);
        }
      }
      break;
    }
    case "Feature": {
      const props = isRecord(node.properties) ? node.properties : null;
      const featId =
        typeof node.id === "string" || typeof node.id === "number"
          ? node.id
          : undefined;
      collectGeoJsonGeometries(node.geometry, props, featId, records);
      break;
    }
    case "GeometryCollection": {
      if (Array.isArray(node.geometries)) {
        for (let i = 0; i < node.geometries.length; i++) {
          collectGeoJsonGeometries(
            node.geometries[i],
            inheritedProps,
            inheritedId,
            records,
          );
        }
      }
      break;
    }
    case "Point": {
      if (Array.isArray(node.coordinates) && node.coordinates.length >= 2) {
        records.push({
          kind: "Point",
          rings: [[node.coordinates as number[]]],
          properties: inheritedProps,
          id: inheritedId,
        });
      }
      break;
    }
    case "MultiPoint": {
      if (Array.isArray(node.coordinates)) {
        for (let i = 0; i < node.coordinates.length; i++) {
          const pt = node.coordinates[i];
          if (Array.isArray(pt) && pt.length >= 2) {
            records.push({
              kind: "Point",
              rings: [[pt as number[]]],
              properties: inheritedProps,
              id: inheritedId !== undefined ? `${inheritedId}_${i}` : undefined,
            });
          }
        }
      }
      break;
    }
    case "LineString": {
      if (Array.isArray(node.coordinates) && node.coordinates.length >= 2) {
        records.push({
          kind: "LineString",
          rings: [node.coordinates as number[][]],
          properties: inheritedProps,
          id: inheritedId,
        });
      }
      break;
    }
    case "MultiLineString": {
      if (Array.isArray(node.coordinates)) {
        for (let i = 0; i < node.coordinates.length; i++) {
          const line = node.coordinates[i];
          if (Array.isArray(line) && line.length >= 2) {
            records.push({
              kind: "LineString",
              rings: [line as number[][]],
              properties: inheritedProps,
              id: inheritedId !== undefined ? `${inheritedId}_${i}` : undefined,
            });
          }
        }
      }
      break;
    }
    case "Polygon": {
      if (Array.isArray(node.coordinates) && node.coordinates.length >= 1) {
        records.push({
          kind: "Polygon",
          rings: node.coordinates as number[][][],
          properties: inheritedProps,
          id: inheritedId,
        });
      }
      break;
    }
    case "MultiPolygon": {
      if (Array.isArray(node.coordinates)) {
        for (let i = 0; i < node.coordinates.length; i++) {
          const poly = node.coordinates[i];
          if (Array.isArray(poly) && poly.length >= 1) {
            records.push({
              kind: "Polygon",
              rings: poly as number[][][],
              properties: inheritedProps,
              id: inheritedId !== undefined ? `${inheritedId}_${i}` : undefined,
            });
          }
        }
      }
      break;
    }
    default:
      break;
  }
}

function ingestGeoJsonPayload(
  geoJson: unknown,
  transferableObjects: ArrayBuffer[],
): ProjectedGeoJsonBatch {
  const records: GeoJsonRecord[] = [];
  collectGeoJsonGeometries(geoJson, null, undefined, records);

  let totalVertices = 0;
  let totalRings = 0;
  for (let i = 0; i < records.length; i++) {
    const rings = records[i].rings;
    totalRings += rings.length;
    for (let r = 0; r < rings.length; r++) {
      totalVertices += rings[r].length;
    }
  }

  const ecefPositions = new Float64Array(totalVertices * 3);
  const ringVertexCounts = new Uint32Array(totalRings);
  const featureRingCounts = new Uint32Array(records.length);
  const featureKinds = new Uint8Array(records.length);
  const metadata = new Array<ProjectedGeoJsonFeatureMeta>(records.length);

  let vCursor = 0;
  let rCursor = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    featureKinds[i] =
      rec.kind === "Point" ? 0 : rec.kind === "LineString" ? 1 : 2;
    featureRingCounts[i] = rec.rings.length;
    metadata[i] = { id: rec.id, properties: rec.properties };

    for (let r = 0; r < rec.rings.length; r++) {
      const coords = rec.rings[r];
      ringVertexCounts[rCursor++] = coords.length;
      for (let c = 0; c < coords.length; c++) {
        const pt = coords[c];
        projectLonLatHeightToEcef(
          Number(pt[0]) || 0,
          Number(pt[1]) || 0,
          pt.length > 2 ? Number(pt[2]) || 0 : 0,
          ecefPositions,
          vCursor * 3,
        );
        vCursor++;
      }
    }
  }

  transferableObjects.push(
    ecefPositions.buffer,
    ringVertexCounts.buffer,
    featureRingCounts.buffer,
    featureKinds.buffer,
  );

  return {
    format: "geojson",
    featureCount: records.length,
    totalVertices,
    ecefPositions,
    ringVertexCounts,
    featureRingCounts,
    featureKinds,
    metadata,
  };
}

function classifyCzmlCartographicDegrees(degs: unknown): {
  mode: CzmlProjectionMode;
  sampleCount: number;
  floatCount: number;
} | null {
  if (!Array.isArray(degs)) {
    return null;
  }
  if (
    degs.length === 3 &&
    isFiniteNumber(degs[0]) &&
    isFiniteNumber(degs[1]) &&
    isFiniteNumber(degs[2])
  ) {
    return { mode: "static3", sampleCount: 1, floatCount: 3 };
  }
  if (degs.length >= 4 && degs.length % 4 === 0) {
    const sampleCount = degs.length / 4;
    if (isFiniteNumber(degs[0])) {
      for (let k = 0; k < sampleCount; k++) {
        const base = k * 4;
        if (
          !isFiniteNumber(degs[base]) ||
          !isFiniteNumber(degs[base + 1]) ||
          !isFiniteNumber(degs[base + 2]) ||
          !isFiniteNumber(degs[base + 3])
        ) {
          return null;
        }
      }
      return {
        mode: "numericTimed4",
        sampleCount,
        floatCount: sampleCount * 4,
      };
    }
    if (typeof degs[0] === "string") {
      for (let k = 0; k < sampleCount; k++) {
        const base = k * 4;
        if (
          typeof degs[base] !== "string" ||
          !isFiniteNumber(degs[base + 1]) ||
          !isFiniteNumber(degs[base + 2]) ||
          !isFiniteNumber(degs[base + 3])
        ) {
          return null;
        }
      }
      return { mode: "isoTimed4", sampleCount, floatCount: sampleCount * 3 };
    }
  }
  return null;
}

function ingestCzmlPayload(
  rawPackets: unknown,
  transferableObjects: ArrayBuffer[],
): ProjectedCzmlBatch {
  if (!Array.isArray(rawPackets)) {
    throw new Error("CZML payload must be a JSON array of packets.");
  }

  let totalFloats = 0;
  let totalProjectedSamples = 0;
  const classifications = new Array<
    ReturnType<typeof classifyCzmlCartographicDegrees>
  >(rawPackets.length);

  for (let i = 0; i < rawPackets.length; i++) {
    const pkt = rawPackets[i];
    const pos = isRecord(pkt) && isRecord(pkt.position) ? pkt.position : null;
    const spec = pos
      ? classifyCzmlCartographicDegrees(pos.cartographicDegrees)
      : null;
    classifications[i] = spec;
    if (spec) {
      totalFloats += spec.floatCount;
      totalProjectedSamples += spec.sampleCount;
    }
  }

  const ecefBuffer = new Float64Array(totalFloats);
  const packets = new Array<Record<string, unknown>>(rawPackets.length);
  const projectedByPacket: CzmlPacketProjectionEntry[] = [];
  let floatCursor = 0;

  for (let i = 0; i < rawPackets.length; i++) {
    const rawPkt = rawPackets[i];
    const pktRecord = isRecord(rawPkt) ? rawPkt : {};
    const spec = classifications[i];
    if (!spec) {
      packets[i] = pktRecord;
      continue;
    }

    const rawPos = pktRecord.position as Record<string, unknown>;
    const degs = rawPos.cartographicDegrees as unknown[];
    const startOffset = floatCursor;
    let isoTimestamps: string[] | undefined;

    if (spec.mode === "static3") {
      projectLonLatHeightToEcef(
        degs[0] as number,
        degs[1] as number,
        degs[2] as number,
        ecefBuffer,
        floatCursor,
      );
      floatCursor += 3;
    } else if (spec.mode === "numericTimed4") {
      for (let k = 0; k < spec.sampleCount; k++) {
        const srcBase = k * 4;
        const dstBase = floatCursor + k * 4;
        ecefBuffer[dstBase] = degs[srcBase] as number;
        projectLonLatHeightToEcef(
          degs[srcBase + 1] as number,
          degs[srcBase + 2] as number,
          degs[srcBase + 3] as number,
          ecefBuffer,
          dstBase + 1,
        );
      }
      floatCursor += spec.floatCount;
    } else {
      isoTimestamps = new Array<string>(spec.sampleCount);
      for (let k = 0; k < spec.sampleCount; k++) {
        const srcBase = k * 4;
        isoTimestamps[k] = degs[srcBase] as string;
        projectLonLatHeightToEcef(
          degs[srcBase + 1] as number,
          degs[srcBase + 2] as number,
          degs[srcBase + 3] as number,
          ecefBuffer,
          floatCursor + k * 3,
        );
      }
      floatCursor += spec.floatCount;
    }

    const clonedPos: Record<string, unknown> = { ...rawPos };
    delete clonedPos.cartographicDegrees;
    packets[i] = {
      ...pktRecord,
      position: clonedPos,
    };

    projectedByPacket.push({
      packetIndex: i,
      mode: spec.mode,
      startOffset,
      floatCount: spec.floatCount,
      sampleCount: spec.sampleCount,
      isoTimestamps,
    });
  }

  if (ecefBuffer.byteLength > 0) {
    transferableObjects.push(ecefBuffer.buffer);
  }

  return {
    format: "czml",
    packets,
    ecefBuffer,
    projectedByPacket,
    totalProjectedSamples,
  };
}

export function ingestDataSourceKernel(
  parameters: DataSourceKernelInput,
  transferableObjects: ArrayBuffer[] = [],
): ProjectedGeoJsonBatch | ProjectedCzmlBatch {
  const parsed = decodeInput(parameters.payload);
  const format =
    parameters.format ?? (Array.isArray(parsed) ? "czml" : "geojson");

  if (format === "czml") {
    return ingestCzmlPayload(parsed, transferableObjects);
  }
  return ingestGeoJsonPayload(parsed, transferableObjects);
}
