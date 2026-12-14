/**
 * Manages async/sync creation, variant caching, stats, and hot-reload of
 * `GPURenderPipeline` objects.
 *
 * @module WebGPURenderPipelineCache
 */

import type {
  AsyncResourceMonitor,
  AsyncResourcePriority,
} from "./AsyncResourceMonitor.js";
import {
  clearDeviceSuspect,
  isDeviceDestroyed,
  isDeviceFailureSignal,
  isDeviceLost,
  isDeviceSuspect,
  markDeviceSuspect,
} from "./WebGPUDeviceInvalidationBus.js";
import {
  PipelineCompileLatencyTracker,
  WebGPUPipelineLatentWarmupQueue,
  buildPipelineWarmupStatsSnapshot,
  warmRenderPipelineAsyncHelper,
  type WarmAsyncHost,
  type WarmupStatsProvider,
} from "./WebGPURenderPipelineAsyncWarmup.js";
import {
  buildRenderPipelineGpuDescriptor,
  generateRenderPipelineCacheKeyParts,
} from "./WebGPURenderPipelineDescriptorBuilder.js";
import type {
  PendingRenderPipeline,
  PipelineCacheEntry,
  PipelineCacheStats,
  PipelineCacheVariantInfo,
  PipelineVariant,
  PipelineWarmupStatsSnapshot,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineTypes.js";

export type {
  PipelineCacheStats,
  PipelineCacheVariantInfo,
  PipelineVariant,
  PipelineWarmupStatsSnapshot,
  WebGPURenderPipelineDescriptor,
};

/**
 * Stable integer identity for GPU objects that participate in pipeline
 * identity but expose no structural introspection API.
 */
const gpuObjectIdentity = new WeakMap<object, number>();
let nextGpuObjectId = 1;

/**
 * Resolve (and memoize) the identity integer for a GPU object.
 *
 * @param obj the object to identify, or null/undefined for "absent"
 * @returns a stable positive integer, or 0 when the object is absent
 */
export function webgpuObjectIdentity(obj: object | undefined | null): number {
  if (obj === undefined || obj === null) {
    return 0;
  }
  let id = gpuObjectIdentity.get(obj);
  if (id === undefined) {
    id = nextGpuObjectId++;
    gpuObjectIdentity.set(obj, id);
  }
  return id;
}

const DEFAULT_MAX_SIZE = 1024;

/**
 * A leading creation shorter than this says nothing about whether the browser
 * reuses a compiled fragment stage: the creations that waited for it would be
 * quick either way. Milliseconds.
 */
const STAGE_REUSE_JUDGED_LEADER_MS = 500;

/**
 * A creation that waited for its fragment stage and still took this share of
 * its leader's time is read as having compiled the stage for itself.
 */
const STAGE_REUSE_FOLLOWER_SHARE = 0.5;

/**
 * Whether a user agent names a browser in which a pipeline has been measured
 * to reuse a fragment stage that was compiled for another pipeline: a Chromium
 * browser on Windows. Nothing is known about the others, and where a compiled
 * stage is not reused, creating pipelines one after another only delays them.
 *
 * @param userAgent - The user agent to read; this runtime's by default
 * @returns Whether creations that share a fragment stage are sent to the
 *   device one after another by default
 */
export function fragmentStageReuseExpected(
  userAgent: string = globalThis.navigator?.userAgent ?? "",
): boolean {
  // Every Chromium browser, headless ones included, names "Chrome/".
  return userAgent.includes("Windows NT") && userAgent.includes("Chrome/");
}

/** Options of a {@link WebGPURenderPipelineCache}. */
export interface WebGPURenderPipelineCacheOptions {
  /**
   * Whether creations that share a fragment stage are sent to the device one
   * after another. Defaults to {@link fragmentStageReuseExpected}.
   */
  readonly sequenceSharedFragmentStages?: boolean;
  /**
   * The clock a creation's time is read from, in milliseconds. Defaults to
   * `performance.now`.
   */
  readonly clock?: () => number;
}

/**
 * WebGPU Render Pipeline Cache
 *
 * Manages render pipeline creation and caching with support for variants
 */
export class WebGPURenderPipelineCache implements WarmupStatsProvider {
  private device: GPUDevice;
  private cache: Map<string, PipelineCacheEntry>;
  private pendingPipelines: Map<string, PendingRenderPipeline>;
  private logPrefix: string;
  private maxSize: number;
  private monitor: AsyncResourceMonitor | null;
  private lostDeviceRefusalReported = false;
  // The creation that is compiling a fragment stage right now, by shader
  // module and entry point, as a promise that settles when it does. A browser
  // reuses a shader stage once it is compiled, but compiles it again for every
  // pipeline that asks while that compile is still running. A creation whose
  // fragment stage is already being compiled therefore waits for that one, and
  // then finds the stage compiled. Each promise settles with the time its
  // creation took, or with undefined when it failed.
  private fragmentStageLeaders = new WeakMap<
    GPUShaderModule,
    Map<string, Promise<number | undefined>>
  >();
  // Whether creations that share a fragment stage are sent one after another.
  // On only where the browser is known to reuse a compiled stage.
  private readonly sequenceSharedFragmentStages: boolean;
  // The fragment stages this cache no longer sequences, by shader module and
  // entry point: a creation that waited for one still took a large share of
  // its leader's time. Where a compiled stage is not reused, waiting only
  // delays a follower by its leader's compile. A follower is also slow when
  // the device was busy with something else while it compiled, which says
  // nothing about any other stage, so the reading ends the rule for the stage
  // it was taken on and for no other.
  private fragmentStagesEnded = new WeakMap<GPUShaderModule, Set<string>>();
  private fragmentStagesEndedCount = 0;
  private fragmentStageWaits = 0;
  private clock: () => number;
  private generation = 0;
  private _cacheRevision = 0;
  private destroyed = false;
  private readonly latencyTracker = new PipelineCompileLatencyTracker();
  private readonly latentQueue = new WebGPUPipelineLatentWarmupQueue();

  // Statistics
  private stats = {
    hits: 0,
    misses: 0,
    created: 0,
    pending: 0,
    evicted: 0,
    wrongModuleHits: 0,
  };

  /**
   * Create a new pipeline cache
   *
   * @param device - GPUDevice for creating pipelines
   * @param contextId - Owning context's id for multi-context error attribution
   * @param maxSize - LRU cap (defaults to DEFAULT_MAX_SIZE)
   * @param monitor - Optional async resource monitor for wakeup signaling
   * @param options - How creations that share a fragment stage are sent
   */
  constructor(
    device: GPUDevice,
    contextId?: string,
    maxSize?: number,
    monitor?: AsyncResourceMonitor | null,
    options?: WebGPURenderPipelineCacheOptions,
  ) {
    this.device = device;
    this.cache = new Map();
    this.pendingPipelines = new Map();
    this.logPrefix = contextId
      ? `[CesiumJS:webgpu:${contextId}:pipeline-cache]`
      : `[CesiumJS:webgpu:pipeline-cache]`;
    this.maxSize = maxSize ?? DEFAULT_MAX_SIZE;
    this.monitor = monitor ?? null;
    this.sequenceSharedFragmentStages =
      options?.sequenceSharedFragmentStages ?? fragmentStageReuseExpected();
    this.clock = options?.clock ?? (() => performance.now());
  }

  /**
   * Phase 2 helper — wire the cache to a monitor after construction.
   * Used when the cache outlives a transient monitor instance (it
   * doesn't today, but device-loss recovery may swap monitors in a
   * future phase). Idempotent.
   */
  setAsyncResourceMonitor(monitor: AsyncResourceMonitor | null): void {
    this.monitor = monitor;
  }

  /**
   * Set the LRU cap. Shrinking below the current size triggers
   * immediate eviction of the oldest entries.
   */
  setMaxSize(maxSize: number): void {
    this.maxSize = Math.max(1, Math.floor(maxSize));
    this.evictIfNeeded();
  }

  /**
   * Mark an entry as most-recently-used by re-inserting it at the end
   * of the Map (Map preserves insertion order, so the first entry is
   * the LRU candidate). Updates `lastAccessed` for diagnostics.
   */
  private touch(key: string, entry: PipelineCacheEntry): void {
    entry.lastAccessed = Date.now();
    // Re-insert: delete + set keeps the entry at the tail of insertion
    // order. O(1) amortized on V8/SpiderMonkey/JSC.
    this.cache.delete(key);
    this.cache.set(key, entry);
  }

  /**
   * Evict oldest entries (front of insertion order) until the cache
   * size is within the cap. Called after every insertion and on
   * `setMaxSize` shrinks. GPURenderPipeline objects don't have an
   * explicit `destroy()` in WebGPU — dropping the JS reference is what
   * lets the implementation reclaim them, so we just delete the entry.
   */
  private evictIfNeeded(): void {
    if (this.cache.size <= this.maxSize) {
      return;
    }
    const it = this.cache.keys();
    while (this.cache.size > this.maxSize) {
      const next = it.next();
      if (next.done) {
        break;
      }
      this.cache.delete(next.value);
      this.stats.evicted++;
    }
  }

  /**
   * Get or create a render pipeline
   *
   * @param descriptor - Pipeline descriptor
   * @param variant - Pipeline variant configuration (optional)
   * @param priority - A background request has an already drawable substitute.
   * @returns Render pipeline (sync if cached, async if needs creation)
   */
  async getPipeline(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
    priority: AsyncResourcePriority = "foreground",
  ): Promise<GPURenderPipeline> {
    const key = this.generateCacheKey(descriptor, variant);

    // Check cache
    const cached = this.cache.get(key);
    if (cached) {
      this.stats.hits++;
      this.noteWrongModuleHit(cached, descriptor);
      this.touch(key, cached);
      return cached.pipeline;
    }

    // Check pending
    const pending = this.pendingPipelines.get(key);
    if (pending) {
      if (priority === "foreground") {
        this.monitor?.promoteToForeground(key);
      }
      return this.joinPendingPipeline(pending);
    }

    return this.createMissingPipeline(key, descriptor, variant, priority);
  }

  /** Synchronous reentry joins the reservation before the native promise exists. */
  private joinPendingPipeline(
    pending: PendingRenderPipeline,
  ): Promise<GPURenderPipeline> {
    pending.promise ??= new Promise<GPURenderPipeline>((resolve) => {
      pending.attachCreation = resolve;
    });
    return pending.promise;
  }

  /** Own reservation, compilation and publication for demand and speculative requests. */
  private async createMissingPipeline(
    key: string,
    descriptor: WebGPURenderPipelineDescriptor,
    variant: PipelineVariant | undefined,
    priority: AsyncResourcePriority,
    reservation: PendingRenderPipeline = {},
  ): Promise<GPURenderPipeline> {
    this.pendingPipelines.set(key, reservation);
    this.stats.misses++;
    this.stats.pending++;
    const requestGeneration = this.generation;
    const monitorToken = this.monitor?.begin({
      kind: "render-pipeline",
      key,
      label: descriptor.name,
      priority,
    });
    const pipelinePromise = this.createPipelineAsync(descriptor, variant);
    reservation.attachCreation?.(pipelinePromise);
    reservation.attachCreation = undefined;
    reservation.promise ??= pipelinePromise;
    let rejection: unknown;

    try {
      const pipeline = await pipelinePromise;
      if (this.destroyed || requestGeneration !== this.generation) {
        if (monitorToken) {
          this.monitor!.resolve(monitorToken);
        }
        return pipeline;
      }

      // Cache it
      const now = Date.now();
      this.cache.set(key, {
        pipeline,
        descriptor,
        variant: variant || {},
        created: now,
        lastAccessed: now,
      });
      this.evictIfNeeded();

      this.stats.created++;
      this._cacheRevision++;
      if (monitorToken) {
        this.monitor!.resolve(monitorToken);
      }
      return pipeline;
    } catch (error) {
      rejection = error;
    } finally {
      this.pendingPipelines.delete(key);
      this.stats.pending--;
      this._cacheRevision++;
    }
    // A rejection subscriber can immediately retry this key. The old request
    // has already relinquished its reservation and pending count.
    if (monitorToken && !this.destroyed) {
      this.monitor!.reject(monitorToken, rejection);
    }
    throw rejection;
  }

  /** Mark a previously requested pipeline as necessary without starting another creation. */
  requirePendingPipeline(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): void {
    if (!this.monitor || this.pendingPipelines.size === 0) {
      return;
    }
    const key = this.generateCacheKey(descriptor, variant);
    if (this.pendingPipelines.has(key)) {
      this.monitor.promoteToForeground(key);
    }
  }

  /**
   * Speculative pre-cook. Returns the shared pending creation so an optional
   * consumer can observe its outcome without promoting it. Cached or suppressed
   * work returns `undefined`.
   */
  warm(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): Promise<GPURenderPipeline> | undefined {
    if (
      this.destroyed ||
      isDeviceLost(this.device) ||
      isDeviceSuspect(this.device)
    ) {
      return undefined;
    }
    const key = this.generateCacheKey(descriptor, variant);
    if (this.cache.has(key)) {
      return undefined;
    }
    const pending = this.pendingPipelines.get(key);
    if (pending) {
      return this.joinPendingPipeline(pending);
    }
    const reservation: PendingRenderPipeline = {};
    void this.createMissingPipeline(
      key,
      descriptor,
      variant,
      "background",
      reservation,
    ).catch(() => {
      // The monitor has reported the failure. Speculative callers do not await it.
    });
    return reservation.promise;
  }

  /**
   * Promise-returning background pre-cook used by `warm()` and the bounded
   * `latent` warmup scheduler. Resolves `true` when a new pipeline was compiled
   * and stored, or `false` when already cached, pending, cancelled, or dropped.
   */
  warmAsync(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): Promise<boolean> {
    return warmRenderPipelineAsyncHelper(
      this as unknown as WarmAsyncHost,
      descriptor,
      variant,
    );
  }

  /**
   * Enqueue a render pipeline onto the bounded `latent` background pre-warm
   * queue (`maxConcurrent <= 2`, autonomous microtask drain).
   */
  enqueueLatentWarmup(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
    priority: number = 10,
  ): Promise<boolean> {
    const key = `render|${this.generateCacheKey(descriptor, variant)}`;
    return this.latentQueue.enqueue({
      key,
      priority,
      device: this.device,
      isAlreadyWarm: () => {
        const currentKey = this.generateCacheKey(descriptor, variant);
        return (
          this.cache.has(currentKey) || this.pendingPipelines.has(currentKey)
        );
      },
      executeWarm: () => this.warmAsync(descriptor, variant),
    });
  }

  getLatentWarmupQueue(): WebGPUPipelineLatentWarmupQueue {
    return this.latentQueue;
  }

  recordSyncFallback(): void {
    this.latencyTracker.recordSyncFallback();
  }

  getLatencySummary() {
    return this.latencyTracker.summarize();
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  getWrongModuleHits(): number {
    return this.stats.wrongModuleHits;
  }

  getWarmupStats(
    computeProvider?: WarmupStatsProvider | null,
  ): PipelineWarmupStatsSnapshot {
    return buildPipelineWarmupStatsSnapshot(
      this.latentQueue,
      this,
      computeProvider,
    );
  }

  /**
   * Monotonic revision, bumped when a pipeline enters the cache, when a pending
   * request settles, and on `clear` and `destroy`. `remove` does not bump it: a
   * removal never makes a pending key resolvable.
   */
  get cacheRevision(): number {
    return this._cacheRevision;
  }

  /**
   * Get a pipeline synchronously (must already be cached)
   */
  getPipelineSync(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): GPURenderPipeline | undefined {
    const key = this.generateCacheKey(descriptor, variant);
    const cached = this.cache.get(key);

    if (cached) {
      this.stats.hits++;
      this.noteWrongModuleHit(cached, descriptor);
      this.touch(key, cached);
      return cached.pipeline;
    }

    this.stats.misses++;
    return undefined;
  }

  /** True while an async compile for this descriptor is already in flight. */
  isPipelinePending(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): boolean {
    return this.pendingPipelines.has(
      this.generateCacheKey(descriptor, variant),
    );
  }

  /**
   * Create a pipeline asynchronously
   */
  private async createPipelineAsync(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): Promise<GPURenderPipeline> {
    this.refuseOnLostDevice(descriptor.name);

    const pipelineDescriptor = this.buildPipelineDescriptor(
      descriptor,
      variant,
    );
    const compileStartMs =
      typeof performance !== "undefined" ? performance.now() : 0;

    // Pipelines that differ only in their vertex entry point, blend, depth or
    // cull state share one fragment stage, which is by far the larger compile.
    // Created side by side, each compiles that stage for itself; created after
    // the first has settled, each reuses it. So the first creation for a
    // fragment stage leads, and a creation that arrives while it is in flight
    // starts when it settles, whether it settled with a pipeline or without.
    const leader = this.sequenceSharedFragmentStages
      ? this.fragmentStageLeader(pipelineDescriptor)
      : undefined;
    let leaderMs: number | undefined;
    if (leader !== undefined) {
      this.fragmentStageWaits++;
      leaderMs = await leader;
      // The wait can outlast the device.
      this.refuseOnLostDevice(descriptor.name);
    }
    const started = this.clock();
    // Recorded last before the creation, so that nothing can fail between the
    // record and the two outcomes that release the stage.
    const settleLead =
      leader === undefined && this.sequenceSharedFragmentStages
        ? this.leadFragmentStage(pipelineDescriptor)
        : undefined;

    try {
      const pipeline =
        await this.device.createRenderPipelineAsync(pipelineDescriptor);
      const tookMs = this.clock() - started;
      settleLead?.(tookMs);
      const fragment = pipelineDescriptor.fragment;
      if (leaderMs !== undefined && fragment) {
        this.judgeFragmentStageReuse(fragment, leaderMs, tookMs);
      }
      if (typeof performance !== "undefined") {
        this.latencyTracker.recordCompileDuration(
          performance.now() - compileStartMs,
        );
      }
      clearDeviceSuspect(this.device);
      return pipeline;
    } catch (error) {
      // A leader that failed compiled nothing for its followers to reuse.
      settleLead?.(undefined);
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
   * Refuse a creation on a lost device. A lost device still accepts creation
   * calls and still rejects them, one per request, for as long as the scene
   * keeps drawing - which is until recovery publishes a replacement, not until
   * the loss is noticed. Callers already handle a rejection from the creation
   * path, and the work they skip is work that could not have succeeded.
   *
   * @param name - The pipeline's name
   * @throws When the device is lost
   */
  private refuseOnLostDevice(name: string): void {
    if (!isDeviceLost(this.device)) {
      return;
    }
    if (!this.lostDeviceRefusalReported && !isDeviceDestroyed(this.device)) {
      this.lostDeviceRefusalReported = true;
      console.error(
        `${this.logPrefix} Device lost - refusing pipeline creation ` +
          `(first refusal: "${name}"). Pipelines resume on the ` +
          `replacement device.`,
      );
    }
    throw new Error(`Cannot create pipeline "${name}": the GPUDevice is lost.`);
  }

  /**
   * The creation that is compiling a pipeline's fragment stage right now, as
   * a promise that settles when that creation does and never rejects, or
   * undefined when no creation is compiling it. It settles with the time the
   * creation took, or with undefined when the creation failed. A pipeline
   * with no fragment stage has none, and neither has a stage this cache no
   * longer sequences, even while a creation recorded before that is still
   * compiling it. The descriptors this cache builds carry no pipeline
   * constants, so the module and the entry point identify the stage.
   *
   * @param pipelineDescriptor - The complete descriptor to create
   * @returns The leading creation's settlement, if any
   */
  private fragmentStageLeader(
    pipelineDescriptor: GPURenderPipelineDescriptor,
  ): Promise<number | undefined> | undefined {
    const fragment = pipelineDescriptor.fragment;
    return fragment && !this.fragmentStageEnded(fragment)
      ? this.fragmentStageLeaders
          .get(fragment.module)
          ?.get(fragment.entryPoint ?? "")
      : undefined;
  }

  /**
   * Whether this cache has stopped sequencing a fragment stage.
   *
   * @param fragment - The fragment stage
   * @returns Whether a creation that waited for the stage ended the rule for it
   */
  private fragmentStageEnded(fragment: GPUFragmentState): boolean {
    return (
      this.fragmentStagesEnded
        .get(fragment.module)
        ?.has(fragment.entryPoint ?? "") === true
    );
  }

  /**
   * Record that a creation is compiling a pipeline's fragment stage, until
   * the caller reports that it settled. A leader that fails does not fail the
   * creations that waited for it: each then compiles on its own.
   *
   * @param pipelineDescriptor - The descriptor being created
   * @returns What to call when the creation settles, with the time it took or
   *   with undefined when it failed; undefined for a pipeline with no fragment
   *   stage, and for a descriptor whose fragment stage names no module (the
   *   device refuses that one itself)
   */
  private leadFragmentStage(
    pipelineDescriptor: GPURenderPipelineDescriptor,
  ): ((tookMs: number | undefined) => void) | undefined {
    const fragment = pipelineDescriptor.fragment;
    if (!fragment || typeof fragment.module !== "object" || !fragment.module) {
      return undefined;
    }
    const entryPoint = fragment.entryPoint ?? "";
    let leaders = this.fragmentStageLeaders.get(fragment.module);
    if (!leaders) {
      leaders = new Map<string, Promise<number | undefined>>();
      this.fragmentStageLeaders.set(fragment.module, leaders);
    }
    const stage = leaders;
    let settle: (tookMs: number | undefined) => void = () => {};
    // Never rejects: a creation that waited is not failed by the one it
    // waited for.
    const settled = new Promise<number | undefined>((resolve) => {
      settle = resolve;
    });
    stage.set(entryPoint, settled);
    return (tookMs) => {
      // Released before any waiting creation continues, so the stage has no
      // leader by the time the creations that waited reach the device, and
      // none of them holds back a later one.
      if (stage.get(entryPoint) === settled) {
        stage.delete(entryPoint);
      }
      settle(tookMs);
    };
  }

  /**
   * Stop sequencing a fragment stage when a creation that waited for it took
   * a large share of its leader's time for itself: read as the browser not
   * reusing what the leader compiled. Where a compiled stage is not reused,
   * waiting only delays every follower by its leader's compile. The same
   * reading comes from a follower that was held up by something else, so it
   * ends the rule for this one stage and leaves every other stage as it was.
   * A leader too short to tell is not judged.
   *
   * @param fragment - The fragment stage of the creation that waited
   * @param leaderMs - The time the leading creation took
   * @param followerMs - The time the creation that waited took for itself
   */
  private judgeFragmentStageReuse(
    fragment: GPUFragmentState,
    leaderMs: number,
    followerMs: number,
  ): void {
    if (
      leaderMs < STAGE_REUSE_JUDGED_LEADER_MS ||
      followerMs < STAGE_REUSE_FOLLOWER_SHARE * leaderMs ||
      this.fragmentStageEnded(fragment)
    ) {
      return;
    }
    let ended = this.fragmentStagesEnded.get(fragment.module);
    if (!ended) {
      ended = new Set<string>();
      this.fragmentStagesEnded.set(fragment.module, ended);
    }
    ended.add(fragment.entryPoint ?? "");
    this.fragmentStagesEndedCount++;
    //>>includeStart('debug', pragmas.debug);
    // Not a warning: a creation held up by a busy device gives this reading
    // too, and the rule goes on for every other stage.
    console.log(
      `${this.logPrefix} A pipeline that waited for its fragment stage took ` +
        `${Math.round(followerMs)} ms after a ${Math.round(leaderMs)} ms ` +
        `compile: pipelines that share this stage are no longer created one ` +
        `after another.`,
    );
    //>>includeEnd('debug');
  }

  /**
   * How the fragment-stage rule stands for this cache.
   *
   * @returns Whether creations that share a fragment stage are sent to the
   *   device one after another, how many have waited so far, and how many
   *   stages are no longer sequenced because a creation that waited for one
   *   took a large share of its leader's time
   */
  getFragmentStageSequencing(): {
    active: boolean;
    waits: number;
    endedStages: number;
  } {
    return {
      active: this.sequenceSharedFragmentStages,
      waits: this.fragmentStageWaits,
      endedStages: this.fragmentStagesEndedCount,
    };
  }

  /**
   * Build GPURenderPipelineDescriptor with variants applied
   */
  private buildPipelineDescriptor(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): GPURenderPipelineDescriptor {
    return buildRenderPipelineGpuDescriptor(this.device, descriptor, variant);
  }

  /**
   * Generate cache key from descriptor and variant, folding `sh:` shader module
   * identity (`webgpuObjectIdentity`) to prevent silent define aliasing.
   *
   * @param descriptor - Pipeline descriptor
   * @param variant - Variant configuration
   * @returns Cache key string
   */
  private generateCacheKey(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): string {
    const parts = generateRenderPipelineCacheKeyParts(
      this.device,
      descriptor,
      variant,
      webgpuObjectIdentity,
    );
    const vertex = descriptor.vertex;
    const fragment = descriptor.fragment;
    parts.push(
      `sh:${webgpuObjectIdentity(vertex?.module)}.${vertex?.entryPoint ?? ""}` +
        `/${webgpuObjectIdentity(fragment?.module)}.${fragment?.entryPoint ?? ""}`,
    );
    if (
      descriptor.defines !== undefined ||
      descriptor.definesHi !== undefined
    ) {
      parts.push(
        `dfn:${(descriptor.defines ?? 0) >>> 0}.${(descriptor.definesHi ?? 0) >>> 0}`,
      );
    }
    if (descriptor.definesExt) {
      parts.push(`dfx:${descriptor.definesExt >>> 0}`);
    }
    if (descriptor.definesExt2) {
      parts.push(`dfx2:${descriptor.definesExt2 >>> 0}`);
    }
    return parts.join("|");
  }

  /**
   * Preload pipelines in batch
   *
   * @param descriptors - Array of pipeline descriptors to preload
   * @param variants - Optional array of variants for each descriptor
   * @returns Promise resolving when all pipelines are created
   */
  async preloadBatch(
    descriptors: WebGPURenderPipelineDescriptor[],
    variants?: PipelineVariant[],
  ): Promise<void> {
    const promises = descriptors.map((desc, i) =>
      this.getPipeline(desc, variants?.[i]),
    );

    await Promise.all(promises);
  }

  /**
   * Get cache statistics
   *
   * @returns Cache statistics
   */
  getStats(): PipelineCacheStats {
    const total = this.stats.hits + this.stats.misses;
    const hitRate = total > 0 ? this.stats.hits / total : 0;

    return {
      hits: this.stats.hits,
      misses: this.stats.misses,
      created: this.stats.created,
      pending: this.stats.pending,
      size: this.cache.size,
      hitRate,
      evicted: this.stats.evicted,
      wrongModuleHits: this.stats.wrongModuleHits,
      maxSize: this.maxSize,
    };
  }

  /**
   * Enumerate the cache's actual contents.
   *
   * `getStats()` reports only counters, which is why a cache can look healthy
   * while serving the wrong pipeline: aliasing (two logically distinct
   * pipelines colliding on one key) RAISES the hit rate, so no counter in
   * `getStats()` can expose it. This returns the keys themselves, in LRU order
   * (least-recently-used first, matching the eviction order), so a diagnostic
   * or spec can inspect what is actually stored rather than infer it.
   *
   * @returns one row per cached pipeline
   */
  listPipelineVariants(): PipelineCacheVariantInfo[] {
    const rows: PipelineCacheVariantInfo[] = [];
    for (const [key, entry] of this.cache) {
      rows.push({
        key,
        name: entry.descriptor.name,
        pipeline: entry.pipeline,
        created: entry.created,
        lastAccessed: entry.lastAccessed,
      });
    }
    return rows;
  }

  /**
   * The cache key this cache WOULD use for a descriptor + variant — the same
   * string `getPipeline` / `has` / `remove` compute internally.
   *
   * Exposed so a caller can correlate its own bookkeeping with this cache
   * without re-deriving the key format. Re-deriving it independently is the
   * exact defect that left four globe pipeline accessors returning `null` for
   * ~15 months after the key format grew a marker.
   *
   * @param descriptor pipeline descriptor
   * @param variant variant configuration
   * @returns the cache key
   */
  describeCacheKey(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): string {
    return this.generateCacheKey(descriptor, variant);
  }

  /**
   * Clear all cached pipelines
   */
  clear(): void {
    this.generation++;
    this._cacheRevision++;
    this.latentQueue.cancelPending();
    this.cache.clear();
    this.pendingPipelines.clear();
    this.latencyTracker.reset();
    this.stats.hits = 0;
    this.stats.misses = 0;
    this.stats.created = 0;
    this.stats.evicted = 0;
  }

  /**
   * Remove a specific pipeline from cache
   */
  remove(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): boolean {
    const key = this.generateCacheKey(descriptor, variant);
    return this.cache.delete(key);
  }

  /**
   * Destroy the cache and release resources
   */
  destroy(): void {
    this.destroyed = true;
    this.generation++;
    this._cacheRevision++;
    this.latentQueue.destroy();
    this.cache.clear();
    this.pendingPipelines.clear();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Detect a served aliased hit: the cached entry's shader modules differ
   * from the requested descriptor's. Counts only — the collision class this
   * catches is a key-construction defect, and the caller still receives the
   * cached pipeline exactly as before.
   *
   * This can only fire if
   * the `sh:` module-identity segment stopped reaching the key, because a key
   * match now implies a module match by construction. Keep it: an instrument
   * that is expected to read 0 is exactly what proves the invariant holds at
   * runtime, and `probe-pipeline-key-aliasing.mjs` cross-checks against it.
   */
  private noteWrongModuleHit(
    cached: PipelineCacheEntry,
    requested: WebGPURenderPipelineDescriptor,
  ): void {
    const vertexDiffers =
      cached.descriptor.vertex?.module !== requested.vertex?.module;
    const fragmentDiffers =
      cached.descriptor.fragment?.module !== requested.fragment?.module;
    if (vertexDiffers || fragmentDiffers) {
      this.stats.wrongModuleHits++;
    }
  }

  /** Return all cached pipeline names. */
  getCachedPipelineNames(): string[] {
    return Array.from(this.cache.values()).map(
      (entry) => entry.descriptor.name,
    );
  }

  /** Check if a pipeline is cached. */
  has(
    descriptor: WebGPURenderPipelineDescriptor,
    variant?: PipelineVariant,
  ): boolean {
    const key = this.generateCacheKey(descriptor, variant);
    return this.cache.has(key);
  }
}

export default WebGPURenderPipelineCache;
