/// <reference types="@webgpu/types" />
/**
 * Persistent world-scrolling `rgba16float` vessel wakes and `100k` GPU compute
 * `Spindrift` sea-spray manager for `WebGPUOceanRenderer.ts`.
 *
 * Uses vertex-attribute instancing (`GPUBufferUsage.VERTEX | STORAGE`) so
 * indirect sea-spray rendering never requires vertex-stage storage buffers and
 * runs identically on core and compat WebGPU profiles.
 *
 * @module WebGPUOceanSpindriftAndWakes
 */

import OceanWakeScrollWGSL from "../../Shaders/WebGPU/Ocean/OceanWakeScroll.js";
import OceanSpindriftWGSL from "../../Shaders/WebGPU/Ocean/OceanSpindrift.js";
import {
  computeScrollingWakeStep,
  OCEAN_VESSEL_WAKE_BUFFER_BYTES,
} from "../../Scene/OceanVesselWakePacker.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  storageTexture,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import Pass from "../../Renderer/Pass.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import {
  getOceanShaderModuleCache,
  type OceanCache,
} from "./WebGPUOceanComputeChain.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import {
  evaluateSurfEligibility,
  getGlobalBundledOceanBasinTensor,
} from "../../Scene/OceanBasinTensorMap.js";
import { sampleActiveStormSpindriftDrive } from "./WebGPUOceanWeatherCoupling.js";
import {
  createComputePipelinePreferAsync,
  createRenderPipelinePreferAsync,
} from "./WebGPUPostProcessEffects.js";

export const SPINDRIFT_CAPACITY = 100000;
const SPINDRIFT_PARTICLE_BYTES = 32;
const SPINDRIFT_UBO_FLOATS = 52; // 208 bytes
const SPINDRIFT_UBO_BYTES = SPINDRIFT_UBO_FLOATS * 4;
const WAKE_GRID_SIZE = 256;
const WAKE_GRID_HALF_EXTENT_M = 512.0;

interface SpindriftAndWakesState {
  device: GPUDevice;
  wakeTex: [GPUTexture, GPUTexture];
  wakeViews: [GPUTextureView, GPUTextureView];
  wakeIndex: 0 | 1;
  wakeUBO: GPUBuffer;
  wakeBGL: GPUBindGroupLayout;
  wakePipeline: GPUComputePipeline | null;
  wakeUboData: Float32Array;
  spindriftParticles: GPUBuffer;
  spindriftIndirect: GPUBuffer;
  spindriftUBO: GPUBuffer;
  spindriftComputeBGL: GPUBindGroupLayout;
  spindriftRenderBGL: GPUBindGroupLayout;
  spindriftResetPipeline: GPUComputePipeline | null;
  spindriftSimPipeline: GPUComputePipeline | null;
  spindriftRenderPipelines: Map<string, GPURenderPipeline>;
  spindriftRenderPending: Set<string>;
  spindriftModule: GPUShaderModule;
  destroyed: boolean;
  spindriftUboData: Float32Array;
  fallbackArrayTex: GPUTexture;
  fallbackArrayView: GPUTextureView;
  cachedSpindriftRenderBG: GPUBindGroup | null;
  cachedSpindriftComputeBG: GPUBindGroup | null;
  lastSpindriftDispView: GPUTextureView | null;
  lastSpindriftFoamView: GPUTextureView | null;
  prevAnchorX: number;
  prevAnchorY: number;
  hasPrevAnchor: boolean;
  lastTimestampSec: number;
}

const stateByCache = new WeakMap<OceanCache, SpindriftAndWakesState>();

function ensureState(
  device: GPUDevice,
  cache: OceanCache,
): SpindriftAndWakesState | null {
  let state = stateByCache.get(cache);
  if (state && state.device === device) {
    return state;
  }
  if (state) {
    destroyOceanSpindriftAndWakes(cache);
  }
  const wakeDesc: GPUTextureDescriptor = {
    label: "Ocean Wake Field",
    size: [WAKE_GRID_SIZE, WAKE_GRID_SIZE],
    format: "rgba16float",
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_DST,
  };
  const wakeTex0 = device.createTexture(wakeDesc);
  const wakeTex1 = device.createTexture(wakeDesc);
  const wakeBGL = makeBindGroupLayout(device, "Ocean Wake Scroll BGL", [
    texture(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
    storageTexture(1, Stage.COMPUTE, "rgba16float"),
    uniformBuffer(2, Stage.COMPUTE),
    storageBuffer(3, Stage.COMPUTE, { readOnly: true }),
  ]);
  const modCache = getOceanShaderModuleCache(device);
  const wakeMod = modCache.getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    OceanWakeScrollWGSL,
    0,
    "OceanWakeScroll WGSL",
    0x57414b45,
  );
  const wakePL = device.createPipelineLayout({ bindGroupLayouts: [wakeBGL] });
  const wakeUBO = device.createBuffer({
    label: "Ocean Wake UB",
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const spindriftComputeBGL = makeBindGroupLayout(
    device,
    "Ocean Spindrift Compute BGL",
    [
      uniformBuffer(0, Stage.COMPUTE),
      storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
      storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
      texture(3, Stage.COMPUTE, {
        sampleType: "unfilterable-float",
        viewDimension: "2d-array",
      }),
      texture(4, Stage.COMPUTE, {
        sampleType: "unfilterable-float",
        viewDimension: "2d-array",
      }),
    ],
  );
  const spindriftRenderBGL = makeBindGroupLayout(
    device,
    "Ocean Spindrift Render BGL",
    [uniformBuffer(0, Stage.VERTEX_FRAGMENT)],
  );
  const spindriftModule = modCache.getOrCreate(
    ShaderSourceId.OCEAN_SURFACE,
    OceanSpindriftWGSL,
    0,
    "OceanSpindrift WGSL",
    0x5350494e,
  );
  const spindriftComputePL = device.createPipelineLayout({
    bindGroupLayouts: [spindriftComputeBGL],
  });
  const spindriftParticles = device.createBuffer({
    label: "Ocean Spindrift 100k Particles",
    size: SPINDRIFT_CAPACITY * SPINDRIFT_PARTICLE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX,
  });
  const spindriftIndirect = device.createBuffer({
    label: "Ocean Spindrift Indirect Args",
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
  });
  const spindriftUBO = device.createBuffer({
    label: "Ocean Spindrift UB",
    size: SPINDRIFT_UBO_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const fallbackArrayTex = device.createTexture({
    label: "Ocean Spindrift 1x1x1 crest fallback",
    size: [1, 1, 1],
    format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING,
  });
  const fallbackArrayView = fallbackArrayTex.createView({
    dimension: "2d-array",
    baseArrayLayer: 0,
    arrayLayerCount: 1,
  });

  state = {
    device,
    wakeTex: [wakeTex0, wakeTex1],
    wakeViews: [wakeTex0.createView(), wakeTex1.createView()],
    wakeIndex: 0,
    wakeUBO,
    wakeBGL,
    wakePipeline: null,
    wakeUboData: new Float32Array(16),
    spindriftParticles,
    spindriftIndirect,
    spindriftUBO,
    spindriftComputeBGL,
    spindriftRenderBGL,
    spindriftResetPipeline: null,
    spindriftSimPipeline: null,
    spindriftRenderPipelines: new Map(),
    spindriftRenderPending: new Set(),
    spindriftModule,
    destroyed: false,
    spindriftUboData: new Float32Array(SPINDRIFT_UBO_FLOATS),
    fallbackArrayTex,
    fallbackArrayView,
    cachedSpindriftRenderBG: null,
    cachedSpindriftComputeBG: null,
    lastSpindriftDispView: null,
    lastSpindriftFoamView: null,
    prevAnchorX: 0,
    prevAnchorY: 0,
    hasPrevAnchor: false,
    lastTimestampSec: cache.simulationSeconds || 0,
  };
  const liveState = state;
  createComputePipelinePreferAsync(
    device,
    {
      label: "OceanWakeScroll Pipeline",
      layout: wakePL,
      compute: { module: wakeMod, entryPoint: "scrollMain" },
    },
    (p) => {
      if (!liveState.destroyed) {
        liveState.wakePipeline = p;
      }
    },
  );
  createComputePipelinePreferAsync(
    device,
    {
      label: "OceanSpindrift Reset Pipeline",
      layout: spindriftComputePL,
      compute: { module: spindriftModule, entryPoint: "resetArgsMain" },
    },
    (p) => {
      if (!liveState.destroyed) {
        liveState.spindriftResetPipeline = p;
      }
    },
  );
  createComputePipelinePreferAsync(
    device,
    {
      label: "OceanSpindrift Sim Pipeline",
      layout: spindriftComputePL,
      compute: { module: spindriftModule, entryPoint: "simulateMain" },
    },
    (p) => {
      if (!liveState.destroyed) {
        liveState.spindriftSimPipeline = p;
      }
    },
  );
  stateByCache.set(cache, state);
  (
    cache as { _destroySpindriftAndWakes?: () => void }
  )._destroySpindriftAndWakes = () => destroyOceanSpindriftAndWakes(cache);
  return state;
}

/**
 * Pre-warms spindrift render pipeline via `createRenderPipelineAsync` when
 * supported by the device so first spindrift frame avoids synchronous stalls.
 */
export function warmSpindriftRenderPipelineAsync(
  device: GPUDevice,
  state: SpindriftAndWakesState,
  format: GPUTextureFormat,
  sampleCount: number,
): Promise<GPURenderPipeline | null> {
  if (typeof device.createRenderPipelineAsync !== "function") {
    return Promise.resolve(null);
  }
  const depthStencil = resolveSceneDepthStencil(device, {
    format: "depth24plus-stencil8",
    depthWriteEnabled: false,
    depthCompare: "less-equal",
  });
  const key = `${format}:${depthStencil.format}:${depthStencil.depthCompare}:${sampleCount}`;
  const existing = state.spindriftRenderPipelines.get(key);
  if (existing) {
    return Promise.resolve(existing);
  }
  return device
    .createRenderPipelineAsync({
      label: `OceanSpindrift Render [${key}]`,
      layout: device.createPipelineLayout({
        bindGroupLayouts: [state.spindriftRenderBGL],
      }),
      vertex: {
        module: state.spindriftModule,
        entryPoint: "vertexMain",
        buffers: [
          {
            arrayStride: SPINDRIFT_PARTICLE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module: state.spindriftModule,
        entryPoint: "fragmentMain",
        targets: [
          {
            format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil,
      multisample: { count: sampleCount },
    })
    .then((p) => {
      if (!state.spindriftRenderPipelines.has(key)) {
        state.spindriftRenderPipelines.set(key, p);
      }
      return state.spindriftRenderPipelines.get(key) ?? p;
    })
    .catch((): GPURenderPipeline | null => null);
}

function getOrRequestSpindriftRenderPipeline(
  device: GPUDevice,
  state: SpindriftAndWakesState,
  format: GPUTextureFormat,
  sampleCount: number,
): GPURenderPipeline | null {
  const depthStencil = resolveSceneDepthStencil(device, {
    format: "depth24plus-stencil8",
    depthWriteEnabled: false,
    depthCompare: "less-equal",
  });
  const key = `${format}:${depthStencil.format}:${depthStencil.depthCompare}:${sampleCount}`;
  const existing = state.spindriftRenderPipelines.get(key);
  if (existing) {
    return existing;
  }
  if (state.spindriftRenderPending.has(key)) {
    return null;
  }
  state.spindriftRenderPending.add(key);
  const syncOrNull = createRenderPipelinePreferAsync(
    device,
    {
      label: `OceanSpindrift Render [${key}]`,
      layout: device.createPipelineLayout({
        bindGroupLayouts: [state.spindriftRenderBGL],
      }),
      vertex: {
        module: state.spindriftModule,
        entryPoint: "vertexMain",
        buffers: [
          {
            arrayStride: SPINDRIFT_PARTICLE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module: state.spindriftModule,
        entryPoint: "fragmentMain",
        targets: [
          {
            format,
            blend: {
              color: {
                srcFactor: "src-alpha",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
              alpha: {
                srcFactor: "one",
                dstFactor: "one-minus-src-alpha",
                operation: "add",
              },
            },
          },
        ],
      },
      primitive: { topology: "triangle-list" },
      depthStencil,
      multisample: { count: Math.max(1, sampleCount) },
    },
    (p) => {
      state.spindriftRenderPending.delete(key);
      if (!state.destroyed && !state.spindriftRenderPipelines.has(key)) {
        state.spindriftRenderPipelines.set(key, p);
      }
    },
  );
  return syncOrNull ?? state.spindriftRenderPipelines.get(key) ?? null;
}

/**
 * Advances scrolling vessel-wake fields and GPU Spindrift sea spray when enabled.
 * Zero GPU allocation overhead when both scrolling wakes and spindrift are off.
 */
export function dispatchOceanSpindriftAndWakes(
  device: GPUDevice,
  cache: OceanCache,
  context: WebGPUContext,
  primitive: {
    _anchor?: { x: number; y: number; z: number };
    _east?: { x: number; y: number; z: number };
    _north?: { x: number; y: number; z: number };
    _up?: { x: number; y: number; z: number };
    _windSpeed?: number;
    _windDirX?: number;
    _windDirZ?: number;
    _vesselWakeCount?: number;
    _vesselWakeIntensity?: number;
    _spindriftEnabled?: boolean;
    _spindriftIntensity?: number;
    _spindriftCount?: number;
    _coastalShelterFactor?: number;
    _patchLength?: number;
    _uvOffsetX?: number;
    _uvOffsetY?: number;
  },
  frameState: {
    unifiedLinearHdr?: boolean;
    highDynamicRange?: boolean;
    camera?: {
      positionCartographic?: {
        longitude: number;
        latitude: number;
        height: number;
      };
      positionWC?: { x: number; y: number; z: number };
      rightWC?: { x: number; y: number; z: number };
      upWC?: { x: number; y: number; z: number };
    };
  },
): void {
  const wakeActive =
    (primitive._vesselWakeCount ?? 0) > 0 &&
    (primitive._vesselWakeIntensity ?? 0) > 1.0e-4 &&
    Boolean(cache.vesselEmitterBuffer);
  const stormDrive = sampleActiveStormSpindriftDrive(
    context,
    frameState.camera?.positionWC ?? primitive._anchor,
  );
  const windSpeed = Math.max(
    primitive._windSpeed ?? 0.0,
    stormDrive.active ? stormDrive.windSpeedMps : 0.0,
  );
  const spindriftActive =
    primitive._spindriftEnabled === true ||
    stormDrive.active ||
    ((primitive._spindriftIntensity ?? 0) > 1.0e-4 && windSpeed >= 9.0);

  if (!wakeActive && !spindriftActive) {
    return;
  }
  const s = ensureState(device, cache);
  if (!s) {
    return;
  }

  const nowSec = cache.simulationSeconds || 0;
  const dt = Math.max(0.0, Math.min(0.1, nowSec - s.lastTimestampSec || 0.016));
  s.lastTimestampSec = nowSec;
  const shelter = Math.max(
    0.04,
    Math.min(1.0, primitive._coastalShelterFactor ?? 1.0),
  );
  const anchor = primitive._anchor ?? { x: 0, y: 0, z: 0 };
  const camPos = frameState.camera?.positionWC ?? anchor;
  const east = primitive._east ?? { x: 1, y: 0, z: 0 };
  const north = primitive._north ?? { x: 0, y: 1, z: 0 };
  const up = primitive._up ?? { x: 0, y: 0, z: 1 };

  const curE =
    (anchor.x - camPos.x) * east.x +
    (anchor.y - camPos.y) * east.y +
    (anchor.z - camPos.z) * east.z;
  const curN =
    (anchor.x - camPos.x) * north.x +
    (anchor.y - camPos.y) * north.y +
    (anchor.z - camPos.z) * north.z;
  const step = computeScrollingWakeStep(
    s.hasPrevAnchor
      ? { x: s.prevAnchorX, y: s.prevAnchorY }
      : { x: curE, y: curN },
    { x: curE, y: curN },
    WAKE_GRID_HALF_EXTENT_M * 2.0,
    WAKE_GRID_SIZE,
    dt,
    shelter,
  );
  s.prevAnchorX = curE;
  s.prevAnchorY = curN;
  s.hasPrevAnchor = true;

  const canDispatchWake =
    wakeActive && Boolean(cache.vesselEmitterBuffer) && Boolean(s.wakePipeline);
  const canDispatchSpindrift =
    spindriftActive &&
    Boolean(s.spindriftResetPipeline) &&
    Boolean(s.spindriftSimPipeline);
  if (spindriftActive && !canDispatchSpindrift) {
    // Request async render pipeline compilation while compute pipelines warm up.
    getOrRequestSpindriftRenderPipeline(
      device,
      s,
      cache._scenePipelineFormat ?? "bgra8unorm",
      cache._msaaSamples ?? 1,
    );
  }
  if (!canDispatchWake && !canDispatchSpindrift) {
    (cache as { wakeFieldView?: GPUTextureView | null }).wakeFieldView =
      wakeActive ? s.wakeViews[s.wakeIndex] : null;
    return;
  }

  const encoder = device.createCommandEncoder({
    label: "Ocean Spindrift & Wake Compute",
  });
  const pass = encoder.beginComputePass({ label: "Ocean Wake + Spindrift" });

  if (canDispatchWake && cache.vesselEmitterBuffer && s.wakePipeline) {
    const u = s.wakeUboData;
    u[0] = step.scrollTexelsX;
    u[1] = step.scrollTexelsY;
    u[2] = step.decayFactor;
    u[3] = (WAKE_GRID_HALF_EXTENT_M * 2.0) / WAKE_GRID_SIZE;
    u[4] = primitive._vesselWakeCount ?? 0;
    u[5] = WAKE_GRID_SIZE;
    u[6] = WAKE_GRID_HALF_EXTENT_M;
    u[7] = dt;
    u[8] = east.x;
    u[9] = east.y;
    u[10] = east.z;
    u[11] = 0;
    u[12] = north.x;
    u[13] = north.y;
    u[14] = north.z;
    u[15] = shelter;
    device.queue.writeBuffer(s.wakeUBO, 0, u as Float32Array<ArrayBuffer>);

    const nextIdx: 0 | 1 = s.wakeIndex === 0 ? 1 : 0;
    const bg = device.createBindGroup({
      layout: s.wakeBGL,
      entries: [
        { binding: 0, resource: s.wakeViews[s.wakeIndex] },
        { binding: 1, resource: s.wakeViews[nextIdx] },
        { binding: 2, resource: { buffer: s.wakeUBO } },
        {
          binding: 3,
          resource: {
            buffer: cache.vesselEmitterBuffer,
            size: OCEAN_VESSEL_WAKE_BUFFER_BYTES,
          },
        },
      ],
    });
    pass.setPipeline(s.wakePipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(WAKE_GRID_SIZE / 8, WAKE_GRID_SIZE / 8, 1);
    s.wakeIndex = nextIdx;
  }

  const sunDir = context.uniformState?.sunDirectionWC;
  const sunElev = sunDir
    ? sunDir.x * up.x + sunDir.y * up.y + sunDir.z * up.z
    : 0.45;
  const dayT = Math.max(0.0, Math.min(1.0, (sunElev + 0.08) / 0.35));
  const warmHaze = Math.max(0.0, 1.0 - Math.min(1.0, Math.abs(sunElev) * 4.5));

  if (spindriftActive) {
    if (
      canDispatchSpindrift &&
      s.spindriftResetPipeline &&
      s.spindriftSimPipeline
    ) {
      const us = context.uniformState;
      const su = s.spindriftUboData;
      const mvp = us?.modelViewProjectionRelativeToEye
        ? m4Values(us.modelViewProjectionRelativeToEye)
        : null;
      for (let i = 0; i < 16; i++) {
        su[i] = mvp ? Number(mvp[i] ?? 0) : i % 5 === 0 ? 1 : 0;
      }
      const camRight = frameState.camera?.rightWC ?? east;
      const camUp = frameState.camera?.upWC ?? up;
      su[16] = camRight.x;
      su[17] = camRight.y;
      su[18] = camRight.z;
      su[19] = dt;
      su[20] = camUp.x;
      su[21] = camUp.y;
      su[22] = camUp.z;
      su[23] = SPINDRIFT_CAPACITY;
      const wx = (primitive._windDirX ?? 1.0) * windSpeed;
      const wz = (primitive._windDirZ ?? 0.0) * windSpeed;
      su[24] = east.x * wx + north.x * wz;
      su[25] = east.y * wx + north.y * wz;
      su[26] = east.z * wx + north.z * wz;
      su[27] = nowSec;
      su[28] = up.x;
      su[29] = up.y;
      su[30] = up.z;
      const cartoSpin = frameState.camera?.positionCartographic;
      const surfEligSpin = cartoSpin
        ? evaluateSurfEligibility(
            getGlobalBundledOceanBasinTensor(),
            cartoSpin.longitude,
            cartoSpin.latitude,
            1,
            0.0,
          )
        : 1.0;
      su[31] =
        Math.max(
          primitive._spindriftIntensity ??
            Math.min(1.0, Math.max(0.0, (windSpeed - 8.0) / 14.0)),
          stormDrive.active ? stormDrive.intensity : 0.0,
        ) *
        shelter *
        surfEligSpin;
      su[32] = anchor.x - camPos.x;
      su[33] = anchor.y - camPos.y;
      su[34] = anchor.z - camPos.z;
      const defaultSpinCount = windSpeed >= 12.0 ? 36000 : 24000;
      su[35] =
        surfEligSpin > 0.05
          ? Math.min(
              SPINDRIFT_CAPACITY,
              Math.max(1024, primitive._spindriftCount ?? defaultSpinCount),
            )
          : 0.0;
      const hdrSpindriftGain =
        frameState.unifiedLinearHdr === true &&
        frameState.highDynamicRange === true
          ? 1.85
          : 1.0;
      const lightScale = (0.22 + 0.78 * dayT) * hdrSpindriftGain;
      su[36] = (0.92 + 0.08 * warmHaze) * lightScale;
      su[37] = (0.95 - 0.14 * warmHaze) * lightScale;
      su[38] = (0.99 - 0.28 * warmHaze) * lightScale;
      su[39] = 0.0;
      const activeFoamSlot = cache.activeFoamIndex === 1 ? 1 : 0;
      const liveDispView = cache.displacementSampleView ?? null;
      const liveFoamView = cache.foamSampleViews?.[activeFoamSlot] ?? null;
      const hasCrestField = Boolean(liveDispView && liveFoamView);
      su[40] = east.x;
      su[41] = east.y;
      su[42] = east.z;
      su[43] = primitive._patchLength ?? 379.0;
      su[44] = north.x;
      su[45] = north.y;
      su[46] = north.z;
      su[47] = primitive._uvOffsetX ?? 0.0;
      su[48] = primitive._uvOffsetY ?? 0.0;
      su[49] = hasCrestField ? 1.0 : 0.0;
      su[50] = stormDrive.active ? 1.0 : 0.0;
      su[51] = surfEligSpin;
      device.queue.writeBuffer(
        s.spindriftUBO,
        0,
        su as Float32Array<ArrayBuffer>,
      );

      const dispBinding = liveDispView ?? s.fallbackArrayView;
      const foamBinding = liveFoamView ?? s.fallbackArrayView;
      if (
        !s.cachedSpindriftComputeBG ||
        s.lastSpindriftDispView !== dispBinding ||
        s.lastSpindriftFoamView !== foamBinding
      ) {
        s.cachedSpindriftComputeBG = device.createBindGroup({
          layout: s.spindriftComputeBGL,
          entries: [
            { binding: 0, resource: { buffer: s.spindriftUBO } },
            { binding: 1, resource: { buffer: s.spindriftParticles } },
            { binding: 2, resource: { buffer: s.spindriftIndirect } },
            { binding: 3, resource: dispBinding },
            { binding: 4, resource: foamBinding },
          ],
        });
        s.lastSpindriftDispView = dispBinding;
        s.lastSpindriftFoamView = foamBinding;
      }
      pass.setPipeline(s.spindriftResetPipeline);
      pass.setBindGroup(0, s.cachedSpindriftComputeBG);
      pass.dispatchWorkgroups(1, 1, 1);

      const activeBudget = Math.ceil(su[35] / 64);
      pass.setPipeline(s.spindriftSimPipeline);
      pass.dispatchWorkgroups(activeBudget, 1, 1);

      // Ensure render pipeline variant is warmed asynchronously when Spindrift is active.
      const renderPipeline = getOrRequestSpindriftRenderPipeline(
        device,
        s,
        cache._scenePipelineFormat ?? "bgra8unorm",
        cache._msaaSamples ?? 1,
      );
      const fsAny = frameState as { commandList?: unknown[] };
      if (renderPipeline && Array.isArray(fsAny.commandList)) {
        if (!s.cachedSpindriftRenderBG) {
          s.cachedSpindriftRenderBG = device.createBindGroup({
            layout: s.spindriftRenderBGL,
            entries: [{ binding: 0, resource: { buffer: s.spindriftUBO } }],
          });
        }
        fsAny.commandList.push(
          new WebGPUDrawCommand({
            pipeline: renderPipeline,
            bindGroups: [s.cachedSpindriftRenderBG],
            vertexBuffers: [s.spindriftParticles],
            drawIndirectBuffer: s.spindriftIndirect,
            drawIndirectOffset: 0,
            pass: Pass.TRANSLUCENT,
            cull: false,
          }),
        );
      }
    }
  }

  pass.end();
  device.queue.submit([encoder.finish()]);
  (cache as { wakeFieldView?: GPUTextureView | null }).wakeFieldView =
    wakeActive ? s.wakeViews[s.wakeIndex] : null;
}

export function getOceanWakeFieldView(
  cache: OceanCache,
): GPUTextureView | null {
  const s = stateByCache.get(cache);
  return s ? s.wakeViews[s.wakeIndex] : null;
}

export function destroyOceanSpindriftAndWakes(cache: OceanCache): void {
  const s = stateByCache.get(cache);
  (cache as { wakeFieldView?: GPUTextureView | null }).wakeFieldView = null;
  if (!s) {
    return;
  }
  try {
    s.wakeTex[0].destroy();
    s.wakeTex[1].destroy();
    s.wakeUBO.destroy();
    s.spindriftParticles.destroy();
    s.spindriftIndirect.destroy();
    s.spindriftUBO.destroy();
    s.fallbackArrayTex.destroy();
  } catch {
    // Lost device handles may throw on destroy.
  }
  s.destroyed = true;
  s.spindriftRenderPipelines.clear();
  s.spindriftRenderPending.clear();
  stateByCache.delete(cache);
  (
    cache as { _destroySpindriftAndWakes?: () => void }
  )._destroySpindriftAndWakes = undefined;
}
