/**
 * Per-frame preparation of the cloud march's auxiliary volumes: density
 * moments, spatial occupancy, weather bounds, the density sample cache and the
 * deep shadow cache, with the lighting budget that gates them.
 *
 * @private
 */
import type { AsyncResourceMonitor } from "./AsyncResourceMonitor.js";
import {
  WEATHER_TEX_H,
  WEATHER_TEX_W,
  type CloudCache,
} from "./WebGPUCloudCacheTypes.js";
import { CloudDeepShadowCache } from "./WebGPUCloudDeepShadowCache.js";
import { CloudDensityCache } from "./WebGPUCloudDensityCache.js";
import { CloudDensityMomentsResources } from "./WebGPUCloudDensityMoments.js";
import type { PackedCloudUniformState } from "./WebGPUCloudFrameUniformPacker.js";
import {
  CloudLightingBudget,
  resolveCloudLightingBudget,
} from "./WebGPUCloudLightingBudget.js";
import type { CloudNoiseBindings } from "./WebGPUCloudNoisePreparation.js";
import type { CloudProducerSourceProviders } from "./WebGPUCloudShadowDispatch.js";
import { CloudSpatialOccupancy } from "./WebGPUCloudSpatialOccupancy.js";
import { CLOUD_TEMPORAL_RESET_RESOURCE } from "./WebGPUCloudTemporalHistory.js";
import {
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_PLANET_DENSITY,
} from "./WebGPUCloudTierPresets.js";
import { CLOUD_QUALITY_FLAGS_SLOT } from "./WebGPUCloudUniformLayout.js";
import { CloudWeatherBounds } from "./WebGPUCloudWeatherBounds.js";

export interface PreparedCloudAuxiliaryVolumes {
  readonly densityMomentsView: GPUTextureView;
  readonly occupancyView: GPUTextureView;
  readonly occupancyUniformBuffer: GPUBuffer;
  readonly weatherBoundsBuffer: GPUBuffer | null;
  readonly densityCacheView: GPUTextureView;
  readonly densityCacheUniform: GPUBuffer;
  readonly deepShadowView: GPUTextureView;
  readonly deepShadowUniform: GPUBuffer;
}

export function prepareCloudAuxiliaryVolumes(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  noise: CloudNoiseBindings,
  packed: PackedCloudUniformState,
  sources: CloudProducerSourceProviders,
): PreparedCloudAuxiliaryVolumes {
  const data = cache.uniformData;
  const camPos = frameState.camera?.positionWC;
  const {
    weatherView,
    publication,
    weatherTransition,
    temporalReprojectionSupported,
    cloudWindX,
    cloudWindY,
    originWindSpeed,
    cloudTimeSeconds,
    cloudPuffSize,
  } = packed;

  const typedBufferBefore = cache.typedWeather!.buffer;
  cache.typedWeather!.prepare(
    publication?.current,
    cache.weatherTransitionRequested
      ? (weatherTransition.previous ?? undefined)
      : undefined,
    cache.weatherPopulationsRequested,
    frameState.frameNumber,
    config.cloudWeatherMaterials === true && weatherView === cache.weatherView,
    cache.weatherProviderBytes,
  );
  cache.weatherMaterialsRequested = cache.typedWeather!.active;
  if (typedBufferBefore !== cache.typedWeather!.buffer) {
    cache.temporalHistoryPendingResetReasons |= CLOUD_TEMPORAL_RESET_RESOURCE;
  }

  const baseDensityMaterial =
    !cache.weatherMaterialsRequested &&
    !cache.weatherPopulationsRequested &&
    data[75] <= 0 &&
    data[128] <= 0 &&
    (data[132] < 0.5 || data[133] <= 0) &&
    (data[136] < 0.5 || data[137] <= 0) &&
    (data[140] < 0.5 || data[141] <= 0) &&
    data[168] <= 0;
  cache.densityMomentsEnabled = false;
  let densityMomentsView = noise.shapeView;
  if (
    config.cloudDistantDensityMoments === true &&
    !cache.weatherVerticalRequested &&
    !cache.weatherTransitionActive &&
    baseDensityMaterial &&
    cache.noiseBaked &&
    cache.executeSerial > 0 &&
    (data[CLOUD_QUALITY_FLAGS_SLOT] & CLOUD_QF_PLANET_DENSITY) !== 0
  ) {
    cache.densityMoments ??= new CloudDensityMomentsResources(
      device,
      typeof context.scheduleCloudResourceDestroy === "function"
        ? (resource, destroyed, failed) => {
            context.scheduleCloudResourceDestroy!(resource, (success) => {
              if (success) {
                destroyed();
              } else {
                failed?.();
              }
            });
          }
        : undefined,
    );
    const view = cache.densityMoments.prepare(
      noise.shapeView,
      noise.detailView,
      noise.sampler,
      data[96],
    );
    if (view) {
      densityMomentsView = view;
      cache.densityMomentsEnabled = true;
    }
  }

  cache.spatialOccupancyActive = false;
  const occupancyEligible =
    config.cloudSpatialOccupancy === true &&
    baseDensityMaterial &&
    cache.executeSerial > 0 &&
    !cache.usingStartupPreview &&
    cache.noiseBaked &&
    !cache.geographicWindRequested &&
    !cache.densityMomentsEnabled &&
    temporalReprojectionSupported &&
    (data[74] &
      (CLOUD_QF_PLANET_DENSITY |
        CLOUD_QF_NOISE_BAKED |
        CLOUD_QF_HIGH_PRECISION)) ===
      (CLOUD_QF_PLANET_DENSITY |
        CLOUD_QF_NOISE_BAKED |
        CLOUD_QF_HIGH_PRECISION) &&
    data[79] >= 0 &&
    data[79] < 1;
  if (occupancyEligible) {
    cache.spatialOccupancy ??= new CloudSpatialOccupancy(device);
  }
  if (cache.spatialOccupancy) {
    const shape =
      noise.shapeView === cache.noise?.shapePWSampleView
        ? cache.noise?.shapePWTexture
        : cache.noise?.shapeTexture;
    const detail = cache.noise?.detailTexture;
    cache.spatialOccupancyActive = cache.spatialOccupancy.prepare(
      shape && detail ? { shape, detail, sampler: noise.sampler } : null,
      [
        (camPos?.x ?? 0) + cloudWindX * originWindSpeed * cloudTimeSeconds,
        camPos?.y ?? 0,
        (camPos?.z ?? 0) + cloudWindY * originWindSpeed * cloudTimeSeconds,
      ],
      cloudPuffSize,
      occupancyEligible,
      config.cloudSpatialOccupancyRefreshPages,
      context,
    );
  }

  cache.weatherBoundsActive = false;
  let weatherBoundsBuffer: GPUBuffer | null = null;
  const weatherBoundsEligible =
    !cache.weatherPopulationsRequested &&
    config.cloudWeatherVolumeBounds === true &&
    !cache.weatherTransitionActive &&
    occupancyEligible &&
    data[64] > 0.5 &&
    weatherView === cache.weatherView;
  if (weatherBoundsEligible) {
    cache.weatherBounds ??= new CloudWeatherBounds(
      device,
      (
        context as CesiumGraphicsContext & {
          readonly asyncResources?: AsyncResourceMonitor;
        }
      ).asyncResources,
    );
  }
  if (cache.weatherBounds) {
    const decks =
      (data[74] & CLOUD_QF_MULTI_DECK) !== 0
        ? [
            [data[114], data[115]],
            [data[116], data[117]],
            [data[118], data[119]],
          ].filter((deck) => deck[1] > deck[0])
        : cache.weatherVerticalRequested
          ? [[data[114], data[115]]]
          : [[data[40], data[41]]];
    const bounds = cache.weatherBounds.prepare(
      cache.weatherProviderBytes ?? cache.proceduralWeatherBytes,
      WEATHER_TEX_W,
      WEATHER_TEX_H,
      cache.weatherContentVersion,
      {
        equatorialRadius: data[42],
        polarRadius: data[62],
        bottom: Math.min(...decks.map((deck) => deck[0])),
        top: Math.max(...decks.map((deck) => deck[1])),
        tightBounds: !cache.weatherVerticalRequested,
        baseHeightStrength: data[65],
        layers: !cache.weatherVerticalRequested ? decks : undefined,
      },
      weatherBoundsEligible,
      frameState.frameNumber,
    );
    if (bounds && cache.spatialOccupancyActive) {
      weatherBoundsBuffer = bounds;
      cache.weatherBoundsActive = true;
    }
  }
  const occupancyView = cache.spatialOccupancyActive
    ? cache.spatialOccupancy!.view!
    : noise.shapeView;
  const occupancyUniformBuffer = cache.spatialOccupancyActive
    ? cache.spatialOccupancy!.uniform!
    : cache.uniformBuffer!;

  cache.densityCacheActive = false;
  const densityCacheEligible =
    (config.cloudDensityCache === true ||
      config.cloudPrimaryDensityCache === true) &&
    !cache.weatherTransitionActive &&
    baseDensityMaterial &&
    cache.executeSerial > 0 &&
    !cache.usingStartupPreview &&
    cache.noiseBaked &&
    !cache.geographicWindRequested &&
    !cache.densityMomentsEnabled &&
    temporalReprojectionSupported &&
    (data[74] &
      (CLOUD_QF_PLANET_DENSITY |
        CLOUD_QF_NOISE_BAKED |
        CLOUD_QF_HIGH_PRECISION)) ===
      (CLOUD_QF_PLANET_DENSITY |
        CLOUD_QF_NOISE_BAKED |
        CLOUD_QF_HIGH_PRECISION);
  if (densityCacheEligible) {
    const source = cache.weatherVerticalRequested
      ? sources.getVerticalDensityProducerSource
      : sources.getDensityProducerSource;
    if (cache.densityCache && !cache.densityCache.usesSource(source)) {
      cache.densityCache.destroy();
      cache.densityCache = null;
    }
    cache.densityCache ??= new CloudDensityCache(
      device,
      source,
      (
        context as CesiumGraphicsContext & {
          readonly asyncResources?: AsyncResourceMonitor;
        }
      ).asyncResources,
    );
  }
  if (cache.densityCache) {
    cache.densityCacheActive = cache.densityCache.prepare(
      {
        weather: weatherView,
        weatherSampler: cache.weatherSampler!,
        shape: noise.shapeView,
        detail: noise.detailView,
        noiseSampler: noise.sampler,
        weatherBytes:
          cache.weatherProviderBytes ?? cache.proceduralWeatherBytes,
        verticalWeather: cache.weatherVerticalRequested,
        weatherVertical: cache.weatherVerticalRequested
          ? cache.weatherVertical
          : undefined,
        weatherSize: { width: WEATHER_TEX_W, height: WEATHER_TEX_H },
        weatherVersion: cache.weatherContentVersion,
      },
      data,
      [camPos?.x ?? 0, camPos?.y ?? 0, camPos?.z ?? 0],
      [
        cloudWindX * originWindSpeed * cloudTimeSeconds,
        0,
        cloudWindY * originWindSpeed * cloudTimeSeconds,
      ],
      densityCacheEligible,
      config,
      context,
    );
    if (cache.densityCache.needsFrame) {
      frameState.afterRender?.push(() => true);
    }
  }
  cache.primaryDensityActive =
    config.cloudPrimaryDensityCache === true &&
    cache.densityCacheActive &&
    cache.densityCache!.ready &&
    Number.isFinite(config.cloudPrimaryDensityStrength ?? 1) &&
    (config.cloudPrimaryDensityStrength ?? 1) > 0;
  const densityCacheView = cache.densityCacheActive
    ? cache.densityCache!.view!
    : noise.shapeView;
  const densityCacheUniform = cache.densityCacheActive
    ? cache.densityCache!.uniform!
    : cache.uniformBuffer!;

  cache.directionalLightingRequested =
    !cache.weatherPopulationsRequested &&
    (config.cloudDirectionalLighting === true ||
      config.cloudDeepShadowCache === true) &&
    (data[74] &
      (CLOUD_QF_PLANET_DENSITY |
        CLOUD_QF_NOISE_BAKED |
        CLOUD_QF_HIGH_PRECISION)) ===
      (CLOUD_QF_PLANET_DENSITY |
        CLOUD_QF_NOISE_BAKED |
        CLOUD_QF_HIGH_PRECISION);
  cache.deepShadowActive = false;
  const deepShadowEligible =
    config.cloudDeepShadowCache === true &&
    cache.directionalLightingRequested &&
    !cache.weatherTransitionActive &&
    baseDensityMaterial &&
    cache.executeSerial > 0 &&
    !cache.usingStartupPreview &&
    !cache.geographicWindRequested &&
    !cache.densityMomentsEnabled &&
    temporalReprojectionSupported;
  if (deepShadowEligible) {
    const source = cache.weatherVerticalRequested
      ? sources.getVerticalDeepShadowProducerSource
      : sources.getDeepShadowProducerSource;
    if (cache.deepShadowCache && !cache.deepShadowCache.usesSource(source)) {
      cache.deepShadowCache.destroy();
      cache.deepShadowCache = null;
    }
    cache.deepShadowCache ??= new CloudDeepShadowCache(
      device,
      source,
      (
        context as CesiumGraphicsContext & {
          readonly asyncResources?: AsyncResourceMonitor;
        }
      ).asyncResources,
    );
  }
  if (cache.deepShadowCache) {
    cache.deepShadowActive = cache.deepShadowCache.prepare(
      {
        weather: weatherView,
        weatherSampler: cache.weatherSampler!,
        shape: noise.shapeView,
        detail: noise.detailView,
        noiseSampler: noise.sampler,
        weatherBytes:
          cache.weatherProviderBytes ?? cache.proceduralWeatherBytes,
        verticalWeather: cache.weatherVerticalRequested,
        weatherVertical: cache.weatherVerticalRequested
          ? cache.weatherVertical
          : undefined,
        weatherSize: { width: WEATHER_TEX_W, height: WEATHER_TEX_H },
        weatherVersion: cache.weatherContentVersion,
        density: cache.densityCacheActive
          ? cache.densityCache!.samplingSnapshot
          : null,
      },
      data,
      [camPos?.x ?? 0, camPos?.y ?? 0, camPos?.z ?? 0],
      [
        cloudWindX * originWindSpeed * cloudTimeSeconds,
        0,
        cloudWindY * originWindSpeed * cloudTimeSeconds,
      ],
      deepShadowEligible,
      config,
      context,
    );
    if (cache.deepShadowCache.needsFrame) {
      frameState.afterRender?.push(() => true);
    }
  }
  const deepShadowView = cache.deepShadowActive
    ? cache.deepShadowCache!.view!
    : noise.shapeView;
  const deepShadowUniform = cache.deepShadowActive
    ? cache.deepShadowCache!.uniform!
    : cache.uniformBuffer!;

  const lightingBudgetData = resolveCloudLightingBudget(config);
  cache.contributionLightingActive = false;
  if (
    lightingBudgetData &&
    !cache.weatherPopulationsRequested &&
    cache.executeSerial > 0 &&
    !cache.usingStartupPreview
  ) {
    cache.lightingBudget ??= new CloudLightingBudget(device);
    cache.contributionLightingActive =
      cache.lightingBudget.prepare(lightingBudgetData) !== null;
  }

  return {
    densityMomentsView,
    occupancyView,
    occupancyUniformBuffer,
    weatherBoundsBuffer,
    densityCacheView,
    densityCacheUniform,
    deepShadowView,
    deepShadowUniform,
  };
}
