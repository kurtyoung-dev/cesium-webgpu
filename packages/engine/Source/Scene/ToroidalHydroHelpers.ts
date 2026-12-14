import type { RasterizePolygonInput } from "../Core/rasterizeWaterMaskTileKernel.ts";
import type {
  HydroGeographicRect,
  WaterRegionCollectionLike,
  WaterRegionOverrideLike,
} from "./ToroidalHydroClipmap.ts";

/**
 * Resampling and antimeridian region-polygon helpers for `ToroidalHydroClipmap.ts`,
 * extracted so `ToroidalHydroClipmap.ts` stays below the 950-line budget.
 *
 * @module Scene/ToroidalHydroHelpers
 * @private
 */

const WATER_TYPE_CODES: Record<string, number> = {
  OCEAN: 1,
  SEA: 1,
  ESTUARY: 1,
  ANCIENT_RIFT_LAKE: 3,
  HYPERSALINE_LAKE: 4,
  SWAMP: 6,
  WETLAND: 6,
  BLACKWATER_RIVER: 6,
  RIVER_LINE: 9,
  RIVER_AREA: 9,
};

export const resolveHydroWaterTypeCode = (wt?: string): number =>
  (wt && WATER_TYPE_CODES[wt]) || 2;

export function resampleHydroSquare(
  src: Uint8Array,
  rgba: Uint8Array | undefined,
  dim: number,
  w: number,
  h: number,
): { baseMask: Uint8Array; baseRgbaHydro?: Uint8Array } {
  const baseMask = new Uint8Array(w * h);
  const baseRgbaHydro =
    rgba && rgba.length >= dim * dim * 4
      ? new Uint8Array(w * h * 4)
      : undefined;
  const maxIdx = Math.max(0, dim - 1);
  for (let y = 0; y < h; y++) {
    const fy = (1.0 - (y + 0.5) / h) * dim - 0.5;
    const y0 = Math.max(0, Math.min(maxIdx, Math.floor(fy)));
    const y1 = Math.min(maxIdx, y0 + 1);
    const wy = dim > 1 ? Math.max(0.0, Math.min(1.0, fy - y0)) : 0.0;
    const sy = Math.max(
      0,
      Math.min(maxIdx, Math.floor((1.0 - (y + 0.5) / h) * dim)),
    );
    for (let x = 0; x < w; x++) {
      const fx = ((x + 0.5) / w) * dim - 0.5;
      const x0 = Math.max(0, Math.min(maxIdx, Math.floor(fx)));
      const x1 = Math.min(maxIdx, x0 + 1);
      const wx = dim > 1 ? Math.max(0.0, Math.min(1.0, fx - x0)) : 0.0;
      const d = y * w + x;
      if (dim > 1) {
        const m00 = src[y0 * dim + x0];
        const m10 = src[y0 * dim + x1];
        const m01 = src[y1 * dim + x0];
        const m11 = src[y1 * dim + x1];
        const top = m00 + (m10 - m00) * wx;
        const bot = m01 + (m11 - m01) * wx;
        baseMask[d] = Math.round(top + (bot - top) * wy);
      } else {
        baseMask[d] = src[0];
      }
      if (baseRgbaHydro && rgba) {
        const sx = Math.max(
          0,
          Math.min(maxIdx, Math.floor(((x + 0.5) / w) * dim)),
        );
        const s = sy * dim + sx;
        const o = d * 4;
        baseRgbaHydro.set(rgba.subarray(s * 4, s * 4 + 4), o);
        baseRgbaHydro[o] = baseMask[d];
      }
    }
  }
  return { baseMask, baseRgbaHydro };
}

export function appendToroidalWaterRegionPolygons(
  regions: WaterRegionCollectionLike | null | undefined,
  nr: HydroGeographicRect,
  polygons: RasterizePolygonInput[],
  initialDefaultDepth: number | undefined,
): number | undefined {
  let defDepth = initialDefaultDepth;
  const queryable = regions as
    | (WaterRegionCollectionLike & {
        queryRectangle?: (
          rect: HydroGeographicRect,
        ) => readonly WaterRegionOverrideLike[];
      })
    | null
    | undefined;
  const candidateRegs =
    typeof queryable?.queryRectangle === "function"
      ? queryable.queryRectangle(nr)
      : (regions?._regions ?? []);
  for (const reg of candidateRegs) {
    if (reg.north <= nr.south || reg.south >= nr.north) {
      continue;
    }
    const { west: rw, south: rs, east: re, north: rn } = reg;
    const lonSegs: [number, number][] =
      rw <= re
        ? [[rw, re]]
        : [
            [rw, Math.PI],
            [-Math.PI, re],
          ];
    for (const [sw, se] of lonSegs) {
      polygons.push({
        coords: [sw, rs, se, rs, se, rn, sw, rn],
        waterTypeCode: resolveHydroWaterTypeCode(reg.waterType),
        opticalClass: Math.max(0.0, Math.min(1.0, (reg.jerlovType ?? 2) / 9.0)),
        invert: reg.invert === true,
      });
    }
    if (reg.maxDepthMeters !== undefined && defDepth === undefined) {
      defDepth = reg.maxDepthMeters;
    }
  }
  return defDepth;
}

export default {
  resolveHydroWaterTypeCode,
  resampleHydroSquare,
  appendToroidalWaterRegionPolygons,
};
