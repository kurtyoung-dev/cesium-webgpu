/**
 * The inverse projection for full-screen passes, in every view.
 *
 * `uniformState.inverseProjection` is the zero matrix in the 2D map, during a
 * morph and with an orthographic frustum in the 3D view; the engine's own
 * shaders take another path there. A full-screen pass that multiplies by it
 * gets no position and no direction for any pixel. The projection itself stays
 * valid, so these functions invert that one instead.
 *
 * A pass that needs a position takes {@link resolveTrueInverseProjection}. A
 * pass that only needs the direction in which a pixel looks takes
 * {@link writeViewRayMatrix}: with parallel rays that direction is the same
 * everywhere, and it is not the direction from the eye to the pixel.
 */
import { Matrix4 } from "@cesium/core";

/** The part of the uniform state that these functions read. */
export interface ProjectionUniforms {
  projection?: ArrayLike<number>;
  inverseProjection?: ArrayLike<number>;
}

function isZeroMatrix(m: ArrayLike<number>): boolean {
  return m[0] === 0 && m[5] === 0 && m[11] === 0 && m[15] === 0;
}

/** Whether a projection, or its inverse, belongs to parallel rays. */
export function isParallelProjection(m: ArrayLike<number>): boolean {
  return m[3] === 0 && m[7] === 0 && m[11] === 0 && m[15] !== 0;
}

/**
 * The inverse of the current projection.
 *
 * @param uniformState - The frame's uniform state.
 * @param result - Receives the inverse when the state does not hold one.
 * @returns The state's own matrix when it is usable, else `result`; `undefined`
 *   when there is no projection to invert.
 */
export function resolveTrueInverseProjection(
  uniformState: ProjectionUniforms | null | undefined,
  result: Matrix4,
): ArrayLike<number> | undefined {
  const inverse = uniformState?.inverseProjection;
  if (inverse && !isZeroMatrix(inverse)) {
    return inverse;
  }
  const projection = uniformState?.projection;
  if (!projection || projection[0] === 0 || projection[5] === 0) {
    return undefined;
  }
  if (!isParallelProjection(projection)) {
    return Matrix4.inverse(
      projection as unknown as Matrix4,
      result,
    ) as unknown as ArrayLike<number>;
  }
  // Scale and shift only. The general inverse refuses a matrix with a tiny
  // determinant, which an orthographic view of the whole Earth has.
  const out = result as unknown as { [index: number]: number };
  for (let i = 0; i < 16; i++) {
    out[i] = 0.0;
  }
  out[0] = 1.0 / projection[0];
  out[5] = 1.0 / projection[5];
  out[10] = 1.0 / projection[10];
  out[12] = -projection[12] / projection[0];
  out[13] = -projection[13] / projection[5];
  out[14] = -projection[14] / projection[10];
  out[15] = 1.0;
  return result as unknown as ArrayLike<number>;
}

/**
 * Writes the matrix that turns a clip position into the direction in which its
 * pixel looks. For a perspective view that is the inverse projection itself.
 * For parallel rays every position gives the view axis.
 *
 * @param inverse - The result of {@link resolveTrueInverseProjection}.
 * @param out - The uniform data to write to.
 * @param offset - The index of the matrix's first float.
 */
export function writeViewRayMatrix(
  inverse: ArrayLike<number>,
  out: Float32Array,
  offset: number,
): void {
  if (!isParallelProjection(inverse)) {
    for (let i = 0; i < 16; i++) {
      out[offset + i] = inverse[i];
    }
    return;
  }
  out.fill(0.0, offset, offset + 16);
  out[offset + 14] = -1.0;
  out[offset + 15] = 1.0;
}
