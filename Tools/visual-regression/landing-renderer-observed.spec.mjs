// landing-renderer-observed.spec.mjs - the landing probe reads only the renderer it asked for. Pure Node: no browser, no GPU.
// @purpose Asserts that a landing page whose stage observed another renderer than the one the page requested (a WebGPU page that came up on WebGL) is NOT RUN with `renderer-mismatch: requested webgpu, observed webgl`, judged by no verdict but `stage` and `renderer`, keeps what the page can say about the fallback, makes the run exit non-zero and never reaches a capture (run end to end on the fake browser, the other page of the run unchanged); that a matching page passes its `renderer` verdict; and that a page of a merged prior report or of the base report that was banked with `notRun: null` on the other renderer reads NOT RUN the same way, so its capture enters neither an arm's pair nor its repeat floor; each deciding branch is shown dead by an inertness mutant.
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.
// Signed: Mazarbul (water-kit round 3, lease 1).
//
// The run goes through the runtime's own `runProbe` over the fake browser (lib/landing-fake-browser.mjs),
// whose `rendererOf` seam makes a page's context report the other renderer; the merged and base cases
// feed the probe's own merge and base-report readers a banked page record of the shape a first sitting
// wrote (stage.rendererType "webgl" on a page that asked for "webgpu", notRun null, a capture).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { crossRendererComparisons } from "./lib/metrics/landing-cross-page.mjs";
import { PROBE_EXIT_CODES } from "./lib/probe-runtime.mjs";
import {
  compareArms,
  groupArms,
  landingVerdicts,
  markRendererMismatch,
  pagesWithMergedRuns,
  readComparisonInputs,
  readMergeReports,
  rendererCheckOf,
  rendererFallbackEvidence,
} from "./probe-landing-cells.mjs";
import {
  landingRunners,
  p14Log,
  pfRecord,
  reportOf,
  writePng,
} from "./fixtures/probe-landing-cells-support.mjs";

const VERDICTS_MODULE = fileURLToPath(
  new URL("./lib/landing-verdicts.mjs", import.meta.url),
);

let TEMP_ROOT = "";

before(() => {
  TEMP_ROOT = mkLaneTmp("landing-renderer-observed-");
});

after(() => {
  removeLaneTmp(TEMP_ROOT);
});

const { p14Run } = landingRunners(() => TEMP_ROOT);

const WEBGPU_PAGE = "E-D:webgpu:scene:run0";
const WEBGL_PAGE = "E-D:webgl:scene:run0";

/** The verdicts of one page of a run, by the id's prefix. */
const ofPage = (verdicts, page) =>
  verdicts.filter((verdict) => verdict.id.startsWith(`${page}:`));

/** What a WebGPU page that fell back says on the console. */
const FALLBACK_LINES = ({ url }) =>
  url.includes("renderer=webgpu")
    ? [
        { type: "error", text: "Failed to request a WebGPU adapter" },
        { type: "warning", text: "falling back to WebGL" },
        { type: "log", text: "unrelated line" },
      ]
    : [];

/** Every page's context reports WebGL: the WebGPU page asked for another one. */
const EVERY_PAGE_ON_WEBGL = { rendererOf: () => "webgl" };

// R1 -------------------------------------------------------------------------

test("R1: a WebGPU page whose stage reads webgl is NOT RUN naming both renderers, judged by no other verdict, and the run exits non-zero", async () => {
  const { code, verdicts, report } = await p14Run("r1", ["--cells", "E-D"], {
    ...EVERY_PAGE_ON_WEBGL,
    consoleMessages: FALLBACK_LINES,
  });
  const reason = "renderer-mismatch: requested webgpu, observed webgl";
  const page = ofPage(verdicts, WEBGPU_PAGE);
  assert.deepEqual(page.map((verdict) => verdict.id).sort(), [
    `${WEBGPU_PAGE}:renderer`,
    `${WEBGPU_PAGE}:stage`,
  ]);
  for (const verdict of page) {
    assert.notEqual(verdict.pass, true, verdict.id);
    assert.equal(verdict.notRun, true, verdict.id);
    assert.equal(verdict.reason, reason, verdict.id);
  }
  const renderer = page.find((verdict) => verdict.id.endsWith(":renderer"));
  assert.equal(renderer.requested, "webgpu");
  assert.equal(renderer.observed, "webgl");
  assert.notEqual(code, PROBE_EXIT_CODES.OK);
  assert.equal(code, PROBE_EXIT_CODES.FAILURE);

  // The page's record: NOT RUN, no capture, and what the page can say why.
  const record = report.pages.find(
    (entry) => entry.renderer === "webgpu" && entry.cell === "E-D",
  );
  assert.equal(record.notRun, reason);
  assert.equal(record.capture, undefined);
  // The page was not read past its stage: no startup, census or gate record.
  assert.equal(record.startup, undefined, "the page took no startup reading");
  assert.equal(record.census, undefined, "the page took no census");
  assert.equal(record.gate, undefined, "the page took no gate reading");
  assert.equal(record.rendererCheck.match, false);
  const why = record.rendererCheck.why;
  assert.equal(why.contextRenderer, "webgl");
  assert.deepEqual(why.gpuAdapter, { available: false, reason: "webgl" });
  assert.deepEqual(why.armedDevices, { armed: 1, found: 1, total: 1 });
  assert.equal(why.consoleErrorCount, 1);
  assert.deepEqual(why.consoleErrors, [
    "error: Failed to request a WebGPU adapter",
  ]);
  assert.deepEqual(why.gpuLines, [
    "error: Failed to request a WebGPU adapter",
    "warning: falling back to WebGL",
  ]);
  assert.equal(why.gate.errorCount, 0);
});

// R2 -------------------------------------------------------------------------

test("R2: a page on the renderer it asked for passes its renderer verdict, and every other page of the run reads as it does in the run that fell back", async () => {
  const fell = await p14Run("r2-fell", ["--cells", "E-D"], {
    ...EVERY_PAGE_ON_WEBGL,
    consoleMessages: FALLBACK_LINES,
  });
  const matched = await p14Run("r2-matched", ["--cells", "E-D"], {
    consoleMessages: FALLBACK_LINES,
  });
  assert.equal(matched.code, PROBE_EXIT_CODES.OK);
  const pages = ofPage(matched.verdicts, WEBGPU_PAGE);
  const renderer = pages.find((verdict) => verdict.id.endsWith(":renderer"));
  assert.equal(renderer.pass, true);
  assert.equal(renderer.notRun, false);
  assert.equal(renderer.requested, "webgpu");
  assert.equal(renderer.observed, "webgpu");
  assert.ok(
    pages.some((verdict) => verdict.id.endsWith(":onmessage-unchanged")),
    "a matching page keeps its other verdicts",
  );
  const matchedRecord = matched.report.pages.find(
    (entry) => entry.renderer === "webgpu",
  );
  assert.ok(matchedRecord.capture, "a matching page captures");
  assert.equal(matchedRecord.rendererCheck.match, true);
  // The negative control: the WebGL page asked for WebGL on both runs.
  const shape = (verdicts) =>
    ofPage(verdicts, WEBGL_PAGE).map(({ id, pass, notRun }) => [
      id,
      pass,
      notRun,
    ]);
  assert.deepEqual(shape(matched.verdicts), shape(fell.verdicts));
  assert.ok(shape(fell.verdicts).length >= 3);
  assert.ok(
    shape(fell.verdicts).every(([, pass, notRun]) => pass && !notRun),
    "the WebGL page's verdicts all pass",
  );
});

test("R2: the renderer check reads a stage that answered nothing as NOT RUN, ignores case, and judges nothing without a stage or a requested renderer", () => {
  assert.equal(rendererCheckOf({ renderer: "webgpu" }), null);
  assert.equal(rendererCheckOf({ renderer: "webgpu", stage: null }), null);
  assert.equal(rendererCheckOf({ stage: { rendererType: "webgl" } }), null);
  const ok = rendererCheckOf({
    renderer: "webgpu",
    stage: { rendererType: "WebGPU" },
  });
  assert.equal(ok.match, true);
  assert.equal(ok.observed, "webgpu");
  const unread = rendererCheckOf({ renderer: "webgpu", stage: {} });
  assert.equal(unread.match, false);
  assert.equal(unread.observed, null);
  assert.match(unread.reason, /^renderer-unread: requested webgpu/);
  const other = rendererCheckOf({
    renderer: "webgl",
    stage: { rendererType: "webgpu" },
  });
  assert.equal(
    other.reason,
    "renderer-mismatch: requested webgl, observed webgpu",
  );
});

test("R2: the fallback evidence never throws on a page that says nothing", () => {
  const empty = rendererFallbackEvidence();
  assert.equal(empty.contextRenderer, null);
  assert.equal(empty.gpuAdapter, null);
  assert.equal(empty.armedDevices, null);
  assert.equal(empty.gate, null);
  assert.equal(empty.consoleErrorCount, 0);
  assert.deepEqual(empty.consoleErrors, []);
  assert.deepEqual(empty.gpuLines, []);
});

// The fake browser's seams (contracts other pieces of the round rely on) -------

test("F: the fake browser's stage answer names the renderer the page's context reports and the adapter a WebGPU page reads", async () => {
  const { report } = await p14Run("f-adapter", ["--cells", "E-D"], {
    gpuAdapter: { vendor: "acme", architecture: "arch-9", device: "d-1" },
  });
  const stageOf = (renderer) =>
    report.pages.find((entry) => entry.renderer === renderer).stage;
  assert.equal(stageOf("webgpu").rendererType, "webgpu");
  assert.deepEqual(stageOf("webgpu").gpuAdapter, {
    available: true,
    vendor: "acme",
    architecture: "arch-9",
    device: "d-1",
    description: "fake adapter",
  });
  assert.equal(stageOf("webgl").rendererType, "webgl");
  assert.deepEqual(stageOf("webgl").gpuAdapter, {
    available: false,
    reason: "webgl",
  });
  // A page that fell back reads the WebGL answer whatever it asked for.
  const fell = await p14Run("f-adapter-fell", ["--cells", "E-D"], {
    rendererOf: () => "webgl",
  });
  const fellStage = fell.report.pages.find(
    (entry) => entry.renderer === "webgpu",
  ).stage;
  assert.equal(fellStage.rendererType, "webgl");
  assert.deepEqual(fellStage.gpuAdapter, { available: false, reason: "webgl" });
});

test("F: a page function whose source names pageReadFrustumSplits is answered with the reader's nothing-to-read shape, or with the spec's own answer", async () => {
  const { makeFakeBrowser } = await import("./lib/landing-fake-browser.mjs");
  const askFrustumSplits = async (options) => {
    const log = p14Log();
    const browser = makeFakeBrowser(log, options);
    const context = await browser.newContext({});
    const page = await context.newPage();
    // Named as the page function is, with the page-side reads a real one has
    // that the fake would otherwise take for its census or pipeline reads.
    function pageReadFrustumSplits() {
      return globalThis._webgpuCache?.performance;
    }
    return page.evaluate(pageReadFrustumSplits, { rows: 4 });
  };
  assert.deepEqual(await askFrustumSplits({}), {
    available: false,
    reason: "fake browser",
  });
  assert.deepEqual(
    await askFrustumSplits({
      frustumSplits: ({ arg }) => ({ available: true, rows: arg.rows }),
    }),
    { available: true, rows: 4 },
  );
});

// R3 -------------------------------------------------------------------------

/** A WebGPU E-D page as a first sitting banked it: asked for webgpu, ran on webgl, notRun null. */
function bankedFallbackPage(dir, { changed }) {
  return pfRecord({
    run: 0,
    renderer: "webgpu",
    capture: {
      name: "banked",
      path: writePng(path.join(dir, "banked.png"), changed),
      invocation: "inv-banked",
    },
  });
}

/** A WebGPU E-D page of this invocation that ran on webgpu. */
function livePage(dir) {
  return {
    ...pfRecord({
      run: 0,
      renderer: "webgpu",
      capture: {
        name: "live",
        path: writePng(path.join(dir, "live.png"), 0),
        invocation: "inv-live",
      },
    }),
    stage: { rendererType: "webgpu" },
  };
}

/**
 * The inputs of R3: a banked fallback page in a prior report on disk, and this
 * invocation's live page.
 */
function mergeInputs(dirName) {
  const dir = path.join(TEMP_ROOT, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const prior = path.join(dir, "prior.json");
  const banked = {
    ...bankedFallbackPage(dir, { changed: 5 }),
    stage: { rendererType: "webgl" },
  };
  assert.equal(banked.notRun, null, "the banked page says it ran");
  const priorReport = reportOf([banked]);
  priorReport.preflight = { ok: true, records: [] };
  fs.writeFileSync(prior, JSON.stringify(priorReport));
  const options = {
    mergeReports: prior,
    repositoryRoot: dir,
    frames: 120,
    warmup: 30,
    passFrames: 60,
    perf: true,
    runs: 1,
    noWaitPipelines: true,
  };
  return { dir, banked, live: livePage(dir), options };
}

/** The merge as the probe makes it: the prior runs first, this invocation's after, marked. */
function mergedPages({ live, options }) {
  return pagesWithMergedRuns([live], options, readMergeReports(options));
}

/** The base arm of R3: two identical captures from two invocations (a repeat floor of 0). */
function baseArms(dir) {
  const frame = writePng(path.join(dir, "base.png"), 0);
  return groupArms([
    pfRecord({
      run: 0,
      renderer: "webgpu",
      capture: { name: "b0", path: frame, invocation: "inv-b0" },
    }),
    pfRecord({
      run: 1,
      renderer: "webgpu",
      capture: { name: "b1", path: frame, invocation: "inv-b1" },
    }),
  ]);
}

function assertMergedFallbackIsNotRun(dir, pages) {
  // The banked page is the prior report's run 0; this invocation's follows it.
  const banked = pages.find((page) => page.run === 0);
  assert.equal(
    banked.notRun,
    "renderer-mismatch: requested webgpu, observed webgl",
  );
  assert.equal(banked.rendererCheck.match, false);
  assert.equal(banked.capture, undefined, "no frame stays on the page");
  assert.equal(banked.rendererCheck.rejectedFrames.capture.name, "banked");
  const live = pages.find((page) => page.capture?.name === "live");
  assert.equal(live.notRun, null, "the page that ran on webgpu is untouched");
  assert.equal(live.rendererCheck.match, true);

  // The verdicts: stage and renderer NOT RUN, nothing else of that page.
  const verdicts = landingVerdicts(pages, null);
  const ofBanked = verdicts.filter((verdict) =>
    verdict.id.startsWith("E-D:webgpu:scene:run0:"),
  );
  assert.deepEqual(ofBanked.map((verdict) => verdict.id).sort(), [
    "E-D:webgpu:scene:run0:renderer",
    "E-D:webgpu:scene:run0:stage",
  ]);
  assert.ok(ofBanked.every((verdict) => verdict.notRun === true));

  // The arm: only the live capture; the banked frame (5 px different) reaches
  // neither the pair nor a repeat floor.
  const arm = groupArms(pages)["E-D|webgpu|scene"];
  assert.deepEqual(
    arm.captures.map((shot) => shot.name),
    ["live"],
  );
  assert.deepEqual(arm.notRun, [
    "renderer-mismatch: requested webgpu, observed webgl",
  ]);
  const pixels = compareArms(groupArms(pages), baseArms(dir), {})[
    "E-D|webgpu|scene"
  ].pixels;
  assert.equal(pixels.changedPx, 0);
  assert.equal(pixels.band.tipFloor.floorPx, null);
  assert.equal(pixels.band.floorPx, null);
  assert.equal(pixels.verdict, "within");
}

test("R3: a merged prior report's page banked with notRun null on the other renderer reads NOT RUN after the merge, and its capture enters neither the pair nor the floor", () => {
  const inputs = mergeInputs("r3-merge");
  assertMergedFallbackIsNotRun(inputs.dir, mergedPages(inputs));
});

test("R3: the base report's pages are checked the same way, so a banked fallback page gives the pair no capture", () => {
  const dir = path.join(TEMP_ROOT, "r3-base");
  fs.mkdirSync(dir, { recursive: true });
  const banked = {
    ...bankedFallbackPage(dir, { changed: 5 }),
    stage: { rendererType: "webgl" },
  };
  const baseReport = path.join(dir, "base.json");
  fs.writeFileSync(
    baseReport,
    JSON.stringify({
      arms: {},
      pages: [banked],
      waitForPendingPipelines: false,
    }),
  );
  const { base } = readComparisonInputs({
    baseReport,
    noWaitPipelines: true,
  });
  assert.equal(
    base.pages[0].notRun,
    "renderer-mismatch: requested webgpu, observed webgl",
  );
  const arm = base.arms["E-D|webgpu|scene"];
  assert.equal(arm.captures.length, 0);
  assert.equal(arm.notRun.length, 1);
  // A page already NOT RUN for another reason takes the renderer reason and
  // keeps the earlier one.
  const [both] = markRendererMismatch([
    { ...banked, notRun: "the stage did not apply msaaSamples" },
  ]);
  assert.equal(
    both.notRun,
    "renderer-mismatch: requested webgpu, observed webgl",
  );
  assert.equal(
    both.rendererCheck.alsoNotRun,
    "the stage did not apply msaaSamples",
  );
});

test("R3: a banked page that ran on the other renderer gives no frame to the cross-renderer comparison either", () => {
  const shot = (name) => ({ name, path: "unused.png" });
  const page = (renderer, stage) => ({
    run: 0,
    cell: "E-ID-2d",
    rig: "default-2d-pinned",
    kind: "capture",
    renderer,
    page: "scene",
    notRun: null,
    stage: { rendererType: stage },
    capture: shot(`${renderer}-frame`),
  });
  const asked = [];
  const diff = (from, to) => {
    asked.push([from.name, to.name]);
    return { measured: true, changedPx: 0, maxChannelOutsideExcluded: 0 };
  };
  // Both pages ran where they asked: the frames are compared.
  const both = crossRendererComparisons(
    markRendererMismatch([page("webgl", "webgl"), page("webgpu", "webgpu")]),
    { diff },
  );
  assert.equal(both[0].measured, true);
  assert.deepEqual(asked, [["webgl-frame", "webgpu-frame"]]);
  // The WebGPU page ran on webgl: it has no frame to give.
  asked.length = 0;
  const fell = crossRendererComparisons(
    markRendererMismatch([page("webgl", "webgl"), page("webgpu", "webgl")]),
    { diff },
  );
  assert.deepEqual(asked, []);
  assert.equal(fell[0].measured, false);
  assert.match(
    fell[0].reason,
    /no capture on webgpu \(renderer-mismatch: requested webgpu, observed webgl\)/,
  );
});

// Inertness mutant ----------------------------------------------------------

test("mutant: with the renderer comparison unreachable a mismatched page reads as a match, and R3 goes red", async () => {
  const mutated = await importMutated(VERDICTS_MODULE, [
    ["if (observed !== requested) {", "if (false && observed !== requested) {"],
  ]);
  const check = mutated.rendererCheckOf({
    renderer: "webgpu",
    stage: { rendererType: "webgl" },
  });
  assert.equal(check.match, true, "the mutant reads a mismatch as a match");
  // R3's own assertions, over the mutated marking of the same pages, fail.
  const inputs = mergeInputs("r3-mutant");
  const pages = mutated.markRendererMismatch([
    inputs.banked,
    { ...inputs.live, run: 1 },
  ]);
  assert.equal(pages[0].notRun, null, "the banked page stays judged");
  assert.throws(
    () => assertMergedFallbackIsNotRun(inputs.dir, pages),
    assert.AssertionError,
  );
});

// R-1: marking is idempotent --------------------------------------------------

/** The two things a first marking records about a page that is NOT RUN for two reasons. */
const EARLIER_REASON = "the stage did not apply msaaSamples";
const TWICE_MARKED = () => {
  const inputs = mergeInputs("r1-twice");
  const [marked] = markRendererMismatch([
    { ...inputs.banked, notRun: EARLIER_REASON },
  ]);
  return { inputs, marked };
};

test("R-1: marking a page that is already marked as a mismatch keeps the frames it rejected and the reason it also had", () => {
  const { marked } = TWICE_MARKED();
  assert.equal(marked.rendererCheck.alsoNotRun, EARLIER_REASON);
  assert.equal(marked.rendererCheck.rejectedFrames.capture.name, "banked");
  const [again] = markRendererMismatch([marked]);
  assert.deepEqual(again, marked, "a second marking changes nothing");
  assert.equal(again.rendererCheck.alsoNotRun, EARLIER_REASON);
  assert.equal(again.rendererCheck.rejectedFrames.capture.name, "banked");
  assert.equal(again.capture, undefined, "no frame comes back onto the page");
  const [third] = markRendererMismatch(markRendererMismatch([again]));
  assert.deepEqual(third, marked, "and neither does any later marking");
});

test("R-1: a report merged into a second merge keeps the record of the frame it rejected", () => {
  const first = mergeInputs("r1-merge");
  const firstPages = mergedPages(first);
  const banked = firstPages.find((page) => page.run === 0);
  assert.equal(banked.rendererCheck.rejectedFrames.capture.name, "banked");
  // The first merge's pages are written as a report and merged again: the
  // banked page is marked a second time, as a page of a prior report.
  const second = path.join(first.dir, "second.json");
  const secondReport = reportOf(firstPages);
  secondReport.preflight = { ok: true, records: [] };
  fs.writeFileSync(second, JSON.stringify(secondReport));
  const secondOptions = { ...first.options, mergeReports: second };
  const pages = pagesWithMergedRuns(
    [{ ...first.live, capture: { ...first.live.capture, name: "live-2" } }],
    secondOptions,
    readMergeReports(secondOptions),
  );
  const again = pages.find(
    (page) => page.rendererCheck?.rejectedFrames?.capture?.name === "banked",
  );
  assert.ok(again, "the banked page still carries the frame it rejected");
  assert.equal(
    again.notRun,
    "renderer-mismatch: requested webgpu, observed webgl",
  );
  assert.equal(again.capture, undefined);
  assert.deepEqual(
    again.rendererCheck.rejectedFrames,
    banked.rendererCheck.rejectedFrames,
  );
});

test("mutant: with the earlier record of a marked page not taken over, a second marking loses its rejected frames and its alsoNotRun, and R-1 goes red", async () => {
  const mutated = await importMutated(VERDICTS_MODULE, [
    [
      "const prior =\n      record.rendererCheck?.match === false ? record.rendererCheck : null;",
      "const prior = null;",
    ],
  ]);
  const { marked } = TWICE_MARKED();
  const [again] = mutated.markRendererMismatch([marked]);
  assert.equal(again.rendererCheck.rejectedFrames, undefined);
  assert.equal(again.rendererCheck.alsoNotRun, undefined);
  assert.notDeepEqual(again, marked, "the mutant's second marking changes it");
});

// The landing level (signed Ostinedhil, phase C) ------------------------------

test("R1: a page that fell back keeps the scene's own record of how its context was made, so a reader sees the stage that failed", async () => {
  const creation = ({ renderer }) => ({
    requestedRenderer: "webgpu",
    resolvedRenderer: renderer,
    selectionReason: "fallback",
    attempts: [
      {
        renderer: "webgpu",
        status: "failed",
        stage: "requestAdapter",
        message: "no adapter",
      },
      { renderer: "webgl", status: "ok", stage: null, message: null },
    ],
    fallback: {
      fromRenderer: "webgpu",
      stage: "requestAdapter",
      message: "no adapter",
    },
  });
  const { report } = await p14Run("r1-creation", ["--cells", "E-D"], {
    ...EVERY_PAGE_ON_WEBGL,
    contextCreation: creation,
  });
  const record = report.pages.find(
    (entry) => entry.renderer === "webgpu" && entry.cell === "E-D",
  );
  assert.equal(
    record.notRun,
    "renderer-mismatch: requested webgpu, observed webgl",
  );
  assert.deepEqual(
    record.rendererCheck.why.contextCreation,
    creation({ renderer: "webgl" }),
  );
  assert.equal(
    record.rendererCheck.why.contextCreation.fallback.stage,
    "requestAdapter",
  );
  // Negative control: a build without the record says null, never a guess.
  const bare = await p14Run("r1-creation-bare", ["--cells", "E-D"], {
    ...EVERY_PAGE_ON_WEBGL,
  });
  const bareRecord = bare.report.pages.find(
    (entry) => entry.renderer === "webgpu" && entry.cell === "E-D",
  );
  assert.equal(bareRecord.rendererCheck.why.contextCreation, null);
});

test("A: the landing run's runtime receipt names the adapter once per run from the stage answer, and a run that fell back names none", async () => {
  const runtimeOf = (report) => report.runtime ?? report;
  const matched = await p14Run("a-adapter", ["--cells", "E-D", "--runs", "2"], {
    gpuAdapter: { vendor: "acme", architecture: "arch-9", device: "d-1" },
  });
  const entries = runtimeOf(matched.report).gpuAdapters;
  assert.ok(
    Array.isArray(entries),
    JSON.stringify(Object.keys(matched.report)),
  );
  assert.deepEqual(
    entries.map((entry) => entry.run),
    [0, 1],
  );
  for (const entry of entries) {
    assert.deepEqual(entry.adapter, {
      vendor: "acme",
      architecture: "arch-9",
      device: "d-1",
      description: "fake adapter",
      isFallbackAdapter: null,
    });
    assert.equal(entry.source, "cell.stage.gpuAdapter");
  }
  const fell = await p14Run("a-adapter-fell", ["--cells", "E-D"], {
    ...EVERY_PAGE_ON_WEBGL,
  });
  const fellEntries = runtimeOf(fell.report).gpuAdapters;
  assert.equal(fellEntries.length, 1);
  assert.equal(fellEntries[0].adapter, null, JSON.stringify(fellEntries[0]));
});
