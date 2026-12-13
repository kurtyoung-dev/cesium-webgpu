/// <reference types="@webgpu/types" />
/**
 * Compute-shader XeGTAO visibility-bitmask horizon integral and depth-aware
 * 3x3 spatial denoiser for `AmbientOcclusionEffect` (`algorithm: "xegtao"`).
 *
 * References:
 *   - Filip Strugar et al., "XeGTAO" (Intel 2021) — slice-based cosine-weighted
 *     horizon visibility bitmask and spatial edge-stopping denoise filter,
 *     implemented cleanly in WGSL compute.
 *
 * @module WebGPUXeGTAOCompute
 */

import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

export const XEGTAO_GENERATE_COMPUTE_WGSL = /* wgsl */ `
struct XeGTAOParams {
  // x = intensity, y = bias, z = lengthCap, w = stepCount
  params0: vec4<f32>,
  // x = sliceCount, y = 1/width, z = 1/height, w = frameIndex
  params1: vec4<f32>,
  // x = near, y = far, z = logActive, w = useGBufferNormal
  frustum: vec4<f32>,
};

@group(0) @binding(0) var depthTexture: texture_2d<f32>;
@group(0) @binding(1) var gBufferNormalTexture: texture_2d<f32>;
@group(0) @binding(2) var<uniform> params: XeGTAOParams;
@group(0) @binding(3) var aoRawOut: texture_storage_2d<rgba16float, write>;

const PI: f32 = 3.14159265359;
const HALF_PI: f32 = 1.57079632679;

fn logDepthReverse(logZ: f32, near: f32, far: f32) -> f32 {
  if (far <= near) {
    return logZ;
  }
  let log2Far = log2((far - near) + 1.0);
  let depthFromNear = exp2(logZ * log2Far) - 1.0;
  let depthFromCamera = depthFromNear + near;
  return far * (1.0 - near / depthFromCamera) / (far - near);
}

fn loadLinearDepth(coord: vec2<i32>, dims: vec2<i32>) -> f32 {
  let c = clamp(coord, vec2<i32>(0), dims - vec2<i32>(1));
  let raw = textureLoad(depthTexture, c, 0).r;
  let near = params.frustum.x;
  let far = params.frustum.y;
  if (params.frustum.z > 1.5) {
    if (raw <= 0.0) {
      return far;
    }
    return (near * far) / max(near + raw * (far - near), 1.0e-12);
  }
  var d = raw;
  if (params.frustum.z > 0.5) {
    d = logDepthReverse(raw, near, far);
  }
  return (near * far) / max(far - d * (far - near), 1.0e-6);
}

fn coordToEye(coord: vec2<i32>, outDims: vec2<i32>, depthDims: vec2<i32>) -> vec3<f32> {
  let clampedOut = clamp(coord, vec2<i32>(0), max(outDims - vec2<i32>(1), vec2<i32>(0)));
  let uv = (vec2<f32>(clampedOut) + vec2<f32>(0.5)) * params.params1.yz;
  let depthCoord = clamp(
    vec2<i32>(uv * vec2<f32>(depthDims)),
    vec2<i32>(0),
    max(depthDims - vec2<i32>(1), vec2<i32>(0)),
  );
  let depth = loadLinearDepth(depthCoord, depthDims);
  let xy = 2.0 * uv - vec2<f32>(1.0);
  return vec3<f32>(xy * depth, -depth);
}

fn reconstructNormal(posEC: vec3<f32>, coord: vec2<i32>, outDims: vec2<i32>, depthDims: vec2<i32>) -> vec3<f32> {
  if (params.frustum.w > 0.5) {
    let nDims = vec2<i32>(max(textureDimensions(gBufferNormalTexture), vec2<u32>(1u)));
    let uv = (vec2<f32>(coord) + vec2<f32>(0.5)) * params.params1.yz;
    let nc = clamp(vec2<i32>(uv * vec2<f32>(nDims)), vec2<i32>(0), max(nDims - vec2<i32>(1), vec2<i32>(0)));
    let nSample = textureLoad(gBufferNormalTexture, nc, 0).xyz;
    if (dot(nSample, nSample) > 0.01) {
      return normalize(nSample);
    }
  }
  let pL = coordToEye(coord + vec2<i32>(-1, 0), outDims, depthDims);
  let pR = coordToEye(coord + vec2<i32>(1, 0), outDims, depthDims);
  let pU = coordToEye(coord + vec2<i32>(0, -1), outDims, depthDims);
  let pD = coordToEye(coord + vec2<i32>(0, 1), outDims, depthDims);
  let dx = select(pR - posEC, posEC - pL, (abs(pL.z - posEC.z) < abs(pR.z - posEC.z)));
  let dy = select(pD - posEC, posEC - pU, (abs(pU.z - posEC.z) < abs(pD.z - posEC.z)));
  return normalize(cross(dx, -dy));
}

fn spatialTemporalNoise(coord: vec2<u32>, frameIdx: u32) -> vec2<f32> {
  // R2 + Hilbert-like spatiotemporal hash from XeGTAO
  let idx = (coord.x * 1664525u + coord.y * 1013904223u) + frameIdx * 2654435761u;
  let n0 = fract(52.9829189 * fract(0.06711056 * f32(coord.x) + 0.00583715 * f32(coord.y) + f32(frameIdx & 63u) * 0.6180339887));
  let n1 = f32((idx >> 8u) & 1023u) * (1.0 / 1024.0);
  return vec2<f32>(n0, n1);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let outDims = vec2<i32>(textureDimensions(aoRawOut));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= outDims.x || coord.y >= outDims.y) {
    return;
  }

  let depthDims = vec2<i32>(max(textureDimensions(depthTexture), vec2<u32>(1u)));
  let posEC = coordToEye(coord, outDims, depthDims);
  let viewDepth = -posEC.z;
  let lengthCap = max(params.params0.z, 0.01);
  if (viewDepth > params.frustum.y - lengthCap) {
    textureStore(aoRawOut, coord, vec4<f32>(1.0, viewDepth, 0.0, 1.0));
    return;
  }

  let normalEC = reconstructNormal(posEC, coord, outDims, depthDims);
  let viewDir = normalize(-posEC);
  let noise = spatialTemporalNoise(gid.xy, u32(params.params1.w));
  let sliceCount = clamp(i32(params.params1.x), 1, 8);
  let stepCount = clamp(i32(params.params0.w), 2, 16);
  let metersPerPixel = max(2.0 * params.params1.y * viewDepth, 1.0e-4);
  let radiusPx = clamp(lengthCap / metersPerPixel, 1.5, 96.0);
  let bias = params.params0.y;

  var visibilityAccum: f32 = 0.0;

  for (var slice: i32 = 0; slice < sliceCount; slice = slice + 1) {
    let phi = (f32(slice) + noise.x) * (PI / f32(sliceCount));
    let omega = vec2<f32>(cos(phi), sin(phi));
    var bitmask: u32 = 0u;

    for (var s: i32 = 1; s <= stepCount; s = s + 1) {
      let t = (f32(s) - 0.5 + noise.y * 0.5) / f32(stepCount);
      let offsetPx = omega * max(t * t * radiusPx, 1.0);

      for (var side: i32 = -1; side <= 1; side = side + 2) {
        let sampleCoord = coord + vec2<i32>(round(offsetPx * f32(side)));
        if (sampleCoord.x < 0 || sampleCoord.y < 0 || sampleCoord.x >= outDims.x || sampleCoord.y >= outDims.y) {
          continue;
        }
        let samplePos = coordToEye(sampleCoord, outDims, depthDims);
        let delta = samplePos - posEC;
        let dist = length(delta);
        if (dist <= 1.0e-4 || dist > lengthCap * 1.25) {
          continue;
        }
        let dir = delta / dist;
        let cosHorizon = clamp(dot(dir, viewDir) - bias, -1.0, 1.0);
        let cosNormal = dot(dir, normalEC);
        if (cosNormal > 0.0) {
          // Map horizon wedge onto 32-bit hemisphere visibility bitmask
          let hAngle = acos(cosHorizon);
          let centerBit = clamp(i32((1.0 - hAngle / PI) * 31.0), 0, 31);
          let thicknessBits = 3;
          let loBit = max(0, centerBit - thicknessBits);
          let span = u32(centerBit - loBit + 1);
          let mask = select((1u << span) - 1u, 0xffffffffu, (span >= 32u)) << u32(loBit);
          bitmask = bitmask | mask;
        }
      }
    }

    let occludedBits = f32(countOneBits(bitmask));
    let sliceVis = 1.0 - clamp(occludedBits * (1.0 / 32.0), 0.0, 1.0);
    visibilityAccum = visibilityAccum + sliceVis;
  }

  let rawVis = visibilityAccum / f32(sliceCount);
  let ao = clamp(pow(rawVis, max(params.params0.x * 0.35, 0.1)), 0.0, 1.0);
  textureStore(aoRawOut, coord, vec4<f32>(ao, viewDepth, 0.0, 1.0));
}
`;

export const XEGTAO_DENOISE_COMPUTE_WGSL = /* wgsl */ `
struct DenoiseParams {
  // x = depthSigma, y = blurStrength, z, w = unused
  params: vec4<f32>,
};

@group(0) @binding(0) var aoRawIn: texture_2d<f32>;
@group(0) @binding(1) var<uniform> denoise: DenoiseParams;
@group(0) @binding(2) var aoFilteredOut: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(aoFilteredOut));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= dims.x || coord.y >= dims.y) {
    return;
  }

  let center = textureLoad(aoRawIn, coord, 0);
  let centerAo = center.r;
  let centerDepth = max(center.g, 1.0e-4);
  let invDepth = 1.0 / (centerDepth * max(denoise.params.x, 0.002));

  var sumAo = centerAo * 4.0;
  var sumW = 4.0;

  for (var dy: i32 = -1; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = -1; dx <= 1; dx = dx + 1) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let sc = clamp(coord + vec2<i32>(dx, dy), vec2<i32>(0), dims - vec2<i32>(1));
      let tap = textureLoad(aoRawIn, sc, 0);
      let depthDiff = abs(tap.g - centerDepth) * invDepth;
      let spatialW = select(1.0, 2.0, (dx == 0 || dy == 0));
      let edgeW = exp(-depthDiff * depthDiff);
      let w = spatialW * edgeW;
      sumAo = sumAo + tap.r * w;
      sumW = sumW + w;
    }
  }

  let filtered = clamp(sumAo / max(sumW, 1.0e-4), 0.0, 1.0);
  textureStore(aoFilteredOut, coord, vec4<f32>(filtered, filtered, filtered, 1.0));
}
`;

export const XEGTAO_BILATERAL_UPSAMPLE_WGSL = /* wgsl */ `
struct UpsampleParams {
  // xy = fullDims, zw = halfDims
  dims: vec4<f32>,
  // x = near, y = far, z = logActive, w = depthSharpness
  frustum: vec4<f32>,
};

@group(0) @binding(0) var aoHalfIn: texture_2d<f32>;
@group(0) @binding(1) var depthTexture: texture_2d<f32>;
@group(0) @binding(2) var<uniform> upsample: UpsampleParams;
@group(0) @binding(3) var aoFullOut: texture_storage_2d<rgba16float, write>;

fn upsampleLogDepthReverse(logZ: f32, near: f32, far: f32) -> f32 {
  if (far <= near) {
    return logZ;
  }
  let log2Far = log2((far - near) + 1.0);
  let depthFromNear = exp2(logZ * log2Far) - 1.0;
  let depthFromCamera = depthFromNear + near;
  return far * (1.0 - near / max(depthFromCamera, 1.0e-12)) / (far - near);
}

fn upsampleLoadLinearDepth(coord: vec2<i32>, dims: vec2<i32>) -> f32 {
  let c = clamp(coord, vec2<i32>(0), max(dims - vec2<i32>(1), vec2<i32>(0)));
  let raw = textureLoad(depthTexture, c, 0).r;
  let near = upsample.frustum.x;
  let far = upsample.frustum.y;
  if (upsample.frustum.z > 1.5) {
    if (raw <= 0.0) {
      return far;
    }
    return (near * far) / max(near + raw * (far - near), 1.0e-12);
  }
  var d = raw;
  if (upsample.frustum.z > 0.5) {
    d = upsampleLogDepthReverse(raw, near, far);
  }
  return (near * far) / max(far - d * (far - near), 1.0e-6);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let fullDims = vec2<i32>(textureDimensions(aoFullOut));
  let coord = vec2<i32>(gid.xy);
  if (coord.x >= fullDims.x || coord.y >= fullDims.y) {
    return;
  }

  let halfDims = vec2<i32>(max(textureDimensions(aoHalfIn), vec2<u32>(1u)));
  let depthDims = vec2<i32>(max(textureDimensions(depthTexture), vec2<u32>(1u)));
  let fullDepth = max(upsampleLoadLinearDepth(coord, depthDims), 1.0e-4);

  let halfPos = (vec2<f32>(coord) + vec2<f32>(0.5)) * (vec2<f32>(halfDims) / max(vec2<f32>(fullDims), vec2<f32>(1.0))) - vec2<f32>(0.5);
  let baseCoord = vec2<i32>(floor(halfPos));
  let frac = clamp(halfPos - vec2<f32>(baseCoord), vec2<f32>(0.0), vec2<f32>(1.0));
  let sharpness = max(upsample.frustum.w, 0.01);
  let invEdgeScale = 1.0 / max(fullDepth * sharpness, 1.0e-4);

  var accumAo: f32 = 0.0;
  var weightSum: f32 = 0.0;

  for (var dy: i32 = 0; dy <= 1; dy = dy + 1) {
    let wy = select(1.0 - frac.y, frac.y, dy == 1);
    for (var dx: i32 = 0; dx <= 1; dx = dx + 1) {
      let wx = select(1.0 - frac.x, frac.x, dx == 1);
      let hc = clamp(baseCoord + vec2<i32>(dx, dy), vec2<i32>(0), halfDims - vec2<i32>(1));
      let tapAo = textureLoad(aoHalfIn, hc, 0).r;
      let tapUv = (vec2<f32>(hc) + vec2<f32>(0.5)) / max(vec2<f32>(halfDims), vec2<f32>(1.0));
      let dc = clamp(vec2<i32>(tapUv * vec2<f32>(depthDims)), vec2<i32>(0), depthDims - vec2<i32>(1));
      let tapDepth = max(upsampleLoadLinearDepth(dc, depthDims), 1.0e-4);
      let depthW = exp(-abs(fullDepth - tapDepth) * invEdgeScale);
      let w = max(wx * wy * depthW, 1.0e-5);
      accumAo = accumAo + tapAo * w;
      weightSum = weightSum + w;
    }
  }

  let ao = clamp(accumAo / max(weightSum, 1.0e-5), 0.0, 1.0);
  textureStore(aoFullOut, coord, vec4<f32>(ao, ao, ao, 1.0));
}
`;

export class WebGPUXeGTAOCompute {
  private _device: GPUDevice | null = null;
  private _width = 0;
  private _height = 0;
  private _workWidth = 0;
  private _workHeight = 0;
  private _halfResolution = false;
  private _rawTex: GPUTexture | null = null;
  private _rawView: GPUTextureView | null = null;
  private _filteredTex: GPUTexture | null = null;
  private _filteredView: GPUTextureView | null = null;
  private _upsampledTex: GPUTexture | null = null;
  private _upsampledView: GPUTextureView | null = null;
  private _genBGL: GPUBindGroupLayout | null = null;
  private _denoiseBGL: GPUBindGroupLayout | null = null;
  private _upsampleBGL: GPUBindGroupLayout | null = null;
  private _genPipeline: GPUComputePipeline | null = null;
  private _denoisePipeline: GPUComputePipeline | null = null;
  private _upsamplePipeline: GPUComputePipeline | null = null;
  private _genParamsBuf: GPUBuffer | null = null;
  private _denoiseParamsBuf: GPUBuffer | null = null;
  private _upsampleParamsBuf: GPUBuffer | null = null;
  private _cachedDepthView: GPUTextureView | null = null;
  private _cachedNormalView: GPUTextureView | null = null;
  private _cachedGenBG: GPUBindGroup | null = null;
  private _cachedDenBG: GPUBindGroup | null = null;
  private _cachedUpsampleBG: GPUBindGroup | null = null;
  private _bindGroupCreationCount = 0;
  private _frameCounter = 0;
  private _paramsScratch = new Float32Array(12);
  private _upsampleScratch = new Float32Array(8);

  get filteredView(): GPUTextureView | null {
    return this._halfResolution ? this._upsampledView : this._filteredView;
  }

  get halfResolution(): boolean {
    return this._halfResolution;
  }

  get workWidth(): number {
    return this._workWidth;
  }

  get workHeight(): number {
    return this._workHeight;
  }

  get bindGroupCreationCount(): number {
    return this._bindGroupCreationCount;
  }

  get isReady(): boolean {
    return (
      this._genPipeline !== null &&
      this._denoisePipeline !== null &&
      this._rawView !== null &&
      this._filteredView !== null &&
      (!this._halfResolution ||
        (this._upsamplePipeline !== null && this._upsampledView !== null))
    );
  }

  initialize(
    device: GPUDevice,
    width: number,
    height: number,
    options?: { halfResolution?: boolean },
  ): void {
    this.destroy();
    this._device = device;
    this._width = Math.max(1, width);
    this._height = Math.max(1, height);
    this._halfResolution = options?.halfResolution === true;
    this._workWidth = this._halfResolution
      ? Math.max(1, this._width >> 1)
      : this._width;
    this._workHeight = this._halfResolution
      ? Math.max(1, this._height >> 1)
      : this._height;

    const texUsage =
      GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    this._rawTex = device.createTexture({
      label: "XeGTAO-Raw-Storage",
      size: { width: this._workWidth, height: this._workHeight },
      format: "rgba16float",
      usage: texUsage,
    });
    this._rawView = this._rawTex.createView();

    this._filteredTex = device.createTexture({
      label: "XeGTAO-Filtered-Storage",
      size: { width: this._workWidth, height: this._workHeight },
      format: "rgba16float",
      usage: texUsage,
    });
    this._filteredView = this._filteredTex.createView();

    this._genParamsBuf = device.createBuffer({
      label: "XeGTAO-Gen-UB",
      size: 48,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._denoiseParamsBuf = device.createBuffer({
      label: "XeGTAO-Denoise-UB",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(
      this._denoiseParamsBuf,
      0,
      new Float32Array([0.025, 1.0, 0.0, 0.0]),
    );

    this._genBGL = device.createBindGroupLayout({
      label: "XeGTAO-Gen-BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "unfilterable-float" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "float" },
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

    this._denoiseBGL = device.createBindGroupLayout({
      label: "XeGTAO-Denoise-BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "float" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" },
        },
      ],
    });

    const genMod = device.createShaderModule({
      label: "XeGTAO-Generate-Module",
      code: XEGTAO_GENERATE_COMPUTE_WGSL,
    });
    const denMod = device.createShaderModule({
      label: "XeGTAO-Denoise-Module",
      code: XEGTAO_DENOISE_COMPUTE_WGSL,
    });

    this._genPipeline = device.createComputePipeline({
      label: "XeGTAO-Generate-Pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [this._genBGL] }),
      compute: { module: genMod, entryPoint: "main" },
    });
    this._denoisePipeline = device.createComputePipeline({
      label: "XeGTAO-Denoise-Pipeline",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this._denoiseBGL],
      }),
      compute: { module: denMod, entryPoint: "main" },
    });

    if (this._halfResolution) {
      this._upsampledTex = device.createTexture({
        label: "XeGTAO-Upsampled-Storage",
        size: { width: this._width, height: this._height },
        format: "rgba16float",
        usage: texUsage,
      });
      this._upsampledView = this._upsampledTex.createView();
      this._upsampleParamsBuf = device.createBuffer({
        label: "XeGTAO-Upsample-UB",
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this._upsampleBGL = device.createBindGroupLayout({
        label: "XeGTAO-Upsample-BGL",
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: "float" },
          },
          {
            binding: 1,
            visibility: GPUShaderStage.COMPUTE,
            texture: { sampleType: "unfilterable-float" },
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
      const upMod = device.createShaderModule({
        label: "XeGTAO-Upsample-Module",
        code: XEGTAO_BILATERAL_UPSAMPLE_WGSL,
      });
      this._upsamplePipeline = device.createComputePipeline({
        label: "XeGTAO-Upsample-Pipeline",
        layout: device.createPipelineLayout({
          bindGroupLayouts: [this._upsampleBGL],
        }),
        compute: { module: upMod, entryPoint: "main" },
      });
    }
  }

  execute(
    encoder: GPUCommandEncoder,
    depthView: GPUTextureView,
    normalView: GPUTextureView,
    options: {
      intensity: number;
      bias: number;
      lengthCap: number;
      stepCount: number;
      directionCount: number;
      near: number;
      far: number;
      logActive: number;
      useGBufferNormal: boolean;
    },
    timestampProvider?: WebGPUPassTimestampProvider,
  ): GPUTextureView | null {
    if (!this._device || !this.isReady) {
      return null;
    }

    const p = this._paramsScratch;
    p[0] = options.intensity;
    p[1] = options.bias;
    p[2] = options.lengthCap;
    p[3] = Math.min(16, Math.max(2, options.stepCount));
    p[4] = Math.min(8, Math.max(1, Math.round(options.directionCount * 0.5)));
    p[5] = 1.0 / this._workWidth;
    p[6] = 1.0 / this._workHeight;
    p[7] = this._frameCounter;
    p[8] = options.near;
    p[9] = options.far;
    p[10] = options.logActive;
    p[11] = options.useGBufferNormal ? 1.0 : 0.0;
    this._frameCounter = (this._frameCounter + 1) & 1023;

    this._device.queue.writeBuffer(
      this._genParamsBuf!,
      0,
      p.buffer,
      p.byteOffset,
      p.byteLength,
    );

    const cacheValid =
      this._cachedDepthView === depthView &&
      this._cachedNormalView === normalView &&
      this._cachedGenBG !== null &&
      this._cachedDenBG !== null &&
      (!this._halfResolution || this._cachedUpsampleBG !== null);
    if (!cacheValid) {
      this._cachedGenBG = this._device.createBindGroup({
        label: "XeGTAO-Gen-BG",
        layout: this._genBGL!,
        entries: [
          { binding: 0, resource: depthView },
          { binding: 1, resource: normalView },
          { binding: 2, resource: { buffer: this._genParamsBuf! } },
          { binding: 3, resource: this._rawView! },
        ],
      });
      this._cachedDenBG = this._device.createBindGroup({
        label: "XeGTAO-Denoise-BG",
        layout: this._denoiseBGL!,
        entries: [
          { binding: 0, resource: this._rawView! },
          { binding: 1, resource: { buffer: this._denoiseParamsBuf! } },
          { binding: 2, resource: this._filteredView! },
        ],
      });
      this._bindGroupCreationCount += 2;
      if (this._halfResolution) {
        this._cachedUpsampleBG = this._device.createBindGroup({
          label: "XeGTAO-Upsample-BG",
          layout: this._upsampleBGL!,
          entries: [
            { binding: 0, resource: this._filteredView! },
            { binding: 1, resource: depthView },
            { binding: 2, resource: { buffer: this._upsampleParamsBuf! } },
            { binding: 3, resource: this._upsampledView! },
          ],
        });
        this._bindGroupCreationCount += 1;
      } else {
        this._cachedUpsampleBG = null;
      }
      this._cachedDepthView = depthView;
      this._cachedNormalView = normalView;
    }

    const workGroupsX = Math.ceil(this._workWidth / 8);
    const workGroupsY = Math.ceil(this._workHeight / 8);

    const genDesc: GPUComputePassDescriptor = { label: "XeGTAO-Generate" };
    const pass0 = encoder.beginComputePass(
      timestampProvider?.withComputePassTimestamps?.(genDesc) ?? genDesc,
    );
    pass0.setPipeline(this._genPipeline!);
    pass0.setBindGroup(0, this._cachedGenBG!);
    pass0.dispatchWorkgroups(workGroupsX, workGroupsY, 1);
    pass0.end();

    const denDesc: GPUComputePassDescriptor = { label: "XeGTAO-Denoise" };
    const pass1 = encoder.beginComputePass(
      timestampProvider?.withComputePassTimestamps?.(denDesc) ?? denDesc,
    );
    pass1.setPipeline(this._denoisePipeline!);
    pass1.setBindGroup(0, this._cachedDenBG!);
    pass1.dispatchWorkgroups(workGroupsX, workGroupsY, 1);
    pass1.end();

    if (
      this._halfResolution &&
      this._upsamplePipeline &&
      this._cachedUpsampleBG
    ) {
      const up = this._upsampleScratch;
      up[0] = this._width;
      up[1] = this._height;
      up[2] = this._workWidth;
      up[3] = this._workHeight;
      up[4] = options.near;
      up[5] = options.far;
      up[6] = options.logActive;
      up[7] = 0.05;
      this._device.queue.writeBuffer(
        this._upsampleParamsBuf!,
        0,
        up.buffer,
        up.byteOffset,
        up.byteLength,
      );
      const upDesc: GPUComputePassDescriptor = {
        label: "XeGTAO-BilateralUpsample",
      };
      const pass2 = encoder.beginComputePass(
        timestampProvider?.withComputePassTimestamps?.(upDesc) ?? upDesc,
      );
      pass2.setPipeline(this._upsamplePipeline);
      pass2.setBindGroup(0, this._cachedUpsampleBG);
      pass2.dispatchWorkgroups(
        Math.ceil(this._width / 8),
        Math.ceil(this._height / 8),
        1,
      );
      pass2.end();
      return this._upsampledView;
    }

    return this._filteredView;
  }

  destroy(): void {
    this._rawTex?.destroy();
    this._filteredTex?.destroy();
    this._upsampledTex?.destroy();
    this._genParamsBuf?.destroy();
    this._denoiseParamsBuf?.destroy();
    this._upsampleParamsBuf?.destroy();
    this._rawTex = null;
    this._rawView = null;
    this._filteredTex = null;
    this._filteredView = null;
    this._upsampledTex = null;
    this._upsampledView = null;
    this._genParamsBuf = null;
    this._denoiseParamsBuf = null;
    this._upsampleParamsBuf = null;
    this._genPipeline = null;
    this._denoisePipeline = null;
    this._upsamplePipeline = null;
    this._genBGL = null;
    this._denoiseBGL = null;
    this._upsampleBGL = null;
    this._cachedDepthView = null;
    this._cachedNormalView = null;
    this._cachedGenBG = null;
    this._cachedDenBG = null;
    this._cachedUpsampleBG = null;
    this._workWidth = 0;
    this._workHeight = 0;
    this._halfResolution = false;
    this._device = null;
  }
}
export default WebGPUXeGTAOCompute;
