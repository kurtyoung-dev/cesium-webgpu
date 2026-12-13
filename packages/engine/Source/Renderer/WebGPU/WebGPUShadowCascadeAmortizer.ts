/// <reference types="@webgpu/types" />
/**
 * Stale-matrix-pinned temporal amortization controller for Cascaded Shadow Map
 * far cascades (`cascadeIndex >= 2`).
 *
 * When a far cascade (`2` or `3`) skips re-rendering on an alternating frame
 * because camera position, sun direction, and vertical exaggeration remained
 * within tolerance, its previously rendered light-space VP matrix & camera
 * split origin stay pinned on the receiver/cast state so receive sampling stays
 * geometry-coherent until the next refresh.
 *
 * @module WebGPUShadowCascadeAmortizer
 */

export interface CascadeAmortizerState {
  cascadeIndex: number;
  lastRenderedFrame: number;
  lastCameraPos: [number, number, number];
  lastSunDir: [number, number, number];
  lastExaggeration: number;
  pinnedViewProjectionRTE: Float32Array;
  pinnedViewProjection: Float32Array;
  valid: boolean;
}

export interface CascadeAmortizeInputs {
  frameNumber: number;
  cascadeIndex: number;
  cameraPositionWC: { x: number; y: number; z: number };
  sunDirectionWC: { x: number; y: number; z: number };
  verticalExaggeration: number;
  currentViewProjectionRTE: ArrayLike<number>;
  currentViewProjection?: ArrayLike<number>;
  forceRefresh?: boolean;
}

export interface CascadeAmortizerOptions {
  enabled?: boolean;
  cascade2Interval?: number;
  cascade3Interval?: number;
  maxCameraDeltaMeters?: number;
  maxSunCosDelta?: number;
}

export class WebGPUShadowCascadeAmortizer {
  private readonly _states = new Map<number, CascadeAmortizerState>();
  private _enabled: boolean;
  private _cascade2Interval: number;
  private _cascade3Interval: number;
  private _maxCameraDeltaSq: number;
  private _maxSunCosDelta: number;

  constructor(options?: CascadeAmortizerOptions) {
    this._enabled = options?.enabled ?? true;
    this._cascade2Interval = Math.max(1, options?.cascade2Interval ?? 2);
    this._cascade3Interval = Math.max(1, options?.cascade3Interval ?? 4);
    const camDelta = options?.maxCameraDeltaMeters ?? 25.0;
    this._maxCameraDeltaSq = camDelta * camDelta;
    this._maxSunCosDelta = options?.maxSunCosDelta ?? 1.0e-4;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  set enabled(v: boolean) {
    if (this._enabled !== v) {
      this._enabled = v;
      if (!v) {
        this.invalidateAll();
      }
    }
  }

  invalidateAll(): void {
    for (const s of this._states.values()) {
      s.valid = false;
    }
  }

  /**
   * Decides whether `cascadeIndex` needs a fresh cast pass this frame.
   * Near cascades (`0`, `1`) always return `shouldRender: true`. Far cascades
   * (`2`, `3`) reuse their pinned VP matrix for `interval - 1` frames while
   * camera motion, sun rotation, and exaggeration delta stay within threshold.
   */
  evaluateCascade(input: CascadeAmortizeInputs): {
    shouldRender: boolean;
    pinnedViewProjectionRTE: Float32Array | null;
    pinnedViewProjection: Float32Array | null;
  } {
    const ci = input.cascadeIndex;
    if (!this._enabled || ci < 2 || input.forceRefresh) {
      this.recordRender(input);
      return {
        shouldRender: true,
        pinnedViewProjectionRTE: null,
        pinnedViewProjection: null,
      };
    }

    const existing = this._states.get(ci);
    if (!existing || !existing.valid) {
      this.recordRender(input);
      return {
        shouldRender: true,
        pinnedViewProjectionRTE: null,
        pinnedViewProjection: null,
      };
    }

    const interval = ci === 2 ? this._cascade2Interval : this._cascade3Interval;
    const age = input.frameNumber - existing.lastRenderedFrame;
    if (age < 0 || age >= interval) {
      this.recordRender(input);
      return {
        shouldRender: true,
        pinnedViewProjectionRTE: null,
        pinnedViewProjection: null,
      };
    }

    const dx = input.cameraPositionWC.x - existing.lastCameraPos[0];
    const dy = input.cameraPositionWC.y - existing.lastCameraPos[1];
    const dz = input.cameraPositionWC.z - existing.lastCameraPos[2];
    const distSq = dx * dx + dy * dy + dz * dz;
    const sunDot =
      input.sunDirectionWC.x * existing.lastSunDir[0] +
      input.sunDirectionWC.y * existing.lastSunDir[1] +
      input.sunDirectionWC.z * existing.lastSunDir[2];
    const exaggDelta = Math.abs(
      input.verticalExaggeration - existing.lastExaggeration,
    );

    if (
      distSq > this._maxCameraDeltaSq ||
      1.0 - sunDot > this._maxSunCosDelta ||
      exaggDelta > 1.0e-5
    ) {
      this.recordRender(input);
      return {
        shouldRender: true,
        pinnedViewProjectionRTE: null,
        pinnedViewProjection: null,
      };
    }

    return {
      shouldRender: false,
      pinnedViewProjectionRTE: existing.pinnedViewProjectionRTE,
      pinnedViewProjection: existing.pinnedViewProjection,
    };
  }

  private recordRender(input: CascadeAmortizeInputs): void {
    let state = this._states.get(input.cascadeIndex);
    if (!state) {
      state = {
        cascadeIndex: input.cascadeIndex,
        lastRenderedFrame: input.frameNumber,
        lastCameraPos: [0, 0, 0],
        lastSunDir: [0, 0, 1],
        lastExaggeration: 1.0,
        pinnedViewProjectionRTE: new Float32Array(16),
        pinnedViewProjection: new Float32Array(16),
        valid: false,
      };
      this._states.set(input.cascadeIndex, state);
    }
    state.lastRenderedFrame = input.frameNumber;
    state.lastCameraPos[0] = input.cameraPositionWC.x;
    state.lastCameraPos[1] = input.cameraPositionWC.y;
    state.lastCameraPos[2] = input.cameraPositionWC.z;
    state.lastSunDir[0] = input.sunDirectionWC.x;
    state.lastSunDir[1] = input.sunDirectionWC.y;
    state.lastSunDir[2] = input.sunDirectionWC.z;
    state.lastExaggeration = input.verticalExaggeration;
    for (let i = 0; i < 16; i++) {
      state.pinnedViewProjectionRTE[i] =
        input.currentViewProjectionRTE[i] ?? (i % 5 === 0 ? 1 : 0);
      state.pinnedViewProjection[i] = input.currentViewProjection
        ? (input.currentViewProjection[i] ?? 0)
        : state.pinnedViewProjectionRTE[i];
    }
    state.valid = true;
  }

  getStateForSpec(cascadeIndex: number): CascadeAmortizerState | undefined {
    return this._states.get(cascadeIndex);
  }
}
