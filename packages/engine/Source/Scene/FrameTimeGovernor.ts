/**
 * A frame-time governor: a pure, backend-neutral controller that moves an
 * integer quality level on an ordered ladder (0 is the cheapest) toward a
 * frame-time target.
 *
 * The caller feeds one new measurement per {@link FrameTimeGovernor#update}
 * (a GPU frame span where timestamp queries exist, else a CPU frame interval)
 * and applies the returned level to whatever the ladder stands for. The
 * governor owns no clock, no device and no scene state, so a scripted trace
 * drives it from Node exactly as a page does. It does not deduplicate: a
 * caller that reads a cached measurement must call only when it is new.
 *
 * The control law:
 *
 * - The signal is the interquartile mean of the last `historySize` valid
 *   samples (the middle half, so a burst shorter than a quarter of the window
 *   and a two-valued alternation are both averaged, not followed), and no
 *   decision is taken on fewer than `minSamples` of them. The window is at
 *   most `MAX_HISTORY_SIZE` (31) samples, so an update costs a bounded sort.
 * - Hysteresis: the level drops when the signal exceeds `target * downThreshold`
 *   and rises only when it is below `target * upThreshold`; between the two it
 *   holds. Drops wait `downCooldownMs` after a change. Rises wait
 *   `upCooldownMs`, or, at a level the governor has dropped from, that
 *   level's last back-off when it is longer, so a level that has failed must
 *   hold before the level above it is tried.
 * - A panic path drops one level after `panicSampleCount` consecutive samples
 *   above `target * panicThreshold`, without waiting for the signal. Three
 *   such frames in a row are enough, so a multi-frame hitch the ladder cannot
 *   remove still drops a level.
 * - Samples measured before a change are discarded. With frame indices on the
 *   sample (`frameIndex`, `nextFrameIndex`) a sample is stale exactly when it
 *   timed a frame drawn before the change; without them the next
 *   `settleSamples` samples are discarded, which covers a readback latency of
 *   that many samples and no more.
 * - One level per update. A rise may carry a predicted frame time for the next
 *   level; it is refused when the prediction does not fit the target.
 * - A drop holds the level it left out for a back-off. The back-off doubles,
 *   up to `backoffMaxMs`, when the drop comes within
 *   `max(revertWindowMs, 2 * that level's last back-off)` of the rise into
 *   the level, or within `2 * backoffMaxMs` of the previous drop from it;
 *   otherwise it is `backoffBaseMs`. A level that keeps failing is therefore
 *   retried at most once per back-off, which grows to the cap and stays there:
 *   the retries never stop, they only become rare.
 * - A ceiling (for example an altitude band) caps the level. While the level
 *   sits at the ceiling it follows the ceiling down at once, and up at once
 *   through the levels above it, stopping below the first level the governor
 *   has dropped from, unless a measured rise into that level has since held
 *   for its failed-rise window. So a follow never passes a level that failed
 *   into a costlier one it has not tried; a failed level is re-entered only by
 *   a measured rise, which the hold-out and the prediction gate. A follow
 *   upward counts as a rise.
 * - A sample more than `gapResetMs` after the previous one (a hidden tab, an
 *   idle render loop) clears the history but keeps the level. A sample time
 *   more than `backwardToleranceMs` before the previous sample or the last
 *   change starts a new time base: history, cooldowns and hold-out times are
 *   cleared, the record of which levels were dropped from is kept. A
 *   non-finite time given to {@link FrameTimeGovernor#setCeiling} is taken as
 *   the time of the last sample.
 *
 * So the level equals the ceiling on every frame for as long as neither drop
 * path fires; once one fires, the ceiling's level returns only through a
 * measured rise.
 *
 * @module FrameTimeGovernor
 */

/** Construction options; every field except `levelCount` has a default. */
export interface FrameTimeGovernorOptions {
  /** Number of levels on the ladder, at least 1. */
  levelCount: number;
  /** The frame time the governor steers to, in milliseconds. Default 33.3. */
  targetFrameTimeMs?: number;
  /** The ceiling at construction; default the top level. */
  ceiling?: number;
  /** The level at construction, clamped to the ceiling; default the ceiling. */
  initialLevel?: number;
  /** Signal above `target * downThreshold` steps down. Default 1.1. */
  downThreshold?: number;
  /** Signal below `target * upThreshold` may step up. Default 0.6. */
  upThreshold?: number;
  /** A predicted next-level time above `target * upPredictLimit` refuses the rise. Default 0.95. */
  upPredictLimit?: number;
  /** Raw samples above `target * panicThreshold` count toward a panic drop. Default 1.5. */
  panicThreshold?: number;
  /** Consecutive panic samples that drop a level at once. Default 3. */
  panicSampleCount?: number;
  /** Samples the signal is taken over, at most 31. Default 15. */
  historySize?: number;
  /** Valid samples needed before the signal is trusted. Default 5. */
  minSamples?: number;
  /** Samples discarded after a change when samples carry no frame index. Default 4. */
  settleSamples?: number;
  /** Least time between a change and a down-step, in ms. Default 500. */
  downCooldownMs?: number;
  /** Least time between a change and an up-step, in ms. Default 3000. */
  upCooldownMs?: number;
  /** A gap longer than this between samples clears the history, in ms. Default 1000. */
  gapResetMs?: number;
  /** A time running backward by more than this starts a new time base, in ms. Default 100. */
  backwardToleranceMs?: number;
  /** Least window after a rise in which a drop counts as a failed rise, in ms. Default 10000. */
  revertWindowMs?: number;
  /** First hold-out after a drop, in ms. Default 15000. */
  backoffBaseMs?: number;
  /** Longest hold-out, in ms. Default 240000. */
  backoffMaxMs?: number;
}

/** One measurement handed to {@link FrameTimeGovernor#update}. */
export interface FrameTimeSample {
  /** Monotonic time of the measurement, in ms. */
  timeMs: number;
  /** Measured frame time, in ms; zero, negative or non-finite is no sample. */
  frameTimeMs: number;
  /** Optional predicted frame time at the next level up, in ms. */
  predictedUpFrameTimeMs?: number;
  /** Optional index of the frame this measurement timed. */
  frameIndex?: number;
  /** Optional index of the first frame that will draw at the level this update returns. */
  nextFrameIndex?: number;
}

/** Why an update left the level where it is, or moved it. */
export type FrameTimeDecisionReason =
  | "invalid"
  | "settle"
  | "warmup"
  | "hold"
  | "down"
  | "panic"
  | "up"
  | "up-refused";

/** The outcome of one {@link FrameTimeGovernor#update}. */
export interface FrameTimeDecision {
  level: number;
  /** -1 for a drop, 1 for a rise, 0 for none. */
  direction: number;
  reason: FrameTimeDecisionReason;
  /** The signal the decision read, or `undefined` when there was none. */
  filteredMs: number | undefined;
}

/** The longest window the signal is taken over, in samples. */
export const MAX_HISTORY_SIZE = 31;

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function wholeCount(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

function finiteOrUndefined(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** Mean of the middle half of the values (the interquartile mean). */
function interquartileMean(values: readonly number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const trim = sorted.length >> 2;
  let sum = 0;
  for (let i = trim; i < sorted.length - trim; i++) {
    sum += sorted[i] ?? 0;
  }
  return sum / Math.max(1, sorted.length - 2 * trim);
}

export class FrameTimeGovernor {
  private readonly _levelCount: number;
  private readonly _target: number;
  private readonly _downThreshold: number;
  private readonly _upThreshold: number;
  private readonly _upPredictLimit: number;
  private readonly _panicThreshold: number;
  private readonly _panicSampleCount: number;
  private readonly _historySize: number;
  private readonly _minSamples: number;
  private readonly _settleSamples: number;
  private readonly _downCooldownMs: number;
  private readonly _upCooldownMs: number;
  private readonly _gapResetMs: number;
  private readonly _backwardToleranceMs: number;
  private readonly _revertWindowMs: number;
  private readonly _backoffBaseMs: number;
  private readonly _backoffMaxMs: number;

  private _level: number;
  private _ceiling: number;
  private _history: number[] = [];
  private _settleRemaining = 0;
  private _firstFreshFrame: number | undefined = undefined;
  private _panicRun = 0;
  private _lastSampleMs = Number.NaN;
  private _lastChangeMs = Number.NEGATIVE_INFINITY;
  private readonly _riseMs: number[];
  private readonly _dropMs: number[];
  private readonly _heldUntilMs: number[];
  private readonly _backoffMs: number[];
  private readonly _followBarred: boolean[];

  constructor(options: FrameTimeGovernorOptions) {
    const count = wholeCount(options.levelCount, 0);
    if (count < 1) {
      throw new RangeError("FrameTimeGovernor needs at least one level");
    }
    this._levelCount = count;
    this._target = positive(options.targetFrameTimeMs, 33.3);
    this._downThreshold = positive(options.downThreshold, 1.1);
    this._upThreshold = Math.min(
      positive(options.upThreshold, 0.6),
      this._downThreshold,
    );
    this._upPredictLimit = positive(options.upPredictLimit, 0.95);
    this._panicThreshold = Math.max(
      positive(options.panicThreshold, 1.5),
      this._downThreshold,
    );
    this._panicSampleCount = Math.max(
      1,
      wholeCount(options.panicSampleCount, 3),
    );
    this._historySize = Math.min(
      MAX_HISTORY_SIZE,
      Math.max(1, wholeCount(options.historySize, 15)),
    );
    this._minSamples = Math.min(
      this._historySize,
      Math.max(1, wholeCount(options.minSamples, 5)),
    );
    this._settleSamples = wholeCount(options.settleSamples, 4);
    this._downCooldownMs = wholeCount(options.downCooldownMs, 500);
    this._upCooldownMs = wholeCount(options.upCooldownMs, 3000);
    this._gapResetMs = positive(options.gapResetMs, 1000);
    this._backwardToleranceMs = wholeCount(options.backwardToleranceMs, 100);
    this._revertWindowMs = wholeCount(options.revertWindowMs, 10000);
    this._backoffBaseMs = positive(options.backoffBaseMs, 15000);
    this._backoffMaxMs = Math.max(
      this._backoffBaseMs,
      positive(options.backoffMaxMs, 240000),
    );
    this._ceiling = this._clampLevel(options.ceiling ?? count - 1);
    this._level = Math.min(
      this._clampLevel(options.initialLevel ?? this._ceiling),
      this._ceiling,
    );
    this._riseMs = new Array<number>(count).fill(Number.NEGATIVE_INFINITY);
    this._dropMs = new Array<number>(count).fill(Number.NEGATIVE_INFINITY);
    this._heldUntilMs = new Array<number>(count).fill(Number.NEGATIVE_INFINITY);
    this._backoffMs = new Array<number>(count).fill(0);
    this._followBarred = new Array<boolean>(count).fill(false);
  }

  /** The current level, 0 being the cheapest. */
  get level(): number {
    return this._level;
  }

  /** The highest level the governor may choose. */
  get ceiling(): number {
    return this._ceiling;
  }

  /** The frame time the governor steers to, in ms. */
  get targetFrameTimeMs(): number {
    return this._target;
  }

  /**
   * Whether the governor has dropped from `level` since construction or the
   * last {@link FrameTimeGovernor#reset}.
   *
   * @param level A ladder level.
   * @returns {boolean}
   */
  hasDroppedFrom(level: number): boolean {
    return (this._backoffMs[this._clampLevel(level)] ?? 0) > 0;
  }

  /**
   * Move the ceiling. A level at the old ceiling follows a lower ceiling down,
   * and a higher one up through the levels above it, stopping below the first
   * one the governor has dropped from unless a measured rise into it has since
   * held; a level below the old ceiling is only clamped. When the level moves, the samples measured at the old level
   * are dropped, as after a step of the governor's own, and a move up is
   * recorded as a rise. A non-finite `nowMs` is taken as the time of the
   * last sample, or as long ago when there is none.
   *
   * @param ceiling The new highest level.
   * @param nowMs Monotonic time of the move, on the clock the samples use.
   * @param nextFrameIndex Optional index of the first frame drawn at the result.
   * @returns The level after the move.
   */
  setCeiling(ceiling: number, nowMs: number, nextFrameIndex?: number): number {
    const next = this._clampLevel(ceiling);
    const lastSample = Number.isFinite(this._lastSampleMs)
      ? this._lastSampleMs
      : Number.NEGATIVE_INFINITY;
    const now = Number.isFinite(nowMs) ? nowMs : lastSample;
    const from = this._level;
    if (from >= this._ceiling) {
      let follow = Math.min(from, next);
      while (follow < next && this._followBarred[follow + 1] !== true) {
        follow++;
      }
      this._level = follow;
    } else {
      this._level = Math.min(from, next);
    }
    this._ceiling = next;
    if (this._level !== from) {
      if (this._level > from) {
        this._riseMs[this._level] = now;
      }
      this._markChange(now, finiteOrUndefined(nextFrameIndex));
    }
    return this._level;
  }

  /**
   * Feed one new measurement and take at most one step.
   *
   * @param sample The measurement.
   * @returns The decision, with the level to apply.
   */
  update(sample: FrameTimeSample): FrameTimeDecision {
    const now = sample.timeMs;
    const ms = sample.frameTimeMs;
    if (!Number.isFinite(now) || !Number.isFinite(ms) || !(ms > 0)) {
      return this._decision(0, "invalid", undefined);
    }
    const gap = now - this._lastSampleMs;
    const behindChange = now < this._lastChangeMs - this._backwardToleranceMs;
    if (gap < -this._backwardToleranceMs || behindChange) {
      this._resetTimeBase();
    } else if (gap > this._gapResetMs) {
      this._history.length = 0;
      this._panicRun = 0;
    }
    this._lastSampleMs = now;
    this._liftFollowBar(now);
    if (this._isStale(sample)) {
      return this._decision(0, "settle", undefined);
    }

    this._history.push(ms);
    if (this._history.length > this._historySize) {
      this._history.shift();
    }
    this._panicRun =
      ms > this._target * this._panicThreshold ? this._panicRun + 1 : 0;
    const nextFrame = finiteOrUndefined(sample.nextFrameIndex);
    if (this._panicRun >= this._panicSampleCount && this._level > 0) {
      return this._step(-1, now, nextFrame, "panic", undefined);
    }
    if (this._history.length < this._minSamples) {
      return this._decision(0, "warmup", undefined);
    }

    const filtered = interquartileMean(this._history);
    const overBudget = filtered > this._target * this._downThreshold;
    if (overBudget) {
      if (this._level > 0 && now - this._lastChangeMs >= this._downCooldownMs) {
        return this._step(-1, now, nextFrame, "down", filtered);
      }
      return this._decision(0, "hold", filtered);
    }

    const up = this._level + 1;
    const headroom = filtered < this._target * this._upThreshold;
    // A level the governor has dropped from must hold for as long as its
    // last back-off before the governor climbs past it.
    const settled = Math.max(
      this._upCooldownMs,
      this._backoffMs[this._level] ?? 0,
    );
    if (!headroom || up > this._ceiling || now - this._lastChangeMs < settled) {
      return this._decision(0, "hold", filtered);
    }
    const predicted = sample.predictedUpFrameTimeMs;
    const predictedOver =
      typeof predicted === "number" &&
      Number.isFinite(predicted) &&
      predicted > this._target * this._upPredictLimit;
    if (predictedOver || now < this._heldUntil(up)) {
      return this._decision(0, "up-refused", filtered);
    }
    return this._step(1, now, nextFrame, "up", filtered);
  }

  /**
   * Forget the measurements, the hold-outs and the record of drops; keep the
   * level and the ceiling.
   */
  reset(): void {
    this._resetTimeBase();
    this._backoffMs.fill(0);
    this._followBarred.fill(false);
  }

  private _resetTimeBase(): void {
    this._history.length = 0;
    this._settleRemaining = 0;
    this._firstFreshFrame = undefined;
    this._panicRun = 0;
    this._lastSampleMs = Number.NaN;
    this._lastChangeMs = Number.NEGATIVE_INFINITY;
    this._riseMs.fill(Number.NEGATIVE_INFINITY);
    this._dropMs.fill(Number.NEGATIVE_INFINITY);
    this._heldUntilMs.fill(Number.NEGATIVE_INFINITY);
  }

  /** Whether a sample timed a frame drawn before the last change. */
  private _isStale(sample: FrameTimeSample): boolean {
    const frame = finiteOrUndefined(sample.frameIndex);
    if (this._firstFreshFrame !== undefined && frame !== undefined) {
      if (frame < this._firstFreshFrame) {
        return true;
      }
      this._firstFreshFrame = undefined;
      this._settleRemaining = 0;
      return false;
    }
    if (this._settleRemaining > 0) {
      this._settleRemaining--;
      return true;
    }
    return false;
  }

  private _step(
    direction: number,
    now: number,
    nextFrame: number | undefined,
    reason: FrameTimeDecisionReason,
    filtered: number | undefined,
  ): FrameTimeDecision {
    const from = this._level;
    if (direction < 0) {
      // A drop soon after the rise into this level, or a second drop from it
      // within twice the longest hold-out, means the level does not fit:
      // hold it out twice as long as last time. The rise window grows with
      // the back-off, and the repeat window spans every failure period up to
      // twice the cap, so a level that fails periodically keeps doubling.
      const previous = this._backoffMs[from] ?? 0;
      const window = this._failedRiseWindow(from);
      const failedRise = now - this._riseAt(from) <= window;
      const repeated = now - this._dropAt(from) <= 2 * this._backoffMaxMs;
      const backoff =
        failedRise || repeated
          ? Math.min(
              this._backoffMaxMs,
              Math.max(this._backoffBaseMs, 2 * previous),
            )
          : this._backoffBaseMs;
      this._backoffMs[from] = backoff;
      this._heldUntilMs[from] = now + backoff;
      this._dropMs[from] = now;
      this._followBarred[from] = true;
    }
    this._level = from + direction;
    if (direction > 0) {
      this._riseMs[this._level] = now;
    }
    this._markChange(now, nextFrame);
    return this._decision(direction, reason, filtered);
  }

  private _markChange(now: number, nextFrame: number | undefined): void {
    this._lastChangeMs = now;
    this._history.length = 0;
    this._panicRun = 0;
    this._settleRemaining = this._settleSamples;
    this._firstFreshFrame = nextFrame;
  }

  private _decision(
    direction: number,
    reason: FrameTimeDecisionReason,
    filtered: number | undefined,
  ): FrameTimeDecision {
    return { level: this._level, direction, reason, filteredMs: filtered };
  }

  /**
   * A level the governor has held, at or above it, for the failed-rise window
   * since a measured rise into it may be followed into again.
   */
  private _liftFollowBar(now: number): void {
    for (let level = 0; level <= this._level; level++) {
      if (
        this._followBarred[level] === true &&
        now - this._riseAt(level) > this._failedRiseWindow(level)
      ) {
        this._followBarred[level] = false;
      }
    }
  }

  /** How long after the rise into a level a drop from it counts as failed. */
  private _failedRiseWindow(level: number): number {
    return Math.max(this._revertWindowMs, 2 * (this._backoffMs[level] ?? 0));
  }

  private _heldUntil(level: number): number {
    return this._heldUntilMs[level] ?? Number.NEGATIVE_INFINITY;
  }

  private _dropAt(level: number): number {
    return this._dropMs[level] ?? Number.NEGATIVE_INFINITY;
  }

  private _riseAt(level: number): number {
    return this._riseMs[level] ?? Number.NEGATIVE_INFINITY;
  }

  private _clampLevel(value: number): number {
    const whole = Number.isFinite(value) ? Math.floor(value) : 0;
    return Math.min(this._levelCount - 1, Math.max(0, whole));
  }
}
