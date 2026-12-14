import {
  BoundingSphere,
  Cartesian3,
  Cartographic,
  Check,
  defined,
  Ellipsoid,
  IntersectionTests,
  Interval,
  Matrix4,
  oneTimeWarning,
  Ray,
} from "@cesium/core";
import Credit from "../Core/Credit.js";
import ClearCommand from "../Renderer/ClearCommand.js";
import Pass from "../Renderer/Pass.js";
import RenderState from "../Renderer/RenderState.js";
import Cesium3DTileContentState from "./Cesium3DTileContentState.js";
import Cesium3DTilesetStatistics from "./Cesium3DTilesetStatistics.js";
import LabelCollection from "./LabelCollection.js";
import { refreshModel3DTileStatePacket } from "./Model/Model3DTileStatePacket.js";
import SceneMode from "./SceneMode.js";
import StencilConstants from "./StencilConstants.js";
import {
  processUpdateHeight,
  requestTiles,
  updateTileDebugLabels,
} from "./Cesium3DTilesetRequestAndProcess.js";

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {FrameState} frameState
 * @param {object} passOptions
 */
function updateTiles(tileset, frameState, passOptions) {
  tileset._styleEngine.applyStyle(tileset);
  tileset._styleApplied = true;

  // Collapse broad tileset-to-model state propagation to one
  // comparison packet per pass. tileVisible is allowed to mutate renderer
  // state for the tile about to update, so listener-bearing tiles refresh the
  // packet again immediately after their callback.
  refreshModel3DTileStatePacket(tileset);

  const { commandList, context } = frameState;
  const numberOfInitialCommands = commandList.length;
  const selectedTiles = tileset._selectedTiles;

  const bivariateVisibilityTest =
    tileset.isSkippingLevelOfDetail &&
    tileset._hasMixedContent &&
    context.stencilBuffer &&
    selectedTiles.length > 0;

  tileset._backfaceCommands.length = 0;

  if (bivariateVisibilityTest) {
    if (!defined(tileset._stencilClearCommand)) {
      tileset._stencilClearCommand = new ClearCommand({
        stencil: 0,
        pass: Pass.CESIUM_3D_TILE,
        renderState: RenderState.fromCache({
          stencilMask: StencilConstants.SKIP_LOD_MASK,
        }),
      });
    }
    commandList.push(tileset._stencilClearCommand);
  }

  const { statistics, tileVisible } = tileset;
  const isRender = passOptions.isRender;
  const tileVisibleCanMutateState =
    isRender && tileVisible.numberOfListeners > 0;
  const lengthBeforeUpdate = commandList.length;

  for (let i = 0; i < selectedTiles.length; ++i) {
    const tile = selectedTiles[i];
    // Raise the tileVisible event before update in case the tileVisible event
    // handler makes changes that update needs to apply to WebGL resources
    if (isRender) {
      tileVisible.raiseEvent(tile);
      if (tileVisibleCanMutateState) {
        refreshModel3DTileStatePacket(tileset);
      }
    }
    processUpdateHeight(tileset, tile, frameState);
    tile.update(tileset, frameState, passOptions);
    statistics.incrementSelectionCounts(tile.content);
    ++statistics.selected;
  }
  const emptyTiles = tileset._emptyTiles;
  for (let i = 0; i < emptyTiles.length; ++i) {
    const tile = emptyTiles[i];
    tile.update(tileset, frameState, passOptions);
  }

  let addedCommandsLength = commandList.length - lengthBeforeUpdate;

  tileset._backfaceCommands.trim();

  if (bivariateVisibilityTest) {
    /*
     * Consider 'effective leaf' tiles as selected tiles that have no selected descendants. They may have children,
     * but they are currently our effective leaves because they do not have selected descendants. These tiles
     * are those where with tile._finalResolution === true.
     * Let 'unresolved' tiles be those with tile._finalResolution === false.
     *
     * 1. Render just the backfaces of unresolved tiles in order to lay down z
     * 2. Render all frontfaces wherever tile._selectionDepth > stencilBuffer.
     *    Replace stencilBuffer with tile._selectionDepth, when passing the z test.
     *    Because children are always drawn before ancestors {@link Cesium3DTilesetTraversal#traverseAndSelect},
     *    this effectively draws children first and does not draw ancestors if a descendant has already
     *    been drawn at that pixel.
     *    Step 1 prevents child tiles from appearing on top when they are truly behind ancestor content.
     *    If they are behind the backfaces of the ancestor, then they will not be drawn.
     *
     * NOTE: Step 2 sometimes causes visual artifacts when backfacing child content has some faces that
     * partially face the camera and are inside of the ancestor content. Because they are inside, they will
     * not be culled by the depth writes in Step 1, and because they partially face the camera, the stencil tests
     * will draw them on top of the ancestor content.
     *
     * NOTE: Because we always render backfaces of unresolved tiles, if the camera is looking at the backfaces
     * of an object, they will always be drawn while loading, even if backface culling is enabled.
     */

    const backfaceCommands = tileset._backfaceCommands.values;
    const backfaceCommandsLength = backfaceCommands.length;

    commandList.length += backfaceCommandsLength;

    // copy commands to the back of the commandList
    for (let i = addedCommandsLength - 1; i >= 0; --i) {
      commandList[lengthBeforeUpdate + backfaceCommandsLength + i] =
        commandList[lengthBeforeUpdate + i];
    }

    // move backface commands to the front of the commandList
    for (let i = 0; i < backfaceCommandsLength; ++i) {
      commandList[lengthBeforeUpdate + i] = backfaceCommands[i];
    }
  }

  // Number of commands added by each update above
  addedCommandsLength = commandList.length - numberOfInitialCommands;
  statistics.numberOfCommands = addedCommandsLength;

  if (!isRender) {
    return;
  }

  // Only run EDL if simple attenuation is on
  if (
    tileset.pointCloudShading.attenuation &&
    tileset.pointCloudShading.eyeDomeLighting &&
    addedCommandsLength > 0
  ) {
    tileset._pointCloudEyeDomeLighting.update(
      frameState,
      numberOfInitialCommands,
      tileset.pointCloudShading,
      tileset.boundingSphere,
    );
  }

  if (
    tileset.debugShowGeometricError ||
    tileset.debugShowRenderingStatistics ||
    tileset.debugShowMemoryUsage ||
    tileset.debugShowUrl
  ) {
    if (!defined(tileset._tileDebugLabels)) {
      tileset._tileDebugLabels = new LabelCollection();
    }
    updateTileDebugLabels(tileset, frameState);
  } else {
    tileset._tileDebugLabels =
      tileset._tileDebugLabels && tileset._tileDebugLabels.destroy();
  }
}

const scratchStack = [];

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {Cesium3DTile} tile
 */
function destroySubtree(tileset, tile) {
  const root = tile;
  const stack = scratchStack;
  stack.push(tile);
  while (stack.length > 0) {
    tile = stack.pop();
    const children = tile._children;
    for (let i = 0; i < children.length; ++i) {
      stack.push(children[i]);
    }
    if (tile !== root) {
      destroyTile(tileset, tile);
      --tileset._statistics.numberOfTilesTotal;
    }
  }
  root.children = [];
}

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {Cesium3DTile} tile
 */
function unloadTile(tileset, tile) {
  tileset.tileUnload.raiseEvent(tile);
  tileset._statistics.decrementLoadCounts(tile.content);
  --tileset._statistics.numberOfTilesWithContentReady;
  tile.unloadContent();

  // Explicit tiles never create implicit children, so they are never candidates.
  const parent = tile.parent;
  if (defined(parent) && parent._implicitChildrenCreated) {
    tileset._releaseCandidateTiles.add(parent);
  }
}

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {Cesium3DTile} tile
 */
function destroyTile(tileset, tile) {
  tileset._cache.unloadTile(tileset, tile, unloadTile);
  tile.destroy();
}

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {FrameState} frameState
 */
function raiseLoadProgressEvent(tileset, frameState) {
  const statistics = tileset._statistics;
  const statisticsLast = tileset._statisticsLast;

  const numberOfPendingRequests = statistics.numberOfPendingRequests;
  const numberOfTilesProcessing = statistics.numberOfTilesProcessing;
  const lastNumberOfPendingRequest = statisticsLast.numberOfPendingRequests;
  const lastNumberOfTilesProcessing = statisticsLast.numberOfTilesProcessing;

  Cesium3DTilesetStatistics.clone(statistics, statisticsLast);

  const progressChanged =
    numberOfPendingRequests !== lastNumberOfPendingRequest ||
    numberOfTilesProcessing !== lastNumberOfTilesProcessing;

  if (progressChanged) {
    frameState.afterRender.push(function () {
      tileset.loadProgress.raiseEvent(
        numberOfPendingRequests,
        numberOfTilesProcessing,
      );

      return true;
    });
  }

  tileset._tilesLoaded =
    statistics.numberOfPendingRequests === 0 &&
    statistics.numberOfTilesProcessing === 0 &&
    statistics.numberOfAttemptedRequests === 0;

  // Events are raised (added to the afterRender queue) here since promises
  // may resolve outside of the update loop that then raise events, e.g.,
  // model's readyEvent
  if (progressChanged && tileset._tilesLoaded) {
    frameState.afterRender.push(function () {
      tileset.allTilesLoaded.raiseEvent();
      return true;
    });
    if (!tileset._initialTilesLoaded) {
      tileset._initialTilesLoaded = true;
      frameState.afterRender.push(function () {
        tileset.initialTilesLoaded.raiseEvent();
        return true;
      });
    }
  }
}

/**
 * @private
 * @param {Cesium3DTileset} tileset
 */
function resetMinimumMaximum(tileset) {
  tileset._heatmap.resetMinimumMaximum();
  tileset._minimumPriority.depth = Number.MAX_VALUE;
  tileset._maximumPriority.depth = -Number.MAX_VALUE;
  tileset._minimumPriority.foveatedFactor = Number.MAX_VALUE;
  tileset._maximumPriority.foveatedFactor = -Number.MAX_VALUE;
  tileset._minimumPriority.distance = Number.MAX_VALUE;
  tileset._maximumPriority.distance = -Number.MAX_VALUE;
  tileset._minimumPriority.reverseScreenSpaceError = Number.MAX_VALUE;
  tileset._maximumPriority.reverseScreenSpaceError = -Number.MAX_VALUE;
}

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {FrameState} frameState
 */
function detectModelMatrixChanged(tileset, frameState) {
  if (
    frameState.frameNumber === tileset._updatedModelMatrixFrame &&
    defined(tileset._previousModelMatrix)
  ) {
    return;
  }

  tileset._updatedModelMatrixFrame = frameState.frameNumber;
  tileset._modelMatrixChanged = !Matrix4.equals(
    tileset.modelMatrix,
    tileset._previousModelMatrix,
  );
  if (tileset._modelMatrixChanged) {
    tileset._previousModelMatrix = Matrix4.clone(
      tileset.modelMatrix,
      tileset._previousModelMatrix,
    );
  }
}

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {FrameState} frameState
 * @param {Cesium3DTilesetStatistics} passStatistics
 * @param {object} passOptions
 * @returns {boolean}
 */
function update(tileset, frameState, passStatistics, passOptions) {
  if (frameState.mode === SceneMode.MORPHING) {
    return false;
  }

  if (!defined(tileset._root)) {
    return false;
  }

  const statistics = tileset._statistics;
  statistics.clear();

  // Resets the visibility check for each pass
  ++tileset._updatedVisibilityFrame;

  // Update any tracked min max values
  resetMinimumMaximum(tileset);

  detectModelMatrixChanged(tileset, frameState);
  tileset._cullRequestsWhileMoving =
    tileset.cullRequestsWhileMoving && !tileset._modelMatrixChanged;

  const ready = tileset
    .getTraversal(passOptions)
    .selectTiles(tileset, frameState);

  if (passOptions.isRender) {
    updateEnvironmentMapForSelectedConsumers(tileset, frameState);
  }

  if (passOptions.requestTiles) {
    requestTiles(tileset);
  }

  updateTiles(tileset, frameState, passOptions);

  // Update pass statistics
  Cesium3DTilesetStatistics.clone(statistics, passStatistics);

  if (passOptions.isRender) {
    const credits = tileset._credits;
    if (defined(credits) && statistics.selected !== 0) {
      for (let i = 0; i < credits.length; ++i) {
        const credit = credits[i];
        frameState.creditDisplay.addCreditToNextFrame(credit);
      }
    }
  }

  return ready;
}

/**
 * Report how many consumers the current render traversal selected for the
 * tileset-owned environment map. Selection is only known here, after
 * selectTiles and before tile/model draw commands are emitted.
 *
 * Demand may reorder bounded WebGPU refresh work, never skip it. The manager
 * itself is still offered unconditionally once per render pass in
 * Cesium3DTileset#updateForPass, because its generation state machine spans
 * multiple frames and owns its own reset trigger — gating that tick on
 * selection (or on `show`) would freeze a partially generated map and defer the
 * sun-moved regeneration that consumers need on re-show.
 *
 * @private
 */
function updateEnvironmentMapForSelectedConsumers(
  tileset,
  frameState,
  selectedConsumerCount = tileset._selectedTiles.length,
) {
  const context = frameState.context;
  if (typeof context?.recordEnvironmentMapDemand !== "function") {
    return;
  }

  context.recordEnvironmentMapDemand(
    tileset._environmentMapManager,
    selectedConsumerCount > 0 ? "demanded" : "proven-none",
    "tileset-selection",
    selectedConsumerCount,
  );
}

/**
 * Records explicit zero demand when a render pass cannot reach tileset
 * traversal and its final selected-consumer registration.
 *
 * @private
 * @returns {boolean} Whether traversal is skipped and zero demand was
 *          recorded.
 */
function recordEnvironmentMapNoDemandForSkippedTraversal(tileset, frameState) {
  const traversalSkipped =
    !tileset.show ||
    !defined(tileset._root) ||
    frameState.mode === SceneMode.MORPHING;
  if (!traversalSkipped) {
    return false;
  }

  updateEnvironmentMapForSelectedConsumers(tileset, frameState, 0);
  return true;
}

function createCredits(tileset) {
  let credits = tileset._credits;
  if (!defined(credits)) {
    credits = [];
  }
  credits.length = 0;

  if (defined(tileset.resource.credits)) {
    tileset.resource.credits.forEach((credit) => {
      credits.push(Credit.clone(credit));
    });
  }

  const assetExtras = tileset.asset.extras;
  if (
    defined(assetExtras) &&
    defined(assetExtras.cesium) &&
    defined(assetExtras.cesium.credits)
  ) {
    const extraCredits = assetExtras.cesium.credits;
    for (let i = 0; i < extraCredits.length; ++i) {
      const credit = extraCredits[i];
      credits.push(new Credit(credit.html));
    }
  }

  credits.forEach(
    (credit) =>
      (credit.showOnScreen =
        credit.showOnScreen || tileset._showCreditsOnScreen),
  );

  tileset._credits = credits;
}

const scratchGetHeightRay = new Ray();
const scratchIntersection = new Cartesian3();
const scratchGetHeightCartographic = new Cartographic();

const scratchSphereIntersection = new Interval();
const scratchPickIntersection = new Cartesian3();

function getTilesetHeight(tileset, cartographic, scene) {
  //>>includeStart('debug', pragmas.debug);
  Check.typeOf.object("cartographic", cartographic);
  Check.typeOf.object("scene", scene);
  //>>includeEnd('debug');

  let ellipsoid = scene.ellipsoid;
  if (!defined(ellipsoid)) {
    ellipsoid = Ellipsoid.WGS84;
  }

  const ray = scratchGetHeightRay;
  const position = ellipsoid.cartographicToCartesian(
    cartographic,
    ray.direction,
  );
  Cartesian3.normalize(ray.direction, ray.direction);

  ray.direction = Cartesian3.normalize(position, ray.direction);
  ray.direction = Cartesian3.negate(position, ray.direction);
  ray.origin = Cartesian3.multiplyByScalar(
    ray.direction,
    -2 * ellipsoid.maximumRadius,
    ray.origin,
  );

  const intersection = tileset.pick(ray, scene.frameState, scratchIntersection);
  if (!defined(intersection)) {
    return;
  }

  return ellipsoid.cartesianToCartographic(
    intersection,
    scratchGetHeightCartographic,
  )?.height;
}

/**
 * Calls the callback when a new tile is rendered that contains the given cartographic. The only parameter
 * is the cartographic position on the tile.
 *
 * @private
 *
 * @param {Scene} scene The scene where visualization is taking place.
 * @param {Cartographic} cartographic The cartographic position.
 * @param {Function} callback The function to be called when a new tile is loaded.
 * @param {Ellipsoid} [ellipsoid=Ellipsoid.WGS84] The ellipsoid to use.
 * @returns {Function} The function to remove this callback from the quadtree.
 */
function updateTilesetHeight(tileset, cartographic, callback, ellipsoid) {
  ellipsoid = ellipsoid ?? Ellipsoid.WGS84;

  const object = {
    positionCartographic: cartographic,
    ellipsoid: ellipsoid,
    callback: callback,
    invoked: false,
  };

  const removeCallback = () => {
    const addedCallbacks = tileset._addHeightCallbacks;
    const length = addedCallbacks.length;
    for (let i = 0; i < length; ++i) {
      if (addedCallbacks[i] === object) {
        addedCallbacks.splice(i, 1);
        break;
      }
    }

    if (object.callback) {
      object.callback = undefined;
    }
  };

  tileset._addHeightCallbacks.push(object);
  return removeCallback;
}

/**
 * Find an intersection between a ray and the tileset surface that was rendered. The ray must be given in world coordinates.
 *
 * @param {Ray} ray The ray to test for intersection.
 * @param {FrameState} frameState The frame state.
 * @param {Cartesian3|undefined} [result] The intersection or <code>undefined</code> if none was found.
 * @returns {Cartesian3|undefined} The intersection or <code>undefined</code> if none was found.
 *
 * @private
 */
function pickTileset(tileset, ray, frameState, result) {
  if (!frameState.context.webgl2 && !tileset._enablePick) {
    return;
  }

  const selectedTiles = tileset._selectedTiles;
  const selectedLength = selectedTiles.length;
  const candidates = [];

  for (let i = 0; i < selectedLength; ++i) {
    const tile = selectedTiles[i];
    const boundsIntersection = IntersectionTests.raySphere(
      ray,
      tile.contentBoundingVolume.boundingSphere,
      scratchSphereIntersection,
    );
    if (!defined(boundsIntersection) || !defined(tile.content)) {
      continue;
    }

    candidates.push(tile);
  }

  const length = candidates.length;
  candidates.sort((a, b) => {
    const aDist = BoundingSphere.distanceSquaredTo(
      a.contentBoundingVolume.boundingSphere,
      ray.origin,
    );
    const bDist = BoundingSphere.distanceSquaredTo(
      b.contentBoundingVolume.boundingSphere,
      ray.origin,
    );

    return aDist - bDist;
  });

  let intersection;
  for (let i = 0; i < length; ++i) {
    const tile = candidates[i];
    const candidate = tile.content.pick(
      ray,
      frameState,
      scratchPickIntersection,
    );

    if (defined(candidate)) {
      intersection = Cartesian3.clone(candidate, result);
      return intersection;
    }
  }
}

/**
 * Returns true if the given glTF extension is used by this tileset.
 * <br/><br/>
 * Relies on the <code>3DTILES_content_gltf</code> extension and will return
 * false if that extension is not used.
 *
 * @param {string} gltfExtensionName The name of the glTF extension to check.
 * @returns {boolean} <code>true</code> if the glTF extension is used by this tileset; otherwise, <code>false</code>.
 *
 * @private
 */
function isTilesetGltfExtensionUsed(tileset, gltfExtensionName) {
  if (tileset.hasExtension("3DTILES_content_gltf")) {
    if (!defined(tileset.extensions)) {
      return false;
    }
    const extensionsUsed =
      tileset.extensions["3DTILES_content_gltf"]?.extensionsUsed;

    if (!defined(extensionsUsed)) {
      return false;
    }

    return extensionsUsed.includes(gltfExtensionName);
  }

  return false;
}

/**
 * Returns true if the given glTF extension is used and required by this tileset.
 * <br/><br/>
 * Relies on the <code>3DTILES_content_gltf</code> extension and will return
 * <code>false</code> if that extension is not used.
 *
 * @param {string} gltfExtensionName The name of the glTF extension to check.
 * @returns {boolean} <code>true</code> if the glTF extension is required by this tileset; otherwise, <code>false</code>.
 *
 * @private
 */
function isTilesetGltfExtensionRequired(tileset, gltfExtensionName) {
  if (tileset.isGltfExtensionUsed(gltfExtensionName)) {
    const extensionsRequired =
      tileset.extensions["3DTILES_content_gltf"].extensionsRequired;

    if (!defined(extensionsRequired)) {
      return false;
    }

    return extensionsRequired.includes(gltfExtensionName);
  }

  return false;
}

function sortTilesByPriority(a, b) {
  return a._priority - b._priority;
}

/**
 * Adjusts the screen space error so the number of tiles needed fits in memory.
 *
 * @private
 * @param {Cesium3DTileset} tileset The tileset whose screen space error is adjusted.
 * @param {FrameState} frameState The current frame state.
 * @param {boolean} memoryExceeded Whether tile processing stopped because the tileset ran out of memory.
 */
function updateMemoryAdjustedScreenSpaceError(
  tileset,
  frameState,
  memoryExceeded,
) {
  if (tileset._memoryAdjustedScreenSpaceErrorHeld) {
    const viewChanged = !Matrix4.equals(
      frameState.camera.viewMatrix,
      tileset._memoryAdjustedScreenSpaceErrorViewMatrix,
    );
    if (viewChanged || tileset._modelMatrixChanged) {
      tileset._memoryAdjustedScreenSpaceErrorHeld = false;
    }
  }

  const memoryAvailable = tileset.totalMemoryUsageInBytes < tileset.cacheBytes;
  if (memoryAvailable && !tileset._memoryAdjustedScreenSpaceErrorHeld) {
    decreaseScreenSpaceError(tileset);
  } else if (memoryExceeded) {
    increaseScreenSpaceError(tileset, frameState);
  }
}

/**
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {FrameState} frameState
 */
function increaseScreenSpaceError(tileset, frameState) {
  //>>includeStart('debug', pragmas.debug);
  oneTimeWarning(
    "increase-screenSpaceError",
    `The tiles needed to meet maximumScreenSpaceError would use more memory than allocated for this tileset.
    The tileset will be rendered with a larger screen space error (see memoryAdjustedScreenSpaceError).
    Consider using larger values for cacheBytes and maximumCacheOverflowBytes.`,
  );
  //>>includeEnd('debug');

  tileset._memoryAdjustedScreenSpaceError *= 1.02;
  tileset._memoryAdjustedScreenSpaceErrorHeld = true;
  Matrix4.clone(
    frameState.camera.viewMatrix,
    tileset._memoryAdjustedScreenSpaceErrorViewMatrix,
  );
  const tiles = tileset._processingQueue;
  for (let i = 0; i < tiles.length; ++i) {
    tiles[i].updatePriority();
  }
  tiles.sort(sortTilesByPriority);
}

function decreaseScreenSpaceError(tileset) {
  tileset._memoryAdjustedScreenSpaceError = Math.max(
    tileset.memoryAdjustedScreenSpaceError / 1.02,
    tileset.maximumScreenSpaceError,
  );
}

/**
 * Releases every implicit tile below the given tile, unless any of them has
 * content loaded or loading. The given tile is kept: its parent still lists it,
 * and it creates its children again if the traversal returns to it.
 *
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {Cesium3DTile} tile
 * @returns {boolean} Whether the tiles were released.
 */
function releaseDescendantsIfUnused(tileset, tile) {
  const descendants = tile._children.slice();
  for (let i = 0; i < descendants.length; ++i) {
    const descendant = descendants[i];
    const state = descendant._contentState;
    // Empty tiles are READY without holding any content.
    const hasContent =
      !descendant.hasEmptyContent &&
      (state === Cesium3DTileContentState.LOADING ||
        state === Cesium3DTileContentState.PROCESSING ||
        state === Cesium3DTileContentState.READY ||
        state === Cesium3DTileContentState.EXPIRED);
    if (hasContent) {
      return false;
    }
    const children = descendant._children;
    for (let j = 0; j < children.length; ++j) {
      descendants.push(children[j]);
    }
  }

  for (let i = 0; i < descendants.length; ++i) {
    destroyTile(tileset, descendants[i]);
  }
  tileset._statistics.numberOfTilesTotal -= descendants.length;
  tile._children.length = 0;
  tile._implicitChildrenCreated = false;
  return true;
}

/**
 * Releases the implicit tiles below the branches whose content the cache
 * unloaded. They are created again if the traversal returns to them.
 *
 * @private
 * @param {Cesium3DTileset} tileset
 * @param {FrameState} frameState
 */
function releaseImplicitTiles(tileset, frameState) {
  const candidates = tileset._releaseCandidateTiles;
  const retained = [];
  for (const tile of candidates) {
    candidates.delete(tile);
    // The tile may have been released or destroyed since it was added.
    if (!tile._implicitChildrenCreated) {
      continue;
    }

    // A branch the traversal visited this frame is checked again next frame.
    const visitedThisFrame = tile._children.some(
      (child) => child._touchedFrame === frameState.frameNumber,
    );
    if (visitedThisFrame) {
      retained.push(tile);
      continue;
    }

    const parent = tile.parent;
    if (
      releaseDescendantsIfUnused(tileset, tile) &&
      defined(parent) &&
      parent._implicitChildrenCreated
    ) {
      // Releasing this branch may leave the level above it releasable too.
      candidates.add(parent);
    }
  }

  for (const tile of retained) {
    candidates.add(tile);
  }
}

export {
  updateTiles,
  destroySubtree,
  unloadTile,
  destroyTile,
  updateMemoryAdjustedScreenSpaceError,
  releaseImplicitTiles,
  raiseLoadProgressEvent,
  resetMinimumMaximum,
  detectModelMatrixChanged,
  update,
  updateEnvironmentMapForSelectedConsumers,
  recordEnvironmentMapNoDemandForSkippedTraversal,
  createCredits,
  getTilesetHeight,
  updateTilesetHeight,
  pickTileset,
  isTilesetGltfExtensionUsed,
  isTilesetGltfExtensionRequired,
  scratchStack,
};
export default Object.freeze({
  updateTiles,
  destroySubtree,
  unloadTile,
  destroyTile,
  updateMemoryAdjustedScreenSpaceError,
  releaseImplicitTiles,
  raiseLoadProgressEvent,
  resetMinimumMaximum,
  detectModelMatrixChanged,
  update,
  updateEnvironmentMapForSelectedConsumers,
  recordEnvironmentMapNoDemandForSkippedTraversal,
  createCredits,
  getTilesetHeight,
  updateTilesetHeight,
  pickTileset,
  isTilesetGltfExtensionUsed,
  isTilesetGltfExtensionRequired,
  scratchStack,
});
