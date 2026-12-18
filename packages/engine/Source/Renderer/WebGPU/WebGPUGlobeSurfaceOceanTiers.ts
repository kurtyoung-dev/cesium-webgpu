/**
 * Ocean tier and transition state for the WebGPU globe surface renderer.
 *
 * The renderer owns three ocean tiers, selected through the hi-word shader
 * defines:
 *
 *   - Tier 0, classic WebGL-parity water (no hi define).
 *   - Tier 1, `ShaderDefineHi.ENHANCED_OCEAN`.
 *   - Tier 2, Tier 1 plus `ShaderDefineHi.UNDERWATER_OPTICS`, selected only
 *     while the eye is within {@link UNDERWATER_OPTICS_ENTER_M} of the sea (with
 *     {@link UNDERWATER_OPTICS_EXIT_M} exit hysteresis) or underground.
 *
 * Switching tier wipes the renderer-local pipeline caches and rebuilds the new
 * pipelines asynchronously, so the previous tier's pipelines are kept as
 * fallbacks and the shader cross-fades over {@link OCEAN_TRANSITION_DURATION_MS}.
 * The state machine, tier-view host clones, prior-tier fallback lookup, Tier 2
 * warm scheduler, and the per-frame record of whether a tile drew a recorded
 * pass without the enhanced ocean's sea lid live here, free of GPU object
 * construction, so Node specs can drive the real module directly.
 *
 * What is NOT here: the pipeline caches themselves (the renderer owns them) and
 * the WebGPU descriptor builders (`WebGPUGlobeSurfacePipelines.ts` and its
 * companion `WebGPUGlobeSurfacePipelineDescriptor.ts`).
 *
 * @module WebGPUGlobeSurfaceOceanTiers
 */

import type { GlobePipelineEntry } from "./WebGPUGlobeSurfaceTypes.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

/** Length of the classic-to-enhanced cross-fade once the enhanced pipelines are ready. */
export const OCEAN_TRANSITION_DURATION_MS = 600;

/**
 * Longest the fade may sit at full deficit waiting for the enhanced pipelines.
 * Past it the fade is abandoned, so a compile that never lands cannot pin the
 * deficit at 1.0 or hold a request-render loop open.
 */
export const OCEAN_TRANSITION_PENDING_TIMEOUT_MS = 10000;

/** Eye height, metres, below which Tier 2 (underwater optics) is wanted. */
export const UNDERWATER_OPTICS_ENTER_M = 500;

/** Eye height, metres, above which Tier 2 is released again. */
export const UNDERWATER_OPTICS_EXIT_M = 1500;

/**
 * Eye height, metres, below which Tier 2 pipelines start to be warmed. Well
 * above the enter threshold so they are ready before the eye arrives, and well
 * below any orbital or ordinary aviation camera.
 */
export const UNDERWATER_WARM_ELIGIBLE_M = 5000;

/** Fields stamped onto a pipeline entry the first time it is resolved. */
export type OceanStampedEntry = Pick<
  GlobePipelineEntry,
  "oceanGeneration" | "builtEnhanced"
>;

/**
 * Decides the wanted Tier 2 state from the eye.
 *
 * @param enhanced Whether enhanced ocean is on; Tier 2 is never wanted without it.
 * @param underground `frameState.cameraUnderground`.
 * @param eyeHeight Eye height above the ellipsoid, metres, when known.
 * @param active Whether Tier 2 is currently active; selects the hysteresis side.
 * @returns `wanted` for the Tier 2 flag and `warmEligible` for the Tier 2 warm.
 */
export function resolveUnderwaterTier(
  enhanced: boolean,
  underground: boolean,
  eyeHeight: number | undefined,
  active: boolean,
): { wanted: boolean; warmEligible: boolean } {
  if (!enhanced) {
    return { wanted: false, warmEligible: false };
  }
  if (underground) {
    return { wanted: true, warmEligible: true };
  }
  if (typeof eyeHeight === "number" && Number.isFinite(eyeHeight)) {
    const threshold = active
      ? UNDERWATER_OPTICS_EXIT_M
      : UNDERWATER_OPTICS_ENTER_M;
    return {
      wanted: eyeHeight < threshold,
      warmEligible: eyeHeight < UNDERWATER_WARM_ELIGIBLE_M,
    };
  }
  return { wanted: active, warmEligible: false };
}

/**
 * Replaces `fallbackCache` with every resolved (or fallback) pipeline of
 * `pipelineCache`, so tiles keep drawing with the previous tier while the new
 * one compiles.
 *
 * An EMPTY `pipelineCache` leaves `fallbackCache` as it is. That is the second
 * flip of a compound change in one tick (enhanced ocean turning on while the eye
 * is already underwater wipes the cache twice): the first wipe has already moved
 * the drawable pipelines into `fallbackCache`, and clearing it again with
 * nothing left to copy would drop them and leave the tiles blank until Tier 2
 * compiles.
 */
export function stashResolvedPipelinesAsFallback(
  pipelineCache: ReadonlyMap<string, GlobePipelineEntry>,
  fallbackCache: Map<string, GPURenderPipeline>,
): void {
  if (pipelineCache.size === 0) {
    return;
  }
  fallbackCache.clear();
  for (const [key, entry] of pipelineCache) {
    const existing = entry.pipeline ?? entry.fallbackPipeline;
    if (existing) {
      fallbackCache.set(key, existing);
    }
  }
}

function defaultNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * The classic-to-enhanced fade. Pipelines resolve asynchronously, so the
 * deficit is 1.0 (classic look) while the enhanced pipelines are pending, and
 * falls on a smoothstep to 0 over {@link OCEAN_TRANSITION_DURATION_MS} once the
 * first enhanced pipeline is ready.
 *
 * Every cache wipe bumps a generation; an entry remembers the generation it was
 * first resolved under, and a resolution from an older generation is ignored,
 * because that entry is no longer in the renderer's cache.
 */
export class GlobeOceanTierTransition {
  private _generation = 0;
  private _resolvedEnhanced = false;
  private _pending = false;
  private _pendingSinceMs = 0;
  private _abandoned = false;
  private _startMs = 0;
  private _frameKey = Number.NaN;
  private _frameNowMs: number;
  private readonly _now: () => number;
  // One stable function, so `afterRender.includes` can recognise it.
  private readonly _frameRequest = (): boolean => true;

  constructor(now: () => number = defaultNow) {
    this._now = now;
    this._frameNowMs = now();
  }

  /** True while the fade holds, or is running, and so still needs frames. */
  get isActive(): boolean {
    return this._pending || this._startMs > 0;
  }

  get generation(): number {
    return this._generation;
  }

  /**
   * The renderer's pipeline caches were wiped: entries built before this call
   * are no longer in the cache, so their resolutions no longer count.
   */
  invalidate(): void {
    this._generation++;
    this._abandoned = false;
  }

  /**
   * `Globe.enableEnhancedOcean` flipped.
   *
   * @param enabled The new state.
   * @param hadFallbackPipelines Whether the renderer has pipelines to keep
   *   drawing with while the new tier compiles; with none, nothing is on screen
   *   to cross-fade from.
   */
  onEnhancedChanged(enabled: boolean, hadFallbackPipelines: boolean): void {
    this.invalidate();
    this._startMs = 0;
    if (!enabled) {
      this._resolvedEnhanced = false;
      this._pending = false;
      return;
    }
    if (!this._resolvedEnhanced && hadFallbackPipelines) {
      this._pending = true;
      this._pendingSinceMs = this._now();
    }
  }

  /** A tile drew with a previous-tier pipeline while the current tier compiles. */
  noteFallbackUsed(enhancedEnabled: boolean): void {
    if (
      enhancedEnabled &&
      !this._resolvedEnhanced &&
      !this._abandoned &&
      this._startMs === 0 &&
      !this._pending
    ) {
      this._pending = true;
      this._pendingSinceMs = this._now();
    }
  }

  /** Records the generation and tier an entry was built under; first call wins. */
  stamp(entry: OceanStampedEntry, enhancedEnabled: boolean): void {
    if (entry.oceanGeneration === undefined) {
      entry.oceanGeneration = this._generation;
      entry.builtEnhanced = enhancedEnabled;
    }
  }

  /**
   * A pipeline entry resolved. Only an entry built with enhanced ocean on, and
   * still in the cache, marks enhanced as resolved and starts the fade.
   */
  noteResolved(entry: OceanStampedEntry): void {
    if (entry.oceanGeneration !== this._generation || !entry.builtEnhanced) {
      return;
    }
    this._resolvedEnhanced = true;
    if (this._pending) {
      this._pending = false;
      this._startMs = this._now();
    }
  }

  /** An entry's compile was rejected: abandon the fade rather than wait for it. */
  noteFailed(entry: OceanStampedEntry): void {
    if (entry.oceanGeneration !== this._generation || !entry.builtEnhanced) {
      return;
    }
    this._abandon();
  }

  /**
   * Samples the clock once per frame (`frameKey` is the frame number; an
   * unknown key samples on every call), so the deficit the uniform packer reads
   * is a pure function of that sample, and times out a fade that never started.
   */
  beginFrame(frameKey: number | undefined): void {
    const key = typeof frameKey === "number" ? frameKey : Number.NaN;
    if (key === this._frameKey) {
      return;
    }
    this._frameKey = key;
    const now = this._now();
    this._frameNowMs = now;
    if (
      this._pending &&
      now - this._pendingSinceMs >= OCEAN_TRANSITION_PENDING_TIMEOUT_MS
    ) {
      this._abandon();
    }
    if (
      this._startMs > 0 &&
      now - this._startMs >= OCEAN_TRANSITION_DURATION_MS
    ) {
      this._startMs = 0;
    }
  }

  /** 1.0 while pending, then 1 to 0 on a smoothstep; pure over the frame sample. */
  get deficit(): number {
    if (this._pending) {
      return 1.0;
    }
    if (this._startMs > 0) {
      const elapsed = this._frameNowMs - this._startMs;
      if (elapsed >= OCEAN_TRANSITION_DURATION_MS) {
        return 0.0;
      }
      const t = Math.max(
        0.0,
        Math.min(1.0, elapsed / OCEAN_TRANSITION_DURATION_MS),
      );
      return 1.0 - t * t * (3.0 - 2.0 * t);
    }
    return 0.0;
  }

  /**
   * Asks for another frame while the fade is active, at most once per frame
   * however many tiles call it: the callback is one stable function and is
   * pushed only when `afterRender` does not hold it yet.
   */
  requestFrame(afterRender: Array<() => boolean> | null | undefined): void {
    if (!this.isActive || !afterRender) {
      return;
    }
    if (!afterRender.includes(this._frameRequest)) {
      afterRender.push(this._frameRequest);
    }
  }

  private _abandon(): void {
    this._pending = false;
    this._abandoned = true;
  }
}

/** One Tier 1 colour-pass key whose Tier 2 pipelines can be warmed later. */
export interface UnderwaterWarmCandidate {
  hasNormals: boolean;
  hasWebMercatorT: boolean;
  strideBytes: number;
  hasGeodeticSurfaceNormals: boolean;
  disableCulling: boolean;
}

/**
 * Holds back the Tier 2 warm until the eye first comes within
 * {@link UNDERWATER_WARM_ELIGIBLE_M} of the sea. Keys requested before then are
 * remembered and released all at once on arming; keys requested after are
 * warmed at once.
 */
export class GlobeUnderwaterWarmPlan {
  private _eligible = false;
  private readonly _candidates = new Map<string, UnderwaterWarmCandidate>();

  get eligible(): boolean {
    return this._eligible;
  }

  /**
   * @returns True when the caller should warm this key now; false when it was
   *   remembered for later.
   */
  noteCandidate(key: string, candidate: UnderwaterWarmCandidate): boolean {
    if (this._eligible) {
      return true;
    }
    this._candidates.set(key, candidate);
    return false;
  }

  /** Marks the eye as near; returns the remembered keys to warm, once. */
  arm(): UnderwaterWarmCandidate[] {
    if (this._eligible) {
      return [];
    }
    this._eligible = true;
    const released = Array.from(this._candidates.values());
    this._candidates.clear();
    return released;
  }

  reset(): void {
    this._eligible = false;
    this._candidates.clear();
  }
}

/** Ocean-tier flags read by descriptor builders on a pipeline host. */
export interface OceanTierHostSlice {
  readonly _enhancedOceanEnabled?: boolean;
  readonly _underwaterOpticsEnabled?: boolean;
  readonly _waterProviderParityEnabled?: boolean;
  readonly _toroidalClipmapEnabled?: boolean;
  readonly _surfaceWeatheringEnabled?: boolean;
  readonly _terrainPbrSynthesisEnabled?: boolean;
  readonly _allowGlobeDiscard?: boolean;
  readonly _allowNonOceanGlobeDiscard?: boolean;
}

/** Host surface needed to look up a prior ocean tier's cached pipeline. */
export interface OceanTierFallbackHost extends OceanTierHostSlice {
  readonly _centralPipelineCache: WebGPURenderPipelineCache | null;
  readonly _fallbackPipelineCache?: Map<string, GPURenderPipeline>;
  _noteEnhancedOceanFallbackUsed?(): void;
}

/** Host surface needed to schedule speculative Tier 2 warms. */
export interface OceanTierWarmHost extends OceanTierHostSlice {
  readonly _device: GPUDevice | null;
  readonly _centralPipelineCache: WebGPURenderPipelineCache | null;
}

/**
 * Vertex stride of the quantized-mesh counterpart of an uncompressed key: the
 * layout `TerrainEncoding._calculateStrideAndOffsets` produces for a quantized
 * encoding across all eight flag combinations. Shared by the Tier 1 and Tier 2
 * warms.
 */
export function quantizedStrideFor(
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  hasGeodeticSurfaceNormals: boolean,
): number {
  return (
    (hasWebMercatorT || hasNormals ? 16 : 12) +
    (hasWebMercatorT && hasNormals ? 4 : 0) +
    (hasGeodeticSurfaceNormals ? 12 : 0)
  );
}

/**
 * A read-only view of `host` pinned to another ocean tier, for building the
 * descriptor of a pipeline that tier owns. `buildPipelineDescriptor` only reads
 * the host; a write made through this clone would land on the throwaway object
 * and be lost, so it must stay read-only. Tier 0 (`!enhanced && !underwater &&
 * !waterProviderParity`) also clears `_toroidalClipmapEnabled` so all hi-word
 * and ext-word ocean defines evaluate to zero.
 */
export function withOceanTier<T extends OceanTierHostSlice>(
  host: T,
  enhanced: boolean,
  underwater: boolean,
  waterProviderParity: boolean = host._waterProviderParityEnabled ?? false,
): T {
  return Object.assign(Object.create(host) as T, {
    _enhancedOceanEnabled: enhanced,
    _underwaterOpticsEnabled: underwater,
    _waterProviderParityEnabled: waterProviderParity,
    ...(!enhanced && !underwater && !waterProviderParity
      ? {
          _toroidalClipmapEnabled: false,
          _surfaceWeatheringEnabled: false,
          _terrainPbrSynthesisEnabled: false,
        }
      : null),
    // A tier without the enhanced ocean has no sea-lid discard, so its
    // pipelines are built with the non-ocean discard state alone.
    ...(!enhanced && host._allowNonOceanGlobeDiscard !== undefined
      ? { _allowGlobeDiscard: host._allowNonOceanGlobeDiscard }
      : null),
  });
}

/**
 * Probes the central pipeline cache synchronously for an already-compiled
 * intermediate ocean tier (`Tier 1` when `Tier 2` is requested, or
 * `WATER_PROVIDER_PARITY` when `Tier 1` is requested over a water provider).
 * Never creates a pipeline, synchronously or asynchronously; building a probe
 * descriptor can still create that tier's shader module on a module-cache
 * miss. Returns `null` when no intermediate tier is warm so the caller can
 * probe or bootstrap Tier 0.
 */
export function resolvePriorOceanTierSyncPipeline(
  host: OceanTierFallbackHost,
  cacheKey: string,
  descriptorFor: (
    enhanced: boolean,
    underwater: boolean,
    waterProviderParity: boolean,
  ) => WebGPURenderPipelineDescriptor,
): GPURenderPipeline | null {
  const pipelineCache = host._centralPipelineCache;
  if (!pipelineCache || !host._enhancedOceanEnabled) {
    return null;
  }
  const wpp = host._waterProviderParityEnabled ?? false;
  if (host._underwaterOpticsEnabled) {
    const tier1Sync =
      pipelineCache.getPipelineSync(descriptorFor(true, false, wpp)) ??
      (wpp
        ? pipelineCache.getPipelineSync(descriptorFor(true, false, false))
        : null);
    if (tier1Sync) {
      host._fallbackPipelineCache?.set(cacheKey, tier1Sync);
      return tier1Sync;
    }
  }
  if (wpp) {
    const paritySync = pipelineCache.getPipelineSync(
      descriptorFor(false, false, true),
    );
    if (paritySync) {
      host._fallbackPipelineCache?.set(cacheKey, paritySync);
      host._noteEnhancedOceanFallbackUsed?.();
      return paritySync;
    }
  }
  return null;
}

/**
 * Schedules the delayed background warm of uncompressed + quantized Tier 2
 * (underwater optics) descriptors so shader-module compilation lands outside
 * the requesting frame.
 */
export function scheduleOceanTier2WarmTask<T extends OceanTierWarmHost>(
  tier2Host: T,
  candidate: UnderwaterWarmCandidate,
  buildWarmDescriptor: (
    host: T,
    isQuantized: boolean,
    strideBytes: number,
    candidate: UnderwaterWarmCandidate,
  ) => WebGPURenderPipelineDescriptor,
): void {
  const warm = (): void => {
    const cache = tier2Host._centralPipelineCache;
    if (!tier2Host._device || !cache) {
      return;
    }
    const quantizedStride = quantizedStrideFor(
      candidate.hasNormals,
      candidate.hasWebMercatorT,
      candidate.hasGeodeticSurfaceNormals,
    );
    for (const isQuantized of [false, true]) {
      cache.warm(
        buildWarmDescriptor(
          tier2Host,
          isQuantized,
          isQuantized ? quantizedStride : candidate.strideBytes,
          candidate,
        ),
      );
    }
  };
  if (typeof setTimeout === "function") {
    setTimeout(warm, 180);
  } else {
    warm();
  }
}

/** A scene's frame state, as far as the globe's sea-lid record reads it. */
export interface GlobeSeaLidFrame {
  readonly frameNumber?: number;
}

/**
 * The globe terrain shader's fragment entry point that runs the sea lid. The
 * terrain debug views' entry points (`fragmentDebugTri`, `fragmentDebugLod`,
 * `fragmentDebugNormal`) and the pick entry point never reach it.
 */
export const GLOBE_SEA_LID_FRAGMENT_ENTRY = "fragmentMain";

/**
 * The primitive topologies on which the sea lid removes the globe's sea and
 * its tile skirts. The lid drops a skirt below the datum by its face normal,
 * which it builds from screen-space derivatives of the position; on a line or
 * a point those derivatives are collinear, the normal vanishes and the test
 * cannot hold, so a skirt drawn as a line survives the lid. Both wireframe
 * overlays draw a line list. A descriptor that names no topology draws
 * WebGPU's default, a triangle list.
 */
export const GLOBE_SEA_LID_TOPOLOGIES: ReadonlySet<GPUPrimitiveTopology> =
  new Set<GPUPrimitiveTopology>(["triangle-list", "triangle-strip"]);

/**
 * Globe pipelines that carry the enhanced ocean's sea lid: each was resolved
 * for a pipeline entry built with the enhanced ocean on whose fragment stage is
 * {@link GLOBE_SEA_LID_FRAGMENT_ENTRY}, which discards the globe's own sea
 * inside the FFT ocean's core, and which draws one of
 * {@link GLOBE_SEA_LID_TOPOLOGIES}. A previous-tier fallback (Tier 0, or
 * water-provider parity) is never in the set, unless the same pipeline object
 * was itself resolved for an enhanced entry, as a Tier 1 pipeline kept drawing
 * while Tier 2 compiles was; a wireframe overlay's pipeline never is.
 */
const globePipelinesThatLidTheSea = new WeakSet<GPURenderPipeline>();

/**
 * Per scene frame state, the last frame number in which a globe tile drew a
 * recorded pass (see {@link noteGlobeDepthPipeline}) with a pipeline outside
 * `globePipelinesThatLidTheSea`.
 */
const globeSeaUnliddedFrames = new WeakMap<
  GlobeSeaLidFrame,
  number | undefined
>();

/**
 * Records that `entry`'s own pipeline carries the sea lid when the entry was
 * built with the enhanced ocean on, draws with the fragment entry point that
 * runs the lid, and draws triangles, on which the lid can remove the sea and
 * its skirts. Called on every resolution of an entry. Any other fragment entry
 * point or topology, including one this module does not know, leaves the
 * pipeline out of the set, so the frames that draw it keep the globe's sea: a
 * frame in which a wireframe overlay draws a tile keeps it whatever tier the
 * overlay's pipeline was built for.
 */
export function markGlobePipelineLidsSea(
  entry: Pick<GlobePipelineEntry, "pipeline" | "builtEnhanced" | "descriptor">,
): void {
  if (
    entry.builtEnhanced === true &&
    entry.pipeline &&
    GLOBE_SEA_LID_TOPOLOGIES.has(
      entry.descriptor?.primitive?.topology ?? "triangle-list",
    ) &&
    entry.descriptor?.fragment?.entryPoint === GLOBE_SEA_LID_FRAGMENT_ENTRY &&
    entry.descriptor?.fragment?.constants?.OVR_GLOBE_ALLOW_DISCARD !== 0
  ) {
    globePipelinesThatLidTheSea.add(entry.pipeline);
  }
}

/**
 * Whether `pipeline` was resolved as an enhanced-ocean triangle pipeline that
 * runs the sea-lid discard.
 */
export function isGlobePipelineLiddingSea(
  pipeline: GPURenderPipeline | null | undefined,
): boolean {
  return (
    pipeline !== null &&
    pipeline !== undefined &&
    globePipelinesThatLidTheSea.has(pipeline)
  );
}

/**
 * Records a pipeline a globe tile draws in the current frame while the
 * enhanced ocean is on. Recorded: the first pass's pipeline whatever it writes
 * (a translucent globe's blend colour pass writes no depth, but a lid-less one
 * styles its water texels as the sea in the scene colour the refraction
 * samples over a seabed), each depth-only pre-pass of a translucent globe, and
 * the tile provider's wireframe overlay, whose line list never lids (the
 * scene's `debugShowGlobeWireframe` overlay is a first pass and is recorded as
 * one). Not recorded: imagery overdraw
 * passes, which return their imagery before the lid; a translucent back
 * face's colour pass, which writes no depth and draws only the far side; and a
 * globe material's pipeline, which is built for the current ocean tier and so
 * carries the lid (the production pipeline it overrides is recorded). A
 * recorded pipeline that does not carry the lid keeps the globe's sea for the
 * whole frame.
 */
export function noteGlobeDepthPipeline(
  frameState: GlobeSeaLidFrame,
  pipeline: GPURenderPipeline,
): void {
  if (!globePipelinesThatLidTheSea.has(pipeline)) {
    globeSeaUnliddedFrames.set(frameState, frameState.frameNumber);
  }
}

/**
 * Whether a globe tile drew a recorded pass without the sea lid in the frame
 * `frameState` is on, so that the globe's sea can be in the depth, or in the
 * scene colour, of that frame. Tile commands are built before the frame's
 * passes run, so the answer is complete for the frame by the time its passes
 * read it.
 */
export function globeDrewSeaWithoutLid(
  frameState: GlobeSeaLidFrame | null | undefined,
): boolean {
  return (
    frameState !== null &&
    frameState !== undefined &&
    globeSeaUnliddedFrames.has(frameState) &&
    globeSeaUnliddedFrames.get(frameState) === frameState.frameNumber
  );
}
