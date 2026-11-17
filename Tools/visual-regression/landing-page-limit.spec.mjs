// landing-page-limit.spec.mjs - the hard per-page limit of the landing runner and its stack samples.
//
// @purpose Node spec for lib/landing-page-limit.mjs and probe-landing-cells-limited.mjs: a page that finishes passes through with any override recorded; a page that outlives the limit is recorded NOT RUN naming the limit, the expiry step runs once with that page's inputs and its answer lands on the record, and every later page is NOT RUN naming the hung page without being run; --only-pages skips the rest without running them; the override lays experimental dials and the viewport over the rig without touching it; the paused-stack sampler records frames when the page answers a pause and counts a pause that gets no answer; the busy-process reading turns two CPU reads into percentages; the runner's own flags are split from the probe's and checked; the page tracker keeps the page function in flight and the console tail; an expiry record carries them and says when the profile stop got no answer; the profile summary ranks functions by self samples.
// @status ACTIVE

import assert from "node:assert/strict";
import test, { after, before } from "node:test";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { landingRunners } from "./fixtures/probe-landing-cells-support.mjs";
import { descriptor, runLandingPage } from "./probe-landing-cells.mjs";

import {
  busyProcesses,
  evaluateName,
  framesOf,
  overrideRig,
  parseOnlyPages,
  profileTop,
  realExpiry,
  samplePausedStacks,
  trackPages,
  withPageLimit,
} from "./lib/landing-page-limit.mjs";
import {
  runnerOptions,
  splitRunnerArgs,
} from "./probe-landing-cells-limited.mjs";

const inputs = (
  cell,
  page,
  rig = {
    id: "r",
    experimental: { cloudA: 1 },
    viewport: { width: 10, height: 10 },
  },
) => ({
  run: 0,
  entry: { cell, page, kind: "capture", renderer: "webgpu" },
  rig,
});

test("limit: a page that finishes passes through, with the override recorded", async () => {
  const seen = [];
  const { runPage, state } = withPageLimit({
    runPage: async (i) => {
      seen.push(i.rig);
      return { cell: i.entry.cell, notRun: null, ok: 1 };
    },
    limitMs: 1000,
    override: { experimental: { cloudB: 2 } },
    onExpire: async () => assert.fail("no expiry"),
  });
  const record = await runPage(inputs("E-X", "scene"));
  assert.equal(record.ok, 1);
  assert.deepEqual(record.runnerOverride, { experimental: { cloudB: 2 } });
  assert.deepEqual(seen[0].experimental, { cloudA: 1, cloudB: 2 });
  assert.equal(state.hung, null);
});

test("limit: a page that outlives the limit is NOT RUN naming it, the expiry runs once, later pages are not run", async () => {
  let expiries = 0;
  let runs = 0;
  const { runPage, state } = withPageLimit({
    runPage: () => {
      runs++;
      return new Promise(() => {});
    },
    limitMs: 20,
    onExpire: async (i) => {
      expiries++;
      return { stacks: { samples: [], unanswered: 0 }, seenPage: i.entry.page };
    },
  });
  const hung = await runPage(inputs("E-ON-spatial", "hlod"));
  assert.match(
    hung.notRun,
    /page time limit 20 ms: E-ON-spatial:hlod did not finish/,
  );
  assert.equal(hung.pageLimit.hung, true);
  assert.equal(hung.pageLimit.seenPage, "hlod");
  assert.equal(hung.cell, "E-ON-spatial");
  assert.equal(hung.page, "hlod");
  const later = await runPage(inputs("E-ON-spatial", "impostor"));
  assert.match(later.notRun, /stopped after E-ON-spatial:hlod hung/);
  assert.equal(runs, 1);
  assert.equal(expiries, 1);
  assert.equal(state.hung, "E-ON-spatial:hlod");
  assert.deepEqual(
    state.pages.map((p) => p.outcome),
    ["hung", "after-hang"],
  );
});

test("limit: an expiry step that throws still records the hung page", async () => {
  const { runPage } = withPageLimit({
    runPage: () => new Promise(() => {}),
    limitMs: 10,
    onExpire: async () => {
      throw new Error("cdp gone");
    },
  });
  const record = await runPage(inputs("E-X", "scene"));
  assert.equal(record.pageLimit.error, "cdp gone");
  assert.match(record.notRun, /page time limit/);
});

test("limit: --only-pages skips every other page without running it", async () => {
  let runs = 0;
  const { runPage } = withPageLimit({
    runPage: async (i) => {
      runs++;
      return { page: i.entry.page, notRun: null };
    },
    onlyPages: parseOnlyPages("E-ON-spatial:impostor"),
    onExpire: async () => ({}),
  });
  const skipped = await runPage(inputs("E-ON-spatial", "off"));
  assert.match(skipped.notRun, /skipped by --only-pages/);
  const ran = await runPage(inputs("E-ON-spatial", "impostor"));
  assert.equal(ran.notRun, null);
  assert.equal(runs, 1);
});

test("filter and override: parsing and the untouched rig", () => {
  assert.equal(parseOnlyPages(""), null);
  assert.deepEqual([...parseOnlyPages(" a:b , c:d ")], ["a:b", "c:d"]);
  assert.throws(() => parseOnlyPages("nocolon"), /not cell:page/);
  const rig = {
    id: "r",
    experimental: { cloudA: 1 },
    viewport: { width: 1, height: 1 },
  };
  assert.equal(overrideRig(rig, null).rig, rig);
  const { rig: staged, runnerOverride } = overrideRig(rig, {
    experimental: { cloudSpatialProxyWidth: 128 },
    viewport: { width: 640, height: 360 },
  });
  assert.deepEqual(staged.experimental, {
    cloudA: 1,
    cloudSpatialProxyWidth: 128,
  });
  assert.deepEqual(staged.viewport, { width: 640, height: 360 });
  assert.deepEqual(rig.experimental, { cloudA: 1 });
  assert.deepEqual(runnerOverride.viewport, { width: 640, height: 360 });
});

/** A CDP session whose pauses are answered when `answer` is true. */
function fakeSession({ answer }) {
  const listeners = {};
  const sent = [];
  return {
    sent,
    on(name, fn) {
      listeners[name] = fn;
    },
    off(name) {
      delete listeners[name];
    },
    async send(method) {
      sent.push(method);
      if (method === "Debugger.pause" && answer) {
        setTimeout(() =>
          listeners["Debugger.paused"]?.({
            reason: "other",
            callFrames: [
              {
                functionName: "prepare",
                url: "http://localhost:8231/Build/CesiumUnminified/index.js",
                location: { lineNumber: 99, columnNumber: 4 },
              },
              {
                functionName: "",
                url: "x.js",
                location: { lineNumber: 0, columnNumber: 0 },
              },
            ],
          }),
        );
      }
      return {};
    },
  };
}

test("stacks: answered pauses carry their frames and are resumed", async () => {
  const session = fakeSession({ answer: true });
  const result = await samplePausedStacks(session, {
    samples: 2,
    gapMs: 0,
    waitMs: 200,
  });
  assert.equal(result.unanswered, 0);
  assert.equal(result.samples.length, 2);
  assert.deepEqual(result.samples[0].frames, [
    "prepare Build/CesiumUnminified/index.js:100:5",
    "(anonymous) x.js:1:1",
  ]);
  assert.equal(session.sent.filter((m) => m === "Debugger.resume").length, 2);
});

test("stacks: a pause with no answer is counted as no JavaScript running", async () => {
  const result = await samplePausedStacks(fakeSession({ answer: false }), {
    samples: 2,
    gapMs: 0,
    waitMs: 20,
  });
  assert.equal(result.unanswered, 2);
  assert.match(result.samples[0].reason, /no JavaScript ran/);
});

test("processes: two CPU reads give each process's busy percentage, busiest first", () => {
  const rows = busyProcesses(
    {
      processInfo: [
        { type: "renderer", id: 1, cpuTime: 10 },
        { type: "gpu", id: 2, cpuTime: 5 },
      ],
    },
    {
      processInfo: [
        { type: "renderer", id: 1, cpuTime: 10.2 },
        { type: "gpu", id: 2, cpuTime: 7 },
        { type: "browser", id: 3, cpuTime: 1 },
      ],
    },
    2000,
  );
  assert.deepEqual(
    rows.map((r) => [r.type, r.busyPct]),
    [
      ["gpu", 100],
      ["renderer", 10],
      ["browser", null],
    ],
  );
  assert.equal(framesOf({}).length, 0);
});

test("runner: its own flags are split from the probe's and checked", () => {
  const { own, rest } = splitRunnerArgs([
    "--cells",
    "E-ON-spatial",
    "--page-limit-ms",
    "90000",
    "--only-pages",
    "E-ON-spatial:hlod",
    "--viewport",
    "640x360",
  ]);
  assert.deepEqual(rest, ["--cells", "E-ON-spatial"]);
  const options = runnerOptions(own);
  assert.equal(options.limitMs, 90000);
  assert.deepEqual([...options.onlyPages], ["E-ON-spatial:hlod"]);
  assert.deepEqual(options.override.viewport, { width: 640, height: 360 });
  assert.equal(runnerOptions({}).limitMs, 90000);
  assert.throws(
    () => runnerOptions({ "--page-limit-ms": "10" }),
    /at least 1000/,
  );
  assert.throws(() => splitRunnerArgs(["--only-pages"]), /requires a value/);
});

let tempRoot;
before(() => {
  tempRoot = mkLaneTmp("landing-page-limit-");
});
after(() => {
  removeLaneTmp(tempRoot);
});
const { p14Run } = landingRunners(() => tempRoot);

test("end to end: the real probe with one page hanging writes its report, the hung page NOT RUN with its limit", async () => {
  let expiries = 0;
  const limited = withPageLimit({
    runPage: (i) =>
      i.entry.cell === "E-G" ? new Promise(() => {}) : runLandingPage(i),
    limitMs: 50,
    onExpire: async () => {
      expiries++;
      return { stopped: "fake" };
    },
  });
  const previous = descriptor.pageRunner;
  descriptor.pageRunner = limited.runPage;
  try {
    const { report } = await p14Run("e2e-hang", [
      "--cells",
      "E-F,E-G,E-O",
      "--renderer",
      "webgpu",
    ]);
    const byCell = Object.fromEntries(report.pages.map((p) => [p.cell, p]));
    assert.equal(byCell["E-F"].notRun, null);
    assert.match(
      byCell["E-G"].notRun,
      /page time limit 50 ms: E-G:scene did not finish/,
    );
    assert.equal(byCell["E-G"].pageLimit.stopped, "fake");
    assert.match(byCell["E-O"].notRun, /stopped after E-G:scene hung/);
    assert.ok(
      report.verdicts.some(
        (v) => v.id === "E-G:webgpu:scene:run0:stage" && v.notRun === true,
      ),
    );
    assert.equal(expiries, 1);
  } finally {
    descriptor.pageRunner = previous;
  }
});

/** A browser whose pages print console lines and run evaluates the case controls. */
function fakeBrowser() {
  const pages = [];
  return {
    pages,
    async newContext() {
      return {
        async newPage() {
          const listeners = [];
          const page = {
            on(name, fn) {
              if (name === "console") listeners.push(fn);
            },
            print(type, text) {
              for (const fn of listeners)
                fn({ type: () => type, text: () => text });
            },
            async evaluate(fn, arg) {
              return typeof arg?.wait === "object" ? arg.wait : "done";
            },
          };
          pages.push(page);
          return page;
        },
      };
    },
  };
}

test("tracker: it keeps the page function in flight and the console tail, and forgets a finished evaluate", async () => {
  const browser = fakeBrowser();
  const tracker = trackPages(browser, { consoleLines: 2 });
  const context = await browser.newContext();
  const page = await context.newPage();
  assert.equal(tracker.current(), page);
  page.print("debug", "[cloud-lifecycle] begin 1 at 5");
  page.print("debug", "[cloud-lifecycle] end 1 took 3 ms");
  page.print("debug", "[cloud-lifecycle] begin 2 at 9");
  assert.deepEqual(
    tracker.consoleTail().map((l) => l.text),
    ["[cloud-lifecycle] end 1 took 3 ms", "[cloud-lifecycle] begin 2 at 9"],
  );
  let release;
  const blocked = new Promise((r) => {
    release = r;
  });
  const running = page.evaluate(function pageMeasureStartup() {}, {
    wait: blocked,
  });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(tracker.inFlight().name, "pageMeasureStartup");
  release("x");
  await running;
  assert.equal(tracker.inFlight(), null);
  assert.equal(evaluateName("() => 1"), "() => 1");
});

test("expiry: the record carries the function in flight, the console tail and an unanswered profile stop", async () => {
  const tracker = {
    inFlight: () => ({
      name: "pageMeasureStartup",
      sinceMs: 1,
      runningMs: 90000,
    }),
    consoleTail: () => [
      { atMs: 1, type: "debug", text: "[cloud-lifecycle] begin 7 at 1" },
    ],
    profiler: () => ({ session: { send: () => new Promise(() => {}) } }),
  };
  const browser = {
    async newBrowserCDPSession() {
      return {
        send: async () => ({
          processInfo: [{ type: "browser", id: 9, cpuTime: 1 }],
        }),
      };
    },
    close: async () => {},
  };
  const answer = await realExpiry({
    browser,
    currentPage: () => null,
    tracker,
    kill: () => assert.fail("closed, no kill"),
    limits: { profileStopWaitMs: 20, cpuGapMs: 1, closeMs: 100 },
  })();
  assert.equal(answer.inFlight.name, "pageMeasureStartup");
  assert.match(answer.consoleTail[0].text, /begin 7/);
  assert.equal(answer.profile.answered, false);
  assert.match(answer.profile.reason, /no answer within 20 ms/);
  assert.equal(answer.stopped, "browser.close");
});

test("profile: the heaviest functions by self samples", () => {
  const top = profileTop({
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 } },
      {
        id: 2,
        callFrame: {
          functionName: "replace",
          url: "http://x/Build/CesiumUnminified/index.js",
          lineNumber: 41,
        },
      },
      { id: 3, callFrame: { functionName: "", url: "a.js", lineNumber: 0 } },
    ],
    samples: [2, 2, 3, 2],
  });
  assert.deepEqual(top, [
    { frame: "replace Build/CesiumUnminified/index.js:42", selfSamples: 3 },
    { frame: "(anonymous) a.js:1", selfSamples: 1 },
  ]);
});
