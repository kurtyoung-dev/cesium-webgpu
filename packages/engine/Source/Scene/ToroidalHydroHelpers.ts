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
  for (let y = 0; y < h; y++) {
    const sy = Math.max(
      0,
      Math.min(dim - 1, Math.floor((1.0 - (y + 0.5) / h) * dim)),
    );
    for (let x = 0; x < w; x++) {
      const sx = Math.max(
        0,
        Math.min(dim - 1, Math.floor(((x + 0.5) / w) * dim)),
      );
      const s = sy * dim + sx;
      const d = y * w + x;
      baseMask[d] = src[s];
      if (baseRgbaHydro && rgba) {
        baseRgbaHydro.set(rgba.subarray(s * 4, s * 4 + 4), d * 4);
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
