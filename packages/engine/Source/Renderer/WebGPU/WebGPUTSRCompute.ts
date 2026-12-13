/// <reference types="@webgpu/types" />
/**
 * Compute Temporal Super-Resolution (`TSR`) / Catmull-Rom 5-tap bicubic history
 * reprojection and YCoCg variance-clipping resolve kernel for `WebGPUTAAEffect`.
 *
 * When `tsrEnabled` is set on `WebGPUTAAEffect`, resolve executes in `@workgroup_size(8, 8, 1)`
 * compute with 5-tap Catmull-Rom history reconstruction, Karis reversible HDR
 * anti-firefly weighting, and 1.25-sigma YCoCg neighborhood variance clipping.
 *
 * @module WebGPUTSRCompute
 */

import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

export const TSR_RESOLVE_COMPUTE_WGSL = /* wgsl */ `
struct TSRParams {
  // xy = texelSize, z = blendWeight, w = historyValid (0 or 1)
  params0: vec4<f32>,
  // xy = jitterUv, z = sharpness, w = depthMode (0=forward, 1=log, 2=reverseZ)
  params1: vec4<f32>,
  // x = near, y = far, z = log2((far - near) + 1.0), w = hasRteMatrices (0 or 1)
  frustum: vec4<f32>,
  // xyzw = cameraDelta.xyz (currentCameraWC - previousCameraWC), w = reactiveStrength
  cameraDelta: vec4<f32>,
  previousVpRte: mat4x4<f32>,
  inverseCurrentVpRte: mat4x4<f32>,
};

@group(0) @binding(0) var currentColorTex: texture_2d<f32>;
@group(0) @binding(1) var historyColorTex: texture_2d<f32>;
@group(0) @binding(2) var velocityTex: texture_2d<f32>;
@group(0) @binding(3) var depthTex: texture_2d<f32>;
@group(0) @binding(4) var linearSampler: sampler;
@group(0) @binding(5) var<uniform> tsr: TSRParams;
@group(0) @binding(6) var resolvedOut: texture_storage_2d<rgba16float, write>;

fn resolveHyperbolicDepth(sampledDepth: f32) -> f32 {
  if (tsr.params1.w < 0.5 || tsr.params1.w > 1.5) {
    return sampledDepth;
  }
  let near = tsr.frustum.x;
  let far = tsr.frustum.y;
  let log2FarPlusOne = tsr.frustum.z;
  if (far <= near || log2FarPlusOne <= 0.0) {
    return sampledDepth;
  }
  let depthFromNear = exp2(sampledDepth * log2FarPlusOne) - 1.0;
  let eyeDepth = max(depthFromNear + near, near);
  return clamp((far * (eyeDepth - near)) / (eyeDepth * (far - near)), 0.0, 0.999999);
}

fn reprojectDepthUV(uv: vec2<f32>, rawDepth: f32, reverseZ: bool) -> vec2<f32> {
  if (tsr.frustum.w < 0.5) {
    return uv;
  }
  let depth = select(min(rawDepth, 0.9999), max(rawDepth, 1.0e-20), reverseZ);
  let isSky = select((rawDepth >= 1.0), (rawDepth <= 0.0), reverseZ);
  let ndcDepth = resolveHyperbolicDepth(depth);
  let ndcCurr = vec3<f32>(uv * 2.0 - 1.0, ndcDepth);
  let ndcCurrWebGPU = vec3<f32>(ndcCurr.x, -ndcCurr.y, ndcCurr.z);
  let clipCurr = tsr.inverseCurrentVpRte * vec4<f32>(ndcCurrWebGPU, 1.0);
  if (abs(clipCurr.w) < 1.0e-20) {
    return uv;
  }
  let eyePosCurr = clipCurr.xyz / clipCurr.w;
  let delta = select(tsr.cameraDelta.xyz, vec3<f32>(0.0), isSky);
  let clipPrev = tsr.previousVpRte * vec4<f32>(eyePosCurr + delta, 1.0);
  if (clipPrev.w <= 0.0) {
    return uv;
  }
  let ndcPrevWebGPU = clipPrev.xyz / clipPrev.w;
  let prevUV = vec2<f32>(ndcPrevWebGPU.x, -ndcPrevWebGPU.y) * 0.5 + 0.5;
  if (length(prevUV - uv) > 0.1) {
    return uv;
  }
  return prevUV;
}

fn rgbToYCoCg(rgb: vec3<f32>) -> vec3<f32> {
  let co = rgb.r - rgb.b;
  let tmp = rgb.b + co * 0.5;
  let cg = rgb.g - tmp;
  let y = tmp + cg * 0.5;
  return vec3<f32>(y, co, cg);
}

fn yCoCgToRgb(ycocg: vec3<f32>) -> vec3<f32> {
  let tmp = ycocg.x - ycocg.z * 0.5;
  let g = ycocg.z + tmp;
  let b = tmp - ycocg.y * 0.5;
  let r = b + ycocg.y;
  return max(vec3<f32>(r, g, b), vec3<f32>(0.0));
}

fn karisTonemap(c: vec3<f32>) -> vec3<f32> {
  let luma = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  return c / (1.0 + max(luma, 0.0));
}

fn karisInverseTonemap(c: vec3<f32>) -> vec3<f32> {
  let luma = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  return c / max(1.0 - min(luma, 0.999), 1.0e-4);
}

// 5-tap Jorge Jimenez / Filmic SMAA Catmull-Rom bicubic filter
fn sampleHistoryCatmullRom5Tap(uv: vec2<f32>, texelSize: vec2<f32>) -> vec3<f32> {
  let texDims = vec2<f32>(1.0) / max(texelSize, vec2<f32>(1.0e-6));
  let samplePos = uv * texDims;
  let texPos1 = floor(samplePos - vec2<f32>(0.5)) + vec2<f32>(0.5);
  let f = samplePos - texPos1;

  let w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  let w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let w3 = f * f * (-0.5 + 0.5 * f);

  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2<f32>(1.0e-5));

  let texPos0 = (texPos1 - vec2<f32>(1.0)) * texelSize;
  let texPos3 = (texPos1 + vec2<f32>(2.0)) * texelSize;
  let texPos12 = (texPos1 + offset12) * texelSize;

  var accum = vec3<f32>(0.0);
  var wSum: f32 = 0.0;

  let cMidX0 = textureSampleLevel(historyColorTex, linearSampler, vec2<f32>(texPos12.x, texPos0.y), 0.0).rgb;
  let wMidX0 = w12.x * w0.y;
  accum = accum + cMidX0 * wMidX0;
  wSum = wSum + wMidX0;

  let c0MidY = textureSampleLevel(historyColorTex, linearSampler, vec2<f32>(texPos0.x, texPos12.y), 0.0).rgb;
  let w0MidY = w0.x * w12.y;
  accum = accum + c0MidY * w0MidY;
  wSum = wSum + w0MidY;

  let cCenter = textureSampleLevel(historyColorTex, linearSampler, texPos12, 0.0).rgb;
  let wCenter = w12.x * w12.y;
  accum = accum + cCenter * wCenter;
  wSum = wSum + wCenter;

  let c3MidY = textureSampleLevel(historyColorTex, linearSampler, vec2<f32>(texPos3.x, texPos12.y), 0.0).rgb;
  let w3MidY = w3.x * w12.y;
  accum = accum + c3MidY * w3MidY;
  wSum = wSum + w3MidY;

  let cMidX3 = textureSampleLevel(historyColorTex, linearSampler, vec2<f32>(texPos12.x, texPos3.y), 0.0).rgb;
  let wMidX3 = w12.x * w3.y;
  accum = accum + cMidX3 * wMidX3;
  wSum = wSum + wMidX3;

  return max(accum / max(wSum, 1.0e-5), vec3<f32>(0.0));
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let outDims = vec2<i32>(textureDimensions(resolvedOut));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= outDims.x || coord.y >= outDims.y) {
    return;
  }

  let texelSize = tsr.params0.xy;
  let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) * texelSize;
  let unjitteredUv = clamp(uv - tsr.params1.xy, vec2<f32>(0.0), vec2<f32>(1.0));
  let currentSample = textureSampleLevel(currentColorTex, linearSampler, unjitteredUv, 0.0);

  if (tsr.params0.w < 0.5) {
    textureStore(resolvedOut, coord, vec4<f32>(currentSample.rgb, currentSample.a));
    return;
  }

  // Closest-depth 3x3 velocity dilation
  let depthDims = vec2<i32>(max(textureDimensions(depthTex), vec2<u32>(1u)));
  let velDims = vec2<i32>(max(textureDimensions(velocityTex), vec2<u32>(1u)));
  let reverseZ = tsr.params1.w > 1.5;
  var bestDepth = select(1.0, 0.0, reverseZ);
  var bestOffset = vec2<i32>(0);

  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      let dc = clamp(coord + vec2<i32>(dx, dy), vec2<i32>(0), depthDims - vec2<i32>(1));
      let d = textureLoad(depthTex, dc, 0).r;
      let closer = select((d < bestDepth), (d > bestDepth), reverseZ);
      if (closer) {
        bestDepth = d;
        bestOffset = vec2<i32>(dx, dy);
      }
    }
  }

  let vc = clamp(coord + bestOffset, vec2<i32>(0), velDims - vec2<i32>(1));
  let rawVelocity = textureLoad(velocityTex, vc, 0).xy;
  let hasModelVelocity = abs(rawVelocity.x) >= 1.0e-5 || abs(rawVelocity.y) >= 1.0e-5;
  let centerDepth = textureLoad(depthTex, clamp(coord, vec2<i32>(0), depthDims - vec2<i32>(1)), 0).r;
  let prevUv = select(
    reprojectDepthUV(unjitteredUv, centerDepth, reverseZ),
    uv - rawVelocity * vec2<f32>(0.5, -0.5),
    hasModelVelocity,
  );

  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    textureStore(resolvedOut, coord, vec4<f32>(currentSample.rgb, currentSample.a));
    return;
  }

  // 3x3 YCoCg moments for variance clipping
  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  for (var ny: i32 = -1; ny <= 1; ny = ny + 1) {
    for (var nx: i32 = -1; nx <= 1; nx = nx + 1) {
      let cc = clamp(coord + vec2<i32>(nx, ny), vec2<i32>(0), outDims - vec2<i32>(1));
      let tapRgb = karisTonemap(textureLoad(currentColorTex, cc, 0).rgb);
      let ycc = rgbToYCoCg(tapRgb);
      m1 = m1 + ycc;
      m2 = m2 + ycc * ycc;
    }
  }
  let mean = m1 * (1.0 / 9.0);
  let variance = max(m2 * (1.0 / 9.0) - mean * mean, vec3<f32>(0.0));
  let sigma = sqrt(variance);
  let gamma = 1.25;
  let boxMin = mean - gamma * sigma;
  let boxMax = mean + gamma * sigma;

  let histLinear = sampleHistoryCatmullRom5Tap(prevUv, texelSize);
  let histYcc = clamp(rgbToYCoCg(karisTonemap(histLinear)), boxMin, boxMax);
  let curYcc = rgbToYCoCg(karisTonemap(currentSample.rgb));

  let uvVelocity = uv - prevUv;
  let motionPixels = length(uvVelocity / max(texelSize, vec2<f32>(1.0e-6)));
  let motionBoost = clamp(motionPixels * 0.04, 0.0, 0.35);
  let translucentMask = 1.0 - smoothstep(0.85, 0.99, clamp(currentSample.a, 0.0, 1.0));
  let contrastMask = clamp((sigma.x - 0.12) * 2.5, 0.0, 1.0) * 0.5;
  let reactiveBoost = max(translucentMask * 0.8, contrastMask) * clamp(tsr.cameraDelta.w, 0.0, 1.0);
  let alpha = clamp(tsr.params0.z + motionBoost + reactiveBoost, 0.04, 0.85);
  let blendedYcc = mix(histYcc, curYcc, alpha);
  let resolvedLinear = karisInverseTonemap(yCoCgToRgb(blendedYcc));

  // Optional mild unsharp mask controlled by sharpness (tsr.params1.z)
  let sharpStrength = clamp(tsr.params1.z, 0.0, 0.5);
  let detail = currentSample.rgb - karisInverseTonemap(yCoCgToRgb(mean));
  let sharpened = max(resolvedLinear + detail * sharpStrength * 0.25, vec3<f32>(0.0));

  textureStore(resolvedOut, coord, vec4<f32>(sharpened, currentSample.a));
}
`;

export class WebGPUTSRCompute {
  private _device: GPUDevice | null = null;
  private _width = 0;
  private _height = 0;
  private _outputTex: GPUTexture | null = null;
  private _outputView: GPUTextureView | null = null;
  private _fallbackHistoryTex: GPUTexture | null = null;
  private _fallbackHistoryView: GPUTextureView | null = null;
  private _hasFallbackHistory = false;
  private _sampler: GPUSampler | null = null;
  private _paramsBuf: GPUBuffer | null = null;
  private _bgl: GPUBindGroupLayout | null = null;
  private _pipeline: GPUComputePipeline | null = null;
  private _placeholderVelocityTex: GPUTexture | null = null;
  private _placeholderVelocityView: GPUTextureView | null = null;
  private _paramsScratch = new Float32Array(48);
  private _dispatchCount = 0;

  get dispatchCount(): number {
    return this._dispatchCount;
  }

  get width(): number {
    return this._width;
  }

  get height(): number {
    return this._height;
  }

  get isReady(): boolean {
    return (
      this._pipeline !== null &&
      this._outputView !== null &&
      this._paramsBuf !== null
    );
  }

  resetHistory(): void {
    this._hasFallbackHistory = false;
  }

  initialize(device: GPUDevice, width: number, height: number): void {
    this.destroy();
    this._device = device;
    this._width = Math.max(1, width);
    this._height = Math.max(1, height);

    this._outputTex = device.createTexture({
      label: "TSR-Resolved-Storage",
      size: { width: this._width, height: this._height },
      format: "rgba16float",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    this._outputView = this._outputTex.createView();

    this._fallbackHistoryTex = device.createTexture({
      label: "TSR-Fallback-History",
      size: { width: this._width, height: this._height },
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this._fallbackHistoryView = this._fallbackHistoryTex.createView();
    this._hasFallbackHistory = false;

    this._placeholderVelocityTex = device.createTexture({
      label: "TSR-Zero-Velocity",
      size: { width: 1, height: 1 },
      format: "rg16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this._placeholderVelocityView = this._placeholderVelocityTex.createView();

    this._sampler = device.createSampler({
      label: "TSR-Linear-Sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this._paramsBuf = device.createBuffer({
      label: "TSR-Params-UB",
      size: 192,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this._bgl = device.createBindGroupLayout({
      label: "TSR-Resolve-BGL",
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
          texture: { sampleType: "unfilterable-float" },
        },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "unfilterable-float" },
        },
        {
          binding: 4,
          visibility: GPUShaderStage.COMPUTE,
          sampler: { type: "filtering" },
        },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 6,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" },
        },
      ],
    });

    const mod = device.createShaderModule({
      label: "TSR-Resolve-Compute-Module",
      code: TSR_RESOLVE_COMPUTE_WGSL,
    });
    this._pipeline = device.createComputePipeline({
      label: "TSR-Resolve-Compute-Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this._bgl] }),
      compute: { module: mod, entryPoint: "main" },
    });
  }

  execute(
    encoder: GPUCommandEncoder,
    currentView: GPUTextureView,
    historyReadView: GPUTextureView,
    depthView: GPUTextureView,
    velocityView: GPUTextureView | null,
    options: {
      blendWeight: number;
      historyValid: boolean;
      jitterUvX: number;
      jitterUvY: number;
      sharpness: number;
      depthMode: number;
      near: number;
      far: number;
      reactiveStrength?: number;
      cameraDelta?: readonly [number, number, number];
      previousVpRte?: ArrayLike<number>;
      inverseCurrentVpRte?: ArrayLike<number>;
      historyWriteTexture?: GPUTexture | null;
      historyFormat?: GPUTextureFormat;
    },
    timestampProvider?: WebGPUPassTimestampProvider,
  ): GPUTextureView | null {
    if (!this._device || !this.isReady) {
      return null;
    }

    const p = this._paramsScratch;
    p[0] = 1.0 / this._width;
    p[1] = 1.0 / this._height;
    p[2] = options.blendWeight;
    p[3] = options.historyValid ? 1.0 : 0.0;
    p[4] = options.jitterUvX;
    p[5] = options.jitterUvY;
    p[6] = options.sharpness;
    p[7] = options.depthMode;
    p[8] = options.near;
    p[9] = options.far;
    p[10] =
      options.depthMode > 0.5 &&
      options.depthMode < 1.5 &&
      options.far > options.near
        ? Math.log2(options.far - options.near + 1.0)
        : 0.0;
    const hasMatrices =
      options.previousVpRte !== undefined &&
      options.inverseCurrentVpRte !== undefined;
    p[11] = hasMatrices ? 1.0 : 0.0;
    p[12] = options.cameraDelta?.[0] ?? 0.0;
    p[13] = options.cameraDelta?.[1] ?? 0.0;
    p[14] = options.cameraDelta?.[2] ?? 0.0;
    p[15] = options.reactiveStrength ?? 0.0;
    if (hasMatrices) {
      for (let i = 0; i < 16; i++) {
        p[16 + i] = options.previousVpRte![i];
        p[32 + i] = options.inverseCurrentVpRte![i];
      }
    } else {
      p.fill(0, 16, 48);
    }

    this._device.queue.writeBuffer(
      this._paramsBuf!,
      0,
      p.buffer,
      p.byteOffset,
      p.byteLength,
    );

    const compatibleExternalHistory =
      (options.historyFormat ?? "rgba16float") === "rgba16float" &&
      Boolean(options.historyWriteTexture);
    const effectiveHistoryReadView = compatibleExternalHistory
      ? historyReadView
      : this._hasFallbackHistory
        ? this._fallbackHistoryView!
        : currentView;

    const bg = this._device.createBindGroup({
      label: "TSR-Resolve-BG",
      layout: this._bgl!,
      entries: [
        { binding: 0, resource: currentView },
        { binding: 1, resource: effectiveHistoryReadView },
        {
          binding: 2,
          resource: velocityView ?? this._placeholderVelocityView!,
        },
        { binding: 3, resource: depthView },
        { binding: 4, resource: this._sampler! },
        { binding: 5, resource: { buffer: this._paramsBuf! } },
        { binding: 6, resource: this._outputView! },
      ],
    });

    const desc: GPUComputePassDescriptor = { label: "TSR-Resolve-Compute" };
    const pass = encoder.beginComputePass(
      timestampProvider?.withComputePassTimestamps?.(desc) ?? desc,
    );
    pass.setPipeline(this._pipeline!);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(
      Math.ceil(this._width / 8),
      Math.ceil(this._height / 8),
      1,
    );
    pass.end();

    if (
      compatibleExternalHistory &&
      options.historyWriteTexture &&
      this._outputTex
    ) {
      encoder.copyTextureToTexture(
        { texture: this._outputTex },
        { texture: options.historyWriteTexture },
        { width: this._width, height: this._height, depthOrArrayLayers: 1 },
      );
    } else if (this._fallbackHistoryTex && this._outputTex) {
      encoder.copyTextureToTexture(
        { texture: this._outputTex },
        { texture: this._fallbackHistoryTex },
        { width: this._width, height: this._height, depthOrArrayLayers: 1 },
      );
      this._hasFallbackHistory = true;
    }

    this._dispatchCount++;
    return this._outputView;
  }

  destroy(): void {
    this._outputTex?.destroy();
    this._fallbackHistoryTex?.destroy();
    this._placeholderVelocityTex?.destroy();
    this._paramsBuf?.destroy();
    this._outputTex = null;
    this._outputView = null;
    this._fallbackHistoryTex = null;
    this._fallbackHistoryView = null;
    this._hasFallbackHistory = false;
    this._placeholderVelocityTex = null;
    this._placeholderVelocityView = null;
    this._paramsBuf = null;
    this._sampler = null;
    this._pipeline = null;
    this._bgl = null;
    this._device = null;
  }
}
export default WebGPUTSRCompute;
