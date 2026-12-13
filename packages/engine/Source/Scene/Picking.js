import {
  BoundingRectangle,
  Cartesian2,
  Cartesian3,
  Cartographic,
  Check,
  ClipSpaceConvention,
  Color,
  DeveloperError,
  Matrix4,
  OrthographicFrustum,
  OrthographicOffCenterFrustum,
  PerspectiveFrustum,
  PerspectiveOffCenterFrustum,
  Ray,
  ShowGeometryInstanceAttribute,
  defined,
  oneTimeWarning,
} from "@cesium/core";
import Camera from "./Camera.js";
import Cesium3DTileFeature from "./Cesium3DTileFeature.js";
import Cesium3DTilePass from "./Cesium3DTilePass.js";
import Cesium3DTilePassState from "./Cesium3DTilePassState.js";
import MetadataPicking from "./MetadataPicking.js";
import {
  drawingBufferToFrustumCoordinates,
  pickFrustumHalfExtents,
} from "./PickFrustumMath.js";
import PickDepth from "./PickDepth.js";
import SceneMode from "./SceneMode.js";
import SceneTransforms from "./SceneTransforms.js";
import View from "./View.js";
import {
  updateMostDetailedRayPick,
  pickFromRay,
  drillPickFromRayHelper,
  deferPromiseUntilPostRender,
  launchMostDetailedRayPick,
} from "./PickingRayHelpers.js";
import {
  pickingClampToHeight,
  pickingClampToHeightMostDetailed,
  pickingSampleHeight,
  pickingSampleHeightMostDetailed,
  reconstructHeightSurfaceWebGPU,
} from "./PickingHeightQueries.js";

const offscreenDefaultWidth = 0.1;

const pickTilesetPassState = new Cesium3DTilePassState({
  pass: Cesium3DTilePass.PICK,
});

/**
 * @private
 */
class Picking {
  constructor(scene) {
    this._mostDetailedRayPicks = [];
    this.pickRenderStateCache = {};
    this._pickPositionCache = {};
    this._pickPositionCacheDirty = false;

    // Hover requests use a two-slot scheduler: one physical pick in flight
    // and one latest-wins queued cursor. Cursor storage is allocated lazily so
    // scenes that never opt into hover picking pay no allocation cost.
    this._inFlightHoverPick = undefined;
    this._queuedHoverPick = undefined;
    this._activeHoverCursor = undefined;
    this._queuedHoverCursor = undefined;
    this._queuedHoverWidth = undefined;
    this._queuedHoverHeight = undefined;
    this._queuedHoverLimit = undefined;

    const pickOffscreenViewport = new BoundingRectangle(0, 0, 1, 1);
    const pickOffscreenCamera = new Camera(scene);
    pickOffscreenCamera.frustum = new OrthographicFrustum({
      width: offscreenDefaultWidth,
      aspectRatio: 1.0,
      near: 0.1,
    });

    this._pickOffscreenView = new View(
      scene,
      pickOffscreenCamera,
      pickOffscreenViewport,
    );
  }

  update() {
    this._pickPositionCacheDirty = true;
  }

  getPickDepth(scene, index) {
    const pickDepths = scene.view.pickDepths;
    let pickDepth = pickDepths[index];
    if (!defined(pickDepth)) {
      pickDepth = new PickDepth();
      pickDepths[index] = pickDepth;
    }
    return pickDepth;
  }

  /**
   * @see Picking#pick
   */
  async pickAsync(scene, windowPosition, width, height, limit = 1) {
    return this._pickAsyncWithMode(
      scene,
      windowPosition,
      width,
      height,
      limit,
      "default",
    );
  }

  /**
   * Performs an asynchronous pick for continuous hover interaction. On the
   * WebGPU model path, BLEND primitives discard translucent fragments
   * stochastically with survival probability equal to effective alpha, so an
   * individual result is stochastic. Other renderer and primitive paths use
   * the regular pick pipeline.
   *
   * OPAQUE and MASK models also use the regular pick pipeline.
   *
   * At most one physical hover pick is active and one latest-cursor cycle is
   * queued. Callers in the active cycle receive that physical result when it
   * completes; callers arriving during the active cycle share the queued
   * cycle's promise.
   *
   * @param {Scene} scene
   * @param {Cartesian2} windowPosition
   * @param {number} [width=3]
   * @param {number} [height=3]
   * @param {number} [limit=1]
   * @returns {Promise<object|undefined>}
   */
  pickHoverAsync(scene, windowPosition, width, height, limit = 1) {
    // Waiting for the cursor stream to become idle would starve callers when
    // pointer events arrive faster than GPU readback. Each physical pick
    // therefore publishes when it completes. Requests received during it
    // share one queued promise whose cursor and scalar arguments are
    // overwritten in place with the latest values, bounding the queue and its
    // allocations.
    if (!defined(this._inFlightHoverPick)) {
      this._activeHoverCursor = Cartesian2.clone(
        windowPosition,
        this._activeHoverCursor ?? new Cartesian2(),
      );
      return this._startHoverPick(
        scene,
        this._activeHoverCursor,
        width,
        height,
        limit,
      );
    }

    this._queuedHoverCursor = Cartesian2.clone(
      windowPosition,
      this._queuedHoverCursor ?? new Cartesian2(),
    );
    this._queuedHoverWidth = width;
    this._queuedHoverHeight = height;
    this._queuedHoverLimit = limit;

    if (!defined(this._queuedHoverPick)) {
      const predecessor = this._inFlightHoverPick;
      const startQueuedPick = () =>
        this._startQueuedHoverPick(scene, queuedPromise);
      const queuedPromise = predecessor.then(startQueuedPick, startQueuedPick);
      this._queuedHoverPick = queuedPromise;
      this._trackHoverPickCompletion(queuedPromise);
    }
    return this._queuedHoverPick;
  }

  /**
   * Starts the first physical pick in a hover cycle.
   * @private
   */
  _startHoverPick(scene, cursor, width, height, limit) {
    const promise = this._executeHoverPick(scene, cursor, width, height, limit);
    this._inFlightHoverPick = promise;
    this._trackHoverPickCompletion(promise);
    return promise;
  }

  /**
   * Claims the queued latest-cursor snapshot and starts its physical pick.
   * The queued promise assimilates the returned physical-pick promise, so all
   * callers associated with this cycle receive the same single-object result.
   * @private
   */
  _startQueuedHoverPick(scene, queuedPromise) {
    if (this._queuedHoverPick === queuedPromise) {
      this._queuedHoverPick = undefined;
    }

    const previousActiveCursor = this._activeHoverCursor;
    this._activeHoverCursor = this._queuedHoverCursor;
    this._queuedHoverCursor = previousActiveCursor;

    const width = this._queuedHoverWidth;
    const height = this._queuedHoverHeight;
    const limit = this._queuedHoverLimit;
    this._queuedHoverWidth = undefined;
    this._queuedHoverHeight = undefined;
    this._queuedHoverLimit = undefined;

    // Publish the cycle promise before starting the physical pick. A new
    // pointer event fired by synchronous pick setup therefore observes this
    // cycle as active and can only occupy the one queued slot behind it.
    this._inFlightHoverPick = queuedPromise;
    return this._executeHoverPick(
      scene,
      this._activeHoverCursor,
      width,
      height,
      limit,
    );
  }

  /**
   * Executes one physical hover pick and narrows the internal drill-pick array
   * to Scene.pickHoverAsync's documented object-or-undefined result.
   * @private
   */
  _executeHoverPick(scene, cursor, width, height, limit) {
    let pickedObjectsPromise;
    try {
      pickedObjectsPromise = this._pickAsyncWithMode(
        scene,
        cursor,
        width,
        height,
        limit,
        "hover",
      );
    } catch (error) {
      pickedObjectsPromise = Promise.reject(error);
    }
    return Promise.resolve(pickedObjectsPromise).then(
      (pickedObjects) => pickedObjects?.[0],
    );
  }

  /**
   * Clears the active slot after a cycle settles unless another cycle is
   * already queued behind it. Both fulfillment and rejection take this path.
   * @private
   */
  _trackHoverPickCompletion(promise) {
    const complete = () => {
      if (
        this._inFlightHoverPick === promise &&
        !defined(this._queuedHoverPick)
      ) {
        this._inFlightHoverPick = undefined;
      }
    };
    promise.then(complete, complete);
  }

  /**
   * Performs an asynchronous precise pick. On the WebGPU model path, BLEND
   * primitives use a depth and stencil prepass followed by a depth-equal color
   * pass in the same render pass. The persisted attachment state selects the
   * geometrically closest translucent fragment deterministically. Other
   * renderer and primitive paths use the regular single-pass pick pipeline.
   *
   * Those BLEND models are rasterized twice. Use `pickHoverAsync` for
   * continuous hover interaction.
   *
   * A request arriving while a precise pick is active waits for that promise
   * to settle. A high most-recently measured GPU frame cost can defer the next
   * precise render until the next frame.
   *
   * @param {Scene} scene
   * @param {Cartesian2} windowPosition
   * @param {number} [width=3]
   * @param {number} [height=3]
   * @param {number} [limit=1]
   * @returns {Promise<object[]>}
   */
  async pickPreciseAsync(scene, windowPosition, width, height, limit = 1) {
    // Wait for the currently active precise pick before starting this request.
    if (defined(this._inFlightPrecisePick)) {
      await this._inFlightPrecisePick.catch(() => {});
    }

    // The performance manager publishes the most recently measured GPU frame
    // duration when timestamp queries are supported. Unsupported devices
    // leave the reading at zero and do not take this deferral path. A reading
    // above the 12 ms threshold waits for the next after-render callback before
    // the precise pick starts.
    const heavyMs = 12;
    const ctx = scene.context;
    const lastFrameMs = ctx?._performanceManager?.frameTimings?.totalGpuMs ?? 0;
    if (lastFrameMs > heavyMs) {
      await new Promise((resolve) => {
        scene.frameState?.afterRender?.push(resolve);
      });
    }

    const promise = this._pickAsyncWithMode(
      scene,
      windowPosition,
      width,
      height,
      limit,
      "precise",
    );
    this._inFlightPrecisePick = promise;
    promise.finally(() => {
      if (this._inFlightPrecisePick === promise) {
        this._inFlightPrecisePick = undefined;
      }
    });
    return promise;
  }

  /**
   * Shared async-pick implementation. Splits out the per-mode routing
   * + scratchRectangle alloc + endFrame ordering so the three public
   * entries stay thin wrappers.
   *
   * @private
   */
  async _pickAsyncWithMode(scene, windowPosition, width, height, limit, mode) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("windowPosition", windowPosition);
    //>>includeEnd('debug');

    const { frameState, defaultView } = scene;
    const { pickFramebuffer } = defaultView;
    // Each asynchronous request owns its rectangle so another pending request
    // cannot overwrite shared scratch state.
    const drawingBufferRectangle = new BoundingRectangle();
    let pickError = noPickFrameError;
    try {
      pickBegin(scene, windowPosition, drawingBufferRectangle, width, height, {
        pickMode: mode,
      });
    } catch (error) {
      pickError = error;
    }
    // Complete the pick frame before invoking endAsync. The asynchronous
    // method synchronously creates and submits its readback encoder before it
    // returns a promise, while completePickFrame submits the pick render's
    // current encoder. Invoking them in this order places the render before
    // the readback in queue submission order.
    completePickFrame(scene, pickError);
    let pickedObjectsPromise;
    if (defined(pickFramebuffer.endAsync)) {
      pickedObjectsPromise = pickFramebuffer.endAsync(
        drawingBufferRectangle,
        frameState,
        limit,
      );
    } else {
      pickedObjectsPromise = Promise.resolve(
        pickFramebuffer.end(drawingBufferRectangle, limit),
      );
      oneTimeWarning(
        "picking-async-fallback",
        "Fallback to synchronous picking because async operation requires WebGL2 or a context that supports it.",
      );
    }
    return pickedObjectsPromise;
  }

  pick(scene, windowPosition, width, height, limit = 1) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("windowPosition", windowPosition);
    //>>includeEnd('debug');

    const { defaultView } = scene;
    const { pickFramebuffer } = defaultView;
    const drawingBufferRectangle = scratchRectangle;
    let pickedObjects;
    let pickError = noPickFrameError;
    try {
      pickBegin(scene, windowPosition, drawingBufferRectangle, width, height);
      // WebGL must read while its pick framebuffer is still bound. WebGPU's
      // synchronous API starts its cached readback here for the same legacy
      // ordering, then completePickFrame submits/finalizes the mini-frame.
      pickedObjects = pickFramebuffer.end(drawingBufferRectangle, limit);
    } catch (error) {
      pickError = error;
    }
    completePickFrame(scene, pickError);
    return pickedObjects;
  }

  pickVoxelCoordinate(scene, windowPosition, width, height, voxelPrimitive) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("windowPosition", windowPosition);
    //>>includeEnd('debug');

    const { context, frameState, defaultView } = scene;
    const { viewport, pickFramebuffer } = defaultView;

    scene.view = defaultView;
    viewport.x = 0;
    viewport.y = 0;
    viewport.width = context.drawingBufferWidth;
    viewport.height = context.drawingBufferHeight;

    let passState = defaultView.passState;
    passState.viewport = BoundingRectangle.clone(viewport, passState.viewport);

    const drawingBufferPosition =
      SceneTransforms.transformWindowToDrawingBuffer(
        scene,
        windowPosition,
        scratchPosition,
      );
    const drawingBufferRectangle = computePickingDrawingBufferRectangle(
      context.drawingBufferHeight,
      drawingBufferPosition,
      width,
      height,
      scratchRectangle,
    );

    scene.jobScheduler.disableThisFrame();
    scene.updateFrameState();
    frameState.cullingVolume = getPickCullingVolume(
      scene,
      drawingBufferPosition,
      drawingBufferRectangle.width,
      drawingBufferRectangle.height,
      viewport,
    );
    frameState.invertClassification = false;
    frameState.passes.pickVoxel = true;
    frameState.tilesetPassState = pickTilesetPassState;
    frameState._pickVoxelPrimitive = voxelPrimitive;

    try {
      context.uniformState.update(frameState);
      scene.updateEnvironment();

      let pickError = noPickFrameError;
      try {
        passState = pickFramebuffer.begin(
          drawingBufferRectangle,
          viewport,
          "voxel",
        );
        scene.updateAndExecuteCommands(passState, scratchColorZero);
        scene.resolveFramebuffers(passState);
      } catch (error) {
        pickError = error;
      }

      // Submit the voxel pass before readCenterPixel arms its own readback;
      // reversing that order would copy before the voxel render and decode a
      // stale or cleared pixel. On WebGL, endFrame only unbinds the default
      // framebuffer, and readCenterPixel explicitly rebinds the pick
      // framebuffer whose contents persist.
      completePickFrame(scene, pickError);
      const voxelReadbackIdentity =
        voxelPrimitive?._getPickReadbackIdentity?.();
      return pickFramebuffer.readCenterPixel(
        drawingBufferRectangle,
        "voxel",
        voxelPrimitive,
        voxelReadbackIdentity,
        voxelReadbackIdentity?.atlasReuseEpoch,
        voxelReadbackIdentity?.contentRevision,
        getCenterPixelViewProvenance(scene, voxelPrimitive),
      );
    } finally {
      frameState._pickVoxelPrimitive = undefined;
    }
  }

  /**
   * @private
   */
  pickMetadata(scene, windowPosition, pickedMetadataInfo, pickedObject) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.object("windowPosition", windowPosition);
    Check.typeOf.object("pickedMetadataInfo", pickedMetadataInfo);
    //>>includeEnd('debug');

    const { context, frameState, defaultView } = scene;
    const { viewport, pickFramebuffer } = defaultView;

    scene.view = defaultView;
    viewport.x = 0;
    viewport.y = 0;
    viewport.width = context.drawingBufferWidth;
    viewport.height = context.drawingBufferHeight;

    let passState = defaultView.passState;
    passState.viewport = BoundingRectangle.clone(viewport, passState.viewport);

    const drawingBufferPosition =
      SceneTransforms.transformWindowToDrawingBuffer(
        scene,
        windowPosition,
        scratchPosition,
      );
    const drawingBufferRectangle = computePickingDrawingBufferRectangle(
      context.drawingBufferHeight,
      drawingBufferPosition,
      1.0,
      1.0,
      scratchRectangle,
    );

    scene.jobScheduler.disableThisFrame();
    scene.updateFrameState();
    frameState.cullingVolume = getPickCullingVolume(
      scene,
      drawingBufferPosition,
      drawingBufferRectangle.width,
      drawingBufferRectangle.height,
      viewport,
    );
    frameState.invertClassification = false;
    frameState.passes.pick = true;
    frameState.tilesetPassState = pickTilesetPassState;

    frameState.pickingMetadata = true;
    frameState.pickedMetadataInfo = pickedMetadataInfo;
    context.uniformState.update(frameState);
    scene.updateEnvironment();

    let pickError = noPickFrameError;
    try {
      passState = pickFramebuffer.begin(
        drawingBufferRectangle,
        viewport,
        "metadata",
      );
      scene.updateAndExecuteCommands(passState, scratchColorZero);

      const oldOIT = scene._environmentState.useOIT;
      try {
        scene._environmentState.useOIT = false;
        scene.resolveFramebuffers(passState);
      } finally {
        scene._environmentState.useOIT = oldOIT;
      }
    } catch (error) {
      pickError = error;
    }

    // Submit the metadata pass before readCenterPixel arms its readback so the
    // copy follows the render. See pickVoxelCoordinate for the WebGL ordering.
    try {
      completePickFrame(scene, pickError);
    } finally {
      frameState.pickingMetadata = false;
    }
    const rawMetadataPixel = pickFramebuffer.readCenterPixel(
      drawingBufferRectangle,
      "metadata",
      pickedMetadataInfo.classProperty,
      pickedMetadataInfo.metadataProperty,
      `${pickedMetadataInfo.schemaId ?? ""}\u0000${pickedMetadataInfo.className}\u0000${pickedMetadataInfo.propertyName}`,
      pickedObject,
      getCenterPixelViewProvenance(scene, pickedObject),
    );

    // WebGPU's synchronous center readback is intentionally invalid while a
    // new exact query warms. Do not reinterpret that cold state as four zero
    // metadata bytes; zero is a valid encoded metadata value.
    if (!defined(rawMetadataPixel)) {
      return undefined;
    }

    return MetadataPicking.decodeMetadataValues(
      pickedMetadataInfo.classProperty,
      pickedMetadataInfo.metadataProperty,
      rawMetadataPixel,
    );
  }

  /**
   * If the front pick record has a collection and numeric instance index, and
   * the collection exposes `getInstanceWorldPosition`, return that instance's
   * world position; otherwise return undefined. Duck typing keeps Picking
   * domain-agnostic.
   * @private
   */
  _pickComputeInstancePosition(scene, windowPosition, result) {
    // Gate: only run the extra object-pick when a pickable compute-instance
    // collection actually rendered recently (it frame-stamps the context in
    // ComputeInstanceCollection.update). Otherwise this would run a full pick
    // pass on EVERY pickPosition query — disrupting the globe depth-buffer
    // pickPosition path (the pick pass + endFrame clobber the shared depth
    // state the async getDepth readback depends on) and wasting a render.
    const context = scene.context;
    const stamp = context?._pickableComputeInstanceFrame;
    const frameNumber = scene.frameState?.frameNumber ?? 0;
    if (!defined(stamp) || frameNumber - stamp > 2) {
      return undefined;
    }

    // Picking.pick returns the array of picked records (Scene.pick unwraps
    // `[0]`); take the front record.
    const picked = this.pick(scene, windowPosition, 1, 1)[0];
    if (
      !defined(picked) ||
      !defined(picked.collection) ||
      typeof picked.instanceIndex !== "number" ||
      typeof picked.collection.getInstanceWorldPosition !== "function"
    ) {
      return undefined;
    }
    return picked.collection.getInstanceWorldPosition(
      picked.instanceIndex,
      result,
    );
  }

  pickPositionWorldCoordinates(scene, windowPosition, result) {
    if (!scene.useDepthPicking) {
      return undefined;
    }

    //>>includeStart('debug', pragmas.debug);
    Check.defined("windowPosition", windowPosition);
    if (!scene.context.depthTexture) {
      throw new DeveloperError(
        "Picking from the depth buffer is not supported. Check pickPositionSupported.",
      );
    }
    //>>includeEnd('debug');

    const cacheKey = windowPosition.toString();

    if (this._pickPositionCacheDirty) {
      this._pickPositionCache = {};
      this._pickPositionCacheDirty = false;
    } else if (Object.hasOwn(this._pickPositionCache, cacheKey)) {
      return Cartesian3.clone(this._pickPositionCache[cacheKey], result);
    }

    // Depth unprojection need not recover a compute instance's center: a dot
    // is sub-pixel, and translucent WebGPU dots do not write depth. Pick the
    // object first and ask a duck-typed collection to reconstruct the selected
    // instance's position directly; other objects fall through to the depth
    // path below.
    const instancePosition = this._pickComputeInstancePosition(
      scene,
      windowPosition,
      result,
    );
    if (defined(instancePosition)) {
      this._pickPositionCache[cacheKey] = Cartesian3.clone(instancePosition);
      return instancePosition;
    }

    const { context, frameState, camera, defaultView } = scene;
    const { uniformState } = context;

    scene.view = defaultView;

    const drawingBufferPosition =
      SceneTransforms.transformWindowToDrawingBuffer(
        scene,
        windowPosition,
        scratchPosition,
      );
    if (scene.pickTranslucentDepth) {
      renderTranslucentDepthForPick(scene, drawingBufferPosition);
    } else {
      scene.updateFrameState();
      uniformState.update(frameState);
      scene.updateEnvironment();
    }
    drawingBufferPosition.y =
      scene.drawingBufferHeight - drawingBufferPosition.y;

    let frustum;
    if (defined(camera.frustum.fov)) {
      frustum = camera.frustum.clone(scratchPerspectiveFrustum);
    } else if (
      typeof camera.frustum.getInfiniteProjectionMatrix === "function"
    ) {
      frustum = camera.frustum.clone(scratchPerspectiveOffCenterFrustum);
    } else if (defined(camera.frustum.width)) {
      frustum = camera.frustum.clone(scratchOrthographicFrustum);
    } else {
      frustum = camera.frustum.clone(scratchOrthographicOffCenterFrustum);
    }

    const { frustumCommandsList } = defaultView;
    const numFrustums = frustumCommandsList.length;

    // Unproject a depth value into world coordinates using the given frustum
    const unprojectDepth = (depthValue, frustumIndex) => {
      if (!defined(depthValue) || depthValue <= 0.0 || depthValue >= 1.0) {
        return undefined;
      }
      const renderedFrustum = frustumCommandsList[frustumIndex];
      let height2D;
      if (scene.mode === SceneMode.SCENE2D) {
        height2D = camera.position.z;
        camera.position.z = height2D - renderedFrustum.near + 1.0;
        frustum.far = Math.max(1.0, renderedFrustum.far - renderedFrustum.near);
        frustum.near = 1.0;
        uniformState.update(frameState);
        uniformState.updateFrustum(frustum);
      } else {
        frustum.near =
          renderedFrustum.near *
          (frustumIndex !== 0 ? scene.opaqueFrustumNearOffset : 1.0);
        frustum.far = renderedFrustum.far;
        uniformState.updateFrustum(frustum);
      }

      const worldPos = SceneTransforms.drawingBufferToWorldCoordinates(
        scene,
        drawingBufferPosition,
        depthValue,
        result,
      );

      if (scene.mode === SceneMode.SCENE2D) {
        camera.position.z = height2D;
        uniformState.update(frameState);
      }

      // Guard against NaN results
      if (
        defined(worldPos) &&
        !isNaN(worldPos.x) &&
        !isNaN(worldPos.y) &&
        !isNaN(worldPos.z)
      ) {
        this._pickPositionCache[cacheKey] = Cartesian3.clone(worldPos);
        return worldPos;
      }
      return undefined;
    };

    // Contexts without synchronous readback share one packed depth texture
    // across frustum slices. Its logarithmic values are encoded against the
    // full persistent-camera frustum, not each slice, so reconstruct once
    // with the untouched camera-frustum clone. PickDepth bridges asynchronous
    // mapping to this synchronous caller with a coordinate- and frame-bounded
    // previously completed value; a cold location returns undefined and arms
    // its readback.
    if (!context.supportsSynchronousReadback) {
      const hasFullFrustumLogDepth =
        frameState.useLogDepth && context.pickDepthFullFrustumLogEncode;
      const hasSingleFrustumReverseZ =
        numFrustums === 1 &&
        uniformState.clipSpaceConvention ===
          ClipSpaceConvention.WEBGPU_REVERSE_Z;
      if (
        numFrustums === 0 ||
        (!hasFullFrustumLogDepth && !hasSingleFrustumReverseZ)
      ) {
        // With no rendered frustum, or without a single full-frustum depth
        // encoding (log-depth or single-frustum Reverse-Z), the shared texture
        // has no consistent single-texture reconstruction. Return undefined
        // rather than reconstructing with mismatched parameters.
        this._pickPositionCache[cacheKey] = undefined;
        return undefined;
      }

      // Index 0 — every PickDepth instance receives the same shared packed
      // texture; index 0 is updated every rendered frame.
      const pickDepth = this.getPickDepth(scene, 0);
      const depthValue = pickDepth.getDepth(
        context,
        drawingBufferPosition.x,
        drawingBufferPosition.y,
      );
      if (!defined(depthValue)) {
        // The readback has not resolved yet. Under request-render mode nothing
        // else schedules the frame that would resolve it, so without asking for
        // one the query stays undefined for as long as the camera is still.
        // The miss is still memoized: the cache is cleared every frame from
        // `prePassesUpdate`, so this is a within-frame memo that stops repeated
        // queries at the same pixel re-reading the same unresolved texture, not
        // a latch.
        this._pickPositionCache[cacheKey] = undefined;
        scene.requestRender();
        return undefined;
      }
      if (depthValue <= 0.0 || depthValue >= 1.0) {
        // A resolved depth outside the usable range is an answer, not a
        // pending one — nothing would change by rendering again.
        this._pickPositionCache[cacheKey] = undefined;
        return undefined;
      }

      // `frustum` is the untouched clone of the persistent camera frustum,
      // so its near/far ARE the encode frustum. updateFrustum publishes its
      // projection + near/far + log2FarDepthFromNearPlusOne, which is
      // exactly what drawingBufferToWorldCoordinates consumes for the
      // log-depth reversal and the unproject.
      uniformState.updateFrustum(frustum);
      const worldPos = SceneTransforms.drawingBufferToWorldCoordinates(
        scene,
        drawingBufferPosition,
        depthValue,
        result,
      );
      if (
        defined(worldPos) &&
        !isNaN(worldPos.x) &&
        !isNaN(worldPos.y) &&
        !isNaN(worldPos.z)
      ) {
        this._pickPositionCache[cacheKey] = Cartesian3.clone(worldPos);
        return worldPos;
      }
      this._pickPositionCache[cacheKey] = undefined;
      return undefined;
    }

    for (let i = 0; i < numFrustums; ++i) {
      const pickDepth = this.getPickDepth(scene, i);
      const depthOrPromise = pickDepth.getDepth(
        context,
        drawingBufferPosition.x,
        drawingBufferPosition.y,
      );

      // If getDepth returned a Promise, propagate it so callers can .then()
      if (
        defined(depthOrPromise) &&
        typeof depthOrPromise.then === "function"
      ) {
        return depthOrPromise.then((depthValue) =>
          unprojectDepth(depthValue, i),
        );
      }

      // Sync path (WebGL): process immediately
      const syncResult = unprojectDepth(depthOrPromise, i);
      if (defined(syncResult)) {
        return syncResult;
      }
    }

    this._pickPositionCache[cacheKey] = undefined;
    return undefined;
  }

  pickPosition(scene, windowPosition, result) {
    result = this.pickPositionWorldCoordinates(scene, windowPosition, result);
    if (defined(result) && scene.mode !== SceneMode.SCENE3D) {
      Cartesian3.fromElements(result.y, result.z, result.x, result);
      const projection = scene.mapProjection;
      const ellipsoid = projection.ellipsoid;
      const cart = projection.unproject(
        result,
        scratchPickPositionCartographic,
      );
      ellipsoid.cartographicToCartesian(cart, result);
    }
    return result;
  }

  drillPick(scene, windowPosition, limit, width, height) {
    // Synchronous drill picks cannot observe per-iteration visibility changes
    // when framebuffer readback is asynchronous, so later iterations may
    // return the same feature or nothing. Keep this warning in production
    // because the returned data is unreliable; the async API waits for fresh
    // results between iterations.
    const context = scene.context;
    if (!context.supportsSynchronousReadback) {
      oneTimeWarning(
        "WebGPU.drillPick.staleResults",
        "Scene.drillPick is unreliable on WebGPU because the pick " +
          "framebuffer readback is asynchronous (returns previous " +
          "frame's pixels). Each drill iteration may see the same " +
          "feature repeatedly or return empty. Use Scene.drillPickAsync " +
          "for correct results on both backends.",
      );
    }
    const pickCallback = (limit) => {
      const pickedObjects = this.pick(
        scene,
        windowPosition,
        width,
        height,
        limit,
      );
      return pickedObjects.map((object) => ({
        object: object,
        position: undefined,
        exclude: false,
        draped:
          defined(object.collection) &&
          scene.vectorProvider?.has(object.collection) === true,
      }));
    };
    const objects = drillPick(pickCallback, limit);
    return objects.map((element) => element.object);
  }

  /**
   * Async variant of {@link Picking#drillPick}. Awaits each iteration's
   * pick before mutating `show` state on the picked primitives, so the
   * drill loop sees a fresh pick render every iteration on both
   * backends. Required for correct drill behavior on WebGPU (the sync
   * path returns prior-frame pixels — AUDIT_2026_05_02 B.6).
   *
   * @param {Scene} scene
   * @param {Cartesian2} windowPosition
   * @param {number} [limit]
   * @param {number} [width]
   * @param {number} [height]
   * @returns {Promise<object[]>}
   * @private
   */
  async drillPickAsync(scene, windowPosition, limit, width, height) {
    const pickCallback = async (limit) => {
      const pickedObjects = await this.pickAsync(
        scene,
        windowPosition,
        width,
        height,
        limit,
      );
      return pickedObjects.map((object) => ({
        object: object,
        position: undefined,
        exclude: false,
        draped:
          defined(object.collection) &&
          scene.vectorProvider?.has(object.collection) === true,
      }));
    };
    const objects = await drillPickAsync(pickCallback, limit);
    return objects.map((element) => element.object);
  }

  updateMostDetailedRayPicks(scene) {
    const rayPicks = this._mostDetailedRayPicks;
    for (let i = 0; i < rayPicks.length; ++i) {
      if (updateMostDetailedRayPick(this, scene, rayPicks[i])) {
        rayPicks.splice(i--, 1);
      }
    }
  }

  pickFromRay(scene, ray, objectsToExclude, width) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("ray", ray);
    if (scene.mode !== SceneMode.SCENE3D) {
      throw new DeveloperError(
        "Ray intersections are only supported in 3D mode.",
      );
    }
    //>>includeEnd('debug');
    return pickFromRay(this, scene, ray, objectsToExclude, width, false, false);
  }

  drillPickFromRay(scene, ray, limit, objectsToExclude, width) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("ray", ray);
    if (scene.mode !== SceneMode.SCENE3D) {
      throw new DeveloperError(
        "Ray intersections are only supported in 3D mode.",
      );
    }
    //>>includeEnd('debug');
    return drillPickFromRayHelper(
      this,
      scene,
      ray,
      limit,
      objectsToExclude,
      width,
      false,
      false,
    );
  }

  pickFromRayMostDetailed(scene, ray, objectsToExclude, width) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("ray", ray);
    if (scene.mode !== SceneMode.SCENE3D) {
      throw new DeveloperError(
        "Ray intersections are only supported in 3D mode.",
      );
    }
    //>>includeEnd('debug');
    const that = this;
    ray = Ray.clone(ray);
    objectsToExclude = defined(objectsToExclude)
      ? objectsToExclude.slice()
      : objectsToExclude;
    return deferPromiseUntilPostRender(
      scene,
      launchMostDetailedRayPick(
        that,
        scene,
        ray,
        objectsToExclude,
        width,
        function () {
          return pickFromRay(
            that,
            scene,
            ray,
            objectsToExclude,
            width,
            false,
            true,
          );
        },
      ),
    );
  }

  drillPickFromRayMostDetailed(scene, ray, limit, objectsToExclude, width) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("ray", ray);
    if (scene.mode !== SceneMode.SCENE3D) {
      throw new DeveloperError(
        "Ray intersections are only supported in 3D mode.",
      );
    }
    //>>includeEnd('debug');
    const that = this;
    ray = Ray.clone(ray);
    objectsToExclude = defined(objectsToExclude)
      ? objectsToExclude.slice()
      : objectsToExclude;
    return deferPromiseUntilPostRender(
      scene,
      launchMostDetailedRayPick(
        that,
        scene,
        ray,
        objectsToExclude,
        width,
        function () {
          return drillPickFromRayHelper(
            that,
            scene,
            ray,
            limit,
            objectsToExclude,
            width,
            false,
            true,
          );
        },
      ),
    );
  }

  sampleHeight(scene, position, objectsToExclude, width) {
    return pickingSampleHeight(this, scene, position, objectsToExclude, width);
  }

  clampToHeight(scene, cartesian, objectsToExclude, width, result) {
    return pickingClampToHeight(
      this,
      scene,
      cartesian,
      objectsToExclude,
      width,
      result,
    );
  }

  /**
   * The live-view surface lookup used by sampleHeight and clampToHeight on
   * contexts without synchronous readback; see
   * PickingHeightQueries.reconstructHeightSurfaceWebGPU.
   *
   * @param {Scene} scene
   * @param {Cartographic|Cartesian3} target
   * @returns {Cartesian3|undefined}
   * @private
   */
  _reconstructHeightSurfaceWebGPU(scene, target) {
    return reconstructHeightSurfaceWebGPU(this, scene, target);
  }

  sampleHeightMostDetailed(scene, positions, objectsToExclude, width) {
    return pickingSampleHeightMostDetailed(
      this,
      scene,
      positions,
      objectsToExclude,
      width,
    );
  }

  clampToHeightMostDetailed(scene, cartesians, objectsToExclude, width) {
    return pickingClampToHeightMostDetailed(
      this,
      scene,
      cartesians,
      objectsToExclude,
      width,
    );
  }

  destroy() {
    this._pickOffscreenView =
      this._pickOffscreenView && this._pickOffscreenView.destroy();
  }
}

// ---- File-scoped helpers (culling volumes) ----

const scratchOrthoPickingFrustum = new OrthographicOffCenterFrustum();
const scratchOrthoOrigin = new Cartesian3();
const scratchOrthoDirection = new Cartesian3();
const scratchOrthoPickVolumeMatrix4 = new Matrix4();
const scratchPickFrustumCoordinates = new Cartesian2();
const scratchPickFrustumHalfExtents = new Cartesian2();

function getPickOrthographicCullingVolume(
  scene,
  drawingBufferPosition,
  width,
  height,
  viewport,
) {
  const camera = scene.camera;
  let frustum = camera.frustum;
  const offCenterFrustum = frustum.offCenterFrustum;
  if (defined(offCenterFrustum)) {
    frustum = offCenterFrustum;
  }

  const frustumCoordinates = drawingBufferToFrustumCoordinates(
    drawingBufferPosition.x,
    scene.context.drawingBufferHeight - drawingBufferPosition.y,
    viewport.x,
    viewport.y,
    viewport.width,
    viewport.height,
    frustum.left,
    frustum.right,
    frustum.bottom,
    frustum.top,
    scratchPickFrustumCoordinates,
  );
  const halfExtents = pickFrustumHalfExtents(
    frustum.left,
    frustum.right,
    frustum.bottom,
    frustum.top,
    viewport.width,
    viewport.height,
    width,
    height,
    scratchPickFrustumHalfExtents,
  );

  const transform = Matrix4.clone(
    camera.transform,
    scratchOrthoPickVolumeMatrix4,
  );
  camera._setTransform(Matrix4.IDENTITY);

  const origin = Cartesian3.clone(camera.position, scratchOrthoOrigin);
  Cartesian3.multiplyByScalar(
    camera.right,
    frustumCoordinates.x,
    scratchOrthoDirection,
  );
  Cartesian3.add(scratchOrthoDirection, origin, origin);
  Cartesian3.multiplyByScalar(
    camera.up,
    frustumCoordinates.y,
    scratchOrthoDirection,
  );
  Cartesian3.add(scratchOrthoDirection, origin, origin);

  camera._setTransform(transform);

  if (scene.mode === SceneMode.SCENE2D) {
    Cartesian3.fromElements(origin.z, origin.x, origin.y, origin);
  }

  const ortho = scratchOrthoPickingFrustum;
  ortho.right = halfExtents.x;
  ortho.left = -ortho.right;
  ortho.top = halfExtents.y;
  ortho.bottom = -ortho.top;
  ortho.near = frustum.near;
  ortho.far = frustum.far;

  return ortho.computeCullingVolume(origin, camera.directionWC, camera.upWC);
}

const scratchPerspPickingFrustum = new PerspectiveOffCenterFrustum();

function getPickPerspectiveCullingVolume(
  scene,
  drawingBufferPosition,
  width,
  height,
  viewport,
) {
  const camera = scene.camera;
  const cameraFrustum = camera.frustum;
  const offCenterFrustum = cameraFrustum.offCenterFrustum;
  const frustum = defined(offCenterFrustum) ? offCenterFrustum : cameraFrustum;
  const near = frustum.near;
  const frustumCoordinates = drawingBufferToFrustumCoordinates(
    drawingBufferPosition.x,
    scene.context.drawingBufferHeight - drawingBufferPosition.y,
    viewport.x,
    viewport.y,
    viewport.width,
    viewport.height,
    frustum.left,
    frustum.right,
    frustum.bottom,
    frustum.top,
    scratchPickFrustumCoordinates,
  );
  const halfExtents = pickFrustumHalfExtents(
    frustum.left,
    frustum.right,
    frustum.bottom,
    frustum.top,
    viewport.width,
    viewport.height,
    width,
    height,
    scratchPickFrustumHalfExtents,
  );

  const offCenter = scratchPerspPickingFrustum;
  offCenter.top = frustumCoordinates.y + halfExtents.y;
  offCenter.bottom = frustumCoordinates.y - halfExtents.y;
  offCenter.right = frustumCoordinates.x + halfExtents.x;
  offCenter.left = frustumCoordinates.x - halfExtents.x;
  offCenter.near = near;
  offCenter.far = frustum.far;

  return offCenter.computeCullingVolume(
    camera.positionWC,
    camera.directionWC,
    camera.upWC,
  );
}

function getPickCullingVolume(
  scene,
  drawingBufferPosition,
  width,
  height,
  viewport,
) {
  const frustum = scene.camera.frustum;
  if (
    frustum instanceof OrthographicFrustum ||
    frustum instanceof OrthographicOffCenterFrustum
  ) {
    return getPickOrthographicCullingVolume(
      scene,
      drawingBufferPosition,
      width,
      height,
      viewport,
    );
  }
  return getPickPerspectiveCullingVolume(
    scene,
    drawingBufferPosition,
    width,
    height,
    viewport,
  );
}

// ---- Pick begin/end ----

const scratchRectangle = new BoundingRectangle(0.0, 0.0, 3.0, 3.0);
const scratchPosition = new Cartesian2();
const scratchColorZero = new Color(0.0, 0.0, 0.0, 0.0);
const noPickFrameError = Symbol("no pick frame error");

function appendPickMatrixProvenance(parts, matrix) {
  if (!defined(matrix)) {
    parts.push("none");
    return;
  }
  for (let i = 0; i < 16; i++) {
    parts.push(matrix[i]);
  }
}

function getPickOwnerModelMatrix(owner) {
  return (
    owner?.detail?.model?.modelMatrix ??
    owner?.primitive?.modelMatrix ??
    owner?.modelMatrix ??
    owner?._modelMatrix
  );
}

function getCenterPixelViewProvenance(scene, owner) {
  const camera = scene.camera;
  const frustum = camera.frustum;
  const context = scene.context;
  const parts = [
    scene.mode,
    scene.morphTime,
    context.drawingBufferWidth,
    context.drawingBufferHeight,
    frustum.near,
    frustum.far,
    owner?.show,
    owner?.primitive?.show,
  ];

  // The synchronous WebGPU API may reuse a completed readback only when the
  // view that produced it is exactly unchanged. Frame number is deliberately
  // absent: continuous rendering with a static view must still warm the cache.
  appendPickMatrixProvenance(parts, camera.viewMatrix);
  appendPickMatrixProvenance(parts, frustum.projectionMatrix);
  appendPickMatrixProvenance(parts, getPickOwnerModelMatrix(owner));
  return parts.join("|");
}

function computePickingDrawingBufferRectangle(
  drawingBufferHeight,
  position,
  width,
  height,
  result,
) {
  result.width = width ?? 3.0;
  result.height = height ?? result.width;
  result.x = position.x - (result.width - 1.0) * 0.5;
  result.y = drawingBufferHeight - position.y - (result.height - 1.0) * 0.5;
  return result;
}

/**
 * Setup needed before picking.
 *
 * Exported for use by Snapping, which performs the same offscreen pick render
 * but targets the snap framebuffer and flags the pass as a snapping pass.
 *
 * @param {Scene} scene
 * @param {Cartesian2} windowPosition Window coordinates to perform picking on.
 * @param {BoundingRectangle} drawingBufferRectangle The output drawing buffer recangle.
 * @param {number} [width=3] Width of the pick rectangle.
 * @param {number} [height=3] Height of the pick rectangle.
 * @param {object} [options] Object with the following properties:
 * @param {PickFramebuffer|SnapFramebuffer} [options.framebuffer] The framebuffer to render into. Defaults to the view's pick framebuffer.
 * @param {boolean} [options.snap=false] If <code>true</code>, mark the pass as a snapping pass (sets <code>frameState.passes.snap</code>).
 * @param {"default"|"hover"|"precise"} [options.pickMode="default"] Selects the
 *        default, stochastic-hover, or two-pass-precise pipeline (sets <code>frameState.passes.pickMode</code>).
 *
 * @private
 */
export function pickBegin(
  scene,
  windowPosition,
  drawingBufferRectangle,
  width,
  height,
  options,
) {
  const { context, frameState, defaultView } = scene;
  const { viewport, pickFramebuffer } = defaultView;
  const framebuffer = options?.framebuffer ?? pickFramebuffer;

  scene.view = defaultView;
  viewport.x = 0;
  viewport.y = 0;
  viewport.width = context.drawingBufferWidth;
  viewport.height = context.drawingBufferHeight;

  let passState = defaultView.passState;
  passState.viewport = BoundingRectangle.clone(viewport, passState.viewport);

  const drawingBufferPosition = SceneTransforms.transformWindowToDrawingBuffer(
    scene,
    windowPosition,
    scratchPosition,
  );
  computePickingDrawingBufferRectangle(
    context.drawingBufferHeight,
    drawingBufferPosition,
    width,
    height,
    drawingBufferRectangle,
  );

  scene.jobScheduler.disableThisFrame();
  scene.updateFrameState();
  // Restrict the culling volume to the pick rectangle so commands whose bounds
  // do not intersect the cursor region stay out of every pick-variant pass.
  frameState.cullingVolume = getPickCullingVolume(
    scene,
    drawingBufferPosition,
    drawingBufferRectangle.width,
    drawingBufferRectangle.height,
    viewport,
  );
  frameState.invertClassification = false;
  frameState.passes.pick = true;
  // Select the requested variant for this frame. pickEnd resets the mode so a
  // later ordinary pick cannot inherit it.
  frameState.passes.pickMode = options?.pickMode ?? "default";
  frameState.passes.snap = options?.snap ?? false;
  frameState.tilesetPassState = pickTilesetPassState;

  context.uniformState.update(frameState);
  scene.updateEnvironment();

  passState = framebuffer.begin(
    drawingBufferRectangle,
    viewport,
    undefined,
    getCenterPixelViewProvenance(scene),
  );
  scene.updateAndExecuteCommands(passState, scratchColorZero);
  scene.resolveFramebuffers(passState);
}

/**
 * Teardown needed after picking.
 *
 * Exported for use by Snapping, which drives the same offscreen pick frame.
 *
 * @param {Scene} scene
 *
 * @private
 */
export function pickEnd(scene) {
  try {
    scene.context.endFrame();
  } finally {
    // Reset the pass flags so the next pick frame starts from a known state
    // even if device loss or command-buffer validation makes finalization throw.
    if (scene.frameState?.passes) {
      scene.frameState.passes.pickMode = "default";
      scene.frameState.passes.snap = false;
    }
  }
}

function completePickFrame(scene, primaryError = noPickFrameError) {
  let cleanupError = noPickFrameError;
  try {
    pickEnd(scene);
  } catch (error) {
    cleanupError = error;
  }

  // A cleanup failure is useful only when it is the sole failure. Preserve
  // the render/readback exception that actually caused the mini-frame abort.
  if (primaryError !== noPickFrameError) {
    throw primaryError;
  }
  if (cleanupError !== noPickFrameError) {
    throw cleanupError;
  }
}

// ---- Translucent depth for pick position ----

function renderTranslucentDepthForPick(scene, drawingBufferPosition) {
  const { defaultView, context, frameState, environmentState } = scene;
  const { viewport, pickDepthFramebuffer } = defaultView;

  scene.view = defaultView;
  viewport.x = 0;
  viewport.y = 0;
  viewport.width = context.drawingBufferWidth;
  viewport.height = context.drawingBufferHeight;

  let passState = defaultView.passState;
  passState.viewport = BoundingRectangle.clone(viewport, passState.viewport);

  scene.clearPasses(frameState.passes);
  frameState.passes.pick = true;
  frameState.passes.depth = true;
  frameState.cullingVolume = getPickCullingVolume(
    scene,
    drawingBufferPosition,
    1,
    1,
    viewport,
  );
  frameState.tilesetPassState = pickTilesetPassState;

  scene.updateEnvironment();
  environmentState.renderTranslucentDepthForPick = true;
  passState = pickDepthFramebuffer.update(
    context,
    drawingBufferPosition,
    viewport,
  );

  let pickError = noPickFrameError;
  try {
    scene.updateAndExecuteCommands(passState, scratchColorZero);
    scene.resolveFramebuffers(passState);
  } catch (error) {
    pickError = error;
  }
  completePickFrame(scene, pickError);
}

const scratchPerspectiveFrustum = new PerspectiveFrustum();
const scratchPerspectiveOffCenterFrustum = new PerspectiveOffCenterFrustum();
const scratchOrthographicFrustum = new OrthographicFrustum();
const scratchOrthographicOffCenterFrustum = new OrthographicOffCenterFrustum();
const scratchPickPositionCartographic = new Cartographic();

// ---- Screen-space drill pick ----

/**
 * @param {object[]} pickedResults the results from the pickCallback
 * @param {number} limit If supplied, stop drilling after collecting this many picks.
 * @param {object[]} results
 * @param {object[]} pickedPrimitives
 * @param {object[]} pickedAttributes
 * @param {object[]} pickedFeatures
 * @param {Set<object>} pickedObjects
 * @returns {boolean} whether picking should end
 * @ignore
 */
function addDrillPickedResults(
  pickedResults,
  limit,
  results,
  pickedPrimitives,
  pickedAttributes,
  pickedFeatures,
  pickedObjects,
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
    // Hidden draped vectors stay in baked surface data until the next render.
    if (pickedObjects.has(object)) {
      return true;
    }
    pickedObjects.add(object);
    if (!exclude) {
      results.push(pickedResult);
      if (results.length >= limit) {
        return true;
      }
    }

    // Hiding a draped vector only dirties its collection, forcing a needless re-bake.
    if (pickedResult.draped) {
      return true;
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

function drillPick(pickCallback, limit) {
  const results = [];
  const pickedPrimitives = [];
  const pickedAttributes = [];
  const pickedFeatures = [];
  const pickedObjects = new Set();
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
      pickedObjects,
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
    pickedAttributes[i].show = ShowGeometryInstanceAttribute.toValue(
      true,
      pickedAttributes[i].show,
    );
  }
  for (let i = 0; i < pickedFeatures.length; ++i) {
    pickedFeatures[i].show = true;
  }
  return results;
}

// Await each pick before hiding its result and issuing the next. Each
// iteration then renders after the preceding visibility changes and reads a
// completed result rather than the prior iteration's in-flight frame.
async function drillPickAsync(pickCallback, limit) {
  const results = [];
  const pickedPrimitives = [];
  const pickedAttributes = [];
  const pickedFeatures = [];
  const pickedObjects = new Set();
  if (!defined(limit)) {
    limit = Number.MAX_VALUE;
  }

  let pickedResults = await pickCallback(limit);
  while (defined(pickedResults) && pickedResults.length > 0) {
    const complete = addDrillPickedResults(
      pickedResults,
      limit,
      results,
      pickedPrimitives,
      pickedAttributes,
      pickedFeatures,
      pickedObjects,
    );
    if (complete) {
      break;
    }
    pickedResults = await pickCallback(limit - results.length);
  }

  for (let i = 0; i < pickedPrimitives.length; ++i) {
    pickedPrimitives[i].show = true;
  }
  for (let i = 0; i < pickedAttributes.length; ++i) {
    pickedAttributes[i].show = ShowGeometryInstanceAttribute.toValue(
      true,
      pickedAttributes[i].show,
    );
  }
  for (let i = 0; i < pickedFeatures.length; ++i) {
    pickedFeatures[i].show = true;
  }
  return results;
}

export default Picking;
