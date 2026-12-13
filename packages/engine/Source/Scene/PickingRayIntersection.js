import {
  BoundingRectangle,
  Cartesian3,
  ClipSpaceConvention,
  Color,
  defined,
  oneTimeWarning,
  Ray,
} from "@cesium/core";
import Cesium3DTilePass from "./Cesium3DTilePass.js";
import Cesium3DTilePassState from "./Cesium3DTilePassState.js";
import PrimitiveCollection from "./PrimitiveCollection.js";

const offscreenDefaultWidth = 0.1;

const mostDetailedPreloadTilesetPassState = new Cesium3DTilePassState({
  pass: Cesium3DTilePass.MOST_DETAILED_PRELOAD,
});

const mostDetailedPickTilesetPassState = new Cesium3DTilePassState({
  pass: Cesium3DTilePass.MOST_DETAILED_PICK,
});

const pickTilesetPassState = new Cesium3DTilePassState({
  pass: Cesium3DTilePass.PICK,
});

// ---- Scratch variables ----

const scratchRight = new Cartesian3();
const scratchUp = new Cartesian3();
const scratchRectangle = new BoundingRectangle(0.0, 0.0, 3.0, 3.0);

const scratchColorZero = new Color(0.0, 0.0, 0.0, 0.0);

// ---- MostDetailedRayPick ----

function MostDetailedRayPick(ray, width, tilesets) {
  this.ray = ray;
  this.width = width;
  this.tilesets = tilesets;
  this.ready = false;
  const pick = this;
  this.promise = new Promise((resolve) => {
    pick._completePick = () => {
      resolve();
    };
  });
}

// ---- Camera setup ----

function updateOffscreenCameraFromRay(picking, ray, width, camera) {
  const direction = ray.direction;
  const orthogonalAxis = Cartesian3.mostOrthogonalAxis(direction, scratchRight);
  const right = Cartesian3.cross(direction, orthogonalAxis, scratchRight);
  const up = Cartesian3.cross(direction, right, scratchUp);

  camera.position = ray.origin;
  camera.direction = direction;
  camera.up = up;
  camera.right = right;

  camera.frustum.width = width ?? offscreenDefaultWidth;
  return camera.frustum.computeCullingVolume(
    camera.positionWC,
    camera.directionWC,
    camera.upWC,
  );
}

// ---- Most detailed ray pick update ----

function updateMostDetailedRayPick(picking, scene, rayPick) {
  const frameState = scene.frameState;

  const { ray, width, tilesets } = rayPick;

  const camera = picking._pickOffscreenView.camera;
  const cullingVolume = updateOffscreenCameraFromRay(
    picking,
    ray,
    width,
    camera,
  );

  const tilesetPassState = mostDetailedPreloadTilesetPassState;
  tilesetPassState.camera = camera;
  tilesetPassState.cullingVolume = cullingVolume;

  let ready = true;
  const tilesetsLength = tilesets.length;
  for (let i = 0; i < tilesetsLength; ++i) {
    const tileset = tilesets[i];
    if (tileset.show && scene.primitives.contains(tileset)) {
      tileset.updateForPass(frameState, tilesetPassState);
      ready = ready && tilesetPassState.ready;
    }
  }

  if (ready) {
    rayPick._completePick();
  }

  return ready;
}

// ---- Tileset collection ----

function getTilesets(primitives, objectsToExclude, tilesets) {
  for (let i = 0; i < primitives.length; ++i) {
    const primitive = primitives.get(i);
    if (primitive.show) {
      if (defined(primitive.isCesium3DTileset)) {
        if (
          !defined(objectsToExclude) ||
          !objectsToExclude.includes(primitive)
        ) {
          tilesets.push(primitive);
        }
      } else if (primitive instanceof PrimitiveCollection) {
        getTilesets(primitive, objectsToExclude, tilesets);
      }
    }
  }
}

// ---- Launch most detailed ----

function launchMostDetailedRayPick(
  picking,
  scene,
  ray,
  objectsToExclude,
  width,
  callback,
) {
  const tilesets = [];
  getTilesets(scene.primitives, objectsToExclude, tilesets);
  if (tilesets.length === 0) {
    return Promise.resolve(callback());
  }

  const rayPick = new MostDetailedRayPick(ray, width, tilesets);
  picking._mostDetailedRayPicks.push(rayPick);
  return rayPick.promise.then(function () {
    return callback();
  });
}

// ---- Exclusion check ----

function isExcluded(object, objectsToExclude) {
  if (
    !defined(object) ||
    !defined(objectsToExclude) ||
    objectsToExclude.length === 0
  ) {
    return false;
  }
  return (
    objectsToExclude.includes(object) ||
    objectsToExclude.includes(object.primitive) ||
    objectsToExclude.includes(object.id)
  );
}

// ---- Ray intersection ----

/**
 * Recover the hit distance from the offscreen render's depth, synchronously.
 *
 * Runs INSIDE the offscreen render's try block, while `scene.view` is still the
 * offscreen view, because `picking.getPickDepth` resolves against the current
 * view and `readPixels` reads the framebuffer this pass just wrote.
 *
 * @private
 */
function recoverRayPositionSync(picking, scene, ray, view) {
  const { context } = scene;
  if (!context.depthTexture) {
    return undefined;
  }
  const { frustumCommandsList } = view;
  const numFrustums = frustumCommandsList.length;
  for (let i = 0; i < numFrustums; ++i) {
    const pickDepth = picking.getPickDepth(scene, i);
    const depth = pickDepth.getDepth(context, 0, 0);
    if (!defined(depth)) {
      continue;
    }
    if (depth > 0.0 && depth < 1.0) {
      const renderedFrustum = frustumCommandsList[i];
      const near =
        renderedFrustum.near * (i !== 0 ? scene.opaqueFrustumNearOffset : 1.0);
      const far = renderedFrustum.far;
      const reverseZ =
        context.uniformState?.clipSpaceConvention ===
        ClipSpaceConvention.WEBGPU_REVERSE_Z;
      const linearT = reverseZ ? 1.0 - depth : depth;
      const distance = near + linearT * (far - near);
      return Ray.getPoint(ray, distance);
    }
  }
  return undefined;
}

/**
 * The same recovery for a backend whose readback cannot complete inside the
 * call: await one readback per frustum slice and take the nearest hit.
 *
 * Runs AFTER the offscreen render's `context.endFrame()`, so the copy the pick
 * pass encoded has been submitted. Reads the offscreen view's `PickDepth`
 * instances directly rather than through `picking.getPickDepth`, because
 * `scene.view` is the default view again by now — and reads only instances the
 * producer actually populated, so a slice that published nothing answers
 * "no hit" instead of a stale one.
 *
 * ## Which frustum the depth is encoded against
 *
 * The synchronous path above inverts each slice's own near/far, because that
 * is what WebGL rasterised with: `czm_projection` resolves per draw, so the
 * per-slice projection `Scene.executeCommands` installs reaches the shader.
 *
 * This path inverts the CAMERA's frustum instead. On an asynchronous-readback
 * backend the projection is baked into each command's `mvpRelativeToEye` while
 * primitives are updated — before the potentially-visible set exists, so before
 * any slice does — and the per-slice update that follows changes `UniformState`
 * without changing the bytes the draw already owns. Every slice therefore
 * rasterises in the camera's frustum. `Picking.pickPositionWorldCoordinates`
 * states the same rule for the main view and reconstructs the same way.
 *
 * The offscreen camera is orthographic, so `frameState.useLogDepth` is false
 * and that encoding is linear across the camera's whole range: with `Picking`'s
 * 0.1-to-5e8 offscreen frustum, one part in 2^24 is 30 m, which is why the
 * producer publishes the depth verbatim in `r32float` rather than through the
 * 24-bit RGBA8 pack the slice-reconstructed consumers share.
 *
 * @private
 */
async function recoverRayPositionAsync(picking, scene, ray) {
  const { context } = scene;
  if (!context.depthTexture) {
    return undefined;
  }
  const view = picking._pickOffscreenView;
  const frustum = view.camera.frustum;
  const near = frustum.near;
  const far = frustum.far;
  if (!defined(near) || !defined(far) || !(far > near)) {
    return undefined;
  }
  const numFrustums = view.frustumCommandsList.length;
  let nearestDistance;
  for (let i = 0; i < numFrustums; ++i) {
    const pickDepth = view.pickDepths[i];
    if (!defined(pickDepth) || typeof pickDepth.readDepthAsync !== "function") {
      continue;
    }
    const depth = await pickDepth.readDepthAsync(context, 0, 0);
    if (!defined(depth)) {
      continue;
    }
    if (depth > 0.0 && depth < 1.0) {
      const reverseZ =
        context.uniformState?.clipSpaceConvention ===
        ClipSpaceConvention.WEBGPU_REVERSE_Z;
      const linearT = reverseZ ? 1.0 - depth : depth;
      const distance = near + linearT * (far - near);
      //>>includeStart('debug', pragmas.debug);
      // The numbers that decide the answer, including the slice bounds this
      // depth is NOT encoded against: a distance that lands outside them is
      // the signature of the two frames having diverged again.
      const slice = view.frustumCommandsList[i];
      console.log(
        `[WebGPU:RayPick] slice ${i} depth ${depth.toExponential(6)} encode ` +
          `${near.toFixed(2)}..${far.toFixed(2)} distance ${distance.toFixed(3)} ` +
          `sliceBand ${slice?.near?.toFixed(2)}..${slice?.far?.toFixed(2)}`,
      );
      //>>includeEnd('debug');
      // Slices are ordered near to far, so the first hit is normally the
      // nearest; keep the minimum anyway, so a slice that publishes an
      // out-of-order depth cannot make the answer farther than a hit already
      // found rather than merely wrong.
      if (!defined(nearestDistance) || distance < nearestDistance) {
        nearestDistance = distance;
      }
    }
  }
  if (!defined(nearestDistance)) {
    return undefined;
  }
  return Ray.getPoint(ray, nearestDistance);
}

/**
 * Assemble the pick record from what the render and the depth recovery found.
 * @private
 */
function assembleRayIntersection(
  object,
  position,
  objectsToExclude,
  requirePosition,
) {
  if (!defined(object) && !defined(position)) {
    return undefined;
  }
  return {
    object: object,
    position: position,
    exclude:
      (!defined(position) && requirePosition) ||
      isExcluded(object, objectsToExclude),
  };
}

function getRayIntersection(
  picking,
  scene,
  ray,
  objectsToExclude,
  width,
  requirePosition,
  mostDetailed,
) {
  const { context } = scene;

  // The synchronous depth-readback below cannot recover a position on a
  // context without synchronous readback: the packed depth the offscreen
  // render publishes is read back through `mapAsync`, which cannot complete
  // inside this call. `sampleHeight` / `clampToHeight` avoid this code there: a
  // plain query reuses the main scene depth, and one that excludes objects or
  // widens the ray, like their *MostDetailed variants, takes the asynchronous
  // form of this function (it serves or returns a completed result later).
  // `pickFromRay` over an arbitrary ray is synchronous and has neither escape:
  // it returns the object hit but a `position` of undefined. Surface that scope
  // limit once rather than failing silently.
  if (!context.supportsSynchronousReadback) {
    oneTimeWarning(
      "WebGPU.pickFromRay.noPosition",
      "Scene.pickFromRay returns a hit object but no `position` on WebGPU: " +
        "recovering it needs the offscreen ray depth, whose readback is " +
        "asynchronous, and this call cannot wait. Scene.sampleHeight, " +
        "Scene.clampToHeight and the *MostDetailed height queries are " +
        "unaffected. For CPU terrain-only height queries, use " +
        "sampleTerrainMostDetailed.",
    );
  }

  const rendered = renderOffscreenRayPick(
    picking,
    scene,
    ray,
    width,
    mostDetailed,
    recoverRayPositionSync,
  );
  return assembleRayIntersection(
    rendered.object,
    rendered.position,
    objectsToExclude,
    requirePosition,
  );
}

/**
 * Render the scene into the offscreen ray view and report what it hit.
 *
 * `recoverPosition` is invoked inside the render's try block, before the view
 * and frame state are restored, so a synchronous depth recovery observes the
 * same state it always did. A caller that recovers depth asynchronously omits
 * it and reads the published depth after this returns.
 *
 * With `deferObjectRead`, the object is not read here: the result carries no
 * object and the rectangle the pick framebuffer began with, and the caller
 * reads this render's object with `endAsync` once this returns. The
 * synchronous `end()` cannot return it on a backend whose readback completes
 * later: it serves the last readback published for an equal region, and every
 * offscreen ray shares one 1x1 region.
 *
 * @private
 */
function renderOffscreenRayPick(
  picking,
  scene,
  ray,
  width,
  mostDetailed,
  recoverPosition,
  deferObjectRead,
) {
  const { context, frameState } = scene;
  const uniformState = context.uniformState;

  const view = picking._pickOffscreenView;
  scene.view = view;
  let hadPrimaryError = false;
  let primaryError;
  let hadCleanupError = false;
  let cleanupError;
  let result;
  try {
    updateOffscreenCameraFromRay(picking, ray, width, view.camera);

    const drawingBufferRectangle = BoundingRectangle.clone(
      view.viewport,
      scratchRectangle,
    );

    const passState = view.pickFramebuffer.begin(
      drawingBufferRectangle,
      view.viewport,
    );

    scene.jobScheduler.disableThisFrame();

    scene.updateFrameState();
    frameState.invertClassification = false;
    frameState.passes.pick = true;
    frameState.passes.offscreen = true;

    if (mostDetailed) {
      frameState.tilesetPassState = mostDetailedPickTilesetPassState;
    } else {
      frameState.tilesetPassState = pickTilesetPassState;
    }

    uniformState.update(frameState);

    scene.updateEnvironment();
    scene.updateAndExecuteCommands(passState, scratchColorZero);
    scene.resolveFramebuffers(passState);

    const object = deferObjectRead
      ? undefined
      : view.pickFramebuffer.end(drawingBufferRectangle, 1)[0];
    const position = defined(recoverPosition)
      ? recoverPosition(picking, scene, ray, view)
      : undefined;

    result = { object: object, position: position };
    if (deferObjectRead) {
      result.rectangle = BoundingRectangle.clone(drawingBufferRectangle);
    }
  } catch (error) {
    hadPrimaryError = true;
    primaryError = error;
  } finally {
    // The offscreen View borrows Scene's one mutable FrameState/UniformState.
    // Restore all three owners even when command generation, readback, or
    // submission throws; otherwise the next default-view translucent-depth
    // pick can render with the offscreen camera and eclipse block.
    scene.view = scene.defaultView;
    try {
      context.endFrame();
    } catch (error) {
      hadCleanupError = true;
      cleanupError = error;
    }
    try {
      scene.updateFrameState();
      uniformState.update(frameState);
    } catch (error) {
      if (!hadCleanupError) {
        hadCleanupError = true;
        cleanupError = error;
      }
    }
  }

  // Preserve the original render/readback exception. A cleanup failure is
  // surfaced only when it is the first failure.
  if (hadPrimaryError) {
    throw primaryError;
  }
  if (hadCleanupError) {
    throw cleanupError;
  }
  return result;
}

/**
 * The asynchronous form of {@link getRayIntersection}, for a backend whose
 * offscreen ray depth can only be read back after the frame is submitted.
 *
 * `context.offscreenRayDepthRequested` is raised only around this render, so
 * the pick pass publishes a readable depth for THIS query and an ordinary
 * `scene.pick` still encodes nothing extra. It is lowered in a `finally`: a
 * render that throws must not leave every later pick paying for a publication
 * nobody reads.
 *
 * SERIALIZED against every other offscreen ray pick on this `Picking`. The one
 * offscreen view, its frustum slices and its published depth targets are shared
 * state: a batch of thirty height queries resolves its callbacks in a single
 * microtask drain, so without this every render would run before the first
 * readback landed and all thirty points would read the LAST render's depth
 * against the LAST render's slice bounds. That measured as thirty nearly
 * identical heights, 24 m from WebGL's, on a surface whose real relief is 20 m.
 *
 * @private
 */
function getRayIntersectionAsync(
  picking,
  scene,
  ray,
  objectsToExclude,
  width,
  requirePosition,
  mostDetailed,
  pickedObjects,
) {
  const run = () =>
    executeRayIntersectionAsync(
      picking,
      scene,
      ray,
      objectsToExclude,
      width,
      requirePosition,
      mostDetailed,
      pickedObjects,
    );
  const previous = picking._offscreenRayPickChain ?? Promise.resolve();
  const queued = previous.then(run, run);
  // The chain tail must never carry a rejection, or one failed pick would
  // reject every later one.
  picking._offscreenRayPickChain = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}

/**
 * One offscreen ray pick: render, then await this render's own object and
 * depth.
 *
 * The object comes from `endAsync`, as `Picking.pickAsync` reads its own: the
 * synchronous `end()` serves an earlier readback of the same 1x1 region, so it
 * would decide exclusion on another ray's object. A pick framebuffer without
 * `endAsync` keeps the synchronous read.
 *
 * Both readbacks are armed after `renderOffscreenRayPick` returns, because its
 * cleanup's `context.endFrame()` is what submits the render: a copy submitted
 * earlier would read the previous render. Neither readback reads the view,
 * frame state or uniform state that cleanup restores; `endAsync` captures the
 * region `begin()` set on the offscreen pick framebuffer and copies its colour
 * texture, and nothing renders into either before the copy is submitted.
 *
 * `pickedObjects`, from {@link drillPickLoopAsync}, hides the objects earlier
 * rays of the same drill picked, for this render only.
 * @private
 */
async function executeRayIntersectionAsync(
  picking,
  scene,
  ray,
  objectsToExclude,
  width,
  requirePosition,
  mostDetailed,
  pickedObjects,
) {
  const { context, frameState } = scene;
  const { pickFramebuffer } = picking._pickOffscreenView;
  const readObjectAsync = typeof pickFramebuffer.endAsync === "function";
  let rendered;
  context.offscreenRayDepthRequested = true;
  pickedObjects?.hide();
  try {
    rendered = renderOffscreenRayPick(
      picking,
      scene,
      ray,
      width,
      mostDetailed,
      undefined,
      readObjectAsync,
    );
  } finally {
    context.offscreenRayDepthRequested = false;
    pickedObjects?.restore();
  }

  const objectsPromise = readObjectAsync
    ? pickFramebuffer.endAsync(rendered.rectangle, frameState, 1)
    : Promise.resolve([rendered.object]);
  const [objects, position] = await Promise.all([
    objectsPromise,
    recoverRayPositionAsync(picking, scene, ray),
  ]);
  return assembleRayIntersection(
    objects[0],
    position,
    objectsToExclude,
    requirePosition,
  );
}

export {
  getRayIntersection,
  getRayIntersectionAsync,
  launchMostDetailedRayPick,
  offscreenDefaultWidth,
  updateMostDetailedRayPick,
};

export default {
  getRayIntersection,
  getRayIntersectionAsync,
  launchMostDetailedRayPick,
  offscreenDefaultWidth,
  updateMostDetailedRayPick,
};
