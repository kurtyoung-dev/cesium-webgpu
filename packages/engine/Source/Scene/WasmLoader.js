import WasmFeatureDetection from "../Core/WasmFeatureDetection.js";
import resolveWasmGlueUrl from "./resolveWasmGlueUrl.js";

/**
 * Shared singleton loader and linear-memory helpers for the first-party
 * `cesium_wasm` module.
 *
 * Centralizing module initialization ensures that concurrent `loadWasm()`
 * calls across multiple `Wasm*Bridge` instances share one `import()`, one
 * `WebAssembly.instantiateStreaming` call, and one `WebAssembly.Memory` heap
 * rather than racing on the module-scoped binding inside `cesium_wasm.js`.
 *
 * @private
 */

let _wasmModule = null;
let _wasmExports = null;
let _wasmLoadingPromise = null;
let _wasmReady = false;
let _simdActive = false;
let _relaxedSimdActive = false;
let _resizableMemoryActive = false;
let _permanentlyUnavailable = false;

/**
 * Whether the WebAssembly acceleration paths are enabled: quantized-mesh and
 * heightmap terrain tessellation, terrain height grids, translucent command
 * radix sort, skinned joint matrices, the primitive geometry pipeline, octree
 * culling and sorting, implicit tiling availability counts,
 * <code>OrientedBoundingBox.fromPoints</code>, the 3D Tiles child pre-cull,
 * MVT decoding, buffer polygon and polyline position encoding, and the
 * time-dynamic point cloud distance, LOD and culling kernels. When false,
 * those paths compute their results in JavaScript and never load
 * <code>cesium_wasm</code>; the buffer point collection's position encoding
 * is not affected. Set through
 * <code>WasmLoader.accelerationEnabled</code> before the first frame; worker
 * tasks receive it in their parameters when they are scheduled.
 *
 * @returns {boolean}
 */
function isCesiumWasmAccelerationEnabled() {
  return WasmFeatureDetection.isAccelerationEnabled();
}

/**
 * Transition a bounded `WebAssembly.Memory` into a growable
 * `ResizableArrayBuffer` when supported by the host runtime so fixed-length
 * typed-array views over `memory.buffer` remain attached across `memory.grow()`.
 * Unbounded memories (such as minimal test mocks without `maximum`) safely
 * retain standard `ArrayBuffer` semantics.
 *
 * @param {WebAssembly.Memory|undefined} mem
 * @returns {boolean}
 * @private
 */
function enableResizableWasmMemory(mem) {
  if (!mem || typeof mem.toResizableBuffer !== "function") {
    return false;
  }
  try {
    const buf = mem.toResizableBuffer();
    return Boolean(buf && buf.resizable === true);
  } catch {
    return false;
  }
}

/**
 * Round `byteLength` up to the next 16-byte boundary so `Float32Array`,
 * `Float64Array`, `Uint32Array`, and WASM `v128` SIMD loads/stores inside a
 * shared arena allocation stay aligned regardless of input element counts.
 *
 * @param {number} byteLength
 * @returns {number}
 */
/* @__NO_SIDE_EFFECTS__ */
function align16(byteLength) {
  return (byteLength + 15) & ~15;
}

/**
 * Return the loaded wasm-bindgen JS glue module, or `null` when not yet ready.
 *
 * @returns {object|null}
 */
function getCesiumWasm() {
  return _wasmModule;
}

/**
 * Resolve the shared `WebAssembly.Memory` instance from the initialized WASM
 * exports regardless of whether the glue exposes it on the init return value
 * or as a named export.
 *
 * @returns {WebAssembly.Memory|undefined}
 */
function getCesiumWasmMemory() {
  return (
    _wasmExports?.memory ??
    _wasmModule?.__wbindgen_export_0 ??
    _wasmModule?.memory
  );
}

/**
 * Whether `cesium_wasm` has loaded, passed version validation, and is ready.
 *
 * @returns {boolean}
 */
function isCesiumWasmReady() {
  return _wasmReady && _wasmModule !== null;
}

/**
 * Whether SIMD128 execution is active on the loaded `cesium_wasm` module.
 *
 * @returns {boolean}
 */
function isCesiumWasmSimdActive() {
  return _simdActive;
}

/**
 * Whether WebAssembly 3.0 Relaxed-SIMD execution is active on `cesium_wasm`.
 *
 * @returns {boolean}
 */
function isCesiumWasmRelaxedSimdActive() {
  return _relaxedSimdActive;
}

/**
 * Whether `cesium_wasm` linear memory is backed by a growable
 * `ResizableArrayBuffer` so fixed-length typed-array views stay attached across
 * `memory.grow()`.
 *
 * @returns {boolean}
 */
function isCesiumWasmResizableMemoryActive() {
  return _resizableMemoryActive;
}

/**
 * Load and validate `cesium_wasm` once across all bridges.
 *
 * Checks runtime WASM SIMD128 support before fetching the SIMD-compiled
 * binary, deduplicates concurrent cold-start loads onto a single promise, and
 * verifies `WasmFeatureDetection.checkVersionMatch` before publishing the
 * module handle.
 *
 * @param {string} [bridgeName="wasm"] Calling bridge identifier for diagnostics.
 * @param {string} [glueUrlOverride] Optional override URL for tests.
 * @param {object} [options] Optional feature gates.
 * @param {boolean} [options.requireSimd=true] Require SIMD128 host support.
 * @param {boolean} [options.requireRelaxedSimd=true] Require Relaxed-SIMD host support when SIMD is required.
 * @returns {Promise<boolean>}
 */
function loadCesiumWasm(bridgeName = "wasm", glueUrlOverride, options) {
  if (_wasmReady && _wasmModule !== null) {
    return Promise.resolve(true);
  }
  if (_permanentlyUnavailable) {
    return Promise.resolve(false);
  }
  if (_wasmLoadingPromise !== null) {
    return _wasmLoadingPromise;
  }

  const requireSimd = options?.requireSimd !== false;
  const requireRelaxedSimd =
    requireSimd && options?.requireRelaxedSimd !== false;
  const missingSimd = requireSimd && !WasmFeatureDetection.checkSIMDSupport();
  const missingRelaxed =
    requireRelaxedSimd && !WasmFeatureDetection.checkRelaxedSIMDSupport();
  const missingTailCall = !WasmFeatureDetection.checkTailCallSupport();
  const missingExtConst = !WasmFeatureDetection.checkExtendedConstSupport();

  if (missingSimd || missingRelaxed || missingTailCall || missingExtConst) {
    console.warn(
      `[CesiumJS:WASM:${bridgeName}] Host lacks required WASM features (` +
        `simd=${!missingSimd}, relaxedSimd=${!missingRelaxed}, ` +
        `tailCall=${!missingTailCall}, extendedConst=${!missingExtConst}); using JS fallback.`,
    );
    _permanentlyUnavailable = true;
    return Promise.resolve(false);
  }

  const resolvedGlueUrl =
    typeof glueUrlOverride === "string" && glueUrlOverride.length > 0
      ? glueUrlOverride
      : resolveWasmGlueUrl();

  _wasmLoadingPromise = import(
    /* @vite-ignore */
    /* webpackIgnore: true */
    resolvedGlueUrl
  )
    .then((glueModule) => {
      const initPromise =
        typeof glueModule.default === "function"
          ? Promise.resolve(glueModule.default())
          : Promise.resolve(glueModule);
      return initPromise.then((exportsObj) => ({ glueModule, exportsObj }));
    })
    .then(({ glueModule, exportsObj }) => {
      if (!WasmFeatureDetection.checkVersionMatch(glueModule, bridgeName)) {
        _permanentlyUnavailable = true;
        _wasmReady = false;
        _resizableMemoryActive = false;
        _wasmModule = null;
        _wasmExports = null;
        return false;
      }

      _simdActive = WasmFeatureDetection.checkModuleSIMD(
        glueModule,
        bridgeName,
      );
      _relaxedSimdActive = WasmFeatureDetection.checkModuleRelaxedSIMD(
        glueModule,
        bridgeName,
      );
      _wasmExports = exportsObj;
      _wasmModule = glueModule;
      _resizableMemoryActive = enableResizableWasmMemory(getCesiumWasmMemory());
      _wasmReady = true;
      return true;
    })
    .catch((err) => {
      console.warn(
        `[CesiumJS:WASM:${bridgeName}] WASM load failed, using JS fallback:`,
        err?.message ?? err,
      );
      // Latch permanently only for binary/ISA incompatibilities (CompileError /
      // LinkError) so transient fetch/AbortError cancellations remain retryable.
      const isPermanentIncompat =
        err instanceof WebAssembly.CompileError ||
        err instanceof WebAssembly.LinkError;
      _permanentlyUnavailable = isPermanentIncompat;
      _wasmLoadingPromise = null;
      _wasmReady = false;
      _resizableMemoryActive = false;
      return false;
    });

  return _wasmLoadingPromise;
}

/**
 * Inject or clear a mock WASM module for deterministic unit and mutant testing.
 *
 * @param {object|null} mockModule
 * @param {object|null} [mockExports]
 * @param {boolean} [simdActive=true]
 * @private
 */
function _setCesiumWasmForTest(
  mockModule,
  mockExports = null,
  simdActive = true,
) {
  _wasmLoadingPromise = null;
  _permanentlyUnavailable = false;
  if (mockModule === null || mockModule === undefined) {
    _wasmModule = null;
    _wasmExports = null;
    _wasmReady = false;
    _simdActive = false;
    _relaxedSimdActive = false;
    _resizableMemoryActive = false;
    return;
  }
  _wasmModule = mockModule;
  _wasmExports = mockExports ?? mockModule;
  _resizableMemoryActive = enableResizableWasmMemory(getCesiumWasmMemory());
  _wasmReady = true;
  _simdActive = Boolean(simdActive);
  _relaxedSimdActive =
    typeof mockModule.has_relaxed_simd === "function"
      ? Boolean(mockModule.has_relaxed_simd())
      : Boolean(simdActive);
}

const WasmLoader = Object.freeze({
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmAccelerationEnabled,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  isCesiumWasmRelaxedSimdActive,
  isCesiumWasmResizableMemoryActive,
  loadCesiumWasm,
  _setCesiumWasmForTest,

  /**
   * When true, the WebAssembly acceleration paths listed on
   * <code>isCesiumWasmAccelerationEnabled</code> load and use
   * <code>cesium_wasm</code>; when false they run in JavaScript.
   *
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   * @private
   */
  get accelerationEnabled() {
    return WasmFeatureDetection.isAccelerationEnabled();
  },
  set accelerationEnabled(value) {
    WasmFeatureDetection.setAccelerationEnabled(value);
  },
});

export {
  align16,
  getCesiumWasm,
  getCesiumWasmMemory,
  isCesiumWasmAccelerationEnabled,
  isCesiumWasmReady,
  isCesiumWasmSimdActive,
  isCesiumWasmRelaxedSimdActive,
  isCesiumWasmResizableMemoryActive,
  loadCesiumWasm,
  _setCesiumWasmForTest,
};
export default WasmLoader;
