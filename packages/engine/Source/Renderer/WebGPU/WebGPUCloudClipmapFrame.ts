/**
 * The cloud toroidal clipmap's per-frame work for the procedural cloud
 * renderer: allocation on request, storm-stamp publication and the clipmap
 * update dispatch.
 *
 * The clipmap atlas, its occupancy and scratch textures, the storm stamp and
 * extinction buffers and the orographic field exist only while a config sets
 * `cloudToroidalClipmap: true`. Without it nothing here allocates, dispatches
 * or publishes, and the march compiles without `CLOUD_TOROIDAL_CLIPMAP`
 * (`cache.marchOptionDefinesExt2` carries the bit only while it is active).
 *
 * @private
 */
import type { CloudStormRegistry } from "../../Scene/CloudStormRegistry.js";
import type { CloudCache } from "./WebGPUCloudCacheTypes.js";
import type { CloudNoiseBindings } from "./WebGPUCloudNoisePreparation.js";
import { packAndUploadCloudStormStamps } from "./WebGPUCloudStormStamps.js";
import { WebGPUCloudToroidalClipmap } from "./WebGPUCloudToroidalClipmap.js";
import { markHeavyCloudComputeFrame } from "./WebGPUFastClockBudget.js";
import { publishActiveCloudStormRegistry } from "./WebGPUOceanWeatherCoupling.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";

/** Whether a cloud config asks for the toroidal clipmap. */
export function cloudToroidalClipmapRequested(
  config: CloudVolumetricsConfig,
): boolean {
  return (
    (config as CloudVolumetricsConfig & { cloudToroidalClipmap?: boolean })
      .cloudToroidalClipmap === true
  );
}

/**
 * Records whether this frame asked for the clipmap and creates it the first
 * time it is asked for. A clipmap already created stays resident until the
 * cloud cache is destroyed; while the request is off it is neither updated nor
 * bound.
 */
export function syncCloudToroidalClipmap(
  device: GPUDevice,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
): void {
  const requested = cloudToroidalClipmapRequested(config);
  cache.toroidalClipmapRequested = requested;
  if (
    requested &&
    !cache.toroidalClipmap &&
    typeof device.createTexture === "function" &&
    typeof device.createBindGroup === "function" &&
    typeof device.createSampler === "function"
  ) {
    cache.toroidalClipmap = new WebGPUCloudToroidalClipmap(device);
  }
  const bit = ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP;
  cache.marchOptionDefinesExt2 =
    ((cache.marchOptionDefinesExt2 ?? 0) & ~bit) |
    (cloudToroidalClipmapActive(cache) ? bit : 0);
}

/** Whether the clipmap is requested this frame and resident. */
export function cloudToroidalClipmapActive(cache: CloudCache): boolean {
  return (
    cache.toroidalClipmapRequested === true &&
    cache.toroidalClipmap?.isReady === true
  );
}

/** The packed frame values the clipmap update reads. */
export interface CloudClipmapFramePacked {
  readonly weatherView: GPUTextureView;
  readonly originWindSpeed: number;
  readonly cloudWindX: number;
  readonly cloudWindY: number;
  readonly cloudTimeSeconds: number;
}

/**
 * Publishes the storm registry, packs the storm stamps and encodes the clipmap
 * update for this frame. Does nothing unless {@link cloudToroidalClipmapActive}.
 */
export function updateCloudToroidalClipmapFrame(
  context: CesiumGraphicsContext,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  noise: CloudNoiseBindings,
  packed: CloudClipmapFramePacked,
): void {
  const clipmap = cache.toroidalClipmap;
  if (!clipmap || !cloudToroidalClipmapActive(cache)) {
    return;
  }
  const { weatherView, originWindSpeed, cloudWindX, cloudWindY } = packed;
  const data = cache.uniformData;
  const cloudTimeSeconds = packed.cloudTimeSeconds;
  const cam = frameState.camera?.positionWC;
  const camH = frameState.camera?.positionCartographic?.height ?? 0;
  const layerBottomM = config.cloudLayerBottom ?? 1500.0;
  const layerTopM = config.cloudLayerTop ?? 4000.0;
  const cov = config.cloudCoverage ?? 0.5;
  const cfgExtra = config as unknown as Record<string, unknown>;
  const stormRegistry = cfgExtra.cloudStorms as CloudStormRegistry | undefined;
  publishActiveCloudStormRegistry(context, stormRegistry, cloudTimeSeconds);
  const stormSummary = packAndUploadCloudStormStamps(
    context,
    clipmap,
    stormRegistry,
    cam?.x ?? 0,
    cam?.y ?? 0,
    cam?.z ?? 0,
    cloudTimeSeconds,
  );
  clipmap.setActiveStormCount(
    stormSummary.activeCount,
    stormSummary.maxStormTopM,
    stormSummary.minStormBaseM,
  );
  const autoCirrusCov =
    cov <= 0.05 || layerBottomM >= 7000.0
      ? 0.0
      : Math.min(0.42, Math.max(0.16, cov * 0.48));
  clipmap.update(context, encoder, {
    cameraX: cam?.x ?? 0,
    cameraY: cam?.y ?? 0,
    cameraZ: cam?.z ?? 0,
    cameraHeightM: camH,
    coverage: cov,
    windSpeed: originWindSpeed,
    windDirX: cloudWindX,
    windDirY: cloudWindY,
    timeSeconds: cloudTimeSeconds,
    weatherMapEnabled: data[64] > 0.5,
    weatherStrength: data[65] > 0 ? data[65] : 1.0,
    weatherContentVersion: cache.weatherContentVersion,
    layerBottomM,
    layerTopM,
    multiDeck: (config as Record<string, unknown>).cloudMultiDeck === true,
    cirrusCoverage:
      (cfgExtra.cloudCirrusCoverage as number | undefined) ?? autoCirrusCov,
    cirrusDensity: (cfgExtra.cloudCirrusDensity as number | undefined) ?? 0.55,
    cirrusBottomM: (cfgExtra.cloudCirrusBottom as number | undefined) ?? 8500.0,
    cirrusTopM: (cfgExtra.cloudCirrusTop as number | undefined) ?? 13500.0,
    weatherView,
    weatherSampler: cache.weatherSampler!,
    shapeView: noise.shapeView,
    noiseSampler: noise.sampler,
    sunDirX: data[36],
    sunDirY: data[37],
    sunDirZ: data[38],
    stormRegistry,
    globeHeightSource: (
      frameState.atmosphericConditions as unknown as {
        _globe?: { getHeight?: (c: never) => number | undefined };
      }
    )?._globe,
    maxConvectiveTopM: data[64] > 0.5 ? Math.max(layerTopM, 12500.0) : 0.0,
    deferRollingStripe:
      typeof frameState.frameNumber === "number" &&
      cache.weatherDispatchedFrame === frameState.frameNumber,
  });
  if (
    typeof frameState.frameNumber === "number" &&
    cache.weatherDispatchedFrame === frameState.frameNumber
  ) {
    markHeavyCloudComputeFrame(context, frameState.frameNumber, "weather");
  }
}
