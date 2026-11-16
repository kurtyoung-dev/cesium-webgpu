/**
 * The frame-sequence proof kind of the water proof cells' verdicts: every
 * frame of a sequence page classified by the seabed column (or set apart as
 * the window between a change and the water path's settle), looked at for the
 * D2 pattern and compared with the globe-hidden frame over open water, and the
 * leg's own rule about the order of kept, window and lidded frames.
 * @purpose Verdict piece for the landing probe's frame-sequence cells (lib/landing-water-sequence-cells.mjs; lib/landing-water-proof-verdicts.mjs calls it through its PROOF_KINDS table as `frame-sequence`): `proveFrameSequence(ctx)` reads each sequence page's `record.frameSequence` (lib/frame-sequence-steps.mjs) and its captured frames, and pushes per page `seq-pattern` (no frame shows the D2 pattern, window frames included), `seq-ocean` (the ocean over open water, outside the overlay's line pixels, equals the globe-hidden frame within the limit), for a wireframe overlay page `seq-ocean-line-free` (no line pixel over open water in any frame, window included, whatever the log mode: a line pixel is the globe's geometry drawn through the water), `seq-order` (the leg's rule over kept, window and lidded) and, for a debug-view page, `seq-view` (kept under the view where the land control shows the view draws; NOT RUN `debug-view-not-drawn` where it does not, the production frames then judged lidded by `seq-order`); references that fail the direct settle check read NOT RUN `reference-not-settled`; the overlay's line census, the window and the cold start's head are also readings; `classifyColumnFrame`, `orderVerdictOf`, `debugViewDrawn`, `lineMaskOf` and `meanDeltaOutside` are pure and exported for the spec.
 * @status ACTIVE
 *
 * WHAT IS REUSED, AND FROM WHERE.
 * - The column reading: E-FFT-column's metric, `altitudeAgreement`
 *   (lib/metrics/water-proof-metrics.mjs, the mean over a region of the
 *   per-pixel maximum channel difference of two frames), over E-FFT-column's
 *   round-2 region (`readingRoi`, lib/landing-water-proof-cells.mjs). A settled
 *   frame is KEPT (the column shows the open-water body) when it agrees with
 *   the cell's kept reference page within the limit and not with its lidded
 *   reference page; LIDDED (the column shows the seabed) the other way round;
 *   otherwise NOT CLASSIFIED and not counted.
 * - The line census: `lineCensus` at E-FFT-lid's settings (radius 2,
 *   threshold 6), against a reference frame of the same pose, frozen clock and
 *   pinned wave epoch; a frame shows the D2 pattern when its census counts more
 *   than `maxExtraLinePx` line pixels over its reference's (the globe-hidden
 *   frame over open water; the class's reference on the column; the busier of
 *   the page's references for a window frame, which lies between two looks;
 *   the cell's lines reference for a frame carrying the overlay's lines).
 * - The changed-pixel count: `changedPixels` (E-FFT-nadir-globe's count): the
 *   land control (a debug view draws when its land frame changes on at least
 *   `LAND_CONTROL_BAND.minFraction` of the pixels by more than its tolerance)
 *   and, as a mask, the overlay's line pixels (`lineMaskOf`).
 * - The mean-difference limit: E-FFT-column's `maxMeanAbsDelta` (2), for the
 *   column classes and the ocean against the globe-hidden frame.
 * - The settle rule and the direct check: lib/water-settle.mjs (a frame is in
 *   the window until the pipelines have read 0 pending for its milliseconds of
 *   page time since the latest change; a reference with a second capture must
 *   repeat within the measured band, taken at least the band's gap later). A
 *   sequence page, reference, land control or overlay control whose sequence
 *   stopped without settling, whose last frame is in the window or whose frame
 *   threw while rendering is never judged (`sequenceUnsettled`).
 *
 * THE WINDOW ON A COLUMN PAGE. A window frame is checked for the D2 pattern
 * against the blend of the kept and lidded references nearest to it (one
 * weight for the whole frame, least squares): a cross-fade between the two
 * looks reads as itself, so the check sees thin-line structure no single blend
 * explains (the D2 pattern's patch edges, a fallback's lines). It cannot see a
 * pattern whose lines are the lidded reference's own (the caustic web), nor a
 * change that a blend reproduces (a uniform shift between the two looks).
 *
 * THE OVERLAY. Its line pixels are the thin differences from the globe-hidden
 * frame: a pixel beyond the tolerance that no 5 x 5 square of such pixels
 * covers (a line up to 4 px wide). A wider difference is not a line pixel; on
 * an overlay page it fails `seq-ocean` itself. A land control per overlay and
 * log mode (`overlayControl`: no water, the overlay switched on) must show the
 * overlay drawing, or every verdict of the page is NOT RUN
 * `overlay-not-drawn`.
 *
 * THE DEBUG VIEWS. Which path a page is on is decided by what it draws: the
 * cell's land control (no water) with the view off and on. A view that draws
 * gives the leg as written; a view that does not leaves production frames,
 * which must be lidded and pattern-free, and the "kept under the view" verdict
 * reads NOT RUN `debug-view-not-drawn`, the console line (`DEBUG_REFUSAL_LINE`,
 * counted by the probe's named console lines) given as the reason, never as
 * the decision.
 *
 * WHAT IT CANNOT TELL. The column's class is the frame's verdict, not whether
 * the verdict was right: hence the pattern check on every frame. A pair of
 * references that do not separate makes every class NOT RUN. Which of a
 * translucent globe's two passes had resolved at a frame is not read (no
 * engine readout, S-1113-50 item 6); the record carries the pending counts.
 * The overlay's line census is recorded per frame as data; whether any line
 * pixel lies over open water is the `seq-ocean-line-free` verdict.
 *
 * NOT RUN, NEVER A PASS: a page or reference that is missing, did not run,
 * did not settle, or whose stage dial did not apply (the verdict file's
 * `pageStoppedReason`); a change that did not apply or never came; a capture
 * that cannot be read, for a verdict no other frame fails; references that do
 * not separate or are not settled; a phase with no settled classified frame,
 * unless another phase fails; the land control unreadable.
 *
 * VERDICT IDS. `${cell}:${renderer}:${page}:run${run}:seq-<check>`; readings
 * `<id>:frames` (one row per frame), `<id>:window` (the frames and
 * milliseconds from the change to the first settled and the first lidded
 * frame), `<id>:lines` (the overlay's line pixels per frame) and `<id>:head`
 * (the frames and milliseconds before a cold page's first captured frame).
 *
 * @module Tools/visual-regression/lib/landing-water-proof-sequence
 */

import { changedPixels, lineCensus } from "./metrics/water-proof-metrics.mjs";
import {
  blendOf,
  lineMaskOf,
  meanDeltaOutside,
  withMaskFrom,
} from "./water-frame-masks.mjs";
import { WATER_STABILITY, stabilityOf } from "./water-settle.mjs";
import {
  LIDDED,
  UNCLASSIFIED,
  WINDOW,
  classifyColumnFrame,
  meanDelta,
  orderVerdictOf,
} from "./water-sequence-order.mjs";

export {
  KEPT,
  LIDDED,
  PHASE_EXPECTS,
  UNCLASSIFIED,
  WINDOW,
  classifyColumnFrame,
  orderVerdictOf,
} from "./water-sequence-order.mjs";

/** The land control's band: a debug view draws when it changes this share of a land frame. */
export const LAND_CONTROL_BAND = Object.freeze({
  tolerance: 8,
  minFraction: 0.01,
});

/** The overlay's drawn control: the overlay draws when its land frame changes this share of the pixels. */
export const OVERLAY_CONTROL_BAND = Object.freeze({
  tolerance: 8,
  minFraction: 0.002,
});

/** The console line that names a device's refusal of the globe's debug module (the reason, never the decision). */
export const DEBUG_REFUSAL_LINE = Object.freeze({
  name: "debug-module-refused",
  text: "(debug variants",
});

/**
 * PURE. Whether a debug view draws, from the land control's two settled
 * frames (no water: the globe's own fragment fills the frame): the view-on
 * frame differs from the view-off frame on at least `minFraction` of its
 * pixels by more than `tolerance` in a channel.
 *
 * @param {object} off The settled frame with the view off.
 * @param {object} on The settled frame with the view on.
 * @param {{tolerance: number, minFraction: number}} [band]
 * @returns {{drawn: boolean|null, fraction: number|null, reason?: string}}
 */
export function debugViewDrawn(off, on, band = LAND_CONTROL_BAND) {
  const changed = changedPixels(off, on, { tolerance: band.tolerance });
  if (changed.measured !== true) {
    return { drawn: null, fraction: null, reason: changed.reason };
  }
  return {
    drawn: changed.fraction >= band.minFraction,
    fraction: changed.fraction,
  };
}

export {
  LINE_PATCH_RADIUS,
  lineMaskOf,
  meanDeltaOutside,
  withMaskFrom,
} from "./water-frame-masks.mjs";

/**
 * PURE. Why a recorded frame sequence did not settle, or null: it stopped on
 * anything but "resolved" (max-frames: its pipelines never read 0 pending for
 * the settle's milliseconds), its last frame is in the window, or a frame threw
 * while rendering. A sequence page, a reference, a land control and an overlay
 * control read through it, and such a sequence is never judged.
 *
 * @param {object} seq A record's `frameSequence`.
 * @returns {string|null}
 */
export function sequenceUnsettled(seq) {
  const reason = seq?.stop?.reason;
  if (reason !== "resolved") {
    return `water-not-settled: the sequence stopped on ${reason ?? "nothing recorded"} after ${seq?.stop?.frames ?? seq?.frames?.length ?? 0} frames without settling`;
  }
  const last = Array.isArray(seq.frames) ? seq.frames.at(-1) : undefined;
  if (last?.settled === false) {
    return `water-not-settled: the sequence's last frame (${last.index}) is in the window`;
  }
  const thrown = (seq.frames ?? []).find(
    (frame) => typeof frame?.renderError === "string",
  );
  if (thrown !== undefined) {
    return `render-error: frame ${thrown.index} threw while rendering (${thrown.renderError.slice(0, 160)})`;
  }
  return null;
}

/** Why a sequence page cannot be read, or null. */
function sequenceStopped(ctx, record, what) {
  if (!record) {
    return `${what} is missing from the run`;
  }
  const stopped = ctx.helpers.pageStoppedReason(record);
  if (stopped !== null) {
    return `${what}: ${stopped}`;
  }
  const seq = record.frameSequence;
  if (seq === null || typeof seq !== "object" || !Array.isArray(seq.frames)) {
    return `${what} recorded no frame sequence`;
  }
  if (Array.isArray(seq.notApplied) && seq.notApplied.length > 0) {
    return `${what}: a change of the sequence did not apply (${seq.notApplied.join(", ")})`;
  }
  const unsettled = sequenceUnsettled(seq);
  if (unsettled !== null) {
    return `${what}: ${unsettled}`;
  }
  return null;
}

/** A reference page's image, or why not. */
function referenceImage(ctx, pageName, role) {
  if (typeof pageName !== "string") {
    return { reason: `the proof names no ${role} reference page` };
  }
  return ctx.helpers.loadPage(
    ctx,
    ctx.byPage.get(pageName),
    `the ${role} reference page "${pageName}"`,
  );
}

/**
 * A sequence frame's image, decoded without the run's cache (a sequence holds
 * many frames, each read once), or why it cannot be read.
 */
function readFrame(ctx, capture, what) {
  const file = capture?.path;
  if (typeof file !== "string" || file === "") {
    return { reason: `${what} has no capture` };
  }
  try {
    const image = ctx.readImage(file);
    const ok =
      image !== null &&
      typeof image === "object" &&
      Number.isInteger(image.width) &&
      Number.isInteger(image.height) &&
      image.width > 0 &&
      image.height > 0 &&
      image.data &&
      typeof image.data.length === "number" &&
      image.data.length >= image.width * image.height * 4;
    return ok
      ? { image }
      : {
          reason: `${what}: the capture could not be read (the decoded image is not {width, height, RGBA data})`,
        };
  } catch (error) {
    return {
      reason: `${what}: the capture could not be read (${String(error && error.message ? error.message : error)})`,
    };
  }
}

/** The census settings of the proof's pattern block. */
const censusOptions = (pattern) => ({
  region: pattern.roi ?? null,
  radius: pattern.radius ?? 2,
  threshold: pattern.threshold ?? 6,
  minComponentPx: pattern.minComponentPx ?? 1,
});

/**
 * Push one verdict, provisional when the proof says so.
 */
function push(ctx, verdict) {
  ctx.verdicts.push(ctx.helpers.provisionalOf(ctx, verdict));
}

/**
 * Why a reference page is not settled by the direct check, or null: a page
 * that carries the second capture (`frameSequence.stability`, a pinned-epoch
 * reference) whose two captures differ beyond the repeat band
 * (lib/water-settle.mjs `stabilityOf`).
 */
function referenceUnsettled(ctx, pageName) {
  const record = ctx.byPage.get(pageName);
  if (record?.frameSequence) {
    const unsettled = sequenceUnsettled(record.frameSequence);
    if (unsettled !== null) {
      return `reference-not-settled: the reference page "${pageName}": ${unsettled}`;
    }
  }
  const second = record?.frameSequence?.stability?.capture;
  if (second === undefined || second === null) {
    return null;
  }
  const first = ctx.helpers.loadCapture(
    ctx,
    record.capture,
    `the reference page "${pageName}"`,
  );
  const again = readFrame(
    ctx,
    second,
    `the reference page "${pageName}" again`,
  );
  if (first.reason !== undefined || again.reason !== undefined) {
    return `reference-not-settled: ${first.reason ?? again.reason}`;
  }
  const gapMs = record.frameSequence.stability.gapMs;
  if (!(gapMs >= WATER_STABILITY.gapMs)) {
    return `reference-not-settled: the second capture of "${pageName}" came ${gapMs} ms after the first, under ${WATER_STABILITY.gapMs} ms`;
  }
  const stable = stabilityOf(first.image, again.image);
  return stable.stable
    ? null
    : `reference-not-settled: the reference page "${pageName}" changed between two captures ${record.frameSequence.stability.gapMs} ms apart (${stable.changedPx ?? "?"} px beyond ${WATER_STABILITY.tolerance}, max delta ${stable.maxDelta ?? "?"})`;
}

/**
 * The decision of a land control (a page with no water): the last settled
 * frame before its change against the last settled frame after it.
 * `{drawn, fraction, frames, consoleLine}` or `{reason}`; a control that did
 * not settle is unread.
 */
function landControlPath(ctx, landPage, label, band) {
  const record = ctx.byPage.get(landPage);
  const what = `the land control "${landPage}"`;
  const stopped = sequenceStopped(ctx, record, what);
  if (stopped !== null) {
    return { reason: stopped };
  }
  const frames = record.frameSequence.frames.filter(
    (frame) => frame?.capture && frame.settled !== false,
  );
  const before = frames
    .filter((frame) => !frame.changes?.includes(label))
    .at(-1);
  const after = frames.filter((frame) => frame.changes?.includes(label)).at(-1);
  if (before === undefined || after === undefined) {
    return {
      reason: `${what} has no settled frame on both sides of "${label}"`,
    };
  }
  const off = readFrame(ctx, before.capture, `${what} frame ${before.index}`);
  const on = readFrame(ctx, after.capture, `${what} frame ${after.index}`);
  if (off.reason !== undefined || on.reason !== undefined) {
    return { reason: off.reason ?? on.reason };
  }
  const decision = debugViewDrawn(off.image, on.image, band);
  if (decision.drawn === null) {
    return { reason: `${what}: ${decision.reason}` };
  }
  const refusal = (record.consoleLines?.patterns ?? []).find(
    (pattern) =>
      pattern.name === DEBUG_REFUSAL_LINE.name && (pattern.count ?? 0) > 0,
  );
  return {
    drawn: decision.drawn,
    fraction: decision.fraction,
    frames: [before.index, after.index],
    consoleLine: refusal?.first ?? null,
  };
}

/** The land control of a debug view (`sequence.debugView`): the view switched on. */
function debugViewPath(ctx, debugView) {
  return landControlPath(
    ctx,
    debugView.landPage,
    debugView.change ?? "view-on",
    LAND_CONTROL_BAND,
  );
}

/**
 * Judge one sequence page. Never throws on a record.
 */
function proveOneSequence(ctx, sequence) {
  const { helpers, proof } = ctx;
  const base = helpers.pageIdOf(
    ctx.cellId,
    ctx.renderer,
    sequence.page,
    ctx.run,
  );
  const record = ctx.byPage.get(sequence.page);
  const classify = sequence.pose === "column" && Array.isArray(sequence.phases);
  const checks = ["seq-pattern"];
  if (sequence.pose === "open-water") {
    checks.push("seq-ocean");
  }
  if (sequence.lines !== undefined) {
    checks.push("seq-ocean-line-free");
  }
  if (classify) {
    checks.push("seq-order");
  }
  if (sequence.debugView !== undefined) {
    checks.push("seq-view");
  }
  const stopAll = (reason) => {
    for (const check of checks) {
      push(ctx, helpers.notRunVerdict(`${base}:${check}`, reason));
    }
  };
  const stopped = sequenceStopped(ctx, record, `page "${sequence.page}"`);
  if (stopped !== null) {
    stopAll(stopped);
    return;
  }
  // An overlay page speaks for the overlay only where its land control shows
  // that the overlay draws.
  let overlayControl = null;
  if (sequence.overlayControl !== undefined) {
    const control = sequence.overlayControl;
    overlayControl = landControlPath(
      ctx,
      control.landPage,
      control.change ?? "overlay-on",
      OVERLAY_CONTROL_BAND,
    );
    if (overlayControl.reason !== undefined) {
      stopAll(overlayControl.reason);
      return;
    }
    if (overlayControl.drawn !== true) {
      stopAll(
        `overlay-not-drawn: the land control "${control.landPage}" frames ${overlayControl.frames.join(" and ")} differ on ${overlayControl.fraction} of the pixels (at least ${OVERLAY_CONTROL_BAND.minFraction} beyond ${OVERLAY_CONTROL_BAND.tolerance} shows the overlay)`,
      );
      return;
    }
  }
  const seq = record.frameSequence;
  const census = censusOptions(proof.pattern ?? {});

  // The references, each settled by the direct check where it carries one.
  const refs = {};
  const refNames = {
    iso: sequence.isoPage,
    kept: sequence.keptPage,
    lidded: sequence.liddedPage,
  };
  for (const [role, pageName] of Object.entries(refNames)) {
    if (pageName === undefined) {
      continue;
    }
    refs[role] = referenceImage(ctx, pageName, role);
    if (refs[role].reason === undefined) {
      const unsettled = referenceUnsettled(ctx, pageName);
      if (unsettled !== null) {
        refs[role] = { reason: unsettled };
      }
    }
  }
  const refReason = Object.values(refs).find(
    (ref) => ref.reason !== undefined,
  )?.reason;
  if (refReason !== undefined) {
    stopAll(refReason);
    return;
  }
  const refLinePx = {};
  for (const [role, ref] of Object.entries(refs)) {
    const result = lineCensus(ref.image, census);
    refLinePx[role] = result.measured === true ? result.linePx : null;
  }
  // A window frame lies between two looks. On a column page with both
  // references its census is compared with the blend of the kept and lidded
  // references nearest to it (one weight for the whole frame); elsewhere with
  // the busier of the page's references.
  const blendRefs = refs.kept !== undefined && refs.lidded !== undefined;
  const busiest = Object.entries(refLinePx)
    .filter(([, px]) => px !== null)
    .sort((a, b) => b[1] - a[1])[0]?.[0];
  const captured = seq.frames.filter(
    (frame) => frame?.capture !== null && frame?.capture !== undefined,
  );
  if (captured.length === 0) {
    stopAll(`page "${sequence.page}" captured no frame`);
    return;
  }
  const column = proof.column ?? {};
  const limit = column.maxMeanAbsDelta;
  let separation = null;
  let separated = false;
  if (classify) {
    separation = meanDelta(refs.kept.image, refs.lidded.image, column.roi);
    separated = separation.value !== undefined && separation.value > limit;
  }
  const patternLimit = proof.pattern?.maxExtraLinePx;
  const oceanOn = checks.includes("seq-ocean");
  const oceanLimit = proof.openWater?.maxMeanAbsDelta ?? limit;
  const scope = sequence.oceanScope ?? "settled";

  // One pass over the captured frames: each is decoded, measured and let go.
  const rows = [];
  let unreadable = null;
  for (const frame of captured) {
    const row = {
      index: frame.index,
      pageTimeMs: frame.pageTimeMs ?? null,
      pendingBefore: frame.pendingBefore ?? null,
      pendingAfter: frame.pendingAfter ?? null,
      changes: frame.changes ?? [],
      settled: frame.settled !== false,
      cls: frame.settled === false ? WINDOW : UNCLASSIFIED,
    };
    rows.push(row);
    const loaded = readFrame(
      ctx,
      frame.capture,
      `page "${sequence.page}" frame ${frame.index}`,
    );
    if (loaded.reason !== undefined) {
      unreadable ??= loaded.reason;
      row.unreadable = loaded.reason;
      continue;
    }
    const { image } = loaded;
    if (classify && separated && row.settled) {
      const result = classifyColumnFrame(
        image,
        { kept: refs.kept.image, lidded: refs.lidded.image },
        { roi: column.roi, maxMeanAbsDelta: limit },
      );
      row.cls = result.cls;
      row.toKept = result.toKept;
      row.toLidded = result.toLidded;
    }
    // The overlay's line pixels: a reading, never a verdict, and left out of
    // the pattern's census and the ocean's comparison.
    let lineMask = null;
    let censusImage = image;
    if (sequence.lines !== undefined) {
      const lines = lineMaskOf(image, refs.iso.image, sequence.lines.tolerance);
      if (lines === null) {
        unreadable ??= "the frame and the globe-hidden frame differ in size";
        row.unreadable = unreadable;
        continue;
      }
      lineMask = lines.mask;
      row.linePx = lines.count;
      row.lineFraction = lines.fraction;
      row.lineBox = lines.bbox;
      row.patchPx = lines.patchPx;
      censusImage = withMaskFrom(image, refs.iso.image, lineMask);
    }
    // The D2 pattern, against the frame's reference.
    let refRole = refs.iso !== undefined ? "iso" : "kept";
    let refPx;
    const blend =
      row.cls === WINDOW && blendRefs
        ? blendOf(censusImage, refs.kept.image, refs.lidded.image)
        : null;
    if (blend !== null) {
      const blendCensus = lineCensus(blend.image, census);
      refRole = "blend";
      refPx = blendCensus.measured === true ? blendCensus.linePx : null;
      row.blendAlpha = Number(blend.alpha.toFixed(4));
    } else if (row.cls === WINDOW && busiest !== undefined) {
      refRole = busiest;
    } else if (classify) {
      refRole = row.cls === LIDDED ? "lidded" : "kept";
    }
    refPx ??= refLinePx[refRole];
    const frameCensus = lineCensus(censusImage, census);
    row.censusPx = frameCensus.measured === true ? frameCensus.linePx : null;
    row.extraLinePx =
      row.censusPx === null || refPx === null || refPx === undefined
        ? null
        : row.censusPx - refPx;
    row.patternRef = refRole;
    // The ocean over open water outside the line pixels, against the
    // globe-hidden frame.
    if (oceanOn && (scope !== "settled" || row.settled)) {
      row.inOceanScope = true;
      row.toIso = meanDeltaOutside(image, refs.iso.image, lineMask);
    }
  }

  // The land control decides the debug view's path.
  if (sequence.debugView !== undefined) {
    const path = debugViewPath(ctx, sequence.debugView);
    const keptPhases = (sequence.phases ?? []).filter(
      (phase) => phase.expect === "kept",
    );
    const otherPhases = (sequence.phases ?? []).filter(
      (phase) => phase.expect !== "kept",
    );
    if (!separated) {
      const reason = `the kept and lidded reference pages differ by ${separation?.value} over the column, not more than the limit ${limit}: the classes cannot be told apart`;
      push(ctx, helpers.notRunVerdict(`${base}:seq-view`, reason));
      push(ctx, helpers.notRunVerdict(`${base}:seq-order`, reason));
    } else if (path.reason !== undefined) {
      // Unread: only "kept under the view" waits on the control; the other
      // phases (the view off) are judged as on any path.
      push(ctx, helpers.notRunVerdict(`${base}:seq-view`, path.reason));
      if (otherPhases.length > 0) {
        pushOrder(ctx, `${base}:seq-order`, rows, otherPhases, {
          separation,
        });
      } else {
        push(ctx, helpers.notRunVerdict(`${base}:seq-order`, path.reason));
      }
    } else if (path.drawn) {
      pushOrder(ctx, `${base}:seq-view`, rows, keptPhases, {
        land: path,
        separation,
      });
      if (otherPhases.length > 0) {
        pushOrder(ctx, `${base}:seq-order`, rows, otherPhases, {
          land: path,
          separation,
        });
      } else {
        push(ctx, {
          id: `${base}:seq-order`,
          pass: true,
          note: "the view draws: the leg's rule is the view's verdict",
          land: path,
        });
      }
    } else {
      const reason = `debug-view-not-drawn: the land control's frames ${path.frames.join(" and ")} differ on ${path.fraction} of the pixels; ${path.consoleLine ?? "no console line names a refusal"}`;
      push(
        ctx,
        helpers.notRunVerdict(`${base}:seq-view`, reason, { land: path }),
      );
      if (sequence.productionClassified === false) {
        push(
          ctx,
          helpers.notRunVerdict(
            `${base}:seq-order`,
            "the production frames of a translucent back face cannot be classified by the column (E-SEQ-F2-back)",
            { land: path },
          ),
        );
      } else {
        pushOrder(
          ctx,
          `${base}:seq-order`,
          rows,
          [{ after: null, until: null, expect: "lidded", strict: true }],
          { land: path, separation, path: "production" },
        );
      }
    }
  } else if (classify) {
    if (!separated) {
      push(
        ctx,
        helpers.notRunVerdict(
          `${base}:seq-order`,
          separation.reason ??
            `the kept and lidded reference pages differ by ${separation.value} over the column, not more than the limit ${limit}: the classes cannot be told apart`,
        ),
      );
    } else {
      pushOrder(ctx, `${base}:seq-order`, rows, sequence.phases, {
        separation,
      });
    }
  }

  const shown = rows.filter(
    (row) =>
      row.extraLinePx !== undefined &&
      row.extraLinePx !== null &&
      row.extraLinePx > patternLimit,
  );
  if (shown.length > 0) {
    push(ctx, {
      id: `${base}:seq-pattern`,
      pass: false,
      reason: `the D2 pattern shows in ${shown.length} frame(s): ${shown
        .slice(0, 8)
        .map((row) => `${row.index} (+${row.extraLinePx} line px)`)
        .join(", ")} (limit ${patternLimit})`,
      frames: shown.map((row) => row.index),
      maxExtraLinePx: patternLimit,
    });
  } else if (unreadable !== null) {
    push(ctx, helpers.notRunVerdict(`${base}:seq-pattern`, unreadable));
  } else {
    push(ctx, {
      id: `${base}:seq-pattern`,
      pass: true,
      maxExtraLinePx: patternLimit,
    });
  }

  if (oceanOn) {
    const inScope = rows.filter((row) => row.inOceanScope === true);
    const over = inScope.filter(
      (row) => row.toIso !== null && row.toIso > oceanLimit,
    );
    // On an overlay page a difference a 5 x 5 box covers is not a line: it is
    // the water itself differing from the globe-hidden frame.
    const maxPatchPx = sequence.lines?.maxPatchPx ?? 0;
    const wide =
      sequence.lines === undefined
        ? []
        : inScope.filter((row) => (row.patchPx ?? 0) > maxPatchPx);
    if (wide.length > 0) {
      push(ctx, {
        id: `${base}:seq-ocean`,
        pass: false,
        reason: `a wide difference from the globe-hidden frame over open water in ${wide.length} frame(s): ${wide
          .slice(0, 8)
          .map((row) => `${row.index} (${row.patchPx} px)`)
          .join(", ")} (limit ${maxPatchPx} px)`,
        frames: wide.map((row) => row.index),
        maxPatchPx,
      });
    } else if (over.length > 0) {
      push(ctx, {
        id: `${base}:seq-ocean`,
        pass: false,
        reason: `the ocean over open water${sequence.lines !== undefined ? " outside the line pixels" : ""} differs from the globe-hidden frame in ${over.length} frame(s): ${over
          .slice(0, 8)
          .map((row) => `${row.index} (mean |delta| ${row.toIso})`)
          .join(", ")} (limit ${oceanLimit})`,
        frames: over.map((row) => row.index),
        maxMeanAbsDelta: oceanLimit,
      });
    } else if (inScope.length === 0) {
      push(
        ctx,
        helpers.notRunVerdict(
          `${base}:seq-ocean`,
          `no frame in scope (${scope}) could be read`,
        ),
      );
    } else if (unreadable !== null && scope === "every-frame") {
      push(ctx, helpers.notRunVerdict(`${base}:seq-ocean`, unreadable));
    } else {
      push(ctx, {
        id: `${base}:seq-ocean`,
        pass: true,
        frames: inScope.length,
        maxMeanAbsDelta: oceanLimit,
      });
    }
  }

  // Under a wireframe overlay the ocean over open water carries no line
  // pixel: every read frame, the window's included, in either log mode.
  if (sequence.lines !== undefined) {
    const maxLinePx = sequence.lines.maxLinePx ?? 0;
    const read = rows.filter((row) => Number.isFinite(row.linePx));
    const lined = read.filter((row) => row.linePx > maxLinePx);
    if (lined.length > 0) {
      push(ctx, {
        id: `${base}:seq-ocean-line-free`,
        pass: false,
        reason: `line pixels over open water in ${lined.length} of ${read.length} frame(s): ${lined
          .slice(0, 8)
          .map((row) => `${row.index} (${row.linePx} px)`)
          .join(
            ", ",
          )} (limit ${maxLinePx} px; log depth ${sequence.logDepth ?? "?"})`,
        frames: lined.map((row) => row.index),
        maxLinePx,
      });
    } else if (read.length === 0) {
      push(
        ctx,
        helpers.notRunVerdict(
          `${base}:seq-ocean-line-free`,
          unreadable ?? "no frame's line pixels could be read",
        ),
      );
    } else if (unreadable !== null) {
      push(
        ctx,
        helpers.notRunVerdict(`${base}:seq-ocean-line-free`, unreadable),
      );
    } else {
      push(ctx, {
        id: `${base}:seq-ocean-line-free`,
        pass: true,
        frames: read.length,
        maxLinePx,
      });
    }
  }

  // Readings: one row per frame, the overlay's lines, the window, the head.
  ctx.readings.push({
    id: `${base}:frames`,
    judged: false,
    settleMs: seq.settleMs ?? null,
    stop: seq.stop ?? null,
    resolvedAtFrame: seq.resolvedAtFrame ?? null,
    changes: (seq.changes ?? []).map((change) => ({
      label: change.label,
      appliedBeforeFrame: change.appliedBeforeFrame,
      pageTimeMs: change.pageTimeMs ?? null,
    })),
    ...(separation === null ? {} : { separation: separation.value ?? null }),
    rows,
  });
  if (sequence.lines !== undefined) {
    ctx.readings.push({
      id: `${base}:lines`,
      judged: false,
      logDepth: sequence.logDepth ?? null,
      overlay: sequence.overlay ?? null,
      control:
        overlayControl === null
          ? null
          : {
              fraction: overlayControl.fraction,
              frames: overlayControl.frames,
            },
      tolerance: sequence.lines.tolerance,
      rows: rows.map((row) => ({
        index: row.index,
        settled: row.settled,
        linePx: row.linePx ?? null,
        fraction: row.lineFraction ?? null,
        bbox: row.lineBox ?? null,
        patchPx: row.patchPx ?? null,
      })),
    });
  }
  if (classify) {
    const opening = (seq.changes ?? []).at(-1) ?? null;
    const start = opening?.appliedBeforeFrame ?? 0;
    const firstSettled = rows.find((row) => row.index >= start && row.settled);
    const firstLidded = rows.find(
      (row) => row.index >= start && row.cls === LIDDED,
    );
    const startRow = rows.find((row) => row.index >= start);
    const msTo = (row) =>
      row === undefined || startRow === undefined || row.pageTimeMs === null
        ? null
        : row.pageTimeMs - startRow.pageTimeMs;
    ctx.readings.push({
      id: `${base}:window`,
      judged: false,
      from: opening?.label ?? "start",
      firstSettledFrame: firstSettled?.index ?? null,
      firstLiddedFrame: firstLidded?.index ?? null,
      frames: firstLidded === undefined ? null : firstLidded.index - start,
      milliseconds: msTo(firstLidded),
      settledMilliseconds: msTo(firstSettled),
      resolvedAtFrame: seq.resolvedAtFrame ?? null,
    });
  }
  if (sequence.head === true) {
    const first = rows[0];
    const startup = record.startup ?? null;
    const startupFrames = Number.isFinite(startup?.frames)
      ? startup.frames
      : null;
    ctx.readings.push({
      id: `${base}:head`,
      judged: false,
      startupFrames,
      settleFrames: sequence.headSettleFrames ?? null,
      framesBefore:
        startupFrames === null
          ? null
          : startupFrames + (sequence.headSettleFrames ?? 0) + first.index,
      msBefore:
        Number.isFinite(startup?.firstFrameAtMs) && first.pageTimeMs !== null
          ? first.pageTimeMs - startup.firstFrameAtMs
          : null,
      firstCapturedFrame: first.index,
    });
  }
}

/** Push an order verdict over `phases`. */
function pushOrder(ctx, id, rows, phases, extra) {
  const order = orderVerdictOf(rows, phases);
  push(ctx, {
    id,
    pass: order.pass,
    ...(order.notRun ? { notRun: true } : {}),
    ...(order.reason === undefined ? {} : { reason: order.reason }),
    phases: order.phases,
    ...(extra.separation ? { separation: extra.separation.value } : {}),
    ...(extra.land ? { land: extra.land } : {}),
    ...(extra.path ? { path: extra.path } : {}),
  });
}

/**
 * The `frame-sequence` proof kind: each sequence the proof lists, judged.
 *
 * @param {object} ctx The group context (lib/landing-water-proof-verdicts.mjs).
 */
export function proveFrameSequence(ctx) {
  for (const sequence of ctx.proof.sequences ?? []) {
    proveOneSequence(ctx, sequence);
  }
}
