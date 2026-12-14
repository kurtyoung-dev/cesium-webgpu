/**
 * Generates mipmaps for WebGPU textures using a blit-based render pass approach.
 * WebGPU has no equivalent to WebGL's gl.generateMipmap(), so mipmaps must be
 * generated manually by rendering a fullscreen triangle from each mip level to the next.
 *
 * The generator caches its shader module, sampler, and pipelines per texture format
 * so repeated mipmap generation is efficient.
 *
 * @example
 * const generator = new WebGPUMipmapGenerator(device);
 * generator.generateMipmaps(texture); // texture must have mipLevelCount > 1
 * generator.destroy(); // when done
 * @module WebGPUMipmapGenerator
 */

import {
  makeBindGroupLayout,
  storageTexture,
  texture,
  sampler,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

/// <reference types="@webgpu/types" />

/**
 * Describes the renderable 2D slices that belong to one logical texture.
 *
 * WebGPU render attachments target exactly one array layer. Cube and 2D-array
 * mip chains therefore use one 2D source/destination view per layer while a
 * normal 2D texture uses the default single layer.
 */
export interface WebGPUTextureMipGenerationOptions {
  dimension?: "2d" | "2d-array" | "cube";
  baseArrayLayer?: number;
  arrayLayerCount?: number;
}

// The blit shader samples through a filtering sampler and writes the next mip
// as a color attachment. Keep this list to formats that provide BOTH
// capabilities. Integer/depth/compressed formats, rgb9e5ufloat, and the other
// non-renderable formats must retain authored mip chains (or a single level)
// rather than entering this generator.
const CORE_FILTERABLE_COLOR_RENDERABLE_FORMATS = new Set<GPUTextureFormat>([
  "r8unorm",
  "rg8unorm",
  "rgba8unorm",
  "rgba8unorm-srgb",
  "bgra8unorm",
  "bgra8unorm-srgb",
  "r16float",
  "rg16float",
  "rgba16float",
  "rgb10a2unorm",
]);

const TIER1_FILTERABLE_COLOR_RENDERABLE_FORMATS = new Set<GPUTextureFormat>([
  "r8snorm",
  "rg8snorm",
  "rgba8snorm",
  "r16unorm",
  "r16snorm",
  "rg16unorm",
  "rg16snorm",
  "rgba16unorm",
  "rgba16snorm",
]);

const CORE_COLOR_RENDERABLE_FORMATS = new Set<GPUTextureFormat>([
  "r8unorm",
  "r8uint",
  "r8sint",
  "r16uint",
  "r16sint",
  "r16float",
  "rg8unorm",
  "rg8uint",
  "rg8sint",
  "r32uint",
  "r32sint",
  "r32float",
  "rg16uint",
  "rg16sint",
  "rg16float",
  "rgba8unorm",
  "rgba8unorm-srgb",
  "rgba8uint",
  "rgba8sint",
  "bgra8unorm",
  "bgra8unorm-srgb",
  "rgb10a2uint",
  "rgb10a2unorm",
  "rg32uint",
  "rg32sint",
  "rg32float",
  "rgba16uint",
  "rgba16sint",
  "rgba16float",
  "rgba32uint",
  "rgba32sint",
  "rgba32float",
]);

const CORE_DEPTH_STENCIL_RENDERABLE_FORMATS = new Set<GPUTextureFormat>([
  "depth16unorm",
  "depth24plus",
  "depth24plus-stencil8",
  "depth32float",
  "stencil8",
]);

/** Whether a format can be used as a color render attachment on this device. */
export function supportsWebGPUColorRendering(
  device: GPUDevice,
  format: GPUTextureFormat,
): boolean {
  if (CORE_COLOR_RENDERABLE_FORMATS.has(format)) {
    return true;
  }
  if (
    TIER1_FILTERABLE_COLOR_RENDERABLE_FORMATS.has(format) &&
    device.features.has("texture-formats-tier1")
  ) {
    return true;
  }
  return (
    format === "rg11b10ufloat" &&
    device.features.has("rg11b10ufloat-renderable")
  );
}

/** Whether a format can be attached to a render pass on this device. */
export function supportsWebGPURenderAttachment(
  device: GPUDevice,
  format: GPUTextureFormat,
): boolean {
  if (
    supportsWebGPUColorRendering(device, format) ||
    CORE_DEPTH_STENCIL_RENDERABLE_FORMATS.has(format)
  ) {
    return true;
  }
  return (
    format === "depth32float-stencil8" &&
    device.features.has("depth32float-stencil8")
  );
}

/**
 * Compatibility adapters restrict texture-binding views to the full layer
 * range/fixed dimension. The current layered generator intentionally binds
 * one 2D slice per cube/array layer, so it requires core view semantics.
 */
export function supportsWebGPULayeredMipmapGeneration(
  device: GPUDevice,
): boolean {
  return device.features.has("core-features-and-limits" as GPUFeatureName);
}

/**
 * Whether this device can run the filtering color-blit mip generator for a
 * format. Float32 filtering and rg11b10 renderability are optional WebGPU
 * features, so their formats join the core set only on devices that expose the
 * corresponding capability.
 */
export function supportsWebGPUMipmapGeneration(
  device: GPUDevice,
  format: GPUTextureFormat,
): boolean {
  if (CORE_FILTERABLE_COLOR_RENDERABLE_FORMATS.has(format)) {
    return true;
  }
  if (
    TIER1_FILTERABLE_COLOR_RENDERABLE_FORMATS.has(format) &&
    device.features.has("texture-formats-tier1")
  ) {
    return true;
  }
  if (
    (format === "r32float" ||
      format === "rg32float" ||
      format === "rgba32float") &&
    device.features.has("float32-filterable")
  ) {
    return true;
  }
  return (
    format === "rg11b10ufloat" &&
    device.features.has("rg11b10ufloat-renderable")
  );
}

// Inline the blit shader WGSL — avoids async fetch dependency for core infrastructure.
const MIPMAP_BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var srcSampler: sampler;
@group(0) @binding(1) var srcTexture: texture_2d<f32>;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) texCoord: vec2f,
};

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var pos = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f( 3.0, -1.0),
    vec2f(-1.0,  3.0)
  );
  var uv = array<vec2f, 3>(
    vec2f(0.0, 1.0),
    vec2f(2.0, 1.0),
    vec2f(0.0, -1.0)
  );
  var output: VertexOutput;
  output.position = vec4f(pos[vertexIndex], 0.0, 1.0);
  output.texCoord = uv[vertexIndex];
  return output;
}

@fragment
fn fragmentMain(@location(0) texCoord: vec2f) -> @location(0) vec4f {
  return textureSample(srcTexture, srcSampler, texCoord);
}
`;

// Workgroup-tiled 4-level 2x2 box-filter compute mipmap generator for
// power-of-two 2D rgba8unorm textures carrying STORAGE_BINDING. Reduces 8
// sequential render passes (256x256 -> 1x1) into 2 dispatches inside a single
// compute pass (and batches all textures uploaded in a frame into 1 pass).
export const MIPMAP_SPD_RGBA8_WGSL = /* wgsl */ `
struct MipSpd2DParams {
  srcWidth: u32,
  srcHeight: u32,
  levelsToWrite: u32,
  _pad: u32,
};

@group(0) @binding(0) var srcMip: texture_2d<f32>;
@group(0) @binding(1) var dstMip1: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var dstMip2: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(3) var dstMip3: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(4) var dstMip4: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(5) var<uniform> params: MipSpd2DParams;

var<workgroup> sTile: array<vec4<f32>, 256>;

fn mipDim(srcDim: i32, shift: u32) -> i32 {
  let shifted = srcDim >> shift;
  return select(1, shifted, shifted > 0);
}

fn clampCoord(c: i32, limit: i32) -> i32 {
  let hi = limit - 1;
  return select(c, hi, c > hi);
}

@compute @workgroup_size(256, 1, 1)
fn spdDownsample4Mips(
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let tid = lid.x;
  let srcW = max(i32(params.srcWidth), 1);
  let srcH = max(i32(params.srcHeight), 1);
  let levels = params.levelsToWrite;

  // Level +1: 16x16 output tile per workgroup from 32x32 block of srcMip.
  let dst1W = mipDim(srcW, 1u);
  let dst1H = mipDim(srcH, 1u);
  let lx = i32(tid & 15u);
  let ly = i32(tid >> 4u);
  let out1X = i32(wid.x) * 16 + lx;
  let out1Y = i32(wid.y) * 16 + ly;
  var avg1 = vec4<f32>(0.0);
  if (levels >= 1u && out1X < dst1W && out1Y < dst1H) {
    let sx0 = clampCoord(out1X * 2, srcW);
    let sy0 = clampCoord(out1Y * 2, srcH);
    let sx1 = clampCoord(sx0 + 1, srcW);
    let sy1 = clampCoord(sy0 + 1, srcH);
    let s00 = textureLoad(srcMip, vec2<i32>(sx0, sy0), 0);
    let s10 = textureLoad(srcMip, vec2<i32>(sx1, sy0), 0);
    let s01 = textureLoad(srcMip, vec2<i32>(sx0, sy1), 0);
    let s11 = textureLoad(srcMip, vec2<i32>(sx1, sy1), 0);
    avg1 = 0.25 * (s00 + s10 + s01 + s11);
    textureStore(dstMip1, vec2<i32>(out1X, out1Y), avg1);
  }
  sTile[tid] = avg1;
  workgroupBarrier();

  // Level +2: 8x8 output tile reduced by lanes 0..63 from 16x16 sTile.
  let dst2W = mipDim(srcW, 2u);
  let dst2H = mipDim(srcH, 2u);
  let maxL1X = u32(max(min(dst1W - i32(wid.x) * 16, 16) - 1, 0));
  let maxL1Y = u32(max(min(dst1H - i32(wid.y) * 16, 16) - 1, 0));
  var avg2 = vec4<f32>(0.0);
  if (tid < 64u) {
    let mx = tid & 7u;
    let my = tid >> 3u;
    let rx0 = min(mx * 2u, maxL1X);
    let rx1 = min(rx0 + 1u, maxL1X);
    let ry0 = min(my * 2u, maxL1Y);
    let ry1 = min(ry0 + 1u, maxL1Y);
    avg2 = 0.25 * (
      sTile[ry0 * 16u + rx0] +
      sTile[ry0 * 16u + rx1] +
      sTile[ry1 * 16u + rx0] +
      sTile[ry1 * 16u + rx1]
    );
    let out2X = i32(wid.x) * 8 + i32(mx);
    let out2Y = i32(wid.y) * 8 + i32(my);
    if (levels >= 2u && out2X < dst2W && out2Y < dst2H) {
      textureStore(dstMip2, vec2<i32>(out2X, out2Y), avg2);
    }
  }
  workgroupBarrier();
  if (tid < 64u) {
    sTile[tid] = avg2;
  }
  workgroupBarrier();

  // Level +3: 4x4 output tile reduced by lanes 0..15 from 8x8 sTile.
  let dst3W = mipDim(srcW, 3u);
  let dst3H = mipDim(srcH, 3u);
  let maxL2X = u32(max(min(dst2W - i32(wid.x) * 8, 8) - 1, 0));
  let maxL2Y = u32(max(min(dst2H - i32(wid.y) * 8, 8) - 1, 0));
  var avg3 = vec4<f32>(0.0);
  if (tid < 16u) {
    let mx = tid & 3u;
    let my = tid >> 2u;
    let rx0 = min(mx * 2u, maxL2X);
    let rx1 = min(rx0 + 1u, maxL2X);
    let ry0 = min(my * 2u, maxL2Y);
    let ry1 = min(ry0 + 1u, maxL2Y);
    avg3 = 0.25 * (
      sTile[ry0 * 8u + rx0] +
      sTile[ry0 * 8u + rx1] +
      sTile[ry1 * 8u + rx0] +
      sTile[ry1 * 8u + rx1]
    );
    let out3X = i32(wid.x) * 4 + i32(mx);
    let out3Y = i32(wid.y) * 4 + i32(my);
    if (levels >= 3u && out3X < dst3W && out3Y < dst3H) {
      textureStore(dstMip3, vec2<i32>(out3X, out3Y), avg3);
    }
  }
  workgroupBarrier();
  if (tid < 16u) {
    sTile[tid] = avg3;
  }
  workgroupBarrier();

  // Level +4: 2x2 output tile reduced by lanes 0..3 from 4x4 sTile.
  let dst4W = mipDim(srcW, 4u);
  let dst4H = mipDim(srcH, 4u);
  let maxL3X = u32(max(min(dst3W - i32(wid.x) * 4, 4) - 1, 0));
  let maxL3Y = u32(max(min(dst3H - i32(wid.y) * 4, 4) - 1, 0));
  if (tid < 4u) {
    let mx = tid & 1u;
    let my = tid >> 1u;
    let rx0 = min(mx * 2u, maxL3X);
    let rx1 = min(rx0 + 1u, maxL3X);
    let ry0 = min(my * 2u, maxL3Y);
    let ry1 = min(ry0 + 1u, maxL3Y);
    let avg4 = 0.25 * (
      sTile[ry0 * 4u + rx0] +
      sTile[ry0 * 4u + rx1] +
      sTile[ry1 * 4u + rx0] +
      sTile[ry1 * 4u + rx1]
    );
    let out4X = i32(wid.x) * 2 + i32(mx);
    let out4Y = i32(wid.y) * 2 + i32(my);
    if (levels >= 4u && out4X < dst4W && out4Y < dst4H) {
      textureStore(dstMip4, vec2<i32>(out4X, out4Y), avg4);
    }
  }
}
`;

function isPowerOfTwoPositive(v: number): boolean {
  return Number.isInteger(v) && v > 0 && (v & (v - 1)) === 0;
}

const computeMipDevices = new WeakSet<GPUDevice>();

/**
 * Turns compute mip generation on for `device`. A context created with the
 * `computeMipGeneration` option calls this once it holds its device.
 */
export function enableComputeMipGeneration(device: GPUDevice): void {
  computeMipDevices.add(device);
}

/**
 * True when a context of `device` was created with `computeMipGeneration`.
 * Texture creation adds storage binding usage, and
 * {@link WebGPUMipmapGenerator#generateMipmaps} takes the compute path, only
 * when this is true; otherwise every mip chain is made by render-pass blits.
 */
export function isComputeMipGenerationEnabled(
  device: GPUDevice | null | undefined,
): boolean {
  return (
    device !== null &&
    typeof device === "object" &&
    computeMipDevices.has(device)
  );
}

/**
 * Generates mipmaps for WebGPU textures via compute SPD (for power-of-two 2D
 * rgba8unorm storage textures) or blit render passes.
 */
export class WebGPUMipmapGenerator {
  private _device: GPUDevice;
  private _shaderModule: GPUShaderModule | null = null;
  private _sampler: GPUSampler | null = null;
  private _bindGroupLayout: GPUBindGroupLayout | null = null;
  private _pipelineCache: Map<GPUTextureFormat, GPURenderPipeline> = new Map();
  private _spdPipeline: GPUComputePipeline | null = null;
  private _spdBindGroupLayout: GPUBindGroupLayout | null = null;
  private _spdParamsCache: Map<string, GPUBuffer> = new Map();
  private _spdDummyTextures: GPUTexture[] = [];
  private _spdDummyViews: GPUTextureView[] = [];
  private _batchEncoder: GPUCommandEncoder | null = null;
  private _batchComputePass: GPUComputePassEncoder | null = null;
  private _isDestroyed: boolean = false;

  constructor(device: GPUDevice) {
    this._device = device;
  }

  /**
   * Lazily initializes shared GPU resources (shader, sampler, bind group layout).
   */
  private _ensureInitialized(): void {
    if (this._shaderModule) {
      return;
    }

    this._shaderModule = this._device.createShaderModule({
      code: MIPMAP_BLIT_WGSL,
      label: "MipmapBlit_ShaderModule",
    });

    this._sampler = this._device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
      label: "MipmapBlit_Sampler",
    });

    this._bindGroupLayout = makeBindGroupLayout(
      this._device,
      "MipmapBlit_BindGroupLayout",
      [sampler(0, Stage.FRAGMENT), texture(1, Stage.FRAGMENT)],
    );
  }

  /**
   * Gets or creates a render pipeline for the given texture format.
   */
  private _getPipeline(format: GPUTextureFormat): GPURenderPipeline {
    let pipeline = this._pipelineCache.get(format);
    if (pipeline) {
      return pipeline;
    }

    this._ensureInitialized();

    const pipelineLayout = this._device.createPipelineLayout({
      label: `MipmapBlit_PipelineLayout_${format}`,
      bindGroupLayouts: [this._bindGroupLayout!],
    });

    pipeline = this._device.createRenderPipeline({
      label: `MipmapBlit_Pipeline_${format}`,
      layout: pipelineLayout,
      vertex: {
        module: this._shaderModule!,
        entryPoint: "vertexMain",
      },
      fragment: {
        module: this._shaderModule!,
        entryPoint: "fragmentMain",
        targets: [{ format }],
      },
      primitive: {
        topology: "triangle-list",
      },
    });

    this._pipelineCache.set(format, pipeline);
    return pipeline;
  }

  private _ensureSpdInitialized(): boolean {
    if (this._spdPipeline) {
      return true;
    }
    if (typeof this._device.createComputePipeline !== "function") {
      return false;
    }
    const module = this._device.createShaderModule({
      code: MIPMAP_SPD_RGBA8_WGSL,
      label: "MipmapSpdRgba8_ShaderModule",
    });
    this._spdBindGroupLayout = makeBindGroupLayout(
      this._device,
      "MipmapSpdRgba8_BindGroupLayout",
      [
        texture(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
        storageTexture(1, Stage.COMPUTE, "rgba8unorm", {
          access: "write-only",
        }),
        storageTexture(2, Stage.COMPUTE, "rgba8unorm", {
          access: "write-only",
        }),
        storageTexture(3, Stage.COMPUTE, "rgba8unorm", {
          access: "write-only",
        }),
        storageTexture(4, Stage.COMPUTE, "rgba8unorm", {
          access: "write-only",
        }),
        uniformBuffer(5, Stage.COMPUTE),
      ],
    );
    this._spdPipeline = this._device.createComputePipeline({
      label: "MipmapSpdRgba8_Pipeline",
      layout: this._device.createPipelineLayout({
        label: "MipmapSpdRgba8_PipelineLayout",
        bindGroupLayouts: [this._spdBindGroupLayout],
      }),
      compute: {
        module,
        entryPoint: "spdDownsample4Mips",
      },
    });
    // Three distinct 1x1 dummy storage targets prevent WebGPU subresource
    // write aliasing when a tail chunk writes fewer than 4 mip levels.
    for (let i = 0; i < 3; ++i) {
      const dummy = this._device.createTexture({
        label: `MipmapSpdRgba8_Dummy${i}`,
        size: [1, 1],
        format: "rgba8unorm",
        usage: GPUTextureUsage.STORAGE_BINDING,
      });
      this._spdDummyTextures.push(dummy);
      this._spdDummyViews.push(
        dummy.createView({ label: `MipmapSpdRgba8_DummyView${i}` }),
      );
    }
    return true;
  }

  private _getSpdParamsBuffer(
    srcWidth: number,
    srcHeight: number,
    levelsToWrite: number,
  ): GPUBuffer {
    const key = `${srcWidth}x${srcHeight}x${levelsToWrite}`;
    let buf = this._spdParamsCache.get(key);
    if (buf) {
      return buf;
    }
    buf = this._device.createBuffer({
      label: `MipmapSpdRgba8_Params_${key}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._device.queue.writeBuffer(
      buf,
      0,
      new Uint32Array([srcWidth, srcHeight, levelsToWrite, 0]),
    );
    this._spdParamsCache.set(key, buf);
    return buf;
  }

  private _canUseSpdCompute(
    tex: GPUTexture,
    format: GPUTextureFormat,
    dimension: string,
    arrayLayerCount: number,
    encoder: GPUCommandEncoder,
  ): boolean {
    const storageBit =
      typeof GPUTextureUsage !== "undefined"
        ? GPUTextureUsage.STORAGE_BINDING
        : 0x08;
    return (
      format === "rgba8unorm" &&
      dimension === "2d" &&
      arrayLayerCount === 1 &&
      typeof this._device.createComputePipeline === "function" &&
      typeof encoder.beginComputePass === "function" &&
      ((tex.usage ?? 0) & storageBit) !== 0 &&
      isPowerOfTwoPositive(tex.width) &&
      isPowerOfTwoPositive(tex.height)
    );
  }

  private _closeActiveBatchPass(): void {
    if (this._batchComputePass) {
      this._batchComputePass.end();
      this._batchComputePass = null;
    }
  }

  /**
   * Begin batching compute-SPD mipmap dispatches onto `encoder` so every
   * eligible texture realized in the same frame shares one compute pass.
   */
  beginComputeBatch(encoder: GPUCommandEncoder): void {
    this._closeActiveBatchPass();
    this._batchEncoder = encoder;
  }

  /**
   * End any active compute-SPD batch pass opened by `beginComputeBatch`.
   */
  endComputeBatch(): void {
    this._closeActiveBatchPass();
    this._batchEncoder = null;
  }

  private _generateMipmapsSpdCompute(
    tex: GPUTexture,
    mipLevelCount: number,
    encoder: GPUCommandEncoder,
    arrayLayer: number,
  ): void {
    const useSharedBatch = this._batchEncoder === encoder;
    let pass = useSharedBatch ? this._batchComputePass : null;
    if (!pass) {
      pass = encoder.beginComputePass({
        label: useSharedBatch
          ? "MipmapSpdRgba8_BatchedComputePass"
          : "MipmapSpdRgba8_ComputePass",
      });
      pass.setPipeline(this._spdPipeline!);
      if (useSharedBatch) {
        this._batchComputePass = pass;
      }
    }

    let baseMip = 0;
    let srcWidth = tex.width;
    let srcHeight = tex.height;
    while (baseMip + 1 < mipLevelCount) {
      const remaining = mipLevelCount - 1 - baseMip;
      const levelsToWrite = Math.min(4, remaining);
      const srcView = tex.createView({
        dimension: "2d",
        baseMipLevel: baseMip,
        mipLevelCount: 1,
        baseArrayLayer: arrayLayer,
        arrayLayerCount: 1,
      });
      const dstViews: GPUTextureView[] = [];
      let dummyIdx = 0;
      for (let k = 1; k <= 4; ++k) {
        if (k <= levelsToWrite) {
          dstViews.push(
            tex.createView({
              dimension: "2d",
              baseMipLevel: baseMip + k,
              mipLevelCount: 1,
              baseArrayLayer: arrayLayer,
              arrayLayerCount: 1,
            }),
          );
        } else {
          dstViews.push(this._spdDummyViews[dummyIdx++]);
        }
      }
      const paramsBuf = this._getSpdParamsBuffer(
        srcWidth,
        srcHeight,
        levelsToWrite,
      );
      const bindGroup = this._device.createBindGroup({
        label: `MipmapSpdRgba8_BG_M${baseMip}`,
        layout: this._spdBindGroupLayout!,
        entries: [
          { binding: 0, resource: srcView },
          { binding: 1, resource: dstViews[0] },
          { binding: 2, resource: dstViews[1] },
          { binding: 3, resource: dstViews[2] },
          { binding: 4, resource: dstViews[3] },
          { binding: 5, resource: { buffer: paramsBuf } },
        ],
      });
      pass.setBindGroup(0, bindGroup);
      const groupsX = Math.max(1, Math.ceil(srcWidth / 32));
      const groupsY = Math.max(1, Math.ceil(srcHeight / 32));
      pass.dispatchWorkgroups(groupsX, groupsY, 1);

      baseMip += levelsToWrite;
      srcWidth = Math.max(1, srcWidth >> levelsToWrite);
      srcHeight = Math.max(1, srcHeight >> levelsToWrite);
    }

    if (!useSharedBatch) {
      pass.end();
    }
  }

  /**
   * Generates mipmaps for a GPUTexture.
   *
   * The texture must have been created with:
   * - `mipLevelCount > 1`
   * - `TEXTURE_BINDING` usage (to read from mip levels)
   * - `RENDER_ATTACHMENT` usage (to write to mip levels)
   *
   * Mip level 0 must already contain the source image data.
   *
   * @param texture - The GPUTexture to generate mipmaps for
   * @param format - The texture format (e.g. 'rgba8unorm')
   * @param mipLevelCount - Total number of mip levels
   * @param commandEncoder - Optional existing command encoder to use
   * @returns The command encoder used (caller should submit if they provided one)
   */
  generateMipmaps(
    texture: GPUTexture,
    format: GPUTextureFormat,
    mipLevelCount: number,
    commandEncoder?: GPUCommandEncoder,
    options?: WebGPUTextureMipGenerationOptions,
  ): GPUCommandEncoder {
    if (this._isDestroyed) {
      throw new Error("WebGPUMipmapGenerator has been destroyed.");
    }
    if (mipLevelCount <= 1) {
      const encoder =
        commandEncoder ??
        this._device.createCommandEncoder({
          label: "MipmapGeneration_NoOp",
        });
      return encoder;
    }

    if (!supportsWebGPUMipmapGeneration(this._device, format)) {
      throw new Error(
        `WebGPU mip generation requires a filterable color-renderable format; received ${format}`,
      );
    }

    // Without compute mip generation the blit resources are created before
    // the encoder, and no compute resource is ever created.
    const computeMips = isComputeMipGenerationEnabled(this._device);
    let pipeline: GPURenderPipeline | null = null;
    if (!computeMips) {
      this._ensureInitialized();
      pipeline = this._getPipeline(format);
    }

    const encoder =
      commandEncoder ??
      this._device.createCommandEncoder({
        label: "MipmapGeneration",
      });

    const dimension = options?.dimension ?? "2d";
    const baseArrayLayer = Math.max(0, options?.baseArrayLayer ?? 0);
    const defaultLayerCount = dimension === "cube" ? 6 : 1;
    const arrayLayerCount = Math.max(
      1,
      options?.arrayLayerCount ?? defaultLayerCount,
    );

    // Fast path: 4-level workgroup-tiled compute SPD (0 render passes).
    if (
      computeMips &&
      this._canUseSpdCompute(
        texture,
        format,
        dimension,
        arrayLayerCount,
        encoder,
      ) &&
      this._ensureSpdInitialized()
    ) {
      this._generateMipmapsSpdCompute(
        texture,
        mipLevelCount,
        encoder,
        baseArrayLayer,
      );
      return encoder;
    }

    // Close any open batched compute pass on this encoder before beginning a
    // blit render pass so pass scopes never overlap.
    if (this._batchEncoder === encoder) {
      this._closeActiveBatchPass();
    }

    if (!pipeline) {
      this._ensureInitialized();
      pipeline = this._getPipeline(format);
    }

    for (let layerOffset = 0; layerOffset < arrayLayerCount; ++layerOffset) {
      const arrayLayer = baseArrayLayer + layerOffset;
      for (let mipLevel = 1; mipLevel < mipLevelCount; mipLevel++) {
        // Cube-map faces deliberately bind as 2D slices because the blit
        // shader samples `texture_2d<f32>` and render attachments cannot target
        // a multi-layer cube view. These views/bind groups are intentionally
        // transient: streamed textures normally generate once, so retaining a
        // per-texture chain would turn one-shot encode objects into long-lived
        // residency with no cache hit.
        const srcView = texture.createView({
          dimension: "2d",
          baseMipLevel: mipLevel - 1,
          mipLevelCount: 1,
          baseArrayLayer: arrayLayer,
          arrayLayerCount: 1,
          label: `Mipmap_Src_Layer${arrayLayer}_Level${mipLevel - 1}`,
        });

        const bindGroup = this._device.createBindGroup({
          layout: this._bindGroupLayout!,
          entries: [
            { binding: 0, resource: this._sampler! },
            { binding: 1, resource: srcView },
          ],
          label: `Mipmap_BindGroup_Layer${arrayLayer}_Level${mipLevel}`,
        });

        // Destination views are transient write targets. Each view selects one
        // exact array layer even when the logical texture is a cube/array.
        const dstView = texture.createView({
          dimension: "2d",
          baseMipLevel: mipLevel,
          mipLevelCount: 1,
          baseArrayLayer: arrayLayer,
          arrayLayerCount: 1,
          label: `Mipmap_Dst_Layer${arrayLayer}_Level${mipLevel}`,
        });

        const passEncoder = encoder.beginRenderPass({
          colorAttachments: [
            {
              view: dstView,
              loadOp: "clear" as GPULoadOp,
              storeOp: "store" as GPUStoreOp,
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
            },
          ],
          label: `Mipmap_RenderPass_Layer${arrayLayer}_Level${mipLevel}`,
        });

        passEncoder.setPipeline(pipeline);
        passEncoder.setBindGroup(0, bindGroup);
        passEncoder.draw(3); // Fullscreen triangle
        passEncoder.end();
      }
    }

    return encoder;
  }

  /**
   * Generates mipmaps and immediately submits the commands.
   * Convenience method for one-shot mipmap generation.
   */
  generateMipmapsAndSubmit(
    texture: GPUTexture,
    format: GPUTextureFormat,
    mipLevelCount: number,
    options?: WebGPUTextureMipGenerationOptions,
  ): void {
    const encoder = this.generateMipmaps(
      texture,
      format,
      mipLevelCount,
      undefined,
      options,
    );
    this._device.queue.submit([encoder.finish()]);
  }

  /**
   * Calculates the number of mip levels for a given texture size.
   *
   * @param width - Texture width
   * @param height - Texture height
   * @returns Number of mip levels (minimum 1)
   */
  static calculateMipLevelCount(width: number, height: number): number {
    return Math.floor(Math.log2(Math.max(width, height))) + 1;
  }

  /**
   * Returns true if the generator has been destroyed.
   */
  get isDestroyed(): boolean {
    return this._isDestroyed;
  }

  /**
   * Destroys cached GPU resources.
   */
  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._closeActiveBatchPass();
    this._batchEncoder = null;
    this._pipelineCache.clear();
    this._shaderModule = null;
    this._sampler = null;
    this._bindGroupLayout = null;
    this._spdPipeline = null;
    this._spdBindGroupLayout = null;
    for (const buf of this._spdParamsCache.values()) {
      try {
        buf.destroy();
      } catch {
        // Device already lost — ignore.
      }
    }
    this._spdParamsCache.clear();
    for (const tex of this._spdDummyTextures) {
      try {
        tex.destroy();
      } catch {
        // Device already lost — ignore.
      }
    }
    this._spdDummyTextures.length = 0;
    this._spdDummyViews.length = 0;
    this._isDestroyed = true;
  }
}

export default WebGPUMipmapGenerator;
