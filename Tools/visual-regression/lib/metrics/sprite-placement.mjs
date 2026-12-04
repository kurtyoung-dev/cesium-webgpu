/**
 * @purpose Per-sprite placement over decoded RGBA: the bounding box, area and centroid of the lit pixels inside each sprite's own window (8-connected components of a max-channel mask, specks dropped), and the per-sprite edge and centroid differences between two frames of the same scene, judged against one pixel bar.
 * @status ACTIVE
 *
 * WHY A WINDOW PER SPRITE. A placement scene puts each billboard or label in a
 * cell of its own over a black background, so the lit pixels inside a cell's
 * window belong to that sprite alone. The window, not a colour class, keys the
 * sprite: label glyphs and anti-aliased edges carry blended colours a colour
 * class would split, while the window holds them together.
 *
 * WHAT IS MEASURED. Inside the window a pixel is lit when its largest channel
 * is above `litThreshold`. The lit pixels are labelled into 8-connected
 * components (`connected-components.mjs`) and components below
 * `minComponentArea` are dropped, so a stray speck does not move an edge. The
 * sprite's box is the union of the kept components' boxes, its area their
 * summed area and its centroid their area-weighted centroid, in frame pixels.
 *
 * WHAT IS COMPARED. Two frames of one scene (WebGL and WebGPU) are compared
 * sprite by sprite: the largest absolute difference of the four box edges,
 * the centroid distance and the area ratio. A sprite passes when it is lit in
 * both frames and its largest edge difference is at most the bar.
 */

import { connectedComponents } from "./connected-components.mjs";
import { requireImage } from "./colour-mask.mjs";

/** The lit test and the speck floor. */
export const SPRITE_PLACEMENT_DEFAULTS = Object.freeze({
  litThreshold: 64,
  minComponentArea: 4,
});

/**
 * Clamp a window to the frame as half-open integer bounds.
 *
 * @param {{width: number, height: number}} image The frame.
 * @param {{x0: number, y0: number, x1: number, y1: number}} window Half-open
 *   bounds in frame pixels.
 * @returns {{x0: number, y0: number, x1: number, y1: number}} The clamped
 *   bounds; empty when the window lies outside the frame.
 */
export function clampWindow(image, window) {
  const x0 = Math.max(0, Math.floor(window.x0));
  const y0 = Math.max(0, Math.floor(window.y0));
  const x1 = Math.min(image.width, Math.ceil(window.x1));
  const y1 = Math.min(image.height, Math.ceil(window.y1));
  return { x0, y0, x1: Math.max(x0, x1), y1: Math.max(y0, y1) };
}

/**
 * The lit sprite inside one window.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 *   Decoded RGBA frame.
 * @param {{x0: number, y0: number, x1: number, y1: number}} window Half-open
 *   bounds in frame pixels.
 * @param {{litThreshold?: number, minComponentArea?: number}} [options]
 * @returns {{lit: boolean, area: number, components: number,
 *   bbox: {x0: number, y0: number, x1: number, y1: number}|null,
 *   centroid: {x: number, y: number}|null}} The box is inclusive, in frame
 *   pixels; `null` when nothing in the window is lit.
 */
export function spriteInWindow(image, window, options = {}) {
  requireImage(image, "spriteInWindow");
  const litThreshold =
    options.litThreshold ?? SPRITE_PLACEMENT_DEFAULTS.litThreshold;
  const minComponentArea =
    options.minComponentArea ?? SPRITE_PLACEMENT_DEFAULTS.minComponentArea;
  const bounds = clampWindow(image, window);
  const width = bounds.x1 - bounds.x0;
  const height = bounds.y1 - bounds.y0;
  const empty = {
    lit: false,
    area: 0,
    components: 0,
    bbox: null,
    centroid: null,
  };
  if (width === 0 || height === 0) {
    return empty;
  }
  const field = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = ((bounds.y0 + y) * image.width + bounds.x0 + x) * 4;
      field[y * width + x] = Math.max(
        image.data[i],
        image.data[i + 1],
        image.data[i + 2],
      );
    }
  }
  const { components } = connectedComponents(
    { width, height, data: field },
    { threshold: litThreshold, connectivity: 8, minArea: minComponentArea },
  );
  if (components.length === 0) {
    return empty;
  }
  let area = 0;
  let sumX = 0;
  let sumY = 0;
  const bbox = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const component of components) {
    area += component.area;
    sumX += component.centroid.x * component.area;
    sumY += component.centroid.y * component.area;
    bbox.x0 = Math.min(bbox.x0, component.bbox.x0);
    bbox.y0 = Math.min(bbox.y0, component.bbox.y0);
    bbox.x1 = Math.max(bbox.x1, component.bbox.x1);
    bbox.y1 = Math.max(bbox.y1, component.bbox.y1);
  }
  return {
    lit: true,
    area,
    components: components.length,
    bbox: {
      x0: bbox.x0 + bounds.x0,
      y0: bbox.y0 + bounds.y0,
      x1: bbox.x1 + bounds.x0,
      y1: bbox.y1 + bounds.y0,
    },
    centroid: { x: sumX / area + bounds.x0, y: sumY / area + bounds.y0 },
  };
}

/**
 * The lit sprite in each named window of a frame.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 * @param {Array<{id: string, window: {x0: number, y0: number, x1: number,
 *   y1: number}}>} sprites
 * @param {{litThreshold?: number, minComponentArea?: number}} [options]
 * @returns {Array<{id: string} & ReturnType<typeof spriteInWindow>>}
 */
export function spritePlacements(image, sprites, options = {}) {
  return sprites.map((sprite) => ({
    id: sprite.id,
    ...spriteInWindow(image, sprite.window, options),
  }));
}

/**
 * Compare two frames' placements sprite by sprite.
 *
 * @param {Array<{id: string, lit: boolean, area: number, bbox: object|null,
 *   centroid: object|null}>} reference Placements in the reference frame
 *   (WebGL).
 * @param {Array<{id: string, lit: boolean, area: number, bbox: object|null,
 *   centroid: object|null}>} subject Placements in the frame under test
 *   (WebGPU), keyed by the same ids.
 * @param {{barPx: number}} options The largest edge difference that passes,
 *   in frame pixels.
 * @returns {Array<{id: string, litInBoth: boolean, edgeDeltaPx: number|null,
 *   edges: {x0: number, y0: number, x1: number, y1: number}|null,
 *   centroidDeltaPx: number|null, areaRatio: number|null, pass: boolean}>}
 *   `edges` are subject minus reference.
 */
export function comparePlacements(reference, subject, { barPx }) {
  if (!Number.isFinite(barPx) || barPx < 0) {
    throw new TypeError(
      "comparePlacements: barPx must be a finite number >= 0",
    );
  }
  const byId = new Map(subject.map((entry) => [entry.id, entry]));
  return reference.map((ref) => {
    const sub = byId.get(ref.id);
    const litInBoth = ref.lit === true && sub?.lit === true;
    if (!litInBoth) {
      return {
        id: ref.id,
        litInBoth: false,
        edgeDeltaPx: null,
        edges: null,
        centroidDeltaPx: null,
        areaRatio: null,
        pass: false,
      };
    }
    const edges = {
      x0: sub.bbox.x0 - ref.bbox.x0,
      y0: sub.bbox.y0 - ref.bbox.y0,
      x1: sub.bbox.x1 - ref.bbox.x1,
      y1: sub.bbox.y1 - ref.bbox.y1,
    };
    const edgeDeltaPx = Math.max(...Object.values(edges).map(Math.abs));
    return {
      id: ref.id,
      litInBoth: true,
      edgeDeltaPx,
      edges,
      centroidDeltaPx: Math.hypot(
        sub.centroid.x - ref.centroid.x,
        sub.centroid.y - ref.centroid.y,
      ),
      areaRatio: sub.area / ref.area,
      pass: edgeDeltaPx <= barPx,
    };
  });
}
