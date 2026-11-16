/**
 * The rebase proof kind of the water proof cells' verdicts: a camera walk
 * across the ocean's rebase, read step by step.
 * @purpose Verdict piece for the landing probe's water proof cells (lib/landing-water-proof-verdicts.mjs calls it through its PROOF_KINDS table): `proveRebase(ctx)` judges each page of a rebase walk (the ocean command on every frame of the walk, every cascade's texture offset continuous across the rebase, the foam layers equal at the two labelled steps), records the per-metre luma jump across the rebase pair as a reading, and reads none of them on a walk whose ocean anchor did not move across the named pair alone; it pushes verdicts and readings onto the group's `ctx`, never throws on a page record and reads every frame through the group's cache.
 * @status ACTIVE
 *
 * THE GROUP CONTEXT. The caller (`waterProofReadings`) builds one `ctx` per
 * cell, renderer and run, as lib/landing-water-proof-globe-lamp.mjs describes;
 * `ctx.helpers` carries the verdict file's own page readers and id builders,
 * and `ctx.cascadeOffsetContinuity` the cascade metric.
 *
 * VERDICT IDS. `${cell}:${renderer}:${page}:run${run}:` then `ocean-every-frame`,
 * `rebase-cascades` and `foam-continuous` (verdicts) and `rebase-jump` (a
 * reading).
 *
 * WHAT EACH VERDICT PROVES.
 * - `rebase-jump`, `rebase-cascades`, `foam-continuous`: NOT RUN unless the steps' ocean
 *   anchor (`ocean.a0`) moved across the pair (rebaseStepIndex - 1, rebaseStepIndex) and
 *   across no other: a walk that never rebased has nothing for them to measure.
 * - `rebase-jump` is a READING, `judged: false`, with the ratio and its limit kept beside it:
 *   the per-metre luma change across the rebase pair against the median of the others
 *   (lib/metrics/water-proof-metrics.mjs `jumpRatio`) reads 1.19 on main, whose rebase jumps,
 *   and 0.667 and 0.695 on the water batch's engine with its repair unreachable and in place,
 *   against the limit of 2: on this rig it cannot tell a rebase that jumps from one that does
 *   not, so no verdict is drawn from it. A frozen frame or a walk that never rebased reads
 *   `measured: false` with the reason.
 * - `rebase-cascades`: every cascade's texture coordinate advances by dE / L_c across every
 *   step pair (lib/metrics/cascade-offset-continuity.mjs); reads the step records' `ocean`.
 * - `foam-continuous`: the foam readbacks at the two labelled steps hold the same
 *   per-layer hashes. Both readbacks must be available; an unavailable one (a tree without
 *   foam history) is NOT RUN.
 *
 * @module Tools/visual-regression/lib/landing-water-proof-rebase
 */

import { cameraStepsCensusVerdict } from "./camera-steps.mjs";
import { jumpRatio } from "./metrics/water-proof-metrics.mjs";

/** Whether two foam readbacks hold the same hash in every layer. */
function foamReadbacksEqual(a, b) {
  return (
    Array.isArray(a.layerHashes) &&
    Array.isArray(b.layerHashes) &&
    a.layerHashes.length > 0 &&
    a.layerHashes.length === b.layerHashes.length &&
    a.layerHashes.every((hash, layer) => hash === b.layerHashes[layer])
  );
}

/**
 * Why a camera-steps walk is not the rebase walk the cell names, or null when
 * it is: the ocean's fixed anchor (`ocean.a0` of each step, the primitive's
 * own `_a0`, lib/camera-steps.mjs) must move across the pair
 * (rebaseStepIndex - 1, rebaseStepIndex) and across no other.
 *
 * @param {object} record A camera-steps page record.
 * @param {number} rebaseStepIndex
 * @returns {string|null}
 */
function rebaseWitnessReason(record, rebaseStepIndex) {
  const steps = record?.cameraSteps?.steps ?? [];
  const anchors = steps.map((step) => step?.ocean?.a0);
  const isTriple = (value) =>
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((x) => typeof x === "number" && Number.isFinite(x));
  if (anchors.length < 2 || !anchors.every(isTriple)) {
    return "a step carries no ocean anchor (ocean.a0), so the rebase cannot be located";
  }
  const moved = [];
  for (let k = 1; k < anchors.length; k += 1) {
    if (anchors[k].some((x, i) => x !== anchors[k - 1][i])) {
      moved.push(k);
    }
  }
  if (moved.length !== 1 || moved[0] !== rebaseStepIndex) {
    return `the ocean anchor moved at steps [${moved.join(", ")}], not at step ${rebaseStepIndex} alone: the walk is not the rebase the cell names`;
  }
  return null;
}

export function proveRebase(ctx) {
  const {
    loadStepFrames,
    notRunVerdict,
    pageIdOf,
    pageStoppedReason,
    provisionalOf,
  } = ctx.helpers;
  const { proof } = ctx;
  for (const [pageName, record] of ctx.byPage) {
    const base = pageIdOf(ctx.cellId, ctx.renderer, pageName, ctx.run);
    const push = (verdict) => ctx.verdicts.push(provisionalOf(ctx, verdict));
    const stopped = pageStoppedReason(record);
    // The walk must move the ocean's anchor across the named pair and across
    // no other; a walk with no rebase in it gives the jump, cascade and foam
    // verdicts nothing to measure.
    const witness =
      stopped === null
        ? rebaseWitnessReason(record, proof.rebaseStepIndex)
        : null;

    // The census: the ocean command on every frame of the walk.
    ctx.verdicts.push(
      stopped !== null
        ? notRunVerdict(`${base}:ocean-every-frame`, stopped)
        : cameraStepsCensusVerdict(`${base}:ocean-every-frame`, record),
    );

    // The jump: per-metre luma change across the rebase pair. A READING, not a
    // verdict: on this rig the ratio cannot go red on either engine (1.19 on
    // main, 0.667 and 0.695 on the water batch's engine with its repair
    // unreachable and in place, against the limit of 2), so it is recorded with
    // its limit and nothing is judged from it.
    const jumpId = `${base}:rebase-jump`;
    const unmeasured = (reason) =>
      ctx.readings.push({
        id: jumpId,
        judged: false,
        measured: false,
        reason,
      });
    const loaded = loadStepFrames(ctx, record, `page "${pageName}"`);
    if (loaded.reason !== undefined) {
      unmeasured(loaded.reason);
    } else if (witness !== null) {
      unmeasured(witness);
    } else {
      const east = loaded.frames.map((frame) => frame.step?.offset?.east);
      if (!east.every((e) => typeof e === "number" && Number.isFinite(e))) {
        unmeasured("a step carries no east offset");
      } else {
        const result = jumpRatio(
          loaded.frames.map((frame, index) => ({
            offsetMeters: east[index],
            image: frame.image,
          })),
          {
            roi: proof.roi ?? null,
            rebaseStepIndex: proof.rebaseStepIndex,
            maxRatio: proof.maxRatio,
          },
        );
        if (result.measured !== true) {
          unmeasured(result.reason);
        } else {
          const kept = { ...result };
          delete kept.pass;
          ctx.readings.push({
            id: jumpId,
            judged: false,
            ...kept,
            aboveLimit: result.ratio > result.maxRatio,
          });
        }
      }
    }

    // The cascade offsets across the steps.
    const cascadeId = `${base}:rebase-cascades`;
    if (stopped !== null) {
      push(notRunVerdict(cascadeId, stopped));
    } else {
      const result = ctx.cascadeOffsetContinuity(
        record?.cameraSteps?.steps ?? [],
        {
          rebaseStepIndex: proof.rebaseStepIndex,
          maxResidual: proof.maxCascadeResidual,
        },
      );
      if (result.measured !== true) {
        push(notRunVerdict(cascadeId, result.reason));
      } else if (witness !== null) {
        push(notRunVerdict(cascadeId, witness));
      } else {
        push({
          id: cascadeId,
          pass: result.pass === true,
          ...(result.pass === true ? {} : { reason: result.reason }),
          maxRebaseResidual: result.maxRebaseResidual,
          maxOtherResidual: result.maxOtherResidual,
          maxResidual: result.maxResidual,
          cascadesChecked: result.cascadesChecked,
        });
        ctx.readings.push({
          id: cascadeId,
          judged: true,
          cascades: result.cascades,
          maxRebaseResidual: result.maxRebaseResidual,
          maxOtherResidual: result.maxOtherResidual,
        });
      }
    }

    // The foam field at the two labelled steps.
    const foamId = `${base}:foam-continuous`;
    if (stopped !== null || witness !== null) {
      push(notRunVerdict(foamId, stopped ?? witness));
      continue;
    }
    const reads = (record?.cameraSteps?.steps ?? []).filter(
      (step) => step?.readback !== undefined && step?.readback !== null,
    );
    if (reads.length < 2) {
      push(
        notRunVerdict(
          foamId,
          `${reads.length} foam readbacks were taken (2 are needed)`,
        ),
      );
      continue;
    }
    const [first, second] = reads;
    const unavailable = [first, second].filter(
      (step) => step.readback.available !== true,
    );
    if (unavailable.length > 0) {
      push(
        notRunVerdict(
          foamId,
          unavailable
            .map(
              (step) =>
                `step "${step.label}": ${step.readback.reason ?? "the foam readback is not available"}`,
            )
            .join("; "),
        ),
      );
      continue;
    }
    const equal = foamReadbacksEqual(first.readback, second.readback);
    push({
      id: foamId,
      pass: equal,
      ...(equal
        ? {}
        : {
            reason: `the foam layers at "${first.label}" and "${second.label}" differ (or carry no per-layer hashes)`,
          }),
      labels: [first.label, second.label],
      layerHashes: [first.readback.layerHashes, second.readback.layerHashes],
    });
  }
}
