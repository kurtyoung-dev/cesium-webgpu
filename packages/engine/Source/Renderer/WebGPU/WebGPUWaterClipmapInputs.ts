/**
 * CPU-side input preparation for the water clipmap bake: packs the source
 * hydrography (`rgba8unorm`), the source bathymetry (`r32float`) and the
 * 48-byte `WaterClipmapBakeParams` uniform that `WebGPUWaterClipmapBaker`
 * uploads.
 *
 * @private
 */
import type { RasterizeWaterMaskTileParams } from "../../Core/rasterizeWaterMaskTileKernel.js";
import { clamp } from "./WebGPUAlignmentAndMathUtils.js";

export const CLIPMAP_GPU_MAX_DIM = 1024;
export const CLIPMAP_BAKE_UNIFORM_BYTES = 48;
const WGS84_RADIUS_METERS = 6378137.0;
const TWO_PI = Math.PI * 2.0;

export interface PreparedWaterClipmapGpuInputs {
  width: number;
  height: number;
  srcHydroRgba: Uint8Array;
  bathyWidth: number;
  bathyHeight: number;
  srcBathyDepths: Float32Array;
  uniformBytes: ArrayBuffer;
}

function toU8(v: number): number {
  return Math.round(clamp(v, 0.0, 255.0));
}

/**
 * Packs initial `srcHydro` (`rgba8unorm`), `srcBathy` (`r32float`), and the
 * 48-byte `WaterClipmapBakeParams` uniform buffer matching
 * `Core/rasterizeWaterMaskTileKernel.ts`.
 */
export function prepareWaterClipmapGpuInputs(
  p: RasterizeWaterMaskTileParams,
  options?: {
    preRasterizedHydro?: Uint8Array;
    applySdf?: boolean;
    envelopeRadius?: number;
  },
): PreparedWaterClipmapGpuInputs {
  const w = Math.max(1, Math.min(CLIPMAP_GPU_MAX_DIM, p.width | 0));
  const h = Math.max(1, Math.min(CLIPMAP_GPU_MAX_DIM, p.height | 0));
  const west = +p.west || 0.0;
  const south = +p.south || 0.0;
  const east = +p.east || 0.0;
  const north = +p.north || 0.0;
  const dLon = east >= west ? east - west : east + TWO_PI - west;
  const dLat = north - south;
  const nPx = w * h;

  const ocean = p.oceanDefault === true ? 1 : 0;
  const defCode = ocean > 0 ? toU8(p.defaultWaterTypeCode ?? 1) : 0;
  const defOpt = ocean > 0 ? toU8((p.defaultOpticalClass ?? 0.15) * 255.0) : 0;
  const bRgba = p.baseRgbaHydro;
  const bMask = p.baseMask;
  const hasRgba = bRgba !== undefined && bRgba.length >= nPx * 4;
  const hasMask = bMask !== undefined && bMask.length >= nPx;
  const wetEdt = p.wetSideCoastEdt === true && (hasRgba || hasMask);
  // Under wetSideCoastEdt (World Terrain two-sided SDF), dry-side ramp texels
  // carry 0 < m < 0.50 with code = 0 and depth = 0: they are never promoted to
  // ocean (typeCode=1) or given bathymetry depth. Without it, m > 0.01 is wet.

  let srcHydroRgba: Uint8Array;
  if (
    options?.preRasterizedHydro &&
    options.preRasterizedHydro.length >= nPx * 4
  ) {
    srcHydroRgba = options.preRasterizedHydro.subarray(0, nPx * 4);
  } else {
    srcHydroRgba = new Uint8Array(nPx * 4);
    for (let i = 0; i < nPx; i++) {
      const o = i * 4;
      if (hasRgba && bRgba) {
        const m = bRgba[o] / 255.0;
        const g = bRgba[o + 1];
        const isWet = wetEdt ? m >= 0.5 || (g & 15) >= 2 : m > 0.01;
        srcHydroRgba[o] = bRgba[o];
        srcHydroRgba[o + 1] = isWet
          ? wetEdt
            ? (g & 0xf0) | (g & 15 || defCode || 1)
            : g & 15 || defCode || 1
          : 0;
        srcHydroRgba[o + 2] = (g & 15) === 9 ? bRgba[o + 2] : 128;
        srcHydroRgba[o + 3] = isWet ? ((g >>> 4) & 15) * 17 : 0;
      } else if (hasMask && bMask) {
        const m = bMask[i] / 255.0;
        const isWet = wetEdt ? m >= 0.5 : m > 0.01;
        srcHydroRgba[o] = bMask[i];
        srcHydroRgba[o + 1] = isWet ? defCode || 1 : 0;
        srcHydroRgba[o + 2] = 128;
        srcHydroRgba[o + 3] = isWet ? defOpt || 38 : 0;
      } else {
        srcHydroRgba[o] = ocean * 255;
        srcHydroRgba[o + 1] = defCode;
        srcHydroRgba[o + 2] = 128;
        srcHydroRgba[o + 3] = defOpt;
      }
    }
  }

  const rawBw = p.bathymetry?.width ?? 0;
  const rawBh = p.bathymetry?.height ?? 0;
  const bd = p.bathymetry?.depthsMeters;
  let bathyWidth = 0;
  let bathyHeight = 0;
  let rgbaDirectDepth = false;
  let srcBathyDepths: Float32Array;
  const fbDepth = Math.max(0.0, +(p.defaultDepthMeters ?? 40.0));

  if (rawBw > 0 && rawBh > 0 && bd && bd.length >= (rawBw | 0) * (rawBh | 0)) {
    bathyWidth = Math.min(CLIPMAP_GPU_MAX_DIM, rawBw | 0);
    bathyHeight = Math.min(CLIPMAP_GPU_MAX_DIM, rawBh | 0);
    srcBathyDepths = new Float32Array(bathyWidth * bathyHeight);
    for (let y = 0; y < bathyHeight; y++) {
      for (let x = 0; x < bathyWidth; x++) {
        srcBathyDepths[y * bathyWidth + x] = bd[y * (rawBw | 0) + x];
      }
    }
  } else if (hasRgba && bRgba) {
    for (let i = 0; i < nPx; i++) {
      const o = i * 4;
      if (
        srcHydroRgba[o] > 0 &&
        (srcHydroRgba[o + 1] & 15) !== 9 &&
        bRgba[o + 2] > 0
      ) {
        rgbaDirectDepth = true;
        break;
      }
    }
    if (rgbaDirectDepth) {
      bathyWidth = w;
      bathyHeight = h;
      srcBathyDepths = new Float32Array(nPx);
      for (let i = 0; i < nPx; i++) {
        const o = i * 4;
        const wetBathy = wetEdt
          ? srcHydroRgba[o] >= 128 || (srcHydroRgba[o + 1] & 15) >= 2
          : srcHydroRgba[o] > 0;
        if (wetBathy) {
          const s = bRgba[o + 2] / 255.0;
          srcBathyDepths[i] =
            (srcHydroRgba[o + 1] & 15) === 9
              ? 4.0
              : s > 0.0
                ? s * s * 11000.0
                : (srcHydroRgba[o] / 255.0) * fbDepth;
        }
      }
    } else {
      srcBathyDepths = new Float32Array(1);
    }
  } else {
    srcBathyDepths = new Float32Array(1);
  }

  const sdfRadius = clamp(p.sdfRadiusTexels ?? 2, 0, wetEdt ? 14 : 6) | 0;
  const applySdf =
    options?.applySdf !== undefined
      ? options.applySdf
        ? 1
        : 0
      : wetEdt
        ? 2
        : !hasRgba && !hasMask
          ? 1
          : 0;
  const envelopeRadius = Math.max(
    sdfRadius + 1,
    Math.min(CLIPMAP_GPU_MAX_DIM, (options?.envelopeRadius ?? 16) | 0),
  );
  const latMeters = Math.max(1.0, (Math.abs(dLat) * WGS84_RADIUS_METERS) / h);
  const sxMeters = Math.max(
    1.0,
    ((Math.abs(dLon) * WGS84_RADIUS_METERS) / w) *
      Math.max(0.1, Math.cos(south + 0.5 * dLat)),
  );

  const uniformBytes = new ArrayBuffer(CLIPMAP_BAKE_UNIFORM_BYTES);
  const u32 = new Uint32Array(uniformBytes);
  const f32 = new Float32Array(uniformBytes);
  u32[0] = w;
  u32[1] = h;
  u32[2] = sdfRadius;
  u32[3] = applySdf;
  u32[4] = bathyWidth;
  u32[5] = bathyHeight;
  u32[6] = (hasRgba ? 1 : 0) | (rgbaDirectDepth ? 2 : 0);
  u32[7] = envelopeRadius;
  f32[8] = sxMeters;
  f32[9] = latMeters;
  f32[10] = fbDepth;
  f32[11] = 0.0;

  return {
    width: w,
    height: h,
    srcHydroRgba,
    bathyWidth,
    bathyHeight,
    srcBathyDepths,
    uniformBytes,
  };
}
