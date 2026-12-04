/**
 * WebGPU Gaussian Splat Renderer
 *
 * Renders 3D Gaussian Splatting primitives. Each splat is projected from
 * a 3D Gaussian to a 2D screen-space Gaussian evaluated per-pixel.
 * Uses RTE (Relative-To-Eye) positioning for planetary-scale precision.
 *
 * References:
 *   - Bernhard Kerbl, Georgios Kopanas, Thomas Leimkuehler and George
 *     Drettakis, "3D Gaussian Splatting for Real-Time Radiance Field
 *     Rendering", ACM Transactions on Graphics 42(4), 2023 —
 *     {@link https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/}.
 *     The covariance projection, the spherical-harmonic evaluation of
 *     view-dependent colour and the front-to-back depth ordering implement
 *     that paper; they are written against WebGPU rather than ported from
 *     its CUDA reference.
 *
 * @module WebGPUGaussianSplatRenderer
 */

import BoundingSphere from "../../Core/BoundingSphere.js";
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Matrix3 from "../../Core/Matrix3.js";
import Matrix4 from "../../Core/Matrix4.js";
import Cartesian3 from "../../Core/Cartesian3.js";
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import {
  isWebGPULogDepthActive,
  isWebGPUPickLogDepthActive,
  recordLogDepthEncoder,
} from "./WebGPULogDepth.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import { WebGPUPipelineRequestGuard } from "./WebGPUPipelineRequestGuard.js";
import {
  attachPickToColorCommand,
  destroyPickIds,
  ensurePickId,
  type SinglePickIdCache,
} from "./WebGPUPickCommandHelpers.js";
import { getPlaceholderEffects } from "./WebGPUEffectsBindGroup.js";
import { getOrCreateSharedAdvancedEffectsBG } from "./WebGPUPrimitiveCommands.js";
import {
  computeLocalSplatBoundingSphere,
  createQuadVB,
  LEGACY_SPLAT_RECORD_BYTES,
  maybeSortSplats,
  PACKED_SPLAT_RECORD_BYTES,
  resolveSplatShSource,
  resolveSplatSource,
  splatModelMatrix,
  uploadProvidedSortOrder,
  type GaussianSplatCache,
} from "./WebGPUGaussianSplatDataAndSort.js";
import {
  attachSplatVelocityCommand,
  buildSplatPipelineResources,
  tryResolveSplatPipelines,
  type SplatPipelineResources,
} from "./WebGPUGaussianSplatPipelines.js";

const scratchEncoded = { high: new Cartesian3(), low: new Cartesian3() };
const scratchMVP = new Matrix4();
const scratchMV = new Matrix4();
// The spherical-harmonic view direction is rotated by `mat3(modelMatrix)`,
// then by `_shInverseRotation`.
const scratchModelRotation = new Matrix3();
const scratchShRotation = new Matrix3();

function updateWebGPUGaussianSplats(
  primitive: CesiumObjectWithWebGPUCache,
  frameState: CesiumFrameState,
): void {
  const context = frameState.context;
  const device: GPUDevice = context.device;
  const commandList = frameState.commandList;

  if (!primitive.show) {
    return;
  }

  if (!primitive._webgpuCache) {
    primitive._webgpuCache = {
      uniformBuffer: null,
      pipeline: null,
      oitPipeline: null,
      pickPipeline: null,
      // Populated with the color pipeline by `tryResolveSplatPipelines`.
      depthWritePipeline: null,
      shaderModule: null,
      bindGroup: null,
      quadVertexBuffer: null,
      splatBuffer: null,
      sortedIndexBuffer: null,
      sortedIndexCount: 0,
      // Spherical-harmonic slots default to no view-dependent color, so a cache
      // that never sees SH data compiles the //>>else variant.
      shBuffer: null,
      shSourceToken: null,
      shDegree: 0,
      shEnabled: false,
      resourcesShEnabled: false,
      // Layout state defaults to the legacy record so a cache that
      // never sees data keeps the legacy shape.
      layoutPacked: false,
      resourcesLayoutPacked: false,
      splatRecordBytes: LEGACY_SPLAT_RECORD_BYTES,
      splatSourceToken: null,
      providedIndexSource: null,
      // Only the identity seed is resident, so every stamped
      // permutation outranks it.
      providedIndexSequence: -1,
      providedIndexGeneration: -1,
      comparatorSorts: 0,
      providedSortUploads: 0,
      supersededSortUploads: 0,
      sortIndices: null,
      lastSortCameraDir: null,
      sortRequestPending: false,
      splatCount: 0,
      command: null,
      pickCommand: null,
      initialized: false,
      lastRevision: -1,
      logDepthEnabled: false,
      pickLogDepthEnabled: false,
      pipelineLayout: null,
      // Populated as a pair with the pipeline resources. Both remain null until
      // resources exist, so the fallback cannot see partial state.
      oitFallbackShaderCode: null,
      oitFallbackConfig: null,
      pipelineRequestPending: false,
      pipelineRequestGuard:
        new WebGPUPipelineRequestGuard<SplatPipelineResources>(),
      // Velocity slots are allocated lazily when temporal antialiasing is active.
      splatData: null,
      prevSplatData: null,
      prevSplatBuffer: null,
      velocityPipeline: null,
      velocityPipelineDescriptor: null,
      velocityPipelineRequestPending: false,
      // Revision of the data mirrored by the previous-frame buffer.
      instanceDataRevision: 0,
      prevBufferRevision: undefined,
      // Derived command bounds filled by the attribute commit.
      localBoundingSphere: null,
      worldBoundingSphere: null,
    } as GaussianSplatCache;
  }

  const cache = primitive._webgpuCache as GaussianSplatCache;
  // Splats draw into the scene framebuffer and use its pipeline format.
  const canvasFormat: GPUTextureFormat =
    (
      context as unknown as {
        scenePipelineFormat?: GPUTextureFormat;
      }
    ).scenePipelineFormat ??
    (navigator.gpu.getPreferredCanvasFormat() as GPUTextureFormat);
  // The generation invalidates pipeline resources after a scene-format change.
  const sceneGen =
    (context as unknown as { _scenePipelineFormatGeneration?: number })
      ._scenePipelineFormatGeneration ?? 0;
  // Recompile color and depth-write pipelines from the other shader variant
  // when the scene log-depth switch flips. This shares the format-invalidation reset
  // machinery (which already tears down + rebuilds all pipeline resources).
  const logDepthActive = isWebGPULogDepthActive(
    context as unknown as { _logDepthWriteEnabled?: boolean },
    frameState as unknown as { useLogDepth?: boolean },
  );
  // The pick pipeline follows a separate pick log-depth switch; a flip rebuilds it against the
  // pick-gated module (+ [ld] name), so track it in the same guard.
  const pickLogActive = isWebGPUPickLogDepthActive(
    context as unknown as {
      _logDepthWriteEnabled?: boolean;
      _pickLogDepthWriteEnabled?: boolean;
    },
    frameState as unknown as { useLogDepth?: boolean },
  );
  const logDepthFlipped =
    cache.initialized &&
    (cache.logDepthEnabled !== logDepthActive ||
      cache.pickLogDepthEnabled !== pickLogActive);
  // Resolve the attribute source before the invalidation sweep. The
  // record layout is a shader-module axis, so a primitive that switches
  // producers (or a cache built while no data existed) must recompile from the
  // other `SPLAT_PACKED_WASM` variant, exactly like a LOG_DEPTH flip. Without
  // this the first pipeline built (legacy, from the placeholder buffer) would
  // be served for packed data and decode at the wrong stride.
  const source = resolveSplatSource(primitive);
  // When no source is offered this frame, the resident layout is authoritative
  // — rebuilding the pipelines for the default layout while packed bytes are
  // still bound would decode at the wrong stride.
  const activeLayoutPacked =
    source.view !== null ? source.packed : cache.layoutPacked;
  const layoutFlipped =
    cache.initialized && cache.resourcesLayoutPacked !== activeLayoutPacked;
  // Resolve the spherical-harmonic axis from the same "is this primitive offering
  // data" question as the layout axis, so the two can never describe different
  // snapshots. When nothing is offered this frame the resident state stays
  // authoritative (rebuilding to the non-SH variant while SH bytes are still
  // bound would drop the view-dependent term for a frame and then restore it).
  const shSource = resolveSplatShSource(primitive, source.count);
  const activeShEnabled =
    source.view !== null ? shSource.enabled : cache.shEnabled;
  const shFlipped =
    cache.initialized && cache.resourcesShEnabled !== activeShEnabled;
  if (
    cache.initialized &&
    ((cache as unknown as { _pipelineFormatGeneration?: number })
      ._pipelineFormatGeneration !== sceneGen ||
      logDepthFlipped ||
      layoutFlipped ||
      shFlipped)
  ) {
    (
      cache as GaussianSplatCache & {
        _pipelineResources?: SplatPipelineResources;
      }
    )._pipelineResources = undefined;
    cache.pipelineRequestGuard.invalidate();
    // Cached pipeline objects and draw commands hold
    // pointers to old-format pipelines after the resources reset; the
    // resolver early-returns on the truthy slot check and leaves stale-
    // format pipelines bound. WebGPU then rejects the next draw because
    // the bound pipeline's color target format doesn't match the active
    // attachment. Clear them all so the resolver re-runs against the
    // new format.
    cache.pipeline = null;
    cache.oitPipeline = null;
    cache.pickPipeline = null;
    // Clear the depth-write slot in the same invalidation sweep. A stale
    // depth-write pipeline retains the old presentation
    // format, and `WebGPUDrawCommand.execute`'s classification swap
    // would fail validation against the active attachment. Clears
    // alongside the other pipelines so the resolver re-runs against
    // the new format.
    cache.depthWritePipeline = null;
    cache.pipelineRequestPending = false;
    cache.command = null;
    cache.pickCommand = null;
    cache.velocityPipeline = null;
    cache.velocityPipelineDescriptor = null;
    cache.velocityPipelineRequestPending = false;
    // The bind group references the old layout; drop it so it rebuilds against
    // the new resources.
    cache.bindGroup = null;
    (
      cache as unknown as { _pipelineFormatGeneration?: number }
    )._pipelineFormatGeneration = sceneGen;
  }

  // The sidecar reuses resources across frames while the cache materializes
  // pipelines asynchronously.
  let resources = (
    cache as GaussianSplatCache & {
      _pipelineResources?: SplatPipelineResources;
    }
  )._pipelineResources;

  if (!cache.initialized) {
    // The 384-byte uniform buffer contains `pickColor` at byte 176, previous
    // view-projection at byte 192, and the model matrix at byte 256. The
    // velocity shader needs the full model matrix to lift previous model-space
    // positions into world space before applying the previous view-projection,
    // including for custom primitives with non-identity transforms.
    //
    // The spherical-harmonic tail starts at byte 320:
    // `shViewRotation: mat3x3<f32>` at byte 320 (three 16-byte-strided
    // columns, floats 80-91) and `shDegree: f32` at byte 368 (float 92).
    // mat3x3 has 16-byte alignment, so 320 is a legal offset and no padding is
    // needed before it; floats 93-95 are the struct's trailing pad.
    cache.uniformBuffer = device.createBuffer({
      size: 384,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    cache.quadVertexBuffer = createQuadVB(device);

    // Placeholder storage buffers are replaced when splat data loads. All three
    // group-0 storage bindings must exist before the first bind group is built.
    // COPY_SRC so the velocity prev-seed copyBufferToBuffer (curr → prev) is
    // valid (the prev path GPU-self-copies when no continuous prev exists).
    cache.splatBuffer = device.createBuffer({
      label: "GaussianSplat splats (placeholder)",
      size: 64,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    cache.sortedIndexBuffer = device.createBuffer({
      label: "GaussianSplat sorted indices (placeholder)",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    cache.prevSplatBuffer = device.createBuffer({
      label: "GaussianSplat prev splats (placeholder)",
      size: 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    // The spherical-harmonic binding is unconditional, so content without coefficients
    // still needs a real buffer here for the shared bind group to be valid.
    cache.shBuffer = device.createBuffer({
      label: "GaussianSplat SH coefficients (placeholder)",
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    cache.splatCount = 0;
    cache.sortedIndexCount = 0;
    cache.initialized = true;
  }

  // Build (or rebuild after format/log-depth invalidation) the pipeline
  // resources from the current format + log-depth state.
  if (!resources) {
    const sampleCount =
      (context as unknown as { _msaaSamples?: number })._msaaSamples ?? 1;
    resources = buildSplatPipelineResources(
      device,
      canvasFormat,
      logDepthActive,
      sampleCount,
      // Pick target format authority.
      (context as unknown as { pickPipelineFormat?: GPUTextureFormat })
        .pickPipelineFormat ?? "rgba8unorm",
      pickLogActive,
      // Attribute-record layout axis.
      activeLayoutPacked,
      // View-dependent-color axis.
      activeShEnabled,
    );
    (
      cache as GaussianSplatCache & {
        _pipelineResources?: SplatPipelineResources;
      }
    )._pipelineResources = resources;
    cache.shaderModule = resources.shaderModule;
    cache.pipelineLayout = resources.layout;
    // Publish fallback source and configuration together from the resource
    // build that produced the command's bind-group layout.
    cache.oitFallbackShaderCode = resources.oitFallbackShaderCode;
    cache.oitFallbackConfig = resources.oitFallbackConfig;
    cache.logDepthEnabled = logDepthActive;
    cache.pickLogDepthEnabled = pickLogActive;
    // Record the layout and spherical-harmonic axes these pipelines decode so
    // invalidation compares resident data with matching resources.
    cache.resourcesLayoutPacked = activeLayoutPacked;
    cache.resourcesShEnabled = activeShEnabled;
    // Bind group references the freshly-built BGL + current buffers.
    cache.bindGroup = null;
  }

  // (Re)build the group-0 bind group whenever it's missing (init, format/
  // log-depth flip, or a storage-buffer reallocation cleared it).
  // Commit the attribute bytes.
  //
  // The dirty signal is (count, layout, producer identity), not the count
  // alone: a snapshot rebuild at the same splat count produces a
  // fresh payload object and nothing else changes, and re-uploading only on a
  // count change would leave the previous cloud resident forever.
  //
  // This block deliberately precedes the pipeline gate. Uploading attribute
  // bytes needs the device, not a pipeline, and `tryResolveSplatPipelines`
  // legitimately returns early for however long a cold variant takes to
  // compile. Keeping the commit above that return makes `cache.splatCount` mean
  // that data is resident rather than coupling data readiness to pipeline
  // compilation. Command construction still waits on the pipeline below.
  const splatData = source.view;
  const revision = source.count;
  if (
    splatData &&
    (revision !== cache.lastRevision ||
      cache.layoutPacked !== source.packed ||
      cache.splatSourceToken !== source.token)
  ) {
    if (cache.splatBuffer) {
      cache.splatBuffer.destroy();
    }
    // Splat attributes live in a read-only storage buffer read through sorted
    // indices. `COPY_SRC` for the velocity prev-seed self-copy.
    cache.splatBuffer = device.createBuffer({
      label: `GaussianSplat splats [packed=${source.packed ? 1 : 0}]`,
      size: splatData.byteLength || 64,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.COPY_SRC,
    });
    if (splatData.byteLength > 0) {
      // Frame-owned upload: `device.queue.writeBuffer` is the queue-ordered
      // write used for CPU-to-GPU attribute data. No private encoder, no
      // private submit — the only `queue.submit` in this file is the velocity
      // previous-frame self-copy.
      device.queue.writeBuffer(cache.splatBuffer, 0, splatData);
    }
    cache.splatCount = revision;
    cache.lastRevision = revision;
    cache.layoutPacked = source.packed;
    cache.splatRecordBytes = source.packed
      ? PACKED_SPLAT_RECORD_BYTES
      : LEGACY_SPLAT_RECORD_BYTES;
    cache.splatSourceToken = source.token;
    // Recompute model-space bounds with the bytes they describe. This is the
    // only call site: bounds and buffer contents change
    // together by construction, so they can never disagree.
    cache.localBoundingSphere = computeLocalSplatBoundingSphere(
      splatData,
      revision,
      source.packed,
    );
    cache.command = null;
    // Track the current splat data so the velocity helper can promote it to
    // `prevSplatData` after dispatch. This is a reference
    // to the same typed array — the loader owns the storage.
    cache.splatData = splatData;
    // Bump the revision at the single `splatBuffer` content-write site so the velocity
    // prev buffer re-seeds once for this content then skips per-frame uploads.
    cache.instanceDataRevision++;

    // (Re)allocate the sorted-index storage buffer to match the count, and
    // seed it with identity order (overwritten once the sort resolves). Force
    // a re-sort + bind-group rebuild for the new buffers.
    const count = cache.splatCount;
    if (count > 0) {
      if (cache.sortedIndexBuffer) {
        cache.sortedIndexBuffer.destroy();
      }
      cache.sortedIndexBuffer = device.createBuffer({
        label: "GaussianSplat sorted indices",
        size: count * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const identity = new Uint32Array(count);
      for (let i = 0; i < count; i++) {
        identity[i] = i;
      }
      device.queue.writeBuffer(cache.sortedIndexBuffer, 0, identity);
      cache.sortIndices = identity;
      cache.sortedIndexCount = count;
      cache.lastSortCameraDir = null; // force a sort against the new data
      // The identity seed just overwrote whatever permutation was resident, so
      // the provided-order upload must re-run even for the same `_indexes`.
      cache.providedIndexSource = null;
      // The sequence guard must not veto that re-upload. It protects a resident
      // order from regression; after the identity seed
      // there is no resident order to protect, so the provenance resets with it.
      cache.providedIndexSequence = -1;
      cache.providedIndexGeneration = -1;
    }
    // The splat + sorted-index storage buffers were reallocated, so the
    // bind group must be rebuilt against the new buffers.
    cache.bindGroup = null;
    cache.pickCommand = null;
  } else if (!splatData && cache.splatCount > 0 && cache.layoutPacked) {
    // The production producer withdrew its payload (through tileset unload,
    // `_dirty` snapshot teardown, or `GaussianSplatPrimitive.destroy`, all of
    // which clear `_packedSplatTextureData` / `_numSplats`). Retire the draw
    // rather than keep rasterizing a cloud whose source is gone. The GPU
    // buffers stay allocated for the next commit; `destroy` releases them.
    cache.splatCount = 0;
    cache.lastRevision = -1;
    cache.splatSourceToken = null;
    cache.providedIndexSource = null;
    cache.providedIndexSequence = -1;
    cache.providedIndexGeneration = -1;
    cache.splatData = null;
    cache.prevSplatData = null;
    cache.command = null;
    cache.pickCommand = null;
    // The spherical-harmonic coefficients described the withdrawn cloud; retire them
    // with it so a later commit cannot be drawn against a stale palette.
    cache.shSourceToken = null;
    cache.shDegree = 0;
    cache.shEnabled = false;
  }

  // Commit the SH coefficients.
  //
  // Same dirty signal as the attribute commit (producer identity + degree +
  // count), same reason: a snapshot rebuild that lands on the same count and
  // degree still publishes a fresh `_shData` view over a reused scratch buffer.
  // It sits beside the attribute commit and above the pipeline gate because the
  // upload needs the device, not a pipeline.
  if (
    shSource.view &&
    (cache.shSourceToken !== shSource.token ||
      cache.shDegree !== shSource.degree ||
      !cache.shEnabled ||
      // Size is read back off the GPU object rather than tracked in a parallel
      // count field, so the guard cannot drift from what is actually resident.
      cache.shBuffer === null ||
      cache.shBuffer.size !== (shSource.view.byteLength || 16))
  ) {
    if (cache.shBuffer) {
      cache.shBuffer.destroy();
    }
    cache.shBuffer = device.createBuffer({
      label: `GaussianSplat SH coefficients [degree=${shSource.degree}]`,
      size: shSource.view.byteLength || 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(cache.shBuffer, 0, shSource.view);
    cache.shSourceToken = shSource.token;
    cache.shDegree = shSource.degree;
    cache.shEnabled = true;
    // The binding changed identity, so the shared bind group must rebuild.
    cache.bindGroup = null;
    cache.command = null;
    cache.pickCommand = null;
  } else if (!shSource.view && cache.shEnabled && source.view !== null) {
    // The primitive still offers attribute bytes but no longer offers SH (a
    // degree-0 fallback, or a re-commit at degree 0). Drop the term rather than
    // keep evaluating a retired palette; the placeholder-sized buffer stays
    // bound so the shared layout remains valid.
    cache.shSourceToken = null;
    cache.shDegree = 0;
    cache.shEnabled = false;
    cache.command = null;
    cache.pickCommand = null;
  }

  if (!cache.bindGroup) {
    cache.bindGroup = device.createBindGroup({
      layout: resources.bgl,
      entries: [
        { binding: 0, resource: { buffer: cache.uniformBuffer! } },
        { binding: 1, resource: { buffer: cache.splatBuffer! } },
        { binding: 2, resource: { buffer: cache.sortedIndexBuffer! } },
        { binding: 3, resource: { buffer: cache.prevSplatBuffer! } },
        // Always bound, using a placeholder when the content has no coefficients.
        { binding: 4, resource: { buffer: cache.shBuffer! } },
      ],
    });
    // Bind group identity changed — drop cached commands so they rebuild
    // with the new bind group.
    cache.command = null;
    cache.pickCommand = null;
  }

  // Resolve the color + OIT + pick pipelines via the central cache.
  // Skip drawing this frame if pipelines aren't ready yet.
  const ctxAny = context as unknown as {
    webgpuPipelineCache?: WebGPURenderPipelineCache | null;
  };
  if (
    !tryResolveSplatPipelines(
      device,
      ctxAny.webgpuPipelineCache ?? null,
      resources!,
      cache,
    )
  ) {
    return;
  }

  if (cache.splatCount === 0) {
    return;
  }

  // (Re)build the bind group if a buffer reallocation above cleared it. (The
  // earlier rebuild ran before the data upload; this catches the realloc.)
  if (!cache.bindGroup) {
    cache.bindGroup = device.createBindGroup({
      layout: resources.bgl,
      entries: [
        { binding: 0, resource: { buffer: cache.uniformBuffer! } },
        { binding: 1, resource: { buffer: cache.splatBuffer! } },
        { binding: 2, resource: { buffer: cache.sortedIndexBuffer! } },
        { binding: 3, resource: { buffer: cache.prevSplatBuffer! } },
        // Always bound, using a placeholder when the content has no coefficients.
        { binding: 4, resource: { buffer: cache.shBuffer! } },
      ],
    });
    cache.command = null;
    cache.pickCommand = null;
  }

  // Sort in priority order. The asynchronous radix
  // sort the shared pipeline runs on a worker owns the production order; its
  // resolved permutation is swapped in atomically at the buffer-upload
  // boundary. Only when no provided permutation describes the resident buffer
  // does the legacy synchronous comparator get a chance, and it in turn refuses
  // the packed layout, so production content never reaches a main-thread sort.
  // `cache.comparatorSorts` records any fallback execution.
  // `uploadProvidedSortOrder` returning `true` after refusing a
  // superseded resolution is deliberate: keeping the previous order is correct,
  // falling back to a synchronous sort is not.
  if (!uploadProvidedSortOrder(device, primitive, cache)) {
    maybeSortSplats(device, primitive, frameState, cache);
  }

  // Pack uniforms.
  //
  // RTE: zero the translation column of MV *before* multiplying by
  // projection. Zeroing after the multiply wipes out projection's P23
  // depth-mapping term, producing incorrect NDC depth and breaking
  // depth testing at planetary scale.
  const us = context.uniformState;
  // Use `_rootTransform` for production content: it is the local frame for
  // splat positions and the transform used by the WebGL DrawCommand.
  // `modelMatrix` for synthetic primitives. See `splatModelMatrix`.
  const mm = splatModelMatrix(primitive);
  Matrix4.multiply(us.view, mm, scratchMV);
  scratchMV[12] = 0;
  scratchMV[13] = 0;
  scratchMV[14] = 0;
  Matrix4.multiply(us.projection, scratchMV, scratchMVP);
  const mv = m4Values(scratchMV);
  const mvp = m4Values(scratchMVP);

  const camWorld = us.cameraPosition;
  const invM = Matrix4.inverse(mm, new Matrix4());
  const camM = Matrix4.multiplyByPoint(invM, camWorld, new Cartesian3());
  EncodedCartesian3.fromCartesian(camM, scratchEncoded);

  const data = new Float32Array(40);
  for (let i = 0; i < 16; i++) {
    data[i] = mvp[i];
  }
  for (let i = 0; i < 16; i++) {
    data[16 + i] = mv[i];
  }
  data[32] = scratchEncoded.high.x;
  data[33] = scratchEncoded.high.y;
  data[34] = scratchEncoded.high.z;
  data[36] = scratchEncoded.low.x;
  data[37] = scratchEncoded.low.y;
  data[38] = scratchEncoded.low.z;
  // Log-depth values occupy padding lanes: float 35 is near and
  // float 39 is `oneOverLog2FarDepthFromNearPlusOne`. They are packed
  // unconditionally, while only the log-depth shader variant reads them.
  const lds = us as unknown as {
    currentFrustum?: { x: number; y: number };
    oneOverLog2FarDepthFromNearPlusOne?: number;
    _logDepthEncodeNearFar?: Float32Array | null;
  };
  // The globe (`WebGPUGlobeSurfaceCameraUB`) encodes log depth with the live
  // per-pass `currentFrustum` near/far. The splat command is pushed once and
  // executed in the GAUSSIAN_SPLATS (translucent) pass; to depth-test against
  // the globe it must encode with the same `currentFrustum` the globe used.
  // (Using the stashed full-frustum `_logDepthEncodeNearFar` — meant for
  // depth-sample classifiers — over-deepens the splat vs the globe's per-pass
  // encode and the splat loses every tie.)
  const ldNear = lds.currentFrustum?.x ?? 0.0;
  const ldFar = lds.currentFrustum?.y ?? 0.0;
  let ldFactor = lds.oneOverLog2FarDepthFromNearPlusOne ?? 0.0;
  if (!(ldFactor > 0.0) && ldFar > ldNear) {
    const log2Far = Math.log2(ldFar - ldNear + 1.0);
    ldFactor = log2Far > 0.0 ? 1.0 / log2Far : 0.0;
  }
  data[35] = ldNear;
  data[39] = ldFactor;
  //>>includeStart('debug', pragmas.debug);
  // Record the exact encoder values at pack time. A post-render uniform-state
  // sample reflects the last frustum slice rather than the values that governed
  // this draw's depth comparison.
  recordLogDepthEncoder(us, "splat", ldNear, ldFar, ldFactor);
  //>>includeEnd('debug');

  // Viewport + focal length derived from the perspective projection matrix.
  // For a standard perspective: P[0][0] = 1/(aspect*tan(fov/2)),
  // P[1][1] = 1/tan(fov/2).
  //
  // This is WebGL's full-viewport focal convention, not the half-viewport value
  // focal packed before it:
  //   GLSL: vec2 focal = vec2(czm_projection[0][0] * czm_viewport.z,
  //                           czm_projection[1][1] * czm_viewport.w);
  // That is the full viewport dimension. The factor of 2 is not cosmetic. The
  // projected covariance scales as focal^2, so at half focal it came out 4x
  // small — while the `+ 0.3` dilation and the 1024-pixel axis clamp in
  // `projectSplatCovariance` and `splatQuadAxes` are absolute constants ported
  // from the GLSL. A 4x-small covariance against an unchanged dilation
  // inflates every small splat. The compensating halving lives in the quad
  // expansion divides by the viewport without the legacy
  // `* 2.0` — exactly as the GLSL does.
  const vpData = new Float32Array(4);
  const viewportW =
    context.drawingBufferWidth || context._canvas?.width || 1920;
  const viewportH =
    context.drawingBufferHeight || context._canvas?.height || 1080;
  const proj = m4Values(us.projection);
  vpData[0] = viewportW;
  vpData[1] = viewportH;
  vpData[2] = proj[0] * viewportW; // focal X (czm_projection[0][0] * czm_viewport.z)
  vpData[3] = proj[5] * viewportH; // focal Y (czm_projection[1][1] * czm_viewport.w)
  device.queue.writeBuffer(cache.uniformBuffer!, 0, data);
  device.queue.writeBuffer(cache.uniformBuffer!, 160, vpData);

  // Pick-ID lifecycle is delegated to {@link ensurePickId}. Pick IDs are
  // per-primitive, not per-splat; the whole splat cloud reports the same owner
  // when clicked. UBO write at offset 176 below stays per-renderer because the
  // layout differs from every other pick consumer.
  const passes = frameState.passes;
  const allowAllocate = !!(passes && (passes.pick || passes.render));
  const pickState = primitive as unknown as SinglePickIdCache;
  const pickId = ensurePickId(
    primitive as unknown as import("../GraphicsContext.js").PickTarget,
    context,
    pickState,
    { allowAllocate },
  );
  const pickColor = pickId?.color;
  if (pickColor) {
    const pickData = new Float32Array(4);
    pickData[0] = pickColor.red ?? 0;
    pickData[1] = pickColor.green ?? 0;
    pickData[2] = pickColor.blue ?? 0;
    pickData[3] = pickColor.alpha ?? 0;
    device.queue.writeBuffer(cache.uniformBuffer!, 176, pickData);
  }

  // Previous view-projection starts at byte 192 (float 48). UniformState swaps
  // `_previousViewProjection` at the end of `update()` after returning the
  // prior frame's value, so on frame N this slot holds frame N-1's VP. First
  // frame falls through to identity.
  const prevVPData = new Float32Array(16);
  const prevVP = (us as { previousViewProjection?: Matrix4 })
    .previousViewProjection;
  if (prevVP) {
    Matrix4.pack(prevVP, prevVPData, 0);
  } else {
    prevVPData[0] = 1;
    prevVPData[5] = 1;
    prevVPData[10] = 1;
    prevVPData[15] = 1;
  }
  device.queue.writeBuffer(cache.uniformBuffer!, 192, prevVPData);

  // The model matrix starts at byte 256 (float 64). It is used by the
  // velocity VS to lift prev model-space positions to world space
  // before applying prevViewProjection. CPU passes the primitive's
  // modelMatrix directly (no translation zeroing — the prev path needs
  // the full transform, not the RTE-zeroed one used for currVP).
  const modelMatrixData = new Float32Array(16);
  Matrix4.pack(mm, modelMatrixData, 0);
  device.queue.writeBuffer(cache.uniformBuffer!, 256, modelMatrixData);

  // The spherical-harmonic tail starts at byte 320 (float 80).
  //
  // The GLSL evaluates SH against
  //   normalize(u_inverseModelRotation * (splatWC - cameraWC))
  // where `u_inverseModelRotation` is the rotation of
  //   inverse(tile.computedTransform × axisCorrection × content.worldTransform)
  // — the SH training frame — cached by the primitive as `_shInverseRotation`
  // on every snapshot rebuild (GaussianSplatPrimitive.js:1536-1552).
  //
  // The WGSL has no world-space splat position; it has `posRTE`, the
  // camera-to-splat vector in the primitive's model frame. For a model matrix
  // M = [A | t] and a camera encoded in model space (c_model = M^-1 c_world),
  //   A * posRTE = A*p - A*M^-1*c_world = (A*p + t) - c_world = splatWC - c_world
  // exactly for any invertible A; the translation cancels in the difference.
  // So folding the two rotations CPU-side into one mat3 reproduces the GLSL's
  // argument with no extra shader work and no world-space round trip.
  const shRotationData = new Float32Array(16);
  const shInverseRotation = (
    primitive as unknown as { _shInverseRotation?: Matrix3 }
  )._shInverseRotation;
  if (cache.shEnabled && shInverseRotation) {
    Matrix4.getMatrix3(mm, scratchModelRotation);
    Matrix3.multiply(
      shInverseRotation,
      scratchModelRotation,
      scratchShRotation,
    );
  } else {
    Matrix3.clone(Matrix3.IDENTITY, scratchShRotation);
  }
  // mat3x3<f32> columns are 16-byte strided; Matrix3 is column-major, so
  // column j is elements [3j, 3j+1, 3j+2] and lands at floats 4j..4j+2.
  // Matrix3 is index-addressable at runtime; the ambient class type does not
  // declare an index signature, so view it as ArrayLike for the strided copy.
  const shRotationElements = scratchShRotation as unknown as ArrayLike<number>;
  for (let column = 0; column < 3; column++) {
    shRotationData[column * 4] = shRotationElements[column * 3];
    shRotationData[column * 4 + 1] = shRotationElements[column * 3 + 1];
    shRotationData[column * 4 + 2] = shRotationElements[column * 3 + 2];
    shRotationData[column * 4 + 3] = 0.0;
  }
  // float 92 (byte 368) — the twin of GLSL's `u_sphericalHarmonicsDegree`.
  // Zero whenever the SH variant is not compiled, so a stale non-zero degree
  // can never survive a flip back to the base-colour shader.
  shRotationData[12] = cache.shEnabled ? cache.shDegree : 0.0;
  device.queue.writeBuffer(cache.uniformBuffer!, 320, shRotationData);

  // Refresh the effects bind group each frame. The shared helper
  // returns placeholder when none of (shadow, csm, atmosphereLut) is
  // active, so this is cheap and idempotent.
  const effectsBG =
    getOrCreateSharedAdvancedEffectsBG(frameState) ??
    getPlaceholderEffects(device).bindGroup;

  // Match WebGL: `GaussianSplatPrimitive.js` builds
  // its DrawCommand with `boundingVolume: tileset.boundingSphere` and
  // `modelMatrix: rootTransform` (GaussianSplatPrimitive.js:2140-2148). Those
  // fields drive per-frustum binning (`View.createPotentiallyVisibleSet`) and
  // the splat back-to-front sorter (`_backToFrontSplatsComparator` reads
  // `boundingVolume.center`). Without them a multi-frustum real-tileset splat
  // command is binned into every frustum band and never depth-sorted against
  // its neighbours. Both refresh every frame (the tileset bounding sphere
  // grows as tiles stream in).
  //
  // A command without a bounding volume does not get single-frustum binning; it
  // gets the camera's worst-case span (`View.js:382-392`), which under log
  // depth is `[0.1, 1e10]` — a 1e11 ratio that splits into two slices and bins
  // the command into both, while the globe bins into the near one only. Depth
  // is cleared between slices and colour is not, so the far-slice execution
  // composites against a depth buffer with no globe in it.
  //
  // Derive the bounding volume when no tileset offers one. The fallback order
  // is deliberate:
  //   1. `_tileset.boundingSphere` — WebGL parity, and authoritative for real
  //      content because it covers the whole tileset, including tiles not yet
  //      resident) rather than just the splats currently uploaded;
  //   2. the derived sphere over the resident centres, transformed to world
  //      space by the same matrix the command carries. The
  //      splat's model frame is `_rootTransform` for real content and
  //      `modelMatrix` for synthetic primitives — `splatModelMatrix` resolves
  //      both, and a bounding volume left in model space would bin against the
  //      camera as though the tileset sat at the geocentre);
  //   3. `undefined` — only reachable for a producer with neither a tileset nor
  //      decodable attribute bytes. That keeps the worst-case span, which is the
  //      honest answer when the extent is genuinely unknown: a command that
  //      might belong in any slice must not be clipped out of one.
  const parityFields = primitive as unknown as {
    _tileset?: { boundingSphere?: CesiumBoundingSphere };
    _rootTransform?: Matrix4;
  };
  const commandModelMatrix = parityFields._rootTransform ?? mm;
  let commandBoundingVolume = parityFields._tileset?.boundingSphere;
  if (!commandBoundingVolume && cache.localBoundingSphere) {
    // Transform into a persistent scratch: the model matrix can change every
    // frame while the data does not, so this is the only per-frame cost and it
    // is O(1). The command holds a reference to this same object, which the
    // PVS walk reads synchronously in the same frame.
    cache.worldBoundingSphere ??= new BoundingSphere();
    commandBoundingVolume = BoundingSphere.transform(
      cache.localBoundingSphere,
      commandModelMatrix,
      cache.worldBoundingSphere,
    ) as unknown as CesiumBoundingSphere;
  }

  if (!cache.command) {
    const cmd = new WebGPUDrawCommand({
      pipeline: cache.pipeline,
      bindGroups: [cache.bindGroup, effectsBG],
      // Only the quad vertex buffer is bound; splats
      // + sorted indices are read from group-0 storage buffers in the VS.
      vertexBuffers: [cache.quadVertexBuffer],
      vertexCount: 6,
      instanceCount: cache.splatCount,
      pass: Pass.GAUSSIAN_SPLATS,
      boundingVolume: commandBoundingVolume,
      modelMatrix: commandModelMatrix,
      owner:
        primitive as unknown as import("./WebGPUDrawCommand.js").WebGPUCommandOwner,
      // Depth-write variant for translucent-classification swap.
      // Cesium3DTile.update flips `depthForTranslucentClassification` for
      // splat-pass commands so the dispatcher swaps to this variant (writes
      // depth to the scene-FB) when a classifier needs to clip against the
      // splat surface. Without the variant, splats stay alpha-blended without
      // depth-write and classifiers pass through to whatever lies behind. May
      // be null when the central pipeline cache hasn't resolved the variant yet
      // — the dispatcher tolerates that.
      classificationDepthPipeline: cache.depthWritePipeline ?? undefined,
    });
    // GS-WSR: attach OIT pipeline variant for weighted-sum rendering
    if (cache.oitPipeline) {
      cmd._oitPipeline = cache.oitPipeline;
    }
    // Store shader code for dynamic OIT variant creation via scene renderer
    // (`WebGPUSceneRendererTranslucentPass` builds an OIT pipeline from it when
    // `_oitPipeline` is absent).
    //
    // Store preprocessed source rather than the raw template, which carries
    // `//>>ifdef` directives, which WGSL sees as comments: the consumer would
    // compile a source with both branches of every block present (two
    // `fragmentMain` definitions) and, on the splat shader specifically, with
    // the wrong record stride for packed data.
    //
    // Source and configuration both come from the pipeline resources rather
    // than being re-derived here. Re-deriving the define mask from
    // `cache.layoutPacked` alone can omit `SPLAT_SPHERICAL_HARMONICS` while the
    // renderer's own OIT module included it, causing fallback OIT to composite
    // base color while the color pass uses view-dependent color. Omitting
    // `_pipelineConfig` also makes the fallback substitute `layout: "auto"` and
    // the command's explicit-layout bind groups would have failed WebGPU
    // validation. Publishing them as a pair from one build is what keeps the
    // shader axes and the layout from drifting apart again.
    cmd._shaderCode = cache.oitFallbackShaderCode ?? undefined;
    cmd._pipelineConfig = cache.oitFallbackConfig ?? undefined;
    cache.command = cmd;
  } else {
    // Refresh the effects bind group on an existing command. Slot 1 in the
    // cached `bindGroups` array tracks the active effects BG (or placeholder);
    // swap it each frame so shadow / CSM / atmosphere LUT toggles flow through.
    (cache.command as { bindGroups?: GPUBindGroup[] }).bindGroups = [
      cache.bindGroup,
      effectsBG,
    ];
    // Refresh WebGL-parity binning and sort fields on
    // the cached command (the tileset bounding sphere changes as tiles stream).
    cache.command.boundingVolume = commandBoundingVolume;
    cache.command.modelMatrix = commandModelMatrix;
  }
  if (
    cache.command &&
    cache.depthWritePipeline &&
    !cache.command.classificationDepthPipeline
  ) {
    // Pipeline resolution can race command construction. If the depth-write
    // variant resolves a frame later than the color pipeline, patch it on so
    // the dispatcher can swap when needed. Cheap reference write; runs at most
    // once per cache.
    cache.command.classificationDepthPipeline = cache.depthWritePipeline;
  }

  // The pick command shares the vertex shader and splat buffer with the color
  // command; different pipeline (pickPipeline) that routes through the
  // `fragmentPickMain` entry point to emit u.pickColor. Wired onto the
  // color command's derived commands so the dispatcher routes
  // to it on pick passes.
  if (pickColor) {
    // Pick path uses placeholder effects BG — pipeline layout shared
    // with color, but `fragmentPickMain` doesn't sample atmosphere.
    const pickEffectsBG = getPlaceholderEffects(device).bindGroup;
    if (!cache.pickCommand) {
      cache.pickCommand = new WebGPUDrawCommand({
        pipeline: cache.pickPipeline!,
        bindGroups: [cache.bindGroup, pickEffectsBG],
        // Only the quad vertex buffer is bound.
        vertexBuffers: [cache.quadVertexBuffer],
        vertexCount: 6,
        instanceCount: cache.splatCount,
        pass: Pass.GAUSSIAN_SPLATS,
        owner:
          primitive as unknown as import("./WebGPUDrawCommand.js").WebGPUCommandOwner,
        pickOnly: true,
      });
    }
    attachPickToColorCommand(
      cache.command as CesiumAnyDrawCommand,
      cache.pickCommand,
    );
  }

  // Maintain a one-frame-lagged mirror of the splat buffer for motion vectors.
  attachSplatVelocityCommand(device, context, frameState, resources!, cache);

  commandList.push(cache.command);
}

function destroyWebGPUGaussianSplatResources(
  primitive: CesiumObjectWithWebGPUCache,
): void {
  const cache = primitive._webgpuCache as GaussianSplatCache | undefined;
  if (!cache) {
    return;
  }
  cache.uniformBuffer?.destroy();
  cache.quadVertexBuffer?.destroy();
  cache.splatBuffer?.destroy();
  cache.sortedIndexBuffer?.destroy();
  cache.prevSplatBuffer?.destroy();
  cache.shBuffer?.destroy();

  destroyPickIds(primitive as unknown as SinglePickIdCache);

  primitive._webgpuCache = undefined;
}

// Alias for scene file import compatibility
const updateWebGPUGaussianSplatPrimitive = updateWebGPUGaussianSplats;
const destroyWebGPUGaussianSplatPrimitiveResources =
  destroyWebGPUGaussianSplatResources;

export {
  updateWebGPUGaussianSplats,
  updateWebGPUGaussianSplatPrimitive,
  destroyWebGPUGaussianSplatResources,
  destroyWebGPUGaussianSplatPrimitiveResources,
};
export default {
  updateWebGPUGaussianSplats,
  updateWebGPUGaussianSplatPrimitive,
  destroyWebGPUGaussianSplatResources,
  destroyWebGPUGaussianSplatPrimitiveResources,
};
