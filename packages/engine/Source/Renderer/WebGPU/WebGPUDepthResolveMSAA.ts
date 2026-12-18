/// <reference types="@webgpu/types" />
/**
 * WebGPUDepthResolveMSAA.
 *
 * Per-device cache of the MSAA-depth resolve pipeline. The pipeline runs
 * a fullscreen render pass that reads sample 0 of a
 * `texture_depth_multisampled_2d` and writes the value to a single-sample
 * float color attachment. Clouds use full-precision unfiltered reads; other
 * consumers retain the filterable f16 target. Neither is a depth-aspect texture.
 *
 * @module WebGPUDepthResolveMSAA
 */

import DepthResolveShader from "../../Shaders/WebGPU/PostProcess/DepthResolveMSAA.js";
import { getSceneClearDepth } from "./WebGPUDeviceInvalidationBus.js";

interface ResolvePipelineCache {
  pipeline: GPURenderPipeline;
  bindGroupLayout: GPUBindGroupLayout;
  bindGroups: WeakMap<GPUTextureView, GPUBindGroup>;
}

type ResolveDepthFormat = "r16float" | "r32float";
const _perDevicePipelineCache = new WeakMap<
  GPUDevice,
  Map<ResolveDepthFormat, ResolvePipelineCache>
>();
const _perDeviceInflight = new WeakMap<
  GPUDevice,
  Map<ResolveDepthFormat, Promise<boolean>>
>();

function createDepthResolveSetup(device: GPUDevice): {
  shaderModule: GPUShaderModule;
  bindGroupLayout: GPUBindGroupLayout;
} {
  const shaderModule = device.createShaderModule({
    label: "DepthResolveMSAA shader",
    code: DepthResolveShader,
  });

  const bindGroupLayout = device.createBindGroupLayout({
    label: "DepthResolveMSAA BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "depth", multisampled: true },
      },
    ],
  });

  return { shaderModule, bindGroupLayout };
}

function buildDepthResolveDescriptor(
  device: GPUDevice,
  shaderModule: GPUShaderModule,
  bindGroupLayout: GPUBindGroupLayout,
  format: ResolveDepthFormat,
): GPURenderPipelineDescriptor {
  return {
    label: `DepthResolveMSAA pipeline (${format})`,
    layout: device.createPipelineLayout({
      bindGroupLayouts: [bindGroupLayout],
    }),
    vertex: { module: shaderModule, entryPoint: "vertexMain" },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      // Clouds require the original f32 log depth; existing consumers retain
      // the filterable f16 resolve. Each output format has its own pipeline.
      targets: [{ format }],
    },
    primitive: { topology: "triangle-list" },
  };
}

/**
 * Background async pre-warm of the MSAA depth-resolve pipeline for a device
 * and output format. Populates `_perDevicePipelineCache` without blocking,
 * leaving `getDepthResolvePipeline` intact as a synchronous fallback.
 */
export async function warmDepthResolvePipelineAsync(
  device: GPUDevice,
  format: ResolveDepthFormat = "r16float",
): Promise<boolean> {
  if (_perDevicePipelineCache.get(device)?.get(format)) {
    return false;
  }
  let inflightMap = _perDeviceInflight.get(device);
  const existing = inflightMap?.get(format);
  if (existing) {
    return existing;
  }
  if (typeof device.createRenderPipelineAsync !== "function") {
    return false;
  }
  if (!inflightMap) {
    inflightMap = new Map();
    _perDeviceInflight.set(device, inflightMap);
  }
  let settled = false;
  const task = (async () => {
    try {
      const { shaderModule, bindGroupLayout } = createDepthResolveSetup(device);
      const descriptor = buildDepthResolveDescriptor(
        device,
        shaderModule,
        bindGroupLayout,
        format,
      );
      const pipeline = await device.createRenderPipelineAsync(descriptor);
      const formats =
        _perDevicePipelineCache.get(device) ??
        new Map<ResolveDepthFormat, ResolvePipelineCache>();
      if (!formats.has(format)) {
        formats.set(format, {
          pipeline,
          bindGroupLayout,
          bindGroups: new WeakMap(),
        });
        _perDevicePipelineCache.set(device, formats);
      }
      return true;
    } catch {
      return false;
    } finally {
      settled = true;
      _perDeviceInflight.get(device)?.delete(format);
    }
  })();
  // A creation that failed before its first await has settled already and
  // is not in flight.
  if (!settled) {
    inflightMap.set(format, task);
  }
  return task;
}

/**
 * Get-or-create the depth-resolve render pipeline for a device.
 * Pipeline is cached per-device + reused across SceneFramebuffer
 * instances; the selected output format is part of the cache identity.
 */
export function getDepthResolvePipeline(
  device: GPUDevice,
  format: ResolveDepthFormat = "r16float",
): ResolvePipelineCache {
  const formats =
    _perDevicePipelineCache.get(device) ??
    new Map<ResolveDepthFormat, ResolvePipelineCache>();
  const cached = formats.get(format);
  if (cached) return cached;

  const { shaderModule, bindGroupLayout } = createDepthResolveSetup(device);
  const pipeline = device.createRenderPipeline(
    buildDepthResolveDescriptor(device, shaderModule, bindGroupLayout, format),
  );

  const entry: ResolvePipelineCache = {
    pipeline,
    bindGroupLayout,
    bindGroups: new WeakMap(),
  };
  formats.set(format, entry);
  _perDevicePipelineCache.set(device, formats);
  return entry;
}

/**
 * Dispatch one resolve pass. The caller is responsible for opening
 * the render-pass-side encoder; this just records the draw into the
 * provided encoder.
 *
 * @param encoder - Main frame command encoder. The resolve records
 *   into it so the dispatch ordering matches the rest of the frame
 *   (no separate `queue.submit`).
 * @param device - For the lazy pipeline init.
 * @param msaaDepthView - Sampleable view of the MSAA scene depth
 *   texture (depth-only aspect). Bound at `@binding(0)` as
 *   `texture_depth_multisampled_2d`.
 * @param resolveTargetView - Render-attachment view of the
 *   single-sample resolve texture (the output destination). Must be
 *   selected float format, sampleCount 1, RENDER_ATTACHMENT usage.
 */
export function dispatchDepthResolve(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  msaaDepthView: GPUTextureView,
  resolveTargetView: GPUTextureView,
  format: ResolveDepthFormat = "r16float",
  clearDepth?: number,
): void {
  const rawClear = clearDepth ?? getSceneClearDepth(device);
  const effectiveClear = typeof rawClear === "number" ? rawClear : 1.0;
  const cache = getDepthResolvePipeline(device, format);
  const { pipeline, bindGroupLayout } = cache;
  let bindGroup = cache.bindGroups.get(msaaDepthView);
  if (!bindGroup) {
    bindGroup = device.createBindGroup({
      label: "DepthResolveMSAA BG",
      layout: bindGroupLayout,
      entries: [{ binding: 0, resource: msaaDepthView }],
    });
    cache.bindGroups.set(msaaDepthView, bindGroup);
  }
  const pass = encoder.beginRenderPass({
    label: "DepthResolveMSAA pass",
    colorAttachments: [
      {
        view: resolveTargetView,
        loadOp: "clear",
        clearValue: { r: effectiveClear, g: 0.0, b: 0.0, a: 0.0 },
        storeOp: "store",
      },
    ],
  });
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
}

interface CloudLogDepthPipelineCache {
  pipeline: GPURenderPipeline;
  bindGroupLayout: GPUBindGroupLayout;
  paramsBuffer: GPUBuffer;
  paramsStaging: Float32Array;
  lastNear: number;
  lastFar: number;
  lastOrtho: number;
  bindGroups: WeakMap<GPUTextureView, GPUBindGroup>;
}

const _perDeviceCloudLogDepthCache = new WeakMap<
  GPUDevice,
  Map<boolean, CloudLogDepthPipelineCache>
>();

function buildCloudLogDepthWGSL(multisampled: boolean): string {
  const texType = multisampled
    ? "texture_depth_multisampled_2d"
    : "texture_depth_2d";
  return /* wgsl */ `
struct CloudLogDepthParams {
  nearPlane: f32,
  farPlane: f32,
  invLog2FarMinusNearPlusOne: f32,
  isOrthographic: f32,
};

@group(0) @binding(0) var depthTex: ${texType};
@group(0) @binding(1) var<uniform> params: CloudLogDepthParams;

@vertex
fn vertexMain(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4<f32> {
  let x = f32(i32(vid & 1u) * 4 - 1);
  let y = f32(i32(vid >> 1u) * 4 - 1);
  return vec4<f32>(x, y, 0.0, 1.0);
}

@fragment
fn fragmentMain(@builtin(position) fragCoord: vec4<f32>) -> @location(0) f32 {
  let coord = vec2<i32>(fragCoord.xy);
  let rawDepth = textureLoad(depthTex, coord, 0);
  if (rawDepth <= 0.0) {
    return 1.0;
  }
  let safeNear = max(params.nearPlane, 1.0e-4);
  let safeFar = max(params.farPlane, safeNear + 1.0);
  var eyeDist: f32;
  if (params.isOrthographic > 0.5) {
    eyeDist = safeFar - rawDepth * (safeFar - safeNear);
  } else {
    let ratio = safeNear / safeFar;
    eyeDist = safeNear / max(ratio + rawDepth * (1.0 - ratio), 1.0e-12);
  }
  let logZ = log2(max(eyeDist - safeNear, 0.0) + 1.0) * params.invLog2FarMinusNearPlusOne;
  return clamp(logZ, 0.0, 0.999998);
}
`;
}

function getCloudLogDepthPipeline(
  device: GPUDevice,
  multisampled: boolean,
): CloudLogDepthPipelineCache {
  let byMsaa = _perDeviceCloudLogDepthCache.get(device);
  if (!byMsaa) {
    byMsaa = new Map();
    _perDeviceCloudLogDepthCache.set(device, byMsaa);
  }
  const existing = byMsaa.get(multisampled);
  if (existing) {
    return existing;
  }

  const shaderModule = device.createShaderModule({
    label: `CloudReverseZToLogDepth shader (msaa=${multisampled})`,
    code: buildCloudLogDepthWGSL(multisampled),
  });
  const bindGroupLayout = device.createBindGroupLayout({
    label: "CloudReverseZToLogDepth BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: "depth", multisampled },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform" },
      },
    ],
  });
  const pipeline = device.createRenderPipeline({
    label: `CloudReverseZToLogDepth pipeline (msaa=${multisampled})`,
    layout: device.createPipelineLayout({
      bindGroupLayouts: [bindGroupLayout],
    }),
    vertex: { module: shaderModule, entryPoint: "vertexMain" },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMain",
      targets: [{ format: "r32float" }],
    },
    primitive: { topology: "triangle-list" },
  });
  const paramsBuffer = device.createBuffer({
    label: "CloudReverseZToLogDepth params",
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const created: CloudLogDepthPipelineCache = {
    pipeline,
    bindGroupLayout,
    paramsBuffer,
    paramsStaging: new Float32Array(4),
    lastNear: NaN,
    lastFar: NaN,
    lastOrtho: NaN,
    bindGroups: new WeakMap(),
  };
  byMsaa.set(multisampled, created);
  return created;
}

/**
 * Converts a Reverse-Z depth-only view (`1.0` at near, `0.0` at far/clear)
 * into a single-sample `r32float` Forward-Z logarithmic depth texture (`0.0`
 * at near, `1.0` at clear) matching `ProceduralClouds.wgsl::logDepthToEyeDistance`.
 */
export function dispatchReverseZToCloudLogDepth(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  rawDepthOnlyView: GPUTextureView,
  resolveTargetView: GPUTextureView,
  multisampled: boolean,
  nearPlane: number,
  farPlane: number,
  isOrthographic = false,
): void {
  const cache = getCloudLogDepthPipeline(device, multisampled);
  const safeNear = Math.max(nearPlane, 1.0e-4);
  const safeFar = Math.max(farPlane, safeNear + 1.0);
  const orthoFlag = isOrthographic ? 1.0 : 0.0;
  if (
    safeNear !== cache.lastNear ||
    safeFar !== cache.lastFar ||
    orthoFlag !== cache.lastOrtho
  ) {
    cache.lastNear = safeNear;
    cache.lastFar = safeFar;
    cache.lastOrtho = orthoFlag;
    cache.paramsStaging[0] = safeNear;
    cache.paramsStaging[1] = safeFar;
    cache.paramsStaging[2] = 1.0 / Math.log2(safeFar - safeNear + 1.0);
    cache.paramsStaging[3] = orthoFlag;
    device.queue.writeBuffer(
      cache.paramsBuffer,
      0,
      cache.paramsStaging.buffer,
      cache.paramsStaging.byteOffset,
      16,
    );
  }

  let bindGroup = cache.bindGroups.get(rawDepthOnlyView);
  if (!bindGroup) {
    bindGroup = device.createBindGroup({
      label: "CloudReverseZToLogDepth BG",
      layout: cache.bindGroupLayout,
      entries: [
        { binding: 0, resource: rawDepthOnlyView },
        { binding: 1, resource: { buffer: cache.paramsBuffer } },
      ],
    });
    cache.bindGroups.set(rawDepthOnlyView, bindGroup);
  }

  const pass = encoder.beginRenderPass({
    label: "CloudReverseZToLogDepth pass",
    colorAttachments: [
      {
        view: resolveTargetView,
        loadOp: "clear",
        clearValue: { r: 1.0, g: 0.0, b: 0.0, a: 0.0 },
        storeOp: "store",
      },
    ],
  });
  pass.setPipeline(cache.pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
}
