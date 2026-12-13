/// <reference types="@webgpu/types" />
/**
 * State containers, resource-identity 2-slot GPUBindGroup caches, cached 1x1
 * far-depth placeholder views, and async pipeline warmup helpers extracted from
 * `WebGPUPostProcessRealismChain.ts` to keep every engine module under 1,000
 * lines and eliminate steady-state per-frame bind-group allocations.
 *
 * @module WebGPUPostProcessRealismBindings
 */

import AiryRainbowWGSL from "../../Shaders/WebGPU/PostProcess/AiryRainbow.js";
import BlackMarbleSkyGlowWGSL from "../../Shaders/WebGPU/PostProcess/BlackMarbleSkyGlow.js";
import GradeLutApplyWGSL from "../../Shaders/WebGPU/PostProcess/GradeLutApply.js";
import GradeLutBakeWGSL from "../../Shaders/WebGPU/PostProcess/GradeLutBake.js";
import LensRainWGSL from "../../Shaders/WebGPU/PostProcess/LensRain.js";
import LocalToneCompositeWGSL from "../../Shaders/WebGPU/PostProcess/LocalToneComposite.js";
import LocalToneGridWGSL from "../../Shaders/WebGPU/PostProcess/LocalToneGrid.js";
import { buildAiryRainbowLutData } from "../../Scene/Optics/AiryRainbowLut.js";
import type { SkyGlowContributor } from "../../Scene/Atmosphere/BlackMarbleSkyGlow.js";
import {
  makeBindGroupLayout,
  sampler,
  storageBuffer,
  storageTexture,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  createDefaultRealismSnapshot,
  type RealismStageSnapshot,
} from "./WebGPUPostProcessRealismSync.js";
import {
  DEPTH_MODE_FORWARD_Z,
  DEPTH_MODE_REVERSE_Z,
  isDeviceReverseZ,
} from "./WebGPUDepthConfig.js";
import type { SurfaceTrackStampInput } from "./WebGPUSurfaceTrackClipmap.js";
import type { WebGPUPostProcessFrameGraph } from "./WebGPUPostProcessFrameGraph.js";

export interface RealismChainHost {
  _device: GPUDevice | null;
  _frameGraph?: WebGPUPostProcessFrameGraph | null;
  _intermediateFormat?: GPUTextureFormat;
  _canvasFormat?: GPUTextureFormat;
  _sampler: GPUSampler | null;
  _width?: number;
  _height?: number;
}

export interface CachedRealismBindGroupSlot {
  keys: readonly unknown[];
  bindGroup: GPUBindGroup;
}

export interface TwoSlotBindGroupCache {
  slots: [CachedRealismBindGroupSlot | null, CachedRealismBindGroupSlot | null];
  nextSlot: number;
}

export function createTwoSlotBindGroupCache(): TwoSlotBindGroupCache {
  return { slots: [null, null], nextSlot: 0 };
}

export function clearTwoSlotBindGroupCache(cache: TwoSlotBindGroupCache): void {
  cache.slots[0] = null;
  cache.slots[1] = null;
  cache.nextSlot = 0;
}

/**
 * Resolves a cached GPUBindGroup keyed by exact object/value identity across
 * a 2-slot ping-pong cache so alternating FrameGraph targets trigger zero
 * steady-state per-frame `device.createBindGroup` calls.
 */
export function resolveTwoSlotBindGroup(
  cache: TwoSlotBindGroupCache,
  keys: readonly unknown[],
  build: () => GPUBindGroup,
): GPUBindGroup {
  for (let i = 0; i < 2; i++) {
    const slot = cache.slots[i];
    if (!slot || slot.keys.length !== keys.length) {
      continue;
    }
    let match = true;
    for (let k = 0; k < keys.length; k++) {
      if (slot.keys[k] !== keys[k]) {
        match = false;
        break;
      }
    }
    if (match) {
      return slot.bindGroup;
    }
  }
  const bindGroup = build();
  const idx = cache.nextSlot;
  cache.slots[idx] = { keys: keys.slice(), bindGroup };
  cache.nextSlot = (idx + 1) & 1;
  return bindGroup;
}

export interface RealismChainState {
  device: GPUDevice;
  format: GPUTextureFormat;
  snapshot: RealismStageSnapshot;
  active: boolean;
  startTimeMs: number;
  inverseProjection: Float32Array;
  inverseViewRotation: Float32Array;
  depthMode: number;
  nearPlane: number;
  farPlane: number;
  sunDirWC: [number, number, number];
  cameraPosWC: { x: number; y: number; z: number };
  cameraAltMeters: number;
  skyGlowContributors: ReadonlyArray<SkyGlowContributor> | null;
  surfaceTrackStamps: ReadonlyArray<SurfaceTrackStampInput> | null;
  nearestSampler: GPUSampler | null;
  // Far-depth 1x1 placeholder textures (forward-Z = 1.0, reverse-Z = 0.0) when depthView is absent
  rbFarDepthFwdTex: GPUTexture | null;
  rbFarDepthFwdView: GPUTextureView | null;
  rbFarDepthRevTex: GPUTexture | null;
  rbFarDepthRevView: GPUTextureView | null;
  // LocalTone (64x32x64 bilateral grid)
  ltClearPipeline: GPUComputePipeline | null;
  ltSplatPipeline: GPUComputePipeline | null;
  ltCompPipeline: GPURenderPipeline | null;
  ltCompBGL: GPUBindGroupLayout | null;
  ltGridBGL: GPUBindGroupLayout | null;
  ltGridBuffer: GPUBuffer | null;
  ltUBO: GPUBuffer | null;
  ltUboData: Float32Array;
  ltGridBGCache: TwoSlotBindGroupCache;
  ltCompBGCache: TwoSlotBindGroupCache;
  ltGridWgslSource: string | null;
  // Oklab 32^3 GradeLut
  glBakePipeline: GPUComputePipeline | null;
  glBakeBGL: GPUBindGroupLayout | null;
  glApplyPipeline: GPURenderPipeline | null;
  glApplyBGL: GPUBindGroupLayout | null;
  glLutTex: GPUTexture | null;
  glLutView: GPUTextureView | null;
  glBakeUBO: GPUBuffer | null;
  glApplyUBO: GPUBuffer | null;
  glBakeUboData: Float32Array;
  glApplyUboData: Float32Array;
  glLastBakeKey: string;
  glBakeBGCache: TwoSlotBindGroupCache;
  glApplyBGCache: TwoSlotBindGroupCache;
  // AiryRainbow 256x4 LUT
  rbPipeline: GPURenderPipeline | null;
  rbBGL: GPUBindGroupLayout | null;
  rbLutTex: GPUTexture | null;
  rbLutView: GPUTextureView | null;
  rbUBO: GPUBuffer | null;
  rbUboData: Float32Array;
  rbBGCache: TwoSlotBindGroupCache;
  // LensRain
  lrPipeline: GPURenderPipeline | null;
  lrBGL: GPUBindGroupLayout | null;
  lrUBO: GPUBuffer | null;
  lrUboData: Float32Array;
  lrBGCache: TwoSlotBindGroupCache;
  // BlackMarble SkyGlow
  sgPipeline: GPURenderPipeline | null;
  sgBGL: GPUBindGroupLayout | null;
  sgUBO: GPUBuffer | null;
  sgUboData: Float32Array;
  sgBGCache: TwoSlotBindGroupCache;
  // Async warmup gate
  asyncWarmStarted: boolean;
}

const realismByHost = new WeakMap<RealismChainHost, RealismChainState>();
const hostByOwner = new WeakMap<object, RealismChainHost>();
const ID_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function getRealismStateForHost(
  host: RealismChainHost,
): RealismChainState | undefined {
  return realismByHost.get(host);
}

export function registerRealismOwnerHost(
  ownerKey: object,
  host: RealismChainHost,
): void {
  hostByOwner.set(ownerKey, host);
}

export function resolveRealismActiveForHostOrOwner(
  hostOrOwner: RealismChainHost | object,
): boolean {
  const direct = realismByHost.get(hostOrOwner as RealismChainHost);
  if (direct) {
    return Boolean(direct.active);
  }
  const mapped = hostByOwner.get(hostOrOwner);
  return Boolean(mapped && realismByHost.get(mapped)?.active);
}

export function copyRotationMat4(
  src: { [index: number]: number },
  dst: Float32Array,
): void {
  for (let i = 0; i < 16; i++) {
    dst[i] = src[i] ?? 0;
  }
  dst[3] = dst[7] = dst[11] = dst[12] = dst[13] = dst[14] = 0;
  dst[15] = 1;
}

export function getOrCreateRealismState(
  host: RealismChainHost,
  device: GPUDevice,
  format: GPUTextureFormat,
): RealismChainState {
  let state = realismByHost.get(host);
  if (state && state.device === device && state.format === format) {
    return state;
  }
  if (state) {
    destroyRealismStateResources(state);
  }
  state = {
    device,
    format,
    snapshot: createDefaultRealismSnapshot(),
    active: false,
    startTimeMs: performance.now(),
    inverseProjection: new Float32Array(ID_MAT4),
    inverseViewRotation: new Float32Array(ID_MAT4),
    depthMode: isDeviceReverseZ(device)
      ? DEPTH_MODE_REVERSE_Z
      : DEPTH_MODE_FORWARD_Z,
    nearPlane: 0.1,
    farPlane: 1.0e8,
    sunDirWC: [0.577, 0.577, 0.577],
    cameraPosWC: { x: 6378137, y: 0, z: 0 },
    cameraAltMeters: 1000.0,
    skyGlowContributors: null,
    surfaceTrackStamps: null,
    nearestSampler: null,
    rbFarDepthFwdTex: null,
    rbFarDepthFwdView: null,
    rbFarDepthRevTex: null,
    rbFarDepthRevView: null,
    ltClearPipeline: null,
    ltSplatPipeline: null,
    ltCompPipeline: null,
    ltCompBGL: null,
    ltGridBGL: null,
    ltGridBuffer: null,
    ltUBO: null,
    ltUboData: new Float32Array(8),
    ltGridBGCache: createTwoSlotBindGroupCache(),
    ltCompBGCache: createTwoSlotBindGroupCache(),
    ltGridWgslSource: null,
    glBakePipeline: null,
    glBakeBGL: null,
    glApplyPipeline: null,
    glApplyBGL: null,
    glLutTex: null,
    glLutView: null,
    glBakeUBO: null,
    glApplyUBO: null,
    glBakeUboData: new Float32Array(8),
    glApplyUboData: new Float32Array(4),
    glLastBakeKey: "",
    glBakeBGCache: createTwoSlotBindGroupCache(),
    glApplyBGCache: createTwoSlotBindGroupCache(),
    rbPipeline: null,
    rbBGL: null,
    rbLutTex: null,
    rbLutView: null,
    rbUBO: null,
    rbUboData: new Float32Array(40),
    rbBGCache: createTwoSlotBindGroupCache(),
    lrPipeline: null,
    lrBGL: null,
    lrUBO: null,
    lrUboData: new Float32Array(8),
    lrBGCache: createTwoSlotBindGroupCache(),
    sgPipeline: null,
    sgBGL: null,
    sgUBO: null,
    sgUboData: new Float32Array(72),
    sgBGCache: createTwoSlotBindGroupCache(),
    asyncWarmStarted: false,
  };
  realismByHost.set(host, state);
  return state;
}

export function destroyRealismStateResources(s: RealismChainState): void {
  s.ltGridBuffer?.destroy();
  s.ltUBO?.destroy();
  s.glLutTex?.destroy();
  s.glBakeUBO?.destroy();
  s.glApplyUBO?.destroy();
  s.rbLutTex?.destroy();
  s.rbUBO?.destroy();
  s.rbFarDepthFwdTex?.destroy();
  s.rbFarDepthRevTex?.destroy();
  s.lrUBO?.destroy();
  s.sgUBO?.destroy();
  s.ltGridBuffer = s.ltUBO = s.glBakeUBO = s.glApplyUBO = null;
  s.rbUBO = s.lrUBO = s.sgUBO = null;
  s.glLutTex = s.rbLutTex = s.rbFarDepthFwdTex = s.rbFarDepthRevTex = null;
  s.glLutView = s.rbLutView = s.rbFarDepthFwdView = s.rbFarDepthRevView = null;
  s.ltClearPipeline = s.ltSplatPipeline = s.ltCompPipeline = null;
  s.glBakePipeline = s.glApplyPipeline = s.rbPipeline = null;
  s.lrPipeline = s.sgPipeline = null;
  clearTwoSlotBindGroupCache(s.ltGridBGCache);
  clearTwoSlotBindGroupCache(s.ltCompBGCache);
  clearTwoSlotBindGroupCache(s.glBakeBGCache);
  clearTwoSlotBindGroupCache(s.glApplyBGCache);
  clearTwoSlotBindGroupCache(s.rbBGCache);
  clearTwoSlotBindGroupCache(s.lrBGCache);
  clearTwoSlotBindGroupCache(s.sgBGCache);
  s.asyncWarmStarted = false;
}

export function destroyRealismStagesForOwner(hostOrOwner: object): void {
  const host = (hostByOwner.get(hostOrOwner) ??
    hostOrOwner) as RealismChainHost;
  hostByOwner.delete(hostOrOwner);
  const s = realismByHost.get(host);
  if (!s) {
    return;
  }
  destroyRealismStateResources(s);
  realismByHost.delete(host);
}

/**
 * Returns a cached 1x1 `r32float` far-depth placeholder matching Forward-Z
 * (`1.0`) or Reverse-Z (`0.0`) so AiryRainbow binds safely even when depth is null.
 */
export function ensureRealismFarDepthPlaceholderView(
  s: RealismChainState,
): GPUTextureView {
  const isRev = s.depthMode === DEPTH_MODE_REVERSE_Z;
  if (isRev && s.rbFarDepthRevView) {
    return s.rbFarDepthRevView;
  }
  if (!isRev && s.rbFarDepthFwdView) {
    return s.rbFarDepthFwdView;
  }
  const tex = s.device.createTexture({
    label: isRev
      ? "AiryRainbow FarDepth RevZ 1x1"
      : "AiryRainbow FarDepth FwdZ 1x1",
    size: [1, 1, 1],
    format: "r32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const data = new Float32Array([isRev ? 0.0 : 1.0]);
  s.device.queue.writeTexture(
    { texture: tex },
    data,
    { bytesPerRow: 4 },
    { width: 1, height: 1 },
  );
  const view = tex.createView();
  if (isRev) {
    s.rbFarDepthRevTex = tex;
    s.rbFarDepthRevView = view;
  } else {
    s.rbFarDepthFwdTex = tex;
    s.rbFarDepthFwdView = view;
  }
  return view;
}

export function ensureSkyGlowBGLAndUBO(s: RealismChainState): void {
  if (s.sgBGL) {
    return;
  }
  s.sgBGL = makeBindGroupLayout(s.device, "SkyGlow BGL", [
    texture(0, Stage.FRAGMENT),
    sampler(1, Stage.FRAGMENT),
    uniformBuffer(2, Stage.FRAGMENT),
  ]);
  s.sgUBO = s.device.createBuffer({
    label: "SkyGlow UB",
    size: 288,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
}

export function ensureAiryRainbowResources(s: RealismChainState): void {
  if (s.rbBGL) {
    return;
  }
  const rbLutTex = s.device.createTexture({
    label: "AiryRainbow LUT 256x4",
    size: [256, 4],
    format: "rgba32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  if (!rbLutTex || typeof rbLutTex.createView !== "function") {
    return;
  }
  s.rbBGL = makeBindGroupLayout(s.device, "AiryRainbow BGL", [
    texture(0, Stage.FRAGMENT),
    texture(1, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    sampler(3, Stage.FRAGMENT),
    uniformBuffer(4, Stage.FRAGMENT),
  ]);
  s.rbUBO = s.device.createBuffer({
    label: "AiryRainbow UB",
    size: 160,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const lutData = buildAiryRainbowLutData();
  s.rbLutTex = rbLutTex;
  s.device.queue.writeTexture(
    { texture: s.rbLutTex },
    lutData as Float32Array<ArrayBuffer>,
    { bytesPerRow: 256 * 16 },
    { width: 256, height: 4 },
  );
  s.rbLutView = s.rbLutTex.createView();
}

export function ensureLocalToneResources(s: RealismChainState): void {
  if (s.ltGridBGL) {
    return;
  }
  s.ltGridBGL = makeBindGroupLayout(s.device, "LocalTone Grid BGL", [
    texture(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
    storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
    uniformBuffer(2, Stage.COMPUTE),
  ]);
  s.ltCompBGL = makeBindGroupLayout(s.device, "LocalTone Comp BGL", [
    texture(0, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    storageBuffer(1, Stage.FRAGMENT, { readOnly: true }),
    uniformBuffer(2, Stage.FRAGMENT),
  ]);
  s.ltGridBuffer = s.device.createBuffer({
    label: "LocalTone 64x32x64 Grid",
    size: 64 * 32 * 64 * 8,
    usage: GPUBufferUsage.STORAGE,
  });
  s.ltUBO = s.device.createBuffer({
    label: "LocalTone UB",
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
}

export function ensureGradeLutResources(s: RealismChainState): void {
  if (s.glBakeBGL) {
    return;
  }
  const glLutTex = s.device.createTexture({
    label: "Oklab 32^3 Grade LUT",
    size: [32, 32, 32],
    dimension: "3d",
    format: "rgba16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  if (!glLutTex || typeof glLutTex.createView !== "function") {
    return;
  }
  s.glBakeBGL = makeBindGroupLayout(s.device, "GradeLut Bake BGL", [
    storageTexture(0, Stage.COMPUTE, "rgba16float", { viewDimension: "3d" }),
    uniformBuffer(1, Stage.COMPUTE),
  ]);
  s.glApplyBGL = makeBindGroupLayout(s.device, "GradeLut Apply BGL", [
    texture(0, Stage.FRAGMENT),
    texture(1, Stage.FRAGMENT, {
      viewDimension: "3d",
      sampleType: "unfilterable-float",
    }),
    sampler(2, Stage.FRAGMENT),
    uniformBuffer(3, Stage.FRAGMENT),
  ]);
  s.glLutTex = glLutTex;
  s.glLutView = s.glLutTex.createView({ dimension: "3d" });
  s.glBakeUBO = s.device.createBuffer({
    label: "GradeLut Bake UB",
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  s.glApplyUBO = s.device.createBuffer({
    label: "GradeLut Apply UB",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
}

export function ensureLensRainResources(s: RealismChainState): void {
  if (s.lrBGL) {
    return;
  }
  s.lrBGL = makeBindGroupLayout(s.device, "LensRain BGL", [
    texture(0, Stage.FRAGMENT),
    sampler(1, Stage.FRAGMENT),
    uniformBuffer(2, Stage.FRAGMENT),
  ]);
  s.lrUBO = s.device.createBuffer({
    label: "LensRain UB",
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
}

/**
 * Starts asynchronous compilation for all 8 realism compute/render pipelines
 * via `createComputePipelineAsync` / `createRenderPipelineAsync` when supported
 * so steady-state stage transitions incur zero synchronous compile hitches.
 */
export function warmRealismPipelinesAsync(
  s: RealismChainState,
  localToneGridWgsl?: string,
): void {
  const dev = s.device;
  if (typeof dev !== "object" || dev === null) {
    return;
  }
  const ltCode = localToneGridWgsl ?? LocalToneGridWGSL;
  const hasAsyncRender = typeof dev.createRenderPipelineAsync === "function";
  const hasAsyncCompute = typeof dev.createComputePipelineAsync === "function";
  if (s.asyncWarmStarted || (!hasAsyncRender && !hasAsyncCompute)) {
    return;
  }
  s.asyncWarmStarted = true;
  ensureSkyGlowBGLAndUBO(s);
  ensureAiryRainbowResources(s);
  ensureLocalToneResources(s);
  ensureGradeLutResources(s);
  ensureLensRainResources(s);
  if (!s.sgBGL || !s.rbBGL || !s.glBakeBGL) {
    return;
  }

  if (hasAsyncRender && !s.sgPipeline) {
    const sgMod = dev.createShaderModule({
      label: "BlackMarbleSkyGlow WGSL",
      code: BlackMarbleSkyGlowWGSL,
    });
    void dev
      .createRenderPipelineAsync({
        label: "BlackMarbleSkyGlow Pipeline",
        layout: dev.createPipelineLayout({ bindGroupLayouts: [s.sgBGL!] }),
        vertex: { module: sgMod, entryPoint: "vertexMain" },
        fragment: {
          module: sgMod,
          entryPoint: "fragmentMain",
          targets: [{ format: s.format }],
        },
        primitive: { topology: "triangle-list" },
      })
      .then((p) => {
        if (!s.sgPipeline) {
          s.sgPipeline = p;
        }
      })
      .catch(() => {});
  }
  if (hasAsyncRender && !s.rbPipeline) {
    const rbMod = dev.createShaderModule({
      label: "AiryRainbow WGSL",
      code: AiryRainbowWGSL,
    });
    void dev
      .createRenderPipelineAsync({
        label: "AiryRainbow Pipeline",
        layout: dev.createPipelineLayout({ bindGroupLayouts: [s.rbBGL!] }),
        vertex: { module: rbMod, entryPoint: "vertexMain" },
        fragment: {
          module: rbMod,
          entryPoint: "fragmentMain",
          targets: [{ format: s.format }],
        },
        primitive: { topology: "triangle-list" },
      })
      .then((p) => {
        if (!s.rbPipeline) {
          s.rbPipeline = p;
        }
      })
      .catch(() => {});
  }
  if (hasAsyncCompute && !s.ltClearPipeline) {
    const gridMod = dev.createShaderModule({
      label: "LocalToneGrid WGSL",
      code: ltCode,
    });
    s.ltGridWgslSource = ltCode;
    const gridPl = dev.createPipelineLayout({
      bindGroupLayouts: [s.ltGridBGL!],
    });
    void dev
      .createComputePipelineAsync({
        label: "LocalTone Clear",
        layout: gridPl,
        compute: { module: gridMod, entryPoint: "clearMain" },
      })
      .then((p) => {
        if (!s.ltClearPipeline) {
          s.ltClearPipeline = p;
        }
      })
      .catch(() => {});
    void dev
      .createComputePipelineAsync({
        label: "LocalTone Splat",
        layout: gridPl,
        compute: { module: gridMod, entryPoint: "splatMain" },
      })
      .then((p) => {
        if (!s.ltSplatPipeline) {
          s.ltSplatPipeline = p;
        }
      })
      .catch(() => {});
  }
  if (hasAsyncRender && !s.ltCompPipeline) {
    const compMod = dev.createShaderModule({
      label: "LocalToneComposite WGSL",
      code: LocalToneCompositeWGSL,
    });
    void dev
      .createRenderPipelineAsync({
        label: "LocalTone Composite Pipeline",
        layout: dev.createPipelineLayout({ bindGroupLayouts: [s.ltCompBGL!] }),
        vertex: { module: compMod, entryPoint: "vertexMain" },
        fragment: {
          module: compMod,
          entryPoint: "fragmentMain",
          targets: [{ format: s.format }],
        },
        primitive: { topology: "triangle-list" },
      })
      .then((p) => {
        if (!s.ltCompPipeline) {
          s.ltCompPipeline = p;
        }
      })
      .catch(() => {});
  }
  if (hasAsyncCompute && !s.glBakePipeline) {
    const bMod = dev.createShaderModule({
      label: "GradeLutBake WGSL",
      code: GradeLutBakeWGSL,
    });
    void dev
      .createComputePipelineAsync({
        label: "GradeLutBake Pipeline",
        layout: dev.createPipelineLayout({ bindGroupLayouts: [s.glBakeBGL!] }),
        compute: { module: bMod, entryPoint: "bakeMain" },
      })
      .then((p) => {
        if (!s.glBakePipeline) {
          s.glBakePipeline = p;
        }
      })
      .catch(() => {});
  }
  if (hasAsyncRender && !s.glApplyPipeline) {
    const aMod = dev.createShaderModule({
      label: "GradeLutApply WGSL",
      code: GradeLutApplyWGSL,
    });
    void dev
      .createRenderPipelineAsync({
        label: "GradeLutApply Pipeline",
        layout: dev.createPipelineLayout({ bindGroupLayouts: [s.glApplyBGL!] }),
        vertex: { module: aMod, entryPoint: "vertexMain" },
        fragment: {
          module: aMod,
          entryPoint: "fragmentMain",
          targets: [{ format: s.format }],
        },
        primitive: { topology: "triangle-list" },
      })
      .then((p) => {
        if (!s.glApplyPipeline) {
          s.glApplyPipeline = p;
        }
      })
      .catch(() => {});
  }
  if (hasAsyncRender && !s.lrPipeline) {
    const lrMod = dev.createShaderModule({
      label: "LensRain WGSL",
      code: LensRainWGSL,
    });
    void dev
      .createRenderPipelineAsync({
        label: "LensRain Pipeline",
        layout: dev.createPipelineLayout({ bindGroupLayouts: [s.lrBGL!] }),
        vertex: { module: lrMod, entryPoint: "vertexMain" },
        fragment: {
          module: lrMod,
          entryPoint: "fragmentMain",
          targets: [{ format: s.format }],
        },
        primitive: { topology: "triangle-list" },
      })
      .then((p) => {
        if (!s.lrPipeline) {
          s.lrPipeline = p;
        }
      })
      .catch(() => {});
  }
}
