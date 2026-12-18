/**
 * The landing probe's base-vs-tip comparison and its verdicts, pure over the
 * page records.
 * @purpose Verdict piece for probe-landing-cells.mjs: the PF-1..PF-4 and first-capture pixel comparison of every arm a base report shares (compareArms), the per-page verdicts (stage, renderer - the renderer the page's stage observed against the one the page asked for, a page on the other renderer reading NOT RUN and judged by no other verdict, onmessage sentinel and its positive control, device loss, the weather-state identity claim of a weather-state cell, uncaught errors, teardown owners, the named GPU pass a cell expects in its PF-2 window, the morph-hold page's held mode, the sky-cube page's face read, and on a capture cell that names its owners whether each was seen in the GPU device census, and the cloud lifecycle cells' verdicts of lib/cloud-lifecycle-verdicts.mjs, which read the same marked records) and the per-arm PF and terminal verdicts (landingVerdicts) and the uncapped non-sentinel console error count (otherConsoleErrorCount); a frame sequence pair's frame-by-frame digest identity (compareArms' `sequence`), the TAA cells' verdicts (lib/landing-taa-verdicts.mjs, which reads their frames) and the transmission cell's (lib/landing-transmission-verdicts.mjs, which reads its frames); all pure except compareArms' and the TAA and transmission verdicts' PNG reads.
 * @status ACTIVE
 *
 * WHY A PIECE. Lane TAR-ALDARION moved these out of `probe-landing-cells.mjs`
 * when the sentinel's positive control, the evolved-epoch readback and the
 * ocean compute-pass timing would have taken the probe past 1,000 lines; the
 * probe re-exports every name, so its importers are unchanged.
 *
 * THE RENDERER A PAGE RAN ON. A page that asked for WebGPU can come up on
 * WebGL (no adapter, a failed device request); every reading of it is then a
 * reading of the other renderer. {@link rendererCheckOf} compares the renderer
 * the stage observed (`stage.rendererType`) with the one the page requested
 * (`record.renderer`); {@link markRendererMismatch} makes a page that differs
 * NOT RUN (`renderer-mismatch: requested webgpu, observed webgl`), on the live
 * page and on a page read back from a merged or base report alike, so the
 * capture never reaches an arm's pair or its repeat floor, and
 * {@link landingVerdicts} reads such a page's `stage` and `renderer` verdicts
 * only. {@link rendererFallbackEvidence} keeps what the page can say about why
 * it fell back.
 *
 * @module Tools/visual-regression/lib/landing-verdicts
 */

import { sameTerminal, terminalShape } from "./device-loss-steps.mjs";
import { PIPELINE_ROW_KINDS } from "./gpu-device-census.mjs";
import { diveGateVerdict } from "./globe-dive-gate-steps.mjs";
import { skyCubeRecordVerdict } from "./sky-cubemap-steps.mjs";
import { frameTimeVerdict } from "./metrics/frame-time-distribution.mjs";
import { residencyVerdict } from "./metrics/gpu-memory-residency.mjs";
import {
  bimodalDetail,
  passCostVerdict,
  summarizePassCost,
} from "./metrics/gpu-pass-cost.mjs";
import {
  PIXEL_PAIR_TOLERANCE,
  pixelBand,
  pixelDiff,
} from "./metrics/landing-pixel-band.mjs";
import {
  PERF_VERDICTS,
  contentionGuard,
  floorMarkUnder,
  isUnmeasuredVerdict,
} from "./metrics/perf-band.mjs";
import { SIBLING_FALLBACK, baseFrameMissing } from "./report-frame-paths.mjs";
import { startupVerdict } from "./metrics/startup-compile.mjs";
import {
  onmessagePositiveControlVerdict,
  onmessageVerdict,
} from "./onmessage-sentinel.mjs";
import { LANDING_CELLS } from "./landing-cell-table.mjs";
import { cloudLifecycleVerdicts } from "./cloud-lifecycle-verdicts.mjs";
import { UNMEASURED_REASONS } from "./probe-refusal.mjs";
import { weatherStateVerdict } from "./weather-state-steps.mjs";
import { frameSequenceDigestIdentity } from "./frame-sequence-steps.mjs";
import { taaCellVerdicts } from "./landing-taa-verdicts.mjs";
import { transmissionCellVerdicts } from "./landing-transmission-verdicts.mjs";
import { csmAmortizeCellVerdicts } from "./landing-csm-amortize-verdicts.mjs";

/**
 * A PF reading that does not exist on this renderer on either arm (the per-pass
 * profiler on WebGL, or on an adapter without `timestamp-query`). It is
 * reported and carries no verdict; an arm where only ONE side lacks it is
 * `unmeasured`, which fails.
 */
export const NOT_APPLICABLE = "not-applicable";

/**
 * How many non-sentinel `error` console lines a page recorded. `other` is a
 * sample of at most five lines, so its length caps the count at five and hides
 * a page that logged ninety-one; the uncapped `otherCount` is read first, then
 * `errors - sentinel` (a report written before `otherCount` existed), and only
 * then the sample's length. Pure.
 *
 * @param {{otherCount?: number, errors?: number, sentinel?: number, other?: string[]}|null|undefined} consoleErrors A page's classified console lines.
 * @returns {number} The non-sentinel error count.
 */
export function otherConsoleErrorCount(consoleErrors) {
  if (Number.isFinite(consoleErrors?.otherCount)) {
    return consoleErrors.otherCount;
  }
  if (
    Number.isFinite(consoleErrors?.errors) &&
    Number.isFinite(consoleErrors?.sentinel)
  ) {
    return Math.max(0, consoleErrors.errors - consoleErrors.sentinel);
  }
  return consoleErrors?.other?.length ?? 0;
}

/** A renderer name as a lowercase word, or null when it is not a name. */
function rendererWord(value) {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim().toLowerCase()
    : null;
}

/**
 * Whether a page ran on the renderer it asked for: the renderer its stage
 * observed (`stage.rendererType`, read from the page's graphics context)
 * against the one the record requested (`record.renderer`). `null` when the
 * record has no stage (a page that never reached it, or a synthetic record)
 * or names no requested renderer: nothing was observed, so nothing is judged.
 * A stage that answered no renderer is not a match either (`observed: null`),
 * because a page that never said which renderer it ran on is not shown to be
 * the one asked for. Pure.
 *
 * @param {{renderer?: string, stage?: {rendererType?: string}|null,
 *   rendererCheck?: {why?: object|null}}|null|undefined} record A page record.
 * @returns {{requested: string, observed: string|null, match: boolean,
 *   reason?: string, why?: object}|null}
 */
export function rendererCheckOf(record) {
  const stage = record?.stage;
  if (stage === null || typeof stage !== "object") {
    return null;
  }
  const requested = rendererWord(record.renderer);
  if (requested === null) {
    return null;
  }
  const observed = rendererWord(stage.rendererType);
  const why = record.rendererCheck?.why;
  if (observed !== requested) {
    return {
      requested,
      observed,
      match: false,
      reason:
        observed === null
          ? `renderer-unread: requested ${requested}, the stage reported no renderer`
          : `renderer-mismatch: requested ${requested}, observed ${observed}`,
      ...(why ? { why } : {}),
    };
  }
  return { requested, observed, match: true, ...(why ? { why } : {}) };
}

/**
 * The page records with every page that ran on another renderer than the one
 * it asked for made NOT RUN (`notRun` = the check's reason) and every checked
 * page carrying its `rendererCheck`. The records are not changed; a page
 * with no check is returned as it is. A page already NOT RUN for another
 * reason takes the renderer reason (it is the more basic one) and keeps the
 * earlier one as `rendererCheck.alsoNotRun`. The frames of a NOT RUN page
 * (`capture`, `captureStart`) move to `rendererCheck.rejectedFrames`, so no
 * pair, floor or comparison reads them. Applied to this invocation's
 * pages, to the earlier reports `--merge-reports` folds in and to the base
 * report's pages, so a banked page whose record said `notRun: null` is read
 * the same way as a live one. Marking is idempotent: a page already marked as
 * a mismatch keeps the `alsoNotRun` reason and the `rejectedFrames` its
 * first marking recorded, however many times it is marked again (a report that
 * is merged into a second merge is marked once per merge). Pure.
 *
 * @param {object[]} records
 * @returns {object[]}
 */
export function markRendererMismatch(records) {
  return (records ?? []).map((record) => {
    const check = rendererCheckOf(record);
    if (check === null) {
      return record;
    }
    if (check.match) {
      return record.rendererCheck === undefined
        ? { ...record, rendererCheck: check }
        : record;
    }
    // A page this function already marked carries what the first marking
    // recorded; a second marking finds the reason equal to its own and the
    // frames gone from the page, so it takes both from that record.
    const prior =
      record.rendererCheck?.match === false ? record.rendererCheck : null;
    const earlier =
      (record.notRun && record.notRun !== check.reason
        ? record.notRun
        : null) ??
      prior?.alsoNotRun ??
      null;
    // The page's frames are kept under the check, not on the page: every
    // reader that pairs frames (an arm's pair, its repeat floor, the
    // cross-renderer and variant comparisons, the capture manifest) reads
    // `capture` and `captureStart`, and none of them may see a frame of the
    // other renderer.
    const { capture, captureStart, ...page } = record;
    const rejected = {
      ...(prior?.rejectedFrames ?? {}),
      ...(capture === undefined ? {} : { capture }),
      ...(captureStart === undefined ? {} : { captureStart }),
    };
    return {
      ...page,
      notRun: check.reason,
      rendererCheck: {
        ...check,
        ...(earlier === null ? {} : { alsoNotRun: earlier }),
        ...(Object.keys(rejected).length === 0
          ? {}
          : { rejectedFrames: rejected }),
      },
    };
  });
}

/**
 * What a page can say about why it is not on the renderer it asked for, kept
 * on the page's record so a reader does not have to re-run it: the renderer
 * the graphics context reports, the adapter the stage read, the scene's
 * record of how its context was made, how many devices the arming found, the error gate's device errors, the page's console errors
 * and the console lines that name the GPU, an adapter, a device or a fallback.
 * Pure.
 *
 * @param {{staged?: object|null, armed?: object|null,
 *   lines?: Array<{type: string, text: string}>, gate?: object|null}} input
 * @returns {object}
 */
export function rendererFallbackEvidence({
  staged = null,
  armed = null,
  lines = [],
  gate = null,
} = {}) {
  const clip = (line) => `${line.type}: ${String(line.text).slice(0, 300)}`;
  const errors = lines.filter(
    (line) => line.type === "error" || line.type === "pageerror",
  );
  const mentions = lines.filter((line) =>
    /webgpu|requestAdapter|requestDevice|navigator\.gpu|adapter|fall(?:ing)? ?back/i.test(
      String(line.text),
    ),
  );
  return {
    contextRenderer: staged?.rendererType ?? null,
    gpuAdapter: staged?.gpuAdapter ?? null,
    // The scene's own record of how its context was made (the renderer asked
    // for and resolved, each attempt, the stage that fell back and its
    // message), as lib/landing-cell-stage.mjs reads it; null on a build
    // without it.
    contextCreation: staged?.contextCreation ?? null,
    armedDevices: armed ?? null,
    gate: gate
      ? {
          deviceLost: gate.deviceLost ?? null,
          errorCount: gate.errors?.length ?? 0,
          errors: (gate.errors ?? []).slice(0, 5),
        }
      : null,
    consoleErrorCount: errors.length,
    consoleErrors: errors.slice(0, 10).map(clip),
    gpuLines: mentions.slice(0, 10).map(clip),
  };
}

/**
 * The PF-4 allocation a cell registers in the cell table
 * (`residencyAllocation`), or null: only the cell that names one reads it.
 * Pure.
 *
 * @param {string} cell
 * @returns {object|null}
 */
export function residencyAllocationOf(cell) {
  return Object.hasOwn(LANDING_CELLS, cell)
    ? (LANDING_CELLS[cell].residencyAllocation ?? null)
    : null;
}

/** An arm's frame size, from its first capture that records one, or null. */
function frameOf(arm) {
  const shot = (arm?.captures ?? []).find(
    (capture) =>
      Number.isInteger(capture?.width) && Number.isInteger(capture?.height),
  );
  return shot ? { width: shot.width, height: shot.height } : null;
}

/**
 * The PF verdicts and the first-capture pixel diff of every arm the base
 * report also has. Reads the base PNGs from the paths the base report records.
 *
 * @param {Record<string, object>} tipArms {@link groupArms} of this run set.
 * @param {Record<string, object>} baseArms The base report's `arms`.
 * @param {object} bands The wave's pre-registered band overrides (the
 *   `--bands` file's contents; `{}` for none), not a resolved set: a resolved
 *   set carries `startupBandFloor` and so reads as a pre-registered PF-3 floor
 *   on every renderer.
 * @param {{startupField?: string}} [options]
 * @returns {Record<string, object>} Per arm key.
 */
export function compareArms(tipArms, baseArms, bands, options = {}) {
  const out = {};
  for (const [key, tip] of Object.entries(tipArms)) {
    const base = baseArms?.[key];
    if (!base) {
      out[key] = { base: "absent" };
      continue;
    }
    const comparison = {};
    // The pre-registered contention guard over this arm pair's runs (F3).
    const contention = contentionGuard({
      baseCpu: base.inputs.cpu,
      tipCpu: tip.inputs.cpu,
      baseSamples: base.inputs.cpuSamples ?? [],
      tipSamples: tip.inputs.cpuSamples ?? [],
      bands,
    });
    if (tip.inputs.pf3.length > 0 || base.inputs.pf3.length > 0) {
      comparison.contention = contention;
      comparison.pf3 = startupVerdict({
        baseRuns: base.inputs.pf3,
        tipRuns: tip.inputs.pf3,
        bands,
        field: options.startupField || undefined,
        renderer: tip.renderer ?? key.split("|")[1],
        contention,
      });
    }
    if (tip.inputs.pf1.length > 0 || base.inputs.pf1.length > 0) {
      comparison.contention = contention;
      comparison.pf1 = frameTimeVerdict({
        baseRuns: base.inputs.pf1,
        tipRuns: tip.inputs.pf1,
        bands,
        contention,
      });
      const unavailable = (runs) =>
        runs.length > 0 && runs.every((run) => run?.available === false);
      comparison.pf2 =
        unavailable(base.inputs.pf2) && unavailable(tip.inputs.pf2)
          ? {
              metric: "PF-2",
              verdict: NOT_APPLICABLE,
              reason: `the per-pass profiler is unavailable on both arms (${tip.inputs.pf2[0].reason})`,
            }
          : passCostVerdict({
              baseRuns: base.inputs.pf2,
              tipRuns: tip.inputs.pf2,
              bands,
              contention,
            });
      comparison.pf4 = residencyVerdict({
        baseRuns: base.inputs.pf4,
        tipRuns: tip.inputs.pf4,
        bands,
        cellAllocation: residencyAllocationOf(tip.cell ?? key.split("|")[0]),
        frames: { base: frameOf(base), tip: frameOf(tip) },
      });
    }
    const baseShot = base.captures?.[0];
    const tipShot = tip.captures?.[0];
    if (baseShot && tipShot) {
      // A banked report whose frames are gone is NOT RUN, with the path kept,
      // not an ENOENT message in the pixel record.
      const diff = baseFrameMissing(baseShot) ?? pixelDiff(baseShot, tipShot);
      if (!diff.measured) {
        comparison.pixels = diff;
      } else {
        const renderer = tip.renderer ?? key.split("|")[1];
        const band = pixelBand({
          renderer,
          changedPx: diff.changedPx,
          baseArm: base,
          tipArm: tip,
          framePx: diff.framePx,
        });
        comparison.pixels = {
          measured: true,
          base: baseShot.name,
          tip: tipShot.name,
          tolerance: PIXEL_PAIR_TOLERANCE,
          changedPx: diff.changedPx,
          mismatchPct: diff.mismatchPct,
          bbox: diff.bbox,
          verdict: band.verdict,
          band,
        };
      }
      // A base frame found by name beside its report is named as such where
      // the pixel reading is read, with the path the report recorded.
      if (baseShot.frameSource === SIBLING_FALLBACK) {
        comparison.pixels.frameSource = SIBLING_FALLBACK;
        comparison.pixels.baseRecordedPath = baseShot.recordedPath ?? null;
      }
      // A frame sequence's capture with `digest` carries every captured
      // frame's sha256: the pair is also compared frame by frame.
      const sequence = frameSequenceDigestIdentity(
        baseShot.sequence,
        tipShot.sequence,
      );
      if (sequence !== null) {
        comparison.sequence = sequence;
      }
      // And the base frames themselves, for a cell that scores the base arm.
      if (Array.isArray(baseShot.sequencePaths)) {
        comparison.sequenceFrames = { base: [...baseShot.sequencePaths] };
      }
    }
    // A rig that declared its cell gate-only removed the frame compare: the
    // pair keeps what the diff read, but its verdict is not applicable, and
    // the record names the declaration and the verdict it replaced.
    const frames = tip.frames ?? base.frames;
    if (comparison.pixels && frames?.comparable === false) {
      comparison.pixels = {
        ...comparison.pixels,
        verdict: NOT_APPLICABLE,
        verdictIfComparable: comparison.pixels.verdict ?? null,
        ...(comparison.pixels.reason === undefined
          ? {}
          : { diffReason: comparison.pixels.reason }),
        reason: frames.reason,
        frames,
      };
    }
    if (tip.deviceLoss.length > 0 && base.deviceLoss.length > 0) {
      // One reader of the terminal record, any mode (F1).
      const shape = (entry) => terminalShape(entry.terminal);
      comparison.terminal = {
        base: base.deviceLoss.map(shape),
        tip: tip.deviceLoss.map(shape),
        same: sameTerminal(shape(base.deviceLoss[0]), shape(tip.deviceLoss[0])),
        baseOtherConsoleErrors: Math.max(
          ...base.deviceLoss.map((e) =>
            otherConsoleErrorCount(e.consoleErrors),
          ),
        ),
        tipOtherConsoleErrors: Math.max(
          ...tip.deviceLoss.map((e) => otherConsoleErrorCount(e.consoleErrors)),
        ),
      };
    }
    out[key] = comparison;
  }
  return out;
}

/**
 * The run's verdicts. Pure over the page records and the comparison.
 *
 * @param {object[]} records
 * @param {Record<string, object>|null} comparison
 * @returns {Array<{id: string, pass: boolean}>}
 */
export function landingVerdicts(records, comparison) {
  const verdicts = [];
  for (const record of markRendererMismatch(records)) {
    const id = `${record.cell}:${record.renderer}:${record.page}:run${record.run}`;
    verdicts.push({
      id: `${id}:stage`,
      pass: record.notRun === null,
      notRun: record.notRun !== null,
      reason: record.notRun ?? undefined,
    });
    // The renderer the page's stage observed against the one it asked for. A
    // page on the other renderer is NOT RUN and is judged by no verdict
    // below: every one of them would read the wrong renderer's page.
    const renderer = record.rendererCheck ?? null;
    if (renderer !== null) {
      verdicts.push({
        id: `${id}:renderer`,
        pass: renderer.match,
        notRun: !renderer.match,
        requested: renderer.requested,
        observed: renderer.observed,
        reason: renderer.match ? undefined : renderer.reason,
        ...(renderer.why ? { why: renderer.why } : {}),
      });
      if (!renderer.match) {
        continue;
      }
    }
    // Read before the stage, so judged whether or not the stage applied.
    if (record.onmessage !== undefined) {
      verdicts.push(onmessageVerdict(id, record.onmessage));
    }
    // --sentinel-positive-control: the second reading must show the change.
    if (record.onmessageControl !== undefined) {
      verdicts.push(
        onmessagePositiveControlVerdict(id, record.onmessageControl),
      );
    }
    if (record.notRun !== null) {
      continue;
    }
    const lost = record.deviceLoss
      ? record.deviceLoss.deviceLost
      : record.gate?.deviceLost;
    verdicts.push({
      id: `${id}:no-unexpected-device-loss`,
      pass: !lost,
      deviceLost: lost ?? null,
    });
    if (record.kind === "weather-state") {
      verdicts.push(weatherStateVerdict(id, record));
    }
    // A dive page's gate against the rig's pre-registered expectation.
    const dive =
      record.kind === "dive-gate" ? diveGateVerdict(id, record) : null;
    if (dive) {
      verdicts.push(dive);
    }
    // A capture cell that names its owners: each label must be seen in the
    // GPU device census, so a label the census cannot record fails here
    // instead of reading as cleanly absent.
    if (Array.isArray(record.owners) && !record.deviceLoss) {
      const unseen = record.owners
        .filter((row) => row.seen !== true)
        .map((row) => row.label);
      verdicts.push({
        id: `${id}:owners-seen`,
        pass: unseen.length === 0,
        unseen,
        reason:
          unseen.length === 0
            ? undefined
            : `never seen in the GPU device census: ${unseen.join(", ")}`,
      });
    }
    // A morph-hold page: the mode read MORPHING when the morph started and
    // again after the frames, so the captured frame is a morphing frame.
    if (record.kind === "morph-hold") {
      verdicts.push({
        id: `${id}:morph-held`,
        pass: record.morph?.held === true,
        notRun: record.morph?.available !== true,
        reason:
          record.morph?.available === true ? undefined : record.morph?.reason,
      });
    }
    // A sky-cube page: six faces read back, each with a non-zero byte; the
    // cross-arm identity is the per-face sha256 of the two arms' records.
    if (record.kind === "sky-cube") {
      const cube = skyCubeRecordVerdict(record.skyCube);
      verdicts.push({
        id: `${id}:sky-cube-read`,
        pass: cube.pass,
        notRun: cube.notAvailable === true,
        reason: cube.reason,
      });
    }
    const timed = perfPassTiming(record);
    if (timed?.available === true) {
      verdicts.push({
        id: `${id}:perf-pass-timed`,
        pass: timed.timed,
        passName: timed.passName,
        avgMs: timed.avgMs,
      });
    }
    if (record.deviceLoss) {
      const owners = record.deviceLoss.owners?.after ?? [];
      const pageErrors = record.deviceLoss.consoleErrors?.pageErrors ?? [];
      verdicts.push({
        id: `${id}:no-uncaught-error`,
        pass: pageErrors.length === 0,
        pageErrors,
      });
      if (record.page === "teardown") {
        // Released means live 0, by an explicit destroy() or with the device;
        // each seen row says which, so the sheet can tell them apart.
        const seen = owners.filter((row) => row.seen);
        // A pipeline has no destroy(): reported, never a failure (K5-3).
        const live = seen.filter(
          (row) => row.live > 0 && !PIPELINE_ROW_KINDS.includes(row.kind),
        );
        verdicts.push({
          id: `${id}:owners-destroyed`,
          pass: live.length === 0,
          live,
          owners: seen.map((row) => ({
            label: row.label,
            kind: row.kind,
            created: row.created,
            destroyed: row.destroyed,
            freedByDevice: row.freedByDevice ?? 0,
            live: row.live,
          })),
        });
      }
    }
  }
  for (const [key, arm] of Object.entries(comparison ?? {})) {
    for (const pf of ["pf1", "pf2", "pf3", "pf4"]) {
      if (arm[pf] && arm[pf].verdict !== NOT_APPLICABLE) {
        const unmeasured = isUnmeasuredVerdict(arm[pf].verdict);
        const bimodal = bimodalDetail(arm[pf]);
        verdicts.push({
          id: `${key}:${arm[pf].metric}`,
          pass: arm[pf].verdict === PERF_VERDICTS.WITHIN,
          verdict: arm[pf].verdict,
          // An unmeasured statistic is NOT RUN, never a pass (D4). A
          // contended one is also marked: the machine, not the tree, kept it
          // from being read, so it is recorded without failing the run. A
          // plain unmeasured one (a number the arm never produced) still fails.
          ...(unmeasured ? { notRun: true } : {}),
          ...(arm[pf].verdict === PERF_VERDICTS.UNMEASURED_CONTENDED
            ? { unmeasured: UNMEASURED_REASONS.CONTENDED }
            : {}),
          // Two modes the band cannot read (the base drew the slow one) are
          // marked, not failed; two modes beside an `over` that stands still
          // fail. Either way the modes and their reason sit on the verdict
          // where the summary reads them.
          ...(bimodal
            ? {
                ...(arm[pf].verdict === PERF_VERDICTS.UNMEASURED_BIMODAL
                  ? {
                      unmeasured: UNMEASURED_REASONS.BIMODAL,
                      verdictIfUnimodal: bimodal.verdictIfUnimodal,
                    }
                  : {}),
                reason: bimodal.reason,
                modes: bimodal.modes,
              }
            : {}),
          // A verdict an uncalibrated floor set the band of says so where it
          // is read, with `decided` when the floor turned it. A statistic
          // that was not measured was turned by nothing: the floor stays on
          // the verdict as applied, decides nothing, and says why (the one
          // rule the metric's own record also follows).
          ...(arm[pf].provisionalFloor
            ? {
                provisionalFloor: floorMarkUnder(
                  arm[pf].provisionalFloor,
                  arm[pf].verdict,
                ),
              }
            : {}),
        });
      }
    }
    if (arm.terminal) {
      verdicts.push({
        id: `${key}:terminal-as-base`,
        pass:
          arm.terminal.same &&
          arm.terminal.tipOtherConsoleErrors <=
            arm.terminal.baseOtherConsoleErrors,
        terminal: arm.terminal,
      });
    }
  }
  // The same marked records: a page on the other renderer is NOT RUN there too.
  verdicts.push(...cloudLifecycleVerdicts(markRendererMismatch(records)));
  // The TAA cells' scores, control and frame identity (lib/landing-taa-verdicts.mjs).
  verdicts.push(...taaCellVerdicts(records, comparison));
  // The transmission cell's frame judgements and identities
  // (lib/landing-transmission-verdicts.mjs), over the marked records.
  verdicts.push(
    ...transmissionCellVerdicts(markRendererMismatch(records), comparison),
  );
  // The far-cascade amortization cell's frame identity and cast passes
  // (lib/landing-csm-amortize-verdicts.mjs), over the marked records.
  verdicts.push(...csmAmortizeCellVerdicts(markRendererMismatch(records)));
  return verdicts;
}

/**
 * The named GPU pass a cell expects in its PF-2 window (`perfPass` in the cell
 * table; E-FFT-ifft names the FFT ocean's compute chain), read from a page
 * record. `null` when the cell names none or the page ran no PF window;
 * `available: false` when the per-pass profiler gave no result (WebGL, an
 * adapter without `timestamp-query`), which is reported and judged by nobody.
 * Pure.
 *
 * WHY. Batch 1622 claimed two Stockham dispatches cost less than 32 ping-pong
 * passes, and the first PF-2 window listed no ocean pass at all (the kit-PF
 * receipt, finding 1): the chain ran untimed. The engine now opens it through
 * `withComputePassTimestamps`; this reading proves the slot reaches PF-2.
 *
 * @param {object} record A page record.
 * @returns {{passName: string, available: boolean, reason?: string,
 *   timed: boolean, avgMs: number|null}|null}
 */
export function perfPassTiming(record) {
  const passName = LANDING_CELLS[record?.cell]?.perfPass;
  if (typeof passName !== "string" || !record?.perf) {
    return null;
  }
  const summary = summarizePassCost(record.perf.passCost);
  if (!summary.available) {
    return {
      passName,
      available: false,
      reason: summary.reason,
      timed: false,
      avgMs: null,
    };
  }
  const avgMs = summary.passes[passName];
  return {
    passName,
    available: true,
    timed: Number.isFinite(avgMs),
    avgMs: Number.isFinite(avgMs) ? avgMs : null,
  };
}

/**
 * Per page that names a PF-2 pass, its {@link perfPassTiming}, for the
 * receipt. Pure.
 *
 * @param {object[]} pages
 * @returns {Array<object>}
 */
export function perfPassTimings(pages) {
  return (pages ?? []).flatMap((record) => {
    const timing = perfPassTiming(record);
    return timing
      ? [
          {
            cell: record.cell,
            renderer: record.renderer,
            page: record.page,
            run: record.run,
            ...timing,
          },
        ]
      : [];
  });
}

/**
 * With `--sentinel-positive-control`, the run-level verdict that some identity
 * page of each run of THIS invocation reached the control: a run whose control
 * page stopped before it would otherwise leave no control verdict at all, and
 * a missing verdict reads as nothing wrong. Pure.
 *
 * @param {object[]} records This invocation's page records (not merged ones).
 * @param {boolean} enabled Whether the switch was given.
 * @returns {Array<{id: string, pass: boolean, notRun: true, reason: string}>}
 */
export function positiveControlCoverage(records, enabled) {
  if (enabled !== true) {
    return [];
  }
  const runs = [...new Set((records ?? []).map((record) => record.run))];
  return runs
    .filter(
      (run) =>
        !records.some(
          (record) =>
            record.run === run && record.onmessageControl !== undefined,
        ),
    )
    .map((run) => ({
      id: `onmessage-positive-control:run${run}`,
      pass: false,
      notRun: true,
      reason: "no identity page of this run reached the positive control",
    }));
}
