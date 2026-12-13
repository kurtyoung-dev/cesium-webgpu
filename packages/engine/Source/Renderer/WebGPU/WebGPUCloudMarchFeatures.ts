import { ShaderDefineExt, ShaderDefineHi } from "./WebGPUShaderDefines.js";

/**
 * The variant of the cloud march a pipeline request compiles. Each optional
 * feature turns on one high-word shader define; a request that names no
 * feature compiles the march without its optional cache bindings. A request
 * that carries `primaryReuseDefinesHi` or `selectedDefinesHi` names an exact
 * recipe instead, and that recipe takes priority over the feature fields.
 *
 * @private
 */
export interface CloudMarchFeatures {
  /**
   * Draws the progressive-startup preview lighting. The preview compiles no
   * optional feature, whatever the feature fields say; an exact recipe in
   * `primaryReuseDefinesHi` or `selectedDefinesHi` takes priority over it.
   */
  preview?: boolean;
  materials?: boolean;
  primaryReuseDefinesExt?: number;
  /**
   * Reuses the primary integral of the march variant whose high-word defines
   * this carries. The reuse pipeline compiles exactly those defines.
   */
  primaryReuseDefinesHi?: number;
  /**
   * Exact high-word recipe of the selected ordinary march. An emitting request
   * reuses this family instead of reselecting features from active resources.
   * Like `primaryReuseDefinesHi`, it selects an exact recipe and takes priority
   * over `preview` and the feature fields; `primaryReuseDefinesHi` in turn takes
   * priority over it.
   */
  selectedDefinesHi?: number;
  /**
   * Extended-word recipe of the selected ordinary march, read with
   * `selectedDefinesHi`. `primaryReuseDefinesExt` takes priority over it.
   */
  selectedDefinesExt?: number;
  /** Samples the density moments (`CLOUD_DENSITY_MOMENTS`). */
  moments?: boolean;
  /** Skips empty space with the occupancy grid (`CLOUD_SPATIAL_OCCUPANCY`). */
  spatial?: boolean;
  /** Also skips columns the weather map leaves empty; needs `spatial` (`CLOUD_WEATHER_VOLUME_BOUNDS`). */
  bounds?: boolean;
  /** Light rays read the filtered density cache (`CLOUD_DENSITY_SAMPLE_CACHE`). */
  density?: boolean;
  /** Lights samples with the directional light march (`CLOUD_DIRECTIONAL_LIGHTING`). */
  directional?: boolean;
  /** Directional lighting reads the deep shadow cache (`CLOUD_DEEP_SHADOW_CACHE`). */
  deep?: boolean;
  /** The primary march also reads the density cache; needs `density` (`CLOUD_PRIMARY_DENSITY_CACHE`). */
  primary?: boolean;
  /** Spends light-march steps by each sample's contribution (`CLOUD_CONTRIBUTION_LIGHTING`). */
  contribution?: boolean;
  /**
   * Blends the previous weather snapshot into the march while a new one fades in
   * (`CLOUD_WEATHER_TRANSITION`). The request drops it unless the noise is baked.
   */
  transition?: boolean;
  /** Reads the regional cloud-top plane of the weather map (`CLOUD_WEATHER_VERTICAL`). */
  vertical?: boolean;
  /** Marches the weather map's independent cloud populations (`CLOUD_WEATHER_POPULATIONS`). */
  populations?: boolean;
  /** Specializes single-deck full-quality view integration (`CLOUD_SINGLE_DECK_FULL`). */
  singleDeckFull?: boolean;
  /** Linearizes non-MSAA Reverse-Z scene depth directly (`CLOUD_REVERSE_Z_DEPTH`). */
  reverseZDepth?: boolean;
  /** Overrides synoptic coverage inside a regional sector (`CLOUD_REGIONAL_WEATHER_COVERAGE`). */
  regionalCoverage?: boolean;
  /** Samples the 3D regional liquid/ice condensate volume (`CLOUD_REGIONAL_CONDENSATE`). */
  regionalCondensate?: boolean;
  /** Applies regional formation-guide tendencies and upper-top relief (`CLOUD_REGIONAL_FORMATION_GUIDE`). */
  regionalFormationGuide?: boolean;
  /** Resolves parallel 3D orthographic view rays, noise offsets, and footprints (`CLOUD_ORTHOGRAPHIC_FRUSTUM`). */
  orthographicFrustum?: boolean;
}

/**
 * The cloud cache state that decides which optional march features are live.
 *
 * @private
 */
export interface CloudMarchResourceState {
  densityMomentsEnabled?: boolean;
  weatherMaterialsRequested?: boolean;
  spatialOccupancyActive?: boolean;
  weatherBoundsActive?: boolean;
  densityCacheActive?: boolean;
  directionalLightingRequested?: boolean;
  deepShadowActive?: boolean;
  primaryDensityActive?: boolean;
  contributionLightingActive?: boolean;
  weatherTransitionRequested?: boolean;
  weatherVerticalRequested?: boolean;
  weatherPopulationsRequested?: boolean;
  singleDeckFullRequested?: boolean;
  reverseZDepthActive?: boolean;
  regionalCoverageActive?: boolean;
  regionalCondensateActive?: boolean;
  regionalFormationGuideActive?: boolean;
  orthographicFrustumActive?: boolean;
}

/**
 * The optional march features the cache's resources currently support.
 *
 * @private
 */
export function cloudMarchActiveFeatures(
  cache: CloudMarchResourceState,
): CloudMarchFeatures {
  const result: CloudMarchFeatures = {
    materials: cache.weatherMaterialsRequested ?? false,
    moments: cache.densityMomentsEnabled ?? false,
    spatial: cache.spatialOccupancyActive ?? false,
    bounds: cache.weatherBoundsActive ?? false,
    density: cache.densityCacheActive ?? false,
    directional: cache.directionalLightingRequested ?? false,
    deep: cache.deepShadowActive ?? false,
    primary: cache.primaryDensityActive ?? false,
    contribution: cache.contributionLightingActive ?? false,
    transition: cache.weatherTransitionRequested ?? false,
    vertical: cache.weatherVerticalRequested ?? false,
    populations: cache.weatherPopulationsRequested ?? false,
  };
  if (cache.singleDeckFullRequested === true) {
    result.singleDeckFull = true;
  }
  if (cache.reverseZDepthActive === true) {
    result.reverseZDepth = true;
  }
  if (cache.regionalCoverageActive === true) {
    result.regionalCoverage = true;
  }
  if (cache.regionalCondensateActive === true) {
    result.regionalCondensate = true;
  }
  if (cache.regionalFormationGuideActive === true) {
    result.regionalFormationGuide = true;
  }
  if (cache.orthographicFrustumActive === true) {
    result.orthographicFrustum = true;
  }
  return result;
}

/**
 * The high-word defines of the optional features a request names. The preview,
 * primary-reuse and selected-recipe fields select other variants and
 * contribute no bit here.
 *
 * @private
 */
export function cloudMarchFeatureDefines(features: CloudMarchFeatures): number {
  return (
    (features.moments ? ShaderDefineHi.CLOUD_DENSITY_MOMENTS : 0) |
    (features.spatial ? ShaderDefineHi.CLOUD_SPATIAL_OCCUPANCY : 0) |
    (features.spatial && features.bounds
      ? ShaderDefineHi.CLOUD_WEATHER_VOLUME_BOUNDS
      : 0) |
    (features.density ? ShaderDefineHi.CLOUD_DENSITY_SAMPLE_CACHE : 0) |
    (features.directional ? ShaderDefineHi.CLOUD_DIRECTIONAL_LIGHTING : 0) |
    (features.deep ? ShaderDefineHi.CLOUD_DEEP_SHADOW_CACHE : 0) |
    (features.density && features.primary
      ? ShaderDefineHi.CLOUD_PRIMARY_DENSITY_CACHE
      : 0) |
    (features.contribution ? ShaderDefineHi.CLOUD_CONTRIBUTION_LIGHTING : 0) |
    (features.transition ? ShaderDefineHi.CLOUD_WEATHER_TRANSITION : 0) |
    (features.vertical ? ShaderDefineHi.CLOUD_WEATHER_VERTICAL : 0) |
    (features.populations ? ShaderDefineHi.CLOUD_WEATHER_POPULATIONS : 0)
  );
}

export function cloudMarchFeatureDefinesExt(
  features: CloudMarchFeatures,
): number {
  return (
    features.primaryReuseDefinesExt ??
    (features.primaryReuseDefinesHi === undefined
      ? features.selectedDefinesExt
      : undefined) ??
    (features.materials && !features.preview
      ? ShaderDefineExt.CLOUD_WEATHER_MATERIAL
      : 0) |
      (features.reverseZDepth ? ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH : 0) |
      (features.regionalCoverage && !features.preview
        ? ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE
        : 0) |
      (features.regionalCondensate && !features.preview
        ? ShaderDefineExt.CLOUD_REGIONAL_CONDENSATE
        : 0) |
      (features.regionalFormationGuide && !features.preview
        ? ShaderDefineExt.CLOUD_REGIONAL_FORMATION_GUIDE
        : 0) |
      (features.orthographicFrustum && !features.preview
        ? ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE
        : 0)
  );
}

/**
 * Whether the cloud march writes linear HDR radiance (`CLOUD_LINEAR_HDR`): only
 * when the scene opts in with `unifiedLinearHdr`, `highDynamicRange` is on (so a
 * tone map follows) and the march target is rgba16float. Otherwise the march
 * tone-maps its radiance, whatever the target.
 */
export function cloudLinearHdrActive(
  frameState: CesiumFrameState,
  targetFormat: GPUTextureFormat,
): boolean {
  return (
    frameState?.unifiedLinearHdr === true &&
    frameState?.highDynamicRange === true &&
    targetFormat === "rgba16float"
  );
}
