import {
  rasterizeWaterMaskTile,
  type RasterizeWaterMaskTileParams,
  type RasterizeWaterMaskTileResult,
} from "../Core/rasterizeWaterMaskTileKernel.ts";
import { registerPMTilesWasmHilbertBatch } from "../Core/PMTilesHydroCodec.ts";
import TideConstituentGrid from "../Core/TideConstituentGrid.js";
import WasmFeatureDetection from "../Core/WasmFeatureDetection.js";
import resolveWasmGlueUrl from "./resolveWasmGlueUrl.js";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

export interface WasmHydroWorkerParams extends RasterizeWaterMaskTileParams {
  wasmGlueUrl?: string;
}

export interface WasmHydroBridgeOptions {
  pixelThreshold?: number;
  vertexThreshold?: number;
}

export interface WasmHydroStats {
  tilesRasterized: number;
  texelsProcessed: number;
  fallbackCount: number;
  usedWasm: boolean;
}

interface HydroWasmExports {
  memory: WebAssembly.Memory;
  version?: () => number;
  has_simd?: () => boolean;
  alloc_buffer?: (sizeBytes: number) => number;
  free_buffer?: () => void;
  alloc_buffer_slot?: (slot: number, sizeBytes: number) => number;
  free_buffer_slot?: (slot: number) => void;
  edt_2d_sdf: (
    covPtr: number,
    width: number,
    height: number,
    radiusTexels: number,
    outU8Ptr: number,
  ) => number;
  bathymetry_central_diff_slope: (
    depthsPtr: number,
    width: number,
    height: number,
    sxM: number,
    latM: number,
    outBathyPtr: number,
  ) => number;
  rasterize_water_mask_tile: (
    paramsF64Ptr: number,
    paramsU32Ptr: number,
    baseBytesPtr: number,
    polyMetaPtr: number,
    polyRingsPtr: number,
    polyRingsTotal: number,
    polyCoordsPtr: number,
    polyCoordsTotal: number,
    riverMetaPtr: number,
    riverCoordsPtr: number,
    riverCoordsTotal: number,
    bathyDepthsPtr: number,
    outHydroPtr: number,
    outBathyPtr: number,
  ) => number;
}

let _wasmModule: HydroWasmExports | null = null;
let _simdActive = false;

function clampByte(value: number): number {
  const clamped = value < 0.0 ? 0.0 : value > 255.0 ? 255.0 : value;
  return Math.round(clamped);
}

function countWorkloadVertices(params: RasterizeWaterMaskTileParams): number {
  let total = 0;
  for (const poly of params.polygons ?? []) {
    if (poly.coords && poly.coords.length >= 6) {
      total += poly.coords.length >>> 1;
    }
  }
  for (const river of params.rivers ?? []) {
    if (river.coords && river.coords.length >= 4) {
      total += river.coords.length >>> 1;
    }
  }
  return total;
}

function resolveSharedHydroWasm(): HydroWasmExports | null {
  if (!isCesiumWasmReady()) {
    _wasmModule = null;
    _simdActive = false;
    return null;
  }
  if (_wasmModule !== null) {
    return _wasmModule;
  }
  const shared = getCesiumWasm() as unknown as Partial<HydroWasmExports> | null;
  const mem = getCesiumWasmMemory();
  if (!shared || !mem || typeof shared.edt_2d_sdf !== "function") {
    return null;
  }
  const bound = Object.defineProperty(Object.create(shared), "memory", {
    value: mem,
    configurable: true,
    enumerable: true,
  }) as HydroWasmExports;
  _wasmModule = bound;
  _simdActive = isCesiumWasmSimdActive();
  return bound;
}

function loadHydroWasmFromUrl(glueUrl?: string): Promise<boolean> {
  if (resolveSharedHydroWasm() !== null) {
    return Promise.resolve(true);
  }
  if (!WasmFeatureDetection.checkSIMDSupport()) {
    return Promise.resolve(false);
  }
  const resolvedUrl =
    typeof glueUrl === "string" && glueUrl.length > 0
      ? glueUrl
      : resolveWasmGlueUrl();
  return loadCesiumWasm("hydro", resolvedUrl).then(
    () => resolveSharedHydroWasm() !== null,
  );
}

function executeWasmRasterizeTile(
  wasm: HydroWasmExports,
  arenaSlot: number,
  p: RasterizeWaterMaskTileParams,
  transfer?: ArrayBuffer[],
): RasterizeWaterMaskTileResult | null {
  const w = Math.max(1, p.width | 0);
  const h = Math.max(1, p.height | 0);
  const nPx = w * h;
  const hasRgba =
    p.baseRgbaHydro !== undefined && p.baseRgbaHydro.length >= nPx * 4;
  const hasMask =
    !hasRgba && p.baseMask !== undefined && p.baseMask.length >= nPx;

  const validPolys = (p.polygons ?? []).filter(
    (poly) => poly.coords && poly.coords.length >= 6,
  );
  const validRivers = (p.rivers ?? []).filter(
    (rv) => rv.coords && rv.coords.length >= 4,
  );

  let polyCoordsTotal = 0;
  let polyRingsTotal = 0;
  for (const poly of validPolys) {
    const pairs = poly.coords.length >>> 1;
    polyCoordsTotal += pairs * 2;
    if (poly.ringCounts && poly.ringCounts.length > 0) {
      polyRingsTotal += poly.ringCounts.length;
    }
  }

  let riverCoordsTotal = 0;
  for (const rv of validRivers) {
    const pairs = rv.coords.length >>> 1;
    riverCoordsTotal += pairs * 2;
  }

  const bw = p.bathymetry ? p.bathymetry.width | 0 : 0;
  const bh = p.bathymetry ? p.bathymetry.height | 0 : 0;
  const hasBathy =
    p.bathymetry !== undefined &&
    bw > 0 &&
    bh > 0 &&
    p.bathymetry.depthsMeters.length >= bw * bh;

  const flags = (hasRgba ? 1 : 0) | (hasMask ? 2 : 0) | (hasBathy ? 4 : 0);

  const paramsF64Bytes = align16(6 * 8);
  const paramsU32Bytes = align16(10 * 4);
  const baseBytesLen = hasRgba ? nPx * 4 : hasMask ? nPx : 0;
  const baseBytesAligned = align16(baseBytesLen);
  const polyMetaBytes = align16(validPolys.length * 5 * 4);
  const polyRingsBytes = align16(polyRingsTotal * 4);
  const polyCoordsBytes = align16(polyCoordsTotal * 8);
  const riverMetaBytes = align16(validRivers.length * 5 * 8);
  const riverCoordsBytes = align16(riverCoordsTotal * 8);
  const bathyDepthsBytes = hasBathy ? align16(bw * bh * 4) : 0;
  const outHydroBytes = align16(nPx * 4);
  const outBathyBytes = align16(nPx * 4);

  const totalBytes =
    paramsF64Bytes +
    paramsU32Bytes +
    baseBytesAligned +
    polyMetaBytes +
    polyRingsBytes +
    polyCoordsBytes +
    riverMetaBytes +
    riverCoordsBytes +
    bathyDepthsBytes +
    outHydroBytes +
    outBathyBytes +
    16;

  const rawPtr = allocFromSlot(wasm, arenaSlot, totalBytes);
  if (rawPtr === 0) {
    return null;
  }

  let cursor = align16(rawPtr);
  const paramsF64Ptr = cursor;
  cursor += paramsF64Bytes;

  const paramsU32Ptr = cursor;
  cursor += paramsU32Bytes;

  const baseBytesPtr = baseBytesLen > 0 ? cursor : 0;
  cursor += baseBytesAligned;

  const polyMetaPtr = validPolys.length > 0 ? cursor : 0;
  cursor += polyMetaBytes;

  const polyRingsPtr = polyRingsTotal > 0 ? cursor : 0;
  cursor += polyRingsBytes;

  const polyCoordsPtr = polyCoordsTotal > 0 ? cursor : 0;
  cursor += polyCoordsBytes;

  const riverMetaPtr = validRivers.length > 0 ? cursor : 0;
  cursor += riverMetaBytes;

  const riverCoordsPtr = riverCoordsTotal > 0 ? cursor : 0;
  cursor += riverCoordsBytes;

  const bathyDepthsPtr = bathyDepthsBytes > 0 ? cursor : 0;
  cursor += bathyDepthsBytes;

  const outHydroPtr = cursor;
  cursor += outHydroBytes;

  const outBathyPtr = cursor;

  const memBuf = wasm.memory.buffer;
  const pf = new Float64Array(memBuf, paramsF64Ptr, 6);
  pf[0] = +p.west || 0.0;
  pf[1] = +p.south || 0.0;
  pf[2] = +p.east || 0.0;
  pf[3] = +p.north || 0.0;
  pf[4] = p.defaultOpticalClass ?? 0.15;
  pf[5] = Math.max(0.0, +(p.defaultDepthMeters ?? 40.0));

  const sdfRad = Math.max(0, Math.min(6, (p.sdfRadiusTexels ?? 2) | 0));
  const pu = new Uint32Array(memBuf, paramsU32Ptr, 10);
  pu[0] = w;
  pu[1] = h;
  pu[2] = p.oceanDefault === true ? 1 : 0;
  pu[3] = clampByte(p.defaultWaterTypeCode ?? 1);
  pu[4] = sdfRad;
  pu[5] = flags;
  pu[6] = validPolys.length;
  pu[7] = validRivers.length;
  pu[8] = bw;
  pu[9] = bh;

  if (hasRgba && p.baseRgbaHydro) {
    const dst = new Uint8Array(memBuf, baseBytesPtr, nPx * 4);
    if (p.baseRgbaHydro instanceof Uint8Array) {
      dst.set(p.baseRgbaHydro.subarray(0, nPx * 4));
    } else {
      for (let i = 0; i < nPx * 4; i++) {
        dst[i] = p.baseRgbaHydro[i]!;
      }
    }
  } else if (hasMask && p.baseMask) {
    const dst = new Uint8Array(memBuf, baseBytesPtr, nPx);
    if (p.baseMask instanceof Uint8Array) {
      dst.set(p.baseMask.subarray(0, nPx));
    } else {
      for (let i = 0; i < nPx; i++) {
        dst[i] = p.baseMask[i]!;
      }
    }
  }

  if (validPolys.length > 0) {
    const pMeta = new Uint32Array(memBuf, polyMetaPtr, validPolys.length * 5);
    const pCoords = new Float64Array(memBuf, polyCoordsPtr, polyCoordsTotal);
    const pRings =
      polyRingsTotal > 0
        ? new Uint32Array(memBuf, polyRingsPtr, polyRingsTotal)
        : null;
    let pairCursor = 0;
    let ringCursor = 0;
    for (let i = 0; i < validPolys.length; i++) {
      const poly = validPolys[i]!;
      const pairs = poly.coords.length >>> 1;
      const code = clampByte(poly.waterTypeCode ?? 2) & 0xff;
      const opt = clampByte((poly.opticalClass ?? 0.25) * 255.0) & 0xff;
      const invBit = poly.invert === true ? 1 : 0;
      const ringLen = poly.ringCounts ? poly.ringCounts.length : 0;
      const mo = i * 5;
      pMeta[mo] = pairCursor;
      pMeta[mo + 1] = pairs;
      pMeta[mo + 2] = ringCursor;
      pMeta[mo + 3] = ringLen;
      pMeta[mo + 4] = code | (opt << 8) | (invBit << 16);
      for (let k = 0; k < pairs * 2; k++) {
        pCoords[pairCursor * 2 + k] = poly.coords[k]!;
      }
      pairCursor += pairs;
      if (pRings && poly.ringCounts) {
        for (let r = 0; r < ringLen; r++) {
          pRings[ringCursor + r] = poly.ringCounts[r]! | 0;
        }
        ringCursor += ringLen;
      }
    }
  }

  if (validRivers.length > 0) {
    const rMeta = new Float64Array(
      memBuf,
      riverMetaPtr,
      validRivers.length * 5,
    );
    const rCoords = new Float64Array(memBuf, riverCoordsPtr, riverCoordsTotal);
    let pairCursor = 0;
    for (let i = 0; i < validRivers.length; i++) {
      const rv = validRivers[i]!;
      const pairs = rv.coords.length >>> 1;
      const mo = i * 5;
      rMeta[mo] = pairCursor;
      rMeta[mo + 1] = pairs;
      rMeta[mo + 2] = rv.widthMeters ?? 60.0;
      rMeta[mo + 3] = clampByte(rv.waterTypeCode ?? 9);
      rMeta[mo + 4] = clampByte((rv.opticalClass ?? 0.55) * 255.0);
      for (let k = 0; k < pairs * 2; k++) {
        rCoords[pairCursor * 2 + k] = rv.coords[k]!;
      }
      pairCursor += pairs;
    }
  }

  if (hasBathy && p.bathymetry) {
    const bdDst = new Float32Array(memBuf, bathyDepthsPtr, bw * bh);
    const bdSrc = p.bathymetry.depthsMeters;
    if (bdSrc instanceof Float32Array) {
      bdDst.set(bdSrc.subarray(0, bw * bh));
    } else {
      for (let i = 0; i < bw * bh; i++) {
        bdDst[i] = bdSrc[i]!;
      }
    }
  }

  const ok = wasm.rasterize_water_mask_tile(
    paramsF64Ptr,
    paramsU32Ptr,
    baseBytesPtr,
    polyMetaPtr,
    polyRingsPtr,
    polyRingsTotal,
    polyCoordsPtr,
    polyCoordsTotal,
    riverMetaPtr,
    riverCoordsPtr,
    riverCoordsTotal,
    bathyDepthsPtr,
    outHydroPtr,
    outBathyPtr,
  );
  if (ok === 0) {
    return null;
  }

  const postBuf = wasm.memory.buffer;
  const hydroCopy = new Uint8Array(nPx * 4);
  const bathyCopy = new Uint8Array(nPx * 4);
  hydroCopy.set(new Uint8Array(postBuf, outHydroPtr, nPx * 4));
  bathyCopy.set(new Uint8Array(postBuf, outBathyPtr, nPx * 4));

  if (Array.isArray(transfer)) {
    transfer.push(hydroCopy.buffer, bathyCopy.buffer);
  }
  return {
    width: w,
    height: h,
    hydroBuffer: hydroCopy.buffer,
    bathyBuffer: bathyCopy.buffer,
  };
}

/**
 * Main-thread and Web-Worker-compatible bridge for WASM SIMD hydrography strip
 * rasterization, exact linear-time Felzenszwalb-Huttenlocher 2D Euclidean
 * Distance Transform (EDT) signed distance fields, river capsule SDFs, and
 * central-difference bathymetric slope packing.
 *
 * Claims dedicated arena slot {@link WasmArenaSlot.HYDRO} (slot 8) and falls
 * back to `Core/rasterizeWaterMaskTileKernel.ts` whenever WASM is unloaded,
 * below workload threshold, or out of arena memory.
 *
 * @private
 */
export class WasmHydroBridge {
  readonly pixelThreshold: number;
  readonly vertexThreshold: number;
  private readonly _arenaSlot: number = WasmArenaSlot.HYDRO;
  private readonly _stats: WasmHydroStats = {
    tilesRasterized: 0,
    texelsProcessed: 0,
    fallbackCount: 0,
    usedWasm: false,
  };
  private _isDestroyed = false;

  constructor(options?: WasmHydroBridgeOptions) {
    this.pixelThreshold = options?.pixelThreshold ?? 4096;
    this.vertexThreshold = options?.vertexThreshold ?? 32;
  }

  get isAvailable(): boolean {
    return resolveSharedHydroWasm() !== null && !this._isDestroyed;
  }

  get wasmReady(): boolean {
    return resolveSharedHydroWasm() !== null && !this._isDestroyed;
  }

  get stats(): Readonly<WasmHydroStats> {
    return this._stats;
  }

  loadWasm(glueUrlOverride?: string): Promise<boolean> {
    if (this._isDestroyed) {
      return Promise.resolve(false);
    }
    return loadHydroWasmFromUrl(glueUrlOverride);
  }

  shouldUseWasm(params: RasterizeWaterMaskTileParams): boolean {
    const w = Math.max(1, params.width | 0);
    const h = Math.max(1, params.height | 0);
    if (w * h >= this.pixelThreshold) {
      return true;
    }
    return countWorkloadVertices(params) >= this.vertexThreshold;
  }

  rasterizeTile(
    params: RasterizeWaterMaskTileParams,
    transfer?: ArrayBuffer[],
  ): RasterizeWaterMaskTileResult {
    const wasm = resolveSharedHydroWasm();
    if (!wasm || this._isDestroyed || !this.shouldUseWasm(params)) {
      this._stats.usedWasm = false;
      return rasterizeWaterMaskTile(params, transfer);
    }

    try {
      const wasmRes = executeWasmRasterizeTile(
        wasm,
        this._arenaSlot,
        params,
        transfer,
      );
      if (wasmRes !== null) {
        this._stats.tilesRasterized++;
        this._stats.texelsProcessed += wasmRes.width * wasmRes.height;
        this._stats.usedWasm = true;
        return wasmRes;
      }
      this._stats.fallbackCount++;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        "[CesiumJS:WasmHydroBridge] WASM hydrography rasterization failed, using JS fallback:",
        msg,
      );
      this._stats.fallbackCount++;
    }

    this._stats.usedWasm = false;
    return rasterizeWaterMaskTile(params, transfer);
  }

  computeEdt2dSdf(
    coverage: Float32Array,
    width: number,
    height: number,
    radiusTexels: number,
  ): Uint8Array | null {
    const wasm = resolveSharedHydroWasm();
    const nPx = width * height;
    if (
      !wasm ||
      this._isDestroyed ||
      width <= 0 ||
      height <= 0 ||
      coverage.length < nPx
    ) {
      return null;
    }
    const covBytes = align16(nPx * 4);
    const outBytes = align16(nPx);
    const rawPtr = allocFromSlot(
      wasm,
      this._arenaSlot,
      covBytes + outBytes + 16,
    );
    if (rawPtr === 0) {
      this._stats.fallbackCount++;
      return null;
    }
    const covPtr = align16(rawPtr);
    const outPtr = covPtr + covBytes;
    new Float32Array(wasm.memory.buffer, covPtr, nPx).set(
      coverage.subarray(0, nPx),
    );
    const ok = wasm.edt_2d_sdf(
      covPtr,
      width,
      height,
      Math.max(0, radiusTexels | 0),
      outPtr,
    );
    if (ok === 0) {
      return null;
    }
    const out = new Uint8Array(nPx);
    out.set(new Uint8Array(wasm.memory.buffer, outPtr, nPx));
    return out;
  }

  computeBathymetrySlope(
    depthsMeters: Float32Array,
    width: number,
    height: number,
    sxMeters: number,
    latMeters: number,
  ): Uint8Array | null {
    const wasm = resolveSharedHydroWasm();
    const nPx = width * height;
    if (
      !wasm ||
      this._isDestroyed ||
      width <= 0 ||
      height <= 0 ||
      depthsMeters.length < nPx
    ) {
      return null;
    }
    const depBytes = align16(nPx * 4);
    const outBytes = align16(nPx * 4);
    const rawPtr = allocFromSlot(
      wasm,
      this._arenaSlot,
      depBytes + outBytes + 16,
    );
    if (rawPtr === 0) {
      this._stats.fallbackCount++;
      return null;
    }
    const depPtr = align16(rawPtr);
    const outPtr = depPtr + depBytes;
    new Float32Array(wasm.memory.buffer, depPtr, nPx).set(
      depthsMeters.subarray(0, nPx),
    );
    const ok = wasm.bathymetry_central_diff_slope(
      depPtr,
      width,
      height,
      sxMeters,
      latMeters,
      outPtr,
    );
    if (ok === 0) {
      return null;
    }
    const out = new Uint8Array(nPx * 4);
    out.set(new Uint8Array(wasm.memory.buffer, outPtr, nPx * 4));
    return out;
  }

  getDiagnostics(): string {
    return [
      `=== WasmHydroBridge (WASM: ${_wasmModule ? "READY" : "NOT LOADED"}, SIMD: ${_simdActive}) ===`,
      `Arena slot: ${this._arenaSlot}`,
      `Thresholds: ${this.pixelThreshold} px / ${this.vertexThreshold} verts`,
      `Rasterized: ${this._stats.tilesRasterized} tiles (${this._stats.texelsProcessed} texels)`,
      `Fallbacks: ${this._stats.fallbackCount}, Used WASM: ${this._stats.usedWasm}`,
    ].join("\n");
  }

  isDestroyed(): boolean {
    return this._isDestroyed;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    const wasm = resolveSharedHydroWasm();
    if (wasm !== null) {
      freeSlot(wasm, this._arenaSlot);
    }
    this._isDestroyed = true;
  }
}

const _workerBridge = new WasmHydroBridge();

/**
 * Worker entrypoint used by `Workers/rasterizeWaterMaskTile.js`. Lazily loads
 * `cesium_wasm.js` from `parameters.wasmGlueUrl` when present and workload
 * meets threshold, falling back to `rasterizeWaterMaskTile` otherwise.
 *
 * @private
 */
export function rasterizeWaterMaskTileWorkerEntry(
  parameters: WasmHydroWorkerParams,
  transferableObjects?: ArrayBuffer[],
): Promise<RasterizeWaterMaskTileResult> | RasterizeWaterMaskTileResult {
  const glueUrl = parameters?.wasmGlueUrl;
  if (
    typeof glueUrl === "string" &&
    glueUrl.length > 0 &&
    _workerBridge.shouldUseWasm(parameters)
  ) {
    if (_workerBridge.wasmReady) {
      return _workerBridge.rasterizeTile(parameters, transferableObjects);
    }
    return _workerBridge
      .loadWasm(glueUrl)
      .then(() => _workerBridge.rasterizeTile(parameters, transferableObjects))
      .catch(() => rasterizeWaterMaskTile(parameters, transferableObjects));
  }
  return rasterizeWaterMaskTile(parameters, transferableObjects);
}

registerPMTilesWasmHilbertBatch(
  (
    zArray: Uint8Array,
    xArray: Uint32Array,
    yArray: Uint32Array,
    out: Float64Array,
  ): boolean => {
    if (!isCesiumWasmReady()) {
      return false;
    }
    const wasm = getCesiumWasm() as unknown as {
      alloc_buffer_slot?: (slot: number, bytes: number) => number;
      pmtiles_zxy_to_tile_id_batch?: (
        zPtr: number,
        xPtr: number,
        yPtr: number,
        count: number,
        outPtr: number,
      ) => number;
    } | null;
    if (!wasm || typeof wasm.pmtiles_zxy_to_tile_id_batch !== "function") {
      return false;
    }
    const count = Math.min(zArray.length, xArray.length, yArray.length);
    const zBytes = align16(count);
    const xBytes = align16(count * 4);
    const yBytes = align16(count * 4);
    const outBytes = align16(count * 8);
    const rawPtr = allocFromSlot(
      wasm,
      WasmArenaSlot.HYDRO,
      zBytes + xBytes + yBytes + outBytes + 16,
    );
    if (rawPtr === 0) {
      return false;
    }
    try {
      const mem = getCesiumWasmMemory();
      if (!mem) {
        return false;
      }
      const zPtr = align16(rawPtr);
      const xPtr = zPtr + zBytes;
      const yPtr = xPtr + xBytes;
      const outPtr = yPtr + yBytes;
      new Uint8Array(mem.buffer, zPtr, count).set(zArray.subarray(0, count));
      new Uint32Array(mem.buffer, xPtr, count).set(xArray.subarray(0, count));
      new Uint32Array(mem.buffer, yPtr, count).set(yArray.subarray(0, count));
      wasm.pmtiles_zxy_to_tile_id_batch(zPtr, xPtr, yPtr, count, outPtr);
      const refreshed = getCesiumWasmMemory();
      if (!refreshed) {
        return false;
      }
      out.set(new Float64Array(refreshed.buffer, outPtr, count));
      return true;
    } catch {
      return false;
    }
  },
);

interface TcgGridInternal {
  _values: Int16Array;
  _nx: number;
  _ny: number;
  _westDegrees: number;
  _northDegrees: number;
  _inverseStep: number;
  _inverseUnits: number;
  _constituents: ReadonlyArray<unknown>;
}

interface TcgBatchSamplerRegistrar {
  registerWasmBatchSampler: (
    fn: (
      grid: TcgGridInternal,
      longitudesDeg: ArrayLike<number>,
      latitudesDeg: ArrayLike<number>,
      cosPhasors: ArrayLike<number>,
      sinPhasors: ArrayLike<number>,
      out: Float64Array,
    ) => boolean,
  ) => void;
}

(
  TideConstituentGrid as unknown as TcgBatchSamplerRegistrar
).registerWasmBatchSampler(
  (
    grid: TcgGridInternal,
    longitudesDeg: ArrayLike<number>,
    latitudesDeg: ArrayLike<number>,
    cosPhasors: ArrayLike<number>,
    sinPhasors: ArrayLike<number>,
    out: Float64Array,
  ): boolean => {
    if (!isCesiumWasmReady()) {
      return false;
    }
    const wasm = getCesiumWasm() as unknown as {
      alloc_buffer_slot?: (slot: number, bytes: number) => number;
      sample_tcg1_phasors_batch?: (
        lonsPtr: number,
        latsPtr: number,
        count: number,
        gridPtr: number,
        nx: number,
        ny: number,
        westDeg: number,
        northDeg: number,
        invStep: number,
        invUnits: number,
        cCount: number,
        cosPtr: number,
        sinPtr: number,
        outPtr: number,
      ) => number;
    } | null;
    if (!wasm || typeof wasm.sample_tcg1_phasors_batch !== "function") {
      return false;
    }
    const count = Math.min(longitudesDeg.length, latitudesDeg.length);
    const cCount = grid._constituents.length;
    const values = grid._values;
    const lonsBytes = align16(count * 8);
    const latsBytes = align16(count * 8);
    const gridBytes = align16(values.byteLength);
    const cosBytes = align16(cCount * 4);
    const sinBytes = align16(cCount * 4);
    const outBytes = align16(count * 8);
    const rawPtr = allocFromSlot(
      wasm,
      WasmArenaSlot.OCEAN_CDLOD,
      lonsBytes + latsBytes + gridBytes + cosBytes + sinBytes + outBytes + 16,
    );
    if (rawPtr === 0) {
      return false;
    }
    try {
      const mem = getCesiumWasmMemory();
      if (!mem) {
        return false;
      }
      const lonsPtr = align16(rawPtr);
      const latsPtr = lonsPtr + lonsBytes;
      const gridPtr = latsPtr + latsBytes;
      const cosPtr = gridPtr + gridBytes;
      const sinPtr = cosPtr + cosBytes;
      const outPtr = sinPtr + sinBytes;
      const lonView = new Float64Array(mem.buffer, lonsPtr, count);
      const latView = new Float64Array(mem.buffer, latsPtr, count);
      for (let i = 0; i < count; i++) {
        lonView[i] = longitudesDeg[i]!;
        latView[i] = latitudesDeg[i]!;
      }
      new Int16Array(mem.buffer, gridPtr, values.length).set(values);
      const cosView = new Float32Array(mem.buffer, cosPtr, cCount);
      const sinView = new Float32Array(mem.buffer, sinPtr, cCount);
      for (let c = 0; c < cCount; c++) {
        cosView[c] = cosPhasors[c]!;
        sinView[c] = sinPhasors[c]!;
      }
      wasm.sample_tcg1_phasors_batch(
        lonsPtr,
        latsPtr,
        count,
        gridPtr,
        grid._nx,
        grid._ny,
        grid._westDegrees,
        grid._northDegrees,
        grid._inverseStep,
        grid._inverseUnits,
        cCount,
        cosPtr,
        sinPtr,
        outPtr,
      );
      const refreshed = getCesiumWasmMemory();
      if (!refreshed) {
        return false;
      }
      out.set(new Float64Array(refreshed.buffer, outPtr, count));
      return true;
    } catch {
      return false;
    }
  },
);

export default WasmHydroBridge;
