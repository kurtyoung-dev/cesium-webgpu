/// <reference types="@webgpu/types" />
/**
 * Compute-based atomic point-cloud splatting dispatcher
 * (`PointCloudAtomicSplat.wgsl` — Schuetz et al. 2021, Potree 2.0 High-Quality
 * Splatting).
 *
 * Replaces sub-pixel 2-triangle quad rasterization (where 3 of 4 pixel-quad
 * lanes are helper invocations on dense sub-1.5px point clouds) with a 4-stage
 * compute pipeline:
 *   1. `clearSplatFramebuffer` — resets atomic depth & HQS RGB+weight buffers
 *   2. `splatPointsDepth` — RTE projection + `atomicMax` (Reverse-Z) / `atomicMin`
 *      (Forward-Z) per-pixel visibility lock
 *   3. `accumulatePointsHqs` — accumulates RGBA8 colors within `depthEpsilon`
 *      of the winning surface depth
 *   4. `resolvePointCloudSplats` — normalizes RGB by weight into an
 *      `rgba8unorm` storage texture ready for scene compositing.
 *
 * @private
 * @module WebGPUPointCloudSplatDispatcher
 */

import PointCloudAtomicSplatSource from "../../Shaders/WebGPU/Compute/PointCloudAtomicSplat.js";
import {
  isDeviceReverseZ,
  resolveSceneDepthStencil,
} from "./WebGPUDepthConfig.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import {
  isSceneFBMrtMode,
  makeSceneFBTargets,
} from "./WebGPUSceneFBTargetHelpers.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  storageTexture,
  texture,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

const PARAMS_BYTES = 128; // mat4 (64) + 2*vec4 (32) + 4*u32 (16) + logDepthParams vec4 (16)

export interface PointCloudAtomicSplatInput {
  positionsHigh: Float32Array | GPUBuffer;
  positionsLow: Float32Array | GPUBuffer;
  packedColors: Uint32Array | GPUBuffer;
  pointCount: number;
  width: number;
  height: number;
  mvpRelativeToEye: ArrayLike<number>;
  encodedCameraHigh: { x: number; y: number; z: number };
  encodedCameraLow: { x: number; y: number; z: number };
  nearPlane?: number;
  farPlane?: number;
  logDepthFactor?: number;
  logDepthActive?: boolean;
  depthEpsilon?: number;
  reverseZ?: boolean;
}

export interface PointCloudAtomicSplatOutput {
  colorTexture: GPUTexture;
  colorTextureView: GPUTextureView;
  depthBuffer: GPUBuffer;
  width: number;
  height: number;
}

export class WebGPUPointCloudSplatDispatcher {
  private _device: GPUDevice;
  private _computeCache: WebGPUComputePipelineCache | null;
  private _initialized = false;
  private _isDestroyed = false;

  private _bgl: GPUBindGroupLayout | null = null;
  private _clearPipeline: GPUComputePipeline | null = null;
  private _depthPipeline: GPUComputePipeline | null = null;
  private _accumPipeline: GPUComputePipeline | null = null;
  private _resolvePipeline: GPUComputePipeline | null = null;

  private _paramsBuffer: GPUBuffer | null = null;
  private _paramsBuf = new ArrayBuffer(128);
  private _paramsF32: Float32Array;
  private _paramsU32: Uint32Array;

  private _width = 0;
  private _height = 0;
  private _depthBuffer: GPUBuffer | null = null;
  private _accumBuffer: GPUBuffer | null = null;
  private _outputTexture: GPUTexture | null = null;
  private _outputView: GPUTextureView | null = null;

  private _pointCapacity = 0;
  private _posHighBuffer: GPUBuffer | null = null;
  private _posLowBuffer: GPUBuffer | null = null;
  private _colorsBuffer: GPUBuffer | null = null;

  private _dispatches = 0;
  private _computeBg: GPUBindGroup | null = null;
  private _computeBgRefs:
    [GPUBuffer, GPUBuffer, GPUBuffer, GPUTextureView] | null = null;
  private _compositeBg: GPUBindGroup | null = null;
  private _compositeBgRefs: [GPUTextureView, GPUBuffer] | null = null;
  private _compositeBgl: GPUBindGroupLayout | null = null;
  private _compositePipeline: GPURenderPipeline | null = null;
  private _compositePipelineKey = "";
  private _compositeUniformBuf: GPUBuffer | null = null;
  private _compositeUniformData = new Uint32Array(4);

  constructor(
    device: GPUDevice,
    options: { computePipelineCache?: WebGPUComputePipelineCache | null } = {},
  ) {
    this._device = device;
    this._computeCache = options.computePipelineCache ?? null;
    this._paramsF32 = new Float32Array(this._paramsBuf);
    this._paramsU32 = new Uint32Array(this._paramsBuf);
  }

  get device(): GPUDevice {
    return this._device;
  }

  initialize(shaderSource: string = PointCloudAtomicSplatSource): void {
    if (this._initialized || this._isDestroyed) {
      return;
    }
    const module = this._device.createShaderModule({
      label: "PointCloudAtomicSplat_Shader",
      code: shaderSource,
    });

    this._bgl = makeBindGroupLayout(this._device, "PointCloudAtomicSplat_BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(2, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(3, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(4, Stage.COMPUTE),
      storageBuffer(5, Stage.COMPUTE),
      storageTexture(6, Stage.COMPUTE, "rgba8unorm"),
    ]);

    const layout = this._device.createPipelineLayout({
      label: "PointCloudAtomicSplat_Layout",
      bindGroupLayouts: [this._bgl],
    });

    const buildPipe = (entryPoint: string): GPUComputePipeline => {
      if (this._computeCache) {
        return this._computeCache.getOrCreateSync({
          name: `PointCloudAtomicSplat_${entryPoint}`,
          layout,
          compute: { module, entryPoint },
        });
      }
      return this._device.createComputePipeline({
        label: `PointCloudAtomicSplat_${entryPoint}`,
        layout,
        compute: { module, entryPoint },
      });
    };

    this._clearPipeline = buildPipe("clearSplatFramebuffer");
    this._depthPipeline = buildPipe("splatPointsDepth");
    this._accumPipeline = buildPipe("accumulatePointsHqs");
    this._resolvePipeline = buildPipe("resolvePointCloudSplats");

    this._paramsBuffer = this._device.createBuffer({
      label: "PointCloudAtomicSplat_Params",
      size: 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this._initialized = true;
  }

  private _ensureFramebuffer(width: number, height: number): void {
    if (
      width === this._width &&
      height === this._height &&
      this._outputTexture
    ) {
      return;
    }
    this._destroyFramebuffer();
    this._width = width;
    this._height = height;
    const pixels = width * height;

    this._depthBuffer = this._device.createBuffer({
      label: "PointCloudAtomicSplat_Depth",
      size: Math.max(16, pixels * 4),
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
    });
    this._accumBuffer = this._device.createBuffer({
      label: "PointCloudAtomicSplat_Accum",
      size: Math.max(16, pixels * 16),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._outputTexture = this._device.createTexture({
      label: "PointCloudAtomicSplat_Color",
      size: { width, height, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    this._outputView = this._outputTexture.createView({
      label: "PointCloudAtomicSplat_ColorView",
    });
  }

  private _ensurePointBuffers(pointCount: number): void {
    if (pointCount <= this._pointCapacity && this._posHighBuffer) {
      return;
    }
    let nextCap = Math.max(256, this._pointCapacity);
    while (nextCap < pointCount) {
      nextCap *= 2;
    }
    this._destroyPointBuffers();
    this._pointCapacity = nextCap;

    const posBytes = nextCap * 12;
    this._posHighBuffer = this._device.createBuffer({
      label: "PointCloudAtomicSplat_PosHigh",
      size: posBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._posLowBuffer = this._device.createBuffer({
      label: "PointCloudAtomicSplat_PosLow",
      size: posBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._colorsBuffer = this._device.createBuffer({
      label: "PointCloudAtomicSplat_Colors",
      size: nextCap * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  dispatch(
    encoder: GPUCommandEncoder,
    input: PointCloudAtomicSplatInput,
  ): PointCloudAtomicSplatOutput | null {
    if (!this._initialized) {
      this.initialize();
    }
    if (
      this._isDestroyed ||
      input.width <= 0 ||
      input.height <= 0 ||
      input.pointCount <= 0
    ) {
      return null;
    }

    this._ensureFramebuffer(input.width, input.height);

    let posHighBuf: GPUBuffer;
    let posLowBuf: GPUBuffer;
    let colorsBuf: GPUBuffer;
    if (
      input.positionsHigh instanceof Float32Array ||
      input.positionsLow instanceof Float32Array ||
      input.packedColors instanceof Uint32Array
    ) {
      this._ensurePointBuffers(input.pointCount);
    }
    if (input.positionsHigh instanceof Float32Array) {
      this._device.queue.writeBuffer(
        this._posHighBuffer!,
        0,
        input.positionsHigh.buffer,
        input.positionsHigh.byteOffset,
        input.pointCount * 12,
      );
      posHighBuf = this._posHighBuffer!;
    } else {
      posHighBuf = input.positionsHigh;
    }
    if (input.positionsLow instanceof Float32Array) {
      this._device.queue.writeBuffer(
        this._posLowBuffer!,
        0,
        input.positionsLow.buffer,
        input.positionsLow.byteOffset,
        input.pointCount * 12,
      );
      posLowBuf = this._posLowBuffer!;
    } else {
      posLowBuf = input.positionsLow;
    }
    if (input.packedColors instanceof Uint32Array) {
      this._device.queue.writeBuffer(
        this._colorsBuffer!,
        0,
        input.packedColors.buffer,
        input.packedColors.byteOffset,
        input.pointCount * 4,
      );
      colorsBuf = this._colorsBuffer!;
    } else {
      colorsBuf = input.packedColors;
    }

    const f = this._paramsF32;
    const u = this._paramsU32;
    for (let i = 0; i < 16; i++) {
      f[i] = input.mvpRelativeToEye[i];
    }
    f[16] = input.encodedCameraHigh.x;
    f[17] = input.encodedCameraHigh.y;
    f[18] = input.encodedCameraHigh.z;
    f[19] = input.nearPlane ?? 0.1;
    f[20] = input.encodedCameraLow.x;
    f[21] = input.encodedCameraLow.y;
    f[22] = input.encodedCameraLow.z;
    f[23] = input.depthEpsilon ?? 0.002;
    u[24] = input.width >>> 0;
    u[25] = input.height >>> 0;
    u[26] = input.pointCount >>> 0;
    const revZ = input.reverseZ ?? isDeviceReverseZ(this._device);
    u[27] = revZ ? 1 : 0;
    const nearL = input.nearPlane ?? 0.1;
    const farL = input.farPlane ?? 1e8;
    const logFactor =
      input.logDepthFactor ??
      (input.logDepthActive
        ? 1.0 / Math.log2(Math.max(2.0, farL - nearL + 1.0))
        : 0.0);
    f[28] = nearL;
    f[29] = farL;
    f[30] = logFactor;
    f[31] = input.logDepthActive && logFactor > 0 ? 1.0 : 0.0;

    this._device.queue.writeBuffer(
      this._paramsBuffer!,
      0,
      this._paramsBuf,
      0,
      PARAMS_BYTES,
    );

    const refs: [GPUBuffer, GPUBuffer, GPUBuffer, GPUTextureView] = [
      posHighBuf,
      posLowBuf,
      colorsBuf,
      this._outputView!,
    ];
    if (
      !this._computeBg ||
      !this._computeBgRefs ||
      this._computeBgRefs[0] !== refs[0] ||
      this._computeBgRefs[1] !== refs[1] ||
      this._computeBgRefs[2] !== refs[2] ||
      this._computeBgRefs[3] !== refs[3]
    ) {
      this._computeBg = this._device.createBindGroup({
        label: "PointCloudAtomicSplat_BG",
        layout: this._bgl!,
        entries: [
          { binding: 0, resource: { buffer: this._paramsBuffer! } },
          { binding: 1, resource: { buffer: posHighBuf } },
          { binding: 2, resource: { buffer: posLowBuf } },
          { binding: 3, resource: { buffer: colorsBuf } },
          { binding: 4, resource: { buffer: this._depthBuffer! } },
          { binding: 5, resource: { buffer: this._accumBuffer! } },
          { binding: 6, resource: this._outputView! },
        ],
      });
      this._computeBgRefs = refs;
    }
    const bg = this._computeBg;

    const pixelGroups = Math.ceil((input.width * input.height) / 256);
    const pointGroups = Math.ceil(input.pointCount / 256);
    const resolveGroupsX = Math.ceil(input.width / 16);
    const resolveGroupsY = Math.ceil(input.height / 16);

    const pass = encoder.beginComputePass({ label: "PointCloudAtomicSplat" });
    pass.setPipeline(this._clearPipeline!);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(pixelGroups, 1, 1);

    pass.setPipeline(this._depthPipeline!);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(pointGroups, 1, 1);

    pass.setPipeline(this._accumPipeline!);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(pointGroups, 1, 1);

    pass.setPipeline(this._resolvePipeline!);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(resolveGroupsX, resolveGroupsY, 1);
    pass.end();

    this._dispatches++;
    return {
      colorTexture: this._outputTexture!,
      colorTextureView: this._outputView!,
      depthBuffer: this._depthBuffer!,
      width: input.width,
      height: input.height,
    };
  }

  /**
   * Build a fullscreen composite `WebGPUDrawCommand` that blends resolved HQS
   * atomic splat texels and writes exact reconstructed NDC depth into the
   * active scene framebuffer.
   */
  buildCompositeCommand(
    splatOut: PointCloudAtomicSplatOutput,
    options: {
      colorFormat: GPUTextureFormat;
      depthFormat?: GPUTextureFormat;
      msaaSamples: number;
      pass: number;
      translucent?: boolean;
      boundingVolume?: CesiumBoundingSphere;
      cull?: boolean;
    },
  ): WebGPUDrawCommand | null {
    if (
      this._isDestroyed ||
      typeof this._device.createRenderPipeline !== "function"
    ) {
      return null;
    }
    const revZ = isDeviceReverseZ(this._device);
    const translucent = options.translucent === true;
    const requestedDepthFormat = options.depthFormat ?? "depth24plus-stencil8";
    const depthStencil = resolveSceneDepthStencil(this._device, {
      format: requestedDepthFormat,
      depthWriteEnabled: !translucent,
      depthCompare: "less-equal",
    });
    const mrt = isSceneFBMrtMode() ? 1 : 0;
    const key = `${options.colorFormat}|d=${depthStencil.format}|msaa=${options.msaaSamples}|rz=${revZ ? 1 : 0}|mrt=${mrt}|tr=${translucent ? 1 : 0}`;
    if (!this._compositeBgl) {
      this._compositeBgl = makeBindGroupLayout(
        this._device,
        "PointCloudAtomicSplat_Composite_BGL",
        [
          texture(0, Stage.FRAGMENT, { sampleType: "float" }),
          storageBuffer(1, Stage.FRAGMENT, { readOnly: true }),
          uniformBuffer(2, Stage.FRAGMENT),
        ],
      );
    }
    if (!this._compositeUniformBuf) {
      this._compositeUniformBuf = this._device.createBuffer({
        label: "PointCloudAtomicSplat_Composite_UB",
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    if (!this._compositePipeline || this._compositePipelineKey !== key) {
      const wgsl = /* wgsl */ `
struct CompositeParams {
  width: u32,
  height: u32,
  reverseZ: u32,
  _pad: u32,
};
@group(0) @binding(0) var splatColorTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> splatDepthBuf: array<u32>;
@group(0) @binding(2) var<uniform> comp: CompositeParams;

struct VSOut {
  @builtin(position) pos: vec4<f32>,
};
struct FSOut {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};
@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VSOut {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -3.0),
    vec2<f32>(3.0, 1.0),
    vec2<f32>(-1.0, 1.0),
  );
  var out: VSOut;
  out.pos = vec4<f32>(p[vid], 0.0, 1.0);
  return out;
}
@fragment
fn fsMain(in: VSOut) -> FSOut {
  let px = min(u32(max(in.pos.x, 0.0)), max(comp.width, 1u) - 1u);
  let py = min(u32(max(in.pos.y, 0.0)), max(comp.height, 1u) - 1u);
  let c = textureLoad(splatColorTex, vec2<i32>(i32(px), i32(py)), 0);
  if (c.a < 0.01) {
    discard;
  }
  let idx = py * comp.width + px;
  let dKey = splatDepthBuf[idx];
  let emptyKey = select(0xffffffffu, 0u, (comp.reverseZ != 0u));
  if (dKey == emptyKey || dKey == 0u) {
    discard;
  }
  let ndcDepth = clamp(f32(dKey - 1u) / 4294967040.0, 0.0, 1.0);
  var out: FSOut;
  out.color = c;
  out.depth = ndcDepth;
  return out;
}
`;
      const mod = this._device.createShaderModule({
        label: "PointCloudAtomicSplat_Composite_Shader",
        code: wgsl,
      });
      const layout = this._device.createPipelineLayout({
        label: "PointCloudAtomicSplat_Composite_Layout",
        bindGroupLayouts: [this._compositeBgl],
      });
      this._compositePipeline = this._device.createRenderPipeline({
        label: `PointCloudAtomicSplat_Composite_${key}`,
        layout,
        vertex: { module: mod, entryPoint: "vsMain" },
        fragment: {
          module: mod,
          entryPoint: "fsMain",
          targets: makeSceneFBTargets(options.colorFormat, { translucent }),
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil,
        multisample: { count: Math.max(1, options.msaaSamples) },
      });
      this._compositePipelineKey = key;
    }

    this._compositeUniformData[0] = Math.max(1, splatOut.width) >>> 0;
    this._compositeUniformData[1] = Math.max(1, splatOut.height) >>> 0;
    this._compositeUniformData[2] = revZ ? 1 : 0;
    this._compositeUniformData[3] = 0;
    this._device.queue.writeBuffer(
      this._compositeUniformBuf,
      0,
      this._compositeUniformData,
    );
    if (
      !this._compositeBg ||
      !this._compositeBgRefs ||
      this._compositeBgRefs[0] !== splatOut.colorTextureView ||
      this._compositeBgRefs[1] !== splatOut.depthBuffer
    ) {
      this._compositeBg = this._device.createBindGroup({
        label: "PointCloudAtomicSplat_Composite_BG",
        layout: this._compositeBgl,
        entries: [
          { binding: 0, resource: splatOut.colorTextureView },
          { binding: 1, resource: { buffer: splatOut.depthBuffer } },
          { binding: 2, resource: { buffer: this._compositeUniformBuf } },
        ],
      });
      this._compositeBgRefs = [splatOut.colorTextureView, splatOut.depthBuffer];
    }
    const bg = this._compositeBg;
    return new WebGPUDrawCommand({
      pipeline: this._compositePipeline,
      bindGroups: [bg],
      vertexBuffers: [],
      vertexCount: 3,
      pass: options.pass,
      boundingVolume: options.boundingVolume,
      cull: options.cull,
    });
  }

  getStatistics(): {
    initialized: boolean;
    width: number;
    height: number;
    pointCapacity: number;
    dispatches: number;
  } {
    return {
      initialized: this._initialized,
      width: this._width,
      height: this._height,
      pointCapacity: this._pointCapacity,
      dispatches: this._dispatches,
    };
  }

  private _destroyFramebuffer(): void {
    this._depthBuffer?.destroy();
    this._accumBuffer?.destroy();
    this._outputTexture?.destroy();
    this._depthBuffer = null;
    this._accumBuffer = null;
    this._outputTexture = null;
    this._outputView = null;
    this._computeBg = null;
    this._computeBgRefs = null;
    this._compositeBg = null;
    this._compositeBgRefs = null;
  }

  private _destroyPointBuffers(): void {
    this._posHighBuffer?.destroy();
    this._posLowBuffer?.destroy();
    this._colorsBuffer?.destroy();
    this._posHighBuffer = null;
    this._posLowBuffer = null;
    this._colorsBuffer = null;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._destroyFramebuffer();
    this._destroyPointBuffers();
    this._paramsBuffer?.destroy();
    this._compositeUniformBuf?.destroy();
    this._paramsBuffer = null;
    this._compositeUniformBuf = null;
    this._compositePipeline = null;
    this._compositeBgl = null;
    this._initialized = false;
    this._isDestroyed = true;
  }
}

export default WebGPUPointCloudSplatDispatcher;
