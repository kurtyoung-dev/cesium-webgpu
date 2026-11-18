/**
 * The scene's frame number at the start of a frame sequence, pinned: the page
 * renders frames until the next frame it draws carries a fixed number, so two
 * runs that are compared draw their measured frames under the same numbers.
 * @purpose Determinism piece for lib/frame-sequence-steps.mjs's `startFrameNumber` field: validates the target (`startFrameNumberViolations`), reads the scene's frame number through the public `scene.getDebugSnapshot()` (`pageReadFrameNumber`), renders widget frames at the frozen clock until the next frame drawn is the target (`pageRenderFramesToFrameNumber`, refusing a page already past it), and says why a sequence record is not pinned (`frameNumberStop`), pure.
 * @status ACTIVE
 *
 * WHY. A frame's number decides what the frame draws where an effect is keyed
 * to it: the WebGPU TAA jitter is computed from `frameState.frameNumber`
 * every frame (packages/engine/Source/Scene/Scene.js, the `taa.computeJitter`
 * call; the generator is interleaved gradient noise of the frame number,
 * which on consecutive numbers is a ramp of about 0.056 px a frame on each
 * axis wrapping every 17.8 frames or so), so the same pose drawn under another
 * frame number is sampled at another sub-pixel offset. The frames a page renders before a sequence (the stage's
 * pending-pipeline wait, the start-up measure) vary from run to run; pinning
 * the number of the sequence's first frame removes that difference.
 *
 * HOW IT IS READ. `scene.getDebugSnapshot().scene.frameNumber`, the scene's
 * public diagnostic snapshot, is the only reading taken. Every
 * `scene.render()` that draws adds one to it before it draws, so the first
 * frame of the sequence carries the target when the reading before it is
 * `target - 1`.
 *
 * THE RECORD (`record.frameNumber` of the sequence). `{target, before,
 * pinned, after, rendered, available, reason?}` from the pin, then `start`
 * (the number the first sequence frame drew under: `after + 1`) and `end`
 * (the reading after the last frame) added by the sequence. A record that is
 * not pinned, whose number could not be read, or whose `end` is not
 * `start + frames - 1` is not pinned (`frameNumberStop`).
 *
 * @module Tools/visual-regression/lib/frame-number-pin
 */

/** The field name on a `frameSequence` dial. */
export const START_FRAME_NUMBER_FIELD = "startFrameNumber";

/** The largest target a sequence may name (the scene wraps at 15,000,000). */
export const START_FRAME_NUMBER_MAX = 10_000_000;

/** The most frames the pin renders to reach a target. */
export const FRAME_NUMBER_PIN_MAX_FRAMES = 5000;

/**
 * PURE. What is wrong with a `startFrameNumber` value; empty when nothing is.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function startFrameNumberViolations(value) {
  if (
    Number.isInteger(value) &&
    value >= 1 &&
    value <= START_FRAME_NUMBER_MAX
  ) {
    return [];
  }
  return [
    `startFrameNumber must be an integer in 1..${START_FRAME_NUMBER_MAX}, got ${JSON.stringify(value) ?? String(value)}`,
  ];
}

/**
 * PAGE SIDE. The scene's frame number. Self-contained.
 *
 * @returns {{available: boolean, frameNumber: number|null, reason?: string}}
 */
export function pageReadFrameNumber() {
  const scene = globalThis.viewer?.scene;
  if (!scene || typeof scene.getDebugSnapshot !== "function") {
    return {
      available: false,
      frameNumber: null,
      reason: "the scene has no getDebugSnapshot()",
    };
  }
  try {
    const value = scene.getDebugSnapshot()?.scene?.frameNumber;
    return Number.isInteger(value) && value >= 0
      ? { available: true, frameNumber: value }
      : {
          available: false,
          frameNumber: null,
          reason: `getDebugSnapshot().scene.frameNumber reads ${String(value)}`,
        };
  } catch (error) {
    return {
      available: false,
      frameNumber: null,
      reason: `getDebugSnapshot() threw: ${String(error && error.message ? error.message : error)}`,
    };
  }
}

/**
 * PAGE SIDE. Render widget frames at the frozen clock until the scene's frame
 * number reads `target - 1`, so the next frame drawn carries `target`.
 * Self-contained.
 *
 * @param {{target: number, maxFrames: number}} args
 * @returns {Promise<{target: number, available: boolean, before: number|null,
 *   after: number|null, rendered: number, pinned: boolean, reason?: string}>}
 */
export async function pageRenderFramesToFrameNumber({ target, maxFrames }) {
  const viewer = globalThis.viewer;
  const read = () => {
    try {
      const value = viewer.scene.getDebugSnapshot().scene.frameNumber;
      return Number.isInteger(value) ? value : null;
    } catch (error) {
      return null;
    }
  };
  const before = read();
  const out = {
    target,
    available: before !== null,
    before,
    after: before,
    rendered: 0,
    pinned: false,
  };
  if (before === null) {
    out.reason = "the scene's frame number could not be read";
    return out;
  }
  if (before > target - 1) {
    out.reason = `the page is already at frame ${before}, past the target's ${target - 1}`;
    return out;
  }
  // Render the frames the gap names, then read again: the snapshot is read once
  // per pass, not once per frame, and a frame that did not count is made up.
  let now = before;
  while (now < target - 1 && out.rendered < maxFrames) {
    const gap = Math.min(target - 1 - now, maxFrames - out.rendered);
    for (let i = 0; i < gap; i++) {
      viewer.scene.initializeFrame();
      viewer.scene.render(viewer.clock.currentTime);
      out.rendered++;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    const next = read();
    if (next === null) {
      out.available = false;
      out.reason = "the scene's frame number could not be read during the pin";
      return out;
    }
    if (next > target - 1) {
      out.after = next;
      out.reason = `the pin passed its target: frame ${next} after ${out.rendered} frames, not ${target - 1}`;
      return out;
    }
    now = next;
  }
  out.after = now;
  out.pinned = now === target - 1;
  if (!out.pinned) {
    out.reason = `the pin stopped at frame ${now} after ${out.rendered} frames, not ${target - 1}`;
  }
  return out;
}

/**
 * PURE. Why a sequence's frame-number record does not pin its frames, or null
 * when it does.
 *
 * @param {object|null|undefined} record `record.frameSequence.frameNumber`.
 * @param {{frames?: number, target?: number}} [expect] The frames the
 *   sequence drew and the target the cell names.
 * @returns {string|null}
 */
export function frameNumberStop(record, { frames, target } = {}) {
  if (record === null || record === undefined) {
    return "frame-number-unpinned: the sequence carries no frame-number record";
  }
  if (record.available !== true) {
    return `frame-number-unread: ${record.reason ?? "the frame number could not be read"}`;
  }
  if (record.pinned !== true) {
    return `frame-number-unpinned: ${record.reason ?? "the pin did not reach its target"}`;
  }
  if (target !== undefined && record.target !== target) {
    return `frame-number-mismatch: the sequence pinned ${record.target}, the cell names ${target}`;
  }
  if (record.start !== record.target) {
    return `frame-number-mismatch: the first frame drew under ${record.start}, not ${record.target}`;
  }
  if (Number.isInteger(frames) && record.end !== record.start + frames - 1) {
    return `frame-number-mismatch: ${frames} frames from ${record.start} end at ${record.start + frames - 1}, the scene read ${record.end}`;
  }
  return null;
}
