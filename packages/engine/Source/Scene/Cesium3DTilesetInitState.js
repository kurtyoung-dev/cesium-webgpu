import {
  Check,
  defined,
  DeveloperError,
  Ellipsoid,
  Event,
  FixedFrameTransforms,
  Frozen,
  Math as CesiumMath,
  Matrix4,
  RuntimeError,
} from "@cesium/core";
import { constructBoundingVolumeJson } from "@cesium/gltf";
import ApproximateTerrainHeights from "../Core/ApproximateTerrainHeights.js";
import ManagedArray from "../Core/ManagedArray.js";
import Axis from "./Axis.js";
import BlendOption from "./BlendOption.js";
import Cesium3DTileColorBlendMode from "./Cesium3DTileColorBlendMode.js";
import Cesium3DTileOptimizations from "./Cesium3DTileOptimizations.js";
import Cesium3DTilePass from "./Cesium3DTilePass.js";
import Cesium3DTileRefine from "./Cesium3DTileRefine.js";
import Cesium3DTilesetCache from "./Cesium3DTilesetCache.js";
import { createCredits } from "./Cesium3DTilesetFrameUpdate.js";
import {
  makeTile,
  makeTileFromGltfNode,
  processMetadataExtension,
} from "./Cesium3DTilesetRequestAndProcess.js";
import Cesium3DTilesInvalidationFeed from "./Cesium3DTilesInvalidationFeed.js";
import TilePathEncoding from "./TilePathEncoding.js";
import Cesium3DTilesetHeatmap from "./Cesium3DTilesetHeatmap.js";
import Cesium3DTilesetStatistics from "./Cesium3DTilesetStatistics.js";
import Cesium3DTileStyleEngine from "./Cesium3DTileStyleEngine.js";
import { isHeightReferenceClamp } from "./HeightReference.js";
import hasExtension from "./hasExtension.js";
import ModelUtility from "./Model/ModelUtility.js";
import PointCloudEyeDomeLighting from "./PointCloudEyeDomeLighting.js";
import { setPhotogrammetryDelighterActive } from "./Model/TilesetPhotogrammetryDelighter.js";
import PointCloudShading from "./PointCloudShading.js";
import ShadowMode from "./ShadowMode.js";
import ImageryLayerCollection from "./ImageryLayerCollection.js";

function initializeCesium3DTilesetCoreState(tileset, options) {
  options = options ?? Frozen.EMPTY_OBJECT;

  tileset._url = undefined;
  tileset._basePath = undefined;
  tileset._root = undefined;
  tileset._resource = undefined;
  tileset._asset = undefined; // Metadata for the entire tileset
  tileset._properties = undefined; // Metadata for per-model/point/etc properties
  tileset._geometricError = undefined; // Geometric error when the tree is not rendered at all
  tileset._scaledGeometricError = undefined; // Geometric error scaled by root tile scale
  tileset._extensionsUsed = undefined;
  tileset._extensions = undefined;
  tileset._modelUpAxis = undefined;
  tileset._modelForwardAxis = undefined;
  tileset._cache = new Cesium3DTilesetCache();
  tileset._processingQueue = [];
  tileset._selectedTiles = [];
  tileset._emptyTiles = [];
  tileset._requestedTiles = [];
  tileset._selectedTilesToStyle = [];
  tileset._loadTimestamp = undefined;
  tileset._timeSinceLoad = 0.0;
  tileset._updatedVisibilityFrame = 0;
  tileset._updatedModelMatrixFrame = 0;
  tileset._modelMatrixChanged = false;
  tileset._previousModelMatrix = undefined;
  tileset._extras = undefined;
  tileset._credits = undefined;

  tileset._showCreditsOnScreen = options.showCreditsOnScreen ?? false;
  tileset._delightPhotogrammetry = Boolean(options.delightPhotogrammetry);
  if (tileset._delightPhotogrammetry) {
    setPhotogrammetryDelighterActive(tileset, true);
  }
  tileset._delightPhotogrammetryThrottle = Boolean(
    options.delightPhotogrammetryThrottle,
  );
  tileset._nightCityEmission = Boolean(options.nightCityEmission);

  tileset._cullWithChildrenBounds = options.cullWithChildrenBounds ?? true;
  tileset._allTilesAdditive = true;

  tileset._hasMixedContent = false;

  tileset._stencilClearCommand = undefined;
  tileset._backfaceCommands = new ManagedArray();

  tileset._maximumScreenSpaceError = options.maximumScreenSpaceError ?? 16;
  tileset._memoryAdjustedScreenSpaceError = tileset._maximumScreenSpaceError;

  tileset._cacheBytes = options.cacheBytes ?? 512 * 1024 * 1024;
  //>>includeStart('debug', pragmas.debug);
  Check.typeOf.number.greaterThanOrEquals("cacheBytes", tileset._cacheBytes, 0);
  //>>includeEnd('debug');

  const maximumCacheOverflowBytes =
    options.maximumCacheOverflowBytes ?? 512 * 1024 * 1024;
  //>>includeStart('debug', pragmas.debug);
  Check.typeOf.number.greaterThanOrEquals(
    "maximumCacheOverflowBytes",
    maximumCacheOverflowBytes,
    0,
  );
  //>>includeEnd('debug');
  tileset._maximumCacheOverflowBytes = maximumCacheOverflowBytes;

  tileset._styleEngine = new Cesium3DTileStyleEngine();
  tileset._styleApplied = false;

  tileset._modelMatrix = defined(options.modelMatrix)
    ? Matrix4.clone(options.modelMatrix)
    : Matrix4.clone(Matrix4.IDENTITY);

  tileset._addHeightCallbacks = [];

  tileset._statistics = new Cesium3DTilesetStatistics();
  tileset._statisticsLast = new Cesium3DTilesetStatistics();
  tileset._statisticsPerPass = new Array(Cesium3DTilePass.NUMBER_OF_PASSES);

  for (let i = 0; i < Cesium3DTilePass.NUMBER_OF_PASSES; ++i) {
    tileset._statisticsPerPass[i] = new Cesium3DTilesetStatistics();
  }

  tileset._requestedTilesInFlight = [];

  tileset._maximumPriority = {
    foveatedFactor: -Number.MAX_VALUE,
    depth: -Number.MAX_VALUE,
    distance: -Number.MAX_VALUE,
    reverseScreenSpaceError: -Number.MAX_VALUE,
  };
  tileset._minimumPriority = {
    foveatedFactor: Number.MAX_VALUE,
    depth: Number.MAX_VALUE,
    distance: Number.MAX_VALUE,
    reverseScreenSpaceError: Number.MAX_VALUE,
  };
  tileset._heatmap = new Cesium3DTilesetHeatmap(
    options.debugHeatmapTilePropertyName,
  );

  /**
   * Optimization option. Don't request tiles that will likely be unused when they come back because of the camera's movement. This optimization only applies to stationary tilesets.
   *
   * @type {boolean}
   * @default true
   */
  tileset.cullRequestsWhileMoving = options.cullRequestsWhileMoving ?? true;
  tileset._cullRequestsWhileMoving = false;

  /**
   * Optimization option. Multiplier used in culling requests while moving. Larger is more aggressive culling, smaller less aggressive culling.
   *
   * @type {number}
   * @default 60.0
   */
  tileset.cullRequestsWhileMovingMultiplier =
    options.cullRequestsWhileMovingMultiplier ?? 60.0;

  /**
   * Optimization option. If between (0.0, 0.5], tiles at or above the screen space error for the reduced screen resolution of <code>progressiveResolutionHeightFraction*screenHeight</code> will be prioritized first. This can help get a quick layer of tiles down while full resolution tiles continue to load.
   *
   * @type {number}
   * @default 0.3
   */
  tileset.progressiveResolutionHeightFraction = CesiumMath.clamp(
    options.progressiveResolutionHeightFraction ?? 0.3,
    0.0,
    0.5,
  );

  /**
   * Optimization option. Prefer loading of leaves first.
   *
   * @type {boolean}
   * @default false
   */
  tileset.preferLeaves = options.preferLeaves ?? false;

  tileset._tilesLoaded = false;
  tileset._initialTilesLoaded = false;

  tileset._tileDebugLabels = undefined;

  tileset._classificationType = options.classificationType;
  tileset._heightReference = options.heightReference;
  tileset._scene = options.scene;

  //>>includeStart('debug', pragmas.debug);
  if (
    isHeightReferenceClamp(tileset._heightReference) &&
    !defined(tileset._scene)
  ) {
    throw new DeveloperError(
      "Height reference is not supported without a scene.",
    );
  }
  //>>includeEnd('debug');

  // Optional 3D Tiles live invalidation feed (Phase 0.5 Phase 1). Constructed
  // only when the caller passes either a fully-built feed or an adapter +
  // layer list. Tilesets without this option are completely unaffected.
  tileset._invalidationFeed = undefined;
  if (defined(options.invalidationFeed)) {
    const feedOpt = options.invalidationFeed;
    // Accept either a fully-built Cesium3DTilesInvalidationFeed instance OR
    // a config object { adapter, layers, pathEncoding }. Each tileset owning
    // its own feed (with its own encoding) is the whole point of the
    // TilePathEncoding rewrite.
    if (feedOpt instanceof Cesium3DTilesInvalidationFeed) {
      tileset._invalidationFeed = feedOpt;
    } else if (
      defined(feedOpt) &&
      defined(feedOpt.adapter) &&
      defined(feedOpt.layers)
    ) {
      tileset._invalidationFeed = new Cesium3DTilesInvalidationFeed(tileset, {
        adapter: feedOpt.adapter,
        layers: feedOpt.layers,
        pathEncoding: feedOpt.pathEncoding ?? TilePathEncoding.CHILD_INDEX,
        scene: tileset._scene,
      });
    } else {
      // Legacy: duck-typed feed instance (setScene present).
      tileset._invalidationFeed = feedOpt;
    }
    if (
      defined(tileset._invalidationFeed) &&
      typeof tileset._invalidationFeed.setScene === "function" &&
      defined(tileset._scene)
    ) {
      tileset._invalidationFeed.setScene(tileset._scene);
    }
  } else if (
    defined(options.invalidationFeedAdapter) &&
    defined(options.invalidationFeedLayers)
  ) {
    tileset._invalidationFeed = new Cesium3DTilesInvalidationFeed(this, {
      adapter: options.invalidationFeedAdapter,
      layers: options.invalidationFeedLayers,
      pathEncoding:
        options.invalidationFeedPathEncoding ?? TilePathEncoding.CHILD_INDEX,
      scene: tileset._scene,
    });
  }

  tileset._ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;

  tileset._initialClippingPlanesOriginMatrix = Matrix4.IDENTITY; // Computed from the tileset JSON.
  tileset._clippingPlanesOriginMatrix = undefined; // Combines the above with any run-time transforms.
  tileset._clippingPlanesOriginMatrixDirty = true;

  tileset._vectorClassificationOnly = options.vectorClassificationOnly ?? false;

  tileset._vectorKeepDecodedPositions =
    options.vectorKeepDecodedPositions ?? false;

  tileset._vectorBlendOption =
    options.vectorBlendOption ?? BlendOption.TRANSLUCENT;

  /**
   * The collection of <code>ImageryLayer</code> objects providing 2D georeferenced
   * image data that will be rendered over the tileset.
   *
   * @private
   * @type {ImageryLayerCollection}
   * @readonly
   */
  tileset._imageryLayers = new ImageryLayerCollection(tileset);

  /**
   * A counter that will be increased for each modification of the
   * imagery layers (i.e. for each layerAdded, layerRemoved,
   * layerMoved, or layerShownOrHidden event). This can be used
   * by the <code>ModelImagery</code> class to detect changes in
   * the imagery, and trigger the appropriate updates.
   *
   * @private
   */
  tileset._imageryLayersModificationCounter = 0;

  /**
   * A listener that will be attached to the layerAdded, layerRemoved,
   * layerMoved, and layerShownOrHidden events of the imagery layers,
   * and increment the imagery layers modification counter for each
   * event.
   *
   * @private
   * @readonly
   */
  tileset._imageryLayersListener = () => {
    tileset._imageryLayersModificationCounter++;
  };

  // Attach the imagery layers listener to all events of
  // the imagery layers collection
  tileset.imageryLayers.layerAdded.addEventListener(
    tileset._imageryLayersListener,
  );
  tileset.imageryLayers.layerRemoved.addEventListener(
    tileset._imageryLayersListener,
  );
  tileset.imageryLayers.layerMoved.addEventListener(
    tileset._imageryLayersListener,
  );
  tileset.imageryLayers.layerShownOrHidden.addEventListener(
    tileset._imageryLayersListener,
  );

  /**
   * Whether loading imagery that is draped over the tileset should be
   * done asynchronously. If this is <code>true</code>, then tile content
   * will be displayed with its original texture until the imagery texture
   * is loaded. If this is <code>false</code>, then the tile content will
   * not be displayed until the imagery is ready.
   *
   * @private
   */
  tileset._asynchronouslyLoadImagery =
    options.asynchronouslyLoadImagery ?? false;

  /**
   * Preload tiles when <code>tileset.show</code> is <code>false</code>. Loads tiles as if the tileset is visible but does not render them.
   *
   * @type {boolean}
   * @default false
   */
  tileset.preloadWhenHidden = options.preloadWhenHidden ?? false;

  /**
   * Optimization option. Fetch tiles at the camera's flight destination while the camera is in flight.
   *
   * @type {boolean}
   * @default true
   */
  tileset.preloadFlightDestinations = options.preloadFlightDestinations ?? true;
  tileset._pass = undefined; // Cesium3DTilePass

  /**
   * Optimization option. For street-level horizon views, use lower resolution tiles far from the camera. This reduces
   * the amount of data loaded and improves tileset loading time with a slight drop in visual quality in the distance.
   * <p>
   * This optimization is strongest when the camera is close to the ground plane of the tileset and looking at the
   * horizon. Furthermore, the results are more accurate for tightly fitting bounding volumes like box and region.
   *
   * @type {boolean}
   * @default true
   */
  tileset.dynamicScreenSpaceError = options.dynamicScreenSpaceError ?? true;

  /**
   * Optimization option. Prioritize loading tiles in the center of the screen by temporarily raising the
   * screen space error for tiles around the edge of the screen. Screen space error returns to normal once all
   * the tiles in the center of the screen as determined by the {@link Cesium3DTileset#foveatedConeSize} are loaded.
   *
   * @type {boolean}
   * @default true
   */
  tileset.foveatedScreenSpaceError = options.foveatedScreenSpaceError ?? true;
  tileset._foveatedConeSize = options.foveatedConeSize ?? 0.1;
  tileset._foveatedMinimumScreenSpaceErrorRelaxation =
    options.foveatedMinimumScreenSpaceErrorRelaxation ?? 0.0;

  /**
   * Gets or sets a callback to control how much to raise the screen space error for tiles outside the foveated cone,
   * interpolating between {@link Cesium3DTileset#foveatedMinimumScreenSpaceErrorRelaxation} and {@link Cesium3DTileset#maximumScreenSpaceError}.
   *
   * @type {Cesium3DTileset.foveatedInterpolationCallback}
   */
  tileset.foveatedInterpolationCallback =
    options.foveatedInterpolationCallback ?? CesiumMath.lerp;

  /**
   * Optimization option. Used when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control
   * how long in seconds to wait after the camera stops moving before deferred tiles start loading in.
   * This time delay prevents requesting tiles around the edges of the screen when the camera is moving.
   * Setting this to 0.0 will immediately request all tiles in any given view.
   *
   * @type {number}
   * @default 0.2
   */
  tileset.foveatedTimeDelay = options.foveatedTimeDelay ?? 0.2;

  /**
   * Similar to {@link Fog#density}, this option controls the camera distance at which the {@link Cesium3DTileset#dynamicScreenSpaceError}
   * optimization applies. Larger values will cause tiles closer to the camera to be affected. This value must be
   * non-negative.
   * <p>
   * This optimization works by rolling off the tile screen space error (SSE) with camera distance like a bell curve.
   * This has the effect of selecting lower resolution tiles far from the camera. Near the camera, no adjustment is
   * made. For tiles further away, the SSE is reduced by up to {@link Cesium3DTileset#dynamicScreenSpaceErrorFactor}
   * (measured in pixels of error).
   * </p>
   * <p>
   * Increasing the density makes the bell curve narrower so tiles closer to the camera are affected. This is analagous
   * to moving fog closer to the camera.
   * </p>
   * <p>
   * When the density is 0, the optimization will have no effect on the tileset.
   * </p>
   *
   * @type {number}
   * @default 2.0e-4
   */
  tileset.dynamicScreenSpaceErrorDensity =
    options.dynamicScreenSpaceErrorDensity ?? 2.0e-4;

  /**
   * A parameter that controls the intensity of the {@link Cesium3DTileset#dynamicScreenSpaceError} optimization for
   * tiles on the horizon. Larger values cause lower resolution tiles to load, improving runtime performance at a slight
   * reduction of visual quality. The value must be non-negative.
   * <p>
   * More specifically, this parameter represents the maximum adjustment to screen space error (SSE) in pixels for tiles
   * far away from the camera. See {@link Cesium3DTileset#dynamicScreenSpaceErrorDensity} for more details about how
   * this optimization works.
   * </p>
   * <p>
   * When the SSE factor is set to 0, the optimization will have no effect on the tileset.
   * </p>
   *
   * @type {number}
   * @default 24.0
   */
  tileset.dynamicScreenSpaceErrorFactor =
    options.dynamicScreenSpaceErrorFactor ?? 24.0;

  /**
   * A ratio of the tileset's height that determines "street level" for the {@link Cesium3DTileset#dynamicScreenSpaceError}
   * optimization. When the camera is below this height, the dynamic screen space error optimization will have the maximum
   * effect, and it will roll off above this value. Valid values are between 0.0 and 1.0.
   * <p>
   *
   * @type {number}
   * @default 0.25
   */
  tileset.dynamicScreenSpaceErrorHeightFalloff =
    options.dynamicScreenSpaceErrorHeightFalloff ?? 0.25;

  // Updated based on the camera position and direction
  tileset._dynamicScreenSpaceErrorComputedDensity = 0.0;

  /**
   * Determines whether the tileset casts or receives shadows from light sources.
   * <p>
   * Enabling shadows has a performance impact. A tileset that casts shadows must be rendered twice, once from the camera and again from the light's point of view.
   * </p>
   * <p>
   * Shadows are rendered only when {@link Viewer#shadows} is <code>true</code>.
   * </p>
   *
   * @type {ShadowMode}
   * @default ShadowMode.ENABLED
   */
  tileset.shadows = options.shadows ?? ShadowMode.ENABLED;

  /**
   * Determines if the tileset will be shown.
   *
   * @type {boolean}
   * @default true
   */
  tileset.show = options.show ?? true;

  /**
   * Defines how per-feature colors set from the Cesium API or declarative styling blend with the source colors from
   * the original feature, e.g. glTF material or per-point color in the tile.
   *
   * @type {Cesium3DTileColorBlendMode}
   * @default Cesium3DTileColorBlendMode.HIGHLIGHT
   */
  tileset.colorBlendMode = Cesium3DTileColorBlendMode.HIGHLIGHT;

  /**
   * Defines the value used to linearly interpolate between the source color and feature color when the {@link Cesium3DTileset#colorBlendMode} is <code>MIX</code>.
   * A value of 0.0 results in the source color while a value of 1.0 results in the feature color, with any value in-between
   * resulting in a mix of the source color and feature color.
   *
   * @type {number}
   * @default 0.5
   */
  tileset.colorBlendAmount = 0.5;

  tileset._pointCloudShading = new PointCloudShading(options.pointCloudShading);
  tileset._pointCloudEyeDomeLighting = new PointCloudEyeDomeLighting();

  /**
   * The event fired to indicate progress of loading new tiles.  This event is fired when a new tile
   * is requested, when a requested tile is finished downloading, and when a downloaded tile has been
   * processed and is ready to render.
   * <p>
   * The number of pending tile requests, <code>numberOfPendingRequests</code>, and number of tiles
   * processing, <code>numberOfTilesProcessing</code> are passed to the event listener.
   * </p>
   * <p>
   * This event is fired at the end of the frame after the scene is rendered.
   * </p>
   *
   * @type {Event}
   * @default new Event()
   *
   * @example
   * tileset.loadProgress.addEventListener(function(numberOfPendingRequests, numberOfTilesProcessing) {
   *     if ((numberOfPendingRequests === 0) && (numberOfTilesProcessing === 0)) {
   *         console.log('Stopped loading');
   *         return;
   *     }
   *
   *     console.log(`Loading: requests: ${numberOfPendingRequests}, processing: ${numberOfTilesProcessing}`);
   * });
   */
  tileset.loadProgress = new Event();

  /**
   * The event fired to indicate that all tiles that meet the screen space error this frame are loaded. The tileset
   * is completely loaded for this view.
   * <p>
   * This event is fired at the end of the frame after the scene is rendered.
   * </p>
   *
   * @type {Event}
   * @default new Event()
   *
   * @example
   * tileset.allTilesLoaded.addEventListener(function() {
   *     console.log('All tiles are loaded');
   * });
   *
   * @see Cesium3DTileset#tilesLoaded
   */
  tileset.allTilesLoaded = new Event();

  /**
   * The event fired to indicate that all tiles that meet the screen space error this frame are loaded. This event
   * is fired once when all tiles in the initial view are loaded.
   * <p>
   * This event is fired at the end of the frame after the scene is rendered.
   * </p>
   *
   * @type {Event}
   * @default new Event()
   *
   * @example
   * tileset.initialTilesLoaded.addEventListener(function() {
   *     console.log('Initial tiles are loaded');
   * });
   *
   * @see Cesium3DTileset#allTilesLoaded
   */
  tileset.initialTilesLoaded = new Event();
  return options;
}

function loadTilesetJson(
  tileset,
  resource,
  tilesetJson,
  parentTile,
  checkSupportedExtensions,
) {
  const asset = tilesetJson.asset;
  if (!defined(asset)) {
    throw new RuntimeError("Tileset must have an asset property.");
  }
  if (
    asset.version !== "0.0" &&
    asset.version !== "1.0" &&
    asset.version !== "1.1"
  ) {
    throw new RuntimeError(
      "The tileset must be 3D Tiles version 0.0, 1.0, or 1.1",
    );
  }

  if (defined(tilesetJson.extensionsRequired)) {
    checkSupportedExtensions(tilesetJson.extensionsRequired);
  }

  const statistics = tileset._statistics;

  const tilesetVersion = asset.tilesetVersion;
  if (defined(tilesetVersion)) {
    // Append the tileset version to the resource
    tileset._basePath += `?v=${tilesetVersion}`;
    resource = resource.clone();
    resource.setQueryParameters({ v: tilesetVersion });
  }

  // A tileset JSON file referenced from a tile may exist in a different directory than the root tileset.
  // Get the basePath relative to the external tileset.
  const rootTile = makeTile(tileset, resource, tilesetJson.root, parentTile);

  // If there is a parentTile, add the root of the currently loading tileset
  // to parentTile's children, and update its _depth.
  if (defined(parentTile)) {
    parentTile.children.push(rootTile);
    rootTile._depth = parentTile._depth + 1;
  }

  const stack = [];
  stack.push(rootTile);

  while (stack.length > 0) {
    const tile = stack.pop();
    ++statistics.numberOfTilesTotal;
    tileset._allTilesAdditive =
      tileset._allTilesAdditive && tile.refine === Cesium3DTileRefine.ADD;
    const children = tile._header.children;
    if (defined(children)) {
      for (let i = 0; i < children.length; ++i) {
        const childHeader = children[i];
        const childTile = makeTile(tileset, resource, childHeader, tile);
        tile.children.push(childTile);
        childTile._depth = tile._depth + 1;
        stack.push(childTile);
      }
    }

    if (tileset._cullWithChildrenBounds) {
      Cesium3DTileOptimizations.checkChildrenWithinParent(tile);
    }
  }

  return rootTile;
}

function loadTilesetGltf(
  tileset,
  resource,
  gltfJson,
  parentTile,
  checkSupportedGltfExtensions,
) {
  const asset = gltfJson.asset;
  if (!defined(asset)) {
    throw new RuntimeError("Tileset must have an asset property.");
  }
  if (asset.version !== "2.1") {
    throw new RuntimeError("The glTF asset must be version 2.1");
  }
  if (defined(gltfJson.extensionsRequired)) {
    checkSupportedGltfExtensions(gltfJson.extensionsRequired);
  }

  const statistics = tileset._statistics;

  const rootNodeIndex = gltfJson.scenes[0].nodes[0];
  const rootTile = makeTileFromGltfNode(
    tileset,
    resource,
    gltfJson,
    rootNodeIndex,
    parentTile,
  );

  // If there is a parentTile, add the root of the currently loading tileset
  // to parentTile's children, and update its _depth.
  if (defined(parentTile)) {
    parentTile.children.push(rootTile);
    rootTile._depth = parentTile._depth + 1;
  }

  const stack = [];
  stack.push(rootTile);

  while (stack.length > 0) {
    const tile = stack.pop();
    ++statistics.numberOfTilesTotal;
    tileset._allTilesAdditive =
      tileset._allTilesAdditive && tile.refine === Cesium3DTileRefine.ADD;
    const children = tile._header.children;
    if (defined(children)) {
      for (let i = 0; i < children.length; ++i) {
        const childIndex = children[i];
        const childTile = makeTileFromGltfNode(
          tileset,
          resource,
          gltfJson,
          childIndex,
          tile,
        );
        tile.children.push(childTile);
        childTile._depth = tile._depth + 1;
        stack.push(childTile);
      }
    }

    if (tileset._cullWithChildrenBounds) {
      Cesium3DTileOptimizations.checkChildrenWithinParent(tile);
    }
  }

  return rootTile;
}

/**
 * Creates a tileset from a parsed 3D Tiles tileset JSON.
 *
 * @param {Function} TilesetClass The Cesium3DTileset constructor.
 * @param {Resource} resource The resource for the tileset JSON file.
 * @param {object} tilesetJson The parsed tileset JSON.
 * @param {Cesium3DTileset.ConstructorOptions} options An object describing initialization options
 * @returns {Promise<Cesium3DTileset>}
 *
 * @private
 */
async function createTilesetFromJson(
  TilesetClass,
  resource,
  tilesetJson,
  options,
) {
  let basePath;
  if (resource.extension === "json") {
    basePath = resource.getBaseUri(true);
  } else if (resource.isDataUri) {
    basePath = "";
  }

  const metadataExtension = await processMetadataExtension(
    resource,
    tilesetJson,
  );

  const tileset = new TilesetClass(options);
  tileset._resource = resource;
  tileset._url = resource.url;
  tileset._basePath = basePath;
  tileset._metadataExtension = metadataExtension;
  // Layers must exist before tiles are created so tiles can resolve them.
  tileset._featureLayers._addGroups(metadataExtension);
  // TODO(#13900): add layers for each external tileset JSON's own groups.
  // Set these before loading the tileset since _geometricError
  // and _scaledGeometricError get accessed during tile creation
  tileset._geometricError = tilesetJson.geometricError;
  tileset._scaledGeometricError = tilesetJson.geometricError;

  const asset = tilesetJson.asset;
  tileset._asset = asset;
  tileset._extras = tilesetJson.extras;

  createCredits(tileset);

  // Handle legacy gltfUpAxis option
  const gltfUpAxis = defined(tilesetJson.asset.gltfUpAxis)
    ? Axis.fromName(tilesetJson.asset.gltfUpAxis)
    : Axis.Y;
  const modelUpAxis = options.modelUpAxis ?? gltfUpAxis;
  const modelForwardAxis = options.modelForwardAxis ?? Axis.X;

  tileset._properties = tilesetJson.properties;
  tileset._extensionsUsed = tilesetJson.extensionsUsed;
  tileset._extensions = tilesetJson.extensions;
  tileset._modelUpAxis = modelUpAxis;
  tileset._modelForwardAxis = modelForwardAxis;

  tileset._root = tileset.loadTileset(resource, tilesetJson);

  // Save the original, untransformed bounding volume position so we can apply
  // the tile transform and model matrix at run time
  const boundingVolume = tileset._root.createBoundingVolume(
    tilesetJson.root.boundingVolume,
    Matrix4.IDENTITY,
  );
  const clippingPlanesOrigin = boundingVolume.boundingSphere.center;
  // If this origin is above the surface of the earth
  // we want to apply an ENU orientation as our best guess of orientation.
  // Otherwise, we assume it gets its position/orientation completely from the
  // root tile transform and the tileset's model matrix
  const originCartographic =
    tileset._ellipsoid.cartesianToCartographic(clippingPlanesOrigin);
  if (
    defined(originCartographic) &&
    originCartographic.height >
      ApproximateTerrainHeights._defaultMinTerrainHeight
  ) {
    tileset._initialClippingPlanesOriginMatrix =
      FixedFrameTransforms.eastNorthUpToFixedFrame(clippingPlanesOrigin);
  }
  tileset._clippingPlanesOriginMatrix = Matrix4.clone(
    tileset._initialClippingPlanesOriginMatrix,
  );

  return tileset;
}

/**
 * Creates a tileset from a parsed glTF JSON with the <code>3DTILES_tileset</code> extension.
 *
 * @param {Function} TilesetClass The Cesium3DTileset constructor.
 * @param {Resource} resource The resource for the glTF JSON file.
 * @param {object} gltfJson The parsed glTF JSON.
 * @param {Cesium3DTileset.ConstructorOptions} options An object describing initialization options
 * @returns {Cesium3DTileset}
 *
 * @private
 */
function createTilesetFromGltf(TilesetClass, resource, gltfJson, options) {
  let basePath;
  if (resource.extension === "json") {
    basePath = resource.getBaseUri(true);
  } else if (resource.isDataUri) {
    basePath = "";
  }

  const tileset = new TilesetClass(options);

  tileset._resource = resource;
  tileset._url = resource.url;
  tileset._basePath = basePath;
  // Set these before loading the tileset since _geometricError
  // and _scaledGeometricError get accessed during tile creation
  const tilesetExtension = gltfJson.extensions["3DTILES_tileset"];
  tileset._geometricError = tilesetExtension.geometricError;
  tileset._scaledGeometricError = tilesetExtension.geometricError;
  tileset._asset = gltfJson.asset;
  tileset._extras = gltfJson.extras;

  const gltfUpAxis = hasExtension(gltfJson, "EXT_geospatial_crs")
    ? Axis.Z
    : Axis.Y;
  const modelUpAxis = options.modelUpAxis ?? gltfUpAxis;
  const modelForwardAxis = options.modelForwardAxis ?? Axis.X;

  tileset._properties = gltfJson.properties;
  tileset._extensionsUsed = gltfJson.extensionsUsed;
  tileset._extensions = gltfJson.extensions;
  tileset._tilesetUpAxis = modelUpAxis;
  // The root tile transform converts the tileset to z-up, so contents are already z-up
  tileset._modelUpAxis = Axis.Z;
  tileset._modelForwardAxis = modelForwardAxis;

  tileset._root = tileset.loadTilesetFromGltf(resource, gltfJson);

  // Save the original, untransformed bounding volume position so we can apply
  // the tile transform and model matrix at run time
  const rootNodeIndex = gltfJson.scenes[0].nodes[0];
  const boundingVolumeJson = gltfJson.nodes[rootNodeIndex].boundingVolume;
  const boundingVolume = tileset._root.createBoundingVolume(
    constructBoundingVolumeJson(boundingVolumeJson, gltfJson.shapes),
    Matrix4.IDENTITY,
  );
  const clippingPlanesOrigin = boundingVolume.boundingSphere.center;
  // If this origin is above the surface of the earth
  // we want to apply an ENU orientation as our best guess of orientation.
  // Otherwise, we assume it gets its position/orientation completely from the
  // root tile transform and the tileset's model matrix
  const originCartographic =
    tileset._ellipsoid.cartesianToCartographic(clippingPlanesOrigin);
  if (
    defined(originCartographic) &&
    originCartographic.height >
      ApproximateTerrainHeights._defaultMinTerrainHeight
  ) {
    tileset._initialClippingPlanesOriginMatrix =
      FixedFrameTransforms.eastNorthUpToFixedFrame(clippingPlanesOrigin);
  }
  // The root tile transform includes the up axis correction, but the
  // clipping planes origin matrix must describe a z-up frame
  const upAxisCorrection = ModelUtility.getAxisCorrectionMatrix(
    tileset._tilesetUpAxis,
    Axis.X,
    new Matrix4(),
  );
  tileset._initialClippingPlanesOriginMatrix = Matrix4.multiplyTransformation(
    Matrix4.inverseTransformation(upAxisCorrection, new Matrix4()),
    tileset._initialClippingPlanesOriginMatrix,
    new Matrix4(),
  );
  tileset._clippingPlanesOriginMatrix = Matrix4.clone(
    tileset._initialClippingPlanesOriginMatrix,
  );

  return tileset;
}

export {
  initializeCesium3DTilesetCoreState,
  loadTilesetJson,
  loadTilesetGltf,
  createTilesetFromJson,
  createTilesetFromGltf,
};
export default Object.freeze({
  initializeCesium3DTilesetCoreState,
  loadTilesetJson,
  loadTilesetGltf,
  createTilesetFromJson,
  createTilesetFromGltf,
});
