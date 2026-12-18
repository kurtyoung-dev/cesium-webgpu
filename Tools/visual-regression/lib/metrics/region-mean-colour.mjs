/**
 * The mean colour of a region of a frame: the region given as a pixel mask or
 * as a rectangle, a square dilation of a mask, and the bright part of a region
 * by luma in a reference frame.
 * @purpose Pure RGBA region pieces the colour metrics share: boxMask (a half-open rectangle `{x0, y0, x1, y1}`, the Roi shape of lib/metrics/rgb-sum.mjs, as a row-major mask), regionMask (a region given as a mask or a rectangle, as a mask of 0 and 1), regionMeanColour (the mean R, G and B of a frame over a region and the region's pixel count, `{count, r, g, b}`, the means null on an empty region), dilateMask (a square dilation of a mask by a whole number of pixels) and brightSubset (the region's pixels whose Rec. 601 luma in a reference frame is at or above a quantile of the region's lumas).
 * @status ACTIVE
 *
 * THE REGION. A mask is any array-like of `width * height` entries, row-major,
 * a pixel counted where its entry is truthy; a rectangle is half-open integer
 * bounds inside the frame, `x0 <= x < x1` and `y0 <= y < y1`.
 *
 * THE MEANS. Each channel's 8-bit values are summed over the region and the
 * sum divided by the pixel count; alpha is not read.
 *
 * @module Tools/visual-regression/lib/metrics/region-mean-colour
 */

import { rec601Luma } from "./luma-difference.mjs";

const requireFrame = (frame, caller) => {
  if (
    !frame ||
    !Number.isInteger(frame.width) ||
    !Number.isInteger(frame.height) ||
    !frame.data ||
    frame.data.length !== frame.width * frame.height * 4
  ) {
    throw new TypeError(`${caller}: a decoded RGBA frame is required`);
  }
};

const isRoi = (region) =>
  region !== null &&
  typeof region === "object" &&
  !(typeof region.length === "number") &&
  ["x0", "y0", "x1", "y1"].every((key) => key in region);

/**
 * PURE. A half-open rectangle as a row-major mask of `width * height`.
 *
 * @param {number} width
 * @param {number} height
 * @param {{x0: number, y0: number, x1: number, y1: number}} roi
 * @returns {Uint8Array}
 */
export function boxMask(width, height, roi) {
  const ok =
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    Number.isInteger(roi?.x0) &&
    Number.isInteger(roi?.y0) &&
    Number.isInteger(roi?.x1) &&
    Number.isInteger(roi?.y1) &&
    roi.x0 >= 0 &&
    roi.y0 >= 0 &&
    roi.x1 <= width &&
    roi.y1 <= height &&
    roi.x0 < roi.x1 &&
    roi.y0 < roi.y1;
  if (!ok) {
    throw new RangeError(
      `boxMask: roi ${JSON.stringify(roi)} is not a non-empty integer box inside ${width}x${height}`,
    );
  }
  const mask = new Uint8Array(width * height);
  for (let y = roi.y0; y < roi.y1; y += 1) {
    mask.fill(1, y * width + roi.x0, y * width + roi.x1);
  }
  return mask;
}

/**
 * PURE. A region of `frame` as a row-major mask of 0 and 1: a mask of
 * `width * height` entries as given, or a rectangle through {@link boxMask}.
 *
 * @param {{width: number, height: number}} frame
 * @param {ArrayLike<number>|{x0: number, y0: number, x1: number, y1: number}} region
 * @returns {Uint8Array}
 */
export function regionMask(frame, region) {
  if (isRoi(region)) {
    return boxMask(frame.width, frame.height, region);
  }
  const size = frame.width * frame.height;
  if (!region || region.length !== size) {
    throw new TypeError(
      `regionMask: a mask of ${frame.width}x${frame.height} entries or a {x0, y0, x1, y1} rectangle is required`,
    );
  }
  const mask = new Uint8Array(size);
  for (let p = 0; p < size; p += 1) {
    mask[p] = region[p] ? 1 : 0;
  }
  return mask;
}

/**
 * PURE. The mean R, G and B of `frame` over `region` and the region's pixel
 * count; the means are null when the region holds no pixel.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} frame
 * @param {ArrayLike<number>|{x0: number, y0: number, x1: number, y1: number}} region
 * @returns {{count: number, r: number|null, g: number|null, b: number|null}}
 */
export function regionMeanColour(frame, region) {
  requireFrame(frame, "regionMeanColour");
  const mask = regionMask(frame, region);
  const d = frame.data;
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let p = 0; p < mask.length; p += 1) {
    if (mask[p]) {
      r += d[4 * p];
      g += d[4 * p + 1];
      b += d[4 * p + 2];
      count += 1;
    }
  }
  if (count === 0) {
    return { count, r: null, g: null, b: null };
  }
  return { count, r: r / count, g: g / count, b: b / count };
}

/**
 * PURE. A square dilation of a row-major mask by `radius` pixels.
 *
 * @param {ArrayLike<number>} mask
 * @param {number} width
 * @param {number} height
 * @param {number} radius A whole number >= 0.
 * @returns {Uint8Array}
 */
export function dilateMask(mask, width, height, radius) {
  if (!Number.isInteger(radius) || radius < 0) {
    throw new TypeError("dilateMask: radius must be a whole number >= 0");
  }
  const rows = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask[y * width + x]) {
        continue;
      }
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      for (let xx = x0; xx <= x1; xx += 1) {
        rows[y * width + xx] = 1;
      }
    }
  }
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!rows[y * width + x]) {
        continue;
      }
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(height - 1, y + radius);
      for (let yy = y0; yy <= y1; yy += 1) {
        out[yy * width + x] = 1;
      }
    }
  }
  return out;
}

/**
 * PURE. The region's pixels whose Rec. 601 luma in `reference` is at or above
 * the `quantile` of the region's lumas (0 keeps every pixel).
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} reference
 * @param {ArrayLike<number>|{x0: number, y0: number, x1: number, y1: number}} region
 * @param {{quantile: number}} options
 * @returns {{mask: Uint8Array, count: number, lumaFloor: number|null}}
 */
export function brightSubset(reference, region, { quantile }) {
  requireFrame(reference, "brightSubset");
  if (!(Number.isFinite(quantile) && quantile >= 0 && quantile < 1)) {
    throw new TypeError("brightSubset: quantile must be in [0, 1)");
  }
  const mask = regionMask(reference, region);
  const d = reference.data;
  const lumas = [];
  for (let p = 0; p < mask.length; p += 1) {
    if (mask[p]) {
      lumas.push(rec601Luma(d[4 * p], d[4 * p + 1], d[4 * p + 2]));
    }
  }
  const out = new Uint8Array(mask.length);
  if (lumas.length === 0) {
    return { mask: out, count: 0, lumaFloor: null };
  }
  const sorted = [...lumas].sort((a, b) => a - b);
  const lumaFloor = sorted[Math.floor(quantile * (sorted.length - 1))];
  let count = 0;
  for (let p = 0; p < mask.length; p += 1) {
    if (
      mask[p] &&
      rec601Luma(d[4 * p], d[4 * p + 1], d[4 * p + 2]) >= lumaFloor
    ) {
      out[p] = 1;
      count += 1;
    }
  }
  return { mask: out, count, lumaFloor };
}

export default {
  boxMask,
  regionMask,
  regionMeanColour,
  dilateMask,
  brightSubset,
};
