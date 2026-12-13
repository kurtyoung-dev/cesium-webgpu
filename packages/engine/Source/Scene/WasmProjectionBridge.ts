/**
 * JavaScript bridge for WASM-accelerated batch WGS84 map projection and
 * geodetic-to-ECEF coordinate transforms (`WasmArenaSlot.PROJECTION_BATCH`),
 * with bit-accurate pure-JS fallbacks.
 */

import { DeveloperError, Ellipsoid } from "@cesium/core";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

const WGS84_RADIUS_X = 6378137.0;
const WGS84_RADIUS_Z = 6356752.3142451793;
const WGS84_RADII_SQ_X = WGS84_RADIUS_X * WGS84_RADIUS_X;
const WGS84_RADII_SQ_Y = WGS84_RADII_SQ_X;
const WGS84_RADII_SQ_Z = WGS84_RADIUS_Z * WGS84_RADIUS_Z;
const MAX_MERCATOR_LAT_RAD = 1.4844222297453324;

export interface WasmBridgeDiagnostics {
  readonly ready: boolean;
  readonly simdActive: boolean;
  readonly calls: number;
  readonly wasmCalls: number;
  readonly lastUsedWasm: boolean;
  readonly threshold: number;
}

function isWgs84Ellipsoid(ellipsoid?: unknown): boolean {
  if (ellipsoid === undefined || ellipsoid === null) {
    return true;
  }
  const e = ellipsoid as {
    equals?: (other: unknown) => boolean;
    radii?: { x?: number; y?: number; z?: number };
  };
  if (typeof e.equals === "function") {
    return e.equals(Ellipsoid.WGS84);
  }
  const r = e.radii;
  return (
    r !== undefined &&
    r.x === WGS84_RADIUS_X &&
    r.y === WGS84_RADIUS_X &&
    r.z === WGS84_RADIUS_Z
  );
}

export class WasmProjectionBridge {
  private _threshold = 128;
  private _calls = 0;
  private _wasmCalls = 0;
  private _lastUsedWasm = false;
  private _destroyed = false;

  get threshold(): number {
    return this._threshold;
  }
  set threshold(value: number) {
    this._threshold = Math.max(0, value | 0);
  }
  get wasmReady(): boolean {
    return !this._destroyed && isCesiumWasmReady();
  }
  get simdActive(): boolean {
    return !this._destroyed && isCesiumWasmSimdActive();
  }

  loadWasm(): Promise<unknown> {
    return loadCesiumWasm("projection-batch");
  }

  getDiagnostics(): WasmBridgeDiagnostics {
    return {
      ready: this.wasmReady,
      simdActive: this.simdActive,
      calls: this._calls,
      wasmCalls: this._wasmCalls,
      lastUsedWasm: this._lastUsedWasm,
      threshold: this._threshold,
    };
  }

  /**
   * Batch WGS84 (lonRad, latRad) -> WebMercator (x, y) meters.
   */
  batchWebMercatorProject(
    lonLatRad: Float64Array,
    count: number,
    outXyMeters: Float64Array,
    ellipsoid?: unknown,
  ): number {
    if (!isWgs84Ellipsoid(ellipsoid)) {
      throw new DeveloperError(
        "WasmProjectionBridge.batchWebMercatorProject only supports the WGS84 ellipsoid.",
      );
    }
    if (this._destroyed || count <= 0) {
      return 0;
    }
    this._calls++;
    const wasm = getCesiumWasm() as {
      batch_web_mercator_project?: (
        inPtr: number,
        outPtr: number,
        count: number,
      ) => number;
    } | null;
    const memory = getCesiumWasmMemory();
    if (
      isCesiumWasmReady() &&
      count >= this._threshold &&
      wasm?.batch_web_mercator_project &&
      memory
    ) {
      const bytes = align16(count * 2 * 8);
      try {
        const ptr = allocFromSlot(
          wasm,
          WasmArenaSlot.PROJECTION_BATCH,
          bytes * 2,
        );
        if (ptr !== 0) {
          const outPtr = ptr + bytes;
          new Float64Array(memory.buffer, ptr, count * 2).set(
            lonLatRad.subarray(0, count * 2),
          );
          const processed = wasm.batch_web_mercator_project(ptr, outPtr, count);
          const freshMem = getCesiumWasmMemory()?.buffer ?? memory.buffer;
          outXyMeters.set(new Float64Array(freshMem, outPtr, count * 2));
          this._wasmCalls++;
          this._lastUsedWasm = true;
          return processed;
        }
      } catch {
        // Fall through to deterministic JS fallback.
      }
    }

    this._lastUsedWasm = false;
    for (let i = 0; i < count; i++) {
      const lon = lonLatRad[i * 2];
      const latRaw = lonLatRad[i * 2 + 1];
      const lat =
        latRaw < -MAX_MERCATOR_LAT_RAD
          ? -MAX_MERCATOR_LAT_RAD
          : latRaw > MAX_MERCATOR_LAT_RAD
            ? MAX_MERCATOR_LAT_RAD
            : latRaw;
      const sinLat = Math.sin(lat);
      const y = 0.5 * Math.log((1.0 + sinLat) / (1.0 - sinLat));
      outXyMeters[i * 2] = lon * WGS84_RADIUS_X;
      outXyMeters[i * 2 + 1] = y * WGS84_RADIUS_X;
    }
    return count;
  }

  /**
   * Batch WGS84 geodetic (lonRad, latRad, heightMeters) -> ECEF (x, y, z) meters.
   */
  batchGeodeticToEcef(
    lonLatHeight: Float64Array,
    count: number,
    outXyzMeters: Float64Array,
    ellipsoid?: unknown,
  ): number {
    if (!isWgs84Ellipsoid(ellipsoid)) {
      throw new DeveloperError(
        "WasmProjectionBridge.batchGeodeticToEcef only supports the WGS84 ellipsoid.",
      );
    }
    if (this._destroyed || count <= 0) {
      return 0;
    }
    this._calls++;
    const wasm = getCesiumWasm() as {
      batch_geodetic_to_ecef?: (
        inPtr: number,
        outPtr: number,
        count: number,
      ) => number;
    } | null;
    const memory = getCesiumWasmMemory();
    if (
      isCesiumWasmReady() &&
      count >= this._threshold &&
      wasm?.batch_geodetic_to_ecef &&
      memory
    ) {
      const bytes = align16(count * 3 * 8);
      try {
        const ptr = allocFromSlot(
          wasm,
          WasmArenaSlot.PROJECTION_BATCH,
          bytes * 2,
        );
        if (ptr !== 0) {
          const outPtr = ptr + bytes;
          new Float64Array(memory.buffer, ptr, count * 3).set(
            lonLatHeight.subarray(0, count * 3),
          );
          const processed = wasm.batch_geodetic_to_ecef(ptr, outPtr, count);
          const freshMem = getCesiumWasmMemory()?.buffer ?? memory.buffer;
          outXyzMeters.set(new Float64Array(freshMem, outPtr, count * 3));
          this._wasmCalls++;
          this._lastUsedWasm = true;
          return processed;
        }
      } catch {
        // Fall through to JS fallback.
      }
    }

    this._lastUsedWasm = false;
    for (let i = 0; i < count; i++) {
      const b = i * 3;
      const lon = lonLatHeight[b];
      const lat = lonLatHeight[b + 1];
      const h = lonLatHeight[b + 2];
      const cosLat = Math.cos(lat);
      const nx = cosLat * Math.cos(lon);
      const ny = cosLat * Math.sin(lon);
      const nz = Math.sin(lat);
      const kx = WGS84_RADII_SQ_X * nx;
      const ky = WGS84_RADII_SQ_Y * ny;
      const kz = WGS84_RADII_SQ_Z * nz;
      const gamma = Math.sqrt(nx * kx + ny * ky + nz * kz);
      const invGamma = gamma > 1.0e-12 ? 1.0 / gamma : 0.0;
      outXyzMeters[b] = kx * invGamma + h * nx;
      outXyzMeters[b + 1] = ky * invGamma + h * ny;
      outXyzMeters[b + 2] = kz * invGamma + h * nz;
    }
    return count;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const wasm = getCesiumWasm();
    if (wasm) {
      freeSlot(wasm, WasmArenaSlot.PROJECTION_BATCH);
    }
  }
}
