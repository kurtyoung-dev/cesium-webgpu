import {
  Cartesian3,
  defined,
  Matrix3,
  OrientedBoundingBox,
} from "@cesium/core";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmAccelerationEnabled,
  isCesiumWasmReady,
  isCesiumWasmRelaxedSimdActive,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

const ERR_SENTINEL = 0xffffffff;

// Precomputed 8-bit popcount lookup table for JS fallback
const POPCNT_U8 = new Uint8Array(256);
for (let i = 1; i < 256; i++) {
  POPCNT_U8[i] = POPCNT_U8[i >> 1] + (i & 1);
}

/**
 * Bridge for WASM SIMD 3D Tiles 1.1 implicit-availability bitstream popcount/rank
 * tables (`u8x16_popcnt`) and `OrientedBoundingBox.fromPoints` 3x3 symmetric
 * Jacobi eigensolver.
 *
 * @private
 */
class WasmImplicitTilesBridge {
  constructor() {
    this._arenaSlot = WasmArenaSlot.IMPLICIT_TILES;
    this._bitstreamByteThreshold = 64;
    this._obbPointThreshold = 32;
    this._lastWasmUsed = false;
    this._popcountCalls = 0;
    this._obbCalls = 0;
    this._isDestroyed = false;
  }

  get threshold() {
    return this._bitstreamByteThreshold;
  }

  set threshold(value) {
    this._bitstreamByteThreshold = value;
  }

  get obbPointThreshold() {
    return this._obbPointThreshold;
  }

  set obbPointThreshold(value) {
    this._obbPointThreshold = value;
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
    return loadCesiumWasm("implicit-tiles", glueUrlOverride);
  }

  /**
   * Count 1-bits in `[0..lengthBits)` and optionally populate 512-bit (`64`-byte)
   * cumulative rank checkpoints for `O(1)` rank queries.
   *
   * @param {Uint8Array} bitstream
   * @param {number} lengthBits
   * @param {Uint32Array} [outRankBlocks]
   * @returns {number}
   */
  count1Bits(bitstream, lengthBits, outRankBlocks) {
    this._popcountCalls++;
    if (lengthBits <= 0 || !defined(bitstream) || bitstream.length === 0) {
      this._lastWasmUsed = false;
      return 0;
    }

    const neededBytes = Math.ceil(lengthBits / 8);
    const rankBlocksLen = defined(outRankBlocks) ? outRankBlocks.length : 0;

    if (this.wasmReady && neededBytes >= this._bitstreamByteThreshold) {
      const wasm = getCesiumWasm();
      if (
        defined(wasm) &&
        typeof wasm.bitstream_popcount_and_rank === "function"
      ) {
        const inBytes = align16(neededBytes);
        const rankBytes = rankBlocksLen > 0 ? align16(rankBlocksLen * 4) : 0;
        const ptr = allocFromSlot(wasm, this._arenaSlot, inBytes + rankBytes);
        if (ptr !== 0) {
          try {
            const mem = getCesiumWasmMemory();
            if (defined(mem)) {
              const inPtr = ptr;
              const rankPtr = rankBlocksLen > 0 ? ptr + inBytes : 0;
              new Uint8Array(mem.buffer, inPtr, neededBytes).set(
                bitstream.subarray(0, neededBytes),
              );
              const count =
                wasm.bitstream_popcount_and_rank(
                  inPtr,
                  neededBytes,
                  lengthBits,
                  rankPtr,
                  rankBlocksLen,
                ) >>> 0;
              if (count !== ERR_SENTINEL) {
                if (rankBlocksLen > 0) {
                  outRankBlocks.set(
                    new Uint32Array(
                      getCesiumWasmMemory().buffer,
                      rankPtr,
                      rankBlocksLen,
                    ),
                  );
                }
                this._lastWasmUsed = true;
                return count;
              }
            }
          } catch {
            // Fall through to JS LUT popcount
          }
        }
      }
    } else if (!this._isDestroyed && !isCesiumWasmReady()) {
      void this.loadWasm();
    }

    this._lastWasmUsed = false;
    return this._count1BitsJS(bitstream, lengthBits, outRankBlocks);
  }

  /** @private */
  _count1BitsJS(bitstream, lengthBits, outRankBlocks) {
    const fullBytes = lengthBits >> 3;
    const remBits = lengthBits & 7;
    let total = 0;
    let blockIdx = 0;
    for (let i = 0; i < fullBytes; i++) {
      if (
        (i & 63) === 0 &&
        defined(outRankBlocks) &&
        blockIdx < outRankBlocks.length
      ) {
        outRankBlocks[blockIdx++] = total;
      }
      total += POPCNT_U8[bitstream[i]];
    }
    if (remBits > 0) {
      if (
        (fullBytes & 63) === 0 &&
        defined(outRankBlocks) &&
        blockIdx < outRankBlocks.length
      ) {
        outRankBlocks[blockIdx] = total;
      }
      const mask = (1 << remBits) - 1;
      total += POPCNT_U8[bitstream[fullBytes] & mask];
    }
    return total;
  }

  /**
   * Compute `OrientedBoundingBox` center + halfAxes via WASM 3x3 Jacobi eigensolver
   * when `positions.length >= obbPointThreshold`. Returns `true` when WASM populated
   * `result`, or `false` so caller runs its JS implementation.
   *
   * @param {Cartesian3[]} positions
   * @param {object} result OrientedBoundingBox instance with `center` and `halfAxes`
   * @returns {boolean}
   */
  computeObbFromPoints(positions, result) {
    this._obbCalls++;
    if (!defined(positions) || positions.length < this._obbPointThreshold) {
      if (!this._isDestroyed && !isCesiumWasmReady()) {
        void this.loadWasm();
      }
      this._lastWasmUsed = false;
      return false;
    }

    if (!this.wasmReady) {
      void this.loadWasm();
      this._lastWasmUsed = false;
      return false;
    }

    const wasm = getCesiumWasm();
    if (!defined(wasm) || typeof wasm.obb_from_points_f64 !== "function") {
      this._lastWasmUsed = false;
      return false;
    }

    const count = positions.length;
    const ptsBytes = align16(count * 24);
    const outBytes = align16(12 * 8);
    const ptr = allocFromSlot(wasm, this._arenaSlot, ptsBytes + outBytes);
    if (ptr === 0) {
      this._lastWasmUsed = false;
      return false;
    }

    try {
      const mem = getCesiumWasmMemory();
      if (!defined(mem)) {
        this._lastWasmUsed = false;
        return false;
      }
      const ptsPtr = ptr;
      const outPtr = ptr + ptsBytes;
      const f64In = new Float64Array(mem.buffer, ptsPtr, count * 3);
      for (let i = 0; i < count; i++) {
        const p = positions[i];
        f64In[i * 3] = p.x;
        f64In[i * 3 + 1] = p.y;
        f64In[i * 3 + 2] = p.z;
      }

      const status = wasm.obb_from_points_f64(ptsPtr, count, outPtr) >>> 0;
      if (status !== 1) {
        this._lastWasmUsed = false;
        return false;
      }

      const out = new Float64Array(getCesiumWasmMemory().buffer, outPtr, 12);
      result.center = Cartesian3.fromElements(
        out[0],
        out[1],
        out[2],
        result.center,
      );
      result.halfAxes = Matrix3.unpack(out, 3, result.halfAxes);
      this._lastWasmUsed = true;
      return true;
    } catch {
      this._lastWasmUsed = false;
      return false;
    }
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
      threshold: this._bitstreamByteThreshold,
      obbPointThreshold: this._obbPointThreshold,
      lastWasmUsed: this._lastWasmUsed,
      popcountCalls: this._popcountCalls,
      obbCalls: this._obbCalls,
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

let _sharedImplicitTilesBridge = null;

function getSharedWasmImplicitTilesBridge() {
  if (
    _sharedImplicitTilesBridge === null ||
    _sharedImplicitTilesBridge.isDestroyed()
  ) {
    _sharedImplicitTilesBridge = new WasmImplicitTilesBridge();
  }
  return _sharedImplicitTilesBridge;
}

OrientedBoundingBox._wasmFromPointsHook = (positions, result) =>
  isCesiumWasmAccelerationEnabled() &&
  getSharedWasmImplicitTilesBridge().computeObbFromPoints(positions, result);

export { WasmImplicitTilesBridge, getSharedWasmImplicitTilesBridge, POPCNT_U8 };
export default WasmImplicitTilesBridge;
