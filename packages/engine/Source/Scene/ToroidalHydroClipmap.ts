/**
 * Five-ring 1024x1024 geodetic toroidal hydrography and bathymetry clipmap manager.
 * @module Scene/ToroidalHydroClipmap
 */
import TaskProcessor from "../Core/TaskProcessor.js";
import {
  rasterizeWaterMaskTile,
  type RasterizeBathymetryInput,
  type RasterizePolygonInput,
  type RasterizeRiverInput,
  type RasterizeWaterMaskTileParams,
  type RasterizeWaterMaskTileResult,
} from "../Core/rasterizeWaterMaskTileKernel.ts";
import type {
  CreditDisplayFrameStateLike,
  PMTilesHydroArchive,
} from "./PMTilesHydroArchive.js";
import type {
  PMTilesWaterAndBathymetryProvider,
  WaterClassificationProvider,
} from "./WaterClassificationProvider.js";
import resolveWasmGlueUrl from "./resolveWasmGlueUrl.js";
import {
  appendToroidalWaterRegionPolygons,
  resampleHydroSquare,
} from "./ToroidalHydroHelpers.ts";
import WasmHydroBridge from "./WasmHydroBridge.ts";
import {
  computeToroidalDirtyWorldStrips,
  positiveMod,
  resolveHydroClipmapPresetOptions,
  splitWorldStripIntoToroidalSubRects,
  type HydroClipmapQualityPresetValue,
  type PendingWorldStrip,
  type PhysicalSubRect,
  wrapClipmapLongitudeDelta,
} from "./ToroidalHydroClipmapGeometry.ts";

export const HYDRO_CLIPMAP_RING_COUNT = 5;
export const HYDRO_CLIPMAP_RING_TEXELS = 1024;
export const HYDRO_CLIPMAP_MAX_GPU_BAKE_TEXELS = 1024;
export const HYDRO_CLIPMAP_LAYER_COUNT = HYDRO_CLIPMAP_RING_COUNT * 2;
export const HYDRO_CLIPMAP_UNIFORM_FLOATS = HYDRO_CLIPMAP_RING_COUNT * 8;

export {
  computeToroidalDirtyWorldStrips,
  HYDRO_CLIPMAP_DEFAULT_RING_TEXEL_METERS,
  HYDRO_CLIPMAP_MEDIUM_RING_TEXELS,
  HydroClipmapQualityPreset,
  positiveMod,
  resolveHydroClipmapPresetOptions,
  splitWorldStripIntoToroidalSubRects,
  wrapClipmapLongitudeDelta,
} from "./ToroidalHydroClipmapGeometry.ts";
export type { HydroClipmapQualityPresetValue } from "./ToroidalHydroClipmapGeometry.ts";

const HALF_PI = Math.PI * 0.5;
const WGS84_R = 6378137.0;

export type HydroGeographicRect = Record<
  "west" | "south" | "east" | "north",
  number
>;
export type HydroPolygonFeature = RasterizePolygonInput & {
  rectangle?: HydroGeographicRect;
};
export type HydroRiverFeature = RasterizeRiverInput;
export type HydroBathymetryPatch = RasterizeBathymetryInput &
  Partial<HydroGeographicRect>;
export interface HydroFeatureSourceInput {
  oceanDefault?: boolean;
  defaultWaterTypeCode?: number;
  defaultOpticalClass?: number;
  defaultDepthMeters?: number;
  sdfRadiusTexels?: number;
  polygons?: HydroPolygonFeature[];
  rivers?: HydroRiverFeature[];
  bathymetry?: HydroBathymetryPatch;
}
export type HydroFeatureProvider = (
  rect: HydroGeographicRect,
  ringIndex: number,
) => HydroFeatureSourceInput | null | undefined;
export interface WaterRegionOverrideLike extends HydroGeographicRect {
  id?: string;
  waterType?: string;
  jerlovType?: number;
  maxDepthMeters?: number;
  invert?: boolean;
}
export interface WaterRegionCollectionLike {
  readonly version?: number;
  readonly _regions?: readonly WaterRegionOverrideLike[];
}
export type ToroidalClipmapSubRectUpload = HydroGeographicRect &
  Record<
    | "ringIndex"
    | "hydroLayer"
    | "bathyLayer"
    | "dstX"
    | "dstY"
    | "width"
    | "height"
    | "worldX"
    | "worldY",
    number
  > & {
    isFullRing: boolean;
    hydroRgba: Uint8Array;
    bathyRgba: Uint8Array;
  };
export interface ToroidalClipmapUploadSink {
  uploadToroidalClipmapStrip(upload: ToroidalClipmapSubRectUpload): void;
}
export type ToroidalClipmapRingState = Record<
  | "ringIndex"
  | "texelSizeRadLon"
  | "texelSizeRadLat"
  | "spanLonRad"
  | "spanLatRad"
  | "originWorldX"
  | "originWorldY"
  | "centerLonRad"
  | "centerLatRad"
  | "toroidalOffsetU"
  | "toroidalOffsetV",
  number
> & { initialized: boolean };
export type ToroidalClipmapStats = Record<
  | "ringSizeTexels"
  | "ringCount"
  | "totalStripUploads"
  | "fullRingUploads"
  | "partialStripUploads"
  | "pendingSubRects"
  | "inflightWorkerTasks"
  | "texelsUploaded",
  number
>;
export interface ToroidalHydroClipmapOptions {
  ringSizeTexels?: number;
  ringCount?: number;
  baseTexelMeters?: number;
  ringScaleFactor?: number;
  ringTexelMeters?: readonly number[];
  qualityPreset?: HydroClipmapQualityPresetValue | string;
  maxStripUploadsPerFrame?: number;
  useWorker?: boolean;
  gpuComputeBake?: boolean;
  /** When true, clipmap feeds `OceanSurface.wgsl` without enabling `WATER_TOROIDAL_CLIPMAP` on `GlobeTerrain.wgsl`. */
  oceanOnly?: boolean;
  archive?: PMTilesHydroArchive | null;
  pmtilesProvider?: PMTilesWaterAndBathymetryProvider | null;
  classificationProvider?: WaterClassificationProvider | null;
  waterRegions?: WaterRegionCollectionLike | null;
  featureProvider?: HydroFeatureProvider;
  rasterizeFn?: typeof rasterizeWaterMaskTile;
}
export interface ToroidalClipmapGpuBakeJob {
  ringIndex: number;
  hydroLayer: number;
  bathyLayer: number;
  dstX: number;
  dstY: number;
  width: number;
  height: number;
  params: RasterizeWaterMaskTileParams;
}
export function shouldSkipToroidalTileInvalidation(
  _frameState: unknown,
  clipmap:
    { isActive?: boolean; _gpuUploadActive?: boolean } | null | undefined,
): boolean {
  return clipmap?._gpuUploadActive === true && Boolean(clipmap?.isActive);
}

export class ToroidalHydroClipmap {
  readonly ringSizeTexels: number;
  readonly ringCount: number;
  maxStripUploadsPerFrame: number;
  gpuComputeBake: boolean;
  oceanOnly: boolean;
  _gpuUploadActive = false;
  private readonly _gpuBakeOpt: boolean | undefined;
  private _archive: PMTilesHydroArchive | null;
  private _pmtiles: PMTilesWaterAndBathymetryProvider | null;
  private _classifier: WaterClassificationProvider | null;
  private _regions: WaterRegionCollectionLike | null;
  private _featureFn: HydroFeatureProvider | undefined;
  private readonly _hasCustomRasterizeFn: boolean;
  private readonly _rasterizeFn: typeof rasterizeWaterMaskTile;
  private readonly _wasmBridge = new WasmHydroBridge();
  private readonly _useWorker: boolean;
  private _taskProc: TaskProcessor | null = null;
  private _regionsVer = -1;
  private _lastProviderReady = false;
  private _lastProviderEpoch = 0;
  private _ringGeneration = 0;
  private _lastProviderRef: WaterClassificationProvider | null = null;
  private readonly _rings: ToroidalClipmapRingState[] = [];
  private readonly _pending: Array<PhysicalSubRect & { ringIndex: number }> =
    [];
  private readonly _readyUploads: ToroidalClipmapSubRectUpload[] = [];
  private readonly _internalSink: ToroidalClipmapUploadSink;
  private _uploads = 0;
  private _fullUploads = 0;
  private _partUploads = 0;
  private _inflight = 0;
  private _texels = 0;
  private _destroyed = false;

  constructor(opt: ToroidalHydroClipmapOptions = {}) {
    const presetCfg =
      opt.qualityPreset !== undefined
        ? resolveHydroClipmapPresetOptions(opt.qualityPreset)
        : undefined;
    this.ringSizeTexels = Math.max(
      16,
      Math.trunc(
        opt.ringSizeTexels ??
          presetCfg?.ringSizeTexels ??
          HYDRO_CLIPMAP_RING_TEXELS,
      ),
    );
    this.ringCount = Math.max(
      1,
      Math.trunc(opt.ringCount ?? HYDRO_CLIPMAP_RING_COUNT),
    );
    this.maxStripUploadsPerFrame = Math.max(
      1,
      Math.trunc(opt.maxStripUploadsPerFrame ?? 12),
    );
    this._useWorker = opt.useWorker === true;
    this._gpuBakeOpt = opt.gpuComputeBake;
    this.gpuComputeBake = opt.gpuComputeBake === true;
    this.oceanOnly = opt.oceanOnly === true;
    this._archive = opt.archive ?? opt.pmtilesProvider?.archive ?? null;
    this._pmtiles = null;
    this._bindPmtiles(opt.pmtilesProvider ?? null);
    this._classifier = opt.classificationProvider ?? null;
    this._regions = opt.waterRegions ?? null;
    this._regionsVer = opt.waterRegions?.version ?? -1;
    this._featureFn = opt.featureProvider;
    this._hasCustomRasterizeFn = typeof opt.rasterizeFn === "function";
    this._rasterizeFn = opt.rasterizeFn ?? rasterizeWaterMaskTile;
    if (
      !this._hasCustomRasterizeFn &&
      typeof window !== "undefined" &&
      typeof window.location?.href === "string" &&
      /^https?:/i.test(window.location.href)
    ) {
      void this._wasmBridge.loadWasm();
    }
    this._internalSink = {
      uploadToroidalClipmapStrip: (u) => {
        if (this._readyUploads.length >= this.ringCount * 16) {
          this._readyUploads.shift();
        }
        this._readyUploads.push(u);
      },
    };
    const explicitGeometric =
      opt.baseTexelMeters !== undefined || opt.ringScaleFactor !== undefined;
    const customLadder =
      opt.ringTexelMeters ??
      (!explicitGeometric ? presetCfg?.ringTexelMeters : undefined);
    const baseM = Math.max(
      1.0,
      opt.baseTexelMeters ?? presetCfg?.baseTexelMeters ?? 15.0,
    );
    const scale = Math.max(
      2.0,
      opt.ringScaleFactor ?? presetCfg?.ringScaleFactor ?? 4.0,
    );
    for (let r = 0; r < this.ringCount; r++) {
      const texelM =
        customLadder && r < customLadder.length && customLadder[r] > 0
          ? customLadder[r]
          : baseM * Math.pow(scale, r);
      const step = texelM / WGS84_R;
      const span = step * this.ringSizeTexels;
      this._rings.push({
        ringIndex: r,
        texelSizeRadLon: step,
        texelSizeRadLat: step,
        spanLonRad: span,
        spanLatRad: span,
        initialized: false,
        originWorldX: 0,
        originWorldY: 0,
        centerLonRad: 0,
        centerLatRad: 0,
        toroidalOffsetU: 0,
        toroidalOffsetV: 0,
      });
    }
  }

  get isActive(): boolean {
    return !this._destroyed && this._rings.some((r) => r.initialized);
  }
  get anyRingReady(): boolean {
    return this.isActive && this._uploads > 0;
  }
  get archive(): PMTilesHydroArchive | null {
    return this._archive;
  }
  set archive(v: PMTilesHydroArchive | null) {
    this._archive = v;
  }
  get wasmBridge(): WasmHydroBridge {
    return this._wasmBridge;
  }
  loadWasm(glueUrl?: string): Promise<boolean> {
    return this._wasmBridge.loadWasm(glueUrl);
  }
  private _rasterizeSync(
    params: RasterizeWaterMaskTileParams,
  ): RasterizeWaterMaskTileResult {
    if (!this._hasCustomRasterizeFn && this._wasmBridge.wasmReady === true) {
      return this._wasmBridge.rasterizeTile(params);
    }
    return this._rasterizeFn(params);
  }

  private _bindPmtiles(p: PMTilesWaterAndBathymetryProvider | null): void {
    this._pmtiles?.setOnTileLoaded(undefined);
    this._pmtiles = p;
    p?.setOnTileLoaded((e) => {
      if (!this._destroyed) {
        this.invalidateRectangle(e.rectangle);
      }
    });
  }

  setProviders(p: {
    archive?: PMTilesHydroArchive | null;
    pmtilesProvider?: PMTilesWaterAndBathymetryProvider | null;
    classificationProvider?: WaterClassificationProvider | null;
    waterRegions?: WaterRegionCollectionLike | null;
  }): void {
    if (p.archive !== undefined) {
      this._archive = p.archive;
    }
    if (
      p.pmtilesProvider !== undefined &&
      p.pmtilesProvider !== this._pmtiles
    ) {
      this._bindPmtiles(p.pmtilesProvider);
      if (!this._archive && this._pmtiles?.archive) {
        this._archive = this._pmtiles.archive;
      }
    }
    if (p.classificationProvider !== undefined) {
      this._classifier = p.classificationProvider;
    }
    if (p.waterRegions !== undefined) {
      this._regions = p.waterRegions;
    }
  }

  setFeatureProvider(fn: HydroFeatureProvider | undefined): void {
    this._featureFn = fn;
  }

  getRingState(ringIndex: number): Readonly<ToroidalClipmapRingState> {
    const ring = this._rings[ringIndex];
    if (!ring) {
      throw new RangeError(`Clipmap ring index out of range: ${ringIndex}`);
    }
    return ring;
  }

  getStats(): ToroidalClipmapStats {
    return {
      ringSizeTexels: this.ringSizeTexels,
      ringCount: this.ringCount,
      totalStripUploads: this._uploads,
      fullRingUploads: this._fullUploads,
      partialStripUploads: this._partUploads,
      pendingSubRects: this._pending.length,
      inflightWorkerTasks: this._inflight,
      texelsUploaded: this._texels,
    };
  }

  computeRingUv(rIdx: number, lonRad: number, latRad: number) {
    const r = this.getRingState(rIdx);
    if (!r.initialized) {
      return { u: 0.0, v: 0.0, morphWeight: 1.0, maxAbsCoord: 2.0 };
    }
    const lx =
      wrapClipmapLongitudeDelta(lonRad - r.centerLonRad) / r.spanLonRad;
    const ly = (latRad - r.centerLatRad) / r.spanLatRad;
    const maxAbsCoord = Math.max(Math.abs(lx), Math.abs(ly));
    const t = Math.min(1.0, Math.max(0.0, (maxAbsCoord - 0.36) / 0.12));
    const fr = (x: number): number => x - Math.floor(x);
    return {
      u: fr(lx + 0.5 + r.toroidalOffsetU),
      v: fr(ly + 0.5 + r.toroidalOffsetV),
      morphWeight: t * t * (3.0 - 2.0 * t),
      maxAbsCoord,
    };
  }

  packRingUniforms(target?: Float32Array, offset = 0): Float32Array {
    const need = offset + this.ringCount * 8;
    const out =
      target && target.length >= need ? target : new Float32Array(need);
    for (let i = 0; i < this.ringCount; i++) {
      const r = this._rings[i];
      const b = offset + i * 8;
      out[b] = r.centerLonRad;
      out[b + 1] = r.centerLatRad;
      out[b + 2] = r.initialized ? 1.0 / r.spanLonRad : 0.0;
      out[b + 3] = r.initialized ? 1.0 / r.spanLatRad : 0.0;
      out[b + 4] = r.toroidalOffsetU;
      out[b + 5] = r.toroidalOffsetV;
      out[b + 6] = r.texelSizeRadLon;
      out[b + 7] = r.texelSizeRadLat;
    }
    return out;
  }

  packUniformFloats(
    outFloats = new Float32Array(48),
    offset = 0,
  ): Float32Array {
    this.packRingUniforms(outFloats, offset);
    outFloats.fill(0.0, offset + 40, offset + 48);
    outFloats[offset + 44] = this.anyRingReady ? 1.0 : 0.0;
    outFloats[offset + 46] = this.ringCount;
    return outFloats;
  }

  private _enqueue(s: PendingWorldStrip): void {
    const subs = splitWorldStripIntoToroidalSubRects(
      s.worldX,
      s.worldY,
      s.width,
      s.height,
      this.ringSizeTexels,
      s.isFullRing,
    );
    for (const sub of subs) {
      this._pending.push({ ...sub, ringIndex: s.ringIndex });
    }
  }

  syncWaterRegions(): number {
    const ro = this._regions;
    if (!ro || ro.version === undefined || ro.version === this._regionsVer) {
      return 0;
    }
    this._regionsVer = ro.version;
    const list = ro._regions ?? [];
    if (list.length === 0) {
      return this.invalidateRectangle({
        west: -Math.PI,
        south: -HALF_PI,
        east: Math.PI,
        north: HALF_PI,
      });
    }
    let n = 0;
    for (const reg of list) {
      n += this.invalidateRectangle(reg);
    }
    return n;
  }

  updateForCamera(
    lonRad: number,
    latRad: number,
    sink?: ToroidalClipmapUploadSink | null,
    frameState?: CreditDisplayFrameStateLike | null,
  ): number {
    if (this._destroyed) {
      return 0;
    }
    const activeProv = this._pmtiles ?? this._classifier;
    const provReady = Boolean(activeProv?.ready);
    // PMTiles already invalidates individual rectangles on arrival. Other
    // providers can revise a pending mask while the camera is stationary.
    const epoch = this._pmtiles ? 0 : (activeProv?.epoch ?? 0);
    if (
      provReady !== this._lastProviderReady ||
      activeProv !== this._lastProviderRef ||
      (provReady && epoch !== this._lastProviderEpoch)
    ) {
      this._lastProviderReady = provReady;
      this._lastProviderRef = activeProv;
      this._lastProviderEpoch = epoch;
      this.resetAllRings();
    }
    this.syncWaterRegions();
    const halfN = this.ringSizeTexels >>> 1;
    const cLat = Math.min(HALF_PI, Math.max(-HALF_PI, latRad));
    for (let i = 0; i < this.ringCount; i++) {
      const r = this._rings[i];
      const nWx = Math.round(lonRad / r.texelSizeRadLon) - halfN;
      const nWy = Math.round(cLat / r.texelSizeRadLat) - halfN;
      const dirty = computeToroidalDirtyWorldStrips(
        i,
        r.originWorldX,
        r.originWorldY,
        nWx,
        nWy,
        this.ringSizeTexels,
        r.initialized,
      );
      if (!r.initialized || dirty.length > 0) {
        if (dirty.some((s) => s.isFullRing)) {
          for (let k = this._pending.length - 1; k >= 0; k--) {
            if (this._pending[k].ringIndex === i) {
              this._pending.splice(k, 1);
            }
          }
        }
        r.initialized = true;
        r.originWorldX = nWx;
        r.originWorldY = nWy;
        r.centerLonRad = (nWx + halfN) * r.texelSizeRadLon;
        r.centerLatRad = (nWy + halfN) * r.texelSizeRadLat;
        r.toroidalOffsetU =
          positiveMod(nWx, this.ringSizeTexels) / this.ringSizeTexels;
        r.toroidalOffsetV =
          positiveMod(nWy, this.ringSizeTexels) / this.ringSizeTexels;
        for (const s of dirty) {
          this._enqueue(s);
        }
      }
    }
    if (this._gpuBakeOpt === undefined && this._gpuUploadActive === true) {
      this.gpuComputeBake = true;
    }
    const useSink =
      sink === undefined
        ? this.gpuComputeBake
          ? null
          : this._internalSink
        : sink;
    const uploaded = useSink ? this.flushPendingUploads(useSink) : 0;
    this._archive?.addCreditsToFrame(frameState);
    return uploaded;
  }

  drainPendingUploads(
    maxUploads = this.maxStripUploadsPerFrame,
  ): ToroidalClipmapSubRectUpload[] {
    if (this._destroyed) {
      return [];
    }
    const cap = Math.max(1, maxUploads);
    if (this._readyUploads.length < cap && this._pending.length > 0) {
      this.flushPendingUploads(
        this._internalSink,
        cap - this._readyUploads.length,
      );
    }
    return this._readyUploads.splice(0, cap);
  }

  private _subBounds(
    sub: PhysicalSubRect & { ringIndex: number },
  ): HydroGeographicRect {
    const r = this._rings[sub.ringIndex];
    return {
      west: sub.worldX * r.texelSizeRadLon,
      south: sub.worldY * r.texelSizeRadLat,
      east: (sub.worldX + sub.width) * r.texelSizeRadLon,
      north: (sub.worldY + sub.height) * r.texelSizeRadLat,
    };
  }

  private _recordSubStats(sub: PhysicalSubRect): void {
    this._uploads++;
    if (sub.isFullRing) {
      if (sub.completesFullRing) {
        this._fullUploads++;
      }
    } else {
      this._partUploads++;
    }
    this._texels += sub.width * sub.height;
  }

  drainGpuBakeJobs(
    maxJobs = this.maxStripUploadsPerFrame,
  ): ToroidalClipmapGpuBakeJob[] {
    if (this._destroyed || !this.gpuComputeBake || this._pending.length === 0) {
      return [];
    }
    const jobs: ToroidalClipmapGpuBakeJob[] = [];
    const cap = Math.min(Math.max(1, maxJobs), this._pending.length);
    for (let i = 0; i < cap && this._pending.length > 0; i++) {
      const sub = this._pending.shift()!;
      const bounds = this._subBounds(sub);
      const params = this._buildParams(sub, bounds);
      const gpuEligible =
        !this._hasCustomRasterizeFn &&
        !this._useWorker &&
        (params.polygons?.length ?? 0) === 0 &&
        (params.rivers?.length ?? 0) === 0 &&
        sub.width <= HYDRO_CLIPMAP_MAX_GPU_BAKE_TEXELS &&
        sub.height <= HYDRO_CLIPMAP_MAX_GPU_BAKE_TEXELS;
      if (gpuEligible) {
        this._recordSubStats(sub);
        jobs.push({
          ringIndex: sub.ringIndex,
          hydroLayer: sub.ringIndex * 2,
          bathyLayer: sub.ringIndex * 2 + 1,
          dstX: sub.dstX,
          dstY: sub.dstY,
          width: sub.width,
          height: sub.height,
          params,
        });
      } else {
        this._commit(
          this._internalSink,
          sub,
          bounds,
          this._rasterizeSync(params),
        );
      }
    }
    return jobs;
  }

  invalidateRectangle(rect: HydroGeographicRect): number {
    if (this._destroyed) {
      return 0;
    }
    let queued = 0;
    for (let i = 0; i < this.ringCount; i++) {
      const r = this._rings[i];
      if (!r.initialized) {
        continue;
      }
      const rW = r.originWorldX * r.texelSizeRadLon;
      const rS = r.originWorldY * r.texelSizeRadLat;
      const south = Math.max(rS, rect.south);
      const north = Math.min(rS + r.spanLatRad, rect.north);
      if (south >= north) {
        continue;
      }
      const dLonSamples: [number, number][] =
        rect.west <= rect.east
          ? [[rect.west, rect.east]]
          : [
              [rect.west, Math.PI],
              [-Math.PI, rect.east],
            ];
      for (const [segWest, segEast] of dLonSamples) {
        const dLon = 0.5 * (segWest + segEast) - r.centerLonRad;
        const mid = r.centerLonRad + wrapClipmapLongitudeDelta(dLon);
        const half = Math.max(0.0, 0.5 * (segEast - segWest));
        const west = Math.max(rW, mid - half);
        const east = Math.min(rW + r.spanLonRad, mid + half);
        if (west >= east) {
          continue;
        }
        const sz = this.ringSizeTexels;
        const ox = r.originWorldX,
          oy = r.originWorldY;
        const pad = this.oceanOnly ? (i === 0 ? 12 : i === 1 ? 8 : 2) : 0;
        const wx0 = Math.max(ox, Math.floor(west / r.texelSizeRadLon) - pad);
        const wx1 = Math.min(
          ox + sz,
          Math.ceil(east / r.texelSizeRadLon) + pad,
        );
        const wy0 = Math.max(oy, Math.floor(south / r.texelSizeRadLat) - pad);
        const wy1 = Math.min(
          oy + sz,
          Math.ceil(north / r.texelSizeRadLat) + pad,
        );
        if (wx1 > wx0 && wy1 > wy0) {
          const w = wx1 - wx0,
            h = wy1 - wy0;
          this._enqueue({
            ringIndex: i,
            worldX: wx0,
            worldY: wy0,
            width: w,
            height: h,
            isFullRing: w === sz && h === sz,
          });
          queued++;
        }
      }
    }
    return queued;
  }

  private _buildParams(
    sub: PhysicalSubRect & { ringIndex: number },
    bounds: HydroGeographicRect,
  ): RasterizeWaterMaskTileParams {
    const { west: w, south: s, east: e, north: n } = bounds;
    const nr: HydroGeographicRect = {
      west: wrapClipmapLongitudeDelta(w),
      south: Math.max(-HALF_PI, Math.min(HALF_PI, s)),
      east: wrapClipmapLongitudeDelta(e),
      north: Math.max(-HALF_PI, Math.min(HALF_PI, n)),
    };
    if (nr.east < nr.west) {
      nr.west = Math.max(-Math.PI, w);
      nr.east = Math.min(Math.PI, e);
    }
    let baseMask: Uint8Array | undefined;
    let baseRgbaHydro: Uint8Array | undefined;
    const prov = this._pmtiles ?? this._classifier;
    if (prov && prov.ready) {
      const sq = Math.max(16, Math.min(256, Math.max(sub.width, sub.height)));
      // Without a terrain mask the generator owns both wet and dry results.
      // An undefined result means its tile is still pending.
      const aug = prov.generateWaterMask
        ? prov.generateWaterMask(nr, sq)
        : prov.augmentWaterMask(new Uint8Array([0]), nr, sq);
      if (aug && aug.length > 0) {
        const dim = Math.max(1, Math.round(Math.sqrt(aug.length)));
        if (dim * dim === aug.length) {
          const rgba = (aug as Uint8Array & { _rgbaHydroData?: Uint8Array })
            ._rgbaHydroData;
          ({ baseMask, baseRgbaHydro } = resampleHydroSquare(
            aug,
            rgba,
            dim,
            sub.width,
            sub.height,
          ));
        }
      }
    }
    const f = this._featureFn?.(bounds, sub.ringIndex) ?? {};
    const polygons: RasterizePolygonInput[] = [...(f.polygons ?? [])];
    const defDepth = appendToroidalWaterRegionPolygons(
      this._regions,
      nr,
      polygons,
      f.defaultDepthMeters,
    );
    return {
      ...bounds,
      width: sub.width,
      height: sub.height,
      oceanDefault: f.oceanDefault,
      defaultWaterTypeCode: f.defaultWaterTypeCode,
      defaultOpticalClass: f.defaultOpticalClass,
      defaultDepthMeters: defDepth,
      sdfRadiusTexels:
        f.sdfRadiusTexels ??
        (this.oceanOnly
          ? sub.ringIndex <= 1
            ? 12
            : sub.ringIndex === 2
              ? 10
              : 4
          : undefined),
      wetSideCoastEdt: this.oceanOnly === true,
      baseMask,
      baseRgbaHydro,
      polygons,
      rivers: f.rivers,
      bathymetry: f.bathymetry,
    };
  }

  private _commit(
    sink: ToroidalClipmapUploadSink,
    sub: PhysicalSubRect & { ringIndex: number },
    bounds: HydroGeographicRect,
    res: RasterizeWaterMaskTileResult,
  ): void {
    if (this._destroyed) {
      return;
    }
    sink.uploadToroidalClipmapStrip({
      ...sub,
      ...bounds,
      hydroLayer: sub.ringIndex * 2,
      bathyLayer: sub.ringIndex * 2 + 1,
      hydroRgba: new Uint8Array(res.hydroBuffer),
      bathyRgba: new Uint8Array(res.bathyBuffer),
    });
    this._recordSubStats(sub);
  }

  flushPendingUploads(
    sink: ToroidalClipmapUploadSink,
    budget = this.maxStripUploadsPerFrame,
  ): number {
    if (this._destroyed || this._pending.length === 0) {
      return 0;
    }
    const limit = Math.min(Math.max(1, budget), this._pending.length);
    let dispatched = 0;
    for (let i = 0; i < limit; i++) {
      const sub = this._pending.shift()!;
      const bounds = this._subBounds(sub);
      const params = this._buildParams(sub, bounds);
      if (this._useWorker) {
        if (!this._taskProc) {
          this._taskProc = new TaskProcessor("rasterizeWaterMaskTile");
        }
        const glueUrl = resolveWasmGlueUrl();
        const workerParams =
          typeof glueUrl === "string" && glueUrl.length > 0
            ? { ...params, wasmGlueUrl: glueUrl }
            : params;
        const generation = this._ringGeneration;
        const task = this._taskProc.scheduleTask(workerParams);
        if (task) {
          this._inflight++;
          Promise.resolve(task)
            .then((res) => {
              this._inflight = Math.max(0, this._inflight - 1);
              if (
                res &&
                !this._destroyed &&
                generation === this._ringGeneration
              ) {
                this._commit(
                  sink,
                  sub,
                  bounds,
                  res as RasterizeWaterMaskTileResult,
                );
              }
            })
            .catch(() => {
              this._inflight = Math.max(0, this._inflight - 1);
              if (!this._destroyed && generation === this._ringGeneration) {
                this._commit(sink, sub, bounds, this._rasterizeSync(params));
              }
            });
          dispatched++;
          continue;
        }
      }
      this._commit(sink, sub, bounds, this._rasterizeSync(params));
      dispatched++;
    }
    return dispatched;
  }

  resetAllRings(): void {
    this._ringGeneration++;
    this._pending.length = 0;
    this._readyUploads.length = 0;
    for (const r of this._rings) {
      r.initialized = false;
    }
  }

  isDestroyed(): boolean {
    return this._destroyed;
  }

  destroy(): void {
    this._destroyed = true;
    this._gpuUploadActive = false;
    this._pending.length = 0;
    this._readyUploads.length = 0;
    this._pmtiles?.setOnTileLoaded(undefined);
    if (typeof this._wasmBridge?.destroy === "function") {
      this._wasmBridge.destroy();
    }
    if (this._taskProc && !this._taskProc.isDestroyed()) {
      this._taskProc.destroy();
    }
    this._taskProc = null;
  }
}

export default ToroidalHydroClipmap;
