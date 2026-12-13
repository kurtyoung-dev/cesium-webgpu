/// <reference types="@webgpu/types" />
/**
 * Bind group cache for hot post-process / effects paths.
 *
 * Post-process effects (Bloom, SSAO, DoF, GodRays, AutoExposure, etc.)
 * create their bind groups every frame using stable input textures,
 * samplers, and uniform buffers. The first `execute()` allocates a
 * fresh `GPUBindGroup`; every subsequent frame, the same resource
 * tuple allocates another `GPUBindGroup` that is identical to the
 * previous frame's. Each bind group carries ~150-300 bytes of driver
 * state that is only reclaimed when the wrapper is GC'd.
 *
 * At ~60 Hz with a 4-stage bloom pipeline, the Naive path burns
 * 4×60 = 240 GPUBindGroup objects per second, plus allocations for
 * every other active effect. For long-running Cesium viewer sessions
 * (planetary tours, kiosk installations) this is the dominant memory
 * growth class.
 *
 * {@link WebGPUBindGroupCache} keys each bind group on the composite
 * identity of its inputs (`layout` + each `entry.resource`) using a
 * per-cache identity map. When the inputs are stable, `getOrCreate()`
 * returns the same bind group across frames and skips the allocation.
 * When any input changes (typical after a texture resize), the cache
 * produces a new bind group and evicts the stale one lazily.
 *
 * @private
 */

/**
 * A subset of `GPUBindGroupEntry` with enough structure for identity-
 * based caching. We read the resource-object identity directly — we
 * don't need `GPUBindGroupEntry`'s full contract for key computation.
 */
export type CacheableBindGroupEntry =
  | {
      binding: number;
      resource: GPUTextureView | GPUSampler;
    }
  | {
      binding: number;
      resource: {
        buffer: GPUBuffer;
        offset?: number;
        size?: number;
      };
    }
  | {
      binding: number;
      resource: GPUExternalTexture;
    };

/**
 * Per-cache identity-based bind group store.
 *
 * Usage (typical effect path):
 * ```ts
 * class BloomEffect {
 *   private _bgCache = new WebGPUBindGroupCache();
 *
 *   execute(encoder, sourceView, ..., sampler) {
 *     const brightBG = this._bgCache.getOrCreate(device, "Bloom-Bright",
 *       this._singleTexLayout, [
 *         { binding: 0, resource: sourceView },
 *         { binding: 1, resource: sampler },
 *         { binding: 2, resource: { buffer: this._brightUniforms } },
 *       ]);
 *     // ...
 *   }
 *
 *   resize(...) {
 *     // Texture views change on resize; drop stale entries.
 *     this._bgCache.invalidateAll();
 *     // ... recreate textures
 *   }
 * }
 * ```
 */
/**
 * Hit/miss/invalidation counters surfaced by {@link WebGPUBindGroupCache.getStats}.
 * Useful for confirming the dedup architecture is actually saving allocations
 * — a 0% hit rate signals that resource identities are churning every frame
 * (typical cause: texture views reallocated without a corresponding cache
 * invalidation).
 */
export interface BindGroupCacheStats {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
  readonly invalidations: number;
  /** Number of entries dropped by bounded LRU / age eviction. */
  readonly evictions: number;
  /** Hit rate as a fraction in [0, 1]. NaN when no lookups have run. */
  readonly hitRate: number;
}

/**
 * Eviction-tuning knobs. Both are bounded growth guards, not correctness
 * controls — a stable-identity caller never hits either bound because its
 * key set is finite. They exist for the pathological churn case the class
 * docstring warns about (input texture views recreated every frame without
 * a matching {@link WebGPUBindGroupCache.invalidateAll}), where the key set
 * grows once per frame forever.
 */
export interface BindGroupCacheOptions {
  /**
   * Hard upper bound on distinct cached bind groups. On a miss that would
   * exceed this, the least-recently-used entry is evicted first. Default
   * 1024 — comfortably above any real post-process pipeline's stable key
   * set (a 4-stage bloom is single digits) while capping a churning
   * cache's growth.
   */
  maxEntries?: number;
  /**
   * Evict entries not touched within this many `beginFrame()` ticks. 0
   * disables age eviction (LRU cap still applies). Default 0 — most
   * effect caches don't drive a frame clock; callers that do (or that
   * want a TTL) pass a positive value. ~600 ≈ 10 s at 60 fps.
   */
  maxIdleFrames?: number;
}

/** One cached bind group plus doubly-linked LRU & trie backlinks for O(1) eviction. */
interface BindGroupCacheEntry {
  bindGroup: GPUBindGroup;
  lastUsedFrame: number;
  parentMap: Map<number, TrieNode> | null;
  parentKey: number;
  node: TrieNode;
  prev: BindGroupCacheEntry | null;
  next: BindGroupCacheEntry | null;
}

interface TrieNode {
  children: Map<number, TrieNode> | null;
  leaf: BindGroupCacheEntry | null;
}

export class WebGPUBindGroupCache {
  private _root = new Map<number, TrieNode>();
  private _lruHead: BindGroupCacheEntry | null = null;
  private _lruTail: BindGroupCacheEntry | null = null;
  private _size = 0;
  private _idCounter = 0;
  // WeakMap keyed on the resource object (GPUTextureView / GPUSampler /
  // GPUBuffer / GPUBindGroupLayout / GPUExternalTexture). The counter
  // is append-only; IDs for collected resources become unreachable as
  // the browser reclaims the WeakMap entry.
  private _idMap = new WeakMap<object, number>();
  // AUDIT_2026_05_02 C.8 — hit/miss telemetry so PerformanceManager can
  // surface "are we actually deduping?" Cheap counters; no allocation in
  // the hot path.
  private _hits = 0;
  private _misses = 0;
  private _invalidations = 0;
  // Bounded-growth guards.
  private _evictions = 0;
  private _maxEntries: number;
  private _maxIdleFrames: number;
  private _currentFrame = 0;

  constructor(options: BindGroupCacheOptions = {}) {
    this._maxEntries = options.maxEntries ?? 1024;
    this._maxIdleFrames = options.maxIdleFrames ?? 0;
  }

  /** Stable numeric ID for any GPU resource object. */
  private _idFor(obj: object): number {
    let id = this._idMap.get(obj);
    if (id === undefined) {
      id = ++this._idCounter;
      this._idMap.set(obj, id);
    }
    return id;
  }

  private _stepTrie(
    map: Map<number, TrieNode>,
    key: number,
  ): TrieNode | undefined {
    return map.get(key);
  }

  private _ensureTrie(
    map: Map<number, TrieNode>,
    key: number,
  ): { node: TrieNode; map: Map<number, TrieNode>; key: number } {
    let node = map.get(key);
    if (!node) {
      node = { children: null, leaf: null };
      map.set(key, node);
    }
    return { node, map, key };
  }

  private _appendLru(entry: BindGroupCacheEntry): void {
    entry.prev = this._lruTail;
    entry.next = null;
    if (this._lruTail) {
      this._lruTail.next = entry;
    } else {
      this._lruHead = entry;
    }
    this._lruTail = entry;
  }

  private _touchLru(entry: BindGroupCacheEntry): void {
    if (entry === this._lruTail) {
      return;
    }
    if (entry.prev) {
      entry.prev.next = entry.next;
    } else {
      this._lruHead = entry.next;
    }
    if (entry.next) {
      entry.next.prev = entry.prev;
    }
    this._appendLru(entry);
  }

  private _unlinkEntry(entry: BindGroupCacheEntry): void {
    if (entry.prev) {
      entry.prev.next = entry.next;
    } else {
      this._lruHead = entry.next;
    }
    if (entry.next) {
      entry.next.prev = entry.prev;
    } else {
      this._lruTail = entry.prev;
    }
    entry.prev = null;
    entry.next = null;
    entry.node.leaf = null;
    if (entry.parentMap && !entry.node.children) {
      entry.parentMap.delete(entry.parentKey);
    }
    this._size--;
  }

  /**
   * Fetch or create a `GPUBindGroup` for the given layout + entries.
   *
   * Zero-allocation numeric trie lookup keyed by resource identity IDs and
   * buffer `(offset, size)` pairs so repeated per-frame lookups allocate zero
   * temporary strings or arrays.
   */
  getOrCreate(
    device: GPUDevice,
    label: string,
    layout: GPUBindGroupLayout,
    entries: CacheableBindGroupEntry[],
  ): GPUBindGroup {
    const layoutId = this._idFor(layout);
    let curMap: Map<number, TrieNode> | null = this._root;
    let curNode: TrieNode | undefined = this._stepTrie(curMap, layoutId);

    for (let i = 0; i < entries.length && curNode; i++) {
      curMap = curNode.children;
      if (!curMap) {
        curNode = undefined;
        break;
      }
      const entry = entries[i];
      const res = entry.resource as unknown;
      if (
        res !== null &&
        typeof res === "object" &&
        "buffer" in (res as object)
      ) {
        const b = res as { buffer: GPUBuffer; offset?: number; size?: number };
        curNode = this._stepTrie(curMap, entry.binding * 4 + 1);
        if (!curNode || !curNode.children) {
          curNode = undefined;
          break;
        }
        curNode = this._stepTrie(curNode.children, this._idFor(b.buffer));
        if (!curNode || !curNode.children) {
          curNode = undefined;
          break;
        }
        curNode = this._stepTrie(curNode.children, b.offset ?? 0);
        if (!curNode || !curNode.children) {
          curNode = undefined;
          break;
        }
        curNode = this._stepTrie(curNode.children, b.size ?? -1);
      } else if (res !== null && typeof res === "object") {
        curNode = this._stepTrie(curMap, entry.binding * 4 + 2);
        if (!curNode || !curNode.children) {
          curNode = undefined;
          break;
        }
        curNode = this._stepTrie(curNode.children, this._idFor(res as object));
      } else {
        curNode = this._stepTrie(curMap, entry.binding * 4 + 3);
      }
    }

    const existing = curNode?.leaf ?? null;
    if (existing) {
      this._hits++;
      existing.lastUsedFrame = this._currentFrame;
      this._touchLru(existing);
      return existing.bindGroup;
    }

    this._misses++;
    while (this._size >= this._maxEntries && this._lruHead) {
      this._evictLRU();
    }
    const bindGroup = device.createBindGroup({
      label,
      layout,
      entries: entries as GPUBindGroupEntry[],
    });

    let parentMap: Map<number, TrieNode> = this._root;
    let parentKey = layoutId;
    let writeNode = this._ensureTrie(parentMap, parentKey).node;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const res = entry.resource as unknown;
      if (!writeNode.children) {
        writeNode.children = new Map();
      }
      if (
        res !== null &&
        typeof res === "object" &&
        "buffer" in (res as object)
      ) {
        const b = res as { buffer: GPUBuffer; offset?: number; size?: number };
        writeNode = this._ensureTrie(
          writeNode.children,
          entry.binding * 4 + 1,
        ).node;
        if (!writeNode.children) {
          writeNode.children = new Map();
        }
        writeNode = this._ensureTrie(
          writeNode.children,
          this._idFor(b.buffer),
        ).node;
        if (!writeNode.children) {
          writeNode.children = new Map();
        }
        writeNode = this._ensureTrie(writeNode.children, b.offset ?? 0).node;
        if (!writeNode.children) {
          writeNode.children = new Map();
        }
        parentMap = writeNode.children;
        parentKey = b.size ?? -1;
        writeNode = this._ensureTrie(parentMap, parentKey).node;
      } else if (res !== null && typeof res === "object") {
        writeNode = this._ensureTrie(
          writeNode.children,
          entry.binding * 4 + 2,
        ).node;
        if (!writeNode.children) {
          writeNode.children = new Map();
        }
        parentMap = writeNode.children;
        parentKey = this._idFor(res as object);
        writeNode = this._ensureTrie(parentMap, parentKey).node;
      } else {
        parentMap = writeNode.children;
        parentKey = entry.binding * 4 + 3;
        writeNode = this._ensureTrie(parentMap, parentKey).node;
      }
    }

    const cacheEntry: BindGroupCacheEntry = {
      bindGroup,
      lastUsedFrame: this._currentFrame,
      parentMap,
      parentKey,
      node: writeNode,
      prev: null,
      next: null,
    };
    writeNode.leaf = cacheEntry;
    this._appendLru(cacheEntry);
    this._size++;
    return bindGroup;
  }

  private _evictLRU(): void {
    const oldest = this._lruHead;
    if (oldest) {
      this._unlinkEntry(oldest);
      this._evictions++;
    }
  }

  beginFrame(): void {
    this._currentFrame++;
    if (this._maxIdleFrames <= 0) {
      return;
    }
    const threshold = this._currentFrame - this._maxIdleFrames;
    while (this._lruHead && this._lruHead.lastUsedFrame < threshold) {
      this._unlinkEntry(this._lruHead);
      this._evictions++;
    }
  }

  invalidateAll(): void {
    if (this._size > 0) {
      this._invalidations++;
    }
    this._root.clear();
    this._lruHead = null;
    this._lruTail = null;
    this._size = 0;
  }

  /** Number of distinct bind groups currently cached. For diagnostics. */
  get size(): number {
    return this._size;
  }

  getStats(): BindGroupCacheStats {
    const total = this._hits + this._misses;
    return {
      size: this._size,
      hits: this._hits,
      misses: this._misses,
      invalidations: this._invalidations,
      evictions: this._evictions,
      hitRate: total > 0 ? this._hits / total : NaN,
    };
  }

  /** Reset hit/miss/invalidation/eviction counters without dropping cache contents. */
  resetStats(): void {
    this._hits = 0;
    this._misses = 0;
    this._invalidations = 0;
    this._evictions = 0;
  }
}

export default WebGPUBindGroupCache;
