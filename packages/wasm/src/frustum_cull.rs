//! SIMD-accelerated batch frustum culling.
//!
//! Tests N bounding spheres against 6 frustum planes using WASM SIMD.
//! Each sphere-plane test is a dot product + distance comparison.
//! f32x4 SIMD processes 4 spheres per instruction cycle.
//!
//! Algorithm:
//!   For each sphere: visible = true
//!   For each of 6 planes:
//!     dot = plane.normal · sphere.center + plane.distance
//!     if dot < -sphere.radius: visible = false; break
//!   Write visibility to output buffer

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// Batch frustum culling with WASM SIMD.
///
/// # Parameters
/// - `center_x`: Pointer to f32 array of sphere center X coords (ECEF)
/// - `center_y`: Pointer to f32 array of sphere center Y coords (ECEF)
/// - `center_z`: Pointer to f32 array of sphere center Z coords (ECEF)
/// - `radii`: Pointer to f32 array of sphere radii
/// - `planes`: Pointer to f32 array of 24 floats (6 planes × [nx, ny, nz, d])
/// - `visibility`: Pointer to u8 output array (0 = culled, 1 = visible)
/// - `count`: Number of spheres to test
///
/// # Returns
/// Number of visible spheres.
///
/// # Safety
/// All pointers must be valid and point to arrays of at least `count` elements.
/// `planes` must point to at least 24 f32 values.
#[wasm_bindgen]
pub unsafe fn frustum_cull_batch(
    center_x: *const f32,
    center_y: *const f32,
    center_z: *const f32,
    radii: *const f32,
    planes: *const f32,
    visibility: *mut u8,
    count: u32,
) -> u32 {
    let count = count as usize;
    if count == 0 {
        return 0;
    }
    let mut visible_count: u32 = 0;

    let pl_slice = unsafe { core::slice::from_raw_parts(planes, 24) };
    let cx_slice = unsafe { core::slice::from_raw_parts(center_x, count) };
    let cy_slice = unsafe { core::slice::from_raw_parts(center_y, count) };
    let cz_slice = unsafe { core::slice::from_raw_parts(center_z, count) };
    let r_slice = unsafe { core::slice::from_raw_parts(radii, count) };
    let vis_slice = unsafe { core::slice::from_raw_parts_mut(visibility, count) };

    let mut plane_nx = [0.0f32; 6];
    let mut plane_ny = [0.0f32; 6];
    let mut plane_nz = [0.0f32; 6];
    let mut plane_d = [0.0f32; 6];

    for i in 0..6 {
        let offset = i * 4;
        plane_nx[i] = pl_slice[offset];
        plane_ny[i] = pl_slice[offset + 1];
        plane_nz[i] = pl_slice[offset + 2];
        plane_d[i] = pl_slice[offset + 3];
    }

    #[cfg(target_arch = "wasm32")]
    let batches = count / 4;

    #[cfg(target_arch = "wasm32")]
    {
        let vnx = [
            f32x4_splat(plane_nx[0]),
            f32x4_splat(plane_nx[1]),
            f32x4_splat(plane_nx[2]),
            f32x4_splat(plane_nx[3]),
            f32x4_splat(plane_nx[4]),
            f32x4_splat(plane_nx[5]),
        ];
        let vny = [
            f32x4_splat(plane_ny[0]),
            f32x4_splat(plane_ny[1]),
            f32x4_splat(plane_ny[2]),
            f32x4_splat(plane_ny[3]),
            f32x4_splat(plane_ny[4]),
            f32x4_splat(plane_ny[5]),
        ];
        let vnz = [
            f32x4_splat(plane_nz[0]),
            f32x4_splat(plane_nz[1]),
            f32x4_splat(plane_nz[2]),
            f32x4_splat(plane_nz[3]),
            f32x4_splat(plane_nz[4]),
            f32x4_splat(plane_nz[5]),
        ];
        let vd = [
            f32x4_splat(plane_d[0]),
            f32x4_splat(plane_d[1]),
            f32x4_splat(plane_d[2]),
            f32x4_splat(plane_d[3]),
            f32x4_splat(plane_d[4]),
            f32x4_splat(plane_d[5]),
        ];

        for batch in 0..batches {
            let base = batch * 4;

            let cx = unsafe { v128_load(cx_slice.as_ptr().add(base) as *const v128) };
            let cy = unsafe { v128_load(cy_slice.as_ptr().add(base) as *const v128) };
            let cz = unsafe { v128_load(cz_slice.as_ptr().add(base) as *const v128) };
            let r = unsafe { v128_load(r_slice.as_ptr().add(base) as *const v128) };
            let neg_r = f32x4_neg(r);

            let mut outside_any = i32x4_splat(0);

            for p in 0..6 {
                // Wasm 3.0 Relaxed-SIMD FMA: dot = nx*cx + ny*cy + nz*cz + d
                let dot = f32x4_relaxed_madd(
                    vnx[p],
                    cx,
                    f32x4_relaxed_madd(vny[p], cy, f32x4_relaxed_madd(vnz[p], cz, vd[p])),
                );
                outside_any = v128_or(outside_any, f32x4_lt(dot, neg_r));
            }

            let out_mask = i32x4_bitmask(outside_any);
            let v0 = ((out_mask & 1) == 0) as u8;
            let v1 = ((out_mask & 2) == 0) as u8;
            let v2 = ((out_mask & 4) == 0) as u8;
            let v3 = ((out_mask & 8) == 0) as u8;

            vis_slice[base] = v0;
            vis_slice[base + 1] = v1;
            vis_slice[base + 2] = v2;
            vis_slice[base + 3] = v3;

            visible_count += (v0 + v1 + v2 + v3) as u32;
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    let scalar_start = 0usize;
    #[cfg(target_arch = "wasm32")]
    let scalar_start = batches * 4;

    for i in scalar_start..count {
        let cx = cx_slice[i];
        let cy = cy_slice[i];
        let cz = cz_slice[i];
        let r = r_slice[i];
        let mut visible = true;

        for p in 0..6 {
            let dot = plane_nx[p] * cx + plane_ny[p] * cy + plane_nz[p] * cz + plane_d[p];
            if dot < -r {
                visible = false;
                break;
            }
        }

        vis_slice[i] = visible as u8;
        if visible {
            visible_count += 1;
        }
    }

    visible_count
}

/// RTE-safe batch Oriented Bounding Box (OBB) frustum culling + SSE evaluation.
///
/// Subtracts the double-precision (`f64`) camera ECEF position from each tile's
/// `f64` center BEFORE converting to `f32`, eliminating Earth-scale (~6.37e6 m)
/// catastrophic cancellation on 3D Tileset bounds while still evaluating the 6
/// frustum planes and screen-space error at native speed.
///
/// `planes`: 24 floats `[nx, ny, nz, d]` ALREADY translated to camera-relative
///   (RTE) coordinates (`d_rte = d_world + dot(normal, cam)`).
/// `centers_xyz`: `count * 3` `f64` values `[cx, cy, cz, ...]`.
/// `half_axes`: `count * 9` `f32` values `[h0x,h0y,h0z, h1x,h1y,h1z, h2x,h2y,h2z, ...]`.
/// `radii_geo_err`: `count * 2` `f32` values `[boundingRadius, geometricError, ...]`.
/// `visibility_out`: `count` `u8` flags (`1` = visible, `0` = culled).
/// `sse_out`: `count` `f32` screen-space error values (`0.0` when culled).
///
/// # Safety
/// All pointers must remain valid across their declared element counts.
#[wasm_bindgen]
pub unsafe fn obb_frustum_sse_cull_batch(
    cam_x: f64,
    cam_y: f64,
    cam_z: f64,
    sse_denominator: f32,
    planes: *const f32,
    centers_xyz: *const f64,
    half_axes: *const f32,
    radii_geo_err: *const f32,
    visibility_out: *mut u8,
    sse_out: *mut f32,
    count: u32,
) -> u32 {
    let n = count as usize;
    if n == 0 {
        return 0;
    }

    let pl = unsafe { core::slice::from_raw_parts(planes, 24) };
    let ctr = unsafe { core::slice::from_raw_parts(centers_xyz, n * 3) };
    let axes = unsafe { core::slice::from_raw_parts(half_axes, n * 9) };
    let rge = unsafe { core::slice::from_raw_parts(radii_geo_err, n * 2) };
    let vis = unsafe { core::slice::from_raw_parts_mut(visibility_out, n) };
    let sse = unsafe { core::slice::from_raw_parts_mut(sse_out, n) };

    let mut visible_count: u32 = 0;

    for i in 0..n {
        let c3 = i * 3;
        let rx = (ctr[c3] - cam_x) as f32;
        let ry = (ctr[c3 + 1] - cam_y) as f32;
        let rz = (ctr[c3 + 2] - cam_z) as f32;

        let a9 = i * 9;
        let ax0 = axes[a9];
        let ay0 = axes[a9 + 1];
        let az0 = axes[a9 + 2];
        let ax1 = axes[a9 + 3];
        let ay1 = axes[a9 + 4];
        let az1 = axes[a9 + 5];
        let ax2 = axes[a9 + 6];
        let ay2 = axes[a9 + 7];
        let az2 = axes[a9 + 8];

        let mut visible = true;
        for p in 0..6 {
            let po = p * 4;
            let nx = pl[po];
            let ny = pl[po + 1];
            let nz = pl[po + 2];
            let d = pl[po + 3];
            let dist = nx * rx + ny * ry + nz * rz + d;
            let proj_r = (nx * ax0 + ny * ay0 + nz * az0).abs()
                + (nx * ax1 + ny * ay1 + nz * az1).abs()
                + (nx * ax2 + ny * ay2 + nz * az2).abs();
            if dist < -proj_r {
                visible = false;
                break;
            }
        }

        if visible {
            vis[i] = 1;
            visible_count += 1;
            let r2 = i * 2;
            let radius = rge[r2].max(0.0);
            let geo_err = rge[r2 + 1].max(0.0);
            let center_dist = (rx * rx + ry * ry + rz * rz).sqrt();
            let eff_dist = (center_dist - radius).max(1.0e-3);
            sse[i] = (geo_err * sse_denominator) / eff_dist;
        } else {
            vis[i] = 0;
            sse[i] = 0.0;
        }
    }

    visible_count
}
