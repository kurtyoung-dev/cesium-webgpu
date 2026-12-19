/// <reference types="@webgpu/types" />
import { EncodedCartesian3, Matrix4 } from "@cesium/core";
import type { PackedWeatherCloudLayers } from "../../Scene/Weather/WeatherCloudLayers.js";
import type { PackedWeatherVertical } from "../../Scene/Weather/WeatherVerticalField.js";
import { CLOUD_AIR_LIGHT_FLOATS } from "./WebGPUCloudAirLight.js";
import type { CloudDeepShadowCache } from "./WebGPUCloudDeepShadowCache.js";
import type { CloudDensityCache } from "./WebGPUCloudDensityCache.js";
import { CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS } from "./WebGPUCloudDensityDomain.js";
import type { CloudDensityMomentsResources } from "./WebGPUCloudDensityMoments.js";
import type { CloudLightingBudget } from "./WebGPUCloudLightingBudget.js";
import type {
  CloudMaterialFlowField,
  CloudMaterialFlowResources,
} from "./WebGPUCloudMaterialFlow.js";
import type { CloudNoisePreparation } from "./WebGPUCloudNoisePreparation.js";
import type { CloudNoiseResources } from "./WebGPUCloudNoiseResources.js";
import {
  type CloudCpuStageAccumulator,
  type CloudFrameCounters,
  recordCloudPass,
} from "./WebGPUCloudObservability.js";
import type { CloudPrimaryReuseResources } from "./WebGPUCloudPrimaryReuse.js";
import {
  CLOUD_ATTACHMENT_DEFAULT_DEPTH_NORMALIZATION_METERS,
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
  type CloudAttachmentGeneration,
  type CloudAttachmentUniformInputs,
} from "./WebGPUCloudReconstructionAttachments.js";
import type {
  CloudRegionalResources,
  PreparedCloudRegionalState,
} from "./WebGPUCloudRegionalResources.js";
import type { CloudShadowBindGroupCache } from "./WebGPUCloudShadowBindGroupCache.js";
import {
  CLOUD_SHADOW_WGS84_A,
  CLOUD_SHADOW_WGS84_B,
  type CloudShadowFrame,
} from "./WebGPUCloudShadowFrame.js";
import type { CloudSpatialOccupancy } from "./WebGPUCloudSpatialOccupancy.js";
import type { WebGPUCloudToroidalClipmap } from "./WebGPUCloudToroidalClipmap.js";
import type { CloudSpatialProxyRootBridge } from "./WebGPUCloudSpatialProxyRootBridge.js";
import type {
  CloudTemporalHistorySample,
  CloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";
import type { CloudRealizationOverride } from "./WebGPUCloudTierPresets.js";
import type { CloudTypedWeather } from "./WebGPUCloudTypedWeather.js";
import { CLOUD_MATERIAL_FLOW_FLOATS } from "./WebGPUCloudUniformLayout.js";
import type { CloudWeatherBounds } from "./WebGPUCloudWeatherBounds.js";
import type {
  CloudWeatherTransitionBindings,
  CloudWeatherTransitionResources,
} from "./WebGPUCloudWeatherTransition.js";
import type { WebGPUPipelineRequestGuard } from "./WebGPUPipelineRequestGuard.js";
import { ShaderDefineHi } from "./WebGPUShaderDefines.js";
import type { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

// Float count of the `CloudUniforms` block. The layout is append-only: the WGSL
// struct and this count are two spellings of one memory image, so a slot may be
// renamed or repurposed in place but never moved, and new fields extend the
// tail.
export const CLOUD_GENUS_MORPHOLOGY_FLOATS = 4;
export const CLOUD_TIER_LIGHTING_FLOATS = 4;
export const CLOUD_UNIFORM_FLOATS =
  148 +
  CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS +
  CLOUD_GENUS_MORPHOLOGY_FLOATS +
  CLOUD_TIER_LIGHTING_FLOATS +
  CLOUD_MATERIAL_FLOW_FLOATS +
  CLOUD_AIR_LIGHT_FLOATS;
export const CLOUD_UNIFORM_BYTES = CLOUD_UNIFORM_FLOATS * 4;

// High-word define masks for the emitting march and the consuming resolve.
// Named once so no call site spells a bit inline, and so a spec can assert the
// renderer preprocesses with the axis the registry documents rather than with a
// literal that happens to match it today. A compile-time variant rather than a
// uniform is used because WGSL register allocation is static across a module.
export const CLOUD_MARCH_EMIT_DEFINES_HI =
  ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION as number;
export const CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI =
  ShaderDefineHi.CLOUD_RECONSTRUCTION_CONSUME as number;
export const CLOUD_MARCH_EMITTED_FORMAT: GPUTextureFormat =
  CLOUD_OWNED_ATTACHMENTS[CLOUD_MARCH_EMITTED_SLOT - 1].format;

export const WGS84_EQUATORIAL_RADIUS = CLOUD_SHADOW_WGS84_A;
export const WGS84_POLAR_RADIUS = CLOUD_SHADOW_WGS84_B;
export const WEATHER_TEX_W = 1440;
export const WEATHER_TEX_H = 721;

export const CLOUD_SHADOW_UNIFORM_FLOATS = 20;
export const CLOUD_SHADOW_UNIFORM_BYTES = CLOUD_SHADOW_UNIFORM_FLOATS * 4;
export const CLOUD_SHADOW_SIZE = 512;
export const CLOUD_PLANETARY_SHADOW_SIZE = 1024;
export const CLOUD_SHADOW_FORMAT: GPUTextureFormat = "r16float";
export const CLOUD_SHADOW_FOOTPRINT_M = 60000.0;
export const CLOUD_SHADOW_LIGHT_STEPS = 16;

export const CLOUD_SHADOW_CASCADE_COUNT = 3;
export const CLOUD_SHADOW_CASCADE_STRIDE_FLOATS = 64;
export const CLOUD_SHADOW_CASCADE_STRIDE_BYTES =
  CLOUD_SHADOW_CASCADE_STRIDE_FLOATS * 4;
export const CLOUD_SHADOW_CASCADE_FOOTPRINTS_M = [
  CLOUD_SHADOW_FOOTPRINT_M / 9.0,
  CLOUD_SHADOW_FOOTPRINT_M / 3.0,
  CLOUD_SHADOW_FOOTPRINT_M,
];
export const CLOUD_SHADOW_CASCADE_STEPS = [CLOUD_SHADOW_LIGHT_STEPS, 12, 8];

export const CLOUD_HALF_FORMAT: GPUTextureFormat = "rgba16float";
export const UPSCALE_UNIFORM_FLOATS = 16;
export const UPSCALE_UNIFORM_BYTES = UPSCALE_UNIFORM_FLOATS * 4;
export const CLOUD_UPSCALE_DEPTH_SIGMA = 5.0e-3;
export const CLOUD_TEMPORAL_FORMAT: GPUTextureFormat = CLOUD_HALF_FORMAT;
export const TEMPORAL_UNIFORM_FLOATS = 60;
export const TEMPORAL_UNIFORM_BYTES = TEMPORAL_UNIFORM_FLOATS * 4;

export const scratchEncodedCamera = new EncodedCartesian3();
export const scratchInverseViewRelativeToEye = new Matrix4();
export const scratchInverseCurrentViewProjectionRelativeToEye = new Matrix4();

export interface CloudLutViews {
  skyView: GPUTextureView;
  multipleScatter: GPUTextureView;
  transmittance: GPUTextureView;
}

export interface CloudMainBindGroupEntry {
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  colorView: GPUTextureView;
  depthView: GPUTextureView;
  mainSampler: GPUSampler;
  weatherView: GPUTextureView;
  weatherSampler: GPUSampler;
  shapeView: GPUTextureView;
  detailView: GPUTextureView;
  noiseSampler: GPUSampler;
  skyView: GPUTextureView;
  multipleScatterView: GPUTextureView;
  transmittanceView: GPUTextureView;
  lutSampler: GPUSampler;
  densityMomentsView: GPUTextureView;
  materialFlowBuffer: GPUBuffer;
  regionalView?: GPUTextureView;
  weatherTransition?: CloudWeatherTransitionBindings;
  weatherMaterialBuffer: GPUBuffer;
  occupancyView: GPUTextureView;
  occupancyUniformBuffer: GPUBuffer;
  weatherBoundsBuffer: GPUBuffer;
  densityCacheView: GPUTextureView;
  densityCacheUniform: GPUBuffer;
  densityCacheUniformSize: number;
  deepShadowView: GPUTextureView;
  deepShadowUniform: GPUBuffer;
  lightingBudgetUniform: GPUBuffer;
  bindGroup: GPUBindGroup;
}

export interface CloudUpscaleBindGroupEntry {
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  upscaleSourceView: GPUTextureView;
  colorView: GPUTextureView;
  depthView: GPUTextureView;
  sampler: GPUSampler;
  bindGroup: GPUBindGroup;
}

export const cloudAttemptBrand = Symbol("cloud-frame-attempt");
export const preparedCloudFrameBrand = Symbol("prepared-cloud-frame");
export const cloudMaskReceiptBrand = Symbol("cloud-mask-receipt");

export type CloudNegativeReason =
  | "feature-not-ready"
  | "missing-device"
  | "missing-encoder"
  | "missing-raw-color"
  | "missing-depth"
  | "culled"
  | "march-budget-exceeded"
  | "resource-not-ready"
  | "preparation-busy"
  | "encoder-mismatch"
  | "encoder-abandoned";

export interface CloudFrameAttempt {
  /** A queued shadow write may no longer publish for this released View. */
  shadowViewReleased?: boolean;
  readonly brand: typeof cloudAttemptBrand;
  readonly plan: object;
  readonly view: object | null;
  readonly context: CesiumGraphicsContext;
  readonly frameNumber: number;
  readonly cpuStages: CloudCpuStageAccumulator;
  readonly counters: CloudFrameCounters;
  cache: CloudCache | null;
  readonly busy: boolean;
  lease: CloudPreparationLease | null;
  totalGeneration: number;
  totalPaused: boolean;
  totalEnded: boolean;
  outcomePublished: boolean;
  finalized: boolean;
  originalError: unknown;
  negativeOutcome: NegativeCloudFrameOutcome | null;
}

export interface CloudMaskResourceEpoch {
  readonly generation: number;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly radianceTexture: GPUTexture | null;
  readonly radianceView: GPUTextureView | null;
  readonly width: number;
  readonly height: number;
  readonly device: GPUDevice;
  readonly resourceGeneration: number;
  destroyAttempted: boolean;
  terminal: boolean;
}

export interface CloudPreparationLease {
  readonly attempt: CloudFrameAttempt;
  readonly context: CesiumGraphicsContext;
  readonly device: GPUDevice;
  readonly resourceGeneration: number;
  readonly producerEncoder: GPUCommandEncoder;
  readonly pendingEncoders: Set<GPUCommandEncoder>;
  readonly submittedEncoders: Set<GPUCommandEncoder>;
  readonly abandonedEncoders: Set<GPUCommandEncoder>;
  readonly retiredMaskEpochs: Set<CloudMaskResourceEpoch>;
  cache: CloudCache | null;
  receipt: CloudMaskReceipt | null;
  shadowPrepared?: boolean;
  godRayFutureOpen: boolean;
  lateVisibleFutureOpen: boolean;
  usable: boolean;
  terminal: boolean;
}

export interface CloudMainUniformEpoch {
  readonly serial: number;
  readonly buffer: GPUBuffer;
  readonly offset: 0;
  readonly byteLength: number;
  readonly frameNumber: number;
  readonly device: GPUDevice;
  readonly resourceGeneration: number;
  readonly preparationLease: CloudPreparationLease;
}

export interface CloudNonColorBindings {
  readonly depth: GPUTextureView;
  readonly mainSampler: GPUSampler;
  readonly uniform: CloudMainUniformEpoch;
  readonly weatherView: GPUTextureView;
  readonly weatherSampler: GPUSampler;
  readonly shapeView: GPUTextureView;
  readonly detailView: GPUTextureView;
  readonly noiseSampler: GPUSampler;
  readonly skyView: GPUTextureView;
  readonly multipleScatter: GPUTextureView;
  readonly transmittance: GPUTextureView;
  readonly lutSampler: GPUSampler;
  readonly densityMomentsView: GPUTextureView;
  readonly materialFlowBuffer: GPUBuffer;
  readonly regionalView?: GPUTextureView;
  readonly weatherTransition?: CloudWeatherTransitionBindings;
  readonly weatherMaterialBuffer: GPUBuffer;
  readonly occupancyView: GPUTextureView;
  readonly occupancyUniformBuffer: GPUBuffer;
  readonly weatherBoundsBuffer: GPUBuffer;
  readonly densityCacheView: GPUTextureView;
  readonly densityCacheUniform: GPUBuffer;
  readonly densityCacheUniformSize?: number;
  readonly deepShadowView: GPUTextureView;
  readonly deepShadowUniform: GPUBuffer;
  readonly lightingBudgetUniform: GPUBuffer;
}

/** Inputs from one successful visible march, consumed on the same encoder. */
export interface CloudFogLayer {
  readonly color: GPUTextureView;
  readonly range: GPUTextureView;
  /** Zero for a dense march, otherwise the 1-based checkerboard slot. */
  readonly bayerSlot: number;
  readonly encoder: GPUCommandEncoder;
}

/** Per-composition output. Never retained on the long-lived cloud cache. */
export interface CloudFogCapture {
  layer?: CloudFogLayer;
}

export interface PreparedCloudFrame {
  readonly brand: typeof preparedCloudFrameBrand;
  readonly plan: object;
  readonly attempt: CloudFrameAttempt;
  readonly lease: CloudPreparationLease;
  readonly device: GPUDevice;
  readonly resourceGeneration: number;
  readonly width: number;
  readonly height: number;
  readonly uniformEpoch: CloudMainUniformEpoch;
  readonly nonColorBindings: CloudNonColorBindings;
  readonly earlyMaskGroup: GPUBindGroup;
  readonly executeLate: (
    colorView: GPUTextureView,
    depthView: GPUTextureView,
    outputView: GPUTextureView,
    encoder: GPUCommandEncoder,
    fog?: CloudFogCapture,
  ) => boolean;
}

export interface CloudMaskReceipt {
  readonly brand: typeof cloudMaskReceiptBrand;
  readonly prepared: PreparedCloudFrame;
  readonly resource: CloudMaskResourceEpoch;
  readonly producerEncoder: GPUCommandEncoder;
}

export type PreparedCloudFrameOutcome = {
  readonly kind: "prepared";
  readonly plan: object;
  readonly prepared: PreparedCloudFrame;
  readonly receipt: CloudMaskReceipt | null;
  readonly maskView: GPUTextureView | null;
};

export type NegativeCloudFrameOutcome = {
  readonly kind: "negative";
  readonly plan: object;
  readonly reason: CloudNegativeReason;
  readonly maskView: null;
  readonly attempt: CloudFrameAttempt | null;
};

export type CloudFrameOutcome =
  PreparedCloudFrameOutcome | NegativeCloudFrameOutcome;

export const openCloudPreparationLeases = new WeakMap<
  CesiumGraphicsContext,
  CloudPreparationLease
>();
export const openCloudFrameAttempts = new WeakMap<
  CesiumGraphicsContext,
  CloudFrameAttempt
>();
export const cloudFrameAttempts = new WeakSet<CloudFrameAttempt>();
export const publishedCloudFrameOutcomes =
  new WeakSet<PreparedCloudFrameOutcome>();

export function matrix4IsFinite(
  matrix: ArrayLike<number> | undefined,
): boolean {
  if (!matrix || matrix.length < 16) {
    return false;
  }
  for (let index = 0; index < 16; index++) {
    if (!Number.isFinite(matrix[index])) {
      return false;
    }
  }
  return true;
}

export function matrix4HasNonZeroEntry(matrix: ArrayLike<number>): boolean {
  for (let index = 0; index < 16; index++) {
    if (matrix[index] !== 0.0) {
      return true;
    }
  }
  return false;
}

// Composes inverse(P * Vrot) = inverse(Vrot) * inverse(P) from the camera's
// rotation transpose and inverse projection without general 4x4 inversion.
export function resolveCloudInverseCurrentVpRte(
  supported: boolean,
  inverseProjection: ArrayLike<number> | undefined,
  inverseView: ArrayLike<number> | undefined,
): boolean {
  if (
    !supported ||
    !matrix4IsFinite(inverseProjection) ||
    !matrix4IsFinite(inverseView) ||
    !matrix4HasNonZeroEntry(inverseProjection as Matrix4)
  ) {
    return false;
  }
  Matrix4.clone(inverseView as Matrix4, scratchInverseViewRelativeToEye);
  scratchInverseViewRelativeToEye[12] = 0.0;
  scratchInverseViewRelativeToEye[13] = 0.0;
  scratchInverseViewRelativeToEye[14] = 0.0;
  Matrix4.multiply(
    scratchInverseViewRelativeToEye,
    inverseProjection as Matrix4,
    scratchInverseCurrentViewProjectionRelativeToEye,
  );
  return matrix4IsFinite(scratchInverseCurrentViewProjectionRelativeToEye);
}

export function cloudCameraPairIsFinite(
  currentCamera: { x: number; y: number; z: number } | undefined,
  previousCamera: { x: number; y: number; z: number } | undefined,
): boolean {
  return (
    currentCamera !== undefined &&
    previousCamera !== undefined &&
    Number.isFinite(currentCamera.x) &&
    Number.isFinite(currentCamera.y) &&
    Number.isFinite(currentCamera.z) &&
    Number.isFinite(previousCamera.x) &&
    Number.isFinite(previousCamera.y) &&
    Number.isFinite(previousCamera.z)
  );
}

/** One asynchronous cloud shadow pipeline request and the inputs it was made for. */
export interface CloudShadowPipelineRequest {
  readonly device: GPUDevice;
  readonly module: GPUShaderModule;
  readonly layout: GPUBindGroupLayout;
  readonly clipmapLayout: GPUBindGroupLayout | null;
}

/** A rejected cloud shadow pipeline compile, reported once. */
export interface CloudShadowPipelineFailure {
  readonly module: GPUShaderModule;
  readonly error: unknown;
  reported: boolean;
}

export interface CloudCache {
  /**
   * The device every handle below was created on. The cache hangs off the
   * context, which survives device-loss recovery, so identity against the live
   * device is what separates a usable cache from one full of dead handles.
   * Null only before the first device-backed call populates the cache.
   */
  device: GPUDevice | null;
  pipeline: GPURenderPipeline | null;
  startupStartedAt?: number;
  firstDrawElapsedMs?: number;
  firstDrawUsedPreview?: boolean;
  startupPreviewDrawn: boolean;
  usingStartupPreview: boolean;
  selectedMarchPipeline: GPURenderPipeline | null;
  /** Color format of the selected ordinary march. */
  selectedMarchFormat: GPUTextureFormat | null;
  selectedMarchDefinesHi: number;
  selectedMarchDefinesExt: number;
  selectedMarchDefinesExt2?: number;
  /** Whether this frame's config set `cloudToroidalClipmap`. */
  toroidalClipmapRequested?: boolean;
  /**
   * The march's Ext2 bits for the opt-in features active this frame:
   * `CLOUD_TOROIDAL_CLIPMAP` and `CLOUD_CHECKERBOARD_MARCH`. Zero without them.
   */
  marchOptionDefinesExt2?: number;
  toroidalClipmap?: WebGPUCloudToroidalClipmap | null;
  /** Installed only while enhanced globe water owns reflection views. */
  releaseWaterReflection?: (view?: object) => void;
  marchPipelineLayoutClipmap?: GPUPipelineLayout | null;
  typedWeather: CloudTypedWeather | null;
  spatialRootBridge: CloudSpatialProxyRootBridge | null;
  weatherMaterialsRequested: boolean;
  realizedPreviewSourceOff: boolean;
  /** The frame permits the full-quality single-deck march (`cloudSingleDeckSpecialization`). */
  singleDeckSpecialization: boolean;
  spatialOccupancy: CloudSpatialOccupancy | null;
  spatialOccupancyActive: boolean;
  weatherBounds: CloudWeatherBounds | null;
  weatherBoundsActive: boolean;
  densityCache: CloudDensityCache | null;
  densityCacheActive: boolean;
  primaryDensityActive: boolean;
  lightingBudget: CloudLightingBudget | null;
  contributionLightingActive: boolean;
  directionalLightingRequested: boolean;
  deepShadowCache: CloudDeepShadowCache | null;
  deepShadowActive: boolean;
  densityMoments: CloudDensityMomentsResources | null;
  densityMomentsEnabled: boolean;
  marchPipelineTimings?: Map<string, number>;
  marchPipelines: Map<string, GPURenderPipeline | null>;
  marchModules: WebGPUShaderModuleCache | null;
  marchPipelineLayout: GPUPipelineLayout | null;
  marchRequestGuard: WebGPUPipelineRequestGuard<CloudCache>;
  uniformBuffer: GPUBuffer | null;
  bindGroupLayout: GPUBindGroupLayout | null;
  sampler: GPUSampler | null;
  uniformData: Float32Array;
  uniformEpochSerial: number;
  openPreparationLease: CloudPreparationLease | null;
  mainBindGroups: [
    CloudMainBindGroupEntry | null,
    CloudMainBindGroupEntry | null,
  ];
  mainBindGroupNextSlot: number;
  initialized: boolean;
  timeEpoch: number | null;
  /** Current scalar material displacement in metres, shared by temporal history and fog. */
  scalarWind?: {
    frame: number | undefined;
    east: number;
    north: number;
    hasDisplacement: boolean;
  };
  weatherTexture: GPUTexture | null;
  weatherTextureLayers: number;
  /** Only the latest producer can invalidate a proposed weather upload. */
  weatherPendingEncoder?: GPUCommandEncoder;
  weatherVertical: PackedWeatherVertical | undefined;
  weatherVerticalRequested: boolean;
  weatherPopulations: PackedWeatherCloudLayers | undefined;
  weatherPopulationsRequested: boolean;
  singleDeckFullRequested?: boolean;
  reverseZDepthActive?: boolean;
  orthographicFrustumActive?: boolean;
  weatherView: GPUTextureView | null;
  weatherFallbackTexture: GPUTexture | null;
  weatherFallbackView: GPUTextureView | null;
  weatherSampler: GPUSampler | null;
  weatherProviderVersion: number;
  weatherContentVersion: number;
  weatherProviderBytes: Uint8Array | null;
  weatherFlow: CloudMaterialFlowField | undefined;
  materialFlow: CloudMaterialFlowResources;
  weatherTransition: CloudWeatherTransitionResources | null;
  weatherTransitionRequested: boolean;
  weatherTransitionActive: boolean;
  weatherPreviousFlow: CloudMaterialFlowField | undefined;
  geographicWindRequested: boolean;
  proceduralWeatherBytes: Uint8Array | null;
  proceduralWeatherPending: boolean;
  proceduralWeatherFailed: boolean;
  noise: CloudNoiseResources | null;
  noiseBaked: boolean;
  sampledShape?: import("./WebGPUCloudSampledShape.js").CloudSampledShapeLease;
  noisePreparation: CloudNoisePreparation | null;
  noiseFallbackTexture: GPUTexture | null;
  noiseFallbackView: GPUTextureView | null;
  noiseFallbackSampler: GPUSampler | null;
  halfTexture: GPUTexture | null;
  halfView: GPUTextureView | null;
  halfWidth: number;
  halfHeight: number;
  quarterTexture?: GPUTexture | null;
  quarterView?: GPUTextureView | null;
  quarterDepthTexture?: GPUTexture | null;
  quarterDepthView?: GPUTextureView | null;
  quarterWidth?: number;
  quarterHeight?: number;
  checkerboardActive?: boolean;
  temporalCheckerboardPipeline?: GPURenderPipeline | null;
  temporalCheckerboardBgl?: GPUBindGroupLayout | null;
  temporalCheckerboardBindGroups?: [GPUBindGroup | null, GPUBindGroup | null];
  temporalCheckerboardSourceView?: GPUTextureView | null;
  temporalCheckerboardDepthView?: GPUTextureView | null;
  halfPipeline: GPURenderPipeline | null;
  upscalePipeline: GPURenderPipeline | null;
  upscalePipelineFormat?: GPUTextureFormat;
  linearHdrActive?: boolean;
  upscaleBindGroupLayout: GPUBindGroupLayout | null;
  upscaleUniformBuffer: GPUBuffer | null;
  upscaleUniformData: Float32Array;
  upscaleSampler: GPUSampler | null;
  upscaleBindGroups: [
    CloudUpscaleBindGroupEntry | null,
    CloudUpscaleBindGroupEntry | null,
  ];
  upscaleBindGroupNextSlot: number;
  frameCounter: number;
  executeSerial: number;
  realizationOverride?: CloudRealizationOverride | null;
  temporalHistory: [GPUTexture | null, GPUTexture | null];
  temporalHistoryView: [GPUTextureView | null, GPUTextureView | null];
  temporalWidth: number;
  temporalHeight: number;
  temporalRead: number;
  temporalFirstFrame: boolean;
  temporalPipeline: GPURenderPipeline | null;
  temporalBindGroupLayout: GPUBindGroupLayout | null;
  temporalBindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  temporalBindGroupSourceView: GPUTextureView | null;
  temporalUniformBuffer: GPUBuffer | null;
  temporalUniformData: Float32Array;
  temporalSampler: GPUSampler | null;
  temporalHistoryState: CloudTemporalHistoryState;
  temporalHistorySample: CloudTemporalHistorySample;
  temporalHistoryLatchedResetReasons: number;
  temporalHistoryPendingResetReasons: number;
  temporalHistoryGeneration: number;
  temporalHistoryResetReasons: number;
  temporalHistoryResetCount: number;
  temporalHistoryAcceptedFrames: number;
  /** Bulk displacement in the local east/north frame, in metres. */
  temporalPrevWindEast?: number;
  temporalPrevWindNorth?: number;
  lutPlaceholderTexture: GPUTexture | null;
  lutPlaceholderView: GPUTextureView | null;
  lutSampler: GPUSampler | null;
  shadowTexture: GPUTexture | null;
  shadowView: GPUTextureView | null;
  shadowPlaceholderTexture: GPUTexture | null;
  shadowPlaceholderView: GPUTextureView | null;
  shadowSampler: GPUSampler | null;
  shadowPipeline: GPURenderPipeline | null;
  /** The shadow pipeline requests in flight, by march module. */
  shadowPipelineRequests?: Map<GPUShaderModule, CloudShadowPipelineRequest>;
  /** Failed shadow pipeline compiles, by march module; a failed module is not retried. */
  shadowPipelineFailures?: Map<GPUShaderModule, CloudShadowPipelineFailure>;
  /** The march module `shadowPipeline` was built from. */
  shadowPipelineModule?: GPUShaderModule | null;
  /** The clipmap group-1 layout in `shadowPipeline`'s layout, or null for none. */
  shadowPipelineClipmapLayout?: GPUBindGroupLayout | null;
  shadowBindGroupLayout: GPUBindGroupLayout | null;
  shadowBindGroups: CloudShadowBindGroupCache;
  shadowUniformBuffer: GPUBuffer | null;
  shadowUniformData: Float32Array;
  shadowSize: number;
  shadowSunViewVP: Float32Array;
  shadowFrame: CloudShadowFrame;
  shadowCascadeFrames: CloudShadowFrame[];
  /** Frame and logical view which produced the published shadow maps. */
  shadowPublicationFrame?: number;
  shadowPublicationView?: object | null;
  /** Vertical extent of the published sun column above the ellipsoid. */
  shadowBottomMeters?: number;
  shadowTopMeters?: number;
  shadowPendingWrite?: {
    lease: CloudPreparationLease;
    encoder: GPUCommandEncoder;
  } | null;
  shadowActive: boolean; // true when the real map was rendered this frame
  shadowAbsorption: number; // absorptionCoeff used so consumers' exp() matches
  // The cast-shadow strength all four consumers mix with, published through this
  // one seam exactly as `shadowAbsorption` is, so the globe terrain, the
  // cascaded atlas branch, aerial perspective and the high-fidelity volumetric
  // fog path cannot drift apart. It is 1.0 outside a solar eclipse and falls to
  // 0 at totality, because the umbral sky is nonlocal multiple scattering that
  // no local cloud can shadow. See `Scene/EclipseCloudResponse.js`.
  shadowStrength: number;
  shadowCascadeTexture: GPUTexture | null;
  shadowCascadeView: GPUTextureView | null;
  shadowCascadeUniformBuffer: GPUBuffer | null;
  shadowCascadeUniformData: Float32Array;
  shadowCascadeVP: Float32Array;
  shadowCascadeActive: boolean;
  shadowCascadeSize: number;
  shadowLastRenderKey?: string;
  shadowLastRenderTimeMs?: number;
  shadowLastSnapSunDir?: [number, number, number];
  shadowSnapEpoch?: number;
  planetaryShadowTexture?: GPUTexture | null;
  planetaryShadowView?: GPUTextureView | null;
  localShadowTexture?: GPUTexture | null;
  localShadowView?: GPUTextureView | null;
  orbitalCheckerboardBypassed?: boolean;
  orbitalFullResActive?: boolean;
  weatherDispatchedFrame?: number;
  shadowRenderedFrame?: number;
  shadowCascadeInitialized?: boolean;
  shadowCascadeLastKeys?: [string, string, string];
  shadowCascadeLastTimesMs?: [number, number, number];
  iblCoverage: number;
  iblDeckBottom: number;
  iblDeckTop: number;
  iblWindX: number;
  iblWindY: number;
  iblWindSpeed: number;
  iblTimeSeconds: number;
  iblDensity: number;
  iblPuffSize: number;
  iblPWActive: boolean;
  iblContributesIbl: boolean;
  iblRevision: number;
  iblRevisionAdvectionX: number;
  iblRevisionAdvectionZ: number;
  iblLastAdvectionBumpMs?: number;
  maskCaptureEnabled: boolean;
  primaryReuse: CloudPrimaryReuseResources | null;
  primaryReuseApplied: boolean;
  maskTexture: GPUTexture | null;
  maskView: GPUTextureView | null;
  maskWidth: number;
  maskHeight: number;
  maskPipeline: GPURenderPipeline | null;
  maskShaderModule: GPUShaderModule | null;
  maskRenderedThisFrame: boolean;
  maskGeneration: number;
  maskResourceEpoch: CloudMaskResourceEpoch | null;
  currentMaskReceipt: CloudMaskReceipt | null;
  maskFrameNumber: number;
  maskReceiptGeneration: number;
  attachmentsEnabled: boolean;
  attachmentTextures: (GPUTexture | null)[];
  attachmentViews: (GPUTextureView | null)[];
  attachmentGeneration: CloudAttachmentGeneration;
  attachmentPipeline: GPURenderPipeline | null;
  attachmentBindGroupLayout: GPUBindGroupLayout | null;
  attachmentBindGroup: GPUBindGroup | null;
  attachmentBindGroupSourceView: GPUTextureView | null;
  attachmentUniformBuffer: GPUBuffer | null;
  attachmentUniformData: Float32Array;
  attachmentUniformInputs: CloudAttachmentUniformInputs;
  attachmentRenderedThisFrame: boolean;
  reconstructionEnabled: boolean;
  halfEmitPipeline: GPURenderPipeline | null;
  attachmentEmitPipeline: GPURenderPipeline | null;
  attachmentEmitBindGroupLayout: GPUBindGroupLayout | null;
  attachmentEmitBindGroup: GPUBindGroup | null;
  attachmentEmitBindGroupSourceView: GPUTextureView | null;
  attachmentEmitBindGroupDepthView: GPUTextureView | null;
  temporalConsumePipeline: GPURenderPipeline | null;
  temporalConsumeBindGroupLayout: GPUBindGroupLayout | null;
  temporalConsumeBindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  temporalConsumeBindGroupSourceView: GPUTextureView | null;
  temporalConsumeAttachmentGeneration: number;
  reconstructionEmittedThisFrame: boolean;
  reconstructionConsumedThisFrame: boolean;
  regionalResources?: CloudRegionalResources | null;
  regionalCoverageActive?: boolean;
  regionalCondensateActive?: boolean;
  regionalFormationGuideActive?: boolean;
  regionalPrepared?: PreparedCloudRegionalState | null;
  observability: CloudFrameCounters;
  cpuStages: CloudCpuStageAccumulator;
}

export type MutableCloudAttachmentUniformInputs = {
  -readonly [
    K in keyof CloudAttachmentUniformInputs
  ]: CloudAttachmentUniformInputs[K];
};

export function createCloudAttachmentUniformInputs(): MutableCloudAttachmentUniformInputs {
  return {
    previousViewProjectionRelativeToEye: null,
    inverseCurrentViewProjectionRelativeToEye: null,
    encodedCameraHighX: 0.0,
    encodedCameraHighY: 0.0,
    encodedCameraHighZ: 0.0,
    encodedCameraLowX: 0.0,
    encodedCameraLowY: 0.0,
    encodedCameraLowZ: 0.0,
    cameraGeodeticHeight: 0.0,
    cameraDeltaX: 0.0,
    cameraDeltaY: 0.0,
    cameraDeltaZ: 0.0,
    depthNormalizationMeters:
      CLOUD_ATTACHMENT_DEFAULT_DEPTH_NORMALIZATION_METERS,
    width: 0,
    height: 0,
    reprojectionValid: false,
    deckBottom: 0.0,
    deckTop: 0.0,
    deckLowBottom: 0.0,
    deckLowTop: 0.0,
    deckMidBottom: 0.0,
    deckMidTop: 0.0,
    deckHighBottom: 0.0,
    deckHighTop: 0.0,
    multiDeck: false,
    generation: 0,
  };
}

export function cloudResourceGeneration(
  context: CesiumGraphicsContext,
): number {
  return (
    (
      context as unknown as {
        readonly resourceGeneration?: number;
      }
    ).resourceGeneration ?? 0
  );
}

export function currentCloudEncoder(
  context: CesiumGraphicsContext,
): GPUCommandEncoder | null {
  return (
    (
      context as unknown as {
        readonly _currentCommandEncoder?: GPUCommandEncoder | null;
      }
    )._currentCommandEncoder ?? null
  );
}

export function timedCloudPass(
  context: CesiumGraphicsContext,
  descriptor: GPURenderPassDescriptor,
): GPURenderPassDescriptor {
  recordCloudPass(context._cloudCache?.observability, descriptor.label);
  return context.withRenderPassTimestamps?.(descriptor) ?? descriptor;
}
