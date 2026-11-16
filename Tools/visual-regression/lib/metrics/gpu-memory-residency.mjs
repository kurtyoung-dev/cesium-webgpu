/**
 * PF-4, GPU memory residency from the in-page device census, and its base-
 * against-tip reading: no more than the declared allocation, and no growth
 * across a steady-state window.
 * @purpose PF-4 for the R-2026-10-22-3 performance leg: reduces lib/gpu-device-census.mjs snapshots to live texture and buffer bytes, measures growth between the snapshots that open and close a settled window, and reads base vs tip (tip live bytes <= base + max(the unit's declared allocation, the provisional same-build floor RESIDENCY_PROVISIONAL_FLOOR, 40 000 B, flagged on the record and on the verdict, until a calibration leg measures it); every tip window's growth no larger than the largest base growth plus the base arm's growth spread, base growths clamped at 0 first, so one leaking repeat fails; a window with no census read makes the verdict unmeasured, never dropped); a cell that names a registered allocation in the cell table (E-FFT-ifft with the FFT ocean on: FFT_OCEAN_RESIDENCY_ALLOCATION, 15,204,336 B + 2 x width x height x 4 B + 1,936 B, 22,579,072 B at 1280 x 720, and that cell's own 86,660 B floor, as the maintainer's ruling of 2026-11-14 registered them) is within when tip <= base + the formula at its frame + its floor, unmeasured when the frame's size is unknown or differs between the arms.
 * @status ACTIVE
 *
 * WHAT THE BYTES ARE. The census estimates each texture from its descriptor
 * (size, format, mip chain, sample count, array layers) and takes each buffer
 * at its declared size, adds on creation and subtracts on `destroy()`. It is
 * the plan's stand-in "until 3528's `WebGPUCloudMemoryUsage` lands (W8b)": a
 * kit-side count of `createTexture` / `createBuffer` sizes. It does not see
 * driver padding, and a texture whose format it cannot size is counted under
 * `unknownSize` and left out of the bytes; both are reported, so an estimate is
 * never read as a measurement of the driver.
 *
 * THE ALLOCATION RULE. A wave brief declares how many bytes each unit is
 * allowed to add (`bands.allocationBytes`, default 0). The arm value is the
 * median, across same-build repeats, of the live bytes at the END of the
 * window; within when tip <= base + allocation. PF-4's arithmetic is additive,
 * not relative, so the repeat-spread band of PF-1/PF-2 does not apply.
 *
 * A CELL'S REGISTERED ALLOCATION. A cell whose feature's own resources are
 * known registers them in the cell table (`residencyAllocation`): a formula of
 * the frame's size and the cell's own measured floor
 * ({@link FFT_OCEAN_RESIDENCY_ALLOCATION}, E-FFT-ifft's, as the maintainer's
 * ruling of 2026-11-14 registered it). That cell is within when tip <= base +
 * the formula at its frame + its floor, so it measures growth beyond its
 * feature's cost; the wave's declared allocation and the provisional floor
 * below are recorded and not read. Every other cell reads the rules below.
 *
 * THE PROVISIONAL FLOOR. The allocation actually used is max(declared,
 * RESIDENCY_ALLOWANCE_FLOOR_BYTES). The same build served twice moved its
 * live bytes by 37 140 B between two repeats whose textures were identical and
 * whose live buffer count differed (119 against 113), so an allowance of 0 B
 * cannot tell a regression from the census's own run-to-run spread. The floor is
 * that spread rounded up, from one arm and two repeats: PROVISIONAL, flagged on
 * the record (`provisionalFloor`) and on the verdict, until a same-build
 * calibration leg measures it. It touches liveBytes only; growth is unchanged.
 * A declared allocation above the floor wins and leaves no mark, and an arm
 * pair that did not both count live bytes (a WebGL page's census reads 0 B)
 * reads its declared allocation, the record saying why. The verdict's
 * mark carries `decided`, true when the declared allocation alone would have
 * read the tip `over` (true also when the tip is over even with the floor).
 *
 * THE GROWTH RULE ("growth 0 within the repeat spread"). Each run's growth is
 * end minus start over the steady window. Every base growth is first clamped
 * at 0; within when every tip run's growth is no larger than the largest
 * clamped base growth plus the spread of the clamped base growths (max - min).
 * A scene whose base also grows is not made worse by a tip that grows by the
 * same. The clamp is the seat's ruling on Ettenmoors pass 2, N-3: a base
 * window that FREES memory (an eviction inside the window) is not noise that
 * buys the tip leak room, so base [-50 MB, 0] allows the tip 0, not 50 MB.
 * The spread is the base arm's, as PF-1/PF-2 size their band by the base arm
 * (perf-band.mjs): an allowance widened by the tip's OWN spread reduced the
 * rule to "the tip's best repeat did not grow", so a tip on which one of N
 * repeats leaked passed (Ettenmoors pass 1, D1). Now that repeat fails.
 *
 * A MISSING READ IS NOT DROPPED (pass 2, N-4; the D4 rule of startup-compile).
 * A window whose census read is missing (no run, a page without the census, a
 * snapshot without bytes) has no end bytes and no growth. It is listed in
 * `missingWindows` and its reasons, and it makes that statistic `unmeasured`
 * unless the windows that were read already read `over`: a run that failed to
 * report can never turn a leak into a pass, nor a gap into a `within`.
 *
 * @module Tools/visual-regression/lib/metrics/gpu-memory-residency
 */

import {
  PERF_VERDICTS,
  finiteValues,
  floorMarkUnder,
  median,
  resolveBands,
  worstVerdict,
} from "./perf-band.mjs";

/** The same-build spread of live bytes, rounded up (see THE PROVISIONAL FLOOR). */
export const RESIDENCY_ALLOWANCE_FLOOR_BYTES = 40000;

export const RESIDENCY_PROVISIONAL_FLOOR = Object.freeze({
  floorBytes: RESIDENCY_ALLOWANCE_FLOOR_BYTES,
  flag: "provisional-floor",
  source:
    "KIT6 phase-2 item-6 E-W-ground-hdr|webgpu base-pair spread of 37,140 B (346,667,833 vs 346,630,693 live bytes, 119 vs 113 live buffers), two repeats, one arm",
});

/**
 * The PF-4 allocation the FFT ocean page (`E-FFT-ifft`, the ocean on) is
 * judged against, and that cell's own floor, as the maintainer's ruling of
 * 2026-11-14 on the water kit registered them. The allocation is the FFT
 * ocean's own resources, measured by label in the device census at 1280 x 720
 * with a 4-byte scene colour: 15,204,336 B of fixed-size three-cascade FFT
 * fields (noise, h0, four field textures, the displacement and slope-variance
 * mip chains, the foam ping-pong), two viewport-sized refraction textures (the
 * globe-depth snapshot and the refraction capture, width x height x 4 B each)
 * and 1,936 B of buffers: 22,579,072 B there. A frame of another size reads
 * the formula at its own width and height, never the 1280 x 720 figure. The
 * floor is that cell's measured same-build spread (terrain buffers between two
 * invocations of one build), 86,660 B, and no larger: the cell is within when
 * the tip holds at most allocation + floor more than the base. Only a cell
 * that names this registration in the cell table reads it; every other cell
 * keeps the declared allocation and {@link RESIDENCY_PROVISIONAL_FLOOR}.
 */
export const FFT_OCEAN_RESIDENCY_ALLOCATION = Object.freeze({
  id: "fft-ocean",
  fixedBytes: 15204336,
  viewportTextures: 2,
  bytesPerPixel: 4,
  bufferBytes: 1936,
  floorBytes: 86660,
  formula: "15,204,336 B + 2 x width x height x 4 B + 1,936 B",
  measuredAt: Object.freeze({
    width: 1280,
    height: 720,
    allocationBytes: 22579072,
  }),
  source:
    "the FFT ocean's own resources by census label on the water batch's engine, E-FFT-ifft at 1280 x 720 with a 4-byte scene colour (15,204,336 B fixed FFT fields, 2 x 1280 x 720 x 4 B refraction snapshot and capture, 1,936 B buffers); none of it is allocated with the ocean off (E-FFT-ifft-off)",
  floorSource:
    "E-FFT-ifft's largest same-build spread of live bytes between two invocations of one build, 86,660 B (terrain vertex and index buffers)",
  ruling:
    "the maintainer's ruling of 2026-11-14 on the water kit: register the FFT ocean's allocation with its formula and set this cell's floor to its measured same-build spread, 86,660 B, no larger",
});

/**
 * A registered allocation's bytes at a frame: the formula's value at that
 * width and height. Pure.
 *
 * @param {{fixedBytes: number, viewportTextures: number,
 *   bytesPerPixel: number, bufferBytes: number}} registration
 * @param {{width: number, height: number}} frame
 * @returns {number}
 */
export function registeredAllocationBytes(registration, frame) {
  return (
    registration.fixedBytes +
    registration.viewportTextures *
      frame.width *
      frame.height *
      registration.bytesPerPixel +
    registration.bufferBytes
  );
}

/** A frame's `{width, height}` when both are positive whole numbers, else null. */
function frameSize(frame) {
  const whole = (value) => Number.isInteger(value) && value > 0;
  return whole(frame?.width) && whole(frame?.height)
    ? { width: frame.width, height: frame.height }
    : null;
}

const isFiniteNumber = (value) =>
  typeof value === "number" && Number.isFinite(value);

const kindBytes = (kind) =>
  isFiniteNumber(kind?.liveBytes) ? kind.liveBytes : null;

/**
 * One census snapshot's residency.
 *
 * @param {unknown} snapshot A `readGpuDeviceCensus` result.
 * @returns {{installed: boolean, liveBytes: number|null,
 *   textureLiveBytes: number|null, bufferLiveBytes: number|null,
 *   liveTextures: number|null, liveBuffers: number|null,
 *   unknownSize: number}} Bytes are null when the census was not installed
 *   (a page without WebGPU), never 0.
 */
export function summarizeResidency(snapshot) {
  if (snapshot?.installed !== true) {
    return {
      installed: false,
      liveBytes: null,
      textureLiveBytes: null,
      bufferLiveBytes: null,
      liveTextures: null,
      liveBuffers: null,
      unknownSize: 0,
    };
  }
  const textureLiveBytes = kindBytes(snapshot.textures);
  const bufferLiveBytes = kindBytes(snapshot.buffers);
  const liveCount = (kind) =>
    isFiniteNumber(kind?.created) && isFiniteNumber(kind?.destroyed)
      ? kind.created - kind.destroyed - (kind.freedByDevice ?? 0)
      : null;
  return {
    installed: true,
    liveBytes:
      textureLiveBytes === null || bufferLiveBytes === null
        ? null
        : textureLiveBytes + bufferLiveBytes,
    textureLiveBytes,
    bufferLiveBytes,
    liveTextures: liveCount(snapshot.textures),
    liveBuffers: liveCount(snapshot.buffers),
    unknownSize:
      (snapshot.textures?.unknownSize ?? 0) +
      (snapshot.buffers?.unknownSize ?? 0),
  };
}

/**
 * Growth across a window: end minus start, in total and by kind.
 *
 * @param {unknown} start The snapshot that opens the window.
 * @param {unknown} end The snapshot that closes it.
 * @returns {{growthBytes: number|null, textureGrowthBytes: number|null,
 *   bufferGrowthBytes: number|null, start: object, end: object}}
 */
export function residencyGrowth(start, end) {
  const a = summarizeResidency(start);
  const b = summarizeResidency(end);
  const delta = (x, y) => (x === null || y === null ? null : y - x);
  return {
    growthBytes: delta(a.liveBytes, b.liveBytes),
    textureGrowthBytes: delta(a.textureLiveBytes, b.textureLiveBytes),
    bufferGrowthBytes: delta(a.bufferLiveBytes, b.bufferLiveBytes),
    start: a,
    end: b,
  };
}

/**
 * liveBytes against a cell's registered allocation (see
 * {@link FFT_OCEAN_RESIDENCY_ALLOCATION}): within when tip <= base + the
 * formula's value at the frame + the registration's floor. Writes the verdict,
 * the limit, the allowance used and the `registeredAllocation` record (the
 * formula, the frame, the allocation there, the floor, the allowance and the
 * residual beyond the allocation) onto `residency`. A frame whose size is
 * unknown, or arms whose frames differ in size, leave the verdict `unmeasured`
 * with the sizes named: the formula is read only at the frame it is judging.
 *
 * @param {object} residency The liveBytes record, its base and tip set.
 * @param {object} registration The cell's registered allocation.
 * @param {{base?: object|null, tip?: object|null}|null} frames
 * @param {{allocationBytes: number}} resolved The wave's resolved bands.
 */
function judgeCellAllocation(residency, registration, frames, resolved) {
  const tipFrame = frameSize(frames?.tip);
  const baseFrame = frameSize(frames?.base);
  const record = {
    id: registration.id,
    formula: registration.formula,
    measuredAt: registration.measuredAt,
    frame: tipFrame,
    allocationBytes: null,
    floorBytes: registration.floorBytes,
    allowanceBytes: null,
    residualBytes: null,
    declaredAllocationBytes: resolved.allocationBytes,
    source: registration.source,
    floorSource: registration.floorSource,
    ruling: registration.ruling,
  };
  residency.registeredAllocation = record;
  // The general provisional floor stands in for a spread no one measured on
  // the cell; this cell's floor was measured, so the general one is not read.
  residency.provisionalFloor = {
    flag: RESIDENCY_PROVISIONAL_FLOOR.flag,
    floorBytes: RESIDENCY_PROVISIONAL_FLOOR.floorBytes,
    source: RESIDENCY_PROVISIONAL_FLOOR.source,
    registeredAllocationBytes: resolved.allocationBytes,
    applied: false,
    notApplicable: `the cell registers its own allocation and floor (${registration.id})`,
  };
  const size = (frame) => `${frame.width} x ${frame.height}`;
  if (tipFrame === null) {
    residency.reasons.push(
      `NOT RUN: the frame's size is unknown, and the registered allocation (${registration.formula}) is read only at the frame it judges`,
    );
    return;
  }
  if (
    baseFrame !== null &&
    (baseFrame.width !== tipFrame.width || baseFrame.height !== tipFrame.height)
  ) {
    residency.reasons.push(
      `NOT RUN: the arms' frames differ in size (base ${size(baseFrame)}, tip ${size(tipFrame)}), so the registered allocation (${registration.formula}) has no one frame to be read at`,
    );
    return;
  }
  const allocation = registeredAllocationBytes(registration, tipFrame);
  const allowance = allocation + registration.floorBytes;
  record.allocationBytes = allocation;
  record.allowanceBytes = allowance;
  record.residualBytes = residency.tip - residency.base - allocation;
  residency.allocationBytes = allowance;
  residency.limit = residency.base + allowance;
  residency.verdict =
    residency.tip <= residency.limit
      ? PERF_VERDICTS.WITHIN
      : PERF_VERDICTS.OVER;
  if (residency.verdict === PERF_VERDICTS.OVER) {
    residency.reasons.push(
      `tip ${residency.tip} B exceeds base ${residency.base} B + the registered allocation ${allocation} B at ${size(tipFrame)} (${registration.formula}) + the registered floor ${registration.floorBytes} B: ${record.residualBytes} B beyond the allocation`,
    );
  }
}

/**
 * PF-4, base arm against tip arm.
 *
 * @param {object} input
 * @param {Array<{start: unknown, end: unknown}>} input.baseRuns One window per
 *   base repeat.
 * @param {Array<{start: unknown, end: unknown}>} input.tipRuns One per tip
 *   repeat.
 * @param {object} [input.bands] Pre-registered band overrides; PF-4 reads
 *   `allocationBytes`.
 * @param {object|null} [input.cellAllocation] The allocation the cell
 *   registers ({@link FFT_OCEAN_RESIDENCY_ALLOCATION}'s shape), or null. With
 *   one, liveBytes is within when the tip holds at most the formula's value at
 *   the frame plus the registration's floor more than the base; neither the
 *   wave's declared allocation nor the provisional floor is read (both are
 *   recorded). A frame whose size is unknown, or arms whose frames differ in
 *   size, read `unmeasured` naming the sizes: the formula is never read at a
 *   frame it was not given.
 * @param {{base?: object|null, tip?: object|null}|null} [input.frames] The
 *   arms' frame sizes (`{width, height}`), read only with a cell allocation.
 * @returns {{metric: "PF-4", verdict: string, residency: object,
 *   growth: object, runs: {base: object[], tip: object[]},
 *   provisionalFloor?: {flag: string, floorBytes: number,
 *   registeredAllocationBytes: number, decided: boolean}}} The mark is present
 *   only when the provisional floor was the larger allowance.
 */
export function residencyVerdict({
  baseRuns,
  tipRuns,
  bands,
  cellAllocation = null,
  frames = null,
}) {
  const resolved = resolveBands(bands);
  const windows = (runs) =>
    (Array.isArray(runs) ? runs : []).map((run) =>
      residencyGrowth(run?.start, run?.end),
    );
  const base = windows(baseRuns);
  const tip = windows(tipRuns);
  // N-4: a window with no census read is named, never filtered away.
  const unread = (pick) => [
    ...base.flatMap((run, index) =>
      pick(run) === null ? [`base window ${index}`] : [],
    ),
    ...tip.flatMap((run, index) =>
      pick(run) === null ? [`tip window ${index}`] : [],
    ),
  ];
  const markUnread = (record, labels) => {
    record.missingWindows = labels;
    if (labels.length > 0 && record.verdict !== PERF_VERDICTS.OVER) {
      record.verdict = PERF_VERDICTS.UNMEASURED;
    }
    for (const label of labels) {
      record.reasons.push(`${label} has no census read of ${record.statistic}`);
    }
  };

  const baseLive = median(base.map((run) => run.end.liveBytes));
  const tipLive = median(tip.map((run) => run.end.liveBytes));
  const residency = {
    metric: "PF-4",
    statistic: "liveBytes",
    verdict: PERF_VERDICTS.UNMEASURED,
    base: baseLive,
    tip: tipLive,
    allocationBytes: resolved.allocationBytes,
    limit: null,
    reasons: [],
  };
  let floorMark = null;
  if (baseLive === null || tipLive === null) {
    residency.reasons.push(
      "no installed census at the end of a window on one of the arms",
    );
  } else if (cellAllocation !== null) {
    judgeCellAllocation(residency, cellAllocation, frames, resolved);
  } else {
    const registered = resolved.allocationBytes;
    // The floor stands in for a spread the census measured, so it applies
    // only where both arms counted live bytes: a WebGL page's census counts
    // none and reads 0 B, where a floor would mean nothing.
    const bytesMeasured = baseLive > 0 && tipLive > 0;
    const floorApplied =
      bytesMeasured && RESIDENCY_PROVISIONAL_FLOOR.floorBytes > registered;
    const allowance = floorApplied
      ? RESIDENCY_PROVISIONAL_FLOOR.floorBytes
      : registered;
    residency.allocationBytes = allowance;
    residency.provisionalFloor = {
      flag: RESIDENCY_PROVISIONAL_FLOOR.flag,
      floorBytes: RESIDENCY_PROVISIONAL_FLOOR.floorBytes,
      source: RESIDENCY_PROVISIONAL_FLOOR.source,
      registeredAllocationBytes: registered,
      applied: floorApplied,
      ...(bytesMeasured
        ? {}
        : { notApplicable: "no live bytes measured on both arms" }),
    };
    if (floorApplied) {
      floorMark = {
        flag: RESIDENCY_PROVISIONAL_FLOOR.flag,
        floorBytes: RESIDENCY_PROVISIONAL_FLOOR.floorBytes,
        registeredAllocationBytes: registered,
        decided: tipLive > baseLive + registered,
      };
    }
    residency.limit = baseLive + allowance;
    residency.verdict =
      tipLive <= residency.limit ? PERF_VERDICTS.WITHIN : PERF_VERDICTS.OVER;
    if (residency.verdict === PERF_VERDICTS.OVER) {
      residency.reasons.push(
        `tip ${tipLive} B exceeds base ${baseLive} B + ${floorApplied ? "provisional floor" : "declared"} ${allowance} B`,
      );
    }
  }
  markUnread(
    residency,
    unread((run) => run.end.liveBytes),
  );

  const baseGrowths = finiteValues(base.map((run) => run.growthBytes));
  const tipGrowths = finiteValues(tip.map((run) => run.growthBytes));
  const growth = {
    metric: "PF-4",
    statistic: "growthBytes",
    verdict: PERF_VERDICTS.UNMEASURED,
    base: baseGrowths,
    tip: tipGrowths,
    allowance: null,
    reasons: [],
  };
  if (baseGrowths.length === 0 || tipGrowths.length === 0) {
    growth.reasons.push("no measured window on one of the arms");
  } else {
    // N-3 (seat ruling): clamp before the largest AND the spread.
    const clampedBase = baseGrowths.map((value) => (value < 0 ? 0 : value));
    const baseSpread = Math.max(...clampedBase) - Math.min(...clampedBase);
    growth.baseClamped = clampedBase;
    growth.baseSpread = baseSpread;
    growth.allowance = Math.max(...clampedBase) + baseSpread;
    const worst = Math.max(...tipGrowths);
    growth.verdict =
      worst <= growth.allowance ? PERF_VERDICTS.WITHIN : PERF_VERDICTS.OVER;
    if (growth.verdict === PERF_VERDICTS.OVER) {
      growth.reasons.push(
        `a tip window grew ${worst} B, over the allowance ${growth.allowance} B`,
      );
    }
  }
  markUnread(
    growth,
    unread((run) => run.growthBytes),
  );

  const verdict = worstVerdict([residency, growth]);
  // The record's own mark follows the verdict rule the entry reads.
  const mark = floorMarkUnder(floorMark, verdict);
  return {
    metric: "PF-4",
    verdict,
    residency,
    growth,
    ...(mark ? { provisionalFloor: mark } : {}),
    runs: { base, tip },
  };
}
