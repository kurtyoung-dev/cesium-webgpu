/// <reference types="@webgpu/types" />
import { BoundingSphere, Cartesian3, EncodedCartesian3 } from "@cesium/core";
import Pass from "../Pass.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import {
  validateInstancedDrawBuffer,
  type CollectionRenderCache,
} from "./WebGPUCollectionRendererBase.js";
import type WebGPUCollectionCameraUB from "./WebGPUCollectionCameraUB.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";

export interface CloudCache extends CollectionRenderCache {
  quadVertexBuffer: GPUBuffer | null;
  instanceBuffer: GPUBuffer | null;
  compactedInstanceBuffer?: GPUBuffer | null;
  uniformBuffer: GPUBuffer | null;
  pipeline: GPURenderPipeline | null;
  shaderModule: GPUShaderModule | null;
  bindGroup: GPUBindGroup | null;
  bindGroupLayout?: GPUBindGroupLayout | null;
  cameraUB?: WebGPUCollectionCameraUB;
  noiseTexture: GPUTexture | null;
  noiseTextureView: GPUTextureView | null;
  sampler: GPUSampler | null;
  instanceCount: number;
  activeDrawInstanceCount?: number;
  activeVertexBuffer?: GPUBuffer | null;
  command: CesiumAnyDrawCommand | null;
  initialized: boolean;
  lastCloudCount: number;
  pipelineRequestPending: boolean;
  pipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  instanceData: Float32Array | null;
  prevInstanceData: Float32Array | null;
  compactedStagingData?: Float32Array | null;
  compactedPrevData?: Float32Array | null;
  prevInstanceBuffer: GPUBuffer | null;
  velocityPipeline: GPURenderPipeline | null;
  velocityPipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  velocityPipelineRequestPending: boolean;
  instanceDataRevision: number;
  prevBufferRevision: number | undefined;
  lastStaticFrame?: boolean;
}

interface CloudInstanceLike {
  show?: boolean;
  position?: CesiumCartesian3;
  scale?: CesiumCartesian2;
  brightness?: number;
  slice?: number;
  color?: CesiumColor;
  maximumSize?: CesiumCartesian3;
  _prevHighX?: number;
  _prevHighY?: number;
  _prevHighZ?: number;
  _prevLowX?: number;
  _prevLowY?: number;
  _prevLowZ?: number;
  _hasPrevSplit?: boolean;
  _priorHighX?: number;
  _priorHighY?: number;
  _priorHighZ?: number;
  _priorLowX?: number;
  _priorLowY?: number;
  _priorLowZ?: number;
  _hasPriorSplit?: boolean;
  _prevCommitFrame?: number;
}

const NOISE_TEX_SLICE = 64;
const NOISE_TEX_ROWS = 4;
const NOISE_TEX_DETAIL = 8.0;
const scratchEnc = { high: new Cartesian3(), low: new Cartesian3() };

export function createCloudNoiseTexture(device: GPUDevice): {
  texture: GPUTexture;
  view: GPUTextureView;
} {
  const SLICE = NOISE_TEX_SLICE;
  const ROWS = NOISE_TEX_ROWS;
  const DETAIL = NOISE_TEX_DETAIL;
  const width = (SLICE * SLICE) / ROWS;
  const height = SLICE * ROWS;
  const invRows = 1.0 / ROWS;
  const wrapRange = SLICE / DETAIL;
  const data = new Uint8Array(width * height * 4);

  const fract = (x: number): number => x - Math.floor(x);
  const glslMod = (x: number, y: number): number => x - y * Math.floor(x / y);
  const wrap = (v: number, r: number): number => {
    if (v < 0) {
      const m = glslMod(Math.abs(v), r);
      return glslMod(r - m, r);
    }
    return glslMod(v, r);
  };

  const wr = Math.round(wrapRange);
  const cellPts = new Float32Array(wr * wr * wr * 3);
  for (let cz = 0; cz < wr; cz++) {
    for (let cy = 0; cy < wr; cy++) {
      for (let cx = 0; cx < wr; cx++) {
        const d1 = cx * 127.1 + cy * 311.7 + cz * 932.8;
        const d2 = cx * 269.5 + cy * 183.3 + cz * 421.4;
        const b = ((cz * wr + cy) * wr + cx) * 3;
        cellPts[b] = fract(Math.sin(d1 - d2));
        cellPts[b + 1] = fract(Math.cos(d1 * d2));
        cellPts[b + 2] = fract(d1 * d2);
      }
    }
  }

  const worley = (px: number, py: number, pz: number, freq: number): number => {
    const Px = px * freq;
    const Py = py * freq;
    const Pz = pz * freq;
    const ccx = Math.floor(Px);
    const ccy = Math.floor(Py);
    const ccz = Math.floor(Pz);
    const fx = Px - ccx;
    const fy = Py - ccy;
    const fz = Pz - ccz;
    let shortest = 1000.0;
    for (let oz = -1; oz <= 1; oz++) {
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const cellx = wrap(ccx + ox, wrapRange);
          const celly = wrap(ccy + oy, wrapRange);
          const cellz = wrap(ccz + oz, wrapRange);
          const b = ((cellz * wr + celly) * wr + cellx) * 3;
          const dx = fx - (ox + cellPts[b]);
          const dy = fy - (oy + cellPts[b + 1]);
          const dz = fz - (oz + cellPts[b + 2]);
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d < shortest) {
            shortest = d;
          }
        }
      }
    }
    return shortest;
  };

  const worleyFBM = (
    px: number,
    py: number,
    pz: number,
    scale: number,
  ): number => {
    let noise = 0.0;
    let freq = 1.0;
    let persistence = 0.625;
    for (let i = 0; i < 3; i++) {
      noise +=
        worley(px * scale, py * scale, pz * scale, freq * scale) * persistence;
      persistence *= 0.5;
      freq *= 2.0;
    }
    return noise;
  };

  const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

  for (let py = 0; py < height; py++) {
    const y = glslMod(py, SLICE);
    const sliceRow = Math.floor(py / SLICE);
    for (let px = 0; px < width; px++) {
      const x = glslMod(px, SLICE);
      const z = Math.floor(px / SLICE) + sliceRow * invRows * SLICE;
      const posx = x / DETAIL;
      const posy = y / DETAIL;
      const posz = z / DETAIL;
      const idx = (py * width + px) * 4;
      data[idx] = Math.round(clamp01(worleyFBM(posx, posy, posz, 1.0)) * 255);
      data[idx + 1] = Math.round(
        clamp01(worleyFBM(posx, posy, posz, 2.0)) * 255,
      );
      data[idx + 2] = Math.round(
        clamp01(worleyFBM(posx, posy, posz, 3.0)) * 255,
      );
      data[idx + 3] = 255;
    }
  }

  const texture = device.createTexture({
    size: { width, height },
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture },
    data,
    { bytesPerRow: width * 4 },
    { width, height },
  );
  return { texture, view: texture.createView() };
}

export function createCloudQuadVB(device: GPUDevice): GPUBuffer {
  const v = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
  const buf = device.createBuffer({
    size: v.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buf, 0, v);
  return buf;
}

function packSingleCloudSlot(
  cloud: CloudInstanceLike,
  data: Float32Array,
  off: number,
  prevOut?: Float32Array,
  frameNumber?: number,
): void {
  const pos = cloud.position || Cartesian3.ZERO;
  EncodedCartesian3.fromCartesian(pos, scratchEnc);
  const hx = scratchEnc.high.x;
  const hy = scratchEnc.high.y;
  const hz = scratchEnc.high.z;
  const lx = scratchEnc.low.x;
  const ly = scratchEnc.low.y;
  const lz = scratchEnc.low.z;
  data[off] = hx;
  data[off + 1] = hy;
  data[off + 2] = hz;
  data[off + 3] = lx;
  data[off + 4] = ly;
  data[off + 5] = lz;
  const sx = cloud.scale?.x ?? 20.0;
  const sy = cloud.scale?.y ?? 12.0;
  data[off + 6] = sx;
  data[off + 7] = sy;
  data[off + 8] = cloud.brightness ?? 1.0;
  data[off + 9] = cloud.slice ?? -1.0;
  const c = cloud.color;
  data[off + 10] = c?.red ?? 1.0;
  data[off + 11] = c?.green ?? 1.0;
  data[off + 12] = c?.blue ?? 1.0;
  data[off + 13] = c?.alpha ?? 0.8;
  const ms = cloud.maximumSize;
  data[off + 14] = ms?.x ?? sx;
  data[off + 15] = ms?.y ?? sy;
  data[off + 16] = ms?.z ?? Math.min(sx, sy) / 1.5;

  if (typeof frameNumber === "number") {
    if (cloud._prevCommitFrame !== frameNumber) {
      if (cloud._hasPrevSplit) {
        cloud._priorHighX = cloud._prevHighX!;
        cloud._priorHighY = cloud._prevHighY!;
        cloud._priorHighZ = cloud._prevHighZ!;
        cloud._priorLowX = cloud._prevLowX!;
        cloud._priorLowY = cloud._prevLowY!;
        cloud._priorLowZ = cloud._prevLowZ!;
        cloud._hasPriorSplit = true;
      } else {
        cloud._hasPriorSplit = false;
      }
      cloud._prevHighX = hx;
      cloud._prevHighY = hy;
      cloud._prevHighZ = hz;
      cloud._prevLowX = lx;
      cloud._prevLowY = ly;
      cloud._prevLowZ = lz;
      cloud._hasPrevSplit = true;
      cloud._prevCommitFrame = frameNumber;
    }
    if (prevOut) {
      if (cloud._hasPriorSplit) {
        prevOut[off] = cloud._priorHighX!;
        prevOut[off + 1] = cloud._priorHighY!;
        prevOut[off + 2] = cloud._priorHighZ!;
        prevOut[off + 3] = cloud._priorLowX!;
        prevOut[off + 4] = cloud._priorLowY!;
        prevOut[off + 5] = cloud._priorLowZ!;
      } else {
        prevOut[off] = hx;
        prevOut[off + 1] = hy;
        prevOut[off + 2] = hz;
        prevOut[off + 3] = lx;
        prevOut[off + 4] = ly;
        prevOut[off + 5] = lz;
      }
    }
    return;
  }

  if (prevOut) {
    if (cloud._hasPrevSplit) {
      prevOut[off] = cloud._prevHighX!;
      prevOut[off + 1] = cloud._prevHighY!;
      prevOut[off + 2] = cloud._prevHighZ!;
      prevOut[off + 3] = cloud._prevLowX!;
      prevOut[off + 4] = cloud._prevLowY!;
      prevOut[off + 5] = cloud._prevLowZ!;
    } else {
      prevOut[off] = hx;
      prevOut[off + 1] = hy;
      prevOut[off + 2] = hz;
      prevOut[off + 3] = lx;
      prevOut[off + 4] = ly;
      prevOut[off + 5] = lz;
    }
  }
  cloud._prevHighX = hx;
  cloud._prevHighY = hy;
  cloud._prevHighZ = hz;
  cloud._prevLowX = lx;
  cloud._prevLowY = ly;
  cloud._prevLowZ = lz;
  cloud._hasPrevSplit = true;
}

export function buildCloudInstanceBuffer(
  device: GPUDevice,
  collection: CesiumObjectWithWebGPUCache,
  frameNumber?: number,
): { buffer: GPUBuffer; count: number; instanceData: Float32Array } {
  const clouds = collection._clouds || [];
  const count = clouds.length || collection.length || 0;
  if (count === 0) {
    return {
      buffer: device.createBuffer({ size: 48, usage: GPUBufferUsage.VERTEX }),
      count: 0,
      instanceData: new Float32Array(0),
    };
  }
  const data = new Float32Array(count * 17);
  let visibleCount = 0;
  for (let i = 0; i < count; i++) {
    const rawCloud =
      clouds[i] || (collection.get ? collection.get(i) : undefined);
    if (!rawCloud) {
      continue;
    }
    const cloud = rawCloud as CloudInstanceLike;
    if (cloud.show === false) {
      continue;
    }
    packSingleCloudSlot(cloud, data, visibleCount * 17, undefined, frameNumber);
    visibleCount++;
  }
  const buffer = device.createBuffer({
    size: data.byteLength,
    usage:
      GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  });
  device.queue.writeBuffer(buffer, 0, data);
  return { buffer, count: visibleCount, instanceData: data };
}

/**
 * Updates the active WebGPU cloud vertex buffer and draw count using the
 * collection's ECEF `CloudOctreeIndex` when octree culling is active, keeping
 * previous-frame motion-vector slot correspondence exact on both static and
 * animated frames.
 */
export function selectActiveCloudInstanceStream(
  device: GPUDevice,
  collection: CesiumObjectWithWebGPUCache,
  frameState: CesiumFrameState,
  cache: CloudCache,
  hasDirtyEdits: boolean,
): {
  vertexBuffer: GPUBuffer | null;
  drawCount: number;
  boundingSphere?: BoundingSphere;
} {
  const octree = (
    collection as unknown as {
      _octreeIndex?: {
        isOctreeActive: boolean;
        boundingSphere?: BoundingSphere;
        collectVisibleIndices: (
          clouds: readonly unknown[],
          cv?: unknown,
          occ?: unknown,
        ) => readonly number[];
      };
      cull?: boolean;
    }
  )._octreeIndex;
  const cullEnabled =
    (collection as unknown as { cull?: boolean }).cull !== false;
  const cullingVolume = (frameState as unknown as { cullingVolume?: unknown })
    .cullingVolume;
  const occluder = (frameState as unknown as { occluder?: unknown }).occluder;

  if (!octree || !octree.isOctreeActive || !cullEnabled || !cullingVolume) {
    cache.activeVertexBuffer = cache.instanceBuffer;
    cache.activeDrawInstanceCount = cache.instanceCount;
    cache.lastStaticFrame = !hasDirtyEdits;
    return {
      vertexBuffer: cache.instanceBuffer,
      drawCount: cache.instanceCount,
      boundingSphere: octree?.boundingSphere,
    };
  }

  const clouds = collection._clouds || [];
  const visibleIndices = octree.collectVisibleIndices(
    clouds,
    cullingVolume,
    occluder,
  );
  const visCount = visibleIndices.length;
  if (visCount === cache.instanceCount) {
    cache.activeVertexBuffer = cache.instanceBuffer;
    cache.activeDrawInstanceCount = cache.instanceCount;
    cache.lastStaticFrame = !hasDirtyEdits;
    return {
      vertexBuffer: cache.instanceBuffer,
      drawCount: cache.instanceCount,
      boundingSphere: octree.boundingSphere,
    };
  }
  if (visCount === 0) {
    cache.activeVertexBuffer = cache.instanceBuffer;
    cache.activeDrawInstanceCount = 0;
    cache.lastStaticFrame = !hasDirtyEdits;
    return {
      vertexBuffer: cache.instanceBuffer,
      drawCount: 0,
      boundingSphere: octree.boundingSphere,
    };
  }

  const capFloats = Math.max(clouds.length, visCount) * 17;
  if (
    !cache.compactedStagingData ||
    cache.compactedStagingData.length < capFloats
  ) {
    cache.compactedStagingData = new Float32Array(capFloats);
  }
  if (
    hasDirtyEdits &&
    (!cache.compactedPrevData || cache.compactedPrevData.length < capFloats)
  ) {
    cache.compactedPrevData = new Float32Array(capFloats);
  }
  const capBytes = capFloats * 4;
  if (
    !cache.compactedInstanceBuffer ||
    cache.compactedInstanceBuffer.size < capBytes
  ) {
    cache.compactedInstanceBuffer?.destroy();
    cache.compactedInstanceBuffer = device.createBuffer({
      label: "Cloud octree compacted instances",
      size: capBytes,
      usage:
        GPUBufferUsage.VERTEX |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
  }

  const staging = cache.compactedStagingData;
  const prevStaging = hasDirtyEdits ? cache.compactedPrevData : undefined;
  for (let k = 0; k < visCount; k++) {
    const cloud = clouds[visibleIndices[k]!] as CloudInstanceLike | undefined;
    if (!cloud) {
      continue;
    }
    packSingleCloudSlot(
      cloud,
      staging,
      k * 17,
      prevStaging,
      frameState.frameNumber,
    );
  }
  device.queue.writeBuffer(
    cache.compactedInstanceBuffer,
    0,
    staging.buffer,
    staging.byteOffset,
    visCount * 68,
  );
  if (hasDirtyEdits && prevStaging) {
    cache.prevInstanceData = prevStaging;
  }
  cache.activeVertexBuffer = cache.compactedInstanceBuffer;
  cache.activeDrawInstanceCount = visCount;
  cache.lastStaticFrame = !hasDirtyEdits;
  return {
    vertexBuffer: cache.compactedInstanceBuffer,
    drawCount: visCount,
    boundingSphere: octree.boundingSphere,
  };
}

export function tryResolveCloudPipeline(
  device: GPUDevice,
  pipelineCache: WebGPURenderPipelineCache | null | undefined,
  cache: CloudCache,
): boolean {
  if (cache.pipeline) {
    return true;
  }
  const desc = cache.pipelineDescriptor;
  if (!desc) {
    return false;
  }
  if (pipelineCache) {
    const sync = pipelineCache.getPipelineSync(desc);
    if (sync) {
      cache.pipeline = sync;
      cache.pipelineRequestPending = false;
      return true;
    }
    if (!cache.pipelineRequestPending) {
      cache.pipelineRequestPending = true;
      pipelineCache
        .getPipeline(desc)
        .then((p) => {
          cache.pipeline = p;
          cache.pipelineRequestPending = false;
        })
        .catch(() => {
          cache.pipelineRequestPending = false;
        });
    }
    return false;
  }
  if (typeof device.createRenderPipelineAsync === "function") {
    if (!cache.pipelineRequestPending) {
      cache.pipelineRequestPending = true;
      void device
        .createRenderPipelineAsync({
          label: desc.name,
          layout: desc.layout ?? "auto",
          vertex: {
            module: desc.vertex.module,
            entryPoint: desc.vertex.entryPoint,
            buffers: desc.vertex.buffers,
          },
          fragment: desc.fragment
            ? {
                module: desc.fragment.module,
                entryPoint: desc.fragment.entryPoint,
                targets: desc.fragment.targets,
              }
            : undefined,
          primitive: desc.primitive,
          depthStencil: resolveSceneDepthStencil(device, desc.depthStencil),
          multisample: desc.multisample,
        })
        .then((p) => {
          cache.pipeline = p;
          cache.pipelineRequestPending = false;
        })
        .catch(() => {
          cache.pipelineRequestPending = false;
        });
    }
    return false;
  }
  cache.pipeline = device.createRenderPipeline({
    label: desc.name,
    layout: desc.layout ?? "auto",
    vertex: {
      module: desc.vertex.module,
      entryPoint: desc.vertex.entryPoint,
      buffers: desc.vertex.buffers,
    },
    fragment: desc.fragment
      ? {
          module: desc.fragment.module,
          entryPoint: desc.fragment.entryPoint,
          targets: desc.fragment.targets,
        }
      : undefined,
    primitive: desc.primitive,
    depthStencil: resolveSceneDepthStencil(device, desc.depthStencil),
    multisample: desc.multisample,
  });
  return true;
}

export function attachCloudVelocityCommand(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  cache: CloudCache,
): void {
  const taaEnabledThisFrame = frameState.taaEnabled === true;
  if (!taaEnabledThisFrame && !cache.prevInstanceBuffer) {
    if (cache.command) {
      (cache.command as { velocityCommand?: unknown }).velocityCommand =
        undefined;
    }
    return;
  }
  const activeVB = cache.activeVertexBuffer ?? cache.instanceBuffer;
  const activeCount = cache.activeDrawInstanceCount ?? cache.instanceCount;
  if (!activeVB || activeCount === 0) {
    if (cache.command) {
      (cache.command as { velocityCommand?: unknown }).velocityCommand =
        undefined;
    }
    return;
  }

  const isCompacted = activeVB === cache.compactedInstanceBuffer;
  const isStatic = cache.lastStaticFrame === true;
  let prevSlotBuffer: GPUBuffer;

  if (isStatic && isCompacted) {
    // Static clouds under dynamic frustum culling: current and previous split
    // positions are identical for every visible slot, so binding the compacted
    // buffer directly to slot 2 avoids both GPU copies and slot-order mismatch.
    prevSlotBuffer = activeVB;
  } else {
    const requiredBytes = activeCount * 68;
    if (
      !cache.prevInstanceBuffer ||
      cache.prevInstanceBuffer.size < requiredBytes
    ) {
      cache.prevInstanceBuffer?.destroy();
      cache.prevInstanceBuffer = device.createBuffer({
        label: "Cloud prev instances",
        size: requiredBytes,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      cache.prevBufferRevision = undefined;
    }
    const prevSrc = cache.prevInstanceData;
    const isIdentity = prevSrc === cache.instanceData && !isCompacted;
    if (isIdentity && cache.prevInstanceBuffer.size >= requiredBytes) {
      if (cache.prevBufferRevision !== cache.instanceDataRevision) {
        const encoder = device.createCommandEncoder({
          label: "Cloud prev identity-seed",
        });
        encoder.copyBufferToBuffer(
          activeVB,
          0,
          cache.prevInstanceBuffer,
          0,
          requiredBytes,
        );
        device.queue.submit([encoder.finish()]);
        cache.prevBufferRevision = cache.instanceDataRevision;
      }
    } else if (prevSrc && prevSrc.byteLength >= requiredBytes) {
      device.queue.writeBuffer(
        cache.prevInstanceBuffer,
        0,
        prevSrc.buffer,
        prevSrc.byteOffset,
        requiredBytes,
      );
      cache.prevBufferRevision = undefined;
    } else {
      const encoder = device.createCommandEncoder({
        label: "Cloud prev seed",
      });
      encoder.copyBufferToBuffer(
        activeVB,
        0,
        cache.prevInstanceBuffer,
        0,
        requiredBytes,
      );
      device.queue.submit([encoder.finish()]);
      cache.prevBufferRevision = undefined;
    }
    prevSlotBuffer = cache.prevInstanceBuffer;
  }

  if (!cache.velocityPipelineDescriptor && cache.shaderModule) {
    const layout = cache.pipelineDescriptor?.layout;
    if (layout) {
      cache.velocityPipelineDescriptor = {
        name: `CloudCollection velocity pipeline [ld=${
          (cache as unknown as { _logDepthEnabled?: boolean })
            ._logDepthEnabled === true
            ? 1
            : 0
        }]`,
        layout,
        vertex: {
          module: cache.shaderModule,
          entryPoint: "vertexVelocityMain",
          buffers: [
            {
              arrayStride: 8,
              stepMode: "vertex" as GPUVertexStepMode,
              attributes: [
                {
                  shaderLocation: 0,
                  offset: 0,
                  format: "float32x2" as GPUVertexFormat,
                },
              ],
            },
            {
              arrayStride: 68,
              stepMode: "instance" as GPUVertexStepMode,
              attributes: [
                {
                  shaderLocation: 1,
                  offset: 0,
                  format: "float32x3" as GPUVertexFormat,
                },
                {
                  shaderLocation: 2,
                  offset: 12,
                  format: "float32x3" as GPUVertexFormat,
                },
                {
                  shaderLocation: 3,
                  offset: 24,
                  format: "float32x4" as GPUVertexFormat,
                },
                {
                  shaderLocation: 4,
                  offset: 40,
                  format: "float32x4" as GPUVertexFormat,
                },
              ],
            },
            {
              arrayStride: 68,
              stepMode: "instance" as GPUVertexStepMode,
              attributes: [
                {
                  shaderLocation: 5,
                  offset: 0,
                  format: "float32x3" as GPUVertexFormat,
                },
                {
                  shaderLocation: 6,
                  offset: 12,
                  format: "float32x3" as GPUVertexFormat,
                },
              ],
            },
          ],
        },
        fragment: {
          module: cache.shaderModule,
          entryPoint: "fragmentVelocityMain",
          targets: [{ format: "rg16float" as GPUTextureFormat }],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: {
          format: "depth24plus-stencil8",
          depthWriteEnabled: false,
          depthCompare: "less-equal",
        },
      };
    }
  }
  if (
    !cache.velocityPipeline &&
    cache.velocityPipelineDescriptor &&
    !cache.velocityPipelineRequestPending
  ) {
    const ctxAny = context as unknown as {
      webgpuPipelineCache?: WebGPURenderPipelineCache | null;
    };
    const pipelineCache = ctxAny.webgpuPipelineCache ?? null;
    if (pipelineCache) {
      const sync = pipelineCache.getPipelineSync(
        cache.velocityPipelineDescriptor,
      );
      if (sync) {
        cache.velocityPipeline = sync;
      } else {
        cache.velocityPipelineRequestPending = true;
        pipelineCache
          .getPipeline(cache.velocityPipelineDescriptor)
          .then((p) => {
            cache.velocityPipeline = p;
            cache.velocityPipelineRequestPending = false;
          })
          .catch(() => {
            cache.velocityPipelineRequestPending = false;
          });
      }
    } else {
      const desc = cache.velocityPipelineDescriptor;
      cache.velocityPipeline = device.createRenderPipeline({
        label: desc.name,
        layout: desc.layout ?? "auto",
        vertex: {
          module: desc.vertex.module,
          entryPoint: desc.vertex.entryPoint,
          buffers: desc.vertex.buffers,
        },
        fragment: desc.fragment
          ? {
              module: desc.fragment.module,
              entryPoint: desc.fragment.entryPoint,
              targets: desc.fragment.targets,
            }
          : undefined,
        primitive: desc.primitive,
        depthStencil: resolveSceneDepthStencil(device, desc.depthStencil),
      });
    }
  }

  if (
    cache.command &&
    cache.velocityPipeline &&
    prevSlotBuffer &&
    cache.quadVertexBuffer
  ) {
    const safeVelocityInstanceCount = validateInstancedDrawBuffer(
      activeVB,
      activeCount,
      68,
      "CloudCollection velocity",
    );
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      new WebGPUDrawCommand({
        pipeline: cache.velocityPipeline,
        bindGroups: [cache.bindGroup],
        vertexBuffers: [cache.quadVertexBuffer, activeVB, prevSlotBuffer],
        vertexCount: 6,
        instanceCount: safeVelocityInstanceCount,
        pass: Pass.TRANSLUCENT,
      });
  } else if (cache.command) {
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      undefined;
  }

  if (cache.instanceData) {
    cache.prevInstanceData = cache.instanceData;
  }
}
