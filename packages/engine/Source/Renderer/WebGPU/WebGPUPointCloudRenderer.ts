/**
 * WebGPU Point Cloud Renderer
 *
 * Renders point cloud data (LiDAR, photogrammetry) using instanced quads.
 * Supports per-point color, position splitting for RTE precision,
 * size attenuation, and optional normal-based lighting.
 *
 * @module WebGPUPointCloudRenderer
 */

import Cartesian3 from "../../Core/Cartesian3.js";
import Matrix4 from "../../Core/Matrix4.js";
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { gpuData } from "./webgpuTypeHelpers.js";
import type { WebGPUPointCloudLODProcessorInstance } from "./WebGPUPointCloudLODProcessor.js";
import {
  getEffectsBindGroupLayout,
  getPlaceholderEffects,
} from "./WebGPUEffectsBindGroup.js";
import { getOrCreateSharedAdvancedEffectsBG } from "./WebGPUPrimitiveCommands.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import type { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";
import {
  createPointCloudRteHistory,
  updatePointCloudRteHistory,
} from "./WebGPUPointCloudRteHistory.js";
import { getWebGPUPointCloudSharedLayouts } from "./WebGPUPointCloudSharedLayouts.js";
import {
  buildInstanceBuffer,
  buildPipelineDescriptor,
  createQuadVB,
  isPointCloudTranslucent,
  packUniforms,
  throwUnreportedPointCloudPipelineError,
  tryResolvePointCloudPipeline,
  updatePointCloudBoundingVolume,
  type PointCloudCache,
  type PointCloudEDLSource,
  type PointCloudLike,
} from "./WebGPUPointCloudPipelinesAndBuffers.js";
import {
  POINT_COUNT_LOD_THRESHOLD,
  _runGPULODPath,
  attachPointCloudVelocityCommand,
  ensurePointCloudLodOwnerStream,
} from "./WebGPUPointCloudLodAndVelocity.js";
export type { PointCloudEDLSource };

function updateWebGPUPointCloud(
  pointCloud: PointCloudLike,
  frameState: CesiumFrameState,
): void {
  const context = frameState.context;
  const device: GPUDevice = context.device;
  const commandList = frameState.commandList;
  const resourceGeneration =
    (context as unknown as { resourceGeneration?: number })
      .resourceGeneration ?? 0;

  // Device recovery invalidates every owner resource, including buffers,
  // bind groups, layouts, and commands. Anchor this cache to the exact
  // (device, generation) tuple before any early return can publish stale GPU
  // handles. Async pipeline resolution only mutates the now-detached cache.
  const existingCache = pointCloud._webgpuCache as PointCloudCache | undefined;
  if (
    existingCache &&
    (existingCache.device !== device ||
      existingCache.resourceGeneration !== resourceGeneration)
  ) {
    destroyWebGPUPointCloudResources(pointCloud);
  }

  const sharedLayouts = getWebGPUPointCloudSharedLayouts(
    device,
    resourceGeneration,
    getEffectsBindGroupLayout(device),
  );

  if (!pointCloud._webgpuCache) {
    pointCloud._webgpuCache = {
      context,
      device,
      resourceGeneration,
      sharedLayouts,
      rteHistory: createPointCloudRteHistory(),
      uniformScratch: new Float32Array(76),
      uniformBuffer: null,
      pipeline: null,
      shaderModule: null,
      bindGroup: null,
      quadVertexBuffer: null,
      instanceBuffer: null,
      instanceAllowsStorage: false,
      instanceCount: 0,
      command: null,
      initialized: false,
      translucent: false,
      lastRevision: -1,
      lodPipeline: null,
      lodProcessor: null,
      lodProcessorPromise: null,
      lodProcessorFailed: false,
      lodBindGroupLayout: null,
      lodStorageBindGroup: null,
      lodIndirectBuffer: null,
      lodPositionsX: null,
      lodPositionsY: null,
      lodPositionsZ: null,
      lodFrustumPlanes: new Float32Array(24),
      lodCameraPositionLocal: [0.0, 0.0, 0.0],
      lodModelLinear: new Float32Array(12),
      lodRtcCenter: new Cartesian3(),
      lodUploadedRevision: -1,
      lodCommand: null,
      lodActive: false,
      defaultEdlSource: null,
      lodEdlSource: null,
      // Velocity pipeline + prev-instance buffer (lazy).
      prevInstanceBuffer: null,
      instanceData: null,
      prevInstanceData: null,
      velocityPipelineEntry: null,
      velocityCommand: null,
      // LOD-path velocity (parallel SSBO + LOD velocity VS).
      lodPrevInstanceBuffer: null,
      lodVelocityPipelineEntry: null,
      lodVelocityCommand: null,
      lodVelocityBindGroup: null,
      lodVelocityStorageBGL: null,
      // Prev-buffer revision-skip.
      instanceDataRevision: 0,
      prevBufferRevision: undefined,
      lodPrevBufferRevision: undefined,
    } as PointCloudCache;
  }

  const cache = pointCloud._webgpuCache as PointCloudCache;
  throwUnreportedPointCloudPipelineError(cache);
  const translucent = isPointCloudTranslucent(pointCloud);
  const cull = pointCloud._cull !== false;
  // Point cloud draws into scene FB; use scenePipelineFormat.
  const canvasFormat: GPUTextureFormat =
    (
      context as unknown as {
        scenePipelineFormat?: GPUTextureFormat;
      }
    ).scenePipelineFormat ??
    (navigator.gpu.getPreferredCanvasFormat() as GPUTextureFormat);
  // Invalidate cached pipeline on scene format change.
  const sceneGen =
    (context as unknown as { _scenePipelineFormatGeneration?: number })
      ._scenePipelineFormatGeneration ?? 0;
  if (
    cache.initialized &&
    ((cache as unknown as { _pipelineFormatGeneration?: number })
      ._pipelineFormatGeneration !== sceneGen ||
      cache.translucent !== translucent)
  ) {
    cache.initialized = false;
    cache.pipelineEntry = null;
    cache.pipeline = null;
    // Velocity pipeline references the same shader module built against the
    // now-invalid format; force rebuild.
    cache.velocityPipelineEntry = null;
    // The cached draw commands hold a pointer to the OLD pipeline. After the
    // resolver re-runs against the new format the pipeline pointer changes; the
    // command must be re-built so its `pipeline` field points at the live
    // object. A command that survived a format change would be submitted with
    // the stale pipeline reference (WebGPU then rejects the draw because the
    // pipeline's color target format doesn't match the active attachment). Not
    // user-visible because HDR isn't toggled at runtime, but matches the
    // Ground{Primitive, Polyline} fix for the same class of bug.
    cache.command = null;
    cache.lodCommand = null;
    cache.lodPipeline = null;
    cache.lodPipelineEntry = null;
    // LOD velocity pipeline targets rg16float which is format-invariant, but we
    // rebuild it alongside the LOD color pipeline so the storageBGL and
    // bindings stay consistent across any future format-aware fields. Cheap
    // reset.
    cache.lodVelocityPipelineEntry = null;
    cache.lodVelocityBindGroup = null;
    cache.lodVelocityStorageBGL = null;
    (
      cache as unknown as { _pipelineFormatGeneration?: number }
    )._pipelineFormatGeneration = sceneGen;
  }

  if (!cache.initialized) {
    // Keep owner buffers across a pipeline-only rebuild (format or opacity
    // transition). The previous path reallocated both on every invalidation.
    if (!cache.uniformBuffer) {
      cache.uniformBuffer = device.createBuffer({
        size: 304,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }

    // Descriptor + central pipeline cache. Two PointCloud instances at the same
    // canvas format share one pipeline.
    const built = buildPipelineDescriptor(
      device,
      canvasFormat,
      (context as unknown as { _msaaSamples?: number })._msaaSamples ?? 1,
      translucent,
      cache.sharedLayouts,
    );
    cache.pipelineEntry = {
      descriptor: built.descriptor,
      pipeline: null,
      pending: false,
    };
    cache.shaderModule = built.shaderModule;
    cache.defaultBgl = built.bgl;

    cache.bindGroup = device.createBindGroup({
      layout: built.bgl,
      entries: [{ binding: 0, resource: { buffer: cache.uniformBuffer } }],
    });

    if (!cache.quadVertexBuffer) {
      cache.quadVertexBuffer = createQuadVB(device);
    }
    cache.translucent = translucent;
    (
      cache as unknown as { _pipelineFormatGeneration?: number }
    )._pipelineFormatGeneration = sceneGen;
    cache.initialized = true;
  }

  // Resolve the default pipeline through the central cache. On the first
  // frame this kicks off async creation and returns null; we skip the
  // default-path draw command so it can land next frame.
  if (!cache.pipeline && cache.pipelineEntry) {
    const resolved = tryResolvePointCloudPipeline(
      device,
      (
        context as unknown as {
          webgpuPipelineCache?: WebGPURenderPipelineCache | null;
        }
      ).webgpuPipelineCache ?? null,
      cache.pipelineEntry,
    );
    if (resolved) {
      cache.pipeline = resolved;
    }
  }

  // Decide whether GPU LOD can apply this frame. Opt-in flag + lazy
  // processor init + point count threshold are all checked. If any of
  // them says no we stay on the existing VB-instanced path.
  const optIn = pointCloud.enableGPULOD === true;
  const pointCount = pointCloud._pointsLength ?? 0;
  const lodSseDenominator = frameState.camera?.frustum?.sseDenominator;
  const perspectiveLodProjection =
    typeof lodSseDenominator === "number" &&
    Number.isFinite(lodSseDenominator) &&
    lodSseDenominator > 0.0;
  // Apply the threshold before touching the context template, forking an owner
  // stream, upgrading the instance buffer, or allocating world-position SOAs.
  // Alpha blending requires back-to-front ordering. Atomic compaction is
  // nondeterministic and the deterministic scan preserves source order, not
  // depth order, so translucent clouds must retain the full renderer until a
  // sorted/OIT LOD path exists.
  const lodEligible =
    optIn &&
    cull &&
    !translucent &&
    perspectiveLodProjection &&
    pointCount >= POINT_COUNT_LOD_THRESHOLD;
  // `context.pointCloudLOD` is typed as `object | null` on the
  // backend-agnostic `CesiumGraphicsContext` surface — cast to the real
  // processor interface at the boundary. Doing the cast here once
  // avoids scattering `as unknown as …` through the hot path below.
  const lodTemplate = lodEligible
    ? ((context.pointCloudLOD as WebGPUPointCloudLODProcessorInstance | null) ??
      null)
    : null;
  const lodProcessor = lodEligible
    ? ensurePointCloudLodOwnerStream(pointCloud, cache, lodTemplate)
    : null;
  const lodPossible = lodEligible && lodProcessor !== null;

  // Rebuild instance data when point data changes. When LOD might be
  // active we need STORAGE usage on the buffer AND the SOA world-space
  // arrays for the LOD processor. A false -> true toggle explicitly upgrades
  // the immutable buffer to STORAGE usage even when point count is unchanged.
  const modelMatrix = pointCloud.modelMatrix ?? Matrix4.IDENTITY;
  const boundingVolume = updatePointCloudBoundingVolume(
    pointCloud,
    modelMatrix,
  );
  const revision = pointCount;
  const needsStorageUpgrade = lodEligible && !cache.instanceAllowsStorage;
  if (
    revision !== cache.lastRevision ||
    !cache.instanceBuffer ||
    needsStorageUpgrade
  ) {
    if (cache.instanceBuffer) {
      cache.instanceBuffer.destroy();
    }
    const result = buildInstanceBuffer(device, pointCloud, lodEligible);
    cache.instanceBuffer = result.buffer;
    cache.instanceAllowsStorage = lodEligible;
    cache.instanceCount = result.count;
    cache.lastRevision = revision;
    cache.lodPositionsX = result.localX;
    cache.lodPositionsY = result.localY;
    cache.lodPositionsZ = result.localZ;
    cache.lodRtcCenter.x = result.rtcX;
    cache.lodRtcCenter.y = result.rtcY;
    cache.lodRtcCenter.z = result.rtcZ;
    // Track THIS frame's instance data. The velocity helper promotes this to
    // `prevInstanceData` AFTER its dispatch so next frame's prev tracks the
    // previous frame's data (the PointPrimitive velocity pattern). Do NOT
    // clobber `prevInstanceData` here on revision change — that would force
    // velocity=0 every revision and miss per-frame animation deltas. The
    // size-mismatch case (point count changed across revision) is handled by
    // the byteLength check in attachPointCloudVelocityCommand: when prev is
    // shorter/longer than curr, the GPU self-copy fallback fires and emits
    // velocity=0 for the discontinuity (correct — no continuous index
    // correspondence between OLD and NEW points).
    cache.instanceData = result.instanceData;
    // The single content-write site for `instanceBuffer`. Bump the
    // monotonic data revision so the velocity prev buffers re-seed exactly
    // once for this content (T-3: grep confirms `instanceBuffer` is written
    // ONLY here — the LOD path uploads positions to the LOD processor, never
    // to `instanceBuffer`, so no second bump site exists).
    cache.instanceDataRevision++;
    cache.command = null;
    cache.lodCommand = null;
    cache.lodStorageBindGroup = null;
    cache.lodUploadedRevision = -1;
    // Velocity bind group references the (now-destroyed) instance buffer; force
    // rebuild on the next frame's velocity attach. lodPrevInstanceBuffer also
    // references stale data; the size-allocation check inside the LOD velocity
    // helper resizes it (the byteLength comparison in the prev-upload step then
    // emits velocity = 0 for the seed/revision-change frame).
    cache.lodVelocityBindGroup = null;
  }

  if (cache.instanceCount === 0) {
    return;
  }

  // Per-frame uniforms
  const logActive = isWebGPULogDepthActive(context, frameState);
  if (frameState.taaEnabled !== true) {
    // Keep the most recent off-frame as the seed for a later re-enable; never
    // calculate velocity across an arbitrarily long disabled interval.
    cache.rteHistory.valid = false;
  }
  updatePointCloudRteHistory(
    cache.rteHistory,
    frameState.frameNumber,
    frameState.camera ?? context.uniformState,
    context.uniformState.view,
    context.uniformState.projection,
    context.uniformState.cameraPosition,
    modelMatrix,
  );
  // WebGL attenuation parity. Mirrors PointCloud.js
  // u_pointSizeAndTimeAndGeometricErrorAndDepthMultiplier.zw: numerator =
  // geometricError * geometricErrorScale * (drawingBufferHeight /
  // frustum.sseDenominator). Ortho/2D frustums have no sseDenominator — WebGL
  // uses depthMultiplier = +Infinity there, i.e. the clamp always lands on
  // maximumAttenuation; we pass 0 (disabled) so the shaders use the baked max
  // size, which is the same result. A constant style pointSize overrides
  // attenuation entirely on WebGL (hasPointSizeStyle wins in the derived VS) —
  // keep the clamp off then.
  let attenuationScale = 0.0;
  if (
    pointCloud.attenuation === true &&
    pointCloud._webgpuStylePointSizeActive !== true
  ) {
    const frustum = (
      frameState as {
        camera?: { frustum?: { sseDenominator?: number } };
      }
    ).camera?.frustum;
    const sse = frustum?.sseDenominator;
    if (typeof sse === "number" && Number.isFinite(sse) && sse > 0) {
      const geometricError =
        (pointCloud.geometricError ?? 0) *
        (pointCloud.geometricErrorScale ?? 1);
      attenuationScale = geometricError * (context.drawingBufferHeight / sse);
    }
  }
  const uniforms = packUniforms(
    context.uniformState,
    cache.rteHistory,
    modelMatrix,
    logActive,
    context.drawingBufferWidth,
    context.drawingBufferHeight,
    attenuationScale,
    pointCloud._webgpuPointSize ?? 3.0,
    pointCloud._highlightColor ?? {
      red: 1.0,
      green: 1.0,
      blue: 1.0,
      alpha: 1.0,
    },
    cache.uniformScratch,
  );
  device.queue.writeBuffer(cache.uniformBuffer!, 0, gpuData(uniforms));

  // ── Fast path: opt-in + above threshold + processor ready ──
  if (
    lodPossible &&
    lodProcessor!.isReady &&
    cache.lodPositionsX &&
    cache.lodPositionsY &&
    cache.lodPositionsZ
  ) {
    const enqueuedLod = _runGPULODPath(
      device,
      context,
      frameState,
      commandList,
      cache,
      lodProcessor!,
      pointCloud,
      modelMatrix,
      canvasFormat,
      boundingVolume,
    );
    if (enqueuedLod) {
      return;
    }
  }

  // ── Default path (current behaviour, untouched) ──
  // Skip the draw if the pipeline is still materializing in the central cache.
  // It'll be ready by next frame.
  if (!cache.pipeline) {
    return;
  }
  // Per-frame effects BG refresh. Shared helper caches per-frame and returns
  // the placeholder when none of (shadow, csm, atmosphereLut) is active.
  const effectsBG =
    getOrCreateSharedAdvancedEffectsBG(frameState) ??
    getPlaceholderEffects(device).bindGroup;
  if (!cache.command) {
    cache.command = new WebGPUDrawCommand({
      pipeline: cache.pipeline,
      bindGroups: [cache.bindGroup, effectsBG],
      vertexBuffers: [cache.quadVertexBuffer, cache.instanceBuffer],
      vertexCount: 6,
      instanceCount: cache.instanceCount,
      pass: translucent
        ? Pass.TRANSLUCENT
        : (pointCloud._opaquePass ?? Pass.OPAQUE),
      boundingVolume,
      cull,
    });
  } else {
    const bindGroups = (cache.command as { bindGroups?: GPUBindGroup[] })
      .bindGroups;
    if (bindGroups) {
      bindGroups[0] = cache.bindGroup!;
      bindGroups[1] = effectsBG;
    }
    cache.command.boundingVolume = boundingVolume;
    cache.command.cull = cull;
  }

  // Maintain a one-frame-lagged mirror of the instance buffer so the velocity
  // VS can read (current, previous) position pairs. Only allocates the GPU
  // buffer when TAA is enabled this frame (or has ever been since boot — we
  // keep the buffer once allocated so toggling TAA off→on doesn't lose a frame
  // of history).
  attachPointCloudVelocityCommand(
    device,
    context,
    frameState,
    cache,
    canvasFormat,
  );

  // Tag the color command with the raw GPU resources the Eye-Dome-Lighting
  // feature renderer needs to re-draw these points into its off-screen depth
  // framebuffer. This is a plain reference assignment with no behavior change;
  // the EDL renderer only reads it when the user has turned
  // `pointCloudShading.eyeDomeLighting` on (default off), so the default draw
  // path is byte-identical whether or not this tag is present.
  const defaultEdlSource = cache.defaultEdlSource ?? {
    uniformBuffer: null,
    quadVertexBuffer: null,
    instanceBuffer: null,
    instanceCount: 0,
  };
  defaultEdlSource.uniformBuffer = cache.uniformBuffer;
  defaultEdlSource.device = device;
  defaultEdlSource.resourceGeneration = resourceGeneration;
  defaultEdlSource.quadVertexBuffer = cache.quadVertexBuffer;
  defaultEdlSource.instanceBuffer = cache.instanceBuffer;
  defaultEdlSource.instanceCount = cache.instanceCount;
  defaultEdlSource.effectsBindGroup = effectsBG;
  defaultEdlSource.effectsBindGroupLayout =
    cache.sharedLayouts.effectsBindGroupLayout;
  cache.defaultEdlSource = defaultEdlSource;
  (cache.command as { _edlSource?: PointCloudEDLSource })._edlSource =
    defaultEdlSource;
  // Re-enable the cached command every frame. The EDL renderer disables it
  // (sets `.enabled = false`) when it hijacks the draw into its off-screen
  // FBO; without this reset a point cloud would stay invisible after EDL is
  // toggled back off (the command object is reused across frames).
  (cache.command as { enabled?: boolean }).enabled = true;

  commandList.push(cache.command);
}

function destroyWebGPUPointCloudResources(pointCloud: PointCloudLike): void {
  const cache = pointCloud._webgpuCache as PointCloudCache | undefined;
  if (!cache) {
    return;
  }
  // Detach an in-flight fork before clearing the owner cache; its completion
  // handler observes the mismatch and destroys the late stream immediately.
  cache.lodProcessorPromise = null;
  cache.lodProcessor?.destroy();
  cache.lodProcessor = null;
  cache.uniformBuffer?.destroy();
  cache.quadVertexBuffer?.destroy();
  cache.instanceBuffer?.destroy();
  cache.prevInstanceBuffer?.destroy();
  cache.lodPrevInstanceBuffer?.destroy();
  cache.lodIndirectBuffer?.destroy();
  // Pipelines / bind groups / layouts are GC'd when references drop. The
  // context template remains shared; only this owner's mutable LOD stream was
  // destroyed above.
  pointCloud._webgpuCache = undefined;
}

/** True only after this owner's current-generation resources can emit a draw. */
function isWebGPUPointCloudReady(pointCloud: PointCloudLike): boolean {
  const cache = pointCloud._webgpuCache as PointCloudCache | undefined;
  const currentGeneration = cache
    ? ((cache.context as unknown as { resourceGeneration?: number })
        .resourceGeneration ?? 0)
    : -1;
  if (
    !cache ||
    cache.context.device !== cache.device ||
    cache.resourceGeneration !== currentGeneration ||
    !cache.initialized ||
    !cache.uniformBuffer ||
    !cache.bindGroup ||
    !cache.quadVertexBuffer ||
    !cache.instanceBuffer ||
    !cache.pipeline
  ) {
    return false;
  }
  return (
    cache.instanceCount === 0 ||
    cache.command !== null ||
    cache.lodCommand !== null
  );
}

export {
  updateWebGPUPointCloud,
  isWebGPUPointCloudReady,
  destroyWebGPUPointCloudResources,
};
export default {
  updateWebGPUPointCloud,
  isWebGPUPointCloudReady,
  destroyWebGPUPointCloudResources,
};
