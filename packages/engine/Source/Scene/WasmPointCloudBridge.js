import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import { WasmArenaSlot, allocFromSlot, freeSlot } from "./WasmArenaSlots.js";
import {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmAccelerationEnabled,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  loadCesiumWasm,
} from "./WasmLoader.js";

/**
 * Whether the WebAssembly kernels may run: acceleration is enabled and the
 * shared module is ready.
 *
 * @returns {boolean}
 * @private
 */
function wasmKernelsAvailable() {
  return isCesiumWasmAccelerationEnabled() && isCesiumWasmReady();
}

/**
 * JavaScript bridge for WASM-accelerated point cloud processing.
 *
 * Provides batch distance computation, LOD filtering, and octree node
 * AABB-frustum testing. All operations have JS fallbacks.
 *
 * WASM functions: batch_distance_squared, lod_filter, compact_visible, batch_aabb_frustum_test
 * Expected speedup: 3-5x over JS for >50K point datasets.
 *
 * @private
 */

class WasmPointCloudBridge {
  constructor() {
    this._threshold = 5000;
    this._lastWasmUsed = false;
    this._processCount = 0;
    this._scratchVisibility = null;
    this._isDestroyed = false;
    // True once a kernel of this bridge has allocated from its arena slot.
    this._ownsArenaSlot = false;

    /**
     * When true and a GPU compute context is available, sorting is
     * offloaded to the WebGPU bitonic sort dispatcher. Results are
     * read back asynchronously, introducing one frame of latency
     * (conservative all-visible until the first readback resolves).
     *
     * Default false — only useful when a GPU-side consumer exists
     * (e.g., indirect draw) to avoid the readback cost.
     * @type {boolean}
     */
    this.useGPUSort = false;

    /** Cached GPU sort feature renderer reference. */
    this._gpuSortFR = undefined;
    /** Whether we already tried (and failed) to look up the FR. */
    this._gpuSortFRChecked = false;
  }

  get threshold() {
    return this._threshold;
  }
  set threshold(value) {
    this._threshold = value;
  }
  get wasmReady() {
    return !this._isDestroyed && wasmKernelsAvailable();
  }
  get simdActive() {
    return !this._isDestroyed && isCesiumWasmSimdActive();
  }

  loadWasm() {
    if (!isCesiumWasmAccelerationEnabled()) {
      return Promise.resolve(false);
    }
    return loadCesiumWasm("pointcloud");
  }

  /**
   * Batch compute squared distances from camera to N points.
   *
   * @param {Float32Array} pointsX - Point X coordinates (SOA)
   * @param {Float32Array} pointsY - Point Y coordinates (SOA)
   * @param {Float32Array} pointsZ - Point Z coordinates (SOA)
   * @param {number} camX - Camera X
   * @param {number} camY - Camera Y
   * @param {number} camZ - Camera Z
   * @param {number} count - Number of points
   * @param {Float32Array} outDistSq - Output squared distances
   */
  batchDistanceSquared(
    pointsX,
    pointsY,
    pointsZ,
    camX,
    camY,
    camZ,
    count,
    outDistSq,
  ) {
    this._processCount++;
    if (wasmKernelsAvailable() && count >= this._threshold) {
      this._lastWasmUsed = true;
      this._distWasm(
        pointsX,
        pointsY,
        pointsZ,
        camX,
        camY,
        camZ,
        count,
        outDistSq,
      );
      return;
    }
    this._lastWasmUsed = false;
    this._distJS(pointsX, pointsY, pointsZ, camX, camY, camZ, count, outDistSq);
  }

  /** @private */
  _distWasm(px, py, pz, cx, cy, cz, count, out) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      this._distJS(px, py, pz, cx, cy, cz, count, out);
      return;
    }

    const arrayBytes = align16(count * 4);
    const totalBytes = arrayBytes * 4;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.POINT_CLOUD, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        this._distJS(px, py, pz, cx, cy, cz, count, out);
        return;
      }
      this._ownsArenaSlot = true;
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      new Float32Array(buf, ptr, count).set(px.subarray(0, count));
      new Float32Array(buf, ptr + arrayBytes, count).set(py.subarray(0, count));
      new Float32Array(buf, ptr + arrayBytes * 2, count).set(
        pz.subarray(0, count),
      );
      const outPtr = ptr + arrayBytes * 3;

      wasm.batch_distance_squared(
        ptr,
        ptr + arrayBytes,
        ptr + arrayBytes * 2,
        cx,
        cy,
        cz,
        count,
        outPtr,
      );
      buf = getCesiumWasmMemory().buffer;
      out.set(new Float32Array(buf, outPtr, count));
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:pointcloud] dist failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      this._distJS(px, py, pz, cx, cy, cz, count, out);
    }
  }

  /** @private */
  _distJS(px, py, pz, cx, cy, cz, count, out) {
    for (let i = 0; i < count; i++) {
      const dx = px[i] - cx;
      const dy = py[i] - cy;
      const dz = pz[i] - cz;
      out[i] = dx * dx + dy * dy + dz * dz;
    }
  }

  /**
   * LOD filter: mark points visible if within distance threshold.
   *
   * @param {Float32Array} distSq - Squared distances
   * @param {number} thresholdSq - Max squared distance for visibility
   * @param {number} count - Number of points
   * @param {Uint8Array} visibility - Output visibility flags
   * @returns {number} Number of visible points
   */
  lodFilter(distSq, thresholdSq, count, visibility) {
    this._processCount++;
    if (wasmKernelsAvailable() && count >= this._threshold) {
      this._lastWasmUsed = true;
      return this._lodFilterWasm(distSq, thresholdSq, count, visibility);
    }
    this._lastWasmUsed = false;
    return this._lodFilterJS(distSq, thresholdSq, count, visibility);
  }

  /** @private */
  _lodFilterWasm(distSq, thresholdSq, count, visibility) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      return this._lodFilterJS(distSq, thresholdSq, count, visibility);
    }

    const inputBytes = align16(count * 4);
    const outputBytes = align16(count);
    const totalBytes = inputBytes + outputBytes;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.POINT_CLOUD, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        return this._lodFilterJS(distSq, thresholdSq, count, visibility);
      }
      this._ownsArenaSlot = true;
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      new Float32Array(buf, ptr, count).set(distSq.subarray(0, count));
      const visPtr = ptr + inputBytes;

      const visCount = wasm.lod_filter(ptr, thresholdSq, count, visPtr);
      buf = getCesiumWasmMemory().buffer;
      visibility.set(new Uint8Array(buf, visPtr, count));
      return visCount;
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:pointcloud] lodFilter failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      return this._lodFilterJS(distSq, thresholdSq, count, visibility);
    }
  }

  /** @private */
  _lodFilterJS(distSq, thresholdSq, count, visibility) {
    let visCount = 0;
    for (let i = 0; i < count; i++) {
      const vis = distSq[i] <= thresholdSq ? 1 : 0;
      visibility[i] = vis;
      visCount += vis;
    }
    return visCount;
  }

  /**
   * Compact visible indices into a dense array.
   *
   * @param {Uint8Array} visibility - Visibility flags
   * @param {number} count - Total point count
   * @param {Uint32Array} outIndices - Dense visible index output
   * @returns {number} Number of visible indices
   */
  compactVisible(visibility, count, outIndices) {
    this._processCount++;
    if (wasmKernelsAvailable() && count >= this._threshold) {
      this._lastWasmUsed = true;
      return this._compactVisibleWasm(visibility, count, outIndices);
    }
    this._lastWasmUsed = false;
    return this._compactVisibleJS(visibility, count, outIndices);
  }

  /** @private */
  _compactVisibleWasm(visibility, count, outIndices) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      return this._compactVisibleJS(visibility, count, outIndices);
    }

    const outBytes = align16(count * 4);
    const visBytes = align16(count);
    const totalBytes = outBytes + visBytes;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.POINT_CLOUD, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        return this._compactVisibleJS(visibility, count, outIndices);
      }
      this._ownsArenaSlot = true;
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      const outPtr = ptr;
      const visPtr = ptr + outBytes;
      let buf = memory.buffer;

      new Uint8Array(buf, visPtr, count).set(visibility.subarray(0, count));
      const writeCount = wasm.compact_visible(visPtr, count, outPtr);

      buf = getCesiumWasmMemory().buffer;
      if (writeCount > 0) {
        outIndices.set(new Uint32Array(buf, outPtr, writeCount));
      }
      return writeCount;
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:pointcloud] compactVisible failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      return this._compactVisibleJS(visibility, count, outIndices);
    }
  }

  /** @private */
  _compactVisibleJS(visibility, count, outIndices) {
    let writeIdx = 0;
    for (let i = 0; i < count; i++) {
      if (visibility[i]) {
        outIndices[writeIdx++] = i;
      }
    }
    return writeIdx;
  }

  /**
   * Batch AABB-frustum test for octree nodes.
   *
   * @param {Float32Array} centerX/Y/Z - AABB centers (SOA)
   * @param {Float32Array} halfX/Y/Z - AABB half-extents (SOA)
   * @param {Float32Array} planes - 6 frustum planes (24 floats)
   * @param {number} count - Number of AABBs
   * @param {Uint8Array} visibility - Output visibility flags
   * @returns {number} Number of visible nodes
   */
  batchAABBFrustumTest(
    centerX,
    centerY,
    centerZ,
    halfX,
    halfY,
    halfZ,
    planes,
    count,
    visibility,
  ) {
    this._processCount++;
    if (wasmKernelsAvailable() && count >= this._threshold) {
      this._lastWasmUsed = true;
      return this._aabbWasm(
        centerX,
        centerY,
        centerZ,
        halfX,
        halfY,
        halfZ,
        planes,
        count,
        visibility,
      );
    }
    this._lastWasmUsed = false;
    return this._aabbJS(
      centerX,
      centerY,
      centerZ,
      halfX,
      halfY,
      halfZ,
      planes,
      count,
      visibility,
    );
  }

  /** @private */
  _aabbWasm(cx, cy, cz, hx, hy, hz, planes, count, vis) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._lastWasmUsed = false;
      return this._aabbJS(cx, cy, cz, hx, hy, hz, planes, count, vis);
    }

    const arrayBytes = align16(count * 4);
    const planeBytes = align16(24 * 4);
    const visBytes = align16(count);
    const totalBytes = arrayBytes * 6 + planeBytes + visBytes;

    try {
      const ptr = allocFromSlot(wasm, WasmArenaSlot.POINT_CLOUD, totalBytes);
      if (ptr === 0) {
        this._lastWasmUsed = false;
        return this._aabbJS(cx, cy, cz, hx, hy, hz, planes, count, vis);
      }
      this._ownsArenaSlot = true;
      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }
      let buf = memory.buffer;

      let off = ptr;
      new Float32Array(buf, off, count).set(cx.subarray(0, count));
      off += arrayBytes;
      new Float32Array(buf, off, count).set(cy.subarray(0, count));
      off += arrayBytes;
      new Float32Array(buf, off, count).set(cz.subarray(0, count));
      off += arrayBytes;
      new Float32Array(buf, off, count).set(hx.subarray(0, count));
      off += arrayBytes;
      new Float32Array(buf, off, count).set(hy.subarray(0, count));
      off += arrayBytes;
      new Float32Array(buf, off, count).set(hz.subarray(0, count));
      off += arrayBytes;
      new Float32Array(buf, off, 24).set(planes);
      off += planeBytes;

      const visPtr = off;
      const visCount = wasm.batch_aabb_frustum_test(
        ptr,
        ptr + arrayBytes,
        ptr + arrayBytes * 2,
        ptr + arrayBytes * 3,
        ptr + arrayBytes * 4,
        ptr + arrayBytes * 5,
        ptr + arrayBytes * 6,
        count,
        visPtr,
      );

      buf = getCesiumWasmMemory().buffer;
      vis.set(new Uint8Array(buf, visPtr, count));
      return visCount;
    } catch (e) {
      console.warn(
        "[CesiumJS:WASM:pointcloud] aabb test failed, using JS fallback:",
        e.message,
      );
      this._lastWasmUsed = false;
      return this._aabbJS(cx, cy, cz, hx, hy, hz, planes, count, vis);
    }
  }

  /** @private */
  _aabbJS(cx, cy, cz, hx, hy, hz, planes, count, vis) {
    let visCount = 0;
    const pnx = [],
      pny = [],
      pnz = [],
      pd = [];
    for (let p = 0; p < 6; p++) {
      pnx[p] = planes[p * 4];
      pny[p] = planes[p * 4 + 1];
      pnz[p] = planes[p * 4 + 2];
      pd[p] = planes[p * 4 + 3];
    }

    for (let i = 0; i < count; i++) {
      let visible = true;
      for (let p = 0; p < 6; p++) {
        const dist = pnx[p] * cx[i] + pny[p] * cy[i] + pnz[p] * cz[i] + pd[p];
        const effRadius =
          Math.abs(pnx[p]) * hx[i] +
          Math.abs(pny[p]) * hy[i] +
          Math.abs(pnz[p]) * hz[i];
        if (dist < -effRadius) {
          visible = false;
          break;
        }
      }
      vis[i] = visible ? 1 : 0;
      if (visible) {
        visCount++;
      }
    }
    return visCount;
  }

  /**
   * CPU fallback: sort points by distance (back-to-front) for transparency.
   * Uses the pre-computed distSq array and returns sorted indices.
   * This is the JS fallback for when GPU PointCloudSort compute is unavailable.
   *
   * @param {Float32Array} distSq - Pre-computed squared distances.
   * @param {number} count - Number of points.
   * @param {Uint32Array} outIndices - Output sorted indices.
   */
  sortByDistance(distSq, count, outIndices, context) {
    // GPU path: dispatch bitonic sort on the compute pipeline.
    // Results are read back asynchronously; the first frame sees
    // identity order, subsequent frames see the GPU-sorted result.
    if (this.useGPUSort && context && count >= this._threshold) {
      const fr = this._getGPUSortFR(context);
      if (fr && typeof fr.sort === "function") {
        const encoder = context.currentCommandEncoder;
        if (encoder) {
          fr.sort(encoder, distSq, count);
          // Identity fill — readback from previous frame will be
          // applied by the caller's next testCommands cycle.
          for (let i = 0; i < count; i++) {
            outIndices[i] = i;
          }
          return;
        }
      }
    }

    // CPU fallback: populate + sort indices.
    for (let i = 0; i < count; i++) {
      outIndices[i] = i;
    }
    if (count <= 64) {
      for (let i = 1; i < count; i++) {
        const key = outIndices[i];
        const keyDist = distSq[key];
        let j = i - 1;
        while (j >= 0 && distSq[outIndices[j]] < keyDist) {
          outIndices[j + 1] = outIndices[j];
          j--;
        }
        outIndices[j + 1] = key;
      }
    } else {
      const arr = Array.from(outIndices.subarray(0, count));
      arr.sort((a, b) => distSq[b] - distSq[a]);
      outIndices.set(arr);
    }
  }

  /**
   * Lazily look up the GPU sort feature renderer via the backend-
   * agnostic feature renderer registry. Caches the result so we
   * don't query every frame.
   * @private
   */
  _getGPUSortFR(context) {
    if (this._gpuSortFRChecked) {
      return this._gpuSortFR;
    }
    this._gpuSortFRChecked = true;
    if (context && typeof context.getFeatureRenderer === "function") {
      this._gpuSortFR = context.getFeatureRenderer(
        FeatureRendererKey.POINT_CLOUD_SORT,
      );
    }
    return this._gpuSortFR;
  }

  /**
   * CPU fallback: LOD filter + sort combined operation.
   * Filters by distance, then sorts visible points back-to-front.
   * This is the JS fallback for when GPU PointCloudLOD compute is unavailable.
   *
   * @param {Float32Array} distSq - Pre-computed squared distances.
   * @param {number} lodThresholdSq - Max squared distance for LOD visibility.
   * @param {number} count - Total point count.
   * @param {Uint32Array} outIndices - Dense sorted visible indices.
   * @returns {number} Number of visible points.
   */
  lodFilterAndSort(distSq, lodThresholdSq, count, outIndices) {
    let visCount;
    if (wasmKernelsAvailable() && count >= this._threshold) {
      if (!this._scratchVisibility || this._scratchVisibility.length < count) {
        this._scratchVisibility = new Uint8Array(count);
      }
      const vis = this._scratchVisibility;
      this.lodFilter(distSq, lodThresholdSq, count, vis);
      visCount = this.compactVisible(vis, count, outIndices);
    } else {
      visCount = 0;
      for (let i = 0; i < count; i++) {
        if (distSq[i] <= lodThresholdSq) {
          outIndices[visCount++] = i;
        }
      }
    }
    if (visCount > 1) {
      const sub = outIndices.subarray(0, visCount);
      const arr = Array.from(sub);
      arr.sort((a, b) => distSq[b] - distSq[a]);
      sub.set(arr);
    }
    return visCount;
  }

  getDiagnostics() {
    return {
      wasmReady: this.wasmReady,
      simdActive: isCesiumWasmSimdActive(),
      threshold: this._threshold,
      lastWasmUsed: this._lastWasmUsed,
      processCount: this._processCount,
    };
  }

  /**
   * Releases WASM arena resources owned by this bridge. The arena slot is
   * freed only when a kernel of this bridge allocated from it, whatever the
   * acceleration switch says at the time of the call.
   */
  destroy() {
    if (this._isDestroyed) {
      return;
    }
    const wasm = this._ownsArenaSlot ? getCesiumWasm() : undefined;
    if (wasm) {
      freeSlot(wasm, WasmArenaSlot.POINT_CLOUD);
    }
    this._scratchVisibility = null;
    this._isDestroyed = true;
  }
}

export default WasmPointCloudBridge;
