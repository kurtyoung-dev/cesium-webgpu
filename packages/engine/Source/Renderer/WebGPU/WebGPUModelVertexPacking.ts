/// <reference types="@webgpu/types" />

/**
 * Little-endian `snorm10-10-10-2` vertex-attribute packing helpers for glTF
 * and 3D Tiles model normals and tangents.
 *
 * WebGPU's `snorm10-10-10-2` vertex format stores three 10-bit signed
 * normalized components (`[-511..511] -> [-1.0..1.0]`) in bits `0..29` and a
 * 2-bit signed normalized `.w` component (`-1`, `0`, `+1`) in bits `30..31`,
 * shrinking `float32x3` normal (`12 B`) + `float32x4` tangent (`16 B`) streams
 * from `28 B` to `8 B` per vertex with zero vertex-shader decode ALU.
 *
 * @module WebGPUModelVertexPacking
 */

import { WasmArenaSlot, allocFromSlot } from "../../Scene/WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmAccelerationEnabled,
  isCesiumWasmReady,
} from "../../Scene/WasmLoader.js";

const SNORM_WASM_VERTEX_THRESHOLD = 1024;
const ERR_SENTINEL = 0xffffffff;

function packSnormBatchWasm(
  src: ArrayLike<number>,
  vertexCount: number,
  components: 3 | 4,
  out: Uint32Array<ArrayBuffer>,
): boolean {
  if (
    !isCesiumWasmAccelerationEnabled() ||
    vertexCount < SNORM_WASM_VERTEX_THRESHOLD ||
    !isCesiumWasmReady()
  ) {
    return false;
  }
  const wasm = getCesiumWasm() as {
    alloc_buffer_slot?: (slot: number, bytes: number) => number;
    pack_snorm_10_10_10_2_batch?: (
      srcPtr: number,
      vertexCount: number,
      components: number,
      outPtr: number,
    ) => number;
  } | null;
  if (!wasm || typeof wasm.pack_snorm_10_10_10_2_batch !== "function") {
    return false;
  }
  const srcCount = vertexCount * components;
  const srcBytes = align16(srcCount * 4);
  const outBytes = align16(vertexCount * 4);
  const rawPtr = allocFromSlot(
    wasm,
    WasmArenaSlot.GEOMETRY_PIPELINE,
    srcBytes + outBytes + 16,
  );
  if (rawPtr === 0) {
    return false;
  }
  try {
    const mem = getCesiumWasmMemory();
    if (!mem) {
      return false;
    }
    const srcPtr = align16(rawPtr);
    const outPtr = srcPtr + srcBytes;
    const srcView = new Float32Array(mem.buffer, srcPtr, srcCount);
    if (src instanceof Float32Array) {
      srcView.set(src.subarray(0, srcCount));
    } else {
      for (let i = 0; i < srcCount; i++) {
        srcView[i] = src[i];
      }
    }
    const written =
      wasm.pack_snorm_10_10_10_2_batch(
        srcPtr,
        vertexCount,
        components,
        outPtr,
      ) >>> 0;
    if (written === vertexCount && written !== ERR_SENTINEL) {
      const refreshed = getCesiumWasmMemory();
      if (!refreshed) {
        return false;
      }
      out.set(new Uint32Array(refreshed.buffer, outPtr, vertexCount));
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export const SNORM_10_10_10_2_VERTEX_FORMAT =
  "snorm10-10-10-2" as GPUVertexFormat;

function quantizeSnorm10(value: number): number {
  const clamped = value < -1 ? -1 : value > 1 ? 1 : value || 0;
  return Math.round(clamped * 511) & 0x3ff;
}

function quantizeSnorm2(value: number): number {
  if (value > 0) {
    return 1;
  }
  if (value < 0) {
    return 3;
  }
  return 0;
}

export function packSnorm1010102Word(
  x: number,
  y: number,
  z: number,
  w: number,
): number {
  return (
    (quantizeSnorm10(x) |
      (quantizeSnorm10(y) << 10) |
      (quantizeSnorm10(z) << 20) |
      (quantizeSnorm2(w) << 30)) >>>
    0
  );
}

export function packNormalsToSnorm1010102(
  normals: ArrayLike<number>,
): Uint32Array<ArrayBuffer> {
  const vertexCount = Math.floor(normals.length / 3);
  const out = new Uint32Array(vertexCount);
  if (packSnormBatchWasm(normals, vertexCount, 3, out)) {
    return out;
  }
  for (let i = 0; i < vertexCount; i++) {
    const base = i * 3;
    out[i] = packSnorm1010102Word(
      normals[base],
      normals[base + 1],
      normals[base + 2],
      0,
    );
  }
  return out;
}

export function packTangentsToSnorm1010102(
  tangents: ArrayLike<number>,
): Uint32Array<ArrayBuffer> {
  const vertexCount = Math.floor(tangents.length / 4);
  const out = new Uint32Array(vertexCount);
  if (packSnormBatchWasm(tangents, vertexCount, 4, out)) {
    return out;
  }
  for (let i = 0; i < vertexCount; i++) {
    const base = i * 4;
    out[i] = packSnorm1010102Word(
      tangents[base],
      tangents[base + 1],
      tangents[base + 2],
      tangents[base + 3],
    );
  }
  return out;
}

export const DEFAULT_PACKED_NORMAL_SNORM10_10_10_2: Uint32Array<ArrayBuffer> =
  new Uint32Array([packSnorm1010102Word(0, 1, 0, 0)]);

export const DEFAULT_PACKED_TANGENT_SNORM10_10_10_2: Uint32Array<ArrayBuffer> =
  new Uint32Array([packSnorm1010102Word(0, 0, 0, 0)]);

const packingRequestedByDevice = new WeakMap<GPUDevice, boolean>();

/**
 * Records whether the context that owns `device` asked for packed model
 * normals and tangents (the WebGPU context option `packModelNormalsTangents`).
 */
export function setModelNormalTangentPackingRequested(
  device: GPUDevice | null | undefined,
  requested: boolean,
): void {
  if (device) {
    packingRequestedByDevice.set(device, requested === true);
  }
}

/** True when the context that owns `device` asked for packed normals and tangents. */
export function isModelNormalTangentPackingRequested(
  device: GPUDevice | null | undefined,
): boolean {
  return !!device && packingRequestedByDevice.get(device) === true;
}

/**
 * True when model normals and tangents are packed to `snorm10-10-10-2`: the
 * owning context asked for it and the device grants the vertex format (the
 * runtime probe's `snorm1010102`, passed by the caller). Vertex layouts,
 * uploads, deform buffers and default buffers all read this one decision, so
 * they always agree.
 */
export function shouldPackModelNormalsTangents(
  device: GPUDevice | null | undefined,
  snorm1010102Granted: boolean,
): boolean {
  return (
    isModelNormalTangentPackingRequested(device) && snorm1010102Granted === true
  );
}

/**
 * The unpacked `float32x4` tangent bound for a primitive without tangents:
 * `(1, 0, 0, 1)`, or the zero tangent when the owning context asked for
 * packed normals and tangents.
 */
export function defaultModelTangent(
  device: GPUDevice | null | undefined,
): Float32Array<ArrayBuffer> {
  return isModelNormalTangentPackingRequested(device)
    ? new Float32Array([0, 0, 0, 0])
    : new Float32Array([1, 0, 0, 1]);
}
