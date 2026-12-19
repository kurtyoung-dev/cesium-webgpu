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
 * Also creates each ring's update resources and the bind group layouts of the
 * update and metric SDF compute passes.
 *
 * @module WebGPUCloudClipmapAdvection
 * @private
 */

export const CLOUD_CLIPMAP_STRIPE_ROWS = 16;
export const CLOUD_CLIPMAP_STRIPE_INTERVAL_MS = 100.0;
export const CLOUD_CLIPMAP_HARD_STAGGER_MS = 90.0;
export const CLOUD_CLIPMAP_SDF_PARAM_BYTES = 48;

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
  sweepKey?: string;
  windMin?: number;
  windMax?: number;
  pendingDynamicSweep: boolean;
  pendingHardRefresh: boolean;
  refillActive?: boolean;
  refillRow?: number;
  refillCenterX?: number;
  refillCenterY?: number;
  refillHardKey?: string;
  refillDynamicKey?: string;
}

/** Active 3-bit wind channel mask derived from clipmap `grid[60..62]` weights. @private */
export function computeCloudSdfWindMaskBits(grid: Float32Array): number {
  const bits =
    (grid[60] > 0 ? 1 : 0) | (grid[61] > 0 ? 2 : 0) | (grid[62] > 0 ? 4 : 0);
  return bits === 0 ? 7 : bits;
}

/** Pack 48B CloudClipmapSdf uniform words and return the active 3-bit wind mask. @private */
export function packCloudSdfParams(
  sdfI32: Int32Array,
  sdfF32: Float32Array,
  r0: CloudClipmapRingScheduleState,
  r1: CloudClipmapRingScheduleState,
  halfXY: number,
  brick0M: number,
  brick1M: number,
  maxHeightM: number,
  warpExp: number,
  grid: Float32Array,
): number {
  sdfI32[0] = Math.floor((r0.centerGridX - halfXY) / 4);
  sdfI32[1] = Math.floor((r0.centerGridY - halfXY) / 4);
  sdfI32[2] = Math.floor((r1.centerGridX - halfXY) / 4);
  sdfI32[3] = Math.floor((r1.centerGridY - halfXY) / 4);
  sdfF32[4] = brick0M;
  sdfF32[5] = brick1M;
  sdfF32[6] = maxHeightM;
  sdfF32[7] = warpExp;
  const maskBits = computeCloudSdfWindMaskBits(grid);
  if (sdfF32.length >= 12) {
    sdfF32[8] = (maskBits & 1) !== 0 ? 1.0 : 0.0;
    sdfF32[9] = (maskBits & 2) !== 0 ? 1.0 : 0.0;
    sdfF32[10] = (maskBits & 4) !== 0 ? 1.0 : 0.0;
    sdfF32[11] = 0.0;
  }
  return maskBits;
}

/** Atomically reset one ring's initialization, rolling-refill, and wind bounds. @private */
export function resetCloudClipmapRing(
  ring: CloudClipmapRingScheduleState,
  clearKeys: boolean,
): void {
  ring.initialized = false;
  ring.refillActive = false;
  ring.refillRow = 0;
  ring.windMin = undefined;
  ring.windMax = undefined;
  if (clearKeys) {
    ring.lastHardKey = "";
    ring.lastDynamicKey = "";
    ring.sweepRow = 0;
    ring.sweepKey = undefined;
    ring.pendingDynamicSweep = false;
    ring.pendingHardRefresh = false;
  }
}

/** Atomically reset every ring in the clipmap. @private */
export function resetCloudClipmapRings(
  rings: readonly CloudClipmapRingScheduleState[],
  clearKeys: boolean,
): void {
  for (const ring of rings) {
    resetCloudClipmapRing(ring, clearKeys);
  }
}

function hasWrittenCloudRows(ring: CloudClipmapRingScheduleState): boolean {
  return (
    ring.initialized || Boolean(ring.refillActive && (ring.refillRow ?? 0) > 0)
  );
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
  readonly resumingGrid?: boolean;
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

const WIND_SPACING_M = 180;

function windSlot(index: number): number {
  return ((index % 3) + 3) % 3;
}

/**
 * Store three Earth-fixed evaluations in rotating slots. Adjacent sets
 * [k-1,k,k+1] and [k,k+1,k+2] agree on both endpoints of the active
 * segment, even across a trilinear footprint spanning two stripe ages.
 * @private
 */
export class CloudColumnWind {
  readonly positions = new Float32Array(3);
  center = 0;
  private _origin = 0;
  private _previous = 0;
  private _lastWallMs: number | undefined = undefined;
  private _lastRawDistance = 0;
  private _effectiveDistance = 0;

  /** True while fast playback keeps the columns behind the scene clock. */
  get limited(): boolean {
    return this._effectiveDistance !== this._lastRawDistance;
  }

  get centerMeters(): number {
    return this.positions[windSlot(this.center)];
  }

  advance(
    distance: number,
    rings: readonly CloudClipmapRingScheduleState[],
    grid: Float32Array,
    wallNowMs?: number,
  ): void {
    const allUninitialized = rings.every((ring) => !hasWrittenCloudRows(ring));
    let effectiveDistance = distance;
    if (allUninitialized) {
      // Keep the first visible sample and large seeks exact.
      this._origin = distance;
      this._previous = 0;
      this.center = 0;
      this._lastWallMs = wallNowMs;
      this._lastRawDistance = distance;
      this._effectiveDistance = distance;
    } else if (typeof wallNowMs === "number") {
      if (this._lastWallMs === undefined) {
        this._lastWallMs = wallNowMs;
        this._lastRawDistance = distance;
        this._effectiveDistance = distance;
      } else {
        const dtWallMs = wallNowMs - this._lastWallMs;
        const rawDelta = distance - this._lastRawDistance;
        const absDelta = Math.abs(rawDelta);
        const windRateMps =
          dtWallMs > 1.0 ? (absDelta * 1000.0) / dtWallMs : 0.0;
        // Under continuous fast-clock playback (>= 110 m/s, excluding manual
        // timeline teleports >= 4000 m), cap per-frame column wind progression
        // below the rolling-stripe overlap speed (180 m / 1.6 s = 112.5 m/s)
        // so 600x playback advects smoothly without triggering full 3D rebuilds.
        if (windRateMps > 110.0 && absDelta < 4000.0) {
          const maxStep = 95.0 * Math.min(Math.max(dtWallMs, 0.0) * 0.001, 0.1);
          this._effectiveDistance +=
            Math.sign(rawDelta) * Math.min(absDelta, maxStep);
        } else {
          this._effectiveDistance = distance;
        }
        this._lastWallMs = wallNowMs;
        this._lastRawDistance = distance;
      }
      effectiveDistance = this._effectiveDistance;
    }
    let phase = (effectiveDistance - this._origin) / WIND_SPACING_M;
    for (const ring of rings) {
      // A deferred sweep, reversal or clock jump can outrun the overlap.
      // Refill before a recycled channel could receive nonzero weight.
      if (
        phase < (ring.windMin ?? -Infinity) ||
        phase > (ring.windMax ?? Infinity)
      ) {
        resetCloudClipmapRing(ring, false);
      }
    }
    // When playback stops, the capped wind can jump past the entire
    // three-sample span. Both rings already need a refill. Evaluate the
    // destination directly, just as for a seek that cleared them up front.
    if (
      Math.abs(phase - this._previous) > 2 &&
      rings.every((ring) => !hasWrittenCloudRows(ring))
    ) {
      for (const ring of rings) {
        ring.refillActive = false;
        ring.refillRow = 0;
        ring.windMin = undefined;
        ring.windMax = undefined;
      }
      this._origin = effectiveDistance;
      this.center = 0;
      phase = 0;
    }
    const left = Math.floor(phase);
    const fraction = phase - left;
    if (phase !== this._previous) {
      // Start filling the next slot as soon as its predecessor has zero weight.
      this.center = phase > this._previous ? Math.ceil(phase) : left;
      this._previous = phase;
    }
    for (let offset = -1; offset <= 1; ++offset) {
      const i = this.center + offset;
      this.positions[windSlot(i)] = this._origin + i * WIND_SPACING_M;
    }
    grid.fill(0, 60, 63);
    grid[60 + windSlot(left)] = 1 - fraction;
    grid[60 + windSlot(left + 1)] = fraction;
  }

  record(ring: CloudClipmapRingScheduleState, complete: boolean): void {
    const lo = this.center - 1;
    const hi = this.center + 1;
    ring.windMin = complete ? lo : Math.max(lo, ring.windMin ?? lo);
    ring.windMax = complete ? hi : Math.min(hi, ring.windMax ?? hi);
  }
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

    const anyRefillWasActive = Boolean(
      rings[0].refillActive || rings[1].refillActive,
    );
    const ringMeta = ([0, 1] as const).map((ri) => {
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
      const staleOnReturn = Boolean(
        inputs.resumingGrid &&
        (ring.pendingHardRefresh ||
          (!anyRefillWasActive && ring.pendingDynamicSweep)),
      );
      const oroFull = ri === 0 && inputs.oroCoarseCompleted;
      const mustFullNow =
        !ring.initialized || teleported || staleOnReturn || oroFull;
      return { targetGx, targetGy, deltaGx, deltaGy, oroFull, mustFullNow };
    });

    // Godot SDFGI / RTXGI-DDGI amortized rolling 16-row refill when resuming
    // from orbital pause (`u[19] === 0`): keeps grid hidden while refilling
    // at <= 1,024 WGs/frame (~0.29 ms) instead of 16,384 WGs in one frame.
    if (inputs.resumingGrid) {
      const ring1WillRefill = Boolean(
        rings[1].refillActive || ringMeta[1].mustFullNow,
      );
      for (const ri of [0, 1] as const) {
        const ring = rings[ri];
        const meta = ringMeta[ri];
        if (ring.refillActive) {
          const rowStart = ring.refillRow ?? 0;
          if (rowStart === 0) {
            ring.refillCenterX = meta.targetGx;
            ring.refillCenterY = meta.targetGy;
            ring.refillHardKey = inputs.hardKey;
            ring.refillDynamicKey = inputs.dynamicKey;
            ring.windMin = undefined;
            ring.windMax = undefined;
            ring.pendingHardRefresh = false;
            ring.pendingDynamicSweep = false;
          } else {
            const lockedCx = ring.refillCenterX ?? meta.targetGx;
            const lockedCy = ring.refillCenterY ?? meta.targetGy;
            const outOfWindow =
              Math.abs(meta.targetGx - lockedCx) >= halfXY ||
              Math.abs(meta.targetGy - lockedCy) >= halfXY;
            const oroDirtyOverlap =
              ri === 0 &&
              inputs.oroHasDirtyRect &&
              inputs.oroDirtyMinGy - 1 < lockedCy - halfXY + rowStart &&
              inputs.oroDirtyMaxGy + 1 >= lockedCy - halfXY;
            if (
              ring.pendingHardRefresh ||
              ring.refillHardKey !== inputs.hardKey ||
              meta.oroFull ||
              outOfWindow ||
              oroDirtyOverlap
            ) {
              ring.refillRow = 0;
              ring.refillCenterX = meta.targetGx;
              ring.refillCenterY = meta.targetGy;
              ring.refillHardKey = inputs.hardKey;
              ring.refillDynamicKey = inputs.dynamicKey;
              ring.windMin = undefined;
              ring.windMax = undefined;
              ring.pendingHardRefresh = false;
              ring.pendingDynamicSweep = false;
            } else if (ring.refillDynamicKey !== inputs.dynamicKey) {
              ring.refillDynamicKey = undefined;
            }
          }
          ring.initialized = false;
        } else if (
          meta.mustFullNow ||
          (ri === 0 && inputs.oroHasDirtyRect && ring1WillRefill)
        ) {
          ring.initialized = false;
          ring.refillActive = true;
          ring.refillRow = 0;
          ring.refillCenterX = meta.targetGx;
          ring.refillCenterY = meta.targetGy;
          ring.refillHardKey = inputs.hardKey;
          ring.refillDynamicKey = inputs.dynamicKey;
          ring.windMin = undefined;
          ring.windMax = undefined;
          ring.pendingHardRefresh = false;
          ring.pendingDynamicSweep = false;
          ring.sweepRow = 0;
          ring.sweepKey = undefined;
        }
      }

      const activeRi: 0 | 1 | null =
        rings[0].refillActive && (rings[0].refillRow ?? 0) > 0
          ? 0
          : rings[1].refillActive && (rings[1].refillRow ?? 0) > 0
            ? 1
            : rings[0].refillActive
              ? 0
              : rings[1].refillActive
                ? 1
                : null;
      if (activeRi !== null) {
        const ring = rings[activeRi];
        const meta = ringMeta[activeRi];
        const rowStart = ring.refillRow ?? 0;
        const lockedCx = ring.refillCenterX ?? meta.targetGx;
        const lockedCy = ring.refillCenterY ?? meta.targetGy;
        const rows = Math.min(CLOUD_CLIPMAP_STRIPE_ROWS, xy - rowStart);
        const nextRow = rowStart + rows;
        const done = nextRow >= xy;
        let advanceDynamicKey = false;
        if (done) {
          ring.refillActive = false;
          ring.refillRow = 0;
          advanceDynamicKey = ring.refillDynamicKey === inputs.dynamicKey;
          if (!advanceDynamicKey) {
            ring.pendingDynamicSweep = true;
            ring.lastDynamicKey = "";
          }
        } else {
          ring.refillRow = nextRow;
        }
        const sibling = rings[activeRi === 0 ? 1 : 0];
        const siblingReady = sibling.initialized && !sibling.refillActive;
        plans.push({
          ringIndex: activeRi,
          targetGx: lockedCx,
          targetGy: lockedCy,
          rects: [
            {
              gx0: lockedCx - halfXY,
              gy0: lockedCy - halfXY + rowStart,
              cols: xy,
              rows,
            },
          ],
          markInitialized: done,
          advanceHardKey: done,
          advanceDynamicKey,
          completedDynamicSweep: done && advanceDynamicKey,
        });
        return {
          ringPlans: plans,
          anyRingUpdated: true,
          runSdfPass: done && siblingReady,
        };
      }
    }

    for (let ri = 0 as 0 | 1; ri < 2; ri = (ri + 1) as 0 | 1) {
      const ring = rings[ri];
      const { targetGx, targetGy, deltaGx, deltaGy, mustFullNow } =
        ringMeta[ri];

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
        ring.refillActive = false;
        ring.refillRow = 0;
        ring.windMin = undefined;
        ring.windMax = undefined;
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

        // An interior height change needs its gradient halo even on frames
        // where the camera brings in both edge strips.
        if (ri === 0 && inputs.oroHasDirtyRect) {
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
          // Do not restart at row zero while scrubbing. Finish in order, then
          // catch up once the wind and weather have held for a whole sweep.
          if (rowStart === 0) {
            ring.sweepKey = inputs.dynamicKey;
          } else if (ring.sweepKey !== inputs.dynamicKey) {
            ring.sweepKey = undefined;
          }
          const rows = Math.min(CLOUD_CLIPMAP_STRIPE_ROWS, xy - rowStart);
          // Sweep physical rows once even if the center moved since the
          // preceding stripe. Split only where the current window wraps.
          const offset = (((rowStart - targetGy) % xy) + xy) % xy;
          const first = Math.min(rows, xy - offset);
          const gx0 = targetGx - halfXY;
          const gy0 = targetGy - halfXY;
          rects.push({ gx0, gy0: gy0 + offset, cols: xy, rows: first });
          if (first < rows) {
            rects.push({ gx0, gy0, cols: xy, rows: rows - first });
          }
          const nextRow = rowStart + rows;
          if (nextRow >= xy) {
            ring.sweepRow = 0;
            advanceDynamicKey = ring.sweepKey === inputs.dynamicKey;
            ring.pendingDynamicSweep = !advanceDynamicKey;
            if (!advanceDynamicKey) {
              // Also invalidate a partial excursion that returned to its start.
              ring.lastDynamicKey = "";
            }
            completedDynamicSweep = true;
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
        // Camera and terrain writes can replace an already swept row.
        if (ring.sweepRow !== 0 && ring.sweepKey !== inputs.dynamicKey) {
          ring.sweepKey = undefined;
        }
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

export const CLOUD_CLIPMAP_UPDATE_PARAM_BYTES = 144; // 9 x vec4 (+ orographicBounds)

/** One clipmap ring: its schedule state and its update pass resources. @private */
export interface CloudClipmapRingState extends CloudClipmapRingScheduleState {
  readonly updateUniformBuffers: GPUBuffer[];
  readonly updateUniformF32: Float32Array;
  readonly updateUniformI32: Int32Array;
  updateBindGroups: (GPUBindGroup | null)[];
  updateWeatherView: GPUTextureView | null;
  updateShapeView: GPUTextureView | null;
}

/** Creates a ring's update uniform buffers, one per dispatch slot. @private */
export function createCloudClipmapRing(
  device: GPUDevice,
  index: number,
  cellSizeM: number,
): CloudClipmapRingState {
  // Each dispatch needs independent parameters until the encoder submits.
  // Only the inner ring can add a terrain halo to two camera strips.
  const updateUniformBuffers = Array.from(
    { length: index === 0 ? 3 : 2 },
    (_, slot) =>
      device.createBuffer({
        label: `CloudClipmapUpdate Ring ${index} UB ${slot}`,
        size: CLOUD_CLIPMAP_UPDATE_PARAM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
  );
  const buf = new ArrayBuffer(CLOUD_CLIPMAP_UPDATE_PARAM_BYTES);
  return {
    cellSizeM,
    updateUniformBuffers,
    updateUniformF32: new Float32Array(buf),
    updateUniformI32: new Int32Array(buf),
    updateBindGroups: updateUniformBuffers.map((): null => null),
    updateWeatherView: null,
    updateShapeView: null,
    initialized: false,
    centerGridX: 0,
    centerGridY: 0,
    lastHardKey: "",
    lastDynamicKey: "",
    sweepRow: 0,
    pendingDynamicSweep: false,
    pendingHardRefresh: false,
  };
}

/**
 * The update pass bind group of one ring slot. A slot's bind groups are
 * rebuilt when the weather or shape view changes.
 * @private
 */
export function getOrCreateCloudClipmapUpdateBindGroup(
  device: GPUDevice,
  layout: GPUBindGroupLayout,
  atlasStorageView: GPUTextureView,
  heightBuffer: GPUBuffer,
  ring: CloudClipmapRingState,
  slot: number,
  weatherView: GPUTextureView,
  weatherSampler: GPUSampler,
  shapeView: GPUTextureView,
  noiseSampler: GPUSampler,
): GPUBindGroup {
  if (
    ring.updateWeatherView !== weatherView ||
    ring.updateShapeView !== shapeView
  ) {
    ring.updateBindGroups.fill(null);
    ring.updateWeatherView = weatherView;
    ring.updateShapeView = shapeView;
  }
  const existing = ring.updateBindGroups[slot];
  if (existing) {
    return existing;
  }
  const created = device.createBindGroup({
    label: `CloudClipmapUpdate BG slot ${slot}`,
    layout,
    entries: [
      { binding: 0, resource: { buffer: ring.updateUniformBuffers[slot] } },
      { binding: 1, resource: weatherView },
      { binding: 2, resource: weatherSampler },
      { binding: 3, resource: shapeView },
      { binding: 4, resource: noiseSampler },
      { binding: 5, resource: atlasStorageView },
      { binding: 6, resource: { buffer: heightBuffer } },
    ],
  });
  ring.updateBindGroups[slot] = created;
  return created;
}

/** The bind group layout of the clipmap voxel update pass. @private */
export function createCloudClipmapUpdateLayout(
  device: GPUDevice,
): GPUBindGroupLayout {
  return device.createBindGroupLayout({
    label: "CloudClipmapUpdate Compute BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { viewDimension: "2d-array" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        sampler: { type: "filtering" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        texture: { viewDimension: "3d" },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.COMPUTE,
        sampler: { type: "filtering" },
      },
      {
        binding: 5,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: {
          access: "write-only",
          format: "rgba8unorm",
          viewDimension: "3d",
        },
      },
      {
        binding: 6,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "read-only-storage" },
      },
    ],
  });
}

/** The bind group layout of the four metric SDF passes. @private */
export function createCloudClipmapSdfLayout(
  device: GPUDevice,
): GPUBindGroupLayout {
  return device.createBindGroupLayout({
    label: "CloudClipmapSdf Compute BGL",
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: "uniform" },
      },
      {
        binding: 1,
        visibility: GPUShaderStage.COMPUTE,
        texture: { viewDimension: "3d" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        storageTexture: {
          access: "write-only",
          format: "rgba8unorm",
          viewDimension: "3d",
        },
      },
    ],
  });
}
