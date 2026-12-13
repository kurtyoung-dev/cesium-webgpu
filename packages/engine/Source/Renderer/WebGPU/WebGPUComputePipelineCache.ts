/**
 * WebGPU Compute Pipeline Cache
 *
 * Manages creation and caching of `GPUComputePipeline` objects with
 * support for:
 *   - Sync hit-check + async pipeline creation (`createComputePipelineAsync`)
 *   - Cross-renderer dedup of identical (shaderModule, entryPoint, layout)
 *     tuples, mirroring the `WebGPURenderPipelineCache` pattern
 *   - Cache statistics
 *   - Device-loss invalidation
 *
 * # Cache key
 *
 * Compute pipelines are identified by `(name, layout signature, entry
 * point)`. Unlike render pipelines, compute pipelines have no fragment
 * targets, vertex layout, multisample count, or depth-stencil — the
 * identity surface is much narrower. We hash:
 *
 *   - `descriptor.name` (caller-supplied label, e.g.
 *     `"VolumetricFog_DensityPipeline"`). Required.
 *   - `descriptor.compute.entryPoint` — different entry points always
 *     get different pipelines.
 *   - `descriptor.layout` identity — two pipelines with the same shader
 *     module + entry point but different `GPUPipelineLayout`s must
 *     materialize separately. We use `Object.is` identity rather than
 *     a structural hash because `GPUPipelineLayout` has no structural
 *     introspection API; the caller is responsible for not creating
 *     redundant layout objects.
 *   - `descriptor.compute.module` identity. Without it, compute pipelines
 *     alias on the define axis: a `ShaderDefine` flip recompiles the module
 *     but changes neither the caller-supplied `name`, nor the layout, nor the
 *     entry point, so the key would hand back the pipeline built from the
 *     previous module. Module identity comes from the render cache's shared
 *     `webgpuObjectIdentity` table, so an id means the same thing in both
 *     caches.
 *   - `descriptor.compute.constants` — pipeline-overridable constants are
 *     baked into the pipeline.
 *
 * # Adoption
 *
 * Compute pipeline consumers in CesiumJS WebGPU:
 *   - WebGPUWeatherRenderer — reset/update/emit (3 pipelines)
 *   - WebGPUVolumetricFogRenderer — density/scattering/integrate (3 pipelines)
 *   - WebGPUAutoExposure — histogram/avgLuminance (2-3 pipelines)
 *   - WebGPUGPUCuller — frustum culling (1 pipeline)
 *   - WebGPUPointCloudLODProcessor — LOD compute (1 pipeline)
 *
 * Each consumer's `device.createComputePipeline()` calls route through
 * `getPipeline()` so identical (label, layout, entryPoint) tuples
 * across renderer instances or context lifetimes share one pipeline.
 *
 * # Lifecycle
 *
 * One cache per `GPUDevice`. Cleared on device loss via
 * `WebGPUContext.onDeviceInvalidated` (see `WebGPUContext.ts`).
 *
 * @module WebGPUComputePipelineCache
 * @private
 */

import type { AsyncResourceMonitor } from "./AsyncResourceMonitor.js";
import {
  clearDeviceSuspect,
  isDeviceFailureSignal,
  isDeviceLost,
  isDeviceSuspect,
  markDeviceSuspect,
} from "./WebGPUDeviceInvalidationBus.js";
import {
  PipelineCompileLatencyTracker,
  WebGPUPipelineLatentWarmupQueue,
  type WarmupStatsProvider,
} from "./WebGPURenderPipelineAsyncWarmup.js";
import { webgpuObjectIdentity } from "./WebGPURenderPipelineCache.js";

/**
 * Compute pipeline descriptor (cache-friendly form). Mirrors WebGPU's
 * `GPUComputePipelineDescriptor` minus the auto-layout option, which
 * the cache cannot dedupe correctly because `"auto"` resolves to a
 * unique pipeline layout per pipeline.
 */
export interface WebGPUComputePipelineDescriptor {
  /**
   * Unique name/identifier for this pipeline. Used as the leading part
   * of the cache key, so identical pipelines from different call sites
   * MUST share a name to dedupe.
   */
  name: string;

  /**
   * Pipeline layout. May be `"auto"` for one-off pipelines that don't
   * benefit from cross-renderer dedup; in that case the cache treats
   * each call as a fresh pipeline (no dedup, but still tracked).
   */
  layout: GPUPipelineLayout | "auto";

  /**
   * Compute stage descriptor — module + entry point + optional
   * pipeline constants.
   */
  compute: {
    module: GPUShaderModule;
    entryPoint: string;
    constants?: Record<string, number>;
  };
}

/**
 * Cache statistics surface.
 */
export interface ComputePipelineCacheStats {
  hits: number;
  misses: number;
  created: number;
  pending: number;
  size: number;
  hitRate: number;
}

/**
 * Internal cache entry — owns the pipeline and the descriptor for
 * traceability.
 */
interface ComputePipelineCacheEntry {
  pipeline: GPUComputePipeline;
  descriptor: WebGPUComputePipelineDescriptor;
  created: number;
}

/**
 * WebGPU Compute Pipeline Cache
 *
 * One instance per `GPUDevice`. Routed through
 * `WebGPUContext.webgpuComputePipelineCache` (lazy-instantiated, dropped
 * on device loss).
 */
export class WebGPUComputePipelineCache implements WarmupStatsProvider {
  private device: GPUDevice;
  private cache: Map<string, ComputePipelineCacheEntry>;
  private pendingPipelines: Map<string, Promise<GPUComputePipeline>>;
  private logPrefix: string;
  // See the render-pipeline cache for the wakeup-event rationale.
  private monitor: AsyncResourceMonitor | null;
  // Throttle to one report per cache; see the render-pipeline cache.
  private lostDeviceRefusalReported = false;
  private generation = 0;
  private destroyed = false;
  private readonly latencyTracker = new PipelineCompileLatencyTracker();
  private latentQueue: WebGPUPipelineLatentWarmupQueue;
  private ownsLatentQueue = true;

  // Layout-identity table: maps a `GPUPipelineLayout` (or the literal
  // string "auto") to a stable integer the cache key can include. Built
  // lazily as new layouts are observed; cleared on device loss with the
  // rest of the cache.
  private layoutIdentityCounter: number = 0;
  private layoutIdentityMap: Map<GPUPipelineLayout | "auto", number> =
    new Map();

  // Statistics
  private stats = {
    hits: 0,
    misses: 0,
    created: 0,
    pending: 0,
    syncFallbacks: 0,
  };

  /**
   * Create a new compute pipeline cache.
   *
   * @param device GPUDevice for creating pipelines
   * @param contextId Owning context's id for multi-context error
   *   attribution. Optional — defaults to a generic prefix.
   * @param monitor Optional async resource monitor for wakeup signaling.
   * @param sharedLatentQueue Optional shared latent warmup queue.
   */
  constructor(
    device: GPUDevice,
    contextId?: string,
    monitor?: AsyncResourceMonitor | null,
    sharedLatentQueue?: WebGPUPipelineLatentWarmupQueue | null,
  ) {
    this.device = device;
    this.cache = new Map();
    this.pendingPipelines = new Map();
    this.logPrefix = contextId
      ? `[CesiumJS:webgpu:${contextId}:compute-pipeline-cache]`
      : `[CesiumJS:webgpu:compute-pipeline-cache]`;
    this.monitor = monitor ?? null;
    if (sharedLatentQueue) {
      this.latentQueue = sharedLatentQueue;
      this.ownsLatentQueue = false;
    } else {
      this.latentQueue = new WebGPUPipelineLatentWarmupQueue();
      this.ownsLatentQueue = true;
    }
  }

  /** Phase 2 helper — see `WebGPURenderPipelineCache.setAsyncResourceMonitor`. */
  setAsyncResourceMonitor(monitor: AsyncResourceMonitor | null): void {
    this.monitor = monitor;
  }

  /**
   * Get or create a compute pipeline. Returns the existing pipeline if
   * cached; otherwise creates one async via
   * `device.createComputePipelineAsync()`.
   *
   * @param descriptor Compute pipeline descriptor
   * @returns Promise resolving to the compute pipeline
   */
  async getPipeline(
    descriptor: WebGPUComputePipelineDescriptor,
  ): Promise<GPUComputePipeline> {
    const key = this.generateCacheKey(descriptor);

    // Check cache
    const cached = this.cache.get(key);
    if (cached) {
      this.stats.hits++;
      return cached.pipeline;
    }

    // Check pending
    const pending = this.pendingPipelines.get(key);
    if (pending) {
      return pending;
    }

    // Create new pipeline
    this.stats.misses++;
    const requestGeneration = this.generation;
    const pipelinePromise = this.createPipelineAsync(descriptor);
    this.pendingPipelines.set(key, pipelinePromise);
    this.stats.pending++;
    const monitorToken = this.monitor?.begin({
      kind: "compute-pipeline",
      key: `compute|${key}`,
      label: descriptor.name,
    });

    try {
      const pipeline = await pipelinePromise;
      if (this.destroyed || requestGeneration !== this.generation) {
        if (monitorToken && !this.destroyed) {
          this.monitor!.resolve(monitorToken);
        }
        return pipeline;
      }

      if (!this.cache.has(key)) {
        this.cache.set(key, {
          pipeline,
          descriptor,
          created: Date.now(),
        });
        this.stats.created++;
      }
      if (monitorToken) {
        this.monitor!.resolve(monitorToken);
      }
      return pipeline;
    } catch (error) {
      if (monitorToken && !this.destroyed) {
        this.monitor!.reject(monitorToken, error);
      }
      throw error;
    } finally {
      this.pendingPipelines.delete(key);
      this.stats.pending--;
    }
  }

  /**
   * Speculative background compute pipeline pre-cook.
   */
  warm(descriptor: WebGPUComputePipelineDescriptor): void {
    void this.warmAsync(descriptor);
  }

  /**
   * Promise-returning background compute pipeline pre-cook. Guards against
   * overwriting an entry materialized synchronously via `getOrCreateSync`
   * while async compilation was in flight.
   */
  warmAsync(descriptor: WebGPUComputePipelineDescriptor): Promise<boolean> {
    if (
      this.destroyed ||
      isDeviceLost(this.device) ||
      isDeviceSuspect(this.device)
    ) {
      return Promise.resolve(false);
    }
    const key = this.generateCacheKey(descriptor);
    if (this.cache.has(key) || this.pendingPipelines.has(key)) {
      return Promise.resolve(false);
    }
    const requestGeneration = this.generation;
    this.stats.misses++;
    const pipelinePromise = this.createPipelineAsync(descriptor);
    this.pendingPipelines.set(key, pipelinePromise);
    this.stats.pending++;
    const monitorToken = this.monitor?.begin({
      kind: "compute-pipeline",
      key: `compute|${key}`,
      label: descriptor.name,
      priority: "background",
    });

    return pipelinePromise
      .then((pipeline) => {
        if (this.destroyed || requestGeneration !== this.generation) {
          if (monitorToken && !this.destroyed) {
            this.monitor!.resolve(monitorToken);
          }
          return false;
        }
        if (this.cache.has(key)) {
          if (monitorToken) {
            this.monitor!.resolve(monitorToken);
          }
          return false;
        }
        this.cache.set(key, {
          pipeline,
          descriptor,
          created: Date.now(),
        });
        this.stats.created++;
        if (monitorToken) {
          this.monitor!.resolve(monitorToken);
        }
        return true;
      })
      .catch((error) => {
        if (monitorToken && !this.destroyed) {
          this.monitor!.reject(monitorToken, error);
        }
        return false;
      })
      .finally(() => {
        this.pendingPipelines.delete(key);
        this.stats.pending--;
      });
  }

  /**
   * Enqueue a compute pipeline onto the bounded `latent` background pre-warm
   * queue (`maxConcurrent <= 2`, autonomous microtask drain).
   */
  enqueueLatentWarmup(
    descriptor: WebGPUComputePipelineDescriptor,
    priority: number = 20,
  ): Promise<boolean> {
    const key = `compute|${this.generateCacheKey(descriptor)}`;
    return this.latentQueue.enqueue({
      key,
      priority,
      device: this.device,
      isAlreadyWarm: () => {
        const currentKey = this.generateCacheKey(descriptor);
        return (
          this.cache.has(currentKey) || this.pendingPipelines.has(currentKey)
        );
      },
      executeWarm: () => this.warmAsync(descriptor),
    });
  }

  getLatencySummary() {
    return this.latencyTracker.summarize();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  getSyncFallbackCount(): number {
    return this.stats.syncFallbacks;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Get a pipeline synchronously. Returns the existing pipeline if
   * cached, undefined otherwise.
   */
  getPipelineSync(
    descriptor: WebGPUComputePipelineDescriptor,
  ): GPUComputePipeline | undefined {
    const key = this.generateCacheKey(descriptor);
    const cached = this.cache.get(key);

    if (cached) {
      this.stats.hits++;
      return cached.pipeline;
    }

    this.stats.misses++;
    return undefined;
  }

  /**
   * Synchronous get-or-create. Returns the cached pipeline if hit;
   * otherwise creates one synchronously via `device.createComputePipeline()`,
   * records a `syncFallbacks` event, and registers it for future dedup.
   */
  getOrCreateSync(
    descriptor: WebGPUComputePipelineDescriptor,
  ): GPUComputePipeline {
    const key = this.generateCacheKey(descriptor);
    const cached = this.cache.get(key);
    if (cached) {
      this.stats.hits++;
      return cached.pipeline;
    }

    this.stats.misses++;
    this.stats.syncFallbacks++;
    this.latencyTracker.recordSyncFallback();
    const gpuDesc: GPUComputePipelineDescriptor = {
      label: descriptor.name,
      layout: descriptor.layout,
      compute: {
        module: descriptor.compute.module,
        entryPoint: descriptor.compute.entryPoint,
        constants: descriptor.compute.constants,
      },
    };
    const compileStartMs =
      typeof performance !== "undefined" ? performance.now() : 0;
    const pipeline = this.device.createComputePipeline(gpuDesc);
    if (typeof performance !== "undefined") {
      this.latencyTracker.recordCompileDuration(
        performance.now() - compileStartMs,
      );
    }
    this.cache.set(key, {
      pipeline,
      descriptor,
      created: Date.now(),
    });
    this.stats.created++;
    return pipeline;
  }

  /**
   * Build the underlying GPU descriptor and create the pipeline.
   */
  private async createPipelineAsync(
    descriptor: WebGPUComputePipelineDescriptor,
  ): Promise<GPUComputePipeline> {
    if (isDeviceLost(this.device)) {
      if (!this.lostDeviceRefusalReported) {
        this.lostDeviceRefusalReported = true;
        console.error(
          `${this.logPrefix} Device lost - refusing pipeline creation ` +
            `(first refusal: "${descriptor.name}"). Pipelines resume on the ` +
            `replacement device.`,
        );
      }
      throw new Error(
        `Cannot create pipeline "${descriptor.name}": the GPUDevice is lost.`,
      );
    }

    const gpuDesc: GPUComputePipelineDescriptor = {
      label: descriptor.name,
      layout: descriptor.layout,
      compute: {
        module: descriptor.compute.module,
        entryPoint: descriptor.compute.entryPoint,
        constants: descriptor.compute.constants,
      },
    };
    const compileStartMs =
      typeof performance !== "undefined" ? performance.now() : 0;

    try {
      const pipeline = await this.device.createComputePipelineAsync(gpuDesc);
      if (typeof performance !== "undefined") {
        this.latencyTracker.recordCompileDuration(
          performance.now() - compileStartMs,
        );
      }
      clearDeviceSuspect(this.device);
      return pipeline;
    } catch (error) {
      if (isDeviceFailureSignal(error)) {
        markDeviceSuspect(this.device);
      }
      console.error(
        `${this.logPrefix} Failed to create pipeline "${descriptor.name}":`,
        error,
      );
      throw error;
    }
  }

  /**
   * Resolve a stable integer for a pipeline layout's identity.
   * `"auto"` always gets a fresh integer so two `"auto"` callers never
   * dedupe (they MUST get distinct pipelines because each `"auto"`
   * pipeline has its own derived layout).
   */
  private layoutIdentityFor(layout: GPUPipelineLayout | "auto"): number {
    if (layout === "auto") {
      // `"auto"` cannot be deduped — return a fresh sentinel so the key
      // never collides with another "auto" caller.
      return -1 - this.layoutIdentityCounter++;
    }
    let id = this.layoutIdentityMap.get(layout);
    if (id === undefined) {
      id = this.layoutIdentityCounter++;
      this.layoutIdentityMap.set(layout, id);
    }
    return id;
  }

  /**
   * Generate a stable cache key for the descriptor. Includes the name
   * (callers must keep names stable for dedup), layout identity, shader
   * MODULE identity, and entry point.
   *
   * The `m:` segment is what
   * makes a define flip a keyed miss rather than a silent alias. It costs one
   * `WeakMap.get` (no allocation) on a path that already builds a template
   * string, and it cannot cost hit rate: `WebGPUShaderModuleCache` returns the
   * same object for the same `(sourceId, defines, definesHi, keySalt)`, so a
   * genuinely identical dispatch still lands on the same id.
   */
  private generateCacheKey(
    descriptor: WebGPUComputePipelineDescriptor,
  ): string {
    const layoutId = this.layoutIdentityFor(descriptor.layout);
    const moduleId = webgpuObjectIdentity(descriptor.compute?.module);
    let constantsKey = "";
    const constants = descriptor.compute.constants;
    if (constants) {
      const keys = Object.keys(constants);
      if (keys.length > 0) {
        keys.sort();
        constantsKey = `|c:${keys.map((k) => `${k}=${constants[k]}`).join(",")}`;
      }
    }
    return `${descriptor.name}|l:${layoutId}|m:${moduleId}|e:${descriptor.compute.entryPoint}${constantsKey}`;
  }

  /**
   * Get cache statistics.
   */
  getStats(): ComputePipelineCacheStats {
    const total = this.stats.hits + this.stats.misses;
    const hitRate = total > 0 ? this.stats.hits / total : 0;

    return {
      hits: this.stats.hits,
      misses: this.stats.misses,
      created: this.stats.created,
      pending: this.stats.pending,
      size: this.cache.size,
      hitRate,
    };
  }

  /**
   * Clear all cached pipelines. Stats reset; pending promises stay
   * (they'll resolve into a now-empty cache, which is fine — the next
   * call will see a cache miss and create fresh).
   */
  clear(): void {
    this.generation++;
    if (this.ownsLatentQueue) {
      this.latentQueue.cancelPending();
    }
    this.cache.clear();
    this.pendingPipelines.clear();
    this.layoutIdentityMap.clear();
    this.layoutIdentityCounter = 0;
    this.latencyTracker.reset();
    this.stats.hits = 0;
    this.stats.misses = 0;
    this.stats.created = 0;
    this.stats.syncFallbacks = 0;
  }

  /**
   * Destroy the cache and release resources. Called on device loss.
   */
  destroy(): void {
    this.destroyed = true;
    this.generation++;
    if (this.ownsLatentQueue) {
      this.latentQueue.destroy();
    }
    this.cache.clear();
    this.pendingPipelines.clear();
    this.layoutIdentityMap.clear();
  }

  /**
   * Diagnostic — list of cached pipeline names.
   */
  getCachedPipelineNames(): string[] {
    return Array.from(this.cache.values()).map(
      (entry) => entry.descriptor.name,
    );
  }

  /**
   * Whether a given descriptor is currently cached. Cheap — uses the
   * same key generator as `getPipeline`.
   */
  has(descriptor: WebGPUComputePipelineDescriptor): boolean {
    const key = this.generateCacheKey(descriptor);
    return this.cache.has(key);
  }
}

export default WebGPUComputePipelineCache;
