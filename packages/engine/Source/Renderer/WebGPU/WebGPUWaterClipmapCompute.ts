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
import type { RasterizeWaterMaskTileParams } from "../../Core/rasterizeWaterMaskTileKernel.js";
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
import { alignBytesPerRow256, clamp } from "./WebGPUAlignmentAndMathUtils.js";
import { gpuData } from "./webgpuTypeHelpers.js";

export const CLIPMAP_GPU_MAX_DIM = 1024;
const CLIPMAP_BAKE_UNIFORM_BYTES = 48;
const WGS84_RADIUS_METERS = 6378137.0;
const TWO_PI = Math.PI * 2.0;

export interface PreparedWaterClipmapGpuInputs {
  width: number;
  height: number;
  srcHydroRgba: Uint8Array;
  bathyWidth: number;
  bathyHeight: number;
  srcBathyDepths: Float32Array;
  uniformBytes: ArrayBuffer;
}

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

function toU8(v: number): number {
  return Math.round(clamp(v, 0.0, 255.0));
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

/**
 * Packs initial `srcHydro` (`rgba8unorm`), `srcBathy` (`r32float`), and the
 * 48-byte `WaterClipmapBakeParams` uniform buffer matching
 * `Core/rasterizeWaterMaskTileKernel.ts`.
 */
export function prepareWaterClipmapGpuInputs(
  p: RasterizeWaterMaskTileParams,
  options?: {
    preRasterizedHydro?: Uint8Array;
    applySdf?: boolean;
    envelopeRadius?: number;
  },
): PreparedWaterClipmapGpuInputs {
  const w = Math.max(1, Math.min(CLIPMAP_GPU_MAX_DIM, p.width | 0));
  const h = Math.max(1, Math.min(CLIPMAP_GPU_MAX_DIM, p.height | 0));
  const west = +p.west || 0.0;
  const south = +p.south || 0.0;
  const east = +p.east || 0.0;
  const north = +p.north || 0.0;
  const dLon = east >= west ? east - west : east + TWO_PI - west;
  const dLat = north - south;
  const nPx = w * h;

  const ocean = p.oceanDefault === true ? 1 : 0;
  const defCode = ocean > 0 ? toU8(p.defaultWaterTypeCode ?? 1) : 0;
  const defOpt = ocean > 0 ? toU8((p.defaultOpticalClass ?? 0.15) * 255.0) : 0;
  const bRgba = p.baseRgbaHydro;
  const bMask = p.baseMask;
  const hasRgba = bRgba !== undefined && bRgba.length >= nPx * 4;
  const hasMask = bMask !== undefined && bMask.length >= nPx;

  let srcHydroRgba: Uint8Array;
  if (
    options?.preRasterizedHydro &&
    options.preRasterizedHydro.length >= nPx * 4
  ) {
    srcHydroRgba = options.preRasterizedHydro.subarray(0, nPx * 4);
  } else {
    srcHydroRgba = new Uint8Array(nPx * 4);
    for (let i = 0; i < nPx; i++) {
      const o = i * 4;
      if (hasRgba && bRgba) {
        const m = bRgba[o] / 255.0;
        const g = bRgba[o + 1];
        srcHydroRgba[o] = bRgba[o];
        srcHydroRgba[o + 1] = m > 0.01 ? g & 15 || defCode || 1 : 0;
        srcHydroRgba[o + 2] = (g & 15) === 9 ? bRgba[o + 2] : 128;
        srcHydroRgba[o + 3] = m > 0.01 ? ((g >>> 4) & 15) * 17 : 0;
      } else if (hasMask && bMask) {
        const m = bMask[i] / 255.0;
        srcHydroRgba[o] = bMask[i];
        srcHydroRgba[o + 1] = m > 0.01 ? defCode || 1 : 0;
        srcHydroRgba[o + 2] = 128;
        srcHydroRgba[o + 3] = m > 0.01 ? defOpt || 38 : 0;
      } else {
        srcHydroRgba[o] = ocean * 255;
        srcHydroRgba[o + 1] = defCode;
        srcHydroRgba[o + 2] = 128;
        srcHydroRgba[o + 3] = defOpt;
      }
    }
  }

  const rawBw = p.bathymetry?.width ?? 0;
  const rawBh = p.bathymetry?.height ?? 0;
  const bd = p.bathymetry?.depthsMeters;
  let bathyWidth = 0;
  let bathyHeight = 0;
  let rgbaDirectDepth = false;
  let srcBathyDepths: Float32Array;
  const fbDepth = Math.max(0.0, +(p.defaultDepthMeters ?? 40.0));

  if (rawBw > 0 && rawBh > 0 && bd && bd.length >= (rawBw | 0) * (rawBh | 0)) {
    bathyWidth = Math.min(CLIPMAP_GPU_MAX_DIM, rawBw | 0);
    bathyHeight = Math.min(CLIPMAP_GPU_MAX_DIM, rawBh | 0);
    srcBathyDepths = new Float32Array(bathyWidth * bathyHeight);
    for (let y = 0; y < bathyHeight; y++) {
      for (let x = 0; x < bathyWidth; x++) {
        srcBathyDepths[y * bathyWidth + x] = bd[y * (rawBw | 0) + x];
      }
    }
  } else if (hasRgba && bRgba) {
    for (let i = 0; i < nPx; i++) {
      const o = i * 4;
      if (
        srcHydroRgba[o] > 0 &&
        (srcHydroRgba[o + 1] & 15) !== 9 &&
        bRgba[o + 2] > 0
      ) {
        rgbaDirectDepth = true;
        break;
      }
    }
    if (rgbaDirectDepth) {
      bathyWidth = w;
      bathyHeight = h;
      srcBathyDepths = new Float32Array(nPx);
      for (let i = 0; i < nPx; i++) {
        const o = i * 4;
        if (srcHydroRgba[o] > 0) {
          const s = bRgba[o + 2] / 255.0;
          srcBathyDepths[i] =
            (srcHydroRgba[o + 1] & 15) === 9
              ? 4.0
              : s > 0.0
                ? s * s * 11000.0
                : (srcHydroRgba[o] / 255.0) * fbDepth;
        }
      }
    } else {
      srcBathyDepths = new Float32Array(1);
    }
  } else {
    srcBathyDepths = new Float32Array(1);
  }

  const wetEdt = p.wetSideCoastEdt === true && (hasRgba || hasMask);
  const sdfRadius = clamp(p.sdfRadiusTexels ?? 2, 0, wetEdt ? 14 : 6) | 0;
  const applySdf =
    options?.applySdf !== undefined
      ? options.applySdf
        ? 1
        : 0
      : wetEdt
        ? 2
        : !hasRgba && !hasMask
          ? 1
          : 0;
  const envelopeRadius = Math.max(
    sdfRadius + 1,
    Math.min(CLIPMAP_GPU_MAX_DIM, (options?.envelopeRadius ?? 16) | 0),
  );
  const latMeters = Math.max(1.0, (Math.abs(dLat) * WGS84_RADIUS_METERS) / h);
  const sxMeters = Math.max(
    1.0,
    ((Math.abs(dLon) * WGS84_RADIUS_METERS) / w) *
      Math.max(0.1, Math.cos(south + 0.5 * dLat)),
  );

  const uniformBytes = new ArrayBuffer(CLIPMAP_BAKE_UNIFORM_BYTES);
  const u32 = new Uint32Array(uniformBytes);
  const f32 = new Float32Array(uniformBytes);
  u32[0] = w;
  u32[1] = h;
  u32[2] = sdfRadius;
  u32[3] = applySdf;
  u32[4] = bathyWidth;
  u32[5] = bathyHeight;
  u32[6] = (hasRgba ? 1 : 0) | (rgbaDirectDepth ? 2 : 0);
  u32[7] = envelopeRadius;
  f32[8] = sxMeters;
  f32[9] = latMeters;
  f32[10] = fbDepth;
  f32[11] = 0.0;

  return {
    width: w,
    height: h,
    srcHydroRgba,
    bathyWidth,
    bathyHeight,
    srcBathyDepths,
    uniformBytes,
  };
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
  private _destroyed = false;

  constructor(device: GPUDevice) {
    this._device = device;
  }

  private _ensureResources(): void {
    if (this._pass1Pipeline && this._pass2Pipeline) {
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

    const module = getClipmapShaderModuleCache(device).getOrCreate(
      ShaderSourceId.WATER_CLIPMAP_BAKE,
      WaterClipmapBakeWGSL,
      0,
      "Water clipmap bake",
    );
    this._pass1Pipeline = device.createComputePipeline({
      label: "Water clipmap EDT horizontal pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [pass1BGL] }),
      compute: { module, entryPoint: "bakeClipmapEdtHorizontal" },
    });
    this._pass2Pipeline = device.createComputePipeline({
      label: "Water clipmap EDT vertical + bathy pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [pass2BGL] }),
      compute: { module, entryPoint: "bakeClipmapEdtVerticalAndBathy" },
    });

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
