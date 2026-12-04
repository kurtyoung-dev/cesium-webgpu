// Pure-Node spec for the billboard placement probe's own logic: the sprite
// placement metric on synthetic frames, the grid's cells and windows, the
// rig's sprites staying inside their cells, and the run's verdicts.
//
// @purpose Pins the sprite-placement metric (lit box per window, specks dropped, edge differences against a bar, unlit sprites failing), the placement grid's cells and read windows, that every sprite of rig billboard-label-placement-grid stays inside its cell, and the probe's per-run verdicts, without a browser.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/billboard-placement-probe.spec.mjs

import assert from "node:assert/strict";
import test from "node:test";

import {
  placementCells,
  placementWindows,
  spriteId,
} from "./lib/billboard-placement-scene.mjs";
import {
  comparePlacements,
  spriteInWindow,
  spritePlacements,
} from "./lib/metrics/sprite-placement.mjs";
import {
  PLACEMENT_BAR_PX,
  judgePlacementRun,
  placementSprites,
} from "./probe-billboard-placement.mjs";
import RIG from "./rigs/billboard-label-placement-grid.mjs";

/** A black RGBA frame with white rectangles `[x, y, width, height]`. */
function frameWith(width, height, rects) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 3; i < data.length; i += 4) {
    data[i] = 255;
  }
  for (const [x0, y0, w, h] of rects) {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        const i = (y * width + x) * 4;
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
      }
    }
  }
  return { width, height, data };
}

test("a sprite's box is its lit pixels in the window, and a speck does not move it", () => {
  const image = frameWith(100, 80, [
    [20, 30, 10, 6],
    [45, 70, 1, 1],
  ]);
  const placed = spriteInWindow(image, { x0: 10, y0: 20, x1: 60, y1: 75 });
  assert.equal(placed.lit, true);
  assert.deepEqual(placed.bbox, { x0: 20, y0: 30, x1: 29, y1: 35 });
  assert.equal(placed.area, 60);
  assert.deepEqual(placed.centroid, { x: 24.5, y: 32.5 });
  assert.equal(placed.components, 1);
  // Outside the window nothing counts, and an empty window is unlit.
  assert.equal(
    spriteInWindow(image, { x0: 60, y0: 0, x1: 100, y1: 20 }).lit,
    false,
  );
});

test("glyph-like parts in one window are one sprite: the union of their boxes", () => {
  const image = frameWith(100, 80, [
    [20, 30, 6, 12],
    [30, 34, 6, 14],
  ]);
  const placed = spriteInWindow(image, { x0: 0, y0: 0, x1: 50, y1: 60 });
  assert.equal(placed.components, 2);
  assert.deepEqual(placed.bbox, { x0: 20, y0: 30, x1: 35, y1: 47 });
  assert.equal(placed.area, 6 * 12 + 6 * 14);
});

test("placements compare edge by edge against the bar, and an unlit sprite fails", () => {
  const windows = [
    { id: "a", window: { x0: 0, y0: 0, x1: 50, y1: 40 } },
    { id: "b", window: { x0: 50, y0: 0, x1: 100, y1: 40 } },
    { id: "c", window: { x0: 0, y0: 40, x1: 50, y1: 80 } },
  ];
  const reference = spritePlacements(
    frameWith(100, 80, [
      [10, 10, 16, 8],
      [60, 10, 16, 8],
      [10, 50, 16, 8],
    ]),
    windows,
  );
  const subject = spritePlacements(
    frameWith(100, 80, [
      [13, 10, 16, 8],
      [64, 10, 16, 8],
    ]),
    windows,
  );
  const compared = comparePlacements(reference, subject, { barPx: 3 });
  assert.deepEqual(
    compared.map(({ id, litInBoth, edgeDeltaPx, pass }) => ({
      id,
      litInBoth,
      edgeDeltaPx,
      pass,
    })),
    [
      { id: "a", litInBoth: true, edgeDeltaPx: 3, pass: true },
      { id: "b", litInBoth: true, edgeDeltaPx: 4, pass: false },
      { id: "c", litInBoth: false, edgeDeltaPx: null, pass: false },
    ],
  );
  assert.deepEqual(compared[1].edges, { x0: 4, y0: 0, x1: 4, y1: 0 });
  assert.throws(() => comparePlacements(reference, subject, { barPx: -1 }));
});

test("the grid's cells tile the viewport row by row and the windows stay inside them", () => {
  const cells = placementCells(
    { width: 1280, height: 720 },
    { columns: 8, rows: 4 },
    31,
  );
  assert.equal(cells.length, 31);
  assert.deepEqual(cells[0].centre, { x: 80, y: 90 });
  assert.deepEqual(cells[9].centre, { x: 240, y: 270 });
  assert.deepEqual(cells[30].bounds, { x0: 960, y0: 540, x1: 1120, y1: 720 });
  const windows = placementWindows(cells, 2, 2);
  assert.deepEqual(windows[0], { x0: 2, y0: 2, x1: 318, y1: 358 });
  assert.throws(
    () =>
      placementCells({ width: 1280, height: 720 }, { columns: 8, rows: 4 }, 33),
    RangeError,
  );
});

test("every sprite of the rig stays inside its cell with every input it sets", () => {
  // Pixels per metre at the anchor: a 60 degree horizontal field of view over
  // the viewport's width, at `anchorDistance`.
  const focal = RIG.viewport.width / 2 / Math.tan(Math.PI / 6);
  const perMetre = focal / RIG.dials.anchorDistance;
  const ORIGIN_X = { LEFT: 0, CENTER: -0.5, RIGHT: -1 };
  const ORIGIN_Y = { TOP: 0, CENTER: -0.5, BASELINE: -1, BOTTOM: -1 };
  // A label's "Ag" in bold 24 px monospace, with room for its background.
  const LABEL = { width: 48, height: 40 };
  const sprites = placementSprites();
  assert.equal(sprites.length, 31);
  assert.equal(new Set(sprites.map(({ id }) => id)).size, 31);
  for (const { id, sprite, cell } of sprites) {
    const halfCellX = (cell.bounds.x1 - cell.bounds.x0) / 2 - 2;
    const halfCellY = (cell.bounds.y1 - cell.bounds.y0) / 2 - 2;
    const scale = sprite.scale ?? 1;
    const size =
      sprite.kind === "label"
        ? LABEL
        : sprite.sizeInMeters
          ? {
              width: sprite.width * perMetre,
              height: sprite.height * perMetre,
            }
          : {
              width: sprite.width ?? RIG.dials.image.width,
              height: sprite.height ?? RIG.dials.image.height,
            };
    const w = size.width * scale;
    const h = size.height * scale;
    const left = ORIGIN_X[sprite.horizontalOrigin] * w;
    const top = ORIGIN_Y[sprite.verticalOrigin] * h;
    const corners = [
      [left, top],
      [left + w, top],
      [left, top + h],
      [left + w, top + h],
    ].map(([x, y]) => {
      const r = sprite.rotation ?? 0;
      return [
        x * Math.cos(r) - y * Math.sin(r),
        x * Math.sin(r) + y * Math.cos(r),
      ];
    });
    const [px, py] = sprite.pixelOffset ?? [0, 0];
    const [ex, ey] = sprite.eyeOffset ?? [0, 0, 0];
    for (const [x, y] of corners) {
      const sx = x + px + ex * perMetre;
      const sy = y + py - ey * perMetre;
      assert.ok(
        Math.abs(sx) < halfCellX && Math.abs(sy) < halfCellY,
        `${id}: a corner lands ${sx.toFixed(1)}, ${sy.toFixed(1)} px from the anchor, outside its ${2 * halfCellX} x ${2 * halfCellY} px window`,
      );
    }
  }
  assert.equal(
    spriteId(RIG.dials.sprites[12], 12),
    "12-billboard-LEFT-BOTTOM+pixelOffset",
  );
});

test("a run passes with every sprite in the bar and a clean WebGPU gate, and fails otherwise", () => {
  const placements = (shiftX) => [
    {
      id: "s",
      lit: true,
      area: 10,
      bbox: { x0: 10 + shiftX, y0: 10, x1: 20 + shiftX, y1: 15 },
      centroid: { x: 15 + shiftX, y: 12.5 },
    },
  ];
  const clean = { uncaptured: [], scoped: [], deviceLost: null };
  const pass = judgePlacementRun({
    run: 1,
    webgl: { placements: placements(0), gate: clean },
    webgpu: { placements: placements(PLACEMENT_BAR_PX), gate: clean },
  });
  assert.deepEqual(
    pass.verdicts.map(({ id, pass: ok }) => [id, ok]),
    [
      ["placement-sprites-lit-run1", true],
      ["placement-within-bar-run1", true],
      ["placement-webgpu-no-error-run1", true],
    ],
  );
  const shifted = judgePlacementRun({
    run: 1,
    webgl: { placements: placements(0), gate: clean },
    webgpu: { placements: placements(PLACEMENT_BAR_PX + 1), gate: clean },
  });
  assert.equal(shifted.verdicts[1].pass, false);
  const scoped = judgePlacementRun({
    run: 1,
    webgl: { placements: placements(0), gate: clean },
    webgpu: {
      placements: placements(0),
      gate: { ...clean, scoped: ["console.error: GPUValidationError"] },
    },
  });
  assert.equal(scoped.verdicts[2].pass, false);
  const alone = judgePlacementRun({
    run: 2,
    webgpu: { placements: placements(0), gate: clean },
  });
  assert.equal(alone.comparison, null);
  assert.equal(alone.verdicts[0].notRun, true);
  assert.equal(alone.verdicts[0].pass, false);
});
