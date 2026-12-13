/**
 * Bakes a normalized {@link WeatherField} into the WebGPU cloud renderer's
 * weather-map texture bytes. The output byte layout matches
 * {@link buildProceduralWeatherMap} (Scene/Weather/ProceduralWeatherMap.ts)
 * exactly — a 1440x721 by default rgba8unorm equirectangular texture with row 0
 * at north (the default is `WEATHER_MAP_TEX_WIDTH` / `WEATHER_MAP_TEX_HEIGHT`
 * from `WeatherMapSeam`, the one definition of that size; every function here
 * stays parametric in `texW` / `texH`):
 *   R = coverage (0..1 -> 0..255)   — the only channel the shader reads today
 *   G = cloud type / genus (scaffolding, default 128)
 *   B = cloud base, normalized      (scaffolding, default 0)
 *   A = density bias (0.5 neutral)  (scaffolding, default 128)
 *
 * Every unit conversion lives here, so a WeatherSource only emits normalized
 * data.
 *
 * The texture stays global: the renderer keeps packing the fixed global
 * `weatherTexBounds`, and regional placement happens here, by writing the field
 * only into the texels its `bounds` actually cover. That is the placement that
 * keeps a repeating-U, clamping-V sampler meaningful; re-pointing
 * `weatherTexBounds` at a regional rectangle would tile the region across the
 * planet instead. Texels the field does not observe are written from a declared
 * {@link WeatherNoDataFill}. Both the source-grid coordinate reference and the
 * no-data semantics are decided in {@link WeatherFieldGrid}, not here.
 *
 * @module Scene/Weather/WeatherTexPacker
 */
import { scheduleWeatherTask } from "./WeatherTaskProcessor.js";
import {
  createWeatherCloudMaterial,
  sampleWeatherCloudMaterial,
  finishWeatherCloudMaterial,
  weatherCloudMaterialGridSize,
  type PackedWeatherCloudMaterial,
} from "./WeatherCloudMaterial.js";
import {
  createWeatherCloudOptics,
  sampleWeatherCloudOptics,
} from "./WeatherCloudOptics.js";
import {
  cloneWeatherCloudLayers,
  validateWeatherCloudLayers,
  filterWeatherCloudLayer,
  type PackedWeatherCloudLayers,
} from "./WeatherCloudLayers.js";
import {
  createWeatherVertical,
  sampleWeatherVertical,
  finishWeatherVertical,
  type PackedWeatherVertical,
} from "./WeatherVerticalField.js";
import { GLOBAL_WEATHER_BOUNDS, type WeatherField } from "./WeatherTypes.js";
import {
  applyEquirectPolarLowPass,
  polarLowPassWidth,
  WEATHER_MAP_TEX_HEIGHT,
  WEATHER_MAP_TEX_WIDTH,
} from "./WeatherMapSeam.js";
import {
  buildProceduralWeatherMap,
  buildProceduralWeatherMapAsync,
} from "./ProceduralWeatherMap.js";
import {
  DEFAULT_WEATHER_GRID_REGISTRATION,
  isGlobalWeatherWindow,
  isWeatherSampleObserved,
  PROCEDURAL_NO_DATA_FILL,
  weatherFieldGridCoordinate,
  weatherFieldU,
  weatherFieldV,
  weatherFieldWrapsLongitude,
  wrapGridIndex,
  type WeatherGridRegistration,
  type WeatherNoDataFill,
} from "./WeatherFieldGrid.js";
import {
  canUseDirectCellGridFastPath,
  packDirectCellGridSteps,
  shouldYieldWeatherPackRow,
} from "./WeatherTexDirectGridFastPath.js";

/** 12 km covers cirrus; cloud base metres normalize into [0,1] over this band. */
export const CLOUD_BASE_NORM_METERS = 12000.0;

/** Per-call packing overrides. */
export interface WeatherPackOptions {
  /** Packs on the shared weather worker when `true`; otherwise on the calling thread. */
  useWorkers?: boolean;
  /**
   * Overrides `WeatherField.noDataFill`. Precedence is
   * option > field > {@link PROCEDURAL_NO_DATA_FILL}.
   */
  noDataFill?: WeatherNoDataFill;
  /**
   * Packs the typed physical material and optics moments, per cloud population
   * where the field carries populations. A pack without it does the control
   * planes' work and returns none of them.
   *
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  typedMaterials?: boolean;
}

/** What {@link packWeatherFieldDetailed} reports about a pack. */
export interface WeatherPackResult {
  /** rgba8 bytes, length `texW*texH*4` — what {@link packWeatherField} returns. */
  bytes: Uint8Array;
  vertical?: PackedWeatherVertical;
  layers?: PackedWeatherCloudLayers;
  material?: PackedWeatherCloudMaterial;
  /** Texels written from at least one observation. */
  observedTexels: number;
  /** Texels written from the no-data fill. */
  filledTexels: number;
  /** The registration actually used (the field's, or the default). */
  registration: WeatherGridRegistration;
  /** The fill actually used. */
  fillKind: WeatherNoDataFill["kind"];
  /** True when the field's bounds cover the whole texture (the legacy case). */
  global: boolean;
}

/**
 * Bilinear tap set for ONE output texel, reused across the four channels so
 * genus / base / density inherit COVERAGE's validity instead of re-deciding it.
 */
interface BilinearTaps {
  i00: number;
  i10: number;
  i01: number;
  i11: number;
  tx: number;
  ty: number;
  v00: boolean;
  v10: boolean;
  v01: boolean;
  v11: boolean;
  /** How many of the four taps are observations (0..4). */
  valid: number;
  /** Sum of the VALID taps' bilinear weights (used to renormalize). */
  weightSum: number;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Encode a normalized channel value to a byte; non-finite falls back. */
function encodeChannel(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.round(clamp01(value) * 255) : fallback;
}

/**
 * Resolve the four source cells a texel samples, and which of them are
 * observations. Longitude wraps only where {@link weatherFieldWrapsLongitude}
 * says it is reachable; everything else clamps, which is the historical
 * behaviour and the only defined answer at a regional field's edge.
 */
function resolveTaps(
  taps: BilinearTaps,
  coverage: Float32Array,
  gw: number,
  gh: number,
  fx: number,
  fy: number,
  wrapX: boolean,
  sentinel: number | undefined,
): void {
  let x0: number;
  let x1: number;
  let tx: number;
  if (wrapX) {
    const ix = Math.floor(fx);
    tx = fx - ix;
    x0 = wrapGridIndex(ix, gw);
    x1 = wrapGridIndex(ix + 1, gw);
  } else {
    // A cell-registered field maps its outer half-cells to coordinates in
    // [-0.5, 0) and (count-1, count-0.5]. Clamp the CONTINUOUS coordinate,
    // not only the integer index: retaining a negative fraction extrapolates
    // past the west edge and can give a diagonally-opposite observation a
    // positive bilinear weight at the north-west no-data corner.
    const clampedFx = Math.max(0, Math.min(gw - 1, fx));
    x0 = Math.floor(clampedFx);
    x1 = Math.min(gw - 1, x0 + 1);
    tx = clampedFx - x0;
  }
  // Latitude never wraps, so its outer half-cells always clamp. As above, the
  // fractional coordinate must clamp with the indices to avoid extrapolation.
  const clampedFy = Math.max(0, Math.min(gh - 1, fy));
  const y0 = Math.floor(clampedFy);
  const y1 = Math.min(gh - 1, y0 + 1);
  const ty = clampedFy - y0;

  taps.i00 = y0 * gw + x0;
  taps.i10 = y0 * gw + x1;
  taps.i01 = y1 * gw + x0;
  taps.i11 = y1 * gw + x1;
  taps.tx = tx;
  taps.ty = ty;
  taps.v00 = isWeatherSampleObserved(coverage[taps.i00], sentinel);
  taps.v10 = isWeatherSampleObserved(coverage[taps.i10], sentinel);
  taps.v01 = isWeatherSampleObserved(coverage[taps.i01], sentinel);
  taps.v11 = isWeatherSampleObserved(coverage[taps.i11], sentinel);
  taps.valid =
    (taps.v00 ? 1 : 0) +
    (taps.v10 ? 1 : 0) +
    (taps.v01 ? 1 : 0) +
    (taps.v11 ? 1 : 0);
  if (taps.valid === 4 || taps.valid === 0) {
    taps.weightSum = taps.valid === 4 ? 1 : 0;
    return;
  }
  let sum = 0;
  if (taps.v00) {
    sum += (1 - tx) * (1 - ty);
  }
  if (taps.v10) {
    sum += tx * (1 - ty);
  }
  if (taps.v01) {
    sum += (1 - tx) * ty;
  }
  if (taps.v11) {
    sum += tx * ty;
  }
  taps.weightSum = sum;
  if (!(sum > 0)) {
    // Every observation among the taps carries ZERO bilinear weight — the texel
    // sits exactly on a no-data node. Renormalizing would divide 0 by 0 and the
    // NaN would encode as byte 0, i.e. a fabricated clear sky. Treat it as the
    // no-data texel it is.
    taps.valid = 0;
  }
}

/**
 * Evaluate one channel over an already-resolved tap set.
 *
 * The all-valid branch is the historical expression, character for character and
 * in the historical association order, so a field with no gaps packs to the same
 * bytes it always did. The partial branch drops no-data taps and RENORMALIZES
 * over the ones that remain, so the fill never bleeds inward across a data edge
 * and a no-data neighbour never dilutes a real observation toward zero.
 */
function evaluateTaps(data: Float32Array, taps: BilinearTaps): number {
  const a = data[taps.i00];
  const b = data[taps.i10];
  const c = data[taps.i01];
  const d = data[taps.i11];
  const tx = taps.tx;
  const ty = taps.ty;
  if (taps.valid === 4) {
    return (
      a * (1 - tx) * (1 - ty) +
      b * tx * (1 - ty) +
      c * (1 - tx) * ty +
      d * tx * ty
    );
  }
  let acc = 0;
  if (taps.v00) {
    acc += a * (1 - tx) * (1 - ty);
  }
  if (taps.v10) {
    acc += b * tx * (1 - ty);
  }
  if (taps.v01) {
    acc += c * (1 - tx) * ty;
  }
  if (taps.v11) {
    acc += d * tx * ty;
  }
  return acc / taps.weightSum;
}

// One procedural fill per texture size. The fill is only ever READ from here;
// building it is a full two-stack fBM evaluation and a regional pack would
// otherwise redo it on every fetched slice.
let proceduralFillCache: {
  w: number;
  h: number;
  bytes: Uint8Array;
} | null = null;

function proceduralFillBytes(texW: number, texH: number): Uint8Array {
  if (
    proceduralFillCache === null ||
    proceduralFillCache.w !== texW ||
    proceduralFillCache.h !== texH
  ) {
    proceduralFillCache = {
      w: texW,
      h: texH,
      bytes: buildProceduralWeatherMap(texW, texH),
    };
  }
  return proceduralFillCache.bytes;
}

/** The four bytes a `"constant"` fill writes, in the packer's own encoding. */
function constantFillQuad(fill: WeatherNoDataFill): Uint8Array {
  const quad = new Uint8Array(4);
  if (fill.kind !== "constant") {
    return quad;
  }
  quad[0] = encodeChannel(fill.coverage, 0);
  quad[1] =
    fill.type !== undefined ? encodeChannel(fill.type / 10.0, 128) : 128;
  quad[2] =
    fill.baseMeters !== undefined
      ? encodeChannel(fill.baseMeters / CLOUD_BASE_NORM_METERS, 0)
      : 0;
  quad[3] =
    fill.densityBias !== undefined ? encodeChannel(fill.densityBias, 128) : 128;
  return quad;
}

/**
 * Rewrites the procedural no-data fill over the texels that took it, undoing the
 * pole-safe low-pass's second pass over bytes that were already band-limited.
 *
 * Scoped to the procedural fill. That fill's whole contract is byte-continuity
 * with the no-provider render, and `buildProceduralWeatherMap` ends with this
 * same filter at this same size, so a second pass is pure damage. A `"constant"`
 * fill is flat, so re-filtering it is the identity except within one kernel
 * radius of the seam between fill and observed data, where there is no stated
 * contract and the blend is arguably wanted; it is left alone.
 *
 * Polar-cap rows are exempt. There `applyEquirectPolarLowPass` does not
 * band-limit but collapses the row to a single value, and that single-valued
 * pole is the point of the low-pass: a row that is part observed and part filled
 * would otherwise carry two values around the azimuth ring. On a fully filled
 * cap row the exemption costs nothing, because the fill's own cap row is already
 * constant and filtering it again is the identity.
 *
 * @param out The packed rgba8 bytes, already low-passed.
 * @param filledMask One byte per texel, 1 where the fill was written; `null`
 *   when nothing was filled.
 * @param texW Texture width.
 * @param texH Texture height.
 * @param fillMap The procedural fill bytes, or `null` when the fill was not
 *   procedural (or nothing was filled).
 */
function restoreProceduralNoDataFill(
  out: Uint8Array,
  filledMask: Uint8Array | null,
  texW: number,
  texH: number,
  fillMap: Uint8Array | null,
): void {
  if (filledMask === null || fillMap === null) {
    return;
  }
  for (let ty = 0; ty < texH; ty++) {
    if (polarLowPassWidth(ty, texH, texW) >= texW) {
      continue;
    }
    for (let tx = 0; tx < texW; tx++) {
      if (filledMask[ty * texW + tx] === 0) {
        continue;
      }
      const i = (ty * texW + tx) * 4;
      out[i] = fillMap[i];
      out[i + 1] = fillMap[i + 1];
      out[i + 2] = fillMap[i + 2];
      out[i + 3] = fillMap[i + 3];
    }
  }
}

/**
 * Resamples a {@link WeatherField} onto the global `texW x texH` rgba8 weather
 * texture, honouring the field's `bounds`, registration and no-data, and reports
 * what it did.
 *
 * A field whose bounds are the texture's own window, node-registered and without
 * gaps, takes the plain global path and produces the same bytes it always has.
 *
 * @param field The normalized weather grid.
 * @param texW Texture width (default {@link WEATHER_MAP_TEX_WIDTH}, which the
 *   renderer's `WEATHER_TEX_W` must equal).
 * @param texH Texture height (default {@link WEATHER_MAP_TEX_HEIGHT}, which the
 *   renderer's `WEATHER_TEX_H` must equal).
 * @param options Per-call overrides (currently the no-data fill).
 */
export function packWeatherFieldDetailed(
  field: WeatherField,
  texW: number = WEATHER_MAP_TEX_WIDTH,
  texH: number = WEATHER_MAP_TEX_HEIGHT,
  options?: WeatherPackOptions,
): WeatherPackResult {
  const steps = packWeatherFieldSteps(field, texW, texH, options);
  let result = steps.next();
  while (!result.done) {
    result = steps.next(
      result.value === "fill" ? proceduralFillBytes(texW, texH) : undefined,
    );
  }
  return result.value;
}

/** Copy native cloud planes once before their source can reuse them. */
export function snapshotWeatherPackInput(
  field: WeatherField,
  typed: boolean,
): WeatherField {
  return {
    gridWidth: field.gridWidth,
    gridHeight: field.gridHeight,
    bounds: field.bounds && { ...field.bounds },
    validTime: field.validTime,
    source: field.source,
    registration: field.registration,
    noDataValue: field.noDataValue,
    priority: field.priority,
    attribution: field.attribution,
    coverage: field.coverage.slice(),
    ...(field.type ? { type: field.type.slice() } : {}),
    ...(typed && field.material ? { material: field.material.slice() } : {}),
    ...(typed && field.opticalDepth
      ? { opticalDepth: field.opticalDepth.slice() }
      : {}),
    ...(field.baseMeters ? { baseMeters: field.baseMeters.slice() } : {}),
    ...(field.topMeters ? { topMeters: field.topMeters.slice() } : {}),
    ...(field.layers
      ? { layers: cloneWeatherCloudLayers(field.layers, typed) }
      : {}),
    ...(field.densityBias ? { densityBias: field.densityBias.slice() } : {}),
    ...(field.noDataFill ? { noDataFill: { ...field.noDataFill } } : {}),
  };
}

export async function packWeatherFieldDetailedAsync(
  field: WeatherField,
  texW: number = WEATHER_MAP_TEX_WIDTH,
  texH: number = WEATHER_MAP_TEX_HEIGHT,
  options?: WeatherPackOptions,
  cancelled: () => boolean = () => false,
): Promise<WeatherPackResult | null> {
  if (cancelled()) {
    return null;
  }
  const typed = options?.typedMaterials === true;
  validateWeatherCloudLayers(field, typed);
  return packOwnedWeatherFieldDetailedAsync(
    snapshotWeatherPackInput(field, typed),
    texW,
    texH,
    options,
    cancelled,
  );
}

/** Pack native planes already owned by the provider or the public packer's snapshot. */
export async function packOwnedWeatherFieldDetailedAsync(
  snapshot: WeatherField,
  texW: number,
  texH: number,
  options: WeatherPackOptions | undefined,
  cancelled: () => boolean,
): Promise<WeatherPackResult | null> {
  if (cancelled()) {
    return null;
  }
  const typed = options?.typedMaterials === true;
  const settings = options?.noDataFill
    ? {
        noDataFill: { ...options.noDataFill },
        ...(typed ? { typedMaterials: true } : {}),
      }
    : options;
  const prepared =
    options?.useWorkers !== true
      ? undefined
      : await scheduleWeatherTask<WeatherPackResult>({
          kind: "pack",
          width: texW,
          height: texH,
          options: settings,
          field: {
            gridWidth: snapshot.gridWidth,
            gridHeight: snapshot.gridHeight,
            coverage: snapshot.coverage,
            type: snapshot.type,
            ...(typed
              ? {
                  material: snapshot.material,
                  opticalDepth: snapshot.opticalDepth,
                }
              : {}),
            baseMeters: snapshot.baseMeters,
            topMeters: snapshot.topMeters,
            layers: snapshot.layers,
            densityBias: snapshot.densityBias,
            bounds: snapshot.bounds,
            registration: snapshot.registration,
            noDataValue: snapshot.noDataValue,
            noDataFill: snapshot.noDataFill,
          },
        });
  if (prepared) {
    return cancelled() ? null : prepared;
  }
  if (cancelled()) {
    return null;
  }
  let rowGroup = 0;
  let remainingNativeGroups = 0;
  let nativeDeadline = 0;
  let rowScheduler =
    typeof globalThis.scheduler?.yield === "function"
      ? globalThis.scheduler
      : undefined;
  const steps = packWeatherFieldSteps(snapshot, texW, texH, settings);
  let result = steps.next();
  while (!result.done) {
    let fill: Uint8Array | undefined;
    if (result.value === "fill") {
      if (texW * texH < 65536) {
        fill = proceduralFillBytes(texW, texH);
      } else if (
        proceduralFillCache?.w === texW &&
        proceduralFillCache.h === texH
      ) {
        fill = proceduralFillCache.bytes;
      } else {
        const bytes = await buildProceduralWeatherMapAsync(
          texW,
          texH,
          cancelled,
        );
        if (!bytes || cancelled()) {
          return null;
        }
        proceduralFillCache = { w: texW, h: texH, bytes };
        fill = bytes;
      }
    } else if (
      result.value === "rows" ||
      --remainingNativeGroups <= 0 ||
      performance.now() >= nativeDeadline
    ) {
      // Scheduler continuations can outrun regular timers. Give timer work a
      // turn at the first boundary and after each three scheduler continuations.
      const timerTurn = rowGroup % 4 === 0;
      rowGroup++;
      if (rowScheduler && !timerTurn) {
        try {
          await rowScheduler.yield();
        } catch {
          // An aborted enclosing scheduler task does not own this pack.
          rowScheduler = undefined;
        }
      }
      if (timerTurn || !rowScheduler) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (result.value === "nativeRows") {
        // Check cancellation every eight rows and return to the task queue
        // after at most 64 cheap rows or the next 4 ms budget checkpoint.
        remainingNativeGroups = 8;
        nativeDeadline = performance.now() + 4;
      }
    }
    if (cancelled()) {
      return null;
    }
    result = steps.next(fill);
  }
  return cancelled() ? null : result.value;
}

function* packWeatherFieldSteps(
  field: WeatherField,
  texW: number,
  texH: number,
  options?: WeatherPackOptions,
  observationSupport?: Uint8Array,
  materialOnly = false,
): Generator<
  "rows" | "nativeRows" | "fill",
  WeatherPackResult,
  Uint8Array | undefined
> {
  validateWeatherCloudLayers(field, options?.typedMaterials === true);
  const out = new Uint8Array(texW * texH * 4);
  const gw = field.gridWidth;
  const gh = field.gridHeight;
  const vertical = materialOnly
    ? undefined
    : createWeatherVertical(field, texW, texH);
  const materialSize =
    options?.typedMaterials === true &&
    (field.material || field.type?.length === gw * gh)
      ? weatherCloudMaterialGridSize(field, texW, texH)
      : undefined;
  const separateMaterial =
    materialSize && (materialSize[0] !== texW || materialSize[1] !== texH);
  const material =
    materialSize && !separateMaterial
      ? createWeatherCloudMaterial(field, texW, texH)
      : undefined;
  const optics = material
    ? createWeatherCloudOptics(field, texW, texH)
    : undefined;
  const verticalCoverage = vertical ? new Float32Array(texW * texH) : undefined;
  const hasType = field.type !== undefined && field.type.length === gw * gh;
  const hasBase =
    field.baseMeters !== undefined && field.baseMeters.length === gw * gh;
  const hasDensity =
    field.densityBias !== undefined && field.densityBias.length === gw * gh;
  // `bounds` is required by the type, but `packWeatherField` is a public export
  // and an external caller can still hand over a field without them. A
  // bounds-less field falls back to the global window rather than throwing.
  const bounds = field.bounds ?? GLOBAL_WEATHER_BOUNDS;
  const registration = field.registration ?? DEFAULT_WEATHER_GRID_REGISTRATION;
  const sentinel = field.noDataValue;
  const fill =
    options?.noDataFill ?? field.noDataFill ?? PROCEDURAL_NO_DATA_FILL;
  const wrapX = weatherFieldWrapsLongitude(bounds, registration);
  const nativeCoverage =
    registration === "cell" &&
    gw === texW &&
    gh === texH &&
    field.coverage.length === gw * gh &&
    bounds.west === GLOBAL_WEATHER_BOUNDS.west &&
    bounds.east === GLOBAL_WEATHER_BOUNDS.east &&
    bounds.north === GLOBAL_WEATHER_BOUNDS.north &&
    bounds.south === GLOBAL_WEATHER_BOUNDS.south &&
    !options?.typedMaterials &&
    !observationSupport &&
    !materialOnly &&
    !field.type &&
    !field.densityBias &&
    !field.baseMeters &&
    !field.topMeters &&
    !field.layers &&
    !("material" in field) &&
    !("opticalDepth" in field);
  // The divide/multiply round trip can move a native center off its index.
  // Only exact centers have a single contributing coverage tap.
  const exactColumns = nativeCoverage ? new Uint8Array(texW) : undefined;
  if (exactColumns) {
    for (let x = 0; x < texW; x++) {
      const fx = weatherFieldGridCoordinate((x + 0.5) / texW, gw, registration);
      exactColumns[x] = Number(fx === x);
    }
  }
  const constantQuad = fill.kind === "constant" ? constantFillQuad(fill) : null;
  let fillMap: Uint8Array | null = null;
  // Which texels took the no-data fill. Allocated only when something is
  // actually filled; see the restore pass after the low-pass below.
  let filledMask: Uint8Array | null = null;

  const taps: BilinearTaps = {
    i00: 0,
    i10: 0,
    i01: 0,
    i11: 0,
    tx: 0,
    ty: 0,
    v00: false,
    v10: false,
    v01: false,
    v11: false,
    valid: 0,
    weightSum: 0,
  };
  let observedTexels = 0;
  let filledTexels = 0;

  if (canUseDirectCellGridFastPath(field, texW, texH, registration, bounds)) {
    const direct = yield* packDirectCellGridSteps({
      field,
      out,
      texW,
      texH,
      materialOnly,
      hasType,
      hasBase,
      hasDensity,
      cloudBaseNormMeters: CLOUD_BASE_NORM_METERS,
      constantQuad,
      sentinel,
      material,
      optics,
      vertical,
      verticalCoverage,
      observationSupport,
      encodeChannel,
    });
    observedTexels = direct.observedTexels;
    filledTexels = direct.filledTexels;
    filledMask = direct.filledMask;
    fillMap = direct.fillMap;
  } else {
    let sliceStartMs = performance.now();
    for (let ty = 0; ty < texH; ty++) {
      if (shouldYieldWeatherPackRow(texW, texH, ty, sliceStartMs)) {
        yield "rows";
        sliceStartMs = performance.now();
      }
      // Row 0 is north in both the field and the texture, so the v axes align.
      // Resample at texel centres, `(ty + 0.5) / texH`, rather than at texel
      // indices normalized over `texH - 1`. A `linear` sampler reconstructs the
      // stored value at the texel centre, so an edge-anchored mapping puts the
      // field up to half a texel off in longitude — exactly the pair of values
      // `addressModeU: "repeat"` blends across the antimeridian.
      const texelV = (ty + 0.5) / texH;
      // Then place that texel inside the field's own window. For a
      // global field this is the identity, so the expression below is still the
      // plain `((ty + 0.5) / texH) * (gh - 1)`.
      const fv = weatherFieldV(texelV, bounds);
      const insideLat = fv >= 0 && fv <= 1;
      const fy = weatherFieldGridCoordinate(fv, gh, registration);
      for (let tx = 0; tx < texW; tx++) {
        const texelU = (tx + 0.5) / texW;
        const fu = weatherFieldU(texelU, bounds);
        const i = (ty * texW + tx) * 4;

        taps.valid = 0;
        if (insideLat && fu >= 0 && fu <= 1) {
          const fx = weatherFieldGridCoordinate(fu, gw, registration);
          resolveTaps(taps, field.coverage, gw, gh, fx, fy, wrapX, sentinel);
        }

        if (taps.valid === 0) {
          // Outside the field's bounds, or every contributing cell is no-data.
          filledTexels++;
          if (materialOnly) {
            continue;
          }
          filledMask = filledMask ?? new Uint8Array(texW * texH);
          filledMask[ty * texW + tx] = 1;
          if (constantQuad !== null) {
            out[i] = constantQuad[0];
            out[i + 1] = constantQuad[1];
            out[i + 2] = constantQuad[2];
            out[i + 3] = constantQuad[3];
          } else {
            if (fillMap === null) {
              fillMap = (yield "fill")!;
              sliceStartMs = performance.now();
            }
            out[i] = fillMap[i];
            out[i + 1] = fillMap[i + 1];
            out[i + 2] = fillMap[i + 2];
            out[i + 3] = fillMap[i + 3];
          }
          continue;
        }

        observedTexels++;
        if (material) {
          sampleWeatherCloudMaterial(field, taps, material, i / 4);
        }
        if (optics) {
          sampleWeatherCloudOptics(field, taps, optics, i / 4);
        }
        if (observationSupport) {
          observationSupport[i] = Math.round(Math.min(1, taps.weightSum) * 255);
        }
        if (vertical) {
          const support = sampleWeatherVertical(
            field,
            taps,
            vertical,
            verticalCoverage!,
            i / 4,
          );
          if (observationSupport) {
            observationSupport[i + 1] = Math.round(Math.min(1, support) * 255);
          }
        }
        out[i] = encodeChannel(evaluateTaps(field.coverage, taps), 0);
        if (materialOnly) {
          continue;
        }
        // G: cloud-type index (CloudType 0..10) packed as index/10 → 0..255, so the
        // shader recovers the genus via round(G/255 * 10). Scaffolding until the
        // shader reads G; default 128 (mid) when no type is provided (matches the
        // procedural map's G).
        out[i + 1] = hasType
          ? encodeChannel(
              evaluateTaps(field.type as Float32Array, taps) / 10.0,
              128,
            )
          : 128;
        out[i + 2] = hasBase
          ? encodeChannel(
              evaluateTaps(field.baseMeters as Float32Array, taps) /
                CLOUD_BASE_NORM_METERS,
              0,
            )
          : 0;
        out[i + 3] = hasDensity
          ? encodeChannel(
              evaluateTaps(field.densityBias as Float32Array, taps),
              128,
            )
          : 128;
      }
    }
  }

  const packedMaterial = material
    ? finishWeatherCloudMaterial(material, texW, texH, out, optics)
    : separateMaterial
      ? (yield* packWeatherFieldSteps(
          { ...field, layers: undefined },
          materialSize[0],
          materialSize[1],
          options,
          undefined,
          true,
        )).material
      : undefined;
  // Pole-safe: collapse the polar-cap rows to a single longitude value and taper
  // the longitudinal over-sampling below them, so a straight-down polar camera
  // does not read a different cell per azimuth. An exact no-op below ~59 deg.
  if (observationSupport) {
    filterWeatherCloudLayer(out, observationSupport, texW, texH);
  } else {
    applyEquirectPolarLowPass(out, texW, texH);
  }
  // Then put the procedural fill back, because the low-pass above would filter
  // it a second time. `buildProceduralWeatherMap` ends with this same filter at
  // this same size, so the fill bytes arrive already band-limited, and
  // re-filtering widens the kernel — a box convolved with a box is triangular —
  // which moves bytes near the poles: at 256 x 128 it moves 6,061 of 131,072
  // bytes by up to 30/255 across 42 of the 128 rows; the mechanism is
  // size-independent, the figures are not. That would break the byte-continuity
  // with the no-provider render that `WeatherFieldGrid` gives as the reason
  // `procedural` is the default fill, so attaching or detaching a partial
  // provider — METAR emits no-data for most of the planet — would visibly
  // re-blur high-latitude cloud structure where nothing was observed.
  restoreProceduralNoDataFill(out, filledMask, texW, texH, fillMap);
  const layers =
    !materialOnly && field.layers
      ? yield* packWeatherCloudLayerSteps(field, texW, texH, options)
      : undefined;
  return {
    bytes: out,
    ...(packedMaterial ? { material: packedMaterial } : {}),
    ...(layers ? { layers } : {}),
    ...(vertical
      ? {
          vertical: finishWeatherVertical(
            vertical,
            texW,
            texH,
            verticalCoverage!,
          ),
        }
      : {}),
    observedTexels,
    filledTexels,
    registration,
    fillKind: fill.kind,
    global: isGlobalWeatherWindow(bounds),
  };
}

/**
 * Resamples a {@link WeatherField} to a `texW x texH` rgba8 weather texture.
 *
 * A thin wrapper over {@link packWeatherFieldDetailed} — the same work, bytes
 * only.
 *
 * @param field The normalized weather grid.
 * @param texW Texture width (default {@link WEATHER_MAP_TEX_WIDTH}, which the
 *   renderer's `WEATHER_TEX_W` must equal).
 * @param texH Texture height (default {@link WEATHER_MAP_TEX_HEIGHT}, which the
 *   renderer's `WEATHER_TEX_H` must equal).
 * @param options Per-call overrides (currently the no-data fill).
 * @returns rgba8 bytes, length `texW*texH*4`.
 */
export function packWeatherField(
  field: WeatherField,
  texW: number = WEATHER_MAP_TEX_WIDTH,
  texH: number = WEATHER_MAP_TEX_HEIGHT,
  options?: WeatherPackOptions,
): Uint8Array {
  return packWeatherFieldDetailed(field, texW, texH, options).bytes;
}

function* packWeatherCloudLayerSteps(
  field: WeatherField,
  width: number,
  height: number,
  options?: WeatherPackOptions,
): Generator<
  "rows" | "nativeRows" | "fill",
  PackedWeatherCloudLayers,
  Uint8Array | undefined
> {
  const plane = width * height * 4,
    bytes = new Uint8Array(plane * 9);
  const bounds: PackedWeatherCloudLayers["bounds"][number][] = [];
  const materials: (PackedWeatherCloudMaterial | undefined)[] = [];
  for (let layer = 0; layer < 3; layer++) {
    const population = field.layers![layer],
      start = layer * 3 * plane;
    const support = bytes.subarray(start + plane * 2, start + plane * 3);
    // Clearing layers bounds the delegation to one ordinary pack per population.
    // Each one retains its own unknown support and full physical height range.
    const packed = yield* packWeatherFieldSteps(
      {
        gridWidth: field.gridWidth,
        gridHeight: field.gridHeight,
        bounds: field.bounds,
        registration: field.registration,
        noDataValue: field.noDataValue,
        noDataFill: field.noDataFill,
        coverage: population.coverage,
        baseMeters: population.baseMeters,
        topMeters: population.topMeters,
        type: population.type,
        ...(options?.typedMaterials
          ? {
              material: population.material,
              opticalDepth: population.opticalDepth,
            }
          : {}),
        densityBias: population.densityBias,
      },
      width,
      height,
      options,
      support,
    );
    bytes.set(packed.bytes, start);
    materials.push(packed.material);
    if (packed.vertical) {
      bytes.set(packed.vertical.bytes, start + plane);
      bounds.push(
        Object.freeze({
          minimumBase: packed.vertical.minimumBase,
          maximumTop: packed.vertical.maximumTop,
        }),
      );
    } else {
      bounds.push(undefined);
    }
  }
  return Object.freeze({
    bytes,
    bounds: Object.freeze(bounds),
    ...(materials.some(Boolean) ? { materials: Object.freeze(materials) } : {}),
  });
}
