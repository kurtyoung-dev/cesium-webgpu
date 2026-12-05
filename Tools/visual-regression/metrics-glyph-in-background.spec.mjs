// Pure-Node spec for the label-background glyph metric and its verdict in the
// billboard placement probe.
//
// @purpose Pins the glyph-in-background metric (background colour box, fill-coloured pixels counted only inside it) and the placement probe's per-renderer verdict: glyphs over the background pass, glyphs hidden under it fail, an unmeasured renderer is NOT RUN, and the box-only comparison cannot tell the first two apart.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/metrics-glyph-in-background.spec.mjs

import assert from "node:assert/strict";
import test from "node:test";

import {
  glyphInBackground,
  judgeGlyphsInBackground,
} from "./lib/metrics/glyph-in-background.mjs";
import { spritePlacements } from "./lib/metrics/sprite-placement.mjs";
import { judgePlacementRun } from "./probe-billboard-placement.mjs";

const GREY = [153, 153, 153];
const WHITE = [255, 255, 255];

function paint(image, [x0, y0, w, h], colour) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const i = (y * image.width + x) * 4;
      image.data.set([...colour, 255], i);
    }
  }
}

/**
 * A black 100 x 80 frame with a grey 40 x 30 rectangle at (30, 20) and, when
 * `glyphsOnTop`, two white glyph strokes (8 x 16 and 6 x 16 pixels) over it.
 */
function labelFrame({ glyphsOnTop }) {
  const image = {
    width: 100,
    height: 80,
    data: new Uint8Array(100 * 80 * 4),
  };
  paint(image, [30, 20, 40, 30], GREY);
  if (glyphsOnTop) {
    paint(image, [36, 26, 8, 16], WHITE);
    paint(image, [52, 26, 6, 16], WHITE);
  }
  return image;
}

const WINDOW = { x0: 0, y0: 0, x1: 100, y1: 80 };

test("fill-coloured pixels are counted inside the background rectangle only", () => {
  const image = labelFrame({ glyphsOnTop: true });
  // A white block outside the rectangle does not count as a glyph.
  paint(image, [2, 2, 10, 10], WHITE);
  const measured = glyphInBackground(image, WINDOW);
  // 40 x 30 rectangle minus the two glyph strokes: 1200 - 128 - 96.
  assert.equal(measured.backgroundPixels, 976);
  // 8 x 16 + 6 x 16 glyph pixels.
  assert.equal(measured.glyphPixels, 224);
  assert.deepEqual(measured.backgroundBox, { x0: 30, y0: 20, x1: 69, y1: 49 });
});

test("hidden glyphs leave no fill-coloured pixel, and an empty window has no box", () => {
  const hidden = glyphInBackground(labelFrame({ glyphsOnTop: false }), WINDOW);
  assert.equal(hidden.backgroundPixels, 1200);
  assert.equal(hidden.glyphPixels, 0);
  const empty = glyphInBackground(labelFrame({ glyphsOnTop: true }), {
    x0: 0,
    y0: 0,
    x1: 20,
    y1: 15,
  });
  assert.deepEqual(empty, {
    backgroundPixels: 0,
    glyphPixels: 0,
    backgroundBox: null,
  });
});

test("the verdict passes with glyphs over the background and fails with them hidden", () => {
  const shown = judgeGlyphsInBackground(
    glyphInBackground(labelFrame({ glyphsOnTop: true }), WINDOW),
  );
  assert.equal(shown.pass, true);
  assert.equal(shown.notRun, undefined);
  const hidden = judgeGlyphsInBackground(
    glyphInBackground(labelFrame({ glyphsOnTop: false }), WINDOW),
  );
  assert.equal(hidden.pass, false);
  assert.equal(hidden.notRun, undefined);
  assert.match(hidden.claim, /0 fill-coloured pixels/);
  // A frame with no background at all is a failure, not a pass on the glyph
  // count alone.
  const undrawn = judgeGlyphsInBackground({
    backgroundPixels: 0,
    glyphPixels: 500,
  });
  assert.equal(undrawn.pass, false);
  assert.match(undrawn.claim, /background is not drawn/);
});

test("an unmeasured background is NOT RUN, never a pass", () => {
  const judged = judgeGlyphsInBackground(null);
  assert.equal(judged.notRun, true);
  assert.equal(judged.pass, false);
});

test("the placement run carries one verdict per measured renderer, and the box bar cannot see the hidden glyphs", () => {
  const clean = { uncaptured: [], scoped: [], deviceLost: null };
  const shownFrame = labelFrame({ glyphsOnTop: true });
  const hiddenFrame = labelFrame({ glyphsOnTop: false });
  const sprites = [{ id: "label-bg", window: WINDOW }];
  const capture = (frame) => ({
    placements: spritePlacements(frame, sprites),
    labelBackground: glyphInBackground(frame, WINDOW),
    gate: clean,
  });
  const judged = judgePlacementRun({
    run: 1,
    webgl: capture(shownFrame),
    webgpu: capture(hiddenFrame),
  });
  const byId = Object.fromEntries(
    judged.verdicts.map((verdict) => [verdict.id, verdict]),
  );
  for (const renderer of ["webgl", "webgpu"]) {
    assert.ok(
      byId[`placement-label-glyphs-visible-${renderer}-run1`],
      `the run carries no label-glyph verdict for ${renderer}`,
    );
  }
  // The union box is the grey rectangle either way: the comparison is green.
  assert.equal(byId["placement-within-bar-run1"].pass, true);
  assert.equal(byId["placement-label-glyphs-visible-webgl-run1"].pass, true);
  assert.equal(byId["placement-label-glyphs-visible-webgpu-run1"].pass, false);
  // A renderer captured without a measurement is NOT RUN.
  const unmeasured = judgePlacementRun({
    run: 1,
    webgl: capture(shownFrame),
    webgpu: { ...capture(shownFrame), labelBackground: null },
  });
  const notRun = unmeasured.verdicts.find(
    ({ id }) => id === "placement-label-glyphs-visible-webgpu-run1",
  );
  assert.equal(notRun.notRun, true);
  // A renderer that is not in the run adds no label verdict.
  const alone = judgePlacementRun({ run: 1, webgpu: capture(shownFrame) });
  assert.deepEqual(
    alone.verdicts.map(({ id }) => id),
    [
      "placement-within-bar-run1",
      "placement-label-glyphs-visible-webgpu-run1",
      "placement-webgpu-no-error-run1",
    ],
  );
});
