#!/usr/bin/env node
// Probe: billboard and label placement, WebGL against WebGPU, on the shared
// runtime.
// @purpose Placement parity for billboards and labels on the shared runtime: the rig billboard-label-placement-grid (every horizontal x vertical origin for billboards and labels, plus pixel offset, eye offset, size in metres, rotation, a non-uniform scale and a label background, one sprite per grid cell) captured on both renderers, each sprite's lit box read in its own cell, and every box edge compared WebGL vs WebGPU against a 3-pixel bar, with the WebGPU error gate.
// @status ACTIVE
// @runtime lib/probe-runtime.mjs
//
// WHAT IT MEASURES. Each sprite sits alone in a grid cell over black, anchored
// at the cell's centre on both renderers (`lib/billboard-placement-scene.mjs`).
// `lib/metrics/sprite-placement.mjs` reads the box of the lit pixels in each
// cell; the comparison is the largest difference of the four box edges, per
// sprite, WebGPU minus WebGL, in device pixels.
//
// THE PASS BAR, 3 device pixels on every edge of every sprite. The
// differences a correct placement can still show: WebGL packs a glyph's
// translate and a billboard's image size with fixed precision and WebGPU
// packs floats (under half a pixel on an edge); the lit test can take or
// leave an anti-aliased edge pixel on either side (one pixel); a label
// glyph's signed-distance edge is thresholded by two shaders (up to one pixel
// more). That is at most 2.5 pixels. The
// smallest placement fault this grid shows is half the shortest sprite
// dimension, 8 pixels for an origin applied as centre on the 16-pixel-tall
// image (a pixel offset with its sign flipped moves 24 pixels, a label glyph
// centred on its anchor about 6), so 3 pixels passes every correct placement
// and fails every fault the grid exercises.
//
// VERDICTS, per run: every sprite is lit on both renderers; every sprite is
// within the bar; WebGPU raised no uncaptured or scoped error and kept its
// device. A run without both renderers leaves the comparison NOT RUN.
//
// THE LABEL BACKGROUND, per renderer: the label with a background draws its
// glyphs over the background. Its box is the background rectangle whether the
// glyphs are on top or hidden, so the box bar cannot see a hidden glyph;
// `lib/metrics/glyph-in-background.mjs` counts the fill-coloured (white)
// pixels inside the background-coloured (grey) rectangle, and the verdict
// `placement-label-glyphs-visible-<renderer>-run<n>` needs both colours
// present. Glyphs hidden under the background fail it; glyphs drawn over it
// pass.
//
// The probe declares cells; the browser, the origin, the served-build
// preflight, the Edge slot, the deadline and the receipt belong to the runtime.

import fs from "node:fs";
import process from "node:process";

import { attachPageDiagnostics } from "../lib/attach-page-diagnostics.mjs";
import { decodePng } from "../lib/png-decode.mjs";
import {
  armWebGPUDevices,
  attachConsoleErrorGate,
  collectGateErrors,
  errorGateInit,
} from "../lib/webgpu-error-gate.mjs";
import {
  pageBuildPlacementGrid,
  placementCells,
  placementWindows,
  spriteId,
} from "./lib/billboard-placement-scene.mjs";
import { captureUrlFor } from "./lib/capture.mjs";
import {
  glyphInBackground,
  judgeGlyphsInBackground,
} from "./lib/metrics/glyph-in-background.mjs";
import {
  comparePlacements,
  spritePlacements,
} from "./lib/metrics/sprite-placement.mjs";
import {
  ProbeRefusal,
  SCENE_FRAME_DRIVER_GLOBAL,
  captureElement,
  installSceneFrameDriver,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import RIG from "./rigs/billboard-label-placement-grid.mjs";

/** The largest edge difference that passes, in device pixels. */
export const PLACEMENT_BAR_PX = 3;

/** Device pixels taken off each side of a cell before it is read. */
export const WINDOW_INSET_PX = 2;

const CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";
const CANVAS_SELECTOR = ".cesium-widget canvas";
const MAX_FRAMES = 600;
const NAVIGATION_BUDGET_MS = 120_000;
const STEPS_BUDGET_MS = 90_000;
const READBACK_BUDGET_MS = 30_000;
const CELL_BUDGET_MS =
  NAVIGATION_BUDGET_MS + STEPS_BUDGET_MS + READBACK_BUDGET_MS;

/**
 * The renderers a run takes: the rig's, narrowed by the runtime's list.
 *
 * @param {{renderers?: string[]}} options
 * @returns {string[]}
 */
export function planPlacementRenderers({ renderers } = {}) {
  return RIG.renderers.filter(
    (renderer) => !Array.isArray(renderers) || renderers.includes(renderer),
  );
}

/** The sprites of the rig with their ids and their cells, in cell order. */
export function placementSprites() {
  const cells = placementCells(
    RIG.viewport,
    RIG.dials.grid,
    RIG.dials.sprites.length,
  );
  return RIG.dials.sprites.map((sprite, index) => ({
    id: spriteId(sprite, index),
    sprite,
    cell: cells[index],
  }));
}

/**
 * Judge one run from each renderer's placements and the WebGPU gate. Pure.
 *
 * @param {{run: number, webgl?: object, webgpu?: object}} input Each
 *   renderer's `{placements, gate}` when it was captured.
 * @param {number} [barPx]
 * @returns {{comparison: Array<object>|null, verdicts: Array<{id: string,
 *   claim: string, pass: boolean, notRun?: boolean, detail: object}>}}
 */
export function judgePlacementRun(
  { run, webgl, webgpu },
  barPx = PLACEMENT_BAR_PX,
) {
  const verdicts = [];
  let comparison = null;
  if (webgl && webgpu) {
    comparison = comparePlacements(webgl.placements, webgpu.placements, {
      barPx,
    });
    const unlit = comparison.filter((entry) => !entry.litInBoth);
    verdicts.push({
      id: `placement-sprites-lit-run${run}`,
      claim: `${comparison.length - unlit.length} of ${comparison.length} sprites lit on both renderers`,
      pass: unlit.length === 0,
      detail: { unlit: unlit.map((entry) => entry.id) },
    });
    const outside = comparison.filter(
      (entry) => entry.litInBoth && !entry.pass,
    );
    const worst = comparison.reduce(
      (most, entry) => Math.max(most, entry.edgeDeltaPx ?? 0),
      0,
    );
    verdicts.push({
      id: `placement-within-bar-run${run}`,
      claim: `largest box-edge difference WebGPU vs WebGL ${worst} px (bar ${barPx} px); ${outside.length} sprite(s) outside`,
      pass: unlit.length === 0 && outside.length === 0,
      detail: {
        barPx,
        outside: outside.map(({ id, edges, edgeDeltaPx }) => ({
          id,
          edges,
          edgeDeltaPx,
        })),
      },
    });
  } else {
    verdicts.push({
      id: `placement-within-bar-run${run}`,
      claim: "the comparison needs both renderers in the run",
      pass: false,
      notRun: true,
      detail: { webgl: Boolean(webgl), webgpu: Boolean(webgpu) },
    });
  }
  for (const [renderer, captured] of [
    ["webgl", webgl],
    ["webgpu", webgpu],
  ]) {
    if (captured && Object.hasOwn(captured, "labelBackground")) {
      verdicts.push({
        id: `placement-label-glyphs-visible-${renderer}-run${run}`,
        ...judgeGlyphsInBackground(captured.labelBackground),
      });
    }
  }
  if (webgpu) {
    const { uncaptured, scoped, deviceLost } = webgpu.gate;
    verdicts.push({
      id: `placement-webgpu-no-error-run${run}`,
      claim: `WebGPU: ${uncaptured.length} uncaptured and ${scoped.length} scoped errors, device ${deviceLost ? "lost" : "kept"}`,
      pass: uncaptured.length === 0 && scoped.length === 0 && !deviceLost,
      detail: {
        uncaptured: uncaptured.slice(0, 5),
        scoped: scoped.slice(0, 5),
        deviceLost: deviceLost ?? null,
      },
    });
  }
  return { comparison, verdicts };
}

/** The grid on one renderer: load, strip, build, settle, capture, read. */
async function capturePlacementCell({
  browser,
  origin,
  renderer,
  run,
  outputDirectory,
  captures,
}) {
  const context = await browser.newContext({ viewport: { ...RIG.viewport } });
  try {
    const page = await context.newPage();
    const diagnostics = attachPageDiagnostics(page);
    const scopedFaults = attachConsoleErrorGate(page);
    try {
      await page.addInitScript(errorGateInit);
      const url = new URL(captureUrlFor({ rig: RIG, origin }));
      url.searchParams.set("renderer", renderer);
      await page.goto(url.href, {
        waitUntil: "networkidle",
        timeout: NAVIGATION_BUDGET_MS,
      });
      await page.waitForFunction(() => !!globalThis.viewer, null, {
        timeout: NAVIGATION_BUDGET_MS,
      });
      await armWebGPUDevices(page);
      const widgets = await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`);
      if (!Array.isArray(widgets?.leftovers) || widgets.leftovers.length > 0) {
        throw new ProbeRefusal(
          "capture-chrome-over-canvas",
          `placement on ${renderer}: the viewer chrome strip left ${JSON.stringify(widgets?.leftovers ?? null)} over the scene canvas`,
          { widgets: widgets ?? null },
        );
      }
      await installSceneFrameDriver(page);
      const sprites = placementSprites();
      const grid = await page.evaluate(pageBuildPlacementGrid, {
        moduleUrl: CESIUM_MODULE_URL,
        camera: RIG.camera,
        centres: sprites.map(({ cell }) => cell.centre),
        anchorDistance: RIG.dials.anchorDistance,
        sprites: RIG.dials.sprites,
        image: RIG.dials.image,
        font: RIG.dials.font,
        text: RIG.dials.text,
        settleFrames: RIG.readiness.frames,
        maxFrames: MAX_FRAMES,
        deadlineMs: STEPS_BUDGET_MS,
        driverGlobal: SCENE_FRAME_DRIVER_GLOBAL,
      });
      if (!grid.completed || grid.stillLoading > 0) {
        throw new ProbeRefusal(
          "placement-grid-not-settled",
          `placement on ${renderer}: the grid ended "${grid.outcome}" after ${grid.frames} frames with ${grid.stillLoading} billboard(s) still loading`,
          {
            outcome: grid.outcome,
            frames: grid.frames,
            stillLoading: grid.stillLoading,
          },
        );
      }
      const shot = await captureElement({
        page,
        selector: CANVAS_SELECTOR,
        name: `placement-${renderer}-run${run}`,
        outputDirectory,
        captures,
      });
      const image = decodePng(shot.buffer);
      const scale = image.width / RIG.viewport.width;
      const windows = placementWindows(
        sprites.map(({ cell }) => cell),
        scale,
        WINDOW_INSET_PX,
      );
      const placements = spritePlacements(
        image,
        sprites.map(({ id }, index) => ({ id, window: windows[index] })),
      );
      const backgroundIndex = sprites.findIndex(
        ({ sprite }) => sprite.showBackground === true,
      );
      const labelBackground =
        backgroundIndex === -1
          ? null
          : glyphInBackground(image, windows[backgroundIndex]);
      const anchorErrorPx = grid.anchors.reduce((most, anchor, index) => {
        const centre = sprites[index].cell.centre;
        return anchor
          ? Math.max(most, Math.hypot(anchor.x - centre.x, anchor.y - centre.y))
          : Infinity;
      }, 0);
      const gateState = await collectGateErrors(page);
      return {
        renderer,
        placements,
        labelBackground,
        gate: {
          uncaptured: gateState.errors,
          scoped: scopedFaults.slice(),
          deviceLost: gateState.deviceLost,
        },
        record: {
          run,
          rig: RIG.id,
          renderer,
          frames: grid.frames,
          loadedOnFrame: grid.loadedOnFrame,
          drawingBuffer: grid.drawingBuffer,
          anchorErrorPx,
          capture: {
            name: shot.name,
            sha256: shot.sha256,
            width: image.width,
            height: image.height,
            liveness: shot.liveness,
          },
          frameScale: scale,
          placements,
          labelBackground,
          uncapturedErrors: {
            count: gateState.errors.length,
            first: gateState.errors.slice(0, 5),
          },
          scopedFaults: {
            count: scopedFaults.length,
            first: scopedFaults.slice(0, 5),
          },
          deviceLost: gateState.deviceLost,
          pageErrors: diagnostics.errors.map(({ text }) => text).slice(0, 5),
        },
      };
    } finally {
      diagnostics.detach();
    }
  } finally {
    await context.close();
  }
}

export const descriptor = {
  name: "billboard-placement",
  title:
    "Billboard and label placement - every origin plus pixel offset, eye offset, size in metres, rotation, a non-uniform scale and a label background, WebGL vs WebGPU",
  outputSubdirectory: "billboard-placement",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  args: { extraOptions: [] },
  workBudgetMs: (options) =>
    Math.max(1, planPlacementRenderers(options).length) * CELL_BUDGET_MS,
  async cells({ browser, run, options, origin, outputDirectory, captures }) {
    fs.mkdirSync(outputDirectory, { recursive: true });
    const byRenderer = {};
    for (const renderer of planPlacementRenderers(options)) {
      console.log(`[probe-billboard-placement] ${renderer} (run ${run})`);
      byRenderer[renderer] = await capturePlacementCell({
        browser,
        origin,
        renderer,
        run,
        outputDirectory,
        captures,
      });
    }
    const judged = judgePlacementRun({
      run,
      webgl: byRenderer.webgl,
      webgpu: byRenderer.webgpu,
    });
    return [
      {
        run,
        captures: Object.values(byRenderer).map((cell) => cell.record),
        comparison: judged.comparison,
        verdicts: judged.verdicts,
      },
    ];
  },
  verdicts(cells) {
    return cells.flatMap((cell) => cell.verdicts);
  },
  receipt(cells) {
    for (const cell of cells) {
      for (const entry of cell.comparison ?? []) {
        console.log(
          `  run${cell.run} ${entry.id}: ${entry.litInBoth ? `edges ${JSON.stringify(entry.edges)} max ${entry.edgeDeltaPx} px` : "not lit on both"}${entry.pass ? "" : "  <-- outside"}`,
        );
      }
    }
    return { barPx: PLACEMENT_BAR_PX, cells };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
