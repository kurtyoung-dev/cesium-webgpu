//! SIMD-accelerated point cloud processing.
//!
//! Point cloud rendering requires octree traversal, LOD selection, and
//! distance-based sorting — all CPU-intensive for large datasets (>100K points).
//!
//! This module provides:
//! - Batch distance computation for LOD selection
//! - SIMD octree node visibility testing
//! - Distance-based point sorting for front-to-back rendering
//!
//! Expected speedup: 3-5x over JS for >50K point datasets.

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// Batch compute squared distances from a camera position to N points.
///
/// Used for LOD selection — points beyond a distance threshold are culled
/// or rendered at lower detail. Squared distance avoids sqrt.
///
/// # Parameters
/// - `points_x/y/z`: Point positions (SOA, f32, count elements)
/// - `cam_x/y/z`: Camera position (f32)
/// - `count`: Number of points
/// - `out_dist_sq`: Output squared distances (f32, count elements)
#[wasm_bindgen]
pub unsafe fn batch_distance_squared(
    points_x: *const f32,
    points_y: *const f32,
    points_z: *const f32,
    cam_x: f32,
    cam_y: f32,
    cam_z: f32,
    count: u32,
    out_dist_sq: *mut f32,
) {
    let n = count as usize;
    if n == 0 {
        return;
    }

    let px_s = unsafe { core::slice::from_raw_parts(points_x, n) };
    let py_s = unsafe { core::slice::from_raw_parts(points_y, n) };
    let pz_s = unsafe { core::slice::from_raw_parts(points_z, n) };
    let out_s = unsafe { core::slice::from_raw_parts_mut(out_dist_sq, n) };

    #[cfg(target_arch = "wasm32")]
    {
        let cx = f32x4_splat(cam_x);
        let cy = f32x4_splat(cam_y);
        let cz = f32x4_splat(cam_z);

        let batches = n / 4;
        for batch in 0..batches {
            let base = batch * 4;

            let px = unsafe { v128_load(px_s.as_ptr().add(base) as *const v128) };
            let py = unsafe { v128_load(py_s.as_ptr().add(base) as *const v128) };
            let pz = unsafe { v128_load(pz_s.as_ptr().add(base) as *const v128) };

            let dx = f32x4_sub(px, cx);
            let dy = f32x4_sub(py, cy);
            let dz = f32x4_sub(pz, cz);

            let dist_sq = f32x4_relaxed_madd(
                dx,
                dx,
                f32x4_relaxed_madd(dy, dy, f32x4_mul(dz, dz)),
            );

            unsafe {
                v128_store(out_s.as_mut_ptr().add(base) as *mut v128, dist_sq);
            }
        }

        let start = batches * 4;
        for i in start..n {
            let dx = px_s[i] - cam_x;
            let dy = py_s[i] - cam_y;
            let dz = pz_s[i] - cam_z;
            out_s[i] = dx * dx + dy * dy + dz * dz;
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            let dx = px_s[i] - cam_x;
            let dy = py_s[i] - cam_y;
            let dz = pz_s[i] - cam_z;
            out_s[i] = dx * dx + dy * dy + dz * dz;
        }
    }
}

/// LOD selection: filter points by distance threshold.
///
/// For each point, if dist² ≤ threshold², mark it visible (1), else culled (0).
/// Returns the number of visible points.
///
/// # Parameters
/// - `dist_sq`: Squared distances (from batch_distance_squared)
/// - `threshold_sq`: Maximum squared distance for visibility
/// - `count`: Number of points
/// - `visibility`: Output u8 array (1=visible, 0=culled)
///
/// # Returns
/// Number of visible points.
#[wasm_bindgen]
pub unsafe fn lod_filter(
    dist_sq: *const f32,
    threshold_sq: f32,
    count: u32,
    visibility: *mut u8,
) -> u32 {
    let n = count as usize;
    if n == 0 {
        return 0;
    }
    let mut visible_count: u32 = 0;

    let d_s = unsafe { core::slice::from_raw_parts(dist_sq, n) };
    let vis_s = unsafe { core::slice::from_raw_parts_mut(visibility, n) };

    #[cfg(target_arch = "wasm32")]
    {
        let thresh = f32x4_splat(threshold_sq);
        let batches = n / 4;

        for batch in 0..batches {
            let base = batch * 4;
            let d = unsafe { v128_load(d_s.as_ptr().add(base) as *const v128) };

            let bits = i32x4_bitmask(f32x4_le(d, thresh));
            let v0 = (bits & 1) as u8;
            let v1 = ((bits >> 1) & 1) as u8;
            let v2 = ((bits >> 2) & 1) as u8;
            let v3 = ((bits >> 3) & 1) as u8;

            vis_s[base] = v0;
            vis_s[base + 1] = v1;
            vis_s[base + 2] = v2;
            vis_s[base + 3] = v3;

            visible_count += (v0 + v1 + v2 + v3) as u32;
        }

        let start = batches * 4;
        for i in start..n {
            let vis = (d_s[i] <= threshold_sq) as u8;
            vis_s[i] = vis;
            visible_count += vis as u32;
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            let vis = (d_s[i] <= threshold_sq) as u8;
            vis_s[i] = vis;
            visible_count += vis as u32;
        }
    }

    visible_count
}

#[wasm_bindgen]
pub unsafe fn compact_visible(
    visibility: *const u8,
    count: u32,
    out_indices: *mut u32,
) -> u32 {
    let n = count as usize;
    if n == 0 {
        return 0;
    }
    let vis_s = unsafe { core::slice::from_raw_parts(visibility, n) };
    let out_s = unsafe { core::slice::from_raw_parts_mut(out_indices, n) };
    let mut write_idx: usize = 0;

    for (i, &vis) in vis_s.iter().enumerate() {
        if vis != 0 {
            out_s[write_idx] = i as u32;
            write_idx += 1;
        }
    }

    write_idx as u32
}

#[wasm_bindgen]
pub unsafe fn batch_aabb_frustum_test(
    center_x: *const f32,
    center_y: *const f32,
    center_z: *const f32,
    half_x: *const f32,
    half_y: *const f32,
    half_z: *const f32,
    planes: *const f32,
    count: u32,
    visibility: *mut u8,
) -> u32 {
    let n = count as usize;
    if n == 0 {
        return 0;
    }
    let mut visible_count: u32 = 0;

    let cx_s = unsafe { core::slice::from_raw_parts(center_x, n) };
    let cy_s = unsafe { core::slice::from_raw_parts(center_y, n) };
    let cz_s = unsafe { core::slice::from_raw_parts(center_z, n) };
    let hx_s = unsafe { core::slice::from_raw_parts(half_x, n) };
    let hy_s = unsafe { core::slice::from_raw_parts(half_y, n) };
    let hz_s = unsafe { core::slice::from_raw_parts(half_z, n) };
    let pl_s = unsafe { core::slice::from_raw_parts(planes, 24) };
    let vis_s = unsafe { core::slice::from_raw_parts_mut(visibility, n) };

    let mut pnx = [0.0f32; 6];
    let mut pny = [0.0f32; 6];
    let mut pnz = [0.0f32; 6];
    let mut pd = [0.0f32; 6];
    for p in 0..6 {
        pnx[p] = pl_s[p * 4];
        pny[p] = pl_s[p * 4 + 1];
        pnz[p] = pl_s[p * 4 + 2];
        pd[p] = pl_s[p * 4 + 3];
    }

    #[cfg(target_arch = "wasm32")]
    let scalar_start = {
        let batches = n / 4;
        let vnx: [v128; 6] = core::array::from_fn(|p| f32x4_splat(pnx[p]));
        let vny: [v128; 6] = core::array::from_fn(|p| f32x4_splat(pny[p]));
        let vnz: [v128; 6] = core::array::from_fn(|p| f32x4_splat(pnz[p]));
        let vanx: [v128; 6] = core::array::from_fn(|p| f32x4_splat(pnx[p].abs()));
        let vany: [v128; 6] = core::array::from_fn(|p| f32x4_splat(pny[p].abs()));
        let vanz: [v128; 6] = core::array::from_fn(|p| f32x4_splat(pnz[p].abs()));
        let vpd: [v128; 6] = core::array::from_fn(|p| f32x4_splat(pd[p]));

        for batch in 0..batches {
            let base = batch * 4;
            let vcx = unsafe { v128_load(cx_s.as_ptr().add(base) as *const v128) };
            let vcy = unsafe { v128_load(cy_s.as_ptr().add(base) as *const v128) };
            let vcz = unsafe { v128_load(cz_s.as_ptr().add(base) as *const v128) };
            let vhx = unsafe { v128_load(hx_s.as_ptr().add(base) as *const v128) };
            let vhy = unsafe { v128_load(hy_s.as_ptr().add(base) as *const v128) };
            let vhz = unsafe { v128_load(hz_s.as_ptr().add(base) as *const v128) };

            let mut outside_any = i32x4_splat(0);
            for p in 0..6 {
                let dist = f32x4_relaxed_madd(
                    vnx[p],
                    vcx,
                    f32x4_relaxed_madd(vny[p], vcy, f32x4_relaxed_madd(vnz[p], vcz, vpd[p])),
                );
                let eff_radius = f32x4_relaxed_madd(
                    vanx[p],
                    vhx,
                    f32x4_relaxed_madd(vany[p], vhy, f32x4_mul(vanz[p], vhz)),
                );
                outside_any = v128_or(outside_any, f32x4_lt(dist, f32x4_neg(eff_radius)));
            }

            let out_mask = i32x4_bitmask(outside_any);
            let v0 = ((out_mask & 1) == 0) as u8;
            let v1 = ((out_mask & 2) == 0) as u8;
            let v2 = ((out_mask & 4) == 0) as u8;
            let v3 = ((out_mask & 8) == 0) as u8;

            vis_s[base] = v0;
            vis_s[base + 1] = v1;
            vis_s[base + 2] = v2;
            vis_s[base + 3] = v3;
            visible_count += (v0 + v1 + v2 + v3) as u32;
        }
        batches * 4
    };

    #[cfg(not(target_arch = "wasm32"))]
    let scalar_start = 0usize;

    for i in scalar_start..n {
        let cx = cx_s[i];
        let cy = cy_s[i];
        let cz = cz_s[i];
        let hx = hx_s[i];
        let hy = hy_s[i];
        let hz = hz_s[i];

        let mut vis = true;
        for p in 0..6 {
            let dist = pnx[p] * cx + pny[p] * cy + pnz[p] * cz + pd[p];
            let eff_radius = pnx[p].abs() * hx + pny[p].abs() * hy + pnz[p].abs() * hz;
            if dist < -eff_radius {
                vis = false;
                break;
            }
        }

        vis_s[i] = vis as u8;
        if vis {
            visible_count += 1;
        }
    }

    visible_count
}
