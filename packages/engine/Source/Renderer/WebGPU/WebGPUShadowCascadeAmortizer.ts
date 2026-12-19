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

/**
 * The frame request a kept far layer pushes onto `FrameState#afterRender`.
 * One stable function, so `afterRender.includes` can recognise it.
 */
const requestAnotherFrame = (): boolean => true;

export class WebGPUShadowCascadeAmortizer {
  private readonly _states = new Map<number, CascadeAmortizerState>();
  private _enabled: boolean;
  private _cascade2Interval: number;
  private _cascade3Interval: number;
  private _maxCameraDeltaSq: number;
  private _maxSunCosDelta: number;
  // Every far layer must have been drawn at or after this frame before the
  // amortizer stops asking for frames.
  private _settleFromFrame = Number.NEGATIVE_INFINITY;
  // The last frame that asked for the frame after it, and the last frame
  // whose origin `beginFrame` classified.
  private _requestedAtFrame = Number.NaN;
  private _classifiedFrame = Number.NaN;
  // How many frames in a row the amortizer has asked for since the last frame
  // it did not ask for, and the most it asks for.
  private _requestedRun = 0;
  private readonly _maxRequestedRun: number;
  // The casters' bounds signature, and the frame it was taken on.
  private _castersSignature = Number.NaN;
  private _signatureFrame = Number.NaN;

  constructor(options?: CascadeAmortizerOptions) {
    this._enabled = options?.enabled ?? true;
    this._cascade2Interval = Math.max(1, options?.cascade2Interval ?? 2);
    this._cascade3Interval = Math.max(1, options?.cascade3Interval ?? 4);
    // One settle from the last frame the amortizer did not ask for, plus one
    // more from a caster change seen within that settle.
    this._maxRequestedRun =
      2 * (Math.max(this._cascade2Interval, this._cascade3Interval) - 1);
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

  /**
   * Classifies `frameNumber` before its cascades are evaluated; later calls
   * for the same frame (another view) change nothing and compute nothing.
   * A frame the amortizer did not ask for may follow a change the page made
   * to the casters, so it starts a new settle: a far layer drawn before it
   * owes a redraw. A frame the amortizer asked for computes the casters'
   * bounds signature and starts one only when it differs from the signature
   * the frame that asked for it took.
   *
   * @param frameNumber The frame being encoded.
   * @param casters The frame's cast commands.
   * @param castersSignature Returns a value that changes when the casters'
   *   bounds change (the cast pass hashes each cast command's bounding sphere).
   */
  beginFrame<T>(
    frameNumber: number,
    casters: T,
    castersSignature: (casters: T) => number,
  ): void {
    if (frameNumber === this._classifiedFrame) {
      return;
    }
    this._classifiedFrame = frameNumber;
    if (this._requestedAtFrame !== frameNumber - 1) {
      this._settleFromFrame = frameNumber;
      this._requestedRun = 0;
      return;
    }
    this._requestedRun++;
    // The frame that asked for this one took the signature it is compared with.
    const signature = castersSignature(casters);
    if (signature !== this._castersSignature) {
      this._settleFromFrame = frameNumber;
    }
    this._castersSignature = signature;
    this._signatureFrame = frameNumber;
  }

  /**
   * After the cascades of `frameNumber` are evaluated, asks for the next frame
   * through `afterRender` while a valid far layer was last drawn before the
   * frame that started the current settle (see `beginFrame`).
   *
   * It asks for at most twice one less than the longer cascade interval
   * frames in a row (six with the default intervals), so a page that renders only
   * on request comes to rest at most that many frames after the last frame
   * the amortizer did not ask for, even when a caster moves on every frame
   * rendered. A still scene rests once every far layer has been redrawn since
   * that frame, at most the longer interval less one frame later. A caster
   * change seen within that stretch still gets a full settle inside the
   * limit; one seen later may not, and a far layer drawn before it then shows
   * the old depth until the page next renders.
   *
   * The amortizer cannot tell a frame the page also asked for from one only
   * it asked for. A change the page makes before such a frame that leaves
   * every cast command's bounding sphere as it was (a new pose or material, a
   * style change, a rotation about the sphere's centre, a command without a
   * readable sphere) starts no settle, so a far layer drawn before it can show
   * the old depth until the page next renders: it does unless the settle
   * still running happens to redraw that layer.
   *
   * The requests change no decision `evaluateCascade` makes, so a page that
   * renders every frame draws exactly the frames it would without them.
   *
   * @param frameNumber The frame being encoded.
   * @param cascadeCount The number of cascades the host draws.
   * @param afterRender The frame state's after-render callbacks, if any.
   * @param casters The frame's cast commands.
   * @param castersSignature As for `beginFrame`; called only when the next
   *   frame is asked for, to give that frame its comparison.
   * @returns Whether the next frame was asked for.
   */
  requestFramesUntilSettled<T>(
    frameNumber: number,
    cascadeCount: number,
    afterRender: Array<() => boolean> | null | undefined,
    casters: T,
    castersSignature: (casters: T) => number,
  ): boolean {
    if (!afterRender || this._requestedRun >= this._maxRequestedRun) {
      return false;
    }
    let owed = false;
    for (let ci = 2; ci < cascadeCount && !owed; ci++) {
      const state = this._states.get(ci);
      owed =
        state !== undefined &&
        state.valid &&
        state.lastRenderedFrame < this._settleFromFrame;
    }
    if (!owed) {
      return false;
    }
    if (this._signatureFrame !== frameNumber) {
      this._castersSignature = castersSignature(casters);
      this._signatureFrame = frameNumber;
    }
    this._requestedAtFrame = frameNumber;
    if (!afterRender.includes(requestAnotherFrame)) {
      afterRender.push(requestAnotherFrame);
    }
    return true;
  }

  getStateForSpec(cascadeIndex: number): CascadeAmortizerState | undefined {
    return this._states.get(cascadeIndex);
  }
}

// Scratch for `isCascadeBoxWithin`: the two linear parts (row-major), the
// inverse of the current one, their product and two reference-point NDCs.
const _linearCurrent = new Float64Array(9);
const _linearPinned = new Float64Array(9);
const _inverseCurrent = new Float64Array(9);
const _carry = new Float64Array(9);
const _ndcCurrent = new Float64Array(3);
const _ndcPinned = new Float64Array(3);

function isOrthographic(vp: ArrayLike<number>): boolean {
  return vp[3] === 0 && vp[7] === 0 && vp[11] === 0 && vp[15] === 1;
}

/**
 * Whether the orthographic cascade box drawn with `currentVP` lies inside the
 * box drawn with `pinnedVP`. Both are column-major world-space light VPs with
 * NDC x and y in -1..1 and depth in 0..1. The eight NDC corners of the current
 * box are carried into the pinned box's NDC through one reference point near
 * the boxes (`referenceWC`) and the pinned linear part times the inverse of
 * the current one, so the Earth-scale translations enter only at that point
 * and two bit-identical matrices give corners exactly on the box.
 *
 * @param currentVP This frame's world-space light VP.
 * @param pinnedVP The world-space light VP the kept layer was drawn with.
 * @param referenceWC A world point near both boxes, such as the cascade
 *   sphere centre.
 * @param tolerance Allowed overhang in the pinned box's NDC units.
 */
export function isCascadeBoxWithin(
  currentVP: ArrayLike<number>,
  pinnedVP: ArrayLike<number>,
  referenceWC: ArrayLike<number>,
  tolerance = 1.0e-6,
): boolean {
  if (!isOrthographic(currentVP) || !isOrthographic(pinnedVP)) {
    return false;
  }
  const qx = referenceWC[0];
  const qy = referenceWC[1];
  const qz = referenceWC[2];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      _linearCurrent[row * 3 + col] = currentVP[col * 4 + row];
      _linearPinned[row * 3 + col] = pinnedVP[col * 4 + row];
    }
    _ndcCurrent[row] =
      currentVP[row] * qx +
      currentVP[4 + row] * qy +
      currentVP[8 + row] * qz +
      currentVP[12 + row];
    _ndcPinned[row] =
      pinnedVP[row] * qx +
      pinnedVP[4 + row] * qy +
      pinnedVP[8 + row] * qz +
      pinnedVP[12 + row];
  }

  // Inverse of the current linear part: adjugate over determinant.
  const m = _linearCurrent;
  const c00 = m[4] * m[8] - m[5] * m[7];
  const c01 = m[5] * m[6] - m[3] * m[8];
  const c02 = m[3] * m[7] - m[4] * m[6];
  const det = m[0] * c00 + m[1] * c01 + m[2] * c02;
  if (!(Math.abs(det) > 0)) {
    return false;
  }
  const inv = _inverseCurrent;
  inv[0] = c00 / det;
  inv[1] = (m[2] * m[7] - m[1] * m[8]) / det;
  inv[2] = (m[1] * m[5] - m[2] * m[4]) / det;
  inv[3] = c01 / det;
  inv[4] = (m[0] * m[8] - m[2] * m[6]) / det;
  inv[5] = (m[2] * m[3] - m[0] * m[5]) / det;
  inv[6] = c02 / det;
  inv[7] = (m[1] * m[6] - m[0] * m[7]) / det;
  inv[8] = (m[0] * m[4] - m[1] * m[3]) / det;
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      _carry[row * 3 + col] =
        _linearPinned[row * 3] * inv[col] +
        _linearPinned[row * 3 + 1] * inv[3 + col] +
        _linearPinned[row * 3 + 2] * inv[6 + col];
    }
  }

  for (let corner = 0; corner < 8; corner++) {
    const dx = (corner & 1 ? 1 : -1) - _ndcCurrent[0];
    const dy = (corner & 2 ? 1 : -1) - _ndcCurrent[1];
    const dz = (corner & 4 ? 1 : 0) - _ndcCurrent[2];
    const x = _ndcPinned[0] + _carry[0] * dx + _carry[1] * dy + _carry[2] * dz;
    const y = _ndcPinned[1] + _carry[3] * dx + _carry[4] * dy + _carry[5] * dz;
    const z = _ndcPinned[2] + _carry[6] * dx + _carry[7] * dy + _carry[8] * dz;
    if (
      Math.abs(x) > 1 + tolerance ||
      Math.abs(y) > 1 + tolerance ||
      z < -tolerance ||
      z > 1 + tolerance
    ) {
      return false;
    }
  }
  return true;
}
