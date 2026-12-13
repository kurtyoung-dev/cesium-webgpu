//! Batch tile-RTC / RTE vertex encoding and WGS84 ENU tangent frame kernels.
//! Keeps full f64 subtraction before narrowing to f32 / (high, low) pairs.

use wasm_bindgen::prelude::*;

/// Subtract tile RTC origin (center_x, center_y, center_z) in f64 from interleaved
/// ECEF vertex positions, and optionally emit high/low f32 RTE splits.
#[wasm_bindgen]
pub unsafe fn encode_terrain_vertices_rte(
    ecef_f64_ptr: *const f64,
    center_x: f64,
    center_y: f64,
    center_z: f64,
    out_rtc_f32_ptr: *mut f32,
    out_high_ptr: *mut f32,
    out_low_ptr: *mut f32,
    count: usize,
) -> usize {
    if count == 0 || ecef_f64_ptr.is_null() {
        return 0;
    }
    let src = unsafe { core::slice::from_raw_parts(ecef_f64_ptr, count * 3) };
    let write_rtc = !out_rtc_f32_ptr.is_null();
    let write_rte = !out_high_ptr.is_null() && !out_low_ptr.is_null();

    for i in 0..count {
        let base = i * 3;
        let x = src[base] - center_x;
        let y = src[base + 1] - center_y;
        let z = src[base + 2] - center_z;
        let hx = x as f32;
        let hy = y as f32;
        let hz = z as f32;
        if write_rtc {
            unsafe {
                *out_rtc_f32_ptr.add(base) = hx;
                *out_rtc_f32_ptr.add(base + 1) = hy;
                *out_rtc_f32_ptr.add(base + 2) = hz;
            }
        }
        if write_rte {
            unsafe {
                *out_high_ptr.add(base) = hx;
                *out_high_ptr.add(base + 1) = hy;
                *out_high_ptr.add(base + 2) = hz;
                *out_low_ptr.add(base) = (x - (hx as f64)) as f32;
                *out_low_ptr.add(base + 1) = (y - (hy as f64)) as f32;
                *out_low_ptr.add(base + 2) = (z - (hz as f64)) as f32;
            }
        }
    }
    count
}

/// Compute orthonormal local East and North unit tangent vectors from interleaved
/// WGS84 surface normals (f32 XYZ). Uses polar fallback near +-90 deg latitude.
#[wasm_bindgen]
pub unsafe fn compute_enu_tangents_batch(
    normals_ptr: *const f32,
    out_east_ptr: *mut f32,
    out_north_ptr: *mut f32,
    count: usize,
) -> usize {
    if count == 0 || normals_ptr.is_null() || out_east_ptr.is_null() || out_north_ptr.is_null() {
        return 0;
    }
    let normals = unsafe { core::slice::from_raw_parts(normals_ptr, count * 3) };
    let east_out = unsafe { core::slice::from_raw_parts_mut(out_east_ptr, count * 3) };
    let north_out = unsafe { core::slice::from_raw_parts_mut(out_north_ptr, count * 3) };

    for i in 0..count {
        let base = i * 3;
        let ux = normals[base];
        let uy = normals[base + 1];
        let uz = normals[base + 2];
        let (rx, ry, rz) = if uz.abs() > 0.92 {
            (0.0_f32, 1.0_f32, 0.0_f32)
        } else {
            (0.0_f32, 0.0_f32, 1.0_f32)
        };
        let mut ex = ry * uz - rz * uy;
        let mut ey = rz * ux - rx * uz;
        let mut ez = rx * uy - ry * ux;
        let e_len = (ex * ex + ey * ey + ez * ez).sqrt();
        if e_len > 1.0e-6 {
            let inv = 1.0 / e_len;
            ex *= inv;
            ey *= inv;
            ez *= inv;
        } else {
            ex = 1.0;
            ey = 0.0;
            ez = 0.0;
        }
        let mut nx = uy * ez - uz * ey;
        let mut ny = uz * ex - ux * ez;
        let mut nz = ux * ey - uy * ex;
        let n_len = (nx * nx + ny * ny + nz * nz).sqrt();
        if n_len > 1.0e-6 {
            let inv = 1.0 / n_len;
            nx *= inv;
            ny *= inv;
            nz *= inv;
        }
        east_out[base] = ex;
        east_out[base + 1] = ey;
        east_out[base + 2] = ez;
        north_out[base] = nx;
        north_out[base + 1] = ny;
        north_out[base + 2] = nz;
    }
    count
}
