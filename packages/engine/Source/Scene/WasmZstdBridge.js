import { defined, RuntimeError } from "@cesium/core";
import { registerPMTilesZstdDecompressor } from "../Core/PMTilesHydroCodec.js";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  isCesiumWasmRelaxedSimdActive,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

const ERR_INVALID = 0xffffffff;
const ERR_DST_TOO_SMALL = 0xfffffffe;
const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_LOW = 0x184d2a50;
const SKIPPABLE_HIGH = 0x184d2a5f;
const MAX_DECOMPRESSED_BYTES = 128 * 1024 * 1024;

function getNodeZlibZstd() {
  const g = globalThis;
  const zlib = g.process?.getBuiltinModule?.("node:zlib");
  if (defined(zlib) && typeof zlib.zstdDecompress === "function") {
    return zlib;
  }
  return undefined;
}

/**
 * Pure-JS fallback decoder for uncompressed (Raw) and RLE Zstandard frames,
 * used when `cesium_wasm`, `DecompressionStream("zstd")`, and `node:zlib`
 * are all unavailable.
 * @private
 */
function decodeSimpleZstdFramesJS(bytes) {
  const chunks = [];
  let pos = 0;
  let totalLen = 0;

  while (pos < bytes.byteLength) {
    if (pos + 4 > bytes.byteLength) {
      throw new RuntimeError("Truncated Zstandard frame magic.");
    }
    const magic =
      (bytes[pos] |
        (bytes[pos + 1] << 8) |
        (bytes[pos + 2] << 16) |
        (bytes[pos + 3] << 24)) >>>
      0;
    if (magic >= SKIPPABLE_LOW && magic <= SKIPPABLE_HIGH) {
      if (pos + 8 > bytes.byteLength) {
        throw new RuntimeError("Truncated Zstandard skippable frame.");
      }
      const skipLen =
        (bytes[pos + 4] |
          (bytes[pos + 5] << 8) |
          (bytes[pos + 6] << 16) |
          (bytes[pos + 7] << 24)) >>>
        0;
      pos += 8 + skipLen;
      continue;
    }
    if (magic !== ZSTD_MAGIC || pos + 5 > bytes.byteLength) {
      throw new RuntimeError("Invalid Zstandard frame header.");
    }
    const fhd = bytes[pos + 4];
    const fcsFlag = (fhd >> 6) & 3;
    const singleSegment = ((fhd >> 5) & 1) !== 0;
    const hasChecksum = ((fhd >> 2) & 1) !== 0;
    const dictFlag = fhd & 3;
    pos += 5;
    if (!singleSegment) {
      pos += 1;
    }
    const dictBytes =
      dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
    pos += dictBytes;
    const fcsBytes =
      fcsFlag === 0
        ? singleSegment
          ? 1
          : 0
        : fcsFlag === 1
          ? 2
          : fcsFlag === 2
            ? 4
            : 8;
    pos += fcsBytes;

    let lastBlock = false;
    while (!lastBlock) {
      if (pos + 3 > bytes.byteLength) {
        throw new RuntimeError("Truncated Zstandard block header.");
      }
      const bh = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
      pos += 3;
      lastBlock = (bh & 1) !== 0;
      const blockType = (bh >> 1) & 3;
      const blockSize = bh >>> 3;
      if (blockType === 0) {
        if (pos + blockSize > bytes.byteLength) {
          throw new RuntimeError("Truncated Zstandard raw block.");
        }
        chunks.push(bytes.subarray(pos, pos + blockSize));
        pos += blockSize;
        totalLen += blockSize;
      } else if (blockType === 1) {
        if (pos + 1 > bytes.byteLength) {
          throw new RuntimeError("Truncated Zstandard RLE block.");
        }
        const rle = new Uint8Array(blockSize);
        rle.fill(bytes[pos++]);
        chunks.push(rle);
        totalLen += blockSize;
      } else {
        throw new RuntimeError(
          "Compressed Zstandard block requires WASM zstd decoder.",
        );
      }
    }
    if (hasChecksum) {
      pos += 4;
    }
  }

  const out = new Uint8Array(totalLen);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return out;
}

/**
 * Bridge for pure-Rust WASM RFC 8878 Zstandard decompression (`zstd_decompress.rs`),
 * with async loading, dedicated `WasmArenaSlot.ZSTD`, and graceful fallback to
 * host `DecompressionStream("zstd")`, `node:zlib`, or Raw/RLE JS decoding.
 *
 * @private
 */
class WasmZstdBridge {
  constructor() {
    this._arenaSlot = WasmArenaSlot.ZSTD;
    this._threshold = 0;
    this._lastWasmUsed = false;
    this._decompressCount = 0;
    this._lastDecompressedBytes = 0;
    this._isDestroyed = false;
  }

  get threshold() {
    return this._threshold;
  }

  set threshold(value) {
    this._threshold = value;
  }

  get wasmReady() {
    return !this._isDestroyed && isCesiumWasmReady();
  }

  get simdActive() {
    return !this._isDestroyed && isCesiumWasmSimdActive();
  }

  get relaxedSimdActive() {
    return !this._isDestroyed && isCesiumWasmRelaxedSimdActive();
  }

  loadWasm(glueUrlOverride) {
    return loadCesiumWasm("zstd", glueUrlOverride);
  }

  /**
   * Synchronously decompress Zstandard bytes when WASM is already loaded.
   * Returns `null` when WASM is not yet ready or input exceeds limits.
   *
   * @param {Uint8Array} bytes
   * @returns {Uint8Array|null}
   */
  decompressSync(bytes) {
    if (!this.wasmReady) {
      return null;
    }
    const wasm = getCesiumWasm();
    if (!defined(wasm) || typeof wasm.zstd_decompress_into !== "function") {
      return null;
    }
    const srcLen = bytes.byteLength;
    if (srcLen === 0) {
      this._lastWasmUsed = true;
      this._decompressCount++;
      this._lastDecompressedBytes = 0;
      return new Uint8Array(0);
    }

    const srcAligned = align16(srcLen);
    let dstCap = Math.max(256, srcLen * 4);
    if (typeof wasm.zstd_frame_content_size === "function") {
      const hdrPtr = allocFromSlot(wasm, this._arenaSlot, srcAligned);
      if (hdrPtr !== 0) {
        const mem0 = getCesiumWasmMemory();
        if (defined(mem0)) {
          new Uint8Array(mem0.buffer, hdrPtr, srcLen).set(bytes);
          const declared = wasm.zstd_frame_content_size(hdrPtr, srcLen) >>> 0;
          if (declared !== ERR_INVALID && declared <= MAX_DECOMPRESSED_BYTES) {
            dstCap = Math.max(declared, 16);
          }
        }
      }
    }

    while (dstCap <= MAX_DECOMPRESSED_BYTES) {
      const dstAligned = align16(dstCap);
      const ptr = allocFromSlot(wasm, this._arenaSlot, srcAligned + dstAligned);
      if (ptr === 0) {
        return null;
      }
      const mem = getCesiumWasmMemory();
      if (!defined(mem)) {
        return null;
      }
      const srcPtr = ptr;
      const dstPtr = ptr + srcAligned;
      new Uint8Array(mem.buffer, srcPtr, srcLen).set(bytes);
      const res =
        wasm.zstd_decompress_into(srcPtr, srcLen, dstPtr, dstCap) >>> 0;
      if (res === ERR_DST_TOO_SMALL) {
        dstCap *= 2;
        continue;
      }
      if (res === ERR_INVALID) {
        throw new RuntimeError("Invalid Zstandard payload.");
      }
      const out = new Uint8Array(res);
      if (res > 0) {
        out.set(new Uint8Array(getCesiumWasmMemory().buffer, dstPtr, res));
      }
      this._lastWasmUsed = true;
      this._decompressCount++;
      this._lastDecompressedBytes = res;
      return out;
    }

    return null;
  }

  /**
   * Asynchronously decompress Zstandard bytes, opportunistically loading
   * `cesium_wasm` on cold start and falling back cleanly when WASM is unavailable.
   *
   * @param {Uint8Array} bytes
   * @returns {Promise<Uint8Array>}
   */
  async decompress(bytes) {
    const u8 =
      bytes instanceof Uint8Array
        ? bytes
        : new Uint8Array(bytes.buffer ?? bytes);

    if (!this._isDestroyed && u8.byteLength >= this._threshold) {
      if (!this.wasmReady) {
        await this.loadWasm();
      }
      if (this.wasmReady) {
        const out = this.decompressSync(u8);
        if (out !== null) {
          return out;
        }
      }
    }

    this._lastWasmUsed = false;
    this._decompressCount++;

    if (typeof DecompressionStream !== "undefined") {
      try {
        const ds = new DecompressionStream("zstd");
        const copy = new Uint8Array(u8.byteLength);
        copy.set(u8);
        const st = new Blob([copy]).stream().pipeThrough(ds);
        const ab = await new Response(st).arrayBuffer();
        const out = new Uint8Array(ab);
        this._lastDecompressedBytes = out.byteLength;
        return out;
      } catch {
        // Host browser does not support "zstd" format in DecompressionStream; continue fallback
      }
    }

    const zlib = getNodeZlibZstd();
    if (defined(zlib)) {
      const out = await new Promise((resolve, reject) => {
        zlib.zstdDecompress(u8, (err, res) => {
          if (err) {
            reject(new RuntimeError(err.message));
          } else {
            resolve(new Uint8Array(res.buffer, res.byteOffset, res.byteLength));
          }
        });
      });
      this._lastDecompressedBytes = out.byteLength;
      return out;
    }

    const jsOut = decodeSimpleZstdFramesJS(u8);
    this._lastDecompressedBytes = jsOut.byteLength;
    return jsOut;
  }

  freeBuffer() {
    const wasm = getCesiumWasm();
    if (defined(wasm)) {
      freeSlot(wasm, this._arenaSlot);
    }
  }

  free_buffer() {
    this.freeBuffer();
  }

  getDiagnostics() {
    return {
      wasmReady: this.wasmReady,
      simdActive: this.simdActive,
      relaxedSimdActive: this.relaxedSimdActive,
      arenaSlot: this._arenaSlot,
      threshold: this._threshold,
      lastWasmUsed: this._lastWasmUsed,
      decompressCount: this._decompressCount,
      lastDecompressedBytes: this._lastDecompressedBytes,
    };
  }

  isDestroyed() {
    return this._isDestroyed;
  }

  destroy() {
    if (this._isDestroyed) {
      return undefined;
    }
    this.freeBuffer();
    this._isDestroyed = true;
    return undefined;
  }
}

let _sharedZstdBridge = null;

function getSharedWasmZstdBridge() {
  if (_sharedZstdBridge === null || _sharedZstdBridge.isDestroyed()) {
    _sharedZstdBridge = new WasmZstdBridge();
  }
  return _sharedZstdBridge;
}

registerPMTilesZstdDecompressor((bytes) =>
  getSharedWasmZstdBridge().decompress(bytes),
);

export { WasmZstdBridge, getSharedWasmZstdBridge };
export default WasmZstdBridge;
