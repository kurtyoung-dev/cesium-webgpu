//! Pure-Rust WASM SIMD implicit-tiling availability bitstream popcount/rank and
//! 3x3 symmetric Jacobi eigensolver for `OrientedBoundingBox.fromPoints`.

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

const ERR_SENTINEL: u32 = 0xffff_ffff;

/// Count 1-bits in `[0..length_bits)` of `bytes` using WASM SIMD128 `u8x16_popcnt`
/// over 64-byte (`512`-bit) blocks, optionally writing cumulative 512-bit rank
/// checkpoints into `out_rank_blocks_ptr` when non-null.
#[wasm_bindgen]
pub unsafe fn bitstream_popcount_and_rank(
    bytes_ptr: *const u8,
    byte_len: u32,
    length_bits: u32,
    out_rank_blocks_ptr: *mut u32,
    max_blocks: u32,
) -> u32 {
    let n_bits = length_bits as usize;
    if n_bits == 0 {
        return 0;
    }
    let needed_bytes = (n_bits + 7) >> 3;
    if bytes_ptr.is_null() || (byte_len as usize) < needed_bytes {
        return ERR_SENTINEL;
    }
    let bytes = unsafe { core::slice::from_raw_parts(bytes_ptr, needed_bytes) };
    let full_bytes = n_bits >> 3;
    let rem_bits = n_bits & 7;

    let write_ranks = !out_rank_blocks_ptr.is_null() && max_blocks > 0;
    let rank_cap = max_blocks as usize;
    let rank_out: &mut [u32] = if write_ranks {
        unsafe { core::slice::from_raw_parts_mut(out_rank_blocks_ptr, rank_cap) }
    } else {
        &mut []
    };

    let mut total: u32 = 0;
    let mut byte_idx = 0usize;
    let mut block_idx = 0usize;

    while byte_idx + 64 <= full_bytes {
        if write_ranks && block_idx < rank_out.len() {
            rank_out[block_idx] = total;
        }
        block_idx += 1;

        #[cfg(target_arch = "wasm32")]
        let block_sum: u32 = unsafe {
            let p = bytes.as_ptr().add(byte_idx);
            let v0 = u8x16_popcnt(v128_load(p as *const v128));
            let v1 = u8x16_popcnt(v128_load(p.add(16) as *const v128));
            let v2 = u8x16_popcnt(v128_load(p.add(32) as *const v128));
            let v3 = u8x16_popcnt(v128_load(p.add(48) as *const v128));
            let s01 = i8x16_add(v0, v1);
            let s23 = i8x16_add(v2, v3);
            let s0123 = i8x16_add(s01, s23);
            let u16s = u16x8_extadd_pairwise_u8x16(s0123);
            let u32s = u32x4_extadd_pairwise_u16x8(u16s);
            u32x4_extract_lane::<0>(u32s)
                + u32x4_extract_lane::<1>(u32s)
                + u32x4_extract_lane::<2>(u32s)
                + u32x4_extract_lane::<3>(u32s)
        };

        #[cfg(not(target_arch = "wasm32"))]
        let block_sum: u32 = bytes[byte_idx..byte_idx + 64]
            .iter()
            .map(|b| b.count_ones())
            .sum();

        total += block_sum;
        byte_idx += 64;
    }

    if byte_idx < needed_bytes && write_ranks && block_idx < rank_out.len() {
        rank_out[block_idx] = total;
    }

    #[cfg(target_arch = "wasm32")]
    while byte_idx + 16 <= full_bytes {
        let sum16: u32 = unsafe {
            let v = u8x16_popcnt(v128_load(bytes.as_ptr().add(byte_idx) as *const v128));
            let u16s = u16x8_extadd_pairwise_u8x16(v);
            let u32s = u32x4_extadd_pairwise_u16x8(u16s);
            u32x4_extract_lane::<0>(u32s)
                + u32x4_extract_lane::<1>(u32s)
                + u32x4_extract_lane::<2>(u32s)
                + u32x4_extract_lane::<3>(u32s)
        };
        total += sum16;
        byte_idx += 16;
    }

    while byte_idx < full_bytes {
        total += bytes[byte_idx].count_ones();
        byte_idx += 1;
    }

    if rem_bits > 0 {
        let mask = ((1u16 << rem_bits) - 1) as u8;
        total += (bytes[full_bytes] & mask).count_ones();
    }

    total
}

/// Cyclic 3x3 symmetric Jacobi eigendecomposition matching Cesium `Matrix3.computeEigenDecomposition`.
/// Returns column-major `unitary` eigenvectors `v[0..9]`.
fn jacobi_eigen_3x3(mut a: [f64; 9]) -> [f64; 9] {
    let mut v = [
        1.0, 0.0, 0.0, // col 0
        0.0, 1.0, 0.0, // col 1
        0.0, 0.0, 1.0, // col 2
    ];
    let eps = 1.0e-15;
    let max_sweeps = 16usize;

    let mut off_diag =
        2.0 * (a[3] * a[3] + a[6] * a[6] + a[7] * a[7]);
    let diag_norm = a[0] * a[0] + a[4] * a[4] + a[8] * a[8];
    if off_diag <= eps * eps * diag_norm.max(1.0e-30) {
        return v;
    }

    let pairs = [(0usize, 1usize), (0usize, 2usize), (1usize, 2usize)];
    for _ in 0..max_sweeps {
        for &(p, q) in &pairs {
            let apq = a[q * 3 + p];
            if apq.abs() <= 1.0e-18 {
                continue;
            }
            let app = a[p * 3 + p];
            let aqq = a[q * 3 + q];
            let tau = (aqq - app) / (2.0 * apq);
            let t = if tau >= 0.0 {
                1.0 / (tau + (1.0 + tau * tau).sqrt())
            } else {
                -1.0 / (-tau + (1.0 + tau * tau).sqrt())
            };
            let c = 1.0 / (1.0 + t * t).sqrt();
            let s = t * c;

            // Update symmetric 3x3 matrix `a` (column-major: a[col * 3 + row])
            a[p * 3 + p] = app - t * apq;
            a[q * 3 + q] = aqq + t * apq;
            a[q * 3 + p] = 0.0;
            a[p * 3 + q] = 0.0;

            let r = 3 - p - q;
            let arp = a[p * 3 + r];
            let arq = a[q * 3 + r];
            let new_arp = c * arp - s * arq;
            let new_arq = s * arp + c * arq;
            a[p * 3 + r] = new_arp;
            a[r * 3 + p] = new_arp;
            a[q * 3 + r] = new_arq;
            a[r * 3 + q] = new_arq;

            // Accumulate eigenvectors V = V * J(p, q, c, s)
            for row in 0..3 {
                let v_rp = v[p * 3 + row];
                let v_rq = v[q * 3 + row];
                v[p * 3 + row] = c * v_rp - s * v_rq;
                v[q * 3 + row] = s * v_rp + c * v_rq;
            }
        }

        off_diag = 2.0 * (a[3] * a[3] + a[6] * a[6] + a[7] * a[7]);
        let dn = a[0] * a[0] + a[4] * a[4] + a[8] * a[8];
        if off_diag <= eps * eps * dn.max(1.0e-30) {
            break;
        }
    }

    v
}

/// Compute `OrientedBoundingBox.fromPoints` over `point_count` packed `f64` XYZ triples.
/// Writes 12 `f64`s to `out_center_half_axes_ptr`:
/// `[center.x, center.y, center.z, halfAxes[0..8]]` (column-major `Matrix3`).
/// Returns `1` on success, `0` for empty input, or `0xFFFF_FFFF` on null pointers.
#[wasm_bindgen]
pub unsafe fn obb_from_points_f64(
    points_xyz_ptr: *const f64,
    point_count: u32,
    out_center_half_axes_ptr: *mut f64,
) -> u32 {
    if out_center_half_axes_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let out = unsafe { core::slice::from_raw_parts_mut(out_center_half_axes_ptr, 12) };
    let n = point_count as usize;
    if n == 0 {
        out.fill(0.0);
        return 0;
    }
    if points_xyz_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let pts = unsafe { core::slice::from_raw_parts(points_xyz_ptr, n * 3) };

    let inv_n = 1.0 / (n as f64);
    let mut mx = 0.0;
    let mut my = 0.0;
    let mut mz = 0.0;
    for i in 0..n {
        mx += pts[i * 3];
        my += pts[i * 3 + 1];
        mz += pts[i * 3 + 2];
    }
    mx *= inv_n;
    my *= inv_n;
    mz *= inv_n;

    let mut exx = 0.0;
    let mut exy = 0.0;
    let mut exz = 0.0;
    let mut eyy = 0.0;
    let mut eyz = 0.0;
    let mut ezz = 0.0;
    for i in 0..n {
        let dx = pts[i * 3] - mx;
        let dy = pts[i * 3 + 1] - my;
        let dz = pts[i * 3 + 2] - mz;
        exx += dx * dx;
        exy += dx * dy;
        exz += dx * dz;
        eyy += dy * dy;
        eyz += dy * dz;
        ezz += dz * dz;
    }
    exx *= inv_n;
    exy *= inv_n;
    exz *= inv_n;
    eyy *= inv_n;
    eyz *= inv_n;
    ezz *= inv_n;

    let cov = [exx, exy, exz, exy, eyy, eyz, exz, eyz, ezz];
    let rot = jacobi_eigen_3x3(cov);

    let v1x = rot[0];
    let v1y = rot[1];
    let v1z = rot[2];
    let v2x = rot[3];
    let v2y = rot[4];
    let v2z = rot[5];
    let v3x = rot[6];
    let v3y = rot[7];
    let v3z = rot[8];

    let mut u1 = f64::NEG_INFINITY;
    let mut u2 = f64::NEG_INFINITY;
    let mut u3 = f64::NEG_INFINITY;
    let mut l1 = f64::INFINITY;
    let mut l2 = f64::INFINITY;
    let mut l3 = f64::INFINITY;

    for i in 0..n {
        let px = pts[i * 3];
        let py = pts[i * 3 + 1];
        let pz = pts[i * 3 + 2];
        let d1 = v1x * px + v1y * py + v1z * pz;
        let d2 = v2x * px + v2y * py + v2z * pz;
        let d3 = v3x * px + v3y * py + v3z * pz;
        if d1 > u1 {
            u1 = d1;
        }
        if d2 > u2 {
            u2 = d2;
        }
        if d3 > u3 {
            u3 = d3;
        }
        if d1 < l1 {
            l1 = d1;
        }
        if d2 < l2 {
            l2 = d2;
        }
        if d3 < l3 {
            l3 = d3;
        }
    }

    let c1 = 0.5 * (l1 + u1);
    let c2 = 0.5 * (l2 + u2);
    let c3 = 0.5 * (l3 + u3);

    out[0] = v1x * c1 + v2x * c2 + v3x * c3;
    out[1] = v1y * c1 + v2y * c2 + v3y * c3;
    out[2] = v1z * c1 + v2z * c2 + v3z * c3;

    let s1 = 0.5 * (u1 - l1);
    let s2 = 0.5 * (u2 - l2);
    let s3 = 0.5 * (u3 - l3);

    out[3] = v1x * s1;
    out[4] = v1y * s1;
    out[5] = v1z * s1;
    out[6] = v2x * s2;
    out[7] = v2y * s2;
    out[8] = v2z * s2;
    out[9] = v3x * s3;
    out[10] = v3y * s3;
    out[11] = v3z * s3;

    1
}
