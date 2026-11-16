/**
 * Masks over a frame and the globe-hidden frame of the same pose: the
 * overlay's line pixels (thin differences; a wide patch is not a line), a
 * frame with masked pixels taken from another, and the mean difference
 * outside a mask.
 * @purpose Pure image helpers for the frame-sequence proof kind (lib/landing-water-proof-sequence.mjs): `lineMaskOf(image, iso, tolerance, patchRadius)` gives the pixels that differ from the globe-hidden frame by more than the tolerance and lie in no (2r+1)-pixel square of differing pixels (the morphological opening), with their count, share, bounding box and the patch pixels left out; `withMaskFrom(image, other, mask)` copies a frame with the masked pixels from another; `meanDeltaOutside(a, b, mask)` is the mean per-pixel maximum channel difference over the pixels a mask leaves out; `blendOf(image, a, b)` is the blend of two frames nearest to a third (one weight, least squares), the reference of a column page's window frame. A wide patch (the D2 pattern's two tones) is never a line pixel, so it stays in the ocean's comparison and the pattern's census.
 * @status ACTIVE
 *
 * @module Tools/visual-regression/lib/water-frame-masks
 */

/** The half-width of the box a wide patch fills: thinner differences are line pixels. */
export const LINE_PATCH_RADIUS = 2;

/**
 * PURE. The overlay's line pixels: the pixels of a frame that differ from the
 * globe-hidden frame by more than `tolerance` in a channel and are not part of
 * a wide patch (a patch is what a (2r+1)-pixel square of differing pixels
 * covers: the morphological opening of the differing pixels). A line up to 2r
 * pixels wide is a line; a patch (the D2 pattern's two tones) stays in the
 * comparison. The mask, its count, its share, its bounding box and the patch
 * pixels left out of it.
 *
 * @param {object} image
 * @param {object} iso
 * @param {number} tolerance
 * @param {number} [patchRadius]
 * @returns {{mask: Uint8Array, count: number, fraction: number,
 *   bbox: {x0: number, y0: number, x1: number, y1: number}|null,
 *   patchPx: number}|null} null when the frames differ in size.
 */
export function lineMaskOf(
  image,
  iso,
  tolerance,
  patchRadius = LINE_PATCH_RADIUS,
) {
  if (image.width !== iso.width || image.height !== iso.height) {
    return null;
  }
  const { width, height } = image;
  const a = image.data;
  const b = iso.data;
  const differs = new Uint8Array(width * height);
  for (let p = 0; p < width * height; p++) {
    const i = p * 4;
    const delta = Math.max(
      Math.abs(a[i] - b[i]),
      Math.abs(a[i + 1] - b[i + 1]),
      Math.abs(a[i + 2] - b[i + 2]),
    );
    differs[p] = delta > tolerance ? 1 : 0;
  }
  const r = patchRadius;
  const side = 2 * r + 1;
  // The centres whose whole box differs, then every pixel such a box covers.
  const centres = boxSums(differs, width, height, r);
  const full = new Uint8Array(width * height);
  for (let y = r; y < height - r; y++) {
    for (let x = r; x < width - r; x++) {
      const p = y * width + x;
      full[p] = centres[p] === side * side ? 1 : 0;
    }
  }
  const covered = boxSums(full, width, height, r);
  const mask = new Uint8Array(width * height);
  let count = 0;
  let patchPx = 0;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (differs[p] !== 1) {
        continue;
      }
      if (covered[p] > 0) {
        patchPx++;
        continue;
      }
      mask[p] = 1;
      count++;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
    }
  }
  return {
    mask,
    count,
    fraction: count / (width * height),
    bbox: count > 0 ? { x0, y0, x1, y1 } : null,
    patchPx,
  };
}

/** The sum of a 0/1 grid over each pixel's (2r+1)^2 box, clamped to the grid. */
function boxSums(grid, width, height, r) {
  const sat = new Uint32Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += grid[y * width + x];
      sat[(y + 1) * (width + 1) + x + 1] = sat[y * (width + 1) + x + 1] + row;
    }
  }
  const out = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    const ya = Math.max(0, y - r);
    const yb = Math.min(height, y + r + 1);
    for (let x = 0; x < width; x++) {
      const xa = Math.max(0, x - r);
      const xb = Math.min(width, x + r + 1);
      out[y * width + x] =
        sat[yb * (width + 1) + xb] -
        sat[ya * (width + 1) + xb] -
        sat[yb * (width + 1) + xa] +
        sat[ya * (width + 1) + xa];
    }
  }
  return out;
}

/** PURE. A copy of a frame with the masked pixels taken from another frame of the same size. */
export function withMaskFrom(image, other, mask) {
  const data = new Uint8Array(image.data);
  for (let p = 0; p < mask.length; p++) {
    if (mask[p] === 1) {
      const i = p * 4;
      data[i] = other.data[i];
      data[i + 1] = other.data[i + 1];
      data[i + 2] = other.data[i + 2];
      data[i + 3] = other.data[i + 3];
    }
  }
  return { width: image.width, height: image.height, data };
}

/**
 * PURE. The mean of the per-pixel maximum channel difference of two frames
 * over the pixels a mask leaves out (the ocean between the overlay's lines);
 * the whole frame without a mask.
 *
 * @returns {number|null} null when the frames differ in size or no pixel is left.
 */
export function meanDeltaOutside(a, b, mask = null) {
  if (a.width !== b.width || a.height !== b.height) {
    return null;
  }
  let sum = 0;
  let n = 0;
  const pixels = a.width * a.height;
  for (let p = 0; p < pixels; p++) {
    if (mask !== null && mask[p] === 1) {
      continue;
    }
    const i = p * 4;
    sum += Math.max(
      Math.abs(a.data[i] - b.data[i]),
      Math.abs(a.data[i + 1] - b.data[i + 1]),
      Math.abs(a.data[i + 2] - b.data[i + 2]),
    );
    n++;
  }
  return n === 0 ? null : sum / n;
}

/**
 * PURE. The blend of two frames nearest to a third in least squares over the
 * RGB channels, one weight for the whole frame clamped to [0, 1]: what a
 * cross-fade between the two looks would show at that frame.
 *
 * @param {object} image The frame.
 * @param {object} a The first look (weight `alpha`).
 * @param {object} b The second look (weight `1 - alpha`).
 * @returns {{alpha: number, image: object}|null} null when the sizes differ.
 */
export function blendOf(image, a, b) {
  if (
    image.width !== a.width ||
    image.height !== a.height ||
    a.width !== b.width ||
    a.height !== b.height
  ) {
    return null;
  }
  let num = 0;
  let den = 0;
  const pixels = a.width * a.height;
  for (let p = 0; p < pixels; p++) {
    for (let c = 0; c < 3; c++) {
      const i = p * 4 + c;
      const d = a.data[i] - b.data[i];
      num += (image.data[i] - b.data[i]) * d;
      den += d * d;
    }
  }
  const alpha = den === 0 ? 1 : Math.min(1, Math.max(0, num / den));
  const data = new Uint8ClampedArray(pixels * 4);
  for (let p = 0; p < pixels; p++) {
    const i = p * 4;
    for (let c = 0; c < 3; c++) {
      data[i + c] = alpha * a.data[i + c] + (1 - alpha) * b.data[i + c];
    }
    data[i + 3] = 255;
  }
  return { alpha, image: { width: a.width, height: a.height, data } };
}
