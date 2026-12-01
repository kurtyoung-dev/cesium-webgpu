/// <reference types="@webgpu/types" />
/**
 * WebGPU Procedural Cloud Renderer
 *
 * Renders volumetric clouds as a full-screen pass using ray marching. Activated
 * by a {@link CloudCollection} whose render mode is volumetric — either the
 * Scene/Globe-managed `globe.defaultCloudCollection` or a user collection.
 *
 * Configuration is carried by the collection's `.volumetric`
 * {@link CloudVolumetrics}, resolved into a {@link CloudVolumetricsConfig}
 * snapshot each frame:
 *   - enabled: boolean (default false) → collection renderMode VOLUMETRIC
 *   - cloudCoverage: number 0-1 (default 0.5)
 *   - cloudLayerBottom: number meters (default 1500)
 *   - cloudLayerTop: number meters (default 4000)
 *   - cloudWindSpeed: number m/s (default 15)
 *   - cloudWindDirection: {x, y} (default {x: 0.7, y: 0.3})
 *   - cloudDensity: number (default 0.3)
 *   - cloudQuality: number 32-128 steps (default 64)
 *
 * Reconstruction attachments. The attachment pass writes front and
 * transmittance-weighted cloud depth, screen-space motion with an explicit
 * validity channel, and the depth/coverage moment pair, at the half-resolution
 * march size, with full creation, resize and device-swap lifecycle behind a
 * monotonic generation key. It is opt-in and off by default
 * (`setCloudReconstructionAttachments`, surfaced as
 * `CesiumDebug.cloudReconstructionAttachments(true)`): with it off nothing
 * allocates and no pass is encoded, so the cloud lane is unchanged in both
 * pixels and cost.
 *
 * The set is written but nothing samples it yet, so those targets are
 * producer-side scaffolding rather than unused resources. Cloud depth still
 * comes from the analytic estimator — the shell interval under the march's own
 * resolved alpha — rather than from per-sample accumulation emitted by the
 * march, and the temporal resolve does not read the motion, moment or depth
 * channels for rejection, variance clipping, reactive history, wind advection
 * or disocclusion.
 *
 * Orthographic and morph frames produce no attachments: the producer needs a
 * usable inverse current view-projection-relative-to-eye for its per-pixel ray,
 * which those projections do not supply. Carrying a per-pixel ray origin
 * through reconstruction instead would lift the restriction.
 *
 * @private
 */
import { cloudMainBindGroupLayoutEntries } from "./WebGPUCloudMainLayout.js";
import ProceduralCloudsWGSL from "../../Shaders/WebGPU/Environment/ProceduralClouds.js";
import CloudRealizedPreviewDensityWGSL from "../../Shaders/WebGPU/Environment/CloudRealizedPreviewDensity.js";
import CloudRealizedPreviewViewWGSL from "../../Shaders/WebGPU/Environment/CloudRealizedPreviewView.js";
import CloudRealizedPreviewShadowWGSL from "../../Shaders/WebGPU/Environment/CloudRealizedPreviewShadow.js";
import { cloudRealizedPreviewSourceOff } from "./WebGPUCloudRealizedPreview.js";
import CloudRayEllipsoidWGSL from "../../Shaders/WebGPU/Environment/CloudRayEllipsoid.js";
import CloudDensityDomainWGSL from "../../Shaders/WebGPU/Environment/CloudDensityDomain.js";
import CloudMarchSamplingWGSL from "../../Shaders/WebGPU/Environment/CloudMarchSampling.js";
import CloudSolarLightingWGSL from "../../Shaders/WebGPU/Environment/CloudSolarLighting.js";
import CloudViewIntegrationWGSL from "../../Shaders/WebGPU/Environment/CloudViewIntegration.js";
import CloudAerialTransportWGSL from "../../Shaders/WebGPU/Environment/CloudAerialTransport.js";
import CloudAirLightWGSL from "../../Shaders/WebGPU/Environment/CloudAirLight.js";
import CloudSpatialOccupancyWGSL from "../../Shaders/WebGPU/Environment/CloudSpatialOccupancy.js";
import { CloudSpatialOccupancy } from "./WebGPUCloudSpatialOccupancy.js";
import CloudWeatherVolumeBoundsWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherVolumeBounds.js";
import { CloudWeatherBounds } from "./WebGPUCloudWeatherBounds.js";
import CloudDensityCacheWGSL from "../../Shaders/WebGPU/Environment/CloudDensityCache.js";
import { CloudDensityCache } from "./WebGPUCloudDensityCache.js";
import {
  cloudDensityCacheProgram,
  cloudDensityComputeProgram,
} from "./WebGPUCloudDensityCacheProgram.js";
import CloudLightMarchWGSL from "../../Shaders/WebGPU/Environment/CloudLightMarch.js";
import CloudDeckResolveWGSL from "../../Shaders/WebGPU/Environment/CloudDeckResolve.js";
import CloudDirectionalLightingWGSL from "../../Shaders/WebGPU/Environment/CloudDirectionalLighting.js";
import CloudDeepShadowWGSL from "../../Shaders/WebGPU/Environment/CloudDeepShadow.js";
import DeepShadowBuildWGSL from "../../Shaders/WebGPU/Compute/CloudDeepShadowCache.js";
import { CloudDeepShadowCache } from "./WebGPUCloudDeepShadowCache.js";
import CloudPrimaryDensityWGSL from "../../Shaders/WebGPU/Environment/CloudPrimaryDensity.js";
import CloudLightingBudgetWGSL from "../../Shaders/WebGPU/Environment/CloudLightingBudget.js";
import {
  CloudLightingBudget,
  resolveCloudLightingBudget,
} from "./WebGPUCloudLightingBudget.js";
import { CloudPrimaryReuseResources } from "./WebGPUCloudPrimaryReuse.js";
import {
  readPublishedAtmosphereParams,
  writeCloudAirLightUniforms,
  type CloudAirLightConditions,
} from "./WebGPUCloudAirLight.js";
import CloudDensityFormationWGSL from "../../Shaders/WebGPU/Environment/CloudDensityFormation.js";
import CloudDensityMomentsWGSL from "../../Shaders/WebGPU/Environment/CloudDensityMoments.js";
import CloudMaterialFlowWGSL from "../../Shaders/WebGPU/Environment/CloudMaterialFlow.js";
import CloudWeatherTransitionWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherTransition.js";
import CloudWeatherVerticalWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherVertical.js";
import CloudPopulationWeatherWGSL from "../../Shaders/WebGPU/Environment/CloudPopulationWeather.js";
import CloudPopulationLightingWGSL from "../../Shaders/WebGPU/Environment/CloudPopulationLighting.js";
import CloudPopulationMarchWGSL from "../../Shaders/WebGPU/Environment/CloudPopulationMarch.js";
import { validPackedWeatherCloudLayers } from "../../Scene/Weather/WeatherCloudLayers.js";
import { validPackedWeatherVertical } from "../../Scene/Weather/WeatherVerticalField.js";
import { resolveCloudWeatherTransition } from "../../Scene/Weather/CloudWeatherTransition.js";
import { CloudWeatherTransitionResources } from "./WebGPUCloudWeatherTransition.js";
import { CloudDensityMomentsResources } from "./WebGPUCloudDensityMoments.js";
import {
  cloudMarchActiveFeatures,
  type CloudMarchFeatures,
} from "./WebGPUCloudMarchFeatures.js";
import {
  cloudMarchDefines,
  cloudMarchDefinesExt,
  initialCloudMarchRecipe,
} from "./WebGPUCloudMarchRecipe.js";
import { CloudTypedWeather } from "./WebGPUCloudTypedWeather.js";
import { cloudMarchFeatureDefinesExt } from "./WebGPUCloudMarchFeatures.js";
import CloudWeatherMaterialWGSL from "../../Shaders/WebGPU/Environment/CloudWeatherMaterial.js";
import { prepareCloudMarchVariant } from "./WebGPUCloudMarchPipelines.js";
import { isViewFeatureResourcesCurrent } from "../../Scene/ViewFeatureResources.js";
import {
  CloudSpatialProxyRootBridge,
  type CloudSpatialProxyBridgeContext,
  type CloudSpatialProxyBridgeFamily,
} from "./WebGPUCloudSpatialProxyRootBridge.js";
import type { CloudSpatialProxyReaderOptions } from "./WebGPUCloudSpatialProxyQuery.js";
import {
  CLOUD_QUALITY_FLAGS_SLOT,
  writeCloudMaterialFlowUniforms,
} from "./WebGPUCloudUniformLayout.js";
import { makeBindGroupLayout } from "./WebGPUBindGroupLayoutHelpers.js";
import { CloudCpuStage } from "./WebGPUCloudObservability.js";
// The quality resolver and every preset-derived uniform it produces. This file
// holds no second copy of the tier table, the altitude bands or the
// `qualityFlags` assembly: the preset module is their only producer, and a
// local `resolveCloudQuality` here would make that module's table inert.
import {
  applyCloudMarchBudget,
  buildCloudQualityBlock,
  buildCloudQualityInputs,
  cloudMarchIntervals,
  describeCloudMarchBudget,
  resolveCloudPreset,
  shouldDefaultPhysicalAerial,
  // Bit 0 is assembled in the preset module; the renderer reads it back to gate
  // bit 13, which requires a realized baked resource.
  CLOUD_QF_NOISE_BAKED,
  CLOUD_QF_AERIAL_LUT,
  CLOUD_QF_AMBIENT_LUT,
  CLOUD_QF_MULTI_DECK,
  CLOUD_QF_HIGH_PRECISION,
  CLOUD_QF_PLANET_DENSITY,
  // Inline `type` rather than a second `import type` line: the file is already
  // at its `no-duplicate-imports` seatbelt budget of five value/type pairs.
  type CloudQualityConfigLike,
} from "./WebGPUCloudTierPresets.js";
import {
  CLOUD_DENSITY_ORIGIN_PHASE_FLOATS,
  CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS,
  cloudEffectiveCoverage,
  writeCloudDensityAdvectedOriginPhases,
  writeCloudMorphologyOriginHighLow,
} from "./WebGPUCloudDensityDomain.js";
// The single owner of the relative-to-eye WGS84 frame, shared by the
// beer-shadow-map producer and every consumer that projects into it.
import {
  computeCloudShadowFrame,
  writeCloudShadowInverseViewProjectionRelativeToEye,
  writeCloudShadowViewProjection,
} from "./WebGPUCloudShadowFrame.js";
import { getOrCreateCloudShadowBindGroup } from "./WebGPUCloudShadowBindGroupCache.js";
// Supplies the relative-to-eye high/low camera split for the camera-relative
// high-precision march. Only the encoded floats in uniform slots 120-127 come
// from here, and the shader reads them solely inside the
// CLOUD_QF_HIGH_PRECISION branch.
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import OrthographicFrustum from "../../Core/OrthographicFrustum.js";
import OrthographicOffCenterFrustum from "../../Core/OrthographicOffCenterFrustum.js";
import SceneMode from "../../Scene/SceneMode.js";
import {
  CLOUD_ATTACHMENT_DEFAULT_DEPTH_NORMALIZATION_METERS,
  CLOUD_EMITTED_ATTACHMENTS,
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
  packCloudAttachmentUniforms,
} from "./WebGPUCloudReconstructionAttachments.js";
// The reconstruction emission and consumption axes. Two compile-time bits
// rather than a uniform: WGSL register allocation is static, so gating the
// march's emission on a uniform would charge the shadow map, the cascade atlas,
// the god-ray mask and the full-resolution march for registers only the
// half-resolution march uses.
import { ShaderDefineHi } from "./WebGPUShaderDefines.js";
import {
  ensureCloudNoiseBaked,
  type CloudNoiseBindings,
} from "./WebGPUCloudNoisePreparation.js";
import {
  CLOUD_TEMPORAL_RESET_RESOURCE,
  classifyCloudTemporalHistoryReset,
  cloudTemporalResetStartsGeneration,
  commitCloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";
// Per-genus vertical-density profiles. Backend-neutral scene data; the shader
// only reads the packed profile floats.
import CloudTypeProfile from "../../Scene/CloudTypeProfile.js";
import CloudType from "../../Scene/CloudType.js";
// The eclipse response for this subsystem: backend-neutral scene math over the
// eclipse state published by the frame. Nothing about the eclipse geometry is
// recomputed here.
import {
  applyEclipseCloudDimming,
  eclipseCloudDirectionalFraction,
  resolveEclipseCloudFactor,
} from "../../Scene/EclipseCloudResponse.js";
import {
  cloudReconstructionVariantReady,
  ensureCloudAttachmentResources,
  ensureCloudTemporalConsumeBindGroups,
  ensureHalfResResources,
  ensureTemporalResources,
  markCloudTemporalInactive,
} from "./WebGPUCloudTemporalAndAttachments.js";
import {
  ensureCascadeResources,
  ensureShadowResources,
} from "./WebGPUCloudShadowDispatch.js";
import {
  beginCloudFrameAttempt,
  ensureCloudCache,
  getOrCreateCloudMainBindGroup,
  getOrCreateCloudUpscaleBindGroup,
} from "./WebGPUCloudBindGroupFactory.js";
import {
  CLOUD_HALF_FORMAT,
  CLOUD_MARCH_EMITTED_FORMAT,
  CLOUD_MARCH_EMIT_DEFINES_HI,
  CLOUD_SHADOW_CASCADE_COUNT,
  CLOUD_SHADOW_CASCADE_FOOTPRINTS_M,
  CLOUD_SHADOW_CASCADE_STEPS,
  CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
  CLOUD_SHADOW_CASCADE_STRIDE_FLOATS,
  CLOUD_SHADOW_FOOTPRINT_M,
  CLOUD_SHADOW_LIGHT_STEPS,
  CLOUD_SHADOW_SIZE,
  CLOUD_SHADOW_UNIFORM_BYTES,
  CLOUD_UNIFORM_BYTES,
  CLOUD_UPSCALE_DEPTH_SIGMA,
  type CloudCache,
  type CloudFrameAttempt,
  type CloudFrameOutcome,
  type CloudMainUniformEpoch,
  type CloudMaskReceipt,
  type CloudNonColorBindings,
  type CloudPreparationLease,
  type MutableCloudAttachmentUniformInputs,
  type PreparedCloudFrame,
  type PreparedCloudFrameOutcome,
  WEATHER_TEX_H,
  WEATHER_TEX_W,
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
  cloudCameraPairIsFinite,
  cloudFrameAttempts,
  cloudMaskReceiptBrand,
  cloudResourceGeneration,
  currentCloudEncoder,
  matrix4IsFinite,
  openCloudPreparationLeases,
  preparedCloudFrameBrand,
  publishedCloudFrameOutcomes,
  resolveCloudInverseCurrentVpRte,
  scratchEncodedCamera,
  scratchInverseCurrentViewProjectionRelativeToEye,
  timedCloudPass,
} from "./WebGPUCloudCacheTypes.js";
import {
  beginCloudPreparationLease,
  cancelCloudPreparationLease,
  destroyCloudGpuResource,
  finishNegativeCloudFrameAttempt,
  invalidateCloudFrameMask,
  negativeCloudFrameOutcome,
  releaseCloudAttachmentResources,
  verifyCloudMutationLease,
} from "./WebGPUCloudDestroyLifecycle.js";
import {
  cancelPreparedCloudFrame,
  completePreparedCloudMask,
  ensureCloudMaskResources,
  executePreparedCloudFrame,
} from "./WebGPUCloudCompositeAndMaskPass.js";
import {
  cloudWeatherMapBound,
  ensureCloudLutViews,
  ensureWeatherView,
  publishCloudRealization,
  resolveCloudTimeSeconds,
} from "./WebGPUCloudRegionalAndWeatherTextures.js";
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
  ensureCloudCache,
  getOrCreateCloudMainBindGroup,
  getOrCreateCloudUpscaleBindGroup,
} from "./WebGPUCloudBindGroupFactory.js";
export type {
  CloudCache,
  CloudMainBindGroupEntry,
  CloudUpscaleBindGroupEntry,
} from "./WebGPUCloudCacheTypes.js";
export {
  clearCloudCompositeBindGroupCaches,
  destroyCloudContextResources,
  destroyProceduralCloudResources,
  finishNegativeCloudFrameAttempt,
  invalidateCloudFrameMask,
  releaseCloudViewResources,
  reportCloudLifecycleError,
} from "./WebGPUCloudDestroyLifecycle.js";
export {
  cancelPreparedCloudFrame,
  completePreparedCloudMask,
  executePreparedCloudFrame,
  isPreparedCloudFrame,
} from "./WebGPUCloudCompositeAndMaskPass.js";
export { publishCloudIblCoverage } from "./WebGPUCloudRegionalAndWeatherTextures.js";

const PROCEDURAL_CLOUDS_SOURCE = `${CloudDensityDomainWGSL}\n${CloudMarchSamplingWGSL}\n${CloudSolarLightingWGSL}\n${CloudAerialTransportWGSL}\n${CloudAirLightWGSL}\n${CloudDensityFormationWGSL}\n${CloudDensityMomentsWGSL}\n${CloudMaterialFlowWGSL}\n${CloudWeatherTransitionWGSL}\n${CloudWeatherMaterialWGSL}\n${CloudWeatherVerticalWGSL}\n${CloudPopulationWeatherWGSL}\n${CloudPopulationLightingWGSL}\n${CloudPopulationMarchWGSL}\n${CloudSpatialOccupancyWGSL}\n${CloudWeatherVolumeBoundsWGSL}\n${CloudDensityCacheWGSL}\n${CloudPrimaryDensityWGSL}\n${CloudLightingBudgetWGSL}\n${CloudDeepShadowWGSL}\n${CloudDirectionalLightingWGSL}\n${CloudRayEllipsoidWGSL}\n${CloudRealizedPreviewDensityWGSL}\n${CloudRealizedPreviewViewWGSL}\n${CloudRealizedPreviewShadowWGSL}\n${ProceduralCloudsWGSL}\n${CloudLightMarchWGSL}\n${CloudDeckResolveWGSL}\n${CloudViewIntegrationWGSL}`;
// The shell axes the march reads and the axes the sun-view frame projects the
// footprint centre onto have to be one value, or the shadow map lands on a
// different deck than the one the visible march renders.
let deepShadowProducerSource: string | undefined;
function getDeepShadowProducerSource(): string {
  return (deepShadowProducerSource ??= cloudDensityComputeProgram(
    PROCEDURAL_CLOUDS_SOURCE,
    DeepShadowBuildWGSL,
    "cloudDeepShadowBuildMain",
    ShaderDefineHi.CLOUD_DENSITY_SAMPLE_CACHE |
      ShaderDefineHi.CLOUD_DEEP_SHADOW_CACHE,
  ));
}
let densityProducerSource: string | undefined;
function getDensityProducerSource(): string {
  return (densityProducerSource ??= cloudDensityCacheProgram(
    PROCEDURAL_CLOUDS_SOURCE,
  ));
}
let verticalDensityProducerSource: string | undefined;
function getVerticalDensityProducerSource(): string {
  return (verticalDensityProducerSource ??= cloudDensityCacheProgram(
    PROCEDURAL_CLOUDS_SOURCE,
    ShaderDefineHi.CLOUD_WEATHER_VERTICAL,
  ));
}
let verticalDeepShadowProducerSource: string | undefined;
function getVerticalDeepShadowProducerSource(): string {
  return (verticalDeepShadowProducerSource ??= cloudDensityComputeProgram(
    PROCEDURAL_CLOUDS_SOURCE,
    DeepShadowBuildWGSL,
    "cloudDeepShadowBuildMain",
    ShaderDefineHi.CLOUD_DENSITY_SAMPLE_CACHE |
      ShaderDefineHi.CLOUD_DEEP_SHADOW_CACHE |
      ShaderDefineHi.CLOUD_WEATHER_VERTICAL,
  ));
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
    { format, definesHi, definesExt },
    CLOUD_MARCH_EMITTED_FORMAT,
    emit,
    primaryReuse,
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
        { format, definesHi, definesExt: ordinaryExt },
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
): GPURenderPipeline | null {
  let preview = progressive && !cache.startupPreviewDrawn;
  // While the full variant compiles, a variant without an optional feature
  // draws in its place, dropping features in the order of this ladder.
  const active = cloudMarchActiveFeatures(cache);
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
  return pipeline;
}

function initializeCloudPipeline(
  device: GPUDevice,
  cache: CloudCache,
  canvasFormat: GPUTextureFormat,
  lease: CloudPreparationLease,
): void {
  verifyCloudMutationLease(cache, lease);
  if (cache.initialized) {
    return;
  }

  cache.bindGroupLayout = makeBindGroupLayout(
    device,
    "ProceduralClouds BGL",
    cloudMainBindGroupLayoutEntries(),
  );

  cache.sampler = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });

  // The weather map is a global equirectangular image, so it wraps in longitude
  // and clamps at the poles.
  cache.weatherSampler = device.createSampler({
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "repeat",
    addressModeV: "clamp-to-edge",
  });

  // Linear clamp sampler for the atmosphere LUTs, matching SkyAtmosphere's
  // `lutSampler` and AerialPerspective's `texSampler` conventions so the cloud
  // air-light and ambient terms sample the LUTs identically to the visible sky.
  cache.lutSampler = device.createSampler({
    label: "ProceduralClouds LUT Sampler",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });

  cache.uniformBuffer = device.createBuffer({
    label: "ProceduralClouds UB",
    size: Math.max(CLOUD_UNIFORM_BYTES, 256),
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  cache.typedWeather = new CloudTypedWeather(device, lease.context);
  cache.initialized = true;
}

export function prepareCloudFrameAndEncodeMask(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  attemptValue: unknown,
  colorTextureView: GPUTextureView,
  depthTextureView: GPUTextureView,
  config: CloudVolumetricsConfig,
  captureRequested: boolean,
): CloudFrameOutcome {
  if (
    typeof attemptValue !== "object" ||
    attemptValue === null ||
    !cloudFrameAttempts.has(attemptValue as CloudFrameAttempt)
  ) {
    return negativeCloudFrameOutcome(Object.freeze({}), "resource-not-ready");
  }
  const attempt = attemptValue as CloudFrameAttempt;
  const planIdentity = attempt.plan;
  if (
    attempt.context !== context ||
    attempt.frameNumber !== frameState.frameNumber ||
    attempt.finalized
  ) {
    return finishNegativeCloudFrameAttempt(attempt, "resource-not-ready");
  }
  if (attempt.busy) {
    return finishNegativeCloudFrameAttempt(attempt, "preparation-busy");
  }
  const device = context._device;
  if (!device) {
    return finishNegativeCloudFrameAttempt(attempt, "missing-device");
  }
  const encoder = currentCloudEncoder(context);
  if (!encoder) {
    return finishNegativeCloudFrameAttempt(attempt, "missing-encoder");
  }
  const existingLease = context._cloudCache?.openPreparationLease ?? null;
  if (openCloudPreparationLeases.has(context) || existingLease !== null) {
    return finishNegativeCloudFrameAttempt(attempt, "preparation-busy");
  }
  const lease = beginCloudPreparationLease(context, attempt, device, encoder);
  if (!lease) {
    return finishNegativeCloudFrameAttempt(attempt, "encoder-mismatch");
  }
  // Do not let a contending attempt erase a still-live predecessor receipt.
  // The cache is invalidated only after this attempt owns the preparation slot.
  invalidateCloudFrameMask(context);

  const spatialOptions = config as CloudVolumetricsConfig &
    CloudSpatialProxyReaderOptions;
  let spatialRequested: boolean;
  let cache: CloudCache;
  try {
    cache = ensureCloudCache(context, lease);
    if (cache.cpuStages !== attempt.cpuStages) {
      cache.cpuStages = attempt.cpuStages;
    }
    if (cache.observability !== attempt.counters) {
      cache.observability = attempt.counters;
    }
    attempt.cache = cache;
    spatialRequested =
      spatialOptions.cloudSpatialHlod === true ||
      spatialOptions.cloudSpatialImpostor === true;
    if (!spatialRequested) {
      cache.spatialRootBridge?.cancel();
    }
    //>>includeStart('debug', pragmas.debug);
    cache.startupStartedAt ??= performance.now();
    //>>includeEnd('debug');
  } catch (error: unknown) {
    attempt.originalError = error;
    cancelCloudPreparationLease(lease);
    throw error;
  }
  cache.maskCaptureEnabled = captureRequested;

  // Everything a consumer reads per frame is cleared up front, so a culled or
  // early-returned frame reports nothing rather than last frame's state: the
  // god-ray consumer gets a null mask instead of a stale map, and a reconstruction
  // consumer gets no attachment set instead of one describing a frame that was
  // never marched. The counters follow the same convention, since a culled frame
  // that kept the previous target sizes and pass counts would read as work that
  // never happened. `resetCloudFrameCounters` zeroes in place without allocating
  // and bumps the lifetime frame count; the very first execute has no cache yet
  // and is reset just below instead, and the two branches are exclusive so every
  // execute is counted once.
  cache.attachmentRenderedThisFrame = false;
  cache.reconstructionEmittedThisFrame = false;
  cache.reconstructionConsumedThisFrame = false;
  if (!colorTextureView) {
    return finishNegativeCloudFrameAttempt(attempt, "missing-raw-color");
  }
  if (!depthTextureView) {
    return finishNegativeCloudFrameAttempt(attempt, "missing-depth");
  }

  const counters = cache.observability;
  const stages = cache.cpuStages;
  let packStageOpen = false;
  try {
    // Frustum cull. The cloud shell is a sphere at the planet origin with radius
    // `planetRadius + cloudLayerTop`, so the full-screen raymarch can be skipped
    // entirely when that sphere is outside the view frustum, for example with the
    // globe panned off-screen in space. For a sphere centred at the world origin
    // the signed distance to each frustum plane reduces to `plane.w`, since
    // dot(normal, 0) is zero, so the shell is outside exactly when some plane has
    // `w < -outerR`. That matches `BoundingSphere.intersectPlane`, which reports
    // OUTSIDE when the distance to the plane is below `-radius`. The test changes
    // nothing visually while any part of the shell is in view.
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
    initializeCloudPipeline(
      device,
      cache,
      context._canvasFormat || "bgra8unorm",
      lease,
    );

    // Bake once and resolve the 3D noise views before packing, so the
    // `qualityFlags` noise-source bit reflects the same frame's baked state rather
    // than flipping a frame late. The bake's one-shot submit runs before this
    // frame's cloud pass, so the textures are populated when sampled.
    //
    // A `cloudNoiseMorphology` of `"perlin-worley"` selects the Perlin-Worley
    // shape variant, which is a separately baked texture; `"value"` or undefined
    // keeps the value-FBM bake. The flag drives both the bake, which allocates the
    // Perlin-Worley texture, and which shape view binds at 6.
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
          context._canvasFormat || "bgra8unorm",
        );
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
      if (
        config.prefetchManagedWeather &&
        config.cloudWeatherMap === true &&
        Math.fround(config.cloudDensity ?? 0.3) > 0 &&
        Math.fround(
          1 - cloudEffectiveCoverage((config.cloudCoverage ?? 0.5) * 2),
        ) < 1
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
      frameState.commandsDeferred = (frameState.commandsDeferred ?? 0) + 1;
      stages.endStage(CloudCpuStage.PACK);
      packStageOpen = false;
      markCloudTemporalInactive(cache);
      frameState.afterRender?.push(() => true);
      return finishNegativeCloudFrameAttempt(attempt, "resource-not-ready");
    }

    // Pack uniforms
    const data = cache.uniformData;
    const us = frameState.context?.uniformState ?? context.uniformState;
    // Resolved once per pack so the direct term at float 27 and the ambient term
    // at float 73 carry the same scalar by construction. Exactly 1.0 outside an
    // enabled solar eclipse.
    const eclipseCloudFactor = resolveEclipseCloudFactor(frameState);
    let offset = 0;

    // inverseProjection (mat4, 16 floats)
    const invProj = us?.inverseProjection;
    if (invProj) {
      for (let i = 0; i < 16; i++) {
        data[offset++] = invProj[i];
      }
    } else {
      offset += 16;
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
    // Cloud motion is bound to the scene clock: `time` in seconds comes from
    // `frameState.time` rather than from `performance.now()`, so wind and
    // advection scrub with the timeline, pause when `clock.shouldAnimate` is
    // false, and scale with `clock.multiplier`. The day-seconds are computed in
    // f64 and the first-frame epoch is subtracted before the f32 store, since raw
    // day-seconds of around 1.9e14 leave no usable f32 precision.
    const cloudTimeSeconds = resolveCloudTimeSeconds(cache, frameState);
    data[offset++] = cloudTimeSeconds;
    // Keep the environment-capture consumer synchronized even if its update is
    // requested after this execute rather than through the normal publish call.
    cache.iblTimeSeconds = cloudTimeSeconds;

    // sunDirection (vec3 + intensity)
    const sunDir = us?.sunDirectionWC ?? us?.sunDirectionEC;
    data[offset++] = sunDir?.x ?? 0;
    data[offset++] = sunDir?.y ?? 1;
    data[offset++] = sunDir?.z ?? 0;
    // The deck's direct term is `(msLight + silverLining) * sunIntensity` and this
    // is its only scale, so the eclipse factor applies here. The source is
    // `config.atmosphereLightIntensity`, the undimmed user field, not the
    // per-frame `tileProvider.atmosphereLightIntensity` mirror that `Globe.js`
    // dims for the ground atmosphere; without this multiply the deck stays at full
    // midday brightness over a world already at the twilight floor. A factor of
    // 1.0 is bit-exact, so a non-eclipse frame is unaffected.
    data[offset++] = applyEclipseCloudDimming(
      config.atmosphereLightIntensity ?? 10.0,
      eclipseCloudFactor,
    ); // sunIntensity

    // Cloud layer params
    data[offset++] = config.cloudLayerBottom ?? 1500.0;
    data[offset++] = config.cloudLayerTop ?? 4000.0;
    data[offset++] = WGS84_EQUATORIAL_RADIUS; // planetRadius
    data[offset++] = config.cloudCoverage ?? 0.5;

    // Quality parameters. The resolver reads the `config.cloudVolumetricQuality`
    // preset string, the camera altitude, and the enable and disable altitudes
    // from `AtmosphericConditions` for auto mode, and takes `config.cloudQuality`
    // as the step count when that field has been set to a non-default value.
    // Either way the result is held to the march budget.
    const cloudConfig = config as unknown as CloudQualityConfigLike;
    const cameraHeightM = frameState.camera?.positionCartographic?.height ?? 0;
    const qualityInputs = buildCloudQualityInputs(cloudConfig, cameraHeightM);
    //>>includeStart('debug', pragmas.debug);
    qualityInputs.realizationOverride = cache.realizationOverride;
    //>>includeEnd('debug');
    // The budget costs the march this frame will run, so it needs the canvas,
    // whether the bake above left the noise volumes resident, whether the
    // multi-deck march multiplies the intervals, and whether the mask pass
    // marches the canvas a second time.
    const canvasW = context._canvas?.width ?? 1920;
    const canvasH = context._canvas?.height ?? 1080;
    const multiDeckOn =
      (config as unknown as { cloudMultiDeck?: boolean }).cloudMultiDeck ===
        true || config.cloudIndependentWeatherLayers === true;
    qualityInputs.viewportPixels = canvasW * canvasH;
    qualityInputs.bakedNoiseResident = cache.noiseBaked && cache.noise !== null;
    qualityInputs.multiDeck = multiDeckOn;
    qualityInputs.transmittanceMaskPass = captureRequested;
    // One resolver. The preset supplies the step counts at floats 44 and 45, the
    // `qualityFlags` bitfield at 74, the light-sample scale at 78, the erosion
    // floor at 79 and the tier lighting row at 172-174 — all of them through the
    // one block built below, so no preset field is re-derived at a packing site.
    // The flag bits that depend on whether this frame's resources allocated are
    // supplied as runtime facts, and the two LUT-coupling bits are folded into
    // float 74 further down, where their modes are known.
    let cloudPreset = resolveCloudPreset(qualityInputs);
    let cloudMarchBudget = describeCloudMarchBudget(qualityInputs, cloudPreset);
    // Half-resolution gate. A tier that resolves `renderResScale` below 1 marches
    // into a half-size target and bilaterally upscales; the cinematic tier and the
    // `cloudQuality` escape hatch keep it at 1.0 and take the full-resolution
    // composite straight to the canvas. `halfResActive` is additionally gated on
    // the half-resolution resources actually allocating, so a target or pipeline
    // that cannot be built falls back to full resolution rather than dropping the
    // clouds.
    let halfResActive =
      cloudPreset.renderResScale < 1.0 && cloudPreset.renderResScale > 0.0;
    if (halfResActive) {
      const allocated = ensureHalfResResources(
        device,
        cache,
        canvasW,
        canvasH,
        cloudPreset.renderResScale,
        context._canvasFormat || "bgra8unorm",
        lease,
      );
      if (!allocated) {
        // The tier asked for the half-resolution path but the target or pipelines
        // could not allocate, so the full-resolution composite runs instead and
        // the clouds render degraded rather than absent. Reported unconditionally
        // because it indicates a real allocation failure.
        console.error(
          `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud half-res target/pipeline allocation failed (${canvasW}x${canvasH} @${cloudPreset.renderResScale}); falling back to full-res.`,
        );
        // The frame now marches every canvas pixel, so the budget is applied
        // again to the same ask at that cost. `renderResScale` is not a step
        // count, so the budget leaves it, and this gate, as they were.
        qualityInputs.fullResolutionFallback = true;
        cloudPreset = applyCloudMarchBudget(
          cloudMarchBudget.asked,
          qualityInputs,
        );
        cloudMarchBudget = describeCloudMarchBudget(qualityInputs, cloudPreset);
      }
      halfResActive = allocated;
    }
    // The budget report is final once the half-resolution gate has settled, and
    // it is published before the refusal below so a refused frame still reads
    // its ask, its cost and the budget it was held to.
    counters.budgetApplied = cloudMarchBudget.budgetApplied ? 1 : 0;
    counters.marchBudget = cloudMarchBudget.budget;
    counters.marchCost = cloudMarchBudget.cost;
    counters.requestedMarchCost = cloudMarchBudget.requestedCost;
    // Not even one primary step fits the march budget. The frame is refused
    // here, before the temporal history, the uniform upload, the lighting cache,
    // the mask and the visible march, rather than encoded over the budget.
    if (cloudMarchBudget.budgetApplied && cloudPreset.primarySteps === 0) {
      markCloudTemporalInactive(cache);
      counters.marchBudgetRefused = 1;
      stages.endStage(CloudCpuStage.PACK);
      packStageOpen = false;
      return finishNegativeCloudFrameAttempt(attempt, "march-budget-exceeded");
    }
    // Temporal gate. A tier with `temporalEnabled` layers reprojection and
    // accumulation on top of the half-resolution march: the history accumulates
    // the premultiplied half-resolution cloud, is reprojected through the previous
    // relative-to-eye view-projection and the f64 camera delta, and is
    // neighbourhood-clamped each frame. The cinematic tier and the `cloudQuality`
    // escape hatch leave it false and allocate no history. The history is
    // half-resolution, so temporal additionally requires `halfResActive`, and a
    // history pair or resolve pipeline that cannot allocate falls back to plain
    // half resolution with no accumulation.
    const temporalFrustum = frameState.camera?.frustum;
    const temporalProjectionOrthographic =
      temporalFrustum instanceof OrthographicFrustum ||
      temporalFrustum instanceof OrthographicOffCenterFrustum;
    // The current color-only proxy assumes every ray begins at the camera.
    // Orthographic reconstruction needs a per-pixel eye-relative origin, and
    // morphing crosses incompatible projection regimes. Keep the live half-res
    // march/upscale, but do not animate its temporal-only phase, allocate/execute
    // history, or advertise QF_TEMPORAL until that geometry is representable.
    const temporalReprojectionSupported =
      !temporalProjectionOrthographic && frameState.mode !== SceneMode.MORPHING;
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
        // The tier asked for temporal accumulation but the history or resolve
        // pipeline could not allocate, so plain half resolution runs instead and
        // the clouds still render. Reported unconditionally because it indicates a
        // real allocation failure.
        console.error(
          `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud temporal history/pipeline allocation failed (${cache.halfWidth}x${cache.halfHeight}); falling back to half-res (no accumulation).`,
        );
      }
      temporalActive = tAllocated;
    }
    if (!temporalActive) {
      // A full-resolution/plain-half frame does not update the temporal history.
      // Even an adjacent re-entry must therefore seed from the current march.
      markCloudTemporalInactive(cache);
    }
    // Every preset-derived uniform, built once, at the one point where both
    // resource gates have settled. `bakedNoiseResident` is the bake's real
    // outcome rather than the tier's request: a tier that asked for baked noise
    // but whose volumes are not resident must not advertise bit 0, or the shader
    // samples textures that were never filled.
    const qualityBlock = buildCloudQualityBlock(cloudPreset, {
      bakedNoiseResident: cache.noiseBaked && cache.noise !== null,
      halfResActive,
      temporalActive,
      erosionStrengthOverride: config.cloudErosionStrength,
    });
    // Raymarch geometry and step budgets, recorded at the one point where the
    // half-resolution gate, the temporal gate and the quality resolver have all
    // settled, so nothing here is derived twice.
    //
    // The sample counts are bounded proxies — dispatched pixels times the resolved
    // budgets — not true sample counts. A true count needs a shader-side atomic,
    // and WGSL register allocation is static, so even a runtime-gated counter would
    // cost occupancy on every frame.
    counters.marchWidth = halfResActive ? cache.halfWidth : canvasW;
    counters.marchHeight = halfResActive ? cache.halfHeight : canvasH;
    counters.marchPixels = counters.marchWidth * counters.marchHeight;
    counters.halfResActive = halfResActive ? 1 : 0;
    counters.maxSteps = qualityBlock.maxSteps;
    counters.lightSteps = qualityBlock.lightSteps;
    // Every interval the march loop may take rather than one per step: the
    // loop's sentinel allows three per step, on each deck the frame marches.
    counters.primarySampleBudget =
      counters.marchPixels *
      cloudMarchIntervals(qualityBlock.maxSteps, multiDeckOn);
    counters.lightSampleBudget =
      counters.primarySampleBudget * counters.lightSteps;
    counters.resolveWidth = temporalActive ? cache.temporalWidth : 0;
    counters.resolveHeight = temporalActive ? cache.temporalHeight : 0;
    counters.resolvePixels = counters.resolveWidth * counters.resolveHeight;
    counters.upscalePixels = halfResActive ? canvasW * canvasH : 0;
    // `attachmentsEnabled` is also writable from the debug surface without going
    // through `setCloudReconstructionAttachments`, so a set switched off that way
    // frees itself on the next execute rather than staying resident and continuing
    // to report live bytes.
    if (!cache.attachmentsEnabled && cache.attachmentGeneration.liveBytes > 0) {
      releaseCloudAttachmentResources(context, cache, lease);
    }
    // Consuming a set that is not being produced is the stale read the per-frame
    // flag discipline exists to prevent, so clearing `attachmentsEnabled` directly
    // also clears the dependent flag instead of leaving a half-armed variant.
    if (!cache.attachmentsEnabled && cache.reconstructionEnabled) {
      cache.reconstructionEnabled = false;
    }
    // A resident figure, published every execute rather than only on frames the
    // producer ran: live bytes above 0 with `attachmentPixels` at 0 is the real
    // state "allocated, but this frame produced none".
    counters.attachmentLiveBytes = cache.attachmentGeneration.liveBytes;
    // Resident as well: the requested state, published every execute so a frame
    // that requested the variant but could not build it reads as requested with
    // nothing emitted rather than as never having been asked for.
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
    // Silver-lining intensity, live from `atmosphericConditions.clouds.silverLining`.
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

    // Resolution and WGS84 coordinate data. While half resolution is active this
    // carries the half-resolution target size, so the shader's Bayer jitter step
    // of 1/resolution is one half-resolution texel; the full-resolution path skips
    // the jitter branch and keeps the canvas size.
    data[offset++] = halfResActive ? cache.halfWidth : canvasW;
    data[offset++] = halfResActive ? cache.halfHeight : canvasH;
    // The aligned pads of the resolution row carry the WGS84 semi-minor axis and
    // the f64 geodetic camera height, so neither needs its own row. The geodetic
    // height is what stops a 20 km polar camera being classified as below the
    // cloud deck.
    data[offset++] = WGS84_POLAR_RADIUS;
    data[offset++] = cameraHeightM;

    // Weather-map seam lanes, floats 64-79. A `WeatherProvider` holding real data
    // both supplies the texture and auto-enables the weather map, so observed
    // cloud cover drives the deck without `cloudWeatherMap` being set explicitly.
    // `getPackedTexture` returns null until the asynchronous fetch lands, and the
    // procedural map is kept until then, which avoids an overcast-everywhere flash.
    const weatherProvider = config.weatherProvider;
    cache.realizedPreviewSourceOff = cloudRealizedPreviewSourceOff(config);
    cache.singleDeckSpecialization =
      config.cloudSingleDeckSpecialization === true;
    const usesPublication =
      typeof weatherProvider?.getPackedPublication === "function";
    const publication = usesPublication
      ? weatherProvider!.getPackedPublication!(WEATHER_TEX_W, WEATHER_TEX_H)
      : null;
    const providerBytes = usesPublication
      ? (publication?.current.bytes ?? null)
      : (weatherProvider?.getPackedTexture(WEATHER_TEX_W, WEATHER_TEX_H) ??
        null);
    const providerVersion =
      publication?.version ?? weatherProvider?.version ?? -1;
    const providerFlow = usesPublication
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
    const weatherView = ensureWeatherView(
      context,
      device,
      cache,
      weatherEnabled,
      providerBytes,
      providerVersion,
      lease,
      weatherProvider?.isPreparing === true && !weatherProvider.lastError,
      providerFlow,
      providerContentVersion,
      verticalEnabled ? publication?.current.vertical : undefined,
      populationsEnabled ? publication?.current.layers : undefined,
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
    // Requested is not bound. While the procedural map is still preparing, or
    // its preparation failed, `ensureWeatherView` binds the 1x1 fallback, and a
    // shader that read that texel as weather would draw maximum coverage
    // everywhere; float 64 therefore reads 1 only on a frame that binds a real
    // map, and the deck stays on global coverage until one is.
    const weatherMapApplied =
      weatherEnabled && cloudWeatherMapBound(cache, providerBytes);
    data[offset++] = weatherMapApplied ? 1.0 : 0.0; // 64 weatherMapEnabled
    // 65 weatherStrength — the global cloudCoverage folded in as a per-cell
    // multiplier (default coverage 0.5 → 1.0 neutral so the map's R drives directly).
    data[offset++] = (config.cloudCoverage ?? 0.5) * 2.0;
    // 66/67 — dual-lobe phase: back-scatter g and the forward/back blend, live
    // from `atmosphericConditions.clouds.phaseBackG` and `.phaseBlend`.
    data[offset++] = config.cloudPhaseBackG ?? -0.3; // 66 phaseG2
    data[offset++] = config.cloudPhaseBlend ?? 0.7; // 67 phaseBlend
    // 68-71 weatherTexBounds — global equirect (radians): minLon, minLat, lonRange, latRange.
    data[offset++] = -Math.PI;
    data[offset++] = -Math.PI / 2.0;
    data[offset++] = 2.0 * Math.PI;
    data[offset++] = Math.PI;
    // 72 — forward-scatter g. The Henyey-Greenstein forward peak at g = 0.85 is
    // about 1.8 times the peak at g = 0.8, which is what gives a strong silver
    // lining toward the sun.
    data[offset++] = config.cloudPhaseForwardG ?? 0.85; // 72 phaseG1 (config: .phaseForwardG)
    // 73 — ambient intensity: the sky and ground fill on the shadow side, from
    // `.ambientIntensity`. The eclipse factor applies here too. `skyAmbientColor`
    // at 80-82 and `groundAmbientColor` at 84-86 are fixed constants that track no
    // scene light on any path — the `ambientLutMode` route replaces only their hue
    // and chroma and keeps their nominal brightness — so this scalar is the only
    // lever the deck's ambient has. Dimming the direct term alone leaves a fully
    // lit ambient deck glowing over a darkened world at totality.
    data[offset++] = applyEclipseCloudDimming(
      config.cloudAmbientIntensity ?? 1.5,
      eclipseCloudFactor,
    ); // 73 ambientIntensity
    // 74 — the `qualityFlags` bitfield. Bits 0, 1, 2, 3 and 10 and the
    // multi-scatter octave field are assembled by `buildCloudQualityBlock`,
    // which documents each one; bits 8, 9 and 11 are folded in further down,
    // where their modes are resolved.
    data[offset++] = qualityBlock.qualityFlags; // 74 qualityFlags
    // 75 — curl-warp amplitude. At 0 the shader's `curlAmplitude > 0.0` guard
    // skips the baked-path detail-erosion warp entirely, and
    // `config.cloudCurlAmplitude` is the only thing that raises it: the tier
    // presets leave their own `curlAmplitude` at 0, so curl is a property of the
    // configuration rather than of the tier. The warp perturbs only where the
    // detail texture is sampled, and that erosion is subtractive, so it can carve
    // wispier edges but never add density.
    data[offset++] = config.cloudCurlAmplitude ?? 0.0; // 75 curlAmplitude
    // 76 — the shared temporal phase. The low 4 bits carry the Bayer and cone
    // 16-phase sequence and all 6 bits drive the animated interleaved-gradient
    // noise. The full-resolution cinematic path stores zero so its spatial noise
    // stays deterministic and cannot sparkle with no history to average it.
    cache.frameCounter = (cache.frameCounter + 1) & 63;
    data[offset++] = halfResActive ? cache.frameCounter : 0; // 76 frameCounter
    // 77 — curl-noise swirl wavelength in noise space, read only while
    // `curlAmplitude` is above 0. The default of 2.0 is about the base-shape
    // feature scale.
    data[offset++] = config.cloudCurlFrequency ?? 2.0; // 77 curlFrequency
    // 78 — light-march step scale. The live-noise and cinematic paths march the
    // full light ray; the lower baked tiers halve it for cheaper shadowing. This
    // slot must have exactly ONE source: `CloudTierPreset.lightSampleScale`. A
    // local `noiseSource === LIVE || tier >= 3` test would re-derive what the
    // preset already states, and the preset's values reproduce that expression
    // exactly at every tier and at the escape hatch.
    data[offset++] = qualityBlock.lightSampleScale; // 78 lightSampleScale
    // 79 — mean-preserving erosion floor, read on the baked path only. An explicit
    // override wins; otherwise the tier decides, low tiers being fibrous at 0.10
    // and the higher tiers puffy at 0.18.
    data[offset++] = qualityBlock.erosionStrength; // 79 erosionStrength
    // 80-83 — sky ambient: blue, lighting cloud tops.
    data[offset++] = 0.5; // 80
    data[offset++] = 0.65; // 81
    data[offset++] = 0.95; // 82
    data[offset++] = 0; // 83 pad
    // 84-87 — ground-bounce ambient: warm grey, lighting cloud bottoms.
    data[offset++] = 0.35; // 84
    data[offset++] = 0.34; // 85
    data[offset++] = 0.3; // 86
    data[offset++] = 0; // 87 pad
    // Time of day, keyed on the local sun elevation, that is `sunDir` dotted
    // with local up at the camera, rather than on raw ECEF Y. The horizon haze
    // tint (92-94) reads it.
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
    const todT = e * e * (3.0 - 2.0 * e); // smoothstep(0, 0.35, sinElev)
    // 88-90 — pad. No march variant reads these floats: the march evaluates the
    // sun colour per sample from the local sun elevation (`cloudLocalSunlight`).
    data[offset++] = 0; // 88 pad
    data[offset++] = 0; // 89 pad
    data[offset++] = 0; // 90 pad
    // 91 — aerial-perspective strength, from `config.cloudAerialStrength`. At 1.0
    // the horizon haze is applied in full at the 60 km scale the shader assumes;
    // at 0 it is off.
    data[offset++] = config.cloudAerialStrength ?? 1.0; // 91 aerialStrength
    // 92-94 — horizon inscatter haze tint. Distant clouds blend toward this so
    // they fade into the sky instead of popping. Keyed on the same local sun
    // elevation (todT) as the sun color: warm orange-grey at the horizon (twilight
    // band) -> desaturated sky-blue at day. This roughly tracks the rendered sky's
    // horizon color so far clouds dissolve into it rather than a fixed blue.
    //
    // The tint is an addend rather than a scale: `ProceduralClouds.wgsl` computes
    // `mix(toneMapped, cloud.aerialColor, aerial)`, so the `aerial` fraction of
    // every deck pixel is this colour irrespective of the deck's own radiance. It
    // models the skylight in-scattered between camera and cloud, and that
    // inscatter dims with the sky it comes from, so the eclipse factor applies
    // here too. Left undimmed, a distant deck keeps a full-brightness horizon tint
    // at totality and the deck's measured brightness ratio is biased upward by
    // `aerial * (1 - F) * A / H(1)`. A factor of 1.0 is bit-exact, so a
    // non-eclipse frame is unaffected.
    //
    // Named rather than inlined so the dimming is greppable in a built bundle:
    // every literal in this block is a float, and esbuild normalises those.
    const dimAerialTint = (channel: number): number =>
      applyEclipseCloudDimming(channel, eclipseCloudFactor);
    data[offset++] = dimAerialTint(0.8 + (0.62 - 0.8) * todT); // 92 R (warm 0.80 -> day 0.62)
    data[offset++] = dimAerialTint(0.62 + (0.72 - 0.62) * todT); // 93 G (warm 0.62 -> day 0.72)
    data[offset++] = dimAerialTint(0.5 + (0.85 - 0.5) * todT); // 94 B (warm 0.50 -> day 0.85)
    data[offset++] = 0; // 95 pad
    // 96-100 — shape scale, exposure and the three multiple-scattering decay
    // terms, all live dials whose defaults are the values the shader would
    // otherwise hard-code.
    const cloudPuffSize = config.cloudPuffSize ?? 0.45;
    data[offset++] = cloudPuffSize; // 96 puffSize
    cache.iblPuffSize = cloudPuffSize;
    data[offset++] = config.cloudExposure ?? 0.22; // 97 exposure
    data[offset++] = config.cloudMsDecayScatter ?? 0.5; // 98 msDecayA
    data[offset++] = config.cloudMsDecayExtinction ?? 0.5; // 99 msDecayB
    data[offset++] = config.cloudMsDecayPhase ?? 0.85; // 100 msDecayC
    // 101-104 — the per-genus vertical-density profile. `config.cloudType` selects
    // a {@link CloudTypeProfile}; cumulus resolves to the billowy shape at density
    // scale 1.0, which is the shader's baseline gradient.
    const profile = CloudTypeProfile.get(config.cloudType ?? CloudType.CUMULUS);
    const cumulusProfile = CloudTypeProfile.get(CloudType.CUMULUS);
    const cumulusBase = cumulusProfile.baseDensity; // 0.7
    const cumulusExtinction = cumulusProfile.extinction; // 0.6
    data[offset++] = profile.shape; // 101 profileShape (0 SLAB / 1 BILLOWY / 2 TOWER)
    data[offset++] = cumulusBase > 0 ? profile.baseDensity / cumulusBase : 1.0; // 102 profileDensityScale (CUMULUS=1.0)
    // 103 — per-genus optical extinction, normalised against cumulus at 0.6 so
    // cumulus resolves to 1.0, mirroring how `profileDensityScale` at 102 is
    // normalised. The shader multiplies `cloud.absorptionCoeff` by this, so thin
    // genera such as cirrus at 0.167× absorb less and read wispier, while dense
    // genera such as cumulonimbus at 1.583× absorb more and read as darker, more
    // opaque cores.
    data[offset++] =
      cumulusExtinction > 0 ? profile.extinction / cumulusExtinction : 1.0; // 103 profileExtinction (CUMULUS=1.0)
    data[offset++] =
      profile.shape === CloudTypeProfile.CloudHeightGradientShape.TOWERING_ANVIL
        ? 1.0
        : 0.0; // 104 anvilBias
    // 105/106 — camera near and far, so the shader can reverse the renderer-wide
    // log depth for occlusion. Same source as AerialPerspective uses.
    data[offset++] = frameState.camera?.frustum?.near ?? 1.0; // 105 nearPlane
    data[offset++] = frameState.camera?.frustum?.far ?? 1e8; // 106 farPlane
    // 107 — how strongly the weather map's green, blue and alpha channels, which
    // carry genus, base altitude and density bias, modulate the cloud model. A
    // neutral map cell of (0.5, 0, 0.5) in those channels is a no-op at any
    // strength, so a red-only map behaves the same at every setting; 0 reduces the
    // map to its red coverage channel.
    data[offset++] = config.cloudWeatherChannelStrength ?? 1.0; // 107 weatherChannelStrength
    // 108-111 — atmosphere-LUT coupling modes. The ambient mode defaults to the
    // analytic path, a constant ambient, which the shader selects when the mode
    // float is 0. The aerial mode does NOT: it defaults to the analytic
    // heuristic term BELOW the band edge and to the physical LUT path at or
    // above it, so an unset dial writes 108 = 1 there. The `qualityFlags` bits
    // 8 and 9 carry the same
    // on/off state; the mode floats make it legible from the shader side.
    // `atmosphereThickness` has to match the LUT bake, so the transmittance
    // v-lookup lands on the right row.
    const globeForLut = config as unknown as {
      cloudAerialMode?: string;
      cloudAmbientSource?: string;
    };
    // The promotion clause. An explicit `cloudAerialMode` always wins, in
    // both directions: `"physical"` turns the LUT path on wherever the user asks
    // for it, and any other explicit string keeps the analytic term even above
    // the band edge. Only an UNSET dial consults the default, which is
    // `shouldDefaultPhysicalAerial` — above the band edge the heuristic term
    // saturates its `clamp(midDist / 60000, 0, 0.85)` for every pixel, so the
    // LUT path is the correct default there; read that predicate for why it
    // keys on altitude alone.
    //
    // "Unset" is TWO spellings, not one. A duck-typed config
    // may simply declare no dial, and the public `CloudVolumetrics` dial spells
    // the same state `"auto"` — it is spread onto the config verbatim, so
    // without the second arm the clause above would be unreachable through the
    // public API. Each of the enum's three values is named here, at the one
    // place the decision is made, so `"heuristic"` is honoured deliberately
    // rather than as the residue of "not physical"; an unrecognised string
    // still falls to the analytic term, as it always has.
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
    data[offset++] = 111000.0; // 110 atmosphereThickness (matches the LUT bake)
    data[offset++] = 0.0; // 111 pad

    // 112-119 — multi-deck bounds share the per-genus deck assignment table.
    // Regional single-column heights use the first row as a conservative
    // envelope; the original layer bounds remain the missing-data fallback.
    const deckBounds = CloudTypeProfile.CloudDeck.bounds as number[][];
    data[offset++] = multiDeckOn ? 1.0 : 0.0; // 112 multiDeck
    data[offset++] = 0.0; // 113 pad
    data[offset++] = deckBounds[0][0]; // 114 deckBoundsLow.x  (LOW bottom)
    data[offset++] = deckBounds[0][1]; // 115 deckBoundsLow.y  (LOW top)
    data[offset++] = deckBounds[1][0]; // 116 deckBoundsMid.x  (MID bottom)
    data[offset++] = deckBounds[1][1]; // 117 deckBoundsMid.y  (MID top)
    data[offset++] = deckBounds[2][0]; // 118 deckBoundsHigh.x (HIGH bottom)
    data[offset++] = deckBounds[2][1]; // 119 deckBoundsHigh.y (HIGH top)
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

    // 120-127 — the camera-relative high-precision march: the relative-to-eye
    // high/low split of the same camera world position that feeds
    // `cloud.cameraPosition`. All eight floats are written every frame, but the
    // shader reads them only inside the CLOUD_QF_HIGH_PRECISION branch. The branch
    // is on unless it is explicitly disabled, which returns the march to the
    // direct shell-intersection form.
    const highPrecisionOn =
      (config as unknown as { cloudHighPrecision?: boolean })
        .cloudHighPrecision !== false;
    // Encode the camera world position into a high/low f32 pair so the shader can
    // subtract the large high term before applying the small low refinement, which
    // is what keeps the subtraction from cancelling into noise.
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
      // With no camera the split has nothing to encode; the branch that reads it
      // cannot run either.
      data[offset++] = 0.0; // 120
      data[offset++] = 0.0; // 121
      data[offset++] = 0.0; // 122
      data[offset++] = 0.0; // 123 pad
      data[offset++] = 0.0; // 124
      data[offset++] = 0.0; // 125
      data[offset++] = 0.0; // 126
      data[offset++] = 0.0; // 127 pad
    }

    // 128-131 — mammatus, the pendulous pouches on a cloud's underside. At a
    // strength of 0 the shader's `mammatusFactor()` returns 1.0 immediately and the
    // remaining floats are never read past that guard.
    const globeMamma = config as unknown as {
      cloudMammatusStrength?: number;
      cloudMammatusScale?: number;
      cloudMammatusDepth?: number;
    };
    data[offset++] = globeMamma.cloudMammatusStrength ?? 0.0; // 128 mammatusStrength (0 = off)
    data[offset++] = globeMamma.cloudMammatusScale ?? 1.0; // 129 mammatusScale (pouch size)
    data[offset++] = globeMamma.cloudMammatusDepth ?? 0.25; // 130 mammatusDepth (underside band)
    data[offset++] = 0.0; // 131 pad

    // 132-135 — species and variety density shaping. At mode 0 the shader's
    // `speciesFactor()` returns 1.0 immediately and the remaining floats are never
    // read past that guard. `cloudSpecies` takes a genus-gated name, or
    // `cloudSpeciesMode` the numeric equivalent: "lenticularis" is mode 1, and
    // "fibratus" and "uncinus" are both mode 2, with uncinus adding the hook
    // through its parameter.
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
        speciesParamDefault = 0.0; // straight filaments
      } else if (n === "uncinus") {
        speciesMode = 2.0;
        speciesParamDefault = 1.0; // hooked fallstreaks
      }
    }
    data[offset++] = speciesMode; // 132 speciesMode (0 = off)
    data[offset++] = globeSpecies.cloudSpeciesStrength ?? 0.8; // 133 speciesStrength
    data[offset++] = globeSpecies.cloudSpeciesScale ?? 1.0; // 134 speciesScale
    data[offset++] = globeSpecies.cloudSpeciesParam ?? speciesParamDefault; // 135 speciesParam (uncinus hook)

    // 136-139 — the supplementary features asperitas, fluctus, arcus and virga, as
    // bounded density shaping. At mode 0 the shader's `featureFactor()` returns
    // 1.0 immediately and the remaining floats are never read past that guard.
    // `cloudFeature` takes a genus-gated name, or `cloudFeatureMode` the numeric
    // equivalent: "asperitas" is 1, "fluctus" and "kelvin-helmholtz" are 2,
    // "arcus" is 3, and "virga" and "praecipitatio" are both 4, praecipitatio
    // differing only in its parameter, which gives denser, further-reaching
    // streaks.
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
        featureParamDefault = 0.6; // breaking-wave shear
      } else if (n === "arcus") {
        featureMode = 3.0;
        featureParamDefault = 0.3; // shelf width
      } else if (n === "virga") {
        featureMode = 4.0;
        featureParamDefault = 0.0; // wispy trails
      } else if (n === "praecipitatio") {
        featureMode = 4.0;
        featureParamDefault = 1.0; // denser reaching streaks
      }
    }
    data[offset++] = featureMode; // 136 featureMode (0 = off)
    data[offset++] = globeFeature.cloudFeatureStrength ?? 0.8; // 137 featureStrength
    data[offset++] = globeFeature.cloudFeatureScale ?? 1.0; // 138 featureScale
    data[offset++] = globeFeature.cloudFeatureParam ?? featureParamDefault; // 139 featureParam

    // 140-143 — noctilucent and nacreous iridescent shading. At mode 0 the
    // shader's `specialShadeTint()` returns `vec3(1.0)` immediately, so the cloud
    // colour is multiplied by exactly 1.0 and the remaining floats are never read
    // past that guard. `cloudSpecial` takes a name, or `cloudSpecialShadeMode` the
    // numeric equivalent: "noctilucent" and "nlc" are 1, and "nacreous",
    // "polar-stratospheric" and "psc" are 2. This supplies only the shading; the
    // high-altitude deck itself is placed through the multi-deck high bounds.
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
        specialParamDefault = 0.5; // moderate spectral cycling
      }
    }
    data[offset++] = specialShadeMode; // 140 specialShadeMode (0 = off)
    data[offset++] = globeSpecial.cloudSpecialShadeStrength ?? 0.8; // 141 specialShadeStrength
    data[offset++] = globeSpecial.cloudSpecialShadeScale ?? 1.0; // 142 specialShadeScale
    data[offset++] = globeSpecial.cloudSpecialShadeParam ?? specialParamDefault; // 143 specialShadeParam

    // 144-147 — two march dials that trade quality for cost at orbital distance.
    // `marchStepGrowth` at its default 1.0 gives the shader a growthExponent of 0,
    // so cloudMarchIntervalBoundary samples its near-weighted quadratic comb (not a
    // uniform one); `maxRayDistance` at 0 fails its `> 0.0` guard and the ray end
    // is untouched. `cloudMarchStepGrowth` is clamped to [1.0, 1.1]; above 1.0 the
    // comb grows exponentially so near samples stay crisp while far shell samples
    // coarsen. `cloudMaxRayDistance` is a distance in metres past which the view
    // march stops, where clouds are sub-pixel anyway. The WebGL cloud path is a
    // separate, simpler renderer and has no equivalent.
    const globeLod = config as unknown as {
      cloudMarchStepGrowth?: number;
      cloudMaxRayDistance?: number;
    };
    const marchStepGrowth = Math.min(
      1.1,
      Math.max(1.0, globeLod.cloudMarchStepGrowth ?? 1.0),
    );
    const maxRayDistance = Math.max(0.0, globeLod.cloudMaxRayDistance ?? 0.0);
    data[offset++] = marchStepGrowth; // 144 marchStepGrowth (1.0 = quadratic comb)
    data[offset++] = maxRayDistance; // 145 maxRayDistance (0 = off/infinite)
    data[offset++] = 0.0; // 146 pad
    data[offset++] = 0.0; // 147 pad

    // Origin rows are packed after the final density-domain realization.
    const densityOriginOffset = offset;
    offset += CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS;

    // 168-171 — per-genus morphology, carrying two {@link CloudTypeProfile} axes
    // into the shader: the fibrous or puffy erosion style, which becomes an
    // anisotropic wind-sheared filament carve so the cirrus family reads as ice
    // streaks rather than faint cumulus lobes, and the per-genus
    // Henyey-Greenstein `phaseG`, which becomes a forward-lobe offset because ice
    // scatters far more forward-peaked than water.
    //
    // Both are derived from the profile table rather than from separate public
    // dials, since `cloudType` is already the selector and the profile is what it
    // selects. Cumulus, the default genus, is puffy with a fibre strength of
    // exactly 0 and is its own phase reference, so both shader guards return their
    // unmodified expressions for it.
    const fibreMorphology = CloudTypeProfile.getFibreMorphology(
      config.cloudType ?? CloudType.CUMULUS,
    );
    data[offset++] = fibreMorphology.strength; // 168 genusFibreStrength (0 = PUFFY/off)
    data[offset++] = fibreMorphology.anisotropy; // 169 genusFibreAnisotropy (1 = isotropic)
    data[offset++] = fibreMorphology.shear; // 170 genusFibreShear (0 = no fallstreak tilt)
    data[offset++] = profile.phaseG - cumulusProfile.phaseG; // 171 genusPhaseDelta (CUMULUS = 0)

    // 172-175 — the tier lighting row, which is what gives `powderStrength`,
    // `isotropicFloor` and `ambientFloor` a uniform slot at all. They are
    // declared on `CloudTierPreset` and carry per-tier values, so without this
    // row they reach nothing and the tier table's lighting half is inert. The
    // shader consumer is still owed: it appends four floats to the tail of
    // `CloudUniforms` and replaces the hard-coded `powder = 0.5` literal in
    // `ProceduralClouds.wgsl`. These slot numbers are the contract with that
    // change. Until it lands the shader struct is shorter than the buffer,
    // which WebGPU permits and which is why the row moves no pixel.
    data[offset++] = qualityBlock.powderStrength; // 172 tierPowderStrength
    data[offset++] = qualityBlock.isotropicFloor; // 173 tierIsotropicFloor
    data[offset++] = qualityBlock.ambientFloor; // 174 tierAmbientFloor
    data[offset++] = 0.0; // 175 pad

    // Fold the two LUT-coupling bits into `qualityFlags` at slot 74, already
    // packed above. Bits 8 and 9 are set only while the corresponding mode is on,
    // so with both off the shader's gates stay closed.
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
    // Bit 11 selects the multi-deck march; clear, the shader takes the
    // single-shell branch.
    if (multiDeckOn) {
      data[74] = data[74] | CLOUD_QF_MULTI_DECK;
    }
    // Bit 12 selects the high-precision march, which is on unless
    // `cloudHighPrecision` is explicitly false; clear, the shell intersection is
    // computed in single-part f32.
    if (highPrecisionOn) {
      data[74] = data[74] | CLOUD_QF_HIGH_PRECISION;
    }
    // Bit 13 selects the planet-scale density domain, and only a realized baked
    // resource can supply it; the live-noise fallback keeps its own formula.
    // Unlike the high-precision bit this one has no public override; the debug
    // realization override below is the way to flip it in isolation.
    //
    // The condition is bit 0 of the block's own flags, which carries exactly the
    // fact the deleted local `noiseBakedBit` carried — the tier asked for baked
    // noise AND the bake is resident — read back from the single producer rather
    // than re-derived at this site. Reading it off the flags also makes the
    // dependency between bits 0 and 13 explicit: 13 is never set without 0.
    if ((qualityBlock.qualityFlags & CLOUD_QF_NOISE_BAKED) !== 0) {
      data[74] = data[74] | CLOUD_QF_PLANET_DENSITY;
    }
    // After every fold above, so the record describes the word the shader reads.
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
    // 176-179: the flow age, its enable flag, the current-snapshot weight and the previous flow age.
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
    // Density phases are reduced in CPU doubles before upload. Geographic
    // transport supplies bounded ECEF deltas at each probe instead of adding
    // the legacy global X/Z scroll a second time.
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

    // Statistics prepare after the first real cloud draw. Weather and time are
    // lookup inputs, so they do not invalidate this material distribution.
    const typedBufferBefore = cache.typedWeather!.buffer;
    cache.typedWeather!.prepare(
      publication?.current,
      cache.weatherTransitionRequested
        ? (weatherTransition.previous ?? undefined)
        : undefined,
      cache.weatherPopulationsRequested,
      frameState.frameNumber,
      config.cloudWeatherMaterials === true &&
        weatherView === cache.weatherView,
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
            readonly asyncResources?: import("./AsyncResourceMonitor.js").AsyncResourceMonitor;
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
        ? getVerticalDensityProducerSource
        : getDensityProducerSource;
      if (cache.densityCache && !cache.densityCache.usesSource(source)) {
        cache.densityCache.destroy();
        cache.densityCache = null;
      }
      cache.densityCache ??= new CloudDensityCache(
        device,
        source,
        (
          context as CesiumGraphicsContext & {
            readonly asyncResources?: import("./AsyncResourceMonitor.js").AsyncResourceMonitor;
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
        ? getVerticalDeepShadowProducerSource
        : getDeepShadowProducerSource;
      if (cache.deepShadowCache && !cache.deepShadowCache.usesSource(source)) {
        cache.deepShadowCache.destroy();
        cache.deepShadowCache = null;
      }
      cache.deepShadowCache ??= new CloudDeepShadowCache(
        device,
        source,
        (
          context as CesiumGraphicsContext & {
            readonly asyncResources?: import("./AsyncResourceMonitor.js").AsyncResourceMonitor;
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

    const marchFormat = halfResActive
      ? CLOUD_HALF_FORMAT
      : context._canvasFormat || "bgra8unorm";
    const marchPipeline = selectCloudMarchPipeline(
      context,
      cache,
      marchFormat,
      cloudProgressiveStartupRequested(config),
    );
    cache.pipeline = halfResActive ? null : marchPipeline;
    cache.halfPipeline = halfResActive ? marchPipeline : null;
    const emitsHalfMarch =
      halfResActive &&
      marchPipeline &&
      !cache.usingStartupPreview &&
      cache.reconstructionEnabled;
    cache.halfEmitPipeline = emitsHalfMarch
      ? requestCloudMarchPipeline(context, cache, CLOUD_HALF_FORMAT, true, {
          selectedDefinesHi: cache.selectedMarchDefinesHi,
          selectedDefinesExt: cache.selectedMarchDefinesExt,
        })
      : null;
    if (emitsHalfMarch) {
      // The emitting variant of the recipe the ladder is climbing to compiles
      // in the same frames as the simpler variant that draws meanwhile, so the
      // switch to it does not wait for a second compile. The result is never
      // bound or stored, and an emitting request leaves the selected variant
      // and the mask and shadow modules alone.
      requestCloudMarchPipeline(context, cache, CLOUD_HALF_FORMAT, true);
    }
    if (!marchPipeline) {
      cache.spatialRootBridge?.cancel();
      markCloudTemporalInactive(cache);
      stages.endStage(CloudCpuStage.PACK);
      packStageOpen = false;
      return finishNegativeCloudFrameAttempt(attempt, "resource-not-ready");
    }

    // `noise` (the 3D shape/detail views + sampler) was resolved up-front so the
    // qualityFlags noiseSource bit reflects the same-frame baked state.

    // Resolve the atmosphere-LUT views: the real textures when a mode is on and
    // the LUTs are allocated, 1×1 black placeholders otherwise. They are bound
    // unconditionally at 9, 10 and 11 so the bind-group layout never forks, and
    // the shader gates the samples.
    const lutViews = ensureCloudLutViews(
      device,
      context,
      cache,
      aerialLutOn || ambientLutOn,
      lease,
    );

    verifyCloudMutationLease(cache, lease);
    device.queue.writeBuffer(cache.uniformBuffer!, 0, data);
    const lightingBudgetUniform = cache.contributionLightingActive
      ? cache.lightingBudget!.buffer!
      : cache.uniformBuffer!;
    const materialFlowBuffer = cache.materialFlow.prepare(
      device,
      geographicFlow,
      frameState.frameNumber,
    );
    const weatherTransitionBindings =
      (cache.selectedMarchDefinesHi &
        ShaderDefineHi.CLOUD_WEATHER_TRANSITION) !==
      0
        ? cache.weatherTransition?.prepare(
            device,
            weatherTransition.previous,
            frameState.frameNumber,
            cache.weatherVerticalRequested,
            cache.weatherPopulationsRequested,
          )
        : undefined;
    const uniformEpoch: CloudMainUniformEpoch = Object.freeze({
      serial: ++cache.uniformEpochSerial,
      buffer: cache.uniformBuffer!,
      offset: 0 as const,
      byteLength: CLOUD_UNIFORM_BYTES,
      frameNumber: frameState.frameNumber,
      device,
      resourceGeneration: lease.resourceGeneration,
      preparationLease: lease,
    });
    const nonColorBindings: CloudNonColorBindings = Object.freeze({
      depth: depthTextureView,
      mainSampler: cache.sampler!,
      uniform: uniformEpoch,
      weatherView,
      weatherSampler: cache.weatherSampler!,
      shapeView: noise.shapeView,
      detailView: noise.detailView,
      noiseSampler: noise.sampler,
      skyView: lutViews.skyView,
      multipleScatter: lutViews.multipleScatter,
      transmittance: lutViews.transmittance,
      lutSampler: cache.lutSampler!,
      densityMomentsView,
      materialFlowBuffer,
      weatherTransition: weatherTransitionBindings,
      weatherMaterialBuffer: cache.typedWeather!.buffer!,
      occupancyView,
      occupancyUniformBuffer,
      weatherBoundsBuffer: weatherBoundsBuffer ?? materialFlowBuffer,
      densityCacheView,
      densityCacheUniform,
      deepShadowView,
      deepShadowUniform,
      lightingBudgetUniform,
    });

    let candidateSpatialFamily: CloudSpatialProxyBridgeFamily | null = null;
    if (
      spatialRequested &&
      isViewFeatureResourcesCurrent(attempt.view, context) &&
      !cache.reconstructionEnabled &&
      config.cloudReusePrimaryIntegral !== true &&
      typeof context.enqueueAfterCommandEncoderSubmit === "function" &&
      typeof context.scheduleCloudResourceDestroy === "function"
    ) {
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
      candidateSpatialFamily = cache.spatialRootBridge.prepare({
        device,
        resourceGeneration: lease.resourceGeneration,
        frameNumber: frameState.frameNumber,
        scope: context,
        viewKey: attempt.view!,
        config: spatialOptions,
        source: PROCEDURAL_CLOUDS_SOURCE,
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
    } else if (spatialRequested) {
      cache.spatialRootBridge?.cancel();
    }
    // Lock one family before the current mask or visible pass can be encoded.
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

    // Optional pipelines never gate the first useful or requested-quality draw.
    const primaryReuseRequested =
      captureRequested &&
      config.cloudReusePrimaryIntegral === true &&
      cache.executeSerial > 0 &&
      !cache.usingStartupPreview;
    let reuseEmitDepth = false;
    if (
      primaryReuseRequested &&
      halfResActive &&
      cache.reconstructionEnabled &&
      cache.attachmentsEnabled &&
      cache.halfView
    ) {
      const targetsReady =
        resolveCloudInverseCurrentVpRte(
          temporalReprojectionSupported,
          us?.inverseProjection,
          us?.inverseView,
        ) &&
        ensureCloudAttachmentResources(
          device,
          cache,
          cache.halfWidth,
          cache.halfHeight,
          cache.halfView,
          lease,
        );
      reuseEmitDepth = targetsReady && cloudReconstructionVariantReady(cache);
    }
    const reuseRequested =
      primaryReuseRequested && (!cache.reconstructionEnabled || reuseEmitDepth);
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
        )
      : null;
    const reuseOwner =
      reuseRequested && !halfResActive
        ? (cache.primaryReuse ??= new CloudPrimaryReuseResources(device))
        : null;
    const reuseCompositePipeline =
      reuseOwner?.getPipeline(context, context._canvasFormat || "bgra8unorm") ??
      null;
    const reuseReady =
      !!reuseMarchPipeline && (halfResActive || !!reuseCompositePipeline);
    let reusedPrimary = false;
    let reusedPrimaryDepth = false;
    let primaryColorView: GPUTextureView | null = null;

    const executeLate = (
      lateColorTextureView: GPUTextureView,
      lateDepthTextureView: GPUTextureView,
      outputView: GPUTextureView,
      lateEncoder: GPUCommandEncoder,
    ): boolean => {
      const colorTextureView = lateColorTextureView;
      const depthTextureView = lateDepthTextureView;
      const encoder = lateEncoder;
      const spatialDraw = spatialFamily?.forEncoder(encoder, colorTextureView);
      if (spatialFamily && !spatialDraw) {
        return false;
      }
      const bindGroup =
        spatialDraw?.bindGroup ??
        getOrCreateCloudMainBindGroup(
          device,
          cache,
          colorTextureView,
          depthTextureView,
          nonColorBindings.weatherView,
          nonColorBindings.shapeView,
          nonColorBindings.detailView,
          nonColorBindings.noiseSampler,
          {
            skyView: nonColorBindings.skyView,
            multipleScatter: nonColorBindings.multipleScatter,
            transmittance: nonColorBindings.transmittance,
          },
          lease,
          nonColorBindings,
        );
      let shadowStageOpen = false;
      let compositeStageOpen = false;
      let temporalStageOpen = false;
      try {
        // The sun-view Beer shadow map, opted into through `config.cloudCastShadows`.
        // With it off, `shadowActive` stays false, the real map is never rendered, and
        // consumers read the 1×1 placeholder at transmittance 1. With it on, the cloud
        // optical depth is rasterized from the sun's orthographic view into
        // `cache.shadowView` using the same `CloudUniforms`, weather and noise the
        // visible march uses, so the cast shadow tracks the rendered field exactly.
        // The sun-view projection is stashed on the cache for the consumers; the globe
        // terrain reads the previous frame's, while aerial perspective and fog read
        // this frame's.
        cache.shadowActive = false;
        cache.shadowCascadeActive = false;
        // Publish the cast-shadow strength through the same cache seam
        // `shadowAbsorption` travels through, and do it unconditionally so a frame
        // that skips the shadow block cannot leave a stale value behind. It tracks the
        // directional share of the surviving illumination, not the scene-light factor:
        // scaling the strength by the scene factor gives shadowed ground
        // `F * (1 - 0.65F)`, which peaks at F = 0.769 above its un-eclipsed value, so
        // a shadowed patch would brighten as the eclipse deepened. See
        // `Scene/EclipseCloudResponse.js` for the derivation. It is exactly 1.0
        // outside an eclipse.
        stages.beginStage(CloudCpuStage.SHADOW);
        shadowStageOpen = true;
        if (config.cloudCastShadows === true) {
          const shadowOk = ensureShadowResources(device, cache, lease);
          if (!shadowOk) {
            // Cast shadows are on but the map could not allocate, so the placeholder
            // is used and nothing is shadowed. Reported unconditionally because it
            // indicates a real allocation failure.
            console.error(
              `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow map allocation failed; falling back to no-shadow placeholder.`,
            );
          } else {
            // The footprint centre is the camera's WGS84 geodetic surface point. A
            // radial projection onto a 6378137 m sphere instead lands up to about
            // 21.4 km off in the radial direction at the poles, which at a low sun
            // swings the whole ±60 km footprint tens of kilometres away from the
            // ground the camera is looking at.
            const cpx = camPos?.x ?? 0;
            const cpy = camPos?.y ?? 0;
            const cpz = camPos?.z ?? 0;
            const sdx = sunDir?.x ?? 0;
            const sdy = sunDir?.y ?? 1;
            const sdz = sunDir?.z ?? 0;
            const frameOk = computeCloudShadowFrame(
              cache.shadowFrame,
              cpx,
              cpy,
              cpz,
              sdx,
              sdy,
              sdz,
              CLOUD_SHADOW_FOOTPRINT_M,
              WGS84_EQUATORIAL_RADIUS,
              WGS84_POLAR_RADIUS,
            );
            if (!frameOk) {
              // A degenerate camera or sun input would otherwise upload a meaningless
              // projection that every consumer then samples.
              console.error(
                `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow sun-view frame is degenerate; leaving the shadow map inert this frame.`,
              );
            }
            // The absolute matrix stays published for the planar scene modes, whose
            // globe fragments carry no ECEF camera-relative position.
            writeCloudShadowViewProjection(
              cache.shadowSunViewVP,
              0,
              cache.shadowFrame,
            );
            // `CloudShadowUniforms` holds the camera-relative inverse view-projection
            // in floats 0-15, so the shadow fragment shader reconstructs a
            // camera-relative column point and stays in the same relative-to-eye frame
            // as the visible march, and the sun direction plus the light-step count in
            // floats 16-19.
            writeCloudShadowInverseViewProjectionRelativeToEye(
              cache.shadowUniformData,
              0,
              cache.shadowFrame,
              cpx,
              cpy,
              cpz,
            );
            cache.shadowUniformData[16] = sdx;
            cache.shadowUniformData[17] = sdy;
            cache.shadowUniformData[18] = sdz;
            cache.shadowUniformData[19] = CLOUD_SHADOW_LIGHT_STEPS;
            device.queue.writeBuffer(
              cache.shadowUniformBuffer!,
              0,
              cache.shadowUniformData,
            );
            cache.shadowAbsorption = 0.04; // matches CloudUniforms.absorptionCoeff

            const shadowBindGroup = getOrCreateCloudShadowBindGroup(
              device,
              cache.shadowBindGroups,
              0,
              cache.shadowBindGroupLayout!,
              cache.uniformBuffer!,
              weatherView,
              cache.weatherSampler!,
              noise.shapeView,
              noise.detailView,
              noise.sampler,
              cache.shadowUniformBuffer!,
              0,
              CLOUD_SHADOW_UNIFORM_BYTES,
              materialFlowBuffer,
              nonColorBindings.occupancyView,
              nonColorBindings.occupancyUniformBuffer,
              nonColorBindings.densityCacheView,
              nonColorBindings.densityCacheUniform,
              nonColorBindings.deepShadowView,
              nonColorBindings.deepShadowUniform,
              nonColorBindings.weatherTransition,
              nonColorBindings.weatherMaterialBuffer,
            );
            const shadowPass = encoder.beginRenderPass(
              timedCloudPass(context, {
                label: "CloudShadow map pass",
                colorAttachments: [
                  {
                    view: cache.shadowView!,
                    clearValue: { r: 0, g: 0, b: 0, a: 0 },
                    loadOp: "clear",
                    storeOp: "store",
                  },
                ],
              }),
            );
            shadowPass.setPipeline(cache.shadowPipeline!);
            shadowPass.setBindGroup(0, shadowBindGroup);
            shadowPass.draw(3);
            shadowPass.end();
            // A degenerate frame leaves the map inert rather than publishing an
            // identity projection every consumer would then sample as a real shadow.
            cache.shadowActive = frameOk;
            // The single Beer shadow map is one pass, at this resolution.
            counters.shadowPassCount++;
            counters.shadowSize = cache.shadowSize;

            // The opt-in three-cascade atlas, additive on top of the single map that
            // aerial perspective and fog keep reading: three geometrically split
            // cascades rendered into a stacked 512×1536 atlas the globe terrain
            // samples. Each cascade reuses the single-map pipeline with its own
            // footprint and march-step count, fed from a 256-aligned slice of the
            // cascade uniform buffer.
            if (config.cloudShadowCascades === true) {
              const cascadeOk = ensureCascadeResources(device, cache);
              if (!cascadeOk) {
                // Cascades are on but the atlas could not allocate, so
                // `shadowCascadeActive` stays false and the globe falls back to the
                // single map. Reported unconditionally because it indicates a real
                // allocation failure.
                console.error(
                  `[CesiumJS:webgpu:ctx-${context.id ?? "?"}] Cloud shadow cascade atlas allocation failed; falling back to single beer-shadow-map.`,
                );
              } else {
                const cud = cache.shadowCascadeUniformData;
                for (let ci = 0; ci < CLOUD_SHADOW_CASCADE_COUNT; ci++) {
                  const base = ci * CLOUD_SHADOW_CASCADE_STRIDE_FLOATS;
                  const fwd = cache.shadowCascadeVP.subarray(
                    ci * 16,
                    ci * 16 + 16,
                  );
                  // Reuse the shared invVP scratch region (cud[base..base+15]) as the
                  // per-cascade inverse VP the shadow FS reconstructs columns from.
                  const invVP = cud.subarray(base, base + 16);
                  // Each cascade is the same geodetic-centred sun frame at a tighter
                  // half-extent. The fragment shader reconstructs camera-relative
                  // columns from its own inverse view-projection, while the forward
                  // matrix stays absolute for the planar-mode consumer branch.
                  const cascadeFrame = cache.shadowCascadeFrames[ci];
                  computeCloudShadowFrame(
                    cascadeFrame,
                    cpx,
                    cpy,
                    cpz,
                    sdx,
                    sdy,
                    sdz,
                    CLOUD_SHADOW_CASCADE_FOOTPRINTS_M[ci],
                    WGS84_EQUATORIAL_RADIUS,
                    WGS84_POLAR_RADIUS,
                  );
                  writeCloudShadowViewProjection(fwd, 0, cascadeFrame);
                  writeCloudShadowInverseViewProjectionRelativeToEye(
                    invVP,
                    0,
                    cascadeFrame,
                    cpx,
                    cpy,
                    cpz,
                  );
                  cud[base + 16] = sdx;
                  cud[base + 17] = sdy;
                  cud[base + 18] = sdz;
                  cud[base + 19] = CLOUD_SHADOW_CASCADE_STEPS[ci];
                }
                device.queue.writeBuffer(
                  cache.shadowCascadeUniformBuffer!,
                  0,
                  cud,
                );

                const cascadePass = encoder.beginRenderPass(
                  timedCloudPass(context, {
                    label: "CloudShadow cascade atlas pass",
                    colorAttachments: [
                      {
                        view: cache.shadowCascadeView!,
                        clearValue: { r: 0, g: 0, b: 0, a: 0 },
                        loadOp: "clear",
                        storeOp: "store",
                      },
                    ],
                  }),
                );
                cascadePass.setPipeline(cache.shadowPipeline!);
                for (let ci = 0; ci < CLOUD_SHADOW_CASCADE_COUNT; ci++) {
                  // Tile ci occupies rows [ci*512, (ci+1)*512) of the atlas; the
                  // full-screen triangle fills the viewport, so each tile gets a full
                  // [0,1] UV reconstruction against its own cascade inverse VP.
                  cascadePass.setViewport(
                    0,
                    ci * CLOUD_SHADOW_SIZE,
                    CLOUD_SHADOW_SIZE,
                    CLOUD_SHADOW_SIZE,
                    0,
                    1,
                  );
                  const cascadeBindGroup = getOrCreateCloudShadowBindGroup(
                    device,
                    cache.shadowBindGroups,
                    ci + 1,
                    cache.shadowBindGroupLayout!,
                    cache.uniformBuffer!,
                    weatherView,
                    cache.weatherSampler!,
                    noise.shapeView,
                    noise.detailView,
                    noise.sampler,
                    cache.shadowCascadeUniformBuffer!,
                    ci * CLOUD_SHADOW_CASCADE_STRIDE_BYTES,
                    CLOUD_SHADOW_UNIFORM_BYTES,
                    materialFlowBuffer,
                    nonColorBindings.occupancyView,
                    nonColorBindings.occupancyUniformBuffer,
                    nonColorBindings.densityCacheView,
                    nonColorBindings.densityCacheUniform,
                    nonColorBindings.deepShadowView,
                    nonColorBindings.deepShadowUniform,
                    nonColorBindings.weatherTransition,
                    nonColorBindings.weatherMaterialBuffer,
                  );
                  cascadePass.setBindGroup(0, cascadeBindGroup);
                  cascadePass.draw(3);
                }
                cascadePass.end();
                cache.shadowCascadeActive = frameOk;
                // The atlas is one render pass carrying `CLOUD_SHADOW_CASCADE_COUNT`
                // viewport-scoped draws. Counting it as one pass and recording the
                // tile count separately keeps `shadowPassCount` comparable with the
                // profiler's pass ledger.
                counters.shadowPassCount++;
                counters.shadowCascadeSize = cache.shadowCascadeSize;
                counters.shadowCascadeCount = CLOUD_SHADOW_CASCADE_COUNT;
              }
            }
          }
        }
        stages.endStage(CloudCpuStage.SHADOW);
        shadowStageOpen = false;
        stages.beginStage(CloudCpuStage.COMPOSITE);
        compositeStageOpen = true;

        if (
          halfResActive &&
          cache.halfView &&
          cache.halfPipeline &&
          cache.upscalePipeline &&
          cache.upscaleBindGroupLayout &&
          cache.upscaleUniformBuffer &&
          cache.upscaleSampler
        ) {
          // Attachment resources are resolved before the march: the transform check
          // and the allocation sit above the raymarch because the emitting variant
          // needs contract slot 1 to exist as a colour attachment of the march pass
          // itself. With the attachment stage off, neither call runs.
          const attachmentStageActive =
            cache.attachmentsEnabled && !!cache.halfView;
          let attachmentsReady = false;
          if (attachmentStageActive) {
            const attachmentTransformValid = resolveCloudInverseCurrentVpRte(
              temporalReprojectionSupported,
              us?.inverseProjection,
              us?.inverseView,
            );
            attachmentsReady =
              attachmentTransformValid &&
              (!reusedPrimary ||
                !cache.reconstructionEnabled ||
                reusedPrimaryDepth) &&
              ensureCloudAttachmentResources(
                device,
                cache,
                cache.halfWidth,
                cache.halfHeight,
                cache.halfView,
                lease,
              );
          }
          // The emitting march runs only when both halves of the handshake built. A
          // half-applied variant — a march emitting into a target no producer reads,
          // or a producer expecting a slot the march never wrote — is never encoded,
          // and the frame falls back to the estimator path instead.
          const emitReconstruction =
            attachmentsReady && cloudReconstructionVariantReady(cache);

          // Half-resolution path, first pass: raymarch into the half-size rgba16float
          // target, cleared to transparent so non-cloud texels stay at 0, with the
          // shader emitting premultiplied cloud colour and alpha. When emitting, the
          // same pass also writes contract slot 1 from the march's own per-sample
          // accumulation, so the depth is a by-product of one traversal rather than a
          // second march.
          if (!reusedPrimary) {
            const halfPass = encoder.beginRenderPass(
              timedCloudPass(context, {
                label: "ProceduralClouds half-res pass",
                colorAttachments: emitReconstruction
                  ? [
                      {
                        view: cache.halfView,
                        clearValue: { r: 0, g: 0, b: 0, a: 0 },
                        loadOp: "clear" as const,
                        storeOp: "store" as const,
                      },
                      {
                        view: cache.attachmentViews[
                          CLOUD_MARCH_EMITTED_SLOT - 1
                        ]!,
                        // The contract's own sentinel: a texel the triangle somehow
                        // misses must read "no cloud", never distance zero.
                        clearValue:
                          CLOUD_OWNED_ATTACHMENTS[CLOUD_MARCH_EMITTED_SLOT - 1]
                            .clearValue,
                        loadOp: "clear" as const,
                        storeOp: "store" as const,
                      },
                    ]
                  : [
                      {
                        view: cache.halfView,
                        clearValue: { r: 0, g: 0, b: 0, a: 0 },
                        loadOp: "clear" as const,
                        storeOp: "store" as const,
                      },
                    ],
              }),
            );
            halfPass.setPipeline(
              emitReconstruction
                ? cache.halfEmitPipeline!
                : (spatialDraw?.mainPipeline ?? cache.halfPipeline),
            );
            halfPass.setBindGroup(0, bindGroup);
            halfPass.draw(3); // full-screen triangle
            halfPass.end();
            cache.reconstructionEmittedThisFrame = emitReconstruction;
          }

          // The reconstruction attachment producer. It runs between the raymarch and
          // the temporal resolve, so a consumer can read the set inside the resolve
          // without anything being reordered, and it writes front and
          // transmittance-weighted cloud depth, screen-space motion with its validity
          // flag, and the depth/coverage moment pair.
          //
          // With `attachmentsEnabled` false this block does not run at all: no target
          // is allocated and no pass is encoded. With it on but `reconstructionEnabled`
          // clear, the producer writes and the counters report while the upscale still
          // reads what it read before, which is the produced-but-unconsumed state.
          // With both on, the march wrote slot 1 itself, this pass reads it and writes
          // the remaining two, and the resolve below validates history against the set.
          //
          // A usable current inverse view-projection-relative-to-eye is required:
          // without it the per-pixel ray direction is meaningless and every channel
          // would be noise. Orthographic and morph frames therefore produce no
          // attachments until reconstruction carries a per-pixel ray origin.
          if (attachmentStageActive) {
            if (attachmentsReady && cache.attachmentUniformBuffer) {
              const attachmentCurrentCamera = us?.cameraPosition ?? camPos;
              const attachmentPreviousCamera = us?.previousCameraPosition;
              // Only the velocity channel needs history. Depth and moments are well
              // defined on a frame that has none — first use, a reset, a teleport — so
              // a missing previous transform marks velocity invalid rather than
              // suppressing the whole set.
              const attachmentReprojectionValid =
                matrix4IsFinite(us?.previousViewProjectionRelativeToEye) &&
                cloudCameraPairIsFinite(
                  attachmentCurrentCamera,
                  attachmentPreviousCamera,
                );
              const inputs =
                cache.attachmentUniformInputs as MutableCloudAttachmentUniformInputs;
              inputs.previousViewProjectionRelativeToEye =
                attachmentReprojectionValid
                  ? (us?.previousViewProjectionRelativeToEye ?? null)
                  : null;
              inputs.inverseCurrentViewProjectionRelativeToEye =
                scratchInverseCurrentViewProjectionRelativeToEye;
              // The same encoded high/low camera split the primary march packed into
              // slots 120-127, so both derive the planet centre from one origin.
              inputs.encodedCameraHighX = data[120];
              inputs.encodedCameraHighY = data[121];
              inputs.encodedCameraHighZ = data[122];
              inputs.encodedCameraLowX = data[124];
              inputs.encodedCameraLowY = data[125];
              inputs.encodedCameraLowZ = data[126];
              inputs.cameraGeodeticHeight =
                frameState.camera?.positionCartographic?.height ?? 0.0;
              // Both operands are JS numbers (f64); only the per-frame-small result
              // is down-cast when the packer writes it.
              inputs.cameraDeltaX = attachmentReprojectionValid
                ? attachmentCurrentCamera!.x - attachmentPreviousCamera!.x
                : 0.0;
              inputs.cameraDeltaY = attachmentReprojectionValid
                ? attachmentCurrentCamera!.y - attachmentPreviousCamera!.y
                : 0.0;
              inputs.cameraDeltaZ = attachmentReprojectionValid
                ? attachmentCurrentCamera!.z - attachmentPreviousCamera!.z
                : 0.0;
              // Slot 145 is the resolved far cap (0 means "no cap"). Dividing the
              // moment pair by zero would publish NaN, so an uncapped march
              // normalizes by the planetary fallback instead.
              inputs.depthNormalizationMeters =
                data[145] > 0.0
                  ? data[145]
                  : CLOUD_ATTACHMENT_DEFAULT_DEPTH_NORMALIZATION_METERS;
              inputs.width = cache.halfWidth;
              inputs.height = cache.halfHeight;
              inputs.reprojectionValid = attachmentReprojectionValid;
              inputs.deckBottom = config.cloudLayerBottom ?? 1500.0;
              inputs.deckTop = config.cloudLayerTop ?? 4000.0;
              inputs.deckLowBottom = deckBounds[0][0];
              inputs.deckLowTop = deckBounds[0][1];
              inputs.deckMidBottom = deckBounds[1][0];
              inputs.deckMidTop = deckBounds[1][1];
              inputs.deckHighBottom = deckBounds[2][0];
              inputs.deckHighTop = deckBounds[2][1];
              inputs.multiDeck = multiDeckOn;
              inputs.generation = cache.attachmentGeneration.generation;
              packCloudAttachmentUniforms(cache.attachmentUniformData, inputs);
              device.queue.writeBuffer(
                cache.attachmentUniformBuffer,
                0,
                cache.attachmentUniformData,
              );

              // The emitting variant's target list starts at contract slot 2, because
              // slot 1 was already written by the march this pass reads it from. Both
              // lists come from the contract table, so the pipeline's formats and the
              // attachment list cannot disagree.
              //
              // The pass label below is spelled out rather than routed through
              // `CLOUD_ATTACHMENT_PASS_LABEL` because the observability check reads
              // the encode sites as source text; the constant and the literal are
              // pinned equal by `cloud-reconstruction-attachments.spec.mjs`.
              const producedAttachments = emitReconstruction
                ? CLOUD_EMITTED_ATTACHMENTS
                : CLOUD_OWNED_ATTACHMENTS;
              const producedViewOffset = emitReconstruction ? 1 : 0;
              const attachmentPass = encoder.beginRenderPass(
                timedCloudPass(context, {
                  label: "CloudReconstructionAttachments pass",
                  // Every target is cleared, so a texel the full-screen triangle
                  // somehow misses reads as no cloud, no motion and no variance
                  // rather than as the previous generation's contents.
                  colorAttachments: producedAttachments.map((spec, index) => ({
                    view: cache.attachmentViews[index + producedViewOffset]!,
                    clearValue: spec.clearValue,
                    loadOp: "clear" as const,
                    storeOp: "store" as const,
                  })),
                }),
              );
              attachmentPass.setPipeline(
                emitReconstruction
                  ? cache.attachmentEmitPipeline!
                  : cache.attachmentPipeline!,
              );
              attachmentPass.setBindGroup(
                0,
                emitReconstruction
                  ? cache.attachmentEmitBindGroup!
                  : cache.attachmentBindGroup!,
              );
              attachmentPass.draw(3); // full-screen triangle
              attachmentPass.end();
              cache.attachmentRenderedThisFrame = true;

              counters.attachmentWidth = cache.halfWidth;
              counters.attachmentHeight = cache.halfHeight;
              counters.attachmentPixels = cache.halfWidth * cache.halfHeight;
              // The contract set is always three targets; what changes with the
              // variant is which pass wrote each one, not how many exist.
              counters.attachmentCount = cache.attachmentViews.length;
              counters.attachmentGeneration =
                cache.attachmentGeneration.generation;
              counters.reconstructionEmitted = emitReconstruction ? 1 : 0;
              counters.reconstructionProducerTargets =
                producedAttachments.length;
            }
          }

          // The temporal resolve, between the raymarch and the upscale. It reprojects
          // the previous accumulated history through the relative-to-eye
          // `previousViewProjectionRelativeToEye`, clamps it to the axis-aligned
          // bounding box of the current 3×3 freshly marched neighbourhood to reject
          // ghosting, blends, and writes the new accumulated history. The upscale then
          // reads that history instead of the raw half-resolution march. With temporal
          // off the whole block is skipped.
          let upscaleSourceView: GPUTextureView = cache.halfView;
          if (
            temporalActive &&
            cache.temporalPipeline &&
            cache.temporalBindGroupLayout &&
            cache.temporalUniformBuffer &&
            cache.temporalSampler &&
            cache.temporalHistoryView[0] &&
            cache.temporalHistoryView[1] &&
            cache.temporalBindGroups[0] &&
            cache.temporalBindGroups[1]
          ) {
            stages.beginStage(CloudCpuStage.TEMPORAL);
            temporalStageOpen = true;
            const readIdx = cache.temporalRead & 1;
            const writeIdx = readIdx ^ 1;
            const writeView = cache.temporalHistoryView[writeIdx]!;

            // Compare against the last frame that actually wrote cloud history rather
            // than against `UniformState`'s immediately preceding scene frame. That
            // catches culling and disable gaps and tier re-entry, while leaving
            // ordinary bounded camera motion accepted.
            const previousVpRte = us?.previousViewProjectionRelativeToEye;
            const inverseProjection = us?.inverseProjection;
            const inverseView = us?.inverseView;
            const currentCamera = us?.cameraPosition ?? camPos;
            const previousCamera = us?.previousCameraPosition;
            // The previous transform is checked here rather than inside the helper:
            // the temporal resolve cannot run without it, while the attachment
            // producer can, since its velocity channel carries its own validity flag.
            const inverseCurrentVpRteValid =
              matrix4IsFinite(previousVpRte) &&
              resolveCloudInverseCurrentVpRte(
                temporalReprojectionSupported,
                inverseProjection,
                inverseView,
              );

            // Written out rather than routed through `cloudCameraPairIsFinite` so
            // TypeScript still narrows both operands for the delta below.
            const transformsValid =
              inverseCurrentVpRteValid &&
              currentCamera !== undefined &&
              previousCamera !== undefined &&
              Number.isFinite(currentCamera.x) &&
              Number.isFinite(currentCamera.y) &&
              Number.isFinite(currentCamera.z) &&
              Number.isFinite(previousCamera.x) &&
              Number.isFinite(previousCamera.y) &&
              Number.isFinite(previousCamera.z);
            // Both operands are JS numbers (f64). Only the per-frame-small result is
            // down-cast when written to the uniform buffer.
            const cameraDeltaX = transformsValid
              ? currentCamera.x - previousCamera.x
              : 0.0;
            const cameraDeltaY = transformsValid
              ? currentCamera.y - previousCamera.y
              : 0.0;
            const cameraDeltaZ = transformsValid
              ? currentCamera.z - previousCamera.z
              : 0.0;
            const layerBottom = config.cloudLayerBottom ?? 1500.0;
            const layerTop = config.cloudLayerTop ?? 4000.0;
            const historySample = cache.temporalHistorySample;
            historySample.frameNumber = frameState.frameNumber;
            historySample.temporalActive = true;
            historySample.transformValid = transformsValid;
            historySample.cameraX = currentCamera?.x ?? 0.0;
            historySample.cameraY = currentCamera?.y ?? 0.0;
            historySample.cameraZ = currentCamera?.z ?? 0.0;
            historySample.sceneMode = frameState.mode;
            historySample.morphing = frameState.mode === SceneMode.MORPHING;
            historySample.projectionType = temporalProjectionOrthographic
              ? 1
              : 0;
            historySample.deckBottom = layerBottom;
            historySample.deckTop = layerTop;
            historySample.multiDeck = multiDeckOn;

            const temporalResetReasons =
              classifyCloudTemporalHistoryReset(
                cache.temporalHistoryState,
                historySample,
              ) | cache.temporalHistoryPendingResetReasons;
            cache.temporalHistoryPendingResetReasons = 0;
            // The per-frame history verdict, recorded on the same branches that
            // maintain the lifetime totals so the two cannot disagree. `historyReset`
            // follows `temporalHistoryResetCount` exactly and marks only the
            // rejections that started a new generation, so a persistent reason such as
            // an in-progress morph does not read as a fresh reset every frame.
            counters.historyResetReasons = temporalResetReasons;
            if (temporalResetReasons !== 0) {
              cache.temporalFirstFrame = true;
              counters.historyRejected = 1;
              if (
                cloudTemporalResetStartsGeneration(
                  cache.temporalHistoryLatchedResetReasons,
                  temporalResetReasons,
                )
              ) {
                cache.temporalHistoryGeneration++;
                cache.temporalHistoryResetCount++;
                counters.historyReset = 1;
              }
              cache.temporalHistoryLatchedResetReasons |= temporalResetReasons;
            } else if (!cache.temporalFirstFrame) {
              cache.temporalHistoryAcceptedFrames++;
              cache.temporalHistoryLatchedResetReasons = 0;
              counters.historyAccepted = 1;
            }
            cache.temporalHistoryResetReasons = temporalResetReasons;

            // Pack TemporalUniforms (60 floats — byte-locked to
            // CloudTemporalResolve.wgsl). Clear first so a missing transform cannot
            // reuse stale matrix values from an earlier valid frame.
            const td = cache.temporalUniformData;
            td.fill(0.0);
            let to = 0;
            // previousViewProjectionRelativeToEye (mat4, 16), column-major.
            if (matrix4IsFinite(previousVpRte)) {
              for (let i = 0; i < 16; i++) {
                td[to++] = previousVpRte[i];
              }
            } else {
              to += 16;
            }
            // inverseCurrentViewProjectionRelativeToEye (mat4, 16).
            if (inverseCurrentVpRteValid) {
              for (let i = 0; i < 16; i++) {
                td[to++] = scratchInverseCurrentViewProjectionRelativeToEye[i];
              }
            } else {
              to += 16;
            }
            // encodedCameraHighAndBlend (vec4). Reuse the primary march's exact
            // high/low split so both paths share one camera origin.
            td[to++] = data[120];
            td[to++] = data[121];
            td[to++] = data[122];
            td[to++] = Math.max(
              1 / 16,
              Math.min(1, cloudPreset.temporalUpdateFraction || 1 / 8),
            );
            // encodedCameraLowAndHeight (vec4): low split + CPU-f64 WGS84 height.
            td[to++] = data[124];
            td[to++] = data[125];
            td[to++] = data[126];
            td[to++] = frameState.camera?.positionCartographic?.height ?? 0.0;
            // cameraDeltaAndWidth (vec4).
            td[to++] = cameraDeltaX;
            td[to++] = cameraDeltaY;
            td[to++] = cameraDeltaZ;
            td[to++] = cache.halfWidth;
            // primaryDeckAndResolutionY (vec4).
            td[to++] = layerBottom;
            td[to++] = layerTop;
            td[to++] = cache.halfHeight;
            td[to++] = 0.0;
            // Low and middle multi-deck bounds.
            td[to++] = deckBounds[0][0];
            td[to++] = deckBounds[0][1];
            td[to++] = deckBounds[1][0];
            td[to++] = deckBounds[1][1];
            // High bounds + topology/history-validity flags.
            td[to++] = deckBounds[2][0];
            td[to++] = deckBounds[2][1];
            td[to++] = multiDeckOn ? 1.0 : 0.0;
            td[to++] = cache.temporalFirstFrame ? 1.0 : 0.0;
            // Probe-visible diagnostics (the shader does not branch on this row).
            td[to++] = cache.temporalHistoryGeneration;
            td[to++] = temporalResetReasons;
            td[to++] = frameState.frameNumber;
            td[to++] = 0.0;
            device.queue.writeBuffer(cache.temporalUniformBuffer, 0, td);

            // Consumption is gated on the attachments having been produced this frame
            // through `attachmentRenderedThisFrame`, not merely on their being
            // allocated. A frame whose producer was skipped — no usable inverse
            // transform, or a culled march — would otherwise validate this frame's
            // history against the previous frame's motion vectors.
            const consumeReconstruction =
              cache.reconstructionEnabled &&
              cache.attachmentRenderedThisFrame &&
              ensureCloudTemporalConsumeBindGroups(device, cache, lease);
            const temporalBindGroup = consumeReconstruction
              ? cache.temporalConsumeBindGroups[readIdx]!
              : cache.temporalBindGroups[readIdx]!;
            const temporalPass = encoder.beginRenderPass(
              timedCloudPass(context, {
                label: "CloudTemporalResolve pass",
                colorAttachments: [
                  {
                    view: writeView,
                    // No clear: the shader writes every texel (full-screen triangle).
                    loadOp: "load",
                    storeOp: "store",
                  },
                ],
              }),
            );
            temporalPass.setPipeline(
              consumeReconstruction
                ? cache.temporalConsumePipeline!
                : cache.temporalPipeline,
            );
            temporalPass.setBindGroup(0, temporalBindGroup);
            temporalPass.draw(3);
            temporalPass.end();
            cache.reconstructionConsumedThisFrame = consumeReconstruction;
            counters.reconstructionConsumed = consumeReconstruction ? 1 : 0;

            // The upscale reads the freshly-written, accumulated history.
            upscaleSourceView = writeView;
            // Ping-pong the history: the next frame reads what this one wrote.
            cache.temporalRead = writeIdx;
            commitCloudTemporalHistoryState(
              cache.temporalHistoryState,
              historySample,
              true,
            );
            cache.temporalFirstFrame = false;
            stages.endStage(CloudCpuStage.TEMPORAL);
            temporalStageOpen = false;
          }

          // Pass 2/3: depth-aware bilateral upscale + composite over the scene → canvas.
          const ud = cache.upscaleUniformData;
          ud[0] = canvasW; // fullResolution.x
          ud[1] = canvasH; // fullResolution.y
          ud[2] = 1.0 / Math.max(canvasW, 1); // invFullResolution.x
          ud[3] = 1.0 / Math.max(canvasH, 1); // invFullResolution.y
          ud[4] = cache.halfWidth; // halfResolution.x
          ud[5] = cache.halfHeight; // halfResolution.y
          ud[6] = 1.0 / Math.max(cache.halfWidth, 1); // invHalfResolution.x
          ud[7] = 1.0 / Math.max(cache.halfHeight, 1); // invHalfResolution.y
          ud[8] = CLOUD_UPSCALE_DEPTH_SIGMA; // depthSigma
          ud[9] = 0;
          ud[10] = 0;
          ud[11] = 0;
          device.queue.writeBuffer(cache.upscaleUniformBuffer, 0, ud);

          const upscaleBindGroup = getOrCreateCloudUpscaleBindGroup(
            device,
            cache,
            upscaleSourceView,
            colorTextureView,
            depthTextureView,
            lease,
          );
          const upscalePass = encoder.beginRenderPass(
            timedCloudPass(context, {
              label: "CloudUpscale composite pass",
              colorAttachments: [
                {
                  view: outputView,
                  loadOp: "load",
                  storeOp: "store",
                },
              ],
            }),
          );
          upscalePass.setPipeline(cache.upscalePipeline);
          upscalePass.setBindGroup(0, upscaleBindGroup);
          upscalePass.draw(3);
          upscalePass.end();
        } else if (
          reusedPrimary &&
          primaryColorView &&
          reuseCompositePipeline &&
          reuseOwner
        ) {
          const pass = encoder.beginRenderPass(
            timedCloudPass(context, {
              label: "CloudPrimaryReuse composite pass",
              colorAttachments: [
                { view: outputView, loadOp: "load", storeOp: "store" },
              ],
            }),
          );
          pass.setPipeline(reuseCompositePipeline);
          pass.setBindGroup(
            0,
            reuseOwner.getBindGroup(colorTextureView, primaryColorView),
          );
          pass.draw(3);
          pass.end();
        } else {
          // Full-resolution path: march straight into the output view.
          const pass = encoder.beginRenderPass(
            timedCloudPass(context, {
              label: "ProceduralClouds pass",
              colorAttachments: [
                {
                  view: outputView,
                  loadOp: "load",
                  storeOp: "store",
                },
              ],
            }),
          );
          pass.setPipeline(spatialDraw?.mainPipeline ?? cache.pipeline!);
          pass.setBindGroup(0, bindGroup);
          pass.draw(3); // full-screen triangle
          pass.end();
        }

        stages.endStage(CloudCpuStage.COMPOSITE);
        compositeStageOpen = false;
        // The one place the march and its composite are both encoded.
        //>>includeStart('debug', pragmas.debug);
        if (
          cache.firstDrawElapsedMs === undefined &&
          cache.startupStartedAt !== undefined
        ) {
          cache.firstDrawElapsedMs = performance.now() - cache.startupStartedAt;
          cache.firstDrawUsedPreview = cache.usingStartupPreview;
        }
        //>>includeEnd('debug');
        cache.startupPreviewDrawn ||= cache.usingStartupPreview;
        cache.executeSerial++;
        return true;
      } finally {
        if (temporalStageOpen) {
          stages.endStage(CloudCpuStage.TEMPORAL);
        }
        if (shadowStageOpen) {
          stages.endStage(CloudCpuStage.SHADOW);
        }
        if (compositeStageOpen) {
          stages.endStage(CloudCpuStage.COMPOSITE);
        }
      }
    };

    const prepared: PreparedCloudFrame = Object.freeze({
      brand: preparedCloudFrameBrand,
      plan: planIdentity,
      attempt: lease.attempt,
      lease,
      device,
      resourceGeneration: lease.resourceGeneration,
      width: canvasW,
      height: canvasH,
      uniformEpoch,
      nonColorBindings,
      earlyMaskGroup,
      executeLate,
    });

    let receipt: CloudMaskReceipt | null = null;
    if (captureRequested) {
      const maskResource = ensureCloudMaskResources(
        device,
        cache,
        reuseReady && halfResActive ? cache.halfWidth : canvasW,
        reuseReady && halfResActive ? cache.halfHeight : canvasH,
        lease,
        reuseReady && !halfResActive,
        !reuseReady && !spatialFamily,
      );
      if ((reuseReady || spatialFamily || cache.maskPipeline) && maskResource) {
        if (currentCloudEncoder(context) !== encoder) {
          return finishNegativeCloudFrameAttempt(attempt, "encoder-mismatch");
        }
        primaryColorView = reuseReady
          ? halfResActive
            ? cache.halfView
            : maskResource.radianceView
          : null;
        const maskPass = encoder.beginRenderPass(
          timedCloudPass(context, {
            label: reuseReady
              ? "CloudPrimaryReuse march pass"
              : "ProceduralClouds transmittance-mask pass",
            colorAttachments: [
              ...(primaryColorView
                ? [
                    {
                      view: primaryColorView,
                      clearValue: { r: 0, g: 0, b: 0, a: 0 },
                      loadOp: "clear" as const,
                      storeOp: "store" as const,
                    },
                  ]
                : []),
              {
                view: maskResource.view,
                clearValue: { r: 1, g: 1, b: 1, a: 1 },
                loadOp: "clear",
                storeOp: "store",
              },
              ...(reuseReady && reuseEmitDepth
                ? [
                    {
                      view: cache.attachmentViews[
                        CLOUD_MARCH_EMITTED_SLOT - 1
                      ]!,
                      clearValue:
                        CLOUD_OWNED_ATTACHMENTS[CLOUD_MARCH_EMITTED_SLOT - 1]
                          .clearValue,
                      loadOp: "clear" as const,
                      storeOp: "store" as const,
                    },
                  ]
                : []),
            ],
          }),
        );
        maskPass.setPipeline(
          reuseReady
            ? reuseMarchPipeline!
            : (spatialFamily?.maskPipeline ?? cache.maskPipeline!),
        );
        maskPass.setBindGroup(
          0,
          spatialFamily ? spatialEarlyDraw!.bindGroup : earlyMaskGroup,
        );
        maskPass.draw(3);
        maskPass.end();
        reusedPrimary = reuseReady;
        reusedPrimaryDepth = reusedPrimary && reuseEmitDepth;
        cache.reconstructionEmittedThisFrame ||= reusedPrimaryDepth;
        cache.primaryReuseApplied = reusedPrimary;
        receipt = Object.freeze({
          brand: cloudMaskReceiptBrand,
          prepared,
          resource: maskResource,
          producerEncoder: encoder,
        });
        lease.receipt = receipt;
        lease.godRayFutureOpen = true;
        cache.currentMaskReceipt = receipt;
        cache.maskRenderedThisFrame = true;
        cache.maskFrameNumber = frameState.frameNumber;
        cache.maskReceiptGeneration = maskResource.generation;
      }
    }

    stages.pauseStage(CloudCpuStage.TOTAL, lease.attempt.totalGeneration);
    lease.attempt.totalPaused = true;
    const outcome: PreparedCloudFrameOutcome = Object.freeze({
      kind: "prepared",
      plan: planIdentity,
      prepared,
      receipt,
      maskView: receipt?.resource.view ?? null,
    });
    publishedCloudFrameOutcomes.add(outcome);
    lease.attempt.outcomePublished = true;
    return outcome;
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
