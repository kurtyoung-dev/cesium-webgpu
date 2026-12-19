/// <reference types="@webgpu/types" />
/**
 * Lazy quarter-resolution submerged volumetric caustic god-ray ray-march and
 * bilateral depth-aware upsample compute pass for `WebGPUOceanRenderer.ts`.
 *
 * Strictly zero-cost while airborne (`submergedDepthM <= 0.05`) or below the
 * optical extinction floor (`submergedDepthM > 80.0`): zero shader modules,
 * compute pipelines, volume textures, uniform buffers, or dispatches are
 * allocated or recorded until the camera actually dives beneath the sea
 * surface.
 *
 * @private
 */
import WaterUnderwaterGodRaysWGSL from "../../Shaders/WebGPU/Ocean/WaterUnderwaterGodRays.js";
import {
  makeBindGroupLayout,
  Stage,
  storageTexture,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import {
  DEFAULT_CASCADE_LENGTHS,
  getOceanShaderModuleCache,
  N as OCEAN_SLOPE_RESOLUTION,
  type OceanCache,
} from "./WebGPUOceanComputeChain.js";
import {
  reportOceanPipelineFailure,
  safeDestroyGpuHandle,
  type OceanLogContext,
} from "./WebGPUOceanLifecycle.js";
import type { OceanPrimitiveLike } from "./WebGPUOceanSpdAndMultiRate.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { m4Values } from "./webgpuTypeHelpers.js";

export const UNDERWATER_SUBMERGED_MIN_DEPTH_M = 0.05;
export const UNDERWATER_EXTINCTION_SLEEP_DEPTH_M = 80.0;
export const UNDERWATER_GOD_RAYS_UNIFORM_BYTES = 192;

const MAX_VOLUME_DIMENSION = 8192;
const WORKGROUP_XY = 8;
const DEFAULT_MAX_MARCH_DIST_M = 60.0;
const DEFAULT_DEPTH_SIGMA_M = 0.25;
const DEFAULT_HG_ANISOTROPY_G = 0.76;

const UNDERWATER_GOD_RAYS_PASS_DESCRIPTOR: Readonly<GPUComputePassDescriptor> =
  Object.freeze({ label: "Underwater volumetric god-rays" });

interface ActiveUnderwaterCompositeEntry {
  active: boolean;
  device: GPUDevice;
  cache: OceanCache;
  linearHdr?: boolean;
}

const activeCompositeByContext = new WeakMap<
  object,
  ActiveUnderwaterCompositeEntry
>();

export const UNDERWATER_VOLUME_COMPOSITE_WGSL = `
struct UnderwaterGodRayParams {
  quarterW: u32, quarterH: u32, fullW: u32, fullH: u32,
  slopeSize: u32, depthTexW: u32, depthTexH: u32, depthMode: u32,
  submergedDepthM: f32, maxMarchDistM: f32, fallbackSceneDepthM: f32, cloudTransmittance: f32,
  jerlovType: f32, causticStrength: f32, depthSigmaM: f32, hgAnisotropyG: f32,
  sunDirX: f32, sunDirY: f32, sunDirZ: f32, sunIntensity: f32,
  upX: f32, upY: f32, upZ: f32, seaSurfaceRelCamY: f32,
  eastX: f32, eastY: f32, eastZ: f32, uvOffsetX: f32,
  northX: f32, northY: f32, northZ: f32, uvOffsetY: f32,
  camForwardX: f32, camForwardY: f32, camForwardZ: f32, tanHalfFovX: f32,
  camRightX: f32, camRightY: f32, camRightZ: f32, tanHalfFovY: f32,
  camUpX: f32, camUpY: f32, camUpZ: f32, cascadeL0: f32,
  cascadeL1: f32, cascadeL2: f32, sliceNear: f32, sliceFar: f32,
};

@group(0) @binding(0) var<uniform> params: UnderwaterGodRayParams;
@group(0) @binding(1) var GodRayUpsampledTex: texture_2d<f32>;
override OVR_LINEAR_HDR: bool = false;

struct UnderwaterCompositeVaryings {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn underwaterCompositeVertexMain(@builtin(vertex_index) vid: u32) -> UnderwaterCompositeVaryings {
  let x = select(-1.0, 3.0, vid == 1u);
  let y = select(-1.0, 3.0, vid == 2u);
  var out: UnderwaterCompositeVaryings;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

fn evaluateUnderwaterVolumeCompositeMask(
  rayUp: f32,
  seaSurfaceRelCamY: f32,
  zFull: f32
) -> f32 {
  if (rayUp <= 1.0e-4 || seaSurfaceRelCamY <= 0.25) {
    return 1.0;
  }
  let ceilingDist = seaSurfaceRelCamY / rayUp;
  let farBand = smoothstep(240.0, 380.0, ceilingDist);
  let lo = ceilingDist * mix(0.88, 0.72, farBand);
  let hi = ceilingDist * mix(0.98, 1.04, farBand);
  let t = clamp((zFull - lo) / max(hi - lo, 1.0e-4), 0.0, 1.0);
  return 1.0 - t * t * (3.0 - 2.0 * t);
}

fn srgbToLinUw(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2));
}

fn evaluateUwJerlovSigma(jerlovType: f32) -> vec3<f32> {
  let j = clamp(jerlovType, 0.0, 4.0) * 0.25;
  return mix(vec3<f32>(0.24, 0.055, 0.032), vec3<f32>(0.42, 0.16, 0.22), j);
}

fn evaluateUwPelagicColor(
  jerlovType: f32,
  sunElev: f32,
  dayWeight: f32,
  cloudT: f32,
  rayUp: f32,
  submergedDepthM: f32,
) -> vec3<f32> {
  let j = clamp(jerlovType, 0.0, 4.0) * 0.25;
  let zenithCol = mix(vec3<f32>(0.13, 0.68, 0.82), vec3<f32>(0.09, 0.48, 0.45), j);
  let deepCol = mix(vec3<f32>(0.012, 0.075, 0.195), vec3<f32>(0.010, 0.058, 0.095), j);
  let upT = clamp(0.50 + rayUp * 0.50, 0.0, 1.0);
  let depthFade = exp(-clamp(submergedDepthM, 0.0, 80.0) * (0.018 + 0.014 * j));
  let lightScale = (0.14 + 0.86 * dayWeight * (0.34 + 0.66 * cloudT)) * (0.64 + 0.36 * clamp(sunElev, 0.0, 1.0)) * depthFade;
  let pelagicSrgb = mix(deepCol, zenithCol, upT * (0.58 + 0.42 * upT)) * lightScale;
  return select(pelagicSrgb, srgbToLinUw(pelagicSrgb), OVR_LINEAR_HDR);
}

fn uwHash21(p: vec2<f32>) -> f32 {
  let h = fract(p * vec2<f32>(123.34, 456.21));
  let d = dot(h, h + vec2<f32>(45.32, 45.32));
  return fract((h.x + d) * (h.y + d));
}

fn evalUwSnowLayer(uvFace: vec2<f32>, faceSeed: vec2<f32>, sc: f32, dLayer: f32, wLayer: f32, rMin: f32, rMax: f32, thresh: f32, drift: vec2<f32>, zFull: f32, ceilingDist: f32) -> f32 {
  let gp = uvFace * sc + drift;
  let cell = floor(gp);
  let f = fract(gp) - vec2<f32>(0.5);
  let rnd = uwHash21(cell + faceSeed);
  let off = vec2<f32>(fract(rnd * 13.7) - 0.5, fract(rnd * 29.3) - 0.5) * 0.62;
  let rad = mix(rMin, rMax, fract(rnd * 43.1));
  let r2Max = rad * rad;
  let d2 = dot(f - off, f - off);
  let vis = smoothstep(dLayer * 0.35, dLayer * 1.65, min(zFull, ceilingDist)) * smoothstep(0.0, 2.0, zFull);
  return smoothstep(r2Max, r2Max * 0.12, d2) * smoothstep(thresh, 0.999, rnd) * wLayer * vis;
}

fn evaluateMarineSnow(rayDir: vec3<f32>, eastDir: vec3<f32>, northDir: vec3<f32>, upDir: vec3<f32>, rayUp: f32, zFull: f32, ceilingDist: f32) -> f32 {
  let rx = dot(rayDir, eastDir);
  let ry = dot(rayDir, northDir);
  let ax = abs(rx);
  let ay = abs(ry);
  let az = abs(rayUp);
  let useX = ax >= ay && ax >= az;
  let useY = !useX && ay >= az;
  let uvFace = select(select(vec2<f32>(rx, ry) / max(az, 1.0e-5), vec2<f32>(rx, rayUp) / max(ay, 1.0e-5), useY), vec2<f32>(ry, rayUp) / max(ax, 1.0e-5), useX);
  let faceId = select(select(select(5.0, 4.0, rayUp >= 0.0), select(3.0, 2.0, ry >= 0.0), useY), select(1.0, 0.0, rx >= 0.0), useX);
  let fs = vec2<f32>(faceId * 41.1, faceId * 19.7);
  let m0 = evalUwSnowLayer(uvFace, fs, 96.0, 3.0, 0.52, 0.055, 0.095, 0.955, vec2<f32>(params.uvOffsetX * 2.4, -params.uvOffsetY * 1.7), zFull, ceilingDist);
  let m1 = evalUwSnowLayer(uvFace, fs + vec2<f32>(17.3, 31.7), 152.0, 8.0, 0.36, 0.070, 0.115, 0.968, vec2<f32>(params.uvOffsetX * 3.6, -params.uvOffsetY * 2.5), zFull, ceilingDist);
  let m2 = evalUwSnowLayer(uvFace, fs + vec2<f32>(34.6, 63.4), 220.0, 16.0, 0.22, 0.085, 0.130, 0.980, vec2<f32>(params.uvOffsetX * 4.8, -params.uvOffsetY * 3.3), zFull, ceilingDist);
  return clamp(m0 + m1 + m2, 0.0, 1.0);
}

fn evaluateUnderwaterCompositeColor(uv: vec2<f32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(GodRayUpsampledTex));
  let maxCoord = max(dims - vec2<i32>(1, 1), vec2<i32>(0, 0));
  let coord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0, 0), maxCoord);
  let sample = textureLoad(GodRayUpsampledTex, coord, 0);
  let ndcX = uv.x * 2.0 - 1.0;
  let ndcY = 1.0 - uv.y * 2.0;
  let camForward = vec3<f32>(params.camForwardX, params.camForwardY, params.camForwardZ);
  let camRight = vec3<f32>(params.camRightX, params.camRightY, params.camRightZ);
  let camUp = vec3<f32>(params.camUpX, params.camUpY, params.camUpZ);
  let rawRay = camForward + camRight * (ndcX * params.tanHalfFovX) + camUp * (ndcY * params.tanHalfFovY);
  let rayDir = rawRay / max(length(rawRay), 1.0e-6);
  let rawUp = vec3<f32>(params.upX, params.upY, params.upZ);
  let upDir = rawUp / max(length(rawUp), 1.0e-6);
  let eastDir = normalize(vec3<f32>(params.eastX, params.eastY, params.eastZ));
  let northDir = normalize(vec3<f32>(params.northX, params.northY, params.northZ));
  let sunDir = normalize(vec3<f32>(params.sunDirX, params.sunDirY, params.sunDirZ));
  let rayUp = dot(rayDir, upDir);
  let zFull = max(sample.w, 0.0);
  let mask = evaluateUnderwaterVolumeCompositeMask(rayUp, params.seaSurfaceRelCamY, zFull);
  if (mask <= 1.0e-4 && params.submergedDepthM >= 0.75) { return vec4<f32>(0.0); }
  let sunElev = dot(sunDir, upDir);
  let dayWeight = smoothstep(-0.08, 0.14, sunElev);
  let cloudT = clamp(params.cloudTransmittance, 0.0, 1.0);
  let pelagicColor = evaluateUwPelagicColor(params.jerlovType, max(sunElev, 0.0), dayWeight, cloudT, rayUp, params.submergedDepthM);
  let sigma = evaluateUwJerlovSigma(params.jerlovType);
  let fogTrans = exp(-sigma * clamp(zFull, 0.0, 180.0));
  let baseFog = clamp(1.0 - dot(fogTrans, vec3<f32>(0.22, 0.52, 0.26)), 0.0, 0.96);
  let fogDensity = mix(baseFog, 1.0, smoothstep(120.0, 220.0, zFull));
  let fogAlpha = fogDensity * mask;
  let ceilingDist = select(400.0, params.seaSurfaceRelCamY / max(rayUp, 1.0e-4), rayUp > 1.0e-4 && params.seaSurfaceRelCamY > 0.0);
  let snowMask = select(0.0, evaluateMarineSnow(rayDir, eastDir, northDir, upDir, rayUp, zFull, ceilingDist) * mask, mask > 1.0e-4);
  let snowTintSrgb = vec3<f32>(0.68, 0.90, 0.96);
  let snowCol = select(snowTintSrgb, srgbToLinUw(snowTintSrgb), OVR_LINEAR_HDR) * (snowMask * (0.20 + 0.80 * dayWeight) * (0.35 + 0.65 * cloudT) * 0.28);
  let rayHorizonFade = mix(smoothstep(380.0, 280.0, zFull), 1.0, smoothstep(-0.12, -0.45, rayUp));
  let rayRaw = max(sample.xyz, vec3<f32>(0.0)) * mask * rayHorizonFade * 1.35 * (0.28 + 0.72 * smoothstep(-0.05, 0.45, rayUp));
  let godRays = rayRaw / (vec3<f32>(1.0) + rayRaw * select(1.10, 0.55, OVR_LINEAR_HDR));
  var meniscusGlow = vec3<f32>(0.0);
  if (params.submergedDepthM < 0.75 && params.submergedDepthM > 0.05) {
    let meniscusProximity = (1.0 - smoothstep(0.08, 0.75, params.submergedDepthM)) * smoothstep(0.05, 0.14, params.submergedDepthM);
    let meniscusBand = exp(-abs(rayUp - 0.04) * 28.0) * meniscusProximity;
    let meniscusRipple = 0.72 + 0.28 * sin(uv.x * 46.0 + params.uvOffsetX * 18.0) * cos(uv.y * 28.0 - params.uvOffsetY * 14.0);
    let menSrgb = vec3<f32>(0.16, 0.56, 0.66);
    meniscusGlow = select(menSrgb, srgbToLinUw(menSrgb), OVR_LINEAR_HDR) * (meniscusBand * meniscusRipple * max(params.sunIntensity, 0.2) * cloudT * 0.42);
  }
  let outRgb = max(pelagicColor * fogAlpha + godRays + snowCol + meniscusGlow, vec3<f32>(0.0));
  return vec4<f32>(outRgb, fogAlpha);
}

@fragment
fn underwaterCompositeFragmentMain(in: UnderwaterCompositeVaryings) -> @location(0) vec4<f32> {
  return evaluateUnderwaterCompositeColor(in.uv);
}

struct UnderwaterCompositeMrtOut {
  @location(0) color: vec4<f32>,
  @location(1) gbuffer: vec4<f32>,
};

@fragment
fn underwaterCompositeFragmentMrtMain(in: UnderwaterCompositeVaryings) -> UnderwaterCompositeMrtOut {
  var out: UnderwaterCompositeMrtOut;
  out.color = evaluateUnderwaterCompositeColor(in.uv);
  out.gbuffer = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  return out;
}
`;

function clampDimension(raw: number | undefined, fallback: number): number {
  const n =
    typeof raw === "number" && Number.isFinite(raw) ? raw | 0 : fallback;
  return Math.max(1, Math.min(MAX_VOLUME_DIMENSION, n));
}

function logPermanentUnderwaterError(
  context: OceanLogContext,
  message: string,
): void {
  if (typeof context.log === "function") {
    context.log("error", message);
  } else {
    console.error(`[CesiumJS:webgpu:${context.id ?? "unknown"}] ${message}`);
  }
}

function ensureUnderwaterPipelines(
  device: GPUDevice,
  cache: OceanCache,
  logContext: OceanLogContext,
): boolean {
  if (cache.underwaterPipelinesReady) {
    return true;
  }
  if (cache.underwaterPipelinesFailed) {
    return false;
  }
  if (!cache.underwaterMarchBGL) {
    cache.underwaterMarchBGL = makeBindGroupLayout(
      device,
      "Underwater god-rays march BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        textureEntry(1, Stage.COMPUTE, {
          sampleType: "unfilterable-float",
          viewDimension: "2d-array",
        }),
        textureEntry(2, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        storageTexture(4, Stage.COMPUTE, "rgba16float", {
          access: "write-only",
        }),
      ],
    );
  }
  if (!cache.underwaterUpsampleBGL) {
    cache.underwaterUpsampleBGL = makeBindGroupLayout(
      device,
      "Underwater god-rays bilateral upsample BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        textureEntry(2, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        textureEntry(3, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        storageTexture(4, Stage.COMPUTE, "rgba16float", {
          access: "write-only",
        }),
      ],
    );
  }
  if (cache.underwaterPipelinesRequested) {
    return false;
  }

  const shaderModule = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.WATER_UNDERWATER_GOD_RAYS,
    WaterUnderwaterGodRaysWGSL,
    0,
    "Underwater volumetric god-rays",
  );
  const marchLayout = device.createPipelineLayout({
    bindGroupLayouts: [cache.underwaterMarchBGL],
  });
  const upsampleLayout = device.createPipelineLayout({
    bindGroupLayouts: [cache.underwaterUpsampleBGL],
  });
  const marchDesc: GPUComputePipelineDescriptor = {
    label: "Underwater god-rays quarter-res march pipeline",
    layout: marchLayout,
    compute: {
      module: shaderModule,
      entryPoint: "marchUnderwaterGodRaysMain",
    },
  };
  const upsampleDesc: GPUComputePipelineDescriptor = {
    label: "Underwater god-rays bilateral upsample pipeline",
    layout: upsampleLayout,
    compute: {
      module: shaderModule,
      entryPoint: "upsampleUnderwaterGodRaysBilateralMain",
    },
  };

  cache.underwaterPipelinesRequested = true;
  if (typeof device.createComputePipelineAsync === "function") {
    const generation = cache.computeGeneration;
    Promise.all([
      device.createComputePipelineAsync(marchDesc),
      device.createComputePipelineAsync(upsampleDesc),
    ])
      .then((pipelines) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        cache.underwaterMarchPipeline = pipelines[0];
        cache.underwaterUpsamplePipeline = pipelines[1];
        cache.underwaterPipelinesReady = true;
      })
      .catch((error: unknown) => {
        if (cache.computeGeneration !== generation) {
          return;
        }
        cache.underwaterPipelinesFailed = true;
        reportOceanPipelineFailure(
          logContext,
          "Underwater volumetric god-rays",
          error,
        );
      });
    return false;
  }

  cache.underwaterMarchPipeline = device.createComputePipeline(marchDesc);
  cache.underwaterUpsamplePipeline = device.createComputePipeline(upsampleDesc);
  cache.underwaterPipelinesReady = true;
  return true;
}

function ensureUnderwaterVolumeResources(
  device: GPUDevice,
  cache: OceanCache,
  quarterW: number,
  quarterH: number,
  fullW: number,
  fullH: number,
): boolean {
  if (!cache.underwaterParamsBuffer) {
    cache.underwaterParamsBuffer = device.createBuffer({
      label: "Underwater god-rays params UB",
      size: UNDERWATER_GOD_RAYS_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.underwaterParamsScratch) {
    cache.underwaterParamsScratch = new ArrayBuffer(
      UNDERWATER_GOD_RAYS_UNIFORM_BYTES,
    );
    cache.underwaterParamsU32 = new Uint32Array(cache.underwaterParamsScratch);
    cache.underwaterParamsF32 = new Float32Array(cache.underwaterParamsScratch);
  }

  if (
    !cache.underwaterQuarterTexture ||
    cache.underwaterQuarterWidth !== quarterW ||
    cache.underwaterQuarterHeight !== quarterH
  ) {
    safeDestroyGpuHandle(cache.underwaterQuarterTexture);
    const qTex = device.createTexture({
      label: "Underwater god-rays quarter-res volume",
      size: { width: quarterW, height: quarterH, depthOrArrayLayers: 1 },
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    cache.underwaterQuarterTexture = qTex;
    cache.underwaterQuarterSampleView = qTex.createView({ dimension: "2d" });
    cache.underwaterQuarterStorageView = qTex.createView({ dimension: "2d" });
    cache.underwaterQuarterWidth = quarterW;
    cache.underwaterQuarterHeight = quarterH;
    cache.underwaterMarchBindGroup = null;
    cache.underwaterUpsampleBindGroup = null;
  }

  if (
    !cache.underwaterUpsampledTexture ||
    cache.underwaterFullWidth !== fullW ||
    cache.underwaterFullHeight !== fullH
  ) {
    safeDestroyGpuHandle(cache.underwaterUpsampledTexture);
    const fTex = device.createTexture({
      label: "Underwater god-rays bilateral upsampled",
      size: { width: fullW, height: fullH, depthOrArrayLayers: 1 },
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    cache.underwaterUpsampledTexture = fTex;
    cache.underwaterUpsampledSampleView = fTex.createView({ dimension: "2d" });
    cache.underwaterUpsampledStorageView = fTex.createView({ dimension: "2d" });
    cache.underwaterFullWidth = fullW;
    cache.underwaterFullHeight = fullH;
    cache.underwaterUpsampleBindGroup = null;
  }

  return Boolean(
    cache.underwaterQuarterSampleView &&
    cache.underwaterQuarterStorageView &&
    cache.underwaterUpsampledSampleView &&
    cache.underwaterUpsampledStorageView,
  );
}

export interface UnderwaterVolumeDispatchInputs {
  submergedDepthM: number;
  logDepthActive: boolean;
  cascadeL0: number;
  cascadeL1: number;
  cascadeL2: number;
}

/**
 * Lazily compile, resize, pack uniforms for, and dispatch the quarter-res
 * underwater volumetric caustic god-ray ray-march and bilateral depth-aware
 * upsample compute kernels when the camera is submerged in `(0.05, 80.0]` m.
 */
export function dispatchUnderwaterVolumeGodRays(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  p: OceanPrimitiveLike,
  inputs?: Partial<UnderwaterVolumeDispatchInputs>,
): GPUTextureView | null {
  cache._underwaterCompositeActive = false;
  if (wgpuContext && typeof wgpuContext === "object") {
    const priorEntry = activeCompositeByContext.get(wgpuContext);
    if (priorEntry) {
      priorEntry.active = false;
    }
  }
  const patchL = p._patchLength ?? DEFAULT_CASCADE_LENGTHS[0];
  const rawC = p._cascadeLengths;
  const resolvedInputs: UnderwaterVolumeDispatchInputs = {
    submergedDepthM:
      inputs?.submergedDepthM ?? Math.max(0.0, p._cameraSubmergedDepthM ?? 0.0),
    logDepthActive: inputs?.logDepthActive ?? Boolean(cache._logDepthEnabled),
    cascadeL0:
      inputs?.cascadeL0 ??
      (rawC && rawC.length >= 1 && rawC[0] > 0 ? rawC[0] : patchL),
    cascadeL1:
      inputs?.cascadeL1 ??
      (rawC && rawC.length >= 2 && rawC[1] > 0
        ? rawC[1]
        : DEFAULT_CASCADE_LENGTHS[1]),
    cascadeL2:
      inputs?.cascadeL2 ??
      (rawC && rawC.length >= 3 && rawC[2] > 0
        ? rawC[2]
        : DEFAULT_CASCADE_LENGTHS[2]),
  };
  const depthM = resolvedInputs.submergedDepthM;
  if (!(
    Number.isFinite(depthM) &&
    depthM > UNDERWATER_SUBMERGED_MIN_DEPTH_M &&
    depthM <= UNDERWATER_EXTINCTION_SLEEP_DEPTH_M
  )) {
    cache.underwaterGodRaysActive = false;
    cache.underwaterGodRaysView = null;
    return null;
  }

  const logContext = wgpuContext as unknown as OceanLogContext;
  if (cache._underwaterPassInFlight) {
    if (!cache._underwaterReentryLogged) {
      cache._underwaterReentryLogged = true;
      logPermanentUnderwaterError(
        logContext,
        "Underwater volumetric god-rays pass re-entered while already in flight; skipping nested dispatch.",
      );
    }
    return null;
  }

  if (!cache.slopeTexture) {
    if (!cache._underwaterMissingSlopeLogged) {
      cache._underwaterMissingSlopeLogged = true;
      logPermanentUnderwaterError(
        logContext,
        "Underwater volumetric god-rays pass missing ocean slope texture; skipping dispatch.",
      );
    }
    cache.underwaterGodRaysActive = false;
    cache.underwaterGodRaysView = null;
    return null;
  }

  cache._underwaterPassInFlight = true;
  try {
    if (!ensureUnderwaterPipelines(device, cache, logContext)) {
      cache.underwaterGodRaysActive = false;
      cache.underwaterGodRaysView = null;
      return null;
    }

    const canvas = wgpuContext._canvas;
    const fullW = clampDimension(canvas?.width, 1920);
    const fullH = clampDimension(canvas?.height, 1080);
    const quarterW = Math.max(1, Math.ceil(fullW * 0.25));
    const quarterH = Math.max(1, Math.ceil(fullH * 0.25));

    if (
      !ensureUnderwaterVolumeResources(
        device,
        cache,
        quarterW,
        quarterH,
        fullW,
        fullH,
      )
    ) {
      cache.underwaterGodRaysActive = false;
      cache.underwaterGodRaysView = null;
      return null;
    }

    const slopeView =
      cache.slopeSampleView ??
      (cache.slopeSampleView = cache.slopeTexture.createView({
        dimension: "2d-array",
      }));
    const fallback2DView =
      cache.displacementFallback2DView ??
      (cache.displacementFallback2DView = cache.displacementTexture!.createView(
        {
          dimension: "2d",
          baseArrayLayer: 0,
          arrayLayerCount: 1,
          baseMipLevel: 0,
          mipLevelCount: 1,
        },
      ));
    const liveDepthView = wgpuContext._globeDepthView ?? null;
    const depthBindingView = liveDepthView ?? fallback2DView;

    if (
      !cache.underwaterMarchBindGroup ||
      !cache.underwaterUpsampleBindGroup ||
      cache._lastUnderwaterDepthView !== depthBindingView ||
      cache._lastUnderwaterSlopeView !== slopeView
    ) {
      cache.underwaterMarchBindGroup = device.createBindGroup({
        label: "Underwater god-rays march BG",
        layout: cache.underwaterMarchBGL!,
        entries: [
          { binding: 0, resource: { buffer: cache.underwaterParamsBuffer! } },
          { binding: 1, resource: slopeView },
          { binding: 2, resource: depthBindingView },
          { binding: 4, resource: cache.underwaterQuarterStorageView! },
        ],
      });
      cache.underwaterUpsampleBindGroup = device.createBindGroup({
        label: "Underwater god-rays bilateral upsample BG",
        layout: cache.underwaterUpsampleBGL!,
        entries: [
          { binding: 0, resource: { buffer: cache.underwaterParamsBuffer! } },
          { binding: 2, resource: depthBindingView },
          { binding: 3, resource: cache.underwaterQuarterSampleView! },
          { binding: 4, resource: cache.underwaterUpsampledStorageView! },
        ],
      });
      cache._lastUnderwaterDepthView = depthBindingView;
      cache._lastUnderwaterSlopeView = slopeView;
    }

    const u32 =
      cache.underwaterParamsU32 ??
      (cache.underwaterParamsU32 = new Uint32Array(
        cache.underwaterParamsScratch!,
      ));
    const f32 =
      cache.underwaterParamsF32 ??
      (cache.underwaterParamsF32 = new Float32Array(
        cache.underwaterParamsScratch!,
      ));

    const depthTexMeta = liveDepthView as
      | (GPUTextureView & { texture?: { width?: number; height?: number } })
      | null;
    const depthTexW = liveDepthView
      ? clampDimension(depthTexMeta?.texture?.width, fullW)
      : 0;
    const depthTexH = liveDepthView
      ? clampDimension(depthTexMeta?.texture?.height, fullH)
      : 0;
    const reverseZActive =
      (wgpuContext as unknown as { _reverseZ?: boolean })._reverseZ === true ||
      isDeviceReverseZ(device) === true;
    const depthMode = liveDepthView
      ? resolvedInputs.logDepthActive
        ? 2
        : reverseZActive
          ? 4
          : 1
      : 0;

    const us = wgpuContext.uniformState;
    const view = us?.view ? m4Values(us.view) : null;
    const proj = us?.projection ? m4Values(us.projection) : null;
    const encodeNF =
      (us as unknown as { _logDepthEncodeNearFar?: ArrayLike<number> })
        ?._logDepthEncodeNearFar ??
      (wgpuContext as unknown as { _logDepthEncodeNearFar?: ArrayLike<number> })
        ._logDepthEncodeNearFar;
    const useEncodeNF =
      (depthMode === 2 || depthMode === 4) &&
      Boolean(encodeNF && encodeNF.length >= 2);
    const sliceNF = wgpuContext._currentFrustumNearFar;
    const hasSliceNF = Boolean(sliceNF && sliceNF.length >= 2);
    const sliceNear = useEncodeNF
      ? encodeNF![0]!
      : hasSliceNF
        ? sliceNF![0]!
        : (us?.currentFrustum?.x ?? 0.1);
    const sliceFar = useEncodeNF
      ? encodeNF![1]!
      : hasSliceNF
        ? sliceNF![1]!
        : (us?.currentFrustum?.y ?? 1.0e6);
    const fsState = us?.frameState as
      { unifiedLinearHdr?: boolean; highDynamicRange?: boolean } | undefined;
    const linearHdr =
      fsState?.unifiedLinearHdr === true && fsState?.highDynamicRange === true;

    const sun = p._sunDirection ?? { x: 0.0, y: 0.0, z: 1.0 };
    const up = p._up ?? { x: 0.0, y: 0.0, z: 1.0 };
    const east = p._east ?? { x: 1.0, y: 0.0, z: 0.0 };
    const north = p._north ?? { x: 0.0, y: 1.0, z: 0.0 };
    const cloudT = p._synopticState?.cloudTransmittance ?? 1.0;
    const bathyDepth = p._bathymetryDepthM ?? 0.0;

    u32[0] = quarterW;
    u32[1] = quarterH;
    u32[2] = fullW;
    u32[3] = fullH;
    u32[4] = OCEAN_SLOPE_RESOLUTION;
    u32[5] = depthTexW;
    u32[6] = depthTexH;
    u32[7] = depthMode;
    f32[8] = depthM;
    f32[9] = DEFAULT_MAX_MARCH_DIST_M;
    f32[10] = bathyDepth > 1.0 ? Math.min(bathyDepth, 120.0) : 35.0;
    f32[11] = Math.max(0.0, Math.min(1.0, cloudT));
    f32[12] = p._bathymetryJerlovType ?? 0.0;
    f32[13] = 2.15;
    f32[14] = DEFAULT_DEPTH_SIGMA_M;
    f32[15] = DEFAULT_HG_ANISOTROPY_G;
    f32[16] = sun.x;
    f32[17] = sun.y;
    f32[18] = sun.z;
    f32[19] = Math.max(0.25, p._celestialResolvedSunIntensity ?? 1.25);
    f32[20] = up.x;
    f32[21] = up.y;
    f32[22] = up.z;
    f32[23] = depthM;
    f32[24] = east.x;
    f32[25] = east.y;
    f32[26] = east.z;
    f32[27] = p._uvOffsetX ?? 0.0;
    f32[28] = north.x;
    f32[29] = north.y;
    f32[30] = north.z;
    f32[31] = p._uvOffsetY ?? 0.0;
    f32[32] = view ? -view[2] : 0.0;
    f32[33] = view ? -view[6] : 0.0;
    f32[34] = view ? -view[10] : -1.0;
    f32[35] =
      proj && Math.abs(proj[0]) > 1.0e-5 ? 1.0 / Math.abs(proj[0]) : 0.9;
    f32[36] = view ? view[0] : 1.0;
    f32[37] = view ? view[4] : 0.0;
    f32[38] = view ? view[8] : 0.0;
    f32[39] =
      proj && Math.abs(proj[5]) > 1.0e-5 ? 1.0 / Math.abs(proj[5]) : 0.55;
    f32[40] = view ? view[1] : 0.0;
    f32[41] = view ? view[5] : 1.0;
    f32[42] = view ? view[9] : 0.0;
    f32[43] = resolvedInputs.cascadeL0;
    f32[44] = resolvedInputs.cascadeL1;
    f32[45] = resolvedInputs.cascadeL2;
    f32[46] = sliceNear;
    f32[47] = sliceFar;

    device.queue.writeBuffer(
      cache.underwaterParamsBuffer!,
      0,
      cache.underwaterParamsScratch!,
    );

    const frameEncoder = getAvailableFrameCommandEncoder(wgpuContext);
    const enc =
      frameEncoder ??
      device.createCommandEncoder({ label: "Underwater volumetric god-rays" });
    const passDesc =
      wgpuContext.withComputePassTimestamps?.(
        UNDERWATER_GOD_RAYS_PASS_DESCRIPTOR,
        "Underwater volumetric god-rays",
      ) ?? UNDERWATER_GOD_RAYS_PASS_DESCRIPTOR;
    const pass = enc.beginComputePass(passDesc);
    pass.setPipeline(cache.underwaterMarchPipeline!);
    pass.setBindGroup(0, cache.underwaterMarchBindGroup);
    pass.dispatchWorkgroups(
      Math.ceil(quarterW / WORKGROUP_XY),
      Math.ceil(quarterH / WORKGROUP_XY),
      1,
    );
    pass.setPipeline(cache.underwaterUpsamplePipeline!);
    pass.setBindGroup(0, cache.underwaterUpsampleBindGroup);
    pass.dispatchWorkgroups(
      Math.ceil(fullW / WORKGROUP_XY),
      Math.ceil(fullH / WORKGROUP_XY),
      1,
    );
    pass.end();
    if (!frameEncoder) {
      device.queue.submit([enc.finish()]);
    }

    cache.underwaterGodRaysActive = true;
    cache.underwaterGodRaysView = cache.underwaterUpsampledSampleView ?? null;
    if (
      cache.underwaterUpsampledSampleView &&
      cache.underwaterParamsBuffer &&
      wgpuContext &&
      typeof wgpuContext === "object"
    ) {
      cache._underwaterCompositeActive = true;
      activeCompositeByContext.set(wgpuContext, {
        active: true,
        device,
        cache,
        linearHdr,
      });
    }
    return cache.underwaterGodRaysView;
  } finally {
    cache._underwaterPassInFlight = false;
  }
}

/**
 * Encode the additive full-viewport submerged volumetric god-ray composite into
 * the active scene render pass (`0` airborne cost and `0` pipelines built when
 * not submerged; masked to `0` on unobstructed Snell-ceiling rays so overhead
 * ceiling shafts added in `OceanSurface.wgsl` are never double-counted).
 */
export function executeUnderwaterVolumeComposite(
  wgpuContext: WebGPUContext,
  mrtActive: boolean,
  depthFormat?: GPUTextureFormat | null,
): boolean {
  if (!wgpuContext || typeof wgpuContext !== "object") {
    return false;
  }
  const entry = activeCompositeByContext.get(wgpuContext);
  if (!entry || !entry.active) {
    return false;
  }
  const { device, cache } = entry;
  const linearHdr = entry.linearHdr === true;
  if (
    !cache._underwaterCompositeActive ||
    !cache.underwaterGodRaysActive ||
    !cache.underwaterUpsampledSampleView ||
    !cache.underwaterParamsBuffer
  ) {
    entry.active = false;
    cache._underwaterCompositeActive = false;
    return false;
  }
  const passEncoder = wgpuContext._currentRenderPassEncoder;
  if (!passEncoder) {
    return false;
  }
  entry.active = false;
  cache._underwaterCompositeActive = false;

  if (!cache.underwaterCompositeBGL) {
    cache.underwaterCompositeBGL = makeBindGroupLayout(
      device,
      "Underwater god-rays composite BGL",
      [
        uniformBuffer(0, Stage.FRAGMENT),
        textureEntry(1, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
      ],
    );
  }

  const ctxState = wgpuContext as unknown as {
    scenePipelineFormat?: GPUTextureFormat;
    presentationFormat?: GPUTextureFormat;
    _msaaSamples?: number;
  };
  const colorFormat: GPUTextureFormat =
    ctxState.scenePipelineFormat ??
    ctxState.presentationFormat ??
    cache._scenePipelineFormat ??
    "bgra8unorm";
  const sampleCount = ctxState._msaaSamples ?? cache._msaaSamples ?? 1;
  const pipelineMap =
    cache.underwaterCompositePipelines ??
    (cache.underwaterCompositePipelines = new Map<string, GPURenderPipeline>());
  const pipeKey = `${colorFormat}|${sampleCount}|${mrtActive ? 1 : 0}|${depthFormat ?? "none"}|hdr=${linearHdr ? 1 : 0}`;

  let pipeline = pipelineMap.get(pipeKey);
  if (!pipeline) {
    const shaderModule = getOceanShaderModuleCache(device).getOrCreate(
      ShaderSourceId.WATER_UNDERWATER_GOD_RAYS,
      UNDERWATER_VOLUME_COMPOSITE_WGSL,
      0,
      "Underwater volumetric god-rays composite",
      1,
    );
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [cache.underwaterCompositeBGL],
    });
    const targets: GPUColorTargetState[] = [
      {
        format: colorFormat,
        blend: {
          color: {
            srcFactor: "one",
            dstFactor: "one-minus-src-alpha",
            operation: "add",
          },
          alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" },
        },
      },
    ];
    if (mrtActive) {
      targets.push({ format: "rgba16float", writeMask: 0 });
    }
    pipeline = device.createRenderPipeline({
      label: "Underwater god-rays composite pipeline",
      layout,
      vertex: {
        module: shaderModule,
        entryPoint: "underwaterCompositeVertexMain",
      },
      fragment: {
        module: shaderModule,
        entryPoint: mrtActive
          ? "underwaterCompositeFragmentMrtMain"
          : "underwaterCompositeFragmentMain",
        ...(linearHdr ? { constants: { OVR_LINEAR_HDR: 1 } } : {}),
        targets,
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: depthFormat
        ? {
            format: depthFormat,
            depthWriteEnabled: false,
            depthCompare: "always",
          }
        : undefined,
      multisample: { count: sampleCount },
    });
    pipelineMap.set(pipeKey, pipeline);
  }

  if (
    !cache.underwaterCompositeBindGroup ||
    cache._lastUnderwaterCompositeUpsampledView !==
      cache.underwaterUpsampledSampleView ||
    cache._lastUnderwaterCompositeParamsBuffer !== cache.underwaterParamsBuffer
  ) {
    cache.underwaterCompositeBindGroup = device.createBindGroup({
      label: "Underwater god-rays composite BG",
      layout: cache.underwaterCompositeBGL,
      entries: [
        { binding: 0, resource: { buffer: cache.underwaterParamsBuffer } },
        { binding: 1, resource: cache.underwaterUpsampledSampleView },
      ],
    });
    cache._lastUnderwaterCompositeUpsampledView =
      cache.underwaterUpsampledSampleView;
    cache._lastUnderwaterCompositeParamsBuffer = cache.underwaterParamsBuffer;
  }

  passEncoder.setPipeline(pipeline);
  passEncoder.setBindGroup(0, cache.underwaterCompositeBindGroup);
  passEncoder.draw(3, 1, 0, 0);
  return true;
}
