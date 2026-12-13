//! Batch WGS84 map projection and geodetic-to-ECEF coordinate kernels.
//! CPU-fallback-only accelerators for offline/tile prep paths.

use wasm_bindgen::prelude::*;

const WGS84_RADIUS_X: f64 = 6378137.0;
const WGS84_RADIUS_Y: f64 = 6378137.0;
const WGS84_RADIUS_Z: f64 = 6356752.3142451793;
const WGS84_RADII_SQ_X: f64 = WGS84_RADIUS_X * WGS84_RADIUS_X;
const WGS84_RADII_SQ_Y: f64 = WGS84_RADIUS_Y * WGS84_RADIUS_Y;
const WGS84_RADII_SQ_Z: f64 = WGS84_RADIUS_Z * WGS84_RADIUS_Z;
const MAX_MERCATOR_LAT_RAD: f64 = 1.4844222297453324;

/// Batch WebMercator projection from interleaved f64 (lon, lat) radians
/// to interleaved f64 (x, y) meters on WGS84.
#[wasm_bindgen]
pub unsafe fn batch_web_mercator_project(
    lon_lat_ptr: *const f64,
    out_xy_ptr: *mut f64,
    count: usize,
) -> usize {
    if count == 0 || lon_lat_ptr.is_null() || out_xy_ptr.is_null() {
        return 0;
    }
    let src = unsafe { core::slice::from_raw_parts(lon_lat_ptr, count * 2) };
    let dst = unsafe { core::slice::from_raw_parts_mut(out_xy_ptr, count * 2) };
    for i in 0..count {
        let lon = src[i * 2];
        let lat = src[i * 2 + 1].clamp(-MAX_MERCATOR_LAT_RAD, MAX_MERCATOR_LAT_RAD);
        let sin_lat = lat.sin();
        let y = 0.5 * ((1.0 + sin_lat) / (1.0 - sin_lat)).ln();
        dst[i * 2] = lon * WGS84_RADIUS_X;
        dst[i * 2 + 1] = y * WGS84_RADIUS_X;
    }
    count
}

/// Batch WGS84 geodetic (lon_rad, lat_rad, height_m) to ECEF (x, y, z) meters in f64.
#[wasm_bindgen]
pub unsafe fn batch_geodetic_to_ecef(
    lon_lat_h_ptr: *const f64,
    out_xyz_ptr: *mut f64,
    count: usize,
) -> usize {
    if count == 0 || lon_lat_h_ptr.is_null() || out_xyz_ptr.is_null() {
        return 0;
    }
    let src = unsafe { core::slice::from_raw_parts(lon_lat_h_ptr, count * 3) };
    let dst = unsafe { core::slice::from_raw_parts_mut(out_xyz_ptr, count * 3) };
    for i in 0..count {
        let lon = src[i * 3];
        let lat = src[i * 3 + 1];
        let h = src[i * 3 + 2];
        let cos_lat = lat.cos();
        let nx = cos_lat * lon.cos();
        let ny = cos_lat * lon.sin();
        let nz = lat.sin();
        let kx = WGS84_RADII_SQ_X * nx;
        let ky = WGS84_RADII_SQ_Y * ny;
        let kz = WGS84_RADII_SQ_Z * nz;
        let gamma = (nx * kx + ny * ky + nz * kz).sqrt();
        let inv_gamma = if gamma > 1.0e-12 { 1.0 / gamma } else { 0.0 };
        dst[i * 3] = kx * inv_gamma + h * nx;
        dst[i * 3 + 1] = ky * inv_gamma + h * ny;
        dst[i * 3 + 2] = kz * inv_gamma + h * nz;
    }
    count
}
