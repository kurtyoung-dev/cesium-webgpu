import {
  ClockRange,
  ClockStep,
  DeveloperError,
  Event,
  Frozen,
  Iso8601,
  JulianDate,
  RuntimeError,
  createGuid,
  defined,
  getFilenameFromUri,
} from "@cesium/core";
import Credit from "../Core/Credit.js";
import Resource from "../Core/Resource.js";
import { FrameBudgetYielder } from "../Core/YieldScheduler.js";
import { parseJsonPayloadOffThread } from "../Scene/TileJsonIngestClient.js";
import DataSource from "./DataSource.js";
import DataSourceClock from "./DataSourceClock.js";
import EntityCluster from "./EntityCluster.js";
import EntityCollection from "./EntityCollection.js";
import {
  czmlParseState,
  intervalFromString,
} from "./CzmlIntervalUnwrappers.js";
import {
  processPacketData,
  processPositionPacketData,
  processMaterialPacketData,
} from "./CzmlPacketDataHelpers.js";
import {
  processName,
  processDescription,
  processPosition,
  processViewFrom,
  processOrientation,
  processProperties,
  processAvailability,
} from "./CzmlArrayAndCoreProcessors.js";
import {
  processBillboard,
  processBox,
  processCorridor,
  processCylinder,
  processDocument,
  processEllipse,
} from "./CzmlVolumeAndBillboardProcessors.js";
import {
  processEllipsoid,
  processLabel,
  processModel,
  processPath,
  processPoint,
} from "./CzmlModelAndLabelProcessors.js";
import {
  processPolygon,
  processPolyline,
  processPolylineVolume,
  processRectangle,
  processTileset,
  processWall,
} from "./CzmlSurfaceAndWallProcessors.js";

const _defaultResourceFetchJson = Resource.prototype.fetchJson;

function processCzmlPacket(
  packet,
  entityCollection,
  updaterFunctions,
  sourceUri,
  dataSource,
) {
  let objectId = packet.id;
  if (!defined(objectId)) {
    objectId = createGuid();
  }

  czmlParseState.currentId = objectId;

  if (!defined(dataSource._version) && objectId !== "document") {
    throw new RuntimeError(
      "The first CZML packet is required to be the document object.",
    );
  }

  if (packet["delete"] === true) {
    entityCollection.removeById(objectId);
  } else if (objectId === "document") {
    processDocument(packet, dataSource);
  } else {
    const entity = entityCollection.getOrCreateEntity(objectId);

    const parentId = packet.parent;
    if (defined(parentId)) {
      entity.parent = entityCollection.getOrCreateEntity(parentId);
    }

    for (let i = updaterFunctions.length - 1; i > -1; i--) {
      updaterFunctions[i](entity, packet, entityCollection, sourceUri);
    }
  }

  czmlParseState.currentId = undefined;
}

function updateClock(dataSource) {
  let clock;
  const clockPacket = dataSource._documentPacket.clock;
  if (!defined(clockPacket)) {
    if (!defined(dataSource._clock)) {
      const availability = dataSource._entityCollection.computeAvailability();
      if (!availability.start.equals(Iso8601.MINIMUM_VALUE)) {
        const startTime = availability.start;
        const stopTime = availability.stop;
        const totalSeconds = JulianDate.secondsDifference(stopTime, startTime);
        const multiplier = Math.round(totalSeconds / 120.0);

        clock = new DataSourceClock();
        clock.startTime = JulianDate.clone(startTime);
        clock.stopTime = JulianDate.clone(stopTime);
        clock.clockRange = ClockRange.LOOP_STOP;
        clock.multiplier = multiplier;
        clock.currentTime = JulianDate.clone(startTime);
        clock.clockStep = ClockStep.SYSTEM_CLOCK_MULTIPLIER;
        dataSource._clock = clock;
        return true;
      }
    }
    return false;
  }

  if (defined(dataSource._clock)) {
    clock = dataSource._clock.clone();
  } else {
    clock = new DataSourceClock();
    clock.startTime = Iso8601.MINIMUM_VALUE.clone();
    clock.stopTime = Iso8601.MAXIMUM_VALUE.clone();
    clock.currentTime = Iso8601.MINIMUM_VALUE.clone();
    clock.clockRange = ClockRange.LOOP_STOP;
    clock.clockStep = ClockStep.SYSTEM_CLOCK_MULTIPLIER;
    clock.multiplier = 1.0;
  }

  const interval = intervalFromString(clockPacket.interval);
  if (defined(interval)) {
    clock.startTime = interval.start;
    clock.stopTime = interval.stop;
  }

  if (defined(clockPacket.currentTime)) {
    clock.currentTime = JulianDate.fromIso8601(clockPacket.currentTime);
  }
  if (defined(clockPacket.range)) {
    clock.clockRange = ClockRange[clockPacket.range] ?? ClockRange.LOOP_STOP;
  }
  if (defined(clockPacket.step)) {
    clock.clockStep =
      ClockStep[clockPacket.step] ?? ClockStep.SYSTEM_CLOCK_MULTIPLIER;
  }
  if (defined(clockPacket.multiplier)) {
    clock.multiplier = clockPacket.multiplier;
  }

  if (!clock.equals(dataSource._clock)) {
    dataSource._clock = clock.clone(dataSource._clock);
    return true;
  }

  return false;
}

function load(dataSource, czml, options, clear) {
  //>>includeStart('debug', pragmas.debug);
  if (!defined(czml)) {
    throw new DeveloperError("czml is required.");
  }
  //>>includeEnd('debug');

  options = options ?? Frozen.EMPTY_OBJECT;

  let promise = czml;
  let sourceUri = options.sourceUri;

  // User specified credit
  let credit = options.credit;
  if (typeof credit === "string") {
    credit = new Credit(credit);
  }
  dataSource._credit = credit;

  const offThreadIngest = options.offThreadIngest === true;

  // If the czml is a URL
  if (
    !offThreadIngest &&
    (typeof czml === "string" || czml instanceof Resource)
  ) {
    czml = Resource.createIfNeeded(czml);
    promise = czml.fetchJson();
    sourceUri = sourceUri ?? czml.clone();

    // Add resource credits to our list of credits to display
    const resourceCredits = dataSource._resourceCredits;
    const credits = czml.credits;
    if (defined(credits)) {
      const length = credits.length;
      for (let i = 0; i < length; i++) {
        resourceCredits.push(credits[i]);
      }
    }
  } else if (typeof czml === "string" || czml instanceof Resource) {
    const hasInstanceFetchJsonOverride =
      czml instanceof Resource && czml.fetchJson !== _defaultResourceFetchJson;
    const rawResource = czml;
    czml = Resource.createIfNeeded(czml);
    if (
      hasInstanceFetchJsonOverride ||
      czml.fetchJson !== _defaultResourceFetchJson ||
      Resource.prototype.fetchJson !== _defaultResourceFetchJson
    ) {
      promise = hasInstanceFetchJsonOverride
        ? rawResource.fetchJson()
        : czml.fetchJson();
    } else {
      const jsonResource = czml.getDerivedResource({
        headers: {
          Accept: "application/json,*/*;q=0.01",
          ...(czml.headers ?? {}),
        },
      });
      const bufPromise = jsonResource.fetchArrayBuffer();
      promise = defined(bufPromise)
        ? bufPromise.then((buf) =>
            defined(buf)
              ? parseJsonPayloadOffThread(buf).then((res) => res.json)
              : undefined,
          )
        : czml.fetchJson();
    }
    sourceUri = sourceUri ?? czml.clone();

    // Add resource credits to our list of credits to display
    const resourceCredits = dataSource._resourceCredits;
    const credits = czml.credits;
    if (defined(credits)) {
      const length = credits.length;
      for (let i = 0; i < length; i++) {
        resourceCredits.push(credits[i]);
      }
    }
  } else if (czml instanceof ArrayBuffer) {
    promise = parseJsonPayloadOffThread(czml, {
      useWorker: offThreadIngest,
    }).then((res) => res.json);
  }

  sourceUri = Resource.createIfNeeded(sourceUri);

  DataSource.setLoading(dataSource, true);

  return Promise.resolve(promise)
    .then(function (czml) {
      return loadCzml(dataSource, czml, sourceUri, clear, options);
    })
    .catch(function (error) {
      DataSource.setLoading(dataSource, false);
      dataSource._error.raiseEvent(dataSource, error);
      console.log(error);
      return Promise.reject(error);
    });
}

function finalizeCzmlLoad(dataSource, sourceUri) {
  let raiseChangedEvent = updateClock(dataSource);

  const documentPacket = dataSource._documentPacket;
  if (
    defined(documentPacket.name) &&
    dataSource._name !== documentPacket.name
  ) {
    dataSource._name = documentPacket.name;
    raiseChangedEvent = true;
  } else if (!defined(dataSource._name) && defined(sourceUri)) {
    dataSource._name = getFilenameFromUri(sourceUri.getUrlComponent());
    raiseChangedEvent = true;
  }

  DataSource.setLoading(dataSource, false);
  if (raiseChangedEvent) {
    dataSource._changed.raiseEvent(dataSource);
  }

  return dataSource;
}

function loadCzml(dataSource, czml, sourceUri, clear, options) {
  DataSource.setLoading(dataSource, true);
  const entityCollection = dataSource._entityCollection;

  if (clear) {
    dataSource._version = undefined;
    dataSource._documentPacket = new DocumentPacket();
    entityCollection.removeAll();
  }

  const chunked =
    Array.isArray(czml) &&
    ((options?.offThreadIngest === true && czml.length >= 256) ||
      options?.chunkedIngest === true);
  if (chunked) {
    return (async () => {
      const yielder = new FrameBudgetYielder(options?.budgetMs ?? 12);
      const updaters = CzmlDataSource.updaters;
      entityCollection.suspendEvents();
      try {
        for (let i = 0; i < czml.length; ++i) {
          processCzmlPacket(
            czml[i],
            entityCollection,
            updaters,
            sourceUri,
            dataSource,
          );
          if ((i & 63) === 63 && yielder.shouldYield()) {
            entityCollection.resumeEvents();
            await yielder.maybeYield();
            entityCollection.suspendEvents();
          }
        }
      } finally {
        entityCollection.resumeEvents();
      }
      return finalizeCzmlLoad(dataSource, sourceUri);
    })();
  }

  CzmlDataSource._processCzml(
    czml,
    entityCollection,
    sourceUri,
    undefined,
    dataSource,
  );

  return finalizeCzmlLoad(dataSource, sourceUri);
}

function DocumentPacket() {
  this.name = undefined;
  this.clock = undefined;
}

/**
 * @typedef {object} CzmlDataSource.LoadOptions
 *
 * Initialization options for the <code>load</code> method.
 *
 * @property {Resource|string} [sourceUri] Overrides the url to use for resolving relative links.
 * @property {Credit|string} [credit] A credit for the data source, which is displayed on the canvas.
 * @property {boolean} [offThreadIngest=false] When <code>true</code>, a url is fetched as an <code>ArrayBuffer</code> and parsed on a web worker when it is 64 KiB or larger, and an array of 256 or more packets is processed in chunks across frames. This feature is experimental and is subject to change without Cesium's standard deprecation policy.
 */

/**
 * A {@link DataSource} which processes {@link https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/CZML-Guide|CZML}.
 * @alias CzmlDataSource
 * @constructor
 *
 * @param {string} [name] An optional name for the data source.  This value will be overwritten if a loaded document contains a name.
 *
 * @demo {@link https://sandcastle.cesium.com/index.html?id=czml|Cesium Sandcastle CZML Demo}
 */
class CzmlDataSource {
  constructor(name) {
    this._name = name;
    this._changed = new Event();
    this._error = new Event();
    this._isLoading = false;
    this._loading = new Event();
    this._clock = undefined;
    this._documentPacket = new DocumentPacket();
    this._version = undefined;
    this._entityCollection = new EntityCollection(this);
    this._entityCluster = new EntityCluster();
    this._credit = undefined;
    this._resourceCredits = [];
  }

  /**
   * Processes the provided url or CZML object without clearing any existing data.
   *
   * @param {Resource|string|object} czml A url or CZML object to be processed.
   * @param {CzmlDataSource.LoadOptions} [options] An object specifying configuration options
   *
   * @returns {Promise<CzmlDataSource>} A promise that resolves to this instances once the data is processed.
   */
  process(czml, options) {
    return load(this, czml, options, false);
  }

  /**
   * Loads the provided url or CZML object, replacing any existing data.
   *
   * @param {Resource|string|object} czml A url or CZML object to be processed.
   * @param {CzmlDataSource.LoadOptions} [options] An object specifying configuration options
   *
   * @returns {Promise<CzmlDataSource>} A promise that resolves to this instances once the data is processed.
   */
  load(czml, options) {
    return load(this, czml, options, true);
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

  /**
   * Gets a human-readable name for this instance.
   * @type {string}
   */
  get name() {
    return this._name;
  }

  /**
   * Gets the clock settings defined by the loaded CZML.  If no clock is explicitly
   * defined in the CZML, the combined availability of all objects is returned.  If
   * only static data exists, this value is undefined.
   * @type {DataSourceClock}
   */
  get clock() {
    return this._clock;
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
}

/**
 * Creates a Promise to a new instance loaded with the provided CZML data.
 *
 * @param {Resource|string|object} czml A url or CZML object to be processed.
 * @param {CzmlDataSource.LoadOptions} [options] An object specifying configuration options
 *
 * @returns {Promise<CzmlDataSource>} A promise that resolves to the new instance once the data is processed.
 */
CzmlDataSource.load = function (czml, options) {
  return new CzmlDataSource().load(czml, options);
};

CzmlDataSource.loadOffThread = async function (czml, options) {
  const mod = await import("./DataSourceIngestClient.js");
  return mod.ingestCzmlOffThread(czml, options);
};

/**
 * @callback CzmlDataSource.UpdaterFunction
 *
 * A CZML processing function that adds or updates entities in the provided
 * collection based on the provided CZML packet.
 *
 * @param {Entity} entity
 * @param {object} packet
 * @param {EntityCollection} entityCollection
 * @param {string} sourceUri
 */

/**
 * Gets the array of CZML processing functions.
 * @memberof CzmlDataSource
 * @type {CzmlDataSource.UpdaterFunction[]}
 */
CzmlDataSource.updaters = [
  processBillboard,
  processBox,
  processCorridor,
  processCylinder,
  processEllipse,
  processEllipsoid,
  processLabel,
  processModel,
  processName,
  processDescription,
  processPath,
  processPoint,
  processPolygon,
  processPolyline,
  processPolylineVolume,
  processProperties,
  processRectangle,
  processPosition,
  processTileset,
  processViewFrom,
  processWall,
  processOrientation,
  processAvailability,
];

/**
 * Add the provided updater to the list of updaters if not already included
 * @private
 * @param {CzmlDataSource.UpdaterFunction} updater
 */
CzmlDataSource.registerUpdater = function (updater) {
  if (!CzmlDataSource.updaters.includes(updater)) {
    CzmlDataSource.updaters.push(updater);
  }
};

/**
 * Remove the provided updater from the list of updaters if already included
 * @private
 * @param {CzmlDataSource.UpdaterFunction} updater
 */
CzmlDataSource.unregisterUpdater = function (updater) {
  if (CzmlDataSource.updaters.includes(updater)) {
    const index = CzmlDataSource.updaters.indexOf(updater);
    CzmlDataSource.updaters.splice(index, 1);
  }
};

/**
 * A helper function used by custom CZML updater functions
 * which creates or updates a {@link Property} from a CZML packet.
 * @function
 *
 * @param {Function} type The constructor function for the property being processed.
 * @param {object} object The object on which the property will be added or updated.
 * @param {string} propertyName The name of the property on the object.
 * @param {object} packetData The CZML packet being processed.
 * @param {TimeInterval} interval A constraining interval for which the data is valid.
 * @param {string} sourceUri The originating uri of the data being processed.
 * @param {EntityCollection} entityCollection The collection being processsed.
 */
CzmlDataSource.processPacketData = processPacketData;

/**
 * A helper function used by custom CZML updater functions
 * which creates or updates a {@link PositionProperty} from a CZML packet.
 * @function
 *
 * @param {object} object The object on which the property will be added or updated.
 * @param {string} propertyName The name of the property on the object.
 * @param {object} packetData The CZML packet being processed.
 * @param {TimeInterval} interval A constraining interval for which the data is valid.
 * @param {string} sourceUri The originating uri of the data being processed.
 * @param {EntityCollection} entityCollection The collection being processsed.
 */
CzmlDataSource.processPositionPacketData = processPositionPacketData;

/**
 * A helper function used by custom CZML updater functions
 * which creates or updates a {@link MaterialProperty} from a CZML packet.
 * @function
 *
 * @param {object} object The object on which the property will be added or updated.
 * @param {string} propertyName The name of the property on the object.
 * @param {object} packetData The CZML packet being processed.
 * @param {TimeInterval} interval A constraining interval for which the data is valid.
 * @param {string} sourceUri The originating uri of the data being processed.
 * @param {EntityCollection} entityCollection The collection being processsed.
 */
CzmlDataSource.processMaterialPacketData = processMaterialPacketData;

CzmlDataSource._processCzml = function (
  czml,
  entityCollection,
  sourceUri,
  updaterFunctions,
  dataSource,
) {
  updaterFunctions = updaterFunctions ?? CzmlDataSource.updaters;

  if (Array.isArray(czml)) {
    for (let i = 0, len = czml.length; i < len; ++i) {
      processCzmlPacket(
        czml[i],
        entityCollection,
        updaterFunctions,
        sourceUri,
        dataSource,
      );
    }
  } else {
    processCzmlPacket(
      czml,
      entityCollection,
      updaterFunctions,
      sourceUri,
      dataSource,
    );
  }
};
export default CzmlDataSource;
