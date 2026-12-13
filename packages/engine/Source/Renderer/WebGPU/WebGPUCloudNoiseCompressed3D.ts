/// <reference types="@webgpu/types" />
/**
 * Compressed 3D sliced cloud-noise encoder (`Wave 14A` + `Wave 3` lifecycle).
 *
 * Uses `texture-compression-bc-sliced-3d` (with `astc-sliced-3d` detection) to
 * pack uncompressed 3D cloud-noise volumes and their complete mip chains into
 * GPU-native 16-byte/block 3D compressed textures, caching the compute pipeline
 * per device and releasing transient staging/uniform buffers after GPU work.
 *
 * @module WebGPUCloudNoiseCompressed3D
 */

import CloudNoiseBc3SliceEncodeWGSL from "../../Shaders/WebGPU/Compute/CloudNoiseBc3SliceEncode.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

export type Compressed3DNoiseFormat = "bc3-rgba-unorm" | "astc-4x4-unorm";

export function resolveCompressed3DNoiseFormat(
  device: GPUDevice | null | undefined,
): Compressed3DNoiseFormat | null {
  if (!device?.features?.has) {
    return null;
  }
  if (device.features.has("texture-compression-bc-sliced-3d")) {
    return "bc3-rgba-unorm";
  }
  if (device.features.has("texture-compression-astc-sliced-3d")) {
    return "astc-4x4-unorm";
  }
  return null;
}

export interface Compressed3DNoiseResult {
  readonly format: Compressed3DNoiseFormat;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly mipLevelCount: number;
  readonly bytesPerRow: number;
  readonly compressionRatio: number;
  readonly releaseTransientBuffers: () => void;
}

const BUF_USAGE_UNIFORM =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    : 0x48;
const BUF_USAGE_STORAGE_COPY =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    : 0x84;
const TEX_USAGE_SAMPLED =
  typeof GPUTextureUsage !== "undefined"
    ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    : 0x06;

interface Bc3DevicePipelineEntry {
  bgl: GPUBindGroupLayout;
  pipelineLayout: GPUPipelineLayout;
  pipeline: GPUComputePipeline | null;
  warming?: Promise<GPUComputePipeline | null>;
}

const _pipelineCache = new WeakMap<GPUDevice, Bc3DevicePipelineEntry>();

function ensureBc3Entry(device: GPUDevice): Bc3DevicePipelineEntry {
  let entry = _pipelineCache.get(device);
  if (entry) {
    return entry;
  }
  const bgl = makeBindGroupLayout(device, "CloudNoise_BC3_BGL", [
    uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 16 }),
    texture(1, Stage.COMPUTE, { sampleType: "float", viewDimension: "3d" }),
    storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
  ]);
  const pipelineLayout = device.createPipelineLayout({
    label: "CloudNoise_BC3_PL",
    bindGroupLayouts: [bgl],
  });
  entry = { bgl, pipelineLayout, pipeline: null };
  _pipelineCache.set(device, entry);
  return entry;
}

/**
 * Asynchronously warms the sliced-BC3 3D compression compute pipeline so the
 * opt-in compressed cloud noise path compiles off the critical frame path.
 */
export async function warmCloudNoiseBc3PipelineAsync(
  device: GPUDevice | null | undefined,
): Promise<boolean> {
  if (!device?.features?.has?.("texture-compression-bc-sliced-3d")) {
    return false;
  }
  const entry = ensureBc3Entry(device);
  if (entry.pipeline) {
    return true;
  }
  if (!entry.warming) {
    const mod = device.createShaderModule({
      label: "CloudNoiseBc3SliceEncode.wgsl",
      code: CloudNoiseBc3SliceEncodeWGSL,
    });
    const asyncFn = (
      device as {
        createComputePipelineAsync?: (
          d: GPUComputePipelineDescriptor,
        ) => Promise<GPUComputePipeline>;
      }
    ).createComputePipelineAsync;
    entry.warming = asyncFn
      ? asyncFn
          .call(device, {
            label: "CloudNoise_BC3_Pipeline",
            layout: entry.pipelineLayout,
            compute: { module: mod, entryPoint: "encodeBc3Slice" },
          })
          .then((p): GPUComputePipeline => {
            entry.pipeline = p;
            return p;
          })
          .catch((): null => null)
      : Promise.resolve(
          device.createComputePipeline({
            label: "CloudNoise_BC3_Pipeline",
            layout: entry.pipelineLayout,
            compute: { module: mod, entryPoint: "encodeBc3Slice" },
          }),
        );
  }
  const resolved = await entry.warming;
  if (resolved) {
    entry.pipeline = resolved;
    return true;
  }
  return false;
}

function getOrCreateBc3Pipeline(device: GPUDevice): Bc3DevicePipelineEntry {
  const entry = ensureBc3Entry(device);
  if (!entry.pipeline) {
    const mod = device.createShaderModule({
      label: "CloudNoiseBc3SliceEncode.wgsl",
      code: CloudNoiseBc3SliceEncodeWGSL,
    });
    entry.pipeline = device.createComputePipeline({
      label: "CloudNoise_BC3_Pipeline",
      layout: entry.pipelineLayout,
      compute: { module: mod, entryPoint: "encodeBc3Slice" },
    });
  }
  return entry;
}

export function encodeCloudNoise3DSlicedBc3(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  sourceTexture: GPUTexture,
  resolution: number,
  label: string,
  mipLevelCount?: number,
): Compressed3DNoiseResult | null {
  if (!device.features?.has?.("texture-compression-bc-sliced-3d")) {
    return null;
  }
  const dim = Math.max(4, Math.floor(resolution / 4) * 4);
  const fullMips = Math.floor(Math.log2(dim)) + 1;
  const targetMips = Math.max(1, Math.min(fullMips, mipLevelCount ?? fullMips));
  const blocksPerSide0 = Math.max(1, dim >> 2);
  const rawBytesPerRow0 = blocksPerSide0 * 16;
  const alignedBytesPerRow0 = Math.ceil(rawBytesPerRow0 / 256) * 256;
  const unpaddedCompressedBytes = rawBytesPerRow0 * blocksPerSide0 * dim;

  const dstTexture = device.createTexture({
    label: `${label}_BC3_3D`,
    size: [dim, dim, dim],
    dimension: "3d",
    format: "bc3-rgba-unorm",
    mipLevelCount: targetMips,
    usage: TEX_USAGE_SAMPLED,
  });

  const entry = getOrCreateBc3Pipeline(device);
  const transientBuffers: GPUBuffer[] = [];

  for (let mip = 0; mip < targetMips; mip++) {
    const mipDim = Math.max(1, dim >> mip);
    const blocksPerSide = Math.max(1, Math.ceil(mipDim / 4));
    const alignedBytesPerRow = Math.ceil((blocksPerSide * 16) / 256) * 256;
    const rowStrideU32 = alignedBytesPerRow >> 2;
    const totalBytes = alignedBytesPerRow * blocksPerSide * mipDim;

    const stagingBlocks = device.createBuffer({
      label: `${label}_BC3_Staging_m${mip}`,
      size: totalBytes,
      usage: BUF_USAGE_STORAGE_COPY,
    });
    const paramsBuf = device.createBuffer({
      label: `${label}_BC3_Params_m${mip}`,
      size: 16,
      usage: BUF_USAGE_UNIFORM,
    });
    transientBuffers.push(stagingBlocks, paramsBuf);

    const bg = device.createBindGroup({
      label: `${label}_BC3_BG_m${mip}`,
      layout: entry.bgl,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        {
          binding: 1,
          resource: sourceTexture.createView({
            dimension: "3d",
            baseMipLevel: mip,
            mipLevelCount: 1,
          }),
        },
        { binding: 2, resource: { buffer: stagingBlocks } },
      ],
    });

    device.queue.writeBuffer(
      paramsBuf,
      0,
      new Uint32Array([mipDim, mipDim, mipDim, rowStrideU32]),
    );
    const wg = Math.max(1, Math.ceil(blocksPerSide / 8));
    const pass = encoder.beginComputePass({
      label: `${label}_BC3_Encode3D_m${mip}`,
    });
    pass.setPipeline(entry.pipeline!);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(wg, wg, mipDim);
    pass.end();

    const copyW = Math.ceil(mipDim / 4) * 4;
    encoder.copyBufferToTexture(
      {
        buffer: stagingBlocks,
        bytesPerRow: alignedBytesPerRow,
        rowsPerImage: blocksPerSide,
      },
      { texture: dstTexture, mipLevel: mip },
      { width: copyW, height: copyW, depthOrArrayLayers: mipDim },
    );
  }

  let released = false;
  const releaseTransientBuffers = (): void => {
    if (released) {
      return;
    }
    released = true;
    for (let i = 0; i < transientBuffers.length; i++) {
      transientBuffers[i].destroy?.();
    }
  };

  if (typeof device.queue?.onSubmittedWorkDone === "function") {
    void device.queue.onSubmittedWorkDone().then(
      () => releaseTransientBuffers(),
      () => releaseTransientBuffers(),
    );
  }

  return {
    format: "bc3-rgba-unorm",
    texture: dstTexture,
    view: dstTexture.createView({
      dimension: "3d",
      baseMipLevel: 0,
      mipLevelCount: targetMips,
    }),
    mipLevelCount: targetMips,
    bytesPerRow: alignedBytesPerRow0,
    compressionRatio: (dim * dim * dim * 4) / unpaddedCompressedBytes,
    releaseTransientBuffers,
  };
}
