import { Check, Event, Frozen, defined } from "@cesium/core";
import Credit from "./Credit.js";
import IonResource from "./IonResource.js";
import Resource from "./Resource.js";
import {
  TerrainProviderBuilder,
  checkLayer,
  getAvailabilityTile,
  requestLayerJson,
  requestTileGeometry,
} from "./CesiumTerrainProviderHelpers.js";

/**
 * @typedef {object} CesiumTerrainProvider.ConstructorOptions
 *
 * Initialization options for the CesiumTerrainProvider constructor
 *
 * @property {boolean} [requestVertexNormals=false] Flag that indicates if the client should request additional lighting information from the server, in the form of per vertex normals if available.
 * @property {boolean} [requestWaterMask=false] Flag that indicates if the client should request per tile water masks from the server, if available.
 * @property {boolean} [requestMetadata=true] Flag that indicates if the client should request per tile metadata from the server, if available.
 * @property {Ellipsoid} [ellipsoid=Ellipsoid.default] The ellipsoid.  If not specified, the default ellipsoid is used.
 * @property {Credit|string} [credit] A credit for the data source, which is displayed on the canvas.
 */

/**
 * <div class="notice">
 * To construct a CesiumTerrainProvider, call {@link CesiumTerrainProvider.fromIonAssetId} or {@link CesiumTerrainProvider.fromUrl}. Do not call the constructor directly.
 * </div>
 *
 * A {@link TerrainProvider} that accesses terrain data in a Cesium terrain format.
 * Terrain formats can be one of the following:
 * <ul>
 * <li> {@link https://github.com/AnalyticalGraphicsInc/quantized-mesh Quantized Mesh} </li>
 * <li> {@link https://github.com/AnalyticalGraphicsInc/cesium/wiki/heightmap-1.0 Height Map} </li>
 * </ul>
 *
 * @alias CesiumTerrainProvider
 * @constructor
 *
 * @param {CesiumTerrainProvider.ConstructorOptions} [options] An object describing initialization options
 *
 * @example
 * // Create Arctic DEM terrain with normals.
 * try {
 *   const viewer = new Cesium.Viewer("cesiumContainer", {
 *     terrainProvider: await Cesium.CesiumTerrainProvider.fromIonAssetId(3956, {
 *       requestVertexNormals: true
 *     })
 *   });
 * } catch (error) {
 *   console.log(error);
 * }
 *
 * @see createWorldTerrain
 * @see CesiumTerrainProvider.fromUrl
 * @see CesiumTerrainProvider.fromIonAssetId
 * @see TerrainProvider
 */
class CesiumTerrainProvider {
  constructor(options) {
    options = options ?? Frozen.EMPTY_OBJECT;

    this._heightmapWidth = undefined;
    this._heightmapStructure = undefined;
    this._hasWaterMask = false;
    this._hasVertexNormals = false;
    this._hasMetadata = false;
    this._scheme = undefined;
    this._ellipsoid = options.ellipsoid;

    /**
     * Boolean flag that indicates if the client should request vertex normals from the server.
     * @type {boolean}
     * @default false
     * @private
     */
    this._requestVertexNormals = options.requestVertexNormals ?? false;

    /**
     * Boolean flag that indicates if the client should request tile watermasks from the server.
     * @type {boolean}
     * @default false
     * @private
     */
    this._requestWaterMask = options.requestWaterMask ?? false;

    /**
     * Boolean flag that indicates if the client should request tile metadata from the server.
     * @type {boolean}
     * @default true
     * @private
     */
    this._requestMetadata = options.requestMetadata ?? true;

    this._errorEvent = new Event();

    let credit = options.credit;
    if (typeof credit === "string") {
      credit = new Credit(credit);
    }
    this._credit = credit;

    this._availability = undefined;
    this._tilingScheme = undefined;
    this._levelZeroMaximumGeometricError = undefined;
    this._layers = undefined;
    this._tileCredits = undefined;
  }

  /**
   * Requests the geometry for a given tile. The result must include terrain data and
   * may optionally include a water mask and an indication of which child tiles are available.
   *
   * @param {number} x The X coordinate of the tile for which to request geometry.
   * @param {number} y The Y coordinate of the tile for which to request geometry.
   * @param {number} level The level of the tile for which to request geometry.
   * @param {Request} [request] The request object. Intended for internal use only.
   *
   * @returns {Promise<TerrainData>|undefined} A promise for the requested geometry.  If this method
   *          returns undefined instead of a promise, it is an indication that too many requests are already
   *          pending and the request will be retried later.
   *
   */
  requestTileGeometry(x, y, level, request) {
    const layers = this._layers;
    let layerToUse;
    const layerCount = layers.length;
    let unknownAvailability = false;
    let availabilityPromise = Promise.resolve();

    if (layerCount === 1) {
      // Optimized path for single layers
      layerToUse = layers[0];
    } else {
      for (let i = 0; i < layerCount; ++i) {
        const layer = layers[i];
        if (
          !defined(layer.availability) ||
          layer.availability.isTileAvailable(level, x, y)
        ) {
          layerToUse = layer;
          break;
        }

        const availabilityUnloaded = checkLayer(
          this,
          x,
          y,
          level,
          layer,
          i === 0,
        );
        if (availabilityUnloaded.result) {
          // We can't know yet since the availability is not yet loaded
          unknownAvailability = true;
          availabilityPromise = availabilityPromise.then(
            () => availabilityUnloaded.promise,
          );
        }
      }
    }

    if (!defined(layerToUse) && unknownAvailability) {
      // Try again when availability data is ready– Otherwise the tile will be marked as failed and never re-requested
      return availabilityPromise.then(() => {
        // handle promise or undefined return
        return new Promise((resolve) => {
          // defer execution to the next event loop
          setTimeout(() => {
            const promise = this.requestTileGeometry(x, y, level, request);
            resolve(promise);
          }, 0); // next tick
        });
      });
    }
    // call overridden function below
    return requestTileGeometry(this, x, y, level, layerToUse, request);
  }

  /**
   * Gets the maximum geometric error allowed in a tile at a given level.
   *
   * @param {number} level The tile level for which to get the maximum geometric error.
   * @returns {number} The maximum geometric error.
   */
  getLevelMaximumGeometricError(level) {
    return this._levelZeroMaximumGeometricError / (1 << level);
  }

  /**
   * Determines whether data for a tile is available to be loaded.
   *
   * @param {number} x The X coordinate of the tile for which to request geometry.
   * @param {number} y The Y coordinate of the tile for which to request geometry.
   * @param {number} level The level of the tile for which to request geometry.
   * @returns {boolean|undefined} Undefined if not supported or availability is unknown, otherwise true or false.
   */
  getTileDataAvailable(x, y, level) {
    if (!defined(this._availability)) {
      return undefined;
    }
    if (level > this._availability._maximumLevel) {
      return false;
    }

    if (this._availability.isTileAvailable(level, x, y)) {
      // If the tile is listed as available, then we are done
      return true;
    }
    if (!this._hasMetadata) {
      // If we don't have any layers with the metadata extension then we don't have this tile
      return false;
    }

    const layers = this._layers;
    const count = layers.length;
    for (let i = 0; i < count; ++i) {
      const layerResult = checkLayer(this, x, y, level, layers[i], i === 0);
      if (layerResult.result) {
        // There is a layer that may or may not have the tile
        return undefined;
      }
    }

    return false;
  }

  /**
   * Makes sure we load availability data for a tile
   *
   * @param {number} x The X coordinate of the tile for which to request geometry.
   * @param {number} y The Y coordinate of the tile for which to request geometry.
   * @param {number} level The level of the tile for which to request geometry.
   * @returns {undefined|Promise<void>} Undefined if nothing need to be loaded or a Promise that resolves when all required tiles are loaded
   */
  loadTileDataAvailability(x, y, level) {
    if (
      !defined(this._availability) ||
      level > this._availability._maximumLevel ||
      this._availability.isTileAvailable(level, x, y) ||
      !this._hasMetadata
    ) {
      // We know the tile is either available or not available so nothing to wait on
      return undefined;
    }

    const layers = this._layers;
    const count = layers.length;
    for (let i = 0; i < count; ++i) {
      const layerResult = checkLayer(this, x, y, level, layers[i], i === 0);
      if (defined(layerResult.promise)) {
        return layerResult.promise;
      }
    }
  }

  /**
   * Gets an event that is raised when the terrain provider encounters an asynchronous error.  By subscribing
   * to the event, you will be notified of the error and can potentially recover from it.  Event listeners
   * are passed an instance of {@link TileProviderError}.
   * @type {Event}
   * @readonly
   */
  get errorEvent() {
    return this._errorEvent;
  }

  /**
   * Gets the credit to display when this terrain provider is active.  Typically this is used to credit
   * the source of the terrain.
   * @type {Credit}
   * @readonly
   */
  get credit() {
    return this._credit;
  }

  /**
   * Gets the tiling scheme used by this provider.
   * @type {GeographicTilingScheme}
   * @readonly
   */
  get tilingScheme() {
    return this._tilingScheme;
  }

  /**
   * Gets a value indicating whether or not the provider includes a water mask.  The water mask
   * indicates which areas of the globe are water rather than land, so they can be rendered
   * as a reflective surface with animated waves.
   * @type {boolean}
   * @readonly
   */
  get hasWaterMask() {
    return this._hasWaterMask && this._requestWaterMask;
  }

  /**
   * Gets a value indicating whether or not the requested tiles include vertex normals.
   * @type {boolean}
   * @readonly
   */
  get hasVertexNormals() {
    // returns true if we can request vertex normals from the server
    return this._hasVertexNormals && this._requestVertexNormals;
  }

  /**
   * Gets a value indicating whether or not the requested tiles include metadata.
   * @type {boolean}
   * @readonly
   */
  get hasMetadata() {
    // returns true if we can request metadata from the server
    return this._hasMetadata && this._requestMetadata;
  }

  /**
   * Boolean flag that indicates if the client should request vertex normals from the server.
   * Vertex normals data is appended to the standard tile mesh data only if the client requests the vertex normals and
   * if the server provides vertex normals.
   * @type {boolean}
   * @readonly
   */
  get requestVertexNormals() {
    return this._requestVertexNormals;
  }

  /**
   * Boolean flag that indicates if the client should request a watermask from the server.
   * Watermask data is appended to the standard tile mesh data only if the client requests the watermask and
   * if the server provides a watermask.
   * @type {boolean}
   * @readonly
   */
  get requestWaterMask() {
    return this._requestWaterMask;
  }

  /**
   * Boolean flag that indicates if the client should request metadata from the server.
   * Metadata is appended to the standard tile mesh data only if the client requests the metadata and
   * if the server provides a metadata.
   * @type {boolean}
   * @readonly
   */
  get requestMetadata() {
    return this._requestMetadata;
  }

  /**
   * Gets an object that can be used to determine availability of terrain from this provider, such as
   * at points and in rectangles. This property may be undefined if availability
   * information is not available. Note that this reflects tiles that are known to be available currently.
   * Additional tiles may be discovered to be available in the future, e.g. if availability information
   * exists deeper in the tree rather than it all being discoverable at the root. However, a tile that
   * is available now will not become unavailable in the future.
   * @type {TileAvailability|undefined}
   * @readonly
   */
  get availability() {
    return this._availability;
  }
}

/**
 * Creates a {@link TerrainProvider} from a Cesium ion asset ID that accesses terrain data in a Cesium terrain format
 * Terrain formats can be one of the following:
 * <ul>
 * <li> {@link https://github.com/AnalyticalGraphicsInc/quantized-mesh Quantized Mesh} </li>
 * <li> {@link https://github.com/AnalyticalGraphicsInc/cesium/wiki/heightmap-1.0 Height Map} </li>
 * </ul>
 *
 * @param {number} assetId The Cesium ion asset id.
 * @param {CesiumTerrainProvider.ConstructorOptions} [options] An object describing initialization options.
 * @returns {Promise<CesiumTerrainProvider>}
 *
 * @example
 * // Create Arctic DEM terrain with normals.
 * try {
 *   const viewer = new Cesium.Viewer("cesiumContainer", {
 *     terrainProvider: await Cesium.CesiumTerrainProvider.fromIonAssetId(3956, {
 *         requestVertexNormals: true
 *     })
 *   });
 * } catch (error) {
 *   console.log(error);
 * }
 *
 * @exception {RuntimeError} layer.json does not specify a format
 * @exception {RuntimeError} layer.json specifies an unknown format
 * @exception {RuntimeError} layer.json specifies an unsupported quantized-mesh version
 * @exception {RuntimeError} layer.json does not specify a tiles property, or specifies an empty array
 * @exception {RuntimeError} layer.json does not specify any tile URL templates
 */
CesiumTerrainProvider.fromIonAssetId = async function (assetId, options) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("assetId", assetId);
  //>>includeEnd('debug');

  const resource = await IonResource.fromAssetId(assetId);
  return CesiumTerrainProvider.fromUrl(resource, options);
};

/**
 * Creates a {@link TerrainProvider} that accesses terrain data in a Cesium terrain format.
 * Terrain formats can be one of the following:
 * <ul>
 * <li> {@link https://github.com/AnalyticalGraphicsInc/quantized-mesh Quantized Mesh} </li>
 * <li> {@link https://github.com/AnalyticalGraphicsInc/cesium/wiki/heightmap-1.0 Height Map} </li>
 * </ul>
 *
 * @param {Resource|string|Promise<Resource>|Promise<string>} url The URL of the Cesium terrain server.
 * @param {CesiumTerrainProvider.ConstructorOptions} [options] An object describing initialization options.
 * @returns {Promise<CesiumTerrainProvider>}
 *
 * @example
 * // Create Arctic DEM terrain with normals.
 * try {
 *   const viewer = new Cesium.Viewer("cesiumContainer", {
 *     terrainProvider: await Cesium.CesiumTerrainProvider.fromUrl(
 *       Cesium.IonResource.fromAssetId(3956), {
 *         requestVertexNormals: true
 *     })
 *   });
 * } catch (error) {
 *   console.log(error);
 * }
 *
 * @exception {RuntimeError} layer.json does not specify a format
 * @exception {RuntimeError} layer.json specifies an unknown format
 * @exception {RuntimeError} layer.json specifies an unsupported quantized-mesh version
 * @exception {RuntimeError} layer.json does not specify a tiles property, or specifies an empty array
 * @exception {RuntimeError} layer.json does not specify any tile URL templates
 */
CesiumTerrainProvider.fromUrl = async function (url, options) {
  //>>includeStart('debug', pragmas.debug);
  Check.defined("url", url);
  //>>includeEnd('debug');

  options = options ?? Frozen.EMPTY_OBJECT;

  url = await Promise.resolve(url);
  const resource = Resource.createIfNeeded(url);
  resource.appendForwardSlash();

  const terrainProviderBuilder = new TerrainProviderBuilder(options);
  terrainProviderBuilder.lastResource = resource;
  terrainProviderBuilder.layerJsonResource =
    terrainProviderBuilder.lastResource.getDerivedResource({
      url: "layer.json",
    });

  await requestLayerJson(terrainProviderBuilder);

  const provider = new CesiumTerrainProvider(options);
  terrainProviderBuilder.build(provider);

  return provider;
};

// Used for testing
CesiumTerrainProvider._getAvailabilityTile = getAvailabilityTile;
export default CesiumTerrainProvider;
