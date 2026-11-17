/**
 * Orchestrates weather ingest: holds the active {@link WeatherSource}, fetches a
 * {@link WeatherField} asynchronously, bakes it into the weather-map bytes via
 * {@link packWeatherField}, and exposes a synchronous accessor the WebGPU cloud
 * renderer calls each frame. A cache miss kicks off a background fetch and
 * returns null, so the renderer keeps its procedural map until data arrives and
 * there is no overcast-everywhere flash. Swapping the source is how a user
 * switches between open data sources at runtime.
 *
 * By default the provider serves a single request, `time: "latest"`. Engaging a
 * {@link WeatherTimeMode} through `setTimeMode`, `setTime` or
 * `setForecastOffsetHours` makes it resolve a quantized time slice each frame
 * instead: `live` is the latest analysis advanced by `tick(now)`, `historical` a
 * fixed past instant, `projected` `now + offset`. Slices are quantized to 1 hour
 * by default and held in a small LRU cache, so scrubbing reuses already-fetched
 * data, and `version` bumps only when the active slice's bytes change rather
 * than on every tick, so the renderer re-uploads only when it has to.
 *
 * Attach it through `scene.globe.atmosphericConditions.clouds.weatherProvider`,
 * or directly on the managed default collection's
 * `globe.defaultCloudCollection.volumetric.weatherProvider`; the renderer
 * enables the weather map by itself once real bytes are ready.
 *
 * @module Scene/Weather/WeatherProvider
 */
import Event from "../../Core/Event.js";
import { retainWeatherWorker } from "./WeatherTaskProcessor.js";
import {
  cloneCloudMaterialFlow,
  type CloudMaterialFlowField,
} from "./CloudMaterialFlow.js";
import { tensorCloudMaterialFlow } from "./TensorCloudMaterialFlow.js";
import {
  packWeatherFieldDetailedAsync,
  type WeatherPackResult,
} from "./WeatherTexPacker.js";
import type { PackedWeatherVertical } from "./WeatherVerticalField.js";
import type { PackedWeatherCloudMaterial } from "./WeatherCloudMaterialCodec.js";
import type { PackedWeatherCloudLayers } from "./WeatherCloudLayers.js";
import type { WeatherNoDataFill } from "./WeatherFieldGrid.js";
import type { WeatherSource } from "./WeatherSource.js";
import {
  sampleEnvironmentalTensor,
  type EnvironmentalTensorSet,
} from "./EnvironmentalTensorMap.js";
import type {
  WeatherField,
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
  readonly changed = new Event<() => void>();
  private _source: WeatherSource | null;
  private _useWorkers = false;
  private _typedMaterials = false;
  private _releaseWorker: (() => void) | undefined;
  private _request: WeatherFieldRequest;
  private _packed: Uint8Array | null = null;
  private _snapshot: PackedWeatherSnapshot | null = null;
  private _publication: PackedWeatherPublication | null = null;
  private _environmentalTensors: EnvironmentalTensorSet | null = null;
  private _flow: CloudMaterialFlowField | undefined;
  private _version = 0;
  private _fetching = false;
  private _lastError: string | null = null;
  private _validTime: string | undefined = undefined;
  // The aggregate present-weather read of the last successfully applied field.
  // `applyAtmosphericConditions` reads it, when the data-driven precipitation
  // flag is set, to override the precipitation type and intensity. Null until
  // the first field carrying `representativeWw` lands, and null forever for
  // coverage-only sources, which makes the override a no-op for them.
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
    const next = value === true;
    if (next === this._typedMaterials) {
      return;
    }
    this._typedMaterials = next;
    // Cached slices and an in-flight pack were made for the other setting.
    this._invalidation++;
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
  get hasData(): boolean {
    return this._packed !== null;
  }
  get isPreparing(): boolean {
    return this._fetching;
  }
  get lastError(): string | null {
    return this._lastError;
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
  getSource(): WeatherSource | null {
    return this._source;
  }
  /**
   * The aggregate present weather — dominant WMO `ww` code and visibility — of
   * the active field, or null when the active source carries none. The
   * data-driven precipitation path reads it to override the precipitation type
   * and intensity. A coverage-only source returns null, so the override does
   * nothing and the manual or automatic precipitation selection stands.
   */
  getPresentWeather(): WeatherPresentWeather | null {
    return this._presentWeather;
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
    this._invalidation++;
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
    this._source = source;
    this._syncWorkerOwner();
    this._clearActiveSlice();
    this._lastError = null;
    this._cache.clear();
    this._effectiveKey = null;
    this._invalidation++;
    this._publishVersion();
    this._refreshSlice();
  }

  /** Change the request (time / region). Drops the cache. */
  setRequest(request: WeatherFieldRequest): void {
    this._request = request;
    this._clearActiveSlice();
    this._cache.clear();
    this._effectiveKey = null;
    this._invalidation++;
    this._publishVersion();
    this._refreshSlice();
  }

  /** Force a re-fetch (e.g. a live-refresh tick). Drops the cache. */
  refresh(): void {
    this._clearActiveSlice();
    this._cache.clear();
    this._effectiveKey = null;
    this._invalidation++;
    this._publishVersion();
    this._refreshSlice();
  }

  // ── Phase 2 time-model controls ──────────────────────────────────────────

  /** Engage live / historical / projected time resolution. */
  setTimeMode(mode: WeatherTimeMode): void {
    if (mode === this._timeMode) {
      return;
    }
    if (mode === "scene" || this._timeMode === "scene") {
      this._invalidation++;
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
        this._invalidation++;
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
    if (this._fetching || !this._source) {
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
    const request: WeatherFieldRequest = timed
      ? { ...this._request, time: this._effectiveTime }
      : this._request;
    const useWorkers = this._useWorkers && request.useWorkers !== false;
    const typedMaterials = this._typedMaterials;
    const cancelled = () =>
      this._invalidation !== gen ||
      this._timeMode !== mode ||
      (this._timeMode === "scene" && key !== this._effectiveKey);
    try {
      const field = await source.fetchField({ ...request, useWorkers });
      if (cancelled()) {
        return; // superseded by a source/request swap — drop it
      }
      const validTime = field.validTime;
      const presentWeather = extractPresentWeather(field);
      const environmentalTensors = cloneWeatherTensors(
        field.environmentalTensors,
      );
      const authoredFlow = field.flow
        ? cloneCloudMaterialFlow(field.flow)
        : undefined;
      const flowTime = Date.parse(
        validTime ??
          (request.time instanceof Date ? request.time.toISOString() : ""),
      );
      const result = await packWeatherFieldDetailedAsync(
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
      if (!timed) {
        this._activateSlice(slice, "latest");
        this._publishVersion();
      } else {
        if (key !== null) {
          this._cache.set(key, slice);
          this._evictLru();
          this._cacheW = texW;
          this._cacheH = texH;
        }
        // Activate only if this is still the live slice (the user may have scrubbed).
        if (key === this._effectiveKey) {
          this._activateSlice(slice, this._effectiveTime);
          this._publishVersion();
        }
      }
      this._lastError = null;
    } catch (e) {
      if (!cancelled()) {
        this._lastError = (e as Error)?.message ?? String(e);
      }
      // leave _packed null → renderer falls back to the procedural map
    } finally {
      this._fetching = false;
      if (cancelled() && this._source) {
        this.changed.raiseEvent();
      }
    }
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
    this._snapshot = slice;
    this._activeKey = this._timeMode === null ? "latest" : this._effectiveKey;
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

// Compares four bytes per step when both views are word aligned; a per-element
// callback over a whole weather plane would stall the main thread.
function sameWeatherBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left === right) {
    return true;
  }
  if (left.length !== right.length) {
    return false;
  }
  let start = 0;
  if (left.byteOffset % 4 === 0 && right.byteOffset % 4 === 0) {
    const words = left.length >>> 2;
    const a = new Uint32Array(left.buffer, left.byteOffset, words);
    const b = new Uint32Array(right.buffer, right.byteOffset, words);
    for (let i = 0; i < words; i++) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    start = words * 4;
  }
  for (let i = start; i < left.length; i++) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

function sameWeatherMaterial(
  left: PackedWeatherCloudMaterial | undefined,
  right: PackedWeatherCloudMaterial | undefined,
): boolean {
  return (
    left === right ||
    Boolean(
      left &&
      right &&
      left.width === right.width &&
      left.height === right.height &&
      sameWeatherBytes(left.bytes, right.bytes),
    )
  );
}

function sameWeatherPhysicalContent(
  previous: PackedWeatherSnapshot,
  next: WeatherPackResult,
): boolean {
  const a = previous.vertical,
    b = next.vertical,
    x = previous.layers,
    y = next.layers;
  return (
    sameWeatherBytes(previous.bytes, next.bytes) &&
    sameWeatherMaterial(previous.material, next.material) &&
    (a === b ||
      Boolean(
        a &&
        b &&
        a.minimumBase === b.minimumBase &&
        a.maximumTop === b.maximumTop &&
        sameWeatherBytes(a.bytes, b.bytes),
      )) &&
    (x === y ||
      Boolean(
        x &&
        y &&
        sameWeatherBytes(x.bytes, y.bytes) &&
        x.bounds.every((bounds, index) => {
          const other = y.bounds[index];
          return (
            bounds === other ||
            Boolean(
              bounds &&
              other &&
              bounds.minimumBase === other.minimumBase &&
              bounds.maximumTop === other.maximumTop,
            )
          );
        }) &&
        [0, 1, 2].every((index) =>
          sameWeatherMaterial(x.materials?.[index], y.materials?.[index]),
        ),
      ))
  );
}

/**
 * Distils a field's present weather into the aggregate the data-driven
 * precipitation path reads. Prefers the field-level `representativeWw`; where
 * that is absent but a per-cell `ww` grid is present, picks the cell with the
 * strongest precipitation code — the maximum over the precipitation ranges
 * 50..99 — so a sparse but intense system still registers. Returns null when no
 * present weather is carried at all, which keeps the override a no-op for
 * coverage-only sources.
 */
function extractPresentWeather(
  field: WeatherField,
): WeatherPresentWeather | null {
  let ww = field.representativeWw;
  if (ww === undefined && field.ww && field.ww.length > 0) {
    let best = NaN;
    for (let i = 0; i < field.ww.length; i++) {
      const c = field.ww[i];
      // Precip codes are 40..99 (fog/precip/showers/thunderstorm); pick the max
      // so the most significant present weather drives the single global type.
      if (Number.isFinite(c) && c >= 40 && (Number.isNaN(best) || c > best)) {
        best = c;
      }
    }
    if (Number.isFinite(best)) {
      ww = best;
    }
  }
  if (ww === undefined && field.visibilityKm === undefined) {
    return null;
  }
  return { ww, visibilityKm: field.visibilityKm };
}

function cloneWeatherTensors(
  field: EnvironmentalTensorSet | undefined,
): EnvironmentalTensorSet | undefined {
  if (!field) {
    return undefined;
  }
  const copy: EnvironmentalTensorSet = {
    width: field.width,
    height: field.height,
    atmosphericBytes: field.atmosphericBytes.slice(),
    marineBytes: field.marineBytes.slice(),
  };
  copy.sample = (longitude, latitude) =>
    sampleEnvironmentalTensor(copy, longitude, latitude);
  return copy;
}
