/**
 * The scores of a temporal anti-aliasing resolve, measured on the frames of a
 * TAA-on page against the TAA-off frames of the same poses.
 * @purpose Pure metric piece for lib/landing-taa-verdicts.mjs: the object mask of a TAA-off frame (a chroma threshold), the screen shift between two of its masks, its isolated object spans, and five scores over decoded RGBA, each blind to where an edge sits except the one that measures it: M1 net mass (the object a TAA-on bar carries beyond, or lacks against, the TAA-off bar's, px of full chroma), the displacement score (the signed sub-pixel shift of the leading and the trailing edges against the TAA-off frame), M2 frame-to-frame variance (the per-pixel standard deviation of luma over a still sequence), M3 edge spread (the 10-90 % rise of the Gaussian of the sigma each edge's sampled profile carries at its own phase), M4 sky residual (the mean absolute luma difference over pixels clear of every object); and the edge-region luma difference of two frames of one pose (`edgeDifference`), with M3 read against one TAA-off frame for many TAA-on frames (`edgeSpreadAgainst`).
 * @status ACTIVE
 *
 * THE OBJECT. The cells' rig draws its objects in pure green over a sky box of
 * neutral stars, so "object-ness" is chroma, c = G - (R + B) / 2 (8-bit units),
 * which the stars barely carry and which a blur of the stars does not add to.
 * The object mask is c > `chromaThreshold` on the TAA-off frame. A span is a
 * run of mask pixels in a row with no other object within `spanMargin + 2` px
 * (`barSpans`); each frame's span is read with its own levels (background: the
 * pixels just beyond the span's window; object: the median of its interior,
 * `levelInset` px inside both TAA-off edges), so a frame-wide gain does not
 * read as mass.
 *
 * WHY POSITION IS ITS OWN SCORE. A resolve can draw an edge a fraction of a
 * pixel away from where the TAA-off frame has it (its jitter integrated by the
 * history), and a sampled edge reads differently at each sub-pixel phase. A
 * score that compares pixels at fixed places reads that as energy or as
 * width. Here the area under a span's profile (`spanReading`) is used: for a
 * box-filtered bar it is the bar's width, and the area over a window around
 * an edge places the edge, whatever the blur and the phase.
 *
 * M1, NET MASS. M1 measures mass; the displacement score measures position.
 * Over the window [a - spanMargin, b + spanMargin) of each span, the TAA-on
 * mass minus the TAA-off mass (`growth`, px of full chroma), averaged over the
 * spans of the frame: `trail` is what the TAA-on bar carries beyond the TAA-off
 * bar (its positive part: a ghost, a smear, history left behind) and `lead`
 * what it lacks (its negative part); which side moved is the displacement
 * score's, so `trail` does not mean "behind" and `lead` does not mean "ahead".
 * A bar that only moved reads 0 and 0; a sharp 1 px trail reads 1; a ghost of
 * half chroma 2 px wide reads 1, wherever it sits inside the window. Over a
 * motion the per-frame growth swings with the bar's real width, so the means
 * of `trail` and `lead` are the two rectified halves of that swing (a +-0.25 px
 * wobble with no net reads 0.125 and 0.125): a comparison judges `growth`, the
 * net, and keeps `trail` and `lead` in the record as what they are.
 *
 * THE DISPLACEMENT SCORE. Each edge's area position over [edge - edgeWindow,
 * edge + edgeWindow), TAA-on minus TAA-off: under a motion the leading and the
 * trailing edge apart, + toward the trail (against the motion); on a still
 * frame the left and right edges, +x to the right. A ghost further than
 * `edgeWindow` px from its edge does not move it.
 *
 * M2, VARIANCE. Over a still sequence of frames: the population standard
 * deviation of each pixel's luma (Rec. 709, 8-bit units) over the frames,
 * averaged over the frame and over the edge region (pixels within
 * `edgeRegion` px, Chebyshev, of a boundary of the mask). A coherent drift of
 * the edges reads here too; the displacement score says when it is one.
 *
 * M3, EDGE SPREAD. Each edge of each span, over [edge - edgeFitWindow, edge +
 * edgeFitWindow): the differences of a box-filtered edge's samples are
 * samples of its spread function convolved with two pixel boxes, so their
 * second moment is sigma^2 + 1/6 plus the sampling's aliases at the edge's
 * sub-pixel phase, which are known for a Gaussian (`samplingAliasTerm`);
 * `edgeSigma` solves sigma from it and the score is the 10-90 % rise of that
 * Gaussian (2.5631 sigma). An ideal anti-aliased step reads 0 at any phase; a
 * Gaussian or a box blur reads its own sigma at any phase (a box of width w:
 * w / sqrt(12)). On 8-bit frames the reading moves with the phase by up to
 * 0.04 px of rise for a blur of sigma 0.6 px and 0.07 px at sigma 0.9 (the
 * profile's quantisation; the spec pins the bounds). Below a sigma of about
 * 0.3 px a blur at a half-pixel phase cannot be told from an ideal step by the
 * sampling at all, and reads less (0 for sigma 0.2 at phase 0.5): its width
 * is then read only at the other phases. A point-sampled (aliased) edge reads 0. Reported for the TAA-on and the
 * TAA-off frame over the same spans, and their difference.
 *
 * M4, SKY RESIDUAL. Over the pixels with no object pixel within `skyClearance`
 * px (Chebyshev) on the TAA-off frame: the mean and the largest absolute luma
 * difference between the TAA-on and the TAA-off frame, in 8-bit units.
 *
 * FRAMES are `{width, height, data}` with RGBA bytes in `data`
 * (lib/png-decode.mjs's `decodePng`). No function here reads a file.
 *
 * @module Tools/visual-regression/lib/metrics/taa-resolve-scores
 */

/** The settings every score uses unless the caller names others. */
export const TAA_SCORE_DEFAULTS = Object.freeze({
  chromaThreshold: 64,
  maxShift: 12,
  spanMargin: 8,
  edgeWindow: 3,
  edgeFitWindow: 4,
  levelInset: 3,
  maxSigma: 3,
  edgeRegion: 2,
  skyClearance: 4,
  minObjectLevel: 32,
});

const settingsOf = (options) => ({ ...TAA_SCORE_DEFAULTS, ...(options ?? {}) });

function assertFrame(frame, label) {
  if (
    !frame ||
    !Number.isInteger(frame.width) ||
    !Number.isInteger(frame.height) ||
    frame.width <= 0 ||
    frame.height <= 0 ||
    !frame.data ||
    frame.data.length !== frame.width * frame.height * 4
  ) {
    throw new TypeError(
      `${label} must be {width, height, data} with RGBA data`,
    );
  }
}

function assertSameSize(a, b, label) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new TypeError(
      `${label}: frames of ${a.width}x${a.height} and ${b.width}x${b.height}`,
    );
  }
}

/**
 * The chroma of every pixel, c = G - (R + B) / 2.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} frame
 * @returns {Float32Array}
 */
export function chromaOf(frame) {
  assertFrame(frame, "frame");
  const n = frame.width * frame.height;
  const out = new Float32Array(n);
  const d = frame.data;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    out[p] = d[i + 1] - (d[i] + d[i + 2]) / 2;
  }
  return out;
}

/**
 * The Rec. 709 luma of every pixel, 8-bit units.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} frame
 * @returns {Float32Array}
 */
export function lumaOf(frame) {
  assertFrame(frame, "frame");
  const n = frame.width * frame.height;
  const out = new Float32Array(n);
  const d = frame.data;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    out[p] = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  }
  return out;
}

/**
 * The object mask of a frame: chroma above the threshold.
 *
 * @param {object} frame
 * @param {{chromaThreshold?: number}} [options]
 * @returns {Uint8Array} 1 for an object pixel.
 */
export function objectMask(frame, options) {
  const { chromaThreshold } = settingsOf(options);
  const c = chromaOf(frame);
  const mask = new Uint8Array(c.length);
  for (let p = 0; p < c.length; p++) {
    mask[p] = c[p] > chromaThreshold ? 1 : 0;
  }
  return mask;
}

/**
 * The median of `values` over the pixels where `mask` is 1, or null.
 *
 * @param {Float32Array} values
 * @param {Uint8Array} mask
 * @returns {number|null}
 */
export function medianOver(values, mask) {
  const picked = [];
  for (let p = 0; p < mask.length; p++) {
    if (mask[p] === 1) {
      picked.push(values[p]);
    }
  }
  if (picked.length === 0) {
    return null;
  }
  picked.sort((a, b) => a - b);
  const mid = picked.length >> 1;
  return picked.length % 2 === 1
    ? picked[mid]
    : (picked[mid - 1] + picked[mid]) / 2;
}

/**
 * The integer horizontal shift that best maps `fromMask` onto `toMask`: the
 * dx minimising the pixels where `toMask[x]` differs from `fromMask[x - dx]`
 * over the columns both cover, ties to the smaller |dx|.
 *
 * @param {Uint8Array} fromMask
 * @param {Uint8Array} toMask
 * @param {number} width
 * @param {number} height
 * @param {{maxShift?: number}} [options]
 * @returns {{dx: number, mismatch: number}}
 */
export function horizontalShift(fromMask, toMask, width, height, options) {
  const { maxShift } = settingsOf(options);
  let best = { dx: 0, mismatch: Number.POSITIVE_INFINITY };
  for (let a = 0; a <= maxShift; a++) {
    for (const dx of a === 0 ? [0] : [-a, a]) {
      let mismatch = 0;
      const x0 = Math.max(0, dx);
      const x1 = Math.min(width, width + dx);
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          if (toMask[row + x] !== fromMask[row + x - dx]) {
            mismatch++;
          }
        }
      }
      if (mismatch < best.mismatch) {
        best = { dx, mismatch };
      }
    }
  }
  return best;
}

/**
 * The isolated object spans of every row: maximal runs of mask pixels
 * [a, b) at least `2 * levelInset + 2` px long, with no other mask pixel and
 * no frame border within `spanMargin + 2` px on either side.
 *
 * @param {Uint8Array} mask
 * @param {number} width
 * @param {number} height
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}.
 * @returns {Array<{y: number, a: number, b: number}>}
 */
export function barSpans(mask, width, height, options) {
  const { spanMargin, levelInset } = settingsOf(options);
  const clear = spanMargin + 2;
  const out = [];
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let x = 0;
    while (x < width) {
      if (mask[row + x] !== 1) {
        x++;
        continue;
      }
      const a = x;
      while (x < width && mask[row + x] === 1) {
        x++;
      }
      const b = x;
      if (b - a < 2 * levelInset + 2 || a - clear < 0 || b + clear > width) {
        continue;
      }
      let isolated = true;
      for (let k = a - clear; k < a && isolated; k++) {
        isolated = mask[row + k] !== 1;
      }
      for (let k = b; k < b + clear && isolated; k++) {
        isolated = mask[row + k] !== 1;
      }
      if (isolated) {
        out.push({ y, a, b });
      }
    }
  }
  return out;
}

/**
 * One span of one frame, normalised by its own levels (background: the mean
 * chroma of the two pixels beyond each end of the window; object: the median
 * chroma of the span's interior, `levelInset` px from both TAA-off edges): the
 * object mass over the window [a - spanMargin, b + spanMargin) and the area
 * positions of its two edges (each over [edge - edgeWindow, edge +
 * edgeWindow)). For a box-filtered bar the mass is its width and each area
 * position is its edge, whatever the blur and the sub-pixel phase; a pixel
 * that falls outside a window is not read.
 *
 * @param {Float32Array} c The frame's chroma.
 * @param {number} width
 * @param {{y: number, a: number, b: number}} span
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}.
 * @returns {{mass: number, left: number, right: number, level: number,
 *   background: number}|null}
 *   null when the span's object stands less than `minObjectLevel` above its
 *   background.
 */
export function spanReading(c, width, span, options) {
  const s = settingsOf(options);
  const row = span.y * width;
  const M = s.spanMargin;
  const E = s.edgeWindow;
  const bg =
    (c[row + span.a - M - 2] +
      c[row + span.a - M - 1] +
      c[row + span.b + M] +
      c[row + span.b + M + 1]) /
    4;
  const interior = [];
  for (let x = span.a + s.levelInset; x < span.b - s.levelInset; x++) {
    interior.push(c[row + x]);
  }
  interior.sort((p, q) => p - q);
  const mid = interior.length >> 1;
  const object =
    interior.length % 2 === 1
      ? interior[mid]
      : (interior[mid - 1] + interior[mid]) / 2;
  const level = object - bg;
  if (!(level >= s.minObjectLevel)) {
    return null;
  }
  const v = (x) => (c[row + x] - bg) / level;
  let mass = 0;
  for (let x = span.a - M; x < span.b + M; x++) {
    mass += v(x);
  }
  let left = 0;
  for (let x = span.a - E; x < span.a + E; x++) {
    left += v(x);
  }
  let right = 0;
  for (let x = span.b - E; x < span.b + E; x++) {
    right += v(x);
  }
  return {
    mass,
    left: span.a + E - left,
    right: span.b - E + right,
    level,
    background: bg,
  };
}

/**
 * The TAA-on spans read against the TAA-off spans of the same rows: the mean
 * net mass the TAA-on bar carries beyond the TAA-off bar's (`growth`, px of
 * full chroma) and the mean displacement of its left and right edges (px,
 * +x to the right).
 *
 * @param {Float32Array} cOn
 * @param {Float32Array} cOff
 * @param {number} width
 * @param {Array<{y: number, a: number, b: number}>} spans
 * @param {object} settings
 * @returns {{spans: number, growth: number, left: number, right: number}}
 */
function readSpans(cOn, cOff, width, spans, settings) {
  let n = 0;
  let growth = 0;
  let left = 0;
  let right = 0;
  for (const span of spans) {
    const on = spanReading(cOn, width, span, settings);
    const off = spanReading(cOff, width, span, settings);
    if (on === null || off === null) {
      continue;
    }
    growth += on.mass - off.mass;
    left += on.left - off.left;
    right += on.right - off.right;
    n++;
  }
  return n === 0
    ? { spans: 0, growth: 0, left: 0, right: 0 }
    : { spans: n, growth: growth / n, left: left / n, right: right / n };
}

/**
 * M1 and the displacement score on one frame of a motion: the TAA-on frame
 * against the TAA-off frame of the same pose, the motion taken from
 * `offPrevious` to `off` (or `options.dx`, when a caller measured it once for
 * several pages).
 *
 * M1 measures mass, the displacement score position: `trail` is what the
 * TAA-on bar carries beyond the TAA-off bar (a ghost, a smear, history left
 * behind) and `lead` what it lacks, both px of full chroma; which side moved is
 * the displacement score's. A bar that only moved reads 0 and 0; where
 * its edges sit is the displacement score's: `displacement.lead` and
 * `displacement.trail`, the leading and the trailing edge's signed shift, +
 * toward the trail (against the motion).
 *
 * @param {{on: object, off: object, offPrevious: object}} frames
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}, and `dx`.
 * @returns {{measured: boolean, reason?: string, spans?: number, dx?: number,
 *   growth?: number, trail?: number, lead?: number,
 *   displacement?: {lead: number, trail: number}}}
 */
export function trailingEnergy({ on, off, offPrevious }, options) {
  const settings = settingsOf(options);
  for (const [frame, label] of [
    [on, "on"],
    [off, "off"],
    [offPrevious, "offPrevious"],
  ]) {
    assertFrame(frame, label);
  }
  assertSameSize(on, off, "trailingEnergy");
  assertSameSize(off, offPrevious, "trailingEnergy");
  const { width, height } = off;
  const mask = objectMask(off, settings);
  const { dx } = Number.isInteger(settings.dx)
    ? { dx: settings.dx }
    : horizontalShift(
        objectMask(offPrevious, settings),
        mask,
        width,
        height,
        settings,
      );
  if (dx === 0) {
    return {
      measured: false,
      reason: "the objects did not move between the two TAA-off frames",
    };
  }
  const spans = barSpans(mask, width, height, settings);
  const read = readSpans(chromaOf(on), chromaOf(off), width, spans, settings);
  if (read.spans === 0) {
    return {
      measured: false,
      reason: "no isolated object span with an object level",
    };
  }
  // + toward the trail; the leading edge is on the motion's side.
  const toTrail = -Math.sign(dx);
  const leftShift = read.left * toTrail;
  const rightShift = read.right * toTrail;
  return {
    measured: true,
    spans: read.spans,
    dx,
    growth: read.growth,
    trail: Math.max(0, read.growth),
    lead: Math.max(0, -read.growth),
    displacement:
      dx < 0
        ? { lead: leftShift, trail: rightShift }
        : { lead: rightShift, trail: leftShift },
  };
}

/**
 * The displacement score on a still frame (no motion): the mean shift of the
 * left and the right edges of the TAA-on bars against the TAA-off bars, px,
 * +x to the right, and the mean net mass growth.
 *
 * @param {{on: object, off: object}} frames
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}.
 * @returns {{measured: boolean, reason?: string, spans?: number,
 *   left?: number, right?: number, growth?: number}}
 */
export function stillDisplacement({ on, off }, options) {
  const settings = settingsOf(options);
  assertFrame(on, "on");
  assertFrame(off, "off");
  assertSameSize(on, off, "stillDisplacement");
  const { width, height } = off;
  const spans = barSpans(objectMask(off, settings), width, height, settings);
  const read = readSpans(chromaOf(on), chromaOf(off), width, spans, settings);
  return read.spans === 0
    ? {
        measured: false,
        reason: "no isolated object span with an object level",
      }
    : {
        measured: true,
        spans: read.spans,
        left: read.left,
        right: read.right,
        growth: read.growth,
      };
}

/** A separable square dilation of `mask` by `radius` (Chebyshev). */
export function dilate(mask, width, height, radius) {
  const horizontal = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x] !== 1) {
        continue;
      }
      const a = Math.max(0, x - radius);
      const b = Math.min(width - 1, x + radius);
      for (let k = a; k <= b; k++) {
        horizontal[row + k] = 1;
      }
    }
  }
  const out = new Uint8Array(mask.length);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      if (horizontal[y * width + x] !== 1) {
        continue;
      }
      const a = Math.max(0, y - radius);
      const b = Math.min(height - 1, y + radius);
      for (let k = a; k <= b; k++) {
        out[k * width + x] = 1;
      }
    }
  }
  return out;
}

/** The pixels within `radius` px (Chebyshev) of a boundary of `mask`. */
export function edgeRegion(mask, width, height, radius) {
  const boundary = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const v = mask[p];
      if (
        (x + 1 < width && mask[p + 1] !== v) ||
        (y + 1 < height && mask[p + width] !== v)
      ) {
        boundary[p] = 1;
      }
    }
  }
  return dilate(boundary, width, height, radius);
}

/**
 * M2: the per-pixel standard deviation of luma over a still sequence.
 *
 * @param {object[]} frames At least two frames of one size.
 * @param {{mask?: Uint8Array, edgeRegion?: number}} [options] `mask`: the
 *   object mask whose edge region is averaged apart.
 * @returns {{frames: number, meanStd: number, edgeStd: number|null,
 *   edgePx: number, maxStd: number}}
 */
export function temporalVariance(frames, options) {
  const settings = settingsOf(options);
  if (!Array.isArray(frames) || frames.length < 2) {
    throw new TypeError("temporalVariance needs at least two frames");
  }
  frames.forEach((frame, i) => assertFrame(frame, `frames[${i}]`));
  for (const frame of frames) {
    assertSameSize(frames[0], frame, "temporalVariance");
  }
  const { width, height } = frames[0];
  const n = width * height;
  const sum = new Float64Array(n);
  const sumSq = new Float64Array(n);
  for (const frame of frames) {
    const luma = lumaOf(frame);
    for (let p = 0; p < n; p++) {
      sum[p] += luma[p];
      sumSq[p] += luma[p] * luma[p];
    }
  }
  const region =
    options?.mask === undefined
      ? null
      : edgeRegion(options.mask, width, height, settings.edgeRegion);
  let total = 0;
  let edgeTotal = 0;
  let edgePx = 0;
  let maxStd = 0;
  const k = frames.length;
  for (let p = 0; p < n; p++) {
    const mean = sum[p] / k;
    const variance = Math.max(0, sumSq[p] / k - mean * mean);
    const std = Math.sqrt(variance);
    total += std;
    if (std > maxStd) {
      maxStd = std;
    }
    if (region !== null && region[p] === 1) {
      edgeTotal += std;
      edgePx++;
    }
  }
  return {
    frames: k,
    meanStd: total / n,
    edgeStd: edgePx === 0 ? null : edgeTotal / edgePx,
    edgePx,
    maxStd,
  };
}

/** erf, Abramowitz and Stegun 7.1.26 (absolute error under 1.5e-7). */
function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
      t +
      0.254829592) *
      t *
      Math.exp(-a * a);
  return sign * y;
}

/** The integral of the standard normal CDF up to z: z Phi(z) + phi(z). */
function integratedCdf(z) {
  const cdf = 0.5 * (1 + erf(z / Math.SQRT2));
  const pdf = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
  return z * cdf + pdf;
}

/**
 * The mean over the pixel [x, x + 1) of a rising edge at `e` blurred by a
 * Gaussian of `sigma` px: what a box-filtered pixel of that edge reads. At
 * sigma 0 it is the ideal anti-aliased step: the pixel's covered fraction.
 *
 * @param {number} x
 * @param {number} e
 * @param {number} sigma
 * @returns {number}
 */
export function boxedEdge(x, e, sigma) {
  if (sigma < 1e-6) {
    return Math.min(1, Math.max(0, x + 1 - e));
  }
  return (
    sigma *
    (integratedCdf((x + 1 - e) / sigma) - integratedCdf((x - e) / sigma))
  );
}

/** The 10-90 % rise of a Gaussian edge in units of its sigma. */
export const RISE_10_90_PER_SIGMA = 2.5631;

/**
 * What box-filtered sampling adds to the variance of an edge's differences,
 * beyond sigma^2 + 1/6, for an edge blurred by a Gaussian of `sigma` px at
 * sub-pixel phase `p`: the series of the sampling's aliases,
 * p (1 - p) - 1/6 + sum over k of (1 - exp(-2 pi^2 sigma^2 k^2)) cos(2 pi k p)
 * / (pi^2 k^2). At sigma 0 it is the ideal step's p (1 - p) - 1/6; it falls
 * to 0 as the blur grows past half a pixel.
 *
 * @param {number} sigma
 * @param {number} p
 * @returns {number}
 */
export function samplingAliasTerm(sigma, p) {
  const a = 2 * Math.PI * Math.PI * sigma * sigma;
  if (!(sigma > 1e-9)) {
    return p * (1 - p) - 1 / 6;
  }
  if (a < 0.02) {
    // A light blur, where the series is slow: its Poisson sum, exact, of which
    // only the aliases nearest the phase carry weight. Each m adds twice the
    // mean excess over |m - p| of a Gaussian of `sigma`.
    let term = p * (1 - p) - 1 / 6 - sigma * sigma;
    for (let m = -2; m <= 3; m++) {
      const d = Math.abs(m - p);
      term +=
        sigma *
          Math.sqrt(2 / Math.PI) *
          Math.exp((-d * d) / (2 * sigma * sigma)) -
        d * (1 - erf(d / (sigma * Math.SQRT2)));
    }
    return term;
  }
  // The same sum written over the aliases that survive the blur, which fall
  // off as exp(-a k^2): a few terms carry it.
  let term = 0;
  for (let k = 1; k <= 400; k++) {
    const weight = Math.exp(-a * k * k);
    if (weight < 1e-12) {
      break;
    }
    term -=
      (weight * Math.cos(2 * Math.PI * k * p)) / (Math.PI * Math.PI * k * k);
  }
  return term;
}

/**
 * The blur of one rising edge from its profile: the differences of the
 * box-filtered samples are samples of the edge's spread function convolved
 * with two pixel boxes, so their variance is sigma^2 + 1/6 plus the sampling's
 * aliases at the edge's phase (`samplingAliasTerm`); sigma is solved from it
 * by bisection. An ideal anti-aliased step reads 0 at any phase, a Gaussian
 * or a box blur its own sigma at any phase (a box of width w: w / sqrt(12)).
 *
 * @param {number[]} values The profile, rising (0 outside, 1 inside).
 * @param {number} x0 The pixel index of `values[0]`.
 * @param {number} maxSigma
 * @returns {number|null} sigma, px; null for a profile that does not rise.
 */
export function edgeSigma(values, x0, maxSigma) {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  for (let k = 0; k + 1 < values.length; k++) {
    const d = values[k + 1] - values[k];
    const t = x0 + k + 1;
    s0 += d;
    s1 += d * t;
    s2 += d * t * t;
  }
  if (!(s0 > 0.5)) {
    return null;
  }
  const mean = s1 / s0;
  const variance = s2 / s0 - mean * mean;
  const p = mean - Math.floor(mean);
  if (variance <= p * (1 - p)) {
    return 0;
  }
  let lo = 0;
  let hi = maxSigma;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (mid * mid + 1 / 6 + samplingAliasTerm(mid, p) < variance) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}

/**
 * The blur of both edges of every isolated span of one frame, each span read
 * with its own levels (as {@link spanReading}): the mean 10-90 % rise of the
 * Gaussian of the same sigma, px.
 *
 * @param {Float32Array} c
 * @param {number} width
 * @param {Array<{y: number, a: number, b: number}>} spans
 * @param {object} settings
 * @returns {{edges: number, width: number|null}}
 */
function edgeWidths(c, width, spans, settings) {
  const W = settings.edgeFitWindow;
  let edges = 0;
  let sum = 0;
  for (const span of spans) {
    const reading = spanReading(c, width, span, settings);
    if (reading === null) {
      continue;
    }
    const row = span.y * width;
    const v = (x) => (c[row + x] - reading.background) / reading.level;
    // The left edge rises from outside in; the right edge is read mirrored.
    const left = [];
    for (let x = span.a - W; x < span.a + W; x++) {
      left.push(v(x));
    }
    const right = [];
    for (let x = span.b + W - 1; x >= span.b - W; x--) {
      right.push(v(x));
    }
    for (const sigma of [
      edgeSigma(left, span.a - W, settings.maxSigma),
      edgeSigma(right, -(span.b + W), settings.maxSigma),
    ]) {
      if (sigma !== null) {
        sum += sigma * RISE_10_90_PER_SIGMA;
        edges++;
      }
    }
  }
  return { edges, width: edges === 0 ? null : sum / edges };
}

/**
 * M3: the edge spread over the TAA-off frame's isolated spans, on the TAA-on
 * frame and on the TAA-off frame itself: each edge's 10-90 % rise from the
 * sigma its sampled profile carries at its own phase (`edgeSigma`: the
 * score reads blur, not where the edge sits), and their difference.
 *
 * @param {object} on
 * @param {object} off
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}.
 * @returns {{edges: number, widthOn: number|null, widthOff: number|null,
 *   delta: number|null}}
 */
export function edgeSpread(on, off, options) {
  return edgeSpreadAgainst(off, options)(on);
}

/**
 * {@link edgeSpread} against one TAA-off frame for any number of TAA-on
 * frames of its pose: the spans and the TAA-off reading are taken once.
 *
 * @param {object} off
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}.
 * @returns {(on: object) => {edges: number, widthOn: number|null,
 *   widthOff: number|null, delta: number|null}}
 */
export function edgeSpreadAgainst(off, options) {
  const settings = settingsOf(options);
  assertFrame(off, "off");
  const { width, height } = off;
  const spans = barSpans(objectMask(off, settings), width, height, settings);
  const b = edgeWidths(chromaOf(off), width, spans, settings);
  return (on) => {
    assertFrame(on, "on");
    assertSameSize(on, off, "edgeSpread");
    const a = edgeWidths(chromaOf(on), width, spans, settings);
    const edges = Math.min(a.edges, b.edges);
    return {
      edges,
      widthOn: edges === 0 ? null : a.width,
      widthOff: edges === 0 ? null : b.width,
      delta: edges === 0 ? null : a.width - b.width,
    };
  };
}

/**
 * The mean absolute luma difference between two frames of one pose over the
 * edge region of the TAA-off frame `off` (pixels within `edgeRegion` px of a
 * boundary of its object mask), 8-bit units: how far one resolve's output
 * stands from another's where a resolve acts.
 *
 * @param {object} a
 * @param {object} b
 * @param {object} off The TAA-off frame of the same pose.
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}.
 * @returns {{px: number, mean: number|null}}
 */
export function edgeDifference(a, b, off, options) {
  const settings = settingsOf(options);
  assertFrame(a, "a");
  assertFrame(b, "b");
  assertFrame(off, "off");
  assertSameSize(a, b, "edgeDifference");
  assertSameSize(a, off, "edgeDifference");
  const { width, height } = off;
  const region = edgeRegion(
    objectMask(off, settings),
    width,
    height,
    settings.edgeRegion,
  );
  const la = lumaOf(a);
  const lb = lumaOf(b);
  let px = 0;
  let sum = 0;
  for (let p = 0; p < region.length; p++) {
    if (region[p] !== 1) {
      continue;
    }
    sum += Math.abs(la[p] - lb[p]);
    px++;
  }
  return { px, mean: px === 0 ? null : sum / px };
}

/**
 * M4: the luma residual of `on` against `off` over the sky clear of objects.
 *
 * @param {object} on
 * @param {object} off
 * @param {object} [options] {@link TAA_SCORE_DEFAULTS}.
 * @returns {{px: number, mean: number|null, max: number}}
 */
export function skyResidual(on, off, options) {
  const settings = settingsOf(options);
  assertFrame(on, "on");
  assertFrame(off, "off");
  assertSameSize(on, off, "skyResidual");
  const { width, height } = off;
  const near = dilate(
    objectMask(off, settings),
    width,
    height,
    settings.skyClearance,
  );
  const lOn = lumaOf(on);
  const lOff = lumaOf(off);
  let px = 0;
  let sum = 0;
  let max = 0;
  for (let p = 0; p < near.length; p++) {
    if (near[p] === 1) {
      continue;
    }
    const d = Math.abs(lOn[p] - lOff[p]);
    sum += d;
    px++;
    if (d > max) {
      max = d;
    }
  }
  return { px, mean: px === 0 ? null : sum / px, max };
}
