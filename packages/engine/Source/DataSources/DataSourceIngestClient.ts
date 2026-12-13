/**
 * Off-thread GeoJSON and CZML ingest client backed by a pooled
 * {@link TaskProcessor} (`Workers/ingestDataSource.js`) and cooperative
 * {@link FrameBudgetYielder} (`scheduler.yield()`) main-thread entity commit.
 *
 * Moves UTF-8 decode, JSON parsing, and WGS84 lon/lat/height -> ECEF coordinate
 * projection onto background workers (transferring packed `Float64Array`
 * buffers zero-copy), then attaches `Entity` instances in `< 12 ms` slices so
 * multi-megabyte vector layers never block frame rendering or input.
 *
 * @module DataSourceIngestClient
 */

import { Cartesian3, Color, PolygonHierarchy } from "@cesium/core";
import Resource from "../Core/Resource.js";
import TaskProcessor from "../Core/TaskProcessor.js";
import { FrameBudgetYielder } from "../Core/YieldScheduler.js";
import ColorMaterialProperty from "./ColorMaterialProperty.js";
import ConstantPositionProperty from "./ConstantPositionProperty.js";
import ConstantProperty from "./ConstantProperty.js";
import CustomDataSource from "./CustomDataSource.js";
import CzmlDataSource from "./CzmlDataSource.js";
import PropertyBag from "./PropertyBag.js";
import {
  ingestDataSourceKernel,
  type ProjectedCzmlBatch,
  type ProjectedGeoJsonBatch,
} from "./ingestDataSourceKernel.js";

export interface GeoJsonIngestOptions {
  name?: string;
  pointPixelSize?: number;
  pointColor?: Color;
  strokeColor?: Color;
  strokeWidth?: number;
  fillColor?: Color;
  clampToGround?: boolean;
  budgetMs?: number;
  useWorker?: boolean;
}

export interface DataSourceIngestStats {
  featureCount: number;
  totalVertices: number;
  yieldCount: number;
  usedWorker: boolean;
}

let sharedDataSourceProcessor: TaskProcessor | null = null;
let workerUnavailable = false;

function getProcessor(): TaskProcessor | null {
  if (
    workerUnavailable ||
    typeof window === "undefined" ||
    typeof Worker === "undefined"
  ) {
    return null;
  }
  if (!sharedDataSourceProcessor) {
    sharedDataSourceProcessor = new TaskProcessor("ingestDataSource", 2);
  }
  return sharedDataSourceProcessor;
}

async function fetchPayloadBufferOrObject(
  input: Resource | string | ArrayBuffer | Record<string, unknown> | unknown[],
): Promise<ArrayBuffer | Record<string, unknown> | unknown[]> {
  if (input instanceof ArrayBuffer) {
    return input;
  }
  if (typeof input === "string" || input instanceof Resource) {
    const trimmed = typeof input === "string" ? input.trim() : "";
    if (
      typeof input === "string" &&
      (trimmed.startsWith("{") || trimmed.startsWith("["))
    ) {
      if (typeof TextEncoder !== "undefined") {
        return new TextEncoder().encode(input).buffer;
      }
      return JSON.parse(input) as Record<string, unknown>;
    }
    const resource = Resource.createIfNeeded(input);
    const jsonResource = resource.clone();
    const existingHeaders =
      (jsonResource as unknown as { headers?: Record<string, string> })
        .headers ?? {};
    (jsonResource as unknown as { headers: Record<string, string> }).headers = {
      Accept: "application/json,*/*;q=0.01",
      ...existingHeaders,
    };
    const promise = jsonResource.fetchArrayBuffer();
    if (!promise) {
      throw new Error("DataSource request was throttled by RequestScheduler.");
    }
    return promise;
  }
  return input;
}

function unpackCartesian3Run(
  ecef: Float64Array,
  startVertex: number,
  vertexCount: number,
): Cartesian3[] {
  const out = new Array<Cartesian3>(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const base = (startVertex + i) * 3;
    out[i] = new Cartesian3(ecef[base], ecef[base + 1], ecef[base + 2]);
  }
  return out;
}

/**
 * Ingest GeoJSON off-thread (`Workers/ingestDataSource.js`) and populate a
 * {@link CustomDataSource} in `scheduler.yield()`-paced batches.
 */
export async function ingestGeoJsonOffThread(
  input: Resource | string | ArrayBuffer | Record<string, unknown>,
  options: GeoJsonIngestOptions = {},
  targetDataSource?: CustomDataSource,
): Promise<{ dataSource: CustomDataSource; stats: DataSourceIngestStats }> {
  const payload = await fetchPayloadBufferOrObject(input);
  let batch: ProjectedGeoJsonBatch | null = null;
  let usedWorker = false;

  if (options.useWorker !== false) {
    const proc = getProcessor();
    if (proc) {
      try {
        const transfers: ArrayBuffer[] = [];
        let workerPayload = payload;
        if (payload instanceof ArrayBuffer) {
          const cloned = payload.slice(0);
          workerPayload = cloned;
          transfers.push(cloned);
        }
        const scheduled = proc.scheduleTask(
          { payload: workerPayload, format: "geojson" },
          transfers,
        );
        if (scheduled) {
          batch = (await scheduled) as ProjectedGeoJsonBatch;
          usedWorker = true;
        }
      } catch {
        workerUnavailable = true;
        sharedDataSourceProcessor?.destroy();
        sharedDataSourceProcessor = null;
      }
    }
  }

  if (!batch) {
    const transfers: ArrayBuffer[] = [];
    batch = ingestDataSourceKernel(
      { payload, format: "geojson" },
      transfers,
    ) as ProjectedGeoJsonBatch;
  }

  const ds =
    targetDataSource ?? new CustomDataSource(options.name ?? "GeoJSON");
  const entities = ds.entities;
  const yielder = new FrameBudgetYielder(options.budgetMs ?? 12);

  const pointSizeProp = new ConstantProperty(options.pointPixelSize ?? 8);
  const pointColorProp = new ConstantProperty(
    options.pointColor ?? Color.YELLOW,
  );
  const strokeMaterial = new ColorMaterialProperty(
    options.strokeColor ?? Color.GOLD,
  );
  const strokeWidthProp = new ConstantProperty(options.strokeWidth ?? 2);
  const fillMaterial = new ColorMaterialProperty(
    options.fillColor ?? Color.fromBytes(255, 215, 0, 110),
  );
  const clampProp = new ConstantProperty(options.clampToGround ?? false);

  entities.suspendEvents();
  let ringIdx = 0;
  let vertexIdx = 0;
  try {
    for (let f = 0; f < batch.featureCount; f++) {
      const kind = batch.featureKinds[f];
      const numRings = batch.featureRingCounts[f];
      const meta = batch.metadata[f];
      const propertiesBag = meta?.properties
        ? new PropertyBag(meta.properties)
        : undefined;
      const id =
        meta?.id !== undefined && meta?.id !== null
          ? String(meta.id)
          : undefined;

      if (kind === 0 && numRings >= 1) {
        const count = batch.ringVertexCounts[ringIdx++];
        const base = vertexIdx * 3;
        const pos = new Cartesian3(
          batch.ecefPositions[base],
          batch.ecefPositions[base + 1],
          batch.ecefPositions[base + 2],
        );
        vertexIdx += count;
        entities.add({
          id,
          position: new ConstantPositionProperty(pos),
          point: {
            pixelSize: pointSizeProp,
            color: pointColorProp,
          },
          properties: propertiesBag,
        });
      } else if (kind === 1 && numRings >= 1) {
        const count = batch.ringVertexCounts[ringIdx++];
        const positions = unpackCartesian3Run(
          batch.ecefPositions,
          vertexIdx,
          count,
        );
        vertexIdx += count;
        entities.add({
          id,
          polyline: {
            positions,
            width: strokeWidthProp,
            material: strokeMaterial,
            clampToGround: clampProp,
          },
          properties: propertiesBag,
        });
      } else if (kind === 2 && numRings >= 1) {
        const outerCount = batch.ringVertexCounts[ringIdx++];
        const outerPositions = unpackCartesian3Run(
          batch.ecefPositions,
          vertexIdx,
          outerCount,
        );
        vertexIdx += outerCount;
        const holes: PolygonHierarchy[] = [];
        for (let r = 1; r < numRings; r++) {
          const holeCount = batch.ringVertexCounts[ringIdx++];
          const holePositions = unpackCartesian3Run(
            batch.ecefPositions,
            vertexIdx,
            holeCount,
          );
          vertexIdx += holeCount;
          holes.push(new PolygonHierarchy(holePositions));
        }
        entities.add({
          id,
          polygon: {
            hierarchy: new PolygonHierarchy(outerPositions, holes),
            material: fillMaterial,
          },
          properties: propertiesBag,
        });
      } else {
        for (let r = 0; r < numRings; r++) {
          vertexIdx += batch.ringVertexCounts[ringIdx++];
        }
      }

      if ((f & 63) === 63) {
        entities.resumeEvents();
        const didYield = await yielder.maybeYield();
        entities.suspendEvents();
        void didYield;
      }
    }
  } finally {
    entities.resumeEvents();
  }

  return {
    dataSource: ds,
    stats: {
      featureCount: batch.featureCount,
      totalVertices: batch.totalVertices,
      yieldCount: yielder.yieldCount,
      usedWorker,
    },
  };
}

/**
 * Ingest CZML packets off-thread (`Workers/ingestDataSource.js`), replacing
 * static `[lon, lat, height]` and time-sampled `[time, lon, lat, height, ...]`
 * `cartographicDegrees` arrays with pre-projected ECEF `cartesian` coordinates
 * before chunked `CzmlDataSource.process()` commitment.
 */
export async function ingestCzmlOffThread(
  input: Resource | string | ArrayBuffer | unknown[],
  options: { budgetMs?: number; useWorker?: boolean; chunkSize?: number } = {},
  targetDataSource?: CzmlDataSource,
): Promise<{ dataSource: CzmlDataSource; stats: DataSourceIngestStats }> {
  const payload = await fetchPayloadBufferOrObject(input);
  let batch: ProjectedCzmlBatch | null = null;
  let usedWorker = false;

  if (options.useWorker !== false) {
    const proc = getProcessor();
    if (proc) {
      try {
        const transfers: ArrayBuffer[] = [];
        let workerPayload = payload;
        if (payload instanceof ArrayBuffer) {
          const cloned = payload.slice(0);
          workerPayload = cloned;
          transfers.push(cloned);
        }
        const scheduled = proc.scheduleTask(
          { payload: workerPayload, format: "czml" },
          transfers,
        );
        if (scheduled) {
          batch = (await scheduled) as ProjectedCzmlBatch;
          usedWorker = true;
        }
      } catch {
        workerUnavailable = true;
        sharedDataSourceProcessor?.destroy();
        sharedDataSourceProcessor = null;
      }
    }
  }

  if (!batch) {
    const transfers: ArrayBuffer[] = [];
    batch = ingestDataSourceKernel(
      { payload, format: "czml" },
      transfers,
    ) as ProjectedCzmlBatch;
  }

  for (const proj of batch.projectedByPacket) {
    const pkt = batch.packets[proj.packetIndex];
    const position = pkt?.position as Record<string, unknown> | undefined;
    if (!position) {
      continue;
    }
    delete position.cartographicDegrees;
    if (proj.mode === "isoTimed4" && proj.isoTimestamps) {
      const interleaved = new Array<string | number>(proj.sampleCount * 4);
      for (let k = 0; k < proj.sampleCount; k++) {
        const srcBase = proj.startOffset + k * 3;
        const dstBase = k * 4;
        interleaved[dstBase] = proj.isoTimestamps[k];
        interleaved[dstBase + 1] = batch.ecefBuffer[srcBase];
        interleaved[dstBase + 2] = batch.ecefBuffer[srcBase + 1];
        interleaved[dstBase + 3] = batch.ecefBuffer[srcBase + 2];
      }
      position.cartesian = interleaved;
    } else {
      position.cartesian = Array.from(
        batch.ecefBuffer.subarray(
          proj.startOffset,
          proj.startOffset + proj.floatCount,
        ),
      );
    }
  }

  const ds = targetDataSource ?? new CzmlDataSource();
  const yielder = new FrameBudgetYielder(options.budgetMs ?? 12);
  const chunkSize = Math.max(16, options.chunkSize ?? 128);

  for (let i = 0; i < batch.packets.length; i += chunkSize) {
    const slice = batch.packets.slice(i, i + chunkSize);
    await ds.process(slice);
    await yielder.maybeYield();
  }

  return {
    dataSource: ds,
    stats: {
      featureCount: batch.packets.length,
      totalVertices: batch.totalProjectedSamples,
      yieldCount: yielder.yieldCount,
      usedWorker,
    },
  };
}

export function destroyDataSourceIngestPool(): void {
  sharedDataSourceProcessor?.destroy();
  sharedDataSourceProcessor = null;
  workerUnavailable = false;
}

const DataSourceIngestClient = {
  ingestGeoJsonOffThread,
  ingestCzmlOffThread,
  destroyDataSourceIngestPool,
};

export default DataSourceIngestClient;
