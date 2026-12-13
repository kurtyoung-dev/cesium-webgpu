//! Pure-Rust 16x16 spatial triangle acceleration grid for
//! `QuantizedMeshTerrainData.interpolateHeight`.

use wasm_bindgen::prelude::*;

const GRID_DIM: usize = 16;
const NUM_CELLS: usize = GRID_DIM * GRID_DIM; // 256
const MAX_SHORT_F64: f64 = 32767.0;
const ERR_SENTINEL: u32 = 0xffff_ffff;

#[inline(always)]
fn uv_to_cell(coord_u16: u16) -> usize {
    let c = ((coord_u16 as usize) * GRID_DIM) / 32768;
    if c >= GRID_DIM {
        GRID_DIM - 1
    } else {
        c
    }
}

#[inline(always)]
fn uv_f64_to_cell(coord: f64) -> usize {
    if !(coord > 0.0) {
        return 0;
    }
    let c = ((coord * (GRID_DIM as f64)) / 32768.0) as usize;
    if c >= GRID_DIM {
        GRID_DIM - 1
    } else {
        c
    }
}

/// Build a 16x16 CSR spatial acceleration grid over quantized-mesh triangles.
/// - `u_ptr`, `v_ptr`: decoded quantized `Uint16Array` coordinates in `[0..32767]`.
/// - `indices_ptr`: `u32` triangle vertex indices (`index_count` is a multiple of 3).
/// - `out_cell_offsets_ptr`: `257` `u32` prefix-sum offsets (`NUM_CELLS + 1`).
/// - `out_tri_list_ptr`: output flat triangle-index array of capacity `max_tri_entries`.
/// Returns total `tri_list` entries written, or `0xFFFF_FFFF` if `max_tri_entries` is too small.
#[wasm_bindgen]
pub unsafe fn build_terrain_height_grid_16x16(
    u_ptr: *const u16,
    v_ptr: *const u16,
    vertex_count: u32,
    indices_ptr: *const u32,
    index_count: u32,
    out_cell_offsets_ptr: *mut u32,
    out_tri_list_ptr: *mut u32,
    max_tri_entries: u32,
) -> u32 {
    let n_verts = vertex_count as usize;
    let n_idx = index_count as usize;
    if out_cell_offsets_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let offsets = unsafe { core::slice::from_raw_parts_mut(out_cell_offsets_ptr, NUM_CELLS + 1) };
    if n_verts == 0 || n_idx < 3 {
        offsets.fill(0);
        return 0;
    }
    if u_ptr.is_null() || v_ptr.is_null() || indices_ptr.is_null() {
        return ERR_SENTINEL;
    }

    let u_buf = unsafe { core::slice::from_raw_parts(u_ptr, n_verts) };
    let v_buf = unsafe { core::slice::from_raw_parts(v_ptr, n_verts) };
    let indices = unsafe { core::slice::from_raw_parts(indices_ptr, n_idx) };
    let n_tris = n_idx / 3;

    let mut counts = [0u32; NUM_CELLS];
    for t in 0..n_tris {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        if i0 >= n_verts || i1 >= n_verts || i2 >= n_verts {
            continue;
        }
        let min_u = u_buf[i0].min(u_buf[i1]).min(u_buf[i2]);
        let max_u = u_buf[i0].max(u_buf[i1]).max(u_buf[i2]);
        let min_v = v_buf[i0].min(v_buf[i1]).min(v_buf[i2]);
        let max_v = v_buf[i0].max(v_buf[i1]).max(v_buf[i2]);

        let c_min_x = uv_to_cell(min_u);
        let c_max_x = uv_to_cell(max_u);
        let c_min_y = uv_to_cell(min_v);
        let c_max_y = uv_to_cell(max_v);

        for cy in c_min_y..=c_max_y {
            let row_off = cy * GRID_DIM;
            for cx in c_min_x..=c_max_x {
                counts[row_off + cx] += 1;
            }
        }
    }

    offsets[0] = 0;
    for c in 0..NUM_CELLS {
        offsets[c + 1] = offsets[c] + counts[c];
    }
    let total_entries = offsets[NUM_CELLS];
    if total_entries > max_tri_entries || out_tri_list_ptr.is_null() {
        return if out_tri_list_ptr.is_null() && max_tri_entries == 0 {
            total_entries
        } else {
            ERR_SENTINEL
        };
    }

    let tri_list = unsafe { core::slice::from_raw_parts_mut(out_tri_list_ptr, total_entries as usize) };
    let mut cursors = [0u32; NUM_CELLS];
    cursors.copy_from_slice(&offsets[..NUM_CELLS]);

    for t in 0..n_tris {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        if i0 >= n_verts || i1 >= n_verts || i2 >= n_verts {
            continue;
        }
        let min_u = u_buf[i0].min(u_buf[i1]).min(u_buf[i2]);
        let max_u = u_buf[i0].max(u_buf[i1]).max(u_buf[i2]);
        let min_v = v_buf[i0].min(v_buf[i1]).min(v_buf[i2]);
        let max_v = v_buf[i0].max(v_buf[i1]).max(v_buf[i2]);

        let c_min_x = uv_to_cell(min_u);
        let c_max_x = uv_to_cell(max_u);
        let c_min_y = uv_to_cell(min_v);
        let c_max_y = uv_to_cell(max_v);

        for cy in c_min_y..=c_max_y {
            let row_off = cy * GRID_DIM;
            for cx in c_min_x..=c_max_x {
                let cell = row_off + cx;
                let dst = cursors[cell] as usize;
                tri_list[dst] = t as u32;
                cursors[cell] += 1;
            }
        }
    }

    total_entries
}

/// Evaluate exact barycentric terrain height over a batch of `(u, v)` queries in `[0..32767]`
/// using a prebuilt 16x16 CSR spatial acceleration grid. Writes `f64::NAN` for any query
/// point outside all triangles.
#[wasm_bindgen]
pub unsafe fn query_terrain_height_grid_batch(
    u_ptr: *const u16,
    v_ptr: *const u16,
    h_ptr: *const u16,
    vertex_count: u32,
    indices_ptr: *const u32,
    index_count: u32,
    cell_offsets_ptr: *const u32,
    tri_list_ptr: *const u32,
    tri_list_len: u32,
    min_height: f64,
    max_height: f64,
    query_uv_ptr: *const f64,
    query_count: u32,
    out_heights_ptr: *mut f64,
) -> u32 {
    let q_count = query_count as usize;
    if q_count == 0 {
        return 0;
    }
    if u_ptr.is_null()
        || v_ptr.is_null()
        || h_ptr.is_null()
        || indices_ptr.is_null()
        || cell_offsets_ptr.is_null()
        || query_uv_ptr.is_null()
        || out_heights_ptr.is_null()
    {
        return ERR_SENTINEL;
    }

    let n_verts = vertex_count as usize;
    let n_idx = index_count as usize;
    let n_tris = n_idx / 3;
    let u_buf = unsafe { core::slice::from_raw_parts(u_ptr, n_verts) };
    let v_buf = unsafe { core::slice::from_raw_parts(v_ptr, n_verts) };
    let h_buf = unsafe { core::slice::from_raw_parts(h_ptr, n_verts) };
    let indices = unsafe { core::slice::from_raw_parts(indices_ptr, n_idx) };
    let offsets = unsafe { core::slice::from_raw_parts(cell_offsets_ptr, NUM_CELLS + 1) };
    let tri_list: &[u32] = if tri_list_len > 0 && !tri_list_ptr.is_null() {
        unsafe { core::slice::from_raw_parts(tri_list_ptr, tri_list_len as usize) }
    } else {
        &[]
    };
    let queries = unsafe { core::slice::from_raw_parts(query_uv_ptr, q_count * 2) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_heights_ptr, q_count) };
    let height_span = max_height - min_height;

    for q in 0..q_count {
        let u = queries[q * 2];
        let v = queries[q * 2 + 1];
        let cx = uv_f64_to_cell(u);
        let cy = uv_f64_to_cell(v);
        let cell = cy * GRID_DIM + cx;
        let end = (offsets[cell + 1] as usize).min(tri_list.len());
        let start = (offsets[cell] as usize).min(end);

        let mut hit_height = f64::NAN;
        for &tri_u32 in &tri_list[start..end] {
            let tri = tri_u32 as usize;
            if tri >= n_tris {
                continue;
            }
            let i0 = indices[tri * 3] as usize;
            let i1 = indices[tri * 3 + 1] as usize;
            let i2 = indices[tri * 3 + 2] as usize;
            if i0 >= n_verts || i1 >= n_verts || i2 >= n_verts {
                continue;
            }

            let u0 = u_buf[i0] as f64;
            let u1 = u_buf[i1] as f64;
            let u2 = u_buf[i2] as f64;
            let v0 = v_buf[i0] as f64;
            let v1 = v_buf[i1] as f64;
            let v2 = v_buf[i2] as f64;

            let min_u = u0.min(u1).min(u2);
            let max_u = u0.max(u1).max(u2);
            let min_v = v0.min(v1).min(v2);
            let max_v = v0.max(v1).max(v2);
            if u < min_u || u > max_u || v < min_v || v > max_v {
                continue;
            }

            // Matches Cesium Intersections2D.computeBarycentricCoordinates
            let x1mx3 = u0 - u2;
            let x3mx2 = u2 - u1;
            let y2my3 = v1 - v2;
            let y1my3 = v0 - v2;
            let det = y2my3 * x1mx3 + x3mx2 * y1my3;
            if det.abs() <= 1.0e-30 {
                continue;
            }
            let ymy3 = v - v2;
            let xmx3 = u - u2;
            let l0 = (y2my3 * xmx3 + x3mx2 * ymy3) / det;
            let l1 = (-y1my3 * xmx3 + x1mx3 * ymy3) / det;
            let l2 = 1.0 - l0 - l1;
            if l0 >= -1.0e-15 && l1 >= -1.0e-15 && l2 >= -1.0e-15 {
                let qh = l0 * (h_buf[i0] as f64)
                    + l1 * (h_buf[i1] as f64)
                    + l2 * (h_buf[i2] as f64);
                hit_height = min_height + (qh / MAX_SHORT_F64) * height_span;
                break;
            }
        }
        out[q] = hit_height;
    }

    q_count as u32
}
