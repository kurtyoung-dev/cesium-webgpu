/**
 * The column classes of a frame-sequence page and the leg's order rule over
 * them: kept (the column shows the open-water body), lidded (the seabed), the
 * window (a frame before the water path's settle) and unclassified.
 * @purpose Pure piece of the frame-sequence proof kind (lib/landing-water-proof-sequence.mjs imports and re-exports it): `classifyColumnFrame` (a settled frame's class by the column reading, the mean |delta| over the column region against the kept and lidded reference frames within the limit), `orderVerdictOf` (the phase rules `kept`, `lidded`, `first-lidded`, `kept-then-lidded` and `window-then-lidded` over the classified rows), `framesOfPhase` and `meanDelta`.
 * @status ACTIVE
 *
 * @module Tools/visual-regression/lib/water-sequence-order
 */

import { altitudeAgreement } from "./metrics/water-proof-metrics.mjs";

/** The classes a column frame can have. */
export const KEPT = "kept";
export const LIDDED = "lidded";
export const UNCLASSIFIED = "unclassified";

/** The phase rules a column sequence's `phases` may name. */
export const PHASE_EXPECTS = Object.freeze([
  "kept",
  "lidded",
  "first-lidded",
  "kept-then-lidded",
  "window-then-lidded",
]);

/** A frame between a change (or the start) and the water path's settle. */
export const WINDOW = "window";

/** The mean |delta| of two frames over a region (the column reading's metric). */
export function meanDelta(a, b, roi) {
  const result = altitudeAgreement(
    [{ altitudeMeters: 0, defaultImage: a, depthTestImage: b }],
    { roi, maxMeanAbsDelta: 0 },
  );
  return result.measured === true
    ? { value: result.rows[0].meanAbsDelta }
    : { reason: result.reason };
}

/**
 * PURE. The class of one column frame against the two reference frames.
 *
 * @param {object} image The frame.
 * @param {{kept: object, lidded: object}} refs The reference frames.
 * @param {{roi: object|null, maxMeanAbsDelta: number}} column
 * @returns {{cls: string, toKept: number|null, toLidded: number|null,
 *   reason?: string}}
 */
export function classifyColumnFrame(image, refs, { roi, maxMeanAbsDelta }) {
  const toKept = meanDelta(image, refs.kept, roi);
  const toLidded = meanDelta(image, refs.lidded, roi);
  if (toKept.reason !== undefined || toLidded.reason !== undefined) {
    return {
      cls: UNCLASSIFIED,
      toKept: toKept.value ?? null,
      toLidded: toLidded.value ?? null,
      reason: toKept.reason ?? toLidded.reason,
    };
  }
  const nearKept = toKept.value <= maxMeanAbsDelta;
  const nearLidded = toLidded.value <= maxMeanAbsDelta;
  let cls = UNCLASSIFIED;
  if (nearKept && !nearLidded) {
    cls = KEPT;
  } else if (nearLidded && !nearKept) {
    cls = LIDDED;
  }
  return { cls, toKept: toKept.value, toLidded: toLidded.value };
}

/** The frames of a sequence a phase covers: after its opening change, before its closing one. */
export function framesOfPhase(frames, phase) {
  return frames.filter((frame) => {
    const labels = frame.changes ?? [];
    const opened = phase.after == null || labels.includes(phase.after);
    const closed = phase.until != null && labels.includes(phase.until);
    return opened && !closed;
  });
}

/**
 * PURE. The leg's rule over the classes of a column sequence's frames.
 * `rows` carry `{index, cls, pendingBefore, pendingAfter, changes}`; a frame
 * between a change (or the start) and the water path's settle has the class
 * `window`: the leg observes it, it is neither kept nor lidded, and only the
 * order reads it.
 *
 * Rules, per phase (`after`: the change that opens it, null for the start;
 * `until`: the change that closes it, null for the end):
 * - `kept`: every settled classified frame is kept (a debug view on: the
 *   view's pipeline writes depth and the lid does not apply); with
 *   `strict: true` every settled read frame counts, an unclassified one
 *   failing as not kept;
 * - `lidded`: every settled classified frame is lidded; with `strict: true`
 *   every settled read frame counts (the production frames of a debug view
 *   that does not draw: an unclassified frame is not lidded);
 * - `first-lidded`: the first settled classified frame is lidded (the view
 *   off: the next settled frame shows the seabed);
 * - `kept-then-lidded`: the frames read kept, then the window, then lidded:
 *   no kept frame after a window or a lidded one, no window frame after a
 *   lidded one, the last classified frame lidded, and no lidded frame drawn
 *   while pipelines were pending (a tile may still have drawn a fallback).
 *   Opened at a change (`after`), the order runs from the start of the page:
 *   the settled classified frames before the change must be kept, and at
 *   least one must be (else NOT RUN), so "kept" is asserted, not assumed;
 * - `window-then-lidded`: after the change, the window, then lidded, with no
 *   kept frame at all (a page already lidded before its change: E3's key).
 * A phase with no settled classified frame is NOT RUN, unless another fails.
 *
 * @param {object[]} rows
 * @param {object[]} phases
 * @returns {{pass: boolean, notRun?: boolean, reason?: string,
 *   phases: object[]}}
 */
export function orderVerdictOf(rows, phases) {
  const results = [];
  const failures = [];
  const unread = [];
  for (const phase of phases) {
    const name = `${phase.after ?? "start"}..${phase.until ?? "end"}`;
    const expect = phase.expect;
    const covered = framesOfPhase(rows, phase).filter(
      (row) => row.unreadable === undefined,
    );
    const settled = covered.filter((row) => row.cls !== WINDOW);
    // A strict `kept` or `lidded` phase counts every settled read frame: a
    // column that shows anything but the phase's look fails it.
    const strict =
      phase.strict === true && (expect === "kept" || expect === "lidded");
    const classified = strict
      ? settled
      : settled.filter((row) => row.cls !== UNCLASSIFIED);
    const result = {
      phase: name,
      expect,
      frames: covered.length,
      window: covered.length - settled.length,
      classified: classified.length,
      kept: classified.filter((row) => row.cls === KEPT).length,
      lidded: classified.filter((row) => row.cls === LIDDED).length,
    };
    results.push(result);
    if (classified.length === 0) {
      unread.push(`phase ${name} has no settled classified frame`);
      continue;
    }
    const bad = [];
    if (expect === "kept") {
      bad.push(
        ...classified
          .filter((row) => row.cls !== KEPT)
          .map((row) => `frame ${row.index} ${row.cls}`),
      );
    } else if (expect === "lidded") {
      bad.push(
        ...classified
          .filter((row) => row.cls !== LIDDED)
          .map((row) => `frame ${row.index} ${row.cls}`),
      );
    } else if (expect === "first-lidded") {
      if (classified[0].cls !== LIDDED) {
        bad.push(`the first classified frame (${classified[0].index}) is kept`);
      }
    } else if (
      expect === "kept-then-lidded" ||
      expect === "window-then-lidded"
    ) {
      // Opened at a change, "kept" is read on the settled frames before it.
      if (expect === "kept-then-lidded" && phase.after != null) {
        const before = rows.filter(
          (row) =>
            row.unreadable === undefined &&
            !(row.changes ?? []).includes(phase.after) &&
            row.cls !== WINDOW &&
            row.cls !== UNCLASSIFIED,
        );
        result.keptBefore = before.filter((row) => row.cls === KEPT).length;
        bad.push(
          ...before
            .filter((row) => row.cls !== KEPT)
            .map(
              (row) =>
                `frame ${row.index} ${row.cls} before "${phase.after}" (kept expected)`,
            ),
        );
        if (result.keptBefore === 0 && bad.length === 0) {
          unread.push(
            `phase ${name} has no settled kept frame before "${phase.after}"`,
          );
        }
      }
      let seenWindow = false;
      let seenLidded = false;
      for (const row of covered) {
        if (row.cls === WINDOW) {
          if (seenLidded) {
            bad.push(`frame ${row.index} in a transition after a lidded frame`);
          }
          seenWindow = true;
        } else if (row.cls === LIDDED) {
          seenLidded = true;
          if ((row.pendingBefore ?? 0) > 0 || (row.pendingAfter ?? 0) > 0) {
            bad.push(
              `frame ${row.index} lidded while ${Math.max(row.pendingBefore ?? 0, row.pendingAfter ?? 0)} pipelines were pending (a fallback may still draw)`,
            );
          }
        } else if (row.cls === KEPT) {
          if (expect === "window-then-lidded") {
            bad.push(`frame ${row.index} kept after "${phase.after}"`);
          } else if (seenLidded) {
            bad.push(`frame ${row.index} kept after a lidded frame`);
          } else if (seenWindow) {
            bad.push(`frame ${row.index} kept after the transition began`);
          }
        }
      }
      if (classified.at(-1).cls !== LIDDED) {
        bad.push("the last classified frame is kept (never lidded)");
      }
    } else {
      bad.push(`the rule ${JSON.stringify(expect)} is not known`);
    }
    if (bad.length > 0) {
      result.failures = bad;
      failures.push(`phase ${name} (${expect}): ${bad.slice(0, 6).join("; ")}`);
    }
  }
  if (failures.length > 0) {
    return { pass: false, reason: failures.join(" | "), phases: results };
  }
  if (unread.length > 0) {
    return {
      pass: false,
      notRun: true,
      reason: unread.join("; "),
      phases: results,
    };
  }
  return { pass: true, phases: results };
}
