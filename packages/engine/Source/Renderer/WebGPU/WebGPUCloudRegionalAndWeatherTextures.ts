/// <reference types="@webgpu/types" />
import { isViewFeatureResourcesCurrent } from "../../Scene/ViewFeatureResources.js";
import { buildProceduralWeatherMapAsync } from "../../Scene/Weather/ProceduralWeatherMap.js";
import {
  validPackedWeatherCloudLayers,
  type PackedWeatherCloudLayers,
} from "../../Scene/Weather/WeatherCloudLayers.js";
import {
  validPackedWeatherVertical,
  type PackedWeatherVertical,
} from "../../Scene/Weather/WeatherVerticalField.js";
import type { AsyncResourceMonitor } from "./AsyncResourceMonitor.js";
import { clampUnit } from "./WebGPUAlignmentAndMathUtils.js";
import { ensureCloudCache } from "./WebGPUCloudBindGroupFactory.js";
import {
  WEATHER_TEX_H,
  WEATHER_TEX_W,
  cloudResourceGeneration,
  currentCloudEncoder,
  openCloudFrameAttempts,
  type CloudCache,
  type CloudLutViews,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import {
  destroyCloudGpuResource,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";
import { cloudEffectiveCoverage } from "./WebGPUCloudDensityDomain.js";
import type { PackedCloudUniformState } from "./WebGPUCloudFrameUniformPacker.js";
import { cloudMainBindGroupLayoutEntries } from "./WebGPUCloudMainLayout.js";
import {
  cloudMarchActiveFeatures,
  cloudMarchFeatureDefinesExt,
} from "./WebGPUCloudMarchFeatures.js";
import { cloudMarchDefines } from "./WebGPUCloudMarchRecipe.js";
import type { CloudNoiseBindings } from "./WebGPUCloudNoisePreparation.js";
import type { CloudMaterialFlowField } from "./WebGPUCloudMaterialFlow.js";
import type { CloudFrameCounters } from "./WebGPUCloudObservability.js";
import type { CloudSpatialProxyReaderOptions } from "./WebGPUCloudSpatialProxyQuery.js";
import {
  CloudSpatialProxyRootBridge,
  type CloudSpatialProxyBridgeContext,
  type CloudSpatialProxyBridgeFamily,
} from "./WebGPUCloudSpatialProxyRootBridge.js";
import { CLOUD_TEMPORAL_RESET_RESOURCE } from "./WebGPUCloudTemporalHistory.js";
import {
  resolveCloudRealization,
  type CloudRealizationOverride,
  type CloudTierPreset,
} from "./WebGPUCloudTierPresets.js";
import {
  dispatchProceduralWeatherGpu,
  shouldUseGpuSynopticWeather,
  warmProceduralWeatherGpu,
  type ProceduralWeatherGpuDispatchOptions,
  type ProceduralWeatherGpuStatus,
} from "./WebGPUProceduralWeatherMapCompute.js";

/**
 * Generates or evolves the global synoptic weather texture on GPU compute when
 * the target texture carries `STORAGE_BINDING`, keeping CPU
 * `buildProceduralWeatherMapAsync` as fallback for WebGL2/mock paths.
 */
export function tryGenerateProceduralWeatherGpu(
  device: GPUDevice,
  targetTexture: GPUTexture,
  width: number = WEATHER_TEX_W,
  height: number = WEATHER_TEX_H,
  options?: ProceduralWeatherGpuDispatchOptions,
): ProceduralWeatherGpuStatus {
  return dispatchProceduralWeatherGpu(
    device,
    targetTexture,
    width,
    height,
    options,
  );
}

export function resolveCloudTimeSeconds(
  cache: CloudCache,
  frameState: CesiumFrameState | undefined,
): number {
  const jd = frameState?.time as unknown as
    { dayNumber: number; secondsOfDay: number } | undefined;
  if (
    jd &&
    typeof jd.dayNumber === "number" &&
    typeof jd.secondsOfDay === "number"
  ) {
    const seconds = jd.dayNumber * 86400.0 + jd.secondsOfDay;
    if (cache.timeEpoch === null) {
      cache.timeEpoch = seconds;
    }
    return seconds - cache.timeEpoch;
  }
  return performance.now() / 1000.0;
}

const IBL_REVISION_UNIT_STEP = 1.0 / 256.0;
const IBL_REVISION_WIND_DIR_STEP = 1.0 / 256.0;
const IBL_REVISION_WIND_SPEED_STEP_MPS = 0.05;
const IBL_REVISION_DECK_STEP_M = 1.0;

function quantizeCloudIblInput(value: number, step: number): number {
  return Math.round(value / step) * step;
}

export function publishCloudIblCoverage(
  context: CesiumGraphicsContext,
  config: CloudVolumetricsConfig | undefined,
  frameState?: CesiumFrameState,
): void {
  const existingCache = context._cloudCache;
  if (existingCache === undefined && openCloudFrameAttempts.has(context)) {
    return;
  }
  const cache = existingCache ?? ensureCloudCache(context);
  // A skipped plan, including a second view of the same frame, has no material upload.
  if (cache.scalarWind) {
    cache.scalarWind.frame = undefined;
  }
  const deckBottom = config?.cloudLayerBottom ?? 1500.0;
  const deckTop = config?.cloudLayerTop ?? 4000.0;
  const windX = config?.cloudWindDirection?.x ?? 0.7;
  const windY = config?.cloudWindDirection?.y ?? 0.3;
  const windSpeed = config?.cloudWindSpeed ?? 15.0;
  const density = config?.cloudDensity ?? 0.3;
  const puffSize = config?.cloudPuffSize ?? 0.45;
  const pwActive = config?.cloudNoiseMorphology === "perlin-worley";
  const cloudsVisible = config?.showProceduralClouds === true;
  const contributesIbl = cloudsVisible && config?.cloudContributesIBL === true;
  const cloudTimeSeconds = cloudsVisible
    ? resolveCloudTimeSeconds(cache, frameState)
    : 0.0;
  const coverage = contributesIbl
    ? clampUnit(config?.cloudCoverage ?? 0.5)
    : 0.0;
  const densityWeight = 0.7 + 0.3 * clampUnit(density);
  const effectiveCoverage = contributesIbl
    ? clampUnit(coverage * densityWeight)
    : 0.0;

  const quantDeckBottom = quantizeCloudIblInput(
    deckBottom,
    IBL_REVISION_DECK_STEP_M,
  );
  const quantDeckTop = quantizeCloudIblInput(deckTop, IBL_REVISION_DECK_STEP_M);
  const quantWindX = quantizeCloudIblInput(windX, IBL_REVISION_WIND_DIR_STEP);
  const quantWindY = quantizeCloudIblInput(windY, IBL_REVISION_WIND_DIR_STEP);
  const quantWindSpeed = quantizeCloudIblInput(
    windSpeed,
    IBL_REVISION_WIND_SPEED_STEP_MPS,
  );
  const quantDensity = quantizeCloudIblInput(density, IBL_REVISION_UNIT_STEP);
  const quantPuffSize = quantizeCloudIblInput(puffSize, IBL_REVISION_UNIT_STEP);
  const quantCoverage = quantizeCloudIblInput(
    effectiveCoverage,
    IBL_REVISION_UNIT_STEP,
  );

  const staticStateChanged =
    cache.iblContributesIbl !== contributesIbl ||
    cache.iblPWActive !== pwActive ||
    cache.iblDeckBottom !== quantDeckBottom ||
    cache.iblDeckTop !== quantDeckTop ||
    cache.iblWindX !== quantWindX ||
    cache.iblWindY !== quantWindY ||
    cache.iblWindSpeed !== quantWindSpeed ||
    cache.iblDensity !== quantDensity ||
    cache.iblPuffSize !== quantPuffSize ||
    cache.iblCoverage !== quantCoverage;
  const advectionMeters = quantWindSpeed * cloudTimeSeconds;
  const advectionX = quantWindX * advectionMeters;
  const advectionZ = quantWindY * advectionMeters;
  const advectionDeltaX = advectionX - cache.iblRevisionAdvectionX;
  const advectionDeltaZ = advectionZ - cache.iblRevisionAdvectionZ;
  const iblNowMs =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const advectionMoved =
    contributesIbl &&
    !(
      advectionDeltaX * advectionDeltaX + advectionDeltaZ * advectionDeltaZ <
      Math.max(64.0 * 64.0, quantWindSpeed * 4.0 * (quantWindSpeed * 4.0))
    ) &&
    iblNowMs - (cache.iblLastAdvectionBumpMs ?? -1e9) >= 500.0;

  // Publish the real (snapped) march params unconditionally so a clear-flag
  // toggle never leaves a stale deck.
  cache.iblDeckBottom = quantDeckBottom;
  cache.iblDeckTop = quantDeckTop;
  cache.iblWindX = quantWindX;
  cache.iblWindY = quantWindY;
  cache.iblWindSpeed = quantWindSpeed;
  cache.iblTimeSeconds = cloudTimeSeconds;
  cache.iblDensity = quantDensity;
  cache.iblPuffSize = quantPuffSize;
  cache.iblPWActive = pwActive;
  cache.iblCoverage = quantCoverage;
  cache.iblContributesIbl = contributesIbl;

  if (staticStateChanged || advectionMoved) {
    cache.iblRevision++;
    if (contributesIbl) {
      cache.iblRevisionAdvectionX = advectionX;
      cache.iblRevisionAdvectionZ = advectionZ;
      if (advectionMoved) {
        cache.iblLastAdvectionBumpMs = iblNowMs;
      }
    } else {
      cache.iblRevisionAdvectionX = Number.NaN;
      cache.iblRevisionAdvectionZ = Number.NaN;
    }
  }
}

export function requestCloudWeatherPreparation(
  context: CesiumGraphicsContext,
  cache: CloudCache,
): void {
  const device = context._device;
  if (
    !device ||
    cache.proceduralWeatherBytes ||
    cache.proceduralWeatherPending ||
    cache.proceduralWeatherFailed
  ) {
    return;
  }
  cache.proceduralWeatherPending = true;
  const cancelled = () =>
    context._cloudCache !== cache || context._device !== device;
  const monitor = (
    context as CesiumGraphicsContext & {
      readonly asyncResources?: AsyncResourceMonitor;
    }
  ).asyncResources;
  const token = monitor?.begin({
    kind: "texture-upload",
    key: `cloud-weather:${cloudResourceGeneration(context)}`,
    label: "Procedural cloud weather preparation",
    priority: "background",
  });
  void Promise.resolve()
    .then(() =>
      buildProceduralWeatherMapAsync(WEATHER_TEX_W, WEATHER_TEX_H, cancelled),
    )
    .then(
      (bytes) => {
        if (bytes && !cancelled()) {
          cache.proceduralWeatherBytes = bytes;
        }
        if (token) {
          monitor!.resolve(token);
        }
      },
      (error: unknown) => {
        if (!cancelled()) {
          cache.proceduralWeatherFailed = true;
        }
        if (token) {
          monitor!.reject(token, error);
        }
        console.error("Procedural cloud weather preparation failed.", error);
      },
    )
    .finally(() => {
      cache.proceduralWeatherPending = false;
    });
}

const prefetchedProvidersByCache = new WeakMap<CloudCache, WeakSet<object>>();

export function maybePrefetchCloudWeatherDuringNoiseCompile(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
): void {
  if (cache.noisePreparation?.waitingForPipelines !== true) {
    return;
  }
  const density = config.cloudDensity ?? 0.3;
  const coverage = config.cloudCoverage ?? 0.5;
  if (!(density > 0.0) || !(coverage > 0.0)) {
    return;
  }
  if (shouldUseGpuSynopticWeather(config)) {
    warmProceduralWeatherGpu(context._device);
    return;
  }
  const provider = config.weatherProvider as
    | {
        getPackedPublication?: (w: number, h: number) => unknown;
        getPackedTexture?: (w: number, h: number) => unknown;
      }
    | undefined;
  if (
    provider &&
    typeof provider === "object" &&
    (typeof provider.getPackedPublication === "function" ||
      typeof provider.getPackedTexture === "function")
  ) {
    let seen = prefetchedProvidersByCache.get(cache);
    if (!seen) {
      seen = new WeakSet<object>();
      prefetchedProvidersByCache.set(cache, seen);
    }
    if (seen.has(provider)) {
      return;
    }
    seen.add(provider);
    const device = context._device;
    const generation = cloudResourceGeneration(context);
    queueMicrotask(() => {
      if (
        context._cloudCache !== cache ||
        context._device !== device ||
        cloudResourceGeneration(context) !== generation ||
        cache.noisePreparation?.waitingForPipelines !== true
      ) {
        return;
      }
      if (typeof provider.getPackedPublication === "function") {
        provider.getPackedPublication(WEATHER_TEX_W, WEATHER_TEX_H);
      } else if (typeof provider.getPackedTexture === "function") {
        provider.getPackedTexture(WEATHER_TEX_W, WEATHER_TEX_H);
      }
    });
    return;
  }
  if (config.cloudWeatherMap === true) {
    const device = context._device;
    const generation = cloudResourceGeneration(context);
    queueMicrotask(() => {
      if (
        context._cloudCache !== cache ||
        context._device !== device ||
        cloudResourceGeneration(context) !== generation ||
        cache.noisePreparation?.waitingForPipelines !== true
      ) {
        return;
      }
      requestCloudWeatherPreparation(context, cache);
    });
  }
}

export function cloudWeatherMapBound(
  cache: CloudCache,
  providerBytes: Uint8Array | null,
): boolean {
  return (
    providerBytes !== null ||
    cache.proceduralWeatherBytes !== null ||
    (cache.weatherView !== null && cache.weatherContentVersion !== -2)
  );
}

export function ensureWeatherView(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: CloudCache,
  enabled: boolean,
  providerBytes: Uint8Array | null,
  providerVersion: number,
  lease: CloudPreparationLease,
  providerPreparing = false,
  providerFlow?: CloudMaterialFlowField,
  providerContentVersion = providerVersion,
  providerVertical?: PackedWeatherVertical,
  providerPopulations?: PackedWeatherCloudLayers,
  synopticOptions?: ProceduralWeatherGpuDispatchOptions,
): GPUTextureView {
  verifyCloudMutationLease(cache, lease);
  if (!cache.weatherFallbackView) {
    const fb = device.createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      dimension: "2d",
      label: "WeatherMap Fallback (1x1 white)",
    });
    device.queue.writeTexture(
      { texture: fb },
      new Uint8Array([255, 128, 0, 128]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    cache.weatherFallbackTexture = fb;
    cache.weatherFallbackView = fb.createView({ dimension: "2d-array" });
  }
  if (!enabled) {
    return cache.weatherFallbackView;
  }
  if (
    providerBytes === null &&
    !providerPreparing &&
    synopticOptions !== undefined
  ) {
    // Only under `cloudSynopticEvolution`: the packer builds the synoptic
    // options for that switch alone. Allow runtime false -> true transitions
    // even if a CPU procedural weather texture was previously baked.
    const canTryGpuWeather =
      typeof tryGenerateProceduralWeatherGpu === "function" &&
      typeof GPUTextureUsage !== "undefined" &&
      typeof GPUTextureUsage.STORAGE_BINDING === "number" &&
      typeof (device as unknown as { createComputePipeline?: unknown })
        .createComputePipeline === "function";
    if (canTryGpuWeather) {
      // Fast GPU compute path: generate & evolve 3-layer global synoptic wind tensor
      // & weather atlas (Layer 0: coverage/genus/base/density; Layer 1: 850 hPa u/v/w/vort;
      // Layer 2: 250 hPa upper jet u/v + topHeight + cirrusOutflowApron).
      if (!cache.weatherTexture || cache.weatherTextureLayers !== 3) {
        if (cache.weatherTexture) {
          destroyCloudGpuResource(
            context,
            cache.weatherTexture,
            "Cloud weather texture",
          );
        }
        const tex = device.createTexture({
          size: {
            width: WEATHER_TEX_W,
            height: WEATHER_TEX_H,
            depthOrArrayLayers: 3,
          },
          format: "rgba8unorm",
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.STORAGE_BINDING,
          dimension: "2d",
          label: "WeatherMap",
        });
        cache.weatherTexture = tex;
        cache.weatherTextureLayers = 3;
        cache.weatherPendingEncoder = undefined;
        cache.weatherVertical = undefined;
        cache.weatherPopulations = undefined;
        cache.weatherView = tex.createView({
          dimension: "2d-array",
          baseArrayLayer: 0,
          arrayLayerCount: 3,
        });
        cache.weatherProviderVersion = -2;
        cache.weatherContentVersion = -2;
        cache.weatherProviderBytes = null;
      }
      const gpuStatus = tryGenerateProceduralWeatherGpu(
        device,
        cache.weatherTexture,
        WEATHER_TEX_W,
        WEATHER_TEX_H,
        {
          ...synopticOptions,
          needsUpload: cache.weatherContentVersion === -2,
          withComputePassTimestamps:
            synopticOptions.encoder &&
            typeof context.withComputePassTimestamps === "function"
              ? (d) => context.withComputePassTimestamps!(d)
              : undefined,
        },
      );
      if (gpuStatus === "dispatched") {
        cache.weatherPendingEncoder = synopticOptions.encoder ?? undefined;
        if (typeof synopticOptions?.frameNumber === "number") {
          cache.weatherDispatchedFrame = synopticOptions.frameNumber;
        }
        cache.weatherContentVersion =
          cache.weatherContentVersion > 0 ? cache.weatherContentVersion + 1 : 1;
        cache.weatherProviderVersion = -1;
        cache.observability.weatherLiveBytes =
          WEATHER_TEX_W * WEATHER_TEX_H * 4;
        return cache.weatherView!;
      }
      if (gpuStatus === "cached" && cache.weatherView) {
        cache.observability.weatherCacheHits++;
        cache.observability.weatherLiveBytes =
          WEATHER_TEX_W * WEATHER_TEX_H * 4;
        return cache.weatherView;
      }
      if (gpuStatus === "pending") {
        cache.observability.weatherCacheMisses++;
        return cache.weatherContentVersion > 0 && cache.weatherView
          ? cache.weatherView
          : cache.weatherFallbackView;
      }
    }
    // Unsupported compute follows the ordinary CPU publication path below.
  }
  if (
    providerBytes === null &&
    (providerPreparing || !cache.proceduralWeatherBytes)
  ) {
    if (!providerPreparing) {
      requestCloudWeatherPreparation(context, cache);
    }
    cache.observability.weatherLiveBytes = cache.weatherTexture
      ? WEATHER_TEX_W * WEATHER_TEX_H * 4 * cache.weatherTextureLayers
      : 0;
    cache.observability.weatherCacheMisses++;
    return cache.weatherContentVersion === -2
      ? cache.weatherFallbackView
      : (cache.weatherView ?? cache.weatherFallbackView);
  }
  cache.weatherPendingEncoder = undefined;
  const vertical = validPackedWeatherVertical(
    providerVertical,
    WEATHER_TEX_W,
    WEATHER_TEX_H,
  )
    ? providerVertical
    : undefined;
  const populations = validPackedWeatherCloudLayers(
    providerPopulations,
    WEATHER_TEX_W,
    WEATHER_TEX_H,
  )
    ? providerPopulations
    : undefined;
  const layers = populations ? 11 : vertical ? 2 : 1;
  if (cache.weatherTexture && cache.weatherTextureLayers !== layers) {
    destroyCloudGpuResource(
      context,
      cache.weatherTexture,
      "Cloud weather texture",
    );
    cache.weatherTexture = null;
    cache.weatherView = null;
  }
  if (!cache.weatherTexture) {
    const tex = device.createTexture({
      size: {
        width: WEATHER_TEX_W,
        height: WEATHER_TEX_H,
        depthOrArrayLayers: layers,
      },
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      dimension: "2d",
      label: "WeatherMap",
    });
    cache.weatherTexture = tex;
    cache.weatherTextureLayers = layers;
    cache.weatherVertical = undefined;
    cache.weatherPopulations = undefined;
    cache.weatherView = tex.createView({ dimension: "2d-array" });
    cache.weatherProviderVersion = -2;
    cache.weatherContentVersion = -2;
    cache.weatherProviderBytes = null;
  }
  const dst = { texture: cache.weatherTexture };
  const layout = {
    bytesPerRow: WEATHER_TEX_W * 4,
    rowsPerImage: WEATHER_TEX_H,
  };
  const size = {
    width: WEATHER_TEX_W,
    height: WEATHER_TEX_H,
    depthOrArrayLayers: 1,
  };
  const counters = cache.observability;
  const weatherBytes = WEATHER_TEX_W * WEATHER_TEX_H * 4;
  counters.weatherLiveBytes = weatherBytes * layers;
  const wantedVersion = providerBytes !== null ? providerVersion : -1;
  const wantedContentVersion =
    providerBytes !== null ? providerContentVersion : -1;
  const sameContent =
    cache.weatherContentVersion === wantedContentVersion &&
    cache.weatherProviderBytes === providerBytes &&
    cache.weatherVertical === vertical &&
    cache.weatherPopulations === populations &&
    (providerBytes === null || cache.weatherFlow === providerFlow);
  cache.weatherProviderVersion = wantedVersion;
  if (sameContent) {
    counters.weatherCacheHits++;
  } else {
    counters.weatherCacheMisses++;
    counters.weatherUploads++;
    counters.weatherUploadBytes += weatherBytes * layers;
  }

  if (providerBytes !== null) {
    if (!sameContent) {
      device.queue.writeTexture(dst, providerBytes, layout, size);
      if (vertical) {
        device.queue.writeTexture(
          { texture: cache.weatherTexture!, origin: { x: 0, y: 0, z: 1 } },
          vertical.bytes,
          layout,
          size,
        );
      }
      if (populations) {
        device.queue.writeTexture(
          { texture: cache.weatherTexture!, origin: { x: 0, y: 0, z: 2 } },
          populations.bytes,
          layout,
          { ...size, depthOrArrayLayers: 9 },
        );
      }
      const hadPriorWeather = cache.weatherContentVersion >= 0;
      cache.weatherPopulations = populations;
      cache.weatherVertical = vertical;
      cache.weatherContentVersion = providerContentVersion;
      cache.weatherProviderBytes = providerBytes;
      cache.weatherFlow = providerFlow;
      if (!hadPriorWeather) {
        cache.temporalHistoryPendingResetReasons |=
          CLOUD_TEMPORAL_RESET_RESOURCE;
      }
    }
  } else if (!sameContent) {
    device.queue.writeTexture(dst, cache.proceduralWeatherBytes!, layout, size);
    cache.weatherContentVersion = -1;
    cache.weatherVertical = undefined;
    cache.weatherPopulations = undefined;
    cache.weatherProviderBytes = null;
    cache.weatherFlow = undefined;
    cache.temporalHistoryPendingResetReasons |= CLOUD_TEMPORAL_RESET_RESOURCE;
  }
  return cache.weatherView!;
}

export function ensureCloudLutViews(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  cache: CloudCache,
  wantLut: boolean,
  lease: CloudPreparationLease,
): CloudLutViews {
  verifyCloudMutationLease(cache, lease);
  if (!cache.lutPlaceholderView) {
    const ph = device.createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      dimension: "2d",
      label: "ProceduralClouds LUT placeholder (1x1 black)",
    });
    device.queue.writeTexture(
      { texture: ph },
      new Uint8Array(8),
      { bytesPerRow: 8, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    cache.lutPlaceholderTexture = ph;
    cache.lutPlaceholderView = ph.createView();
  }
  const placeholder = cache.lutPlaceholderView;
  if (!wantLut) {
    return {
      skyView: placeholder,
      multipleScatter: placeholder,
      transmittance: placeholder,
    };
  }
  const perfMgr = (
    context as unknown as {
      performanceManager?: {
        ensureAtmosphereLUTResources?: (d: GPUDevice) => {
          skyViewView?: GPUTextureView;
          multipleScatterView?: GPUTextureView;
          transmittanceView?: GPUTextureView;
        } | null;
      };
    }
  ).performanceManager;
  if (perfMgr?.ensureAtmosphereLUTResources) {
    const res = perfMgr.ensureAtmosphereLUTResources(device);
    if (
      res &&
      res.skyViewView &&
      res.multipleScatterView &&
      res.transmittanceView
    ) {
      return {
        skyView: res.skyViewView,
        multipleScatter: res.multipleScatterView,
        transmittance: res.transmittanceView,
      };
    }
  }
  return {
    skyView: placeholder,
    multipleScatter: placeholder,
    transmittance: placeholder,
  };
}

export function publishCloudRealization(
  data: Float32Array,
  counters: CloudFrameCounters,
  preset: CloudTierPreset,
  override: CloudRealizationOverride | null | undefined,
  bakedNoiseResident: boolean,
  asked: CloudTierPreset = preset,
): void {
  counters.requestedPrimarySteps = asked.primarySteps;
  counters.requestedLightSteps = asked.lightSteps;
  counters.requestedQualityFlags = data[74];
  //>>includeStart('debug', pragmas.debug);
  if (override !== undefined && override !== null) {
    const realization = resolveCloudRealization(
      preset,
      data[74],
      override,
      bakedNoiseResident,
      asked,
    );
    counters.requestedPrimarySteps = realization.requestedPrimarySteps;
    counters.requestedLightSteps = realization.requestedLightSteps;
    counters.requestedQualityFlags = realization.requestedQualityFlags;
    data[74] = realization.qualityFlags;
  }
  //>>includeEnd('debug');
  counters.qualityFlags = data[74];
}

type SpatialBridgePrepareOptions = Parameters<
  CloudSpatialProxyRootBridge["prepare"]
>[0];

export function prepareCloudSpatialRootBridgeFrame(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  frameState: CesiumFrameState,
  attempt: { view?: object | null },
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  lease: CloudPreparationLease,
  spatialRequested: boolean,
  spatialOptions: CloudSpatialProxyReaderOptions,
  proceduralCloudsSource: string,
  marchPipeline: GPURenderPipeline | null,
  marchFormat: GPUTextureFormat,
  data: Float32Array,
  cloudWindX: number,
  cloudWindY: number,
  originWindSpeed: number,
  cloudTimeSeconds: number,
  publication:
    | { current: NonNullable<SpatialBridgePrepareOptions["publication"]> }
    | null
    | undefined,
  weatherView: GPUTextureView,
  weatherProvider: CloudVolumetricsConfig["weatherProvider"],
  providerVersion: unknown,
  noise: CloudNoiseBindings,
  nonColorBindings: SpatialBridgePrepareOptions["bindings"],
): CloudSpatialProxyBridgeFamily | null {
  if (
    !spatialRequested ||
    !isViewFeatureResourcesCurrent(attempt.view, context) ||
    cache.reconstructionEnabled ||
    config.cloudReusePrimaryIntegral === true ||
    typeof context.enqueueAfterCommandEncoderSubmit !== "function" ||
    typeof context.scheduleCloudResourceDestroy !== "function"
  ) {
    if (spatialRequested) {
      cache.spatialRootBridge?.cancel();
    }
    return null;
  }
  cache.spatialRootBridge ??= new CloudSpatialProxyRootBridge(
    context as CloudSpatialProxyBridgeContext,
    (resource, destroyed, failed) => {
      context.scheduleCloudResourceDestroy!(resource, (success) => {
        if (success) {
          destroyed();
        } else {
          failed?.();
        }
      });
    },
  );
  const requestedFeatures = cloudMarchActiveFeatures(cache);
  const material = cache.typedWeather!.materials;
  const sourceGeneration = lease.resourceGeneration;
  const sourceNoise = cache.noise;
  const sourceNoiseOwner = cache.noisePreparation;
  const sourceTypedOwner = cache.typedWeather;
  const sourceMaterialBuffer = cache.typedWeather!.buffer;
  const sourceMaterialGeneration = material.generation;
  const sourceHi = cache.selectedMarchDefinesHi;
  const sourceExt = cache.selectedMarchDefinesExt;
  const family = cache.spatialRootBridge.prepare({
    device,
    resourceGeneration: lease.resourceGeneration,
    frameNumber: frameState.frameNumber,
    scope: context,
    viewKey: attempt.view!,
    config: spatialOptions,
    source: proceduralCloudsSource,
    selectedPipeline: marchPipeline,
    selectedDefinesHi: cache.selectedMarchDefinesHi,
    selectedDefinesExt: cache.selectedMarchDefinesExt,
    requestedDefinesHi: cloudMarchDefines(
      data,
      requestedFeatures,
      cache.geographicWindRequested,
      0,
    ),
    requestedDefinesExt: cloudMarchFeatureDefinesExt(requestedFeatures),
    preview: cache.usingStartupPreview,
    detailedLayoutEntries: cloudMainBindGroupLayoutEntries(),
    data,
    wind: [
      cloudWindX * originWindSpeed * cloudTimeSeconds,
      0,
      cloudWindY * originWindSpeed * cloudTimeSeconds,
    ],
    publication: publication?.current ?? null,
    weatherView,
    weatherSampler: cache.weatherSampler!,
    noiseOwner: cache.noisePreparation,
    noise: cache.noise,
    perlinWorley: noise.shapeView === cache.noise?.shapePWSampleView,
    shapeView: noise.shapeView,
    detailView: noise.detailView,
    noiseSampler: noise.sampler,
    typedRequested: config.cloudWeatherMaterials === true,
    materialActive: cache.weatherMaterialsRequested,
    materialCoherent:
      !cache.weatherMaterialsRequested ||
      (!material.hasOpticalColumns &&
        material.renderCurrent === publication?.current &&
        material.renderPrevious === undefined),
    materialBuffer: cache.weatherMaterialsRequested
      ? cache.typedWeather!.buffer!
      : undefined,
    bindings: nonColorBindings,
    state: {
      main: {
        targets: [{ format: marchFormat }],
        primitive: { topology: "triangle-list" },
      },
      mask: {
        targets: [{ format: "r8unorm" }],
        primitive: { topology: "triangle-list" },
      },
    },
    sourceCurrent: () =>
      context._cloudCache === cache &&
      context._device === device &&
      cloudResourceGeneration(context) === sourceGeneration &&
      cache.noise === sourceNoise &&
      cache.noisePreparation === sourceNoiseOwner &&
      cache.weatherView === weatherView &&
      cache.weatherProviderBytes === publication?.current.bytes &&
      config.weatherProvider === weatherProvider &&
      weatherProvider?.version === providerVersion &&
      cache.typedWeather === sourceTypedOwner &&
      sourceTypedOwner!.buffer === sourceMaterialBuffer &&
      material.generation === sourceMaterialGeneration &&
      !material.hasOpticalColumns &&
      cache.selectedMarchDefinesHi === sourceHi &&
      cache.selectedMarchDefinesExt === sourceExt &&
      (spatialOptions.cloudSpatialHlod === true ||
        spatialOptions.cloudSpatialImpostor === true),
    encoderCurrent: (value) =>
      isViewFeatureResourcesCurrent(attempt.view, context) &&
      lease.usable &&
      !lease.terminal &&
      lease.cache === cache &&
      context._cloudCache === cache &&
      context._device === device &&
      cloudResourceGeneration(context) === lease.resourceGeneration &&
      lease.pendingEncoders.has(value) &&
      currentCloudEncoder(context) === value,
  });
  if (cache.spatialRootBridge.needsFrame) {
    frameState.afterRender?.push(() => true);
  }
  return family;
}

export function prefetchCloudManagedWeatherIfEligible(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
): void {
  if (
    config.prefetchManagedWeather &&
    config.cloudWeatherMap === true &&
    Math.fround(config.cloudDensity ?? 0.3) > 0 &&
    Math.fround(1 - cloudEffectiveCoverage((config.cloudCoverage ?? 0.5) * 2)) <
      1
  ) {
    const generation = cloudResourceGeneration(context);
    config.prefetchManagedWeather(
      WEATHER_TEX_W,
      WEATHER_TEX_H,
      () =>
        context._cloudCache === cache &&
        context._device === device &&
        cloudResourceGeneration(context) === generation,
    );
  }
}

export function createManagedCloudWeatherCurrentCheck(
  cache: CloudCache,
  attemptView: object | null,
  progressiveStartup: boolean,
  packed: PackedCloudUniformState,
): (() => boolean) | undefined {
  const weatherPublication = packed.publication;
  const weatherProviderRef = packed.weatherProvider;
  if (
    !progressiveStartup ||
    !attemptView ||
    (cache.startupPreviewDrawn && !cache.usingStartupPreview)
  ) {
    return undefined;
  }
  return () => {
    if (!weatherProviderRef) {
      return (
        !packed.weatherEnabled ||
        (packed.weatherMapApplied && packed.weatherView === cache.weatherView)
      );
    }
    const clock = weatherProviderRef as typeof weatherProviderRef & {
      getTimeMode?: () => string | null;
      readonly currentScenePublication?: typeof weatherPublication;
    };
    return (
      !!packed.providerBytes &&
      packed.weatherMapApplied &&
      packed.weatherView === cache.weatherView &&
      cache.weatherProviderBytes === packed.providerBytes &&
      weatherProviderRef.version === packed.providerVersion &&
      weatherProviderRef.isPreparing !== true &&
      !weatherProviderRef.lastError &&
      (clock.getTimeMode?.() !== "scene" ||
        (!!weatherPublication &&
          clock.currentScenePublication === weatherPublication))
    );
  };
}
