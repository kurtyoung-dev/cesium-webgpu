/// <reference types="@webgpu/types" />
import { CloudSpatialOccupancy } from "./WebGPUCloudSpatialOccupancy.js";
import { CloudWeatherBounds } from "./WebGPUCloudWeatherBounds.js";
import { CloudDensityCache } from "./WebGPUCloudDensityCache.js";
import { CloudDeepShadowCache } from "./WebGPUCloudDeepShadowCache.js";
import { CloudLightingBudget } from "./WebGPUCloudLightingBudget.js";
import { CloudPrimaryReuseResources } from "./WebGPUCloudPrimaryReuse.js";
import { CLOUD_AIR_LIGHT_FLOATS } from "./WebGPUCloudAirLight.js";
import type { PackedWeatherCloudLayers } from "../../Scene/Weather/WeatherCloudLayers.js";
import type { PackedWeatherVertical } from "../../Scene/Weather/WeatherVerticalField.js";
import {
  CloudWeatherTransitionResources,
  type CloudWeatherTransitionBindings,
} from "./WebGPUCloudWeatherTransition.js";
import {
  CloudMaterialFlowResources,
  type CloudMaterialFlowField,
} from "./WebGPUCloudMaterialFlow.js";
import { CloudDensityMomentsResources } from "./WebGPUCloudDensityMoments.js";
import { CloudTypedWeather } from "./WebGPUCloudTypedWeather.js";
import { CloudSpatialProxyRootBridge } from "./WebGPUCloudSpatialProxyRootBridge.js";
import { CLOUD_MATERIAL_FLOW_FLOATS } from "./WebGPUCloudUniformLayout.js";
import {
  CloudCpuStageAccumulator,
  recordCloudPass,
  type CloudFrameCounters,
} from "./WebGPUCloudObservability.js";
import type { CloudRealizationOverride } from "./WebGPUCloudTierPresets.js";
import { CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS } from "./WebGPUCloudDensityDomain.js";
import {
  CLOUD_SHADOW_WGS84_A,
  CLOUD_SHADOW_WGS84_B,
  type CloudShadowFrame,
} from "./WebGPUCloudShadowFrame.js";
import type { CloudShadowBindGroupCache } from "./WebGPUCloudShadowBindGroupCache.js";
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Matrix4 from "../../Core/Matrix4.js";
import {
  CLOUD_ATTACHMENT_DEFAULT_DEPTH_NORMALIZATION_METERS,
  CLOUD_MARCH_EMITTED_SLOT,
  CLOUD_OWNED_ATTACHMENTS,
  type CloudAttachmentGeneration,
  type CloudAttachmentUniformInputs,
} from "./WebGPUCloudReconstructionAttachments.js";
import { ShaderDefineHi } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { WebGPUPipelineRequestGuard } from "./WebGPUPipelineRequestGuard.js";
import { CloudNoisePreparation } from "./WebGPUCloudNoisePreparation.js";
import type { CloudNoiseResources } from "./WebGPUCloudNoiseResources.js";
import type {
  CloudTemporalHistorySample,
  CloudTemporalHistoryState,
} from "./WebGPUCloudTemporalHistory.js";

// Float count of the `CloudUniforms` block. The layout is append-only: the WGSL
// struct and this count are two spellings of one memory image, so a slot may be
// renamed or repurposed in place but never moved, and new fields extend the
// tail. The trailing terms name the two blocks that already do so.
const CLOUD_GENUS_MORPHOLOGY_FLOATS = 4;

// The tier lighting row, appended at the tail: floats 172-174 carry
// `powderStrength`, `isotropicFloor` and `ambientFloor` from the resolved
// preset, and 175 pads the 16-byte row. Those three fields live in
// `WebGPUCloudTierPresets.ts` and had no uniform slot at all, which is why they
// were inert. The WGSL consumer is owed; until it lands the shader simply never
// reads the tail, so the shorter struct over the longer buffer — which WebGPU
// permits — leaves the image unchanged.
const CLOUD_TIER_LIGHTING_FLOATS = 4;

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
// literal that happens to match it today.
export const CLOUD_MARCH_EMIT_DEFINES_HI =
  ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION as number;

export const CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI =
  ShaderDefineHi.CLOUD_RECONSTRUCTION_CONSUME as number;

// Format of the attachment the march writes directly under the emission
// variant. Read from the contract table, never restated: the pipeline target,
// the texture and the WGSL output must agree by construction.
export const CLOUD_MARCH_EMITTED_FORMAT: GPUTextureFormat =
  CLOUD_OWNED_ATTACHMENTS[CLOUD_MARCH_EMITTED_SLOT - 1].format;

export const WGS84_EQUATORIAL_RADIUS = CLOUD_SHADOW_WGS84_A;

export const WGS84_POLAR_RADIUS = CLOUD_SHADOW_WGS84_B;

// Procedural weather-map texture (coarse global coverage field).
export const WEATHER_TEX_W = 1440;

export const WEATHER_TEX_H = 721;

// `CloudShadowUniforms` is `sunViewInvVpRelativeToEye` (16 floats) plus
// `sunDirAndSteps` (4), so 20 floats. The matrix is eye-relative.
export const CLOUD_SHADOW_UNIFORM_FLOATS = 20;

export const CLOUD_SHADOW_UNIFORM_BYTES = CLOUD_SHADOW_UNIFORM_FLOATS * 4;

// Square low-res shadow map. 512² is plenty for the soft, slowly-moving cloud
// shadow; the bilinear sampler + the cloud's own softness hide the resolution.
export const CLOUD_SHADOW_SIZE = 512;

// r16float: a single optical-depth channel, filterable, half the bandwidth of rgba.
export const CLOUD_SHADOW_FORMAT: GPUTextureFormat = "r16float";

// Sun-view ortho footprint half-extent (metres) centered on the camera ground
// point. Covers the near visible terrain where cast shadows read; far terrain
// falls outside and reads "no shadow" (transmittance 1) — acceptable for a soft
// local effect (the alternative, a planet-wide ortho, would blur every shadow to
// nothing at this resolution).
export const CLOUD_SHADOW_FOOTPRINT_M = 60000.0;

// Light-march steps for the optical-depth accumulation along the sun ray.
export const CLOUD_SHADOW_LIGHT_STEPS = 16;

// Constants for the opt-in cascaded shadow atlas. Three cascades on a geometric
// CSM-style split by thirds: the far cascade matches the single-map footprint of
// ±60 km, and the mid and near cascades tighten to ±20 km and ±6.67 km, so the
// finest cascade packs the same 512² over nine times less ground and roughly
// triples the effective shadow resolution near the camera. Uniform-buffer
// offsets must be 256-aligned, so each cascade's 20-float `CloudShadowUniforms`
// is padded to a 64-float stride.
export const CLOUD_SHADOW_CASCADE_COUNT = 3;

export const CLOUD_SHADOW_CASCADE_STRIDE_FLOATS = 64; // 256 bytes (uniform offset align)

export const CLOUD_SHADOW_CASCADE_STRIDE_BYTES =
  CLOUD_SHADOW_CASCADE_STRIDE_FLOATS * 4;

// Per-cascade footprint half-extent in metres: near, mid, far. The far cascade
// equals the single map and each step divides by three.
export const CLOUD_SHADOW_CASCADE_FOOTPRINTS_M = [
  CLOUD_SHADOW_FOOTPRINT_M / 9.0,
  CLOUD_SHADOW_FOOTPRINT_M / 3.0,
  CLOUD_SHADOW_FOOTPRINT_M,
];

// Per-cascade light-march steps — full for the crisp near cascade, fewer for the
// cheaper far cascades (they cover coarse coverage where step count barely reads).
export const CLOUD_SHADOW_CASCADE_STEPS = [CLOUD_SHADOW_LIGHT_STEPS, 12, 8];

// Half-resolution target format. rgba16float so the premultiplied HDR cloud
// radiance survives the bilateral interpolation without banding.
export const CLOUD_HALF_FORMAT: GPUTextureFormat = "rgba16float";

// `UpscaleUniforms` float count; has to equal the struct length in
// `CloudUpscale.wgsl`.
export const UPSCALE_UNIFORM_FLOATS = 16;

export const UPSCALE_UNIFORM_BYTES = UPSCALE_UNIFORM_FLOATS * 4;

// Bilateral depth-similarity falloff, expressed in the renderer-wide nonlinear
// log depth space over [0, 1] rather than in metres. Small enough that a
// cloud/terrain edge rejects the far-side taps and keeps a crisp silhouette, but
// not so small that cloud interiors over a smooth depth gradient lose all four
// taps.
export const CLOUD_UPSCALE_DEPTH_SIGMA = 5.0e-3;

// The history accumulates the half-resolution buffer, so its format has to match
// that target exactly.
export const CLOUD_TEMPORAL_FORMAT: GPUTextureFormat = CLOUD_HALF_FORMAT;

// `TemporalUniforms` float count; has to equal the struct length in
// `CloudTemporalResolve.wgsl`: `previousVpRte` (16) plus `inverseCurrentVpRte`
// (16) plus seven vec4 rows carrying encoded camera, f64 camera delta, deck
// topology, resolution, validity and diagnostics, so 60. That stays inside
// WebGPU's 256-byte minimum uniform-buffer alignment without growing the
// allocation.
export const TEMPORAL_UNIFORM_FLOATS = 60;

export const TEMPORAL_UNIFORM_BYTES = TEMPORAL_UNIFORM_FLOATS * 4;

// Reused result for the per-frame camera high/low split, avoiding a per-frame
// allocation. Written only when the camera position is defined, and read into
// cloud uniform slots 120-127.
export const scratchEncodedCamera = new EncodedCartesian3();

const scratchInverseViewRelativeToEye = new Matrix4();

export const scratchInverseCurrentViewProjectionRelativeToEye = new Matrix4();

// Returns the three atmosphere LUT views to bind at 9, 10 and 11 this frame. The
// 1×1 black placeholder is built lazily and bound when either mode is off or the
// atmosphere LUTs have not been allocated; when at least one mode is on and the
// performance manager holds the LUT resources, the real sky-view,
// multiple-scattering and transmittance views are bound. The shader gates each
// sample on its mode bit and a non-zero radiance, so a real but unbaked LUT —
// all-zero textures before SkyAtmosphere dispatches the bake — falls back to the
// heuristic constant path on its own, the same way the globe's fog drape lets
// the shader's luminance test decide.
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
  weatherTransition?: CloudWeatherTransitionBindings;
  weatherMaterialBuffer: GPUBuffer;
  occupancyView: GPUTextureView;
  occupancyUniformBuffer: GPUBuffer;
  weatherBoundsBuffer: GPUBuffer;
  densityCacheView: GPUTextureView;
  densityCacheUniform: GPUBuffer;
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
  readonly weatherTransition?: CloudWeatherTransitionBindings;
  readonly weatherMaterialBuffer: GPUBuffer;
  readonly occupancyView: GPUTextureView;
  readonly occupancyUniformBuffer: GPUBuffer;
  readonly weatherBoundsBuffer: GPUBuffer;
  readonly densityCacheView: GPUTextureView;
  readonly densityCacheUniform: GPUBuffer;
  readonly deepShadowView: GPUTextureView;
  readonly deepShadowUniform: GPUBuffer;
  readonly lightingBudgetUniform: GPUBuffer;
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

function matrix4HasNonZeroEntry(matrix: ArrayLike<number>): boolean {
  for (let index = 0; index < 16; index++) {
    if (matrix[index] !== 0.0) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the inverse current view-projection-relative-to-eye into the shared
 * scratch matrix and reports whether the result is usable.
 *
 * Since inverse(P * Vrot) = inverse(Vrot) * inverse(P), this reuses the inverse
 * view and inverse projection `UniformState` already produced and drops the
 * inverse-view translation, rather than generally inverting the
 * relative-to-eye matrix — the cheaper form in the perspective hot path.
 * Orthographic and morph projections are unsupported and are gated by the
 * caller's `supported` flag before any resource is allocated.
 *
 * Both the temporal resolve and the reconstruction attachment producer need
 * this same current-ray transform, so it lives in one place; two independently
 * maintained relative-to-eye inversions would drift out of the shared
 * coordinate contract.
 *
 * The previous-frame transform is not part of this predicate. It is a
 * reprojection input rather than a current-ray input, and the two callers need
 * different things from it: the temporal resolve cannot run without it and
 * checks it alongside this call, while the attachment producer's depth and
 * moment channels are well defined on a frame with no usable history. Only its
 * velocity channel is not, and that channel carries its own validity flag for
 * exactly this case.
 */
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

/**
 * True when both camera positions exist and are finite, that is, when the
 * `f64` `currentCameraWC - previousCameraWC` delta the shaders add before the
 * previous-frame projection is meaningful.
 */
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
  // Day-seconds of the first frame, cached so the cloud `time` uniform starts
  // near 0 and the accumulated wind offset stays inside f32 precision.
  timeEpoch: number | null;
  // Global coverage field sampled by the march.
  weatherTexture: GPUTexture | null;
  weatherTextureLayers: number;
  weatherVertical: PackedWeatherVertical | undefined;
  weatherVerticalRequested: boolean;
  weatherPopulations: PackedWeatherCloudLayers | undefined;
  weatherPopulationsRequested: boolean;
  weatherView: GPUTextureView | null;
  weatherFallbackTexture: GPUTexture | null;
  weatherFallbackView: GPUTextureView | null; // 1×1 white, bound when disabled
  weatherSampler: GPUSampler | null;
  // Which bytes `weatherTexture` currently holds: -2 = nothing, -1 = the
  // procedural map, >= 0 = the uploaded `WeatherProvider.version`.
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
  // Baked 3D shape and detail noise, bound at 6, 7 and 8.
  noise: CloudNoiseResources | null;
  noiseBaked: boolean;
  noisePreparation: CloudNoisePreparation | null;
  noiseFallbackTexture: GPUTexture | null;
  noiseFallbackView: GPUTextureView | null; // not bound: a frame without baked noise is not drawn
  noiseFallbackSampler: GPUSampler | null;
  // Half-resolution cloud target and its bilateral-upscale pass, all null on the
  // full-resolution path and allocated lazily only when a tier resolves
  // `renderResScale` below 1. `halfPipeline` marches into `halfView`
  // (rgba16float); `upscalePipeline` reads that together with the full-resolution
  // scene and depth and composites to the canvas. The half-resolution target is
  // recreated on canvas resize.
  halfTexture: GPUTexture | null;
  halfView: GPUTextureView | null;
  halfWidth: number;
  halfHeight: number;
  halfPipeline: GPURenderPipeline | null; // raymarch → rgba16float half target
  upscalePipeline: GPURenderPipeline | null;
  upscaleBindGroupLayout: GPUBindGroupLayout | null;
  upscaleUniformBuffer: GPUBuffer | null;
  upscaleUniformData: Float32Array;
  upscaleSampler: GPUSampler | null;
  upscaleBindGroups: [
    CloudUpscaleBindGroupEntry | null,
    CloudUpscaleBindGroupEntry | null,
  ];
  upscaleBindGroupNextSlot: number;
  // Shared exact integer phase: the low 4 bits carry the Bayer and light-cone
  // 16-phase sequence, and all 6 bits drive the animated interleaved-gradient
  // noise sequence.
  frameCounter: number;
  // Lifetime count of executes whose march and composite were encoded, and it
  // advances nowhere else. Beside the lifetime `observability.frames`, which
  // every entered execute bumps, it separates a frame that marched (both
  // advance), a culled or refused one (only `frames` advances) and a frame
  // where no execute ran at all (neither advances, and every counter is
  // stale). A cull or a refusal before the pack leaves the counters zeroed; a
  // refusal after it leaves them describing a frame that was packed and never
  // marched. It restarts with the cache, which a device change rebuilds.
  executeSerial: number;
  // Debug builds only: the realization override applied to every execute while
  // it is set, and `undefined` or `null` clears it. A harness writes it the
  // way `CesiumDebug` writes `attachmentsEnabled`; production builds strip
  // every reader.
  realizationOverride?: CloudRealizationOverride | null;
  // Temporal reprojection and accumulation, all null while temporal is off. The
  // history is ping-ponged at half resolution and accumulates the premultiplied
  // half-resolution cloud: the resolve pass reprojects `temporalHistory[read]`,
  // blends it with this frame's freshly marched `halfTexture` and writes
  // `temporalHistory[write]`, and the upscale pass then reads that written
  // history instead of `halfTexture`. Recreated on canvas or half-resolution
  // resize. `temporalFirstFrame` forces an identity-history seed, matching the
  // first-frame convention used by TAA and CSM, so there is no startup flash.
  temporalHistory: [GPUTexture | null, GPUTexture | null];
  temporalHistoryView: [GPUTextureView | null, GPUTextureView | null];
  temporalWidth: number;
  temporalHeight: number;
  temporalRead: number; // ping-pong index (0/1) of the history to READ this frame
  temporalFirstFrame: boolean;
  temporalPipeline: GPURenderPipeline | null; // reproject + clamp + blend → new history
  temporalBindGroupLayout: GPUBindGroupLayout | null;
  // One bind group per history-read parity, rebuilt only when the
  // half-resolution or history views are reallocated, so the temporal path
  // selects by parity and allocates no bind group per frame.
  temporalBindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  /**
   * Half-resolution view the resolve groups above were built against, so a
   * target replaced at an unchanged size is not bound after it is destroyed.
   */
  temporalBindGroupSourceView: GPUTextureView | null;
  temporalUniformBuffer: GPUBuffer | null;
  temporalUniformData: Float32Array;
  temporalSampler: GPUSampler | null;
  // Allocation-free coarse history compatibility and its externally visible
  // diagnostics. Wind, weather and depth rejection are not part of it.
  temporalHistoryState: CloudTemporalHistoryState;
  temporalHistorySample: CloudTemporalHistorySample;
  // Reset reasons observed continuously in the current reset episode. A new
  // reason bit starts a new generation even on an adjacent reset frame, while a
  // persistent reason, such as an in-progress morph, does not increment it
  // every frame.
  temporalHistoryLatchedResetReasons: number;
  // Renderer-owned reasons such as history texture reallocation are ORed with
  // the pure classifier on the next resolve and then consumed.
  temporalHistoryPendingResetReasons: number;
  temporalHistoryGeneration: number;
  temporalHistoryResetReasons: number;
  temporalHistoryResetCount: number;
  temporalHistoryAcceptedFrames: number;
  // Atmosphere-LUT coupling. The cloud bind-group layout always declares the
  // three LUT textures — sky-view, multiple-scattering and transmittance — plus
  // a linear sampler at bindings 9-12, so the pipeline layout never forks on
  // whether the LUTs are in use. When the modes are off, or the LUTs are not
  // baked, a 1×1 black rgba16float placeholder is bound instead: the shader
  // gates each LUT sample on both its mode bit and a non-zero radiance, so a
  // black placeholder reads as unbaked and the heuristic constant path runs.
  lutPlaceholderTexture: GPUTexture | null;
  lutPlaceholderView: GPUTextureView | null; // 1×1 black, bound when off/unbaked
  lutSampler: GPUSampler | null;
  // Sun-view Beer shadow map, allocated only when `globe.cloudCastShadows` is
  // on. Otherwise everything here stays null and consumers read the shared 1×1
  // placeholder `shadowPlaceholderView`, whose optical depth of 0 gives
  // transmittance 1. The map stores cloud optical depth, the sum of density
  // times segment length along the sun ray, rasterized from the sun's
  // orthographic view by the `cloudShadowMain` entry point. `shadowFrame` is the
  // authoritative f64 projection: consumers derive their own eye-relative matrix
  // from it, and `shadowSunViewVP` is the absolute matrix kept for the planar
  // scene modes. Consumers gate on `shadowActive` so the off path never samples
  // a stale map.
  shadowTexture: GPUTexture | null;
  shadowView: GPUTextureView | null; // r16float, sun-view optical depth
  shadowPlaceholderTexture: GPUTexture | null;
  shadowPlaceholderView: GPUTextureView | null; // 1×1 r16float zero (no shadow)
  shadowSampler: GPUSampler | null; // linear clamp
  shadowPipeline: GPURenderPipeline | null;
  shadowBindGroupLayout: GPUBindGroupLayout | null;
  shadowBindGroups: CloudShadowBindGroupCache;
  shadowUniformBuffer: GPUBuffer | null; // CloudShadowUniforms (binding 13)
  shadowUniformData: Float32Array;
  shadowSize: number; // current square shadow-map resolution
  // Stashed each frame for the consumers (globe terrain / aerial / fog / env):
  shadowSunViewVP: Float32Array; // 16 floats, column-major world→sun-clip
  // The f64 sun-view frame the matrix above is derived from. Consumers read this
  // and emit their own eye-relative matrix against their own camera through
  // `writeCloudShadowViewProjectionRelativeToEye`, so no consumer forms a
  // planet-scale f32 matrix product. `shadowSunViewVP` remains the absolute
  // fallback for the planar scene modes, whose fragments have no ECEF
  // eye-relative position.
  shadowFrame: CloudShadowFrame;
  shadowCascadeFrames: CloudShadowFrame[];
  shadowActive: boolean; // true when the real map was rendered this frame
  shadowAbsorption: number; // absorptionCoeff used so consumers' exp() matches
  // The cast-shadow strength all four consumers mix with, published through this
  // one seam exactly as `shadowAbsorption` is, so the globe terrain, the
  // cascaded atlas branch, aerial perspective and the high-fidelity volumetric
  // fog path cannot drift apart. It is 1.0 outside a solar eclipse and falls to
  // 0 at totality, because the umbral sky is nonlocal multiple scattering that
  // no local cloud can shadow. See `Scene/EclipseCloudResponse.js`.
  shadowStrength: number;
  // Opt-in three-cascade shadow atlas, allocated only when
  // `config.cloudShadowCascades` is on and clouds cast shadows. The atlas is a
  // 512×1536 r16float texture holding three stacked 512² tiles, tile 0 being the
  // finest near cascade. It is rendered by three viewport-scoped draws of the
  // same `cloudShadowMain` entry point, each fed its own cascade uniforms
  // through a 256-aligned slice of `shadowCascadeUniformBuffer`. The globe
  // terrain reads this atlas through its cascade branch; aerial perspective and
  // fog keep reading the single map.
  shadowCascadeTexture: GPUTexture | null;
  shadowCascadeView: GPUTextureView | null; // r16float atlas, 3 stacked tiles
  shadowCascadeUniformBuffer: GPUBuffer | null; // 3×256B CloudShadowUniforms
  shadowCascadeUniformData: Float32Array; // 3×64 floats (256B stride)
  shadowCascadeVP: Float32Array; // 48 floats, 3 forward VPs for the consumers
  shadowCascadeActive: boolean; // true when the atlas was rendered this frame
  shadowCascadeSize: number; // per-tile square resolution currently allocated
  // Effective cloud coverage in [0, 1] that the dynamic environment map's sky
  // fill darkens and flattens its radiance toward, so an overcast procedural
  // sky produces a dim, flat ambient on lit glTF models and 3D tiles through
  // the SH-L2 projection of the environment cube, and on the sky-LUT fog
  // ambient. Published every frame by the environmental-effects dispatch in
  // `publishCloudIblCoverage`, independently of frustum culling and of whether
  // the raymarch ran, so turning `showProceduralClouds` or
  // `cloudContributesIBL` off resets it to 0 rather than leaving a stale value.
  // At 0 the fill's overcast blend is skipped entirely.
  iblCoverage: number;
  // The visible march parameters, published every frame alongside
  // `iblCoverage` from the environmental-effects dispatch, which is where
  // `scene.globe` is in scope. The dynamic environment map manager reads these
  // rather than `frameState.globe`, which does not exist, so the reflected
  // cloud deck tracks live deck altitude, wind and density instead of frozen
  // constructor defaults. `iblPWActive` mirrors the visible renderer's
  // `cloudNoiseMorphology === "perlin-worley"` decision so the reflection march
  // samples the same baked base shape the visible deck does. They are inert
  // while reflections are off: the manager consumes them only when the
  // `cloudsInReflections` flag is on and coverage exceeds 0.
  iblDeckBottom: number;
  iblDeckTop: number;
  iblWindX: number;
  iblWindY: number;
  iblWindSpeed: number;
  iblTimeSeconds: number;
  iblDensity: number;
  iblPuffSize: number;
  iblPWActive: boolean;
  // The discrete "does the cloud deck contribute to reflections at all" state,
  // that is `showProceduralClouds` and `cloudContributesIBL` together. Held
  // separately from `iblCoverage` and compared exactly, so toggling either flag
  // bumps `iblRevision` immediately even when the deck's coverage sits below the
  // coverage quantization step that debounces the continuous inputs.
  iblContributesIbl: boolean;
  // Bounded invalidation signal for the expensive environment-cube cloud march.
  // Static appearance changes increment it immediately; pure advection
  // increments it only after a meaningful world-space displacement.
  iblRevision: number;
  iblRevisionAdvectionX: number;
  iblRevisionAdvectionZ: number;
  // Screen-space cloud transmittance mask for cloud-aware god rays, allocated
  // only when a consumer — the post-process god-ray pass — requests it through
  // `setCloudTransmittanceCapture(context, true)`. Everything here stays null
  // otherwise, so the composite pass is unchanged when nothing wants the mask.
  // With capture on, a dedicated full-resolution r8unorm target is rendered by
  // the `fragmentCloudMaskMain` entry point, holding transmittance Πᵢ(1-αᵢ),
  // before postprocessing. Its raw-color group and the later display-composite
  // group share the exact non-color bindings and one uniform upload.
  maskCaptureEnabled: boolean;
  primaryReuse: CloudPrimaryReuseResources | null;
  primaryReuseApplied: boolean;
  maskTexture: GPUTexture | null;
  maskView: GPUTextureView | null; // r8unorm, 1=clear 0=opaque cloud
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
  // Reconstruction attachments: front and transmittance-weighted depth,
  // velocity, and the depth/coverage moment pair. `attachmentsEnabled` starts
  // false, so nothing here allocates and no pass is encoded until it is turned
  // on through `setCloudReconstructionAttachments`, surfaced as
  // `CesiumDebug.cloudReconstructionAttachments(true)`. The producer writes the
  // set at the half-resolution march size, because the attachments are defined
  // at the reconstruction resolution and the full-resolution path has no
  // intermediate march target to derive them from.
  //
  // With only `attachmentsEnabled` set, the attachments are produced and never
  // read: `reconstructionEnabled` below is the separate opt-in that makes the
  // march emit and the resolve consume. The targets are the producer half of an
  // unfinished pair, not unused resources.
  attachmentsEnabled: boolean;
  attachmentTextures: (GPUTexture | null)[];
  attachmentViews: (GPUTextureView | null)[];
  attachmentGeneration: CloudAttachmentGeneration;
  attachmentPipeline: GPURenderPipeline | null;
  attachmentBindGroupLayout: GPUBindGroupLayout | null;
  attachmentBindGroup: GPUBindGroup | null;
  /**
   * The march-target view `attachmentBindGroup` was built against. Exact
   * identity, so a reallocated half-res target rebuilds the group instead of
   * silently sampling a destroyed texture.
   */
  attachmentBindGroupSourceView: GPUTextureView | null;
  attachmentUniformBuffer: GPUBuffer | null;
  attachmentUniformData: Float32Array;
  /** Reused packing record — the per-frame path must not allocate one. */
  attachmentUniformInputs: CloudAttachmentUniformInputs;
  attachmentRenderedThisFrame: boolean;
  // March-emitted reconstruction and its first consumer: a second opt-in, off by
  // default, layered on `attachmentsEnabled`. When it is set, the half-resolution
  // march compiles with `CLOUD_MARCH_EMIT_RECONSTRUCTION` and writes contract
  // slot 1, depth, as a second colour target; the producer compiles with the
  // same bit, reads that target and drops the depth slot from its own MRT; and
  // the temporal resolve compiles with `CLOUD_RECONSTRUCTION_CONSUME` and
  // validates history against the set.
  //
  // Each variant pipeline is a separate object alongside the base one —
  // `halfEmitPipeline` beside `halfPipeline`, and so on. Nothing is rebuilt,
  // invalidated or recompiled when the flag flips, so the base pipelines are the
  // same GPU objects whether or not the variants exist.
  reconstructionEnabled: boolean;
  /** Half-res march compiled with the emission bit; 2 colour targets. */
  halfEmitPipeline: GPURenderPipeline | null;
  /** Producer compiled with the emission bit; reads depth, writes 2 targets. */
  attachmentEmitPipeline: GPURenderPipeline | null;
  attachmentEmitBindGroupLayout: GPUBindGroupLayout | null;
  attachmentEmitBindGroup: GPUBindGroup | null;
  /** March-target view `attachmentEmitBindGroup` was built against. */
  attachmentEmitBindGroupSourceView: GPUTextureView | null;
  /** Depth-attachment view `attachmentEmitBindGroup` was built against. */
  attachmentEmitBindGroupDepthView: GPUTextureView | null;
  /** Temporal resolve compiled with the consumption bit. */
  temporalConsumePipeline: GPURenderPipeline | null;
  temporalConsumeBindGroupLayout: GPUBindGroupLayout | null;
  /** One consuming bind group per history READ parity, as the base path has. */
  temporalConsumeBindGroups: [GPUBindGroup | null, GPUBindGroup | null];
  /** Half-resolution view the consuming groups were built against. */
  temporalConsumeBindGroupSourceView: GPUTextureView | null;
  /** Attachment generation the consuming bind groups were built under. */
  temporalConsumeAttachmentGeneration: number;
  /** True when the emitting march actually ran this frame. */
  reconstructionEmittedThisFrame: boolean;
  /** True when the consuming resolve actually ran this frame. */
  reconstructionConsumedThisFrame: boolean;
  // The observability surface. `observability` is reset in place at the top of
  // every execute, including the culled early return, so a skipped frame reports
  // zeros rather than the last drawn frame's numbers. `cpuStages` is disabled by
  // default so the normal path pays no clock reads and the render result cannot
  // depend on the instrumentation.
  observability: CloudFrameCounters;
  cpuStages: CloudCpuStageAccumulator;
}

/**
 * The mutable record {@link packCloudAttachmentUniforms} reads.
 *
 * The published interface is `readonly` so consumers cannot mutate the
 * contract; the cache holds this widened alias so the single per-context
 * instance can be rewritten in place every frame without allocating.
 */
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

/**
 * Routes a cloud render pass through the opt-in GPU timestamp profiler.
 *
 * Every raymarching pass this module opens — shadow map, shadow cascade atlas,
 * half-resolution march, temporal resolve, bilateral upscale, full-resolution
 * march, transmittance mask — is a separate measurable lane. Passes that carry
 * no `timestampWrites` are invisible to `CesiumDebug.gpuPassCost()`, which then
 * attributes no GPU time to the cloud march at all.
 *
 * `withRenderPassTimestamps` returns the same descriptor object when the
 * profiler is not armed for the frame, so an unprofiled frame allocates nothing
 * and the emitted commands are unchanged. The optional-call guard keeps this
 * safe on a context that predates the accessor.
 *
 * Pass results are keyed by the descriptor's `label`.
 */
export function timedCloudPass(
  context: CesiumGraphicsContext,
  descriptor: GPURenderPassDescriptor,
): GPURenderPassDescriptor {
  // Pass accounting rides the same seam as pass timing. Every cloud pass already
  // routes through here, so the counts cannot drift away from the encode sites
  // the way seven hand-placed increments could, and a pass count exists even on
  // adapters with no `timestamp-query` support.
  recordCloudPass(context._cloudCache?.observability, descriptor.label);
  return context.withRenderPassTimestamps?.(descriptor) ?? descriptor;
}
