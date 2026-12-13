/// <reference types="@webgpu/types" />
/**
 * Declarative render-graph compiler and 5-axis transient texture allocator for
 * the WebGPU post-processing pipeline.
 *
 * Models each active post-processing stage, compute luminance reduction, and
 * terminal swapchain blit as a directed acyclic graph over virtual and imported
 * GPU resources. Reverse-reachability from the non-cullable terminal
 * `PostProcess-IdentityBlit` sink culls orphaned producers (for example,
 * `AutoExposure` luminance reduction when `Tonemap` is bypassed or disabled),
 * linear lifetime interval analysis computes `[firstWrite, lastRead]` spans for
 * transient color targets, and a 5-axis `(width, height, format, usage,
 * sampleCount)` pool aliases non-overlapping full-resolution and half-resolution
 * targets while protecting imported views and persistent temporal history.
 *
 * @module WebGPUPostProcessFrameGraph
 */

const MAX_GRAPH_NODES = 128;

export interface TransientTextureDesc {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly usage: GPUTextureUsageFlags;
  readonly sampleCount: number;
}

export interface PooledTransientSlot {
  readonly key: string;
  readonly slotIndex: number;
  readonly desc: TransientTextureDesc;
  readonly label: string;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  inUse: boolean;
}

export interface FrameGraphResourceDescriptor {
  readonly id: string;
  readonly imported: boolean;
  readonly virtualOnly: boolean;
  readonly historyPersistent: boolean;
  readonly transientDesc: TransientTextureDesc | null;
}

export interface FrameGraphNode {
  readonly id: string;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  readonly nonCullable?: boolean;
  readonly execute?: (encoder: GPUCommandEncoder) => void;
}

export interface CompiledResourceLifetime {
  readonly id: string;
  readonly firstWritePass: number;
  readonly lastReadPass: number;
  readonly transientDesc: TransientTextureDesc | null;
}

export interface CompiledFrameGraphPlan {
  readonly signature: string;
  readonly totalRegisteredNodes: number;
  readonly liveNodes: readonly FrameGraphNode[];
  readonly culledNodeIds: readonly string[];
  readonly lifetimes: ReadonlyMap<string, CompiledResourceLifetime>;
  readonly unaliasedTransientCount: number;
  readonly peakTransientTextures: number;
  readonly aliasedSavedTextures: number;
}

export interface PostProcessFrameGraphStats {
  readonly lastSignature: string;
  readonly planCompiles: number;
  readonly planCacheHits: number;
  readonly lastRegisteredPasses: number;
  readonly lastLivePasses: number;
  readonly lastCulledPasses: number;
  readonly totalCulledPasses: number;
  readonly unaliasedTransientCount: number;
  readonly peakTransientTextures: number;
  readonly aliasedSavedTextures: number;
  readonly poolAllocatedTextures: number;
  readonly poolAllocatedBytesApprox: number;
  readonly poolReuseHits: number;
  readonly selfSkipHazardGuards: number;
}

/**
 * Strips `STORAGE_BINDING` on presentation formats that disallow storage usage
 * in WebGPU (`bgra8unorm` and `bgra8unorm-srgb`).
 */
export function sanitizeTransientUsage(
  format: GPUTextureFormat,
  usage: GPUTextureUsageFlags,
): GPUTextureUsageFlags {
  const storageBit =
    typeof GPUTextureUsage !== "undefined"
      ? GPUTextureUsage.STORAGE_BINDING
      : 8;
  if (format === "bgra8unorm" || format === "bgra8unorm-srgb") {
    return usage & ~storageBit;
  }
  return usage;
}

/**
 * Builds the canonical 5-axis pool key for a transient texture descriptor.
 */
export function buildTransientPoolKey(desc: TransientTextureDesc): string {
  const safeUsage = sanitizeTransientUsage(desc.format, desc.usage);
  return `${desc.width}|${desc.height}|${desc.format}|${safeUsage}|${desc.sampleCount}`;
}

function estimateBytesPerPixel(format: GPUTextureFormat): number {
  if (format === "rgba16float") {
    return 8;
  }
  if (format === "rgba32float") {
    return 16;
  }
  if (format === "r8unorm") {
    return 1;
  }
  if (format === "rg16float" || format === "r32float") {
    return 4;
  }
  return 4;
}

/**
 * Compiles a declarative pass list by walking backward from non-cullable terminal
 * sinks (`PostProcess-IdentityBlit` -> `canvas_present`), pruning unreachable
 * passes, and computing transient resource lifetimes and peak concurrency.
 */
export function compileFrameGraphNodes(
  signature: string,
  nodes: readonly FrameGraphNode[],
  resources: ReadonlyMap<string, FrameGraphResourceDescriptor>,
): CompiledFrameGraphPlan {
  if (nodes.length > MAX_GRAPH_NODES) {
    console.error(
      `[CesiumJS:PostProcessFrameGraph] Graph node count (${nodes.length}) exceeds safety ceiling (${MAX_GRAPH_NODES}); clamping.`,
    );
  }
  const boundedNodes =
    nodes.length > MAX_GRAPH_NODES ? nodes.slice(0, MAX_GRAPH_NODES) : nodes;

  const producerByResource = new Map<string, number>();
  for (let i = 0; i < boundedNodes.length; i++) {
    const node = boundedNodes[i];
    for (let w = 0; w < node.writes.length; w++) {
      producerByResource.set(node.writes[w], i);
    }
  }

  const liveNodeFlags = new Array<boolean>(boundedNodes.length).fill(false);
  const neededResources = new Set<string>();
  const worklist: number[] = [];

  for (let i = boundedNodes.length - 1; i >= 0; i--) {
    const node = boundedNodes[i];
    if (node.nonCullable === true || node.writes.includes("canvas_present")) {
      liveNodeFlags[i] = true;
      worklist.push(i);
    }
  }

  while (worklist.length > 0) {
    const nodeIndex = worklist.pop()!;
    const node = boundedNodes[nodeIndex];
    for (let r = 0; r < node.reads.length; r++) {
      const resId = node.reads[r];
      neededResources.add(resId);
      const producerIndex = producerByResource.get(resId);
      if (producerIndex !== undefined && !liveNodeFlags[producerIndex]) {
        liveNodeFlags[producerIndex] = true;
        worklist.push(producerIndex);
      }
    }
  }

  const liveNodes: FrameGraphNode[] = [];
  const culledNodeIds: string[] = [];
  for (let i = 0; i < boundedNodes.length; i++) {
    const isCulled = !liveNodeFlags[i];
    if (isCulled) {
      culledNodeIds.push(boundedNodes[i].id);
    } else {
      liveNodes.push(boundedNodes[i]);
    }
  }

  const mutableLifetimes = new Map<
    string,
    {
      firstWritePass: number;
      lastReadPass: number;
      transientDesc: TransientTextureDesc | null;
    }
  >();

  for (let passIdx = 0; passIdx < liveNodes.length; passIdx++) {
    const node = liveNodes[passIdx];
    for (let w = 0; w < node.writes.length; w++) {
      const resId = node.writes[w];
      const resDesc = resources.get(resId);
      if (
        !resDesc ||
        resDesc.imported ||
        resDesc.virtualOnly ||
        resDesc.historyPersistent
      ) {
        continue;
      }
      const existing = mutableLifetimes.get(resId);
      if (!existing) {
        mutableLifetimes.set(resId, {
          firstWritePass: passIdx,
          lastReadPass: passIdx,
          transientDesc: resDesc.transientDesc,
        });
      }
    }
    for (let r = 0; r < node.reads.length; r++) {
      const resId = node.reads[r];
      const existing = mutableLifetimes.get(resId);
      if (existing && passIdx > existing.lastReadPass) {
        existing.lastReadPass = passIdx;
      }
    }
  }

  // Compute simulated peak concurrent transient allocations per 5-axis bucket
  // across the live pass timeline.
  const lifetimes = new Map<string, CompiledResourceLifetime>();
  const intervalsByBucket = new Map<string, CompiledResourceLifetime[]>();
  let unaliasedTransientCount = 0;

  for (const [id, lt] of mutableLifetimes.entries()) {
    const frozenLt: CompiledResourceLifetime = {
      id,
      firstWritePass: lt.firstWritePass,
      lastReadPass: lt.lastReadPass,
      transientDesc: lt.transientDesc,
    };
    lifetimes.set(id, frozenLt);
    if (lt.transientDesc) {
      unaliasedTransientCount++;
      const bucketKey = buildTransientPoolKey(lt.transientDesc);
      let list = intervalsByBucket.get(bucketKey);
      if (!list) {
        list = [];
        intervalsByBucket.set(bucketKey, list);
      }
      list.push(frozenLt);
    }
  }

  let peakTransientTextures = 0;
  for (const intervals of intervalsByBucket.values()) {
    let bucketPeak = 0;
    for (let passIdx = 0; passIdx < liveNodes.length; passIdx++) {
      let liveInBucket = 0;
      for (let j = 0; j < intervals.length; j++) {
        const iv = intervals[j];
        if (iv.firstWritePass <= passIdx && passIdx <= iv.lastReadPass) {
          liveInBucket++;
        }
      }
      if (liveInBucket > bucketPeak) {
        bucketPeak = liveInBucket;
      }
    }
    peakTransientTextures += bucketPeak;
  }

  const aliasedSavedTextures = Math.max(
    0,
    unaliasedTransientCount - peakTransientTextures,
  );

  return {
    signature,
    totalRegisteredNodes: boundedNodes.length,
    liveNodes,
    culledNodeIds,
    lifetimes,
    unaliasedTransientCount,
    peakTransientTextures,
    aliasedSavedTextures,
  };
}

export class WebGPUPostProcessFrameGraph {
  private _buckets: Map<string, PooledTransientSlot[]> = new Map();
  private _slotByView: Map<GPUTextureView, PooledTransientSlot> = new Map();
  private _auxiliaryNodes: FrameGraphNode[] = [];
  private _cachedSignature = "";
  private _cachedPlan: CompiledFrameGraphPlan | null = null;

  private _planCompiles = 0;
  private _planCacheHits = 0;
  private _totalCulledPasses = 0;
  private _enableCopySrcForBisect = false;

  /**
   * Enables `GPUTextureUsage.COPY_SRC` on pooled intermediate targets so
   * frame-graph hash bisection can snapshot intermediate pass outputs.
   */
  setEnableCopySrcForBisect(enabled: boolean): void {
    this._enableCopySrcForBisect = Boolean(enabled);
  }
  private _poolReuseHits = 0;
  private _selfSkipHazardGuards = 0;
  private _reentryDepth = 0;

  /**
   * Seeds eager pool slots `0` (`PostProcess-Ping`) and `1` (`PostProcess-Pong`)
   * for the full-resolution intermediate format so legacy callers inspecting
   * `_pingTexture` / `_pongTexture` observe live textures while the frame graph
   * reuses those exact two textures as its primary transient slots.
   */
  seedPrimaryPingPong(
    device: GPUDevice,
    width: number,
    height: number,
    format: GPUTextureFormat,
  ): {
    pingTexture: GPUTexture;
    pingView: GPUTextureView;
    pongTexture: GPUTexture;
    pongView: GPUTextureView;
  } {
    const rawUsage = (
      typeof GPUTextureUsage !== "undefined"
        ? GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        : 20
    ) as GPUTextureUsageFlags;
    const usage = sanitizeTransientUsage(format, rawUsage);
    const desc: TransientTextureDesc = {
      width,
      height,
      format,
      usage,
      sampleCount: 1,
    };
    const key = buildTransientPoolKey(desc);
    const pingTex = device.createTexture({
      size: { width, height },
      format,
      usage,
      label: "PostProcess-Ping",
    });
    const pongTex = device.createTexture({
      size: { width, height },
      format,
      usage,
      label: "PostProcess-Pong",
    });
    const pingView = pingTex.createView();
    const pongView = pongTex.createView();
    const slot0: PooledTransientSlot = {
      key,
      slotIndex: 0,
      desc,
      label: "PostProcess-Ping",
      texture: pingTex,
      view: pingView,
      inUse: false,
    };
    const slot1: PooledTransientSlot = {
      key,
      slotIndex: 1,
      desc,
      label: "PostProcess-Pong",
      texture: pongTex,
      view: pongView,
      inUse: false,
    };
    this._buckets.set(key, [slot0, slot1]);
    this._slotByView.set(pingView, slot0);
    this._slotByView.set(pongView, slot1);
    this._cachedSignature = "";
    this._cachedPlan = null;
    return {
      pingTexture: pingTex,
      pingView,
      pongTexture: pongTex,
      pongView,
    };
  }

  /**
   * Registers an optional auxiliary render/compute node for custom or test
   * frame-graph topologies; unreachable auxiliary nodes are culled automatically.
   */
  registerAuxiliaryNode(node: FrameGraphNode): void {
    this._auxiliaryNodes.push(node);
    this._cachedSignature = "";
    this._cachedPlan = null;
  }

  clearAuxiliaryNodes(): void {
    if (this._auxiliaryNodes.length > 0) {
      this._auxiliaryNodes.length = 0;
      this._cachedSignature = "";
      this._cachedPlan = null;
    }
  }

  get auxiliaryNodes(): readonly FrameGraphNode[] {
    return this._auxiliaryNodes;
  }

  /**
   * Resolves a compiled frame-graph plan, reusing the cached plan whenever the
   * active stage/format/input signature is unchanged.
   */
  getOrCompilePlan(
    signature: string,
    buildGraph: () => {
      nodes: FrameGraphNode[];
      resources: Map<string, FrameGraphResourceDescriptor>;
    },
  ): CompiledFrameGraphPlan {
    if (this._cachedPlan && this._cachedSignature === signature) {
      this._planCacheHits++;
      this._totalCulledPasses += this._cachedPlan.culledNodeIds.length;
      return this._cachedPlan;
    }
    const { nodes, resources } = buildGraph();
    for (let i = 0; i < this._auxiliaryNodes.length; i++) {
      nodes.splice(Math.max(0, nodes.length - 1), 0, this._auxiliaryNodes[i]);
    }
    const plan = compileFrameGraphNodes(signature, nodes, resources);
    this._cachedSignature = signature;
    this._cachedPlan = plan;
    this._planCompiles++;
    this._totalCulledPasses += plan.culledNodeIds.length;
    return plan;
  }

  /**
   * Releases all `inUse` marks at the start or end of a frame without
   * destroying the underlying `GPUTexture` allocations.
   */
  beginFrame(): boolean {
    if (this._reentryDepth > 0) {
      console.error(
        "[CesiumJS:PostProcessFrameGraph] Re-entrant frame-graph execution detected; refusing nested frame.",
      );
      return false;
    }
    this._reentryDepth++;
    for (const slots of this._buckets.values()) {
      for (let i = 0; i < slots.length; i++) {
        slots[i].inUse = false;
      }
    }
    return true;
  }

  endFrame(): void {
    for (const slots of this._buckets.values()) {
      for (let i = 0; i < slots.length; i++) {
        slots[i].inUse = false;
      }
    }
    if (this._reentryDepth > 0) {
      this._reentryDepth--;
    }
  }

  /**
   * Acquires a deterministic transient render target matching the 5-axis
   * descriptor while guaranteeing the returned view never aliases any view in
   * `forbidViews` (preventing simultaneous `TEXTURE_BINDING` +
   * `RENDER_ATTACHMENT` hazards even if an upstream effect self-skips).
   */
  acquireTransientTarget(
    device: GPUDevice,
    desc: TransientTextureDesc,
    forbidViews: readonly (GPUTextureView | null | undefined)[],
    labelPrefix = "PostProcess-Transient",
  ): PooledTransientSlot {
    const safeUsage = sanitizeTransientUsage(desc.format, desc.usage);
    const normalizedDesc: TransientTextureDesc = {
      width: desc.width,
      height: desc.height,
      format: desc.format,
      usage: safeUsage,
      sampleCount: desc.sampleCount,
    };
    const key = buildTransientPoolKey(normalizedDesc);
    let slots = this._buckets.get(key);
    if (!slots) {
      slots = [];
      this._buckets.set(key, slots);
    }

    for (let i = 0; i < slots.length; i++) {
      const candidate = slots[i];
      if (candidate.inUse) {
        continue;
      }
      let forbidden = false;
      for (let f = 0; f < forbidViews.length; f++) {
        if (forbidViews[f] === candidate.view) {
          forbidden = true;
          this._selfSkipHazardGuards++;
          break;
        }
      }
      if (!forbidden) {
        candidate.inUse = true;
        this._poolReuseHits++;
        return candidate;
      }
    }

    const slotIndex = slots.length;
    const label = `${labelPrefix}-${normalizedDesc.width}x${normalizedDesc.height}-${slotIndex}`;
    const texture = device.createTexture({
      size: { width: normalizedDesc.width, height: normalizedDesc.height },
      format: normalizedDesc.format,
      usage: normalizedDesc.usage,
      sampleCount:
        normalizedDesc.sampleCount > 1 ? normalizedDesc.sampleCount : undefined,
      label,
    });
    const view = texture.createView();
    const created: PooledTransientSlot = {
      key,
      slotIndex,
      desc: normalizedDesc,
      label,
      texture,
      view,
      inUse: true,
    };
    slots.push(created);
    this._slotByView.set(view, created);
    return created;
  }

  /**
   * Acquires a full-resolution intermediate target from the pool.
   */
  acquireFullResTarget(
    device: GPUDevice,
    width: number,
    height: number,
    format: GPUTextureFormat,
    forbidViews: readonly (GPUTextureView | null | undefined)[],
  ): PooledTransientSlot {
    const baseUsage =
      typeof GPUTextureUsage !== "undefined"
        ? GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        : 20;
    const copySrcBit =
      typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.COPY_SRC : 1;
    const usage = (
      this._enableCopySrcForBisect ? baseUsage | copySrcBit : baseUsage
    ) as GPUTextureUsageFlags;
    return this.acquireTransientTarget(
      device,
      { width, height, format, usage, sampleCount: 1 },
      forbidViews,
      "PostProcess-Pool",
    );
  }

  /**
   * Acquires a half-resolution scratch target (`floor(w/2) x floor(h/2)`) that
   * sequential half-res effects (such as `Bloom` and `GodRay`) share.
   */
  acquireHalfResTarget(
    device: GPUDevice,
    fullWidth: number,
    fullHeight: number,
    format: GPUTextureFormat,
    forbidViews: readonly (GPUTextureView | null | undefined)[],
  ): PooledTransientSlot {
    const hw = Math.max(1, Math.floor(fullWidth / 2));
    const hh = Math.max(1, Math.floor(fullHeight / 2));
    const baseUsage =
      typeof GPUTextureUsage !== "undefined"
        ? GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
        : 20;
    const copySrcBit =
      typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage.COPY_SRC : 1;
    const usage = (
      this._enableCopySrcForBisect ? baseUsage | copySrcBit : baseUsage
    ) as GPUTextureUsageFlags;
    return this.acquireTransientTarget(
      device,
      { width: hw, height: hh, format, usage, sampleCount: 1 },
      forbidViews,
      "PostProcess-HalfRes",
    );
  }

  /**
   * Releases a pooled view back to its 5-axis free list once its last consumer
   * pass has finished reading it. Imported and persistent history views are not
   * in `_slotByView` and are ignored safely.
   */
  releaseView(view: GPUTextureView | null | undefined): void {
    if (!view) {
      return;
    }
    const slot = this._slotByView.get(view);
    if (slot) {
      slot.inUse = false;
    }
  }

  isPooledView(view: GPUTextureView | null | undefined): boolean {
    return !!view && this._slotByView.has(view);
  }

  /**
   * Destroys all pooled GPU textures (including eager ping/pong slots `0` and
   * `1` and any half-res or overflow transient targets) on resize, format
   * toggle, or pipeline teardown.
   */
  destroyTransientPool(): void {
    for (const slots of this._buckets.values()) {
      for (let i = 0; i < slots.length; i++) {
        slots[i].texture.destroy();
      }
    }
    this._buckets.clear();
    this._slotByView.clear();
    this._cachedSignature = "";
    this._cachedPlan = null;
    this._reentryDepth = 0;
  }

  getStats(): PostProcessFrameGraphStats {
    let poolAllocatedTextures = 0;
    let poolAllocatedBytesApprox = 0;
    for (const slots of this._buckets.values()) {
      for (let i = 0; i < slots.length; i++) {
        poolAllocatedTextures++;
        const d = slots[i].desc;
        poolAllocatedBytesApprox +=
          d.width *
          d.height *
          estimateBytesPerPixel(d.format) *
          Math.max(1, d.sampleCount);
      }
    }
    const plan = this._cachedPlan;
    return {
      lastSignature: this._cachedSignature,
      planCompiles: this._planCompiles,
      planCacheHits: this._planCacheHits,
      lastRegisteredPasses: plan?.totalRegisteredNodes ?? 0,
      lastLivePasses: plan?.liveNodes.length ?? 0,
      lastCulledPasses: plan?.culledNodeIds.length ?? 0,
      totalCulledPasses: this._totalCulledPasses,
      unaliasedTransientCount: plan?.unaliasedTransientCount ?? 0,
      peakTransientTextures: plan?.peakTransientTextures ?? 0,
      aliasedSavedTextures: plan?.aliasedSavedTextures ?? 0,
      poolAllocatedTextures,
      poolAllocatedBytesApprox,
      poolReuseHits: this._poolReuseHits,
      selfSkipHazardGuards: this._selfSkipHazardGuards,
    };
  }
}
