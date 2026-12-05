/**
 * The height queries of {@link Picking}: sampleHeight, clampToHeight and their
 * most-detailed forms. Each takes the Picking instance first; Picking's methods
 * of the same names delegate here.
 *
 * @private
 */
import Cartesian2 from "../Core/Cartesian2.js";
import Cartesian3 from "../Core/Cartesian3.js";
import Cartographic from "../Core/Cartographic.js";
import Check from "../Core/Check.js";
import defined from "../Core/defined.js";
import DeveloperError from "../Core/DeveloperError.js";
import SceneMode from "./SceneMode.js";
import SceneTransforms from "./SceneTransforms.js";
import {
  clampToHeightMostDetailed,
  deferPromiseUntilPostRender,
  getHeightFromCartesian,
  getRayForClampToHeight,
  getRayForSampleHeight,
  offscreenDefaultWidth,
  pickFromRay,
  pickFromRayAsync,
  sampleHeightMostDetailed,
} from "./PickingRayHelpers.js";

// Scratch values for projecting and reconstructing the live-view height surface.
const scratchReconstructHeightCartographic = new Cartographic();
const scratchReconstructHeightAnchor = new Cartesian3();
const scratchReconstructHeightWindow = new Cartesian2();

const scratchExcludingQueryCartographic = new Cartographic();
const scratchExcludingQueryRayCartographic = new Cartographic();

function pickingSampleHeight(
  picking,
  scene,
  position,
  objectsToExclude,
  width,
) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("position", position);
  if (scene.mode !== SceneMode.SCENE3D) {
    throw new DeveloperError("sampleHeight is only supported in 3D mode.");
  }
  if (!scene.sampleHeightSupported) {
    throw new DeveloperError(
      "sampleHeight requires depth texture support. Check sampleHeightSupported.",
    );
  }
  //>>includeEnd('debug');

  // On contexts without synchronous readback, the offscreen view's PickDepth
  // instances do not receive the packed depth texture, and the shared
  // texture is encoded for the live camera rather than the offscreen one.
  // Project the target into the live view and sample its main-scene depth.
  // This samples the camera ray rather than the geodetic-normal ray, so
  // oblique views can drift. A cold depth query returns undefined and arms
  // its bounded asynchronous readback.
  if (!scene.context.supportsSynchronousReadback) {
    // Exclusions and a non-default width need the offscreen ray WebGL uses;
    // see serveExcludingHeightQuery.
    if (isExcludingHeightQuery(objectsToExclude, width)) {
      const excludingSurface = serveExcludingHeightQuery(
        picking,
        scene,
        position,
        objectsToExclude,
        width,
      );
      return defined(excludingSurface)
        ? getHeightFromCartesian(scene, excludingSurface)
        : undefined;
    }
    const surface = picking._reconstructHeightSurfaceWebGPU(scene, position);
    if (defined(surface)) {
      return getHeightFromCartesian(scene, surface);
    }
    return undefined;
  }

  const ray = getRayForSampleHeight(scene, position);
  const pickResult = pickFromRay(
    picking,
    scene,
    ray,
    objectsToExclude,
    width,
    true,
    false,
  );
  if (defined(pickResult)) {
    return getHeightFromCartesian(scene, pickResult.position);
  }
}

function pickingClampToHeight(
  picking,
  scene,
  cartesian,
  objectsToExclude,
  width,
  result,
) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("cartesian", cartesian);
  if (scene.mode !== SceneMode.SCENE3D) {
    throw new DeveloperError("clampToHeight is only supported in 3D mode.");
  }
  if (!scene.clampToHeightSupported) {
    throw new DeveloperError(
      "clampToHeight requires depth texture support. Check clampToHeightSupported.",
    );
  }
  //>>includeEnd('debug');

  // Reuse the live-view depth described in sampleHeight and return the
  // reconstructed surface directly. Because that surface lies on the camera
  // ray through the projected target, oblique views may not preserve the
  // requested longitude and latitude.
  if (!scene.context.supportsSynchronousReadback) {
    // Exclusions and a non-default width need the offscreen ray WebGL uses;
    // see serveExcludingHeightQuery.
    if (isExcludingHeightQuery(objectsToExclude, width)) {
      const cartographic = Cartographic.fromCartesian(
        cartesian,
        scene.ellipsoid,
        scratchExcludingQueryCartographic,
      );
      if (!defined(cartographic)) {
        return undefined;
      }
      const excludingSurface = serveExcludingHeightQuery(
        picking,
        scene,
        cartographic,
        objectsToExclude,
        width,
      );
      return defined(excludingSurface)
        ? Cartesian3.clone(excludingSurface, result)
        : undefined;
    }
    const surface = picking._reconstructHeightSurfaceWebGPU(scene, cartesian);
    if (defined(surface)) {
      return Cartesian3.clone(surface, result);
    }
    return undefined;
  }

  const ray = getRayForClampToHeight(scene, cartesian);
  const pickResult = pickFromRay(
    picking,
    scene,
    ray,
    objectsToExclude,
    width,
    true,
    false,
  );
  if (defined(pickResult)) {
    return Cartesian3.clone(pickResult.position, result);
  }
}

/**
 * Implements the live-view surface lookup used by sampleHeight and
 * clampToHeight on contexts without synchronous readback.
 *
 * Projects a world or cartographic target into the live camera and
 * reconstructs the rendered surface under that pixel through
 * {@link Picking#pickPositionWorldCoordinates}. The target must project
 * inside the canvas. The result lies on the camera ray through the projected
 * pixel, not on the target's geodetic-normal ray, so oblique views can drift.
 *
 * A bounded previously completed depth value may be used. Returns
 * <code>undefined</code> when the target is off-screen or behind the camera,
 * or when the depth readback is cold; the cold query arms that readback.
 *
 * @param {Picking} picking
 * @param {Scene} scene
 * @param {Cartographic|Cartesian3} target Cartographic (sampleHeight) or
 *   Cartesian3 (clampToHeight) position to look up the surface beneath.
 * @returns {Cartesian3|undefined} The reconstructed surface position, or
 *   undefined.
 * @private
 */
function reconstructHeightSurfaceWebGPU(picking, scene, target) {
  // Normalize to a world-space Cartesian3 anchor on the ellipsoid surface.
  const ellipsoid = scene.ellipsoid;
  let anchor;
  if (target instanceof Cartographic) {
    // sampleHeight passes a Cartographic; ignore its (often unknown) height
    // and anchor on the ellipsoid surface so the projection is stable.
    const carto = Cartographic.clone(
      target,
      scratchReconstructHeightCartographic,
    );
    carto.height = 0.0;
    anchor = Cartographic.toCartesian(
      carto,
      ellipsoid,
      scratchReconstructHeightAnchor,
    );
  } else {
    anchor = Cartesian3.clone(target, scratchReconstructHeightAnchor);
  }

  const windowPosition = SceneTransforms.worldToWindowCoordinates(
    scene,
    anchor,
    scratchReconstructHeightWindow,
  );
  if (!defined(windowPosition)) {
    // Behind the camera / near the ellipsoid center — no on-screen pixel.
    return undefined;
  }
  // Reject positions outside the canvas: pickPosition would read an
  // unrelated edge pixel and return a misleading surface.
  if (
    windowPosition.x < 0 ||
    windowPosition.y < 0 ||
    windowPosition.x > scene.canvas.clientWidth ||
    windowPosition.y > scene.canvas.clientHeight
  ) {
    return undefined;
  }

  return picking.pickPositionWorldCoordinates(scene, windowPosition);
}

function pickingSampleHeightMostDetailed(
  picking,
  scene,
  positions,
  objectsToExclude,
  width,
) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("positions", positions);
  if (scene.mode !== SceneMode.SCENE3D) {
    throw new DeveloperError(
      "sampleHeightMostDetailed is only supported in 3D mode.",
    );
  }
  if (!scene.sampleHeightSupported) {
    throw new DeveloperError(
      "sampleHeightMostDetailed requires depth texture support. Check sampleHeightSupported.",
    );
  }
  //>>includeEnd('debug');
  objectsToExclude = defined(objectsToExclude)
    ? objectsToExclude.slice()
    : objectsToExclude;
  const length = positions.length;
  const promises = new Array(length);
  for (let i = 0; i < length; ++i) {
    promises[i] = sampleHeightMostDetailed(
      picking,
      scene,
      positions[i],
      objectsToExclude,
      width,
    );
  }
  return deferPromiseUntilPostRender(
    scene,
    Promise.all(promises).then(function (heights) {
      const length = heights.length;
      const sampled = new Set();
      for (let i = 0; i < length; ++i) {
        const position = positions[i];
        const height = heights[i];
        // A shared object keeps a defined height through later failures, while the last defined slot wins.
        if (!defined(height) && sampled.has(position)) {
          continue;
        }
        position.height = height;
        if (defined(height)) {
          sampled.add(position);
        }
      }
      return positions;
    }),
  );
}

function pickingClampToHeightMostDetailed(
  picking,
  scene,
  cartesians,
  objectsToExclude,
  width,
) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("cartesians", cartesians);
  if (scene.mode !== SceneMode.SCENE3D) {
    throw new DeveloperError(
      "clampToHeightMostDetailed is only supported in 3D mode.",
    );
  }
  if (!scene.clampToHeightSupported) {
    throw new DeveloperError(
      "clampToHeightMostDetailed requires depth texture support. Check clampToHeightSupported.",
    );
  }
  //>>includeEnd('debug');
  objectsToExclude = defined(objectsToExclude)
    ? objectsToExclude.slice()
    : objectsToExclude;
  const length = cartesians.length;
  const promises = new Array(length);
  for (let i = 0; i < length; ++i) {
    // No result out-parameter. Handing the pick the caller's own array
    // element would write that object while the rest of the batch is still in
    // flight, and two entries holding one object would overwrite each other.
    promises[i] = clampToHeightMostDetailed(
      picking,
      scene,
      cartesians[i],
      objectsToExclude,
      width,
    );
  }
  return deferPromiseUntilPostRender(
    scene,
    Promise.all(promises).then(function (clampedCartesians) {
      const length = clampedCartesians.length;
      // Every write to a caller-owned object happens here, once all the picks
      // have settled. Each input object backs at most one output, so entries
      // that share an object still get independent results while entries with
      // their own object are still clamped in place.
      const reused = new Set();
      for (let i = 0; i < length; ++i) {
        const clamped = clampedCartesians[i];
        const original = cartesians[i];
        if (!defined(clamped)) {
          cartesians[i] = undefined;
        } else if (defined(original) && !reused.has(original)) {
          reused.add(original);
          cartesians[i] = Cartesian3.clone(clamped, original);
        } else {
          cartesians[i] = clamped;
        }
      }
      return cartesians;
    }),
  );
}

// ---- Excluding height queries without synchronous readback ----
//
// WebGL answers a height query that excludes objects, or that sets a width,
// with a synchronous offscreen render along the geodetic normal (pickFromRay).
// Without synchronous readback that render's depth is read back a frame or
// more later, so the query launches the same offscreen ray through
// pickFromRayAsync and returns undefined while it is cold. A later call that
// asks the identical question (the same longitude and latitude, the same
// width, and the same excluded objects, compared member by member rather than
// by array identity) is served the completed answer while it is at most
// HEIGHT_QUERY_MAX_AGE_FRAMES rendered frames old, counted from the frame that
// launched it. Each call also launches a refresh, at most one per frame and
// HEIGHT_QUERY_MAX_IN_FLIGHT per question, so a query repeated every frame
// keeps an answer within the age cap.

/** Rendered frames a completed answer may be served for, from its launch. */
const HEIGHT_QUERY_MAX_AGE_FRAMES = 2;
/** Offscreen rays one question may have in flight at once. */
const HEIGHT_QUERY_MAX_IN_FLIGHT = 2;
/** Questions kept per Picking; the least recently asked idle one is dropped. */
const HEIGHT_QUERY_MAX_ENTRIES = 64;
/** Rendered frames after its last call that an idle question is dropped. */
const HEIGHT_QUERY_RETIRE_FRAMES = 60;

/**
 * Whether a height query needs the offscreen ray: it excludes objects, or its
 * width differs from the offscreen ray's default.
 *
 * @param {object[]|undefined} objectsToExclude
 * @param {number|undefined} width
 * @returns {boolean}
 * @private
 */
function isExcludingHeightQuery(objectsToExclude, width) {
  return (
    (defined(objectsToExclude) && objectsToExclude.length > 0) ||
    (defined(width) && width !== offscreenDefaultWidth)
  );
}

/**
 * Whether two exclusion lists hold the same objects, in any order.
 *
 * @param {object[]} a
 * @param {object[]} b
 * @returns {boolean}
 * @private
 */
function haveSameMembers(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; ++i) {
    if (!b.includes(a[i]) || !a.includes(b[i])) {
      return false;
    }
  }
  return true;
}

/**
 * Drops the questions nobody has asked for HEIGHT_QUERY_RETIRE_FRAMES frames,
 * then, past HEIGHT_QUERY_MAX_ENTRIES, the least recently asked idle ones. A
 * question with a ray in flight stays until the ray lands.
 *
 * @private
 */
function retireHeightQueries(entries, frameNumber) {
  for (let i = entries.length - 1; i >= 0; --i) {
    const entry = entries[i];
    const idle = frameNumber - entry.lastAskedFrame;
    if (
      entry.inFlight === 0 &&
      (idle > HEIGHT_QUERY_RETIRE_FRAMES || idle < 0)
    ) {
      entries.splice(i, 1);
    }
  }
  while (entries.length > HEIGHT_QUERY_MAX_ENTRIES) {
    let oldest = -1;
    for (let i = 0; i < entries.length; ++i) {
      if (
        entries[i].inFlight === 0 &&
        (oldest < 0 ||
          entries[i].lastAskedFrame < entries[oldest].lastAskedFrame)
      ) {
        oldest = i;
      }
    }
    if (oldest < 0) {
      return;
    }
    entries.splice(oldest, 1);
  }
}

/**
 * Launches one offscreen ray for a question and records its answer, stamped
 * with the frame that launched it, when it lands.
 *
 * @private
 */
function launchHeightQuery(picking, scene, entry, frameNumber) {
  entry.inFlight++;
  entry.lastLaunchFrame = frameNumber;
  const ray = getRayForSampleHeight(
    scene,
    Cartographic.fromRadians(
      entry.longitude,
      entry.latitude,
      0.0,
      scratchExcludingQueryRayCartographic,
    ),
  );
  pickFromRayAsync(
    picking,
    scene,
    ray,
    entry.objectsToExclude,
    entry.width,
    true,
    false,
  ).then(
    function (pickResult) {
      entry.inFlight--;
      // A ray that lands after a later-launched one keeps the later answer.
      if (defined(entry.answerFrame) && entry.answerFrame > frameNumber) {
        return;
      }
      entry.answerFrame = frameNumber;
      entry.position = defined(pickResult)
        ? Cartesian3.clone(pickResult.position, entry.position)
        : undefined;
    },
    function () {
      entry.inFlight--;
    },
  );
}

/**
 * Answers a height query that excludes objects or sets a width, on a context
 * without synchronous readback, from the offscreen ray WebGL uses.
 *
 * Returns the surface position the identical question's latest completed ray
 * found, when that ray was launched at most HEIGHT_QUERY_MAX_AGE_FRAMES
 * rendered frames ago; otherwise undefined. Launches a refresh either way. The
 * returned Cartesian3 belongs to the question's record: the caller copies it.
 *
 * @param {Picking} picking
 * @param {Scene} scene
 * @param {Cartographic} cartographic Where to sample; its height is ignored.
 * @param {object[]|undefined} objectsToExclude
 * @param {number|undefined} width
 * @returns {Cartesian3|undefined}
 * @private
 */
function serveExcludingHeightQuery(
  picking,
  scene,
  cartographic,
  objectsToExclude,
  width,
) {
  const frameNumber = scene.frameState.frameNumber;
  const members = defined(objectsToExclude) ? objectsToExclude : [];
  const queryWidth = width ?? offscreenDefaultWidth;
  if (!defined(picking._excludingHeightQueries)) {
    picking._excludingHeightQueries = [];
  }
  const entries = picking._excludingHeightQueries;
  retireHeightQueries(entries, frameNumber);

  let entry = entries.find(
    (candidate) =>
      candidate.longitude === cartographic.longitude &&
      candidate.latitude === cartographic.latitude &&
      candidate.width === queryWidth &&
      haveSameMembers(candidate.objectsToExclude, members),
  );
  if (!defined(entry)) {
    entry = {
      longitude: cartographic.longitude,
      latitude: cartographic.latitude,
      width: queryWidth,
      // A copy: the caller may change its own array after the call.
      objectsToExclude: members.slice(),
      inFlight: 0,
      lastLaunchFrame: undefined,
      lastAskedFrame: frameNumber,
      answerFrame: undefined,
      position: undefined,
    };
    entries.push(entry);
    retireHeightQueries(entries, frameNumber);
  }
  entry.lastAskedFrame = frameNumber;

  if (
    entry.inFlight < HEIGHT_QUERY_MAX_IN_FLIGHT &&
    entry.lastLaunchFrame !== frameNumber
  ) {
    launchHeightQuery(picking, scene, entry, frameNumber);
  }

  if (!defined(entry.answerFrame)) {
    return undefined;
  }
  const age = frameNumber - entry.answerFrame;
  if (age < 0 || age > HEIGHT_QUERY_MAX_AGE_FRAMES) {
    return undefined;
  }
  return entry.position;
}

export {
  pickingClampToHeight,
  pickingClampToHeightMostDetailed,
  pickingSampleHeight,
  pickingSampleHeightMostDetailed,
  reconstructHeightSurfaceWebGPU,
};

// Namespace default export for build system barrel compatibility
const PickingHeightQueries = {
  pickingClampToHeight,
  pickingClampToHeightMostDetailed,
  pickingSampleHeight,
  pickingSampleHeightMostDetailed,
  reconstructHeightSurfaceWebGPU,
};
export default PickingHeightQueries;
