/// <reference types="@webgpu/types" />
/**
 * Workgroup-tiled 4-level displacement/slope mipmap resources and 1/2/4
 * multi-rate Stockham cascade scheduling for `WebGPUOceanComputeChain.ts` and
 * `WebGPUOceanRenderer.ts`.
 *
 * Wave periods scale with `sqrt(L)` across the `[250, 42, 7]` m cascades
 * (`T ~ 12.6 s, 5.2 s, 2.1 s`). After a full 3-layer bake, steady-state
 * Stockham frames update contiguous tail slices `[firstLayer .. 2]` on a 4-step
 * cycle (`{2}`, `{1, 2}`, `{2}`, `{0, 1, 2}` = 1.75 layers/frame, `-41.7%`
 * compute workgroups), resetting immediately to all 3 layers on spectrum
 * parameter updates, kernel switches, or camera/anchor jumps exceeding 500 m.
 *
 * @private
 */
import { type Cartesian3 } from "@cesium/core";
import type CoastalShallowWaterSolver from "../../Scene/CoastalShallowWaterSolver.js";
import OceanSlopeMipSpdWGSL from "../../Shaders/WebGPU/Ocean/OceanSlopeMipSpd.js";
import {
  makeBindGroupLayout,
  Stage,
  storageTexture,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { OceanCache } from "./WebGPUOceanComputeChain.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import type { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const N = 256;
const CASCADE_COUNT = 3;
export const SPD_PASS_A_GROUPS = N / 32; // 8 workgroups/axis for 256 -> 128..16
export const SPD_PASS_B_GROUPS = 1; // 1 workgroup/axis for 16 -> 8..1
export const MULTI_RATE_JUMP_RESET_METERS = 500.0;
const MULTI_RATE_JUMP_RESET_SQ =
  MULTI_RATE_JUMP_RESET_METERS * MULTI_RATE_JUMP_RESET_METERS;

export interface OceanPrimitiveLike {
  show?: boolean;
  underwaterGodRays?: boolean;
  underwaterWaveCeiling?: boolean;
  windMacroVariation?: boolean;
  enableTierCoupling?: boolean;
  spdMipPyramid?: boolean;
  skyCloudReflectionProbe?: boolean;
  throttleSpectrumRebake?: boolean;
  _enabled?: boolean;
  _resolutionN?: number;
  _patchLength?: number;
  _patchExtent?: number;
  _gravity?: number;
  _windDirX?: number;
  _windDirZ?: number;
  _windSpeed?: number;
  _macroVariationStrength?: number;
  _macroAoStrength?: number;
  _amplitude?: number;
  _smallWave?: number;
  _dirDamp?: number;
  _choppiness?: number;
  _heightScale?: number;
  _foamThreshold?: number;
  _foamScale?: number;
  _foamStrength?: number;
  _detailScale?: number;
  _timeSpeed?: number;
  _simulationEpoch?: object;
  _epochPinned?: boolean;
  _anchor?: Cartesian3;
  _east?: Cartesian3;
  _north?: Cartesian3;
  _up?: Cartesian3;
  _uvOffsetX?: number;
  _uvOffsetY?: number;
  _sunDirection?: Cartesian3;
  _celestialEnable?: number;
  _celestialResolvedRoughness?: number;
  _celestialResolvedSunIntensity?: number;
  _celestialSinAngularRadius?: number;
  _celestialMoonDirection?: { x: number; y: number; z: number };
  _celestialMoonPhase?: number;
  _celestialResolvedMoonIntensity?: number;
  _celestialMoonSinAngularRadius?: number;
  _invRadius?: number;
  _deepColor?: { x: number; y: number; z: number };
  _shallowColor?: { x: number; y: number; z: number };
  _bathymetryDepthM?: number;
  _bathymetryJerlovType?: number;
  _spectrumModel?: string;
  _cascadeLengths?: ArrayLike<number>;
  _cascadeUvOffsets?: ArrayLike<number>;
  _foamDecayTau?: number;
  _jonswapGamma?: number;
  _jonswapFetchMeters?: number;
  _directionalSpreadExponent?: number;
  _standingWaveRatio?: number;
  _youngSeaGain?: number;
  _vesselWakeData?: Float32Array;
  _vesselWakeCount?: number;
  _vesselWakeIntensity?: number;
  _wholeEarthCdlod?: boolean;
  _fftComputeActive?: boolean;
  _cdlodLeafCount?: number;
  _cdlodNodeData?: Float32Array;
  _hullExclusionData?: Float32Array;
  _hullExclusionCount?: number;
  _multiRateCascades?: boolean;
  _gpuIndirectCull?: boolean;
  _cdlodOccupancyTexture?: GPUTexture | GPUTextureView | null;
  _synopticState?: {
    cloudCoverage: number;
    cloudTransmittance: number;
    precipitationRate: number;
    smallWaveMultiplier: number;
    rainSurfaceRoughnessBoost: number;
    gustVariance?: number;
  };
  _octSkyProbe?: {
    weights: Float32Array;
    zenithColor: readonly [number, number, number];
    horizonColor: readonly [number, number, number];
    cloudCoverage: number;
    blendWeight: number;
  };
  _starGlintIntensity?: number;
  _siderealPhaseRad?: number;
  _coastalNightGlowIntensity?: number;
  _rainCapillaryDamp?: number;
  _rainSplashRoughnessBoost?: number;
  _cameraSubmergedDepthM?: number;
  _coastalSweEnabled?: boolean;
  _coastalSweCellSizeM?: number;
  _coastalSweSolver?: CoastalShallowWaterSolver;
  _coastalSweFrameDt?: number;
  _coastalSweSwashRunupM?: number;
  _coastalSweRollerFoam?: number;
  _paramsDirty?: boolean;
  _ifftKernel?: string;
  _webgpuCache?: unknown;
}

function squaredDistance3(
  a: { x: number; y: number; z: number } | null | undefined,
  b: { x: number; y: number; z: number } | null | undefined,
): number {
  if (!a || !b) {
    return 0.0;
  }
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

function copyVec3Into(
  src: { x: number; y: number; z: number } | null | undefined,
  dst: { x: number; y: number; z: number } | undefined,
): { x: number; y: number; z: number } | undefined {
  if (!src) {
    return undefined;
  }
  if (!dst) {
    return { x: src.x, y: src.y, z: src.z };
  }
  dst.x = src.x;
  dst.y = src.y;
  dst.z = src.z;
  return dst;
}

/**
 * Allocate Stockham slice parameters and two-pass workgroup-tiled SPD mip
 * uniform buffers, bind groups, and pipeline descriptor (`index 9`).
 */
export function createOceanSpdMipResources(
  device: GPUDevice,
  cache: OceanCache,
  moduleCache: WebGPUShaderModuleCache,
): GPUComputePipelineDescriptor {
  cache.stockhamParamsBuffer = device.createBuffer({
    label: "Ocean Stockham params",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(
    cache.stockhamParamsBuffer,
    0,
    new Uint32Array([0, CASCADE_COUNT, 0, 0]),
  );

  const passABuf = device.createBuffer({
    label: "Ocean SPD mip params A",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const passBBuf = device.createBuffer({
    label: "Ocean SPD mip params B",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(
    passABuf,
    0,
    new Uint32Array([N, 0, CASCADE_COUNT, 0]),
  );
  device.queue.writeBuffer(
    passBBuf,
    0,
    new Uint32Array([16, 0, CASCADE_COUNT, 0]),
  );
  cache.spdMipParamsBuffers = [passABuf, passBBuf];
  cache.stockhamParamsScratch = new Uint32Array(4);
  cache.spdMipParamsScratch = new Uint32Array(4);
  cache.lastLayerFoamTime = [Number.NaN, Number.NaN, Number.NaN];
  cache._multiRateMotionReset = false;

  const mipView = (tex: GPUTexture, level: number): GPUTextureView =>
    tex.createView({
      dimension: "2d-array",
      baseMipLevel: level,
      mipLevelCount: 1,
    });
  const spdMipBGL = makeBindGroupLayout(device, "Ocean SPD mip BGL", [
    textureEntry(0, Stage.COMPUTE, {
      sampleType: "unfilterable-float",
      viewDimension: "2d-array",
    }),
    storageTexture(1, Stage.COMPUTE, "rgba16float", {
      access: "write-only",
      viewDimension: "2d-array",
    }),
    storageTexture(2, Stage.COMPUTE, "rgba16float", {
      access: "write-only",
      viewDimension: "2d-array",
    }),
    storageTexture(3, Stage.COMPUTE, "rgba16float", {
      access: "write-only",
      viewDimension: "2d-array",
    }),
    storageTexture(4, Stage.COMPUTE, "rgba16float", {
      access: "write-only",
      viewDimension: "2d-array",
    }),
    uniformBuffer(5, Stage.COMPUTE),
  ]);

  const makePassBindGroup = (
    label: string,
    tex: GPUTexture,
    baseMip: number,
    paramsBuf: GPUBuffer,
  ): GPUBindGroup =>
    device.createBindGroup({
      label,
      layout: spdMipBGL,
      entries: [
        { binding: 0, resource: mipView(tex, baseMip) },
        { binding: 1, resource: mipView(tex, baseMip + 1) },
        { binding: 2, resource: mipView(tex, baseMip + 2) },
        { binding: 3, resource: mipView(tex, baseMip + 3) },
        { binding: 4, resource: mipView(tex, baseMip + 4) },
        { binding: 5, resource: { buffer: paramsBuf } },
      ],
    });

  const dispTex = cache.displacementTexture!;
  const slopeTex = cache.slopeTexture!;
  cache.spdMipBindGroups = [
    makePassBindGroup("Ocean disp SPD mip BG A", dispTex, 0, passABuf),
    makePassBindGroup("Ocean disp SPD mip BG B", dispTex, 4, passBBuf),
    makePassBindGroup("Ocean slope SPD mip BG A", slopeTex, 0, passABuf),
    makePassBindGroup("Ocean slope SPD mip BG B", slopeTex, 4, passBBuf),
  ];

  return {
    label: "Ocean SPD mip pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [spdMipBGL] }),
    compute: {
      module: moduleCache.getOrCreate(
        ShaderSourceId.OCEAN_SLOPE_MIP_SPD,
        OceanSlopeMipSpdWGSL,
        0,
        "Ocean SPD mip",
      ),
      entryPoint: "spdDownsample4Mips",
    },
  };
}

/**
 * Latch `cache._multiRateMotionReset = true` whenever the camera or planar
 * ocean anchor moves more than `MULTI_RATE_JUMP_RESET_METERS` (500 m) so the
 * next active compute step refreshes all 3 cascades simultaneously.
 */
export function trackOceanMultiRateMotion(
  cache: OceanCache,
  primitive: OceanPrimitiveLike,
  cameraPosition: { x: number; y: number; z: number } | null | undefined,
): void {
  const camJumped =
    squaredDistance3(cameraPosition, cache._lastMultiRateCamera) >
    MULTI_RATE_JUMP_RESET_SQ;
  const anchorJumped =
    squaredDistance3(primitive._anchor, cache._lastMultiRateAnchor) >
    MULTI_RATE_JUMP_RESET_SQ;
  if (camJumped || anchorJumped) {
    cache._multiRateMotionReset = true;
  }
  cache._lastMultiRateCamera = copyVec3Into(
    cameraPosition,
    cache._lastMultiRateCamera,
  );
  cache._lastMultiRateAnchor = copyVec3Into(
    primitive._anchor,
    cache._lastMultiRateAnchor,
  );
}

/** Sizes the per-level mip path needs from the compute chain. */
export interface OceanMipDims {
  n: number;
  log2n: number;
  cascades: number;
  wg: number;
}

/**
 * Creates the per-level mip path: one uniform step buffer and one merge bind
 * group per mip level 1..log2n, each reading level s-1 and writing level s of
 * the displacement and slope textures.
 */
export function createOceanMergeMipResources(
  device: GPUDevice,
  cache: OceanCache,
  mergeBGL: GPUBindGroupLayout,
  mipView: (tex: GPUTexture, level: number) => GPUTextureView,
  dims: OceanMipDims,
): void {
  cache.mipStepBuffers = [];
  cache.mipBindGroups = [];
  for (let s = 1; s <= dims.log2n; s++) {
    const buf = device.createBuffer({
      label: `Ocean slope mip ${s}`,
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const mipInit = new ArrayBuffer(48);
    const mipU32 = new Uint32Array(mipInit);
    const mipF32 = new Float32Array(mipInit);
    mipU32[0] = Math.max(1, dims.n >> s);
    mipU32[1] = s;
    mipF32[7] = dims.cascades;
    device.queue.writeBuffer(buf, 0, mipInit);
    cache.mipStepBuffers.push(buf);
    cache.mipBindGroups.push(
      device.createBindGroup({
        label: `Ocean slope mip BG ${s}`,
        layout: mergeBGL,
        entries: [
          { binding: 0, resource: mipView(cache.slopeTexture!, s - 1) },
          { binding: 1, resource: mipView(cache.displacementTexture!, s - 1) },
          { binding: 2, resource: mipView(cache.displacementTexture!, s) },
          { binding: 3, resource: { buffer: buf } },
          { binding: 4, resource: mipView(cache.slopeTexture!, s) },
        ],
      }),
    );
  }
}

/**
 * Records the mip pyramid of the displacement and slope textures. With the
 * spdMipPyramid switch on and its pipeline ready, the four single-pass
 * downsample dispatches; otherwise one merge dispatch per mip level over every
 * cascade layer.
 */
export function recordOceanMipPyramid(
  computePass: GPUComputePassEncoder,
  cache: OceanCache,
  activeLayers: number,
  dims: OceanMipDims,
): void {
  if (
    cache.useSpdMipPyramid === true &&
    recordOceanSpdMipDispatches(computePass, cache, activeLayers)
  ) {
    return;
  }
  for (let s = 1; s <= dims.log2n; s++) {
    const bg = cache.mipBindGroups[s - 1];
    if (!cache.mergePipeline || !bg) {
      return;
    }
    const mipGroups = Math.max(
      1,
      Math.ceil(Math.max(1, dims.n >> s) / dims.wg),
    );
    computePass.setPipeline(cache.mergePipeline);
    computePass.setBindGroup(0, bg);
    computePass.dispatchWorkgroups(mipGroups, mipGroups, dims.cascades);
  }
}

/**
 * Record the 4 workgroup-tiled SPD mip reduction dispatches (2 passes for
 * displacement mips 1..8, 2 passes for slope-variance mips 1..8).
 */
export function recordOceanSpdMipDispatches(
  computePass: GPUComputePassEncoder,
  cache: OceanCache,
  activeLayers: number,
): boolean {
  const spdPipeline = cache.spdMipPipeline;
  const bgs = cache.spdMipBindGroups;
  if (!spdPipeline || !bgs || bgs.length < 4) {
    return false;
  }
  computePass.setPipeline(spdPipeline);
  computePass.setBindGroup(0, bgs[0]);
  computePass.dispatchWorkgroups(
    SPD_PASS_A_GROUPS,
    SPD_PASS_A_GROUPS,
    activeLayers,
  );
  computePass.setBindGroup(0, bgs[1]);
  computePass.dispatchWorkgroups(
    SPD_PASS_B_GROUPS,
    SPD_PASS_B_GROUPS,
    activeLayers,
  );
  computePass.setBindGroup(0, bgs[2]);
  computePass.dispatchWorkgroups(
    SPD_PASS_A_GROUPS,
    SPD_PASS_A_GROUPS,
    activeLayers,
  );
  computePass.setBindGroup(0, bgs[3]);
  computePass.dispatchWorkgroups(
    SPD_PASS_B_GROUPS,
    SPD_PASS_B_GROUPS,
    activeLayers,
  );
  return true;
}

/**
 * The camera's ellipsoidal height in metres for the multi-rate schedule's
 * altitude ladder, or `undefined` when the frame state carries no camera.
 */
export function resolveOceanMultiRateCameraHeightM(
  frameState: unknown,
): number | undefined {
  return (
    frameState as
      { camera?: { positionCartographic?: { height?: number } } } | undefined
  )?.camera?.positionCartographic?.height;
}

/**
 * Advance the 1/2/4 multi-rate Stockham cascade schedule and upload the active
 * `[firstLayer, activeLayers]` slice parameters for both Stockham IFFT and the
 * 2-pass SPD mip pyramid.
 */
export function advanceAndWriteOceanMultiRateStep(
  device: GPUDevice,
  cache: OceanCache,
  primitive: OceanPrimitiveLike,
  activeKernel: string,
  bake: boolean,
  cameraHeightM?: number,
): { firstLayer: number; activeLayers: number } {
  let firstLayer = 0;
  let activeLayers = CASCADE_COUNT;
  if (
    bake ||
    !(cache.hasValidBake === true) ||
    cache.lastDispatchedKernel !== activeKernel ||
    primitive._multiRateCascades !== true ||
    activeKernel !== "stockham" ||
    cache._multiRateMotionReset === true
  ) {
    cache.multiRateStep = 0;
  } else {
    const nextStep = ((cache.multiRateStep ?? 0) + 1) >>> 0;
    cache.multiRateStep = nextStep;
    const phase = nextStep & 3;
    const altM =
      typeof cameraHeightM === "number" && Number.isFinite(cameraHeightM)
        ? cameraHeightM
        : -1.0;
    if (altM > 4500.0) {
      // High flight / regional view: cascades 1 & 2 are sub-pixel; update only
      // macro cascade 0 every 4th frame (skip compute pass on phases 1..3).
      firstLayer = 0;
      activeLayers = phase === 0 ? 1 : 0;
    } else if (altM > 600.0) {
      // Flight altitude: cascade 2 (7-11 m) is sub-pixel; update {0, 1} on
      // phase 0 and {1} on phase 2 (skip compute pass on phases 1 & 3).
      if (phase === 0) {
        firstLayer = 0;
        activeLayers = 2;
      } else if (phase === 2) {
        firstLayer = 1;
        activeLayers = 1;
      } else {
        firstLayer = 0;
        activeLayers = 0;
      }
    } else if (phase !== 0) {
      firstLayer = phase === 2 ? 1 : 2;
      activeLayers = CASCADE_COUNT - firstLayer;
    }
  }
  cache._multiRateMotionReset = false;
  cache.firstCascadeLayer = firstLayer;
  cache.activeCascadeLayers = activeLayers;

  if (activeLayers === 0) {
    return { firstLayer, activeLayers };
  }

  if (cache.stockhamParamsBuffer && cache.stockhamParamsScratch) {
    const su = cache.stockhamParamsScratch;
    su[0] = firstLayer;
    su[1] = activeLayers;
    su[2] = 0;
    su[3] = 0;
    device.queue.writeBuffer(cache.stockhamParamsBuffer, 0, su);
  }

  const spdBufs = cache.spdMipParamsBuffers;
  const spu = cache.spdMipParamsScratch;
  if (spdBufs && spdBufs.length >= 2 && spu) {
    spu[0] = N;
    spu[1] = firstLayer;
    spu[2] = activeLayers;
    spu[3] = 0;
    device.queue.writeBuffer(spdBufs[0], 0, spu);
    spu[0] = 16;
    device.queue.writeBuffer(spdBufs[1], 0, spu);
  }

  return { firstLayer, activeLayers };
}
