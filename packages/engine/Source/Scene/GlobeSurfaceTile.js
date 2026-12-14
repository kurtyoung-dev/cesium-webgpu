import {
  BoundingSphere,
  Cartesian3,
  Cartesian4,
  IndexDatatype,
  PixelDatatype,
  PixelFormat,
  defined,
} from "@cesium/core";
import Request from "../Core/Request.js";
import RequestState from "../Core/RequestState.js";
import RequestType from "../Core/RequestType.js";
import TerrainEncoding from "../Core/TerrainEncoding.js";
import TileProviderError from "../Core/TileProviderError.js";
import VectorPipeline from "../Core/VectorPipeline.js";
import Buffer from "../Renderer/Buffer.js";
import BufferUsage from "../Renderer/BufferUsage.js";
import Sampler from "../Renderer/Sampler.js";
import Texture from "../Renderer/Texture.js";
import TextureMagnificationFilter from "../Renderer/TextureMagnificationFilter.js";
import TextureMinificationFilter from "../Renderer/TextureMinificationFilter.js";
import TextureWrap from "../Renderer/TextureWrap.js";
import VertexArray from "../Renderer/VertexArray.js";
import ClippingPolygonCollection from "./ClippingPolygonCollection.js";
import ImageryState from "./ImageryState.js";
import QuadtreeTileLoadState from "./QuadtreeTileLoadState.js";
import TerrainState from "./TerrainState.js";

/** @import Context from "../Renderer/Context.js"; */
/** @import { Ellipsoid } from "@cesium/core"; */
/** @import FrameState from "./FrameState.js"; */
/** @import HeightmapTerrainData from "../Core/HeightmapTerrainData.js"; */
/** @import ImageryLayerCollection from "./ImageryLayerCollection.js"; */
/** @import { MapProjection } from "@cesium/core"; */
/** @import QuadtreePrimitive from "./QuadtreePrimitive.js"; */
/** @import QuadtreeTile from "./QuadtreeTile.js"; */
/** @import { Ray } from "@cesium/core"; */
/** @import SceneMode from "./SceneMode.js"; */
/** @import TerrainMesh from "../Core/TerrainMesh.js"; */
/** @import TerrainProvider from "../Core/TerrainProvider.js"; */
/** @import TileBoundingRegion from "./TileBoundingRegion.js"; */
/** @import TileImagery from "./TileImagery.js"; */
/** @import VectorProvider from "../Core/VectorProvider.js"; */
/** @import { VectorTileData } from "../Core/VectorPipeline.js"; */

/**
 * Contains additional information about a {@link QuadtreeTile} of the globe's surface, and
 * encapsulates state transition logic for loading tiles.
 *
 * @alias GlobeSurfaceTile
 * @private
 */
/**
 * Drops this tile's reference to its water-mask texture and destroys the
 * texture when it was the last one.
 *
 * @param {GlobeSurfaceTile} surfaceTile
 * @ignore
 */
function releaseWaterMaskTexture(surfaceTile) {
  surfaceTile._resolvedWaterMask = undefined;
  const texture = surfaceTile.waterMaskTexture;
  if (!defined(texture)) {
    return;
  }
  --texture.referenceCount;
  if (texture.referenceCount === 0) {
    // Release the WebGPU renderer's cached GPU copy of this mask, registered by
    // `WebGPUGlobeSurfaceTextures.getOrCreateWaterMaskTexture` and never set on
    // the WebGL backend.
    if (defined(texture._webgpuTextureCacheCleanup)) {
      texture._webgpuTextureCacheCleanup();
    }
    texture.destroy();
  }
  surfaceTile.waterMaskTexture = undefined;
}

class GlobeSurfaceTile {
  constructor() {
    /**
     * The {@link TileImagery} attached to this tile.
     * @type {TileImagery[]}
     * @default []
     */
    this.imagery = [];

    this.waterMaskTexture = undefined;
    this.waterMaskTranslationAndScale = new Cartesian4(0.0, 0.0, 1.0, 1.0);
    this._waterMaskEvaluated = false;
    this._waterMaskProviderReady = false;
    this._waterMaskProvider = undefined;
    this._waterMaskProviderEpoch = 0;
    this._waterMaskPendingAsync = false;
    this._waterMaskFromProvider = false;
    this._resolvedWaterMask = undefined;
    // The mask a water classification provider generated for this tile. Kept
    // here, never on terrainData: terrain data is shared Core state and must not
    // be mutated by the scene.
    this._generatedWaterMask = undefined;

    this.terrainData = undefined;

    /** @type {VectorTileData} */
    this.vectorData = undefined;

    /**
     * Clipping polygons build on top of the vector tile data system (both rely on the same rendering technique).
     * @type {VectorTileData}
     */
    this.clippingPolygonData = undefined;

    /** @type {VertexArray} */
    this.vertexArray = undefined;

    /**
     * A bounding region used to estimate distance to the tile. The horizontal bounds are always tight-fitting,
     * but the `minimumHeight` and `maximumHeight` properties may be derived from the min/max of an ancestor tile
     * and be quite loose-fitting and thus very poor for estimating distance.
     * @type {TileBoundingRegion}
     */
    this.tileBoundingRegion = undefined;
    this.occludeePointInScaledSpace = new Cartesian3();
    this.boundingVolumeSourceTile = undefined;
    this.boundingVolumeIsFromMesh = false;

    this.terrainState = TerrainState.UNLOADED;
    this.mesh = undefined;
    this.fill = undefined;

    this.pickBoundingSphere = new BoundingSphere();

    this.surfaceShader = undefined;
    this.isClipped = true;

    this.clippedByBoundaries = false;
  }

  /**
   * Gets a value indicating whether or not this tile is eligible to be unloaded.
   * Typically, a tile is ineligible to be unloaded while an asynchronous operation,
   * such as a request for data, is in progress on it.  A tile will never be
   * unloaded while it is needed for rendering, regardless of the value of this
   * property.
   * @type {boolean}
   */
  get eligibleForUnloading() {
    // Do not remove tiles that are transitioning or that have
    // imagery that is transitioning.
    const terrainState = this.terrainState;
    const loadingIsTransitioning =
      terrainState === TerrainState.RECEIVING ||
      terrainState === TerrainState.TRANSFORMING;

    let shouldRemoveTile = !loadingIsTransitioning;

    const imagery = this.imagery;
    for (let i = 0, len = imagery.length; shouldRemoveTile && i < len; ++i) {
      const tileImagery = imagery[i];
      shouldRemoveTile =
        !defined(tileImagery.loadingImagery) ||
        tileImagery.loadingImagery.state !== ImageryState.TRANSITIONING;
    }

    return shouldRemoveTile;
  }

  /**
   * Gets the {@link TerrainMesh} that is used for rendering this tile, if any.
   * Returns the value of the {@link GlobeSurfaceTile#mesh} property if
   * {@link GlobeSurfaceTile#vertexArray} is defined. Otherwise, It returns the
   * {@link TerrainFillMesh#mesh} property of the {@link GlobeSurfaceTile#fill}.
   * If there is no fill, it returns undefined.
   *
   * @type {TerrainMesh}
   */
  get renderedMesh() {
    if (defined(this.vertexArray)) {
      return this.mesh;
    }
    // WebGPU: vertex arrays are a WebGL concept and are never created.
    // Check if the mesh has vertex/index data directly (same condition as
    // the tile.renderable fix in processStateMachine).
    if (
      defined(this.mesh) &&
      defined(this.mesh.vertices) &&
      defined(this.mesh.indices)
    ) {
      return this.mesh;
    }
    if (defined(this.fill)) {
      return this.fill.mesh;
    }
    return undefined;
  }

  pick(ray, mode, projection, cullBackFaces, result) {
    if (!defined(this.renderedMesh)) {
      return undefined;
    }
    const value = this.renderedMesh.pick(ray, cullBackFaces, mode, projection);
    return Cartesian3.clone(value, result);
  }

  freeResources() {
    releaseWaterMaskTexture(this);
    this._generatedWaterMask = undefined;
    this._waterMaskEvaluated = false;
    this._waterMaskProviderReady = false;
    this._waterMaskProvider = undefined;
    this._waterMaskProviderEpoch = 0;
    this._waterMaskPendingAsync = false;
    this._waterMaskFromProvider = false;
    this._resolvedWaterMask = undefined;

    if (defined(this.vectorData)) {
      VectorPipeline.freeResources(this.vectorData);
      this.vectorData = undefined;
    }

    if (defined(this.clippingPolygonData)) {
      ClippingPolygonCollection.releaseRectangleData(this.clippingPolygonData);
      this.clippingPolygonData = undefined;
    }

    this.terrainData = undefined;

    this.terrainState = TerrainState.UNLOADED;
    this.mesh = undefined;
    this.fill = this.fill && this.fill.destroy();

    const imageryList = this.imagery;
    for (let i = 0, len = imageryList.length; i < len; ++i) {
      imageryList[i].freeResources();
    }
    this.imagery.length = 0;

    this.freeVertexArray();
  }

  freeVertexArray() {
    GlobeSurfaceTile._freeVertexArray(this.vertexArray);
    this.vertexArray = undefined;
    GlobeSurfaceTile._freeVertexArray(this.wireframeVertexArray);
    this.wireframeVertexArray = undefined;
  }

  /**
   * @param {QuadtreeTile} tile
   * @param {TerrainProvider} terrainProvider
   * @param {FrameState} frameState
   * @param {boolean} skipLoading
   */
  processImagery(tile, terrainProvider, frameState, skipLoading) {
    const surfaceTile = tile.data;
    let isUpsampledOnly = tile.upsampledFromParent;
    let isAnyTileLoaded = false;
    let isDoneLoading = true;

    // Transition imagery states
    const tileImageryCollection = surfaceTile.imagery;
    let i, len;
    for (i = 0, len = tileImageryCollection.length; i < len; ++i) {
      const tileImagery = tileImageryCollection[i];
      if (!defined(tileImagery.loadingImagery)) {
        isUpsampledOnly = false;
        continue;
      }

      if (tileImagery.loadingImagery.state === ImageryState.PLACEHOLDER) {
        const imageryLayer = tileImagery.loadingImagery.imageryLayer;
        if (imageryLayer.ready) {
          // Remove the placeholder and add the actual skeletons (if any)
          // at the same position.  Then continue the loop at the same index.
          tileImagery.freeResources();
          tileImageryCollection.splice(i, 1);
          imageryLayer._createTileImagerySkeletons(tile, terrainProvider, i);
          --i;
          len = tileImageryCollection.length;
          continue;
        } else {
          isUpsampledOnly = false;
        }
      }

      const thisTileDoneLoading = tileImagery.processStateMachine(
        tile,
        frameState,
        skipLoading,
      );
      isDoneLoading = isDoneLoading && thisTileDoneLoading;

      // The imagery is renderable as soon as we have any renderable imagery for this region.
      isAnyTileLoaded =
        isAnyTileLoaded ||
        thisTileDoneLoading ||
        defined(tileImagery.readyImagery);

      isUpsampledOnly =
        isUpsampledOnly &&
        defined(tileImagery.loadingImagery) &&
        (tileImagery.loadingImagery.state === ImageryState.FAILED ||
          tileImagery.loadingImagery.state === ImageryState.INVALID);
    }

    tile.upsampledFromParent = isUpsampledOnly;

    // Allow rendering if any available layers are loaded
    tile.renderable = tile.renderable && (isAnyTileLoaded || isDoneLoading);

    return isDoneLoading;
  }

  addGeodeticSurfaceNormals(ellipsoid, frameState) {
    toggleGeodeticSurfaceNormals(this, true, ellipsoid, frameState);
  }

  removeGeodeticSurfaceNormals(frameState) {
    toggleGeodeticSurfaceNormals(this, false, undefined, frameState);
  }

  updateExaggeration(tile, frameState, quadtree) {
    const surfaceTile = this;
    const mesh = surfaceTile.renderedMesh;
    if (mesh === undefined) {
      return;
    }

    // Check the tile's terrain encoding to see if it has been exaggerated yet
    const exaggeration = frameState.verticalExaggeration;
    const exaggerationRelativeHeight =
      frameState.verticalExaggerationRelativeHeight;
    const hasExaggerationScale = exaggeration !== 1.0;

    const encoding = mesh.encoding;
    const encodingExaggerationScaleChanged =
      encoding.exaggeration !== exaggeration;
    const encodingRelativeHeightChanged =
      encoding.exaggerationRelativeHeight !== exaggerationRelativeHeight;
    const exaggerationChanged =
      encodingExaggerationScaleChanged || encodingRelativeHeightChanged;

    if (exaggerationChanged) {
      // Turning exaggeration scale on/off requires adding or removing geodetic surface normals
      // Relative height only translates, so it has no effect on normals
      if (encodingExaggerationScaleChanged) {
        if (hasExaggerationScale && !encoding.hasGeodeticSurfaceNormals) {
          const ellipsoid = tile.tilingScheme.ellipsoid;
          surfaceTile.addGeodeticSurfaceNormals(ellipsoid, frameState);
        } else if (
          !hasExaggerationScale &&
          encoding.hasGeodeticSurfaceNormals
        ) {
          surfaceTile.removeGeodeticSurfaceNormals(frameState);
        }
      }

      encoding.exaggeration = exaggeration;
      encoding.exaggerationRelativeHeight = exaggerationRelativeHeight;

      // Notify the quadtree that this tile's height has changed
      if (quadtree !== undefined) {
        quadtree._tileToUpdateHeights.push(tile);
        const customData = tile.customData;
        for (const data of customData) {
          // Restart the level so that a height update is triggered
          data.level = -1;
        }
      }

      mesh.updateExaggeration(exaggeration, exaggerationRelativeHeight);
    }
  }

  updateSceneMode(mode) {
    const surfaceTile = this;
    const mesh = surfaceTile.renderedMesh;
    if (mesh === undefined) {
      return;
    }

    mesh.updateSceneMode(mode);
  }

  _findAncestorTileWithTerrainData(tile) {
    let sourceTile = tile.parent;

    while (
      defined(sourceTile) &&
      (!defined(sourceTile.data) ||
        !defined(sourceTile.data.terrainData) ||
        sourceTile.data.terrainData.wasCreatedByUpsampling())
    ) {
      sourceTile = sourceTile.parent;
    }

    return sourceTile;
  }

  _computeWaterMaskTranslationAndScale(tile, sourceTile, result) {
    const sourceTileRectangle = sourceTile.rectangle;
    const tileRectangle = tile.rectangle;
    const tileWidth = tileRectangle.width;
    const tileHeight = tileRectangle.height;

    const scaleX = tileWidth / sourceTileRectangle.width;
    const scaleY = tileHeight / sourceTileRectangle.height;
    result.x =
      (scaleX * (tileRectangle.west - sourceTileRectangle.west)) / tileWidth;
    result.y =
      (scaleY * (tileRectangle.south - sourceTileRectangle.south)) / tileHeight;
    result.z = scaleX;
    result.w = scaleY;

    return result;
  }

  /**
   * @param {QuadtreeTile} tile
   * @param {TerrainProvider} terrainProvider
   * @param {VectorProvider} vectorProvider
   * @param {ImageryLayerCollection} imageryLayerCollection
   */
  static initialize(
    tile,
    terrainProvider,
    vectorProvider,
    imageryLayerCollection,
  ) {
    if (!defined(tile.data)) {
      tile.data = new GlobeSurfaceTile();
    }

    if (tile.state === QuadtreeTileLoadState.START) {
      prepareNewTile(
        tile,
        terrainProvider,
        vectorProvider,
        imageryLayerCollection,
      );
      tile.state = QuadtreeTileLoadState.LOADING;
    }
  }

  /**
   * @param {QuadtreeTile} tile
   * @param {FrameState} frameState
   * @param {TerrainProvider} terrainProvider
   * @param {VectorProvider} vectorProvider
   * @param {ImageryLayerCollection} imageryLayerCollection
   * @param {QuadtreePrimitive} quadtree
   * @param {*} vertexArraysToDestroy
   * @param {*} terrainOnly
   */
  static processStateMachine(
    tile,
    frameState,
    terrainProvider,
    vectorProvider,
    imageryLayerCollection,
    quadtree,
    vertexArraysToDestroy,
    terrainOnly,
  ) {
    GlobeSurfaceTile.initialize(
      tile,
      terrainProvider,
      vectorProvider,
      imageryLayerCollection,
    );

    const surfaceTile = tile.data;
    const wcp = quadtree?.tileProvider?.waterClassificationProvider;
    const wcpEpoch = defined(wcp) && wcp.ready ? (wcp.epoch ?? 0) : 0;
    const needsWaterMaskUpgrade =
      defined(wcp) &&
      wcp.ready &&
      (!surfaceTile._waterMaskProviderReady ||
        surfaceTile._waterMaskProvider !== wcp ||
        surfaceTile._waterMaskProviderEpoch !== wcpEpoch);

    if (tile.state === QuadtreeTileLoadState.LOADING) {
      processTerrainStateMachine(
        tile,
        frameState,
        terrainProvider,
        vectorProvider,
        imageryLayerCollection,
        quadtree,
        vertexArraysToDestroy,
      );
    } else if (needsWaterMaskUpgrade) {
      updateTileWaterMask(tile, frameState, terrainProvider, quadtree);
    }

    // From here down we're loading imagery, not terrain. We don't want to load imagery until
    // we're certain that the terrain tiles are actually visible, though. We'll load terrainOnly
    // in these scenarios:
    //   * our bounding volume isn't accurate so we're not certain this tile is really visible (see GlobeSurfaceTileProvider#loadTile).
    //   * we want to upsample from this tile but don't plan to render it (see processTerrainStateMachine).
    if (terrainOnly) {
      return;
    }

    const wasAlreadyRenderable = tile.renderable;

    // The terrain is renderable as soon as we have a valid vertex array.
    // For WebGPU: vertex arrays are a WebGL concept and are never created.
    // Instead, check if the mesh has vertex/index data that the WebGPU
    // renderer can consume directly.
    tile.renderable =
      defined(surfaceTile.vertexArray) ||
      (defined(surfaceTile.mesh) &&
        defined(surfaceTile.mesh.vertices) &&
        defined(surfaceTile.mesh.indices));

    // But it's not done loading until it's in the READY state.
    const isTerrainDoneLoading =
      surfaceTile.terrainState === TerrainState.READY;

    // If this tile's terrain and imagery are just upsampled from its parent, mark the tile as
    // upsampled only.  We won't refine a tile if its four children are upsampled only.
    tile.upsampledFromParent =
      defined(surfaceTile.terrainData) &&
      surfaceTile.terrainData.wasCreatedByUpsampling();

    const isImageryDoneLoading = surfaceTile.processImagery(
      tile,
      terrainProvider,
      frameState,
    );

    if (isTerrainDoneLoading && isImageryDoneLoading) {
      const callbacks = tile._loadedCallbacks;
      const newCallbacks = {};
      for (const layerId in callbacks) {
        if (Object.hasOwn(callbacks, layerId)) {
          if (!callbacks[layerId](tile)) {
            newCallbacks[layerId] = callbacks[layerId];
          }
        }
      }
      tile._loadedCallbacks = newCallbacks;

      tile.state = QuadtreeTileLoadState.DONE;
    }

    // Once a tile is renderable, it stays renderable, because doing otherwise would
    // cause detail (or maybe even the entire globe) to vanish when adding a new
    // imagery layer. `GlobeSurfaceTileProvider._onLayerAdded` sets renderable to
    // false for all affected tiles that are not currently being rendered.
    if (wasAlreadyRenderable) {
      tile.renderable = true;
    }
  }

  static _createVertexArrayForMesh(context, mesh) {
    const typedArray = mesh.vertices;
    const buffer = Buffer.createVertexBuffer({
      context: context,
      typedArray: typedArray,
      usage: BufferUsage.STATIC_DRAW,
    });
    const attributes = mesh.encoding.getAttributes(buffer);

    const indexBuffers = mesh.indices.indexBuffers || {};
    let indexBuffer = indexBuffers[context.id];
    if (!defined(indexBuffer) || indexBuffer.isDestroyed()) {
      const indices = mesh.indices;
      indexBuffer = Buffer.createIndexBuffer({
        context: context,
        typedArray: indices,
        usage: BufferUsage.STATIC_DRAW,
        indexDatatype: IndexDatatype.fromSizeInBytes(indices.BYTES_PER_ELEMENT),
      });
      indexBuffer.vertexArrayDestroyable = false;
      indexBuffer.referenceCount = 1;
      indexBuffers[context.id] = indexBuffer;
      mesh.indices.indexBuffers = indexBuffers;
    } else {
      ++indexBuffer.referenceCount;
    }

    return new VertexArray({
      context: context,
      attributes: attributes,
      indexBuffer: indexBuffer,
    });
  }

  static _freeVertexArray(vertexArray) {
    if (defined(vertexArray)) {
      const indexBuffer = vertexArray.indexBuffer;

      if (!vertexArray.isDestroyed()) {
        vertexArray.destroy();
      }

      if (
        defined(indexBuffer) &&
        !indexBuffer.isDestroyed() &&
        defined(indexBuffer.referenceCount)
      ) {
        --indexBuffer.referenceCount;
        if (indexBuffer.referenceCount === 0) {
          indexBuffer.destroy();
        }
      }
    }
  }
}

// File-scoped helpers below — class at top per CesiumJS coding guide

function toggleGeodeticSurfaceNormals(
  surfaceTile,
  enabled,
  ellipsoid,
  frameState,
) {
  const renderedMesh = surfaceTile.renderedMesh;
  const vertexBuffer = renderedMesh.vertices;
  const encoding = renderedMesh.encoding;
  const vertexCount = vertexBuffer.length / encoding.stride;

  // Calculate the new stride and generate a new buffer
  // Clone the other encoding, toggle geodetic surface normals, then clone again to get updated stride
  let newEncoding = TerrainEncoding.clone(encoding);
  newEncoding.hasGeodeticSurfaceNormals = enabled;
  newEncoding = TerrainEncoding.clone(newEncoding);
  const newStride = newEncoding.stride;
  const newVertexBuffer = new Float32Array(vertexCount * newStride);

  if (enabled) {
    encoding.addGeodeticSurfaceNormals(
      vertexBuffer,
      newVertexBuffer,
      ellipsoid,
    );
  } else {
    encoding.removeGeodeticSurfaceNormals(vertexBuffer, newVertexBuffer);
  }

  renderedMesh.vertices = newVertexBuffer;
  renderedMesh.stride = newStride;

  // delete the old vertex array (which deletes the vertex buffer attached to it), and create a new vertex array with the new vertex buffer
  const isFill = renderedMesh !== surfaceTile.mesh;
  if (isFill) {
    GlobeSurfaceTile._freeVertexArray(surfaceTile.fill.vertexArray);
    surfaceTile.fill.vertexArray = frameState.context.isWebGPU
      ? undefined
      : GlobeSurfaceTile._createVertexArrayForMesh(
          frameState.context,
          renderedMesh,
        );
  } else {
    GlobeSurfaceTile._freeVertexArray(surfaceTile.vertexArray);
    surfaceTile.vertexArray = frameState.context.isWebGPU
      ? undefined
      : GlobeSurfaceTile._createVertexArrayForMesh(
          frameState.context,
          renderedMesh,
        );
  }
  GlobeSurfaceTile._freeVertexArray(surfaceTile.wireframeVertexArray);
  surfaceTile.wireframeVertexArray = undefined;
}

/**
 * @param {QuadtreeTile} tile
 * @param {TerrainProvider} terrainProvider
 * @param {VectorProvider} vectorProvider
 * @param {ImageryLayerCollection} imageryLayerCollection
 * @ignore
 */
function prepareNewTile(
  tile,
  terrainProvider,
  vectorProvider,
  imageryLayerCollection,
) {
  /** @type {boolean} */
  let available = terrainProvider.getTileDataAvailable(
    tile.x,
    tile.y,
    tile.level,
  );

  if (!defined(available) && defined(tile.parent)) {
    // Provider doesn't know if this tile is available. Does the parent tile know?
    const parent = tile.parent;
    const parentSurfaceTile = parent.data;
    if (defined(parentSurfaceTile) && defined(parentSurfaceTile.terrainData)) {
      available = parentSurfaceTile.terrainData.isChildAvailable(
        parent.x,
        parent.y,
        tile.x,
        tile.y,
      );
    }
  }

  const surfaceTile = /** @type {GlobeSurfaceTile} */ (tile.data);

  if (available === false) {
    // This tile is not available, so mark it failed so we start upsampling right away.
    surfaceTile.terrainState = TerrainState.FAILED;
  }

  // Map imagery tiles to this terrain tile
  for (let i = 0, len = imageryLayerCollection.length; i < len; ++i) {
    const layer = imageryLayerCollection.get(i);
    if (layer.show) {
      layer._createTileImagerySkeletons(tile, terrainProvider);
    }
  }
}

/**
 * @param {QuadtreeTile} tile
 * @param {FrameState} frameState
 * @param {TerrainProvider} terrainProvider
 * @param {VectorProvider} vectorProvider
 * @param {ImageryLayerCollection} imageryLayerCollection
 * @param {QuadtreePrimitive} quadtree
 * @param {*} vertexArraysToDestroy
 * @ignore
 */
function processTerrainStateMachine(
  tile,
  frameState,
  terrainProvider,
  vectorProvider,
  imageryLayerCollection,
  quadtree,
  vertexArraysToDestroy,
) {
  const surfaceTile = tile.data;

  // If this tile is FAILED, we'll need to upsample from the parent. If the parent isn't
  // ready for that, let's push it along.
  const parent = tile.parent;
  if (
    surfaceTile.terrainState === TerrainState.FAILED &&
    parent !== undefined
  ) {
    const parentReady =
      parent.data !== undefined &&
      parent.data.terrainData !== undefined &&
      parent.data.terrainData.canUpsample !== false;
    if (!parentReady) {
      GlobeSurfaceTile.processStateMachine(
        parent,
        frameState,
        terrainProvider,
        vectorProvider,
        imageryLayerCollection,
        quadtree,
        vertexArraysToDestroy,
        true,
      );
    }
  }

  if (surfaceTile.terrainState === TerrainState.FAILED) {
    upsample(
      surfaceTile,
      tile,
      frameState,
      terrainProvider,
      tile.x,
      tile.y,
      tile.level,
    );
  }

  if (surfaceTile.terrainState === TerrainState.UNLOADED) {
    requestTileGeometry(
      surfaceTile,
      terrainProvider,
      tile.x,
      tile.y,
      tile.level,
    );
  }

  if (surfaceTile.terrainState === TerrainState.RECEIVED) {
    transform(
      surfaceTile,
      frameState,
      terrainProvider,
      tile.x,
      tile.y,
      tile.level,
    );
  }

  if (surfaceTile.terrainState === TerrainState.TRANSFORMED) {
    createResources(
      surfaceTile,
      frameState.context,
      terrainProvider,
      tile.x,
      tile.y,
      tile.level,
      vertexArraysToDestroy,
    );

    // Update the tile's exaggeration in case the globe's exaggeration changed while the tile was being processed
    surfaceTile.updateExaggeration(tile, frameState, quadtree);
  }

  updateTileWaterMask(tile, frameState, terrainProvider, quadtree);
}

function updateTileWaterMask(tile, frameState, terrainProvider, quadtree) {
  const surfaceTile = tile.data;
  const hasWaterMask =
    terrainProvider.hasWaterMask ||
    Boolean(quadtree?.tileProvider?.hasWaterMask) ||
    defined(quadtree?.tileProvider?.waterClassificationProvider);

  const waterClassificationProvider =
    quadtree?.tileProvider?.waterClassificationProvider;
  const providerReady =
    defined(waterClassificationProvider) && waterClassificationProvider.ready;
  const providerEpoch = providerReady
    ? (waterClassificationProvider.epoch ?? 0)
    : 0;
  const needsProviderUpgrade =
    providerReady &&
    (!surfaceTile._waterMaskProviderReady ||
      surfaceTile._waterMaskProvider !== waterClassificationProvider ||
      surfaceTile._waterMaskProviderEpoch !== providerEpoch);
  const canEvaluateInitial =
    surfaceTile.waterMaskTexture === undefined &&
    !surfaceTile._waterMaskEvaluated &&
    !surfaceTile._waterMaskPendingAsync;

  if (
    surfaceTile.terrainState >= TerrainState.RECEIVED &&
    hasWaterMask &&
    (canEvaluateInitial || needsProviderUpgrade)
  ) {
    const terrainData = surfaceTile.terrainData;
    const terrainHasOwnMask =
      defined(terrainData) && terrainData.waterMask !== undefined;
    const providerGenerates =
      providerReady &&
      typeof waterClassificationProvider.generateWaterMask === "function";

    // A tile with no mask of its own (every upsampled tile) under a lake or
    // river layer that touches it: composite the layer over the terrain mask
    // the nearest real ancestor carries, resampled to this tile. Adopting the
    // ancestor's texture would drop the lakes; a lakes-only mask would drop the
    // terrain's sea water. Without an intersecting layer the ancestor's texture
    // is adopted below, as base did.
    let ancestorWaterMask;
    if (
      !terrainHasOwnMask &&
      providerReady &&
      !providerGenerates &&
      waterClassificationProvider.intersectsRectangle(tile.rectangle)
    ) {
      ancestorWaterMask = findAncestorWaterMask(surfaceTile, tile);
    } else if (!terrainHasOwnMask && providerReady && providerGenerates) {
      const candidateAncestor = findAncestorWaterMask(surfaceTile, tile);
      if (
        defined(candidateAncestor) &&
        (candidateAncestor.mask.length > 1 || candidateAncestor.mask[0] !== 0)
      ) {
        ancestorWaterMask = candidateAncestor;
      }
    }

    if (terrainHasOwnMask || providerGenerates || defined(ancestorWaterMask)) {
      const waterMask = resolveWaterMaskForTile(
        surfaceTile,
        tile.rectangle,
        waterClassificationProvider,
        ancestorWaterMask,
      );
      const isAllLandMask =
        defined(waterMask) &&
        !(
          typeof ImageBitmap !== "undefined" && waterMask instanceof ImageBitmap
        ) &&
        waterMask.length === 1 &&
        !defined(waterMask._rgbaHydroData) &&
        waterMask[0] === 0;
      const unchanged =
        waterMask === surfaceTile._resolvedWaterMask &&
        (!defined(waterMask)
          ? !defined(surfaceTile.waterMaskTexture)
          : isAllLandMask
            ? !defined(surfaceTile.waterMaskTexture)
            : defined(surfaceTile.waterMaskTexture));
      if (!unchanged) {
        releaseWaterMaskTexture(surfaceTile);
        // When `globe.globalWaterMask` is on, or `globe.lakeWaterMask` / `globe.riverWaterMask` over a
        // terrain water mask, the tile provider mirrors the loaded water classification provider here,
        // and leaves it undefined otherwise (`Globe.beginFrame`).
        // This is the single upload point both backends consume, so augmenting
        // the mask bytes here keeps WebGL and WebGPU texel-identical by
        // construction.
        createWaterMaskTextureIfNeeded(
          frameState.context,
          surfaceTile,
          tile.rectangle,
          waterClassificationProvider,
          ancestorWaterMask,
          waterMask,
        );
        surfaceTile._resolvedWaterMask = waterMask;
      }
      surfaceTile._waterMaskPendingAsync = !defined(waterMask);
      surfaceTile._waterMaskEvaluated = defined(waterMask);
      surfaceTile._waterMaskFromProvider =
        !terrainHasOwnMask && !defined(ancestorWaterMask) && defined(waterMask);
    } else if (!defined(surfaceTile.waterMaskTexture)) {
      const sourceTile = surfaceTile._findAncestorTileWithTerrainData(tile);
      if (defined(sourceTile) && defined(sourceTile?.data?.waterMaskTexture)) {
        surfaceTile.waterMaskTexture = sourceTile.data.waterMaskTexture;
        ++surfaceTile.waterMaskTexture.referenceCount;
        surfaceTile._computeWaterMaskTranslationAndScale(
          tile,
          sourceTile,
          surfaceTile.waterMaskTranslationAndScale,
        );
        surfaceTile._waterMaskFromProvider = Boolean(
          sourceTile.data._waterMaskFromProvider,
        );
      }
    }
    // Record the provider on every path (not only the first branch), otherwise
    // `needsWaterMaskUpgrade` stays true and this block, including the ancestor
    // search, re-runs for the tile every frame. `_waterMaskEvaluated` is left
    // alone on purpose so a late-arriving ancestor is still picked up while the
    // tile is loading.
    surfaceTile._waterMaskProviderReady = providerReady;
    surfaceTile._waterMaskProvider = providerReady
      ? waterClassificationProvider
      : undefined;
    surfaceTile._waterMaskProviderEpoch = providerEpoch;
  }
}

GlobeSurfaceTile._updateWaterMask = updateTileWaterMask;

function upsample(surfaceTile, tile, frameState, terrainProvider, x, y, level) {
  const parent = tile.parent;
  if (!parent) {
    // Trying to upsample from a root tile. No can do. This tile is a failure.
    tile.state = QuadtreeTileLoadState.FAILED;
    return;
  }

  const sourceData = parent.data.terrainData;
  const sourceX = parent.x;
  const sourceY = parent.y;
  const sourceLevel = parent.level;

  if (!defined(sourceData)) {
    // Parent is not available, so we can't upsample this tile yet.
    return;
  }

  const terrainDataPromise = sourceData.upsample(
    terrainProvider.tilingScheme,
    sourceX,
    sourceY,
    sourceLevel,
    x,
    y,
    level,
  );
  if (!defined(terrainDataPromise)) {
    // The upsample request has been deferred - try again later.
    return;
  }

  surfaceTile.terrainState = TerrainState.RECEIVING;

  Promise.resolve(terrainDataPromise)
    .then(function (terrainData) {
      if (!defined(terrainData)) {
        // The upsample request has been deferred - try again later.
        return;
      }

      surfaceTile.terrainData = terrainData;
      surfaceTile.terrainState = TerrainState.RECEIVED;
    })
    .catch(function () {
      surfaceTile.terrainState = TerrainState.FAILED;
    });
}

function requestTileGeometry(surfaceTile, terrainProvider, x, y, level) {
  function success(terrainData) {
    if (!defined(terrainData)) {
      // Throttled due to low priority - try again later.
      surfaceTile.terrainState = TerrainState.UNLOADED;
      surfaceTile.request = undefined;
      return;
    }

    surfaceTile.terrainData = terrainData;
    surfaceTile.terrainState = TerrainState.RECEIVED;
    surfaceTile.request = undefined;
  }

  function failure(error) {
    if (surfaceTile.request.state === RequestState.CANCELLED) {
      // Cancelled due to low priority - try again later.
      surfaceTile.terrainData = undefined;
      surfaceTile.terrainState = TerrainState.UNLOADED;
      surfaceTile.request = undefined;
      return;
    }

    // Initially assume failure.  reportError may retry, in which case the state will
    // change to RECEIVING or UNLOADED.
    surfaceTile.terrainState = TerrainState.FAILED;
    surfaceTile.request = undefined;

    const message = `Failed to obtain terrain tile X: ${x} Y: ${y} Level: ${level}. Error message: "${error}"`;
    terrainProvider._requestError = TileProviderError.reportError(
      terrainProvider._requestError,
      terrainProvider,
      terrainProvider.errorEvent,
      message,
      x,
      y,
      level,
    );
    if (terrainProvider._requestError.retry) {
      doRequest();
    }
  }

  function doRequest() {
    // Request the terrain from the terrain provider.
    const request = new Request({
      throttle: false,
      throttleByServer: true,
      type: RequestType.TERRAIN,
    });
    surfaceTile.request = request;

    const requestPromise = terrainProvider.requestTileGeometry(
      x,
      y,
      level,
      request,
    );

    // If the request method returns undefined (instead of a promise), the request
    // has been deferred.
    if (defined(requestPromise)) {
      surfaceTile.terrainState = TerrainState.RECEIVING;
      Promise.resolve(requestPromise)
        .then(function (terrainData) {
          success(terrainData);
        })
        .catch(function (e) {
          failure(e);
        });
    } else {
      // Deferred - try again later.
      surfaceTile.terrainState = TerrainState.UNLOADED;
      surfaceTile.request = undefined;
    }
  }

  doRequest();
}

const scratchCreateMeshOptions = {
  tilingScheme: undefined,
  x: 0,
  y: 0,
  level: 0,
  exaggeration: 1.0,
  exaggerationRelativeHeight: 0.0,
  throttle: true,
};

function transform(surfaceTile, frameState, terrainProvider, x, y, level) {
  const tilingScheme = terrainProvider.tilingScheme;

  const createMeshOptions = scratchCreateMeshOptions;
  createMeshOptions.tilingScheme = tilingScheme;
  createMeshOptions.x = x;
  createMeshOptions.y = y;
  createMeshOptions.level = level;
  createMeshOptions.exaggeration = frameState.verticalExaggeration;
  createMeshOptions.exaggerationRelativeHeight =
    frameState.verticalExaggerationRelativeHeight;
  createMeshOptions.throttle = true;

  const terrainData = surfaceTile.terrainData;
  const meshPromise = terrainData.createMesh(createMeshOptions);

  if (!defined(meshPromise)) {
    // Postponed.
    return;
  }

  surfaceTile.terrainState = TerrainState.TRANSFORMING;

  Promise.resolve(meshPromise)
    .then(function (mesh) {
      surfaceTile.mesh = mesh;
      surfaceTile.terrainState = TerrainState.TRANSFORMED;
    })
    .catch(function () {
      surfaceTile.terrainState = TerrainState.FAILED;
    });
}

function createResources(
  surfaceTile,
  context,
  terrainProvider,
  x,
  y,
  level,
  vertexArraysToDestroy,
) {
  if (!context.isWebGPU) {
    surfaceTile.vertexArray = GlobeSurfaceTile._createVertexArrayForMesh(
      context,
      surfaceTile.mesh,
    );
  }
  surfaceTile.terrainState = TerrainState.READY;
  surfaceTile.fill =
    surfaceTile.fill && surfaceTile.fill.destroy(vertexArraysToDestroy);
}

function getContextWaterMaskData(context) {
  let data = context.cache.tile_waterMaskData;

  if (!defined(data)) {
    const allWaterTexture = Texture.create({
      context: context,
      pixelFormat: PixelFormat.LUMINANCE,
      pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
      source: {
        arrayBufferView: new Uint8Array([255]),
        width: 1,
        height: 1,
      },
    });
    allWaterTexture.referenceCount = 1;
    // Retain the raw mask payload for the WebGPU backend. Same-device WebGPU
    // renderers borrow Texture's native compatibility realization; the
    // retained payload covers the rare cross-device fallback. With neither
    // available the renderer binds a 1×1 white placeholder — waterMask 1.0
    // everywhere — which runs the ocean shader over entire land tiles. This is
    // a reference, not a copy.
    allWaterTexture._webgpuSource = {
      arrayBufferView: new Uint8Array([255]),
      width: 1,
      height: 1,
    };

    const sampler = new Sampler({
      wrapS: TextureWrap.CLAMP_TO_EDGE,
      wrapT: TextureWrap.CLAMP_TO_EDGE,
      minificationFilter: TextureMinificationFilter.LINEAR,
      magnificationFilter: TextureMagnificationFilter.LINEAR,
    });

    data = {
      allWaterTexture: allWaterTexture,
      sampler: sampler,
      destroy: function () {
        this.allWaterTexture.destroy();
      },
    };

    context.cache.tile_waterMaskData = data;
  }

  return data;
}

/**
 * Picks the water mask for a tile: the terrain provider's own mask, augmented
 * by the water classification provider when one is active, or a mask the
 * provider generates when the terrain has none. Never writes to
 * `surfaceTile.terrainData`; a generated mask is kept on the surface tile.
 *
 * A lake or river layer (a provider without `generateWaterMask`) only ever
 * augments a terrain mask: the tile's own, or for a tile without one, the
 * nearest real ancestor's, resampled to this tile (`ancestorWaterMask`).
 *
 * @param {GlobeSurfaceTile} surfaceTile
 * @param {Rectangle} tileRectangle
 * @param {object} [waterClassificationProvider]
 * @param {{mask: Uint8Array|Uint8ClampedArray, rectangle: Rectangle}} [ancestorWaterMask]
 *   The ancestor terrain mask a tile without its own mask is composited on.
 * @returns {Uint8Array|ImageBitmap|undefined}
 * @ignore
 */
function resolveWaterMaskForTile(
  surfaceTile,
  tileRectangle,
  waterClassificationProvider,
  ancestorWaterMask,
) {
  let waterMask = defined(surfaceTile.terrainData)
    ? surfaceTile.terrainData.waterMask
    : undefined;

  const tileSpanRad = defined(tileRectangle)
    ? Math.max(
        Math.abs(tileRectangle.east - tileRectangle.west),
        Math.abs(tileRectangle.north - tileRectangle.south),
      )
    : 0.0;
  const adaptiveMaskSize =
    tileSpanRad > 0.2094 ? 64 : tileSpanRad > 0.0349 ? 128 : 256;

  const fromAncestor =
    !defined(waterMask) && defined(ancestorWaterMask) && defined(tileRectangle);
  if (fromAncestor) {
    waterMask = upsampleAncestorWaterMask(
      ancestorWaterMask.mask,
      ancestorWaterMask.rectangle,
      tileRectangle,
      adaptiveMaskSize,
    );
  }

  if (
    !defined(waterMask) &&
    defined(waterClassificationProvider) &&
    waterClassificationProvider.ready &&
    defined(tileRectangle)
  ) {
    if (typeof waterClassificationProvider.generateWaterMask === "function") {
      waterMask = waterClassificationProvider.generateWaterMask(
        tileRectangle,
        adaptiveMaskSize,
      );
    }
    surfaceTile._generatedWaterMask = waterMask;
  } else if (
    defined(waterMask) &&
    defined(waterClassificationProvider) &&
    waterClassificationProvider.ready &&
    defined(tileRectangle) &&
    !(waterMask instanceof ImageBitmap) &&
    waterClassificationProvider.intersectsRectangle(tileRectangle)
  ) {
    const augmented = waterClassificationProvider.augmentWaterMask(
      waterMask,
      tileRectangle,
      adaptiveMaskSize,
    );
    if (defined(augmented)) {
      waterMask = augmented;
    }
  }
  if (fromAncestor) {
    // Kept on the surface tile, never on the shared terrain data.
    surfaceTile._generatedWaterMask = waterMask;
  }

  return waterMask;
}

const ALL_LAND_WATER_MASK = new Uint8Array([0]);

/**
 * The nearest real (not upsampled) ancestor's terrain water mask and
 * rectangle, for a tile without a mask of its own. An ancestor whose terrain
 * data carries no mask is all land, as at base (its texture is left
 * undefined). Returns `undefined` when no ancestor with terrain data exists
 * yet, or when its mask is an `ImageBitmap`, whose bytes are not readable
 * here; the caller then adopts the ancestor's texture as base did.
 *
 * @param {GlobeSurfaceTile} surfaceTile
 * @param {QuadtreeTile} tile
 * @returns {{mask: Uint8Array|Uint8ClampedArray, rectangle: Rectangle}|undefined}
 * @ignore
 */
function findAncestorWaterMask(surfaceTile, tile) {
  const sourceTile = surfaceTile._findAncestorTileWithTerrainData(tile);
  const sourceData = sourceTile?.data?.terrainData;
  if (!defined(sourceData) || !defined(sourceTile.rectangle)) {
    return undefined;
  }
  const mask = sourceData.waterMask ?? ALL_LAND_WATER_MASK;
  if (!(mask instanceof Uint8Array || mask instanceof Uint8ClampedArray)) {
    return undefined;
  }
  return { mask: mask, rectangle: sourceTile.rectangle };
}

/**
 * Resamples an ancestor tile's water mask onto a descendant tile's rectangle
 * at `size`², north row first like every terrain mask. Each texel takes the
 * bilinear, clamp-to-edge sample at its centre, which is what the shared
 * water-mask sampler (LINEAR, CLAMP_TO_EDGE) reads from the ancestor's
 * texture through `waterMaskTranslationAndScale`. A one-byte mask is entirely
 * land or entirely water, and so is every part of it. Never writes `mask`.
 *
 * @param {Uint8Array|Uint8ClampedArray} mask
 * @param {Rectangle} sourceRectangle
 * @param {Rectangle} tileRectangle
 * @param {number} size
 * @returns {Uint8Array|Uint8ClampedArray}
 * @ignore
 */
let _upsampleColSize = 0;
let _upsampleX0 = new Int32Array(0);
let _upsampleX1 = new Int32Array(0);
let _upsampleWx8 = new Uint16Array(0);

function upsampleAncestorWaterMask(mask, sourceRectangle, tileRectangle, size) {
  if (mask.length === 1) {
    return mask;
  }
  const n = Math.round(Math.sqrt(mask.length));
  const last = n - 1;
  const sourceWidth = sourceRectangle.east - sourceRectangle.west;
  const sourceHeight = sourceRectangle.north - sourceRectangle.south;
  const dLon = (tileRectangle.east - tileRectangle.west) / size;
  const dLat = (tileRectangle.north - tileRectangle.south) / size;
  if (_upsampleColSize < size) {
    _upsampleColSize = size;
    _upsampleX0 = new Int32Array(size);
    _upsampleX1 = new Int32Array(size);
    _upsampleWx8 = new Uint16Array(size);
  }
  const x0s = _upsampleX0;
  const x1s = _upsampleX1;
  const wx8s = _upsampleWx8;
  for (let column = 0; column < size; column++) {
    const longitude = tileRectangle.west + (column + 0.5) * dLon;
    const fx = Math.min(
      Math.max(((longitude - sourceRectangle.west) / sourceWidth) * n - 0.5, 0),
      last,
    );
    const x0 = Math.floor(fx);
    x0s[column] = x0;
    x1s[column] = x0 < last ? x0 + 1 : last;
    wx8s[column] = Math.round((fx - x0) * 256);
  }
  const out = new Uint8Array(size * size);
  for (let row = 0; row < size; row++) {
    const latitude = tileRectangle.north - (row + 0.5) * dLat;
    const fy = Math.min(
      Math.max(
        ((sourceRectangle.north - latitude) / sourceHeight) * n - 0.5,
        0,
      ),
      last,
    );
    const y0 = Math.floor(fy);
    const y1 = y0 < last ? y0 + 1 : last;
    const wy8 = Math.round((fy - y0) * 256);
    const invWy8 = 256 - wy8;
    const row0 = y0 * n;
    const row1 = y1 * n;
    const outRow = row * size;
    for (let column = 0; column < size; column++) {
      const x0 = x0s[column];
      const x1 = x1s[column];
      const wx8 = wx8s[column];
      const invWx8 = 256 - wx8;
      const north8 = mask[row0 + x0] * invWx8 + mask[row0 + x1] * wx8;
      const south8 = mask[row1 + x0] * invWx8 + mask[row1 + x1] * wx8;
      out[outRow + column] = (north8 * invWy8 + south8 * wy8 + 32768) >>> 16;
    }
  }
  return out;
}

function createWaterMaskTextureIfNeeded(
  context,
  surfaceTile,
  tileRectangle,
  waterClassificationProvider,
  ancestorWaterMask,
  preResolvedWaterMask,
) {
  const waterMask =
    arguments.length >= 6
      ? preResolvedWaterMask
      : resolveWaterMaskForTile(
          surfaceTile,
          tileRectangle,
          waterClassificationProvider,
          ancestorWaterMask,
        );

  if (!defined(waterMask)) {
    return;
  }

  const waterMaskData = getContextWaterMaskData(context);
  let texture;

  const waterMaskLength = waterMask.length;
  if (waterMask instanceof ImageBitmap) {
    texture = Texture.create({
      context: context,
      source: waterMask,
      sampler: waterMaskData.sampler,
      flipY: false,
      skipColorSpaceConversion: true,
    });
    // The WebGPU cross-device fallback needs the source retained; see
    // `getContextWaterMaskData`. The ImageBitmap is already retained by
    // `terrainData.waterMask`, so this adds a reference, not a copy.
    texture._webgpuSource = waterMask;
  } else if (waterMaskLength === 1 && !defined(waterMask._rgbaHydroData)) {
    // Length 1 means the tile is entirely land or entirely water.
    // A value of 0 indicates entirely land, a value of 1 indicates entirely water.
    if (waterMask[0] !== 0) {
      texture = waterMaskData.allWaterTexture;
    } else {
      // Leave the texture undefined if the tile is entirely land.
      return;
    }
  } else {
    const textureSize = Math.max(
      1,
      Math.round(
        Math.sqrt(
          defined(waterMask._rgbaHydroData)
            ? waterMask._rgbaHydroData.length / 4
            : waterMaskLength,
        ),
      ),
    );
    let promoteRgbaRiver = false;
    const rgbaHydro = waterMask._rgbaHydroData;
    if (
      defined(rgbaHydro) &&
      rgbaHydro.length >= textureSize * textureSize * 4
    ) {
      for (let ri = 1; ri < rgbaHydro.length; ri += 4) {
        if ((rgbaHydro[ri] & 0x0f) === 9) {
          promoteRgbaRiver = true;
          break;
        }
      }
    }
    texture = Texture.create({
      context: context,
      pixelFormat: promoteRgbaRiver ? PixelFormat.RGBA : PixelFormat.LUMINANCE,
      pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
      source: {
        width: textureSize,
        height: textureSize,
        arrayBufferView: promoteRgbaRiver ? rgbaHydro : waterMask,
      },
      sampler: waterMaskData.sampler,
      flipY: false,
      deferStubAllocation:
        defined(waterMask._rgbaHydroData) ||
        waterMask !== surfaceTile.terrainData?.waterMask,
    });

    texture.referenceCount = 0;
    // The WebGPU cross-device fallback needs the source retained; see
    // `getContextWaterMaskData`. `waterMask` is the terrain mask or the
    // provider's cached tile, both already retained, so this is a reference,
    // not a copy.
    texture._webgpuSource = {
      width: textureSize,
      height: textureSize,
      arrayBufferView: waterMask,
      rgbaArrayBufferView: waterMask._rgbaHydroData,
      // A mask a water provider built, not the terrain's own: the WebGPU
      // renderer uploads it under a stable water label (water round 5, FND-7).
      waterProviderMask: waterMask !== surfaceTile.terrainData?.waterMask,
    };
  }

  ++texture.referenceCount;
  surfaceTile.waterMaskTexture = texture;

  Cartesian4.fromElements(
    0.0,
    0.0,
    1.0,
    1.0,
    surfaceTile.waterMaskTranslationAndScale,
  );
}

GlobeSurfaceTile._upsampleAncestorWaterMask = upsampleAncestorWaterMask;

export { resolveWaterMaskForTile };
export default GlobeSurfaceTile;
