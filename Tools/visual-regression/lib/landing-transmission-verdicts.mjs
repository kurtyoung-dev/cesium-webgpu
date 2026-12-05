/**
 * The verdicts of the transmission cell: on WebGPU, per run, whether the glass
 * shows a change of the ground behind it in the frame the ground changes,
 * whether a silhouetted glass draws its silhouette only as a rim, and whether
 * a label in front of the glass stays on top of it; against a base report,
 * whether the page without glass, and on WebGL every page, is the base's frame
 * for frame.
 * @purpose Verdict piece for the transmission cell of lib/landing-transmission-cells.mjs, called from lib/landing-verdicts.mjs: groups the page records by cell, renderer and run, refuses a group whose pages cannot be read (a page NOT RUN or on the other renderer, a frame not captured or drawn with pipelines pending, the change not applied before its frame), and judges three frame readings with the kit's region statistics (lib/image-diff.mjs `diffImages` counts under a rectangle mask, lib/metrics/luma-regions.mjs `lumaRegionStats` region means): `backdrop-same-frame` (the glass patch's luma moves with the ground's in the frame the ground changes, by at least the registered share, and not after), `silhouette-rim-only` (the silhouette page differs from the glass page in a band around the glass's footprint and not inside it) and `label-over-glass` (inside the label's box the label page is the label-only page), each NOT RUN when its premise is not in the frame (no footprint, the ground did not change, the label not over the glass or not drawn); with `--base-report`, `no-glass-identity` for the control page on each renderer and `webgl-identity` for every other WebGL page, from compareArms' frame digest comparison.
 * @status ACTIVE
 *
 * THE FOOTPRINT AND THE LABEL BOX ARE READ FROM THE FRAMES. The glass's
 * footprint is the bounding box of the pixels the glass page changes against
 * the control page (no model), the label's box that of the pixels the
 * label-only page changes against the control page; neither depends on the
 * camera arithmetic of the rig's header.
 *
 * NEVER THROWS ON A RECORD. A record or a frame it cannot read is a NOT RUN
 * verdict with the reason. Frames are decoded through `readImage` (readPng by
 * default).
 *
 * @module Tools/visual-regression/lib/landing-transmission-verdicts
 */

import { readPng } from "../../lib/png-decode.mjs";
import { diffImages } from "./image-diff.mjs";
import { lumaRegionStats } from "./metrics/luma-regions.mjs";
import { TRANSMISSION_CELLS } from "./landing-transmission-cells.mjs";

const messageOf = (error) => String(error?.message ?? error);

const notRun = (id, reason, extra = {}) => ({
  id,
  pass: false,
  notRun: true,
  reason,
  ...extra,
});

/** A rectangle's size; `x1` and `y1` are inclusive. */
const sizeOf = (rect) => ({
  width: rect.x1 - rect.x0 + 1,
  height: rect.y1 - rect.y0 + 1,
});

/** PURE. The rectangle moved in by `px` on each side, or null when nothing is left. */
export function shrinkRect(rect, px) {
  const out = {
    x0: rect.x0 + px,
    y0: rect.y0 + px,
    x1: rect.x1 - px,
    y1: rect.y1 - px,
  };
  return out.x0 <= out.x1 && out.y0 <= out.y1 ? out : null;
}

/** PURE. The rectangle moved out by `px` on each side, clamped to the frame. */
export function growRect(rect, px, width, height) {
  return {
    x0: Math.max(0, rect.x0 - px),
    y0: Math.max(0, rect.y0 - px),
    x1: Math.min(width - 1, rect.x1 + px),
    y1: Math.min(height - 1, rect.y1 + px),
  };
}

/** PURE. The rectangle's central `share` on each axis. */
export function centralRect(rect, share) {
  const { width, height } = sizeOf(rect);
  const cx = (rect.x0 + rect.x1) / 2;
  const cy = (rect.y0 + rect.y1) / 2;
  const hw = Math.max(0, (share * width) / 2 - 0.5);
  const hh = Math.max(0, (share * height) / 2 - 0.5);
  return {
    x0: Math.ceil(cx - hw),
    y0: Math.ceil(cy - hh),
    x1: Math.floor(cx + hw),
    y1: Math.floor(cy + hh),
  };
}

const inRect = (rect, x, y) =>
  x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1;

/**
 * PURE. The `diffImages` mask of a frame `width` wide: the pixels inside
 * `inside` and, when given, outside `outside`.
 */
export function rectMask(width, inside, outside = null) {
  return (byteOffset) => {
    const pixel = byteOffset / 4;
    const x = pixel % width;
    const y = (pixel - x) / width;
    return inRect(inside, x, y) && (outside === null || !inRect(outside, x, y));
  };
}

/**
 * PURE. How many pixels under a mask moved by at least `delta` on some
 * channel between two frames, and their share of the masked pixels.
 *
 * @returns {{changedPx: number, share: number|null, bbox: object|null}}
 */
export function movedUnder(a, b, delta, mask) {
  const diff = diffImages(a, b, { tolerance: delta - 1, mask });
  return {
    changedPx: diff.changedPx,
    share: diff.mismatchPct === null ? null : diff.mismatchPct / 100,
    bbox: diff.bbox,
  };
}

/**
 * PURE. The bounding box of the pixels `subject` changes against `control`
 * (at least `delta` on some channel), or null when none.
 */
export function changedBox(subject, control, delta) {
  return diffImages(subject, control, { tolerance: delta - 1 }).bbox;
}

/** PURE. The mean Rec. 601 luma over a pixel rectangle (inclusive). */
export function rectLuma(frame, rect) {
  const { width, height } = frame;
  return lumaRegionStats(frame, {
    region: {
      x0: (rect.x0 + 0.5) / width,
      x1: (rect.x1 + 1.5) / width,
      y0: (rect.y0 + 0.5) / height,
      y1: (rect.y1 + 1.5) / height,
    },
  }).lum;
}

/** PURE. A fractional region of a frame as an inclusive pixel rectangle. */
function regionRect(frame, region) {
  return {
    x0: Math.floor(frame.width * region.x0),
    y0: Math.floor(frame.height * region.y0),
    x1: Math.floor(frame.width * region.x1) - 1,
    y1: Math.floor(frame.height * region.y1) - 1,
  };
}

const overlaps = (a, b) =>
  a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;

const round = (v, digits = 3) =>
  v === null || v === undefined ? v : Number(v.toFixed(digits));

/**
 * PURE. The glass's footprint, or the reason there is none to judge.
 *
 * @returns {{footprint: object}|{stop: string}}
 */
export function footprintOf(glass, control, criteria) {
  const box = changedBox(glass, control, criteria.changedDelta);
  if (box === null) {
    return { stop: "the glass page draws nothing the control page does not" };
  }
  const { width, height } = sizeOf(box);
  if (
    width < criteria.footprintMinSidePx ||
    height < criteria.footprintMinSidePx
  ) {
    return {
      stop: `the glass's footprint is ${width}x${height} px, under ${criteria.footprintMinSidePx} px a side`,
    };
  }
  return { footprint: box };
}

/**
 * PURE. Cell 1: the glass shows a change of the ground behind it in the
 * frame the ground changes. `frames` are the change page's frames before the
 * last unchanged one (`beforeLast`), the last unchanged one (`last`), the
 * first changed one (`changed`) and the next (`next`); `control` is the
 * control page's frame.
 *
 * @returns {{verdict: "pass"|"fail"|"not-run", reason?: string, readings: object}}
 */
export function judgeBackdrop(frames, control, criteria) {
  const c = criteria.backdrop;
  const found = footprintOf(frames.last, control, criteria);
  if (found.stop !== undefined) {
    return { verdict: "not-run", reason: found.stop, readings: {} };
  }
  const patch = centralRect(found.footprint, c.patchShare);
  const ground = regionRect(frames.last, c.groundRegion);
  const readings = { footprint: found.footprint, patch, ground };
  const clear = growRect(
    found.footprint,
    criteria.silhouette.bandPx,
    frames.last.width,
    frames.last.height,
  );
  if (overlaps(ground, clear)) {
    return {
      verdict: "not-run",
      reason: "the ground patch overlaps the glass's footprint",
      readings,
    };
  }
  const g = [frames.last, frames.changed, frames.next].map((f) =>
    rectLuma(f, ground),
  );
  const s = [frames.beforeLast, frames.last, frames.changed, frames.next].map(
    (f) => rectLuma(f, patch),
  );
  const groundMove = round(g[1] - g[0], 1);
  const groundAfter = round(g[2] - g[1], 1);
  const still = round(s[1] - s[0], 1);
  const response = round(s[2] - s[1], 1);
  const settle = round(s[3] - s[2], 1);
  Object.assign(readings, {
    groundLuma: g,
    glassLuma: s,
    groundMove,
    groundAfter,
    still,
    response,
    settle,
  });
  if (Math.abs(groundMove) < c.groundMinMove) {
    return {
      verdict: "not-run",
      reason: `the ground moved by ${groundMove} in the frame it was changed, under ${c.groundMinMove}: the dial did not reach the ground`,
      readings,
    };
  }
  if (Math.abs(groundAfter) > c.groundSettledMax) {
    return {
      verdict: "not-run",
      reason: `the ground moved by ${groundAfter} more in the next frame (over ${c.groundSettledMax}): it had not settled`,
      readings,
    };
  }
  const share = response / groundMove;
  readings.responseShare = round(share);
  const failures = [];
  if (Math.abs(still) > c.stillMax) {
    failures.push(
      `the glass moved by ${still} before the change (over ${c.stillMax})`,
    );
  }
  if (!(share >= c.responseShareMin)) {
    failures.push(
      `the glass moved by ${response} in the frame the ground moved by ${groundMove}: a share of ${round(share)}, under ${c.responseShareMin}`,
    );
  }
  const settleMax = Math.max(c.stillMax, c.settleShareMax * Math.abs(response));
  if (Math.abs(settle) > settleMax) {
    failures.push(
      `the glass moved by ${settle} more in the next frame (over ${round(settleMax, 1)})`,
    );
  }
  return failures.length === 0
    ? { verdict: "pass", readings }
    : { verdict: "fail", reason: failures.join("; "), readings };
}

/**
 * PURE. Cell 2: a silhouetted glass draws its silhouette only as a rim.
 *
 * @returns {{verdict: "pass"|"fail"|"not-run", reason?: string, readings: object}}
 */
export function judgeSilhouette({ glass, silhouette, control }, criteria) {
  const c = criteria.silhouette;
  const found = footprintOf(glass, control, criteria);
  if (found.stop !== undefined) {
    return { verdict: "not-run", reason: found.stop, readings: {} };
  }
  const footprint = found.footprint;
  const { width, height } = glass;
  if (
    footprint.x0 < c.bandPx ||
    footprint.y0 < c.bandPx ||
    footprint.x1 > width - 1 - c.bandPx ||
    footprint.y1 > height - 1 - c.bandPx
  ) {
    return {
      verdict: "not-run",
      reason: "the glass's footprint reaches the frame's edge: no rim band",
      readings: { footprint },
    };
  }
  const inner = shrinkRect(footprint, c.bandPx);
  const outer = growRect(footprint, c.bandPx, width, height);
  const size = sizeOf(footprint);
  const rimMin = Math.ceil(
    c.rimShareMin * 2 * (size.width + size.height) * c.sizePx,
  );
  const rim = movedUnder(
    silhouette,
    glass,
    criteria.changedDelta,
    rectMask(width, outer, inner),
  );
  const innerMoved = movedUnder(
    silhouette,
    glass,
    criteria.fineDelta,
    rectMask(width, inner),
  );
  const innerChanged = movedUnder(
    silhouette,
    glass,
    criteria.changedDelta,
    rectMask(width, inner),
  );
  const readings = {
    footprint,
    inner,
    rimPx: rim.changedPx,
    rimMin,
    innerMovedShare: round(innerMoved.share, 5),
    innerChangedShare: round(innerChanged.share, 5),
  };
  const failures = [];
  if (rim.changedPx < rimMin) {
    failures.push(
      `the rim band holds ${rim.changedPx} silhouette pixels, under ${rimMin}`,
    );
  }
  if (innerMoved.share > c.innerMovedMax) {
    failures.push(
      `inside the footprint ${round(100 * innerMoved.share, 2)} % of the pixels moved (over ${100 * c.innerMovedMax} %)`,
    );
  }
  if (innerChanged.share > c.innerChangedMax) {
    failures.push(
      `inside the footprint ${round(100 * innerChanged.share, 2)} % of the pixels changed visibly (over ${100 * c.innerChangedMax} %)`,
    );
  }
  return failures.length === 0
    ? { verdict: "pass", readings }
    : { verdict: "fail", reason: failures.join("; "), readings };
}

/**
 * PURE. Cell 3: a label in front of the glass stays on top of it.
 *
 * @returns {{verdict: "pass"|"fail"|"not-run", reason?: string, readings: object}}
 */
export function judgeLabel({ label, labelOnly, glass, control }, criteria) {
  const c = criteria.label;
  const found = changedBox(labelOnly, control, criteria.changedDelta);
  if (found === null) {
    return {
      verdict: "not-run",
      reason: "the label-only page draws nothing the control page does not",
      readings: {},
    };
  }
  const box = shrinkRect(found, c.insetPx);
  const size = box === null ? { width: 0, height: 0 } : sizeOf(box);
  if (
    box === null ||
    size.width < c.minWidthPx ||
    size.height < c.minHeightPx
  ) {
    return {
      verdict: "not-run",
      reason: `the label's box is ${size.width}x${size.height} px, under ${c.minWidthPx}x${c.minHeightPx}`,
      readings: { found },
    };
  }
  const mask = rectMask(label.width, box);
  const behind = movedUnder(glass, control, criteria.changedDelta, mask);
  const drawn = movedUnder(label, glass, criteria.changedDelta, mask);
  const moved = movedUnder(label, labelOnly, criteria.fineDelta, mask);
  const changed = movedUnder(label, labelOnly, criteria.changedDelta, mask);
  const readings = {
    box,
    glassBehindShare: round(behind.share, 4),
    labelDrawnShare: round(drawn.share, 4),
    movedShare: round(moved.share, 5),
    changedShare: round(changed.share, 5),
  };
  if (behind.share < c.glassBehindMin) {
    return {
      verdict: "not-run",
      reason: `the glass lies behind ${round(100 * behind.share, 1)} % of the label's box, under ${100 * c.glassBehindMin} %`,
      readings,
    };
  }
  if (drawn.share < c.labelDrawnMin) {
    return {
      verdict: "not-run",
      reason: `the label page differs from the glass page over ${round(100 * drawn.share, 1)} % of the label's box, under ${100 * c.labelDrawnMin} %: the label did not draw`,
      readings,
    };
  }
  const failures = [];
  if (moved.share > c.movedMax) {
    failures.push(
      `over the glass ${round(100 * moved.share, 2)} % of the label's pixels moved from the label over the ground (over ${100 * c.movedMax} %)`,
    );
  }
  if (changed.share > c.changedMax) {
    failures.push(
      `over the glass ${round(100 * changed.share, 2)} % of the label's pixels changed visibly (over ${100 * c.changedMax} %)`,
    );
  }
  return failures.length === 0
    ? { verdict: "pass", readings }
    : { verdict: "fail", reason: failures.join("; "), readings };
}

/** Why a page cannot be read at `frames`, or null. */
function pageStop(record, frames) {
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
  for (const index of frames) {
    const frame = sequence.frames.find((f) => f?.index === index);
    if (!frame) {
      return `frame ${index} was not drawn (the sequence drew ${sequence.frames.length})`;
    }
    if (!frame.capture || typeof frame.capture.path !== "string") {
      return `frame ${index} was not captured`;
    }
    if (typeof frame.renderError === "string") {
      return `frame ${index} threw: ${frame.renderError.slice(0, 200)}`;
    }
    if ((frame.pendingBefore ?? 0) > 0) {
      return `frame ${index} drew with ${frame.pendingBefore} pipelines pending`;
    }
  }
  return null;
}

const framePath = (record, index) =>
  record.frameSequence.frames.find((f) => f?.index === index).capture.path;

/** The page records of the transmission cells, by cell, renderer and run. */
function groupRecords(records, cells) {
  const groups = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (
      record === null ||
      typeof record !== "object" ||
      typeof record.page !== "string" ||
      !Object.hasOwn(cells, record.cell)
    ) {
      continue;
    }
    const key = JSON.stringify([record.cell, record.renderer, record.run]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        cellId: record.cell,
        block: cells[record.cell].transmission,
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

/**
 * The three frame judgements of one WebGPU group.
 *
 * @returns {object[]}
 */
function judgeGroup(group, readImage) {
  const { block, byPage } = group;
  const { pages, readFrame, changeFrame, criteria } = block;
  const id = `${group.cellId}:${group.renderer}:run${group.run}`;
  const read = (page, index) => readImage(framePath(byPage.get(page), index));
  const verdictOf = (name, judge, needs) => {
    const vid = `${id}:${name}`;
    for (const [page, frames] of needs) {
      const stop = pageStop(byPage.get(page), frames);
      if (stop !== null) {
        return notRun(vid, `${page}: ${stop}`);
      }
    }
    let answer;
    try {
      answer = judge();
    } catch (error) {
      return notRun(vid, `the frames could not be judged: ${messageOf(error)}`);
    }
    if (answer.verdict === "not-run") {
      return notRun(vid, answer.reason, { readings: answer.readings });
    }
    return {
      id: vid,
      pass: answer.verdict === "pass",
      ...(answer.reason === undefined ? {} : { reason: answer.reason }),
      readings: answer.readings,
    };
  };
  const still = [readFrame];
  const around = [
    changeFrame - 2,
    changeFrame - 1,
    changeFrame,
    changeFrame + 1,
  ];
  return [
    verdictOf(
      "backdrop-same-frame",
      () => {
        const change = byPage.get(pages.change).frameSequence.changes?.[0];
        if (change?.appliedBeforeFrame !== changeFrame) {
          return {
            verdict: "not-run",
            reason: `the change applied before frame ${String(change?.appliedBeforeFrame)}, not ${changeFrame}`,
            readings: {},
          };
        }
        return judgeBackdrop(
          {
            beforeLast: read(pages.change, around[0]),
            last: read(pages.change, around[1]),
            changed: read(pages.change, around[2]),
            next: read(pages.change, around[3]),
          },
          read(pages.control, readFrame),
          criteria,
        );
      },
      [
        [pages.change, around],
        [pages.control, still],
      ],
    ),
    verdictOf(
      "silhouette-rim-only",
      () =>
        judgeSilhouette(
          {
            glass: read(pages.glass, readFrame),
            silhouette: read(pages.silhouette, readFrame),
            control: read(pages.control, readFrame),
          },
          criteria,
        ),
      [
        [pages.glass, still],
        [pages.silhouette, still],
        [pages.control, still],
      ],
    ),
    verdictOf(
      "label-over-glass",
      () =>
        judgeLabel(
          {
            label: read(pages.label, readFrame),
            labelOnly: read(pages.labelOnly, readFrame),
            glass: read(pages.glass, readFrame),
            control: read(pages.control, readFrame),
          },
          criteria,
        ),
      [
        [pages.label, still],
        [pages.labelOnly, still],
        [pages.glass, still],
        [pages.control, still],
      ],
    ),
  ];
}

/**
 * NODE. The transmission cells' verdicts over a run's page records and the
 * base-vs-tip comparison. Never throws on a record.
 *
 * @param {object[]} records The probe's page records.
 * @param {Record<string, object>|null} comparison lib/landing-verdicts.mjs's
 *   `compareArms` answer, or null without a base report.
 * @param {{readImage?: (path: string) => object,
 *   cells?: Record<string, object>}} [options]
 * @returns {object[]}
 */
export function transmissionCellVerdicts(
  records,
  comparison,
  { readImage = readPng, cells = TRANSMISSION_CELLS } = {},
) {
  const verdicts = [];
  for (const group of groupRecords(records, cells)) {
    if (group.renderer === "webgpu") {
      verdicts.push(...judgeGroup(group, readImage));
    }
  }
  // Identity with the base: the page without glass on each renderer, and
  // every page on WebGL, where the transmissive list does not run.
  for (const [key, arm] of Object.entries(comparison ?? {})) {
    const [cellId, renderer, page] = key.split("|");
    const block = cells[cellId]?.transmission;
    if (block === undefined || arm?.base === "absent") {
      continue;
    }
    const isControl = page === block.pages.control;
    if (!isControl && renderer !== "webgl") {
      continue;
    }
    const id = `${cellId}:${renderer}:${page}:${isControl ? "no-glass-identity" : "webgl-identity"}`;
    if (arm?.sequence === undefined || arm.sequence === null) {
      verdicts.push(
        notRun(id, "the base or the tip page carries no frame digest"),
      );
      continue;
    }
    verdicts.push({
      id,
      pass: arm.sequence.identical === true,
      ...arm.sequence,
      ...(arm.sequence.identical === true
        ? {}
        : {
            reason: `${arm.sequence.differentFrames} of ${Math.max(arm.sequence.baseFrames, arm.sequence.tipFrames)} frames differ from the base report's (the first at frame ${arm.sequence.firstDifferent})`,
          }),
    });
  }
  return verdicts;
}
