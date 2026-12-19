/// <reference types="@webgpu/types" />
/**
 * Wave D2: One-Time Lazy Async Baker for the 4-Channel 3D Storm NVDF Field.
 *
 * Bakes `64 x 32 x 64` packed `rgba8unorm` voxels into the upper 512 KB
 * (`u32[65536..196607]`) of `WebGPUCloudStormExtinction.auxBuffer` on the
 * first frame any hero storm is active (`< 0.3 ms` once per session; 0 cost
 * on bare-globe frames).
 *
 * @module WebGPUCloudStormNvdf
 * @private
 */
import CloudStormNvdfBakeWGSL from "../../Shaders/WebGPU/Compute/CloudStormNvdfBake.js";
import { createComputePipelinePreferAsync } from "./WebGPUPostProcessEffects.js";
import { STORM_NVDF_XY, STORM_NVDF_Z } from "./WebGPUCloudStormExtinction.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const stormNvdfModuleCaches = new WeakMap<GPUDevice, WebGPUShaderModuleCache>();
function getStormNvdfModuleCache(device: GPUDevice): WebGPUShaderModuleCache {
  let c = stormNvdfModuleCaches.get(device);
  if (!c) {
    c = new WebGPUShaderModuleCache(device);
    stormNvdfModuleCaches.set(device, c);
  }
  return c;
}

export class WebGPUCloudStormNvdf {
  readonly device: GPUDevice;

  private readonly _bgl: GPUBindGroupLayout;
  private readonly _bindGroup: GPUBindGroup;
  private _pipeline: GPUComputePipeline | null = null;
  private _pipelineRequested = false;
  private _baked = false;
  private _destroyed = false;

  constructor(device: GPUDevice, auxBuffer: GPUBuffer) {
    this.device = device;
    this._bgl = device.createBindGroupLayout({
      label: "CloudStormNvdfBake Compute BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" },
        },
      ],
    });
    this._bindGroup = device.createBindGroup({
      label: "CloudStormNvdfBake Compute BG",
      layout: this._bgl,
      entries: [{ binding: 0, resource: { buffer: auxBuffer } }],
    });
  }

  get isReady(): boolean {
    return this._baked && !this._destroyed;
  }

  private _requestPipeline(): void {
    if (this._pipelineRequested || this._destroyed) {
      return;
    }
    this._pipelineRequested = true;
    const module = getStormNvdfModuleCache(this.device).getOrCreate(
      ShaderSourceId.PROCEDURAL_CLOUDS,
      CloudStormNvdfBakeWGSL,
      0,
      "CloudStormNvdfBake compute shader",
      0x43534e56,
    );
    createComputePipelinePreferAsync(
      this.device,
      {
        label: "CloudStormNvdfBake pipeline",
        layout: this.device.createPipelineLayout({
          label: "CloudStormNvdfBake layout",
          bindGroupLayouts: [this._bgl],
        }),
        compute: { module, entryPoint: "bakeStormNvdf" },
      },
      (pipeline) => {
        if (!this._destroyed) {
          this._pipeline = pipeline;
        }
      },
    );
  }

  /**
   * Lazily requests and dispatches the one-time NVDF bake once a hero storm
   * activates. Returns `true` as soon as the upper 512 KB NVDF slice is baked.
   */
  ensureBaked(encoder: GPUCommandEncoder, activeStormCount: number): boolean {
    if (this._destroyed) {
      return false;
    }
    if (this._baked) {
      return true;
    }
    if (activeStormCount <= 0) {
      return false;
    }
    if (!this._pipelineRequested) {
      this._requestPipeline();
    }
    if (!this._pipeline) {
      return false;
    }
    const pass = encoder.beginComputePass({
      label: "CloudStormNvdfBake (64x32x64 one-time)",
    });
    pass.setPipeline(this._pipeline);
    pass.setBindGroup(0, this._bindGroup);
    pass.dispatchWorkgroups(
      STORM_NVDF_XY / 4,
      STORM_NVDF_Z / 4,
      STORM_NVDF_XY / 4,
    );
    pass.end();
    this._baked = true;
    return true;
  }

  destroy(): void {
    this._destroyed = true;
  }
}
