/// <reference types="@webgpu/types" />
/**
 * Live 128x64 octahedral SkyViewLUT + Nubis3 Volumetric Cloud/Storm reflection
 * probe (`rgba16float`, 4 roughness mips, ~85 KiB) shared by both water renderers.
 *
 * Compiled lazily and normally dispatched inside the FFT compute pass.
 * Clock-paused scenes can refresh the sky without advancing ocean waves.
 *
 * @private
 */
import type { WebGPUContext } from "./WebGPUContext.js";
import CloudCachedColumnWGSL from "../../Shaders/WebGPU/Environment/CloudCachedColumn.js";
import type { CloudCache } from "./WebGPUCloudCacheTypes.js";
import { sampleActiveStormLightningBounce } from "./WebGPUOceanWeatherCoupling.js";
import { lunarLightStrength, lunarSkyEnabled } from "./WebGPULunarLighting.js";
import { gpuData } from "./webgpuTypeHelpers.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { CLOUD_STORM_STAMP_FLOATS } from "./WebGPUCloudToroidalClipmap.js";
import {
  OCEAN_REFLECTION_PROBE_H,
  OCEAN_REFLECTION_PROBE_MIPS,
  OCEAN_REFLECTION_PROBE_W,
  PROBE_GRID_OFFSET,
  PROBE_STORM_OFFSET,
  ensureDeviceProbeResources,
  ensureProbeFallback,
  probeFallbackByOwner,
  probeStateByOwner,
  type DeviceReflectionProbeState,
} from "./WebGPUOceanReflectionProbeState.js";

export {
  OCEAN_REFLECTION_PROBE_H,
  OCEAN_REFLECTION_PROBE_MIPS,
  OCEAN_REFLECTION_PROBE_W,
} from "./WebGPUOceanReflectionProbeState.js";

export const OCEAN_SKY_CLOUD_PROBE_WGSL = /* wgsl */ `
${CloudCachedColumnWGSL}
const PI: f32 = 3.14159265359;

struct ProbeParams {
  // xyz: local east, w: sunElev
  eastAndSunElev: vec4<f32>,
  // xyz: local north, w: height of the water plane above the ellipsoid
  northAndWaterLevel: vec4<f32>,
  // xyz: local up, w: stormLightning [0..1]
  upAndLightning: vec4<f32>,
  // xyz: sun direction in world coordinates, w: view-wide reflection fade
  sunDirection: vec4<f32>,
  // x: skyViewReady, y: cloudClipmapReady, z: activeStormCount, w: hasMultiScatter
  flags: vec4<f32>,
  // Camera-relative point on the water, in the published cloud frame.
  seaOrigin: vec4<f32>,
  // x,y: layer bounds in metres, z,w: output dimensions
  deckAndDims: vec4<f32>,
  // Mirror of the eye below the water, relative to the cloud camera.
  virtualEye: vec4<f32>,
  // x: share of lunar light, y: lunar sky enabled, z: multiple decks, w: sky exposure
  lightControl: vec4<f32>,
  // xyz: moonDirWC, w: moonPhase
  moonDirAndPhase: vec4<f32>,
  grid: CloudClipmapUniforms,
  storms: CloudStormStampBuffer,
};

@group(0) @binding(0) var<uniform> cfg: ProbeParams;
@group(0) @binding(1) var skyViewLut: texture_2d<f32>;
@group(0) @binding(2) var multiScatterLut: texture_2d<f32>;
@group(0) @binding(3) var clampSampler: sampler;
@group(0) @binding(4) var cloudAtlas3D: texture_3d<f32>;
@group(0) @binding(5) var repeatSampler: sampler;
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
  if (cfg.lightControl.w < 0.0) {
    return hdr * (-cfg.lightControl.w);
  }
  // Wave A: Preserve crisp cobalt zenith & luminous sun-aureole reflections
  // without harsh SDR pastel crush (soft rational shoulder matched to OceanSurface).
  let expScale = max(cfg.lightControl.w, 0.2);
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
  let solarAureoleGate = smoothstep(-0.14, -0.02, sunElev);
  let aureole = (pow(cosSun, 12.0) * 0.28 + pow(cosSun, 96.0) * 0.55) * (0.35 * solarAureoleGate + 0.65 * dayW + 0.85 * goldW);
  let sunTint = mix(vec3<f32>(1.0, 0.52, 0.22), vec3<f32>(1.0, 0.94, 0.82), smoothstep(0.02, 0.28, sunElev));
  return baseSky + sunTint * aureole;
}

// The reflection ray starts below the local water plane. Solve the
// spherical height intersection in terms of local distances so that no
// subtraction of large Earth-centred positions is needed in the shader.
fn reflectedCloudHit(direction: vec3<f32>, elevation: f32, height: f32) -> vec3<f32> {
  let eyeHeight = cfg.virtualEye.w;
  let radius = cfg.seaOrigin.w;
  // Cloud layers and storm tops are referenced to the ellipsoid. Only
  // the ray intersection is relative to the local sea surface.
  let aboveWater = height - cfg.northAndWaterLevel.w;
  let rise = aboveWater + eyeHeight;
  let z = (radius - eyeHeight) * elevation;
  let c = rise * (2.0 * radius + aboveWater - eyeHeight);
  let distance = c / max(sqrt(z * z + c) + z, 1.0);
  return cfg.virtualEye.xyz + distance * direction;
}

@compute @workgroup_size(8, 8, 1)
fn bakeSkyCloudProbeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = u32(cfg.deckAndDims.z);
  let h = u32(cfg.deckAndDims.w);
  if (gid.x >= w || gid.y >= h) {
    return;
  }
  let uv = (vec2<f32>(gid.xy) + vec2<f32>(0.5)) / vec2<f32>(f32(w), f32(h));
  let localDir = decodeUpperOctahedral(uv);
  let east = normalize(cfg.eastAndSunElev.xyz);
  let north = normalize(cfg.northAndWaterLevel.xyz);
  let up = normalize(cfg.upAndLightning.xyz);
  let sunDir = normalize(cfg.sunDirection.xyz);
  let rayDir = normalize(east * localDir.x + north * localDir.y + up * localDir.z);

  let linearProbe = cfg.lightControl.w < 0.0;
  var skyColor = evaluateAnalyticSky(up, rayDir, sunDir);
  if (linearProbe) {
    skyColor = pow(max(skyColor, vec3<f32>(0.0)), vec3<f32>(2.2));
  }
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
  let solarCloudGate = smoothstep(-0.14, -0.02, sunElev);
  let sunCloudLit = mix(vec3<f32>(0.96, 0.46, 0.22), vec3<f32>(1.0, 0.96, 0.90), smoothstep(0.02, 0.30, sunElev)) * (0.28 * solarCloudGate + 0.78 * dayW + 0.35 * goldW);
  let cloudAmbient = mix(vec3<f32>(0.025, 0.038, 0.068), vec3<f32>(0.36, 0.46, 0.62), dayW);

  // Put the lunar aureole behind the same reflected cloud column as the
  // rest of the sky. A disabled lunar sky still permits a lit cloud.
  let lunar = cfg.lightControl.x;
  let moonCosine = clamp(dot(rayDir, cfg.moonDirAndPhase.xyz), 0.0, 1.0);
  if (lunar > 0.0 && cfg.moonDirAndPhase.w <= 0.02) {
    let blue = vec3<f32>(0.027, 0.059, 0.098) * (1.0 - 0.52 * localDir.z);
    let halo = vec3<f32>(0.68, 0.78, 0.96) * (0.42 * pow(moonCosine, 48.0));
    skyColor = mix(skyColor, (blue + halo) * cfg.lightControl.y, lunar);
  }

  // Integrate the low-frequency column that also drives the camera march.
  if (localDir.z > 0.025) {
    var accDensity = 0.0;
    var accSun = 0.0;
    for (var s: i32 = 0; s < 6; s = s + 1) {
      let fAlt = (f32(s) + 0.5) / 6.0;
      let shellAlt = mix(cfg.deckAndDims.x, cfg.deckAndDims.y, fAlt);
      let hit = reflectedCloudHit(rayDir, localDir.z, shellAlt);
      let column = cloudReadCachedColumn(hit, shellAlt, cfg.grid, cloudAtlas3D, repeatSampler);
      let shaped = cloudBaseMass(column.density, column.detailMask, shellAlt,
        cfg.deckAndDims.x, cfg.deckAndDims.y);
      let mass = select(shaped, column.density, cfg.lightControl.z > 0.5) * column.weight * 0.275;
      accDensity += mass;
      accSun += mass * (0.35 + 0.65 * fAlt);
    }
    let optical = clamp(accDensity * 2.2, 0.0, 4.5);
    let cloudAlpha = clamp(1.0 - exp(-optical), 0.0, 0.96) * smoothstep(0.025, 0.14, localDir.z);
    if (cloudAlpha > 0.005) {
      let topRatio = clamp(accSun / max(accDensity, 1.0e-4), 0.0, 1.0);
      let beerScatter = mix(0.28, 1.0, exp(-optical * 0.45)) * (0.55 + 0.45 * topRatio);
      let silverLining = clamp(hgForward * 0.55, 0.0, 0.85) * exp(-optical * 0.6);
      let cloudRgbRaw = cloudAmbient * (0.55 + 0.45 * topRatio) + sunCloudLit * (beerScatter + silverLining);
      let cloudRgb = select(cloudRgbRaw, pow(max(cloudRgbRaw, vec3<f32>(0.0)), vec3<f32>(2.2)) * 1.15, linearProbe);
      let moonCloudRaw = vec3<f32>(0.085, 0.10, 0.14) *
        (beerScatter + pow(moonCosine, 8.0) * exp(-optical * 0.6));
      let moonCloud = select(moonCloudRaw, pow(max(moonCloudRaw, vec3<f32>(0.0)), vec3<f32>(2.2)), linearProbe);
      skyColor = mix(skyColor, mix(cloudRgb, moonCloud, lunar), cloudAlpha);
    }
  }

  // Hero storm thunderhead darkening & lightning reflection flash.
  let stormCount = min(u32(cfg.flags.z), min(cfg.storms.header.x, 32u));
  if (stormCount > 0u && localDir.z > 0.03) {
    for (var i: u32 = 0u; i < stormCount; i = i + 1u) {
      let st = cfg.storms.stamps[i];
      let hitWorld = reflectedCloudHit(rayDir, localDir.z, st.altitudes.z);
      let delta = hitWorld - st.centerRelAndRadius.xyz;
      let horiz = vec2<f32>(dot(delta, st.eastAndType.xyz), dot(delta, st.northAndIntensity.xyz));
      let rNorm = length(horiz) / max(st.centerRelAndRadius.w, 1000.0);
      if (rNorm < 1.35) {
        let anvil = (1.0 - smoothstep(0.35, 1.35, rNorm)) * smoothstep(0.03, 0.18, localDir.z);
        let darkBase = mix(vec3<f32>(0.02, 0.028, 0.045), vec3<f32>(0.18, 0.21, 0.26), dayW);
        let flash = max(st.lightningAndFeatures.x, cfg.upAndLightning.w);
        let stormCol = darkBase + vec3<f32>(0.55, 0.72, 1.0) * (flash * 1.45);
        skyColor = mix(skyColor, stormCol, anvil * 0.72);
      }
    }
  } else if (cfg.upAndLightning.w > 0.01) {
    skyColor += vec3<f32>(0.42, 0.58, 0.95) * (cfg.upAndLightning.w * 0.75 * smoothstep(0.02, 0.45, localDir.z));
  }

  // The FFT surface retains its own halo and handover.
  if (cfg.moonDirAndPhase.w > 0.02 && dayW < 0.5) {
    let moonDir = normalize(cfg.moonDirAndPhase.xyz);
    let cosMoon = max(dot(rayDir, moonDir), 0.0);
    let moonHalo = pow(cosMoon, 48.0) * cfg.moonDirAndPhase.w * (1.0 - dayW) * 0.42;
    skyColor += vec3<f32>(0.68, 0.78, 0.96) * moonHalo;
  }

  textureStore(dstProbe, vec2<i32>(gid.xy), vec4<f32>(max(skyColor, vec3<f32>(0.0)), cfg.sunDirection.w));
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

const probeModuleCaches = new WeakMap<GPUDevice, WebGPUShaderModuleCache>();
function getProbeShaderModuleCache(device: GPUDevice): WebGPUShaderModuleCache {
  let c = probeModuleCaches.get(device);
  if (!c) {
    c = new WebGPUShaderModuleCache(device);
    probeModuleCaches.set(device, c);
  }
  return c;
}

function ensureProbePipelines(
  state: DeviceReflectionProbeState,
  owner: object,
): boolean {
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
  const module = getProbeShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    OCEAN_SKY_CLOUD_PROBE_WGSL,
    0,
    "Ocean Sky+Cloud octahedral probe WGSL",
    0x50524f42,
  );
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
        if (probeStateByOwner.get(owner) !== state) {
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
export function resolveOceanReflectionProbeBinding(
  device: GPUDevice,
  owner: object = device,
): {
  probeView: GPUTextureView;
  clampSampler: GPUSampler;
  isLive: boolean;
} {
  const state = probeStateByOwner.get(owner);
  if (state?.device === device && state.hasValidBake) {
    return {
      probeView: state.probeSampleView,
      clampSampler: state.clampSampler,
      isLive: true,
    };
  }
  if (state?.device === device) {
    return {
      probeView: state.fallback2DView,
      clampSampler: state.clampSampler,
      isLive: false,
    };
  }
  const fallback = ensureProbeFallback(device, owner);
  return {
    probeView: fallback.view,
    clampSampler: fallback.clampSampler,
    isLive: false,
  };
}

function smoothHorizon(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

/** Use the active FFT pass or lazily open a pass only for a changed, paused sky. */
export function recordOceanReflectionProbeInPass(
  pass: GPUComputePassEncoder | (() => GPUComputePassEncoder),
  device: GPUDevice,
  context: WebGPUContext,
  primitive: {
    _anchor?: { x: number; y: number; z: number };
    _waterLevel?: number;
    _east?: { x: number; y: number; z: number };
    _north?: { x: number; y: number; z: number };
    _up?: { x: number; y: number; z: number };
    _sunDirection?: { x: number; y: number; z: number };
    _celestialMoonDirection?: { x: number; y: number; z: number };
    _celestialMoonPhase?: number;
  },
  frameState: CesiumFrameState,
  draw: { logicalView?: object },
  encoder: GPUCommandEncoder | null,
): boolean {
  const us = context.uniformState;
  const camPos = us?.cameraPosition ?? frameState.camera?.positionWC;
  const anchor = primitive._anchor;
  const sun = us?.sunDirectionWC ?? primitive._sunDirection;
  const east = primitive._east;
  const north = primitive._north;
  const up = primitive._up;
  const cache = (context as WebGPUContext & { _cloudCache?: CloudCache })
    ._cloudCache;
  const clip = cache?.toroidalClipmap?.getReflectionProbeInputs?.();
  const previous = probeStateByOwner.get(draw);
  // Regional coverage can override the parent outside the cached atlas.
  // Keep the existing sky fallback if that correction is unavailable here.
  if (
    !camPos ||
    !anchor ||
    !sun ||
    !east ||
    !north ||
    !up ||
    !clip?.ready ||
    clip.device !== device ||
    cache?.regionalCoverageActive ||
    !clip.frame.available(draw.logicalView, frameState.frameNumber, encoder)
  ) {
    if (previous) {
      previous.hasValidBake = false;
    }
    return false;
  }
  const published = clip.frame;
  const state = ensureDeviceProbeResources(device, draw);
  if (!ensureProbePipelines(state, draw)) {
    if (!state.pipelinesFailed) {
      frameState.afterRender?.push(() => true);
    }
    return false;
  }
  const lightning = sampleActiveStormLightningBounce(context, camPos);

  const perfMgr = (
    context as WebGPUContext & {
      performanceManager?: {
        getAtmosphereExtendedLUTViews?: () => {
          multipleScatterView: GPUTextureView;
          irradianceView: GPUTextureView;
          skyViewView: GPUTextureView;
          skyViewReady?: boolean;
          skyViewRevision?: number;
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

  const skyView = skyViewReady ? extLuts!.skyViewView : state.fallback2DView;
  const msView = hasMultiScatter
    ? extLuts!.multipleScatterView
    : state.fallback2DView;
  const cloudView = clip.atlasView;
  const changed =
    !state.cachedBakeBG ||
    state.lastSkyView !== skyView ||
    state.lastMsView !== msView ||
    state.lastCloudView !== cloudView;
  if (changed) {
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
        { binding: 7, resource: state.mipWriteViews[0] },
      ],
    });
    state.lastSkyView = skyView;
    state.lastMsView = msView;
    state.lastCloudView = cloudView;
  }

  const u = state.uniformScratch;
  const sLen = Math.hypot(sun.x, sun.y, sun.z) || 1.0;
  const sx = sun.x / sLen;
  const sy = sun.y / sLen;
  const sz = sun.z / sLen;
  const sunElev = sx * up.x + sy * up.y + sz * up.z;
  // Subtract in double precision, including the ocean tide and datum.
  const dx = camPos.x - anchor.x;
  const dy = camPos.y - anchor.y;
  const dz = camPos.z - anchor.z;
  const height = Math.max(0, dx * up.x + dy * up.y + dz * up.z);
  u[0] = east.x;
  u[1] = east.y;
  u[2] = east.z;
  u[3] = sunElev;
  u[4] = north.x;
  u[5] = north.y;
  u[6] = north.z;
  u[7] = primitive._waterLevel ?? 0;
  u[8] = up.x;
  u[9] = up.y;
  u[10] = up.z;
  u[11] = lightning;
  u[12] = sx;
  u[13] = sy;
  u[14] = sz;
  // Only ordinary globe water fades at altitude. The FFT surface retains
  // its own handover and an opaque probe at every mip.
  const globeWater = primitive._waterLevel !== undefined;
  const fade = Math.max(0, Math.min(1, (height - 10000) / 32000));
  u[15] = globeWater ? 1 - fade * fade * (3 - 2 * fade) : 1;
  u[16] = skyViewReady ? 1.0 : 0.0;
  u[17] = 1;
  u[18] = clip.activeStormCount;
  u[19] = hasMultiScatter ? 1.0 : 0.0;
  u[20] = anchor.x - published.cameraX;
  u[21] = anchor.y - published.cameraY;
  u[22] = anchor.z - published.cameraZ;
  u[23] = Math.hypot(anchor.x, anchor.y, anchor.z);
  u[24] = published.bottom;
  u[25] = published.top;
  u[26] = OCEAN_REFLECTION_PROBE_W;
  u[27] = OCEAN_REFLECTION_PROBE_H;
  u[28] = camPos.x - published.cameraX - 2 * height * up.x;
  u[29] = camPos.y - published.cameraY - 2 * height * up.y;
  u[30] = camPos.z - published.cameraZ - 2 * height * up.z;
  u[31] = height;
  const moon = primitive._celestialMoonDirection ?? { x: 0, y: 0, z: 1 };
  u[32] = 0;
  u[33] = lunarSkyEnabled(frameState) ? 1 : 0;
  u[34] = published.multiDeck ? 1 : 0;
  const linearHdrProbe =
    frameState.unifiedLinearHdr === true &&
    frameState.highDynamicRange === true;
  u[35] = linearHdrProbe ? -0.2 : 0.52;
  u[36] = moon.x;
  u[37] = moon.y;
  u[38] = moon.z;
  u[39] = globeWater ? 0 : (primitive._celestialMoonPhase ?? 0);
  const solar = smoothHorizon((sunElev + 0.14) / (0.14 - 0.018));
  const elevation = moon.x * up.x + moon.y * up.y + moon.z * up.z;
  if (globeWater) {
    // The angular sky map and its fade use the same local up vector.
    // Store the total availability in alpha, including the view fade.
    const strength = Math.min(1, lunarLightStrength(frameState) / 0.05);
    const lunar =
      strength > 0
        ? (1 - solar) * strength * smoothHorizon(elevation / 0.1)
        : 0;
    const available = solar + lunar;
    u[15] = u[15]! * available;
    u[32] = available > 0 ? lunar / available : 0;
  } else {
    const fftPhase = Math.max(
      0,
      Math.min(1, primitive._celestialMoonPhase ?? 0),
    );
    u[32] =
      fftPhase > 0.02
        ? (1 - solar) * fftPhase * smoothHorizon(elevation / 0.1)
        : 0;
  }
  // The ocean can record before this frame's sky. Queue writes to the sky
  // buffers would then replace the preceding camera's transform and storms
  // before this pass executes. Freeze the consumed fields in draw storage.
  u.set(clip.grid.subarray(0, 28), PROBE_GRID_OFFSET);
  u.set(clip.grid.subarray(60, 63), PROBE_GRID_OFFSET + 60);
  const stormWords = 4 + clip.activeStormCount * CLOUD_STORM_STAMP_FLOATS;
  u.set(clip.storms.subarray(0, stormWords), PROBE_STORM_OFFSET);
  const upload = u.subarray(0, PROBE_STORM_OFFSET + stormWords);

  // Atlas updates can occur with a paused scene clock, including after a
  // camera move. Avoid even opening a pass for an unchanged publication, and
  // pace continuous fast-clock celestial/wind-weight micro-drifts to 100 ms
  // while rebaking immediately on camera, revision, grid[0..27], or storm edits.
  const skyRevision = skyViewReady ? (extLuts?.skyViewRevision ?? 0) : 0;
  const probeNowMs =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const stateExt = state as { lastBakeMs?: number };
  if (
    state.hasValidBake &&
    !changed &&
    state.lastRevision === published.revision &&
    state.lastSkyRevision === skyRevision
  ) {
    let exactMatch = true;
    let nonCelestialDiff = false;
    const windW0 = PROBE_GRID_OFFSET + 60;
    const windW2 = PROBE_GRID_OFFSET + 62;
    for (let i = 0; i < upload.length; i++) {
      const diff = Math.abs(upload[i] - state.previous[i]);
      if (diff !== 0) {
        exactMatch = false;
        const isCelestialOrWindWeight =
          i === 3 ||
          (i >= 12 && i <= 15) ||
          i === 32 ||
          (i >= 36 && i <= 39) ||
          (i >= windW0 && i <= windW2);
        if (!isCelestialOrWindWeight || diff > 0.015) {
          nonCelestialDiff = true;
          break;
        }
      }
    }
    if (
      exactMatch ||
      (!nonCelestialDiff &&
        stateExt.lastBakeMs !== undefined &&
        probeNowMs - stateExt.lastBakeMs < 100.0)
    ) {
      return true;
    }
  }
  state.lastRevision = published.revision;
  state.lastSkyRevision = skyRevision;
  stateExt.lastBakeMs = probeNowMs;
  state.previous.set(upload);
  const computePass = typeof pass === "function" ? pass() : pass;
  device.queue.writeBuffer(state.uniformBuffer, 0, gpuData(upload));
  computePass.setPipeline(state.bakePipeline!);
  computePass.setBindGroup(0, state.cachedBakeBG!);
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
  const generation = ++state.generation;
  if (encoder) {
    context.enqueueAfterCommandEncoderSubmit?.(encoder, (submitted) => {
      if (!submitted && state.generation === generation) {
        state.hasValidBake = false;
      }
    });
  }
  return true;
}

/** Called after all encoders using this draw have finished. */
export function releaseOceanReflectionProbeResources(
  owner: object | null,
): void {
  if (!owner) {
    return;
  }
  const fallback = probeFallbackByOwner.get(owner);
  if (fallback) {
    try {
      fallback.texture.destroy();
    } catch {
      // Lost-device handle may throw on destroy.
    }
    probeFallbackByOwner.delete(owner);
  }
  const state = probeStateByOwner.get(owner);
  if (!state) {
    return;
  }
  for (const h of [
    state.probeTexture,
    state.fallback2DTexture,
    state.uniformBuffer,
  ]) {
    try {
      h.destroy();
    } catch {
      // Lost-device handle may throw on destroy.
    }
  }
  probeStateByOwner.delete(owner);
}
