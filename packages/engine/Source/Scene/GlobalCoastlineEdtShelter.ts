/**
 * Euclidean Distance Transform (EDT) coastal signed distance field (SDF) and
 * directional headland wind-fetch wave shelter fields for coastlines and lakes.
 *
 * Implements exact linear-time O(W * H) separable two-pass 2D Euclidean Distance
 * Transform (Felzenszwalb & Huttenlocher 2012) plus separable 1 4 6 4 1 binomial
 * band smoothing and leeward headland fetch shelter attenuation.
 *
 * @module GlobalCoastlineEdtShelter
 */

const SDF_INT_INF = 10000;
export const DEFAULT_COASTAL_SDF_RADIUS_TEXELS = 6.0;
const SDF_LUT_CAPACITY = 1024;

/**
 * Radius, in texels, of the separable binomial smoothing (weights 1 4 6 4 1)
 * applied to the transition band of every coastal and lake distance field.
 */
export const COASTAL_SDF_SMOOTHING_RADIUS_TEXELS = 2;

/**
 * Texels a tile mask is padded by on every side before its distance field is
 * built: the field's radius, one texel, and the smoothing radius, so border
 * texels of neighbouring tiles see the same neighbourhood without seams.
 */
export function coastalSdfPadTexels(
  sdfRadiusTexels: number,
  size: number,
): number {
  return size >= 32
    ? Math.ceil(sdfRadiusTexels) + 1 + COASTAL_SDF_SMOOTHING_RADIUS_TEXELS
    : 0;
}

let _scratchSize = 0;
let _scratchHDistSq = new Int32Array(0);
let _scratchBinaryMask = new Uint8Array(0);
let _scratchSmoothRows = new Uint16Array(0);
const _lutWater = new Uint8Array(SDF_LUT_CAPACITY);
const _lutLand = new Uint8Array(SDF_LUT_CAPACITY);
let _lastLutRadius = -1.0;
let _scratchEdtCov = new Float32Array(0);

function ensureSdfScratch(size: number): void {
  if (_scratchSize >= size) {
    return;
  }
  const total = size * size;
  _scratchSize = size;
  _scratchHDistSq = new Int32Array(total);
  _scratchBinaryMask = new Uint8Array(total);
  _scratchSmoothRows = new Uint16Array(total);
  _scratchEdtCov = new Float32Array(total);
}

export interface CoastalSdfWasmBridge {
  readonly wasmReady?: boolean;
  computeEdt2dSdf(
    coverage: Float32Array,
    width: number,
    height: number,
    radiusTexels: number,
  ): Uint8Array | null;
}

function smoothCoastalTransitionBand(
  mask: Uint8Array,
  size: number,
  rowStart: number,
  rowEnd: number,
  colStart: number,
  colEnd: number,
): void {
  const r = COASTAL_SDF_SMOOTHING_RADIUS_TEXELS;
  const last = size - 1;
  const y0 = Math.max(0, rowStart - r);
  const y1 = Math.min(last, rowEnd + r);
  const x0 = Math.max(0, colStart - r);
  const x1 = Math.min(last, colEnd + r);
  const hy0 = Math.max(0, y0 - r);
  const hy1 = Math.min(last, y1 + r);
  const rows = _scratchSmoothRows;
  for (let y = hy0; y <= hy1; y++) {
    const rowOff = y * size;
    for (let x = x0; x <= x1; x++) {
      const xm2 = x - 2 < 0 ? 0 : x - 2;
      const xm1 = x - 1 < 0 ? 0 : x - 1;
      const xp1 = x + 1 > last ? last : x + 1;
      const xp2 = x + 2 > last ? last : x + 2;
      rows[rowOff + x] =
        mask[rowOff + xm2] +
        4 * mask[rowOff + xm1] +
        6 * mask[rowOff + x] +
        4 * mask[rowOff + xp1] +
        mask[rowOff + xp2];
    }
  }
  for (let y = y0; y <= y1; y++) {
    const ym2 = (y - 2 < hy0 ? hy0 : y - 2) * size;
    const ym1 = (y - 1 < hy0 ? hy0 : y - 1) * size;
    const yc = y * size;
    const yp1 = (y + 1 > hy1 ? hy1 : y + 1) * size;
    const yp2 = (y + 2 > hy1 ? hy1 : y + 2) * size;
    for (let x = x0; x <= x1; x++) {
      const value = mask[yc + x];
      if (value === 0 || value === 255) {
        continue;
      }
      const sum =
        rows[ym2 + x] +
        4 * rows[ym1 + x] +
        6 * rows[yc + x] +
        4 * rows[yp1 + x] +
        rows[yp2 + x];
      const smoothed = Math.round(sum / 256);
      mask[yc + x] = smoothed < 1 ? 1 : smoothed > 254 ? 254 : smoothed;
    }
  }
}

function ensureSdfLut(sdfRadiusTexels: number, maxDSqInt: number): void {
  if (_lastLutRadius === sdfRadiusTexels) {
    return;
  }
  _lastLutRadius = sdfRadiusTexels;
  const invDoubleRadius = 0.5 / sdfRadiusTexels;
  const limit = Math.min(SDF_LUT_CAPACITY - 1, maxDSqInt);
  for (let dSq = 0; dSq <= limit; dSq++) {
    const dist = Math.sqrt(dSq) - 0.5;
    _lutWater[dSq] = Math.max(
      1,
      Math.min(254, Math.round((0.5 + dist * invDoubleRadius) * 255)),
    );
    _lutLand[dSq] = Math.max(
      1,
      Math.min(254, Math.round((0.5 - dist * invDoubleRadius) * 255)),
    );
  }
}

/**
 * Converts a binary or partially-classified coastal water mask in-place into a
 * band-limited Signed Distance Field (SDF) centered at 0.5 (128).
 */
export function applyCoastalSignedDistanceField(
  mask: Uint8Array,
  size: number,
  sdfRadiusTexels: number = DEFAULT_COASTAL_SDF_RADIUS_TEXELS,
  wasmBridge?: CoastalSdfWasmBridge,
): Uint8Array {
  const total = size * size;
  if (mask.length !== total || size <= 1 || sdfRadiusTexels <= 0) {
    return mask;
  }

  let hasWater = false;
  let hasLand = false;
  for (let i = 0; i < total; i++) {
    if (mask[i] >= 128) {
      hasWater = true;
    } else {
      hasLand = true;
    }
    if (hasWater && hasLand) {
      break;
    }
  }
  if (!hasWater || !hasLand) {
    return mask;
  }

  ensureSdfScratch(size);
  if (
    wasmBridge?.wasmReady &&
    size >= 64 &&
    Number.isInteger(sdfRadiusTexels) &&
    sdfRadiusTexels <= 16
  ) {
    const cov = _scratchEdtCov;
    for (let i = 0; i < total; i++) {
      cov[i] = mask[i] >= 128 ? 1.0 : 0.0;
    }
    const wasmSdf = wasmBridge.computeEdt2dSdf(
      cov,
      size,
      size,
      sdfRadiusTexels,
    );
    if (wasmSdf && wasmSdf.length === total) {
      mask.set(wasmSdf);
      smoothCoastalTransitionBand(mask, size, 0, size - 1, 0, size - 1);
      return mask;
    }
  }

  const hDistSq = _scratchHDistSq;
  const binMask = _scratchBinaryMask;
  for (let i = 0; i < total; i++) {
    binMask[i] = mask[i] >= 128 ? 1 : 0;
  }

  const maxRawDist = sdfRadiusTexels + 0.5;
  const maxRawDistSq = maxRawDist * maxRawDist;
  const maxR = Math.ceil(maxRawDist);
  const maxDSqInt = Math.ceil(maxRawDistSq);
  ensureSdfLut(sdfRadiusTexels, maxDSqInt);

  let minActiveRow = size;
  let maxActiveRow = -1;
  let minActiveCol = size;
  let maxActiveCol = -1;

  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    const first = binMask[rowOff];
    let mixed = false;
    for (let x = 1; x < size; x++) {
      if (binMask[rowOff + x] !== first) {
        mixed = true;
        break;
      }
    }
    if (!mixed) {
      hDistSq.fill(SDF_INT_INF, rowOff, rowOff + size);
      if (y > 0 && binMask[rowOff] !== binMask[rowOff - size]) {
        if (y - 1 < minActiveRow) {
          minActiveRow = y - 1;
        }
        if (y > maxActiveRow) {
          maxActiveRow = y;
        }
        minActiveCol = 0;
        maxActiveCol = size - 1;
      }
      continue;
    }

    if (y < minActiveRow) {
      minActiveRow = y;
    }
    if (y > maxActiveRow) {
      maxActiveRow = y;
    }
    if (y > 0) {
      if (binMask[rowOff] !== binMask[rowOff - size]) {
        minActiveCol = 0;
      }
      if (binMask[rowOff + size - 1] !== binMask[rowOff - 1]) {
        maxActiveCol = size - 1;
      }
    }

    let dToLand = first === 0 ? 0 : SDF_INT_INF;
    let dToWater = first === 1 ? 0 : SDF_INT_INF;
    hDistSq[rowOff] = SDF_INT_INF;
    let prev = first;
    for (let x = 1; x < size; x++) {
      const cur = binMask[rowOff + x];
      if (cur !== prev) {
        if (x - 1 < minActiveCol) {
          minActiveCol = x - 1;
        }
        if (x > maxActiveCol) {
          maxActiveCol = x;
        }
        prev = cur;
      }
      if (cur === 1) {
        dToWater = 0;
        dToLand++;
        hDistSq[rowOff + x] = dToLand <= maxR ? dToLand * dToLand : SDF_INT_INF;
      } else {
        dToLand = 0;
        dToWater++;
        hDistSq[rowOff + x] =
          dToWater <= maxR ? dToWater * dToWater : SDF_INT_INF;
      }
    }

    dToLand = binMask[rowOff + size - 1] === 0 ? 0 : SDF_INT_INF;
    dToWater = binMask[rowOff + size - 1] === 1 ? 0 : SDF_INT_INF;
    for (let x = size - 2; x >= 0; x--) {
      const idx = rowOff + x;
      if (binMask[idx] === 1) {
        dToWater = 0;
        dToLand++;
        if (dToLand <= maxR) {
          const sq = dToLand * dToLand;
          if (sq < hDistSq[idx]) {
            hDistSq[idx] = sq;
          }
        }
      } else {
        dToLand = 0;
        dToWater++;
        if (dToWater <= maxR) {
          const sq = dToWater * dToWater;
          if (sq < hDistSq[idx]) {
            hDistSq[idx] = sq;
          }
        }
      }
    }
  }

  const yStart = Math.max(0, minActiveRow - maxR);
  const yEnd = Math.min(size - 1, maxActiveRow + maxR);
  const xStart = Math.max(0, minActiveCol - maxR);
  const xEnd = Math.min(size - 1, maxActiveCol + maxR);

  for (let y = 0; y < yStart; y++) {
    const rowOff = y * size;
    mask.fill(binMask[rowOff] === 1 ? 255 : 0, rowOff, rowOff + size);
  }

  for (let y = yStart; y <= yEnd; y++) {
    const rowOff = y * size;
    const dyMin = Math.max(0, y - maxR);
    const dyMax = Math.min(size - 1, y + maxR);
    if (xStart > 0) {
      mask.fill(binMask[rowOff] === 1 ? 255 : 0, rowOff, rowOff + xStart);
    }
    for (let x = xStart; x <= xEnd; x++) {
      const idx = rowOff + x;
      const isWater = binMask[idx];
      let best = hDistSq[idx];
      for (let ny = dyMin; ny <= dyMax; ny++) {
        if (ny === y) {
          continue;
        }
        const dy = ny - y;
        const dy2 = dy * dy;
        if (dy2 >= best) {
          continue;
        }
        const nIdx = ny * size + x;
        if (binMask[nIdx] !== isWater) {
          best = dy2;
        } else {
          const cand = dy2 + hDistSq[nIdx];
          if (cand < best) {
            best = cand;
          }
        }
      }
      if (best >= maxRawDistSq) {
        mask[idx] = isWater === 1 ? 255 : 0;
      } else {
        mask[idx] = isWater === 1 ? _lutWater[best] : _lutLand[best];
      }
    }
    if (xEnd < size - 1) {
      mask.fill(
        binMask[rowOff + size - 1] === 1 ? 255 : 0,
        rowOff + xEnd + 1,
        rowOff + size,
      );
    }
  }

  for (let y = yEnd + 1; y < size; y++) {
    const rowOff = y * size;
    mask.fill(binMask[rowOff] === 1 ? 255 : 0, rowOff, rowOff + size);
  }

  smoothCoastalTransitionBand(mask, size, yStart, yEnd, xStart, xEnd);
  return mask;
}

/**
 * Diagnostic: current side length of the SDF scratch buffers. Zero until the
 * first coastal distance field is built.
 *
 * @internal
 */
export function getCoastalSdfScratchSize(): number {
  return _scratchSize;
}

function edt1DParabolaLowerEnvelope(
  f: Float64Array,
  n: number,
  out: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k] && k > 0) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) {
      k++;
    }
    const dx = q - v[k];
    out[q] = dx * dx + f[v[k]];
  }
}

/**
 * Exact O(width * height) Felzenszwalb-Huttenlocher 2D Euclidean Distance
 * Transform (EDT) returning distance in texels from every water texel (>= 128)
 * to the nearest land texel (< 128). Returns `0` on land texels and large
 * finite distances when the entire grid is open water.
 */
export function computeCoastalEuclideanDistanceTransform(
  binaryWaterMask: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  const total = width * height;
  const distOut = new Float32Array(total);
  if (width <= 0 || height <= 0 || binaryWaterMask.length !== total) {
    return distOut;
  }

  const INF = 1.0e12;
  const grid = new Float64Array(total);
  let anyLand = false;
  for (let i = 0; i < total; i++) {
    if (binaryWaterMask[i] < 128) {
      grid[i] = 0.0;
      anyLand = true;
    } else {
      grid[i] = INF;
    }
  }
  if (!anyLand) {
    distOut.fill(Math.hypot(width, height));
    return distOut;
  }

  const maxDim = Math.max(width, height);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  // Horizontal pass across each row
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      f[x] = grid[rowOff + x];
    }
    edt1DParabolaLowerEnvelope(f, width, d, v, z);
    for (let x = 0; x < width; x++) {
      grid[rowOff + x] = d[x];
    }
  }

  // Vertical pass across each column
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      f[y] = grid[y * width + x];
    }
    edt1DParabolaLowerEnvelope(f, height, d, v, z);
    for (let y = 0; y < height; y++) {
      distOut[y * width + x] = Math.sqrt(Math.max(0.0, d[y]));
    }
  }

  return distOut;
}

/**
 * Computes directional headland shelter / open-fetch exposure in `[0, 1]` over
 * a coastal water mask given wind propagation direction `(windDirEast, windDirNorth)`.
 *
 * Values near `0` represent calm harbors/bays sheltered in the lee of a headland;
 * values near `1` represent exposed windward open sea with uninterrupted fetch.
 */
export function computeDirectionalHeadlandShelter(
  binaryWaterMask: Uint8Array,
  width: number,
  height: number,
  windDirEast: number,
  windDirNorth: number,
  maxFetchTexels: number = Math.max(8, Math.min(width, height) * 0.5),
): Float32Array {
  const total = width * height;
  const out = new Float32Array(total);
  if (width <= 0 || height <= 0 || binaryWaterMask.length !== total) {
    return out;
  }

  const edtDist = computeCoastalEuclideanDistanceTransform(
    binaryWaterMask,
    width,
    height,
  );
  const wLen = Math.hypot(windDirEast, windDirNorth);
  // Upwind march direction (toward where wind is coming FROM; raster y increases south)
  const stepX = wLen > 1.0e-5 ? -windDirEast / wLen : -1.0;
  const stepY = wLen > 1.0e-5 ? windDirNorth / wLen : 0.0;
  const fetchLimit = Math.max(2, maxFetchTexels);
  const isoRadius = Math.max(2.0, fetchLimit * 0.35);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (binaryWaterMask[idx] < 128) {
        out[idx] = 0.0;
        continue;
      }
      // Ray-march upwind until land or fetchLimit
      let clearDist = 0.0;
      let cx = x + 0.5;
      let cy = y + 0.5;
      const steps = Math.ceil(fetchLimit);
      for (let s = 1; s <= steps; s++) {
        cx += stepX;
        cy += stepY;
        const ix = Math.floor(cx);
        const iy = Math.floor(cy);
        if (ix < 0 || ix >= width || iy < 0 || iy >= height) {
          clearDist += fetchLimit - (s - 1);
          break;
        }
        if (binaryWaterMask[iy * width + ix] < 128) {
          break;
        }
        clearDist += 1.0;
      }
      const fetchExposure = Math.min(1.0, clearDist / fetchLimit);
      const isoExposure = Math.min(1.0, edtDist[idx] / isoRadius);
      // Leeward bays close behind land keep strong shelter; open ocean approaches 1.0
      out[idx] = Math.max(
        0.04,
        Math.min(1.0, 0.72 * fetchExposure + 0.28 * isoExposure),
      );
    }
  }
  return out;
}

/** Bilinear lookup helper for a normalized shelter/exposure field in UV [0, 1]. */
export function sampleCoastalShelterAtUv(
  shelterField: Float32Array,
  width: number,
  height: number,
  u: number,
  v: number,
): number {
  if (width <= 0 || height <= 0 || shelterField.length !== width * height) {
    return 1.0;
  }
  const fx = Math.max(0, Math.min(width - 1, u * (width - 1)));
  const fy = Math.max(0, Math.min(height - 1, v * (height - 1)));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const s00 = shelterField[y0 * width + x0];
  const s10 = shelterField[y0 * width + x1];
  const s01 = shelterField[y1 * width + x0];
  const s11 = shelterField[y1 * width + x1];
  const sx0 = s00 + (s10 - s00) * tx;
  const sx1 = s01 + (s11 - s01) * tx;
  return sx0 + (sx1 - sx0) * ty;
}

/**
 * Evaluates cached directional headland shelter for a water classification provider.
 * @param {object} provider - Classification provider exposing `_ready`, `_shelterScalarCache`, and `generateWaterMask`.
 * @param {number} longitudeRad - Target longitude in radians.
 * @param {number} latitudeRad - Target latitude in radians.
 * @param {number} windDirEast - Eastward wind unit component.
 * @param {number} windDirNorth - Northward wind unit component.
 * @param {number} [spanRad=0.015] - Angular neighborhood span in radians.
 * @returns {number} Normalized shelter factor in [0, 1].
 */
export function evaluateProviderHeadlandShelter(
  ready: boolean,
  provider: {
    _shelterScalarCache?: Map<string, number>;
    generateWaterMask: (
      rect: { west: number; south: number; east: number; north: number },
      size?: number,
    ) => Uint8Array | undefined;
  },
  longitudeRad: number,
  latitudeRad: number,
  windDirEast: number,
  windDirNorth: number,
  spanRad: number = 0.015,
): number {
  if (!ready) {
    return 1.0;
  }
  const qLon = Math.round(longitudeRad * 200);
  const qLat = Math.round(latitudeRad * 200);
  const qWx = Math.round(windDirEast * 20);
  const qWy = Math.round(windDirNorth * 20);
  const sKey = `shelter:${qLon}:${qLat}:${qWx}:${qWy}`;
  const cached = provider._shelterScalarCache;
  const hit = cached?.get(sKey);
  if (hit !== undefined) {
    return hit;
  }
  const halfSpan = Math.max(0.002, spanRad * 0.5);
  const mask = provider.generateWaterMask(
    {
      west: longitudeRad - halfSpan,
      south: Math.max(-Math.PI * 0.499, latitudeRad - halfSpan),
      east: longitudeRad + halfSpan,
      north: Math.min(Math.PI * 0.499, latitudeRad + halfSpan),
    },
    32,
  );
  let factor = 1.0;
  if (mask && mask.length === 1) {
    factor = mask[0] >= 128 ? 1.0 : 0.04;
  } else if (mask && mask.length === 32 * 32) {
    const sh = computeDirectionalHeadlandShelter(
      mask,
      32,
      32,
      windDirEast,
      windDirNorth,
      16,
    );
    factor = sampleCoastalShelterAtUv(sh, 32, 32, 0.5, 0.5);
  }
  const map = cached ?? (provider._shelterScalarCache = new Map());
  if (map.size > 256) {
    map.clear();
  }
  map.set(sKey, factor);
  return factor;
}

export default Object.freeze({
  COASTAL_SDF_SMOOTHING_RADIUS_TEXELS,
  coastalSdfPadTexels,
  applyCoastalSignedDistanceField,
  getCoastalSdfScratchSize,
  computeCoastalEuclideanDistanceTransform,
  computeDirectionalHeadlandShelter,
  sampleCoastalShelterAtUv,
  evaluateProviderHeadlandShelter,
});
