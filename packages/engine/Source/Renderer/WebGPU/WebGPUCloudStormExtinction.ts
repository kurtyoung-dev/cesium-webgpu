/// <reference types="@webgpu/types" />
/**
 * Shared 768 KB `@group(1) @binding(5)` GPU storage buffer owner for:
 *   - Wave C1: Sun-aligned 64x64x16 3D Storm Extinction Volume (`u32[0..65535]`, 256 KB)
 *   - Wave D2: 64x32x64 packed rgba8unorm 3D Storm NVDF Field (`u32[65536..196607]`, 512 KB)
 *
 * Packing both volumes into ONE read-only storage buffer keeps fragment-stage
 * storage buffers strictly at `4 + 2 = 6 <= 8` and sampled textures at `15 <= 16`.
 *
 * @module WebGPUCloudStormExtinction
 * @private
 */
import CloudStormExtinctionVolumeWGSL from "../../Shaders/WebGPU/Compute/CloudStormExtinctionVolume.js";
import {
  CloudStormType,
  type CloudStorm,
  type CloudStormRegistry,
} from "../../Scene/CloudStormRegistry.js";
import {
  WGS84_EQUATORIAL_RADIUS,
  WGS84_POLAR_RADIUS,
} from "./WebGPUCloudCacheTypes.js";
import { createComputePipelinePreferAsync } from "./WebGPUPostProcessEffects.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

const stormExtModuleCaches = new WeakMap<GPUDevice, WebGPUShaderModuleCache>();
function getStormExtModuleCache(device: GPUDevice): WebGPUShaderModuleCache {
  let c = stormExtModuleCaches.get(device);
  if (!c) {
    c = new WebGPUShaderModuleCache(device);
    stormExtModuleCaches.set(device, c);
  }
  return c;
}

export const STORM_EXT_XY = 64;
export const STORM_EXT_Z = 16;
export const STORM_EXT_VOXELS = STORM_EXT_XY * STORM_EXT_XY * STORM_EXT_Z; // 65,536 u32s = 256 KB
export const STORM_NVDF_XY = 64;
export const STORM_NVDF_Z = 32;
export const STORM_NVDF_VOXELS = STORM_NVDF_XY * STORM_NVDF_Z * STORM_NVDF_XY; // 131,072 u32s = 512 KB
export const STORM_AUX_TOTAL_U32 = STORM_EXT_VOXELS + STORM_NVDF_VOXELS; // 196,608 u32s
export const STORM_AUX_BUFFER_BYTES = STORM_AUX_TOTAL_U32 * 4; // 786,432 bytes (768 KB)
const STORM_EXT_PARAM_BYTES = 80; // 5 x vec4

export interface StormExtinctionUniformPack {
  readonly valid: boolean;
  readonly halfXY: number;
  readonly minAltM: number;
  readonly maxAltM: number;
  readonly centerRelX: number;
  readonly centerRelY: number;
  readonly centerRelZ: number;
  readonly eastX: number;
  readonly eastY: number;
  readonly eastZ: number;
  readonly northX: number;
  readonly northY: number;
  readonly northZ: number;
  readonly upX: number;
  readonly upY: number;
  readonly upZ: number;
}

const EMPTY_PACK: StormExtinctionUniformPack = Object.freeze({
  valid: false,
  halfXY: 45000,
  minAltM: 0,
  maxAltM: 16000,
  centerRelX: 0,
  centerRelY: 0,
  centerRelZ: 0,
  eastX: 1,
  eastY: 0,
  eastZ: 0,
  northX: 0,
  northY: 0,
  northZ: 1,
  upX: 0,
  upY: 1,
  upZ: 0,
});

export function computeEnuBasisAtEcef(
  x: number,
  y: number,
  z: number,
): {
  east: [number, number, number];
  north: [number, number, number];
  up: [number, number, number];
  surfaceAnchor: [number, number, number];
} {
  const len = Math.hypot(x, y, z);
  if (!(len > 1.0)) {
    return {
      east: [1, 0, 0],
      north: [0, 0, 1],
      up: [0, 1, 0],
      surfaceAnchor: [0, 0, 0],
    };
  }
  const ux = x / len;
  const uy = y / len;
  const uz = z / len;
  const hLen = Math.hypot(ux, uy);
  const ex = hLen > 1e-6 ? -uy / hLen : 1.0;
  const ey = hLen > 1e-6 ? ux / hLen : 0.0;
  const nx = -uz * ey;
  const ny = uz * ex;
  const nz = ux * ey - uy * ex;
  const invEq = 1.0 / WGS84_EQUATORIAL_RADIUS;
  const invPol = 1.0 / WGS84_POLAR_RADIUS;
  const surfR =
    1.0 / Math.max(Math.hypot(ux * invEq, uy * invEq, uz * invPol), 1e-12);
  return {
    east: [ex, ey, 0.0],
    north: [nx, ny, nz],
    up: [ux, uy, uz],
    surfaceAnchor: [ux * surfR, uy * surfR, uz * surfR],
  };
}

function computeStormBasis(
  x: number,
  y: number,
  z: number,
): {
  ex: number;
  ey: number;
  ez: number;
  nx: number;
  ny: number;
  nz: number;
  ux: number;
  uy: number;
  uz: number;
} {
  const len = Math.hypot(x, y, z);
  if (!(len > 1.0)) {
    return { ex: 1, ey: 0, ez: 0, nx: 0, ny: 0, nz: 1, ux: 0, uy: 1, uz: 0 };
  }
  const ux = x / len;
  const uy = y / len;
  const uz = z / len;
  const hLen = Math.hypot(ux, uy);
  const ex = hLen > 1e-6 ? -uy / hLen : 1.0;
  const ey = hLen > 1e-6 ? ux / hLen : 0.0;
  const ez = 0.0;
  const nx = -uz * ey;
  const ny = uz * ex;
  const nz = ux * ey - uy * ex;
  return { ex, ey, ez, nx, ny, nz, ux, uy, uz };
}

/**
 * Computes dynamic extinction box bounds for the nearest non-tornado hero storm.
 * Sizes smoothly from 45 km (Supercells) up to 360 km (orbital Hurricanes),
 * zooming in to `coreRadius * 3.5` when the camera dives inside a hurricane eye.
 */
export function selectPrimaryExtinctionStorm(
  registry: CloudStormRegistry | undefined,
  cameraX: number,
  cameraY: number,
  cameraZ: number,
): {
  storm: CloudStorm;
  halfXY: number;
  minAltM: number;
  maxAltM: number;
} | null {
  if (!registry || registry.count === 0) {
    return null;
  }
  let best: CloudStorm | null = null;
  let bestDistSq = Infinity;
  let minAltM = 1e9;
  let maxAltM = 0;

  const storms = registry.values;
  for (let i = 0; i < storms.length; i++) {
    const s = storms[i];
    if (
      !s.show ||
      s.intensity <= 0.001 ||
      s.type === CloudStormType.NONE ||
      s.type === CloudStormType.TORNADO
    ) {
      continue;
    }
    const dx = s.position.x - cameraX;
    const dy = s.position.y - cameraY;
    const dz = s.position.z - cameraZ;
    const dSq = dx * dx + dy * dy + dz * dz;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      best = s;
    }
    if (s.baseAltitude < minAltM) {
      minAltM = s.baseAltitude;
    }
    if (s.topAltitude > maxAltM) {
      maxAltM = s.topAltitude;
    }
  }
  if (!best) {
    return null;
  }

  const dist = Math.sqrt(bestDistSq);
  const outerR = Math.max(best.radius, best.anvilSpread, best.coreRadius * 2.0);
  let halfXY = Math.max(45000.0, Math.min(360000.0, outerR * 1.25));
  if (
    best.type === CloudStormType.HURRICANE &&
    dist < Math.max(best.coreRadius * 2.2, 45000.0)
  ) {
    // Eyewall dive: concentrate 64x64 resolution around the stadium eye & eyewall.
    halfXY = Math.max(45000.0, Math.min(180000.0, best.coreRadius * 3.5));
  }
  return {
    storm: best,
    halfXY,
    minAltM: Math.max(0, (minAltM < 1e8 ? minAltM : best.baseAltitude) - 400.0),
    maxAltM: Math.max(
      4000.0,
      (maxAltM > 0 ? maxAltM : best.topAltitude) + 800.0,
    ),
  };
}

export class WebGPUCloudStormExtinction {
  readonly device: GPUDevice;
  readonly auxBuffer: GPUBuffer;

  private readonly _paramBuffer: GPUBuffer;
  private readonly _paramF32 = new Float32Array(20);
  private readonly _bgl: GPUBindGroupLayout;
  private readonly _bindGroup: GPUBindGroup;
  private _pipeline: GPUComputePipeline | null = null;
  private _pipelineRequested = false;
  private _hasValidData = false;
  private _lastStructuralKey = "";
  private _lastSunX = 0;
  private _lastSunY = 0;
  private _lastSunZ = 0;
  private _lastUpdateMs = -1e9;
  private _lastPack: StormExtinctionUniformPack = EMPTY_PACK;
  private _destroyed = false;

  constructor(device: GPUDevice, stormBuffer: GPUBuffer) {
    this.device = device;
    this.auxBuffer = device.createBuffer({
      label: "CloudStormAux Packed Storage (768 KB: C1 Extinction + D2 NVDF)",
      size: STORM_AUX_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._paramBuffer = device.createBuffer({
      label: "CloudStormExtinction Params UB (80B)",
      size: STORM_EXT_PARAM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._bgl = device.createBindGroupLayout({
      label: "CloudStormExtinction Compute BGL",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform" },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "read-only-storage" },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" },
        },
      ],
    });
    this._bindGroup = device.createBindGroup({
      label: "CloudStormExtinction Compute BG",
      layout: this._bgl,
      entries: [
        { binding: 0, resource: { buffer: this._paramBuffer } },
        { binding: 1, resource: { buffer: stormBuffer } },
        { binding: 2, resource: { buffer: this.auxBuffer } },
      ],
    });
  }

  get isValid(): boolean {
    return this._hasValidData && !this._destroyed;
  }

  get lastPack(): StormExtinctionUniformPack {
    return this._lastPack;
  }

  private _requestPipeline(): void {
    if (this._pipelineRequested || this._destroyed) {
      return;
    }
    this._pipelineRequested = true;
    const module = getStormExtModuleCache(this.device).getOrCreate(
      ShaderSourceId.PROCEDURAL_CLOUDS,
      CloudStormExtinctionVolumeWGSL,
      0,
      "CloudStormExtinctionVolume compute shader",
      0x43534558,
    );
    createComputePipelinePreferAsync(
      this.device,
      {
        label: "CloudStormExtinctionVolume pipeline",
        layout: this.device.createPipelineLayout({
          label: "CloudStormExtinctionVolume layout",
          bindGroupLayouts: [this._bgl],
        }),
        compute: { module, entryPoint: "computeStormExtinction" },
      },
      (pipeline) => {
        if (!this._destroyed) {
          this._pipeline = pipeline;
        }
      },
    );
  }

  update(
    encoder: GPUCommandEncoder,
    registry: CloudStormRegistry | undefined,
    activeCount: number,
    cameraX: number,
    cameraY: number,
    cameraZ: number,
    sunX: number,
    sunY: number,
    sunZ: number,
    timeSeconds: number,
    cameraHeightM = 0.0,
  ): StormExtinctionUniformPack {
    if (
      this._destroyed ||
      activeCount <= 0 ||
      !registry ||
      cameraHeightM > 2_500_000.0
    ) {
      this._hasValidData = false;
      this._lastPack = EMPTY_PACK;
      return EMPTY_PACK;
    }

    const primary = selectPrimaryExtinctionStorm(
      registry,
      cameraX,
      cameraY,
      cameraZ,
    );
    if (!primary) {
      this._hasValidData = false;
      this._lastPack = EMPTY_PACK;
      return EMPTY_PACK;
    }

    const s = primary.storm;
    const relX = s.position.x - cameraX;
    const relY = s.position.y - cameraY;
    const relZ = s.position.z - cameraZ;
    const distToStorm = Math.hypot(relX, relY, relZ);
    // Keep Cat 5 Hurricane presets (~820 km) awake while sleeping far orbital views.
    if (distToStorm > Math.max(primary.halfXY * 8.0, 2_500_000.0)) {
      this._hasValidData = false;
      this._lastPack = EMPTY_PACK;
      return EMPTY_PACK;
    }

    if (!this._pipelineRequested) {
      this._requestPipeline();
    }

    const basis = computeStormBasis(s.position.x, s.position.y, s.position.z);

    if (this._pipeline) {
      const nowMs =
        typeof performance !== "undefined" ? performance.now() : Date.now();
      const sLen = Math.hypot(sunX, sunY, sunZ) || 1.0;
      const sx = sunX / sLen;
      const sy = sunY / sLen;
      const sz = sunZ / sLen;
      const structuralKey = `${registry.version}|${activeCount}|${s.id}|${Math.round(primary.halfXY / 2000)}`;
      const sunDot =
        sx * this._lastSunX + sy * this._lastSunY + sz * this._lastSunZ;
      const sunMoved = sunDot < 0.999 && nowMs - this._lastUpdateMs >= 160.0;
      const needsDispatch =
        !this._hasValidData ||
        structuralKey !== this._lastStructuralKey ||
        sunMoved;

      if (needsDispatch) {
        const p = this._paramF32;
        p[0] = relX;
        p[1] = relY;
        p[2] = relZ;
        p[3] = primary.halfXY;
        p[4] = basis.ex;
        p[5] = basis.ey;
        p[6] = basis.ez;
        p[7] = primary.minAltM;
        p[8] = basis.nx;
        p[9] = basis.ny;
        p[10] = basis.nz;
        p[11] = primary.maxAltM;
        p[12] = basis.ux;
        p[13] = basis.uy;
        p[14] = basis.uz;
        p[15] = timeSeconds;
        p[16] = sx;
        p[17] = sy;
        p[18] = sz;
        p[19] = activeCount;
        this.device.queue.writeBuffer(this._paramBuffer, 0, p);

        const pass = encoder.beginComputePass({
          label: "CloudStormExtinctionVolume (64x64x16)",
        });
        pass.setPipeline(this._pipeline);
        pass.setBindGroup(0, this._bindGroup);
        pass.dispatchWorkgroups(
          STORM_EXT_XY / 4,
          STORM_EXT_XY / 4,
          STORM_EXT_Z / 4,
        );
        pass.end();
        this._hasValidData = true;
        this._lastStructuralKey = structuralKey;
        this._lastSunX = sx;
        this._lastSunY = sy;
        this._lastSunZ = sz;
        this._lastUpdateMs = nowMs;
      }
    }

    this._lastPack = {
      valid: this._hasValidData,
      halfXY: primary.halfXY,
      minAltM: primary.minAltM,
      maxAltM: primary.maxAltM,
      centerRelX: relX,
      centerRelY: relY,
      centerRelZ: relZ,
      eastX: basis.ex,
      eastY: basis.ey,
      eastZ: basis.ez,
      northX: basis.nx,
      northY: basis.ny,
      northZ: basis.nz,
      upX: basis.ux,
      upY: basis.uy,
      upZ: basis.uz,
    };
    return this._lastPack;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.auxBuffer.destroy();
    this._paramBuffer.destroy();
  }
}
