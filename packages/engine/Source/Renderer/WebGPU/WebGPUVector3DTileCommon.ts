/// <reference types="@webgpu/types" />
/**
 * Shared GPU buffer allocation and upload helpers for WebGPU 3D Tiles vector
 * renderers (`Vector3DTilePrimitive`, `Vector3DTilePolylines`, and
 * `Vector3DTileClampedPolylines`).
 *
 * @module WebGPUVector3DTileCommon
 */

import { defined } from "@cesium/core";
import type { ColorLike } from "./WebGPUSharedTypes.js";

export interface VectorTilePrimitiveLike {
  _indices?: Uint16Array | Uint32Array | ArrayLike<number>;
  _positions?: { length: number };
  _batchIds?: { length: number };
  _batchTable?: {
    featuresLength?: number;
    getPickColor?(index: number): { color?: ColorLike } | undefined;
  };
}

export interface VectorTileBufferCacheLike {
  indexGPUBuffer?: GPUBuffer | null;
  indexFormat?: GPUIndexFormat;
  indexCount?: number;
  indexBufferLength?: number;
  _indexDirty?: boolean;
  batchColorBuffer?: GPUBuffer | null;
  batchColorBufferCapacity?: number;
  batchColorScratch?: Float32Array;
  pickColorBuffer?: GPUBuffer | null;
  pickColorBufferCapacity?: number;
  pickColorScratch?: Float32Array;
  _sharedBindGroupDirty?: boolean;
  _pickColorsUploaded?: boolean;
}

export interface VectorTileIndexOptions {
  checkDirtyAndMax?: boolean;
  countField?: "indexCount" | "indexBufferLength";
}

/**
 * Allocates and uploads the GPU index buffer for a Vector3DTile primitive.
 */
export function ensureVectorTileIndexBuffer(
  cache: VectorTileBufferCacheLike,
  primitive: VectorTilePrimitiveLike,
  device: GPUDevice,
  label: string,
  options?: VectorTileIndexOptions,
): void {
  const checkDirtyAndMax = options?.checkDirtyAndMax === true;
  if (checkDirtyAndMax) {
    if (defined(cache.indexGPUBuffer) && !cache._indexDirty) {
      return;
    }
  } else if (defined(cache.indexGPUBuffer)) {
    return;
  }

  const indices = primitive._indices;
  if (!defined(indices)) {
    return;
  }

  const bytesPerElement = (indices as { BYTES_PER_ELEMENT?: number })
    .BYTES_PER_ELEMENT;
  let needsU32 = bytesPerElement === 4;
  if (checkDirtyAndMax && !needsU32) {
    const max =
      indices.length > 0 ? (primitive._positions?.length ?? 0) / 3 : 0;
    needsU32 = max > 0xffff;
  }
  const typed = needsU32
    ? new Uint32Array(indices as ArrayLike<number>)
    : new Uint16Array(indices as ArrayLike<number>);
  cache.indexFormat = needsU32 ? "uint32" : "uint16";

  if (checkDirtyAndMax && defined(cache.indexGPUBuffer)) {
    cache.indexGPUBuffer!.destroy();
  }
  cache.indexGPUBuffer = device.createBuffer({
    label,
    size: typed.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(
    cache.indexGPUBuffer,
    0,
    typed.buffer,
    typed.byteOffset,
    typed.byteLength,
  );
  if (options?.countField === "indexBufferLength") {
    cache.indexBufferLength = indices.length;
    cache._indexDirty = false;
  } else {
    cache.indexCount = indices.length;
  }
}

/**
 * Ensures the per-batch RGBA color storage buffer and CPU scratch array exist.
 */
export function ensureVectorTileBatchColorStorage(
  cache: VectorTileBufferCacheLike,
  primitive: VectorTilePrimitiveLike,
  device: GPUDevice,
  label: string,
  initialFeatures: number = 32,
  bytesPerColor: number = 16,
): void {
  const featuresLength =
    primitive._batchTable?.featuresLength ??
    primitive._batchIds?.length ??
    initialFeatures;
  const requiredBytes = Math.max(
    featuresLength * bytesPerColor,
    initialFeatures * bytesPerColor,
  );

  if (
    defined(cache.batchColorBuffer) &&
    (cache.batchColorBufferCapacity ?? 0) >= requiredBytes
  ) {
    return;
  }
  if (defined(cache.batchColorBuffer)) {
    cache.batchColorBuffer!.destroy();
  }
  cache.batchColorBuffer = device.createBuffer({
    label,
    size: requiredBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  cache.batchColorBufferCapacity = requiredBytes;
  cache.batchColorScratch = new Float32Array(requiredBytes / 4);
  cache._sharedBindGroupDirty = true;
}

/**
 * Ensures the per-batch pick color storage buffer and CPU scratch array exist.
 */
export function ensureVectorTilePickColorStorage(
  cache: VectorTileBufferCacheLike,
  primitive: VectorTilePrimitiveLike,
  device: GPUDevice,
  label: string,
  initialFeatures: number = 32,
  bytesPerColor: number = 16,
): void {
  const featuresLength =
    primitive._batchTable?.featuresLength ??
    primitive._batchIds?.length ??
    initialFeatures;
  const requiredBytes = Math.max(
    featuresLength * bytesPerColor,
    initialFeatures * bytesPerColor,
  );

  if (
    defined(cache.pickColorBuffer) &&
    (cache.pickColorBufferCapacity ?? 0) >= requiredBytes
  ) {
    return;
  }
  if (defined(cache.pickColorBuffer)) {
    cache.pickColorBuffer!.destroy();
  }
  cache.pickColorBuffer = device.createBuffer({
    label,
    size: requiredBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  cache.pickColorBufferCapacity = requiredBytes;
  cache.pickColorScratch = new Float32Array(requiredBytes / 4);
  cache._sharedBindGroupDirty = true;
  cache._pickColorsUploaded = false;
}

/**
 * Packs batch-table pick IDs into the GPU pick color storage buffer.
 */
export function uploadVectorTilePickColors(
  cache: VectorTileBufferCacheLike,
  primitive: VectorTilePrimitiveLike,
  device: GPUDevice,
): void {
  const scratch = cache.pickColorScratch;
  if (!defined(scratch) || !defined(cache.pickColorBuffer)) {
    return;
  }
  scratch.fill(0);

  const batchTable = primitive._batchTable;
  if (defined(batchTable) && typeof batchTable.getPickColor === "function") {
    const length = batchTable.featuresLength ?? 0;
    for (let i = 0; i < length; i++) {
      const pickId = batchTable.getPickColor(i);
      const color = pickId?.color;
      if (!defined(color)) {
        continue;
      }
      const slot = i * 4;
      if (slot + 3 < scratch.length) {
        scratch[slot] = color.red;
        scratch[slot + 1] = color.green;
        scratch[slot + 2] = color.blue;
        scratch[slot + 3] = color.alpha;
      }
    }
  }

  device.queue.writeBuffer(
    cache.pickColorBuffer!,
    0,
    scratch.buffer,
    scratch.byteOffset,
    cache.pickColorBufferCapacity,
  );
}
