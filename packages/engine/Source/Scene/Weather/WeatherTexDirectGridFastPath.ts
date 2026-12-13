/**
 * Direct 1:1 cell-registered fast-path and fair cooperative yield scheduler for
 * {@link WeatherTexPacker}.
 *
 * When a global {@link WeatherField} is `"cell"`-registered and its grid
 * dimensions match `(texW, texH)`, every output texel centre `(tx + 0.5) / texW`,
 * `(ty + 0.5) / texH` maps to exact integer source indices `(tx, ty)` with zero
 * fractional bilinear offset (`txFrac === 0`, `tyFrac === 0`), so cell
 * `ty * texW + tx` carries weight `1.0` and its three neighbours carry weight
 * `0.0`. Evaluating the single cell directly avoids per-texel coordinate
 * transforms and 4-tap renormalization while producing bit-identical RGBA8,
 * vertical, material, and optics planes.
 *
 * @module Scene/Weather/WeatherTexDirectGridFastPath
 */
import { sampleWeatherCloudMaterial } from "./WeatherCloudMaterial.js";
import { sampleWeatherCloudOptics } from "./WeatherCloudOptics.js";
import {
  isGlobalWeatherWindow,
  isWeatherSampleObserved,
  type WeatherGridRegistration,
} from "./WeatherFieldGrid.js";
import type { WeatherBounds, WeatherField } from "./WeatherTypes.js";
import { sampleWeatherVertical } from "./WeatherVerticalField.js";

type WeatherCloudMaterialScratch = Parameters<
  typeof sampleWeatherCloudMaterial
>[2];
type WeatherCloudOpticsScratch = Parameters<typeof sampleWeatherCloudOptics>[2];
type WeatherVerticalScratch = Parameters<typeof sampleWeatherVertical>[2];

/** Maximum synchronous CPU slice budget (milliseconds) before cooperative yield. */
export const WEATHER_PACK_SLICE_BUDGET_MS = 2.0;

export interface SingleCellTapAdapter {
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
  valid: number;
  weightSum: number;
}

export interface DirectCellGridPackContext {
  readonly field: WeatherField;
  readonly out: Uint8Array;
  readonly texW: number;
  readonly texH: number;
  readonly materialOnly: boolean;
  readonly hasType: boolean;
  readonly hasBase: boolean;
  readonly hasDensity: boolean;
  readonly cloudBaseNormMeters: number;
  readonly constantQuad: Uint8Array | null;
  readonly sentinel: number | undefined;
  readonly material: WeatherCloudMaterialScratch | undefined;
  readonly optics: WeatherCloudOpticsScratch | undefined;
  readonly vertical: WeatherVerticalScratch | undefined;
  readonly verticalCoverage: Float32Array | undefined;
  readonly observationSupport: Uint8Array | undefined;
  readonly encodeChannel: (value: number, fallback: number) => number;
}

export interface DirectCellGridPackOutcome {
  readonly observedTexels: number;
  readonly filledTexels: number;
  readonly filledMask: Uint8Array | null;
  readonly fillMap: Uint8Array | null;
}

interface SchedulerYieldGlobal {
  readonly scheduler?: {
    readonly yield?: () => Promise<void>;
  };
}

/**
 * Returns `true` when `field` is cell-registered over the global equirectangular
 * window at exact `1:1` `(texW, texH)` resolution.
 */
export function canUseDirectCellGridFastPath(
  field: WeatherField,
  texW: number,
  texH: number,
  registration: WeatherGridRegistration,
  bounds: WeatherBounds,
): boolean {
  return (
    registration === "cell" &&
    field.gridWidth === texW &&
    field.gridHeight === texH &&
    isGlobalWeatherWindow(bounds)
  );
}

/**
 * Decides whether cooperative row packing should yield before starting row `ty`.
 * Yields deterministically every 8 rows on >= 64K-texel grids or whenever the
 * current slice exceeds {@link WEATHER_PACK_SLICE_BUDGET_MS}.
 */
export function shouldYieldWeatherPackRow(
  texW: number,
  texH: number,
  ty: number,
  sliceStartMs: number,
): boolean {
  if (ty === 0) {
    return texW * texH >= 65536;
  }
  if (texW * texH >= 65536 && ty % 8 === 0) {
    return true;
  }
  if (
    ty % 4 === 0 &&
    performance.now() - sliceStartMs >= WEATHER_PACK_SLICE_BUDGET_MS
  ) {
    return true;
  }
  return false;
}

/**
 * Interleaves macrotask `setTimeout(0)` turns (`turn % 4 === 0`, including turn 0)
 * with `scheduler.yield()` on turns `1..3` so microtask/continuation scheduling
 * never starves macrotask timers.
 */
export async function yieldWeatherPackTurn(turn: number): Promise<void> {
  if (turn % 4 !== 0) {
    const sched = (globalThis as unknown as SchedulerYieldGlobal).scheduler;
    if (typeof sched?.yield === "function") {
      try {
        await sched.yield();
        return;
      } catch {
        // Fall through to macrotask timer when scheduler.yield rejects.
      }
    }
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * Packs a `1:1` global cell-registered {@link WeatherField} without 4-tap
 * coordinate evaluation while maintaining identical generator yield semantics.
 */
export function* packDirectCellGridSteps(
  ctx: DirectCellGridPackContext,
): Generator<
  "rows" | "fill",
  DirectCellGridPackOutcome,
  Uint8Array | undefined
> {
  const {
    field,
    out,
    texW,
    texH,
    materialOnly,
    hasType,
    hasBase,
    hasDensity,
    cloudBaseNormMeters,
    constantQuad,
    sentinel,
    material,
    optics,
    vertical,
    verticalCoverage,
    observationSupport,
    encodeChannel,
  } = ctx;

  const coverage = field.coverage;
  const types = field.type;
  const bases = field.baseMeters;
  const densities = field.densityBias;

  const tap: SingleCellTapAdapter = {
    i00: 0,
    i10: 0,
    i01: 0,
    i11: 0,
    tx: 0,
    ty: 0,
    v00: true,
    v10: false,
    v01: false,
    v11: false,
    valid: 1,
    weightSum: 1,
  };

  let observedTexels = 0;
  let filledTexels = 0;
  let filledMask: Uint8Array | null = null;
  let fillMap: Uint8Array | null = null;
  let sliceStartMs = performance.now();

  for (let ty = 0; ty < texH; ty++) {
    if (shouldYieldWeatherPackRow(texW, texH, ty, sliceStartMs)) {
      yield "rows";
      sliceStartMs = performance.now();
    }
    const rowBase = ty * texW;
    for (let tx = 0; tx < texW; tx++) {
      const cell = rowBase + tx;
      const i = cell * 4;
      const cov = coverage[cell];
      if (!isWeatherSampleObserved(cov, sentinel)) {
        filledTexels++;
        if (materialOnly) {
          continue;
        }
        filledMask = filledMask ?? new Uint8Array(texW * texH);
        filledMask[cell] = 1;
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
      if (material || optics || vertical) {
        tap.i00 = cell;
        tap.i10 = cell;
        tap.i01 = cell;
        tap.i11 = cell;
        if (material) {
          sampleWeatherCloudMaterial(field, tap, material, cell);
        }
        if (optics) {
          sampleWeatherCloudOptics(field, tap, optics, cell);
        }
        if (vertical) {
          const support = sampleWeatherVertical(
            field,
            tap,
            vertical,
            verticalCoverage!,
            cell,
          );
          if (observationSupport) {
            observationSupport[i + 1] = Math.round(Math.min(1, support) * 255);
          }
        }
      }
      if (observationSupport) {
        observationSupport[i] = 255;
      }
      out[i] = encodeChannel(cov, 0);
      if (materialOnly) {
        continue;
      }
      out[i + 1] = hasType
        ? encodeChannel((types as Float32Array)[cell] / 10.0, 128)
        : 128;
      out[i + 2] = hasBase
        ? encodeChannel((bases as Float32Array)[cell] / cloudBaseNormMeters, 0)
        : 0;
      out[i + 3] = hasDensity
        ? encodeChannel((densities as Float32Array)[cell], 128)
        : 128;
    }
  }

  return {
    observedTexels,
    filledTexels,
    filledMask,
    fillMap,
  };
}
