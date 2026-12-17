import {
  DeveloperError,
  Event,
  Frozen,
  RuntimeError,
  defined,
  getFilenameFromUri,
} from "@cesium/core";
import Credit from "../Core/Credit.js";
import PinBuilder from "../Core/PinBuilder.js";
import Resource from "../Core/Resource.js";
import { FrameBudgetYielder } from "../Core/YieldScheduler.js";
import { parseJsonPayloadOffThread } from "../Scene/TileJsonIngestClient.js";
import ColorMaterialProperty from "./ColorMaterialProperty.js";
import ConstantProperty from "./ConstantProperty.js";
import DataSource from "./DataSource.js";
import { ingestGeoJsonOffThread } from "./DataSourceIngestClient.js";
import EntityCluster from "./EntityCluster.js";
import EntityCollection from "./EntityCollection.js";
import {
  defaultCrsFunction,
  defaultDescribeProperty,
  geoJsonDefaults,
  geoJsonObjectTypes,
} from "./GeoJsonDataSourceProcessors.js";

const _defaultResourceFetchJson = Resource.prototype.fetchJson;

/**
 * @typedef {object} GeoJsonDataSource.LoadOptions
 *
 * Initialization options for the <code>load</code> method.
 *
 * @property {string} [sourceUri] Overrides the url to use for resolving relative links.
 * @property {GeoJsonDataSource.describe} [describe=GeoJsonDataSource.defaultDescribeProperty] A function which returns a Property object (or just a string).
 * @property {number} [markerSize=GeoJsonDataSource.markerSize] The default size of the map pin created for each point, in pixels.
 * @property {string} [markerSymbol=GeoJsonDataSource.markerSymbol] The default symbol of the map pin created for each point.
 * @property {Color} [markerColor=GeoJsonDataSource.markerColor] The default color of the map pin created for each point.
 * @property {Color} [stroke=GeoJsonDataSource.stroke] The default color of polylines and polygon outlines.
 * @property {number} [strokeWidth=GeoJsonDataSource.strokeWidth] The default width of polylines and polygon outlines.
 * @property {Color} [fill=GeoJsonDataSource.fill] The default color for polygon interiors.
 * @property {boolean} [clampToGround=GeoJsonDataSource.clampToGround] true if we want the geometry features (polygons or linestrings) clamped to the ground.
 * @property {Credit|string} [credit] A credit for the data source, which is displayed on the canvas.
 * @property {boolean} [offThreadIngest=false] When <code>true</code>, a url is fetched as an <code>ArrayBuffer</code> and parsed on a web worker when it is 64 KiB or larger, and a FeatureCollection of 256 or more features is processed in chunks across frames. This feature is experimental and is subject to change without Cesium's standard deprecation policy.
 */

/**
 * A {@link DataSource} which processes both
 * {@link http://www.geojson.org/|GeoJSON} and {@link https://github.com/mbostock/topojson|TopoJSON} data.
 * {@link https://github.com/mapbox/simplestyle-spec|simplestyle-spec} properties will also be used if they
 * are present.
 *
 * @alias GeoJsonDataSource
 *
 * @demo {@link https://sandcastle.cesium.com/index.html?id=geojson-and-topojson|Cesium Sandcastle GeoJSON and TopoJSON Demo}
 * @demo {@link https://sandcastle.cesium.com/index.html?id=geojson-simplestyle|Cesium Sandcastle GeoJSON simplestyle Demo}
 *
 * @example
 * const viewer = new Cesium.Viewer('cesiumContainer');
 * viewer.dataSources.add(Cesium.GeoJsonDataSource.load('../../SampleData/ne_10m_us_states.topojson', {
 *   stroke: Cesium.Color.HOTPINK,
 *   fill: Cesium.Color.PINK,
 *   strokeWidth: 3,
 *   markerSymbol: '?'
 * }));
 */
class GeoJsonDataSource {
  /**
   * @param {string} [name] The name of this data source.  If undefined, a name will be taken from
   *                        the name of the GeoJSON file.
   */
  constructor(name) {
    this._name = name;
    this._changed = new Event();
    this._error = new Event();
    this._isLoading = false;
    this._loading = new Event();
    this._entityCollection = new EntityCollection(this);
    this._promises = [];
    this._pinBuilder = new PinBuilder();
    this._entityCluster = new EntityCluster();
    this._credit = undefined;
    this._resourceCredits = [];
  }

  /**
   * Creates a Promise to a new instance loaded with the provided GeoJSON or TopoJSON data.
   *
   * @param {Resource|string|object} data A url, GeoJSON object, or TopoJSON object to be loaded.
   * @param {GeoJsonDataSource.LoadOptions} [options] An object specifying configuration options
   *
   * @returns {Promise<GeoJsonDataSource>} A promise that will resolve when the data is loaded.
   */
  static load(data, options) {
    return new GeoJsonDataSource().load(data, options);
  }

  /**
   * Gets or sets the default size of the map pin created for each point, in pixels.
   * @type {number}
   * @default 48
   */
  static get markerSize() {
    return geoJsonDefaults.markerSize;
  }
  static set markerSize(value) {
    geoJsonDefaults.markerSize = value;
  }

  /**
   * Gets or sets the default symbol of the map pin created for each point.
   * This can be any valid {@link http://mapbox.com/maki/|Maki} identifier, any single character,
   * or blank if no symbol is to be used.
   * @type {string}
   */
  static get markerSymbol() {
    return geoJsonDefaults.markerSymbol;
  }
  static set markerSymbol(value) {
    geoJsonDefaults.markerSymbol = value;
  }

  /**
   * Gets or sets the default color of the map pin created for each point.
   * @type {Color}
   * @default Color.ROYALBLUE
   */
  static get markerColor() {
    return geoJsonDefaults.markerColor;
  }
  static set markerColor(value) {
    geoJsonDefaults.markerColor = value;
  }

  /**
   * Gets or sets the default color of polylines and polygon outlines.
   * @type {Color}
   * @default Color.BLACK
   */
  static get stroke() {
    return geoJsonDefaults.stroke;
  }
  static set stroke(value) {
    geoJsonDefaults.stroke = value;
  }

  /**
   * Gets or sets the default width of polylines and polygon outlines.
   * @type {number}
   * @default 2.0
   */
  static get strokeWidth() {
    return geoJsonDefaults.strokeWidth;
  }
  static set strokeWidth(value) {
    geoJsonDefaults.strokeWidth = value;
  }

  /**
   * Gets or sets default color for polygon interiors.
   * @type {Color}
   * @default Color.YELLOW
   */
  static get fill() {
    return geoJsonDefaults.fill;
  }
  static set fill(value) {
    geoJsonDefaults.fill = value;
  }

  /**
   * Gets or sets default of whether to clamp to the ground.
   * @type {boolean}
   * @default false
   */
  static get clampToGround() {
    return geoJsonDefaults.clampToGround;
  }
  static set clampToGround(value) {
    geoJsonDefaults.clampToGround = value;
  }

  /**
   * Gets an object that maps the name of a crs to a callback function which takes a GeoJSON coordinate
   * and transforms it into a WGS84 Earth-fixed Cartesian.  Older versions of GeoJSON which
   * supported the EPSG type can be added to this list as well, by specifying the complete EPSG name,
   * for example 'EPSG:4326'.
   * @type {object}
   */
  static get crsNames() {
    return geoJsonDefaults.crsNames;
  }

  /**
   * Gets an object that maps the href property of a crs link to a callback function
   * which takes the crs properties object and returns a Promise that resolves
   * to a function that takes a GeoJSON coordinate and transforms it into a WGS84 Earth-fixed Cartesian.
   * Items in this object take precedence over those defined in <code>crsLinkHrefs</code>, assuming
   * the link has a type specified.
   * @type {object}
   */
  static get crsLinkHrefs() {
    return geoJsonDefaults.crsLinkHrefs;
  }

  /**
   * Gets an object that maps the type property of a crs link to a callback function
   * which takes the crs properties object and returns a Promise that resolves
   * to a function that takes a GeoJSON coordinate and transforms it into a WGS84 Earth-fixed Cartesian.
   * Items in <code>crsLinkHrefs</code> take precedence over this object.
   * @type {object}
   */
  static get crsLinkTypes() {
    return geoJsonDefaults.crsLinkTypes;
  }

  /**
   * Gets or sets a human-readable name for this instance.
   * @type {string}
   */
  get name() {
    return this._name;
  }
  set name(value) {
    if (this._name !== value) {
      this._name = value;
      this._changed.raiseEvent(this);
    }
  }

  /**
   * Gets the collection of {@link Entity} instances.
   * @type {EntityCollection}
   */
  get entities() {
    return this._entityCollection;
  }

  /**
   * Gets a value indicating if the data source is currently loading data.
   * @type {boolean}
   */
  get isLoading() {
    return this._isLoading;
  }

  /**
   * Gets an event that will be raised when the underlying data changes.
   * @type {Event}
   */
  get changedEvent() {
    return this._changed;
  }

  /**
   * Gets an event that will be raised if an error is encountered during processing.
   * @type {Event}
   */
  get errorEvent() {
    return this._error;
  }

  /**
   * Gets an event that will be raised when the data source either starts or stops loading.
   * @type {Event}
   */
  get loadingEvent() {
    return this._loading;
  }

  /**
   * Gets whether or not this data source should be displayed.
   * @type {boolean}
   */
  get show() {
    return this._entityCollection.show;
  }
  set show(value) {
    this._entityCollection.show = value;
  }

  /**
   * Gets or sets the clustering options for this data source. This object can be shared between multiple data sources.
   *
   * @type {EntityCluster}
   */
  get clustering() {
    return this._entityCluster;
  }
  set clustering(value) {
    //>>includeStart('debug', pragmas.debug);
    if (!defined(value)) {
      throw new DeveloperError("value must be defined.");
    }
    //>>includeEnd('debug');
    this._entityCluster = value;
  }

  /**
   * Gets the credit that will be displayed for the data source
   * @type {Credit}
   */
  get credit() {
    return this._credit;
  }

  /**
   * Asynchronously loads the provided GeoJSON or TopoJSON data, replacing any existing data.
   *
   * @param {Resource|string|object} data A url, GeoJSON object, or TopoJSON object to be loaded.
   * @param {GeoJsonDataSource.LoadOptions} [options] An object specifying configuration options
   *
   * @returns {Promise<GeoJsonDataSource>} a promise that will resolve when the GeoJSON is loaded.
   */
  load(data, options) {
    return preload(this, data, options, true);
  }

  /**
   * Asynchronously loads the provided GeoJSON or TopoJSON data, without replacing any existing data.
   *
   * @param {Resource|string|object} data A url, GeoJSON object, or TopoJSON object to be loaded.
   * @param {GeoJsonDataSource.LoadOptions} [options] An object specifying configuration options
   *
   * @returns {Promise<GeoJsonDataSource>} a promise that will resolve when the GeoJSON is loaded.
   */
  process(data, options) {
    return preload(this, data, options, false);
  }

  /**
   * Updates the data source to the provided time.  This function is optional and
   * is not required to be implemented.  It is provided for data sources which
   * retrieve data based on the current animation time or scene state.
   * If implemented, update will be called by {@link DataSourceDisplay} once a frame.
   *
   * @param {JulianDate} time The simulation time.
   * @returns {boolean} True if this data source is ready to be displayed at the provided time, false otherwise.
   */
  update(time) {
    return true;
  }
}

/**
 * This DataSource only defines static data, therefore this property is always undefined.
 * @name clock
 * @memberof GeoJsonDataSource.prototype
 * @type {DataSourceClock}
 */
Object.defineProperty(GeoJsonDataSource.prototype, "clock", {
  value: undefined,
  writable: false,
});

function preload(that, data, options, clear) {
  //>>includeStart('debug', pragmas.debug);
  if (!defined(data)) {
    throw new DeveloperError("data is required.");
  }
  //>>includeEnd('debug');

  DataSource.setLoading(that, true);
  options = options ?? Frozen.EMPTY_OBJECT;

  // User specified credit
  let credit = options.credit;
  if (typeof credit === "string") {
    credit = new Credit(credit);
  }
  that._credit = credit;

  let promise = data;
  let sourceUri = options.sourceUri;
  const offThreadIngest = options.offThreadIngest === true;
  if (
    !offThreadIngest &&
    (typeof data === "string" || data instanceof Resource)
  ) {
    data = Resource.createIfNeeded(data);
    promise = data.fetchJson();
    sourceUri = sourceUri ?? data.getUrlComponent();

    // Add resource credits to our list of credits to display
    const resourceCredits = that._resourceCredits;
    const credits = data.credits;
    if (defined(credits)) {
      const length = credits.length;
      for (let i = 0; i < length; i++) {
        resourceCredits.push(credits[i]);
      }
    }
  } else if (typeof data === "string" || data instanceof Resource) {
    const hasInstanceFetchJsonOverride =
      data instanceof Resource && data.fetchJson !== _defaultResourceFetchJson;
    const rawResource = data;
    data = Resource.createIfNeeded(data);
    if (
      hasInstanceFetchJsonOverride ||
      data.fetchJson !== _defaultResourceFetchJson ||
      Resource.prototype.fetchJson !== _defaultResourceFetchJson
    ) {
      promise = hasInstanceFetchJsonOverride
        ? rawResource.fetchJson()
        : data.fetchJson();
    } else {
      const jsonResource = data.getDerivedResource({
        headers: {
          Accept: "application/json,*/*;q=0.01",
          ...(data.headers ?? {}),
        },
      });
      const bufPromise = jsonResource.fetchArrayBuffer();
      promise = defined(bufPromise)
        ? bufPromise.then((buf) =>
            defined(buf)
              ? parseJsonPayloadOffThread(buf).then((res) => res.json)
              : undefined,
          )
        : data.fetchJson();
    }
    sourceUri = sourceUri ?? data.getUrlComponent();

    // Add resource credits to our list of credits to display
    const resourceCredits = that._resourceCredits;
    const credits = data.credits;
    if (defined(credits)) {
      const length = credits.length;
      for (let i = 0; i < length; i++) {
        resourceCredits.push(credits[i]);
      }
    }
  } else if (data instanceof ArrayBuffer) {
    promise = parseJsonPayloadOffThread(data, {
      useWorker: offThreadIngest,
    }).then((res) => res.json);
  }

  const chunkedIngest = options.chunkedIngest === true;
  const budgetMs = options.budgetMs ?? 12;

  options = {
    describe: options.describe ?? defaultDescribeProperty,
    markerSize: options.markerSize ?? geoJsonDefaults.markerSize,
    markerSymbol: options.markerSymbol ?? geoJsonDefaults.markerSymbol,
    markerColor: options.markerColor ?? geoJsonDefaults.markerColor,
    strokeWidthProperty: new ConstantProperty(
      options.strokeWidth ?? geoJsonDefaults.strokeWidth,
    ),
    strokeMaterialProperty: new ColorMaterialProperty(
      options.stroke ?? geoJsonDefaults.stroke,
    ),
    fillMaterialProperty: new ColorMaterialProperty(
      options.fill ?? geoJsonDefaults.fill,
    ),
    clampToGround: options.clampToGround ?? geoJsonDefaults.clampToGround,
    chunkedIngest,
    offThreadIngest,
    budgetMs,
  };

  return Promise.resolve(promise)
    .then(function (geoJson) {
      return load(that, geoJson, options, sourceUri, clear);
    })
    .catch(function (error) {
      DataSource.setLoading(that, false);
      that._error.raiseEvent(that, error);
      throw error;
    });
}

function load(that, geoJson, options, sourceUri, clear) {
  let name;
  if (defined(sourceUri)) {
    name = getFilenameFromUri(sourceUri);
  }

  if (defined(name) && that._name !== name) {
    that._name = name;
    that._changed.raiseEvent(that);
  }

  const typeHandler = geoJsonObjectTypes[geoJson.type];
  if (!defined(typeHandler)) {
    throw new RuntimeError(`Unsupported GeoJSON object type: ${geoJson.type}`);
  }

  //Check for a Coordinate Reference System.
  const crs = geoJson.crs;
  let crsFunction = crs !== null ? defaultCrsFunction : null;

  if (defined(crs)) {
    if (!defined(crs.properties)) {
      throw new RuntimeError("crs.properties is undefined.");
    }

    const properties = crs.properties;
    if (crs.type === "name") {
      crsFunction = geoJsonDefaults.crsNames[properties.name];
      if (!defined(crsFunction)) {
        throw new RuntimeError(`Unknown crs name: ${properties.name}`);
      }
    } else if (crs.type === "link") {
      let handler = geoJsonDefaults.crsLinkHrefs[properties.href];
      if (!defined(handler)) {
        handler = geoJsonDefaults.crsLinkTypes[properties.type];
      }

      if (!defined(handler)) {
        throw new RuntimeError(
          `Unable to resolve crs link: ${JSON.stringify(properties)}`,
        );
      }

      crsFunction = handler(properties);
    } else if (crs.type === "EPSG") {
      crsFunction = geoJsonDefaults.crsNames[`EPSG:${properties.code}`];
      if (!defined(crsFunction)) {
        throw new RuntimeError(`Unknown crs EPSG code: ${properties.code}`);
      }
    } else {
      throw new RuntimeError(`Unknown crs type: ${crs.type}`);
    }
  }

  return Promise.resolve(crsFunction).then(async function (crsFunction) {
    if (clear) {
      that._entityCollection.removeAll();
    }

    // null is a valid value for the crs, but means the entire load process becomes a no-op
    // because we can't assume anything about the coordinates.
    if (crsFunction !== null) {
      const features =
        geoJson.type === "FeatureCollection" && Array.isArray(geoJson.features)
          ? geoJson.features
          : null;
      if (
        defined(features) &&
        ((options.offThreadIngest === true && features.length >= 256) ||
          options.chunkedIngest === true)
      ) {
        const featureHandler = geoJsonObjectTypes.Feature;
        const yielder = new FrameBudgetYielder(options.budgetMs ?? 12);
        const collection = that._entityCollection;
        collection.suspendEvents();
        try {
          for (let i = 0; i < features.length; i++) {
            featureHandler(
              that,
              features[i],
              features[i],
              crsFunction,
              options,
            );
            if ((i & 63) === 63 && yielder.shouldYield()) {
              collection.resumeEvents();
              await yielder.maybeYield();
              collection.suspendEvents();
            }
          }
        } finally {
          collection.resumeEvents();
        }
      } else {
        typeHandler(that, geoJson, geoJson, crsFunction, options);
      }
    }

    return Promise.all(that._promises).then(function () {
      that._promises.length = 0;
      DataSource.setLoading(that, false);
      return that;
    });
  });
}

GeoJsonDataSource.loadOffThread = function (data, options) {
  return ingestGeoJsonOffThread(data, options);
};

/**
 * This callback is displayed as part of the GeoJsonDataSource class.
 * @callback GeoJsonDataSource.describe
 * @param {object} properties The properties of the feature.
 * @param {string} nameProperty The property key that Cesium estimates to have the name of the feature.
 */
export default GeoJsonDataSource;
