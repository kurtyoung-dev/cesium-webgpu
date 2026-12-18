/**
 * The model light-colour reading: a subject's footprint from a frame without
 * it, the red/green ratio of its brightest pixels with and without a light
 * colour, the rise of that ratio, its agreement across the two renderers, and
 * the pixels outside the subject that changed.
 * @purpose Pure RGBA metric over decoded frames for the model light-colour cell (lib/landing-model-light-cells.mjs): subjectFootprint (the pixels whose summed channel delta between a frame without the subject and the frame with it exceeds a threshold, lib/metrics/rgb-sum.mjs rgbSumDiff), changedOutside (lib/image-diff.mjs diffImages at tolerance 0 over the pixels outside a mask), readLightColourRenderer (one renderer and run: footprint, its sunlit part (lib/metrics/region-mean-colour.mjs brightSubset on the control frame), the control and lit means and red/green ratios over it (regionMeanColour), rise, red lit/control ratio, changed pixels outside the footprint dilated by the rim width (dilateMask)), outsideBand (the changed-outside count against twice the control's own run-to-run floor, 0 on WebGPU without one, unmeasured on WebGL without one) and lightColourVerdict (both renderers: the rise at or above the band's minimum and the sunlit red lit/control ratio at or under the band's maximum on each, the two rises (or lit ratios) within the band's relative agreement, the outside counts within their bands, and the lit page's light colour read back with no mismatch); every band value comes from the caller (no default).
 * @status ACTIVE
 *
 * WHY THE RATIO. `Model#lightColor` replaces the scene light's colour and
 * intensity in a model's direct terms and leaves image-based lighting alone,
 * so a colour such as (1.0, 0.1, 0.05) moves a sunlit face's red/green ratio
 * and leaves a face the sun does not reach close to where it was. A renderer
 * that ignores the colour draws the lit page exactly as the control, so its
 * rise is 1.
 *
 * WHY THE RED RATIO. A renderer that applies the colour but keeps the scene
 * light's intensity draws the same hue, so its rise is the correct one; what
 * it changes is the level. The mean red of the sunlit pixels on the lit page
 * over the control's falls when the colour's red is under the scene light's
 * colour times its intensity, and does not fall when the intensity is kept or
 * the colour ignored, so the band bounds it from above.
 *
 * WHICH PIXELS. The footprint is read between the frame without the model
 * and the control frame, so it does not depend on the colour under test; the
 * sunlit pixels are the brighter part of the footprint in the control frame,
 * for the same reason. The ratio is taken over the 8-bit values the PNG holds
 * (the display encoding is the same on both renderers), so a rise here is
 * smaller than the same rise in linear light.
 *
 * WHAT "OUTSIDE UNCHANGED" MEANS. The pixels outside the footprint dilated by
 * the band's rim width, compared at tolerance 0 between the control and lit
 * frames of one run, within twice the control's own run-to-run count over the
 * same pixels (the L-08 convention of lib/metrics/landing-pixel-band.mjs); a
 * renderer with no later run, or a floor of 0, must change none, except that
 * WebGL without a floor reads unmeasured at any non-zero count.
 *
 * @module Tools/visual-regression/lib/metrics/model-light-colour
 */

import { diffImages } from "../image-diff.mjs";
import {
  brightSubset,
  dilateMask,
  regionMeanColour,
} from "./region-mean-colour.mjs";
import { rgbSumDiff } from "./rgb-sum.mjs";

/** The verdict words a part of the reading can take. */
export const LIGHT_COLOUR_VERDICTS = Object.freeze({
  WITHIN: "within",
  OVER: "over",
  UNMEASURED: "unmeasured",
});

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

const requireSameSize = (a, b, caller) => {
  if (a.width !== b.width || a.height !== b.height) {
    throw new RangeError(
      `${caller}: size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}`,
    );
  }
};

const countOf = (mask) => {
  let n = 0;
  for (let i = 0; i < mask.length; i += 1) {
    n += mask[i] ? 1 : 0;
  }
  return n;
};

/**
 * PURE. The subject's footprint: 1 where the summed channel delta between the
 * frame without the subject and the frame with it exceeds `threshold`.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} without
 * @param {{width: number, height: number, data: ArrayLike<number>}} withSubject
 * @param {{threshold: number}} options
 * @returns {{mask: Uint8Array, count: number}}
 */
export function subjectFootprint(without, withSubject, { threshold }) {
  requireFrame(without, "subjectFootprint");
  requireFrame(withSubject, "subjectFootprint");
  requireSameSize(without, withSubject, "subjectFootprint");
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new TypeError("subjectFootprint: threshold must be a number >= 0");
  }
  const { mask } = rgbSumDiff(without, withSubject, {
    threshold,
    returnMask: true,
  });
  return { mask, count: countOf(mask) };
}

/**
 * PURE. Mean R, G and B over the mask's pixels (lib/metrics/region-mean-colour.mjs
 * regionMeanColour) and the red/green ratio of the means (null when the mask
 * is empty or the green mean is 0).
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} frame
 * @param {ArrayLike<number>} mask
 * @returns {{count: number, r: number|null, g: number|null, b: number|null,
 *   redGreen: number|null}}
 */
function meanWithRedGreen(frame, mask) {
  const mean = regionMeanColour(frame, mask);
  return {
    ...mean,
    redGreen: mean.count > 0 && mean.g > 0 ? mean.r / mean.g : null,
  };
}

/**
 * PURE. The pixels outside `mask` whose channels differ at all between `a`
 * and `b` (lib/image-diff.mjs diffImages, tolerance 0, the mask's complement
 * counted).
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} a
 * @param {{width: number, height: number, data: ArrayLike<number>}} b
 * @param {ArrayLike<number>} mask
 * @returns {{changedPx: number, countedPx: number}}
 */
export function changedOutside(a, b, mask) {
  requireFrame(a, "changedOutside");
  requireFrame(b, "changedOutside");
  requireSameSize(a, b, "changedOutside");
  const outside = new Uint8Array(mask.length);
  for (let p = 0; p < mask.length; p += 1) {
    outside[p] = mask[p] ? 0 : 1;
  }
  const { changedPx } = diffImages(a, b, { tolerance: 0, mask: outside });
  return { changedPx, countedPx: countOf(outside) };
}

const requireBand = (band) => {
  const need = [
    ["footprint.threshold", band?.footprint?.threshold],
    ["footprint.rimPx", band?.footprint?.rimPx],
    ["sunlitQuantile", band?.sunlitQuantile],
    ["minSubjectPixels", band?.minSubjectPixels],
    ["minRise", band?.minRise],
    ["maxRedRatio", band?.maxRedRatio],
    ["agreement.maxRelative", band?.agreement?.maxRelative],
  ];
  const missing = need.filter(([, v]) => !Number.isFinite(v)).map(([k]) => k);
  if (!["rise", "litRatio"].includes(band?.agreement?.on)) {
    missing.push("agreement.on");
  }
  if (!Array.isArray(band?.lightColor) || band.lightColor.length !== 3) {
    missing.push("lightColor");
  }
  if (missing.length > 0) {
    throw new TypeError(
      `model light-colour band: ${missing.join(", ")} must be declared`,
    );
  }
};

/**
 * PURE. One renderer and run: the footprint (no-model against control), its
 * sunlit part (bright in the control), the red/green ratio of the control and
 * lit frames over it, their rise, and the changed pixels outside the footprint
 * dilated by the band's rim width. `controlRepeats` are the same renderer's
 * control frames of the later runs; the largest changed-outside count of the
 * control against them is the floor.
 *
 * @param {{noModel: object, control: object, lit: object,
 *   controlRepeats?: object[]}} frames Decoded frames of one renderer.
 * @param {object} band The cell's declared band.
 * @returns {object}
 */
export function readLightColourRenderer(frames, band) {
  requireBand(band);
  const { noModel, control, lit } = frames;
  const footprint = subjectFootprint(noModel, control, {
    threshold: band.footprint.threshold,
  });
  const reading = {
    footprintPx: footprint.count,
    sunlitPx: 0,
    lumaFloor: null,
    control: null,
    lit: null,
    rise: null,
    redRatio: null,
    outsideChangedPx: null,
    outsideCountedPx: null,
    floorPx: null,
    reasons: [],
  };
  if (footprint.count < band.minSubjectPixels) {
    reading.reasons.push(
      `the footprint holds ${footprint.count} px, under the band's ${band.minSubjectPixels}`,
    );
    return reading;
  }
  const sunlit = brightSubset(control, footprint.mask, {
    quantile: band.sunlitQuantile,
  });
  reading.sunlitPx = sunlit.count;
  reading.lumaFloor = sunlit.lumaFloor;
  reading.control = meanWithRedGreen(control, sunlit.mask);
  reading.lit = meanWithRedGreen(lit, sunlit.mask);
  if (reading.control.redGreen === null || reading.lit.redGreen === null) {
    reading.reasons.push("a red/green ratio has a zero green mean");
  } else {
    reading.rise = reading.lit.redGreen / reading.control.redGreen;
  }
  if (reading.control.r > 0) {
    reading.redRatio = reading.lit.r / reading.control.r;
  } else {
    reading.reasons.push("the control's sunlit red mean is 0");
  }
  const rim = dilateMask(
    footprint.mask,
    control.width,
    control.height,
    band.footprint.rimPx,
  );
  const outside = changedOutside(control, lit, rim);
  reading.outsideChangedPx = outside.changedPx;
  reading.outsideCountedPx = outside.countedPx;
  const repeats = frames.controlRepeats ?? [];
  for (const repeat of repeats) {
    const floor = changedOutside(control, repeat, rim).changedPx;
    reading.floorPx =
      reading.floorPx === null ? floor : Math.max(reading.floorPx, floor);
  }
  return reading;
}

/**
 * PURE. The changed-outside count of one renderer against its band: twice the
 * floor when the floor is above 0; 0 when the floor is 0, or when WebGPU has
 * none; unmeasured for WebGL without a floor at a non-zero count.
 *
 * @param {"webgl"|"webgpu"} renderer
 * @param {{outsideChangedPx: number|null, floorPx: number|null}} reading
 * @returns {{verdict: string, limitPx: number|null}}
 */
export function outsideBand(renderer, reading) {
  const { WITHIN, OVER, UNMEASURED } = LIGHT_COLOUR_VERDICTS;
  if (!Number.isFinite(reading?.outsideChangedPx)) {
    return { verdict: UNMEASURED, limitPx: null };
  }
  const floor = reading.floorPx;
  let limitPx;
  if (Number.isFinite(floor)) {
    limitPx = 2 * floor;
  } else if (renderer === "webgpu" || reading.outsideChangedPx === 0) {
    limitPx = 0;
  } else {
    return { verdict: UNMEASURED, limitPx: null };
  }
  return {
    verdict: reading.outsideChangedPx <= limitPx ? WITHIN : OVER,
    limitPx,
  };
}

const sameColour = (a, b) =>
  Array.isArray(a) &&
  a.length === b.length &&
  a.every((value, i) => value === b[i]);

/**
 * PURE. Both renderers of one run against the band: each rise at or above
 * `minRise`; each sunlit red lit/control ratio at or under `maxRedRatio`;
 * the two rises (or the two lit ratios, `agreement.on`) within
 * `agreement.maxRelative` of each other (|webgpu / webgl - 1|); each
 * outside count within its band; and each lit page's model row reading back
 * the band's light colour with no mismatch. Passes only when every part does;
 * not run when any part is unmeasured.
 *
 * @param {{webgl: object, webgpu: object}} readings
 *   {@link readLightColourRenderer} answers, each with `readBack`
 *   (`{lightColor, mismatch}` from the lit page's model row, or null).
 * @param {object} band
 * @returns {{pass: boolean, notRun: boolean, reasons: string[],
 *   agreement: object, outside: object, rise: object, red: object,
 *   readBack: object}}
 */
export function lightColourVerdict(readings, band) {
  requireBand(band);
  const { WITHIN, OVER, UNMEASURED } = LIGHT_COLOUR_VERDICTS;
  const reasons = [];
  let unmeasured = false;
  const rise = {};
  const red = {};
  const outside = {};
  const readBack = {};
  for (const renderer of ["webgl", "webgpu"]) {
    const reading = readings?.[renderer];
    if (!reading) {
      unmeasured = true;
      reasons.push(`${renderer}: no reading`);
      continue;
    }
    for (const reason of reading.reasons ?? []) {
      unmeasured = true;
      reasons.push(`${renderer}: ${reason}`);
    }
    if (Number.isFinite(reading.rise)) {
      rise[renderer] = {
        value: reading.rise,
        verdict: reading.rise >= band.minRise ? WITHIN : OVER,
      };
      if (reading.rise < band.minRise) {
        reasons.push(
          `${renderer}: the sunlit red/green ratio rose ${reading.rise.toFixed(4)}x, under the band's ${band.minRise}x`,
        );
      }
    } else {
      unmeasured = true;
      rise[renderer] = { value: null, verdict: UNMEASURED };
    }
    if (Number.isFinite(reading.redRatio)) {
      red[renderer] = {
        value: reading.redRatio,
        verdict: reading.redRatio <= band.maxRedRatio ? WITHIN : OVER,
      };
      if (red[renderer].verdict === OVER) {
        reasons.push(
          `${renderer}: the sunlit red mean read ${reading.redRatio.toFixed(4)} of the control's, over the band's ${band.maxRedRatio}`,
        );
      }
    } else {
      unmeasured = true;
      red[renderer] = { value: null, verdict: UNMEASURED };
    }
    outside[renderer] = outsideBand(renderer, reading);
    if (outside[renderer].verdict === UNMEASURED) {
      unmeasured = true;
      reasons.push(
        `${renderer}: the pixels outside the tower are unmeasured (no repeat floor)`,
      );
    } else if (outside[renderer].verdict === OVER) {
      reasons.push(
        `${renderer}: ${reading.outsideChangedPx} px outside the tower changed, over ${outside[renderer].limitPx}`,
      );
    }
    const back = reading.readBack ?? null;
    const ok =
      back !== null &&
      sameColour(back.lightColor, band.lightColor) &&
      Array.isArray(back.mismatch) &&
      back.mismatch.length === 0;
    readBack[renderer] = { ...(back ?? {}), ok };
    if (!ok) {
      reasons.push(
        `${renderer}: the lit page's model did not read back lightColor ${JSON.stringify(band.lightColor)} with no mismatch`,
      );
    }
  }
  const key = band.agreement.on === "rise" ? "rise" : "litRatio";
  const valueOf = (renderer) =>
    key === "rise"
      ? readings?.[renderer]?.rise
      : readings?.[renderer]?.lit?.redGreen;
  const gl = valueOf("webgl");
  const gpu = valueOf("webgpu");
  const agreement = {
    on: key,
    maxRelative: band.agreement.maxRelative,
    relative: null,
    verdict: UNMEASURED,
  };
  if (Number.isFinite(gl) && Number.isFinite(gpu) && gl > 0) {
    agreement.relative = Math.abs(gpu / gl - 1);
    agreement.verdict =
      agreement.relative <= band.agreement.maxRelative ? WITHIN : OVER;
    if (agreement.verdict === OVER) {
      reasons.push(
        `the renderers' ${key} differ by ${(100 * agreement.relative).toFixed(2)} %, over the band's ${100 * band.agreement.maxRelative} %`,
      );
    }
  } else {
    unmeasured = true;
  }
  const failed =
    Object.values(rise).some((part) => part.verdict === OVER) ||
    Object.values(red).some((part) => part.verdict === OVER) ||
    Object.values(outside).some((part) => part.verdict === OVER) ||
    agreement.verdict === OVER ||
    Object.values(readBack).some((part) => part.ok !== true);
  return {
    pass: !failed && !unmeasured,
    notRun: !failed && unmeasured,
    reasons,
    agreement,
    outside,
    rise,
    red,
    readBack,
  };
}

export default {
  LIGHT_COLOUR_VERDICTS,
  subjectFootprint,
  changedOutside,
  readLightColourRenderer,
  outsideBand,
  lightColourVerdict,
};
