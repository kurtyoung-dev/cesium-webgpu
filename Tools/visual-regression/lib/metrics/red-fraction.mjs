/**
 * @purpose Counts red-dominant pixels in a frame region, the readout for the force-red globe fragment debug mode.
 * @status ACTIVE
 * @module Tools/visual-regression/lib/metrics/red-fraction
 *
 * What the metric tells: how many pixels of a region are red-dominant, where they sit (bounding box) and on how many
 * distinct rows. In the force-red mode every globe fragment that survives the ocean lid discard is painted pure red,
 * so a red pixel is evidence of a globe fragment that was not discarded (possibly tinted by the ocean drawn over it).
 *
 * What it cannot tell: whether a red pixel belongs to a tile skirt or to the surface itself, and it cannot see a
 * discarded fragment. `RED_DOMINANT_DEFAULTS` is a pre-registered constant, not a fit to any capture.
 *
 * Images are `{width, height, data}` with RGBA bytes. A region is `{x0, y0, x1, y1}`, half-open and clamped to the
 * image; `null` means the whole frame. Results are `{measured: true, ...}` or `{measured: false, reason}`.
 */

/** Pre-registered thresholds for a red-dominant pixel (0-255 bytes). */
export const RED_DOMINANT_DEFAULTS = Object.freeze({ minRed: 96, margin: 48 });

/**
 * Tells whether a pixel is red-dominant.
 * @param {number} r Red byte.
 * @param {number} g Green byte.
 * @param {number} b Blue byte.
 * @param {{minRed?: number, margin?: number}} [thresholds] Thresholds; defaults to RED_DOMINANT_DEFAULTS.
 * @returns {boolean} True when r >= minRed and r exceeds both g and b by at least margin.
 */
export function isRedDominant(r, g, b, thresholds = RED_DOMINANT_DEFAULTS) {
  const { minRed, margin } = resolveThresholds(thresholds);
  return r >= minRed && r - g >= margin && r - b >= margin;
}

/**
 * Counts the red-dominant pixels of an image region.
 * @param {{width: number, height: number, data: Uint8Array|Uint8ClampedArray|number[]}} image RGBA image.
 * @param {{region?: {x0: number, y0: number, x1: number, y1: number}|null, minRed?: number, margin?: number}} [options]
 * @returns {object} `{measured: true, redPx, totalPx, fraction, bbox, region, rowsWithRed}` or
 *   `{measured: false, reason}`.
 */
export function redFraction(image, options = {}) {
  assertImageObject(image);
  if (options === null || typeof options !== "object") {
    throw new TypeError("redFraction options must be an object");
  }
  const { region = null, minRed, margin } = options;
  const { minRed: minR, margin: marg } = resolveThresholds({
    minRed: minRed === undefined ? RED_DOMINANT_DEFAULTS.minRed : minRed,
    margin: margin === undefined ? RED_DOMINANT_DEFAULTS.margin : margin,
  });

  const { width, height, data } = image;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !data ||
    typeof data.length !== "number" ||
    data.length < width * height * 4
  ) {
    return { measured: false, reason: "the image has no pixel data" };
  }

  const clamped = clampRegion(region, width, height);
  if (clamped === null) {
    return { measured: false, reason: "the region is not a valid rectangle" };
  }
  if (clamped.x0 >= clamped.x1 || clamped.y0 >= clamped.y1) {
    const belowFrame = clamped.y0 >= height && clamped.x0 < clamped.x1;
    return {
      measured: false,
      reason: belowFrame
        ? "the core boundary is below the frame"
        : "the region is empty",
    };
  }

  let redPx = 0;
  let rowsWithRed = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  for (let y = clamped.y0; y < clamped.y1; y++) {
    let rowHasRed = false;
    let i = (y * width + clamped.x0) * 4;
    for (let x = clamped.x0; x < clamped.x1; x++, i += 4) {
      const r = data[i];
      if (r >= minR && r - data[i + 1] >= marg && r - data[i + 2] >= marg) {
        redPx++;
        rowHasRed = true;
        if (x < minX) {
          minX = x;
        }
        if (x > maxX) {
          maxX = x;
        }
        if (y < minY) {
          minY = y;
        }
        maxY = y;
      }
    }
    if (rowHasRed) {
      rowsWithRed++;
    }
  }

  const totalPx = (clamped.x1 - clamped.x0) * (clamped.y1 - clamped.y0);
  return {
    measured: true,
    redPx,
    totalPx,
    fraction: redPx / totalPx,
    bbox:
      redPx === 0 ? null : { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 },
    region: clamped,
    rowsWithRed,
  };
}

/**
 * The region strictly below a frame row, full width.
 * @param {{width: number, height: number}} image Image (only width and height are read).
 * @param {number} row Row of the boundary; below 0 (or non-finite below) selects the whole frame.
 * @returns {{x0: number, y0: number, x1: number, y1: number}} Region from row + 1 to the bottom; empty when row is
 *   at or below the last row.
 */
export function regionBelowRow(image, row) {
  assertImageObject(image);
  const { width, height } = image;
  if (typeof row !== "number" || Number.isNaN(row)) {
    throw new TypeError("regionBelowRow row must be a number");
  }
  const y0 = row < 0 ? 0 : Math.min(height, Math.floor(row) + 1);
  return { x0: 0, y0, x1: width, y1: height };
}

/**
 * Folds a redFraction result into a verdict.
 * @param {string} id Verdict id.
 * @param {object} result A redFraction result.
 * @param {{maxFraction?: number}} [options] Largest red fraction that still passes; 0 by default.
 * @returns {{id: string, pass: boolean, notRun: boolean, redPx?: number, fraction?: number, maxFraction: number,
 *   reason?: string}}
 */
export function redFractionVerdict(id, result, { maxFraction = 0 } = {}) {
  if (!Number.isFinite(maxFraction)) {
    throw new TypeError("maxFraction must be a finite number");
  }
  if (!result || result.measured !== true) {
    return {
      id,
      pass: false,
      notRun: true,
      maxFraction,
      reason: (result && result.reason) || "red fraction was not measured",
    };
  }
  const pass = result.fraction <= maxFraction;
  const verdict = {
    id,
    pass,
    notRun: false,
    redPx: result.redPx,
    fraction: result.fraction,
    maxFraction,
  };
  if (!pass) {
    verdict.reason = `${result.redPx} red-dominant pixels (fraction ${result.fraction}) exceed the allowed fraction ${maxFraction}`;
  }
  return verdict;
}

function assertImageObject(image) {
  if (image === null || typeof image !== "object") {
    throw new TypeError("image must be an object");
  }
}

function resolveThresholds(thresholds) {
  if (thresholds === null || typeof thresholds !== "object") {
    throw new TypeError("thresholds must be an object");
  }
  const minRed =
    thresholds.minRed === undefined
      ? RED_DOMINANT_DEFAULTS.minRed
      : thresholds.minRed;
  const margin =
    thresholds.margin === undefined
      ? RED_DOMINANT_DEFAULTS.margin
      : thresholds.margin;
  if (!Number.isFinite(minRed) || !Number.isFinite(margin)) {
    throw new TypeError("minRed and margin must be finite numbers");
  }
  return { minRed, margin };
}

function clampRegion(region, width, height) {
  if (region === null || region === undefined) {
    return { x0: 0, y0: 0, x1: width, y1: height };
  }
  if (typeof region !== "object") {
    return null;
  }
  const { x0, y0, x1, y1 } = region;
  if (
    ![x0, y0, x1, y1].every((v) => typeof v === "number" && !Number.isNaN(v))
  ) {
    return null;
  }
  const clamp = (v, max) => Math.min(max, Math.max(0, Math.floor(v)));
  return {
    x0: clamp(x0, width),
    y0: clamp(y0, height),
    x1: clamp(x1, width),
    y1: clamp(y1, height),
  };
}
