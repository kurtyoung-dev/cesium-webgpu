/**
 * Cooperative main-thread yielding utilities backed by the Prioritized Task
 * Scheduling API (`scheduler.yield()`) with automatic fallback to macrotask
 * `setTimeout(0)`.
 *
 * Breaks up multi-millisecond scene-graph, 3D Tile hierarchy, and DataSource
 * entity attachment loops into `< 50 ms` slices so browser input and rendering
 * stay responsive while preserving continuation priority when supported.
 *
 * @module YieldScheduler
 */

interface SchedulerWithYield {
  yield?: () => Promise<void>;
}

function getNowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * True when the runtime exposes `globalThis.scheduler.yield()`.
 */
export function supportsSchedulerYield(): boolean {
  const g = globalThis as unknown as { scheduler?: SchedulerWithYield };
  return (
    "scheduler" in globalThis &&
    typeof g.scheduler === "object" &&
    g.scheduler !== null &&
    typeof g.scheduler.yield === "function"
  );
}

/**
 * Yield control back to the browser event loop so pending user input and frame
 * rendering can run before resuming the current task.
 */
export async function yieldToMainThread(): Promise<void> {
  if (supportsSchedulerYield()) {
    const g = globalThis as unknown as {
      scheduler: { yield: () => Promise<void> };
    };
    await g.scheduler.yield();
    return;
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Tracks elapsed work time within a continuous main-thread slice and yields
 * cooperatively whenever `budgetMs` (default `12 ms`, well under the `50 ms`
 * Long Task / INP threshold) has elapsed.
 */
export class FrameBudgetYielder {
  private _budgetMs: number;
  private _sliceStartMs: number;
  private _yieldCount = 0;

  constructor(budgetMs: number = 12) {
    this._budgetMs = Math.max(1, budgetMs);
    this._sliceStartMs = getNowMs();
  }

  get budgetMs(): number {
    return this._budgetMs;
  }

  get yieldCount(): number {
    return this._yieldCount;
  }

  resetSlice(): void {
    this._sliceStartMs = getNowMs();
  }

  shouldYield(): boolean {
    return getNowMs() - this._sliceStartMs >= this._budgetMs;
  }

  async maybeYield(): Promise<boolean> {
    if (!this.shouldYield()) {
      return false;
    }
    await yieldToMainThread();
    this._yieldCount++;
    this._sliceStartMs = getNowMs();
    return true;
  }
}

const YieldScheduler = {
  supportsSchedulerYield,
  yieldToMainThread,
  FrameBudgetYielder,
};

export default YieldScheduler;
