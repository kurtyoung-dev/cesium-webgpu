//! SIMD-accelerated batch matrix operations.
//!
//! CesiumJS computes a 4×4 model matrix per entity per frame. For scenes with
//! thousands of entities (billboards, points, models), this is a major CPU cost.
//!
//! This module provides batch Matrix4 × Vector4 multiplication using WASM SIMD.
//! Each mat4×vec4 multiply is 4 dot products — f32x4 does one row at a time.
//!
//! Expected speedup: 2-4x over JS Matrix4.multiplyByPoint for batch operations.

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// Batch multiply a single 4×4 matrix by N 3D points (w=1 implied).
///
/// This is the common case: one model matrix applied to many vertices.
/// Output is 3D (xyz), discarding the w component.
///
/// # Parameters
/// - `matrix`: Pointer to 16 f32 values (column-major, matching CesiumJS Matrix4)
/// - `points_x/y/z`: Input point coordinates (SOA layout, count elements each)
/// - `count`: Number of points
/// - `out_x/y/z`: Output transformed coordinates (count elements each)
#[wasm_bindgen]
pub unsafe fn batch_transform_points(
    matrix: *const f32,
    points_x: *const f32,
    points_y: *const f32,
    points_z: *const f32,
    count: u32,
    out_x: *mut f32,
    out_y: *mut f32,
    out_z: *mut f32,
) {
    let n = count as usize;
    if n == 0 {
        return;
    }

    let mat = unsafe { core::slice::from_raw_parts(matrix, 16) };
    let px_s = unsafe { core::slice::from_raw_parts(points_x, n) };
    let py_s = unsafe { core::slice::from_raw_parts(points_y, n) };
    let pz_s = unsafe { core::slice::from_raw_parts(points_z, n) };
    let ox_s = unsafe { core::slice::from_raw_parts_mut(out_x, n) };
    let oy_s = unsafe { core::slice::from_raw_parts_mut(out_y, n) };
    let oz_s = unsafe { core::slice::from_raw_parts_mut(out_z, n) };

    let m00 = mat[0];
    let m01 = mat[4];
    let m02 = mat[8];
    let m03 = mat[12];
    let m10 = mat[1];
    let m11 = mat[5];
    let m12 = mat[9];
    let m13 = mat[13];
    let m20 = mat[2];
    let m21 = mat[6];
    let m22 = mat[10];
    let m23 = mat[14];

    #[cfg(target_arch = "wasm32")]
    {
        let vm00 = f32x4_splat(m00);
        let vm01 = f32x4_splat(m01);
        let vm02 = f32x4_splat(m02);
        let vm03 = f32x4_splat(m03);
        let vm10 = f32x4_splat(m10);
        let vm11 = f32x4_splat(m11);
        let vm12 = f32x4_splat(m12);
        let vm13 = f32x4_splat(m13);
        let vm20 = f32x4_splat(m20);
        let vm21 = f32x4_splat(m21);
        let vm22 = f32x4_splat(m22);
        let vm23 = f32x4_splat(m23);

        let batches = n / 4;
        for batch in 0..batches {
            let base = batch * 4;

            let px = unsafe { v128_load(px_s.as_ptr().add(base) as *const v128) };
            let py = unsafe { v128_load(py_s.as_ptr().add(base) as *const v128) };
            let pz = unsafe { v128_load(pz_s.as_ptr().add(base) as *const v128) };

            let rx = f32x4_relaxed_madd(
                vm00,
                px,
                f32x4_relaxed_madd(vm01, py, f32x4_relaxed_madd(vm02, pz, vm03)),
            );
            let ry = f32x4_relaxed_madd(
                vm10,
                px,
                f32x4_relaxed_madd(vm11, py, f32x4_relaxed_madd(vm12, pz, vm13)),
            );
            let rz = f32x4_relaxed_madd(
                vm20,
                px,
                f32x4_relaxed_madd(vm21, py, f32x4_relaxed_madd(vm22, pz, vm23)),
            );

            unsafe {
                v128_store(ox_s.as_mut_ptr().add(base) as *mut v128, rx);
                v128_store(oy_s.as_mut_ptr().add(base) as *mut v128, ry);
                v128_store(oz_s.as_mut_ptr().add(base) as *mut v128, rz);
            }
        }

        let start = batches * 4;
        for i in start..n {
            let px = px_s[i];
            let py = py_s[i];
            let pz = pz_s[i];
            ox_s[i] = m00 * px + m01 * py + m02 * pz + m03;
            oy_s[i] = m10 * px + m11 * py + m12 * pz + m13;
            oz_s[i] = m20 * px + m21 * py + m22 * pz + m23;
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            let px = px_s[i];
            let py = py_s[i];
            let pz = pz_s[i];
            ox_s[i] = m00 * px + m01 * py + m02 * pz + m03;
            oy_s[i] = m10 * px + m11 * py + m12 * pz + m13;
            oz_s[i] = m20 * px + m21 * py + m22 * pz + m23;
        }
    }
}

/// Batch multiply N different 4×4 matrices by their corresponding 3D points.
#[wasm_bindgen]
pub unsafe fn batch_transform_per_entity(
    matrices: *const f32,
    points_x: *const f32,
    points_y: *const f32,
    points_z: *const f32,
    count: u32,
    out_x: *mut f32,
    out_y: *mut f32,
    out_z: *mut f32,
) {
    let n = count as usize;
    if n == 0 {
        return;
    }

    let mats = unsafe { core::slice::from_raw_parts(matrices, n * 16) };
    let px_s = unsafe { core::slice::from_raw_parts(points_x, n) };
    let py_s = unsafe { core::slice::from_raw_parts(points_y, n) };
    let pz_s = unsafe { core::slice::from_raw_parts(points_z, n) };
    let ox_s = unsafe { core::slice::from_raw_parts_mut(out_x, n) };
    let oy_s = unsafe { core::slice::from_raw_parts_mut(out_y, n) };
    let oz_s = unsafe { core::slice::from_raw_parts_mut(out_z, n) };

    #[cfg(target_arch = "wasm32")]
    {
        let m_ptr = mats.as_ptr();
        for i in 0..n {
            let base = i * 16;
            let col0 = unsafe { v128_load(m_ptr.add(base) as *const v128) };
            let col1 = unsafe { v128_load(m_ptr.add(base + 4) as *const v128) };
            let col2 = unsafe { v128_load(m_ptr.add(base + 8) as *const v128) };
            let col3 = unsafe { v128_load(m_ptr.add(base + 12) as *const v128) };

            let acc = f32x4_relaxed_madd(
                col0,
                f32x4_splat(px_s[i]),
                f32x4_relaxed_madd(
                    col1,
                    f32x4_splat(py_s[i]),
                    f32x4_relaxed_madd(col2, f32x4_splat(pz_s[i]), col3),
                ),
            );
            ox_s[i] = f32x4_extract_lane::<0>(acc);
            oy_s[i] = f32x4_extract_lane::<1>(acc);
            oz_s[i] = f32x4_extract_lane::<2>(acc);
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            let m = &mats[i * 16..i * 16 + 16];
            let px = px_s[i];
            let py = py_s[i];
            let pz = pz_s[i];
            ox_s[i] = m[0] * px + m[4] * py + m[8] * pz + m[12];
            oy_s[i] = m[1] * px + m[5] * py + m[9] * pz + m[13];
            oz_s[i] = m[2] * px + m[6] * py + m[10] * pz + m[14];
        }
    }
}

/// Batch post-multiply N 4×4 matrices by a shared right-hand matrix: `out[i] = A[i] × B`.
#[wasm_bindgen]
pub unsafe fn batch_mat4_multiply(
    a_matrices: *const f32,
    b_matrix: *const f32,
    count: u32,
    out_matrices: *mut f32,
) {
    let n = count as usize;
    if n == 0 {
        return;
    }

    let a_s = unsafe { core::slice::from_raw_parts(a_matrices, n * 16) };
    let b_s = unsafe { core::slice::from_raw_parts(b_matrix, 16) };
    let out_s = unsafe { core::slice::from_raw_parts_mut(out_matrices, n * 16) };

    #[cfg(target_arch = "wasm32")]
    {
        let vb = [
            f32x4_splat(b_s[0]),
            f32x4_splat(b_s[1]),
            f32x4_splat(b_s[2]),
            f32x4_splat(b_s[3]),
            f32x4_splat(b_s[4]),
            f32x4_splat(b_s[5]),
            f32x4_splat(b_s[6]),
            f32x4_splat(b_s[7]),
            f32x4_splat(b_s[8]),
            f32x4_splat(b_s[9]),
            f32x4_splat(b_s[10]),
            f32x4_splat(b_s[11]),
            f32x4_splat(b_s[12]),
            f32x4_splat(b_s[13]),
            f32x4_splat(b_s[14]),
            f32x4_splat(b_s[15]),
        ];
        let a_ptr = a_s.as_ptr();
        let o_ptr = out_s.as_mut_ptr();

        for i in 0..n {
            let base = i * 16;
            let a0 = unsafe { v128_load(a_ptr.add(base) as *const v128) };
            let a1 = unsafe { v128_load(a_ptr.add(base + 4) as *const v128) };
            let a2 = unsafe { v128_load(a_ptr.add(base + 8) as *const v128) };
            let a3 = unsafe { v128_load(a_ptr.add(base + 12) as *const v128) };

            for col in 0..4 {
                let b_off = col * 4;
                let res_col = f32x4_relaxed_madd(
                    a0,
                    vb[b_off],
                    f32x4_relaxed_madd(
                        a1,
                        vb[b_off + 1],
                        f32x4_relaxed_madd(a2, vb[b_off + 2], f32x4_mul(a3, vb[b_off + 3])),
                    ),
                );
                unsafe {
                    v128_store(o_ptr.add(base + b_off) as *mut v128, res_col);
                }
            }
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            let a = &a_s[i * 16..i * 16 + 16];
            let o = &mut out_s[i * 16..i * 16 + 16];
            for col in 0..4 {
                for row in 0..4 {
                    let mut sum = 0.0f32;
                    for k in 0..4 {
                        sum += a[k * 4 + row] * b_s[col * 4 + k];
                    }
                    o[col * 4 + row] = sum;
                }
            }
        }
    }
}

/// Batch pre-multiply N 4×4 matrices by a shared left-hand matrix: `out[i] = L × R[i]`.
/// Eliminates the two O(N) JS transpose passes for skeletal joint skinning.
#[wasm_bindgen]
pub unsafe fn batch_mat4_premultiply(
    left_matrix: *const f32,
    right_matrices: *const f32,
    count: u32,
    out_matrices: *mut f32,
) {
    let n = count as usize;
    if n == 0 {
        return;
    }

    let l_s = unsafe { core::slice::from_raw_parts(left_matrix, 16) };
    let r_s = unsafe { core::slice::from_raw_parts(right_matrices, n * 16) };
    let out_s = unsafe { core::slice::from_raw_parts_mut(out_matrices, n * 16) };

    #[cfg(target_arch = "wasm32")]
    {
        let l_ptr = l_s.as_ptr();
        let l0 = unsafe { v128_load(l_ptr as *const v128) };
        let l1 = unsafe { v128_load(l_ptr.add(4) as *const v128) };
        let l2 = unsafe { v128_load(l_ptr.add(8) as *const v128) };
        let l3 = unsafe { v128_load(l_ptr.add(12) as *const v128) };
        let o_ptr = out_s.as_mut_ptr();

        for i in 0..n {
            let base = i * 16;
            for col in 0..4 {
                let c_off = base + col * 4;
                let res_col = f32x4_relaxed_madd(
                    l0,
                    f32x4_splat(r_s[c_off]),
                    f32x4_relaxed_madd(
                        l1,
                        f32x4_splat(r_s[c_off + 1]),
                        f32x4_relaxed_madd(
                            l2,
                            f32x4_splat(r_s[c_off + 2]),
                            f32x4_mul(l3, f32x4_splat(r_s[c_off + 3])),
                        ),
                    ),
                );
                unsafe {
                    v128_store(o_ptr.add(c_off) as *mut v128, res_col);
                }
            }
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            let r = &r_s[i * 16..i * 16 + 16];
            let o = &mut out_s[i * 16..i * 16 + 16];
            for col in 0..4 {
                for row in 0..4 {
                    let mut sum = 0.0f32;
                    for k in 0..4 {
                        sum += l_s[k * 4 + row] * r[col * 4 + k];
                    }
                    o[col * 4 + row] = sum;
                }
            }
        }
    }
}

/// Batch multiply `count` independent pairs of column-major 4×4 `f32` matrices:
/// `out[i] = A[i] × B[i]`. Returns `count`.
#[wasm_bindgen]
pub unsafe fn batch_mat4_multiply_pairs(
    a_ptr: *const f32,
    b_ptr: *const f32,
    count: u32,
    out_ptr: *mut f32,
) -> u32 {
    let n = count as usize;
    if n == 0 || a_ptr.is_null() || b_ptr.is_null() || out_ptr.is_null() {
        return 0;
    }

    let a_s = unsafe { core::slice::from_raw_parts(a_ptr, n * 16) };
    let b_s = unsafe { core::slice::from_raw_parts(b_ptr, n * 16) };
    let out_s = unsafe { core::slice::from_raw_parts_mut(out_ptr, n * 16) };

    #[cfg(target_arch = "wasm32")]
    {
        let ap = a_s.as_ptr();
        let bp = b_s.as_ptr();
        let op = out_s.as_mut_ptr();
        for i in 0..n {
            let base = i * 16;
            let a0 = unsafe { v128_load(ap.add(base) as *const v128) };
            let a1 = unsafe { v128_load(ap.add(base + 4) as *const v128) };
            let a2 = unsafe { v128_load(ap.add(base + 8) as *const v128) };
            let a3 = unsafe { v128_load(ap.add(base + 12) as *const v128) };
            for col in 0..4 {
                let c_off = base + col * 4;
                let res_col = f32x4_add(
                    f32x4_mul(a0, f32x4_splat(b_s[c_off])),
                    f32x4_add(
                        f32x4_mul(a1, f32x4_splat(b_s[c_off + 1])),
                        f32x4_add(
                            f32x4_mul(a2, f32x4_splat(b_s[c_off + 2])),
                            f32x4_mul(a3, f32x4_splat(b_s[c_off + 3])),
                        ),
                    ),
                );
                unsafe {
                    v128_store(op.add(c_off) as *mut v128, res_col);
                }
            }
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            let a = &a_s[i * 16..i * 16 + 16];
            let b = &b_s[i * 16..i * 16 + 16];
            let o = &mut out_s[i * 16..i * 16 + 16];
            for col in 0..4 {
                for row in 0..4 {
                    let mut sum = 0.0f32;
                    for k in 0..4 {
                        sum += a[k * 4 + row] * b[col * 4 + k];
                    }
                    o[col * 4 + row] = sum;
                }
            }
        }
    }

    count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_batch_mat4_multiply_pairs() {
        let a = [
            1.0f32, 0.0, 0.0, 0.0,
            0.0, 2.0, 0.0, 0.0,
            0.0, 0.0, 3.0, 0.0,
            4.0, 5.0, 6.0, 1.0,
        ];
        let b = [
            1.0f32, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            1.0, 2.0, 3.0, 1.0,
        ];
        let mut out = [0.0f32; 16];
        let res = unsafe { batch_mat4_multiply_pairs(a.as_ptr(), b.as_ptr(), 1, out.as_mut_ptr()) };
        assert_eq!(res, 1);
        assert_eq!(out[12], 5.0);
        assert_eq!(out[13], 9.0);
        assert_eq!(out[14], 15.0);
        assert_eq!(out[15], 1.0);
    }
}
