/// <reference types="@webgpu/types" />
/**
 * Two-pass WebGPU compute generator for the periodic global synoptic weather
 * map (`ShaderSourceId.PROCEDURAL_WEATHER_MAP`, `Compute/ProceduralWeatherMap.wgsl`).
 *
 * Compiles both compute pipelines asynchronously in parallel with cloud noise
 * baking (with instant sync fallback on minimal mock devices), dispatches onto
 * the active frame command encoder when available (zero extra `queue.submit`),
 * and re-bakes live evolving Norwegian-model fronts every `>= 2` simulated
 * minutes paced at `>= 100 ms` wall-clock time.
 */

import ProceduralWeatherMapWGSL from "../../Shaders/WebGPU/Compute/ProceduralWeatherMap.js";
import {
  packSynopticFrontUniforms,
  SYNOPTIC_EPOCH_MS,
  SYNOPTIC_UNIFORM_BYTES,
} from "../../Scene/Weather/SynopticFrontParameters.js";
import {
  makeBindGroupLayout,
  Stage,
  storageTexture,
  texture as textureEntry,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import { createComputePipelinePreferAsync } from "./WebGPUPostProcessEffects.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { gpuData } from "./webgpuTypeHelpers.js";

// Polar low-pass onset (~73.3 deg latitude -> 1.28 rad) so mid-latitude North
// Atlantic / UK / Iceland cyclones retain full zonal sharpness.
const POLAR_LAT_THRESHOLD_RAD = 1.28;
const SYNOPTIC_MIN_SIM_DELTA_MS = 120000.0; // 2 simulated minutes
const SYNOPTIC_MIN_WALL_INTERVAL_MS = 280.0; // <= ~3.5 Hz under 600x-3600x clocks

export type ProceduralWeatherGpuStatus =
  "dispatched" | "cached" | "pending" | "unsupported";

export interface ProceduralWeatherGpuDispatchOptions {
  readonly utcMs?: number;
  readonly seed?: string | number;
  readonly timeScale?: number;
  readonly evolutionEnabled?: boolean;
  readonly needsUpload?: boolean;
  readonly encoder?: GPUCommandEncoder | null;
  readonly frameNumber?: number;
  readonly withComputePassTimestamps?: (
    desc: GPUComputePassDescriptor,
  ) => GPUComputePassDescriptor;
}

export class WebGPUProceduralWeatherMapCompute {
  private readonly _device: GPUDevice;
  private readonly _moduleCache: WebGPUShaderModuleCache;
  private _destroyed = false;

  private _pass1Bgl: GPUBindGroupLayout | null = null;
  private _pass2Bgl: GPUBindGroupLayout | null = null;
  private _pass1Pipeline: GPUComputePipeline | null = null;
  private _pass2Pipeline: GPUComputePipeline | null = null;
  private _pipelinesRequested = false;
  private _paramsBuffer: GPUBuffer | null = null;
  private readonly _uniformScratch = new ArrayBuffer(SYNOPTIC_UNIFORM_BYTES);
  private readonly _uniformF32 = new Float32Array(this._uniformScratch);
  private readonly _uniformU32 = new Uint32Array(this._uniformScratch);
  private readonly _uniformU8 = new Uint8Array(this._uniformScratch);

  private _intermediateTex: GPUTexture | null = null;
  private _intermediateView: GPUTextureView | null = null;
  private _intermediateWidth = 0;
  private _intermediateHeight = 0;
  private _pass1Bg: GPUBindGroup | null = null;
  private _pass2Bg: GPUBindGroup | null = null;
  private _cachedTargetTexture: GPUTexture | null = null;
  private _cachedTargetView: GPUTextureView | null = null;

  private _hasBaked = false;
  private _lastBakedUtcMs = Number.NaN;
  private _lastBakedKey = "";
  private _lastDispatchWallMs = -1e9;

  constructor(device: GPUDevice) {
    this._device = device;
    this._moduleCache = new WebGPUShaderModuleCache(device);
  }

  /**
   * Begins async compilation of both weather compute pipelines early so they
   * finish in parallel with 3D cloud noise baking before Frame 1 draws.
   */
  warmAsync(): void {
    if (this._destroyed || this._pipelinesRequested) {
      return;
    }
    this._ensurePipelinesRequested();
  }

  private _ensurePipelinesRequested(): boolean {
    if (this._pass1Pipeline && this._pass2Pipeline && this._paramsBuffer) {
      return true;
    }
    if (this._pipelinesRequested) {
      return false;
    }
    this._pipelinesRequested = true;
    const device = this._device;
    const shaderModule = this._moduleCache.getOrCreate(
      ShaderSourceId.PROCEDURAL_WEATHER_MAP,
      ProceduralWeatherMapWGSL,
      0,
      "ProceduralWeatherMap compute",
    );

    this._pass1Bgl = makeBindGroupLayout(device, "ProceduralWeatherPass1-BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      storageTexture(1, Stage.COMPUTE, "rgba8unorm", {
        viewDimension: "2d-array",
      }),
    ]);
    this._pass2Bgl = makeBindGroupLayout(device, "ProceduralWeatherPass2-BGL", [
      uniformBuffer(0, Stage.COMPUTE),
      textureEntry(2, Stage.COMPUTE, { viewDimension: "2d-array" }),
      storageTexture(3, Stage.COMPUTE, "rgba8unorm", {
        viewDimension: "2d-array",
      }),
    ]);
    this._paramsBuffer = device.createBuffer({
      label: "ProceduralWeatherMap-Uniforms (1024B)",
      size: SYNOPTIC_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    createComputePipelinePreferAsync(
      device,
      {
        label: "ProceduralWeatherMap-Generate",
        layout: device.createPipelineLayout({
          label: "ProceduralWeatherMap-Pass1-PL",
          bindGroupLayouts: [this._pass1Bgl],
        }),
        compute: {
          module: shaderModule,
          entryPoint: "generateProceduralWeather",
        },
      },
      (pipeline) => {
        if (!this._destroyed) {
          this._pass1Pipeline = pipeline;
        }
      },
    );

    createComputePipelinePreferAsync(
      device,
      {
        label: "ProceduralWeatherMap-PolarLowPass",
        layout: device.createPipelineLayout({
          label: "ProceduralWeatherMap-Pass2-PL",
          bindGroupLayouts: [this._pass2Bgl],
        }),
        compute: {
          module: shaderModule,
          entryPoint: "applyPolarLowPass",
        },
      },
      (pipeline) => {
        if (!this._destroyed) {
          this._pass2Pipeline = pipeline;
        }
      },
    );

    return Boolean(this._pass1Pipeline && this._pass2Pipeline);
  }

  private _ensureTexturesAndBindGroups(
    width: number,
    height: number,
    targetTexture: GPUTexture,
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
        size: { width, height, depthOrArrayLayers: 3 },
        format: "rgba8unorm",
        usage:
          GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
      });
      this._intermediateView = this._intermediateTex.createView({
        dimension: "2d-array",
        baseArrayLayer: 0,
        arrayLayerCount: 3,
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
    if (!this._pass2Bg || this._cachedTargetTexture !== targetTexture) {
      const targetLayers = Math.max(
        1,
        Math.min(3, targetTexture.depthOrArrayLayers ?? 1),
      );
      const targetView = targetTexture.createView({
        dimension: "2d-array",
        baseArrayLayer: 0,
        arrayLayerCount: targetLayers,
      });
      this._pass2Bg = device.createBindGroup({
        label: "ProceduralWeatherMap-Pass2-BG",
        layout: this._pass2Bgl!,
        entries: [
          { binding: 0, resource: { buffer: this._paramsBuffer! } },
          { binding: 2, resource: this._intermediateView! },
          { binding: 3, resource: targetView },
        ],
      });
      this._cachedTargetTexture = targetTexture;
      this._cachedTargetView = targetView;
    }
  }

  /**
   * Generates or evolves the synoptic weather map into `targetTexture`.
   * Returns `"dispatched"` when GPU passes ran, `"cached"` when the existing
   * texture is still fresh, `"pending"` while async pipelines compile, or
   * `"unsupported"` if the target cannot be written by compute storage.
   */
  updateIntoTexture(
    targetTexture: GPUTexture,
    width: number,
    height: number,
    options?: ProceduralWeatherGpuDispatchOptions,
  ): ProceduralWeatherGpuStatus {
    if (this._destroyed || width <= 0 || height <= 0) {
      return "unsupported";
    }
    if ((targetTexture.usage & GPUTextureUsage.STORAGE_BINDING) === 0) {
      return "unsupported";
    }
    if (!this._ensurePipelinesRequested()) {
      return "pending";
    }

    const evolutionEnabled = options?.evolutionEnabled === true;
    const timeScale = options?.timeScale ?? 1.0;
    const seed = options?.seed ?? "cesium-synoptic-default";
    const utcMs = options?.utcMs ?? SYNOPTIC_EPOCH_MS;
    const staticKey = `${width}x${height}|${String(seed)}|${evolutionEnabled ? 1 : 0}|${Math.round(timeScale * 100)}`;
    const nowWallMs =
      typeof performance !== "undefined" ? performance.now() : Date.now();

    const targetChanged = this._cachedTargetTexture !== targetTexture;
    const staticChanged =
      options?.needsUpload === true || staticKey !== this._lastBakedKey;
    const simDeltaMs = Number.isFinite(this._lastBakedUtcMs)
      ? Math.abs(utcMs - this._lastBakedUtcMs) * Math.max(0.0, timeScale)
      : Infinity;
    const evolutionDue =
      evolutionEnabled &&
      simDeltaMs >= SYNOPTIC_MIN_SIM_DELTA_MS &&
      nowWallMs - this._lastDispatchWallMs >= SYNOPTIC_MIN_WALL_INTERVAL_MS;

    if (this._hasBaked && !targetChanged && !staticChanged && !evolutionDue) {
      return "cached";
    }

    this._ensureTexturesAndBindGroups(width, height, targetTexture);
    packSynopticFrontUniforms(this._uniformF32, this._uniformU32, {
      width,
      height,
      polarLatThresholdRad: POLAR_LAT_THRESHOLD_RAD,
      utcMs,
      seed,
      timeScale,
      evolutionEnabled,
    });
    this._device.queue.writeBuffer(
      this._paramsBuffer!,
      0,
      gpuData(this._uniformU8),
    );

    const externalEncoder = options?.encoder ?? null;
    const enc =
      externalEncoder ??
      this._device.createCommandEncoder({
        label: "ProceduralWeatherMap-Compute",
      });
    const wrapTs =
      externalEncoder !== null &&
      typeof options?.withComputePassTimestamps === "function"
        ? options.withComputePassTimestamps
        : null;
    const pass1Desc: GPUComputePassDescriptor = {
      label: "ProceduralWeatherMap-Generate",
    };
    const pass1 = enc.beginComputePass(wrapTs ? wrapTs(pass1Desc) : pass1Desc);
    pass1.setPipeline(this._pass1Pipeline!);
    pass1.setBindGroup(0, this._pass1Bg!);
    pass1.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
    pass1.end();

    const pass2Desc: GPUComputePassDescriptor = {
      label: "ProceduralWeatherMap-PolarLowPass",
    };
    const pass2 = enc.beginComputePass(wrapTs ? wrapTs(pass2Desc) : pass2Desc);
    pass2.setPipeline(this._pass2Pipeline!);
    pass2.setBindGroup(0, this._pass2Bg!);
    pass2.dispatchWorkgroups(Math.ceil(width / 64), height, 1);
    pass2.end();

    if (!externalEncoder) {
      this._device.queue.submit([enc.finish()]);
    }

    this._hasBaked = true;
    this._lastBakedUtcMs = utcMs;
    this._lastBakedKey = staticKey;
    this._lastDispatchWallMs = nowWallMs;
    return "dispatched";
  }

  /** Backward-compatible boolean wrapper for legacy direct callers/specs. */
  generateIntoTexture(
    targetTexture: GPUTexture,
    width: number,
    height: number,
    options?: ProceduralWeatherGpuDispatchOptions,
  ): boolean {
    const status = this.updateIntoTexture(
      targetTexture,
      width,
      height,
      options,
    );
    return status === "dispatched" || status === "cached";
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
    this._cachedTargetTexture = null;
    this._cachedTargetView = null;
  }
}

const proceduralWeatherComputeByDevice = new WeakMap<
  GPUDevice,
  WebGPUProceduralWeatherMapCompute
>();

export function destroyProceduralWeatherCompute(device: GPUDevice): void {
  const baker = proceduralWeatherComputeByDevice.get(device);
  if (baker) {
    baker.destroy();
    proceduralWeatherComputeByDevice.delete(device);
  }
}

/**
 * Determines whether the live GPU synoptic front compute solver should bypass
 * the background CPU `SynopticWeatherSource` worker for this frame config.
 */
export function shouldUseGpuSynopticWeather(
  config: CloudVolumetricsConfig | undefined,
): boolean {
  if (!config || config.cloudWeatherMap !== true) {
    return false;
  }
  if (config.cloudSynopticEvolution !== true) {
    return false;
  }
  const hasProvider = config.weatherProvider !== undefined;
  const engineOwnedSynoptic =
    !hasProvider || config.ownsSynopticWeatherSource === true;
  if (!engineOwnedSynoptic) {
    return false;
  }
  const extra = config as CloudVolumetricsConfig & {
    ownedSynopticMaterial?: boolean;
  };
  if (
    config.cloudGeographicWind === true ||
    config.cloudWeatherMaterials === true ||
    config.cloudIndependentWeatherLayers === true ||
    config.cloudVerticalWeather === true ||
    config.cloudWeatherInterpolation === true ||
    extra.ownedSynopticMaterial === true
  ) {
    return false;
  }
  return true;
}

/**
 * Pre-warms the GPU synoptic weather compute pipelines asynchronously so they
 * compile in parallel with 3D cloud noise baking before Frame 1 draws.
 */
export function warmProceduralWeatherGpu(device: GPUDevice | undefined): void {
  if (
    !device ||
    typeof (device as unknown as { createComputePipeline?: unknown })
      .createComputePipeline !== "function"
  ) {
    return;
  }
  let baker = proceduralWeatherComputeByDevice.get(device);
  if (!baker) {
    baker = new WebGPUProceduralWeatherMapCompute(device);
    proceduralWeatherComputeByDevice.set(device, baker);
  }
  baker.warmAsync();
}

export function dispatchProceduralWeatherGpu(
  device: GPUDevice,
  targetTexture: GPUTexture,
  width: number,
  height: number,
  options?: ProceduralWeatherGpuDispatchOptions,
): ProceduralWeatherGpuStatus {
  let baker = proceduralWeatherComputeByDevice.get(device);
  if (!baker) {
    baker = new WebGPUProceduralWeatherMapCompute(device);
    proceduralWeatherComputeByDevice.set(device, baker);
  }
  return baker.updateIntoTexture(targetTexture, width, height, options);
}
