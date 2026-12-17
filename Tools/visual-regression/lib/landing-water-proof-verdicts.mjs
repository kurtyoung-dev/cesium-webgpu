/**
 * The verdicts of the water proof cells, read from the page records and the
 * frames the probe captured.
 * @purpose Verdict piece for the landing probe's water proof cells (lib/landing-water-proof-cells.mjs): `waterProofReadings(pages)` decodes the captures of every page of a proof cell and folds them, per cell kind, into the proof's verdicts (the FFT lid's red below the core boundary, the seabed still drawn under the lid, the submersible lamp's own contribution under a pan, the FFT ocean's independence from the globe under it, no FFT ocean pixel over a land that stands above the water (the ocean-on frame against the ocean-off frame, gated by a globe control and a seabed control per setting), the depth-test column agreement over the whole frame and over the round-2 region, and against each page's log-depth twin on both, the rebase cascade offsets and foam continuity, the ocean command on every frame, the spectrum models' wave height, the lateral dive-gate path, the geoid receipts, and the frozen-clock ocean pass), and returns every measured number as a reading, judged or not (the rebase jump, the column's per-frustum row bands, the lamp pages' own region means, the globe cell's displacement field); the column and rebase kinds are in lib/landing-water-proof-column.mjs and lib/landing-water-proof-rebase.mjs, the globe and lamp kinds in lib/landing-water-proof-globe-lamp.mjs and the relief kind in lib/landing-water-proof-relief.mjs, each called through this file's PROOF_KINDS table with this file's page readers.
 * @status ACTIVE
 *
 * ID SHAPES. A verdict that reads one page is `${cell}:${renderer}:${page}:run${run}:<name>`
 * (`red`, `ocean-every-frame`, `rebase-cascades`, `foam-continuous`,
 * `dive-gate-path`, `geoid-receipt`, `frozen-clock-no-ocean-pass`); one that
 * reads several pages of one renderer and run is `${cell}:${renderer}:run${run}:<name>`
 * (`lid-red`, `seabed-drawn`, `column-<group>` and `column-log-twin`, `hs-ratio`,
 * `lamp-stable-<pair>`, `globe-drawn`, `globe-independence-<pair>`, `globe-independence-red`,
 * `relief-globe-drawn-<pair>`, `relief-ocean-drawn-<pair>`, `relief-agree-<pair>`,
 * `relief-red-<pair>`). A verdict that cannot be read is
 * `{pass: false, notRun: true, reason}`: a page whose `notRun` is set, a page whose
 * `stage.notApplied` names a water or scene dial (the stage's water dials and those of
 * lib/water-scene-dials.mjs, which the probe lets a page run without; on either arm and
 * whether the rig or a variant set it, the reason naming each dial with the stage's own
 * reason for it), whose capture is
 * missing or unreadable, or moved between its two captures (`capture-not-settled`, only for the
 * verdicts that read that capture: a census, readback, receipt or path verdict reads none),
 * a pair with a missing page, a tree without the feature
 * (`fftCore.available === false`, "tip-only"), a metric that could not be measured. It is
 * never a pass. A verdict whose threshold the cell marks `provisional: true` carries
 * `provisional: true` (not yet measured on a page of the repaired water engine, the Edge job's
 * AFTER arm; the Edge job records the measured value and the seat registers the band afterwards).
 *
 * WHAT EACH VERDICT PROVES OFFLINE (the frames and records are what the browser wrote; the
 * spec feeds records built as the probe builds them) AND WHAT ONLY THE BROWSER SHOWS.
 * - `lid-red` / `red`: no red-dominant pixel (lib/metrics/red-fraction.mjs) lies below the
 *   FFT core's projected boundary plus `CORE_ROW_MARGIN_PX` of a force-red frame. Red there
 *   is a globe fragment the lid did not discard. The boundary is the FLAT-sea projection
 *   the page computed (lib/fft-core-reader.mjs); the margin covers its limit. The capture is
 *   at device scale factor 1 (probe-landing-cells.mjs `deviceScaleFactor: 1`), so the
 *   boundary's CSS pixel row is the frame row. Whether a pixel is a skirt or the surface is
 *   not told. A red fraction of 0 over a region proves nothing if the lid also hides the
 *   thing under test (the `seabed-drawn` verdict is the control for that).
 * - `lines-plain` (a reading, never judged): the plain page's B-G line census over the same
 *   region; no setting is calibrated to read 0 on a lattice-free frame of the repaired water
 *   engine, so the census is recorded and never judged until one is.
 * - `red` on a page the cell lists in `geoidReceipt.pages`: NOT RUN when the receipt is not
 *   a pass. The receipt compares the engine's geoid grid at the camera (and the ocean
 *   facade's undulation, on a page with an ocean) with the N the synthetic terrain baked;
 *   a receipt that does not pass leaves it unshown that the page staged the cell's scene.
 * - `seabed-drawn`: the force-red frame differs from the plain frame over the core region
 *   (max channel |delta| above `tolerance` on at least `minChangedFraction` of its pixels):
 *   the lid still lets the real seabed draw. A frame equal to the plain one reads RED (the
 *   force-red mode changed nothing: the mode is inert or nothing draws there).
 * - `lamp-stable-<pair>`, `globe-drawn`, `globe-independence-<pair>`,
 *   `globe-independence-red`: lib/landing-water-proof-globe-lamp.mjs (what each proves and
 *   cannot prove is in its header). The lamp pair is NOT RUN where the lamp is not drawn and
 *   where the floor under it moves under the pan; the globe cell is NOT RUN as a whole when
 *   its force-red control shows no globe.
 * - `relief-*`: lib/landing-water-proof-relief.mjs (what each proves and cannot prove is
 *   in its header).
 * - `column-<group>`, `column-log-twin` and the per-frustum band readings:
 *   lib/landing-water-proof-column.mjs (what each proves and cannot prove is in its header).
 * - `rebase-jump` (a reading), `rebase-cascades`, `foam-continuous` and the walk's own
 *   `ocean-every-frame`: lib/landing-water-proof-rebase.mjs (what each proves, and when each
 *   is NOT RUN, is in its header).
 * - `seq-pattern`, `seq-ocean`, `seq-ocean-line-free`, `seq-order`, `seq-view` (the frame-sequence cells):
 *   lib/landing-water-proof-sequence.mjs (what each proves and cannot prove is in its
 *   header).
 * - `ocean-every-frame`: every censused frame has the ocean (lib/camera-steps.mjs
 *   `cameraStepsCensusVerdict`). That the command list is still readable after
 *   `scene.render()` on the real WebGPU path is a premise only the browser checks.
 * - `hs-ratio`: the realised significant wave height of the Jonswap page is in the cell's
 *   band and the two models' heights differ (`hsRatio`). It says nothing of the field's
 *   shape.
 * - `dive-gate-path`: each lateral step's gate equals the registered allow / refuse, with
 *   the step's terrain height inside its window (`diveGatePathVerdict`, the geoid from the
 *   stage's baked N). That the controller does the same in a browser on the streamed
 *   terrain is the Edge job's.
 * - `geoid-receipt`: the engine's geoid (and the ocean facade's undulation) at the camera is
 *   within the tolerance of the N the synthetic terrain baked (`geoidReceiptVerdict`).
 * - `frozen-clock-no-ocean-pass`: on a tree with the compute skip, the frozen-clock pass
 *   window lists no ocean pass (`frozenClockNoOceanPassVerdict`); NOT RUN on a tree without.
 * Nothing here proves a pixel is right in a browser that was not run; each frame is read as
 * the probe saved it.
 *
 * FIELDS READ (page records, as probe-landing-cells.mjs `runLandingPage` writes them, and
 * the producing modules): `record.{cell, renderer, page, run, notRun}`;
 * `record.stage.{notApplied, dials[<dial>].reason}` (lib/landing-cell-stage.mjs,
 * lib/landing-stage-extensions.mjs);
 * `record.capture.path` (absolute); `record.captureStability` (each capture's second capture,
 * lib/water-settle.mjs); `record.fftCore.{available, reason, boundaryRow}`
 * (lib/fft-core-reader.mjs `pageReadFftCore`); `record.geoidReceipt` and
 * `record.stage.syntheticTerrain.bakedAt.geoidMeters` (lib/landing-water-proof-steps.mjs,
 * lib/landing-stage-extensions.mjs); `record.displacement` (the `hs.combined` field,
 * lib/ocean-displacement-readback.mjs); `record.diveGate` (lib/globe-dive-gate-steps.mjs);
 * `record.cameraSteps.steps[].{label, offset.east, capture.path, readback.{available,
 * reason, layerHashes}}` and the census and `ocean` rows they carry (lib/camera-steps.mjs);
 * `record.perf` and `record.oceanSkip` (lib/frame-timing-steps.mjs,
 * lib/ocean-pass-clock-verdicts.mjs). No engine field is read here: the page functions that
 * read engine fields document them. The cells are the rows of `WATER_PROOF_CELLS` and
 * `LANDING_CELLS[cell].{perfPass, perfFrozenPassFrames}`.
 *
 * @module Tools/visual-regression/lib/landing-water-proof-verdicts
 */

import { readPng } from "../../lib/png-decode.mjs";
import { cameraStepsCensusVerdict } from "./camera-steps.mjs";
import { CORE_ROW_MARGIN_PX } from "./fft-core-reader.mjs";
import { diveGatePathVerdict } from "./globe-dive-gate-steps.mjs";
import { LANDING_CELLS } from "./landing-cell-table.mjs";
import {
  proveGlobeIndependence,
  proveLampContribution,
} from "./landing-water-proof-globe-lamp.mjs";
import { proveAltitudeAgreement } from "./landing-water-proof-column.mjs";
import { proveReliefOceanHidden } from "./landing-water-proof-relief.mjs";
import { proveRebase } from "./landing-water-proof-rebase.mjs";
import { proveFrameSequence } from "./landing-water-proof-sequence.mjs";
import { WATER_SEQUENCE_CELLS } from "./landing-water-sequence-cells.mjs";
import { captureStabilityStop } from "./water-settle.mjs";
import {
  FORCE_RED_THRESHOLDS,
  WATER_PROOF_CELLS,
} from "./landing-water-proof-cells.mjs";
import { cascadeOffsetContinuity } from "./metrics/cascade-offset-continuity.mjs";
import {
  redFraction,
  redFractionVerdict,
  regionBelowRow,
} from "./metrics/red-fraction.mjs";
import { hsRatio, lineCensus } from "./metrics/water-proof-metrics.mjs";
import { frozenClockNoOceanPassVerdict } from "./ocean-pass-clock-verdicts.mjs";
import { geoidReceiptVerdict } from "./synthetic-terrain-provider.mjs";
import { WATER_SCENE_DIALS } from "./water-scene-dials.mjs";
import { LANDING_WATER_DIALS } from "./landing-cell-stage.mjs";

/**
 * The dials the landing probe lets a page run without (probe-landing-cells.mjs
 * `blockingDials`): the stage's water dials and the water and scene dials of
 * lib/water-scene-dials.mjs. Every other dial that did not apply stops the page.
 */
const NON_BLOCKING_DIALS = Object.freeze([
  ...LANDING_WATER_DIALS,
  ...WATER_SCENE_DIALS,
]);

const pageIdOf = (cellId, renderer, page, run) =>
  `${cellId}:${renderer}:${page}:run${run}`;
const groupIdOf = (cellId, renderer, run) => `${cellId}:${renderer}:run${run}`;

const messageOf = (error) =>
  String(error && error.message ? error.message : error);

const notRunVerdict = (id, reason, extra = {}) => ({
  id,
  pass: false,
  notRun: true,
  reason,
  ...extra,
});

/**
 * Why a page record cannot be read, or null when it ran.
 *
 * @param {object|undefined} record A page record.
 * @returns {string|null}
 */
function pageStoppedReason(record) {
  const notRun = record?.notRun;
  if (notRun !== null && notRun !== undefined && notRun !== false) {
    return typeof notRun === "string" && notRun !== ""
      ? `the page did not run: ${notRun}`
      : "the page did not run";
  }
  // The probe lets a page run when a water or scene dial did not apply (a tree
  // without the property answers that way), so the page may not stage the
  // scene the cell names: no verdict reads such a page. Each dial is named with
  // the stage's own reason where the record carries one ("<property> is not a
  // property here" is a tree without the feature; any other reason is a value
  // the tree refused or did not read back).
  const notApplied = record?.stage?.notApplied;
  const unapplied = (Array.isArray(notApplied) ? notApplied : []).filter(
    (key) => NON_BLOCKING_DIALS.includes(key),
  );
  if (unapplied.length > 0) {
    const named = unapplied.map((key) => {
      const reason = record.stage.dials?.[key]?.reason;
      return typeof reason === "string" && reason !== ""
        ? `${key} (${reason})`
        : key;
    });
    return `the page's water and scene dials did not apply: ${named.join(", ")}`;
  }
  return null;
}

/**
 * Read a capture through the cache. Never throws. With the page record given,
 * a capture whose second capture moved (lib/water-settle.mjs
 * `captureStabilityStop`, the direct check on a rig that pins the wave epoch)
 * is not read: only the verdicts that read that capture's pixels stop, and a
 * verdict that reads no capture is judged.
 *
 * @param {object} ctx
 * @param {{path?: string}|undefined} capture
 * @param {string} what Names the capture in a reason.
 * @param {object|null} [record] The page record the capture belongs to.
 * @returns {{image: object}|{reason: string}}
 */
function loadCapture(ctx, capture, what, record = null) {
  const file = capture?.path;
  if (typeof file !== "string" || file === "") {
    return { reason: `${what} has no capture` };
  }
  const moved = record === null ? null : captureStabilityStop(record, capture);
  if (moved !== null) {
    return { reason: `${what}: ${moved}` };
  }
  let entry = ctx.cache.get(file);
  if (entry === undefined) {
    try {
      const image = ctx.readImage(file);
      const ok =
        image !== null &&
        typeof image === "object" &&
        Number.isInteger(image.width) &&
        Number.isInteger(image.height) &&
        image.width > 0 &&
        image.height > 0 &&
        image.data &&
        typeof image.data.length === "number" &&
        image.data.length >= image.width * image.height * 4;
      entry = ok
        ? { image }
        : { error: "the decoded image is not {width, height, RGBA data}" };
    } catch (error) {
      entry = { error: messageOf(error) };
    }
    ctx.cache.set(file, entry);
  }
  if (entry.error !== undefined) {
    return {
      reason: `${what}: the capture could not be read (${entry.error})`,
    };
  }
  return { image: entry.image };
}

/**
 * A page's end capture, or why it cannot be had (missing page, page not run,
 * missing or unreadable capture).
 *
 * @param {object} ctx
 * @param {object|undefined} record
 * @param {string} what
 * @returns {{image: object}|{reason: string}}
 */
function loadPage(ctx, record, what) {
  if (!record) {
    return { reason: `${what} is missing from the run` };
  }
  const stopped = pageStoppedReason(record);
  if (stopped !== null) {
    return { reason: `${what}: ${stopped}` };
  }
  return loadCapture(ctx, record.capture, what, record);
}

/**
 * The captures of a camera-steps page, step by step, in order.
 *
 * @param {object} ctx
 * @param {object} record
 * @param {string} what
 * @returns {{frames: Array<{step: object, image: object}>}|{reason: string}}
 */
function loadStepFrames(ctx, record, what) {
  const stopped = pageStoppedReason(record);
  if (stopped !== null) {
    return { reason: `${what}: ${stopped}` };
  }
  const steps = record?.cameraSteps?.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    return { reason: `${what} recorded no camera steps` };
  }
  const frames = [];
  for (const [index, step] of steps.entries()) {
    const loaded = loadCapture(
      ctx,
      step?.capture,
      `${what} step ${index} (${step?.label ?? "unlabelled"})`,
      record,
    );
    if (loaded.reason !== undefined) {
      return { reason: loaded.reason };
    }
    frames.push({ step, image: loaded.image });
  }
  return { frames };
}

/**
 * The region of a frame inside the FFT core: the rows below the boundary the
 * page read plus the margin. A boundary row below 0 is the whole frame.
 *
 * @param {object} image
 * @param {object} record
 * @returns {{region: object, boundaryRow: number}|{reason: string}}
 */
function coreRegionOf(image, record) {
  const fft = record?.fftCore;
  if (fft === null || typeof fft !== "object") {
    return { reason: "the page read no FFT core boundary" };
  }
  if (fft.available !== true) {
    return {
      reason:
        fft.reason ??
        "tip-only: the FFT core boundary is not available on this tree",
    };
  }
  const row = fft.boundaryRow;
  if (typeof row !== "number" || !Number.isFinite(row)) {
    return { reason: "the FFT core reading carries no boundary row" };
  }
  const region = regionBelowRow(image, row < 0 ? -1 : row + CORE_ROW_MARGIN_PX);
  return { region, boundaryRow: row };
}

/** The thresholds of a proof's red test: the force-red defaults under the proof's own. */
const redThresholdsOf = (proof) => ({
  ...FORCE_RED_THRESHOLDS,
  ...(proof?.red ?? {}),
});

/**
 * The verdict for a force-red page: red below the core boundary. `reading`
 * carries the measured numbers.
 *
 * @returns {{verdict: object, reading: object, region?: object, image?: object}}
 */
function judgeRed(ctx, record, verdictId, what) {
  const loaded = loadPage(ctx, record, what);
  if (loaded.reason !== undefined) {
    return { verdict: notRunVerdict(verdictId, loaded.reason), reading: null };
  }
  const core = coreRegionOf(loaded.image, record);
  if (core.reason !== undefined) {
    return { verdict: notRunVerdict(verdictId, core.reason), reading: null };
  }
  const red = redThresholdsOf(ctx.proof);
  const result = redFraction(loaded.image, {
    region: core.region,
    minRed: red.minRed,
    margin: red.margin,
  });
  const verdict = {
    ...redFractionVerdict(verdictId, result, { maxFraction: red.maxFraction }),
    boundaryRow: core.boundaryRow,
    region: core.region,
  };
  if (result.measured === true) {
    verdict.rowsWithRed = result.rowsWithRed;
    verdict.bbox = result.bbox;
  }
  return {
    verdict,
    reading: { id: verdictId, judged: true, ...result },
    region: core.region,
    image: loaded.image,
  };
}

/** The geoid receipt verdict of one listed page (memoised per group). */
function receiptVerdictOf(ctx, pageName) {
  const known = ctx.receipts.get(pageName);
  if (known !== undefined) {
    return known;
  }
  const id = `${pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run)}:geoid-receipt`;
  const record = ctx.byPage.get(pageName);
  let verdict;
  if (!record) {
    verdict = notRunVerdict(id, `page "${pageName}" is missing from the run`);
  } else {
    const stopped = pageStoppedReason(record);
    verdict =
      stopped !== null
        ? notRunVerdict(id, stopped)
        : geoidReceiptVerdict(id, record.geoidReceipt);
  }
  ctx.receipts.set(pageName, verdict);
  return verdict;
}

const provisionalOf = (ctx, verdict) =>
  ctx.proof?.provisional === true ? { ...verdict, provisional: true } : verdict;

// ---------------------------------------------------------------------------
// One function per proof kind. Each pushes onto ctx.verdicts / ctx.readings.
// ---------------------------------------------------------------------------

function proveFftLid(ctx) {
  const { proof } = ctx;
  const id = `${groupIdOf(ctx.cellId, ctx.renderer, ctx.run)}:lid-red`;
  const redRecord = ctx.byPage.get(proof.redPage);
  const red = judgeRed(ctx, redRecord, id, `page "${proof.redPage}"`);
  ctx.verdicts.push(red.verdict);
  if (red.reading !== null) {
    ctx.readings.push(red.reading);
  }
  // The plain page's line census over the same region: a reading only.
  const censusId = `${groupIdOf(ctx.cellId, ctx.renderer, ctx.run)}:lines-plain`;
  const lines = proof.lines ?? {};
  if (red.region === undefined) {
    ctx.readings.push({
      id: censusId,
      judged: false,
      measured: false,
      reason: "the red page gave no core region",
    });
    return;
  }
  const plain = loadPage(
    ctx,
    ctx.byPage.get(proof.plainPage),
    `page "${proof.plainPage}"`,
  );
  if (plain.reason !== undefined) {
    ctx.readings.push({
      id: censusId,
      judged: false,
      measured: false,
      reason: plain.reason,
    });
    return;
  }
  if (
    plain.image.width !== red.image.width ||
    plain.image.height !== red.image.height
  ) {
    ctx.readings.push({
      id: censusId,
      judged: false,
      measured: false,
      reason: "the plain and the force-red frames differ in size",
    });
    return;
  }
  const census = lineCensus(plain.image, {
    region: red.region,
    radius: lines.radius,
    threshold: lines.threshold,
  });
  ctx.readings.push({ id: censusId, judged: false, ...census });
}

function proveRedPages(ctx) {
  const { proof } = ctx;
  for (const pageName of proof.pages) {
    const id = `${pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run)}:red`;
    const listed = (ctx.cell.geoidReceipt?.pages ?? []).includes(pageName);
    if (listed) {
      const receipt = receiptVerdictOf(ctx, pageName);
      if (receipt.pass !== true) {
        ctx.verdicts.push(
          notRunVerdict(
            id,
            `the page's geoid receipt did not pass, so it is not shown that the page staged the cell's scene: ${receipt.reason ?? "the geoid receipt did not pass"}`,
          ),
        );
        continue;
      }
    }
    const red = judgeRed(
      ctx,
      ctx.byPage.get(pageName),
      id,
      `page "${pageName}"`,
    );
    ctx.verdicts.push(red.verdict);
    if (red.reading !== null) {
      ctx.readings.push(red.reading);
    }
  }
}

function proveSeabedDrawn(ctx) {
  const { proof } = ctx;
  const id = `${groupIdOf(ctx.cellId, ctx.renderer, ctx.run)}:seabed-drawn`;
  const push = (verdict) => ctx.verdicts.push(provisionalOf(ctx, verdict));
  const red = loadPage(
    ctx,
    ctx.byPage.get(proof.redPage),
    `page "${proof.redPage}"`,
  );
  const plain = loadPage(
    ctx,
    ctx.byPage.get(proof.plainPage),
    `page "${proof.plainPage}"`,
  );
  if (red.reason !== undefined || plain.reason !== undefined) {
    push(notRunVerdict(id, red.reason ?? plain.reason));
    return;
  }
  if (
    red.image.width !== plain.image.width ||
    red.image.height !== plain.image.height
  ) {
    push(
      notRunVerdict(id, "the plain and the force-red frames differ in size"),
    );
    return;
  }
  const core = coreRegionOf(red.image, ctx.byPage.get(proof.redPage));
  if (core.reason !== undefined) {
    push(notRunVerdict(id, core.reason));
    return;
  }
  const { region } = core;
  if (region.x0 >= region.x1 || region.y0 >= region.y1) {
    push(notRunVerdict(id, "the core boundary is below the frame", { region }));
    return;
  }
  const { width, data: a } = red.image;
  const b = plain.image.data;
  let changedPx = 0;
  for (let y = region.y0; y < region.y1; y += 1) {
    let i = (y * width + region.x0) * 4;
    for (let x = region.x0; x < region.x1; x += 1, i += 4) {
      const delta = Math.max(
        Math.abs(a[i] - b[i]),
        Math.abs(a[i + 1] - b[i + 1]),
        Math.abs(a[i + 2] - b[i + 2]),
      );
      if (delta > proof.tolerance) {
        changedPx += 1;
      }
    }
  }
  const totalPx = (region.x1 - region.x0) * (region.y1 - region.y0);
  const fraction = changedPx / totalPx;
  const pass = fraction >= proof.minChangedFraction;
  push({
    id,
    pass,
    ...(pass
      ? {}
      : {
          reason: `${changedPx} of ${totalPx} core pixels differ from the plain frame (fraction ${fraction}, needs ${proof.minChangedFraction}): the force-red frame shows no seabed under the lid`,
        }),
    changedPx,
    totalPx,
    fraction,
    tolerance: proof.tolerance,
    minChangedFraction: proof.minChangedFraction,
    boundaryRow: core.boundaryRow,
    region,
  });
  ctx.readings.push({
    id,
    judged: true,
    changedPx,
    totalPx,
    fraction,
    tolerance: proof.tolerance,
  });
  const redResult = redFraction(red.image, {
    region,
    ...redThresholdsOf(proof),
  });
  ctx.readings.push({
    id: `${groupIdOf(ctx.cellId, ctx.renderer, ctx.run)}:red-fraction`,
    judged: false,
    ...redResult,
  });
}

function proveCensus(ctx) {
  for (const [pageName, record] of ctx.byPage) {
    const id = `${pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run)}:ocean-every-frame`;
    const stopped = pageStoppedReason(record);
    ctx.verdicts.push(
      stopped !== null
        ? notRunVerdict(id, stopped)
        : cameraStepsCensusVerdict(id, record),
    );
  }
}

function proveHsRatio(ctx) {
  const { proof } = ctx;
  const id = `${groupIdOf(ctx.cellId, ctx.renderer, ctx.run)}:hs-ratio`;
  // The band is provisional until the seat registers one (the cell says so).
  const push = (verdict) => ctx.verdicts.push(provisionalOf(ctx, verdict));
  const jonswap = ctx.byPage.get(proof.jonswapPage);
  const phillips = ctx.byPage.get(proof.phillipsPage);
  const missing = [
    [proof.jonswapPage, jonswap],
    [proof.phillipsPage, phillips],
  ].flatMap(([name, record]) => {
    if (!record) {
      return [`page "${name}" is missing from the run`];
    }
    const stopped = pageStoppedReason(record);
    return stopped === null ? [] : [`page "${name}": ${stopped}`];
  });
  if (missing.length > 0) {
    push(notRunVerdict(id, missing.join("; ")));
    return;
  }
  const result = hsRatio(
    { jonswap: jonswap.displacement, phillips: phillips.displacement },
    {
      expectedHsM: proof.expectedHsM,
      band: [...proof.band],
      minRelDifference: proof.minRelDifference,
    },
  );
  if (result.measured !== true) {
    push(notRunVerdict(id, result.reason));
    return;
  }
  push({
    id,
    pass: result.pass === true,
    ...(result.pass === true
      ? {}
      : {
          reason: !result.inBand
            ? `the Jonswap page's wave height is ${result.realisedOverExpected} of the expected ${result.expectedHsM} m, outside [${result.band[0]}, ${result.band[1]}]`
            : `the two spectrum models give wave heights ${result.hsJonswap} and ${result.hsPhillips} m, relative difference ${result.relDifference} (needs ${result.minRelDifference})`,
        }),
    hsJonswap: result.hsJonswap,
    hsPhillips: result.hsPhillips,
    realisedOverExpected: result.realisedOverExpected,
    inBand: result.inBand,
    relDifference: result.relDifference,
    modelsDiffer: result.modelsDiffer,
  });
  ctx.readings.push({ id, judged: true, ...result });
}

function proveDiveGatePath(ctx) {
  for (const [pageName, record] of ctx.byPage) {
    const base = pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run);
    const stopped = pageStoppedReason(record);
    if (stopped !== null) {
      ctx.verdicts.push(notRunVerdict(`${base}:dive-gate-path`, stopped));
      continue;
    }
    const verdict = diveGatePathVerdict(base, record, {
      geoidMeters: record.stage?.syntheticTerrain?.bakedAt?.geoidMeters ?? null,
    });
    if (verdict !== null) {
      ctx.verdicts.push(verdict);
    }
  }
}

/**
 * The page readers and id builders the proof kinds of
 * lib/landing-water-proof-globe-lamp.mjs, lib/landing-water-proof-column.mjs,
 * lib/landing-water-proof-rebase.mjs and lib/landing-water-proof-relief.mjs share with
 * this file.
 */
const PROOF_HELPERS = Object.freeze({
  loadCapture,
  loadPage,
  loadStepFrames,
  notRunVerdict,
  pageIdOf,
  groupIdOf,
  provisionalOf,
  redThresholdsOf,
  pageStoppedReason,
});

const PROOF_KINDS = Object.freeze({
  "fft-lid": proveFftLid,
  "red-pages": proveRedPages,
  "seabed-drawn": proveSeabedDrawn,
  "lamp-contribution": proveLampContribution,
  "globe-independence": proveGlobeIndependence,
  "relief-ocean-hidden": proveReliefOceanHidden,
  "altitude-agreement": proveAltitudeAgreement,
  rebase: proveRebase,
  census: proveCensus,
  "hs-ratio": proveHsRatio,
  "dive-gate-path": proveDiveGatePath,
  "frame-sequence": proveFrameSequence,
});

// ---------------------------------------------------------------------------
// The entry point.
// ---------------------------------------------------------------------------

/** Groups the proof cells' page records by cell, renderer and run. */
function groupPages(pages, cells) {
  const order = Object.keys(cells);
  const groups = new Map();
  for (const record of Array.isArray(pages) ? pages : []) {
    if (record === null || typeof record !== "object") {
      continue;
    }
    if (typeof record.page !== "string" || !Object.hasOwn(cells, record.cell)) {
      continue;
    }
    const cell = cells[record.cell];
    if (!cell.proof && !cell.geoidReceipt) {
      continue;
    }
    const key = JSON.stringify([record.cell, record.renderer, record.run]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        cellId: record.cell,
        cell,
        renderer: String(record.renderer),
        run: record.run,
        byPage: new Map(),
      };
      groups.set(key, group);
    }
    if (!group.byPage.has(record.page)) {
      group.byPage.set(record.page, record);
    }
  }
  return [...groups.values()].sort(
    (a, b) => order.indexOf(a.cellId) - order.indexOf(b.cellId),
  );
}

/**
 * NODE. The water proof cells' verdicts and readings over a run's page
 * records. Decodes the captures through `readImage`; otherwise pure. Never
 * throws on a page record: a record or a capture it cannot read is a NOT RUN
 * verdict with the reason.
 *
 * @param {object[]} pages The probe's page records (`runLandingPage`'s).
 * @param {object} [options]
 * @param {(file: string) => {width: number, height: number, data: ArrayLike<number>}} [options.readImage]
 *   Decodes a PNG file; `readPng` by default.
 * @param {Record<string, object>} [options.cells] The cell rows; `WATER_PROOF_CELLS` and
 *   `WATER_SEQUENCE_CELLS` (lib/landing-water-sequence-cells.mjs) by default.
 * @param {Function} [options.cascadeOffsetContinuity] The cascade metric;
 *   `lib/metrics/cascade-offset-continuity.mjs` by default.
 * @returns {{verdicts: object[], readings: object[]}} `readings` carries every
 *   measured number, judged or not (`judged: false`).
 */
export function waterProofReadings(
  pages,
  {
    readImage = readPng,
    cells = { ...WATER_PROOF_CELLS, ...WATER_SEQUENCE_CELLS },
    cascadeOffsetContinuity: cascadeMetric = cascadeOffsetContinuity,
  } = {},
) {
  const verdicts = [];
  const readings = [];
  const cache = new Map();
  for (const group of groupPages(pages, cells)) {
    const { cellId, cell, renderer, run } = group;
    const ctx = {
      cellId,
      cell,
      renderer,
      run,
      byPage: group.byPage,
      proof: cell.proof ?? null,
      verdicts: [],
      readings: [],
      cache,
      readImage,
      receipts: new Map(),
      cascadeOffsetContinuity: cascadeMetric,
      helpers: PROOF_HELPERS,
    };
    // The geoid receipts of the listed pages, proof or not.
    for (const pageName of cell.geoidReceipt?.pages ?? []) {
      try {
        ctx.verdicts.push(receiptVerdictOf(ctx, pageName));
      } catch (error) {
        ctx.verdicts.push(
          notRunVerdict(
            `${pageIdOf(cellId, renderer, pageName, run)}:geoid-receipt`,
            `the receipt verdict threw: ${messageOf(error)}`,
          ),
        );
      }
    }
    if (cell.proof) {
      const prove = Object.hasOwn(PROOF_KINDS, cell.proof.kind)
        ? PROOF_KINDS[cell.proof.kind]
        : null;
      if (prove === null) {
        ctx.verdicts.push(
          notRunVerdict(
            `${groupIdOf(cellId, renderer, run)}:${String(cell.proof.kind)}`,
            `the proof kind ${JSON.stringify(cell.proof.kind)} has no verdict code`,
          ),
        );
      } else {
        try {
          prove(ctx);
        } catch (error) {
          ctx.verdicts.push(
            notRunVerdict(
              `${groupIdOf(cellId, renderer, run)}:${cell.proof.kind}`,
              `the verdict code threw: ${messageOf(error)}`,
            ),
          );
        }
      }
    }
    verdicts.push(...ctx.verdicts);
    readings.push(...ctx.readings);
  }

  // The frozen-clock pass window of the cells that carry one.
  for (const record of Array.isArray(pages) ? pages : []) {
    if (record === null || typeof record !== "object") {
      continue;
    }
    const landing = Object.hasOwn(LANDING_CELLS, record.cell)
      ? LANDING_CELLS[record.cell]
      : null;
    if (
      !landing ||
      !(landing.perfFrozenPassFrames > 0) ||
      typeof landing.perfPass !== "string" ||
      record.perf === null ||
      typeof record.perf !== "object"
    ) {
      continue;
    }
    const id = pageIdOf(record.cell, record.renderer, record.page, record.run);
    // The same gate as every proof verdict: a page that did not run, or whose
    // water or scene dial did not apply, is not judged.
    const stopped = pageStoppedReason(record);
    if (stopped !== null) {
      verdicts.push(
        notRunVerdict(`${id}:frozen-clock-no-ocean-pass`, stopped, {
          passName: landing.perfPass,
        }),
      );
      continue;
    }
    try {
      verdicts.push(
        frozenClockNoOceanPassVerdict(id, record, landing.perfPass),
      );
    } catch (error) {
      verdicts.push(
        notRunVerdict(
          `${id}:frozen-clock-no-ocean-pass`,
          `the verdict code threw: ${messageOf(error)}`,
        ),
      );
    }
  }
  return { verdicts, readings };
}
