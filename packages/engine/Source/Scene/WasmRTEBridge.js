import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

/**
 * JavaScript bridge for WASM-accelerated batch RTE encoding.
 *
 * Splits f64 ECEF positions into high/low f32 pairs for GPU precision.
 * Also provides batch eye-space computation from RTE-encoded positions.
 *
 * `batchEncode` encodes a whole array from index 0; `batchEncodeRange`
 * encodes an arbitrary [srcOffset, srcOffset+count) slice into a [dstOffset, ..)
 * window in place — used by incremental repack hot paths that only touch a
 * dirty range. The sub-range variant reuses the same `batch_rte_encode` kernel
 * via JS-side pointer arithmetic (no extra Rust export).
 *
 * WASM functions: batch_rte_encode, batch_rte_encode_soa, batch_rte_to_eye
 * Expected speedup: 2-3x over JS for >100 positions.
 *
 * @private
 */

class WasmRTEBridge {
  constructor() {
    this._threshold = 100;
    this._lastWasmUsed = false;
    this._encodeCount = 0;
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

  loadWasm() {
    return loadCesiumWasm("rte");
  }

  /**
   * Batch encode interleaved f64 XYZ positions into high/low f32 pairs.
   *
   * @param {Float64Array} positions - Interleaved [x0,y0,z0,x1,y1,z1,...] f64
   * @param {number} count - Number of 3D positions
   * @param {Float32Array} outHigh - Output high parts (count*3)
   * @param {Float32Array} outLow - Output low parts (count*3)
   */
  batchEncode(positions, count, outHigh, outLow) {
    this._encodeCount++;
    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      this._encodeWasm(positions, count, outHigh, outLow);
      return;
    }
    this._lastWasmUsed = false;
    this._encodeJS(positions, count, outHigh, outLow);
  }

  /** @private */
  _encodeWasm(positions, count, outHigh, outLow) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      this._encodeJS(positions, count, outHigh, outLow);
      return;
    }

    const total = count * 3;
    const inputBytes = align16(total * 8);
    const singleOutBytes = align16(total * 4);

    try {
      const ptr = allocFromSlot(
        wasm,
        WasmArenaSlot.RTE,
        inputBytes + singleOutBytes * 2,
      );
      if (ptr === 0) {
        this._lastWasmUsed = false;
        this._encodeJS(positions, count, outHigh, outLow);
        return;
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      new Float64Array(buf, ptr, total).set(positions.subarray(0, total));
      const highPtr = ptr + inputBytes;
      const lowPtr = highPtr + singleOutBytes;

      wasm.batch_rte_encode(ptr, count, highPtr, lowPtr);

      buf = getCesiumWasmMemory().buffer;
      outHigh.set(new Float32Array(buf, highPtr, total));
      outLow.set(new Float32Array(buf, lowPtr, total));
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:rte] encode failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      this._encodeJS(positions, count, outHigh, outLow);
    }
  }

  /** @private */
  _encodeJS(positions, count, outHigh, outLow) {
    const total = count * 3;
    for (let i = 0; i < total; i++) {
      const val = positions[i];
      const high = Math.fround(val);
      outHigh[i] = high;
      outLow[i] = Math.fround(val - high);
    }
  }

  /**
   * Sub-range variant of {@link WasmRTEBridge#batchEncode}.
   *
   * Encodes only the contiguous slice of <code>count</code> positions starting
   * at <code>srcOffset</code> (in position units, not floats) from
   * <code>positions</code>, writing the high/low f32 results into
   * <code>outHigh</code>/<code>outLow</code> starting at <code>dstOffset</code>
   * (also in position units). Elements of the output arrays outside the written
   * window are left untouched, so this can patch a dirty slice in place during
   * incremental repack without re-encoding the whole collection.
   *
   * The encoding is byte-identical to {@link WasmRTEBridge#batchEncode}: the
   * WASM kernel (<code>batch_rte_encode</code>) and the scalar JS fallback both
   * use the fround split <code>high = fround(v); low = fround(v - high)</code>.
   *
   * The WASM path is implemented purely as JS-side pointer arithmetic over the
   * existing <code>batch_rte_encode</code> kernel — the dirty slice is copied to
   * the front of the WASM input arena, encoded from index 0, and the result is
   * read back into the destination window. No new Rust export is required.
   *
   * @param {Float64Array} positions - Interleaved [x,y,z,...] f64 source (whole collection or any superset of the slice).
   * @param {number} srcOffset - First position index (3 f64 each) to read from <code>positions</code>.
   * @param {number} count - Number of 3D positions to encode.
   * @param {Float32Array} outHigh - Output high parts (interleaved XYZ).
   * @param {Float32Array} outLow - Output low parts (interleaved XYZ).
   * @param {number} [dstOffset=srcOffset] - First position index to write into <code>outHigh</code>/<code>outLow</code>.
   */
  batchEncodeRange(positions, srcOffset, count, outHigh, outLow, dstOffset) {
    if (dstOffset === undefined) {
      dstOffset = srcOffset;
    }
    if (count <= 0) {
      return;
    }
    this._encodeCount++;
    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      this._encodeRangeWasm(
        positions,
        srcOffset,
        count,
        outHigh,
        outLow,
        dstOffset,
      );
      return;
    }
    this._lastWasmUsed = false;
    this._encodeRangeJS(
      positions,
      srcOffset,
      count,
      outHigh,
      outLow,
      dstOffset,
    );
  }

  /** @private */
  _encodeRangeWasm(positions, srcOffset, count, outHigh, outLow, dstOffset) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      this._encodeRangeJS(
        positions,
        srcOffset,
        count,
        outHigh,
        outLow,
        dstOffset,
      );
      return;
    }

    const total = count * 3;
    const inputBytes = align16(total * 8);
    const singleOutBytes = align16(total * 4);
    const src3 = srcOffset * 3;
    const dst3 = dstOffset * 3;

    try {
      const ptr = allocFromSlot(
        wasm,
        WasmArenaSlot.RTE,
        inputBytes + singleOutBytes * 2,
      );
      if (ptr === 0) {
        this._lastWasmUsed = false;
        this._encodeRangeJS(
          positions,
          srcOffset,
          count,
          outHigh,
          outLow,
          dstOffset,
        );
        return;
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      new Float64Array(buf, ptr, total).set(
        positions.subarray(src3, src3 + total),
      );
      const highPtr = ptr + inputBytes;
      const lowPtr = highPtr + singleOutBytes;

      wasm.batch_rte_encode(ptr, count, highPtr, lowPtr);

      buf = getCesiumWasmMemory().buffer;
      outHigh.set(new Float32Array(buf, highPtr, total), dst3);
      outLow.set(new Float32Array(buf, lowPtr, total), dst3);
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:rte] encodeRange failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      this._encodeRangeJS(
        positions,
        srcOffset,
        count,
        outHigh,
        outLow,
        dstOffset,
      );
    }
  }

  /** @private */
  _encodeRangeJS(positions, srcOffset, count, outHigh, outLow, dstOffset) {
    const total = count * 3;
    const src3 = srcOffset * 3;
    const dst3 = dstOffset * 3;
    for (let i = 0; i < total; i++) {
      const val = positions[src3 + i];
      const high = Math.fround(val);
      outHigh[dst3 + i] = high;
      outLow[dst3 + i] = Math.fround(val - high);
    }
  }

  /**
   * Batch encode SOA f64 position arrays (`x`, `y`, `z`) into SOA high/low f32 pairs.
   *
   * @param {Float64Array} x
   * @param {Float64Array} y
   * @param {Float64Array} z
   * @param {number} count
   * @param {Float32Array} outHighX
   * @param {Float32Array} outHighY
   * @param {Float32Array} outHighZ
   * @param {Float32Array} outLowX
   * @param {Float32Array} outLowY
   * @param {Float32Array} outLowZ
   */
  batchEncodeSOA(
    x,
    y,
    z,
    count,
    outHighX,
    outHighY,
    outHighZ,
    outLowX,
    outLowY,
    outLowZ,
  ) {
    if (count <= 0) {
      return;
    }
    this._encodeCount++;
    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      this._encodeSOAWasm(
        x,
        y,
        z,
        count,
        outHighX,
        outHighY,
        outHighZ,
        outLowX,
        outLowY,
        outLowZ,
      );
      return;
    }
    this._lastWasmUsed = false;
    this._encodeSOAJS(
      x,
      y,
      z,
      count,
      outHighX,
      outHighY,
      outHighZ,
      outLowX,
      outLowY,
      outLowZ,
    );
  }

  /** @private */
  _encodeSOAWasm(x, y, z, count, ohx, ohy, ohz, olx, oly, olz) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      this._encodeSOAJS(x, y, z, count, ohx, ohy, ohz, olx, oly, olz);
      return;
    }

    const f64SliceBytes = align16(count * 8);
    const f32SliceBytes = align16(count * 4);
    const totalBytes = f64SliceBytes * 3 + f32SliceBytes * 6;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.RTE, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        this._encodeSOAJS(x, y, z, count, ohx, ohy, ohz, olx, oly, olz);
        return;
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      const xPtr = ptr;
      const yPtr = xPtr + f64SliceBytes;
      const zPtr = yPtr + f64SliceBytes;
      new Float64Array(buf, xPtr, count).set(x.subarray(0, count));
      new Float64Array(buf, yPtr, count).set(y.subarray(0, count));
      new Float64Array(buf, zPtr, count).set(z.subarray(0, count));

      const hxPtr = zPtr + f64SliceBytes;
      const hyPtr = hxPtr + f32SliceBytes;
      const hzPtr = hyPtr + f32SliceBytes;
      const lxPtr = hzPtr + f32SliceBytes;
      const lyPtr = lxPtr + f32SliceBytes;
      const lzPtr = lyPtr + f32SliceBytes;

      wasm.batch_rte_encode_soa(
        xPtr,
        yPtr,
        zPtr,
        count,
        hxPtr,
        hyPtr,
        hzPtr,
        lxPtr,
        lyPtr,
        lzPtr,
      );

      buf = getCesiumWasmMemory().buffer;
      ohx.set(new Float32Array(buf, hxPtr, count));
      ohy.set(new Float32Array(buf, hyPtr, count));
      ohz.set(new Float32Array(buf, hzPtr, count));
      olx.set(new Float32Array(buf, lxPtr, count));
      oly.set(new Float32Array(buf, lyPtr, count));
      olz.set(new Float32Array(buf, lzPtr, count));
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:rte] encodeSOA failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      this._encodeSOAJS(x, y, z, count, ohx, ohy, ohz, olx, oly, olz);
    }
  }

  /** @private */
  _encodeSOAJS(x, y, z, count, ohx, ohy, ohz, olx, oly, olz) {
    for (let i = 0; i < count; i++) {
      const vx = x[i];
      const vy = y[i];
      const vz = z[i];
      const hx = Math.fround(vx);
      const hy = Math.fround(vy);
      const hz = Math.fround(vz);
      ohx[i] = hx;
      ohy[i] = hy;
      ohz[i] = hz;
      olx[i] = Math.fround(vx - hx);
      oly[i] = Math.fround(vy - hy);
      olz[i] = Math.fround(vz - hz);
    }
  }

  /**
   * Batch compute eye-space positions from RTE-encoded data and camera.
   *
   * @param {Float32Array} posHigh - Position high parts (interleaved XYZ)
   * @param {Float32Array} posLow - Position low parts (interleaved XYZ)
   * @param {object} cameraHigh - {x,y,z} camera high f32
   * @param {object} cameraLow - {x,y,z} camera low f32
   * @param {number} count - Number of positions
   * @param {Float32Array} outEye - Output eye-space positions (count*3 interleaved)
   */
  batchToEye(posHigh, posLow, cameraHigh, cameraLow, count, outEye) {
    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      this._toEyeWasm(posHigh, posLow, cameraHigh, cameraLow, count, outEye);
      return;
    }
    this._lastWasmUsed = false;
    this._toEyeJS(posHigh, posLow, cameraHigh, cameraLow, count, outEye);
  }

  /** @private */
  _toEyeJS(posHigh, posLow, camHigh, camLow, count, out) {
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      out[i3] = posHigh[i3] - camHigh.x + (posLow[i3] - camLow.x);
      out[i3 + 1] = posHigh[i3 + 1] - camHigh.y + (posLow[i3 + 1] - camLow.y);
      out[i3 + 2] = posHigh[i3 + 2] - camHigh.z + (posLow[i3 + 2] - camLow.z);
    }
  }

  /** @private */
  _toEyeWasm(posHigh, posLow, camHigh, camLow, count, out) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      this._toEyeJS(posHigh, posLow, camHigh, camLow, count, out);
      return;
    }

    const arrayBytes = align16(count * 4);
    const totalBytes = arrayBytes * 9;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.RTE, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        this._toEyeJS(posHigh, posLow, camHigh, camLow, count, out);
        return;
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      const hx = new Float32Array(buf, ptr, count);
      const hy = new Float32Array(buf, ptr + arrayBytes, count);
      const hz = new Float32Array(buf, ptr + arrayBytes * 2, count);
      const lx = new Float32Array(buf, ptr + arrayBytes * 3, count);
      const ly = new Float32Array(buf, ptr + arrayBytes * 4, count);
      const lz = new Float32Array(buf, ptr + arrayBytes * 5, count);

      for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        hx[i] = posHigh[i3];
        hy[i] = posHigh[i3 + 1];
        hz[i] = posHigh[i3 + 2];
        lx[i] = posLow[i3];
        ly[i] = posLow[i3 + 1];
        lz[i] = posLow[i3 + 2];
      }

      const oxPtr = ptr + arrayBytes * 6;
      const oyPtr = ptr + arrayBytes * 7;
      const ozPtr = ptr + arrayBytes * 8;

      wasm.batch_rte_to_eye(
        ptr,
        ptr + arrayBytes,
        ptr + arrayBytes * 2,
        ptr + arrayBytes * 3,
        ptr + arrayBytes * 4,
        ptr + arrayBytes * 5,
        camHigh.x,
        camHigh.y,
        camHigh.z,
        camLow.x,
        camLow.y,
        camLow.z,
        count,
        oxPtr,
        oyPtr,
        ozPtr,
      );

      buf = getCesiumWasmMemory().buffer;
      const ox = new Float32Array(buf, oxPtr, count);
      const oy = new Float32Array(buf, oyPtr, count);
      const oz = new Float32Array(buf, ozPtr, count);
      for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        out[i3] = ox[i];
        out[i3 + 1] = oy[i];
        out[i3 + 2] = oz[i];
      }
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:rte] toEye failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      this._toEyeJS(posHigh, posLow, camHigh, camLow, count, out);
    }
  }

  getDiagnostics() {
    return {
      wasmReady: isCesiumWasmReady(),
      simdActive: isCesiumWasmSimdActive(),
      threshold: this._threshold,
      lastWasmUsed: this._lastWasmUsed,
      encodeCount: this._encodeCount,
    };
  }

  /**
   * Releases WASM arena resources owned by this bridge.
   */
  destroy() {
    if (this._isDestroyed) {
      return;
    }
    const wasm = getCesiumWasm();
    if (wasm) {
      freeSlot(wasm, WasmArenaSlot.RTE);
    }
    this._isDestroyed = true;
  }
}

export default WasmRTEBridge;
