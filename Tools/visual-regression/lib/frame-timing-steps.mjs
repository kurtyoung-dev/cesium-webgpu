/**
 * The page side of the landing program's performance leg: the startup
 * timeline, a window of per-frame times, and a window of per-pass GPU cost,
 * each sampled from a staged CesiumViewer page that the probe renders frame by
 * frame.
 * @purpose Step piece for the R-2026-10-22-3 performance leg (PF-1..PF-4 inputs): in-page samplers for the startup timeline (first frame, first frame with clouds drawn, tiles loaded, in navigation-relative page time), per-frame times from scene.render to the device reporting the work done, CesiumDebug.gpuPassCost over its own window, each timed GPU pass of single isolated frames (an opt-in per-frame pass window that reports a frame it could not read, and every bound that ran out, and leaves the profiler, the render loop and the clock as it found them), and the renderer's cache statistics; plus the Node-side sequence that renders the warm-up first and then brackets exactly the measured frame window with two GPU device census snapshots.
 * @status ACTIVE
 *
 * THE PAGE RENDERS ONLY WHEN ASKED. `lib/landing-cell-stage.mjs` stops the
 * viewer's own render loop, so every frame here is one `scene.render(time)`
 * at the pinned clock followed by one animation frame, the shape every frame
 * driver in the kit uses. Nothing else draws between two samples.
 *
 * A FRAME TIME IS RENDER TO WORK DONE. On WebGPU the sampler awaits
 * `device.queue.onSubmittedWorkDone()` after the render (bounded by a
 * timeout, which is counted, never hidden); on WebGL it reads one pixel back,
 * which cannot return before the frame's commands have run. So `frameMs`
 * measures the frame's CPU and GPU work, not the display's refresh interval,
 * which an animation-frame cadence alone would measure on a fast scene.
 * `cpuMs` (the render call alone) is kept beside it.
 *
 * PER-PASS COST HAS ITS OWN WINDOW. Timestamp queries cost GPU time, so
 * `CesiumDebug.gpuPassCost(true)` is switched on only after the frame-time
 * window, for a second window, and switched off again; PF-1's frames never
 * carry the profiler.
 *
 * A PER-FRAME PASS WINDOW is the opt-in third window
 * (`pageSampleGpuPassFrames`, `passFrameWindow` below). The aggregate window
 * reports the profiler's rolling averages, which cannot show a spread; this
 * one renders one frame at a time and keeps each frame's own pass intervals.
 * A frame is credited only with its own samples: the profiler is reset before
 * it (a reset bumps the profiler's generation, so a readback of an earlier
 * frame that resolves late is discarded, `WebGPUTimestampProfiler.ts:642`),
 * and the frame counts as read only when, after its submitted work and its
 * readback drain, the profiler's ledger holds exactly one attempted and one
 * sampled frame; `latestFrameSamples` is then that frame's. Any other ledger
 * is a frame reported as not read, with the reason, and the window goes on.
 * A frame costs the report about 1.5 KB with eleven timed intervals (an Edge
 * run measured 44,303 bytes for 30 frames), so a window is capped at
 * `PASS_FRAME_WINDOW_MAX_FRAMES` frames (about 450 KB per page; at the 143 ms
 * a cloud frame took in that run, 300 frames also end inside the window's
 * 60 s bound).
 *
 * THE WINDOW CHANGES NO INPUT OF AN EXISTING VERDICT. It is the last of the
 * performance windows, so the frame, pass and census windows before it render
 * what they render without it, and its time is left out of the machine-CPU
 * series the contention guard reads (`seriesToPause`: the page's and the
 * invocation's series are paused for it, `lib/cpu-sampler.mjs`). A report
 * with the window and one without it can therefore be merged or used as each
 * other's base. On the stand-in browser of the spec the two differ exactly by
 * `perf.passFrameWindow` and the option. On a machine they also differ in the
 * CPU series by what the pause leaves out besides the window: the partial
 * sampling interval before it (up to one `intervalMs`, 1 s), which a run
 * without the flag samples; the samples on either side stay whole intervals.
 *
 * THE STARTUP TIMELINE is read in page time: `performance.now()` is measured
 * from the document's navigation start, so `firstCloudFrameAtMs` is already
 * "navigation to the first frame with clouds drawn". A frame has clouds drawn
 * when the WebGPU cloud cache is initialised with a pipeline and its march
 * dispatched at least one pixel in that frame (`_cloudCache.observability`,
 * the reading the 2026-09-26 E4 driver used); a scene without clouds never
 * sets it.
 *
 * A STEPPED CLOCK. A frozen clock hands the engine the same scene time on every
 * frame, and the FFT ocean on this fork's tip skips its compute pass whenever
 * scene time has not changed since the last completed dispatch (the
 * `pausedSceneTime` rule in `WebGPUOceanRenderer.ts:634-642`, the pass opened
 * only when it is false, `:644-760`), so a frozen window lists no ocean pass.
 * `clockStepSeconds > 0` renders frame `i` of a window at `start + i * step`
 * seconds, `start` being the clock's `currentTime` at the window's entry and
 * the sum made with the clock's own JulianDate class
 * (`currentTime.constructor.addSeconds`); warm-up and drain frames count on
 * from the same index. The clock is put back to a clone of `start` when the
 * window ends, through a `finally`, so a window that throws leaves it as found.
 * A step of 0 renders `viewer.clock.currentTime` every frame, as before. The
 * main tree dispatches the ocean every frame (`WebGPUOceanRenderer.ts:636-666`
 * at main), so both trees list the pass in a stepped window; only a tree with
 * the skip lists none in a frozen one.
 * `measureLandingPerformance` can add a second, frozen pass window
 * (`frozenPassFrames`) so a verdict can pin the skip itself;
 * `pageReadOceanSkipCapability` reads whether this tree has it, from the
 * ocean cache's `hasValidBake` key (`WebGPUOceanComputeChain.ts:88-89`,
 * created at `WebGPUOceanLifecycle.ts:219`, reset at
 * `WebGPUOceanRenderer.ts:336-337`), through private fields only: the public
 * `globe.water` accessor creates the facade (`Scene/Globe.js:734-739`).
 *
 * Every page function is self-contained: it reads only its argument and the
 * page's globals (`window.viewer`, `window.CesiumDebug`).
 *
 * @module Tools/visual-regression/lib/frame-timing-steps
 */

/**
 * PAGE SIDE. Render frame by frame from now until the first frame, the first
 * frame with clouds drawn (when `expectClouds`) and the globe's tiles loaded
 * have all been seen, or until `maxFrames` or `deadlineMs`.
 *
 * @param {{maxFrames: number, deadlineMs: number, expectClouds: boolean,
 *   stagedAtMs: number|null, viewerReadyAtMs: number|null}} args
 * @returns {Promise<{viewerReadyAtMs: number|null, stagedAtMs: number|null,
 *   firstFrameAtMs: number|null, firstCloudFrameAtMs: number|null,
 *   tilesLoadedAtMs: number|null, frames: number, outcome: string,
 *   error?: string}>} `outcome` is `done`, `frame-cap`, `deadline` or
 *   `render-error`.
 */
export async function pageMeasureStartup({
  maxFrames,
  deadlineMs,
  expectClouds,
  stagedAtMs,
  viewerReadyAtMs,
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer.scene;
  const started = performance.now();
  const result = {
    viewerReadyAtMs: viewerReadyAtMs ?? null,
    stagedAtMs: stagedAtMs ?? null,
    firstFrameAtMs: null,
    firstCloudFrameAtMs: null,
    tilesLoadedAtMs: null,
    frames: 0,
    outcome: "frame-cap",
  };
  const cloudsDrawn = () => {
    const cache = scene.context && scene.context._cloudCache;
    if (!cache || cache.initialized !== true || !cache.pipeline) {
      return false;
    }
    const observed = cache.observability;
    return !!observed && (observed.marchPixels ?? 0) > 0;
  };
  while (result.frames < maxFrames) {
    if (performance.now() - started > deadlineMs) {
      result.outcome = "deadline";
      break;
    }
    try {
      scene.render(viewer.clock.currentTime);
    } catch (error) {
      result.outcome = "render-error";
      result.error = String(error && error.message ? error.message : error);
      break;
    }
    result.frames++;
    const at = performance.now();
    if (result.firstFrameAtMs === null) {
      result.firstFrameAtMs = at;
    }
    if (expectClouds && result.firstCloudFrameAtMs === null && cloudsDrawn()) {
      result.firstCloudFrameAtMs = at;
    }
    if (
      result.tilesLoadedAtMs === null &&
      scene.globe &&
      scene.globe.tilesLoaded
    ) {
      result.tilesLoadedAtMs = at;
    }
    if (
      result.tilesLoadedAtMs !== null &&
      (!expectClouds || result.firstCloudFrameAtMs !== null)
    ) {
      result.outcome = "done";
      break;
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  return result;
}

/**
 * PAGE SIDE. Render `warmupFrames` unmeasured frames, then `frames` measured
 * ones, each timed from the render call to the frame's work done.
 *
 * With `clockStepSeconds > 0`, frame `i` (warm-up frames included) renders at
 * the clock's entry time plus `i * clockStepSeconds` seconds and the clock is
 * restored afterwards; with 0 every frame renders `viewer.clock.currentTime`.
 *
 * @param {{frames: number, warmupFrames: number, workDoneTimeoutMs: number,
 *   clockStepSeconds?: number}} args
 * @returns {Promise<{renderer: string, frameMs: number[], cpuMs: number[],
 *   workDoneTimeouts: number, clockStepSeconds: number, outcome: string,
 *   error?: string}>}
 */
export async function pageSampleFrameTimes({
  frames,
  warmupFrames,
  workDoneTimeoutMs,
  clockStepSeconds = 0,
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer.scene;
  const context = scene.context;
  const device = context && context._device;
  const gl = context && context._gl;
  const renderer = device ? "webgpu" : gl ? "webgl" : "unknown";
  const pixel = new Uint8Array(4);
  const step = clockStepSeconds > 0 ? clockStepSeconds : 0;
  const result = {
    renderer,
    frameMs: [],
    cpuMs: [],
    workDoneTimeouts: 0,
    clockStepSeconds: step,
    outcome: "done",
  };
  const waitForWork = async () => {
    if (device) {
      const done = await Promise.race([
        device.queue.onSubmittedWorkDone().then(() => true),
        new Promise((resolve) =>
          setTimeout(() => resolve(false), workDoneTimeoutMs),
        ),
      ]);
      if (!done) {
        result.workDoneTimeouts++;
      }
    } else if (gl) {
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }
  };
  const JD = step > 0 ? viewer.clock.currentTime.constructor : null;
  const start = JD ? JD.clone(viewer.clock.currentTime, new JD()) : null;
  try {
    for (let i = 0; i < warmupFrames + frames; i++) {
      const time = JD
        ? JD.addSeconds(start, i * step, new JD())
        : viewer.clock.currentTime;
      const t0 = performance.now();
      scene.render(time);
      const t1 = performance.now();
      await waitForWork();
      const t2 = performance.now();
      if (i >= warmupFrames) {
        result.cpuMs.push(t1 - t0);
        result.frameMs.push(t2 - t0);
      }
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  } catch (error) {
    result.outcome = "render-error";
    result.error = String(error && error.message ? error.message : error);
  } finally {
    if (JD) {
      viewer.clock.currentTime = JD.clone(start, new JD());
    }
  }
  return result;
}

/**
 * PAGE SIDE. Switch the per-pass GPU profiler on (which resets it), render
 * `frames` frames waiting for each frame's work, render `drainFrames` more so
 * the last readbacks resolve, read `CesiumDebug.gpuPassCost()` and switch the
 * profiler off again, unless it was on before the window
 * (`performanceManager.config.timestampProfiling`), in which case it is left
 * on.
 *
 * With `clockStepSeconds > 0`, frame `i` (drain frames included) renders at
 * the clock's entry time plus `i * clockStepSeconds` seconds and the clock is
 * restored afterwards; with 0 every frame renders `viewer.clock.currentTime`.
 *
 * @param {{frames: number, drainFrames: number, workDoneTimeoutMs: number,
 *   clockStepSeconds?: number}} args
 * @returns {Promise<object>} A JSON-safe copy of the profiler's result, or
 *   `{available: false, reason}` on WebGL, without CesiumDebug, or when the
 *   profiler returns nothing (no `timestamp-query` on the adapter); each
 *   carries `clockStepSeconds`.
 */
export async function pageSampleGpuPassCost({
  frames,
  drainFrames,
  workDoneTimeoutMs,
  clockStepSeconds = 0,
}) {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const debug = /** @type {any} */ (globalThis).CesiumDebug;
  const scene = viewer.scene;
  const device = scene.context && scene.context._device;
  const step = clockStepSeconds > 0 ? clockStepSeconds : 0;
  if (!device) {
    return {
      available: false,
      reason: "not a WebGPU context",
      clockStepSeconds: step,
    };
  }
  if (!debug || typeof debug.gpuPassCost !== "function") {
    return {
      available: false,
      reason: "window.CesiumDebug.gpuPassCost is absent",
      clockStepSeconds: step,
    };
  }
  const quiet = console.log;
  const JD = step > 0 ? viewer.clock.currentTime.constructor : null;
  const start = JD ? JD.clone(viewer.clock.currentTime, new JD()) : null;
  // A profiler that was on before the window is left on after it.
  const manager = scene.context.performanceManager;
  const wasOn = manager?.config?.timestampProfiling === true;
  let results;
  try {
    debug.gpuPassCost(true);
    for (let i = 0; i < frames + drainFrames; i++) {
      const time = JD
        ? JD.addSeconds(start, i * step, new JD())
        : viewer.clock.currentTime;
      scene.render(time);
      await Promise.race([
        device.queue.onSubmittedWorkDone(),
        new Promise((resolve) => setTimeout(resolve, workDoneTimeoutMs)),
      ]);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    // The command prints a table on every call; the result is what is kept.
    console.log = () => {};
    results = debug.gpuPassCost();
  } catch (error) {
    return {
      available: false,
      reason: `gpuPassCost threw: ${String(error && error.message ? error.message : error)}`,
      clockStepSeconds: step,
    };
  } finally {
    console.log = quiet;
    try {
      if (wasOn) {
        manager.config.timestampProfiling = true;
      } else {
        debug.gpuPassCost(false);
      }
    } catch {
      // Switching off a profiler that never switched on is not a measurement.
    }
    if (JD) {
      viewer.clock.currentTime = JD.clone(start, new JD());
    }
  }
  if (!results || typeof results !== "object") {
    return {
      available: false,
      reason:
        "gpuPassCost returned nothing (profiler off or no timestamp-query)",
      clockStepSeconds: step,
    };
  }
  return { ...JSON.parse(JSON.stringify(results)), clockStepSeconds: step };
}

/**
 * PAGE SIDE. Render `frames` frames one at a time and return, for EACH frame,
 * the GPU time of every pass the timestamp profiler timed in that frame.
 *
 * Per frame: drain the readbacks still in flight (bounded), reset the
 * profiler, render once, read that the render armed exactly one profiled
 * frame, wait for the device's submitted work (bounded), drain this frame's
 * readback (bounded), and read the profiler's ledger. Exactly one attempted
 * and one sampled frame, both right after the render and at the read, is a
 * frame `read`, carrying `latestFrameSamples`; any other ledger is a frame
 * `not-read` with its reason, and the window goes on to the next frame. A
 * bounded animation frame separates two frames, as in the kit's other frame
 * drivers.
 *
 * The function never throws. A read before the window that throws returns
 * `available: false` with the error's text, the page untouched. An exception
 * inside the window (a switch, `profiler.reset`, `getResults`, the clock
 * step) and a drain or animation frame that settles with an error end the
 * frames with `outcome: "error"` and the text in `result.error` (and in the
 * reason of the frame it stopped, if one was open); a render that throws ends
 * them with `outcome: "render-error"`. Every way out then runs the exit below.
 *
 * Every wait is bounded twice: by its own bound and by what is left of
 * `windowTimeoutMs`. Each bound that runs out is listed in `bounds.ranOut`
 * (`work-done`, `pre-drain`, `readback-drain`, `animation-frame`, `window`,
 * `exit-drain`); the window running out ends the frames with
 * `outcome: "window-ran-out"`.
 *
 * The profiler is switched through `performanceManager.config
 * .timestampProfiling`, not `CesiumDebug` (which prints, and resets outside
 * the window), and the viewer's own render loop is stopped for the window
 * when it ran, so that no other frame lands between two of these. On every
 * way out a last bounded drain runs (the readbacks still pending after it are
 * counted in `exit.pendingReadbacks`), then the switch, the render loop and
 * the clock are put back as found. The profiler's rolling aggregate cannot be
 * put back: it is reset before every frame (`exit.aggregateReset`).
 *
 * With `clockStepSeconds > 0` frame `i` renders at the clock's entry time plus
 * `i * clockStepSeconds` seconds; with 0 every frame renders the entry time.
 *
 * @param {{frames: number, workDoneTimeoutMs?: number,
 *   drainTimeoutMs?: number, windowTimeoutMs?: number,
 *   clockStepSeconds?: number}} args
 * @returns {Promise<object>} JSON-safe. `{available: true, meaning, outcome,
 *   framesRequested, framesRead, frames, bounds, exit, clockStepSeconds,
 *   elapsedMs}`, each frame `{index, status, reason, cpuMs, workDoneMs,
 *   spanMs, passes: [{name, ms, intervals}], intervals: [{name, beginNs,
 *   endNs}], invertedIntervals, ledger}` (`spanMs` is the frame's first timed
 *   pass begin to its last end); or `{available: false, reason, meaning,
 *   frames: [], clockStepSeconds}` on a page that is not WebGPU (the reason
 *   names its renderer), without `timestamp-query`, or with a profiler that
 *   lacks the per-frame members.
 */
export async function pageSampleGpuPassFrames({
  frames,
  workDoneTimeoutMs = 10000,
  drainTimeoutMs = 1000,
  windowTimeoutMs = 120000,
  clockStepSeconds = 0,
}) {
  const meaning =
    "GPU time of each pass the timestamp profiler timed, per frame, in " +
    "frames rendered one at a time: each frame's submitted work was awaited " +
    "and its timestamp readback resolved before the next frame was rendered. " +
    "Not throughput (no two frames overlap on the GPU), not start-up time (the " +
    "page was staged and settled first), and not an average (no number is " +
    "folded across frames). Interval times are nanoseconds from the frame's " +
    "first timed pass; pass times are milliseconds, summed over a pass's " +
    "intervals in that frame.";
  const step = clockStepSeconds > 0 ? clockStepSeconds : 0;
  const unavailable = (reason) => ({
    available: false,
    reason,
    meaning,
    frames: [],
    clockStepSeconds: step,
  });
  const text = (error) =>
    String(error && error.message ? error.message : error);
  // The profiler's drain times itself out; the outer bound gives it this long
  // to report what it could not drain before the race gives up on it.
  const DRAIN_SLACK_MS = 25;

  // Everything read before the window changes the page; a read that throws
  // here leaves the page untouched and is reported as a window that could not
  // start, so the page function never throws.
  let viewer, scene, device, config, profiler, clock, JD, canClone, start;
  let started, wasOn, loopWasOn;
  try {
    started = performance.now();
    viewer = /** @type {any} */ (globalThis).viewer;
    scene = viewer && viewer.scene;
    const context = scene && scene.context;
    if (!context) {
      return unavailable("window.viewer.scene.context is absent");
    }
    device = context._device;
    if (!device) {
      const named =
        typeof context.rendererType === "string" && context.rendererType
          ? context.rendererType
          : context._gl
            ? "webgl"
            : "an unknown renderer";
      return unavailable(
        `the page renders with ${named}, not WebGPU: no GPU timestamp profiler`,
      );
    }
    if (!Number.isInteger(frames) || frames < 1) {
      return unavailable("frames must be a positive integer");
    }
    for (const [name, value] of [
      ["workDoneTimeoutMs", workDoneTimeoutMs],
      ["drainTimeoutMs", drainTimeoutMs],
      ["windowTimeoutMs", windowTimeoutMs],
    ]) {
      if (!(Number.isFinite(value) && value > 0)) {
        return unavailable(`${name} must be a positive finite number`);
      }
    }
    const manager = context.performanceManager;
    config = manager && manager.config;
    if (!config || typeof config.timestampProfiling !== "boolean") {
      return unavailable(
        "the context has no profiler switch (performanceManager.config.timestampProfiling)",
      );
    }
    profiler = context.timestampProfiler;
    if (!profiler || profiler.enabled !== true) {
      return unavailable(
        "no timestamp-query on this device (context.timestampProfiler is absent or disabled)",
      );
    }
    const missing = ["reset", "getResults", "drainPendingReadbacks"].filter(
      (name) => typeof profiler[name] !== "function",
    );
    if (!("latestFrameSamples" in profiler)) {
      missing.push("latestFrameSamples");
    }
    if (missing.length > 0) {
      return unavailable(`the profiler lacks ${missing.join(", ")}`);
    }

    clock = viewer.clock;
    JD = clock && clock.currentTime && clock.currentTime.constructor;
    canClone = !!JD && typeof JD.clone === "function";
    if (step > 0 && (!canClone || typeof JD.addSeconds !== "function")) {
      return unavailable("the clock's time cannot be stepped");
    }
    start = canClone ? JD.clone(clock.currentTime, new JD()) : null;
    wasOn = config.timestampProfiling === true;
    loopWasOn = viewer.useDefaultRenderLoop === true;
  } catch (error) {
    return unavailable(`the window could not start: ${text(error)}`);
  }
  const deadline = started + windowTimeoutMs;
  const left = () => deadline - performance.now();
  const ranOut = [];
  const rows = [];
  const result = {
    available: true,
    meaning,
    renderer: "webgpu",
    outcome: "done",
    framesRequested: frames,
    framesRead: 0,
    frames: rows,
    bounds: { workDoneTimeoutMs, drainTimeoutMs, windowTimeoutMs, ranOut },
    exit: null,
    clockStepSeconds: step,
    elapsedMs: null,
  };

  // `{settled: true, value}` or `{settled: true, error}` when `begin()`'s
  // promise settles within `ms`, else `{settled: false}`.
  const within = (begin, ms) => {
    let timer;
    return Promise.race([
      Promise.resolve()
        .then(begin)
        .then(
          (value) => ({ settled: true, value }),
          (error) => ({ settled: true, error: text(error) }),
        ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ settled: false }), Math.max(0, ms));
      }),
    ]).finally(() => clearTimeout(timer));
  };
  // One wait inside the window. A drain that reports `timedOut` ran out too.
  const wait = async (bound, limitMs, frame, begin, slackMs = 0) => {
    const leftMs = left();
    const windowBound = leftMs <= limitMs;
    const ms = Math.min(limitMs, leftMs);
    if (ms <= 0) {
      ranOut.push({ bound: "window", frame, limitMs: windowTimeoutMs });
      return { settled: false, ranOut: true, windowRanOut: true };
    }
    const answer = await within(() => begin(ms), ms + slackMs);
    const drainTimedOut =
      answer.settled && !!answer.value && answer.value.timedOut === true;
    if (!answer.settled || drainTimedOut) {
      ranOut.push(
        windowBound
          ? { bound: "window", frame, limitMs: windowTimeoutMs }
          : { bound, frame, limitMs },
      );
      return { ...answer, ranOut: true, windowRanOut: windowBound };
    }
    return answer;
  };
  const drain = (bound, frame) =>
    wait(
      bound,
      drainTimeoutMs,
      frame,
      (ms) => profiler.drainPendingReadbacks(ms),
      DRAIN_SLACK_MS,
    );
  // Fills `row` from the profiler when the ledger is exactly this one frame;
  // otherwise returns why the frame is not read.
  const readFrame = (row, drained) => {
    const ledger = profiler.getResults();
    row.ledger = {
      attempted: ledger.attemptedFrameCount,
      sampled: ledger.frameCount,
      skipped: ledger.readbackSkipCount,
      empty: ledger.emptyFrameCount,
      failed: ledger.failedReadbackCount,
      lost: ledger.lostSampleCount,
      pending: ledger.pendingReadbackCount,
    };
    // The render made exactly one profiled frame (checked right after it), so
    // a second attempt was armed from outside the render during the waits.
    if (ledger.attemptedFrameCount !== 1) {
      return `the profiler was armed outside the render (${ledger.attemptedFrameCount} attempted by the read, 1 right after the render)`;
    }
    if (ledger.frameCount !== 1) {
      if (ledger.readbackSkipCount > 0) {
        return "the readback ring had no free slot (an earlier frame's readback still held it)";
      }
      if (ledger.emptyFrameCount > 0) {
        return "the frame was armed but no timed pass ran";
      }
      if (ledger.failedReadbackCount > 0) {
        return "the frame's timestamp readback failed";
      }
      if (ledger.lostSampleCount > 0) {
        return "the frame's readback was lost before it could be read";
      }
      return drained.ranOut
        ? "the readback drain ran out before the frame's readback resolved"
        : "the frame's readback had not resolved";
    }
    const samples = profiler.latestFrameSamples;
    if (!Array.isArray(samples) || samples.length === 0) {
      return "the profiler sampled the frame but holds no intervals";
    }
    const intervals = [];
    const passes = [];
    let first = Infinity;
    let last = -Infinity;
    let inverted = 0;
    for (const sample of samples) {
      const name = String(sample && sample.name);
      const beginNs = Number(sample && sample.beginNs);
      const endNs = Number(sample && sample.endNs);
      if (!Number.isFinite(beginNs) || !Number.isFinite(endNs)) {
        return `the interval of ${name} is not a finite number`;
      }
      if (endNs < beginNs) {
        inverted++;
      }
      intervals.push({ name, beginNs, endNs });
      let pass = passes.find((entry) => entry.name === name);
      if (!pass) {
        pass = { name, ms: 0, intervals: 0 };
        passes.push(pass);
      }
      pass.ms += (endNs - beginNs) / 1e6;
      pass.intervals++;
      first = Math.min(first, beginNs);
      last = Math.max(last, endNs);
    }
    row.intervals = intervals;
    row.passes = passes;
    row.spanMs = (last - first) / 1e6;
    row.invertedIntervals = inverted;
    return null;
  };

  let loopStopped = false;
  let resets = 0;
  try {
    if (loopWasOn) {
      viewer.useDefaultRenderLoop = false;
      loopStopped = true;
    }
    if (!wasOn) {
      config.timestampProfiling = true;
    }
    for (let index = 0; index < frames; index++) {
      if (left() <= 0) {
        ranOut.push({
          bound: "window",
          frame: index,
          limitMs: windowTimeoutMs,
        });
        result.outcome = "window-ran-out";
        break;
      }
      // Readbacks of earlier frames out of the way; one that stays in flight
      // is discarded by the reset below if it resolves later.
      const earlier = await drain("pre-drain", index);
      if (earlier.error !== undefined) {
        throw new Error(`the pre-drain failed: ${earlier.error}`);
      }
      if (earlier.windowRanOut) {
        result.outcome = "window-ran-out";
        break;
      }
      profiler.reset();
      resets++;
      const row = {
        index,
        status: "not-read",
        reason: null,
        cpuMs: null,
        workDoneMs: null,
        spanMs: null,
        passes: [],
        intervals: [],
        invertedIntervals: 0,
        ledger: null,
      };
      rows.push(row);
      const time = !canClone
        ? clock.currentTime
        : step > 0
          ? JD.addSeconds(start, index * step, new JD())
          : JD.clone(start, new JD());
      const t0 = performance.now();
      try {
        scene.render(time);
      } catch (error) {
        row.status = "render-error";
        row.reason = text(error);
        result.outcome = "render-error";
        result.error = text(error);
        break;
      }
      row.cpuMs = performance.now() - t0;
      // The render itself must have armed exactly one profiled frame: read
      // now, before any wait lets something else arm the profiler.
      const armed = profiler.getResults().attemptedFrameCount;
      let armedReason = null;
      if (armed !== 1) {
        armedReason =
          armed === 0
            ? "the render armed no profiled frame"
            : `the render made ${armed} profiled frames, whose samples cannot be told apart`;
      }
      const work = await wait("work-done", workDoneTimeoutMs, index, () =>
        device.queue.onSubmittedWorkDone(),
      );
      if (work.settled && work.error !== undefined) {
        row.reason = `the submitted-work wait failed: ${work.error}`;
      } else if (!work.settled) {
        row.reason = "the submitted-work wait ran out";
      } else if (armedReason !== null) {
        row.workDoneMs = performance.now() - t0;
        row.reason = armedReason;
      } else {
        row.workDoneMs = performance.now() - t0;
        const drained = await drain("readback-drain", index);
        if (drained.error !== undefined) {
          throw new Error(`the readback drain failed: ${drained.error}`);
        }
        row.reason = readFrame(row, drained);
        if (row.reason === null) {
          row.status = "read";
          result.framesRead++;
        }
      }
      if (work.windowRanOut || left() <= 0) {
        result.outcome = "window-ran-out";
        break;
      }
      if (index + 1 < frames) {
        const next = await wait(
          "animation-frame",
          workDoneTimeoutMs,
          index,
          () => new Promise((resolve) => requestAnimationFrame(resolve)),
        );
        if (next.error !== undefined) {
          throw new Error(`the animation frame failed: ${next.error}`);
        }
        if (next.windowRanOut) {
          result.outcome = "window-ran-out";
          break;
        }
      }
    }
  } catch (error) {
    result.outcome = "error";
    result.error = text(error);
    const open = rows[rows.length - 1];
    if (open && open.status === "not-read" && open.reason === null) {
      open.reason = `the window stopped at an error: ${text(error)}`;
    }
  } finally {
    const exit = {
      profilerWasOn: wasOn,
      profilerOnAfter: null,
      renderLoopWasOn: loopWasOn,
      renderLoopOnAfter: null,
      clockRestored: null,
      aggregateReset: resets > 0,
      drain: null,
      pendingReadbacks: null,
      errors: [],
    };
    // Five exit steps, each in its own `try`: the exit drain, the pending
    // read, the profiler switch, the render loop and the clock. A step that
    // fails is named in `exit.errors` and the steps after it still run.
    let last;
    try {
      last = await within(
        () => profiler.drainPendingReadbacks(drainTimeoutMs),
        drainTimeoutMs + DRAIN_SLACK_MS,
      );
    } catch (error) {
      last = { settled: true, error: text(error) };
    }
    if (!last.settled || (last.value && last.value.timedOut === true)) {
      ranOut.push({
        bound: "exit-drain",
        frame: null,
        limitMs: drainTimeoutMs,
      });
    }
    if (last.settled && last.value && typeof last.value === "object") {
      exit.drain = {
        drained: last.value.drained ?? null,
        undrained: last.value.undrained ?? null,
        abandoned: last.value.abandoned ?? null,
        timedOut: last.value.timedOut === true,
      };
    } else if (last.error !== undefined) {
      exit.errors.push(`exit drain: ${last.error}`);
    }
    try {
      exit.pendingReadbacks = profiler.getResults().pendingReadbackCount;
    } catch (error) {
      exit.errors.push(`pending read: ${text(error)}`);
    }
    try {
      if (config.timestampProfiling !== wasOn) {
        config.timestampProfiling = wasOn;
      }
      exit.profilerOnAfter = config.timestampProfiling;
    } catch (error) {
      exit.errors.push(`profiler switch: ${text(error)}`);
    }
    try {
      if (loopStopped) {
        viewer.useDefaultRenderLoop = true;
      }
      exit.renderLoopOnAfter = viewer.useDefaultRenderLoop === true;
    } catch (error) {
      exit.errors.push(`render loop: ${text(error)}`);
    }
    try {
      if (canClone) {
        clock.currentTime = JD.clone(start, new JD());
        exit.clockRestored =
          typeof JD.equals === "function"
            ? JD.equals(clock.currentTime, start)
            : null;
      }
    } catch (error) {
      exit.errors.push(`clock: ${text(error)}`);
    }
    result.exit = exit;
    try {
      result.elapsedMs = performance.now() - started;
    } catch (error) {
      exit.errors.push(`elapsed time: ${text(error)}`);
    }
  }
  return result;
}

/**
 * PAGE SIDE. Whether this tree's FFT ocean has the frozen-clock compute skip,
 * read from private fields only (`globe.water` would create the facade). The
 * skip is present when the ocean primitive's WebGPU cache holds a
 * `hasValidBake` key, which the skip rule reads.
 *
 * @returns {{available: boolean, hasSkip: boolean, reason?: string}}
 *   `available: false` when there is no ocean primitive or no cache yet (the
 *   page has not rendered an ocean frame, or the context is WebGL).
 */
export function pageReadOceanSkipCapability() {
  const viewer = /** @type {any} */ (globalThis).viewer;
  let primitive;
  try {
    primitive = viewer?.scene?.globe?._water?._ocean?._primitive;
  } catch (error) {
    return {
      available: false,
      hasSkip: false,
      reason: `the ocean primitive could not be read: ${String(error && error.message ? error.message : error)}`,
    };
  }
  if (!primitive) {
    return {
      available: false,
      hasSkip: false,
      reason: "scene.globe._water._ocean._primitive is absent",
    };
  }
  const cache = primitive._webgpuCache;
  if (!cache || typeof cache !== "object") {
    return {
      available: false,
      hasSkip: false,
      reason: "the ocean primitive has no _webgpuCache",
    };
  }
  return { available: true, hasSkip: "hasValidBake" in cache };
}

/**
 * PAGE SIDE. The renderer's cache statistics that bear on startup: the render
 * pipeline cache and the WGSL module census. WebGPU only.
 *
 * @returns {{pipelineCache: object|null, shaderModuleCache: object|null}}
 */
export function pageReadRendererStatistics() {
  const viewer = /** @type {any} */ (globalThis).viewer;
  const context = viewer && viewer.scene && viewer.scene.context;
  if (!context || typeof context.getRendererStatistics !== "function") {
    return { pipelineCache: null, shaderModuleCache: null };
  }
  try {
    const stats = context.getRendererStatistics();
    const copy = (value) =>
      value && typeof value === "object"
        ? JSON.parse(JSON.stringify(value))
        : null;
    return {
      pipelineCache: copy(stats.pipelineCache),
      shaderModuleCache: copy(stats.shaderModuleCache),
    };
  } catch (error) {
    return {
      pipelineCache: null,
      shaderModuleCache: null,
      error: String(error && error.message ? error.message : error),
    };
  }
}

/**
 * Unmeasured frames rendered at the frozen clock before the frozen pass
 * window. The first frame after a stepped window moves scene time back to the
 * clock's entry time, which is a changed time, so the engine's frozen-clock
 * skip does not apply to it; the frames after it are unchanged.
 */
export const FROZEN_PRIME_FRAMES = 2;

/**
 * The whole per-frame pass window's bound in the landing performance leg: a
 * third of the probe's per-page performance budget, so that a window whose
 * every frame runs into its own bounds still ends inside the page's budget.
 */
export const PASS_FRAME_WINDOW_TIMEOUT_MS = 60000;

/**
 * The most frames a per-frame pass window may ask for (see the module header:
 * about 450 KB of report per page, and inside the 60 s bound at 143 ms a
 * frame). The landing probe refuses a larger `--pass-frame-window`.
 */
export const PASS_FRAME_WINDOW_MAX_FRAMES = 300;

/**
 * NODE SIDE. One performance window on a staged, settled page: the warm-up
 * frames, a census snapshot, the measured frame-time window, a second census
 * snapshot, then the per-pass window. The warm-up renders BEFORE the first
 * snapshot, so the two snapshots bracket exactly the frames PF-1 timed and
 * PF-4's growth is the growth over that steady window, not over the warm-up
 * (Ettenmoors pass 1, D5).
 *
 * With `clockStepSeconds > 0` the warm-up, the frame window and the pass window
 * each render their frames at stepped clock times (see the module header).
 * With `frozenPassFrames > 0` a second per-pass window follows the first at
 * the frozen clock (step 0), after `FROZEN_PRIME_FRAMES` unmeasured frozen
 * frames, as `frozenPassCost`.
 * With `passFrameWindow > 0` a per-frame pass window of that many frames
 * (`pageSampleGpuPassFrames`, at the window's clock step) follows the other
 * windows, as `passFrameWindow`; with 0 (the default) no such call is made and
 * the result has no `passFrameWindow` key, so a record without the opt-in is
 * the record it was before the window existed. No verdict reads it.
 *
 * @param {object} args
 * @param {{evaluate: Function}} args.page
 * @param {(page: object) => Promise<object>} args.readCensus Usually
 *   `readGpuDeviceCensus` from `lib/gpu-device-census.mjs`.
 * @param {number} args.frames The PF-1 window (the same on both arms).
 * @param {number} args.warmupFrames Unmeasured frames before it.
 * @param {number} args.passFrames The PF-2 window.
 * @param {number} [args.drainFrames] Frames after the PF-2 window for the last
 *   timestamp readbacks (default 8).
 * @param {number} [args.workDoneTimeoutMs] Per-frame bound (default 10000).
 * @param {number} [args.clockStepSeconds] Scene seconds between two frames of
 *   a window; 0 (default) renders every frame at the frozen clock.
 * @param {number} [args.frozenPassFrames] Frames of the extra frozen per-pass
 *   window; 0 (default) adds none.
 * @param {number} [args.passFrameWindow] Frames of the per-frame pass window;
 *   0 (default) adds none.
 * @param {number} [args.passFrameWindowTimeoutMs] The whole per-frame window's
 *   bound (default {@link PASS_FRAME_WINDOW_TIMEOUT_MS}).
 * @param {Array<{pause: Function, resume: Function}>} [args.seriesToPause]
 *   Machine-CPU series (`lib/cpu-sampler.mjs`) paused for the per-frame window
 *   and resumed after it, so the window's time is in none of them.
 * @returns {Promise<{warmup: object|null, frameTimes: object,
 *   census: {start: object, end: object}, passCost: object,
 *   frozenPassCost: object, clockStepSeconds: number,
 *   passFrameWindow?: object}>}
 */
export async function measureLandingPerformance({
  page,
  readCensus,
  frames,
  warmupFrames,
  passFrames,
  drainFrames = 8,
  workDoneTimeoutMs = 10000,
  clockStepSeconds = 0,
  frozenPassFrames = 0,
  passFrameWindow = 0,
  passFrameWindowTimeoutMs = PASS_FRAME_WINDOW_TIMEOUT_MS,
  seriesToPause = [],
}) {
  const step = clockStepSeconds > 0 ? clockStepSeconds : 0;
  const warmup =
    warmupFrames > 0
      ? await page.evaluate(pageSampleFrameTimes, {
          frames: 0,
          warmupFrames,
          workDoneTimeoutMs,
          clockStepSeconds: step,
        })
      : null;
  const start = await readCensus(page);
  const frameTimes = await page.evaluate(pageSampleFrameTimes, {
    frames,
    warmupFrames: 0,
    workDoneTimeoutMs,
    clockStepSeconds: step,
  });
  const end = await readCensus(page);
  const passCost =
    passFrames > 0
      ? await page.evaluate(pageSampleGpuPassCost, {
          frames: passFrames,
          drainFrames,
          workDoneTimeoutMs,
          clockStepSeconds: step,
        })
      : { available: false, reason: "no per-pass window was requested" };
  let frozenPassCost = {
    available: false,
    reason: "no frozen-clock per-pass window was requested",
  };
  if (frozenPassFrames > 0) {
    await page.evaluate(pageSampleFrameTimes, {
      frames: 0,
      warmupFrames: FROZEN_PRIME_FRAMES,
      workDoneTimeoutMs,
      clockStepSeconds: 0,
    });
    frozenPassCost = await page.evaluate(pageSampleGpuPassCost, {
      frames: frozenPassFrames,
      drainFrames,
      workDoneTimeoutMs,
      clockStepSeconds: 0,
    });
  }
  const result = {
    warmup,
    frameTimes,
    census: { start, end },
    passCost,
    frozenPassCost,
    clockStepSeconds: step,
  };
  if (passFrameWindow > 0) {
    // A page call that rejects or throws (a closed or crashed page) is the
    // window's result, unavailable with the error's text; the other windows
    // are kept.
    const windowOf = (fn, arg) =>
      Promise.resolve()
        .then(() => page.evaluate(fn, arg))
        .catch((error) => ({
          available: false,
          reason: `the per-frame window failed: ${String(error && error.message ? error.message : error)}`,
          frames: [],
          clockStepSeconds: step,
        }));
    // The pause sits inside the `try`, so every series is resumed on every way
    // out, a pause that throws included.
    try {
      for (const series of seriesToPause) {
        series.pause();
      }
      result.passFrameWindow = await windowOf(pageSampleGpuPassFrames, {
        frames: passFrameWindow,
        workDoneTimeoutMs,
        windowTimeoutMs: passFrameWindowTimeoutMs,
        clockStepSeconds: step,
      });
    } finally {
      for (const series of seriesToPause) {
        series.resume();
      }
    }
  }
  return result;
}
