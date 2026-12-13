//! SIMD-accelerated hydrography & bathymetry strip rasterization kernel:
//! active-edge scanline polygon fill, exact O(W*H) Felzenszwalb-Huttenlocher
//! 2D Euclidean Distance Transform, `f32x4` river capsule SDF, and `f32x4`
//! central-difference bathymetric slope + shallow-water hazard packing.

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

const TAU: f64 = core::f64::consts::PI * 2.0;
const R_M: f64 = 6378137.0;
const EDT_INF: i64 = 1_000_000_000;

#[inline]
fn js_round_nonneg(v: f64) -> f64 {
    (v + 0.5).floor()
}

#[inline]
fn u8_quant(v: f64) -> u8 {
    js_round_nonneg(v.clamp(0.0, 255.0)) as u8
}

#[inline]
fn wrap_tau(d: f64) -> f64 {
    d - (d / TAU + 0.5).floor() * TAU
}

/// Computes the exact 1D lower parabolic envelope squared distance transform
/// `out[p] = min_q ((p - q)^2 + f[q])` in O(N) time (Felzenszwalb & Huttenlocher, 2012).
fn edt_1d_sq(f: &[i64], n: usize, v: &mut [usize], z: &mut [f64], out: &mut [i64]) {
    if n == 0 {
        return;
    }
    let mut k = 0usize;
    v[0] = 0;
    z[0] = f64::NEG_INFINITY;
    z[1] = f64::INFINITY;

    for q in 1..n {
        let fq = f[q] + (q * q) as i64;
        loop {
            let r = v[k];
            let fr = f[r] + (r * r) as i64;
            let s = ((fq - fr) as f64) / ((2 * (q - r)) as f64);
            if s > z[k] {
                k += 1;
                v[k] = q;
                z[k] = s;
                z[k + 1] = f64::INFINITY;
                break;
            }
            if k == 0 {
                v[0] = q;
                z[0] = f64::NEG_INFINITY;
                z[1] = f64::INFINITY;
                break;
            }
            k -= 1;
        }
    }

    let mut cur = 0usize;
    for (p, slot) in out.iter_mut().enumerate().take(n) {
        let pf = p as f64;
        while z[cur + 1] < pf {
            cur += 1;
        }
        let dq = (p as i64) - (v[cur] as i64);
        *slot = dq * dq + f[v[cur]];
    }
}

/// Computes exact 2D squared Euclidean distances on a `width * height` grid
/// where cells with `target_mask[i] == true` have seed cost `0` and all other
/// cells have seed cost `EDT_INF`.
fn compute_edt_2d_sq(
    target_is_zero: impl Fn(usize) -> bool,
    width: usize,
    height: usize,
    out_sq: &mut [i64],
) {
    let max_dim = width.max(height);
    let mut f_line = vec![0i64; max_dim];
    let mut d_line = vec![0i64; max_dim];
    let mut v_hull = vec![0usize; max_dim + 1];
    let mut z_hull = vec![0.0f64; max_dim + 2];

    // Pass 1: 1D vertical EDT along every column x.
    for x in 0..width {
        for y in 0..height {
            let idx = y * width + x;
            f_line[y] = if target_is_zero(idx) { 0 } else { EDT_INF };
        }
        edt_1d_sq(&f_line[..height], height, &mut v_hull, &mut z_hull, &mut d_line[..height]);
        for y in 0..height {
            out_sq[y * width + x] = d_line[y];
        }
    }

    // Pass 2: 1D horizontal EDT along every row y.
    for y in 0..height {
        let row_off = y * width;
        f_line[..width].copy_from_slice(&out_sq[row_off..row_off + width]);
        edt_1d_sq(&f_line[..width], width, &mut v_hull, &mut z_hull, &mut d_line[..width]);
        out_sq[row_off..row_off + width].copy_from_slice(&d_line[..width]);
    }
}

fn apply_exact_edt_sdf(cov: &[f32], width: usize, height: usize, rad: u32, out_r_stride: usize, out_buf: &mut [u8]) {
    let n_px = width * height;
    if rad == 0 || width <= 1 || height <= 1 {
        for i in 0..n_px {
            out_buf[i * out_r_stride] = u8_quant((cov[i] as f64) * 255.0);
        }
        return;
    }

    let mut has_water = false;
    let mut has_land = false;
    for &v in cov.iter().take(n_px) {
        if v >= 0.5 {
            has_water = true;
        } else {
            has_land = true;
        }
        if has_water && has_land {
            break;
        }
    }

    if !has_water || !has_land {
        for i in 0..n_px {
            out_buf[i * out_r_stride] = u8_quant((cov[i] as f64) * 255.0);
        }
        return;
    }

    let mut dist_to_land_sq = vec![EDT_INF; n_px];
    let mut dist_to_water_sq = vec![EDT_INF; n_px];
    compute_edt_2d_sq(|idx| cov[idx] < 0.5, width, height, &mut dist_to_land_sq);
    compute_edt_2d_sq(|idx| cov[idx] >= 0.5, width, height, &mut dist_to_water_sq);

    let rad_f = rad as f64;
    let rad_sq = (rad as i64) * (rad as i64);

    for i in 0..n_px {
        let v = cov[i] as f64;
        if v == 0.0 || v == 1.0 {
            let best_sq = if v >= 0.5 {
                dist_to_land_sq[i]
            } else {
                dist_to_water_sq[i]
            };
            if best_sq > rad_sq {
                out_buf[i * out_r_stride] = u8_quant(v * 255.0);
            } else {
                let d = (best_sq as f64).sqrt();
                let sign = if v >= 0.5 { 0.5 } else { -0.5 };
                let encoded = 0.5 + sign * ((d - 0.5) / rad_f);
                out_buf[i * out_r_stride] = u8_quant(encoded * 255.0);
            }
        } else {
            out_buf[i * out_r_stride] = u8_quant(v * 255.0);
        }
    }
}

/// Standalone exact O(W*H) Felzenszwalb-Huttenlocher 2D Euclidean Distance
/// Transform signed distance field (`radius_texels` clamped to `0..=16`).
#[wasm_bindgen]
pub fn edt_2d_sdf(
    cov_ptr: *const f32,
    width: usize,
    height: usize,
    radius_texels: u32,
    out_sdf_u8_ptr: *mut u8,
) -> u32 {
    if width == 0 || height == 0 || cov_ptr.is_null() || out_sdf_u8_ptr.is_null() {
        return 0;
    }
    let n_px = width * height;
    let cov = unsafe { core::slice::from_raw_parts(cov_ptr, n_px) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_sdf_u8_ptr, n_px) };
    let rad = radius_texels.min(16);
    apply_exact_edt_sdf(cov, width, height, rad, 1, out);
    1
}

fn rasterize_polygon_active_edges(
    coords: &[f64],
    rings: &[u32],
    west: f64,
    south: f64,
    d_lon: f64,
    d_lat: f64,
    ref_lon: f64,
    width: usize,
    height: usize,
    col_lons: &[f64],
    lons_monotonic: bool,
    code: u8,
    opt: u8,
    invert: bool,
    cov: &mut [f32],
    hydro: &mut [u8],
) {
    if coords.len() < 6 || width == 0 || height == 0 {
        return;
    }

    // Collect non-horizontal unwrapped edges across all rings (even-odd rule).
    let mut edges: Vec<(f64, f64, f64, f64, f64, f64)> = Vec::new();
    let mut push_ring = |pair_off: usize, pair_count: usize| {
        if pair_count < 3 || (pair_off + pair_count) * 2 > coords.len() {
            return;
        }
        let mut j = pair_count - 1;
        for i in 0..pair_count {
            let xi = ref_lon + wrap_tau(coords[(pair_off + i) * 2] - ref_lon);
            let yi = coords[(pair_off + i) * 2 + 1];
            let xj = ref_lon + wrap_tau(coords[(pair_off + j) * 2] - ref_lon);
            let yj = coords[(pair_off + j) * 2 + 1];
            if yi != yj {
                let ymin = yi.min(yj);
                let ymax = yi.max(yj);
                edges.push((ymin, ymax, xi, yi, xj, yj));
            }
            j = i;
        }
    };

    if !rings.is_empty() {
        let mut off = 0usize;
        for &rc in rings {
            let rn = rc as usize;
            if rn >= 3 {
                push_ring(off, rn);
            }
            off += rn;
        }
    } else {
        push_ring(0, coords.len() / 2);
    }

    if edges.is_empty() {
        return;
    }

    let h_f = height as f64;
    let mut buckets: Vec<Vec<usize>> = vec![Vec::new(); height];
    let mut fallback_all_rows: Vec<usize> = Vec::new();

    if d_lat > 1.0e-15 {
        let inv_d_lat = h_f / d_lat;
        for (ei, &(ymin, ymax, _, _, _, _)) in edges.iter().enumerate() {
            let r_start_f = ((ymin - south) * inv_d_lat - 0.5).floor();
            let r_end_f = ((ymax - south) * inv_d_lat + 0.5).ceil();
            let r_start = (r_start_f as isize).max(0) as usize;
            let r_end = (r_end_f as isize).max(0) as usize;
            if r_start < height && r_end > 0 {
                buckets[r_start].push(ei);
            }
        }
    } else {
        for ei in 0..edges.len() {
            fallback_all_rows.push(ei);
        }
    }

    let _ = west;
    let _ = d_lon;
    let mut active: Vec<usize> = fallback_all_rows;
    let mut x_ints: Vec<f64> = Vec::with_capacity(16);

    for y in 0..height {
        if d_lat > 1.0e-15 {
            for &ei in &buckets[y] {
                active.push(ei);
            }
        }
        let lat = south + (((y as f64) + 0.5) / h_f) * d_lat;

        x_ints.clear();
        let mut keep = 0usize;
        for idx in 0..active.len() {
            let ei = active[idx];
            let (ymin, ymax, xi, yi, xj, yj) = edges[ei];
            if d_lat > 1.0e-15 && ymax <= lat {
                continue;
            }
            active[keep] = ei;
            keep += 1;
            if (yi > lat) != (yj > lat) && ymin <= lat && lat < ymax {
                let x_cross = ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
                x_ints.push(x_cross);
            }
        }
        active.truncate(keep);

        if x_ints.is_empty() {
            continue;
        }
        x_ints.sort_by(|a, b| a.partial_cmp(b).unwrap_or(core::cmp::Ordering::Equal));

        let row_off = y * width;
        let mut cursor = 0usize;
        for x in 0..width {
            let lon = col_lons[x];
            if !lons_monotonic {
                cursor = x_ints.partition_point(|&xc| xc <= lon);
            } else {
                while cursor < x_ints.len() && x_ints[cursor] <= lon {
                    cursor += 1;
                }
            }
            let crossings_right = x_ints.len() - cursor;
            if (crossings_right & 1) == 1 {
                let px_idx = row_off + x;
                cov[px_idx] = if invert { 0.0 } else { 1.0 };
                hydro[px_idx * 4 + 1] = if invert { 0 } else { code };
                hydro[px_idx * 4 + 3] = if invert { 0 } else { opt };
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn rasterize_river_segments(
    coords: &[f64],
    width_meters: f64,
    code: u8,
    opt: u8,
    south: f64,
    d_lat: f64,
    ref_lon: f64,
    lat_m: f64,
    width: usize,
    height: usize,
    col_lons: &[f64],
    hydro: &mut [u8],
) {
    let n_pts = coords.len() / 2;
    if n_pts < 2 || width == 0 || height == 0 {
        return;
    }
    let hw = (width_meters * 0.5).max(2.0);
    let fth = (hw * 0.6).max(lat_m * 1.25);
    let reach = hw + fth;
    let h_f = height as f64;
    let inv_lat = (1.0 / d_lat.max(1.0e-12)) * h_f;

    let mut col_px = vec![0.0f32; width];

    for s in 0..(n_pts - 1) {
        let x0 = ref_lon + wrap_tau(coords[s * 2] - ref_lon);
        let y0 = coords[s * 2 + 1];
        let x1 = ref_lon + wrap_tau(coords[s * 2 + 2] - ref_lon);
        let y1 = coords[s * 2 + 3];
        let cos_l = (0.5 * (y0 + y1)).cos().max(0.05);
        let dx = (x1 - x0) * cos_l * R_M;
        let dy = (y1 - y0) * R_M;
        let l_sq = dx * dx + dy * dy;
        let tan_b = u8_quant((dy.atan2(dx) / TAU + 0.5) * 255.0);
        let pad = reach / R_M;

        let r0 = (((y0.min(y1) - pad - south) * inv_lat).floor() as isize)
            .clamp(0, (height as isize) - 1) as usize;
        let r1 = (((y0.max(y1) + pad - south) * inv_lat).ceil() as isize)
            .clamp(0, (height as isize) - 1) as usize;

        let cos_r = cos_l * R_M;
        for x in 0..width {
            col_px[x] = ((col_lons[x] - x0) * cos_r) as f32;
        }

        let dx_f = dx as f32;
        let dy_f = dy as f32;
        let l_sq_f = l_sq as f32;
        let reach_f = reach as f32;
        let hw_f = hw as f32;
        let inv_fth_f = (1.0 / fth) as f32;

        for y in r0..=r1 {
            let py_f = ((south + (((y as f64) + 0.5) / h_f) * d_lat - y0) * R_M) as f32;
            let row_off = y * width;

            #[cfg(not(target_arch = "wasm32"))]
            let scalar_start = 0usize;
            #[cfg(target_arch = "wasm32")]
            let scalar_start = {
                let chunks = width / 4;
                let s_start = chunks * 4;
                let vdx = f32x4_splat(dx_f);
                let vdy = f32x4_splat(dy_f);
                let vpy = f32x4_splat(py_f);
                let vzero = f32x4_splat(0.0);
                let vone = f32x4_splat(1.0);
                let vreach = f32x4_splat(reach_f);
                let vinv_l_sq = if l_sq > 1.0e-6 {
                    f32x4_splat(1.0 / l_sq_f)
                } else {
                    vzero
                };

                for ch in 0..chunks {
                    let xb = ch * 4;
                    let vpx = unsafe { v128_load(col_px.as_ptr().add(xb) as *const v128) };
                    let vt = if l_sq > 1.0e-6 {
                        let dot = f32x4_relaxed_madd(vpx, vdx, f32x4_mul(vpy, vdy));
                        f32x4_min(f32x4_max(f32x4_mul(dot, vinv_l_sq), vzero), vone)
                    } else {
                        vzero
                    };
                    let rx = f32x4_relaxed_nmadd(vt, vdx, vpx);
                    let ry = f32x4_relaxed_nmadd(vt, vdy, vpy);
                    let dist = f32x4_sqrt(f32x4_relaxed_madd(rx, rx, f32x4_mul(ry, ry)));
                    let mask = i32x4_bitmask(f32x4_le(dist, vreach));
                    if mask != 0 {
                        let dists = [
                            f32x4_extract_lane::<0>(dist),
                            f32x4_extract_lane::<1>(dist),
                            f32x4_extract_lane::<2>(dist),
                            f32x4_extract_lane::<3>(dist),
                        ];
                        for lane in 0..4 {
                            if (mask & (1 << lane)) != 0 {
                                let d = dists[lane];
                                let frac = if d <= hw_f {
                                    1.0
                                } else {
                                    1.0 - (d - hw_f) * inv_fth_f
                                };
                                let cb = u8_quant((frac as f64) * 255.0);
                                let o = (row_off + xb + lane) * 4;
                                if cb > hydro[o] {
                                    hydro[o] = cb;
                                    hydro[o + 1] = code;
                                    hydro[o + 2] = tan_b;
                                    hydro[o + 3] = opt;
                                }
                            }
                        }
                    }
                }
                s_start
            };

            for x in scalar_start..width {
                let px_f = col_px[x];
                let t = if l_sq > 1.0e-6 {
                    ((px_f * dx_f + py_f * dy_f) / l_sq_f).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let rx = px_f - t * dx_f;
                let ry = py_f - t * dy_f;
                let d = (rx * rx + ry * ry).sqrt();
                if d <= reach_f {
                    let frac = if d <= hw_f {
                        1.0
                    } else {
                        1.0 - (d - hw_f) * inv_fth_f
                    };
                    let cb = u8_quant((frac as f64) * 255.0);
                    let o = (row_off + x) * 4;
                    if cb > hydro[o] {
                        hydro[o] = cb;
                        hydro[o + 1] = code;
                        hydro[o + 2] = tan_b;
                        hydro[o + 3] = opt;
                    }
                }
            }
        }
    }
}

/// Standalone `f32x4` SIMD central-difference bathymetric slope and shallow
/// hazard RGBA8 packer matching `Core/rasterizeWaterMaskTileKernel.ts`.
#[wasm_bindgen]
pub fn bathymetry_central_diff_slope(
    depths_ptr: *const f32,
    width: usize,
    height: usize,
    sx_m: f32,
    lat_m: f32,
    out_bathy_ptr: *mut u8,
) -> u32 {
    if width == 0 || height == 0 || depths_ptr.is_null() || out_bathy_ptr.is_null() {
        return 0;
    }
    let n_px = width * height;
    let depths = unsafe { core::slice::from_raw_parts(depths_ptr, n_px) };
    let bathy = unsafe { core::slice::from_raw_parts_mut(out_bathy_ptr, n_px * 4) };
    pack_bathymetry_slope_impl(depths, width, height, sx_m.max(1.0), lat_m.max(1.0), bathy);
    1
}

fn pack_bathymetry_slope_impl(
    depths: &[f32],
    width: usize,
    height: usize,
    sx_m: f32,
    lat_m: f32,
    bathy: &mut [u8],
) {
    let encode_scalar = |x: usize, y: usize, yp: usize, yn: usize, denom_y: f32, out: &mut [u8]| {
        let xp = x.saturating_sub(1);
        let xn = (x + 1).min(width - 1);
        let idx = y * width + x;
        let d = depths[idx];
        let q = js_round_nonneg((d as f64) * 5.0).clamp(0.0, 65535.0) as u32;
        let denom_x = sx_m.max(((xn - xp) as f32) * sx_m);
        let gx = (depths[y * width + xn] - depths[y * width + xp]) / denom_x;
        let gy = (depths[yn * width + x] - depths[yp * width + x]) / denom_y;
        let slp = (gx * gx + gy * gy).sqrt().min(1.0);
        let haz = if d > 0.05 && d < 15.0 {
            u8_quant(((1.0 - (d as f64) / 15.0) * 0.8 + (slp as f64) * 0.35) * 255.0)
        } else {
            0
        };
        let o = idx * 4;
        out[o] = ((q >> 8) & 255) as u8;
        out[o + 1] = (q & 255) as u8;
        out[o + 2] = u8_quant((slp as f64) * 255.0);
        out[o + 3] = haz;
    };

    for y in 0..height {
        let yp = y.saturating_sub(1);
        let yn = (y + 1).min(height - 1);
        let denom_y = lat_m.max(((yn - yp) as f32) * lat_m);

        let mut x = 0usize;
        #[cfg(target_arch = "wasm32")]
        {
            if width >= 6 {
                encode_scalar(0, y, yp, yn, denom_y, bathy);
                let inv_2sx = f32x4_splat(1.0 / (2.0 * sx_m));
                let inv_dy = f32x4_splat(1.0 / denom_y);
                let vone = f32x4_splat(1.0);
                x = 1usize;
                while x + 4 < width {
                    let row = y * width;
                    let vr = unsafe { v128_load(depths.as_ptr().add(row + x + 1) as *const v128) };
                    let vl = unsafe { v128_load(depths.as_ptr().add(row + x - 1) as *const v128) };
                    let vd =
                        unsafe { v128_load(depths.as_ptr().add(yn * width + x) as *const v128) };
                    let vu =
                        unsafe { v128_load(depths.as_ptr().add(yp * width + x) as *const v128) };
                    let gx = f32x4_mul(f32x4_sub(vr, vl), inv_2sx);
                    let gy = f32x4_mul(f32x4_sub(vd, vu), inv_dy);
                    let slp =
                        f32x4_min(vone, f32x4_sqrt(f32x4_relaxed_madd(gx, gx, f32x4_mul(gy, gy))));
                    let slopes = [
                        f32x4_extract_lane::<0>(slp),
                        f32x4_extract_lane::<1>(slp),
                        f32x4_extract_lane::<2>(slp),
                        f32x4_extract_lane::<3>(slp),
                    ];
                    for lane in 0..4 {
                        let idx = row + x + lane;
                        let d = depths[idx];
                        let q = js_round_nonneg((d as f64) * 5.0).clamp(0.0, 65535.0) as u32;
                        let s = slopes[lane];
                        let haz = if d > 0.05 && d < 15.0 {
                            u8_quant(((1.0 - (d as f64) / 15.0) * 0.8 + (s as f64) * 0.35) * 255.0)
                        } else {
                            0
                        };
                        let o = idx * 4;
                        bathy[o] = ((q >> 8) & 255) as u8;
                        bathy[o + 1] = (q & 255) as u8;
                        bathy[o + 2] = u8_quant((s as f64) * 255.0);
                        bathy[o + 3] = haz;
                    }
                    x += 4;
                }
            }
        }

        while x < width {
            encode_scalar(x, y, yp, yn, denom_y, bathy);
            x += 1;
        }
    }
}

/// Full hydrography & bathymetry tile strip rasterization kernel matching
/// `Core/rasterizeWaterMaskTileKernel.ts`.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn rasterize_water_mask_tile(
    params_f64_ptr: *const f64,
    params_u32_ptr: *const u32,
    base_bytes_ptr: *const u8,
    poly_meta_ptr: *const u32,
    poly_rings_ptr: *const u32,
    poly_rings_total: usize,
    poly_coords_ptr: *const f64,
    poly_coords_total: usize,
    river_meta_ptr: *const f64,
    river_coords_ptr: *const f64,
    river_coords_total: usize,
    bathy_depths_ptr: *const f32,
    out_hydro_ptr: *mut u8,
    out_bathy_ptr: *mut u8,
) -> u32 {
    if params_f64_ptr.is_null()
        || params_u32_ptr.is_null()
        || out_hydro_ptr.is_null()
        || out_bathy_ptr.is_null()
    {
        return 0;
    }

    let pf = unsafe { core::slice::from_raw_parts(params_f64_ptr, 6) };
    let pu = unsafe { core::slice::from_raw_parts(params_u32_ptr, 10) };

    let w = (pu[0] as usize).max(1);
    let h = (pu[1] as usize).max(1);
    let ocean = if pu[2] != 0 { 1.0f32 } else { 0.0f32 };
    let def_code_in = pu[3] as u8;
    let sdf_rad = pu[4].min(6);
    let flags = pu[5];
    let poly_count = pu[6] as usize;
    let river_count = pu[7] as usize;
    let bw = pu[8] as usize;
    let bh = pu[9] as usize;

    let west = pf[0];
    let south = pf[1];
    let east = pf[2];
    let north = pf[3];
    let def_opt_class = pf[4];
    let fb_depth = pf[5].max(0.0);

    let d_lon = if east >= west {
        east - west
    } else {
        east + TAU - west
    };
    let d_lat = north - south;
    let ref_lon = west + d_lon * 0.5;
    let n_px = w * h;

    let hydro = unsafe { core::slice::from_raw_parts_mut(out_hydro_ptr, n_px * 4) };
    let bathy = unsafe { core::slice::from_raw_parts_mut(out_bathy_ptr, n_px * 4) };
    let mut cov = vec![0.0f32; n_px];

    let def_code = if ocean > 0.0 { def_code_in } else { 0 };
    let def_opt = if ocean > 0.0 {
        u8_quant(def_opt_class * 255.0)
    } else {
        0
    };

    let has_rgba = (flags & 1) != 0 && !base_bytes_ptr.is_null();
    let has_mask = !has_rgba && (flags & 2) != 0 && !base_bytes_ptr.is_null();
    let base_rgba = if has_rgba {
        unsafe { core::slice::from_raw_parts(base_bytes_ptr, n_px * 4) }
    } else {
        &[][..]
    };
    let base_mask = if has_mask {
        unsafe { core::slice::from_raw_parts(base_bytes_ptr, n_px) }
    } else {
        &[][..]
    };

    for i in 0..n_px {
        let o = i * 4;
        if has_rgba {
            let m = (base_rgba[o] as f32) / 255.0;
            let g = base_rgba[o + 1];
            cov[i] = m;
            let c1 = if m > 0.01 {
                let low = g & 15;
                if low != 0 {
                    low
                } else if def_code != 0 {
                    def_code
                } else {
                    1
                }
            } else {
                0
            };
            hydro[o] = base_rgba[o];
            hydro[o + 1] = c1;
            hydro[o + 2] = if (g & 15) == 9 { base_rgba[o + 2] } else { 128 };
            hydro[o + 3] = if m > 0.01 { ((g >> 4) & 15) * 17 } else { 0 };
        } else if has_mask {
            let m = (base_mask[i] as f32) / 255.0;
            cov[i] = m;
            hydro[o] = base_mask[i];
            hydro[o + 1] = if m > 0.01 {
                if def_code != 0 {
                    def_code
                } else {
                    1
                }
            } else {
                0
            };
            hydro[o + 2] = 128;
            hydro[o + 3] = if m > 0.01 {
                if def_opt != 0 {
                    def_opt
                } else {
                    38
                }
            } else {
                0
            };
        } else {
            cov[i] = ocean;
            hydro[o] = 0;
            hydro[o + 1] = def_code;
            hydro[o + 2] = 128;
            hydro[o + 3] = def_opt;
        }
    }

    let w_f = w as f64;
    let mut col_lons = vec![0.0f64; w];
    let mut lons_monotonic = true;
    for x in 0..w {
        col_lons[x] = ref_lon + wrap_tau(west + (((x as f64) + 0.5) / w_f) * d_lon - ref_lon);
        if x > 0 && col_lons[x] < col_lons[x - 1] {
            lons_monotonic = false;
        }
    }

    if poly_count > 0 && !poly_meta_ptr.is_null() && !poly_coords_ptr.is_null() && poly_coords_total > 0
    {
        let p_meta = unsafe { core::slice::from_raw_parts(poly_meta_ptr, poly_count * 5) };
        let p_coords = unsafe { core::slice::from_raw_parts(poly_coords_ptr, poly_coords_total) };
        let p_rings = if !poly_rings_ptr.is_null() && poly_rings_total > 0 {
            unsafe { core::slice::from_raw_parts(poly_rings_ptr, poly_rings_total) }
        } else {
            &[][..]
        };

        for p in 0..poly_count {
            let pair_off = p_meta[p * 5] as usize;
            let pair_len = p_meta[p * 5 + 1] as usize;
            let ring_off = p_meta[p * 5 + 2] as usize;
            let ring_len = p_meta[p * 5 + 3] as usize;
            let props = p_meta[p * 5 + 4];
            let code = (props & 0xff) as u8;
            let opt = ((props >> 8) & 0xff) as u8;
            let invert = ((props >> 16) & 1) != 0;

            let c_start = pair_off * 2;
            let c_end = (c_start + pair_len * 2).min(p_coords.len());
            if c_end <= c_start + 4 {
                continue;
            }
            let r_slice = if ring_len > 0 && ring_off + ring_len <= p_rings.len() {
                &p_rings[ring_off..ring_off + ring_len]
            } else {
                &[][..]
            };
            rasterize_polygon_active_edges(
                &p_coords[c_start..c_end],
                r_slice,
                west,
                south,
                d_lon,
                d_lat,
                ref_lon,
                w,
                h,
                &col_lons,
                lons_monotonic,
                code,
                opt,
                invert,
                &mut cov,
                hydro,
            );
        }
    }

    if (!has_rgba && !has_mask) || poly_count > 0 {
        apply_exact_edt_sdf(&cov, w, h, sdf_rad, 4, hydro);
    }

    let lat_m = ((d_lat.abs() * R_M) / (h as f64)).max(1.0);
    if river_count > 0
        && !river_meta_ptr.is_null()
        && !river_coords_ptr.is_null()
        && river_coords_total > 0
    {
        let r_meta = unsafe { core::slice::from_raw_parts(river_meta_ptr, river_count * 5) };
        let r_coords = unsafe { core::slice::from_raw_parts(river_coords_ptr, river_coords_total) };

        for r in 0..river_count {
            let pair_off = r_meta[r * 5] as usize;
            let pair_len = r_meta[r * 5 + 1] as usize;
            let width_m = r_meta[r * 5 + 2];
            let code = u8_quant(r_meta[r * 5 + 3]);
            let opt = u8_quant(r_meta[r * 5 + 4]);
            let c_start = pair_off * 2;
            let c_end = (c_start + pair_len * 2).min(r_coords.len());
            if c_end < c_start + 4 {
                continue;
            }
            rasterize_river_segments(
                &r_coords[c_start..c_end],
                width_m,
                code,
                opt,
                south,
                d_lat,
                ref_lon,
                lat_m,
                w,
                h,
                &col_lons,
                hydro,
            );
        }
    }

    let mut depths = vec![0.0f32; n_px];
    let has_bathy =
        (flags & 4) != 0 && bw > 0 && bh > 0 && !bathy_depths_ptr.is_null();
    let bd = if has_bathy {
        unsafe { core::slice::from_raw_parts(bathy_depths_ptr, bw * bh) }
    } else {
        &[][..]
    };

    let h_f = h as f64;
    let bw_m1 = (bw.saturating_sub(1)) as f64;
    let bh_m1 = (bh.saturating_sub(1)) as f64;

    for y in 0..h {
        for x in 0..w {
            let idx = y * w + x;
            if has_bathy {
                let fx = (((x as f64) + 0.5) / w_f) * bw_m1;
                let fy = (((y as f64) + 0.5) / h_f) * bh_m1;
                let ix = (fx as usize).min(bw - 1);
                let iy = (fy as usize).min(bh - 1);
                let tx = (fx - (ix as f64)) as f32;
                let ty = (fy - (iy as f64)) as f32;
                let ix1 = (ix + 1).min(bw - 1);
                let iy1 = (iy + 1).min(bh - 1);
                let top = bd[iy * bw + ix] * (1.0 - tx) + bd[iy * bw + ix1] * tx;
                let bot = bd[iy1 * bw + ix] * (1.0 - tx) + bd[iy1 * bw + ix1] * tx;
                depths[idx] = (top * (1.0 - ty) + bot * ty).max(0.0);
            } else if hydro[idx * 4] > 0 {
                let s = if has_rgba {
                    (base_rgba[idx * 4 + 2] as f64) / 255.0
                } else {
                    0.0
                };
                let d_val = if has_rgba && (hydro[idx * 4 + 1] & 15) == 9 {
                    4.0
                } else if s > 0.0 {
                    s * s * 11000.0
                } else {
                    ((hydro[idx * 4] as f64) / 255.0) * fb_depth
                };
                depths[idx] = d_val as f32;
            }
        }
    }

    let sx_m = (((d_lon.abs() * R_M) / w_f) * (south + 0.5 * d_lat).cos().max(0.1)).max(1.0);
    pack_bathymetry_slope_impl(&depths, w, h, sx_m as f32, lat_m as f32, bathy);

    1
}

/// Batch-convert `(z, x, y)` XYZ tile coordinates to PMTiles v3 Hilbert `tileId`s
/// in `f64` (exact up to `z = 26`), writing `f64::NAN` on invalid inputs and
/// returning the number of valid entries.
#[wasm_bindgen]
pub unsafe fn pmtiles_zxy_to_tile_id_batch(
    z_ptr: *const u8,
    x_ptr: *const u32,
    y_ptr: *const u32,
    count: u32,
    out_ids_ptr: *mut f64,
) -> u32 {
    let n = count as usize;
    if n == 0 || z_ptr.is_null() || x_ptr.is_null() || y_ptr.is_null() || out_ids_ptr.is_null() {
        return 0;
    }

    let zs = unsafe { core::slice::from_raw_parts(z_ptr, n) };
    let xs = unsafe { core::slice::from_raw_parts(x_ptr, n) };
    let ys = unsafe { core::slice::from_raw_parts(y_ptr, n) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_ids_ptr, n) };

    let mut valid_count = 0u32;
    for i in 0..n {
        let z = zs[i] as u32;
        if z > 26 {
            out[i] = f64::NAN;
            continue;
        }
        let dim = 1u32 << z;
        let mut hx = xs[i];
        let mut hy = ys[i];
        if hx >= dim || hy >= dim {
            out[i] = f64::NAN;
            continue;
        }
        if z == 0 {
            out[i] = 0.0;
            valid_count += 1;
            continue;
        }
        let mut idx: u64 = 0;
        let mut s = dim >> 1;
        while s >= 1 {
            let rx = u32::from((hx & s) != 0);
            let ry = u32::from((hy & s) != 0);
            idx += ((s as u64) * (s as u64)) * (((3 * rx) ^ ry) as u64);
            if rx != 0 {
                hx -= s;
            }
            if ry != 0 {
                hy -= s;
            }
            if ry == 0 {
                if rx == 1 {
                    hx = s - 1 - hx;
                    hy = s - 1 - hy;
                }
                core::mem::swap(&mut hx, &mut hy);
            }
            s >>= 1;
        }
        let level_base = ((1u64 << (2 * z)) - 1) / 3;
        out[i] = (level_base + idx) as f64;
        valid_count += 1;
    }

    valid_count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_edt_2d_exact_matches_bruteforce() {
        let (w, h, rad) = (32usize, 32usize, 5u32);
        let mut cov = vec![0.0f32; w * h];
        for y in 8..24 {
            for x in 10..22 {
                if !(y >= 13 && y < 19 && x >= 14 && x < 18) {
                    cov[y * w + x] = 1.0;
                }
            }
        }
        let mut edt_out = vec![0u8; w * h];
        edt_2d_sdf(cov.as_ptr(), w, h, rad, edt_out.as_mut_ptr());

        for y in 0..h {
            for x in 0..w {
                let v = cov[y * w + x];
                let mut best = ((rad + 1) * (rad + 1)) as i64;
                let y0 = y.saturating_sub(rad as usize);
                let y1 = (y + rad as usize).min(h - 1);
                let x0 = x.saturating_sub(rad as usize);
                let x1 = (x + rad as usize).min(w - 1);
                for ny in y0..=y1 {
                    for nx in x0..=x1 {
                        if (cov[ny * w + nx] >= 0.5) != (v >= 0.5) {
                            let dx = (nx as i64) - (x as i64);
                            let dy = (ny as i64) - (y as i64);
                            best = best.min(dx * dx + dy * dy);
                        }
                    }
                }
                let d = (best as f64).sqrt();
                let expected = u8_quant(
                    (if d > (rad as f64) {
                        v as f64
                    } else {
                        0.5 + (if v >= 0.5 { 0.5 } else { -0.5 }) * ((d - 0.5) / (rad as f64))
                    }) * 255.0,
                );
                assert_eq!(edt_out[y * w + x], expected);
            }
        }
    }

    #[test]
    fn test_pmtiles_zxy_to_tile_id_batch() {
        let zs = [0u8, 1, 1, 2, 27];
        let xs = [0u32, 0, 1, 3, 0];
        let ys = [0u32, 0, 1, 3, 0];
        let mut out = [0.0f64; 5];
        let valid = unsafe {
            pmtiles_zxy_to_tile_id_batch(zs.as_ptr(), xs.as_ptr(), ys.as_ptr(), 5, out.as_mut_ptr())
        };
        assert_eq!(valid, 4);
        assert_eq!(out[0], 0.0);
        assert_eq!(out[1], 1.0);
        assert_eq!(out[2], 3.0);
        assert!(out[4].is_nan());
    }
}
