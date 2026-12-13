/**
 * Shared byte-alignment, scalar clamp, fractional-part, and FNV-1a hashing
 * utilities for WebGPU renderers and uniform/texture packers.
 *
 * @module WebGPUAlignmentAndMathUtils
 */

/**
 * Rounds `unalignedBytes` up to WebGPU's 256-byte `bytesPerRow` requirement
 * with a minimum stride of 256 bytes.
 */
export function alignBytesPerRow256(unalignedBytes: number): number {
  return Math.max(256, Math.ceil(unalignedBytes / 256) * 256);
}

/** Clamps `value` to the inclusive range `[min, max]`. */
export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** Clamps a finite scalar to `[0, 1]`; maps non-finite values to `0`. */
export function clampUnit(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Returns the positive fractional part `x - floor(x)` in `[0, 1)`. */
export function fractionalPart(x: number): number {
  return x - Math.floor(x);
}

/** Computes an unsigned 32-bit FNV-1a hash of an ASCII/UTF-16 JS string. */
export function fnv1a32(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Computes an 8-character lowercase hex FNV-1a digest of `str`. */
export function fnv1a32Hex(str: string): string {
  return fnv1a32(str).toString(16).padStart(8, "0");
}
