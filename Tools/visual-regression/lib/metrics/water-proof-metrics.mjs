/**
 * @purpose Pure image and record metrics that prove the water repairs from captured frames: ROI luma stability, the lamp's own contribution under a pan (lamp-on page minus lamp-off page, with its lamp-drawn and steady-floor controls), changed-pixel count between two frames, frustum row-band means, rebase phase jump, depth-test altitude agreement, significant-wave-height ratio and the blue-minus-green line census.
 * @status ACTIVE
 * @module water-proof-metrics
 *
 * What each metric can and cannot tell:
 * - `roiLumaStability`: the spread of one region's mean Rec. 709 luma across
 *   frames that should be identical in that region (a frozen clock, a camera
 *   panning a few metres). It tells whether the region flickers; it cannot say
 *   why, and a region that is uniformly dark or saturated is stable trivially.
 * - `roiLumaDifferenceStability`: the spread of a lamp's own contribution (the
 *   region's mean luma on a lamp-on page minus the lamp-off page's, at the same
 *   poses and wave epoch) across a pan. It tells whether the lamp's light
 *   follows the camera; it measures nothing where the lamp is not drawn, and
 *   nothing where the floor under it moves (it can only be judged on a floor
 *   of steady albedo; a floor of uniform albedo is not built), and it cannot
 *   tell a lamp from the floor's own change under the lamp.
 * - `changedPixels`: how many pixels of a region differ between two frames by
 *   more than a tolerance. It tells whether two frames agree to that
 *   tolerance; it cannot say which one is right or why they differ.
 * - `frustumBandMeans`: the mean luma of the row bands a plane's crossings of
 *   the camera frustum splits cut the frame into. It places the bands; it
 *   judges nothing and cannot say what fills a band.
 * - `jumpRatio`: the per-metre mean absolute luma change across the rebase pair
 *   relative to the median of the other pairs. It tells whether the rebase step
 *   stands out from ordinary camera motion; it says nothing when the other
 *   pairs show no change at all (a frozen frame), and reports unmeasured then.
 * - `altitudeAgreement`: the mean over a region of the per-pixel maximum channel
 *   difference between two renderings of the same view. It tells whether two
 *   depth-test modes agree; it cannot tell which one is right.
 * - `hsRatio`: compares the significant wave height (`hs.combined`) of two
 *   wave-field readback records with an expected value. It tells whether the
 *   spectra differ and the realised height is in band; it says nothing about
 *   the spatial shape of the field.
 * - `lineCensus`: counts pixels whose (b - g) exceeds the local box mean of
 *   (b - g) by a threshold, so thin bluer lines register while white glints
 *   (every channel high, b - g small) do not. It counts lines; it does not
 *   say whether they are tile-skirt edges, and a wide blue area has no local
 *   contrast and is not counted. With `minComponentPx` above 1 only line
 *   pixels in an 8-connected group of at least that many pixels count, so
 *   isolated noise pixels drop out; a faint lattice whose connected pieces are
 *   no larger than the sea's own wave edges is dropped with them (see
 *   `LINE_CENSUS_CALIBRATION`).
 *
 * Every band, range and ratio limit is a pre-registered constant the caller
 * passes in; this module holds no default band. The only defaults are the
 * `lineCensus` radius (2), threshold (6) and `minComponentPx` (1, every line
 * pixel counts).
 *
 * Images are `{width, height, data}` with RGBA bytes. A region is
 * `{x0, y0, x1, y1}`, half-open, clamped to the image; `null` is the whole
 * frame. Every function returns `{measured: true, ...}` or `{measured: false,
 * reason}` for data problems and throws a TypeError only for caller type errors.
 *
 * Engine fields read: none (pure functions over images and over the `hs`
 * field of a wave-field readback record, `lib/ocean-displacement-readback.mjs`).
 * Nothing here depends on the engine's rounds: a pixel metric measures the
 * frame it is given, and the engine as it is in this tree is the water batch
 * of the lane's base (the globe water and the opt-in FFT ocean).
 *
 * THE LINE CENSUS IS RECORDED, NOT JUDGED. `lineCensus` returns counts, a
 * bounding box and a component summary, and no pass or fail: no band, no
 * threshold and no verdict key exist for it in this module, and the landing
 * verdict folder carries its reading as `judged: false`. The only frames it
 * was ever calibrated on are the archived round-1 captures
 * (`LINE_CENSUS_CALIBRATION`), taken before the water engine's later rounds;
 * no frame of the repaired tree has been measured, so `chosen` is null and a
 * PASS or FAIL on a plain frame's census needs a threshold calibrated on a
 * frame of the repaired tree first. A count on a repaired-tree frame is a
 * reading to record next to the cell, never a verdict.
 *
 * NO DIRECTION. `jumpRatio` takes a scalar `offsetMeters` per frame and
 * `roiLumaStability` a set of frames; neither projects onto an east or a
 * north. Which east a camera walk moved along (the rig origin's true east,
 * which is the FFT patch frame's to second order; the patch frame itself turns
 * from true east by the meridian convergence at each carried rebase) is the
 * camera-steps piece's to say (`lib/camera-steps.mjs`), and no verdict here
 * passes or fails on that turn.
 */

import { luminance } from "./luminance.mjs";

/**
 * @param {string} reason
 * @returns {{measured: false, reason: string}}
 */
function unmeasured(reason) {
  return { measured: false, reason };
}

/**
 * @param {unknown} value
 * @param {string} name
 */
function requireFiniteNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
}

/**
 * @param {unknown} image
 * @param {string} name
 */
function requireImage(image, name) {
  if (
    image === null ||
    typeof image !== "object" ||
    !Number.isInteger(image.width) ||
    !Number.isInteger(image.height) ||
    image.width < 0 ||
    image.height < 0 ||
    !image.data ||
    typeof image.data.length !== "number"
  ) {
    throw new TypeError(`${name} must be {width, height, data}`);
  }
  if (image.data.length < image.width * image.height * 4) {
    throw new TypeError(`${name}.data is shorter than width * height * 4`);
  }
}

/**
 * @param {unknown} list
 * @param {string} name
 */
function requireArray(list, name) {
  if (!Array.isArray(list)) {
    throw new TypeError(`${name} must be an array`);
  }
}

/**
 * Clamp a half-open region to the image.
 *
 * @param {{width: number, height: number}} image
 * @param {{x0: number, y0: number, x1: number, y1: number}|null|undefined} region
 * @returns {{x0: number, y0: number, x1: number, y1: number}}
 */
function clampRegion(image, region) {
  if (region === null || region === undefined) {
    return { x0: 0, y0: 0, x1: image.width, y1: image.height };
  }
  for (const key of ["x0", "y0", "x1", "y1"]) {
    requireFiniteNumber(region[key], `region.${key}`);
  }
  const clamp = (v, hi) => Math.min(hi, Math.max(0, v));
  return {
    x0: clamp(Math.floor(region.x0), image.width),
    y0: clamp(Math.floor(region.y0), image.height),
    x1: clamp(Math.ceil(region.x1), image.width),
    y1: clamp(Math.ceil(region.y1), image.height),
  };
}

/**
 * @param {{x0: number, y0: number, x1: number, y1: number}} r
 * @returns {boolean}
 */
function isEmpty(r) {
  return r.x1 <= r.x0 || r.y1 <= r.y0;
}

/**
 * Mean Rec. 709 luma over a region.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 * @param {{x0: number, y0: number, x1: number, y1: number}|null} [roi]
 * @returns {{measured: true, mean: number, pixels: number, roi: object}|{measured: false, reason: string}}
 */
export function roiMeanLuma(image, roi = null) {
  requireImage(image, "image");
  const r = clampRegion(image, roi);
  if (isEmpty(r)) {
    return unmeasured("the region is empty after clamping to the image");
  }
  const { data, width } = image;
  let sum = 0;
  for (let y = r.y0; y < r.y1; y++) {
    let i = (y * width + r.x0) * 4;
    for (let x = r.x0; x < r.x1; x++, i += 4) {
      sum += luminance(data[i], data[i + 1], data[i + 2]);
    }
  }
  const pixels = (r.x1 - r.x0) * (r.y1 - r.y0);
  const mean = sum / pixels;
  if (!Number.isFinite(mean)) {
    return unmeasured("the mean luma is not finite");
  }
  return { measured: true, mean, pixels, roi: r };
}

/**
 * Spread of one region's mean luma across frames.
 *
 * @param {Array<{width: number, height: number, data: ArrayLike<number>}>} images
 * @param {{roi?: object|null, maxRange: number}} options
 * @returns {object}
 */
export function roiLumaStability(images, { roi = null, maxRange } = {}) {
  requireArray(images, "images");
  requireFiniteNumber(maxRange, "maxRange");
  if (images.length < 2) {
    return unmeasured("at least two frames are needed");
  }
  for (const image of images) {
    requireImage(image, "images[]");
  }
  const first = images[0];
  for (const image of images) {
    if (image.width !== first.width || image.height !== first.height) {
      return unmeasured("the frames differ in size");
    }
  }
  const means = [];
  for (const image of images) {
    const result = roiMeanLuma(image, roi);
    if (!result.measured) {
      return unmeasured(result.reason);
    }
    means.push(result.mean);
  }
  const range = Math.max(...means) - Math.min(...means);
  let maxStep = 0;
  for (let i = 1; i < means.length; i++) {
    maxStep = Math.max(maxStep, Math.abs(means[i] - means[i - 1]));
  }
  if (!Number.isFinite(range) || !Number.isFinite(maxStep)) {
    return unmeasured("the range is not finite");
  }
  return {
    measured: true,
    means,
    range,
    maxStep,
    maxRange,
    pass: range <= maxRange,
  };
}

/**
 * Spread of a lamp's own contribution to one region across a pan: per step,
 * the region's mean luma on the lamp-on page minus the same region on the
 * lamp-off page, both pages at the same pose and wave epoch. Whatever the
 * scene does under the pan (a world-locked seabed moving through the region)
 * is on both pages and cancels; a lamp whose light follows the camera
 * position does not.
 *
 * Two controls come before the range is judged, and each leaves the
 * contributions, both pages' means and both ranges in the result so the caller
 * can record them as readings:
 * - the lamp must be drawn: when the mean contribution is below
 *   `minContribution` nothing is measured (a lamp that is absent is stable
 *   trivially); `gate` is `"lamp-not-drawn"`;
 * - the floor under the lamp must hold still: when `maxFloorRange` is given
 *   and the lamp-off page's own region mean ranges more than it under the
 *   pan, the contribution carries the floor's albedo (the lamp lights a
 *   different patch of floor at each pose), so no range of it is judged;
 *   `gate` is `"floor-moves"`. A caller that gives no `maxFloorRange` runs no
 *   such control.
 *
 * @param {Array<{width: number, height: number, data: ArrayLike<number>}>} onImages
 * @param {Array<{width: number, height: number, data: ArrayLike<number>}>} offImages
 * @param {{roi?: object|null, maxRange: number, minContribution: number, maxFloorRange?: number|null}} options
 * @returns {object}
 */
export function roiLumaDifferenceStability(
  onImages,
  offImages,
  { roi = null, maxRange, minContribution, maxFloorRange = null } = {},
) {
  requireArray(onImages, "onImages");
  requireArray(offImages, "offImages");
  requireFiniteNumber(maxRange, "maxRange");
  requireFiniteNumber(minContribution, "minContribution");
  if (maxFloorRange !== null) {
    requireFiniteNumber(maxFloorRange, "maxFloorRange");
  }
  if (onImages.length !== offImages.length) {
    return unmeasured("the two pages took different numbers of steps");
  }
  const on = roiLumaStability(onImages, { roi, maxRange });
  if (!on.measured) {
    return unmeasured(`the lamp-on page: ${on.reason}`);
  }
  const off = roiLumaStability(offImages, { roi, maxRange });
  if (!off.measured) {
    return unmeasured(`the lamp-off page: ${off.reason}`);
  }
  const contributions = on.means.map((mean, i) => mean - off.means[i]);
  const meanContribution =
    contributions.reduce((sum, c) => sum + c, 0) / contributions.length;
  const range = Math.max(...contributions) - Math.min(...contributions);
  const readings = {
    contributions,
    meanContribution,
    range,
    onMeans: on.means,
    offMeans: off.means,
    onRange: on.range,
    offRange: off.range,
    maxRange,
    minContribution,
    maxFloorRange,
  };
  if (!(Math.abs(meanContribution) >= minContribution)) {
    return {
      ...unmeasured(
        `the lamp adds ${meanContribution} to the region's mean luma (at least ${minContribution} is needed): the lamp is not drawn in the region`,
      ),
      gate: "lamp-not-drawn",
      ...readings,
    };
  }
  if (maxFloorRange !== null && !(off.range <= maxFloorRange)) {
    return {
      ...unmeasured(
        `the floor under the lamp moves under the pan: the lamp-off page's region mean ranges ${off.range} (at most ${maxFloorRange} is allowed), so the lamp's contribution carries the floor's albedo`,
      ),
      gate: "floor-moves",
      ...readings,
    };
  }
  const steady = range <= maxRange;
  return { measured: true, ...readings, pass: steady };
}

/**
 * Count the pixels of a region that differ between two frames by more than a
 * tolerance in any channel (maximum of the red, green and blue absolute
 * differences; alpha is not read). With a tolerance of 2 and a count of 0 the
 * frames agree within 2 levels on every pixel of the region.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} a
 * @param {{width: number, height: number, data: ArrayLike<number>}} b
 * @param {{region?: object|null, tolerance: number}} options
 * @returns {{measured: true, changedPx: number, totalPx: number, fraction: number, maxDelta: number, tolerance: number, region: object}|{measured: false, reason: string}}
 */
export function changedPixels(a, b, { region = null, tolerance } = {}) {
  requireImage(a, "a");
  requireImage(b, "b");
  requireFiniteNumber(tolerance, "tolerance");
  if (a.width !== b.width || a.height !== b.height) {
    return unmeasured("the frames differ in size");
  }
  const r = clampRegion(a, region);
  if (isEmpty(r)) {
    return unmeasured("the region is empty after clamping to the image");
  }
  const pa = a.data;
  const pb = b.data;
  let changedPx = 0;
  let maxDelta = 0;
  for (let y = r.y0; y < r.y1; y++) {
    let i = (y * a.width + r.x0) * 4;
    for (let x = r.x0; x < r.x1; x++, i += 4) {
      const delta = Math.max(
        Math.abs(pa[i] - pb[i]),
        Math.abs(pa[i + 1] - pb[i + 1]),
        Math.abs(pa[i + 2] - pb[i + 2]),
      );
      if (delta > tolerance) {
        changedPx += 1;
      }
      if (delta > maxDelta) {
        maxDelta = delta;
      }
    }
  }
  const totalPx = (r.x1 - r.x0) * (r.y1 - r.y0);
  return {
    measured: true,
    changedPx,
    totalPx,
    fraction: changedPx / totalPx,
    maxDelta,
    tolerance,
    region: r,
  };
}

/**
 * The mean luma of the frame's row bands, one band per camera frustum, from
 * where a horizontal plane crosses each frustum split on screen. A crossing is
 * `{split, firstRowNearer}`: the first screen row, counted from the top, whose
 * ray meets the plane nearer than `split`; every row below it is nearer than
 * the split. Taken in order of ascending split, the first band is the rows
 * below the first crossing (the nearest frustum), each next band the rows
 * between a crossing and the one before it, and the last band the rows above
 * the last crossing (the farthest frustum the plane reaches). Reading stops at
 * the first crossing the plane never reaches (`firstRowNearer` null): no row
 * lies beyond it. Empty bands (two splits crossed at one row) are left out.
 * This measures where the frame's bands are; it judges nothing, and a band's
 * mean says nothing about which surface fills it.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 * @param {Array<{split: number, firstRowNearer: number|null}>} crossings
 * @returns {{measured: true, bands: Array<{index: number, y0: number, y1: number, nearerThan: number|null, meanLuma: number}>}|{measured: false, reason: string}}
 */
export function frustumBandMeans(image, crossings) {
  requireImage(image, "image");
  requireArray(crossings, "crossings");
  const ordered = [];
  for (const crossing of crossings) {
    if (
      crossing === null ||
      typeof crossing !== "object" ||
      typeof crossing.split !== "number" ||
      !Number.isFinite(crossing.split)
    ) {
      return unmeasured("a crossing carries no finite split");
    }
    ordered.push(crossing);
  }
  ordered.sort((p, q) => p.split - q.split);
  const rows = [];
  for (const crossing of ordered) {
    const row = crossing.firstRowNearer;
    if (row === null || row === undefined) {
      break;
    }
    if (!Number.isInteger(row) || row < 0 || row > image.height) {
      return unmeasured(
        `the crossing of split ${crossing.split} is at row ${String(row)}, outside the frame (0 to ${image.height})`,
      );
    }
    if (rows.length > 0 && row > rows[rows.length - 1].row) {
      return unmeasured(
        `the crossings are not ordered: split ${crossing.split} is crossed at row ${row}, below the nearer split's row ${rows[rows.length - 1].row}`,
      );
    }
    rows.push({ split: crossing.split, row });
  }
  const bounds = [];
  let below = image.height;
  rows.forEach((entry, index) => {
    bounds.push({ y0: entry.row, y1: below, nearerThan: entry.split, index });
    below = entry.row;
  });
  // The rows above the last crossing: nearer than the first split the plane
  // never reaches, or beyond every split when it reaches them all.
  bounds.push({
    y0: 0,
    y1: below,
    nearerThan: ordered[rows.length]?.split ?? null,
    index: rows.length,
  });
  const bands = [];
  for (const bound of bounds) {
    if (bound.y1 <= bound.y0) {
      continue;
    }
    const mean = roiMeanLuma(image, {
      x0: 0,
      y0: bound.y0,
      x1: image.width,
      y1: bound.y1,
    });
    if (!mean.measured) {
      return unmeasured(mean.reason);
    }
    bands.push({
      index: bound.index,
      y0: bound.y0,
      y1: bound.y1,
      nearerThan: bound.nearerThan,
      meanLuma: mean.mean,
    });
  }
  return { measured: true, bands };
}

/**
 * Per-metre luma change across the rebase pair relative to the other pairs.
 *
 * @param {Array<{offsetMeters: number, image: object}>} steps
 * @param {{roi?: object|null, rebaseStepIndex: number, maxRatio: number}} options
 *   `rebaseStepIndex` is the index in `steps` of the frame that ends the rebase pair.
 * @returns {object}
 */
export function jumpRatio(
  steps,
  { roi = null, rebaseStepIndex, maxRatio } = {},
) {
  requireArray(steps, "steps");
  requireFiniteNumber(maxRatio, "maxRatio");
  requireFiniteNumber(rebaseStepIndex, "rebaseStepIndex");
  if (!Number.isInteger(rebaseStepIndex)) {
    throw new TypeError("rebaseStepIndex must be an integer");
  }
  if (steps.length < 3) {
    return unmeasured("at least three steps are needed");
  }
  if (rebaseStepIndex < 1 || rebaseStepIndex >= steps.length) {
    return unmeasured("rebaseStepIndex is outside the steps");
  }
  for (const step of steps) {
    if (step === null || typeof step !== "object") {
      throw new TypeError("steps[] must be {offsetMeters, image}");
    }
    requireFiniteNumber(step.offsetMeters, "steps[].offsetMeters");
    requireImage(step.image, "steps[].image");
  }
  const first = steps[0].image;
  for (const step of steps) {
    if (
      step.image.width !== first.width ||
      step.image.height !== first.height
    ) {
      return unmeasured("the frames differ in size");
    }
  }
  const r = clampRegion(first, roi);
  if (isEmpty(r)) {
    return unmeasured("the region is empty after clamping to the image");
  }
  const pixels = (r.x1 - r.x0) * (r.y1 - r.y0);
  const perMetre = [];
  for (let s = 1; s < steps.length; s++) {
    const a = steps[s - 1].image.data;
    const b = steps[s].image.data;
    const metres = Math.abs(steps[s].offsetMeters - steps[s - 1].offsetMeters);
    if (metres === 0) {
      return unmeasured(`steps ${s - 1} and ${s} have the same offset`);
    }
    let sum = 0;
    for (let y = r.y0; y < r.y1; y++) {
      let i = (y * first.width + r.x0) * 4;
      for (let x = r.x0; x < r.x1; x++, i += 4) {
        sum += Math.abs(
          luminance(b[i], b[i + 1], b[i + 2]) -
            luminance(a[i], a[i + 1], a[i + 2]),
        );
      }
    }
    perMetre.push(sum / pixels / metres);
  }
  const rebasePair = rebaseStepIndex - 1;
  const others = perMetre.filter((_, i) => i !== rebasePair);
  const sorted = [...others].sort((p, q) => p - q);
  const mid = sorted.length >> 1;
  const median =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  if (!Number.isFinite(median)) {
    return unmeasured("the median of the other pairs is not finite");
  }
  if (median === 0) {
    return unmeasured("the median of the other pairs is zero (a frozen frame)");
  }
  const ratio = perMetre[rebasePair] / median;
  if (!Number.isFinite(ratio)) {
    return unmeasured("the ratio is not finite");
  }
  return {
    measured: true,
    perMetre,
    rebasePair,
    rebasePerMetre: perMetre[rebasePair],
    medianOthers: median,
    ratio,
    maxRatio,
    pass: ratio <= maxRatio,
  };
}

/**
 * Agreement of two renderings of the same view at each altitude.
 *
 * @param {Array<{altitudeMeters: number, defaultImage: object, depthTestImage: object}>} pairs
 * @param {{roi?: object|null, maxMeanAbsDelta: number}} options
 * @returns {object}
 */
export function altitudeAgreement(pairs, { roi = null, maxMeanAbsDelta } = {}) {
  requireArray(pairs, "pairs");
  requireFiniteNumber(maxMeanAbsDelta, "maxMeanAbsDelta");
  if (pairs.length < 1) {
    return unmeasured("at least one altitude pair is needed");
  }
  const rows = [];
  for (const pair of pairs) {
    if (pair === null || typeof pair !== "object") {
      throw new TypeError("pairs[] must be an object");
    }
    requireImage(pair.defaultImage, "pairs[].defaultImage");
    requireImage(pair.depthTestImage, "pairs[].depthTestImage");
    const a = pair.defaultImage;
    const b = pair.depthTestImage;
    if (a.width !== b.width || a.height !== b.height) {
      return unmeasured(
        `the images at altitude ${pair.altitudeMeters} differ in size`,
      );
    }
    const r = clampRegion(a, roi);
    if (isEmpty(r)) {
      return unmeasured("the region is empty after clamping to the image");
    }
    let sum = 0;
    for (let y = r.y0; y < r.y1; y++) {
      let i = (y * a.width + r.x0) * 4;
      for (let x = r.x0; x < r.x1; x++, i += 4) {
        sum += Math.max(
          Math.abs(a.data[i] - b.data[i]),
          Math.abs(a.data[i + 1] - b.data[i + 1]),
          Math.abs(a.data[i + 2] - b.data[i + 2]),
        );
      }
    }
    const meanAbsDelta = sum / ((r.x1 - r.x0) * (r.y1 - r.y0));
    if (!Number.isFinite(meanAbsDelta)) {
      return unmeasured("a mean delta is not finite");
    }
    rows.push({
      altitudeMeters: pair.altitudeMeters,
      ...(pair.label === undefined ? {} : { label: pair.label }),
      meanAbsDelta,
      agree: meanAbsDelta <= maxMeanAbsDelta,
    });
  }
  const agree = rows.every((row) => row.agree);
  return { measured: true, rows, maxMeanAbsDelta, agree, pass: agree };
}

/**
 * Significant wave height of two spectrum models against an expected value.
 *
 * @param {{jonswap: object, phillips: object}} records wave-field readback records
 * @param {{expectedHsM: number, band: [number, number], minRelDifference: number}} options
 * @returns {object}
 */
export function hsRatio(
  { jonswap, phillips } = {},
  { expectedHsM, band, minRelDifference } = {},
) {
  requireFiniteNumber(expectedHsM, "expectedHsM");
  requireFiniteNumber(minRelDifference, "minRelDifference");
  if (!Array.isArray(band) || band.length !== 2) {
    throw new TypeError("band must be [lo, hi]");
  }
  requireFiniteNumber(band[0], "band[0]");
  requireFiniteNumber(band[1], "band[1]");
  const read = (record, name) => {
    if (record === null || typeof record !== "object") {
      return { reason: `${name} record is missing` };
    }
    if (record.available !== true) {
      return {
        reason: `${name} record is not available${
          record.reason ? `: ${record.reason}` : ""
        }`,
      };
    }
    const hs = record.hs?.combined;
    if (typeof hs !== "number" || !Number.isFinite(hs)) {
      return { reason: `${name} record carries no finite hs.combined` };
    }
    return { hs };
  };
  const j = read(jonswap, "jonswap");
  if (j.reason) return unmeasured(j.reason);
  const p = read(phillips, "phillips");
  if (p.reason) return unmeasured(p.reason);
  if (expectedHsM === 0) {
    return unmeasured("expectedHsM is zero");
  }
  const peak = Math.max(j.hs, p.hs);
  if (peak === 0) {
    return unmeasured("both significant wave heights are zero");
  }
  const relDifference = Math.abs(j.hs - p.hs) / peak;
  const realisedOverExpected = j.hs / expectedHsM;
  if (
    !Number.isFinite(relDifference) ||
    !Number.isFinite(realisedOverExpected)
  ) {
    return unmeasured("a derived statistic is not finite");
  }
  const modelsDiffer = relDifference >= minRelDifference;
  const inBand =
    band[0] <= realisedOverExpected && realisedOverExpected <= band[1];
  return {
    measured: true,
    hsJonswap: j.hs,
    hsPhillips: p.hs,
    expectedHsM,
    realisedOverExpected,
    band,
    inBand,
    relDifference,
    minRelDifference,
    modelsDiffer,
    pass: inBand && modelsDiffer,
  };
}

/**
 * Count thin bluer lines by a local high-pass of (b - g).
 *
 * A pixel is a line pixel when `q - mean(q over the (2r+1)^2 box, centre
 * excluded) >= threshold`, `q = b - g`. The box is clamped to the image (only
 * in-image neighbours count); `region` restricts which pixels are tested.
 *
 * The line pixels are then grouped into 8-connected components (over the
 * region's line pixels only) and only components of at least `minComponentPx`
 * pixels are kept: a long thin connected structure survives, isolated noise
 * pixels and small blobs do not. With the default 1 every line pixel is kept.
 * `linePx`, `fraction` and `bbox` describe the kept pixels; `components.count`
 * and `components.largest` are the number and the largest size (pixels) of the
 * kept components.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 * @param {{region?: object|null, radius?: number, threshold?: number, minComponentPx?: number}} [options]
 * @returns {object}
 */
export function lineCensus(
  image,
  { region = null, radius = 2, threshold = 6, minComponentPx = 1 } = {},
) {
  requireImage(image, "image");
  requireFiniteNumber(radius, "radius");
  requireFiniteNumber(threshold, "threshold");
  requireFiniteNumber(minComponentPx, "minComponentPx");
  if (!Number.isInteger(radius) || radius < 1) {
    throw new TypeError("radius must be an integer of at least 1");
  }
  if (!Number.isInteger(minComponentPx) || minComponentPx < 1) {
    throw new TypeError("minComponentPx must be an integer of at least 1");
  }
  const { width, height, data } = image;
  const r = clampRegion(image, region);
  if (isEmpty(r)) {
    return unmeasured("the region is empty after clamping to the image");
  }
  if (width * height < 2) {
    return unmeasured("the image has no neighbours to compare against");
  }

  // Summed-area table of q = b - g, (width + 1) x (height + 1).
  const stride = width + 1;
  const sat = new Float64Array(stride * (height + 1));
  const q = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const v = data[i + 2] - data[i + 1];
      q[y * width + x] = v;
      rowSum += v;
      sat[(y + 1) * stride + (x + 1)] = sat[y * stride + (x + 1)] + rowSum;
    }
  }

  const mask = new Uint8Array(width * height);
  for (let y = r.y0; y < r.y1; y++) {
    const ya = Math.max(0, y - radius);
    const yb = Math.min(height, y + radius + 1);
    for (let x = r.x0; x < r.x1; x++) {
      const xa = Math.max(0, x - radius);
      const xb = Math.min(width, x + radius + 1);
      const count = (xb - xa) * (yb - ya) - 1;
      if (count <= 0) continue;
      const box =
        sat[yb * stride + xb] -
        sat[ya * stride + xb] -
        sat[yb * stride + xa] +
        sat[ya * stride + xa];
      const value = q[y * width + x];
      const mean = (box - value) / count;
      if (value - mean >= threshold) {
        mask[y * width + x] = 1;
      }
    }
  }

  // 8-connected components of the line pixels inside the region. Every pixel
  // is pushed on the explicit stack at most once (it is marked 2 on the push),
  // so the stack never outgrows the region and each loop is bounded by it.
  let linePx = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let componentCount = 0;
  let largest = 0;
  const stack = new Int32Array((r.x1 - r.x0) * (r.y1 - r.y0));
  for (let y = r.y0; y < r.y1; y++) {
    for (let x = r.x0; x < r.x1; x++) {
      if (mask[y * width + x] !== 1) continue;
      let top = 0;
      stack[top++] = y * width + x;
      mask[y * width + x] = 2;
      let size = 0;
      let cMinX = x;
      let cMaxX = x;
      let cMinY = y;
      let cMaxY = y;
      while (top > 0) {
        const index = stack[--top];
        const px = index % width;
        const py = (index - px) / width;
        size++;
        if (px < cMinX) cMinX = px;
        if (px > cMaxX) cMaxX = px;
        if (py < cMinY) cMinY = py;
        if (py > cMaxY) cMaxY = py;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = py + dy;
          if (ny < r.y0 || ny >= r.y1) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = px + dx;
            if (nx < r.x0 || nx >= r.x1) continue;
            if (mask[ny * width + nx] !== 1) continue;
            mask[ny * width + nx] = 2;
            stack[top++] = ny * width + nx;
          }
        }
      }
      if (size >= minComponentPx) {
        linePx += size;
        componentCount++;
        if (size > largest) largest = size;
        if (cMinX < minX) minX = cMinX;
        if (cMaxX > maxX) maxX = cMaxX;
        if (cMinY < minY) minY = cMinY;
        if (cMaxY > maxY) maxY = cMaxY;
      }
    }
  }
  const totalPx = (r.x1 - r.x0) * (r.y1 - r.y0);
  const fraction = linePx / totalPx;
  if (!Number.isFinite(fraction)) {
    return unmeasured("the fraction is not finite");
  }
  return {
    measured: true,
    linePx,
    totalPx,
    fraction,
    bbox:
      linePx > 0 ? { x0: minX, y0: minY, x1: maxX + 1, y1: maxY + 1 } : null,
    region: r,
    radius,
    threshold,
    minComponentPx,
    components: { count: componentCount, largest },
  };
}

/**
 * Measured line-census counts on the archived round-1 captures, and what they
 * say about a `minComponentPx` setting. This records a measurement; it carries
 * no pre-registered band.
 *
 * Frames (1280x720): the four round-1 TIP captures (`tip/fft/` `run0` and
 * `run1`, `stockham` and `pingpong`, in that order in every array) show a calm
 * navy sea with a bluer V-shaped lattice in rows 330-610; the BEFORE capture
 * (`before/fft/` `run0-stockham`) has large bright faceted waves and no lattice.
 * All paths are under `archiveRoot`.
 *
 * Regions: `strip` x 360-730, y 480-580 (the lattice); `whole` the full frame;
 * `above` y 0-320 (sky, the horizon band at y 116-128 and the far sea);
 * `sea` y 130-320 (the far sea only, the horizon band excluded).
 *
 * Reading: no setting was found for which the `above` rows read 0 on all four
 * TIP frames while `strip` reads at least 100. The sky (y 0-115) never counts
 * a pixel; what survives every `minComponentPx` is the horizon band, one
 * connected component of 2328-2635 pixels (largest component by threshold in
 * `horizonLargestByThreshold`), a genuine long thin line. With the horizon
 * excluded (`sea`), the far sea still holds connected components up to 245
 * (threshold 4), 133 (6) or 59 (8) pixels, larger than the lattice's own
 * largest component (248, 69, 32): at threshold 6 the smallest
 * `minComponentPx` that zeroes `sea` is 135, where `strip` reads 0; at
 * threshold 4 it is 246, where `strip` reads 248 (a margin of 3 pixels over the
 * sea's own largest component). `chosen` is therefore null.
 */
export const LINE_CENSUS_CALIBRATION = Object.freeze({
  archiveRoot:
    "F:/Dev/GH/cesium-webgpu-worker-archive/lanes-2026-11-06/b2-water-cirdan/edge/round1-identity/b2-water-identity",
  tipFrames: Object.freeze([
    "tip/fft/E-FFT-ifft-webgpu-run0-stockham.png",
    "tip/fft/E-FFT-ifft-webgpu-run0-pingpong.png",
    "tip/fft/E-FFT-ifft-webgpu-run1-stockham.png",
    "tip/fft/E-FFT-ifft-webgpu-run1-pingpong.png",
  ]),
  beforeFrame: "before/fft/E-FFT-ifft-webgpu-run0-stockham.png",
  radius: 2,
  regions: Object.freeze({
    strip: Object.freeze({ x0: 360, y0: 480, x1: 730, y1: 580 }),
    whole: null,
    above: Object.freeze({ x0: 0, y0: 0, x1: 1280, y1: 320 }),
    sea: Object.freeze({ x0: 0, y0: 130, x1: 1280, y1: 320 }),
  }),
  chosen: null,
  horizonLargestByThreshold: Object.freeze({ 4: 2635, 6: 2432, 8: 2328 }),
  seaLargestComponentByThreshold: Object.freeze({ 4: 245, 6: 133, 8: 59 }),
  stripLargestComponentByThreshold: Object.freeze({ 4: 248, 6: 69, 8: 32 }),
  smallestMinComponentPxZeroingSea: Object.freeze({
    4: Object.freeze({ minComponentPx: 246, strip: 248 }),
    6: Object.freeze({ minComponentPx: 135, strip: 0 }),
    8: Object.freeze({ minComponentPx: 60, strip: 0 }),
  }),
  beforeStripLinePx: Object.freeze({
    "6/1": 76,
    "6/16": 16,
    "6/24": 0,
    "8/1": 21,
    "8/8": 0,
  }),
  rows: Object.freeze(
    [
      {
        threshold: 4,
        minComponentPx: 1,
        strip: [1025, 1025, 1025, 1025],
        whole: [51138, 51143, 51137, 51137],
        above: [36592, 36592, 36592, 36596],
        sea: [32539, 32539, 32539, 32543],
      },
      {
        threshold: 4,
        minComponentPx: 8,
        strip: [964, 964, 964, 964],
        whole: [40412, 40401, 40428, 40411],
        above: [31816, 31813, 31836, 31816],
        sea: [27863, 27860, 27883, 27863],
      },
      {
        threshold: 4,
        minComponentPx: 16,
        strip: [902, 902, 902, 902],
        whole: [33712, 33697, 33719, 33711],
        above: [27572, 27557, 27579, 27572],
        sea: [23700, 23685, 23707, 23700],
      },
      {
        threshold: 4,
        minComponentPx: 24,
        strip: [851, 851, 851, 851],
        whole: [29405, 29337, 29407, 29410],
        above: [24264, 24195, 24265, 24269],
        sea: [20468, 20399, 20469, 20473],
      },
      {
        threshold: 4,
        minComponentPx: 32,
        strip: [792, 792, 792, 792],
        whole: [26333, 26304, 26329, 26272],
        above: [21974, 21946, 21971, 21945],
        sea: [18260, 18232, 18257, 18231],
      },
      {
        threshold: 4,
        minComponentPx: 48,
        strip: [706, 706, 706, 706],
        whole: [21029, 21078, 21036, 21038],
        above: [17639, 17688, 17646, 17648],
        sea: [13925, 13974, 13932, 13934],
      },
      {
        threshold: 4,
        minComponentPx: 64,
        strip: [706, 706, 706, 706],
        whole: [17203, 17248, 17084, 17211],
        above: [14309, 14354, 14190, 14317],
        sea: [10595, 10640, 10476, 10603],
      },
      {
        threshold: 6,
        minComponentPx: 1,
        strip: [566, 566, 566, 566],
        whole: [22302, 22299, 22303, 22296],
        above: [17469, 17464, 17467, 17461],
        sea: [14366, 14361, 14364, 14358],
      },
      {
        threshold: 6,
        minComponentPx: 8,
        strip: [429, 429, 429, 429],
        whole: [16737, 16757, 16745, 16745],
        above: [14209, 14229, 14216, 14209],
        sea: [11165, 11185, 11172, 11165],
      },
      {
        threshold: 6,
        minComponentPx: 16,
        strip: [318, 318, 318, 318],
        whole: [13100, 13137, 13130, 13086],
        above: [11197, 11234, 11226, 11183],
        sea: [8174, 8211, 8203, 8160],
      },
      {
        threshold: 6,
        minComponentPx: 24,
        strip: [282, 282, 282, 282],
        whole: [10296, 10298, 10284, 10293],
        above: [8899, 8901, 8886, 8896],
        sea: [5876, 5878, 5863, 5873],
      },
      {
        threshold: 6,
        minComponentPx: 32,
        strip: [198, 198, 198, 198],
        whole: [8779, 8776, 8767, 8776],
        above: [7572, 7569, 7559, 7569],
        sea: [4549, 4546, 4536, 4546],
      },
      {
        threshold: 6,
        minComponentPx: 48,
        strip: [118, 118, 118, 118],
        whole: [6369, 6371, 6370, 6372],
        above: [5548, 5550, 5549, 5551],
        sea: [2558, 2560, 2559, 2561],
      },
      {
        threshold: 6,
        minComponentPx: 64,
        strip: [69, 69, 69, 69],
        whole: [5304, 5304, 5304, 5305],
        above: [4701, 4701, 4701, 4702],
        sea: [1711, 1711, 1711, 1712],
      },
      {
        threshold: 8,
        minComponentPx: 1,
        strip: [204, 204, 204, 204],
        whole: [10353, 10347, 10353, 10358],
        above: [8601, 8594, 8602, 8608],
        sea: [5956, 5949, 5957, 5963],
      },
      {
        threshold: 8,
        minComponentPx: 8,
        strip: [83, 83, 83, 83],
        whole: [7622, 7637, 7636, 7639],
        above: [6810, 6816, 6820, 6832],
        sea: [4209, 4215, 4219, 4231],
      },
      {
        threshold: 8,
        minComponentPx: 16,
        strip: [50, 50, 50, 50],
        whole: [5690, 5732, 5732, 5715],
        above: [5165, 5207, 5207, 5190],
        sea: [2618, 2660, 2660, 2643],
      },
      {
        threshold: 8,
        minComponentPx: 24,
        strip: [32, 32, 32, 32],
        whole: [4418, 4403, 4401, 4376],
        above: [4105, 4090, 4088, 4063],
        sea: [1558, 1543, 1541, 1516],
      },
      {
        threshold: 8,
        minComponentPx: 32,
        strip: [32, 32, 32, 32],
        whole: [3536, 3604, 3571, 3604],
        above: [3277, 3345, 3312, 3345],
        sea: [730, 798, 765, 798],
      },
      {
        threshold: 8,
        minComponentPx: 48,
        strip: [0, 0, 0, 0],
        whole: [2882, 2883, 2883, 2883],
        above: [2771, 2772, 2772, 2772],
        sea: [224, 225, 225, 225],
      },
      {
        threshold: 8,
        minComponentPx: 64,
        strip: [0, 0, 0, 0],
        whole: [2547, 2547, 2547, 2547],
        above: [2547, 2547, 2547, 2547],
        sea: [0, 0, 0, 0],
      },
    ].map((row) => Object.freeze(row)),
  ),
});
