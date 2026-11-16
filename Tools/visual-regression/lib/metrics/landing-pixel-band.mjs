/**
 * The pixel band of a landing cell's base-against-tip capture pair: inside
 * twice the arms' same-build repeat floor, which is 0 (identical) where the
 * repeats are identical or unread on WebGPU.
 * @purpose Pixel metric for the landing cells: the changed-pixel count between two captures at tolerance 0 (lib/image-diff.mjs over lib/png-decode.mjs, with the largest channel delta outside chosen columns when a cross-renderer band asks for it), an arm's same-build repeat floor (the largest changed-pixel count between two of its captures from different invocations), the frame-level permutation rank of the base/tip split, and the band verdict on either renderer - within at changedPx <= 2 x the larger of the base and tip arms' repeat floors (the L-08 convention; a WebGPU pair without a floor, or with a floor of 0, is within only at 0 changed pixels, and a WebGL pair without a floor is unmeasured), and not-repeatable, with no pass or fail in it, when twice that floor reaches 1 % of the frame's pixel count (the ceiling the maintainer's ruling of 2026-11-14 set for every identity cell, recorded with its source on the band).
 * @status ACTIVE
 *
 * WHY A FLOOR. The 2026-10-22 water E11 run measured WebGL's own same-build
 * repeats moving 337, 1 and 1,057 pixels (max delta <= 9/255) on E-D, E-D-HDR
 * and E-H, and the base-against-tip pairs 445, 2 and 1,046: inside that noise,
 * outside a band of 0. WebGPU's repeats were byte-identical then, so a WebGPU
 * pair whose arms show no repeat movement keeps the band 0. A WebGPU pair whose
 * arms do show it (one odd pixel between two same-build runs; an identity cell
 * whose repeats moved 394,063 and 771,588 px) reads the same floor rule WebGL
 * does, and records that the floor was applied.
 *
 * NOT REPEATABLE. When the larger floor, doubled, reaches 1 % of the frame's
 * pixel count ({@link NOT_REPEATABLE_CEILING_PERCENT}), the cell's own
 * repeats move too much for a band to tell a change from that noise, and a
 * `within` would claim an identity the cell cannot show. The verdict is then
 * {@link NOT_REPEATABLE}, on either renderer, with the floor's share of the
 * frame and the ceiling that applied (`ceiling`: its percent, its pixel count
 * and its source). The ceiling is the maintainer's ruling of 2026-11-14 on the
 * water kit's identity cells: every identity cell, both renderers, so no cell
 * passes under a band wider than 1 % of its frame.
 *
 * THE FLOOR COMES FROM SEPARATE INVOCATIONS. A WebGL default frame changes per
 * invocation (one scene has been seen in three frame states), so repeats taken
 * inside one invocation understate the noise a base-against-tip pair crosses.
 * A capture may carry an `invocation` tag (a non-empty string; a merged report
 * keeps the tag a capture was written with). {@link repeatFloor} compares only
 * pairs of captures whose tags are both defined and different; the pairs that
 * share a tag are counted (`withinInvocationPairs`) and never used. An arm
 * with captures from fewer than two invocations has no floor (`floorPx: null`).
 *
 * THE ARM SPLIT. {@link armSplitRank} asks whether the base and tip frames
 * separate more cleanly than a random division of the same frames would.
 * The statistic of a split of the n frames into groups of the arms' sizes is
 * the number of pixels whose RGB is identical across every frame of each group
 * and differs between the two groups. Every split is evaluated (C(n, nB), or
 * C(n - 1, nB - 1) when the arms are the same size, because the two groups are
 * then interchangeable); the true split's p is the share of splits whose
 * statistic is at least the true one (ties count against the true split), and
 * the batch is held when p < 0.05 and the statistic is above 0. Bounds: n <= 16
 * frames (at most 12,870 splits), all frames the same size; a pixel is
 * classified once, by the partition of the frames its values make, so the
 * work is one pass over the pixels plus one lookup per split.
 *
 * NOT A RUNTIME VERDICT. `probe-landing-cells.mjs` writes the band into
 * `comparison[arm].pixels`; which cells claim pixel identity is a wave's
 * pre-registration (the E11 sheet names them), so the probe's exit code does
 * not read it. The pages' renderer check is a separate verdict
 * (`lib/landing-verdicts.mjs`): a capture from a page that ran on the other
 * renderer never reaches a floor or a pair.
 *
 * @module Tools/visual-regression/lib/metrics/landing-pixel-band
 */

import { readPng } from "../../../lib/png-decode.mjs";
import { diffImages } from "../image-diff.mjs";
import { PERF_VERDICTS } from "./perf-band.mjs";

/** Pixel pairs are compared exactly. */
export const PIXEL_PAIR_TOLERANCE = 0;

/**
 * The band verdict of an arm pair whose own same-build repeats move so many
 * pixels that no pair of captures can be judged against them: twice the
 * repeat floor reaches {@link NOT_REPEATABLE_CEILING_PERCENT} % of the frame's
 * pixel count. It is neither a pass nor a fail (a band that wide cannot tell a
 * change from the cell's own noise, so `within` would claim identity the cell
 * cannot show), and it applies to both renderers.
 */
export const NOT_REPEATABLE = "not-repeatable";

/**
 * The ceiling of {@link NOT_REPEATABLE} in percent of the frame's pixel count:
 * an arm pair reads not-repeatable when twice the larger same-build repeat
 * floor reaches it. 1 %, as the maintainer's ruling of 2026-11-14 on the water
 * kit's identity cells set it for every identity cell on both renderers (at
 * 1280 x 720, 9,216 px: a floor of 4,608 px or more).
 */
export const NOT_REPEATABLE_CEILING_PERCENT = 1;

/** Where {@link NOT_REPEATABLE_CEILING_PERCENT} comes from, as the band records it. */
export const NOT_REPEATABLE_CEILING_SOURCE =
  "the maintainer's ruling of 2026-11-14 on the water kit's identity cells: an identity cell reads not-repeatable when twice the larger same-build repeat floor reaches 1 % of the frame's pixel count, on both renderers";

/**
 * The not-repeatable ceiling of a frame: its percent, its pixel count (which
 * need not be whole) and its source. Pure.
 *
 * @param {number} framePx The frame's pixel count.
 * @returns {{percent: number, ceilingPx: number, framePx: number,
 *   source: string}}
 */
export function notRepeatableCeiling(framePx) {
  return {
    percent: NOT_REPEATABLE_CEILING_PERCENT,
    ceilingPx: (framePx * NOT_REPEATABLE_CEILING_PERCENT) / 100,
    framePx,
    source: NOT_REPEATABLE_CEILING_SOURCE,
  };
}

/**
 * An arm pair's pixel band is this multiple of the same-build repeat floor
 * (the L-08 convention), on either renderer. A WebGPU pair whose arms have no
 * floor, or a floor of 0, keeps the band 0.
 */
export const WEBGL_PIXEL_FLOOR_FACTOR = 2;

/**
 * The largest per-channel delta (RGB, 0-255) between two decoded images, over
 * the whole image and over the pixels outside `excludedColumns`. Pure.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} a
 * @param {{width: number, height: number, data: ArrayLike<number>}} b
 * @param {readonly number[]} excludedColumns Pixel columns (x) left out of
 *   `maxChannelOutsideExcluded`.
 * @returns {{maxChannel: number, maxChannelOutsideExcluded: number}}
 */
export function channelDeltaStats(a, b, excludedColumns) {
  const excluded = new Set(excludedColumns);
  let maxChannel = 0;
  let maxChannelOutsideExcluded = 0;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const i = (y * a.width + x) * 4;
      const delta = Math.max(
        Math.abs(a.data[i] - b.data[i]),
        Math.abs(a.data[i + 1] - b.data[i + 1]),
        Math.abs(a.data[i + 2] - b.data[i + 2]),
      );
      maxChannel = Math.max(maxChannel, delta);
      if (!excluded.has(x)) {
        maxChannelOutsideExcluded = Math.max(maxChannelOutsideExcluded, delta);
      }
    }
  }
  return { maxChannel, maxChannelOutsideExcluded };
}

/**
 * Changed pixels between two captures at {@link PIXEL_PAIR_TOLERANCE}. Node only.
 * With `excludedColumns` the result also carries the channel statistics
 * ({@link channelDeltaStats}) and the columns they excluded, which a
 * pre-registered cross-renderer band reads; without it the result is the
 * fields below only.
 *
 * @param {{path: string}} fromShot
 * @param {{path: string}} toShot
 * @param {{excludedColumns?: readonly number[]}} [options]
 * @returns {{measured: true, changedPx: number, mismatchPct: number,
 *   bbox: object, framePx: number, maxChannel?: number,
 *   maxChannelOutsideExcluded?: number,
 *   excludedColumns?: number[]}|{measured: false, reason: string}}
 */
export function pixelDiff(fromShot, toShot, { excludedColumns } = {}) {
  try {
    const a = readPng(fromShot.path);
    const b = readPng(toShot.path);
    if (a.width !== b.width || a.height !== b.height) {
      return {
        measured: false,
        reason: `size ${a.width}x${a.height} vs ${b.width}x${b.height}`,
      };
    }
    const diff = diffImages(a, b, { tolerance: PIXEL_PAIR_TOLERANCE });
    return {
      measured: true,
      changedPx: diff.changedPx,
      mismatchPct: diff.mismatchPct,
      bbox: diff.bbox,
      framePx: a.width * a.height,
      ...(Array.isArray(excludedColumns)
        ? {
            ...channelDeltaStats(a, b, excludedColumns),
            excludedColumns: [...excludedColumns],
          }
        : {}),
    };
  } catch (error) {
    return { measured: false, reason: String(error?.message ?? error) };
  }
}

/** Most frames {@link armSplitRank} evaluates (C(16, 8) = 12,870 splits). */
export const ARM_SPLIT_MAX_FRAMES = 16;

/** The arm split holds a batch only below this permutation p. */
export const ARM_SPLIT_HOLD_P = 0.05;

/** True when a capture's invocation tag is a usable (non-empty string) tag. */
function hasInvocation(shot) {
  return typeof shot?.invocation === "string" && shot.invocation.length > 0;
}

/**
 * An arm's same-build repeat floor: the largest changed-pixel count between
 * two of its captures that come from DIFFERENT invocations (both tags
 * defined). Pairs inside one invocation are counted, never used. Node only.
 *
 * @returns {{floorPx: number|null, pairs: number[], invocations: string[],
 *   crossInvocationPairs: number, withinInvocationPairs: number,
 *   reason?: string}}
 */
export function repeatFloor(arm) {
  const shots = arm?.captures ?? [];
  const invocations = [
    ...new Set(shots.filter(hasInvocation).map((shot) => shot.invocation)),
  ];
  const result = {
    floorPx: null,
    pairs: [],
    invocations,
    crossInvocationPairs: 0,
    withinInvocationPairs: 0,
  };
  if (shots.length < 2) {
    return { ...result, reason: "fewer than two runs" };
  }
  const cross = [];
  for (let i = 0; i < shots.length; i++) {
    for (let j = i + 1; j < shots.length; j++) {
      if (!hasInvocation(shots[i]) || !hasInvocation(shots[j])) {
        continue;
      }
      if (shots[i].invocation === shots[j].invocation) {
        result.withinInvocationPairs++;
      } else {
        cross.push([shots[i], shots[j]]);
      }
    }
  }
  result.crossInvocationPairs = cross.length;
  if (invocations.length < 2) {
    return {
      ...result,
      reason: `the arm's captures come from one invocation (${shots.length} runs): the WebGL floor needs separate invocations`,
    };
  }
  for (const [from, to] of cross) {
    const diff = pixelDiff(from, to);
    if (!diff.measured) {
      return { ...result, reason: diff.reason };
    }
    result.pairs.push(diff.changedPx);
  }
  return { ...result, floorPx: Math.max(...result.pairs) };
}

/**
 * The frame-level permutation rank of the base/tip split. Reads the PNGs of
 * both arms; every frame must have the same size. See the module header for
 * the statistic and the bounds. Node only.
 *
 * @param {ReadonlyArray<{path: string}>} baseShots The base arm's captures.
 * @param {ReadonlyArray<{path: string}>} tipShots The tip arm's captures.
 * @returns {{measured: true, frames: number, baseFrames: number,
 *   tipFrames: number, splits: number, statistic: number,
 *   constantSplitPx: number, rank: number, p: number, hold: boolean}
 *   |{measured: false, reason: string}}
 */
export function armSplitRank(baseShots, tipShots) {
  const nB = baseShots?.length ?? 0;
  const nT = tipShots?.length ?? 0;
  const n = nB + nT;
  if (nB < 1 || nT < 1) {
    return { measured: false, reason: "an arm has no captures" };
  }
  if (n > ARM_SPLIT_MAX_FRAMES) {
    return {
      measured: false,
      reason: `${n} frames exceed the ${ARM_SPLIT_MAX_FRAMES}-frame bound`,
    };
  }
  let frames;
  try {
    frames = [...baseShots, ...tipShots].map((shot) => readPng(shot.path));
  } catch (error) {
    return { measured: false, reason: String(error?.message ?? error) };
  }
  const { width, height } = frames[0];
  if (frames.some((f) => f.width !== width || f.height !== height)) {
    return {
      measured: false,
      reason: `frames differ in size (${frames.map((f) => `${f.width}x${f.height}`).join(", ")})`,
    };
  }
  // A pixel whose RGB takes exactly two values across the frames supports one
  // split only: the one whose groups are the frames of each value. Pixels with
  // one value (constant everywhere) or three or more (no group is constant)
  // support none. The partition is keyed by the mask holding frame 0.
  const byPartition = new Map();
  const values = new Array(n);
  for (let px = 0; px < width * height; px++) {
    const o = px * 4;
    for (let f = 0; f < n; f++) {
      const d = frames[f].data;
      values[f] = (d[o] << 16) | (d[o + 1] << 8) | d[o + 2];
    }
    let mask = 0;
    let other = -1;
    let twoValued = true;
    for (let f = 0; f < n; f++) {
      if (values[f] === values[0]) {
        mask |= 1 << f;
      } else if (other === -1) {
        other = values[f];
      } else if (values[f] !== other) {
        twoValued = false;
        break;
      }
    }
    if (twoValued && other !== -1) {
      byPartition.set(mask, (byPartition.get(mask) ?? 0) + 1);
    }
  }
  const full = (1 << n) - 1;
  const trueMask = (1 << nB) - 1;
  const unordered = nB === nT;
  const statisticOf = (groupMask) => {
    const key = groupMask & 1 ? groupMask : full ^ groupMask;
    return byPartition.get(key) ?? 0;
  };
  const statistic = statisticOf(trueMask);
  let splits = 0;
  let atLeast = 0;
  let greater = 0;
  for (let mask = 1; mask < full; mask++) {
    if (popcount(mask) !== nB || (unordered && !(mask & 1))) {
      continue;
    }
    splits++;
    const value = statisticOf(mask);
    if (value >= statistic) {
      atLeast++;
    }
    if (value > statistic) {
      greater++;
    }
  }
  const p = atLeast / splits;
  return {
    measured: true,
    frames: n,
    baseFrames: nB,
    tipFrames: nT,
    splits,
    statistic,
    constantSplitPx: statistic,
    rank: greater + 1,
    p,
    hold: p < ARM_SPLIT_HOLD_P && statistic > 0,
  };
}

/** Number of set bits of a non-negative 32-bit integer. */
function popcount(value) {
  let count = 0;
  for (let v = value; v; v &= v - 1) {
    count++;
  }
  return count;
}

/**
 * The frame's pixel count a band is judged against: the caller's `framePx`,
 * else the size the arms' captures record (the tip's first, then the base's).
 * `null` when none is known. Pure.
 */
function framePixelsOf(framePx, baseArm, tipArm) {
  if (Number.isFinite(framePx) && framePx > 0) {
    return framePx;
  }
  for (const shot of [
    ...(tipArm?.captures ?? []),
    ...(baseArm?.captures ?? []),
  ]) {
    const area = shot?.width * shot?.height;
    if (Number.isFinite(area) && area > 0) {
      return area;
    }
  }
  return null;
}

/**
 * The pixel band of one arm pair, on either renderer. An arm pair has a floor
 * when BOTH arms have one ({@link repeatFloor}: pairs from different
 * invocations; an arm without two invocations has none). The band is
 * {@link WEBGL_PIXEL_FLOOR_FACTOR} x the larger of the two floors; `within`
 * at changedPx <= the band, `over` above it.
 *
 * - WebGL without a floor reads `unmeasured` at any non-zero count (nothing
 *   says how much a repeat moves).
 * - WebGPU without a floor, or with a floor of 0 (same-build repeats
 *   identical), keeps the band 0: `within` only at 0 changed pixels.
 * - `not-repeatable` ({@link NOT_REPEATABLE}) on either renderer, with no
 *   pass or fail in it: the larger floor of the arms that have one, doubled,
 *   reaches {@link NOT_REPEATABLE_CEILING_PERCENT} % of the frame's pixel
 *   count. The floor's share of the frame is recorded, and `ceiling`
 *   ({@link notRepeatableCeiling}) says which ceiling was read and where it
 *   comes from whenever a floor and the frame's size are known.
 * - A verdict that passed with a floor above 0 says so: `floorApplied` is true
 *   when the floor set a band above 0, and `passedUnderFloor` when the pair
 *   changed pixels and read `within` only because of it.
 *
 * A WebGL record also carries `armSplit` ({@link armSplitRank}) when both arms
 * have at least two captures. Node only (it reads the repeat captures).
 *
 * @param {{renderer: string, changedPx: number, baseArm: object,
 *   tipArm: object, framePx?: number}} input `framePx` is the frame's pixel
 *   count; without it the captures' recorded size is used.
 * @returns {object} `{rule, verdict, limitPx, floorPx, floorApplied,
 *   passedUnderFloor, framePx, floorFraction, baseFloor, tipFloor,
 *   armSplit?, ceiling?, notRepeatable?, reasons}`.
 */
export function pixelBand({
  renderer,
  changedPx,
  baseArm,
  tipArm,
  framePx = null,
}) {
  const webgl = renderer === "webgl";
  const baseFloor = repeatFloor(baseArm);
  const tipFloor = repeatFloor(tipArm);
  const band = {
    rule: webgl ? "webgl-repeat-floor" : "identical",
    factor: WEBGL_PIXEL_FLOOR_FACTOR,
    baseFloor,
    tipFloor,
    floorPx: null,
    limitPx: webgl ? null : 0,
    floorApplied: false,
    passedUnderFloor: false,
    framePx: framePixelsOf(framePx, baseArm, tipArm),
    floorFraction: null,
    verdict: PERF_VERDICTS.UNMEASURED,
    reasons: [],
  };
  const baseCaptures = baseArm?.captures ?? [];
  const tipCaptures = tipArm?.captures ?? [];
  if (webgl && baseCaptures.length >= 2 && tipCaptures.length >= 2) {
    band.armSplit = armSplitRank(baseCaptures, tipCaptures);
  }
  const floors = [baseFloor.floorPx, tipFloor.floorPx].filter((floor) =>
    Number.isFinite(floor),
  );
  if (floors.length === 2) {
    band.floorPx = Math.max(...floors);
    band.limitPx = WEBGL_PIXEL_FLOOR_FACTOR * band.floorPx;
    band.floorApplied = band.floorPx > 0;
    if (!webgl && band.floorApplied) {
      band.rule = "webgpu-repeat-floor";
    }
  }
  // An arm whose own repeats move 1 % of the frame or more cannot carry an
  // identity claim, whether or not the other arm has a floor.
  if (floors.length > 0 && band.framePx !== null) {
    const widest = Math.max(...floors);
    band.floorFraction = widest / band.framePx;
    band.ceiling = notRepeatableCeiling(band.framePx);
    // Compared in whole numbers (100 x twice the floor against percent x the
    // frame), so the ceiling of a frame that is not a multiple of 100 px is
    // exact.
    if (
      100 * WEBGL_PIXEL_FLOOR_FACTOR * widest >=
      NOT_REPEATABLE_CEILING_PERCENT * band.framePx
    ) {
      band.verdict = NOT_REPEATABLE;
      band.notRepeatable = {
        floorPx: widest,
        framePx: band.framePx,
        floorFraction: band.floorFraction,
        ceilingPx: band.ceiling.ceilingPx,
        ceilingPercent: band.ceiling.percent,
        ceilingSource: band.ceiling.source,
      };
      band.reasons.push(
        `the same-build repeats differ by up to ${widest} px of a ${band.framePx} px frame (${(band.floorFraction * 100).toFixed(1)} %): ${WEBGL_PIXEL_FLOOR_FACTOR} x that reaches ${band.ceiling.percent} % of the frame (${band.ceiling.ceilingPx} px), so no pair can be judged`,
      );
      return band;
    }
  }
  if (changedPx === 0) {
    band.verdict = PERF_VERDICTS.WITHIN;
    return band;
  }
  if (band.limitPx === null) {
    band.reasons.push(
      `no same-build repeat floor (base: ${baseFloor.reason ?? "read"}; tip: ${tipFloor.reason ?? "read"})`,
    );
    return band;
  }
  band.verdict =
    changedPx <= band.limitPx ? PERF_VERDICTS.WITHIN : PERF_VERDICTS.OVER;
  if (band.verdict === PERF_VERDICTS.WITHIN) {
    band.passedUnderFloor = band.floorApplied;
  } else if (band.floorPx === null) {
    band.reasons.push(
      `${changedPx} px changed; the band is 0 (no repeat floor on both arms: base ${baseFloor.reason ?? "read"}; tip ${tipFloor.reason ?? "read"})`,
    );
  } else {
    band.reasons.push(
      `${changedPx} px changed exceeds ${WEBGL_PIXEL_FLOOR_FACTOR} x the repeat floor ${band.floorPx} px = ${band.limitPx} px`,
    );
  }
  return band;
}
