// landing-water-proof-cells.spec.mjs - the water proof cells end to end through the real landing probe descriptor on the fake browser. Pure Node: no browser, no GPU.
//
// @purpose Drives the REAL probe-landing-cells descriptor (runProbe: cells, receipt, verdicts) with lib/landing-fake-browser.mjs over the water proof cells and small PNG captures this spec controls, and asserts: the synthetic terrain is installed before the stage and the water and scene dials after it, before any frame is rendered; a non-blocking water dial a MAIN tree lacks does not stop a page while an unapplied synthetic terrain or logarithmicDepthBuffer does; a variant camera reaches the stage payload; E-FFT-lid reads red below the FFT core's boundary row as lid-red FAIL (the round-1 negative control), clean as PASS and a tree without the core as NOT RUN; E-FFT-spectrum judges the two models' wave heights (equal heights FAIL) and is not a kernel pair; E-DIVE-30 takes four pages (lamp on and off at 30 m and 200 m) of five step captures and an end capture each, passes a steady lamp, fails a lamp that follows the pose and reads a lamp that is not drawn NOT RUN; E-FFT-nadir-globe takes seven pages with the displacement field read on each and judges the globe shown against hidden with its force-red control; E-FFT-relief takes 32 WebGPU pages, each staged with its camera height, depth test, log depth, terrain (the land at +50 m or the seabed at -20 m) and ocean switch, passes a land frame equal to its ocean-off twin, fails an ocean drawn over the land at 5 km without log depth and reads every land verdict NOT RUN where the seabed shows no ocean; E-FFT-ifft's PF windows are stepped, followed by a frozen pass window, and the ocean skip is read (an ocean pass in the frozen window on a skip tree FAIL); every capture of a run carries one invocation; the receipt carries waterProof only when a proof cell ran. Inertness mutants make the page reads, the non-blocking filter, the stage order and the invocation tag unreachable.
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.
//
// WHAT IS A COPY OF A REAL RULE. The fake's canned answers copy the shapes of
// the real page functions (the file:line is beside each in
// lib/landing-fake-browser.mjs). This spec adds only what a case varies:
//   - the FFT core record: lib/fft-core-reader.mjs:96-105 and :299-306 (a tree
//     without frameState.oceanFftCoreRadiusM reads available false with a
//     "tip-only" reason, :113-117);
//   - the per-pass profiler record: `summarizePassCost`
//     (lib/metrics/gpu-pass-cost.mjs:65-115) reads `enabled`, `passes[name].avgMs`;
//   - the ocean skip capability record: lib/frame-timing-steps.mjs:350
//     (`{available: true, hasSkip}`, `hasSkip` true when the ocean cache holds
//     a `hasValidBake` key);
//   - the synthetic terrain failure record: lib/synthetic-terrain-provider.mjs:544-556;
//   - the displacement record's `hs.combined`: lib/ocean-displacement-readback.mjs
//     (read by lib/metrics/water-proof-metrics.mjs:359-418).
// The frames are PNGs the real decoder reads; a frame is solid grey with the
// rectangles a case paints.
//
// WHAT ONLY A BROWSER SHOWS. That the lid really discards the globe below the
// core, that the compute skip really holds at a frozen clock and that the
// stage order works on a streamed page are the Edge job's; this spec proves
// the probe asks the page in that order and judges what the page answers.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { pageReadFftCore } from "./lib/fft-core-reader.mjs";
import { pageReadOceanSkipCapability } from "./lib/frame-timing-steps.mjs";
import {
  pagePlaceCameraStep,
  pageRenderFramesWithOceanCensus,
} from "./lib/camera-steps.mjs";
import {
  pagePlaceLateralCamera,
  pageReadDiveStateNoLatch,
} from "./lib/globe-dive-gate-steps.mjs";
import {
  pageGeoidReceipt,
  pageInstallSyntheticTerrain,
} from "./lib/synthetic-terrain-provider.mjs";
import { stageWaterSceneDialsInPage } from "./lib/water-scene-dials.mjs";
import { makeFakeBrowser } from "./lib/landing-fake-browser.mjs";
import { OCEAN_COMPUTE_PASS_LABEL } from "./lib/landing-cell-table.mjs";
import { WATER_PROOF_CELLS } from "./lib/landing-water-proof-cells.mjs";
import { rigById, loadRigs } from "./lib/rig-registry.mjs";
import { runProbe } from "./lib/probe-runtime.mjs";
import { p14Log, readback } from "./fixtures/probe-landing-cells-support.mjs";
import { descriptor } from "./probe-landing-cells.mjs";

const PROBE_MODULE = fileURLToPath(
  new URL("./probe-landing-cells.mjs", import.meta.url),
);
const STAGE_MODULE = fileURLToPath(
  new URL("./lib/landing-cell-stage.mjs", import.meta.url),
);

let TEMP_ROOT = "";
before(() => {
  TEMP_ROOT = mkLaneTmp("landing-water-proof-cells-");
});
after(() => {
  removeLaneTmp(TEMP_ROOT);
});

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** The fake's log plus the call-order and window logs this spec reads. */
function proofLog() {
  return {
    ...p14Log(),
    evaluated: [],
    frameTimeWindows: [],
    passCostWindows: [],
  };
}

/**
 * Run the real descriptor over `cells` on the fake browser and read back its
 * report, verdicts and the fake's log.
 */
async function proofRun(
  name,
  cells,
  fake = {},
  { args = [], probe = descriptor } = {},
) {
  const dir = path.join(TEMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "out");
  const log = proofLog();
  const code = await runProbe(probe, {
    argv: [
      "--repository-root",
      dir,
      "--output",
      out,
      "--runs",
      "1",
      "--no-serve-built",
      "--cells",
      cells,
      ...args,
    ],
    launch: async () => makeFakeBrowser(log, fake),
    preflight: async () => ({ ok: true, records: [] }),
  });
  const report = JSON.parse(
    fs.readFileSync(path.join(out, "landing-cells-report.json"), "utf8"),
  );
  const verdicts = report.verdicts ?? report.runtime?.verdicts ?? [];
  return { code, report, log, verdicts };
}

const pageOf = (run, cell, page, renderer = "webgpu") =>
  run.report.pages.find(
    (record) =>
      record.cell === cell &&
      record.page === page &&
      record.renderer === renderer,
  );
const verdictOf = (run, id) =>
  run.verdicts.find((verdict) => verdict.id === id);

/** A solid grey frame with painted rectangles (RGB), as PNG bytes. */
function framePng({ width = 64, height = 64, grey = 100, rects = [] } = {}) {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    pixels.set([grey, grey, grey, 255], i * 4);
  }
  for (const { x0, y0, x1, y1, rgb } of rects) {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        pixels.set([...rgb, 255], (y * width + x) * 4);
      }
    }
  }
  return Buffer.from(encodeRgbaPng(pixels, width, height));
}

const RED = [255, 0, 0];

// A FFT core boundary at row 20 of a 64-row frame: the rows from 29 (the
// boundary plus lib/fft-core-reader.mjs CORE_ROW_MARGIN_PX) are inside the core.
const CORE_AT_ROW_20 = Object.freeze({
  available: true,
  coreRadiusM: 2100,
  oceanFftActive: true,
  seaHeightM: 0,
  boundaryRow: 20,
  horizonLimited: false,
  projected: 64,
  method: "SceneTransforms.worldToWindowCoordinates",
});

const frameNames = (log, pageIndex) =>
  log.evaluated
    .filter((entry) => entry.pageIndex === pageIndex)
    .map((entry) => entry.name);

// The page functions that render frames, in the order a landing page reaches
// them (probe-landing-cells.mjs `runLandingPage`).
const FRAME_RENDERING = new Set([
  "pageWaitForPendingPipelines",
  "pageMeasureStartup",
  "pageRenderFrames",
]);

/** Assert `names` holds each of `order` once, in that order, all before the first frame render. */
function assertStageOrder(names, order) {
  const at = order.map((name) => names.indexOf(name));
  at.forEach((index, i) =>
    assert.notEqual(index, -1, `${order[i]} was called`),
  );
  for (let i = 1; i < at.length; i++) {
    assert.ok(
      at[i - 1] < at[i],
      `${order[i - 1]} (${at[i - 1]}) is before ${order[i]} (${at[i]})`,
    );
  }
  const firstFrame = names.findIndex((name) => FRAME_RENDERING.has(name));
  assert.notEqual(firstFrame, -1, "the page rendered frames");
  assert.ok(
    at[at.length - 1] < firstFrame,
    `${order[order.length - 1]} (${at[at.length - 1]}) is before the first frame render (${firstFrame})`,
  );
}

const STAGE_ORDER = [
  "pageInstallSyntheticTerrain",
  "stageLandingCellInPage",
  "stageWaterSceneDialsInPage",
];

// ---------------------------------------------------------------------------
// 1. Order on a synthetic-terrain page
// ---------------------------------------------------------------------------

test("W1: a synthetic-terrain page installs the terrain, stages, applies the water and scene dials, then renders", async () => {
  const run = await proofRun("w1", "E-FFT-lid-geoid");
  const geoid = pageOf(run, "E-FFT-lid-geoid", "geoid-red");
  assert.equal(geoid.notRun, null);
  const geoidIndex = run.log.evaluated.find(
    (entry) => entry.name === "pageInstallSyntheticTerrain",
  ).pageIndex;
  assertStageOrder(frameNames(run.log, geoidIndex), STAGE_ORDER);

  // The terrain entry is the page's `terrain` dial; the water dial is merged.
  assert.equal(geoid.stage.dials.terrain.applied, true);
  assert.equal(geoid.stage.dials.waterTideEnabled.applied, true);

  // The ellipsoid page (a string terrain) installs nothing, but applies the
  // water and scene dial after its stage.
  const installs = run.log.evaluated.filter(
    (entry) => entry.name === "pageInstallSyntheticTerrain",
  );
  assert.equal(installs.length, 1, "only the synthetic-terrain page installs");
  const ellipsoid = run.log.evaluated
    .filter((entry) => entry.pageIndex !== geoidIndex)
    .map((entry) => entry.name);
  assert.ok(!ellipsoid.includes("pageInstallSyntheticTerrain"));
  assert.ok(
    ellipsoid.indexOf("stageLandingCellInPage") <
      ellipsoid.indexOf("stageWaterSceneDialsInPage"),
  );
});

test("W1 (negative control): a call log with the install after the stage, or the dials after a frame, is refused by the order check", () => {
  assert.throws(
    () =>
      assertStageOrder(
        [
          "stageLandingCellInPage",
          "pageInstallSyntheticTerrain",
          "stageWaterSceneDialsInPage",
          "pageMeasureStartup",
        ],
        STAGE_ORDER,
      ),
    assert.AssertionError,
  );
  assert.throws(
    () =>
      assertStageOrder(
        [
          "pageInstallSyntheticTerrain",
          "stageLandingCellInPage",
          "pageMeasureStartup",
          "stageWaterSceneDialsInPage",
        ],
        STAGE_ORDER,
      ),
    assert.AssertionError,
  );
});

test("W1 (mutant): a stage that installs the terrain after its own page function fails the order check", async () => {
  const mutant = await importMutated(STAGE_MODULE, [
    [
      "  const terrainEntry = await installBeforeStage(page, payload);\n  const staged = await page.evaluate(stageLandingCellInPage, payload);",
      "  const staged = await page.evaluate(stageLandingCellInPage, payload);\n  const terrainEntry = await installBeforeStage(page, payload);",
    ],
  ]);
  const rigs = await loadRigs();
  const rig = rigById(rigs, "water-proof-fft-lid-geoid");
  const log = proofLog();
  const browser = makeFakeBrowser(log, {});
  const page = await (await browser.newContext({})).newPage();
  await mutant.stageLandingCell({ page, rig });
  const names = log.evaluated.map((entry) => entry.name);
  assert.ok(
    names.indexOf("stageLandingCellInPage") <
      names.indexOf("pageInstallSyntheticTerrain"),
    "the mutant really reordered the calls",
  );
  assert.throws(
    () => assertStageOrder(names, STAGE_ORDER),
    assert.AssertionError,
  );
  // The real stage keeps the order.
  const realLog = proofLog();
  const realPage = await (
    await makeFakeBrowser(realLog, {}).newContext({})
  ).newPage();
  const real = await import("./lib/landing-cell-stage.mjs");
  await real.stageLandingCell({ page: realPage, rig });
  assert.doesNotThrow(() =>
    assertStageOrder(
      [...realLog.evaluated.map((entry) => entry.name), "pageMeasureStartup"],
      STAGE_ORDER,
    ),
  );
});

// ---------------------------------------------------------------------------
// 2. blockingDials
// ---------------------------------------------------------------------------

test("W2: a water dial a MAIN tree lacks does not stop the page; an unapplied synthetic terrain or logarithmicDepthBuffer does", async () => {
  // E-FFT-lid-seabed stages waterOceanVerticalDatum and waterTideEnabled.
  const main = await proofRun("w2-main", "E-FFT-lid-seabed", {
    waterProof: {
      unappliedDials: ["waterOceanVerticalDatum", "waterTideEnabled"],
    },
  });
  for (const name of ["plain", "force-red"]) {
    const page = pageOf(main, "E-FFT-lid-seabed", name);
    assert.deepEqual(
      page.stage.notApplied.sort(),
      ["waterOceanVerticalDatum", "waterTideEnabled"],
      `${name}: the page did read the dials as not applied`,
    );
    assert.equal(page.stage.dials.waterOceanVerticalDatum.applied, false);
    assert.equal(
      page.notRun,
      null,
      `${name}: a dial a MAIN tree lacks is an answer, not a block`,
    );
    assert.ok(page.capture, `${name}: the page was captured`);
  }

  // An unapplied synthetic terrain blocks (the page is not the cell's scene).
  const terrain = await proofRun("w2-terrain", "E-FFT-lid-seabed", {
    waterProof: {
      // lib/synthetic-terrain-provider.mjs:544-556 (the failure record).
      syntheticTerrain: () => ({
        requested: { kind: "synthetic", base: "flat" },
        observed: {
          constructor: null,
          base: null,
          hasWaterMask: null,
          maxLevel: null,
        },
        applied: false,
        reason: "viewer.scene.globe is not available",
        provider: null,
      }),
    },
  });
  for (const name of ["plain", "force-red"]) {
    const page = pageOf(terrain, "E-FFT-lid-seabed", name);
    assert.match(page.notRun, /did not apply terrain/, name);
    assert.equal(page.capture, undefined, `${name}: nothing was captured`);
  }

  // An unapplied logarithmicDepthBuffer blocks the pages that stage it.
  const log = await proofRun("w2-log", "E-FFT-column", {
    waterProof: { unappliedDials: ["logarithmicDepthBuffer"] },
  });
  const columnPages = log.report.pages.filter(
    (record) => record.cell === "E-FFT-column",
  );
  assert.equal(columnPages.length, 8);
  for (const record of columnPages) {
    if (record.page.endsWith("-nolog")) {
      assert.match(record.notRun, /did not apply logarithmicDepthBuffer/);
    } else {
      assert.equal(record.notRun, null, record.page);
    }
  }
  assert.equal(
    columnPages.filter((record) => record.notRun !== null).length,
    4,
  );
});

test("W2 (mutant): with the non-blocking filter removed a dial a MAIN tree lacks stops the page", async () => {
  const fake = {
    waterProof: {
      unappliedDials: ["waterOceanVerticalDatum", "waterTideEnabled"],
    },
  };
  const mutant = await importMutated(PROBE_MODULE, [
    ["      !WATER_SCENE_NON_BLOCKING.includes(key),", "      true,"],
  ]);
  const run = await proofRun("w2-mutant", "E-FFT-lid-seabed", fake, {
    probe: mutant.descriptor,
  });
  for (const name of ["plain", "force-red"]) {
    assert.match(
      pageOf(run, "E-FFT-lid-seabed", name).notRun,
      /did not apply waterOceanVerticalDatum/,
      name,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. A variant camera reaches the stage payload
// ---------------------------------------------------------------------------

test("W3: E-FFT-lid-geoid's ellipsoid-red variant stages a 300 m camera over the ellipsoid, the geoid-red page the rig's", async () => {
  const run = await proofRun("w3", "E-FFT-lid-geoid");
  const payloads = run.log.evaluated
    .filter((entry) => entry.name === "stageLandingCellInPage")
    .map((entry) => entry.arg);
  assert.equal(payloads.length, 2);
  const synthetic = payloads.find((payload) => payload.syntheticTerrain);
  const ellipsoid = payloads.find((payload) => !payload.syntheticTerrain);
  assert.equal(ellipsoid.camera.height, 300);
  assert.equal(ellipsoid.globe.terrain, "ellipsoid");
  assert.equal(ellipsoid.camera.lon, 78);
  assert.equal(synthetic.camera.height, 196.47);
  assert.equal(synthetic.syntheticTerrain.kind, "synthetic");
  assert.deepEqual(synthetic.syntheticTerrain.bakedAt, {
    lon: 78,
    lat: 2,
    geoidMeters: -103.53,
  });
  // The variant is the stage's input only: the rig itself is unchanged.
  const rigs = await loadRigs();
  assert.equal(
    rigById(rigs, "water-proof-fft-lid-geoid").camera.height,
    196.47,
  );
});

test("W3: the geoid receipt gates the geoid page's red verdict (a disagreeing receipt is NOT RUN, an agreeing one is judged)", async () => {
  const paint = (payload) =>
    payload?.syntheticTerrain
      ? framePng({ rects: [{ x0: 0, y0: 40, x1: 64, y1: 64, rgb: RED }] })
      : framePng();
  const agreeing = await proofRun("w3-agree", "E-FFT-lid-geoid", {
    screenshotFor: ({ payload }) => paint(payload),
    waterProof: { fftCore: CORE_AT_ROW_20 },
  });
  const redId = "E-FFT-lid-geoid:webgpu:geoid-red:run0:red";
  assert.equal(verdictOf(agreeing, redId).pass, false);
  assert.notEqual(verdictOf(agreeing, redId).notRun, true);
  assert.equal(
    verdictOf(agreeing, "E-FFT-lid-geoid:webgpu:geoid-red:run0:geoid-receipt")
      .pass,
    true,
  );
  assert.equal(
    verdictOf(agreeing, "E-FFT-lid-geoid:webgpu:ellipsoid-red:run0:red").pass,
    true,
    "the ellipsoid page is clean",
  );

  const disagreeing = await proofRun("w3-disagree", "E-FFT-lid-geoid", {
    screenshotFor: ({ payload }) => paint(payload),
    waterProof: {
      fftCore: CORE_AT_ROW_20,
      // lib/synthetic-terrain-provider.mjs:918-934 (a loaded grid that
      // disagrees with the baked N by more than the tolerance).
      geoidReceipt: {
        available: true,
        gridLoaded: true,
        gridMeters: -101,
        facadeMeters: null,
        deltaGridM: 2.53,
        deltaFacadeM: null,
        withinTolerance: false,
        reason: "baked -103.53 m differs from the engine's undulation",
      },
    },
  });
  assert.equal(verdictOf(disagreeing, redId).notRun, true);
  assert.equal(verdictOf(disagreeing, redId).pass, false);
});

// ---------------------------------------------------------------------------
// 4. E-FFT-lid end to end
// ---------------------------------------------------------------------------

const LID_RED_BELOW = framePng({
  rects: [{ x0: 0, y0: 40, x1: 64, y1: 64, rgb: RED }],
});
const LID_CLEAN = framePng();
// Red only above the core boundary (rows 0-19): outside the core, not judged.
const LID_RED_ABOVE = framePng({
  rects: [{ x0: 0, y0: 0, x1: 64, y1: 15, rgb: RED }],
});
const forcedRedFrame = (frame) => ({
  screenshotFor: ({ payload }) =>
    payload?.globe?.globeFragmentDebug === "force-red" ? frame : LID_CLEAN,
  waterProof: { fftCore: CORE_AT_ROW_20 },
});
const LID_ID = "E-FFT-lid:webgpu:run0:lid-red";

test("W4: E-FFT-lid reads red below the core boundary as lid-red FAIL, clean as PASS, red above the boundary as PASS", async () => {
  const red = await proofRun(
    "w4-red",
    "E-FFT-lid",
    forcedRedFrame(LID_RED_BELOW),
  );
  const failed = verdictOf(red, LID_ID);
  assert.equal(failed.pass, false, "the round-1 negative control reads RED");
  assert.notEqual(failed.notRun, true);
  assert.equal(failed.boundaryRow, 20);
  assert.ok(failed.redPx > 0);
  assert.notEqual(red.code, 0);

  const clean = await proofRun(
    "w4-clean",
    "E-FFT-lid",
    forcedRedFrame(LID_CLEAN),
  );
  assert.equal(verdictOf(clean, LID_ID).pass, true);
  assert.equal(verdictOf(clean, LID_ID).redPx, 0);

  const above = await proofRun(
    "w4-above",
    "E-FFT-lid",
    forcedRedFrame(LID_RED_ABOVE),
  );
  assert.equal(
    verdictOf(above, LID_ID).pass,
    true,
    "red rows above the boundary are outside the core",
  );
  // The page read the core after its capture on both pages.
  assert.equal(
    red.log.evaluated.filter((entry) => entry.name === "pageReadFftCore")
      .length,
    2,
  );
});

test("W4: a tree without the FFT core (MAIN) is NOT RUN, never a pass", async () => {
  // The fake's default fftCore answer is the MAIN tree's (available false).
  const run = await proofRun("w4-main", "E-FFT-lid", {
    screenshotFor: forcedRedFrame(LID_RED_BELOW).screenshotFor,
  });
  const verdict = verdictOf(run, LID_ID);
  assert.equal(verdict.notRun, true);
  assert.equal(verdict.pass, false);
  assert.match(verdict.reason, /tip-only/);
  assert.notEqual(run.code, 0);
});

test("W4 (mutant): with the proof page reads made unreachable the FAIL turns into NOT RUN", async () => {
  const fake = forcedRedFrame(LID_RED_BELOW);
  const real = await proofRun("w4-m-real", "E-FFT-lid", fake);
  assert.notEqual(verdictOf(real, LID_ID).notRun, true);
  assert.equal(verdictOf(real, LID_ID).pass, false);

  const mutant = await importMutated(PROBE_MODULE, [
    [
      "        await runWaterProofPageReads({ page, cell, entry, staged }),",
      "        false && (await runWaterProofPageReads({ page, cell, entry, staged })),",
    ],
  ]);
  const run = await proofRun("w4-m", "E-FFT-lid", fake, {
    probe: mutant.descriptor,
  });
  assert.equal(pageOf(run, "E-FFT-lid", "force-red").fftCore, undefined);
  assert.equal(verdictOf(run, LID_ID).notRun, true);
});

// ---------------------------------------------------------------------------
// 5. E-FFT-spectrum
// ---------------------------------------------------------------------------

/** A displacement record with a combined significant wave height. */
const withHs = (kernel, hash, combined) =>
  readback(kernel, hash, { hs: { perLayer: [combined], combined } });

test("W5: E-FFT-spectrum passes with 3.30 / 2.50 m, fails equal wave heights, and is not a kernel pair", async () => {
  const differ = await proofRun("w5-differ", "E-FFT-spectrum", {
    displacements: [
      withHs("stockham", "aa", 3.3),
      withHs("stockham", "bb", 2.5),
    ],
  });
  const id = "E-FFT-spectrum:webgpu:run0:hs-ratio";
  const verdict = verdictOf(differ, id);
  assert.equal(verdict.pass, true);
  assert.equal(verdict.hsJonswap, 3.3);
  assert.equal(verdict.hsPhillips, 2.5);
  assert.equal(verdict.inBand, true);
  assert.equal(verdict.modelsDiffer, true);
  assert.equal(differ.log.readbacks.length, 2, "one readback per page");
  assert.deepEqual(
    differ.report.pages.map((page) => page.page),
    ["jonswap", "phillips"],
  );

  const equal = await proofRun("w5-equal", "E-FFT-spectrum", {
    displacements: [
      withHs("stockham", "aa", 3.3),
      withHs("stockham", "bb", 3.3),
    ],
  });
  const failed = verdictOf(equal, id);
  assert.equal(
    failed.pass,
    false,
    "equal wave heights: the models do not differ",
  );
  assert.notEqual(failed.notRun, true);
  assert.equal(failed.modelsDiffer, false);
  assert.match(failed.reason, /spectrum models give wave heights/);

  // The comparison does not pair the two pages as kernels.
  assert.deepEqual(differ.report.kernelIdentity, []);
  assert.ok(
    !differ.verdicts.some((entry) =>
      entry.id.endsWith(":ifft-kernel-identity"),
    ),
  );
  // Negative control: the same two records on E-FFT-ifft ARE a kernel pair.
  const ifft = await proofRun("w5-ifft", "E-FFT-ifft", {
    displacements: [
      withHs("stockham", "aa", 3.3),
      withHs("pingpong", "bb", 2.5),
    ],
  });
  assert.ok(
    ifft.report.kernelIdentity.length > 0 &&
      ifft.report.kernelIdentity.every((pair) => pair.cell === "E-FFT-ifft"),
    "E-FFT-ifft pairs its two kernel pages",
  );
});

// ---------------------------------------------------------------------------
// 6. E-DIVE-30 (camera-steps)
// ---------------------------------------------------------------------------

// The lamp ROI is {540,260}-{740,460}.
// An 800x480 frame holds the lamp region ({540,260}-{740,460}); it is encoded
// once per grey, because a run takes a screenshot per step and the verdicts
// decode every one.
const lampFrames = new Map();
const lampFrame = (grey) => {
  if (!lampFrames.has(grey)) {
    lampFrames.set(grey, framePng({ width: 800, height: 480, grey }));
  }
  return lampFrames.get(grey);
};
// The pages of the dive cell, in plan order per renderer: the fake counts the
// pages the browser made, so `pageIndex % 4` is the page.
const DIVE_PAGES = ["scene", "lamp-off", "deep", "deep-lamp-off"];
const LAMP_ON_PAGES = new Set(["scene", "deep"]);
const STEP_LABELS = ["e0", "e2", "e4", "e6", "e8"];

/**
 * The frames of the dive cell's four pages: the lamp-on pages `on` grey, the
 * lamp-off pages `off`; a page in `notDrawn` shows no lamp (its lamp-on frames
 * are the lamp-off grey), and `follow` (grey by step) is laid over the lamp-on
 * page `followPage`: a lamp whose light follows the pose.
 */
const diveShots =
  ({
    on = 160,
    off = 100,
    notDrawn = [],
    followPage = null,
    follow = null,
  } = {}) =>
  ({ pageIndex, shotIndex }) => {
    const page = DIVE_PAGES[pageIndex % DIVE_PAGES.length];
    if (!LAMP_ON_PAGES.has(page) || notDrawn.includes(page)) {
      return lampFrame(off);
    }
    if (page === followPage && follow !== null && shotIndex < follow.length) {
      return lampFrame(follow[shotIndex]);
    }
    return lampFrame(on);
  };
const diveVerdict = (run, renderer, pair) =>
  verdictOf(run, `E-DIVE-30:${renderer}:run0:lamp-stable-${pair}`);

test("W6: E-DIVE-30 takes four pages of five step captures and an end capture each, named after the page and staged with the lamp and depth their names say; a steady lamp passes both pairs", async () => {
  const steady = await proofRun("w6-steady", "E-DIVE-30", {
    screenshotFor: diveShots(),
  });
  for (const renderer of ["webgl", "webgpu"]) {
    for (const name of DIVE_PAGES) {
      const page = pageOf(steady, "E-DIVE-30", name, renderer);
      assert.ok(page, `${renderer}: page ${name} ran`);
      assert.equal(page.notRun, null, `${renderer} ${name}`);
      const base = `E-DIVE-30-${renderer}-run0`;
      const stepsBase = name === "scene" ? base : `${base}-${name}`;
      assert.deepEqual(
        page.cameraSteps.steps.map((step) => step.capture.name),
        STEP_LABELS.map((label) => `${stepsBase}-${label}`),
      );
      assert.equal(page.capture.name, `${stepsBase}-end`);
      for (const step of page.cameraSteps.steps) {
        assert.ok(fs.existsSync(step.capture.path), `${name} ${step.label}`);
      }
    }
    for (const pair of ["30m", "200m"]) {
      const verdict = diveVerdict(steady, renderer, pair);
      assert.equal(verdict.pass, true, `${renderer} ${pair}: a steady lamp`);
      assert.equal(verdict.provisional, true);
    }
  }
  // Each page placed the camera east 0/2/4/6/8 m and rendered 30 frames a step.
  const placed = steady.log.evaluated.filter(
    (entry) => entry.name === "pagePlaceCameraStep",
  );
  assert.deepEqual(
    placed.slice(0, 5).map((entry) => entry.arg.offset.east),
    [0, 2, 4, 6, 8],
  );
  assert.equal(placed.length, 8 * 5, "four pages on each of two renderers");
  const rendered = steady.log.evaluated.filter(
    (entry) => entry.name === "pageRenderFramesWithOceanCensus",
  );
  assert.ok(rendered.every((entry) => entry.arg.frames === 30));
  // The water and scene dials the first renderer's four pages staged, by page.
  const dialsOf = steady.log.evaluated
    .filter((entry) => entry.name === "stageWaterSceneDialsInPage")
    .slice(0, 4)
    .map((entry) => entry.arg.dials);
  assert.deepEqual(
    dialsOf.map((dials) => [
      dials.waterSubmersibleLight,
      dials.waterDiveDepthMeters,
    ]),
    [
      [true, 30],
      [false, 30],
      [true, 200],
      [false, 200],
    ],
  );
});

test("W6: a lamp that is not drawn at 30 m reads NOT RUN and one whose light follows the pose at 200 m reads RED, on both renderers; the run is not a pass", async () => {
  const run = await proofRun("w6-mixed", "E-DIVE-30", {
    screenshotFor: diveShots({
      notDrawn: ["scene"],
      followPage: "deep",
      follow: [160, 170, 160, 150, 160],
    }),
  });
  for (const renderer of ["webgl", "webgpu"]) {
    const notDrawn = diveVerdict(run, renderer, "30m");
    assert.equal(notDrawn.pass, false);
    assert.equal(notDrawn.notRun, true, `${renderer}: not drawn is NOT RUN`);
    assert.match(notDrawn.reason, /the lamp is not drawn/);
    const follows = diveVerdict(run, renderer, "200m");
    assert.equal(follows.pass, false, `${renderer}: the following lamp`);
    assert.notEqual(follows.notRun, true);
    assert.ok(follows.range > 1);
  }
  assert.notEqual(run.code, 0, "a red and a NOT RUN verdict are not a pass");
});

// ---------------------------------------------------------------------------
// 7. E-FFT-ifft PF windows
// ---------------------------------------------------------------------------

const profile = (names) => ({
  enabled: true,
  frameAvgMs: 38,
  frameCount: 68,
  passes: Object.fromEntries(
    names.map((name, i) => [name, { avgMs: 0.5 + i, lastMs: 0.5 }]),
  ),
});
const STEPPED_WINDOW = profile([OCEAN_COMPUTE_PASS_LABEL, "Scene Framebuffer"]);
const pfFake = ({ frozen, skip }) => ({
  passCost: ({ arg }) => (arg.clockStepSeconds > 0 ? STEPPED_WINDOW : frozen),
  waterProof: { oceanSkip: skip },
});
const WITH_SKIP = { available: true, hasSkip: true };
const PF_ARGS = ["--frames", "4", "--warmup", "2", "--pass-frames", "3"];
const frozenId = (page) =>
  `E-FFT-ifft:webgpu:${page}:run0:frozen-clock-no-ocean-pass`;

test("W7: E-FFT-ifft steps the clock by one 60 Hz frame, follows with a 30-frame frozen pass window and reads the ocean skip", async () => {
  const run = await proofRun(
    "w7",
    "E-FFT-ifft",
    {
      displacements: [readback("stockham", "aa"), readback("pingpong", "aa")],
      ...pfFake({ frozen: profile(["Scene Framebuffer"]), skip: WITH_SKIP }),
    },
    { args: PF_ARGS },
  );
  const step = 1 / 60;
  // Per page: the stepped PF-2 window, then the frozen one.
  assert.deepEqual(
    run.log.passCostWindows.map((w) => [w.frames, w.clockStepSeconds]),
    [
      [3, step],
      [30, 0],
      [3, step],
      [30, 0],
    ],
  );
  // The frame windows: warm-up and measured at the step, the frozen prime at 0.
  assert.deepEqual(
    run.log.frameTimeWindows.map((w) => [
      w.warmupFrames,
      w.frames,
      w.clockStepSeconds,
    ]),
    [
      [2, 0, step],
      [0, 4, step],
      [2, 0, 0],
      [2, 0, step],
      [0, 4, step],
      [2, 0, 0],
    ],
  );
  for (const page of ["stockham", "pingpong"]) {
    const record = pageOf(run, "E-FFT-ifft", page);
    assert.deepEqual(record.oceanSkip, WITH_SKIP, `${page}: the skip was read`);
    assert.equal(record.perf.clockStepSeconds, step);
    assert.equal(record.perf.frozenPassCost.clockStepSeconds, 0);
    assert.equal(verdictOf(run, frozenId(page)).pass, true);
    // The ocean pass is timed on the STEPPED window.
    assert.equal(
      verdictOf(run, `E-FFT-ifft:webgpu:${page}:run0:perf-pass-timed`).pass,
      true,
    );
  }
  // The skip is read once per page, after the pass windows.
  const names = run.log.evaluated.map((entry) => entry.name);
  assert.equal(
    names.filter((name) => name === "pageReadOceanSkipCapability").length,
    2,
  );
  assert.ok(
    names.indexOf("pageReadOceanSkipCapability") >
      names.indexOf("pageSampleGpuPassCost"),
  );
  assert.equal(run.code, 0);
});

test("W7: an ocean pass in the frozen window on a skip tree FAILS; a tree without the skip is NOT RUN", async () => {
  const displacements = [
    readback("stockham", "aa"),
    readback("pingpong", "aa"),
  ];
  const listed = await proofRun(
    "w7-listed",
    "E-FFT-ifft",
    { displacements, ...pfFake({ frozen: STEPPED_WINDOW, skip: WITH_SKIP }) },
    { args: PF_ARGS },
  );
  const failed = verdictOf(listed, frozenId("stockham"));
  assert.equal(failed.pass, false, "the skip did not hold: RED");
  assert.notEqual(failed.notRun, true);
  assert.match(failed.reason, /although this tree skips/);
  assert.notEqual(listed.code, 0);

  // MAIN has no hasValidBake key: it dispatches every frame, so it is not judged.
  const main = await proofRun(
    "w7-main",
    "E-FFT-ifft",
    {
      displacements,
      ...pfFake({
        frozen: STEPPED_WINDOW,
        skip: { available: true, hasSkip: false },
      }),
    },
    { args: PF_ARGS },
  );
  const notRun = verdictOf(main, frozenId("stockham"));
  assert.equal(notRun.notRun, true);
  assert.equal(notRun.pass, false);
  assert.match(notRun.reason, /tip-only/);
});

test("W7 (mutant): with the cell's step and frozen window dropped from the PF call the windows stay frozen and the skip pin is NOT RUN", async () => {
  const mutant = await importMutated(PROBE_MODULE, [
    [
      "          clockStepSeconds: cell.perfClockStepSeconds ?? 0,\n          frozenPassFrames: cell.perfFrozenPassFrames ?? 0,\n",
      "          clockStepSeconds: 0,\n          frozenPassFrames: 0,\n",
    ],
  ]);
  const run = await proofRun(
    "w7-mutant",
    "E-FFT-ifft",
    {
      displacements: [readback("stockham", "aa"), readback("pingpong", "aa")],
      ...pfFake({ frozen: profile(["Scene Framebuffer"]), skip: WITH_SKIP }),
    },
    { args: PF_ARGS, probe: mutant.descriptor },
  );
  assert.deepEqual(
    run.log.passCostWindows.map((w) => [w.frames, w.clockStepSeconds]),
    [
      [3, 0],
      [3, 0],
    ],
  );
  const verdict = verdictOf(run, frozenId("stockham"));
  assert.equal(verdict.notRun, true);
  assert.match(verdict.reason, /no frozen-clock per-pass window was requested/);
});

// ---------------------------------------------------------------------------
// 8. One invocation per run
// ---------------------------------------------------------------------------

/** Every capture record of a report: page captures and camera-step captures. */
function capturesOf(report) {
  const out = [];
  for (const page of report.pages) {
    if (page.capture) {
      out.push(page.capture);
    }
    for (const step of page.cameraSteps?.steps ?? []) {
      if (step.capture) {
        out.push(step.capture);
      }
    }
  }
  return out;
}

test("W8: every capture of a run carries the same invocation tag", async () => {
  const run = await proofRun("w8", "E-FFT-lid,E-DIVE-30", {
    waterProof: { fftCore: CORE_AT_ROW_20 },
  });
  const captures = capturesOf(run.report);
  // E-FFT-lid: 2 pages; E-DIVE-30: 2 renderers x 4 pages x (5 steps + the end capture).
  assert.equal(captures.length, 2 + 2 * 4 * 6);
  const tags = new Set(captures.map((capture) => capture.invocation));
  assert.equal(tags.size, 1, "one invocation");
  const [tag] = tags;
  assert.equal(typeof tag, "string");
  assert.match(tag, /^\d+-[0-9a-z]+$/);

  // A second run of the descriptor in the same process is the same invocation.
  const again = await proofRun("w8-again", "E-FFT-lid", {
    waterProof: { fftCore: CORE_AT_ROW_20 },
  });
  assert.deepEqual(
    [...new Set(capturesOf(again.report).map((capture) => capture.invocation))],
    [tag],
  );
});

test("W8 (mutant): with the tag removed from the capture record no capture carries an invocation", async () => {
  const mutant = await importMutated(PROBE_MODULE, [
    ["          invocation: INVOCATION_ID,\n", ""],
  ]);
  const run = await proofRun(
    "w8-mutant",
    "E-FFT-lid",
    { waterProof: { fftCore: CORE_AT_ROW_20 } },
    { probe: mutant.descriptor },
  );
  assert.ok(
    capturesOf(run.report).every((capture) => capture.invocation === undefined),
  );
});

// ---------------------------------------------------------------------------
// 9. The receipt
// ---------------------------------------------------------------------------

test("W9: the receipt carries waterProof only when a proof cell ran", async () => {
  const plain = await proofRun("w9-plain", "E-D");
  assert.equal(
    Object.hasOwn(plain.report, "waterProof"),
    false,
    "a run of E-D alone has no waterProof field",
  );

  const proof = await proofRun(
    "w9-proof",
    "E-FFT-lid",
    forcedRedFrame(LID_RED_BELOW),
  );
  assert.equal(Object.hasOwn(proof.report, "waterProof"), true);
  assert.ok(Array.isArray(proof.report.waterProof));
  const reading = proof.report.waterProof.find((entry) => entry.id === LID_ID);
  assert.equal(reading.judged, true);
  assert.ok(reading.redPx > 0);

  // A proof cell that read nothing (NOT RUN: no core on MAIN) writes only
  // unmeasured readings, never a judged one.
  const unread = await proofRun("w9-unread", "E-FFT-lid", {
    screenshotFor: forcedRedFrame(LID_RED_BELOW).screenshotFor,
  });
  assert.ok(
    unread.report.waterProof.every((entry) => entry.measured === false),
  );
});

// ---------------------------------------------------------------------------
// 10. The fake's own answers
// ---------------------------------------------------------------------------

/** A fresh fake page and its log. */
async function fakePage(fake = {}) {
  const log = proofLog();
  const browser = makeFakeBrowser(log, fake);
  const page = await (await browser.newContext({})).newPage();
  return { page, log };
}

test("W10: the fake answers each water proof page function by name, in the shape the real function returns, and logs the calls in order", async () => {
  const { page, log } = await fakePage();

  // Where the real function reads a bare page it returns the default record
  // itself: the fake's default must equal it.
  assert.deepEqual(
    await page.evaluate(pageReadDiveStateNoLatch),
    pageReadDiveStateNoLatch(),
  );
  assert.deepEqual(
    await page.evaluate(pageReadOceanSkipCapability),
    pageReadOceanSkipCapability(),
  );

  // The remaining defaults carry the real record's keys.
  const keysOf = (record) => Object.keys(record).sort();
  const realFft = await pageReadFftCore({});
  assert.deepEqual(
    keysOf(await page.evaluate(pageReadFftCore, {})),
    keysOf(realFft)
      .filter((key) => key !== "reason")
      .concat("reason")
      .sort(),
  );
  const realTerrain = await pageInstallSyntheticTerrain({});
  const fakeTerrain = await page.evaluate(pageInstallSyntheticTerrain, {
    terrain: { kind: "synthetic", base: "flat", maxLevel: 6 },
  });
  assert.deepEqual(
    keysOf(fakeTerrain),
    keysOf(realTerrain).filter((key) => key !== "reason"),
  );
  assert.equal(fakeTerrain.provider.maxLevel, 6);
  assert.equal(fakeTerrain.provider.autoDatum, "GEOID");
  const realReceipt = await pageGeoidReceipt({});
  const fakeReceipt = await page.evaluate(pageGeoidReceipt, {
    lon: 78,
    lat: 2,
    bakedMeters: -103.53,
  });
  assert.deepEqual(
    keysOf(fakeReceipt),
    keysOf(realReceipt).filter((key) => key !== "reason"),
  );
  assert.equal(fakeReceipt.gridMeters, -103.53);
  const scene = await page.evaluate(stageWaterSceneDialsInPage, {
    dials: { waterTideEnabled: false },
  });
  assert.deepEqual(scene, {
    dials: {
      waterTideEnabled: { requested: false, observed: false, applied: true },
    },
    notApplied: [],
  });
  const placed = await page.evaluate(pagePlaceCameraStep, {
    origin: { lon: -140, lat: 20, height: 10 },
    offset: { east: 2, north: 0, up: 0 },
  });
  assert.deepEqual(keysOf(placed), ["observed", "ok"]);
  assert.deepEqual(
    await page.evaluate(pageRenderFramesWithOceanCensus, {
      frames: 2,
      readOcean: true,
    }),
    {
      ok: true,
      census: [
        {
          frame: 0,
          oceanFftActive: null,
          oceanCommandListed: null,
          a0: null,
          anchorChanged: null,
        },
        {
          frame: 1,
          oceanFftActive: null,
          oceanCommandListed: null,
          a0: null,
          anchorChanged: null,
        },
      ],
      ocean: null,
    },
  );
  assert.deepEqual(
    keysOf(await page.evaluate(pagePlaceLateralCamera, { lon: 78, lat: 2 })),
    ["height", "lat", "lon", "ok"],
  );

  // Logged in call order, with the argument.
  assert.deepEqual(
    log.evaluated.map((entry) => entry.name),
    [
      "pageReadDiveStateNoLatch",
      "pageReadOceanSkipCapability",
      "pageReadFftCore",
      "pageInstallSyntheticTerrain",
      "pageGeoidReceipt",
      "stageWaterSceneDialsInPage",
      "pagePlaceCameraStep",
      "pageRenderFramesWithOceanCensus",
      "pagePlaceLateralCamera",
    ],
  );
  assert.equal(log.evaluated[4].arg.bakedMeters, -103.53);
});

test("W10: a canned answer is a value or a function of the call, and an unknown page function still throws", async () => {
  const { page } = await fakePage({
    waterProof: {
      oceanSkip: { available: true, hasSkip: true },
      geoidReceipt: ({ arg }) => ({
        available: false,
        reason: `at ${arg.lon}`,
      }),
    },
  });
  assert.deepEqual(await page.evaluate(pageReadOceanSkipCapability), {
    available: true,
    hasSkip: true,
  });
  assert.deepEqual(await page.evaluate(pageGeoidReceipt, { lon: 5 }), {
    available: false,
    reason: "at 5",
  });
  await assert.rejects(
    () => page.evaluate(function pageNotKnownToTheFake() {}),
    /unstubbed evaluate/,
  );
});

// ---------------------------------------------------------------------------
// 10. E-FFT-nadir-globe (the globe shown against hidden)
// ---------------------------------------------------------------------------

const NADIR_PAGES = [
  "ctx",
  "iso",
  "ctx-red",
  "globe-red",
  "ctx-depthtest",
  "ctx-lid",
  "iso-lid",
];
const OCEAN_FRAME = framePng({ grey: 60 });
const RED_GLOBE_FRAME = framePng({
  rects: [{ x0: 0, y0: 0, x1: 64, y1: 64, rgb: RED }],
});
/** Every page is the ocean's frame but the globe-alone control, which is red when the globe is drawn. */
const nadirShots =
  ({ globeDrawn = true } = {}) =>
  ({ pageIndex }) =>
    NADIR_PAGES[pageIndex % NADIR_PAGES.length] === "globe-red" && globeDrawn
      ? RED_GLOBE_FRAME
      : OCEAN_FRAME;
const nadirVerdict = (run, name) =>
  verdictOf(run, `E-FFT-nadir-globe:webgpu:run0:${name}`);
const NADIR_VERDICTS = [
  "globe-drawn",
  "globe-independence-classic",
  "globe-independence-lid",
  "globe-independence-red",
];
const nadirFake = (extra = {}) => ({
  displacements: NADIR_PAGES.map((_page, i) =>
    withHs("stockham", `hash-${i}`, 3.44),
  ),
  ...extra,
});

test("W10: E-FFT-nadir-globe takes seven WebGPU pages, reads the displacement field on each and passes when the globe shown equals the globe hidden", async () => {
  const run = await proofRun(
    "w10-pass",
    "E-FFT-nadir-globe",
    nadirFake({ screenshotFor: nadirShots() }),
  );
  assert.deepEqual(
    run.report.pages.map((page) => [page.renderer, page.page]),
    NADIR_PAGES.map((name) => ["webgpu", name]),
  );
  for (const name of NADIR_PAGES) {
    const page = pageOf(run, "E-FFT-nadir-globe", name);
    assert.equal(page.notRun, null, name);
    assert.equal(
      page.displacement.hs.combined,
      3.44,
      `${name} reads the field`,
    );
  }
  assert.equal(run.log.readbacks.length, NADIR_PAGES.length);
  for (const name of NADIR_VERDICTS) {
    const verdict = nadirVerdict(run, name);
    assert.equal(verdict.pass, true, name);
    assert.equal(verdict.provisional, true, name);
  }
  // The cell's proof verdicts are the four above; the depth-test page is a
  // reading that none of them names.
  assert.deepEqual(
    run.verdicts
      .filter((entry) => entry.id.startsWith("E-FFT-nadir-globe:webgpu:run0:"))
      .map((entry) => entry.id.split(":").pop())
      .sort(),
    [...NADIR_VERDICTS].sort(),
  );
  assert.equal(run.code, 0);
  // The control page staged the globe alone, painted red.
  const stages = run.log.evaluated.filter(
    (entry) => entry.name === "stageLandingCellInPage",
  );
  assert.equal(stages.length, NADIR_PAGES.length);
  const control = JSON.stringify(stages[NADIR_PAGES.indexOf("globe-red")].arg);
  assert.match(control, /force-red/);
  assert.match(control, /"waterOceanEnabled":false/);
  assert.doesNotMatch(
    JSON.stringify(stages[NADIR_PAGES.indexOf("ctx")].arg),
    /force-red/,
  );
});

test("W10: a globe-alone control that shows no globe makes every verdict of the cell NOT RUN, and the run is not a pass", async () => {
  const run = await proofRun(
    "w10-no-globe",
    "E-FFT-nadir-globe",
    nadirFake({ screenshotFor: nadirShots({ globeDrawn: false }) }),
  );
  for (const name of NADIR_VERDICTS) {
    const verdict = nadirVerdict(run, name);
    assert.equal(verdict.pass, false, name);
    assert.equal(verdict.notRun, true, name);
    assert.match(verdict.reason, /the globe is not drawn/);
  }
  assert.notEqual(run.code, 0);
});

// ---------------------------------------------------------------------------
// 11. E-FFT-column end to end with the frustum split (signed Ostinedhil, phase C)
// ---------------------------------------------------------------------------

const COLUMN_PAGES = [
  "h40-default",
  "h40-depthtest",
  "h600-default",
  "h600-depthtest",
  "h40-default-nolog",
  "h40-depthtest-nolog",
  "h600-default-nolog",
  "h600-depthtest-nolog",
];
const COLUMN_SPLITS = Object.freeze({
  available: true,
  splits: [0.1, 100, 1e5],
  seaPlane: {
    height: 0,
    crossings: [
      { split: 100, firstRowNearer: 5 },
      { split: 1e5, firstRowNearer: 2 },
    ],
  },
  groundPlane: null,
});
const columnReadings = (run) =>
  run.report.waterProof ?? run.report.runtime?.waterProof ?? [];
// A frame the round-2 region (rows 400 to 680) lies inside, so both domains of
// every pair are measured.
const COLUMN_FRAME = framePng({ width: 900, height: 700, grey: 100 });
const COLUMN_FAKE = { screenshotFor: () => COLUMN_FRAME };

test("W11: E-FFT-column reads the frustum split after each capture, the verdict records per-frustum band means as readings, and the whole-frame pairs are judged", async () => {
  const run = await proofRun("w11-splits", "E-FFT-column", {
    ...COLUMN_FAKE,
    frustumSplits: COLUMN_SPLITS,
  });
  const readings = columnReadings(run);
  for (const name of COLUMN_PAGES) {
    const page = pageOf(run, "E-FFT-column", name);
    assert.ok(page, `page ${name} ran`);
    assert.deepEqual(page.frustumSplits, COLUMN_SPLITS, name);
    const id = `E-FFT-column:webgpu:${name}:run0:frustum-bands-seaPlane`;
    const reading = readings.find((entry) => entry.id === id);
    assert.ok(reading, `a band reading for ${name}`);
    assert.equal(reading.judged, false);
    assert.equal(reading.measured, true, JSON.stringify(reading));
    assert.deepEqual(
      reading.bands
        .map((band) => [band.y0, band.y1])
        .sort((a, b) => a[0] - b[0]),
      [
        [0, 2],
        [2, 5],
        [5, 700],
      ],
    );
  }
  // The judged groups, the twins with them, read the whole frame and the
  // round-2 region, and none is judged on a band.
  for (const group of ["log-depth", "no-log-depth", "log-twin"]) {
    const region = readings.find(
      (entry) => entry.id === `E-FFT-column:webgpu:run0:column-${group}:region`,
    );
    assert.ok(region, `the round-2 region of ${group} is read`);
    assert.equal(region.judged, true);
    assert.equal(region.measured, true, JSON.stringify(region));
  }
  for (const name of [
    "column-log-depth",
    "column-no-log-depth",
    "column-log-twin",
  ]) {
    const verdict = verdictOf(run, `E-FFT-column:webgpu:run0:${name}`);
    assert.equal(verdict.pass, true, `${name}: ${JSON.stringify(verdict)}`);
  }
  assert.ok(
    run.verdicts.every((entry) => !/frustum-bands/.test(entry.id)),
    "no verdict reads a band",
  );
  // The reader was asked once per page, with the module URL.
  const asked = run.log.evaluated.filter(
    (entry) => entry.name === "pageReadFrustumSplits",
  );
  assert.equal(asked.length, COLUMN_PAGES.length);
  assert.equal(typeof asked[0].arg.moduleUrl, "string");
});

test("W11 (negative control): with the fake's nothing-to-read answer every page records why, no band is read and nothing fails for it", async () => {
  const run = await proofRun("w11-none", "E-FFT-column", COLUMN_FAKE);
  const readings = columnReadings(run);
  for (const name of COLUMN_PAGES) {
    assert.deepEqual(pageOf(run, "E-FFT-column", name).frustumSplits, {
      available: false,
      reason: "fake browser",
    });
    const reading = readings.find(
      (entry) => entry.id === `E-FFT-column:webgpu:${name}:run0:frustum-bands`,
    );
    assert.equal(reading.measured, false);
    assert.equal(reading.reason, "fake browser");
  }
  assert.ok(
    readings.every((entry) => !/frustum-bands-/.test(entry.id)),
    "no band reading without a split",
  );
  assert.equal(
    verdictOf(run, "E-FFT-column:webgpu:run0:column-log-depth").pass,
    true,
  );
});

// ---------------------------------------------------------------------------
// 12. E-FFT-relief end to end (the FFT ocean against a land above the water)
// ---------------------------------------------------------------------------

const RELIEF_CELL = "E-FFT-relief";
const RELIEF_LAND_RED = framePng({
  rects: [{ x0: 0, y0: 0, x1: 64, y1: 64, rgb: RED }],
});
const RELIEF_OCEAN = framePng({
  rects: [{ x0: 0, y0: 0, x1: 64, y1: 64, rgb: [30, 70, 110] }],
});
/** The red land with the ocean drawn over its top rows. */
const RELIEF_LAND_UNDER_OCEAN = framePng({
  rects: [
    { x0: 0, y0: 0, x1: 64, y1: 64, rgb: RED },
    { x0: 0, y0: 0, x1: 64, y1: 12, rgb: [30, 70, 110] },
  ],
});
/**
 * The page's frame from what the stage asked of it: the globe painted red,
 * the ocean drawn where the ocean is on over the seabed; `overLand` paints the
 * ocean over the land on the pages it names (a tree that leaks it there), and
 * `seaDrawn: false` never shows the ocean (a tree that does not draw it).
 */
const reliefShots =
  ({ overLand = () => false, seaDrawn = true } = {}) =>
  ({ payload }) => {
    const oceanOn = payload?.water?.waterOceanEnabled === true;
    const seabed = payload?.syntheticTerrain?.heightMeters < 0;
    if (oceanOn && seabed && seaDrawn) {
      return RELIEF_OCEAN;
    }
    if (oceanOn && !seabed && overLand(payload)) {
      return RELIEF_LAND_UNDER_OCEAN;
    }
    return RELIEF_LAND_RED;
  };
const reliefVerdicts = (run) =>
  run.verdicts.filter((entry) =>
    entry.id.startsWith(`${RELIEF_CELL}:webgpu:run0:`),
  );

test("W12: E-FFT-relief takes 32 WebGPU pages, stages each with its setting, and passes when the land with the ocean on equals the land with it off while both controls of every setting hold", async () => {
  const run = await proofRun("w12-pass", RELIEF_CELL, {
    screenshotFor: reliefShots(),
  });
  const pages = Object.keys(WATER_PROOF_CELLS[RELIEF_CELL].variants);
  assert.equal(pages.length, 32);
  assert.deepEqual(
    run.report.pages.map((page) => [page.renderer, page.page]),
    pages.map((name) => ["webgpu", name]),
  );
  const verdicts = reliefVerdicts(run);
  assert.equal(verdicts.length, 32);
  for (const verdict of verdicts) {
    assert.equal(verdict.pass, true, verdict.id);
    assert.equal(verdict.provisional, true, verdict.id);
  }
  assert.equal(run.code, 0);
  // What each page asked of the stage: every page force-red, the 5 km pages
  // at 5 km, the -off pages with the ocean off, the -sea pages over the seabed.
  const stages = run.log.evaluated.filter(
    (entry) => entry.name === "stageLandingCellInPage",
  );
  assert.equal(stages.length, 32);
  for (const [index, name] of pages.entries()) {
    const payload = stages[index].arg;
    assert.equal(payload.globe.globeFragmentDebug, "force-red", name);
    assert.equal(
      payload.camera.height,
      name.startsWith("h5000-") ? 5000 : 600,
      name,
    );
    assert.equal(payload.water.waterOceanEnabled, !name.endsWith("-off"), name);
    assert.equal(
      payload.syntheticTerrain.heightMeters,
      /-sea(-off)?$/.test(name) ? -20 : 50,
      name,
    );
    assert.equal(
      payload.waterScene.globeDepthTestAgainstTerrain === true,
      name.includes("-depthtest"),
      name,
    );
    assert.equal(
      payload.waterScene.logarithmicDepthBuffer === false,
      name.includes("-nolog"),
      name,
    );
  }
});

test("W12 (negative control): the ocean drawn over the land at 5 km without the log depth buffer fails that setting's agree and red verdicts, and the run is not a pass", async () => {
  const run = await proofRun("w12-leak", RELIEF_CELL, {
    screenshotFor: reliefShots({
      overLand: (payload) =>
        payload.camera.height === 5000 &&
        payload.waterScene.logarithmicDepthBuffer === false &&
        payload.waterScene.globeDepthTestAgainstTerrain !== true,
    }),
  });
  for (const name of ["relief-agree", "relief-red"]) {
    const verdict = verdictOf(
      run,
      `${RELIEF_CELL}:webgpu:run0:${name}-h5000-default-nolog`,
    );
    assert.equal(verdict.pass, false, name);
    assert.notEqual(verdict.notRun, true, name);
  }
  assert.equal(
    reliefVerdicts(run).filter((verdict) => verdict.pass !== true).length,
    2,
  );
  assert.notEqual(run.code, 0);
});

test("W12 (positive control): a tree that never shows the ocean over the seabed reads every land verdict of the cell NOT RUN, never a pass, and the run is not a pass", async () => {
  const run = await proofRun("w12-no-ocean", RELIEF_CELL, {
    screenshotFor: reliefShots({ seaDrawn: false }),
  });
  for (const verdict of reliefVerdicts(run)) {
    if (/:relief-globe-drawn-/.test(verdict.id)) {
      assert.equal(verdict.pass, true, verdict.id);
      continue;
    }
    assert.equal(verdict.pass, false, verdict.id);
    assert.equal(verdict.notRun, true, verdict.id);
    assert.match(verdict.reason, /the ocean is not drawn at/);
  }
  assert.notEqual(run.code, 0);
});
