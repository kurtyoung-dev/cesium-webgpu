/// <reference types="@webgpu/types" />
/**
 * Live 128x64 octahedral SkyViewLUT + Nubis3 Volumetric Cloud/Storm reflection
 * probe (`rgba16float`, 4 roughness mips, ~85 KiB) for {@link WebGPUOceanRenderer}.
 *
 * Compiled lazily outside `ShaderSourceId` (preserving cold module counts and
 * `ShaderSourceId <= 75`) and dispatched inside the ocean's existing single
 * compute pass so active frames stay at 1 compute pass.
 *
 * @private
 */
import type { WebGPUContext } from "./WebGPUContext.js";
import type { CloudCache } from "./WebGPUCloudCacheTypes.js";
import { sampleActiveStormLightningBounce } from "./WebGPUOceanWeatherCoupling.js";
import { gpuData } from "./webgpuTypeHelpers.js";

export const OCEAN_REFLECTION_PROBE_W = 128;
export const OCEAN_REFLECTION_PROBE_H = 64;
export const OCEAN_REFLECTION_PROBE_MIPS = 4;
const PROBE_UNIFORM_FLOATS = 40; // 160 bytes
const PROBE_UNIFORM_BYTES = PROBE_UNIFORM_FLOATS * 4;
const PROBE_BAKE_INTERVAL_FRAMES = 3;

export const OCEAN_SKY_CLOUD_PROBE_WGSL = /* wgsl */ `
const PI: f32 = 3.14159265359;

struct ProbeParams {
  // xyz: local east, w: sunElev
  eastAndSunElev: vec4<f32>,
  // xyz: local north, w: cloudCoverage [0..1]
  northAndCloudCov: vec4<f32>,
  // xyz: local up, w: stormLightning [0..1]
  upAndLightning: vec4<f32>,
  // xyz: sunDirWC, w: simTimeSeconds
  sunDirAndTime: vec4<f32>,
  // x: skyViewReady, y: cloudClipmapReady, z: activeStormCount, w: hasMultiScatter
  flags: vec4<f32>,
  // x: ring0HalfExtentM, y: ring1HalfExtentM, z: ring0BaseAltM, w: ring0TopAltM
  cloudRingGeom: vec4<f32>,
  // x: ring0OffsetX, y: ring0OffsetY, z: ring1OffsetX, w: ring1OffsetY
  cloudRingOffsets: vec4<f32>,
  // x: cloudDensityScale, y: camAltM, z: dstW, w: dstH
  cloudScaleAndDims: vec4<f32>,
  // xyz: sunColor, w: skyExposure
  sunColorAndExp: vec4<f32>,
  // xyz: moonDirWC, w: moonPhase
  moonDirAndPhase: vec4<f32>,
};

struct StormStamp {
  centerRelAndRadius: vec4<f32>,
  altAndAnvil: vec4<f32>,
  windAndLightning: vec4<f32>,
  stormMeta: vec4<f32>,
};

struct StormStampBuffer {
  header: vec4<f32>,
  stamps: array<StormStamp>,
};

@group(0) @binding(0) var<uniform> cfg: ProbeParams;
@group(0) @binding(1) var skyViewLut: texture_2d<f32>;
@group(0) @binding(2) var multiScatterLut: texture_2d<f32>;
@group(0) @binding(3) var clampSampler: sampler;
@group(0) @binding(4) var cloudAtlas3D: texture_3d<f32>;
@group(0) @binding(5) var repeatSampler: sampler;
@group(0) @binding(6) var<storage, read> stormBuf: StormStampBuffer;
@group(0) @binding(7) var dstProbe: texture_storage_2d<rgba16float, write>;

fn decodeUpperOctahedral(uv: vec2<f32>) -> vec3<f32> {
  let p = uv * 2.0 - vec2<f32>(1.0);
  let u = max(1.0 - abs(p.x) - abs(p.y), 0.0);
  let e = select(p.x, (1.0 - abs(p.y)) * select(-1.0, 1.0, p.x >= 0.0), (abs(p.x) + abs(p.y)) > 1.0);
  let n = select(p.y, (1.0 - abs(p.x)) * select(-1.0, 1.0, p.y >= 0.0), (abs(p.x) + abs(p.y)) > 1.0);
  return normalize(vec3<f32>(e, n, max(u, 0.002)));
}

fn sampleSkyViewHdr(up: vec3<f32>, rayDir: vec3<f32>, sunDir: vec3<f32>) -> vec3<f32> {
  let cosZ = clamp(dot(rayDir, up), -1.0, 1.0);
  let vCoord = clamp(0.5 + 0.5 * sign(cosZ) * sqrt(abs(cosZ)), 0.004, 0.996);
  let vH = rayDir - up * cosZ;
  let sH = sunDir - up * dot(sunDir, up);
  let vLen = length(vH);
  let sLen = length(sH);
  var cosAz: f32 = 1.0;
  if (vLen > 1.0e-4 && sLen > 1.0e-4) {
    cosAz = clamp(dot(vH, sH) / (vLen * sLen), -1.0, 1.0);
  }
  let uCoord = clamp(acos(cosAz) * (1.0 / PI), 0.004, 0.996);
  var hdr = max(textureSampleLevel(skyViewLut, clampSampler, vec2<f32>(uCoord, vCoord), 0.0).rgb, vec3<f32>(0.0));
  if (cfg.flags.w > 0.5) {
    hdr += max(textureSampleLevel(multiScatterLut, clampSampler, vec2<f32>(uCoord, vCoord), 0.0).rgb, vec3<f32>(0.0)) * 0.45;
  }
  // Wave A: Preserve crisp cobalt zenith & luminous sun-aureole reflections
  // without harsh SDR pastel crush (soft rational shoulder matched to OceanSurface).
  let expScale = max(cfg.sunColorAndExp.w, 0.2);
  let scaled = hdr * expScale;
  return scaled / (vec3<f32>(1.0) + scaled * 0.35);
}

fn evaluateAnalyticSky(up: vec3<f32>, rayDir: vec3<f32>, sunDir: vec3<f32>) -> vec3<f32> {
  let sunElev = dot(up, sunDir);
  let skyUp = clamp(dot(rayDir, up), 0.0, 1.0);
  let dayW = smoothstep(-0.08, 0.22, sunElev);
  let goldW = smoothstep(-0.08, 0.08, sunElev) * (1.0 - smoothstep(0.14, 0.42, sunElev));
  let twiW = smoothstep(-0.22, -0.02, sunElev) * (1.0 - smoothstep(0.02, 0.18, sunElev));
  let zenith = mix(vec3<f32>(0.015, 0.032, 0.078), vec3<f32>(0.15, 0.42, 0.88), dayW) + vec3<f32>(0.20, 0.10, 0.06) * twiW;
  let horizon = mix(vec3<f32>(0.026, 0.048, 0.105), vec3<f32>(0.56, 0.80, 0.98), dayW)
    + vec3<f32>(0.62, 0.28, 0.06) * goldW + vec3<f32>(0.42, 0.18, 0.10) * twiW;
  let baseSky = mix(horizon, zenith, pow(skyUp, 0.62));
  let cosSun = max(dot(rayDir, sunDir), 0.0);
  let aureole = (pow(cosSun, 12.0) * 0.28 + pow(cosSun, 96.0) * 0.55) * (0.35 + 0.65 * dayW + 0.85 * goldW);
  let sunTint = mix(vec3<f32>(1.0, 0.52, 0.22), vec3<f32>(1.0, 0.94, 0.82), smoothstep(0.02, 0.28, sunElev));
  return baseSky + sunTint * aureole;
}

fn sampleCloudShellDensity(enMeters: vec2<f32>, altNorm: f32) -> f32 {
  let r0Half = max(cfg.cloudRingGeom.x, 1000.0);
  let r1Half = max(cfg.cloudRingGeom.y, r0Half * 2.0);
  let maxCoord = max(abs(enMeters.x), abs(enMeters.y));
  if (maxCoord > r1Half * 0.98) {
    return 0.0;
  }
  let useInner = maxCoord < r0Half * 0.86;
  let halfExt = select(r1Half, r0Half, useInner);
  let ringOff = select(cfg.cloudRingOffsets.zw, cfg.cloudRingOffsets.xy, useInner);
  let uv = fract(enMeters / (2.0 * halfExt) + vec2<f32>(0.5) + ringOff);
  // Inner ring occupies Z slices [0..0.5), outer ring occupies [0.5..1.0).
  let zLocal = clamp(altNorm, 0.04, 0.96) * 0.48 + select(0.51, 0.01, useInner);
  let s = textureSampleLevel(cloudAtlas3D, repeatSampler, vec3<f32>(uv, zLocal), 0.0);
  return clamp(s.r * cfg.cloudScaleAndDims.x, 0.0, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn bakeSkyCloudProbeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = u32(max(cfg.cloudScaleAndDims.z, 1.0));
  let h = u32(max(cfg.cloudScaleAndDims.w, 1.0));
  if (gid.x >= w || gid.y >= h) {
    return;
  }
  let uv = (vec2<f32>(gid.xy) + vec2<f32>(0.5)) / vec2<f32>(f32(w), f32(h));
  let localDir = decodeUpperOctahedral(uv);
  let east = normalize(cfg.eastAndSunElev.xyz);
  let north = normalize(cfg.northAndCloudCov.xyz);
  let up = normalize(cfg.upAndLightning.xyz);
  let sunDir = normalize(cfg.sunDirAndTime.xyz);
  let rayDir = normalize(east * localDir.x + north * localDir.y + up * localDir.z);

  var skyColor = evaluateAnalyticSky(up, rayDir, sunDir);
  if (cfg.flags.x > 0.5) {
    let lutSky = sampleSkyViewHdr(up, rayDir, sunDir);
    let sunElev = cfg.eastAndSunElev.w;
    let lutLum = dot(lutSky, vec3<f32>(0.2126, 0.7152, 0.0722));
    // Blend smoothly toward SkyViewLUT when LUT has valid daylight/twilight energy.
    let useLutW = smoothstep(-0.14, 0.04, sunElev) * select(0.0, 1.0, lutLum > 0.002);
    skyColor = mix(skyColor, lutSky, useLutW);
  }

  let sunElev = cfg.eastAndSunElev.w;
  let dayW = smoothstep(-0.08, 0.22, sunElev);
  let goldW = smoothstep(-0.08, 0.08, sunElev) * (1.0 - smoothstep(0.14, 0.42, sunElev));
  let cosSun = clamp(dot(rayDir, sunDir), -1.0, 1.0);
  let hgForward = (1.0 - 0.52 * 0.52) / max(4.0 * PI * pow(1.0 + 0.52 * 0.52 - 1.04 * cosSun, 1.5), 0.08);
  let sunCloudLit = mix(vec3<f32>(0.96, 0.46, 0.22), vec3<f32>(1.0, 0.96, 0.90), smoothstep(0.02, 0.30, sunElev)) * (0.28 + 0.78 * dayW + 0.35 * goldW);
  let cloudAmbient = mix(vec3<f32>(0.025, 0.038, 0.068), vec3<f32>(0.36, 0.46, 0.62), dayW);

  // Live Nubis3 volumetric cloud deck & hero storm projection onto water reflection dome.
  if (cfg.flags.y > 0.5 && localDir.z > 0.025) {
    let baseAlt = max(cfg.cloudRingGeom.z, 1500.0);
    let topAlt = max(cfg.cloudRingGeom.w, baseAlt + 2500.0);
    let camAlt = clamp(cfg.cloudScaleAndDims.y, 0.0, baseAlt - 150.0);
    var accDensity = 0.0;
    var accSun = 0.0;
    for (var s: i32 = 0; s < 3; s = s + 1) {
      let fAlt = (f32(s) + 0.5) / 3.0;
      let shellAlt = mix(baseAlt, topAlt, fAlt);
      let distM = min((shellAlt - camAlt) / max(localDir.z, 0.04), 95000.0);
      let hitEN = vec2<f32>(localDir.x, localDir.y) * distM;
      let d = sampleCloudShellDensity(hitEN, fAlt);
      accDensity += d * 0.55;
      accSun += d * (0.35 + 0.65 * fAlt);
    }
    let optical = clamp(accDensity * 2.2, 0.0, 4.5);
    let cloudAlpha = clamp(1.0 - exp(-optical), 0.0, 0.96) * smoothstep(0.025, 0.14, localDir.z);
    if (cloudAlpha > 0.005) {
      let topRatio = clamp(accSun / max(accDensity, 1.0e-4), 0.0, 1.0);
      let beerScatter = mix(0.28, 1.0, exp(-optical * 0.45)) * (0.55 + 0.45 * topRatio);
      let silverLining = clamp(hgForward * 0.55, 0.0, 0.85) * exp(-optical * 0.6);
      let cloudRgb = cloudAmbient * (0.55 + 0.45 * topRatio) + sunCloudLit * (beerScatter + silverLining);
      skyColor = mix(skyColor, cloudRgb, cloudAlpha);
    }
  } else if (cfg.northAndCloudCov.w > 0.04) {
    // Synoptic procedural cloud overcast veil when 3D clipmap is absent.
    let cov = clamp(cfg.northAndCloudCov.w, 0.0, 1.0);
    let band = 0.5 + 0.5 * sin(localDir.x * 7.5 + cfg.sunDirAndTime.w * 0.015) * cos(localDir.y * 6.3 - cfg.sunDirAndTime.w * 0.012);
    let deckW = clamp(cov * (0.48 + 0.36 * band) * smoothstep(0.02, 0.28, localDir.z), 0.0, 0.78);
    let deckRgb = cloudAmbient * 0.65 + sunCloudLit * (0.42 + 0.25 * clamp(hgForward, 0.0, 1.0));
    skyColor = mix(skyColor, deckRgb, deckW);
  }

  // Hero storm thunderhead darkening & lightning reflection flash.
  let stormCount = min(u32(max(cfg.flags.z, 0.0)), 8u);
  if (stormCount > 0u && localDir.z > 0.03) {
    let hitDist = min(5500.0 / max(localDir.z, 0.05), 85000.0);
    let hitWorld = rayDir * hitDist;
    for (var i: u32 = 0u; i < stormCount; i = i + 1u) {
      let st = stormBuf.stamps[i];
      let rad = max(st.centerRelAndRadius.w, 1000.0);
      let delta = hitWorld - st.centerRelAndRadius.xyz;
      let horiz = delta - up * dot(delta, up);
      let rNorm = length(horiz) / rad;
      if (rNorm < 1.35) {
        let anvil = (1.0 - smoothstep(0.35, 1.35, rNorm)) * smoothstep(0.03, 0.18, localDir.z);
        let darkBase = mix(vec3<f32>(0.02, 0.028, 0.045), vec3<f32>(0.18, 0.21, 0.26), dayW);
        let flash = max(st.windAndLightning.w, cfg.upAndLightning.w);
        let stormCol = darkBase + vec3<f32>(0.55, 0.72, 1.0) * (flash * 1.45);
        skyColor = mix(skyColor, stormCol, anvil * 0.72);
      }
    }
  } else if (cfg.upAndLightning.w > 0.01) {
    skyColor += vec3<f32>(0.42, 0.58, 0.95) * (cfg.upAndLightning.w * 0.75 * smoothstep(0.02, 0.45, localDir.z));
  }

  // Nocturnal moon glow halo.
  if (cfg.moonDirAndPhase.w > 0.02 && dayW < 0.5) {
    let moonDir = normalize(cfg.moonDirAndPhase.xyz);
    let cosMoon = max(dot(rayDir, moonDir), 0.0);
    let moonHalo = pow(cosMoon, 48.0) * cfg.moonDirAndPhase.w * (1.0 - dayW) * 0.42;
    skyColor += vec3<f32>(0.68, 0.78, 0.96) * moonHalo;
  }

  textureStore(dstProbe, vec2<i32>(gid.xy), vec4<f32>(max(skyColor, vec3<f32>(0.0)), 1.0));
}

@group(0) @binding(0) var srcMipTex: texture_2d<f32>;
@group(0) @binding(1) var dstMipTex: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn downsampleProbeMipMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dstDims = textureDimensions(dstMipTex);
  if (gid.x >= dstDims.x || gid.y >= dstDims.y) {
    return;
  }
  let srcDims = vec2<i32>(textureDimensions(srcMipTex, 0));
  let maxSrc = max(srcDims - vec2<i32>(1), vec2<i32>(0));
  let base = vec2<i32>(gid.xy) * 2;
  let c00 = textureLoad(srcMipTex, clamp(base, vec2<i32>(0), maxSrc), 0);
  let c10 = textureLoad(srcMipTex, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxSrc), 0);
  let c01 = textureLoad(srcMipTex, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxSrc), 0);
  let c11 = textureLoad(srcMipTex, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxSrc), 0);
  textureStore(dstMipTex, vec2<i32>(gid.xy), (c00 + c10 + c01 + c11) * 0.25);
}
`;

interface DeviceReflectionProbeState {
  device: GPUDevice;
  probeTexture: GPUTexture;
  probeSampleView: GPUTextureView;
  mipReadViews: GPUTextureView[];
  mipWriteViews: GPUTextureView[];
  fallback2DTexture: GPUTexture;
  fallback2DView: GPUTextureView;
  fallback3DTexture: GPUTexture;
  fallback3DView: GPUTextureView;
  fallbackStormBuffer: GPUBuffer;
  uniformBuffer: GPUBuffer;
  uniformScratch: Float32Array;
  clampSampler: GPUSampler;
  repeatSampler: GPUSampler;
  bakeBgl: GPUBindGroupLayout | null;
  mipBgl: GPUBindGroupLayout | null;
  bakePipeline: GPUComputePipeline | null;
  mipPipeline: GPUComputePipeline | null;
  mipBindGroups: GPUBindGroup[];
  pipelinesRequested: boolean;
  pipelinesFailed: boolean;
  hasValidBake: boolean;
  lastBakeFrame: number;
  lastSunX: number;
  lastSunY: number;
  lastSunZ: number;
  lastLightning: number;
  lastCloudCov: number;
  cachedBakeBG: GPUBindGroup | null;
  lastSkyView: GPUTextureView | null;
  lastMsView: GPUTextureView | null;
  lastCloudView: GPUTextureView | null;
  lastStormBuf: GPUBuffer | null;
}

const probeStateByDevice = new WeakMap<GPUDevice, DeviceReflectionProbeState>();

/**
 * What the ocean binds while the probe has never been requested on a device:
 * a zeroed 1x1 texture (alpha 0, so the surface shader takes its analytic sky
 * probe) and the clamp sampler its sky lookups use.
 */
interface DeviceProbeFallbackState {
  texture: GPUTexture;
  view: GPUTextureView;
  clampSampler: GPUSampler;
}

const probeFallbackByDevice = new WeakMap<
  GPUDevice,
  DeviceProbeFallbackState
>();

function ensureDeviceProbeFallback(
  device: GPUDevice,
): DeviceProbeFallbackState {
  let fallback = probeFallbackByDevice.get(device);
  if (fallback) {
    return fallback;
  }
  const texture = device.createTexture({
    label: "Ocean probe unbaked 1x1 rgba16float fallback",
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  fallback = {
    texture,
    view: texture.createView({ dimension: "2d" }),
    clampSampler: device.createSampler({
      label: "Ocean probe clamp sampler",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    }),
  };
  probeFallbackByDevice.set(device, fallback);
  return fallback;
}

function ensureDeviceProbeResources(
  device: GPUDevice,
): DeviceReflectionProbeState {
  let state = probeStateByDevice.get(device);
  if (state) {
    return state;
  }
  const probeTexture = device.createTexture({
    label: "Ocean Sky+Cloud octahedral probe (128x64 rgba16float)",
    size: {
      width: OCEAN_REFLECTION_PROBE_W,
      height: OCEAN_REFLECTION_PROBE_H,
      depthOrArrayLayers: 1,
    },
    mipLevelCount: OCEAN_REFLECTION_PROBE_MIPS,
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const probeSampleView = probeTexture.createView({
    label: "Ocean Sky+Cloud probe sample view",
    dimension: "2d",
    baseMipLevel: 0,
    mipLevelCount: OCEAN_REFLECTION_PROBE_MIPS,
  });
  const mipReadViews: GPUTextureView[] = [];
  const mipWriteViews: GPUTextureView[] = [];
  for (let m = 0; m < OCEAN_REFLECTION_PROBE_MIPS; m++) {
    mipWriteViews.push(
      probeTexture.createView({
        dimension: "2d",
        baseMipLevel: m,
        mipLevelCount: 1,
      }),
    );
    if (m < OCEAN_REFLECTION_PROBE_MIPS - 1) {
      mipReadViews.push(
        probeTexture.createView({
          dimension: "2d",
          baseMipLevel: m,
          mipLevelCount: 1,
        }),
      );
    }
  }
  const fallback2DTexture = device.createTexture({
    label: "Ocean probe 1x1 rgba16float fallback",
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const fallback2DView = fallback2DTexture.createView({ dimension: "2d" });
  const fallback3DTexture = device.createTexture({
    label: "Ocean probe 1x1x1 cloud 3D fallback",
    dimension: "3d",
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const fallback3DView = fallback3DTexture.createView({ dimension: "3d" });
  const fallbackStormBuffer = device.createBuffer({
    label: "Ocean probe storm fallback (96B)",
    size: 96,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const uniformBuffer = device.createBuffer({
    label: "Ocean probe params UB (160B)",
    size: PROBE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const clampSampler = device.createSampler({
    label: "Ocean probe clamp sampler",
    magFilter: "linear",
    minFilter: "linear",
    mipmapFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });
  const repeatSampler = device.createSampler({
    label: "Ocean probe repeat sampler",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "repeat",
    addressModeV: "repeat",
    addressModeW: "clamp-to-edge",
  });

  state = {
    device,
    probeTexture,
    probeSampleView,
    mipReadViews,
    mipWriteViews,
    fallback2DTexture,
    fallback2DView,
    fallback3DTexture,
    fallback3DView,
    fallbackStormBuffer,
    uniformBuffer,
    uniformScratch: new Float32Array(PROBE_UNIFORM_FLOATS),
    clampSampler,
    repeatSampler,
    bakeBgl: null,
    mipBgl: null,
    bakePipeline: null,
    mipPipeline: null,
    mipBindGroups: [],
    pipelinesRequested: false,
    pipelinesFailed: false,
    hasValidBake: false,
    lastBakeFrame: -999,
    lastSunX: Number.NaN,
    lastSunY: Number.NaN,
    lastSunZ: Number.NaN,
    lastLightning: -1,
    lastCloudCov: -1,
    cachedBakeBG: null,
    lastSkyView: null,
    lastMsView: null,
    lastCloudView: null,
    lastStormBuf: null,
  };
  probeStateByDevice.set(device, state);
  return state;
}

function ensureProbePipelines(state: DeviceReflectionProbeState): boolean {
  if (state.bakePipeline && state.mipPipeline) {
    return true;
  }
  if (state.pipelinesFailed || state.pipelinesRequested) {
    return false;
  }
  const { device } = state;
  if (typeof device.createShaderModule !== "function") {
    state.pipelinesFailed = true;
    return false;
  }
  state.pipelinesRequested = true;
  const bakeBgl = device.createBindGroupLayout({
    label: "Ocean Sky+Cloud probe bake BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        sampler: { type: "filtering" },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float", viewDimension: "3d" },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.COMPUTE,
        sampler: { type: "filtering" },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 7,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: {
          access: "write-only",
          format: "rgba16float",
          viewDimension: "2d",
        },
      },
    ],
  });
  const mipBgl = device.createBindGroupLayout({
    label: "Ocean Sky+Cloud probe mip BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "unfilterable-float" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: {
          access: "write-only",
          format: "rgba16float",
          viewDimension: "2d",
        },
      },
    ],
  });
  state.bakeBgl = bakeBgl;
  state.mipBgl = mipBgl;
  state.mipBindGroups = [];
  for (let m = 0; m < OCEAN_REFLECTION_PROBE_MIPS - 1; m++) {
    state.mipBindGroups.push(
      device.createBindGroup({
        label: `Ocean probe mip BG [${m}->${m + 1}]`,
        layout: mipBgl,
        entries: [
          { binding: 0, resource: state.mipReadViews[m] },
          { binding: 1, resource: state.mipWriteViews[m + 1] },
        ],
      }),
    );
  }
  const module = device.createShaderModule({
    label: "Ocean Sky+Cloud octahedral probe WGSL",
    code: OCEAN_SKY_CLOUD_PROBE_WGSL,
  });
  const bakeDesc: GPUComputePipelineDescriptor = {
    label: "Ocean Sky+Cloud probe bake pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [bakeBgl] }),
    compute: { module, entryPoint: "bakeSkyCloudProbeMain" },
  };
  const mipDesc: GPUComputePipelineDescriptor = {
    label: "Ocean Sky+Cloud probe mip pipeline",
    layout: device.createPipelineLayout({ bindGroupLayouts: [mipBgl] }),
    compute: { module, entryPoint: "downsampleProbeMipMain" },
  };
  if (typeof device.createComputePipelineAsync === "function") {
    Promise.all([
      device.createComputePipelineAsync(bakeDesc),
      device.createComputePipelineAsync(mipDesc),
    ])
      .then(([bakeP, mipP]) => {
        if (probeStateByDevice.get(device) !== state) {
          return;
        }
        state.bakePipeline = bakeP;
        state.mipPipeline = mipP;
      })
      .catch(() => {
        state.pipelinesFailed = true;
      });
    return false;
  }
  state.bakePipeline = device.createComputePipeline(bakeDesc);
  state.mipPipeline = device.createComputePipeline(mipDesc);
  return true;
}

/**
 * Returns the live octahedral Sky+Cloud reflection probe texture view (or 1x1
 * alpha=0 fallback before first bake) and clamp-to-edge linear sampler.
 */
export function resolveOceanReflectionProbeBinding(device: GPUDevice): {
  probeView: GPUTextureView;
  clampSampler: GPUSampler;
  isLive: boolean;
} {
  const state = probeStateByDevice.get(device);
  if (state?.hasValidBake) {
    return {
      probeView: state.probeSampleView,
      clampSampler: state.clampSampler,
      isLive: true,
    };
  }
  if (state) {
    return {
      probeView: state.fallback2DView,
      clampSampler: state.clampSampler,
      isLive: false,
    };
  }
  const fallback = ensureDeviceProbeFallback(device);
  return {
    probeView: fallback.view,
    clampSampler: fallback.clampSampler,
    isLive: false,
  };
}

/**
 * Records the amortized 128x64 octahedral SkyViewLUT + Nubis3 Cloud/Storm probe
 * bake + 3 roughness mips into the ocean's existing compute pass (`0` extra
 * `beginComputePass` calls).
 */
export function recordOceanReflectionProbeInPass(
  computePass: GPUComputePassEncoder,
  device: GPUDevice,
  context: WebGPUContext,
  primitive: {
    _east?: { x: number; y: number; z: number };
    _north?: { x: number; y: number; z: number };
    _up?: { x: number; y: number; z: number };
    _sunDirection?: { x: number; y: number; z: number };
    _celestialMoonDirection?: { x: number; y: number; z: number };
    _celestialMoonPhase?: number;
    _synopticState?: { cloudCoverage?: number };
  },
  simTimeSeconds: number,
  frameNumber: number,
): boolean {
  const us = context.uniformState as unknown as {
    sunDirectionWC?: { x: number; y: number; z: number };
    cameraPositionWC?: { x: number; y: number; z: number };
  };
  const camPos = us?.cameraPositionWC;
  const sun = us?.sunDirectionWC ?? primitive._sunDirection;
  const east = primitive._east;
  const north = primitive._north;
  const up = primitive._up;
  if (!camPos || !sun || !east || !north || !up) {
    return false;
  }

  const state = ensureDeviceProbeResources(device);
  if (!ensureProbePipelines(state)) {
    return false;
  }

  const lightning = sampleActiveStormLightningBounce(context, camPos);
  const cloudCov = Math.max(
    0.0,
    Math.min(1.0, primitive._synopticState?.cloudCoverage ?? 0.0),
  );
  const sunDot = Number.isFinite(state.lastSunX)
    ? state.lastSunX * sun.x + state.lastSunY * sun.y + state.lastSunZ * sun.z
    : -1.0;
  const shouldBake =
    !state.hasValidBake ||
    frameNumber - state.lastBakeFrame >= PROBE_BAKE_INTERVAL_FRAMES ||
    sunDot < 0.9998 ||
    Math.abs(lightning - state.lastLightning) > 0.015 ||
    Math.abs(cloudCov - state.lastCloudCov) > 0.02;
  if (!shouldBake) {
    return state.hasValidBake;
  }

  const perfMgr = (
    context as WebGPUContext & {
      performanceManager?: {
        getAtmosphereExtendedLUTViews?: () => {
          multipleScatterView: GPUTextureView;
          irradianceView: GPUTextureView;
          skyViewView: GPUTextureView;
          skyViewReady?: boolean;
          hillaireSkyViewActive?: boolean;
        } | null;
      };
    }
  ).performanceManager;
  const extLuts = perfMgr?.getAtmosphereExtendedLUTViews?.() ?? null;
  const skyViewReady = Boolean(
    extLuts?.skyViewView && extLuts.skyViewReady === true,
  );
  // Skip legacy post-hoc MS add when Hillaire SkyView already integrated 32x32 Psi_ms.
  const hasMultiScatter = Boolean(
    extLuts?.multipleScatterView &&
    skyViewReady &&
    extLuts.hillaireSkyViewActive !== true,
  );

  const cloudCache = (
    context as WebGPUContext & {
      _cloudCache?: CloudCache & {
        toroidalClipmap?: {
          getReflectionProbeInputs?: () => {
            device: GPUDevice;
            atlasView: GPUTextureView;
            stormBuffer: GPUBuffer;
            activeStormCount: number;
            ring0HalfExtentM: number;
            ring1HalfExtentM: number;
            ring0BaseAltM: number;
            ring0TopAltM: number;
            ring0OffsetX: number;
            ring0OffsetY: number;
            ring1OffsetX: number;
            ring1OffsetY: number;
            ready: boolean;
          } | null;
        };
      };
    }
  )._cloudCache;
  const clipInputs =
    cloudCache?.toroidalClipmap?.getReflectionProbeInputs?.() ?? null;
  const cloudReady = Boolean(
    clipInputs && clipInputs.ready && clipInputs.device === device,
  );

  const skyView = skyViewReady ? extLuts!.skyViewView : state.fallback2DView;
  const msView = hasMultiScatter
    ? extLuts!.multipleScatterView
    : state.fallback2DView;
  const cloudView = cloudReady ? clipInputs!.atlasView : state.fallback3DView;
  const stormBuf = cloudReady
    ? clipInputs!.stormBuffer
    : state.fallbackStormBuffer;

  if (
    !state.cachedBakeBG ||
    state.lastSkyView !== skyView ||
    state.lastMsView !== msView ||
    state.lastCloudView !== cloudView ||
    state.lastStormBuf !== stormBuf
  ) {
    state.cachedBakeBG = device.createBindGroup({
      label: "Ocean Sky+Cloud probe bake BG",
      layout: state.bakeBgl!,
      entries: [
        { binding: 0, resource: { buffer: state.uniformBuffer } },
        { binding: 1, resource: skyView },
        { binding: 2, resource: msView },
        { binding: 3, resource: state.clampSampler },
        { binding: 4, resource: cloudView },
        { binding: 5, resource: state.repeatSampler },
        { binding: 6, resource: { buffer: stormBuf } },
        { binding: 7, resource: state.mipWriteViews[0] },
      ],
    });
    state.lastSkyView = skyView;
    state.lastMsView = msView;
    state.lastCloudView = cloudView;
    state.lastStormBuf = stormBuf;
  }

  const u = state.uniformScratch;
  const sLen = Math.hypot(sun.x, sun.y, sun.z) || 1.0;
  const sx = sun.x / sLen;
  const sy = sun.y / sLen;
  const sz = sun.z / sLen;
  const sunElev = sx * up.x + sy * up.y + sz * up.z;
  const camAltM = Math.max(
    0.0,
    Math.hypot(camPos.x, camPos.y, camPos.z) - 6371000.0,
  );
  u[0] = east.x;
  u[1] = east.y;
  u[2] = east.z;
  u[3] = sunElev;
  u[4] = north.x;
  u[5] = north.y;
  u[6] = north.z;
  u[7] = cloudCov;
  u[8] = up.x;
  u[9] = up.y;
  u[10] = up.z;
  u[11] = lightning;
  u[12] = sx;
  u[13] = sy;
  u[14] = sz;
  u[15] = simTimeSeconds;
  u[16] = skyViewReady ? 1.0 : 0.0;
  u[17] = cloudReady ? 1.0 : 0.0;
  u[18] = cloudReady ? clipInputs!.activeStormCount : 0.0;
  u[19] = hasMultiScatter ? 1.0 : 0.0;
  u[20] = cloudReady ? clipInputs!.ring0HalfExtentM : 16000.0;
  u[21] = cloudReady ? clipInputs!.ring1HalfExtentM : 80000.0;
  u[22] = cloudReady ? clipInputs!.ring0BaseAltM : 2200.0;
  u[23] = cloudReady ? clipInputs!.ring0TopAltM : 10500.0;
  u[24] = cloudReady ? clipInputs!.ring0OffsetX : 0.0;
  u[25] = cloudReady ? clipInputs!.ring0OffsetY : 0.0;
  u[26] = cloudReady ? clipInputs!.ring1OffsetX : 0.0;
  u[27] = cloudReady ? clipInputs!.ring1OffsetY : 0.0;
  u[28] = 1.0;
  u[29] = camAltM;
  u[30] = OCEAN_REFLECTION_PROBE_W;
  u[31] = OCEAN_REFLECTION_PROBE_H;
  u[32] = 1.0;
  u[33] = 0.96;
  u[34] = 0.9;
  u[35] = 0.52;
  const moon = primitive._celestialMoonDirection ?? { x: 0, y: 0, z: 1 };
  u[36] = moon.x;
  u[37] = moon.y;
  u[38] = moon.z;
  u[39] = primitive._celestialMoonPhase ?? 0.0;
  device.queue.writeBuffer(state.uniformBuffer, 0, gpuData(u));

  computePass.setPipeline(state.bakePipeline!);
  computePass.setBindGroup(0, state.cachedBakeBG);
  computePass.dispatchWorkgroups(
    OCEAN_REFLECTION_PROBE_W / 8,
    OCEAN_REFLECTION_PROBE_H / 8,
    1,
  );
  computePass.setPipeline(state.mipPipeline!);
  let mw = OCEAN_REFLECTION_PROBE_W >> 1;
  let mh = OCEAN_REFLECTION_PROBE_H >> 1;
  for (let m = 0; m < OCEAN_REFLECTION_PROBE_MIPS - 1; m++) {
    computePass.setBindGroup(0, state.mipBindGroups[m]);
    computePass.dispatchWorkgroups(
      Math.max(1, Math.ceil(mw / 8)),
      Math.max(1, Math.ceil(mh / 8)),
      1,
    );
    mw >>= 1;
    mh >>= 1;
  }

  state.hasValidBake = true;
  state.lastBakeFrame = frameNumber;
  state.lastSunX = sx;
  state.lastSunY = sy;
  state.lastSunZ = sz;
  state.lastLightning = lightning;
  state.lastCloudCov = cloudCov;
  return true;
}

/** Releases all GPU resources owned by the per-device Sky+Cloud reflection probe. */
export function releaseOceanReflectionProbeResources(
  device: GPUDevice | null,
): void {
  if (!device) {
    return;
  }
  const fallback = probeFallbackByDevice.get(device);
  if (fallback) {
    try {
      fallback.texture.destroy();
    } catch {
      // Lost-device handle may throw on destroy.
    }
    probeFallbackByDevice.delete(device);
  }
  const state = probeStateByDevice.get(device);
  if (!state) {
    return;
  }
  for (const h of [
    state.probeTexture,
    state.fallback2DTexture,
    state.fallback3DTexture,
    state.fallbackStormBuffer,
    state.uniformBuffer,
  ]) {
    try {
      h.destroy();
    } catch {
      // Lost-device handle may throw on destroy.
    }
  }
  probeStateByDevice.delete(device);
}
