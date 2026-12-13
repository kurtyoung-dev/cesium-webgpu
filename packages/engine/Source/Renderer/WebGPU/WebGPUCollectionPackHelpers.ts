/**
 * Shared attribute packing helpers for WebGPU collection renderers (billboards,
 * labels, points, and polylines).
 *
 * @module WebGPUCollectionPackHelpers
 */

/** Structural shape matching `Cesium.NearFarScalar`. */
export interface NearFarScalarLike {
  near?: number;
  nearValue?: number;
  far?: number;
  farValue?: number;
}

/**
 * Encodes per-instance `disableDepthTestDistance` into the sentinel convention
 * consumed by WebGPU collection vertex shaders (`-1.0` = Infinity/always pass,
 * `0.0` = no override, `> 0.0` = finite threshold).
 */
export function encodeDisableDepthTestDistance(value: unknown): number {
  if (typeof value !== "number") {
    return 0.0;
  }
  if (value === Number.POSITIVE_INFINITY) {
    return -1.0;
  }
  if (isFinite(value) && value > 0.0) {
    return value;
  }
  return 0.0;
}

/**
 * Packs a `NearFarScalar` (`near`, `nearValue`, `far`, `farValue`) into four
 * consecutive floats starting at `offset`, substituting `identity` defaults
 * when omitted.
 */
export function packNearFarScalar(
  out: Float32Array,
  offset: number,
  scalar: NearFarScalarLike | undefined | null,
  identity: number,
): void {
  if (scalar) {
    out[offset + 0] = typeof scalar.near === "number" ? scalar.near : 0.0;
    out[offset + 1] =
      typeof scalar.nearValue === "number" ? scalar.nearValue : identity;
    out[offset + 2] = typeof scalar.far === "number" ? scalar.far : 1.0e8;
    out[offset + 3] =
      typeof scalar.farValue === "number" ? scalar.farValue : identity;
  } else {
    out[offset + 0] = 0.0;
    out[offset + 1] = identity;
    out[offset + 2] = 1.0e8;
    out[offset + 3] = identity;
  }
}
