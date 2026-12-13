/**
 * Orchestrates weather ingest: holds the active {@link WeatherSource}, fetches a
 * {@link WeatherField} asynchronously, packs it via {@link packWeatherField},
 * and exposes synchronous accessors (`getPackedTexture` / `getPackedPublication`)
 * for the WebGPU cloud renderer while LRU-caching time slices across `live`,
 * `historical`, `projected`, and `scene` modes.
 *
 * @module Scene/Weather/WeatherProvider
 */
import { Event } from "@cesium/core";
import {
  WeatherFieldAcquisition,
  type WeatherObservation,
} from "./WeatherFieldAcquisition.js";
import { sceneWeatherMilliseconds } from "./WeatherSceneTime.js";
import { sameWeatherPhysicalContent } from "./WeatherPackedContent.js";
import { readPackedParent } from "./WeatherPackedParent.js";
import { retainWeatherWorker } from "./WeatherTaskProcessor.js";
import type { CloudMaterialFlowField } from "./CloudMaterialFlow.js";
import { tensorCloudMaterialFlow } from "./TensorCloudMaterialFlow.js";
import {
  packOwnedWeatherFieldDetailedAsync,
  type WeatherPackResult,
} from "./WeatherTexPacker.js";
import type { PackedWeatherVertical } from "./WeatherVerticalField.js";
import type { PackedWeatherCloudMaterial } from "./WeatherCloudMaterialCodec.js";
import type { PackedWeatherCloudLayers } from "./WeatherCloudLayers.js";
import type { WeatherNoDataFill } from "./WeatherFieldGrid.js";
import {
  RegionalCoverageResidency,
  type RegionalCoverageRequest,
  type RegionalCoverageTile,
} from "./WeatherRegionalCoverage.js";
import type { WeatherSource } from "./WeatherSource.js";
import type { EnvironmentalTensorSet } from "./EnvironmentalTensorMap.js";
import {
  RegionalWeatherResidency,
  type RegionalCondensateVolume,
  type RegionalEpochRecord,
  type RegionalFormationGuideSlice,
  type RegionalWeatherCoverageSlice,
  type ResolvedRegionalBracket,
} from "./WeatherRegionalResidency.js";
import type {
  WeatherFieldRequest,
  WeatherPresentWeather,
  WeatherTimeMode,
} from "./WeatherTypes.js";

/** What the last successful pack did — bounds and no-data evidence for probes. */
export type WeatherPackStats = Omit<
  WeatherPackResult,
  "bytes" | "vertical" | "layers" | "material"
>;

// Snapshot buffers belong to the provider; consumers must not modify them.
export interface PackedWeatherSnapshot {
  /** Source identity of an explicitly dated parent eligible for native coverage. */
  readonly fieldSource?: string;
  readonly contentVersion: number;
  readonly width: number;
  readonly height: number;
  readonly timeMs: number | undefined;
  readonly bytes: Uint8Array;
  readonly vertical?: PackedWeatherVertical;
  readonly material?: PackedWeatherCloudMaterial;
  readonly layers?: PackedWeatherCloudLayers;
  readonly validTime: string | undefined;
  readonly presentWeather: WeatherPresentWeather | null;
  readonly packStats: WeatherPackStats;
  readonly environmentalTensors?: EnvironmentalTensorSet;
  readonly flow?: CloudMaterialFlowField;
}
export interface PackedWeatherPublication {
  readonly version: number;
  readonly current: PackedWeatherSnapshot;
  readonly previous: PackedWeatherSnapshot | null;
}
type CachedWeatherSlice = PackedWeatherSnapshot;
let nextWeatherContentVersion = 0;

const HOUR_MS = 3600000;

export class WeatherProvider {
  /**
   * Experimental world-anchored variation of the procedural upper cloud body.
   * Requires a current regional formation guide and a single requested deck
   * inside the guide's 500–10,000 m support. The user remains in control of
   * the ceiling. A disabled or unavailable guide keeps ordinary rendering.
   */
  cloudTopRelief = false;

  readonly changed = new Event<() => void>();
  private _source: WeatherSource | null;
  private _regionalCoverage?: RegionalCoverageResidency;
  private _useWorkers = false;
  private _typedMaterials = false;
  private _configuredTypedMaterials = false;
  private _typedMaterialConsumers = 0;
  private _releaseWorker: (() => void) | undefined;
  private _request: WeatherFieldRequest;
  private _packed: Uint8Array | null = null;
  private _snapshot: PackedWeatherSnapshot | null = null;
  private _localWeatherDemand: string | null = null;
  private _localWeather?: WeakMap<PackedWeatherSnapshot, WeatherObservation>;
  private _fields?: WeatherFieldAcquisition;
  private _localWeatherFailure: string | null = null;
  private _publication: PackedWeatherPublication | null = null;
  private _environmentalTensors: EnvironmentalTensorSet | null = null;
  private _flow: CloudMaterialFlowField | undefined;
  private _version = 0;
  private _fetching = false;
  private _packedParentAbort?: AbortController;
  private _lastError: string | null = null;
  private _validTime: string | undefined = undefined;
  // The public aggregate describes the last applied field, including coverage-only sources.
  private _presentWeather: WeatherPresentWeather | null = null;
  // What the packer writes where the active field has no observation. Undefined
  // selects the packer's procedural default — the same bytes the renderer shows
  // with no provider at all — which is what a regional field's remainder has to
  // look like: synthetic, never a fabricated observation of clear sky.
  private _noDataFill: WeatherNoDataFill | undefined = undefined;
  private _packStats: WeatherPackStats | null = null;
  // Bumped by setSource, setRequest and refresh, and not by a successful fetch.
  // An in-flight fetch captures it and discards its result if it changed
  // mid-flight, so swapping the source during a slow network fetch cannot apply
  // stale data.
  private _invalidation = 0;

  // Time model, entirely inactive while `_timeMode` is null.
  private _timeMode: WeatherTimeMode | null = null;
  private _explicitTime: Date | null = null;
  private _sceneTimeMs: number | undefined;
  private _activeKey: string | null = null;
  private _forecastOffsetMs = 0;
  private _quantizeMs = HOUR_MS;
  private _nowMs: number;
  private _effectiveKey: string | null = null;
  private _effectiveTime: Date | "latest" = "latest";
  // LRU cache of packed slices keyed by quantized-time. Scrubbing historical /
  // projected times reuses already-fetched+packed slices instead of re-fetching.
  private readonly _cache = new Map<string, CachedWeatherSlice>();
  private _cacheLimit = 8;
  private _cacheW = 0;
  private _cacheH = 0;
  private _regionalResidency: RegionalWeatherResidency | null = null;
  private _timeBracketEnabled = false;

  constructor(
    source: WeatherSource | null = null,
    request: WeatherFieldRequest = { time: "latest" },
  ) {
    this._source = source;
    this._request = request;
    this._nowMs = Date.now();
  }

  /** Bumps whenever the packed bytes change — the renderer re-uploads on change. */
  get version(): number {
    return this._version;
  }
  get useWorkers(): boolean {
    return this._useWorkers;
  }
  set useWorkers(value: boolean) {
    // Execution policy affects new work; completed slices describe the same weather.
    this._useWorkers = value === true;
    this._syncWorkerOwner();
  }
  /**
   * Packs and publishes the typed physical material and optics moments beside
   * the control planes, and lets a slice that repeats an earlier slice's
   * content keep that slice's content version. Off by default: a slice then
   * carries no typed material and every slice change is a new content version.
   *
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get typedMaterials(): boolean {
    return this._typedMaterials;
  }
  set typedMaterials(value: boolean) {
    this._configuredTypedMaterials = value === true;
    this._syncTypedMaterials();
  }

  /** Retain physical material packing until this consumer releases it. */
  retainTypedMaterials(): () => void {
    this._typedMaterialConsumers++;
    this._syncTypedMaterials();
    let held = true;
    return () => {
      if (held) {
        held = false;
        this._typedMaterialConsumers--;
        this._syncTypedMaterials();
      }
    };
  }

  private _syncTypedMaterials(): void {
    const next =
      this._configuredTypedMaterials || this._typedMaterialConsumers > 0;
    if (next === this._typedMaterials) {
      return;
    }
    this._typedMaterials = next;
    if (!next) {
      this._fields?.releaseTypedInput();
    }
    // Cached slices and an in-flight pack were made for the other setting.
    this._invalidateRequests();
    if (this._snapshot || this._cache.size > 0) {
      this._clearActiveSlice();
      this._cache.clear();
      this._effectiveKey = null;
      this._publishVersion();
      this._refreshSlice();
    }
  }
  private _syncWorkerOwner(): void {
    if (this._source && this._useWorkers) {
      this._releaseWorker ??= retainWeatherWorker();
    } else {
      this._releaseWorker?.();
      this._releaseWorker = undefined;
    }
  }
  /** Published data for the requested scene slice, without starting a fetch. @private */
  get currentScenePublication(): PackedWeatherPublication | undefined {
    return this._timeMode === "scene" &&
      this._activeKey !== null &&
      this._activeKey === this._effectiveKey
      ? (this._publication ?? undefined)
      : undefined;
  }

  get hasData(): boolean {
    return this._packed !== null;
  }
  get isPreparing(): boolean {
    return this._fetching || this._fields?.pending === true;
  }
  get lastError(): string | null {
    return this._localWeatherFailure ?? this._lastError;
  }
  get validTime(): string | undefined {
    return this._validTime;
  }
  getEnvironmentalTensors(): EnvironmentalTensorSet | null {
    return this._environmentalTensors;
  }
  getFlowField(): CloudMaterialFlowField | undefined {
    return this._flow;
  }
  get timeBracketEnabled(): boolean {
    return this._timeBracketEnabled;
  }
  set timeBracketEnabled(value: boolean) {
    this._timeBracketEnabled = value === true;
  }
  getRegionalResidency(): RegionalWeatherResidency {
    this._regionalResidency ??= new RegionalWeatherResidency(8);
    return this._regionalResidency;
  }
  ingestRegionalEpoch(input: {
    readonly timeMs: number;
    readonly availableFromMs?: number;
    readonly expiresMs?: number;
    readonly coverage?: RegionalWeatherCoverageSlice;
    readonly formation?: RegionalFormationGuideSlice;
    readonly condensate?: RegionalCondensateVolume;
  }): RegionalEpochRecord | null {
    const rec = this.getRegionalResidency().ingestEpoch(input);
    if (rec) {
      this._version++;
      this.changed.raiseEvent();
    }
    return rec;
  }
  getRegionalBracket(
    enableInterpolation = this._timeBracketEnabled,
  ): ResolvedRegionalBracket | null {
    if (!this._regionalResidency) {
      return null;
    }
    const queryMs =
      this._timeMode === "scene"
        ? this._sceneTimeMs
        : this._effectiveTime instanceof Date
          ? this._effectiveTime.getTime()
          : undefined;
    return this._regionalResidency.resolveBracket(queryMs, enableInterpolation);
  }
  getSource(): WeatherSource | null {
    return this._source;
  }
  /**
   * Report the active field's aggregate WMO category and visibility. The
   * camera-local accessor samples its dated categorical grid separately.
   */
  getPresentWeather(): WeatherPresentWeather | null {
    const key = this._timeMode === null ? "latest" : this._effectiveKey;
    const current =
      key !== null && this._localWeatherDemand === key
        ? this._fields?.observation(key)
        : undefined;
    return current ? current.aggregate : this._presentWeather;
  }

  /** Sample the nearest observed WMO category in the active dated source grid, in radians. */
  getPresentWeatherAt(
    longitude: number,
    latitude: number,
    sceneTime?: unknown,
    retryFailed = false,
  ): WeatherPresentWeather | null {
    if (!this._source) {
      return null;
    }
    if (this._timeMode === "scene" && sceneTime !== undefined) {
      const ms = sceneWeatherMilliseconds(sceneTime);
      if (!Number.isFinite(ms) || Math.abs(ms) > 8640000000000000) {
        return null;
      }
      this.tickSceneTime(ms);
    }
    const key = this._timeMode === null ? "latest" : this._effectiveKey;
    if (key === null) {
      return null;
    }
    const fields = (this._fields ??= new WeatherFieldAcquisition(
      this._cacheLimit,
    ));
    const previous = this._localWeatherDemand;
    this._localWeatherDemand = key;
    const cached = fields.observation(key);
    if (cached) {
      this._localWeatherFailure = null;
      return cached.sample?.(longitude, latitude) ?? null;
    }
    if (
      previous !== key ||
      (retryFailed && this._localWeatherFailure !== null)
    ) {
      this._localWeatherFailure = null;
      const request = this._fieldRequest();
      const current = () =>
        this._fields === fields &&
        this._localWeatherDemand === key &&
        (this._timeMode === null ? "latest" : this._effectiveKey) === key;
      void fields
        .get(
          key,
          this._source,
          {
            ...request,
            useWorkers: this._useWorkers && request.useWorkers !== false,
          },
          "weather",
        )
        .then(
          (result) => {
            if (result && current()) {
              this.changed.raiseEvent();
            }
          },
          (error: unknown) => {
            if (current()) {
              this._localWeatherFailure =
                error instanceof Error ? error.message : String(error);
            }
          },
        );
    }
    return null;
  }

  private _fieldRequest(): WeatherFieldRequest {
    return this._timeMode === null
      ? this._request
      : { ...this._request, time: this._effectiveTime };
  }

  /**
   * How many texels of the last pack came from an observation rather than the
   * no-data fill, plus the resolved registration, fill and global flags. Null
   * until a field has been packed. This is the cheap, pixel-free way for a probe
   * to prove a regional field was placed rather than stretched.
   */
  getPackStats(): WeatherPackStats | null {
    return this._packStats;
  }

  /**
   * Override what the packer writes where the field has no observation.
   * `undefined` restores the procedural default. Drops the cache, because every
   * cached slice was packed with the previous fill.
   */
  setNoDataFill(fill: WeatherNoDataFill | undefined): void {
    this._noDataFill = fill;
    this._clearActiveSlice();
    this._cache.clear();
    this._effectiveKey = null;
    this._invalidateRequests();
    this._publishVersion();
    this._refreshSlice();
  }

  /** The active no-data fill override, or undefined for the packer default. */
  getNoDataFill(): WeatherNoDataFill | undefined {
    return this._noDataFill;
  }

  /** The active time stance, or null in the legacy single-request mode. */
  getTimeMode(): WeatherTimeMode | null {
    return this._timeMode;
  }
  /** The resolved instant of the active slice (a Date), or `"latest"` in legacy mode. */
  getEffectiveTime(): Date | "latest" {
    return this._effectiveTime;
  }

  /** Swap the active source (runtime source-switch). Drops the cache. */
  setSource(source: WeatherSource | null): void {
    this._resetFields();
    this._source = source;
    this._syncWorkerOwner();
    this._clearActiveSlice();
    this._lastError = null;
    this._cache.clear();
    this._effectiveKey = null;
    this._invalidateRequests();
    this._publishVersion();
    this._refreshSlice();
  }

  /** Change the request (time / region). Drops the cache. */
  setRequest(request: WeatherFieldRequest): void {
    this._request = request;
    this._resetFields();
    this._clearActiveSlice();
    this._cache.clear();
    this._effectiveKey = null;
    this._invalidateRequests();
    this._publishVersion();
    this._refreshSlice();
  }

  /** Force a re-fetch (e.g. a live-refresh tick). Drops the cache. */
  refresh(): void {
    this._resetFields();
    this._clearActiveSlice();
    this._cache.clear();
    this._effectiveKey = null;
    this._invalidateRequests();
    this._publishVersion();
    this._refreshSlice();
  }

  // ── Phase 2 time-model controls ──────────────────────────────────────────

  /** Engage live / historical / projected time resolution. */
  setTimeMode(mode: WeatherTimeMode): void {
    if (mode === this._timeMode) {
      return;
    }
    this._resetFields();
    if (mode === "scene" || this._timeMode === "scene") {
      this._invalidateRequests();
      this._clearActiveSlice();
      this._sceneTimeMs = undefined;
    }
    this._timeMode = mode;
    this._effectiveKey = null;
    this._refreshSlice();
  }

  /** Set the historical instant (also switches to `historical` if in legacy mode). */
  setTime(date: Date): void {
    this._explicitTime = date;
    if (this._timeMode === "scene") {
      this.setTimeMode("historical");
    } else if (this._timeMode === null) {
      this._timeMode = "historical";
    }
    this._refreshSlice();
  }

  /** Set the projected forecast offset in hours (switches to `projected` if legacy). */
  setForecastOffsetHours(hours: number): void {
    this._forecastOffsetMs = hours * HOUR_MS;
    if (this._timeMode === null) {
      this._timeMode = "projected";
    }
    this._effectiveKey = null;
    this._refreshSlice();
  }

  /** Slice quantization in hours (default 1). Smaller = finer scrubbing, more fetches. */
  setQuantizeHours(hours: number): void {
    this._quantizeMs = hours > 0 ? hours * HOUR_MS : 0;
    this._effectiveKey = null;
    this._refreshSlice();
  }

  /**
   * Advance "now" for `live` + `projected` modes (the app calls this on a timer;
   * a test passes a controlled value). No-op in `historical` / legacy mode.
   */
  tick(nowMs: number = Date.now()): void {
    this._nowMs = nowMs;
    if (this._timeMode === "live" || this._timeMode === "projected") {
      this._refreshSlice();
    }
  }

  // Scene time is supplied before either backend publishes the cloud request.
  tickSceneTime(timeMs: number): void {
    if (
      this._timeMode !== "scene" ||
      !Number.isFinite(timeMs) ||
      Math.abs(timeMs) > 8640000000000000 ||
      timeMs === this._sceneTimeMs
    ) {
      return;
    }
    this._sceneTimeMs = timeMs;
    this._refreshSlice();
  }

  private _publishVersion(): void {
    this._version++;
    const current = this._snapshot;
    // Select by UTC interval, not the order in which the timeline was visited.
    const predecessor =
      this._timeMode === "scene" &&
      current?.timeMs !== undefined &&
      this._quantizeMs > 0
        ? this._cache.get(String(current.timeMs - this._quantizeMs))
        : undefined;
    const previous =
      predecessor &&
      current &&
      predecessor.width === current.width &&
      predecessor.height === current.height
        ? predecessor
        : null;
    this._publication = current
      ? Object.freeze({ version: this._version, current, previous })
      : null;
    this.changed.raiseEvent();
  }

  /**
   * Resolve dated coverage at the supplied cloud-shell footprint. A null result
   * leaves the caller's global parent in use. Each concurrent view owns a token.
   */
  getRegionalCoverage(
    parent: PackedWeatherSnapshot,
    demand: RegionalCoverageRequest | null,
    consumer: object = this,
  ): RegionalCoverageTile | null {
    // A late draw for an old snapshot must not detach the current view.
    if (!parent || parent !== this._snapshot) {
      return null;
    }
    const owner = this._source?.regionalCoverage;
    if (
      !owner ||
      !demand ||
      !parent.fieldSource ||
      parent.timeMs === undefined ||
      (this._timeMode !== null && this._activeKey !== this._effectiveKey)
    ) {
      this.releaseRegionalCoverage(consumer);
      return null;
    }
    this._regionalCoverage ??= new RegionalCoverageResidency();
    return this._regionalCoverage.select(
      owner,
      parent,
      demand,
      () => this.changed.raiseEvent(),
      consumer,
    );
  }

  /** Release a view on teardown or when it switches to another provider. */
  releaseRegionalCoverage(consumer: object): void {
    this._regionalCoverage?.release(consumer);
  }

  getPackedPublication(
    texW: number,
    texH: number,
  ): PackedWeatherPublication | null {
    this.getPackedTexture(texW, texH);
    return this._publication;
  }
  /**
   * The renderer's per-frame accessor. Returns cached packed bytes, or null on a
   * miss (which starts a background fetch). Never throws; a failed fetch leaves
   * this null and records {@link lastError}.
   */
  getPackedTexture(texW: number, texH: number): Uint8Array | null {
    if (this._timeMode === "scene" && this._sceneTimeMs === undefined) {
      return null;
    }
    // Record dimensions before starting work so resizing also cancels a first fetch.
    if (this._cacheW !== texW || this._cacheH !== texH) {
      if (this._cacheW !== 0 || this._cacheH !== 0) {
        this._cache.clear();
        this._clearActiveSlice();
        this._effectiveKey = null;
        this._invalidateRequests();
        this._refreshSlice();
      }
      this._cacheW = texW;
      this._cacheH = texH;
    }
    if (this._packed) {
      if (
        this._timeMode === "scene" &&
        this._activeKey !== this._effectiveKey
      ) {
        void this._ensureFetch(texW, texH);
      }
      return this._packed;
    }
    void this._ensureFetch(texW, texH);
    return null;
  }

  /** Resolve the effective slice for the current state; swap from cache or flag a fetch. */
  private _refreshSlice(): void {
    if (
      this._timeMode === null ||
      (this._timeMode === "scene" && this._sceneTimeMs === undefined)
    ) {
      return;
    }
    const { time, key } = this._resolveEffectiveTime(this._nowMs);
    if (key === this._effectiveKey) {
      return; // same slice → no byte change, no version bump
    }
    this._regionalCoverage?.clear();
    if (this._timeMode === "scene") {
      this._packedParentAbort?.abort();
    }
    this._fields?.select(key, this._timeMode !== "scene");
    if (this._localWeatherDemand !== key) {
      this._localWeatherDemand = null;
      this._localWeatherFailure = null;
    }
    this._effectiveKey = key;
    this._effectiveTime = time;
    const cached = this._cache.get(key);
    if (cached) {
      this._cache.delete(key);
      this._cache.set(key, cached); // LRU bump
      this._activateSlice(cached, time);
      this._publishVersion();
    } else if (this._timeMode !== "scene") {
      this._clearActiveSlice();
    }
  }

  private _resolveEffectiveTime(nowMs: number): {
    time: Date | "latest";
    key: string;
  } {
    if (this._timeMode === null) {
      return { time: this._request.time ?? "latest", key: "latest" };
    }
    let ms: number;
    if (this._timeMode === "scene") {
      ms = this._sceneTimeMs!;
    } else if (this._timeMode === "historical") {
      ms = this._explicitTime ? this._explicitTime.getTime() : nowMs;
    } else if (this._timeMode === "projected") {
      ms = nowMs + this._forecastOffsetMs;
    } else {
      ms = nowMs; // live
    }
    const q =
      this._quantizeMs > 0
        ? Math.floor(ms / this._quantizeMs) * this._quantizeMs
        : ms;
    return { time: new Date(q), key: String(q) };
  }

  private async _ensureFetch(texW: number, texH: number): Promise<void> {
    if (this._fetching || !this._source || this._request.signal?.aborted) {
      return;
    }
    this._fetching = true;
    // Capture the source/request/generation/slice NOW; a setSource/setRequest/
    // refresh during the await must NOT have its result clobbered, and a slice
    // scrub must not mis-activate this slice's bytes.
    const gen = this._invalidation;
    const source = this._source;
    const mode = this._timeMode;
    const timed = mode !== null;
    const key = this._effectiveKey;
    const request = this._fieldRequest();
    const useWorkers = this._useWorkers && request.useWorkers !== false;
    const typedMaterials = this._typedMaterials;
    const cancelled = () =>
      request.signal?.aborted === true ||
      this._invalidation !== gen ||
      this._timeMode !== mode ||
      (this._timeMode === "scene" && key !== this._effectiveKey);
    try {
      if (
        source.fetchPackedParent &&
        request.time instanceof Date &&
        !request.bounds &&
        !request.independentCloudLayers &&
        !typedMaterials &&
        !this._noDataFill
      ) {
        const controller = new AbortController();
        if (request.signal?.aborted) {
          return;
        }
        this._packedParentAbort = controller;
        const abort = () => controller.abort();
        request.signal?.addEventListener("abort", abort, { once: true });
        try {
          const parent = await readPackedParent(source, {
            timeMs: request.time.getTime(),
            width: texW,
            height: texH,
            signal: controller.signal,
          });
          if (controller.signal.aborted || cancelled()) {
            return;
          }
          if (parent) {
            this._storeSlice(
              Object.freeze({
                ...parent,
                contentVersion: ++nextWeatherContentVersion,
              }),
              timed,
              key,
            );
            return;
          }
        } finally {
          request.signal?.removeEventListener("abort", abort);
          this._packedParentAbort = undefined;
        }
      }
      const fields = (this._fields ??= new WeatherFieldAcquisition(
        this._cacheLimit,
      ));
      const acquired = await fields.get(
        key ?? "latest",
        source,
        {
          ...request,
          useWorkers,
        },
        typedMaterials ? "typedCloud" : "cloud",
        key === this._effectiveKey,
      );
      if (!acquired || cancelled()) {
        return;
      }
      if (!acquired.field) {
        throw acquired.cloudError;
      }
      const field = acquired.field;
      const validTime = field.validTime;
      const presentWeather = acquired.observation.aggregate;
      const environmentalTensors = field.environmentalTensors;
      const authoredFlow = field.flow;
      const flowTime = Date.parse(
        validTime ??
          (request.time instanceof Date ? request.time.toISOString() : ""),
      );
      const result = await packOwnedWeatherFieldDetailedAsync(
        field,
        texW,
        texH,
        {
          noDataFill: this._noDataFill,
          useWorkers,
          ...(typedMaterials ? { typedMaterials } : {}),
        },
        cancelled,
      );
      if (!result || cancelled()) {
        return;
      }
      const flow =
        authoredFlow ??
        (environmentalTensors && Number.isFinite(flowTime)
          ? await tensorCloudMaterialFlow(
              environmentalTensors,
              flowTime,
              cancelled,
              true,
              useWorkers,
            )
          : undefined);
      if (cancelled()) {
        return;
      }
      // Only typed publication keeps a slice's content version across equal
      // content; otherwise a slice change is a new version and a new upload.
      const matching = typedMaterials
        ? [this._snapshot, ...this._cache.values()].find(
            (candidate) =>
              candidate &&
              candidate.width === texW &&
              candidate.height === texH &&
              sameWeatherPhysicalContent(candidate, result),
          )
        : undefined;
      const material =
        matching?.material ??
        (result.material ? Object.freeze(result.material) : undefined);
      const slice: CachedWeatherSlice = Object.freeze({
        ...(source.regionalCoverage &&
        field.source &&
        validTime &&
        request.time instanceof Date &&
        Date.parse(validTime) === request.time.getTime()
          ? { fieldSource: field.source }
          : {}),
        contentVersion: matching?.contentVersion ?? ++nextWeatherContentVersion,
        width: texW,
        height: texH,
        timeMs:
          request.time instanceof Date
            ? request.time.getTime()
            : Number.isFinite(flowTime)
              ? flowTime
              : undefined,
        bytes: matching?.bytes ?? result.bytes,
        vertical:
          matching?.vertical ??
          (result.vertical ? Object.freeze(result.vertical) : undefined),
        ...(material ? { material } : {}),
        layers:
          matching?.layers ??
          (result.layers
            ? Object.freeze({
                bytes: result.layers.bytes,
                bounds: Object.freeze(
                  result.layers.bounds.map((bounds) =>
                    bounds ? Object.freeze({ ...bounds }) : undefined,
                  ),
                ),
                ...(result.layers.materials
                  ? {
                      materials: Object.freeze(
                        result.layers.materials.map((material) =>
                          material ? Object.freeze(material) : undefined,
                        ),
                      ),
                    }
                  : {}),
              })
            : undefined),
        validTime:
          validTime ??
          (request.time instanceof Date
            ? request.time.toISOString()
            : undefined),
        presentWeather: presentWeather ? Object.freeze(presentWeather) : null,
        environmentalTensors,
        flow,
        packStats: Object.freeze({
          observedTexels: result.observedTexels,
          filledTexels: result.filledTexels,
          registration: result.registration,
          fillKind: result.fillKind,
          global: result.global,
        }),
      });
      this._localWeather ??= new WeakMap();
      this._localWeather.set(slice, acquired.observation);
      this._storeSlice(slice, timed, key);
    } catch (e) {
      if (!cancelled()) {
        this._lastError = (e as Error)?.message ?? String(e);
      }
      // leave _packed null → renderer falls back to the procedural map
    } finally {
      this._fetching = false;
      if (cancelled() && this._source && !request.signal?.aborted) {
        this.changed.raiseEvent();
      }
    }
  }

  private _storeSlice(
    slice: CachedWeatherSlice,
    timed: boolean,
    key: string | null,
  ): void {
    if (!timed) {
      this._activateSlice(slice, "latest");
      this._publishVersion();
    } else {
      if (key !== null) {
        this._cache.set(key, slice);
        this._evictLru();
        this._cacheW = slice.width;
        this._cacheH = slice.height;
      }
      // Activate only if this is still the live slice (the user may have scrubbed).
      if (key === this._effectiveKey) {
        this._activateSlice(slice, this._effectiveTime);
        this._publishVersion();
      }
    }
    this._lastError = null;
  }

  private _resetFields(): void {
    this._fields?.clear();
    this._fields = undefined;
    this._localWeatherDemand = null;
    this._localWeatherFailure = null;
  }

  private _invalidateRequests(): void {
    this._invalidation++;
    this._packedParentAbort?.abort();
  }

  private _evictLru(): void {
    while (this._cache.size > this._cacheLimit) {
      const oldest = this._cache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this._cache.delete(oldest);
    }
  }

  private _clearActiveSlice(): void {
    this._regionalCoverage?.clear();
    this._snapshot = null;
    this._publication = null;
    this._activeKey = null;
    this._packed = null;
    this._environmentalTensors = null;
    this._flow = undefined;
    this._validTime = undefined;
    this._presentWeather = null;
    this._packStats = null;
  }

  private _activateSlice(
    slice: CachedWeatherSlice,
    fallbackTime: Date | "latest",
  ): void {
    if (this._snapshot !== slice) {
      this._regionalCoverage?.clear();
    }
    this._snapshot = slice;
    this._activeKey = this._timeMode === null ? "latest" : this._effectiveKey;
    const observation = this._localWeather?.get(slice);
    if (observation && this._activeKey !== null) {
      (this._fields ??= new WeatherFieldAcquisition(this._cacheLimit)).remember(
        this._activeKey,
        observation,
      );
      this._localWeatherFailure = null;
    }
    this._lastError = null;
    this._packed = slice.bytes;
    this._environmentalTensors = slice.environmentalTensors ?? null;
    this._flow = slice.flow;
    this._validTime =
      slice.validTime ??
      (fallbackTime instanceof Date ? fallbackTime.toISOString() : undefined);
    this._presentWeather = slice.presentWeather;
    this._packStats = slice.packStats;
  }
}
