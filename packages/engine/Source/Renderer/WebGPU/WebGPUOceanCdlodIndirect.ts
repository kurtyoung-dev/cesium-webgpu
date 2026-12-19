/// <reference types="@webgpu/types" />
/**
 * GPU indirect culling for the whole-Earth ellipsoidal CDLOD ocean: the
 * candidate, compacted-node and `DrawIndexedIndirect` argument buffers, the
 * cull uniform block, the reset and cull-and-compact compute pipelines
 * (`ShaderSourceId.OCEAN_CDLOD_INDIRECT`), and the per-frame cull dispatch.
 * Reached only when a draw asks for `gpuIndirectCull`; companion of
 * `WebGPUOceanCdlod.ts`.
 *
 * @private
 */
import { Cartesian3, EncodedCartesian3 } from "@cesium/core";
import OceanCdlodIndirectWGSL from "../../Shaders/WebGPU/Ocean/OceanCdlodIndirect.js";
import {
  CDLOD_INDIRECT_NODE_BUFFER_BYTES,
  CDLOD_MAX_INDIRECT_CANDIDATES,
  CDLOD_NODE_STRIDE_BYTES,
} from "../../Scene/EllipsoidalOceanQuadtree.js";
import {
  makeBindGroupLayout,
  Stage,
  storageBuffer,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import { safeDestroyGpuHandle } from "./WebGPUOceanLifecycle.js";
import {
  getOceanShaderModuleCache,
  type OceanCache,
} from "./WebGPUOceanComputeChain.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";

export interface OceanCdlodDrawOptions {
  gpuIndirectCull?: boolean;
  frameState?: unknown;
  occupancyTexture?: GPUTexture | GPUTextureView | null;
  renderPipelineOverride?: GPURenderPipeline;
  hullExclusionCount?: number;
}

const CDLOD_INDIRECT_ARGS_BYTES = 20;
const CDLOD_CULL_UNIFORM_BYTES = 160;
const CDLOD_INDIRECT_WORKGROUP_SIZE = 64;
const cdlodCullScratchViews = new WeakMap<
  ArrayBuffer,
  { u32: Uint32Array; f32: Float32Array }
>();
const CDLOD_WAVE_MARGIN_METERS = 40.0;
const CDLOD_MIN_WATER_OCCUPANCY = 0.05;
const CDLOD_INDIRECT_PASS_DESCRIPTOR: Readonly<GPUComputePassDescriptor> =
  Object.freeze({ label: "Ocean CDLOD indirect cull" });
const scratchCullCamEnc = {
  high: new Cartesian3(),
  low: new Cartesian3(),
};

function resolveOccupancyBinding(
  cache: OceanCache,
  raw: GPUTexture | GPUTextureView | null | undefined,
): { view: GPUTextureView; width: number; height: number } {
  if (raw && typeof (raw as GPUTexture).createView === "function") {
    const tex = raw as GPUTexture;
    return {
      view: tex.createView({ dimension: "2d" }),
      width: Math.max(1, tex.width | 0),
      height: Math.max(1, tex.height | 0),
    };
  }
  if (raw) {
    const viewObj = raw as GPUTextureView & {
      texture?: { width?: number; height?: number };
    };
    const w = viewObj.texture?.width ?? 0;
    const h = viewObj.texture?.height ?? 0;
    return { view: viewObj, width: w | 0, height: h | 0 };
  }
  return {
    view: cache.cdlodFallbackOccupancyView!,
    width: 0,
    height: 0,
  };
}

/**
 * Allocates the indirect-cull buffers, fallback occupancy texture, layout and
 * compute pipelines on top of the resources `ensureOceanCdlodResources`
 * already created for `cache`.
 */
export function ensureOceanCdlodIndirectCullResources(
  device: GPUDevice,
  cache: OceanCache,
): void {
  if (
    !cache.cdlodNodeBuffer ||
    cache.cdlodNodeBuffer.size < CDLOD_INDIRECT_NODE_BUFFER_BYTES
  ) {
    safeDestroyGpuHandle(cache.cdlodNodeBuffer);
    cache.cdlodNodeBuffer = device.createBuffer({
      label: "Ocean CDLOD nodes (indirect compact)",
      size: CDLOD_INDIRECT_NODE_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    cache.cdlodBindGroup = null;
    cache.cdlodBindGroups = [null, null];
    if (cache.cdlodSliceSlots) {
      for (const slot of cache.cdlodSliceSlots.values()) {
        slot.bindGroup = null;
        slot.bindGroups = [null, null];
      }
    }
    cache.cdlodIndirectBindGroup = null;
  }

  if (!cache.cdlodCandidateBuffer) {
    cache.cdlodCandidateBuffer = device.createBuffer({
      label: "Ocean CDLOD candidate nodes",
      size: CDLOD_INDIRECT_NODE_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.cdlodIndirectArgsBuffer) {
    cache.cdlodIndirectArgsBuffer = device.createBuffer({
      label: "Ocean CDLOD DrawIndexedIndirectArgs",
      size: CDLOD_INDIRECT_ARGS_BYTES,
      usage:
        GPUBufferUsage.INDIRECT |
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
  }
  if (!cache.cdlodCullUniformBuffer) {
    cache.cdlodCullUniformBuffer = device.createBuffer({
      label: "Ocean CDLOD cull params",
      size: CDLOD_CULL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }
  if (!cache.cdlodCullUniformScratch) {
    cache.cdlodCullUniformScratch = new ArrayBuffer(CDLOD_CULL_UNIFORM_BYTES);
  }
  if (!cache.cdlodFallbackOccupancyTex || !cache.cdlodFallbackOccupancyView) {
    const tex = device.createTexture({
      label: "Ocean CDLOD fallback occupancy",
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: tex },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1, depthOrArrayLayers: 1 },
    );
    cache.cdlodFallbackOccupancyTex = tex;
    cache.cdlodFallbackOccupancyView = tex.createView({ dimension: "2d" });
  }
  if (!cache.cdlodIndirectBGL) {
    cache.cdlodIndirectBGL = makeBindGroupLayout(
      device,
      "Ocean CDLOD indirect cull BGL",
      [
        storageBuffer(0, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
        storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
        uniformBuffer(3, Stage.COMPUTE),
        textureEntry(4, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      ],
    );
  }
  if (!cache.cdlodIndirectResetPipeline || !cache.cdlodIndirectCullPipeline) {
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [cache.cdlodIndirectBGL],
    });
    const module = getOceanShaderModuleCache(device).getOrCreate(
      ShaderSourceId.OCEAN_CDLOD_INDIRECT,
      OceanCdlodIndirectWGSL,
      0,
      "Ocean CDLOD indirect cull",
    );
    cache.cdlodIndirectResetPipeline = device.createComputePipeline({
      label: "Ocean CDLOD indirect reset pipeline",
      layout,
      compute: { module, entryPoint: "resetCdlodIndirectArgs" },
    });
    cache.cdlodIndirectCullPipeline = device.createComputePipeline({
      label: "Ocean CDLOD indirect cull pipeline",
      layout,
      compute: { module, entryPoint: "cullAndCompactCdlodNodes" },
    });
  }
}

/**
 * Pre-warms Ocean CDLOD indirect reset + cull compute pipelines via
 * `createComputePipelineAsync` so first-frame cull hits precompiled pipelines.
 */
export function warmOceanCdlodIndirectPipelinesAsync(
  device: GPUDevice,
  cache: OceanCache,
): Promise<void> {
  if (
    typeof device.createComputePipelineAsync !== "function" ||
    (cache.cdlodIndirectResetPipeline && cache.cdlodIndirectCullPipeline)
  ) {
    return Promise.resolve();
  }
  if (!cache.cdlodIndirectBGL) {
    cache.cdlodIndirectBGL = makeBindGroupLayout(
      device,
      "Ocean CDLOD indirect cull BGL",
      [
        storageBuffer(0, Stage.COMPUTE, { readOnly: true }),
        storageBuffer(1, Stage.COMPUTE, { readOnly: false }),
        storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
        uniformBuffer(3, Stage.COMPUTE),
        textureEntry(4, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      ],
    );
  }
  const layout = device.createPipelineLayout({
    bindGroupLayouts: [cache.cdlodIndirectBGL],
  });
  const module = getOceanShaderModuleCache(device).getOrCreate(
    ShaderSourceId.OCEAN_CDLOD_INDIRECT,
    OceanCdlodIndirectWGSL,
    0,
    "Ocean CDLOD indirect cull",
  );
  const pReset = device
    .createComputePipelineAsync({
      label: "Ocean CDLOD indirect reset pipeline",
      layout,
      compute: { module, entryPoint: "resetCdlodIndirectArgs" },
    })
    .then((p) => {
      if (!cache.cdlodIndirectResetPipeline) {
        cache.cdlodIndirectResetPipeline = p;
      }
    })
    .catch(() => {});
  const pCull = device
    .createComputePipelineAsync({
      label: "Ocean CDLOD indirect cull pipeline",
      layout,
      compute: { module, entryPoint: "cullAndCompactCdlodNodes" },
    })
    .then((p) => {
      if (!cache.cdlodIndirectCullPipeline) {
        cache.cdlodIndirectCullPipeline = p;
      }
    })
    .catch(() => {});
  return Promise.all([pReset, pCull]).then(() => {});
}

export function recordOceanCdlodIndirectCull(
  device: GPUDevice,
  cache: OceanCache,
  wgpuContext: WebGPUContext,
  nodeData: Float32Array,
  candidateCount: number,
  options: OceanCdlodDrawOptions,
): void {
  ensureOceanCdlodIndirectCullResources(device, cache);
  const clampedCandidates = Math.min(
    CDLOD_MAX_INDIRECT_CANDIDATES,
    Math.max(1, candidateCount | 0),
  );
  const uploadBytes = Math.min(
    nodeData.byteLength,
    clampedCandidates * CDLOD_NODE_STRIDE_BYTES,
  );
  device.queue.writeBuffer(
    cache.cdlodCandidateBuffer!,
    0,
    nodeData.buffer as ArrayBuffer,
    nodeData.byteOffset,
    uploadBytes,
  );

  const occ = resolveOccupancyBinding(cache, options.occupancyTexture);
  if (
    !cache.cdlodIndirectBindGroup ||
    cache._lastCdlodOccupancyView !== occ.view
  ) {
    cache.cdlodIndirectBindGroup = device.createBindGroup({
      label: "Ocean CDLOD indirect cull BG",
      layout: cache.cdlodIndirectBGL!,
      entries: [
        { binding: 0, resource: { buffer: cache.cdlodCandidateBuffer! } },
        { binding: 1, resource: { buffer: cache.cdlodNodeBuffer! } },
        { binding: 2, resource: { buffer: cache.cdlodIndirectArgsBuffer! } },
        { binding: 3, resource: { buffer: cache.cdlodCullUniformBuffer! } },
        { binding: 4, resource: occ.view },
      ],
    });
    cache._lastCdlodOccupancyView = occ.view;
  }

  const scratch = cache.cdlodCullUniformScratch!;
  let views = cdlodCullScratchViews.get(scratch);
  if (!views) {
    views = { u32: new Uint32Array(scratch), f32: new Float32Array(scratch) };
    cdlodCullScratchViews.set(scratch, views);
  }
  const { u32, f32 } = views;
  u32.fill(0);
  const fs = options.frameState as
    | {
        camera?: { positionWC?: Cartesian3 };
        cullingVolume?: {
          planes?: ReadonlyArray<{
            x: number;
            y: number;
            z: number;
            w: number;
          }>;
        };
      }
    | undefined;
  const rawCam =
    fs?.camera?.positionWC ??
    (
      wgpuContext.uniformState as unknown as {
        cameraPosition?: Cartesian3;
      }
    )?.cameraPosition;
  const camX = rawCam?.x ?? 0.0;
  const camY = rawCam?.y ?? 0.0;
  const camZ = rawCam?.z ?? 0.0;
  if (rawCam) {
    EncodedCartesian3.fromCartesian(rawCam, scratchCullCamEnc);
  } else {
    scratchCullCamEnc.high.x = 0.0;
    scratchCullCamEnc.high.y = 0.0;
    scratchCullCamEnc.high.z = 0.0;
    scratchCullCamEnc.low.x = 0.0;
    scratchCullCamEnc.low.y = 0.0;
    scratchCullCamEnc.low.z = 0.0;
  }

  const rawPlanes = fs?.cullingVolume?.planes ?? [];
  const planeCount = Math.min(6, rawPlanes.length);
  u32[0] = clampedCandidates;
  u32[1] = CDLOD_MAX_INDIRECT_CANDIDATES;
  u32[2] = cache.cdlodGridIndexCount ?? 0;
  u32[3] = planeCount;
  u32[4] = rawCam ? 1 : 0;
  u32[5] = 1;
  u32[6] = occ.width;
  u32[7] = occ.height;
  f32[8] = scratchCullCamEnc.high.x;
  f32[9] = scratchCullCamEnc.high.y;
  f32[10] = scratchCullCamEnc.high.z;
  f32[11] = CDLOD_WAVE_MARGIN_METERS;
  f32[12] = scratchCullCamEnc.low.x;
  f32[13] = scratchCullCamEnc.low.y;
  f32[14] = scratchCullCamEnc.low.z;
  f32[15] = CDLOD_MIN_WATER_OCCUPANCY;

  for (let i = 0; i < planeCount; i++) {
    const pl = rawPlanes[i]!;
    const len = Math.hypot(pl.x, pl.y, pl.z);
    const invLen = len > 1.0e-12 ? 1.0 / len : 1.0;
    const nx = pl.x * invLen;
    const ny = pl.y * invLen;
    const nz = pl.z * invLen;
    const dRte = (pl.x * camX + pl.y * camY + pl.z * camZ + pl.w) * invLen;
    const base = 16 + i * 4;
    f32[base] = nx;
    f32[base + 1] = ny;
    f32[base + 2] = nz;
    f32[base + 3] = dRte;
  }
  device.queue.writeBuffer(cache.cdlodCullUniformBuffer!, 0, scratch);

  const frameEncoder = getAvailableFrameCommandEncoder(wgpuContext);
  const enc =
    frameEncoder ??
    device.createCommandEncoder({ label: "Ocean CDLOD indirect cull" });
  const pass = enc.beginComputePass(
    wgpuContext.withComputePassTimestamps?.(CDLOD_INDIRECT_PASS_DESCRIPTOR) ??
      CDLOD_INDIRECT_PASS_DESCRIPTOR,
  );
  pass.setPipeline(cache.cdlodIndirectResetPipeline!);
  pass.setBindGroup(0, cache.cdlodIndirectBindGroup!);
  pass.dispatchWorkgroups(1, 1, 1);
  pass.setPipeline(cache.cdlodIndirectCullPipeline!);
  pass.setBindGroup(0, cache.cdlodIndirectBindGroup!);
  pass.dispatchWorkgroups(
    Math.ceil(clampedCandidates / CDLOD_INDIRECT_WORKGROUP_SIZE),
    1,
    1,
  );
  pass.end();
  if (!frameEncoder) {
    device.queue.submit([enc.finish()]);
  }
}
