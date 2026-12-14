/// <reference types="@webgpu/types" />
import {
  Cartesian3,
  Ellipsoid,
  type JulianDate,
  Math as CesiumMath,
} from "@cesium/core";
import HarmonicTideModel from "../../Core/HarmonicTideModel.js";
import TideModel from "../../Core/TideModel.js";
import {
  retireWaterMaskTexture,
  type WaterMaskTextureHost,
} from "./WebGPUGlobeSurfaceWaterMasks.js";
import {
  TOROIDAL_CLIPMAP_UNIFORM_BYTES,
  TOROIDAL_CLIPMAP_UNIFORM_FLOATS,
} from "./WebGPUGlobeSurfaceTypes.js";
import {
  WebGPUWaterClipmapBaker,
  type ToroidalClipmapGpuBakeJob,
} from "./WebGPUWaterClipmapCompute.js";
import { gpuData } from "./webgpuTypeHelpers.js";

/** Minimal runtime surface of `Scene/ToroidalHydroClipmap`. */
export interface GlobeToroidalClipmapSource {
  readonly isActive: boolean;
  readonly ringCount: number;
  readonly ringSizeTexels: number;
  readonly anyRingReady: boolean;
  _gpuUploadActive?: boolean;
  drainGpuBakeJobs?(maxJobs?: number): ReadonlyArray<ToroidalClipmapGpuBakeJob>;
  drainPendingUploads(maxUploads?: number): ReadonlyArray<{
    ringIndex: number;
    dstX: number;
    dstY: number;
    width: number;
    height: number;
    hydroRgba: Uint8Array;
    bathyRgba: Uint8Array;
  }>;
  packUniformFloats(outFloats?: Float32Array, offset?: number): Float32Array;
}

/** Host state owned by `WebGPUGlobeSurfaceRenderer` for the toroidal clipmap. */
export interface ToroidalClipmapRendererHost extends WaterMaskTextureHost {
  _toroidalBindGroupLayout2: GPUBindGroupLayout | null;
  _waterMaskSampler: GPUSampler | null;
  _toroidalClipmapSampler?: GPUSampler | null;
  _toroidalClipmapBaker?: WebGPUWaterClipmapBaker | null;
  _toroidalClipmapTexture: GPUTexture | null;
  _toroidalClipmapView: GPUTextureView | null;
  _toroidalClipmapRingSize: number;
  _toroidalClipmapLayerCount: number;
}

/** Group-2 material/shadow/vector/clipping/hydro-flow resources (`bindings 4..11, 13, 14`). */
export interface ToroidalMaterialGroup2Resources {
  materialBuffer: GPUBuffer;
  materialImageView: GPUTextureView;
  materialImageSampler: GPUSampler;
  materialHeightsView: GPUTextureView;
  materialHeightsSampler: GPUSampler;
  cloudShadowView: GPUTextureView;
  cloudShadowSampler: GPUSampler;
  vectorBuffer: GPUBuffer;
  clippingBuffer: GPUBuffer;
  hydroFlowBuffer: GPUBuffer;
}

const _cornerPositionScratch = new Cartesian3();

/**
 * Ensures the `rgba8unorm` `2d-array` texture (`ringCount * 2` layers:
 * even = hydrography SDF/class/flow/optics, odd = 16-bit bathymetry/slope/hazard)
 * is allocated on `host._device`.
 */
export function ensureToroidalClipmapTexture(
  host: ToroidalClipmapRendererHost,
  ringSizeTexels: number = 1024,
  ringCount: number = 5,
): GPUTextureView | null {
  const device = host._device;
  if (!device) {
    return null;
  }
  const safeRingSize = Math.max(16, ringSizeTexels | 0);
  const safeLayerCount = Math.max(2, (ringCount | 0) * 2);

  if (
    host._toroidalClipmapTexture &&
    host._toroidalClipmapView &&
    host._toroidalClipmapRingSize === safeRingSize &&
    host._toroidalClipmapLayerCount === safeLayerCount
  ) {
    return host._toroidalClipmapView;
  }

  if (host._toroidalClipmapTexture) {
    retireWaterMaskTexture(host, host._toroidalClipmapTexture, false);
    host._toroidalClipmapTexture = null;
    host._toroidalClipmapView = null;
  }

  const texture = device.createTexture({
    label: `Globe toroidal hydro clipmap (${safeRingSize}x${safeRingSize}x${safeLayerCount})`,
    size: {
      width: safeRingSize,
      height: safeRingSize,
      depthOrArrayLayers: safeLayerCount,
    },
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const view = texture.createView({
    label: "Globe toroidal hydro clipmap array view",
    dimension: "2d-array",
    baseArrayLayer: 0,
    arrayLayerCount: safeLayerCount,
  });

  host._toroidalClipmapTexture = texture;
  host._toroidalClipmapView = view;
  host._toroidalClipmapRingSize = safeRingSize;
  host._toroidalClipmapLayerCount = safeLayerCount;
  return view;
}

/** Retires the toroidal clipmap texture via `retireWaterMaskTexture`. */
export function releaseToroidalClipmapTexture(
  host: ToroidalClipmapRendererHost,
  immediate: boolean,
): void {
  if (host._toroidalClipmapBaker) {
    host._toroidalClipmapBaker.destroy();
    host._toroidalClipmapBaker = null;
  }
  if (host._toroidalClipmapTexture) {
    retireWaterMaskTexture(host, host._toroidalClipmapTexture, immediate);
  }
  host._toroidalClipmapTexture = null;
  host._toroidalClipmapView = null;
  host._toroidalClipmapRingSize = 0;
  host._toroidalClipmapLayerCount = 0;
}

/**
 * Drains up to `maxUploads` completed toroidal L-strip uploads onto the GPU
 * clipmap texture array (`2 * ringIndex` = hydrography, `2 * ringIndex + 1` = bathymetry),
 * executing eligible full-ring and strip occupancy/depth bakes directly on GPU
 * via `WebGPUWaterClipmapBaker` (`WaterClipmapBake.wgsl`).
 */
export function uploadToroidalClipmapStrips(
  host: ToroidalClipmapRendererHost,
  clipmap: GlobeToroidalClipmapSource,
  maxUploads: number = 8,
): number {
  const device = host._device;
  if (!device) {
    return 0;
  }
  clipmap._gpuUploadActive = true;
  const view = ensureToroidalClipmapTexture(
    host,
    clipmap.ringSizeTexels,
    clipmap.ringCount,
  );
  const texture = host._toroidalClipmapTexture;
  if (!view || !texture) {
    return 0;
  }

  let count = 0;
  if (
    typeof clipmap.drainGpuBakeJobs === "function" &&
    typeof device.createComputePipeline === "function"
  ) {
    const gpuJobs = clipmap.drainGpuBakeJobs(maxUploads);
    if (gpuJobs.length > 0) {
      if (!host._toroidalClipmapBaker) {
        host._toroidalClipmapBaker = new WebGPUWaterClipmapBaker(device);
      }
      for (let i = 0; i < gpuJobs.length; i++) {
        const job = gpuJobs[i];
        if (job.bathyLayer >= host._toroidalClipmapLayerCount) {
          continue;
        }
        if (host._toroidalClipmapBaker.bakeJobIntoClipmap(texture, job)) {
          count++;
        }
      }
    }
  }

  const remainingBudget = Math.max(0, maxUploads - count);
  if (remainingBudget <= 0) {
    return count;
  }
  const uploads = clipmap.drainPendingUploads(remainingBudget);
  for (let i = 0; i < uploads.length; i++) {
    const strip = uploads[i];
    if (strip.width <= 0 || strip.height <= 0) {
      continue;
    }
    const hydroLayer = strip.ringIndex * 2;
    const bathyLayer = hydroLayer + 1;
    if (bathyLayer >= host._toroidalClipmapLayerCount) {
      continue;
    }
    const bytesPerRow = strip.width * 4;
    const extent: GPUExtent3DStrict = {
      width: strip.width,
      height: strip.height,
      depthOrArrayLayers: 1,
    };
    device.queue.writeTexture(
      {
        texture,
        mipLevel: 0,
        origin: { x: strip.dstX, y: strip.dstY, z: hydroLayer },
      },
      gpuData(strip.hydroRgba),
      { offset: 0, bytesPerRow, rowsPerImage: strip.height },
      extent,
    );
    device.queue.writeTexture(
      {
        texture,
        mipLevel: 0,
        origin: { x: strip.dstX, y: strip.dstY, z: bathyLayer },
      },
      gpuData(strip.bathyRgba),
      { offset: 0, bytesPerRow, rowsPerImage: strip.height },
      extent,
    );
    count++;
  }
  return count;
}

interface TideAtlasLike {
  createStation: () => { valid?: boolean };
  sampleInto: (lonDeg: number, latDeg: number, station: unknown) => void;
}

interface HarmonicPredictResultLike {
  valid?: boolean;
  heightM?: number;
}

const _harmonicResultScratch =
  HarmonicTideModel.createResult() as HarmonicPredictResultLike;
let _cachedTideAtlas: TideAtlasLike | null = null;
let _cachedTideStation: { valid?: boolean } | null = null;

function evaluateCornerTideMeters(
  lonRad: number,
  latRad: number,
  tileProvider: CesiumGlobeTileProvider | undefined,
  time: JulianDate,
  ellipsoid: Ellipsoid,
): number {
  if (typeof tileProvider?.oceanTideModel?.evaluateHeight === "function") {
    const h = tileProvider.oceanTideModel.evaluateHeight(time, lonRad, latRad);
    if (Number.isFinite(h)) {
      return h;
    }
  }
  const rawAtlas = tileProvider?.oceanTideAtlas as TideAtlasLike | undefined;
  if (
    rawAtlas &&
    typeof rawAtlas.createStation === "function" &&
    typeof rawAtlas.sampleInto === "function"
  ) {
    if (_cachedTideAtlas !== rawAtlas || !_cachedTideStation) {
      _cachedTideAtlas = rawAtlas;
      _cachedTideStation = rawAtlas.createStation();
    }
    rawAtlas.sampleInto(
      CesiumMath.toDegrees(lonRad),
      CesiumMath.toDegrees(latRad),
      _cachedTideStation,
    );
    if (_cachedTideStation.valid === true) {
      const pred = HarmonicTideModel.predict(
        time,
        _cachedTideStation,
        _harmonicResultScratch,
      ) as HarmonicPredictResultLike;
      if (
        pred.valid === true &&
        typeof pred.heightM === "number" &&
        Number.isFinite(pred.heightM)
      ) {
        return pred.heightM;
      }
    }
  }
  Cartesian3.fromRadians(
    lonRad,
    latRad,
    0.0,
    ellipsoid,
    _cornerPositionScratch,
  );
  if (typeof tileProvider?.oceanTideCallback === "function") {
    const custom = tileProvider.oceanTideCallback(_cornerPositionScratch, time);
    if (Number.isFinite(custom)) {
      return custom;
    }
  }
  const eq = TideModel.equilibriumHeight(time, _cornerPositionScratch);
  return Number.isFinite(eq) ? eq : 0.0;
}

/**
 * Packs the 48-float (`192`-byte) `GlobeToroidalClipmapUniforms` block for one
 * terrain tile: 5 ring descriptors (`0..39`), per-corner harmonic/equilibrium
 * tide heights `(sw, se, nw, ne)` (`40..43`), and `clipmapControl` (`44..47`,
 * with `.w = vertexCountWithoutSkirts` so skirt vertices clamp vertical tide
 * displacement to zero without touching `TileUniforms`).
 */
export function packToroidalClipmapUniformFloats(
  outFloats: Float32Array,
  clipmap: GlobeToroidalClipmapSource,
  tileRectangle: CesiumRectangle | undefined,
  vertexCountWithoutSkirts: number,
  tileProvider: CesiumGlobeTileProvider | undefined,
  frameState: CesiumFrameState | undefined,
): Float32Array {
  if (outFloats.length < TOROIDAL_CLIPMAP_UNIFORM_FLOATS) {
    throw new RangeError(
      `GlobeToroidalClipmapUniforms requires ${TOROIDAL_CLIPMAP_UNIFORM_FLOATS} floats.`,
    );
  }
  clipmap.packUniformFloats(outFloats, 0);
  if (clipmap.anyRingReady) {
    outFloats[44] = tileProvider?.showWaterEffect === true ? 1.0 : 0.5;
  } else {
    outFloats[44] = 0.0;
  }

  const tidesEnabled =
    tileProvider?.oceanTideEnabled === true &&
    tileRectangle !== undefined &&
    frameState?.time !== undefined;
  if (tidesEnabled && tileRectangle && frameState?.time) {
    const scale =
      typeof tileProvider?.oceanTideExaggeration === "number" &&
      Number.isFinite(tileProvider.oceanTideExaggeration)
        ? tileProvider.oceanTideExaggeration
        : 1.0;
    const proj = frameState.mapProjection as
      { ellipsoid?: Ellipsoid } | undefined;
    const ellipsoid = proj?.ellipsoid ?? Ellipsoid.WGS84;
    const t = frameState.time as JulianDate;
    const evalCorner = (lon: number, lat: number): number =>
      evaluateCornerTideMeters(lon, lat, tileProvider, t, ellipsoid) * scale;
    outFloats[40] = evalCorner(tileRectangle.west, tileRectangle.south);
    outFloats[41] = evalCorner(tileRectangle.east, tileRectangle.south);
    outFloats[42] = evalCorner(tileRectangle.west, tileRectangle.north);
    outFloats[43] = evalCorner(tileRectangle.east, tileRectangle.north);
    outFloats[45] = 1.0;
  } else {
    outFloats.fill(0.0, 40, 44);
    outFloats[45] = 0.0;
  }

  outFloats[47] =
    Number.isFinite(vertexCountWithoutSkirts) && vertexCountWithoutSkirts > 0
      ? vertexCountWithoutSkirts
      : 0.0;
  return outFloats;
}

/**
 * Creates the 11-entry `@group(2)` bind group for a tile drawn under
 * `ShaderDefineExt.WATER_TOROIDAL_CLIPMAP`.
 */
export function createToroidalGroup2BindGroup(
  host: ToroidalClipmapRendererHost,
  toroidalUniformSlice: { buffer: GPUBuffer; offset: number },
  resources: ToroidalMaterialGroup2Resources,
): GPUBindGroup | null {
  const device = host._device;
  const layout = host._toroidalBindGroupLayout2;
  const clipmapView =
    host._toroidalClipmapView ?? ensureToroidalClipmapTexture(host);
  if (!device || !layout || !clipmapView) {
    return null;
  }
  if (
    !host._toroidalClipmapSampler &&
    typeof device.createSampler === "function"
  ) {
    host._toroidalClipmapSampler = device.createSampler({
      label: "Globe toroidal clipmap repeat sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
    });
  }
  const sampler = host._toroidalClipmapSampler ?? host._waterMaskSampler;
  if (!sampler) {
    return null;
  }
  return device.createBindGroup({
    label: "Globe toroidal hydro clipmap + material bind group",
    layout,
    entries: [
      { binding: 0, resource: clipmapView },
      { binding: 1, resource: sampler },
      { binding: 4, resource: { buffer: resources.materialBuffer } },
      { binding: 5, resource: resources.materialImageView },
      { binding: 6, resource: resources.materialImageSampler },
      { binding: 7, resource: resources.materialHeightsView },
      { binding: 8, resource: resources.materialHeightsSampler },
      { binding: 9, resource: resources.cloudShadowView },
      { binding: 10, resource: resources.cloudShadowSampler },
      { binding: 11, resource: { buffer: resources.vectorBuffer } },
      {
        binding: 12,
        resource: {
          buffer: toroidalUniformSlice.buffer,
          offset: toroidalUniformSlice.offset,
          size: TOROIDAL_CLIPMAP_UNIFORM_BYTES,
        },
      },
      { binding: 13, resource: { buffer: resources.clippingBuffer } },
      { binding: 14, resource: { buffer: resources.hydroFlowBuffer } },
    ],
  });
}
