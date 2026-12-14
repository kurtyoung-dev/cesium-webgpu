/// <reference types="@webgpu/types" />
/**
 * Staggered non-clearing 3-cascade cloud shadow atlas scheduler for
 * {@link WebGPUCloudShadowDispatch}.
 *
 * Renders all 3 cascades on initialization with `loadOp: "clear"`, then reuses
 * unchanged cascades across frames using `loadOp: "load"` and refreshes only
 * dirty cascades on staggered intervals (near 120 ms, mid 360 ms, far 900 ms).
 *
 * @module WebGPUCloudShadowCascadeSchedule
 * @private
 */
import {
  CLOUD_SHADOW_CASCADE_COUNT,
  type CloudCache,
} from "./WebGPUCloudCacheTypes.js";

export const CLOUD_SHADOW_CASCADE_INTERVALS_MS: readonly [
  number,
  number,
  number,
] = Object.freeze([120.0, 360.0, 900.0]);

export interface CloudShadowCascadePlan {
  readonly dirtyCascades: readonly number[];
  readonly clearAtlas: boolean;
  readonly reuseAll: boolean;
}

/**
 * Selects which cloud shadow cascades must be rendered on the current frame.
 * Guarantees a full clear + 3-cascade populate on initial creation or texture
 * recreation, and preserves untouched cascade viewports via `loadOp: "load"` on
 * incremental updates.
 */
export function planCloudShadowCascades(
  cache: CloudCache,
  staticKey: string,
  fullKey: string,
  nowMs: number,
  deferIncremental = false,
): CloudShadowCascadePlan {
  if (
    !cache.shadowCascadeInitialized ||
    !cache.shadowCascadeLastKeys ||
    !cache.shadowCascadeLastTimesMs
  ) {
    return {
      dirtyCascades: [0, 1, 2],
      clearAtlas: true,
      reuseAll: false,
    };
  }

  const hardDirty: number[] = [];
  const incDirty: number[] = [];
  for (let ci = 0; ci < CLOUD_SHADOW_CASCADE_COUNT; ci++) {
    const prevFull = cache.shadowCascadeLastKeys[ci];
    const prevTime = cache.shadowCascadeLastTimesMs[ci];
    if (prevFull === fullKey) {
      continue;
    }
    const staticUnchanged =
      typeof prevFull === "string" && prevFull.startsWith(staticKey);
    if (!staticUnchanged) {
      hardDirty.push(ci);
      continue;
    }
    const intervalMs = CLOUD_SHADOW_CASCADE_INTERVALS_MS[ci] ?? 360.0;
    if (nowMs - prevTime < intervalMs) {
      continue;
    }
    incDirty.push(ci);
  }

  if (hardDirty.length > 0) {
    const allDirty =
      incDirty.length > 0 ? [...hardDirty, ...incDirty] : hardDirty;
    return {
      dirtyCascades: allDirty,
      clearAtlas: false,
      reuseAll: false,
    };
  }

  if (incDirty.length === 0 || deferIncremental) {
    return {
      dirtyCascades: [],
      clearAtlas: false,
      reuseAll: true,
    };
  }

  // Incremental staggered refreshes cap to strictly 1 cascade per frame (picking
  // the most overdue ratio) so LCM multiples (120/360/900 ms) never stampede.
  let bestCi = incDirty[0];
  let bestRatio = -1.0;
  for (let i = 0; i < incDirty.length; i++) {
    const ci = incDirty[i];
    const intervalMs = CLOUD_SHADOW_CASCADE_INTERVALS_MS[ci] ?? 360.0;
    const ratio = (nowMs - cache.shadowCascadeLastTimesMs[ci]) / intervalMs;
    if (ratio > bestRatio) {
      bestRatio = ratio;
      bestCi = ci;
    }
  }
  return {
    dirtyCascades: [bestCi],
    clearAtlas: false,
    reuseAll: false,
  };
}

/**
 * Records completed cascade keys and timestamps strictly for the cascades
 * rendered this frame so untouched cascades keep their true staleness age.
 */
export function commitCloudShadowCascadeState(
  cache: CloudCache,
  renderedCascades: readonly number[],
  fullKey: string,
  nowMs: number,
): void {
  if (!cache.shadowCascadeLastKeys) {
    cache.shadowCascadeLastKeys = ["", "", ""];
  }
  if (!cache.shadowCascadeLastTimesMs) {
    cache.shadowCascadeLastTimesMs = [-1e9, -1e9, -1e9];
  }
  for (let i = 0; i < renderedCascades.length; i++) {
    const ci = renderedCascades[i];
    if (ci >= 0 && ci < CLOUD_SHADOW_CASCADE_COUNT) {
      cache.shadowCascadeLastKeys[ci] = fullKey;
      cache.shadowCascadeLastTimesMs[ci] = nowMs;
    }
  }
  cache.shadowCascadeInitialized = true;
}
