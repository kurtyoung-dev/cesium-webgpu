/// <reference types="@webgpu/types" />
import { eclipseCloudDirectionalFraction } from "../../Scene/EclipseCloudResponse.js";
import { markHeavyCloudComputeFrame } from "./WebGPUFastClockBudget.js";
import { packAndUploadCloudStormStamps } from "./WebGPUCloudStormStamps.js";
import { publishActiveCloudStormRegistry } from "./WebGPUOceanWeatherCoupling.js";
import type { CloudStormRegistry } from "../../Scene/CloudStormRegistry.js";
import {
  cloudResourceGeneration,
  currentCloudEncoder,
  type CloudCache,
  type CloudNonColorBindings,
  type CloudFrameAttempt,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import {
  enrollCloudPreparationEncoder,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";
import type { PackedCloudUniformState } from "./WebGPUCloudFrameUniformPacker.js";
import type { CloudNoiseBindings } from "./WebGPUCloudNoisePreparation.js";
import { encodeCloudShadowPasses } from "./WebGPUCloudShadowDispatch.js";

/** Update the columns and storm data shared by the sun and camera rays. */
export function updateCloudColumns(
  context: CesiumGraphicsContext,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  attempt: CloudFrameAttempt,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  packed: PackedCloudUniformState,
  noise: CloudNoiseBindings,
): void {
  const data = cache.uniformData;
  const {
    cloudTimeSeconds,
    originWindSpeed,
    cloudWindX,
    cloudWindY,
    weatherView,
  } = packed;
  cache.shadowStrength = eclipseCloudDirectionalFraction(frameState);
  if (
    cache.toroidalClipmapRequested === true &&
    cache.toroidalClipmap?.isReady
  ) {
    const cam = frameState.camera?.positionWC;
    const camH = frameState.camera?.positionCartographic?.height ?? 0;
    const layerBottomM = config.cloudLayerBottom ?? 1500.0;
    const layerTopM = config.cloudLayerTop ?? 4000.0;
    const cov = config.cloudCoverage ?? 0.5;
    const cfgExtra = config as unknown as Record<string, unknown>;
    const stormRegistry = cfgExtra.cloudStorms as
      CloudStormRegistry | undefined;
    publishActiveCloudStormRegistry(context, stormRegistry, cloudTimeSeconds);
    const stormSummary = packAndUploadCloudStormStamps(
      context,
      cache.toroidalClipmap,
      stormRegistry,
      cam?.x ?? 0,
      cam?.y ?? 0,
      cam?.z ?? 0,
      cloudTimeSeconds,
    );
    cache.toroidalClipmap.setActiveStormCount(
      stormSummary.activeCount,
      stormSummary.maxStormTopM,
      stormSummary.minStormBaseM,
    );
    const autoCirrusCov =
      cov <= 0.05 || layerBottomM >= 7000.0
        ? 0.0
        : Math.min(0.42, Math.max(0.16, cov * 0.48));
    cache.toroidalClipmap.update(context, encoder, {
      view: attempt.view,
      frameNumber: attempt.frameNumber,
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
      weatherStrength: data[65],
      weatherContentVersion: cache.weatherContentVersion,
      layerBottomM,
      layerTopM,
      multiDeck: (config as Record<string, unknown>).cloudMultiDeck === true,
      cirrusCoverage:
        (cfgExtra.cloudCirrusCoverage as number | undefined) ?? autoCirrusCov,
      cirrusDensity:
        (cfgExtra.cloudCirrusDensity as number | undefined) ?? 0.55,
      cirrusBottomM:
        (cfgExtra.cloudCirrusBottom as number | undefined) ?? 8500.0,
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
      // Inverse projection Y scale and the cloud render height. Use one
      // reference plane so lighting and the vertical shell agree per frame.
      cloudPixelWidthM:
        (2 *
          Math.abs(data[5]) *
          (cache.orthographicFrustumActive
            ? 1
            : Math.max(0, camH - layerTopM))) /
        Math.max(1, data[61]),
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
}

/** Record the existing producer once. The late path remains available to non-globe views. */
export function prepareGlobeShadow(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  frameState: CesiumFrameState,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  lease: CloudPreparationLease,
  weatherView: GPUTextureView,
  noise: CloudNoiseBindings,
  materialFlowBuffer: GPUBuffer,
  bindings: CloudNonColorBindings,
): void {
  encodeCloudShadowPasses(
    context,
    device,
    encoder,
    frameState,
    cache,
    config,
    lease,
    weatherView,
    noise,
    materialFlowBuffer,
    bindings,
  );
  lease.shadowPrepared = true;
}

/** Resume on another encoder only after the producer has really been submitted. */
export function resumeCloudMask(
  lease: CloudPreparationLease,
  frameState: CesiumFrameState,
): GPUCommandEncoder | null {
  const { context, attempt, cache, producerEncoder } = lease;
  const encoder = currentCloudEncoder(context);
  if (
    !encoder ||
    !lease.usable ||
    lease.terminal ||
    !lease.lateVisibleFutureOpen ||
    !cache ||
    cache.openPreparationLease !== lease ||
    attempt.shadowViewReleased ||
    context._device !== lease.device ||
    frameState.frameNumber !== attempt.frameNumber ||
    (frameState as CesiumFrameState & { view?: object }).view !==
      attempt.view ||
    cloudResourceGeneration(context) !== lease.resourceGeneration
  ) {
    return null;
  }
  if (encoder !== producerEncoder) {
    if (
      !lease.submittedEncoders.has(producerEncoder) ||
      lease.abandonedEncoders.has(producerEncoder) ||
      !enrollCloudPreparationEncoder(lease, encoder)
    ) {
      return null;
    }
  } else if (!lease.pendingEncoders.has(encoder)) {
    return null;
  }
  verifyCloudMutationLease(cache, lease);
  return encoder;
}
