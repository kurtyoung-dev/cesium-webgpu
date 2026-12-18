/**
 * WebGPU Point Cloud Renderer
 *
 * Renders point cloud data (LiDAR, photogrammetry) using instanced quads.
 * Supports per-point color, position splitting for RTE precision,
 * size attenuation, and optional normal-based lighting.
 *
 * @module WebGPUPointCloudRenderer
 */

import { Cartesian3, Matrix4 } from "@cesium/core";
import Pass from "../Pass.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { gpuData } from "./webgpuTypeHelpers.js";
import type { WebGPUPointCloudLODProcessorInstance } from "./WebGPUPointCloudLODProcessor.js";
import {
  createEffectsBindGroup,
  getEffectsBindGroupLayout,
  getPlaceholderEffects,
} from "./WebGPUEffectsBindGroup.js";
import { getOrCreateSharedAdvancedEffectsBG } from "./WebGPUPrimitiveCommands.js";
import {
  deferResourceDestroy,
  type DeferredDestroyEntry,
} from "./WebGPUDeferredResourceDestroy.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import { getAvailableFrameCommandEncoder } from "./WebGPUFrameCommandEncoder.js";
import { WebGPUPointCloudSplatDispatcher } from "./WebGPUPointCloudSplatDispatcher.js";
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
import {
  destroyPointCloudPickAndStyleResources,
  ensurePointCloudPickCommand,
  syncPointCloudAuxBuffer,
} from "./WebGPUPointCloudPickAndStyle.js";
export type { PointCloudEDLSource };

const _cpScratchM = new Matrix4();
const _cpScratchInvT = new Matrix4();

function resolvePointCloudEffectsBG(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  pointCloud: PointCloudLike,
): GPUBindGroup {
  const cp = pointCloud.clippingPlanes as
    | {
        enabled?: boolean;
        length?: number;
        unionClippingRegions?: boolean;
        edgeWidth?: number;
        edgeColor?: {
          red?: number;
          green?: number;
          blue?: number;
          alpha?: number;
        };
        modelMatrix?: Matrix4;
        get(i: number): {
          normal: { x: number; y: number; z: number };
          distance: number;
        };
      }
    | undefined;
  if (!cp || !cp.enabled || !cp.length) {
    return (
      getOrCreateSharedAdvancedEffectsBG(frameState) ??
      getPlaceholderEffects(device).bindGroup
    );
  }
  const ownerMat =
    (pointCloud.clippingPlanesOriginMatrix as Matrix4 | undefined) ??
    (pointCloud.modelMatrix as Matrix4 | undefined) ??
    Matrix4.IDENTITY;
  const colMat = cp.modelMatrix ?? Matrix4.IDENTITY;
  Matrix4.multiply(ownerMat, colMat, _cpScratchM);
  const invT = Matrix4.inverseTranspose(_cpScratchM, _cpScratchInvT);
  const planeCount = Math.min(cp.length, 8);
  const worldPlanes: Array<{
    normal: { x: number; y: number; z: number };
    distance: number;
  }> = [];
  for (let i = 0; i < planeCount; i++) {
    const p = cp.get(i);
    const nx =
      invT[0] * p.normal.x +
      invT[4] * p.normal.y +
      invT[8] * p.normal.z +
      invT[12] * p.distance;
    const ny =
      invT[1] * p.normal.x +
      invT[5] * p.normal.y +
      invT[9] * p.normal.z +
      invT[13] * p.distance;
    const nz =
      invT[2] * p.normal.x +
      invT[6] * p.normal.y +
      invT[10] * p.normal.z +
      invT[14] * p.distance;
    const nw =
      invT[3] * p.normal.x +
      invT[7] * p.normal.y +
      invT[11] * p.normal.z +
      invT[15] * p.distance;
    const len = Math.hypot(nx, ny, nz) || 1.0;
    worldPlanes.push({
      normal: { x: nx / len, y: ny / len, z: nz / len },
      distance: nw / len,
    });
  }
  const adapter = {
    length: planeCount,
    unionClippingRegions: Boolean(cp.unionClippingRegions),
    edgeWidth: cp.edgeWidth ?? 0.0,
    edgeColor: cp.edgeColor,
    get: (i: number) => worldPlanes[i],
  };
  const shadowState = frameState.shadowState;
  const receiveShadowMap =
    shadowState?.lightShadowsEnabled && shadowState?.lightShadowMaps?.[0]
      ? shadowState.lightShadowMaps[0]
      : undefined;
  const perfMgr = (
    context as unknown as {
      performanceManager?: {
        ensureAtmosphereLUTResources?: (dev: GPUDevice) => {
          transmittanceView?: GPUTextureView;
          inscatterView?: GPUTextureView;
        };
      };
    }
  ).performanceManager;
  const lutRes = perfMgr?.ensureAtmosphereLUTResources?.(device);
  const fx = createEffectsBindGroup(device, frameState, {
    owner: pointCloud,
    shadowMap: receiveShadowMap,
    clippingPlanes: adapter,
    cameraInPlaneSpace:
      frameState.camera?.positionWC ?? context.uniformState?.cameraPosition,
    atmosphereLutTransmittanceView: lutRes?.transmittanceView,
    atmosphereLutInscatterView: lutRes?.inscatterView,
  });
  return fx.bindGroup;
}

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
      uniformScratch: new Float32Array(96),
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
  const countForAux = pointCloud._pointsLength ?? 0;
  if (countForAux > 0) {
    cache.instanceCount = countForAux;
    syncPointCloudAuxBuffer(
      device,
      context,
      cache,
      pointCloud,
      frameState.pixelRatio ?? 1.0,
    );
  }
  const hasAuxAttrs = cache.hasAuxAttrs === true;
  const translucent = isPointCloudTranslucent(
    pointCloud,
    cache.styleTranslucent === true,
  );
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
      cache.translucent !== translucent ||
      Boolean((cache as { _pipelineAuxAttrs?: boolean })._pipelineAuxAttrs) !==
        hasAuxAttrs)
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
        size: 384,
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
      hasAuxAttrs,
    );
    cache.pipelineEntry = {
      descriptor: built.descriptor,
      pipeline: null,
      pending: false,
    };
    cache.shaderModule = built.shaderModule;
    cache.shaderCode = built.shaderCode;
    cache.defaultBgl = built.bgl;
    (cache as { _pipelineAuxAttrs?: boolean })._pipelineAuxAttrs = hasAuxAttrs;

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
    deferResourceDestroy(
      device,
      cache.instanceBuffer,
      (
        context as unknown as {
          _pendingTextureDestroys?: DeferredDestroyEntry[];
        }
      )._pendingTextureDestroys,
    );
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
    syncPointCloudAuxBuffer(
      device,
      context,
      cache,
      pointCloud,
      frameState.pixelRatio ?? 1.0,
    );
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
    // Normal shading needs the cloud's own normals: a style alone zero-fills
    // the normal lanes, and those points draw unshaded, as on WebGL.
    (pointCloud as { _webgpuNormalShading?: boolean })._webgpuNormalShading ===
      true && cache.hasNormals === true,
  );
  device.queue.writeBuffer(cache.uniformBuffer!, 0, gpuData(uniforms));

  if (
    pointCloud.enableAtomicSplatting === true &&
    cache.instanceData &&
    typeof device.createComputePipeline === "function"
  ) {
    if (!cache.atomicSplatDispatcher) {
      const ctxCache =
        (
          context as unknown as {
            webgpuComputePipelineCache?:
              | import("./WebGPUComputePipelineCache.js").WebGPUComputePipelineCache
              | null;
          }
        ).webgpuComputePipelineCache ?? null;
      cache.atomicSplatDispatcher = new WebGPUPointCloudSplatDispatcher(
        device,
        {
          computePipelineCache: ctxCache,
        },
      );
    }
    const hl = pointCloud._highlightColor ?? {
      red: 1.0,
      green: 1.0,
      blue: 1.0,
      alpha: 1.0,
    };
    const hlKey = `${hl.red},${hl.green},${hl.blue},${hl.alpha}`;
    if (
      cache.atomicSplatRevision !== cache.instanceDataRevision ||
      cache.atomicSplatHighlightKey !== hlKey
    ) {
      const n = cache.instanceCount;
      const src = cache.instanceData;
      const posH = new Float32Array(n * 3);
      const posL = new Float32Array(n * 3);
      const cols = new Uint32Array(n);
      for (let i = 0; i < n; i++) {
        const sOff = i * 10;
        const pOff = i * 3;
        posH[pOff] = src[sOff];
        posH[pOff + 1] = src[sOff + 1];
        posH[pOff + 2] = src[sOff + 2];
        posL[pOff] = src[sOff + 3];
        posL[pOff + 1] = src[sOff + 4];
        posL[pOff + 2] = src[sOff + 5];
        const r =
          Math.min(
            255,
            Math.max(0, Math.round(src[sOff + 6] * hl.red * 255)),
          ) >>> 0;
        const g =
          Math.min(
            255,
            Math.max(0, Math.round(src[sOff + 7] * hl.green * 255)),
          ) >>> 0;
        const b =
          Math.min(
            255,
            Math.max(0, Math.round(src[sOff + 8] * hl.blue * 255)),
          ) >>> 0;
        const a =
          Math.min(
            255,
            Math.max(0, Math.round(src[sOff + 9] * hl.alpha * 255)),
          ) >>> 0;
        cols[i] = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      }
      cache.atomicSplatPosHigh = posH;
      cache.atomicSplatPosLow = posL;
      cache.atomicSplatPackedColors = cols;
      cache.atomicSplatRevision = cache.instanceDataRevision;
      cache.atomicSplatHighlightKey = hlKey;
    }
    const frameEncoder = getAvailableFrameCommandEncoder(context);
    const splatEncoder =
      frameEncoder ??
      device.createCommandEncoder({ label: "PointCloud_AtomicSplat" });
    const nearP = uniforms[60] > 0 ? uniforms[60] : 0.1;
    const farP = uniforms[61] > nearP ? uniforms[61] : 1e8;
    const logFactor = uniforms[62] > 0 ? uniforms[62] : 0.0;
    const splatOut = cache.atomicSplatDispatcher.dispatch(splatEncoder, {
      positionsHigh: cache.atomicSplatPosHigh!,
      positionsLow: cache.atomicSplatPosLow!,
      packedColors: cache.atomicSplatPackedColors!,
      pointCount: cache.instanceCount,
      width: Math.max(1, context.drawingBufferWidth || 1),
      height: Math.max(1, context.drawingBufferHeight || 1),
      mvpRelativeToEye: uniforms.subarray(0, 16),
      encodedCameraHigh: {
        x: uniforms[16],
        y: uniforms[17],
        z: uniforms[18],
      },
      encodedCameraLow: {
        x: uniforms[20],
        y: uniforms[21],
        z: uniforms[22],
      },
      nearPlane: nearP,
      farPlane: farP,
      logDepthFactor: logFactor,
      logDepthActive: logActive,
    });
    if (!frameEncoder) {
      device.queue.submit([splatEncoder.finish()]);
    }
    if (splatOut) {
      cache.atomicSplatOutput = splatOut;
      cache.atomicSplatDispatches = (cache.atomicSplatDispatches ?? 0) + 1;
      const compositeCmd = cache.atomicSplatDispatcher.buildCompositeCommand(
        splatOut,
        {
          colorFormat: canvasFormat,
          depthFormat: context.depthFormat,
          msaaSamples: context._msaaSamples ?? 1,
          pass: translucent
            ? Pass.TRANSLUCENT
            : (pointCloud._opaquePass ?? Pass.OPAQUE),
          translucent,
          boundingVolume,
          cull,
        },
      );
      if (compositeCmd) {
        cache.atomicSplatCompositeCommand = compositeCmd;
        commandList.push(compositeCmd);
        return;
      }
    }
  }

  const effectsBG = resolvePointCloudEffectsBG(
    device,
    context,
    frameState,
    pointCloud,
  );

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
      effectsBG,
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
  const activeVertexBuffers: GPUBuffer[] =
    cache.hasAuxAttrs && cache.auxInstanceBuffer
      ? [
          cache.quadVertexBuffer!,
          cache.instanceBuffer!,
          cache.auxInstanceBuffer,
        ]
      : [cache.quadVertexBuffer!, cache.instanceBuffer!];
  if (!cache.command) {
    cache.command = new WebGPUDrawCommand({
      pipeline: cache.pipeline,
      bindGroups: [cache.bindGroup, effectsBG],
      vertexBuffers: activeVertexBuffers,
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
    cache.command.vertexBuffers = activeVertexBuffers;
    cache.command.boundingVolume = boundingVolume;
    cache.command.cull = cull;
  }
  if (translucent && cache.shaderCode) {
    (cache.command as { _shaderCode?: string })._shaderCode = cache.shaderCode;
  }
  ensurePointCloudPickCommand(
    device,
    context,
    cache,
    pointCloud,
    boundingVolume,
    cull,
    effectsBG,
  );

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
  // the EDL renderer only reads it when `pointCloudShading.attenuation` and
  // `pointCloudShading.eyeDomeLighting` are both on (attenuation defaults to
  // off), so the default draw path is the same whether or not this tag is
  // present.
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
  defaultEdlSource.auxInstanceBuffer =
    cache.hasAuxAttrs && cache.auxInstanceBuffer
      ? cache.auxInstanceBuffer
      : null;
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
  cache.atomicSplatDispatcher?.destroy();
  cache.atomicSplatDispatcher = null;
  cache.atomicSplatOutput = null;
  cache.atomicSplatCompositeCommand = null;
  destroyPointCloudPickAndStyleResources(cache);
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
    cache.lodCommand !== null ||
    Boolean(cache.atomicSplatCompositeCommand)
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
