/// <reference types="@webgpu/types" />
/**
 * The FFT ocean's compute side: the simulation textures, uniform buffers,
 * pipelines and bind groups of the spectrum -> evolve -> inverse FFT -> merge
 * chain, and the per-frame recording of its dispatches. Split out of
 * `WebGPUOceanRenderer.ts`, which keeps the pipeline lifecycle, the uniform
 * uploads and the draw.
 *
 * Two inverse-FFT kernels are kept, selected per frame by the surface's
 * `ifftKernel`:
 *   - "stockham" (default): `OceanStockhamIFFT.wgsl`, two dispatches per frame
 *     (rows, then columns), each running all log2(N) stages in workgroup
 *     memory on both complex fields at once.
 *   - "pingpong": `OceanIFFT.wgsl`, one global ping-pong dispatch per stage,
 *     per axis, per field — 4 * log2(N) = 32 dispatches per frame.
 * Both read the one `OceanTwiddle.wgsl` texture and perform the same stage
 * arithmetic, so they produce the same field; both end with the result in
 * field A, which is what the merge binds.
 *
 * @private
 */
import OceanInitialSpectrumWGSL from "../../Shaders/WebGPU/Ocean/OceanInitialSpectrum.js";
import OceanTwiddleWGSL from "../../Shaders/WebGPU/Ocean/OceanTwiddle.js";
import OceanTimeSpectrumWGSL from "../../Shaders/WebGPU/Ocean/OceanTimeSpectrum.js";
import OceanIFFTWGSL from "../../Shaders/WebGPU/Ocean/OceanIFFT.js";
import OceanStockhamIFFTWGSL from "../../Shaders/WebGPU/Ocean/OceanStockhamIFFT.js";
import OceanMergeWGSL from "../../Shaders/WebGPU/Ocean/OceanMerge.js";
import OceanFoamAdvectWGSL from "../../Shaders/WebGPU/Ocean/OceanFoamAdvect.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  texture as textureEntry,
  storageTexture,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";
import type WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import type {
  OceanAtmosphereSource,
  OceanSliceSlot,
} from "./WebGPUOceanDrawUniforms.js";
import {
  createOceanMergeMipResources,
  createOceanSpdMipResources,
  recordOceanMipPyramid,
} from "./WebGPUOceanSpdAndMultiRate.js";
import type { OceanDynamicUploadAndCompositeCache } from "./WebGPUOceanLifecycle.js";

export const N = 256; // cascade resolution (fits WebGPU default 256 workgroup limit)
export const LOG2N = 8;
export const CASCADE_COUNT = 3;
export const DEFAULT_CASCADE_LENGTHS: readonly [number, number, number] = [
  379.0, 67.0, 11.0,
];
const WG = 8; // workgroup size per axis
const MIP_DIMS = { n: N, log2n: LOG2N, cascades: CASCADE_COUNT, wg: WG };
const DISPATCH = N / WG; // 32

/** The inverse-FFT kernel a surface selects. */
export type OceanIfftKernel = "stockham" | "pingpong";

/**
 * The kernel a surface asked for: `"pingpong"` only when it says so exactly,
 * otherwise the default `"stockham"`.
 */
export function resolveOceanIfftKernel(value: unknown): OceanIfftKernel {
  return value === "pingpong" ? "pingpong" : "stockham";
}

const _oceanShaderModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();
export function getOceanShaderModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let cache = _oceanShaderModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _oceanShaderModuleCaches.set(device, cache);
  }
  return cache;
}

export interface OceanDrawState {
  /** Logical View captured when this draw was queued. */
  logicalView?: object;
  renderPipelineFailed?: boolean;
  renderPipelineGeneration: number;
  readyFrames?: number;
  drawFoamIndex?: 0 | 1;
  _lastOceanCloudShadowView?: GPUTextureView | null;
  _lastOceanCloudShadowSampler?: GPUSampler | null;
  cameraUniformBuffer: GPUBuffer | null;
  cameraUniformData: Float32Array;
  oceanUniformBuffer: GPUBuffer | null;
  oceanUniformData: Float32Array;
  oceanAtmoData?: Float32Array;
  _atmoSource?: OceanAtmosphereSource | null;
  vesselEmitterBuffer: GPUBuffer | null;
  renderShaderModule: GPUShaderModule | null;
  renderBindGroup: GPUBindGroup | null;
  renderBindGroups: (GPUBindGroup | null)[];
  renderPipeline: GPURenderPipeline | null;
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  renderPipelineRequestPending: boolean;
  submergedRenderPipeline?: GPURenderPipeline | null;
  submergedRenderPipelineDescriptor?: WebGPURenderPipelineDescriptor | null;
  submergedRenderPipelineRequestPending?: boolean;
  submergedRenderPipelineFailed?: boolean;
  _submergedDepthM?: number;
  command: WebGPUDrawCommand | null;
  _scenePipelineFormat?: GPUTextureFormat;
  _msaaSamples?: number;
  _pipelineFormatGeneration?: number;
  _logDepthEnabled?: boolean;
  _mrtActive?: boolean;
  _wholeEarthCdlod?: boolean;
  _useShaderF16?: boolean;
  _lastRefractionView?: GPUTextureView | null;
  _lastGlobeDepthView?: GPUTextureView | null;
  _lastCloudShadowView?: GPUTextureView | null;
  _lastUnderwaterGodRaysView?: GPUTextureView | null;
  _lastCoastalSweView?: GPUTextureView | null;
  _lastWakeFieldView?: GPUTextureView | null;
  _lastHydroFlowBuffer?: GPUBuffer | null;
  _lastToroidalClipmapView?: GPUTextureView | null;
  _lastSkyCloudProbeView?: GPUTextureView | null;
  sliceSlots?: Map<number, OceanSliceSlot>;
  cdlodBindGroup?: GPUBindGroup | null;
  cdlodBindGroups?: (GPUBindGroup | null)[];
  cdlodSliceSlots?: Map<number, OceanSliceSlot>;
  _lastCdlodRefractionView?: GPUTextureView | null;
  _lastCdlodGlobeDepthView?: GPUTextureView | null;
  _lastCdlodCloudShadowView?: GPUTextureView | null;
  _lastCdlodUnderwaterGodRaysView?: GPUTextureView | null;
  _lastCdlodCoastalSweView?: GPUTextureView | null;
  _lastCdlodWakeFieldView?: GPUTextureView | null;
  _lastCdlodHydroFlowBuffer?: GPUBuffer | null;
  _lastCdlodToroidalClipmapView?: GPUTextureView | null;
  _lastCdlodSkyCloudProbeView?: GPUTextureView | null;
}

export interface OceanCache
  extends OceanDynamicUploadAndCompositeCache, OceanDrawState {
  device: GPUDevice | null;
  initialized: boolean;
  paramsDirty: boolean;
  frameNumber: number;
  /**
   * The last wave phase, in seconds, this surface was advanced to. Carried so
   * a frame that arrives without a clock can continue from where the clock
   * left off instead of restarting on an unrelated origin.
   */
  simulationSeconds: number;
  hasValidBake?: boolean;
  _lastH0BakeWallMs?: number;
  lastDispatchedTime: number;
  lastDispatchedKernel?: OceanIfftKernel;
  activeFoamIndex: 0 | 1;
  hydroFlowBuffer?: GPUBuffer | null;
  hydroFlowPlaceholder?: GPUBuffer | null;
  _hydroFlowAnchorU?: number;
  _hydroFlowAnchorV?: number;
  // Simulation textures
  noiseTexture: GPUTexture | null;
  h0Texture: GPUTexture | null;
  twiddleTexture: GPUTexture | null;
  field1: GPUTexture[]; // [A,B] rg32float ping-pong (Dy+iDx)
  field2: GPUTexture[]; // [A,B] rg32float ping-pong (Dz)
  displacementTexture: GPUTexture | null;
  displacementSampleView?: GPUTextureView | null;
  displacementFallback2DView?: GPUTextureView | null;
  slopeTexture: GPUTexture | null;
  slopeSampleView?: GPUTextureView | null;
  foamHistory: GPUTexture[]; // [A,B] rgba16float 256x256x3 ping-pong
  foamSampleViews: (GPUTextureView | null)[];
  displacementSampler: GPUSampler | null;
  // Compute pipelines
  initPipeline: GPUComputePipeline | null;
  twiddlePipeline: GPUComputePipeline | null;
  evolvePipeline: GPUComputePipeline | null;
  ifftHPipeline: GPUComputePipeline | null;
  ifftVPipeline: GPUComputePipeline | null;
  stockhamHPipeline: GPUComputePipeline | null;
  stockhamVPipeline: GPUComputePipeline | null;
  mergePipeline: GPUComputePipeline | null;
  foamAdvectPipeline: GPUComputePipeline | null;
  spdMipPipeline?: GPUComputePipeline | null;
  computePipelinesReady?: boolean;
  /**
   * Terminal: an async compute pipeline creation was rejected. Set once, after
   * the one permanent error is logged, and cleared only by a re-initialisation.
   */
  computePipelinesFailed?: boolean;
  /**
   * Bumped by every full compute resource (re)initialisation or teardown. An
   * async compute pipeline result is ignored when it no longer matches.
   */
  computeGeneration: number;
  coastalNightGlowIntensity?: number;
  // Compute bind groups
  initBindGroup: GPUBindGroup | null;
  twiddleBindGroup: GPUBindGroup | null;
  evolveBindGroup: GPUBindGroup | null;
  ifftBindGroups1: (GPUBindGroup | null)[]; // [0..7] per stage, field1
  ifftBindGroups2: (GPUBindGroup | null)[];
  // Stockham: H reads field A writes B, V reads B writes A (merge reads A).
  stockhamHBindGroup: GPUBindGroup | null;
  stockhamVBindGroup: GPUBindGroup | null;
  mergeBindGroup: GPUBindGroup | null;
  mipBindGroups: GPUBindGroup[];
  spdMipBindGroups?: GPUBindGroup[];
  // Mirror of the primitive's spdMipPyramid switch for the frame being recorded.
  useSpdMipPyramid?: boolean;
  foamAdvectBindGroups: (GPUBindGroup | null)[];
  ifftBGL: GPUBindGroupLayout | null;
  // Compute uniform buffers
  initParamsBuffer: GPUBuffer | null;
  twiddleParamsBuffer: GPUBuffer | null;
  timeParamsBuffer: GPUBuffer | null;
  stockhamParamsBuffer?: GPUBuffer | null;
  stockhamParamsScratch?: Uint32Array<ArrayBuffer>;
  mergeParamsBuffer: GPUBuffer | null;
  spdMipParamsBuffers?: GPUBuffer[];
  spdMipParamsScratch?: Uint32Array<ArrayBuffer>;
  foamAdvectParamsBuffer: GPUBuffer | null;
  multiRateStep?: number;
  firstCascadeLayer?: number;
  activeCascadeLayers?: number;
  _advanceMultiRate?: (
    device: GPUDevice,
    cache: OceanCache,
    p: { _multiRateCascades?: boolean },
    activeKernel: string,
    bake: boolean,
    cameraHeightM?: number,
  ) => { firstLayer: number; activeLayers: number };
  lastLayerFoamTime?: [number, number, number];
  _multiRateMotionReset?: boolean;
  _lastMultiRateCamera?: { x: number; y: number; z: number };
  _lastMultiRateAnchor?: { x: number; y: number; z: number };
  // Reused 48-byte CPU scratch for time parameters.
  timeParamsScratch: ArrayBuffer | null;
  timeParamsU32?: Uint32Array;
  timeParamsF32?: Float32Array;
  // Reused 48-byte CPU scratch for merge parameters.
  mergeParamsScratch: ArrayBuffer | null;
  mergeParamsU32?: Uint32Array;
  mergeParamsF32?: Float32Array;
  // Reused 48-byte CPU scratch for temporal foam advection parameters.
  foamAdvectParamsScratch: ArrayBuffer | null;
  foamAdvectParamsU32?: Uint32Array;
  foamAdvectParamsF32?: Float32Array;
  stepBuffers: GPUBuffer[]; // [0..7]
  mipStepBuffers: GPUBuffer[]; // [1..8]
  // Render side
  gridVertexBuffer: GPUBuffer | null;
  gridIndexBuffer: GPUBuffer | null;
  gridIndexCount: number;
  renderBindGroupLayout: GPUBindGroupLayout | null;
  renderPipelineLayout: GPUPipelineLayout | null;
  underwaterGodRaysView?: GPUTextureView | null;
  underwaterGodRaysActive?: boolean;
  underwaterQuarterTexture?: GPUTexture | null;
  underwaterQuarterSampleView?: GPUTextureView | null;
  underwaterQuarterStorageView?: GPUTextureView | null;
  underwaterUpsampledTexture?: GPUTexture | null;
  underwaterUpsampledSampleView?: GPUTextureView | null;
  underwaterUpsampledStorageView?: GPUTextureView | null;
  underwaterQuarterWidth?: number;
  underwaterQuarterHeight?: number;
  underwaterFullWidth?: number;
  underwaterFullHeight?: number;
  underwaterParamsBuffer?: GPUBuffer | null;
  underwaterParamsScratch?: ArrayBuffer | null;
  underwaterParamsU32?: Uint32Array;
  underwaterParamsF32?: Float32Array;
  underwaterMarchBGL?: GPUBindGroupLayout | null;
  underwaterUpsampleBGL?: GPUBindGroupLayout | null;
  underwaterMarchPipeline?: GPUComputePipeline | null;
  underwaterUpsamplePipeline?: GPUComputePipeline | null;
  underwaterPipelinesReady?: boolean;
  underwaterPipelinesRequested?: boolean;
  underwaterPipelinesFailed?: boolean;
  underwaterMarchBindGroup?: GPUBindGroup | null;
  underwaterUpsampleBindGroup?: GPUBindGroup | null;
  _lastUnderwaterDepthView?: GPUTextureView | null;
  _lastUnderwaterSlopeView?: GPUTextureView | null;
  _underwaterPassInFlight?: boolean;
  _underwaterReentryLogged?: boolean;
  _underwaterMissingSlopeLogged?: boolean;
  coastalSweActive?: boolean;
  coastalSweHalfExtentM?: number;
  coastalSweGridSize?: number;
  coastalSwePingIndex?: 0 | 1;
  coastalSweStateInitialized?: boolean;
  coastalSweStateTextures?: [GPUTexture, GPUTexture];
  coastalSweStateViews?: [GPUTextureView, GPUTextureView];
  coastalSweBedTexture?: GPUTexture | null;
  coastalSweBedView?: GPUTextureView | null;
  coastalSweSurfaceTexture?: GPUTexture | null;
  coastalSweSurfaceSampleView?: GPUTextureView | null;
  coastalSweSurfaceStorageView?: GPUTextureView | null;
  coastalSweSurfaceView?: GPUTextureView | null;
  coastalSweParamsBuffer?: GPUBuffer | null;
  coastalSweParamsScratch?: ArrayBuffer | null;
  coastalSweParamsU32?: Uint32Array;
  coastalSweParamsF32?: Float32Array;
  coastalSweInitBGL?: GPUBindGroupLayout | null;
  coastalSweStepBGL?: GPUBindGroupLayout | null;
  coastalSwePackBGL?: GPUBindGroupLayout | null;
  coastalSweInitPipeline?: GPUComputePipeline | null;
  coastalSweStepPipeline?: GPUComputePipeline | null;
  coastalSwePackPipeline?: GPUComputePipeline | null;
  coastalSwePipelinesReady?: boolean;
  coastalSwePipelinesRequested?: boolean;
  coastalSwePipelinesFailed?: boolean;
  coastalSweInitBindGroup?: GPUBindGroup | null;
  coastalSweStepBindGroups?: [GPUBindGroup, GPUBindGroup];
  coastalSwePackBindGroups?: [GPUBindGroup, GPUBindGroup];
  _coastalSweBedVer?: number;
  _coastalSweResetVer?: number;
  _coastalSwePassInFlight?: boolean;
  _coastalSweReentryLogged?: boolean;
  wakeFieldView?: GPUTextureView | null;
  cdlodGridVertexBuffer?: GPUBuffer | null;
  cdlodGridIndexBuffer?: GPUBuffer | null;
  cdlodGridIndexCount?: number;
  cdlodNodeBuffer?: GPUBuffer | null;
  hullExclusionBuffer?: GPUBuffer | null;
  cdlodBindGroupLayout?: GPUBindGroupLayout | null;
  cdlodPipelineLayout?: GPUPipelineLayout | null;
  cdlodCandidateBuffer?: GPUBuffer | null;
  cdlodIndirectArgsBuffer?: GPUBuffer | null;
  cdlodCullUniformBuffer?: GPUBuffer | null;
  cdlodCullUniformScratch?: ArrayBuffer | null;
  cdlodFallbackOccupancyTex?: GPUTexture | null;
  cdlodFallbackOccupancyView?: GPUTextureView | null;
  cdlodIndirectResetPipeline?: GPUComputePipeline | null;
  cdlodIndirectCullPipeline?: GPUComputePipeline | null;
  cdlodIndirectBGL?: GPUBindGroupLayout | null;
  cdlodIndirectBindGroup?: GPUBindGroup | null;
  _lastCdlodOccupancyView?: GPUTextureView | null;
}

// Deterministic Box-Muller Gaussian noise across all 3 cascade layers
// (rgba32float, 4 gaussians/texel, independent draws per layer).
function makeNoise(): Float32Array<ArrayBuffer> {
  const texelCount = N * N * CASCADE_COUNT;
  const data = new Float32Array(texelCount * 4);
  let seed = 0x9e3779b9 >>> 0;
  const rand = () => {
    // xorshift32
    seed ^= seed << 13;
    seed >>>= 0;
    seed ^= seed >> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed / 0xffffffff;
  };
  const gauss = () => {
    let u = rand();
    const v = rand();
    if (u < 1e-7) {
      u = 1e-7;
    }
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  };
  for (let i = 0; i < texelCount; i++) {
    data[i * 4 + 0] = gauss();
    data[i * 4 + 1] = gauss();
    data[i * 4 + 2] = gauss();
    data[i * 4 + 3] = gauss();
  }
  return data;
}

function createComputeTexture(
  device: GPUDevice,
  format: GPUTextureFormat,
  label: string,
): GPUTexture {
  return device.createTexture({
    label,
    size: { width: N, height: N, depthOrArrayLayers: CASCADE_COUNT },
    format,
    usage:
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST,
  });
}

/**
 * Create the compute textures, buffers, bind groups and pipeline descriptors.
 * Returns the descriptors in the order the renderer's
 * `requestComputePipelines` assigns them: init, twiddle, evolve, ping-pong
 * IFFT H and V, merge, Stockham H and V, and temporal foam advection.
 */
export function createOceanComputeResources(
  device: GPUDevice,
  cache: OceanCache,
): GPUComputePipelineDescriptor[] {
  const moduleCache = getOceanShaderModuleCache(device);

  // ── Textures (256x256x3 array cascades; twiddle stays shared 2D) ──
  cache.noiseTexture = device.createTexture({
    label: "Ocean noise",
    size: { width: N, height: N, depthOrArrayLayers: CASCADE_COUNT },
    format: "rgba32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: cache.noiseTexture },
    makeNoise(),
    { bytesPerRow: N * 16, rowsPerImage: N },
    { width: N, height: N, depthOrArrayLayers: CASCADE_COUNT },
  );
  cache.h0Texture = createComputeTexture(device, "rgba32float", "Ocean h0");
  cache.twiddleTexture = device.createTexture({
    label: "Ocean twiddle",
    size: { width: LOG2N, height: N },
    format: "rgba32float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  cache.field1 = [
    createComputeTexture(device, "rg32float", "Ocean field1A"),
    createComputeTexture(device, "rg32float", "Ocean field1B"),
  ];
  cache.field2 = [
    createComputeTexture(device, "rg32float", "Ocean field2A"),
    createComputeTexture(device, "rg32float", "Ocean field2B"),
  ];
  cache.displacementTexture = device.createTexture({
    label: "Ocean displacement",
    size: { width: N, height: N, depthOrArrayLayers: CASCADE_COUNT },
    mipLevelCount: LOG2N + 1,
    format: "rgba16float",
    usage:
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.COPY_SRC,
  });
  cache.slopeTexture = device.createTexture({
    label: "Ocean slope-variance",
    size: { width: N, height: N, depthOrArrayLayers: CASCADE_COUNT },
    mipLevelCount: LOG2N + 1,
    format: "rgba16float",
    usage:
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_SRC,
  });
  cache.foamHistory = [
    createComputeTexture(device, "rgba16float", "Ocean foam A"),
    createComputeTexture(device, "rgba16float", "Ocean foam B"),
  ];
  cache.activeFoamIndex = 0;
  cache.displacementSampleView = cache.displacementTexture.createView({
    dimension: "2d-array",
  });
  cache.displacementFallback2DView = cache.displacementTexture.createView({
    dimension: "2d",
    baseArrayLayer: 0,
    arrayLayerCount: 1,
    baseMipLevel: 0,
    mipLevelCount: 1,
  });
  cache.slopeSampleView = cache.slopeTexture.createView({
    dimension: "2d-array",
  });
  cache.foamSampleViews = [
    cache.foamHistory[0].createView({ dimension: "2d-array" }),
    cache.foamHistory[1].createView({ dimension: "2d-array" }),
  ];
  cache.displacementSampler = device.createSampler({
    label: "Ocean disp sampler",
    magFilter: "linear",
    minFilter: "linear",
    mipmapFilter: "linear",
    addressModeU: "repeat",
    addressModeV: "repeat",
  });

  // ── Uniform buffers ──
  cache.initParamsBuffer = device.createBuffer({
    label: "Ocean init params",
    size: 80,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  cache.twiddleParamsBuffer = device.createBuffer({
    label: "Ocean twiddle params",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  cache.timeParamsBuffer = device.createBuffer({
    label: "Ocean time params",
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  cache.mergeParamsBuffer = device.createBuffer({
    label: "Ocean merge params",
    size: 48,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  cache.foamAdvectParamsBuffer = device.createBuffer({
    label: "Ocean foam advect params",
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  cache.stepBuffers = [];
  for (let s = 0; s < LOG2N; s++) {
    const buf = device.createBuffer({
      label: `Ocean ifft step ${s}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buf, 0, new Uint32Array([s, 0, 0, 0]));
    cache.stepBuffers.push(buf);
  }
  cache.mipStepBuffers = [];
  const spdMipDesc = createOceanSpdMipResources(device, cache, moduleCache);

  // ── Compute pipelines + bind groups ──
  const arrayView = (tex: GPUTexture): GPUTextureView =>
    tex.createView({ dimension: "2d-array" });
  const mipView = (tex: GPUTexture, level: number): GPUTextureView =>
    tex.createView({
      dimension: "2d-array",
      baseMipLevel: level,
      mipLevelCount: 1,
    });
  const arrayInput = (binding: number): GPUBindGroupLayoutEntry =>
    textureEntry(binding, Stage.COMPUTE, {
      sampleType: "unfilterable-float",
      viewDimension: "2d-array",
    });
  const arrayOutput = (
    binding: number,
    format: GPUTextureFormat,
  ): GPUBindGroupLayoutEntry =>
    storageTexture(binding, Stage.COMPUTE, format, {
      access: "write-only",
      viewDimension: "2d-array",
    });

  const initBGL = makeBindGroupLayout(device, "Ocean init BGL", [
    arrayInput(0),
    arrayOutput(1, "rgba32float"),
    uniformBuffer(2, Stage.COMPUTE),
  ]);
  const initDesc: GPUComputePipelineDescriptor = {
    label: "Ocean init pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [initBGL] }),
    compute: {
      module: moduleCache.getOrCreate(
        ShaderSourceId.OCEAN_INITIAL_SPECTRUM,
        OceanInitialSpectrumWGSL,
        0,
        "Ocean init",
      ),
      entryPoint: "initialSpectrum",
    },
  };
  cache.initBindGroup = device.createBindGroup({
    label: "Ocean init BG",
    layout: initBGL,
    entries: [
      { binding: 0, resource: arrayView(cache.noiseTexture) },
      { binding: 1, resource: arrayView(cache.h0Texture) },
      { binding: 2, resource: { buffer: cache.initParamsBuffer } },
    ],
  });

  const twiddleBGL = makeBindGroupLayout(device, "Ocean twiddle BGL", [
    storageTexture(0, Stage.COMPUTE, "rgba32float", { access: "write-only" }),
    uniformBuffer(1, Stage.COMPUTE),
  ]);
  const twiddleDesc: GPUComputePipelineDescriptor = {
    label: "Ocean twiddle pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [twiddleBGL] }),
    compute: {
      module: moduleCache.getOrCreate(
        ShaderSourceId.OCEAN_TWIDDLE,
        OceanTwiddleWGSL,
        0,
        "Ocean twiddle",
      ),
      entryPoint: "precompute",
    },
  };
  cache.twiddleBindGroup = device.createBindGroup({
    label: "Ocean twiddle BG",
    layout: twiddleBGL,
    entries: [
      { binding: 0, resource: cache.twiddleTexture.createView() },
      { binding: 1, resource: { buffer: cache.twiddleParamsBuffer } },
    ],
  });

  const evolveBGL = makeBindGroupLayout(device, "Ocean evolve BGL", [
    arrayInput(0),
    arrayOutput(1, "rg32float"),
    arrayOutput(2, "rg32float"),
    uniformBuffer(3, Stage.COMPUTE),
  ]);
  const evolveDesc: GPUComputePipelineDescriptor = {
    label: "Ocean evolve pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [evolveBGL] }),
    compute: {
      module: moduleCache.getOrCreate(
        ShaderSourceId.OCEAN_TIME_SPECTRUM,
        OceanTimeSpectrumWGSL,
        0,
        "Ocean evolve",
      ),
      entryPoint: "evolve",
    },
  };
  cache.evolveBindGroup = device.createBindGroup({
    label: "Ocean evolve BG",
    layout: evolveBGL,
    entries: [
      { binding: 0, resource: arrayView(cache.h0Texture) },
      { binding: 1, resource: arrayView(cache.field1[0]) },
      { binding: 2, resource: arrayView(cache.field2[0]) },
      { binding: 3, resource: { buffer: cache.timeParamsBuffer } },
    ],
  });

  const ifftBGL = makeBindGroupLayout(device, "Ocean ifft BGL", [
    textureEntry(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
    arrayInput(1),
    arrayOutput(2, "rg32float"),
    uniformBuffer(3, Stage.COMPUTE),
  ]);
  cache.ifftBGL = ifftBGL;
  const ifftLayout = device.createPipelineLayout({
    bindGroupLayouts: [ifftBGL],
  });
  const ifftModule = moduleCache.getOrCreate(
    ShaderSourceId.OCEAN_IFFT,
    OceanIFFTWGSL,
    0,
    "Ocean ifft",
  );
  const ifftHDesc: GPUComputePipelineDescriptor = {
    label: "Ocean ifft H",
    layout: ifftLayout,
    compute: { module: ifftModule, entryPoint: "horizontalStep" },
  };
  const ifftVDesc: GPUComputePipelineDescriptor = {
    label: "Ocean ifft V",
    layout: ifftLayout,
    compute: { module: ifftModule, entryPoint: "verticalStep" },
  };
  // Per-stage bind groups: even step reads A writes B, odd reads B writes A.
  cache.ifftBindGroups1 = [];
  cache.ifftBindGroups2 = [];
  for (let s = 0; s < LOG2N; s++) {
    const inIdx = s % 2 === 0 ? 0 : 1;
    const outIdx = s % 2 === 0 ? 1 : 0;
    cache.ifftBindGroups1.push(
      device.createBindGroup({
        label: `Ocean ifft1 BG ${s}`,
        layout: ifftBGL,
        entries: [
          { binding: 0, resource: cache.twiddleTexture.createView() },
          { binding: 1, resource: arrayView(cache.field1[inIdx]) },
          { binding: 2, resource: arrayView(cache.field1[outIdx]) },
          { binding: 3, resource: { buffer: cache.stepBuffers[s] } },
        ],
      }),
    );
    cache.ifftBindGroups2.push(
      device.createBindGroup({
        label: `Ocean ifft2 BG ${s}`,
        layout: ifftBGL,
        entries: [
          { binding: 0, resource: cache.twiddleTexture.createView() },
          { binding: 1, resource: arrayView(cache.field2[inIdx]) },
          { binding: 2, resource: arrayView(cache.field2[outIdx]) },
          { binding: 3, resource: { buffer: cache.stepBuffers[s] } },
        ],
      }),
    );
  }

  // Stockham IFFT: the same twiddle texture, both fields in one dispatch per
  // axis across all 3 cascade layers, every stage in workgroup memory.
  const stockhamBGL = makeBindGroupLayout(device, "Ocean Stockham IFFT BGL", [
    textureEntry(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
    arrayInput(1),
    arrayInput(2),
    arrayOutput(3, "rg32float"),
    arrayOutput(4, "rg32float"),
    uniformBuffer(5, Stage.COMPUTE),
  ]);
  const stockhamLayout = device.createPipelineLayout({
    bindGroupLayouts: [stockhamBGL],
  });
  const stockhamModule = moduleCache.getOrCreate(
    ShaderSourceId.OCEAN_STOCKHAM_IFFT,
    OceanStockhamIFFTWGSL,
    0,
    "Ocean Stockham IFFT",
  );
  const stockhamHDesc: GPUComputePipelineDescriptor = {
    label: "Ocean Stockham IFFT H",
    layout: stockhamLayout,
    compute: { module: stockhamModule, entryPoint: "horizontalStockham" },
  };
  const stockhamVDesc: GPUComputePipelineDescriptor = {
    label: "Ocean Stockham IFFT V",
    layout: stockhamLayout,
    compute: { module: stockhamModule, entryPoint: "verticalStockham" },
  };
  const stockhamBindGroup = (
    label: string,
    from: number,
    to: number,
  ): GPUBindGroup =>
    device.createBindGroup({
      label,
      layout: stockhamBGL,
      entries: [
        { binding: 0, resource: cache.twiddleTexture!.createView() },
        { binding: 1, resource: arrayView(cache.field1[from]) },
        { binding: 2, resource: arrayView(cache.field2[from]) },
        { binding: 3, resource: arrayView(cache.field1[to]) },
        { binding: 4, resource: arrayView(cache.field2[to]) },
        { binding: 5, resource: { buffer: cache.stockhamParamsBuffer! } },
      ],
    });
  cache.stockhamHBindGroup = stockhamBindGroup("Ocean Stockham H BG", 0, 1);
  cache.stockhamVBindGroup = stockhamBindGroup("Ocean Stockham V BG", 1, 0);

  const mergeBGL = makeBindGroupLayout(device, "Ocean merge BGL", [
    arrayInput(0),
    arrayInput(1),
    arrayOutput(2, "rgba16float"),
    uniformBuffer(3, Stage.COMPUTE),
    arrayOutput(4, "rgba16float"),
  ]);
  const mergeDesc: GPUComputePipelineDescriptor = {
    label: "Ocean merge pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [mergeBGL] }),
    compute: {
      module: moduleCache.getOrCreate(
        ShaderSourceId.OCEAN_MERGE,
        OceanMergeWGSL,
        0,
        "Ocean merge",
      ),
      entryPoint: "merge",
    },
  };
  const dispMip0View = mipView(cache.displacementTexture, 0);
  cache.mergeBindGroup = device.createBindGroup({
    label: "Ocean merge BG",
    layout: mergeBGL,
    entries: [
      { binding: 0, resource: arrayView(cache.field1[0]) },
      { binding: 1, resource: arrayView(cache.field2[0]) },
      { binding: 2, resource: dispMip0View },
      { binding: 3, resource: { buffer: cache.mergeParamsBuffer } },
      { binding: 4, resource: mipView(cache.slopeTexture, 0) },
    ],
  });
  createOceanMergeMipResources(device, cache, mergeBGL, mipView, MIP_DIMS);

  // Ping-pong temporal foam advection (0 -> 1 and 1 -> 0; zero extra copy texture).
  const foamAdvectBGL = makeBindGroupLayout(device, "Ocean foam advect BGL", [
    arrayInput(0),
    arrayInput(1),
    arrayOutput(2, "rgba16float"),
    uniformBuffer(3, Stage.COMPUTE),
  ]);
  const foamAdvectDesc: GPUComputePipelineDescriptor = {
    label: "Ocean foam advect pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [foamAdvectBGL] }),
    compute: {
      module: moduleCache.getOrCreate(
        ShaderSourceId.OCEAN_FOAM_ADVECT,
        OceanFoamAdvectWGSL,
        0,
        "Ocean foam advect",
      ),
      entryPoint: "advectFoam",
    },
  };
  cache.foamAdvectBindGroups = [
    device.createBindGroup({
      label: "Ocean foam advect BG 0->1",
      layout: foamAdvectBGL,
      entries: [
        { binding: 0, resource: cache.foamSampleViews[0]! },
        { binding: 1, resource: dispMip0View },
        { binding: 2, resource: cache.foamSampleViews[1]! },
        { binding: 3, resource: { buffer: cache.foamAdvectParamsBuffer } },
      ],
    }),
    device.createBindGroup({
      label: "Ocean foam advect BG 1->0",
      layout: foamAdvectBGL,
      entries: [
        { binding: 0, resource: cache.foamSampleViews[1]! },
        { binding: 1, resource: dispMip0View },
        { binding: 2, resource: cache.foamSampleViews[0]! },
        { binding: 3, resource: { buffer: cache.foamAdvectParamsBuffer } },
      ],
    }),
  ];

  return [
    initDesc,
    twiddleDesc,
    evolveDesc,
    ifftHDesc,
    ifftVDesc,
    mergeDesc,
    stockhamHDesc,
    stockhamVDesc,
    foamAdvectDesc,
    spdMipDesc,
  ];
}

/**
 * Record one frame of the chain into an open compute pass: on a bake frame the
 * twiddle LUT and the initial spectrum, then evolve, the inverse FFT through
 * `kernel`, merge + displacement/slope mips, and temporal foam advection.
 */
export function recordOceanComputeChain(
  computePass: GPUComputePassEncoder,
  cache: OceanCache,
  kernel: OceanIfftKernel,
  bake: boolean,
): void {
  const dispatchStage = (
    pipeline: GPUComputePipeline,
    bg: GPUBindGroup,
    gx: number,
    gy: number,
    gz = 1,
  ) => {
    computePass.setPipeline(pipeline);
    computePass.setBindGroup(0, bg);
    computePass.dispatchWorkgroups(gx, gy, gz);
  };

  if (bake) {
    dispatchStage(
      cache.twiddlePipeline!,
      cache.twiddleBindGroup!,
      LOG2N,
      Math.ceil(N / 64),
      1,
    );
    dispatchStage(
      cache.initPipeline!,
      cache.initBindGroup!,
      DISPATCH,
      DISPATCH,
      CASCADE_COUNT,
    );
  }

  const activeLayers =
    bake || kernel !== "stockham"
      ? CASCADE_COUNT
      : (cache.activeCascadeLayers ?? CASCADE_COUNT);

  dispatchStage(
    cache.evolvePipeline!,
    cache.evolveBindGroup!,
    DISPATCH,
    DISPATCH,
    activeLayers,
  );
  if (kernel === "stockham") {
    // One workgroup per row/column across active cascade layers; result lands in field A.
    dispatchStage(
      cache.stockhamHPipeline!,
      cache.stockhamHBindGroup!,
      N,
      activeLayers,
      1,
    );
    dispatchStage(
      cache.stockhamVPipeline!,
      cache.stockhamVBindGroup!,
      N,
      activeLayers,
      1,
    );
  } else {
    // IFFT field1 & field2: horizontal then vertical (result lands back in [0]=A).
    const pingPongStages: readonly [
      GPUComputePipeline,
      (GPUBindGroup | null)[],
    ][] = [
      [cache.ifftHPipeline!, cache.ifftBindGroups1],
      [cache.ifftVPipeline!, cache.ifftBindGroups1],
      [cache.ifftHPipeline!, cache.ifftBindGroups2],
      [cache.ifftVPipeline!, cache.ifftBindGroups2],
    ];
    for (const [pipe, bgs] of pingPongStages) {
      for (let s = 0; s < LOG2N; s++) {
        dispatchStage(pipe, bgs[s]!, DISPATCH, DISPATCH, CASCADE_COUNT);
      }
    }
  }
  dispatchStage(
    cache.mergePipeline!,
    cache.mergeBindGroup!,
    DISPATCH,
    DISPATCH,
    activeLayers,
  );
  recordOceanMipPyramid(computePass, cache, activeLayers, MIP_DIMS);

  const inFoam = cache.activeFoamIndex ?? 0;
  const foamBG = cache.foamAdvectBindGroups[inFoam];
  if (cache.foamAdvectPipeline && foamBG) {
    dispatchStage(
      cache.foamAdvectPipeline,
      foamBG,
      DISPATCH,
      DISPATCH,
      CASCADE_COUNT,
    );
    cache.activeFoamIndex = (1 - inFoam) as 0 | 1;
  }
}
