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

import {
  BoundingSphere,
  Cartesian3,
  EncodedCartesian3,
  Matrix3,
  Matrix4,
} from "@cesium/core";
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
import {
  deferResourceDestroy,
  type DeferredDestroyEntry,
} from "./WebGPUDeferredResourceDestroy.js";
import {
  computeLocalSplatBoundingSphere,
  createQuadVB,
  destroyGpuSplatRadixSort,
  LEGACY_SPLAT_RECORD_BYTES,
  PACKED_SPLAT_RECORD_BYTES,
  resolveSplatShSource,
  resolveSplatSource,
  sortGaussianSplatsForFrame,
  splatModelMatrix,
  type GaussianSplatCache,
} from "./WebGPUGaussianSplatDataAndSort.js";
import {
  attachSplatVelocityCommand,
  buildSplatPipelineResources,
  tryResolveSplatPipelines,
  type SplatPipelineResources,
} from "./WebGPUGaussianSplatPipelines.js";
import {
  computeSplatPrevMvpRelativeToEye,
  destroySplatFrustumPool,
  makeSplatFrustumBindGroupResolver,
  packSplatShUniformTail,
  resolveSplatEffectsBindGroup,
} from "./WebGPUGaussianSplatCullingAndLod.js";

const scratchEncoded = { high: new Cartesian3(), low: new Cartesian3() };
const scratchMVP = new Matrix4();
const scratchMV = new Matrix4();

/**
 * Resolves the per-frame draw switches of a splat primitive. With both
 * switches unset, antialiasing compensation is off whatever the content
 * declares, and no per-frustum bind group resolvers are installed.
 */
function resolveSplatDrawSwitches(fields: {
  _antialiased?: boolean;
  antialiased?: boolean;
  mipSplattingCompensation?: boolean;
  perFrustumSplatUniforms?: boolean;
}): { antialiased: boolean; perFrustumUniforms: boolean } {
  return {
    antialiased:
      fields.mipSplattingCompensation === true &&
      Boolean(fields._antialiased ?? fields.antialiased),
    perFrustumUniforms: fields.perFrustumSplatUniforms === true,
  };
}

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
    destroySplatFrustumPool(cache);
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
  const pendingDestroys = (
    context as unknown as { _pendingTextureDestroys?: DeferredDestroyEntry[] }
  )._pendingTextureDestroys;
  const splatData = source.view;
  const revision = source.count;
  if (
    splatData &&
    (revision !== cache.lastRevision ||
      cache.layoutPacked !== source.packed ||
      cache.splatSourceToken !== source.token)
  ) {
    deferResourceDestroy(device, cache.splatBuffer, pendingDestroys);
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
      deferResourceDestroy(device, cache.sortedIndexBuffer, pendingDestroys);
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
    destroySplatFrustumPool(cache);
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
    deferResourceDestroy(device, cache.shBuffer, pendingDestroys);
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
    destroySplatFrustumPool(cache);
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
  sortGaussianSplatsForFrame(
    device,
    context,
    primitive,
    frameState,
    cache,
    data.subarray(0, 16),
    data.subarray(16, 32),
    scratchEncoded.high,
    scratchEncoded.low,
    ldNear,
  );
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

  const baseUniforms =
    cache.baseUniforms ??
    (cache.baseUniforms = new Float32Array(new ArrayBuffer(384)));

  const vpData = new Float32Array(4);
  const viewportW =
    context.drawingBufferWidth || context._canvas?.width || 1920;
  const viewportH =
    context.drawingBufferHeight || context._canvas?.height || 1080;
  cache.viewportW = viewportW;
  cache.viewportH = viewportH;
  const proj = m4Values(us.projection);
  vpData[0] = viewportW;
  vpData[1] = viewportH;
  vpData[2] = proj[0] * viewportW;
  vpData[3] = proj[5] * viewportH;
  device.queue.writeBuffer(cache.uniformBuffer!, 0, data);
  device.queue.writeBuffer(cache.uniformBuffer!, 160, vpData);
  baseUniforms.set(data, 0);
  baseUniforms.set(vpData, 40);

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
    baseUniforms.set(pickData, 44);
  }

  // Previous view-projection at byte 192 using FP64 RTE deltaCamM folding.
  const prevVPData = new Float32Array(16);
  cache.prevFrameState = computeSplatPrevMvpRelativeToEye(
    cache.prevFrameState,
    us.view,
    us.projection,
    camWorld,
    mm,
    camM,
    frameState.frameNumber ?? 0,
    prevVPData,
  );
  device.queue.writeBuffer(cache.uniformBuffer!, 192, prevVPData);
  baseUniforms.set(prevVPData, 48);

  const modelMatrixData = new Float32Array(16);
  Matrix4.pack(mm, modelMatrixData, 0);
  device.queue.writeBuffer(cache.uniformBuffer!, 256, modelMatrixData);
  baseUniforms.set(modelMatrixData, 64);

  const parityFields = primitive as unknown as {
    _tileset?: {
      boundingSphere?: CesiumBoundingSphere;
      splitDirection?: number;
    };
    _rootTransform?: Matrix4;
    splitDirection?: number;
    _antialiased?: boolean;
    antialiased?: boolean;
    enableShDistanceLod?: boolean;
    mipSplattingCompensation?: boolean;
    perFrustumSplatUniforms?: boolean;
  };
  const commandModelMatrix = parityFields._rootTransform ?? mm;
  let commandBoundingVolume = parityFields._tileset?.boundingSphere;
  if (!commandBoundingVolume && cache.localBoundingSphere) {
    cache.worldBoundingSphere ??= new BoundingSphere();
    commandBoundingVolume = BoundingSphere.transform(
      cache.localBoundingSphere,
      commandModelMatrix,
      cache.worldBoundingSphere,
    ) as unknown as CesiumBoundingSphere;
  }

  const splitDir =
    parityFields.splitDirection ?? parityFields._tileset?.splitDirection ?? 0;
  const splitPosPx =
    (typeof (frameState as { splitPosition?: number })?.splitPosition ===
    "number"
      ? (frameState as { splitPosition: number }).splitPosition
      : 0.5) * viewportW;
  const { antialiased, perFrustumUniforms } =
    resolveSplatDrawSwitches(parityFields);
  const enableShDistanceLod = parityFields.enableShDistanceLod === true;
  const shWorldBounds = (commandBoundingVolume ??
    cache.worldBoundingSphere) as unknown as {
    center: Cartesian3;
    radius: number;
  };

  const shInverseRotation = (
    primitive as unknown as { _shInverseRotation?: Matrix3 }
  )._shInverseRotation;
  device.queue.writeBuffer(
    cache.uniformBuffer!,
    320,
    packSplatShUniformTail(
      mm,
      cache.shEnabled,
      cache.shDegree,
      shInverseRotation,
      shWorldBounds,
      frameState.camera?.positionWC,
      splitDir,
      splitPosPx,
      antialiased,
      enableShDistanceLod,
    ),
  );
  baseUniforms.set(
    packSplatShUniformTail(
      mm,
      cache.shEnabled,
      cache.shDegree,
      shInverseRotation,
      shWorldBounds,
      frameState.camera?.positionWC,
      splitDir,
      splitPosPx,
      antialiased,
      enableShDistanceLod,
    ),
    80,
  );

  const effectsBG = resolveSplatEffectsBindGroup(device, frameState, primitive);

  if (!cache.command) {
    const cmd = new WebGPUDrawCommand({
      pipeline: cache.pipeline,
      bindGroups: [cache.bindGroup, effectsBG],
      vertexBuffers: [cache.quadVertexBuffer],
      vertexCount: 6,
      instanceCount: cache.splatCount,
      pass: Pass.GAUSSIAN_SPLATS,
      boundingVolume: commandBoundingVolume,
      modelMatrix: commandModelMatrix,
      owner:
        primitive as unknown as import("./WebGPUDrawCommand.js").WebGPUCommandOwner,
      classificationDepthPipeline: cache.depthWritePipeline ?? undefined,
    });
    if (cache.oitPipeline) {
      cmd._oitPipeline = cache.oitPipeline;
    }
    cmd._shaderCode = cache.oitFallbackShaderCode ?? undefined;
    cmd._pipelineConfig = cache.oitFallbackConfig ?? undefined;
    cache.command = cmd;
  } else {
    (cache.command as { bindGroups?: GPUBindGroup[] }).bindGroups = [
      cache.bindGroup,
      effectsBG,
    ];
    cache.command.boundingVolume = commandBoundingVolume;
    cache.command.modelMatrix = commandModelMatrix;
  }
  (cache.command as WebGPUDrawCommand).bindGroupResolvers = perFrustumUniforms
    ? [
        makeSplatFrustumBindGroupResolver(
          device,
          context,
          cache,
          resources!.bgl,
          mm,
          0,
        ),
        undefined,
      ]
    : undefined;
  (cache.command as WebGPUDrawCommand).drawIndirectBuffer =
    cache.gpuIndirectDrawArgsBuffer ?? undefined;
  if (
    cache.command &&
    cache.depthWritePipeline &&
    !cache.command.classificationDepthPipeline
  ) {
    cache.command.classificationDepthPipeline = cache.depthWritePipeline;
  }

  if (pickColor) {
    if (!cache.pickCommand) {
      cache.pickCommand = new WebGPUDrawCommand({
        pipeline: cache.pickPipeline!,
        bindGroups: [cache.bindGroup, effectsBG],
        vertexBuffers: [cache.quadVertexBuffer],
        vertexCount: 6,
        instanceCount: cache.splatCount,
        pass: Pass.GAUSSIAN_SPLATS,
        owner:
          primitive as unknown as import("./WebGPUDrawCommand.js").WebGPUCommandOwner,
        pickOnly: true,
      });
    } else {
      (cache.pickCommand as { bindGroups?: GPUBindGroup[] }).bindGroups = [
        cache.bindGroup,
        effectsBG,
      ];
    }
    (cache.pickCommand as WebGPUDrawCommand).bindGroupResolvers =
      perFrustumUniforms
        ? [
            makeSplatFrustumBindGroupResolver(
              device,
              context,
              cache,
              resources!.bgl,
              mm,
              1000,
            ),
            undefined,
          ]
        : undefined;
    (cache.pickCommand as WebGPUDrawCommand).drawIndirectBuffer =
      cache.gpuIndirectDrawArgsBuffer ?? undefined;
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
  destroySplatFrustumPool(cache);
  cache.quadVertexBuffer?.destroy();
  cache.splatBuffer?.destroy();
  cache.sortedIndexBuffer?.destroy();
  cache.prevSplatBuffer?.destroy();
  cache.shBuffer?.destroy();
  destroyGpuSplatRadixSort(cache);

  destroyPickIds(primitive as unknown as SinglePickIdCache);

  primitive._webgpuCache = undefined;
}

// Alias for scene file import compatibility
const updateWebGPUGaussianSplatPrimitive = updateWebGPUGaussianSplats;
const destroyWebGPUGaussianSplatPrimitiveResources =
  destroyWebGPUGaussianSplatResources;

export {
  resolveSplatDrawSwitches,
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
