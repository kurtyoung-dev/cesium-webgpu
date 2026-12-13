import { defined } from "@cesium/core";
import {
  coerceOceanTideAtlas,
  loadOceanTideAtlas,
} from "./OceanTideAtlasHelper.js";
import { evaluateSynopticOceanState } from "./SynopticOceanCoupler.js";
import { clampCoastalSweCellSizeMeters } from "./CoastalShallowWaterSolver.js";

/**
 * Extended property descriptors and synoptic/tide methods attached to
 * {@link GlobeWaterOcean.prototype}, extracted from `OceanSpectrumProperties.js`
 * to keep both modules below the 1,000-line ceiling.
 *
 * @module OceanSpectrumFacadeApi
 * @private
 */

export function buildGlobeWaterOceanExtendedDescriptors() {
  return {
    /**
     * WebGPU only. Hasselmann JONSWAP peak enhancement factor.
     * @memberof GlobeWaterOcean.prototype
     * @type {number}
     * @default 3.3
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    jonswapGamma: {
      get: function () {
        return this._jonswapGamma;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0.0) {
          this._jonswapGamma = v;
          if (defined(this._primitive)) {
            this._primitive.jonswapGamma = v;
          }
        }
      },
    },
    /**
     * WebGPU only. Wind fetch length in metres for JONSWAP peak frequency.
     * @memberof GlobeWaterOcean.prototype
     * @type {number}
     * @default 120000
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    jonswapFetchMeters: {
      get: function () {
        return this._jonswapFetchMeters;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0.0) {
          this._jonswapFetchMeters = v;
          if (defined(this._primitive)) {
            this._primitive.jonswapFetchMeters = v;
          }
        }
      },
    },
    /**
     * WebGPU only. Mitsuyasu cosine-power directional spreading exponent.
     * @memberof GlobeWaterOcean.prototype
     * @type {number}
     * @default 8.0
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    directionalSpreadExponent: {
      get: function () {
        return this._directionalSpreadExponent;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0.0) {
          this._directionalSpreadExponent = v;
          if (defined(this._primitive)) {
            this._primitive.directionalSpreadExponent = v;
          }
        }
      },
    },
    /**
     * WebGPU only. Active `TCG1` harmonic tide constituent grid, or `undefined`.
     * @memberof GlobeWaterOcean.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    tideAtlas: {
      get: function () {
        return this._tideAtlas;
      },
      set: function (v) {
        this._tideAtlas = coerceOceanTideAtlas(v);
        if (defined(this._primitive)) {
          this._primitive.tideAtlas = this._tideAtlas;
        }
      },
    },
    /**
     * WebGPU only. Short-wavelength capillary wave gain multiplier.
     * @memberof GlobeWaterOcean.prototype
     * @type {number}
     * @default 1.0
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    smallWave: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.smallWave
          : this._smallWave;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0.0) {
          this._smallWave = v;
          if (defined(this._primitive)) {
            this._primitive.smallWave = v;
          }
        }
      },
    },
    /**
     * Enables automatic per-frame coupling to the scene or explicit synoptic weather provider.
     * @memberof GlobeWaterOcean.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    synopticCouplingEnabled: {
      get: function () {
        return this._synopticCouplingEnabled === true;
      },
      set: function (v) {
        this._synopticCouplingEnabled = v === true;
        if (defined(this._primitive)) {
          this._primitive.synopticCouplingEnabled =
            this._synopticCouplingEnabled;
        }
      },
    },
    /**
     * Explicit weather provider or tensor source sampled when synoptic coupling runs.
     * @memberof GlobeWaterOcean.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    synopticWeatherProvider: {
      get: function () {
        return this._synopticWeatherProvider;
      },
      set: function (v) {
        this._synopticWeatherProvider = v;
        if (defined(this._primitive)) {
          this._primitive.synopticWeatherProvider = v;
        }
      },
    },
    /**
     * Most recently evaluated synoptic ocean state, or `undefined` when uncoupled.
     * @memberof GlobeWaterOcean.prototype
     * @type {object|undefined}
     * @readonly
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    synopticState: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.synopticState
          : this._synopticState;
      },
    },
    /**
     * WebGPU only. Opt-in 2D Shallow-Water Equations coastal/harbor solver.
     * @memberof GlobeWaterOcean.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    coastalSweEnabled: {
      get: function () {
        return this._coastalSweEnabled === true;
      },
      set: function (v) {
        this._coastalSweEnabled = v === true;
        if (defined(this._primitive)) {
          this._primitive.coastalSweEnabled = this._coastalSweEnabled;
        }
      },
    },
    /**
     * WebGPU only. Coastal SWE grid cell size in metres, clamped to `[0.5, 2.0]`.
     * @memberof GlobeWaterOcean.prototype
     * @type {number}
     * @default 1.0
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    coastalSweCellSizeMeters: {
      get: function () {
        return this._coastalSweCellSizeM;
      },
      set: function (v) {
        this._coastalSweCellSizeM = clampCoastalSweCellSizeMeters(v);
        if (defined(this._primitive)) {
          this._primitive.coastalSweCellSizeMeters = this._coastalSweCellSizeM;
        }
      },
    },
    /**
     * Active {@link CoastalShallowWaterSolver} instance, or `undefined` when off.
     * @memberof GlobeWaterOcean.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    coastalSweSolver: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.coastalSweSolver
          : this._coastalSweSolver;
      },
      set: function (v) {
        this._coastalSweSolver = v;
        if (defined(this._primitive)) {
          this._primitive.coastalSweSolver = v;
        }
      },
    },
    spindriftEnabled: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.spindriftEnabled
          : this._spindriftEnabled === true;
      },
      set: function (v) {
        this._spindriftEnabled = v === true;
        if (defined(this._primitive)) {
          this._primitive.spindriftEnabled = this._spindriftEnabled;
        }
      },
    },
    spindriftCount: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.spindriftCount
          : (this._spindriftCount ?? 24000);
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v)) {
          this._spindriftCount = Math.max(
            1024,
            Math.min(100000, Math.round(v)),
          );
          if (defined(this._primitive)) {
            this._primitive.spindriftCount = this._spindriftCount;
          }
        }
      },
    },
    spindriftIntensity: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.spindriftIntensity
          : (this._spindriftIntensity ?? 1.0);
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v)) {
          this._spindriftIntensity = Math.max(0.0, Math.min(2.0, v));
          if (defined(this._primitive)) {
            this._primitive.spindriftIntensity = this._spindriftIntensity;
          }
        }
      },
    },
    scrollingWakesEnabled: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.scrollingWakesEnabled
          : this._scrollingWakesEnabled !== false;
      },
      set: function (v) {
        this._scrollingWakesEnabled = v !== false;
        if (defined(this._primitive)) {
          this._primitive.scrollingWakesEnabled = this._scrollingWakesEnabled;
        }
      },
    },
    coastalShelterFactor: {
      get: function () {
        return defined(this._primitive)
          ? this._primitive.coastalShelterFactor
          : (this._coastalShelterFactor ?? 1.0);
      },
      set: function (v) {
        if (v === undefined || v === null) {
          this._coastalShelterFactorOverride = undefined;
          if (defined(this._primitive)) {
            this._primitive.coastalShelterFactor = undefined;
          }
        } else if (typeof v === "number" && Number.isFinite(v)) {
          const clamped = Math.max(0.04, Math.min(1.0, v));
          this._coastalShelterFactorOverride = clamped;
          this._coastalShelterFactor = clamped;
          if (defined(this._primitive)) {
            this._primitive.coastalShelterFactor = clamped;
          }
        }
      },
    },
  };
}

export function installGlobeWaterOceanExtendedMethods(GlobeWaterOcean) {
  GlobeWaterOcean.prototype.loadTideAtlas = function (urlOrResource, options) {
    const that = this;
    return loadOceanTideAtlas(urlOrResource, options).then(function (grid) {
      that.tideAtlas = grid;
      return grid;
    });
  };

  GlobeWaterOcean.prototype.applySynopticWeather = function (
    source,
    longitudeRad,
    latitudeRad,
    options,
  ) {
    if (!defined(source)) {
      return undefined;
    }
    const state = defined(this._primitive)
      ? this._primitive.applySynopticWeather(
          source,
          longitudeRad,
          latitudeRad,
          options,
        )
      : evaluateSynopticOceanState(source, longitudeRad, latitudeRad, options);
    if (!defined(state)) {
      return undefined;
    }
    this._windSpeed = state.windSpeed;
    this._windDirection = state.windHeadingRad;
    this.meanSeaLevelPressure = state.pressureHpa;
    this._jonswapFetchMeters = state.jonswapFetchMeters;
    this._jonswapGamma = state.jonswapGamma;
    this._directionalSpreadExponent = state.effectiveDirectionalSpreadExponent;
    this._synopticState = state;
    return state;
  };
}

const OceanSpectrumFacadeApi = Object.freeze({
  buildGlobeWaterOceanExtendedDescriptors,
  installGlobeWaterOceanExtendedMethods,
});

export default OceanSpectrumFacadeApi;
