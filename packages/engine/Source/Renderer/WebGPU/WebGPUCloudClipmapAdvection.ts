/// <reference types="@webgpu/types" />
/**
 * Earth-fixed amortized rolling-stripe & dirty-rect scheduler for
 * {@link WebGPUCloudToroidalClipmap}.
 *
 * Keeps Ring 0 and Ring 1 strictly Earth-fixed (never scrolling `ringCentersEnu`
 * with wind, which would drift cloud-to-terrain orographic alignment). Instead,
 * time-driven wind advection and live synoptic weather evolution refresh an
 * alternating 16-row horizontal stripe (`<= 12.5%` of one ring = `1,024`
 * workgroups) paced at `>= 100 ms`, while fine terrain elevation updates touch
 * only their `±1` cell halo bounding box in Ring 0.
 *
 * @module WebGPUCloudClipmapAdvection
 * @private
 */

export const CLOUD_CLIPMAP_STRIPE_ROWS = 16;
export const CLOUD_CLIPMAP_STRIPE_INTERVAL_MS = 100.0;
export const CLOUD_CLIPMAP_HARD_STAGGER_MS = 90.0;

export interface CloudClipmapRect {
  readonly gx0: number;
  readonly gy0: number;
  readonly cols: number;
  readonly rows: number;
}

export interface CloudClipmapRingScheduleState {
  readonly cellSizeM: number;
  initialized: boolean;
  centerGridX: number;
  centerGridY: number;
  lastHardKey: string;
  lastDynamicKey: string;
  sweepRow: number;
  pendingDynamicSweep: boolean;
  pendingHardRefresh: boolean;
}

export interface CloudClipmapScheduleInputs {
  readonly clipmapXY: number;
  readonly camEast: number;
  readonly camNorth: number;
  readonly hardKey: string;
  readonly dynamicKey: string;
  readonly nowMs: number;
  readonly oroHasDirtyRect: boolean;
  readonly oroCoarseCompleted: boolean;
  readonly oroDirtyMinGx: number;
  readonly oroDirtyMinGy: number;
  readonly oroDirtyMaxGx: number;
  readonly oroDirtyMaxGy: number;
  readonly deferRollingStripe?: boolean;
}

export interface CloudClipmapRingPlan {
  readonly ringIndex: 0 | 1;
  readonly targetGx: number;
  readonly targetGy: number;
  readonly rects: readonly CloudClipmapRect[];
  readonly markInitialized: boolean;
  readonly advanceHardKey: boolean;
  readonly advanceDynamicKey: boolean;
  readonly completedDynamicSweep: boolean;
}

export interface CloudClipmapFrameSchedule {
  readonly ringPlans: readonly CloudClipmapRingPlan[];
  readonly anyRingUpdated: boolean;
  readonly runSdfPass: boolean;
}

export class CloudClipmapAdvectionScheduler {
  private _lastStripeTimeMs = -1e9;
  private _lastHardRebuildMs = -1e9;
  private _nextStripeRing: 0 | 1 = 0;

  reset(): void {
    this._lastStripeTimeMs = -1e9;
    this._lastHardRebuildMs = -1e9;
    this._nextStripeRing = 0;
  }

  planFrame(
    rings: readonly [
      CloudClipmapRingScheduleState,
      CloudClipmapRingScheduleState,
    ],
    inputs: CloudClipmapScheduleInputs,
  ): CloudClipmapFrameSchedule {
    const xy = inputs.clipmapXY;
    const halfXY = xy >> 1;
    const plans: CloudClipmapRingPlan[] = [];
    let hardRebuildConsumedThisFrame = false;
    let stripeConsumedThisFrame = false;
    let runSdfPass = false;

    for (let ri = 0 as 0 | 1; ri < 2; ri = (ri + 1) as 0 | 1) {
      const ring = rings[ri];
      const targetGx = Math.round(inputs.camEast / ring.cellSizeM);
      const targetGy = Math.round(inputs.camNorth / ring.cellSizeM);
      const deltaGx = targetGx - ring.centerGridX;
      const deltaGy = targetGy - ring.centerGridY;
      const hardChanged = ring.lastHardKey !== inputs.hardKey;
      const dynamicChanged = ring.lastDynamicKey !== inputs.dynamicKey;

      if (hardChanged && ring.initialized) {
        ring.pendingHardRefresh = true;
      }
      if (dynamicChanged && ring.initialized) {
        ring.pendingDynamicSweep = true;
      }

      const teleported = Math.abs(deltaGx) >= xy || Math.abs(deltaGy) >= xy;
      const mustFullNow = !ring.initialized || teleported;

      const rects: CloudClipmapRect[] = [];
      let advanceHardKey = false;
      let advanceDynamicKey = false;
      let completedDynamicSweep = false;

      if (mustFullNow) {
        rects.push({
          gx0: targetGx - halfXY,
          gy0: targetGy - halfXY,
          cols: xy,
          rows: xy,
        });
        ring.pendingHardRefresh = false;
        ring.pendingDynamicSweep = false;
        ring.sweepRow = 0;
        advanceHardKey = true;
        advanceDynamicKey = true;
        runSdfPass = true;
      } else if (
        ring.pendingHardRefresh &&
        !hardRebuildConsumedThisFrame &&
        (ri === 0 ||
          inputs.nowMs - this._lastHardRebuildMs >=
            CLOUD_CLIPMAP_HARD_STAGGER_MS)
      ) {
        // Stagger slider/parameter full rebuilds across frames (max 1 ring/frame)
        // so dragging coverage/altitude sliders never spikes both rings at once.
        rects.push({
          gx0: targetGx - halfXY,
          gy0: targetGy - halfXY,
          cols: xy,
          rows: xy,
        });
        ring.pendingHardRefresh = false;
        ring.pendingDynamicSweep = false;
        ring.sweepRow = 0;
        advanceHardKey = true;
        advanceDynamicKey = true;
        hardRebuildConsumedThisFrame = true;
        this._lastHardRebuildMs = inputs.nowMs;
        runSdfPass = true;
      } else {
        // 1. Toroidal edge strips from camera motion (always Earth-fixed).
        if (deltaGx > 0) {
          rects.push({
            gx0: ring.centerGridX + halfXY,
            gy0: targetGy - halfXY,
            cols: deltaGx,
            rows: xy,
          });
          runSdfPass = true;
        } else if (deltaGx < 0) {
          rects.push({
            gx0: targetGx - halfXY,
            gy0: targetGy - halfXY,
            cols: -deltaGx,
            rows: xy,
          });
          runSdfPass = true;
        }
        if (deltaGy > 0) {
          rects.push({
            gx0: targetGx - halfXY,
            gy0: ring.centerGridY + halfXY,
            cols: xy,
            rows: deltaGy,
          });
          runSdfPass = true;
        } else if (deltaGy < 0) {
          rects.push({
            gx0: targetGx - halfXY,
            gy0: targetGy - halfXY,
            cols: xy,
            rows: -deltaGy,
          });
          runSdfPass = true;
        }

        // 2. Ring-0 localized orographic dirty rect with +-1 cell gradient halo.
        if (ri === 0 && rects.length === 0) {
          if (inputs.oroCoarseCompleted) {
            rects.push({
              gx0: targetGx - halfXY,
              gy0: targetGy - halfXY,
              cols: xy,
              rows: xy,
            });
            runSdfPass = true;
          } else if (inputs.oroHasDirtyRect) {
            const minX = Math.max(targetGx - halfXY, inputs.oroDirtyMinGx - 1);
            const minY = Math.max(targetGy - halfXY, inputs.oroDirtyMinGy - 1);
            const maxX = Math.min(
              targetGx + halfXY - 1,
              inputs.oroDirtyMaxGx + 1,
            );
            const maxY = Math.min(
              targetGy + halfXY - 1,
              inputs.oroDirtyMaxGy + 1,
            );
            if (maxX >= minX && maxY >= minY) {
              rects.push({
                gx0: minX,
                gy0: minY,
                cols: maxX - minX + 1,
                rows: maxY - minY + 1,
              });
              runSdfPass = true;
            }
          }
        }

        // 3. Amortized alternating 16-row rolling stripe for wind/weather updates.
        if (
          rects.length === 0 &&
          !inputs.deferRollingStripe &&
          !stripeConsumedThisFrame &&
          ring.pendingDynamicSweep &&
          ri === this._nextStripeRing &&
          inputs.nowMs - this._lastStripeTimeMs >=
            CLOUD_CLIPMAP_STRIPE_INTERVAL_MS
        ) {
          const rowStart = ring.sweepRow;
          const rows = Math.min(CLOUD_CLIPMAP_STRIPE_ROWS, xy - rowStart);
          rects.push({
            gx0: targetGx - halfXY,
            gy0: targetGy - halfXY + rowStart,
            cols: xy,
            rows,
          });
          const nextRow = rowStart + rows;
          if (nextRow >= xy) {
            ring.sweepRow = 0;
            ring.pendingDynamicSweep = false;
            completedDynamicSweep = true;
            advanceDynamicKey = true;
          } else {
            ring.sweepRow = nextRow;
          }
          stripeConsumedThisFrame = true;
          this._lastStripeTimeMs = inputs.nowMs;
          this._nextStripeRing = ri === 0 ? 1 : 0;
          // Refresh metric SDF when a stripe lands (paced >= 100 ms so avg stays low).
          runSdfPass = true;
        }
      }

      if (rects.length > 0) {
        plans.push({
          ringIndex: ri,
          targetGx,
          targetGy,
          rects,
          markInitialized: true,
          advanceHardKey,
          advanceDynamicKey,
          completedDynamicSweep,
        });
      } else if (
        ring.pendingDynamicSweep &&
        !stripeConsumedThisFrame &&
        ri === this._nextStripeRing &&
        !rings[ri === 0 ? 1 : 0].pendingDynamicSweep
      ) {
        // Keep turn on the only ring that needs work.
        this._nextStripeRing = ri;
      } else if (
        !ring.pendingDynamicSweep &&
        ri === this._nextStripeRing &&
        rings[ri === 0 ? 1 : 0].pendingDynamicSweep
      ) {
        // Hand turn immediately to the sibling ring that has pending stripe work.
        this._nextStripeRing = ri === 0 ? 1 : 0;
      }
    }

    return {
      ringPlans: plans,
      anyRingUpdated: plans.length > 0,
      runSdfPass: runSdfPass && plans.length > 0,
    };
  }
}
