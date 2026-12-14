/// <reference types="@webgpu/types" />
/**
 * Per-context heavy atmospheric compute budget token.
 *
 * Coordinates asynchronous/heavy atmospheric compute dispatches (synoptic weather
 * updates, cloud shadow map cascades, volumetric froxel god-ray integration)
 * under fast-clock time multipliers (e.g. 600x / 3600x) so multiple heavy
 * compute passes do not stampede on the same frame.
 *
 * @module WebGPUFastClockBudget
 * @private
 */

interface HeavyComputeFrameState {
  lastHeavyFrame: number;
  lastSlot: string;
}

const _contextBudgetState = new WeakMap<object, HeavyComputeFrameState>();

/**
 * Records that a heavy cloud/weather compute pass executed on `frameNumber`.
 */
export function markHeavyCloudComputeFrame(
  context: object | undefined | null,
  frameNumber: number | undefined,
  slot: string,
): void {
  if (!context || typeof frameNumber !== "number") {
    return;
  }
  const existing = _contextBudgetState.get(context);
  if (existing) {
    existing.lastHeavyFrame = frameNumber;
    existing.lastSlot = slot;
  } else {
    _contextBudgetState.set(context, {
      lastHeavyFrame: frameNumber,
      lastSlot: slot,
    });
  }
}

/**
 * Returns true if a heavy cloud/weather compute pass has already executed on
 * `frameNumber` for `context`.
 */
export function isHeavyCloudComputeFrame(
  context: object | undefined | null,
  frameNumber: number | undefined,
): boolean {
  if (!context || typeof frameNumber !== "number") {
    return false;
  }
  const existing = _contextBudgetState.get(context);
  return existing !== undefined && existing.lastHeavyFrame === frameNumber;
}
