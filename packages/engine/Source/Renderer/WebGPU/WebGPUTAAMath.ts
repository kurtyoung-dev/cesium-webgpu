/// <reference types="@webgpu/types" />
/**
 * Matrix inversion, Halton low-discrepancy sequence, Jimenez interleaved
 * gradient noise (IGN) sub-pixel jitter, and scratch projection-matrix jitter
 * helpers for `WebGPUTAAEffect`.
 *
 * @private
 * @module WebGPUTAAMath
 */

export function _invertMatrix4(
  m: ArrayLike<number>,
  result: Float64Array,
): Float64Array {
  const src0 = m[0],
    src1 = m[4],
    src2 = m[8],
    src3 = m[12];
  const src4 = m[1],
    src5 = m[5],
    src6 = m[9],
    src7 = m[13];
  const src8 = m[2],
    src9 = m[6],
    src10 = m[10],
    src11 = m[14];
  const src12 = m[3],
    src13 = m[7],
    src14 = m[11],
    src15 = m[15];

  const tmp0 = src10 * src15;
  const tmp1 = src11 * src14;
  const tmp2 = src9 * src15;
  const tmp3 = src11 * src13;
  const tmp4 = src9 * src14;
  const tmp5 = src10 * src13;
  const tmp6 = src8 * src15;
  const tmp7 = src11 * src12;
  const tmp8 = src8 * src14;
  const tmp9 = src10 * src12;
  const tmp10 = src8 * src13;
  const tmp11 = src9 * src12;

  const dst0 =
    tmp0 * src5 +
    tmp3 * src6 +
    tmp4 * src7 -
    (tmp1 * src5 + tmp2 * src6 + tmp5 * src7);
  const dst1 =
    tmp1 * src4 +
    tmp6 * src6 +
    tmp9 * src7 -
    (tmp0 * src4 + tmp7 * src6 + tmp8 * src7);
  const dst2 =
    tmp2 * src4 +
    tmp7 * src5 +
    tmp10 * src7 -
    (tmp3 * src4 + tmp6 * src5 + tmp11 * src7);
  const dst3 =
    tmp5 * src4 +
    tmp8 * src5 +
    tmp11 * src6 -
    (tmp4 * src4 + tmp9 * src5 + tmp10 * src6);
  const dst4 =
    tmp1 * src1 +
    tmp2 * src2 +
    tmp5 * src3 -
    (tmp0 * src1 + tmp3 * src2 + tmp4 * src3);
  const dst5 =
    tmp0 * src0 +
    tmp7 * src2 +
    tmp8 * src3 -
    (tmp1 * src0 + tmp6 * src2 + tmp9 * src3);
  const dst6 =
    tmp3 * src0 +
    tmp6 * src1 +
    tmp11 * src3 -
    (tmp2 * src0 + tmp7 * src1 + tmp10 * src3);
  const dst7 =
    tmp4 * src0 +
    tmp9 * src1 +
    tmp10 * src2 -
    (tmp5 * src0 + tmp8 * src1 + tmp11 * src2);

  const tmp12 = src2 * src7;
  const tmp13 = src3 * src6;
  const tmp14 = src1 * src7;
  const tmp15 = src3 * src5;
  const tmp16 = src1 * src6;
  const tmp17 = src2 * src5;
  const tmp18 = src0 * src7;
  const tmp19 = src3 * src4;
  const tmp20 = src0 * src6;
  const tmp21 = src2 * src4;
  const tmp22 = src0 * src5;
  const tmp23 = src1 * src4;

  const dst8 =
    tmp12 * src13 +
    tmp15 * src14 +
    tmp16 * src15 -
    (tmp13 * src13 + tmp14 * src14 + tmp17 * src15);
  const dst9 =
    tmp13 * src12 +
    tmp18 * src14 +
    tmp21 * src15 -
    (tmp12 * src12 + tmp19 * src14 + tmp20 * src15);
  const dst10 =
    tmp14 * src12 +
    tmp19 * src13 +
    tmp22 * src15 -
    (tmp15 * src12 + tmp18 * src13 + tmp23 * src15);
  const dst11 =
    tmp17 * src12 +
    tmp20 * src13 +
    tmp23 * src14 -
    (tmp16 * src12 + tmp21 * src13 + tmp22 * src14);
  const dst12 =
    tmp14 * src10 +
    tmp17 * src11 +
    tmp13 * src9 -
    (tmp16 * src11 + tmp12 * src9 + tmp15 * src10);
  const dst13 =
    tmp20 * src11 +
    tmp12 * src8 +
    tmp19 * src10 -
    (tmp18 * src10 + tmp21 * src11 + tmp13 * src8);
  const dst14 =
    tmp18 * src9 +
    tmp23 * src11 +
    tmp15 * src8 -
    (tmp22 * src11 + tmp14 * src8 + tmp19 * src9);
  const dst15 =
    tmp22 * src10 +
    tmp16 * src8 +
    tmp21 * src9 -
    (tmp20 * src9 + tmp23 * src10 + tmp17 * src8);

  const det = src0 * dst0 + src1 * dst1 + src2 * dst2 + src3 * dst3;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-20) {
    result[0] = 1;
    result[1] = 0;
    result[2] = 0;
    result[3] = 0;
    result[4] = 0;
    result[5] = 1;
    result[6] = 0;
    result[7] = 0;
    result[8] = 0;
    result[9] = 0;
    result[10] = 1;
    result[11] = 0;
    result[12] = 0;
    result[13] = 0;
    result[14] = 0;
    result[15] = 1;
    return result;
  }
  const invDet = 1.0 / det;

  result[0] = dst0 * invDet;
  result[1] = dst1 * invDet;
  result[2] = dst2 * invDet;
  result[3] = dst3 * invDet;
  result[4] = dst4 * invDet;
  result[5] = dst5 * invDet;
  result[6] = dst6 * invDet;
  result[7] = dst7 * invDet;
  result[8] = dst8 * invDet;
  result[9] = dst9 * invDet;
  result[10] = dst10 * invDet;
  result[11] = dst11 * invDet;
  result[12] = dst12 * invDet;
  result[13] = dst13 * invDet;
  result[14] = dst14 * invDet;
  result[15] = dst15 * invDet;
  return result;
}

export function halton(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = index;
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

export function ignJitter(frameIndex: number, axis: number): number {
  const fract = (v: number): number => v - Math.floor(v);
  const x = frameIndex;
  const y = axis * 73.0 + frameIndex * 1.6180339887;
  return fract(52.9829189 * fract(0.06711056 * x + 0.00583715 * y));
}

export function applyProjectionJitterToScratch(
  projection: { [index: number]: number },
  jitterNdcX: number,
  jitterNdcY: number,
): void {
  for (let column = 0; column < 4; column++) {
    const offset = column * 4;
    const homogeneousRow = projection[offset + 3];
    projection[offset] -= jitterNdcX * homogeneousRow;
    projection[offset + 1] += jitterNdcY * homogeneousRow;
  }
}

export default {
  _invertMatrix4,
  halton,
  ignJitter,
  applyProjectionJitterToScratch,
};
