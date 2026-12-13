/**
 * Off-thread JSON and `tileset.json` ingest coordinator backed by a pooled
 * {@link TaskProcessor} (`Workers/ingest3DTileJson.js`) and cooperative
 * {@link FrameBudgetYielder} hierarchy walks.
 *
 * Offloads multi-megabyte `tileset.json`, glTF JSON, and `.subtree` metadata
 * `TextDecoder` + `JSON.parse` work off the main UI thread when payload sizes
 * exceed `minOffThreadBytes` (default `64 KiB`), falling back transparently to
 * synchronous parsing when Web Workers are unavailable or the worker queue is
 * saturated.
 *
 * @module TileJsonIngestClient
 */

import Resource from "../Core/Resource.js";
import TaskProcessor from "../Core/TaskProcessor.js";
import { FrameBudgetYielder } from "../Core/YieldScheduler.js";

export interface TileJsonSummary {
  tileCount: number;
  contentUriCount: number;
  maxDepth: number;
  hasImplicitTiling: boolean;
  byteLength: number;
}

export interface TileJsonIngestResult<T = Record<string, unknown>> {
  json: T;
  summary: TileJsonSummary;
  usedWorker: boolean;
}

export interface TileJsonIngestOptions {
  minOffThreadBytes?: number;
  useWorker?: boolean;
  budgetMs?: number;
}

const DEFAULT_MIN_OFF_THREAD_BYTES = 65536;

let sharedTileJsonProcessor: TaskProcessor | null = null;
let workerDisabled = false;
let workerTasksCompleted = 0;
let mainThreadFallbacks = 0;

function getSharedProcessor(): TaskProcessor | null {
  if (
    workerDisabled ||
    typeof window === "undefined" ||
    typeof Worker === "undefined"
  ) {
    return null;
  }
  if (!sharedTileJsonProcessor) {
    sharedTileJsonProcessor = new TaskProcessor("ingest3DTileJson", 2);
  }
  return sharedTileJsonProcessor;
}

function decodeSyncUtf8(buffer: ArrayBuffer): string {
  if (typeof TextDecoder !== "undefined") {
    return new TextDecoder("utf-8").decode(new Uint8Array(buffer));
  }
  const view = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < view.length; i++) {
    out += String.fromCharCode(view[i]);
  }
  return out;
}

function computeSummarySync(
  parsed: Record<string, unknown>,
  byteLength: number,
): TileJsonSummary {
  const root = parsed?.root as Record<string, unknown> | undefined;
  let tileCount = 0;
  let contentUriCount = 0;
  let maxDepth = 0;
  const stack: Array<{ node: Record<string, unknown>; depth: number }> = root
    ? [{ node: root, depth: 1 }]
    : [];

  while (stack.length > 0) {
    const item = stack.pop()!;
    tileCount++;
    if (item.depth > maxDepth) {
      maxDepth = item.depth;
    }
    const content = item.node.content as Record<string, unknown> | undefined;
    if (content && (content.uri || content.url)) {
      contentUriCount++;
    }
    if (Array.isArray(item.node.contents)) {
      contentUriCount += item.node.contents.length;
    }
    if (Array.isArray(item.node.children)) {
      for (const child of item.node.children) {
        if (child && typeof child === "object") {
          stack.push({
            node: child as Record<string, unknown>,
            depth: item.depth + 1,
          });
        }
      }
    }
  }

  const extensions = root?.extensions as Record<string, unknown> | undefined;
  const hasImplicitTiling = Boolean(
    root?.implicitTiling || extensions?.["3DTILES_implicit_tiling"],
  );

  return {
    tileCount,
    contentUriCount,
    maxDepth,
    hasImplicitTiling,
    byteLength,
  };
}

/**
 * Parse a UTF-8 `ArrayBuffer` or JSON string on the `ingest3DTileJson` worker
 * pool when its size meets `minOffThreadBytes`, falling back cleanly to the
 * current thread when below threshold or in non-worker environments.
 */
export async function parseJsonPayloadOffThread<T = Record<string, unknown>>(
  payload: ArrayBuffer | string,
  options: TileJsonIngestOptions = {},
): Promise<TileJsonIngestResult<T>> {
  const minBytes = options.minOffThreadBytes ?? DEFAULT_MIN_OFF_THREAD_BYTES;
  const byteLength =
    typeof payload === "string"
      ? typeof TextEncoder !== "undefined"
        ? new TextEncoder().encode(payload).byteLength
        : payload.length
      : payload.byteLength;

  if (options.useWorker !== false && byteLength >= minBytes) {
    const processor = getSharedProcessor();
    if (processor) {
      try {
        const transferList: ArrayBuffer[] = [];
        let workerPayload: ArrayBuffer | string = payload;
        if (payload instanceof ArrayBuffer) {
          const cloned = payload.slice(0);
          workerPayload = cloned;
          transferList.push(cloned);
        } else if (typeof TextEncoder !== "undefined") {
          const encoded = new TextEncoder().encode(payload);
          workerPayload = encoded.buffer;
          transferList.push(encoded.buffer);
        }
        const taskPromise = processor.scheduleTask(
          { payload: workerPayload, includeSummary: true },
          transferList,
        );
        if (taskPromise) {
          const workerOut = (await taskPromise) as {
            json: T;
            summary: TileJsonSummary;
          };
          workerTasksCompleted++;
          return {
            json: workerOut.json,
            summary: workerOut.summary,
            usedWorker: true,
          };
        }
      } catch {
        workerDisabled = true;
        sharedTileJsonProcessor?.destroy();
        sharedTileJsonProcessor = null;
      }
    }
  }

  mainThreadFallbacks++;
  const text = typeof payload === "string" ? payload : decodeSyncUtf8(payload);
  const json = JSON.parse(text) as T;
  const summary = computeSummarySync(
    json as unknown as Record<string, unknown>,
    byteLength,
  );
  return {
    json,
    summary,
    usedWorker: false,
  };
}

/**
 * Fetch a `tileset.json` or `.subtree` JSON resource as a binary `ArrayBuffer`
 * (avoiding main-thread UTF-16 string allocation) and parse it through the
 * off-thread worker pool.
 */
export async function loadAndParseTileJson<T = Record<string, unknown>>(
  resourceOrUrl: Resource | string,
  options: TileJsonIngestOptions = {},
): Promise<TileJsonIngestResult<T>> {
  const resource = Resource.createIfNeeded(resourceOrUrl);
  const jsonResource = resource.clone();
  const existingHeaders =
    (jsonResource as unknown as { headers?: Record<string, string> }).headers ??
    {};
  (jsonResource as unknown as { headers: Record<string, string> }).headers = {
    Accept: "application/json,*/*;q=0.01",
    ...existingHeaders,
  };
  const bufferPromise = jsonResource.fetchArrayBuffer();
  if (!bufferPromise) {
    throw new Error("Tile JSON request was throttled by RequestScheduler.");
  }
  const arrayBuffer = await bufferPromise;
  return parseJsonPayloadOffThread<T>(arrayBuffer, options);
}

/**
 * Walk a parsed 3D Tiles JSON tree cooperatively, yielding via
 * `scheduler.yield()` whenever a slice reaches `budgetMs` (`12 ms` default) so
 * large explicit trees never stall input responsiveness.
 */
export async function walkTileHierarchyCooperatively(
  rootTileJson: Record<string, unknown> | null | undefined,
  visit: (tileJson: Record<string, unknown>, depth: number) => void,
  budgetMs: number = 12,
): Promise<{ visitedCount: number; yieldCount: number }> {
  if (!rootTileJson || typeof rootTileJson !== "object") {
    return { visitedCount: 0, yieldCount: 0 };
  }
  const yielder = new FrameBudgetYielder(budgetMs);
  const queue: Array<{ node: Record<string, unknown>; depth: number }> = [
    { node: rootTileJson, depth: 0 },
  ];
  let head = 0;
  let visitedCount = 0;

  while (head < queue.length) {
    const current = queue[head++];
    visit(current.node, current.depth);
    visitedCount++;

    if (Array.isArray(current.node.children)) {
      for (const child of current.node.children) {
        if (child && typeof child === "object") {
          queue.push({
            node: child as Record<string, unknown>,
            depth: current.depth + 1,
          });
        }
      }
    }

    if ((visitedCount & 63) === 0) {
      await yielder.maybeYield();
    }
  }

  return {
    visitedCount,
    yieldCount: yielder.yieldCount,
  };
}

export function getTileJsonIngestStatistics(): {
  workerTasksCompleted: number;
  mainThreadFallbacks: number;
  workerDisabled: boolean;
} {
  return {
    workerTasksCompleted,
    mainThreadFallbacks,
    workerDisabled,
  };
}

export function destroyTileJsonIngestPool(): void {
  sharedTileJsonProcessor?.destroy();
  sharedTileJsonProcessor = null;
  workerDisabled = false;
}

const TileJsonIngestClient = {
  parseJsonPayloadOffThread,
  loadAndParseTileJson,
  walkTileHierarchyCooperatively,
  getTileJsonIngestStatistics,
  destroyTileJsonIngestPool,
};

export default TileJsonIngestClient;
