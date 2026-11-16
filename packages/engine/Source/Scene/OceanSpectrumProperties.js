import defined from "../Core/defined.js";
import {
  DEFAULT_OCEAN_CASCADE_LENGTHS,
  coerceOceanTideAtlas,
  loadOceanTideAtlas,
  normalizeOceanCascadeLengths,
  normalizeOceanSpectrumModel,
} from "./OceanTideAtlasHelper.js";
import { createOceanVesselWakeBuffer } from "./OceanVesselWakePacker.ts";

/**
 * Shared initialization and experimental WebGPU property descriptors for
 * {@link OceanSurfacePrimitive}.
 *
 * @module OceanSpectrumProperties
 * @private
 */

export function initOceanExtendedState(primitive, options) {
  const customCascades = normalizeOceanCascadeLengths(options.cascadeLengths);
  primitive._cascadeLengths =
    customCascades ??
    (defined(options.patchLength)
      ? Object.freeze([Number(options.patchLength), 42.0, 7.0])
      : DEFAULT_OCEAN_CASCADE_LENGTHS);
  primitive._patchLength = options.patchLength ?? primitive._cascadeLengths[0];
  primitive._foamDecayTau =
    typeof options.foamDecayTau === "number" &&
    Number.isFinite(options.foamDecayTau) &&
    options.foamDecayTau > 0.0
      ? options.foamDecayTau
      : 2.75;
  primitive._spectrumModel =
    normalizeOceanSpectrumModel(options.spectrumModel) ?? "jonswap";
  primitive._jonswapGamma =
    typeof options.jonswapGamma === "number" &&
    Number.isFinite(options.jonswapGamma) &&
    options.jonswapGamma > 0.0
      ? options.jonswapGamma
      : 3.3;
  primitive._jonswapFetchMeters =
    typeof options.jonswapFetchMeters === "number" &&
    Number.isFinite(options.jonswapFetchMeters) &&
    options.jonswapFetchMeters > 0.0
      ? options.jonswapFetchMeters
      : 120000.0;
  primitive._directionalSpreadExponent =
    typeof options.directionalSpreadExponent === "number" &&
    Number.isFinite(options.directionalSpreadExponent) &&
    options.directionalSpreadExponent > 0.0
      ? options.directionalSpreadExponent
      : 8.0;
  primitive._tideAtlas = coerceOceanTideAtlas(options.tideAtlas);
  primitive._tideStation = undefined;
  primitive._tideStationAtlas = undefined;
  primitive._vesselWakeData = createOceanVesselWakeBuffer();
  primitive._vesselWakeCount = 0;
  primitive._vesselWakeIntensity = 0.0;
}

export function attachOceanPrimitiveExtendedApi(OceanSurfacePrimitive) {
  Object.defineProperties(OceanSurfacePrimitive.prototype, {
    /**
     * WebGPU only. Wave spectrum formulation (`"jonswap"` or `"phillips"`).
     * @memberof OceanSurfacePrimitive.prototype
     * @type {string}
     * @default "jonswap"
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    spectrumModel: {
      get: function () {
        return this._spectrumModel;
      },
      set: function (v) {
        const normalized = normalizeOceanSpectrumModel(v);
        if (defined(normalized) && normalized !== this._spectrumModel) {
          this._spectrumModel = normalized;
          this._paramsDirty = true;
        }
      },
    },
    /**
     * WebGPU only. Three-cascade spatial domain lengths in metres (`[L0, L1, L2]`).
     * @memberof OceanSurfacePrimitive.prototype
     * @type {ReadonlyArray<number>}
     * @default [250, 42, 7]
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    cascadeLengths: {
      get: function () {
        return this._cascadeLengths;
      },
      set: function (v) {
        const normalized = normalizeOceanCascadeLengths(v);
        if (defined(normalized)) {
          this._cascadeLengths = normalized;
          this._patchLength = normalized[0];
          this._paramsDirty = true;
        }
      },
    },
    /**
     * WebGPU only. Temporal whitecap dissipation time constant in seconds.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {number}
     * @default 2.75
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    foamDecayTau: {
      get: function () {
        return this._foamDecayTau;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0.0) {
          this._foamDecayTau = v;
        }
      },
    },
    /**
     * WebGPU only. Hasselmann JONSWAP peak enhancement factor.
     * @memberof OceanSurfacePrimitive.prototype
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
          this._paramsDirty = true;
        }
      },
    },
    /**
     * WebGPU only. Wind fetch length in metres for JONSWAP peak frequency.
     * @memberof OceanSurfacePrimitive.prototype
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
          this._paramsDirty = true;
        }
      },
    },
    /**
     * WebGPU only. Mitsuyasu cosine-power directional spreading exponent.
     * @memberof OceanSurfacePrimitive.prototype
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
          this._paramsDirty = true;
        }
      },
    },
    /**
     * WebGPU only. Active `TCG1` harmonic tide constituent grid, or `undefined`.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    tideAtlas: {
      get: function () {
        return this._tideAtlas;
      },
      set: function (v) {
        this._tideAtlas = coerceOceanTideAtlas(v);
        this._tideStation = undefined;
        this._tideStationAtlas = undefined;
      },
    },
  });

  /**
   * WebGPU only. Fetches, optionally SHA-256-verifies, and activates a `TCG1`
   * harmonic tide constituent grid on this ocean surface.
   *
   * @param {Resource|string} urlOrResource Resource or URL of the `TCG1` binary.
   * @param {object} [options] Optional integrity parameters.
   * @param {string} [options.sha256] Expected hex-encoded SHA-256 digest.
   * @returns {Promise<object>} Promise resolving to the parsed `TideConstituentGrid`.
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  OceanSurfacePrimitive.prototype.loadTideAtlas = function (
    urlOrResource,
    options,
  ) {
    const that = this;
    return loadOceanTideAtlas(urlOrResource, options).then(function (grid) {
      that.tideAtlas = grid;
      return grid;
    });
  };
}

/**
 * Namespace default export for engine barrel compatibility (`createIndexJs`).
 * @private
 */
const OceanSpectrumProperties = Object.freeze({
  initOceanExtendedState,
  attachOceanPrimitiveExtendedApi,
});

export default OceanSpectrumProperties;
