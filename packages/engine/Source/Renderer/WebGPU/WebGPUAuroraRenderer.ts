/// <reference types="@webgpu/types" />
/**
 * Polar auroral oval curtain renderer (`Environment/Aurora.wgsl`).
 *
 * Supports both geographic `360x181` OVATION precipitation grids and analytic
 * WMM2025 geomagnetic dipole ovals via {@link GeomagneticFrame} and
 * {@link AuroralOvalModel}, compositing curl-warped field-aligned 3-band
 * volumetric curtains and subtle nightside polar surface bounce with RTE WGS84
 * shell intersection and scene depth occlusion into either `bgra8unorm` (SDR)
 * or pre-tonemap linear-HDR `rgba16float` targets.
 *
 * @module Renderer/WebGPU/WebGPUAuroraRenderer
 */

import { Cartesian3, Matrix4 } from "@cesium/core";
import AuroralOvalModel, {
  auroralActivityIndex,
  AuroralOvalHemisphere,
  type AuroralOvalBoundaries,
} from "../../Scene/SpaceWeather/AuroralOvalModel.js";
import GeomagneticFrame, {
  WMM2025_DIPOLE,
} from "../../Scene/SpaceWeather/GeomagneticFrame.js";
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
import { isConvertedCloudLogDepth } from "./WebGPUDepthConfig.js";
import { isDeviceReverseZ } from "./WebGPUDeviceInvalidationBus.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const AURORA_UNIFORM_FLOATS = 64;
const AURORA_UNIFORM_BYTES = AURORA_UNIFORM_FLOATS * 4; // 256 bytes aligned
const AURORA_OVATION_DEFAULT_W = 360;
const AURORA_OVATION_DEFAULT_H = 181;
const WGS84_A = 6378137.0;
const WGS84_B = 6356752.314245;
const WGS84_INV_A2 = 1.0 / (WGS84_A * WGS84_A);
const WGS84_INV_B2 = 1.0 / (WGS84_B * WGS84_B);

export interface AuroraSceneConfig {
  enabled?: boolean;
  intensityScale?: number;
  minAltitudeMeters?: number;
  maxAltitudeMeters?: number;
  curtainSteps?: number;
  spaceWeatherPacket?: SpaceWeatherPacket;
  activity?: number;
  surfaceBounceScale?: number;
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
  geomagFrame: GeomagneticFrame;
  magAxis: Cartesian3;
  magEast: Cartesian3;
  magPrime: Cartesian3;
  scratchSunDir: Cartesian3;
  scratchCamFwd: Cartesian3;
  scratchMidB: AuroralOvalBoundaries;
  scratchNoonB: AuroralOvalBoundaries;
  scratchDawnB: AuroralOvalBoundaries;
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
    size: AURORA_UNIFORM_BYTES,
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
  const geomagFrame = new GeomagneticFrame(WMM2025_DIPOLE);
  const magAxis = Cartesian3.clone(geomagFrame.axis, new Cartesian3());
  const magEast = Cartesian3.cross(
    magAxis,
    Cartesian3.UNIT_Z,
    new Cartesian3(),
  );
  if (Cartesian3.magnitude(magEast) < 1.0e-10) {
    Cartesian3.clone(Cartesian3.UNIT_Y, magEast);
  } else {
    Cartesian3.normalize(magEast, magEast);
  }
  const magPrime = Cartesian3.normalize(
    Cartesian3.cross(magEast, magAxis, new Cartesian3()),
    new Cartesian3(),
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
    uniformF32: new Float32Array(AURORA_UNIFORM_FLOATS),
    scratchInvV: new Matrix4(),
    scratchInvVp: new Matrix4(),
    ovalModel: new AuroralOvalModel(),
    geomagFrame,
    magAxis,
    magEast,
    magPrime,
    scratchSunDir: new Cartesian3(0, -1, 0),
    scratchCamFwd: new Cartesian3(0, 0, -1),
    scratchMidB: { equatorwardLatitude: 0, polewardLatitude: 0, width: 0 },
    scratchNoonB: { equatorwardLatitude: 0, polewardLatitude: 0, width: 0 },
    scratchDawnB: { equatorwardLatitude: 0, polewardLatitude: 0, width: 0 },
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
  context?: { scheduleTextureDestroy?: (t: GPUTexture) => void },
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
    const oldTex = cache.ovationTexture;
    if (context?.scheduleTextureDestroy) {
      context.scheduleTextureDestroy(oldTex);
    } else {
      oldTex.destroy();
    }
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

function resolveNearFarPair(
  pair: { x?: number; y?: number; near?: number; far?: number } | undefined,
): [number, number] | null {
  if (!pair) {
    return null;
  }
  const n = typeof pair.x === "number" ? pair.x : pair.near;
  const f = typeof pair.y === "number" ? pair.y : pair.far;
  if (
    typeof n === "number" &&
    typeof f === "number" &&
    Number.isFinite(n) &&
    Number.isFinite(f) &&
    n > 0 &&
    f > n
  ) {
    return [n, f];
  }
  return null;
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
      sunDirectionWC?: { x: number; y: number; z: number };
      _logDepthEncodeNearFar?: { x: number; y: number };
      currentFrustum?: { x: number; y: number };
    };
    _logDepthWriteEnabled?: boolean;
    _reverseZ?: boolean;
    _logDepthEncodeNearFar?: { x: number; y: number };
    _currentFrustumNearFar?: { x: number; y: number };
    withRenderPassTimestamps?: (
      descriptor: GPURenderPassDescriptor,
      fallbackName?: string,
    ) => GPURenderPassDescriptor;
    scheduleTextureDestroy?: (texture: GPUTexture) => void;
  },
  frameState: object & {
    frameNumber?: number;
    useLogDepth?: boolean;
    sunDirectionWC?: { x: number; y: number; z: number };
    camera?: {
      positionWC?: { x: number; y: number; z: number };
      directionWC?: { x: number; y: number; z: number };
      positionCartographic?: { height?: number };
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
  const useGeoGrid = maybeUploadOvationGrid(cache, packet, context);
  const actIndex =
    typeof cfg.activity === "number"
      ? Math.max(0, Math.min(9, cfg.activity * 9.0))
      : auroralActivityIndex(packet);
  const midB = cache.ovalModel.boundaries(
    actIndex,
    0.0,
    AuroralOvalHemisphere.NORTH,
    cache.scratchMidB,
  );
  const noonB = cache.ovalModel.boundaries(
    actIndex,
    12.0,
    AuroralOvalHemisphere.NORTH,
    cache.scratchNoonB,
  );
  const dawnB = cache.ovalModel.boundaries(
    actIndex,
    6.0,
    AuroralOvalHemisphere.NORTH,
    cache.scratchDawnB,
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

  // Resolve exact active depth encoding & near/far frustum bounds (canonical log-depth vs slice Reverse-Z).
  const convertedLog = isConvertedCloudLogDepth(depthView);
  const logDepth = convertedLog || isWebGPULogDepthActive(context, frameState);
  const reverseZ =
    !logDepth &&
    (context._reverseZ === true || isDeviceReverseZ(device) === true);
  const depthMode = logDepth ? 0.0 : reverseZ ? 1.0 : 2.0;
  const nf = convertedLog
    ? (resolveNearFarPair(us?._logDepthEncodeNearFar) ??
      resolveNearFarPair(context._logDepthEncodeNearFar) ??
      resolveNearFarPair(frameState?.camera?.frustum) ??
      resolveNearFarPair(context._currentFrustumNearFar) ??
      resolveNearFarPair(us?.currentFrustum) ?? [1.0, 1e8])
    : logDepth
      ? (resolveNearFarPair(us?._logDepthEncodeNearFar) ??
        resolveNearFarPair(context._logDepthEncodeNearFar) ??
        resolveNearFarPair(context._currentFrustumNearFar) ??
        resolveNearFarPair(us?.currentFrustum) ??
        resolveNearFarPair(frameState?.camera?.frustum) ?? [1.0, 1e8])
      : (resolveNearFarPair(context._currentFrustumNearFar) ??
        resolveNearFarPair(us?.currentFrustum) ??
        resolveNearFarPair(frameState?.camera?.frustum) ?? [1.0, 1e8]);
  const nearVal = Math.max(1.0e-4, nf[0]);
  const farVal = Math.max(nearVal + 1.0, nf[1]);
  uf[24] = nearVal;
  uf[25] = farVal;
  uf[26] = depthMode;
  uf[27] = targetFormat === "rgba16float" ? 1.0 : 0.0;

  // Solar-aligned magnetic midnight longitude in the WMM2025 centred-dipole frame.
  const rawSun = frameState?.sunDirectionWC ?? us?.sunDirectionWC;
  const sLen = rawSun ? Math.hypot(rawSun.x, rawSun.y, rawSun.z) : 0.0;
  if (rawSun && Number.isFinite(sLen) && sLen > 1.0e-6) {
    Cartesian3.fromElements(
      rawSun.x / sLen,
      rawSun.y / sLen,
      rawSun.z / sLen,
      cache.scratchSunDir,
    );
  } else {
    Cartesian3.fromElements(0.0, -1.0, 0.0, cache.scratchSunDir);
  }
  const mltMidnightLon = cache.geomagFrame.magneticMidnightLongitude(
    cache.scratchSunDir,
  );

  // Camera forward unit vector for linearZ -> Euclidean ray distance conversion.
  const rawFwd = frameState?.camera?.directionWC;
  const fLen = rawFwd ? Math.hypot(rawFwd.x, rawFwd.y, rawFwd.z) : 0.0;
  if (rawFwd && Number.isFinite(fLen) && fLen > 1.0e-6) {
    Cartesian3.fromElements(
      rawFwd.x / fLen,
      rawFwd.y / fLen,
      rawFwd.z / fLen,
      cache.scratchCamFwd,
    );
  } else if (us?.inverseView) {
    const iv = us.inverseView;
    const fx = -iv[8],
      fy = -iv[9],
      fz = -iv[10];
    const ivLen = Math.hypot(fx, fy, fz);
    if (Number.isFinite(ivLen) && ivLen > 1.0e-6) {
      Cartesian3.fromElements(
        fx / ivLen,
        fy / ivLen,
        fz / ivLen,
        cache.scratchCamFwd,
      );
    } else {
      Cartesian3.fromElements(0.0, 0.0, -1.0, cache.scratchCamFwd);
    }
  } else {
    Cartesian3.fromElements(0.0, 0.0, -1.0, cache.scratchCamFwd);
  }

  const camR = Math.hypot(cam.x, cam.y, cam.z);
  const cartoH = frameState?.camera?.positionCartographic?.height;
  const camAltM =
    typeof cartoH === "number" && Number.isFinite(cartoH)
      ? cartoH
      : camR > 1.0
        ? Math.max(
            0.0,
            camR -
              camR /
                Math.hypot(cam.x / WGS84_A, cam.y / WGS84_A, cam.z / WGS84_B),
          )
        : 0.0;

  uf[28] = useGeoGrid ? 1.0 : 0.0;
  uf[29] = midB.equatorwardLatitude;
  uf[30] = midB.polewardLatitude;
  uf[31] = cfg.intensityScale ?? 1.4;

  uf[32] = cfg.minAltitudeMeters ?? 100000.0;
  uf[33] = cfg.maxAltitudeMeters ?? 350000.0;
  uf[34] = mltMidnightLon;
  uf[35] = cfg.curtainSteps ?? 16.0;

  uf[36] = cache.magAxis.x;
  uf[37] = cache.magAxis.y;
  uf[38] = cache.magAxis.z;
  uf[39] = noonB.equatorwardLatitude;

  uf[40] = cache.magPrime.x;
  uf[41] = cache.magPrime.y;
  uf[42] = cache.magPrime.z;
  uf[43] = noonB.polewardLatitude;

  uf[44] = cache.magEast.x;
  uf[45] = cache.magEast.y;
  uf[46] = cache.magEast.z;
  uf[47] = dawnB.equatorwardLatitude;

  uf[48] = cache.scratchSunDir.x;
  uf[49] = cache.scratchSunDir.y;
  uf[50] = cache.scratchSunDir.z;
  uf[51] = camAltM;

  uf[52] = cache.scratchCamFwd.x;
  uf[53] = cache.scratchCamFwd.y;
  uf[54] = cache.scratchCamFwd.z;
  uf[55] = cfg.surfaceBounceScale ?? 1.0;

  uf[56] = WGS84_INV_A2;
  uf[57] = WGS84_INV_A2;
  uf[58] = WGS84_INV_B2;
  uf[59] = (frameState?.frameNumber ?? 0) & 63;

  uf[60] = dawnB.polewardLatitude;
  uf[61] = actIndex;
  uf[62] = 0.0;
  uf[63] = 0.0;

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

  const basePassDescriptor: GPURenderPassDescriptor = {
    label: "EnvironmentalEffects Aurora pass",
    colorAttachments: [
      {
        view: outputView,
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
  };
  const passDescriptor =
    context.withRenderPassTimestamps?.(
      basePassDescriptor,
      "EnvironmentalEffects Aurora pass",
    ) ?? basePassDescriptor;
  const pass = context._currentCommandEncoder.beginRenderPass(passDescriptor);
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
