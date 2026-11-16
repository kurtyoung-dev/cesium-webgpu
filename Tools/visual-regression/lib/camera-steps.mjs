/**
 * Camera steps for a landing cell: place the camera at metre offsets east and
 * north of an origin (or drive it along a straight path), render widget frames
 * after each placement and census the FFT ocean on every one of them.
 * @purpose Camera-step piece for the landing probe: validates a `cameraSteps` dial (`cameraStepsViolations`), places the camera at an ENU offset of the origin with the height held at origin plus `up` (`pagePlaceCameraStep`), renders widget frames and records per frame whether the FFT ocean drew (`pageRenderFramesWithOceanCensus`: the frame-state flag, whether the ocean command is in the frame's command list, the ocean's fixed anchor and whether it moved), walks the poses or the drive with a capture per pose and an optional foam-field readback (`runCameraSteps`), and turns the census into a verdict (`cameraStepsCensusVerdict`); after each pose's last censused frame (and at a drive's first and last frames) it also records the ocean primitive's anchor, uv and phase offsets as `ocean`, the input of `lib/metrics/cascade-offset-continuity.mjs`; the offsets are metres along the origin's true east and north, and the ocean record carries the patch frame's own basis (`a0East`, `a0North`, `a0Up`).
 * @status ACTIVE
 *
 * THE STEP DATA. `rig.dials.cameraSteps` (the dial name is
 * {@link CAMERA_STEPS_DIAL}):
 *
 *     { mode: "poses" | "drive",
 *       origin?: {lon, lat, height, heading?, pitch?, roll?},  // degrees, metres, radians
 *       steps?: [{label, east?, north?, up?, heading?, pitch?, roll?}],
 *       drive?: {east?, north?, frames},
 *       settleFrames?: 30, capture?: true,
 *       readback?: {field: "foam", atLabels: [...]} }
 *
 * `origin` defaults to the rig's own camera (`rig.camera`, the same degrees
 * form the landing stage places). Offsets are metres in the east-north-up frame
 * at the origin's surface point: the origin's true east and north (see WHICH EAST).
 *
 * WHY THE HEIGHT IS RESET. The tangent plane of the ENU frame leaves the
 * ellipsoid by about d^2 / 2R (11 m at 12 km), so the point `M * (east, north,
 * 0)` read back as a cartographic carries that rise. The placement keeps the
 * cartographic longitude and latitude and sets the height to `origin.height +
 * up`, so a pose 12 km east is 80 m above the sea, not 91 m.
 *
 * WHICH EAST. The offsets are metres in the east-north-up frame of the ORIGIN's surface point, true east and true
 * north at the origin, held for every pose and for the drive (`pagePlaceCameraStep`: `Transforms.eastNorthUpToFixedFrame`
 * at the origin, then `M * (east, north, 0)`). The ocean's patch frame (`_a0East` / `_a0North`) is that same true
 * east-north-up at the first anchor, which the first awake frame places under the camera (Scene/OceanSurfacePrimitive.js
 * :576-584, :498-507), and at each carried rebase (every 4 * patchExtent = 12 km by default, :595-620) it is the outgoing
 * east carried into the new tangent plane by parallel transport (`transportAnchorEast`, :520-535), not the true east
 * of the new anchor: it turns away from true east by the meridian convergence, dLon * sin(lat) per rebase (7e-4 rad
 * after the first 12 km at (-140, 20)). A pose offset east of the origin is therefore the patch frame's east to second order
 * in the distance (a relative 3e-5 at 50 km), and no more than that: a step does not follow the patch's turn from true
 * east and a verdict must not expect it to. The camera's own heading, pitch and roll are set relative to the east-north-up
 * frame of the POSE's position (Scene/CameraHelpers.js:43-75, called from Camera.js:746-794), so the heading 0 of a pose
 * 12 km east of the origin looks along the true north of the pose, which is turned from the origin's north by the same
 * convergence: a nadir picture turns by that angle against the patch (about 0.4 px at the edge of a 1280 px frame at
 * (-140, 20) after 12 km), and no verdict of this piece reads that turn. Everything the record names as an anchor, a
 * basis or an offset is the primitive's own and is read from it; the east in the record is the patch frame
 * (`ocean.a0East`, `ocean.a0North`, `ocean.a0Up`), never the offset's.
 *
 * WHAT THE CENSUS READS (file:line at this tree). Every read is of a private field, never of a public accessor that
 * creates a facade (`globe.water` would build the water facade as a side effect):
 *   - `scene.frameState` (Scene.js:2531) and its `commandList`, emptied at the start of every frame
 *     (`Scene.updateFrameState`, Scene.js:3809).
 *   - `frameState.oceanFftActive`: declared FrameState.js:308, reset at Scene.js:3817, Globe.js:1574 and
 *     OceanSurfacePrimitive.js:557, set at OceanSurfacePrimitive.js:717-728 (true only when the feature renderer
 *     added a command this frame) and WebGPUOceanRenderer.ts:908. A tree without it (main's tip) reads `null`, and
 *     the verdict falls back to `oceanCommandListed`.
 *   - `scene.globe._water._ocean._primitive` (Globe.js:693 / :735-738; GlobeWater.js:428 / :482;
 *     GlobeWaterOcean.js:43, :152-155), its `_webgpuCache.command` (OceanSurfacePrimitive.js:220; created by
 *     WebGPUOceanRenderer.ts:514-520, pushed into `frameState.commandList` at WebGPUOceanRenderer.ts:909) and its
 *     fixed anchor `_a0` (OceanSurfacePrimitive.js:199, set at :498-507). The anchor is rebased when the camera is
 *     more than `4 * patchExtent` (`_patchExtent`, :139) from it (:595-620): `_a0` moves to the new subpoint
 *     and the frame is carried, so `anchorChanged` reads true at a rebase although the frame is not reset.
 *   - The ocean sleeps (no command, the flag false) while the camera is below -80 m or above 15 km of the sea
 *     (OceanSurfacePrimitive.js:342-343, :683-691).
 * A frame is a widget frame: `scene.initializeFrame()` then `scene.render()` (`lib/landing-page-frames.mjs`).
 *
 * THE OCEAN OFFSETS (`ocean`, read from the same private primitive after the last censused frame of a pose; a drive
 * records one at its first and one at its last frame). Every field is null where the primitive lacks it, and the whole
 * record is null when there is no primitive:
 *   - `uvOffset` [_uvOffsetX, _uvOffsetY]: OceanSurfacePrimitive.js:169-170 (init), :623-624 (set each frame; cascade
 *     0's, not wrapped).
 *   - `phaseOffset` [_phaseOffsetX, _phaseOffsetY]: :171-172 (init), :601-602 (the wrapped phase at a carried rebase).
 *   - `cascadeUvOffsets` / `cascadePhaseOffsets`: Float64Array(4) of cascade 1 east, north, cascade 2 east, north
 *     (:177-178; the phase is carried at :468-479, the sampled offset set every frame at :484-496, wrapped to
 *     [0, 1)); a tree without them reads null.
 *   - `patchLength` _patchLength: :137, then OceanSpectrumProperties.js:26 (`options.patchLength ?? _cascadeLengths[0]`).
 *   - `cascadeLengthsRaw` _cascadeLengths: OceanSpectrumProperties.js:21; absent on main's tip, so null there.
 *   - `anchor` _anchor: :165 (init), :622 (the subpoint), then the sea-level shift along `_a0Up` (:637-640).
 *   - `a0`, `a0East`, `a0North`, `a0Up` _a0 and its basis: :199-202 (init), :498-507 (the true basis), :520-535 (the
 *     transported east at a carried rebase). The basis is the PATCH frame (see WHICH EAST).
 *
 * WHAT NODE CANNOT PROVE. The spec runs the page functions in Node against a
 * fake scene that copies the rules above. That `frameState.commandList` still
 * holds the frame's commands after `scene.render()` returns on the real WebGPU
 * path is a premise only the browser job checks: if every row reads
 * null / false on a page that visibly draws the ocean, the census is void, and
 * the verdict reports `allFramesDark` so that reading is not mistaken for an
 * ocean that went to sleep. The placement's agreement with the engine's
 * `setView` on the real camera is likewise a browser reading.
 *
 * @module Tools/visual-regression/lib/camera-steps
 */

import {
  OCEAN_READBACK_FIELDS,
  readOceanDisplacement,
} from "./ocean-displacement-readback.mjs";

/** The dial a rig carries the step data under. */
export const CAMERA_STEPS_DIAL = "cameraSteps";

/** Where the page imports the Cesium namespace from. */
export const CAMERA_STEPS_MODULE_URL = "/Build/CesiumUnminified/index.js";

/** Frames settled after each pose when the dial names none. */
export const CAMERA_STEPS_DEFAULT_SETTLE_FRAMES = 30;

/** The most frames a drive may take. */
export const CAMERA_STEPS_MAX_DRIVE_FRAMES = 5000;

/** How many frame indices a census verdict lists. */
const FRAME_LIST_LIMIT = 10;

const isFiniteNumber = (value) =>
  typeof value === "number" && Number.isFinite(value);

/**
 * PURE. What is wrong with a `cameraSteps` dial; an empty array when nothing is.
 *
 * @param {unknown} spec The dial value.
 * @returns {string[]} One sentence per violation.
 */
export function cameraStepsViolations(spec) {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    return ["cameraSteps must be an object"];
  }
  const s = /** @type {Record<string, any>} */ (spec);
  const out = [];
  if (s.mode !== "poses" && s.mode !== "drive") {
    out.push(`mode must be "poses" or "drive", got ${String(s.mode)}`);
  }
  if (s.origin !== undefined) {
    if (s.origin === null || typeof s.origin !== "object") {
      out.push("origin must be an object");
    } else {
      for (const key of ["lon", "lat", "height"]) {
        if (!isFiniteNumber(s.origin[key])) {
          out.push(`origin.${key} must be a finite number`);
        }
      }
      for (const key of ["heading", "pitch", "roll"]) {
        if (s.origin[key] !== undefined && !isFiniteNumber(s.origin[key])) {
          out.push(`origin.${key} must be a finite number when given`);
        }
      }
    }
  }
  if (
    s.settleFrames !== undefined &&
    !(Number.isInteger(s.settleFrames) && s.settleFrames >= 0)
  ) {
    out.push("settleFrames must be an integer >= 0");
  }
  if (s.capture !== undefined && typeof s.capture !== "boolean") {
    out.push("capture must be a boolean");
  }
  const labels = new Set();
  if (s.mode === "poses") {
    if (!Array.isArray(s.steps) || s.steps.length === 0) {
      out.push("poses mode needs a non-empty steps array");
    } else {
      for (const [index, step] of s.steps.entries()) {
        if (step === null || typeof step !== "object") {
          out.push(`steps[${index}] must be an object`);
          continue;
        }
        if (typeof step.label !== "string" || step.label === "") {
          out.push(`steps[${index}].label must be a non-empty string`);
        } else if (labels.has(step.label)) {
          out.push(`steps[${index}].label "${step.label}" is not unique`);
        } else {
          labels.add(step.label);
        }
        for (const key of ["east", "north", "up", "heading", "pitch", "roll"]) {
          if (step[key] !== undefined && !isFiniteNumber(step[key])) {
            out.push(
              `steps[${index}].${key} must be a finite number when given`,
            );
          }
        }
      }
    }
    if (s.drive !== undefined) {
      out.push("poses mode takes no drive");
    }
  }
  if (s.mode === "drive") {
    const drive = s.drive;
    if (drive === null || typeof drive !== "object") {
      out.push("drive mode needs a drive object");
    } else {
      if (!(
        Number.isInteger(drive.frames) &&
        drive.frames > 0 &&
        drive.frames <= CAMERA_STEPS_MAX_DRIVE_FRAMES
      )) {
        out.push(
          `drive.frames must be a positive integer <= ${CAMERA_STEPS_MAX_DRIVE_FRAMES}`,
        );
      }
      for (const key of ["east", "north"]) {
        if (drive[key] !== undefined && !isFiniteNumber(drive[key])) {
          out.push(`drive.${key} must be a finite number when given`);
        }
      }
    }
    if (s.steps !== undefined) {
      out.push("drive mode takes no steps");
    }
    if (s.readback !== undefined) {
      out.push("readback applies to poses mode only");
    }
  }
  if (s.readback !== undefined && s.mode === "poses") {
    const readback = s.readback;
    if (readback === null || typeof readback !== "object") {
      out.push("readback must be an object");
    } else {
      if (!OCEAN_READBACK_FIELDS.includes(readback.field)) {
        out.push(
          `readback.field must be one of ${OCEAN_READBACK_FIELDS.join(", ")}`,
        );
      }
      if (!Array.isArray(readback.atLabels) || readback.atLabels.length === 0) {
        out.push("readback.atLabels must be a non-empty array of step labels");
      } else {
        for (const label of readback.atLabels) {
          if (!labels.has(label)) {
            out.push(`readback.atLabels names "${String(label)}", not a step`);
          }
        }
      }
    }
  }
  return out;
}

/**
 * PAGE SIDE. Place the camera at the ENU offset of the origin. Self-contained;
 * the Cesium namespace comes from `moduleUrl`. The point `M * (east, north, 0)`
 * (M the east-north-up frame at the origin's surface point) is turned into a
 * cartographic and given the height `origin.height + up`.
 *
 * @param {{moduleUrl: string,
 *   origin: {lon: number, lat: number, height: number},
 *   offset: {east: number, north: number, up: number},
 *   orientation: {heading: number, pitch: number, roll: number}}} args
 *   Origin longitude and latitude in degrees, heights in metres, orientation
 *   in radians.
 * @returns {Promise<{ok: boolean, observed?: {lon: number, lat: number,
 *   height: number}, reason?: string}>}
 */
export async function pagePlaceCameraStep({
  moduleUrl,
  origin,
  offset,
  orientation,
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const camera = viewer?.scene?.camera;
  if (!camera) {
    return { ok: false, reason: "the page has no viewer.scene.camera" };
  }
  let C;
  try {
    C = await import(moduleUrl);
  } catch (error) {
    return {
      ok: false,
      reason: `the Cesium module did not load: ${String(error && error.message ? error.message : error)}`,
    };
  }
  for (const name of [
    "Cartesian3",
    "Cartographic",
    "Transforms",
    "Matrix4",
    "Ellipsoid",
    "Math",
  ]) {
    if (!C[name]) {
      return { ok: false, reason: `the Cesium module has no ${name}` };
    }
  }
  const ellipsoid = C.Ellipsoid.default ?? C.Ellipsoid.WGS84;
  const surface = C.Cartesian3.fromDegrees(
    origin.lon,
    origin.lat,
    0,
    ellipsoid,
  );
  const enu = C.Transforms.eastNorthUpToFixedFrame(
    surface,
    ellipsoid,
    new C.Matrix4(),
  );
  const flat = C.Matrix4.multiplyByPoint(
    enu,
    new C.Cartesian3(offset.east, offset.north, 0),
    new C.Cartesian3(),
  );
  const carto = C.Cartographic.fromCartesian(flat, ellipsoid);
  if (!carto) {
    return {
      ok: false,
      reason: "the offset point has no cartographic position (at the centre)",
    };
  }
  const height = origin.height + offset.up;
  const destination = C.Cartesian3.fromRadians(
    carto.longitude,
    carto.latitude,
    height,
    ellipsoid,
  );
  camera.setView({
    destination,
    orientation: {
      heading: orientation.heading,
      pitch: orientation.pitch,
      roll: orientation.roll,
    },
  });
  const placed = C.Cartographic.fromCartesian(
    camera.positionWC ?? destination,
    ellipsoid,
  );
  if (!placed) {
    return {
      ok: false,
      reason: "the placed camera has no cartographic position",
    };
  }
  return {
    ok: true,
    observed: {
      lon: C.Math.toDegrees(placed.longitude),
      lat: C.Math.toDegrees(placed.latitude),
      height: placed.height,
    },
  };
}

/**
 * PAGE SIDE. Render `frames` widget frames at the frozen clock and, after
 * each, read the ocean census. Self-contained. The row is read straight after
 * `render()` and before the animation-frame wait.
 *
 * @param {{frames: number, previousA0?: number[]|null,
 *   readOcean?: boolean}} args `previousA0` is the last row's anchor from an
 *   earlier call (the first row's `anchorChanged` is compared against it).
 *   `readOcean` adds the `ocean` offsets, read after the last frame.
 * @returns {Promise<{ok: boolean, reason?: string, census: Array<{frame:
 *   number, oceanFftActive: boolean|null, oceanCommandListed: boolean|null,
 *   a0: number[]|null, anchorChanged: boolean|null}>, ocean?:
 *   object|null}>} `ocean` is `{uvOffset, phaseOffset, cascadeUvOffsets,
 *   cascadePhaseOffsets, patchLength, cascadeLengthsRaw, anchor, a0, a0East,
 *   a0North, a0Up}`, each member a plain array or number or null (the
 *   basis is the ocean patch's own frame, see the module header), and the
 *   whole record null when there is no primitive or the read failed.
 */
export async function pageRenderFramesWithOceanCensus({
  frames,
  previousA0 = null,
  readOcean = false,
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer?.scene;
  if (!scene) {
    return { ok: false, reason: "the page has no viewer.scene", census: [] };
  }
  const readOceanOffsets = (primitive) => {
    try {
      if (!primitive) {
        return null;
      }
      const pair = (a, b) =>
        typeof a === "number" &&
        Number.isFinite(a) &&
        typeof b === "number" &&
        Number.isFinite(b)
          ? [a, b]
          : null;
      const vec3 = (v) =>
        v &&
        Number.isFinite(v.x) &&
        Number.isFinite(v.y) &&
        Number.isFinite(v.z)
          ? [v.x, v.y, v.z]
          : null;
      const list = (values, length) => {
        if (
          values === undefined ||
          values === null ||
          typeof values !== "object" ||
          !Number.isFinite(values.length) ||
          (length !== null && values.length !== length)
        ) {
          return null;
        }
        const copy = Array.from(values);
        return copy.every((v) => typeof v === "number" && Number.isFinite(v))
          ? copy
          : null;
      };
      return {
        uvOffset: pair(primitive._uvOffsetX, primitive._uvOffsetY),
        phaseOffset: pair(primitive._phaseOffsetX, primitive._phaseOffsetY),
        cascadeUvOffsets: list(primitive._cascadeUvOffsets, 4),
        cascadePhaseOffsets: list(primitive._cascadePhaseOffsets, 4),
        patchLength: Number.isFinite(primitive._patchLength)
          ? primitive._patchLength
          : null,
        cascadeLengthsRaw: list(primitive._cascadeLengths, null),
        anchor: vec3(primitive._anchor),
        a0: vec3(primitive._a0),
        a0East: vec3(primitive._a0East),
        a0North: vec3(primitive._a0North),
        a0Up: vec3(primitive._a0Up),
      };
    } catch {
      return null;
    }
  };
  const census = [];
  let previous = Array.isArray(previousA0) ? previousA0 : null;
  for (let i = 0; i < frames; i++) {
    scene.initializeFrame();
    scene.render(viewer.clock.currentTime);
    const frameState = scene.frameState;
    const flag = frameState?.oceanFftActive;
    const primitive = scene.globe?._water?._ocean?._primitive;
    const command = primitive?._webgpuCache?.command;
    const list = frameState?.commandList;
    const anchor = primitive?._a0;
    const a0 =
      anchor &&
      Number.isFinite(anchor.x) &&
      Number.isFinite(anchor.y) &&
      Number.isFinite(anchor.z)
        ? [anchor.x, anchor.y, anchor.z]
        : null;
    census.push({
      frame: i,
      oceanFftActive: typeof flag === "boolean" ? flag : null,
      oceanCommandListed:
        command && Array.isArray(list) ? list.includes(command) : null,
      a0,
      anchorChanged:
        previous !== null && a0 !== null
          ? previous[0] !== a0[0] ||
            previous[1] !== a0[1] ||
            previous[2] !== a0[2]
          : null,
    });
    previous = a0;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  if (readOcean) {
    return {
      ok: true,
      census,
      ocean: readOceanOffsets(scene.globe?._water?._ocean?._primitive),
    };
  }
  return { ok: true, census };
}

/** The anchor of the last row of `census` that has one, or `null`. */
function lastAnchor(census) {
  return census.length > 0 ? census[census.length - 1].a0 : null;
}

/**
 * Walk the rig's `cameraSteps` dial.
 *
 * Poses mode places each step, renders `settleFrames` censused frames, then
 * (when the dial's `capture` is not false and `capture` is given) captures
 * `${base}-${label}` and, at the labels the dial's `readback` names, reads the
 * ocean field. Drive mode renders `drive.frames` frames, one placement and one
 * censused frame each, along a straight line from offset 0 to the drive's end,
 * capturing the first frame (`${base}-start`) and the last (`${base}-end`).
 * Each pose's record carries `ocean` (the primitive's offsets after the pose's
 * last frame); the drive's carries `ocean: {first, last}`.
 * A placement the page refuses is recorded with its reason and ends the walk.
 *
 * @param {object} args
 * @param {{evaluate: Function}} args.page
 * @param {{camera?: object, dials?: Record<string, any>}} args.rig
 * @param {(frames: number) => Promise<unknown>} [args.settle] The probe's own
 *   frame renderer; unused here, the censused frames replace it.
 * @param {(name: string) => Promise<unknown>} [args.capture]
 * @param {string} [args.base] Capture name prefix.
 * @param {(page: object, options: {frames: number, field: string}) =>
 *   Promise<unknown>} [args.readback] Defaults to `readOceanDisplacement`.
 * @param {string} [args.moduleUrl] Where the page imports Cesium from.
 * @returns {Promise<{cameraSteps: {mode: string, origin: object, steps:
 *   object[], drive?: object}}>}
 * @throws {TypeError} For a missing or invalid dial, or a missing origin.
 */
export async function runCameraSteps({
  page,
  rig,
  settle: _settle,
  capture,
  base = "camera-steps",
  readback = readOceanDisplacement,
  moduleUrl = CAMERA_STEPS_MODULE_URL,
}) {
  const spec = rig?.dials?.[CAMERA_STEPS_DIAL];
  const violations = cameraStepsViolations(spec);
  if (violations.length > 0) {
    throw new TypeError(`cameraSteps: ${violations.join("; ")}`);
  }
  const origin = spec.origin ?? rig.camera;
  for (const key of ["lon", "lat", "height"]) {
    if (!isFiniteNumber(origin?.[key])) {
      throw new TypeError(
        `cameraSteps: no origin.${key} (the dial names none and the rig camera has none)`,
      );
    }
  }
  const settleFrames = spec.settleFrames ?? CAMERA_STEPS_DEFAULT_SETTLE_FRAMES;
  const capturing = spec.capture !== false && typeof capture === "function";
  const baseOrientation = {
    heading: origin.heading ?? 0,
    pitch: origin.pitch ?? 0,
    roll: origin.roll ?? 0,
  };
  const place = (offset, orientation) =>
    page.evaluate(pagePlaceCameraStep, {
      moduleUrl,
      origin: { lon: origin.lon, lat: origin.lat, height: origin.height },
      offset,
      orientation,
    });
  const render = (frames, previousA0, readOcean = false) =>
    page.evaluate(pageRenderFramesWithOceanCensus, {
      frames,
      previousA0,
      readOcean,
    });
  const record = { mode: spec.mode, origin, steps: [] };

  if (spec.mode === "poses") {
    const readAt = new Set(spec.readback?.atLabels ?? []);
    let previousA0 = null;
    for (const step of spec.steps) {
      const offset = {
        east: step.east ?? 0,
        north: step.north ?? 0,
        up: step.up ?? 0,
      };
      const entry = { label: step.label, offset, placed: null, census: [] };
      record.steps.push(entry);
      entry.placed = await place(offset, {
        heading: step.heading ?? baseOrientation.heading,
        pitch: step.pitch ?? baseOrientation.pitch,
        roll: step.roll ?? baseOrientation.roll,
      });
      if (!entry.placed?.ok) {
        break;
      }
      const rendered = await render(settleFrames, previousA0, true);
      entry.census = rendered?.census ?? [];
      entry.ocean = rendered?.ocean ?? null;
      if (!rendered?.ok) {
        entry.renderReason = rendered?.reason ?? "the page returned no answer";
        break;
      }
      previousA0 = lastAnchor(entry.census) ?? previousA0;
      if (capturing) {
        entry.capture = await capture(`${base}-${step.label}`);
      }
      if (readAt.has(step.label)) {
        try {
          entry.readback = await readback(page, {
            frames: 0,
            field: spec.readback.field,
          });
        } catch (error) {
          entry.readback = {
            available: false,
            reason: `the readback threw: ${String(error && error.message ? error.message : error)}`,
          };
        }
      }
    }
    return { cameraSteps: record };
  }

  const { frames, east = 0, north = 0 } = spec.drive;
  const drive = {
    frames,
    east,
    north,
    census: [],
    ocean: { first: null, last: null },
  };
  record.drive = drive;
  let previousA0 = null;
  if (settleFrames > 0) {
    // Wake the ocean at the start of the path; these rows are not judged.
    const placed = await place({ east: 0, north: 0, up: 0 }, baseOrientation);
    if (!placed?.ok) {
      drive.failure = { frame: 0, reason: placed?.reason ?? "no answer" };
      return { cameraSteps: record };
    }
    const warm = await render(settleFrames, null);
    previousA0 = lastAnchor(warm?.census ?? []);
  }
  for (let i = 0; i < frames; i++) {
    const t = frames === 1 ? 0 : i / (frames - 1);
    const placed = await place(
      { east: east * t, north: north * t, up: 0 },
      baseOrientation,
    );
    if (!placed?.ok) {
      drive.failure = { frame: i, reason: placed?.reason ?? "no answer" };
      break;
    }
    const isFirst = i === 0;
    const isLast = i === frames - 1;
    const rendered = await render(1, previousA0, isFirst || isLast);
    const rows = rendered?.census ?? [];
    if (isFirst) {
      drive.ocean.first = rendered?.ocean ?? null;
    }
    if (isLast) {
      drive.ocean.last = rendered?.ocean ?? null;
    }
    for (const row of rows) {
      drive.census.push({ ...row, frame: i });
    }
    if (!rendered?.ok) {
      drive.failure = {
        frame: i,
        reason: rendered?.reason ?? "the page returned no answer",
      };
      break;
    }
    previousA0 = lastAnchor(rows) ?? previousA0;
    if (capturing && i === 0) {
      drive.captureStart = await capture(`${base}-start`);
    }
    if (capturing && i === frames - 1 && frames > 1) {
      drive.captureEnd = await capture(`${base}-end`);
    }
  }
  return { cameraSteps: record };
}

/**
 * PURE. The ocean census as a verdict: it passes when every censused frame has
 * `oceanFftActive === true`, or, where that field is `null` (a tree without
 * it), `oceanCommandListed === true`. A placement the page refused fails; no
 * censused frame at all is not run.
 *
 * @param {string} id
 * @param {{cameraSteps?: object}|object} record What `runCameraSteps`
 *   returned (or its `cameraSteps` member).
 * @returns {{id: string, pass: boolean, notRun?: boolean, reason?: string,
 *   framesCensused: number, framesWithoutOcean: number[],
 *   allFramesDark?: boolean}} `framesWithoutOcean` lists the first ten
 *   indices (into the censused frames in step order) that failed.
 */
export function cameraStepsCensusVerdict(id, record) {
  const body = record?.cameraSteps ?? record;
  const rows = [];
  let refusal = null;
  for (const step of body?.steps ?? []) {
    if (step.placed && step.placed.ok !== true && refusal === null) {
      refusal = `${step.label}: the placement was refused (${step.placed.reason ?? "no reason"})`;
    }
    if (step.renderReason && refusal === null) {
      refusal = `${step.label}: ${step.renderReason}`;
    }
    rows.push(...(step.census ?? []));
  }
  if (body?.drive) {
    if (body.drive.failure && refusal === null) {
      refusal = `drive frame ${body.drive.failure.frame}: ${body.drive.failure.reason}`;
    }
    rows.push(...(body.drive.census ?? []));
  }
  const framesCensused = rows.length;
  const failing = [];
  let failingCount = 0;
  let dark = 0;
  rows.forEach((row, index) => {
    const drew =
      row.oceanFftActive !== null && row.oceanFftActive !== undefined
        ? row.oceanFftActive === true
        : row.oceanCommandListed === true;
    if (row.oceanFftActive !== true && row.oceanCommandListed !== true) {
      dark += 1;
    }
    if (!drew) {
      failingCount += 1;
      if (failing.length < FRAME_LIST_LIMIT) {
        failing.push(index);
      }
    }
  });
  if (refusal !== null) {
    return {
      id,
      pass: false,
      reason: refusal,
      framesCensused,
      framesWithoutOcean: failing,
    };
  }
  if (framesCensused === 0) {
    return {
      id,
      pass: false,
      notRun: true,
      reason: "no frame was censused",
      framesCensused,
      framesWithoutOcean: [],
    };
  }
  const allFramesDark = dark === framesCensused;
  return {
    id,
    pass: failingCount === 0,
    ...(failingCount > 0
      ? {
          reason: allFramesDark
            ? `no censused frame shows the ocean (${framesCensused} of ${framesCensused}); if the page visibly draws it, the command list is not readable after render and the census is void`
            : `${failingCount} of ${framesCensused} censused frames show no ocean`,
        }
      : {}),
    framesCensused,
    framesWithoutOcean: failing,
    ...(allFramesDark ? { allFramesDark } : {}),
  };
}
