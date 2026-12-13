/**
 * Bounded-concurrency background (`latent`) pipeline pre-warm scheduler and
 * fixed-ring compilation latency tracker for WebGPU render and compute caches.
 *
 * Foreground `getPipeline()` and direct `warm()` calls remain completely
 * unthrottled and frame-independent. `WebGPUPipelineLatentWarmupQueue` enforces
 * a configurable background concurrency cap (`maxConcurrent = 2` by default)
 * and drains autonomously on microtask settlement so `Scene.requestRenderMode`
 * hibernation never stalls background compilation.
 *
 * @module WebGPURenderPipelineAsyncWarmup
 */

import type { AsyncResourceMonitor } from "./AsyncResourceMonitor.js";
import {
  isDeviceLost,
  isDeviceSuspect,
} from "./WebGPUDeviceInvalidationBus.js";
import type {
  PendingRenderPipeline,
  PipelineCacheEntry,
  PipelineVariant,
  PipelineWarmupStatsSnapshot,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineTypes.js";

const LATENCY_RING_CAPACITY = 256;
const DEFAULT_MAX_CONCURRENT_LATENT_WARMUPS = 2;

export interface LatencyPercentileSummary {
  compileCount: number;
  syncFallbacks: number;
  compileMsP50: number;
  compileMsP95: number;
  compileMsMax: number;
}

/**
 * Fixed-capacity ring buffer recording pipeline compilation wall-clock times
 * (`performance.now()` deltas) without unbounded memory growth.
 */
export class PipelineCompileLatencyTracker {
  private readonly samples = new Float64Array(LATENCY_RING_CAPACITY);
  private writeIndex = 0;
  private sampleCount = 0;
  private totalCompiles = 0;
  private maxDurationMs = 0;
  private syncFallbackCount = 0;

  recordCompileDuration(durationMs: number): void {
    const clamped =
      Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
    this.samples[this.writeIndex] = clamped;
    this.writeIndex = (this.writeIndex + 1) % LATENCY_RING_CAPACITY;
    if (this.sampleCount < LATENCY_RING_CAPACITY) {
      this.sampleCount++;
    }
    this.totalCompiles++;
    if (clamped > this.maxDurationMs) {
      this.maxDurationMs = clamped;
    }
  }

  recordSyncFallback(): void {
    this.syncFallbackCount++;
  }

  reset(): void {
    this.writeIndex = 0;
    this.sampleCount = 0;
    this.totalCompiles = 0;
    this.maxDurationMs = 0;
    this.syncFallbackCount = 0;
  }

  summarize(): LatencyPercentileSummary {
    if (this.sampleCount === 0) {
      return {
        compileCount: this.totalCompiles,
        syncFallbacks: this.syncFallbackCount,
        compileMsP50: 0,
        compileMsP95: 0,
        compileMsMax: 0,
      };
    }
    const active = Array.from(this.samples.subarray(0, this.sampleCount));
    active.sort((a, b) => a - b);
    const p50Index = Math.min(
      active.length - 1,
      Math.floor((active.length - 1) * 0.5),
    );
    const p95Index = Math.min(
      active.length - 1,
      Math.ceil((active.length - 1) * 0.95),
    );
    return {
      compileCount: this.totalCompiles,
      syncFallbacks: this.syncFallbackCount,
      compileMsP50: active[p50Index],
      compileMsP95: active[p95Index],
      compileMsMax: this.maxDurationMs,
    };
  }
}

export interface LatentWarmupTask {
  key: string;
  priority: number;
  device: GPUDevice;
  isAlreadyWarm: () => boolean;
  executeWarm: () => Promise<boolean>;
}

interface QueuedLatentEntry {
  task: LatentWarmupTask;
  sequence: number;
  generation: number;
  resolve: (compiled: boolean) => void;
}

export interface LatentWarmupQueueStats {
  queued: number;
  inFlight: number;
  completed: number;
  skippedAlreadyWarm: number;
  cancelled: number;
  failed: number;
  maxConcurrent: number;
}

/**
 * Priority-ordered, microtask-draining background pipeline pre-warm scheduler.
 * Lower numeric `priority` runs first (e.g. `0 = globe`, `10 = sky/postprocess`,
 * `20 = ocean`, `30 = cloud`).
 */
export class WebGPUPipelineLatentWarmupQueue {
  private readonly queue: QueuedLatentEntry[] = [];
  private readonly queuedKeys = new Set<string>();
  private readonly inFlightKeys = new Set<string>();
  private maxConcurrent: number;
  private inFlightCount = 0;
  private nextSequence = 0;
  private generation = 0;
  private destroyed = false;

  private completedCount = 0;
  private skippedAlreadyWarmCount = 0;
  private cancelledCount = 0;
  private failedCount = 0;

  constructor(maxConcurrent: number = DEFAULT_MAX_CONCURRENT_LATENT_WARMUPS) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  }

  setMaxConcurrent(maxConcurrent: number): void {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.pump();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  enqueue(task: LatentWarmupTask): Promise<boolean> {
    if (
      this.destroyed ||
      isDeviceLost(task.device) ||
      isDeviceSuspect(task.device)
    ) {
      this.cancelledCount++;
      return Promise.resolve(false);
    }
    if (task.isAlreadyWarm()) {
      this.skippedAlreadyWarmCount++;
      return Promise.resolve(false);
    }
    if (this.queuedKeys.has(task.key) || this.inFlightKeys.has(task.key)) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      const entry: QueuedLatentEntry = {
        task,
        sequence: this.nextSequence++,
        generation: this.generation,
        resolve,
      };
      this.queuedKeys.add(task.key);
      // Insert in priority order (ascending priority value, FIFO tie-break).
      let insertAt = this.queue.length;
      for (let i = 0; i < this.queue.length; i++) {
        const existing = this.queue[i];
        if (task.priority < existing.task.priority) {
          insertAt = i;
          break;
        }
      }
      this.queue.splice(insertAt, 0, entry);
      this.pump();
    });
  }

  cancelPending(): void {
    this.generation++;
    if (this.queue.length > 0) {
      const drained = this.queue.splice(0, this.queue.length);
      this.queuedKeys.clear();
      for (const item of drained) {
        this.cancelledCount++;
        item.resolve(false);
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelPending();
    this.inFlightKeys.clear();
  }

  getStats(): LatentWarmupQueueStats {
    return {
      queued: this.queue.length,
      inFlight: this.inFlightCount,
      completed: this.completedCount,
      skippedAlreadyWarm: this.skippedAlreadyWarmCount,
      cancelled: this.cancelledCount,
      failed: this.failedCount,
      maxConcurrent: this.maxConcurrent,
    };
  }

  private pump(): void {
    while (
      !this.destroyed &&
      this.inFlightCount < this.maxConcurrent &&
      this.queue.length > 0
    ) {
      const next = this.queue.shift()!;
      this.queuedKeys.delete(next.task.key);

      if (
        this.destroyed ||
        next.generation !== this.generation ||
        isDeviceLost(next.task.device) ||
        isDeviceSuspect(next.task.device)
      ) {
        this.cancelledCount++;
        next.resolve(false);
        continue;
      }

      if (next.task.isAlreadyWarm()) {
        this.skippedAlreadyWarmCount++;
        next.resolve(false);
        continue;
      }

      const dispatchGeneration = this.generation;
      this.inFlightCount++;
      this.inFlightKeys.add(next.task.key);

      next.task
        .executeWarm()
        .then((compiled) => {
          if (this.destroyed || dispatchGeneration !== this.generation) {
            this.cancelledCount++;
            next.resolve(false);
            return;
          }
          if (compiled) {
            this.completedCount++;
          } else {
            this.skippedAlreadyWarmCount++;
          }
          next.resolve(compiled);
        })
        .catch(() => {
          if (this.destroyed || dispatchGeneration !== this.generation) {
            this.cancelledCount++;
          } else {
            this.failedCount++;
          }
          next.resolve(false);
        })
        .finally(() => {
          this.inFlightKeys.delete(next.task.key);
          this.inFlightCount = Math.max(0, this.inFlightCount - 1);
          if (!this.destroyed) {
            this.pump();
          }
        });
    }
  }
}

export interface WarmupStatsProvider {
  getLatencySummary(): LatencyPercentileSummary;
  getCacheSize(): number;
  getWrongModuleHits?: () => number;
}

/**
 * Combine queue counters and render + compute compile-latency trackers into a
 * single diagnostic snapshot consumed by `CesiumDebug.pipelineWarmupStats()`.
 */
export function buildPipelineWarmupStatsSnapshot(
  queue: WebGPUPipelineLatentWarmupQueue | null,
  renderProvider: WarmupStatsProvider | null,
  computeProvider?: WarmupStatsProvider | null,
): PipelineWarmupStatsSnapshot {
  const q = queue?.getStats() ?? {
    queued: 0,
    inFlight: 0,
    completed: 0,
    skippedAlreadyWarm: 0,
    cancelled: 0,
    failed: 0,
    maxConcurrent: DEFAULT_MAX_CONCURRENT_LATENT_WARMUPS,
  };
  const r = renderProvider?.getLatencySummary() ?? {
    compileCount: 0,
    syncFallbacks: 0,
    compileMsP50: 0,
    compileMsP95: 0,
    compileMsMax: 0,
  };
  const c = computeProvider?.getLatencySummary() ?? {
    compileCount: 0,
    syncFallbacks: 0,
    compileMsP50: 0,
    compileMsP95: 0,
    compileMsMax: 0,
  };

  const totalCount = r.compileCount + c.compileCount;
  const p50 =
    totalCount > 0
      ? (r.compileMsP50 * r.compileCount + c.compileMsP50 * c.compileCount) /
        totalCount
      : 0;
  const p95 = Math.max(r.compileMsP95, c.compileMsP95);
  const maxMs = Math.max(r.compileMsMax, c.compileMsMax);

  return {
    backend: "webgpu",
    queued: q.queued,
    inFlight: q.inFlight,
    completed: q.completed,
    skippedAlreadyWarm: q.skippedAlreadyWarm,
    cancelled: q.cancelled,
    failed: q.failed,
    maxConcurrent: q.maxConcurrent,
    syncFallbacks: r.syncFallbacks + c.syncFallbacks,
    compileCount: totalCount,
    compileMsP50: Number(p50.toFixed(3)),
    compileMsP95: Number(p95.toFixed(3)),
    compileMsMax: Number(maxMs.toFixed(3)),
    wrongModuleHits: renderProvider?.getWrongModuleHits?.() ?? 0,
    renderCacheSize: renderProvider?.getCacheSize() ?? 0,
    computeCacheSize: computeProvider?.getCacheSize() ?? 0,
  };
}

export interface WarmAsyncHost {
  device: GPUDevice;
  destroyed: boolean;
  generation: number;
  cache: Map<string, PipelineCacheEntry>;
  pendingPipelines: Map<string, PendingRenderPipeline>;
  monitor: AsyncResourceMonitor | null;
  stats: { misses: number; pending: number; created: number };
  generateCacheKey(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): string;
  createPipelineAsync(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): Promise<GPURenderPipeline>;
  evictIfNeeded(): void;
}

/**
 * Background pipeline warmup implementation shared by `WebGPURenderPipelineCache.warmAsync`.
 */
export function warmRenderPipelineAsyncHelper(
  host: WarmAsyncHost,
  descriptor: WebGPURenderPipelineDescriptor,
  variant?: PipelineVariant,
): Promise<boolean> {
  if (
    host.destroyed ||
    isDeviceLost(host.device) ||
    isDeviceSuspect(host.device)
  ) {
    return Promise.resolve(false);
  }
  const key = host.generateCacheKey(descriptor, variant);
  if (host.cache.has(key) || host.pendingPipelines.has(key)) {
    return Promise.resolve(false);
  }
  const requestGeneration = host.generation;
  host.stats.misses++;
  const pipelinePromise = host.createPipelineAsync(descriptor, variant);
  host.pendingPipelines.set(key, { promise: pipelinePromise });
  host.stats.pending++;
  const monitorToken = host.monitor?.begin({
    kind: "render-pipeline",
    key,
    label: descriptor.name,
    priority: "background",
  });

  return pipelinePromise
    .then((pipeline) => {
      if (host.destroyed || requestGeneration !== host.generation) {
        if (monitorToken && !host.destroyed) {
          host.monitor!.resolve(monitorToken);
        }
        return false;
      }
      if (host.cache.has(key)) {
        if (monitorToken) {
          host.monitor!.resolve(monitorToken);
        }
        return false;
      }
      const now = Date.now();
      host.cache.set(key, {
        pipeline,
        descriptor,
        variant: variant || {},
        created: now,
        lastAccessed: now,
      });
      host.evictIfNeeded();
      host.stats.created++;
      if (monitorToken) {
        host.monitor!.resolve(monitorToken);
      }
      return true;
    })
    .catch((error) => {
      if (monitorToken && !host.destroyed) {
        host.monitor!.reject(monitorToken, error);
      }
      return false;
    })
    .finally(() => {
      host.pendingPipelines.delete(key);
      host.stats.pending--;
    });
}
