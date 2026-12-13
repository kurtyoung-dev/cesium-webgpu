/* @ts-self-types="./cesium_wasm.d.ts" */

/**
 * Legacy single-arena API. Forwards to slot 0 so existing JS bridges
 * that haven't been migrated to the per-slot API keep working without
 * any change. New bridges should call `alloc_buffer_slot` directly.
 * @param {number} size_bytes
 * @returns {number}
 */
export function alloc_buffer(size_bytes) {
    const ret = wasm.alloc_buffer(size_bytes);
    return ret >>> 0;
}

/**
 * Allocates a contiguous buffer in the requested slot's arena.
 * Returns a raw pointer that JS can use with Float32Array views.
 * Returns 0 (null) on allocation failure (OOM, or invalid slot)
 * so callers can fall back to JS.
 *
 * The returned pointer is valid until `free_buffer_slot(slot)` or
 * the next `alloc_buffer_slot(slot, ..)` call on the same slot that
 * triggers reallocation. Slots are independent — allocating on one
 * slot does NOT invalidate pointers handed out from any other slot,
 * which is the whole point of FORK-45.
 * @param {number} slot
 * @param {number} size_bytes
 * @returns {number}
 */
export function alloc_buffer_slot(slot, size_bytes) {
    const ret = wasm.alloc_buffer_slot(slot, size_bytes);
    return ret >>> 0;
}

/**
 * Returns the current retained byte capacity of an arena slot (`0` if out of range).
 * @param {number} slot
 * @returns {number}
 */
export function arena_slot_capacity(slot) {
    const ret = wasm.arena_slot_capacity(slot);
    return ret >>> 0;
}

/**
 * @param {number} center_x
 * @param {number} center_y
 * @param {number} center_z
 * @param {number} half_x
 * @param {number} half_y
 * @param {number} half_z
 * @param {number} planes
 * @param {number} count
 * @param {number} visibility
 * @returns {number}
 */
export function batch_aabb_frustum_test(center_x, center_y, center_z, half_x, half_y, half_z, planes, count, visibility) {
    const ret = wasm.batch_aabb_frustum_test(center_x, center_y, center_z, half_x, half_y, half_z, planes, count, visibility);
    return ret >>> 0;
}

/**
 * Batch compute squared distances from a camera position to N points.
 *
 * Used for LOD selection — points beyond a distance threshold are culled
 * or rendered at lower detail. Squared distance avoids sqrt.
 *
 * # Parameters
 * - `points_x/y/z`: Point positions (SOA, f32, count elements)
 * - `cam_x/y/z`: Camera position (f32)
 * - `count`: Number of points
 * - `out_dist_sq`: Output squared distances (f32, count elements)
 * @param {number} points_x
 * @param {number} points_y
 * @param {number} points_z
 * @param {number} cam_x
 * @param {number} cam_y
 * @param {number} cam_z
 * @param {number} count
 * @param {number} out_dist_sq
 */
export function batch_distance_squared(points_x, points_y, points_z, cam_x, cam_y, cam_z, count, out_dist_sq) {
    wasm.batch_distance_squared(points_x, points_y, points_z, cam_x, cam_y, cam_z, count, out_dist_sq);
}

/**
 * Batch WGS84 geodetic (lon_rad, lat_rad, height_m) to ECEF (x, y, z) meters in f64.
 * @param {number} lon_lat_h_ptr
 * @param {number} out_xyz_ptr
 * @param {number} count
 * @returns {number}
 */
export function batch_geodetic_to_ecef(lon_lat_h_ptr, out_xyz_ptr, count) {
    const ret = wasm.batch_geodetic_to_ecef(lon_lat_h_ptr, out_xyz_ptr, count);
    return ret >>> 0;
}

/**
 * Batch post-multiply N 4×4 matrices by a shared right-hand matrix: `out[i] = A[i] × B`.
 * @param {number} a_matrices
 * @param {number} b_matrix
 * @param {number} count
 * @param {number} out_matrices
 */
export function batch_mat4_multiply(a_matrices, b_matrix, count, out_matrices) {
    wasm.batch_mat4_multiply(a_matrices, b_matrix, count, out_matrices);
}

/**
 * Batch multiply `count` independent pairs of column-major 4×4 `f32` matrices:
 * `out[i] = A[i] × B[i]`. Returns `count`.
 * @param {number} a_ptr
 * @param {number} b_ptr
 * @param {number} count
 * @param {number} out_ptr
 * @returns {number}
 */
export function batch_mat4_multiply_pairs(a_ptr, b_ptr, count, out_ptr) {
    const ret = wasm.batch_mat4_multiply_pairs(a_ptr, b_ptr, count, out_ptr);
    return ret >>> 0;
}

/**
 * Batch pre-multiply N 4×4 matrices by a shared left-hand matrix: `out[i] = L × R[i]`.
 * Eliminates the two O(N) JS transpose passes for skeletal joint skinning.
 * @param {number} left_matrix
 * @param {number} right_matrices
 * @param {number} count
 * @param {number} out_matrices
 */
export function batch_mat4_premultiply(left_matrix, right_matrices, count, out_matrices) {
    wasm.batch_mat4_premultiply(left_matrix, right_matrices, count, out_matrices);
}

/**
 * @param {number} values
 * @param {number} count
 * @param {number} out_high
 * @param {number} out_low
 */
export function batch_rte_encode(values, count, out_high, out_low) {
    wasm.batch_rte_encode(values, count, out_high, out_low);
}

/**
 * Batch encode f64 positions into SOA (Structure-of-Arrays) high/low f32 pairs.
 *
 * Input: separate X, Y, Z f64 arrays (SOA layout, as used by SOABoundingSphereLayout).
 * Output: separate high_x, high_y, high_z, low_x, low_y, low_z f32 arrays.
 *
 * This avoids the interleaved→SOA transpose that would be needed if using
 * batch_rte_encode with interleaved data.
 *
 * # Parameters
 * - `x`, `y`, `z`: Input f64 SOA position arrays (count elements each)
 * - `count`: Number of positions
 * - `out_hx`, `out_hy`, `out_hz`: Output f32 high parts (count elements each)
 * - `out_lx`, `out_ly`, `out_lz`: Output f32 low parts (count elements each)
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number} count
 * @param {number} out_hx
 * @param {number} out_hy
 * @param {number} out_hz
 * @param {number} out_lx
 * @param {number} out_ly
 * @param {number} out_lz
 */
export function batch_rte_encode_soa(x, y, z, count, out_hx, out_hy, out_hz, out_lx, out_ly, out_lz) {
    wasm.batch_rte_encode_soa(x, y, z, count, out_hx, out_hy, out_hz, out_lx, out_ly, out_lz);
}

/**
 * Batch compute RTE eye-space positions from high/low encoded data and camera.
 *
 * For each position, computes:
 *   eye = (posHigh - camHigh) + (posLow - camLow)
 *
 * This is the CPU-side equivalent of the csm_translateRelativeToEye WGSL function.
 * Useful for CPU-side visibility testing with RTE precision.
 *
 * # Parameters
 * - `pos_hx/hy/hz`: Position high parts (f32, count elements)
 * - `pos_lx/ly/lz`: Position low parts (f32, count elements)
 * - `cam_hx/hy/hz`: Camera position high (single f32 value)
 * - `cam_lx/ly/lz`: Camera position low (single f32 value)
 * - `count`: Number of positions
 * - `out_x/y/z`: Output eye-space positions (f32, count elements)
 * @param {number} pos_hx
 * @param {number} pos_hy
 * @param {number} pos_hz
 * @param {number} pos_lx
 * @param {number} pos_ly
 * @param {number} pos_lz
 * @param {number} cam_hx
 * @param {number} cam_hy
 * @param {number} cam_hz
 * @param {number} cam_lx
 * @param {number} cam_ly
 * @param {number} cam_lz
 * @param {number} count
 * @param {number} out_x
 * @param {number} out_y
 * @param {number} out_z
 */
export function batch_rte_to_eye(pos_hx, pos_hy, pos_hz, pos_lx, pos_ly, pos_lz, cam_hx, cam_hy, cam_hz, cam_lx, cam_ly, cam_lz, count, out_x, out_y, out_z) {
    wasm.batch_rte_to_eye(pos_hx, pos_hy, pos_hz, pos_lx, pos_ly, pos_lz, cam_hx, cam_hy, cam_hz, cam_lx, cam_ly, cam_lz, count, out_x, out_y, out_z);
}

/**
 * Batch multiply N different 4×4 matrices by their corresponding 3D points.
 * @param {number} matrices
 * @param {number} points_x
 * @param {number} points_y
 * @param {number} points_z
 * @param {number} count
 * @param {number} out_x
 * @param {number} out_y
 * @param {number} out_z
 */
export function batch_transform_per_entity(matrices, points_x, points_y, points_z, count, out_x, out_y, out_z) {
    wasm.batch_transform_per_entity(matrices, points_x, points_y, points_z, count, out_x, out_y, out_z);
}

/**
 * Batch multiply a single 4×4 matrix by N 3D points (w=1 implied).
 *
 * This is the common case: one model matrix applied to many vertices.
 * Output is 3D (xyz), discarding the w component.
 *
 * # Parameters
 * - `matrix`: Pointer to 16 f32 values (column-major, matching CesiumJS Matrix4)
 * - `points_x/y/z`: Input point coordinates (SOA layout, count elements each)
 * - `count`: Number of points
 * - `out_x/y/z`: Output transformed coordinates (count elements each)
 * @param {number} matrix
 * @param {number} points_x
 * @param {number} points_y
 * @param {number} points_z
 * @param {number} count
 * @param {number} out_x
 * @param {number} out_y
 * @param {number} out_z
 */
export function batch_transform_points(matrix, points_x, points_y, points_z, count, out_x, out_y, out_z) {
    wasm.batch_transform_points(matrix, points_x, points_y, points_z, count, out_x, out_y, out_z);
}

/**
 * Batch WebMercator projection from interleaved f64 (lon, lat) radians
 * to interleaved f64 (x, y) meters on WGS84.
 * @param {number} lon_lat_ptr
 * @param {number} out_xy_ptr
 * @param {number} count
 * @returns {number}
 */
export function batch_web_mercator_project(lon_lat_ptr, out_xy_ptr, count) {
    const ret = wasm.batch_web_mercator_project(lon_lat_ptr, out_xy_ptr, count);
    return ret >>> 0;
}

/**
 * Standalone `f32x4` SIMD central-difference bathymetric slope and shallow
 * hazard RGBA8 packer matching `Core/rasterizeWaterMaskTileKernel.ts`.
 * @param {number} depths_ptr
 * @param {number} width
 * @param {number} height
 * @param {number} sx_m
 * @param {number} lat_m
 * @param {number} out_bathy_ptr
 * @returns {number}
 */
export function bathymetry_central_diff_slope(depths_ptr, width, height, sx_m, lat_m, out_bathy_ptr) {
    const ret = wasm.bathymetry_central_diff_slope(depths_ptr, width, height, sx_m, lat_m, out_bathy_ptr);
    return ret >>> 0;
}

/**
 * Count 1-bits in `[0..length_bits)` of `bytes` using WASM SIMD128 `u8x16_popcnt`
 * over 64-byte (`512`-bit) blocks, optionally writing cumulative 512-bit rank
 * checkpoints into `out_rank_blocks_ptr` when non-null.
 * @param {number} bytes_ptr
 * @param {number} byte_len
 * @param {number} length_bits
 * @param {number} out_rank_blocks_ptr
 * @param {number} max_blocks
 * @returns {number}
 */
export function bitstream_popcount_and_rank(bytes_ptr, byte_len, length_bits, out_rank_blocks_ptr, max_blocks) {
    const ret = wasm.bitstream_popcount_and_rank(bytes_ptr, byte_len, length_bits, out_rank_blocks_ptr, max_blocks);
    return ret >>> 0;
}

/**
 * Build a 16x16 CSR spatial acceleration grid over quantized-mesh triangles.
 * - `u_ptr`, `v_ptr`: decoded quantized `Uint16Array` coordinates in `[0..32767]`.
 * - `indices_ptr`: `u32` triangle vertex indices (`index_count` is a multiple of 3).
 * - `out_cell_offsets_ptr`: `257` `u32` prefix-sum offsets (`NUM_CELLS + 1`).
 * - `out_tri_list_ptr`: output flat triangle-index array of capacity `max_tri_entries`.
 * Returns total `tri_list` entries written, or `0xFFFF_FFFF` if `max_tri_entries` is too small.
 * @param {number} u_ptr
 * @param {number} v_ptr
 * @param {number} vertex_count
 * @param {number} indices_ptr
 * @param {number} index_count
 * @param {number} out_cell_offsets_ptr
 * @param {number} out_tri_list_ptr
 * @param {number} max_tri_entries
 * @returns {number}
 */
export function build_terrain_height_grid_16x16(u_ptr, v_ptr, vertex_count, indices_ptr, index_count, out_cell_offsets_ptr, out_tri_list_ptr, max_tri_entries) {
    const ret = wasm.build_terrain_height_grid_16x16(u_ptr, v_ptr, vertex_count, indices_ptr, index_count, out_cell_offsets_ptr, out_tri_list_ptr, max_tri_entries);
    return ret >>> 0;
}

/**
 * @param {number} visibility
 * @param {number} count
 * @param {number} out_indices
 * @returns {number}
 */
export function compact_visible(visibility, count, out_indices) {
    const ret = wasm.compact_visible(visibility, count, out_indices);
    return ret >>> 0;
}

/**
 * Bitflags for `compress_normals_and_st`:
 * - bit 0 (`1`): `has_normal`
 * - bit 1 (`2`): `has_st`
 * - bit 2 (`4`): `has_tangent`
 * - bit 3 (`8`): `has_bitangent`
 * Produces the exact `Float32Array` layout of `GeometryPipeline.compressVertices`.
 * Returns total `f32` elements written, or `0xFFFF_FFFF` on invalid parameters.
 * @param {number} normals_ptr
 * @param {number} st_ptr
 * @param {number} tangents_ptr
 * @param {number} bitangents_ptr
 * @param {number} vertex_count
 * @param {number} flags
 * @param {number} out_compressed_ptr
 * @returns {number}
 */
export function compress_normals_and_st(normals_ptr, st_ptr, tangents_ptr, bitangents_ptr, vertex_count, flags, out_compressed_ptr) {
    const ret = wasm.compress_normals_and_st(normals_ptr, st_ptr, tangents_ptr, bitangents_ptr, vertex_count, flags, out_compressed_ptr);
    return ret >>> 0;
}

/**
 * Compute orthonormal local East and North unit tangent vectors from interleaved
 * WGS84 surface normals (f32 XYZ). Uses polar fallback near +-90 deg latitude.
 * @param {number} normals_ptr
 * @param {number} out_east_ptr
 * @param {number} out_north_ptr
 * @param {number} count
 * @returns {number}
 */
export function compute_enu_tangents_batch(normals_ptr, out_east_ptr, out_north_ptr, count) {
    const ret = wasm.compute_enu_tangents_batch(normals_ptr, out_east_ptr, out_north_ptr, count);
    return ret >>> 0;
}

/**
 * Compute smooth area-weighted vertex normals in `f64` precision matching
 * Cesium `GeometryPipeline.computeNormal` (including opposite-winding fallback
 * to the first incident face normal and `(0, 0, 1)` degenerate fallback).
 * @param {number} positions_ptr
 * @param {number} vertex_count
 * @param {number} indices_ptr
 * @param {number} index_count
 * @param {number} out_normals_ptr
 * @returns {number}
 */
export function compute_vertex_normals_f64(positions_ptr, vertex_count, indices_ptr, index_count, out_normals_ptr) {
    const ret = wasm.compute_vertex_normals_f64(positions_ptr, vertex_count, indices_ptr, index_count, out_normals_ptr);
    return ret >>> 0;
}

/**
 * Batch decode multi-element heightmap with endianness handling.
 *
 * Decodes raw heightmap bytes into f32 height values, handling:
 * - Multi-byte element types (1, 2, 4 bytes per element)
 * - Big/little endian byte order
 * - Height scale and bias: decoded_height = raw * scale + bias
 *
 * # Parameters
 * - `raw_bytes`: Raw heightmap byte buffer
 * - `byte_count`: Total bytes in raw_bytes
 * - `bytes_per_element`: 1, 2, or 4
 * - `is_big_endian`: true for big-endian, false for little-endian
 * - `height_scale`: Multiply factor
 * - `height_offset`: Additive bias
 * - `out_heights`: Output f32 height array
 *
 * # Returns
 * Number of height samples decoded.
 * @param {number} raw_bytes
 * @param {number} byte_count
 * @param {number} bytes_per_element
 * @param {boolean} is_big_endian
 * @param {number} height_scale
 * @param {number} height_offset
 * @param {number} out_heights
 * @returns {number}
 */
export function decode_heightmap(raw_bytes, byte_count, bytes_per_element, is_big_endian, height_scale, height_offset, out_heights) {
    const ret = wasm.decode_heightmap(raw_bytes, byte_count, bytes_per_element, is_big_endian, height_scale, height_offset, out_heights);
    return ret >>> 0;
}

/**
 * @param {number} encoded
 * @param {number} index_count
 * @param {boolean} is_32bit
 * @param {number} out_indices
 * @returns {number}
 */
export function decode_indices(encoded, index_count, is_32bit, out_indices) {
    const ret = wasm.decode_indices(encoded, index_count, is_32bit, out_indices);
    return ret >>> 0;
}

/**
 * Decode quantized mesh vertex data with zigzag + delta encoding.
 *
 * Input is three Uint16Arrays (u, v, height) with zigzag+delta encoding.
 * Output is three Float32Arrays with normalized values in [0, 1] range.
 *
 * # Parameters
 * - `encoded_u`: Pointer to Uint16 zigzag+delta encoded U coordinates
 * - `encoded_v`: Pointer to Uint16 zigzag+delta encoded V coordinates
 * - `encoded_h`: Pointer to Uint16 zigzag+delta encoded height values
 * - `vertex_count`: Number of vertices
 * - `out_u`: Output f32 array for normalized U [0,1]
 * - `out_v`: Output f32 array for normalized V [0,1]
 * - `out_h`: Output f32 array for normalized height [0,1]
 *
 * # Returns
 * Number of vertices decoded.
 * @param {number} encoded_u
 * @param {number} encoded_v
 * @param {number} encoded_h
 * @param {number} vertex_count
 * @param {number} out_u
 * @param {number} out_v
 * @param {number} out_h
 * @returns {number}
 */
export function decode_quantized_mesh(encoded_u, encoded_v, encoded_h, vertex_count, out_u, out_v, out_h) {
    const ret = wasm.decode_quantized_mesh(encoded_u, encoded_v, encoded_h, vertex_count, out_u, out_v, out_h);
    return ret >>> 0;
}

/**
 * Standalone exact O(W*H) Felzenszwalb-Huttenlocher 2D Euclidean Distance
 * Transform signed distance field (`radius_texels` clamped to `0..=16`).
 * @param {number} cov_ptr
 * @param {number} width
 * @param {number} height
 * @param {number} radius_texels
 * @param {number} out_sdf_u8_ptr
 * @returns {number}
 */
export function edt_2d_sdf(cov_ptr, width, height, radius_texels, out_sdf_u8_ptr) {
    const ret = wasm.edt_2d_sdf(cov_ptr, width, height, radius_texels, out_sdf_u8_ptr);
    return ret >>> 0;
}

/**
 * Subtract tile RTC origin (center_x, center_y, center_z) in f64 from interleaved
 * ECEF vertex positions, and optionally emit high/low f32 RTE splits.
 * @param {number} ecef_f64_ptr
 * @param {number} center_x
 * @param {number} center_y
 * @param {number} center_z
 * @param {number} out_rtc_f32_ptr
 * @param {number} out_high_ptr
 * @param {number} out_low_ptr
 * @param {number} count
 * @returns {number}
 */
export function encode_terrain_vertices_rte(ecef_f64_ptr, center_x, center_y, center_z, out_rtc_f32_ptr, out_high_ptr, out_low_ptr, count) {
    const ret = wasm.encode_terrain_vertices_rte(ecef_f64_ptr, center_x, center_y, center_z, out_rtc_f32_ptr, out_high_ptr, out_low_ptr, count);
    return ret >>> 0;
}

/**
 * Legacy single-arena API. Forwards to slot 0.
 */
export function free_buffer() {
    wasm.free_buffer();
}

/**
 * Frees the requested slot's arena. Call when the JS-side bridge
 * for this slot is being torn down. Bridges that share `DEFAULT_SLOT`
 * must coordinate the free — typically the last living bridge calls it.
 * @param {number} slot
 */
export function free_buffer_slot(slot) {
    wasm.free_buffer_slot(slot);
}

/**
 * Batch frustum culling with WASM SIMD.
 *
 * # Parameters
 * - `center_x`: Pointer to f32 array of sphere center X coords (ECEF)
 * - `center_y`: Pointer to f32 array of sphere center Y coords (ECEF)
 * - `center_z`: Pointer to f32 array of sphere center Z coords (ECEF)
 * - `radii`: Pointer to f32 array of sphere radii
 * - `planes`: Pointer to f32 array of 24 floats (6 planes × [nx, ny, nz, d])
 * - `visibility`: Pointer to u8 output array (0 = culled, 1 = visible)
 * - `count`: Number of spheres to test
 *
 * # Returns
 * Number of visible spheres.
 *
 * # Safety
 * All pointers must be valid and point to arrays of at least `count` elements.
 * `planes` must point to at least 24 f32 values.
 * @param {number} center_x
 * @param {number} center_y
 * @param {number} center_z
 * @param {number} radii
 * @param {number} planes
 * @param {number} visibility
 * @param {number} count
 * @returns {number}
 */
export function frustum_cull_batch(center_x, center_y, center_z, radii, planes, visibility, count) {
    const ret = wasm.frustum_cull_batch(center_x, center_y, center_z, radii, planes, visibility, count);
    return ret >>> 0;
}

/**
 * Returns whether WebAssembly 3.0 Relaxed-SIMD (`f32x4.relaxed_madd` / FMA) is
 * enabled in this build.
 * @returns {boolean}
 */
export function has_relaxed_simd() {
    const ret = wasm.has_relaxed_simd();
    return ret !== 0;
}

/**
 * Returns whether SIMD is supported in this build.
 * When compiled with target-feature=+simd128, this returns true.
 * JS bridge can use this to confirm SIMD acceleration is active.
 * @returns {boolean}
 */
export function has_simd() {
    const ret = wasm.has_simd();
    return ret !== 0;
}

/**
 * Returns whether this build supports threading.
 * When compiled with -C target-feature=+atomics,+bulk-memory,+mutable-globals,
 * this returns true. JS bridge uses this to decide whether to use
 * SharedArrayBuffer for cross-thread data sharing.
 * @returns {boolean}
 */
export function has_threads() {
    const ret = wasm.has_threads();
    return ret !== 0;
}

/**
 * Batch decode heightmap samples and compute ECEF positions.
 *
 * Takes a flat array of height samples (f32) and tile geographic bounds,
 * computes ECEF XYZ positions for each sample using the WGS84 ellipsoid.
 *
 * # Parameters
 * - `heights`: Pointer to f32 height samples (row-major, width × height)
 * - `width`: Tile width in samples
 * - `height`: Tile height in samples
 * - `west`: Western longitude bound (radians)
 * - `south`: Southern latitude bound (radians)
 * - `east`: Eastern longitude bound (radians)
 * - `north`: Northern latitude bound (radians)
 * - `out_x`: Output f32 array for ECEF X coordinates
 * - `out_y`: Output f32 array for ECEF Y coordinates
 * - `out_z`: Output f32 array for ECEF Z coordinates
 * - `min_height`: Output minimum height encountered
 * - `max_height`: Output maximum height encountered
 *
 * # Returns
 * Number of vertices processed.
 * @param {number} heights
 * @param {number} width
 * @param {number} height
 * @param {number} west
 * @param {number} south
 * @param {number} east
 * @param {number} north
 * @param {number} out_x
 * @param {number} out_y
 * @param {number} out_z
 * @param {number} out_min_height
 * @param {number} out_max_height
 * @returns {number}
 */
export function heightmap_to_ecef(heights, width, height, west, south, east, north, out_x, out_y, out_z, out_min_height, out_max_height) {
    const ret = wasm.heightmap_to_ecef(heights, width, height, west, south, east, north, out_x, out_y, out_z, out_min_height, out_max_height);
    return ret >>> 0;
}

/**
 * RTE-safe batch heightmap geodetic-to-Cartesian conversion.
 *
 * Computes exact `f64` ellipsoidal ECEF coordinates for each height sample and
 * subtracts `(center_x, center_y, center_z)` in `f64` BEFORE narrowing to `f32`
 * so sub-millimeter tile-local precision is preserved across the entire globe.
 * @param {number} heights
 * @param {number} width
 * @param {number} height
 * @param {number} west
 * @param {number} south
 * @param {number} east
 * @param {number} north
 * @param {number} radii_x
 * @param {number} radii_y
 * @param {number} radii_z
 * @param {number} center_x
 * @param {number} center_y
 * @param {number} center_z
 * @param {number} out_x
 * @param {number} out_y
 * @param {number} out_z
 * @param {number} out_min_height
 * @param {number} out_max_height
 * @returns {number}
 */
export function heightmap_to_rtc(heights, width, height, west, south, east, north, radii_x, radii_y, radii_z, center_x, center_y, center_z, out_x, out_y, out_z, out_min_height, out_max_height) {
    const ret = wasm.heightmap_to_rtc(heights, width, height, west, south, east, north, radii_x, radii_y, radii_z, center_x, center_y, center_z, out_x, out_y, out_z, out_min_height, out_max_height);
    return ret >>> 0;
}

/**
 * LOD selection: filter points by distance threshold.
 *
 * For each point, if dist² ≤ threshold², mark it visible (1), else culled (0).
 * Returns the number of visible points.
 *
 * # Parameters
 * - `dist_sq`: Squared distances (from batch_distance_squared)
 * - `threshold_sq`: Maximum squared distance for visibility
 * - `count`: Number of points
 * - `visibility`: Output u8 array (1=visible, 0=culled)
 *
 * # Returns
 * Number of visible points.
 * @param {number} dist_sq
 * @param {number} threshold_sq
 * @param {number} count
 * @param {number} visibility
 * @returns {number}
 */
export function lod_filter(dist_sq, threshold_sq, count, visibility) {
    const ret = wasm.lod_filter(dist_sq, threshold_sq, count, visibility);
    return ret >>> 0;
}

/**
 * Decode MVT geometry command integers (`MoveTo=1`, `LineTo=2`, `ClosePath=7`)
 * into flat `(x, y)` `i32` pairs and part-end offsets.
 * `out_counts_ptr` must point to at least 2 `u32` words (`[point_count, part_count]`).
 * Returns `point_count`, or `0xFFFF_FFFF` on overflow.
 * @param {number} cmds_ptr
 * @param {number} cmd_len
 * @param {number} geom_type
 * @param {number} out_xy_ptr
 * @param {number} max_pts
 * @param {number} out_part_ends_ptr
 * @param {number} max_parts
 * @param {number} out_counts_ptr
 * @returns {number}
 */
export function mvt_decode_geometry_commands(cmds_ptr, cmd_len, geom_type, out_xy_ptr, max_pts, out_part_ends_ptr, max_parts, out_counts_ptr) {
    const ret = wasm.mvt_decode_geometry_commands(cmds_ptr, cmd_len, geom_type, out_xy_ptr, max_pts, out_part_ends_ptr, max_parts, out_counts_ptr);
    return ret >>> 0;
}

/**
 * Decode a contiguous slice of protobuf uint32 varints into `out_u32`.
 * Returns the number of decoded `u32` values, or `0xFFFF_FFFF` on malformed input
 * or output capacity overflow.
 * @param {number} bytes_ptr
 * @param {number} byte_len
 * @param {number} out_u32_ptr
 * @param {number} max_out
 * @returns {number}
 */
export function mvt_decode_varints(bytes_ptr, byte_len, out_u32_ptr, max_out) {
    const ret = wasm.mvt_decode_varints(bytes_ptr, byte_len, out_u32_ptr, max_out);
    return ret >>> 0;
}

/**
 * Triangulate a simple 2D polygon (with optional holes bridged via rightmost-vertex
 * visibility) into triangle indices. Returns number of indices written (`3 * num_tris`),
 * or `0xFFFF_FFFF` if degenerate/unsupported so caller can fall back cleanly.
 * @param {number} xy_ptr
 * @param {number} vertex_count
 * @param {number} hole_indices_ptr
 * @param {number} hole_count
 * @param {number} out_indices_ptr
 * @param {number} max_indices
 * @returns {number}
 */
export function mvt_earcut_polygon(xy_ptr, vertex_count, hole_indices_ptr, hole_count, out_indices_ptr, max_indices) {
    const ret = wasm.mvt_earcut_polygon(xy_ptr, vertex_count, hole_indices_ptr, hole_count, out_indices_ptr, max_indices);
    return ret >>> 0;
}

/**
 * Project Web Mercator MVT tile-local integer `(x, y)` coordinates in `[0..extent]`
 * directly into tile-center-relative (`RTC`) `Float32Array` ECEF coordinates.
 * @param {number} xy_ptr
 * @param {number} vertex_count
 * @param {number} extent
 * @param {number} tile_x
 * @param {number} tile_y
 * @param {number} tile_z
 * @param {number} origin_x
 * @param {number} origin_y
 * @param {number} origin_z
 * @param {number} rsq_x
 * @param {number} rsq_y
 * @param {number} rsq_z
 * @param {number} height
 * @param {number} out_rtc_f32_ptr
 * @returns {number}
 */
export function mvt_project_tile_coords_rtc(xy_ptr, vertex_count, extent, tile_x, tile_y, tile_z, origin_x, origin_y, origin_z, rsq_x, rsq_y, rsq_z, height, out_rtc_f32_ptr) {
    const ret = wasm.mvt_project_tile_coords_rtc(xy_ptr, vertex_count, extent, tile_x, tile_y, tile_z, origin_x, origin_y, origin_z, rsq_x, rsq_y, rsq_z, height, out_rtc_f32_ptr);
    return ret >>> 0;
}

/**
 * Returns the number of arena slots compiled into this WASM build.
 * JS bridges can call this once at startup to verify the build is
 * FORK-45-aware (returns NUM_SLOTS) versus the legacy single-arena
 * build (function is missing → ReferenceError on the JS side).
 * @returns {number}
 */
export function num_arena_slots() {
    const ret = wasm.num_arena_slots();
    return ret >>> 0;
}

/**
 * Compute `OrientedBoundingBox.fromPoints` over `point_count` packed `f64` XYZ triples.
 * Writes 12 `f64`s to `out_center_half_axes_ptr`:
 * `[center.x, center.y, center.z, halfAxes[0..8]]` (column-major `Matrix3`).
 * Returns `1` on success, `0` for empty input, or `0xFFFF_FFFF` on null pointers.
 * @param {number} points_xyz_ptr
 * @param {number} point_count
 * @param {number} out_center_half_axes_ptr
 * @returns {number}
 */
export function obb_from_points_f64(points_xyz_ptr, point_count, out_center_half_axes_ptr) {
    const ret = wasm.obb_from_points_f64(points_xyz_ptr, point_count, out_center_half_axes_ptr);
    return ret >>> 0;
}

/**
 * RTE-safe batch Oriented Bounding Box (OBB) frustum culling + SSE evaluation.
 *
 * Subtracts the double-precision (`f64`) camera ECEF position from each tile's
 * `f64` center BEFORE converting to `f32`, eliminating Earth-scale (~6.37e6 m)
 * catastrophic cancellation on 3D Tileset bounds while still evaluating the 6
 * frustum planes and screen-space error at native speed.
 *
 * `planes`: 24 floats `[nx, ny, nz, d]` ALREADY translated to camera-relative
 *   (RTE) coordinates (`d_rte = d_world + dot(normal, cam)`).
 * `centers_xyz`: `count * 3` `f64` values `[cx, cy, cz, ...]`.
 * `half_axes`: `count * 9` `f32` values `[h0x,h0y,h0z, h1x,h1y,h1z, h2x,h2y,h2z, ...]`.
 * `radii_geo_err`: `count * 2` `f32` values `[boundingRadius, geometricError, ...]`.
 * `visibility_out`: `count` `u8` flags (`1` = visible, `0` = culled).
 * `sse_out`: `count` `f32` screen-space error values (`0.0` when culled).
 *
 * # Safety
 * All pointers must remain valid across their declared element counts.
 * @param {number} cam_x
 * @param {number} cam_y
 * @param {number} cam_z
 * @param {number} sse_denominator
 * @param {number} planes
 * @param {number} centers_xyz
 * @param {number} half_axes
 * @param {number} radii_geo_err
 * @param {number} visibility_out
 * @param {number} sse_out
 * @param {number} count
 * @returns {number}
 */
export function obb_frustum_sse_cull_batch(cam_x, cam_y, cam_z, sse_denominator, planes, centers_xyz, half_axes, radii_geo_err, visibility_out, sse_out, count) {
    const ret = wasm.obb_frustum_sse_cull_batch(cam_x, cam_y, cam_z, sse_denominator, planes, centers_xyz, half_axes, radii_geo_err, visibility_out, sse_out, count);
    return ret >>> 0;
}

/**
 * Builds active ocean CDLOD leaf anchors, evaluates 4-corner harmonic (`TCG1`
 * + frame-once phasors) or degree-2 equilibrium tides, reconciles coarse-edge
 * T-junctions in `O(N)` time, and packs the `CDLOD_MAX_GPU_NODES * 20` `f32`
 * GPU instance buffer.
 * @param {number} leaves_ptr
 * @param {number} count
 * @param {number} cam_x
 * @param {number} cam_y
 * @param {number} cam_z
 * @param {number} cam_lon_rad
 * @param {number} cam_lat_rad
 * @param {number} split_scale
 * @param {number} tide_mode
 * @param {number} datum_shift
 * @param {number} tide_exag
 * @param {number} grid_i16_ptr
 * @param {number} grid_meta_ptr
 * @param {number} constituent_count
 * @param {number} phasors_ptr
 * @param {number} ephemeris_ptr
 * @param {number} in_corner_tides_ptr
 * @param {number} out_leaf_meta_ptr
 * @param {number} out_morton_ptr
 * @param {number} out_gpu_ptr
 * @returns {number}
 */
export function ocean_cdlod_build_and_pack_leaves(leaves_ptr, count, cam_x, cam_y, cam_z, cam_lon_rad, cam_lat_rad, split_scale, tide_mode, datum_shift, tide_exag, grid_i16_ptr, grid_meta_ptr, constituent_count, phasors_ptr, ephemeris_ptr, in_corner_tides_ptr, out_leaf_meta_ptr, out_morton_ptr, out_gpu_ptr) {
    const ret = wasm.ocean_cdlod_build_and_pack_leaves(leaves_ptr, count, cam_x, cam_y, cam_z, cam_lon_rad, cam_lat_rad, split_scale, tide_mode, datum_shift, tide_exag, grid_i16_ptr, grid_meta_ptr, constituent_count, phasors_ptr, ephemeris_ptr, in_corner_tides_ptr, out_leaf_meta_ptr, out_morton_ptr, out_gpu_ptr);
    return ret >>> 0;
}

/**
 * Batch WGS84 horizon + camera-relative `f32x4` SIMD 6-plane frustum culling
 * for candidate `(rootIndex, level, x, y)` ocean quadtree nodes.
 * @param {number} candidates_ptr
 * @param {number} count
 * @param {number} cam_x
 * @param {number} cam_y
 * @param {number} cam_z
 * @param {number} cam_lon_rad
 * @param {number} cam_lat_rad
 * @param {number} planes_rte_ptr
 * @param {number} plane_count
 * @param {number} out_min_dist_ptr
 * @param {number} out_vis_ptr
 * @returns {number}
 */
export function ocean_cdlod_cull_candidates(candidates_ptr, count, cam_x, cam_y, cam_z, cam_lon_rad, cam_lat_rad, planes_rte_ptr, plane_count, out_min_dist_ptr, out_vis_ptr) {
    const ret = wasm.ocean_cdlod_cull_candidates(candidates_ptr, count, cam_x, cam_y, cam_z, cam_lon_rad, cam_lat_rad, planes_rte_ptr, plane_count, out_min_dist_ptr, out_vis_ptr);
    return ret >>> 0;
}

/**
 * Pack `float32x3` normals (`components = 3`, `.w = 0`) or `float32x4` tangents
 * (`components = 4`) into little-endian `snorm10-10-10-2` words matching
 * `WebGPUModelVertexPacking.ts`.
 * @param {number} src_ptr
 * @param {number} vertex_count
 * @param {number} components
 * @param {number} out_words_ptr
 * @returns {number}
 */
export function pack_snorm_10_10_10_2_batch(src_ptr, vertex_count, components, out_words_ptr) {
    const ret = wasm.pack_snorm_10_10_10_2_batch(src_ptr, vertex_count, components, out_words_ptr);
    return ret >>> 0;
}

/**
 * Packs a sort key from its components into high and low 32-bit words.
 * Utility function callable from JS for key preparation.
 *
 * # Parameters
 * - `layer`: 0-15 (4 bits)
 * - `priority`: 0-4095 (12 bits)
 * - `material`: 0-65535 (16 bits)
 * - `distance`: float32 distance to camera
 * - `back_to_front`: if true, flip distance bits for reverse sort
 *
 * # Returns
 * Packed key as [high_word, low_word] via output pointer.
 * @param {number} layer
 * @param {number} priority
 * @param {number} material
 * @param {number} distance
 * @param {boolean} back_to_front
 * @param {number} out_high
 * @param {number} out_low
 */
export function pack_sort_key(layer, priority, material, distance, back_to_front, out_high, out_low) {
    wasm.pack_sort_key(layer, priority, material, distance, back_to_front, out_high, out_low);
}

/**
 * Batch-convert `(z, x, y)` XYZ tile coordinates to PMTiles v3 Hilbert `tileId`s
 * in `f64` (exact up to `z = 26`), writing `f64::NAN` on invalid inputs and
 * returning the number of valid entries.
 * @param {number} z_ptr
 * @param {number} x_ptr
 * @param {number} y_ptr
 * @param {number} count
 * @param {number} out_ids_ptr
 * @returns {number}
 */
export function pmtiles_zxy_to_tile_id_batch(z_ptr, x_ptr, y_ptr, count, out_ids_ptr) {
    const ret = wasm.pmtiles_zxy_to_tile_id_batch(z_ptr, x_ptr, y_ptr, count, out_ids_ptr);
    return ret >>> 0;
}

/**
 * Evaluate exact barycentric terrain height over a batch of `(u, v)` queries in `[0..32767]`
 * using a prebuilt 16x16 CSR spatial acceleration grid. Writes `f64::NAN` for any query
 * point outside all triangles.
 * @param {number} u_ptr
 * @param {number} v_ptr
 * @param {number} h_ptr
 * @param {number} vertex_count
 * @param {number} indices_ptr
 * @param {number} index_count
 * @param {number} cell_offsets_ptr
 * @param {number} tri_list_ptr
 * @param {number} tri_list_len
 * @param {number} min_height
 * @param {number} max_height
 * @param {number} query_uv_ptr
 * @param {number} query_count
 * @param {number} out_heights_ptr
 * @returns {number}
 */
export function query_terrain_height_grid_batch(u_ptr, v_ptr, h_ptr, vertex_count, indices_ptr, index_count, cell_offsets_ptr, tri_list_ptr, tri_list_len, min_height, max_height, query_uv_ptr, query_count, out_heights_ptr) {
    const ret = wasm.query_terrain_height_grid_batch(u_ptr, v_ptr, h_ptr, vertex_count, indices_ptr, index_count, cell_offsets_ptr, tri_list_ptr, tri_list_len, min_height, max_height, query_uv_ptr, query_count, out_heights_ptr);
    return ret >>> 0;
}

/**
 * Radix sort on packed 64-bit keys (high + low 32-bit words).
 *
 * Sorts the `indices` array in-place based on the corresponding key values.
 * Uses 8-bit radix (256 buckets) for 8 passes total.
 *
 * # Parameters
 * - `indices`: Pointer to u32 array of command indices to sort
 * - `keys_high`: Pointer to u32 array of high 32-bit key words
 * - `keys_low`: Pointer to u32 array of low 32-bit key words
 * - `count`: Number of elements to sort
 * - `temp`: Pointer to u32 scratch array (must be at least `count` elements)
 *
 * # Safety
 * All pointers must be valid and point to arrays of at least `count` elements.
 * @param {number} indices
 * @param {number} keys_high
 * @param {number} keys_low
 * @param {number} count
 * @param {number} temp
 */
export function radix_sort_keys(indices, keys_high, keys_low, count, temp) {
    wasm.radix_sort_keys(indices, keys_high, keys_low, count, temp);
}

/**
 * Full hydrography & bathymetry tile strip rasterization kernel matching
 * `Core/rasterizeWaterMaskTileKernel.ts`.
 * @param {number} params_f64_ptr
 * @param {number} params_u32_ptr
 * @param {number} base_bytes_ptr
 * @param {number} poly_meta_ptr
 * @param {number} poly_rings_ptr
 * @param {number} poly_rings_total
 * @param {number} poly_coords_ptr
 * @param {number} poly_coords_total
 * @param {number} river_meta_ptr
 * @param {number} river_coords_ptr
 * @param {number} river_coords_total
 * @param {number} bathy_depths_ptr
 * @param {number} out_hydro_ptr
 * @param {number} out_bathy_ptr
 * @returns {number}
 */
export function rasterize_water_mask_tile(params_f64_ptr, params_u32_ptr, base_bytes_ptr, poly_meta_ptr, poly_rings_ptr, poly_rings_total, poly_coords_ptr, poly_coords_total, river_meta_ptr, river_coords_ptr, river_coords_total, bathy_depths_ptr, out_hydro_ptr, out_bathy_ptr) {
    const ret = wasm.rasterize_water_mask_tile(params_f64_ptr, params_u32_ptr, base_bytes_ptr, poly_meta_ptr, poly_rings_ptr, poly_rings_total, poly_coords_ptr, poly_coords_total, river_meta_ptr, river_coords_ptr, river_coords_total, bathy_depths_ptr, out_hydro_ptr, out_bathy_ptr);
    return ret >>> 0;
}

/**
 * Compute `GeometryPipeline.reorderForPreVertexCache` index remapping and `old -> new`
 * cross-reference table (`-1` for unreferenced vertices). Returns `next_index` (the
 * number of unique referenced vertices), or `0xFFFF_FFFF` on invalid input.
 * @param {number} indices_ptr
 * @param {number} index_count
 * @param {number} vertex_count
 * @param {number} out_indices_ptr
 * @param {number} out_old_to_new_ptr
 * @returns {number}
 */
export function reorder_pre_vertex_cache(indices_ptr, index_count, vertex_count, out_indices_ptr, out_old_to_new_ptr) {
    const ret = wasm.reorder_pre_vertex_cache(indices_ptr, index_count, vertex_count, out_indices_ptr, out_old_to_new_ptr);
    return ret >>> 0;
}

/**
 * Batch-sample TCG1 harmonic tide constituents across `point_count` `(lon, lat)`
 * positions using `sample_tcg1_phasors_simd`, writing heights (`f64::NAN` on invalid/nodata)
 * into `out_heights_ptr`. Returns the count of valid finite samples.
 * @param {number} lons_deg_ptr
 * @param {number} lats_deg_ptr
 * @param {number} point_count
 * @param {number} grid_ptr
 * @param {number} nx
 * @param {number} ny
 * @param {number} west_deg
 * @param {number} north_deg
 * @param {number} inv_step
 * @param {number} inv_units
 * @param {number} constituent_count
 * @param {number} cos_phasors_ptr
 * @param {number} sin_phasors_ptr
 * @param {number} out_heights_ptr
 * @returns {number}
 */
export function sample_tcg1_phasors_batch(lons_deg_ptr, lats_deg_ptr, point_count, grid_ptr, nx, ny, west_deg, north_deg, inv_step, inv_units, constituent_count, cos_phasors_ptr, sin_phasors_ptr, out_heights_ptr) {
    const ret = wasm.sample_tcg1_phasors_batch(lons_deg_ptr, lats_deg_ptr, point_count, grid_ptr, nx, ny, west_deg, north_deg, inv_step, inv_units, constituent_count, cos_phasors_ptr, sin_phasors_ptr, out_heights_ptr);
    return ret >>> 0;
}

/**
 * Fused worker quantized-mesh terrain tessellation kernel.
 *
 * Decodes optional zigzag+delta quantized vertices and high-water-mark triangle
 * indices, computes exact `f64` ellipsoidal ECEF positions, Web Mercator `T`,
 * ENU bounding box, under-ellipsoid horizon occlusion point, sorted 4-edge
 * skirts, `BITS12` vs `NONE` `TerrainEncoding`, and packs both the final
 * `Float32Array` vertex buffer and `Uint16Array`/`Uint32Array` index buffer
 * directly in linear memory.
 *
 * `params_f64_ptr` layout (`40` `f64`s):
 * - `[0..4]`: `west, south, east, north`
 * - `[4..6]`: `minimum_height, maximum_height`
 * - `[6..9]`: `radii_sq_x, radii_sq_y, radii_sq_z`
 * - `[9..12]`: `inv_radii_sq_x, inv_radii_sq_y, inv_radii_sq_z`
 * - `[12..15]`: `radii_x, radii_y, radii_z`
 * - `[15..18]`: `center_x, center_y, center_z`
 * - `[18..20]`: `exaggeration, exaggeration_relative_height`
 * - `[20..24]`: `west_skirt, south_skirt, east_skirt, north_skirt`
 * - `[24..40]`: `to_enu` (`16` column-major `f64`s)
 *
 * `out_meta_f64_ptr` layout (`13` `f64`s):
 * - `[0..3]`: `enu_min_x, enu_min_y, enu_min_z`
 * - `[3..6]`: `enu_max_x, enu_max_y, enu_max_z`
 * - `[6]`: `h_min`
 * - `[7]`: `occludee_valid` (`1.0` if valid, `0.0` if `undefined`)
 * - `[8..11]`: `occludee_x, occludee_y, occludee_z`
 * - `[11]`: `is_bits12` (`1.0` for `BITS12`, `0.0` for `NONE`)
 * - `[12]`: `vertex_stride`
 * @param {number} qverts_u16_ptr
 * @param {number} vertex_count
 * @param {number} oct_normals_ptr
 * @param {number} indices_in_ptr
 * @param {number} index_count
 * @param {number} west_idx_ptr
 * @param {number} west_len
 * @param {number} south_idx_ptr
 * @param {number} south_len
 * @param {number} east_idx_ptr
 * @param {number} east_len
 * @param {number} north_idx_ptr
 * @param {number} north_len
 * @param {number} params_f64_ptr
 * @param {number} flags
 * @param {number} out_vertices_f32_ptr
 * @param {number} out_vertices_cap_floats
 * @param {number} out_indices_u8_ptr
 * @param {number} out_sorted_edges_u32_ptr
 * @param {number} out_meta_f64_ptr
 * @returns {number}
 */
export function tessellate_quantized_mesh(qverts_u16_ptr, vertex_count, oct_normals_ptr, indices_in_ptr, index_count, west_idx_ptr, west_len, south_idx_ptr, south_len, east_idx_ptr, east_len, north_idx_ptr, north_len, params_f64_ptr, flags, out_vertices_f32_ptr, out_vertices_cap_floats, out_indices_u8_ptr, out_sorted_edges_u32_ptr, out_meta_f64_ptr) {
    const ret = wasm.tessellate_quantized_mesh(qverts_u16_ptr, vertex_count, oct_normals_ptr, indices_in_ptr, index_count, west_idx_ptr, west_len, south_idx_ptr, south_len, east_idx_ptr, east_len, north_idx_ptr, north_len, params_f64_ptr, flags, out_vertices_f32_ptr, out_vertices_cap_floats, out_indices_u8_ptr, out_sorted_edges_u32_ptr, out_meta_f64_ptr);
    return ret >>> 0;
}

/**
 * Optimize triangle indices for the GPU post-transform vertex cache using
 * Sander, Nehab, and Barczak's linear-time Tipsify algorithm over flat CSR arrays.
 * Returns `index_count` on success, or `0xFFFF_FFFF` on invalid arguments.
 * @param {number} indices_ptr
 * @param {number} index_count
 * @param {number} vertex_count
 * @param {number} cache_size
 * @param {number} out_indices_ptr
 * @returns {number}
 */
export function tipsify_indices(indices_ptr, index_count, vertex_count, cache_size, out_indices_ptr) {
    const ret = wasm.tipsify_indices(indices_ptr, index_count, vertex_count, cache_size, out_indices_ptr);
    return ret >>> 0;
}

/**
 * Trims an arena slot's retained capacity down to at most `max_bytes`.
 * @param {number} slot
 * @param {number} max_bytes
 */
export function trim_buffer_slot(slot, max_bytes) {
    wasm.trim_buffer_slot(slot, max_bytes);
}

/**
 * Returns the WASM module version for compatibility checking.
 * JS bridge uses this to verify WASM/JS API compatibility.
 * - v1: initial frustum cull + radix sort
 * - v2: terrain/RTE/matrix/point-cloud additions
 * - v3: FORK-45 per-bridge arena slots (alloc_buffer_slot,
 *   free_buffer_slot, num_arena_slots). Legacy alloc_buffer /
 *   free_buffer still work and forward to slot 0.
 * - v4: NUM_SLOTS = 16 arena expansion + hydro_raster + ocean_quadtree
 *   SIMD water kernels.
 * - v5: MVT PBF/earcut/RTC, RFC 8878 Zstandard, Tipsify/pre-cache/vertex-compress,
 *   SIMD implicit-availability popcount + Jacobi OBB, and 16x16 terrain height grid.
 * @returns {number}
 */
export function version() {
    const ret = wasm.version();
    return ret >>> 0;
}

/**
 * Decompress one or more concatenated Zstandard frames into `dst_ptr[0..dst_cap]`.
 * Returns:
 * - `0..=0xFFFF_FFFD`: exact decompressed byte count written
 * - `0xFFFF_FFFE`: `dst_cap` was too small (caller should grow buffer and retry)
 * - `0xFFFF_FFFF`: malformed or unsupported Zstandard frame
 * @param {number} src_ptr
 * @param {number} src_len
 * @param {number} dst_ptr
 * @param {number} dst_cap
 * @returns {number}
 */
export function zstd_decompress_into(src_ptr, src_len, dst_ptr, dst_cap) {
    const ret = wasm.zstd_decompress_into(src_ptr, src_len, dst_ptr, dst_cap);
    return ret >>> 0;
}

/**
 * Probe the declared `Frame_Content_Size` of a single Zstandard frame.
 * Returns `0xFFFF_FFFF` when unknown (streaming header) or invalid.
 * @param {number} src_ptr
 * @param {number} src_len
 * @returns {number}
 */
export function zstd_frame_content_size(src_ptr, src_len) {
    const ret = wasm.zstd_frame_content_size(src_ptr, src_len);
    return ret >>> 0;
}

function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
    };
    return {
        __proto__: null,
        "./cesium_wasm_bg.js": import0,
    };
}

let wasmModule, wasm;
function __wbg_finalize_init(instance, module) {
    wasm = instance.exports;
    wasmModule = module;
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('cesium_wasm_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
