/// <reference types="@webgpu/types" />
/**
 * Persistent frame-stable GPU uniform buffer slot pool for globe tiles.
 *
 * Replaces per-frame ring-allocator uniform slicing for tile camera and
 * surface payloads so each active tile's `(buffer, offset)` stays invariant
 * across consecutive frames, enabling cached `GPURenderBundle` replay without
 * per-frame bundle invalidation.
 *
 * @module WebGPUGlobeTileUniformSlotPool
 */

import { deferResourceDestroy } from "./WebGPUDeferredResourceDestroy.js";
import {
  CAMERA_UNIFORM_BYTES,
  TILE_UNIFORM_BYTES,
} from "./WebGPUGlobeSurfaceTypes.js";
import type { GPUBufferSlice } from "./WebGPUSharedTypes.js";

const DEFAULT_INITIAL_SLOTS = 256;
const UNIFORM_OFFSET_ALIGNMENT = 256;

function alignUniformStride(byteSize: number): number {
  const clamped = Math.max(byteSize, UNIFORM_OFFSET_ALIGNMENT);
  return (
    Math.ceil(clamped / UNIFORM_OFFSET_ALIGNMENT) * UNIFORM_OFFSET_ALIGNMENT
  );
}

/**
 * Extracts the base tile key (`level_x_y`) from a slot key (`level_x_y:p0`).
 */
function extractBaseTileKey(slotKey: string): string {
  const sep = slotKey.indexOf(":p");
  return sep >= 0 ? slotKey.slice(0, sep) : slotKey;
}

export class WebGPUGlobeTileUniformSlotPool {
  private _device: GPUDevice;
  private _capacity: number;
  private _cameraStride: number;
  private _tileStride: number;
  private _cameraBuffer: GPUBuffer;
  private _tileBuffer: GPUBuffer;
  private _cameraStaging: Uint8Array;
  private _tileStaging: Uint8Array;
  private _cameraDirtyStart: number;
  private _cameraDirtyEnd: number = 0;
  private _tileDirtyStart: number;
  private _tileDirtyEnd: number = 0;
  private _slotByKey: Map<string, number> = new Map();
  private _freeSlots: number[] = [];
  private _nextFreshSlot = 0;
  private _generation = 1;
  private _isDestroyed = false;

  constructor(
    device: GPUDevice,
    initialCapacity: number = DEFAULT_INITIAL_SLOTS,
  ) {
    this._device = device;
    this._capacity = Math.max(16, initialCapacity | 0);
    this._cameraStride = alignUniformStride(CAMERA_UNIFORM_BYTES);
    this._tileStride = alignUniformStride(TILE_UNIFORM_BYTES);
    const camBytes = this._capacity * this._cameraStride;
    const tileBytes = this._capacity * this._tileStride;
    this._cameraBuffer = this._createSlab(
      "Globe tile camera slot slab",
      camBytes,
    );
    this._tileBuffer = this._createSlab(
      "Globe tile uniform slot slab",
      tileBytes,
    );
    this._cameraStaging = new Uint8Array(camBytes);
    this._tileStaging = new Uint8Array(tileBytes);
    this._cameraDirtyStart = camBytes;
    this._tileDirtyStart = tileBytes;
  }

  get generation(): number {
    return this._generation;
  }

  get capacity(): number {
    return this._capacity;
  }

  get activeSlotCount(): number {
    return this._slotByKey.size;
  }

  get cameraBuffer(): GPUBuffer {
    return this._cameraBuffer;
  }

  get tileBuffer(): GPUBuffer {
    return this._tileBuffer;
  }

  get cameraStride(): number {
    return this._cameraStride;
  }

  get tileStride(): number {
    return this._tileStride;
  }

  writeCameraSlot(
    slotKey: string,
    data: Float32Array,
    byteSize: number,
  ): GPUBufferSlice {
    const slot = this._acquireSlot(slotKey);
    const offset = slot * this._cameraStride;
    const bytesToWrite = Math.min(
      byteSize,
      data.byteLength,
      this._cameraStride,
    );
    if (bytesToWrite > 0) {
      this._cameraStaging.set(
        new Uint8Array(data.buffer, data.byteOffset, bytesToWrite),
        offset,
      );
      if (offset < this._cameraDirtyStart) {
        this._cameraDirtyStart = offset;
      }
      if (offset + bytesToWrite > this._cameraDirtyEnd) {
        this._cameraDirtyEnd = offset + bytesToWrite;
      }
    }
    return {
      buffer: this._cameraBuffer,
      offset,
      size: byteSize,
    };
  }

  writeTileSlot(
    slotKey: string,
    data: Float32Array,
    byteSize: number,
  ): GPUBufferSlice {
    const slot = this._acquireSlot(slotKey);
    const offset = slot * this._tileStride;
    const bytesToWrite = Math.min(byteSize, data.byteLength, this._tileStride);
    if (bytesToWrite > 0) {
      this._tileStaging.set(
        new Uint8Array(data.buffer, data.byteOffset, bytesToWrite),
        offset,
      );
      if (offset < this._tileDirtyStart) {
        this._tileDirtyStart = offset;
      }
      if (offset + bytesToWrite > this._tileDirtyEnd) {
        this._tileDirtyEnd = offset + bytesToWrite;
      }
    }
    return {
      buffer: this._tileBuffer,
      offset,
      size: byteSize,
    };
  }

  /**
   * Flushes coalesced dirty spans for camera and tile slabs in at most one
   * `queue.writeBuffer` call per dirty slab before queue submission.
   */
  flush(): void {
    if (this._isDestroyed) {
      return;
    }
    if (this._cameraDirtyEnd > this._cameraDirtyStart) {
      const byteLength = this._cameraDirtyEnd - this._cameraDirtyStart;
      this._device.queue.writeBuffer(
        this._cameraBuffer,
        this._cameraDirtyStart,
        this._cameraStaging.buffer as ArrayBuffer,
        this._cameraStaging.byteOffset + this._cameraDirtyStart,
        byteLength,
      );
      this._cameraDirtyStart = this._cameraStaging.byteLength;
      this._cameraDirtyEnd = 0;
    }
    if (this._tileDirtyEnd > this._tileDirtyStart) {
      const byteLength = this._tileDirtyEnd - this._tileDirtyStart;
      this._device.queue.writeBuffer(
        this._tileBuffer,
        this._tileDirtyStart,
        this._tileStaging.buffer as ArrayBuffer,
        this._tileStaging.byteOffset + this._tileDirtyStart,
        byteLength,
      );
      this._tileDirtyStart = this._tileStaging.byteLength;
      this._tileDirtyEnd = 0;
    }
  }

  evictStaleTiles(activeTileKeys: Set<string>): number {
    let evicted = 0;
    for (const [slotKey, slotIndex] of this._slotByKey) {
      const baseKey = extractBaseTileKey(slotKey);
      if (!activeTileKeys.has(baseKey)) {
        this._slotByKey.delete(slotKey);
        this._freeSlots.push(slotIndex);
        evicted++;
      }
    }
    if (evicted > 0) {
      this._generation++;
    }
    return evicted;
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this._isDestroyed = true;
    deferResourceDestroy(this._device, this._cameraBuffer);
    deferResourceDestroy(this._device, this._tileBuffer);
    this._slotByKey.clear();
    this._freeSlots.length = 0;
    this._nextFreshSlot = 0;
    this._cameraDirtyStart = this._cameraStaging.byteLength;
    this._cameraDirtyEnd = 0;
    this._tileDirtyStart = this._tileStaging.byteLength;
    this._tileDirtyEnd = 0;
  }

  private _createSlab(label: string, size: number): GPUBuffer {
    const usage =
      typeof GPUBufferUsage !== "undefined"
        ? GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        : 0x0048;
    return this._device.createBuffer({
      label,
      size,
      usage,
    });
  }

  private _acquireSlot(slotKey: string): number {
    const existing = this._slotByKey.get(slotKey);
    if (existing !== undefined) {
      return existing;
    }
    let slot: number;
    if (this._freeSlots.length > 0) {
      slot = this._freeSlots.pop()!;
    } else {
      if (this._nextFreshSlot >= this._capacity) {
        this._grow();
      }
      slot = this._nextFreshSlot++;
    }
    this._slotByKey.set(slotKey, slot);
    return slot;
  }

  private _grow(): void {
    // Flush pending writes to the old slabs first so draws already encoded
    // before this growth see valid uniform bytes when submitted.
    this.flush();

    const nextCapacity = this._capacity * 2;
    const oldCam = this._cameraBuffer;
    const oldTile = this._tileBuffer;
    const oldCamStaging = this._cameraStaging;
    const oldTileStaging = this._tileStaging;
    const nextCamBytes = nextCapacity * this._cameraStride;
    const nextTileBytes = nextCapacity * this._tileStride;

    this._cameraBuffer = this._createSlab(
      `Globe tile camera slot slab (${nextCapacity})`,
      nextCamBytes,
    );
    this._tileBuffer = this._createSlab(
      `Globe tile uniform slot slab (${nextCapacity})`,
      nextTileBytes,
    );
    this._cameraStaging = new Uint8Array(nextCamBytes);
    this._tileStaging = new Uint8Array(nextTileBytes);
    this._cameraStaging.set(oldCamStaging);
    this._tileStaging.set(oldTileStaging);
    const activeCamBytes = Math.min(
      nextCamBytes,
      this._nextFreshSlot * this._cameraStride,
    );
    const activeTileBytes = Math.min(
      nextTileBytes,
      this._nextFreshSlot * this._tileStride,
    );
    this._cameraDirtyStart = activeCamBytes > 0 ? 0 : nextCamBytes;
    this._cameraDirtyEnd = activeCamBytes;
    this._tileDirtyStart = activeTileBytes > 0 ? 0 : nextTileBytes;
    this._tileDirtyEnd = activeTileBytes;

    this._capacity = nextCapacity;
    this._generation++;
    deferResourceDestroy(this._device, oldCam);
    deferResourceDestroy(this._device, oldTile);
  }
}
