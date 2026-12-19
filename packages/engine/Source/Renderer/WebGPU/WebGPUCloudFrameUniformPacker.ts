/// <reference types="@webgpu/types" />
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";
import { EncodedCartesian3 } from "@cesium/core";
import {
  lunarLightStrength,
  moonHorizonVisibility,
} from "./WebGPULunarLighting.js";
import CloudType from "../../Scene/CloudType.js";
import CloudTypeProfile from "../../Scene/CloudTypeProfile.js";
import {
  applyEclipseCloudDimming,
  resolveEclipseCloudFactor,
} from "../../Scene/EclipseCloudResponse.js";
import SceneMode from "../../Scene/SceneMode.js";
import {
  resolveCloudWeatherTransition,
  type CloudWeatherTransition as CloudWeatherTransitionState,
} from "../../Scene/Weather/CloudWeatherTransition.js";
import { validPackedWeatherCloudLayers } from "../../Scene/Weather/WeatherCloudLayers.js";
import { validPackedWeatherVertical } from "../../Scene/Weather/WeatherVerticalField.js";
import {
  readPublishedAtmosphereParams,
  writeCloudAirLightUniforms,
  type CloudAirLightConditions,
} from "./WebGPUCloudAirLight.js";
import {
  CLOUD_UNIFORM_FLOATS,
  WEATHER_TEX_H,
  WEATHER_TEX_W,
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
  scratchEncodedCamera,
  type CloudCache,
  type CloudFrameOutcome,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import {
  CLOUD_DENSITY_ORIGIN_PHASE_FLOATS,
  CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS,
  writeCloudDensityAdvectedOriginPhases,
  writeCloudMorphologyOriginHighLow,
} from "./WebGPUCloudDensityDomain.js";
import {
  finishNegativeCloudFrameAttempt,
  releaseCloudAttachmentResources,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";
import { publishPackedCloudWind } from "./WebGPUCloudCheckerboard.js";
import type { CloudMaterialFlowField } from "./WebGPUCloudMaterialFlow.js";
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import { cloudRealizedPreviewSourceOff } from "./WebGPUCloudRealizedPreview.js";
import {
  cloudWeatherMapBound,
  ensureWeatherView,
  publishCloudRealization,
  resolveCloudTimeSeconds,
} from "./WebGPUCloudRegionalAndWeatherTextures.js";
import { shouldUseGpuSynopticWeather } from "./WebGPUProceduralWeatherMapCompute.js";
import { resolveSynopticUtcMs } from "../../Scene/Weather/SynopticFrontParameters.js";
import {
  ensureHalfResResources,
  ensureTemporalResources,
  markCloudTemporalInactive,
} from "./WebGPUCloudTemporalAndAttachments.js";
import { CLOUD_TEMPORAL_RESET_RESOURCE } from "./WebGPUCloudTemporalHistory.js";
import {
  CLOUD_QF_AERIAL_LUT,
  CLOUD_QF_AMBIENT_LUT,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_PLANET_DENSITY,
  applyCloudMarchBudget,
  buildCloudQualityBlock,
  buildCloudQualityInputs,
  cloudMarchIntervals,
  describeCloudMarchBudget,
  resolveCloudPreset,
  shouldDefaultPhysicalAerial,
  type CloudQualityConfigLike,
  type CloudTierPreset,
} from "./WebGPUCloudTierPresets.js";
import {
  CLOUD_QUALITY_FLAGS_SLOT,
  resolveCloudInverseProjection,
  supportsCloudTemporalReprojection,
  writeCloudMaterialFlowUniforms,
  type CloudUniformStateProjectionLike,
} from "./WebGPUCloudUniformLayout.js";
export {
  resolveCloudInverseProjection,
  supportsCloudTemporalReprojection,
  type CloudUniformStateProjectionLike,
};
import { CloudWeatherTransitionResources } from "./WebGPUCloudWeatherTransition.js";

export type CloudPackedPublication = NonNullable<
  ReturnType<
    NonNullable<
      CloudVolumetricsConfig["weatherProvider"]
    >["getPackedPublication"]
  >
>;

export interface PackedCloudUniformState {
  readonly canvasW: number;
  readonly canvasH: number;
  readonly orbitalMarch: boolean;
  readonly multiDeckOn: boolean;
  readonly halfResActive: boolean;
  readonly temporalActive: boolean;
  readonly temporalReprojectionSupported: boolean;
  readonly cloudPreset: CloudTierPreset;
  readonly aerialLutOn: boolean;
  readonly ambientLutOn: boolean;
  readonly weatherEnabled: boolean;
  readonly weatherMapApplied: boolean;
  readonly weatherView: GPUTextureView;
  readonly weatherProvider: CloudVolumetricsConfig["weatherProvider"];
  readonly providerVersion: number;
  readonly providerBytes: Uint8Array | null;
  readonly usesPublication: boolean;
  readonly publication: CloudPackedPublication | null;
  readonly uploadedQualityFlags: number;
  readonly weatherTransition: CloudWeatherTransitionState;
  readonly geographicFlow: CloudMaterialFlowField | undefined;
  readonly originWindSpeed: number;
  readonly cloudWindX: number;
  readonly cloudWindY: number;
  readonly cloudTimeSeconds: number;
  readonly cloudPuffSize: number;
}

export type CloudBeforeUploadResult<T> =
  { readonly abortedOutcome: CloudFrameOutcome } | { readonly ready: T };

export function packAndUploadCloudFrameUniforms<T>(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  frameState: CesiumFrameState,
  attempt: unknown,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  captureRequested: boolean,
  lease: CloudPreparationLease,
  onPackAborted: () => void,
  beforeUpload: (packed: PackedCloudUniformState) => CloudBeforeUploadResult<T>,
  outputFormat?: GPUTextureFormat,
): CloudBeforeUploadResult<T> {
  if (cache.uniformData.length >= CLOUD_UNIFORM_FLOATS) {
    // Pack uniforms
    const data = cache.uniformData;
    const counters = cache.observability;
    const stages = cache.cpuStages;
    const us = frameState.context?.uniformState ?? context.uniformState;
    const eclipseCloudFactor = resolveEclipseCloudFactor(frameState);
    let offset = 0;

    // inverseProjection (mat4, 16 floats)
    const is3DMode =
      frameState.mode !== SceneMode.SCENE2D &&
      frameState.mode !== SceneMode.MORPHING;
    const invProj = us?.inverseProjection;
    if (invProj) {
      for (let i = 0; i < 16; i++) {
        data[offset++] = invProj[i];
      }
      const invZero = invProj[0] === 0 && invProj[5] === 0 && invProj[15] === 0;
      const orthoCandidate =
        is3DMode &&
        (invZero ||
          (Math.abs((invProj[15] ?? 0.0) - 1.0) < 1.0e-3 &&
            Math.abs(invProj[11] ?? 1.0) < 1.0e-5 &&
            Math.abs(invProj[10] ?? 0.0) > 1.0e-3 &&
            (invProj[14] ?? 0.0) < 0.0));
      cache.orthographicFrustumActive = orthoCandidate
        ? resolveCloudInverseProjection(us, data, true)
        : false;
    } else {
      offset += 16;
      cache.orthographicFrustumActive = resolveCloudInverseProjection(
        us,
        data,
        is3DMode,
      );
    }

    // inverseView (mat4, 16 floats)
    const invView = us?.inverseView;
    if (invView) {
      for (let i = 0; i < 16; i++) {
        data[offset++] = invView[i];
      }
    } else {
      offset += 16;
    }

    // cameraPosition (vec3 + time)
    const camPos = frameState.camera?.positionWC;
    data[offset++] = camPos?.x ?? 0;
    data[offset++] = camPos?.y ?? 0;
    data[offset++] = camPos?.z ?? 0;
    const cloudTimeSeconds = resolveCloudTimeSeconds(cache, frameState);
    data[offset++] = cloudTimeSeconds;
    cache.iblTimeSeconds = cloudTimeSeconds;

    // sunDirection (vec3 + intensity)
    const sunDir = us?.sunDirectionWC ?? us?.sunDirectionEC;
    data[offset++] = sunDir?.x ?? 0;
    data[offset++] = sunDir?.y ?? 1;
    data[offset++] = sunDir?.z ?? 0;
    data[offset++] = applyEclipseCloudDimming(
      config.atmosphereLightIntensity ?? 10.0,
      eclipseCloudFactor,
    ); // sunIntensity

    // Cloud layer params
    data[offset++] = config.cloudLayerBottom ?? 1500.0;
    data[offset++] = config.cloudLayerTop ?? 4000.0;
    data[offset++] = WGS84_EQUATORIAL_RADIUS; // planetRadius
    data[offset++] = config.cloudCoverage ?? 0.5;

    const cloudConfig = config as unknown as CloudQualityConfigLike;
    const cameraHeightM = frameState.camera?.positionCartographic?.height ?? 0;
    const qualityInputs = buildCloudQualityInputs(cloudConfig, cameraHeightM);
    //>>includeStart('debug', pragmas.debug);
    qualityInputs.realizationOverride = cache.realizationOverride;
    //>>includeEnd('debug');
    const canvasW = context._canvas?.width ?? 1920;
    const canvasH = context._canvas?.height ?? 1080;
    const multiDeckOn =
      (config as unknown as { cloudMultiDeck?: boolean }).cloudMultiDeck ===
        true || config.cloudIndependentWeatherLayers === true;
    qualityInputs.viewportPixels = canvasW * canvasH;
    qualityInputs.bakedNoiseResident = cache.noiseBaked && cache.noise !== null;
    qualityInputs.multiDeck = multiDeckOn;
    qualityInputs.transmittanceMaskPass = captureRequested;

    let cloudPreset = resolveCloudPreset(qualityInputs);
    let cloudMarchBudget = describeCloudMarchBudget(qualityInputs, cloudPreset);
    if (cameraHeightM >= 240000.0) {
      cache.orbitalFullResActive = true;
    } else if (cameraHeightM <= 210000.0) {
      cache.orbitalFullResActive = false;
    }
    const hasActiveStorms =
      ((config as unknown as { cloudStorms?: { count?: number } }).cloudStorms
        ?.count ?? 0) > 0;
    const orbitalNativeFullRes =
      cache.orbitalFullResActive === true &&
      config.cloudWeatherMap === true &&
      !hasActiveStorms &&
      !captureRequested &&
      !cache.attachmentsEnabled &&
      !cache.reconstructionEnabled &&
      !multiDeckOn;
    let halfResActive =
      !orbitalNativeFullRes &&
      cloudPreset.renderResScale < 1.0 &&
      cloudPreset.renderResScale > 0.0;
    if (halfResActive) {
      const allocated = ensureHalfResResources(
        device,
        cache,
        canvasW,
        canvasH,
        cloudPreset.renderResScale,
        outputFormat ?? (context._canvasFormat || "bgra8unorm"),
        lease,
      );
      if (!allocated) {
        console.error(
          `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud half-res target/pipeline allocation failed (${canvasW}x${canvasH} @${cloudPreset.renderResScale}); falling back to full-res.`,
        );
        qualityInputs.fullResolutionFallback = true;
        cloudPreset = applyCloudMarchBudget(
          cloudMarchBudget.asked,
          qualityInputs,
        );
        cloudMarchBudget = describeCloudMarchBudget(qualityInputs, cloudPreset);
      }
      halfResActive = allocated;
    }

    counters.budgetApplied = cloudMarchBudget.budgetApplied ? 1 : 0;
    counters.marchBudget = cloudMarchBudget.budget;
    counters.marchCost = cloudMarchBudget.cost;
    counters.requestedMarchCost = cloudMarchBudget.requestedCost;
    if (cloudMarchBudget.budgetApplied && cloudPreset.primarySteps === 0) {
      markCloudTemporalInactive(cache);
      counters.marchBudgetRefused = 1;
      stages.endStage(CloudCpuStage.PACK);
      onPackAborted();
      return {
        abortedOutcome: finishNegativeCloudFrameAttempt(
          attempt,
          "march-budget-exceeded",
        ),
      };
    }

    const temporalReprojectionSupported =
      supportsCloudTemporalReprojection(frameState);
    let temporalActive =
      cloudPreset.temporalEnabled &&
      halfResActive &&
      temporalReprojectionSupported;
    if (temporalActive) {
      const tAllocated = ensureTemporalResources(
        device,
        cache,
        cache.halfWidth,
        cache.halfHeight,
        lease,
      );
      if (!tAllocated) {
        console.error(
          `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud temporal history/pipeline allocation failed (${cache.halfWidth}x${cache.halfHeight}); falling back to half-res (no accumulation).`,
        );
      }
      temporalActive = tAllocated;
    }
    if (!temporalActive) {
      markCloudTemporalInactive(cache);
    }

    const qualityBlock = buildCloudQualityBlock(cloudPreset, {
      bakedNoiseResident: cache.noiseBaked && cache.noise !== null,
      halfResActive,
      temporalActive,
      erosionStrengthOverride: config.cloudErosionStrength,
    });
    counters.marchWidth = halfResActive ? cache.halfWidth : canvasW;
    counters.marchHeight = halfResActive ? cache.halfHeight : canvasH;
    counters.marchPixels = counters.marchWidth * counters.marchHeight;
    counters.halfResActive = halfResActive ? 1 : 0;
    counters.maxSteps = qualityBlock.maxSteps;
    counters.lightSteps = qualityBlock.lightSteps;
    counters.primarySampleBudget =
      counters.marchPixels *
      cloudMarchIntervals(qualityBlock.maxSteps, multiDeckOn);
    counters.lightSampleBudget =
      counters.primarySampleBudget * counters.lightSteps;
    counters.resolveWidth = temporalActive ? cache.temporalWidth : 0;
    counters.resolveHeight = temporalActive ? cache.temporalHeight : 0;
    counters.resolvePixels = counters.resolveWidth * counters.resolveHeight;
    counters.upscalePixels = halfResActive ? canvasW * canvasH : 0;
    if (!cache.attachmentsEnabled && cache.attachmentGeneration.liveBytes > 0) {
      releaseCloudAttachmentResources(context, cache, lease);
    }
    if (!cache.attachmentsEnabled && cache.reconstructionEnabled) {
      cache.reconstructionEnabled = false;
    }
    counters.attachmentLiveBytes = cache.attachmentGeneration.liveBytes;
    counters.reconstructionRequested = cache.reconstructionEnabled ? 1 : 0;

    data[offset++] = qualityBlock.maxSteps; // 44 maxSteps
    data[offset++] = qualityBlock.lightSteps; // 45 lightSteps
    data[offset++] = config.cloudDensity ?? 0.3;
    data[offset++] = 0.04; // absorptionCoeff

    // Wind
    const windDir = config.cloudWindDirection;
    const cloudWindX = windDir?.x ?? 0.7;
    const cloudWindY = windDir?.y ?? 0.3;
    const cloudWindSpeed = config.cloudWindSpeed ?? 15.0;
    data[offset++] = cloudWindX;
    data[offset++] = cloudWindY;
    data[offset++] = cloudWindSpeed;
    data[offset++] = config.cloudSilverLiningIntensity ?? 0.8; // silverLiningIntensity

    // cloudBaseColor (vec3 + pad)
    data[offset++] = 0.65;
    data[offset++] = 0.68;
    data[offset++] = 0.72;
    data[offset++] = 0;
    // cloudTopColor (vec3 + pad)
    data[offset++] = 0.95;
    data[offset++] = 0.95;
    data[offset++] = 0.97;
    data[offset++] = 0;

    data[offset++] = halfResActive ? cache.halfWidth : canvasW;
    data[offset++] = halfResActive ? cache.halfHeight : canvasH;
    data[offset++] = WGS84_POLAR_RADIUS;
    data[offset++] = cameraHeightM;

    const weatherProvider = config.weatherProvider;
    cache.realizedPreviewSourceOff = cloudRealizedPreviewSourceOff(config);
    cache.singleDeckSpecialization =
      config.cloudSingleDeckSpecialization === true;
    const useGpuSynopticWeather = shouldUseGpuSynopticWeather(config);
    const usesPublication =
      !useGpuSynopticWeather &&
      typeof weatherProvider?.getPackedPublication === "function";
    const publication = usesPublication
      ? weatherProvider!.getPackedPublication!(WEATHER_TEX_W, WEATHER_TEX_H)
      : null;
    const providerBytes = useGpuSynopticWeather
      ? null
      : usesPublication
        ? (publication?.current.bytes ?? null)
        : (weatherProvider?.getPackedTexture(WEATHER_TEX_W, WEATHER_TEX_H) ??
          null);
    const providerVersion = useGpuSynopticWeather
      ? -1
      : (publication?.version ?? weatherProvider?.version ?? -1);
    const providerFlow = useGpuSynopticWeather
      ? undefined
      : usesPublication
        ? publication?.current.flow
        : weatherProvider?.getFlowField?.();
    const providerContentVersion =
      publication?.current.contentVersion ?? providerVersion;
    cache.weatherTransitionRequested =
      config.cloudWeatherInterpolation === true && publication !== null;
    const weatherTransition = resolveCloudWeatherTransition(
      publication,
      frameState.time as unknown as
        { dayNumber: number; secondsOfDay: number } | undefined,
      cache.weatherTransitionRequested,
      config.cloudWeatherTransitionSeconds,
    );
    cache.weatherTransitionActive = weatherTransition.active;
    cache.weatherPreviousFlow =
      config.cloudGeographicWind === true
        ? weatherTransition.previous?.flow
        : undefined;
    if (cache.weatherTransitionRequested) {
      cache.weatherTransition ??= new CloudWeatherTransitionResources();
    } else if (cache.weatherTransition) {
      cache.weatherTransition.destroy();
      cache.weatherTransition = null;
    }
    if (cache.weatherTransitionActive) {
      cache.temporalHistoryPendingResetReasons |= CLOUD_TEMPORAL_RESET_RESOURCE;
    }
    const populationsEnabled = config.cloudIndependentWeatherLayers === true;
    const verticalEnabled =
      (config.cloudVerticalWeather === true && !multiDeckOn) ||
      populationsEnabled;
    const previousVertical = verticalEnabled
      ? weatherTransition.previous?.vertical
      : undefined;
    const weatherEnabled =
      config.cloudWeatherMap === true || providerBytes !== null;
    const synopticOptions = useGpuSynopticWeather
      ? {
          utcMs: resolveSynopticUtcMs(
            frameState.time as unknown as
              { dayNumber: number; secondsOfDay: number } | undefined,
          ),
          seed: config.cloudWeatherSeed,
          timeScale: config.cloudSynopticTimeScale,
          evolutionEnabled: config.cloudSynopticEvolution === true,
          encoder: lease.producerEncoder,
          frameNumber: frameState.frameNumber,
        }
      : undefined;
    const weatherView = ensureWeatherView(
      context,
      device,
      cache,
      weatherEnabled,
      providerBytes,
      providerVersion,
      lease,
      !useGpuSynopticWeather &&
        weatherProvider?.isPreparing === true &&
        !weatherProvider.lastError,
      providerFlow,
      providerContentVersion,
      verticalEnabled ? publication?.current.vertical : undefined,
      populationsEnabled ? publication?.current.layers : undefined,
      synopticOptions,
    );
    cache.weatherPopulationsRequested =
      populationsEnabled &&
      weatherEnabled &&
      weatherView === cache.weatherView &&
      (validPackedWeatherCloudLayers(
        cache.weatherPopulations,
        WEATHER_TEX_W,
        WEATHER_TEX_H,
      ) ||
        validPackedWeatherCloudLayers(
          weatherTransition.previous?.layers,
          WEATHER_TEX_W,
          WEATHER_TEX_H,
        ));
    cache.weatherVerticalRequested =
      verticalEnabled &&
      weatherEnabled &&
      weatherView === cache.weatherView &&
      (cache.weatherPopulationsRequested ||
        validPackedWeatherVertical(
          cache.weatherVertical,
          WEATHER_TEX_W,
          WEATHER_TEX_H,
        ) ||
        validPackedWeatherVertical(
          previousVertical,
          WEATHER_TEX_W,
          WEATHER_TEX_H,
        ));
    cache.geographicWindRequested = config.cloudGeographicWind === true;
    const weatherMapApplied =
      weatherEnabled &&
      weatherView !== cache.weatherFallbackView &&
      cloudWeatherMapBound(cache, providerBytes);
    const gpuDualLayerSynoptic =
      weatherMapApplied &&
      cache.weatherTextureLayers >= 2 &&
      cache.weatherProviderVersion === -1 &&
      !cache.weatherVertical &&
      !cache.weatherPopulations;
    data[offset++] = gpuDualLayerSynoptic ? 2.0 : weatherMapApplied ? 1.0 : 0.0; // 64 weatherMapEnabled
    data[offset++] = (config.cloudCoverage ?? 0.5) * 2.0;
    data[offset++] = config.cloudPhaseBackG ?? -0.3; // 66 phaseG2
    data[offset++] = config.cloudPhaseBlend ?? 0.7; // 67 phaseBlend
    // 68-71 weatherTexBounds — global equirect (radians): minLon, minLat, lonRange, latRange.
    data[offset++] = -Math.PI;
    data[offset++] = -Math.PI / 2.0;
    data[offset++] = 2.0 * Math.PI;
    data[offset++] = Math.PI;
    data[offset++] = config.cloudPhaseForwardG ?? 0.85; // 72 phaseG1
    data[offset++] = applyEclipseCloudDimming(
      config.cloudAmbientIntensity ?? 1.5,
      eclipseCloudFactor,
    ); // 73 ambientIntensity
    data[offset++] = qualityBlock.qualityFlags; // 74 qualityFlags
    data[offset++] = config.cloudCurlAmplitude ?? 0.0; // 75 curlAmplitude
    cache.frameCounter = (cache.frameCounter + 1) & 63;
    data[offset++] = halfResActive ? cache.frameCounter : 0; // 76 frameCounter
    data[offset++] = config.cloudCurlFrequency ?? 2.0; // 77 curlFrequency
    data[offset++] = qualityBlock.lightSampleScale; // 78 lightSampleScale
    data[offset++] = qualityBlock.erosionStrength; // 79 erosionStrength
    data[offset++] = 0.5; // 80
    data[offset++] = 0.65; // 81
    data[offset++] = 0.95; // 82
    data[offset++] = 0; // 83 pad
    data[offset++] = 0.35; // 84
    data[offset++] = 0.34; // 85
    data[offset++] = 0.3; // 86
    data[offset++] = 0; // 87 pad
    let sinElev = 0.5;
    if (camPos && sunDir) {
      const len = Math.hypot(camPos.x, camPos.y, camPos.z) || 1.0;
      sinElev = Math.max(
        0.0,
        Math.min(
          1.0,
          (sunDir.x * camPos.x + sunDir.y * camPos.y + sunDir.z * camPos.z) /
            len,
        ),
      );
    }
    const e = Math.max(0.0, Math.min(1.0, sinElev / 0.35));
    const todT = e * e * (3.0 - 2.0 * e);
    // A separate direction keeps the solar sky and shadow map independent.
    // The strength the clouds are handed falls to nothing as the Moon goes
    // below the camera's horizon: the march tests the Moon's visibility from
    // each sample for its direct light only, not for its lunar sky bounce.
    const moon = frameState.moonDirectionWC;
    const moonStrength =
      lunarLightStrength(frameState) *
      moonHorizonVisibility(moon, camPos, cameraHeightM);
    data[offset++] = moonStrength > 0 ? moon.x : 0; // 88
    data[offset++] = moonStrength > 0 ? moon.y : 0; // 89
    data[offset++] = moonStrength > 0 ? moon.z : 0; // 90
    data[offset++] = config.cloudAerialStrength ?? 1.0; // 91 aerialStrength
    const dimAerialTint = (channel: number): number =>
      applyEclipseCloudDimming(channel, eclipseCloudFactor);
    data[offset++] = dimAerialTint(0.8 + (0.62 - 0.8) * todT); // 92 R
    data[offset++] = dimAerialTint(0.62 + (0.72 - 0.62) * todT); // 93 G
    data[offset++] = dimAerialTint(0.5 + (0.85 - 0.5) * todT); // 94 B
    data[offset++] = moonStrength; // 95 incident lunar light
    const cloudPuffSize = config.cloudPuffSize ?? 0.45;
    data[offset++] = cloudPuffSize; // 96 puffSize
    data[offset++] = config.cloudExposure ?? 0.22; // 97 exposure
    data[offset++] = config.cloudMsDecayScatter ?? 0.5; // 98 msDecayA
    data[offset++] = config.cloudMsDecayExtinction ?? 0.5; // 99 msDecayB
    data[offset++] = config.cloudMsDecayPhase ?? 0.85; // 100 msDecayC
    const profile = CloudTypeProfile.get(config.cloudType ?? CloudType.CUMULUS);
    const cumulusProfile = CloudTypeProfile.get(CloudType.CUMULUS);
    const cumulusBase = cumulusProfile.baseDensity;
    const cumulusExtinction = cumulusProfile.extinction;
    data[offset++] = profile.shape; // 101 profileShape
    data[offset++] = cumulusBase > 0 ? profile.baseDensity / cumulusBase : 1.0; // 102 profileDensityScale
    data[offset++] =
      cumulusExtinction > 0 ? profile.extinction / cumulusExtinction : 1.0; // 103 profileExtinction
    data[offset++] =
      profile.shape === CloudTypeProfile.CloudHeightGradientShape.TOWERING_ANVIL
        ? 1.0
        : 0.0; // 104 anvilBias
    data[offset++] = frameState.camera?.frustum?.near ?? 1.0; // 105 nearPlane
    data[offset++] = frameState.camera?.frustum?.far ?? 1e8; // 106 farPlane
    data[offset++] = config.cloudWeatherChannelStrength ?? 1.0; // 107 weatherChannelStrength
    const globeForLut = config as unknown as {
      cloudAerialMode?: string;
      cloudAmbientSource?: string;
    };
    const aerialLutOn =
      globeForLut.cloudAerialMode === "heuristic"
        ? false
        : globeForLut.cloudAerialMode === undefined ||
            globeForLut.cloudAerialMode === "auto"
          ? shouldDefaultPhysicalAerial(qualityInputs)
          : globeForLut.cloudAerialMode === "physical";
    const ambientLutOn = globeForLut.cloudAmbientSource === "sky-lut";
    data[offset++] = aerialLutOn ? 1.0 : 0.0; // 108 aerialLutMode
    data[offset++] = ambientLutOn ? 1.0 : 0.0; // 109 ambientLutMode
    data[offset++] = 111000.0; // 110 atmosphereThickness
    data[offset++] = 0.0; // 111 pad

    const deckBounds = CloudTypeProfile.CloudDeck.bounds as number[][];
    data[offset++] = multiDeckOn ? 1.0 : 0.0; // 112 multiDeck
    data[offset++] = 0.0; // 113 pad
    data[offset++] = deckBounds[0][0]; // 114 deckBoundsLow.x
    data[offset++] = deckBounds[0][1]; // 115 deckBoundsLow.y
    data[offset++] = deckBounds[1][0]; // 116 deckBoundsMid.x
    data[offset++] = deckBounds[1][1]; // 117 deckBoundsMid.y
    data[offset++] = deckBounds[2][0]; // 118 deckBoundsHigh.x
    data[offset++] = deckBounds[2][1]; // 119 deckBoundsHigh.y
    if (cache.weatherVerticalRequested && !cache.weatherPopulationsRequested) {
      data[114] = Math.min(
        data[40],
        cache.weatherVertical?.minimumBase ?? Infinity,
        previousVertical?.minimumBase ?? Infinity,
      );
      data[115] = Math.max(
        data[41],
        cache.weatherVertical?.maximumTop ?? 0,
        previousVertical?.maximumTop ?? 0,
      );
    }

    if (cache.weatherPopulationsRequested) {
      for (let population = 0; population < 3; population++) {
        const current = cache.weatherPopulations?.bounds[population];
        const previous = weatherTransition.previous?.layers?.bounds[population];
        data[114 + population * 2] = Math.min(
          deckBounds[population][0],
          current?.minimumBase ?? Infinity,
          previous?.minimumBase ?? Infinity,
        );
        data[115 + population * 2] = Math.max(
          deckBounds[population][1],
          current?.maximumTop ?? 0,
          previous?.maximumTop ?? 0,
        );
      }
    }

    const highPrecisionOn =
      (config as unknown as { cloudHighPrecision?: boolean })
        .cloudHighPrecision !== false;
    if (camPos !== undefined) {
      const enc = EncodedCartesian3.fromCartesian(camPos, scratchEncodedCamera);
      data[offset++] = enc.high.x; // 120 encodedCameraHigh.x
      data[offset++] = enc.high.y; // 121 encodedCameraHigh.y
      data[offset++] = enc.high.z; // 122 encodedCameraHigh.z
      data[offset++] = 0.0; // 123 pad
      data[offset++] = enc.low.x; // 124 encodedCameraLow.x
      data[offset++] = enc.low.y; // 125 encodedCameraLow.y
      data[offset++] = enc.low.z; // 126 encodedCameraLow.z
      data[offset++] = 0.0; // 127 pad
    } else {
      data[offset++] = 0.0; // 120
      data[offset++] = 0.0; // 121
      data[offset++] = 0.0; // 122
      data[offset++] = 0.0; // 123 pad
      data[offset++] = 0.0; // 124
      data[offset++] = 0.0; // 125
      data[offset++] = 0.0; // 126
      data[offset++] = 0.0; // 127 pad
    }

    const globeMamma = config as unknown as {
      cloudMammatusStrength?: number;
      cloudMammatusScale?: number;
      cloudMammatusDepth?: number;
    };
    data[offset++] = globeMamma.cloudMammatusStrength ?? 0.0; // 128 mammatusStrength
    data[offset++] = globeMamma.cloudMammatusScale ?? 1.0; // 129 mammatusScale
    data[offset++] = globeMamma.cloudMammatusDepth ?? 0.25; // 130 mammatusDepth
    data[offset++] = 0.0; // 131 pad

    const globeSpecies = config as unknown as {
      cloudSpecies?: string;
      cloudSpeciesMode?: number;
      cloudSpeciesStrength?: number;
      cloudSpeciesScale?: number;
      cloudSpeciesParam?: number;
    };
    let speciesMode = globeSpecies.cloudSpeciesMode ?? 0.0;
    let speciesParamDefault = 0.0;
    const speciesName = globeSpecies.cloudSpecies;
    if (typeof speciesName === "string") {
      const n = speciesName.toLowerCase();
      if (n === "lenticularis" || n === "lenticular") {
        speciesMode = 1.0;
      } else if (n === "fibratus") {
        speciesMode = 2.0;
        speciesParamDefault = 0.0;
      } else if (n === "uncinus") {
        speciesMode = 2.0;
        speciesParamDefault = 1.0;
      }
    }
    data[offset++] = speciesMode; // 132 speciesMode
    data[offset++] = globeSpecies.cloudSpeciesStrength ?? 0.8; // 133 speciesStrength
    data[offset++] = globeSpecies.cloudSpeciesScale ?? 1.0; // 134 speciesScale
    data[offset++] = globeSpecies.cloudSpeciesParam ?? speciesParamDefault; // 135 speciesParam

    const globeFeature = config as unknown as {
      cloudFeature?: string;
      cloudFeatureMode?: number;
      cloudFeatureStrength?: number;
      cloudFeatureScale?: number;
      cloudFeatureParam?: number;
    };
    let featureMode = globeFeature.cloudFeatureMode ?? 0.0;
    let featureParamDefault = 0.0;
    const featureName = globeFeature.cloudFeature;
    if (typeof featureName === "string") {
      const n = featureName.toLowerCase();
      if (n === "asperitas") {
        featureMode = 1.0;
      } else if (
        n === "fluctus" ||
        n === "kelvin-helmholtz" ||
        n === "kelvinhelmholtz"
      ) {
        featureMode = 2.0;
        featureParamDefault = 0.6;
      } else if (n === "arcus") {
        featureMode = 3.0;
        featureParamDefault = 0.3;
      } else if (n === "virga") {
        featureMode = 4.0;
        featureParamDefault = 0.0;
      } else if (n === "praecipitatio") {
        featureMode = 4.0;
        featureParamDefault = 1.0;
      }
    }
    data[offset++] = featureMode; // 136 featureMode
    data[offset++] = globeFeature.cloudFeatureStrength ?? 0.8; // 137 featureStrength
    data[offset++] = globeFeature.cloudFeatureScale ?? 1.0; // 138 featureScale
    data[offset++] = globeFeature.cloudFeatureParam ?? featureParamDefault; // 139 featureParam

    const globeSpecial = config as unknown as {
      cloudSpecial?: string;
      cloudSpecialShadeMode?: number;
      cloudSpecialShadeStrength?: number;
      cloudSpecialShadeScale?: number;
      cloudSpecialShadeParam?: number;
    };
    let specialShadeMode = globeSpecial.cloudSpecialShadeMode ?? 0.0;
    let specialParamDefault = 0.0;
    const specialName = globeSpecial.cloudSpecial;
    if (typeof specialName === "string") {
      const n = specialName.toLowerCase();
      if (n === "noctilucent" || n === "nlc") {
        specialShadeMode = 1.0;
      } else if (
        n === "nacreous" ||
        n === "polar-stratospheric" ||
        n === "psc"
      ) {
        specialShadeMode = 2.0;
        specialParamDefault = 0.5;
      }
    }
    data[offset++] = specialShadeMode; // 140 specialShadeMode
    data[offset++] = globeSpecial.cloudSpecialShadeStrength ?? 0.8; // 141 specialShadeStrength
    data[offset++] = globeSpecial.cloudSpecialShadeScale ?? 1.0; // 142 specialShadeScale
    data[offset++] = globeSpecial.cloudSpecialShadeParam ?? specialParamDefault; // 143 specialShadeParam

    const globeLod = config as unknown as {
      cloudMarchStepGrowth?: number;
      cloudMaxRayDistance?: number;
    };
    const marchStepGrowth = Math.min(
      1.1,
      Math.max(1.0, globeLod.cloudMarchStepGrowth ?? 1.0),
    );
    const maxRayDistance = Math.max(0.0, globeLod.cloudMaxRayDistance ?? 0.0);
    data[offset++] = marchStepGrowth; // 144 marchStepGrowth
    data[offset++] = maxRayDistance; // 145 maxRayDistance
    data[offset++] = 0.0; // 146 pad
    data[offset++] = 0.0; // 147 pad

    const densityOriginOffset = offset;
    offset += CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS;

    const fibreMorphology = CloudTypeProfile.getFibreMorphology(
      config.cloudType ?? CloudType.CUMULUS,
    );
    data[offset++] = fibreMorphology.strength; // 168 genusFibreStrength (0 = PUFFY/off)
    data[offset++] = fibreMorphology.anisotropy; // 169 genusFibreAnisotropy (1 = isotropic)
    data[offset++] = fibreMorphology.shear; // 170 genusFibreShear (0 = no fallstreak tilt)
    data[offset++] = profile.phaseG - cumulusProfile.phaseG; // 171 genusPhaseDelta (CUMULUS = 0)

    data[offset++] = qualityBlock.powderStrength; // 172 tierPowderStrength
    data[offset++] = qualityBlock.isotropicFloor; // 173 tierIsotropicFloor
    data[offset++] = qualityBlock.ambientFloor; // 174 tierAmbientFloor
    data[offset++] = 0.0; // 175 pad

    if (aerialLutOn || ambientLutOn) {
      let qf = data[74];
      if (aerialLutOn) {
        qf = qf | CLOUD_QF_AERIAL_LUT;
      }
      if (ambientLutOn) {
        qf = qf | CLOUD_QF_AMBIENT_LUT;
      }
      data[74] = qf;
    }
    if (multiDeckOn) {
      data[74] = data[74] | CLOUD_QF_MULTI_DECK;
    }
    if (highPrecisionOn) {
      data[74] = data[74] | CLOUD_QF_HIGH_PRECISION;
    }
    if ((qualityBlock.qualityFlags & CLOUD_QF_NOISE_BAKED) !== 0) {
      data[74] = data[74] | CLOUD_QF_PLANET_DENSITY;
    }
    // Keep the reported flags identical to the word sent to the shader.
    if (typeof config.cloudDebugWindTensor === "number") {
      const mode = Math.max(
        0,
        Math.min(4, Math.floor(config.cloudDebugWindTensor)),
      );
      data[74] = data[74] | (mode << 14);
    }
    publishCloudRealization(
      data,
      counters,
      cloudPreset,
      qualityInputs.realizationOverride,
      cache.noiseBaked && cache.noise !== null,
      cloudMarchBudget.asked,
    );

    const geographicFlow =
      cache.geographicWindRequested &&
      weatherEnabled &&
      (data[CLOUD_QUALITY_FLAGS_SLOT] &
        (CLOUD_QF_PLANET_DENSITY | CLOUD_QF_NOISE_BAKED)) ===
        (CLOUD_QF_PLANET_DENSITY | CLOUD_QF_NOISE_BAKED)
        ? cache.weatherFlow
        : undefined;
    const previousGeographicFlow =
      (data[74] & (CLOUD_QF_PLANET_DENSITY | CLOUD_QF_NOISE_BAKED)) ===
      (CLOUD_QF_PLANET_DENSITY | CLOUD_QF_NOISE_BAKED)
        ? cache.weatherPreviousFlow
        : undefined;
    const originWindSpeed =
      geographicFlow || previousGeographicFlow ? 0 : cloudWindSpeed;
    offset = writeCloudMaterialFlowUniforms(
      data,
      offset,
      cache.materialFlow.ageSeconds(geographicFlow, frameState.time),
      Boolean(geographicFlow || previousGeographicFlow),
      cache.weatherTransitionRequested ? weatherTransition.weight : 0,
      cache.weatherTransition?.flow.ageSeconds(
        previousGeographicFlow,
        frameState.time,
      ) ?? 0,
    );
    const atmosphereParams = readPublishedAtmosphereParams(context);
    offset = writeCloudAirLightUniforms(
      data,
      offset,
      frameState.atmosphericConditions as CloudAirLightConditions | undefined,
      atmosphereParams,
      eclipseCloudFactor,
    );
    void offset;
    writeCloudDensityAdvectedOriginPhases(
      data,
      densityOriginOffset,
      camPos?.x ?? 0,
      camPos?.y ?? 0,
      camPos?.z ?? 0,
      cloudPuffSize,
      cloudWindX,
      cloudWindY,
      originWindSpeed,
      cloudTimeSeconds,
    );
    writeCloudMorphologyOriginHighLow(
      data,
      densityOriginOffset + CLOUD_DENSITY_ORIGIN_PHASE_FLOATS,
      camPos?.x ?? 0,
      camPos?.y ?? 0,
      camPos?.z ?? 0,
      cloudWindX,
      cloudWindY,
      originWindSpeed,
      cloudTimeSeconds,
    );

    const beforeResult = beforeUpload({
      canvasW,
      canvasH,
      orbitalMarch: shouldDefaultPhysicalAerial(qualityInputs),
      multiDeckOn,
      halfResActive,
      temporalActive,
      temporalReprojectionSupported,
      cloudPreset,
      aerialLutOn,
      ambientLutOn,
      weatherEnabled,
      weatherMapApplied,
      weatherView,
      weatherProvider,
      providerVersion,
      providerBytes,
      usesPublication,
      publication,
      uploadedQualityFlags: data[CLOUD_QUALITY_FLAGS_SLOT],
      weatherTransition,
      geographicFlow,
      originWindSpeed,
      cloudWindX,
      cloudWindY,
      cloudTimeSeconds,
      cloudPuffSize,
    });
    if ("abortedOutcome" in beforeResult) {
      return beforeResult;
    }

    verifyCloudMutationLease(cache, lease);
    stageFrameBufferWrite(device, cache.uniformBuffer!, 0, data);
    publishPackedCloudWind(cache, frameState.frameNumber);
    return beforeResult;
  }
  return {
    abortedOutcome: finishNegativeCloudFrameAttempt(
      attempt,
      "resource-not-ready",
    ),
  };
}
