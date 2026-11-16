/**
 * Two proof kinds of the water proof cells' verdicts: the FFT ocean's
 * independence from the globe drawn under it, and the submersible lamp's own
 * contribution under a pan.
 * @purpose Verdict piece for the landing probe's water proof cells (lib/landing-water-proof-verdicts.mjs calls it through its PROOF_KINDS table): `proveGlobeIndependence(ctx)` judges E-FFT-nadir-globe (the globe shown against hidden agree within a tolerance, the globe painted red does not show through the ocean, both gated by a force-red positive control that the globe is drawn at all) and `proveLampContribution(ctx)` judges E-DIVE-30 (a lamp-on page against a lamp-off page of the same walk: the lamp's contribution to the region does not follow the camera, NOT RUN where the lamp is not drawn or the floor under it moves); both push verdicts and readings onto the group's `ctx`, never throw on a page record and read every frame through the group's cache.
 * @status ACTIVE
 *
 * Signed: Parthgalen (water-kit round 3).
 *
 * THE GROUP CONTEXT. The caller (`waterProofReadings`) builds one `ctx` per
 * cell, renderer and run: `{cellId, cell, renderer, run, byPage, proof,
 * verdicts, readings, helpers}`. `ctx.helpers` carries the verdict file's own
 * page readers and id builders (`loadCapture`, `loadPage`, `loadStepFrames`, `notRunVerdict`,
 * `pageIdOf`, `groupIdOf`, `provisionalOf`, `redThresholdsOf`, `pageStoppedReason`), so this piece
 * and the verdict file cannot disagree on what a page that did not run is.
 *
 * VERDICT IDS. `globe-independence` -> `${cell}:${renderer}:run${run}:` then
 * `globe-drawn` (the positive control), `globe-independence-<pair>` (one per
 * pair of the proof) and `globe-independence-red`. `lamp-contribution` ->
 * `${cell}:${renderer}:run${run}:lamp-stable-<pair>`.
 *
 * WHAT EACH VERDICT PROVES.
 * - `globe-drawn`: the control page (the globe alone, ocean off, painted red)
 *   is red-dominant over at least `controlMinFraction` of the frame. Below
 *   that the globe is not drawn: every verdict of the cell is then NOT RUN
 *   "the globe is not drawn", because two frames that agree without a globe
 *   say nothing about the globe's influence.
 * - `globe-independence-<pair>`: the frame with the globe shown and the frame
 *   with it hidden differ on at most `maxChangedPx` pixels at `tolerance` per
 *   channel. It cannot say which of two frames that differ is right.
 * - `globe-independence-red`: with the globe painted red, no pixel of the
 *   frame is red-dominant (lib/metrics/red-fraction.mjs): the globe does not
 *   show through the ocean. The thresholds are the force-red ones; applied to
 *   the whole frame they are new, so the verdict is provisional like the rest.
 * - `lamp-stable-<pair>`: per pose, the region's mean luma on the lamp-on page
 *   minus the lamp-off page's, over the five poses, ranges at most `maxRange`
 *   (lib/metrics/water-proof-metrics.mjs `roiLumaDifferenceStability`). NOT RUN
 *   when the lamp adds less than `minContribution` to the region (not drawn)
 *   and when the lamp-off page's own region mean ranges more than
 *   `maxFloorRange` under the pan (the floor under the lamp moves, so the
 *   contribution carries the floor's albedo). Judging the lamp over a moving
 *   floor takes a floor of uniform albedo, which the kit does not build.
 *
 * READINGS (recorded, `judged: false`, no verdict): the displacement field's
 * significant wave height of every page of the globe cell and whether the
 * field is the same on every page; the frame of each reading page against the
 * hidden frame; each lamp page's own region means and range under the pan, and
 * the contributions of a pair whatever the pair's verdict.
 *
 * @module Tools/visual-regression/lib/landing-water-proof-globe-lamp
 */

import { redFraction, redFractionVerdict } from "./metrics/red-fraction.mjs";
import {
  changedPixels,
  roiLumaDifferenceStability,
} from "./metrics/water-proof-metrics.mjs";

/** The displacement field's reading of one page, from its record. */
function fieldReadingOf(record) {
  const displacement = record?.displacement;
  if (displacement === null || typeof displacement !== "object") {
    return {
      available: false,
      reason: "the page record carries no displacement readback",
    };
  }
  if (displacement.available !== true) {
    return {
      available: false,
      reason: displacement.reason ?? "the displacement readback is unavailable",
    };
  }
  const combined = displacement.hs?.combined;
  return {
    available: true,
    hsCombined: typeof combined === "number" ? combined : null,
    layerHashes: Array.isArray(displacement.layerHashes)
      ? displacement.layerHashes
      : null,
  };
}

/**
 * The displacement field's significant wave height of every page that ran, and
 * whether every available page holds the same field. Readings only.
 */
function readFieldOfPages(ctx) {
  const { pageIdOf, groupIdOf, pageStoppedReason } = ctx.helpers;
  const fields = [];
  for (const [pageName, record] of ctx.byPage) {
    if (pageStoppedReason(record) !== null) {
      continue;
    }
    const field = fieldReadingOf(record);
    ctx.readings.push({
      id: `${pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run)}:ocean-hs`,
      judged: false,
      ...field,
    });
    if (field.available === true) {
      fields.push({ page: pageName, ...field });
    }
  }
  const id = `${groupIdOf(ctx.cellId, ctx.renderer, ctx.run)}:ocean-field-identical`;
  if (fields.length < 2) {
    ctx.readings.push({
      id,
      judged: false,
      measured: false,
      reason: `${fields.length} page(s) read the displacement field (2 are needed)`,
    });
    return;
  }
  const key = (field) =>
    JSON.stringify([field.hsCombined, field.layerHashes ?? null]);
  ctx.readings.push({
    id,
    judged: false,
    measured: true,
    identical: fields.every((field) => key(field) === key(fields[0])),
    pages: fields.map((field) => field.page),
    hsCombined: fields.map((field) => field.hsCombined),
  });
}

/**
 * The globe-independence verdicts of one E-FFT-nadir-globe group.
 *
 * @param {object} ctx The group's context (see the file header).
 */
export function proveGlobeIndependence(ctx) {
  const { proof } = ctx;
  const {
    loadPage,
    notRunVerdict,
    pageIdOf,
    groupIdOf,
    provisionalOf,
    redThresholdsOf,
  } = ctx.helpers;
  const group = groupIdOf(ctx.cellId, ctx.renderer, ctx.run);
  const controlId = `${group}:globe-drawn`;
  const redId = `${group}:globe-independence-red`;
  const pairId = (pair) => `${group}:globe-independence-${pair.name}`;
  const red = redThresholdsOf(proof);

  readFieldOfPages(ctx);

  // The positive control: the globe alone, painted red, reads red.
  let refusal = null;
  const control = loadPage(
    ctx,
    ctx.byPage.get(proof.controlPage),
    `page "${proof.controlPage}"`,
  );
  if (control.reason !== undefined) {
    refusal = `the positive control cannot be read: ${control.reason}`;
  } else {
    const result = redFraction(control.image, {
      region: null,
      minRed: red.minRed,
      margin: red.margin,
    });
    ctx.readings.push({ id: controlId, judged: true, ...result });
    if (result.measured !== true) {
      refusal = `the positive control cannot be read: ${result.reason}`;
    } else if (!(result.fraction >= proof.controlMinFraction)) {
      refusal = `the globe is not drawn: the globe-alone page "${proof.controlPage}" painted red reads ${result.redPx} red-dominant pixels of ${result.totalPx} (fraction ${result.fraction}, at least ${proof.controlMinFraction} is needed), so a frame that agrees without the globe proves nothing`;
    } else {
      ctx.verdicts.push(
        provisionalOf(ctx, {
          id: controlId,
          pass: true,
          redPx: result.redPx,
          totalPx: result.totalPx,
          fraction: result.fraction,
          controlMinFraction: proof.controlMinFraction,
        }),
      );
    }
  }
  if (refusal !== null) {
    ctx.verdicts.push(
      provisionalOf(ctx, notRunVerdict(controlId, refusal)),
      ...proof.pairs.map((pair) =>
        provisionalOf(ctx, notRunVerdict(pairId(pair), refusal)),
      ),
      provisionalOf(ctx, notRunVerdict(redId, refusal)),
    );
    return;
  }

  // The shown frame against the hidden frame.
  for (const pair of proof.pairs) {
    const id = pairId(pair);
    const shown = loadPage(
      ctx,
      ctx.byPage.get(pair.shownPage),
      `page "${pair.shownPage}"`,
    );
    const hidden = loadPage(
      ctx,
      ctx.byPage.get(pair.hiddenPage),
      `page "${pair.hiddenPage}"`,
    );
    if (shown.reason !== undefined || hidden.reason !== undefined) {
      ctx.verdicts.push(
        provisionalOf(
          ctx,
          notRunVerdict(
            id,
            [shown.reason, hidden.reason]
              .filter((reason) => reason !== undefined)
              .join("; "),
          ),
        ),
      );
      continue;
    }
    const result = changedPixels(shown.image, hidden.image, {
      tolerance: proof.tolerance,
    });
    if (result.measured !== true) {
      ctx.verdicts.push(provisionalOf(ctx, notRunVerdict(id, result.reason)));
      continue;
    }
    const pass = result.changedPx <= proof.maxChangedPx;
    ctx.verdicts.push(
      provisionalOf(ctx, {
        id,
        pass,
        ...(pass
          ? {}
          : {
              reason: `the frame with the globe shown (page "${pair.shownPage}") differs from the frame with it hidden (page "${pair.hiddenPage}") on ${result.changedPx} of ${result.totalPx} pixels by more than ${proof.tolerance} per channel (largest difference ${result.maxDelta}; at most ${proof.maxChangedPx} allowed)`,
            }),
        changedPx: result.changedPx,
        totalPx: result.totalPx,
        fraction: result.fraction,
        maxDelta: result.maxDelta,
        tolerance: proof.tolerance,
        maxChangedPx: proof.maxChangedPx,
      }),
    );
    ctx.readings.push({ id, judged: true, ...result });
  }

  // The globe painted red must not show through the ocean.
  const redPage = loadPage(
    ctx,
    ctx.byPage.get(proof.redPage),
    `page "${proof.redPage}"`,
  );
  if (redPage.reason !== undefined) {
    ctx.verdicts.push(provisionalOf(ctx, notRunVerdict(redId, redPage.reason)));
  } else {
    const result = redFraction(redPage.image, {
      region: null,
      minRed: red.minRed,
      margin: red.margin,
    });
    const verdict = redFractionVerdict(redId, result, {
      maxFraction: red.maxFraction,
    });
    if (result.measured === true && verdict.pass !== true) {
      verdict.reason = `${verdict.reason}: the globe shows through the ocean`;
    }
    ctx.verdicts.push(provisionalOf(ctx, verdict));
    ctx.readings.push({ id: redId, judged: true, ...result });
  }

  // The reading pages: each against the hidden frame of the first pair.
  const hiddenName = proof.pairs[0]?.hiddenPage;
  const hiddenFrame = loadPage(
    ctx,
    ctx.byPage.get(hiddenName),
    `page "${hiddenName}"`,
  );
  for (const pageName of proof.readingPages ?? []) {
    const id = `${pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run)}:vs-hidden`;
    const page = loadPage(ctx, ctx.byPage.get(pageName), `page "${pageName}"`);
    if (page.reason !== undefined || hiddenFrame.reason !== undefined) {
      ctx.readings.push({
        id,
        judged: false,
        measured: false,
        reason: page.reason ?? hiddenFrame.reason,
      });
      continue;
    }
    ctx.readings.push({
      id,
      judged: false,
      against: hiddenName,
      ...changedPixels(page.image, hiddenFrame.image, {
        tolerance: proof.tolerance,
      }),
    });
  }
}

/**
 * The lamp-contribution verdicts of one E-DIVE-30 group, one per pair of lamp-on
 * and lamp-off pages.
 *
 * @param {object} ctx The group's context (see the file header).
 */
export function proveLampContribution(ctx) {
  const { proof } = ctx;
  const { loadStepFrames, notRunVerdict, pageIdOf, groupIdOf, provisionalOf } =
    ctx.helpers;
  for (const pair of proof.pairs) {
    const id = `${groupIdOf(ctx.cellId, ctx.renderer, ctx.run)}:lamp-stable-${pair.name}`;
    const push = (verdict) => ctx.verdicts.push(provisionalOf(ctx, verdict));
    const reasons = [];
    const loaded = [pair.onPage, pair.offPage].map((pageName) => {
      const record = ctx.byPage.get(pageName);
      if (record === undefined) {
        reasons.push(`page "${pageName}" did not run`);
        return null;
      }
      const frames = loadStepFrames(ctx, record, `page "${pageName}"`);
      if (frames.reason !== undefined) {
        reasons.push(frames.reason);
        return null;
      }
      return frames.frames.map((frame) => frame.image);
    });
    if (reasons.length > 0) {
      push(notRunVerdict(id, reasons.join("; ")));
      continue;
    }
    const result = roiLumaDifferenceStability(loaded[0], loaded[1], {
      roi: proof.roi,
      maxRange: proof.maxRange,
      minContribution: proof.minContribution,
      maxFloorRange: proof.maxFloorRange ?? null,
    });
    // The contributions and both pages' own region means and ranges are
    // readings, whether or not the pair is judged.
    ctx.readings.push({ id, judged: result.measured === true, ...result });
    if (Array.isArray(result.onMeans)) {
      for (const [pageName, means, range] of [
        [pair.onPage, result.onMeans, result.onRange],
        [pair.offPage, result.offMeans, result.offRange],
      ]) {
        ctx.readings.push({
          id: `${pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run)}:roi-under-pan`,
          judged: false,
          means,
          range,
        });
      }
    }
    if (result.measured !== true) {
      push(
        notRunVerdict(id, result.reason, {
          ...(result.gate === undefined ? {} : { gate: result.gate }),
          ...(result.contributions === undefined
            ? {}
            : { contributions: result.contributions }),
        }),
      );
      continue;
    }
    push({
      id,
      pass: result.pass === true,
      ...(result.pass === true
        ? {}
        : {
            reason: `the lamp's contribution to the ROI ranges ${result.range} over the steps (limit ${result.maxRange})`,
          }),
      range: result.range,
      maxRange: result.maxRange,
      meanContribution: result.meanContribution,
      contributions: result.contributions,
      offRange: result.offRange,
      maxFloorRange: result.maxFloorRange,
    });
  }
}
