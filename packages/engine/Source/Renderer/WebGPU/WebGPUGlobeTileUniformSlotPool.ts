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
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";
import {
  CAMERA_UNIFORM_BYTES,
  TILE_UNIFORM_BYTES,
} from "./WebGPUGlobeSurfaceTypes.js";
import type { GPUBufferSlice } from "./WebGPUSharedTypes.js";

const DEFAULT_INITIAL_SLOTS = 256;
const UNIFORM_OFFSET_ALIGNMENT = 256;
// Coalesce adjacent dirty slots up to this clean-gap byte threshold before
// splitting into separate writeBuffer calls so sparse slots do not upload large
// clean regions in between.
const MAX_COALESCE_GAP_BYTES = 4096;
// Multi-span narrow dirty tracking per slot (covers disjoint mutating clusters
// such as sun/clock/water-time floats without falling back to full-stride flushes).
const MAX_DIRTY_SPANS = 4;
const SPAN_MERGE_GAP_FLOATS = 16; // merge clean gaps < 64 B into one span
const MAX_NARROW_TOTAL_BYTES = 384;
const FULL_SLOT_SPAN_SENTINEL = 255;

const scratchSpanStarts = new Uint16Array(MAX_DIRTY_SPANS);
const scratchSpanEnds = new Uint16Array(MAX_DIRTY_SPANS);
const scratchMergeStarts = new Uint16Array(MAX_DIRTY_SPANS * 2);
const scratchMergeEnds = new Uint16Array(MAX_DIRTY_SPANS * 2);

function collectSlotDirtySpans(
  dst: Float32Array,
  baseFloat: number,
  data: Float32Array,
  floatCount: number,
): number {
  let spanCount = 0;
  let totalBytes = 0;
  let i = 0;
  while (i < floatCount) {
    if (dst[baseFloat + i] === data[i]) {
      i++;
      continue;
    }
    const startFloat = i;
    dst[baseFloat + i] = data[i];
    let endFloat = i + 1;
    i++;
    while (i < floatCount) {
      if (dst[baseFloat + i] !== data[i]) {
        dst[baseFloat + i] = data[i];
        endFloat = i + 1;
        i++;
      } else {
        // Peek ahead up to SPAN_MERGE_GAP_FLOATS to coalesce tight clusters.
        let look = i + 1;
        const limit = Math.min(floatCount, i + SPAN_MERGE_GAP_FLOATS);
        while (look < limit && dst[baseFloat + look] === data[look]) {
          look++;
        }
        if (look < limit) {
          dst[baseFloat + look] = data[look];
          endFloat = look + 1;
          i = look + 1;
        } else {
          i = look;
          break;
        }
      }
    }
    const spanBytes = (endFloat - startFloat) << 2;
    totalBytes += spanBytes;
    if (spanCount >= MAX_DIRTY_SPANS || totalBytes > MAX_NARROW_TOTAL_BYTES) {
      // Copy remaining differences straight into staging and mark full-slot dirty.
      for (; i < floatCount; i++) {
        dst[baseFloat + i] = data[i];
      }
      return FULL_SLOT_SPAN_SENTINEL;
    }
    scratchSpanStarts[spanCount] = startFloat << 2;
    scratchSpanEnds[spanCount] = endFloat << 2;
    spanCount++;
  }
  return spanCount;
}

function recordSlotSpans(
  slot: number,
  newCount: number,
  slotDirty: Uint8Array,
  slotSpanCount: Uint8Array,
  slotSpanStarts: Uint16Array,
  slotSpanEnds: Uint16Array,
): void {
  const base = slot * MAX_DIRTY_SPANS;
  if (newCount === FULL_SLOT_SPAN_SENTINEL) {
    slotDirty[slot] = 1;
    slotSpanCount[slot] = FULL_SLOT_SPAN_SENTINEL;
    return;
  }
  if (slotDirty[slot] === 0) {
    slotDirty[slot] = 1;
    slotSpanCount[slot] = newCount;
    for (let k = 0; k < newCount; k++) {
      slotSpanStarts[base + k] = scratchSpanStarts[k];
      slotSpanEnds[base + k] = scratchSpanEnds[k];
    }
    return;
  }
  const existingCount = slotSpanCount[slot];
  if (existingCount === FULL_SLOT_SPAN_SENTINEL) {
    return;
  }
  // Merge existing sorted spans with newly collected sorted spans.
  let a = 0;
  let b = 0;
  let out = 0;
  let totalBytes = 0;
  const mergeGapBytes = SPAN_MERGE_GAP_FLOATS << 2;
  while (a < existingCount || b < newCount) {
    let s: number;
    let e: number;
    if (
      b >= newCount ||
      (a < existingCount && slotSpanStarts[base + a] <= scratchSpanStarts[b])
    ) {
      s = slotSpanStarts[base + a];
      e = slotSpanEnds[base + a];
      a++;
    } else {
      s = scratchSpanStarts[b];
      e = scratchSpanEnds[b];
      b++;
    }
    if (out > 0 && s <= scratchMergeEnds[out - 1] + mergeGapBytes) {
      if (e > scratchMergeEnds[out - 1]) {
        totalBytes += e - scratchMergeEnds[out - 1];
        scratchMergeEnds[out - 1] = e;
      }
    } else {
      scratchMergeStarts[out] = s;
      scratchMergeEnds[out] = e;
      totalBytes += e - s;
      out++;
    }
    if (out > MAX_DIRTY_SPANS || totalBytes > MAX_NARROW_TOTAL_BYTES) {
      slotSpanCount[slot] = FULL_SLOT_SPAN_SENTINEL;
      return;
    }
  }
  slotSpanCount[slot] = out;
  for (let k = 0; k < out; k++) {
    slotSpanStarts[base + k] = scratchMergeStarts[k];
    slotSpanEnds[base + k] = scratchMergeEnds[k];
  }
}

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
  private _cameraStagingF32: Float32Array;
  private _tileStagingF32: Float32Array;
  private _cameraStrideFloats: number;
  private _tileStrideFloats: number;
  private _cameraSlotDirty: Uint8Array;
  private _tileSlotDirty: Uint8Array;
  private _cameraSlotSpanCount: Uint8Array;
  private _cameraSlotSpanStarts: Uint16Array;
  private _cameraSlotSpanEnds: Uint16Array;
  private _tileSlotSpanCount: Uint8Array;
  private _tileSlotSpanStarts: Uint16Array;
  private _tileSlotSpanEnds: Uint16Array;
  private _cameraSlotInitialized: Uint8Array;
  private _tileSlotInitialized: Uint8Array;
  private _cameraDirtySlotMin: number;
  private _cameraDirtySlotMax: number = -1;
  private _tileDirtySlotMin: number;
  private _tileDirtySlotMax: number = -1;
  private _cameraSlices: Array<GPUBufferSlice | undefined>;
  private _tileSlices: Array<GPUBufferSlice | undefined>;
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
    this._cameraStrideFloats = this._cameraStride >>> 2;
    this._tileStrideFloats = this._tileStride >>> 2;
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
    this._cameraStagingF32 = new Float32Array(this._cameraStaging.buffer);
    this._tileStagingF32 = new Float32Array(this._tileStaging.buffer);
    this._cameraSlotDirty = new Uint8Array(this._capacity);
    this._tileSlotDirty = new Uint8Array(this._capacity);
    this._cameraSlotSpanCount = new Uint8Array(this._capacity);
    this._cameraSlotSpanStarts = new Uint16Array(
      this._capacity * MAX_DIRTY_SPANS,
    );
    this._cameraSlotSpanEnds = new Uint16Array(
      this._capacity * MAX_DIRTY_SPANS,
    );
    this._tileSlotSpanCount = new Uint8Array(this._capacity);
    this._tileSlotSpanStarts = new Uint16Array(
      this._capacity * MAX_DIRTY_SPANS,
    );
    this._tileSlotSpanEnds = new Uint16Array(this._capacity * MAX_DIRTY_SPANS);
    this._cameraSlotInitialized = new Uint8Array(this._capacity);
    this._tileSlotInitialized = new Uint8Array(this._capacity);
    this._cameraDirtySlotMin = this._capacity;
    this._tileDirtySlotMin = this._capacity;
    this._cameraSlices = new Array(this._capacity);
    this._tileSlices = new Array(this._capacity);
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

  hasInitializedSlot(slotKey: string): boolean {
    const slot = this._slotByKey.get(slotKey);
    return (
      slot !== undefined &&
      this._cameraSlotInitialized[slot] !== 0 &&
      this._tileSlotInitialized[slot] !== 0
    );
  }

  patchCameraSlotFloat(
    slotKey: string,
    floatIndex: number,
    value: number,
  ): boolean {
    const slot = this._slotByKey.get(slotKey);
    if (slot === undefined || this._cameraSlotInitialized[slot] === 0) {
      return false;
    }
    const baseFloat = slot * this._cameraStrideFloats;
    const dst = this._cameraStagingF32;
    if (dst[baseFloat + floatIndex] !== value) {
      dst[baseFloat + floatIndex] = value;
      scratchSpanStarts[0] = floatIndex << 2;
      scratchSpanEnds[0] = (floatIndex + 1) << 2;
      recordSlotSpans(
        slot,
        1,
        this._cameraSlotDirty,
        this._cameraSlotSpanCount,
        this._cameraSlotSpanStarts,
        this._cameraSlotSpanEnds,
      );
      if (slot < this._cameraDirtySlotMin) {
        this._cameraDirtySlotMin = slot;
      }
      if (slot > this._cameraDirtySlotMax) {
        this._cameraDirtySlotMax = slot;
      }
    }
    return true;
  }

  patchTileSlotFloat(
    slotKey: string,
    floatIndex: number,
    value: number,
  ): boolean {
    const slot = this._slotByKey.get(slotKey);
    if (slot === undefined || this._tileSlotInitialized[slot] === 0) {
      return false;
    }
    const baseFloat = slot * this._tileStrideFloats;
    const dst = this._tileStagingF32;
    if (dst[baseFloat + floatIndex] !== value) {
      dst[baseFloat + floatIndex] = value;
      scratchSpanStarts[0] = floatIndex << 2;
      scratchSpanEnds[0] = (floatIndex + 1) << 2;
      recordSlotSpans(
        slot,
        1,
        this._tileSlotDirty,
        this._tileSlotSpanCount,
        this._tileSlotSpanStarts,
        this._tileSlotSpanEnds,
      );
      if (slot < this._tileDirtySlotMin) {
        this._tileDirtySlotMin = slot;
      }
      if (slot > this._tileDirtySlotMax) {
        this._tileDirtySlotMax = slot;
      }
    }
    return true;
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
      const floatCount = bytesToWrite >>> 2;
      const baseFloat = slot * this._cameraStrideFloats;
      const dst = this._cameraStagingF32;
      let spanCount: number;
      if (this._cameraSlotInitialized[slot] === 0) {
        dst.set(
          floatCount === data.length ? data : data.subarray(0, floatCount),
          baseFloat,
        );
        this._cameraSlotInitialized[slot] = 1;
        spanCount = FULL_SLOT_SPAN_SENTINEL;
      } else {
        spanCount = collectSlotDirtySpans(dst, baseFloat, data, floatCount);
      }
      if (spanCount > 0) {
        recordSlotSpans(
          slot,
          spanCount,
          this._cameraSlotDirty,
          this._cameraSlotSpanCount,
          this._cameraSlotSpanStarts,
          this._cameraSlotSpanEnds,
        );
        if (slot < this._cameraDirtySlotMin) {
          this._cameraDirtySlotMin = slot;
        }
        if (slot > this._cameraDirtySlotMax) {
          this._cameraDirtySlotMax = slot;
        }
      }
    }
    let slice = this._cameraSlices[slot];
    if (!slice || slice.size !== byteSize) {
      slice = { buffer: this._cameraBuffer, offset, size: byteSize };
      this._cameraSlices[slot] = slice;
    }
    return slice;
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
      const floatCount = bytesToWrite >>> 2;
      const baseFloat = slot * this._tileStrideFloats;
      const dst = this._tileStagingF32;
      let spanCount: number;
      if (this._tileSlotInitialized[slot] === 0) {
        dst.set(
          floatCount === data.length ? data : data.subarray(0, floatCount),
          baseFloat,
        );
        this._tileSlotInitialized[slot] = 1;
        spanCount = FULL_SLOT_SPAN_SENTINEL;
      } else {
        spanCount = collectSlotDirtySpans(dst, baseFloat, data, floatCount);
      }
      if (spanCount > 0) {
        recordSlotSpans(
          slot,
          spanCount,
          this._tileSlotDirty,
          this._tileSlotSpanCount,
          this._tileSlotSpanStarts,
          this._tileSlotSpanEnds,
        );
        if (slot < this._tileDirtySlotMin) {
          this._tileDirtySlotMin = slot;
        }
        if (slot > this._tileDirtySlotMax) {
          this._tileDirtySlotMax = slot;
        }
      }
    }
    let slice = this._tileSlices[slot];
    if (!slice || slice.size !== byteSize) {
      slice = { buffer: this._tileBuffer, offset, size: byteSize };
      this._tileSlices[slot] = slice;
    }
    return slice;
  }

  private _flushDirtySlots(
    buffer: GPUBuffer,
    staging: Uint8Array,
    dirtyFlags: Uint8Array,
    stride: number,
    minSlot: number,
    maxSlot: number,
    slotSpanCount: Uint8Array,
    slotSpanStarts: Uint16Array,
    slotSpanEnds: Uint16Array,
  ): void {
    const stagingBuf = staging.buffer as ArrayBuffer;
    const stagingOff = staging.byteOffset;

    const maxGapSlots = Math.max(
      1,
      Math.floor(MAX_COALESCE_GAP_BYTES / stride),
    );
    let runStart = -1;
    let runEnd = -1;

    const flushFullRun = (): void => {
      if (runStart < 0) {
        return;
      }
      const byteStart = runStart * stride;
      const byteLen = (runEnd - runStart + 1) * stride;
      stageFrameBufferWrite(
        this._device,
        buffer,
        byteStart,
        stagingBuf,
        stagingOff + byteStart,
        byteLen,
      );
      runStart = -1;
      runEnd = -1;
    };

    for (let s = minSlot; s <= maxSlot; s++) {
      if (dirtyFlags[s] === 0) {
        continue;
      }
      dirtyFlags[s] = 0;
      const count = slotSpanCount[s];
      slotSpanCount[s] = 0;
      if (count > 0 && count <= MAX_DIRTY_SPANS) {
        const base = s * MAX_DIRTY_SPANS;
        const slotBaseByte = s * stride;
        for (let k = 0; k < count; k++) {
          const subStart = slotSpanStarts[base + k];
          const subLen = slotSpanEnds[base + k] - subStart;
          if (subLen > 0) {
            const byteStart = slotBaseByte + subStart;
            stageFrameBufferWrite(
              this._device,
              buffer,
              byteStart,
              stagingBuf,
              stagingOff + byteStart,
              subLen,
            );
          }
        }
        continue;
      }
      if (runStart < 0) {
        runStart = s;
        runEnd = s;
      } else if (s - runEnd - 1 <= maxGapSlots) {
        runEnd = s;
      } else {
        flushFullRun();
        runStart = s;
        runEnd = s;
      }
    }
    flushFullRun();
  }

  /**
   * Flushes coalesced dirty spans for camera and tile slabs while splitting
   * large clean gaps so sparse active tiles never upload unused slab regions.
   */
  flush(): void {
    if (this._isDestroyed) {
      return;
    }
    if (this._cameraDirtySlotMax >= this._cameraDirtySlotMin) {
      this._flushDirtySlots(
        this._cameraBuffer,
        this._cameraStaging,
        this._cameraSlotDirty,
        this._cameraStride,
        this._cameraDirtySlotMin,
        this._cameraDirtySlotMax,
        this._cameraSlotSpanCount,
        this._cameraSlotSpanStarts,
        this._cameraSlotSpanEnds,
      );
      this._cameraDirtySlotMin = this._capacity;
      this._cameraDirtySlotMax = -1;
    }
    if (this._tileDirtySlotMax >= this._tileDirtySlotMin) {
      this._flushDirtySlots(
        this._tileBuffer,
        this._tileStaging,
        this._tileSlotDirty,
        this._tileStride,
        this._tileDirtySlotMin,
        this._tileDirtySlotMax,
        this._tileSlotSpanCount,
        this._tileSlotSpanStarts,
        this._tileSlotSpanEnds,
      );
      this._tileDirtySlotMin = this._capacity;
      this._tileDirtySlotMax = -1;
    }
  }

  evictStaleTiles(activeTileKeys: Set<string>): number {
    let evicted = 0;
    for (const [slotKey, slotIndex] of this._slotByKey) {
      const baseKey = extractBaseTileKey(slotKey);
      if (!activeTileKeys.has(baseKey)) {
        this._slotByKey.delete(slotKey);
        this._freeSlots.push(slotIndex);
        this._cameraSlotInitialized[slotIndex] = 0;
        this._tileSlotInitialized[slotIndex] = 0;
        this._cameraSlotDirty[slotIndex] = 0;
        this._tileSlotDirty[slotIndex] = 0;
        this._cameraSlotSpanCount[slotIndex] = 0;
        this._tileSlotSpanCount[slotIndex] = 0;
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
    this._cameraDirtySlotMin = this._capacity;
    this._cameraDirtySlotMax = -1;
    this._tileDirtySlotMin = this._capacity;
    this._tileDirtySlotMax = -1;
    this._cameraSlices.length = 0;
    this._tileSlices.length = 0;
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

    const oldCamInit = this._cameraSlotInitialized;
    const oldTileInit = this._tileSlotInitialized;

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
    this._cameraStagingF32 = new Float32Array(this._cameraStaging.buffer);
    this._tileStagingF32 = new Float32Array(this._tileStaging.buffer);
    this._cameraSlotDirty = new Uint8Array(nextCapacity);
    this._tileSlotDirty = new Uint8Array(nextCapacity);
    this._cameraSlotSpanCount = new Uint8Array(nextCapacity);
    this._cameraSlotSpanStarts = new Uint16Array(
      nextCapacity * MAX_DIRTY_SPANS,
    );
    this._cameraSlotSpanEnds = new Uint16Array(nextCapacity * MAX_DIRTY_SPANS);
    this._tileSlotSpanCount = new Uint8Array(nextCapacity);
    this._tileSlotSpanStarts = new Uint16Array(nextCapacity * MAX_DIRTY_SPANS);
    this._tileSlotSpanEnds = new Uint16Array(nextCapacity * MAX_DIRTY_SPANS);
    this._cameraSlotInitialized = new Uint8Array(nextCapacity);
    this._tileSlotInitialized = new Uint8Array(nextCapacity);
    this._cameraSlotInitialized.set(oldCamInit);
    this._tileSlotInitialized.set(oldTileInit);
    this._cameraSlices = new Array(nextCapacity);
    this._tileSlices = new Array(nextCapacity);

    this._cameraDirtySlotMin = nextCapacity;
    this._cameraDirtySlotMax = -1;
    this._tileDirtySlotMin = nextCapacity;
    this._tileDirtySlotMax = -1;
    for (let s = 0; s < this._nextFreshSlot; s++) {
      if (this._cameraSlotInitialized[s]) {
        this._cameraSlotDirty[s] = 1;
        this._cameraSlotSpanCount[s] = FULL_SLOT_SPAN_SENTINEL;
        if (s < this._cameraDirtySlotMin) {
          this._cameraDirtySlotMin = s;
        }
        if (s > this._cameraDirtySlotMax) {
          this._cameraDirtySlotMax = s;
        }
      }
      if (this._tileSlotInitialized[s]) {
        this._tileSlotDirty[s] = 1;
        this._tileSlotSpanCount[s] = FULL_SLOT_SPAN_SENTINEL;
        if (s < this._tileDirtySlotMin) {
          this._tileDirtySlotMin = s;
        }
        if (s > this._tileDirtySlotMax) {
          this._tileDirtySlotMax = s;
        }
      }
    }

    this._capacity = nextCapacity;
    this._generation++;
    deferResourceDestroy(this._device, oldCam);
    deferResourceDestroy(this._device, oldTile);
  }
}
