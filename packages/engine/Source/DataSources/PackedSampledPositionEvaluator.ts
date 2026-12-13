import {
  Cartesian3,
  defined,
  EncodedCartesian3,
  ExtrapolationType,
  JulianDate,
  LinearApproximation,
} from "@cesium/core";
/**
 * Flat typed-array position sample evaluator (`Float64Array` epoch-offset times
 * and ECEF coordinates plus pre-split RTE `(high, low)` `Float32Array`s).
 *
 * Replaces per-frame `JulianDate.compare` object binary search and `xTable` /
 * `yTable` JavaScript array copying in {@link SampledPositionProperty} with a
 * cache-friendly `Float64Array` `O(log K)` binary search and allocation-free
 * Linear, Lagrange, and Hermite evaluation, plus vectorized `evaluateBatch`.
 *
 * @module PackedSampledPositionEvaluator
 */

export interface InterpolationAlgorithmLike {
  readonly type?: string;
  getRequiredDataPoints(degree: number, inputOrder?: number): number;
  interpolateOrderZero(
    x: number,
    xTable: number[],
    yTable: number[],
    yStride: number,
    result?: number[],
  ): number[];
  interpolate?(
    x: number,
    xTable: number[],
    yTable: number[],
    yStride: number,
    inputOrder: number,
    outputOrder: number,
    result?: number[],
  ): number[];
}

export interface SampledPropertyBackingLike {
  readonly _times: JulianDate[];
  readonly _values: number[];
  readonly _packedLength: number;
  readonly _packedInterpolationLength: number;
  readonly _inputOrder: number;
  readonly _interpolationDegree: number;
  readonly _interpolationAlgorithm: InterpolationAlgorithmLike;
  readonly _forwardExtrapolationType: number;
  readonly _forwardExtrapolationDuration: number;
  readonly _backwardExtrapolationType: number;
  readonly _backwardExtrapolationDuration: number;
}

const scratchEncoded = new EncodedCartesian3();

export class PackedSampledPositionEvaluator {
  readonly epoch: JulianDate;
  readonly sampleCount: number;
  readonly packedLength: number;
  readonly inputOrder: number;
  readonly interpolationDegree: number;
  readonly interpolationAlgorithm: InterpolationAlgorithmLike;
  readonly forwardExtrapolationType: number;
  readonly forwardExtrapolationDuration: number;
  readonly backwardExtrapolationType: number;
  readonly backwardExtrapolationDuration: number;

  /** Monotonic seconds since `epoch` (`length === sampleCount`). */
  readonly timesSeconds: Float64Array;
  /** Packed sample coordinates (and optional derivatives) (`length === sampleCount * packedLength`). */
  readonly values: Float64Array;
  /** Pre-encoded RTE high part (`length === sampleCount * 3`). */
  readonly positionsHigh: Float32Array;
  /** Pre-encoded RTE low part (`length === sampleCount * 3`). */
  readonly positionsLow: Float32Array;

  private _xScratch: number[] = [];
  private _yScratch: number[] = [];
  private _outScratch: number[] = [0, 0, 0, 0, 0, 0];
  private _evaluations = 0;

  constructor(options: {
    epoch: JulianDate;
    timesSeconds: Float64Array;
    values: Float64Array;
    packedLength?: number;
    inputOrder?: number;
    interpolationDegree?: number;
    interpolationAlgorithm?: InterpolationAlgorithmLike;
    forwardExtrapolationType?: number;
    forwardExtrapolationDuration?: number;
    backwardExtrapolationType?: number;
    backwardExtrapolationDuration?: number;
  }) {
    this.epoch = JulianDate.clone(options.epoch);
    this.timesSeconds = options.timesSeconds;
    this.sampleCount = options.timesSeconds.length;
    this.packedLength = options.packedLength ?? 3;
    this.values = options.values;
    this.inputOrder = options.inputOrder ?? 0;
    this.interpolationDegree = options.interpolationDegree ?? 1;
    this.interpolationAlgorithm =
      options.interpolationAlgorithm ??
      (LinearApproximation as unknown as InterpolationAlgorithmLike);
    this.forwardExtrapolationType =
      options.forwardExtrapolationType ?? ExtrapolationType.NONE;
    this.forwardExtrapolationDuration =
      options.forwardExtrapolationDuration ?? 0;
    this.backwardExtrapolationType =
      options.backwardExtrapolationType ?? ExtrapolationType.NONE;
    this.backwardExtrapolationDuration =
      options.backwardExtrapolationDuration ?? 0;

    this.positionsHigh = new Float32Array(this.sampleCount * 3);
    this.positionsLow = new Float32Array(this.sampleCount * 3);
    const posScratch = new Cartesian3();
    for (let i = 0; i < this.sampleCount; i++) {
      const vBase = i * this.packedLength;
      posScratch.x = this.values[vBase];
      posScratch.y = this.values[vBase + 1];
      posScratch.z = this.values[vBase + 2];
      EncodedCartesian3.fromCartesian(posScratch, scratchEncoded);
      const rBase = i * 3;
      this.positionsHigh[rBase] = scratchEncoded.high.x;
      this.positionsHigh[rBase + 1] = scratchEncoded.high.y;
      this.positionsHigh[rBase + 2] = scratchEncoded.high.z;
      this.positionsLow[rBase] = scratchEncoded.low.x;
      this.positionsLow[rBase + 1] = scratchEncoded.low.y;
      this.positionsLow[rBase + 2] = scratchEncoded.low.z;
    }
  }

  static fromSampledProperty(
    prop: SampledPropertyBackingLike,
  ): PackedSampledPositionEvaluator | null {
    const times = prop._times;
    const n = times.length;
    if (n === 0) {
      return null;
    }
    const epoch = times[0];
    const timesSeconds = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      timesSeconds[i] = JulianDate.secondsDifference(times[i], epoch);
    }
    const values = Float64Array.from(prop._values);
    return new PackedSampledPositionEvaluator({
      epoch,
      timesSeconds,
      values,
      packedLength: prop._packedLength,
      inputOrder: prop._inputOrder,
      interpolationDegree: prop._interpolationDegree,
      interpolationAlgorithm: prop._interpolationAlgorithm,
      forwardExtrapolationType: prop._forwardExtrapolationType,
      forwardExtrapolationDuration: prop._forwardExtrapolationDuration,
      backwardExtrapolationType: prop._backwardExtrapolationType,
      backwardExtrapolationDuration: prop._backwardExtrapolationDuration,
    });
  }

  get evaluations(): number {
    return this._evaluations;
  }

  private _binarySearchSeconds(tSec: number): number {
    const arr = this.timesSeconds;
    let lo = 0;
    let hi = arr.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = arr[mid];
      if (v < tSec) {
        lo = mid + 1;
      } else if (v > tSec) {
        hi = mid - 1;
      } else {
        return mid;
      }
    }
    return ~lo;
  }

  evaluateSeconds(tSec: number, result?: Cartesian3): Cartesian3 | undefined {
    const n = this.sampleCount;
    if (n === 0) {
      return undefined;
    }
    this._evaluations++;
    const stride = this.packedLength;
    const vals = this.values;
    const tArr = this.timesSeconds;

    let idx = this._binarySearchSeconds(tSec);
    if (idx >= 0) {
      const out = defined(result) ? result! : new Cartesian3();
      const base = idx * stride;
      out.x = vals[base];
      out.y = vals[base + 1];
      out.z = vals[base + 2];
      return out;
    }

    idx = ~idx;
    if (idx === 0) {
      const diff = tArr[0] - tSec;
      if (
        this.backwardExtrapolationType === ExtrapolationType.NONE ||
        (this.backwardExtrapolationDuration !== 0 &&
          diff > this.backwardExtrapolationDuration)
      ) {
        return undefined;
      }
      if (
        this.backwardExtrapolationType === ExtrapolationType.HOLD ||
        n === 1
      ) {
        const out = defined(result) ? result! : new Cartesian3();
        out.x = vals[0];
        out.y = vals[1];
        out.z = vals[2];
        return out;
      }
    }

    if (idx >= n) {
      idx = n - 1;
      const diff = tSec - tArr[idx];
      if (
        this.forwardExtrapolationType === ExtrapolationType.NONE ||
        (this.forwardExtrapolationDuration !== 0 &&
          diff > this.forwardExtrapolationDuration)
      ) {
        return undefined;
      }
      if (this.forwardExtrapolationType === ExtrapolationType.HOLD || n === 1) {
        const out = defined(result) ? result! : new Cartesian3();
        const base = idx * stride;
        out.x = vals[base];
        out.y = vals[base + 1];
        out.z = vals[base + 2];
        return out;
      }
    }

    if (n < 2) {
      return undefined;
    }

    // Fast allocation-free linear path (degree 1, order 0).
    if (
      this.inputOrder === 0 &&
      (this.interpolationAlgorithm ===
        (LinearApproximation as unknown as InterpolationAlgorithmLike) ||
        this.interpolationAlgorithm.type === "Linear")
    ) {
      const i1 = Math.min(Math.max(idx, 1), n - 1);
      const i0 = i1 - 1;
      const t0 = tArr[i0];
      const t1 = tArr[i1];
      const span = t1 - t0;
      const u = span !== 0 ? (tSec - t0) / span : 0;
      const b0 = i0 * stride;
      const b1 = i1 * stride;
      const out = defined(result) ? result! : new Cartesian3();
      out.x = vals[b0] + (vals[b1] - vals[b0]) * u;
      out.y = vals[b0 + 1] + (vals[b1 + 1] - vals[b0 + 1]) * u;
      out.z = vals[b0 + 2] + (vals[b1 + 2] - vals[b0 + 2]) * u;
      return out;
    }

    // General polynomial window path (Lagrange / Hermite) reusing scratch tables.
    const numPoints = Math.min(
      this.interpolationAlgorithm.getRequiredDataPoints(
        this.interpolationDegree,
        this.inputOrder,
      ),
      n,
    );
    const degree = numPoints - 1;
    if (degree < 1) {
      return undefined;
    }

    let firstIndex = Math.max(0, idx - ((degree / 2) | 0) - 1);
    let lastIndex = firstIndex + degree;
    if (lastIndex > n - 1) {
      lastIndex = n - 1;
      firstIndex = Math.max(0, lastIndex - degree);
    }
    const windowLen = lastIndex - firstIndex + 1;
    const xTable = this._xScratch;
    const yTable = this._yScratch;
    xTable.length = windowLen;
    yTable.length = windowLen * stride;

    const refT = tArr[lastIndex];
    for (let i = 0; i < windowLen; i++) {
      xTable[i] = tArr[firstIndex + i] - refT;
      const srcBase = (firstIndex + i) * stride;
      const dstBase = i * stride;
      for (let c = 0; c < stride; c++) {
        yTable[dstBase + c] = vals[srcBase + c];
      }
    }

    const x = tSec - refT;
    let interpOut: number[];
    if (
      this.inputOrder === 0 ||
      typeof this.interpolationAlgorithm.interpolate !== "function"
    ) {
      interpOut = this.interpolationAlgorithm.interpolateOrderZero(
        x,
        xTable,
        yTable,
        stride,
        this._outScratch,
      );
    } else {
      const yStride = Math.floor(stride / (this.inputOrder + 1));
      interpOut = this.interpolationAlgorithm.interpolate(
        x,
        xTable,
        yTable,
        yStride,
        this.inputOrder,
        this.inputOrder,
        this._outScratch,
      );
    }

    const out = defined(result) ? result! : new Cartesian3();
    out.x = interpOut[0];
    out.y = interpOut[1];
    out.z = interpOut[2];
    return out;
  }

  evaluate(time: JulianDate, result?: Cartesian3): Cartesian3 | undefined {
    const tSec = JulianDate.secondsDifference(time, this.epoch);
    return this.evaluateSeconds(tSec, result);
  }

  /**
   * Evaluate a batch of query times (in seconds since `epoch`) into a flat
   * `Float64Array` (`3` floats per query; `NaN` written when out of range).
   */
  evaluateBatch(
    queryTimesSeconds: ArrayLike<number>,
    outPositions?: Float64Array,
  ): Float64Array {
    const m = queryTimesSeconds.length;
    const out =
      outPositions && outPositions.length >= m * 3
        ? outPositions
        : new Float64Array(m * 3);
    const scratch = new Cartesian3();
    for (let i = 0; i < m; i++) {
      const pos = this.evaluateSeconds(queryTimesSeconds[i], scratch);
      const base = i * 3;
      if (pos) {
        out[base] = pos.x;
        out[base + 1] = pos.y;
        out[base + 2] = pos.z;
      } else {
        out[base] = Number.NaN;
        out[base + 1] = Number.NaN;
        out[base + 2] = Number.NaN;
      }
    }
    return out;
  }
}

export default PackedSampledPositionEvaluator;
