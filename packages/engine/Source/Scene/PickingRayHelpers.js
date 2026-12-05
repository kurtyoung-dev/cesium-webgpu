import ApproximateTerrainHeights from "../Core/ApproximateTerrainHeights.js";
import Cartesian3 from "../Core/Cartesian3.js";
import Cartographic from "../Core/Cartographic.js";
import defined from "../Core/defined.js";
import Ray from "../Core/Ray.js";
import {
  drillPickFromRayHelper,
  pickFromRay,
  pickFromRayAsync,
} from "./PickingRayDrillPick.js";
import {
  launchMostDetailedRayPick,
  offscreenDefaultWidth,
  updateMostDetailedRayPick,
} from "./PickingRayIntersection.js";

const scratchSurfacePosition = new Cartesian3();
const scratchSurfaceNormal = new Cartesian3();
const scratchSurfaceRay = new Ray();
const scratchCartographic = new Cartographic();

// ---- Promise deferral ----

function deferPromiseUntilPostRender(scene, promise) {
  return new Promise((resolve, reject) => {
    promise
      .then(function (result) {
        const removeCallback = scene.postRender.addEventListener(function () {
          removeCallback();
          resolve(result);
        });
        scene.requestRender();
      })
      .catch(function (error) {
        reject(error);
      });
  });
}

// ---- Height sampling ----

function getRayForSampleHeight(scene, cartographic) {
  const ellipsoid = scene.ellipsoid;
  const height = ApproximateTerrainHeights._defaultMaxTerrainHeight;
  const surfaceNormal = ellipsoid.geodeticSurfaceNormalCartographic(
    cartographic,
    scratchSurfaceNormal,
  );
  const surfacePosition = Cartographic.toCartesian(
    cartographic,
    ellipsoid,
    scratchSurfacePosition,
  );
  const surfaceRay = scratchSurfaceRay;
  surfaceRay.origin = surfacePosition;
  surfaceRay.direction = surfaceNormal;
  const ray = new Ray();
  Ray.getPoint(surfaceRay, height, ray.origin);
  Cartesian3.negate(surfaceNormal, ray.direction);
  return ray;
}

function getRayForClampToHeight(scene, cartesian) {
  const ellipsoid = scene.ellipsoid;
  const cartographic = Cartographic.fromCartesian(
    cartesian,
    ellipsoid,
    scratchCartographic,
  );
  return getRayForSampleHeight(scene, cartographic);
}

function getHeightFromCartesian(scene, cartesian) {
  const ellipsoid = scene.ellipsoid;
  const cartographic = Cartographic.fromCartesian(
    cartesian,
    ellipsoid,
    scratchCartographic,
  );
  return cartographic.height;
}

function sampleHeightMostDetailed(
  picking,
  scene,
  cartographic,
  objectsToExclude,
  width,
) {
  const ray = getRayForSampleHeight(scene, cartographic);
  return launchMostDetailedRayPick(
    picking,
    scene,
    ray,
    objectsToExclude,
    width,
    function () {
      // Where the offscreen ray depth can only be read back after the frame is
      // submitted, take the asynchronous chain: this query returns a promise,
      // so unlike the synchronous `Scene.sampleHeight` it can wait. A
      // synchronous pick here returns `undefined` for every point in the batch,
      // which the caller then writes into its own array as a hole.
      if (!scene.context.supportsSynchronousReadback) {
        return pickFromRayAsync(
          picking,
          scene,
          ray,
          objectsToExclude,
          width,
          true,
          true,
        ).then(function (pickResult) {
          return defined(pickResult)
            ? getHeightFromCartesian(scene, pickResult.position)
            : undefined;
        });
      }
      const pickResult = pickFromRay(
        picking,
        scene,
        ray,
        objectsToExclude,
        width,
        true,
        true,
      );
      if (defined(pickResult)) {
        return getHeightFromCartesian(scene, pickResult.position);
      }
    },
  );
}

function clampToHeightMostDetailed(
  picking,
  scene,
  cartesian,
  objectsToExclude,
  width,
) {
  const ray = getRayForClampToHeight(scene, cartesian);
  return launchMostDetailedRayPick(
    picking,
    scene,
    ray,
    objectsToExclude,
    width,
    function () {
      // See the note in sampleHeightMostDetailed: a synchronous pick recovers
      // no depth where the readback is asynchronous, and the caller's
      // documented contract then replaces each of its own Cartesians with a
      // hole.
      if (!scene.context.supportsSynchronousReadback) {
        return pickFromRayAsync(
          picking,
          scene,
          ray,
          objectsToExclude,
          width,
          true,
          true,
        ).then(function (pickResult) {
          // A fresh instance, never a caller-owned object — the batch around
          // this one is still in flight.
          return defined(pickResult)
            ? Cartesian3.clone(pickResult.position)
            : undefined;
        });
      }
      const pickResult = pickFromRay(
        picking,
        scene,
        ray,
        objectsToExclude,
        width,
        true,
        true,
      );
      if (defined(pickResult)) {
        // A fresh instance, never a caller-owned object: the batch that drives
        // this is still running its other picks, and `pickResult.position` is
        // owned by the pick machinery.
        return Cartesian3.clone(pickResult.position);
      }
    },
  );
}

export {
  offscreenDefaultWidth,
  updateMostDetailedRayPick,
  pickFromRay,
  pickFromRayAsync,
  drillPickFromRayHelper,
  deferPromiseUntilPostRender,
  launchMostDetailedRayPick,
  getRayForSampleHeight,
  getRayForClampToHeight,
  getHeightFromCartesian,
  sampleHeightMostDetailed,
  clampToHeightMostDetailed,
};

// Namespace default export for build system barrel compatibility
const PickingRayHelpers = {
  offscreenDefaultWidth,
  updateMostDetailedRayPick,
  pickFromRay,
  pickFromRayAsync,
  drillPickFromRayHelper,
  deferPromiseUntilPostRender,
  launchMostDetailedRayPick,
  getRayForSampleHeight,
  getRayForClampToHeight,
  getHeightFromCartesian,
  sampleHeightMostDetailed,
  clampToHeightMostDetailed,
};
export default PickingRayHelpers;
