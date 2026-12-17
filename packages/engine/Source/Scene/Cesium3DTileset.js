import {
  Check,
  Frozen,
  JulianDate,
  Matrix4,
  RuntimeError,
  defined,
  deprecationWarning,
  destroyObject,
} from "@cesium/core";
import IonResource from "../Core/IonResource.js";
import Resource from "../Core/Resource.js";
import FeatureLayerCollection from "./FeatureLayerCollection.js";
import Cesium3DTilePass from "./Cesium3DTilePass.js";
import ClippingPolygonCollection from "./ClippingPolygonCollection.js";
import hasExtension from "./hasExtension.js";
import { parseJsonPayloadOffThread } from "./TileJsonIngestClient.js";
import Cesium3DTilesetMostDetailedTraversal from "./Cesium3DTilesetMostDetailedTraversal.js";
import Cesium3DTilesetBaseTraversal from "./Cesium3DTilesetBaseTraversal.js";
import Cesium3DTilesetSkipTraversal from "./Cesium3DTilesetSkipTraversal.js";
import {
  createTilesetFromGltf,
  createTilesetFromJson,
  initializeCesium3DTilesetCoreState,
  loadTilesetGltf,
  loadTilesetJson,
} from "./Cesium3DTilesetInitState.js";
import { setPhotogrammetryDelighterActive } from "./Model/TilesetPhotogrammetryDelighter.js";
import { initializeCesium3DTilesetDisplayAndDebug } from "./Cesium3DTilesetInitDisplayAndDebug.js";
import {
  Cesium3DTilesetAccessorDonor,
  installCesium3DTilesetAccessors,
} from "./Cesium3DTilesetAccessors.js";
import {
  cancelOutOfViewRequests,
  processTiles,
  updateDynamicScreenSpaceError,
} from "./Cesium3DTilesetRequestAndProcess.js";
import {
  update,
  raiseLoadProgressEvent,
  releaseImplicitTiles,
  unloadTile,
  updateEnvironmentMapForSelectedConsumers,
  updateMemoryAdjustedScreenSpaceError,
  recordEnvironmentMapNoDemandForSkippedTraversal,
  getTilesetHeight,
  updateTilesetHeight,
  pickTileset,
  isTilesetGltfExtensionUsed,
  isTilesetGltfExtensionRequired,
  scratchStack,
} from "./Cesium3DTilesetFrameUpdate.js";

/**
 * @typedef {object} Cesium3DTileset.ConstructorOptions
 *
 * Initialization options for the Cesium3DTileset constructor
 *
 * @property {boolean} [show=true] Determines if the tileset will be shown.
 * @property {Matrix4} [modelMatrix=Matrix4.IDENTITY] A 4x4 transformation matrix that transforms the tileset's root tile.
 * @property {Axis} [modelUpAxis=Axis.Y] Which axis is considered up when loading models for tile contents.
 * @property {Axis} [modelForwardAxis=Axis.X] Which axis is considered forward when loading models for tile contents.
 * @property {ShadowMode} [shadows=ShadowMode.ENABLED] Determines whether the tileset casts or receives shadows from light sources.
 * @property {number} [maximumScreenSpaceError=16] The maximum screen space error used to drive level of detail refinement.
 * @property {number} [cacheBytes=536870912] The size (in bytes) to which the tile cache will be trimmed, if the cache contains tiles not needed for the current view.
 * @property {number} [maximumCacheOverflowBytes=536870912] The maximum additional memory (in bytes) to allow for cache headroom, if more than {@link Cesium3DTileset#cacheBytes} are needed for the current view.
 * @property {boolean} [cullWithChildrenBounds=true] Optimization option. Whether to cull tiles using the union of their children bounding volumes.
 * @property {boolean} [cullRequestsWhileMoving=true] Optimization option. Don't request tiles that will likely be unused when they come back because of the camera's movement. This optimization only applies to stationary tilesets.
 * @property {number} [cullRequestsWhileMovingMultiplier=60.0] Optimization option. Multiplier used in culling requests while moving. Larger is more aggressive culling, smaller less aggressive culling.
 * @property {number} [processingTimeBudget] Optimization option. The time in milliseconds a frame may spend processing loaded tile content. When undefined, every tile in the processing queue is processed each frame, in queue order. See {@link Cesium3DTileset#processingTimeBudget}.
 * @property {boolean} [preloadWhenHidden=false] Preload tiles when <code>tileset.show</code> is <code>false</code>. Loads tiles as if the tileset is visible but does not render them.
 * @property {boolean} [preloadFlightDestinations=true] Optimization option. Preload tiles at the camera's flight destination while the camera is in flight.
 * @property {boolean} [preferLeaves=false] Optimization option. Prefer loading of leaves first.
 * @property {boolean} [dynamicScreenSpaceError=true] Optimization option. For street-level horizon views, use lower resolution tiles far from the camera. This reduces the amount of data loaded and improves tileset loading time with a slight drop in visual quality in the distance.
 * @property {number} [dynamicScreenSpaceErrorDensity=2.0e-4] Similar to {@link Fog#density}, this option controls the camera distance at which the {@link Cesium3DTileset#dynamicScreenSpaceError} optimization applies. Larger values will cause tiles closer to the camera to be affected.
 * @property {number} [dynamicScreenSpaceErrorFactor=24.0] A parameter that controls the intensity of the {@link Cesium3DTileset#dynamicScreenSpaceError} optimization for tiles on the horizon. Larger values cause lower resolution tiles to load, improving runtime performance at a slight reduction of visual quality.
 * @property {number} [dynamicScreenSpaceErrorHeightFalloff=0.25] A ratio of the tileset's height that determines where "street level" camera views occur. When the camera is below this height, the {@link Cesium3DTileset#dynamicScreenSpaceError} optimization will have the maximum effect, and it will roll off above this value.
 * @property {number} [progressiveResolutionHeightFraction=0.3] Optimization option. If between (0.0, 0.5], tiles at or above the screen space error for the reduced screen resolution of <code>progressiveResolutionHeightFraction*screenHeight</code> will be prioritized first. This can help get a quick layer of tiles down while full resolution tiles continue to load.
 * @property {boolean} [foveatedScreenSpaceError=true] Optimization option. Prioritize loading tiles in the center of the screen by temporarily raising the screen space error for tiles around the edge of the screen. Screen space error returns to normal once all the tiles in the center of the screen as determined by the {@link Cesium3DTileset#foveatedConeSize} are loaded.
 * @property {number} [foveatedConeSize=0.1] Optimization option. Used when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control the cone size that determines which tiles are deferred. Tiles that are inside this cone are loaded immediately. Tiles outside the cone are potentially deferred based on how far outside the cone they are and their screen space error. This is controlled by {@link Cesium3DTileset#foveatedInterpolationCallback} and {@link Cesium3DTileset#foveatedMinimumScreenSpaceErrorRelaxation}. Setting this to 0.0 means the cone will be the line formed by the camera position and its view direction. Setting this to 1.0 means the cone encompasses the entire field of view of the camera, disabling the effect.
 * @property {number} [foveatedMinimumScreenSpaceErrorRelaxation=0.0] Optimization option. Used when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control the starting screen space error relaxation for tiles outside the foveated cone. The screen space error will be raised starting with tileset value up to {@link Cesium3DTileset#maximumScreenSpaceError} based on the provided {@link Cesium3DTileset#foveatedInterpolationCallback}.
 * @property {Cesium3DTileset.foveatedInterpolationCallback} [foveatedInterpolationCallback=Math.lerp] Optimization option. Used when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control how much to raise the screen space error for tiles outside the foveated cone, interpolating between {@link Cesium3DTileset#foveatedMinimumScreenSpaceErrorRelaxation} and {@link Cesium3DTileset#maximumScreenSpaceError}
 * @property {number} [foveatedTimeDelay=0.2] Optimization option. Used when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control how long in seconds to wait after the camera stops moving before deferred tiles start loading in. This time delay prevents requesting tiles around the edges of the screen when the camera is moving. Setting this to 0.0 will immediately request all tiles in any given view.
 * @property {boolean} [skipLevelOfDetail=false] Optimization option. Determines if level of detail skipping should be applied during the traversal.
 * @property {number} [baseScreenSpaceError=1024] When <code>skipLevelOfDetail</code> is <code>true</code>, the screen space error that must be reached before skipping levels of detail.
 * @property {number} [skipScreenSpaceErrorFactor=16] When <code>skipLevelOfDetail</code> is <code>true</code>, a multiplier defining the minimum screen space error to skip. Used in conjunction with <code>skipLevels</code> to determine which tiles to load.
 * @property {number} [skipLevels=1] When <code>skipLevelOfDetail</code> is <code>true</code>, a constant defining the minimum number of levels to skip when loading tiles. When it is 0, no levels are skipped. Used in conjunction with <code>skipScreenSpaceErrorFactor</code> to determine which tiles to load.
 * @property {boolean} [immediatelyLoadDesiredLevelOfDetail=false] When <code>skipLevelOfDetail</code> is <code>true</code>, only tiles that meet the maximum screen space error will ever be downloaded. Skipping factors are ignored and just the desired tiles are loaded.
 * @property {boolean} [loadSiblings=false] When <code>skipLevelOfDetail</code> is <code>true</code>, determines whether siblings of visible tiles are always downloaded during traversal.
 * @property {ClippingPlaneCollection} [clippingPlanes] The {@link ClippingPlaneCollection} used to selectively disable rendering the tileset.
 * @property {ClippingPolygonCollection} [clippingPolygons] The {@link ClippingPolygonCollection} used to selectively disable rendering the tileset.
 * @property {ClassificationType} [classificationType] Determines whether terrain, 3D Tiles or both will be classified by this tileset. See {@link Cesium3DTileset#classificationType} for details about restrictions and limitations.
 * @property {HeightReference} [heightReference] Sets the {@link HeightReference} for features in vector tilesets.
 * @property {Scene} [scene] The {@link CesiumWidget#scene} that the tileset will be rendered in, required for tilesets that specify a {@link heightReference} value for clamping 3D Tiles vector data content- like points, lines, and labels- to terrain or 3D tiles.
 * @property {Ellipsoid} [ellipsoid=Ellipsoid.WGS84] The ellipsoid determining the size and shape of the globe.
 * @property {object} [pointCloudShading] Options for constructing a {@link PointCloudShading} object to control point attenuation based on geometric error and lighting.
 * @property {Cartesian3} [lightColor] The light color when shading models. When <code>undefined</code> the scene's light color is used instead.
 * @property {ImageBasedLighting} [imageBasedLighting] The properties for managing image-based lighting for this tileset.
 * @property {DynamicEnvironmentMapManager.ConstructorOptions} [environmentMapOptions] The properties for managing dynamic environment maps on this tileset.
 * @property {boolean} [backFaceCulling=true] Whether to cull back-facing geometry. When true, back face culling is determined by the glTF material's doubleSided property; when false, back face culling is disabled.
 * @property {boolean} [enableShowOutline=true] Whether to enable outlines for models using the {@link https://github.com/KhronosGroup/glTF/tree/master/extensions/2.0/Vendor/CESIUM_primitive_outline|CESIUM_primitive_outline} extension. This can be set to false to avoid the additional processing of geometry at load time. When false, the showOutlines and outlineColor options are ignored.
 * @property {boolean} [showOutline=true] Whether to display the outline for models using the {@link https://github.com/KhronosGroup/glTF/tree/master/extensions/2.0/Vendor/CESIUM_primitive_outline|CESIUM_primitive_outline} extension. When true, outlines are displayed. When false, outlines are not displayed.
 * @property {Color} [outlineColor=Color.BLACK] The color to use when rendering outlines.
 * @property {boolean} [vectorClassificationOnly=false] Indicates that only the tileset's vector tiles should be used for classification.
 * @property {boolean} [vectorKeepDecodedPositions=false] Whether vector tiles should keep decoded positions in memory. This is used with {@link Cesium3DTileFeature.getPolylinePositions}.
 * @property {BlendOption} [vectorBlendOption=BlendOption.TRANSLUCENT] Determines how vector primitives in the tileset are blended with the scene. Must be {@link BlendOption.OPAQUE} or {@link BlendOption.TRANSLUCENT}; {@link BlendOption.OPAQUE_AND_TRANSLUCENT} is not supported.
 * @property {boolean} [vectorGeoJson=false] Whether GeoJSON content is loaded as vector primitives instead of as a model. Vector primitives fill polygons, where the model draws only their outlines.
 * @property {string|number} [featureIdLabel="featureId_0"] Label of the feature ID set to use for picking and styling. For EXT_mesh_features, this is the feature ID's label property, or "featureId_N" (where N is the index in the featureIds array) when not specified. EXT_feature_metadata did not have a label field, so such feature ID sets are always labeled "featureId_N" where N is the index in the list of all feature Ids, where feature ID attributes are listed before feature ID textures. If featureIdLabel is an integer N, it is converted to the string "featureId_N" automatically. If both per-primitive and per-instance feature IDs are present, the instance feature IDs take priority.
 * @property {string|number} [instanceFeatureIdLabel="instanceFeatureId_0"] Label of the instance feature ID set used for picking and styling. If instanceFeatureIdLabel is set to an integer N, it is converted to the string "instanceFeatureId_N" automatically. If both per-primitive and per-instance feature IDs are present, the instance feature IDs take priority.
 * @property {boolean} [showCreditsOnScreen=false] Whether to display the credits of this tileset on screen.
 * @property {SplitDirection} [splitDirection=SplitDirection.NONE] The {@link SplitDirection} split to apply to this tileset.
 * @property {boolean} [enableCollision=false] When <code>true</code>, enables collisions for camera or CPU picking. While this is <code>true</code> the camera will be prevented from going below the tileset surface if {@link ScreenSpaceCameraController#enableCollisionDetection} is true. This also affects the behavior of {@link HeightReference.CLAMP_TO_GROUND} when clamping to 3D Tiles surfaces. If <code>enableCollision</code> is <code>false</code>, entities may not be correctly clamped to the tileset geometry.
 * @property {boolean} [projectTo2D=false] Whether to accurately project the tileset to 2D. If this is true, the tileset will be projected accurately to 2D, but it will use more memory to do so. If this is false, the tileset will use less memory and will still render in 2D / CV mode, but its projected positions may be inaccurate. This cannot be set after the tileset has been created.
 * @property {boolean} [enablePick=false] Whether to allow collision and CPU picking with <code>pick</code> when using WebGL 1. If using WebGL 2 or above, this option will be ignored. If using WebGL 1 and this is true, the <code>pick</code> operation will work correctly, but it will use more memory to do so. If running with WebGL 1 and this is false, the model will use less memory, but <code>pick</code> will always return <code>undefined</code>. This cannot be set after the tileset has loaded.
 * @property {boolean} [asynchronouslyLoadImagery=false] Whether loading imagery that is draped over the tileset should be done asynchronously. If this is <code>true</code>, then tile content will be displayed with its original texture until the imagery texture is loaded. If this is <code>false</code>, then the tile content will not be displayed until the imagery is ready.
 * @property {string} [debugHeatmapTilePropertyName] The tile variable to colorize as a heatmap. All rendered tiles will be colorized relative to each other's specified variable value.
 * @property {boolean} [debugFreezeFrame=false] For debugging only. Determines if only the tiles from last frame should be used for rendering.
 * @property {boolean} [debugColorizeTiles=false] For debugging only. When true, assigns a random color to each tile.
 * @property {boolean} [enableDebugWireframe=false] For debugging only. This must be true for debugWireframe to work in WebGL1. This cannot be set after the tileset has been created.
 * @property {boolean} [debugWireframe=false] For debugging only. When true, render's each tile's content as a wireframe.
 * @property {EdgeDisplayMode} [edgeDisplayMode=EdgeDisplayMode.SURFACES_ONLY] Controls how edges from the {@link https://github.com/KhronosGroup/glTF/tree/main/extensions/2.0/Vendor/EXT_mesh_primitive_edge_visibility|EXT_mesh_primitive_edge_visibility} glTF extension are rendered relative to surface geometry.
 * @property {boolean} [debugShowBoundingVolume=false] For debugging only. When true, renders the bounding volume for each tile.
 * @property {boolean} [debugShowContentBoundingVolume=false] For debugging only. When true, renders the bounding volume for each tile's content.
 * @property {boolean} [debugShowViewerRequestVolume=false] For debugging only. When true, renders the viewer request volume for each tile.
 * @property {boolean} [debugShowGeometricError=false] For debugging only. When true, draws labels to indicate the geometric error of each tile.
 * @property {boolean} [debugShowRenderingStatistics=false] For debugging only. When true, draws labels to indicate the number of commands, points, triangles and features for each tile.
 * @property {boolean} [debugShowMemoryUsage=false] For debugging only. When true, draws labels to indicate the texture and geometry memory in megabytes used by each tile.
 * @property {boolean} [debugShowUrl=false] For debugging only. When true, draws labels to indicate the url of each tile.
 * @property {boolean} [offThreadIngest=false] Used by {@link Cesium3DTileset.fromUrl}: when <code>true</code>, the tileset json is fetched as an <code>ArrayBuffer</code> and parsed on a web worker when it is 64 KiB or larger. This feature is experimental and is subject to change without Cesium's standard deprecation policy.
 */

/**
 * A {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification|3D Tiles tileset},
 * used for streaming massive heterogeneous 3D geospatial datasets.
 *
 * <div class="notice">
 * This object is normally not instantiated directly, use {@link Cesium3DTileset.fromUrl}.
 * </div>
 *
 * @alias Cesium3DTileset
 * @constructor
 * @experimental Support for loading Gaussian splats content encoded with SPZ compression using the draft glTF extensions {@link https://github.com/CesiumGS/glTF/tree/draft-splat-spz/extensions/2.0/Khronos/KHR_gaussian_splatting | KHR_gaussian_splatting} and {@link https://github.com/CesiumGS/glTF/tree/draft-splat-spz/extensions/2.0/Khronos/KHR_gaussian_splatting_compression_spz_2 | KHR_gaussian_splatting_compression_spz_2} is experimental and is subject change without Cesium's standard deprecation policy.
 * @param {Cesium3DTileset.ConstructorOptions} options An object describing initialization options
 *
 * @exception {DeveloperError} The tileset must be 3D Tiles version 0.0 or 1.0.
 * @exception {DeveloperError} Height reference is not supported without a scene.
 *
 * @example
 * try {
 *   const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *      "http://localhost:8002/tilesets/Seattle/tileset.json"
 *   );
 *   scene.primitives.add(tileset);
 * } catch (error) {
 *   console.error(`Error creating tileset: ${error}`);
 * }
 *
 * @example
 * // Turn on camera collisions with the tileset.
 * try {
 *   const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *      "http://localhost:8002/tilesets/Seattle/tileset.json",
 *      { enableCollision: true }
 *   );
 *   scene.primitives.add(tileset);
 * } catch (error) {
 *   console.error(`Error creating tileset: ${error}`);
 * }
 *
 * @example
 * // Common setting for the skipLevelOfDetail optimization
 * const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *   "http://localhost:8002/tilesets/Seattle/tileset.json", {
 *      skipLevelOfDetail: true,
 *      baseScreenSpaceError: 1024,
 *      skipScreenSpaceErrorFactor: 16,
 *      skipLevels: 1,
 *      immediatelyLoadDesiredLevelOfDetail: false,
 *      loadSiblings: false,
 *      cullWithChildrenBounds: true
 * });
 * scene.primitives.add(tileset);
 *
 * @example
 * // Common settings for the dynamicScreenSpaceError optimization
 * const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *   "http://localhost:8002/tilesets/Seattle/tileset.json", {
 *      dynamicScreenSpaceError: true,
 *      dynamicScreenSpaceErrorDensity: 2.0e-4,
 *      dynamicScreenSpaceErrorFactor: 24.0,
 *      dynamicScreenSpaceErrorHeightFalloff: 0.25
 * });
 * scene.primitives.add(tileset);
 * @see {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification|3D Tiles specification}
 */
class Cesium3DTileset extends Cesium3DTilesetAccessorDonor {
  constructor(options) {
    super();
    this._scene = undefined;
    this._modelUpAxis = undefined;
    this._modelForwardAxis = undefined;
    this._runtimeContentCodec = undefined;
    this._vectorBlendOption = undefined;
    this._heightReference = undefined;
    this._projectTo2D = false;
    this._enablePick = false;
    this._enableDebugWireframe = false;
    this.show = true;
    /**
     * @type {Resource|undefined}
     * @ignore
     */
    this._resource = undefined;
    /**
     * @type {Cesium3DTilesetStatistics|undefined}
     * @ignore
     */
    this._statistics = undefined;
    this._cullWithChildrenBounds = true;
    const resolvedOptions = initializeCesium3DTilesetCoreState(this, options);
    initializeCesium3DTilesetDisplayAndDebug(this, resolvedOptions);
    this._tilesetUpAxis = undefined; // Up axis of a glTF tileset, applied to the root tile transform
    this._releaseCandidateTiles = new Set();
    this._memoryAdjustedScreenSpaceErrorHeld = false;
    this._memoryAdjustedScreenSpaceErrorViewMatrix = new Matrix4();
    this._vectorGeoJson = resolvedOptions.vectorGeoJson ?? false;
    this._featureLayers = new FeatureLayerCollection();

    /**
     * Optimization option. The time in milliseconds a frame may spend processing
     * loaded tile content. When set, tiles whose model is already ready and
     * shallower tiles are processed first, processing stops for the frame once
     * the budget is spent (at least one tile is always processed) and another
     * frame is requested for the rest. Until the initial tiles have loaded, the
     * budget is at least 16 milliseconds. When undefined, every tile in the
     * processing queue is processed each frame, in queue order, with no time
     * limit. Applies to both renderers.
     *
     * @type {number|undefined}
     * @default undefined
     */
    this.processingTimeBudget = resolvedOptions.processingTimeBudget;
  }

  /**
   * The tileset's feature layers: named sets of features defined by its data. Hide a
   * layer to skip loading and rendering its tiles. Currently created from the root
   * tileset JSON's 3D Tiles 1.1 groups, one layer per group. A tile inherits its parent
   * tile's layer, including across external tilesets. If the parent has no layer, the
   * tile uses the layer created from its content's group.
   *
   * @memberof Cesium3DTileset.prototype
   * @type {FeatureLayerCollection}
   * @readonly
   *
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get featureLayers() {
    return this._featureLayers;
  }

  /**
   * Whether GeoJSON content is loaded as vector primitives instead of as a model.
   *
   * @memberof Cesium3DTileset.prototype
   *
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   *
   * @type {boolean}
   * @default false
   * @readonly
   */
  get vectorGeoJson() {
    return this._vectorGeoJson;
  }

  /**
   * Marks the tileset's {@link Cesium3DTileset#style} as dirty, which forces all
   * features to re-evaluate the style in the next frame each is visible.
   */
  makeStyleDirty() {
    this._styleEngine.makeDirty();
  }

  /**
   * Loads the main tileset JSON file or a tileset JSON file referenced from a tile.
   *
   * @exception {RuntimeError} When the tileset asset version is not 0.0, 1.0, or 1.1,
   * or when the tileset contains a required extension that is not supported.
   *
   * @private
   */
  loadTileset(resource, tilesetJson, parentTile) {
    return loadTilesetJson(
      this,
      resource,
      tilesetJson,
      parentTile,
      Cesium3DTileset.checkSupportedExtensions,
    );
  }

  /**
   * Loads the main root.tileset.gltf JSON file.
   *
   * @exception {RuntimeError} When the glTF asset version is not 2.1,
   * or when the tileset contains a required extension that is not supported.
   *
   * @private
   */
  loadTilesetFromGltf(resource, gltfJson, parentTile) {
    return loadTilesetGltf(
      this,
      resource,
      gltfJson,
      parentTile,
      Cesium3DTileset.checkSupportedGltfExtensions,
    );
  }

  /**
   * Perform any pass invariant tasks here. Called after the render pass.
   * @ignore
   * @param {FrameState} frameState
   */
  postPassesUpdate(frameState) {
    if (!defined(this._root)) {
      return;
    }

    cancelOutOfViewRequests(this, frameState);
    raiseLoadProgressEvent(this, frameState);
    this._cache.unloadTiles(this, unloadTile);
    releaseImplicitTiles(this, frameState);

    // If the style wasn't able to be applied this frame (for example,
    // the tileset was hidden), keep it dirty so the engine can try
    // to apply the style next frame.
    if (this._styleApplied) {
      this._styleEngine.resetDirty();
    }
    this._styleApplied = false;
  }

  /**
   * Perform any pass invariant tasks here. Called before any passes are executed.
   * @ignore
   * @param {FrameState} frameState
   */
  prePassesUpdate(frameState) {
    if (!defined(this._root)) {
      return;
    }

    const memoryExceeded = processTiles(this, frameState);
    updateMemoryAdjustedScreenSpaceError(this, frameState, memoryExceeded);

    // Update clipping planes
    const clippingPlanes = this._clippingPlanes;
    this._clippingPlanesOriginMatrixDirty = true;
    if (defined(clippingPlanes) && clippingPlanes.enabled) {
      clippingPlanes.update(frameState);
    }

    // Update clipping polygons
    const clippingPolygons = this._clippingPolygons;
    if (defined(clippingPolygons) && clippingPolygons.enabled) {
      clippingPolygons.update(frameState);
    }

    // After a polygon add/remove, mark loaded tiles so their content rebakes
    // clipping textures. Done once per frame to dedupe multiple changes.
    if (this._clippingPolygonsNeedRebake) {
      this._clippingPolygonsNeedRebake = false;
      this._cache.forEachLoadedTile((tile) => {
        tile.clippingPolygonsNeedRebake = true;
      });
    }

    if (!defined(this._loadTimestamp)) {
      this._loadTimestamp = JulianDate.clone(frameState.time);
    }
    this._timeSinceLoad = Math.max(
      JulianDate.secondsDifference(frameState.time, this._loadTimestamp) * 1000,
      0.0,
    );

    if (this.dynamicScreenSpaceError) {
      updateDynamicScreenSpaceError(this, frameState);
    }

    if (frameState.newFrame) {
      this._cache.reset();
    }
  }

  /**
   * Unloads all tiles that weren't selected the previous frame.  This can be used to
   * explicitly manage the tile cache and reduce the total number of tiles loaded below
   * {@link Cesium3DTileset#cacheBytes}.
   * <p>
   * Tile unloads occur at the next frame to keep all the WebGL delete calls
   * within the render loop.
   * </p>
   */
  trimLoadedTiles() {
    this._cache.trim();
  }

  /**
   * @private
   * @param {object} passOptions
   * @returns {Cesium3DTilesetTraversal}
   */
  getTraversal(passOptions) {
    const { pass } = passOptions;
    if (
      pass === Cesium3DTilePass.MOST_DETAILED_PRELOAD ||
      pass === Cesium3DTilePass.MOST_DETAILED_PICK
    ) {
      return Cesium3DTilesetMostDetailedTraversal;
    }
    return this.isSkippingLevelOfDetail
      ? Cesium3DTilesetSkipTraversal
      : Cesium3DTilesetBaseTraversal;
  }

  /**
   * @ignore
   * @param {FrameState} frameState
   */
  update(frameState) {
    // Forward-wire the scene reference into the invalidation feed once. The
    // feed needs Scene to bump _snapshotVersion, but Cesium3DTileset is often
    // constructed before being added to a scene.
    if (
      defined(this._invalidationFeed) &&
      defined(frameState) &&
      defined(frameState.scene) &&
      typeof this._invalidationFeed.setScene === "function"
    ) {
      this._invalidationFeed.setScene(frameState.scene);
    }
    this.updateForPass(frameState, frameState.tilesetPassState);
  }

  /**
   * @ignore
   * @param {FrameState} frameState
   * @param {object} tilesetPassState
   */
  updateForPass(frameState, tilesetPassState) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.object("frameState", frameState);
    Check.typeOf.object("tilesetPassState", tilesetPassState);
    //>>includeEnd('debug');

    this.imageryLayers._update();

    const pass = tilesetPassState.pass;
    if (
      (pass === Cesium3DTilePass.PRELOAD &&
        (!this.preloadWhenHidden || this.show)) ||
      (pass === Cesium3DTilePass.PRELOAD_FLIGHT &&
        (!this.preloadFlightDestinations ||
          (!this.show && !this.preloadWhenHidden))) ||
      (pass === Cesium3DTilePass.REQUEST_RENDER_MODE_DEFER_CHECK &&
        ((!this._cullRequestsWhileMoving && this.foveatedTimeDelay <= 0) ||
          !this.show))
    ) {
      return;
    }

    const originalCommandList = frameState.commandList;
    const originalCamera = frameState.camera;
    const originalCullingVolume = frameState.cullingVolume;

    tilesetPassState.ready = false;

    const passOptions = Cesium3DTilePass.getPassOptions(pass);
    const ignoreCommands = passOptions.ignoreCommands;

    const commandList = tilesetPassState.commandList ?? originalCommandList;
    const commandStart = commandList.length;

    frameState.commandList = commandList;
    frameState.camera = tilesetPassState.camera ?? originalCamera;
    frameState.cullingVolume =
      tilesetPassState.cullingVolume ?? originalCullingVolume;

    if (passOptions.isRender) {
      // The manager owns a multi-frame generation state machine (radiance ->
      // convolutions -> irradiance -> spherical harmonics, one stage per call)
      // and its own reset trigger when the sun moves past
      // maximumSecondsDifference. It must therefore tick on every render pass,
      // outside the `show` / `defined(this._root)` / selected-tile gates below:
      // skipping a call while hidden or while nothing is selected freezes an
      // in-flight generation and suppresses the regeneration that consumers
      // will need on re-show. Selected-tile counts may reorder bounded work,
      // never gate the tick (see updateEnvironmentMapForSelectedConsumers).
      const environmentMapManager = this._environmentMapManager;
      if (defined(this._root)) {
        environmentMapManager.position = this.boundingSphere.center;
      }
      environmentMapManager.update(frameState);

      // Normal traversal reports final demand after selectTiles below. These
      // paths return or skip traversal before that registration point, so make
      // their lack of render consumers explicit instead of leaving the queued
      // WebGPU manager tick conservatively UNKNOWN/HIGH.
      recordEnvironmentMapNoDemandForSkippedTraversal(this, frameState);
    }

    const passStatistics = this._statisticsPerPass[pass];

    if (this.show || ignoreCommands) {
      this._pass = pass;
      tilesetPassState.ready = update(
        this,
        frameState,
        passStatistics,
        passOptions,
      );
    }

    if (ignoreCommands) {
      commandList.length = commandStart;
    }

    frameState.commandList = originalCommandList;
    frameState.camera = originalCamera;
    frameState.cullingVolume = originalCullingVolume;
  }

  /**
   * <code>true</code> if the tileset JSON file lists the extension in extensionsUsed; otherwise, <code>false</code>.
   * @param {string} extensionName The name of the extension to check.
   *
   * @returns {boolean} <code>true</code> if the tileset JSON file lists the extension in extensionsUsed; otherwise, <code>false</code>.
   */
  hasExtension(extensionName) {
    if (!defined(this._extensionsUsed)) {
      return false;
    }

    return this._extensionsUsed.includes(extensionName);
  }

  /**
   * <code>true</code> if the tileset declares its content as vector data with
   * <code>3DTILES_content_gltf_vector</code> (3D Tiles 1.1) or <code>3DTILES_tileset_vectors</code> (3D Tiles 2.0).
   *
   * @returns {boolean} <code>true</code> if the tileset is a vector tileset; otherwise, <code>false</code>.
   *
   * @private
   */
  isVectorTileset() {
    return (
      this.hasExtension("3DTILES_content_gltf_vector") ||
      this.hasExtension("3DTILES_tileset_vectors")
    );
  }

  /**
   * Returns true if this object was destroyed; otherwise, false.
   * <br /><br />
   * If this object was destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.
   *
   * @returns {boolean} <code>true</code> if this object was destroyed; otherwise, <code>false</code>.
   *
   * @see Cesium3DTileset#destroy
   */
  isDestroyed() {
    return false;
  }

  /**
   * Destroys the WebGL resources held by this object.  Destroying an object allows for deterministic
   * release of WebGL resources, instead of relying on the garbage collector to destroy this object.
   * <br /><br />
   * Once an object is destroyed, it should not be used; calling any function other than
   * <code>isDestroyed</code> will result in a {@link DeveloperError} exception.  Therefore,
   * assign the return value (<code>undefined</code>) to the object as done in the example.
   *
   * @exception {DeveloperError} This object was destroyed, i.e., destroy() was called.
   *
   * @example
   * tileset = tileset && tileset.destroy();
   *
   * @see Cesium3DTileset#isDestroyed
   */
  destroy() {
    setPhotogrammetryDelighterActive(this, false);
    this._pointCloudEyeDomeLighting =
      this._pointCloudEyeDomeLighting &&
      this._pointCloudEyeDomeLighting.destroy();
    this._tileDebugLabels =
      this._tileDebugLabels && this._tileDebugLabels.destroy();

    this._removeClippingPolygonAdded =
      this._removeClippingPolygonAdded && this._removeClippingPolygonAdded();
    this._removeClippingPolygonRemoved =
      this._removeClippingPolygonRemoved &&
      this._removeClippingPolygonRemoved();

    this._clippingPlanes =
      this._clippingPlanes && this._clippingPlanes.destroy();
    // 1.145 detaches the ClippingPolygonCollection instead of destroying it.
    // Route the detach through setOwner rather than assigning undefined: the
    // collection holds no GPU resources of its own any more, but a backend
    // feature renderer may (the WebGPU signed-distance path holds three
    // textures) and setOwner is the only thing that releases them.
    ClippingPolygonCollection.setOwner(undefined, this, "_clippingPolygons");

    // Traverse the tree and destroy all tiles
    if (defined(this._root)) {
      const stack = scratchStack;
      stack.push(this._root);

      while (stack.length > 0) {
        const tile = stack.pop();
        tile.destroy();

        const children = tile.children;
        for (let i = 0; i < children.length; ++i) {
          stack.push(children[i]);
        }
      }
    }
    this._root = undefined;

    if (
      this._shouldDestroyImageBasedLighting &&
      !this._imageBasedLighting.isDestroyed()
    ) {
      this._imageBasedLighting.destroy();
    }
    this._imageBasedLighting = undefined;

    if (!this._environmentMapManager.isDestroyed()) {
      this._environmentMapManager.destroy();
    }
    this._environmentMapManager = undefined;

    if (!this._imageryLayers.isDestroyed()) {
      this.imageryLayers.layerAdded.removeEventListener(
        this._imageryLayersListener,
      );
      this.imageryLayers.layerRemoved.removeEventListener(
        this._imageryLayersListener,
      );
      this.imageryLayers.layerMoved.removeEventListener(
        this._imageryLayersListener,
      );
      this.imageryLayers.layerShownOrHidden.removeEventListener(
        this._imageryLayersListener,
      );
      this._imageryLayers.destroy();
    }
    this._imageryLayers = undefined;

    return destroyObject(this);
  }

  /**
   * Get the height of the loaded surface at a given cartographic. This function will only take into account meshes for loaded tiles, not neccisarily the most detailed tiles available for a tileset. This function will always return undefined when sampling a point cloud.
   *
   * @param {Cartographic} cartographic The cartographic for which to find the height.
   * @param {Scene} scene The scene where visualization is taking place.
   * @returns {number|undefined} The height of the cartographic or undefined if it could not be found.
   *
   * @example
   * const tileset = await Cesium.Cesium3DTileset.fromIonAssetId(124624234);
   * scene.primitives.add(tileset);
   *
   * const height = tileset.getHeight(scene.camera.positionCartographic, scene);
   */
  getHeight(cartographic, scene) {
    return getTilesetHeight(this, cartographic, scene);
  }

  updateHeight(cartographic, callback, ellipsoid) {
    return updateTilesetHeight(this, cartographic, callback, ellipsoid);
  }

  pick(ray, frameState, result) {
    return pickTileset(this, ray, frameState, result);
  }

  isGltfExtensionUsed(gltfExtensionName) {
    return isTilesetGltfExtensionUsed(this, gltfExtensionName);
  }

  isGltfExtensionRequired(gltfExtensionName) {
    return isTilesetGltfExtensionRequired(this, gltfExtensionName);
  }
}

installCesium3DTilesetAccessors(Cesium3DTileset.prototype);

/**
 * Creates a {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification|3D Tiles tileset},
 * used for streaming massive heterogeneous 3D geospatial datasets, from a Cesium ion asset ID.
 *
 * @param {number} assetId The Cesium ion asset id.
 * @param {Cesium3DTileset.ConstructorOptions} [options] An object describing initialization options
 * @returns {Promise<Cesium3DTileset>}
 *
 * @exception {RuntimeError} When the tileset asset version is not 0.0, 1.0, or 1.1,
 * or when the tileset contains a required extension that is not supported.
 *
 * @see Cesium3DTileset#fromUrl
 *
 * @example
 * // Load a Cesium3DTileset with a Cesium ion asset ID of 124624234
 * try {
 *   const tileset = await Cesium.Cesium3DTileset.fromIonAssetId(124624234);
 *   scene.primitives.add(tileset);
 * } catch (error) {
 *   console.error(`Error creating tileset: ${error}`);
 * }
 */
Cesium3DTileset.fromIonAssetId = async function (assetId, options) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("assetId", assetId);
  //>>includeEnd('debug');

  const resource = await IonResource.fromAssetId(assetId);
  return Cesium3DTileset.fromUrl(resource, options);
};

/**
 * Creates a {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification|3D Tiles tileset},
 * used for streaming massive heterogeneous 3D geospatial datasets.
 *
 * @param {Resource|string} url The url to a tileset JSON file, or to a glTF JSON file with the <code>3DTILES_tileset</code> extension.
 * @param {Cesium3DTileset.ConstructorOptions} [options] An object describing initialization options
 * @returns {Promise<Cesium3DTileset>}
 *
 * @exception {RuntimeError} When the tileset asset version is not 0.0, 1.0, or 1.1,
 * or when the tileset contains a required extension that is not supported.
 * @exception {RuntimeError} When a glTF tileset's asset version is not 2.1,
 * or when it contains a required extension that is not supported.
 *
 * @see Cesium3DTileset#fromIonAssetId
 *
 * @example
 * try {
 *   const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *      "http://localhost:8002/tilesets/Seattle/tileset.json"
 *   );
 *   scene.primitives.add(tileset);
 * } catch (error) {
 *   console.error(`Error creating tileset: ${error}`);
 * }
 *
 * @example
 * // Load a 3D Tiles 2.0 tileset
 * const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *   "http://localhost:8002/tilesets/Seattle/root.tileset.gltf"
 * );
 * scene.primitives.add(tileset);
 *
 * @example
 * // Common setting for the skipLevelOfDetail optimization
 * const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *   "http://localhost:8002/tilesets/Seattle/tileset.json", {
 *      skipLevelOfDetail: true,
 *      baseScreenSpaceError: 1024,
 *      skipScreenSpaceErrorFactor: 16,
 *      skipLevels: 1,
 *      immediatelyLoadDesiredLevelOfDetail: false,
 *      loadSiblings: false,
 *      cullWithChildrenBounds: true
 * });
 * scene.primitives.add(tileset);
 *
 * @example
 * // Common settings for the dynamicScreenSpaceError optimization
 * const tileset = await Cesium.Cesium3DTileset.fromUrl(
 *   "http://localhost:8002/tilesets/Seattle/tileset.json", {
 *      dynamicScreenSpaceError: true,
 *      dynamicScreenSpaceErrorDensity: 2.0e-4,
 *      dynamicScreenSpaceErrorFactor: 24.0,
 *      dynamicScreenSpaceErrorHeightFalloff: 0.25
 * });
 * scene.primitives.add(tileset);
 */
Cesium3DTileset.fromUrl = async function (url, options) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("url", url);
  //>>includeEnd('debug');

  options = options ?? Frozen.EMPTY_OBJECT;

  const resource = Resource.createIfNeeded(url);
  const tilesetJson = await Cesium3DTileset.loadJson(resource, options);
  if (hasExtension(tilesetJson, "3DTILES_tileset")) {
    return createTilesetFromGltf(
      Cesium3DTileset,
      resource,
      tilesetJson,
      options,
    );
  }
  return createTilesetFromJson(Cesium3DTileset, resource, tilesetJson, options);
};

/**
 * Creates a {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification|3D Tiles tileset},
 * used for streaming massive heterogeneous 3D geospatial datasets.
 *
 * @param {Resource|string} url The url to a tileset JSON file.
 * @param {Cesium3DTileset.ConstructorOptions} [options] An object describing initialization options
 * @returns {Promise<Cesium3DTileset>}
 *
 * @exception {RuntimeError} When the tileset asset version is not 0.0, 1.0, or 1.1,
 * or when the tileset contains a required extension that is not supported.
 *
 * @see Cesium3DTileset#fromIonAssetId
 *
 * @deprecated Cesium3DTileset.fromGltf was deprecated in CesiumJS 1.148.1 and will be removed in 1.152. Use {@link Cesium3DTileset.fromUrl} instead.
 */
Cesium3DTileset.fromGltf = async function (url, options) {
  deprecationWarning(
    "Cesium3DTileset.fromGltf",
    "Cesium3DTileset.fromGltf was deprecated in CesiumJS 1.148.1 and will be removed in 1.152. Use Cesium3DTileset.fromUrl instead.",
  );
  return Cesium3DTileset.fromUrl(url, options);
};

const _defaultResourceFetchJson = Resource.prototype.fetchJson;

/**
 * Provides a hook to override the method used to request the tileset json
 * useful when fetching tilesets from remote servers
 * @param {Resource|string} tilesetUrl The url of the json file to be fetched
 * @param {object} [options] Object with the following properties:
 * @param {boolean} [options.offThreadIngest=false] When <code>true</code>, the json is fetched as an <code>ArrayBuffer</code> and parsed on a web worker when it is 64 KiB or larger.
 * @returns {Promise<object>} A promise that resolves with the fetched json data
 */
Cesium3DTileset.loadJson = function (tilesetUrl, options) {
  if (options?.offThreadIngest !== true) {
    const resource = Resource.createIfNeeded(tilesetUrl);
    return resource.fetchJson();
  }
  if (
    tilesetUrl instanceof Resource &&
    tilesetUrl.fetchJson !== _defaultResourceFetchJson
  ) {
    return tilesetUrl.fetchJson();
  }
  const resource = Resource.createIfNeeded(tilesetUrl);
  if (
    resource.fetchJson !== _defaultResourceFetchJson ||
    Resource.prototype.fetchJson !== _defaultResourceFetchJson
  ) {
    return resource.fetchJson();
  }
  const jsonResource = resource.getDerivedResource({
    headers: {
      Accept: "application/json,*/*;q=0.01",
      ...(resource.headers ?? {}),
    },
  });
  const bufferPromise = jsonResource.fetchArrayBuffer();
  if (!defined(bufferPromise)) {
    return undefined;
  }
  return bufferPromise.then((buffer) => {
    if (!defined(buffer)) {
      return undefined;
    }
    return parseJsonPayloadOffThread(buffer).then((result) => result.json);
  });
};

Cesium3DTileset.supportedExtensions = {
  "3DTILES_metadata": true,
  "3DTILES_implicit_tiling": true,
  "3DTILES_content_gltf": true,
  "3DTILES_content_gltf_vector": true,
  "3DTILES_multiple_contents": true,
  "3DTILES_bounding_volume_S2": true,
  "3DTILES_batch_table_hierarchy": true,
  "3DTILES_draco_point_compression": true,
  MAXAR_content_geojson: true,
};

/**
 * Checks to see if a given extension is supported by Cesium3DTileset. If
 * the extension is not supported by Cesium3DTileset, it throws a RuntimeError.
 *
 * @param {object} extensionsRequired The extensions we wish to check
 *
 * @private
 */
Cesium3DTileset.checkSupportedExtensions = function (extensionsRequired) {
  for (let i = 0; i < extensionsRequired.length; i++) {
    if (!Cesium3DTileset.supportedExtensions[extensionsRequired[i]]) {
      throw new RuntimeError(
        `Unsupported 3D Tiles Extension: ${extensionsRequired[i]}`,
      );
    }
  }
};

Cesium3DTileset.supportedGltfExtensions = {
  "3DTILES_tileset": true,
  "3DTILES_implicit_tiling": true,
  "3DTILES_shape_ellipsoid_region": true,
  EXT_geospatial_crs: true,
  EXT_geospatial_crs_wkid: true,
};

/**
 * Checks to see if a given extension is supported for 3D Tiles 2.0 tilesets.
 * If the extension is not supported, it throws a RuntimeError.
 *
 * @param {object} extensionsRequired The extensions we wish to check
 *
 * @private
 */
Cesium3DTileset.checkSupportedGltfExtensions = function (extensionsRequired) {
  for (let i = 0; i < extensionsRequired.length; i++) {
    if (!Cesium3DTileset.supportedGltfExtensions[extensionsRequired[i]]) {
      throw new RuntimeError(
        `Unsupported 3D Tiles GLTF Extension: ${extensionsRequired[i]}`,
      );
    }
  }
};
/**
 * Optimization option. Used as a callback when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control how much to raise the screen space error for tiles outside the foveated cone,
 * interpolating between {@link Cesium3DTileset#foveatedMinimumScreenSpaceErrorRelaxation} and {@link Cesium3DTileset#maximumScreenSpaceError}.
 *
 * @callback Cesium3DTileset.foveatedInterpolationCallback
 * @default Math.lerp
 *
 * @param {number} p The start value to interpolate.
 * @param {number} q The end value to interpolate.
 * @param {number} time The time of interpolation generally in the range <code>[0.0, 1.0]</code>.
 * @returns {number} The interpolated value.
 */
export {
  recordEnvironmentMapNoDemandForSkippedTraversal,
  updateEnvironmentMapForSelectedConsumers,
};
export default Cesium3DTileset;
