const SDF_INT_INF = 10000;
export const DEFAULT_COASTAL_SDF_RADIUS_TEXELS = 6.0;
const SDF_LUT_CAPACITY = 1024;

/**
 * Radius, in texels, of the separable binomial smoothing (weights 1 4 6 4 1)
 * applied to the transition band of every coastal and lake distance field
 * (water round 5, FND-1). The distance field is built from texel-centre
 * classification, so its 0.5 isoline follows the raster's staircase; at the
 * Great Lakes camera a 128-texel tile spans about three screen pixels per
 * texel, and that staircase drew a serrated shore on both renderers. The
 * smoothing rounds the steps off. A symmetric kernel leaves a straight shore
 * where it is (the field is linear across it), and only texels already inside
 * the band change, so land and open water beyond the radius stay exactly 0 and
 * 255.
 */
export const COASTAL_SDF_SMOOTHING_RADIUS_TEXELS = 2;

/**
 * Texels a tile mask is padded by on every side before its distance field is
 * built: the field's radius, one texel, and the smoothing radius, so the
 * border texels of two neighbouring tiles see the same neighbourhood and no
 * seam shows. Masks under 32 texels get no field and no padding.
 *
 * @param sdfRadiusTexels The distance field's radius.
 * @param size The tile mask's side length.
 * @returns The padding, in texels.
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

function ensureSdfScratch(size: number): void {
  if (_scratchSize >= size) {
    return;
  }
  const total = size * size;
  _scratchSize = size;
  _scratchHDistSq = new Int32Array(total);
  _scratchBinaryMask = new Uint8Array(total);
  _scratchSmoothRows = new Uint16Array(total);
}

/**
 * Smooths the transition band of a distance field in place with the
 * separable binomial kernel 1 4 6 4 1 (sum 16 per axis), over the rows and
 * columns that hold the band plus the kernel radius. Only texels whose value
 * is strictly between 0 and 255 are rewritten, and they stay in [1, 254], so
 * the exact land and water interiors, and the band's own extent, are kept.
 * The horizontal pass is read from the unmodified field, so the result does
 * not depend on the scan order.
 */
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
 * Interior land beyond `sdfRadiusTexels` remains exact 0, open water beyond
 * `sdfRadiusTexels` remains exact 255, and coastal transition texels encode
 * continuous signed distance in [1..254], smoothed across
 * {@link COASTAL_SDF_SMOOTHING_RADIUS_TEXELS} so the shore does not follow the
 * raster's staircase.
 */
export function applyCoastalSignedDistanceField(
  mask: Uint8Array,
  size: number,
  sdfRadiusTexels: number = DEFAULT_COASTAL_SDF_RADIUS_TEXELS,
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
    const fillVal = binMask[rowOff] === 1 ? 255 : 0;
    mask.fill(fillVal, rowOff, rowOff + size);
  }

  for (let y = yStart; y <= yEnd; y++) {
    const rowOff = y * size;
    const dyMin = Math.max(0, y - maxR);
    const dyMax = Math.min(size - 1, y + maxR);
    if (xStart > 0) {
      const leftVal = binMask[rowOff] === 1 ? 255 : 0;
      mask.fill(leftVal, rowOff, rowOff + xStart);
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
      const rightVal = binMask[rowOff + size - 1] === 1 ? 255 : 0;
      mask.fill(rightVal, rowOff + xEnd + 1, rowOff + size);
    }
  }

  for (let y = yEnd + 1; y < size; y++) {
    const rowOff = y * size;
    const fillVal = binMask[rowOff] === 1 ? 255 : 0;
    mask.fill(fillVal, rowOff, rowOff + size);
  }

  smoothCoastalTransitionBand(mask, size, yStart, yEnd, xStart, xEnd);

  return mask;
}

/**
 * Diagnostic: current side length of the SDF scratch buffers. Zero until the
 * first coastal distance field is built (nothing is allocated at import).
 *
 * @internal
 */
export function getCoastalSdfScratchSize(): number {
  return _scratchSize;
}

export default Object.freeze({
  COASTAL_SDF_SMOOTHING_RADIUS_TEXELS,
  coastalSdfPadTexels,
  applyCoastalSignedDistanceField,
  getCoastalSdfScratchSize,
});
