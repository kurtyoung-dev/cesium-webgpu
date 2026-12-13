import { type Matrix4 } from "@cesium/core";
/**
 * Screen-space motion-vector and TAA reactive-mask helpers for terrain,
 * displaced ocean waves, and wind-animated foliage.
 *
 * Supplies deterministic camera-reprojection math and WGSL snippet constants
 * for motion-vector consumers without mutating default frames when TAA is off.
 *
 * @module Renderer/WebGPU/WebGPUMotionVectorHelpers
 */

export type MotionReactiveCategory = "terrain" | "ocean" | "foliage";

export interface MotionReactiveFactors {
  readonly terrainWeight: number;
  readonly oceanWeight: number;
  readonly foliageWeight: number;
}

export const DEFAULT_MOTION_REACTIVE_FACTORS: MotionReactiveFactors =
  Object.freeze({
    terrainWeight: 0.0,
    oceanWeight: 0.55,
    foliageWeight: 0.45,
  });

/**
 * Evaluates normalized 2D UV-space screen velocity `(curUv - prevUv)` between a
 * current clip-space point and a reprojected previous-frame clip-space point.
 */
export function computeScreenSpaceMotionVector2D(
  currentClipX: number,
  currentClipY: number,
  currentClipW: number,
  prevClipX: number,
  prevClipY: number,
  prevClipW: number,
): readonly [number, number] {
  if (Math.abs(currentClipW) < 1e-7 || Math.abs(prevClipW) < 1e-7) {
    return [0.0, 0.0];
  }
  const curNdcX = currentClipX / currentClipW;
  const curNdcY = currentClipY / currentClipW;
  const prevNdcX = prevClipX / prevClipW;
  const prevNdcY = prevClipY / prevClipW;
  return [(curNdcX - prevNdcX) * 0.5, (prevNdcY - curNdcY) * 0.5];
}

/**
 * Packs a 4x4 previous view-projection matrix into `out` at `offset`, falling
 * back cleanly to the current view-projection matrix when no prior frame exists.
 */
export function packPreviousViewProjectionOrFallback(
  out: Float32Array,
  offset: number,
  previousViewProjection?: Matrix4 | ArrayLike<number> | null,
  currentViewProjection?: Matrix4 | ArrayLike<number> | null,
): void {
  const src = previousViewProjection ?? currentViewProjection;
  if (!src) {
    out.fill(0, offset, offset + 16);
    out[offset + 0] = 1;
    out[offset + 5] = 1;
    out[offset + 10] = 1;
    out[offset + 15] = 1;
    return;
  }
  for (let i = 0; i < 16; i++) {
    out[offset + i] = src[i] ?? 0;
  }
}

/**
 * Returns the reactive alpha mask weight (`[0..1]`) telling TAA to favor current
 * color over stale temporal history on wind/wave-animated surfaces.
 */
export function resolveMotionReactiveMaskWeight(
  category: MotionReactiveCategory,
  dynamicAmplitude: number = 1.0,
  factors: MotionReactiveFactors = DEFAULT_MOTION_REACTIVE_FACTORS,
): number {
  const amp = Math.max(0.0, Math.min(1.0, dynamicAmplitude));
  switch (category) {
    case "ocean":
      return factors.oceanWeight * amp;
    case "foliage":
      return factors.foliageWeight * amp;
    case "terrain":
    default:
      return factors.terrainWeight;
  }
}
