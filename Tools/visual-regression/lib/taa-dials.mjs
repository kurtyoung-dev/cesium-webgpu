/**
 * The temporal anti-aliasing dials of the landing stage: the scene's public
 * TAA switch and FXAA switch, and one dial that reaches the TAA resolve's
 * blend weight, which exists for the TAA cell's negative control only.
 * @purpose Dial piece for the landing stage (through lib/landing-stage-extensions.mjs): `TAA_STAGE_DIALS`, the Node-side domains (`taaDialViolations`, refused before a browser through the stage's `rig-dial-unsupported`), and `pageApplyTaaDials`, the self-contained page function that applies them in a fixed order and reads each back as {requested, observed, applied, reason?}: `taaEnabled` (scene.taaEnabled), `fxaaEnabled` (scene.postProcessStages.fxaa.enabled), and `taaBlendWeightNegativeControl` (the WebGPU TAA effect's blend weight, a private field, for the negative control of lib/landing-taa-cells.mjs only).
 * @status ACTIVE
 *
 * THE DIALS AND WHAT EACH SETS (under `packages/engine/Source/`).
 *   taaEnabled      scene.taaEnabled (Scene/Scene.js, a public option; on
 *     WebGPU the first frame drawn with it on adds the TAA effect to the
 *     post-process pipeline, and the effect only exists there). The dial reads
 *     the scene property back; it says nothing about whether the resolve ran,
 *     which the cell reads from its frames.
 *   fxaaEnabled     scene.postProcessStages.fxaa.enabled (public).
 *   taaBlendWeightNegativeControl  the `blendWeight` field of the WebGPU TAA
 *     effect (Renderer/WebGPU/WebGPUTAAEffect.ts, the fraction of the current
 *     frame in the blend; 0.1 when the engine creates it), reached through
 *     `scene._alternateSceneRenderer._postProcess.taaEffect`. A private path:
 *     the dial exists so the TAA cell can show that its scores follow a known
 *     change of the resolve (lib/landing-taa-cells.mjs, `E-TAA-control`), and
 *     no other cell or rig may use it: it is refused on every rig but
 *     {@link TAA_NEGATIVE_CONTROL_RIG}, the control's own. It needs `taaEnabled: true` in the same
 *     dials; while the effect does not exist yet the page draws frames (at
 *     most 120) until the engine has added it. On WebGL there is no TAA: the dial
 *     reads applied with observed "not-applicable", and the page draws without
 *     it (the cell reads NOT RUN there).
 *
 * NOTHING THROWS. A property the tree under test lacks reads `applied: false`
 * with the reason `"<property> is not a property here"`; the stage's rule for
 * dials outside the water dials makes such a page NOT RUN.
 *
 * @module Tools/visual-regression/lib/taa-dials
 */

/** The dials, in the order the page applies them. */
export const TAA_STAGE_DIALS = Object.freeze([
  "taaEnabled",
  "fxaaEnabled",
  "taaBlendWeightNegativeControl",
]);

/** The dial that reaches the private blend weight (the negative control's). */
export const TAA_NEGATIVE_CONTROL_DIAL = "taaBlendWeightNegativeControl";

/** The one rig the negative-control dial may run on (rigs/taa-sky-bars-control.mjs). */
export const TAA_NEGATIVE_CONTROL_RIG = "taa-sky-bars-control";

const isBoolean = (v) => typeof v === "boolean";
const isBlendWeight = (v) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1;

/**
 * PURE. The dials of `dials` that are TAA dials with a value outside their
 * domain, the negative-control dial without `taaEnabled: true`, and the
 * negative-control dial on any rig but {@link TAA_NEGATIVE_CONTROL_RIG}. A
 * value of `undefined` is not looked at; keys that are not TAA dials are not
 * looked at.
 *
 * @param {Record<string, unknown>|null|undefined} dials
 * @param {{rigId?: string}} [context] The staged rig's id.
 * @returns {string[]} One `key=<JSON of the value>` or sentence per violation.
 */
export function taaDialViolations(dials, { rigId } = {}) {
  if (dials === null || dials === undefined) {
    return [];
  }
  const out = [];
  for (const key of ["taaEnabled", "fxaaEnabled"]) {
    if (dials[key] !== undefined && !isBoolean(dials[key])) {
      out.push(`${key}=${JSON.stringify(dials[key]) ?? String(dials[key])}`);
    }
  }
  const weight = dials[TAA_NEGATIVE_CONTROL_DIAL];
  if (weight !== undefined) {
    if (!isBlendWeight(weight)) {
      out.push(
        `${TAA_NEGATIVE_CONTROL_DIAL}=${JSON.stringify(weight) ?? String(weight)} (a blend weight in (0, 1])`,
      );
    }
    if (dials.taaEnabled !== true) {
      out.push(`${TAA_NEGATIVE_CONTROL_DIAL} needs taaEnabled: true`);
    }
    if (rigId !== TAA_NEGATIVE_CONTROL_RIG) {
      out.push(
        `${TAA_NEGATIVE_CONTROL_DIAL} is the negative control's only: refused on rig ${String(rigId)} (only ${TAA_NEGATIVE_CONTROL_RIG})`,
      );
    }
  }
  return out;
}

/**
 * PAGE SIDE. Apply `dials` (any of `TAA_STAGE_DIALS`) to `globalThis.viewer`
 * in that order and read each back. Self-contained; never throws.
 *
 * @param {{dials: Record<string, unknown>}} payload
 * @returns {Promise<{dials: Record<string, {requested: unknown,
 *   observed: unknown, applied: boolean, reason?: string}>,
 *   notApplied: string[]}>}
 */
export async function pageApplyTaaDials(payload) {
  const requested = (payload && payload.dials) || {};
  const viewer = globalThis.viewer;
  const scene = viewer ? viewer.scene : undefined;
  const context = scene ? scene.context : undefined;
  const rendererType = String(
    (context && context.rendererType) ||
      (context && context.isWebGPU ? "webgpu" : "webgl"),
  ).toLowerCase();
  const out = {};
  const messageOf = (error) =>
    String(error && error.message ? error.message : error);
  const note = (key, want, observed, applied, reason) => {
    out[key] = { requested: want, observed, applied };
    if (reason !== undefined) {
      out[key].reason = reason;
    }
  };
  const has = (target, property) =>
    target !== null &&
    target !== undefined &&
    typeof target === "object" &&
    property in target;
  const assign = (key, target, property, value) => {
    if (!has(target, property)) {
      note(key, value, undefined, false, `${property} is not a property here`);
      return;
    }
    try {
      target[property] = value;
    } catch (error) {
      note(
        key,
        value,
        undefined,
        false,
        `assignment threw: ${messageOf(error)}`,
      );
      return;
    }
    const observed = target[property];
    note(
      key,
      value,
      observed,
      Object.is(observed, value),
      Object.is(observed, value)
        ? undefined
        : `${property} reads back ${String(observed)}`,
    );
  };
  if (requested.taaEnabled !== undefined) {
    assign("taaEnabled", scene, "taaEnabled", requested.taaEnabled);
  }
  if (requested.fxaaEnabled !== undefined) {
    const stages = has(scene, "postProcessStages")
      ? scene.postProcessStages
      : undefined;
    const fxaa = has(stages, "fxaa") ? stages.fxaa : undefined;
    assign("fxaaEnabled", fxaa, "enabled", requested.fxaaEnabled);
  }
  const weight = requested.taaBlendWeightNegativeControl;
  // The most frames drawn while waiting for the engine to add the TAA effect.
  const TAA_EFFECT_MAX_FRAMES = 120;
  if (weight !== undefined) {
    const key = "taaBlendWeightNegativeControl";
    if (rendererType !== "webgpu") {
      note(
        key,
        weight,
        "not-applicable",
        true,
        "no TAA on this renderer; the page draws without it",
      );
    } else {
      const effectOf = () => {
        try {
          const renderer = scene._alternateSceneRenderer;
          const pipeline = renderer ? renderer._postProcess : undefined;
          return (pipeline && pipeline.taaEffect) || null;
        } catch (error) {
          return null;
        }
      };
      let effect = effectOf();
      let drewFrames = 0;
      // The engine adds the effect from its post-process configure pass on a
      // frame drawn with TAA on; the page draws frames until it exists.
      while (
        effect === null &&
        scene &&
        scene.taaEnabled === true &&
        drewFrames < TAA_EFFECT_MAX_FRAMES
      ) {
        try {
          scene.initializeFrame();
          scene.render(viewer.clock.currentTime);
          drewFrames++;
        } catch (error) {
          note(
            key,
            weight,
            undefined,
            false,
            `a frame drawn to create the TAA effect threw: ${messageOf(error)}`,
          );
          break;
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
        effect = effectOf();
      }
      if (out[key] === undefined) {
        if (effect === null) {
          note(
            key,
            weight,
            undefined,
            false,
            `no TAA effect exists on this page after ${drewFrames} frames drawn with taaEnabled on (scene renderer ${scene && scene._alternateSceneRenderer ? "present" : "absent"}, post-process pipeline ${scene && scene._alternateSceneRenderer && scene._alternateSceneRenderer._postProcess ? "present" : "absent"})`,
          );
        } else if (!("blendWeight" in effect)) {
          note(
            key,
            weight,
            undefined,
            false,
            "the TAA effect has no blendWeight",
          );
        } else {
          const engineDefault = effect.blendWeight;
          effect.blendWeight = weight;
          const observed = effect.blendWeight;
          note(
            key,
            weight,
            observed,
            Object.is(observed, weight),
            Object.is(observed, weight)
              ? undefined
              : `blendWeight reads back ${String(observed)}`,
          );
          out[key].engineDefault = engineDefault;
          out[key].drewFrames = drewFrames;
        }
      }
    }
  }
  return {
    dials: out,
    notApplied: Object.keys(out).filter((key) => out[key].applied !== true),
  };
}
