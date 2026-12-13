/// <reference types="@webgpu/types" />
/**
 * WebGPU Procedural Cloud Renderer
 *
 * Renders volumetric clouds as a full-screen raymarching pass activated by a
 * {@link CloudCollection} in volumetric render mode, using a per-frame
 * {@link CloudVolumetricsConfig} snapshot resolved from {@link CloudVolumetrics}.
 * Companion modules manage cache state, lifecycle leases, bind-group caching,
 * regional weather/LUT views, half-res temporal/reconstruction attachments,
 * uniform packing, shadow/auxiliary compute volumes, and composite/mask passes.
 *
 * @private
 */
import { eclipseCloudDirectionalFraction } from "../../Scene/EclipseCloudResponse.js";
import DeepShadowBuildWGSL from "../../Shaders/WebGPU/Compute/CloudDeepShadowCache.js";
import CloudAerialTransportWGSL from "../../Shaders/WebGPU/Environment/CloudAerialTransport.js";
import CloudAirLightWGSL from "../../Shaders/WebGPU/Environment/CloudAirLight.js";
import CloudDeckResolveWGSL from "../../Shaders/WebGPU/Environment/CloudDeckResolve.js";
import CloudDeepShadowWGSL from "../../Shaders/WebGPU/Environment/CloudDeepShadow.js";
import CloudDensityCacheWGSL from "../../Shaders/WebGPU/Environment/CloudDensityCache.js";
import CloudDensityDomainWGSL from "../../Shaders/WebGPU/Environment/CloudDensityDomain.js";
import CloudDensityFormationWGSL from "../../Shaders/WebGPU/Environment/CloudDensityFormation.js";
import CloudDensityMomentsWGSL from "../../Shaders/WebGPU/Environment/CloudDensityMoments.js";
import CloudDirectionalLightingWGSL from "../../Shaders/WebGPU/Environment/CloudDirectionalLighting.js";
import CloudLightingBudgetWGSL from "../../Shaders/WebGPU/Environment/CloudLightingBudget.js";
import CloudLightMarchWGSL from "../../Shaders/WebGPU/Environment/CloudLightMarch.js";
import CloudMarchSamplingWGSL from "../../Shaders/WebGPU/Environment/CloudMarchSampling.js";
import CloudMaterialFlowWGSL from "../../Shaders/WebGPU/Environment/CloudMaterialFlow.js";
import CloudPopulationLightingWGSL from "../../Shaders/WebGPU/Environment/CloudPopulationLighting.js";
import CloudPopulationMarchWGSL from "../../Shaders/WebGPU/Environment/CloudPopulationMarch.js";
import CloudPopulationWeatherWGSL from "../../Shaders/WebGPU/Environment/CloudPopulationWeather.js";
import CloudPrimaryDensityWGSL from "../../Shaders/WebGPU/Environment/CloudPrimaryDensity.js";
import CloudRayEllipsoidWGSL from "../../Shaders/WebGPU/Environment/CloudRayEllipsoid.js";
import CloudRealizedPreviewDensityWGSL from "../../Shaders/WebGPU/Environment/CloudRealizedPreviewDensity.js";
import CloudRealizedPreviewShadowWGSL from "../../Shaders/WebGPU/Environment/CloudRealizedPreviewShadow.js";
import CloudRealizedPreviewViewWGSL from "../../Shaders/WebGPU/Environment/CloudRealizedPreviewView.js";
import CloudSolarLightingWGSL from "../../Shaders/WebGPU/Environment/CloudSolarLighting.js";
import CloudSpatialOccupancyWGSL from "../../Shaders/WebGPU/Environment/CloudSpatialOccupancy.js";
import CloudViewIntegrationWGSL from "../../Shaders/WebGPU/Environment/CloudViewIntegration.js";
import CloudWeatherMaterialWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherMaterial.js";
import CloudWeatherTransitionWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherTransition.js";
import CloudWeatherVerticalWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherVertical.js";
import CloudWeatherVolumeBoundsWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherVolumeBounds.js";
import ProceduralCloudsWGSL from "../../Shaders/WebGPU/Environment/ProceduralClouds.js";
import {
  assembleCloudNonColorBindings,
  beginCloudFrameAttempt,
  createCloudLateExecutor,
  ensureCloudCache,
  getOrCreateCloudMainBindGroup,
  initializeCloudPipelineState,
  resolveCloudSingleDeckAndReverseZ,
} from "./WebGPUCloudBindGroupFactory.js";
import {
  CLOUD_HALF_FORMAT,
  CLOUD_MARCH_EMIT_DEFINES_HI,
  CLOUD_MARCH_EMITTED_FORMAT,
  type CloudCache,
  type CloudFrameOutcome,
  type CloudPreparationLease,
} from "./WebGPUCloudCacheTypes.js";
import {
  cancelPreparedCloudFrame,
  completePreparedCloudMask,
  encodeCloudMaskAndPublishOutcome,
  executePreparedCloudFrame,
  finalizeCloudPrimaryReuse,
  resolveCloudPrimaryReuseEligibility,
  runCloudLateCompositeAndShadow,
} from "./WebGPUCloudCompositeAndMaskPass.js";
import {
  acquireCloudPreparationSlot,
  cancelCloudPreparationLease,
  destroyCloudGpuResource,
  finishNegativeCloudFrameAttempt,
  initializeCloudAttemptCacheAndSpatial,
  invalidateCloudFrameMask,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";
import { packAndUploadCloudFrameUniforms } from "./WebGPUCloudFrameUniformPacker.js";
import {
  cloudMarchActiveFeatures,
  cloudMarchFeatureDefines,
  cloudMarchFeatureDefinesExt,
  type CloudMarchFeatures,
} from "./WebGPUCloudMarchFeatures.js";
import {
  cloudMarchRecipeKey,
  prepareCloudMarchVariant,
  requirePendingCloudMarch,
} from "./WebGPUCloudMarchPipelines.js";
import {
  cloudMarchDefines,
  cloudMarchDefinesExt,
  initialCloudMarchRecipe,
} from "./WebGPUCloudMarchRecipe.js";
import {
  requiresOrdinaryCloudMarch,
  selectCloudPreviewDraw,
  stageCloudPreview,
} from "./WebGPUCloudPreviewContinuity.js";
import { cloudScalarZeroSource } from "./WebGPUCloudScalarZeroMarch.js";
import {
  ensureCloudNoiseBaked,
  type CloudNoiseBindings,
} from "./WebGPUCloudNoisePreparation.js";
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
import {
  createManagedCloudWeatherCurrentCheck,
  ensureCloudLutViews,
  prefetchCloudManagedWeatherIfEligible,
  prepareCloudSpatialRootBridgeFrame,
} from "./WebGPUCloudRegionalAndWeatherTextures.js";
import {
  prepareCloudRegionalFrame,
  type RegionalCloudConfigLike,
} from "./WebGPUCloudRegionalResources.js";
import {
  createCloudProducerSourceProviders,
  prepareCloudAuxiliaryVolumes,
} from "./WebGPUCloudShadowDispatch.js";
import type { CloudSpatialProxyReaderOptions } from "./WebGPUCloudSpatialProxyQuery.js";
import { markCloudTemporalInactive } from "./WebGPUCloudTemporalAndAttachments.js";
import { CLOUD_TEMPORAL_RESET_RESOURCE } from "./WebGPUCloudTemporalHistory.js";
import { CloudTypedWeather } from "./WebGPUCloudTypedWeather.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";

export type {
  CloudCache,
  CloudMainBindGroupEntry,
  CloudUpscaleBindGroupEntry,
} from "./WebGPUCloudCacheTypes.js";
export {
  clearCloudCompositeBindGroupCaches,
  getOrCreateCloudUpscaleBindGroup,
} from "./WebGPUCloudBindGroupFactory.js";
export { isPreparedCloudFrame } from "./WebGPUCloudCompositeAndMaskPass.js";
export {
  destroyCloudContextResources,
  destroyProceduralCloudResources,
  releaseCloudViewResources,
  reportCloudLifecycleError,
} from "./WebGPUCloudDestroyLifecycle.js";
export { publishCloudIblCoverage } from "./WebGPUCloudRegionalAndWeatherTextures.js";
export {
  getCloudReconstructionAttachmentGeneration,
  getCloudReconstructionAttachmentView,
  getCloudTransmittanceView,
  setCloudReconstruction,
  setCloudReconstructionAttachments,
  setCloudTransmittanceCapture,
} from "./WebGPUCloudTemporalAndAttachments.js";
export {
  beginCloudFrameAttempt,
  cancelPreparedCloudFrame,
  completePreparedCloudMask,
  ensureCloudCache,
  executePreparedCloudFrame,
  finishNegativeCloudFrameAttempt,
  getOrCreateCloudMainBindGroup,
  invalidateCloudFrameMask,
};

const PROCEDURAL_CLOUDS_SOURCE = `${CloudDensityDomainWGSL}\n${CloudMarchSamplingWGSL}\n${CloudSolarLightingWGSL}\n${CloudAerialTransportWGSL}\n${CloudAirLightWGSL}\n${CloudDensityFormationWGSL}\n${CloudDensityMomentsWGSL}\n${CloudMaterialFlowWGSL}\n${CloudWeatherTransitionWGSL}\n${CloudWeatherMaterialWGSL}\n${CloudWeatherVerticalWGSL}\n${CloudPopulationWeatherWGSL}\n${CloudPopulationLightingWGSL}\n${CloudPopulationMarchWGSL}\n${CloudSpatialOccupancyWGSL}\n${CloudWeatherVolumeBoundsWGSL}\n${CloudDensityCacheWGSL}\n${CloudPrimaryDensityWGSL}\n${CloudLightingBudgetWGSL}\n${CloudDeepShadowWGSL}\n${CloudDirectionalLightingWGSL}\n${CloudRayEllipsoidWGSL}\n${CloudRealizedPreviewDensityWGSL}\n${CloudRealizedPreviewViewWGSL}\n${CloudRealizedPreviewShadowWGSL}\n${ProceduralCloudsWGSL}\n${CloudLightMarchWGSL}\n${CloudDeckResolveWGSL}\n${CloudViewIntegrationWGSL}`;
const PRODUCER_SOURCE_PROVIDERS = createCloudProducerSourceProviders(
  PROCEDURAL_CLOUDS_SOURCE,
  DeepShadowBuildWGSL,
);

function scalarZeroMarchSource(): string | undefined {
  return cloudScalarZeroSource(PROCEDURAL_CLOUDS_SOURCE, ProceduralCloudsWGSL);
}

// Publishes the requested bake only after its pipelines are ready.
function ensureNoiseBaked(
  device: GPUDevice,
  cache: CloudCache,
  perlinWorley: boolean,
  lease: CloudPreparationLease,
): CloudNoiseBindings | null {
  verifyCloudMutationLease(cache, lease);
  return ensureCloudNoiseBaked(device, cache, perlinWorley, (texture) =>
    destroyCloudGpuResource(lease.context, texture, "Cloud noise texture"),
  );
}

function requestCloudMarchPipeline(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  format: GPUTextureFormat,
  emit: boolean,
  features: CloudMarchFeatures = cloudMarchActiveFeatures(cache),
  definesExt2 = cache.linearHdrActive ? ShaderDefineExt2.CLOUD_LINEAR_HDR : 0,
  residentOnly = false,
): GPURenderPipeline | null {
  const primaryReuse = features.primaryReuseDefinesHi !== undefined;
  const definesHi = cloudMarchDefines(
    cache.uniformData,
    features,
    cache.geographicWindRequested,
    emit ? CLOUD_MARCH_EMIT_DEFINES_HI : 0,
  );
  const definesExt = cloudMarchDefinesExt(
    cache.uniformData,
    features,
    cache.geographicWindRequested,
    emit ? CLOUD_MARCH_EMIT_DEFINES_HI : 0,
    cache.realizedPreviewSourceOff,
    cache.singleDeckSpecialization,
  );
  const prepared = prepareCloudMarchVariant(
    context,
    cache,
    PROCEDURAL_CLOUDS_SOURCE,
    { format, definesHi, definesExt, definesExt2 },
    CLOUD_MARCH_EMITTED_FORMAT,
    emit,
    primaryReuse,
    residentOnly,
  );
  if (!prepared) {
    return null;
  }
  let { pipeline: ready, module } = prepared;
  let readyExt = definesExt;
  if (
    !ready &&
    !emit &&
    !primaryReuse &&
    cache.selectedMarchPipeline &&
    cache.selectedMarchFormat === format &&
    cache.selectedMarchDefinesHi === definesHi &&
    cache.selectedMarchDefinesExt !== definesExt
  ) {
    // Leaving the single-deck specialization: while this ordinary recipe
    // compiles, the specialized march already drawing stands in when this
    // recipe is its ordinary form, so leaving never blanks a frame. The
    // full-quality march folds four frame decisions to constants; while the
    // frame's decisions equal them the image is the same. Nothing compiles for
    // the stand-in.
    const family = (ext: number, specialization: boolean): number =>
      cloudMarchDefinesExt(
        cache.uniformData,
        { selectedDefinesHi: definesHi, selectedDefinesExt: ext },
        cache.geographicWindRequested,
        0,
        cache.realizedPreviewSourceOff,
        specialization,
      );
    const specialized = (ext: number): boolean =>
      family(ext, true) === ext && family(ext, false) !== ext;
    const drawnExt = cache.selectedMarchDefinesExt;
    if (
      family(drawnExt, false) === family(definesExt, false) &&
      specialized(drawnExt)
    ) {
      return cache.selectedMarchPipeline;
    }
  }
  if (!ready && !emit && !primaryReuse) {
    // While the specialization compiles, the frame's ordinary counterpart (the
    // same request resolved without it) draws in its place if it is already
    // compiled, whatever march drew before. Nothing compiles for it, so a cold
    // start still waits for the one march it requested.
    const ordinaryExt = cloudMarchDefinesExt(
      cache.uniformData,
      features,
      cache.geographicWindRequested,
      0,
      cache.realizedPreviewSourceOff,
      false,
    );
    if (ordinaryExt !== definesExt) {
      const counterpart = prepareCloudMarchVariant(
        context,
        cache,
        PROCEDURAL_CLOUDS_SOURCE,
        { format, definesHi, definesExt: ordinaryExt, definesExt2 },
        CLOUD_MARCH_EMITTED_FORMAT,
        false,
        false,
        true,
      );
      if (counterpart) {
        ready = counterpart.pipeline;
        module = counterpart.module;
        readyExt = ordinaryExt;
      }
    }
  }
  // Pending recipes must not invalidate the selected mask and shadow modules.
  if (ready && !emit && !primaryReuse) {
    cache.selectedMarchFormat = format;
    cache.selectedMarchDefinesHi = definesHi;
    cache.selectedMarchDefinesExt = readyExt;
  }
  if (ready && !emit && !primaryReuse && cache.maskShaderModule !== module) {
    cache.maskShaderModule = module;
    cache.maskPipeline = null;
    cache.shadowPipeline = null;
  }
  return ready;
}

// Progressive startup is opt-in: only an explicit `true` draws the preview
// lighting while the final march pipeline compiles. Frames drawn while startup
// pipelines are still pending can show a black band below the horizon, so a
// config without the field keeps the path that draws no cloud until the final
// pipeline is ready, matching the public default.
function cloudProgressiveStartupRequested(
  config: CloudVolumetricsConfig,
): boolean {
  return config.cloudProgressiveStartup === true;
}

function selectCloudMarchPipeline(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  format: GPUTextureFormat,
  progressive: boolean,
  attempt?: {
    readonly plan: object;
    readonly view: object | null;
    readonly context: CesiumGraphicsContext;
    readonly frameNumber: number;
    readonly shadowViewReleased?: boolean;
  },
  frameState?: CesiumFrameState,
  weather: object | null = null,
  weatherCurrent?: () => boolean,
): GPURenderPipeline | null {
  let preview = progressive && !cache.startupPreviewDrawn;
  // While the full variant compiles, a variant without an optional feature
  // draws in its place, dropping features in the order of this ladder.
  const active = cloudMarchActiveFeatures(cache);
  const definesExt2 = cache.linearHdrActive
    ? ShaderDefineExt2.CLOUD_LINEAR_HDR
    : 0;
  // Optional ladders retain their existing foreground scheduling. A scalar march has one exact upgrade.
  if (
    progressive &&
    attempt?.view &&
    frameState &&
    definesExt2 === 0 &&
    (!cache.startupPreviewDrawn || cache.usingStartupPreview) &&
    cloudMarchFeatureDefines(active) === 0 &&
    cloudMarchFeatureDefinesExt(active) === 0 &&
    weatherCurrent?.()
  ) {
    const recipe = {
      format,
      definesHi: cloudMarchDefines(
        cache.uniformData,
        active,
        cache.geographicWindRequested,
        0,
      ),
      definesExt: cloudMarchDefinesExt(
        cache.uniformData,
        active,
        cache.geographicWindRequested,
        0,
        cache.realizedPreviewSourceOff,
        cache.singleDeckSpecialization,
      ),
      definesExt2,
    };
    const key = cloudMarchRecipeKey(recipe);
    if (preview || !cache.marchPipelines.get(key)) {
      const continuing = stageCloudPreview(
        attempt as Parameters<typeof stageCloudPreview>[0],
        cache,
        frameState,
        format,
        key,
        () => requirePendingCloudMarch(cache, key),
        () => {
          prepareCloudMarchVariant(
            context,
            cache,
            PROCEDURAL_CLOUDS_SOURCE,
            recipe,
            CLOUD_MARCH_EMITTED_FORMAT,
            false,
            false,
            false,
            undefined,
            true,
          );
        },
        weather,
        weatherCurrent,
      );
      if (
        requiresOrdinaryCloudMarch(
          attempt as Parameters<typeof requiresOrdinaryCloudMarch>[0],
        )
      ) {
        preview = false;
      } else if (continuing && !preview) {
        preview = !!requestCloudMarchPipeline(
          context,
          cache,
          format,
          false,
          { ...active, preview: true },
          definesExt2,
          true,
        );
      }
    }
  }
  let pipeline = preview
    ? null
    : requestCloudMarchPipeline(context, cache, format, false, active);
  if (!pipeline && !preview && active.contribution) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      contribution: false,
    });
  }
  if (!pipeline && !preview && active.primary) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      primary: false,
    });
  }
  if (!pipeline && !preview && active.deep) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      deep: false,
    });
  }
  if (!pipeline && !preview && active.density) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      density: false,
      deep: false,
    });
  }
  if (!pipeline && !preview && active.moments) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      moments: false,
      density: false,
      deep: false,
    });
  }
  if (!pipeline && !preview && active.spatial) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      spatial: false,
      density: false,
      deep: false,
    });
    if (!pipeline && active.moments) {
      pipeline = requestCloudMarchPipeline(context, cache, format, false, {
        ...active,
        spatial: false,
        moments: false,
        density: false,
        deep: false,
      });
    }
  }
  if (!pipeline && !preview && active.materials) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      materials: false,
    });
  }
  if (
    !pipeline &&
    !preview &&
    (active.regionalCoverage ||
      active.regionalCondensate ||
      active.regionalFormationGuide)
  ) {
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      regionalCoverage: false,
      regionalCondensate: false,
      regionalFormationGuide: false,
      density: false,
      deep: false,
      transition: false,
    });
  }
  if (!pipeline && progressive) {
    preview = true;
    pipeline = requestCloudMarchPipeline(context, cache, format, false, {
      ...active,
      preview: true,
    });
  }
  if (pipeline && pipeline !== cache.selectedMarchPipeline) {
    cache.selectedMarchPipeline = pipeline;
    cache.usingStartupPreview = preview;
    cache.temporalHistoryPendingResetReasons |= CLOUD_TEMPORAL_RESET_RESOURCE;
  }
  if (pipeline && preview && attempt) {
    selectCloudPreviewDraw(attempt.plan);
  }
  return pipeline;
}

function initializeCloudPipeline(
  device: GPUDevice,
  cache: CloudCache,
  canvasFormat: GPUTextureFormat,
  lease: CloudPreparationLease,
): void {
  void canvasFormat;
  initializeCloudPipelineState(device, cache, lease);
  cache.typedWeather ??= new CloudTypedWeather(device, lease.context);
}

function selectAndEmitCloudMarchPipelines(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  halfResActive: boolean,
  config: CloudVolumetricsConfig,
  attempt: {
    readonly plan: object;
    readonly view: object | null;
    readonly context: CesiumGraphicsContext;
    readonly frameNumber: number;
    readonly shadowViewReleased?: boolean;
  },
  frameState: CesiumFrameState,
  weather: object | null,
  weatherCurrent: (() => boolean) | undefined,
  outputFormat?: GPUTextureFormat,
): {
  readonly marchFormat: GPUTextureFormat;
  readonly marchPipeline: GPURenderPipeline;
} | null {
  if (cache.uniformData.length > 0) {
    const targetFormat =
      outputFormat ?? (context._canvasFormat || "bgra8unorm");
    cache.linearHdrActive = targetFormat === "rgba16float";
    const hdrDefine = cache.linearHdrActive
      ? ShaderDefineExt2.CLOUD_LINEAR_HDR
      : 0;
    const marchFormat = halfResActive ? CLOUD_HALF_FORMAT : targetFormat;
    const marchPipeline = selectCloudMarchPipeline(
      context,
      cache,
      marchFormat,
      cloudProgressiveStartupRequested(config),
      attempt,
      frameState,
      weather,
      weatherCurrent,
    );
    cache.pipeline = halfResActive ? null : marchPipeline;
    cache.halfPipeline = halfResActive ? marchPipeline : null;
    const emitsHalfMarch =
      halfResActive &&
      marchPipeline &&
      !cache.usingStartupPreview &&
      cache.reconstructionEnabled;
    cache.halfEmitPipeline = emitsHalfMarch
      ? requestCloudMarchPipeline(
          context,
          cache,
          CLOUD_HALF_FORMAT,
          true,
          {
            selectedDefinesHi: cache.selectedMarchDefinesHi,
            selectedDefinesExt: cache.selectedMarchDefinesExt,
          },
          hdrDefine,
        )
      : null;
    if (emitsHalfMarch) {
      requestCloudMarchPipeline(
        context,
        cache,
        CLOUD_HALF_FORMAT,
        true,
        undefined,
        hdrDefine,
      );
    }
    if (!marchPipeline) {
      cache.spatialRootBridge?.cancel();
      return null;
    }
    return { marchFormat, marchPipeline };
  }
  return null;
}

export function prepareCloudFrameAndEncodeMask(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  attemptValue: unknown,
  colorTextureView: GPUTextureView,
  depthTextureView: GPUTextureView,
  config: CloudVolumetricsConfig,
  captureRequested: boolean,
  outputFormat?: GPUTextureFormat,
): CloudFrameOutcome {
  const targetFormat = outputFormat ?? (context._canvasFormat || "bgra8unorm");
  const hdrDefine =
    targetFormat === "rgba16float" ? ShaderDefineExt2.CLOUD_LINEAR_HDR : 0;
  const slot = acquireCloudPreparationSlot(context, frameState, attemptValue);
  if ("abortedOutcome" in slot) {
    return slot.abortedOutcome;
  }
  const { attempt, planIdentity, device, encoder, lease } = slot.ready;

  const spatialOptions = config as CloudVolumetricsConfig &
    CloudSpatialProxyReaderOptions;
  const { cache, spatialRequested } = initializeCloudAttemptCacheAndSpatial(
    context,
    frameState,
    attempt,
    lease,
    config,
    ensureCloudCache,
  );
  cache.maskCaptureEnabled = captureRequested;

  // Clear per-frame consumer state so culled or aborted frames never leak prior state.
  cache.attachmentRenderedThisFrame = false;
  cache.reconstructionEmittedThisFrame = false;
  cache.reconstructionConsumedThisFrame = false;
  if (!colorTextureView) {
    return finishNegativeCloudFrameAttempt(attempt, "missing-raw-color");
  }
  if (!depthTextureView) {
    return finishNegativeCloudFrameAttempt(attempt, "missing-depth");
  }

  const stages = cache.cpuStages;
  let packStageOpen = false;
  try {
    // Frustum-cull the planet-centred cloud shell against plane.w < -outerR.
    const planes = frameState.cullingVolume?.planes;
    if (planes !== undefined && planes.length > 0) {
      const outerR =
        6378137.0 +
        Math.max(
          config.cloudLayerTop ?? 4000.0,
          config.cloudIndependentWeatherLayers === true ? 32768.0 : 0.0,
        );
      for (let p = 0; p < planes.length; p++) {
        if (planes[p].w < -outerR) {
          markCloudTemporalInactive(cache);
          cache.observability.culledFrames++;
          return finishNegativeCloudFrameAttempt(attempt, "culled");
        }
      }
    }

    stages.beginStage(CloudCpuStage.PACK);
    packStageOpen = true;
    cache.linearHdrActive = targetFormat === "rgba16float";
    initializeCloudPipeline(device, cache, targetFormat, lease);

    // Resolve reverse-Z single-deck specialization and 3D noise views before packing.
    const directReverseZDepth = resolveCloudSingleDeckAndReverseZ(
      device,
      cache,
      depthTextureView,
      config,
    );

    const perlinWorley =
      (config as unknown as { cloudNoiseMorphology?: string })
        .cloudNoiseMorphology === "perlin-worley";
    const noise = ensureNoiseBaked(device, cache, perlinWorley, lease);
    if (!noise) {
      cache.spatialRootBridge?.cancel();
      if (cache.executeSerial === 0) {
        let recipe = initialCloudMarchRecipe(
          config,
          frameState.camera?.positionCartographic?.height ?? 0,
          targetFormat,
          {
            reverseZDepth: directReverseZDepth,
            singleDeckFull: cache.singleDeckFullRequested,
          },
        );
        if (recipe && hdrDefine !== 0) {
          recipe = { ...recipe, definesExt2: hdrDefine };
        }
        //>>includeStart('debug', pragmas.debug);
        if (cache.realizationOverride) {
          recipe = null;
        }
        //>>includeEnd('debug');
        if (recipe) {
          prepareCloudMarchVariant(
            context,
            cache,
            PROCEDURAL_CLOUDS_SOURCE,
            recipe,
            CLOUD_MARCH_EMITTED_FORMAT,
          );
        }
      }
      prefetchCloudManagedWeatherIfEligible(context, device, cache, config);
      frameState.commandsDeferred = (frameState.commandsDeferred ?? 0) + 1;
      stages.endStage(CloudCpuStage.PACK);
      packStageOpen = false;
      markCloudTemporalInactive(cache);
      frameState.afterRender?.push(() => true);
      return finishNegativeCloudFrameAttempt(attempt, "resource-not-ready");
    }

    // Pack uniforms
    const data = cache.uniformData;
    const packResult = packAndUploadCloudFrameUniforms(
      context,
      device,
      frameState,
      attempt,
      cache,
      config,
      captureRequested,
      lease,
      () => {
        packStageOpen = false;
      },
      (packed) => {
        prepareCloudRegionalFrame(
          context,
          device,
          cache,
          config as RegionalCloudConfigLike,
          packed.weatherProvider,
        );
        const aux = prepareCloudAuxiliaryVolumes(
          context,
          device,
          frameState,
          cache,
          config,
          noise,
          packed,
          PRODUCER_SOURCE_PROVIDERS,
        );
        if (packed.multiDeckOn || cache.weatherPopulationsRequested) {
          cache.singleDeckFullRequested = false;
        }
        const progressiveStartup = cloudProgressiveStartupRequested(config);
        const weatherPublication = packed.publication;
        const weatherCurrentCheck = createManagedCloudWeatherCurrentCheck(
          cache,
          attempt.view,
          progressiveStartup,
          packed,
        );
        const marchSelection = selectAndEmitCloudMarchPipelines(
          context,
          cache,
          packed.halfResActive,
          config,
          attempt,
          frameState,
          weatherPublication?.current ??
            packed.providerBytes ??
            (packed.weatherEnabled ? cache.proceduralWeatherBytes : null) ??
            null,
          weatherCurrentCheck,
          targetFormat,
        );
        if (!marchSelection) {
          markCloudTemporalInactive(cache);
          stages.endStage(CloudCpuStage.PACK);
          packStageOpen = false;
          return {
            abortedOutcome: finishNegativeCloudFrameAttempt(
              attempt,
              "resource-not-ready",
            ),
          };
        }
        const { marchFormat, marchPipeline } = marchSelection;
        const lutViews = ensureCloudLutViews(
          device,
          context,
          cache,
          packed.aerialLutOn || packed.ambientLutOn,
          lease,
        );
        return {
          ready: {
            packed,
            aux,
            marchFormat,
            marchPipeline,
            lutViews,
          },
        };
      },
      targetFormat,
    );
    if ("abortedOutcome" in packResult) {
      return packResult.abortedOutcome;
    }
    const { packed, aux, marchFormat, marchPipeline, lutViews } =
      packResult.ready;
    const {
      canvasW,
      canvasH,
      halfResActive,
      temporalReprojectionSupported,
      weatherView,
      weatherProvider,
      providerVersion,
      publication,
      originWindSpeed,
      cloudWindX,
      cloudWindY,
      cloudTimeSeconds,
    } = packed;
    const { uniformEpoch, nonColorBindings, materialFlowBuffer } =
      assembleCloudNonColorBindings(
        device,
        frameState,
        cache,
        lease,
        depthTextureView,
        noise,
        packed,
        aux,
        lutViews,
      );

    const candidateSpatialFamily = prepareCloudSpatialRootBridgeFrame(
      context,
      device,
      frameState,
      attempt,
      cache,
      config,
      lease,
      spatialRequested,
      spatialOptions,
      PROCEDURAL_CLOUDS_SOURCE,
      marchPipeline,
      marchFormat,
      data,
      cloudWindX,
      cloudWindY,
      originWindSpeed,
      cloudTimeSeconds,
      publication,
      weatherView,
      weatherProvider,
      providerVersion,
      noise,
      nonColorBindings,
    );
    const spatialEarlyDraw = candidateSpatialFamily?.forEncoder(
      encoder,
      colorTextureView,
    );
    const spatialFamily = spatialEarlyDraw ? candidateSpatialFamily : null;
    const earlyMaskGroup = getOrCreateCloudMainBindGroup(
      device,
      cache,
      colorTextureView,
      depthTextureView,
      weatherView,
      noise.shapeView,
      noise.detailView,
      noise.sampler,
      lutViews,
      lease,
      nonColorBindings,
    );

    cache.shadowStrength = eclipseCloudDirectionalFraction(frameState);
    stages.endStage(CloudCpuStage.PACK);
    packStageOpen = false;

    const { reuseRequested, reuseEmitDepth } =
      resolveCloudPrimaryReuseEligibility(
        device,
        frameState,
        context,
        cache,
        config,
        lease,
        captureRequested,
        halfResActive,
        temporalReprojectionSupported,
      );
    const reuseMarchPipeline = reuseRequested
      ? requestCloudMarchPipeline(
          context,
          cache,
          CLOUD_HALF_FORMAT,
          reuseEmitDepth,
          {
            primaryReuseDefinesHi: cache.selectedMarchDefinesHi,
            primaryReuseDefinesExt: cache.selectedMarchDefinesExt,
          },
          hdrDefine,
        )
      : null;
    const reuseRuntime = finalizeCloudPrimaryReuse(
      context,
      device,
      cache,
      halfResActive,
      reuseRequested,
      reuseEmitDepth,
      reuseMarchPipeline,
      targetFormat,
    );

    const executeLate = createCloudLateExecutor(
      context,
      device,
      frameState,
      cache,
      config,
      lease,
      spatialFamily,
      packed,
      noise,
      materialFlowBuffer,
      nonColorBindings,
      reuseRuntime,
      PROCEDURAL_CLOUDS_SOURCE,
      scalarZeroMarchSource,
      marchPipeline,
      attempt.view,
      planIdentity,
      runCloudLateCompositeAndShadow,
    );

    return encodeCloudMaskAndPublishOutcome(
      context,
      device,
      encoder,
      frameState,
      attempt,
      cache,
      lease,
      planIdentity,
      captureRequested,
      reuseRuntime,
      halfResActive,
      canvasW,
      canvasH,
      uniformEpoch,
      nonColorBindings,
      spatialFamily,
      spatialEarlyDraw,
      earlyMaskGroup,
      executeLate,
    );
  } catch (error: unknown) {
    lease.attempt.originalError = error;
    if (packStageOpen) {
      stages.endStage(CloudCpuStage.PACK);
    }
    cancelCloudPreparationLease(lease);
    throw error;
  }
}

/**
 * Execute the procedural cloud rendering pass through the split preparation
 * and late-composite operations. Scene coordination uses those operations
 * directly so postprocessing can consume the mask between them.
 */
export function executeProceduralClouds(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  colorTextureView: GPUTextureView,
  depthTextureView: GPUTextureView,
  outputView: GPUTextureView,
  config: CloudVolumetricsConfig,
): boolean {
  const planIdentity = Object.freeze({ frameNumber: frameState.frameNumber });
  const captureRequested = context._cloudCache?.maskCaptureEnabled === true;
  const attempt = beginCloudFrameAttempt(context, frameState, planIdentity);
  const outcome = prepareCloudFrameAndEncodeMask(
    context,
    frameState,
    attempt,
    colorTextureView,
    depthTextureView,
    config,
    captureRequested,
  );
  try {
    return executePreparedCloudFrame(
      context,
      frameState,
      colorTextureView,
      depthTextureView,
      outputView,
      outcome,
    );
  } finally {
    completePreparedCloudMask(outcome);
    cancelPreparedCloudFrame(outcome);
  }
}
