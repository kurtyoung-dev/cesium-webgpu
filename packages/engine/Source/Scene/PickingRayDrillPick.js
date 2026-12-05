import defined from "../Core/defined.js";
import ShowGeometryInstanceAttribute from "../Core/ShowGeometryInstanceAttribute.js";
import Cesium3DTileFeature from "./Cesium3DTileFeature.js";
import {
  getRayIntersection,
  getRayIntersectionAsync,
} from "./PickingRayIntersection.js";

// ---- Drill pick from ray ----

function addDrillPickedResults(
  pickedResults,
  limit,
  results,
  pickedPrimitives,
  pickedAttributes,
  pickedFeatures,
) {
  for (const pickedResult of pickedResults) {
    const object = pickedResult.object;
    const position = pickedResult.position;
    const exclude = pickedResult.exclude;

    if (defined(position) && !defined(object)) {
      results.push(pickedResult);
      return true;
    }

    if (!defined(object) || !defined(object.primitive)) {
      return true;
    }

    if (!exclude) {
      results.push(pickedResult);
      if (results.length >= limit) {
        return true;
      }
    }

    const primitive = object.primitive;
    let hasShowAttribute = false;

    if (typeof primitive.getGeometryInstanceAttributes === "function") {
      if (defined(object.id)) {
        const attributes = primitive.getGeometryInstanceAttributes(object.id);
        if (defined(attributes) && defined(attributes.show)) {
          hasShowAttribute = true;
          attributes.show = ShowGeometryInstanceAttribute.toValue(
            false,
            attributes.show,
          );
          pickedAttributes.push(attributes);
        }
      }
    }

    if (object instanceof Cesium3DTileFeature) {
      hasShowAttribute = true;
      object.show = false;
      pickedFeatures.push(object);
    }

    if (!hasShowAttribute) {
      primitive.show = false;
      pickedPrimitives.push(primitive);
    }
  }
}

function drillPickLoop(pickCallback, limit) {
  const results = [];
  const pickedPrimitives = [];
  const pickedAttributes = [];
  const pickedFeatures = [];
  if (!defined(limit)) {
    limit = Number.MAX_VALUE;
  }

  let pickedResults = pickCallback(limit);
  while (defined(pickedResults) && pickedResults.length > 0) {
    const complete = addDrillPickedResults(
      pickedResults,
      limit,
      results,
      pickedPrimitives,
      pickedAttributes,
      pickedFeatures,
    );
    if (complete) {
      break;
    }
    pickedResults = pickCallback(limit - results.length);
  }

  for (let i = 0; i < pickedPrimitives.length; ++i) {
    pickedPrimitives[i].show = true;
  }

  for (let i = 0; i < pickedAttributes.length; ++i) {
    const attributes = pickedAttributes[i];
    attributes.show = ShowGeometryInstanceAttribute.toValue(
      true,
      attributes.show,
    );
  }

  for (let i = 0; i < pickedFeatures.length; ++i) {
    pickedFeatures[i].show = true;
  }

  return results;
}

/**
 * Sets `show` on every primitive, instance attribute and feature a drill pick
 * has picked.
 * @private
 */
function setDrillPickedShow(
  show,
  pickedPrimitives,
  pickedAttributes,
  pickedFeatures,
) {
  for (let i = 0; i < pickedPrimitives.length; ++i) {
    pickedPrimitives[i].show = show;
  }

  for (let i = 0; i < pickedAttributes.length; ++i) {
    const attributes = pickedAttributes[i];
    attributes.show = ShowGeometryInstanceAttribute.toValue(
      show,
      attributes.show,
    );
  }

  for (let i = 0; i < pickedFeatures.length; ++i) {
    pickedFeatures[i].show = show;
  }
}

/**
 * {@link drillPickLoop} for a pick callback that returns a promise.
 *
 * The same `addDrillPickedResults` and the same hide-and-repick iteration,
 * awaiting each iteration instead of calling it synchronously. What the loop
 * has picked is hidden only while a pick renders: the callback receives
 * `{ hide, restore }` and calls them around its render, and the loop shows
 * every object again as soon as it has recorded it. An awaited pick spans at
 * least one readback, and a frame rendered meanwhile must still draw those
 * objects. Kept as a sibling rather than folded into `drillPickLoop` so the
 * synchronous loop every existing caller uses keeps its exact shape.
 *
 * @private
 */
async function drillPickLoopAsync(pickCallback, limit) {
  const results = [];
  const pickedPrimitives = [];
  const pickedAttributes = [];
  const pickedFeatures = [];
  if (!defined(limit)) {
    limit = Number.MAX_VALUE;
  }
  const pickedObjects = {
    hide() {
      setDrillPickedShow(
        false,
        pickedPrimitives,
        pickedAttributes,
        pickedFeatures,
      );
    },
    restore() {
      setDrillPickedShow(
        true,
        pickedPrimitives,
        pickedAttributes,
        pickedFeatures,
      );
    },
  };

  try {
    let pickedResults = await pickCallback(limit, pickedObjects);
    while (defined(pickedResults) && pickedResults.length > 0) {
      const complete = addDrillPickedResults(
        pickedResults,
        limit,
        results,
        pickedPrimitives,
        pickedAttributes,
        pickedFeatures,
      );
      pickedObjects.restore();
      if (complete) {
        break;
      }
      pickedResults = await pickCallback(limit - results.length, pickedObjects);
    }
  } finally {
    // A rejected pick must not leave primitives hidden for the rest of the
    // session.
    pickedObjects.restore();
  }

  return results;
}

function drillPickFromRayHelper(
  picking,
  scene,
  ray,
  limit,
  objectsToExclude,
  width,
  requirePosition,
  mostDetailed,
) {
  const pickCallback = function () {
    const pickResult = getRayIntersection(
      picking,
      scene,
      ray,
      objectsToExclude,
      width,
      requirePosition,
      mostDetailed,
    );
    return pickResult ? [pickResult] : undefined;
  };
  return drillPickLoop(pickCallback, limit);
}

/**
 * {@link drillPickFromRayHelper} over the asynchronous ray intersection.
 * @private
 */
function drillPickFromRayAsyncHelper(
  picking,
  scene,
  ray,
  limit,
  objectsToExclude,
  width,
  requirePosition,
  mostDetailed,
) {
  const pickCallback = async function (remaining, pickedObjects) {
    const pickResult = await getRayIntersectionAsync(
      picking,
      scene,
      ray,
      objectsToExclude,
      width,
      requirePosition,
      mostDetailed,
      pickedObjects,
    );
    return pickResult ? [pickResult] : undefined;
  };
  return drillPickLoopAsync(pickCallback, limit);
}

function pickFromRay(
  picking,
  scene,
  ray,
  objectsToExclude,
  width,
  requirePosition,
  mostDetailed,
) {
  const results = drillPickFromRayHelper(
    picking,
    scene,
    ray,
    1,
    objectsToExclude,
    width,
    requirePosition,
    mostDetailed,
  );
  if (results.length > 0) {
    return results[0];
  }
}

/**
 * {@link pickFromRay} for a backend whose offscreen ray depth is read back
 * asynchronously. The promise-returning `*MostDetailed` height queries reach
 * this, and so do the synchronous height queries that exclude objects or widen
 * the ray, which serve its completed result on a later call; the synchronous
 * `Scene.pickFromRay` cannot wait.
 * @private
 */
async function pickFromRayAsync(
  picking,
  scene,
  ray,
  objectsToExclude,
  width,
  requirePosition,
  mostDetailed,
) {
  const results = await drillPickFromRayAsyncHelper(
    picking,
    scene,
    ray,
    1,
    objectsToExclude,
    width,
    requirePosition,
    mostDetailed,
  );
  if (results.length > 0) {
    return results[0];
  }
  return undefined;
}

export { drillPickFromRayHelper, pickFromRay, pickFromRayAsync };

export default { drillPickFromRayHelper, pickFromRay, pickFromRayAsync };
