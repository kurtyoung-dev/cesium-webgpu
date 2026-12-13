/**
 * JavaScript bridge for WASM-accelerated tile-RTC/RTE terrain vertex encoding
 * and WGS84 ENU tangent frame construction (`WasmArenaSlot.TERRAIN_MESH_ENCODE`),
 * with exact f64-subtraction JS fallbacks.
 */

import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";
import type { WasmBridgeDiagnostics } from "./WasmProjectionBridge.js";

export class WasmTerrainMeshEncodeBridge {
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
    return loadCesiumWasm("terrain-mesh-encode");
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

  encodeTerrainVerticesRte(
    ecefPositions: Float64Array,
    center: readonly [number, number, number],
    count: number,
    outRtc: Float32Array | null,
    outHigh: Float32Array | null,
    outLow: Float32Array | null,
  ): number {
    if (this._destroyed || count <= 0) {
      return 0;
    }
    this._calls++;
    const wasm = getCesiumWasm() as {
      encode_terrain_vertices_rte?: (
        inPtr: number,
        cx: number,
        cy: number,
        cz: number,
        rtcPtr: number,
        highPtr: number,
        lowPtr: number,
        count: number,
      ) => number;
    } | null;
    const memory = getCesiumWasmMemory();
    if (
      isCesiumWasmReady() &&
      count >= this._threshold &&
      wasm?.encode_terrain_vertices_rte &&
      memory
    ) {
      const inBytes = align16(count * 3 * 8);
      const f32Bytes = align16(count * 3 * 4);
      const totalBytes = inBytes + f32Bytes * 3;
      try {
        const ptr = allocFromSlot(
          wasm,
          WasmArenaSlot.TERRAIN_MESH_ENCODE,
          totalBytes,
        );
        if (ptr !== 0) {
          const rtcPtr = outRtc ? ptr + inBytes : 0;
          const highPtr = outHigh ? ptr + inBytes + f32Bytes : 0;
          const lowPtr = outLow ? ptr + inBytes + f32Bytes * 2 : 0;
          new Float64Array(memory.buffer, ptr, count * 3).set(
            ecefPositions.subarray(0, count * 3),
          );
          const processed = wasm.encode_terrain_vertices_rte(
            ptr,
            center[0],
            center[1],
            center[2],
            rtcPtr,
            highPtr,
            lowPtr,
            count,
          );
          const freshMem = getCesiumWasmMemory()?.buffer ?? memory.buffer;
          if (outRtc && rtcPtr !== 0) {
            outRtc.set(new Float32Array(freshMem, rtcPtr, count * 3));
          }
          if (outHigh && highPtr !== 0) {
            outHigh.set(new Float32Array(freshMem, highPtr, count * 3));
          }
          if (outLow && lowPtr !== 0) {
            outLow.set(new Float32Array(freshMem, lowPtr, count * 3));
          }
          this._wasmCalls++;
          this._lastUsedWasm = true;
          return processed;
        }
      } catch {
        // Fall through to JS fallback.
      }
    }

    this._lastUsedWasm = false;
    const [cx, cy, cz] = center;
    for (let i = 0; i < count; i++) {
      const b = i * 3;
      const x = ecefPositions[b] - cx;
      const y = ecefPositions[b + 1] - cy;
      const z = ecefPositions[b + 2] - cz;
      const hx = Math.fround(x);
      const hy = Math.fround(y);
      const hz = Math.fround(z);
      if (outRtc) {
        outRtc[b] = hx;
        outRtc[b + 1] = hy;
        outRtc[b + 2] = hz;
      }
      if (outHigh && outLow) {
        outHigh[b] = hx;
        outHigh[b + 1] = hy;
        outHigh[b + 2] = hz;
        outLow[b] = Math.fround(x - hx);
        outLow[b + 1] = Math.fround(y - hy);
        outLow[b + 2] = Math.fround(z - hz);
      }
    }
    return count;
  }

  computeEnuTangentsBatch(
    normals: Float32Array,
    count: number,
    outEast: Float32Array,
    outNorth: Float32Array,
  ): number {
    if (this._destroyed || count <= 0) {
      return 0;
    }
    this._calls++;
    const wasm = getCesiumWasm() as {
      compute_enu_tangents_batch?: (
        normalsPtr: number,
        eastPtr: number,
        northPtr: number,
        count: number,
      ) => number;
    } | null;
    const memory = getCesiumWasmMemory();
    if (
      isCesiumWasmReady() &&
      count >= this._threshold &&
      wasm?.compute_enu_tangents_batch &&
      memory
    ) {
      const f32Bytes = align16(count * 3 * 4);
      try {
        const ptr = allocFromSlot(
          wasm,
          WasmArenaSlot.TERRAIN_MESH_ENCODE,
          f32Bytes * 3,
        );
        if (ptr !== 0) {
          const eastPtr = ptr + f32Bytes;
          const northPtr = ptr + f32Bytes * 2;
          new Float32Array(memory.buffer, ptr, count * 3).set(
            normals.subarray(0, count * 3),
          );
          const processed = wasm.compute_enu_tangents_batch(
            ptr,
            eastPtr,
            northPtr,
            count,
          );
          const freshMem = getCesiumWasmMemory()?.buffer ?? memory.buffer;
          outEast.set(new Float32Array(freshMem, eastPtr, count * 3));
          outNorth.set(new Float32Array(freshMem, northPtr, count * 3));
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
      const ux = normals[b];
      const uy = normals[b + 1];
      const uz = normals[b + 2];
      const useY = Math.abs(uz) > 0.92;
      const rx = 0.0;
      const ry = useY ? 1.0 : 0.0;
      const rz = useY ? 0.0 : 1.0;
      let ex = ry * uz - rz * uy;
      let ey = rz * ux - rx * uz;
      let ez = rx * uy - ry * ux;
      const eLen = Math.hypot(ex, ey, ez);
      if (eLen > 1.0e-6) {
        ex /= eLen;
        ey /= eLen;
        ez /= eLen;
      } else {
        ex = 1.0;
        ey = 0.0;
        ez = 0.0;
      }
      let nx = uy * ez - uz * ey;
      let ny = uz * ex - ux * ez;
      let nz = ux * ey - uy * ex;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 1.0e-6) {
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
      }
      outEast[b] = ex;
      outEast[b + 1] = ey;
      outEast[b + 2] = ez;
      outNorth[b] = nx;
      outNorth[b + 1] = ny;
      outNorth[b + 2] = nz;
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
      freeSlot(wasm, WasmArenaSlot.TERRAIN_MESH_ENCODE);
    }
  }
}
