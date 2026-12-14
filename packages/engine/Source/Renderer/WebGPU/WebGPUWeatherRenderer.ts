/// <reference types="@webgpu/types" />
/**
 * WebGPU Weather Particle Renderer
 *
 * GPU-driven weather particle system using compute shaders for simulation
 * and instanced rendering for display. Supports rain, snow, fog, and hail.
 *
 * Activated via `scene.weather.enabled = true`.
 *
 * Configuration on scene.weather:
 *   - enabled: boolean (default false)
 *   - type: 'rain' | 'snow' | 'fog' | 'hail' (default 'rain')
 *   - intensity: number 0-1 (default 0.5)
 *   - windSpeed: number m/s (default 5.0)
 *   - windDirection: Cartesian3 (default {x: 1, y: 0, z: 0})
 *   - maxParticles: number (default 50000)
 *   - particleLifetime: number seconds (default 5.0)
 *   - particleSize: number (default 1.0)
 *   - turbulence: number 0-1 (default 0.3)
 *   - spawnRadius: number meters (default 500)
 *
 * @private
 */
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import {
  packWeatherFrame,
  weatherCameraPosition,
  type WeatherFrameState,
} from "./WebGPUWeatherFrame.js";
import { resolveStormCoupledWeatherConfig } from "./WebGPUOceanWeatherCoupling.js";
import {
  getAvailableFrameCommandEncoder,
  type WebGPUFrameCommandEncoderContext,
} from "./WebGPUFrameCommandEncoder.js";
import {
  getWeatherComputeShaderModule,
  initializeWeatherRenderPipeline,
  tryResolveWeatherRenderPipeline,
  weatherLayout,
} from "./WebGPUWeatherRendererPipelineHelpers.js";

const WEATHER_TYPES = { rain: 0, snow: 1, fog: 2, hail: 3 } as const;

function resolveWeatherTypeId(rawType: string | number | undefined): number {
  if (typeof rawType === "number" && Number.isFinite(rawType)) {
    const idx = rawType | 0;
    return idx >= 0 && idx <= 3 ? idx : 0;
  }
  if (typeof rawType === "string") {
    const key = rawType.trim().toLowerCase() as keyof typeof WEATHER_TYPES;
    return WEATHER_TYPES[key] ?? 0;
  }
  return 0;
}

const weatherTypeId = resolveWeatherTypeId;

// The storm rain look (thin wind-slanted streaks, distant virga) is drawn only
// when the weather config sets `stormLook: true`.
function weatherStormLook(config: object): boolean {
  return (config as { readonly stormLook?: unknown }).stormLook === true;
}
const PARTICLE_SIZE_BYTES = 32; // 8 floats per particle
const WEATHER_PARAMS_FLOATS = 28; // matches WeatherParams struct
const WEATHER_PARAMS_BYTES = WEATHER_PARAMS_FLOATS * 4;
// Render-pass `CameraUniforms` appends the 64-byte `previousViewProjection`
// matrix for TAA and motion-vector reprojection.
const RENDER_UNIFORM_SIZE = 192;

interface WeatherRecording {
  encoder?: GPUCommandEncoder;
  encoded: boolean;
  settle?: (submitted: boolean) => void;
}

export interface WeatherCache {
  device: GPUDevice | null;
  updatePipeline: GPUComputePipeline | null;
  particleBuffer: GPUBuffer | null;
  uniformBuffer: GPUBuffer | null;
  bindGroupLayout: GPUBindGroupLayout | null;
  bindGroup: GPUBindGroup | null;
  uniformData: Float32Array;
  maxParticles: number;
  initialized: boolean;
  frame: WeatherFrameState;
  pendingFrame: WeatherFrameState;
  recording?: WeatherRecording;
  readyToDraw: boolean;
  // Render pass resources
  renderPipeline: GPURenderPipeline | null;
  renderBindGroupLayout: GPUBindGroupLayout | null;
  renderBindGroup: GPUBindGroup | null;
  renderBindGroupParticleBuffer: GPUBuffer | null;
  renderBindGroupDepthView: GPUTextureView | null;
  fallbackDepthTexture: GPUTexture | null;
  fallbackDepthView: GPUTextureView | null;
  renderUniformBuffer: GPUBuffer | null;
  renderUniformData: Float32Array;
  renderInitialized: boolean;
  // The render pipeline arrives asynchronously from
  // `WebGPURenderPipelineCache.getPipeline`. Retain its descriptor so every
  // resolution attempt uses the same key.
  renderPipelineRequestPending: boolean;
  renderPipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  // Latest `[0, 1]` snow-cover scalar from `updateSnowAccumulation`, exposed
  // through `getWeatherSnowCover` and consumed by `GlobeTerrain.wgsl` when
  // `GLOBE_SURFACE_WEATHERING` is active.
  snowCover: number;
}

const weatherViews = new WeakMap<
  CesiumGraphicsContext,
  Map<object, WeatherCache>
>();

function ensureWeatherCache(
  context: CesiumGraphicsContext,
  owner: object,
): WeatherCache {
  let views = weatherViews.get(context);
  if (!views) {
    views = new Map();
    weatherViews.set(context, views);
  }
  let cache = views.get(owner);
  if (!cache) {
    cache = {
      updatePipeline: null,
      particleBuffer: null,
      uniformBuffer: null,
      bindGroupLayout: null,
      bindGroup: null,
      uniformData: new Float32Array(WEATHER_PARAMS_FLOATS),
      maxParticles: 0,
      initialized: false,
      device: null,
      frame: { relativeSeconds: 0 },
      readyToDraw: false,
      pendingFrame: { relativeSeconds: 0 },
      renderPipeline: null,
      renderBindGroupLayout: null,
      renderBindGroup: null,
      renderBindGroupParticleBuffer: null,
      renderBindGroupDepthView: null,
      fallbackDepthTexture: null,
      fallbackDepthView: null,
      renderUniformBuffer: null,
      renderUniformData: new Float32Array(RENDER_UNIFORM_SIZE / 4),
      renderInitialized: false,
      renderPipelineRequestPending: false,
      renderPipelineDescriptor: null,
      snowCover: 0,
    };
    views.set(owner, cache);
  }
  context._weatherCache = cache;
  return cache;
}

function retireWeatherBuffer(
  context: CesiumGraphicsContext,
  buffer: GPUBuffer | null,
): void {
  if (buffer) {
    if (context.scheduleCloudResourceDestroy) {
      context.scheduleCloudResourceDestroy(buffer, () => {});
    } else {
      buffer.destroy();
    }
  }
}

function initializeWeatherPipelines(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: WeatherCache,
  maxParticles: number,
  computePipelineCache: WebGPUComputePipelineCache | null,
): void {
  if (cache.initialized && cache.maxParticles === maxParticles) {
    return;
  }
  retireWeatherBuffer(context, cache.particleBuffer);
  retireWeatherBuffer(context, cache.uniformBuffer);

  const shaderModule = getWeatherComputeShaderModule(device);

  const layout = weatherLayout(device, false);
  cache.bindGroupLayout = layout.bindings;
  const pipelineLayout = layout.pipeline;

  // Prefer the central compute cache so contexts sharing a device, shader,
  // and layout reuse the pipelines. Its synchronous path keeps the
  // feature renderer's update contract synchronous.
  if (computePipelineCache) {
    cache.updatePipeline = computePipelineCache.getOrCreateSync({
      name: "Weather update particles",
      layout: pipelineLayout,
      compute: { module: shaderModule, entryPoint: "updateParticles" },
    });
  } else {
    // Direct creation is the defensive fallback when no central cache exists.
    cache.updatePipeline = device.createComputePipeline({
      label: "Weather update particles",
      layout: pipelineLayout,
      compute: { module: shaderModule, entryPoint: "updateParticles" },
    });
  }

  // Create particle storage buffer (zero-initialized = all dead)
  // STORAGE for compute, VERTEX for render pass readback
  cache.particleBuffer = device.createBuffer({
    label: "Weather particles",
    size: maxParticles * PARTICLE_SIZE_BYTES,
    usage:
      GPUBufferUsage.STORAGE |
      GPUBufferUsage.COPY_DST |
      GPUBufferUsage.COPY_SRC |
      GPUBufferUsage.VERTEX,
  });

  cache.uniformBuffer = device.createBuffer({
    label: "Weather params UB",
    size: Math.max(WEATHER_PARAMS_BYTES, 256),
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  cache.bindGroup = device.createBindGroup({
    layout: cache.bindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: cache.particleBuffer } },
      { binding: 1, resource: { buffer: cache.uniformBuffer } },
    ],
  });

  cache.device = device;
  cache.maxParticles = maxParticles;
  cache.initialized = true;
}

/**
 * Execute the weather particle simulation (compute passes).
 * Should be called once per frame when weather is enabled.
 */
export function updateWeatherParticles(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  weatherConfig: CesiumWeatherConfig,
): void {
  const device = context._device;
  if (!weatherConfig?.enabled) {
    suspendWeatherView(context, weatherConfig?.view ?? context);
    return;
  }
  if (!device) {
    return;
  }

  const owner = weatherConfig.view ?? context;
  const maxParticles = weatherConfig.maxParticles ?? 50000;
  // Joining a foreign encoder without its exact disposition makes a held clock
  // unable to retry an abandoned dispatch. Standalone callers submit privately.
  const frameEncoder = context.enqueueAfterCommandEncoderSubmit
    ? getAvailableFrameCommandEncoder(context)
    : null;
  let cache = ensureWeatherCache(context, owner);
  if (cache.device && cache.device !== device) {
    releaseWeatherView(context, owner);
    cache = ensureWeatherCache(context, owner);
  }
  if (cache.recording) {
    if (
      cache.recording.encoder === frameEncoder &&
      cache.pendingFrame.lastTick !== undefined
    ) {
      return;
    }
    // Overlapping segments must not overwrite uniform or particle storage
    // still referenced by an encoder that can submit out of order.
    releaseWeatherView(context, owner);
    cache = ensureWeatherCache(context, owner);
  }
  cache.snowCover = weatherConfig.snowCover ?? 0;
  // A closed encoder or rejected submission must leave the same clock tick
  // and camera delta available on retry. Reuse the two records per View.
  const previous = cache.frame;
  const pending = cache.pendingFrame;
  const position = pending.previousPosition;
  Object.assign(pending, previous);
  if (previous.previousPosition) {
    pending.previousPosition = Object.assign(
      position ?? { x: 0, y: 0, z: 0 },
      previous.previousPosition,
    );
  } else {
    pending.previousPosition = undefined;
    pending.lastTick = undefined;
    pending.dated = undefined;
  }
  if (!cache.initialized || cache.maxParticles !== maxParticles) {
    pending.lastTick = undefined;
  }
  const effectiveWeatherConfig = resolveStormCoupledWeatherConfig(
    context,
    frameState,
    weatherConfig,
  );
  const data = cache.uniformData;
  cache.readyToDraw = false;
  if (!packWeatherFrame(pending, frameState, effectiveWeatherConfig, data)) {
    previous.relativeSeconds = pending.relativeSeconds;
    cache.readyToDraw = previous.lastTick !== undefined;
    return;
  }
  if (cache.maxParticles !== maxParticles) {
    // Replacing the storage also invalidates its committed particle state.
    previous.lastTick = undefined;
  }
  initializeWeatherPipelines(
    context,
    device,
    cache,
    maxParticles,
    context.webgpuComputePipelineCache ?? null,
  );

  const spawnRadius = weatherConfig.spawnRadius ?? 500;
  const rawCloudBase = (weatherConfig as { readonly cloudBaseMeters?: unknown })
    .cloudBaseMeters;
  const hasCloudBaseCeiling =
    typeof rawCloudBase === "number" && Number.isFinite(rawCloudBase);
  const camGroundRefAltitude = (weatherConfig.groundAltitude ?? 0) - data[20];
  const ceilingClearance = hasCloudBaseCeiling
    ? rawCloudBase - camGroundRefAltitude
    : spawnRadius * 0.5;
  const spawnHalfHeight = hasCloudBaseCeiling
    ? Math.max(1.0, Math.min(spawnRadius * 0.5, ceilingClearance))
    : spawnRadius * 0.5;
  const ceilingIntensityGate =
    hasCloudBaseCeiling && ceilingClearance <= 1.0 ? 0.0 : 1.0;
  data[12] = spawnRadius;
  data[13] = spawnHalfHeight;
  data[14] = spawnRadius;
  data[15] = maxParticles;
  const typeId = weatherTypeId(weatherConfig.type);
  // A fractional half on rain selects the storm rain look in the compute pass.
  data[16] =
    typeId + (typeId === 0 && weatherStormLook(weatherConfig) ? 0.5 : 0);
  data[17] = pending.intensity! * ceilingIntensityGate;
  data[18] = weatherConfig.particleLifetime ?? 5.0;
  data[19] = weatherConfig.particleSize ?? 1.0;

  data[21] = weatherConfig.turbulence ?? 0.3;
  data[22] = spawnRadius * 2.0;

  // One workgroup per 256 independent particle slots.
  const workgroups = Math.ceil(maxParticles / 256);
  const encoder =
    frameEncoder ?? device.createCommandEncoder({ label: "Weather compute" });

  let recording: WeatherRecording | undefined;
  if (frameEncoder) {
    recording = observeWeatherEncoder(context, cache, frameEncoder);
    if (!recording) {
      return;
    }
  }
  try {
    device.queue.writeBuffer(cache.uniformBuffer!, 0, data);
    const updatePass = encoder.beginComputePass();
    updatePass.setPipeline(cache.updatePipeline!);
    updatePass.setBindGroup(0, cache.bindGroup!);
    updatePass.dispatchWorkgroups(workgroups);
    updatePass.end();
    if (recording) {
      recording.encoded = true;
      cache.readyToDraw = cache.recording === recording;
    } else {
      device.queue.submit([encoder.finish()]);
      cache.frame = pending;
      cache.pendingFrame = previous;
      cache.readyToDraw = true;
    }
  } catch (error) {
    if (recording && cache.recording === recording) {
      cache.recording = undefined;
      recording.settle = undefined;
    }
    throw error;
  }
}

function weatherDispositionCallback(
  ticket: WeatherRecording,
): (submitted: boolean) => void {
  return (submitted) => {
    const settle = ticket.settle;
    ticket.encoder = undefined;
    ticket.settle = undefined;
    settle?.(submitted);
  };
}

// The callback holds only this ticket. Release can replace its settlement
// action with retirement of the native buffers without retaining the View.
function observeWeatherEncoder(
  context: CesiumGraphicsContext,
  cache: WeatherCache,
  encoder: GPUCommandEncoder,
): WeatherRecording | undefined {
  const ticket: WeatherRecording = { encoder, encoded: false };
  ticket.settle = (submitted) => {
    if (cache.recording === ticket) {
      cache.recording = undefined;
      cache.readyToDraw = submitted && ticket.encoded;
      if (cache.readyToDraw) {
        const previous = cache.frame;
        cache.frame = cache.pendingFrame;
        cache.pendingFrame = previous;
      }
    }
  };
  cache.recording = ticket;
  let accepted = false;
  try {
    accepted = context.enqueueAfterCommandEncoderSubmit!(
      encoder,
      weatherDispositionCallback(ticket),
    );
  } finally {
    if (!accepted && cache.recording === ticket) {
      cache.recording = undefined;
      ticket.settle = undefined;
    }
  }
  return accepted && cache.recording === ticket ? ticket : undefined;
}

/**
 * Get the particle storage buffer for rendering.
 * The render pass reads this buffer to draw particles as camera-facing quads.
 */
export function getWeatherParticleBuffer(
  context: CesiumGraphicsContext,
): GPUBuffer | null {
  const cache = context._weatherCache;
  return cache?.particleBuffer ?? null;
}

export function getWeatherMaxParticles(context: CesiumGraphicsContext): number {
  const cache = context._weatherCache;
  return cache?.maxParticles ?? 0;
}

/**
 * Return the data-driven ground snow-cover scalar in `[0, 1]`, or zero when
 * snow accumulation is inactive. No terrain shader currently consumes this
 * value, so it does not change ground albedo.
 */
export function getWeatherSnowCover(context: CesiumGraphicsContext): number {
  const cache = context._weatherCache;
  return cache?.snowCover ?? 0;
}

export function renderWeatherParticles(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  weatherConfig: CesiumWeatherConfig,
  renderPassEncoder: GPURenderPassEncoder,
  outputFormat?: GPUTextureFormat,
): boolean {
  const device: GPUDevice | undefined = context._device;
  const cache = weatherViews.get(context)?.get(weatherConfig?.view ?? context);
  if (!device || !cache?.initialized || !cache.particleBuffer) {
    return false;
  }
  const position = weatherCameraPosition(frameState);
  const recording = cache.recording;
  const frameContext = context as WebGPUFrameCommandEncoderContext;
  const currentEncoder =
    frameContext.currentCommandEncoder ?? frameContext._currentCommandEncoder;
  const visible = recording
    ? recording.encoded && recording.encoder === currentEncoder
      ? cache.pendingFrame
      : undefined
    : cache.frame;
  const expected = visible?.previousPosition;
  if (
    !cache.readyToDraw ||
    !weatherConfig?.enabled ||
    !position ||
    !expected ||
    visible?.lastTick === undefined ||
    position.x !== expected.x ||
    position.y !== expected.y ||
    position.z !== expected.z
  ) {
    return false;
  }

  const format: GPUTextureFormat =
    outputFormat ??
    context.presentationFormat ??
    (context as unknown as { scenePipelineFormat?: GPUTextureFormat })
      .scenePipelineFormat ??
    "bgra8unorm";
  const depthFormat: GPUTextureFormat =
    context.depthFormat ?? "depth24plus-stencil8";
  const sceneGen =
    (context as unknown as { _scenePipelineFormatGeneration?: number })
      ._scenePipelineFormatGeneration ?? 0;
  if (
    cache.renderPipeline &&
    (cache as unknown as { _pipelineFormatGeneration?: number })
      ._pipelineFormatGeneration !== sceneGen
  ) {
    cache.renderPipeline = undefined;
    (
      cache as unknown as { _pipelineFormatGeneration?: number }
    )._pipelineFormatGeneration = sceneGen;
  }

  initializeWeatherRenderPipeline(
    device,
    cache,
    format,
    depthFormat,
    RENDER_UNIFORM_SIZE,
  );
  if (!cache.renderUniformBuffer) {
    return false;
  }

  // Resolve through the central render-pipeline cache. Skip frames while an
  // asynchronous request is pending rather than enqueueing a null pipeline.
  if (!cache.renderPipeline) {
    const ctxAny = context as unknown as {
      webgpuPipelineCache?: WebGPURenderPipelineCache | null;
    };
    if (
      !tryResolveWeatherRenderPipeline(
        device,
        ctxAny.webgpuPipelineCache ?? null,
        cache,
      )
    ) {
      return false;
    }
  }

  // Pack render uniforms: CameraUniforms struct
  const data = cache.renderUniformData;
  const cam = frameState.camera;
  const uniformState = context.uniformState;

  // mvpRelativeToEye (mat4x4) — 16 floats.
  // Particles use world axes and camera-relative positions. The last drawn
  // primitive may leave its model transform in UniformState.
  const mvpRte =
    uniformState?.viewProjectionRelativeToEye ??
    uniformState?.modelViewProjectionRelativeToEye;
  if (!mvpRte) {
    return false;
  }
  for (let i = 0; i < 16; i++) {
    data[i] = mvpRte[i];
  }

  // Resolve scene depth view and occlusion encoding mode (`0` = disabled,
  // `1` = log-depth, `2` = Reverse-Z, `3` = Forward-Z hyperbolic).
  const ctxWithDepth = context as unknown as {
    _depthStencilView?: GPUTextureView | null;
    _depthTextureView?: GPUTextureView | null;
    _reverseZ?: boolean;
    _logDepthWriteEnabled?: boolean;
  };
  const sceneDepthView =
    ctxWithDepth._depthStencilView &&
    ctxWithDepth._depthStencilView !== ctxWithDepth._depthTextureView
      ? ctxWithDepth._depthStencilView
      : null;
  let depthMode = 0.0;
  let logNear = 0.1;
  let logFar = 1.0e8;
  if (sceneDepthView) {
    const logActive =
      isWebGPULogDepthActive(
        ctxWithDepth,
        frameState as unknown as { useLogDepth?: boolean },
      ) === true;
    const encNF = (
      uniformState as unknown as { _logDepthEncodeNearFar?: ArrayLike<number> }
    )?._logDepthEncodeNearFar;
    const armLog = logActive && !!encNF && encNF[1] > encNF[0];
    if (armLog) {
      depthMode = 1.0;
      logNear = encNF![0];
      logFar = encNF![1];
    } else if (
      ctxWithDepth._reverseZ === true ||
      isDeviceReverseZ(device) === true
    ) {
      depthMode = 2.0;
    } else {
      depthMode = 3.0;
    }
  }

  // cameraRight (vec3) + depthMode (f32)
  const right = cam?.rightWC;
  data[16] = right?.x ?? 1;
  data[17] = right?.y ?? 0;
  data[18] = right?.z ?? 0;
  data[19] = depthMode;

  // cameraUp (vec3 + pad)
  const up = cam?.upWC;
  data[20] = up?.x ?? 0;
  data[21] = up?.y ?? 1;
  data[22] = up?.z ?? 0;
  data[23] = weatherStormLook(weatherConfig) ? 1 : 0;

  // depthNearFar (vec3) + maxLifetime (f32)
  data[24] = logNear;
  data[25] = logFar;
  data[26] = 0;
  data[27] = weatherConfig.particleLifetime ?? 5.0;

  // viewportSize (vec2) + weatherType (u32) + particleAlpha
  const canvas = context.canvas;
  data[28] = canvas?.width ?? 1920;
  data[29] = canvas?.height ?? 1080;
  const typeId = resolveWeatherTypeId(weatherConfig.type);
  const u32View = new Uint32Array(data.buffer, 30 * 4, 1);
  u32View[0] = typeId;
  data[31] = weatherConfig.intensity ?? 0.5;

  // Slots 32 through 47 hold `previousViewProjection` for TAA and
  // motion-vector reprojection.
  const prevVP = uniformState?.previousViewProjection;
  if (prevVP) {
    for (let i = 0; i < 16; i++) {
      data[32 + i] = prevVP[i];
    }
  } else {
    data[32] = 1;
    data[33] = 0;
    data[34] = 0;
    data[35] = 0;
    data[36] = 0;
    data[37] = 1;
    data[38] = 0;
    data[39] = 0;
    data[40] = 0;
    data[41] = 0;
    data[42] = 1;
    data[43] = 0;
    data[44] = 0;
    data[45] = 0;
    data[46] = 0;
    data[47] = 1;
  }

  device.queue.writeBuffer(cache.renderUniformBuffer, 0, data);

  const boundDepthView = sceneDepthView ?? cache.fallbackDepthView!;
  if (
    !cache.renderBindGroup ||
    cache.renderBindGroupParticleBuffer !== cache.particleBuffer ||
    cache.renderBindGroupDepthView !== boundDepthView
  ) {
    cache.renderBindGroup = device.createBindGroup({
      layout: cache.renderBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: cache.particleBuffer } },
        { binding: 1, resource: { buffer: cache.renderUniformBuffer } },
        { binding: 2, resource: boundDepthView },
      ],
    });
    cache.renderBindGroupParticleBuffer = cache.particleBuffer;
    cache.renderBindGroupDepthView = boundDepthView;
  }

  // Draw: 6 vertices per quad, instanced by particle count
  renderPassEncoder.setPipeline(cache.renderPipeline);
  renderPassEncoder.setBindGroup(0, cache.renderBindGroup);
  renderPassEncoder.draw(6, cache.maxParticles);
  return true;
}

function destroyWeatherCache(
  context: CesiumGraphicsContext,
  cache: WeatherCache,
): void {
  const buffers = [
    cache.particleBuffer,
    cache.uniformBuffer,
    cache.renderUniformBuffer,
  ];
  const fallbackDepth = cache.fallbackDepthTexture;
  const retire = () => {
    for (const buffer of buffers) {
      retireWeatherBuffer(context, buffer);
    }
    if (fallbackDepth) {
      if (context.scheduleCloudResourceDestroy) {
        context.scheduleCloudResourceDestroy(fallbackDepth, () => {});
      } else {
        fallbackDepth.destroy();
      }
    }
  };
  if (cache.recording) {
    cache.recording.encoder = undefined;
    cache.recording.settle = retire;
    cache.recording = undefined;
  } else {
    retire();
  }
  cache.device = null;
  cache.updatePipeline = null;
  cache.particleBuffer = null;
  cache.uniformBuffer = null;
  cache.bindGroupLayout = null;
  cache.bindGroup = null;
  cache.renderPipeline = null;
  cache.renderBindGroupLayout = null;
  cache.renderBindGroup = null;
  cache.renderBindGroupParticleBuffer = null;
  cache.renderBindGroupDepthView = null;
  cache.fallbackDepthTexture = null;
  cache.fallbackDepthView = null;
  cache.renderUniformBuffer = null;
  cache.initialized = false;
  cache.renderInitialized = false;
  cache.snowCover = 0;
  if (context._weatherCache === cache) {
    context._weatherCache = undefined;
  }
}

/** A dry view retains its buffers and seeds once when precipitation returns. */
export function suspendWeatherView(
  context: CesiumGraphicsContext,
  owner: object,
): void {
  const cache = weatherViews.get(context)?.get(owner);
  if (cache) {
    cache.readyToDraw = false;
    cache.frame.lastTick = undefined;
    cache.pendingFrame.lastTick = undefined;
  }
}

export function releaseWeatherView(
  context: CesiumGraphicsContext,
  owner: object,
): void {
  const views = weatherViews.get(context);
  const cache = views?.get(owner);
  if (cache && views) {
    views.delete(owner);
    destroyWeatherCache(context, cache);
  }
}

export function destroyWeatherResources(context: CesiumGraphicsContext): void {
  const views = weatherViews.get(context);
  if (!views) {
    return;
  }
  weatherViews.delete(context);
  for (const cache of views.values()) {
    destroyWeatherCache(context, cache);
  }
  views.clear();
}
