import SOABoundingSphereLayout from "./SOABoundingSphereLayout.js";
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
 * JavaScript bridge for WASM-accelerated frustum culling using SIMD.
 *
 * Manages a SharedArrayBuffer-backed SOA layout for bounding sphere data
 * and frustum planes. When a WASM module is loaded, culling is dispatched
 * to WASM SIMD for ~10x speedup over JS. Falls back to JS implementation.
 *
 * @alias WasmCullBridge
 * @private
 */
class WasmCullBridge {
  /**
   * @param {object} [options] Configuration options.
   * @param {number} [options.capacity=65536] Maximum bounding spheres.
   * @param {boolean} [options.useSharedMemory=false] Use SharedArrayBuffer.
   * @param {number} [options.threshold=500] Min spheres for WASM activation.
   */
  constructor(options) {
    options = options ?? {};

    /**
     * SOA bounding sphere layout for SIMD batch processing.
     * @type {SOABoundingSphereLayout}
     */
    this.soaLayout = new SOABoundingSphereLayout(
      options.capacity ?? 65536,
      options.useSharedMemory ?? false,
    );

    /**
     * Frustum planes buffer (6 planes × 4 floats = 24 floats).
     * @type {Float32Array}
     * @private
     */
    this._frustumPlanes = new Float32Array(24);

    /**
     * Minimum sphere count for WASM activation.
     * @type {number}
     */
    this.threshold = options.threshold ?? 500;

    /**
     * Per-frame statistics.
     * @type {object}
     * @private
     */
    this._stats = {
      spheresTested: 0,
      spheresVisible: 0,
      cullTimeMs: 0,
      usedWasm: false,
    };

    this._isDestroyed = false;
  }

  /**
   * Whether WASM culling is available.
   * @type {boolean}
   * @readonly
   */
  get isAvailable() {
    return !this._isDestroyed && isCesiumWasmReady();
  }

  /**
   * Whether the WASM module is loaded and ready. Alias of {@link WasmCullBridge#isAvailable}
   * that matches the `wasmReady` accessor on the other Wasm*Bridge classes so a
   * single load-state probe works uniformly across all bridges.
   * @type {boolean}
   * @readonly
   */
  get wasmReady() {
    return !this._isDestroyed && isCesiumWasmReady();
  }

  /**
   * Whether the loaded WASM module has SIMD enabled.
   * @type {boolean}
   * @readonly
   */
  get simdActive() {
    return !this._isDestroyed && isCesiumWasmSimdActive();
  }

  /**
   * Per-frame statistics.
   * @type {object}
   * @readonly
   */
  get stats() {
    return this._stats;
  }

  /**
   * Packs frustum planes from a CullingVolume into the flat float32 buffer.
   * Accepts both `Cartesian4` (`x, y, z, w`) planes from `CullingVolume` and
   * `Plane` (`normal, distance`) objects, zeroing any unused plane slots when
   * fewer than 6 planes are supplied.
   *
   * @param {CullingVolume} cullingVolume The camera frustum.
   * @param {Cartesian3} [cameraPosition] Optional camera origin for RTE plane shifting.
   */
  packFrustumPlanes(cullingVolume, cameraPosition) {
    const planes = cullingVolume?.planes ?? [];
    const planeCount = Math.min(6, planes.length);
    const hasCam =
      cameraPosition !== null &&
      cameraPosition !== undefined &&
      typeof cameraPosition.x === "number";
    const camX = hasCam ? cameraPosition.x : 0.0;
    const camY = hasCam ? cameraPosition.y : 0.0;
    const camZ = hasCam ? cameraPosition.z : 0.0;

    for (let i = 0; i < planeCount; i++) {
      const plane = planes[i];
      const offset = i * 4;
      const normal = plane.normal;
      const nx = normal !== undefined ? normal.x : plane.x;
      const ny = normal !== undefined ? normal.y : plane.y;
      const nz = normal !== undefined ? normal.z : plane.z;
      const dist = plane.distance !== undefined ? plane.distance : plane.w;
      this._frustumPlanes[offset] = nx;
      this._frustumPlanes[offset + 1] = ny;
      this._frustumPlanes[offset + 2] = nz;
      this._frustumPlanes[offset + 3] = hasCam
        ? dist + nx * camX + ny * camY + nz * camZ
        : dist;
    }
    for (let i = planeCount; i < 6; i++) {
      const offset = i * 4;
      this._frustumPlanes[offset] = 0.0;
      this._frustumPlanes[offset + 1] = 0.0;
      this._frustumPlanes[offset + 2] = 0.0;
      this._frustumPlanes[offset + 3] = 0.0;
    }
  }

  /**
   * Performs batch frustum culling on all populated bounding spheres.
   * Uses WASM SIMD when available, falls back to JS.
   *
   * @param {CullingVolume} cullingVolume The camera frustum.
   * @param {Array} commands The command list (for SOA population).
   * @param {Cartesian3} [cameraPosition] Optional camera position for FP64 RTE subtraction.
   * @returns {Array} Array of visible command indices.
   */
  cullCommands(cullingVolume, commands, cameraPosition) {
    const startTime = performance.now();

    if (commands.length > this.soaLayout.capacity) {
      this.soaLayout.resize(commands.length * 2);
    }

    this.soaLayout.populate(commands);
    const count = this.soaLayout.count;
    const hasCam =
      cameraPosition !== null &&
      cameraPosition !== undefined &&
      typeof cameraPosition.x === "number";
    if (hasCam && count > 0) {
      const camX = cameraPosition.x;
      const camY = cameraPosition.y;
      const camZ = cameraPosition.z;
      const cx = this.soaLayout.centerX;
      const cy = this.soaLayout.centerY;
      const cz = this.soaLayout.centerZ;
      const cmdIdx = this.soaLayout.commandIndices;
      for (let i = 0; i < count; i++) {
        const bv = commands[cmdIdx[i]]?.boundingVolume;
        const center = bv?.center;
        if (center !== undefined) {
          cx[i] = center.x - camX;
          cy[i] = center.y - camY;
          cz[i] = center.z - camZ;
        }
      }
    }
    this.packFrustumPlanes(cullingVolume, hasCam ? cameraPosition : undefined);

    this._stats.spheresTested = count;

    if (
      isCesiumWasmAccelerationEnabled() &&
      isCesiumWasmReady() &&
      count >= this.threshold
    ) {
      this._stats.usedWasm = this._cullWasm(count);
    } else {
      this._cullJS(count);
      this._stats.usedWasm = false;
    }

    const visibleIndices = [];
    const visibility = this.soaLayout.visibility;
    const commandIndices = this.soaLayout.commandIndices;
    for (let i = 0; i < count; i++) {
      if (visibility[i] === 1) {
        visibleIndices.push(commandIndices[i]);
      }
    }

    this._stats.spheresVisible = visibleIndices.length;
    this._stats.cullTimeMs = performance.now() - startTime;

    return visibleIndices;
  }

  /**
   * JS fallback frustum culling — tests each sphere against 6 planes.
   * @param {number} count Number of spheres to test.
   * @private
   */
  _cullJS(count) {
    const cx = this.soaLayout.centerX;
    const cy = this.soaLayout.centerY;
    const cz = this.soaLayout.centerZ;
    const r = this.soaLayout.radius;
    const vis = this.soaLayout.visibility;
    const planes = this._frustumPlanes;

    for (let i = 0; i < count; i++) {
      const x = cx[i];
      const y = cy[i];
      const z = cz[i];
      const radius = r[i];
      let visible = 1;

      for (let p = 0; p < 6; p++) {
        const offset = p * 4;
        const dot =
          planes[offset] * x +
          planes[offset + 1] * y +
          planes[offset + 2] * z +
          planes[offset + 3];

        if (dot < -radius) {
          visible = 0;
          break;
        }
      }

      vis[i] = visible;
    }
  }

  /**
   * Asynchronously loads the WASM culling module.
   * Performs SIMD feature detection and version checking per .clinerules mandates.
   *
   * @returns {Promise<boolean>} True if WASM loaded successfully.
   */
  loadWasm() {
    return loadCesiumWasm("cull");
  }

  /**
   * WASM SIMD frustum culling — copies SOA data into WASM linear memory,
   * calls the SIMD batch function, and reads visibility results back.
   *
   * @param {number} count Number of spheres to test.
   * @returns {boolean} True when WASM executed, false on fallback.
   * @private
   */
  _cullWasm(count) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      this._cullJS(count);
      return false;
    }

    const floatBytes = align16(count * 4);
    const planesBytes = align16(24 * 4);
    const visBytes = align16(count);
    const totalBytes = floatBytes * 4 + planesBytes + visBytes;

    try {
      const basePtr = allocFromSlot(wasm, WasmArenaSlot.CULL, totalBytes);
      if (basePtr === 0) {
        this._cullJS(count);
        return false;
      }

      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }

      const cxPtr = basePtr;
      const cyPtr = basePtr + floatBytes;
      const czPtr = basePtr + floatBytes * 2;
      const rPtr = basePtr + floatBytes * 3;
      const plPtr = basePtr + floatBytes * 4;
      const visPtr = plPtr + planesBytes;

      let memBuf = memory.buffer;
      new Float32Array(memBuf, cxPtr, count).set(
        this.soaLayout.centerX.subarray(0, count),
      );
      new Float32Array(memBuf, cyPtr, count).set(
        this.soaLayout.centerY.subarray(0, count),
      );
      new Float32Array(memBuf, czPtr, count).set(
        this.soaLayout.centerZ.subarray(0, count),
      );
      new Float32Array(memBuf, rPtr, count).set(
        this.soaLayout.radius.subarray(0, count),
      );
      new Float32Array(memBuf, plPtr, 24).set(this._frustumPlanes);

      wasm.frustum_cull_batch(cxPtr, cyPtr, czPtr, rPtr, plPtr, visPtr, count);

      memBuf = getCesiumWasmMemory().buffer;
      const wasmVis = new Uint8Array(memBuf, visPtr, count);
      this.soaLayout.visibility.set(wasmVis);
      return true;
    } catch (e) {
      console.warn(
        "[CesiumJS:WasmCullBridge] WASM cull failed, using JS fallback:",
        e.message,
      );
      this._cullJS(count);
      return false;
    }
  }

  /**
   * Returns diagnostic info.
   * @returns {string} Diagnostic string.
   */
  getDiagnostics() {
    return [
      `=== WasmCullBridge (WASM: ${isCesiumWasmReady() ? "READY" : "NOT LOADED"}, SIMD: ${isCesiumWasmSimdActive()}) ===`,
      `Threshold: ${this.threshold} spheres`,
      `Last cull: ${this._stats.spheresTested} tested, ${this._stats.spheresVisible} visible`,
      `Time: ${this._stats.cullTimeMs.toFixed(2)}ms`,
      `Used WASM: ${this._stats.usedWasm}`,
    ].join("\n");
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
      freeSlot(wasm, WasmArenaSlot.CULL);
    }
    this._isDestroyed = true;
  }
}

export default WasmCullBridge;
