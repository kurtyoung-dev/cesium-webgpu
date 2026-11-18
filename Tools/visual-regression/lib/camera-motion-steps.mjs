/**
 * A camera step applied every frame: a constant yaw or a constant translation
 * per frame, from an origin pose, placed before each frame a frame sequence
 * renders.
 * @purpose Per-frame camera step piece for lib/frame-sequence-steps.mjs's `cameraMotion` field: validates the motion (`cameraMotionViolations`, refused in Node before a browser is involved), computes the pose of frame `index` from the origin as a pure function (`cameraMotionPose`: step n = index - fromFrame + 1, clamped to 0..frames, a yaw adding n x radiansPerFrame to the heading, a translation n x metresPerFrame along the origin's east, north and up), and places it on the page through lib/camera-steps.mjs's `pagePlaceCameraStep` (`placeCameraMotionPose`).
 * @status ACTIVE
 *
 * THE FIELD. `cameraMotion` on a `frameSequence` dial:
 *   {mode: "yaw" | "translate",
 *    fromFrame: integer >= 0 (the first frame of the sequence drawn displaced;
 *      every frame before it is drawn at the origin),
 *    frames: integer >= 1 (how many frames move; after the last one the
 *      camera holds the last pose),
 *    radiansPerFrame: finite, non-zero, |r| <= 0.05 (yaw only: the heading
 *      grows by r each frame, a rotation about the local vertical at a fixed
 *      position, so the camera does not translate),
 *    metresPerFrame: {east?, north?, up?} (translate only: finite, at least one
 *      non-zero, each |m| <= 10,000; offsets along the origin's east, north
 *      and up, the orientation held),
 *    origin?: {lon, lat, height, heading?, pitch?, roll?} (degrees, metres,
 *      radians; the rig's camera when absent)}.
 *
 * ONE POSE PER FRAME, FROM THE ORIGIN. Frame `index` is placed at step
 * n = clamp(index - fromFrame + 1, 0, frames) from the origin, never as an
 * increment on the previous frame, so a pose does not accumulate rounding and
 * two runs place the same camera on the same frame. Step 0 is the origin
 * itself, placed through the same function, so the frames before the motion
 * and the frames of it share one placement path.
 *
 * WHAT A YAW IS HERE. The heading of lib/camera-steps.mjs's placement is
 * relative to the east-north-up frame at the camera's position; with the
 * position fixed, a heading change is a rotation about the local vertical
 * through the camera, a pure rotation. With a pitch near 0 it pans the frame
 * sideways; at nadir it would turn the frame about its centre instead.
 *
 * @module Tools/visual-regression/lib/camera-motion-steps
 */

import { pagePlaceCameraStep } from "./camera-steps.mjs";

/** The field name on a `frameSequence` dial. */
export const CAMERA_MOTION_FIELD = "cameraMotion";

/** The two motions. */
export const CAMERA_MOTION_MODES = Object.freeze(["yaw", "translate"]);

/** The largest yaw per frame a motion may take, in radians. */
export const CAMERA_MOTION_MAX_RADIANS_PER_FRAME = 0.05;

/** The largest translation per frame along one axis, in metres. */
export const CAMERA_MOTION_MAX_METRES_PER_FRAME = 10_000;

/** Where the page imports the Cesium namespace from. */
export const CAMERA_MOTION_MODULE_URL = "/Build/CesiumUnminified/index.js";

const KEYS = Object.freeze([
  "mode",
  "fromFrame",
  "frames",
  "radiansPerFrame",
  "metresPerFrame",
  "origin",
]);
const AXES = Object.freeze(["east", "north", "up"]);

const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isPlainObject = (v) =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype ||
    Object.getPrototypeOf(v) === null);

/**
 * PURE. What is wrong with a `cameraMotion` field; an empty array when nothing
 * is.
 *
 * @param {unknown} spec The field's value.
 * @param {{maxFrames?: number}} [options] The sequence's frame count: the
 *   motion must end inside it.
 * @returns {string[]} One sentence per violation.
 */
export function cameraMotionViolations(spec, { maxFrames } = {}) {
  if (!isPlainObject(spec)) {
    return ["cameraMotion must be an object"];
  }
  const s = /** @type {Record<string, any>} */ (spec);
  const out = [];
  for (const key of Object.keys(s)) {
    if (!KEYS.includes(key)) {
      out.push(`cameraMotion.${key} is not a cameraMotion field`);
    }
  }
  if (!CAMERA_MOTION_MODES.includes(s.mode)) {
    out.push(
      `cameraMotion.mode must be one of ${CAMERA_MOTION_MODES.join(", ")}, got ${JSON.stringify(s.mode) ?? String(s.mode)}`,
    );
  }
  if (!isCount(s.fromFrame)) {
    out.push("cameraMotion.fromFrame must be an integer >= 0");
  }
  if (!(Number.isInteger(s.frames) && s.frames >= 1)) {
    out.push("cameraMotion.frames must be an integer >= 1");
  }
  if (
    Number.isInteger(maxFrames) &&
    isCount(s.fromFrame) &&
    Number.isInteger(s.frames) &&
    s.frames >= 1 &&
    s.fromFrame + s.frames > maxFrames
  ) {
    out.push(
      `cameraMotion ends at frame ${s.fromFrame + s.frames - 1}, not below maxFrames ${maxFrames}`,
    );
  }
  if (s.mode === "yaw") {
    if (
      !isFiniteNumber(s.radiansPerFrame) ||
      s.radiansPerFrame === 0 ||
      Math.abs(s.radiansPerFrame) > CAMERA_MOTION_MAX_RADIANS_PER_FRAME
    ) {
      out.push(
        `cameraMotion.radiansPerFrame must be a finite non-zero number with |r| <= ${CAMERA_MOTION_MAX_RADIANS_PER_FRAME}`,
      );
    }
    if (s.metresPerFrame !== undefined) {
      out.push("cameraMotion.metresPerFrame applies to mode translate only");
    }
  }
  if (s.mode === "translate") {
    const m = s.metresPerFrame;
    if (!isPlainObject(m)) {
      out.push(
        "cameraMotion.metresPerFrame must be an object of east, north, up",
      );
    } else {
      for (const key of Object.keys(m)) {
        if (!AXES.includes(key)) {
          out.push(`cameraMotion.metresPerFrame.${key} is not an axis`);
        }
      }
      let moving = false;
      for (const axis of AXES) {
        if (m[axis] === undefined) {
          continue;
        }
        if (
          !isFiniteNumber(m[axis]) ||
          Math.abs(m[axis]) > CAMERA_MOTION_MAX_METRES_PER_FRAME
        ) {
          out.push(
            `cameraMotion.metresPerFrame.${axis} must be a finite number with |m| <= ${CAMERA_MOTION_MAX_METRES_PER_FRAME}`,
          );
        } else if (m[axis] !== 0) {
          moving = true;
        }
      }
      if (!moving) {
        out.push("cameraMotion.metresPerFrame moves along no axis");
      }
    }
    if (s.radiansPerFrame !== undefined) {
      out.push("cameraMotion.radiansPerFrame applies to mode yaw only");
    }
  }
  if (s.origin !== undefined) {
    if (!isPlainObject(s.origin)) {
      out.push("cameraMotion.origin must be an object");
    } else {
      for (const key of ["lon", "lat", "height"]) {
        if (!isFiniteNumber(s.origin[key])) {
          out.push(`cameraMotion.origin.${key} must be a finite number`);
        }
      }
      for (const key of ["heading", "pitch", "roll"]) {
        if (s.origin[key] !== undefined && !isFiniteNumber(s.origin[key])) {
          out.push(
            `cameraMotion.origin.${key} must be a finite number when given`,
          );
        }
      }
    }
  }
  return out;
}

/**
 * PURE. The motion step of frame `index`: 0 before `fromFrame`, then 1, 2, ...
 * up to `frames`, where it stays.
 *
 * @param {{fromFrame: number, frames: number}} spec
 * @param {number} index
 * @returns {number}
 */
export function cameraMotionStep(spec, index) {
  return Math.min(spec.frames, Math.max(0, index - spec.fromFrame + 1));
}

/**
 * PURE. The pose of frame `index`: an ENU offset of the origin and an
 * orientation, the input of lib/camera-steps.mjs's `pagePlaceCameraStep`.
 *
 * @param {object} spec A valid `cameraMotion`.
 * @param {{lon: number, lat: number, height: number, heading?: number,
 *   pitch?: number, roll?: number}} origin
 * @param {number} index The sequence frame.
 * @returns {{step: number, origin: {lon: number, lat: number, height: number},
 *   offset: {east: number, north: number, up: number},
 *   orientation: {heading: number, pitch: number, roll: number}}}
 */
export function cameraMotionPose(spec, origin, index) {
  const step = cameraMotionStep(spec, index);
  const orientation = {
    heading: origin.heading ?? 0,
    pitch: origin.pitch ?? 0,
    roll: origin.roll ?? 0,
  };
  const offset = { east: 0, north: 0, up: 0 };
  if (spec.mode === "yaw") {
    orientation.heading += step * spec.radiansPerFrame;
  } else {
    for (const axis of AXES) {
      // Step 0 is the origin itself (a plain 0, never -0).
      offset[axis] = step === 0 ? 0 : step * (spec.metresPerFrame[axis] ?? 0);
    }
  }
  return {
    step,
    origin: { lon: origin.lon, lat: origin.lat, height: origin.height },
    offset,
    orientation,
  };
}

/**
 * NODE SIDE. Place the pose of frame `index` on the page.
 *
 * @param {object} input
 * @param {{evaluate: Function}} input.page
 * @param {object} input.spec A valid `cameraMotion`.
 * @param {{camera?: object}} input.rig The staged rig (its camera is the
 *   origin when the spec names none).
 * @param {number} input.index
 * @param {string} [input.moduleUrl]
 * @returns {Promise<{step: number, ok: boolean, reason?: string,
 *   heading: number, offset: object}>}
 */
export async function placeCameraMotionPose({
  page,
  spec,
  rig,
  index,
  moduleUrl = CAMERA_MOTION_MODULE_URL,
}) {
  const origin = spec.origin ?? rig?.camera ?? null;
  if (
    origin === null ||
    !isFiniteNumber(origin.lon) ||
    !isFiniteNumber(origin.lat) ||
    !isFiniteNumber(origin.height)
  ) {
    return {
      step: cameraMotionStep(spec, index),
      ok: false,
      reason:
        "cameraMotion has no origin (the field names none and the rig camera has no lon, lat, height)",
      heading: Number.NaN,
      offset: { east: 0, north: 0, up: 0 },
    };
  }
  const pose = cameraMotionPose(spec, origin, index);
  const placed = await page.evaluate(pagePlaceCameraStep, {
    moduleUrl,
    origin: pose.origin,
    offset: pose.offset,
    orientation: pose.orientation,
  });
  return {
    step: pose.step,
    ok: placed?.ok === true,
    ...(placed?.ok === true
      ? {}
      : { reason: placed?.reason ?? "the page returned no answer" }),
    heading: pose.orientation.heading,
    offset: pose.offset,
  };
}
