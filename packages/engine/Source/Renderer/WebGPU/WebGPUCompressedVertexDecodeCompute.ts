/// <reference types="@webgpu/types" />
/**
 * GPU compute dispatcher for CompressedVertexDecode.wgsl.
 *
 * Unpacks compressed oct-encoded normals and 12-bit UVs into resident storage
 * buffers while caching the live GPUBindGroup across frames and invalidating on
 * buffer identity change or destroy().
 *
 * @module WebGPUCompressedVertexDecodeCompute
 */

import CompressedVertexDecodeWGSL from "../../Shaders/WebGPU/Compute/CompressedVertexDecode.js";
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

export class WebGPUCompressedVertexDecodeCompute {
  private readonly _device: GPUDevice;
  private readonly _bgl: GPUBindGroupLayout;
  private readonly _pipeline: GPUComputePipeline;
  private readonly _paramsBuffer: GPUBuffer;
  private readonly _paramsData = new ArrayBuffer(16);
  private readonly _paramsU32 = new Uint32Array(this._paramsData);
  private readonly _paramsF32 = new Float32Array(this._paramsData);
  private _bg: GPUBindGroup | null = null;
  private _bgInput: GPUBuffer | null = null;
  private _bgNormals: GPUBuffer | null = null;
  private _bgUvs: GPUBuffer | null = null;
  private _dispatches = 0;
  private _isDestroyed = false;

  constructor(device: GPUDevice) {
    this._device = device;
    this._bgl = makeBindGroupLayout(device, "CompressedVertexDecode BGL", [
      uniformBuffer(0, Stage.COMPUTE, { minBindingSize: 16 }),
      storageBuffer(1, Stage.COMPUTE, { readOnly: true }),
      storageBuffer(2, Stage.COMPUTE, { readOnly: false }),
      storageBuffer(3, Stage.COMPUTE, { readOnly: false }),
    ]);
    const mod = device.createShaderModule({
      label: "CompressedVertexDecode.wgsl",
      code: CompressedVertexDecodeWGSL,
    });
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [this._bgl],
    });
    this._pipeline = device.createComputePipeline({
      label: "CompressedVertexDecode",
      layout,
      compute: { module: mod, entryPoint: "decodeCompressedVertices" },
    });
    this._paramsBuffer = device.createBuffer({
      label: "CompressedVertexDecode Params",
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

  dispatchDecode(
    encoder: GPUCommandEncoder,
    inputBuffer: GPUBuffer,
    outNormalsBuffer: GPUBuffer,
    outUvBuffer: GPUBuffer,
    vertexCount: number,
    modeFlags: number = 3,
    rangeMax: number = 255.0,
  ): void {
    if (this._isDestroyed || vertexCount <= 0) {
      return;
    }
    if (
      !this._bg ||
      this._bgInput !== inputBuffer ||
      this._bgNormals !== outNormalsBuffer ||
      this._bgUvs !== outUvBuffer
    ) {
      this._bgInput = inputBuffer;
      this._bgNormals = outNormalsBuffer;
      this._bgUvs = outUvBuffer;
      this._bg = this._device.createBindGroup({
        label: "CompressedVertexDecode BG",
        layout: this._bgl,
        entries: [
          { binding: 0, resource: { buffer: this._paramsBuffer } },
          { binding: 1, resource: { buffer: inputBuffer } },
          { binding: 2, resource: { buffer: outNormalsBuffer } },
          { binding: 3, resource: { buffer: outUvBuffer } },
        ],
      });
    }

    this._paramsU32[0] = vertexCount >>> 0;
    this._paramsF32[1] = rangeMax > 0 ? rangeMax : 255.0;
    this._paramsU32[2] = modeFlags >>> 0;
    this._paramsU32[3] = 0;
    this._device.queue.writeBuffer(this._paramsBuffer, 0, this._paramsData);

    const pass = encoder.beginComputePass({ label: "CompressedVertexDecode" });
    pass.setPipeline(this._pipeline);
    pass.setBindGroup(0, this._bg);
    pass.dispatchWorkgroups(Math.ceil(vertexCount / 64), 1, 1);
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
    this._bgInput = null;
    this._bgNormals = null;
    this._bgUvs = null;
  }
}

export default WebGPUCompressedVertexDecodeCompute;
