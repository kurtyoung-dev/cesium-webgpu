import {
  BoundingRectangle,
  Cartesian3,
  Cartographic,
  defined,
  Math as CesiumMath,
  Matrix4,
} from "@cesium/core";
import Transforms from "../Core/Transforms.js";
import Pass from "../Renderer/Pass.js";
import {
  executeCommands,
  executeComputeCommands,
  executeShadowMapCastCommands,
} from "./SceneRenderer.js";
import { updateDebugFrustumPlanes } from "./SceneDebug.js";
import SceneMode from "./SceneMode.js";

const isShadowedPass = [];
isShadowedPass[Pass.GLOBE] = true;
isShadowedPass[Pass.CESIUM_3D_TILE] = true;
isShadowedPass[Pass.OPAQUE] = true;
isShadowedPass[Pass.TRANSLUCENT] = true;

function setCpuScenePhase(scene, phase) {
  return setCpuScenePhaseForFrameState(scene.frameState, phase);
}

function setCpuScenePhaseForFrameState(frameState, phase) {
  const renderer = frameState._cpuSceneProfileRenderer;
  if (!defined(renderer)) {
    return false;
  }
  return renderer.setCpuScenePhase(
    frameState._cpuSceneProfileFrameNumber,
    phase,
  );
}

function restoreOwnProperty(object, property, hadOwnProperty, value) {
  if (hadOwnProperty) {
    object[property] = value;
  } else {
    delete object[property];
  }
}

const viewportExecutionScratchPool = [];
let viewportExecutionDepth = 0;

function createViewportExecutionScratch() {
  return {
    position: new Cartesian3(),
    direction: new Cartesian3(),
    up: new Cartesian3(),
    right: new Cartesian3(),
    transform: new Matrix4(),
    viewport: new BoundingRectangle(),
    workingViewport: new BoundingRectangle(),
    viewportTransformation: new Matrix4(),
    maxCartographic: new Cartographic(Math.PI, CesiumMath.PI_OVER_TWO),
    maxCoord: new Cartesian3(),
    eyePoint: new Cartesian3(),
    windowCoordinates: new Cartesian3(),
    eyeTranslation: new Cartesian3(),
    frustum: undefined,
  };
}

function acquireViewportExecutionScratch() {
  const depth = viewportExecutionDepth;
  let scratch = viewportExecutionScratchPool[depth];
  if (!defined(scratch)) {
    scratch = createViewportExecutionScratch();
    viewportExecutionScratchPool[depth] = scratch;
  }
  viewportExecutionDepth = depth + 1;
  scratch.cleanupFailed = false;
  scratch.cleanupError = undefined;
  return scratch;
}

function releaseViewportExecutionScratch(scratch) {
  scratch.scene = undefined;
  scratch.passState = undefined;
  scratch.camera = undefined;
  scratch.frameState = undefined;
  scratch.positionReference = undefined;
  scratch.directionReference = undefined;
  scratch.upReference = undefined;
  scratch.rightReference = undefined;
  scratch.transformReference = undefined;
  scratch.frustumReference = undefined;
  scratch.viewportReference = undefined;
  scratch.cullingVolume = undefined;
  scratch.uniformState = undefined;
  --viewportExecutionDepth;
}

function captureViewportExecutionState(
  scratch,
  scene,
  passState,
  camera,
  uniformUpdateMode,
) {
  scratch.scene = scene;
  scratch.passState = passState;
  scratch.camera = camera;
  scratch.frameState = scene.frameState;
  scratch.uniformState = scene.context.uniformState;
  scratch.uniformUpdateMode = uniformUpdateMode;

  scratch.positionReference = camera.position;
  Cartesian3.clone(camera.position, scratch.position);
  scratch.directionReference = camera.direction;
  Cartesian3.clone(camera.direction, scratch.direction);
  scratch.upReference = camera.up;
  Cartesian3.clone(camera.up, scratch.up);
  scratch.rightReference = camera.right;
  Cartesian3.clone(camera.right, scratch.right);

  scratch.transformReference = camera.transform;
  Matrix4.clone(camera.transform, scratch.transform);

  const frustum = camera.frustum;
  scratch.frustumReference = frustum;
  if (
    !defined(scratch.frustum) ||
    scratch.frustum.constructor !== frustum.constructor
  ) {
    scratch.frustum = frustum.clone();
  } else {
    frustum.clone(scratch.frustum);
  }
  scratch.hadFrustumXOffset = Object.hasOwn(frustum, "xOffset");
  scratch.frustumXOffset = frustum.xOffset;
  scratch.hadFrustumYOffset = Object.hasOwn(frustum, "yOffset");
  scratch.frustumYOffset = frustum.yOffset;

  const viewport = passState.viewport;
  scratch.viewportReference = viewport;
  BoundingRectangle.clone(viewport, scratch.viewport);
  scratch.cullingVolume = scratch.frameState.cullingVolume;

  scratch.hadSplitFlag = Object.hasOwn(scene, "_is2DViewportSplit");
  scratch.splitFlag = scene._is2DViewportSplit;
  scratch.hadLoadFlag = Object.hasOwn(scene, "_exec2DSceneFbLoad");
  scratch.loadFlag = scene._exec2DSceneFbLoad;
  scratch.hadDeferFlag = Object.hasOwn(scene, "_exec2DDeferComposite");
  scratch.deferFlag = scene._exec2DDeferComposite;
}

function recordViewportCleanupError(scratch, error) {
  if (!scratch.cleanupFailed) {
    scratch.cleanupFailed = true;
    scratch.cleanupError = error;
  }
}

function restoreViewportExecutionState(scratch) {
  const { scene, passState, camera } = scratch;

  // Each restoration is isolated. A hostile setter or failed uniform update
  // cannot strand a later split/load/defer flag, and the caller can preserve
  // an already-thrown render error instead of masking it with cleanup.
  try {
    camera._setTransform(scratch.transform);
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    camera._transform = scratch.transformReference;
    Matrix4.clone(scratch.transform, scratch.transformReference);
    camera._transformChanged = true;
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    camera.position = scratch.positionReference;
    Cartesian3.clone(scratch.position, scratch.positionReference);
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    camera.direction = scratch.directionReference;
    Cartesian3.clone(scratch.direction, scratch.directionReference);
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    camera.up = scratch.upReference;
    Cartesian3.clone(scratch.up, scratch.upReference);
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    camera.right = scratch.rightReference;
    Cartesian3.clone(scratch.right, scratch.rightReference);
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    camera.frustum = scratch.frustumReference;
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    scratch.frustum.clone(scratch.frustumReference);
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    restoreOwnProperty(
      scratch.frustumReference,
      "xOffset",
      scratch.hadFrustumXOffset,
      scratch.frustumXOffset,
    );
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    restoreOwnProperty(
      scratch.frustumReference,
      "yOffset",
      scratch.hadFrustumYOffset,
      scratch.frustumYOffset,
    );
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    passState.viewport = scratch.viewportReference;
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    BoundingRectangle.clone(scratch.viewport, scratch.viewportReference);
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    scratch.frameState.cullingVolume = scratch.cullingVolume;
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    restoreOwnProperty(
      scene,
      "_is2DViewportSplit",
      scratch.hadSplitFlag,
      scratch.splitFlag,
    );
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    restoreOwnProperty(
      scene,
      "_exec2DSceneFbLoad",
      scratch.hadLoadFlag,
      scratch.loadFlag,
    );
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    restoreOwnProperty(
      scene,
      "_exec2DDeferComposite",
      scratch.hadDeferFlag,
      scratch.deferFlag,
    );
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    if (scratch.uniformUpdateMode === "frame") {
      scratch.uniformState.update(scratch.frameState);
    } else {
      scratch.uniformState.updateCamera(camera);
    }
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
  try {
    setCpuScenePhaseForFrameState(scratch.frameState, "visibilityCommandPrep");
  } catch (error) {
    recordViewportCleanupError(scratch, error);
  }
}

/**
 * 2D/3D/VR viewport dispatch. Manages camera and frustum setup for each
 * viewport configuration, then delegates to SceneRenderer for command execution.
 *
 * Extracted from Scene.js (Phase 5 of decomposition plan).
 * @private
 */

function updateShadowMaps(scene) {
  const frameState = scene._frameState;
  const { passes, shadowState, shadowMaps } = frameState;
  const length = shadowMaps.length;

  const shadowsEnabled =
    length > 0 &&
    !passes.pick &&
    !passes.pickVoxel &&
    scene.mode === SceneMode.SCENE3D;
  if (shadowsEnabled !== shadowState.shadowsEnabled) {
    ++shadowState.lastDirtyTime;
    shadowState.shadowsEnabled = shadowsEnabled;
  }

  shadowState.lightShadowsEnabled = false;

  if (!shadowsEnabled) {
    return;
  }

  for (let j = 0; j < length; ++j) {
    if (shadowMaps[j] !== shadowState.shadowMaps[j]) {
      ++shadowState.lastDirtyTime;
      break;
    }
  }

  shadowState.shadowMaps.length = 0;
  shadowState.lightShadowMaps.length = 0;

  for (let i = 0; i < length; ++i) {
    const shadowMap = shadowMaps[i];
    shadowMap.update(frameState);

    shadowState.shadowMaps.push(shadowMap);

    if (shadowMap.fromLightSource) {
      shadowState.lightShadowMaps.push(shadowMap);
      shadowState.lightShadowsEnabled = true;
    }

    if (shadowMap.dirty) {
      ++shadowState.lastDirtyTime;
      shadowMap.dirty = false;
    }
  }
}

function updateAndRenderPrimitives(
  scene,
  includeNormalEnvironmentRefreshes = true,
) {
  const frameState = scene._frameState;

  setCpuScenePhase(scene, "primitiveTraversal");

  frameState.edgeVisibilityRequested = false;
  frameState.planarFillRequested = false;

  // WebGPU dynamic-environment managers are offered during primitive update,
  // but tileset selection only publishes final consumer demand later in that
  // same traversal. Collect those exact manager ticks and drain them below,
  // before PVS/draw execution. WebGL exposes no hook and stays immediate.
  const context = frameState.context;
  const collectingEnvironmentUpdates =
    context.beginEnvironmentMapUpdateCollection?.() === true;
  try {
    scene._groundPrimitives.update(frameState);
    scene._primitives.update(frameState);
  } finally {
    if (collectingEnvironmentUpdates) {
      context.endEnvironmentMapUpdateCollection();
    }
  }

  if (collectingEnvironmentUpdates) {
    // The first half of a split 2D frame drains HIGH work only. NORMAL jobs
    // remain queued until the final viewport can contribute or promote demand.
    setCpuScenePhase(scene, "computeShadows");
    context.drainEnvironmentMapUpdates(includeNormalEnvironmentRefreshes);
    setCpuScenePhase(scene, "primitiveTraversal");
  }

  if (
    frameState.edgeVisibilityRequested &&
    scene._enableEdgeVisibility === false
  ) {
    scene._enableEdgeVisibility = true;
    // Framebuffer setup already ran before primitive updates this frame.
    scene._view.edgeFramebuffer.update(
      scene._context,
      scene._view.viewport,
      scene._hdr,
    );
  }

  // True only while at least one planar fill primitive is rendering;
  // the request flag is renewed each frame by ModelSceneGraph.
  scene._enablePlanarFillId = frameState.planarFillRequested;

  updateDebugFrustumPlanes(scene);
  setCpuScenePhase(scene, "computeShadows");
  updateShadowMaps(scene);
  // WebGPU model and primitive effects groups are prepared before the current
  // light camera is fitted. Flush their deduplicated resource-preparation list now, after
  // ShadowMap.update() and before globe/color command execution. WebGL has no
  // such queue and falls through this optional backend hook.
  // Multi-view/override renders may provide a frame-local context that is not
  // `scene.context`. The queue was populated through `frameState.context`, so
  // flush that same owner or its refreshes remain stranded for this viewport.
  frameState.context.flushShadowReceiveUniformRefreshes?.();

  setCpuScenePhase(scene, "primitiveTraversal");
  if (scene._globe) {
    scene._globe.render(frameState);
  }
}

function executeWebVRCommands(
  scene,
  passState,
  backgroundColor,
  commandExecutor = executeCommands,
) {
  const scratch = acquireViewportExecutionScratch();
  let captureComplete = false;
  let hasPrimaryError = false;
  let primaryError;
  let cleanupFailed;
  let cleanupError;

  try {
    const view = scene._view;
    const camera = view.camera;
    const environmentState = scene._environmentState;
    const renderTranslucentDepthForPick =
      environmentState.renderTranslucentDepthForPick;

    updateAndRenderPrimitives(scene);

    setCpuScenePhase(scene, "visibilityCommandPrep");
    view.createPotentiallyVisibleSet(scene);

    setCpuScenePhase(scene, "computeShadows");
    executeComputeCommands(scene);

    if (!renderTranslucentDepthForPick) {
      executeShadowMapCastCommands(scene);
    }

    setCpuScenePhase(scene, "visibilityCommandPrep");
    captureViewportExecutionState(scratch, scene, passState, camera, "camera");
    captureComplete = true;

    const viewport = scratch.viewportReference;
    viewport.x = 0;
    viewport.y = 0;
    viewport.width = viewport.width * 0.5;

    const near = camera.frustum.near;
    const fo = near * (scene.focalLength ?? 5.0);
    const eyeSeparation = scene.eyeSeparation ?? fo / 30.0;
    const eyeTranslation = Cartesian3.multiplyByScalar(
      scratch.right,
      eyeSeparation * 0.5,
      scratch.eyeTranslation,
    );

    camera.frustum.aspectRatio = viewport.width / viewport.height;

    const offset = (0.5 * eyeSeparation * near) / fo;

    Cartesian3.add(scratch.position, eyeTranslation, camera.position);
    camera.frustum.xOffset = offset;

    setCpuScenePhase(scene, "rendererOverhead");
    commandExecutor(scene, passState);

    setCpuScenePhase(scene, "visibilityCommandPrep");
    viewport.x = viewport.width;

    Cartesian3.subtract(scratch.position, eyeTranslation, camera.position);
    camera.frustum.xOffset = -offset;

    setCpuScenePhase(scene, "rendererOverhead");
    commandExecutor(scene, passState);
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
  } finally {
    if (captureComplete) {
      restoreViewportExecutionState(scratch);
    } else {
      try {
        setCpuScenePhase(scene, "visibilityCommandPrep");
      } catch (error) {
        recordViewportCleanupError(scratch, error);
      }
    }
    cleanupFailed = scratch.cleanupFailed;
    cleanupError = scratch.cleanupError;
    releaseViewportExecutionScratch(scratch);
  }

  if (hasPrimaryError) {
    throw primaryError;
  }
  if (cleanupFailed) {
    throw cleanupError;
  }
}

function execute2DViewportCommands(
  scene,
  passState,
  viewportExecutor = executeCommandsInViewport,
) {
  const scratch = acquireViewportExecutionScratch();
  let captureComplete = false;
  let hasPrimaryError = false;
  let primaryError;
  let cleanupFailed;
  let cleanupError;

  try {
    const { camera } = scene;
    captureViewportExecutionState(scratch, scene, passState, camera, "frame");
    captureComplete = true;

    const frameState = scratch.frameState;
    const uniformState = scratch.uniformState;
    const viewport = BoundingRectangle.clone(
      scratch.viewport,
      scratch.workingViewport,
    );
    const maxCoord = scratch.maxCoord;
    scene.mapProjection.project(scratch.maxCartographic, maxCoord);

    passState.viewport = viewport;

    // Flag that the SCENE2D infinite-scroll wrap may split the frame
    // into two viewport halves. Default true (the else-if/else branches below
    // all split); the single-pass `if` branch resets it to false. Consumed by
    // `executeCommandsInViewport` to tell the WebGPU renderer to accumulate
    // both halves into one scene framebuffer.
    scene._is2DViewportSplit = true;

    camera._setTransform(Matrix4.IDENTITY);

    const viewportTransformation = Matrix4.computeViewportTransformation(
      viewport,
      0.0,
      1.0,
      scratch.viewportTransformation,
    );
    const projectionMatrix =
      typeof camera.frustum.getProjectionMatrix === "function"
        ? camera.frustum.getProjectionMatrix(scene.context.clipSpaceConvention)
        : camera.frustum.projectionMatrix;

    const x = camera.positionWC.y;
    const eyePoint = Cartesian3.fromElements(
      CesiumMath.sign(x) * maxCoord.x - x,
      0.0,
      -camera.positionWC.x,
      scratch.eyePoint,
    );
    const windowCoordinates = Transforms.pointToGLWindowCoordinates(
      projectionMatrix,
      viewportTransformation,
      eyePoint,
      scratch.windowCoordinates,
    );

    windowCoordinates.x = Math.floor(windowCoordinates.x);

    const viewportX = viewport.x;
    const viewportWidth = viewport.width;

    if (
      x === 0.0 ||
      windowCoordinates.x <= viewportX ||
      windowCoordinates.x >= viewportX + viewportWidth
    ) {
      // Single full-viewport render — no wrap split this frame.
      scene._is2DViewportSplit = false;
      viewportExecutor(true, scene, passState);
    } else if (
      Math.abs(viewportX + viewportWidth * 0.5 - windowCoordinates.x) < 1.0
    ) {
      viewport.width = windowCoordinates.x - viewport.x;

      camera.position.x *= CesiumMath.sign(camera.position.x);

      camera.frustum.right = 0.0;

      frameState.cullingVolume = camera.frustum.computeCullingVolume(
        camera.positionWC,
        camera.directionWC,
        camera.upWC,
      );
      uniformState.update(frameState);

      viewportExecutor(true, scene, passState);

      viewport.x = windowCoordinates.x;

      camera.position.x = -camera.position.x;

      camera.frustum.right = -camera.frustum.left;
      camera.frustum.left = 0.0;

      frameState.cullingVolume = camera.frustum.computeCullingVolume(
        camera.positionWC,
        camera.directionWC,
        camera.upWC,
      );
      uniformState.update(frameState);

      viewportExecutor(false, scene, passState);
    } else if (windowCoordinates.x > viewportX + viewportWidth * 0.5) {
      viewport.width = windowCoordinates.x - viewportX;

      const right = camera.frustum.right;
      camera.frustum.right = maxCoord.x - x;

      frameState.cullingVolume = camera.frustum.computeCullingVolume(
        camera.positionWC,
        camera.directionWC,
        camera.upWC,
      );
      uniformState.update(frameState);

      viewportExecutor(true, scene, passState);

      viewport.x = windowCoordinates.x;
      viewport.width = viewportX + viewportWidth - windowCoordinates.x;

      camera.position.x = -camera.position.x;

      camera.frustum.left = -camera.frustum.right;
      camera.frustum.right = right - camera.frustum.right * 2.0;

      frameState.cullingVolume = camera.frustum.computeCullingVolume(
        camera.positionWC,
        camera.directionWC,
        camera.upWC,
      );
      uniformState.update(frameState);

      viewportExecutor(false, scene, passState);
    } else {
      viewport.x = windowCoordinates.x;
      viewport.width = viewportX + viewportWidth - windowCoordinates.x;

      const left = camera.frustum.left;
      camera.frustum.left = -maxCoord.x - x;

      frameState.cullingVolume = camera.frustum.computeCullingVolume(
        camera.positionWC,
        camera.directionWC,
        camera.upWC,
      );
      uniformState.update(frameState);

      viewportExecutor(true, scene, passState);

      viewport.x = viewportX;
      viewport.width = windowCoordinates.x - viewportX;

      camera.position.x = -camera.position.x;

      camera.frustum.right = -camera.frustum.left;
      camera.frustum.left = left - camera.frustum.left * 2.0;

      frameState.cullingVolume = camera.frustum.computeCullingVolume(
        camera.positionWC,
        camera.directionWC,
        camera.upWC,
      );
      uniformState.update(frameState);

      viewportExecutor(false, scene, passState);
    }
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
  } finally {
    if (captureComplete) {
      restoreViewportExecutionState(scratch);
    }
    cleanupFailed = scratch.cleanupFailed;
    cleanupError = scratch.cleanupError;
    releaseViewportExecutionScratch(scratch);
  }

  if (hasPrimaryError) {
    throw primaryError;
  }
  if (cleanupFailed) {
    throw cleanupError;
  }
}

/**
 * Replaces the raw command list with the octree-visible and bypass commands.
 * The revision scan stays behind the opt-in gate and above the command-count
 * threshold, so disabled and small-list paths retain their existing work.
 *
 * @param {Scene} scene The scene being rendered.
 * @param {DrawCommand[]} commandList The commands emitted for this viewport.
 * @param {SceneOctree} octree The scene's spatial command index.
 * @param {FrameState.ShadowState} shadowState Current shadow state.
 * @returns {boolean} Whether pre-PVS shadow casters were captured.
 * @private
 */
function applySceneOctree(scene, commandList, octree, shadowState) {
  if (!octree.enabled) {
    return false;
  }

  const commandSetRevision =
    commandList.length >= octree.minCommandsForOctree
      ? octree.updateCommandSetRevision(commandList)
      : undefined;
  const buildResult = octree.build(
    commandList,
    scene.frameState.frameNumber,
    commandSetRevision,
  );
  if (!buildResult.useOctree) {
    return false;
  }

  collectPrePvsShadowCasters(commandList, shadowState, true);
  const prePvsShadowCastersCaptured = shadowState.shadowsEnabled === true;
  const cullingVolume = scene.frameState.cullingVolume;
  const occluder =
    scene.frameState.mode === SceneMode.SCENE3D
      ? scene.frameState.occluder
      : undefined;
  const visible = octree.collectVisible(cullingVolume, occluder);

  // Bypass carries the lunar route, commands without bounding volumes, and
  // commands whose resolved pass is neither OPAQUE nor TRANSLUCENT.
  commandList.length = 0;
  const bypassList = buildResult.bypassCommands;
  for (let i = 0; i < bypassList.length; i++) {
    commandList.push(bypassList[i]);
  }
  for (let i = 0; i < visible.length; i++) {
    commandList.push(visible[i]);
  }
  return prePvsShadowCastersCaptured;
}

/**
 * Execute the draw commands to render the scene into the viewport.
 * If this is the first viewport rendered, the framebuffers will be cleared
 * to the background color.
 *
 * After primitives update, the RenderScheduler assigns `materialSortId` only when
 * a consumer actually reads it this frame. The default render path does NOT
 * read it (opaque unsorted; translucent back-to-front ignores materialSortId);
 * only the opaque multi-level tiebreak used by the pick-pass front-to-back
 * sort, the WebGPU GPU sort-keys path, and any registered long-lived consumer
 * do — see the gating block below.
 */
function executeCommandsInViewport(firstViewport, scene, passState) {
  const view = scene._view;
  const { renderTranslucentDepthForPick } = scene._environmentState;

  beginSecondaryViewportSegment(firstViewport, scene);

  if (!firstViewport) {
    scene.frameState.commandList.length = 0;
  }

  updateAndRenderPrimitives(scene, !scene._is2DViewportSplit || !firstViewport);

  setCpuScenePhase(scene, "visibilityCommandPrep");

  // The layer buckets are not consumed by either renderer, so their duplicate
  // O(N log N) sort is opt-in. Even the linear stable
  // material-ID assignment on the default path is demand-gated — it does zero
  // per-command work unless a consumer actually reads `materialSortId` this
  // frame. The default render pass (opaque unsorted, translucent back-to-front)
  // never reads it; only the pick-pass front-to-back material tiebreak, the
  // WebGPU GPU sort-keys path (`gpuCullingHint !== 'never'`), and any
  // registered long-lived consumer do.
  const scheduler = scene._renderScheduler;
  const cmdList = scene.frameState.commandList;
  if (scheduler.enabled) {
    const cmdCount = cmdList.length;
    for (let ci = 0; ci < cmdCount; ci++) {
      const cmd = cmdList[ci];
      scheduler.binCommand(cmd, cmd.pass === Pass.TRANSLUCENT);
    }

    // SORT-FULL: Sort all layer buckets after binning completes.
    // This applies per-layer sort modes (MATERIAL_MESH, BACK_TO_FRONT, etc.)
    // to the commands within each render layer.
    scheduler.sortAllLayers(scene.frameState.camera.positionWC);
  } else {
    const materialIdConsumerDemanded =
      // Pick/depth passes sort translucent commands front-to-back, which uses
      // materialSortId as a tiebreaker (CommandSorter.frontToBack).
      scene.frameState.passes.render !== true ||
      // WebGPU GPU sort-keys packs materialSortId when GPU culling is armed.
      (defined(scene.gpuCullingHint) && scene.gpuCullingHint !== "never");
    scheduler.maintainMaterialSortIds(cmdList, materialIdConsumerDemanded);
  }

  const octree = scheduler.octree;
  const occlusionCulling = scheduler.occlusionCulling;
  const shadowState = scene.frameState.shadowState;
  // Every viewport starts with an empty side channel. Populate it only if a
  // camera-only filter actually removes/reorders the command list.
  collectPrePvsShadowCasters(cmdList, shadowState, false);
  let prePvsShadowCastersCaptured = false;

  // Octree-accelerated PVS when enabled and command count exceeds threshold
  if (octree.enabled) {
    prePvsShadowCastersCaptured = applySceneOctree(
      scene,
      cmdList,
      octree,
      shadowState,
    );
  }

  // Occlusion culling (opt-in, requires compute shader support)
  if (occlusionCulling.enabled) {
    occlusionCulling.beginFrame(null);
    const occResult = occlusionCulling.testCommands(
      scene.frameState.commandList,
    );
    // When results are ready, only pass visible commands forward.
    // When not ready (async), all commands pass through (conservative).
    if (occResult.occluded.length > 0) {
      if (!prePvsShadowCastersCaptured) {
        collectPrePvsShadowCasters(cmdList, shadowState, true);
      }
      scene.frameState.commandList.length = 0;
      for (let oi = 0; oi < occResult.visible.length; oi++) {
        scene.frameState.commandList.push(occResult.visible[oi]);
      }
    }
  }

  view.createPotentiallyVisibleSet(scene);

  if (firstViewport) {
    setCpuScenePhase(scene, "computeShadows");
    executeComputeCommands(scene);
    if (!renderTranslucentDepthForPick) {
      executeShadowMapCastCommands(scene);
    }
    setCpuScenePhase(scene, "visibilityCommandPrep");
  }

  // Derive the WebGPU 2D-wrap accumulation flags for this pass.
  // WebGL ignores them (it clears framebuffers per `firstViewport` directly).
  // For the WebGPU renderer (SceneRenderer.executeCommands → alternate renderer):
  //   - `_exec2DSceneFbLoad` (true on the SECOND half): open the scene FB with
  //     loadOp="load" so the first half's draws survive.
  //   - `_exec2DDeferComposite` (true on the FIRST half of a split): skip the
  //     post-process blit so the half just accumulates; the second half blits
  //     the fully-accumulated FB once.
  // A single full-viewport render (`_is2DViewportSplit` false) keeps both false
  // → unchanged clear+blit behavior.
  scene._exec2DSceneFbLoad = !firstViewport;
  scene._exec2DDeferComposite =
    scene._is2DViewportSplit === true && firstViewport;

  setCpuScenePhase(scene, "rendererOverhead");
  executeCommands(scene, passState);

  setCpuScenePhase(scene, "visibilityCommandPrep");

  // ── GPU-side Hi-Z occlusion dispatch ──────────────────────────────
  //
  // After executeCommands the depth attachment is populated. End the
  // active render pass, dispatch the Hi-Z pyramid build + occlusion
  // test compute passes on the same command encoder, then resume the
  // render pass (if needed for overlays/post-processing downstream).
  //
  // The OcclusionCulling.dispatchGPU method routes through the feature
  // renderer so this code stays backend-agnostic — the encoder and
  // depth view are opaque handles that only the dispatcher understands.
  //
  // scheduleReadback is fire-and-forget: the async mapAsync resolves
  // before the NEXT frame's testCommands() call reads the visibility
  // bits, closing the one-frame-latency loop.
  if (occlusionCulling.enabled) {
    setCpuScenePhase(scene, "computeShadows");
    const context = scene.context;
    const encoder = context.currentCommandEncoder;
    const depthView = context.depthOnlyTextureView;

    if (encoder && depthView) {
      // Lazy initialization on first frame with depth available.
      if (!occlusionCulling.isInitialized) {
        occlusionCulling.initialize(
          context,
          context.drawingBufferWidth,
          context.drawingBufferHeight,
        );
      }

      if (occlusionCulling.isInitialized) {
        context.endCurrentRenderPass();

        const camera = scene.frameState.camera;
        const frustum = camera.frustum;
        const us = context.uniformState;
        const useRte =
          defined(us.viewProjectionRelativeToEye) && defined(us.cameraPosition);
        const logDepthEnabled = Boolean(
          context._logDepthWriteEnabled && scene.frameState.useLogDepth,
        );
        const log2Far =
          logDepthEnabled && frustum.far > frustum.near
            ? Math.log2(frustum.far - frustum.near + 1.0)
            : 0.0;
        const projScaleY =
          defined(us.projection) && us.projection[5] > 0.0
            ? Math.abs(us.projection[5])
            : 1.0;
        occlusionCulling.dispatchGPU(
          encoder,
          depthView,
          {
            viewProjection: useRte
              ? us.viewProjectionRelativeToEye
              : us.viewProjection,
            cameraPosition: useRte ? us.cameraPosition : undefined,
            projScaleY,
            screenWidth: context.drawingBufferWidth,
            screenHeight: context.drawingBufferHeight,
            nearPlane: frustum.near,
            farPlane: frustum.far,
            logDepthEnabled,
            logDepthFactor: log2Far > 0.0 ? 1.0 / log2Far : 0.0,
          },
          scene.frameState.frameNumber,
        );

        occlusionCulling.scheduleReadback();

        context.resumeDefaultRenderPass();
      }
    }
    setCpuScenePhase(scene, "visibilityCommandPrep");
  }
}

/**
 * Establish the explicit-backend ordering boundary before a wrapped second
 * viewport updates resources. Use the frame-local context: override/capture
 * renders may intentionally differ from `scene.context`, and that is the
 * encoder which owns the commands recorded by this viewport.
 *
 * @private
 */
function beginSecondaryViewportSegment(firstViewport, scene) {
  if (!firstViewport && scene._is2DViewportSplit === true) {
    setCpuScenePhase(scene, "contextEndSubmit");
    scene.frameState.context.beginSecondaryViewport?.();
    setCpuScenePhase(scene, "visibilityCommandPrep");
  }
}

/**
 * Capture active shadow casters before optional camera-only visibility filters
 * mutate the command list. View later merges only filtered-out candidates into
 * the shadow list; these references never re-enter camera bins.
 *
 * The target array and dedupe Set are frame-owned and reused. When capture is
 * not required or shadows are off, this is a constant-time reset.
 *
 * @param {Array} commandList The pre-filter command list.
 * @param {FrameState.ShadowState} shadowState Current shadow state.
 * @param {boolean} captureRequired Whether a camera filter will mutate the
 * command list before View's PVS walk.
 * @returns {DrawCommand[]} The reusable candidate array.
 * @private
 */
function collectPrePvsShadowCasters(commandList, shadowState, captureRequired) {
  const candidates = shadowState.prePvsCasterCommands;
  const candidateSet = shadowState.prePvsCasterCommandSet;
  candidates.length = 0;
  candidateSet.clear();
  if (!captureRequired || shadowState.shadowsEnabled !== true) {
    return candidates;
  }

  for (let i = 0; i < commandList.length; i++) {
    const command = commandList[i];
    if (
      command.castShadows === true &&
      isShadowedPass[command.pass] === true &&
      !candidateSet.has(command)
    ) {
      candidateSet.add(command);
      candidates.push(command);
    }
  }
  candidateSet.clear();
  return candidates;
}

export {
  beginSecondaryViewportSegment,
  collectPrePvsShadowCasters,
  executeCommandsInViewport,
  execute2DViewportCommands,
  executeWebVRCommands,
  updateAndRenderPrimitives,
};

// Namespace default export for build system barrel compatibility
const ViewportExecutor = {
  executeCommandsInViewport,
  execute2DViewportCommands,
  executeWebVRCommands,
  updateAndRenderPrimitives,
};
export default ViewportExecutor;
