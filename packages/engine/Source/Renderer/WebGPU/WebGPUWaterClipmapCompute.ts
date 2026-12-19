/// <reference types="@webgpu/types" />
/**
 * WebGPU compute baker for toroidal hydrography and bathymetry clipmap rings
 * and L-strips (`ShaderSourceId.WATER_CLIPMAP_BAKE`, `WaterClipmapBake.wgsl`).
 *
 * Executes a two-pass separable 1D distance envelope (`bakeClipmapEdtHorizontal`
 * -> `bakeClipmapEdtVerticalAndBathy`) and central-difference bathymetry slope
 * and shallow-water hazard quantization on GPU, copying the resulting
 * `rgba8unorm` hydrography and bathymetry sub-rectangles directly into the
 * globe's toroidal `2d-array` clipmap texture.
 *
 * @private
 */
import WaterClipmapBakeWGSL from "../../Shaders/WebGPU/Globe/WaterClipmapBake.js";
import {
  makeBindGroupLayout,
  Stage,
  storageTexture,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { alignBytesPerRow256 } from "./WebGPUAlignmentAndMathUtils.js";
import { gpuData } from "./webgpuTypeHelpers.js";
import {
  CLIPMAP_BAKE_UNIFORM_BYTES,
  CLIPMAP_GPU_MAX_DIM,
  prepareWaterClipmapGpuInputs,
} from "./WebGPUWaterClipmapInputs.js";

export {
  CLIPMAP_GPU_MAX_DIM,
  prepareWaterClipmapGpuInputs,
  type PreparedWaterClipmapGpuInputs,
} from "./WebGPUWaterClipmapInputs.js";

import type { ToroidalClipmapGpuBakeJob } from "../../Scene/ToroidalHydroClipmap.js";

export type { ToroidalClipmapGpuBakeJob };

const _clipmapModuleCaches = new WeakMap<GPUDevice, WebGPUShaderModuleCache>();
function getClipmapShaderModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let cache = _clipmapModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _clipmapModuleCaches.set(device, cache);
  }
  return cache;
}

function writeTexture2DPadded(
  device: GPUDevice,
  texture: GPUTexture,
  srcBytes: Uint8Array,
  width: number,
  height: number,
  bytesPerTexel: number,
): void {
  const tightRow = width * bytesPerTexel;
  const alignedRow = height > 1 ? alignBytesPerRow256(tightRow) : tightRow;
  let upload = srcBytes;
  if (height > 1 && alignedRow !== tightRow) {
    upload = new Uint8Array(alignedRow * height);
    for (let y = 0; y < height; y++) {
      upload.set(
        srcBytes.subarray(y * tightRow, (y + 1) * tightRow),
        y * alignedRow,
      );
    }
  }
  device.queue.writeTexture(
    { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    gpuData(upload),
    { offset: 0, bytesPerRow: alignedRow, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 },
  );
}

function safeDestroy(handle: { destroy?: () => void } | null): void {
  if (!handle || typeof handle.destroy !== "function") {
    return;
  }
  try {
    handle.destroy();
  } catch {
    // Lost device handles may throw on destroy.
  }
}

export class WebGPUWaterClipmapBaker {
  private readonly _device: GPUDevice;
  private _srcHydroTex: GPUTexture | null = null;
  private _srcBathyTex: GPUTexture | null = null;
  private _edtHorizTex: GPUTexture | null = null;
  private _dstHydroTex: GPUTexture | null = null;
  private _dstBathyTex: GPUTexture | null = null;
  private _paramsBuffer: GPUBuffer | null = null;
  private _pass1Pipeline: GPUComputePipeline | null = null;
  private _pass2Pipeline: GPUComputePipeline | null = null;
  private _pass1BG: GPUBindGroup | null = null;
  private _pass2BG: GPUBindGroup | null = null;
  private _pass1BGL: GPUBindGroupLayout | null = null;
  private _pass2BGL: GPUBindGroupLayout | null = null;
  private _destroyed = false;

  constructor(device: GPUDevice) {
    this._device = device;
    // Prewarm compute pipelines asynchronously off the critical render frame
    // when the device supports async compilation, falling back seamlessly to
    // sync creation in `_ensureResources()` if a bake arrives first.
    if (typeof device.createComputePipelineAsync === "function") {
      try {
        this._ensureLayoutsAndTextures();
        const module = getClipmapShaderModuleCache(device).getOrCreate(
          ShaderSourceId.WATER_CLIPMAP_BAKE,
          WaterClipmapBakeWGSL,
          0,
          "Water clipmap bake",
        );
        const p1Layout = device.createPipelineLayout({
          bindGroupLayouts: [this._pass1BGL!],
        });
        const p2Layout = device.createPipelineLayout({
          bindGroupLayouts: [this._pass2BGL!],
        });
        void Promise.all([
          device.createComputePipelineAsync({
            label: "Water clipmap EDT horizontal pipeline",
            layout: p1Layout,
            compute: { module, entryPoint: "bakeClipmapEdtHorizontal" },
          }),
          device.createComputePipelineAsync({
            label: "Water clipmap EDT vertical + bathy pipeline",
            layout: p2Layout,
            compute: { module, entryPoint: "bakeClipmapEdtVerticalAndBathy" },
          }),
        ])
          .then(([p1, p2]) => {
            if (!this._destroyed) {
              this._pass1Pipeline ??= p1;
              this._pass2Pipeline ??= p2;
            }
          })
          .catch(() => {
            // Sync fallback in `_ensureResources()` handles errors cleanly.
          });
      } catch {
        // Ignore prewarm failures on minimal mock devices.
      }
    }
  }

  private _ensureLayoutsAndTextures(): void {
    if (this._pass1BG && this._pass2BG) {
      return;
    }
    const device = this._device;
    const size = {
      width: CLIPMAP_GPU_MAX_DIM,
      height: CLIPMAP_GPU_MAX_DIM,
      depthOrArrayLayers: 1,
    };
    const makeTex = (
      label: string,
      format: GPUTextureFormat,
      usage: GPUTextureUsageFlags,
    ): GPUTexture => device.createTexture({ label, size, format, usage });
    const srcUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    const dstUsage =
      GPUTextureUsage.STORAGE_BINDING |
      GPUTextureUsage.COPY_SRC |
      GPUTextureUsage.TEXTURE_BINDING;
    this._srcHydroTex = makeTex(
      "Water clipmap srcHydro",
      "rgba8unorm",
      srcUsage,
    );
    this._srcBathyTex = makeTex("Water clipmap srcBathy", "r32float", srcUsage);
    this._edtHorizTex = makeTex(
      "Water clipmap edtHoriz",
      "rg32float",
      GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    );
    this._dstHydroTex = makeTex(
      "Water clipmap dstHydro",
      "rgba8unorm",
      dstUsage,
    );
    this._dstBathyTex = makeTex(
      "Water clipmap dstBathy",
      "rgba8unorm",
      dstUsage,
    );
    this._paramsBuffer = device.createBuffer({
      label: "Water clipmap bake params",
      size: CLIPMAP_BAKE_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const pass1BGL = makeBindGroupLayout(device, "Water clipmap bake P1 BGL", [
      textureEntry(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      storageTexture(3, Stage.COMPUTE, "rg32float", { access: "write-only" }),
      uniformBuffer(6, Stage.COMPUTE),
    ]);
    const pass2BGL = makeBindGroupLayout(device, "Water clipmap bake P2 BGL", [
      textureEntry(0, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      textureEntry(1, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      textureEntry(2, Stage.COMPUTE, { sampleType: "unfilterable-float" }),
      storageTexture(4, Stage.COMPUTE, "rgba8unorm", { access: "write-only" }),
      storageTexture(5, Stage.COMPUTE, "rgba8unorm", { access: "write-only" }),
      uniformBuffer(6, Stage.COMPUTE),
    ]);
    this._pass1BGL = pass1BGL;
    this._pass2BGL = pass2BGL;

    const srcHydroView = this._srcHydroTex.createView({ dimension: "2d" });
    const edtView = this._edtHorizTex.createView({ dimension: "2d" });
    this._pass1BG = device.createBindGroup({
      label: "Water clipmap bake P1 BG",
      layout: pass1BGL,
      entries: [
        { binding: 0, resource: srcHydroView },
        { binding: 3, resource: edtView },
        { binding: 6, resource: { buffer: this._paramsBuffer } },
      ],
    });
    this._pass2BG = device.createBindGroup({
      label: "Water clipmap bake P2 BG",
      layout: pass2BGL,
      entries: [
        { binding: 0, resource: srcHydroView },
        {
          binding: 1,
          resource: this._srcBathyTex.createView({ dimension: "2d" }),
        },
        { binding: 2, resource: edtView },
        {
          binding: 4,
          resource: this._dstHydroTex.createView({ dimension: "2d" }),
        },
        {
          binding: 5,
          resource: this._dstBathyTex.createView({ dimension: "2d" }),
        },
        { binding: 6, resource: { buffer: this._paramsBuffer } },
      ],
    });
  }

  private _ensureResources(): void {
    if (this._pass1Pipeline && this._pass2Pipeline) {
      return;
    }
    this._ensureLayoutsAndTextures();
    const device = this._device;
    const module = getClipmapShaderModuleCache(device).getOrCreate(
      ShaderSourceId.WATER_CLIPMAP_BAKE,
      WaterClipmapBakeWGSL,
      0,
      "Water clipmap bake",
    );
    this._pass1Pipeline ??= device.createComputePipeline({
      label: "Water clipmap EDT horizontal pipeline",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this._pass1BGL!],
      }),
      compute: { module, entryPoint: "bakeClipmapEdtHorizontal" },
    });
    this._pass2Pipeline ??= device.createComputePipeline({
      label: "Water clipmap EDT vertical + bathy pipeline",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this._pass2BGL!],
      }),
      compute: { module, entryPoint: "bakeClipmapEdtVerticalAndBathy" },
    });
  }

  bakeJobIntoClipmap(
    targetClipmapTex: GPUTexture,
    job: ToroidalClipmapGpuBakeJob,
  ): boolean {
    if (this._destroyed || job.width <= 0 || job.height <= 0) {
      return false;
    }
    this._ensureResources();
    const device = this._device;
    const prepared = prepareWaterClipmapGpuInputs(job.params);

    writeTexture2DPadded(
      device,
      this._srcHydroTex!,
      prepared.srcHydroRgba,
      prepared.width,
      prepared.height,
      4,
    );
    if (prepared.bathyWidth > 0 && prepared.bathyHeight > 0) {
      const bathyBytes = new Uint8Array(
        prepared.srcBathyDepths.buffer,
        prepared.srcBathyDepths.byteOffset,
        prepared.srcBathyDepths.byteLength,
      );
      writeTexture2DPadded(
        device,
        this._srcBathyTex!,
        bathyBytes,
        prepared.bathyWidth,
        prepared.bathyHeight,
        4,
      );
    }
    device.queue.writeBuffer(this._paramsBuffer!, 0, prepared.uniformBytes);

    const enc = device.createCommandEncoder({
      label: "Water clipmap GPU bake",
    });
    const pass = enc.beginComputePass({ label: "Water clipmap GPU bake pass" });
    pass.setPipeline(this._pass1Pipeline!);
    pass.setBindGroup(0, this._pass1BG!);
    pass.dispatchWorkgroups(1, prepared.height, 1);
    pass.setPipeline(this._pass2Pipeline!);
    pass.setBindGroup(0, this._pass2BG!);
    pass.dispatchWorkgroups(prepared.width, 1, 1);
    pass.end();

    const copyExtent: GPUExtent3DStrict = {
      width: prepared.width,
      height: prepared.height,
      depthOrArrayLayers: 1,
    };
    const copyLayer = (srcTex: GPUTexture, z: number): void => {
      enc.copyTextureToTexture(
        { texture: srcTex, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        {
          texture: targetClipmapTex,
          mipLevel: 0,
          origin: { x: job.dstX, y: job.dstY, z },
        },
        copyExtent,
      );
    };
    copyLayer(this._dstHydroTex!, job.hydroLayer);
    copyLayer(this._dstBathyTex!, job.bathyLayer);
    device.queue.submit([enc.finish()]);
    return true;
  }

  destroy(): void {
    this._destroyed = true;
    for (const h of [
      this._srcHydroTex,
      this._srcBathyTex,
      this._edtHorizTex,
      this._dstHydroTex,
      this._dstBathyTex,
      this._paramsBuffer,
    ]) {
      safeDestroy(h);
    }
    this._srcHydroTex = this._srcBathyTex = this._edtHorizTex = null;
    this._dstHydroTex = this._dstBathyTex = this._paramsBuffer = null;
    this._pass1Pipeline = this._pass2Pipeline = null;
    this._pass1BG = this._pass2BG = null;
  }
}
