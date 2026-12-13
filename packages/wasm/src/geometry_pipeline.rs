//! Pure-Rust WASM geometry pipeline kernels:
//! - Sander-Nehab-Barczak `Tipsify` post-vertex-cache triangle index optimization
//! - Pre-vertex-shader linear vertex cache remap (`reorderForPreVertexCache`)
//! - Cesium `AttributeCompression` oct-encoded normal/tangent/bitangent + 12-bit UV packing

use wasm_bindgen::prelude::*;

const ERR_SENTINEL: u32 = 0xffff_ffff;

/// Optimize triangle indices for the GPU post-transform vertex cache using
/// Sander, Nehab, and Barczak's linear-time Tipsify algorithm over flat CSR arrays.
/// Returns `index_count` on success, or `0xFFFF_FFFF` on invalid arguments.
#[wasm_bindgen]
pub unsafe fn tipsify_indices(
    indices_ptr: *const u32,
    index_count: u32,
    vertex_count: u32,
    cache_size: u32,
    out_indices_ptr: *mut u32,
) -> u32 {
    let n_idx = index_count as usize;
    if n_idx == 0 {
        return 0;
    }
    if n_idx < 3 || n_idx % 3 != 0 || cache_size < 3 || indices_ptr.is_null() || out_indices_ptr.is_null() {
        return ERR_SENTINEL;
    }

    let indices = unsafe { core::slice::from_raw_parts(indices_ptr, n_idx) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_indices_ptr, n_idx) };

    let mut max_v = vertex_count as usize;
    if max_v == 0 {
        let mut m = 0u32;
        for &v in indices {
            if v > m {
                m = v;
            }
        }
        max_v = (m as usize) + 1;
    } else {
        for &v in indices {
            if (v as usize) >= max_v {
                max_v = (v as usize) + 1;
            }
        }
    }

    let n_tris = n_idx / 3;
    let mut live_tris = vec![0u32; max_v];
    for &v in indices {
        live_tris[v as usize] += 1;
    }

    let mut offsets = vec![0u32; max_v + 1];
    for v in 0..max_v {
        offsets[v + 1] = offsets[v] + live_tris[v];
    }

    let mut cursor_build = offsets[..max_v].to_vec();
    let mut vert_tris = vec![0u32; n_idx];
    for t in 0..n_tris {
        let base = t * 3;
        for j in 0..3 {
            let v = indices[base + j] as usize;
            let dst = cursor_build[v] as usize;
            vert_tris[dst] = t as u32;
            cursor_build[v] += 1;
        }
    }

    let mut time_stamps = vec![0u32; max_v];
    let mut emitted = vec![0u8; n_tris];
    let mut dead_end: Vec<u32> = Vec::with_capacity(n_idx);
    let mut one_ring: Vec<u32> = Vec::with_capacity(64);

    let k_cache = cache_size;
    let mut s: u32 = k_cache + 1;
    let mut scan_cursor: usize = 1;
    let mut f: Option<usize> = Some(0);
    let mut out_pos = 0usize;

    while let Some(curr_v) = f {
        one_ring.clear();
        let start = offsets[curr_v] as usize;
        let end = offsets[curr_v + 1] as usize;
        for &tri_u32 in &vert_tris[start..end] {
            let tri = tri_u32 as usize;
            if emitted[tri] == 0 {
                emitted[tri] = 1;
                let base = tri * 3;
                for j in 0..3 {
                    let v = indices[base + j];
                    let vu = v as usize;
                    one_ring.push(v);
                    dead_end.push(v);
                    out[out_pos] = v;
                    out_pos += 1;
                    live_tris[vu] -= 1;
                    if s.wrapping_sub(time_stamps[vu]) > k_cache {
                        time_stamps[vu] = s;
                        s += 1;
                    }
                }
            }
        }

        let mut next_n: Option<usize> = None;
        let mut best_priority: i64 = -1;
        for &cand_u32 in &one_ring {
            let cand = cand_u32 as usize;
            let live = live_tris[cand];
            if live > 0 {
                let dt = s.wrapping_sub(time_stamps[cand]);
                let p: i64 = if dt + 2 * live <= k_cache {
                    dt as i64
                } else {
                    0
                };
                if p > best_priority || best_priority == -1 {
                    best_priority = p;
                    next_n = Some(cand);
                }
            }
        }

        if next_n.is_none() {
            while let Some(d_u32) = dead_end.pop() {
                let d = d_u32 as usize;
                if live_tris[d] > 0 {
                    next_n = Some(d);
                    break;
                }
            }
        }
        if next_n.is_none() {
            while scan_cursor < max_v {
                let c = scan_cursor;
                scan_cursor += 1;
                if live_tris[c] > 0 {
                    next_n = Some(c);
                    break;
                }
            }
        }
        f = next_n;
    }

    out_pos as u32
}

/// Compute `GeometryPipeline.reorderForPreVertexCache` index remapping and `old -> new`
/// cross-reference table (`-1` for unreferenced vertices). Returns `next_index` (the
/// number of unique referenced vertices), or `0xFFFF_FFFF` on invalid input.
#[wasm_bindgen]
pub unsafe fn reorder_pre_vertex_cache(
    indices_ptr: *const u32,
    index_count: u32,
    vertex_count: u32,
    out_indices_ptr: *mut u32,
    out_old_to_new_ptr: *mut i32,
) -> u32 {
    let n_idx = index_count as usize;
    let n_verts = vertex_count as usize;
    if n_idx == 0 || n_verts == 0 {
        return 0;
    }
    if indices_ptr.is_null() || out_indices_ptr.is_null() || out_old_to_new_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let indices = unsafe { core::slice::from_raw_parts(indices_ptr, n_idx) };
    let out_indices = unsafe { core::slice::from_raw_parts_mut(out_indices_ptr, n_idx) };
    let old_to_new = unsafe { core::slice::from_raw_parts_mut(out_old_to_new_ptr, n_verts) };

    old_to_new.fill(-1);
    let mut next_index: i32 = 0;
    for i in 0..n_idx {
        let orig = indices[i] as usize;
        if orig >= n_verts {
            return ERR_SENTINEL;
        }
        let mapped = old_to_new[orig];
        if mapped != -1 {
            out_indices[i] = mapped as u32;
        } else {
            old_to_new[orig] = next_index;
            out_indices[i] = next_index as u32;
            next_index += 1;
        }
    }

    next_index as u32
}

#[inline(always)]
fn sign_not_zero(v: f64) -> f64 {
    if v < 0.0 {
        -1.0
    } else {
        1.0
    }
}

#[inline(always)]
fn to_snorm_u8(v: f64) -> f64 {
    let clamped = v.clamp(-1.0, 1.0);
    ((clamped * 0.5 + 0.5) * 255.0).round()
}

#[inline(always)]
fn oct_encode_pair(vx: f64, vy: f64, vz: f64) -> (f64, f64) {
    let denom = vx.abs() + vy.abs() + vz.abs();
    if denom == 0.0 {
        return (128.0, 128.0);
    }
    let mut rx = vx / denom;
    let mut ry = vy / denom;
    if vz < 0.0 {
        let ox = rx;
        let oy = ry;
        rx = (1.0 - oy.abs()) * sign_not_zero(ox);
        ry = (1.0 - ox.abs()) * sign_not_zero(oy);
    }
    (to_snorm_u8(rx), to_snorm_u8(ry))
}

#[inline(always)]
fn oct_encode_float(vx: f64, vy: f64, vz: f64) -> f32 {
    let (ex, ey) = oct_encode_pair(vx, vy, vz);
    (256.0 * ex + ey) as f32
}

#[inline(always)]
fn compress_uv(u: f64, v: f64) -> f32 {
    let x = (u * 4095.0) as i32;
    let y = (v * 4095.0) as i32;
    (4096.0 * (x as f64) + (y as f64)) as f32
}

/// Bitflags for `compress_normals_and_st`:
/// - bit 0 (`1`): `has_normal`
/// - bit 1 (`2`): `has_st`
/// - bit 2 (`4`): `has_tangent`
/// - bit 3 (`8`): `has_bitangent`
/// Produces the exact `Float32Array` layout of `GeometryPipeline.compressVertices`.
/// Returns total `f32` elements written, or `0xFFFF_FFFF` on invalid parameters.
#[wasm_bindgen]
pub unsafe fn compress_normals_and_st(
    normals_ptr: *const f32,
    st_ptr: *const f32,
    tangents_ptr: *const f32,
    bitangents_ptr: *const f32,
    vertex_count: u32,
    flags: u32,
    out_compressed_ptr: *mut f32,
) -> u32 {
    let n = vertex_count as usize;
    let has_normal = (flags & 1) != 0;
    let has_st = (flags & 2) != 0;
    let has_tangent = (flags & 4) != 0;
    let has_bitangent = (flags & 8) != 0;

    if n == 0 || (!has_normal && !has_st) {
        return 0;
    }
    if out_compressed_ptr.is_null() {
        return ERR_SENTINEL;
    }
    if (has_normal && normals_ptr.is_null())
        || (has_st && st_ptr.is_null())
        || (has_tangent && tangents_ptr.is_null())
        || (has_bitangent && bitangents_ptr.is_null())
    {
        return ERR_SENTINEL;
    }

    let comps: usize = if has_normal && has_tangent && has_bitangent {
        usize::from(has_st) + 2
    } else {
        usize::from(has_st)
            + usize::from(has_normal)
            + usize::from(has_tangent)
            + usize::from(has_bitangent)
    };
    let total_out = n * comps;

    let normals = if has_normal {
        unsafe { core::slice::from_raw_parts(normals_ptr, n * 3) }
    } else {
        &[]
    };
    let st = if has_st {
        unsafe { core::slice::from_raw_parts(st_ptr, n * 2) }
    } else {
        &[]
    };
    let tangents = if has_tangent {
        unsafe { core::slice::from_raw_parts(tangents_ptr, n * 3) }
    } else {
        &[]
    };
    let bitangents = if has_bitangent {
        unsafe { core::slice::from_raw_parts(bitangents_ptr, n * 3) }
    } else {
        &[]
    };
    let out = unsafe { core::slice::from_raw_parts_mut(out_compressed_ptr, total_out) };

    let mut dst = 0usize;
    for i in 0..n {
        if has_st {
            out[dst] = compress_uv(st[i * 2] as f64, st[i * 2 + 1] as f64);
            dst += 1;
        }
        let i3 = i * 3;
        if has_normal && has_tangent && has_bitangent {
            let e1 = oct_encode_float(
                normals[i3] as f64,
                normals[i3 + 1] as f64,
                normals[i3 + 2] as f64,
            ) as f64;
            let e2 = oct_encode_float(
                tangents[i3] as f64,
                tangents[i3 + 1] as f64,
                tangents[i3 + 2] as f64,
            ) as f64;
            let (e3x, e3y) = oct_encode_pair(
                bitangents[i3] as f64,
                bitangents[i3 + 1] as f64,
                bitangents[i3 + 2] as f64,
            );
            out[dst] = (65536.0 * e3x + e1) as f32;
            out[dst + 1] = (65536.0 * e3y + e2) as f32;
            dst += 2;
        } else {
            if has_normal {
                out[dst] = oct_encode_float(
                    normals[i3] as f64,
                    normals[i3 + 1] as f64,
                    normals[i3 + 2] as f64,
                );
                dst += 1;
            }
            if has_tangent {
                out[dst] = oct_encode_float(
                    tangents[i3] as f64,
                    tangents[i3 + 1] as f64,
                    tangents[i3 + 2] as f64,
                );
                dst += 1;
            }
            if has_bitangent {
                out[dst] = oct_encode_float(
                    bitangents[i3] as f64,
                    bitangents[i3 + 1] as f64,
                    bitangents[i3 + 2] as f64,
                );
                dst += 1;
            }
        }
    }

    dst as u32
}

/// Compute smooth area-weighted vertex normals in `f64` precision matching
/// Cesium `GeometryPipeline.computeNormal` (including opposite-winding fallback
/// to the first incident face normal and `(0, 0, 1)` degenerate fallback).
#[wasm_bindgen]
pub unsafe fn compute_vertex_normals_f64(
    positions_ptr: *const f64,
    vertex_count: u32,
    indices_ptr: *const u32,
    index_count: u32,
    out_normals_ptr: *mut f32,
) -> u32 {
    let n_verts = vertex_count as usize;
    let n_idx = index_count as usize;
    if n_idx == 0 || n_verts == 0 {
        return 0;
    }
    if n_idx % 3 != 0
        || positions_ptr.is_null()
        || indices_ptr.is_null()
        || out_normals_ptr.is_null()
    {
        return ERR_SENTINEL;
    }

    let positions = unsafe { core::slice::from_raw_parts(positions_ptr, n_verts * 3) };
    let indices = unsafe { core::slice::from_raw_parts(indices_ptr, n_idx) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_normals_ptr, n_verts * 3) };

    let mut acc = vec![0.0f64; n_verts * 3];
    let mut first = vec![0.0f64; n_verts * 3];
    let mut has_first = vec![0u8; n_verts];

    for tri in (0..n_idx).step_by(3) {
        let i0 = indices[tri] as usize;
        let i1 = indices[tri + 1] as usize;
        let i2 = indices[tri + 2] as usize;
        if i0 >= n_verts || i1 >= n_verts || i2 >= n_verts {
            continue;
        }
        let p0 = i0 * 3;
        let p1 = i1 * 3;
        let p2 = i2 * 3;

        let e1x = positions[p1] - positions[p0];
        let e1y = positions[p1 + 1] - positions[p0 + 1];
        let e1z = positions[p1 + 2] - positions[p0 + 2];

        let e2x = positions[p2] - positions[p0];
        let e2y = positions[p2 + 1] - positions[p0 + 1];
        let e2z = positions[p2 + 2] - positions[p0 + 2];

        let nx = e1y * e2z - e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y - e1y * e2x;

        for &vi in &[i0, i1, i2] {
            let b = vi * 3;
            acc[b] += nx;
            acc[b + 1] += ny;
            acc[b + 2] += nz;
            if has_first[vi] == 0 {
                first[b] = nx;
                first[b + 1] = ny;
                first[b + 2] = nz;
                has_first[vi] = 1;
            }
        }
    }

    const EPS10: f64 = 1.0e-10;
    for v in 0..n_verts {
        let b = v * 3;
        let mut nx = acc[b];
        let mut ny = acc[b + 1];
        let mut nz = acc[b + 2];
        if nx.abs() <= EPS10 && ny.abs() <= EPS10 && nz.abs() <= EPS10 && has_first[v] != 0 {
            nx = first[b];
            ny = first[b + 1];
            nz = first[b + 2];
        }
        let len_sq = nx * nx + ny * ny + nz * nz;
        if (nx.abs() <= EPS10 && ny.abs() <= EPS10 && nz.abs() <= EPS10) || len_sq == 0.0 {
            out[b] = 0.0;
            out[b + 1] = 0.0;
            out[b + 2] = 1.0;
        } else {
            let inv = 1.0 / len_sq.sqrt();
            out[b] = (nx * inv) as f32;
            out[b + 1] = (ny * inv) as f32;
            out[b + 2] = (nz * inv) as f32;
        }
    }

    vertex_count
}

#[inline]
fn quantize_snorm10_js_parity(value: f32) -> u32 {
    let v = value as f64;
    let clamped = if v.is_nan() || v == 0.0 {
        0.0
    } else if v < -1.0 {
        -1.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    };
    let rounded = (clamped * 511.0 + 0.5).floor() as i32;
    (rounded & 0x3ff) as u32
}

#[inline]
fn quantize_snorm2(value: f32) -> u32 {
    if value > 0.0 {
        1
    } else if value < 0.0 {
        3
    } else {
        0
    }
}

/// Pack `float32x3` normals (`components = 3`, `.w = 0`) or `float32x4` tangents
/// (`components = 4`) into little-endian `snorm10-10-10-2` words matching
/// `WebGPUModelVertexPacking.ts`.
#[wasm_bindgen]
pub unsafe fn pack_snorm_10_10_10_2_batch(
    src_ptr: *const f32,
    vertex_count: u32,
    components: u32,
    out_words_ptr: *mut u32,
) -> u32 {
    let n = vertex_count as usize;
    if n == 0 {
        return 0;
    }
    if (components != 3 && components != 4) || src_ptr.is_null() || out_words_ptr.is_null() {
        return ERR_SENTINEL;
    }
    let stride = components as usize;
    let src = unsafe { core::slice::from_raw_parts(src_ptr, n * stride) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_words_ptr, n) };

    for i in 0..n {
        let base = i * stride;
        let qx = quantize_snorm10_js_parity(src[base]);
        let qy = quantize_snorm10_js_parity(src[base + 1]);
        let qz = quantize_snorm10_js_parity(src[base + 2]);
        let qw = if stride == 4 {
            quantize_snorm2(src[base + 3])
        } else {
            0
        };
        out[i] = qx | (qy << 10) | (qz << 20) | (qw << 30);
    }

    vertex_count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_vertex_normals_and_snorm_pack() {
        let positions = [0.0f64, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let indices = [0u32, 1, 2];
        let mut normals = [0.0f32; 9];
        let res = unsafe {
            compute_vertex_normals_f64(
                positions.as_ptr(),
                3,
                indices.as_ptr(),
                3,
                normals.as_mut_ptr(),
            )
        };
        assert_eq!(res, 3);
        for v in 0..3 {
            assert!((normals[v * 3]).abs() < 1e-6);
            assert!((normals[v * 3 + 1]).abs() < 1e-6);
            assert!((normals[v * 3 + 2] - 1.0).abs() < 1e-6);
        }

        let mut words = [0u32; 3];
        let p = unsafe {
            pack_snorm_10_10_10_2_batch(normals.as_ptr(), 3, 3, words.as_mut_ptr())
        };
        assert_eq!(p, 3);
        assert_eq!(words[0], 511u32 << 20);
    }
}
