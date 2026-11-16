/**
 * Verdicts on the FFT ocean's compute pass over a stepped and a frozen clock,
 * pure over a page record.
 * @purpose Verdict piece for the landing performance leg: whether a per-pass window rendered at a stepped clock lists a named GPU pass (the ocean compute chain) with a finite average, and whether a window rendered at the frozen clock lists no such pass on a tree whose ocean skips its compute pass when scene time has not changed.
 * @status ACTIVE
 *
 * WHY TWO VERDICTS. The fork tip's ocean opens its compute pass only when scene
 * time moved since the last completed dispatch (`pausedSceneTime`,
 * `WebGPUOceanRenderer.ts:634-642`, the pass at `:644-760`); the main tree
 * dispatches every frame (`WebGPUOceanRenderer.ts:636-666` at main). A pass
 * window at the frozen clock therefore cannot time the pass on the tip, so the
 * timing is read from a STEPPED window (`lib/frame-timing-steps.mjs`), and the
 * skip itself is pinned by a FROZEN window that must list no ocean pass.
 *
 * A record is a page record: `record.perf.passCost` (the stepped window),
 * `record.perf.clockStepSeconds`, `record.perf.frozenPassCost` and
 * `record.oceanSkip` (`pageReadOceanSkipCapability`'s reading). A verdict that
 * cannot be read is `{pass: false, notRun: true, reason}`, never a pass.
 *
 * @module Tools/visual-regression/lib/ocean-pass-clock-verdicts
 */

import { summarizePassCost } from "./metrics/gpu-pass-cost.mjs";

/** The reason recorded on a tree that has no frozen-clock compute skip. */
export const NO_FROZEN_SKIP_REASON =
  "tip-only: this tree has no frozen-clock compute skip (no OceanCache.hasValidBake)";

const notRun = (id, reason, extra = {}) => ({
  id,
  pass: false,
  notRun: true,
  reason,
  ...extra,
});

/**
 * The stepped-clock pass timing: does the stepped per-pass window list
 * `passName` with a finite average?
 *
 * Pass: the window was stepped (`record.perf.clockStepSeconds > 0`), the
 * profiler produced a result, and `passName` is listed with a finite average.
 * Fail: stepped and read, but the pass is not listed. NOT RUN: no per-pass
 * window, the profiler was unavailable, or the window was not stepped (a frozen
 * window cannot time a pass the engine skips at a frozen clock).
 *
 * @param {string} id The cell/arm key the verdict id is prefixed with.
 * @param {object} record A page record.
 * @param {string} passName The GPU pass label the cell expects.
 * @returns {{id: string, pass: boolean, notRun?: boolean, reason?: string,
 *   passName: string, avgMs?: number|null, clockStepSeconds?: number}}
 */
export function steppedPassVerdict(id, record, passName) {
  const verdictId = `${id}:perf-pass-stepped`;
  const perf = record?.perf;
  if (!perf || typeof perf !== "object") {
    return notRun(verdictId, "the page ran no performance window", {
      passName,
    });
  }
  const summary = summarizePassCost(perf.passCost);
  if (!summary.available) {
    return notRun(
      verdictId,
      `the per-pass profiler gave no result: ${summary.reason}`,
      { passName },
    );
  }
  const step = perf.clockStepSeconds;
  if (!(typeof step === "number" && Number.isFinite(step) && step > 0)) {
    return notRun(
      verdictId,
      "the per-pass window was not stepped (clockStepSeconds is not > 0), so a tree that skips the pass at a frozen clock lists none",
      { passName, clockStepSeconds: step ?? null },
    );
  }
  const avgMs = summary.passes[passName];
  const timed = Number.isFinite(avgMs);
  return {
    id: verdictId,
    pass: timed,
    ...(timed
      ? {}
      : {
          reason: `the stepped per-pass window does not list ${passName} with a finite average`,
        }),
    passName,
    avgMs: timed ? avgMs : null,
    clockStepSeconds: step,
  };
}

/**
 * The frozen-clock skip pin: on a tree whose ocean skips its compute pass when
 * scene time has not changed, the frozen per-pass window must list no
 * `passName`.
 *
 * Pass: the capability read says the tree has the skip, the frozen window was
 * read and lists some pass but not `passName`. Fail: it lists `passName`.
 * NOT RUN: the capability could not be read, the tree has no skip
 * (`NO_FROZEN_SKIP_REASON`), no frozen window was taken, or the frozen window
 * listed no pass at all (an empty window proves nothing about one pass).
 *
 * @param {string} id The cell/arm key the verdict id is prefixed with.
 * @param {object} record A page record.
 * @param {string} passName The GPU pass label the cell expects.
 * @returns {{id: string, pass: boolean, notRun?: boolean, reason?: string,
 *   passName: string, listedPasses?: string[]}}
 */
export function frozenClockNoOceanPassVerdict(id, record, passName) {
  const verdictId = `${id}:frozen-clock-no-ocean-pass`;
  const skip = record?.oceanSkip;
  if (!skip || typeof skip !== "object" || skip.available !== true) {
    return notRun(
      verdictId,
      `the ocean skip capability could not be read: ${skip?.reason ?? "no capability reading on the record"}`,
      { passName },
    );
  }
  if (skip.hasSkip !== true) {
    return notRun(verdictId, NO_FROZEN_SKIP_REASON, { passName });
  }
  const frozen = record?.perf?.frozenPassCost;
  if (frozen === undefined || frozen === null) {
    return notRun(verdictId, "no frozen-clock per-pass window was taken", {
      passName,
    });
  }
  const summary = summarizePassCost(frozen);
  if (!summary.available) {
    return notRun(
      verdictId,
      `the frozen-clock per-pass window gave no result: ${summary.reason}`,
      { passName },
    );
  }
  const listedPasses = Object.keys(summary.passes);
  if (listedPasses.length === 0) {
    return notRun(
      verdictId,
      "the frozen-clock per-pass window listed no pass at all",
      { passName, listedPasses },
    );
  }
  const listed = Object.hasOwn(summary.passes, passName);
  return {
    id: verdictId,
    pass: !listed,
    ...(listed
      ? {
          reason: `the frozen-clock window lists ${passName} although this tree skips the compute pass when scene time has not changed`,
        }
      : {}),
    passName,
    listedPasses,
  };
}
