/**
 * @purpose Counts, inside one window of a decoded RGBA frame, the pixels of a label's background colour and the pixels of its fill colour that lie inside the box of the background, and judges that the glyphs are visible over their background.
 * @status ACTIVE
 *
 * WHY. The union box of a label with a background (`sprite-placement.mjs`) is
 * the background rectangle on either renderer, whether the glyphs are drawn on
 * top of it or hidden under it, so a box edge cannot tell the two apart. The
 * glyph pixels can: a label whose fill colour differs from its background
 * colour shows fill-coloured pixels inside the background rectangle only when
 * the glyphs are drawn over the background.
 *
 * WHAT IS MEASURED. A pixel matches a colour when each of its red, green and
 * blue channels is within `tolerance` of the colour's. The background box is
 * the bounding box of the pixels that match the background colour inside the
 * window; the glyph pixels are the pixels that match the fill colour inside
 * that box. Anti-aliased glyph edges match neither colour and count for
 * neither.
 */

import { requireImage } from "./colour-mask.mjs";
import { clampWindow } from "./sprite-placement.mjs";

/** The colours and bars of the placement rig's background label. */
export const GLYPH_IN_BACKGROUND_DEFAULTS = Object.freeze({
  fill: Object.freeze([255, 255, 255]),
  background: Object.freeze([153, 153, 153]),
  fillTolerance: 20,
  backgroundTolerance: 12,
  minGlyphPixels: 24,
  minBackgroundPixels: 200,
});

function matches(data, index, colour, tolerance) {
  return (
    Math.abs(data[index] - colour[0]) <= tolerance &&
    Math.abs(data[index + 1] - colour[1]) <= tolerance &&
    Math.abs(data[index + 2] - colour[2]) <= tolerance
  );
}

/**
 * Count the background and the glyph pixels in one window.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 *   Decoded RGBA frame.
 * @param {{x0: number, y0: number, x1: number, y1: number}} window Half-open
 *   bounds in frame pixels.
 * @param {{fill?: number[], background?: number[], fillTolerance?: number,
 *   backgroundTolerance?: number}} [options]
 * @returns {{backgroundPixels: number, glyphPixels: number,
 *   backgroundBox: {x0: number, y0: number, x1: number, y1: number}|null}} The
 *   box is inclusive, in frame pixels; `null` when no pixel matches the
 *   background colour.
 */
export function glyphInBackground(image, window, options = {}) {
  requireImage(image, "glyphInBackground");
  const fill = options.fill ?? GLYPH_IN_BACKGROUND_DEFAULTS.fill;
  const background =
    options.background ?? GLYPH_IN_BACKGROUND_DEFAULTS.background;
  const fillTolerance =
    options.fillTolerance ?? GLYPH_IN_BACKGROUND_DEFAULTS.fillTolerance;
  const backgroundTolerance =
    options.backgroundTolerance ??
    GLYPH_IN_BACKGROUND_DEFAULTS.backgroundTolerance;
  const bounds = clampWindow(image, window);
  let backgroundPixels = 0;
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (let y = bounds.y0; y < bounds.y1; y++) {
    for (let x = bounds.x0; x < bounds.x1; x++) {
      if (
        matches(
          image.data,
          (y * image.width + x) * 4,
          background,
          backgroundTolerance,
        )
      ) {
        backgroundPixels++;
        box.x0 = Math.min(box.x0, x);
        box.y0 = Math.min(box.y0, y);
        box.x1 = Math.max(box.x1, x);
        box.y1 = Math.max(box.y1, y);
      }
    }
  }
  if (backgroundPixels === 0) {
    return { backgroundPixels: 0, glyphPixels: 0, backgroundBox: null };
  }
  let glyphPixels = 0;
  for (let y = box.y0; y <= box.y1; y++) {
    for (let x = box.x0; x <= box.x1; x++) {
      if (matches(image.data, (y * image.width + x) * 4, fill, fillTolerance)) {
        glyphPixels++;
      }
    }
  }
  return { backgroundPixels, glyphPixels, backgroundBox: box };
}

/**
 * Judge one renderer's measurement. Pure.
 *
 * @param {{backgroundPixels: number, glyphPixels: number}|null|undefined}
 *   measurement From `glyphInBackground`; absent when the window could not be
 *   read.
 * @param {{minGlyphPixels?: number, minBackgroundPixels?: number}} [bars]
 * @returns {{pass: boolean, notRun?: boolean, claim: string,
 *   detail: object}} `notRun` when there is no measurement; a fail when the
 *   background is not drawn or no glyph pixel shows inside it.
 */
export function judgeGlyphsInBackground(measurement, bars = {}) {
  const minGlyphPixels =
    bars.minGlyphPixels ?? GLYPH_IN_BACKGROUND_DEFAULTS.minGlyphPixels;
  const minBackgroundPixels =
    bars.minBackgroundPixels ??
    GLYPH_IN_BACKGROUND_DEFAULTS.minBackgroundPixels;
  if (!measurement) {
    return {
      pass: false,
      notRun: true,
      claim: "the label background was not measured",
      detail: { minGlyphPixels, minBackgroundPixels },
    };
  }
  const { backgroundPixels, glyphPixels } = measurement;
  const drawn = backgroundPixels >= minBackgroundPixels;
  return {
    pass: drawn && glyphPixels >= minGlyphPixels,
    claim: drawn
      ? `${glyphPixels} fill-coloured pixels inside the ${backgroundPixels}-pixel background (bar ${minGlyphPixels})`
      : `the background is not drawn: ${backgroundPixels} background-coloured pixels (bar ${minBackgroundPixels})`,
    detail: {
      backgroundPixels,
      glyphPixels,
      minGlyphPixels,
      minBackgroundPixels,
    },
  };
}
