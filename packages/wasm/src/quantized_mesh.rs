//! SIMD-accelerated quantized mesh terrain decoding.
//!
//! Quantized mesh terrain tiles encode vertex positions as Uint16 values
//! (0-32767) with delta+zigzag encoding for compression. The decode loop
//! is a hotspot: zigzag decode → delta accumulate → denormalize.
//!
//! WASM SIMD processes 4 vertices per cycle for the denormalization step.
//! The zigzag+delta accumulation is sequential (data dependency) but the
//! subsequent normalization and ECEF conversion benefit from SIMD.
//!
//! Expected speedup: 3-8x over JS for typical quantized mesh tiles.

use wasm_bindgen::prelude::*;

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;

/// Zigzag decode: maps unsigned to signed (0→0, 1→-1, 2→1, 3→-2, ...)
#[inline(always)]
fn zigzag_decode(val: u16) -> i16 {
    let v = val as i32;
    ((v >> 1) ^ (-(v & 1))) as i16
}

/// Decode quantized mesh vertex data with zigzag + delta encoding.
///
/// Input is three Uint16Arrays (u, v, height) with zigzag+delta encoding.
/// Output is three Float32Arrays with normalized values in [0, 1] range.
///
/// # Parameters
/// - `encoded_u`: Pointer to Uint16 zigzag+delta encoded U coordinates
/// - `encoded_v`: Pointer to Uint16 zigzag+delta encoded V coordinates
/// - `encoded_h`: Pointer to Uint16 zigzag+delta encoded height values
/// - `vertex_count`: Number of vertices
/// - `out_u`: Output f32 array for normalized U [0,1]
/// - `out_v`: Output f32 array for normalized V [0,1]
/// - `out_h`: Output f32 array for normalized height [0,1]
///
/// # Returns
/// Number of vertices decoded.
#[wasm_bindgen]
pub unsafe fn decode_quantized_mesh(
    encoded_u: *const u16,
    encoded_v: *const u16,
    encoded_h: *const u16,
    vertex_count: u32,
    out_u: *mut f32,
    out_v: *mut f32,
    out_h: *mut f32,
) -> u32 {
    let count = vertex_count as usize;
    if count == 0 {
        return 0;
    }

    let eu = unsafe { core::slice::from_raw_parts(encoded_u, count) };
    let ev = unsafe { core::slice::from_raw_parts(encoded_v, count) };
    let eh = unsafe { core::slice::from_raw_parts(encoded_h, count) };
    let ou = unsafe { core::slice::from_raw_parts_mut(out_u, count) };
    let ov = unsafe { core::slice::from_raw_parts_mut(out_v, count) };
    let oh = unsafe { core::slice::from_raw_parts_mut(out_h, count) };

    let norm: f32 = 1.0 / 32767.0;

    let mut u_acc: i32 = 0;
    let mut v_acc: i32 = 0;
    let mut h_acc: i32 = 0;

    for i in 0..count {
        u_acc = (u_acc + zigzag_decode(eu[i]) as i32) & 0xffff;
        v_acc = (v_acc + zigzag_decode(ev[i]) as i32) & 0xffff;
        h_acc = (h_acc + zigzag_decode(eh[i]) as i32) & 0xffff;

        ou[i] = u_acc as f32;
        ov[i] = v_acc as f32;
        oh[i] = h_acc as f32;
    }

    #[cfg(target_arch = "wasm32")]
    {
        let norm_v = f32x4_splat(norm);
        let batches = count / 4;

        for batch in 0..batches {
            let base = batch * 4;
            unsafe {
                let u_ptr = ou.as_mut_ptr().add(base) as *mut v128;
                let v_ptr = ov.as_mut_ptr().add(base) as *mut v128;
                let h_ptr = oh.as_mut_ptr().add(base) as *mut v128;

                let u_vals = v128_load(u_ptr as *const v128);
                let v_vals = v128_load(v_ptr as *const v128);
                let h_vals = v128_load(h_ptr as *const v128);

                v128_store(u_ptr, f32x4_mul(u_vals, norm_v));
                v128_store(v_ptr, f32x4_mul(v_vals, norm_v));
                v128_store(h_ptr, f32x4_mul(h_vals, norm_v));
            }
        }

        let start = batches * 4;
        for i in start..count {
            ou[i] *= norm;
            ov[i] *= norm;
            oh[i] *= norm;
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        for i in 0..count {
            ou[i] *= norm;
            ov[i] *= norm;
            oh[i] *= norm;
        }
    }

    count as u32
}

#[wasm_bindgen]
pub unsafe fn decode_indices(
    encoded: *const u8,
    index_count: u32,
    is_32bit: bool,
    out_indices: *mut u32,
) -> u32 {
    let count = index_count as usize;
    if count == 0 {
        return 0;
    }
    let out_s = unsafe { core::slice::from_raw_parts_mut(out_indices, count) };
    let mut highest: u32 = 0;

    if is_32bit {
        let in_s = unsafe { core::slice::from_raw_parts(encoded as *const u32, count) };
        for i in 0..count {
            let code = in_s[i];
            if code == 0 {
                out_s[i] = highest;
                highest += 1;
            } else {
                out_s[i] = highest - code;
            }
        }
    } else {
        let in_s = unsafe { core::slice::from_raw_parts(encoded as *const u16, count) };
        for i in 0..count {
            let code = in_s[i] as u32;
            if code == 0 {
                out_s[i] = highest;
                highest += 1;
            } else {
                out_s[i] = highest - code;
            }
        }
    }

    count as u32
}

const MAX_SHORT: f64 = 32767.0;
const SHIFT_LEFT_12: f64 = 4096.0;
const TWO_PI: f64 = core::f64::consts::PI * 2.0;
const EPSILON14: f64 = 1.0e-14;

const FLAG_ZIGZAG_ENCODED: u32 = 1 << 0;
const FLAG_HAS_NORMALS: u32 = 1 << 1;
const FLAG_INDICES_32BIT: u32 = 1 << 2;
const FLAG_INDICES_HWM_ENCODED: u32 = 1 << 3;
const FLAG_INCLUDE_WEB_MERCATOR_T: u32 = 1 << 4;
const FLAG_OUT_INDICES_32BIT: u32 = 1 << 5;

#[inline(always)]
fn cesium_lerp(p: f64, q: f64, t: f64) -> f64 {
    (1.0 - t) * p + t * q
}

#[inline(always)]
fn mercator_max_latitude() -> f64 {
    core::f64::consts::FRAC_PI_2 - 2.0 * (-core::f64::consts::PI).exp().atan()
}

#[inline(always)]
fn geodetic_latitude_to_mercator_angle(mut latitude: f64, max_lat: f64) -> f64 {
    if latitude > max_lat {
        latitude = max_lat;
    } else if latitude < -max_lat {
        latitude = -max_lat;
    }
    let sin_lat = latitude.sin();
    0.5 * ((1.0 + sin_lat) / (1.0 - sin_lat)).ln()
}

#[inline(always)]
fn cartographic_to_cartesian(
    lon: f64,
    lat: f64,
    height: f64,
    rsq_x: f64,
    rsq_y: f64,
    rsq_z: f64,
) -> (f64, f64, f64) {
    let (sin_lat, cos_lat) = lat.sin_cos();
    let (sin_lon, cos_lon) = lon.sin_cos();
    let raw_nx = cos_lat * cos_lon;
    let raw_ny = cos_lat * sin_lon;
    let raw_nz = sin_lat;
    let inv_n_len = 1.0 / (raw_nx * raw_nx + raw_ny * raw_ny + raw_nz * raw_nz).sqrt();
    let nx = raw_nx * inv_n_len;
    let ny = raw_ny * inv_n_len;
    let nz = raw_nz * inv_n_len;

    let kx = rsq_x * nx;
    let ky = rsq_y * ny;
    let kz = rsq_z * nz;
    let gamma = (nx * kx + ny * ky + nz * kz).sqrt();
    (
        kx / gamma + nx * height,
        ky / gamma + ny * height,
        kz / gamma + nz * height,
    )
}

#[inline(always)]
fn geodetic_surface_normal(
    px: f64,
    py: f64,
    pz: f64,
    inv_rsq_x: f64,
    inv_rsq_y: f64,
    inv_rsq_z: f64,
) -> (f64, f64, f64) {
    if px.abs() <= EPSILON14 && py.abs() <= EPSILON14 && pz.abs() <= EPSILON14 {
        return (0.0, 0.0, 0.0);
    }
    let gx = px * inv_rsq_x;
    let gy = py * inv_rsq_y;
    let gz = pz * inv_rsq_z;
    let inv_len = 1.0 / (gx * gx + gy * gy + gz * gz).sqrt();
    (gx * inv_len, gy * inv_len, gz * inv_len)
}

#[inline(always)]
fn mat4_mul_point(m: &[f64], x: f64, y: f64, z: f64) -> (f64, f64, f64) {
    (
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
    )
}

#[inline(always)]
fn compress_tex_coords(x: f64, y: f64) -> f32 {
    let xi = (x * 4095.0) as i32;
    let yi = (y * 4095.0) as i32;
    (4096.0 * (xi as f64) + (yi as f64)) as f32
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn encode_terrain_vertex(
    out: &mut [f32],
    mut cursor: usize,
    is_bits12: bool,
    to_scaled_enu: &[f64; 16],
    center_x: f64,
    center_y: f64,
    center_z: f64,
    h_min: f64,
    h_dim: f64,
    px: f64,
    py: f64,
    pz: f64,
    u: f64,
    v: f64,
    height: f64,
    has_web_mercator_t: bool,
    web_mercator_t: f64,
    has_normals: bool,
    oct_x: u8,
    oct_y: u8,
    has_geodetic_normals: bool,
    gnx: f64,
    gny: f64,
    gnz: f64,
) -> usize {
    if is_bits12 {
        let (sx, sy, sz) = mat4_mul_point(to_scaled_enu, px, py, pz);
        let cx = sx.clamp(0.0, 1.0);
        let cy = sy.clamp(0.0, 1.0);
        let cz = sz.clamp(0.0, 1.0);
        let h_norm = if h_dim == 0.0 {
            0.0
        } else {
            ((height - h_min) / h_dim).clamp(0.0, 1.0)
        };
        out[cursor] = compress_tex_coords(cx, cy);
        out[cursor + 1] = compress_tex_coords(cz, h_norm);
        out[cursor + 2] = compress_tex_coords(u, v);
        cursor += 3;
        if has_web_mercator_t {
            out[cursor] = compress_tex_coords(web_mercator_t, 0.0);
            cursor += 1;
        }
    } else {
        out[cursor] = (px - center_x) as f32;
        out[cursor + 1] = (py - center_y) as f32;
        out[cursor + 2] = (pz - center_z) as f32;
        out[cursor + 3] = height as f32;
        out[cursor + 4] = u as f32;
        out[cursor + 5] = v as f32;
        cursor += 6;
        if has_web_mercator_t {
            out[cursor] = web_mercator_t as f32;
            cursor += 1;
        }
    }

    if has_normals {
        out[cursor] = (256.0 * (oct_x as f64) + (oct_y as f64)) as f32;
        cursor += 1;
    }

    if has_geodetic_normals {
        out[cursor] = gnx as f32;
        out[cursor + 1] = gny as f32;
        out[cursor + 2] = gnz as f32;
        cursor += 3;
    }

    cursor
}

fn add_skirt_indices_slice<T: Copy>(
    edge: &[u32],
    mut vertex_index: u32,
    out: &mut [T],
    mut offset: usize,
    write_fn: impl Fn(&mut T, u32),
) -> (usize, u32) {
    if edge.is_empty() {
        return (offset, vertex_index);
    }
    let mut prev = edge[0];
    for &idx in &edge[1..] {
        write_fn(&mut out[offset], prev);
        write_fn(&mut out[offset + 1], idx);
        write_fn(&mut out[offset + 2], vertex_index);
        write_fn(&mut out[offset + 3], vertex_index);
        write_fn(&mut out[offset + 4], idx);
        write_fn(&mut out[offset + 5], vertex_index + 1);
        offset += 6;
        prev = idx;
        vertex_index += 1;
    }
    (offset, vertex_index + 1)
}

/// Fused worker quantized-mesh terrain tessellation kernel.
///
/// Decodes optional zigzag+delta quantized vertices and high-water-mark triangle
/// indices, computes exact `f64` ellipsoidal ECEF positions, Web Mercator `T`,
/// ENU bounding box, under-ellipsoid horizon occlusion point, sorted 4-edge
/// skirts, `BITS12` vs `NONE` `TerrainEncoding`, and packs both the final
/// `Float32Array` vertex buffer and `Uint16Array`/`Uint32Array` index buffer
/// directly in linear memory.
///
/// `params_f64_ptr` layout (`40` `f64`s):
/// - `[0..4]`: `west, south, east, north`
/// - `[4..6]`: `minimum_height, maximum_height`
/// - `[6..9]`: `radii_sq_x, radii_sq_y, radii_sq_z`
/// - `[9..12]`: `inv_radii_sq_x, inv_radii_sq_y, inv_radii_sq_z`
/// - `[12..15]`: `radii_x, radii_y, radii_z`
/// - `[15..18]`: `center_x, center_y, center_z`
/// - `[18..20]`: `exaggeration, exaggeration_relative_height`
/// - `[20..24]`: `west_skirt, south_skirt, east_skirt, north_skirt`
/// - `[24..40]`: `to_enu` (`16` column-major `f64`s)
///
/// `out_meta_f64_ptr` layout (`13` `f64`s):
/// - `[0..3]`: `enu_min_x, enu_min_y, enu_min_z`
/// - `[3..6]`: `enu_max_x, enu_max_y, enu_max_z`
/// - `[6]`: `h_min`
/// - `[7]`: `occludee_valid` (`1.0` if valid, `0.0` if `undefined`)
/// - `[8..11]`: `occludee_x, occludee_y, occludee_z`
/// - `[11]`: `is_bits12` (`1.0` for `BITS12`, `0.0` for `NONE`)
/// - `[12]`: `vertex_stride`
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn tessellate_quantized_mesh(
    qverts_u16_ptr: *const u16,
    vertex_count: usize,
    oct_normals_ptr: *const u8,
    indices_in_ptr: *const u8,
    index_count: usize,
    west_idx_ptr: *const u32,
    west_len: usize,
    south_idx_ptr: *const u32,
    south_len: usize,
    east_idx_ptr: *const u32,
    east_len: usize,
    north_idx_ptr: *const u32,
    north_len: usize,
    params_f64_ptr: *const f64,
    flags: u32,
    out_vertices_f32_ptr: *mut f32,
    out_vertices_cap_floats: usize,
    out_indices_u8_ptr: *mut u8,
    out_sorted_edges_u32_ptr: *mut u32,
    out_meta_f64_ptr: *mut f64,
) -> u32 {
    if vertex_count == 0
        || qverts_u16_ptr.is_null()
        || params_f64_ptr.is_null()
        || out_vertices_f32_ptr.is_null()
        || out_indices_u8_ptr.is_null()
        || out_meta_f64_ptr.is_null()
    {
        return 0;
    }

    let qverts = unsafe { core::slice::from_raw_parts(qverts_u16_ptr, vertex_count * 3) };
    let params = unsafe { core::slice::from_raw_parts(params_f64_ptr, 40) };
    let out_meta = unsafe { core::slice::from_raw_parts_mut(out_meta_f64_ptr, 13) };

    let has_normals = (flags & FLAG_HAS_NORMALS) != 0 && !oct_normals_ptr.is_null();
    let oct_normals: &[u8] = if has_normals {
        unsafe { core::slice::from_raw_parts(oct_normals_ptr, vertex_count * 2) }
    } else {
        &[][..]
    };

    let is_zigzag = (flags & FLAG_ZIGZAG_ENCODED) != 0;
    let in_idx_32 = (flags & FLAG_INDICES_32BIT) != 0;
    let in_idx_hwm = (flags & FLAG_INDICES_HWM_ENCODED) != 0;
    let has_web_mercator_t = (flags & FLAG_INCLUDE_WEB_MERCATOR_T) != 0;
    let out_idx_32 = (flags & FLAG_OUT_INDICES_32BIT) != 0;

    let west = params[0];
    let south = params[1];
    let east = params[2];
    let north = params[3];
    let min_height = params[4];
    let max_height = params[5];
    let rsq_x = params[6];
    let rsq_y = params[7];
    let rsq_z = params[8];
    let inv_rsq_x = params[9];
    let inv_rsq_y = params[10];
    let inv_rsq_z = params[11];
    let rx = params[12];
    let ry = params[13];
    let rz = params[14];
    let center_x = params[15];
    let center_y = params[16];
    let center_z = params[17];
    let exaggeration = params[18];
    let west_skirt = params[20];
    let south_skirt = params[21];
    let east_skirt = params[22];
    let north_skirt = params[23];
    let to_enu = &params[24..40];

    let has_geodetic_normals = exaggeration != 1.0;

    let max_lat = mercator_max_latitude();
    let (south_mercator_y, one_over_mercator_height) = if has_web_mercator_t {
        let smy = geodetic_latitude_to_mercator_angle(south, max_lat);
        let nmy = geodetic_latitude_to_mercator_angle(north, max_lat);
        (smy, 1.0 / (nmy - smy))
    } else {
        (0.0, 0.0)
    };

    let mut us = vec![0.0f64; vertex_count];
    let mut vs = vec![0.0f64; vertex_count];
    let mut hs = vec![0.0f64; vertex_count];
    let mut pxs = vec![0.0f64; vertex_count];
    let mut pys = vec![0.0f64; vertex_count];
    let mut pzs = vec![0.0f64; vertex_count];
    let mut wmts = if has_web_mercator_t {
        vec![0.0f64; vertex_count]
    } else {
        Vec::new()
    };

    let mut enu_min_x = f64::INFINITY;
    let mut enu_min_y = f64::INFINITY;
    let mut enu_min_z = f64::INFINITY;
    let mut enu_max_x = f64::NEG_INFINITY;
    let mut enu_max_y = f64::NEG_INFINITY;
    let mut enu_max_z = f64::NEG_INFINITY;

    let mut min_lon = f64::INFINITY;
    let mut max_lon = f64::NEG_INFINITY;
    let mut min_lat = f64::INFINITY;
    let mut max_lat_seen = f64::NEG_INFINITY;

    let mut u_acc: i32 = 0;
    let mut v_acc: i32 = 0;
    let mut h_acc: i32 = 0;

    let u_in = &qverts[0..vertex_count];
    let v_in = &qverts[vertex_count..2 * vertex_count];
    let h_in = &qverts[2 * vertex_count..3 * vertex_count];

    for i in 0..vertex_count {
        let (raw_u, raw_v, raw_h) = if is_zigzag {
            u_acc = (u_acc + zigzag_decode(u_in[i]) as i32) & 0xffff;
            v_acc = (v_acc + zigzag_decode(v_in[i]) as i32) & 0xffff;
            h_acc = (h_acc + zigzag_decode(h_in[i]) as i32) & 0xffff;
            (u_acc as u16, v_acc as u16, h_acc as u16)
        } else {
            (u_in[i], v_in[i], h_in[i])
        };

        let u = (raw_u as f64) / MAX_SHORT;
        let v = (raw_v as f64) / MAX_SHORT;
        let height = cesium_lerp(min_height, max_height, (raw_h as f64) / MAX_SHORT);

        let lon = cesium_lerp(west, east, u);
        let lat = cesium_lerp(south, north, v);

        if lon < min_lon {
            min_lon = lon;
        }
        if lon > max_lon {
            max_lon = lon;
        }
        if lat < min_lat {
            min_lat = lat;
        }
        if lat > max_lat_seen {
            max_lat_seen = lat;
        }

        let (px, py, pz) = cartographic_to_cartesian(lon, lat, height, rsq_x, rsq_y, rsq_z);
        us[i] = u;
        vs[i] = v;
        hs[i] = height;
        pxs[i] = px;
        pys[i] = py;
        pzs[i] = pz;

        if has_web_mercator_t {
            wmts[i] = (geodetic_latitude_to_mercator_angle(lat, max_lat) - south_mercator_y)
                * one_over_mercator_height;
        }

        let (ex, ey, ez) = mat4_mul_point(to_enu, px, py, pz);
        if ex < enu_min_x {
            enu_min_x = ex;
        }
        if ey < enu_min_y {
            enu_min_y = ey;
        }
        if ez < enu_min_z {
            enu_min_z = ez;
        }
        if ex > enu_max_x {
            enu_max_x = ex;
        }
        if ey > enu_max_y {
            enu_max_y = ey;
        }
        if ez > enu_max_z {
            enu_max_z = ez;
        }
    }

    let copy_slice = |ptr: *const u32, len: usize| -> Vec<u32> {
        if len == 0 || ptr.is_null() {
            Vec::new()
        } else {
            unsafe { core::slice::from_raw_parts(ptr, len) }.to_vec()
        }
    };

    let west_raw = copy_slice(west_idx_ptr, west_len);
    let south_raw = copy_slice(south_idx_ptr, south_len);
    let east_raw = copy_slice(east_idx_ptr, east_len);
    let north_raw = copy_slice(north_idx_ptr, north_len);

    let mut west_sorted = west_raw.clone();
    west_sorted.sort_by(|&a, &b| {
        vs[a as usize]
            .partial_cmp(&vs[b as usize])
            .unwrap_or(core::cmp::Ordering::Equal)
    });

    let mut east_sorted = east_raw.clone();
    east_sorted.sort_by(|&a, &b| {
        vs[b as usize]
            .partial_cmp(&vs[a as usize])
            .unwrap_or(core::cmp::Ordering::Equal)
    });

    let mut south_sorted = south_raw.clone();
    south_sorted.sort_by(|&a, &b| {
        us[b as usize]
            .partial_cmp(&us[a as usize])
            .unwrap_or(core::cmp::Ordering::Equal)
    });

    let mut north_sorted = north_raw.clone();
    north_sorted.sort_by(|&a, &b| {
        us[a as usize]
            .partial_cmp(&us[b as usize])
            .unwrap_or(core::cmp::Ordering::Equal)
    });

    let edge_vertex_count = west_len + south_len + east_len + north_len;
    if !out_sorted_edges_u32_ptr.is_null() && edge_vertex_count > 0 {
        let out_edges =
            unsafe { core::slice::from_raw_parts_mut(out_sorted_edges_u32_ptr, edge_vertex_count) };
        let mut cur = 0usize;
        out_edges[cur..cur + west_len].copy_from_slice(&west_sorted);
        cur += west_len;
        out_edges[cur..cur + south_len].copy_from_slice(&south_sorted);
        cur += south_len;
        out_edges[cur..cur + east_len].copy_from_slice(&east_sorted);
        cur += east_len;
        out_edges[cur..cur + north_len].copy_from_slice(&north_sorted);
    }

    // Horizon culling point when minimum_height < 0.0 (matching EllipsoidalOccluder)
    let mut occludee_valid = 0.0f64;
    let mut occludee_x = 0.0f64;
    let mut occludee_y = 0.0f64;
    let mut occludee_z = 0.0f64;
    if min_height < 0.0 {
        let min_radius = rx.min(ry).min(rz);
        let (srx, sry, srz) = if min_radius > -min_height {
            (rx + min_height, ry + min_height, rz + min_height)
        } else {
            (rx, ry, rz)
        };
        let inv_srx = 1.0 / srx;
        let inv_sry = 1.0 / sry;
        let inv_srz = 1.0 / srz;

        let (dx, dy, dz) = if center_x == 0.0 && center_y == 0.0 && center_z == 0.0 {
            (0.0, 0.0, 0.0)
        } else {
            let sx = center_x * inv_srx;
            let sy = center_y * inv_sry;
            let sz = center_z * inv_srz;
            let inv_l = 1.0 / (sx * sx + sy * sy + sz * sz).sqrt();
            (sx * inv_l, sy * inv_l, sz * inv_l)
        };

        let mut result_mag = 0.0f64;
        let mut aborted = false;
        for i in 0..vertex_count {
            let spx = pxs[i] * inv_srx;
            let spy = pys[i] * inv_sry;
            let spz = pzs[i] * inv_srz;
            let mut mag_sq = spx * spx + spy * spy + spz * spz;
            let mut mag = mag_sq.sqrt();
            let dir_x = spx / mag;
            let dir_y = spy / mag;
            let dir_z = spz / mag;

            mag_sq = mag_sq.max(1.0);
            mag = mag.max(1.0);

            let cos_alpha = dir_x * dx + dir_y * dy + dir_z * dz;
            let cx_p = dir_y * dz - dir_z * dy;
            let cy_p = dir_z * dx - dir_x * dz;
            let cz_p = dir_x * dy - dir_y * dx;
            let sin_alpha = (cx_p * cx_p + cy_p * cy_p + cz_p * cz_p).sqrt();
            let cos_beta = 1.0 / mag;
            let sin_beta = (mag_sq - 1.0).sqrt() * cos_beta;
            let cand = 1.0 / (cos_alpha * cos_beta - sin_alpha * sin_beta);
            if cand < 0.0 {
                aborted = true;
                break;
            }
            if cand > result_mag {
                result_mag = cand;
            }
        }
        if !aborted && result_mag > 0.0 && result_mag.is_finite() {
            occludee_valid = 1.0;
            occludee_x = dx * result_mag;
            occludee_y = dy * result_mag;
            occludee_z = dz * result_mag;
        }
    }

    // Skirt AABB expansion (matching findMinMaxSkirts)
    let east_adj = if east < west { east + TWO_PI } else { east };
    let mut h_min = min_height;
    for (edge_slice, skirt_h) in [
        (&west_raw[..], west_skirt),
        (&south_raw[..], south_skirt),
        (&east_raw[..], east_skirt),
        (&north_raw[..], north_skirt),
    ] {
        for &idx_u32 in edge_slice {
            let idx = idx_u32 as usize;
            let h_s = hs[idx] - skirt_h;
            let lon_s = cesium_lerp(west, east_adj, us[idx]);
            let lat_s = cesium_lerp(south, north, vs[idx]);
            let (spx, spy, spz) =
                cartographic_to_cartesian(lon_s, lat_s, h_s, rsq_x, rsq_y, rsq_z);
            let (ex, ey, ez) = mat4_mul_point(to_enu, spx, spy, spz);
            if ex < enu_min_x {
                enu_min_x = ex;
            }
            if ey < enu_min_y {
                enu_min_y = ey;
            }
            if ez < enu_min_z {
                enu_min_z = ez;
            }
            if ex > enu_max_x {
                enu_max_x = ex;
            }
            if ey > enu_max_y {
                enu_max_y = ey;
            }
            if ez > enu_max_z {
                enu_max_z = ez;
            }
            if h_s < h_min {
                h_min = h_s;
            }
        }
    }

    // TerrainEncoding quantization & toScaledENU (matching Core/TerrainEncoding.js:66-108)
    let dim_x = enu_max_x - enu_min_x;
    let dim_y = enu_max_y - enu_min_y;
    let dim_z = enu_max_z - enu_min_z;
    let h_dim = max_height - h_min;
    let max_dim = dim_x.max(dim_y).max(dim_z).max(h_dim);
    let is_bits12 = max_dim < (SHIFT_LEFT_12 - 1.0);

    let inv_dx = 1.0 / dim_x;
    let inv_dy = 1.0 / dim_y;
    let inv_dz = 1.0 / dim_z;
    let inv_st_tx = -enu_min_x * inv_dx;
    let inv_st_ty = -enu_min_y * inv_dy;
    let inv_st_tz = -enu_min_z * inv_dz;

    // to_scaled_enu = invSt * toENU (column-major)
    let mut to_scaled_enu = [0.0f64; 16];
    for col in 0..4 {
        let c = col * 4;
        let w_elem = to_enu[c + 3];
        to_scaled_enu[c] = inv_dx * to_enu[c] + inv_st_tx * w_elem;
        to_scaled_enu[c + 1] = inv_dy * to_enu[c + 1] + inv_st_ty * w_elem;
        to_scaled_enu[c + 2] = inv_dz * to_enu[c + 2] + inv_st_tz * w_elem;
        to_scaled_enu[c + 3] = w_elem;
    }

    let mut stride = if is_bits12 { 3usize } else { 6usize };
    if has_web_mercator_t {
        stride += 1;
    }
    if has_normals {
        stride += 1;
    }
    if has_geodetic_normals {
        stride += 3;
    }

    let total_vertices = vertex_count + edge_vertex_count;
    let needed_floats = total_vertices * stride;
    if needed_floats > out_vertices_cap_floats {
        return 0;
    }
    let out_verts =
        unsafe { core::slice::from_raw_parts_mut(out_vertices_f32_ptr, needed_floats) };

    // Encode interior vertices
    let mut cursor = 0usize;
    for i in 0..vertex_count {
        let (ox, oy) = if has_normals {
            (oct_normals[i * 2], oct_normals[i * 2 + 1])
        } else {
            (0, 0)
        };
        let (gnx, gny, gnz) = if has_geodetic_normals {
            geodetic_surface_normal(pxs[i], pys[i], pzs[i], inv_rsq_x, inv_rsq_y, inv_rsq_z)
        } else {
            (0.0, 0.0, 0.0)
        };
        let wmt = if has_web_mercator_t { wmts[i] } else { 0.0 };
        cursor = encode_terrain_vertex(
            out_verts,
            cursor,
            is_bits12,
            &to_scaled_enu,
            center_x,
            center_y,
            center_z,
            h_min,
            h_dim,
            pxs[i],
            pys[i],
            pzs[i],
            us[i],
            vs[i],
            hs[i],
            has_web_mercator_t,
            wmt,
            has_normals,
            ox,
            oy,
            has_geodetic_normals,
            gnx,
            gny,
            gnz,
        );
    }

    // Encode 4 sorted skirts (west, south, east, north)
    let percentage = 0.0001;
    let lon_offset = (max_lon - min_lon) * percentage;
    let lat_offset = (max_lat_seen - min_lat) * percentage;

    for (edge_sorted, skirt_len, d_lon, d_lat) in [
        (&west_sorted[..], west_skirt, -lon_offset, 0.0),
        (&south_sorted[..], south_skirt, 0.0, -lat_offset),
        (&east_sorted[..], east_skirt, lon_offset, 0.0),
        (&north_sorted[..], north_skirt, 0.0, lat_offset),
    ] {
        for &idx_u32 in edge_sorted {
            let idx = idx_u32 as usize;
            let u = us[idx];
            let v = vs[idx];
            let lon_s = cesium_lerp(west, east_adj, u) + d_lon;
            let lat_s = cesium_lerp(south, north, v) + d_lat;
            let h_s = hs[idx] - skirt_len;
            let (spx, spy, spz) =
                cartographic_to_cartesian(lon_s, lat_s, h_s, rsq_x, rsq_y, rsq_z);
            let (ox, oy) = if has_normals {
                (oct_normals[idx * 2], oct_normals[idx * 2 + 1])
            } else {
                (0, 0)
            };
            let wmt = if has_web_mercator_t {
                (geodetic_latitude_to_mercator_angle(lat_s, max_lat) - south_mercator_y)
                    * one_over_mercator_height
            } else {
                0.0
            };
            let (gnx, gny, gnz) = if has_geodetic_normals {
                geodetic_surface_normal(spx, spy, spz, inv_rsq_x, inv_rsq_y, inv_rsq_z)
            } else {
                (0.0, 0.0, 0.0)
            };
            cursor = encode_terrain_vertex(
                out_verts,
                cursor,
                is_bits12,
                &to_scaled_enu,
                center_x,
                center_y,
                center_z,
                h_min,
                h_dim,
                spx,
                spy,
                spz,
                u,
                v,
                h_s,
                has_web_mercator_t,
                wmt,
                has_normals,
                ox,
                oy,
                has_geodetic_normals,
                gnx,
                gny,
                gnz,
            );
        }
    }

    // Decode/copy interior indices and append skirt indices
    let edge_tri_count = if edge_vertex_count >= 4 {
        (edge_vertex_count - 4) * 2
    } else {
        0
    };
    let actual_skirt_indices = (west_len.saturating_sub(1)
        + south_len.saturating_sub(1)
        + east_len.saturating_sub(1)
        + north_len.saturating_sub(1))
        * 6;
    let total_indices = index_count + (edge_tri_count * 3).max(actual_skirt_indices);

    if out_idx_32 {
        let out_idx =
            unsafe { core::slice::from_raw_parts_mut(out_indices_u8_ptr as *mut u32, total_indices) };
        if index_count > 0 && !indices_in_ptr.is_null() {
            if in_idx_hwm {
                unsafe {
                    decode_indices(indices_in_ptr, index_count as u32, in_idx_32, out_idx.as_mut_ptr());
                }
            } else if in_idx_32 {
                let src = unsafe { core::slice::from_raw_parts(indices_in_ptr as *const u32, index_count) };
                out_idx[..index_count].copy_from_slice(src);
            } else {
                let src = unsafe { core::slice::from_raw_parts(indices_in_ptr as *const u16, index_count) };
                for i in 0..index_count {
                    out_idx[i] = src[i] as u32;
                }
            }
        }
        let mut off = index_count;
        let mut v_idx = vertex_count as u32;
        for edge in [&west_sorted[..], &south_sorted[..], &east_sorted[..], &north_sorted[..]] {
            let (next_off, next_v) =
                add_skirt_indices_slice(edge, v_idx, out_idx, off, |slot, v| *slot = v);
            off = next_off;
            v_idx = next_v;
        }
    } else {
        let out_idx =
            unsafe { core::slice::from_raw_parts_mut(out_indices_u8_ptr as *mut u16, total_indices) };
        if index_count > 0 && !indices_in_ptr.is_null() {
            if in_idx_hwm {
                let mut highest: u32 = 0;
                if in_idx_32 {
                    let src = unsafe { core::slice::from_raw_parts(indices_in_ptr as *const u32, index_count) };
                    for i in 0..index_count {
                        let code = src[i];
                        if code == 0 {
                            out_idx[i] = highest as u16;
                            highest += 1;
                        } else {
                            out_idx[i] = (highest - code) as u16;
                        }
                    }
                } else {
                    let src = unsafe { core::slice::from_raw_parts(indices_in_ptr as *const u16, index_count) };
                    for i in 0..index_count {
                        let code = src[i] as u32;
                        if code == 0 {
                            out_idx[i] = highest as u16;
                            highest += 1;
                        } else {
                            out_idx[i] = (highest - code) as u16;
                        }
                    }
                }
            } else if in_idx_32 {
                let src = unsafe { core::slice::from_raw_parts(indices_in_ptr as *const u32, index_count) };
                for i in 0..index_count {
                    out_idx[i] = src[i] as u16;
                }
            } else {
                let src = unsafe { core::slice::from_raw_parts(indices_in_ptr as *const u16, index_count) };
                out_idx[..index_count].copy_from_slice(src);
            }
        }
        let mut off = index_count;
        let mut v_idx = vertex_count as u32;
        for edge in [&west_sorted[..], &south_sorted[..], &east_sorted[..], &north_sorted[..]] {
            let (next_off, next_v) =
                add_skirt_indices_slice(edge, v_idx, out_idx, off, |slot, v| *slot = v as u16);
            off = next_off;
            v_idx = next_v;
        }
    }

    out_meta[0] = enu_min_x;
    out_meta[1] = enu_min_y;
    out_meta[2] = enu_min_z;
    out_meta[3] = enu_max_x;
    out_meta[4] = enu_max_y;
    out_meta[5] = enu_max_z;
    out_meta[6] = h_min;
    out_meta[7] = occludee_valid;
    out_meta[8] = occludee_x;
    out_meta[9] = occludee_y;
    out_meta[10] = occludee_z;
    out_meta[11] = if is_bits12 { 1.0 } else { 0.0 };
    out_meta[12] = stride as f64;

    stride as u32
}
