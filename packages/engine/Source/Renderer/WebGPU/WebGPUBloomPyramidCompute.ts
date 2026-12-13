/// <reference types="@webgpu/types" />
/**
 * Compute 6-mip Dual-Kawase downsample (13-tap Karis anti-firefly on mip 0,
 * 5-tap Dual-Kawase on mips 1..5) and 9-tap tent upsample Bloom pyramid for
 * `BloomEffect`.
 *
 * References:
 *   - Jorge Jimenez, "Next Generation Post Processing in Call of Duty:
 *     Advanced Warfare" (SIGGRAPH 2014) — 13-tap Karis-weighted downsample and
 *     9-tap 3x3 tent filter upsample pyramid.
 *   - Marius Bjorge, "Bandwidth-Efficient Rendering" (SIGGRAPH 2015) —
 *     Dual-Kawase downsample/upsample kernels.
 *
 * @module WebGPUBloomPyramidCompute
 */

import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

export const BLOOM_MIP_COUNT = 6;

export const BLOOM_PYRAMID_DOWNSAMPLE_WGSL = /* wgsl */ `
struct DownsampleParams {
  // x = contrast, y = brightness, z = isFirstMip (1=prefilter+Karis, 0=Dual-Kawase), w = unused
  params: vec4<f32>,
  // xy = srcTexelSize, zw = dstTexelSize
  texelSizes: vec4<f32>,
};

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var<uniform> u: DownsampleParams;
@group(0) @binding(3) var dstMip: texture_storage_2d<rgba16float, write>;

const EPSILON7: f32 = 0.0000001;

fn rgbToHsb(rgb: vec3<f32>) -> vec3<f32> {
  let K = vec4<f32>(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  let p = mix(vec4<f32>(rgb.bg, K.wz), vec4<f32>(rgb.gb, K.xy), step(rgb.b, rgb.g));
  let q = mix(vec4<f32>(p.xyw, rgb.r), vec4<f32>(rgb.r, p.yzx), step(p.x, rgb.r));
  let d = q.x - min(q.w, q.y);
  return vec3<f32>(
    abs(q.z + (q.w - q.y) / (6.0 * d + EPSILON7)),
    d / (q.x + EPSILON7),
    q.x,
  );
}

fn hsbToRgb(hsb: vec3<f32>) -> vec3<f32> {
  let K = vec4<f32>(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  let p = abs(fract(hsb.xxx + K.xyz) * 6.0 - K.www);
  return hsb.z * mix(K.xxx, clamp(p - K.xxx, vec3<f32>(0.0), vec3<f32>(1.0)), hsb.y);
}

fn brightPrefilter(colorIn: vec3<f32>) -> vec3<f32> {
  var hsb = rgbToHsb(max(colorIn, vec3<f32>(0.0)));
  hsb.z = hsb.z + u.params.y;
  var c = hsbToRgb(hsb);
  let contrast = u.params.x;
  let factor = (259.0 * (contrast + 255.0)) / max(255.0 * (259.0 - contrast), 1.0e-4);
  c = factor * (c - vec3<f32>(0.5)) + vec3<f32>(0.5);
  return clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
}

fn karisWeight(c: vec3<f32>) -> f32 {
  let luma = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  return 1.0 / (1.0 + max(luma, 0.0));
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dstDims = vec2<i32>(textureDimensions(dstMip));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dstDims.x || coord.y >= dstDims.y) {
    return;
  }

  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) * u.texelSizes.zw;
  let ts = u.texelSizes.xy;

  if (u.params.z > 0.5) {
    // 13-tap Karis-weighted bright-pass downsample (mip 0)
    let c0 = brightPrefilter(textureSampleLevel(srcTex, linearSampler, uv, 0.0).rgb);
    let c1 = brightPrefilter(textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>(-1.0, -1.0) * ts, 0.0).rgb);
    let c2 = brightPrefilter(textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>( 1.0, -1.0) * ts, 0.0).rgb);
    let c3 = brightPrefilter(textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>(-1.0,  1.0) * ts, 0.0).rgb);
    let c4 = brightPrefilter(textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>( 1.0,  1.0) * ts, 0.0).rgb);

    let gCenter = (c0 + c1 + c2 + c3 + c4) * 0.2;
    let wCenter = karisWeight(gCenter) * 0.5;
    let gTL = (c0 + c1) * 0.5;
    let gTR = (c0 + c2) * 0.5;
    let gBL = (c0 + c3) * 0.5;
    let gBR = (c0 + c4) * 0.5;
    let wTL = karisWeight(gTL) * 0.125;
    let wTR = karisWeight(gTR) * 0.125;
    let wBL = karisWeight(gBL) * 0.125;
    let wBR = karisWeight(gBR) * 0.125;
    let wSum = max(wCenter + wTL + wTR + wBL + wBR, 1.0e-5);
    let outRgb = (gCenter * wCenter + gTL * wTL + gTR * wTR + gBL * wBL + gBR * wBR) / wSum;
    textureStore(dstMip, coord, vec4<f32>(outRgb, 1.0));
    return;
  }

  // Dual-Kawase 5-tap downsample (mips 1..5)
  let halfTs = ts * 0.5;
  var sum = textureSampleLevel(srcTex, linearSampler, uv, 0.0).rgb * 4.0;
  sum = sum + textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>(-halfTs.x, -halfTs.y), 0.0).rgb;
  sum = sum + textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>( halfTs.x, -halfTs.y), 0.0).rgb;
  sum = sum + textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>(-halfTs.x,  halfTs.y), 0.0).rgb;
  sum = sum + textureSampleLevel(srcTex, linearSampler, uv + vec2<f32>( halfTs.x,  halfTs.y), 0.0).rgb;
  textureStore(dstMip, coord, vec4<f32>(sum * 0.125, 1.0));
}
`;

export const BLOOM_PYRAMID_UPSAMPLE_WGSL = /* wgsl */ `
struct UpsampleParams {
  // xy = srcTexelSize * filterRadius, zw = dstTexelSize
  texelSizes: vec4<f32>,
  // x = mipWeight, yzw = unused
  weights: vec4<f32>,
};

@group(0) @binding(0) var coarseMip: texture_2d<f32>;
@group(0) @binding(1) var fineDownMip: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var<uniform> u: UpsampleParams;
@group(0) @binding(4) var dstMip: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dstDims = vec2<i32>(textureDimensions(dstMip));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dstDims.x || coord.y >= dstDims.y) {
    return;
  }

  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) * u.texelSizes.zw;
  let d = u.texelSizes.xy;

  // 9-tap 3x3 tent filter upsample [1, 2, 1; 2, 4, 2; 1, 2, 1] / 16
  var tent = textureSampleLevel(coarseMip, linearSampler, uv, 0.0).rgb * 4.0;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>(-d.x,  0.0), 0.0).rgb * 2.0;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>( d.x,  0.0), 0.0).rgb * 2.0;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>( 0.0, -d.y), 0.0).rgb * 2.0;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>( 0.0,  d.y), 0.0).rgb * 2.0;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>(-d.x, -d.y), 0.0).rgb;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>( d.x, -d.y), 0.0).rgb;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>(-d.x,  d.y), 0.0).rgb;
  tent = tent + textureSampleLevel(coarseMip, linearSampler, uv + vec2<f32>( d.x,  d.y), 0.0).rgb;
  tent = tent * (1.0 / 16.0);

  let fine = textureLoad(fineDownMip, coord, 0).rgb;
  let combined = fine + tent * u.weights.x;
  textureStore(dstMip, coord, vec4<f32>(combined, 1.0));
}
`;

interface MipLevelResources {
  width: number;
  height: number;
  downTex: GPUTexture;
  downView: GPUTextureView;
  upTex: GPUTexture | null;
  upView: GPUTextureView | null;
  downUB: GPUBuffer;
  upUB: GPUBuffer | null;
}

export class WebGPUBloomPyramidCompute {
  private _device: GPUDevice | null = null;
  private _mips: MipLevelResources[] = [];
  private _downBGL: GPUBindGroupLayout | null = null;
  private _upBGL: GPUBindGroupLayout | null = null;
  private _downPipeline: GPUComputePipeline | null = null;
  private _upPipeline: GPUComputePipeline | null = null;
  private _dispatchCount = 0;

  get mipCount(): number {
    return this._mips.length;
  }

  get dispatchCount(): number {
    return this._dispatchCount;
  }

  get outputBloomView(): GPUTextureView | null {
    if (this._mips.length === 0) {
      return null;
    }
    return this._mips[0].upView ?? this._mips[0].downView;
  }

  get isReady(): boolean {
    return (
      this._downPipeline !== null &&
      this._upPipeline !== null &&
      this._mips.length > 0
    );
  }

  initialize(device: GPUDevice, fullWidth: number, fullHeight: number): void {
    this.destroy();
    this._device = device;

    const texUsage =
      GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    let mw = Math.max(1, Math.floor(fullWidth / 2));
    let mh = Math.max(1, Math.floor(fullHeight / 2));

    for (let i = 0; i < BLOOM_MIP_COUNT; i++) {
      const downTex = device.createTexture({
        label: `BloomPyramid-Down-Mip${i}`,
        size: { width: mw, height: mh },
        format: "rgba16float",
        usage: texUsage,
      });
      const needUp = i < BLOOM_MIP_COUNT - 1;
      const upTex = needUp
        ? device.createTexture({
            label: `BloomPyramid-Up-Mip${i}`,
            size: { width: mw, height: mh },
            format: "rgba16float",
            usage: texUsage,
          })
        : null;
      const downUB = device.createBuffer({
        label: `BloomPyramid-DownUB-Mip${i}`,
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const upUB = needUp
        ? device.createBuffer({
            label: `BloomPyramid-UpUB-Mip${i}`,
            size: 32,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          })
        : null;

      this._mips.push({
        width: mw,
        height: mh,
        downTex,
        downView: downTex.createView(),
        upTex,
        upView: upTex ? upTex.createView() : null,
        downUB,
        upUB,
      });

      mw = Math.max(1, Math.floor(mw / 2));
      mh = Math.max(1, Math.floor(mh / 2));
    }

    this._downBGL = device.createBindGroupLayout({
      label: "BloomPyramid-Down-BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "float" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: "filtering" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" },
        },
      ],
    });

    this._upBGL = device.createBindGroupLayout({
      label: "BloomPyramid-Up-BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "float" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "float" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: "filtering" },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" },
        },
      ],
    });

    const downMod = device.createShaderModule({
      label: "BloomPyramid-Down-Module",
      code: BLOOM_PYRAMID_DOWNSAMPLE_WGSL,
    });
    const upMod = device.createShaderModule({
      label: "BloomPyramid-Up-Module",
      code: BLOOM_PYRAMID_UPSAMPLE_WGSL,
    });

    this._downPipeline = device.createComputePipeline({
      label: "BloomPyramid-Down-Pipeline",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this._downBGL],
      }),
      compute: { module: downMod, entryPoint: "main" },
    });
    this._upPipeline = device.createComputePipeline({
      label: "BloomPyramid-Up-Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this._upBGL] }),
      compute: { module: upMod, entryPoint: "main" },
    });
  }

  execute(
    encoder: GPUCommandEncoder,
    sourceView: GPUTextureView,
    sampler: GPUSampler,
    fullWidth: number,
    fullHeight: number,
    contrast: number,
    brightness: number,
    stepSize: number,
    timestampProvider?: WebGPUPassTimestampProvider,
  ): GPUTextureView | null {
    if (!this._device || !this.isReady) {
      return null;
    }

    const device = this._device;
    const passDesc: GPUComputePassDescriptor = {
      label: "Bloom-DualKawase-6Mip-Pyramid",
    };
    const pass = encoder.beginComputePass(
      timestampProvider?.withComputePassTimestamps?.(passDesc) ?? passDesc,
    );

    // 1. 6-mip progressive downsample
    pass.setPipeline(this._downPipeline!);
    for (let i = 0; i < this._mips.length; i++) {
      const mip = this._mips[i];
      const srcW = i === 0 ? Math.max(1, fullWidth) : this._mips[i - 1].width;
      const srcH = i === 0 ? Math.max(1, fullHeight) : this._mips[i - 1].height;
      const srcTexView = i === 0 ? sourceView : this._mips[i - 1].downView;

      const u = new Float32Array([
        contrast,
        brightness,
        i === 0 ? 1.0 : 0.0,
        0.0,
        1.0 / srcW,
        1.0 / srcH,
        1.0 / mip.width,
        1.0 / mip.height,
      ]);
      device.queue.writeBuffer(
        mip.downUB,
        0,
        u.buffer,
        u.byteOffset,
        u.byteLength,
      );

      const bg = device.createBindGroup({
        label: `BloomPyramid-DownBG-Mip${i}`,
        layout: this._downBGL!,
        entries: [
          { binding: 0, resource: srcTexView },
          { binding: 1, resource: sampler },
          { binding: 2, resource: { buffer: mip.downUB } },
          { binding: 3, resource: mip.downView },
        ],
      });
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(
        Math.ceil(mip.width / 8),
        Math.ceil(mip.height / 8),
        1,
      );
    }

    // 2. Progressive 9-tap tent upsample from mip 5 -> mip 0
    pass.setPipeline(this._upPipeline!);
    const filterScale = Math.max(0.5, stepSize);
    for (let i = this._mips.length - 2; i >= 0; i--) {
      const fine = this._mips[i];
      const coarse = this._mips[i + 1];
      const coarseSourceView =
        i === this._mips.length - 2 ? coarse.downView : coarse.upView!;

      const u = new Float32Array([
        (1.0 / coarse.width) * filterScale,
        (1.0 / coarse.height) * filterScale,
        1.0 / fine.width,
        1.0 / fine.height,
        0.68,
        0.0,
        0.0,
        0.0,
      ]);
      device.queue.writeBuffer(
        fine.upUB!,
        0,
        u.buffer,
        u.byteOffset,
        u.byteLength,
      );

      const bg = device.createBindGroup({
        label: `BloomPyramid-UpBG-Mip${i}`,
        layout: this._upBGL!,
        entries: [
          { binding: 0, resource: coarseSourceView },
          { binding: 1, resource: fine.downView },
          { binding: 2, resource: sampler },
          { binding: 3, resource: { buffer: fine.upUB! } },
          { binding: 4, resource: fine.upView! },
        ],
      });
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(
        Math.ceil(fine.width / 8),
        Math.ceil(fine.height / 8),
        1,
      );
    }

    pass.end();
    this._dispatchCount++;
    return this.outputBloomView;
  }

  destroy(): void {
    for (const m of this._mips) {
      m.downTex.destroy();
      m.upTex?.destroy();
      m.downUB.destroy();
      m.upUB?.destroy();
    }
    this._mips = [];
    this._downPipeline = null;
    this._upPipeline = null;
    this._downBGL = null;
    this._upBGL = null;
    this._device = null;
  }
}
export default WebGPUBloomPyramidCompute;
