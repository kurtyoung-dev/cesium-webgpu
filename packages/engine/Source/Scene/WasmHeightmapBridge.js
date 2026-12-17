import HeightmapTessellator from "../Core/HeightmapTessellator.js";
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
 * JavaScript bridge for WASM-accelerated heightmap tessellation.
 *
 * Manages shared memory buffers for heightmap data and dispatches to WASM
 * when data count exceeds the threshold. Falls back to JS HeightmapTessellator
 * when WASM is unavailable or for small tiles.
 *
 * WASM functions: decode_heightmap, heightmap_to_ecef
 * Expected speedup: 2-5x over JS for typical 65×65 terrain tiles.
 *
 * @private
 */

class WasmHeightmapBridge {
  constructor() {
    this._threshold = 1024; // Min samples to use WASM (32×32 tile)
    this._lastWasmUsed = false;
    this._decodeCount = 0;
    this._tessellateCount = 0;
    this._isDestroyed = false;
  }

  /**
   * Threshold sample count below which JS is used instead of WASM.
   * @type {number}
   */
  get threshold() {
    return this._threshold;
  }

  set threshold(value) {
    this._threshold = value;
  }

  /**
   * Whether the WASM module is loaded and ready.
   * @type {boolean}
   */
  get wasmReady() {
    return !this._isDestroyed && isCesiumWasmReady();
  }

  /**
   * Whether the loaded WASM module has SIMD enabled.
   * @type {boolean}
   */
  get simdActive() {
    return !this._isDestroyed && isCesiumWasmSimdActive();
  }

  /**
   * Load the WASM module asynchronously. Safe to call multiple times.
   * @returns {Promise<boolean>} true if WASM loaded successfully
   */
  loadWasm(glueUrlOverride) {
    return loadCesiumWasm("heightmap", glueUrlOverride);
  }

  /**
   * Decode raw heightmap bytes into f32 height values using WASM SIMD.
   *
   * @param {Uint8Array} rawBytes - Raw heightmap byte buffer
   * @param {number} bytesPerElement - 1, 2, or 4
   * @param {boolean} isBigEndian - Byte order
   * @param {number} heightScale - Multiply factor
   * @param {number} heightOffset - Additive bias
   * @param {Float32Array} outHeights - Pre-allocated output array
   * @returns {number} Number of samples decoded
   */
  decodeHeightmap(
    rawBytes,
    bytesPerElement,
    isBigEndian,
    heightScale,
    heightOffset,
    outHeights,
  ) {
    const sampleCount = rawBytes.byteLength / bytesPerElement;
    this._decodeCount++;

    if (isCesiumWasmReady() && sampleCount >= this._threshold) {
      this._lastWasmUsed = true;
      return this._decodeWasm(
        rawBytes,
        bytesPerElement,
        isBigEndian,
        heightScale,
        heightOffset,
        outHeights,
      );
    }

    this._lastWasmUsed = false;
    return this._decodeJS(
      rawBytes,
      bytesPerElement,
      isBigEndian,
      heightScale,
      heightOffset,
      outHeights,
    );
  }

  /** @private */
  _decodeWasm(rawBytes, bpe, bigEndian, scale, offset, out) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      return this._decodeJS(rawBytes, bpe, bigEndian, scale, offset, out);
    }

    const byteCount = rawBytes.byteLength;
    const sampleCount = byteCount / bpe;
    const alignedInputBytes = align16(byteCount);
    const alignedOutputBytes = align16(sampleCount * 4);
    const totalBytes = alignedInputBytes + alignedOutputBytes;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.HEIGHTMAP, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        return this._decodeJS(rawBytes, bpe, bigEndian, scale, offset, out);
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }

      let memBuf = memory.buffer;
      new Uint8Array(memBuf, ptr, byteCount).set(rawBytes);
      const outPtr = ptr + alignedInputBytes;

      wasm.decode_heightmap(
        ptr,
        byteCount,
        bpe,
        bigEndian,
        scale,
        offset,
        outPtr,
      );

      memBuf = getCesiumWasmMemory().buffer;
      out.set(new Float32Array(memBuf, outPtr, sampleCount));
      return sampleCount;
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:heightmap] decode failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      return this._decodeJS(rawBytes, bpe, bigEndian, scale, offset, out);
    }
  }

  /** @private */
  _decodeJS(rawBytes, bpe, bigEndian, scale, offset, out) {
    const view = new DataView(
      rawBytes.buffer,
      rawBytes.byteOffset,
      rawBytes.byteLength,
    );
    const count = rawBytes.byteLength / bpe;

    for (let i = 0; i < count; i++) {
      let raw;
      const byteOff = i * bpe;
      if (bpe === 1) {
        raw = rawBytes[byteOff];
      } else if (bpe === 2) {
        raw = bigEndian
          ? view.getUint16(byteOff, false)
          : view.getUint16(byteOff, true);
      } else {
        raw = bigEndian
          ? view.getFloat32(byteOff, false)
          : view.getFloat32(byteOff, true);
      }
      out[i] = raw * scale + offset;
    }
    return count;
  }

  /**
   * Compute RTE-safe tile-relative (`ECEF - center`) `Float32Array` XYZ
   * positions from decoded `f32` height samples, subtracting `center` in `f64`
   * before narrowing to `f32`.
   *
   * @param {Float32Array} heights - Row-major `width * height` height samples
   * @param {number} width - Grid width
   * @param {number} height - Grid height
   * @param {object} rectangle - `{ west, south, east, north }` in radians
   * @param {object} ellipsoid - `{ radii: { x, y, z } }`
   * @param {object} center - `{ x, y, z }` tile RTC center in `f64` ECEF
   * @param {Float32Array} outX - Output RTC X coordinates
   * @param {Float32Array} outY - Output RTC Y coordinates
   * @param {Float32Array} outZ - Output RTC Z coordinates
   * @returns {{ count: number, minimumHeight: number, maximumHeight: number }}
   */
  computePositionsRTC(
    heights,
    width,
    height,
    rectangle,
    ellipsoid,
    center,
    outX,
    outY,
    outZ,
  ) {
    const count = width * height;
    this._tessellateCount++;
    if (count === 0) {
      this._lastWasmUsed = false;
      return { count: 0, minimumHeight: 0.0, maximumHeight: 0.0 };
    }

    const wasm = getCesiumWasm();
    if (
      isCesiumWasmReady() &&
      count >= this._threshold &&
      wasm &&
      typeof wasm.heightmap_to_rtc === "function"
    ) {
      const f32Bytes = align16(count * 4);
      const minMaxBytes = 16;
      const totalBytes = f32Bytes * 4 + minMaxBytes;
      try {
        const ptr = allocFromSlot(wasm, WasmArenaSlot.HEIGHTMAP, totalBytes);
        const memory = getCesiumWasmMemory();
        if (ptr !== 0 && memory !== undefined) {
          let buf = memory.buffer;
          const hPtr = ptr;
          const oxPtr = hPtr + f32Bytes;
          const oyPtr = oxPtr + f32Bytes;
          const ozPtr = oyPtr + f32Bytes;
          const minPtr = ozPtr + f32Bytes;
          const maxPtr = minPtr + 4;
          new Float32Array(buf, hPtr, count).set(heights.subarray(0, count));

          const radii = ellipsoid?.radii ?? {
            x: 6378137.0,
            y: 6378137.0,
            z: 6356752.3142451793,
          };
          wasm.heightmap_to_rtc(
            hPtr,
            width,
            height,
            rectangle.west,
            rectangle.south,
            rectangle.east,
            rectangle.north,
            radii.x,
            radii.y,
            radii.z,
            center.x,
            center.y,
            center.z,
            oxPtr,
            oyPtr,
            ozPtr,
            minPtr,
            maxPtr,
          );

          buf = getCesiumWasmMemory().buffer;
          outX.set(new Float32Array(buf, oxPtr, count));
          outY.set(new Float32Array(buf, oyPtr, count));
          outZ.set(new Float32Array(buf, ozPtr, count));
          const minMax = new Float32Array(buf, minPtr, 2);
          this._lastWasmUsed = true;
          return {
            count,
            minimumHeight: minMax[0],
            maximumHeight: minMax[1],
          };
        }
      } catch (e) {
        console.warn(
          "[CesiumJS:WASM:heightmap] heightmap_to_rtc failed, using JS fallback:",
          e.message,
        );
      }
    }

    this._lastWasmUsed = false;
    return this._computePositionsRTCJS(
      heights,
      width,
      height,
      rectangle,
      ellipsoid,
      center,
      outX,
      outY,
      outZ,
    );
  }

  /** @private */
  _computePositionsRTCJS(
    heights,
    width,
    height,
    rectangle,
    ellipsoid,
    center,
    outX,
    outY,
    outZ,
  ) {
    const radii = ellipsoid?.radii ?? {
      x: 6378137.0,
      y: 6378137.0,
      z: 6356752.3142451793,
    };
    const rxSq = radii.x * radii.x;
    const rySq = radii.y * radii.y;
    const rzSq = radii.z * radii.z;
    const lonStep =
      width > 1 ? (rectangle.east - rectangle.west) / (width - 1) : 0.0;
    const latStep =
      height > 1 ? (rectangle.north - rectangle.south) / (height - 1) : 0.0;
    let minH = Number.POSITIVE_INFINITY;
    let maxH = Number.NEGATIVE_INFINITY;

    for (let row = 0; row < height; row++) {
      const lat = rectangle.south + row * latStep;
      const cosLat = Math.cos(lat);
      const nz = Math.sin(lat);
      const kz = rzSq * nz;
      for (let col = 0; col < width; col++) {
        const idx = row * width + col;
        const ht = Math.fround(heights[idx]);
        if (ht < minH) {
          minH = ht;
        }
        if (ht > maxH) {
          maxH = ht;
        }
        const lon = rectangle.west + col * lonStep;
        const nx = cosLat * Math.cos(lon);
        const ny = cosLat * Math.sin(lon);
        const kx = rxSq * nx;
        const ky = rySq * ny;
        const invGamma = 1.0 / Math.sqrt(kx * nx + ky * ny + kz * nz);
        outX[idx] = Math.fround(kx * invGamma + nx * ht - center.x);
        outY[idx] = Math.fround(ky * invGamma + ny * ht - center.y);
        outZ[idx] = Math.fround(kz * invGamma + nz * ht - center.z);
      }
    }

    return {
      count: width * height,
      minimumHeight: Math.fround(minH),
      maximumHeight: Math.fround(maxH),
    };
  }

  /**
   * Get diagnostic info for debugging.
   * @returns {object}
   */
  getDiagnostics() {
    return {
      wasmReady: isCesiumWasmReady(),
      simdActive: isCesiumWasmSimdActive(),
      threshold: this._threshold,
      lastWasmUsed: this._lastWasmUsed,
      decodeCount: this._decodeCount,
      tessellateCount: this._tessellateCount,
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
      freeSlot(wasm, WasmArenaSlot.HEIGHTMAP);
    }
    this._isDestroyed = true;
  }
}

let _heightmapBridgeInstance;

/**
 * Ensures the singleton WASM heightmap bridge is instantiated and registered
 * with Core's HeightmapTessellator without relying on side-effect imports.
 *
 * @returns {WasmHeightmapBridge}
 * @private
 */
export function ensureWasmHeightmapBridgeRegistered() {
  if (!_heightmapBridgeInstance || _heightmapBridgeInstance._isDestroyed) {
    _heightmapBridgeInstance = new WasmHeightmapBridge();
    HeightmapTessellator.registerWasmHeightmapBridge(_heightmapBridgeInstance);
  }
  return _heightmapBridgeInstance;
}

ensureWasmHeightmapBridgeRegistered();

export default WasmHeightmapBridge;
