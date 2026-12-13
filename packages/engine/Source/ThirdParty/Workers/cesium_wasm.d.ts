/* tslint:disable */
/* eslint-disable */

/**
 * Legacy single-arena API. Forwards to slot 0 so existing JS bridges
 * that haven't been migrated to the per-slot API keep working without
 * any change. New bridges should call `alloc_buffer_slot` directly.
 */
export function alloc_buffer(size_bytes: number): number;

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
 */
export function alloc_buffer_slot(slot: number, size_bytes: number): number;

/**
 * Returns the current retained byte capacity of an arena slot (`0` if out of range).
 */
export function arena_slot_capacity(slot: number): number;

export function batch_aabb_frustum_test(center_x: number, center_y: number, center_z: number, half_x: number, half_y: number, half_z: number, planes: number, count: number, visibility: number): number;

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
 */
export function batch_distance_squared(points_x: number, points_y: number, points_z: number, cam_x: number, cam_y: number, cam_z: number, count: number, out_dist_sq: number): void;

/**
 * Batch WGS84 geodetic (lon_rad, lat_rad, height_m) to ECEF (x, y, z) meters in f64.
 */
export function batch_geodetic_to_ecef(lon_lat_h_ptr: number, out_xyz_ptr: number, count: number): number;

/**
 * Batch post-multiply N 4×4 matrices by a shared right-hand matrix: `out[i] = A[i] × B`.
 */
export function batch_mat4_multiply(a_matrices: number, b_matrix: number, count: number, out_matrices: number): void;

/**
 * Batch multiply `count` independent pairs of column-major 4×4 `f32` matrices:
 * `out[i] = A[i] × B[i]`. Returns `count`.
 */
export function batch_mat4_multiply_pairs(a_ptr: number, b_ptr: number, count: number, out_ptr: number): number;

/**
 * Batch pre-multiply N 4×4 matrices by a shared left-hand matrix: `out[i] = L × R[i]`.
 * Eliminates the two O(N) JS transpose passes for skeletal joint skinning.
 */
export function batch_mat4_premultiply(left_matrix: number, right_matrices: number, count: number, out_matrices: number): void;

export function batch_rte_encode(values: number, count: number, out_high: number, out_low: number): void;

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
 */
export function batch_rte_encode_soa(x: number, y: number, z: number, count: number, out_hx: number, out_hy: number, out_hz: number, out_lx: number, out_ly: number, out_lz: number): void;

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
 */
export function batch_rte_to_eye(pos_hx: number, pos_hy: number, pos_hz: number, pos_lx: number, pos_ly: number, pos_lz: number, cam_hx: number, cam_hy: number, cam_hz: number, cam_lx: number, cam_ly: number, cam_lz: number, count: number, out_x: number, out_y: number, out_z: number): void;

/**
 * Batch multiply N different 4×4 matrices by their corresponding 3D points.
 */
export function batch_transform_per_entity(matrices: number, points_x: number, points_y: number, points_z: number, count: number, out_x: number, out_y: number, out_z: number): void;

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
 */
export function batch_transform_points(matrix: number, points_x: number, points_y: number, points_z: number, count: number, out_x: number, out_y: number, out_z: number): void;

/**
 * Batch WebMercator projection from interleaved f64 (lon, lat) radians
 * to interleaved f64 (x, y) meters on WGS84.
 */
export function batch_web_mercator_project(lon_lat_ptr: number, out_xy_ptr: number, count: number): number;

/**
 * Standalone `f32x4` SIMD central-difference bathymetric slope and shallow
 * hazard RGBA8 packer matching `Core/rasterizeWaterMaskTileKernel.ts`.
 */
export function bathymetry_central_diff_slope(depths_ptr: number, width: number, height: number, sx_m: number, lat_m: number, out_bathy_ptr: number): number;

/**
 * Count 1-bits in `[0..length_bits)` of `bytes` using WASM SIMD128 `u8x16_popcnt`
 * over 64-byte (`512`-bit) blocks, optionally writing cumulative 512-bit rank
 * checkpoints into `out_rank_blocks_ptr` when non-null.
 */
export function bitstream_popcount_and_rank(bytes_ptr: number, byte_len: number, length_bits: number, out_rank_blocks_ptr: number, max_blocks: number): number;

/**
 * Build a 16x16 CSR spatial acceleration grid over quantized-mesh triangles.
 * - `u_ptr`, `v_ptr`: decoded quantized `Uint16Array` coordinates in `[0..32767]`.
 * - `indices_ptr`: `u32` triangle vertex indices (`index_count` is a multiple of 3).
 * - `out_cell_offsets_ptr`: `257` `u32` prefix-sum offsets (`NUM_CELLS + 1`).
 * - `out_tri_list_ptr`: output flat triangle-index array of capacity `max_tri_entries`.
 * Returns total `tri_list` entries written, or `0xFFFF_FFFF` if `max_tri_entries` is too small.
 */
export function build_terrain_height_grid_16x16(u_ptr: number, v_ptr: number, vertex_count: number, indices_ptr: number, index_count: number, out_cell_offsets_ptr: number, out_tri_list_ptr: number, max_tri_entries: number): number;

export function compact_visible(visibility: number, count: number, out_indices: number): number;

/**
 * Bitflags for `compress_normals_and_st`:
 * - bit 0 (`1`): `has_normal`
 * - bit 1 (`2`): `has_st`
 * - bit 2 (`4`): `has_tangent`
 * - bit 3 (`8`): `has_bitangent`
 * Produces the exact `Float32Array` layout of `GeometryPipeline.compressVertices`.
 * Returns total `f32` elements written, or `0xFFFF_FFFF` on invalid parameters.
 */
export function compress_normals_and_st(normals_ptr: number, st_ptr: number, tangents_ptr: number, bitangents_ptr: number, vertex_count: number, flags: number, out_compressed_ptr: number): number;

/**
 * Compute orthonormal local East and North unit tangent vectors from interleaved
 * WGS84 surface normals (f32 XYZ). Uses polar fallback near +-90 deg latitude.
 */
export function compute_enu_tangents_batch(normals_ptr: number, out_east_ptr: number, out_north_ptr: number, count: number): number;

/**
 * Compute smooth area-weighted vertex normals in `f64` precision matching
 * Cesium `GeometryPipeline.computeNormal` (including opposite-winding fallback
 * to the first incident face normal and `(0, 0, 1)` degenerate fallback).
 */
export function compute_vertex_normals_f64(positions_ptr: number, vertex_count: number, indices_ptr: number, index_count: number, out_normals_ptr: number): number;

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
 */
export function decode_heightmap(raw_bytes: number, byte_count: number, bytes_per_element: number, is_big_endian: boolean, height_scale: number, height_offset: number, out_heights: number): number;

export function decode_indices(encoded: number, index_count: number, is_32bit: boolean, out_indices: number): number;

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
 */
export function decode_quantized_mesh(encoded_u: number, encoded_v: number, encoded_h: number, vertex_count: number, out_u: number, out_v: number, out_h: number): number;

/**
 * Standalone exact O(W*H) Felzenszwalb-Huttenlocher 2D Euclidean Distance
 * Transform signed distance field (`radius_texels` clamped to `0..=16`).
 */
export function edt_2d_sdf(cov_ptr: number, width: number, height: number, radius_texels: number, out_sdf_u8_ptr: number): number;

/**
 * Subtract tile RTC origin (center_x, center_y, center_z) in f64 from interleaved
 * ECEF vertex positions, and optionally emit high/low f32 RTE splits.
 */
export function encode_terrain_vertices_rte(ecef_f64_ptr: number, center_x: number, center_y: number, center_z: number, out_rtc_f32_ptr: number, out_high_ptr: number, out_low_ptr: number, count: number): number;

/**
 * Legacy single-arena API. Forwards to slot 0.
 */
export function free_buffer(): void;

/**
 * Frees the requested slot's arena. Call when the JS-side bridge
 * for this slot is being torn down. Bridges that share `DEFAULT_SLOT`
 * must coordinate the free — typically the last living bridge calls it.
 */
export function free_buffer_slot(slot: number): void;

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
 */
export function frustum_cull_batch(center_x: number, center_y: number, center_z: number, radii: number, planes: number, visibility: number, count: number): number;

/**
 * Returns whether WebAssembly 3.0 Relaxed-SIMD (`f32x4.relaxed_madd` / FMA) is
 * enabled in this build.
 */
export function has_relaxed_simd(): boolean;

/**
 * Returns whether SIMD is supported in this build.
 * When compiled with target-feature=+simd128, this returns true.
 * JS bridge can use this to confirm SIMD acceleration is active.
 */
export function has_simd(): boolean;

/**
 * Returns whether this build supports threading.
 * When compiled with -C target-feature=+atomics,+bulk-memory,+mutable-globals,
 * this returns true. JS bridge uses this to decide whether to use
 * SharedArrayBuffer for cross-thread data sharing.
 */
export function has_threads(): boolean;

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
 */
export function heightmap_to_ecef(heights: number, width: number, height: number, west: number, south: number, east: number, north: number, out_x: number, out_y: number, out_z: number, out_min_height: number, out_max_height: number): number;

/**
 * RTE-safe batch heightmap geodetic-to-Cartesian conversion.
 *
 * Computes exact `f64` ellipsoidal ECEF coordinates for each height sample and
 * subtracts `(center_x, center_y, center_z)` in `f64` BEFORE narrowing to `f32`
 * so sub-millimeter tile-local precision is preserved across the entire globe.
 */
export function heightmap_to_rtc(heights: number, width: number, height: number, west: number, south: number, east: number, north: number, radii_x: number, radii_y: number, radii_z: number, center_x: number, center_y: number, center_z: number, out_x: number, out_y: number, out_z: number, out_min_height: number, out_max_height: number): number;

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
 */
export function lod_filter(dist_sq: number, threshold_sq: number, count: number, visibility: number): number;

/**
 * Decode MVT geometry command integers (`MoveTo=1`, `LineTo=2`, `ClosePath=7`)
 * into flat `(x, y)` `i32` pairs and part-end offsets.
 * `out_counts_ptr` must point to at least 2 `u32` words (`[point_count, part_count]`).
 * Returns `point_count`, or `0xFFFF_FFFF` on overflow.
 */
export function mvt_decode_geometry_commands(cmds_ptr: number, cmd_len: number, geom_type: number, out_xy_ptr: number, max_pts: number, out_part_ends_ptr: number, max_parts: number, out_counts_ptr: number): number;

/**
 * Decode a contiguous slice of protobuf uint32 varints into `out_u32`.
 * Returns the number of decoded `u32` values, or `0xFFFF_FFFF` on malformed input
 * or output capacity overflow.
 */
export function mvt_decode_varints(bytes_ptr: number, byte_len: number, out_u32_ptr: number, max_out: number): number;

/**
 * Triangulate a simple 2D polygon (with optional holes bridged via rightmost-vertex
 * visibility) into triangle indices. Returns number of indices written (`3 * num_tris`),
 * or `0xFFFF_FFFF` if degenerate/unsupported so caller can fall back cleanly.
 */
export function mvt_earcut_polygon(xy_ptr: number, vertex_count: number, hole_indices_ptr: number, hole_count: number, out_indices_ptr: number, max_indices: number): number;

/**
 * Project Web Mercator MVT tile-local integer `(x, y)` coordinates in `[0..extent]`
 * directly into tile-center-relative (`RTC`) `Float32Array` ECEF coordinates.
 */
export function mvt_project_tile_coords_rtc(xy_ptr: number, vertex_count: number, extent: number, tile_x: number, tile_y: number, tile_z: number, origin_x: number, origin_y: number, origin_z: number, rsq_x: number, rsq_y: number, rsq_z: number, height: number, out_rtc_f32_ptr: number): number;

/**
 * Returns the number of arena slots compiled into this WASM build.
 * JS bridges can call this once at startup to verify the build is
 * FORK-45-aware (returns NUM_SLOTS) versus the legacy single-arena
 * build (function is missing → ReferenceError on the JS side).
 */
export function num_arena_slots(): number;

/**
 * Compute `OrientedBoundingBox.fromPoints` over `point_count` packed `f64` XYZ triples.
 * Writes 12 `f64`s to `out_center_half_axes_ptr`:
 * `[center.x, center.y, center.z, halfAxes[0..8]]` (column-major `Matrix3`).
 * Returns `1` on success, `0` for empty input, or `0xFFFF_FFFF` on null pointers.
 */
export function obb_from_points_f64(points_xyz_ptr: number, point_count: number, out_center_half_axes_ptr: number): number;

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
 */
export function obb_frustum_sse_cull_batch(cam_x: number, cam_y: number, cam_z: number, sse_denominator: number, planes: number, centers_xyz: number, half_axes: number, radii_geo_err: number, visibility_out: number, sse_out: number, count: number): number;

/**
 * Builds active ocean CDLOD leaf anchors, evaluates 4-corner harmonic (`TCG1`
 * + frame-once phasors) or degree-2 equilibrium tides, reconciles coarse-edge
 * T-junctions in `O(N)` time, and packs the `CDLOD_MAX_GPU_NODES * 20` `f32`
 * GPU instance buffer.
 */
export function ocean_cdlod_build_and_pack_leaves(leaves_ptr: number, count: number, cam_x: number, cam_y: number, cam_z: number, cam_lon_rad: number, cam_lat_rad: number, split_scale: number, tide_mode: number, datum_shift: number, tide_exag: number, grid_i16_ptr: number, grid_meta_ptr: number, constituent_count: number, phasors_ptr: number, ephemeris_ptr: number, in_corner_tides_ptr: number, out_leaf_meta_ptr: number, out_morton_ptr: number, out_gpu_ptr: number): number;

/**
 * Batch WGS84 horizon + camera-relative `f32x4` SIMD 6-plane frustum culling
 * for candidate `(rootIndex, level, x, y)` ocean quadtree nodes.
 */
export function ocean_cdlod_cull_candidates(candidates_ptr: number, count: number, cam_x: number, cam_y: number, cam_z: number, cam_lon_rad: number, cam_lat_rad: number, planes_rte_ptr: number, plane_count: number, out_min_dist_ptr: number, out_vis_ptr: number): number;

/**
 * Pack `float32x3` normals (`components = 3`, `.w = 0`) or `float32x4` tangents
 * (`components = 4`) into little-endian `snorm10-10-10-2` words matching
 * `WebGPUModelVertexPacking.ts`.
 */
export function pack_snorm_10_10_10_2_batch(src_ptr: number, vertex_count: number, components: number, out_words_ptr: number): number;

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
 */
export function pack_sort_key(layer: number, priority: number, material: number, distance: number, back_to_front: boolean, out_high: number, out_low: number): void;

/**
 * Batch-convert `(z, x, y)` XYZ tile coordinates to PMTiles v3 Hilbert `tileId`s
 * in `f64` (exact up to `z = 26`), writing `f64::NAN` on invalid inputs and
 * returning the number of valid entries.
 */
export function pmtiles_zxy_to_tile_id_batch(z_ptr: number, x_ptr: number, y_ptr: number, count: number, out_ids_ptr: number): number;

/**
 * Evaluate exact barycentric terrain height over a batch of `(u, v)` queries in `[0..32767]`
 * using a prebuilt 16x16 CSR spatial acceleration grid. Writes `f64::NAN` for any query
 * point outside all triangles.
 */
export function query_terrain_height_grid_batch(u_ptr: number, v_ptr: number, h_ptr: number, vertex_count: number, indices_ptr: number, index_count: number, cell_offsets_ptr: number, tri_list_ptr: number, tri_list_len: number, min_height: number, max_height: number, query_uv_ptr: number, query_count: number, out_heights_ptr: number): number;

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
 */
export function radix_sort_keys(indices: number, keys_high: number, keys_low: number, count: number, temp: number): void;

/**
 * Full hydrography & bathymetry tile strip rasterization kernel matching
 * `Core/rasterizeWaterMaskTileKernel.ts`.
 */
export function rasterize_water_mask_tile(params_f64_ptr: number, params_u32_ptr: number, base_bytes_ptr: number, poly_meta_ptr: number, poly_rings_ptr: number, poly_rings_total: number, poly_coords_ptr: number, poly_coords_total: number, river_meta_ptr: number, river_coords_ptr: number, river_coords_total: number, bathy_depths_ptr: number, out_hydro_ptr: number, out_bathy_ptr: number): number;

/**
 * Compute `GeometryPipeline.reorderForPreVertexCache` index remapping and `old -> new`
 * cross-reference table (`-1` for unreferenced vertices). Returns `next_index` (the
 * number of unique referenced vertices), or `0xFFFF_FFFF` on invalid input.
 */
export function reorder_pre_vertex_cache(indices_ptr: number, index_count: number, vertex_count: number, out_indices_ptr: number, out_old_to_new_ptr: number): number;

/**
 * Batch-sample TCG1 harmonic tide constituents across `point_count` `(lon, lat)`
 * positions using `sample_tcg1_phasors_simd`, writing heights (`f64::NAN` on invalid/nodata)
 * into `out_heights_ptr`. Returns the count of valid finite samples.
 */
export function sample_tcg1_phasors_batch(lons_deg_ptr: number, lats_deg_ptr: number, point_count: number, grid_ptr: number, nx: number, ny: number, west_deg: number, north_deg: number, inv_step: number, inv_units: number, constituent_count: number, cos_phasors_ptr: number, sin_phasors_ptr: number, out_heights_ptr: number): number;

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
 */
export function tessellate_quantized_mesh(qverts_u16_ptr: number, vertex_count: number, oct_normals_ptr: number, indices_in_ptr: number, index_count: number, west_idx_ptr: number, west_len: number, south_idx_ptr: number, south_len: number, east_idx_ptr: number, east_len: number, north_idx_ptr: number, north_len: number, params_f64_ptr: number, flags: number, out_vertices_f32_ptr: number, out_vertices_cap_floats: number, out_indices_u8_ptr: number, out_sorted_edges_u32_ptr: number, out_meta_f64_ptr: number): number;

/**
 * Optimize triangle indices for the GPU post-transform vertex cache using
 * Sander, Nehab, and Barczak's linear-time Tipsify algorithm over flat CSR arrays.
 * Returns `index_count` on success, or `0xFFFF_FFFF` on invalid arguments.
 */
export function tipsify_indices(indices_ptr: number, index_count: number, vertex_count: number, cache_size: number, out_indices_ptr: number): number;

/**
 * Trims an arena slot's retained capacity down to at most `max_bytes`.
 */
export function trim_buffer_slot(slot: number, max_bytes: number): void;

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
 */
export function version(): number;

/**
 * Decompress one or more concatenated Zstandard frames into `dst_ptr[0..dst_cap]`.
 * Returns:
 * - `0..=0xFFFF_FFFD`: exact decompressed byte count written
 * - `0xFFFF_FFFE`: `dst_cap` was too small (caller should grow buffer and retry)
 * - `0xFFFF_FFFF`: malformed or unsupported Zstandard frame
 */
export function zstd_decompress_into(src_ptr: number, src_len: number, dst_ptr: number, dst_cap: number): number;

/**
 * Probe the declared `Frame_Content_Size` of a single Zstandard frame.
 * Returns `0xFFFF_FFFF` when unknown (streaming header) or invalid.
 */
export function zstd_frame_content_size(src_ptr: number, src_len: number): number;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly alloc_buffer: (a: number) => number;
    readonly alloc_buffer_slot: (a: number, b: number) => number;
    readonly arena_slot_capacity: (a: number) => number;
    readonly batch_aabb_frustum_test: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => number;
    readonly batch_distance_squared: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly batch_geodetic_to_ecef: (a: number, b: number, c: number) => number;
    readonly batch_mat4_multiply: (a: number, b: number, c: number, d: number) => void;
    readonly batch_mat4_multiply_pairs: (a: number, b: number, c: number, d: number) => number;
    readonly batch_mat4_premultiply: (a: number, b: number, c: number, d: number) => void;
    readonly batch_rte_encode: (a: number, b: number, c: number, d: number) => void;
    readonly batch_rte_encode_soa: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => void;
    readonly batch_rte_to_eye: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number) => void;
    readonly batch_transform_per_entity: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly batch_transform_points: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly batch_web_mercator_project: (a: number, b: number, c: number) => number;
    readonly bathymetry_central_diff_slope: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly bitstream_popcount_and_rank: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly build_terrain_height_grid_16x16: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly compact_visible: (a: number, b: number, c: number) => number;
    readonly compress_normals_and_st: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly compute_enu_tangents_batch: (a: number, b: number, c: number, d: number) => number;
    readonly compute_vertex_normals_f64: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly decode_heightmap: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly decode_indices: (a: number, b: number, c: number, d: number) => number;
    readonly decode_quantized_mesh: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly edt_2d_sdf: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly encode_terrain_vertices_rte: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly free_buffer: () => void;
    readonly free_buffer_slot: (a: number) => void;
    readonly frustum_cull_batch: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly has_relaxed_simd: () => number;
    readonly has_threads: () => number;
    readonly heightmap_to_ecef: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number) => number;
    readonly heightmap_to_rtc: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number) => number;
    readonly lod_filter: (a: number, b: number, c: number, d: number) => number;
    readonly mvt_decode_geometry_commands: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => number;
    readonly mvt_decode_varints: (a: number, b: number, c: number, d: number) => number;
    readonly mvt_earcut_polygon: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly mvt_project_tile_coords_rtc: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => number;
    readonly num_arena_slots: () => number;
    readonly obb_from_points_f64: (a: number, b: number, c: number) => number;
    readonly obb_frustum_sse_cull_batch: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => number;
    readonly ocean_cdlod_build_and_pack_leaves: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number) => number;
    readonly ocean_cdlod_cull_candidates: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number) => number;
    readonly pack_snorm_10_10_10_2_batch: (a: number, b: number, c: number, d: number) => number;
    readonly pack_sort_key: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
    readonly pmtiles_zxy_to_tile_id_batch: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly query_terrain_height_grid_batch: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => number;
    readonly radix_sort_keys: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly rasterize_water_mask_tile: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => number;
    readonly reorder_pre_vertex_cache: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly sample_tcg1_phasors_batch: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number) => number;
    readonly tessellate_quantized_mesh: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number, k: number, l: number, m: number, n: number, o: number, p: number, q: number, r: number, s: number, t: number) => number;
    readonly tipsify_indices: (a: number, b: number, c: number, d: number, e: number) => number;
    readonly trim_buffer_slot: (a: number, b: number) => void;
    readonly version: () => number;
    readonly zstd_decompress_into: (a: number, b: number, c: number, d: number) => number;
    readonly zstd_frame_content_size: (a: number, b: number) => number;
    readonly has_simd: () => number;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
