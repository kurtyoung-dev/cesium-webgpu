/// <reference types="@webgpu/types" />
/**
 * GPU resource manager and 7x7 WGS84 oblate-shell footprint projector for
 * regional volumetric cloud coverage (`ext[16]`), 3D liquid/ice condensate
 * (`ext[17]`), and regional formation guides + upper cloud-top relief (`ext[18]`).
 *
 * Maintains a persistent 720-byte (`180 x f32`) `CloudCondensateFrame` uniform
 * buffer across all permutations and pipeline transitions, retires replaced
 * regional textures through `destroyCloudGpuResource` to prevent `GPUTexture`
 * leaks on sector resize or re-anchor, and uploads `[epoch0, epoch1]` 6-layer
 * `rgba8unorm` `2d-array` slices once per forecast bracket so scrubbing
 * `Clock.currentTime` updates only `temporalAlpha` on the GPU.
 *
 * @private
 */
import {
  CLOUD_CONDENSATE_UNIFORM_BYTES,
  CLOUD_CONDENSATE_UNIFORM_FLOATS,
  REGIONAL_WEATHER_ARRAY_LAYERS,
  packCloudCondensateFrameUniform,
  packRegionalCondensateFloat16,
  packRegionalWeatherArrayLayers,
  type RegionalCondensateVolume,
  type RegionalEpochRecord,
  type RegionalWeatherCoverageSlice,
  type ResolvedRegionalBracket,
} from "../../Scene/Weather/WeatherRegionalResidency.js";
import type { RegionalCoverageTile } from "../../Scene/Weather/WeatherRegionalCoverage.js";
import { destroyCloudGpuResource } from "./WebGPUCloudDestroyLifecycle.js";
import { resolveCloudInverseProjection } from "./WebGPUCloudFrameUniformPacker.js";
import { ShaderDefineExt } from "./WebGPUShaderDefines.js";
import { alignBytesPerRow256 } from "./WebGPUAlignmentAndMathUtils.js";

export const CLOUD_REGIONAL_EXT_MASK: number =
  ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE |
  ShaderDefineExt.CLOUD_REGIONAL_CONDENSATE |
  ShaderDefineExt.CLOUD_REGIONAL_FORMATION_GUIDE;

const WGS84_A = 6378137.0;
const WGS84_B = 6356752.314245179;
const scratchFootprintInvProj = new Float64Array(16);

export interface RegionalShellFootprint {
  readonly hitCount: number;
  readonly centerLonRad: number;
  readonly centerLatRad: number;
  readonly metersPerPixel: number;
  readonly orthographic: boolean;
}

export interface PreparedCloudRegionalState {
  readonly coverageActive: boolean;
  readonly condensateActive: boolean;
  readonly formationActive: boolean;
  readonly anyActive: boolean;
  readonly arrayView: GPUTextureView;
  readonly condensateView: GPUTextureView;
  readonly uniformBuffer: GPUBuffer;
  readonly uniformByteSize: 720;
  readonly temporalAlpha: number;
}

function padRowsToAlignment(
  src: Uint8Array,
  rowBytes: number,
  rowsPerLayer: number,
  layers: number,
  alignedRowBytes: number,
): Uint8Array {
  if (alignedRowBytes === rowBytes) {
    return src;
  }
  const out = new Uint8Array(alignedRowBytes * rowsPerLayer * layers);
  const totalRows = rowsPerLayer * layers;
  for (let r = 0; r < totalRows; r++) {
    const srcStart = r * rowBytes;
    out.set(src.subarray(srcStart, srcStart + rowBytes), r * alignedRowBytes);
  }
  return out;
}

/**
 * Projects a 7x7 NDC grid onto the WGS84 oblate cloud shell `(a+h, a+h, b+h)`
 * in both perspective (`abs(invProj[15]) <= 0.5`) and 3D orthographic
 * (`abs(invProj[15]) > 0.5`) frustums.
 */
export function computeRegionalShellFootprint(
  inverseProjection: ArrayLike<number>,
  inverseView: ArrayLike<number>,
  cameraPosition: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
  },
  shellAltitudeMeters = 2500.0,
  viewportWidth = 1280,
): RegionalShellFootprint {
  const orthographic =
    Math.abs((inverseProjection[15] ?? 0.0) - 1.0) < 1.0e-3 &&
    Math.abs(inverseProjection[11] ?? 1.0) < 1.0e-5 &&
    Math.abs(inverseProjection[10] ?? 0.0) > 1.0e-3 &&
    (inverseProjection[14] ?? 0.0) < 0.0;
  const rx = WGS84_A + shellAltitudeMeters;
  const ry = WGS84_A + shellAltitudeMeters;
  const rz = WGS84_B + shellAltitudeMeters;
  const invRx2 = 1.0 / (rx * rx);
  const invRy2 = 1.0 / (ry * ry);
  const invRz2 = 1.0 / (rz * rz);

  let hitCount = 0;
  let sinLonSum = 0.0;
  let cosLonSum = 0.0;
  let latSum = 0.0;
  let minHitT = Number.POSITIVE_INFINITY;

  // Forward direction `-Z` in eye space transformed by `inverseView` for 3D ortho
  const orthoFwdX = -(inverseView[8] ?? 0.0);
  const orthoFwdY = -(inverseView[9] ?? 0.0);
  const orthoFwdZ = -(inverseView[10] ?? -1.0);
  const orthoFwdLen = Math.hypot(orthoFwdX, orthoFwdY, orthoFwdZ) || 1.0;

  for (let gy = 0; gy < 7; gy++) {
    const ndcY = 1.0 - ((gy + 0.5) / 7.0) * 2.0;
    for (let gx = 0; gx < 7; gx++) {
      const ndcX = ((gx + 0.5) / 7.0) * 2.0 - 1.0;
      let roX = cameraPosition.x;
      let roY = cameraPosition.y;
      let roZ = cameraPosition.z;
      let rdX: number;
      let rdY: number;
      let rdZ: number;

      if (orthographic) {
        const ex =
          inverseProjection[0] * ndcX +
          inverseProjection[4] * ndcY +
          inverseProjection[12];
        const ey =
          inverseProjection[1] * ndcX +
          inverseProjection[5] * ndcY +
          inverseProjection[13];
        roX = cameraPosition.x + inverseView[0] * ex + inverseView[4] * ey;
        roY = cameraPosition.y + inverseView[1] * ex + inverseView[5] * ey;
        roZ = cameraPosition.z + inverseView[2] * ex + inverseView[6] * ey;
        rdX = orthoFwdX / orthoFwdLen;
        rdY = orthoFwdY / orthoFwdLen;
        rdZ = orthoFwdZ / orthoFwdLen;
      } else {
        const vx =
          inverseProjection[0] * ndcX +
          inverseProjection[4] * ndcY +
          inverseProjection[8] +
          inverseProjection[12];
        const vy =
          inverseProjection[1] * ndcX +
          inverseProjection[5] * ndcY +
          inverseProjection[9] +
          inverseProjection[13];
        const vz =
          inverseProjection[2] * ndcX +
          inverseProjection[6] * ndcY +
          inverseProjection[10] +
          inverseProjection[14];
        const wx =
          inverseView[0] * vx + inverseView[4] * vy + inverseView[8] * vz;
        const wy =
          inverseView[1] * vx + inverseView[5] * vy + inverseView[9] * vz;
        const wz =
          inverseView[2] * vx + inverseView[6] * vy + inverseView[10] * vz;
        const wLen = Math.hypot(wx, wy, wz) || 1.0;
        rdX = wx / wLen;
        rdY = wy / wLen;
        rdZ = wz / wLen;
      }

      const a = rdX * rdX * invRx2 + rdY * rdY * invRy2 + rdZ * rdZ * invRz2;
      const b =
        2.0 * (roX * rdX * invRx2 + roY * rdY * invRy2 + roZ * rdZ * invRz2);
      const c =
        roX * roX * invRx2 + roY * roY * invRy2 + roZ * roZ * invRz2 - 1.0;
      const disc = b * b - 4.0 * a * c;
      if (disc < 0.0 || a <= 0.0) {
        continue;
      }
      const root = Math.sqrt(disc);
      const t0 = (-b - root) / (2.0 * a);
      const t1 = (-b + root) / (2.0 * a);
      const tHit = t0 > 0.0 ? t0 : t1 > 0.0 ? t1 : -1.0;
      if (tHit <= 0.0) {
        continue;
      }
      const hx = roX + rdX * tHit;
      const hy = roY + rdY * tHit;
      const hz = roZ + rdZ * tHit;
      const axial = Math.hypot(hx, hy);
      const lon = axial > 1.0e-6 ? Math.atan2(hy, hx) : 0.0;
      const lat = Math.atan2(hz * (WGS84_A / WGS84_B), Math.max(axial, 1.0e-6));
      hitCount++;
      sinLonSum += Math.sin(lon);
      cosLonSum += Math.cos(lon);
      latSum += lat;
      if (tHit < minHitT) {
        minHitT = tHit;
      }
    }
  }

  if (hitCount === 0) {
    return {
      hitCount: 0,
      centerLonRad: 0.0,
      centerLatRad: 0.0,
      metersPerPixel: Number.POSITIVE_INFINITY,
      orthographic,
    };
  }
  const centerLonRad = Math.atan2(sinLonSum / hitCount, cosLonSum / hitCount);
  const centerLatRad = latSum / hitCount;
  const metersPerPixel = orthographic
    ? Math.max(
        1.0,
        (2.0 * Math.abs(inverseProjection[0] || 1000.0)) /
          Math.max(1, viewportWidth),
      )
    : Math.max(1.0, (minHitT * 1.2) / Math.max(1, viewportWidth));
  return {
    hitCount,
    centerLonRad,
    centerLatRad,
    metersPerPixel,
    orthographic,
  };
}

export class CloudRegionalResources {
  private readonly _context: CesiumGraphicsContext;
  private _device: GPUDevice;
  private _uniformBuffer: GPUBuffer | null = null;
  private readonly _uniformData = new Float32Array(
    CLOUD_CONDENSATE_UNIFORM_FLOATS,
  );
  private _arrayFallbackTexture: GPUTexture | null = null;
  private _arrayFallbackView: GPUTextureView | null = null;
  private _condensateFallbackTexture: GPUTexture | null = null;
  private _condensateFallbackView: GPUTextureView | null = null;

  private _arrayTexture: GPUTexture | null = null;
  private _arrayView: GPUTextureView | null = null;
  private _atlasW = 0;
  private _atlasH = 0;
  private _bracketKey0 = -1;
  private _bracketKey1 = -1;

  private _condensateTexture: GPUTexture | null = null;
  private _condensateView: GPUTextureView | null = null;
  private _condW = 0;
  private _condH = 0;
  private _condD = 0;
  private _condEpochId = -1;

  arrayUploads = 0;
  condensateUploads = 0;
  uniformUploads = 0;
  allocatedTextureCount = 0;
  destroyedTextureCount = 0;
  lastTemporalAlpha = 0.0;
  lastShellFootprint: RegionalShellFootprint | null = null;
  private _destroyed = false;

  constructor(device: GPUDevice, context: CesiumGraphicsContext) {
    this._device = device;
    this._context = context;
  }

  get uniformBuffer(): GPUBuffer | null {
    return this._uniformBuffer;
  }

  get lastUniformFinite(): boolean {
    for (let i = 0; i < this._uniformData.length; i++) {
      if (!Number.isFinite(this._uniformData[i])) {
        return false;
      }
    }
    return true;
  }

  private _ensurePersistentFallbacks(device: GPUDevice): void {
    this._device = device;
    if (!this._uniformBuffer) {
      this._uniformBuffer = device.createBuffer({
        label: "CloudCondensateFrame UB (720B)",
        size: CLOUD_CONDENSATE_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    if (!this._arrayFallbackView) {
      const tex = device.createTexture({
        label: "CloudRegionalArray Fallback (1x1x6)",
        size: {
          width: 1,
          height: 1,
          depthOrArrayLayers: REGIONAL_WEATHER_ARRAY_LAYERS,
        },
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        dimension: "2d",
      });
      this._arrayFallbackTexture = tex;
      this._arrayFallbackView = tex.createView({ dimension: "2d-array" });
    }
    if (!this._condensateFallbackView) {
      const tex = device.createTexture({
        label: "CloudCondensate Fallback (1x1x1)",
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        dimension: "3d",
      });
      this._condensateFallbackTexture = tex;
      this._condensateFallbackView = tex.createView({ dimension: "3d" });
    }
  }

  private _uploadArrayBracket(
    device: GPUDevice,
    bracket: ResolvedRegionalBracket,
  ): void {
    const packed = packRegionalWeatherArrayLayers(
      bracket.epoch0,
      bracket.epoch1,
    );
    if (
      !this._arrayTexture ||
      this._atlasW !== packed.width ||
      this._atlasH !== packed.height
    ) {
      if (this._arrayTexture) {
        destroyCloudGpuResource(
          this._context,
          this._arrayTexture,
          "Cloud regional weather array",
        );
        this.destroyedTextureCount++;
      }
      const tex = device.createTexture({
        label: "CloudRegionalWeatherArray",
        size: {
          width: packed.width,
          height: packed.height,
          depthOrArrayLayers: REGIONAL_WEATHER_ARRAY_LAYERS,
        },
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        dimension: "2d",
      });
      this._arrayTexture = tex;
      this._arrayView = tex.createView({ dimension: "2d-array" });
      this._atlasW = packed.width;
      this._atlasH = packed.height;
      this.allocatedTextureCount++;
    }
    const rowBytes = packed.width * 4;
    const alignedRowBytes = alignBytesPerRow256(rowBytes);
    const uploadBytes = padRowsToAlignment(
      packed.bytes,
      rowBytes,
      packed.height,
      REGIONAL_WEATHER_ARRAY_LAYERS,
      alignedRowBytes,
    );
    device.queue.writeTexture(
      { texture: this._arrayTexture },
      uploadBytes as Uint8Array<ArrayBuffer>,
      { bytesPerRow: alignedRowBytes, rowsPerImage: packed.height },
      {
        width: packed.width,
        height: packed.height,
        depthOrArrayLayers: REGIONAL_WEATHER_ARRAY_LAYERS,
      },
    );
    this._bracketKey0 = bracket.bracketKey0;
    this._bracketKey1 = bracket.bracketKey1;
    this.arrayUploads++;
  }

  private _uploadCondensate(
    device: GPUDevice,
    epochId: number,
    volume: RegionalCondensateVolume,
  ): void {
    const w = Math.max(1, volume.width | 0);
    const h = Math.max(1, volume.height | 0);
    const d = Math.max(1, volume.depth | 0);
    if (
      !this._condensateTexture ||
      this._condW !== w ||
      this._condH !== h ||
      this._condD !== d
    ) {
      if (this._condensateTexture) {
        destroyCloudGpuResource(
          this._context,
          this._condensateTexture,
          "Cloud regional condensate 3D",
        );
        this.destroyedTextureCount++;
      }
      const tex = device.createTexture({
        label: "CloudRegionalCondensate3D",
        size: { width: w, height: h, depthOrArrayLayers: d },
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        dimension: "3d",
      });
      this._condensateTexture = tex;
      this._condensateView = tex.createView({ dimension: "3d" });
      this._condW = w;
      this._condH = h;
      this._condD = d;
      this.allocatedTextureCount++;
    }
    const halfWords = packRegionalCondensateFloat16(volume);
    const rawBytes = new Uint8Array(
      halfWords.buffer,
      halfWords.byteOffset,
      halfWords.byteLength,
    );
    const rowBytes = w * 8;
    const alignedRowBytes = alignBytesPerRow256(rowBytes);
    const uploadBytes = padRowsToAlignment(
      rawBytes,
      rowBytes,
      h,
      d,
      alignedRowBytes,
    );
    device.queue.writeTexture(
      { texture: this._condensateTexture },
      uploadBytes as Uint8Array<ArrayBuffer>,
      { bytesPerRow: alignedRowBytes, rowsPerImage: h },
      { width: w, height: h, depthOrArrayLayers: d },
    );
    this._condEpochId = epochId;
    this.condensateUploads++;
  }

  prepare(
    device: GPUDevice,
    bracket: ResolvedRegionalBracket | null,
    options: {
      readonly requestCoverage: boolean;
      readonly requestCondensate: boolean;
      readonly requestFormation: boolean;
      readonly cloudTopRelief: number;
    },
  ): PreparedCloudRegionalState {
    this._ensurePersistentFallbacks(device);
    if (this._destroyed || !bracket) {
      return {
        coverageActive: false,
        condensateActive: false,
        formationActive: false,
        anyActive: false,
        arrayView: this._arrayFallbackView!,
        condensateView: this._condensateFallbackView!,
        uniformBuffer: this._uniformBuffer!,
        uniformByteSize: CLOUD_CONDENSATE_UNIFORM_BYTES,
        temporalAlpha: 0.0,
      };
    }

    const hasCov =
      options.requestCoverage &&
      Boolean(bracket.epoch0.coverage || bracket.epoch1.coverage);
    const hasForm =
      options.requestFormation &&
      Boolean(bracket.epoch0.formation || bracket.epoch1.formation);
    const activeCond = bracket.epoch0.condensate ?? bracket.epoch1.condensate;
    const hasCond = options.requestCondensate && Boolean(activeCond);

    if (hasCov || hasForm) {
      if (
        !this._arrayView ||
        this._bracketKey0 !== bracket.bracketKey0 ||
        this._bracketKey1 !== bracket.bracketKey1
      ) {
        this._uploadArrayBracket(device, bracket);
      }
    }

    if (hasCond && activeCond) {
      const condEpoch = bracket.epoch0.condensate
        ? bracket.bracketKey0
        : bracket.bracketKey1;
      if (!this._condensateView || this._condEpochId !== condEpoch) {
        this._uploadCondensate(device, condEpoch, activeCond);
      }
    }

    const anyActive = hasCov || hasCond || hasForm;
    if (anyActive) {
      packCloudCondensateFrameUniform(
        this._uniformData,
        bracket,
        Math.max(1, this._atlasW),
        Math.max(1, this._atlasH),
        options.cloudTopRelief,
      );
      device.queue.writeBuffer(
        this._uniformBuffer!,
        0,
        this._uniformData as Float32Array<ArrayBuffer>,
      );
      this.uniformUploads++;
      this.lastTemporalAlpha = bracket.temporalAlpha;
    }

    return {
      coverageActive: hasCov,
      condensateActive: hasCond,
      formationActive: hasForm,
      anyActive,
      arrayView:
        (hasCov || hasForm) && this._arrayView
          ? this._arrayView
          : this._arrayFallbackView!,
      condensateView:
        hasCond && this._condensateView
          ? this._condensateView
          : this._condensateFallbackView!,
      uniformBuffer: this._uniformBuffer!,
      uniformByteSize: CLOUD_CONDENSATE_UNIFORM_BYTES,
      temporalAlpha: bracket.temporalAlpha,
    };
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    destroyCloudGpuResource(
      this._context,
      this._uniformBuffer,
      "Cloud regional condensate uniform buffer",
    );
    destroyCloudGpuResource(
      this._context,
      this._arrayTexture,
      "Cloud regional weather array",
    );
    destroyCloudGpuResource(
      this._context,
      this._condensateTexture,
      "Cloud regional condensate 3D",
    );
    destroyCloudGpuResource(
      this._context,
      this._arrayFallbackTexture,
      "Cloud regional array fallback",
    );
    destroyCloudGpuResource(
      this._context,
      this._condensateFallbackTexture,
      "Cloud regional condensate fallback",
    );
    if (this._arrayTexture) {
      this.destroyedTextureCount++;
    }
    if (this._condensateTexture) {
      this.destroyedTextureCount++;
    }
    this._uniformBuffer = null;
    this._arrayTexture = null;
    this._arrayView = null;
    this._condensateTexture = null;
    this._condensateView = null;
    this._arrayFallbackTexture = null;
    this._arrayFallbackView = null;
    this._condensateFallbackTexture = null;
    this._condensateFallbackView = null;
  }
}

export interface RegionalCloudConfigLike {
  readonly cloudLayerBottom?: number;
  readonly cloudLayerTop?: number;
  readonly cloudRegionalCoverage?: boolean;
  readonly cloudRegionalCondensate?: boolean;
  readonly cloudRegionalFormationGuide?: boolean;
  readonly cloudFormationTopRelief?: number;
  readonly cloudWeatherTimeBracket?: boolean;
}

/**
 * Adapts a dated {@link RegionalCoverageTile} (`WeatherRegionalCoverage`) into
 * a single-epoch {@link ResolvedRegionalBracket} for binding-29 regional cloud
 * resources when a provider exposes dated tiles without a live bracket.
 */
export function adaptRegionalCoverageToBracket(
  tile: RegionalCoverageTile | null | undefined,
): ResolvedRegionalBracket | null {
  if (!tile || !(tile.width > 0) || !(tile.height > 0) || !tile.bytes) {
    return null;
  }
  const pixelCount = tile.width * tile.height;
  const stride = tile.bytes.byteLength >= pixelCount * 4 ? 4 : 2;
  if (tile.bytes.byteLength < pixelCount * stride) {
    return null;
  }
  const coverage = new Float32Array(pixelCount);
  const validity = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const base = i * stride;
    const obsArea = tile.bytes[base + 1] / 255.0;
    const infArea = stride === 4 ? tile.bytes[base + 3] / 255.0 : 0.0;
    const obsMass = tile.bytes[base] / 255.0;
    const infMass = stride === 4 ? tile.bytes[base + 2] / 255.0 : 0.0;
    coverage[i] = Math.min(1.0, obsMass + infMass);
    validity[i] = Math.min(1.0, obsArea + infArea);
  }
  const slice: RegionalWeatherCoverageSlice = {
    bounds: tile.bounds,
    width: tile.width,
    height: tile.height,
    timeMs: tile.timeMs,
    coverage,
    validity,
  };
  const epoch: RegionalEpochRecord = {
    epochId: Math.trunc(tile.timeMs),
    timeMs: tile.timeMs,
    availableFromMs: tile.timeMs,
    expiresMs: tile.timeMs,
    coverage: slice,
  };
  return {
    epoch0: epoch,
    epoch1: epoch,
    temporalAlpha: 0.0,
    bracketKey0: epoch.epochId,
    bracketKey1: epoch.epochId,
  };
}

export function prepareCloudRegionalFrame(
  context: CesiumGraphicsContext,
  device: GPUDevice,
  cache: {
    regionalResources?: CloudRegionalResources | null;
    regionalCoverageActive?: boolean;
    regionalCondensateActive?: boolean;
    regionalFormationGuideActive?: boolean;
    orthographicFrustumActive?: boolean;
    regionalPrepared?: PreparedCloudRegionalState | null;
  },
  config: RegionalCloudConfigLike,
  weatherProvider: unknown,
): void {
  const reqCov = config.cloudRegionalCoverage === true;
  const reqCond = config.cloudRegionalCondensate === true;
  const reqForm = config.cloudRegionalFormationGuide === true;
  const orthoActive = cache.orthographicFrustumActive === true;
  if (!reqCov && !reqCond && !reqForm && !orthoActive) {
    cache.regionalCoverageActive = false;
    cache.regionalCondensateActive = false;
    cache.regionalFormationGuideActive = false;
    cache.regionalPrepared = null;
    return;
  }
  const provider = weatherProvider as
    | {
        getRegionalBracket?: (
          enableInterpolation?: boolean,
        ) => ResolvedRegionalBracket | null;
        getRegionalCoverage?: (
          parent: unknown,
          demand: {
            longitude: number;
            latitude: number;
            metersPerPixel: number;
          } | null,
          consumer?: object,
        ) => RegionalCoverageTile | null;
        _snapshot?: unknown;
      }
    | undefined;
  let bracket =
    provider?.getRegionalBracket?.(config.cloudWeatherTimeBracket !== false) ??
    null;
  cache.regionalResources ??= new CloudRegionalResources(device, context);
  const usState = context.uniformState as
    | {
        readonly inverseProjection?: ArrayLike<number>;
        readonly projection?: ArrayLike<number>;
        readonly inverseView?: ArrayLike<number>;
        readonly cameraPosition?: {
          readonly x: number;
          readonly y: number;
          readonly z: number;
        };
      }
    | undefined;
  if (
    (usState?.inverseProjection || usState?.projection) &&
    usState?.inverseView &&
    usState?.cameraPosition
  ) {
    scratchFootprintInvProj.fill(0.0);
    resolveCloudInverseProjection(usState, scratchFootprintInvProj, true);
    const midAlt =
      0.5 *
      ((config.cloudLayerBottom ?? 1500.0) + (config.cloudLayerTop ?? 4000.0));
    cache.regionalResources.lastShellFootprint = computeRegionalShellFootprint(
      scratchFootprintInvProj,
      usState.inverseView,
      usState.cameraPosition,
      midAlt,
      context.drawingBufferWidth || 1280,
    );
  }
  if (!bracket && provider?.getRegionalCoverage) {
    const footprint = cache.regionalResources.lastShellFootprint;
    const datedTile = provider.getRegionalCoverage(
      provider._snapshot,
      footprint
        ? {
            longitude: footprint.centerLonRad,
            latitude: footprint.centerLatRad,
            metersPerPixel: footprint.metersPerPixel,
          }
        : null,
      context,
    );
    bracket = adaptRegionalCoverageToBracket(datedTile);
  }
  const prepared = cache.regionalResources.prepare(device, bracket, {
    requestCoverage: reqCov,
    requestCondensate: reqCond,
    requestFormation: reqForm,
    cloudTopRelief: config.cloudFormationTopRelief ?? 0.0,
  });
  cache.regionalCoverageActive = prepared.coverageActive;
  cache.regionalCondensateActive = prepared.condensateActive;
  cache.regionalFormationGuideActive = prepared.formationActive;
  cache.regionalPrepared = orthoActive
    ? { ...prepared, anyActive: true }
    : prepared;
}
