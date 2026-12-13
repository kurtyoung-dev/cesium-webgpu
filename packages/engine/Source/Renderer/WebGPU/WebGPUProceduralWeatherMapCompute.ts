/// <reference types="@webgpu/types" />
/**
 * Two-pass WebGPU compute generator for the periodic global procedural weather
 * map (`ShaderSourceId.PROCEDURAL_WEATHER_MAP`, `Compute/ProceduralWeatherMap.wgsl`).
 *
 * Keeps CPU `ProceduralWeatherMap.ts` (`buildProceduralWeatherMapAsync`) as the
 * fallback when compute shaders or storage-binding target textures are absent.
 */

import ProceduralWeatherMapWGSL from "../../Shaders/WebGPU/Compute/ProceduralWeatherMap.js";
import {
  makeBindGroupLayout,
  Stage,
  storageTexture,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { gpuData } from "./webgpuTypeHelpers.js";

const WEATHER_UNIFORM_BYTES = 32;
const COARSE_CYCLES = 6;
const FINE_CYCLES = 18;
// Match polar low-pass onset (~59 deg latitude -> 1.03 rad).
const POLAR_LAT_THRESHOLD_RAD = 1.03;

export class WebGPUProceduralWeatherMapCompute {
  private readonly _device: GPUDevice;
  private readonly _moduleCache: WebGPUShaderModuleCache;
  private _destroyed = false;

  private _pass1Bgl: GPUBindGroupLayout | null = null;
  private _pass2Bgl: GPUBindGroupLayout | null = null;
  private _pass1Pipeline: GPUComputePipeline | null = null;
  private _pass2Pipeline: GPUComputePipeline | null = null;
  private _paramsBuffer: GPUBuffer | null = null;
  private _uniformScratch = new ArrayBuffer(WEATHER_UNIFORM_BYTES);

  private _intermediateTex: GPUTexture | null = null;
  private _intermediateView: GPUTextureView | null = null;
  private _intermediateWidth = 0;
  private _intermediateHeight = 0;
  private _pass1Bg: GPUBindGroup | null = null;
  private _pass2Bg: GPUBindGroup | null = null;
  private _cachedTargetView: GPUTextureView | null = null;

  constructor(device: GPUDevice) {
    this._device = device;
    this._moduleCache = new WebGPUShaderModuleCache(device);
  }

  private _ensurePipelines(): boolean {
    if (this._pass1Pipeline && this._pass2Pipeline) {
      return true;
    }
    const device = this._device;
    const shaderModule = this._moduleCache.getOrCreate(
      ShaderSourceId.PROCEDURAL_WEATHER_MAP,
      ProceduralWeatherMapWGSL,
      0,
      "ProceduralWeatherMap compute",
    );

    this._pass1Bgl = makeBindGroupLayout(device, "ProceduralWeatherPass1-BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      storageTexture(1, Stage.COMPUTE, "rgba8unorm", { viewDimension: "2d" }),
    ]);
    this._pass2Bgl = makeBindGroupLayout(device, "ProceduralWeatherPass2-BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      textureEntry(2, Stage.COMPUTE),
      storageTexture(3, Stage.COMPUTE, "rgba8unorm", { viewDimension: "2d" }),
    ]);

    this._pass1Pipeline = device.createComputePipeline({
      label: "ProceduralWeatherMap-Generate",
      layout: device.createPipelineLayout({
        label: "ProceduralWeatherMap-Pass1-PL",
        bindGroupLayouts: [this._pass1Bgl],
      }),
      compute: {
        module: shaderModule,
        entryPoint: "generateProceduralWeather",
      },
    });

    this._pass2Pipeline = device.createComputePipeline({
      label: "ProceduralWeatherMap-PolarLowPass",
      layout: device.createPipelineLayout({
        label: "ProceduralWeatherMap-Pass2-PL",
        bindGroupLayouts: [this._pass2Bgl],
      }),
      compute: {
        module: shaderModule,
        entryPoint: "applyPolarLowPass",
      },
    });

    this._paramsBuffer = device.createBuffer({
      label: "ProceduralWeatherMap-Uniforms",
      size: WEATHER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    return true;
  }

  private _ensureTexturesAndBindGroups(
    width: number,
    height: number,
    targetView: GPUTextureView,
  ): void {
    const device = this._device;
    if (
      !this._intermediateTex ||
      this._intermediateWidth !== width ||
      this._intermediateHeight !== height
    ) {
      this._intermediateTex?.destroy();
      this._intermediateTex = device.createTexture({
        label: "ProceduralWeatherMap-RawIntermediate",
        size: { width, height, depthOrArrayLayers: 1 },
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      this._intermediateView = this._intermediateTex.createView({
        dimension: "2d",
      });
      this._intermediateWidth = width;
      this._intermediateHeight = height;
      this._pass1Bg = device.createBindGroup({
        label: "ProceduralWeatherMap-Pass1-BG",
        layout: this._pass1Bgl!,
        entries: [
          { binding: 0, resource: { buffer: this._paramsBuffer! } },
          { binding: 1, resource: this._intermediateView },
        ],
      });
      this._pass2Bg = null;
    }
    if (!this._pass2Bg || this._cachedTargetView !== targetView) {
      this._pass2Bg = device.createBindGroup({
        label: "ProceduralWeatherMap-Pass2-BG",
        layout: this._pass2Bgl!,
        entries: [
          { binding: 0, resource: { buffer: this._paramsBuffer! } },
          { binding: 2, resource: this._intermediateView! },
          { binding: 3, resource: targetView },
        ],
      });
      this._cachedTargetView = targetView;
    }
  }

  generateIntoTexture(
    targetTexture: GPUTexture,
    width: number,
    height: number,
  ): boolean {
    if (this._destroyed || width <= 0 || height <= 0) {
      return false;
    }
    if ((targetTexture.usage & GPUTextureUsage.STORAGE_BINDING) === 0) {
      return false;
    }
    this._ensurePipelines();
    const targetView = targetTexture.createView({
      dimension: "2d",
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });
    this._ensureTexturesAndBindGroups(width, height, targetView);

    const u32 = new Uint32Array(this._uniformScratch);
    const f32 = new Float32Array(this._uniformScratch);
    u32[0] = width >>> 0;
    u32[1] = height >>> 0;
    u32[2] = COARSE_CYCLES;
    u32[3] = FINE_CYCLES;
    f32[4] = POLAR_LAT_THRESHOLD_RAD;
    f32[5] = 0.0;
    f32[6] = 0.0;
    f32[7] = 0.0;
    this._device.queue.writeBuffer(
      this._paramsBuffer!,
      0,
      gpuData(new Uint8Array(this._uniformScratch)),
    );

    const enc = this._device.createCommandEncoder({
      label: "ProceduralWeatherMap-Compute",
    });
    const pass1 = enc.beginComputePass({
      label: "ProceduralWeatherMap-Generate",
    });
    pass1.setPipeline(this._pass1Pipeline!);
    pass1.setBindGroup(0, this._pass1Bg!);
    pass1.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
    pass1.end();

    const pass2 = enc.beginComputePass({
      label: "ProceduralWeatherMap-PolarLowPass",
    });
    pass2.setPipeline(this._pass2Pipeline!);
    pass2.setBindGroup(0, this._pass2Bg!);
    pass2.dispatchWorkgroups(Math.ceil(width / 64), height, 1);
    pass2.end();

    this._device.queue.submit([enc.finish()]);
    return true;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._intermediateTex?.destroy();
    this._paramsBuffer?.destroy();
    this._moduleCache.destroy();
    this._intermediateTex = null;
    this._intermediateView = null;
    this._paramsBuffer = null;
    this._pass1Pipeline = null;
    this._pass2Pipeline = null;
    this._pass1Bgl = null;
    this._pass2Bgl = null;
    this._pass1Bg = null;
    this._pass2Bg = null;
    this._cachedTargetView = null;
  }
}
