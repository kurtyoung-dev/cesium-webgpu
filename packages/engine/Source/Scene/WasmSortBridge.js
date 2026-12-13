import { defined } from "@cesium/core";
import {
  DEFAULT_COMMAND_SORT_LAYER,
  DEFAULT_COMMAND_SORT_PRIORITY,
  getCommandDistanceSquaredForSort,
  isCommandOrderingGPUEncodable,
  normalizeCommandMaterialSortId,
  normalizeCommandSortByte,
} from "../Renderer/CommandOrdering.js";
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
 * Whether the WebAssembly radix sort may run: acceleration is enabled and
 * the shared module is ready.
 *
 * @returns {boolean}
 * @private
 */
function wasmKernelsAvailable() {
  return isCesiumWasmAccelerationEnabled() && isCesiumWasmReady();
}

// Scratch buffers for float32 ↔ uint32 reinterpretation
const _scratchArrayBuffer = new ArrayBuffer(4);
const _scratchFloat32 = new Float32Array(_scratchArrayBuffer);
const _scratchUint32 = new Uint32Array(_scratchArrayBuffer);

/**
 * JavaScript bridge for WASM-accelerated radix sort of structured sort keys.
 *
 * When WASM is available and command count exceeds the threshold, this bridge
 * packs multi-level sort keys (layer, priority, material, distance) into
 * 64-bit integers and uses O(N) radix sort instead of O(N log N) comparison sort.
 *
 * The 64-bit packed key layout:
 * ```
 * ┌──────────┬───────────┬───────────┬──────────────────────┐
 * │ Layer    │ Priority  │ Material  │ Distance (float32)   │
 * │ (8 bits) │ (8 bits)  │ (16 bits) │ (32 bits)            │
 * └──────────┴───────────┴───────────┴──────────────────────┘
 * ```
 *
 * @alias WasmSortBridge
 * @private
 */
class WasmSortBridge {
  /**
   * @param {object} [options] Configuration options.
   * @param {number} [options.threshold=5000] Minimum commands to activate WASM.
   * @param {number} [options.capacity=65536] Maximum commands to sort.
   */
  constructor(options) {
    options = options ?? {};

    /**
     * Minimum command count before WASM sort activates.
     * @type {number}
     * @default 5000
     */
    this.threshold = options.threshold ?? 5000;

    /**
     * Maximum sortable commands.
     * @type {number}
     */
    this.capacity = options.capacity ?? 65536;

    /**
     * Packed sort key buffer — high 32 bits (layer + priority + material).
     * @type {Uint32Array}
     * @private
     */
    this._keysHigh = new Uint32Array(this.capacity);

    /**
     * Packed sort key buffer — low 32 bits (distance as float32 bits).
     * @type {Uint32Array}
     * @private
     */
    this._keysLow = new Uint32Array(this.capacity);

    /**
     * Index array — sorted indices output.
     * @type {Uint32Array}
     * @private
     */
    this._indices = new Uint32Array(this.capacity);

    /**
     * Per-frame statistics.
     * @type {object}
     * @private
     */
    this._stats = {
      sortTimeMs: 0,
      commandCount: 0,
      usedWasm: false,
    };

    this._isDestroyed = false;
    // True once the radix sort of this bridge has allocated from its arena slot.
    this._ownsArenaSlot = false;
  }

  /**
   * Whether WASM radix sort is available.
   * @type {boolean}
   * @readonly
   */
  get isAvailable() {
    return !this._isDestroyed && wasmKernelsAvailable();
  }

  /**
   * Whether the WASM module is loaded and ready. Alias of {@link WasmSortBridge#isAvailable}
   * that matches the `wasmReady` accessor on the other Wasm*Bridge classes so a
   * single load-state probe works uniformly across all bridges.
   * @type {boolean}
   * @readonly
   */
  get wasmReady() {
    return !this._isDestroyed && wasmKernelsAvailable();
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
   * Per-frame sort statistics.
   * @type {object}
   * @readonly
   */
  get stats() {
    return this._stats;
  }

  /**
   * Ensure internal key and index arrays can hold at least `requiredCount` commands.
   *
   * @param {number} requiredCount
   * @private
   */
  _ensureCapacity(requiredCount) {
    if (requiredCount <= this.capacity) {
      return;
    }
    const nextCap = Math.max(requiredCount, this.capacity * 2);
    this.capacity = nextCap;
    this._keysHigh = new Uint32Array(nextCap);
    this._keysLow = new Uint32Array(nextCap);
    this._indices = new Uint32Array(nextCap);
  }

  /**
   * Packs a command's multi-level sort properties into a 64-bit key
   * (stored as two 32-bit integers).
   *
   * @param {object} command A DrawCommand.
   * @param {number} distanceSquared Squared distance to camera.
   * @param {boolean} backToFront Whether to sort back-to-front.
   * @param {number} index Index into the key arrays.
   * @param {boolean} [includeMaterial=true] Whether materialSortId participates in high key.
   * @private
   */
  _packKey(
    command,
    distanceSquared,
    backToFront,
    index,
    includeMaterial = true,
  ) {
    const layer = normalizeCommandSortByte(
      command.sortLayer,
      DEFAULT_COMMAND_SORT_LAYER,
    );
    const priority = normalizeCommandSortByte(
      command.sortPriority,
      DEFAULT_COMMAND_SORT_PRIORITY,
    );
    const material = includeMaterial
      ? normalizeCommandMaterialSortId(command.materialSortId)
      : 0;

    this._keysHigh[index] = ((layer << 24) | (priority << 16) | material) >>> 0;

    const clampedDistSq = Math.max(0.0, distanceSquared);
    const distance = Math.sqrt(clampedDistSq);
    const distFloat32 = Math.fround(distance);

    _scratchFloat32[0] = distFloat32;
    let distBits = _scratchUint32[0];

    if (backToFront) {
      distBits = ~distBits >>> 0;
    }

    this._keysLow[index] = distBits;
  }

  /**
   * Packs all commands' sort keys and performs radix sort.
   *
   * @param {Array} commands Array of DrawCommands to sort.
   * @param {object} cameraPosition Camera position for distance.
   * @param {boolean} backToFront Sort direction.
   * @param {boolean} [includeMaterial=true] Whether materialSortId participates in high key.
   * @returns {Uint32Array} Sorted indices (first `commands.length` elements are populated).
   */
  sortWithPackedKeys(
    commands,
    cameraPosition,
    backToFront,
    includeMaterial = true,
  ) {
    const startTime = performance.now();
    const count = commands.length;
    this._ensureCapacity(count);

    for (let i = 0; i < count; i++) {
      const cmd = commands[i];
      const dist = defined(cmd.boundingVolume)
        ? getCommandDistanceSquaredForSort(cmd, cameraPosition)
        : 0;
      this._packKey(cmd, dist, backToFront, i, includeMaterial);
      this._indices[i] = i;
    }

    if (wasmKernelsAvailable() && count >= this.threshold) {
      this._stats.usedWasm = this._sortWasm(count);
    } else {
      radixSortByKey(this._indices, this._keysHigh, this._keysLow, count);
      this._stats.usedWasm = false;
    }

    this._stats.sortTimeMs = performance.now() - startTime;
    this._stats.commandCount = count;

    return this._indices;
  }

  /**
   * Sort `commands` in place using packed 64-bit radix sort when every command
   * is losslessly encodable (no custom `sortKey` overrides). Returns `false`
   * when callers must fall back to comparison-based `mergeSort`.
   *
   * @param {Array} commands
   * @param {object} cameraPosition
   * @param {boolean} backToFront
   * @param {boolean} [includeMaterial=false]
   * @returns {boolean}
   */
  sortCommandsInPlace(
    commands,
    cameraPosition,
    backToFront,
    includeMaterial = false,
  ) {
    const count = commands.length;
    if (count <= 1) {
      return true;
    }
    for (let i = 0; i < count; i++) {
      if (!isCommandOrderingGPUEncodable(commands[i])) {
        return false;
      }
    }

    const indices = this.sortWithPackedKeys(
      commands,
      cameraPosition,
      backToFront,
      includeMaterial,
    );
    if (!this._scratchCommands || this._scratchCommands.length < count) {
      this._scratchCommands = new Array(count);
    }
    const scratch = this._scratchCommands;
    for (let i = 0; i < count; i++) {
      scratch[i] = commands[indices[i]];
    }
    for (let i = 0; i < count; i++) {
      commands[i] = scratch[i];
      scratch[i] = undefined;
    }
    return true;
  }

  /**
   * Asynchronously loads the WASM sorting module.
   *
   * @returns {Promise<boolean>} True if WASM loaded successfully.
   */
  loadWasm() {
    if (!isCesiumWasmAccelerationEnabled()) {
      return Promise.resolve(false);
    }
    return loadCesiumWasm("sort");
  }

  /**
   * WASM radix sort — copies packed keys into WASM linear memory,
   * calls the O(N) radix sort, reads sorted indices back.
   *
   * @param {number} count Number of elements to sort.
   * @returns {boolean}
   * @private
   */
  _sortWasm(count) {
    const wasm = getCesiumWasm();
    if (!wasm) {
      radixSortByKey(this._indices, this._keysHigh, this._keysLow, count);
      return false;
    }

    const u32Bytes = align16(count * 4);
    const totalBytes = u32Bytes * 4; // indices + keysHigh + keysLow + temp

    try {
      const basePtr = allocFromSlot(wasm, WasmArenaSlot.SORT, totalBytes);
      if (basePtr === 0) {
        radixSortByKey(this._indices, this._keysHigh, this._keysLow, count);
        return false;
      }
      this._ownsArenaSlot = true;

      const memory = getCesiumWasmMemory();
      if (memory === undefined) {
        throw new Error("wasm linear memory unavailable");
      }

      const idxPtr = basePtr;
      const highPtr = basePtr + u32Bytes;
      const lowPtr = basePtr + u32Bytes * 2;
      const tempPtr = basePtr + u32Bytes * 3;

      let memBuf = memory.buffer;
      new Uint32Array(memBuf, idxPtr, count).set(
        this._indices.subarray(0, count),
      );
      new Uint32Array(memBuf, highPtr, count).set(
        this._keysHigh.subarray(0, count),
      );
      new Uint32Array(memBuf, lowPtr, count).set(
        this._keysLow.subarray(0, count),
      );

      wasm.radix_sort_keys(idxPtr, highPtr, lowPtr, count, tempPtr);

      memBuf = getCesiumWasmMemory().buffer;
      const sortedView = new Uint32Array(memBuf, idxPtr, count);
      this._indices.set(sortedView);
      return true;
    } catch (e) {
      console.warn(
        "[CesiumJS:WasmSortBridge] WASM sort failed, using JS fallback:",
        e.message,
      );
      radixSortByKey(this._indices, this._keysHigh, this._keysLow, count);
      return false;
    }
  }

  /**
   * Returns diagnostic info.
   * @returns {string} Diagnostic string.
   */
  getDiagnostics() {
    return [
      `=== WasmSortBridge (WASM: ${this.wasmReady ? "READY" : "NOT LOADED"}, SIMD: ${isCesiumWasmSimdActive()}) ===`,
      `Threshold: ${this.threshold} commands`,
      `Last sort: ${this._stats.commandCount} commands in ${this._stats.sortTimeMs.toFixed(2)}ms`,
      `Used WASM: ${this._stats.usedWasm}`,
    ].join("\n");
  }

  /**
   * Releases WASM arena resources owned by this bridge. The arena slot is
   * freed only when the radix sort of this bridge allocated from it, whatever
   * the acceleration switch says at the time of the call.
   */
  destroy() {
    if (this._isDestroyed) {
      return;
    }
    const wasm = this._ownsArenaSlot ? getCesiumWasm() : undefined;
    if (wasm) {
      freeSlot(wasm, WasmArenaSlot.SORT);
    }
    this._isDestroyed = true;
  }
}

/**
 * 8-bit radix sort on packed 64-bit keys (high + low words).
 * Sorts indices array in-place based on key values.
 * 8 passes (4 bytes per word × 2 words), O(8N) = O(N).
 *
 * @param {Uint32Array} indices Index array to sort.
 * @param {Uint32Array} keysHigh High 32-bit key words.
 * @param {Uint32Array} keysLow Low 32-bit key words.
 * @param {number} count Number of elements.
 * @private
 */
function radixSortByKey(indices, keysHigh, keysLow, count) {
  const temp = new Uint32Array(count);
  const counts = new Uint32Array(256);

  // Sort by low word first (least significant), then high word
  for (let byte = 0; byte < 4; byte++) {
    const shift = byte * 8;
    counts.fill(0);

    for (let i = 0; i < count; i++) {
      const key = (keysLow[indices[i]] >>> shift) & 0xff;
      counts[key]++;
    }

    let sum = 0;
    for (let i = 0; i < 256; i++) {
      const c = counts[i];
      counts[i] = sum;
      sum += c;
    }

    for (let i = 0; i < count; i++) {
      const idx = indices[i];
      const key = (keysLow[idx] >>> shift) & 0xff;
      temp[counts[key]++] = idx;
    }

    for (let i = 0; i < count; i++) {
      indices[i] = temp[i];
    }
  }

  for (let byte = 0; byte < 4; byte++) {
    const shift = byte * 8;
    counts.fill(0);

    for (let i = 0; i < count; i++) {
      const key = (keysHigh[indices[i]] >>> shift) & 0xff;
      counts[key]++;
    }

    let sum = 0;
    for (let i = 0; i < 256; i++) {
      const c = counts[i];
      counts[i] = sum;
      sum += c;
    }

    for (let i = 0; i < count; i++) {
      const idx = indices[i];
      const key = (keysHigh[idx] >>> shift) & 0xff;
      temp[counts[key]++] = idx;
    }

    for (let i = 0; i < count; i++) {
      indices[i] = temp[i];
    }
  }
}

export default WasmSortBridge;
