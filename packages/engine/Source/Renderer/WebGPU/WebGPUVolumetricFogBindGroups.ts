/// <reference types="@webgpu/types" />
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";

// Per-device shader module cache so two contexts with volumetric fog
// enabled share one compiled `GPUShaderModule` per source.
const _volumetricFogShaderModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();

export function getVolumetricFogShaderModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let cache = _volumetricFogShaderModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _volumetricFogShaderModuleCaches.set(device, cache);
  }
  return cache;
}

/**
 * The ground-fog band's per-frame inputs, as packed. Reported through
 * {@link WebGPUVolumetricFogRenderer#getStatistics} so an acceptance probe can
 * check the shipped datum against the band model instead of inferring it from
 * pixels.
 */
export interface GroundFogDiagnostics {
  /** Whether the band contributed density this frame. */
  active: boolean;
  /** `effects.groundFog.intensity`, as packed (slot 85). */
  intensity: number;
  /** Band falloff scale in metres (slot 86). */
  bandHeight: number;
  /** Extinction at the datum for intensity 1, per metre (slot 87). */
  peakDensity: number;
  /** The ground datum in the inscribed-sphere frame (slot 69). */
  referenceAltitude: number;
  /** Terrain height beneath the camera that fed the datum; 0 at sea level. */
  terrainHeight: number;
  /** Camera altitude above the inscribed sphere (slot 67). */
  cameraAltitude: number;
  /** Ambient term the scattering pass used (slot 57). */
  ambientStrength: number;
  /** Fog single-scatter albedo (slots 8..10). */
  albedo: { r: number; g: number; b: number };
  /** Henyey-Greenstein anisotropy (slot 11). */
  anisotropy: number;
  /** Whether the BASE height fog measured altitude from the ellipsoid surface. */
  surfaceRelativeAltitude: boolean;
  /** The base-fog surface datum in the inscribed-sphere frame (slot 70). */
  baseSurfaceAltitude: number;
}

/** Quality preset → 3D texture resolution mapping (W × H × D). */
export const QUALITY_RESOLUTIONS = {
  low: { width: 80, height: 45, depth: 64 },
  medium: { width: 160, height: 90, depth: 128 },
  high: { width: 240, height: 135, depth: 192 },
} as const;

export type QualityKey = keyof typeof QUALITY_RESOLUTIONS;

/**
 * Number of floats in the `VolumetricFogParams` uniform buffer. Must equal the
 * WGSL struct length; the slot map below is the authority both sides pack to.
 *
 *    0..3     resolution           (uint xyzw)
 *    4..7     scattering           (near, maxDist, density, falloff)
 *    8..11    albedo + anisotropy
 *    12..27   invViewProj          (mat4)
 *    28..43   sunShadowMatrix      (mat4)
 *    44..47   cameraXYZ + innerRadius
 *    48..51   sunDirXYZ + sunIntensity
 *    52..55   moonDirXYZ + moonPhase × moonIntensity
 *    56..59   occlusion            (enableScatteringOcclusion, ambientStrength,
 *                                   shadowMapValid, shadowDarkness)
 *    60..63   noise                (enableVaryingDensity, noiseScale,
 *                                   noiseStrength, _pad)
 *    64..67   cameraAltitudeRTE
 *    68..71   altitudeCurvature    (oneOverDenom, groundFogReference,
 *                                   baseSurfaceAltitude, _pad)
 *    72..75   cloudShadow          (enable, layerBottom, layerTop, coverage)
 *    76..79   cloudWindAndTime     (windDir.xy, windSpeed, time)
 *    80..83   cloudDensityShape    (densityMultiplier, absorption,
 *                                   noiseScale, _pad)
 *    84..87   groundFog            (enabled, intensity, bandHeight,
 *                                   peakDensity)
 *    88..91   iblAmbient           (enable, atmosphereThickness, scale, _pad)
 *    92..95   temporal             (enableJitter, frameIndex, _pad, _pad)
 *    96..99   cloudShadowHiFi      (enable, absorption, strength, _pad)
 *    100..115 cloudShadowSunViewVP (mat4 — world ECEF → sun ortho clip)
 *    116..119 multiScatter         (enable, octaves, decayA, decayB)
 *    120..123 multiScatterPhase    (decayC, _pad, _pad, _pad)
 *
 * Each of the five opt-in blocks — `iblAmbient`, `temporal`,
 * `cloudShadowHiFi`, `multiScatter` and the ground-fog datum at slot 69 — is
 * read by exactly one branch of one kernel and is written as zero when its
 * flag is clear, so a flag-off frame consumes none of those floats and
 * produces bytes identical to a build that never had them. Extending the
 * buffer therefore cannot perturb the default path; reordering it can, because
 * the WGSL struct offsets are positional.
 */
export const VOLUMETRIC_FOG_PARAMS_FLOATS = 124;

export const VOLUMETRIC_FOG_PARAMS_BYTES = VOLUMETRIC_FOG_PARAMS_FLOATS * 4;

/** CompositeUniforms float count: mat4 (16) + 2 × vec4 (8) = 24 floats. */
export const COMPOSITE_UNIFORMS_FLOATS = 24;

export const COMPOSITE_UNIFORMS_BYTES = COMPOSITE_UNIFORMS_FLOATS * 4;

/**
 * Float count of the temporal resolve pass's uniform block. Must equal the WGSL
 * `TemporalUniforms` struct length:
 *     0..15   previousViewProjection
 *     16..31  invViewProj (current frame — reconstruct froxel world pos)
 *     32..35  cameraAndInner   (camera.xyz, innerRadius)
 *     36..39  gridParams       (width, height, depth, _pad)  [as f32]
 *     40..43  depthParams      (near, far/maxDist, alpha, firstFrame)
 */
export const FOG_TEMPORAL_UNIFORMS_FLOATS = 44;

export const FOG_TEMPORAL_UNIFORMS_BYTES = FOG_TEMPORAL_UNIFORMS_FLOATS * 4;

/**
 * Per-frame exponential-accumulation blend alpha: the fraction of the new
 * jittered march folded in each frame, with the history keeping 1−alpha. 0.05
 * gives roughly a 20-frame effective history, which is long enough to fully
 * resolve the jittered march while the neighbourhood clamp keeps motion crisp.
 */
export const FOG_TEMPORAL_BLEND_ALPHA = 0.05;

export interface FogCompositeBindGroupEntry {
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  sampler: GPUSampler;
  colorView: GPUTextureView;
  depthView: GPUTextureView;
  outputFormat: GPUTextureFormat;
  fogSourceView: GPUTextureView;
  bindGroup: GPUBindGroup;
}

export interface FogTemporalResolveBindGroupEntry {
  layout: GPUBindGroupLayout;
  uniformBuffer: GPUBuffer;
  currentView: GPUTextureView;
  readView: GPUTextureView;
  sampler: GPUSampler;
  writeView: GPUTextureView;
  bindGroup: GPUBindGroup;
}

/**
 * GPU resources owned by one VolumetricFog renderer instance. Allocated
 * lazily on first `update()` call and rebuilt when the resolution band
 * changes (quality preset switch or VPT auto-tune).
 */
export interface VolumetricFogResources {
  // Resolution band currently allocated. Used to detect quality changes.
  resolutionKey: QualityKey;
  width: number;
  height: number;
  depth: number;

  // 3D textures.
  densityTexture: GPUTexture;
  densityView: GPUTextureView;
  scatteringTexture: GPUTexture;
  scatteringView: GPUTextureView;
  integratedTexture: GPUTexture;
  integratedView: GPUTextureView;
  // Sampling view (filterable) for the composite pass — same texture
  // as `integratedView` but created with default usage so the composite
  // shader can sample it.
  integratedSampleView: GPUTextureView;

  // Compute pipelines — one per pass. Phase 5b uses three distinct
  // bind group layouts (and matching pipeline layouts) because the
  // density / scattering / integrate passes have different read-vs-write
  // texture access patterns and WGSL doesn't permit aliasing the same
  // `@binding` slot across access modes.
  computeShaderModule: GPUShaderModule;
  densityBindGroupLayout: GPUBindGroupLayout;
  densityPipeline: GPUComputePipeline;
  densityBindGroup: GPUBindGroup;
  scatteringBindGroupLayout: GPUBindGroupLayout;
  scatteringPipeline: GPUComputePipeline;
  // Phase 5c: scattering bind group is rebuilt when the bound sun
  // shadow map view changes (initially the placeholder, then the real
  // map once a shadow-casting sun is active).
  scatteringBindGroup: GPUBindGroup;
  scatteringBoundShadowView: GPUTextureView | null;
  integrateBindGroupLayout: GPUBindGroupLayout;
  integratePipeline: GPUComputePipeline;
  integrateBindGroup: GPUBindGroup;

  // Double-buffered (ping-pong) 3D froxel history pair and the
  // reproject/clamp/blend resolve pipeline. All of it is opt-in. With temporal
  // off the history textures are a shared 1×1×1 placeholder, so the resolve
  // bind-group layout never forks and the integrate pass output is unchanged;
  // the resolve pass is never dispatched and the composite samples
  // `integratedSampleView`. With temporal on the full-resolution history pair
  // is allocated lazily on first use, the integrate pass writes the raw current
  // march to `integratedTexture`, the resolve pass reprojects the previous
  // history, blends, and writes the new history, and the composite samples that
  // freshly-written history instead.
  //
  // The history matches the froxel volume's format and dimensions (rgba16float,
  // W×H×D) because it accumulates the integrated 3D scattering volume directly.
  // `temporalHistoryAllocated` is false until the real pair is built.
  temporalHistoryAllocated: boolean;
  temporalHistoryTexture: [GPUTexture | null, GPUTexture | null];
  temporalHistoryStorageView: [GPUTextureView | null, GPUTextureView | null];
  temporalHistorySampleView: [GPUTextureView | null, GPUTextureView | null];
  temporalRead: number; // ping-pong index (0/1) of the history to READ this frame
  temporalFirstFrame: boolean;
  // 1×1×1 placeholder history (storage + sample views) bound on the OFF path
  // so the resolve BGL stays constant and nothing forks.
  temporalPlaceholderTexture: GPUTexture;
  temporalPlaceholderStorageView: GPUTextureView;
  temporalPlaceholderSampleView: GPUTextureView;
  temporalResolveBindGroupLayout: GPUBindGroupLayout;
  temporalResolvePipeline: GPUComputePipeline;
  temporalUniformBuffer: GPUBuffer;
  temporalUniformData: Float32Array;
  temporalSampler: GPUSampler;
  // Exact two-slot cache for the two read/write history parities.
  temporalResolveBindGroups: [
    FogTemporalResolveBindGroupEntry | null,
    FogTemporalResolveBindGroupEntry | null,
  ];
  temporalResolveBindGroupNextSlot: number;

  // Phase 5c — sun shadow map placeholder + comparison sampler.
  // The placeholder is a 1×1 depth32float texture cleared to 1.0
  // (max depth = "fully lit"). When a real shadow map is bound the
  // scattering bind group is rebuilt to point at it; the placeholder
  // stays around for the fallback path.
  shadowPlaceholderTexture: GPUTexture;
  shadowPlaceholderView: GPUTextureView;
  shadowComparisonSampler: GPUSampler;

  // Sky-LUT / image-based ambient resources for the scattering pass. Bound
  // unconditionally — as placeholders until the real atmosphere transmittance
  // LUT and atmosphere-derived spherical-harmonic buffer arrive — so the
  // scattering bind-group layout never forks; the WGSL only samples them when
  // the `u.iblAmbient.x` flag is set, and the default of 0 keeps the
  // flat-constant ambient term.
  //   - 1×1 white rgba16float transmittance placeholder + a linear
  //     sampler for the (cosZenith, altitude) LUT lookup.
  //   - 160-byte zero-filled SH placeholder buffer (9 vec4 coeffs +
  //     control vec4 with control.w = 0, so SH contributes nothing). The
  //     real buffer is the scene env-manager's `_webgpuSHBuffer`.
  // The scattering bind group is rebuilt, alongside the shadow-view rebuild,
  // whenever the bound transmittance view or SH buffer changes.
  iblTransmittancePlaceholderTexture: GPUTexture;
  iblTransmittancePlaceholderView: GPUTextureView;
  iblLutSampler: GPUSampler;
  iblShPlaceholderBuffer: GPUBuffer;
  // The transmittance view + SH buffer currently bound in the scattering
  // bind group. Tracked so the rebuild only fires on an actual change.
  scatteringBoundTransmittanceView: GPUTextureView | null;
  scatteringBoundShBuffer: GPUBuffer | null;
  // Beer shadow map (binding 11) and its sampler (binding 12). The placeholder,
  // a 1×1 zero r16float that reads as transmittance 1, is bound when the hi-fi
  // flag is off; the real cloud beer shadow map is bound when it is on.
  // `scatteringBoundBeerShadowView` tracks the currently-bound view so the
  // rebuild only fires on a change.
  beerShadowPlaceholderTexture: GPUTexture;
  beerShadowPlaceholderView: GPUTextureView;
  beerShadowSampler: GPUSampler;
  scatteringBoundBeerShadowView: GPUTextureView | null;

  // Params uniform for the compute passes.
  paramsBuffer: GPUBuffer;
  paramsData: Float32Array;
  paramsU32: Uint32Array;

  // Composite pass resources.
  compositeShaderModule: GPUShaderModule;
  compositeBindGroupLayout: GPUBindGroupLayout;
  // The render pipeline is materialized through
  // `webgpuPipelineCache.getPipeline()`, which resolves asynchronously. On the
  // first frame after fog is enabled the pipeline is still in flight and
  // `composite()` early-exits, so there is a one-frame visual gap that recovers
  // on the next frame. The `compositePipelineEntry` slot tracks the descriptor
  // and in-flight state for re-resolution.
  compositePipeline: GPURenderPipeline | null;
  compositePipelineEntry: {
    descriptor: WebGPURenderPipelineDescriptor;
    pipeline: GPURenderPipeline | null;
    pending: boolean;
  };
  compositeUniformBuffer: GPUBuffer;
  compositeUniformData: Float32Array;
  compositeSampler: GPUSampler;
  // Exact-identity two-slot cache. Temporal fog alternates between two history
  // views every frame; a single "last view" cache therefore allocated one bind
  // group every frame. Two slots cover both parity identities while still
  // rebuilding on color/depth/format changes.
  compositeBindGroups: [
    FogCompositeBindGroupEntry | null,
    FogCompositeBindGroupEntry | null,
  ];
  compositeBindGroupNextSlot: number;
}

export function getOrCreateFogTemporalResolveBindGroup(
  device: GPUDevice,
  resources: Pick<
    VolumetricFogResources,
    | "temporalResolveBindGroupLayout"
    | "temporalUniformBuffer"
    | "temporalSampler"
    | "temporalResolveBindGroups"
    | "temporalResolveBindGroupNextSlot"
  >,
  currentView: GPUTextureView,
  readView: GPUTextureView,
  writeView: GPUTextureView,
): GPUBindGroup {
  for (let i = 0; i < resources.temporalResolveBindGroups.length; i++) {
    const entry = resources.temporalResolveBindGroups[i];
    if (
      entry?.layout === resources.temporalResolveBindGroupLayout &&
      entry.uniformBuffer === resources.temporalUniformBuffer &&
      entry.currentView === currentView &&
      entry.readView === readView &&
      entry.sampler === resources.temporalSampler &&
      entry.writeView === writeView
    ) {
      return entry.bindGroup;
    }
  }

  const bindGroup = device.createBindGroup({
    label: "VolumetricFog_TemporalResolveBindGroup",
    layout: resources.temporalResolveBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: resources.temporalUniformBuffer } },
      { binding: 1, resource: currentView },
      { binding: 2, resource: readView },
      { binding: 3, resource: resources.temporalSampler },
      { binding: 4, resource: writeView },
    ],
  });
  const slot = resources.temporalResolveBindGroupNextSlot;
  resources.temporalResolveBindGroups[slot] = {
    layout: resources.temporalResolveBindGroupLayout,
    uniformBuffer: resources.temporalUniformBuffer,
    currentView,
    readView,
    sampler: resources.temporalSampler,
    writeView,
    bindGroup,
  };
  resources.temporalResolveBindGroupNextSlot = (slot + 1) & 1;
  return bindGroup;
}

export function clearFogTemporalResolveBindGroupCache(
  resources: Pick<
    VolumetricFogResources,
    "temporalResolveBindGroups" | "temporalResolveBindGroupNextSlot"
  >,
): void {
  resources.temporalResolveBindGroups = [null, null];
  resources.temporalResolveBindGroupNextSlot = 0;
}

/**
 * Resolve the composite bind group from a bounded exact-identity cache.
 * Exported for a GPU-free allocation contract test.
 */
export function getOrCreateFogCompositeBindGroup(
  device: GPUDevice,
  resources: Pick<
    VolumetricFogResources,
    | "compositeBindGroupLayout"
    | "compositeUniformBuffer"
    | "compositeSampler"
    | "compositeBindGroups"
    | "compositeBindGroupNextSlot"
  >,
  colorView: GPUTextureView,
  depthView: GPUTextureView,
  outputFormat: GPUTextureFormat,
  fogSourceView: GPUTextureView,
): GPUBindGroup {
  for (let i = 0; i < resources.compositeBindGroups.length; i++) {
    const entry = resources.compositeBindGroups[i];
    if (
      entry?.layout === resources.compositeBindGroupLayout &&
      entry.uniformBuffer === resources.compositeUniformBuffer &&
      entry.sampler === resources.compositeSampler &&
      entry.colorView === colorView &&
      entry.depthView === depthView &&
      entry.outputFormat === outputFormat &&
      entry.fogSourceView === fogSourceView
    ) {
      return entry.bindGroup;
    }
  }

  const bindGroup = device.createBindGroup({
    label: "VolumetricFog_CompositeBindGroup",
    layout: resources.compositeBindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: resources.compositeUniformBuffer } },
      { binding: 1, resource: resources.compositeSampler },
      { binding: 2, resource: colorView },
      { binding: 3, resource: depthView },
      { binding: 4, resource: fogSourceView },
    ],
  });
  const slot = resources.compositeBindGroupNextSlot;
  resources.compositeBindGroups[slot] = {
    layout: resources.compositeBindGroupLayout,
    uniformBuffer: resources.compositeUniformBuffer,
    sampler: resources.compositeSampler,
    colorView,
    depthView,
    outputFormat,
    fogSourceView,
    bindGroup,
  };
  resources.compositeBindGroupNextSlot = (slot + 1) & 1;
  return bindGroup;
}

export function clearFogCompositeBindGroupCache(
  resources: Pick<
    VolumetricFogResources,
    "compositeBindGroups" | "compositeBindGroupNextSlot"
  >,
): void {
  resources.compositeBindGroups = [null, null];
  resources.compositeBindGroupNextSlot = 0;
}
