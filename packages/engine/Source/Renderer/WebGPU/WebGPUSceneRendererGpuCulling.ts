/// <reference types="@webgpu/types" />
/**
 * Resource teardown and the GPU frustum culling, Hi-Z visibility filter and
 * GPU sort-order consumers of `WebGPUSceneRenderer`.
 *
 * @private
 */
import { isCommandOrderingGPUEncodable } from "../../Renderer/CommandOrdering.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import type { GpuSortDebugCapture } from "./WebGPUSceneRendererCommandBatch.js";
import type { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";

// `WebGPUDerivedCommand` is the descriptor-variant factory. Renderers call
// `WebGPUDerivedCommand.deriveDescriptor` and
// `.resolveVariantPipeline` directly and attach the resulting commands on
// `derivedCommands.*` for `selectCommandVariant` to dispatch.

// --- Lifecycle ---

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
  // Release the context's invalidation subscriber so it does not outlive this
  // renderer and retain a dead closure
  // captured on the context's listener set.
  if (host._deviceInvalidationUnsub) {
    host._deviceInvalidationUnsub();
    host._deviceInvalidationUnsub = null;
  }
  host._isDestroyed = true;
}

/**
 * GPU-cull an array of commands using compute shader frustum testing.
 * Returns a filtered array with only visible commands. Falls back to
 * returning the original array if the culler isn't ready or count is
 * below threshold.
 *
 * @param commands - Array of draw commands with boundingVolume.
 *    Only the first `effectiveCount` entries (or `commands.length`
 *    if `effectiveCount` is undefined) are inspected — supports
 *    pre-sized command arrays where the trailing slots are stale.
 * @param context - WebGPU context with gpuCuller
 * @param cullingVolume - Camera culling volume with planes[]
 * @param effectiveCount - Optional explicit valid-prefix length.
 *    This lets opaque-pass callers provide the pre-sized
 *    `frustumCommands.commands[OPAQUE]` array directly
 *    with the matching `frustumCommands.indices[OPAQUE]` count, with
 *    no per-frame slice allocation in the hot path.
 * @returns Filtered command array (may be same reference if no culling done)
 */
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

  // Extract bounding spheres
  const sphereData = new Float32Array(count * 4);
  let hasSpheres = false;
  for (let i = 0; i < count; i++) {
    const bv = commands[i].boundingVolume;
    if (bv && bv.center) {
      const off = i * 4;
      sphereData[off] = bv.center.x;
      sphereData[off + 1] = bv.center.y;
      sphereData[off + 2] = bv.center.z;
      sphereData[off + 3] = bv.radius ?? bv.boundingSphere?.radius ?? 0;
      hasSpheres = true;
    }
  }

  if (!hasSpheres || !cullingVolume?.planes) {
    return commands;
  }

  // Pack frustum planes (6 × vec4)
  const planes = cullingVolume.planes;
  const planeData = new Float32Array(24);
  for (let i = 0; i < Math.min(planes.length, 6); i++) {
    const p = planes[i];
    planeData[i * 4] = p.x;
    planeData[i * 4 + 1] = p.y;
    planeData[i * 4 + 2] = p.z;
    planeData[i * 4 + 3] = p.w;
  }

  // Upload and dispatch
  culler.uploadBoundingSpheres(sphereData);
  culler.uploadFrustumPlanes(planeData);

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

// ─── Translucent-pass GPU culling ──────────────────────────────────────

/**
 * Threshold-gated GPU cull for the translucent pass. Mirrors the
 * opaque-pass `gpuCullCommands` shape but uses a separate readback
 * slot so the two pass-specific readbacks don't fight over
 * `_lastCullResults`. Same 1-frame latency contract.
 *
 * Skipped when the gate is inactive, no encoder is available, or
 * when no cullingVolume planes were provided.
 */
export function gpuCullSceneCommandsForTranslucent(
  host: WebGPUSceneRenderer,
  commands: CesiumAnyDrawCommand[],
  context: WebGPUContext,
  cullingVolume: {
    planes: Array<{ x: number; y: number; z: number; w: number }>;
  },
  effectiveCount: number,
): CesiumAnyDrawCommand[] {
  if (!commands || effectiveCount <= 0) {
    return commands;
  }

  // Use the dedicated translucent culler so this pass's `prepareReadback`
  // does not
  // clobber the opaque pass's pending readback in the same encoder.
  const culler = context.gpuCullerTranslucent;
  if (!culler || !culler.initialized) {
    return commands;
  }

  const count = effectiveCount;
  const sphereData = new Float32Array(count * 4);
  let hasSpheres = false;
  for (let i = 0; i < count; i++) {
    const bv = commands[i].boundingVolume;
    if (bv && bv.center) {
      const off = i * 4;
      sphereData[off] = bv.center.x;
      sphereData[off + 1] = bv.center.y;
      sphereData[off + 2] = bv.center.z;
      sphereData[off + 3] = bv.radius ?? bv.boundingSphere?.radius ?? 0;
      hasSpheres = true;
    }
  }
  if (!hasSpheres || !cullingVolume?.planes) {
    return commands;
  }

  const planes = cullingVolume.planes;
  const planeData = new Float32Array(24);
  for (let i = 0; i < Math.min(planes.length, 6); i++) {
    const p = planes[i];
    planeData[i * 4] = p.x;
    planeData[i * 4 + 1] = p.y;
    planeData[i * 4 + 2] = p.z;
    planeData[i * 4 + 3] = p.w;
  }

  culler.uploadBoundingSpheres(sphereData);
  culler.uploadFrustumPlanes(planeData);

  const encoder = context._currentCommandEncoder;
  if (!encoder) {
    return commands;
  }

  culler.dispatch(encoder, count, 0 /* CullMode.VISIBILITY */);
  host._gpuCullTranslucentDispatchCount++;
  culler.prepareReadback(encoder, count);
  culler
    .readResults(count)
    .then((results: GPUCullResults) => {
      host._lastCullResultsTranslucent = results;
    })
    .catch(() => {});

  const prev = host._lastCullResultsTranslucent;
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

// ─── Hierarchical-Z occlusion ──────────────────────────────────────────

/**
 * Filter opaque commands against the previous-frame HiZ visibility
 * readback. No-op when the readback isn't available, when the count
 * doesn't match, or when the count is below threshold. Returns the
 * original `commands` reference unchanged in those cases.
 */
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
