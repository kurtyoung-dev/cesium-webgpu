/// <reference types="@webgpu/types" />
import { makeBindGroupLayout } from "./WebGPUBindGroupLayoutHelpers.js";
import WebGPUShaderModule from "./WebGPUShaderModule.js";

/**
 * Per-device shared cache for Primitive shader modules, bind-group layouts,
 * pipeline layouts, and render pipelines.
 *
 * Sibling and dynamically rebuilt `Primitive` instances (e.g. CZML dynamic
 * geometries, `DebugModelMatrixPrimitive`, `ShadowVolume`, multi-instance
 * boxes/spheres) share identical WGSL programs, layouts, and PSO descriptors.
 * Without a device-level cache each primitive runs redundant WGSL compilation
 * and `device.createRenderPipeline(...)` synchronously. Keyed via a
 * `WeakMap<GPUDevice, ...>` so entries reclaim cleanly when a device dies.
 *
 * @private
 * @module WebGPUPrimitivePipelineCache
 */

interface DevicePrimitivePipelineCache {
  nextId: number;
  shaderModules: Map<string, WebGPUShaderModule>;
  bgls: Map<string, GPUBindGroupLayout>;
  pipelineLayouts: Map<string, GPUPipelineLayout>;
  pipelines: Map<string, GPURenderPipeline>;
  objectIds: WeakMap<object, number>;
  stats: {
    shaderHits: number;
    shaderMisses: number;
    bglHits: number;
    bglMisses: number;
    layoutHits: number;
    layoutMisses: number;
    pipelineHits: number;
    pipelineMisses: number;
  };
}

const deviceCaches = new WeakMap<GPUDevice, DevicePrimitivePipelineCache>();

function getDeviceCache(device: GPUDevice): DevicePrimitivePipelineCache {
  let cache = deviceCaches.get(device);
  if (!cache) {
    cache = {
      nextId: 1,
      shaderModules: new Map(),
      bgls: new Map(),
      pipelineLayouts: new Map(),
      pipelines: new Map(),
      objectIds: new WeakMap(),
      stats: {
        shaderHits: 0,
        shaderMisses: 0,
        bglHits: 0,
        bglMisses: 0,
        layoutHits: 0,
        layoutMisses: 0,
        pipelineHits: 0,
        pipelineMisses: 0,
      },
    };
    deviceCaches.set(device, cache);
  }
  return cache;
}

function getOrAssignObjectId(
  cache: DevicePrimitivePipelineCache,
  obj: object,
): number {
  let id = cache.objectIds.get(obj);
  if (id === undefined) {
    id = cache.nextId++;
    cache.objectIds.set(obj, id);
  }
  return id;
}

function serializeBglEntries(
  entries: ReadonlyArray<GPUBindGroupLayoutEntry>,
): string {
  const parts: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    let resource = "";
    if (e.buffer) {
      resource = `buf:${e.buffer.type ?? "uniform"}:${e.buffer.hasDynamicOffset ? 1 : 0}:${e.buffer.minBindingSize ?? 0}`;
    } else if (e.sampler) {
      resource = `smp:${e.sampler.type ?? "filtering"}`;
    } else if (e.texture) {
      resource = `tex:${e.texture.sampleType ?? "float"}:${e.texture.viewDimension ?? "2d"}:${e.texture.multisampled ? 1 : 0}`;
    } else if (e.storageTexture) {
      resource = `stex:${e.storageTexture.access ?? "write-only"}:${e.storageTexture.format}:${e.storageTexture.viewDimension ?? "2d"}`;
    }
    parts.push(`${e.binding}@${e.visibility}:${resource}`);
  }
  return parts.join(";");
}

function serializeVertexBuffers(
  buffers: Iterable<GPUVertexBufferLayout | null | undefined> | undefined,
): string {
  if (!buffers) {
    return "";
  }
  const slots: string[] = [];
  for (const buf of buffers) {
    if (!buf) {
      slots.push("null");
      continue;
    }
    const attrs: string[] = [];
    for (const attr of buf.attributes) {
      attrs.push(`${attr.shaderLocation}:${attr.offset}:${attr.format}`);
    }
    slots.push(
      `${buf.arrayStride}:${buf.stepMode ?? "vertex"}[${attrs.join(",")}]`,
    );
  }
  return slots.join("|");
}

function serializeColorTargets(
  targets: Iterable<GPUColorTargetState | null | undefined>,
): string {
  const parts: string[] = [];
  for (const t of targets) {
    if (!t) {
      parts.push("null");
      continue;
    }
    const blend = t.blend
      ? `${t.blend.color.srcFactor},${t.blend.color.dstFactor},${t.blend.color.operation ?? "add"}|${t.blend.alpha.srcFactor},${t.blend.alpha.dstFactor},${t.blend.alpha.operation ?? "add"}`
      : "none";
    parts.push(`${t.format}:${t.writeMask ?? 0xf}:${blend}`);
  }
  return parts.join(";");
}

function serializeDepthStencil(ds: GPUDepthStencilState | undefined): string {
  if (!ds) {
    return "none";
  }
  const front = ds.stencilFront
    ? `${ds.stencilFront.compare ?? "always"},${ds.stencilFront.failOp ?? "keep"},${ds.stencilFront.depthFailOp ?? "keep"},${ds.stencilFront.passOp ?? "keep"}`
    : "";
  const back = ds.stencilBack
    ? `${ds.stencilBack.compare ?? "always"},${ds.stencilBack.failOp ?? "keep"},${ds.stencilBack.depthFailOp ?? "keep"},${ds.stencilBack.passOp ?? "keep"}`
    : "";
  return [
    ds.format,
    ds.depthWriteEnabled ? 1 : 0,
    ds.depthCompare ?? "always",
    ds.depthBias ?? 0,
    ds.depthBiasSlopeScale ?? 0,
    ds.depthBiasClamp ?? 0,
    ds.stencilReadMask ?? 0xffffffff,
    ds.stencilWriteMask ?? 0xffffffff,
    front,
    back,
  ].join(":");
}

function serializeConstants(
  constants: Record<string, GPUPipelineConstantValue> | undefined,
): string {
  if (!constants) {
    return "";
  }
  const keys = Object.keys(constants).sort();
  if (keys.length === 0) {
    return "";
  }
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    parts.push(`${k}=${constants[k]}`);
  }
  return parts.join(",");
}

/**
 * Returns a cached `WebGPUShaderModule` for the exact preprocessed WGSL `code`
 * on `device`, compiling it once on first miss.
 */
export function getCachedPrimitiveShaderModule(
  device: GPUDevice,
  code: string,
  label: string,
): WebGPUShaderModule {
  const cache = getDeviceCache(device);
  const existing = cache.shaderModules.get(code);
  if (existing) {
    cache.stats.shaderHits++;
    return existing;
  }
  cache.stats.shaderMisses++;
  const mod = WebGPUShaderModule.create({
    device,
    code,
    label,
  });
  getOrAssignObjectId(cache, mod.module as unknown as object);
  cache.shaderModules.set(code, mod);
  return mod;
}

/**
 * Returns a cached `GPUBindGroupLayout` matching the exact binding entries
 * on `device`.
 */
export function getCachedPrimitiveBGL(
  device: GPUDevice,
  label: string,
  entries: GPUBindGroupLayoutEntry[],
): GPUBindGroupLayout {
  const cache = getDeviceCache(device);
  const key = serializeBglEntries(entries);
  const existing = cache.bgls.get(key);
  if (existing) {
    cache.stats.bglHits++;
    return existing;
  }
  cache.stats.bglMisses++;
  const bgl = makeBindGroupLayout(device, label, entries);
  getOrAssignObjectId(cache, bgl as unknown as object);
  cache.bgls.set(key, bgl);
  return bgl;
}

/**
 * Returns a cached `GPUPipelineLayout` matching the ordered bind-group layout
 * object identities on `device`.
 */
export function getCachedPrimitivePipelineLayout(
  device: GPUDevice,
  bindGroupLayouts: GPUBindGroupLayout[],
  label?: string,
): GPUPipelineLayout {
  const cache = getDeviceCache(device);
  const bglIds: number[] = new Array(bindGroupLayouts.length);
  for (let i = 0; i < bindGroupLayouts.length; i++) {
    bglIds[i] = getOrAssignObjectId(
      cache,
      bindGroupLayouts[i] as unknown as object,
    );
  }
  const key = bglIds.join(",");
  const existing = cache.pipelineLayouts.get(key);
  if (existing) {
    cache.stats.layoutHits++;
    return existing;
  }
  cache.stats.layoutMisses++;
  const layout = device.createPipelineLayout({
    label,
    bindGroupLayouts,
  });
  getOrAssignObjectId(cache, layout as unknown as object);
  cache.pipelineLayouts.set(key, layout);
  return layout;
}

/**
 * Builds the canonical device-cache key for a `GPURenderPipelineDescriptor`.
 * Exposed so contract specs can verify zero aliasing across pipeline axes.
 */
export function buildPrimitiveRenderPipelineKey(
  device: GPUDevice,
  descriptor: GPURenderPipelineDescriptor,
): string {
  const cache = getDeviceCache(device);
  const layoutKey =
    typeof descriptor.layout === "string"
      ? descriptor.layout
      : String(
          getOrAssignObjectId(cache, descriptor.layout as unknown as object),
        );
  const vsModuleId = getOrAssignObjectId(
    cache,
    descriptor.vertex.module as unknown as object,
  );
  const vsKey = `${vsModuleId}:${descriptor.vertex.entryPoint ?? ""}:${serializeConstants(descriptor.vertex.constants)}:${serializeVertexBuffers(descriptor.vertex.buffers)}`;

  let fsKey = "none";
  if (descriptor.fragment) {
    const fsModuleId = getOrAssignObjectId(
      cache,
      descriptor.fragment.module as unknown as object,
    );
    fsKey = `${fsModuleId}:${descriptor.fragment.entryPoint ?? ""}:${serializeConstants(descriptor.fragment.constants)}:${serializeColorTargets(descriptor.fragment.targets)}`;
  }

  const prim = descriptor.primitive;
  const primKey = prim
    ? `${prim.topology ?? "triangle-list"}:${prim.cullMode ?? "none"}:${prim.frontFace ?? "ccw"}:${prim.stripIndexFormat ?? ""}:${prim.unclippedDepth ? 1 : 0}`
    : "triangle-list:none:ccw::0";

  const dsKey = serializeDepthStencil(descriptor.depthStencil);
  const ms = descriptor.multisample;
  const msKey = ms
    ? `${ms.count ?? 1}:${ms.mask ?? 0xffffffff}:${ms.alphaToCoverageEnabled ? 1 : 0}`
    : "1:4294967295:0";

  return `${layoutKey}||V[${vsKey}]||F[${fsKey}]||P[${primKey}]||D[${dsKey}]||M[${msKey}]`;
}

/**
 * Returns a cached `GPURenderPipeline` on `device` matching `descriptor`,
 * calling `device.createRenderPipeline(descriptor)` once on first miss.
 */
export function getCachedPrimitiveRenderPipeline(
  device: GPUDevice,
  descriptor: GPURenderPipelineDescriptor,
): GPURenderPipeline {
  const cache = getDeviceCache(device);
  const key = buildPrimitiveRenderPipelineKey(device, descriptor);
  const existing = cache.pipelines.get(key);
  if (existing) {
    cache.stats.pipelineHits++;
    return existing;
  }
  cache.stats.pipelineMisses++;
  const pipeline = device.createRenderPipeline(descriptor);
  cache.pipelines.set(key, pipeline);
  return pipeline;
}

/**
 * Diagnostic cache stats for a `GPUDevice` (entries + hit/miss counts).
 */
export function getPrimitivePipelineCacheStats(device: GPUDevice): {
  shaderModules: number;
  bgls: number;
  pipelineLayouts: number;
  pipelines: number;
  shaderHits: number;
  shaderMisses: number;
  bglHits: number;
  bglMisses: number;
  layoutHits: number;
  layoutMisses: number;
  pipelineHits: number;
  pipelineMisses: number;
} {
  const cache = getDeviceCache(device);
  return {
    shaderModules: cache.shaderModules.size,
    bgls: cache.bgls.size,
    pipelineLayouts: cache.pipelineLayouts.size,
    pipelines: cache.pipelines.size,
    ...cache.stats,
  };
}
