/// <reference types="@webgpu/types" />
/**
 * Polar auroral oval curtain renderer (`Environment/Aurora.wgsl`).
 *
 * Supports both geographic `360x181` OVATION precipitation grids and analytic
 * geomagnetic dipole ovals via {@link AuroralOvalModel}, compositing additive
 * spectral curtains with RTE shell intersection and depth occlusion into either
 * `bgra8unorm` (SDR) or pre-tonemap linear-HDR `rgba16float` targets.
 *
 * @module Renderer/WebGPU/WebGPUAuroraRenderer
 */

import { Matrix4 } from "@cesium/core";
import AuroralOvalModel, {
  auroralActivityIndex,
  AuroralOvalHemisphere,
} from "../../Scene/SpaceWeather/AuroralOvalModel.js";
import type { SpaceWeatherPacket } from "../../Scene/SpaceWeather/SpaceWeatherTypes.js";
import AuroraWGSL from "../../Shaders/WebGPU/Environment/Aurora.js";
import { encodeRteHighLow } from "../../Scene/VegetationScatterCollection.js";
import {
  makeBindGroupLayout,
  sampler,
  Stage,
  texture,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const AURORA_UNIFORM_FLOATS = 36;
const AURORA_UNIFORM_BYTES = AURORA_UNIFORM_FLOATS * 4; // 144 -> 256 aligned
const AURORA_OVATION_DEFAULT_W = 360;
const AURORA_OVATION_DEFAULT_H = 181;

export interface AuroraSceneConfig {
  enabled?: boolean;
  intensityScale?: number;
  minAltitudeMeters?: number;
  maxAltitudeMeters?: number;
  curtainSteps?: number;
  spaceWeatherPacket?: SpaceWeatherPacket;
  activity?: number;
}

interface AuroraCache {
  device: GPUDevice;
  moduleCache: WebGPUShaderModuleCache;
  shaderModule: GPUShaderModule;
  bindGroupLayout: GPUBindGroupLayout;
  pipelineLayout: GPUPipelineLayout;
  uniformBuffer: GPUBuffer;
  sampler: GPUSampler;
  ovationTexture: GPUTexture;
  ovationView: GPUTextureView;
  ovationW: number;
  ovationH: number;
  ovationUploadedGrid: Float32Array | null;
  pipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  bindGroups: Array<{
    colorView: GPUTextureView;
    depthView: GPUTextureView;
    ovationView: GPUTextureView;
    bindGroup: GPUBindGroup;
  }>;
  uniformF32: Float32Array;
  scratchInvV: Matrix4;
  scratchInvVp: Matrix4;
  ovalModel: AuroralOvalModel;
}

const _caches = new WeakMap<object, AuroraCache>();

function ensureAuroraCache(context: object, device: GPUDevice): AuroraCache {
  const existing = _caches.get(context);
  if (existing && existing.device === device) {
    return existing;
  }
  destroyAuroraResources(context);
  const moduleCache = new WebGPUShaderModuleCache(device);
  const shaderModule = moduleCache.getOrCreate(
    ShaderSourceId.AURORA_RENDER,
    AuroraWGSL,
    0,
    "Aurora curtain shader",
  );
  const bindGroupLayout = makeBindGroupLayout(device, "Aurora BGL", [
    uniformBuffer(0, Stage.FRAGMENT),
    texture(1, Stage.FRAGMENT),
    texture(2, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    texture(3, Stage.FRAGMENT),
    sampler(4, Stage.FRAGMENT),
  ]);
  const pipelineLayout = device.createPipelineLayout({
    label: "Aurora PL",
    bindGroupLayouts: [bindGroupLayout],
  });
  const uniformBufferGpu = device.createBuffer({
    label: "Aurora UB",
    size: 256,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const ovationSampler = device.createSampler({
    label: "Aurora OVATION Sampler",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "repeat",
    addressModeV: "clamp-to-edge",
  });
  const ovationTexture = device.createTexture({
    label: "Aurora OVATION 1x1 fallback",
    size: [1, 1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue?.writeTexture?.(
    { texture: ovationTexture },
    new Uint8Array([0, 0, 0, 255]),
    { bytesPerRow: 4 },
    [1, 1, 1],
  );
  const created: AuroraCache = {
    device,
    moduleCache,
    shaderModule,
    bindGroupLayout,
    pipelineLayout,
    uniformBuffer: uniformBufferGpu,
    sampler: ovationSampler,
    ovationTexture,
    ovationView: ovationTexture.createView(),
    ovationW: 1,
    ovationH: 1,
    ovationUploadedGrid: null,
    pipelines: new Map(),
    bindGroups: [],
    uniformF32: new Float32Array(Math.ceil(AURORA_UNIFORM_BYTES / 4)),
    scratchInvV: new Matrix4(),
    scratchInvVp: new Matrix4(),
    ovalModel: new AuroralOvalModel(),
  };
  _caches.set(context, created);
  return created;
}

function getAuroraPipeline(
  cache: AuroraCache,
  format: GPUTextureFormat,
): GPURenderPipeline {
  const existing = cache.pipelines.get(format);
  if (existing) {
    return existing;
  }
  const pipeline = cache.device.createRenderPipeline({
    label: `Aurora Composite (${format})`,
    layout: cache.pipelineLayout,
    vertex: { module: cache.shaderModule, entryPoint: "vertexMain" },
    fragment: {
      module: cache.shaderModule,
      entryPoint: "fragmentMain",
      targets: [{ format }],
    },
    primitive: { topology: "triangle-list" },
  });
  cache.pipelines.set(format, pipeline);
  return pipeline;
}

function maybeUploadOvationGrid(
  cache: AuroraCache,
  packet: SpaceWeatherPacket | undefined,
): boolean {
  const oval = packet?.oval;
  if (
    !oval ||
    oval.frame !== "geographic" ||
    !(oval.gridWidth >= 2) ||
    !(oval.gridHeight >= 2) ||
    !(oval.intensity?.length >= oval.gridWidth * oval.gridHeight)
  ) {
    return false;
  }
  const w = oval.gridWidth;
  const h = oval.gridHeight;
  if (cache.ovationW !== w || cache.ovationH !== h) {
    cache.ovationTexture.destroy();
    cache.ovationTexture = cache.device.createTexture({
      label: `Aurora OVATION ${w}x${h}`,
      size: [w, h, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    cache.ovationView = cache.ovationTexture.createView();
    cache.ovationW = w;
    cache.ovationH = h;
    cache.ovationUploadedGrid = null;
    cache.bindGroups.length = 0;
  }
  if (cache.ovationUploadedGrid !== oval.intensity) {
    const rawMax =
      oval.intensityScale === "raw" &&
      typeof oval.rawMaximum === "number" &&
      oval.rawMaximum > 0
        ? oval.rawMaximum
        : 1.0;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const v = Math.max(0.0, Math.min(1.0, oval.intensity[i] / rawMax));
      const b = Math.round(v * 255);
      rgba[i * 4 + 0] = b;
      rgba[i * 4 + 1] = b;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = 255;
    }
    cache.device.queue.writeTexture(
      { texture: cache.ovationTexture },
      rgba,
      { bytesPerRow: w * 4 },
      [w, h, 1],
    );
    cache.ovationUploadedGrid = oval.intensity;
  }
  return true;
}

/**
 * Executes the fullscreen auroral curtain overlay pass when `scene.aurora?.enabled === true`.
 */
export function executeWebGPUAurora(
  context: object & {
    _device?: GPUDevice | null;
    _currentCommandEncoder?: GPUCommandEncoder | null;
    presentationFormat?: GPUTextureFormat;
    uniformState?: {
      inverseProjection?: Matrix4;
      inverseView?: Matrix4;
    };
    _logDepthWriteEnabled?: boolean;
  },
  frameState: object & {
    frameNumber?: number;
    useLogDepth?: boolean;
    camera?: {
      positionWC?: { x: number; y: number; z: number };
      frustum?: { near?: number; far?: number };
    };
  },
  colorView: GPUTextureView,
  depthView: GPUTextureView,
  outputView: GPUTextureView,
  scene: object & { aurora?: AuroraSceneConfig },
  outputFormat?: GPUTextureFormat,
): boolean {
  const cfg = scene?.aurora;
  if (
    !cfg ||
    cfg.enabled !== true ||
    !context._device ||
    !context._currentCommandEncoder
  ) {
    return false;
  }
  const device = context._device;
  const cache = ensureAuroraCache(context, device);
  const targetFormat: GPUTextureFormat =
    outputFormat ?? context.presentationFormat ?? "bgra8unorm";
  const pipeline = getAuroraPipeline(cache, targetFormat);

  const packet = cfg.spaceWeatherPacket;
  const useGeoGrid = maybeUploadOvationGrid(cache, packet);
  const actIndex =
    typeof cfg.activity === "number"
      ? Math.max(0, Math.min(9, cfg.activity * 9.0))
      : auroralActivityIndex(packet);
  const boundaries = cache.ovalModel.boundaries(
    actIndex,
    0.0,
    AuroralOvalHemisphere.NORTH,
  );

  const uf = cache.uniformF32;
  const us = context.uniformState;
  if (us?.inverseProjection && us?.inverseView) {
    Matrix4.clone(us.inverseView, cache.scratchInvV);
    cache.scratchInvV[12] = 0.0;
    cache.scratchInvV[13] = 0.0;
    cache.scratchInvV[14] = 0.0;
    cache.scratchInvV[15] = 1.0;
    Matrix4.multiply(
      cache.scratchInvV,
      us.inverseProjection,
      cache.scratchInvVp,
    );
    Matrix4.pack(cache.scratchInvVp, uf, 0);
  } else {
    uf.fill(0, 0, 16);
    uf[0] = 1;
    uf[5] = 1;
    uf[10] = 1;
    uf[15] = 1;
  }

  const cam = frameState?.camera?.positionWC ?? { x: 0, y: 0, z: 0 };
  const rte = encodeRteHighLow(cam.x, cam.y, cam.z);
  uf[16] = rte.high[0];
  uf[17] = rte.high[1];
  uf[18] = rte.high[2];
  uf[19] = actIndex / 9.0;
  uf[20] = rte.low[0];
  uf[21] = rte.low[1];
  uf[22] = rte.low[2];
  uf[23] = (frameState?.frameNumber ?? 0) * 0.016;

  const logDepth = isWebGPULogDepthActive(context, frameState);
  const reverseZ = isDeviceReverseZ(device);
  const depthMode = logDepth ? 0.0 : reverseZ ? 1.0 : 2.0;
  uf[24] = Math.max(0.1, frameState?.camera?.frustum?.near ?? 1.0);
  uf[25] = Math.max(1000.0, frameState?.camera?.frustum?.far ?? 1e8);
  uf[26] = depthMode;
  uf[27] = targetFormat === "rgba16float" ? 1.0 : 0.0;

  uf[28] = useGeoGrid ? 1.0 : 0.0;
  uf[29] = boundaries.equatorwardLatitude;
  uf[30] = boundaries.polewardLatitude;
  uf[31] = cfg.intensityScale ?? 1.4;

  uf[32] = cfg.minAltitudeMeters ?? 100000.0;
  uf[33] = cfg.maxAltitudeMeters ?? 350000.0;
  uf[34] = ((frameState?.frameNumber ?? 0) * 0.0005) % (Math.PI * 2.0);
  uf[35] = cfg.curtainSteps ?? 12.0;
  device.queue.writeBuffer(
    cache.uniformBuffer,
    0,
    uf as Float32Array<ArrayBuffer>,
  );

  let bgEntry = cache.bindGroups.find(
    (b) =>
      b.colorView === colorView &&
      b.depthView === depthView &&
      b.ovationView === cache.ovationView,
  );
  if (!bgEntry) {
    bgEntry = {
      colorView,
      depthView,
      ovationView: cache.ovationView,
      bindGroup: device.createBindGroup({
        label: "Aurora BG",
        layout: cache.bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: cache.uniformBuffer } },
          { binding: 1, resource: colorView },
          { binding: 2, resource: depthView },
          { binding: 3, resource: cache.ovationView },
          { binding: 4, resource: cache.sampler },
        ],
      }),
    };
    if (cache.bindGroups.length >= 4) {
      cache.bindGroups.shift();
    }
    cache.bindGroups.push(bgEntry);
  }

  const pass = context._currentCommandEncoder.beginRenderPass({
    label: "EnvironmentalEffects Aurora pass",
    colorAttachments: [
      {
        view: outputView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bgEntry.bindGroup);
  pass.draw(3);
  pass.end();
  return true;
}

export function getWebGPUAuroraDefaultGridDimensions(): {
  width: number;
  height: number;
} {
  return {
    width: AURORA_OVATION_DEFAULT_W,
    height: AURORA_OVATION_DEFAULT_H,
  };
}

export function destroyAuroraResources(context: object): void {
  const cache = _caches.get(context);
  if (!cache) {
    return;
  }
  cache.uniformBuffer.destroy();
  cache.ovationTexture.destroy();
  cache.pipelines.clear();
  cache.bindGroups.length = 0;
  _caches.delete(context);
}
