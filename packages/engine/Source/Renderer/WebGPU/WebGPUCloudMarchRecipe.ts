import CloudType from "../../Scene/CloudType.js";
import { cloudRealizedPreviewSourceOff } from "./WebGPUCloudRealizedPreview.js";
import { ShaderDefineExt, ShaderDefineHi } from "./WebGPUShaderDefines.js";
import {
  cloudMarchFeatureDefines,
  cloudMarchFeatureDefinesExt,
  type CloudMarchFeatures,
} from "./WebGPUCloudMarchFeatures.js";
import {
  buildCloudQualityInputs,
  CloudNoiseSource,
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_LIGHT_CONE,
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_PLANET_DENSITY,
  resolveCloudPreset,
  type CloudQualityConfigLike,
} from "./WebGPUCloudTierPresets.js";

/** One cloud march shader and its color attachment. @private */
export interface CloudMarchRecipe {
  format: GPUTextureFormat;
  definesHi: number;
  definesExt?: number;
}

/**
 * Resolves a drawable frame's shader defines from its packed material. An exact
 * recipe takes priority over the packed material and the feature fields:
 * `primaryReuseDefinesHi` first, then `selectedDefinesHi`, so an emitting
 * request for the selected recipe compiles that recipe's family.
 * @private
 */
export function cloudMarchDefines(
  data: Float32Array,
  features: CloudMarchFeatures,
  geographicWind: boolean,
  emitDefinesHi: number,
): number {
  if (features.primaryReuseDefinesHi !== undefined) {
    return (
      features.primaryReuseDefinesHi |
      ShaderDefineHi.CLOUD_PRIMARY_REUSE |
      emitDefinesHi
    );
  }
  if (features.selectedDefinesHi !== undefined) {
    return features.selectedDefinesHi | emitDefinesHi;
  }
  const bakedOnly = (data[74] & CLOUD_QF_NOISE_BAKED) !== 0;
  const baseMorphology =
    bakedOnly &&
    data[75] <= 0 &&
    data[128] <= 0 &&
    (data[132] < 0.5 || data[133] <= 0) &&
    (data[136] < 0.5 || data[137] <= 0) &&
    (data[140] < 0.5 || data[141] <= 0) &&
    data[168] <= 0;
  return (
    (baseMorphology ? ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY : 0) |
    (bakedOnly ? ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY : 0) |
    (features.preview
      ? ShaderDefineHi.CLOUD_LIGHTING_PREVIEW
      : cloudMarchFeatureDefines(features) &
        (bakedOnly ? ~0 : ~ShaderDefineHi.CLOUD_WEATHER_TRANSITION)) |
    (geographicWind && !features.preview
      ? ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND
      : 0) |
    emitDefinesHi
  );
}

/**
 * Resolves the packed frame's specialization or continues a selected full
 * march family for reconstruction emission and primary reuse. Only a request
 * that passes `singleDeckSpecialization` can resolve
 * `CLOUD_SINGLE_DECK_FULL`; without it every request resolves its ordinary or
 * preview extension, and a family that carries the bit falls back to its
 * ordinary extension.
 * @private
 */
export function cloudMarchDefinesExt(
  data: Float32Array,
  features: CloudMarchFeatures,
  geographicWind: boolean,
  emitDefinesHi: number,
  realizedSourceOff = false,
  singleDeckSpecialization = false,
): number {
  const requestedExt = cloudMarchFeatureDefinesExt(features);
  const ordinary =
    requestedExt &
    ~(
      ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW |
      ShaderDefineExt.CLOUD_REALIZED_PREVIEW |
      ShaderDefineExt.CLOUD_SINGLE_DECK_FULL
    );
  const neutralFullHi =
    ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
    ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;
  const exactHi = features.primaryReuseDefinesHi ?? features.selectedDefinesHi;
  if (exactHi !== undefined) {
    const exactExt =
      features.primaryReuseDefinesHi !== undefined
        ? features.primaryReuseDefinesExt
        : features.selectedDefinesExt;
    // Only the winning, complete pair identifies the full-quality family.
    if (
      singleDeckSpecialization &&
      exactHi === neutralFullHi &&
      exactExt === ShaderDefineExt.CLOUD_SINGLE_DECK_FULL &&
      requestedExt === exactExt
    ) {
      return exactExt;
    }
    return ordinary;
  }
  const neutralPreviewHi =
    neutralFullHi | ShaderDefineHi.CLOUD_LIGHTING_PREVIEW;
  // A preview request cannot match: its packed defines carry the preview
  // lighting, which the neutral material does not.
  if (
    singleDeckSpecialization &&
    realizedSourceOff &&
    features.selectedDefinesExt === undefined &&
    features.primaryReuseDefinesExt === undefined &&
    emitDefinesHi === 0 &&
    ordinary === 0 &&
    Number.isInteger(data[74]) &&
    data[74] >= 0 &&
    data[74] <= 0x7fffffff &&
    (data[74] & (CLOUD_QF_MULTI_DECK | CLOUD_QF_LIGHT_CONE)) === 0 &&
    (data[74] & CLOUD_QF_HIGH_PRECISION) !== 0 &&
    (data[74] & CLOUD_QF_PLANET_DENSITY) !== 0 &&
    cloudMarchDefines(data, features, geographicWind, 0) === neutralFullHi
  ) {
    return ShaderDefineExt.CLOUD_SINGLE_DECK_FULL;
  }
  if (
    features.preview === true &&
    features.primaryReuseDefinesHi === undefined &&
    features.primaryReuseDefinesExt === undefined &&
    features.selectedDefinesHi === undefined &&
    features.selectedDefinesExt === undefined &&
    !features.materials &&
    !features.moments &&
    !features.spatial &&
    !features.bounds &&
    !features.density &&
    !features.directional &&
    !features.deep &&
    !features.primary &&
    !features.contribution &&
    !features.transition &&
    !features.vertical &&
    !features.populations &&
    !geographicWind &&
    emitDefinesHi === 0 &&
    ordinary === 0 &&
    Number.isInteger(data[74]) &&
    data[74] >= 0 &&
    data[74] <= 0x7fffffff &&
    (data[74] & CLOUD_QF_MULTI_DECK) === 0 &&
    cloudMarchDefines(data, features, geographicWind, emitDefinesHi) ===
      neutralPreviewHi
  ) {
    const mandatory =
      realizedSourceOff === true
        ? CLOUD_QF_NOISE_BAKED |
          CLOUD_QF_HIGH_PRECISION |
          CLOUD_QF_PLANET_DENSITY
        : 0;
    const realized =
      realizedSourceOff === true &&
      data.length === 196 &&
      data[64] === 0 &&
      data[175] === 0 &&
      (data[74] & mandatory) === mandatory;
    return (
      ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW |
      (realized ? ShaderDefineExt.CLOUD_REALIZED_PREVIEW : 0)
    );
  }
  return ordinary;
}

/** Configuration whose initial material can be prepared before noise is resident. @private */
interface CloudInitialMarchConfig extends CloudQualityConfigLike {
  cloudType?: number;
  cloudProgressiveStartup?: boolean;
  cloudSingleDeckSpecialization?: boolean;
  cloudMultiDeck?: boolean;
  cloudGeographicWind?: boolean;
  cloudDirectionalLighting?: boolean;
  cloudDeepShadowCache?: boolean;
  cloudWeatherInterpolation?: boolean;
  cloudVerticalWeather?: boolean;
  cloudIndependentWeatherLayers?: boolean;
  cloudWeatherMaterials?: boolean;
  cloudWeatherMap?: boolean;
  weatherProvider?: unknown;
  cloudHighPrecision?: boolean;
  cloudCurlAmplitude?: number;
  cloudMammatusStrength?: number;
  cloudSpecies?: string;
  cloudSpeciesMode?: number;
  cloudFeature?: string;
  cloudFeatureMode?: number;
  cloudSpecial?: string;
  cloudSpecialShadeMode?: number;
}

/**
 * Forecasts only the neutral material's initial shader, without publishing any
 * resource or quality state. Noise residency still gates every drawable frame.
 * Other materials resolve normally after their uniforms have been packed.
 * @private
 */
export function initialCloudMarchRecipe(
  config: CloudInitialMarchConfig,
  cameraHeightMeters: number,
  canvasFormat: GPUTextureFormat,
): CloudMarchRecipe | null {
  if (
    config.cloudWeatherMaterials === true ||
    config.cloudGeographicWind === true ||
    config.cloudDirectionalLighting === true ||
    config.cloudDeepShadowCache === true ||
    config.cloudWeatherInterpolation === true ||
    config.cloudVerticalWeather === true ||
    config.cloudIndependentWeatherLayers === true ||
    (config.cloudType ?? CloudType.CUMULUS) !== CloudType.CUMULUS ||
    (config.cloudCurlAmplitude ?? 0) !== 0 ||
    (config.cloudMammatusStrength ?? 0) !== 0 ||
    config.cloudSpecies !== undefined ||
    (config.cloudSpeciesMode ?? 0) !== 0 ||
    config.cloudFeature !== undefined ||
    (config.cloudFeatureMode ?? 0) !== 0 ||
    config.cloudSpecial !== undefined ||
    (config.cloudSpecialShadeMode ?? 0) !== 0
  ) {
    return null;
  }
  const preset = resolveCloudPreset(
    buildCloudQualityInputs(config, cameraHeightMeters),
  );
  const baked = preset.noiseSource === CloudNoiseSource.BAKED;
  const realizedSourceOff = cloudRealizedPreviewSourceOff(config);
  // A progressive single-deck config forecasts its preview below, and a
  // multi-deck config is never source-off, so progressive startup needs no
  // test of its own here.
  const singleDeckFull =
    config.cloudSingleDeckSpecialization === true &&
    realizedSourceOff &&
    baked &&
    !preset.lightConeSampling;
  return {
    format:
      preset.renderResScale > 0 && preset.renderResScale < 1
        ? "rgba16float"
        : canvasFormat,
    definesHi:
      (baked
        ? ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
          ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY
        : 0) |
      (config.cloudProgressiveStartup === true
        ? ShaderDefineHi.CLOUD_LIGHTING_PREVIEW
        : 0),
    ...(baked &&
    config.cloudProgressiveStartup === true &&
    config.cloudMultiDeck !== true
      ? {
          definesExt:
            ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW |
            (realizedSourceOff ? ShaderDefineExt.CLOUD_REALIZED_PREVIEW : 0),
        }
      : singleDeckFull
        ? { definesExt: ShaderDefineExt.CLOUD_SINGLE_DECK_FULL }
        : {}),
  };
}
