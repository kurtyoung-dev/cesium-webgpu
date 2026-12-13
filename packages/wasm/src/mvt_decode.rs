//! Pure-Rust WASM SIMD/scalar Mapbox Vector Tile (MVT) PBF varint/geometry decoder,
//! polygon earcut triangulator, and Web Mercator tile-local-to-ECEF-RTC converter.

use wasm_bindgen::prelude::*;

const ERR_SENTINEL: u32 = 0xffff_ffff;

#[inline(always)]
fn zigzag_i32(n: u32) -> i32 {
    ((n >> 1) as i32) ^ -((n & 1) as i32)
}

/// Decode a contiguous slice of protobuf uint32 varints into `out_u32`.
/// Returns the number of decoded `u32` values, or `0xFFFF_FFFF` on malformed input
/// or output capacity overflow.
#[wasm_bindgen]
pub unsafe fn mvt_decode_varints(
    bytes_ptr: *const u8,
    byte_len: u32,
    out_u32_ptr: *mut u32,
    max_out: u32,
) -> u32 {
    let len = byte_len as usize;
    let cap = max_out as usize;
    if len == 0 {
        return 0;
    }
    if bytes_ptr.is_null() || out_u32_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let bytes = unsafe { core::slice::from_raw_parts(bytes_ptr, len) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_u32_ptr, cap) };

    let mut pos = 0usize;
    let mut count = 0usize;
    while pos < len {
        if count >= cap {
            return ERR_SENTINEL;
        }
        let b0 = bytes[pos] as u64;
        pos += 1;
        if (b0 & 0x80) == 0 {
            out[count] = b0 as u32;
            count += 1;
            continue;
        }
        let mut acc = b0 & 0x7f;
        let mut shift = 7u32;
        let mut ok = false;
        for _ in 1..5 {
            if pos >= len {
                return ERR_SENTINEL;
            }
            let b = bytes[pos] as u64;
            pos += 1;
            acc |= (b & 0x7f) << shift;
            if (b & 0x80) == 0 {
                ok = true;
                break;
            }
            shift += 7;
        }
        if !ok || acc > 0xffff_ffff {
            return ERR_SENTINEL;
        }
        out[count] = acc as u32;
        count += 1;
    }

    count as u32
}

/// Decode MVT geometry command integers (`MoveTo=1`, `LineTo=2`, `ClosePath=7`)
/// into flat `(x, y)` `i32` pairs and part-end offsets.
/// `out_counts_ptr` must point to at least 2 `u32` words (`[point_count, part_count]`).
/// Returns `point_count`, or `0xFFFF_FFFF` on overflow.
#[wasm_bindgen]
pub unsafe fn mvt_decode_geometry_commands(
    cmds_ptr: *const u32,
    cmd_len: u32,
    geom_type: u32,
    out_xy_ptr: *mut i32,
    max_pts: u32,
    out_part_ends_ptr: *mut u32,
    max_parts: u32,
    out_counts_ptr: *mut u32,
) -> u32 {
    let n_cmds = cmd_len as usize;
    let pt_cap = max_pts as usize;
    let part_cap = max_parts as usize;
    if out_counts_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let counts_out = unsafe { core::slice::from_raw_parts_mut(out_counts_ptr, 2) };
    counts_out[0] = 0;
    counts_out[1] = 0;
    if n_cmds == 0 || geom_type == 0 || geom_type > 3 {
        return 0;
    }
    if cmds_ptr.is_null() || out_xy_ptr.is_null() || out_part_ends_ptr.is_null() {
        return ERR_SENTINEL;
    }

    let cmds = unsafe { core::slice::from_raw_parts(cmds_ptr, n_cmds) };
    let out_xy = unsafe { core::slice::from_raw_parts_mut(out_xy_ptr, pt_cap * 2) };
    let out_parts = unsafe { core::slice::from_raw_parts_mut(out_part_ends_ptr, part_cap) };

    let mut i = 0usize;
    let mut x = 0i32;
    let mut y = 0i32;
    let mut pt_idx = 0usize;
    let mut part_idx = 0usize;

    if geom_type == 1 {
        while i < n_cmds {
            let cmd = cmds[i];
            i += 1;
            let cmd_id = cmd & 0x7;
            let count = (cmd >> 3) as usize;
            if cmd_id == 1 {
                for _ in 0..count {
                    if i + 1 >= n_cmds || pt_idx >= pt_cap || part_idx >= part_cap {
                        return ERR_SENTINEL;
                    }
                    x = x.wrapping_add(zigzag_i32(cmds[i]));
                    y = y.wrapping_add(zigzag_i32(cmds[i + 1]));
                    i += 2;
                    out_xy[pt_idx * 2] = x;
                    out_xy[pt_idx * 2 + 1] = y;
                    pt_idx += 1;
                    out_parts[part_idx] = pt_idx as u32;
                    part_idx += 1;
                }
            }
        }
    } else if geom_type == 2 {
        let mut open_start: Option<usize> = None;
        while i < n_cmds {
            let cmd = cmds[i];
            i += 1;
            let cmd_id = cmd & 0x7;
            let count = (cmd >> 3) as usize;
            if cmd_id == 1 {
                if open_start.is_some() {
                    if part_idx >= part_cap {
                        return ERR_SENTINEL;
                    }
                    out_parts[part_idx] = pt_idx as u32;
                    part_idx += 1;
                }
                if i + 1 >= n_cmds || pt_idx >= pt_cap {
                    return ERR_SENTINEL;
                }
                open_start = Some(pt_idx);
                x = x.wrapping_add(zigzag_i32(cmds[i]));
                y = y.wrapping_add(zigzag_i32(cmds[i + 1]));
                i += 2;
                out_xy[pt_idx * 2] = x;
                out_xy[pt_idx * 2 + 1] = y;
                pt_idx += 1;
            } else if cmd_id == 2 && open_start.is_some() {
                for _ in 0..count {
                    if i + 1 >= n_cmds || pt_idx >= pt_cap {
                        return ERR_SENTINEL;
                    }
                    x = x.wrapping_add(zigzag_i32(cmds[i]));
                    y = y.wrapping_add(zigzag_i32(cmds[i + 1]));
                    i += 2;
                    out_xy[pt_idx * 2] = x;
                    out_xy[pt_idx * 2 + 1] = y;
                    pt_idx += 1;
                }
            }
        }
        if open_start.is_some() {
            if part_idx >= part_cap {
                return ERR_SENTINEL;
            }
            out_parts[part_idx] = pt_idx as u32;
            part_idx += 1;
        }
    } else if geom_type == 3 {
        let mut ring_start: Option<usize> = None;
        while i < n_cmds {
            let cmd = cmds[i];
            i += 1;
            let cmd_id = cmd & 0x7;
            let count = (cmd >> 3) as usize;
            if cmd_id == 1 {
                if ring_start.is_some() {
                    if part_idx >= part_cap {
                        return ERR_SENTINEL;
                    }
                    out_parts[part_idx] = pt_idx as u32;
                    part_idx += 1;
                }
                if i + 1 >= n_cmds || pt_idx >= pt_cap {
                    return ERR_SENTINEL;
                }
                ring_start = Some(pt_idx);
                x = x.wrapping_add(zigzag_i32(cmds[i]));
                y = y.wrapping_add(zigzag_i32(cmds[i + 1]));
                i += 2;
                out_xy[pt_idx * 2] = x;
                out_xy[pt_idx * 2 + 1] = y;
                pt_idx += 1;
            } else if cmd_id == 2 && ring_start.is_some() {
                for _ in 0..count {
                    if i + 1 >= n_cmds || pt_idx >= pt_cap {
                        return ERR_SENTINEL;
                    }
                    x = x.wrapping_add(zigzag_i32(cmds[i]));
                    y = y.wrapping_add(zigzag_i32(cmds[i + 1]));
                    i += 2;
                    out_xy[pt_idx * 2] = x;
                    out_xy[pt_idx * 2 + 1] = y;
                    pt_idx += 1;
                }
            } else if cmd_id == 7 {
                if let Some(start_idx) = ring_start {
                    if pt_idx > start_idx {
                        if pt_idx >= pt_cap || part_idx >= part_cap {
                            return ERR_SENTINEL;
                        }
                        out_xy[pt_idx * 2] = out_xy[start_idx * 2];
                        out_xy[pt_idx * 2 + 1] = out_xy[start_idx * 2 + 1];
                        pt_idx += 1;
                        out_parts[part_idx] = pt_idx as u32;
                        part_idx += 1;
                        ring_start = None;
                    }
                }
            }
        }
        if ring_start.is_some() {
            if part_idx >= part_cap {
                return ERR_SENTINEL;
            }
            out_parts[part_idx] = pt_idx as u32;
            part_idx += 1;
        }
    }

    counts_out[0] = pt_idx as u32;
    counts_out[1] = part_idx as u32;
    pt_idx as u32
}

#[inline(always)]
fn cross_2d(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64) -> f64 {
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

#[inline(always)]
fn point_in_tri(
    px: f64,
    py: f64,
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
) -> bool {
    let c1 = cross_2d(ax, ay, bx, by, px, py);
    let c2 = cross_2d(bx, by, cx, cy, px, py);
    let c3 = cross_2d(cx, cy, ax, ay, px, py);
    (c1 >= -1e-12 && c2 >= -1e-12 && c3 >= -1e-12)
        || (c1 <= 1e-12 && c2 <= 1e-12 && c3 <= 1e-12)
}

/// Triangulate a simple 2D polygon (with optional holes bridged via rightmost-vertex
/// visibility) into triangle indices. Returns number of indices written (`3 * num_tris`),
/// or `0xFFFF_FFFF` if degenerate/unsupported so caller can fall back cleanly.
#[wasm_bindgen]
pub unsafe fn mvt_earcut_polygon(
    xy_ptr: *const f64,
    vertex_count: u32,
    hole_indices_ptr: *const u32,
    hole_count: u32,
    out_indices_ptr: *mut u32,
    max_indices: u32,
) -> u32 {
    let n_verts = vertex_count as usize;
    let n_holes = hole_count as usize;
    if n_verts < 3 {
        return 0;
    }
    if xy_ptr.is_null() || out_indices_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let xy = unsafe { core::slice::from_raw_parts(xy_ptr, n_verts * 2) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_indices_ptr, max_indices as usize) };

    let holes: &[u32] = if n_holes > 0 && !hole_indices_ptr.is_null() {
        unsafe { core::slice::from_raw_parts(hole_indices_ptr, n_holes) }
    } else {
        &[]
    };

    let outer_end = if !holes.is_empty() {
        (holes[0] as usize).min(n_verts)
    } else {
        n_verts
    };
    if outer_end < 3 {
        return 0;
    }

    let mut ring: Vec<usize> = Vec::with_capacity(n_verts + n_holes * 2);
    for idx in 0..outer_end {
        ring.push(idx);
    }
    if ring.len() >= 2 {
        let first = ring[0];
        let last = *ring.last().unwrap();
        if (xy[first * 2] - xy[last * 2]).abs() < 1e-12
            && (xy[first * 2 + 1] - xy[last * 2 + 1]).abs() < 1e-12
        {
            ring.pop();
        }
    }

    let signed_area = |indices: &[usize]| -> f64 {
        let mut area = 0.0;
        let m = indices.len();
        for k in 0..m {
            let a = indices[k];
            let b = indices[(k + 1) % m];
            area += xy[a * 2] * xy[b * 2 + 1] - xy[b * 2] * xy[a * 2 + 1];
        }
        0.5 * area
    };

    if signed_area(&ring) < 0.0 {
        ring.reverse();
    }

    // Bridge holes in decreasing X order of each hole's rightmost vertex.
    if !holes.is_empty() {
        let mut hole_ranges: Vec<(f64, usize, Vec<usize>)> = Vec::with_capacity(holes.len());
        for h in 0..holes.len() {
            let start = (holes[h] as usize).min(n_verts);
            let end = if h + 1 < holes.len() {
                (holes[h + 1] as usize).min(n_verts)
            } else {
                n_verts
            };
            if end <= start + 2 {
                continue;
            }
            let mut h_ring: Vec<usize> = (start..end).collect();
            if h_ring.len() >= 2 {
                let f = h_ring[0];
                let l = *h_ring.last().unwrap();
                if (xy[f * 2] - xy[l * 2]).abs() < 1e-12
                    && (xy[f * 2 + 1] - xy[l * 2 + 1]).abs() < 1e-12
                {
                    h_ring.pop();
                }
            }
            if h_ring.len() < 3 {
                continue;
            }
            if signed_area(&h_ring) > 0.0 {
                h_ring.reverse();
            }
            let mut max_x = f64::NEG_INFINITY;
            let mut max_pos = 0usize;
            for (pos, &vi) in h_ring.iter().enumerate() {
                if xy[vi * 2] > max_x {
                    max_x = xy[vi * 2];
                    max_pos = pos;
                }
            }
            hole_ranges.push((max_x, max_pos, h_ring));
        }
        hole_ranges.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(core::cmp::Ordering::Equal));

        for (_hx_max, h_pos, h_ring) in hole_ranges {
            let hv = h_ring[h_pos];
            let hx = xy[hv * 2];
            let hy = xy[hv * 2 + 1];
            let mut best_outer_pos: Option<usize> = None;
            let mut best_dist = f64::INFINITY;
            for opos in 0..ring.len() {
                let ov = ring[opos];
                let ox = xy[ov * 2];
                let oy = xy[ov * 2 + 1];
                if ox < hx - 1e-12 {
                    continue;
                }
                let d = (ox - hx).hypot(oy - hy);
                if d < best_dist {
                    best_dist = d;
                    best_outer_pos = Some(opos);
                }
            }
            let Some(opos) = best_outer_pos else {
                return ERR_SENTINEL;
            };
            let bridge_outer = ring[opos];
            let mut spliced = Vec::with_capacity(ring.len() + h_ring.len() + 2);
            spliced.extend_from_slice(&ring[..=opos]);
            for k in 0..h_ring.len() {
                spliced.push(h_ring[(h_pos + k) % h_ring.len()]);
            }
            spliced.push(hv);
            spliced.push(bridge_outer);
            if opos + 1 < ring.len() {
                spliced.extend_from_slice(&ring[opos + 1..]);
            }
            ring = spliced;
        }
    }

    let mut out_len = 0usize;
    let mut guard = ring.len() * ring.len() + 16;
    let mut idx = 0usize;
    while ring.len() > 3 {
        if guard == 0 {
            return ERR_SENTINEL;
        }
        guard -= 1;
        let m = ring.len();
        let prev = ring[(idx + m - 1) % m];
        let curr = ring[idx % m];
        let next = ring[(idx + 1) % m];

        let ax = xy[prev * 2];
        let ay = xy[prev * 2 + 1];
        let bx = xy[curr * 2];
        let by = xy[curr * 2 + 1];
        let cx = xy[next * 2];
        let cy = xy[next * 2 + 1];

        let area2 = cross_2d(ax, ay, bx, by, cx, cy);
        if area2 > 1e-12 {
            let mut contains_any = false;
            for &vi in &ring {
                if vi == prev || vi == curr || vi == next {
                    continue;
                }
                let px = xy[vi * 2];
                let py = xy[vi * 2 + 1];
                if (px - ax).abs() < 1e-12 && (py - ay).abs() < 1e-12 {
                    continue;
                }
                if (px - bx).abs() < 1e-12 && (py - by).abs() < 1e-12 {
                    continue;
                }
                if (px - cx).abs() < 1e-12 && (py - cy).abs() < 1e-12 {
                    continue;
                }
                if point_in_tri(px, py, ax, ay, bx, by, cx, cy) {
                    contains_any = true;
                    break;
                }
            }
            if !contains_any {
                if out_len + 3 > max_indices as usize {
                    return ERR_SENTINEL;
                }
                out[out_len] = prev as u32;
                out[out_len + 1] = curr as u32;
                out[out_len + 2] = next as u32;
                out_len += 3;
                ring.remove(idx % m);
                if idx >= ring.len() {
                    idx = 0;
                }
                continue;
            }
        }
        idx = (idx + 1) % ring.len();
    }

    if ring.len() == 3 {
        if out_len + 3 > max_indices as usize {
            return ERR_SENTINEL;
        }
        out[out_len] = ring[0] as u32;
        out[out_len + 1] = ring[1] as u32;
        out[out_len + 2] = ring[2] as u32;
        out_len += 3;
    }

    out_len as u32
}

/// Project Web Mercator MVT tile-local integer `(x, y)` coordinates in `[0..extent]`
/// directly into tile-center-relative (`RTC`) `Float32Array` ECEF coordinates.
#[wasm_bindgen]
pub unsafe fn mvt_project_tile_coords_rtc(
    xy_ptr: *const i32,
    vertex_count: u32,
    extent: f64,
    tile_x: u32,
    tile_y: u32,
    tile_z: u32,
    origin_x: f64,
    origin_y: f64,
    origin_z: f64,
    rsq_x: f64,
    rsq_y: f64,
    rsq_z: f64,
    height: f64,
    out_rtc_f32_ptr: *mut f32,
) -> u32 {
    let count = vertex_count as usize;
    if count == 0 {
        return 0;
    }
    if xy_ptr.is_null() || out_rtc_f32_ptr.is_null() || extent <= 0.0 {
        return ERR_SENTINEL;
    }
    let xy = unsafe { core::slice::from_raw_parts(xy_ptr, count * 2) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_rtc_f32_ptr, count * 3) };

    let tiles_at_zoom = (1u64 << tile_z.min(30)) as f64;
    let inv_extent = 1.0 / extent;
    let pi = core::f64::consts::PI;
    let two_pi = pi * 2.0;

    for i in 0..count {
        let tx = (tile_x as f64 + (xy[i * 2] as f64) * inv_extent) / tiles_at_zoom;
        let ty = (tile_y as f64 + (xy[i * 2 + 1] as f64) * inv_extent) / tiles_at_zoom;

        let lon = tx * two_pi - pi;
        let merc_n = pi - two_pi * ty;
        let lat = merc_n.sinh().atan();

        let (sin_lat, cos_lat) = lat.sin_cos();
        let (sin_lon, cos_lon) = lon.sin_cos();
        let nx = cos_lat * cos_lon;
        let ny = cos_lat * sin_lon;
        let nz = sin_lat;

        let kx = rsq_x * nx;
        let ky = rsq_y * ny;
        let kz = rsq_z * nz;
        let gamma = (nx * kx + ny * ky + nz * kz).sqrt();

        let wx = kx / gamma + nx * height;
        let wy = ky / gamma + ny * height;
        let wz = kz / gamma + nz * height;

        out[i * 3] = (wx - origin_x) as f32;
        out[i * 3 + 1] = (wy - origin_y) as f32;
        out[i * 3 + 2] = (wz - origin_z) as f32;
    }

    count as u32
}
