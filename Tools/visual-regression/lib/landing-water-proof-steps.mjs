/**
 * The page reads a water proof cell takes after its capture: the FFT core's
 * projected boundary, the frustum split and the geoid receipt; and the water
 * path's settle every staged page passes through.
 * @purpose Step piece for probe-landing-cells.mjs's water proof cells (lib/landing-water-proof-cells.mjs): right after the stage, the water path's settle of every page (`settleStagedPage`, lib/water-settle.mjs: no capture judged inside the enhanced ocean's wall-clock cross-fade); after the capture of a page whose cell declares `fftCore`, reads the FFT core boundary (lib/fft-core-reader.mjs); after the capture of a page whose cell declares `frustumSplits: true`, reads the frustum split, the rows it crosses on the sea and the ground and the packed depth (lib/frustum-split-reader.mjs); on a page its cell names in `geoidReceipt.pages`, compares the engine's geoid and the ocean facade's undulation at the camera with the N the stage's synthetic terrain baked (lib/synthetic-terrain-provider.mjs `pageGeoidReceipt`), or records why it could not; the camera-steps kind's page (lib/camera-steps.mjs) named after the page, and the frame-sequence kind's page (lib/frame-sequence-steps.mjs), whose last captured frame is the page's capture.
 * @status ACTIVE
 *
 * The receipt reads the baked N from the stage record (`staged.syntheticTerrain`,
 * written by lib/landing-stage-extensions.mjs): a page that staged no geoid sea
 * has nothing to compare and says so (`available: false`), which its verdict
 * reads as NOT RUN.
 *
 * The camera-steps page hands the verdicts the record `runCameraSteps` returns:
 * each step's offsets are metres along the ORIGIN's true east and north, and
 * its `ocean` carries the ocean patch's own frame (`a0East`, `a0North`,
 * `a0Up`), which is the true east-north-up at the first anchor and is carried,
 * not reset, at each rebase (lib/camera-steps.mjs, "WHICH EAST"). A verdict that
 * names an east names which of the two it means.
 *
 * @module Tools/visual-regression/lib/landing-water-proof-steps
 */

import { runCameraSteps } from "./camera-steps.mjs";
import {
  FRAME_SEQUENCE_DIAL,
  runFrameSequence,
} from "./frame-sequence-steps.mjs";
import { readFftCore } from "./fft-core-reader.mjs";
import { readFrustumSplits } from "./frustum-split-reader.mjs";
import { pageGeoidReceipt } from "./synthetic-terrain-provider.mjs";
import { settleWaterPage, waterSettleStop } from "./water-settle.mjs";

/** Where the page imports Cesium from (the landing stage's module URL). */
export const WATER_PROOF_MODULE_URL = "/Build/CesiumUnminified/index.js";

/**
 * NODE SIDE. The water path's settle rule (lib/water-settle.mjs) for a staged
 * landing page, after the stage and its renderer and dial checks and before
 * its startup frames: every page the probe runs passes here. A page whose
 * globe has the enhanced ocean on renders frames until it has read 0 pending
 * for the rule's milliseconds of page time; a frame sequence applies the same
 * rule to its own frames (its changes restart the clock), so it is passed over
 * here. The receipt is `staged.waterSettle`, kept for a page under the rule
 * or whose water path could not be read (a page outside the rule carries
 * none); the answer is the page's NOT RUN reason when the settle timed out
 * (`water-not-settled`), else null.
 *
 * @param {{page: {evaluate: Function}, rig: object, staged: object}} input
 * @returns {Promise<string|null>} Why the page is NOT RUN, or null.
 */
export async function settleStagedPage({ page, rig, staged }) {
  const receipt =
    rig?.dials?.[FRAME_SEQUENCE_DIAL] === undefined
      ? await settleWaterPage({ page })
      : null;
  if (receipt?.applies === true || receipt?.unread === true) {
    staged.waterSettle = receipt;
  }
  return waterSettleStop(receipt, { rendererType: staged.rendererType });
}

/**
 * NODE SIDE. The proof reads of one page, after its capture.
 *
 * @param {object} input
 * @param {{evaluate: Function}} input.page
 * @param {object} input.cell The page's LANDING_CELLS row.
 * @param {{page: string}} input.entry The planned page.
 * @param {object} input.staged The stage's answer (`record.stage`).
 * @returns {Promise<{fftCore?: object, frustumSplits?: object,
 *   geoidReceipt?: object}>}
 */
export async function runWaterProofPageReads({ page, cell, entry, staged }) {
  const out = {};
  if (cell?.fftCore === true) {
    out.fftCore = await readFftCore(page, {
      moduleUrl: WATER_PROOF_MODULE_URL,
    });
  }
  // A reading only: the frustum split of the captured frame and the rows it
  // crosses on the sea and the ground (lib/frustum-split-reader.mjs). The page
  // is read only when the cell asks for it.
  if (cell?.frustumSplits === true) {
    out.frustumSplits = await readFrustumSplits(page, {
      moduleUrl: WATER_PROOF_MODULE_URL,
    });
  }
  const receiptPages = cell?.geoidReceipt?.pages ?? [];
  if (receiptPages.includes(entry?.page)) {
    const baked = staged?.syntheticTerrain?.bakedAt ?? null;
    out.geoidReceipt =
      baked === null
        ? {
            available: false,
            reason:
              "the page staged no geoid-sea synthetic terrain: there is no baked N to compare",
          }
        : await page.evaluate(pageGeoidReceipt, {
            moduleUrl: WATER_PROOF_MODULE_URL,
            lon: baked.lon,
            lat: baked.lat,
            bakedMeters: baked.geoidMeters,
          });
  }
  return out;
}

/**
 * NODE SIDE. A camera-steps page: the steps (each with its capture), then the
 * page's own end capture, which is the frame the arm compare reads. A page
 * whose rig carries the `frameSequence` step dial (the `frame-sequence` kind,
 * which the probe routes here with the camera-steps kind) runs the frame
 * sequence instead: every frame is captured, and the last captured frame is the
 * page's capture.
 *
 * @param {object} input
 * @param {{evaluate: Function}} input.page
 * @param {object} input.rig The staged rig (variant laid over).
 * @param {(frames: number) => Promise<unknown>} input.settle
 * @param {(name: string) => Promise<object>} input.capture
 * @param {string} input.base The capture name stem of the page.
 * @returns {Promise<{cameraSteps: object, capture: object}>}
 */
export async function runCameraStepsPage({ page, rig, settle, capture, base }) {
  if (rig?.dials?.[FRAME_SEQUENCE_DIAL] !== undefined) {
    const frameSequence = await runFrameSequence({ page, rig, capture, base });
    const captured = frameSequence.frames.filter((f) => f.capture !== null);
    return {
      frameSequence,
      capture: captured.at(-1)?.capture ?? (await capture(`${base}-end`)),
    };
  }
  const steps = await runCameraSteps({
    page,
    rig,
    settle,
    capture,
    base,
    moduleUrl: WATER_PROOF_MODULE_URL,
  });
  return { ...steps, capture: await capture(`${base}-end`) };
}
