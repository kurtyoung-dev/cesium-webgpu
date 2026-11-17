/**
 * A hard time limit per landing page, enforced from outside the page, with
 * stack samples of a page that hangs.
 * @purpose Runner piece for probe-landing-cells-limited.mjs: wraps the landing probe's page runner (descriptor.pageRunner) so every planned page races a hard limit (default 90 s) kept in Node; on expiry it samples the page's main thread through the browser's CDP session (Debugger.pause, the paused call frames, Debugger.resume, several times; a page whose main thread runs no JavaScript answers no pause), reads the browser's processes and their CPU twice (SystemInfo.getProcessInfo), records the page function in flight, the page's last console lines and (opt-in) the sampling profile started before its navigation (trackPages), stops the browser it started (close, then a kill of the browser process tree), records the page as NOT RUN naming the limit with the samples, and records every later page as NOT RUN naming the page that hung; plus the --only-pages filter (cell:page) and a recorded per-page experimental-dial or viewport override for diagnosis; the parts that decide are pure and take their page, clock and process seams as arguments.
 * @status ACTIVE
 *
 * WHY OUTSIDE THE PAGE. A page whose main thread spins cannot answer
 * `page.evaluate`, and the probe's own budgets wait on the page, so a hung
 * page held the machine's Edge slot for minutes and the invocation wrote no
 * report. The limit here is a Node timer around the whole page; the page's
 * promise is abandoned (its rejection swallowed) once the browser is stopped.
 *
 * WHAT A SAMPLE SAYS. `Debugger.pause` interrupts running JavaScript, so a
 * paused event's top frames are where the main thread was. A pause that is
 * never answered within `pauseWaitMs` means no JavaScript ran in that time:
 * the main thread was idle or blocked outside JavaScript. The process reading
 * (CPU seconds per browser process, two reads `cpuGapMs` apart) says which
 * process was busy: the renderer, the GPU process or another.
 *
 * @module Tools/visual-regression/lib/landing-page-limit
 */

/** The limits and the sampling. */
export const PAGE_LIMIT_DEFAULTS = Object.freeze({
  limitMs: 90_000,
  closeMs: 10_000,
  pauseSamples: 6,
  pauseGapMs: 250,
  pauseWaitMs: 3_000,
  cpuGapMs: 2_000,
  topFrames: 15,
  profileStopWaitMs: 20_000,
});

/**
 * The `--only-pages` filter: `cell:page` items, comma-separated. Empty means
 * every page. Pure.
 *
 * @param {string|undefined|null} value
 * @returns {Set<string>|null}
 */
export function parseOnlyPages(value) {
  const items = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  for (const item of items) {
    if (!/^[^:]+:[^:]+$/.test(item)) {
      throw new TypeError(`--only-pages item ${item} is not cell:page`);
    }
  }
  return items.length > 0 ? new Set(items) : null;
}

/**
 * The rig a page stages with the runner's override laid over it, and the
 * record of the override; the rig record is not modified. Pure.
 *
 * @param {object} rig
 * @param {{experimental?: object, viewport?: {width: number, height: number}}|null} override
 * @returns {{rig: object, runnerOverride: object|null}}
 */
export function overrideRig(rig, override) {
  if (!override || (!override.experimental && !override.viewport)) {
    return { rig, runnerOverride: null };
  }
  const staged = { ...rig };
  if (override.experimental) {
    staged.experimental = {
      ...(rig.experimental ?? {}),
      ...override.experimental,
    };
  }
  if (override.viewport) {
    staged.viewport = { ...override.viewport };
  }
  return { rig: staged, runnerOverride: JSON.parse(JSON.stringify(override)) };
}

const label = (entry) => `${entry.cell}:${entry.page}`;

const baseRecord = (inputs) => ({
  run: inputs.run,
  cell: inputs.entry.cell,
  rig: inputs.rig?.id ?? null,
  kind: inputs.entry.kind,
  renderer: inputs.entry.renderer,
  page: inputs.entry.page,
});

/**
 * Wrap a page runner with the limit, the filter and the override.
 *
 * @param {object} args
 * @param {(inputs: object) => Promise<object>} args.runPage The probe's page runner.
 * @param {number} [args.limitMs]
 * @param {Set<string>|null} [args.onlyPages]
 * @param {object|null} [args.override]
 * @param {(inputs: object) => Promise<object>} args.onExpire Samples and stops
 *   the browser; its answer goes on the hung page's record as `pageLimit`.
 * @param {(fn: Function, ms: number) => unknown} [args.setTimer]
 * @param {(handle: unknown) => void} [args.clearTimer]
 * @returns {{runPage: (inputs: object) => Promise<object>, state: object}}
 */
export function withPageLimit({
  runPage,
  limitMs = PAGE_LIMIT_DEFAULTS.limitMs,
  onlyPages = null,
  override = null,
  onExpire,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (handle) => clearTimeout(handle),
}) {
  const state = { hung: null, pages: [] };
  const wrapped = async (inputs) => {
    const name = label(inputs.entry);
    if (onlyPages && !onlyPages.has(name)) {
      state.pages.push({ page: name, outcome: "skipped" });
      return {
        ...baseRecord(inputs),
        notRun: `skipped by --only-pages (${[...onlyPages].join(", ")})`,
      };
    }
    if (state.hung) {
      state.pages.push({ page: name, outcome: "after-hang" });
      return {
        ...baseRecord(inputs),
        notRun: `not run: the browser was stopped after ${state.hung} hung`,
      };
    }
    const { rig, runnerOverride } = overrideRig(inputs.rig, override);
    const started = Date.now();
    const work = Promise.resolve().then(() => runPage({ ...inputs, rig }));
    let timer;
    const expired = new Promise((resolve) => {
      timer = setTimer(() => resolve(EXPIRED), limitMs);
    });
    const winner = await Promise.race([work, expired]);
    if (winner !== EXPIRED) {
      clearTimer(timer);
      state.pages.push({
        page: name,
        outcome: "finished",
        ms: Date.now() - started,
      });
      return runnerOverride ? { ...winner, runnerOverride } : winner;
    }
    // The page's own promise settles after the browser is stopped; it is not a result.
    work.catch(() => {});
    state.hung = name;
    let pageLimit;
    try {
      pageLimit = await onExpire(inputs);
    } catch (error) {
      pageLimit = { error: String(error?.message ?? error) };
    }
    state.pages.push({ page: name, outcome: "hung", ms: Date.now() - started });
    return {
      ...baseRecord({ ...inputs, rig }),
      notRun: `page time limit ${limitMs} ms: ${name} did not finish; the browser was stopped`,
      ...(runnerOverride ? { runnerOverride } : {}),
      pageLimit: { limitMs, hung: true, ...pageLimit },
    };
  };
  return { runPage: wrapped, state };
}

const EXPIRED = Symbol("page-limit-expired");

/**
 * The top frames of a paused event, as `function url:line:column`. Pure.
 *
 * @param {{callFrames?: object[]}} paused
 * @param {number} [limit]
 * @returns {string[]}
 */
export function framesOf(paused, limit = PAGE_LIMIT_DEFAULTS.topFrames) {
  return (paused?.callFrames ?? []).slice(0, limit).map((frame) => {
    const where = frame.location ?? {};
    const url = String(frame.url ?? "").replace(/^.*\/Build\//, "Build/");
    return `${frame.functionName || "(anonymous)"} ${url}:${(where.lineNumber ?? 0) + 1}:${(where.columnNumber ?? 0) + 1}`;
  });
}

/**
 * Sample a page's main thread through a CDP session: pause, read the frames,
 * resume, `samples` times. A pause with no answer within `waitMs` is recorded
 * as such.
 *
 * @param {{send: Function, on: Function, off?: Function}} session
 * @param {{samples?: number, gapMs?: number, waitMs?: number,
 *   sleep?: (ms: number) => Promise<void>}} [options]
 * @returns {Promise<{samples: Array<{frames?: string[], reason?: string,
 *   answered: boolean}>, unanswered: number}>}
 */
export async function samplePausedStacks(session, options = {}) {
  const samples = options.samples ?? PAGE_LIMIT_DEFAULTS.pauseSamples;
  const gapMs = options.gapMs ?? PAGE_LIMIT_DEFAULTS.pauseGapMs;
  const waitMs = options.waitMs ?? PAGE_LIMIT_DEFAULTS.pauseWaitMs;
  const sleep =
    options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const out = [];
  let unanswered = 0;
  let pending = null;
  const onPaused = (event) => {
    if (pending) {
      pending(event);
    }
  };
  session.on("Debugger.paused", onPaused);
  const timed = (promise) =>
    Promise.race([promise, sleep(waitMs).then(() => TIMED_OUT)]);
  const nextPause = () =>
    new Promise((resolve) => {
      pending = resolve;
    });
  try {
    const enabled = await timed(session.send("Debugger.enable"));
    if (enabled === TIMED_OUT) {
      return {
        samples: [{ answered: false, reason: "Debugger.enable got no answer" }],
        unanswered: 1,
      };
    }
    for (let i = 0; i < samples; i++) {
      const paused = nextPause();
      session.send("Debugger.pause").catch(() => {});
      const event = await timed(paused);
      pending = null;
      if (event === TIMED_OUT) {
        unanswered++;
        out.push({
          answered: false,
          reason: `no pause within ${waitMs} ms: no JavaScript ran`,
        });
      } else {
        out.push({
          answered: true,
          reason: event.reason,
          frames: framesOf(event),
        });
        await timed(session.send("Debugger.resume").catch(() => {}));
      }
      await sleep(gapMs);
    }
  } finally {
    session.off?.("Debugger.paused", onPaused);
  }
  return { samples: out, unanswered };
}

const TIMED_OUT = Symbol("timed-out");

/**
 * Which browser process was busy: CPU seconds per process from two
 * `SystemInfo.getProcessInfo` reads. Pure.
 *
 * @param {{processInfo?: Array<{type: string, id: number, cpuTime: number}>}} first
 * @param {{processInfo?: Array<{type: string, id: number, cpuTime: number}>}} second
 * @param {number} gapMs
 * @returns {Array<{type: string, id: number, cpuTime: number, busyPct: number|null}>}
 */
export function busyProcesses(first, second, gapMs) {
  const before = new Map(
    (first?.processInfo ?? []).map((p) => [p.id, p.cpuTime]),
  );
  return (second?.processInfo ?? [])
    .map((p) => ({
      type: p.type,
      id: p.id,
      cpuTime: p.cpuTime,
      busyPct:
        before.has(p.id) && gapMs > 0
          ? Math.round(((p.cpuTime - before.get(p.id)) / (gapMs / 1000)) * 100)
          : null,
    }))
    .sort((a, b) => (b.busyPct ?? -1) - (a.busyPct ?? -1));
}

/**
 * The expiry step for a real browser: stack samples of the current page, the
 * process reading, then the browser stopped (close; if that does not return
 * within `closeMs`, the browser process tree killed through `kill`).
 *
 * @param {object} args
 * @param {object} args.browser The runtime-launched browser.
 * @param {() => object|null} args.currentPage The page the runner last opened.
 * @param {(pid: number) => unknown} args.kill Kills a process tree.
 * @param {object|null} [args.tracker] {@link trackPages}'s answer: the
 *   function in flight, the console tail and the profile go on the record.
 * @param {object} [args.limits]
 * @returns {() => Promise<object>}
 */
export function realExpiry({
  browser,
  currentPage,
  kill,
  tracker = null,
  limits = {},
}) {
  const options = { ...PAGE_LIMIT_DEFAULTS, ...limits };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return async () => {
    const answer = { stopped: null };
    if (tracker) {
      answer.inFlight = tracker.inFlight();
      answer.consoleTail = tracker.consoleTail();
      const profiler = tracker.profiler();
      if (profiler?.session) {
        const stopped = await Promise.race([
          profiler.session.send("Profiler.stop").then(
            (r) => r,
            (e) => ({ error: String(e?.message ?? e) }),
          ),
          sleep(options.profileStopWaitMs).then(() => null),
        ]);
        answer.profile =
          stopped === null
            ? {
                answered: false,
                reason: `Profiler.stop got no answer within ${options.profileStopWaitMs} ms`,
              }
            : stopped.error
              ? { answered: false, reason: stopped.error }
              : {
                  answered: true,
                  samples: stopped.profile?.samples?.length ?? 0,
                  top: profileTop(stopped.profile),
                };
      } else if (profiler) {
        answer.profile = {
          answered: false,
          reason: profiler.error ?? "not started",
        };
      }
    }
    const page = currentPage();
    if (page) {
      try {
        const session = await Promise.race([
          page.context().newCDPSession(page),
          sleep(options.pauseWaitMs).then(() => null),
        ]);
        answer.stacks = session
          ? await samplePausedStacks(session, {
              samples: options.pauseSamples,
              gapMs: options.pauseGapMs,
              waitMs: options.pauseWaitMs,
            })
          : {
              samples: [],
              unanswered: 0,
              error: "no CDP session for the page",
            };
      } catch (error) {
        answer.stacks = { error: String(error?.message ?? error) };
      }
    }
    let browserPid = null;
    try {
      const cdp = await browser.newBrowserCDPSession();
      const first = await cdp.send("SystemInfo.getProcessInfo");
      await sleep(options.cpuGapMs);
      const second = await cdp.send("SystemInfo.getProcessInfo");
      answer.processes = busyProcesses(first, second, options.cpuGapMs);
      browserPid =
        answer.processes.find((p) => p.type === "browser")?.id ?? null;
    } catch (error) {
      answer.processes = { error: String(error?.message ?? error) };
    }
    const closed = await Promise.race([
      browser.close().then(
        () => true,
        () => false,
      ),
      sleep(options.closeMs).then(() => false),
    ]);
    answer.stopped = closed ? "browser.close" : "close did not return";
    if (!closed && browserPid !== null) {
      kill(browserPid);
      answer.stopped = `killed the browser process tree ${browserPid}`;
    }
    return answer;
  };
}

/**
 * The name a page function goes by in a record. Pure.
 *
 * @param {unknown} fn What `page.evaluate` was given.
 * @returns {string}
 */
export function evaluateName(fn) {
  if (typeof fn === "function") {
    return fn.name || String(fn).slice(0, 60);
  }
  return String(fn).slice(0, 60);
}

/**
 * Keep, without changing what any page does: the page a browser last opened,
 * the page function it is running now (name and start), the last console
 * lines it printed (which reach Node as they are printed, so the lines before
 * a hang are kept although the page no longer answers), and, with
 * `profile`, a sampling profiler started on it before its navigation.
 *
 * @param {object} browser
 * @param {{consoleLines?: number, profile?: boolean,
 *   samplingIntervalUs?: number}} [options]
 * @returns {{current: () => object|null, inFlight: () => object|null,
 *   consoleTail: () => object[], profiler: () => object|null}}
 */
export function trackPages(browser, options = {}) {
  const keep = options.consoleLines ?? 40;
  let current = null;
  let inFlight = null;
  let tail = [];
  let profiler = null;
  const newContext = browser.newContext;
  browser.newContext = async function (...args) {
    const context = await newContext.apply(browser, args);
    const newPage = context.newPage;
    context.newPage = async function (...pageArgs) {
      const page = await newPage.apply(context, pageArgs);
      current = page;
      inFlight = null;
      tail = [];
      profiler = null;
      const created = Date.now();
      page.on?.("console", (message) => {
        tail.push({
          atMs: Date.now() - created,
          type: message.type(),
          text: String(message.text()).slice(0, 300),
        });
        if (tail.length > keep) {
          tail.shift();
        }
      });
      if (options.profile === true) {
        try {
          const session = await page.context().newCDPSession(page);
          await session.send("Profiler.enable");
          await session.send("Profiler.setSamplingInterval", {
            interval: options.samplingIntervalUs ?? 1000,
          });
          await session.send("Profiler.start");
          profiler = { session, startedMs: Date.now() - created };
        } catch (error) {
          profiler = { error: String(error?.message ?? error) };
        }
      }
      const evaluate = page.evaluate;
      page.evaluate = async function (fn, ...rest) {
        const mine = {
          name: evaluateName(fn),
          sinceMs: Date.now() - created,
          startedAt: Date.now(),
        };
        inFlight = mine;
        try {
          return await evaluate.call(page, fn, ...rest);
        } finally {
          if (inFlight === mine) {
            inFlight = null;
          }
        }
      };
      return page;
    };
    return context;
  };
  return {
    current: () => current,
    inFlight: () =>
      inFlight
        ? {
            name: inFlight.name,
            sinceMs: inFlight.sinceMs,
            runningMs: Date.now() - inFlight.startedAt,
          }
        : null,
    consoleTail: () => [...tail],
    profiler: () => profiler,
  };
}

/**
 * The heaviest functions of a CDP CPU profile by self samples. Pure.
 *
 * @param {{nodes?: object[], samples?: number[]}} profile
 * @param {number} [limit]
 * @returns {Array<{frame: string, selfSamples: number}>}
 */
export function profileTop(profile, limit = 15) {
  const counts = new Map();
  for (const id of profile?.samples ?? []) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const byFrame = new Map();
  for (const node of profile?.nodes ?? []) {
    const n = counts.get(node.id) ?? 0;
    if (n === 0) {
      continue;
    }
    const c = node.callFrame ?? {};
    const url = String(c.url ?? "").replace(/^.*\/Build\//, "Build/");
    const frame = `${c.functionName || "(anonymous)"} ${url}:${(c.lineNumber ?? 0) + 1}`;
    byFrame.set(frame, (byFrame.get(frame) ?? 0) + n);
  }
  return [...byFrame.entries()]
    .map(([frame, selfSamples]) => ({ frame, selfSamples }))
    .sort((a, b) => b.selfSamples - a.selfSamples)
    .slice(0, limit);
}
