/**
 * The verdicts of the far-cascade amortization cell: each switched page's
 * frames against the switch-off page's, frame by frame, and each page's
 * cascade cast passes against the switch's redraw rule.
 * @purpose Verdict piece for the cell E-CSM-amortize (lib/landing-csm-amortize-cells.mjs), called from lib/landing-verdicts.mjs: groups the page records by cell, renderer and run, refuses a page that cannot be read (NOT RUN, another renderer, no frame sequence, a change or the camera motion not applied, a frame that threw or drew with pipelines pending, a frame count other than the cell's, the frame number not pinned, lib/frame-number-pin.mjs `frameNumberStop`), and for each page other than the control judges `frames-identical` (every frame's sha256 equal to the control page's, lib/frame-sequence-steps.mjs `frameSequenceDigestIdentity`), `pan-casts` (on every frame the camera moved, every cascade's cast pass begun as often as on the control page; the encoder-calls reader's sequence window, lib/encoder-call-counter.mjs `buildEncoderCallsSequenceRecord`) and `still-schedule` (on every other frame each cascade casts exactly where the switch's redraw rule says, `expectedCascadeCasts`, pure); each a verdict line, so the probe's exit code carries it.
 * @status ACTIVE
 *
 * THE READINGS. Frame identity reads the sha256 list on each page's capture
 * (`record.capture.sequence`, the frame sequence's `digest`). The cast passes
 * read `record.readers.encoderCalls.sequence`: per frame of the sequence, the
 * render passes begun under that scene frame number whose label is the
 * cascade's cast pass label (`CSM_Cascade_<cascade>_CastPass`, the cast pass's
 * `beginRenderPass` label). A page run without `--readers encoder-calls` has
 * no such reading, and its two cast verdicts read NOT RUN, naming it.
 *
 * PAN-CASTS. A moving camera moves every cascade's box, and a far cascade may
 * keep the layer it drew before only while this frame's box lies inside the
 * one the layer was drawn with (WebGPUCSMCastPass `renderCSMCastPass`, the
 * containment test `isCascadeBoxWithin`). The verdict asks for the control
 * page's count on every frame the camera moved, for every cascade: a deficit
 * of 0. The control page must begin each cascade's pass at least once on each
 * of those frames, or the check would hold by default and reads NOT RUN.
 *
 * STILL-SCHEDULE. On the frames the camera did not move, the redraw rule
 * decides: cascades below `alwaysCast` draw every frame; with the switch off
 * every cascade draws and no layer is kept; with it on a far cascade draws
 * when no layer is kept or the kept one is `interval` frames old or older
 * (2 for cascade 2, 4 for cascade 3), and keeps what it draws
 * (WebGPUShadowCascadeAmortizer `evaluateCascade`). A frame the camera moved
 * on counts as a draw in the rule's state, since the box moved. The camera
 * distance and sun rules of `evaluateCascade` never decide on this cell: each
 * kept layer was drawn at most one pan step (2 m, under the 25 m threshold)
 * from where it is read, and the clock is pinned. The control page must begin
 * each cascade's pass exactly once on every frame. The switch's state on each
 * frame is the record's: the page's stage value from the cell, then each
 * change's read-back value from the frame it applied before. A layer kept from
 * the frames before the sequence has an age the record does not carry, so the
 * rule is run from each possible age and the verdict passes when one of them
 * gives the page's casts on every still frame, naming the age.
 *
 * @module Tools/visual-regression/lib/landing-csm-amortize-verdicts
 */

import { CSM_AMORTIZE_CELLS } from "./landing-csm-amortize-cells.mjs";
import { cameraMotionStep } from "./camera-motion-steps.mjs";
import { frameNumberStop } from "./frame-number-pin.mjs";
import { frameSequenceDigestIdentity } from "./frame-sequence-steps.mjs";

const notRun = (id, reason, extra = {}) => ({
  id,
  pass: false,
  notRun: true,
  reason,
  ...extra,
});

/** The verdicts each page other than the control page gets, in order. */
export const CSM_AMORTIZE_VERDICT_NAMES = Object.freeze([
  "frames-identical",
  "pan-casts",
  "still-schedule",
]);
const VERDICT_NAMES = CSM_AMORTIZE_VERDICT_NAMES;

/** How many items of a list a reason names before it says "and N more". */
const LIST_LIMIT = 8;

const listOf = (items) =>
  items.length <= LIST_LIMIT
    ? items.join(", ")
    : `${items.slice(0, LIST_LIMIT).join(", ")} and ${items.length - LIST_LIMIT} more`;

/** The cast pass label of `cascade` under the block's template. */
export function castPassLabel(block, cascade) {
  return block.castPassLabel.replace("{cascade}", String(cascade));
}

/**
 * PURE. Whether the camera moved on each frame of a sequence: frame `i` drew
 * from another pose than frame `i - 1` (frame 0 against the origin placed
 * before the sequence), from the cell's camera motion
 * (lib/camera-motion-steps.mjs `cameraMotionStep`).
 *
 * @param {object} motion The `cameraMotion` the sequence ran.
 * @param {number} frames
 * @returns {boolean[]}
 */
export function movedFrames(motion, frames) {
  const out = [];
  for (let i = 0; i < frames; i++) {
    out.push(cameraMotionStep(motion, i) !== cameraMotionStep(motion, i - 1));
  }
  return out;
}

/**
 * PURE. The cast schedule of one cascade over a sequence under the switch's
 * redraw rule: `true` on each frame the cascade draws, `false` where it keeps
 * the layer it drew before (the rule in this module's header).
 *
 * @param {{frames: number, interval: number, alwaysCast: boolean,
 *   switchOn: boolean[], moved: boolean[], keptAge: number|null}} input
 *   `keptAge`: the age at frame 0 of a layer kept from before the sequence,
 *   or null when none is kept.
 * @returns {boolean[]}
 */
export function expectedCascadeCasts({
  frames,
  interval,
  alwaysCast,
  switchOn,
  moved,
  keptAge,
}) {
  const out = [];
  let last = keptAge === null || keptAge === undefined ? null : -keptAge;
  for (let i = 0; i < frames; i++) {
    if (alwaysCast) {
      out.push(true);
      continue;
    }
    if (switchOn[i] !== true) {
      out.push(true);
      last = null;
      continue;
    }
    const draw = last === null || i - last >= interval || moved[i] === true;
    if (draw) {
      last = i;
    }
    out.push(draw);
  }
  return out;
}

/**
 * PURE. The switch's state on each frame of a page's sequence, or a reason it
 * cannot be read: the stage value the cell gives the page, then each change's
 * read-back value from the frame it applied before.
 *
 * @returns {{switchOn: boolean[]}|{stop: string}}
 */
export function switchByFrame(record, block, stageValue) {
  const frames = block.frames;
  const switchOn = new Array(frames).fill(stageValue === true);
  const changes = record.frameSequence.changes ?? [];
  for (const change of changes) {
    const dial = change?.dials?.[block.switchDial];
    if (dial === undefined) {
      continue;
    }
    if (dial.applied !== true || typeof dial.observed !== "boolean") {
      return {
        stop: `the change ${change.label} did not read back ${block.switchDial}`,
      };
    }
    const from = change.appliedBeforeFrame;
    if (!Number.isInteger(from) || from < 0) {
      return { stop: `the change ${change.label} names no frame` };
    }
    for (let i = from; i < frames; i++) {
      switchOn[i] = dial.observed;
    }
  }
  return { switchOn };
}

/** Why a page cannot be read, or null. */
function pageStop(record, block) {
  if (record === undefined || record === null) {
    return "the page did not run";
  }
  if (record.notRun !== null && record.notRun !== undefined) {
    return `the page is NOT RUN: ${record.notRun}`;
  }
  if (record.rendererCheck && record.rendererCheck.match === false) {
    return `the page ran on another renderer: ${record.rendererCheck.reason ?? "renderer-mismatch"}`;
  }
  const sequence = record.frameSequence;
  if (!sequence || !Array.isArray(sequence.frames)) {
    return "the page ran no frame sequence";
  }
  if (Array.isArray(sequence.notApplied) && sequence.notApplied.length > 0) {
    return `a change did not apply: ${sequence.notApplied.join(", ")}`;
  }
  if (sequence.cameraMotion?.failure) {
    return `the camera motion stopped at frame ${sequence.cameraMotion.failure.frame}: ${sequence.cameraMotion.failure.reason}`;
  }
  if (sequence.frames.length !== block.frames) {
    return `the sequence drew ${sequence.frames.length} frames, not ${block.frames}`;
  }
  for (const frame of sequence.frames) {
    if (typeof frame?.renderError === "string") {
      return `frame ${frame.index} threw: ${frame.renderError.slice(0, 200)}`;
    }
    if ((frame?.pendingBefore ?? 0) > 0) {
      return `frame ${frame.index} drew with ${frame.pendingBefore} pipelines pending`;
    }
  }
  return frameNumberStop(sequence.frameNumber, {
    frames: block.frames,
    target: block.startFrameNumber,
  });
}

/** The per-frame cast pass counts of a page, by cascade, or a reason. */
function castCountsOf(record, block) {
  const span = record.readers?.encoderCalls?.sequence;
  if (span === undefined || span === null) {
    return {
      stop: "the page carries no encoder-calls sequence window (run with --readers encoder-calls)",
    };
  }
  if (span.available !== true) {
    return {
      stop: `the encoder-calls sequence window: ${span.reason ?? "not available"}`,
    };
  }
  if (!Array.isArray(span.perFrame) || span.perFrame.length !== block.frames) {
    return {
      stop: `the encoder-calls sequence window holds ${span.perFrame?.length ?? 0} frames, not ${block.frames}`,
    };
  }
  const counts = [];
  for (let c = 0; c < block.cascades; c++) {
    const label = castPassLabel(block, c);
    counts.push(span.perFrame.map((row) => row?.labels?.[label] ?? 0));
  }
  return { counts };
}

/** The records of the cells with a `csmAmortize` block, by cell, renderer and run. */
function groupRecords(records, cells) {
  const groups = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (
      record === null ||
      typeof record !== "object" ||
      typeof record.page !== "string" ||
      !Object.hasOwn(cells, record.cell) ||
      cells[record.cell].csmAmortize === undefined
    ) {
      continue;
    }
    const key = JSON.stringify([record.cell, record.renderer, record.run]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        cellId: record.cell,
        cell: cells[record.cell],
        block: cells[record.cell].csmAmortize,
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
  return [...groups.values()];
}

/** `frames-identical` of one page against the control page. */
function framesIdentical(vid, control, record, block) {
  const identity = frameSequenceDigestIdentity(
    control.capture?.sequence,
    record.capture?.sequence,
  );
  if (identity === null) {
    return notRun(
      vid,
      "a page's capture carries no frame sha256 list (the sequence's digest)",
    );
  }
  if (identity.baseFrames !== block.frames) {
    return notRun(
      vid,
      `the control page's sha256 list holds ${identity.baseFrames} frames, not ${block.frames}`,
    );
  }
  return {
    id: vid,
    pass: identity.identical,
    ...(identity.identical
      ? {}
      : {
          reason: `${identity.differentFrames} of ${Math.max(identity.baseFrames, identity.tipFrames)} frames differ from the control page's (the first at frame ${identity.firstDifferent})`,
        }),
    readings: identity,
  };
}

/** `pan-casts` of one page: deficit 0 on every moved frame, every cascade. */
function panCasts(vid, control, record, block, moved) {
  const base = castCountsOf(control, block);
  if (base.stop) {
    return notRun(vid, `${block.controlPage}: ${base.stop}`);
  }
  const tip = castCountsOf(record, block);
  if (tip.stop) {
    return notRun(vid, `${record.page}: ${tip.stop}`);
  }
  const panFrames = moved.flatMap((m, i) => (m ? [i] : []));
  if (panFrames.length === 0) {
    return notRun(vid, "the sequence has no frame the camera moved on");
  }
  const unseen = [];
  const deficits = [];
  for (let c = 0; c < block.cascades; c++) {
    for (const i of panFrames) {
      if (base.counts[c][i] < 1) {
        unseen.push(`cascade ${c} frame ${i}`);
      }
      const deficit = base.counts[c][i] - tip.counts[c][i];
      if (deficit !== 0) {
        deficits.push({
          cascade: c,
          frame: i,
          control: base.counts[c][i],
          page: tip.counts[c][i],
        });
      }
    }
  }
  if (unseen.length > 0) {
    return notRun(
      vid,
      `the control page began no cast pass for ${listOf(unseen)}, so a deficit of 0 would hold by default`,
    );
  }
  const readings = { panFrames, cascades: block.cascades, deficits };
  if (deficits.length === 0) {
    return { id: vid, pass: true, readings };
  }
  return {
    id: vid,
    pass: false,
    reason: `on a frame the camera moved, a cascade cast other than the control page did: ${listOf(
      deficits.map(
        (d) =>
          `cascade ${d.cascade} frame ${d.frame} (${d.page} against ${d.control})`,
      ),
    )}`,
    readings,
  };
}

/** `still-schedule` of one page: the redraw rule on every still frame. */
function stillSchedule(vid, control, record, block, moved, stageValue) {
  const base = castCountsOf(control, block);
  if (base.stop) {
    return notRun(vid, `${block.controlPage}: ${base.stop}`);
  }
  const tip = castCountsOf(record, block);
  if (tip.stop) {
    return notRun(vid, `${record.page}: ${tip.stop}`);
  }
  const notOnce = [];
  for (let c = 0; c < block.cascades; c++) {
    for (let i = 0; i < block.frames; i++) {
      if (base.counts[c][i] !== 1) {
        notOnce.push(`cascade ${c} frame ${i} (${base.counts[c][i]})`);
      }
    }
  }
  if (notOnce.length > 0) {
    return notRun(
      vid,
      `the control page did not begin each cast pass once a frame: ${listOf(notOnce)}`,
    );
  }
  const schedule = switchByFrame(record, block, stageValue);
  if (schedule.stop) {
    return notRun(vid, `${record.page}: ${schedule.stop}`);
  }
  const stillFrames = moved.flatMap((m, i) => (m ? [] : [i]));
  const cascades = [];
  const failures = [];
  for (let c = 0; c < block.cascades; c++) {
    const interval = block.intervals[c];
    const alwaysCast = c < block.alwaysCast;
    const observed = tip.counts[c];
    const ages = [null];
    for (let age = 1; age < interval; age++) {
      ages.push(age);
    }
    let matched;
    let firstMismatch = null;
    for (const keptAge of ages) {
      const expected = expectedCascadeCasts({
        frames: block.frames,
        interval,
        alwaysCast,
        switchOn: schedule.switchOn,
        moved,
        keptAge,
      });
      const wrong = stillFrames.filter(
        (i) => observed[i] !== (expected[i] ? 1 : 0),
      );
      if (wrong.length === 0) {
        matched = keptAge;
        break;
      }
      firstMismatch ??= {
        keptAge,
        frames: wrong.map((i) => ({
          frame: i,
          expected: expected[i] ? 1 : 0,
          page: observed[i],
        })),
      };
    }
    if (matched === undefined) {
      cascades.push({
        cascade: c,
        interval,
        alwaysCast,
        matched: false,
        firstMismatch,
      });
      failures.push(
        `cascade ${c}: ${listOf(
          firstMismatch.frames.map(
            (f) => `frame ${f.frame} cast ${f.page}, the rule ${f.expected}`,
          ),
        )}`,
      );
    } else {
      cascades.push({
        cascade: c,
        interval,
        alwaysCast,
        matched: true,
        keptAge: matched,
      });
    }
  }
  const readings = {
    stillFrames,
    switchOn: schedule.switchOn,
    cascades,
    casts: tip.counts,
  };
  if (failures.length === 0) {
    return { id: vid, pass: true, readings };
  }
  return {
    id: vid,
    pass: false,
    reason: `on a still frame a cascade did not follow the redraw rule: ${failures.join("; ")}`,
    readings,
  };
}

/**
 * The cell's verdicts over a probe report's page records: for each renderer
 * and run, three per page other than the control page. Never throws on a
 * record.
 *
 * @param {object[]} records The page records (renderer mismatches marked,
 *   lib/landing-verdicts.mjs `markRendererMismatch`).
 * @param {{cells?: Record<string, object>}} [options]
 * @returns {object[]}
 */
export function csmAmortizeCellVerdicts(
  records,
  { cells = CSM_AMORTIZE_CELLS } = {},
) {
  const verdicts = [];
  for (const group of groupRecords(records, cells)) {
    const { block, byPage, cell } = group;
    if (!block.renderers.includes(group.renderer)) {
      continue;
    }
    const id = `${group.cellId}:${group.renderer}:run${group.run}`;
    const control = byPage.get(block.controlPage);
    const controlStop = pageStop(control, block);
    const moved = movedFrames(block.motion, block.frames);
    for (const page of block.pages) {
      const record = byPage.get(page);
      const stop =
        controlStop === null
          ? pageStop(record, block)
          : `${block.controlPage}: ${controlStop}`;
      if (stop !== null) {
        for (const name of VERDICT_NAMES) {
          verdicts.push(
            notRun(
              `${id}:${page}:${name}`,
              controlStop === null ? `${page}: ${stop}` : stop,
            ),
          );
        }
        continue;
      }
      const stageValue = cell.variants?.[page]?.[block.switchDial] === true;
      const judges = {
        "frames-identical": (vid) =>
          framesIdentical(vid, control, record, block),
        "pan-casts": (vid) => panCasts(vid, control, record, block, moved),
        "still-schedule": (vid) =>
          stillSchedule(vid, control, record, block, moved, stageValue),
      };
      for (const name of VERDICT_NAMES) {
        try {
          verdicts.push(judges[name](`${id}:${page}:${name}`));
        } catch (error) {
          verdicts.push(
            notRun(
              `${id}:${page}:${name}`,
              `the page could not be judged: ${String(error?.message ?? error)}`,
            ),
          );
        }
      }
    }
  }
  return verdicts;
}
