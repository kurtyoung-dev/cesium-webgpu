/// <reference types="@webgpu/types" />
/**
 * GPU-resident WebGPU renderer for {@link ParticleSystem}.
 *
 * Couples {@link WebGPUParticleComputeDispatcher} (`ParticleSimulate.wgsl`) with
 * an indexed indirect camera-facing billboard draw (`drawIndexedIndirect` reading
 * `[6, aliveCount, 0, 0, 0]` directly from `indirectDrawArgsBuffer`) so particle
 * simulation, compaction, and rasterization run end-to-end on the GPU without
 * per-frame CPU `Particle` or `Billboard` updates.
 *
 * Systems supplying a custom JavaScript `updateCallback` or setting
 * `enableGpuCompute = false` return `false` from {@link updateWebGPUParticleSystem}
 * so {@link ParticleSystem} falls back cleanly to its `BillboardCollection` path.
 *
 * @private
 * @module WebGPUParticleSystemRenderer
 */

import {
  Cartesian3,
  defined,
  JulianDate,
  Math as CesiumMath,
  Matrix4,
} from "@cesium/core";
import Pass from "../Pass.js";
import WebGPUDrawCommand, {
  type WebGPUCommandOwner,
} from "./WebGPUDrawCommand.js";
import { WebGPUParticleComputeDispatcher } from "./WebGPUParticleComputeDispatcher.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import {
  makeBindGroupLayout,
  sampler,
  storageBuffer,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

const RENDER_UBO_FLOATS = 48; // 192 bytes (aligned to 256 for safety)
const RENDER_UBO_BYTES = 256;
const TELEPORT_DISTANCE_SQ = 10000.0 * 10000.0;

interface ParticleBurstLike {
  time: number;
  minimum: number;
  maximum: number;
  _complete?: boolean;
}

interface ParticleSystemLike {
  show: boolean;
  enableGpuCompute?: boolean;
  updateCallback?: unknown;
  loop: boolean;
  image?: unknown;
  _loadedImageElement?: unknown;
  dragCoefficient?: number;
  gravityAccel?: { x: number; y: number; z: number };
  _gpuEmitterDescriptor?: {
    type: number;
    dimensions: { x: number; y: number; z: number };
  };
  modelMatrix: Matrix4;
  emitterModelMatrix: Matrix4;
  _emitter?: { radius?: number } | null;
  _bursts?: ParticleBurstLike[];
  _matrixDirty?: boolean;
  _combinedMatrix: Matrix4;
  _startColor: { red: number; green: number; blue: number; alpha: number };
  _endColor: { red: number; green: number; blue: number; alpha: number };
  _startScale: number;
  _endScale: number;
  _emissionRate: number;
  _minimumSpeed: number;
  _maximumSpeed: number;
  _minimumParticleLife: number;
  _maximumParticleLife: number;
  _minimumImageSize: { x: number; y: number };
  _maximumImageSize: { x: number; y: number };
  _sizeInMeters: boolean;
  _lifetime: number;
  _previousTime?: JulianDate;
  _currentTime: number;
  _carryOver: number;
  _isComplete: boolean;
  _complete: { raiseEvent(sender: unknown): void };
  _webgpuParticleCache?: ParticleSystemWebGPUCache;
  readonly constructor?: { readonly name?: string };
}

interface ParticleSystemContextLike {
  readonly device?: GPUDevice | null;
  readonly uniformState: CesiumUniformState;
  readonly drawingBufferWidth: number;
  readonly drawingBufferHeight: number;
  readonly scenePipelineFormat?: GPUTextureFormat;
  readonly depthFormat?: GPUTextureFormat;
  readonly _msaaSamples?: number;
  readonly _scenePipelineFormatGeneration?: number;
  readonly resourceGeneration?: number;
  readonly webgpuPipelineCache?: WebGPURenderPipelineCache | null;
  readonly webgpuComputePipelineCache?: WebGPUComputePipelineCache | null;
}

interface SharedParticleRenderResources {
  bgl: GPUBindGroupLayout;
  pipelineLayout: GPUPipelineLayout;
  quadVertexBuffer: GPUBuffer;
  quadIndexBuffer: GPUBuffer;
  defaultSpriteTexture: GPUTexture;
  defaultSpriteView: GPUTextureView;
  spriteSampler: GPUSampler;
  shaderModules: Map<boolean, GPUShaderModule>;
}

const _particleRenderDeviceResources = new WeakMap<
  GPUDevice,
  SharedParticleRenderResources
>();

function getSharedParticleRenderResources(
  device: GPUDevice,
): SharedParticleRenderResources {
  let shared = _particleRenderDeviceResources.get(device);
  if (shared) {
    return shared;
  }

  const quadVerts = new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]);
  const quadVertexBuffer = device.createBuffer({
    label: "ParticleSystem_QuadVB",
    size: quadVerts.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(quadVertexBuffer, 0, quadVerts);

  const quadIndices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const quadIndexBuffer = device.createBuffer({
    label: "ParticleSystem_QuadIB",
    size: 16, // 4-byte padded
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(quadIndexBuffer, 0, quadIndices);

  const defaultSpriteTexture = createProceduralDiscTexture(device);
  const defaultSpriteView = defaultSpriteTexture.createView();
  const spriteSampler = device.createSampler({
    label: "ParticleSystem_Sampler",
    magFilter: "linear",
    minFilter: "linear",
  });

  const bgl = makeBindGroupLayout(device, "ParticleSystem_RenderBGL", [
    uniformBuffer(0, Stage.VERTEX_FRAGMENT),
    storageBuffer(1, Stage.VERTEX, { readOnly: true }),
    storageBuffer(2, Stage.VERTEX, { readOnly: true }),
    texture(3, Stage.FRAGMENT),
    sampler(4, Stage.FRAGMENT),
  ]);
  const pipelineLayout = device.createPipelineLayout({
    bindGroupLayouts: [bgl],
  });

  shared = {
    bgl,
    pipelineLayout,
    quadVertexBuffer,
    quadIndexBuffer,
    defaultSpriteTexture,
    defaultSpriteView,
    spriteSampler,
    shaderModules: new Map(),
  };
  _particleRenderDeviceResources.set(device, shared);
  return shared;
}

interface ParticleSystemWebGPUCache {
  device: GPUDevice;
  resourceGeneration: number;
  dispatcher: WebGPUParticleComputeDispatcher;
  quadVertexBuffer: GPUBuffer;
  quadIndexBuffer: GPUBuffer;
  uniformBuffer: GPUBuffer;
  uniformData: Float32Array;
  customSpriteTexture: GPUTexture | null;
  spriteTexture: GPUTexture;
  spriteView: GPUTextureView;
  spriteSampler: GPUSampler;
  uploadedImageSource: unknown;
  bgl: GPUBindGroupLayout;
  pipelineLayout: GPUPipelineLayout;
  bindGroup: GPUBindGroup | null;
  boundParticleBuffer: GPUBuffer | null;
  boundAliveBuffer: GPUBuffer | null;
  shaderModule: GPUShaderModule | null;
  shaderLogDepth: boolean | null;
  pipeline: GPURenderPipeline | null;
  pipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  pipelinePending: boolean;
  pipelineFormatGen: number;
  msaaSamples: number;
  command: WebGPUDrawCommand | null;
  prevCameraPos: { x: number; y: number; z: number } | null;
  frameCounter: number;
}

function buildParticleRenderWGSL(logDepth: boolean): string {
  return `
struct GPUParticle {
  position: vec3<f32>,
  age: f32,
  velocity: vec3<f32>,
  life: f32,
  color: vec4<f32>,
  scaleAndMass: vec4<f32>,
};

struct CameraUniforms {
  mvpRelativeToEye: mat4x4<f32>,
  cameraRight: vec4<f32>,
  cameraUp: vec4<f32>,
  viewportAndScale: vec4<f32>,
  logDepthParams: vec4<f32>,
  previousViewProjection: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(0) @binding(1) var<storage, read> particles: array<GPUParticle>;
@group(0) @binding(2) var<storage, read> aliveIndices: array<u32>;
@group(0) @binding(3) var spriteTex: texture_2d<f32>;
@group(0) @binding(4) var spriteSampler: sampler;

struct VSOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
  @location(2) depthFromNearPlusOne: f32,
};

@vertex
fn vertexMain(
  @location(0) corner: vec2<f32>,
  @builtin(instance_index) instIdx: u32,
) -> VSOut {
  let pIdx = aliveIndices[instIdx];
  let p = particles[pIdx];
  let scale = max(0.0, p.scaleAndMass.x);
  let baseW = camera.viewportAndScale.w * scale;
  let baseH = camera.logDepthParams.z * scale;
  let sizeInMeters = camera.viewportAndScale.z > 0.5;

  var worldOffset = vec3<f32>(0.0);
  if (sizeInMeters) {
    worldOffset =
      camera.cameraRight.xyz * (corner.x * 0.5 * baseW) +
      camera.cameraUp.xyz * (corner.y * 0.5 * baseH);
  }

  let rtePos = p.position + worldOffset;
  var clip = camera.mvpRelativeToEye * vec4<f32>(rtePos, 1.0);

  if (!sizeInMeters) {
    let vp = max(camera.viewportAndScale.xy, vec2<f32>(1.0, 1.0));
    let ndcOffset = vec2<f32>(corner.x * baseW / vp.x, corner.y * baseH / vp.y);
    clip = vec4<f32>(clip.xy + ndcOffset * clip.w, clip.z, clip.w);
  }

  var out: VSOut;
  out.clipPos = clip;
  out.uv = vec2<f32>(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
  out.color = p.color;
  out.depthFromNearPlusOne = clip.w - camera.logDepthParams.x + 1.0;
  return out;
}

${
  logDepth
    ? `
struct FSOut {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

@fragment
fn fragmentMain(in: VSOut) -> FSOut {
  let texel = textureSample(spriteTex, spriteSampler, in.uv);
  let c = texel * in.color;
  if (c.a < 0.004) {
    discard;
  }
  var out: FSOut;
  out.color = vec4<f32>(c.rgb * c.a, c.a);
  let d = max(1.0, in.depthFromNearPlusOne);
  out.depth = clamp(log2(d) * camera.logDepthParams.y, 0.0, 1.0);
  return out;
}
`
    : `
@fragment
fn fragmentMain(in: VSOut) -> @location(0) vec4<f32> {
  let texel = textureSample(spriteTex, spriteSampler, in.uv);
  let c = texel * in.color;
  if (c.a < 0.004) {
    discard;
  }
  return vec4<f32>(c.rgb * c.a, c.a);
}
`
}
`;
}

function createProceduralDiscTexture(device: GPUDevice): GPUTexture {
  const size = 32;
  const pixels = new Uint8Array(size * size * 4);
  const half = (size - 1) * 0.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half;
      const dy = (y - half) / half;
      const rSq = dx * dx + dy * dy;
      const alpha = rSq >= 1.0 ? 0.0 : Math.pow(1.0 - rSq, 1.5);
      const off = (y * size + x) * 4;
      pixels[off] = 255;
      pixels[off + 1] = 255;
      pixels[off + 2] = 255;
      pixels[off + 3] = Math.round(alpha * 255);
    }
  }
  const tex = device.createTexture({
    label: "ParticleSystem_DefaultDisc",
    size: { width: size, height: size, depthOrArrayLayers: 1 },
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: tex },
    pixels,
    { bytesPerRow: size * 4, rowsPerImage: size },
    { width: size, height: size, depthOrArrayLayers: 1 },
  );
  return tex;
}

function isCopyExternalSource(
  img: unknown,
): img is ImageBitmap | HTMLCanvasElement | OffscreenCanvas | HTMLImageElement {
  if (!img || typeof img !== "object") {
    return false;
  }
  const candidate = img as {
    width?: number;
    height?: number;
    complete?: boolean;
    naturalWidth?: number;
  };
  if (typeof candidate.complete === "boolean") {
    return candidate.complete && (candidate.naturalWidth ?? 0) > 0;
  }
  return (candidate.width ?? 0) > 0 && (candidate.height ?? 0) > 0;
}

function maybeUploadSystemImage(
  device: GPUDevice,
  cache: ParticleSystemWebGPUCache,
  image: unknown,
): void {
  if (image === cache.uploadedImageSource || !isCopyExternalSource(image)) {
    return;
  }
  const w =
    (image as { naturalWidth?: number; width?: number }).naturalWidth ??
    (image as { width: number }).width;
  const h =
    (image as { naturalHeight?: number; height?: number }).naturalHeight ??
    (image as { height: number }).height;
  if (
    !(w > 0 && h > 0) ||
    typeof device.queue.copyExternalImageToTexture !== "function"
  ) {
    return;
  }
  try {
    const tex = device.createTexture({
      label: "ParticleSystem_SpriteImage",
      size: { width: w, height: h, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture(
      { source: image },
      { texture: tex },
      { width: w, height: h },
    );
    cache.customSpriteTexture?.destroy();
    cache.customSpriteTexture = tex;
    cache.spriteTexture = tex;
    cache.spriteView = tex.createView();
    cache.uploadedImageSource = image;
    cache.bindGroup = null;
  } catch {
    // Keep default procedural disc texture if cross-origin canvas upload is rejected.
    cache.uploadedImageSource = image;
  }
}

function computeEmitCountAndAdvanceClock(
  system: ParticleSystemLike,
  frameTime: JulianDate,
): { dt: number; emitCount: number; maxParticles: number } {
  let dt = 0.0;
  if (defined(system._previousTime)) {
    dt = JulianDate.secondsDifference(frameTime, system._previousTime!);
    if (dt < 0.0) {
      dt = 0.0;
    }
  }

  let emitCount = 0;
  if (!system._isComplete) {
    const wrappedDt =
      system._lifetime !== Number.MAX_VALUE
        ? CesiumMath.mod(dt, system._lifetime)
        : dt;
    const v = wrappedDt * system._emissionRate;
    emitCount = Math.floor(v);
    system._carryOver += v - emitCount;
    if (system._carryOver > 1.0) {
      emitCount++;
      system._carryOver -= 1.0;
    }

    const bursts = system._bursts;
    if (defined(bursts)) {
      for (let i = 0; i < bursts.length; i++) {
        const burst = bursts[i];
        if (
          defined(burst) &&
          !burst._complete &&
          system._currentTime > burst.time
        ) {
          emitCount += Math.round(
            CesiumMath.randomBetween(burst.minimum, burst.maximum),
          );
          burst._complete = true;
        }
      }
    }
  }

  system._previousTime = JulianDate.clone(frameTime, system._previousTime);
  system._currentTime += dt;

  if (
    system._lifetime !== Number.MAX_VALUE &&
    system._currentTime > system._lifetime
  ) {
    if (system.loop) {
      system._currentTime = CesiumMath.mod(
        system._currentTime,
        system._lifetime,
      );
      if (defined(system._bursts)) {
        for (let i = 0; i < system._bursts.length; i++) {
          system._bursts[i]._complete = false;
        }
      }
    } else if (!system._isComplete) {
      system._isComplete = true;
      system._complete.raiseEvent(system);
    }
  }

  let burstMax = 0;
  if (defined(system._bursts)) {
    for (let i = 0; i < system._bursts.length; i++) {
      burstMax += system._bursts[i].maximum;
    }
  }
  const maxParticles = Math.max(
    64,
    Math.ceil(
      system._emissionRate * Math.max(0.1, system._maximumParticleLife) +
        burstMax,
    ),
  );
  return { dt, emitCount, maxParticles };
}

function ensureParticleCache(
  device: GPUDevice,
  ctx: ParticleSystemContextLike,
  system: ParticleSystemLike,
): ParticleSystemWebGPUCache {
  const gen = ctx.resourceGeneration ?? 0;
  const existing = system._webgpuParticleCache;
  if (
    existing &&
    existing.device === device &&
    existing.resourceGeneration === gen
  ) {
    return existing;
  }
  if (existing) {
    destroyWebGPUParticleSystemResources(system);
  }

  const shared = getSharedParticleRenderResources(device);

  const renderUniformBuffer = device.createBuffer({
    label: "ParticleSystem_RenderUBO",
    size: RENDER_UBO_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const cache: ParticleSystemWebGPUCache = {
    device,
    resourceGeneration: gen,
    dispatcher: new WebGPUParticleComputeDispatcher(device, {
      computePipelineCache: ctx.webgpuComputePipelineCache ?? null,
    }),
    quadVertexBuffer: shared.quadVertexBuffer,
    quadIndexBuffer: shared.quadIndexBuffer,
    uniformBuffer: renderUniformBuffer,
    uniformData: new Float32Array(RENDER_UBO_FLOATS),
    customSpriteTexture: null,
    spriteTexture: shared.defaultSpriteTexture,
    spriteView: shared.defaultSpriteView,
    spriteSampler: shared.spriteSampler,
    uploadedImageSource: undefined,
    bgl: shared.bgl,
    pipelineLayout: shared.pipelineLayout,
    bindGroup: null,
    boundParticleBuffer: null,
    boundAliveBuffer: null,
    shaderModule: null,
    shaderLogDepth: null,
    pipeline: null,
    pipelineDescriptor: null,
    pipelinePending: false,
    pipelineFormatGen: -1,
    msaaSamples: -1,
    command: null,
    prevCameraPos: null,
    frameCounter: 0,
  };
  system._webgpuParticleCache = cache;
  return cache;
}

const scratchOriginWorld = new Cartesian3();
const scratchViewNoTrans = new Matrix4();
const scratchVPRte = new Matrix4();

export function updateWebGPUParticleSystem(
  system: ParticleSystemLike,
  frameState: CesiumFrameState,
): boolean {
  if (
    !system.show ||
    system.enableGpuCompute === false ||
    defined(system.updateCallback)
  ) {
    return false;
  }
  const ctx = frameState.context as unknown as ParticleSystemContextLike;
  const device = ctx?.device;
  if (!device) {
    return false;
  }

  const cache = ensureParticleCache(device, ctx, system);
  maybeUploadSystemImage(
    device,
    cache,
    system._loadedImageElement ?? system.image,
  );

  if (system._matrixDirty) {
    system._combinedMatrix = Matrix4.multiply(
      system.modelMatrix,
      system.emitterModelMatrix,
      system._combinedMatrix,
    );
    system._matrixDirty = false;
  }
  Matrix4.getTranslation(system._combinedMatrix, scratchOriginWorld);
  const cm = m4Values(system._combinedMatrix);
  const emitterBasis = [
    cm[0],
    cm[1],
    cm[2],
    cm[4],
    cm[5],
    cm[6],
    cm[8],
    cm[9],
    cm[10],
  ];
  const emitterDesc = system._gpuEmitterDescriptor;

  const us = ctx.uniformState;
  const camPos = us.cameraPosition;
  const emitterOriginRTE = {
    x: scratchOriginWorld.x - camPos.x,
    y: scratchOriginWorld.y - camPos.y,
    z: scratchOriginWorld.z - camPos.z,
  };

  let camDx = 0;
  let camDy = 0;
  let camDz = 0;
  if (cache.prevCameraPos) {
    camDx = camPos.x - cache.prevCameraPos.x;
    camDy = camPos.y - cache.prevCameraPos.y;
    camDz = camPos.z - cache.prevCameraPos.z;
    if (camDx * camDx + camDy * camDy + camDz * camDz > TELEPORT_DISTANCE_SQ) {
      camDx = 0;
      camDy = 0;
      camDz = 0;
    }
  }
  cache.prevCameraPos = { x: camPos.x, y: camPos.y, z: camPos.z };

  const frameTime = (frameState.time ??
    JulianDate.now()) as unknown as JulianDate;
  const { dt, emitCount, maxParticles } = computeEmitCountAndAdvanceClock(
    system,
    frameTime,
  );

  const frameEncoder = getAvailableFrameCommandEncoder(ctx);
  const encoder =
    frameEncoder ??
    device.createCommandEncoder({ label: "ParticleSystem_Step" });

  const buffers = cache.dispatcher.dispatchStep(encoder, maxParticles, {
    emitterOriginRTE,
    cameraDelta: { x: camDx, y: camDy, z: camDz },
    deltaTime: dt,
    dragCoefficient: system.dragCoefficient ?? 0.0,
    gravityAccel: system.gravityAccel ?? { x: 0, y: 0, z: 0 },
    emitCount,
    startColor: system._startColor,
    endColor: system._endColor,
    minLife: system._minimumParticleLife,
    maxLife: system._maximumParticleLife,
    minSpeed: system._minimumSpeed,
    maxSpeed: system._maximumSpeed,
    startScale: system._startScale,
    endScale: system._endScale,
    emitterRadius: system._emitter?.radius ?? 0.5,
    emitterType: emitterDesc?.type ?? 1,
    emitterBasis,
    emitterDimensions: emitterDesc?.dimensions ?? {
      x: system._emitter?.radius ?? 0.5,
      y: system._emitter?.radius ?? 0.5,
      z: 0.0,
    },
    randomSeed: ((cache.frameCounter++ % 4096) + 1) / 4096,
  });

  if (!frameEncoder) {
    device.queue.submit([encoder.finish()]);
  }
  if (!buffers) {
    return true;
  }

  const logDepth = isWebGPULogDepthActive(frameState.context, frameState);
  const sceneFormat = ctx.scenePipelineFormat ?? "rgba16float";
  const formatGen = ctx._scenePipelineFormatGeneration ?? 0;
  const msaa = ctx._msaaSamples ?? 1;

  if (
    !cache.shaderModule ||
    cache.shaderLogDepth !== logDepth ||
    cache.pipelineFormatGen !== formatGen ||
    cache.msaaSamples !== msaa
  ) {
    const shared = getSharedParticleRenderResources(device);
    let shaderModule = shared.shaderModules.get(logDepth);
    if (!shaderModule) {
      shaderModule = device.createShaderModule({
        label: `ParticleSystem_RenderShader_ld${logDepth ? 1 : 0}`,
        code: buildParticleRenderWGSL(logDepth),
      });
      shared.shaderModules.set(logDepth, shaderModule);
    }
    cache.shaderModule = shaderModule;
    cache.shaderLogDepth = logDepth;
    cache.pipelineFormatGen = formatGen;
    cache.msaaSamples = msaa;
    cache.pipeline = null;
    cache.pipelinePending = false;
    cache.command = null;
    cache.pipelineDescriptor = {
      name: `ParticleSystem_Render [fmt=${sceneFormat},msaa=${msaa},ld=${logDepth ? 1 : 0}]`,
      layout: cache.pipelineLayout,
      vertex: {
        module: cache.shaderModule,
        entryPoint: "vertexMain",
        buffers: [
          {
            arrayStride: 8,
            stepMode: "vertex",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
          },
        ],
      },
      fragment: {
        module: cache.shaderModule,
        entryPoint: "fragmentMain",
        targets: makeSceneFBTargets(sceneFormat, {
          translucent: true,
          blend: {
            color: {
              srcFactor: "one",
              dstFactor: "one-minus-src-alpha",
              operation: "add",
            },
            alpha: {
              srcFactor: "one",
              dstFactor: "one-minus-src-alpha",
              operation: "add",
            },
          },
        }),
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: ctx.depthFormat ?? "depth24plus-stencil8",
        depthWriteEnabled: false,
        depthCompare: "less-equal",
      },
      multisample: msaa > 1 ? { count: msaa } : undefined,
    };
  }

  if (!cache.pipeline && cache.pipelineDescriptor) {
    const desc = cache.pipelineDescriptor;
    const pCache = ctx.webgpuPipelineCache;
    if (pCache) {
      const sync = pCache.getPipelineSync(desc);
      if (sync) {
        cache.pipeline = sync;
      } else if (!cache.pipelinePending) {
        cache.pipelinePending = true;
        pCache
          .getPipeline(desc)
          .then((p) => {
            cache.pipeline = p;
            cache.pipelinePending = false;
          })
          .catch(() => {
            cache.pipelinePending = false;
          });
      }
    } else {
      cache.pipeline = device.createRenderPipeline({
        label: desc.name,
        layout: desc.layout ?? "auto",
        vertex: desc.vertex,
        fragment: desc.fragment,
        primitive: desc.primitive,
        depthStencil: resolveSceneDepthStencil(device, desc.depthStencil),
        multisample: desc.multisample,
      });
    }
  }

  if (!cache.pipeline) {
    return true;
  }

  if (
    !cache.bindGroup ||
    cache.boundParticleBuffer !== buffers.particleBuffer ||
    cache.boundAliveBuffer !== buffers.aliveIndicesBuffer
  ) {
    cache.bindGroup = device.createBindGroup({
      label: "ParticleSystem_RenderBG",
      layout: cache.bgl,
      entries: [
        { binding: 0, resource: { buffer: cache.uniformBuffer } },
        { binding: 1, resource: { buffer: buffers.particleBuffer } },
        { binding: 2, resource: { buffer: buffers.aliveIndicesBuffer } },
        { binding: 3, resource: cache.spriteView },
        { binding: 4, resource: cache.spriteSampler },
      ],
    });
    cache.boundParticleBuffer = buffers.particleBuffer;
    cache.boundAliveBuffer = buffers.aliveIndicesBuffer;
    cache.command = null;
  }

  Matrix4.clone(us.view as unknown as Matrix4, scratchViewNoTrans);
  scratchViewNoTrans[12] = 0.0;
  scratchViewNoTrans[13] = 0.0;
  scratchViewNoTrans[14] = 0.0;
  Matrix4.multiply(
    us.projection as unknown as Matrix4,
    scratchViewNoTrans,
    scratchVPRte,
  );
  const vpVals = m4Values(scratchVPRte);
  const viewVals = m4Values(us.view);
  const uData = cache.uniformData;
  for (let i = 0; i < 16; i++) {
    uData[i] = vpVals[i];
  }
  // Camera right (row 0 of view matrix) and camera up (row 1 of view matrix) in world space.
  uData[16] = viewVals[0];
  uData[17] = viewVals[4];
  uData[18] = viewVals[8];
  uData[19] = 0.0;
  uData[20] = viewVals[1];
  uData[21] = viewVals[5];
  uData[22] = viewVals[9];
  uData[23] = 0.0;

  const avgW = 0.5 * (system._minimumImageSize.x + system._maximumImageSize.x);
  const avgH = 0.5 * (system._minimumImageSize.y + system._maximumImageSize.y);
  uData[24] = Math.max(1, ctx.drawingBufferWidth || 1);
  uData[25] = Math.max(1, ctx.drawingBufferHeight || 1);
  uData[26] = system._sizeInMeters ? 1.0 : 0.0;
  uData[27] = Math.max(1.0, avgW);

  const lds = us as unknown as {
    currentFrustum?: { x: number; y: number };
    oneOverLog2FarDepthFromNearPlusOne?: number;
  };
  uData[28] = lds.currentFrustum?.x ?? 0.1;
  uData[29] = lds.oneOverLog2FarDepthFromNearPlusOne ?? 0.0;
  uData[30] = Math.max(1.0, avgH);
  uData[31] = cache.uploadedImageSource !== undefined ? 1.0 : 0.0;

  const prevVP = (us as unknown as { previousViewProjection?: Matrix4 })
    .previousViewProjection;
  if (prevVP) {
    const pv = m4Values(prevVP);
    for (let i = 0; i < 16; i++) {
      uData[32 + i] = pv[i];
    }
  } else {
    uData.fill(0, 32, 48);
    uData[32] = 1.0;
    uData[37] = 1.0;
    uData[42] = 1.0;
    uData[47] = 1.0;
  }
  device.queue.writeBuffer(cache.uniformBuffer, 0, uData);

  if (!cache.command) {
    cache.command = new WebGPUDrawCommand({
      pipeline: cache.pipeline,
      bindGroups: [cache.bindGroup],
      vertexBuffers: [cache.quadVertexBuffer],
      indexBuffer: cache.quadIndexBuffer,
      indexFormat: "uint16",
      drawIndirectBuffer: buffers.indirectDrawArgsBuffer,
      drawIndirectOffset: 0,
      pass: Pass.TRANSLUCENT,
      cull: false,
      owner: system as unknown as WebGPUCommandOwner,
    });
  } else {
    cache.command.pipeline = cache.pipeline;
    cache.command.bindGroups[0] = cache.bindGroup;
    cache.command.drawIndirectBuffer = buffers.indirectDrawArgsBuffer;
  }

  frameState.commandList.push(cache.command as unknown as CesiumAnyDrawCommand);
  return true;
}

export function getWebGPUParticleSystemStatistics(system: ParticleSystemLike): {
  initialized: boolean;
  useSubgroups: boolean;
  maxParticles: number;
  stepsDispatched: number;
} | null {
  const cache = system?._webgpuParticleCache;
  return cache ? cache.dispatcher.getStatistics() : null;
}

export function destroyWebGPUParticleSystemResources(
  system: ParticleSystemLike,
): void {
  const cache = system?._webgpuParticleCache;
  if (!cache) {
    return;
  }
  system._webgpuParticleCache = undefined;
  cache.dispatcher.destroy();
  cache.uniformBuffer.destroy();
  cache.customSpriteTexture?.destroy();
}

export default {
  updateWebGPUParticleSystem,
  getWebGPUParticleSystemStatistics,
  destroyWebGPUParticleSystemResources,
};
