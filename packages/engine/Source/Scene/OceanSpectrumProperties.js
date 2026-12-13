import { Cartesian3, Cartographic, defined } from "@cesium/core";
import {
  DEFAULT_OCEAN_CASCADE_LENGTHS,
  coerceOceanTideAtlas,
  loadOceanTideAtlas,
  normalizeOceanCascadeLengths,
  normalizeOceanSpectrumModel,
} from "./OceanTideAtlasHelper.js";
import { createOceanVesselWakeBuffer } from "./OceanVesselWakePacker.js";
import {
  evaluateDynamicCloudSkyOctProbe,
  evaluateSynopticOceanState,
  resolveCoastalNightGlowIntensity,
  resolveNocturnalStarGlintControl,
} from "./SynopticOceanCoupler.js";
import { clampCoastalSweCellSizeMeters } from "./CoastalShallowWaterSolver.js";
import {
  buildGlobeWaterOceanExtendedDescriptors,
  installGlobeWaterOceanExtendedMethods,
} from "./OceanSpectrumFacadeApi.js";

const scratchSynopticCartographic = new Cartographic();

function resolveSceneWeatherProvider(globe) {
  if (!defined(globe)) {
    return undefined;
  }
  const condProvider = globe.atmosphericConditions?.clouds?.weatherProvider;
  if (defined(condProvider)) {
    return condProvider;
  }
  return globe.defaultCloudCollection?.volumetric?.weatherProvider;
}

/**
 * Shared initialization and experimental WebGPU property descriptors for
 * {@link OceanSurfacePrimitive}.
 *
 * @module OceanSpectrumProperties
 * @private
 */

const posNum = (v, fallback) =>
  typeof v === "number" && Number.isFinite(v) && v > 0.0 ? v : fallback;
const clampGain = (v, fallback) =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.max(0.0, Math.min(2.0, v))
    : fallback;

export function initOceanExtendedState(primitive, options) {
  const customCascades = normalizeOceanCascadeLengths(options.cascadeLengths);
  primitive._cascadeLengths =
    customCascades ??
    (defined(options.patchLength)
      ? Object.freeze([Number(options.patchLength), 42.0, 7.0])
      : DEFAULT_OCEAN_CASCADE_LENGTHS);
  primitive._patchLength = options.patchLength ?? primitive._cascadeLengths[0];
  primitive._foamDecayTau = posNum(options.foamDecayTau, 2.75);
  primitive._spectrumModel =
    normalizeOceanSpectrumModel(options.spectrumModel) ?? "jonswap";
  primitive._jonswapGamma = posNum(options.jonswapGamma, 3.3);
  primitive._jonswapFetchMeters = posNum(options.jonswapFetchMeters, 120000.0);
  primitive._directionalSpreadExponent = posNum(
    options.directionalSpreadExponent,
    8.0,
  );
  primitive._standingWaveRatio =
    typeof options.standingWaveRatio === "number" &&
    Number.isFinite(options.standingWaveRatio)
      ? Math.max(0.0, Math.min(1.0, options.standingWaveRatio))
      : 0.0;
  primitive._youngSeaGain = posNum(options.youngSeaGain, 1.0);
  primitive._tideAtlas = coerceOceanTideAtlas(options.tideAtlas);
  primitive._harmonicTideModel =
    primitive._harmonicTideModel ?? options.harmonicTideModel;
  primitive._tideStation = undefined;
  primitive._tideStationAtlas = undefined;
  primitive._vesselWakeData = createOceanVesselWakeBuffer();
  primitive._vesselWakeCount = 0;
  primitive._vesselWakeIntensity = 0.0;
  primitive._multiRateCascades = !(options.multiRateCascades === false);
  primitive._baseSmallWave = posNum(options.smallWave, 1.0);
  primitive._synopticCouplingEnabled = options.synopticCouplingEnabled === true;
  primitive._synopticWeatherProvider = options.synopticWeatherProvider;
  primitive._synopticState = undefined;
  primitive._octSkyProbe = undefined;
  primitive._starGlintIntensity = 0.0;
  primitive._siderealPhaseRad = 0.0;
  primitive._coastalNightGlowIntensity = 0.0;
  primitive._coastalNightGlowOverride =
    typeof options.coastalNightGlowIntensity === "number" &&
    Number.isFinite(options.coastalNightGlowIntensity)
      ? options.coastalNightGlowIntensity
      : undefined;
  primitive._rainCapillaryDamp = 1.0;
  primitive._rainSplashRoughnessBoost = 0.0;
  primitive._macroVariationStrength = clampGain(
    options.macroVariationStrength,
    1.0,
  );
  primitive._macroAoStrength = clampGain(options.macroAoStrength, 1.0);
  primitive._lastSynopticLon = Number.NaN;
  primitive._lastSynopticLat = Number.NaN;
  primitive._lastSynopticVersion = -1;
  primitive._coastalSweEnabled = options.coastalSweEnabled === true;
  primitive._coastalSweCellSizeM = clampCoastalSweCellSizeMeters(
    options.coastalSweCellSizeMeters,
  );
  primitive._coastalSweSolver = options.coastalSweSolver;
  primitive._coastalSweSwashRunupM = 0.0;
  primitive._coastalSweRollerFoam = 0.0;
  primitive._coastalSweFrameDt = 0.0;
  primitive._coastalSweLastSimSeconds = undefined;
  primitive._coastalSweBathymetrySynced = false;
  primitive._coastalSweLastLon = undefined;
  primitive._coastalSweLastLat = undefined;
  primitive._spindriftEnabled = options.spindriftEnabled === true;
  primitive._spindriftCount =
    typeof options.spindriftCount === "number" &&
    Number.isFinite(options.spindriftCount)
      ? Math.max(1024, Math.min(100000, Math.round(options.spindriftCount)))
      : 24000;
  primitive._spindriftIntensity =
    typeof options.spindriftIntensity === "number" &&
    Number.isFinite(options.spindriftIntensity)
      ? Math.max(0.0, Math.min(2.0, options.spindriftIntensity))
      : undefined;
  primitive._scrollingWakesEnabled = options.scrollingWakesEnabled !== false;
  primitive._coastalShelterFactorOverride =
    typeof options.coastalShelterFactor === "number" &&
    Number.isFinite(options.coastalShelterFactor)
      ? Math.max(0.04, Math.min(1.0, options.coastalShelterFactor))
      : undefined;
  primitive._coastalShelterFactor =
    primitive._coastalShelterFactorOverride ?? 1.0;
  primitive._coastalShelterProvider = options.coastalShelterProvider;
}

const JERLOV_CODE_BY_NAME = Object.freeze({
  TYPE_I: 0,
  TYPE_IA: 1,
  TYPE_IB: 2,
  TYPE_II: 3,
  TYPE_III: 4,
});

function resolveJerlovNumericType(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value in JERLOV_CODE_BY_NAME) {
    return JERLOV_CODE_BY_NAME[value];
  }
  return undefined;
}

function defineCausticsAndJerlovAccessors(proto, forward) {
  Object.defineProperties(proto, {
    causticsEnabled: {
      get() {
        return this._causticsEnabled !== false;
      },
      set(v) {
        this._causticsEnabled = v !== false;
        if (forward && defined(this._primitive)) {
          this._primitive.causticsEnabled = this._causticsEnabled;
        }
      },
    },
    causticsIntensity: {
      get() {
        return this._causticsIntensity ?? 0.75;
      },
      set(v) {
        this._causticsIntensity = Number.isFinite(v) ? Math.max(0.0, v) : 0.75;
        if (forward && defined(this._primitive)) {
          this._primitive.causticsIntensity = this._causticsIntensity;
        }
      },
    },
    jerlovWaterType: {
      get() {
        return this._jerlovWaterType ?? this._bathymetryJerlovType;
      },
      set(v) {
        this._jerlovWaterType = v;
        const code = resolveJerlovNumericType(v);
        if (defined(code)) {
          this._bathymetryJerlovType = code;
        }
        if (forward && defined(this._primitive)) {
          this._primitive.jerlovWaterType = v;
        }
      },
    },
    macroVariationStrength: {
      get() {
        return this._macroVariationStrength ?? 1.0;
      },
      set(v) {
        this._macroVariationStrength = Number.isFinite(v)
          ? Math.max(0.0, Math.min(2.0, v))
          : 1.0;
        if (forward && defined(this._primitive)) {
          this._primitive.macroVariationStrength = this._macroVariationStrength;
        }
      },
    },
    macroAoStrength: {
      get() {
        return this._macroAoStrength ?? 1.0;
      },
      set(v) {
        this._macroAoStrength = Number.isFinite(v)
          ? Math.max(0.0, Math.min(2.0, v))
          : 1.0;
        if (forward && defined(this._primitive)) {
          this._primitive.macroAoStrength = this._macroAoStrength;
        }
      },
    },
    standingWaveRatio: {
      get() {
        return this._standingWaveRatio ?? 0.0;
      },
      set(v) {
        if (typeof v === "number" && Number.isFinite(v)) {
          const next = Math.max(0.0, Math.min(1.0, v));
          if (next !== this._standingWaveRatio) {
            this._standingWaveRatio = next;
            if (!forward) {
              this._paramsDirty = true;
            } else if (defined(this._primitive)) {
              this._primitive.standingWaveRatio = next;
            }
          }
        }
      },
    },
    youngSeaGain: {
      get() {
        return this._youngSeaGain ?? 1.0;
      },
      set(v) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0.0) {
          if (v !== this._youngSeaGain) {
            this._youngSeaGain = v;
            if (!forward) {
              this._paramsDirty = true;
            } else if (defined(this._primitive)) {
              this._primitive.youngSeaGain = v;
            }
          }
        }
      },
    },
  });
}

export function initGlobeWaterOceanSynopticFacade(facade) {
  facade._smallWave = 1.0;
  facade._synopticCouplingEnabled = false;
  facade._synopticWeatherProvider = undefined;
  facade._synopticState = undefined;
  facade._coastalSweEnabled = false;
  facade._coastalSweCellSizeM = 1.0;
  facade._coastalSweSolver = undefined;
  facade._harmonicTideModel = facade._harmonicTideModel ?? undefined;
  facade._causticsEnabled = true;
  facade._causticsIntensity = 0.75;
  facade._jerlovWaterType = undefined;
  facade._macroVariationStrength = 1.0;
  facade._macroAoStrength = 1.0;
  facade._standingWaveRatio = 0.0;
  facade._youngSeaGain = 1.0;
  facade._spindriftEnabled = false;
  facade._spindriftCount = 24000;
  facade._spindriftIntensity = undefined;
  facade._scrollingWakesEnabled = true;
  facade._coastalShelterFactor = 1.0;
}

export function syncGlobeWaterOceanSynopticToPrimitive(facade, primitive) {
  primitive._baseSmallWave = facade._smallWave;
  primitive._synopticCouplingEnabled = facade._synopticCouplingEnabled === true;
  primitive._synopticWeatherProvider = facade._synopticWeatherProvider;
  primitive._coastalSweEnabled = facade._coastalSweEnabled === true;
  primitive._coastalSweCellSizeM = facade._coastalSweCellSizeM;
  primitive._causticsEnabled = facade._causticsEnabled !== false;
  primitive._causticsIntensity = facade._causticsIntensity ?? 0.75;
  primitive._macroVariationStrength = facade._macroVariationStrength ?? 1.0;
  primitive._macroAoStrength = facade._macroAoStrength ?? 1.0;
  primitive._standingWaveRatio = facade._standingWaveRatio ?? 0.0;
  primitive._youngSeaGain = facade._youngSeaGain ?? 1.0;
  primitive._spindriftEnabled = facade._spindriftEnabled === true;
  primitive._spindriftCount = facade._spindriftCount ?? 24000;
  primitive._spindriftIntensity = facade._spindriftIntensity;
  primitive._scrollingWakesEnabled = facade._scrollingWakesEnabled !== false;
  if (defined(facade._coastalShelterFactorOverride)) {
    primitive._coastalShelterFactorOverride =
      facade._coastalShelterFactorOverride;
    primitive._coastalShelterFactor = facade._coastalShelterFactorOverride;
  }
  if (defined(facade._jerlovWaterType)) {
    primitive.jerlovWaterType = facade._jerlovWaterType;
  }
  if (defined(facade._harmonicTideModel)) {
    primitive._harmonicTideModel = facade._harmonicTideModel;
  }
  if (defined(facade._coastalSweSolver)) {
    primitive._coastalSweSolver = facade._coastalSweSolver;
  }
  if (defined(facade._synopticState)) {
    const s = facade._synopticState;
    primitive._synopticState = s;
    primitive._rainCapillaryDamp = s.smallWaveMultiplier;
    primitive._rainSplashRoughnessBoost = s.rainSurfaceRoughnessBoost;
    primitive._smallWave = facade._smallWave * s.smallWaveMultiplier;
    primitive._octSkyProbe = evaluateDynamicCloudSkyOctProbe({
      sunSinAltitude: 0.5,
      cloudCoverage: s.cloudCoverage,
      precipitationRate: s.precipitationRate,
      enabled: true,
    });
  } else {
    primitive._smallWave = facade._smallWave;
  }
}

export function updateOceanPrimitiveSynopticAndCelestialState(
  primitive,
  frameState,
  ellipsoid,
) {
  const provider =
    primitive._synopticWeatherProvider ??
    (primitive._synopticCouplingEnabled === true
      ? resolveSceneWeatherProvider(primitive._globe)
      : undefined);
  if (defined(provider)) {
    const carto = ellipsoid.cartesianToCartographic(
      primitive._anchor,
      scratchSynopticCartographic,
    );
    if (defined(carto)) {
      const ver = typeof provider.version === "number" ? provider.version : 0;
      const moved =
        !Number.isFinite(primitive._lastSynopticLon) ||
        Math.abs(carto.longitude - primitive._lastSynopticLon) > 0.005 ||
        Math.abs(carto.latitude - primitive._lastSynopticLat) > 0.005;
      if (
        moved ||
        ver !== primitive._lastSynopticVersion ||
        !defined(primitive._synopticState)
      ) {
        primitive.applySynopticWeather(
          provider,
          carto.longitude,
          carto.latitude,
        );
        primitive._lastSynopticLon = carto.longitude;
        primitive._lastSynopticLat = carto.latitude;
        primitive._lastSynopticVersion = ver;
      }
    }
  }

  const sunSin = Cartesian3.dot(primitive._sunDirection, primitive._up);
  const sunEast = Cartesian3.dot(primitive._sunDirection, primitive._east);
  const sunNorth = Cartesian3.dot(primitive._sunDirection, primitive._north);
  const synoptic = primitive._synopticState;
  if (defined(synoptic)) {
    primitive._octSkyProbe = evaluateDynamicCloudSkyOctProbe({
      sunSinAltitude: sunSin,
      sunEast: sunEast,
      sunNorth: sunNorth,
      cloudCoverage: synoptic.cloudCoverage,
      precipitationRate: synoptic.precipitationRate,
      enabled: true,
    });
  }

  if (primitive._celestialEnable > 0.0) {
    const us = frameState?.context?.uniformState;
    const icrf = defined(us) && defined(us.icrfToFixed) ? us.icrfToFixed : null;
    const starCtrl = resolveNocturnalStarGlintControl({
      celestialReflection: true,
      sunSinAltitude: sunSin,
      cloudCoverage: defined(synoptic) ? synoptic.cloudCoverage : 0.0,
      cloudTransmittance: defined(synoptic) ? synoptic.cloudTransmittance : 1.0,
      baseRoughness: primitive._celestialResolvedRoughness,
      windSpeed: primitive._windSpeed,
      gustVariance: defined(synoptic) ? synoptic.gustVariance : 0.0,
      rainSplashRoughnessBoost: primitive._rainSplashRoughnessBoost ?? 0.0,
      icrfToFixed: icrf,
      julianDate: frameState?.time ?? null,
    });
    primitive._starGlintIntensity = starCtrl.intensity;
    primitive._siderealPhaseRad = starCtrl.siderealPhaseRad;
  } else {
    primitive._starGlintIntensity = 0.0;
    primitive._siderealPhaseRad = 0.0;
  }
  const globe = primitive._globe;
  if (defined(primitive._coastalShelterFactorOverride)) {
    primitive._coastalShelterFactor = primitive._coastalShelterFactorOverride;
  } else {
    const shelterSrc =
      primitive._coastalShelterProvider ??
      globe?._waterClassificationProvider ??
      globe?._waterMaskProvider;
    if (
      defined(shelterSrc) &&
      typeof shelterSrc.sampleDirectionalHeadlandShelter === "function"
    ) {
      const carto = ellipsoid.cartesianToCartographic(
        primitive._anchor,
        scratchSynopticCartographic,
      );
      if (defined(carto)) {
        primitive._coastalShelterFactor =
          shelterSrc.sampleDirectionalHeadlandShelter(
            carto.longitude,
            carto.latitude,
            primitive._windDirX ?? 1.0,
            primitive._windDirZ ?? 0.0,
          );
      }
    }
  }
  primitive._coastalNightGlowIntensity = resolveCoastalNightGlowIntensity({
    sunSinAltitude: sunSin,
    bathymetryDepthMeters: primitive._bathymetryDepthM,
    enableNightLights: defined(globe) ? globe.enableNightLights : true,
    nightIntensity: defined(globe) ? globe.nightIntensity : undefined,
    overrideIntensity: primitive._coastalNightGlowOverride,
  });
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
    /**
     * WebGPU only. Amortizes Stockham FFT cascade updates across frames on a
     * `1/2/4` schedule (`L2` every frame, `L1` every second frame, `L0` every
     * fourth frame) after initial bake.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {boolean}
     * @default true
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    multiRateCascades: {
      get: function () {
        return !(this._multiRateCascades === false);
      },
      set: function (v) {
        this._multiRateCascades = !(v === false);
      },
    },
    /**
     * WebGPU only. Short-wavelength capillary wave gain multiplier.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {number}
     * @default 1.0
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    smallWave: {
      get: function () {
        return this._smallWave;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0.0) {
          this._baseSmallWave = v;
          const next = v * (this._rainCapillaryDamp ?? 1.0);
          if (Math.abs(next - this._smallWave) > 1.0e-6) {
            this._smallWave = next;
            this._paramsDirty = true;
          }
        }
      },
    },
    /**
     * Enables automatic per-frame coupling to the scene or explicit synoptic weather provider.
     * @memberof OceanSurfacePrimitive.prototype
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
        if (!this._synopticCouplingEnabled) {
          this._lastSynopticVersion = -1;
        }
      },
    },
    /**
     * Explicit weather provider or tensor source sampled when synoptic coupling runs.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    synopticWeatherProvider: {
      get: function () {
        return this._synopticWeatherProvider;
      },
      set: function (v) {
        this._synopticWeatherProvider = v;
        this._lastSynopticVersion = -1;
      },
    },
    /**
     * Most recently evaluated synoptic ocean state, or `undefined` when uncoupled.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {object|undefined}
     * @readonly
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    synopticState: {
      get: function () {
        return this._synopticState;
      },
    },
    /**
     * Most recently evaluated dynamic octahedral cloud-sky probe, or `undefined`.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {object|undefined}
     * @readonly
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    octSkyProbe: {
      get: function () {
        return this._octSkyProbe;
      },
    },
    /**
     * Resolved nocturnal star-field glint intensity for the current frame.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {number}
     * @readonly
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    starGlintIntensity: {
      get: function () {
        return this._starGlintIntensity;
      },
    },
    /**
     * WebGPU only. Opt-in 2D Shallow-Water Equations coastal/harbor solver.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {boolean}
     * @default false
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    coastalSweEnabled: {
      get: function () {
        return this._coastalSweEnabled === true;
      },
      set: function (v) {
        const next = v === true;
        this._coastalSweEnabled = next;
        if (!next) {
          this._coastalSweSwashRunupM = 0.0;
          this._coastalSweRollerFoam = 0.0;
        }
      },
    },
    /**
     * WebGPU only. Coastal SWE grid cell size in metres, clamped to `[0.5, 2.0]`.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {number}
     * @default 1.0
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    coastalSweCellSizeMeters: {
      get: function () {
        return this._coastalSweCellSizeM;
      },
      set: function (v) {
        const clamped = clampCoastalSweCellSizeMeters(v);
        this._coastalSweCellSizeM = clamped;
        if (defined(this._coastalSweSolver)) {
          this._coastalSweSolver.cellSizeMeters = clamped;
        }
      },
    },
    /**
     * Active {@link CoastalShallowWaterSolver} instance, or `undefined` when off.
     * @memberof OceanSurfacePrimitive.prototype
     * @type {object|undefined}
     * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
     */
    coastalSweSolver: {
      get: function () {
        return this._coastalSweSolver;
      },
      set: function (v) {
        this._coastalSweSolver = v;
        this._coastalSweBathymetrySynced = false;
      },
    },
    spindriftEnabled: {
      get: function () {
        return this._spindriftEnabled === true;
      },
      set: function (v) {
        this._spindriftEnabled = v === true;
      },
    },
    spindriftCount: {
      get: function () {
        return this._spindriftCount ?? 24000;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v)) {
          this._spindriftCount = Math.max(
            1024,
            Math.min(100000, Math.round(v)),
          );
        }
      },
    },
    spindriftIntensity: {
      get: function () {
        return this._spindriftIntensity ?? 1.0;
      },
      set: function (v) {
        if (typeof v === "number" && Number.isFinite(v)) {
          this._spindriftIntensity = Math.max(0.0, Math.min(2.0, v));
        }
      },
    },
    scrollingWakesEnabled: {
      get: function () {
        return this._scrollingWakesEnabled !== false;
      },
      set: function (v) {
        this._scrollingWakesEnabled = v !== false;
      },
    },
    coastalShelterFactor: {
      get: function () {
        return this._coastalShelterFactor ?? 1.0;
      },
      set: function (v) {
        if (v === undefined || v === null) {
          this._coastalShelterFactorOverride = undefined;
        } else if (typeof v === "number" && Number.isFinite(v)) {
          const clamped = Math.max(0.04, Math.min(1.0, v));
          this._coastalShelterFactorOverride = clamped;
          this._coastalShelterFactor = clamped;
        }
      },
    },
  });
  defineCausticsAndJerlovAccessors(OceanSurfacePrimitive.prototype, false);

  /**
   * WebGPU only. Evaluates and applies coupled synoptic wind, gust spreading,
   * fetch-limited JONSWAP parameters, and rain-squall capillary damping.
   *
   * @param {object} source Weather provider, environmental tensor set, or weather field.
   * @param {number} longitudeRad Longitude in radians.
   * @param {number} latitudeRad Latitude in radians.
   * @param {object} [options] Optional synoptic evaluation overrides.
   * @returns {object|undefined} The evaluated synoptic ocean state.
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  OceanSurfacePrimitive.prototype.applySynopticWeather = function (
    source,
    longitudeRad,
    latitudeRad,
    options,
  ) {
    if (!defined(source)) {
      return undefined;
    }
    const state = evaluateSynopticOceanState(
      source,
      longitudeRad,
      latitudeRad,
      options,
    );
    const nextSmall = (this._baseSmallWave ?? 1.0) * state.smallWaveMultiplier;
    const changed =
      Math.abs(this._windSpeed - state.windSpeed) > 1.0e-6 ||
      Math.abs(this._windDirX - state.windDirX) > 1.0e-6 ||
      Math.abs(this._windDirZ - state.windDirZ) > 1.0e-6 ||
      Math.abs(this._smallWave - nextSmall) > 1.0e-6 ||
      Math.abs(this._jonswapFetchMeters - state.jonswapFetchMeters) > 1.0e-3 ||
      Math.abs(this._jonswapGamma - state.jonswapGamma) > 1.0e-6 ||
      Math.abs(
        this._directionalSpreadExponent -
          state.effectiveDirectionalSpreadExponent,
      ) > 1.0e-6;
    this._windSpeed = state.windSpeed;
    this._windDirX = state.windDirX;
    this._windDirZ = state.windDirZ;
    this._smallWave = nextSmall;
    this._rainCapillaryDamp = state.smallWaveMultiplier;
    this._rainSplashRoughnessBoost = state.rainSurfaceRoughnessBoost;
    this._jonswapFetchMeters = state.jonswapFetchMeters;
    this._jonswapGamma = state.jonswapGamma;
    this._directionalSpreadExponent = state.effectiveDirectionalSpreadExponent;
    this.meanSeaLevelPressure = state.pressureHpa;
    this._synopticState = state;
    if (changed) {
      this._paramsDirty = true;
    }
    const sunSin = defined(this._up)
      ? Cartesian3.dot(this._sunDirection, this._up)
      : 0.5;
    this._octSkyProbe = evaluateDynamicCloudSkyOctProbe({
      sunSinAltitude: Number.isFinite(sunSin) ? sunSin : 0.5,
      cloudCoverage: state.cloudCoverage,
      precipitationRate: state.precipitationRate,
      enabled: true,
    });
    return state;
  };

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

export function attachGlobeWaterOceanExtendedApi(GlobeWaterOcean) {
  Object.defineProperties(
    GlobeWaterOcean.prototype,
    buildGlobeWaterOceanExtendedDescriptors(),
  );
  defineCausticsAndJerlovAccessors(GlobeWaterOcean.prototype, true);
  installGlobeWaterOceanExtendedMethods(GlobeWaterOcean);
}

/**
 * Namespace default export for engine barrel compatibility (`createIndexJs`).
 * @private
 */
const OceanSpectrumProperties = Object.freeze({
  initOceanExtendedState,
  initGlobeWaterOceanSynopticFacade,
  syncGlobeWaterOceanSynopticToPrimitive,
  updateOceanPrimitiveSynopticAndCelestialState,
  attachOceanPrimitiveExtendedApi,
  attachGlobeWaterOceanExtendedApi,
});

export default OceanSpectrumProperties;
