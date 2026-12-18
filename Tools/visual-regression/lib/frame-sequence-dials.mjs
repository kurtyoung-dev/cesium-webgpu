/**
 * The dials a frame sequence switches: the terrain debug views, the globe's
 * translucency, the tile provider's wireframe overlay, the scene's own globe
 * wireframe, the scene's shadow map, its cascaded shadow maps and their
 * far-cascade amortization, each usable at the landing stage and inside a
 * change of a frame
 * sequence, and the three existing dials a change may also switch (the enhanced
 * ocean flag, the logarithmic depth buffer and the globe's base colour); each
 * applied in the page and read back as {requested, observed, applied, reason?}.
 * @purpose Dial piece for lib/frame-sequence-steps.mjs and the landing stage: Node-side domains (a value outside its domain is refused before a browser is involved, through the stage extension's `rig-dial-unsupported`), the split of a rig's dials into these and the others, and `pageApplySequenceDials`, the self-contained page function that applies a set of these dials in a fixed order and says, per dial, whether the tree took it; the stage applies the stage dials after its own dials, a change of a frame sequence applies its dials between two frames.
 * @status ACTIVE
 *
 * THE DIALS AND THE ENGINE PROPERTY EACH SETS (under `packages/engine/Source/`).
 *   debugShowTriangulation     scene.debugShowTriangulation   (Scene/Scene.js; the
 *     WebGPU globe draws its triangulation debug fragment; it has an effect only
 *     where `scene.triangulationDebugSupported` reads true, which the entry
 *     records as `supported`)
 *   debugShowTerrainLOD        scene.debugShowTerrainLOD
 *   debugShowTerrainNormals    scene.debugShowTerrainNormals
 *     (the three views are read into the frame state every frame, so a change
 *     between two frames takes effect on the next; the renderer picks one view
 *     per frame, triangulation first, then the LOD tint, then the normals)
 *   debugShowGlobeWireframe    scene.debugShowGlobeWireframe  (the scene's own
 *     WebGPU globe wireframe)
 *   globeTileWireframe         globe._surface.tileProvider._debug.wireframe
 *     (the tile provider's wireframe overlay, what CesiumInspector's "Wireframe"
 *     sets; a private field: a tree without it reads `applied: false`)
 *   globeTranslucency          globe.translucency.{enabled, frontFaceAlpha,
 *     backFaceAlpha} (an object of one or more of the three; each field set and
 *     read back)
 *   shadows                    scene.shadowMap.enabled (Scene/ShadowMap.js; the
 *     shadow map of the scene's light, what Viewer#shadows sets; read every
 *     frame when the scene gathers its shadow maps, so a change between two
 *     frames shows in the next)
 *   useCascadedShadowMaps      scene.useCascadedShadowMaps (Scene/Scene.js; the
 *     WebGPU cascaded shadow maps, read every frame. They act only while the
 *     shadow map is enabled: the first frame that has both creates the cascade
 *     renderer and the frames after it draw with cascades. WebGL keeps its own
 *     shadow map and the flag only reads back. The cascade renderer's other
 *     options, `cascadedShadowMapResolution` and
 *     `cascadedShadowMapSoftShadows`, are read once, when it is created, so
 *     they are not dials here: a change would read back applied while the
 *     renderer kept the value it was created with)
 *   cascadedShadowMapAmortizeFarCascades
 *                              scene.cascadedShadowMapAmortizeFarCascades
 *     (Scene/Scene.js; lets the two far cascades reuse their last depth on
 *     frames their schedule skips. The scene publishes it into the frame
 *     state every frame, in updateFrameState, and only while the cascades
 *     are on in 3D; the WebGPU cascade cast pass reads it there, so it acts
 *     only on frames drawn with cascades, which needs the shadow map and the
 *     cascades on. Set at the stage it holds from the first frame after it,
 *     switched in a change from the next frame. WebGL ignores it and the
 *     flag only reads back)
 *   globeBaseColor             globe.baseColor (Scene/Globe.js; the stage's own
 *     globe dial, lib/landing-cell-stage.mjs, and in the same form: a CSS colour
 *     string; a change may switch it. The colour the globe draws where no
 *     imagery is, read into the globe's uniforms every frame, so a change
 *     between two frames shows in the next. The page parses the string with the
 *     Color class of the globe's own colour, sets it, and reads it back as the
 *     stage does: applied when the parsed colour equals the globe's)
 *   enableEnhancedOcean        globe.enableEnhancedOcean (the stage's own water
 *     dial; a change may switch it)
 *   logarithmicDepthBuffer     scene.logarithmicDepthBuffer (the water and scene
 *     dial of lib/water-scene-dials.mjs; a change may switch it; the setter ANDs
 *     the value with `context.fragmentDepth`)
 *
 * AT THE STAGE AND IN A CHANGE. The first nine are `FRAME_SEQUENCE_STAGE_DIALS`:
 * a rig or a variant may set them, and the stage extension applies them after
 * the stage's own dials (lib/landing-stage-extensions.mjs). A change of a frame
 * sequence may set any of `FRAME_SEQUENCE_CHANGE_DIALS` (the nine and the three
 * existing ones, which the stage applies itself at the stage). The same page function applies both, so a dial reads back the
 * same way at the stage and in a change.
 *
 * NOTHING THROWS. A dial whose property does not exist on the tree under test
 * reads `applied: false` with the reason `"<property> is not a property here"`;
 * a stage dial that did not apply stops the page (the probe's rule for every
 * dial outside the water dials), and a change dial that did not apply makes
 * every verdict that reads the sequence NOT RUN (lib/landing-water-proof-sequence.mjs).
 *
 * @module Tools/visual-regression/lib/frame-sequence-dials
 */

/** The dials a rig or a variant may set at the stage, in the order the page applies them. */
export const FRAME_SEQUENCE_STAGE_DIALS = Object.freeze([
  "debugShowTriangulation",
  "debugShowTerrainLOD",
  "debugShowTerrainNormals",
  "debugShowGlobeWireframe",
  "globeTileWireframe",
  "globeTranslucency",
  "shadows",
  "useCascadedShadowMaps",
  "cascadedShadowMapAmortizeFarCascades",
]);

/** The dials a change of a frame sequence may set, in the order the page applies them. */
export const FRAME_SEQUENCE_CHANGE_DIALS = Object.freeze([
  "logarithmicDepthBuffer",
  "enableEnhancedOcean",
  "globeBaseColor",
  ...FRAME_SEQUENCE_STAGE_DIALS,
]);

const TRANSLUCENCY_FIELDS = Object.freeze([
  "enabled",
  "frontFaceAlpha",
  "backFaceAlpha",
]);

const isPlainObject = (v) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return false;
  }
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isAlpha = (v) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

/** The translucency dial: one to three of its fields, `enabled` a boolean, the alphas in [0, 1]. */
function isTranslucency(v) {
  if (!isPlainObject(v)) {
    return false;
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  return (
    keys.length > 0 &&
    keys.every((k) => TRANSLUCENCY_FIELDS.includes(k)) &&
    (v.enabled === undefined || typeof v.enabled === "boolean") &&
    (v.frontFaceAlpha === undefined || isAlpha(v.frontFaceAlpha)) &&
    (v.backFaceAlpha === undefined || isAlpha(v.backFaceAlpha))
  );
}

const isBoolean = (v) => typeof v === "boolean";

/** The base colour dial: a CSS colour string, the stage dial's form. */
const isCssColor = (v) => typeof v === "string" && v.trim().length > 0;

const DOMAINS = Object.freeze({
  logarithmicDepthBuffer: isBoolean,
  enableEnhancedOcean: isBoolean,
  debugShowTriangulation: isBoolean,
  debugShowTerrainLOD: isBoolean,
  debugShowTerrainNormals: isBoolean,
  debugShowGlobeWireframe: isBoolean,
  globeTileWireframe: isBoolean,
  globeTranslucency: isTranslucency,
  globeBaseColor: isCssColor,
  shadows: isBoolean,
  useCascadedShadowMaps: isBoolean,
  cascadedShadowMapAmortizeFarCascades: isBoolean,
});

/**
 * The dials of `dials` that are not one of `allowed` or whose value is
 * outside its domain. Pure. A value of `undefined` is not looked at.
 *
 * @param {Record<string, unknown>|null|undefined} dials
 * @param {{allowed?: readonly string[]}} [options] Default: the change dials.
 * @returns {string[]} One `key=<JSON of the value>` (or `key (not a dial
 *   here)`) per violation, in the order of `dials`.
 */
export function frameSequenceDialViolations(
  dials,
  { allowed = FRAME_SEQUENCE_CHANGE_DIALS } = {},
) {
  if (dials === null || dials === undefined) {
    return [];
  }
  if (!isPlainObject(dials)) {
    return ["the dials must be an object"];
  }
  const out = [];
  for (const [key, value] of Object.entries(dials)) {
    if (value === undefined) {
      continue;
    }
    if (!allowed.includes(key)) {
      out.push(`${key} (not a dial here)`);
    } else if (!DOMAINS[key](value)) {
      out.push(`${key}=${JSON.stringify(value) ?? String(value)}`);
    }
  }
  return out;
}

/**
 * PAGE SIDE. Apply `dials` (any of `FRAME_SEQUENCE_CHANGE_DIALS`) to
 * `globalThis.viewer` in that list's order and read each back. Self-contained
 * (it is passed to `page.evaluate`); never throws.
 *
 * @param {{dials: Record<string, unknown>}} payload
 * @returns {{dials: Record<string, {requested: unknown, observed: unknown,
 *   applied: boolean, reason?: string, supported?: boolean|null}>,
 *   notApplied: string[]}}
 */
export function pageApplySequenceDials(payload) {
  const ORDER = [
    "logarithmicDepthBuffer",
    "enableEnhancedOcean",
    "globeBaseColor",
    "debugShowTriangulation",
    "debugShowTerrainLOD",
    "debugShowTerrainNormals",
    "debugShowGlobeWireframe",
    "globeTileWireframe",
    "globeTranslucency",
    "shadows",
    "useCascadedShadowMaps",
    "cascadedShadowMapAmortizeFarCascades",
  ];
  const requested = (payload && payload.dials) || {};
  const out = {};
  const messageOf = (error) =>
    String(error && error.message ? error.message : error);
  const show = (v) => {
    try {
      const text = JSON.stringify(v);
      return text === undefined ? String(v) : text;
    } catch (error) {
      return String(v);
    }
  };
  const has = (target, property) =>
    target !== null &&
    target !== undefined &&
    (typeof target === "object" || typeof target === "function") &&
    property in target;
  const note = (key, want, observed, applied, reason) => {
    out[key] = { requested: want, observed, applied };
    if (reason !== undefined) {
      out[key].reason = reason;
    }
    return out[key];
  };
  // Assign `value` to `target[property]` and read it back.
  const assign = (key, target, property, value) => {
    if (!has(target, property)) {
      return note(
        key,
        value,
        undefined,
        false,
        `${property} is not a property here`,
      );
    }
    try {
      target[property] = value;
    } catch (error) {
      return note(
        key,
        value,
        undefined,
        false,
        `assignment threw: ${messageOf(error)}`,
      );
    }
    const observed = target[property];
    const applied = Object.is(observed, value);
    return note(
      key,
      value,
      observed,
      applied,
      applied ? undefined : `${property} reads back ${show(observed)}`,
    );
  };

  const scene = globalThis.viewer ? globalThis.viewer.scene : undefined;
  const globe = scene ? scene.globe : undefined;
  const apply = {
    logarithmicDepthBuffer(value) {
      const entry = assign(
        "logarithmicDepthBuffer",
        scene,
        "logarithmicDepthBuffer",
        value,
      );
      if (
        !entry.applied &&
        value === true &&
        scene &&
        scene.context &&
        scene.context.fragmentDepth === false
      ) {
        entry.reason =
          "scene.logarithmicDepthBuffer ANDs the value with context.fragmentDepth and fragmentDepth is false here";
      }
    },
    enableEnhancedOcean(value) {
      assign("enableEnhancedOcean", globe, "enableEnhancedOcean", value);
    },
    debugShowTriangulation(value) {
      const entry = assign(
        "debugShowTriangulation",
        scene,
        "debugShowTriangulation",
        value,
      );
      entry.supported = has(scene, "triangulationDebugSupported")
        ? scene.triangulationDebugSupported === true
        : null;
    },
    debugShowTerrainLOD(value) {
      assign("debugShowTerrainLOD", scene, "debugShowTerrainLOD", value);
    },
    debugShowTerrainNormals(value) {
      assign(
        "debugShowTerrainNormals",
        scene,
        "debugShowTerrainNormals",
        value,
      );
    },
    debugShowGlobeWireframe(value) {
      assign(
        "debugShowGlobeWireframe",
        scene,
        "debugShowGlobeWireframe",
        value,
      );
    },
    globeTileWireframe(value) {
      const surface = has(globe, "_surface") ? globe._surface : undefined;
      const provider = has(surface, "tileProvider")
        ? surface.tileProvider
        : undefined;
      const debug = has(provider, "_debug") ? provider._debug : undefined;
      if (debug === undefined || debug === null) {
        note(
          "globeTileWireframe",
          value,
          undefined,
          false,
          "globe._surface.tileProvider._debug is not a property here",
        );
        return;
      }
      assign("globeTileWireframe", debug, "wireframe", value);
    },
    globeTranslucency(value) {
      const translucency = has(globe, "translucency")
        ? globe.translucency
        : undefined;
      const reasons = [];
      const observed = {};
      for (const field of ["enabled", "frontFaceAlpha", "backFaceAlpha"]) {
        const want = value[field];
        if (want === undefined) {
          continue;
        }
        if (!has(translucency, field)) {
          reasons.push(`translucency.${field} is not a property here`);
          continue;
        }
        try {
          translucency[field] = want;
        } catch (error) {
          reasons.push(`translucency.${field} threw: ${messageOf(error)}`);
          continue;
        }
        observed[field] = translucency[field];
        if (!Object.is(observed[field], want)) {
          reasons.push(
            `translucency.${field} reads back ${show(observed[field])}`,
          );
        }
      }
      note(
        "globeTranslucency",
        value,
        observed,
        reasons.length === 0,
        reasons.length === 0 ? undefined : reasons.join("; "),
      );
    },
    shadows(value) {
      const shadowMap = has(scene, "shadowMap") ? scene.shadowMap : undefined;
      if (shadowMap === undefined || shadowMap === null) {
        note(
          "shadows",
          value,
          undefined,
          false,
          "scene.shadowMap is not a property here",
        );
        return;
      }
      assign("shadows", shadowMap, "enabled", value);
    },
    useCascadedShadowMaps(value) {
      assign("useCascadedShadowMaps", scene, "useCascadedShadowMaps", value);
    },
    cascadedShadowMapAmortizeFarCascades(value) {
      assign(
        "cascadedShadowMapAmortizeFarCascades",
        scene,
        "cascadedShadowMapAmortizeFarCascades",
        value,
      );
    },
    globeBaseColor(value) {
      if (globe === undefined || globe === null) {
        note(
          "globeBaseColor",
          value,
          undefined,
          false,
          "globe is not a property here",
        );
        return;
      }
      // The Color class of the globe's own colour, so the page needs no import.
      const current = has(globe, "baseColor") ? globe.baseColor : undefined;
      const ColorClass =
        current !== undefined && current !== null
          ? current.constructor
          : undefined;
      if (!ColorClass || typeof ColorClass.fromCssColorString !== "function") {
        note(
          "globeBaseColor",
          value,
          undefined,
          false,
          "globe.baseColor is not a property here",
        );
        return;
      }
      const color = ColorClass.fromCssColorString(value);
      if (color === undefined || color === null) {
        note(
          "globeBaseColor",
          value,
          undefined,
          false,
          `${show(value)} is not a CSS colour`,
        );
        return;
      }
      globe.baseColor = color;
      const read = globe.baseColor;
      const observed =
        read && typeof read.toCssColorString === "function"
          ? read.toCssColorString()
          : undefined;
      const applied =
        !!read && ColorClass.fromCssColorString(value).equals(read);
      note(
        "globeBaseColor",
        value,
        observed,
        applied,
        applied ? undefined : `globe.baseColor reads back ${show(observed)}`,
      );
    },
  };
  for (const key of ORDER) {
    if (requested[key] === undefined) {
      continue;
    }
    try {
      apply[key](requested[key]);
    } catch (error) {
      note(
        key,
        requested[key],
        undefined,
        false,
        `dial threw: ${messageOf(error)}`,
      );
    }
  }
  for (const key of Object.keys(requested)) {
    if (!ORDER.includes(key) && requested[key] !== undefined) {
      note(key, requested[key], undefined, false, "not a frame-sequence dial");
    }
  }
  return {
    dials: out,
    notApplied: Object.keys(out).filter((key) => out[key].applied !== true),
  };
}
