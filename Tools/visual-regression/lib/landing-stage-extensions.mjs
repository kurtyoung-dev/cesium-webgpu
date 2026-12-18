/**
 * The landing stage's extensions for the water proof cells: the water and
 * scene dials of `lib/water-scene-dials.mjs`, the synthetic terrain of
 * `lib/synthetic-terrain-provider.mjs` and the frame-sequence stage dials of
 * `lib/frame-sequence-dials.mjs`, split out of a rig in Node and applied
 * around the stage's own page function.
 * @purpose Stage-extension piece for lib/landing-cell-stage.mjs: splits a rig's dials into the stage's own and the extension dials (the water and scene dials, the frame-sequence stage dials, and an object-valued synthetic `terrain`), returns their refusals for the stage's `rig-dial-unsupported` (and the `frameSequence` step dial's, which stays with the stage's own), builds the JSON-safe extension payload (the synthetic terrain baked against the rig camera), installs the synthetic terrain in the page BEFORE the stage applies its dials and the camera, applies the water and scene dials AFTER the stage (so the ocean primitive `waterOceanEnabled` creates exists) and the frame-sequence stage dials after them, then a rig's `polylines` (lib/landing-polyline-dial.mjs), its `flatQuads` (lib/landing-quad-dial.mjs), its model, tileset, cumulus and classification subjects awaited until ready and in the frame (lib/landing-subject-dials.mjs) and its TAA dials and scene quality preset (lib/taa-dials.mjs), the engine switch dials of lib/landing-switch-dials.mjs right after the water and scene dials (each read back from the engine), and merges every extension read-back into the stage's `dials` / `notApplied`.
 * @status ACTIVE
 *
 * WHY A SIBLING. `lib/landing-cell-stage.mjs` sits at 989 lines, its dial
 * vocabulary already in lib/landing-stage-contract.mjs; the stage calls the
 * three functions here and nothing else of the two modules.
 *
 * ORDER IN THE PAGE. The synthetic terrain is installed first: the stage's own
 * `terrain` dial no longer sees an object (it is pulled out here), so the stage
 * never replaces the provider, and the camera the stage places last stands over
 * the synthetic surface. The water and scene dials are applied after the stage
 * and before the stage's optional pending-pipeline wait renders any frame, so
 * the first rendered frame already carries the datum, the spectrum and the dive.
 *
 * BOTH TREES. Each page function reads back `applied: false` with a reason where
 * a tree lacks the property; nothing here throws on a page answer. Which
 * extension dials block a cell is the probe's rule
 * (`WATER_SCENE_NON_BLOCKING` are answers, the scene dials and the terrain block).
 *
 * @module Tools/visual-regression/lib/landing-stage-extensions
 */

import {
  FRAME_SEQUENCE_STAGE_DIALS,
  frameSequenceDialViolations,
  pageApplySequenceDials,
} from "./frame-sequence-dials.mjs";
import {
  FRAME_SEQUENCE_DIAL,
  frameSequenceViolations,
} from "./frame-sequence-steps.mjs";
import {
  WATER_SCENE_DIALS,
  stageWaterSceneDialsInPage,
  waterSceneDialViolations,
} from "./water-scene-dials.mjs";
import {
  isSyntheticTerrainSpec,
  pageInstallSyntheticTerrain,
  syntheticTerrainPayload,
  syntheticTerrainViolations,
} from "./synthetic-terrain-provider.mjs";
import {
  TAA_STAGE_DIALS,
  pageApplyTaaDials,
  taaDialViolations,
} from "./taa-dials.mjs";
import {
  POLYLINE_DIAL,
  applyPolylineDial,
  polylineDialViolations,
} from "./landing-polyline-dial.mjs";
import {
  QUAD_DIAL,
  applyQuadDial,
  quadDialViolations,
} from "./landing-quad-dial.mjs";
import {
  SUBJECT_DIALS,
  applySubjectDials,
  subjectDialViolations,
  subjectPayload,
} from "./landing-subject-dials.mjs";
import {
  HORIZON3_STAGE_DIALS,
  horizon3DialViolations,
  pageApplyHorizon3Dials,
} from "./horizon3-stage-dials.mjs";
import {
  SWITCH_DIAL_NAMES,
  applySwitchDials,
  switchDialPayload,
  switchDialViolations,
} from "./landing-switch-dials.mjs";

/**
 * Split a rig's dials into the stage's own and the extension dials. Pure.
 *
 * @param {object} rig A rig record.
 * @returns {{own: object, waterScene: object, terrain: object|null,
 *   violations: string[]}} `own` is every dial the stage applies itself.
 */
export function splitExtensionDials(rig) {
  const own = {};
  const waterScene = {};
  const sequence = {};
  const taa = {};
  const horizon3 = {};
  const switches = {};
  let polylines = null;
  let flatQuads = null;
  let terrain = null;
  const subjectDials = {};
  for (const [key, value] of Object.entries(rig?.dials ?? {})) {
    if (SUBJECT_DIALS.includes(key)) {
      subjectDials[key] = value;
    } else if (WATER_SCENE_DIALS.includes(key)) {
      waterScene[key] = value;
    } else if (FRAME_SEQUENCE_STAGE_DIALS.includes(key)) {
      sequence[key] = value;
    } else if (TAA_STAGE_DIALS.includes(key)) {
      taa[key] = value;
    } else if (HORIZON3_STAGE_DIALS.includes(key)) {
      horizon3[key] = value;
    } else if (SWITCH_DIAL_NAMES.includes(key)) {
      switches[key] = value;
    } else if (key === POLYLINE_DIAL) {
      polylines = value;
    } else if (key === QUAD_DIAL) {
      flatQuads = value;
    } else if (key === "terrain" && isSyntheticTerrainSpec(value)) {
      terrain = value;
    } else {
      own[key] = value;
    }
  }
  // The frame-sequence step dial stays with the stage's own (a step dial the
  // stage passes over) and is checked here, before a browser is involved.
  const sequenceStep = rig?.dials?.[FRAME_SEQUENCE_DIAL];
  const violations = [
    ...waterSceneDialViolations(waterScene),
    ...frameSequenceDialViolations(sequence, {
      allowed: FRAME_SEQUENCE_STAGE_DIALS,
    }),
    ...(sequenceStep === undefined
      ? []
      : frameSequenceViolations(sequenceStep).map(
          (reason) => `${FRAME_SEQUENCE_DIAL} (${reason})`,
        )),
    ...(terrain === null
      ? []
      : syntheticTerrainViolations(terrain).map(
          (reason) => `terrain (${reason})`,
        )),
    ...taaDialViolations(taa, { rigId: rig?.id, rigDials: rig?.dials }),
    ...horizon3DialViolations(horizon3),
    ...switchDialViolations(switches),
    ...(polylines === null ? [] : polylineDialViolations(polylines)),
    ...(flatQuads === null ? [] : quadDialViolations(flatQuads)),
    ...subjectDialViolations(subjectDials, rig),
  ];
  return {
    own,
    waterScene,
    sequence,
    taa,
    horizon3,
    switches,
    polylines,
    flatQuads,
    subjects: subjectPayload(subjectDials, rig),
    terrain,
    violations,
  };
}

/**
 * The JSON-safe extension payload the page functions take. Node only (the
 * geoid sea reads the bundled grid). Call only after `violations` is empty.
 *
 * @param {{waterScene: object, terrain: object|null}} split
 * @param {{lon: number, lat: number}|null} camera The staged camera.
 * @returns {{waterScene?: object, syntheticTerrain?: object|null}} Empty for
 *   a rig with no extension dial.
 */
export function extensionPayload(split, camera) {
  const sequence = split.sequence ?? {};
  const taa = split.taa ?? {};
  const horizon3 = split.horizon3 ?? {};
  const sequenceDials = {
    ...(Object.keys(sequence).length === 0
      ? {}
      : { sequenceDials: { ...sequence } }),
    // The polylines, the flat quads and the TAA dials
    // (lib/landing-polyline-dial.mjs, lib/landing-quad-dial.mjs,
    // lib/taa-dials.mjs), only when a rig declares them.
    ...(split.polylines === null || split.polylines === undefined
      ? {}
      : { polylines: split.polylines }),
    ...(split.flatQuads === null || split.flatQuads === undefined
      ? {}
      : { flatQuads: split.flatQuads }),
    // The model, tileset, cumulus and classification subjects
    // (lib/landing-subject-dials.mjs), only when a rig declares one.
    ...(split.subjects === null || split.subjects === undefined
      ? {}
      : { subjects: split.subjects }),
    ...(Object.keys(taa).length === 0 ? {} : { taaDials: { ...taa } }),
    ...(Object.keys(horizon3).length === 0
      ? {}
      : { horizon3Dials: { ...horizon3 } }),
    // The engine switch dials (lib/landing-switch-dials.mjs), only when a rig
    // or a switch cell's page declares one.
    ...(Object.keys(split.switches ?? {}).length === 0
      ? {}
      : { switchDials: switchDialPayload(split.switches) }),
  };
  // A rig without extension dials keeps the stage payload it always had.
  if (Object.keys(split.waterScene).length === 0 && split.terrain === null) {
    return sequenceDials;
  }
  return {
    waterScene: { ...split.waterScene },
    syntheticTerrain:
      split.terrain === null
        ? null
        : syntheticTerrainPayload(split.terrain, { camera }),
    ...sequenceDials,
  };
}

/**
 * Merge extension read-backs into the stage's answer, in place.
 *
 * @param {{dials: object, notApplied: string[]}} staged
 * @param {Record<string, {applied: boolean}>} entries
 */
function mergeEntries(staged, entries) {
  for (const [key, entry] of Object.entries(entries ?? {})) {
    staged.dials[key] = entry;
    if (entry?.applied !== true && !staged.notApplied.includes(key)) {
      staged.notApplied.push(key);
    }
  }
}

/**
 * NODE SIDE. Install the synthetic terrain, if the payload names one, before
 * the stage runs. Returns the page's record or null.
 *
 * @param {{evaluate: Function}} page
 * @param {{moduleUrl: string, syntheticTerrain?: object|null}} payload
 * @returns {Promise<object|null>}
 */
export async function installBeforeStage(page, payload) {
  if (!payload?.syntheticTerrain) {
    return null;
  }
  return page.evaluate(pageInstallSyntheticTerrain, {
    moduleUrl: payload.moduleUrl,
    terrain: payload.syntheticTerrain,
  });
}

/**
 * NODE SIDE. After the stage: record the terrain entry as the `terrain` dial
 * and apply the water and scene dials, merging both into `staged`.
 *
 * @param {{evaluate: Function}} page
 * @param {{moduleUrl: string, waterScene?: object}} payload
 * @param {{dials: object, notApplied: string[]}} staged
 * @param {object|null} terrainEntry {@link installBeforeStage}'s answer.
 * @returns {Promise<object>} `staged`.
 */
export async function applyAfterStage(page, payload, staged, terrainEntry) {
  if (terrainEntry !== null && terrainEntry !== undefined) {
    mergeEntries(staged, { terrain: terrainEntry });
    staged.syntheticTerrain = {
      bakedAt: payload.syntheticTerrain?.bakedAt ?? null,
      provider: terrainEntry.provider ?? null,
    };
  }
  if (payload?.waterScene && Object.keys(payload.waterScene).length > 0) {
    const answer = await page.evaluate(stageWaterSceneDialsInPage, {
      moduleUrl: payload.moduleUrl,
      dials: payload.waterScene,
    });
    mergeEntries(staged, answer?.dials ?? {});
  }
  // The engine switch dials (lib/landing-switch-dials.mjs), after the water
  // dials (the ocean primitive exists) and before anything renders a frame:
  // an after-stage dial is set here, a before-first-frame one was set by its
  // init script; both are read back from the engine.
  if (Array.isArray(payload?.switchDials) && payload.switchDials.length > 0) {
    const answer = await applySwitchDials(page, {
      moduleUrl: payload.moduleUrl,
      dials: payload.switchDials,
    });
    mergeEntries(staged, answer?.dials ?? {});
  }
  // The frame-sequence stage dials (lib/frame-sequence-dials.mjs), after the
  // water dials: the debug views, the translucency and the wireframes.
  if (payload?.sequenceDials && Object.keys(payload.sequenceDials).length > 0) {
    const answer = await page.evaluate(pageApplySequenceDials, {
      dials: payload.sequenceDials,
    });
    mergeEntries(staged, answer?.dials ?? {});
  }
  // The rig's polylines and flat quads, then the TAA dials (the
  // negative-control dial may draw the frame that creates the TAA effect, with
  // the polylines and the quads in it).
  if (Array.isArray(payload?.polylines)) {
    const entry = await applyPolylineDial(page, {
      moduleUrl: payload.moduleUrl,
      polylines: payload.polylines,
    });
    mergeEntries(staged, { [POLYLINE_DIAL]: entry });
  }
  if (Array.isArray(payload?.flatQuads)) {
    const entry = await applyQuadDial(page, {
      moduleUrl: payload.moduleUrl,
      flatQuads: payload.flatQuads,
    });
    mergeEntries(staged, { [QUAD_DIAL]: entry });
  }
  // The subjects are awaited here, before the stage's pending-pipeline wait,
  // so the wait covers the pipelines they request.
  if (payload?.subjects) {
    const answer = await applySubjectDials(page, {
      moduleUrl: payload.moduleUrl,
      subjects: payload.subjects,
    });
    mergeEntries(staged, answer?.dials ?? {});
    staged.subjectFrames = answer?.frames ?? null;
  }
  if (payload?.taaDials && Object.keys(payload.taaDials).length > 0) {
    const answer = await page.evaluate(pageApplyTaaDials, {
      dials: payload.taaDials,
    });
    mergeEntries(staged, answer?.dials ?? {});
  }
  if (payload?.horizon3Dials && Object.keys(payload.horizon3Dials).length > 0) {
    const answer = await page.evaluate(pageApplyHorizon3Dials, {
      moduleUrl: payload.moduleUrl,
      dials: payload.horizon3Dials,
    });
    mergeEntries(staged, answer?.dials ?? {});
  }
  return staged;
}
