/**
 * The water and scene dials a landing cell sets on top of the landing stage's own: the ocean's spectrum model, vertical datum, tide and cascade lengths, the dive (collision off, then a depth), the submersible lamp, near-surface transparency, vessel wake emitters, the globe's depth test against terrain and the logarithmic depth buffer; each applied in the page and read back as {requested, observed, applied, reason?}.
 * @purpose Sibling of lib/landing-cell-stage.mjs for the water scene dials: Node-side domains (a value outside its domain is refused before a browser is involved), a split of a rig's dials into these and the others, and a self-contained page function that applies them in a fixed order on either tree and says, per dial, whether the tree took it.
 * @status ACTIVE
 *
 * WHY A SIBLING. The landing stage is already about a thousand lines and has no
 * room for eleven more dials. The lead's stage hook routes the keys of
 * `WATER_SCENE_DIALS` into a `waterScene` payload and evaluates
 * `stageWaterSceneDialsInPage` right after the stage's own function; this
 * module imports nothing from the stage and the stage imports nothing from it.
 *
 * TWO TREES. The job that uses these dials runs the repaired water engine (TIP)
 * and the tree before it (MAIN). A dial whose property does not exist on the
 * tree under test reads `applied: false`, reason `"<property> is not a property
 * here"`, and never throws: that is how a BEFORE arm answers for a feature it
 * does not have. Only `logarithmicDepthBuffer` and
 * `globeDepthTestAgainstTerrain` block a cell (`WATER_SCENE_NON_BLOCKING` is
 * every other dial, though MAIN has several of them too: see the table below).
 * A page that runs with one of these dials not applied is NOT RUN for every
 * water proof verdict (lib/landing-water-proof-verdicts.mjs), never judged.
 *
 * APPLY ORDER. The page applies the dials in `WATER_SCENE_DIALS` order whatever
 * the rig's key order: `waterDisableCollision` goes before
 * `waterDiveDepthMeters`, because the collision setter zeroes the dive depth
 * whenever collision with the water is switched back on (see below), and the
 * ocean dials read back the primitive that an earlier `waterOceanEnabled`
 * dial of the landing stage built.
 *
 * ENGINE PROPERTIES EACH DIAL TOUCHES (TIP = the working tree of this lane,
 * MAIN = the base commit; line numbers under `packages/engine/Source/`).
 *
 *   logarithmicDepthBuffer
 *     scene.logarithmicDepthBuffer     TIP Scene/Scene.js:3053-3063   MAIN Scene/Scene.js:3007-3017
 *       The setter ANDs the value with `context.fragmentDepth`, so a context
 *       without fragment depth reads false whatever was asked; the entry then
 *       says so. scene.context.fragmentDepth is read for the reason only.
 *   globeDepthTestAgainstTerrain
 *     globe.depthTestAgainstTerrain    TIP Scene/Globe.js:620         MAIN Scene/Globe.js:618
 *   (every water dial below)
 *     globe.water                      TIP Scene/Globe.js:734-739     MAIN Scene/Globe.js:732-737
 *       The public accessor creates the facade on first read.
 *     globe.water.ocean                TIP Scene/GlobeWater.js:480-485  MAIN Scene/GlobeWater.js:482-487
 *       Created on first read.
 *     ocean.primitive                  TIP Scene/GlobeWaterOcean.js:166  MAIN Scene/GlobeWaterOcean.js:145
 *       Present once `ocean.enabled` is true (the setter, TIP
 *       Scene/GlobeWaterOcean.js:110-158, MAIN :96-137, builds one
 *       OceanSurfacePrimitive and adds it to scene.primitives).
 *   waterOceanVerticalDatum
 *     ocean.verticalDatum              TIP Scene/GlobeWaterOcean.js:326-337  MAIN :303-314
 *     primitive._verticalDatum         TIP Scene/OceanSurfacePrimitive.js:204  MAIN :178
 *   waterTideEnabled
 *     ocean.tideEnabled                TIP Scene/GlobeWaterOcean.js:348-358  MAIN :325-335
 *     primitive._tideEnabled           TIP Scene/OceanSurfacePrimitive.js:205  MAIN :179
 *   waterOceanSpectrumModel            (TIP ONLY: MAIN's ocean facade has no spectrumModel)
 *     ocean.spectrumModel              TIP Scene/GlobeWaterOcean.js:689-702
 *       The setter silently ignores any value but "jonswap" and "phillips"
 *       (Scene/OceanTideAtlasHelper.js:57-59), so the read-back is the only
 *       proof a value was taken.
 *     primitive._spectrumModel         TIP Scene/OceanSpectrumProperties.js:33
 *   waterOceanCascadeLengths           (TIP ONLY: MAIN's ocean facade has no cascadeLengths)
 *     ocean.cascadeLengths             TIP Scene/GlobeWaterOcean.js:711-724
 *       Normalised to a frozen three-element array (the first three of an
 *       array or typed array of at least three), or ignored when those are
 *       not finite numbers above zero (Scene/OceanTideAtlasHelper.js:61-82);
 *       this module's domain is the narrower exactly-three-numbers one, so a
 *       value it lets through is a value the engine takes. The primitive's own
 *       setter (Scene/OceanSpectrumProperties.js:93-100) also sets
 *       `_patchLength` to the first length.
 *     primitive._cascadeLengths        TIP Scene/OceanSpectrumProperties.js:21
 *   waterDisableCollision
 *     water.disableWaterCollision      TIP Scene/GlobeWater.js:1020-1029  MAIN :1022-1031
 *       The setter zeroes the dive depth when the value is not true, i.e. when
 *       collision with the water is switched on (false here means collision on).
 *   waterDiveDepthMeters
 *     water.diveDepthMeters            TIP Scene/GlobeWater.js:1080-1088  MAIN :1082-1090
 *       Read as `applied: false` while collision is on (the property
 *       `disableWaterCollision` is not true): the value is still assigned and
 *       the entry reports what the facade reads.
 *   waterSubmersibleLight
 *     water.submersibleLightEnabled    TIP Scene/GlobeWater.js:872-878    MAIN :883-889
 *     water.submersibleLightIntensity  TIP Scene/GlobeWater.js:885-893    MAIN :896-904
 *   waterNearSurfaceTransparency
 *     water.nearSurfaceTransparency    TIP Scene/GlobeWater.js:1051-1059  MAIN :1053-1061
 *   waterVesselWakeEmitters
 *     water.clearVesselWakeEmitters()  TIP Scene/GlobeWater.js:1009-1011  MAIN :1011-1013
 *     water.addVesselWakeEmitter(e)    TIP Scene/GlobeWater.js:985-1004   MAIN :987-1006
 *     water.vesselWakeEmitters         TIP Scene/GlobeWater.js:965        MAIN :968
 *     water.vesselWakeEnabled          TIP Scene/GlobeWater.js:926        MAIN :936
 *       Adding an emitter turns the wake on; clearing does not turn it off.
 *       WHICH EAST (emitters). The dial passes each emitter's fields through
 *       untouched. The FFT ocean reads `x, y` (metres) and `vx, vy` (metres
 *       per second) along the east and north axes of its anchor's PATCH
 *       frame, which is true east / north only when the anchor is established
 *       and turns from them by the meridian convergence at each carried
 *       rebase (Scene/GlobeWater.js:953-960; `transportAnchorEast`,
 *       Scene/OceanSurfacePrimitive.js:509-535); an emitter given as
 *       `longitudeRadians, latitudeRadians` has `vx, vy` along true east /
 *       north there. The read-back compares stored numbers with requested
 *       numbers and no direction, and no kit verdict compares an emitter's
 *       direction with a geographic one.
 *
 * COMPARISON. A value that is an array or a plain object is compared element
 * by element, never with `Object.is`: the cascade lengths come back as a
 * different (frozen) array than the one requested.
 *
 * @module Tools/visual-regression/lib/water-scene-dials
 */

/** Where the page imports the Cesium namespace from (accepted for the stage's payload shape; these dials need only the live viewer). */
export const WATER_SCENE_MODULE_URL = "/Build/CesiumUnminified/index.js";

/** The dials in the order the page applies them. */
export const WATER_SCENE_DIALS = Object.freeze([
  "logarithmicDepthBuffer",
  "globeDepthTestAgainstTerrain",
  "waterOceanVerticalDatum",
  "waterTideEnabled",
  "waterOceanSpectrumModel",
  "waterOceanCascadeLengths",
  "waterDisableCollision",
  "waterDiveDepthMeters",
  "waterSubmersibleLight",
  "waterNearSurfaceTransparency",
  "waterVesselWakeEmitters",
]);

/**
 * The dials that do not stop a page when they did not apply: every dial but
 * the two that block a cell. A proof verdict still reads such a page as NOT RUN.
 */
export const WATER_SCENE_NON_BLOCKING = Object.freeze(
  WATER_SCENE_DIALS.filter(
    (key) =>
      key !== "logarithmicDepthBuffer" &&
      key !== "globeDepthTestAgainstTerrain",
  ),
);

const VERTICAL_DATUMS = Object.freeze(["AUTO", "ELLIPSOID", "GEOID"]);
const SPECTRUM_MODELS = Object.freeze(["jonswap", "phillips"]);
const MAX_VESSEL_WAKE_EMITTERS = 8;
const EMITTER_FIELDS = Object.freeze([
  "x",
  "y",
  "vx",
  "vy",
  "lengthMeters",
  "longitudeRadians",
  "latitudeRadians",
]);

const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isPlainObject = (v) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return false;
  }
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/** The submersible lamp: a boolean, or an object of `enabled` and/or `intensity`. */
function isSubmersibleLight(v) {
  if (typeof v === "boolean") {
    return true;
  }
  if (!isPlainObject(v)) {
    return false;
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  return (
    keys.length > 0 &&
    keys.every((k) => k === "enabled" || k === "intensity") &&
    (v.enabled === undefined || typeof v.enabled === "boolean") &&
    (v.intensity === undefined ||
      (isFiniteNumber(v.intensity) && v.intensity >= 0))
  );
}

/** Vessel emitters: at most 8 plain objects whose present fields are finite numbers. */
function isEmitterList(v) {
  return (
    Array.isArray(v) &&
    v.length <= MAX_VESSEL_WAKE_EMITTERS &&
    v.every(
      (e) =>
        isPlainObject(e) &&
        Object.keys(e).every(
          (k) =>
            e[k] === undefined ||
            (EMITTER_FIELDS.includes(k) && isFiniteNumber(e[k])),
        ),
    )
  );
}

const DOMAINS = {
  logarithmicDepthBuffer: (v) => typeof v === "boolean",
  globeDepthTestAgainstTerrain: (v) => typeof v === "boolean",
  waterOceanVerticalDatum: (v) => VERTICAL_DATUMS.includes(v),
  waterTideEnabled: (v) => typeof v === "boolean",
  waterOceanSpectrumModel: (v) => SPECTRUM_MODELS.includes(v),
  waterOceanCascadeLengths: (v) =>
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => isFiniteNumber(n) && n > 0),
  waterDisableCollision: (v) => typeof v === "boolean",
  waterDiveDepthMeters: (v) => isFiniteNumber(v) && v >= 0 && v <= 11000,
  waterSubmersibleLight: isSubmersibleLight,
  waterNearSurfaceTransparency: (v) => isFiniteNumber(v) && v >= 0 && v <= 1,
  waterVesselWakeEmitters: isEmitterList,
};

/**
 * The dials of `dials` whose value is outside its domain, for the Node side to
 * refuse before a browser is involved. A key that is not one of
 * `WATER_SCENE_DIALS`, and a value of `undefined`, are not looked at.
 *
 * @param {Record<string, unknown>|null|undefined} dials A rig's dials.
 * @returns {string[]} One `key=<JSON of the value>` per bad value, in
 *   `WATER_SCENE_DIALS` order.
 */
export function waterSceneDialViolations(dials) {
  if (dials === null || dials === undefined) {
    return [];
  }
  if (typeof dials !== "object") {
    throw new TypeError("waterSceneDialViolations needs an object of dials");
  }
  const violations = [];
  for (const key of WATER_SCENE_DIALS) {
    const value = dials[key];
    if (value !== undefined && !DOMAINS[key](value)) {
      violations.push(`${key}=${JSON.stringify(value) ?? String(value)}`);
    }
  }
  return violations;
}

/**
 * Split a rig's dials into the ones this module applies and the others.
 *
 * @param {Record<string, unknown>|null|undefined} rigDials A rig's dials.
 * @returns {{own: Record<string, unknown>, rest: Record<string, unknown>}}
 *   `own` holds the `WATER_SCENE_DIALS` keys in that order; `rest` holds every
 *   other key in the rig's order.
 */
export function waterSceneDialsOf(rigDials) {
  const own = {};
  const rest = {};
  if (rigDials === null || rigDials === undefined) {
    return { own, rest };
  }
  for (const key of WATER_SCENE_DIALS) {
    if (rigDials[key] !== undefined) {
      own[key] = rigDials[key];
    }
  }
  for (const [key, value] of Object.entries(rigDials)) {
    if (!WATER_SCENE_DIALS.includes(key)) {
      rest[key] = value;
    }
  }
  return { own, rest };
}

/**
 * PAGE SIDE. Apply the water and scene dials to `globalThis.viewer` in
 * `WATER_SCENE_DIALS` order, reading each back. Self-contained (it is passed
 * to `page.evaluate`); it never throws: a dial that cannot be applied reads
 * `applied: false` with a reason.
 *
 * Entries carry `{requested, observed, applied, reason?}` plus
 * `primitiveDatum` (waterOceanVerticalDatum), `primitiveTideEnabled`
 * (waterTideEnabled), `primitiveModel` (waterOceanSpectrumModel) and
 * `primitiveCascadeLengths` (waterOceanCascadeLengths), each `undefined`
 * while no ocean primitive exists; `waterSubmersibleLight.observed` is
 * `{enabled, intensity}` and `waterVesselWakeEmitters.observed` is
 * `{count, enabled}`.
 *
 * @param {{moduleUrl?: string, dials: Record<string, unknown>}} payload
 *   `dials` holds the `own` half of {@link waterSceneDialsOf}; keys outside
 *   `WATER_SCENE_DIALS` are ignored.
 * @returns {Promise<{dials: Record<string, {requested: unknown, observed: unknown,
 *   applied: boolean, reason?: string}>, notApplied: string[]}>}
 */
export async function stageWaterSceneDialsInPage(payload) {
  const ORDER = [
    "logarithmicDepthBuffer",
    "globeDepthTestAgainstTerrain",
    "waterOceanVerticalDatum",
    "waterTideEnabled",
    "waterOceanSpectrumModel",
    "waterOceanCascadeLengths",
    "waterDisableCollision",
    "waterDiveDepthMeters",
    "waterSubmersibleLight",
    "waterNearSurfaceTransparency",
    "waterVesselWakeEmitters",
  ];
  const requested = (payload && payload.dials) || {};
  const out = {};

  const show = (v) => {
    try {
      const text = JSON.stringify(v);
      return text === undefined ? String(v) : text;
    } catch (error) {
      return String(v);
    }
  };
  const messageOf = (error) =>
    String(error && error.message ? error.message : error);
  const note = (key, want, observed, applied, reason) => {
    out[key] = { requested: want, observed, applied };
    if (reason !== undefined) {
      out[key].reason = reason;
    }
    return out[key];
  };
  // Arrays and plain objects compare element by element; the rest with Object.is.
  const sameValue = (a, b) => {
    if (Array.isArray(a) || Array.isArray(b)) {
      return (
        Array.isArray(a) &&
        Array.isArray(b) &&
        a.length === b.length &&
        a.every((item, i) => sameValue(item, b[i]))
      );
    }
    if (
      a !== null &&
      b !== null &&
      typeof a === "object" &&
      typeof b === "object"
    ) {
      const keys = Object.keys(a);
      return (
        keys.length === Object.keys(b).length &&
        keys.every((k) => k in b && sameValue(a[k], b[k]))
      );
    }
    return Object.is(a, b);
  };
  const has = (target, property) =>
    target !== null &&
    target !== undefined &&
    (typeof target === "object" || typeof target === "function") &&
    property in target;
  const plain = (v) => (v === null || v === undefined ? v : Array.from(v));
  // Assign when the property exists; the reason string when it cannot be.
  const put = (target, property, value) => {
    if (!has(target, property)) {
      return `${property} is not a property here`;
    }
    try {
      target[property] = value;
    } catch (error) {
      return `assignment threw: ${messageOf(error)}`;
    }
    return undefined;
  };
  const readOf = (target, property, read) => {
    if (!has(target, property)) {
      return undefined;
    }
    try {
      return read(target[property]);
    } catch (error) {
      return undefined;
    }
  };
  // Assign `value` to `target[property]` and read it back.
  const assign = (key, target, property, value, read = (v) => v) => {
    const reason = put(target, property, value);
    const observed = readOf(target, property, read);
    if (reason !== undefined) {
      return note(key, value, observed, false, reason);
    }
    const applied = sameValue(observed, value);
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
  const waterOf = () => (has(globe, "water") ? globe.water : undefined);
  const oceanOf = () => {
    const water = waterOf();
    return has(water, "ocean") ? water.ocean : undefined;
  };
  // A field of the ocean primitive must agree with the facade; it can only
  // turn an applied dial into a failed one.
  const checkPrimitive = (key, entryField, field, read) => {
    const ocean = oceanOf();
    const primitive = has(ocean, "primitive") ? ocean.primitive : undefined;
    const entry = out[key];
    if (primitive === undefined || primitive === null) {
      entry[entryField] = undefined;
      return;
    }
    const value = readOf(primitive, field, read);
    entry[entryField] = value;
    if (entry.applied && !sameValue(value, entry.requested)) {
      entry.applied = false;
      entry.reason = `the ocean primitive reads ${field} ${show(value)}, not ${show(entry.requested)}`;
    }
  };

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
          "scene.logarithmicDepthBuffer ANDs the value with context.fragmentDepth (Scene.js:3053-3063) and fragmentDepth is false here";
      }
    },
    globeDepthTestAgainstTerrain(value) {
      assign(
        "globeDepthTestAgainstTerrain",
        globe,
        "depthTestAgainstTerrain",
        value,
      );
    },
    waterOceanVerticalDatum(value) {
      assign("waterOceanVerticalDatum", oceanOf(), "verticalDatum", value);
      checkPrimitive(
        "waterOceanVerticalDatum",
        "primitiveDatum",
        "_verticalDatum",
        (v) => v,
      );
    },
    waterTideEnabled(value) {
      assign("waterTideEnabled", oceanOf(), "tideEnabled", value);
      checkPrimitive(
        "waterTideEnabled",
        "primitiveTideEnabled",
        "_tideEnabled",
        (v) => v,
      );
    },
    waterOceanSpectrumModel(value) {
      assign("waterOceanSpectrumModel", oceanOf(), "spectrumModel", value);
      checkPrimitive(
        "waterOceanSpectrumModel",
        "primitiveModel",
        "_spectrumModel",
        (v) => v,
      );
    },
    waterOceanCascadeLengths(value) {
      assign(
        "waterOceanCascadeLengths",
        oceanOf(),
        "cascadeLengths",
        value,
        plain,
      );
      checkPrimitive(
        "waterOceanCascadeLengths",
        "primitiveCascadeLengths",
        "_cascadeLengths",
        plain,
      );
    },
    waterDisableCollision(value) {
      assign(
        "waterDisableCollision",
        waterOf(),
        "disableWaterCollision",
        value,
      );
    },
    waterDiveDepthMeters(value) {
      const water = waterOf();
      const entry = assign(
        "waterDiveDepthMeters",
        water,
        "diveDepthMeters",
        value,
      );
      const collisionOn =
        has(water, "disableWaterCollision") &&
        water.disableWaterCollision !== true;
      if (collisionOn) {
        entry.applied = false;
        entry.reason =
          "collision with the water is on, and the disableWaterCollision setter zeroes the dive depth when it is not true (GlobeWater.js:1024-1028); set waterDisableCollision true first";
      }
    },
    waterSubmersibleLight(value) {
      const water = waterOf();
      const fields = typeof value === "boolean" ? { enabled: value } : value;
      const properties = {
        enabled: "submersibleLightEnabled",
        intensity: "submersibleLightIntensity",
      };
      const reasons = [];
      for (const [field, want] of Object.entries(fields)) {
        if (want === undefined) {
          continue;
        }
        const reason = put(water, properties[field], want);
        if (reason !== undefined) {
          reasons.push(reason);
        }
      }
      const observed = {
        enabled: readOf(water, properties.enabled, (v) => v),
        intensity: readOf(water, properties.intensity, (v) => v),
      };
      for (const [field, want] of Object.entries(fields)) {
        if (
          want !== undefined &&
          reasons.length === 0 &&
          !sameValue(observed[field], want)
        ) {
          reasons.push(
            `${properties[field]} reads back ${show(observed[field])}`,
          );
        }
      }
      note(
        "waterSubmersibleLight",
        value,
        observed,
        reasons.length === 0,
        reasons.length === 0 ? undefined : reasons.join("; "),
      );
    },
    waterNearSurfaceTransparency(value) {
      assign(
        "waterNearSurfaceTransparency",
        waterOf(),
        "nearSurfaceTransparency",
        value,
      );
    },
    waterVesselWakeEmitters(value) {
      const water = waterOf();
      const reasons = [];
      for (const method of [
        "clearVesselWakeEmitters",
        "addVesselWakeEmitter",
      ]) {
        if (!has(water, method) || typeof water[method] !== "function") {
          reasons.push(`${method} is not a property here`);
        }
      }
      if (reasons.length === 0) {
        try {
          water.clearVesselWakeEmitters();
          for (const emitter of value) {
            water.addVesselWakeEmitter({ ...emitter });
          }
        } catch (error) {
          reasons.push(`emitter call threw: ${messageOf(error)}`);
        }
      }
      const stored = readOf(water, "vesselWakeEmitters", (v) => v);
      const observed = {
        count: stored ? stored.length : undefined,
        enabled: readOf(water, "vesselWakeEnabled", (v) => v),
      };
      if (reasons.length === 0) {
        if (observed.count !== value.length) {
          reasons.push(
            `${show(observed.count)} emitters stored, ${value.length} requested`,
          );
        } else if (value.length > 0 && observed.enabled !== true) {
          reasons.push("vesselWakeEnabled reads false after adding emitters");
        } else {
          value.forEach((emitter, i) => {
            for (const [field, want] of Object.entries(emitter)) {
              if (want !== undefined && !sameValue(stored[i][field], want)) {
                reasons.push(
                  `emitter ${i} ${field} reads back ${show(stored[i][field])}, not ${show(want)}`,
                );
              }
            }
          });
        }
      }
      note(
        "waterVesselWakeEmitters",
        value,
        observed,
        reasons.length === 0,
        reasons.length === 0 ? undefined : reasons.join("; "),
      );
    },
  };

  const keys = ORDER.filter((k) => requested[k] !== undefined);
  for (const key of keys) {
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
  return {
    dials: out,
    notApplied: Object.keys(out).filter((key) => out[key].applied !== true),
  };
}
