/// <reference types="@webgpu/types" />
import { isCommandOrderingGPUEncodable } from "../../Renderer/CommandOrdering.js";
import HiZPyramidSource from "../../Shaders/WebGPU/Compute/HiZPyramid.js";
import HiZPyramidFromDepthSource from "../../Shaders/WebGPU/Compute/HiZPyramidFromDepth.js";
import OcclusionTestSource from "../../Shaders/WebGPU/Compute/OcclusionTest.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import { shouldRebuildForDevice } from "./WebGPUDeviceInvalidationBus.js";
import { WebGPUHiZOcclusionDispatcher } from "./WebGPUHiZOcclusionDispatcher.js";
import {
  WebGPUTwoPhaseOcclusionDispatcher,
  type TwoPhaseCompactionOutput,
  type TwoPhaseOcclusionStats,
} from "./WebGPUTwoPhaseOcclusionDispatcher.js";
import { prepareBatchIndirectRunsAndSpheres } from "./WebGPUSceneRendererCommandBatch.js";
import type { GpuSortDebugCapture } from "./WebGPUSceneRendererHiZAndGpuSort.js";
import { isWebGPULogDepthActive } from "./WebGPULogDepth.js";
import type { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";
import {
  packBoundingSpheresRTE,
  packFrustumPlanesRTE,
  type RTEPoint3Like,
} from "./WebGPUGPUCuller.js";

export interface TwoPhaseIndirectRunRecord {
  firstIndex: number;
  runLen: number;
  headPipeline: GPURenderPipeline;
  headBindGroups?: ReadonlyArray<GPUBindGroup>;
  headDynamicOffsets?: ReadonlyArray<Iterable<number> | undefined>;
  headVertexBuffers?: ReadonlyArray<{ buffer: GPUBuffer }>;
  headIndexBuffer: { buffer: GPUBuffer };
  headIndexFormat: GPUIndexFormat;
}

function replayIndirectRunsWithBuffer(
  renderPass: GPURenderPassEncoder,
  runs: ReadonlyArray<TwoPhaseIndirectRunRecord>,
  indirectBuffer: GPUBuffer,
  strideInBytes: number,
): void {
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    renderPass.setPipeline(run.headPipeline);
    if (run.headBindGroups) {
      for (let g = 0; g < run.headBindGroups.length; g++) {
        const offsets = run.headDynamicOffsets?.[g];
        if (offsets !== undefined) {
          renderPass.setBindGroup(g, run.headBindGroups[g], offsets);
        } else {
          renderPass.setBindGroup(g, run.headBindGroups[g]);
        }
      }
    }
    if (run.headVertexBuffers) {
      for (let v = 0; v < run.headVertexBuffers.length; v++) {
        const vb = run.headVertexBuffers[v] as
          { buffer?: GPUBuffer } | GPUBuffer;
        renderPass.setVertexBuffer(
          v,
          (vb as { buffer?: GPUBuffer }).buffer ?? (vb as GPUBuffer),
        );
      }
    }
    renderPass.setIndexBuffer(run.headIndexBuffer.buffer, run.headIndexFormat);
    for (let d = 0; d < run.runLen; d++) {
      renderPass.drawIndexedIndirect(
        indirectBuffer,
        (run.firstIndex + d) * strideInBytes,
      );
    }
  }
}

export function destroySceneRendererResources(host: WebGPUSceneRenderer): void {
  if (host._sceneFramebuffer) {
    host._sceneFramebuffer.destroy();
    host._sceneFramebuffer = null;
  }
  if (host._edgeFramebuffer) {
    host._edgeFramebuffer.destroy();
    host._edgeFramebuffer = null;
  }
  if (host._translucentTileClassification) {
    host._translucentTileClassification.destroy();
    host._translucentTileClassification = null;
  }
  if (host._oit) {
    host._oit.destroy();
    host._oit = null;
  }
  if (host._globeDepth) {
    host._globeDepth.destroy();
    host._globeDepth = null;
  }
  if (host._depthPlane) {
    host._depthPlane.destroy();
    host._depthPlane = null;
  }
  if (host._postProcess) {
    host._postProcess.destroy();
    host._postProcess = null;
  }
  if (host._boundingVolumeDebugPass) {
    host._boundingVolumeDebugPass.destroy();
    host._boundingVolumeDebugPass = null;
  }
  if (host._twoPhaseOcclusionDispatcher) {
    host._twoPhaseOcclusionDispatcher.destroy();
    host._twoPhaseOcclusionDispatcher = null;
  }
  destroyTwoPhaseTileHiZDispatcher(host);
  if (host._twoPhaseFallbackIndirectBuffer) {
    host._twoPhaseFallbackIndirectBuffer.destroy();
    host._twoPhaseFallbackIndirectBuffer = null;
  }
  host._twoPhaseOcclusionInitPending = false;
  host._twoPhaseLastPhase1 = null;
  host._twoPhaseLastPhase2 = null;
  clearActiveGpuFilteredIndirectBuffer(host._lastContext);
  host._lastContext = null;
  // Release the context's invalidation subscriber so it does not outlive this
  // renderer and retain a dead closure
  // captured on the context's listener set.
  if (host._deviceInvalidationUnsub) {
    host._deviceInvalidationUnsub();
    host._deviceInvalidationUnsub = null;
  }
  host._isDestroyed = true;
}

export function gpuCullSceneCommands(
  host: WebGPUSceneRenderer,
  commands: CesiumAnyDrawCommand[],
  context: WebGPUContext,
  cullingVolume: {
    planes: Array<{ x: number; y: number; z: number; w: number }>;
  },
  effectiveCount?: number,
): CesiumAnyDrawCommand[] {
  const count =
    typeof effectiveCount === "number"
      ? effectiveCount
      : (commands?.length ?? 0);
  // The caller enforces activation hysteresis. This method still guards
  // against zero or negative counts and
  // missing inputs but the threshold check itself moved upstream.
  if (!commands || count <= 0) {
    return commands;
  }

  // Use a per-frustum culler instance so multiple frustums in the same frame
  // don't clobber each other's staging buffers. Frustum 0 reuses
  // the legacy `gpuCuller` (no extra VRAM for single-frustum
  // scenes); frustums 1..N use lazy-allocated instances.
  const fIdx = host._currentFrustumIndex;
  const culler = context.getGPUCullerForOpaqueFrustum(fIdx);
  if (!culler || !culler.initialized) {
    return commands;
  }

  const camPos =
    context.uniformState?.cameraPosition ??
    (host._scene as { camera?: { positionWC?: RTEPoint3Like } } | undefined)
      ?.camera?.positionWC;
  if (!uploadCullInputs(culler, commands, cullingVolume, count, camPos)) {
    return commands;
  }

  const encoder = context._currentCommandEncoder;
  if (!encoder) {
    return commands;
  }

  // Skip redispatch and readback while this frustum's prior readback is
  // mapping. `prepareReadback` copies into the
  // readback staging buffer; doing that while a prior `readResults`
  // mapAsync is still pending raises "[Buffer] used in submit while
  // mapped" and invalidates the entire command buffer (dense-scene black
  // screen). The filter below falls through to the prior frame's cached
  // results — 1-frame-staler visibility is imperceptible at the densities
  // this gate activates. Mirrors the HiZ `_hiZReadbackInFlight` guard.
  if (!host._gpuCullReadbackInFlight.has(fIdx)) {
    culler.dispatch(encoder, count, 0 /* CullMode.VISIBILITY */);
    host._gpuCullDispatchCount++;

    // Results become available next frame and are keyed per frustum so each
    // frustum's filter consumes its own
    // readback instead of racing the others.
    culler.prepareReadback(encoder, count);
    host._gpuCullReadbackInFlight.add(fIdx);
    culler
      .readResults(count)
      .then((results: GPUCullResults) => {
        host._lastCullResultsByFrustum.set(fIdx, results);
        host._gpuCullReadbackInFlight.delete(fIdx);
      })
      .catch(() => {
        host._gpuCullReadbackInFlight.delete(fIdx);
      });
  }

  // Use previous frame's results if available. Output array is
  // pooled because the call site reads `filtered.length`
  // synchronously inside `executeBatch`, never retains the ref.
  const prev = host._lastCullResultsByFrustum.get(fIdx);
  if (prev && prev.visibilityFlags && prev.objectCount === count) {
    const filtered = host._gpuCullFilterPool;
    filtered.length = 0;
    const flags = prev.visibilityFlags;
    for (let i = 0; i < count; i++) {
      if (flags[i] === 1) {
        filtered.push(commands[i]);
      }
    }
    // Accumulate across frustums in the same frame. Reset is unconditional at
    // the top of `_executeOpaquePass` (frustum 0 entry) so this
    // path no longer needs to gate on a frustum-tick check.
    host._gpuCullLastInput += count;
    host._gpuCullLastFiltered += filtered.length;
    return filtered;
  }

  return commands;
}

interface TranslucentCullFrustumState {
  resultsByFrustum: Map<number, GPUCullResults>;
  readbackInFlight: Set<number>;
}

const _translucentCullState = new WeakMap<
  WebGPUSceneRenderer,
  TranslucentCullFrustumState
>();

function getTranslucentCullState(
  host: WebGPUSceneRenderer,
): TranslucentCullFrustumState {
  let state = _translucentCullState.get(host);
  if (!state) {
    state = {
      resultsByFrustum: new Map(),
      readbackInFlight: new Set(),
    };
    _translucentCullState.set(host, state);
  }
  return state;
}

const _cullSphereScratch = new WeakMap<object, Float32Array>();
const _cullPlaneScratch = new Float32Array(24);

function uploadCullInputs(
  culler: {
    uploadBoundingSpheres(data: Float32Array): void;
    uploadFrustumPlanes(data: Float32Array): void;
  },
  commands: CesiumAnyDrawCommand[],
  cullingVolume: {
    planes: Array<{ x: number; y: number; z: number; w: number }>;
  },
  count: number,
  cameraWC?: RTEPoint3Like | null,
): boolean {
  if (!cullingVolume?.planes) {
    return false;
  }
  const existingScratch = _cullSphereScratch.get(culler);
  const packed = packBoundingSpheresRTE(
    commands,
    count,
    cameraWC,
    existingScratch,
  );
  if (packed.buffer !== existingScratch) {
    _cullSphereScratch.set(culler, packed.buffer);
  }
  if (!packed.hasSpheres) {
    return false;
  }
  const sphereView =
    packed.buffer.length === count * 4
      ? packed.buffer
      : packed.buffer.subarray(0, count * 4);
  const planeData = packFrustumPlanesRTE(
    cullingVolume.planes,
    cameraWC,
    _cullPlaneScratch,
  );
  culler.uploadBoundingSpheres(sphereView);
  culler.uploadFrustumPlanes(planeData);
  return true;
}

export function gpuCullSceneCommandsForTranslucent(
  host: WebGPUSceneRenderer,
  commands: CesiumAnyDrawCommand[],
  context: WebGPUContext,
  cullingVolume: {
    planes: Array<{ x: number; y: number; z: number; w: number }>;
  },
  effectiveCount: number,
  frustumIndex: number = host._currentFrustumIndex ?? 0,
): CesiumAnyDrawCommand[] {
  if (!commands || effectiveCount <= 0) {
    return commands;
  }

  // Use a per-frustum translucent culler so multi-frustum translucent passes
  // never clobber each other's staging buffers in the same encoder.
  const culler =
    typeof context.getGPUCullerForTranslucentFrustum === "function"
      ? context.getGPUCullerForTranslucentFrustum(frustumIndex)
      : frustumIndex <= 0
        ? context.gpuCullerTranslucent
        : null;
  if (!culler || !culler.initialized) {
    return commands;
  }

  const count = effectiveCount;
  const camPos =
    context.uniformState?.cameraPosition ??
    (host._scene as { camera?: { positionWC?: RTEPoint3Like } } | undefined)
      ?.camera?.positionWC;
  if (!uploadCullInputs(culler, commands, cullingVolume, count, camPos)) {
    return commands;
  }

  const encoder = context._currentCommandEncoder;
  if (!encoder) {
    return commands;
  }

  const state = getTranslucentCullState(host);
  if (!state.readbackInFlight.has(frustumIndex)) {
    culler.dispatch(encoder, count, 0 /* CullMode.VISIBILITY */);
    host._gpuCullTranslucentDispatchCount++;
    culler.prepareReadback(encoder, count);
    state.readbackInFlight.add(frustumIndex);
    culler
      .readResults(count)
      .then((results: GPUCullResults) => {
        state.resultsByFrustum.set(frustumIndex, results);
        if (frustumIndex === 0) {
          host._lastCullResultsTranslucent = results;
        }
      })
      .catch(() => {})
      .finally(() => {
        state.readbackInFlight.delete(frustumIndex);
      });
  }

  const prev =
    state.resultsByFrustum.get(frustumIndex) ??
    (frustumIndex === 0 ? host._lastCullResultsTranslucent : undefined);
  if (prev && prev.visibilityFlags && prev.objectCount === count) {
    const filtered = host._gpuCullFilterPoolTranslucent;
    filtered.length = 0;
    const flags = prev.visibilityFlags;
    for (let i = 0; i < count; i++) {
      if (flags[i] === 1) {
        filtered.push(commands[i]);
      }
    }
    // Translucent statistics accumulate across frustums separately from
    // opaque statistics and reset at the frustum-zero opaque-pass entry.
    host._gpuCullLastTranslucentInput += count;
    host._gpuCullLastTranslucentFiltered += filtered.length;
    return filtered;
  }
  return commands;
}

export function filterSceneByHiZVisibility(
  host: WebGPUSceneRenderer,
  commands: CesiumAnyDrawCommand[],
  count: number,
): CesiumAnyDrawCommand[] {
  // The caller enforces the `_hiZActive` gate.
  if (count <= 0) {
    return commands;
  }
  const prev = host._lastHiZVisibility;
  if (!prev || prev.count !== count) {
    return commands;
  }
  // The pooled output has the same lifetime contract as
  // `gpuCullCommands`: caller consumes synchronously inside
  // `executeBatch`, doesn't retain the ref across frames.
  const flags = prev.flags;
  const filtered = host._hiZFilterPool;
  filtered.length = 0;
  for (let i = 0; i < count; i++) {
    // Preserve explicitly non-occludable commands such as celestial bodies.
    // Keep them in the producer arrays so result count and
    // index identity do not drift; only override the consumer decision.
    if (commands[i].occlude === false || flags[i] === 1) {
      filtered.push(commands[i]);
    }
  }
  // Accumulate across frustums and reset at the frustum-zero opaque-pass
  // entry. Statistics reflect what the test would drop even when consumption is off,
  // so CesiumDebug.highDensityCull surfaces the (currently inert) hit ratio.
  host._hiZLastInput += count;
  host._hiZLastFiltered += filtered.length;
  // Do not drop commands by default until each result identifies its producing
  // frustum, frame, and command generation. The toggle
  // remains for A/B regression probes (`CesiumDebug.hiZConsume`).
  if (!host._hiZConsumeEnabled) {
    return commands;
  }
  host._hiZConsumedThisFrame = true;
  return filtered;
}

/**
 * Consumes the GPU-produced front-to-back sort order. Applies the previous
 * frame's bitonic-sort permutation to the raw opaque command
 * list, producing a reordered array that is a strict permutation of
 * the same commands (nothing added or dropped).
 *
 * The readback `indices` hold SOA slots and `compactedToOriginal` maps each
 * back to its original command index. Canonical-distance dispatches are
 * all-or-nothing, making this map identity and `skipped` empty, but the
 * tagged reconstruction remains defensive against old or in-flight
 * results. The permutation therefore indexes the ORIGINAL `commands` array.
 *
 * Only applied when this frame's opaque count matches the count the
 * dispatch saw (1-frame-latency staleness guard, same contract as
 * HiZ/gpuCull) and only when the reconstruction yields the full set —
 * any corruption (bad readback, count drift) falls back to the input
 * order, so the result is never wrong, only occasionally un-optimized.
 * Reordering opaque commands is output-invariant (depth test resolves
 * overlap), so a stale-but-valid order is harmless.
 */
export function applySceneSortedOrder(
  host: WebGPUSceneRenderer,
  commands: CesiumAnyDrawCommand[],
  count: number,
): CesiumAnyDrawCommand[] {
  if (count <= 0) {
    return commands;
  }
  if (host._gpuSortConsumeMode === "never") {
    // The off gate never reorders. Explicit "auto" and "always" fall through
    // and apply; this
    // method is only reached when the opaque-count gate is already active.
    return commands;
  }
  // The packed 64-bit GPU key has no lossless field for Cesium's legacy
  // sortKey. Even the explicit "always" debug mode must stay on the CPU
  // path for such lists; otherwise it would silently violate the canonical
  // sortLayer -> sortKey -> sortPriority precedence.
  for (let i = 0; i < count; i++) {
    if (!isCommandOrderingGPUEncodable(commands[i])) {
      host._sortConsumeSkipped++;
      return commands;
    }
  }
  const prev = host._lastSortedIndices;
  if (!prev || prev.originalCount !== count) {
    host._sortConsumeSkipped++;
    return commands;
  }
  const indices = prev.indices;
  const c2o = prev.compactedToOriginal;
  const validCount = prev.count;
  if (c2o.length !== validCount) {
    host._sortConsumeSkipped++;
    return commands;
  }
  const out = host._sortOrderPool;
  out.length = 0;
  for (let i = 0; i < validCount; i++) {
    const compactedIdx = indices[i];
    // Guard the bitonic sentinel padding (0xFFFFFFFF) + any OOB.
    if (compactedIdx >= validCount) {
      continue;
    }
    const origIdx = c2o[compactedIdx];
    if (origIdx < count) {
      out.push(commands[origIdx]);
    }
  }
  // Preserve any skipped entries carried by an older/in-flight protocol tag.
  const skipped = prev.skipped;
  for (let i = 0; i < skipped.length; i++) {
    const s = skipped[i];
    if (s < count) {
      out.push(commands[s]);
    }
  }
  // Only apply a clean full-set permutation; otherwise fall back.
  if (out.length !== count) {
    host._sortConsumeSkipped++;
    return commands;
  }
  host._sortConsumeApplied++;
  host._sortConsumeAppliedThisFrame = true;
  //>>includeStart('debug', pragmas.debug);
  if (host._gpuSortDebugCapture) {
    host._gpuSortDebugCapture.appliedOrderLength = out.length;
  }
  //>>includeEnd('debug');
  return out;
}

/**
 * Debug snapshot of the last GPU sort dispatch and readback, allowing probes
 * to verify that the GPU
 * order matches the CPU comparator. Returns null in production (the
 * capture is pragma-stripped) or before the first readback.
 */
export function getSceneGpuSortConsumeSnapshot(
  host: WebGPUSceneRenderer,
): GpuSortDebugCapture | null {
  return host._gpuSortDebugCapture;
}

export function ensureTwoPhaseOcclusionDispatcher(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
): WebGPUTwoPhaseOcclusionDispatcher | null {
  const device = context.device;
  if (!device) {
    return null;
  }
  if (
    host._twoPhaseOcclusionDispatcher &&
    host._twoPhaseOcclusionDispatcher.shouldRebuildForDevice?.(device)
  ) {
    host._twoPhaseOcclusionDispatcher.destroy();
    host._twoPhaseOcclusionDispatcher = null;
    host._twoPhaseOcclusionInitPending = false;
  }
  if (!host._twoPhaseOcclusionDispatcher) {
    host._twoPhaseOcclusionDispatcher = new WebGPUTwoPhaseOcclusionDispatcher(
      device,
      {
        computePipelineCache: context.webgpuComputePipelineCache ?? null,
      },
    );
  }
  const disp = host._twoPhaseOcclusionDispatcher;
  if (!disp.isInitialized && !host._twoPhaseOcclusionInitPending) {
    host._twoPhaseOcclusionInitPending = true;
    disp
      .initialize()
      .then(() => {
        host._twoPhaseOcclusionInitPending = false;
      })
      .catch(() => {
        host._twoPhaseOcclusionInitPending = false;
      });
  }
  return disp.isInitialized ? disp : null;
}

export function encodeTwoPhaseSceneOcclusion(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
  encoder: GPUCommandEncoder,
  depthTextureView: GPUTextureView,
  soa: {
    centerX: Float32Array;
    centerY: Float32Array;
    centerZ: Float32Array;
    radius: Float32Array;
    count: number;
  },
  occlusionParams: {
    viewProjection: ArrayLike<number>;
    screenWidth: number;
    screenHeight: number;
    nearPlane: number;
    farPlane: number;
    logDepthEnabled?: boolean;
    logDepthFactor?: number;
    projScaleY?: number;
    mip0IsDepthFormat?: boolean;
  },
  drawCount: number,
  frameId: number = -1,
  sourceIndirectBuffer?: GPUBuffer | null,
  indexed: boolean = true,
): {
  phase1: TwoPhaseCompactionOutput;
  phase2: TwoPhaseCompactionOutput;
} | null {
  const disp = ensureTwoPhaseOcclusionDispatcher(host, context);
  const hiZ = getOrCreateTwoPhaseTileHiZDispatcher(
    host,
    context,
    occlusionParams.screenWidth || 1,
    occlusionParams.screenHeight || 1,
    Math.max(drawCount, soa.count),
  );
  const device = context.device;
  if (!disp || !hiZ || !device || drawCount <= 0) {
    return null;
  }

  let srcIndirect = sourceIndirectBuffer ?? null;
  if (!srcIndirect) {
    const strideWords = indexed ? 5 : 4;
    const minBytes = Math.max(64, drawCount * strideWords * 4);
    if (
      !host._twoPhaseFallbackIndirectBuffer ||
      host._twoPhaseFallbackIndirectBuffer.size < minBytes
    ) {
      host._twoPhaseFallbackIndirectBuffer?.destroy();
      host._twoPhaseFallbackIndirectBuffer = device.createBuffer({
        label: "TwoPhase_FallbackSourceIndirect",
        size: minBytes,
        usage:
          GPUBufferUsage.INDIRECT |
          GPUBufferUsage.STORAGE |
          GPUBufferUsage.COPY_DST |
          GPUBufferUsage.COPY_SRC,
      });
    }
    srcIndirect = host._twoPhaseFallbackIndirectBuffer;
  }

  const phase1 = disp.encodePhase1Compaction(
    encoder,
    srcIndirect,
    drawCount,
    indexed,
  );
  if (!phase1) {
    return null;
  }
  const phase2 = disp.encodePhase2Disocclusion(
    encoder,
    hiZ,
    depthTextureView,
    soa,
    occlusionParams,
    srcIndirect,
    drawCount,
    frameId,
    indexed,
  );
  if (!phase2) {
    return null;
  }

  host._twoPhaseLastPhase1 = phase1;
  host._twoPhaseLastPhase2 = phase2;
  return { phase1, phase2 };
}

export function clearActiveGpuFilteredIndirectBuffer(
  context: WebGPUContext | null | undefined,
): void {
  if (!context) {
    return;
  }
  (
    context as unknown as {
      _activeGpuFilteredIndirectBuffer?: GPUBuffer | null;
    }
  )._activeGpuFilteredIndirectBuffer = null;
}

export function encodeSinglePhaseSceneGpuGate(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
  encoder: GPUCommandEncoder,
  currVisibilityBuffer: GPUBuffer,
  sourceIndirectBuffer: GPUBuffer,
  drawCount: number,
  indexed: boolean = true,
): TwoPhaseCompactionOutput | null {
  const disp = ensureTwoPhaseOcclusionDispatcher(host, context);
  if (!disp) {
    return null;
  }
  const gated = disp.encodeSinglePhaseGpuGate(
    encoder,
    currVisibilityBuffer,
    sourceIndirectBuffer,
    drawCount,
    indexed,
  );
  if (gated) {
    (
      context as unknown as {
        _activeGpuFilteredIndirectBuffer?: GPUBuffer | null;
      }
    )._activeGpuFilteredIndirectBuffer = gated.indirectBuffer;
  }
  return gated;
}

const lastTwoPhaseTileEncoderByRenderer = new WeakMap<
  WebGPUSceneRenderer,
  GPUCommandEncoder
>();

interface TwoPhaseTileHiZState {
  hiZ: WebGPUHiZOcclusionDispatcher;
  width: number;
  height: number;
  capacity: number;
}

const twoPhaseHiZByRenderer = new WeakMap<
  WebGPUSceneRenderer,
  TwoPhaseTileHiZState
>();

export function destroyTwoPhaseTileHiZDispatcher(
  host: WebGPUSceneRenderer,
): void {
  const existing = twoPhaseHiZByRenderer.get(host);
  if (!existing) {
    return;
  }
  try {
    existing.hiZ.destroy();
  } catch {
    // Lost device teardown may reject native buffer destroy.
  }
  twoPhaseHiZByRenderer.delete(host);
}

export function getOrCreateTwoPhaseTileHiZDispatcher(
  host: WebGPUSceneRenderer,
  context: WebGPUContext,
  width: number,
  height: number,
  requiredCapacity: number,
): WebGPUHiZOcclusionDispatcher | null {
  if (!context?.device) {
    return null;
  }
  let state = twoPhaseHiZByRenderer.get(host);
  if (state && shouldRebuildForDevice(state.hiZ, context.device)) {
    destroyTwoPhaseTileHiZDispatcher(host);
    state = undefined;
  }
  if (!state) {
    const hiZ = new WebGPUHiZOcclusionDispatcher(context.device);
    hiZ.setHiZShaderSource(HiZPyramidSource);
    hiZ.setHiZFromDepthShaderSource(HiZPyramidFromDepthSource);
    hiZ.setOcclusionShaderSource(OcclusionTestSource);
    state = { hiZ, width: 0, height: 0, capacity: 0 };
    twoPhaseHiZByRenderer.set(host, state);
  }
  if (
    state.width !== width ||
    state.height !== height ||
    state.capacity < requiredCapacity
  ) {
    const cap = Math.max(requiredCapacity, state.capacity);
    state.hiZ._setComputePipelineCache(
      context.webgpuComputePipelineCache ?? null,
    );
    if (!state.hiZ.allocate(width, height, cap)) {
      return null;
    }
    state.width = width;
    state.height = height;
    state.capacity = cap;
  }
  return state.hiZ;
}

export function executeTwoPhaseTileBatchIndirect(
  host: WebGPUSceneRenderer,
  frustumCommands: CesiumFrustumCommands,
  commands: CesiumAnyDrawCommand[],
  count: number,
  scene: CesiumScene,
  context: WebGPUContext,
  passState: CesiumPassState,
): boolean {
  const numFrustums =
    (scene as unknown as { _view?: { frustumCommandsList?: unknown[] } })?._view
      ?.frustumCommandsList?.length ?? 1;
  if (numFrustums > 1) {
    return false;
  }
  const disp = ensureTwoPhaseOcclusionDispatcher(host, context);
  const manager = context.indirectDrawManager;
  const encoder = context._currentCommandEncoder;
  const depthView =
    host._sceneFramebuffer?.depthSampleableView ??
    (context as unknown as { _depthSampleableView?: GPUTextureView | null })
      ._depthSampleableView ??
    null;
  if (
    !disp ||
    !manager ||
    !encoder ||
    !depthView ||
    lastTwoPhaseTileEncoderByRenderer.get(host) === encoder
  ) {
    return false;
  }
  const us = context.uniformState;
  const camPos = us?.cameraPosition ?? null;
  const useRte = Boolean(us?.viewProjectionRelativeToEye && camPos);
  const vp = useRte ? us?.viewProjectionRelativeToEye : us?.viewProjection;
  if (!vp) {
    return false;
  }
  const w = context.drawingBufferWidth || 1;
  const h = context.drawingBufferHeight || 1;
  const hiZ = getOrCreateTwoPhaseTileHiZDispatcher(host, context, w, h, count);
  if (!hiZ) {
    return false;
  }

  const prepared = prepareBatchIndirectRunsAndSpheres(
    commands,
    count,
    scene,
    context,
    passState,
    useRte,
    camPos,
  );
  if (!prepared || prepared.runs.length === 0 || prepared.soa.count === 0) {
    return true;
  }
  lastTwoPhaseTileEncoderByRenderer.set(host, encoder);

  const totalDraws = prepared.soa.count;
  const srcIndirect = manager.indirectBuffer;
  context.endCurrentRenderPass?.();
  const phase1 = disp.encodePhase1SlotGate(
    encoder,
    srcIndirect,
    totalDraws,
    true,
  );
  host._resumeScenePass(context);
  const pass1Encoder = context.currentRenderPassEncoder;
  if (!phase1 || !pass1Encoder) {
    return false;
  }
  replayIndirectRunsWithBuffer(
    pass1Encoder,
    prepared.runs,
    phase1.indirectBuffer,
    manager.strideInBytes,
  );

  const logDepthEnabled = isWebGPULogDepthActive(context, us?.frameState);
  const nearPlane = frustumCommands?.near ?? us?.currentFrustum?.x ?? 1.0;
  const farPlane = frustumCommands?.far ?? us?.currentFrustum?.y ?? 1e9;
  const log2Far =
    logDepthEnabled && farPlane > nearPlane
      ? Math.log2(farPlane - nearPlane + 1.0)
      : 0.0;
  const logDepthFactor = log2Far > 0.0 ? 1.0 / log2Far : 0.0;
  const mip0IsDepthFormat =
    depthView !== host._sceneFramebuffer?.depthSampleableView ||
    (context._msaaSamples ?? 1) <= 1;
  const projScaleY =
    typeof us?.projection?.[5] === "number" && us.projection[5] > 0.0
      ? Math.abs(us.projection[5])
      : 1.0;
  // Always force a fresh Hi-Z pyramid build (`frameId = -1`) from the depth
  // buffer Phase 1 just rasterized into this frustum.
  context.endCurrentRenderPass?.();
  const phase2 = disp.encodePhase2SlotDisocclusion(
    encoder,
    hiZ,
    depthView,
    prepared.soa,
    {
      viewProjection: vp,
      screenWidth: w,
      screenHeight: h,
      nearPlane,
      farPlane,
      logDepthEnabled,
      logDepthFactor,
      projScaleY,
      mip0IsDepthFormat,
    },
    srcIndirect,
    totalDraws,
    -1,
    true,
  );
  host._resumeScenePass(context);
  const pass2Encoder = context.currentRenderPassEncoder;
  if (phase2 && pass2Encoder) {
    replayIndirectRunsWithBuffer(
      pass2Encoder,
      prepared.runs,
      phase2.indirectBuffer,
      manager.strideInBytes,
    );
  }
  host._twoPhaseLastPhase1 = phase1;
  host._twoPhaseLastPhase2 = phase2;
  clearActiveGpuFilteredIndirectBuffer(context);
  return true;
}

export function getSceneTwoPhaseOcclusionStatistics(
  host: WebGPUSceneRenderer,
): TwoPhaseOcclusionStats | null {
  return host._twoPhaseOcclusionDispatcher
    ? host._twoPhaseOcclusionDispatcher.getStatistics()
    : null;
}
