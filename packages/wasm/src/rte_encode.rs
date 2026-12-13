//! SIMD-accelerated batch RTE (Relative-To-Eye) encoding.
//!
//! CesiumJS splits f64 positions into high+low f32 pairs for GPU precision.
//! EncodedCartesian3.encode() is called per-vertex — this module batches
//! the split across N positions using SIMD.
//!
//! The split algorithm: high = f32(value), low = f32(value - f64(high))
//! This preserves the full f64 precision across two f32 values.
//!
//! Expected speedup: 2-3x over JS for batch encoding (>100 positions).

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// Batch encode f64 positions into high/low f32 pairs for RTE rendering.
///
/// For each input f64 value, computes:
///   high = (f32)value
///   low  = (f32)(value - (f64)high)
///
/// This is the same algorithm as CesiumJS EncodedCartesian3.encode() but
/// applied to N values at once. The SIMD benefit comes from the f32
/// subtraction and store operations.
///
/// # Parameters
/// - `values`: Pointer to f64 input values (interleaved XYZ: x0,y0,z0,x1,y1,z1,...)
/// - `count`: Number of 3D positions (values array has count*3 elements)
/// - `out_high`: Output f32 array for high parts (interleaved XYZ, count*3 elements)
/// - `out_low`: Output f32 array for low parts (interleaved XYZ, count*3 elements)
#[cfg(target_arch = "wasm32")]
#[inline]
unsafe fn encode_f64x4_chunk(src: *const f64, dst_high: *mut f32, dst_low: *mut f32) {
    let v01 = unsafe { v128_load(src as *const v128) };
    let v23 = unsafe { v128_load(src.add(2) as *const v128) };

    let h01_lo = f32x4_demote_f64x2_zero(v01);
    let h23_lo = f32x4_demote_f64x2_zero(v23);
    let high4 = i32x4_shuffle::<0, 1, 4, 5>(h01_lo, h23_lo);

    let h01_f64 = f64x2_promote_low_f32x4(h01_lo);
    let h23_f64 = f64x2_promote_low_f32x4(h23_lo);

    let l01_lo = f32x4_demote_f64x2_zero(f64x2_sub(v01, h01_f64));
    let l23_lo = f32x4_demote_f64x2_zero(f64x2_sub(v23, h23_f64));
    let low4 = i32x4_shuffle::<0, 1, 4, 5>(l01_lo, l23_lo);

    unsafe {
        v128_store(dst_high as *mut v128, high4);
        v128_store(dst_low as *mut v128, low4);
    }
}

#[wasm_bindgen]
pub unsafe fn batch_rte_encode(
    values: *const f64,
    count: u32,
    out_high: *mut f32,
    out_low: *mut f32,
) {
    let n = count as usize;
    let total = n * 3;
    if total == 0 {
        return;
    }

    let vals = unsafe { core::slice::from_raw_parts(values, total) };
    let oh = unsafe { core::slice::from_raw_parts_mut(out_high, total) };
    let ol = unsafe { core::slice::from_raw_parts_mut(out_low, total) };

    #[cfg(target_arch = "wasm32")]
    let scalar_start = {
        let chunks = total / 4;
        for ch in 0..chunks {
            let base = ch * 4;
            unsafe {
                encode_f64x4_chunk(
                    vals.as_ptr().add(base),
                    oh.as_mut_ptr().add(base),
                    ol.as_mut_ptr().add(base),
                );
            }
        }
        chunks * 4
    };

    #[cfg(not(target_arch = "wasm32"))]
    let scalar_start = 0usize;

    for i in scalar_start..total {
        let val = vals[i];
        let high = val as f32;
        let low = (val - high as f64) as f32;
        oh[i] = high;
        ol[i] = low;
    }
}

/// Batch encode f64 positions into SOA (Structure-of-Arrays) high/low f32 pairs.
///
/// Input: separate X, Y, Z f64 arrays (SOA layout, as used by SOABoundingSphereLayout).
/// Output: separate high_x, high_y, high_z, low_x, low_y, low_z f32 arrays.
///
/// This avoids the interleaved→SOA transpose that would be needed if using
/// batch_rte_encode with interleaved data.
///
/// # Parameters
/// - `x`, `y`, `z`: Input f64 SOA position arrays (count elements each)
/// - `count`: Number of positions
/// - `out_hx`, `out_hy`, `out_hz`: Output f32 high parts (count elements each)
/// - `out_lx`, `out_ly`, `out_lz`: Output f32 low parts (count elements each)
#[wasm_bindgen]
pub unsafe fn batch_rte_encode_soa(
    x: *const f64,
    y: *const f64,
    z: *const f64,
    count: u32,
    out_hx: *mut f32,
    out_hy: *mut f32,
    out_hz: *mut f32,
    out_lx: *mut f32,
    out_ly: *mut f32,
    out_lz: *mut f32,
) {
    let n = count as usize;
    if n == 0 {
        return;
    }

    let xs = unsafe { core::slice::from_raw_parts(x, n) };
    let ys = unsafe { core::slice::from_raw_parts(y, n) };
    let zs = unsafe { core::slice::from_raw_parts(z, n) };
    let ohx = unsafe { core::slice::from_raw_parts_mut(out_hx, n) };
    let ohy = unsafe { core::slice::from_raw_parts_mut(out_hy, n) };
    let ohz = unsafe { core::slice::from_raw_parts_mut(out_hz, n) };
    let olx = unsafe { core::slice::from_raw_parts_mut(out_lx, n) };
    let oly = unsafe { core::slice::from_raw_parts_mut(out_ly, n) };
    let olz = unsafe { core::slice::from_raw_parts_mut(out_lz, n) };

    #[cfg(target_arch = "wasm32")]
    let scalar_start = {
        let chunks = n / 4;
        for ch in 0..chunks {
            let base = ch * 4;
            unsafe {
                encode_f64x4_chunk(
                    xs.as_ptr().add(base),
                    ohx.as_mut_ptr().add(base),
                    olx.as_mut_ptr().add(base),
                );
                encode_f64x4_chunk(
                    ys.as_ptr().add(base),
                    ohy.as_mut_ptr().add(base),
                    oly.as_mut_ptr().add(base),
                );
                encode_f64x4_chunk(
                    zs.as_ptr().add(base),
                    ohz.as_mut_ptr().add(base),
                    olz.as_mut_ptr().add(base),
                );
            }
        }
        chunks * 4
    };

    #[cfg(not(target_arch = "wasm32"))]
    let scalar_start = 0usize;

    for i in scalar_start..n {
        let vx = xs[i];
        let vy = ys[i];
        let vz = zs[i];

        let hx = vx as f32;
        let hy = vy as f32;
        let hz = vz as f32;

        ohx[i] = hx;
        ohy[i] = hy;
        ohz[i] = hz;

        olx[i] = (vx - hx as f64) as f32;
        oly[i] = (vy - hy as f64) as f32;
        olz[i] = (vz - hz as f64) as f32;
    }
}

/// Batch compute RTE eye-space positions from high/low encoded data and camera.
///
/// For each position, computes:
///   eye = (posHigh - camHigh) + (posLow - camLow)
///
/// This is the CPU-side equivalent of the csm_translateRelativeToEye WGSL function.
/// Useful for CPU-side visibility testing with RTE precision.
///
/// # Parameters
/// - `pos_hx/hy/hz`: Position high parts (f32, count elements)
/// - `pos_lx/ly/lz`: Position low parts (f32, count elements)
/// - `cam_hx/hy/hz`: Camera position high (single f32 value)
/// - `cam_lx/ly/lz`: Camera position low (single f32 value)
/// - `count`: Number of positions
/// - `out_x/y/z`: Output eye-space positions (f32, count elements)
#[wasm_bindgen]
pub unsafe fn batch_rte_to_eye(
    pos_hx: *const f32,
    pos_hy: *const f32,
    pos_hz: *const f32,
    pos_lx: *const f32,
    pos_ly: *const f32,
    pos_lz: *const f32,
    cam_hx: f32,
    cam_hy: f32,
    cam_hz: f32,
    cam_lx: f32,
    cam_ly: f32,
    cam_lz: f32,
    count: u32,
    out_x: *mut f32,
    out_y: *mut f32,
    out_z: *mut f32,
) {
    let n = count as usize;
    if n == 0 {
        return;
    }

    let phx_s = unsafe { core::slice::from_raw_parts(pos_hx, n) };
    let phy_s = unsafe { core::slice::from_raw_parts(pos_hy, n) };
    let phz_s = unsafe { core::slice::from_raw_parts(pos_hz, n) };
    let plx_s = unsafe { core::slice::from_raw_parts(pos_lx, n) };
    let ply_s = unsafe { core::slice::from_raw_parts(pos_ly, n) };
    let plz_s = unsafe { core::slice::from_raw_parts(pos_lz, n) };
    let ox_s = unsafe { core::slice::from_raw_parts_mut(out_x, n) };
    let oy_s = unsafe { core::slice::from_raw_parts_mut(out_y, n) };
    let oz_s = unsafe { core::slice::from_raw_parts_mut(out_z, n) };

    #[cfg(target_arch = "wasm32")]
    {
        let chx = f32x4_splat(cam_hx);
        let chy = f32x4_splat(cam_hy);
        let chz = f32x4_splat(cam_hz);
        let clx = f32x4_splat(cam_lx);
        let cly = f32x4_splat(cam_ly);
        let clz = f32x4_splat(cam_lz);

        let batches = n / 4;

        for batch in 0..batches {
            let base = batch * 4;

            let phx = unsafe { v128_load(phx_s.as_ptr().add(base) as *const v128) };
            let phy = unsafe { v128_load(phy_s.as_ptr().add(base) as *const v128) };
            let phz = unsafe { v128_load(phz_s.as_ptr().add(base) as *const v128) };
            let plx = unsafe { v128_load(plx_s.as_ptr().add(base) as *const v128) };
            let ply = unsafe { v128_load(ply_s.as_ptr().add(base) as *const v128) };
            let plz = unsafe { v128_load(plz_s.as_ptr().add(base) as *const v128) };

            let ex = f32x4_add(f32x4_sub(phx, chx), f32x4_sub(plx, clx));
            let ey = f32x4_add(f32x4_sub(phy, chy), f32x4_sub(ply, cly));
            let ez = f32x4_add(f32x4_sub(phz, chz), f32x4_sub(plz, clz));

            unsafe {
                v128_store(ox_s.as_mut_ptr().add(base) as *mut v128, ex);
                v128_store(oy_s.as_mut_ptr().add(base) as *mut v128, ey);
                v128_store(oz_s.as_mut_ptr().add(base) as *mut v128, ez);
            }
        }

        let start = batches * 4;
        for i in start..n {
            ox_s[i] = (phx_s[i] - cam_hx) + (plx_s[i] - cam_lx);
            oy_s[i] = (phy_s[i] - cam_hy) + (ply_s[i] - cam_ly);
            oz_s[i] = (phz_s[i] - cam_hz) + (plz_s[i] - cam_lz);
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..n {
            ox_s[i] = (phx_s[i] - cam_hx) + (plx_s[i] - cam_lx);
            oy_s[i] = (phy_s[i] - cam_hy) + (ply_s[i] - cam_ly);
            oz_s[i] = (phz_s[i] - cam_hz) + (plz_s[i] - cam_lz);
        }
    }
}
