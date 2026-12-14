/// <reference types="@webgpu/types" />
/**
 * Batched per-frame uniform and small-buffer staging ring.
 *
 * Coalesces single-write-per-frame uniform updates from multiple renderers
 * into one `GPUQueue.writeBuffer` call per frame followed by GPU-side
 * `copyBufferToBuffer` transfers submitted first in the frame's command
 * buffer list. Reduces cross-process IPC and staging-belt overhead on
 * Firefox (`wgpu-core`) and Chromium (`Dawn`) without changing bind groups
 * or shader layouts.
 *
 * @module WebGPUFrameUploadRing
 * @private
 */

import { deferResourceDestroy } from "./WebGPUDeferredResourceDestroy.js";

const INITIAL_PAGE_BYTES = 256 * 1024;
const MAX_SINGLE_STAGE_BYTES = 256 * 1024;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const RING_PAGE_COUNT = 3;

interface StagedCopy {
  dst: GPUBuffer;
  dstOffset: number;
  srcOffset: number;
  size: number;
}

const activeRingByDevice = new WeakMap<GPUDevice, WebGPUFrameUploadRing>();

/**
 * Registers the active frame upload ring for `device` while a frame is open.
 */
export function registerActiveFrameUploadRing(
  device: GPUDevice,
  ring: WebGPUFrameUploadRing,
): void {
  activeRingByDevice.set(device, ring);
}

/**
 * Unregisters `ring` for `device` if it is currently active.
 */
export function unregisterActiveFrameUploadRing(
  device: GPUDevice,
  ring: WebGPUFrameUploadRing,
): void {
  if (activeRingByDevice.get(device) === ring) {
    activeRingByDevice.delete(device);
  }
}

/**
 * Stages a buffer write into the active frame upload ring when available,
 * falling back directly to `device.queue.writeBuffer` outside an active frame
 * or for oversized/unaligned transfers. A ring is active only for a context
 * created with the `frameUploadRing` option; without one every call is a
 * direct queue write.
 *
 * Only call this for buffers whose contents are written once before GPU passes
 * in the current frame consume them (e.g. per-frame uniform buffers and slot
 * slabs).
 */
export function stageFrameBufferWrite(
  device: GPUDevice,
  dst: GPUBuffer,
  dstOffset: number,
  data: ArrayBufferLike | ArrayBufferView,
  dataOffset: number = 0,
  byteLength?: number,
): void {
  const ring = activeRingByDevice.get(device);
  if (ring && ring.tryStage(dst, dstOffset, data, dataOffset, byteLength)) {
    return;
  }
  if (ArrayBuffer.isView(data)) {
    if (dataOffset === 0 && byteLength === undefined) {
      // A whole view goes to the queue as the view itself, which is the call
      // a direct write of it makes.
      device.queue.writeBuffer(
        dst,
        dstOffset,
        data as ArrayBufferView<ArrayBuffer>,
      );
      return;
    }
    device.queue.writeBuffer(
      dst,
      dstOffset,
      data.buffer as ArrayBuffer,
      data.byteOffset + dataOffset,
      byteLength ?? data.byteLength - dataOffset,
    );
  } else {
    device.queue.writeBuffer(
      dst,
      dstOffset,
      data as ArrayBuffer,
      dataOffset,
      byteLength,
    );
  }
}

export class WebGPUFrameUploadRing {
  private readonly _device: GPUDevice;
  private readonly _pages: Array<GPUBuffer | null> = new Array(
    RING_PAGE_COUNT,
  ).fill(null);
  private readonly _pageSizes: number[] = new Array(RING_PAGE_COUNT).fill(0);
  private _pageIndex = 0;
  private _cpuStaging: Uint8Array<ArrayBuffer> = new Uint8Array(
    INITIAL_PAGE_BYTES,
  );
  private _usedBytes = 0;
  private readonly _copies: StagedCopy[] = [];
  private _copyCount = 0;
  private _active = false;
  private _isDestroyed = false;

  constructor(device: GPUDevice) {
    this._device = device;
  }

  get active(): boolean {
    return this._active && !this._isDestroyed;
  }

  get pendingCopyCount(): number {
    return this._copyCount;
  }

  beginFrame(): void {
    if (
      this._isDestroyed ||
      typeof this._device.createBuffer !== "function" ||
      typeof this._device.createCommandEncoder !== "function"
    ) {
      return;
    }
    this._usedBytes = 0;
    this._copyCount = 0;
    this._active = true;
    registerActiveFrameUploadRing(this._device, this);
  }

  endFrame(): void {
    this._active = false;
    this._usedBytes = 0;
    this._copyCount = 0;
    unregisterActiveFrameUploadRing(this._device, this);
  }

  tryStage(
    dst: GPUBuffer,
    dstOffset: number,
    data: ArrayBufferLike | ArrayBufferView,
    dataOffset: number = 0,
    byteLength?: number,
  ): boolean {
    if (!this._active || this._isDestroyed) {
      return false;
    }
    const isView = ArrayBuffer.isView(data);
    const totalSrcBytes = data.byteLength;
    const size = byteLength ?? totalSrcBytes - dataOffset;
    if (
      size <= 0 ||
      size > MAX_SINGLE_STAGE_BYTES ||
      (size & 3) !== 0 ||
      (dstOffset & 3) !== 0
    ) {
      return false;
    }
    const srcOffset = (this._usedBytes + 3) & ~3;
    const nextUsed = srcOffset + size;
    if (nextUsed > MAX_PAGE_BYTES) {
      return false;
    }
    if (nextUsed > this._cpuStaging.byteLength) {
      let cap = this._cpuStaging.byteLength;
      while (cap < nextUsed) {
        cap = Math.min(MAX_PAGE_BYTES, cap * 2);
      }
      const grown = new Uint8Array(cap);
      grown.set(this._cpuStaging.subarray(0, this._usedBytes), 0);
      this._cpuStaging = grown;
    }
    const srcView = isView
      ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size)
      : new Uint8Array(data, dataOffset, size);
    this._cpuStaging.set(srcView, srcOffset);
    this._usedBytes = nextUsed;

    if (this._copyCount < this._copies.length) {
      const slot = this._copies[this._copyCount];
      slot.dst = dst;
      slot.dstOffset = dstOffset;
      slot.srcOffset = srcOffset;
      slot.size = size;
    } else {
      this._copies.push({ dst, dstOffset, srcOffset, size });
    }
    this._copyCount++;
    return true;
  }

  /**
   * Flushes all staged buffer copies into one `queue.writeBuffer` and one
   * preamble `GPUCommandBuffer` ready to prepend to `queue.submit()`.
   */
  flushToCommandBuffer(): GPUCommandBuffer | null {
    if (this._isDestroyed || this._copyCount === 0 || this._usedBytes === 0) {
      this._usedBytes = 0;
      this._copyCount = 0;
      return null;
    }
    if (
      typeof this._device.createBuffer !== "function" ||
      typeof this._device.createCommandEncoder !== "function"
    ) {
      this._usedBytes = 0;
      this._copyCount = 0;
      return null;
    }

    const idx = this._pageIndex;
    this._pageIndex = (this._pageIndex + 1) % RING_PAGE_COUNT;

    const requiredBytes = (this._usedBytes + 3) & ~3;
    let pageBuf = this._pages[idx];
    if (!pageBuf || this._pageSizes[idx] < requiredBytes) {
      if (pageBuf) {
        deferResourceDestroy(this._device, pageBuf);
      }
      let allocSize = Math.max(INITIAL_PAGE_BYTES, this._pageSizes[idx] || 0);
      while (allocSize < requiredBytes) {
        allocSize = Math.min(MAX_PAGE_BYTES, allocSize * 2);
      }
      pageBuf = this._device.createBuffer({
        label: `FrameUploadRing Page ${idx}`,
        size: allocSize,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      this._pages[idx] = pageBuf;
      this._pageSizes[idx] = allocSize;
    }

    this._device.queue.writeBuffer(
      pageBuf,
      0,
      this._cpuStaging.buffer,
      this._cpuStaging.byteOffset,
      requiredBytes,
    );

    const encoder = this._device.createCommandEncoder({
      label: "FrameUploadRing Copy Pass",
    });
    for (let i = 0; i < this._copyCount; i++) {
      const c = this._copies[i];
      encoder.copyBufferToBuffer(
        pageBuf,
        c.srcOffset,
        c.dst,
        c.dstOffset,
        c.size,
      );
    }
    this._usedBytes = 0;
    this._copyCount = 0;
    return encoder.finish();
  }

  destroy(): void {
    if (this._isDestroyed) {
      return;
    }
    this.endFrame();
    this._isDestroyed = true;
    for (let i = 0; i < this._pages.length; i++) {
      const buf = this._pages[i];
      if (buf) {
        deferResourceDestroy(this._device, buf);
        this._pages[i] = null;
      }
      this._pageSizes[i] = 0;
    }
    this._copies.length = 0;
  }
}

export default WebGPUFrameUploadRing;
