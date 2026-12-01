/// <reference types="@webgpu/types" />
import {
  validPackedWeatherCloudLayers,
  type PackedWeatherCloudLayers,
} from "../../Scene/Weather/WeatherCloudLayers.js";
import {
  validPackedWeatherVertical,
  type PackedWeatherVertical,
} from "../../Scene/Weather/WeatherVerticalField.js";
import type { CloudMaterialFlowField } from "./WebGPUCloudMaterialFlow.js";
import type { CloudFrameCounters } from "./WebGPUCloudObservability.js";
import {
  resolveCloudRealization,
  type CloudRealizationOverride,
  type CloudTierPreset,
} from "./WebGPUCloudTierPresets.js";
import { CLOUD_TEMPORAL_RESET_RESOURCE } from "./WebGPUCloudTemporalHistory.js";
// The default global weather map. Shared with the real-data packer so both
// producers write the one dateline- and pole-safe equirectangular convention
// defined in `Scene/Weather/WeatherMapSeam.ts`.
import { buildProceduralWeatherMapAsync } from "../../Scene/Weather/ProceduralWeatherMap.js";
import { ensureCloudCache } from "./WebGPUCloudBindGroupFactory.js";
import {
  type CloudCache,
  type CloudLutViews,
  type CloudPreparationLease,
  WEATHER_TEX_H,
  WEATHER_TEX_W,
  cloudResourceGeneration,
  openCloudFrameAttempts,
} from "./WebGPUCloudCacheTypes.js";
import {
  destroyCloudGpuResource,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";

/**
 * Resolve scene-clock seconds relative to this context's first cloud frame.
 * The subtraction happens in CPU f64 before any f32 uniform store, keeping wind
 * advection stable while ensuring the visible and IBL cloud consumers share the
 * same time coordinate.
 */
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

// Debounce grid for the environment-cube refill. The env-cube cloud march is
// expensive — a full cube fill, an image-based-lighting prefilter and an SH-L2
// projection — and `publishCloudIblCoverage` runs every frame, edge-triggering
// that refill through `iblRevision`. Comparing the raw continuous inputs with
// `!==` would bump the revision on any float wobble, so an application animating
// coverage, density or wind refills the whole cube every frame. Each continuous
// input is therefore snapped to a per-input quantization grid and the snapped
// values are compared: sub-step jitter is inert, while a genuine drift still
// crosses a grid boundary and refills, which a per-frame delta test would miss
// because snapping accumulates. Discrete inputs — the enable flags, the
// Perlin-Worley morphology switch, a tier change that moves a parameter past its
// step — bump immediately. The snapped values are also what the manager binds:
// the deviation from the exact input is at most half a step, which the
// low-resolution prefilter and SH projection cannot resolve.
const IBL_REVISION_UNIT_STEP = 1.0 / 256.0; // coverage / density / puff (∈ [0,1])

const IBL_REVISION_WIND_DIR_STEP = 1.0 / 256.0; // wind-direction components

const IBL_REVISION_WIND_SPEED_STEP_MPS = 0.05; // wind speed (m/s)

const IBL_REVISION_DECK_STEP_M = 1.0; // deck bottom / top altitude (m)

function quantizeCloudIblInput(value: number, step: number): number {
  return Math.round(value / step) * step;
}

function clampUnit(v: number): number {
  if (v < 0.0) {
    return 0.0;
  }
  if (v > 1.0) {
    return 1.0;
  }
  return v;
}

/**
 * Publishes the effective cloud coverage the dynamic environment map's sky fill
 * uses to darken and flatten its radiance. Called every frame from the
 * environmental-effects dispatch rather than from the cullable raymarch, so
 * turning `showProceduralClouds` or `cloudContributesIBL` off resets the
 * published coverage to 0 on that frame and the fill's overcast blend is
 * skipped.
 *
 * The coverage is a coarse global scalar: cloud coverage modulated by a mild
 * density term, since a thin high-coverage haze dims and flattens less than a
 * dense deck. It is not a per-face raymarch. It is 0 unless both
 * `showProceduralClouds` and `cloudContributesIBL` are true.
 *
 * Also publishes deck altitude, wind direction and speed, density and the
 * Perlin-Worley-shape state onto the cloud cache, so the environment map
 * manager's per-face march reads live cloud customization; `scene.globe` is in
 * scope here and is not a `FrameState` field. Those fields are inert while
 * reflections are off, because the manager gates its march on
 * `cloudsInReflections` and a coverage above 0, and they always reflect the
 * current globe so a customization reaches the reflected deck on the same frame
 * it reaches the visible one.
 */
export function publishCloudIblCoverage(
  context: CesiumGraphicsContext,
  config: CloudVolumetricsConfig | undefined,
  frameState?: CesiumFrameState,
): void {
  const existingCache = context._cloudCache;
  // IBL publication is scalar-only. While a prepared frame owns the cache,
  // keep that publication available without entering device replacement or
  // any other GPU-resource mutator.
  // A scalar publication must never create or rebuild GPU resources while an
  // older attempt is open. Normally an attempt already owns a cache, but the
  // cache-less recovery edge is intentionally inert instead of becoming an
  // interlock bypass.
  if (existingCache === undefined && openCloudFrameAttempts.has(context)) {
    return;
  }
  const cache = existingCache ?? ensureCloudCache(context);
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
  // Do not establish the scene-time epoch while clouds are disabled. The first
  // visible cloud frame remains time zero, matching the documented contract.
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

  // Snap the continuous inputs to their per-input debounce grid. The snapped
  // values are both what is published and what is compared, so sub-step jitter
  // neither bumps `iblRevision` nor perturbs the bound reflection, while a
  // genuine drift crosses a grid step and refills.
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

  // Bump the revision immediately for a discrete change — the enable flag, which
  // is compared exactly so a toggle refreshes even below the coverage step, and
  // the base-shape morphology — and for any continuous input whose snapped value
  // crossed a grid step. Pure wind advection is debounced separately below: it
  // displaces the field without changing any of these snapped appearance inputs,
  // so a fixed-sun scene still re-darkens reflected clouds as they drift.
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
  // Advection uses the snapped wind (the same values the manager binds) so the
  // 64 m displacement debounce tracks the reflected field's actual motion.
  const advectionMeters = quantWindSpeed * cloudTimeSeconds;
  const advectionX = quantWindX * advectionMeters;
  const advectionZ = quantWindY * advectionMeters;
  const advectionDeltaX = advectionX - cache.iblRevisionAdvectionX;
  const advectionDeltaZ = advectionZ - cache.iblRevisionAdvectionZ;
  const advectionMoved =
    contributesIbl &&
    !(
      advectionDeltaX * advectionDeltaX + advectionDeltaZ * advectionDeltaZ <
      64.0 * 64.0
    );

  // Item 3-C — publish the real (snapped) march params unconditionally (so a
  // clear-flag toggle never leaves a stale deck). These match the constructor
  // defaults, which already lie on their grids.
  cache.iblDeckBottom = quantDeckBottom;
  cache.iblDeckTop = quantDeckTop;
  cache.iblWindX = quantWindX;
  cache.iblWindY = quantWindY;
  cache.iblWindSpeed = quantWindSpeed;
  cache.iblTimeSeconds = cloudTimeSeconds;
  cache.iblDensity = quantDensity;
  cache.iblPuffSize = quantPuffSize;
  // Mirror the visible renderer's Perlin-Worley selection so the reflection
  // march binds the same base shape view the visible deck samples.
  cache.iblPWActive = pwActive;
  cache.iblCoverage = quantCoverage;
  cache.iblContributesIbl = contributesIbl;

  if (staticStateChanged || advectionMoved) {
    cache.iblRevision++;
    if (contributesIbl) {
      cache.iblRevisionAdvectionX = advectionX;
      cache.iblRevisionAdvectionZ = advectionZ;
    } else {
      // Re-enabling must establish a fresh advection baseline and refill.
      cache.iblRevisionAdvectionX = Number.NaN;
      cache.iblRevisionAdvectionZ = Number.NaN;
    }
  }
}

// Returns the weather texture view to bind this frame, building the procedural
// map once when enabled and a 1×1 white fallback otherwise, so the bind group
// always has a valid 2d-array texture at binding 4. The default global map lives
// in `Scene/Weather/ProceduralWeatherMap.ts` so that it and the real-data packer
// share one seam and pole convention.
function requestCloudWeatherPreparation(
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
      readonly asyncResources?: import("./AsyncResourceMonitor.js").AsyncResourceMonitor;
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

/**
 * Whether an enabled frame binds a real weather map rather than the 1x1
 * fallback: provider or prepared procedural bytes upload one this frame, or an
 * earlier map is still bound. `ensureWeatherView` returns the fallback for an
 * enabled frame exactly when this is false, which is what float 64 must
 * follow, because the fallback is no weather data at all.
 */
export function cloudWeatherMapBound(
  cache: CloudCache,
  providerBytes: Uint8Array | null,
): boolean {
  return (
    providerBytes !== null ||
    cache.proceduralWeatherBytes !== null ||
    cache.weatherView !== null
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
    (providerPreparing || !cache.proceduralWeatherBytes)
  ) {
    if (!providerPreparing) {
      requestCloudWeatherPreparation(context, cache);
    }
    cache.observability.weatherLiveBytes = cache.weatherTexture
      ? WEATHER_TEX_W * WEATHER_TEX_H * 4 * cache.weatherTextureLayers
      : 0;
    cache.observability.weatherCacheMisses++;
    return cache.weatherView ?? cache.weatherFallbackView;
  }
  // Allocate the WEATHER_TEX_W x WEATHER_TEX_H weather texture once. Name the
  // constants here, never their current numeric values: the grid is expected to
  // rise to the native GMGSI resolution, and a spelled-out size would silently
  // become a lie on that day.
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
    cache.weatherProviderVersion = -2; // nothing uploaded yet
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
  // Content identity survives timeline replay; publication versions still notify
  // observers without invalidating unchanged fields. Byte and flow identities
  // also protect legacy providers with independent version counters.
  //
  // A cache hit is a frame on which the resident version already matched the
  // requested one, so no upload was encoded; a miss is a frame that had to
  // re-upload. `weatherLiveBytes` describes the resident texture and therefore
  // survives the per-frame counter reset.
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
      cache.weatherPopulations = populations;
      cache.weatherVertical = vertical;
      cache.weatherContentVersion = providerContentVersion;
      cache.weatherProviderBytes = providerBytes;
      cache.weatherFlow = providerFlow;
      cache.temporalHistoryPendingResetReasons |= CLOUD_TEMPORAL_RESET_RESOURCE;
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
    // A 1×1 black rgba16float, which is eight zero bytes. Black means no
    // radiance, which is also the unbaked-LUT sentinel, so binding the
    // placeholder is safe even with a mode bit set: the shader's luminance test
    // fails and the analytic branch runs.
    const ph = device.createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      dimension: "2d",
      label: "ProceduralClouds LUT placeholder (1x1 black)",
    });
    device.queue.writeTexture(
      { texture: ph },
      new Uint8Array(8), // 4 channels × f16(0.0)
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
  // Resolve the real LUT views from the performance manager (same accessor the
  // sky / fog / globe-fog batches use; allocate-only — the textures stay all-zero
  // until SkyAtmosphere dispatches the bake, which the WGSL luminance gate handles).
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
  // No LUT resources (non-compute device, or not allocated yet) — placeholders.
  return {
    skyView: placeholder,
    multipleScatter: placeholder,
    transmittance: placeholder,
  };
}

/**
 * Publishes what this frame was asked to march beside what it marched, and in
 * debug builds applies the realization override's flag half. Called once per
 * execute, after every fold into float 74, because the override must be that
 * word's last writer: clearing one bit then leaves every other bit as the frame
 * assembled it. Without an override the ask is what the dials resolved before
 * the march budget.
 *
 * @param data The packed uniform floats, float 74 fully folded.
 * @param counters This execute's counter record.
 * @param preset The resolved preset, step override and march budget applied.
 * @param override The debug realization override, if one is set.
 * @param bakedNoiseResident Whether the baked noise volumes are resident.
 * @param asked The preset before the march budget; `preset` when omitted.
 */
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
  // The shader ANDs bit 13 with bit 0, so clearing bit 0 alone also leaves the
  // planet domain inert while bit 13 still reads set; and bit 12 also gates the
  // planet domain's per-ray phase increments, so clearing it changes how that
  // domain's coordinate is formed as well as the precision.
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
