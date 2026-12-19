#!/usr/bin/env node
// Probe-ssr-water - Slice 5c-B Batch 132 SSR verification scene, from rigs.
// @purpose SSR verification scene from eight rigs on the shared runtime: a lit lake polygon with a bright extruded wall behind it, enableSSR x deferredLighting, plus the G-buffer normal overlay of the SSR-on cell; the reflection must appear when SSR is on, the deferredLighting toggle must be a no-op for SSR, and the lake must write a G-buffer normal of its own (the overlay's lake region differs from the open ground's and varies), with the stage's own SSR state read into each cell; plus, staged alone with `--cells hdr`, three cells of that scene with HDR, unified linear HDR and aerial perspective on and the clouds pinned off (F, its SSR-off control G and its aerial-perspective-off control H), each page holding the Viewer's render loop so the stage finds frame 0 or the cell refuses, whose F-against-G and F-against-H liveness are verdicts that must read above zero before the three are compared exactly against another build's HDR run (`--base-report`, refused before any page when its frames cannot serve); the summary names why each verdict that did not pass did not.
// @status ACTIVE
// @runtime lib/probe-runtime.mjs
//
// The four colour cells (A-D) are the `ssr-water-lake-wall-ssr-*-deferred-*`
// rigs, identical except for `enableSSR` and `deferredLighting`. Each cell
// is staged through
// `lib/landing-cell-stage.mjs` (clock, camera, offline ellipsoid + Natural
// Earth II, globe lighting, the SSR scene dials, each read back) and
// `lib/polygon-primitive-scene.mjs` (the rig's `polygons`: the low-roughness
// lit "lake" and the tall "wall"). At the rig's low-angle camera, SSR should
// show the wall reflected in the lake.
//
// THE HDR CELLS (`--cells hdr`, staged alone; the default run, `--cells
// matrix`, is cells A-E as before). Cells F, G and H put cell C's scene
// through the pre-tonemap HDR path (`ssr-water-lake-wall-ap-unified-hdr`,
// `-ssr-off`, `-ap-off`): highDynamicRange, unifiedLinearHdr and
// aerialPerspective on and cloudsEnabled false, with SSR off in G and aerial
// perspective off in H. The lake's wave phase is the scene's frame number, so
// each HDR page holds the Viewer's render loop from the moment the page
// assigns `window.viewer` (`lib/landing-init-scripts.mjs`), a cell whose stage
// finds a frame number other than 0 refuses (`frame-not-pinned`), and each
// cell records its frame number at capture. The verdicts: one frame number on
// all three cells (`hdr-frames-pinned`); F against G (`hdr-ssr-liveness`) and
// F against H (`hdr-ap-liveness`) must each move a pixel past main's
// channel-sum rule, a FAIL of the leg's precondition when either reads 0.
// Given another build's HDR receipt (`--base-report`, from its own
// `--output`), `hdr-identity` compares each cell with its namesake there,
// every channel of every pixel, and is NOT RUN until both runs are live and on
// the same frame numbers. A cell whose rig pins a cloud dial has the cloud
// probe harness on its page, through which the stage pins the clouds and reads
// them back; cells A-E pin none, so their pages carry the error gate alone.
// The HDR cells' table, readings, base-report reader and verdicts live in
// `lib/ssr-water-hdr-cells.mjs`.
//
// The diff is main's: per pixel |dR| + |dG| + |dB|, mismatched above 30. The
// pass bands are NEW (main printed its diffs and judged nothing) and the scene
// moved (polygons 240 m over a flat ellipsoid instead of on streamed terrain,
// canvas element capture instead of a page screenshot), so the first Edge
// capture registers them.
//
// Expected if SSR is firing:
//   - A (SSR off) vs B (SSR on): a visible reflection on the lake, measurable
//     mismatch (>= 1 %).
//   - B (SSR on, deferred off) vs C (SSR on, deferred on): since Batch 122 both
//     read the same G-buffer view, so the difference stays within noise.
//
// The frames are read only through the runtime's element capture; nothing in
// the page reads the live canvas.
//
// The receipt also writes `capture-manifest.json` and its images beside the
// report (`lib/water-capture-manifest.mjs`) so `contact-sheet.mjs --manifest`
// can sheet the run: one entry per cell on its own rig. The manifest is
// written without a base report (cells A-D are compared with each other inside
// the run, and the HDR cells' base run is read by the verdicts), so every
// BEFORE cell reads UNMEASURED.
//
// WHAT THE ENGAGEMENT VERDICT MEASURES, AND WHAT THE WATER BATCH CLAIMS. The
// `ssr-engagement` verdict measures "SSR changes a pixel" (A vs B). On the
// WebGPU SSR stage of main that never happens on this rig: the stage runs on
// the view's G-buffer and writes its input colour back on every pixel, with the
// march widened tenfold and with a single-sample target alike (a defect of the
// stage, not of the water batch). The water batch's own property is that the lit
// lake WRITES a G-buffer normal of its own, which SSR samples, and that is what
// cell E reads: the same scene as cell B with the scene's G-buffer normal
// overlay on, and the verdict `lake-gbuffer-normal` compares the lake's region
// with an open-ground region (a lake that writes no normal shows the ground's
// normal under it, flat). Both verdicts use bands no Edge capture has
// registered, so both say `provisional: true`; the measured values are recorded
// beside them for the seat to register. After every capture the page's own SSR
// state (`lib/ssr-state-reader.mjs`: did the stage build its pipeline, which
// normal its bind groups carry) is recorded in the cell as `ssrState`.
// The probe is WebGPU-only (Scene.enableSSR has no effect on WebGL): a page that
// ran on another renderer refuses (`renderer-mismatch`).

import fs from "node:fs";

import { attachPageDiagnostics } from "../lib/attach-page-diagnostics.mjs";
import { decodePng, readPng } from "../lib/png-decode.mjs";
import {
  armWebGPUDevices,
  collectGateErrors,
  errorGateInit,
} from "../lib/webgpu-error-gate.mjs";
import { captureUrlFor } from "./lib/capture.mjs";
import { installCloudProbeHarness } from "./lib/cloud-probe-harness.mjs";
import {
  landingStagePayload,
  refuseRendererMismatch,
  stageLandingCell,
} from "./lib/landing-cell-stage.mjs";
import { RENDER_LOOP_HOLD_INIT_SOURCE } from "./lib/landing-init-scripts.mjs";
import {
  decideSurfaceGBufferNormal,
  measureGBufferNormalOverlay,
} from "./lib/metrics/gbuffer-normal-overlay.mjs";
import { buildPerformanceViewerUrl } from "./lib/performance-viewer-url.mjs";
import { stagePolygonScene } from "./lib/polygon-primitive-scene.mjs";
import { ProbeUsageError } from "./lib/probe-runtime-args.mjs";
import {
  ProbeRefusal,
  buildMarkdownSummary,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { verdictResultLabel } from "./lib/probe-refusal.mjs";
import { loadRigs, rigById } from "./lib/rig-registry.mjs";
import { pageReadSsrState } from "./lib/ssr-state-reader.mjs";
import {
  SSR_WATER_HDR_BANDS,
  SSR_WATER_HDR_CELLS,
  readSsrHdrBase,
  refuseUnpinnedFrame,
  ssrHdrVerdicts,
  summarizeSsrHdrCells,
} from "./lib/ssr-water-hdr-cells.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import {
  ssrWaterManifestPages,
  writeWaterProbeManifest,
} from "./lib/water-capture-manifest.mjs";

/**
 * The pass bands. NEW with the move onto the runtime (main's probe printed its
 * diffs and judged nothing); unmeasured on this scene, so the first Edge
 * capture registers them. `mismatchChannelSum` is main's per-pixel rule, kept
 * exactly: a pixel is mismatched when |dR| + |dG| + |dB| > 30.
 */
export const SSR_WATER_BANDS = Object.freeze({
  minEngagementDiffPct: 1.0,
  maxDeferredGateDiffPct: 0.5,
  mismatchChannelSum: 30,
  // The overlay verdict's two bounds (cell E, `lake-gbuffer-normal`): the lake
  // region's mean colour is at least this far (largest channel difference, in
  // 0-255 levels) from the open ground's, and the lake region's mean
  // horizontal neighbour delta (mean channel difference of adjacent pixels) is
  // at least the second. Proposed from the two banked Edge arms of the water
  // job (main: lake = ground 128,232,55, distance 0, variation 0; the patched
  // build: distance 109.4, variation 0.0763 and 0.0753 on two sittings):
  // the bounds sit between them, and the seat registers them.
  minOverlayChannelDistance: 16,
  minOverlayLakeVariation: 0.02,
});

/** What a verdict that uses a band no Edge capture has registered says of it. */
export const SSR_WATER_PROVISIONAL_BAND =
  "provisional: no Edge capture has registered this band; the measured value is recorded and the seat registers the band afterwards";

/**
 * The two regions of cell E's overlay frame, in pixels of the rig's 1280x720
 * viewport. Derived from the rig geometry (camera 400 m up at 40.4356 N,
 * pitch -15 deg, a 60 degree horizontal field of view; the lake at 240 m from
 * 389 m to 722 m north of the camera and 254 m either side; the wall behind it)
 * and checked against it in `ssr-gbuffer-overlay.spec.mjs` and against the
 * banked overlay frames. The lake spans rows 312 to 503 (it is wholly wider
 * than the region at every row of it); the region sits inside it. The ground
 * region is below the lake's near edge, where the ray reaches the globe before
 * the lake's plane (its rows 580 and below see the globe at 325 m or less from
 * the camera, in front of the lake's 389 m near edge).
 */
export const SSR_WATER_OVERLAY_REGIONS = Object.freeze({
  surface: Object.freeze({ x0: 400, y0: 350, x1: 880, y1: 470 }),
  ground: Object.freeze({ x0: 400, y0: 580, x1: 880, y1: 700 }),
});

/** The settle: at least the rig's readiness frames, until the globe's tiles
 * are loaded (at most `maxFrames`), then `tailFrames` more. */
export const SSR_WATER_SETTLE = Object.freeze({
  maxFrames: 1500,
  tailFrames: 60,
});

/** The 2x2 matrix, one rig per cell. */
export const SSR_WATER_CELLS = Object.freeze([
  Object.freeze({
    label: "a-ssr-off-def-off",
    rig: "ssr-water-lake-wall-ssr-off-deferred-off",
  }),
  Object.freeze({
    label: "b-ssr-on-def-off",
    rig: "ssr-water-lake-wall-ssr-on-deferred-off",
  }),
  Object.freeze({
    label: "c-ssr-on-def-on",
    rig: "ssr-water-lake-wall-ssr-on-deferred-on",
  }),
  Object.freeze({
    label: "d-ssr-off-def-on",
    rig: "ssr-water-lake-wall-ssr-off-deferred-on",
  }),
  // Cell E: cell B with the G-buffer normal overlay on; read by the
  // `lake-gbuffer-normal` verdict (does the lake write the normal SSR reads?).
  Object.freeze({
    label: "e-ssr-on-gbuffer-normals",
    rig: "ssr-water-lake-wall-ssr-on-gbuffer-normals",
  }),
]);

/**
 * The cell sets `--cells` names; `matrix` (cells A-E) is the default and
 * `hdr` stages cells F-H alone (`lib/ssr-water-hdr-cells.mjs`).
 */
export const SSR_WATER_CELL_SETS = Object.freeze({
  matrix: SSR_WATER_CELLS,
  hdr: SSR_WATER_HDR_CELLS,
});

/**
 * The cells a run stages: the set `--cells` names, `matrix` without it.
 *
 * @param {{cellSet?: string}} [options] The parsed options.
 * @returns {ReadonlyArray<object>}
 * @throws {ProbeUsageError} An unknown set (exit 2).
 */
export function ssrWaterCellSet(options = {}) {
  const name = options?.cellSet ?? "matrix";
  if (!Object.hasOwn(SSR_WATER_CELL_SETS, name)) {
    throw new ProbeUsageError(
      `--cells must be one of ${Object.keys(SSR_WATER_CELL_SETS).join(", ")} (got "${name}")`,
    );
  }
  return SSR_WATER_CELL_SETS[name];
}

const CANVAS_SELECTOR = "#cesiumContainer canvas";
const NAVIGATION_BUDGET_MS = 60_000;
const CELL_BUDGET_MS = 90_000;

export function readCenterPixel(image) {
  const cx = Math.floor(image.width / 2);
  const cy = Math.floor(image.height / 2);
  const idx = (cy * image.width + cx) * 4;
  return {
    r: image.data[idx],
    g: image.data[idx + 1],
    b: image.data[idx + 2],
    a: image.data[idx + 3],
  };
}

/**
 * Main's SSR diff, kept exactly: per pixel d = |dR| + |dG| + |dB|; a pixel is
 * mismatched when d > `channelSum`; meanDelta is the mean d over all pixels.
 */
export function compareSsrImages(
  imageA,
  imageB,
  channelSum = SSR_WATER_BANDS.mismatchChannelSum,
) {
  if (imageA.width !== imageB.width || imageA.height !== imageB.height) {
    throw new Error(
      `image size mismatch: ${imageA.width}x${imageA.height} vs ${imageB.width}x${imageB.height}`,
    );
  }
  const totalPixels = imageA.width * imageA.height;
  let mismatched = 0;
  let deltaSum = 0;
  for (let i = 0; i < imageA.data.length; i += 4) {
    const d =
      Math.abs(imageA.data[i] - imageB.data[i]) +
      Math.abs(imageA.data[i + 1] - imageB.data[i + 1]) +
      Math.abs(imageA.data[i + 2] - imageB.data[i + 2]);
    deltaSum += d;
    if (d > channelSum) {
      mismatched += 1;
    }
  }
  return {
    mismatchPct: Number(((100 * mismatched) / totalPixels).toFixed(4)),
    meanDelta: Number((deltaSum / totalPixels).toFixed(4)),
    changedPx: mismatched,
    totalPixels,
  };
}

/**
 * Load the five captures, diff the colour cells and measure the overlay cell's
 * lake and ground regions. A cell that produced no capture is a run that did
 * not measure: a refusal naming it.
 */
export function summarizeSsrWaterCells(
  cells,
  loadImage = readPng,
  channelSum = SSR_WATER_BANDS.mismatchChannelSum,
  regions = SSR_WATER_OVERLAY_REGIONS,
) {
  const byLabel = new Map(cells.map((cell) => [cell.label, cell]));
  const missing = SSR_WATER_CELLS.map(({ label }) => label).filter(
    (label) => !byLabel.get(label)?.capture?.path,
  );
  if (missing.length > 0) {
    throw new ProbeRefusal(
      "ssr-water-captures-missing",
      `the SSR water cells did not produce ${missing.join(", ")}`,
      { missing },
    );
  }
  const image = (label) => loadImage(byLabel.get(label).capture.path);
  const imgA = image("a-ssr-off-def-off");
  const imgB = image("b-ssr-on-def-off");
  const imgC = image("c-ssr-on-def-on");
  const imgD = image("d-ssr-off-def-on");
  const imgE = image("e-ssr-on-gbuffer-normals");
  // The regions are pixels of the rig's viewport: a frame of another size is
  // not the frame they were derived on, and measuring it would read the wrong
  // pixels (a refusal, not a measured red).
  let overlay;
  try {
    overlay = measureGBufferNormalOverlay(imgE, regions);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new ProbeRefusal(
        "ssr-water-overlay-region-outside-frame",
        `the overlay regions do not fit cell E's ${imgE.width}x${imgE.height} frame: ${error.message}`,
        { width: imgE.width, height: imgE.height, regions },
      );
    }
    throw error;
  }
  return {
    diffs: {
      ssrEngagement: compareSsrImages(imgA, imgB, channelSum),
      deferredGate: compareSsrImages(imgB, imgC, channelSum),
      offDeferredParity: compareSsrImages(imgA, imgD, channelSum),
      // Cell E's frame against cell B's: the overlay replaces the colour, so
      // equal frames mean the overlay was not shown (a reading; the verdict
      // below is NOT RUN then).
      gbufferOverlayVsB: compareSsrImages(imgB, imgE, channelSum),
    },
    overlay,
  };
}

/**
 * Refuse a cell whose stage did not apply every dial its rig declares, or
 * did not add every polygon: the scene the verdicts assume was not built.
 */
export function refuseUnbuiltScene(label, rig, staged, polygons) {
  const notApplied = staged?.notApplied ?? ["(no stage record)"];
  const wanted = (rig.polygons ?? []).map((polygon) => polygon.id);
  const added = polygons?.added ?? [];
  const absent = wanted.filter((id) => !added.includes(id));
  if (notApplied.length > 0 || absent.length > 0) {
    throw new ProbeRefusal(
      "rig-scene-not-built",
      `${label}: rig ${rig.id} not built (dials not applied: ${notApplied.join(", ") || "none"}; polygons absent: ${absent.join(", ") || "none"})`,
      {
        label,
        rigId: rig.id,
        notApplied,
        absent,
        reasons: Object.fromEntries(
          notApplied.map((key) => [key, staged?.dials?.[key]?.reason ?? null]),
        ),
      },
    );
  }
}

/**
 * The verdicts. A cell whose WebGPU error gate armed no device could not have
 * seen a device error, so the run refuses rather than reporting it green.
 */
export function ssrWaterVerdicts(cells, summary, bands = SSR_WATER_BANDS) {
  const unarmedCell = cells.find(
    (cell) => (cell.gate?.armedDevices ?? 0) === 0,
  );
  if (unarmedCell) {
    throw new ProbeRefusal(
      "error-gate-unarmed",
      `${unarmedCell.label}: the WebGPU error gate armed 0 devices`,
      { label: unarmedCell.label },
    );
  }
  const verdicts = [];
  const faultCells = cells.filter(
    (cell) =>
      cell.gate?.deviceLost ||
      (cell.gate?.errorCount ?? 0) > 0 ||
      (cell.gate?.pageErrorCount ?? 0) > 0,
  );
  verdicts.push(
    faultCells.length > 0
      ? {
          id: "device-and-page-errors",
          pass: false,
          detail: faultCells
            .map(
              (cell) =>
                `${cell.label}: gpuErrors=${cell.gate.errorCount} pageErrors=${cell.gate.pageErrorCount} deviceLost=${Boolean(cell.gate.deviceLost)}`,
            )
            .join("; "),
        }
      : {
          id: "device-and-page-errors",
          pass: true,
          detail: `${cells.length} WebGPU SSR cells completed with 0 device/page errors`,
        },
  );

  // An HDR run (`--cells hdr`) reads its own verdicts after the gate's.
  if (summary.cellSet === "hdr") {
    verdicts.push(...ssrHdrVerdicts(summary));
    return verdicts;
  }

  const { ssrEngagement, deferredGate } = summary.diffs;
  verdicts.push({
    id: "ssr-engagement",
    provisional: true,
    provisionalBand: SSR_WATER_PROVISIONAL_BAND,
    pass: ssrEngagement.mismatchPct >= bands.minEngagementDiffPct,
    measured: ssrEngagement.mismatchPct,
    bound: bands.minEngagementDiffPct,
    detail: `A vs B mismatch=${ssrEngagement.mismatchPct}% >= ${bands.minEngagementDiffPct}% (meanDelta=${ssrEngagement.meanDelta})`,
  });

  // The water batch's own property: the lit lake writes a G-buffer normal. Read
  // on cell E's overlay frame; NOT RUN (never a pass) when that frame equals
  // cell B's colour frame, because then the overlay was not shown.
  const { gbufferOverlayVsB } = summary.diffs;
  if (gbufferOverlayVsB.changedPx === 0) {
    verdicts.push({
      id: "lake-gbuffer-normal",
      provisional: true,
      provisionalBand: SSR_WATER_PROVISIONAL_BAND,
      pass: false,
      notRun: true,
      reason:
        "the overlay frame (cell E) equals the colour frame (cell B): the G-buffer normal overlay was not shown",
      detail: `E vs B changedPx=${gbufferOverlayVsB.changedPx} of ${gbufferOverlayVsB.totalPixels}`,
    });
  } else {
    const decision = decideSurfaceGBufferNormal(summary.overlay, {
      minChannelDistance: bands.minOverlayChannelDistance,
      minSurfaceVariation: bands.minOverlayLakeVariation,
    });
    verdicts.push({
      id: "lake-gbuffer-normal",
      provisional: true,
      provisionalBand: SSR_WATER_PROVISIONAL_BAND,
      pass: decision.pass,
      measured: {
        channelDistance: decision.channelDistance,
        lakeVariation: decision.surfaceVariation,
      },
      bound: {
        minChannelDistance: bands.minOverlayChannelDistance,
        minLakeVariation: bands.minOverlayLakeVariation,
      },
      detail: decision.detail,
    });
  }

  verdicts.push({
    id: "deferred-lighting-gate-noop",
    pass: deferredGate.mismatchPct <= bands.maxDeferredGateDiffPct,
    measured: deferredGate.mismatchPct,
    bound: bands.maxDeferredGateDiffPct,
    detail: `B vs C mismatch=${deferredGate.mismatchPct}% <= ${bands.maxDeferredGateDiffPct}% (meanDelta=${deferredGate.meanDelta})`,
  });

  return verdicts;
}

/**
 * Install what a cell's page needs before any page script runs, and say what:
 * the WebGPU error gate on every page; the cloud probe harness on the page of
 * a rig that pins a cloud dial (the landing stage configures and reads the
 * clouds through it, so without it a `cloudsEnabled` pin reads
 * `applied: false` and the cell refuses `rig-scene-not-built`); and the
 * render-loop hold of `lib/landing-init-scripts.mjs` on the page of a cell
 * that pins its frame (`holdRenderLoop`), so the Viewer draws no frame before
 * the stage. Cells A-E pin no cloud dial and hold no loop: their pages carry
 * the error gate alone, as before.
 *
 * @param {{addInitScript: Function}} context The browser context.
 * @param {{rig: object, cellSpec: object}} cell The cell's rig and table row.
 * @returns {Promise<string[]>} The scripts installed, in order.
 */
export async function installSsrWaterInitScripts(context, { rig, cellSpec }) {
  const installed = ["webgpu-error-gate"];
  await context.addInitScript(errorGateInit);
  if (landingStagePayload(rig).needsCloudHarness) {
    await context.addInitScript(installCloudProbeHarness);
    installed.push("cloud-probe-harness");
  }
  if (cellSpec.holdRenderLoop === true) {
    await context.addInitScript({ content: RENDER_LOOP_HOLD_INIT_SOURCE });
    installed.push("render-loop-hold");
  }
  return installed;
}

/**
 * Stage one cell's rig on its page and refuse a page that is not the scene the
 * verdicts assume: one that ran on another renderer than WebGPU
 * (`renderer-mismatch`, with what the page can say about the fallback), one
 * that pins its frame (`pinFrame`) whose stage found a frame number other than
 * 0 (`frame-not-pinned`), one whose dials did not all apply, or one missing a
 * polygon (`rig-scene-not-built`). The stage's answer is kept as `record.stage` and the
 * polygons' as `record.polygons` before any refusal, so a refusal leaves them.
 *
 * @param {object} args
 * @param {object} args.page The Playwright page.
 * @param {object} args.rig The cell's rig.
 * @param {string} args.label The cell's label.
 * @param {object} args.record The cell's record.
 * @param {() => string[]} [args.pageErrors] The page's console error texts.
 * @param {Function} [args.stage] The stage (injected by the spec).
 * @param {Function} [args.stagePolygons] The polygon stager (injected).
 * @param {boolean} [args.pinFrame] Whether the cell pins its frame.
 * @throws {ProbeRefusal} See above.
 */
export async function stageSsrWaterCell({
  page,
  rig,
  label,
  record,
  pageErrors = () => [],
  stage = stageLandingCell,
  stagePolygons = stagePolygonScene,
  pinFrame = false,
}) {
  const { staged } = await stage({ page, rig });
  record.stage = staged;
  refuseRendererMismatch({
    label,
    requested: "webgpu",
    staged,
    armed: record.armed ?? null,
    pageErrors: pageErrors(),
  });
  if (pinFrame) {
    refuseUnpinnedFrame(label, staged);
  }
  record.polygons = await stagePolygons({ page, rig });
  refuseUnbuiltScene(label, rig, staged, record.polygons);
}

/**
 * Render at the frozen clock until the globe's tiles are loaded and at least
 * `minFrames` frames have rendered (or `maxFrames`), then `tailFrames` more.
 * Runs in the page.
 */
async function pageSettleUntilTilesLoaded({
  minFrames,
  maxFrames,
  tailFrames,
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer.scene;
  let frames = 0;
  while (frames < maxFrames) {
    scene.render(viewer.clock.currentTime);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    frames += 1;
    if (frames >= minFrames && scene.globe.tilesLoaded) {
      break;
    }
  }
  const tilesLoaded = Boolean(scene.globe.tilesLoaded);
  for (let i = 0; i < tailFrames; i += 1) {
    scene.render(viewer.clock.currentTime);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  return {
    frames: frames + tailFrames,
    tilesLoaded,
    primitivesCount: scene.primitives.length,
  };
}

/** The scene's frame number (the lake's wave phase), or null. Runs in the page. */
function pageReadFrameNumber() {
  const frameState = /** @type {any} */ (globalThis).viewer?.scene?.frameState;
  return frameState && typeof frameState.frameNumber === "number"
    ? frameState.frameNumber
    : null;
}

function buildGateSummary(gate, diagnostics) {
  const pageErrors = diagnostics.errors.map(({ text }) =>
    String(text).slice(0, 300),
  );
  return {
    deviceLost: gate?.deviceLost ?? null,
    errorCount: gate?.errors?.length ?? 0,
    errors: (gate?.errors ?? []).slice(0, 10),
    armedDevices: gate?.armedDevices ?? 0,
    pageErrors: pageErrors.slice(0, 10),
    pageErrorCount: pageErrors.length,
  };
}

export async function runSsrWaterCell({
  browser,
  origin,
  cellSpec,
  rig,
  run,
  outputDirectory,
  captures,
}) {
  const record = {
    run,
    label: cellSpec.label,
    rig: rig.id,
    capture: null,
  };
  const context = await browser.newContext({
    viewport: { ...rig.viewport },
    deviceScaleFactor: 1,
  });
  try {
    const initScripts = await installSsrWaterInitScripts(context, {
      rig,
      cellSpec,
    });
    if (cellSpec.holdRenderLoop === true) {
      record.initScripts = initScripts;
    }
    const page = await context.newPage();
    const diagnostics = attachPageDiagnostics(page);
    let gate = null;
    try {
      const url = buildPerformanceViewerUrl(
        captureUrlFor({ rig, origin }),
        "webgpu",
      );
      await page.goto(url.href, {
        waitUntil: "load",
        timeout: NAVIGATION_BUDGET_MS,
      });
      await page.waitForFunction(() => !!globalThis.viewer, null, {
        timeout: NAVIGATION_BUDGET_MS,
      });
      record.armed = await armWebGPUDevices(page);
      await stageSsrWaterCell({
        page,
        rig,
        label: cellSpec.label,
        record,
        pinFrame: cellSpec.holdRenderLoop === true,
        pageErrors: () =>
          diagnostics.errors
            .slice(0, 5)
            .map(({ text }) => String(text).slice(0, 300)),
      });
      record.settle = await page.evaluate(pageSettleUntilTilesLoaded, {
        minFrames: rig.readiness.frames,
        ...SSR_WATER_SETTLE,
      });
      if (!record.settle.tilesLoaded) {
        throw new ProbeRefusal(
          "tiles-not-settled",
          `${cellSpec.label}: the globe's tiles did not load within ${SSR_WATER_SETTLE.maxFrames} frames`,
          { settle: record.settle },
        );
      }
      // A cell that pins its frame records the frame it captures.
      if (cellSpec.holdRenderLoop === true) {
        record.frameNumberAtCapture = await page.evaluate(pageReadFrameNumber);
      }
      const widgets = await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`);
      if (!Array.isArray(widgets?.leftovers) || widgets.leftovers.length > 0) {
        throw new ProbeRefusal(
          "capture-chrome-over-canvas",
          `${cellSpec.label}: viewer chrome left ${JSON.stringify(widgets?.leftovers ?? null)} over the canvas`,
          { widgets: widgets ?? null },
        );
      }
      const shot = await captureElement({
        page,
        selector: CANVAS_SELECTOR,
        name: `ssr-water-${cellSpec.label}-run${run}`,
        outputDirectory,
        captures,
      });
      const decoded = decodePng(shot.buffer);
      record.centerPixel = readCenterPixel(decoded);
      // The stage's own state, read after the capture: did the SSR pass build
      // its pipeline on this context and which normal does it sample.
      record.ssrState = await page.evaluate(pageReadSsrState);
      record.capture = {
        name: shot.name,
        path: shot.path,
        // The capture-seam manifest records what was fetched and when.
        url: url.href,
        capturedAt: new Date().toISOString(),
        sha256: shot.sha256,
        width: decoded.width,
        height: decoded.height,
      };
      gate = await collectGateErrors(page);
    } finally {
      record.gate = buildGateSummary(gate, diagnostics);
    }
  } finally {
    await context.close();
  }
  return record;
}

/** The run's summary: the HDR cells' or the matrix's, as `--cells` says. */
function summarizeSsrWaterRun(cells, options) {
  return ssrWaterCellSet(options) === SSR_WATER_HDR_CELLS
    ? summarizeSsrHdrCells(cells, readPng, { base: readSsrHdrBase(options) })
    : summarizeSsrWaterCells(cells);
}

/**
 * The run's markdown summary: the default table, then, for each verdict that
 * did not pass, its label and why (a NOT RUN identity names the base frame it
 * could not use). A run whose verdicts all passed prints the default alone.
 *
 * @param {object} receipt The probe receipt.
 * @param {object} runtimeReceipt The runtime receipt.
 * @returns {string} Markdown.
 */
export function ssrWaterSummary(receipt, runtimeReceipt) {
  const summary = buildMarkdownSummary(
    receipt,
    runtimeReceipt,
    descriptor.title,
  );
  const verdicts = Array.isArray(runtimeReceipt?.verdicts)
    ? runtimeReceipt.verdicts
    : [];
  const why = verdicts
    .filter((verdict) => verdict?.pass !== true)
    .map((verdict) => {
      const text = String(verdict.reason ?? verdict.detail ?? "no reason given")
        .replaceAll("\n", " ")
        .replaceAll("|", "\\|");
      return `- ${verdict.id}: ${verdictResultLabel(verdict)}: ${text}`;
    });
  return why.length === 0
    ? summary
    : [summary, "## Why the verdicts that did not pass", "", ...why, ""].join(
        "\n",
      );
}

/** The rig registry the cells ran from, for the receipt's capture manifest. */
let invocationRigs = null;

export const descriptor = {
  name: "ssr-water",
  title:
    "SSR verification scene from rigs: lake + wall reflector 4-cell matrix proving reflection engagement and deferredLighting gate redundancy, plus a G-buffer normal overlay cell proving the lake writes a normal of its own; with --cells hdr, three HDR, unified-linear-HDR and aerial-perspective cells on a held render loop (one with SSR off, one with aerial perspective off) whose liveness gates a build-against-build identity",
  outputSubdirectory: "ssr-water",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
    "Apps/CesiumViewer/index.html",
  ],
  args: {
    extraOptions: [
      { flag: "--cells", key: "cellSet", kind: "string", default: "matrix" },
      { flag: "--base-report", key: "baseReport", kind: "string", default: "" },
    ],
    // An unknown set, or a base report for a run that is not the HDR set, is
    // the caller's error (exit 2), answered before any browser.
    finalize: (parsed) => {
      if (
        ssrWaterCellSet(parsed) !== SSR_WATER_HDR_CELLS &&
        parsed.baseReport
      ) {
        throw new ProbeUsageError(
          "--base-report compares the HDR cells; run it with --cells hdr",
        );
      }
      return parsed;
    },
  },
  workBudgetMs: (options) => ssrWaterCellSet(options).length * CELL_BUDGET_MS,
  summary: (receipt, runtimeReceipt) =>
    ssrWaterSummary(receipt, runtimeReceipt),
  async cells({ browser, run, options, origin, outputDirectory, captures }) {
    const cellSet = ssrWaterCellSet(options);
    // A base report that cannot be compared, or whose frames cannot serve,
    // refuses before any page loads or any frame is written.
    readSsrHdrBase(options, outputDirectory);
    fs.mkdirSync(outputDirectory, { recursive: true });
    const rigs = await loadRigs();
    invocationRigs = new Map(rigs.map((rig) => [rig.id, rig]));
    const records = [];
    for (const cellSpec of cellSet) {
      records.push(
        await runSsrWaterCell({
          browser,
          origin,
          cellSpec,
          rig: rigById(rigs, cellSpec.rig),
          run,
          outputDirectory,
          captures,
        }),
      );
    }
    return records;
  },
  receipt(cells, context) {
    const summary = summarizeSsrWaterRun(cells, context?.options);
    // The capture-seam manifest contact-sheet.mjs reads (refused, not written,
    // when it would not validate; the receipt says which).
    let captureManifest = null;
    if (context?.outputDirectory) {
      captureManifest = writeWaterProbeManifest({
        probe: descriptor.name,
        pages: ssrWaterManifestPages(cells),
        rigsById: invocationRigs,
        context,
      });
    }
    if (summary.cellSet === "hdr") {
      return {
        cellSet: "hdr",
        cells,
        bands: SSR_WATER_HDR_BANDS,
        settle: SSR_WATER_SETTLE,
        summary,
        captureManifest,
      };
    }
    return {
      cells,
      bands: SSR_WATER_BANDS,
      overlayRegions: SSR_WATER_OVERLAY_REGIONS,
      settle: SSR_WATER_SETTLE,
      summary,
      captureManifest,
    };
  },
  verdicts(cells, context) {
    return ssrWaterVerdicts(
      cells,
      summarizeSsrWaterRun(cells, context?.options),
    );
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
