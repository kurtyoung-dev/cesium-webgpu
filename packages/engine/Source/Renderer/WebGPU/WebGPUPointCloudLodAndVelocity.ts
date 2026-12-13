import type { Matrix4 } from "@cesium/core";
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import type { WebGPUPointCloudLODProcessorInstance } from "./WebGPUPointCloudLODProcessor.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { getPlaceholderEffects } from "./WebGPUEffectsBindGroup.js";
import { getOrCreateSharedAdvancedEffectsBG } from "./WebGPUPrimitiveCommands.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import type {
  WebGPURenderPipelineCache,
  WebGPURenderPipelineDescriptor,
} from "./WebGPURenderPipelineCache.js";
import { getWebGPUPointCloudSharedLayouts } from "./WebGPUPointCloudSharedLayouts.js";
import { updatePointCloudLodLocalFrame } from "./WebGPUPointCloudLodLocalFrame.js";
import {
  POINT_CLOUD_LOD_WGSL,
  getPointCloudShaderModuleCache,
} from "./WebGPUPointCloudShaders.js";
import {
  buildVelocityPipelineDescriptor,
  copyPointCloudBuffer,
  tryResolvePointCloudPipeline,
  type PointCloudCache,
  type PointCloudEDLSource,
  type PointCloudLike,
} from "./WebGPUPointCloudPipelinesAndBuffers.js";

let nextPointCloudLodOwnerId = 1;

/**
 * Below this point count the GPU LOD path is skipped even when opted in
 * — the compute dispatch + buffer copies cost more than CPU iteration
 * for small clouds. Tuned loosely against typical point cloud benchmarks.
 */
const POINT_COUNT_LOD_THRESHOLD = 50_000;

/**
 * Convert world-space camera/frustum inputs to the immutable SOA's model-local
 * frame. Plane coefficients use `transpose(model) * plane`; the model's
 * linear rows are also packed so the compute shader measures true world-space
 * distance under rotation/non-uniform scale. Only these small arrays change
 * when an animated model moves—point buffers remain untouched.
 */
function updatePointCloudLodLocalParams(
  cache: PointCloudCache,
  modelMatrix: Matrix4 | CesiumMatrix4,
  cameraWorld: CesiumCartesian3,
  frameState: CesiumFrameState,
): void {
  const rtc = cache.lodRtcCenter;
  updatePointCloudLodLocalFrame(
    modelMatrix,
    cameraWorld,
    frameState.cullingVolume?.planes,
    rtc,
    cache.lodCameraPositionLocal,
    cache.lodFrustumPlanes,
    cache.lodModelLinear,
  );
}

/** Materialize one mutable LOD stream per PointCloud owner, off the hot path. */
function ensurePointCloudLodOwnerStream(
  pointCloud: PointCloudLike,
  cache: PointCloudCache,
  template: WebGPUPointCloudLODProcessorInstance | null,
): WebGPUPointCloudLODProcessorInstance | null {
  if (cache.lodProcessor) {
    return cache.lodProcessor;
  }
  if (
    !template?.isReady ||
    cache.lodProcessorPromise ||
    cache.lodProcessorFailed
  ) {
    return null;
  }

  const label = `PointCloud owner ${nextPointCloudLodOwnerId++}`;
  const promise = template.createOwnerStream(label);
  cache.lodProcessorPromise = promise;
  promise
    .then((processor) => {
      // Device recovery or owner destruction may detach this cache while the
      // immutable pipelines / deterministic scan worker materialize.
      if (
        pointCloud._webgpuCache !== cache ||
        cache.lodProcessorPromise !== promise
      ) {
        processor.destroy();
        return;
      }
      cache.lodProcessor = processor;
      cache.lodProcessorPromise = null;
      cache.lodUploadedRevision = -1;
      cache.lodStorageBindGroup = null;
      cache.lodVelocityBindGroup = null;
    })
    .catch(() => {
      if (
        pointCloud._webgpuCache === cache &&
        cache.lodProcessorPromise === promise
      ) {
        cache.lodProcessorPromise = null;
        cache.lodProcessorFailed = true;
      }
    });
  return null;
}

/**
 * Upload prev positions, build (or fetch) the velocity pipeline, attach
 * `velocityCommand` to the cache's color command. The TAA pass walks the
 * command list for `cmd.velocityCommand` and dispatches it into the rg16float
 * velocity texture. Mirrors the Billboard/Point velocity pattern.
 *
 * Skips entirely when TAA is off and no prev buffer has been allocated
 * yet — keeps the off-path zero-cost.
 * @private
 */
function attachPointCloudVelocityCommand(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  cache: PointCloudCache,
  canvasFormat: GPUTextureFormat,
): void {
  // Read the TAA flag from the same source the Collection renderers use.
  const taaEnabledThisFrame = frameState.taaEnabled === true;
  if (!taaEnabledThisFrame) {
    if (cache.command) {
      (cache.command as { velocityCommand?: unknown }).velocityCommand =
        undefined;
    }
    cache.prevInstanceData = cache.instanceData;
    cache.prevBufferRevision = undefined;
    return;
  }
  if (!cache.instanceBuffer || cache.instanceCount === 0) {
    return;
  }

  const requiredBytes = cache.instanceCount * 40;
  // Allocate / grow the prev buffer to match the current instance count.
  if (
    !cache.prevInstanceBuffer ||
    cache.prevInstanceBuffer.size < requiredBytes
  ) {
    if (cache.prevInstanceBuffer) {
      cache.prevInstanceBuffer.destroy();
    }
    cache.prevInstanceBuffer = device.createBuffer({
      label: "PointCloud prev instances",
      size: requiredBytes,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    // The resident revision points at bytes in the destroyed
    // buffer; force a re-seed on the next frame.
    cache.prevBufferRevision = undefined;
  }
  // Upload prev frame's data. `cache.prevInstanceData` tracks the
  // PREVIOUS frame's data (set at the END of this function on the
  // last call). For animated content this captures the actual
  // per-frame delta; for static content prev and curr point at the
  // same Float32Array so velocity stays zero (the camera-only TAA
  // path picks up the camera motion).
  //
  // Two ways to fall into the GPU self-copy fallback below:
  //   1. First frame ever — `prevInstanceData` is null because no
  //      previous frame has run. Seed by copying curr → prev so this
  //      frame emits velocity = 0 (correct: no continuous "previous"
  //      exists). The post-dispatch promotion at the end of this
  //      function then captures THIS frame's data as prev for next
  //      frame's real delta.
  //   2. Revision-change point-count mismatch (animated content where
  //      the application bumps the cloud's point count between
  //      frames). The prev buffer carried last frame's smaller/larger
  //      data; falling through to the self-copy emits velocity = 0 for
  //      this transition (correct: there's no continuous index
  //      correspondence between OLD and NEW points at the same i).
  //      Subsequent frames at the new count restore the per-frame
  //      delta capture.
  // Revision-skip + GPU self-copy.
  const prevSrc = cache.prevInstanceData;
  const isIdentity = prevSrc === cache.instanceData; // static: prev IS curr
  if (
    isIdentity &&
    cache.prevInstanceBuffer &&
    cache.prevInstanceBuffer.size >= requiredBytes
  ) {
    // Identity (static geometry): the bytes we would upload already live in
    // `instanceBuffer` on the GPU. Seed `prevInstanceBuffer` from it ONCE
    // (GPU copy, zero CPU upload) then SKIP while the data revision is
    // unchanged (INV-1). Geometry velocity is 0 either way; camera/model
    // motion comes from the cache-owned previous RTE snapshot.
    if (cache.prevBufferRevision !== cache.instanceDataRevision) {
      copyPointCloudBuffer(
        context,
        device,
        "PointCloud prev identity-seed",
        cache.instanceBuffer,
        cache.prevInstanceBuffer,
        requiredBytes,
      );
      cache.prevBufferRevision = cache.instanceDataRevision;
    }
    // else: static & already resident → NOTHING. This is the per-frame win.
  } else if (prevSrc && prevSrc.byteLength >= requiredBytes) {
    // Animated distinct-array path (INV-2) — prev holds the PREVIOUS frame's
    // data; upload it unchanged so velocity captures the true delta.
    device.queue.writeBuffer(
      cache.prevInstanceBuffer,
      0,
      prevSrc.buffer,
      prevSrc.byteOffset,
      requiredBytes,
    );
    // prev now holds last-frame data, not the current instance revision.
    cache.prevBufferRevision = undefined;
  } else {
    // First-frame seed OR revision-change point-count mismatch (INV-4).
    // Either way the correct emission is velocity = 0 for this frame;
    // GPU self-copy ensures the prev buffer holds matching bytes so
    // the velocity VS reads (curr, curr) → 0 instead of garbage.
    copyPointCloudBuffer(
      context,
      device,
      "PointCloud prev seed",
      cache.instanceBuffer,
      cache.prevInstanceBuffer,
      requiredBytes,
    );
    cache.prevBufferRevision = undefined;
  }

  // Lazy velocity pipeline build.
  if (!cache.velocityPipelineEntry && cache.shaderModule && cache.defaultBgl) {
    cache.velocityPipelineEntry = {
      descriptor: buildVelocityPipelineDescriptor(
        cache.shaderModule,
        cache.sharedLayouts,
      ),
      pipeline: null,
      pending: false,
    };
  }
  if (cache.velocityPipelineEntry && !cache.velocityPipelineEntry.pipeline) {
    tryResolvePointCloudPipeline(
      device,
      (
        context as unknown as {
          webgpuPipelineCache?: WebGPURenderPipelineCache | null;
        }
      ).webgpuPipelineCache ?? null,
      cache.velocityPipelineEntry,
    );
  }

  if (
    cache.command &&
    cache.velocityPipelineEntry?.pipeline &&
    cache.prevInstanceBuffer
  ) {
    // Velocity path uses placeholder effects BG — `vertexVelocityMain`
    // doesn't sample atmosphere, but the pipeline layout includes the
    // effects BGL (shared with color).
    const velocityEffectsBG = getPlaceholderEffects(device).bindGroup;
    if (!cache.velocityCommand) {
      cache.velocityCommand = new WebGPUDrawCommand({
        pipeline: cache.velocityPipelineEntry.pipeline,
        bindGroups: [cache.bindGroup, velocityEffectsBG],
        vertexBuffers: [
          cache.quadVertexBuffer,
          cache.instanceBuffer,
          cache.prevInstanceBuffer,
        ],
        vertexCount: 6,
        instanceCount: cache.instanceCount,
        pass: Pass.OPAQUE,
      });
    } else {
      const velocityCommand = cache.velocityCommand as {
        pipeline?: GPURenderPipeline;
        bindGroups?: Array<GPUBindGroup | null>;
        vertexBuffers?: Array<GPUBuffer | null>;
        instanceCount?: number;
      };
      velocityCommand.pipeline = cache.velocityPipelineEntry.pipeline;
      velocityCommand.bindGroups ??= [];
      velocityCommand.bindGroups[0] = cache.bindGroup;
      velocityCommand.bindGroups[1] = velocityEffectsBG;
      velocityCommand.vertexBuffers ??= [];
      velocityCommand.vertexBuffers[0] = cache.quadVertexBuffer;
      velocityCommand.vertexBuffers[1] = cache.instanceBuffer;
      velocityCommand.vertexBuffers[2] = cache.prevInstanceBuffer;
      velocityCommand.instanceCount = cache.instanceCount;
    }
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      cache.velocityCommand;
  } else if (cache.command) {
    (cache.command as { velocityCommand?: unknown }).velocityCommand =
      undefined;
  }
  // Promote THIS frame's `instanceData` to next frame's `prevInstanceData`
  // AFTER the velocity command has been built (and therefore captured a stable
  // reference to the prev buffer's contents). For static content
  // `cache.instanceData` is the same Float32Array as before — assignment is a
  // no-op. For animated content where the application re-runs
  // `buildInstanceBuffer` each frame, this rolls the per-frame delta forward
  // correctly.
  if (cache.instanceData) {
    cache.prevInstanceData = cache.instanceData;
  }
  // Suppress unused-parameter warning for `canvasFormat` — kept for
  // signature parity with the surrounding pipeline-builder helpers.
  void canvasFormat;
}

/**
 * GPU LOD fast path. Uploads positions to the shared LOD processor the
 * first time a given revision is seen, dispatches the LOD compute pass
 * each frame, copies the atomic visibleCount into the indirect draw
 * instanceCount slot, and issues a drawIndirect that draws only the
 * visible points.
 *
 * Fails gracefully: any missing resource drops back to the caller which
 * re-routes through the default path on the next frame.
 */
function _runGPULODPath(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  commandList: CesiumAnyDrawCommand[],
  cache: PointCloudCache,
  lodProcessor: WebGPUPointCloudLODProcessorInstance,
  pointCloud: PointCloudLike,
  modelMatrix: Matrix4 | CesiumMatrix4,
  canvasFormat: GPUTextureFormat,
  boundingVolume: CesiumBoundingSphere | undefined,
  effectsBGOverride?: GPUBindGroup,
): boolean {
  // Build the LOD pipeline + storage BGL lazily. Both are per-device not
  // per-instance, but storing them on the cache is simpler than a device-keyed
  // shared map and point cloud instances are typically few enough that the
  // duplication doesn't matter. Descriptor + central pipeline cache. Two
  // PointCloud instances on the same canvas format share one LOD pipeline.
  // Returns early without rendering when the pipeline is still materializing —
  // matches the existing `lodStorageBindGroup` not-ready behavior below
  // (one-frame visual gap, recovers next frame).
  if (!cache.lodPipelineEntry) {
    const built = _buildLODPipelineDescriptor(
      device,
      canvasFormat,
      (context as unknown as { _msaaSamples?: number })._msaaSamples ?? 1,
      cache.translucent,
      cache.sharedLayouts,
    );
    cache.lodPipelineEntry = {
      descriptor: built.descriptor,
      pipeline: null,
      pending: false,
    };
    cache.lodBindGroupLayout = built.storageBGL;
    cache.lodDefaultBgl = built.bgl;
    // Rebuild the uniform bind group against the LOD pipeline's BGL too
    // so both pipelines can share the same uniform buffer.
    cache.bindGroup = device.createBindGroup({
      layout: built.bgl,
      entries: [{ binding: 0, resource: { buffer: cache.uniformBuffer! } }],
    });
  }
  if (!cache.lodPipeline) {
    const resolved = tryResolvePointCloudPipeline(
      device,
      (
        context as unknown as {
          webgpuPipelineCache?: WebGPURenderPipelineCache | null;
        }
      ).webgpuPipelineCache ?? null,
      cache.lodPipelineEntry,
    );
    if (!resolved) {
      return false;
    }
    cache.lodPipeline = resolved;
  }

  // Upload positions once per revision. uploadPositions invalidates
  // the processor's bind group internally so we don't need to track that.
  if (cache.lodUploadedRevision !== cache.lastRevision) {
    lodProcessor.uploadPositions(
      cache.lodPositionsX!,
      cache.lodPositionsY!,
      cache.lodPositionsZ!,
    );
    cache.lodUploadedRevision = cache.lastRevision;
    cache.lodStorageBindGroup = null; // force rebuild (visibleIndices buf may have changed)
  }

  // Allocate the indirect draw buffer once. Layout is [vertexCount=6,
  // instanceCount=<copied each frame>, firstVertex=0, firstInstance=0].
  if (!cache.lodIndirectBuffer) {
    const init = new Uint32Array([6, 0, 0, 0]);
    cache.lodIndirectBuffer = device.createBuffer({
      label: "PointCloud LOD indirect draw",
      size: 16,
      usage:
        GPUBufferUsage.INDIRECT |
        GPUBufferUsage.COPY_DST |
        GPUBufferUsage.STORAGE,
    });
    device.queue.writeBuffer(cache.lodIndirectBuffer, 0, init.buffer);
  }

  // Storage bind group references the processor's visibleIndices buffer
  // — rebuild whenever we upload new positions (processor may have
  // grown the buffer). Bound to @group(1) of the LOD pipeline.
  if (!cache.lodStorageBindGroup && lodProcessor.visibleIndicesBuffer) {
    cache.lodStorageBindGroup = device.createBindGroup({
      label: "PointCloud LOD storage BG",
      layout: cache.lodBindGroupLayout!,
      entries: [
        { binding: 0, resource: { buffer: cache.instanceBuffer! } },
        { binding: 1, resource: { buffer: lodProcessor.visibleIndicesBuffer } },
      ],
    });
  }
  if (!cache.lodStorageBindGroup) {
    // Processor not quite ready (async init still running). Fall back
    // to the default path by returning — caller pushes nothing here.
    return false;
  }

  const camPos = context.uniformState.cameraPosition;
  updatePointCloudLodLocalParams(cache, modelMatrix, camPos, frameState);

  const sseDenominator = frameState.camera?.frustum?.sseDenominator;
  const projectionScale =
    typeof sseDenominator === "number" && sseDenominator > 0.0
      ? context.drawingBufferHeight / sseDenominator
      : context.drawingBufferHeight;
  // Standalone point clouds may not carry a tile geometric error. Estimate a
  // conservative mean spacing from the world-space bound instead of silently
  // selecting one fixed LOD for the entire globe frustum.
  const estimatedSpacing =
    boundingVolume && cache.instanceCount > 0
      ? (2.0 * boundingVolume.radius) / Math.cbrt(cache.instanceCount)
      : 1.0;
  const configuredGeometricError = pointCloud.geometricError ?? 0.0;
  const geometricErrorScale = pointCloud.geometricErrorScale ?? 1.0;
  const geometricError = Math.max(
    (configuredGeometricError > 0.0
      ? configuredGeometricError
      : estimatedSpacing) * geometricErrorScale,
    Number.EPSILON,
  );
  const lodFarDistance =
    pointCloud.lodFarDistance ?? frameState.camera?.frustum?.far ?? 1e7;
  const frameEncoder = getAvailableFrameCommandEncoder(context);
  const encoder =
    frameEncoder ??
    device.createCommandEncoder({ label: "PointCloud LOD dispatch" });
  lodProcessor.dispatch(encoder, {
    cameraPositionLocal: cache.lodCameraPositionLocal,
    projectionScale,
    targetPixelSpacing: Math.max(pointCloud._webgpuPointSize ?? 1.0, 1.0),
    frustumPlanes: cache.lodFrustumPlanes,
    pointCount: cache.instanceCount,
    maxVisiblePoints: cache.instanceCount,
    geometricError,
    lodFarDistance,
    modelLinear: cache.lodModelLinear,
  });
  // Copy the atomic visibleCount (first u32) into the indirect draw
  // arg's instanceCount slot (offset 4, length 4).
  encoder.copyBufferToBuffer(
    lodProcessor.visibleCountBuffer!,
    0,
    cache.lodIndirectBuffer,
    4,
    4,
  );
  if (!frameEncoder) {
    device.queue.submit([encoder.finish()]);
  }

  // Emit a drawIndirect command. The scene renderer's execute path recognizes
  // `_drawIndirectBuffer` and routes through drawIndirect instead of the
  // default instanced draw. Per-frame effects BG refresh for LOD color command.
  // Same helper as the default path; cached per frame so this is cheap.
  const lodEffectsBG =
    effectsBGOverride ??
    getOrCreateSharedAdvancedEffectsBG(frameState) ??
    getPlaceholderEffects(device).bindGroup;
  if (!cache.lodCommand) {
    // Don't widen to `CesiumAnyDrawCommand` before the constructor —
    // the upstream ambient types `pipeline` as optional (for WebGL's
    // shaderProgram-shaped variant) but `WebGPUDrawCommandOptions`
    // requires it, and widening trips the assignability check. Build
    // the WebGPU-shape options object directly instead.
    cache.lodCommand = new WebGPUDrawCommand({
      pipeline: cache.lodPipeline,
      bindGroups: [cache.bindGroup, cache.lodStorageBindGroup, lodEffectsBG],
      vertexBuffers: [cache.quadVertexBuffer],
      vertexCount: 6,
      instanceCount: 0, // filled by drawIndirect
      pass: cache.translucent
        ? Pass.TRANSLUCENT
        : (pointCloud._opaquePass ?? Pass.OPAQUE),
      drawIndirectBuffer: cache.lodIndirectBuffer,
      boundingVolume,
      cull: pointCloud._cull !== false,
    });
  } else {
    // Per-frame effects BG refresh on cached command. Slot [2] is the LOD
    // effects slot (after uniforms at 0 and storage at 1).
    const bindGroups = (cache.lodCommand as { bindGroups?: GPUBindGroup[] })
      .bindGroups;
    if (bindGroups) {
      bindGroups[0] = cache.bindGroup!;
      bindGroups[1] = cache.lodStorageBindGroup!;
      bindGroups[2] = lodEffectsBG;
    }
    cache.lodCommand.boundingVolume = boundingVolume;
    cache.lodCommand.cull = pointCloud._cull !== false;
  }

  // LOD-path velocity emission. Mirrors the default-path attach helper:
  // maintain a parallel prev SSBO, build the velocity pipeline lazily, attach
  // `velocityCommand` to the lodCommand. The TAA pass walks the command list
  // for `cmd.velocityCommand` and dispatches it via drawIndirect (same indirect
  // buffer as color).
  attachLODPointCloudVelocityCommand(
    device,
    context,
    frameState,
    cache,
    lodProcessor,
  );

  const lodEdlSource = cache.lodEdlSource ?? {
    uniformBuffer: null,
    quadVertexBuffer: null,
    instanceBuffer: null,
    instanceCount: 0,
  };
  lodEdlSource.uniformBuffer = cache.uniformBuffer;
  lodEdlSource.device = device;
  lodEdlSource.resourceGeneration = cache.resourceGeneration;
  lodEdlSource.quadVertexBuffer = cache.quadVertexBuffer;
  lodEdlSource.instanceBuffer = cache.instanceBuffer;
  lodEdlSource.instanceCount = cache.instanceCount;
  lodEdlSource.lodStorageBindGroup = cache.lodStorageBindGroup;
  lodEdlSource.lodStorageBindGroupLayout = cache.lodBindGroupLayout;
  lodEdlSource.drawIndirectBuffer = cache.lodIndirectBuffer;
  lodEdlSource.effectsBindGroup = lodEffectsBG;
  lodEdlSource.effectsBindGroupLayout =
    cache.sharedLayouts.effectsBindGroupLayout;
  cache.lodEdlSource = lodEdlSource;
  (cache.lodCommand as { _edlSource?: PointCloudEDLSource })._edlSource =
    lodEdlSource;
  (cache.lodCommand as { enabled?: boolean }).enabled = true;

  commandList.push(cache.lodCommand);
  return true;
}

/**
 * Upload prev positions to the LOD prev SSBO, build (or fetch) the LOD velocity
 * pipeline, attach `velocityCommand` to `cache.lodCommand`. Same
 * `cache.instanceData` / `cache.prevInstanceData` lifecycle as the default-path
 * helper — both share the CPU mirror and the prev-promotion happens in the
 * default-path helper after both paths' velocity commands are wired.
 *
 * Skips entirely when TAA is off and no prev SSBO has been allocated
 * yet — keeps the off-path zero-cost.
 * @private
 */
function attachLODPointCloudVelocityCommand(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  cache: PointCloudCache,
  lodProcessor: WebGPUPointCloudLODProcessorInstance,
): void {
  const taaEnabledThisFrame = frameState.taaEnabled === true;
  if (!taaEnabledThisFrame) {
    if (cache.lodCommand) {
      (cache.lodCommand as { velocityCommand?: unknown }).velocityCommand =
        undefined;
    }
    cache.prevInstanceData = cache.instanceData;
    cache.lodPrevBufferRevision = undefined;
    return;
  }
  if (!cache.instanceBuffer || cache.instanceCount === 0) {
    return;
  }

  const requiredBytes = cache.instanceCount * 40;
  // Allocate / grow the LOD prev SSBO to match the current instance
  // count. Same usage flags as the regular LOD instance buffer
  // (STORAGE for the velocity VS to read, COPY_DST for writeBuffer).
  if (
    !cache.lodPrevInstanceBuffer ||
    cache.lodPrevInstanceBuffer.size < requiredBytes
  ) {
    if (cache.lodPrevInstanceBuffer) {
      cache.lodPrevInstanceBuffer.destroy();
    }
    cache.lodPrevInstanceBuffer = device.createBuffer({
      label: "PointCloud LOD prev instances",
      size: requiredBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    // Storage BG references the prev SSBO; rebuild on size change.
    cache.lodVelocityBindGroup = null;
    // Resident revision points at the destroyed buffer; re-seed.
    cache.lodPrevBufferRevision = undefined;
  }

  // Revision-skip + GPU self-copy on the LOD storage prev SSBO (own realloc
  // lifecycle, own resident marker). Same three-branch shape as the default
  // path; `instanceBuffer` is the shared current-frame source and already
  // carries the identical bytes for static content, so the identity case is a
  // one-time GPU copy then skip.
  const prevSrc = cache.prevInstanceData;
  const isIdentity = prevSrc === cache.instanceData;
  if (
    isIdentity &&
    cache.lodPrevInstanceBuffer &&
    cache.lodPrevInstanceBuffer.size >= requiredBytes
  ) {
    if (cache.lodPrevBufferRevision !== cache.instanceDataRevision) {
      copyPointCloudBuffer(
        context,
        device,
        "PointCloud LOD prev identity-seed",
        cache.instanceBuffer,
        cache.lodPrevInstanceBuffer,
        requiredBytes,
      );
      cache.lodPrevBufferRevision = cache.instanceDataRevision;
    }
    // else: static & already resident → NOTHING.
  } else if (prevSrc && prevSrc.byteLength >= requiredBytes) {
    device.queue.writeBuffer(
      cache.lodPrevInstanceBuffer,
      0,
      prevSrc.buffer,
      prevSrc.byteOffset,
      requiredBytes,
    );
    cache.lodPrevBufferRevision = undefined;
  } else {
    copyPointCloudBuffer(
      context,
      device,
      "PointCloud LOD prev seed",
      cache.instanceBuffer,
      cache.lodPrevInstanceBuffer,
      requiredBytes,
    );
    cache.lodPrevBufferRevision = undefined;
  }

  // Lazy LOD velocity pipeline build.
  if (!cache.lodVelocityPipelineEntry && cache.lodDefaultBgl) {
    const built = _buildLODVelocityPipelineDescriptor(cache.sharedLayouts);
    cache.lodVelocityPipelineEntry = {
      descriptor: built.descriptor,
      pipeline: null,
      pending: false,
    };
    cache.lodVelocityStorageBGL = built.storageBGL;
  }
  if (
    cache.lodVelocityPipelineEntry &&
    !cache.lodVelocityPipelineEntry.pipeline
  ) {
    tryResolvePointCloudPipeline(
      device,
      (
        context as unknown as {
          webgpuPipelineCache?: WebGPURenderPipelineCache | null;
        }
      ).webgpuPipelineCache ?? null,
      cache.lodVelocityPipelineEntry,
    );
  }

  // Build the LOD velocity storage bind group (curr SSBO +
  // visibleIndices + prev SSBO). Rebuilt whenever the prev buffer is
  // re-allocated (size change) or visibleIndices ref changes — the
  // regular `lodStorageBindGroup` rebuild trigger sets
  // `lodVelocityBindGroup` null too via our cache lookup below.
  // Note: `lodStorageBindGroup` already references the current
  // visibleIndices buf, so we read the same underlying buffer ref.
  // The regular LOD path's storage bind group invalidation is in
  // `_runGPULODPath` (sets `cache.lodStorageBindGroup = null` when
  // upload happens); we mirror that for the velocity BG by tying both
  // invalidations together.
  if (
    !cache.lodVelocityBindGroup &&
    cache.lodVelocityStorageBGL &&
    cache.instanceBuffer &&
    cache.lodPrevInstanceBuffer
  ) {
    if (lodProcessor.visibleIndicesBuffer) {
      cache.lodVelocityBindGroup = device.createBindGroup({
        label: "PointCloud LOD velocity storage BG",
        layout: cache.lodVelocityStorageBGL,
        entries: [
          { binding: 0, resource: { buffer: cache.instanceBuffer } },
          {
            binding: 1,
            resource: { buffer: lodProcessor.visibleIndicesBuffer },
          },
          { binding: 2, resource: { buffer: cache.lodPrevInstanceBuffer } },
        ],
      });
    }
  }

  if (
    cache.lodCommand &&
    cache.lodVelocityPipelineEntry?.pipeline &&
    cache.lodVelocityBindGroup &&
    cache.lodIndirectBuffer
  ) {
    // Match the LOD color pipeline's 3-BGL layout. Velocity entry doesn't
    // sample atmosphere; placeholder is safe — WGSL allows unused bindings.
    const lodVelocityEffectsBG = getPlaceholderEffects(device).bindGroup;
    if (!cache.lodVelocityCommand) {
      cache.lodVelocityCommand = new WebGPUDrawCommand({
        pipeline: cache.lodVelocityPipelineEntry.pipeline,
        bindGroups: [
          cache.bindGroup,
          cache.lodVelocityBindGroup,
          lodVelocityEffectsBG,
        ],
        vertexBuffers: [cache.quadVertexBuffer],
        vertexCount: 6,
        instanceCount: 0, // filled by drawIndirect
        pass: Pass.OPAQUE,
        drawIndirectBuffer: cache.lodIndirectBuffer,
      });
    } else {
      const velocityCommand = cache.lodVelocityCommand as {
        pipeline?: GPURenderPipeline;
        bindGroups?: Array<GPUBindGroup | null>;
        vertexBuffers?: Array<GPUBuffer | null>;
        drawIndirectBuffer?: GPUBuffer;
      };
      velocityCommand.pipeline = cache.lodVelocityPipelineEntry.pipeline;
      velocityCommand.bindGroups ??= [];
      velocityCommand.bindGroups[0] = cache.bindGroup;
      velocityCommand.bindGroups[1] = cache.lodVelocityBindGroup;
      velocityCommand.bindGroups[2] = lodVelocityEffectsBG;
      velocityCommand.vertexBuffers ??= [];
      velocityCommand.vertexBuffers[0] = cache.quadVertexBuffer;
      velocityCommand.drawIndirectBuffer = cache.lodIndirectBuffer;
    }
    (cache.lodCommand as { velocityCommand?: unknown }).velocityCommand =
      cache.lodVelocityCommand;
  } else if (cache.lodCommand) {
    (cache.lodCommand as { velocityCommand?: unknown }).velocityCommand =
      undefined;
  }

  // Promote `instanceData` → `prevInstanceData` for next frame. Same
  // logic as the default-path helper; safe to call here even if both
  // helpers run in the same frame (the assignment is idempotent —
  // both paths see the same `cache.instanceData`).
  if (cache.instanceData) {
    cache.prevInstanceData = cache.instanceData;
  }
}

/**
 * Build the LOD-variant pipeline and both bind group layouts:
 *   group 0 (bgl):        uniform buffer
 *   group 1 (storageBGL): instanceData (storage, read) + visibleIndices (storage, read)
 */
/**
 * Build the cache-friendly descriptor for the LOD-path PointCloud
 * pipeline (storage-backed instance lookup via `visibleIndices`).
 * Materializes through the central pipeline cache.
 *
 * @private
 */
function _buildLODPipelineDescriptor(
  device: GPUDevice,
  format: GPUTextureFormat,
  sampleCount: number,
  translucent: boolean,
  sharedLayouts: ReturnType<typeof getWebGPUPointCloudSharedLayouts>,
): {
  descriptor: WebGPURenderPipelineDescriptor;
  bgl: GPUBindGroupLayout;
  storageBGL: GPUBindGroupLayout;
} {
  const moduleCache = getPointCloudShaderModuleCache(device);
  const shaderModule = moduleCache.getOrCreate(
    ShaderSourceId.POINT_CLOUD_LOD,
    POINT_CLOUD_LOD_WGSL,
    0,
    "PointCloud LOD shader",
  );
  const bgl = sharedLayouts.uniformBindGroupLayout;
  const storageBGL = sharedLayouts.lodStorageBindGroupLayout;
  const descriptor: WebGPURenderPipelineDescriptor = {
    name: `PointCloud LOD Pipeline [${format}/ms=${sampleCount}/${
      translucent ? "translucent" : "opaque"
    }]`,
    layout: sharedLayouts.lodPipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexMainLOD",
      buffers: [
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
      ],
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentMainLOD",
      // Match the default path: no blend state for opaque, standard alpha
      // blending only for content whose effective color can be translucent.
      targets: makeSceneFBTargets(
        format,
        translucent ? { translucent: true } : {},
      ),
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: !translucent,
      depthCompare: "less-equal",
    },
    // Match the scene framebuffer's MSAA sample count (see buildPipelineDescriptor).
    multisample: sampleCount > 1 ? { count: sampleCount } : undefined,
  };
  return { descriptor, bgl, storageBGL };
}

/**
 * LOD velocity pipeline. Three storage bindings (curr instance + visibleIndices
 * + prev instance) instead of the regular LOD pipeline's two; emits to
 * rg16float matching the default-path velocity descriptor.
 *
 * Storage BGL is separate from the regular LOD pipeline's storageBGL
 * because that one only declares 2 bindings — a 3-binding BGL with a
 * 2-binding pipeline would fail validation, so we keep them split.
 * The uniform BGL (group 0) is shared.
 * @private
 */
function _buildLODVelocityPipelineDescriptor(
  sharedLayouts: ReturnType<typeof getWebGPUPointCloudSharedLayouts>,
): {
  descriptor: WebGPURenderPipelineDescriptor;
  storageBGL: GPUBindGroupLayout;
} {
  const device = sharedLayouts.device;
  const moduleCache = getPointCloudShaderModuleCache(device);
  const shaderModule = moduleCache.getOrCreate(
    ShaderSourceId.POINT_CLOUD_LOD,
    POINT_CLOUD_LOD_WGSL,
    0,
    "PointCloud LOD shader",
  );
  const storageBGL = sharedLayouts.lodVelocityStorageBindGroupLayout;
  const descriptor: WebGPURenderPipelineDescriptor = {
    name: "PointCloud LOD velocity pipeline",
    layout: sharedLayouts.lodVelocityPipelineLayout,
    vertex: {
      module: shaderModule,
      entryPoint: "vertexVelocityMainLOD",
      buffers: [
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
      ],
    },
    fragment: {
      module: shaderModule,
      entryPoint: "fragmentVelocityMainLOD",
      targets: [{ format: "rg16float" as GPUTextureFormat }],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: false,
      depthCompare: "less-equal",
    },
  };
  return { descriptor, storageBGL };
}

export {
  POINT_COUNT_LOD_THRESHOLD,
  updatePointCloudLodLocalParams,
  ensurePointCloudLodOwnerStream,
  attachPointCloudVelocityCommand,
  _runGPULODPath,
  attachLODPointCloudVelocityCommand,
  _buildLODPipelineDescriptor,
  _buildLODVelocityPipelineDescriptor,
};
