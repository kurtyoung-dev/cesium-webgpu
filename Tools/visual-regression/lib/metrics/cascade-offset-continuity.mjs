/**
 * @purpose Checks that the ocean's per-cascade texture coordinate advances by exactly dE / L_c for every camera step, so a rebase of the anchor that moves a cascade by a fraction of a tile reads as a residual.
 * @status ACTIVE
 * @module Tools/visual-regression/lib/metrics/cascade-offset-continuity
 *
 * What the metric tells: for camera-steps records `{label, offset, ocean}` (`lib/camera-steps.mjs`), the subpoint's
 * east-north displacement over a pair of steps (k-1, k) is `(anchor_k - anchor_{k-1}) . (a0East_{k-1}, a0North_{k-1})`,
 * and the cascade-c texture coordinate at the subpoint S_c,k must advance by dE / L_c between the two steps. The
 * residual of a pair is `wrap(dS - dE / L_c)` per axis, wrapped into [-0.5, 0.5) of a tile; every pair of every
 * cascade is reported, so a sign or unit convention that differs from the formula shows on the pairs that carry no
 * rebase as well.
 *
 * WHICH EAST. The east of this metric is the PATCH frame: the ocean primitive's own `_a0East` / `_a0North` recorded at
 * the pair's first step, not the true east of any geographic point. The engine measures its offsets along that frame
 * (Scene/OceanSurfacePrimitive.js:586-589, 623-625), and across a rebase it folds the OUTGOING anchor's offset, taken
 * in the outgoing frame, into the carried phase (:595-604), so the pair's first-step frame is exactly the one the
 * offset advance is defined in. The frame is the true east-north-up of the anchor at the first frame and after an
 * uncarried jump (:605-612); at a carried rebase it is the outgoing east projected into the new tangent plane
 * (`transportAnchorEast`, :520-535), so it turns away from true east by the meridian convergence, dLon * sin(lat) per
 * rebase. No verdict of this metric reads that turn: it is the frame the offsets themselves follow. Projecting every
 * pair on STEP 0's frame instead is equal to the patch frame only to second order in the distance from step 0 (a
 * relative error of (d / R)^2 / 2, 3e-5 at 50 km): the residual then grows with the walk and reaches 0.035 of the 7 m
 * cascade after four rebases, so the frame of the pair is read from the record instead.
 *
 * The cascade-c sample coordinate S_c,k:
 *   - c = 0: `ocean.uvOffset`.
 *   - c >= 1 with `ocean.cascadeUvOffsets` present: its entries `2(c-1)` and `2(c-1)+1`, each wrapped to [0, 1) by the
 *     engine every frame (:484-496); the wrap leaves the residual unchanged because the residual is wrapped too, so a
 *     pair that crosses 0 or 1 reads the same as any other. Cascade c is sampled at
 *     `(uv - uvOffset) * patchL / L_c + cascadeUvOffsets` (Shaders/WebGPU/Ocean/OceanSurface.wgsl:143-148), so the
 *     subpoint's own coordinate is the offset and the advance is `+dE / L_c`.
 *   - c >= 1 without it: `uvOffset * L_0 / L_c` (cascade c sampled at `uv * (L0 / Lc)`, the shape of a tree without
 *     the per-cascade phase; the engine of this tree always carries the field, so this branch reads only a record
 *     from an older tree).
 *
 * The cascade lengths follow the renderer's rule (Renderer/WebGPU/WebGPUOceanRenderer.ts:604-621 with
 * DEFAULT_CASCADE_LENGTHS [250, 42, 7], WebGPUOceanComputeChain.ts:45-47), copied in `resolveCascadeLengths`; the
 * engine's own offsets use `_cascadeLengths[1]` and `_cascadeLengths[2]` (:456-459), which are the same numbers
 * because the constructor and the setter always store three positive lengths. Cascade 0 advances per `_patchLength`
 * (:623-624, the shader's `patchL`), so its length is the record's `patchLength` when it has one. When
 * `ocean.cascadeLengthsRaw` is null (a tree without per-cascade lengths) and the record carries per-cascade offsets,
 * only cascade 0, of length `patchLength`, is checked. When it carries neither (main's tip: one 250 m field whose
 * 42 m and 7 m bands are resamples of the cascade-0 coordinate at `* 5.95238` and `* 35.714`,
 * Shaders/WebGPU/Ocean/OceanSurface.wgsl:99-146), the bands of DEFAULT_CASCADE_LENGTHS are checked as well, through the
 * `uvOffset * L_0 / L_c` branch above: main rebases by dropping whole 250 m tiles (12,000 m = 48 tiles), which wraps
 * to zero on cascade 0 alone, so a check of cascade 0 alone cannot see main's jump. The branch models main's bands as
 * unrotated scales; main also rotates them (+17 and -23 deg) and warps band 0, so a residual of those bands is the
 * model's reading of main's jump, not a measurement of main's exact band phases.
 *
 * What it cannot tell: the anchor in the record is `_anchor`, which carries the sea-level shift along the anchor's
 * up axis (OceanSurfacePrimitive.js:631-640) that the uv offsets do not (they use the bare subpoint, :586-589).
 * Inside a pair without a rebase the shift moves along the frame's own up and drops out of the east projection; across
 * the rebase pair the up axis turns by D / R and the shift adds about h * D / R to the measured E (0.2 m for a 104 m
 * geoid shift at 12 km), which is 0.03 of the 7 m cascade: run it on a cell with the sea-level offset at zero
 * (ellipsoid datum, tide off) or widen `maxResidual` for the small cascade. A drive record holds only the first and the
 * last frame, so a pair that spans several rebases is projected on the first frame's frame, to second order. A step
 * whose subpoint the page could not read is not measured, and a pass says nothing about how the wave texture looks.
 *
 * Results are `{measured: true, ...}` or `{measured: false, reason}`; it never throws on data.
 */

/** The cascade tile lengths the renderer falls back on (WebGPUOceanComputeChain.ts:45-47). */
export const DEFAULT_CASCADE_LENGTHS = Object.freeze([250, 42, 7]);

/** The default largest residual, in tiles of the cascade, a pair may show. */
export const CASCADE_CONTINUITY_MAX_RESIDUAL = 0.01;

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isTriple = (value) =>
  Array.isArray(value) && value.length === 3 && value.every(isNumber);
const isPair = (value) =>
  Array.isArray(value) && value.length === 2 && value.every(isNumber);

/** Wraps `x` into [-0.5, 0.5). */
const wrapHalf = (x) => x - Math.floor(x + 0.5);

/**
 * The cascade tile lengths the renderer resolves from the primitive's
 * `_patchLength` and `_cascadeLengths` (WebGPUOceanRenderer.ts:604-621).
 *
 * @param {number|null|undefined} patchLength `_patchLength`; the default
 *   cascade 0 length when absent.
 * @param {number[]|null|undefined} raw `_cascadeLengths`, or null when the
 *   tree has none.
 * @returns {number[]} `[L0, L1, L2]` with a raw list, `[patchLength]` without.
 */
export function resolveCascadeLengths(patchLength, raw) {
  const patch = isNumber(patchLength)
    ? patchLength
    : DEFAULT_CASCADE_LENGTHS[0];
  if (!Array.isArray(raw)) {
    return [patch];
  }
  const cL0 =
    raw.length >= 1 && raw[0] > 0
      ? patch !== DEFAULT_CASCADE_LENGTHS[0] &&
        raw[0] === DEFAULT_CASCADE_LENGTHS[0]
        ? patch
        : raw[0]
      : patch;
  const cL1 =
    raw.length >= 2 && raw[1] > 0 ? raw[1] : DEFAULT_CASCADE_LENGTHS[1];
  const cL2 =
    raw.length >= 3 && raw[2] > 0 ? raw[2] : DEFAULT_CASCADE_LENGTHS[2];
  return [cL0, cL1, cL2];
}

const unmeasured = (reason) => ({ measured: false, reason });

/**
 * Tests the per-cascade texture-coordinate continuity of a camera-steps walk.
 *
 * @param {Array<{label?: string, offset?: object, ocean?: object|null}>} steps
 *   The `steps` of a camera-steps record, in walk order.
 * @param {{rebaseStepIndex: number, maxResidual?: number}} options
 *   `rebaseStepIndex` k names the pair (k - 1, k) the anchor rebases across;
 *   `maxResidual` (tiles, default 0.01) bounds every pair's residual.
 * @returns {object} `{measured: false, reason}` when fewer than 3 steps carry
 *   `ocean`, `rebaseStepIndex` is not a step after the first, or an `ocean`
 *   lacks its anchor, basis or uv offset. Otherwise `{measured: true, pass,
 *   reason?, maxResidual, rebaseStepIndex, pairs: [{from, to, dEast, dNorth}],
 *   cascades: [{cascade, lengthM, residuals: [[rx, ry] per pair],
 *   rebaseResidual}], maxRebaseResidual, maxOtherResidual,
 *   cascadesChecked}`. `rebaseResidual` is the larger absolute axis residual
 *   of the rebase pair; `pass` is true when every residual of every pair is
 *   within `maxResidual`.
 */
export function cascadeOffsetContinuity(steps, options = {}) {
  const { rebaseStepIndex, maxResidual = CASCADE_CONTINUITY_MAX_RESIDUAL } =
    options ?? {};
  if (!Array.isArray(steps)) {
    return unmeasured("steps is not an array");
  }
  const withOcean = steps.filter((s) => s && s.ocean).length;
  if (withOcean < 3) {
    return unmeasured(
      `only ${withOcean} of ${steps.length} steps carry ocean offsets (3 are needed)`,
    );
  }
  if (
    !Number.isInteger(rebaseStepIndex) ||
    rebaseStepIndex < 1 ||
    rebaseStepIndex >= steps.length
  ) {
    return unmeasured(
      `rebaseStepIndex ${String(rebaseStepIndex)} is not a step after the first (${steps.length} steps)`,
    );
  }
  if (!isNumber(maxResidual) || maxResidual < 0) {
    return unmeasured("maxResidual must be a non-negative number");
  }
  const first = steps[0]?.ocean;
  if (!first) {
    return unmeasured("step 0 carries no ocean offsets");
  }
  if (!isTriple(first.a0East) || !isTriple(first.a0North)) {
    return unmeasured("step 0's ocean has no a0East / a0North basis");
  }
  if (!isTriple(first.anchor)) {
    return unmeasured("step 0's ocean has no anchor");
  }
  // A record with neither per-cascade lengths nor per-cascade offsets is main's
  // shape: its detail bands are resamples of the cascade-0 coordinate.
  const resampledBands =
    !Array.isArray(first.cascadeLengthsRaw) &&
    !Array.isArray(first.cascadeUvOffsets);
  const lengths = resolveCascadeLengths(
    first.patchLength,
    resampledBands ? DEFAULT_CASCADE_LENGTHS : first.cascadeLengthsRaw,
  );
  const lengthM0 = lengths[0];
  // Cascade 0's offset advances per `_patchLength` (the shader's `patchL`),
  // which is the renderer's cascade-0 tile length in every configuration the
  // constructor produces; the other cascades advance per their own length.
  const advanceLengths = lengths.map((lengthM, c) =>
    c === 0 && isNumber(first.patchLength) && first.patchLength > 0
      ? first.patchLength
      : lengthM,
  );

  // Each cascade's sample coordinate per step, and each step's anchor and
  // patch frame for the pair that starts at it.
  const coordinate = [];
  for (const [index, step] of steps.entries()) {
    const ocean = step?.ocean;
    if (!ocean) {
      return unmeasured(
        `step ${index} (${step?.label ?? "unlabelled"}) carries no ocean offsets`,
      );
    }
    if (!isTriple(ocean.anchor)) {
      return unmeasured(`step ${index}'s ocean has no anchor`);
    }
    if (!isPair(ocean.uvOffset)) {
      return unmeasured(`step ${index}'s ocean has no uvOffset`);
    }
    if (
      index < steps.length - 1 &&
      (!isTriple(ocean.a0East) || !isTriple(ocean.a0North))
    ) {
      return unmeasured(`step ${index}'s ocean has no a0East / a0North basis`);
    }
    const perCascade = [ocean.uvOffset];
    for (let c = 1; c < lengths.length; c += 1) {
      const own = ocean.cascadeUvOffsets;
      if (Array.isArray(own) && own.length === 4 && own.every(isNumber)) {
        perCascade.push([own[2 * (c - 1)], own[2 * (c - 1) + 1]]);
      } else {
        const scale = lengthM0 / lengths[c];
        perCascade.push([ocean.uvOffset[0] * scale, ocean.uvOffset[1] * scale]);
      }
    }
    coordinate.push(perCascade);
  }

  // The displacement of the pair (k - 1, k) along the patch frame recorded at
  // step k - 1: the frame the engine measures the pair's offsets in.
  const pairs = [];
  for (let k = 1; k < steps.length; k += 1) {
    const from = steps[k - 1].ocean;
    const to = steps[k].ocean;
    const chord = [
      to.anchor[0] - from.anchor[0],
      to.anchor[1] - from.anchor[1],
      to.anchor[2] - from.anchor[2],
    ];
    pairs.push({
      from: steps[k - 1].label ?? k - 1,
      to: steps[k].label ?? k,
      dEast:
        chord[0] * from.a0East[0] +
        chord[1] * from.a0East[1] +
        chord[2] * from.a0East[2],
      dNorth:
        chord[0] * from.a0North[0] +
        chord[1] * from.a0North[1] +
        chord[2] * from.a0North[2],
    });
  }
  const rebasePair = rebaseStepIndex - 1;
  const cascades = advanceLengths.map((lengthM, c) => {
    const residuals = pairs.map((pair, p) => {
      const dx = coordinate[p + 1][c][0] - coordinate[p][c][0];
      const dy = coordinate[p + 1][c][1] - coordinate[p][c][1];
      return [
        wrapHalf(dx - pair.dEast / lengthM),
        wrapHalf(dy - pair.dNorth / lengthM),
      ];
    });
    return {
      cascade: c,
      lengthM,
      residuals,
      rebaseResidual: Math.max(
        Math.abs(residuals[rebasePair][0]),
        Math.abs(residuals[rebasePair][1]),
      ),
    };
  });

  let maxRebaseResidual = 0;
  let maxOtherResidual = 0;
  let worstRebaseCascade = 0;
  for (const cascade of cascades) {
    if (cascade.rebaseResidual > maxRebaseResidual) {
      maxRebaseResidual = cascade.rebaseResidual;
      worstRebaseCascade = cascade.cascade;
    }
    for (const [p, pairResidual] of cascade.residuals.entries()) {
      if (p !== rebasePair) {
        maxOtherResidual = Math.max(
          maxOtherResidual,
          Math.abs(pairResidual[0]),
          Math.abs(pairResidual[1]),
        );
      }
    }
  }
  const otherBad = maxOtherResidual > maxResidual;
  const rebaseBad = maxRebaseResidual > maxResidual;
  const result = {
    measured: true,
    pass: !otherBad && !rebaseBad,
    maxResidual,
    rebaseStepIndex,
    pairs,
    cascades,
    maxRebaseResidual,
    maxOtherResidual,
    cascadesChecked: cascades.length,
  };
  if (otherBad) {
    result.reason = `the non-rebase pairs do not advance as dE / L_c: the offset convention differs from the formula (largest residual ${maxOtherResidual.toFixed(4)} tile, limit ${maxResidual})`;
  } else if (rebaseBad) {
    result.reason = `cascade ${worstRebaseCascade} jumps ${maxRebaseResidual.toFixed(4)} of a tile across the rebase pair ${String(pairs[rebasePair].from)} -> ${String(pairs[rebasePair].to)} (limit ${maxResidual})`;
  }
  return result;
}
