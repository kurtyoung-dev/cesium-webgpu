/**
 * @purpose White-furnace uniformity over decoded RGB/RGBA: the subject mask a locator frame gives (pixels brighter than a floor over a black background, eroded past the anti-aliased rim), and, inside that mask on the furnace frame, the largest per-channel deviation from a reference colour, its 99th percentile, the largest tint (a pixel's channel spread beyond the reference's own), the deviant-pixel count and the same per subject component, with the uniform/not-uniform reading against two tolerances in 8-bit levels; UNMEASURED when the mask holds too few pixels; plus the PBR Neutral and 1/2.2 prediction of a grey surface's HDR-off level, and readFurnacePages, the furnace cell's reading of its locator, sdr and hdr pages with every band value taken from the cell's declared block (no band default in this module).
 * @status ACTIVE
 *
 * WHAT IT MEASURES. In a uniform environment of radiance L, an
 * energy-conserving surface whose albedo is 1 reflects exactly L at every
 * point, whatever its roughness or metalness, so a white sphere vanishes into
 * a background of the same radiance (the "white furnace"). A visible rim,
 * ring, dark band or tint inside the sphere is energy the BRDF, the
 * image-based lighting or the tone path lost or added. This module reads that
 * from the captured frame: every subject pixel is compared with one reference
 * colour, and the frame is uniform when no pixel departs from it by more than
 * a tolerance.
 *
 * WHERE THE MASK COMES FROM. A subject that vanishes cannot be found in its
 * own frame. The cell captures a locator page as well, the same scene over a
 * black background, where the white spheres stand out; {@link locatorMask}
 * takes the pixels brighter than a floor there and erodes the mask so the
 * anti-aliased rim, which blends the sphere with whatever lies behind it on
 * either page, is not judged. Any other 0/1 mask of the frame's size (for
 * example `circularMask` of `lib/metrics/masks.mjs`) is accepted as well.
 *
 * THE REFERENCE. A colour `{r, g, b}` on 0..255: either the predicted value of
 * the tone path for radiance L ({@link predictedSdrLevel}, computed, never
 * typed) or the background read from the furnace frame's own corners
 * ({@link referenceFromCorners}, through `lib/metrics/corner-colour.mjs`), when
 * the background is known to go through the same tone path as the subject.
 *
 * THE BAND LIVES WITH THE CELL. The locator floor, the rim erosion, the two
 * tolerances and the smallest mask are arguments here, with no default:
 * {@link readFurnacePages} takes them from the block the furnace cell declares
 * (lib/landing-furnace-cells.mjs `FURNACE_BAND`), so a loosened band cannot
 * hide behind a default, and the spec pins that block value by value.
 *
 * NO VERDICT TOKENS. The answer carries `uniform` (true, false, or null when
 * unmeasured) and the numbers it was read from; the cell that uses it owns
 * any PASS/FAIL.
 *
 * @module Tools/visual-regression/lib/metrics/furnace-uniformity
 */

import { connectedComponents } from "./connected-components.mjs";
import { cornerMeans } from "./corner-colour.mjs";
import { requireFinite } from "./masks.mjs";

/**
 * The one default the metric keeps: subject components smaller than
 * `minComponentArea` pixels are specks, not spheres, and are not listed per
 * component (their pixels still count). It is a reporting choice, not part of
 * any band. The band itself (the locator floor, the rim erosion, the
 * tolerances, the smallest mask) carries no default here: a caller passes it,
 * and the furnace cell declares its own in one place
 * (`FURNACE_BAND` of lib/landing-furnace-cells.mjs).
 */
export const FURNACE_DEFAULTS = Object.freeze({
  minComponentArea: 200,
});

/**
 * The Khronos PBR Neutral tone curve, as both renderers apply it inline to a
 * model when HDR is off (`pbrNeutralTonemap` in ModelPBRComplete.wgsl,
 * `czm_pbrNeutralTonemapping` in the GLSL builtins), on one grey channel.
 *
 * @param {number} x Linear radiance, at least 0.
 * @returns {number}
 */
export function pbrNeutralTonemap(x) {
  requireFinite(x, "radiance");
  const startCompression = 0.8 - 0.04;
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  const peak = x - offset;
  if (peak < startCompression) {
    return peak;
  }
  const d = 1 - startCompression;
  // On a grey channel the rescaled colour equals the new peak, so the
  // curve's desaturation mix toward the new peak returns it unchanged.
  return 1 - (d * d) / (peak + d - startCompression);
}

/**
 * The 8-bit level a grey surface of outgoing radiance `radiance` reads with
 * HDR off on either renderer: PBR Neutral, then the 1/2.2 power
 * (`tonemapAndGamma`; `czm_linearToSrgb`), then the store's rounding.
 *
 * @param {number} radiance
 * @returns {number}
 */
export function predictedSdrLevel(radiance) {
  return Math.round(255 * Math.pow(pbrNeutralTonemap(radiance), 1 / 2.2));
}

function strideOf(image, what) {
  if (image === null || typeof image !== "object") {
    throw new TypeError(`${what} must be a decoded image object`);
  }
  const { width, height, data } = image;
  requireFinite(width, `${what}.width`);
  requireFinite(height, `${what}.height`);
  if (!data || typeof data.length !== "number") {
    throw new TypeError(`${what}.data must be an array of channel bytes`);
  }
  const pixels = width * height;
  const stride = data.length / pixels;
  if (stride !== 3 && stride !== 4) {
    throw new RangeError(
      `${what} must carry 3 or 4 channels per pixel, got ${data.length} bytes for ${width}x${height}`,
    );
  }
  return stride;
}

function requireMask(mask, width, height) {
  if (mask === null || typeof mask !== "object" || !mask.data) {
    throw new TypeError("mask must be {width, height, data} with 0/1 data");
  }
  if (mask.width !== width || mask.height !== height) {
    throw new RangeError(
      `mask is ${mask.width}x${mask.height}, the frame is ${width}x${height}`,
    );
  }
  if (mask.data.length !== width * height) {
    throw new RangeError("mask.data must hold one value per pixel");
  }
}

function requireReference(reference) {
  if (reference === null || typeof reference !== "object") {
    throw new TypeError("reference must be {r, g, b} on 0..255");
  }
  for (const c of ["r", "g", "b"]) {
    requireFinite(reference[c], `reference.${c}`);
  }
  return reference;
}

/**
 * Erode a 0/1 mask by `radius` pixels with a square structuring element, as
 * a row pass and a column pass of a running window count.
 *
 * @param {Uint8Array} data
 * @param {number} width
 * @param {number} height
 * @param {number} radius
 * @returns {Uint8Array}
 */
function erode(data, width, height, radius) {
  if (radius <= 0) {
    return Uint8Array.from(data);
  }
  const span = 2 * radius + 1;
  const rows = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    let run = 0;
    for (let x = -radius; x < width; x++) {
      const enter = x + radius;
      if (enter < width) {
        run += data[y * width + enter] ? 1 : 0;
      }
      const leave = x - radius - 1;
      if (leave >= 0) {
        run -= data[y * width + leave] ? 1 : 0;
      }
      if (x >= 0) {
        const lo = Math.max(0, x - radius);
        const hi = Math.min(width - 1, x + radius);
        rows[y * width + x] = hi - lo + 1 === span && run === span ? 1 : 0;
      }
    }
  }
  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    let run = 0;
    for (let y = -radius; y < height; y++) {
      const enter = y + radius;
      if (enter < height) {
        run += rows[enter * width + x];
      }
      const leave = y - radius - 1;
      if (leave >= 0) {
        run -= rows[leave * width + x];
      }
      if (y >= 0) {
        const lo = Math.max(0, y - radius);
        const hi = Math.min(height - 1, y + radius);
        out[y * width + x] = hi - lo + 1 === span && run === span ? 1 : 0;
      }
    }
  }
  return out;
}

/**
 * The subject mask a locator frame gives: pixels whose largest channel
 * exceeds `floor`, eroded by `erodePx`.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 * @param {{floor: number, erodePx: number}} options Both required.
 * @returns {{width: number, height: number, data: Uint8Array, count: number,
 *   uneroded: number}}
 */
export function locatorMask(image, options) {
  const stride = strideOf(image, "locator");
  const floor = requireFinite(options?.floor, "floor");
  const erodePx = requireFinite(options?.erodePx, "erodePx");
  const { width, height, data } = image;
  const raw = new Uint8Array(width * height);
  let uneroded = 0;
  for (let i = 0; i < width * height; i++) {
    const o = i * stride;
    if (Math.max(data[o], data[o + 1], data[o + 2]) > floor) {
      raw[i] = 1;
      uneroded++;
    }
  }
  const eroded = erode(raw, width, height, Math.round(erodePx));
  let count = 0;
  for (let i = 0; i < eroded.length; i++) {
    count += eroded[i];
  }
  return { width, height, data: eroded, count, uneroded };
}

/**
 * The background reference read from the frame's four corner patches.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 * @param {{patch?: number}} [options]
 * @returns {{r: number, g: number, b: number}}
 */
export function referenceFromCorners(image, options = {}) {
  const stride = strideOf(image, "image");
  const rgba =
    stride === 4
      ? image
      : {
          width: image.width,
          height: image.height,
          data: expandRgb(image.data),
        };
  const m = cornerMeans(rgba, { patch: options.patch ?? 16 });
  return { r: m.r, g: m.g, b: m.b };
}

function expandRgb(data) {
  const out = new Uint8Array((data.length / 3) * 4);
  for (let i = 0, j = 0; i < data.length; i += 3, j += 4) {
    out[j] = data[i];
    out[j + 1] = data[i + 1];
    out[j + 2] = data[i + 2];
    out[j + 3] = 255;
  }
  return out;
}

function spreadOf(r, g, b) {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function summarise(deviations, count) {
  if (count === 0) {
    return 0;
  }
  const sorted = Float64Array.from(deviations.subarray(0, count)).sort();
  return sorted[Math.min(count - 1, Math.floor(0.99 * count))];
}

/**
 * Uniformity of the subject pixels of a furnace frame against a reference.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image The
 *   furnace frame (decoded PNG, 3 or 4 channels).
 * @param {{width: number, height: number, data: ArrayLike<number>}} mask 0/1
 *   per pixel, 1 = subject.
 * @param {{reference: {r: number, g: number, b: number}, maxDeviation: number,
 *   maxTint: number, minSubjectPixels: number, minComponentArea?: number}}
 *   options The reference and the three band values are required.
 * @returns {{state: "measured"|"unmeasured", reason?: string, uniform:
 *   boolean|null, pixels: number, reference: object, mean: object|null,
 *   maxDeviation: number, p99Deviation: number, maxTint: number,
 *   deviantPixels: number, deviantFraction: number, worst: object|null,
 *   tolerance: object, components: object[]}}
 */
export function furnaceUniformity(image, mask, options = {}) {
  const stride = strideOf(image, "image");
  const { width, height, data } = image;
  requireMask(mask, width, height);
  const reference = requireReference(options.reference);
  const tolerance = {
    maxDeviation: requireFinite(options.maxDeviation, "maxDeviation"),
    maxTint: requireFinite(options.maxTint, "maxTint"),
  };
  const minSubjectPixels = requireFinite(
    options.minSubjectPixels,
    "minSubjectPixels",
  );
  const minComponentArea =
    options.minComponentArea ?? FURNACE_DEFAULTS.minComponentArea;
  const referenceSpread = spreadOf(reference.r, reference.g, reference.b);

  const deviations = new Float64Array(width * height);
  let pixels = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let maxDeviation = 0;
  let maxTint = 0;
  let deviantPixels = 0;
  let worst = null;
  for (let i = 0; i < width * height; i++) {
    if (!mask.data[i]) {
      continue;
    }
    const o = i * stride;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const d = Math.max(
      Math.abs(r - reference.r),
      Math.abs(g - reference.g),
      Math.abs(b - reference.b),
    );
    const tint = Math.max(0, spreadOf(r, g, b) - referenceSpread);
    deviations[pixels] = d;
    pixels++;
    sumR += r;
    sumG += g;
    sumB += b;
    if (d > maxDeviation) {
      maxDeviation = d;
      worst = { x: i % width, y: Math.floor(i / width), rgb: [r, g, b] };
    }
    if (tint > maxTint) {
      maxTint = tint;
    }
    if (d > tolerance.maxDeviation || tint > tolerance.maxTint) {
      deviantPixels++;
    }
  }

  const components = componentReadings(
    image,
    stride,
    mask,
    reference,
    minComponentArea,
  );
  const base = {
    pixels,
    reference: { r: reference.r, g: reference.g, b: reference.b },
    mean:
      pixels > 0
        ? { r: sumR / pixels, g: sumG / pixels, b: sumB / pixels }
        : null,
    maxDeviation,
    p99Deviation: summarise(deviations, pixels),
    maxTint,
    deviantPixels,
    deviantFraction: pixels > 0 ? deviantPixels / pixels : 0,
    worst,
    tolerance,
    components,
  };
  if (pixels < minSubjectPixels) {
    return {
      state: "unmeasured",
      reason: `the mask holds ${pixels} subject pixels, under ${minSubjectPixels}: the locator found no subject`,
      uniform: null,
      ...base,
    };
  }
  return {
    state: "measured",
    uniform:
      maxDeviation <= tolerance.maxDeviation && maxTint <= tolerance.maxTint,
    ...base,
  };
}

/**
 * Per-component readings: the mask's 8-connected components of at least
 * `minArea` pixels, each read over the mask pixels inside its bounding box,
 * listed in raster order of their centroids (rows of the frame, then columns).
 */
function componentReadings(image, stride, mask, reference, minArea) {
  const { width, data } = image;
  const field = {
    width: mask.width,
    height: mask.height,
    data: Uint8Array.from(mask.data, (v) => (v ? 255 : 0)),
  };
  const { components } = connectedComponents(field, {
    threshold: 127,
    connectivity: 8,
    minArea,
  });
  const rowBand = Math.max(1, Math.round(mask.height / 16));
  return components
    .map((c) => {
      let n = 0;
      let max = 0;
      let tintMax = 0;
      let sR = 0;
      let sG = 0;
      let sB = 0;
      const refSpread = spreadOf(reference.r, reference.g, reference.b);
      for (let y = c.bbox.y0; y <= c.bbox.y1; y++) {
        for (let x = c.bbox.x0; x <= c.bbox.x1; x++) {
          const i = y * width + x;
          if (!mask.data[i]) {
            continue;
          }
          const o = i * stride;
          const r = data[o];
          const g = data[o + 1];
          const b = data[o + 2];
          n++;
          sR += r;
          sG += g;
          sB += b;
          const d = Math.max(
            Math.abs(r - reference.r),
            Math.abs(g - reference.g),
            Math.abs(b - reference.b),
          );
          if (d > max) {
            max = d;
          }
          const t = Math.max(0, spreadOf(r, g, b) - refSpread);
          if (t > tintMax) {
            tintMax = t;
          }
        }
      }
      return {
        centroid: {
          x: Math.round(c.centroid.x * 10) / 10,
          y: Math.round(c.centroid.y * 10) / 10,
        },
        area: c.area,
        pixels: n,
        mean: n > 0 ? { r: sR / n, g: sG / n, b: sB / n } : null,
        maxDeviation: max,
        maxTint: tintMax,
      };
    })
    .sort(
      (a, b) =>
        Math.round(a.centroid.y / rowBand) -
          Math.round(b.centroid.y / rowBand) || a.centroid.x - b.centroid.x,
    );
}

/**
 * A furnace cell's reading, with every band value taken from the cell's own
 * declared block (no default fills a missing field; a missing one throws):
 * the mask from the locator page with `band.locator`, then each page of
 * `band.pages` against its reference - `"predicted"`, the level
 * {@link predictedSdrLevel} gives `band.environment.radiance`, or
 * `"corners"`, the page's own background - with `band.tolerance` and
 * `band.minSubjectPixels`. `uniform` is true when every page is measured and
 * uniform, false when one is measured and not, null when one is unmeasured.
 *
 * @param {{locator: object, pages: Record<string, object>}} frames Decoded
 *   frames: the locator page's and one per page the band names.
 * @param {{environment: {radiance: number}, locator: {floor: number,
 *   erodePx: number}, tolerance: {maxDeviation: number, maxTint: number},
 *   minSubjectPixels: number, pages: Record<string, {reference: string}>}} band
 * @returns {{uniform: boolean|null, mask: {count: number, uneroded: number},
 *   predicted: {r: number, g: number, b: number}, pages: Record<string, object>}}
 */
export function readFurnacePages(frames, band) {
  if (band === null || typeof band !== "object") {
    throw new TypeError("band must be the furnace cell's declared block");
  }
  const radiance = requireFinite(
    band.environment?.radiance,
    "band.environment.radiance",
  );
  const level = predictedSdrLevel(radiance);
  const predicted = { r: level, g: level, b: level };
  const mask = locatorMask(frames?.locator, band.locator);
  const pages = {};
  for (const [name, page] of Object.entries(band.pages ?? {})) {
    const image = frames?.pages?.[name];
    if (!image) {
      throw new RangeError(`no frame for the band's page ${name}`);
    }
    let reference;
    if (page.reference === "predicted") {
      reference = predicted;
    } else if (page.reference === "corners") {
      reference = referenceFromCorners(image);
    } else {
      throw new RangeError(
        `page ${name}: reference must be "predicted" or "corners"`,
      );
    }
    pages[name] = furnaceUniformity(image, mask, {
      reference,
      maxDeviation: band.tolerance?.maxDeviation,
      maxTint: band.tolerance?.maxTint,
      minSubjectPixels: band.minSubjectPixels,
    });
  }
  const readings = Object.values(pages);
  if (readings.length === 0) {
    throw new RangeError("the band names no page to read");
  }
  const uniform = readings.some((p) => p.state !== "measured")
    ? null
    : readings.every((p) => p.uniform === true);
  return {
    uniform,
    mask: { count: mask.count, uneroded: mask.uneroded },
    predicted,
    pages,
  };
}

export default {
  FURNACE_DEFAULTS,
  pbrNeutralTonemap,
  predictedSdrLevel,
  locatorMask,
  referenceFromCorners,
  furnaceUniformity,
  readFurnacePages,
};
