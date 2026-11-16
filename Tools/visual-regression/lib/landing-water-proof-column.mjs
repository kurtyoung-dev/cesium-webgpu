/**
 * The column proof kind of the water proof cells' verdicts: the depth-test
 * column's agreement at each altitude, and each page with the log depth off
 * against its log-depth twin.
 * @purpose Verdict piece for the landing probe's water proof cells (lib/landing-water-proof-verdicts.mjs calls it through its PROOF_KINDS table): `proveAltitudeAgreement(ctx)` judges E-FFT-column (each altitude group's default and depth-test-against-terrain frames, and each page with the log depth off and its log-depth twin, agree within the cell's limit over the whole frame AND over the round-2 region, a pair failing when either domain reads over) and records, as readings, the per-frustum row-band means of every page that carries the frustum split of its frame; it pushes verdicts and readings onto the group's `ctx`, never throws on a page record and reads every frame through the group's cache.
 * @status ACTIVE
 *
 * THE GROUP CONTEXT. The caller (`waterProofReadings`) builds one `ctx` per
 * cell, renderer and run, as lib/landing-water-proof-globe-lamp.mjs describes;
 * `ctx.helpers` carries the verdict file's own page readers and id builders,
 * so this piece and the verdict file cannot disagree on what a page that did
 * not run is.
 *
 * VERDICT IDS. `${cell}:${renderer}:run${run}:column-<group>` (one per group of
 * the proof) and `${cell}:${renderer}:run${run}:column-<twin>` (one per twin
 * group), each with its readings `<id>` (the whole frame) and `<id>:region`
 * (the round-2 region), and the readings
 * `${cell}:${renderer}:${page}:run${run}:frustum-bands-<plane>`.
 *
 * WHAT EACH VERDICT PROVES.
 * - `column-<group>`: the default and depth-test-against-terrain frames agree within
 *   `maxMeanAbsDelta` at every altitude of the group, over the WHOLE frame (the proof's
 *   `roi` is null: the camera's frustum is split, so a region of the frame lies in one
 *   frustum and cannot see a defect in another) AND over the round-2 region (the proof's
 *   `readingRoi`): both are judged, and the verdict fails when either reads over its limit.
 *   The whole frame adds a judgement and removes none: the region reads a mean the
 *   whole frame dilutes (a pair at 2.2177 in the region reads 1.6397 over the frame). The
 *   verdict's `rows` are the whole frame's, its `regionRows` the region's, and the
 *   reading `<id>:region` (`judged: true`) carries the region's result. It cannot say
 *   which of the two frames is right, and it cannot see a defect both frames share.
 *   `column-log-twin`: each page with the log depth off agrees with its log-depth twin
 *   within the same limit, on the same two domains and judged the same way (a pair fails
 *   when either domain reads over; `rows`, `regionRows`, `<id>:region`), which does see a
 *   defect both depth-test frames share. The region is judged for the twins for the same
 *   reason: a twin pair at 2.3467 in the region reads 1.7097 over the frame.
 *   A domain that cannot be measured (the region empty after clamping to a small frame),
 *   with no measured domain over its limit, is NOT RUN naming it, never a pass; a measured
 *   domain over its limit is a FAIL whatever the other reads.
 *   Readings: when the cell carries `frustumSplits` and a page record the frustum split of its
 *   frame, the mean luma of the row bands the sea plane's and the ground plane's crossings of
 *   the splits cut (`<page>:frustum-bands-<plane>`, `judged: false`; nothing fails on them).
 *
 * @module Tools/visual-regression/lib/landing-water-proof-column
 */

import {
  altitudeAgreement,
  frustumBandMeans,
} from "./metrics/water-proof-metrics.mjs";

/**
 * Judge a set of page pairs over one region: every pair's two frames must
 * agree within `maxMeanAbsDelta`. NOT RUN, naming the missing pages, when any
 * page of a pair cannot be read. Never pushes: the caller does.
 *
 * @param {object} ctx
 * @param {Array<{altitudeMeters: number, label?: string, first: string, second: string}>} pairs
 *   `first` and `second` are page names; the metric's "default" and "depth test"
 *   frames are the first and the second.
 * @param {{roi: object|null, maxMeanAbsDelta: number}} options
 * @returns {{reason: string}|{result: object}}
 */
function agreementOfPairs(ctx, pairs, { roi, maxMeanAbsDelta }) {
  const { loadPage } = ctx.helpers;
  const loaded = [];
  const missing = [];
  for (const pair of pairs) {
    const first = loadPage(
      ctx,
      ctx.byPage.get(pair.first),
      `page "${pair.first}"`,
    );
    const second = loadPage(
      ctx,
      ctx.byPage.get(pair.second),
      `page "${pair.second}"`,
    );
    if (first.reason !== undefined) {
      missing.push(first.reason);
    }
    if (second.reason !== undefined) {
      missing.push(second.reason);
    }
    if (first.reason === undefined && second.reason === undefined) {
      loaded.push({
        altitudeMeters: pair.altitudeMeters,
        ...(pair.label === undefined ? {} : { label: pair.label }),
        defaultImage: first.image,
        depthTestImage: second.image,
      });
    }
  }
  if (missing.length > 0) {
    return { reason: missing.join("; ") };
  }
  const result = altitudeAgreement(loaded, { roi, maxMeanAbsDelta });
  return result.measured === true ? { result } : { reason: result.reason };
}

/** The rows that disagree, named for a reason: "40 m (mean |delta| 3)" or "default-40 (...)". */
const disagreeing = (result) =>
  result.rows
    .filter((row) => row.agree !== true)
    .map(
      (row) =>
        `${row.label ?? `${row.altitudeMeters} m`} (mean |delta| ${row.meanAbsDelta})`,
    )
    .join(", ");

/**
 * The per-frustum row bands of every page that carries the frustum split of
 * its frame: a reading, `judged: false`, never a verdict. A page without the
 * record is passed over; a record that is not available, or a capture that
 * cannot be read, is a reading that says so.
 */
function readFrustumBands(ctx) {
  const { loadCapture, pageIdOf, pageStoppedReason } = ctx.helpers;
  for (const [pageName, record] of ctx.byPage) {
    const splits = record?.frustumSplits;
    if (
      splits === null ||
      typeof splits !== "object" ||
      pageStoppedReason(record) !== null
    ) {
      continue;
    }
    const base = `${pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run)}:frustum-bands`;
    if (splits.available !== true) {
      ctx.readings.push({
        id: base,
        judged: false,
        measured: false,
        reason: splits.reason ?? "the frustum split is not available",
      });
      continue;
    }
    const loaded = loadCapture(
      ctx,
      record.capture,
      `page "${pageName}"`,
      record,
    );
    for (const plane of ["seaPlane", "groundPlane"]) {
      const crossings = splits[plane]?.crossings;
      if (!Array.isArray(crossings)) {
        continue;
      }
      const id = `${base}-${plane}`;
      if (loaded.reason !== undefined) {
        ctx.readings.push({
          id,
          judged: false,
          measured: false,
          reason: loaded.reason,
        });
        continue;
      }
      ctx.readings.push({
        id,
        judged: false,
        height: splits[plane].height ?? null,
        ...frustumBandMeans(loaded.image, crossings),
      });
    }
  }
}

/**
 * Judge one group's page pairs on both domains and push its verdict and
 * readings: over the whole frame (`roi`, null) and over the round-2 region
 * (`regionRoi`; without one, the whole frame alone). The verdict fails when
 * either domain reads over the proof's limit, naming each domain that does;
 * with none over, a domain that cannot be measured is NOT RUN naming it, never
 * a pass. The verdict's `rows` are the whole frame's and its `regionRows` the
 * region's; the readings `<id>` (the whole frame) and `<id>:region` are both
 * `judged: true`.
 *
 * @param {object} ctx
 * @param {string} id the verdict id
 * @param {Array<{altitudeMeters: number, label?: string, first: string, second: string}>} pairs
 * @param {{roi: object|null, regionRoi: object|null|undefined, differs: string}} options
 *   `differs` opens the reason ("the depth-test frame differs from the default frame").
 */
function judgeOnBothDomains(ctx, id, pairs, { roi, regionRoi, differs }) {
  const { notRunVerdict, provisionalOf } = ctx.helpers;
  const { maxMeanAbsDelta } = ctx.proof;
  const push = (verdict) => ctx.verdicts.push(provisionalOf(ctx, verdict));
  const whole = agreementOfPairs(ctx, pairs, { roi, maxMeanAbsDelta });
  // The round-2 region, judged beside the whole frame.
  const hasRegion = regionRoi !== undefined && regionRoi !== null;
  const region = hasRegion
    ? agreementOfPairs(ctx, pairs, { roi: regionRoi, maxMeanAbsDelta })
    : null;
  const over = (judged) =>
    judged !== null &&
    judged.reason === undefined &&
    judged.result.pass !== true;
  if (!over(whole) && !over(region)) {
    // Nothing read over its limit: a domain that could not be measured is not a pass.
    const unread =
      whole.reason ??
      (region?.reason === undefined
        ? undefined
        : `the round-2 region: ${region.reason}`);
    if (unread !== undefined) {
      push(notRunVerdict(id, unread));
      return;
    }
  }
  const failures = [];
  if (over(whole)) {
    failures.push(`over the whole frame at ${disagreeing(whole.result)}`);
  }
  if (over(region)) {
    failures.push(`in the round-2 region at ${disagreeing(region.result)}`);
  }
  const measured = [whole, region].find((judged) => judged?.result);
  push({
    id,
    pass: failures.length === 0,
    ...(failures.length === 0
      ? {}
      : {
          reason: `${differs} ${failures.join(" and ")} (limit ${maxMeanAbsDelta})`,
        }),
    ...(whole.result === undefined ? {} : { rows: whole.result.rows }),
    ...(region?.result === undefined ? {} : { regionRows: region.result.rows }),
    maxMeanAbsDelta: measured.result.maxMeanAbsDelta,
  });
  if (whole.result !== undefined) {
    ctx.readings.push({ id, judged: true, ...whole.result });
  }
  if (hasRegion) {
    ctx.readings.push({
      id: `${id}:region`,
      judged: true,
      region: regionRoi,
      ...(region.reason === undefined
        ? region.result
        : { measured: false, reason: region.reason }),
    });
  }
}

export function proveAltitudeAgreement(ctx) {
  const { groupIdOf } = ctx.helpers;
  const { proof } = ctx;
  const group = groupIdOf(ctx.cellId, ctx.renderer, ctx.run);
  for (const entry of proof.groups) {
    const pairs = entry.pairs.map((pair) => ({
      altitudeMeters: pair.altitudeMeters,
      first: pair.defaultPage,
      second: pair.depthTestPage,
    }));
    judgeOnBothDomains(ctx, `${group}:column-${entry.name}`, pairs, {
      roi: proof.roi ?? null,
      regionRoi: proof.readingRoi,
      differs: "the depth-test frame differs from the default frame",
    });
  }
  // Each page with the log depth off against its log-depth twin, on the same
  // two domains: a defect both depth-test settings share is seen here and not
  // above.
  for (const twin of proof.twins ?? []) {
    const twinPairs = twin.pairs.map((pair) => ({
      altitudeMeters: pair.altitudeMeters,
      label: pair.label,
      first: pair.logPage,
      second: pair.noLogPage,
    }));
    judgeOnBothDomains(ctx, `${group}:column-${twin.name}`, twinPairs, {
      roi: proof.roi ?? null,
      regionRoi: proof.readingRoi,
      differs:
        "the frame with the log depth off differs from its log-depth twin",
    });
  }
  if (ctx.cell.frustumSplits === true) {
    readFrustumBands(ctx);
  }
}
