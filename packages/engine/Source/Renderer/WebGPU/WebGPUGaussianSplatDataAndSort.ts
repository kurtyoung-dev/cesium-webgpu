import { BoundingSphere, Cartesian3, Matrix4 } from "@cesium/core";
import type { WebGPUPipelineConfig } from "./WebGPUDrawCommand.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";
import type { WebGPUPipelineRequestGuard } from "./WebGPUPipelineRequestGuard.js";
import type { SplatPipelineResources } from "./WebGPUGaussianSplatPipelines.js";
import type { WebGPUComputePipelineCache } from "./WebGPUComputePipelineCache.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import { WebGPURadixSortDispatcher } from "./WebGPURadixSortDispatcher.js";
import type {
  SplatFrustumSliceEntry,
  SplatPrevCameraSnapshot,
} from "./WebGPUGaussianSplatCullingAndLod.js";
import { createQuadVB } from "./WebGPUUnitGeometryCache.js";

interface GaussianSplatCache {
  uniformBuffer: GPUBuffer | null;
  pipeline: GPURenderPipeline | null;
  oitPipeline: GPURenderPipeline | null;
  pickPipeline: GPURenderPipeline | null;
  // Depth-writing variant of the color pipeline. It keeps the same layout,
  // shaders, and blend state; only `depthWriteEnabled` changes. The dispatcher
  // selects it through `classificationDepthPipeline` when translucent
  // classification needs the splat surface depth. Without this variant,
  // classifiers pass through the alpha-blended splats to the next opaque
  // surface.
  depthWritePipeline: GPURenderPipeline | null;
  shaderModule: GPUShaderModule | null;
  bindGroup: GPUBindGroup | null;
  quadVertexBuffer: GPUBuffer | null;
  // Splat attributes live in a read-only storage buffer at group 0 binding 1.
  // The vertex shader indexes it through `sortedIndices[instance_index]`, with
  // the back-to-front permutation at binding 2. Reallocation of either buffer
  // invalidates the bind group.
  splatBuffer: GPUBuffer | null;
  sortedIndexBuffer: GPUBuffer | null;
  sortedIndexCount: number;
  // Packed spherical-harmonic coefficients at group 0 binding 4, uploaded
  // verbatim from `_shData`. A 16-byte placeholder keeps the binding valid for
  // content without coefficients, allowing both shader variants to share one
  // layout.
  shBuffer: GPUBuffer | null;
  // Identity of the `_shData` view last uploaded — the same producer-identity
  // dirty signal `splatSourceToken` is, and for the same reason: a snapshot
  // rebuild that lands on the same count and degree still publishes a fresh
  // subarray over a reused scratch buffer, so neither count nor degree is a
  // sufficient signal on its own.
  shSourceToken: ArrayBufferView | null;
  // Degree resident in `shBuffer` (0 = none), packed into the UBO each frame
  // as `u.shDegree`.
  shDegree: number;
  // Whether the SH term is active for the resident data. Separate from
  // `resourcesShEnabled` (which describes the compiled pipelines) for exactly
  // the reason `layoutPacked` / `resourcesLayoutPacked` are separate: the two
  // are legitimately out of step while a cold variant compiles.
  shEnabled: boolean;
  resourcesShEnabled: boolean;
  // The attribute-record layout currently held by `splatBuffer`, and
  // therefore which `SPLAT_PACKED_WASM` shader variant the pipelines must be
  // built from. `true` = the 32-byte WASM `generate_splat_texture` record
  // (production); `false` = the legacy 64-byte 16-f32 record used by
  // synthetic primitives. This drives `splatRecordBytes`, the velocity prev-buffer
  // size, and whether the in-renderer comparator sort is reachable at all.
  layoutPacked: boolean;
  // The layout the pipeline resources were compiled for. Tracked separately
  // from `layoutPacked` (which describes the resident buffer) because the two
  // are legitimately out of step for the frames between a layout flip and the
  // pipeline resolving: `tryResolveSplatPipelines` returns early while a cold
  // variant compiles, and the buffer commit sits below that return. Comparing
  // the flip against the buffer's layout would therefore re-invalidate — and
  // re-request — the pipelines on every frame of that window.
  resourcesLayoutPacked: boolean;
  // Bytes per splat in `splatBuffer` — 32 packed, 64 legacy. Kept next to
  // `layoutPacked` so every size computation reads one number instead of
  // re-deriving the stride at each site and risking a producer-consumer
  // disagreement.
  splatRecordBytes: number;
  // Identity of the object that produced the resident bytes: the packed
  // payload object for the production path, the typed array itself for the
  // legacy path. A count-preserving re-commit (a snapshot rebuild that lands
  // on the same splat count) changes this and nothing else, so the count alone
  // is not a sufficient dirty signal.
  splatSourceToken: object | null;
  // Identity and length of the `primitive._indexes` permutation last
  // uploaded to `sortedIndexBuffer`. The WASM radix sort resolves into a fresh
  // array, so identity is the re-upload signal.
  providedIndexSource: ArrayBufferView | null;
  // Provenance of the resident permutation, mirrored from the
  // producer's stamp (`GaussianSplatPrimitive._indexesSortSequence` /
  // `_indexesDataGeneration`). The upload boundary is the swap point, so this
  // pair is what makes the swap monotonic: a resolution for an older camera
  // pose, or for a superseded data generation, is refused rather than allowed
  // to regress the order already on the GPU. `-1` means nothing is resident
  // (the identity seed), which every stamped permutation beats.
  providedIndexSequence: number;
  providedIndexGeneration: number;
  // Sorting counters expose the actual execution path. `comparatorSorts`
  // counts synchronous main-thread sorts, `providedSortUploads` counts worker
  // permutations uploaded, and `supersededSortUploads` counts stale worker
  // results rejected by the sequence guard.
  comparatorSorts: number;
  providedSortUploads: number;
  supersededSortUploads: number;
  gpuRadixSorts?: number;
  gpuIndirectDrawArgsBuffer?: GPUBuffer | null;
  radixSortDispatcher?: WebGPURadixSortDispatcher | null;
  // CPU-side sorted permutation staging; reused across frames when the count
  // is unchanged. Identity until the async sort resolves.
  sortIndices: Uint32Array | null;
  // Camera pose at the last sort, used to avoid sorting until the view moves enough.
  lastSortCameraDir: Cartesian3 | null;
  // Externally forced re-sort request for the legacy comparator path. It skips
  // the view-angle throttle once; the production path takes its
  // demand from the shared `shouldStartSteadySort` in the primitive instead.
  sortRequestPending: boolean;
  splatCount: number;
  command: CesiumAnyDrawCommand | null;
  pickCommand: CesiumAnyDrawCommand | null;
  initialized: boolean;
  lastRevision: number;
  // Model-space bounds of the resident splat centres, recomputed only when the
  // attribute bytes change (in the same block that uploads them, so it adds no
  // new asymptotic cost), and the world-space sphere the draw command carries.
  // Kept separate because the model matrix can change every frame while the
  // data does not: the per-frame work is one `BoundingSphere.transform`, not a
  // rescan.
  localBoundingSphere: BoundingSphere | null;
  worldBoundingSphere: BoundingSphere | null;
  // Rebuild guard mirroring the format-generation guard. When the scene
  // log-depth switch flips, the color and depth-write pipelines recompile from
  // the other shader-module variant.
  logDepthEnabled: boolean;
  // Tracks the independent pick log-depth switch used to build the pick
  // pipeline, so changing it rebuilds that pipeline without conflating it with
  // scene log depth.
  pickLogDepthEnabled: boolean;
  pipelineLayout: GPUPipelineLayout | null;
  // Shader source and configuration published together to the dynamic OIT
  // fallback. Both come from the same pipeline resources so shader variant
  // axes cannot drift from the bind-group layout.
  oitFallbackShaderCode: string | null;
  oitFallbackConfig: WebGPUPipelineConfig | null;
  // OIT shader injection can fail, so the optional OIT pipeline stays outside
  // the central cache and preserves the fall-through-to-null behavior. The
  // color and pick pipelines use the central cache.
  pipelineRequestPending: boolean;
  // Standard and velocity descriptors share one pipeline-resource lifetime,
  // so overlapping requests remain current until those resources are replaced.
  pipelineRequestGuard: WebGPUPipelineRequestGuard<SplatPipelineResources>;

  // Motion-vector state maintains a one-frame-lagged copy of splat attributes:
  // `splatData` tracks the current upload, `prevSplatData` is promoted after
  // velocity dispatch, and `prevSplatBuffer` mirrors the previous positions on
  // the GPU. The velocity pipeline resolves through the central cache.
  // Static splat clouds have prev=curr → velocity=0 (camera-only TAA
  // fallback handles motion). For animated splats (rare; the loader
  // typically locks splat data at content load), per-splat velocity
  // is captured via the parallel buffer.
  splatData: ArrayBufferView | null;
  prevSplatData: ArrayBufferView | null;
  prevSplatBuffer: GPUBuffer | null;
  velocityPipeline: GPURenderPipeline | null;
  velocityPipelineDescriptor: WebGPURenderPipelineDescriptor | null;
  velocityPipelineRequestPending: boolean;
  // Monotonic counter bumped at the single `splatBuffer` content-write
  // (rebuild) site; the identity-case prev buffer re-seeds once via
  // copyBufferToBuffer then skips the per-frame CPU re-upload while the
  // revision is unchanged.
  instanceDataRevision: number;
  // Projection/frustum/velocity/effects helpers state:
  baseUniforms?: Float32Array<ArrayBuffer>;
  frustumSlices?: Map<number, SplatFrustumSliceEntry>;
  prevFrameState?: SplatPrevCameraSnapshot;
  viewportW?: number;
  viewportH?: number;
  gpuSortFailed?: boolean;
  // The `instanceDataRevision` resident in `prevSplatBuffer`; `undefined` =
  // unknown or stale means re-seed. Reset on previous-buffer reallocation.
  prevBufferRevision: number | undefined;
}

// The only vertex buffer is the six-vertex quad at location 0. Splat
// attributes are read from group 0 binding 1 through
// `sortedIndices[instance_index]`, so rasterization follows back-to-front depth
// order.
const SPLAT_VERTEX_BUFFERS: GPUVertexBufferLayout[] = [
  {
    arrayStride: 8,
    stepMode: "vertex" as GPUVertexStepMode,
    attributes: [
      {
        shaderLocation: 0,
        offset: 0,
        format: "float32x2" as GPUVertexFormat,
      },
    ],
  },
];

// Re-sort when the camera view direction has rotated more than about 0.5
// degrees or moved enough relative to the splat cloud. This mirrors the WebGL cadence
// (GaussianSplatPrimitive DEFAULT_SORT_MIN_ANGLE_RADIANS).
const SORT_MIN_ANGLE_COS = Math.cos(0.008726646259971648);
// A legacy-layout cloud this large would make the synchronous
// comparator a visible main-thread stall. The three in-tree exercisers are 3,
// 27 and a handful of splats, so this can only fire for an out-of-tree producer
// that should be supplying `_indexes` instead. Diagnostic only: the sort still
// runs, so no feature is bypassed to protect a metric.
const COMPARATOR_STALL_SPLATS = 65536;
const _reportedComparatorStall = new WeakSet<object>();
const scratchSortDir = new Cartesian3();
const scratchSortMV = new Matrix4();
const scratchFullFrustumMvp = new Matrix4();

/**
 * Returns the transform from splat model space to world space.
 *
 * A production `GaussianSplatPrimitive` has no `modelMatrix` member: its WebGL
 * DrawCommand is built with `modelMatrix: primitive._rootTransform`
 * (`GaussianSplatPrimitive.js:2307-2321`), the ENU frame at the tileset
 * bounding-sphere centre that `transformTile` bakes every tile into so
 * `view * modelMatrix` stays numerically small. Reading `modelMatrix` alone
 * resolves to identity for real content and places the cloud at the geocentre.
 *
 * `_rootTransform` wins when present; synthetic primitives set
 * `modelMatrix` and no `_rootTransform`, so they are unaffected.
 *
 * @private
 */
function splatModelMatrix(primitive: CesiumObjectWithWebGPUCache): Matrix4 {
  const fields = primitive as unknown as {
    _rootTransform?: Matrix4;
    modelMatrix?: Matrix4;
  };
  return fields._rootTransform ?? fields.modelMatrix ?? Matrix4.IDENTITY;
}

/**
 * Sorts legacy splat indices back-to-front by eye-space centre depth and
 * uploads the permutation read through `sortedIndices[instance_index]`.
 * Camera-angle throttling amortizes the synchronous comparator.
 *
 * This fallback is deliberately retained for synthetic primitives that carry
 * the legacy 16-float record without a worker-produced `_indexes` permutation.
 * Removing it would make the sort, globe-occlusion, and transparency fixtures
 * draw in identity order. Packed production data returns before the comparator
 * because large clouds must use the asynchronous worker sort.
 *
 * @private
 */
function maybeSortSplats(
  device: GPUDevice,
  primitive: CesiumObjectWithWebGPUCache,
  frameState: CesiumFrameState,
  cache: GaussianSplatCache,
): void {
  const count = cache.splatCount;
  if (count === 0 || !cache.sortedIndexBuffer) {
    return;
  }
  // Packed production data takes its permutation from the WASM radix sort the
  // shared pipeline already ran (`primitive._indexes`), uploaded by
  // `uploadProvidedSortOrder` above; this comparator is the legacy-layout
  // fallback only. Removing this line puts a synchronous 286k-element
  // main-thread sort back on every qualifying frame.
  if (cache.layoutPacked) {
    return;
  }
  const splatData = (cache.splatData ?? null) as Float32Array | null;
  // Need the interleaved 64-byte (16-float) records to read positions.
  if (!splatData || splatData.length < count * 16) {
    return;
  }

  const camera = (
    frameState as unknown as { camera?: { directionWC?: Cartesian3 } }
  ).camera;
  const dir = camera?.directionWC;
  // Throttle: skip if the view direction hasn't rotated past the threshold.
  if (dir && cache.lastSortCameraDir) {
    const cosAngle = Cartesian3.dot(
      Cartesian3.normalize(dir, scratchSortDir),
      cache.lastSortCameraDir,
    );
    if (cosAngle >= SORT_MIN_ANGLE_COS && !cache.sortRequestPending) {
      return;
    }
  }

  // modelView = view * modelMatrix (the eye-space transform of model-space
  // splat positions). The renderer packs the same MV (with the translation
  // column zeroed for RTE) into the UBO below; the full MV remains here so the
  // depth key is the true eye-space z.
  const us = (
    frameState as unknown as { context: { uniformState: { view: Matrix4 } } }
  ).context.uniformState;
  const mm = splatModelMatrix(primitive);
  Matrix4.multiply(us.view, mm, scratchSortMV);
  const m0 = scratchSortMV[2];
  const m1 = scratchSortMV[6];
  const m2 = scratchSortMV[10];
  const m3 = scratchSortMV[14];

  let indices = cache.sortIndices;
  if (!indices || indices.length !== count) {
    indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      indices[i] = i;
    }
    cache.sortIndices = indices;
  }

  // Eye-space z for each splat (the depth-sort key). Interleaved layout is
  // [posHigh(0-2), posLow(3-5), covA(6-8), covB(9-11), color(12-15)]; the
  // world position is posHigh + posLow.
  const depth = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const base = i * 16;
    const px = splatData[base] + splatData[base + 3];
    const py = splatData[base + 1] + splatData[base + 4];
    const pz = splatData[base + 2] + splatData[base + 5];
    depth[i] = m0 * px + m1 * py + m2 * pz + m3;
  }

  // Ascending eye-space z = farthest (most negative) first → back-to-front for
  // the premultiplied over-blend operator.
  Array.prototype.sort.call(
    indices,
    (a: number, b: number) => depth[a] - depth[b],
  );
  // Count at the point the comparator runs so throttled and early-returned
  // frames do not inflate the diagnostic.
  cache.comparatorSorts++;
  // A main-thread comparator sort at this size can stall the frame and can
  // occur only if a legacy-layout producer grows beyond small synthetic-input
  // scale. The sort still runs, but a one-time warning makes the stall
  // diagnosable.
  if (
    count >= COMPARATOR_STALL_SPLATS &&
    !_reportedComparatorStall.has(cache)
  ) {
    _reportedComparatorStall.add(cache);
    console.error(
      `[CesiumJS:webgpu] GaussianSplat legacy comparator sorted ${count} splats on the main thread. The async WASM radix sort (primitive._indexes) is the production path; a producer this large must supply it.`,
    );
  }

  device.queue.writeBuffer(cache.sortedIndexBuffer, 0, indices);
  if (dir) {
    cache.lastSortCameraDir = Cartesian3.normalize(
      dir,
      cache.lastSortCameraDir ?? new Cartesian3(),
    );
  }
  cache.sortRequestPending = false;
}

/**
 * The bytes the packed WASM texture generator produced for this primitive,
 * carried on the snapshot as `{ width, height, data }` and committed to
 * `primitive._packedSplatTextureData` by `GaussianSplatPrimitive.commitSnapshot`
 * only on the native branch (WebGL holds the same bytes in a `Texture`).
 *
 * @private
 */
interface PackedSplatTextureData {
  width: number;
  height: number;
  data: Uint32Array;
}

/** Bytes per splat in each attribute-record layout. @private */
const PACKED_SPLAT_RECORD_BYTES = 32;
const LEGACY_SPLAT_RECORD_BYTES = 64;
/** u32 words per splat in the packed WASM record. @private */
const PACKED_SPLAT_RECORD_WORDS = PACKED_SPLAT_RECORD_BYTES / 4;
// Floating-point lanes per legacy record, the unit `computeLocalSplatBoundingSphere`
// strides by. Derived from the byte size for the same reason the word count is:
// a literal here could drift from the record the shader decodes.
const LEGACY_SPLAT_RECORD_FLOATS = LEGACY_SPLAT_RECORD_BYTES / 4;

/**
 * Payloads whose short-buffer error has already been reported. Tracking them
 * weakly reports each bad payload once without retaining retired snapshots.
 *
 * @private
 */
const _reportedShortPayloads = new WeakSet<object>();

/**
 * Resolves the attribute bytes offered by a primitive and their layout.
 *
 * Two producers exist and are not interchangeable:
 *
 *   * `_packedSplatTextureData` — the WASM `generate_splat_texture` output,
 *     8 u32 per splat for production. Consuming it verbatim avoids a CPU repack,
 *     uses half the GPU memory of the expanded record, and keeps covariance
 *     bits identical to the WebGL `RGBA32UI` texture.
 *   * `_splatData` / `_renderResources.splatBuffer` — the legacy 16-f32
 *     record. Nothing in `packages/` emits it, but synthetic inputs can.
 *
 * `computeSplatTextureLayout` pads the packed buffer out to the full
 * `width * height * 4` texture footprint, but the splat records themselves are
 * a tight `count * 8` run at the front of it. The GLSL row addressing
 * (`(i & rowMask) << 1`, `i >> rowShift` at width `maximumTextureSize`) reduces
 * to texel `2*i` exactly, which is why the padding can be sliced off rather
 * than decoded around.
 *
 * @private
 */
function resolveSplatSource(primitive: CesiumObjectWithWebGPUCache): {
  view: ArrayBufferView | null;
  count: number;
  packed: boolean;
  token: object | null;
} {
  const fields = primitive as unknown as {
    _splatData?: ArrayBufferView;
    _renderResources?: { splatBuffer?: ArrayBufferView };
    _splatCount?: number;
    _packedSplatTextureData?: PackedSplatTextureData;
    _numSplats?: number;
  };
  const legacy = fields._splatData ?? fields._renderResources?.splatBuffer;
  if (legacy) {
    return {
      view: legacy,
      count: fields._splatCount ?? 0,
      packed: false,
      token: legacy,
    };
  }
  const payload = fields._packedSplatTextureData;
  const count = fields._numSplats ?? 0;
  if (payload?.data && count > 0) {
    const words = count * PACKED_SPLAT_RECORD_WORDS;
    if (payload.data.length < words) {
      // The shared layout pass guarantees `data.length >= count * 8`; a short
      // buffer would make the vertex shader read out of bounds, which WebGPU
      // clamps to zero and silently truncates the cloud. This boundary reports
      // the producer/consumer stride disagreement once per payload.
      if (!_reportedShortPayloads.has(payload)) {
        _reportedShortPayloads.add(payload);
        console.error(
          `[CesiumJS:webgpu] GaussianSplat packed payload is short: ${payload.data.length} u32 for ${count} splats (need ${words}). Splat draw skipped.`,
        );
      }
      return { view: null, count: 0, packed: true, token: null };
    }
    return {
      view: payload.data.subarray(0, words),
      count,
      packed: true,
      // The payload object, not the subarray: a fresh subarray view is
      // allocated on every call, so its identity would report "changed" every
      // frame and re-upload 9 MB per frame on `tower`.
      token: payload,
    };
  }
  return { view: null, count: 0, packed: false, token: null };
}

/**
 * Returns the spherical-harmonic bands per splat for a degree.
 *
 * The JS twin of the WGSL `splatShCoefficientCount` and the GLSL
 * `coefficientCount[3] = uint[3](3u, 8u, 15u)` table. Kept here (rather than
 * read off the snapshot's `shCoefficientCount`) so the consumer derives the
 * stride from the same quantity as the shader. A producer degree/count
 * disagreement then appears as a short buffer below instead of as a
 * silently mis-strided read.
 *
 * @private
 */
function splatShBandCount(degree: number): number {
  if (degree >= 3) {
    return 15;
  }
  if (degree >= 2) {
    return 8;
  }
  return 3;
}

/** u32 words per SH coefficient — an f16 (r, g) pair plus an f16 b. @private */
const SH_COEFFICIENT_WORDS = 2;

/**
 * Payloads whose short-SH-buffer error has already been reported. Same
 * once-per-payload latching as `_reportedShortPayloads`.
 *
 * @private
 */
const _reportedShortShPayloads = new WeakSet<object>();

/**
 * Resolves the spherical-harmonic coefficients offered by a primitive and
 * their degree.
 *
 * `GaussianSplatPrimitive.commitSnapshot` publishes `_shData` (the aggregated,
 * f16-packed `Uint32Array`) and `_sphericalHarmonicsDegree` for both backends.
 * The WebGL path additionally regroups the same array into an `RG32UI` texture,
 * which is a pure row-padding rearrangement of these bytes. Consuming the flat
 * array verbatim is therefore bit-exact against WebGL and needs no new producer.
 *
 * Returns `enabled: false` — i.e. degree 0, base colour only — for content with
 * no SH, and for a payload too short to describe `count` splats at its declared
 * degree. The degrade-to-zero decision for an over-tall coefficient texture is
 * not made here: it is made once, backend-neutrally, in
 * `GaussianSplatPrimitive.applySphericalHarmonicsBudget`, and reaches this
 * function as degree 0 on both backends.
 *
 * @private
 */
function resolveSplatShSource(
  primitive: CesiumObjectWithWebGPUCache,
  count: number,
): {
  view: ArrayBufferView | null;
  degree: number;
  enabled: boolean;
  token: ArrayBufferView | null;
} {
  const fields = primitive as unknown as {
    _shData?: Uint32Array;
    _sphericalHarmonicsDegree?: number;
  };
  const shData = fields._shData;
  const degree = fields._sphericalHarmonicsDegree ?? 0;
  if (!shData || !(degree >= 1) || count <= 0) {
    return { view: null, degree: 0, enabled: false, token: null };
  }
  const words = count * splatShBandCount(degree) * SH_COEFFICIENT_WORDS;
  if (shData.length < words) {
    // A short spherical-harmonic payload would make the vertex shader read out
    // of bounds. WebGPU clamps that read to zero, silently dropping the
    // view-dependent color for part of the cloud, so report the
    // producer/consumer stride disagreement once per payload.
    if (!_reportedShortShPayloads.has(shData)) {
      _reportedShortShPayloads.add(shData);
      console.error(
        `[CesiumJS:webgpu] GaussianSplat SH payload is short: ${shData.length} u32 for ${count} splats at degree ${degree} (need ${words}). Spherical harmonics disabled for this cloud.`,
      );
    }
    return { view: null, degree: 0, enabled: false, token: null };
  }
  return {
    view: shData.length === words ? shData : shData.subarray(0, words),
    degree,
    enabled: true,
    // The source array, not the trimmed subarray: `subarray` allocates a fresh
    // view on every call, so its identity would report "changed" every frame.
    token: shData,
  };
}

/**
 * Computes a model-space bounding sphere over resident splat centers.
 *
 * `View.createPotentiallyVisibleSet` gives a command with no `boundingVolume`
 * the camera's worst-case span (`View.js:382-392`). Under log depth that span
 * is `[0.1, 1e10]`, whose 1e11 ratio splits into two depth slices. The
 * volume-less command then bins into both, while the globe (whose tiles carry real
 * bounding volumes) bins only into the near one. The frustum loop clears depth
 * between slices (`WebGPUSceneRendererFrustumLoop.ts:251-253`) and preserves
 * color, so a far-slice splat draw can test against a depth buffer without the
 * globe.
 *
 * Real content uses `tileset.boundingSphere`, while custom and synthetic
 * primitives may have no tileset. Deriving the sphere here prevents those
 * producers from silently inheriting the worst-case span.
 *
 * Called only from the attribute-commit block, which already walks the same
 * bytes to upload them and already fills an O(n) identity permutation. Two
 * allocation-free passes (AABB, then exact radius about its centre) add no new
 * asymptotic cost and nothing per frame — the per-frame work is one
 * `BoundingSphere.transform` at the command site.
 *
 * The Gaussian footprint from each splat's covariance is deliberately excluded.
 * The command is not `cull`-gated — `Scene.isVisible` returns true immediately
 * for `!command.cull` (`Scene.js:3746`) — so this volume can never clip a splat
 * out of the frame; it feeds slice binning, the scene near/far accumulators and
 * the back-to-front sort key, all of which work in kilometres-to-megametres
 * while a splat's footprint is metres. Adding it would mean decoding f16
 * covariance for the packed layout to move a slice boundary that cannot move.
 *
 * @param view - the resident attribute bytes (legacy 16-f32 or packed 8-u32).
 * @param count - splat count.
 * @param packed - true for the WASM `SPLAT_PACKED_WASM` record layout.
 * @returns the model-space sphere, or null when there is nothing to bound.
 */
function computeLocalSplatBoundingSphere(
  view: ArrayBufferView,
  count: number,
  packed: boolean,
): BoundingSphere | null {
  if (count <= 0) {
    return null;
  }
  // Both layouts are read as f32 over the same bytes: the packed record stores
  // position as three u32 words that the WGSL `bitcast<f32>`s, and reading them
  // through a Float32Array is that same reinterpretation, bit-exact.
  const stride = packed
    ? PACKED_SPLAT_RECORD_WORDS
    : LEGACY_SPLAT_RECORD_FLOATS;
  const needed = count * stride;
  if (view.byteOffset % 4 !== 0 || view.byteLength < needed * 4) {
    return null;
  }
  const f32 = new Float32Array(view.buffer, view.byteOffset, needed);

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const base = i * stride;
    // RTE: the legacy record splits the model-space position into high + low
    // words (the packed WASM record has no low word — the f32 IS the data's
    // precision ceiling, see `loadSplat`). Recombining here mirrors the vertex
    // shader exactly; the sum is model-space and metre-scale by construction.
    const x = packed ? f32[base] : f32[base] + f32[base + 3];
    const y = packed ? f32[base + 1] : f32[base + 1] + f32[base + 4];
    const z = packed ? f32[base + 2] : f32[base + 2] + f32[base + 5];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      // A NaN centre would poison the sphere and, through it, the scene near/far
      // accumulators — every other command's slice assignment with it. Skip the
      // record; an entirely non-finite cloud falls through to null below.
      continue;
    }
    if (x < minX) {
      minX = x;
    }
    if (y < minY) {
      minY = y;
    }
    if (z < minZ) {
      minZ = z;
    }
    if (x > maxX) {
      maxX = x;
    }
    if (y > maxY) {
      maxY = y;
    }
    if (z > maxZ) {
      maxZ = z;
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    return null;
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  // Exact radius about the AABB centre rather than half the diagonal: the
  // diagonal over-bounds a flat or linear cloud (common for a single tile) by
  // up to sqrt(3), which would widen the scene far plane for everyone.
  let radiusSquared = 0.0;
  for (let i = 0; i < count; i++) {
    const base = i * stride;
    const x = (packed ? f32[base] : f32[base] + f32[base + 3]) - cx;
    const y = (packed ? f32[base + 1] : f32[base + 1] + f32[base + 4]) - cy;
    const z = (packed ? f32[base + 2] : f32[base + 2] + f32[base + 5]) - cz;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      continue;
    }
    const d = x * x + y * y + z * z;
    if (d > radiusSquared) {
      radiusSquared = d;
    }
  }
  return new BoundingSphere(
    new Cartesian3(cx, cy, cz),
    Math.sqrt(radiusSquared),
  );
}

/**
 * Consumes an asynchronous radix-sort permutation atomically at the buffer
 * upload boundary.
 *
 * `GaussianSplatPrimitive` schedules `GaussianSplatSorter.radixSortIndexes` on
 * a task-processor worker for both backends and publishes the
 * resolved permutation to `_indexes` with a `(sequence, dataGeneration)` stamp.
 * The WebGPU draw indexes through `sortedIndices[instance_index]`, so consuming
 * it is a single buffer write — which is exactly what makes the swap atomic:
 * `writeBuffer` snapshots the source at call time, so the frame either draws
 * the whole old permutation or the whole new one. There is no window in which
 * half the splats are ordered for one camera and half for another.
 *
 * The two failure modes this guards, in order of how they'd actually be hit:
 *
 *   * **Torn order** — impossible by construction (one write, whole array), and
 *     the length check refuses a permutation that does not describe the buffer.
 *   * **Regression** — a resolution for camera A arriving after one for camera
 *     B. The producer's `isActiveSort` already refuses those, but this consumer
 *     reads `_indexes` off an arbitrary synthetic object, so it re-derives
 *     the ordering itself from the
 *     stamp rather than trusting a scheduler in another module. A refused
 *     resolution leaves the previous permutation resident and still returns
 *     `true`: stale-but-consistent beats falling back to a synchronous sort.
 *
 * An unstamped producer without `_indexesSortSequence` keeps the legacy
 * identity-only behaviour, so the legacy synthetic path is unchanged.
 *
 * @returns {boolean} `true` when a provided permutation is resident, so the
 *   comparator fallback must not run.
 * @private
 */
function uploadProvidedSortOrder(
  device: GPUDevice,
  primitive: CesiumObjectWithWebGPUCache,
  cache: GaussianSplatCache,
): boolean {
  const fields = primitive as unknown as {
    _indexes?: Uint32Array;
    _indexesSortSequence?: number;
    _indexesDataGeneration?: number;
  };
  const indexes = fields._indexes;
  const count = cache.splatCount;
  // Not resolved yet, or resolved against a different splat count — either way
  // there is nothing that legitimately describes the resident buffer, so no
  // write happens. This ordering is load-bearing: the upload must never precede
  // the resolution check.
  if (
    !indexes ||
    count === 0 ||
    !cache.sortedIndexBuffer ||
    indexes.length !== count
  ) {
    return false;
  }
  if (cache.providedIndexSource === indexes) {
    return true;
  }
  const sequence = fields._indexesSortSequence;
  const generation = fields._indexesDataGeneration;
  if (typeof sequence === "number" && typeof generation === "number") {
    if (
      generation < cache.providedIndexGeneration ||
      (generation === cache.providedIndexGeneration &&
        sequence <= cache.providedIndexSequence)
    ) {
      cache.supersededSortUploads++;
      return true;
    }
  }
  device.queue.writeBuffer(cache.sortedIndexBuffer, 0, indexes);
  // Bookkeeping follows the write so an exception leaves the cache describing
  // the state actually resident on the GPU.
  cache.providedIndexSource = indexes;
  if (typeof sequence === "number" && typeof generation === "number") {
    cache.providedIndexSequence = sequence;
    cache.providedIndexGeneration = generation;
  }
  cache.providedSortUploads++;
  // The comparator's throttle state is meaningless once the worker owns the
  // order; clear it so a later fall-back to the legacy layout re-sorts.
  cache.lastSortCameraDir = null;
  cache.sortRequestPending = false;
  return true;
}

function sortGaussianSplatsForFrame(
  device: GPUDevice,
  context: unknown,
  primitive: CesiumObjectWithWebGPUCache,
  frameState: CesiumFrameState,
  cache: GaussianSplatCache,
  mvpRelativeToEye: ArrayLike<number>,
  modelViewRelativeToEye: ArrayLike<number>,
  encodedCameraHigh: { x: number; y: number; z: number },
  encodedCameraLow: { x: number; y: number; z: number },
  nearPlane: number,
): void {
  const passes = (
    frameState as { passes?: { pick?: boolean; render?: boolean } }
  )?.passes;
  const primFlags = primitive as unknown as {
    enableGpuRadixSort?: boolean;
    forceGpuRadixSort?: boolean;
    gpuSortFailed?: boolean;
  };
  const gpuRequested =
    primFlags.enableGpuRadixSort === true &&
    cache.gpuSortFailed !== true &&
    (primFlags.forceGpuRadixSort === true || cache.splatCount >= 1024);

  // A pick-only frame leaves the GPU sort output of the last rendered frame in
  // place. The CPU path uploads a resolved permutation on every update.
  if (gpuRequested && passes?.pick === true && passes?.render !== true) {
    return;
  }

  if (
    gpuRequested &&
    cache.splatBuffer &&
    cache.sortedIndexBuffer &&
    typeof device.createComputePipeline === "function"
  ) {
    if (!cache.radixSortDispatcher) {
      const ctxCache =
        (
          context as {
            webgpuComputePipelineCache?: WebGPUComputePipelineCache | null;
          }
        )?.webgpuComputePipelineCache ?? null;
      cache.radixSortDispatcher = new WebGPURadixSortDispatcher(device, {
        computePipelineCache: ctxCache,
      });
    }
    const camFrustum = (
      frameState as {
        camera?: { frustum?: { near?: number; projectionMatrix?: Matrix4 } };
      }
    )?.camera?.frustum;
    let sortMvp = mvpRelativeToEye;
    let sortNear = nearPlane > 0 ? nearPlane : 0.1;
    if (camFrustum?.projectionMatrix) {
      for (let i = 0; i < 16; i++) {
        scratchSortMV[i] = modelViewRelativeToEye[i];
      }
      Matrix4.multiply(
        camFrustum.projectionMatrix,
        scratchSortMV,
        scratchFullFrustumMvp,
      );
      sortMvp = scratchFullFrustumMvp as unknown as ArrayLike<number>;
      if (typeof camFrustum.near === "number" && camFrustum.near > 0) {
        sortNear = camFrustum.near;
      }
    }
    const frameEncoder = getAvailableFrameCommandEncoder(context);
    const encoder =
      frameEncoder ??
      device.createCommandEncoder({ label: "GaussianSplat_RadixSort" });
    const out = cache.radixSortDispatcher.preprocessAndSortGaussianSplats(
      encoder,
      {
        splatBuffer: cache.splatBuffer,
        splatCount: cache.splatCount,
        layoutPacked: cache.layoutPacked,
        mvpRelativeToEye: sortMvp,
        modelViewRelativeToEye,
        encodedCameraHigh,
        encodedCameraLow,
        nearPlane: sortNear,
        frustumGuardBand: 1.5,
        sortBackToFront: true,
        destinationIndexBuffer: cache.sortedIndexBuffer,
      },
    );
    if (!frameEncoder) {
      device.queue.submit([encoder.finish()]);
    }
    if (out) {
      cache.gpuRadixSorts = (cache.gpuRadixSorts ?? 0) + 1;
      cache.gpuIndirectDrawArgsBuffer = out.indirectDrawArgsBuffer;
      return;
    }
    cache.gpuSortFailed = true;
    primFlags.gpuSortFailed = true;
  }

  cache.gpuIndirectDrawArgsBuffer = null;
  if (!uploadProvidedSortOrder(device, primitive, cache)) {
    maybeSortSplats(device, primitive, frameState, cache);
  }
}

function destroyGpuSplatRadixSort(cache: GaussianSplatCache): void {
  cache.radixSortDispatcher?.destroy();
  cache.radixSortDispatcher = null;
  cache.gpuIndirectDrawArgsBuffer = null;
}

export {
  createQuadVB,
  SPLAT_VERTEX_BUFFERS,
  SORT_MIN_ANGLE_COS,
  COMPARATOR_STALL_SPLATS,
  splatModelMatrix,
  maybeSortSplats,
  PACKED_SPLAT_RECORD_BYTES,
  LEGACY_SPLAT_RECORD_BYTES,
  PACKED_SPLAT_RECORD_WORDS,
  LEGACY_SPLAT_RECORD_FLOATS,
  resolveSplatSource,
  splatShBandCount,
  SH_COEFFICIENT_WORDS,
  resolveSplatShSource,
  computeLocalSplatBoundingSphere,
  uploadProvidedSortOrder,
  sortGaussianSplatsForFrame,
  destroyGpuSplatRadixSort,
};
export type { GaussianSplatCache, PackedSplatTextureData };
