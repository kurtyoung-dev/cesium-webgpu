export interface CesiumWasmExportsLike {
  readonly memory?: WebAssembly.Memory;
}

export interface CesiumWasmGlueLike {
  readonly memory?: WebAssembly.Memory;
  readonly __wbindgen_export_0?: WebAssembly.Memory;
  version(): number;
  has_simd(): boolean;
  has_relaxed_simd(): boolean;
  has_threads?(): boolean;
  num_arena_slots?(): number;
  alloc_buffer(sizeBytes: number): number;
  free_buffer(): void;
  alloc_buffer_slot?(slot: number, sizeBytes: number): number;
  arena_slot_capacity?(slot: number): number;
  trim_buffer_slot?(slot: number, maxBytes: number): void;
  free_buffer_slot?(slot: number): void;
  frustum_cull_batch(
    cxPtr: number,
    cyPtr: number,
    czPtr: number,
    rPtr: number,
    planesPtr: number,
    visPtr: number,
    count: number,
  ): number;
  radix_sort_keys(
    indicesPtr: number,
    keysHighPtr: number,
    keysLowPtr: number,
    count: number,
    tempPtr: number,
  ): void;
  decode_heightmap(
    rawPtr: number,
    byteCount: number,
    bytesPerElement: number,
    isBigEndian: boolean,
    heightScale: number,
    heightOffset: number,
    outPtr: number,
  ): number;
  heightmap_to_ecef(
    heightsPtr: number,
    width: number,
    height: number,
    west: number,
    south: number,
    east: number,
    north: number,
    outXPtr: number,
    outYPtr: number,
    outZPtr: number,
    outMinPtr: number,
    outMaxPtr: number,
  ): number;
  heightmap_to_rtc(
    heightsPtr: number,
    width: number,
    height: number,
    west: number,
    south: number,
    east: number,
    north: number,
    radiiX: number,
    radiiY: number,
    radiiZ: number,
    centerX: number,
    centerY: number,
    centerZ: number,
    outXPtr: number,
    outYPtr: number,
    outZPtr: number,
    outMinPtr: number,
    outMaxPtr: number,
  ): number;
  decode_quantized_mesh(
    euPtr: number,
    evPtr: number,
    ehPtr: number,
    count: number,
    ouPtr: number,
    ovPtr: number,
    ohPtr: number,
  ): number;
  decode_indices(
    encodedPtr: number,
    indexCount: number,
    is32Bit: boolean,
    outIndicesPtr: number,
  ): number;
  tessellate_quantized_mesh(
    qVertsU16Ptr: number,
    vertexCount: number,
    octNormalsPtr: number,
    indicesInPtr: number,
    indexCount: number,
    westIdxPtr: number,
    westLen: number,
    southIdxPtr: number,
    southLen: number,
    eastIdxPtr: number,
    eastLen: number,
    northIdxPtr: number,
    northLen: number,
    paramsF64Ptr: number,
    flags: number,
    outVerticesF32Ptr: number,
    outVerticesCapFloats: number,
    outIndicesU8Ptr: number,
    outSortedEdgesU32Ptr: number,
    outMetaF64Ptr: number,
  ): number;
  batch_rte_encode(
    valuesPtr: number,
    count: number,
    outHighPtr: number,
    outLowPtr: number,
  ): void;
  batch_rte_encode_soa(
    xPtr: number,
    yPtr: number,
    zPtr: number,
    count: number,
    outHxPtr: number,
    outHyPtr: number,
    outHzPtr: number,
    outLxPtr: number,
    outLyPtr: number,
    outLzPtr: number,
  ): void;
  batch_rte_to_eye(
    hxPtr: number,
    hyPtr: number,
    hzPtr: number,
    lxPtr: number,
    lyPtr: number,
    lzPtr: number,
    camHx: number,
    camHy: number,
    camHz: number,
    camLx: number,
    camLy: number,
    camLz: number,
    count: number,
    outXPtr: number,
    outYPtr: number,
    outZPtr: number,
  ): void;
  batch_transform_points(
    matrixPtr: number,
    pxPtr: number,
    pyPtr: number,
    pzPtr: number,
    count: number,
    oxPtr: number,
    oyPtr: number,
    ozPtr: number,
  ): void;
  batch_transform_per_entity(
    matricesPtr: number,
    pxPtr: number,
    pyPtr: number,
    pzPtr: number,
    count: number,
    oxPtr: number,
    oyPtr: number,
    ozPtr: number,
  ): void;
  batch_mat4_multiply(
    aMatricesPtr: number,
    bMatrixPtr: number,
    count: number,
    outMatricesPtr: number,
  ): void;
  batch_mat4_premultiply(
    parentMatrixPtr: number,
    localMatricesPtr: number,
    count: number,
    outMatricesPtr: number,
  ): void;
  batch_distance_squared(
    pxPtr: number,
    pyPtr: number,
    pzPtr: number,
    camX: number,
    camY: number,
    camZ: number,
    count: number,
    outDistSqPtr: number,
  ): void;
  lod_filter(
    distSqPtr: number,
    thresholdSq: number,
    count: number,
    visibilityPtr: number,
  ): number;
  compact_visible(
    visibilityPtr: number,
    count: number,
    outIndicesPtr: number,
  ): number;
  batch_aabb_frustum_test(
    cxPtr: number,
    cyPtr: number,
    czPtr: number,
    hxPtr: number,
    hyPtr: number,
    hzPtr: number,
    planesPtr: number,
    count: number,
    visPtr: number,
  ): number;
  rasterize_water_mask_tile?(
    paramsF64Ptr: number,
    paramsU32Ptr: number,
    baseBytesPtr: number,
    polyMetaPtr: number,
    polyRingsPtr: number,
    polyRingsTotal: number,
    polyCoordsPtr: number,
    polyCoordsTotal: number,
    riverMetaPtr: number,
    riverCoordsPtr: number,
    riverCoordsTotal: number,
    bathyDepthsPtr: number,
    outHydroPtr: number,
    outBathyPtr: number,
  ): number;
  edt_2d_sdf?(
    maskPtr: number,
    width: number,
    height: number,
    maxDistPx: number,
    outSdfPtr: number,
  ): number;
  bathymetry_central_diff_slope?(
    depthsPtr: number,
    width: number,
    height: number,
    dxMeters: number,
    dyMeters: number,
    outSlopePtr: number,
  ): number;
  ocean_cdlod_cull_candidates?(
    candidatesPtr: number,
    count: number,
    camX: number,
    camY: number,
    camZ: number,
    camLonRad: number,
    camLatRad: number,
    planesRtePtr: number,
    planeCount: number,
    outMinDistPtr: number,
    outVisPtr: number,
  ): number;
  ocean_cdlod_build_and_pack_leaves?(
    leavesPtr: number,
    count: number,
    camX: number,
    camY: number,
    camZ: number,
    camLonRad: number,
    camLatRad: number,
    splitScale: number,
    tideMode: number,
    datumShift: number,
    tideExag: number,
    gridI16Ptr: number,
    gridMetaPtr: number,
    constituentCount: number,
    phasorsPtr: number,
    ephemerisPtr: number,
    inCornerTidesPtr: number,
    outLeafMetaPtr: number,
    outMortonPtr: number,
    outGpuPtr: number,
  ): number;
  mvt_decode_varints?(
    bytesPtr: number,
    byteLen: number,
    outU32Ptr: number,
    maxOut: number,
  ): number;
  mvt_decode_geometry_commands?(
    cmdsPtr: number,
    cmdLen: number,
    geomType: number,
    outXyPtr: number,
    maxPts: number,
    outPartEndsPtr: number,
    maxParts: number,
    outCountsPtr: number,
  ): number;
  mvt_earcut_polygon?(
    xyPtr: number,
    vertexCount: number,
    holeIndicesPtr: number,
    holeCount: number,
    outIndicesPtr: number,
    maxIndices: number,
  ): number;
  mvt_project_tile_coords_rtc?(
    xyPtr: number,
    vertexCount: number,
    extent: number,
    tileX: number,
    tileY: number,
    tileZ: number,
    originX: number,
    originY: number,
    originZ: number,
    rsqX: number,
    rsqY: number,
    rsqZ: number,
    height: number,
    outRtcF32Ptr: number,
  ): number;
  zstd_frame_content_size?(srcPtr: number, srcLen: number): number;
  zstd_decompress_into?(
    srcPtr: number,
    srcLen: number,
    dstPtr: number,
    dstCap: number,
  ): number;
  tipsify_indices?(
    indicesPtr: number,
    indexCount: number,
    vertexCount: number,
    cacheSize: number,
    outIndicesPtr: number,
  ): number;
  reorder_pre_vertex_cache?(
    indicesPtr: number,
    indexCount: number,
    vertexCount: number,
    outIndicesPtr: number,
    outOldToNewPtr: number,
  ): number;
  compress_normals_and_st?(
    normalsPtr: number,
    stPtr: number,
    tangentsPtr: number,
    bitangentsPtr: number,
    vertexCount: number,
    flags: number,
    outCompressedPtr: number,
  ): number;
  bitstream_popcount_and_rank?(
    bytesPtr: number,
    byteLen: number,
    lengthBits: number,
    outRankBlocksPtr: number,
    maxBlocks: number,
  ): number;
  obb_from_points_f64?(
    pointsXyzPtr: number,
    pointCount: number,
    outCenterHalfAxesPtr: number,
  ): number;
  build_terrain_height_grid_16x16?(
    uPtr: number,
    vPtr: number,
    vertexCount: number,
    indicesPtr: number,
    indexCount: number,
    outCellOffsetsPtr: number,
    outTriListPtr: number,
    maxTriEntries: number,
  ): number;
  query_terrain_height_grid_batch?(
    uPtr: number,
    vPtr: number,
    hPtr: number,
    vertexCount: number,
    indicesPtr: number,
    indexCount: number,
    cellOffsetsPtr: number,
    triListPtr: number,
    triListLen: number,
    minHeight: number,
    maxHeight: number,
    queryUvPtr: number,
    queryCount: number,
    outHeightsPtr: number,
  ): number;
  obb_frustum_sse_cull_batch?(
    camX: number,
    camY: number,
    camZ: number,
    sseDenominator: number,
    planesPtr: number,
    centersPtr: number,
    halfAxesPtr: number,
    radiiGeoErrPtr: number,
    visOutPtr: number,
    sseOutPtr: number,
    count: number,
  ): number;
}

export function align16(byteLength: number): number;
export function isCesiumWasmAccelerationEnabled(): boolean;
export function getCesiumWasm(): CesiumWasmGlueLike | null;
export function getCesiumWasmMemory(): WebAssembly.Memory | undefined;
export function isCesiumWasmReady(): boolean;
export function isCesiumWasmSimdActive(): boolean;
export function isCesiumWasmRelaxedSimdActive(): boolean;
export function isCesiumWasmResizableMemoryActive(): boolean;
export interface CesiumWasmLoadOptions {
  requireSimd?: boolean;
  requireRelaxedSimd?: boolean;
}

export function loadCesiumWasm(
  bridgeName?: string,
  glueUrlOverride?: string,
  options?: CesiumWasmLoadOptions,
): Promise<boolean>;
export function _setCesiumWasmForTest(
  mockModule: Partial<CesiumWasmGlueLike> | null,
  mockExports?: CesiumWasmExportsLike | null,
  simdActive?: boolean,
): void;

declare const WasmLoader: {
  accelerationEnabled: boolean;
  readonly align16: typeof align16;
  readonly isCesiumWasmAccelerationEnabled: typeof isCesiumWasmAccelerationEnabled;
  readonly getCesiumWasm: typeof getCesiumWasm;
  readonly getCesiumWasmMemory: typeof getCesiumWasmMemory;
  readonly isCesiumWasmReady: typeof isCesiumWasmReady;
  readonly isCesiumWasmSimdActive: typeof isCesiumWasmSimdActive;
  readonly isCesiumWasmRelaxedSimdActive: typeof isCesiumWasmRelaxedSimdActive;
  readonly isCesiumWasmResizableMemoryActive: typeof isCesiumWasmResizableMemoryActive;
  readonly loadCesiumWasm: typeof loadCesiumWasm;
  readonly _setCesiumWasmForTest: typeof _setCesiumWasmForTest;
};

export default WasmLoader;
