//! Whole-Earth WGS84 ellipsoidal ocean CDLOD quadtree spatial culling,
//! harmonic/equilibrium corner tide evaluation, O(N) coarse-edge T-junction
//! reconciliation, and GPU instance packing.

use std::collections::HashMap;
use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

const WGS84_SEMI_MAJOR_A: f64 = 6378137.0;
const WGS84_SEMI_MINOR_B: f64 = 6356752.3142451793;
const WGS84_ECCENTRICITY_SQ: f64 =
    1.0 - (WGS84_SEMI_MINOR_B * WGS84_SEMI_MINOR_B) / (WGS84_SEMI_MAJOR_A * WGS84_SEMI_MAJOR_A);

const TWO_PI: f64 = core::f64::consts::PI * 2.0;
const HALF_PI: f64 = core::f64::consts::FRAC_PI_2;
const DEG_PER_RAD: f64 = 180.0 / core::f64::consts::PI;

const CDLOD_NODE_STRIDE_FLOATS: usize = 20;
const CDLOD_MAX_GPU_NODES: usize = 128;
const CDLOD_MORPH_START_RATIO: f64 = 0.935;
const TCG1_NO_DATA: i16 = -32768;

// Degree-2 equilibrium tide constants matching Core/TideModel.js (JPL DE421/DE430, IERS 2010).
const GM_MOON: f64 = 4.902800076e12;
const GM_SUN: f64 = 1.32712440041e20;
const STANDARD_GRAVITY: f64 = 9.80665;
const LOVE_H2: f64 = 0.6078;
const LOVE_K2: f64 = 0.3022;
const DIMINISHING_FACTOR: f64 = 1.0 + LOVE_K2 - LOVE_H2;
const MEAN_LUNAR_DISTANCE: f64 = 384400000.0;
const ASTRONOMICAL_UNIT: f64 = 149597870700.0;
const LUNAR_ECCENTRICITY: f64 = 0.0549;
const SOLAR_ECCENTRICITY: f64 = 0.016708634;
const OBLIQUITY_DEG: f64 = 23.4392911;
const LUNAR_INCLINATION_DEG: f64 = 5.145;

#[inline]
fn wrap_delta_longitude(delta_rad: f64) -> f64 {
    let mut d = delta_rad % TWO_PI;
    if d > core::f64::consts::PI {
        d -= TWO_PI;
    } else if d < -core::f64::consts::PI {
        d += TWO_PI;
    }
    d
}

#[inline]
fn clamp_longitude_to_interval(lon_rad: f64, west_rad: f64, east_rad: f64) -> f64 {
    let mid = 0.5 * (west_rad + east_rad);
    let half_span = 0.5 * (east_rad - west_rad);
    let d = wrap_delta_longitude(lon_rad - mid);
    if d <= -half_span {
        west_rad
    } else if d >= half_span {
        east_rad
    } else {
        mid + d
    }
}

#[inline]
fn wgs84_geodetic_to_cartesian(lon_rad: f64, lat_rad: f64) -> (f64, f64, f64) {
    let (sin_phi, cos_phi) = lat_rad.sin_cos();
    let (sin_lam, cos_lam) = lon_rad.sin_cos();
    let n_phi =
        WGS84_SEMI_MAJOR_A / (1.0 - WGS84_ECCENTRICITY_SQ * sin_phi * sin_phi).sqrt();
    let r = n_phi * cos_phi;
    (
        r * cos_lam,
        r * sin_lam,
        n_phi * (1.0 - WGS84_ECCENTRICITY_SQ) * sin_phi,
    )
}

#[inline]
fn wgs84_surface_normal(lon_rad: f64, lat_rad: f64) -> (f64, f64, f64) {
    let (sin_phi, cos_phi) = lat_rad.sin_cos();
    let (sin_lam, cos_lam) = lon_rad.sin_cos();
    (cos_phi * cos_lam, cos_phi * sin_lam, sin_phi)
}

#[inline]
fn level_split_range_meters(level: u32, split_scale: f64) -> f64 {
    split_scale * (core::f64::consts::PI * WGS84_SEMI_MAJOR_A) / ((1u64 << level) as f64)
}

/// Splits an `f64` coordinate into `(high, low)` `f32` components using the
/// exact `65536.0` grid rule from `Core/EncodedCartesian3.js` so `centerHigh`
/// aligns with `UniformState.encodedCameraPositionMCHigh`.
#[inline]
fn encode_cartesian_component(value: f64) -> (f32, f32) {
    if value >= 0.0 {
        let double_high = (value / 65536.0).floor() * 65536.0;
        (double_high as f32, (value - double_high) as f32)
    } else {
        let double_high = ((-value) / 65536.0).floor() * 65536.0;
        ((-double_high) as f32, (value + double_high) as f32)
    }
}

#[inline]
fn insert_one_spacing(mut v: u32) -> u32 {
    v = (v ^ (v << 8)) & 0x00ff_00ff;
    v = (v ^ (v << 4)) & 0x0f0f_0f0f;
    v = (v ^ (v << 2)) & 0x3333_3333;
    v = (v ^ (v << 1)) & 0x5555_5555;
    v
}

#[inline]
fn morton_encode_2d(x: u32, y: u32) -> u32 {
    insert_one_spacing(x & 0xffff) | (insert_one_spacing(y & 0xffff) << 1)
}

#[inline]
fn permanent_tide_coefficient() -> f64 {
    let eps = OBLIQUITY_DEG.to_radians();
    let inc = LUNAR_INCLINATION_DEG.to_radians();
    let sin2_eps = eps.sin().powi(2);
    let cos2_eps = eps.cos().powi(2);
    let sin2_inc = inc.sin().powi(2);
    let cos2_inc = inc.cos().powi(2);

    let solar_leg = (1.5 * sin2_eps - 1.0) * 0.5;
    let mean_sin2_moon = 1.0 - (cos2_eps * cos2_inc + 0.5 * sin2_eps * sin2_inc);
    let lunar_leg = (1.5 * mean_sin2_moon - 1.0) * 0.5;

    let lunar_inv_cube =
        (1.0 - LUNAR_ECCENTRICITY * LUNAR_ECCENTRICITY).powf(-1.5) / MEAN_LUNAR_DISTANCE.powi(3);
    let solar_inv_cube =
        (1.0 - SOLAR_ECCENTRICITY * SOLAR_ECCENTRICITY).powf(-1.5) / ASTRONOMICAL_UNIT.powi(3);

    (GM_MOON * lunar_inv_cube * lunar_leg + GM_SUN * solar_inv_cube * solar_leg) / STANDARD_GRAVITY
}

#[inline]
fn body_equilibrium_term(
    gm: f64,
    bx: f64,
    by: f64,
    bz: f64,
    sx: f64,
    sy: f64,
    sz: f64,
    site_r: f64,
) -> f64 {
    let d = (bx * bx + by * by + bz * bz).sqrt();
    if !(d > 0.0) {
        return 0.0;
    }
    let cos_psi = ((bx * sx + by * sy + bz * sz) / (d * site_r)).clamp(-1.0, 1.0);
    let legendre = (3.0 * cos_psi * cos_psi - 1.0) * 0.5;
    (((gm / STANDARD_GRAVITY) * (site_r * site_r)) / (d * d * d)) * legendre
}

#[inline]
fn evaluate_equilibrium_tide_ecef(
    sx: f64,
    sy: f64,
    sz: f64,
    ephem: &[f64],
    perm_coeff: f64,
) -> f64 {
    let r = (sx * sx + sy * sy + sz * sz).sqrt();
    if !(r > 0.0) || ephem.len() < 6 {
        return 0.0;
    }
    let lunar = DIMINISHING_FACTOR
        * body_equilibrium_term(GM_MOON, ephem[0], ephem[1], ephem[2], sx, sy, sz, r);
    let solar = DIMINISHING_FACTOR
        * body_equilibrium_term(GM_SUN, ephem[3], ephem[4], ephem[5], sx, sy, sz, r);
    let sin_lat = sz / r;
    let permanent_raw = perm_coeff * r * r * ((3.0 * sin_lat * sin_lat - 1.0) * 0.5);
    lunar + solar + LOVE_H2 * permanent_raw
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn sample_tcg1_phasors_simd(
    lon_deg_in: f64,
    lat_deg_in: f64,
    grid: &[i16],
    nx: usize,
    ny: usize,
    west_deg: f64,
    north_deg: f64,
    inv_step: f64,
    inv_units: f64,
    constituent_count: usize,
    cos_phasors: &[f32],
    sin_phasors: &[f32],
) -> Option<f64> {
    if nx < 2 || ny < 2 || constituent_count == 0 {
        return None;
    }
    let stride = nx * ny * 2;
    if grid.len() < stride * constituent_count {
        return None;
    }

    let mut lon = lon_deg_in;
    if !(lon >= -180.0 && lon <= 180.0) {
        lon = ((((lon + 180.0) % 360.0) + 360.0) % 360.0) - 180.0;
        if !(lon >= -180.0 && lon <= 180.0) {
            lon = -180.0;
        }
    }
    let lat = lat_deg_in.clamp(-90.0, 90.0);

    let x = (lon - west_deg) * inv_step;
    let y = (north_deg - lat) * inv_step;
    let x0 = (x.floor() as isize).clamp(0, (nx as isize) - 2) as usize;
    let y0 = (y.floor() as isize).clamp(0, (ny as isize) - 2) as usize;
    let fx = (x - (x0 as f64)).clamp(0.0, 1.0);
    let fy = (y - (y0 as f64)).clamp(0.0, 1.0);
    let base0 = (y0 * nx + x0) * 2;
    let base1 = base0 + nx * 2;
    let mut total = 0.0f64;
    let mut any_valid = false;
    #[cfg(not(target_arch = "wasm32"))]
    let scalar_start = 0usize;

    #[cfg(target_arch = "wasm32")]
    let scalar_start = {
        let chunks = constituent_count / 4;
        let s_start = chunks * 4;
        let vw00 = f32x4_splat(((1.0 - fx) * (1.0 - fy)) as f32);
        let vw10 = f32x4_splat((fx * (1.0 - fy)) as f32);
        let vw01 = f32x4_splat(((1.0 - fx) * fy) as f32);
        let vw11 = f32x4_splat((fx * fy) as f32);
        let vscale = f32x4_splat(inv_units as f32);
        let mut acc_simd = f32x4_splat(0.0);

        for ch in 0..chunks {
            let c_base = ch * 4;
            let mut r00 = [0i16; 4];
            let mut i00 = [0i16; 4];
            let mut r10 = [0i16; 4];
            let mut i10 = [0i16; 4];
            let mut r01 = [0i16; 4];
            let mut i01 = [0i16; 4];
            let mut r11 = [0i16; 4];
            let mut i11 = [0i16; 4];
            let mut all_open_water = true;

            for k in 0..4 {
                let off = (c_base + k) * stride;
                r00[k] = grid[off + base0];
                i00[k] = grid[off + base0 + 1];
                r10[k] = grid[off + base0 + 2];
                i10[k] = grid[off + base0 + 3];
                r01[k] = grid[off + base1];
                i01[k] = grid[off + base1 + 1];
                r11[k] = grid[off + base1 + 2];
                i11[k] = grid[off + base1 + 3];
                if r00[k] == TCG1_NO_DATA
                    || r10[k] == TCG1_NO_DATA
                    || r01[k] == TCG1_NO_DATA
                    || r11[k] == TCG1_NO_DATA
                {
                    all_open_water = false;
                }
            }

            if all_open_water {
                any_valid = true;
                let vr00 = f32x4(r00[0] as f32, r00[1] as f32, r00[2] as f32, r00[3] as f32);
                let vi00 = f32x4(i00[0] as f32, i00[1] as f32, i00[2] as f32, i00[3] as f32);
                let vr10 = f32x4(r10[0] as f32, r10[1] as f32, r10[2] as f32, r10[3] as f32);
                let vi10 = f32x4(i10[0] as f32, i10[1] as f32, i10[2] as f32, i10[3] as f32);
                let vr01 = f32x4(r01[0] as f32, r01[1] as f32, r01[2] as f32, r01[3] as f32);
                let vi01 = f32x4(i01[0] as f32, i01[1] as f32, i01[2] as f32, i01[3] as f32);
                let vr11 = f32x4(r11[0] as f32, r11[1] as f32, r11[2] as f32, r11[3] as f32);
                let vi11 = f32x4(i11[0] as f32, i11[1] as f32, i11[2] as f32, i11[3] as f32);
                let re = f32x4_mul(
                    f32x4_relaxed_madd(
                        vw00,
                        vr00,
                        f32x4_relaxed_madd(
                            vw10,
                            vr10,
                            f32x4_relaxed_madd(vw01, vr01, f32x4_mul(vw11, vr11)),
                        ),
                    ),
                    vscale,
                );
                let im = f32x4_mul(
                    f32x4_relaxed_madd(
                        vw00,
                        vi00,
                        f32x4_relaxed_madd(
                            vw10,
                            vi10,
                            f32x4_relaxed_madd(vw01, vi01, f32x4_mul(vw11, vi11)),
                        ),
                    ),
                    vscale,
                );
                let vc = unsafe { v128_load(cos_phasors.as_ptr().add(c_base) as *const v128) };
                let vs = unsafe { v128_load(sin_phasors.as_ptr().add(c_base) as *const v128) };
                acc_simd = f32x4_relaxed_madd(vc, re, f32x4_relaxed_madd(vs, im, acc_simd));
            } else {
                let w00d = (1.0 - fx) * (1.0 - fy);
                let w10d = fx * (1.0 - fy);
                let w01d = (1.0 - fx) * fy;
                let w11d = fx * fy;
                for k in 0..4 {
                    let mut re = 0.0f64;
                    let mut im = 0.0f64;
                    let mut weight = 0.0f64;
                    for &(rv, iv, wv) in &[
                        (r00[k], i00[k], w00d),
                        (r10[k], i10[k], w10d),
                        (r01[k], i01[k], w01d),
                        (r11[k], i11[k], w11d),
                    ] {
                        if rv != TCG1_NO_DATA {
                            re += wv * (rv as f64);
                            im += wv * (iv as f64);
                            weight += wv;
                        }
                    }
                    if weight > 0.0 {
                        any_valid = true;
                        let inv_w = inv_units / weight;
                        total += (cos_phasors[c_base + k] as f64) * (re * inv_w)
                            + (sin_phasors[c_base + k] as f64) * (im * inv_w);
                    }
                }
            }
        }
        total += (f32x4_extract_lane::<0>(acc_simd)
            + f32x4_extract_lane::<1>(acc_simd)
            + f32x4_extract_lane::<2>(acc_simd)
            + f32x4_extract_lane::<3>(acc_simd)) as f64;
        s_start
    };

    let w00d = (1.0 - fx) * (1.0 - fy);
    let w10d = fx * (1.0 - fy);
    let w01d = (1.0 - fx) * fy;
    let w11d = fx * fy;
    for c in scalar_start..constituent_count {
        let off = c * stride;
        let mut re = 0.0f64;
        let mut im = 0.0f64;
        let mut weight = 0.0f64;
        for &(bo, wv) in &[
            (base0, w00d),
            (base0 + 2, w10d),
            (base1, w01d),
            (base1 + 2, w11d),
        ] {
            if grid[off + bo] != TCG1_NO_DATA {
                re += wv * (grid[off + bo] as f64);
                im += wv * (grid[off + bo + 1] as f64);
                weight += wv;
            }
        }
        if weight > 0.0 {
            any_valid = true;
            let inv_w = inv_units / weight;
            total += (cos_phasors[c] as f64) * (re * inv_w) + (sin_phasors[c] as f64) * (im * inv_w);
        }
    }

    if any_valid { Some(total) } else { None }
}

#[inline]
fn pack_spatial_key(level: u32, gx: u32, y: u32) -> u64 {
    ((level as u64) << 36) | ((gx as u64) << 18) | (y as u64)
}

#[inline]
fn lerp_f64(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

/// Reconciles fine-leaf corner tides onto coarse neighbors in O(N) time using
/// a spatial quadtree hash map over `(level, globalX, y)` processed from
/// coarsest to finest level.
fn reconcile_coarse_edges_on(
    leaves: &[(u32, u32, u32, u32)],
    corners: &mut [[f64; 4]],
) {
    let n = leaves.len();
    if n <= 1 {
        return;
    }

    // Counting sort by level (0..=15) for deterministic O(N) coarse-to-fine order.
    let mut counts = [0usize; 17];
    for &( _, lvl, _, _) in leaves {
        let l = (lvl as usize).min(16);
        counts[l] += 1;
    }
    let mut offsets = [0usize; 17];
    let mut running = 0usize;
    for l in 0..17 {
        offsets[l] = running;
        running += counts[l];
    }
    let mut order = vec![0usize; n];
    for (idx, &( _, lvl, _, _)) in leaves.iter().enumerate() {
        let l = (lvl as usize).min(16);
        order[offsets[l]] = idx;
        offsets[l] += 1;
    }

    let mut table: HashMap<u64, usize> = HashMap::with_capacity(n * 2);
    for (idx, &(root, lvl, x, y)) in leaves.iter().enumerate() {
        let dim = 1u32 << lvl;
        let gx = root * dim + x;
        table.insert(pack_spatial_key(lvl, gx, y), idx);
    }

    for &fi in &order {
        let (f_root, f_lvl, f_x, f_y) = leaves[fi];
        if f_lvl == 0 {
            continue;
        }
        let dim = 1u32 << f_lvl;
        let two_dim = dim << 1;
        let gx = f_root * dim + f_x;

        for c_lvl in 0..f_lvl {
            let shift = f_lvl - c_lvl;
            let span = 1u32 << shift;
            let mask = span - 1;
            let inv_span = 1.0 / (span as f64);

            // West edge: f.west touches c.east when gx is aligned to coarse boundary.
            if (gx & mask) == 0 {
                let west_gx = if gx == 0 { two_dim - 1 } else { gx - 1 };
                if let Some(&ci) = table.get(&pack_spatial_key(c_lvl, west_gx >> shift, f_y >> shift))
                {
                    let c = corners[ci];
                    let ly = (f_y & mask) as f64;
                    corners[fi][0] = lerp_f64(c[1], c[3], ly * inv_span);
                    corners[fi][2] = lerp_f64(c[1], c[3], (ly + 1.0) * inv_span);
                }
            }

            // East edge: f.east touches c.west when (gx + 1) is aligned to coarse boundary.
            if ((gx + 1) & mask) == 0 {
                let east_gx = if gx + 1 == two_dim { 0 } else { gx + 1 };
                if let Some(&ci) = table.get(&pack_spatial_key(c_lvl, east_gx >> shift, f_y >> shift))
                {
                    let c = corners[ci];
                    let ly = (f_y & mask) as f64;
                    corners[fi][1] = lerp_f64(c[0], c[2], ly * inv_span);
                    corners[fi][3] = lerp_f64(c[0], c[2], (ly + 1.0) * inv_span);
                }
            }

            // South edge: f.south touches c.north when f_y > 0 and aligned to coarse boundary.
            if f_y > 0 && (f_y & mask) == 0 {
                if let Some(&ci) =
                    table.get(&pack_spatial_key(c_lvl, gx >> shift, (f_y - 1) >> shift))
                {
                    let c = corners[ci];
                    let lx = (gx & mask) as f64;
                    corners[fi][0] = lerp_f64(c[2], c[3], lx * inv_span);
                    corners[fi][1] = lerp_f64(c[2], c[3], (lx + 1.0) * inv_span);
                }
            }

            // North edge: f.north touches c.south when (f_y + 1) < dim and aligned to coarse boundary.
            if f_y + 1 < dim && ((f_y + 1) & mask) == 0 {
                if let Some(&ci) =
                    table.get(&pack_spatial_key(c_lvl, gx >> shift, (f_y + 1) >> shift))
                {
                    let c = corners[ci];
                    let lx = (gx & mask) as f64;
                    corners[fi][2] = lerp_f64(c[0], c[1], lx * inv_span);
                    corners[fi][3] = lerp_f64(c[0], c[1], (lx + 1.0) * inv_span);
                }
            }
        }
    }
}

/// Batch WGS84 horizon + camera-relative `f32x4` SIMD 6-plane frustum culling
/// for candidate `(rootIndex, level, x, y)` ocean quadtree nodes.
#[wasm_bindgen]
pub fn ocean_cdlod_cull_candidates(
    candidates_ptr: *const u32,
    count: usize,
    cam_x: f64,
    cam_y: f64,
    cam_z: f64,
    cam_lon_rad: f64,
    cam_lat_rad: f64,
    planes_rte_ptr: *const f32,
    plane_count: usize,
    out_min_dist_ptr: *mut f64,
    out_vis_ptr: *mut u8,
) -> usize {
    if count == 0 || candidates_ptr.is_null() || out_min_dist_ptr.is_null() || out_vis_ptr.is_null()
    {
        return 0;
    }

    let cands = unsafe { core::slice::from_raw_parts(candidates_ptr, count * 4) };
    let out_min_dist = unsafe { core::slice::from_raw_parts_mut(out_min_dist_ptr, count) };
    let out_vis = unsafe { core::slice::from_raw_parts_mut(out_vis_ptr, count) };
    let num_planes = if planes_rte_ptr.is_null() {
        0
    } else {
        plane_count.min(6)
    };
    let planes = if num_planes > 0 {
        unsafe { core::slice::from_raw_parts(planes_rte_ptr, num_planes * 4) }
    } else {
        &[][..]
    };

    let mut cx_rte = vec![0.0f32; count];
    let mut cy_rte = vec![0.0f32; count];
    let mut cz_rte = vec![0.0f32; count];
    let mut radii = vec![0.0f32; count];

    for i in 0..count {
        let root_index = cands[i * 4];
        let level = cands[i * 4 + 1].min(15);
        let x = cands[i * 4 + 2];
        let y = cands[i * 4 + 3];

        let inv_dim = 1.0 / ((1u32 << level) as f64);
        let root_west = if root_index == 0 {
            -core::f64::consts::PI
        } else {
            0.0
        };
        let span_lon = core::f64::consts::PI * inv_dim;
        let span_lat = core::f64::consts::PI * inv_dim;
        let west = root_west + (x as f64) * span_lon;
        let east = west + span_lon;
        let south = -HALF_PI + (y as f64) * span_lat;
        let north = south + span_lat;

        let clamped_lon = clamp_longitude_to_interval(cam_lon_rad, west, east);
        let clamped_lat = cam_lat_rad.clamp(south, north);
        let (clx, cly, clz) = wgs84_geodetic_to_cartesian(clamped_lon, clamped_lat);
        let dcx = cam_x - clx;
        let dcy = cam_y - cly;
        let dcz = cam_z - clz;
        out_min_dist[i] = (dcx * dcx + dcy * dcy + dcz * dcz).sqrt();

        let center_lon = 0.5 * (west + east);
        let center_lat = 0.5 * (south + north);
        let (bcx, bcy, bcz) = wgs84_geodetic_to_cartesian(center_lon, center_lat);

        let (cnx, cny, cnz) = wgs84_surface_normal(clamped_lon, clamped_lat);
        let mut max_horizon_dot = dcx * cnx + dcy * cny + dcz * cnz;
        let mut max_corner_dist_sq = 0.0f64;

        let sample_lons = [west, east, west, east, center_lon];
        let sample_lats = [south, south, north, north, center_lat];
        for s in 0..5 {
            let (sx, sy, sz) = wgs84_geodetic_to_cartesian(sample_lons[s], sample_lats[s]);
            let dx = sx - bcx;
            let dy = sy - bcy;
            let dz = sz - bcz;
            let d_sq = dx * dx + dy * dy + dz * dz;
            if d_sq > max_corner_dist_sq {
                max_corner_dist_sq = d_sq;
            }
            let (snx, sny, snz) = wgs84_surface_normal(sample_lons[s], sample_lats[s]);
            let h_dot = (cam_x - sx) * snx + (cam_y - sy) * sny + (cam_z - sz) * snz;
            if h_dot > max_horizon_dot {
                max_horizon_dot = h_dot;
            }
        }

        let bounding_radius = max_corner_dist_sq.sqrt() + 60.0;
        let chord_sagitta_pad =
            WGS84_SEMI_MAJOR_A * (1.0 - (span_lon * 0.5).min(HALF_PI).cos()) + 80.0;
        out_vis[i] = if max_horizon_dot >= -chord_sagitta_pad {
            1
        } else {
            0
        };

        cx_rte[i] = (bcx - cam_x) as f32;
        cy_rte[i] = (bcy - cam_y) as f32;
        cz_rte[i] = (bcz - cam_z) as f32;
        radii[i] = bounding_radius as f32;
    }

    if num_planes > 0 {
        #[cfg(not(target_arch = "wasm32"))]
        let scalar_start = 0usize;
        #[cfg(target_arch = "wasm32")]
        let scalar_start = {
            let chunks = count / 4;
            for ch in 0..chunks {
                let base = ch * 4;
                let vx = unsafe { v128_load(cx_rte.as_ptr().add(base) as *const v128) };
                let vy = unsafe { v128_load(cy_rte.as_ptr().add(base) as *const v128) };
                let vz = unsafe { v128_load(cz_rte.as_ptr().add(base) as *const v128) };
                let vr = unsafe { v128_load(radii.as_ptr().add(base) as *const v128) };
                let neg_vr = f32x4_neg(vr);
                let mut outside = i32x4_splat(0);

                for p in 0..num_planes {
                    let po = p * 4;
                    let nx = f32x4_splat(planes[po]);
                    let ny = f32x4_splat(planes[po + 1]);
                    let nz = f32x4_splat(planes[po + 2]);
                    let pd = f32x4_splat(planes[po + 3]);
                    let dist = f32x4_relaxed_madd(
                        nx,
                        vx,
                        f32x4_relaxed_madd(ny, vy, f32x4_relaxed_madd(nz, vz, pd)),
                    );
                    outside = v128_or(outside, f32x4_lt(dist, neg_vr));
                }

                let mask = i32x4_bitmask(outside);
                for lane in 0..4 {
                    if (mask & (1 << lane)) != 0 {
                        out_vis[base + lane] = 0;
                    }
                }
            }
            chunks * 4
        };

        for i in scalar_start..count {
            if out_vis[i] == 0 {
                continue;
            }
            let neg_r = -radii[i];
            for p in 0..num_planes {
                let po = p * 4;
                let dist = planes[po] * cx_rte[i]
                    + planes[po + 1] * cy_rte[i]
                    + planes[po + 2] * cz_rte[i]
                    + planes[po + 3];
                if dist < neg_r {
                    out_vis[i] = 0;
                    break;
                }
            }
        }
    }

    out_vis.iter().filter(|&&v| v != 0).count()
}

/// Builds active ocean CDLOD leaf anchors, evaluates 4-corner harmonic (`TCG1`
/// + frame-once phasors) or degree-2 equilibrium tides, reconciles coarse-edge
/// T-junctions in `O(N)` time, and packs the `CDLOD_MAX_GPU_NODES * 20` `f32`
/// GPU instance buffer.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn ocean_cdlod_build_and_pack_leaves(
    leaves_ptr: *const u32,
    count: usize,
    cam_x: f64,
    cam_y: f64,
    cam_z: f64,
    cam_lon_rad: f64,
    cam_lat_rad: f64,
    split_scale: f64,
    tide_mode: u32,
    datum_shift: f64,
    tide_exag: f64,
    grid_i16_ptr: *const i16,
    grid_meta_ptr: *const f64,
    constituent_count: usize,
    phasors_ptr: *const f32,
    ephemeris_ptr: *const f64,
    in_corner_tides_ptr: *const f64,
    out_leaf_meta_ptr: *mut f64,
    out_morton_ptr: *mut u32,
    out_gpu_ptr: *mut f32,
) -> usize {
    let clamped_count = count.min(CDLOD_MAX_GPU_NODES);
    if out_gpu_ptr.is_null() {
        return 0;
    }
    let gpu = unsafe {
        core::slice::from_raw_parts_mut(out_gpu_ptr, CDLOD_MAX_GPU_NODES * CDLOD_NODE_STRIDE_FLOATS)
    };
    gpu.fill(0.0);

    if clamped_count == 0
        || leaves_ptr.is_null()
        || out_leaf_meta_ptr.is_null()
        || out_morton_ptr.is_null()
    {
        return 0;
    }

    let raw_leaves = unsafe { core::slice::from_raw_parts(leaves_ptr, clamped_count * 4) };
    let out_meta = unsafe { core::slice::from_raw_parts_mut(out_leaf_meta_ptr, clamped_count * 22) };
    let out_morton = unsafe { core::slice::from_raw_parts_mut(out_morton_ptr, clamped_count) };

    let ephem: &[f64] = if !ephemeris_ptr.is_null() {
        unsafe { core::slice::from_raw_parts(ephemeris_ptr, 6) }
    } else {
        &[][..]
    };
    let perm_coeff = permanent_tide_coefficient();

    let (grid_slice, nx, ny, west_deg, north_deg, inv_step, inv_units, cos_phasors, sin_phasors) =
        if tide_mode == 1
            && !grid_i16_ptr.is_null()
            && !grid_meta_ptr.is_null()
            && !phasors_ptr.is_null()
            && constituent_count > 0
        {
            let gm = unsafe { core::slice::from_raw_parts(grid_meta_ptr, 6) };
            let g_nx = gm[0] as usize;
            let g_ny = gm[1] as usize;
            let g_len = g_nx * g_ny * 2 * constituent_count;
            let padded_c = (constituent_count + 3) & !3;
            let gs = unsafe { core::slice::from_raw_parts(grid_i16_ptr, g_len) };
            let ph = unsafe { core::slice::from_raw_parts(phasors_ptr, padded_c * 2) };
            (
                gs,
                g_nx,
                g_ny,
                gm[2],
                gm[3],
                1.0 / gm[4].max(1.0e-12),
                1.0 / gm[5].max(1.0e-12),
                &ph[0..padded_c],
                &ph[padded_c..padded_c * 2],
            )
        } else {
            (&[][..], 0, 0, 0.0, 0.0, 1.0, 1.0, &[][..], &[][..])
        };

    let custom_corners: &[f64] = if tide_mode == 3 && !in_corner_tides_ptr.is_null() {
        unsafe { core::slice::from_raw_parts(in_corner_tides_ptr, clamped_count * 4) }
    } else {
        &[][..]
    };

    let eval_corner = |lon_rad: f64, lat_rad: f64| -> f64 {
        match tide_mode {
            0 => datum_shift,
            1 => {
                if let Some(hm) = sample_tcg1_phasors_simd(
                    lon_rad * DEG_PER_RAD,
                    lat_rad * DEG_PER_RAD,
                    grid_slice,
                    nx,
                    ny,
                    west_deg,
                    north_deg,
                    inv_step,
                    inv_units,
                    constituent_count,
                    cos_phasors,
                    sin_phasors,
                ) {
                    if hm.is_finite() {
                        return datum_shift + hm * tide_exag;
                    }
                }
                let (px, py, pz) = wgs84_geodetic_to_cartesian(lon_rad, lat_rad);
                let eq = evaluate_equilibrium_tide_ecef(px, py, pz, ephem, perm_coeff);
                datum_shift + if eq.is_finite() { eq * tide_exag } else { 0.0 }
            }
            2 => {
                let (px, py, pz) = wgs84_geodetic_to_cartesian(lon_rad, lat_rad);
                let eq = evaluate_equilibrium_tide_ecef(px, py, pz, ephem, perm_coeff);
                datum_shift + if eq.is_finite() { eq * tide_exag } else { 0.0 }
            }
            _ => datum_shift,
        }
    };

    let mut leaf_coords: Vec<(u32, u32, u32, u32)> = Vec::with_capacity(clamped_count);
    let mut corners: Vec<[f64; 4]> = Vec::with_capacity(clamped_count);

    for i in 0..clamped_count {
        let root_index = raw_leaves[i * 4];
        let level = raw_leaves[i * 4 + 1].min(15);
        let x = raw_leaves[i * 4 + 2];
        let y = raw_leaves[i * 4 + 3];
        leaf_coords.push((root_index, level, x, y));

        let inv_dim = 1.0 / ((1u32 << level) as f64);
        let root_west = if root_index == 0 {
            -core::f64::consts::PI
        } else {
            0.0
        };
        let span_lon = core::f64::consts::PI * inv_dim;
        let span_lat = core::f64::consts::PI * inv_dim;
        let west = root_west + (x as f64) * span_lon;
        let east = west + span_lon;
        let south = -HALF_PI + (y as f64) * span_lat;
        let north = south + span_lat;
        let center_lon = 0.5 * (west + east);
        let center_lat = 0.5 * (south + north);

        let (ax, ay, az) = wgs84_geodetic_to_cartesian(center_lon, center_lat);
        let morph_end = if level == 0 {
            1.0e12
        } else {
            level_split_range_meters(level, split_scale)
        };
        let morph_start = if level == 0 {
            0.9e12
        } else {
            morph_end * CDLOD_MORPH_START_RATIO
        };
        let rel_cam_lon = wrap_delta_longitude(center_lon - cam_lon_rad);
        let rel_cam_lat = center_lat - cam_lat_rad;

        out_morton[i] = morton_encode_2d(x, y);

        let c_tides = if tide_mode == 3 && custom_corners.len() >= (i + 1) * 4 {
            [
                custom_corners[i * 4],
                custom_corners[i * 4 + 1],
                custom_corners[i * 4 + 2],
                custom_corners[i * 4 + 3],
            ]
        } else {
            [
                eval_corner(west, south),
                eval_corner(east, south),
                eval_corner(west, north),
                eval_corner(east, north),
            ]
        };
        corners.push(c_tides);

        let mo = i * 22;
        out_meta[mo] = west;
        out_meta[mo + 1] = south;
        out_meta[mo + 2] = east;
        out_meta[mo + 3] = north;
        out_meta[mo + 4] = center_lon;
        out_meta[mo + 5] = center_lat;
        out_meta[mo + 6] = span_lon;
        out_meta[mo + 7] = span_lat;
        out_meta[mo + 8] = ax;
        out_meta[mo + 9] = ay;
        out_meta[mo + 10] = az;
        out_meta[mo + 11] = ax - cam_x;
        out_meta[mo + 12] = ay - cam_y;
        out_meta[mo + 13] = az - cam_z;
        out_meta[mo + 14] = morph_start;
        out_meta[mo + 15] = morph_end;
        out_meta[mo + 16] = rel_cam_lon;
        out_meta[mo + 17] = rel_cam_lat;
    }

    reconcile_coarse_edges_on(&leaf_coords, &mut corners);

    for i in 0..clamped_count {
        let mo = i * 22;
        let (_, level, _, _) = leaf_coords[i];
        let ax = out_meta[mo + 8];
        let ay = out_meta[mo + 9];
        let az = out_meta[mo + 10];
        let (hx, lx) = encode_cartesian_component(ax);
        let (hy, ly) = encode_cartesian_component(ay);
        let (hz, lz) = encode_cartesian_component(az);

        out_meta[mo + 18] = corners[i][0];
        out_meta[mo + 19] = corners[i][1];
        out_meta[mo + 20] = corners[i][2];
        out_meta[mo + 21] = corners[i][3];

        let b = i * CDLOD_NODE_STRIDE_FLOATS;
        gpu[b] = hx;
        gpu[b + 1] = hy;
        gpu[b + 2] = hz;
        gpu[b + 3] = level as f32;
        gpu[b + 4] = lx;
        gpu[b + 5] = ly;
        gpu[b + 6] = lz;
        gpu[b + 7] = 0.0;
        gpu[b + 8] = out_meta[mo + 4] as f32;
        gpu[b + 9] = out_meta[mo + 5] as f32;
        gpu[b + 10] = out_meta[mo + 6] as f32;
        gpu[b + 11] = out_meta[mo + 7] as f32;
        gpu[b + 12] = out_meta[mo + 14] as f32;
        gpu[b + 13] = out_meta[mo + 15] as f32;
        gpu[b + 14] = out_meta[mo + 16] as f32;
        gpu[b + 15] = out_meta[mo + 17] as f32;
        gpu[b + 16] = corners[i][0] as f32;
        gpu[b + 17] = corners[i][1] as f32;
        gpu[b + 18] = corners[i][2] as f32;
        gpu[b + 19] = corners[i][3] as f32;
    }

    clamped_count
}

/// Batch-sample TCG1 harmonic tide constituents across `point_count` `(lon, lat)`
/// positions using `sample_tcg1_phasors_simd`, writing heights (`f64::NAN` on invalid/nodata)
/// into `out_heights_ptr`. Returns the count of valid finite samples.
#[wasm_bindgen]
pub unsafe fn sample_tcg1_phasors_batch(
    lons_deg_ptr: *const f64,
    lats_deg_ptr: *const f64,
    point_count: u32,
    grid_ptr: *const i16,
    nx: u32,
    ny: u32,
    west_deg: f64,
    north_deg: f64,
    inv_step: f64,
    inv_units: f64,
    constituent_count: u32,
    cos_phasors_ptr: *const f32,
    sin_phasors_ptr: *const f32,
    out_heights_ptr: *mut f64,
) -> u32 {
    let n_pts = point_count as usize;
    let c_count = constituent_count as usize;
    let nx_u = nx as usize;
    let ny_u = ny as usize;
    if n_pts == 0 || c_count == 0 || nx_u < 2 || ny_u < 2 {
        return 0;
    }
    if lons_deg_ptr.is_null()
        || lats_deg_ptr.is_null()
        || grid_ptr.is_null()
        || cos_phasors_ptr.is_null()
        || sin_phasors_ptr.is_null()
        || out_heights_ptr.is_null()
    {
        return 0;
    }

    let lons = unsafe { core::slice::from_raw_parts(lons_deg_ptr, n_pts) };
    let lats = unsafe { core::slice::from_raw_parts(lats_deg_ptr, n_pts) };
    let grid = unsafe { core::slice::from_raw_parts(grid_ptr, nx_u * ny_u * 2 * c_count) };
    let cos_p = unsafe { core::slice::from_raw_parts(cos_phasors_ptr, c_count) };
    let sin_p = unsafe { core::slice::from_raw_parts(sin_phasors_ptr, c_count) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_heights_ptr, n_pts) };

    let mut valid_count = 0u32;
    for i in 0..n_pts {
        if let Some(h) = sample_tcg1_phasors_simd(
            lons[i],
            lats[i],
            grid,
            nx_u,
            ny_u,
            west_deg,
            north_deg,
            inv_step,
            inv_units,
            c_count,
            cos_p,
            sin_p,
        ) {
            out[i] = h;
            valid_count += 1;
        } else {
            out[i] = f64::NAN;
        }
    }

    valid_count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_morton_and_rte_split() {
        assert_eq!(morton_encode_2d(6, 0), 20);
        assert_eq!(morton_encode_2d(0, 6), 40);
        let val = 6378137.125f64;
        let (h, l) = encode_cartesian_component(val);
        assert!(((h as f64 + l as f64) - val).abs() < 1.0e-5);
        assert_eq!(h % 65536.0, 0.0);
    }

    #[test]
    fn test_on_tjunction_reconciliation_zero_crack() {
        // Root 0, coarse leaf (level=1, x=0, y=0) adjacent on east edge to fine leaf (level=2, x=2, y=0) and (level=2, x=2, y=1).
        let leaves = vec![(0, 1, 0, 0), (0, 2, 2, 0), (0, 2, 2, 1)];
        let mut corners = vec![
            [1.0, 2.0, 3.0, 4.0],     // coarse se=2.0, ne=4.0 -> midpoint = 3.0
            [9.9, 5.0, -7.7, 6.0],    // fine south half: west edge [sw, nw] must snap to [2.0, 3.0]
            [-4.4, 7.0, 8.8, 8.0],    // fine north half: west edge [sw, nw] must snap to [3.0, 4.0]
        ];
        reconcile_coarse_edges_on(&leaves, &mut corners);
        assert!((corners[1][0] - 2.0).abs() < 1.0e-12);
        assert!((corners[1][2] - 3.0).abs() < 1.0e-12);
        assert!((corners[2][0] - 3.0).abs() < 1.0e-12);
        assert!((corners[2][2] - 4.0).abs() < 1.0e-12);
    }

    #[test]
    fn test_sample_tcg1_phasors_batch() {
        // 2x2 grid, 1 constituent: amplitude_re = 1000, amplitude_im = 0 at all corners
        let grid = [1000i16, 0, 1000, 0, 1000, 0, 1000, 0];
        let lons = [0.5f64, 0.75];
        let lats = [0.5f64, 0.25];
        let cos_p = [1.0f32];
        let sin_p = [0.0f32];
        let mut out = [0.0f64; 2];
        let valid = unsafe {
            sample_tcg1_phasors_batch(
                lons.as_ptr(),
                lats.as_ptr(),
                2,
                grid.as_ptr(),
                2,
                2,
                0.0,
                1.0,
                1.0,
                0.001,
                1,
                cos_p.as_ptr(),
                sin_p.as_ptr(),
                out.as_mut_ptr(),
            )
        };
        assert_eq!(valid, 2);
        assert!((out[0] - 1.0).abs() < 1e-6);
        assert!((out[1] - 1.0).abs() < 1e-6);
    }
}
