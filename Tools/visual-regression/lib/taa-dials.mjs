/**
 * The temporal anti-aliasing dials of the landing stage: the scene quality
 * preset, which sets the scene's anti-aliasing with the rest of its table,
 * the scene's public TAA switch and FXAA switch, and one dial that reaches the
 * TAA resolve's blend weight, which exists for the TAA cell's negative control
 * only.
 * @purpose Dial piece for the landing stage (through lib/landing-stage-extensions.mjs): `TAA_STAGE_DIALS`, the Node-side domains (`taaDialViolations`, refused before a browser through the stage's `rig-dial-unsupported`), and `pageApplyTaaDials`, the self-contained page function that applies them in a fixed order and reads each back as {requested, observed, applied, reason?}: `sceneQualityPreset` (scene.qualityPreset, set through its setter first; null sets nothing; the scene's settings after it recorded as `profile`, never judged), `taaEnabled` (scene.taaEnabled), `fxaaEnabled` (scene.postProcessStages.fxaa.enabled), and `taaBlendWeightNegativeControl` (the WebGPU TAA effect's blend weight, a private field, for the negative control of lib/landing-taa-cells.mjs only).
 * @status ACTIVE
 *
 * THE DIALS AND WHAT EACH SETS (under `packages/engine/Source/`).
 *   sceneQualityPreset  scene.qualityPreset (Scene/Scene.js, a public
 *     property whose setter applies the preset table of
 *     Scene/QualityPreset.ts: the globe's screen-space error and cloud tier,
 *     FXAA, msaaSamples, the volumetric fog tier and TAA, as far as the tree
 *     under test writes them). One of {@link SCENE_QUALITY_PRESETS}, or null:
 *     the page sets no preset (a control page; the setter is never called).
 *     Applied first, so a `taaEnabled` or `fxaaEnabled` dial of the same rig
 *     holds over what the preset writes. The stage's own dials ran before
 *     it, so a rig that names a preset other than "custom" and the stage's
 *     `msaaSamples` is refused: the preset would overwrite the sample count.
 *     The dial applies when the preset reads back. What the scene holds
 *     after it is recorded as `profile` (`taaEnabled`, `msaaSamples`,
 *     `fxaaEnabled`, `contextReverseZ`, `globeMaximumScreenSpaceError`,
 *     `volumetricFogQuality`, `cloudVolumetricQuality`) and never judged, so
 *     a tree whose preset writes less still renders the page. The cloud tier
 *     is read only after a preset that writes it: reading the collection's
 *     `volumetric` creates its block. The preset's reverse-Z depth is a
 *     context option a Viewer takes at construction; a setter cannot change
 *     it. The count of samples a WebGPU frame draws is set while the frame
 *     renders, so the dial does not read it.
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
  "sceneQualityPreset",
  "taaEnabled",
  "fxaaEnabled",
  "taaBlendWeightNegativeControl",
]);

/** The dial that reaches the private blend weight (the negative control's). */
export const TAA_NEGATIVE_CONTROL_DIAL = "taaBlendWeightNegativeControl";

/** The one rig the negative-control dial may run on (rigs/taa-sky-bars-control.mjs). */
export const TAA_NEGATIVE_CONTROL_RIG = "taa-sky-bars-control";

/** The dial that sets the scene quality preset. */
export const SCENE_QUALITY_PRESET_DIAL = "sceneQualityPreset";

/**
 * The values `scene.qualityPreset` takes (`QUALITY_PRESETS` in
 * packages/engine/Source/Scene/QualityPreset.ts); the dial also takes null.
 */
export const SCENE_QUALITY_PRESETS = Object.freeze([
  "low",
  "medium",
  "high",
  "ultra",
  "custom",
]);

const isBoolean = (v) => typeof v === "boolean";
const isBlendWeight = (v) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1;

/**
 * PURE. The dials of `dials` that are TAA dials with a value outside their
 * domain, the negative-control dial without `taaEnabled: true`, the
 * negative-control dial on any rig but {@link TAA_NEGATIVE_CONTROL_RIG}, and
 * a scene quality preset other than "custom" beside the stage's own
 * `msaaSamples` dial. A value of `undefined` is not looked at; keys that are
 * not TAA dials are not looked at.
 *
 * @param {Record<string, unknown>|null|undefined} dials
 * @param {{rigId?: string, rigDials?: object}} [context] The staged rig's
 *   id, and its whole dials when `dials` holds the TAA dials alone (the
 *   stage's split); without them `dials` is read for `msaaSamples`.
 * @returns {string[]} One `key=<JSON of the value>` or sentence per violation.
 */
export function taaDialViolations(dials, { rigId, rigDials } = {}) {
  if (dials === null || dials === undefined) {
    return [];
  }
  const out = [];
  const preset = dials[SCENE_QUALITY_PRESET_DIAL];
  if (preset !== undefined && preset !== null) {
    if (!SCENE_QUALITY_PRESETS.includes(preset)) {
      out.push(
        `${SCENE_QUALITY_PRESET_DIAL}=${JSON.stringify(preset) ?? String(preset)} (one of ${SCENE_QUALITY_PRESETS.join(", ")}, or null)`,
      );
    } else if (
      preset !== "custom" &&
      (rigDials ?? dials).msaaSamples !== undefined
    ) {
      out.push(
        `${SCENE_QUALITY_PRESET_DIAL} writes msaaSamples after the stage's own msaaSamples dial: refused (declare one of the two)`,
      );
    }
  }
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
 * in that order and read each back; the preset's entry also carries
 * `profile`, the scene's settings after it. Self-contained; never throws.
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
  // What the scene holds after the preset dial: each setting the engine's
  // preset table writes, read back and recorded, never judged. The cloud
  // tier is read only after a preset that writes it, since reading the
  // collection's `volumetric` creates its block.
  const presetProfile = (presetWritten) => {
    const read = (fn) => {
      try {
        const value = fn();
        return value === undefined ? null : value;
      } catch (error) {
        return `read threw: ${messageOf(error)}`;
      }
    };
    const globe = scene ? scene.globe : undefined;
    return {
      taaEnabled: read(() => scene?.taaEnabled),
      msaaSamples: read(() => scene?.msaaSamples),
      fxaaEnabled: read(() => scene?.postProcessStages?.fxaa?.enabled),
      contextReverseZ: read(() => context?.reverseZ),
      globeMaximumScreenSpaceError: read(() => globe?.maximumScreenSpaceError),
      volumetricFogQuality: read(
        () => globe?.atmosphericConditions?.volumetricFog?.quality,
      ),
      cloudVolumetricQuality: presetWritten
        ? read(
            () =>
              globe?.defaultCloudCollection?.volumetric?.cloudVolumetricQuality,
          )
        : "not read (reading it creates the cloud block)",
    };
  };
  // The scene quality preset first, so a TAA or FXAA dial of the same rig
  // holds over what the preset writes.
  if (requested.sceneQualityPreset !== undefined) {
    const key = "sceneQualityPreset";
    const want = requested.sceneQualityPreset;
    if (want === null) {
      note(
        key,
        want,
        has(scene, "qualityPreset") ? scene.qualityPreset : undefined,
        true,
        "the page sets no preset",
      );
    } else {
      assign(key, scene, "qualityPreset", want);
    }
    if (out[key].applied === true) {
      out[key].profile = presetProfile(want !== null && want !== "custom");
    }
  }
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
