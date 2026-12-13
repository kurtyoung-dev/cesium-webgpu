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
 * JavaScript bridge for WASM-accelerated batch matrix operations.
 *
 * Batches Matrix4 × Vector4 multiply across N entities using WASM SIMD.
 * Common case: one model matrix applied to many vertices, or N matrices
 * multiplied by a shared 4×4 matrix.
 *
 * WASM functions: batch_transform_points, batch_transform_per_entity, batch_mat4_multiply
 * Expected speedup: 2-4x over JS Matrix4.multiplyByPoint for >100 entities.
 *
 * @private
 */

const _transposeScratch16 = new Float32Array(16);

function transposeSingleMat4(src, dst) {
  dst[0] = src[0];
  dst[1] = src[4];
  dst[2] = src[8];
  dst[3] = src[12];
  dst[4] = src[1];
  dst[5] = src[5];
  dst[6] = src[9];
  dst[7] = src[13];
  dst[8] = src[2];
  dst[9] = src[6];
  dst[10] = src[10];
  dst[11] = src[14];
  dst[12] = src[3];
  dst[13] = src[7];
  dst[14] = src[11];
  dst[15] = src[15];
}

function transposeManyMat4InPlace(mats, count) {
  for (let i = 0; i < count; i++) {
    const o = i * 16;
    let t = mats[o + 1];
    mats[o + 1] = mats[o + 4];
    mats[o + 4] = t;
    t = mats[o + 2];
    mats[o + 2] = mats[o + 8];
    mats[o + 8] = t;
    t = mats[o + 3];
    mats[o + 3] = mats[o + 12];
    mats[o + 12] = t;
    t = mats[o + 6];
    mats[o + 6] = mats[o + 9];
    mats[o + 9] = t;
    t = mats[o + 7];
    mats[o + 7] = mats[o + 13];
    mats[o + 13] = t;
    t = mats[o + 11];
    mats[o + 11] = mats[o + 14];
    mats[o + 14] = t;
  }
}

class WasmMatrixBridge {
  constructor() {
    this._threshold = 100;
    this._lastWasmUsed = false;
    this._transformCount = 0;
    this._scratchSOA = null;
    this._scratchTranspose = null;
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
    return loadCesiumWasm("matrix");
  }

  /**
   * Batch transform N points by a single 4×4 matrix.
   *
   * @param {Float32Array} matrix - 16-element column-major matrix
   * @param {Float32Array} pointsX - Input X coordinates (SOA)
   * @param {Float32Array} pointsY - Input Y coordinates (SOA)
   * @param {Float32Array} pointsZ - Input Z coordinates (SOA)
   * @param {number} count - Number of points
   * @param {Float32Array} outX - Output X coordinates
   * @param {Float32Array} outY - Output Y coordinates
   * @param {Float32Array} outZ - Output Z coordinates
   */
  batchTransformPoints(
    matrix,
    pointsX,
    pointsY,
    pointsZ,
    count,
    outX,
    outY,
    outZ,
  ) {
    this._transformCount++;
    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      this._transformWasm(
        matrix,
        pointsX,
        pointsY,
        pointsZ,
        count,
        outX,
        outY,
        outZ,
      );
      return;
    }
    this._lastWasmUsed = false;
    this._transformJS(
      matrix,
      pointsX,
      pointsY,
      pointsZ,
      count,
      outX,
      outY,
      outZ,
    );
  }

  /**
   * Batch transform N interleaved `[x0, y0, z0, ...]` float32 points by `matrix`.
   *
   * @param {Float32Array} matrix - 16-element column-major matrix
   * @param {Float32Array} positions - Interleaved XYZ input (`count * 3` floats)
   * @param {number} count - Number of 3D points
   * @param {Float32Array} [outPositions=positions] - Interleaved XYZ output
   */
  batchTransformInterleavedPoints(
    matrix,
    positions,
    count,
    outPositions = positions,
  ) {
    if (count <= 0) {
      return;
    }
    if (!isCesiumWasmReady() || count < this._threshold) {
      this._transformCount++;
      this._lastWasmUsed = false;
      const m00 = matrix[0],
        m01 = matrix[4],
        m02 = matrix[8],
        m03 = matrix[12];
      const m10 = matrix[1],
        m11 = matrix[5],
        m12 = matrix[9],
        m13 = matrix[13];
      const m20 = matrix[2],
        m21 = matrix[6],
        m22 = matrix[10],
        m23 = matrix[14];
      for (let i = 0; i < count; i++) {
        const i3 = i * 3;
        const x = positions[i3];
        const y = positions[i3 + 1];
        const z = positions[i3 + 2];
        outPositions[i3] = m00 * x + m01 * y + m02 * z + m03;
        outPositions[i3 + 1] = m10 * x + m11 * y + m12 * z + m13;
        outPositions[i3 + 2] = m20 * x + m21 * y + m22 * z + m23;
      }
      return;
    }

    const needed = count * 6;
    if (!this._scratchSOA || this._scratchSOA.length < needed) {
      this._scratchSOA = new Float32Array(needed);
    }
    const px = this._scratchSOA.subarray(0, count);
    const py = this._scratchSOA.subarray(count, count * 2);
    const pz = this._scratchSOA.subarray(count * 2, count * 3);
    const ox = this._scratchSOA.subarray(count * 3, count * 4);
    const oy = this._scratchSOA.subarray(count * 4, count * 5);
    const oz = this._scratchSOA.subarray(count * 5, count * 6);
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      px[i] = positions[i3];
      py[i] = positions[i3 + 1];
      pz[i] = positions[i3 + 2];
    }
    this.batchTransformPoints(matrix, px, py, pz, count, ox, oy, oz);
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      outPositions[i3] = ox[i];
      outPositions[i3 + 1] = oy[i];
      outPositions[i3 + 2] = oz[i];
    }
  }

  /** @private */
  _transformWasm(matrix, px, py, pz, count, ox, oy, oz) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      this._transformJS(matrix, px, py, pz, count, ox, oy, oz);
      return;
    }

    const matBytes = align16(16 * 4);
    const arrayBytes = align16(count * 4);
    const totalBytes = matBytes + arrayBytes * 6;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.MATRIX, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        this._transformJS(matrix, px, py, pz, count, ox, oy, oz);
        return;
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      new Float32Array(buf, ptr, 16).set(matrix);
      const pxPtr = ptr + matBytes;
      const pyPtr = pxPtr + arrayBytes;
      const pzPtr = pyPtr + arrayBytes;
      new Float32Array(buf, pxPtr, count).set(px.subarray(0, count));
      new Float32Array(buf, pyPtr, count).set(py.subarray(0, count));
      new Float32Array(buf, pzPtr, count).set(pz.subarray(0, count));

      const oxPtr = pzPtr + arrayBytes;
      const oyPtr = oxPtr + arrayBytes;
      const ozPtr = oyPtr + arrayBytes;

      wasm.batch_transform_points(
        ptr,
        pxPtr,
        pyPtr,
        pzPtr,
        count,
        oxPtr,
        oyPtr,
        ozPtr,
      );

      buf = getCesiumWasmMemory().buffer;
      ox.set(new Float32Array(buf, oxPtr, count));
      oy.set(new Float32Array(buf, oyPtr, count));
      oz.set(new Float32Array(buf, ozPtr, count));
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:matrix] transform failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      this._transformJS(matrix, px, py, pz, count, ox, oy, oz);
    }
  }

  /** @private */
  _transformJS(matrix, px, py, pz, count, ox, oy, oz) {
    // Column-major: m[col*4 + row]
    const m00 = matrix[0],
      m01 = matrix[4],
      m02 = matrix[8],
      m03 = matrix[12];
    const m10 = matrix[1],
      m11 = matrix[5],
      m12 = matrix[9],
      m13 = matrix[13];
    const m20 = matrix[2],
      m21 = matrix[6],
      m22 = matrix[10],
      m23 = matrix[14];

    for (let i = 0; i < count; i++) {
      const x = px[i],
        y = py[i],
        z = pz[i];
      ox[i] = m00 * x + m01 * y + m02 * z + m03;
      oy[i] = m10 * x + m11 * y + m12 * z + m13;
      oz[i] = m20 * x + m21 * y + m22 * z + m23;
    }
  }

  /**
   * Batch post-multiply N matrices by a single right-hand matrix:
   * `outMatrices[i] = aMatrices[i] × bMatrix`.
   *
   * @param {Float32Array} aMatrices - N×16 packed column-major matrices
   * @param {Float32Array} bMatrix - Single 16-element column-major right-hand matrix
   * @param {number} count - Number of matrices
   * @param {Float32Array} outMatrices - Output N×16 packed result matrices
   */
  batchMultiplyMatrices(aMatrices, bMatrix, count, outMatrices) {
    this._transformCount++;
    if (isCesiumWasmReady() && count >= this._threshold) {
      this._lastWasmUsed = true;
      this._multiplyWasm(aMatrices, bMatrix, count, outMatrices);
      return;
    }
    this._lastWasmUsed = false;
    this._multiplyJS(aMatrices, bMatrix, count, outMatrices);
  }

  /**
   * Batch multiply `count` independent pairs of 4x4 matrices:
   * `outMatrices[i] = aMatrices[i] x bMatrices[i]`.
   *
   * @param {Float32Array} aMatrices - N x 16 packed column-major left matrices
   * @param {Float32Array} bMatrices - N x 16 packed column-major right matrices
   * @param {number} count - Number of matrix pairs
   * @param {Float32Array} outMatrices - Output N x 16 packed result matrices
   */
  batchMultiplyMatrixPairs(aMatrices, bMatrices, count, outMatrices) {
    this._transformCount++;
    if (count <= 0) {
      this._lastWasmUsed = false;
      return;
    }
    if (isCesiumWasmReady() && count >= this._threshold) {
      const wasm = getCesiumWasm();
      if (wasm && typeof wasm.batch_mat4_multiply_pairs === "function") {
        const matBytes = align16(count * 16 * 4);
        const totalBytes = matBytes * 3;
        try {
          const ptr = allocFromSlot(wasm, WasmArenaSlot.MATRIX, totalBytes);
          if (ptr !== 0) {
            const memory = getCesiumWasmMemory();
            if (memory !== undefined) {
              const bPtr = ptr + matBytes;
              const outPtr = bPtr + matBytes;
              new Float32Array(memory.buffer, ptr, count * 16).set(
                aMatrices.subarray(0, count * 16),
              );
              new Float32Array(memory.buffer, bPtr, count * 16).set(
                bMatrices.subarray(0, count * 16),
              );
              const done =
                wasm.batch_mat4_multiply_pairs(ptr, bPtr, count, outPtr) >>> 0;
              if (done === count) {
                const refreshed = getCesiumWasmMemory();
                outMatrices.set(
                  new Float32Array(refreshed.buffer, outPtr, count * 16),
                );
                this._lastWasmUsed = true;
                return;
              }
            }
          }
        } catch {
          // Fall through to JS
        }
      }
    }

    this._lastWasmUsed = false;
    for (let i = 0; i < count; i++) {
      const aOff = i * 16;
      const bOff = i * 16;
      const oOff = i * 16;
      for (let col = 0; col < 4; col++) {
        for (let row = 0; row < 4; row++) {
          let sum = 0;
          for (let k = 0; k < 4; k++) {
            sum +=
              aMatrices[aOff + k * 4 + row] * bMatrices[bOff + col * 4 + k];
          }
          outMatrices[oOff + col * 4 + row] = sum;
        }
      }
    }
  }

  /**
   * Batch pre-multiply N matrices by a single left-hand matrix:
   * `outMatrices[i] = leftMatrix × rightMatrices[i]`.
   *
   * Uses `(L × R_i)^T = R_i^T × L^T` when dispatching through `batch_mat4_multiply`.
   *
   * @param {Float32Array} leftMatrix - Single 16-element column-major left-hand matrix
   * @param {Float32Array} rightMatrices - N×16 packed column-major matrices
   * @param {number} count - Number of matrices
   * @param {Float32Array} outMatrices - Output N×16 packed result matrices
   */
  batchPreMultiplyMatrices(leftMatrix, rightMatrices, count, outMatrices) {
    if (count <= 0) {
      return;
    }
    if (!isCesiumWasmReady() || count < this._threshold) {
      this._transformCount++;
      this._lastWasmUsed = false;
      for (let i = 0; i < count; i++) {
        const rOff = i * 16;
        const oOff = i * 16;
        for (let col = 0; col < 4; col++) {
          for (let row = 0; row < 4; row++) {
            let sum = 0;
            for (let k = 0; k < 4; k++) {
              sum +=
                leftMatrix[k * 4 + row] * rightMatrices[rOff + col * 4 + k];
            }
            outMatrices[oOff + col * 4 + row] = sum;
          }
        }
      }
      return;
    }

    const wasm = getCesiumWasm();
    if (wasm && typeof wasm.batch_mat4_premultiply === "function") {
      this._transformCount++;
      this._lastWasmUsed = true;
      const rightBytes = align16(count * 16 * 4);
      const leftBytes = align16(16 * 4);
      const totalBytes = leftBytes + rightBytes + rightBytes;
      try {
        const ptr = allocFromSlot(wasm, WasmArenaSlot.MATRIX, totalBytes);
        if (ptr !== 0) {
          const memory = getCesiumWasmMemory();
          if (memory !== undefined) {
            let buf = memory.buffer;
            new Float32Array(buf, ptr, 16).set(leftMatrix.subarray(0, 16));
            const rightPtr = ptr + leftBytes;
            new Float32Array(buf, rightPtr, count * 16).set(
              rightMatrices.subarray(0, count * 16),
            );
            const outPtr = rightPtr + rightBytes;
            wasm.batch_mat4_premultiply(ptr, rightPtr, count, outPtr);
            buf = getCesiumWasmMemory().buffer;
            outMatrices.set(new Float32Array(buf, outPtr, count * 16));
            return;
          }
        }
      } catch (e) {
        console.warn(
          "[CesiumJS:WASM:matrix] premultiply failed, using fallback:",
          e.message,
        );
      }
    }

    const totalFloats = count * 16;
    if (
      !this._scratchTranspose ||
      this._scratchTranspose.length < totalFloats
    ) {
      this._scratchTranspose = new Float32Array(totalFloats);
    }
    const rightT = this._scratchTranspose.subarray(0, totalFloats);
    rightT.set(rightMatrices.subarray(0, totalFloats));
    transposeManyMat4InPlace(rightT, count);
    transposeSingleMat4(leftMatrix, _transposeScratch16);
    this.batchMultiplyMatrices(rightT, _transposeScratch16, count, outMatrices);
    transposeManyMat4InPlace(outMatrices, count);
  }

  /** @private */
  _multiplyWasm(models, view, count, out) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      this._multiplyJS(models, view, count, out);
      return;
    }

    const matBytes = align16(count * 16 * 4);
    const viewBytes = align16(16 * 4);
    const totalBytes = matBytes + viewBytes + matBytes;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.MATRIX, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        this._multiplyJS(models, view, count, out);
        return;
      }
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      new Float32Array(buf, ptr, count * 16).set(
        models.subarray(0, count * 16),
      );
      const viewPtr = ptr + matBytes;
      new Float32Array(buf, viewPtr, 16).set(view);
      const outPtr = viewPtr + viewBytes;

      wasm.batch_mat4_multiply(ptr, viewPtr, count, outPtr);
      buf = getCesiumWasmMemory().buffer;
      out.set(new Float32Array(buf, outPtr, count * 16));
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:matrix] multiply failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      this._multiplyJS(models, view, count, out);
    }
  }

  /** @private */
  _multiplyJS(models, view, count, out) {
    for (let i = 0; i < count; i++) {
      const aOff = i * 16;
      const oOff = i * 16;
      for (let col = 0; col < 4; col++) {
        for (let row = 0; row < 4; row++) {
          let sum = 0;
          for (let k = 0; k < 4; k++) {
            sum += models[aOff + k * 4 + row] * view[col * 4 + k];
          }
          out[oOff + col * 4 + row] = sum;
        }
      }
    }
  }

  getDiagnostics() {
    return {
      wasmReady: isCesiumWasmReady(),
      simdActive: isCesiumWasmSimdActive(),
      threshold: this._threshold,
      lastWasmUsed: this._lastWasmUsed,
      transformCount: this._transformCount,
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
      freeSlot(wasm, WasmArenaSlot.MATRIX);
    }
    this._scratchSOA = null;
    this._scratchTranspose = null;
    this._isDestroyed = true;
  }
}

export default WasmMatrixBridge;
