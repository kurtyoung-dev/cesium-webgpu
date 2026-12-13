/**
 * Shared utility for WASM feature detection and version checking.
 *
 * Provides SIMD support detection via WebAssembly.validate(),
 * version compatibility checking, and common WASM loading helpers.
 * All WASM bridges should use this module rather than implementing
 * detection logic independently.
 *
 * @private
 */

let _simdSupported = null;
let _relaxedSimdSupported = null;
let _tailCallSupported = null;
let _extendedConstSupported = null;
let _wasmSupported = null;

/**
 * Expected WASM module version — must match `version()` from lib.rs.
 * Bump when the Rust WASM API changes.
 * - v1: initial frustum cull + radix sort
 * - v2: terrain/RTE/matrix/point-cloud additions
 * - v3: FORK-45 per-bridge arena slots (alloc_buffer_slot family)
 * - v4: 16 arena slots + hydrography rasterization and ocean CDLOD kernels
 * - v5: MVT decode/earcut/RTC, Zstandard decompression, geometry pipeline,
 *   implicit-tiling popcount/OBB, and 16x16 terrain height grid
 * @type {number}
 */
const EXPECTED_WASM_VERSION = 5;

/**
 * SIMD test bytes — a minimal valid WASM module using v128:
 * (module (func (result v128) v128.const i32x4 0 0 0 0))
 * @type {Uint8Array}
 * @private
 */
const SIMD_TEST_BYTES = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d, // magic: \0asm
  0x01,
  0x00,
  0x00,
  0x00, // version: 1
  0x01,
  0x05,
  0x01,
  0x60, // type section: 1 func type, () -> v128
  0x00,
  0x01,
  0x7b,
  0x03,
  0x02,
  0x01,
  0x00, // function section: 1 function, type 0
  0x0a,
  0x0a,
  0x01,
  0x08, // code section
  0x00,
  0x41,
  0x00,
  0xfd, // v128.const i32x4 0 0 0 0
  0x0f,
  0xfd,
  0x62,
  0x0b,
]);

/**
 * Check if WASM SIMD128 is supported in this browser.
 * Uses WebAssembly.validate() with a minimal SIMD module.
 * Result is cached after first call.
 *
 * @returns {boolean} True if SIMD128 is supported.
 */
function checkSIMDSupport() {
  if (_simdSupported !== null) {
    return _simdSupported;
  }

  try {
    _simdSupported =
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.validate === "function" &&
      WebAssembly.validate(SIMD_TEST_BYTES);
  } catch (e) {
    _simdSupported = false;
  }

  return _simdSupported;
}

/**
 * Minimal valid WebAssembly 3.0 Relaxed-SIMD module:
 * (module (func (result v128) (local v128)
 *   local.get 0  local.get 0  local.get 0  f32x4.relaxed_madd))
 * Opcode 0xfd 0x105 (LEB128: 0xfd 0x85 0x02).
 * @type {Uint8Array}
 * @private
 */
const RELAXED_SIMD_TEST_BYTES = new Uint8Array([
  0x00,
  0x61,
  0x73,
  0x6d, // magic: \0asm
  0x01,
  0x00,
  0x00,
  0x00, // version: 1
  0x01,
  0x05,
  0x01,
  0x60,
  0x00,
  0x01,
  0x7b, // type 0: () -> v128
  0x03,
  0x02,
  0x01,
  0x00, // func 0: type 0
  0x0a,
  0x0f,
  0x01,
  0x0d, // code section: 1 func, 13-byte body
  0x01,
  0x01,
  0x7b, // 1 local of type v128
  0x20,
  0x00, // local.get 0
  0x20,
  0x00, // local.get 0
  0x20,
  0x00, // local.get 0
  0xfd,
  0x85,
  0x02, // f32x4.relaxed_madd (0x105)
  0x0b, // end
]);

/**
 * Check if WebAssembly 3.0 Relaxed-SIMD (`f32x4.relaxed_madd`) is supported
 * by the host WebAssembly validator. Result is cached after first call.
 *
 * @returns {boolean} True if Relaxed-SIMD is supported.
 */
function checkRelaxedSIMDSupport() {
  if (_relaxedSimdSupported !== null) {
    return _relaxedSimdSupported;
  }

  try {
    _relaxedSimdSupported =
      checkSIMDSupport() &&
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.validate === "function" &&
      WebAssembly.validate(RELAXED_SIMD_TEST_BYTES);
  } catch (e) {
    _relaxedSimdSupported = false;
  }

  return _relaxedSimdSupported;
}

/**
 * Minimal valid WebAssembly Tail-Call module:
 * `(module (func (return_call 0)))` (opcode 0x12 0x00).
 * @type {Uint8Array}
 * @private
 */
const TAIL_CALL_TEST_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00,
  0x00, 0x03, 0x02, 0x01, 0x00, 0x0a, 0x06, 0x01, 0x04, 0x00, 0x12, 0x00, 0x0b,
]);

/**
 * Check if WebAssembly Tail-Call (`return_call`, compiled via `+tail-call`)
 * is supported by the host validator. Result is cached after first call.
 *
 * @returns {boolean} True if Tail-Call is supported.
 */
function checkTailCallSupport() {
  if (_tailCallSupported !== null) {
    return _tailCallSupported;
  }

  try {
    _tailCallSupported =
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.validate === "function" &&
      WebAssembly.validate(TAIL_CALL_TEST_BYTES);
  } catch (e) {
    _tailCallSupported = false;
  }

  return _tailCallSupported;
}

/**
 * Override cached Tail-Call support state for testing.
 * Pass `null` to restore runtime probing.
 *
 * @param {boolean|null} override
 * @private
 */
function _setTailCallSupportForTest(override) {
  _tailCallSupported = override;
}

/**
 * Minimal valid WebAssembly Extended-Const module:
 * `(module (global i32 (i32.add (i32.const 1) (i32.const 2))))`.
 * @type {Uint8Array}
 * @private
 */
const EXTENDED_CONST_TEST_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x06, 0x09, 0x01, 0x7f, 0x00,
  0x41, 0x01, 0x41, 0x02, 0x6a, 0x0b,
]);

/**
 * Check if WebAssembly Extended-Const expressions (`+extended-const`)
 * are supported by the host validator. Result is cached after first call.
 *
 * @returns {boolean} True if Extended-Const is supported.
 */
function checkExtendedConstSupport() {
  if (_extendedConstSupported !== null) {
    return _extendedConstSupported;
  }

  try {
    _extendedConstSupported =
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.validate === "function" &&
      WebAssembly.validate(EXTENDED_CONST_TEST_BYTES);
  } catch (e) {
    _extendedConstSupported = false;
  }

  return _extendedConstSupported;
}

/**
 * Override cached Extended-Const support state for testing.
 * Pass `null` to restore runtime probing.
 *
 * @param {boolean|null} override
 * @private
 */
function _setExtendedConstSupportForTest(override) {
  _extendedConstSupported = override;
}

/**
 * Override cached Relaxed-SIMD support state for unit and fallback testing.
 * Pass `null` to restore runtime `WebAssembly.validate` probing.
 *
 * @param {boolean|null} override
 * @private
 */
function _setRelaxedSIMDSupportForTest(override) {
  _relaxedSimdSupported = override;
}

/**
 * Check if WebAssembly is supported at all.
 * Result is cached after first call.
 *
 * @returns {boolean} True if WebAssembly is available.
 */
function checkWasmSupport() {
  if (_wasmSupported !== null) {
    return _wasmSupported;
  }

  try {
    _wasmSupported =
      typeof WebAssembly !== "undefined" &&
      typeof WebAssembly.instantiate === "function";
  } catch (e) {
    _wasmSupported = false;
  }

  return _wasmSupported;
}

/**
 * Verify the loaded WASM module version matches what the JS bridges expect.
 * Logs a warning on mismatch but does NOT prevent usage — the module may
 * still be partially compatible.
 *
 * @param {object} wasmModule - The loaded WASM module with a version() export.
 * @param {string} bridgeName - Name of the calling bridge (for log messages).
 * @returns {boolean} True if versions match.
 */
function checkVersionMatch(wasmModule, bridgeName) {
  if (typeof wasmModule.version !== "function") {
    console.warn(
      `[CesiumJS:WASM:${bridgeName}] Module has no version() export — cannot verify compatibility.`,
    );
    return false;
  }

  const actual = wasmModule.version();
  if (actual !== EXPECTED_WASM_VERSION) {
    console.warn(
      `[CesiumJS:WASM:${bridgeName}] Version mismatch: expected ${EXPECTED_WASM_VERSION}, got ${actual}. ` +
        `Some features may not work correctly.`,
    );
    return false;
  }

  return true;
}

/**
 * Check WASM module SIMD support at runtime (calls has_simd() on the module).
 * This confirms the WASM binary was compiled with SIMD, complementing
 * the browser-side SIMD check from checkSIMDSupport().
 *
 * @param {object} wasmModule - The loaded WASM module.
 * @param {string} bridgeName - Name of the calling bridge.
 * @returns {boolean} True if module was compiled with SIMD.
 */
function checkModuleSIMD(wasmModule, bridgeName) {
  if (typeof wasmModule.has_simd !== "function") {
    return false;
  }

  const hasSIMD = wasmModule.has_simd();
  const browserSIMD = checkSIMDSupport();

  if (hasSIMD && !browserSIMD) {
    console.warn(
      `[CesiumJS:WASM:${bridgeName}] Module compiled with SIMD but browser does not support it. ` +
        `Falling back to JS.`,
    );
  }

  return hasSIMD && browserSIMD;
}

/**
 * Check whether the loaded WASM module was compiled with WebAssembly 3.0
 * Relaxed-SIMD (`has_relaxed_simd()`) and the host supports it.
 *
 * @param {object} wasmModule - The loaded WASM module.
 * @param {string} bridgeName - Name of the calling bridge.
 * @returns {boolean} True if Relaxed-SIMD is active.
 */
function checkModuleRelaxedSIMD(wasmModule, bridgeName) {
  if (!wasmModule || typeof wasmModule.has_relaxed_simd !== "function") {
    return false;
  }
  const hasRelaxed = Boolean(wasmModule.has_relaxed_simd());
  const browserRelaxed = checkRelaxedSIMDSupport();
  if (hasRelaxed && !browserRelaxed) {
    console.warn(
      `[CesiumJS:WASM:${bridgeName}] Module compiled with Relaxed-SIMD but host does not support it. Falling back to JS.`,
    );
  }
  return hasRelaxed && browserRelaxed;
}

/**
 * Safe wrapper for calling free_buffer() on a WASM module.
 * Handles cases where the module may not have this export.
 *
 * @param {object} wasmModule - The WASM module instance.
 */
function freeBuffer(wasmModule) {
  if (wasmModule && typeof wasmModule.free_buffer === "function") {
    try {
      wasmModule.free_buffer();
    } catch (e) {
      // Ignore errors during cleanup
    }
  }
}

let _accelerationEnabled = false;

/**
 * Whether the WebAssembly acceleration paths are enabled. This is the state
 * behind <code>WasmLoader.accelerationEnabled</code>; it lives here so Core
 * modules can read it without importing from Scene.
 *
 * @returns {boolean}
 * @private
 */
function isAccelerationEnabled() {
  return _accelerationEnabled;
}

/**
 * Enables or disables the WebAssembly acceleration paths. Only
 * <code>true</code> enables them.
 *
 * @param {boolean} value
 * @private
 */
function setAccelerationEnabled(value) {
  _accelerationEnabled = value === true;
}

const WasmFeatureDetection = {
  EXPECTED_WASM_VERSION,
  RELAXED_SIMD_TEST_BYTES,
  TAIL_CALL_TEST_BYTES,
  EXTENDED_CONST_TEST_BYTES,
  checkSIMDSupport,
  checkRelaxedSIMDSupport,
  checkTailCallSupport,
  checkExtendedConstSupport,
  checkWasmSupport,
  checkVersionMatch,
  checkModuleSIMD,
  checkModuleRelaxedSIMD,
  freeBuffer,
  isAccelerationEnabled,
  setAccelerationEnabled,
  _setRelaxedSIMDSupportForTest,
  _setTailCallSupportForTest,
  _setExtendedConstSupportForTest,
};

export default WasmFeatureDetection;
