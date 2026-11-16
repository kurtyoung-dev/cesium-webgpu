/**
 * The water path's settle rule: no capture the kit judges is taken while a page
 * with the enhanced ocean on is inside a wall-clock transition of the water path.
 * @purpose Settle piece for the landing stage and the frame-sequence step: the rule in one place (`WATER_SETTLE_MS`, `createSettleTracker`: a page is settled once its render pipeline cache has read 0 pending on every frame for that many milliseconds of page time, counted from the frame the zero run began, in wall-clock time, never in frames), the settle of a staged page whose globe has the enhanced ocean on (`settleWaterPage`, called by probe-landing-cells.mjs through lib/landing-water-proof-steps.mjs `settleStagedPage` for every staged page that is not a frame sequence, before its startup frames and any capture; a frame sequence applies the same tracker to its own frames; a page with no pending readout, WebGL, waits the same milliseconds on the clock alone), the one-frame page function both drive (`pageRenderSettleFrame`), and the direct check where the rig holds the wave epoch still (`stabilityOf`: two captures at least `WATER_STABILITY.gapMs` apart differ by no more than the measured repeat band; `withSecondCapture` takes it after every capture of a steady page on such a rig, within the steady band `WATER_STEADY_BAND`, and `captureStabilityStop` reads a capture that moved beyond it as NOT RUN `capture-not-settled` for the verdicts that read that capture). `waterSettleStop` names every settle that cannot vouch for its page: unread, timed out, a frame that threw, a WebGPU page settled on the clock alone.
 * @status ACTIVE
 *
 * WHY WALL-CLOCK TIME. The enhanced ocean's look is reached through a
 * cross-fade the renderer runs on `performance.now()` once the enhanced
 * pipelines are ready (600 ms, `Renderer/WebGPU/WebGPUGlobeSurfaceOceanTiers.ts`
 * `OCEAN_TRANSITION_DURATION_MS`; a flip of the enhanced ocean restarts it).
 * The page exposes no readout of the fade, so the kit waits on the clock: the
 * pending count reaching 0 starts the clock, and `WATER_SETTLE_MS` (1,500 ms)
 * of page time with 0 pending on every frame since is "settled". Five fast
 * frames after the pipelines resolved (about 70 ms) are inside the fade; one
 * frame after a 2 s pause, or 120 fast frames, are past it (round 3g, q1).
 *
 * THE DIRECT CHECK. Where the rig pins the wave epoch and the clock, two
 * settled captures of a page are the same picture: measured on the repaired
 * engine in Edge (pinned epoch, captures 0.46 s to 2.5 s apart) no channel
 * differed by more than 1 on any pixel. `WATER_STABILITY` is that repeat band;
 * a reference whose two captures differ beyond it is NOT RUN
 * `reference-not-settled` (lib/landing-water-proof-sequence.mjs). A steady
 * page's second capture is judged within `WATER_STEADY_BAND` instead: on real
 * pages one or two pixels twinkle by 2 or 3 levels between captures, while the
 * fade moves thousands.
 *
 * @module Tools/visual-regression/lib/water-settle
 */

import fs from "node:fs";

import { decodePng } from "../../lib/png-decode.mjs";
import { pageReadPendingPipelines } from "./landing-pipeline-wait.mjs";
import { changedPixels } from "./metrics/water-proof-metrics.mjs";

/** Page time (ms) with 0 pending on every frame that makes a page settled. */
export const WATER_SETTLE_MS = 1500;

/** The direct check: the gap between the two captures and the measured repeat band. */
export const WATER_STABILITY = Object.freeze({
  gapMs: 500,
  tolerance: 1,
  maxChangedPx: 0,
});

/**
 * The second capture's band on a steady page (`withSecondCapture`): a pair is
 * steady when at most `maxChangedShare` of the frame's pixels differ by more
 * than `tolerance` levels. Measured on the banked pairs of the water Edge
 * sitting (1280 x 720): the steady pages' pairs differ by 0 to 2 px beyond 1
 * level (a fixed sparkle at one screen pixel among them); a pair inside the
 * enhanced ocean's fade differs by 59 px at its tail (0.26 % of the blend
 * left) and by thousands before it. 0.001 % is 9 px of that frame. The
 * references of the frame sequences keep `WATER_STABILITY`.
 */
export const WATER_STEADY_BAND = Object.freeze({
  gapMs: 500,
  tolerance: 1,
  maxChangedShare: 0.00001,
});

/** The stage's settle bounds (page time and frames). */
export const WATER_SETTLE_DEADLINE_MS = 60_000;
export const WATER_SETTLE_MAX_FRAMES = 6000;

/**
 * PURE. The settle clock over a page's frames. `observe` takes one frame's
 * read-back (`pageTimeMs`, `pendingAfter`, `available`) and says whether the
 * page is settled as of that frame; `restart` is called at a change (a flip
 * restarts the fade).
 *
 * @param {number} [settleMs]
 * @returns {{observe: Function, restart: Function, state: Function}}
 */
export function createSettleTracker(settleMs = WATER_SETTLE_MS) {
  let zeroSinceMs = null;
  let settledAtMs = null;
  return {
    observe({ pageTimeMs, pendingAfter, available }) {
      if (available !== true || pendingAfter !== 0) {
        zeroSinceMs = null;
        settledAtMs = null;
        return false;
      }
      zeroSinceMs ??= pageTimeMs;
      if (settledAtMs === null && pageTimeMs - zeroSinceMs >= settleMs) {
        settledAtMs = pageTimeMs;
      }
      return settledAtMs !== null;
    },
    restart() {
      zeroSinceMs = null;
      settledAtMs = null;
    },
    state() {
      return { settleMs, zeroSinceMs, settledAtMs };
    },
  };
}

/**
 * PAGE SIDE. Whether the page is under the rule: the globe shows the enhanced
 * ocean. Self-contained.
 *
 * @returns {{enhanced: boolean, globeShow: boolean|null}}
 */
export function pageReadWaterPath() {
  const globe = globalThis.viewer?.scene?.globe;
  return {
    enhanced: globe?.enableEnhancedOcean === true,
    globeShow: globe ? globe.show !== false : null,
  };
}

/**
 * PAGE SIDE. One widget frame at the frozen clock, with the pending pipeline
 * count read before and after it and the page time after it. Self-contained;
 * the pending reader comes in as source text.
 *
 * @param {{readerSource: string}} args
 * @returns {Promise<{pageTimeMs: number, pendingBefore: number|null,
 *   pendingAfter: number|null, available: boolean, error?: string}>}
 */
export async function pageRenderSettleFrame({ readerSource }) {
  // eslint-disable-next-line no-new-func
  const read = new Function(`return (${readerSource})();`);
  const viewer = /** @type {any} */ (globalThis).viewer;
  const before = read();
  let error;
  try {
    viewer.scene.initializeFrame();
    viewer.scene.render(viewer.clock.currentTime);
  } catch (thrown) {
    error = String(thrown && thrown.message ? thrown.message : thrown);
  }
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const after = read();
  return {
    pageTimeMs: performance.now(),
    pendingBefore: before.pending,
    pendingAfter: after.pending,
    available: after.available === true,
    ...(error === undefined ? {} : { error }),
  };
}

/** The pending reader's source, as both page loops take it. */
export const PENDING_READER_SOURCE = pageReadPendingPipelines.toString();

/**
 * NODE SIDE. Settle a staged page whose globe has the enhanced ocean on:
 * render frames until the tracker says settled, or the deadline. A page
 * without the enhanced ocean is not under the rule and renders nothing. A
 * page whose renderer has no pending readout (WebGL) waits `settleMs` of page
 * time from its first frame (`pendingAvailable: false`).
 *
 * @param {{page: {evaluate: Function}, settleMs?: number,
 *   deadlineMs?: number, maxFrames?: number}} args
 * @returns {Promise<{applies: boolean, settleMs?: number, frames?: number,
 *   zeroSinceMs?: number|null, settledAtMs?: number|null, startedAtMs?: number,
 *   timedOut?: boolean, reason?: string}>}
 */
export async function settleWaterPage({
  page,
  settleMs = WATER_SETTLE_MS,
  deadlineMs = WATER_SETTLE_DEADLINE_MS,
  maxFrames = WATER_SETTLE_MAX_FRAMES,
}) {
  let path;
  try {
    path = await page.evaluate(pageReadWaterPath);
  } catch (error) {
    // A page that cannot answer has no globe to settle; the record says why.
    return {
      applies: false,
      unread: true,
      reason: `the water path could not be read: ${error?.message ?? error}`,
    };
  }
  if (path?.enhanced !== true) {
    return { applies: false, reason: "the enhanced ocean is off" };
  }
  const tracker = createSettleTracker(settleMs);
  let frames = 0;
  let startedAtMs = null;
  let settled = false;
  let lastMs = null;
  let clockOnlyFrames = 0;
  let renderErrors = 0;
  let firstRenderError = null;
  while (frames < maxFrames) {
    const frame = await page.evaluate(pageRenderSettleFrame, {
      readerSource: PENDING_READER_SOURCE,
    });
    frames++;
    startedAtMs ??= frame.pageTimeMs;
    lastMs = frame.pageTimeMs;
    if (typeof frame.error === "string") {
      renderErrors++;
      firstRenderError ??= frame.error.slice(0, 200);
    }
    // The readout is read on every frame: a frame without it waits on the clock.
    const available = frame.available === true;
    if (!available) {
      clockOnlyFrames++;
    }
    const done = available
      ? tracker.observe(frame)
      : frame.pageTimeMs - startedAtMs >= settleMs;
    if (done) {
      settled = true;
      break;
    }
    if (frame.pageTimeMs - startedAtMs >= deadlineMs) {
      break;
    }
  }
  return {
    applies: true,
    ...tracker.state(),
    pendingAvailable: clockOnlyFrames === 0,
    clockOnlyFrames,
    renderErrors,
    firstRenderError,
    frames,
    startedAtMs,
    lastMs,
    timedOut: !settled,
  };
}

/**
 * PURE. Why a staged page is NOT RUN by its settle receipt, or null, never
 * silent: a water path that could not be read (`water-path-unread`); a page
 * under the rule whose pipelines never read 0 pending for the rule's
 * milliseconds before the deadline (`water-not-settled`); a settle frame that
 * threw (`water-settle-render-error`); a WebGPU page whose pending readout was
 * missing on any settle frame, settled on the clock alone
 * (`water-settle-unread`; WebGL has no readout and waits on the clock).
 *
 * @param {object|null|undefined} receipt `settleWaterPage`'s answer.
 * @param {{rendererType?: string}} [page]
 * @returns {string|null}
 */
export function waterSettleStop(receipt, { rendererType } = {}) {
  if (receipt?.unread === true) {
    return `water-path-unread: ${receipt.reason}`;
  }
  if (receipt?.applies !== true) {
    return null;
  }
  if (receipt.timedOut === true) {
    return `water-not-settled: the pipelines did not read 0 pending for ${receipt.settleMs} ms of page time within ${receipt.frames} frames (${(receipt.lastMs ?? 0) - (receipt.startedAtMs ?? 0)} ms)`;
  }
  if ((receipt.renderErrors ?? 0) > 0) {
    return `water-settle-render-error: ${receipt.renderErrors} settle frame(s) threw (first: ${receipt.firstRenderError})`;
  }
  if (rendererType === "webgpu" && (receipt.clockOnlyFrames ?? 0) > 0) {
    return `water-settle-unread: the WebGPU page's pending pipelines could not be read on ${receipt.clockOnlyFrames} of ${receipt.frames} settle frames, so it settled on the clock alone`;
  }
  return null;
}

/**
 * Whether a capture of a page takes the direct check's second capture: a
 * steady page (`capture` or `camera-steps`) under the settle rule on a rig
 * that pins the wave epoch.
 *
 * @param {{rig: object, record: object, kind: string}} input
 * @returns {boolean}
 */
export function secondCaptureApplies({ rig, record, kind }) {
  return (
    (kind === "capture" || kind === "camera-steps") &&
    rig?.dials?.waterSimulationEpoch !== undefined &&
    record?.stage?.waterSettle?.applies === true
  );
}

/**
 * NODE SIDE. Wrap a page's capture so that, where `secondCaptureApplies`,
 * every capture is followed by frames for the stability gap of page time and
 * a second capture (`<name>-stable`), the two compared within the steady band
 * (`WATER_STEADY_BAND`) onto `record.captureStability` (one row per capture,
 * with the pixel counts the verdicts judge it by). The first capture is what
 * the caller gets.
 *
 * @param {{page: {evaluate: Function}, rig: object, record: object,
 *   kind: string, capture: Function}} input
 * @returns {Function}
 */
export function withSecondCapture({ page, rig, record, kind, capture }) {
  return async (name) => {
    const shot = await capture(name);
    if (!secondCaptureApplies({ rig, record, kind })) {
      return shot;
    }
    let frames = 0;
    let fromMs = null;
    let atMs = null;
    while (
      frames < 600 &&
      (fromMs === null || atMs - fromMs < WATER_STEADY_BAND.gapMs)
    ) {
      const frame = await page.evaluate(pageRenderSettleFrame, {
        readerSource: PENDING_READER_SOURCE,
      });
      frames++;
      fromMs ??= frame.pageTimeMs;
      atMs = frame.pageTimeMs;
    }
    const again = await capture(`${name}-stable`);
    const row = {
      name: shot?.name ?? name,
      again: again?.name ?? null,
      gapMs: (atMs ?? 0) - (fromMs ?? 0),
      frames,
    };
    try {
      Object.assign(
        row,
        stabilityOf(
          decodePng(fs.readFileSync(shot.path)),
          decodePng(fs.readFileSync(again.path)),
          WATER_STEADY_BAND,
        ),
      );
    } catch (error) {
      Object.assign(row, {
        stable: false,
        reason: `the captures could not be compared (${error?.message ?? error})`,
      });
    }
    (record.captureStability ??= []).push(row);
    return shot;
  };
}

/** A capture's name: its own, or its file's name without `.png`. */
const captureNameOf = (capture) =>
  typeof capture?.name === "string" && capture.name !== ""
    ? capture.name
    : typeof capture?.path === "string"
      ? capture.path.replace(/^.*[\\/]/, "").replace(/\.png$/i, "")
      : null;

/** A frame's pixel count from a capture record's size, or null. */
const pixelsOf = (capture) =>
  Number.isInteger(capture?.width) &&
  Number.isInteger(capture?.height) &&
  capture.width > 0 &&
  capture.height > 0
    ? capture.width * capture.height
    : null;

/**
 * PURE. Why a capture of a steady page is not settled by the direct check, or
 * null: a second capture of it (a `record.captureStability` row of the same
 * name) under the gap, not compared, or differing beyond the steady band
 * (`capture-not-settled`). Each row is judged here from its pixel counts, not
 * from the `stable` the probe wrote, so a banked record reads under the band
 * of the code that judges it: the pixels beyond `tolerance` against
 * `maxChangedShare` of the frame (the row's `totalPx`, else the capture's
 * size, else the page capture's; with no size only 0 px is steady). A row
 * counted at another tolerance is not judged steady. With no capture given,
 * every row of the page is read.
 *
 * @param {object} record A page record.
 * @param {object} [capture] The capture a verdict is about to read.
 * @param {{gapMs: number, tolerance: number, maxChangedShare: number}} [band]
 * @returns {string|null}
 */
export function captureStabilityStop(
  record,
  capture = undefined,
  band = WATER_STEADY_BAND,
) {
  const all = Array.isArray(record?.captureStability)
    ? record.captureStability
    : [];
  const name = capture === undefined ? null : captureNameOf(capture);
  const rows =
    capture === undefined ? all : all.filter((row) => row?.name === name);
  for (const row of rows) {
    const totalPx =
      (Number.isInteger(row.totalPx) && row.totalPx > 0 ? row.totalPx : null) ??
      pixelsOf(capture) ??
      pixelsOf(record?.capture);
    const limit =
      totalPx === null ? 0 : Math.floor(band.maxChangedShare * totalPx);
    const tolerance = row.tolerance ?? WATER_STABILITY.tolerance;
    const counted =
      typeof row.changedPx === "number" && Number.isFinite(row.changedPx);
    const late = row.gapMs >= band.gapMs;
    if (
      late &&
      counted &&
      tolerance === band.tolerance &&
      row.changedPx <= limit
    ) {
      continue;
    }
    const why = [
      row.reason,
      tolerance === band.tolerance
        ? null
        : `counted beyond ${tolerance}, not ${band.tolerance}`,
      late ? null : `under the ${band.gapMs} ms gap`,
    ].filter((part) => typeof part === "string" && part !== "");
    return `capture-not-settled: the capture "${row.name}" and its second capture ${Math.round(row.gapMs)} ms later differ (${row.changedPx ?? "?"} px beyond ${tolerance}, max delta ${row.maxDelta ?? "?"}; the steady band allows ${limit} of ${totalPx ?? "?"} px${why.length > 0 ? `; ${why.join("; ")}` : ""})`;
  }
  return null;
}

/**
 * PURE. The direct check of two captures of a pinned-epoch page.
 *
 * A band gives its limit as `maxChangedPx`, or as `maxChangedShare` of the
 * frame's pixels (`WATER_STEADY_BAND`).
 *
 * @param {object} first The earlier capture's image.
 * @param {object} second The later capture's image.
 * @param {{tolerance: number, maxChangedPx?: number,
 *   maxChangedShare?: number}} [band]
 * @returns {{stable: boolean, changedPx: number|null, maxDelta: number|null,
 *   totalPx?: number, tolerance?: number, reason?: string}}
 */
export function stabilityOf(first, second, band = WATER_STABILITY) {
  let result;
  try {
    result = changedPixels(first, second, { tolerance: band.tolerance });
  } catch (error) {
    result = { measured: false, reason: String(error?.message ?? error) };
  }
  if (result.measured !== true) {
    return {
      stable: false,
      changedPx: null,
      maxDelta: null,
      reason: result.reason,
    };
  }
  const limit =
    band.maxChangedPx ?? Math.floor(band.maxChangedShare * result.totalPx);
  return {
    stable: result.changedPx <= limit,
    changedPx: result.changedPx,
    maxDelta: result.maxDelta,
    ...(band.maxChangedPx === undefined
      ? { totalPx: result.totalPx, tolerance: band.tolerance }
      : {}),
  };
}
