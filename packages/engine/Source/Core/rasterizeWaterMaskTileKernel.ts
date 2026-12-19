/**
 * Pure zero-dependency hydrography and bathymetry strip rasterization kernel.
 * Free of `self`, `window`, DOM, and `Scene/*` imports.
 * @module Core/rasterizeWaterMaskTileKernel
 */
const TAU = Math.PI * 2.0;
const R_M = 6378137.0;

type NumArr = Float32Array | readonly number[];
type ByteArr = Uint8Array | readonly number[];
export type RasterizePolygonInput = {
  coords: NumArr;
  ringCounts?: Uint32Array | readonly number[];
  waterTypeCode?: number;
  opticalClass?: number;
  invert?: boolean;
};
export type RasterizeRiverInput = {
  coords: NumArr;
  widthMeters?: number;
  waterTypeCode?: number;
  opticalClass?: number;
};
export type RasterizeBathymetryInput = Record<"width" | "height", number> & {
  depthsMeters: NumArr;
};
export type RasterizeWaterMaskTileParams = Record<
  "width" | "height" | "west" | "south" | "east" | "north",
  number
> & {
  oceanDefault?: boolean;
  defaultWaterTypeCode?: number;
  defaultOpticalClass?: number;
  defaultDepthMeters?: number;
  sdfRadiusTexels?: number;
  wetSideCoastEdt?: boolean;
  baseMask?: ByteArr;
  baseRgbaHydro?: ByteArr;
  polygons?: readonly RasterizePolygonInput[];
  rivers?: readonly RasterizeRiverInput[];
  bathymetry?: RasterizeBathymetryInput;
};
export type RasterizeWaterMaskTileResult = Record<"width" | "height", number> &
  Record<"hydroBuffer" | "bathyBuffer", ArrayBuffer>;

const clamp = (v: number, a: number, b: number): number =>
  v < a ? a : v > b ? b : v;
const u8 = (v: number): number => Math.round(clamp(v, 0.0, 255.0));
const wrap = (d: number): number => d - Math.round(d / TAU) * TAU;

function inRing(
  lon: number,
  lat: number,
  c: NumArr,
  off: number,
  n: number,
  ref: number,
): boolean {
  let hit = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = [ref + wrap(c[(off + i) * 2] - ref), c[(off + i) * 2 + 1]];
    const [xj, yj] = [ref + wrap(c[(off + j) * 2] - ref), c[(off + j) * 2 + 1]];
    if (
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    ) {
      hit = !hit;
    }
  }
  return hit;
}

export function rasterizeWaterMaskTile(
  p: RasterizeWaterMaskTileParams,
  transfer?: ArrayBuffer[],
): RasterizeWaterMaskTileResult {
  const [w, h] = [Math.max(1, p.width | 0), Math.max(1, p.height | 0)];
  const [west, south] = [+p.west || 0, +p.south || 0];
  const [east, north] = [+p.east || 0, +p.north || 0];
  const dLon = east >= west ? east - west : east + TAU - west;
  const [dLat, ref, nPx] = [north - south, west + dLon * 0.5, w * h];
  const [hydro, bathy] = [new Uint8Array(nPx * 4), new Uint8Array(nPx * 4)];
  const [cov, ocean] = [new Float32Array(nPx), p.oceanDefault === true ? 1 : 0];
  const defCode = ocean > 0 ? u8(p.defaultWaterTypeCode ?? 1) : 0;
  const defOpt = ocean > 0 ? u8((p.defaultOpticalClass ?? 0.15) * 255) : 0;
  const { baseRgbaHydro: bRgba, baseMask: bMask } = p;
  const hasRgba = bRgba !== undefined && bRgba.length >= nPx * 4;
  const hasMask = bMask !== undefined && bMask.length >= nPx;
  const wetEdt = p.wetSideCoastEdt === true && (hasRgba || hasMask);
  for (let i = 0; i < nPx; i++) {
    const o = i * 4;
    if (hasRgba) {
      const [m, g] = [bRgba[o] / 255, bRgba[o + 1]];
      cov[i] = m;
      const isWet = wetEdt ? m >= 0.5 || (g & 15) >= 2 : m > 0.01;
      const c1 = isWet
        ? wetEdt
          ? (g & 0xf0) | (g & 15 || defCode || 1)
          : g & 15 || defCode || 1
        : 0;
      hydro.set(
        [
          bRgba[o],
          c1,
          (g & 15) === 9 ? bRgba[o + 2] : 128,
          isWet ? ((g >>> 4) & 15) * 17 : 0,
        ],
        o,
      );
    } else if (hasMask) {
      const m = bMask[i] / 255;
      const isWet = wetEdt ? m >= 0.5 : m > 0.01;
      cov[i] = m;
      hydro.set(
        [bMask[i], isWet ? defCode || 1 : 0, 128, isWet ? defOpt || 38 : 0],
        o,
      );
    } else {
      cov[i] = ocean;
      hydro.set([0, defCode, 128, defOpt], o);
    }
  }

  const polys = p.polygons ?? [];
  for (const poly of polys) {
    const c = poly.coords;
    if (!c || c.length < 6) {
      continue;
    }
    const rings = poly.ringCounts;
    const code = u8(poly.waterTypeCode ?? 2);
    const opt = u8((poly.opticalClass ?? 0.25) * 255.0);
    const inv = poly.invert === true;
    for (let y = 0; y < h; y++) {
      const lat = south + ((y + 0.5) / h) * dLat;
      for (let x = 0; x < w; x++) {
        const lon = ref + wrap(west + ((x + 0.5) / w) * dLon - ref);
        let hit = false;
        if (rings && rings.length > 0) {
          for (let r = 0, off = 0; r < rings.length; off += rings[r++] | 0) {
            const rn = rings[r] | 0;
            if (rn >= 3 && inRing(lon, lat, c, off, rn, ref)) {
              hit = !hit;
            }
          }
        } else {
          hit = inRing(lon, lat, c, 0, c.length >>> 1, ref);
        }
        if (hit) {
          const idx = y * w + x;
          cov[idx] = inv ? 0.0 : 1.0;
          hydro[idx * 4 + 1] = inv ? 0 : code;
          hydro[idx * 4 + 3] = inv ? 0 : opt;
        }
      }
    }
  }

  if ((!hasRgba && !hasMask) || polys.length > 0 || wetEdt) {
    const rad = clamp(p.sdfRadiusTexels ?? 2, 0, wetEdt ? 14 : 6) | 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const v = cov[idx];
        const tc = hydro[idx * 4 + 1] & 15;
        const runWet = wetEdt && v >= 0.5 && tc <= 1;
        const runFull = !wetEdt && (v === 0 || v === 1);
        if (rad > 0 && w > 1 && h > 1 && (runWet || runFull)) {
          let best = (rad + 1) ** 2;
          for (
            let ny = Math.max(0, y - rad);
            ny <= Math.min(h - 1, y + rad);
            ny++
          ) {
            for (
              let nx = Math.max(0, x - rad);
              nx <= Math.min(w - 1, x + rad);
              nx++
            ) {
              if (cov[ny * w + nx] >= 0.5 !== v >= 0.5) {
                best = Math.min(best, (nx - x) ** 2 + (ny - y) ** 2);
              }
            }
          }
          const d = Math.sqrt(best);
          const outV = runWet
            ? d > rad
              ? v
              : Math.min(
                  v,
                  clamp(0.51 + 0.49 * clamp((d - 0.5) / rad, 0, 1), 0.51, 1),
                )
            : d > rad
              ? v
              : 0.5 + (v >= 0.5 ? 0.5 : -0.5) * ((d - 0.5) / rad);
          hydro[idx * 4] = u8(outV * 255);
        } else {
          hydro[idx * 4] = u8(v * 255);
        }
      }
    }
  }
  const latM = Math.max(1, (Math.abs(dLat) * R_M) / h);
  for (const rv of p.rivers ?? []) {
    const c = rv.coords;
    if (!c || c.length < 4) {
      continue;
    }
    const hw = Math.max(2, (rv.widthMeters ?? 60) * 0.5);
    const [fth, code, opt] = [
      Math.max(hw * 0.6, latM * 1.25),
      u8(rv.waterTypeCode ?? 9),
      u8((rv.opticalClass ?? 0.55) * 255),
    ];
    const [reach, invLat] = [hw + fth, (1 / Math.max(1e-12, dLat)) * h];
    for (let s = 0, segs = (c.length >>> 1) - 1; s < segs; s++) {
      const [x0, y0] = [ref + wrap(c[s * 2] - ref), c[s * 2 + 1]];
      const [x1, y1] = [ref + wrap(c[s * 2 + 2] - ref), c[s * 2 + 3]];
      const cosL = Math.max(0.05, Math.cos(0.5 * (y0 + y1)));
      const [dx, dy] = [(x1 - x0) * cosL * R_M, (y1 - y0) * R_M];
      const [lSq, tanB, pad] = [
        dx * dx + dy * dy,
        u8((Math.atan2(dy, dx) / TAU + 0.5) * 255),
        reach / R_M,
      ];
      const r0 = clamp(
        Math.floor((Math.min(y0, y1) - pad - south) * invLat),
        0,
        h - 1,
      );
      const r1 = clamp(
        Math.ceil((Math.max(y0, y1) + pad - south) * invLat),
        0,
        h - 1,
      );
      for (let y = r0; y <= r1; y++) {
        const py = (south + ((y + 0.5) / h) * dLat - y0) * R_M;
        for (let x = 0; x < w; x++) {
          const px =
            (ref + wrap(west + ((x + 0.5) / w) * dLon - ref) - x0) * cosL * R_M;
          const t = lSq > 1e-6 ? clamp((px * dx + py * dy) / lSq, 0, 1) : 0;
          const dist = Math.hypot(px - t * dx, py - t * dy);
          if (dist <= reach) {
            const [cb, o] = [
              u8((dist <= hw ? 1 : 1 - (dist - hw) / fth) * 255),
              (y * w + x) * 4,
            ];
            if (cb > hydro[o]) {
              hydro.set([cb, code, tanB, opt], o);
            }
          }
        }
      }
    }
  }
  const [depths, fbD] = [
    new Float32Array(nPx),
    Math.max(0, +(p.defaultDepthMeters ?? 40)),
  ];
  const {
    width: rbw = 0,
    height: rbh = 0,
    depthsMeters: bd,
  } = p.bathymetry ?? {};
  const [bw, bh] = [rbw | 0, rbh | 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (bw > 0 && bh > 0 && bd && bd.length >= bw * bh) {
        const [fx, fy] = [
          ((x + 0.5) / w) * Math.max(0, bw - 1),
          ((y + 0.5) / h) * Math.max(0, bh - 1),
        ];
        const [ix, iy, tx, ty] = [fx | 0, fy | 0, fx - (fx | 0), fy - (fy | 0)];
        const [ix1, iy1] = [Math.min(bw - 1, ix + 1), Math.min(bh - 1, iy + 1)];
        const top = bd[iy * bw + ix] * (1 - tx) + bd[iy * bw + ix1] * tx;
        const bot = bd[iy1 * bw + ix] * (1 - tx) + bd[iy1 * bw + ix1] * tx;
        depths[idx] = Math.max(0, top * (1 - ty) + bot * ty);
      } else if (
        wetEdt
          ? hydro[idx * 4] >= 128 || (hydro[idx * 4 + 1] & 15) >= 2
          : hydro[idx * 4] > 0
      ) {
        const s = hasRgba ? bRgba[idx * 4 + 2] / 255 : 0;
        depths[idx] =
          hasRgba && (hydro[idx * 4 + 1] & 15) === 9
            ? 4
            : s > 0
              ? s * s * 11000
              : (hydro[idx * 4] / 255) * fbD;
      }
    }
  }
  const sxM = Math.max(
    1,
    ((Math.abs(dLon) * R_M) / w) * Math.max(0.1, Math.cos(south + 0.5 * dLat)),
  );
  for (let y = 0; y < h; y++) {
    const [yp, yn] = [Math.max(0, y - 1), Math.min(h - 1, y + 1)];
    for (let x = 0; x < w; x++) {
      const [xp, xn, idx] = [
        Math.max(0, x - 1),
        Math.min(w - 1, x + 1),
        y * w + x,
      ];
      const [d, q] = [
        depths[idx],
        clamp(Math.round(depths[idx] * 5), 0, 65535),
      ];
      const gx =
        (depths[y * w + xn] - depths[y * w + xp]) /
        Math.max(sxM, (xn - xp) * sxM);
      const gy =
        (depths[yn * w + x] - depths[yp * w + x]) /
        Math.max(latM, (yn - yp) * latM);
      const slp = Math.min(1, Math.hypot(gx, gy));
      const haz =
        d > 0.05 && d < 15 ? u8(((1 - d / 15) * 0.8 + slp * 0.35) * 255) : 0;
      bathy.set([(q >>> 8) & 255, q & 255, u8(slp * 255), haz], idx * 4);
    }
  }
  if (Array.isArray(transfer)) {
    transfer.push(hydro.buffer, bathy.buffer);
  }
  return {
    width: w,
    height: h,
    hydroBuffer: hydro.buffer,
    bathyBuffer: bathy.buffer,
  };
}

export default Object.freeze({ rasterizeWaterMaskTile });
