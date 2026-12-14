import { Check, defined, deprecationWarning, Matrix4 } from "@cesium/core";
import ClippingPlaneCollection from "./ClippingPlaneCollection.js";
import ClippingPolygonCollection from "./ClippingPolygonCollection.js";
import { createCredits } from "./Cesium3DTilesetFrameUpdate.js";
import { updateTilesetClippingPolygonListeners } from "./Cesium3DTilesetRequestAndProcess.js";
import { setPhotogrammetryDelighterActive } from "./Model/TilesetPhotogrammetryDelighter.js";

class Cesium3DTilesetAccessorDonor {
  /**
   * NOTE: This getter exists so that `Picking.js` can differentiate between
   *       PrimitiveCollection and Cesium3DTileset objects without inflating
   *       the size of the module via `instanceof Cesium3DTileset`
   * @private
   */
  get isCesium3DTileset() {
    return true;
  }

  /**
   * Gets the tileset's asset object property, which contains metadata about the tileset.
   * <p>
   * See the {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification#reference-asset|asset schema reference}
   * in the 3D Tiles spec for the full set of properties.
   * </p>
   *
   *
   * @type {object}
   * @readonly
   */
  get asset() {
    return this._asset;
  }

  /**
   * Gets the tileset's extensions object property.
   *
   *
   * @type {object}
   * @readonly
   */
  get extensions() {
    return this._extensions;
  }

  /**
   * The {@link ClippingPlaneCollection} used to selectively disable rendering the tileset.
   *
   *
   * @type {ClippingPlaneCollection}
   */
  get clippingPlanes() {
    return this._clippingPlanes;
  }

  set clippingPlanes(value) {
    ClippingPlaneCollection.setOwner(value, this, "_clippingPlanes");
  }

  /**
   * The {@link ClippingPolygonCollection} used to selectively disable rendering the tileset.
   *
   *
   * @type {ClippingPolygonCollection}
   */
  get clippingPolygons() {
    return this._clippingPolygons;
  }

  set clippingPolygons(value) {
    ClippingPolygonCollection.setOwner(value, this, "_clippingPolygons");
    updateTilesetClippingPolygonListeners(this);
    this._clippingPolygonsNeedRebake = true;
  }

  /**
   * The collection of <code>ImageryLayer</code> objects providing 2D georeferenced
   * image data that will be rendered over the tileset.
   *
   * The imagery will be draped over glTF, B3DM, PNTS, or GeoJSON tile content.
   *
   * @see ImageryLayer
   *
   * @readonly
   * @type {ImageryLayerCollection}
   *
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   *
   * @example
   * // Drape Bing Maps Aerial imagery over the tileset
   * const imageryProvider = await Cesium.createWorldImageryAsync({
   *   style: Cesium.IonWorldImageryStyle.AERIAL,
   * });
   * const imageryLayer = new ImageryLayer(imageryProvider);
   * tileset.imageryLayers.add(imageryLayer);
   */
  get imageryLayers() {
    return this._imageryLayers;
  }

  /**
   * The modification counter of the imagery layers.
   *
   * This is incremented for each modification (layerAdded, layerMoved,
   * layerRemoved, layerShownOrHidden) of the imagery layers, and can
   * be used <b>internally</b> (by <code>ModelPrimitiveImagery</code>)
   * to trigger updates whenever the collection of imagery layers
   * changes.
   *
   * @readonly
   * @type {number}
   * @private
   */
  get imageryLayersModificationCounter() {
    return this._imageryLayersModificationCounter;
  }

  /**
   * Whether loading imagery that is draped over the tileset should be
   * done asynchronously.
   *
   * @readonly
   * @type {boolean}
   * @private
   */
  get asynchronouslyLoadImagery() {
    return this._asynchronouslyLoadImagery;
  }

  /**
   * Gets the tileset's properties dictionary object, which contains metadata about per-feature properties.
   * <p>
   * See the {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification#reference-properties|properties schema reference}
   * in the 3D Tiles spec for the full set of properties.
   * </p>
   *
   *
   * @type {object}
   * @readonly
   *
   * @example
   * console.log(`Maximum building height: ${tileset.properties.height.maximum}`);
   * console.log(`Minimum building height: ${tileset.properties.height.minimum}`);
   *
   * @see Cesium3DTileFeature#getProperty
   * @see Cesium3DTileFeature#setProperty
   */
  get properties() {
    return this._properties;
  }

  /**
   * When <code>true</code>, all tiles that meet the screen space error this frame are loaded. The tileset is
   * completely loaded for this view.
   *
   *
   * @type {boolean}
   * @readonly
   *
   * @default false
   *
   * @see Cesium3DTileset#allTilesLoaded
   */
  get tilesLoaded() {
    return this._tilesLoaded;
  }

  /**
   * The resource used to fetch the tileset JSON file
   *
   *
   * @type {Resource}
   * @readonly
   */
  get resource() {
    return this._resource;
  }

  /**
   * The base path that non-absolute paths in tileset JSON file are relative to.
   *
   *
   * @type {string}
   * @readonly
   * @deprecated
   */
  get basePath() {
    deprecationWarning(
      "Cesium3DTileset.basePath",
      "Cesium3DTileset.basePath has been deprecated. All tiles are relative to the url of the tileset JSON file that contains them. Use the url property instead.",
    );
    return this._basePath;
  }

  /**
   * The style, defined using the
   * {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification/Styling|3D Tiles Styling language},
   * applied to each feature in the tileset.
   * <p>
   * Assign <code>undefined</code> to remove the style, which will restore the visual
   * appearance of the tileset to its default when no style was applied.
   * </p>
   * <p>
   * The style is applied to a tile before the {@link Cesium3DTileset#tileVisible}
   * event is raised, so code in <code>tileVisible</code> can manually set a feature's
   * properties (e.g. color and show) after the style is applied. When
   * a new style is assigned any manually set properties are overwritten.
   * </p>
   * <p>
   * Use an always "true" condition to specify the Color for all objects that are not
   * overridden by pre-existing conditions. Otherwise, the default color Cesium.Color.White
   * will be used. Similarly, use an always "true" condition to specify the show property
   * for all objects that are not overridden by pre-existing conditions. Otherwise, the
   * default show value true will be used.
   * </p>
   *
   *
   * @type {Cesium3DTileStyle|undefined}
   *
   * @default undefined
   *
   * @example
   * tileset.style = new Cesium.Cesium3DTileStyle({
   *    color : {
   *        conditions : [
   *            ['${Height} >= 100', 'color("purple", 0.5)'],
   *            ['${Height} >= 50', 'color("red")'],
   *            ['true', 'color("blue")']
   *        ]
   *    },
   *    show : '${Height} > 0',
   *    meta : {
   *        description : '"Building id ${id} has height ${Height}."'
   *    }
   * });
   *
   * @see {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification/Styling|3D Tiles Styling language}
   */
  get style() {
    return this._styleEngine.style;
  }

  set style(value) {
    this._styleEngine.style = value;
  }

  /**
   * A custom shader to apply to all tiles in the tileset. Only used for
   * contents that use {@link Model}. Using custom shaders with a
   * {@link Cesium3DTileStyle} may lead to undefined behavior.
   *
   *
   * @type {CustomShader|undefined}
   *
   * @default undefined
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get customShader() {
    return this._customShader;
  }

  set customShader(value) {
    this._customShader = value;
  }

  /**
   * Whether the tileset is rendering different levels of detail in the same view.
   * Only relevant if {@link Cesium3DTileset.isSkippingLevelOfDetail} is true.
   *
   *
   * @type {boolean}
   * @private
   */
  get hasMixedContent() {
    return this._hasMixedContent;
  }

  set hasMixedContent(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.bool("value", value);
    //>>includeEnd('debug');

    this._hasMixedContent = value;
  }

  /**
   * Whether this tileset is actually skipping levels of detail.
   * The user option may have been disabled if all tiles are using additive refinement,
   * or if some tiles have a content type for which rendering does not support skipping
   *
   *
   * @type {boolean}
   * @private
   * @readonly
   */
  get isSkippingLevelOfDetail() {
    return (
      this.skipLevelOfDetail &&
      !defined(this._classificationType) &&
      !this._disableSkipLevelOfDetail &&
      !this._allTilesAdditive
    );
  }

  /**
   * The tileset's schema, groups, tileset metadata and other details from the
   * 3DTILES_metadata extension or a 3D Tiles 1.1 tileset JSON. This getter is
   * for internal use by other classes.
   *
   * @type {Cesium3DTilesetMetadata}
   * @private
   * @readonly
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get metadataExtension() {
    return this._metadataExtension;
  }

  /**
   * The metadata properties attached to the tileset as a whole.
   *
   *
   * @type {TilesetMetadata}
   * @private
   * @readonly
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get metadata() {
    if (defined(this._metadataExtension)) {
      return this._metadataExtension.tileset;
    }

    return undefined;
  }

  /**
   * The metadata schema used in this tileset. Shorthand for
   * <code>tileset.metadataExtension.schema</code>
   *
   *
   * @type {MetadataSchema}
   * @private
   * @readonly
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get schema() {
    if (defined(this._metadataExtension)) {
      return this._metadataExtension.schema;
    }

    return undefined;
  }

  /**
   * The maximum screen space error used to drive level of detail refinement.  This value helps determine when a tile
   * refines to its descendants, and therefore plays a major role in balancing performance with visual quality.
   * <p>
   * A tile's screen space error is roughly equivalent to the number of pixels wide that would be drawn if a sphere with a
   * radius equal to the tile's <b>geometric error</b> were rendered at the tile's position. If this value exceeds
   * <code>maximumScreenSpaceError</code> the tile refines to its descendants.
   * </p>
   * <p>
   * Depending on the tileset, <code>maximumScreenSpaceError</code> may need to be tweaked to achieve the right balance.
   * Higher values provide better performance but lower visual quality.
   * </p>
   *
   *
   * @type {number}
   * @default 16
   *
   * @exception {DeveloperError} <code>maximumScreenSpaceError</code> must be greater than or equal to zero.
   */
  get maximumScreenSpaceError() {
    return this._maximumScreenSpaceError;
  }

  set maximumScreenSpaceError(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals(
      "maximumScreenSpaceError",
      value,
      0,
    );
    //>>includeEnd('debug');

    this._maximumScreenSpaceError = value;
    this._memoryAdjustedScreenSpaceError = value;
    this._memoryAdjustedScreenSpaceErrorHeld = false;
  }

  /**
   * The amount of GPU memory (in bytes) used to cache tiles. This memory usage is estimated from
   * geometry, textures, and batch table textures of loaded tiles. For point clouds, this value also
   * includes per-point metadata.
   * <p>
   * Tiles not in view are unloaded to enforce this.
   * </p>
   * <p>
   * If decreasing this value results in unloading tiles, the tiles are unloaded the next frame.
   * </p>
   * <p>
   * If tiles sized more than <code>cacheBytes</code> are needed to meet the
   * desired screen space error, determined by {@link Cesium3DTileset#maximumScreenSpaceError},
   * for the current view, then the memory usage of the tiles loaded will exceed
   * <code>cacheBytes</code> by up to <code>maximumCacheOverflowBytes</code>.
   * For example, if <code>cacheBytes</code> is 500000, but 600000 bytes
   * of tiles are needed to meet the screen space error, then 600000 bytes of tiles
   * may be loaded (if <code>maximumCacheOverflowBytes</code> is at least 100000).
   * When these tiles go out of view, they will be unloaded.
   * </p>
   *
   *
   * @type {number}
   * @default 536870912
   *
   * @exception {DeveloperError} <code>cacheBytes</code> must be typeof 'number' and greater than or equal to 0
   * @see Cesium3DTileset#totalMemoryUsageInBytes
   */
  get cacheBytes() {
    return this._cacheBytes;
  }

  set cacheBytes(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0);
    //>>includeEnd('debug');

    this._cacheBytes = value;
    this._memoryAdjustedScreenSpaceErrorHeld = false;
  }

  /**
   * The maximum additional amount of GPU memory (in bytes) that will be used to cache tiles.
   * <p>
   * If tiles sized more than <code>cacheBytes</code> plus <code>maximumCacheOverflowBytes</code>
   * are needed to meet the desired screen space error, determined by
   * {@link Cesium3DTileset#maximumScreenSpaceError} for the current view, then
   * {@link Cesium3DTileset#memoryAdjustedScreenSpaceError} will be adjusted
   * until the tiles required to meet the adjusted screen space error use less
   * than <code>cacheBytes</code> plus <code>maximumCacheOverflowBytes</code>.
   * </p>
   *
   *
   * @type {number}
   * @default 536870912
   *
   * @exception {DeveloperError} <code>maximumCacheOverflowBytes</code> must be typeof 'number' and greater than or equal to 0
   * @see Cesium3DTileset#totalMemoryUsageInBytes
   */
  get maximumCacheOverflowBytes() {
    return this._maximumCacheOverflowBytes;
  }

  set maximumCacheOverflowBytes(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("value", value, 0);
    //>>includeEnd('debug');

    this._maximumCacheOverflowBytes = value;
    this._memoryAdjustedScreenSpaceErrorHeld = false;
  }

  /**
   * If loading the level of detail required by @{link Cesium3DTileset#maximumScreenSpaceError}
   * results in the memory usage exceeding @{link Cesium3DTileset#cacheBytes}
   * plus @{link Cesium3DTileset#maximumCacheOverflowBytes}, level of detail refinement
   * will instead use this (larger) adjusted screen space error to achieve the
   * best possible visual quality within the available memory
   *
   *
   * @type {number}
   * @readonly
   *
   * @private
   */
  get memoryAdjustedScreenSpaceError() {
    return this._memoryAdjustedScreenSpaceError;
  }

  /**
   * Options for controlling point size based on geometric error and eye dome lighting.
   *
   *
   * @type {PointCloudShading}
   */
  get pointCloudShading() {
    return this._pointCloudShading;
  }

  set pointCloudShading(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.defined("pointCloudShading", value);
    //>>includeEnd('debug');
    this._pointCloudShading = value;
  }

  /**
   * The root tile.
   *
   * @memberOf Cesium3DTileset.prototype
   *
   * @type {Cesium3DTile}
   * @readonly
   */
  get root() {
    return this._root;
  }

  /**
   * The tileset's bounding sphere.
   *
   *
   * @type {BoundingSphere}
   * @readonly
   *
   * @example
   * const tileset = await Cesium.Cesium3DTileset.fromUrl("http://localhost:8002/tilesets/Seattle/tileset.json");
   *
   * viewer.scene.primitives.add(tileset);
   *
   * // Set the camera to view the newly added tileset
   * viewer.camera.viewBoundingSphere(tileset.boundingSphere, new Cesium.HeadingPitchRange(0, -0.5, 0));
   */
  get boundingSphere() {
    this._root.updateTransform(this._modelMatrix);
    return this._root.boundingSphere;
  }

  /**
   * A 4x4 transformation matrix that transforms the entire tileset.
   *
   *
   * @type {Matrix4}
   * @default Matrix4.IDENTITY
   *
   * @example
   * // Adjust a tileset's height from the globe's surface.
   * const heightOffset = 20.0;
   * const boundingSphere = tileset.boundingSphere;
   * const cartographic = Cesium.Cartographic.fromCartesian(boundingSphere.center);
   * const surface = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, 0.0);
   * const offset = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, heightOffset);
   * const translation = Cesium.Cartesian3.subtract(offset, surface, new Cesium.Cartesian3());
   * tileset.modelMatrix = Cesium.Matrix4.fromTranslation(translation);
   */
  get modelMatrix() {
    return this._modelMatrix;
  }

  set modelMatrix(value) {
    this._modelMatrix = Matrix4.clone(value, this._modelMatrix);
  }

  /**
   * Returns the time, in milliseconds, since the tileset was loaded and first updated.
   *
   *
   * @type {number}
   * @readonly
   */
  get timeSinceLoad() {
    return this._timeSinceLoad;
  }

  /**
   * The total amount of GPU memory in bytes used by the tileset. This value is estimated from
   * geometry, texture, batch table textures, and binary metadata of loaded tiles.
   *
   *
   * @type {number}
   * @readonly
   *
   * @see Cesium3DTileset#cacheBytes
   */
  get totalMemoryUsageInBytes() {
    const statistics = this._statistics;
    return (
      statistics.texturesByteLength +
      statistics.geometryByteLength +
      statistics.batchTableByteLength
    );
  }

  /**
   * @private
   */
  get clippingPlanesOriginMatrix() {
    if (!defined(this._clippingPlanesOriginMatrix)) {
      return Matrix4.IDENTITY;
    }

    if (this._clippingPlanesOriginMatrixDirty) {
      Matrix4.multiply(
        this.root.computedTransform,
        this._initialClippingPlanesOriginMatrix,
        this._clippingPlanesOriginMatrix,
      );
      this._clippingPlanesOriginMatrixDirty = false;
    }

    return this._clippingPlanesOriginMatrix;
  }

  /**
   * @private
   */
  get styleEngine() {
    return this._styleEngine;
  }

  /**
   * @private
   */
  get statistics() {
    return this._statistics;
  }

  /**
   * Determines whether terrain, 3D Tiles, or both will be classified by this tileset.
   * <p>
   * This option is only applied to tilesets containing batched 3D models,
   * glTF content, geometry data, or vector data. Even when undefined, vector
   * and geometry data must render as classifications and will default to
   * rendering on both terrain and other 3D Tiles tilesets.
   * </p>
   * <p>
   * When enabled for batched 3D model and glTF tilesets, there are a few
   * requirements/limitations on the glTF:
   * <ul>
   *     <li>The glTF cannot contain morph targets, skins, or animations.</li>
   *     <li>The glTF cannot contain the <code>EXT_mesh_gpu_instancing</code> extension.</li>
   *     <li>Only meshes with TRIANGLES can be used to classify other assets.</li>
   *     <li>The meshes must be watertight.</li>
   *     <li>The <code>POSITION</code> semantic is required.</li>
   *     <li>If <code>_BATCHID</code>s and an index buffer are both present, all indices with the same batch id must occupy contiguous sections of the index buffer.</li>
   *     <li>If <code>_BATCHID</code>s are present with no index buffer, all positions with the same batch id must occupy contiguous sections of the position buffer.</li>
   * </ul>
   * </p>
   * <p>
   * Additionally, classification is not supported for points or instanced 3D
   * models.
   * </p>
   * <p>
   * The 3D Tiles or terrain receiving the classification must be opaque.
   * </p>
   *
   *
   * @type {ClassificationType}
   * @default undefined
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   * @readonly
   */
  get classificationType() {
    return this._classificationType;
  }

  /**
   * Specifies if the height is relative to terrain, 3D Tiles, or both.
   * <p>
   * This option is only applied to point features in tilesets containing vector data.
   * This option requires the Viewer's scene to be passed in through options.scene.
   * </p>
   *
   *
   * @type {HeightReference | undefined}
   * @default undefined
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   * @readonly
   */
  get heightReference() {
    return this._heightReference;
  }

  /**
   * The {@link CesiumWidget#scene} that the tileset will be rendered in, required for tilesets that specify a {@link heightReference} value for clamping 3D Tiles vector data content- like points, lines, and labels- to terrain or 3D tiles.
   *
   * @memberof Cesium3DTileset.prototype
   *
   * @type {Scene | undefined}
   * @default undefined
   * @readonly
   *
   */
  get scene() {
    return this._scene;
  }

  /**
   * Optional live invalidation feed attached to this tileset. Returns
   * <code>undefined</code> when the tileset was created without an
   * <code>invalidationFeed</code> (or adapter + layers) option. See
   * {@link Cesium3DTilesInvalidationFeed}.
   *
   * @type {object|undefined}
   * @readonly
   */
  get invalidationFeed() {
    return this._invalidationFeed;
  }

  /**
   * Gets an ellipsoid describing the shape of the globe.
   *
   *
   * @type {Ellipsoid}
   * @readonly
   */
  get ellipsoid() {
    return this._ellipsoid;
  }

  /**
   * Optimization option. Used when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control the cone size that determines which tiles are deferred.
   * Tiles that are inside this cone are loaded immediately. Tiles outside the cone are potentially deferred based on how far outside the cone they are and {@link Cesium3DTileset#foveatedInterpolationCallback} and {@link Cesium3DTileset#foveatedMinimumScreenSpaceErrorRelaxation}.
   * Setting this to 0.0 means the cone will be the line formed by the camera position and its view direction. Setting this to 1.0 means the cone encompasses the entire field of view of the camera, essentially disabling the effect.
   *
   *
   * @type {number}
   * @default 0.3
   */
  get foveatedConeSize() {
    return this._foveatedConeSize;
  }

  set foveatedConeSize(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals("foveatedConeSize", value, 0.0);
    Check.typeOf.number.lessThanOrEquals("foveatedConeSize", value, 1.0);
    //>>includeEnd('debug');

    this._foveatedConeSize = value;
  }

  /**
   * Optimization option. Used when {@link Cesium3DTileset#foveatedScreenSpaceError} is true to control the starting screen space error relaxation for tiles outside the foveated cone.
   * The screen space error will be raised starting with this value up to {@link Cesium3DTileset#maximumScreenSpaceError} based on the provided {@link Cesium3DTileset#foveatedInterpolationCallback}.
   *
   *
   * @type {number}
   * @default 0.0
   */
  get foveatedMinimumScreenSpaceErrorRelaxation() {
    return this._foveatedMinimumScreenSpaceErrorRelaxation;
  }

  set foveatedMinimumScreenSpaceErrorRelaxation(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.number.greaterThanOrEquals(
      "foveatedMinimumScreenSpaceErrorRelaxation",
      value,
      0.0,
    );
    Check.typeOf.number.lessThanOrEquals(
      "foveatedMinimumScreenSpaceErrorRelaxation",
      value,
      this.maximumScreenSpaceError,
    );
    //>>includeEnd('debug');

    this._foveatedMinimumScreenSpaceErrorRelaxation = value;
  }

  /**
   * Returns the <code>extras</code> property at the top-level of the tileset JSON, which contains application specific metadata.
   * Returns <code>undefined</code> if <code>extras</code> does not exist.
   *
   *
   * @type {*}
   * @readonly
   *
   * @see {@link https://github.com/CesiumGS/3d-tiles/tree/main/specification#specifying-extensions-and-application-specific-extras|Extras in the 3D Tiles specification.}
   */
  get extras() {
    return this._extras;
  }

  /**
   * The properties for managing image-based lighting on this tileset.
   *
   *
   * @type {ImageBasedLighting}
   */
  get imageBasedLighting() {
    return this._imageBasedLighting;
  }

  set imageBasedLighting(value) {
    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.object("imageBasedLighting", this._imageBasedLighting);
    //>>includeEnd('debug');
    if (value !== this._imageBasedLighting) {
      if (
        this._shouldDestroyImageBasedLighting &&
        !this._imageBasedLighting.isDestroyed()
      ) {
        this._imageBasedLighting.destroy();
      }
      this._imageBasedLighting = value;
      this._shouldDestroyImageBasedLighting = false;
    }
  }

  /**
   * The properties for managing dynamic environment maps on this model. Affects lighting.
   *
   * @readonly
   *
   * @example
   * // Change the ground color used for a tileset's environment map to a forest green
   * const environmentMapManager = tileset.environmentMapManager;
   * environmentMapManager.groundColor = Cesium.Color.fromCssColorString("#203b34");
   *
   * @type {DynamicEnvironmentMapManager}
   */
  get environmentMapManager() {
    return this._environmentMapManager;
  }

  /**
   * Indicates that only the tileset's vector tiles should be used for classification.
   *
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   *
   * @type {boolean}
   * @default false
   */
  get vectorClassificationOnly() {
    return this._vectorClassificationOnly;
  }

  /**
   * Whether vector tiles should keep decoded positions in memory.
   * This is used with {@link Cesium3DTileFeature.getPolylinePositions}.
   *
   *
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   *
   * @type {boolean}
   * @default false
   */
  get vectorKeepDecodedPositions() {
    return this._vectorKeepDecodedPositions;
  }

  /**
   * Determines how vector primitives in the tileset are blended with the scene.
   * Must be {@link BlendOption.OPAQUE} or {@link BlendOption.TRANSLUCENT};
   * {@link BlendOption.OPAQUE_AND_TRANSLUCENT} is not supported.
   *
   *
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   *
   * @type {BlendOption}
   * @default BlendOption.TRANSLUCENT
   */
  get vectorBlendOption() {
    return this._vectorBlendOption;
  }

  set vectorBlendOption(value) {
    this._vectorBlendOption = value;
  }

  /**
   * Determines whether the credits of the tileset will be displayed on the screen
   *
   *
   * @type {boolean}
   * @default false
   */
  get showCreditsOnScreen() {
    return this._showCreditsOnScreen;
  }

  set showCreditsOnScreen(value) {
    this._showCreditsOnScreen = value;
    createCredits(this);
  }

  /**
   * Label of the feature ID set to use for picking and styling.
   * <p>
   * For EXT_mesh_features, this is the feature ID's label property, or
   * "featureId_N" (where N is the index in the featureIds array) when not
   * specified. EXT_feature_metadata did not have a label field, so such
   * feature ID sets are always labeled "featureId_N" where N is the index in
   * the list of all feature Ids, where feature ID attributes are listed before
   * feature ID textures.
   * </p>
   * <p>
   * If featureIdLabel is set to an integer N, it is converted to
   * the string "featureId_N" automatically. If both per-primitive and
   * per-instance feature IDs are present, the instance feature IDs take
   * priority.
   * </p>
   *
   *
   * @type {string}
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get featureIdLabel() {
    return this._featureIdLabel;
  }

  set featureIdLabel(value) {
    // indices get converted into featureId_N
    if (typeof value === "number") {
      value = `featureId_${value}`;
    }

    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.string("value", value);
    //>>includeEnd('debug');

    this._featureIdLabel = value;
  }

  /**
   * Label of the instance feature ID set used for picking and styling.
   * <p>
   * If instanceFeatureIdLabel is set to an integer N, it is converted to
   * the string "instanceFeatureId_N" automatically.
   * If both per-primitive and per-instance feature IDs are present, the
   * instance feature IDs take priority.
   * </p>
   *
   *
   * @type {string}
   * @experimental This feature is using part of the 3D Tiles spec that is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get instanceFeatureIdLabel() {
    return this._instanceFeatureIdLabel;
  }

  set instanceFeatureIdLabel(value) {
    // indices get converted into instanceFeatureId_N
    if (typeof value === "number") {
      value = `instanceFeatureId_${value}`;
    }

    //>>includeStart('debug', pragmas.debug);
    Check.typeOf.string("value", value);
    //>>includeEnd('debug');

    this._instanceFeatureIdLabel = value;
  }

  /**
   * Enables baked-shadow de-lighting and directional wall relighting for photogrammetry tiles.
   * Decoded texture images are kept for de-lighting only while a tileset has this enabled, so
   * textures loaded before it was enabled are not de-lit until their tiles reload.
   * @type {boolean}
   * @default false
   */
  get delightPhotogrammetry() {
    return this._delightPhotogrammetry;
  }

  set delightPhotogrammetry(value) {
    this._delightPhotogrammetry = Boolean(value);
    setPhotogrammetryDelighterActive(this, this._delightPhotogrammetry);
  }

  /**
   * Opt-in pacing of baked-shadow de-lighting. Read only while
   * {@link Cesium3DTileset#delightPhotogrammetry} is <code>true</code>. When <code>true</code>, a
   * tile's textures are handed to the de-lighting workers one per update, at least 250
   * milliseconds apart and only while a worker is free, and a texture the workers cannot take
   * is offered again later. When <code>false</code>, every texture of a tile is offered in the
   * update that first sees it.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  get delightPhotogrammetryThrottle() {
    return this._delightPhotogrammetryThrottle;
  }

  set delightPhotogrammetryThrottle(value) {
    this._delightPhotogrammetryThrottle = Boolean(value);
  }

  /**
   * Enables procedural night facade windows, streetlamps, and ICAO beacons on 3D Tiles.
   * @type {boolean}
   */
  get nightCityEmission() {
    return this._nightCityEmission;
  }

  set nightCityEmission(value) {
    this._nightCityEmission = Boolean(value);
  }
}

function installCesium3DTilesetAccessors(targetPrototype) {
  const descriptors = Object.getOwnPropertyDescriptors(
    Cesium3DTilesetAccessorDonor.prototype,
  );
  delete descriptors.constructor;
  Object.defineProperties(targetPrototype, descriptors);
}

export { Cesium3DTilesetAccessorDonor, installCesium3DTilesetAccessors };
export default Object.freeze({
  Cesium3DTilesetAccessorDonor,
  installCesium3DTilesetAccessors,
});
