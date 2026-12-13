/// <reference types="@webgpu/types" />
/**
 * GPU compute dispatcher for CloudWeatherBoundsPyramid.wgsl.
 *
 * Reduces an RGBA8 weather texture buffer on the GPU using the exact min/max
 * channel policy (`R=max, G=max, B=min, A=max`) of `WebGPUCloudWeatherBounds.ts`
 * while caching bind groups across identical buffer pairs.
 *
 * @module WebGPUCloudWeatherBoundsCompute
 */

import CloudWeatherBoundsPyramidWGSL from "../../Shaders/WebGPU/Compute/CloudWeatherBoundsPyramid.js";
import {
  makeBindGroupLayout,
  storageBuffer,
  uniformBuffer,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";

const BUF_USAGE_UNIFORM =
  typeof GPUBufferUsage !== "undefined"
    ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    : 0x48;

export class WebGPUCloudWeatherBoundsCompute {
  private readonly _device: GPUDevice;
  private readonly _bgl: GPUBindGroupLayout;
  private readonly _pipeline: GPUComputePipeline;
  private readonly _paramsBuffer: GPUBuffer;
  private readonly _paramsData = new ArrayBuffer(16);
  private readonly _paramsU32 = new Uint32Array(this._paramsData);
  private _bg: GPUBindGroup | null = null;
  private _bgSrc: GPUBuffer | null = null;
  private _bgDst: GPUBuffer | null = null;
  private _dispatches = 0;
  private _isDestroyed = false;

  constructor(device: GPUDevice) {
    this._device = device;
    this._bgl = makeBindGroupLayout(device, "CloudWeatherBoundsPyramid BGL", [
      uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 16 }),
      storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
    ]);
    const mod = device.createShaderModule({
      label: "CloudWeatherBoundsPyramid.wgsl",
      code: CloudWeatherBoundsPyramidWGSL,
    });
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [this._bgl],
    });
    this._pipeline = device.createComputePipeline({
      label: "CloudWeatherBoundsPyramid",
      layout,
      compute: { module: mod, entryPoint: "poolCloudWeatherBounds" },
    });
    this._paramsBuffer = device.createBuffer({
      label: "CloudWeatherBoundsPyramid Params",
      size: 16,
      usage: BUF_USAGE_UNIFORM,
    });
  }

  get dispatches(): number {
    return this._dispatches;
  }

  get isDestroyed(): boolean {
    return this._isDestroyed;
  }

  dispatchPool(
    encoder: GPUCommandEncoder,
    srcBuffer: GPUBuffer,
    dstBuffer: GPUBuffer,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
  ): void {
    if (this._isDestroyed || srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) {
      return;
    }
    if (!this._bg || this._bgSrc !== srcBuffer || this._bgDst !== dstBuffer) {
      this._bgSrc = srcBuffer;
      this._bgDst = dstBuffer;
      this._bg = this._device.createBindGroup({
        label: "CloudWeatherBoundsPyramid BG",
        layout: this._bgl,
        entries: [
          { binding: 0, resource: { buffer: this._paramsBuffer } },
          { binding: 1, resource: { buffer: srcBuffer } },
          { binding: 2, resource: { buffer: dstBuffer } },
        ],
      });
    }

    this._paramsU32[0] = srcW >>> 0;
    this._paramsU32[1] = srcH >>> 0;
    this._paramsU32[2] = dstW >>> 0;
    this._paramsU32[3] = dstH >>> 0;
    this._device.queue.writeBuffer(this._paramsBuffer, 0, this._paramsData);

    const pass = encoder.beginComputePass({
      label: "CloudWeatherBoundsPyramid",
    });
    pass.setPipeline(this._pipeline);
    pass.setBindGroup(0, this._bg);
    pass.dispatchWorkgroups(Math.ceil(dstW / 8), Math.ceil(dstH / 8), 1);
    pass.end();
    this._dispatches++;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._isDestroyed = true;
    this._paramsBuffer.destroy();
    this._bg = null;
    this._bgSrc = null;
    this._bgDst = null;
  }
}

export default WebGPUCloudWeatherBoundsCompute;
