/**
 * The frame-sequence step: renders a staged page frame by frame, applies named
 * changes at named moments (a frame number, or "the pipelines have resolved"),
 * and records and captures every frame until the pipelines have resolved after
 * the last change and a set number of frames more have passed, or a maximum.
 * @purpose Step piece for probe-landing-cells.mjs's `frame-sequence` kind: `frameSequenceViolations` (the `frameSequence` step dial's validator, refused in Node before a browser through the stage extension), `pageRenderSequenceFrame` (one widget frame at the frozen clock with the render pipeline cache's pending count read before and after it, and the page time), and `runFrameSequence` (the Node-side driver: applies each change through lib/frame-sequence-dials.mjs between two frames, captures every frame through the probe's own capture, and returns a record whose every frame carries its number, the page time, the changes applied so far and the pending pipeline counts).
 * @status ACTIVE
 *
 * THE DIAL. `frameSequence` on a rig or a variant:
 *   {warmupFrames?: integer >= 0 (default 0): frames rendered before the first
 *      change may apply,
 *    changes?: [{label: unique non-empty string,
 *                at: "resolved" | {frame: integer >= 0},
 *                afterFrames?: integer >= 0 (default 0; with "resolved": the
 *                  frames rendered after the resolution before the change),
 *                dials: an object of lib/frame-sequence-dials.mjs change dials}]
 *      (at most 4, in order; a frame number is not below the one before),
 *    afterResolvedFrames?: integer >= 0 (default 3): frames rendered after the
 *      pipelines resolved following the last change (or the start),
 *    maxFrames?: integer 1..600 (default 240): the most frames the sequence
 *      renders,
 *    settleReads?: integer >= 1 (default 1): consecutive frames reading 0
 *      pending after them that count as "resolved",
 *    captureFrom?: "start" | "first-change" | "last" (default "start"; "last"
 *      captures only the frame the sequence stops on: a reference page),
 *    stability?: boolean (with "last" only: frames for
 *      lib/water-settle.mjs `WATER_STABILITY.gapMs` of page time after that
 *      capture, then a second capture, `record.stability`, the direct check of
 *      a pinned-epoch reference)}.
 *
 * "RESOLVED" IS "SETTLED". The water path's settle rule (lib/water-settle.mjs,
 * the one place it lives): the render pipeline cache's pending count read
 * right after a frame (lib/landing-pipeline-wait.mjs `pageReadPendingPipelines`)
 * is 0 on every frame for `WATER_SETTLE_MS` of page time, counted from the
 * frame the zero run began, and on at least `settleReads` frames, all since the
 * latest change (or the start): a change restarts the clock, as a flip restarts
 * the renderer's cross-fade. Each frame records whether it was `settled`; the
 * frames between a change and the settle are the window a leg observes. A page
 * without the cache (WebGL) never settles: its sequence ends at `maxFrames`,
 * and the record says so (`pendingAvailable: false`).
 *
 * ONE FRAME. `pageRenderSequenceFrame` reads the pending count, runs
 * `scene.initializeFrame()` and `scene.render()` at the frozen clock and waits
 * one animation frame (the landing frame driver's widget frame,
 * lib/landing-page-frames.mjs), then reads the count again: `pendingBefore`
 * counts pipelines that were not ready when the frame was drawn (a tile may
 * have drawn a fallback in it), `pendingAfter` counts those the frame left
 * pending (new requests included). The capture is taken after the frame and
 * before the next one, so it is that frame.
 *
 * THE RECORD (`record.frameSequence`). `{spec, settleMs, frames: [{index,
 * pageTimeMs, pendingBefore, pendingAfter, changes: [labels applied before this
 * frame], settled, capture: (the probe's capture record) | null}], stability?:
 * {gapMs, frames, capture}, changes: [{label,
 * appliedBeforeFrame, pageTimeMs, dials, notApplied}], notApplied: [every
 * change dial that did not apply, as "<label>:<dial>"], resolvedAtFrame:
 * (the frame at which the pipelines resolved after the last change) | null,
 * stop: {reason: "resolved" | "max-frames" | "unapplied-change", frames},
 * pendingAvailable}`. A change whose `at` never comes (the pipelines never
 * resolve) is not applied; the record lists it under `notApplied` as
 * `"<label>:never-applied"`, and every verdict that reads the sequence is then
 * NOT RUN.
 *
 * @module Tools/visual-regression/lib/frame-sequence-steps
 */

import {
  FRAME_SEQUENCE_CHANGE_DIALS,
  frameSequenceDialViolations,
  pageApplySequenceDials,
} from "./frame-sequence-dials.mjs";
import {
  PENDING_READER_SOURCE,
  WATER_STABILITY,
  createSettleTracker,
  pageRenderSettleFrame,
} from "./water-settle.mjs";

/** The step dial's name on a rig or a variant. */
export const FRAME_SEQUENCE_DIAL = "frameSequence";

/** The defaults of the step dial. */
export const FRAME_SEQUENCE_DEFAULTS = Object.freeze({
  warmupFrames: 0,
  afterResolvedFrames: 3,
  maxFrames: 240,
  settleReads: 1,
  captureFrom: "start",
});

/** The most frames a sequence may render, and the most changes it may make. */
export const FRAME_SEQUENCE_MAX_FRAMES = 600;
export const FRAME_SEQUENCE_MAX_CHANGES = 4;

const SPEC_KEYS = Object.freeze([
  "warmupFrames",
  "changes",
  "afterResolvedFrames",
  "maxFrames",
  "settleReads",
  "captureFrom",
  "stability",
]);
const CHANGE_KEYS = Object.freeze(["label", "at", "afterFrames", "dials"]);

const isCount = (v) => Number.isInteger(v) && v >= 0;
const isPlainObject = (v) =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype ||
    Object.getPrototypeOf(v) === null);

/**
 * PURE. What is wrong with a `frameSequence` dial; an empty array when nothing is.
 *
 * @param {unknown} spec The dial value.
 * @returns {string[]} One sentence per violation.
 */
export function frameSequenceViolations(spec) {
  if (!isPlainObject(spec)) {
    return ["frameSequence must be an object"];
  }
  const s = /** @type {Record<string, any>} */ (spec);
  const out = [];
  for (const key of Object.keys(s)) {
    if (!SPEC_KEYS.includes(key)) {
      out.push(`${key} is not a frameSequence field`);
    }
  }
  for (const key of ["warmupFrames", "afterResolvedFrames"]) {
    if (s[key] !== undefined && !isCount(s[key])) {
      out.push(`${key} must be an integer >= 0`);
    }
  }
  if (
    s.maxFrames !== undefined &&
    !(
      Number.isInteger(s.maxFrames) &&
      s.maxFrames >= 1 &&
      s.maxFrames <= FRAME_SEQUENCE_MAX_FRAMES
    )
  ) {
    out.push(`maxFrames must be an integer in 1..${FRAME_SEQUENCE_MAX_FRAMES}`);
  }
  if (
    s.settleReads !== undefined &&
    !(Number.isInteger(s.settleReads) && s.settleReads >= 1)
  ) {
    out.push("settleReads must be an integer >= 1");
  }
  if (
    s.captureFrom !== undefined &&
    !["start", "first-change", "last"].includes(s.captureFrom)
  ) {
    out.push('captureFrom must be "start", "first-change" or "last"');
  }
  if (s.stability !== undefined) {
    if (typeof s.stability !== "boolean") {
      out.push("stability must be a boolean");
    } else if (s.stability && s.captureFrom !== "last") {
      out.push('stability applies to captureFrom "last" only');
    }
  }
  if (
    s.captureFrom === "first-change" &&
    !(Array.isArray(s.changes) && s.changes.length > 0)
  ) {
    out.push('captureFrom "first-change" needs a change');
  }
  const maxFrames = s.maxFrames ?? FRAME_SEQUENCE_DEFAULTS.maxFrames;
  if (s.changes !== undefined) {
    if (!Array.isArray(s.changes)) {
      out.push("changes must be an array");
    } else {
      if (s.changes.length > FRAME_SEQUENCE_MAX_CHANGES) {
        out.push(`at most ${FRAME_SEQUENCE_MAX_CHANGES} changes`);
      }
      const labels = new Set();
      let lastFrame = -1;
      for (const [index, change] of s.changes.entries()) {
        const at = `changes[${index}]`;
        if (!isPlainObject(change)) {
          out.push(`${at} must be an object`);
          continue;
        }
        for (const key of Object.keys(change)) {
          if (!CHANGE_KEYS.includes(key)) {
            out.push(`${at}.${key} is not a change field`);
          }
        }
        if (typeof change.label !== "string" || change.label === "") {
          out.push(`${at}.label must be a non-empty string`);
        } else if (labels.has(change.label)) {
          out.push(`${at}.label "${change.label}" is not unique`);
        } else {
          labels.add(change.label);
        }
        if (change.at === "resolved") {
          // A change at "resolved" follows the frames before it.
        } else if (isPlainObject(change.at) && isCount(change.at.frame)) {
          if (Object.keys(change.at).length !== 1) {
            out.push(`${at}.at takes only "frame"`);
          }
          if (change.at.frame < lastFrame) {
            out.push(
              `${at}.at.frame ${change.at.frame} is before the change before it (${lastFrame})`,
            );
          }
          if (change.at.frame >= maxFrames) {
            out.push(
              `${at}.at.frame ${change.at.frame} is not below maxFrames ${maxFrames}`,
            );
          }
          lastFrame = Math.max(lastFrame, change.at.frame);
        } else {
          out.push(`${at}.at must be "resolved" or {frame: integer >= 0}`);
        }
        if (change.afterFrames !== undefined) {
          if (!isCount(change.afterFrames)) {
            out.push(`${at}.afterFrames must be an integer >= 0`);
          } else if (change.at !== "resolved") {
            out.push(`${at}.afterFrames applies to at "resolved" only`);
          }
        }
        if (
          !isPlainObject(change.dials) ||
          Object.keys(change.dials).length === 0
        ) {
          out.push(`${at}.dials must be a non-empty object`);
        } else {
          for (const violation of frameSequenceDialViolations(change.dials, {
            allowed: FRAME_SEQUENCE_CHANGE_DIALS,
          })) {
            out.push(`${at}.dials ${violation}`);
          }
        }
      }
    }
  }
  return out;
}

/**
 * The dial with its defaults filled in. Pure; call after the validator.
 *
 * @param {object} spec
 * @returns {object}
 */
export function frameSequenceSpecOf(spec) {
  return {
    ...FRAME_SEQUENCE_DEFAULTS,
    ...spec,
    changes: (spec.changes ?? []).map((change) => ({
      afterFrames: 0,
      ...change,
    })),
  };
}

/**
 * PAGE SIDE. One widget frame: lib/water-settle.mjs `pageRenderSettleFrame`,
 * the frame the stage's settle renders too, under the name this piece has
 * always exported.
 */
export { pageRenderSettleFrame as pageRenderSequenceFrame } from "./water-settle.mjs";

/**
 * NODE SIDE. Run a rig's `frameSequence` on a staged page.
 *
 * @param {object} input
 * @param {{evaluate: Function}} input.page
 * @param {object} input.rig The staged rig (variant laid over).
 * @param {(name: string) => Promise<object>} input.capture The probe's capture.
 * @param {string} input.base The capture name stem of the page.
 * @returns {Promise<object>} The `frameSequence` record.
 * @throws {TypeError} For a dial the validator refuses (the stage extension
 *   refuses it first on the probe's path).
 */
export async function runFrameSequence({ page, rig, capture, base }) {
  const raw = rig?.dials?.[FRAME_SEQUENCE_DIAL];
  const violations = frameSequenceViolations(raw);
  if (violations.length > 0) {
    throw new TypeError(`${FRAME_SEQUENCE_DIAL}: ${violations.join("; ")}`);
  }
  const spec = frameSequenceSpecOf(raw);
  const readerSource = PENDING_READER_SOURCE;
  // The water path's settle rule (lib/water-settle.mjs): "resolved" is the
  // pipelines reading 0 on every frame for its milliseconds of page time.
  const tracker = createSettleTracker();
  const record = {
    spec,
    settleMs: tracker.state().settleMs,
    frames: [],
    changes: [],
    notApplied: [],
    resolvedAtFrame: null,
    stop: null,
    pendingAvailable: null,
  };
  const applied = [];
  let next = 0; // the next change to apply
  let zeroRun = 0; // consecutive frames reading 0 pending since the latest change
  let resolvedAt = null; // the frame the latest settle was reached at
  let capturing = spec.captureFrom === "start";
  const resolvedSinceLatest = () => resolvedAt !== null;
  const dueNow = (index) => {
    const change = spec.changes[next];
    if (change === undefined || index < spec.warmupFrames) {
      return false;
    }
    if (change.at === "resolved") {
      return (
        resolvedSinceLatest() && index >= resolvedAt + 1 + change.afterFrames
      );
    }
    return index >= change.at.frame;
  };
  for (let index = 0; index < spec.maxFrames; index++) {
    // Apply every change due before this frame.
    while (dueNow(index)) {
      const change = spec.changes[next];
      const answer = await page.evaluate(pageApplySequenceDials, {
        dials: change.dials,
      });
      const pageTimeMs = record.frames.at(-1)?.pageTimeMs ?? null;
      record.changes.push({
        label: change.label,
        appliedBeforeFrame: index,
        pageTimeMs,
        dials: answer?.dials ?? {},
        notApplied: answer?.notApplied ?? ["(no answer)"],
      });
      for (const key of answer?.notApplied ?? ["(no answer)"]) {
        record.notApplied.push(`${change.label}:${key}`);
      }
      applied.push(change.label);
      next++;
      zeroRun = 0;
      resolvedAt = null;
      tracker.restart();
      capturing = spec.captureFrom !== "last";
    }
    const frame = await page.evaluate(pageRenderSettleFrame, {
      readerSource,
    });
    record.pendingAvailable ??= frame.available;
    zeroRun = frame.available && frame.pendingAfter === 0 ? zeroRun + 1 : 0;
    const settled = tracker.observe(frame);
    if (resolvedAt === null && settled && zeroRun >= spec.settleReads) {
      resolvedAt = index;
    }
    const entry = {
      index,
      pageTimeMs: frame.pageTimeMs,
      pendingBefore: frame.pendingBefore,
      pendingAfter: frame.pendingAfter,
      changes: [...applied],
      settled: settled && zeroRun >= spec.settleReads,
      capture: null,
      ...(frame.error === undefined ? {} : { renderError: frame.error }),
    };
    if (capturing) {
      entry.capture = await capture(
        `${base}-f${String(index).padStart(4, "0")}`,
      );
    }
    record.frames.push(entry);
    if (next >= spec.changes.length && resolvedAt !== null) {
      if (record.resolvedAtFrame === null) {
        record.resolvedAtFrame = resolvedAt;
      }
      if (index >= resolvedAt + spec.afterResolvedFrames) {
        record.stop = { reason: "resolved", frames: index + 1 };
        break;
      }
    }
  }
  if (record.stop === null) {
    record.stop = { reason: "max-frames", frames: record.frames.length };
  }
  // "last": only the frame the sequence stopped on is captured (a reference page).
  const lastFrame = record.frames.at(-1);
  if (
    spec.captureFrom === "last" &&
    lastFrame !== undefined &&
    lastFrame.capture === null
  ) {
    lastFrame.capture = await capture(
      `${base}-f${String(lastFrame.index).padStart(4, "0")}`,
    );
    // The direct check (a pinned-epoch reference): frames for the stability
    // gap of page time, then a second capture of the same picture.
    if (spec.stability === true) {
      let at = lastFrame.pageTimeMs;
      let frames = 0;
      while (
        at - lastFrame.pageTimeMs < WATER_STABILITY.gapMs &&
        frames < 600
      ) {
        const frame = await page.evaluate(pageRenderSettleFrame, {
          readerSource,
        });
        at = frame.pageTimeMs;
        frames++;
      }
      record.stability = {
        gapMs: at - lastFrame.pageTimeMs,
        frames,
        capture: await capture(
          `${base}-f${String(lastFrame.index).padStart(4, "0")}-stable`,
        ),
      };
    }
  }
  for (const change of spec.changes.slice(next)) {
    record.notApplied.push(`${change.label}:never-applied`);
  }
  if (next < spec.changes.length) {
    record.stop.reason = "unapplied-change";
  }
  return record;
}
