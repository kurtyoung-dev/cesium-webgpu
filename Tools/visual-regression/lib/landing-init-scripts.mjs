/**
 * The page init scripts a landing cell's page needs, installed in one place,
 * and the records the opt-in ones leave to read back.
 * @purpose Installs the init scripts a landing cell's page runs before any page script (the WebGPU error gate, the GPU device census, the cloud probe harness, and for a cell that opts in the bind-group-layout census, the default-limits device dial, the engine engagement flags, the cloud reconstruction timeline and the cloud lifecycle recorder of lib/cloud-lifecycle-steps.mjs) and reads the opt-in records back (readCellInitRecords, the cloud lifecycle step last, since its teardown destroys the viewer), installs and reads the --readers page readers (installReaderInitScripts, readReaderRecords), so the probe holds no per-script branching and a cell without an opt-in field installs no new script and gets no new record field; plus, for an identity cell, the render-loop hold (installRenderLoopHold): an init script that turns the Viewer's own render loop and request-render mode off the moment the page assigns `window.viewer`, chained to any `window.viewer` accessor another init script holds, and records the scene's frame number at each assignment.
 * @status ACTIVE
 *
 * OPT-INS ARE CELL TABLE FIELDS. `layoutCensus` (a non-empty list of bind
 * group layout labels) installs `lib/bind-group-layout-census.mjs`;
 * `deviceLimits: "webgpu-default"` installs `lib/device-limits-dial.mjs`. Both
 * go in front of the page's own scripts, because a layout created or a device
 * requested before the script ran would be invisible to it.
 *
 * THE RENDER-LOOP HOLD (identity cells). The CesiumViewer page builds its
 * Viewer with the default render loop on, so without the hold it draws frames
 * at its own clock and home camera until the stage turns the loop off, and
 * what those frames create (textures, requests, pipelines) differs from run to
 * run. The hold holds `window.viewer` as an accessor: when the page assigns a
 * Viewer, the script sets `useDefaultRenderLoop` and
 * `scene.requestRenderMode` false before the loop's first animation frame and
 * records the scene's frame number then, in `__landingRenderLoopHold`. Every
 * assignment is held (a renderer switch assigns a new Viewer). Two
 * `Object.defineProperty` accessors on one name do not compose, so the hold
 * reads the descriptor present when it installs and chains to it: the setter
 * passes the value on to the earlier setter and the getter reads through the
 * earlier getter, so the switch dials' init script
 * (`lib/landing-switch-dials.mjs`, which chains the same way) and the hold
 * both act on one assignment whichever is installed first.
 *
 * @module Tools/visual-regression/lib/landing-init-scripts
 */

import { errorGateInit } from "../../lib/webgpu-error-gate.mjs";
import {
  BIND_GROUP_LAYOUT_CENSUS_INIT_SOURCE,
  readBindGroupLayoutCensus,
} from "./bind-group-layout-census.mjs";
import { installCloudProbeHarness } from "./cloud-probe-harness.mjs";
import {
  DEVICE_LIMITS_DIAL_INIT_SOURCE,
  DEVICE_LIMITS_MODE,
  readDeviceLimits,
} from "./device-limits-dial.mjs";
import {
  readCloudEngagement,
  wantsEngagement,
} from "./cloud-engagement-read.mjs";
import { readReconstructionTimeline } from "./cloud-reconstruction-timeline.mjs";
import {
  installCloudLifecycleInit,
  readCloudLifecycleRecords,
} from "./cloud-lifecycle-steps.mjs";
import {
  GPU_DEVICE_CENSUS_INIT_SOURCE,
  GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE,
} from "./gpu-device-census.mjs";
import {
  attachReaderListeners,
  readCaptureReaders,
  readerInitSources,
  readersOf,
} from "./landing-page-readers.mjs";

/**
 * Whether a cell asks for the layout census.
 *
 * @param {object} cell A landing cell table entry.
 * @returns {boolean}
 */
export function wantsLayoutCensus(cell) {
  return Array.isArray(cell?.layoutCensus) && cell.layoutCensus.length > 0;
}

/**
 * Whether a cell asks for the default-limits device.
 *
 * @param {object} cell A landing cell table entry.
 * @returns {boolean}
 */
export function wantsDefaultLimits(cell) {
  return cell?.deviceLimits === DEVICE_LIMITS_MODE;
}

/**
 * Whether a cell records the cloud reconstruction start-up timeline.
 *
 * @param {object} cell A landing cell table entry.
 * @returns {boolean}
 */
export function wantsReconstructionTimeline(cell) {
  return cell?.reconstructionTimeline === true;
}

/**
 * Whether a cell records the cloud startup trace: the interval of each cloud
 * shader and pipeline call, kept beside the device census.
 *
 * @param {object} cell A landing cell table entry.
 * @returns {boolean}
 */
export function wantsCloudStartupTrace(cell) {
  return cell?.cloudStartupTrace === true;
}

/** The global the render-loop hold keeps its record in (the fake browser's marker). */
export const RENDER_LOOP_HOLD_MARKER = "__landingRenderLoopHold";

/**
 * Whether a cell's page holds the Viewer's own render loop from the moment the
 * page assigns `window.viewer`: every identity cell.
 *
 * @param {object} cell A landing cell table entry.
 * @returns {boolean}
 */
export function wantsRenderLoopHold(cell) {
  return cell?.identity === true;
}

/**
 * PAGE SIDE (init script). Hold `window.viewer` as an accessor, chained to the
 * accessor already present, and on every assignment of a Viewer turn its
 * default render loop and the scene's request-render mode off, recording the
 * scene's frame number at that moment in `__landingRenderLoopHold.assignments`.
 * Self-contained.
 */
export function installRenderLoopHoldInit() {
  const w = /** @type {any} */ (globalThis);
  const state = w.__landingRenderLoopHold || (w.__landingRenderLoopHold = {});
  if (state.installed === true) {
    return;
  }
  state.installed = true;
  state.assignments = state.assignments || [];
  const errorText = (error) =>
    String(error && error.message ? error.message : error);
  const holdLoop = (viewer, at) => {
    const scene = viewer.scene;
    const frameState = scene && scene.frameState;
    const row = {
      at,
      frameNumber:
        frameState && typeof frameState.frameNumber === "number"
          ? frameState.frameNumber
          : null,
      defaultRenderLoopWas:
        typeof viewer.useDefaultRenderLoop === "boolean"
          ? viewer.useDefaultRenderLoop
          : null,
      requestRenderModeWas:
        scene && typeof scene.requestRenderMode === "boolean"
          ? scene.requestRenderMode
          : null,
    };
    try {
      viewer.useDefaultRenderLoop = false;
      if (scene) {
        scene.requestRenderMode = false;
      }
    } catch (error) {
      row.reason = `assignment threw: ${errorText(error)}`;
    }
    row.held =
      viewer.useDefaultRenderLoop === false &&
      (!scene || scene.requestRenderMode === false);
    state.assignments.push(row);
  };
  // The accessor (or value) present before this script: chained, never lost.
  const previous = Object.getOwnPropertyDescriptor(w, "viewer");
  const chained = !!previous && (!!previous.get || !!previous.set);
  let held = previous && !chained ? previous.value : undefined;
  if (held && typeof held === "object") {
    holdLoop(held, "install");
  }
  Object.defineProperty(w, "viewer", {
    configurable: true,
    enumerable: true,
    get() {
      return chained && previous.get ? previous.get.call(w) : held;
    },
    set(value) {
      if (chained && previous.set) {
        previous.set.call(w, value);
      }
      held = value;
      if (value && typeof value === "object") {
        holdLoop(value, "viewer-assigned");
      }
    },
  });
}

/** The render-loop hold as init-script source text. */
export const RENDER_LOOP_HOLD_INIT_SOURCE = `(${installRenderLoopHoldInit.toString()})();`;

/**
 * Install the render-loop hold on a cell's page before it loads, when the cell
 * wants it ({@link wantsRenderLoopHold}); otherwise install nothing.
 *
 * @param {object} page A Playwright page.
 * @param {object} cell A landing cell table entry.
 * @returns {Promise<boolean>} Whether the hold was installed.
 */
export async function installRenderLoopHold(page, cell) {
  if (!wantsRenderLoopHold(cell)) {
    return false;
  }
  await page.addInitScript({ content: RENDER_LOOP_HOLD_INIT_SOURCE });
  return true;
}

/**
 * Install what a cell's page needs, before the page loads: the always-on
 * scripts, then the opt-in ones. The identity cell's window.onmessage sentinel
 * stays with the probe, which also reads it.
 *
 * @param {object} page A Playwright page.
 * @param {object} cell A landing cell table entry.
 * @returns {Promise<void>}
 */
export async function installLandingInitScripts(page, cell) {
  await page.addInitScript(errorGateInit);
  await page.addInitScript({ content: GPU_DEVICE_CENSUS_INIT_SOURCE });
  if (wantsCloudStartupTrace(cell)) {
    await page.addInitScript({
      content: GPU_DEVICE_CLOUD_COMPILE_TRACE_INIT_SOURCE,
    });
  }
  await page.addInitScript(installCloudProbeHarness);
  if (wantsLayoutCensus(cell)) {
    await page.addInitScript({ content: BIND_GROUP_LAYOUT_CENSUS_INIT_SOURCE });
  }
  if (wantsDefaultLimits(cell)) {
    await page.addInitScript({ content: DEVICE_LIMITS_DIAL_INIT_SOURCE });
  }
  await installCloudLifecycleInit(page, cell);
}

/**
 * Install what the opt-in page readers (`--readers`, `lib/landing-page-readers.mjs`)
 * need before the page loads: init scripts, and the request listener of the
 * `requests` reader. With no reader named, and a cell that is not an identity
 * cell, nothing is installed.
 *
 * @param {object} page A Playwright page.
 * @param {{readers?: string}} [options] The probe options.
 * @param {object|null} [cell] The page's landing cell table entry; an
 *   identity cell turns its own readers on.
 * @returns {Promise<void>}
 */
export async function installReaderInitScripts(
  page,
  options = {},
  cell = null,
) {
  const readers = readersOf(options, cell);
  for (const content of readerInitSources(readers)) {
    await page.addInitScript({ content });
  }
  attachReaderListeners(page, readers);
}

/**
 * The page-record fields the opt-in scripts leave: `layoutCensus` (the rows of
 * the cell's labels) and `deviceLimits` (what the page asked for, what the
 * device reports, and the comparison with the WebGPU defaults) and `engagement`
 * (the engine's own engagement flags the cell names, `lib/cloud-engagement-read.mjs`)
 * and `reconstructionTimeline` (the per-frame start-up record the stage step
 * left, `lib/cloud-reconstruction-timeline.mjs`, read at capture, which also
 * removes its listener).
 * A cell with no opt-in yields an empty object.
 *
 * @param {object} page A Playwright page.
 * @param {object} cell A landing cell table entry.
 * @returns {Promise<{layoutCensus?: object, deviceLimits?: object,
 *   engagement?: object, reconstructionTimeline?: object}>}
 */
export async function readCellInitRecords(page, cell) {
  const records = {};
  if (wantsLayoutCensus(cell)) {
    records.layoutCensus = await readBindGroupLayoutCensus(
      page,
      cell.layoutCensus,
    );
  }
  if (wantsDefaultLimits(cell)) {
    records.deviceLimits = await readDeviceLimits(page);
  }
  if (wantsEngagement(cell)) {
    records.engagement = await readCloudEngagement(page, cell.engagement);
  }
  if (wantsReconstructionTimeline(cell)) {
    records.reconstructionTimeline = await readReconstructionTimeline(page);
  }
  // Last: the teardown step of a cloud lifecycle cell destroys the viewer.
  Object.assign(records, await readCloudLifecycleRecords(page, cell));
  return records;
}

/**
 * The capture-time records of the opt-in page readers, under `readers`; an
 * empty object when no reader is named.
 *
 * @param {object} page A Playwright page.
 * @param {{readers?: string}} [options] The probe options.
 * @param {object|null} [cell] The page's landing cell table entry.
 * @param {object|null} [record] The page record so far (a frame sequence's
 *   scene frame numbers, for a cell's encoder-calls sequence window).
 * @returns {Promise<{readers?: object}>}
 */
export async function readReaderRecords(
  page,
  options = {},
  cell = null,
  record = null,
) {
  const readers = readersOf(options, cell);
  return readers.length > 0
    ? { readers: await readCaptureReaders(page, readers, { cell, record }) }
    : {};
}
