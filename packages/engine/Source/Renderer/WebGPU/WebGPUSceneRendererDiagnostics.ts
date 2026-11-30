/// <reference types="@webgpu/types" />
/**
 * The containment, high-density culling and shadow-cascade culling statistics
 * that `WebGPUSceneRenderer` reports.
 *
 * @private
 */
import type {
  ModeUnsafePathStatus,
  UnsafePathStatus,
} from "./WebGPUSceneRendererCommandBatch.js";
import { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";

// ─── High-density cull diagnostic surface ──────────────────────────────

/**
 * Safety-policy snapshot that deliberately reads only already-owned renderer
 * and context state. Diagnostics must not trigger lazy feature-renderer,
 * culler, indirect-manager, or OIT allocation.
 */
export function getSceneContainmentStats(host: WebGPUSceneRenderer): {
  gpuCullerOpaque: ModeUnsafePathStatus<"auto" | "always" | "never">;
  gpuCullerTranslucent: ModeUnsafePathStatus<"auto" | "always" | "never">;
  hiZ: UnsafePathStatus & {
    producerMode: "auto" | "always" | "never";
    consumeEnabled: boolean;
  };
  gpuSortKeys: ModeUnsafePathStatus<"auto" | "always" | "never"> & {
    producerMode: "auto" | "always" | "never";
  };
  tileIndirect: ModeUnsafePathStatus<"auto" | "always" | "never">;
  webgpuOIT: UnsafePathStatus & {
    safetyGateEnabled: boolean;
  };
} {
  const anyTrue = (m: Map<number, boolean>): boolean => {
    for (const value of m.values()) {
      if (value) {
        return true;
      }
    }
    return false;
  };
  const fallbackFor = (
    requested: boolean,
    capable: boolean,
    active: boolean,
    inactiveReason: string,
  ): string | null => {
    if (!requested) {
      return "not-requested";
    }
    if (!capable) {
      return "unsupported";
    }
    return active ? null : inactiveReason;
  };

  const producerMode = host._gpuCullingRequestedMode;
  const producerRequested = producerMode !== "never";
  const computeCapable = host._lastContext?.supportsComputeShaders === true;

  const opaqueGateActive =
    producerRequested && anyTrue(host._gpuCullActiveByFrustum);
  const opaqueActive = producerRequested && host._gpuCullLastInput > 0;
  const translucentRequested = producerMode === "always";
  const translucentGateActive =
    translucentRequested && anyTrue(host._gpuCullTranslucentActiveByFrustum);
  const translucentActive =
    translucentRequested && host._gpuCullLastTranslucentInput > 0;

  const hiZRequested = host._hiZConsumeEnabled;
  const hiZActive =
    hiZRequested && producerRequested && host._hiZConsumedThisFrame;
  let hiZFallback = fallbackFor(
    hiZRequested,
    computeCapable,
    hiZActive,
    "producer-inactive-or-result-not-ready",
  );
  if (hiZRequested && !producerRequested) {
    hiZFallback = "producer-disabled";
  }

  const sortRequested = host._gpuSortConsumeMode !== "never";
  const sortActive =
    sortRequested && producerRequested && host._sortConsumeAppliedThisFrame;
  let sortFallback = fallbackFor(
    sortRequested,
    computeCapable,
    sortActive,
    "producer-inactive-or-result-not-ready",
  );
  if (sortRequested && !producerRequested) {
    sortFallback = "producer-disabled";
  }

  const oitRequested = host._lastOITRequested;
  const oitCapable = !!(
    host._lastContext as unknown as { _device?: GPUDevice | null }
  )?._device;
  const oitActive =
    oitRequested && host._webgpuOITEnabled && host._webgpuOITActiveThisFrame;
  let oitFallback: string | null;
  if (!oitRequested) {
    oitFallback = "not-requested";
  } else if (!host._webgpuOITEnabled) {
    oitFallback = "contained-unsafe-path";
  } else if (!oitCapable || (host._oit && !host._oit.isSupported)) {
    oitFallback = "unsupported";
  } else {
    oitFallback = oitActive ? null : "inactive-or-resources-not-ready";
  }

  const tile = host._tileIndirectStatus;
  return {
    gpuCullerOpaque: {
      requestedMode: producerMode,
      requested: producerRequested,
      capable: computeCapable,
      active: opaqueActive,
      fallbackReason: fallbackFor(
        producerRequested,
        computeCapable,
        opaqueActive,
        opaqueGateActive
          ? "result-not-ready-or-not-applied"
          : "below-threshold",
      ),
    },
    gpuCullerTranslucent: {
      requestedMode: producerMode,
      requested: translucentRequested,
      capable: computeCapable,
      active: translucentActive,
      fallbackReason:
        producerMode === "auto"
          ? "requires-always-opt-in"
          : fallbackFor(
              translucentRequested,
              computeCapable,
              translucentActive,
              translucentGateActive
                ? "result-not-ready-or-not-applied"
                : "below-threshold",
            ),
    },
    hiZ: {
      producerMode,
      consumeEnabled: hiZRequested,
      requested: hiZRequested,
      capable: computeCapable,
      active: hiZActive,
      fallbackReason: hiZFallback,
    },
    gpuSortKeys: {
      requestedMode: host._gpuSortConsumeMode,
      producerMode,
      requested: sortRequested,
      capable: computeCapable,
      active: sortActive,
      fallbackReason: sortFallback,
    },
    tileIndirect: {
      requestedMode: tile.requestedMode,
      requested: tile.requested,
      capable: tile.capable,
      active: tile.active,
      fallbackReason: tile.fallbackReason,
    },
    webgpuOIT: {
      safetyGateEnabled: host._webgpuOITEnabled,
      requested: oitRequested,
      capable: oitCapable,
      active: oitActive,
      fallbackReason: oitFallback,
    },
  };
}

/**
 * Snapshot of the three threshold-gated GPU dispatchers' current
 * state + per-frame effectiveness. Read by `Scene.getDebugSnapshot()`
 * as `scene.getDebugSnapshot().highDensityCull`.
 *
 * Counters reset on context destruction; the `last*` fields
 * reflect the most recent frame the dispatcher ran. `hitRatio` is
 * `(input - filtered) / input` — fraction of commands the GPU
 * filter dropped. Above 0.2 means the dispatcher is paying for
 * itself; near 0 means the gate fired but the cull found nothing
 * to drop (likely the CPU cull was already tight).
 */
export function getSceneHighDensityCullStats(host: WebGPUSceneRenderer): {
  gpuCullerOpaque: ModeUnsafePathStatus<"auto" | "always" | "never"> & {
    activeAnyFrustum: boolean;
    thresholdHi: number;
    thresholdLo: number;
    dispatches: number;
    lastFrameInput: number;
    lastFrameFiltered: number;
    hitRatio: number;
  };
  gpuCullerTranslucent: ModeUnsafePathStatus<"auto" | "always" | "never"> & {
    activeAnyFrustum: boolean;
    thresholdHi: number;
    thresholdLo: number;
    dispatches: number;
    lastFrameInput: number;
    lastFrameFiltered: number;
    hitRatio: number;
  };
  hiZ: UnsafePathStatus & {
    producerMode: "auto" | "always" | "never";
    consumeEnabled: boolean;
    activeAnyFrustum: boolean;
    thresholdHi: number;
    thresholdLo: number;
    dispatches: number;
    buildsSkipped: number | null;
    lastFrameInput: number;
    lastFrameFiltered: number;
    hitRatio: number;
  };
  gpuSortKeys: ModeUnsafePathStatus<"auto" | "always" | "never"> & {
    producerMode: "auto" | "always" | "never";
    activeAnyFrustum: boolean;
    thresholdHi: number;
    thresholdLo: number;
    dispatches: number;
    consumeMode: "auto" | "always" | "never";
    consumeEnabled: boolean;
    consumeApplied: number;
    consumeSkipped: number;
    hasReadback: boolean;
  };
  shadowCascadeCull: {
    activeAnyCascade: boolean;
    cascadeCount: number;
    thresholdHi: number;
    thresholdLo: number;
    dispatches: number;
    lastFrameInputPerCascade: number[];
    lastFrameFilteredPerCascade: number[];
  };
} {
  const ratio = (input: number, filtered: number): number =>
    input > 0 ? (input - filtered) / input : 0;
  const anyTrue = (m: Map<number, boolean>): boolean => {
    for (const v of m.values()) {
      if (v) {
        return true;
      }
    }
    return false;
  };
  const containment = host.getContainmentStats();
  return {
    gpuCullerOpaque: {
      ...containment.gpuCullerOpaque,
      activeAnyFrustum: anyTrue(host._gpuCullActiveByFrustum),
      thresholdHi: WebGPUSceneRenderer.GPU_CULL_THRESHOLD_HI,
      thresholdLo: WebGPUSceneRenderer.GPU_CULL_THRESHOLD_LO,
      dispatches: host._gpuCullDispatchCount,
      lastFrameInput: host._gpuCullLastInput,
      lastFrameFiltered: host._gpuCullLastFiltered,
      hitRatio: ratio(host._gpuCullLastInput, host._gpuCullLastFiltered),
    },
    gpuCullerTranslucent: {
      ...containment.gpuCullerTranslucent,
      activeAnyFrustum: anyTrue(host._gpuCullTranslucentActiveByFrustum),
      thresholdHi: WebGPUSceneRenderer.GPU_CULL_THRESHOLD_HI,
      thresholdLo: WebGPUSceneRenderer.GPU_CULL_THRESHOLD_LO,
      dispatches: host._gpuCullTranslucentDispatchCount,
      lastFrameInput: host._gpuCullLastTranslucentInput,
      lastFrameFiltered: host._gpuCullLastTranslucentFiltered,
      hitRatio: ratio(
        host._gpuCullLastTranslucentInput,
        host._gpuCullLastTranslucentFiltered,
      ),
    },
    hiZ: {
      ...containment.hiZ,
      activeAnyFrustum: anyTrue(host._hiZActiveByFrustum),
      thresholdHi: WebGPUSceneRenderer.HI_Z_THRESHOLD_HI,
      thresholdLo: WebGPUSceneRenderer.HI_Z_THRESHOLD_LO,
      dispatches: host._hiZDispatchCount,
      buildsSkipped:
        null /* dispatcher-side counter, surfaced via FR getStatistics() */,
      lastFrameInput: host._hiZLastInput,
      lastFrameFiltered: host._hiZLastFiltered,
      hitRatio: ratio(host._hiZLastInput, host._hiZLastFiltered),
    },
    gpuSortKeys: {
      ...containment.gpuSortKeys,
      activeAnyFrustum: anyTrue(host._gpuSortActiveByFrustum),
      thresholdHi: WebGPUSceneRenderer.GPU_SORT_KEYS_THRESHOLD_HI,
      thresholdLo: WebGPUSceneRenderer.GPU_SORT_KEYS_THRESHOLD_LO,
      dispatches: host._sortKeysDispatches,
      // `consumeMode` surfaces the explicit consumer policy;
      // `consumeEnabled` stays true whenever the mode is not "never".
      consumeMode: host._gpuSortConsumeMode,
      consumeEnabled: host.gpuSortConsumeEnabled,
      consumeApplied: host._sortConsumeApplied,
      consumeSkipped: host._sortConsumeSkipped,
      hasReadback: !!host._lastSortedIndices,
    },
    shadowCascadeCull: host._buildShadowCascadeCullStats(),
  };
}

/**
 * Reads per-cascade GPU culling statistics from the cascaded-shadow-map
 * renderer's host fields and
 * format them for `getHighDensityCullStats()`. Returns zero/empty
 * shape when no CSM renderer is attached (e.g., scene without
 * `useCascadedShadowMaps`), so consumers can read the field
 * unconditionally.
 */
export function buildSceneShadowCascadeCullStats(host: WebGPUSceneRenderer): {
  activeAnyCascade: boolean;
  cascadeCount: number;
  thresholdHi: number;
  thresholdLo: number;
  dispatches: number;
  lastFrameInputPerCascade: number[];
  lastFrameFilteredPerCascade: number[];
} {
  // Read the CSM renderer state through a duck-typed shape so we
  // don't pull in a hard dependency on the CSM module here.
  // `_lastContext` cached per-frame in `_executeOpaquePass`.
  const ctx = host._lastContext as unknown as {
    _csmRenderer?: {
      _cascadeCount: number;
      _cascadeCullActive: boolean[];
      _cascadeCullDispatches: number;
      _cascadeCullLastInput: number[];
      _cascadeCullLastFiltered: number[];
    } | null;
  } | null;
  const csm = ctx?._csmRenderer ?? null;
  if (!csm) {
    return {
      activeAnyCascade: false,
      cascadeCount: 0,
      thresholdHi: 2400,
      thresholdLo: 1600,
      dispatches: 0,
      lastFrameInputPerCascade: [],
      lastFrameFilteredPerCascade: [],
    };
  }
  let any = false;
  for (const a of csm._cascadeCullActive) {
    if (a) {
      any = true;
      break;
    }
  }
  return {
    activeAnyCascade: any,
    cascadeCount: csm._cascadeCount,
    thresholdHi: 2400,
    thresholdLo: 1600,
    dispatches: csm._cascadeCullDispatches,
    lastFrameInputPerCascade: csm._cascadeCullLastInput.slice(),
    lastFrameFilteredPerCascade: csm._cascadeCullLastFiltered.slice(),
  };
}
