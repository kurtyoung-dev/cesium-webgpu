// landing-water-proof-verdicts.spec.mjs - the verdicts of the water proof cells, fed page records built as the landing probe writes them and frames saved as PNGs.
//
// @purpose Asserts lib/landing-water-proof-verdicts.mjs against page records shaped as probe-landing-cells.mjs `runLandingPage` writes them and small PNG captures read back with the real decoder: per proof kind a pass case shaped as the repaired water engine writes it and a negative control shaped as an unrepaired tree writes it (a red lattice below the lid boundary, red across a frame on the geoid sea, a force-red seabed frame equal to the plain one, a lamp whose contribution follows the pose, a depth-test disagreement at 600 m outside the round-2 region and a no-log frame that differs from its log-depth twin outside or only inside the round-2 region, a globe frame that differs from the hidden one, an ocean drawn over a land 50 m above the sea (a faint one fails only the frame agreement), a rebase cascade residual of 0.286, identical wave heights, a refused bluff read as allow, an ocean pass in the frozen window on a tree with the skip); a missing page, a page that did not run, a missing or unreadable capture and a tree without the feature are NOT RUN, never a pass, and so are a lamp that is not drawn, a lamp over a floor that moves under the pan, a globe cell whose force-red control shows no globe, and the land verdicts of a relief setting whose seabed control shows no ocean or whose land control shows no globe; the rebase jump, the column's per-frustum row bands, the lamp pages' own means and the globe cell's displacement field are readings with no verdict; and inertness mutants that make the FFT-core availability guard, the page-not-run guard, the margin, the geoid gate of the red verdict, the seabed threshold and tolerance, the foam layer comparison and the baked-N pass-through unreachable.
// @status ACTIVE
//
// WHAT IS A COPY OF A REAL RULE. Every record below copies a shape the kit
// writes:
//   - the page record head (`run`, `cell`, `rig`, `kind`, `renderer`, `page`,
//     `notRun`) and `capture` ({name, path (absolute), width, height, ...}):
//     probe-landing-cells.mjs:398-405 and :552-565 (`runLandingPage`);
//   - `fftCore`: lib/fft-core-reader.mjs:92-313 (`pageReadFftCore`): a tree
//     without `frameState.oceanFftCoreRadiusM` reads `available: false`,
//     `boundaryRow: null` and a "tip-only" reason (:112-118); a frame wholly
//     inside the core reads `boundaryRow: -1` (:302); a boundary below the
//     frame reads `boundaryRow: height` (:296-302);
//   - `geoidReceipt`: lib/synthetic-terrain-provider.mjs `pageGeoidReceipt`
//     (S4 of the lane's shapes) and the verdict `geoidReceiptVerdict` (:955-984);
//   - `cameraSteps`: lib/camera-steps.mjs:403-470 (`runCameraSteps`): steps
//     `{label, offset: {east, north, up}, placed, census, capture, readback?}`
//     and `drive: {frames, east, north, census}`; a census row is
//     `{frame, oceanFftActive, oceanCommandListed, a0, anchorChanged}`
//     (:340-370), `oceanFftActive` null on a tree without the flag;
//   - `ocean` on a step: STATUS S12 (`uvOffset`, `cascadeUvOffsets`,
//     `patchLength`, `cascadeLengthsRaw`, `anchor`, `a0East`, `a0North`);
//   - `displacement`: lib/ocean-displacement-readback.mjs (`available`, `hs.combined`,
//     `layerHashes`);
//   - `diveGate`: lib/globe-dive-gate-steps.mjs:641-673 (`runDiveGateCellPage`)
//     and the lateral receipt read by `diveGatePathVerdict` (:850-928);
//   - `perf.frozenPassCost` and `oceanSkip`: lib/ocean-pass-clock-verdicts.mjs
//     (`pageReadOceanSkipCapability`: `{available, hasSkip}`) and the profiler's
//     result shape `summarizePassCost` reads (lib/metrics/gpu-pass-cost.mjs:65-116).
//
// WHAT THIS CANNOT PROVE. That a browser's frames, boundary rows and readbacks
// are what these fixtures say; the Edge job's.
//
// MUTANTS (each makes one clause unreachable and shows the key case change):
//   - the FFT-core availability guard -> a record that says `available: false`
//     but carries a boundary row is judged and passes;
//   - the page-not-run guard -> a page that did not run, with a capture, passes;
//   - the margin below the boundary removed -> a red row inside the margin fails;
//   - the geoid gate of the red verdict -> a failed receipt no longer stops it;
//   - the seabed's changed-fraction threshold -> an equal frame passes;
//   - the seabed's strict tolerance -> a frame off by exactly the tolerance passes;
//   - the foam comparison reading one layer -> a second-layer reset passes;
//   - the baked N pass-through -> a geoid-relative window is NOT RUN;
//   - the force-red control of the globe cell (MG) -> a cell with no globe is
//     judged and passes; the globe pair comparison -> a differing pair passes;
//   - the floor control of the lamp pair (ML2) -> a lamp over a moving floor is
//     judged;
//   - the whole-frame region of the column (MC1) -> a disagreement outside the
//     round-2 region passes; the log-twin group (MC2) -> a no-log page that
//     differs from its twin passes unseen; the round-2 region of the altitude
//     groups (MR) and of the twins (MT) -> a pair over its limit only inside
//     the region passes; the twins' whole frame (RM9) -> a band outside the
//     region passes;
//   - the rebase jump as a reading (MJ) -> pushed as a verdict again it reads red;
//   - the relief cell's land comparison (MRA) and red-kept comparison (MRR) ->
//     an ocean drawn over the land passes; its controls' gate (MRC) -> a
//     setting whose seabed control shows no ocean is judged and passes; the
//     gate's scope (MRS) -> widened to the whole cell, an ocean over the land of
//     a setting whose own controls hold reads NOT RUN instead of failing.
//
// Runner home: test-visual-probe-contracts.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { readPng } from "../lib/png-decode.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { CORE_ROW_MARGIN_PX } from "./lib/fft-core-reader.mjs";
import { LANDING_WATER_DIALS } from "./lib/landing-cell-stage.mjs";
import { LANDING_CELLS } from "./lib/landing-cell-table.mjs";
import { waterProofReadings } from "./lib/landing-water-proof-verdicts.mjs";
import { WATER_PROOF_CELLS } from "./lib/landing-water-proof-cells.mjs";
import { WATER_SCENE_DIALS } from "./lib/water-scene-dials.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.join(here, "lib", "landing-water-proof-verdicts.mjs");
const GLOBE_LAMP_MODULE = path.join(
  here,
  "lib",
  "landing-water-proof-globe-lamp.mjs",
);
const COLUMN_MODULE = path.join(here, "lib", "landing-water-proof-column.mjs");
const REBASE_MODULE = path.join(here, "lib", "landing-water-proof-rebase.mjs");
const RELIEF_MODULE = path.join(here, "lib", "landing-water-proof-relief.mjs");

/**
 * The data: URL of `file` with each [anchor, replacement] applied and its
 * relative imports made absolute (the same rule lib/import-mutated.mjs applies
 * to the module it loads).
 */
function mutatedDataUrl(file, replacements) {
  let source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const base = pathToFileURL(file);
  source = source.replace(
    /from "(\.[^"]*)"/g,
    (_match, specifier) => `from "${new URL(specifier, base).href}"`,
  );
  for (const [anchor, replacement] of replacements) {
    assert.equal(
      source.split(anchor).length - 1,
      1,
      `the anchor occurs once in ${file}: ${anchor.slice(0, 60)}`,
    );
    source = source.replace(anchor, () => replacement);
  }
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

/**
 * Import `file` with its import of each dependency swapped for a mutated copy
 * of that dependency: `swaps` is [[dependencyPath, [[anchor, replacement]]]].
 * The verdict file calls its proof kinds through a second module, and a mutant
 * of that module must be the one the verdict file runs.
 */
function importMutatedWith(file, swaps) {
  return importMutated(
    file,
    swaps.map(([dependency, replacements]) => [
      `from "${pathToFileURL(dependency).href}"`,
      `from "${mutatedDataUrl(dependency, replacements)}"`,
    ]),
  );
}

// ---------------------------------------------------------------------------
// Frames and records.
// ---------------------------------------------------------------------------

let tmpDir;
before(() => {
  tmpDir = mkLaneTmp("water-proof-verdicts-");
});
after(() => {
  if (tmpDir) {
    removeLaneTmp(tmpDir);
  }
});

const SEA = [20, 60, 120];
const RED = [255, 0, 0];

/** RGBA pixels of a w x h frame, `base` everywhere, then each rect painted. */
function frame(w, h, base, rects = []) {
  const px = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    px[i * 4] = base[0];
    px[i * 4 + 1] = base[1];
    px[i * 4 + 2] = base[2];
    px[i * 4 + 3] = 255;
  }
  for (const [x0, y0, x1, y1, rgb] of rects) {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const i = (y * w + x) * 4;
        px[i] = rgb[0];
        px[i + 1] = rgb[1];
        px[i + 2] = rgb[2];
      }
    }
  }
  return { w, h, px };
}

const written = new Map();
/** Writes a frame as a PNG once; returns the capture record's shape. */
function shot(f, name = "shot") {
  const key = createHash("sha1")
    .update(f.px)
    .update(`${f.w}x${f.h}`)
    .digest("hex");
  let file = written.get(key);
  if (file === undefined) {
    file = path.resolve(tmpDir, `${key.slice(0, 16)}.png`);
    fs.writeFileSync(file, encodeRgbaPng(f.px, f.w, f.h));
    written.set(key, file);
  }
  return { name, path: file, width: f.w, height: f.h };
}

/** A page record as `runLandingPage` starts it (probe-landing-cells.mjs:398-405). */
function page(cell, pageName, extra = {}) {
  return {
    run: 1,
    cell,
    rig: `rig-of-${cell}`,
    kind: "capture",
    renderer: "webgpu",
    page: pageName,
    notRun: null,
    ...extra,
  };
}

/** fft-core-reader.mjs:299-305: an active core, boundary row `row`. */
const coreAt = (row) => ({
  available: true,
  coreRadiusM: 2100,
  oceanFftActive: true,
  seaHeightM: 0,
  boundaryRow: row,
  horizonLimited: row < 0,
  projected: 60,
  method: "SceneTransforms.worldToWindowCoordinates",
});

/** fft-core-reader.mjs:96-117: the record of a tree without the lid. */
const MAIN_CORE = Object.freeze({
  available: false,
  coreRadiusM: null,
  oceanFftActive: null,
  seaHeightM: null,
  boundaryRow: null,
  horizonLimited: null,
  projected: 0,
  method: null,
  reason: "tip-only: frameState.oceanFftCoreRadiusM absent on this tree",
});

const byId = (result, id) => {
  const found = result.verdicts.find((v) => v.id === id);
  assert.ok(
    found,
    `no verdict ${id}; got ${result.verdicts.map((v) => v.id).join(", ")}`,
  );
  return found;
};
const readingOf = (result, id) =>
  result.readings.find((r) => r.id === id) ?? null;

const assertPass = (v) => {
  assert.equal(v.pass, true, JSON.stringify(v));
  assert.notEqual(v.notRun, true, JSON.stringify(v));
};
const assertFail = (v) => {
  assert.equal(v.pass, false, JSON.stringify(v));
  assert.notEqual(v.notRun, true, `a red, not a NOT RUN: ${JSON.stringify(v)}`);
};
const assertNotRun = (v, pattern) => {
  assert.equal(v.pass, false, JSON.stringify(v));
  assert.equal(v.notRun, true, JSON.stringify(v));
  if (pattern) {
    assert.match(v.reason, pattern);
  }
};

// ---------------------------------------------------------------------------
// fft-lid (E-FFT-lid).
// ---------------------------------------------------------------------------

const LW = 320;
const LH = 180;
const LID = "E-FFT-lid";
const LID_ID = `${LID}:webgpu:run1:lid-red`;
// The boundary row 60 plus the margin: the region starts at row 69.
const LID_FIRST_ROW = 60 + CORE_ROW_MARGIN_PX + 1;

/** Sea with red rows `0 .. lastRedRow` (the globe beyond the core). */
const redUpTo = (lastRedRow) =>
  frame(LW, LH, SEA, [[0, 0, LW, lastRedRow + 1, RED]]);

function lidPages({ red, plain, core = coreAt(60), redExtra = {} }) {
  return [
    page(LID, "plain", { capture: shot(plain ?? frame(LW, LH, SEA)) }),
    page(LID, "force-red", {
      capture: shot(red),
      fftCore: core,
      ...redExtra,
    }),
  ];
}

test("the lid cell's margin is the reader's CORE_ROW_MARGIN_PX and the region starts after it", () => {
  assert.equal(CORE_ROW_MARGIN_PX, 8);
  assert.equal(LID_FIRST_ROW, 69);
});

test("fft-lid: red only above the boundary and inside the margin passes; the verdict reads rows from 69", () => {
  const result = waterProofReadings(
    lidPages({ red: redUpTo(LID_FIRST_ROW - 1) }),
  );
  const v = byId(result, LID_ID);
  assertPass(v);
  assert.equal(v.redPx, 0);
  assert.deepEqual(v.region, { x0: 0, y0: 69, x1: LW, y1: LH });
  assert.equal(v.boundaryRow, 60);
  assert.equal(readingOf(result, LID_ID).judged, true);
});

test("fft-lid NEGATIVE CONTROL: one red row at the first row of the region is red", () => {
  const result = waterProofReadings(lidPages({ red: redUpTo(LID_FIRST_ROW) }));
  const v = byId(result, LID_ID);
  assertFail(v);
  assert.equal(v.redPx, LW);
  assert.equal(v.rowsWithRed, 1);
});

test("fft-lid NEGATIVE CONTROL: a red lattice below the boundary is red", () => {
  const rects = [];
  for (let y = 100; y < LH; y += 16) {
    rects.push([0, y, LW, y + 1, RED]);
  }
  const result = waterProofReadings(
    lidPages({ red: frame(LW, LH, SEA, rects) }),
  );
  const v = byId(result, LID_ID);
  assertFail(v);
  assert.equal(v.rowsWithRed, rects.length);
  assert.ok(v.fraction > 0);
});

test("fft-lid: the plain page's line census over the same region is a reading, never judged", () => {
  const lines = [];
  for (let y = 80; y < LH; y += 20) {
    lines.push([0, y, LW, y + 1, [20, 60, 200]]);
  }
  const result = waterProofReadings(
    lidPages({
      red: redUpTo(10),
      plain: frame(LW, LH, SEA, lines),
    }),
  );
  const reading = readingOf(result, `${LID}:webgpu:run1:lines-plain`);
  assert.equal(reading.judged, false);
  assert.equal(reading.measured, true);
  assert.ok(reading.linePx > 0, JSON.stringify(reading));
  // No verdict is made of it.
  assert.equal(
    result.verdicts.some((v) => v.id.endsWith("lines-plain")),
    false,
  );
  // A lattice on the plain page does not touch the red verdict.
  assertPass(byId(result, LID_ID));
});

test("fft-lid: a boundary of -1 judges the whole frame; the same frame passes at boundary 60", () => {
  const topRed = frame(LW, LH, SEA, [[0, 0, LW, 1, RED]]);
  const whole = byId(
    waterProofReadings(lidPages({ red: topRed, core: coreAt(-1) })),
    LID_ID,
  );
  assertFail(whole);
  assert.deepEqual(whole.region, { x0: 0, y0: 0, x1: LW, y1: LH });
  assertPass(
    byId(
      waterProofReadings(lidPages({ red: topRed, core: coreAt(60) })),
      LID_ID,
    ),
  );
});

test("fft-lid: a boundary below the frame is NOT RUN", () => {
  const v = byId(
    waterProofReadings(lidPages({ red: frame(LW, LH, SEA), core: coreAt(LH) })),
    LID_ID,
  );
  assertNotRun(v, /below the frame/);
});

test("fft-lid: a MAIN page (no FFT core) is NOT RUN with the reader's tip-only reason", () => {
  const v = byId(
    waterProofReadings(
      lidPages({ red: frame(LW, LH, SEA), core: { ...MAIN_CORE } }),
    ),
    LID_ID,
  );
  assertNotRun(v, /^tip-only: frameState\.oceanFftCoreRadiusM absent/);
});

test("fft-lid: a page with no fftCore record, a boundary that is not a number and a missing red page are NOT RUN", () => {
  const noCore = lidPages({ red: frame(LW, LH, SEA) });
  delete noCore[1].fftCore;
  assertNotRun(
    byId(waterProofReadings(noCore), LID_ID),
    /no FFT core boundary/,
  );
  const noRow = lidPages({
    red: frame(LW, LH, SEA),
    core: { ...coreAt(60), boundaryRow: null },
  });
  assertNotRun(byId(waterProofReadings(noRow), LID_ID), /no boundary row/);
  const onlyPlain = lidPages({ red: frame(LW, LH, SEA) }).slice(0, 1);
  const missing = waterProofReadings(onlyPlain);
  assertNotRun(byId(missing, LID_ID), /force-red.*missing/);
  assert.equal(
    readingOf(missing, `${LID}:webgpu:run1:lines-plain`).measured,
    false,
  );
});

test("fft-lid: a page that did not run is NOT RUN with its reason, whatever its capture shows", () => {
  const pages = lidPages({
    red: frame(LW, LH, SEA),
    redExtra: { notRun: "the stage did not apply globeFragmentDebug" },
  });
  assertNotRun(
    byId(waterProofReadings(pages), LID_ID),
    /did not run: the stage did not apply globeFragmentDebug/,
  );
});

test("fft-lid: a capture that is missing or unreadable is NOT RUN, never a pass", () => {
  const noCapture = lidPages({ red: frame(LW, LH, SEA) });
  delete noCapture[1].capture;
  assertNotRun(byId(waterProofReadings(noCapture), LID_ID), /has no capture/);
  const gone = lidPages({ red: frame(LW, LH, SEA) });
  gone[1].capture = {
    ...gone[1].capture,
    path: path.resolve(tmpDir, "no-such-capture.png"),
  };
  assertNotRun(
    byId(waterProofReadings(gone), LID_ID),
    /capture could not be read/,
  );
  const corrupt = path.resolve(tmpDir, "corrupt.png");
  fs.writeFileSync(corrupt, Buffer.from("not a png"));
  const bad = lidPages({ red: frame(LW, LH, SEA) });
  bad[1].capture = { path: corrupt };
  assertNotRun(
    byId(waterProofReadings(bad), LID_ID),
    /capture could not be read/,
  );
});

test("fft-lid: runs and renderers are judged apart", () => {
  const run1 = lidPages({ red: redUpTo(10) });
  const run2 = lidPages({ red: redUpTo(LID_FIRST_ROW) }).map((p) => ({
    ...p,
    run: 2,
  }));
  const result = waterProofReadings([...run1, ...run2]);
  assertPass(byId(result, `${LID}:webgpu:run1:lid-red`));
  assertFail(byId(result, `${LID}:webgpu:run2:lid-red`));
});

// ---------------------------------------------------------------------------
// red-pages (E-FFT-lid-geoid) and the geoid receipt.
// ---------------------------------------------------------------------------

const GEO = "E-FFT-lid-geoid";
/** lib/synthetic-terrain-provider.mjs `pageGeoidReceipt` (S4). */
const RECEIPT_OK = Object.freeze({
  available: true,
  gridLoaded: true,
  gridMeters: -103.53,
  facadeMeters: -103.51,
  deltaGridM: 0.02,
  deltaFacadeM: 0.04,
  withinTolerance: true,
});
const RECEIPT_OFF = Object.freeze({
  ...RECEIPT_OK,
  deltaFacadeM: 41.3,
  withinTolerance: false,
  reason: "the ocean facade's undulation is 41.3 m from the baked N",
});

function geoidPages({ geoidFrame, ellipsoidFrame, receipt = RECEIPT_OK }) {
  return [
    page(GEO, "geoid-red", {
      capture: shot(geoidFrame),
      fftCore: coreAt(-1),
      geoidReceipt: receipt,
    }),
    page(GEO, "ellipsoid-red", {
      capture: shot(ellipsoidFrame),
      fftCore: coreAt(-1),
    }),
  ];
}

test("red-pages: both frames free of red pass, and the geoid page's receipt verdict passes", () => {
  const clean = frame(LW, LH, SEA);
  const result = waterProofReadings(
    geoidPages({ geoidFrame: clean, ellipsoidFrame: clean }),
  );
  assertPass(byId(result, `${GEO}:webgpu:geoid-red:run1:red`));
  assertPass(byId(result, `${GEO}:webgpu:ellipsoid-red:run1:red`));
  const receipt = byId(result, `${GEO}:webgpu:geoid-red:run1:geoid-receipt`);
  assertPass(receipt);
  assert.equal(receipt.deltaGridM, 0.02);
  // Only the page the cell lists carries a receipt verdict.
  assert.equal(
    result.verdicts.some(
      (v) => v.id.includes("ellipsoid-red") && v.id.endsWith("geoid-receipt"),
    ),
    false,
  );
});

test("red-pages NEGATIVE CONTROL: red across the geoid frame is red; the ellipsoid twin is judged on its own", () => {
  const clean = frame(LW, LH, SEA);
  const result = waterProofReadings(
    geoidPages({ geoidFrame: frame(LW, LH, RED), ellipsoidFrame: clean }),
  );
  const v = byId(result, `${GEO}:webgpu:geoid-red:run1:red`);
  assertFail(v);
  assert.equal(v.fraction, 1);
  assertPass(byId(result, `${GEO}:webgpu:ellipsoid-red:run1:red`));
});

test("red-pages: a failed geoid receipt makes the red verdict NOT RUN (the receipt did not pass) and the receipt NOT RUN", () => {
  const clean = frame(LW, LH, SEA);
  const result = waterProofReadings(
    geoidPages({
      geoidFrame: clean,
      ellipsoidFrame: clean,
      receipt: RECEIPT_OFF,
    }),
  );
  assertNotRun(
    byId(result, `${GEO}:webgpu:geoid-red:run1:red`),
    /geoid receipt did not pass, so it is not shown that the page staged the cell's scene: .*41\.3 m/,
  );
  const receipt = byId(result, `${GEO}:webgpu:geoid-red:run1:geoid-receipt`);
  assertNotRun(receipt, /41\.3 m/);
  assert.equal(receipt.deltaFacadeM, 41.3);
  assertPass(byId(result, `${GEO}:webgpu:ellipsoid-red:run1:red`));
});

test("red-pages: a geoid page with no receipt record, or one that is not available, is NOT RUN", () => {
  const clean = frame(LW, LH, SEA);
  const none = geoidPages({ geoidFrame: clean, ellipsoidFrame: clean });
  delete none[0].geoidReceipt;
  const noneResult = waterProofReadings(none);
  assertNotRun(
    byId(noneResult, `${GEO}:webgpu:geoid-red:run1:geoid-receipt`),
    /no geoid receipt/,
  );
  assertNotRun(byId(noneResult, `${GEO}:webgpu:geoid-red:run1:red`));
  const unavailable = geoidPages({
    geoidFrame: clean,
    ellipsoidFrame: clean,
    receipt: {
      available: false,
      reason:
        "the page staged no geoid-sea synthetic terrain: there is no baked N to compare",
    },
  });
  assertNotRun(
    byId(
      waterProofReadings(unavailable),
      `${GEO}:webgpu:geoid-red:run1:geoid-receipt`,
    ),
    /no baked N/,
  );
});

test("red-pages: a missing page is NOT RUN; the other page is still judged", () => {
  const clean = frame(LW, LH, SEA);
  const pages = geoidPages({ geoidFrame: clean, ellipsoidFrame: clean }).slice(
    0,
    1,
  );
  const result = waterProofReadings(pages);
  assertPass(byId(result, `${GEO}:webgpu:geoid-red:run1:red`));
  assertNotRun(
    byId(result, `${GEO}:webgpu:ellipsoid-red:run1:red`),
    /ellipsoid-red.*missing/,
  );
});

test("red-pages: a MAIN page is NOT RUN with the tip-only reason", () => {
  const clean = frame(LW, LH, SEA);
  const pages = geoidPages({ geoidFrame: clean, ellipsoidFrame: clean });
  pages[1].fftCore = { ...MAIN_CORE };
  assertNotRun(
    byId(waterProofReadings(pages), `${GEO}:webgpu:ellipsoid-red:run1:red`),
    /^tip-only/,
  );
});

test("a cell with a geoid receipt and no proof (E-DG-geoid-sea) gets receipt verdicts per listed page; a missing page is NOT RUN", () => {
  const cell = "E-DG-geoid-sea";
  assert.equal(WATER_PROOF_CELLS[cell].proof, undefined);
  const pages = [
    page(cell, "dive", { kind: "dive-gate", geoidReceipt: RECEIPT_OK }),
    page(cell, "control", { kind: "dive-gate", geoidReceipt: RECEIPT_OFF }),
  ];
  const result = waterProofReadings(pages);
  assertPass(byId(result, `${cell}:webgpu:dive:run1:geoid-receipt`));
  assertNotRun(byId(result, `${cell}:webgpu:control:run1:geoid-receipt`));
  const half = waterProofReadings(pages.slice(0, 1));
  assertNotRun(
    byId(half, `${cell}:webgpu:control:run1:geoid-receipt`),
    /control.*missing/,
  );
  // A page that did not run has no receipt to read.
  const stopped = waterProofReadings([
    { ...pages[0], notRun: "the stage did not apply terrain" },
    pages[1],
  ]);
  assertNotRun(
    byId(stopped, `${cell}:webgpu:dive:run1:geoid-receipt`),
    /did not run/,
  );
});

// ---------------------------------------------------------------------------
// seabed-drawn (E-FFT-lid-seabed).
// ---------------------------------------------------------------------------

const SB = "E-FFT-lid-seabed";
const SB_ID = `${SB}:webgpu:run1:seabed-drawn`;

function seabedPages({ plain, red, core = coreAt(60) }) {
  return [
    page(SB, "plain", { capture: shot(plain) }),
    page(SB, "force-red", { capture: shot(red), fftCore: core }),
  ];
}
const plainSea = () => frame(LW, LH, SEA);

test("seabed-drawn: a force-red frame that differs over the core region passes, provisional", () => {
  const red = frame(LW, LH, SEA, [[0, LID_FIRST_ROW, LW, LH, [200, 40, 40]]]);
  const result = waterProofReadings(seabedPages({ plain: plainSea(), red }));
  const v = byId(result, SB_ID);
  assertPass(v);
  assert.equal(v.provisional, true);
  assert.equal(v.fraction, 1);
  assert.equal(
    readingOf(result, `${SB}:webgpu:run1:red-fraction`).judged,
    false,
  );
  assert.ok(readingOf(result, `${SB}:webgpu:run1:red-fraction`).redPx > 0);
});

test("seabed-drawn NEGATIVE CONTROL: a force-red frame equal to the plain one is red", () => {
  const v = byId(
    waterProofReadings(seabedPages({ plain: plainSea(), red: plainSea() })),
    SB_ID,
  );
  assertFail(v);
  assert.equal(v.changedPx, 0);
  assert.equal(v.provisional, true);
});

test("seabed-drawn: only change above the margin line (outside the core region) is red", () => {
  const above = frame(LW, LH, SEA, [[0, 0, LW, LID_FIRST_ROW, [200, 40, 40]]]);
  const v = byId(
    waterProofReadings(seabedPages({ plain: plainSea(), red: above })),
    SB_ID,
  );
  assertFail(v);
  assert.equal(v.changedPx, 0);
});

test("seabed-drawn: the change must exceed the tolerance of 8 (8 does not count, 9 does)", () => {
  const shifted = (d) => frame(LW, LH, [SEA[0] + d, SEA[1] + d, SEA[2] + d]);
  assert.equal(WATER_PROOF_CELLS[SB].proof.tolerance, 8);
  assertFail(
    byId(
      waterProofReadings(seabedPages({ plain: plainSea(), red: shifted(8) })),
      SB_ID,
    ),
  );
  assertPass(
    byId(
      waterProofReadings(seabedPages({ plain: plainSea(), red: shifted(9) })),
      SB_ID,
    ),
  );
});

test("seabed-drawn: the min changed fraction is honoured (0.5 percent of the region fails, 2 percent passes)", () => {
  const regionRows = LH - LID_FIRST_ROW;
  const some = (fractionOfRows) => {
    const rows = Math.max(1, Math.round(regionRows * fractionOfRows));
    return frame(LW, LH, SEA, [
      [0, LID_FIRST_ROW, LW, LID_FIRST_ROW + rows, [200, 40, 40]],
    ]);
  };
  // One row of 111 is 0.9 percent; two rows are 1.8 percent.
  assertFail(
    byId(
      waterProofReadings(
        seabedPages({ plain: plainSea(), red: some(1 / regionRows) }),
      ),
      SB_ID,
    ),
  );
  assertPass(
    byId(
      waterProofReadings(
        seabedPages({ plain: plainSea(), red: some(2 / regionRows) }),
      ),
      SB_ID,
    ),
  );
});

test("seabed-drawn: frames of different sizes, a MAIN page and a missing page are NOT RUN", () => {
  assertNotRun(
    byId(
      waterProofReadings(
        seabedPages({
          plain: frame(LW, LH, SEA),
          red: frame(LW, LH + 10, SEA),
        }),
      ),
      SB_ID,
    ),
    /differ in size/,
  );
  assertNotRun(
    byId(
      waterProofReadings(
        seabedPages({
          plain: plainSea(),
          red: plainSea(),
          core: { ...MAIN_CORE },
        }),
      ),
      SB_ID,
    ),
    /^tip-only/,
  );
  assertNotRun(
    byId(
      waterProofReadings(
        seabedPages({ plain: plainSea(), red: plainSea() }).slice(1),
      ),
      SB_ID,
    ),
    /plain.*missing/,
  );
});

// ---------------------------------------------------------------------------
// Camera-steps frames: the lamp (E-DIVE-30), rebase and census.
// ---------------------------------------------------------------------------

const censusRow = (frameIndex, over = {}) => ({
  frame: frameIndex,
  oceanFftActive: true,
  oceanCommandListed: true,
  a0: [1, 2, 3],
  anchorChanged: false,
  ...over,
});

const DIVE = "E-DIVE-30";
const DW = 800;
const DH = 480;
const LAMP_ROI = WATER_PROOF_CELLS[DIVE].proof.roi;
const DIVE_PROOF = WATER_PROOF_CELLS[DIVE].proof;

/** A dive frame: a mid-grey scene whose ROI is `inside` grey and whose rest is `outside`. */
const lampFrame = (inside, outside = 100) =>
  frame(
    DW,
    DH,
    [outside, outside, outside],
    [
      [
        LAMP_ROI.x0,
        LAMP_ROI.y0,
        LAMP_ROI.x1,
        LAMP_ROI.y1,
        [inside, inside, inside],
      ],
    ],
  );

/** A camera-steps page of the dive cell: one frame per step (null: no capture). */
function divePageOf(pageName, frames, extra = {}) {
  const steps = frames.map((f, index) => ({
    label: `east${index * 2}`,
    offset: { east: index * 2, north: 0, up: 0 },
    placed: { ok: true },
    census: [censusRow(0)],
    ...(f === null ? {} : { capture: shot(f) }),
  }));
  return page(DIVE, pageName, {
    kind: "camera-steps",
    cameraSteps: { mode: "poses", origin: {}, steps },
    capture: shot(lampFrame(100)),
    ...extra,
  });
}

/**
 * The four pages of the dive cell. `floor` is the region's grey on the
 * lamp-off pages at each of the five poses (a floor of steady albedo holds
 * one value; a world-locked seabed scrolling under the pan changes it);
 * `lamp30` and `lamp200` are what the lamp adds on the 30 m and the 200 m
 * lamp-on page at each pose (0: the lamp is not drawn).
 */
function divePages({
  floor = [60, 60, 60, 60, 60],
  floor200 = floor,
  lamp30 = [0, 0, 0, 0, 0],
  lamp200 = [20, 20, 20, 20, 20],
  extra = {},
} = {}) {
  const on = (floors, lamps) => floors.map((g, i) => lampFrame(g + lamps[i]));
  const off = (floors) => floors.map((g) => lampFrame(g));
  return [
    divePageOf("scene", on(floor, lamp30), extra.scene),
    divePageOf("lamp-off", off(floor), extra["lamp-off"]),
    divePageOf("deep", on(floor200, lamp200), extra.deep),
    divePageOf("deep-lamp-off", off(floor200), extra["deep-lamp-off"]),
  ];
}
const diveId = (pairName) => `${DIVE}:webgpu:run1:lamp-stable-${pairName}`;
const PAN = [60, 64, 68, 72, 76];
/** Rec. 709 luma of a grey is the grey to within floating point. */
const near = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const allNear = (list, expected) => {
  assert.equal(list.length, 5);
  list.forEach((value) => near(value, expected));
};

test("the dive cell takes four pages and two lamp pairs, with the floor control bound (cell table)", () => {
  assert.deepEqual(Object.keys(WATER_PROOF_CELLS[DIVE].variants), [
    "scene",
    "lamp-off",
    "deep",
    "deep-lamp-off",
  ]);
  assert.equal(DIVE_PROOF.kind, "lamp-contribution");
  assert.deepEqual(
    DIVE_PROOF.pairs.map((p) => [p.name, p.onPage, p.offPage]),
    [
      ["30m", "scene", "lamp-off"],
      ["200m", "deep", "deep-lamp-off"],
    ],
  );
  assert.equal(Number.isFinite(DIVE_PROOF.maxFloorRange), true);
  assert.equal(DIVE_PROOF.provisional, true);
});

test("lamp-stable (L1): a steady lamp over a steady floor passes the pair (provisional); the lamp pages' own region means are readings", () => {
  const result = waterProofReadings(
    divePages({ lamp30: [20, 20, 20, 20, 20] }),
  );
  const v = byId(result, diveId("30m"));
  assertPass(v);
  assert.equal(v.provisional, true);
  near(v.range, 0);
  assert.equal(v.maxRange, 1);
  assert.equal(v.maxFloorRange, 1);
  allNear(v.contributions, 20);
  // The readings: the pair's contributions (judged) and each page's own ROI means.
  assert.equal(readingOf(result, diveId("30m")).judged, true);
  const onPan = readingOf(result, `${DIVE}:webgpu:scene:run1:roi-under-pan`);
  assert.equal(onPan.judged, false);
  assert.equal(onPan.means.length, 5);
  near(onPan.range, 0);
  assert.equal(
    readingOf(result, `${DIVE}:webgpu:lamp-off:run1:roi-under-pan`).judged,
    false,
  );
  // Change outside the ROI does not count.
  const outside = [100, 120, 140, 100, 130];
  const frames = (lamp) => outside.map((o) => lampFrame(60 + lamp, o));
  const withOutside = [
    divePageOf("scene", frames(20)),
    divePageOf("lamp-off", frames(0)),
  ];
  assertPass(byId(waterProofReadings(withOutside), diveId("30m")));
});

test("lamp-stable (L1) NEGATIVE CONTROL: a lamp that follows the pose is red with range 12, whatever the floor does under it", () => {
  const result = waterProofReadings(
    divePages({ lamp30: [20, 26, 20, 14, 20] }),
  );
  const v = byId(result, diveId("30m"));
  assertFail(v);
  assert.equal(v.provisional, true);
  assert.ok(Math.abs(v.range - 12) < 1e-9, `range ${v.range}`);
  assert.match(
    v.reason,
    /lamp's contribution to the ROI ranges (12|11\.99\d+) over/,
  );
});

test("lamp-stable (L1): a lamp that is not drawn is NOT RUN, never a pass, and the contributions stay as a reading", () => {
  // Lamp-on equals lamp-off: the lamp adds nothing to the region.
  const result = waterProofReadings(divePages());
  const v = byId(result, diveId("30m"));
  assertNotRun(v, /the lamp is not drawn in the region/);
  assert.equal(v.gate, "lamp-not-drawn");
  assert.equal(v.provisional, true);
  const reading = readingOf(result, diveId("30m"));
  assert.equal(reading.judged, false);
  allNear(reading.contributions, 0);
});

test("lamp-stable (L1): pages of different lengths, a step with no capture, one frame only, a missing page and a page that did not run are NOT RUN", () => {
  const four = divePages({ lamp30: [20, 20, 20, 20, 20] });
  const shorter = [
    divePageOf(
      "scene",
      [0, 1, 2, 3].map(() => lampFrame(80)),
    ),
    four[1],
  ];
  assertNotRun(
    byId(waterProofReadings(shorter), diveId("30m")),
    /different numbers of steps/,
  );
  const noCapture = [
    divePageOf("scene", [lampFrame(80), null, lampFrame(80)]),
    divePageOf(
      "lamp-off",
      [0, 1, 2].map(() => lampFrame(60)),
    ),
  ];
  assertNotRun(
    byId(waterProofReadings(noCapture), diveId("30m")),
    /step 1 \(east2\).*no capture/,
  );
  const single = [
    divePageOf("scene", [lampFrame(80)]),
    divePageOf("lamp-off", [lampFrame(60)]),
  ];
  assertNotRun(
    byId(waterProofReadings(single), diveId("30m")),
    /at least two frames/,
  );
  assertNotRun(
    byId(waterProofReadings([four[0]]), diveId("30m")),
    /page "lamp-off" did not run/,
  );
  const stopped = divePages({
    lamp30: [20, 20, 20, 20, 20],
    extra: { "lamp-off": { notRun: "the stage did not apply x" } },
  });
  assertNotRun(byId(waterProofReadings(stopped), diveId("30m")), /did not run/);
  const noSteps = divePageOf("scene", [lampFrame(80), lampFrame(80)]);
  noSteps.cameraSteps = { mode: "poses", origin: {}, steps: [] };
  assertNotRun(
    byId(waterProofReadings([noSteps, four[1]]), diveId("30m")),
    /no camera steps/,
  );
});

test("lamp-stable (L2): a steady lamp over a floor that moves under the pan is NOT RUN (the floor moves), with the contribution range kept as a reading", () => {
  const result = waterProofReadings(
    divePages({ floor: PAN, lamp30: [20, 20, 20, 20, 20] }),
  );
  const v = byId(result, diveId("30m"));
  assertNotRun(v, /the floor under the lamp moves under the pan/);
  assert.equal(v.gate, "floor-moves");
  allNear(v.contributions, 20);
  const reading = readingOf(result, diveId("30m"));
  assert.equal(reading.judged, false);
  near(reading.range, 0);
  near(reading.offRange, 16);
  near(
    readingOf(result, `${DIVE}:webgpu:lamp-off:run1:roi-under-pan`).range,
    16,
  );
  // The negative control: the same lamp over the steady floor is judged.
  assertPass(
    byId(
      waterProofReadings(divePages({ lamp30: [20, 20, 20, 20, 20] })),
      diveId("30m"),
    ),
  );
  // A floor that moves within the bound (a range of 1) is still judged.
  assertPass(
    byId(
      waterProofReadings(
        divePages({
          floor: [60, 60, 60, 60, 61],
          lamp30: [20, 20, 20, 20, 20],
        }),
      ),
      diveId("30m"),
    ),
  );
});

test("lamp-stable (L3): on a run with all four pages the 30 m pair is NOT RUN (not drawn) and the 200 m pair is judged on a steady floor", () => {
  const result = waterProofReadings(divePages());
  assertNotRun(byId(result, diveId("30m")), /the lamp is not drawn/);
  const deep = byId(result, diveId("200m"));
  assertPass(deep);
  allNear(deep.contributions, 20);
  // Nothing of the cell is a pass that was not measured: two verdicts only.
  assert.deepEqual(
    result.verdicts.map((v) => v.id),
    [diveId("30m"), diveId("200m")],
  );
  // The patched build's shape: the lamp drawn at 200 m over a floor that moves under the pan.
  const moving = waterProofReadings(
    divePages({ floor200: PAN, lamp200: [40, 44, 46, 47, 51] }),
  );
  assertNotRun(byId(moving, diveId("30m")), /not drawn/);
  assertNotRun(byId(moving, diveId("200m")), /the floor under the lamp moves/);
  assert.ok(
    readingOf(moving, diveId("200m")).range > 1,
    "the contribution range is recorded beside the NOT RUN",
  );
  // The pair is judged apart: a missing 200 m page leaves the 30 m verdict alone.
  const partial = waterProofReadings(divePages().slice(0, 2));
  assertNotRun(byId(partial, diveId("30m")), /not drawn/);
  assertNotRun(byId(partial, diveId("200m")), /page "deep" did not run/);
});

test("INERTNESS (ML2, verdict side): with the floor control not passed to the metric, the steady lamp over a moving floor is judged", async () => {
  const pages = divePages({ floor: PAN, lamp30: [20, 20, 20, 20, 20] });
  assertNotRun(byId(waterProofReadings(pages), diveId("30m")), /floor/);
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      GLOBE_LAMP_MODULE,
      [["maxFloorRange: proof.maxFloorRange ?? null,", "maxFloorRange: null,"]],
    ],
  ]);
  const v = byId(mutated.waterProofReadings(pages), diveId("30m"));
  assert.equal(v.pass, true, "the mutant judges a floor that moves");
  assert.notEqual(v.notRun, true);
});

// ---------------------------------------------------------------------------
// globe-independence (E-FFT-nadir-globe).
// ---------------------------------------------------------------------------

const NADIR = "E-FFT-nadir-globe";
const NADIR_PROOF = WATER_PROOF_CELLS[NADIR].proof;
const nadirId = (name) => `${NADIR}:webgpu:run1:${name}`;
const OCEAN = [18, 41, 56];
/** The globe alone painted red: red-dominant over the whole frame. */
const RED_GLOBE = [138, 22, 27];

/** A displacement readback record (lib/ocean-displacement-readback.mjs) with its combined Hs. */
const displacementOf = (hs, hashes = ["aa", "bb", "cc"]) => ({
  available: true,
  hs: { combined: hs },
  layerHashes: hashes,
});

/**
 * The seven pages of the globe cell. `frames` overrides a page's frame by
 * name; every page is the ocean frame but the globe-alone control, which is
 * red.
 */
function nadirPages(frames = {}, extra = {}) {
  return Object.keys(WATER_PROOF_CELLS[NADIR].variants).map((name) =>
    page(NADIR, name, {
      capture: shot(
        frames[name] ?? frame(LW, LH, name === "globe-red" ? RED_GLOBE : OCEAN),
      ),
      displacement: displacementOf(3.4416),
      ...(extra[name] ?? {}),
    }),
  );
}

test("the globe cell takes seven pages: the shown and hidden pairs, the red page, the globe-alone control and the depth-test reading page (cell table)", () => {
  assert.deepEqual(Object.keys(WATER_PROOF_CELLS[NADIR].variants), [
    "ctx",
    "iso",
    "ctx-red",
    "globe-red",
    "ctx-depthtest",
    "ctx-lid",
    "iso-lid",
  ]);
  assert.equal(NADIR_PROOF.kind, "globe-independence");
  assert.equal(NADIR_PROOF.controlPage, "globe-red");
  assert.deepEqual(NADIR_PROOF.readingPages, ["ctx-depthtest"]);
  assert.equal(WATER_PROOF_CELLS[NADIR].readback, "ocean-displacement-hs");
  assert.equal(WATER_PROOF_CELLS[NADIR].waitPipelines, true);
  // The control page lays the globe alone: ocean off, force-red.
  assert.deepEqual(WATER_PROOF_CELLS[NADIR].variants["globe-red"], {
    waterOceanEnabled: false,
    globeFragmentDebug: "force-red",
  });
});

test("globe-independence (G1): shown equal to hidden, no red through the ocean and a red globe-alone control pass every verdict, provisional", () => {
  const result = waterProofReadings(nadirPages());
  const names = [
    "globe-drawn",
    "globe-independence-classic",
    "globe-independence-lid",
    "globe-independence-red",
  ];
  assert.deepEqual(
    result.verdicts.map((v) => v.id),
    names.map(nadirId),
  );
  for (const v of result.verdicts) {
    assertPass(v);
    assert.equal(v.provisional, true, v.id);
  }
  const control = byId(result, nadirId("globe-drawn"));
  assert.equal(control.fraction, 1);
  assert.equal(
    byId(result, nadirId("globe-independence-classic")).changedPx,
    0,
  );
  assert.equal(byId(result, nadirId("globe-independence-red")).redPx, 0);
  assert.equal(
    readingOf(result, nadirId("globe-independence-lid")).judged,
    true,
  );
});

test("globe-independence (G2) NEGATIVE CONTROL: a shown frame that differs from the hidden one by 3 levels on a band fails with the count; 2 levels is within the tolerance", () => {
  const band = (d) =>
    frame(LW, LH, OCEAN, [
      [0, 100, LW, 110, [OCEAN[0] + d, OCEAN[1], OCEAN[2]]],
    ]);
  const result = waterProofReadings(nadirPages({ ctx: band(3) }));
  const v = byId(result, nadirId("globe-independence-classic"));
  assertFail(v);
  assert.equal(v.changedPx, LW * 10);
  assert.equal(v.maxDelta, 3);
  assert.equal(v.tolerance, 2);
  assert.match(v.reason, /3200 of 57600 pixels/);
  // The other pair and the red verdict are judged apart.
  assertPass(byId(result, nadirId("globe-independence-lid")));
  assertPass(byId(result, nadirId("globe-independence-red")));
  assertPass(byId(result, nadirId("globe-drawn")));
  // 2 levels: within the tolerance.
  assertPass(
    byId(
      waterProofReadings(nadirPages({ ctx: band(2) })),
      nadirId("globe-independence-classic"),
    ),
  );
  // The lid pair is judged on its own pages.
  assertFail(
    byId(
      waterProofReadings(nadirPages({ "iso-lid": band(40) })),
      nadirId("globe-independence-lid"),
    ),
  );
});

test("globe-independence (G3): a globe-alone control with no red pixel makes EVERY verdict of the cell NOT RUN, 'the globe is not drawn', never a pass", () => {
  // ctx equals iso and the red page is clean: without the control that would pass.
  const result = waterProofReadings(
    nadirPages({ "globe-red": frame(LW, LH, OCEAN) }),
  );
  assert.equal(result.verdicts.length, 4);
  for (const v of result.verdicts) {
    assertNotRun(v, /the globe is not drawn/);
    assert.equal(v.provisional, true, v.id);
  }
  // Below the control's fraction is as good as none.
  const faint = frame(LW, LH, OCEAN, [[0, 0, LW, 20, RED_GLOBE]]);
  for (const v of waterProofReadings(nadirPages({ "globe-red": faint }))
    .verdicts) {
    assertNotRun(v, /the globe is not drawn/);
  }
  // The control reading is kept.
  assert.equal(readingOf(result, nadirId("globe-drawn")).redPx, 0);
});

test("globe-independence (G3): a control page that is missing, did not run or reads no frame is NOT RUN on every verdict naming it", () => {
  const missing = nadirPages().filter((p) => p.page !== "globe-red");
  for (const v of waterProofReadings(missing).verdicts) {
    assertNotRun(
      v,
      /positive control cannot be read.*page "globe-red" is missing/,
    );
  }
  const stopped = nadirPages(
    {},
    { "globe-red": { notRun: "the stage did not apply x" } },
  );
  for (const v of waterProofReadings(stopped).verdicts) {
    assertNotRun(v, /positive control cannot be read.*did not run/);
  }
  const noCapture = nadirPages({}, { "globe-red": { capture: undefined } });
  for (const v of waterProofReadings(noCapture).verdicts) {
    assertNotRun(v, /positive control cannot be read.*no capture/);
  }
});

test("globe-independence (G4) NEGATIVE CONTROL: the globe painted red showing through the ocean fails the red verdict with the count", () => {
  const through = frame(LW, LH, OCEAN, [[0, 0, LW, 30, RED_GLOBE]]);
  const result = waterProofReadings(nadirPages({ "ctx-red": through }));
  const v = byId(result, nadirId("globe-independence-red"));
  assertFail(v);
  assert.equal(v.redPx, LW * 30);
  assert.match(v.reason, /the globe shows through the ocean/);
  assert.equal(v.provisional, true);
  // One red pixel is enough (the limit is 0).
  const one = frame(LW, LH, OCEAN, [[5, 5, 6, 6, RED_GLOBE]]);
  assertFail(
    byId(
      waterProofReadings(nadirPages({ "ctx-red": one })),
      nadirId("globe-independence-red"),
    ),
  );
  // The pairs are judged apart.
  assertPass(byId(result, nadirId("globe-independence-classic")));
});

test("globe-independence: a missing or unreadable page of a pair is NOT RUN for that pair only; frames of different sizes are NOT RUN", () => {
  const result = waterProofReadings(
    nadirPages().filter((p) => p.page !== "iso-lid"),
  );
  assertNotRun(
    byId(result, nadirId("globe-independence-lid")),
    /page "iso-lid" is missing/,
  );
  assertPass(byId(result, nadirId("globe-independence-classic")));
  assertNotRun(
    byId(
      waterProofReadings(nadirPages({ iso: frame(LW, LH + 10, OCEAN) })),
      nadirId("globe-independence-classic"),
    ),
    /differ in size/,
  );
});

test("globe-independence: the displacement field's Hs is a reading on every page, with whether the field is the same; the depth-test page is a reading with no verdict", () => {
  const result = waterProofReadings(
    nadirPages(
      {
        "ctx-depthtest": frame(LW, LH, [60, 105, 147]),
      },
      {
        "globe-red": {
          displacement: { available: false, reason: "ocean off" },
        },
      },
    ),
  );
  const ctxHs = readingOf(result, `${NADIR}:webgpu:ctx:run1:ocean-hs`);
  assert.equal(ctxHs.judged, false);
  assert.equal(ctxHs.hsCombined, 3.4416);
  assert.deepEqual(ctxHs.layerHashes, ["aa", "bb", "cc"]);
  const off = readingOf(result, `${NADIR}:webgpu:globe-red:run1:ocean-hs`);
  assert.equal(off.available, false);
  assert.equal(off.reason, "ocean off");
  const same = readingOf(result, nadirId("ocean-field-identical"));
  assert.equal(same.judged, false);
  assert.equal(same.identical, true);
  assert.equal(same.pages.includes("globe-red"), false);
  // A page whose field differs makes the reading say so, and no verdict moves.
  const differs = waterProofReadings(
    nadirPages(
      {},
      { "iso-lid": { displacement: displacementOf(26.3, ["zz"]) } },
    ),
  );
  assert.equal(
    readingOf(differs, nadirId("ocean-field-identical")).identical,
    false,
  );
  assert.equal(
    differs.verdicts.every((v) => v.pass === true),
    true,
  );
  // The depth-test page: a reading against the hidden frame, no verdict names it.
  const reading = readingOf(
    result,
    `${NADIR}:webgpu:ctx-depthtest:run1:vs-hidden`,
  );
  assert.equal(reading.judged, false);
  assert.equal(reading.against, "iso");
  assert.equal(reading.changedPx, LW * LH);
  assert.equal(
    result.verdicts.some((v) => v.id.includes("depthtest")),
    false,
  );
  // A page that did not run reads no field.
  const stopped = waterProofReadings(
    nadirPages({}, { ctx: { notRun: "the stage did not apply x" } }),
  );
  assert.equal(readingOf(stopped, `${NADIR}:webgpu:ctx:run1:ocean-hs`), null);
});

test("INERTNESS (MG): with the force-red control unreachable, the cell with no globe is judged and passes", async () => {
  const noGlobe = nadirPages({ "globe-red": frame(LW, LH, OCEAN) });
  for (const v of waterProofReadings(noGlobe).verdicts) {
    assertNotRun(v, /the globe is not drawn/);
  }
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      GLOBE_LAMP_MODULE,
      [
        [
          "} else if (!(result.fraction >= proof.controlMinFraction)) {",
          "} else if (false && !(result.fraction >= proof.controlMinFraction)) {",
        ],
      ],
    ],
  ]);
  const judged = mutated.waterProofReadings(noGlobe).verdicts;
  assert.equal(judged.length, 4);
  for (const v of judged) {
    assert.equal(v.pass, true, `the mutant judges ${v.id}`);
    assert.notEqual(v.notRun, true);
  }
});

test("INERTNESS: with the pair comparison made unreachable, a shown frame that differs from the hidden one passes", async () => {
  const differs = nadirPages({
    ctx: frame(LW, LH, [OCEAN[0] + 40, OCEAN[1], OCEAN[2]]),
  });
  assertFail(
    byId(waterProofReadings(differs), nadirId("globe-independence-classic")),
  );
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      GLOBE_LAMP_MODULE,
      [
        [
          "const pass = result.changedPx <= proof.maxChangedPx;",
          "const pass = true || result.changedPx <= proof.maxChangedPx;",
        ],
      ],
    ],
  ]);
  assert.equal(
    byId(
      mutated.waterProofReadings(differs),
      nadirId("globe-independence-classic"),
    ).pass,
    true,
  );
});

// ---------------------------------------------------------------------------
// altitude-agreement (E-FFT-column).
// ---------------------------------------------------------------------------

const COL = "E-FFT-column";
const CW = 900;
const CH = 700;
// The round-2 region: judged beside the whole frame.
const COL_ROI = WATER_PROOF_CELLS[COL].proof.readingRoi;
const grey = (g) => frame(CW, CH, [g, g, g]);

/** All eight column pages; `frames` overrides a page's frame by name. */
function columnPages(frames = {}, omit = []) {
  return Object.keys(WATER_PROOF_CELLS[COL].variants)
    .filter((name) => !omit.includes(name))
    .map((name) =>
      page(COL, name, { capture: shot(frames[name] ?? grey(90)) }),
    );
}
const colId = (group) => `${COL}:webgpu:run1:column-${group}`;

test("altitude-agreement: agreeing depth-test frames pass in both groups, provisional", () => {
  const result = waterProofReadings(columnPages());
  for (const group of ["log-depth", "no-log-depth"]) {
    const v = byId(result, colId(group));
    assertPass(v);
    assert.equal(v.provisional, true);
    assert.equal(v.rows.length, 2);
  }
});

test("altitude-agreement NEGATIVE CONTROL: a disagreement at 600 m is red in its group only", () => {
  const result = waterProofReadings(
    columnPages({ "h600-depthtest": grey(120) }),
  );
  const v = byId(result, colId("log-depth"));
  assertFail(v);
  assert.deepEqual(
    v.rows.map((row) => [row.altitudeMeters, row.agree]),
    [
      [40, true],
      [600, false],
    ],
  );
  assert.match(v.reason, /600 m/);
  assertPass(byId(result, colId("no-log-depth")));
});

test("altitude-agreement: the limit is a mean |delta| of 2 (2 agrees, 3 does not)", () => {
  assert.equal(WATER_PROOF_CELLS[COL].proof.maxMeanAbsDelta, 2);
  assertPass(
    byId(
      waterProofReadings(columnPages({ "h40-depthtest": grey(92) })),
      colId("log-depth"),
    ),
  );
  assertFail(
    byId(
      waterProofReadings(columnPages({ "h40-depthtest": grey(93) })),
      colId("log-depth"),
    ),
  );
});

test("altitude-agreement (C1): a disagreement OUTSIDE the round-2 region fails the verdict through the whole frame, which the region alone did not see; the region reads the same frames as agreeing", () => {
  assert.equal(WATER_PROOF_CELLS[COL].proof.roi, null);
  // Rows 0-139, the far part of the frame: no pixel of the old region (rows 400-679) lies there.
  const far = frame(CW, CH, [90, 90, 90], [[0, 0, CW, 140, [200, 200, 200]]]);
  const result = waterProofReadings(columnPages({ "h600-depthtest": far }));
  const v = byId(result, colId("log-depth"));
  assertFail(v);
  assert.deepEqual(
    v.rows.map((row) => [row.altitudeMeters, row.agree]),
    [
      [40, true],
      [600, false],
    ],
  );
  assert.ok(
    v.rows[1].meanAbsDelta > 20,
    `mean |delta| ${v.rows[1].meanAbsDelta}`,
  );
  assert.match(v.reason, /over the whole frame at 600 m/);
  assert.doesNotMatch(v.reason, /round-2 region/);
  // The round-2 region reads the same frames as agreeing: the verdict it gave.
  const reading = readingOf(result, `${colId("log-depth")}:region`);
  assert.equal(reading.judged, true);
  assert.deepEqual(reading.region, COL_ROI);
  assert.equal(reading.agree, true);
  assert.ok(reading.rows.every((row) => row.meanAbsDelta === 0));
  assert.ok(v.regionRows.every((row) => row.agree === true));
  // A disagreement inside the region fails too, through the region.
  const inside = frame(
    CW,
    CH,
    [90, 90, 90],
    [[COL_ROI.x0, COL_ROI.y0, COL_ROI.x1, COL_ROI.y1, [200, 200, 200]]],
  );
  const caught = waterProofReadings(columnPages({ "h600-depthtest": inside }));
  assertFail(byId(caught, colId("log-depth")));
  assert.match(
    byId(caught, colId("log-depth")).reason,
    /round-2 region at 600 m/,
  );
  assert.equal(readingOf(caught, `${colId("log-depth")}:region`).agree, false);
});

/** A grey frame with the round-2 region painted `g`. */
const regionFrame = (g, base = 90) =>
  frame(
    CW,
    CH,
    [base, base, base],
    [[COL_ROI.x0, COL_ROI.y0, COL_ROI.x1, COL_ROI.y1, [g, g, g]]],
  );

test("altitude-agreement (B1): a pair that agrees within 2 over the whole frame and reads over 2 inside the round-2 region FAILS, naming the region and its mean; main's 600 m shape", () => {
  // 90 -> 93 inside the region: the region reads 3 and the whole frame
  // 3 * (400 * 280) / (900 * 700) = 0.533, so the frame alone passes it.
  const pages = columnPages({ "h600-depthtest-nolog": regionFrame(93) });
  const result = waterProofReadings(pages);
  const v = byId(result, colId("no-log-depth"));
  assertFail(v);
  assert.equal(v.provisional, true);
  assert.deepEqual(
    v.rows.map((row) => [row.altitudeMeters, row.agree]),
    [
      [40, true],
      [600, true],
    ],
    "the whole frame reads the pair as agreeing",
  );
  assert.ok(
    v.rows[1].meanAbsDelta < 1,
    `mean |delta| ${v.rows[1].meanAbsDelta}`,
  );
  assert.deepEqual(
    v.regionRows.map((row) => [
      row.altitudeMeters,
      row.agree,
      row.meanAbsDelta,
    ]),
    [
      [40, true, 0],
      [600, false, 3],
    ],
  );
  assert.match(v.reason, /in the round-2 region at 600 m \(mean \|delta\| 3\)/);
  assert.doesNotMatch(v.reason, /whole frame/);
  assert.match(v.reason, /limit 2/);
  // Both domains are judged readings.
  const whole = readingOf(result, colId("no-log-depth"));
  assert.equal(whole.judged, true);
  assert.equal(whole.agree, true);
  const region = readingOf(result, `${colId("no-log-depth")}:region`);
  assert.equal(region.judged, true);
  assert.deepEqual(region.region, COL_ROI);
  assert.equal(region.agree, false);
  // The log-depth group does not read the page and agrees. The page's log-depth
  // twin reads the same region difference, and the twins are judged on the
  // region too: main's BEFORE shape for both groups.
  assertPass(byId(result, colId("log-depth")));
  const twin = byId(result, colId("log-twin"));
  assertFail(twin);
  assert.match(
    twin.reason,
    /in the round-2 region at depthtest-600 \(mean \|delta\| 3\)/,
  );
  assert.doesNotMatch(twin.reason, /whole frame/);
  // NEGATIVE CONTROL: a region difference at the limit (2) passes in both domains.
  const atLimit = waterProofReadings(
    columnPages({ "h600-depthtest-nolog": regionFrame(92) }),
  );
  assertPass(byId(atLimit, colId("no-log-depth")));
  assertPass(byId(atLimit, colId("log-twin")));
  // A pair that reads over 2 in both domains names both.
  const both = waterProofReadings(
    columnPages({
      "h600-depthtest-nolog": frame(CW, CH, [120, 120, 120]),
    }),
  );
  assert.match(
    byId(both, colId("no-log-depth")).reason,
    /over the whole frame at 600 m \(mean \|delta\| 30\) and in the round-2 region at 600 m \(mean \|delta\| 30\)/,
  );
});

test("altitude-agreement (B1): a pair whose round-2 region cannot be measured is NOT RUN unless the frame already reads over its limit", () => {
  // A frame the region does not lie in: the region is empty after clamping.
  const small = (g) => frame(64, 64, [g, g, g]);
  const pages = columnPages({
    "h40-default": small(90),
    "h40-depthtest": small(90),
    "h600-default": small(90),
    "h600-depthtest": small(90),
  });
  const v = byId(waterProofReadings(pages), colId("log-depth"));
  assertNotRun(v, /round-2 region: the region is empty/);
  // The frame reads over its limit: a red is a red, whatever the region says.
  const red = byId(
    waterProofReadings(
      columnPages({
        "h40-default": small(90),
        "h40-depthtest": small(150),
        "h600-default": small(90),
        "h600-depthtest": small(90),
      }),
    ),
    colId("log-depth"),
  );
  assertFail(red);
  assert.match(red.reason, /over the whole frame at 40 m/);
});

test("INERTNESS (MR): with the round-2 region's judgement unreachable, a pair that is over its limit only inside the region passes", async () => {
  const pages = columnPages({ "h600-depthtest-nolog": regionFrame(93) });
  assertFail(byId(waterProofReadings(pages), colId("no-log-depth")));
  const unreachable = await importMutatedWith(MODULE_PATH, [
    [
      COLUMN_MODULE,
      [
        [
          "  const hasRegion = regionRoi !== undefined && regionRoi !== null;",
          "  const hasRegion = false;",
        ],
      ],
    ],
  ]);
  assertPass(
    byId(unreachable.waterProofReadings(pages), colId("no-log-depth")),
  );
  // The region is read, and its verdict is dropped.
  const unfailed = await importMutatedWith(MODULE_PATH, [
    [
      COLUMN_MODULE,
      [["  if (over(region)) {", "  if (false && over(region)) {"]],
    ],
  ]);
  assertPass(byId(unfailed.waterProofReadings(pages), colId("no-log-depth")));
});

test("log-twin (C2): a page with the log depth off that differs from its log-depth twin by a mean above 2 fails, naming the pair; equal passes; both provisional", () => {
  const twinId = colId("log-twin");
  const equal = byId(waterProofReadings(columnPages()), twinId);
  assertPass(equal);
  assert.equal(equal.provisional, true);
  assert.deepEqual(
    equal.rows.map((row) => row.label),
    ["default-40", "depthtest-40", "default-600", "depthtest-600"],
  );
  // A mean |delta| of 5 on one pair.
  const differs = waterProofReadings(
    columnPages({ "h40-default-nolog": grey(95) }),
  );
  const v = byId(differs, twinId);
  assertFail(v);
  assert.equal(v.provisional, true);
  assert.match(v.reason, /default-40 \(mean \|delta\| 5\)/);
  assert.equal(v.rows.filter((row) => row.agree !== true).length, 1);
  // The limit is 2: exactly 2 agrees, 3 does not.
  assertPass(
    byId(
      waterProofReadings(columnPages({ "h600-depthtest-nolog": grey(92) })),
      twinId,
    ),
  );
  assertFail(
    byId(
      waterProofReadings(columnPages({ "h600-depthtest-nolog": grey(93) })),
      twinId,
    ),
  );
  // The log-depth group does not read the no-log page.
  assertPass(byId(differs, colId("log-depth")));
});

test("log-twin (C2): a defect both no-log pages share is seen against the log twin and not by the depth-test agreement", () => {
  const shared = waterProofReadings(
    columnPages({
      "h40-default-nolog": grey(120),
      "h40-depthtest-nolog": grey(120),
    }),
  );
  assertPass(byId(shared, colId("no-log-depth")));
  const v = byId(shared, colId("log-twin"));
  assertFail(v);
  assert.match(v.reason, /default-40.*depthtest-40/);
});

test("log-twin (C2): a missing or unread page is NOT RUN for the twin group naming it, and the other groups are judged apart", () => {
  const result = waterProofReadings(columnPages({}, ["h600-default-nolog"]));
  assertNotRun(byId(result, colId("log-twin")), /h600-default-nolog.*missing/);
  assertNotRun(
    byId(result, colId("no-log-depth")),
    /h600-default-nolog.*missing/,
  );
  assertPass(byId(result, colId("log-depth")));
});

test("INERTNESS (MC1): with the round-2 region restored in the judged pairs, a disagreement outside it passes", async () => {
  const far = frame(CW, CH, [90, 90, 90], [[0, 0, CW, 140, [200, 200, 200]]]);
  const pages = columnPages({ "h600-depthtest": far });
  assertFail(byId(waterProofReadings(pages), colId("log-depth")));
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      COLUMN_MODULE,
      [
        [
          "column-${entry.name}`, pairs, {\n      roi: proof.roi ?? null,",
          "column-${entry.name}`, pairs, {\n      roi: proof.readingRoi ?? null,",
        ],
      ],
    ],
  ]);
  assertPass(byId(mutated.waterProofReadings(pages), colId("log-depth")));
});

test("log-twin (B2): the twins are judged over the WHOLE frame: a no-log page equal to its log twin inside the round-2 region and more than 2 apart on a band outside it FAILS", () => {
  // Rows 139-267 (the band both depth-test pages shared on the D1 candidate's
  // frames) differ by 20: a mean of 20 * 129 * 900 / (900 * 700) = 3.69 over the
  // frame, and 0 inside the region (rows 400-679).
  const band = frame(
    CW,
    CH,
    [90, 90, 90],
    [[0, 139, CW, 268, [110, 110, 110]]],
  );
  const result = waterProofReadings(columnPages({ "h40-default-nolog": band }));
  const v = byId(result, colId("log-twin"));
  assertFail(v);
  assert.equal(v.provisional, true);
  assert.deepEqual(
    v.rows.map((row) => [row.label, row.agree]),
    [
      ["default-40", false],
      ["depthtest-40", true],
      ["default-600", true],
      ["depthtest-600", true],
    ],
  );
  assert.ok(
    v.rows[0].meanAbsDelta > 3 && v.rows[0].meanAbsDelta < 4,
    `mean |delta| ${v.rows[0].meanAbsDelta}`,
  );
  assert.match(v.reason, /default-40 \(mean \|delta\| 3\.\d+\)/);
  assert.match(v.reason, /whole frame/);
  assert.doesNotMatch(v.reason, /round-2 region/);
  // The twin pair's no-log page equals its depth-test partner inside the region:
  // that group's region reading is 0 at 40 m, so the frame is what sees the band.
  const region = readingOf(result, `${colId("no-log-depth")}:region`);
  assert.equal(region.rows[0].meanAbsDelta, 0);
  // The twins' own region reads the pair as equal: the whole frame fails it.
  const twinRegion = readingOf(result, `${colId("log-twin")}:region`);
  assert.equal(twinRegion.judged, true);
  assert.equal(twinRegion.rows[0].meanAbsDelta, 0);
  assert.ok(v.regionRows.every((row) => row.agree === true));
});

test("INERTNESS (RM9): with the twins judged over the round-2 region, the band outside it passes unseen", async () => {
  const band = frame(
    CW,
    CH,
    [90, 90, 90],
    [[0, 139, CW, 268, [110, 110, 110]]],
  );
  const pages = columnPages({ "h40-default-nolog": band });
  assertFail(byId(waterProofReadings(pages), colId("log-twin")));
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      COLUMN_MODULE,
      [
        [
          "column-${twin.name}`, twinPairs, {\n      roi: proof.roi ?? null,",
          "column-${twin.name}`, twinPairs, {\n      roi: proof.readingRoi ?? null,",
        ],
      ],
    ],
  ]);
  assertPass(byId(mutated.waterProofReadings(pages), colId("log-twin")));
});

/** The two no-log pages at 600 m with the round-2 region painted `g`: a defect both depth-test settings share, inside the region only. */
const sharedRegionPages = (g) =>
  columnPages({
    "h600-default-nolog": regionFrame(g),
    "h600-depthtest-nolog": regionFrame(g),
  });

test("log-twin (both domains): the twins are judged on the round-2 region too: a twin pair within 2 over the whole frame and over 2 inside the region FAILS, naming the region", () => {
  // 90 -> 93 inside the region on both no-log 600 m pages: each twin pair at
  // 600 m reads 3 in the region and 0.533 over the frame; the no-log group's
  // own pair is equal, so only the twin group can see it.
  const result = waterProofReadings(sharedRegionPages(93));
  assertPass(byId(result, colId("no-log-depth")));
  assertPass(byId(result, colId("log-depth")));
  const v = byId(result, colId("log-twin"));
  assertFail(v);
  assert.equal(v.provisional, true);
  assert.deepEqual(
    v.rows.map((row) => [row.label, row.agree]),
    [
      ["default-40", true],
      ["depthtest-40", true],
      ["default-600", true],
      ["depthtest-600", true],
    ],
    "the whole frame reads every twin pair as agreeing",
  );
  assert.ok(
    v.rows[3].meanAbsDelta < 1,
    `mean |delta| ${v.rows[3].meanAbsDelta}`,
  );
  assert.deepEqual(
    v.regionRows.map((row) => [row.label, row.agree, row.meanAbsDelta]),
    [
      ["default-40", true, 0],
      ["depthtest-40", true, 0],
      ["default-600", false, 3],
      ["depthtest-600", false, 3],
    ],
  );
  assert.match(
    v.reason,
    /log-depth twin in the round-2 region at default-600 \(mean \|delta\| 3\), depthtest-600 \(mean \|delta\| 3\) \(limit 2\)/,
  );
  assert.doesNotMatch(v.reason, /whole frame/);
  // Both domains are judged readings.
  const whole = readingOf(result, colId("log-twin"));
  assert.equal(whole.judged, true);
  assert.equal(whole.agree, true);
  const region = readingOf(result, `${colId("log-twin")}:region`);
  assert.equal(region.judged, true);
  assert.deepEqual(region.region, COL_ROI);
  assert.equal(region.agree, false);
  // NEGATIVE CONTROL: at the limit (2) in the region the twins pass.
  assertPass(
    byId(waterProofReadings(sharedRegionPages(92)), colId("log-twin")),
  );
});

test("log-twin (both domains): a twin pair whose round-2 region cannot be measured is NOT RUN naming the region unless the whole frame already reads over its limit", () => {
  // Frames the region does not lie in: the region is empty after clamping.
  const small = (g) => frame(64, 64, [g, g, g]);
  const allSmall = (overrides = {}) =>
    columnPages(
      Object.fromEntries(
        Object.keys(WATER_PROOF_CELLS[COL].variants).map((name) => [
          name,
          overrides[name] ?? small(90),
        ]),
      ),
    );
  assertNotRun(
    byId(waterProofReadings(allSmall()), colId("log-twin")),
    /round-2 region: the region is empty/,
  );
  // A twin pair over its limit on the whole frame: a red is a red.
  const red = byId(
    waterProofReadings(allSmall({ "h40-default-nolog": small(150) })),
    colId("log-twin"),
  );
  assertFail(red);
  assert.match(red.reason, /over the whole frame at default-40/);
});

test("INERTNESS (MT): with the twins' round-2 region unreachable, a twin pair over its limit only inside the region passes", async () => {
  const pages = sharedRegionPages(93);
  assertFail(byId(waterProofReadings(pages), colId("log-twin")));
  // The region is never handed to the twins.
  const unread = await importMutatedWith(MODULE_PATH, [
    [
      COLUMN_MODULE,
      [
        [
          "twinPairs, {\n      roi: proof.roi ?? null,\n      regionRoi: proof.readingRoi,",
          "twinPairs, {\n      roi: proof.roi ?? null,\n      regionRoi: null,",
        ],
      ],
    ],
  ]);
  const v = byId(unread.waterProofReadings(pages), colId("log-twin"));
  assertPass(v);
  assert.equal(v.regionRows, undefined);
  // The region is read, and its failure is not counted.
  const unfailed = await importMutatedWith(MODULE_PATH, [
    [
      COLUMN_MODULE,
      [["  if (over(region)) {", "  if (false && over(region)) {"]],
    ],
  ]);
  assertPass(byId(unfailed.waterProofReadings(pages), colId("log-twin")));
});

test("INERTNESS (MC2): with the log-twin group skipped, a no-log page that differs from its twin passes unseen", async () => {
  const pages = columnPages({ "h40-default-nolog": grey(95) });
  assertFail(byId(waterProofReadings(pages), colId("log-twin")));
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      COLUMN_MODULE,
      [["for (const twin of proof.twins ?? []) {", "for (const twin of []) {"]],
    ],
  ]);
  assert.equal(
    mutated
      .waterProofReadings(pages)
      .verdicts.some((v) => v.id === colId("log-twin")),
    false,
    "the mutant gives no twin verdict at all",
  );
});

/** The frame of a column page whose rows from 268 down are brighter, as the no-log 40 m frames were. */
const stepFrame = () =>
  frame(CW, CH, [40, 40, 40], [[0, 268, CW, CH, [100, 100, 100]]]);
const SPLITS = Object.freeze({
  available: true,
  splits: [0.1, 100, 1e5, 1e8, 1e10],
  seaPlane: {
    height: 0,
    crossings: [
      { split: 100, firstRowNearer: 139 },
      { split: 1e5, firstRowNearer: null },
    ],
  },
  groundPlane: {
    height: -20,
    crossings: [{ split: 100, firstRowNearer: 407 }],
  },
});
const bandsId = (pageName, plane) =>
  `${COL}:webgpu:${pageName}:run1:frustum-bands-${plane}`;

test("frustum bands (C3): a page record carrying frustumSplits gives per-band mean readings for each plane, judged false; nothing fails", () => {
  const pages = columnPages({ "h40-default-nolog": stepFrame() });
  pages.find((p) => p.page === "h40-default-nolog").frustumSplits = SPLITS;
  const result = waterProofReadings(pages);
  const sea = readingOf(result, bandsId("h40-default-nolog", "seaPlane"));
  assert.equal(sea.judged, false);
  assert.equal(sea.measured, true);
  assert.equal(sea.height, 0);
  assert.deepEqual(
    sea.bands.map((b) => [b.index, b.y0, b.y1, b.nearerThan]),
    [
      [0, 139, CH, 100],
      [1, 0, 139, 1e5],
    ],
  );
  // Rows 0-267 are grey 40, the rest 100: the far band is 40, the near band the mixture.
  assert.ok(Math.abs(sea.bands[1].meanLuma - 40) < 1e-6);
  const nearExpected = (129 * 40 + (CH - 268) * 100) / (CH - 139);
  assert.ok(Math.abs(sea.bands[0].meanLuma - nearExpected) < 1e-6);
  const ground = readingOf(result, bandsId("h40-default-nolog", "groundPlane"));
  assert.deepEqual(
    ground.bands.map((b) => [b.index, b.y0, b.y1]),
    [
      [0, 407, CH],
      [1, 0, 407],
    ],
  );
  // No verdict names a band, and every verdict is what it is without the record.
  assert.equal(
    result.verdicts.some((v) => v.id.includes("frustum")),
    false,
  );
  const without = waterProofReadings(
    columnPages({ "h40-default-nolog": stepFrame() }),
  );
  assert.deepEqual(
    result.verdicts.map((v) => [v.id, v.pass, v.notRun === true]),
    without.verdicts.map((v) => [v.id, v.pass, v.notRun === true]),
  );
});

test("frustum bands (C3): without a frustumSplits record there is no band reading and nothing fails; an unavailable one reads its reason; a cell that does not ask reads none", () => {
  const none = waterProofReadings(columnPages());
  assert.equal(
    none.readings.some((r) => r.id.includes("frustum-bands")),
    false,
  );
  for (const v of none.verdicts) {
    assertPass(v);
  }
  const unavailable = columnPages();
  unavailable[0].frustumSplits = {
    available: false,
    reason: "no viewer on this page",
  };
  const unread = waterProofReadings(unavailable);
  const reading = readingOf(
    unread,
    `${COL}:webgpu:${unavailable[0].page}:run1:frustum-bands`,
  );
  assert.equal(reading.judged, false);
  assert.equal(reading.measured, false);
  assert.equal(reading.reason, "no viewer on this page");
  for (const v of unread.verdicts) {
    assertPass(v);
  }
  // A cell without `frustumSplits: true` reads none, whatever a record carries.
  const quiet = columnPages();
  quiet[0].frustumSplits = SPLITS;
  const result = waterProofReadings(quiet, {
    cells: {
      ...WATER_PROOF_CELLS,
      [COL]: { ...WATER_PROOF_CELLS[COL], frustumSplits: false },
    },
  });
  assert.equal(
    result.readings.some((r) => r.id.includes("frustum-bands")),
    false,
  );
  // Crossings the reader cannot place (out of order) read measured false and fail nothing.
  const bad = columnPages();
  bad[0].frustumSplits = {
    ...SPLITS,
    seaPlane: {
      height: 0,
      crossings: [
        { split: 100, firstRowNearer: 40 },
        { split: 1e5, firstRowNearer: 90 },
      ],
    },
  };
  const badResult = waterProofReadings(bad);
  const badReading = readingOf(badResult, bandsId(bad[0].page, "seaPlane"));
  assert.equal(badReading.measured, false);
  for (const v of badResult.verdicts) {
    assertPass(v);
  }
});

test("altitude-agreement: a missing page is NOT RUN for its group only; a page that did not run too", () => {
  const result = waterProofReadings(columnPages({}, ["h40-depthtest-nolog"]));
  assertNotRun(
    byId(result, colId("no-log-depth")),
    /h40-depthtest-nolog.*missing/,
  );
  assertPass(byId(result, colId("log-depth")));
  const stopped = columnPages();
  stopped[0] = { ...stopped[0], notRun: "the stage did not apply x" };
  const second = waterProofReadings(stopped);
  assertNotRun(byId(second, colId("log-depth")), /did not run/);
  assertPass(byId(second, colId("no-log-depth")));
});

// ---------------------------------------------------------------------------
// rebase (E-FFT-rebase) and census (E-FFT-drive).
// ---------------------------------------------------------------------------

const RB = "E-FFT-rebase";
const REBASE_EAST = [0, 11998, 11999, 12000.5, 12001.5];
const REBASE_LABELS = ["O", "e11998", "e11999", "e12000.5", "e12001.5"];
/** The anchor east of the ocean at each pose: it rebases by 48 patches (12 km) at pose 3. */
const REBASE_ANCHOR = [0, 0, 0, 12000, 12000];

/** STATUS S12's `ocean` record for a pose; `round2` carries the per-cascade offsets the engine of this tree always has (a tree without them gives null). */
function oceanAt(index, { round2 }) {
  const e = REBASE_EAST[index];
  return {
    uvOffset: [(e - REBASE_ANCHOR[index]) / 250, 0],
    phaseOffset: [0, 0],
    cascadeUvOffsets: round2 ? [e / 42, 0, e / 7, 0] : null,
    cascadePhaseOffsets: null,
    patchLength: 250,
    cascadeLengthsRaw: [250, 42, 7],
    anchor: [e, 0, 0],
    a0: [REBASE_ANCHOR[index], 0, 0],
    a0East: [1, 0, 0],
    a0North: [0, 1, 0],
  };
}

const FOAM_OK = (hashes) => ({
  available: true,
  field: "foam",
  layers: hashes.length,
  layerHashes: hashes,
});

function rebasePage(
  pageName,
  {
    greys,
    round2 = true,
    foam = [FOAM_OK(["a", "b", "c"]), FOAM_OK(["a", "b", "c"])],
    census = null,
    extra = {},
  },
) {
  const steps = REBASE_LABELS.map((label, index) => ({
    label,
    offset: { east: REBASE_EAST[index], north: 0, up: 0 },
    placed: { ok: true },
    census: census ?? [censusRow(0), censusRow(1)],
    capture: shot(frame(200, 120, [greys[index], greys[index], greys[index]])),
    ocean: oceanAt(index, { round2 }),
    ...(label === "e11999" ? { readback: foam[0] } : {}),
    ...(label === "e12000.5" ? { readback: foam[1] } : {}),
  }));
  return page(RB, pageName, {
    kind: "camera-steps",
    cameraSteps: { mode: "poses", origin: {}, steps },
    ...extra,
  });
}
const SMOOTH = [100, 100, 102, 105, 107];
const JUMPING = [100, 100, 102, 132, 134];
const rbId = (pageName, name) => `${RB}:webgpu:${pageName}:run1:${name}`;

test("rebase: a smooth walk with continuous cascades and foam passes every verdict (provisional where the cell says)", () => {
  const result = waterProofReadings([rebasePage("default", { greys: SMOOTH })]);
  // The jump is a reading with its limit beside it, never a verdict (J1).
  assert.equal(
    result.verdicts.some((v) => v.id === rbId("default", "rebase-jump")),
    false,
  );
  const jump = readingOf(result, rbId("default", "rebase-jump"));
  assert.equal(jump.judged, false);
  assert.ok(jump.ratio <= 2 && jump.ratio > 0.5, `ratio ${jump.ratio}`);
  assert.equal(jump.maxRatio, 2);
  assert.equal(jump.aboveLimit, false);
  assert.equal(Object.hasOwn(jump, "pass"), false);
  const cascades = byId(result, rbId("default", "rebase-cascades"));
  assertPass(cascades);
  assert.equal(cascades.provisional, true);
  assert.ok(cascades.maxRebaseResidual < 1e-6, JSON.stringify(cascades));
  assert.equal(cascades.cascadesChecked, 3);
  assertPass(byId(result, rbId("default", "foam-continuous")));
  const census = byId(result, rbId("default", "ocean-every-frame"));
  assertPass(census);
  assert.equal(census.framesCensused, 10);
});

test("rebase (J1): a phase jump above the ratio limit is a reading with the limit beside it, no verdict red or green; the cascades, the foam and the census are judged as before", () => {
  const result = waterProofReadings([
    rebasePage("default", { greys: JUMPING }),
  ]);
  assert.equal(
    result.verdicts.some((v) => v.id === rbId("default", "rebase-jump")),
    false,
    "no verdict for the jump",
  );
  const jump = readingOf(result, rbId("default", "rebase-jump"));
  assert.equal(jump.judged, false);
  assert.equal(jump.measured, true);
  assert.ok(jump.ratio > 2, `ratio ${jump.ratio}`);
  assert.equal(jump.maxRatio, 2);
  assert.equal(jump.aboveLimit, true);
  for (const name of [
    "rebase-cascades",
    "foam-continuous",
    "ocean-every-frame",
  ]) {
    assertPass(byId(result, rbId("default", name)));
  }
});

test("INERTNESS (MJ): with the rebase jump pushed as a verdict again, the walk above the limit reads red", async () => {
  const pages = [rebasePage("default", { greys: JUMPING })];
  assert.equal(
    waterProofReadings(pages).verdicts.some(
      (v) => v.id === rbId("default", "rebase-jump"),
    ),
    false,
  );
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      REBASE_MODULE,
      [
        [
          "          ctx.readings.push({\n            id: jumpId,\n            judged: false,\n            ...kept,\n            aboveLimit: result.ratio > result.maxRatio,\n          });",
          "          ctx.verdicts.push({\n            id: jumpId,\n            pass: result.ratio <= result.maxRatio,\n          });",
        ],
      ],
    ],
  ]);
  assertFail(
    byId(mutated.waterProofReadings(pages), rbId("default", "rebase-jump")),
  );
});

test("rebase NEGATIVE CONTROL: a record without per-cascade offsets (a tree without the field) jumps 0.286 of a tile at the rebase through the scaled cascade-0 rule and reads red", () => {
  const v = byId(
    waterProofReadings([
      rebasePage("default", { greys: SMOOTH, round2: false }),
    ]),
    rbId("default", "rebase-cascades"),
  );
  assertFail(v);
  assert.ok(
    v.maxRebaseResidual > 0.28 && v.maxRebaseResidual < 0.29,
    `rebase residual ${v.maxRebaseResidual}`,
  );
  assert.ok(v.maxOtherResidual < 1e-6, `other pairs ${v.maxOtherResidual}`);
  assert.equal(v.maxResidual, 0.02);
  assert.match(v.reason, /jumps/);
});

test("rebase: a frozen frame (no change at all) leaves the jump unmeasured, as a reading with its reason; steps without ocean records are NOT RUN for the cascades", () => {
  const frozen = rebasePage("default", { greys: [100, 100, 100, 100, 100] });
  const frozenJump = readingOf(
    waterProofReadings([frozen]),
    rbId("default", "rebase-jump"),
  );
  assert.equal(frozenJump.judged, false);
  assert.equal(frozenJump.measured, false);
  assert.match(frozenJump.reason, /frozen frame/);
  const bare = rebasePage("default", { greys: SMOOTH });
  for (const step of bare.cameraSteps.steps) {
    delete step.ocean;
  }
  assertNotRun(
    byId(waterProofReadings([bare]), rbId("default", "rebase-cascades")),
    /carry ocean offsets/,
  );
});

test("rebase NEGATIVE CONTROL: a foam layer that resets at the rebase is red, even when only the last layer differs", () => {
  const reset = rebasePage("default", {
    greys: SMOOTH,
    foam: [FOAM_OK(["a", "b", "c"]), FOAM_OK(["a", "b", "z"])],
  });
  const v = byId(
    waterProofReadings([reset]),
    rbId("default", "foam-continuous"),
  );
  assertFail(v);
  assert.equal(v.provisional, true);
  assert.deepEqual(v.labels, ["e11999", "e12000.5"]);
});

test("rebase: a foam readback that is unavailable, or only one taken, is NOT RUN (a tree without foam history)", () => {
  const unavailable = rebasePage("default", {
    greys: SMOOTH,
    foam: [
      { available: false, reason: "tip-only: no foamHistory on this tree" },
      FOAM_OK(["a"]),
    ],
  });
  assertNotRun(
    byId(waterProofReadings([unavailable]), rbId("default", "foam-continuous")),
    /tip-only: no foamHistory/,
  );
  const single = rebasePage("default", { greys: SMOOTH });
  delete single.cameraSteps.steps[3].readback;
  assertNotRun(
    byId(waterProofReadings([single]), rbId("default", "foam-continuous")),
    /1 foam readbacks/,
  );
});

test("rebase: a frame without the ocean command is red in the census, per page; the other page is judged apart", () => {
  const dark = [censusRow(0), censusRow(1, { oceanFftActive: false })];
  const result = waterProofReadings([
    rebasePage("default", { greys: SMOOTH, census: dark }),
    rebasePage("cascades-alt", { greys: SMOOTH }),
  ]);
  const bad = byId(result, rbId("default", "ocean-every-frame"));
  assertFail(bad);
  assert.equal(bad.framesWithoutOcean.length > 0, true);
  assertPass(byId(result, rbId("cascades-alt", "ocean-every-frame")));
  assert.equal(
    readingOf(result, rbId("cascades-alt", "rebase-jump")).measured,
    true,
  );
});

test("rebase: a page that did not run is NOT RUN on every verdict", () => {
  const result = waterProofReadings([
    rebasePage("default", {
      greys: SMOOTH,
      extra: { notRun: "the stage did not apply waterOceanCascadeLengths" },
    }),
  ]);
  for (const name of [
    "ocean-every-frame",
    "rebase-cascades",
    "foam-continuous",
  ]) {
    assertNotRun(byId(result, rbId("default", name)), /did not run/);
  }
  const jump = readingOf(result, rbId("default", "rebase-jump"));
  assert.equal(jump.measured, false);
  assert.match(jump.reason, /did not run/);
});

test("rebase: a walk whose ocean anchor never moves, or moves at another pair, is NOT RUN for the cascades and the foam and leaves the jump unmeasured; the census is still judged", () => {
  const still = rebasePage("default", { greys: SMOOTH });
  for (const step of still.cameraSteps.steps) {
    step.ocean.a0 = [0, 0, 0];
    step.ocean.uvOffset = [step.offset.east / 250, 0];
  }
  const result = waterProofReadings([still]);
  for (const name of ["rebase-cascades", "foam-continuous"]) {
    assertNotRun(
      byId(result, rbId("default", name)),
      /not the rebase the cell names/,
    );
  }
  const stillJump = readingOf(result, rbId("default", "rebase-jump"));
  assert.equal(stillJump.measured, false);
  assert.match(stillJump.reason, /not the rebase the cell names/);
  assertPass(byId(result, rbId("default", "ocean-every-frame")));
  const early = rebasePage("default", { greys: SMOOTH });
  early.cameraSteps.steps[2].ocean.a0 = [12000, 0, 0];
  assertNotRun(
    byId(waterProofReadings([early]), rbId("default", "rebase-cascades")),
    /moved at steps \[2\]/,
  );
});

test("rebase: the anchor witness reads the pair exactly: moving at the named pair AND another, or a step without an anchor, is NOT RUN; INERTNESS: with the witness unreachable the still walk passes", async () => {
  // Moved at the named pair and again at the last: not "at step 3 alone".
  const twice = rebasePage("default", { greys: SMOOTH });
  twice.cameraSteps.steps[4].ocean.a0 = [24000, 0, 0];
  const twiceJump = readingOf(
    waterProofReadings([twice]),
    rbId("default", "rebase-jump"),
  );
  assert.equal(twiceJump.measured, false);
  assert.match(twiceJump.reason, /moved at steps \[3, 4\]/);
  // A missing anchor is never read as "did not move".
  const blind = rebasePage("default", { greys: SMOOTH });
  blind.cameraSteps.steps[1].ocean.a0 = null;
  assertNotRun(
    byId(waterProofReadings([blind]), rbId("default", "foam-continuous")),
    /carries no ocean anchor/,
  );
  // The real walk (anchor 0, 0, 0, 12000, 12000) passes; the still one is
  // judged and passes once the witness clause is unreachable.
  const still = rebasePage("default", { greys: SMOOTH });
  for (const step of still.cameraSteps.steps) {
    step.ocean.a0 = [0, 0, 0];
    step.ocean.uvOffset = [step.offset.east / 250, 0];
  }
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      REBASE_MODULE,
      [
        [
          "if (moved.length !== 1 || moved[0] !== rebaseStepIndex) {",
          "if (false && (moved.length !== 1 || moved[0] !== rebaseStepIndex)) {",
        ],
      ],
    ],
  ]);
  const inert = mutated.waterProofReadings([still]);
  assert.equal(
    byId(inert, rbId("default", "foam-continuous")).pass,
    true,
    "the mutant judges a walk that never rebased",
  );
  assert.equal(
    readingOf(inert, rbId("default", "rebase-jump")).measured,
    true,
    "the mutant reads the jump of a walk that never rebased",
  );
});

test("a variant page whose variant dial did not apply is NOT RUN on every verdict, naming the dial; a rig dial that did not apply is NOT RUN too", () => {
  const notApplied = {
    dials: {
      waterOceanCascadeLengths: {
        requested: [300, 50, 9],
        observed: undefined,
        applied: false,
        reason: "cascadeLengths is not a property here",
      },
    },
    notApplied: ["waterOceanCascadeLengths"],
  };
  const alt = rebasePage("cascades-alt", {
    greys: SMOOTH,
    extra: { stage: notApplied },
  });
  const result = waterProofReadings([alt]);
  const NAMES = ["ocean-every-frame", "rebase-cascades", "foam-continuous"];
  for (const name of NAMES) {
    assertNotRun(
      byId(result, rbId("cascades-alt", name)),
      /water and scene dials did not apply: waterOceanCascadeLengths \(cascadeLengths is not a property here\)/,
    );
  }
  const altJump = readingOf(result, rbId("cascades-alt", "rebase-jump"));
  assert.equal(altJump.measured, false);
  assert.match(altJump.reason, /water and scene dials did not apply/);
  // A dial the RIG sets (the tide, on main and TIP alike) that did not apply
  // is a stage that did not stage the cell's scene: NOT RUN as well, on every
  // verdict of the page.
  const rigDial = rebasePage("default", {
    greys: SMOOTH,
    extra: { stage: { dials: {}, notApplied: ["waterTideEnabled"] } },
  });
  const rigResult = waterProofReadings([rigDial]);
  for (const name of NAMES) {
    assertNotRun(
      byId(rigResult, rbId("default", name)),
      /did not apply: waterTideEnabled$/,
    );
  }
});

const DRIVE = "E-FFT-drive";
function drivePage(rows, extra = {}) {
  return page(DRIVE, "scene", {
    kind: "camera-steps",
    cameraSteps: {
      mode: "drive",
      origin: {},
      steps: [],
      drive: { frames: rows.length, east: 12500, north: 0, census: rows },
    },
    ...extra,
  });
}
const driveId = `${DRIVE}:webgpu:scene:run1:ocean-every-frame`;

test("census: an ocean command on every frame of the drive passes; a MAIN-shaped row (no flag, command listed) passes", () => {
  const rows = [0, 1, 2].map((i) => censusRow(i));
  const v = byId(waterProofReadings([drivePage(rows)]), driveId);
  assertPass(v);
  assert.equal(v.framesCensused, 3);
  const main = [0, 1, 2].map((i) =>
    censusRow(i, { oceanFftActive: null, oceanCommandListed: true }),
  );
  assertPass(byId(waterProofReadings([drivePage(main)]), driveId));
});

test("census NEGATIVE CONTROL: one frame without the ocean, or a MAIN row with no command, is red", () => {
  const rows = [
    censusRow(0),
    censusRow(1, { oceanFftActive: false }),
    censusRow(2),
  ];
  const v = byId(waterProofReadings([drivePage(rows)]), driveId);
  assertFail(v);
  assert.deepEqual(v.framesWithoutOcean, [1]);
  const main = [
    censusRow(0, { oceanFftActive: null, oceanCommandListed: true }),
    censusRow(1, { oceanFftActive: null, oceanCommandListed: false }),
  ];
  assertFail(byId(waterProofReadings([drivePage(main)]), driveId));
});

test("census: no censused frame and a page that did not run are NOT RUN", () => {
  assertNotRun(
    byId(waterProofReadings([drivePage([])]), driveId),
    /no frame was censused/,
  );
  assertNotRun(
    byId(
      waterProofReadings([
        drivePage([censusRow(0)], { notRun: "the stage did not apply x" }),
      ]),
      driveId,
    ),
    /did not run/,
  );
});

// ---------------------------------------------------------------------------
// hs-ratio (E-FFT-spectrum).
// ---------------------------------------------------------------------------

const SPEC = "E-FFT-spectrum";
const hsPage = (pageName, hs, extra = {}) =>
  page(SPEC, pageName, {
    displacement: { available: true, hs: { combined: hs } },
    ...extra,
  });
const HS_ID = `${SPEC}:webgpu:run1:hs-ratio`;

test("hs-ratio: Jonswap at the expected height in band and Phillips lower pass, provisional (the band is registered nowhere yet)", () => {
  const result = waterProofReadings([
    hsPage("jonswap", 3.4),
    hsPage("phillips", 2.5),
  ]);
  const v = byId(result, HS_ID);
  assertPass(v);
  assert.equal(v.provisional, true);
  assert.equal(WATER_PROOF_CELLS[SPEC].proof.provisional, true);
  assert.equal(v.inBand, true);
  assert.equal(v.modelsDiffer, true);
  assert.equal(readingOf(result, HS_ID).judged, true);
});

test("hs-ratio NEGATIVE CONTROL: identical wave heights from the two models are red", () => {
  const v = byId(
    waterProofReadings([hsPage("jonswap", 3.4), hsPage("phillips", 3.4)]),
    HS_ID,
  );
  assertFail(v);
  assert.equal(v.modelsDiffer, false);
  assert.match(v.reason, /relative difference/);
});

test("hs-ratio: a Jonswap height out of band is red", () => {
  const v = byId(
    waterProofReadings([hsPage("jonswap", 2.0), hsPage("phillips", 1.2)]),
    HS_ID,
  );
  assertFail(v);
  assert.equal(v.inBand, false);
  assert.match(v.reason, /outside/);
});

test("hs-ratio: a missing page, an unavailable readback and a page that did not run are NOT RUN", () => {
  assertNotRun(
    byId(waterProofReadings([hsPage("jonswap", 3.4)]), HS_ID),
    /phillips.*missing/,
  );
  assertNotRun(
    byId(
      waterProofReadings([
        hsPage("jonswap", 3.4),
        page(SPEC, "phillips", {
          displacement: { available: false, reason: "no ocean primitive" },
        }),
      ]),
      HS_ID,
    ),
    /no ocean primitive/,
  );
  assertNotRun(
    byId(
      waterProofReadings([
        hsPage("jonswap", 3.4),
        hsPage("phillips", 2.5, { notRun: "the stage did not apply x" }),
      ]),
      HS_ID,
    ),
    /did not run/,
  );
});

// ---------------------------------------------------------------------------
// dive-gate-path (E-DG-bluff-idle, E-DG-bluff-diving).
// ---------------------------------------------------------------------------

const BLUFF = "E-DG-bluff-idle";
const GEOID_N = -103.53;

/** The diveGate record `runDiveGateCellPage` writes (globe-dive-gate-steps.mjs:641-673). */
function divePage(
  pageName,
  {
    gates,
    expectedPath,
    window = true,
    baked = true,
    receipt = RECEIPT_OK,
    extra = {},
  },
) {
  return page(BLUFF, pageName, {
    kind: "dive-gate",
    diveGate: {
      step: {
        lateral: {
          steps: [
            {
              label: "sea",
              ...(window
                ? {
                    globeHeightWindow: { relativeTo: "geoid", min: -5, max: 5 },
                  }
                : {}),
            },
            { label: "bluff-a" },
          ],
        },
      },
      record: null,
      outcome: {
        readable: true,
        receipt: {
          lateral: [
            { label: "sea", gate: gates[0], globeHeight: GEOID_N + 0.1 },
            { label: "bluff-a", gate: gates[1], globeHeight: GEOID_N + 20 },
          ],
        },
      },
      expected: "refuse",
      expectedPath,
      frames: null,
    },
    stage: baked
      ? {
          syntheticTerrain: {
            bakedAt: { lon: 78, lat: 2, geoidMeters: GEOID_N },
          },
        }
      : { syntheticTerrain: null },
    geoidReceipt: receipt,
    ...extra,
  });
}
const pathId = (pageName) => `${BLUFF}:webgpu:${pageName}:run1:dive-gate-path`;

test("dive-gate-path: the registered allow/refuse path on both pages passes; the receipts pass", () => {
  const result = waterProofReadings([
    divePage("dive", {
      gates: ["allow", "refuse"],
      expectedPath: ["allow", "refuse"],
    }),
    divePage("control", {
      gates: ["refuse", "refuse"],
      expectedPath: ["refuse", "refuse"],
    }),
  ]);
  const v = byId(result, pathId("dive"));
  assertPass(v);
  assert.deepEqual(v.observed, ["allow", "refuse"]);
  assertPass(byId(result, pathId("control")));
  assertPass(byId(result, `${BLUFF}:webgpu:dive:run1:geoid-receipt`));
  assertPass(byId(result, `${BLUFF}:webgpu:control:run1:geoid-receipt`));
});

test("dive-gate-path NEGATIVE CONTROL: a refused bluff read as allow is red", () => {
  const result = waterProofReadings([
    divePage("dive", {
      gates: ["allow", "allow"],
      expectedPath: ["allow", "refuse"],
    }),
    divePage("control", {
      gates: ["refuse", "refuse"],
      expectedPath: ["refuse", "refuse"],
    }),
  ]);
  const v = byId(result, pathId("dive"));
  assertFail(v);
  assert.deepEqual(v.observed, ["allow", "allow"]);
  assert.equal(v.steps[1].pass, false);
  assertPass(byId(result, pathId("control")));
});

test("dive-gate-path: the geoid window reads the baked N from the stage; with no baked N the step is NOT RUN", () => {
  const baked = byId(
    waterProofReadings([
      divePage("dive", {
        gates: ["allow", "refuse"],
        expectedPath: ["allow", "refuse"],
      }),
    ]),
    pathId("dive"),
  );
  assertPass(baked);
  const unbaked = byId(
    waterProofReadings([
      divePage("dive", {
        gates: ["allow", "refuse"],
        expectedPath: ["allow", "refuse"],
        baked: false,
      }),
    ]),
    pathId("dive"),
  );
  assertNotRun(unbaked, /geoid was not read/);
});

test("dive-gate-path: a page that did not run, and a failed receipt, are NOT RUN (the receipt on its own id)", () => {
  const stopped = waterProofReadings([
    divePage("dive", {
      gates: ["allow", "refuse"],
      expectedPath: ["allow", "refuse"],
      extra: { notRun: "the stage did not apply terrain" },
    }),
  ]);
  assertNotRun(byId(stopped, pathId("dive")), /did not run/);
  const off = waterProofReadings([
    divePage("dive", {
      gates: ["allow", "refuse"],
      expectedPath: ["allow", "refuse"],
      receipt: RECEIPT_OFF,
    }),
  ]);
  assertNotRun(byId(off, `${BLUFF}:webgpu:dive:run1:geoid-receipt`), /41\.3 m/);
});

test("dive-gate-path: a page with no registered path has no path verdict", () => {
  const result = waterProofReadings([
    divePage("dive", { gates: ["allow", "refuse"], expectedPath: null }),
  ]);
  assert.equal(
    result.verdicts.some((v) => v.id === pathId("dive")),
    false,
  );
});

// ---------------------------------------------------------------------------
// The frozen-clock pass window (E-FFT-ifft).
// ---------------------------------------------------------------------------

const IFFT = "E-FFT-ifft";
const OCEAN_PASS = LANDING_CELLS[IFFT].perfPass;
const frozenId = (pageName) =>
  `${IFFT}:webgpu:${pageName}:run1:frozen-clock-no-ocean-pass`;

/** The profiler's result shape (lib/metrics/gpu-pass-cost.mjs:65-116). */
const profile = (names) => ({
  enabled: true,
  frameAvgMs: 2,
  frameCount: 30,
  passes: Object.fromEntries(names.map((n) => [n, { avgMs: 0.3 }])),
});

function ifftPage(pageName, { hasSkip, frozenPasses, extra = {} }) {
  return page(IFFT, pageName, {
    perf: {
      clockStepSeconds: 1 / 60,
      passCost: profile([OCEAN_PASS, "Globe"]),
      frozenPassCost: profile(frozenPasses),
    },
    oceanSkip: { available: true, hasSkip },
    ...extra,
  });
}

test("frozen clock: on a tree with the skip, a frozen window listing no ocean pass passes", () => {
  const v = byId(
    waterProofReadings([
      ifftPage("stockham", { hasSkip: true, frozenPasses: ["Globe"] }),
    ]),
    frozenId("stockham"),
  );
  assertPass(v);
  assert.equal(v.passName, OCEAN_PASS);
});

test("frozen clock NEGATIVE CONTROL: an ocean pass in the frozen window on a skip tree is red", () => {
  const v = byId(
    waterProofReadings([
      ifftPage("stockham", {
        hasSkip: true,
        frozenPasses: [OCEAN_PASS, "Globe"],
      }),
    ]),
    frozenId("stockham"),
  );
  assertFail(v);
  assert.match(v.reason, /although this tree skips/);
});

test("frozen clock: a MAIN tree (no skip) is NOT RUN with the tip-only reason, even when it lists the pass", () => {
  const v = byId(
    waterProofReadings([
      ifftPage("pingpong", {
        hasSkip: false,
        frozenPasses: [OCEAN_PASS, "Globe"],
      }),
    ]),
    frozenId("pingpong"),
  );
  assertNotRun(v, /^tip-only: this tree has no frozen-clock compute skip/);
});

test("frozen clock: a page with no performance window, or a cell with no frozen window, gets no such verdict", () => {
  const noPerf = ifftPage("stockham", {
    hasSkip: true,
    frozenPasses: ["Globe"],
  });
  delete noPerf.perf;
  const lid = page(LID, "plain", {
    perf: { clockStepSeconds: 0, frozenPassCost: profile(["Globe"]) },
    oceanSkip: { available: true, hasSkip: true },
  });
  const result = waterProofReadings([noPerf, lid]);
  assert.equal(
    result.verdicts.some((v) => v.id.endsWith("frozen-clock-no-ocean-pass")),
    false,
  );
});

// ---------------------------------------------------------------------------
// Robustness: the reader never throws on a record and ignores what is not its cell.
// ---------------------------------------------------------------------------

test("garbage in, no throw: non-array input, junk records and unknown or inherited cell names are ignored", () => {
  for (const input of [undefined, null, 5, "x", {}]) {
    assert.deepEqual(waterProofReadings(input), { verdicts: [], readings: [] });
  }
  const junk = [
    null,
    5,
    "x",
    {},
    { cell: "toString", page: "p" },
    { cell: "__proto__", page: "p" },
    { cell: "E-OWNMASK-id", page: "scene", renderer: "webgpu", run: 1 },
    { cell: LID },
  ];
  assert.deepEqual(waterProofReadings(junk), { verdicts: [], readings: [] });
  const broken = waterProofReadings([
    {
      cell: LID,
      page: "force-red",
      renderer: "webgpu",
      run: 1,
      notRun: null,
      capture: "not an object",
      fftCore: 3,
    },
  ]);
  assertNotRun(byId(broken, LID_ID));
});

test("a decoder that throws, or returns junk, is a NOT RUN (readImage is the only impure input)", () => {
  const pages = lidPages({ red: frame(LW, LH, SEA) });
  const throwing = waterProofReadings(pages, {
    readImage: () => {
      throw new Error("boom");
    },
  });
  assertNotRun(byId(throwing, LID_ID), /boom/);
  const junk = waterProofReadings(pages, { readImage: () => ({ width: 3 }) });
  assertNotRun(byId(junk, LID_ID), /not \{width, height, RGBA data\}/);
});

test("a cell outside the water proof table is left to the landing verdicts: no proof verdict, no reading", () => {
  const result = waterProofReadings([
    page("E-FFT-ifft", "stockham", { capture: shot(frame(8, 8, SEA)) }),
  ]);
  assert.deepEqual(result, { verdicts: [], readings: [] });
});

// ---------------------------------------------------------------------------
// INERTNESS MUTANTS.
// ---------------------------------------------------------------------------

test("INERTNESS: with the FFT-core availability guard unreachable, a record that says it is unavailable but carries a boundary row is judged and passes", async () => {
  const staleRow = lidPages({
    red: frame(LW, LH, SEA),
    core: { ...MAIN_CORE, boundaryRow: 100 },
  });
  assertNotRun(byId(waterProofReadings(staleRow), LID_ID), /^tip-only/);
  const mutated = await importMutated(MODULE_PATH, [
    ["if (fft.available !== true) {", "if (false && fft.available !== true) {"],
  ]);
  const v = byId(mutated.waterProofReadings(staleRow), LID_ID);
  assert.equal(v.pass, true, "the mutant judges a MAIN-shaped record");
  assert.notEqual(v.notRun, true);
  // The realistic MAIN record (boundary null) is stopped by the second guard only.
  const main = byId(
    mutated.waterProofReadings(
      lidPages({ red: frame(LW, LH, SEA), core: { ...MAIN_CORE } }),
    ),
    LID_ID,
  );
  assertNotRun(main, /no boundary row/);
});

test("INERTNESS: with the page-not-run guard unreachable, a page that did not run passes on its capture", async () => {
  const pages = lidPages({
    red: frame(LW, LH, SEA),
    redExtra: { notRun: "the stage did not apply globeFragmentDebug" },
  });
  assertNotRun(byId(waterProofReadings(pages), LID_ID), /did not run/);
  const mutated = await importMutated(MODULE_PATH, [
    [
      "if (notRun !== null && notRun !== undefined && notRun !== false) {",
      "if (false) {",
    ],
  ]);
  const v = byId(mutated.waterProofReadings(pages), LID_ID);
  assert.equal(v.pass, true, "the mutant reads a page that never ran");
  assert.notEqual(v.notRun, true);
});

test("INERTNESS: with the margin removed, a red row inside the margin is red", async () => {
  const pages = lidPages({ red: redUpTo(LID_FIRST_ROW - 1) });
  assertPass(byId(waterProofReadings(pages), LID_ID));
  const mutated = await importMutated(MODULE_PATH, [
    ["row < 0 ? -1 : row + CORE_ROW_MARGIN_PX)", "row < 0 ? -1 : row)"],
  ]);
  assert.equal(byId(mutated.waterProofReadings(pages), LID_ID).pass, false);
});

test("INERTNESS: with the geoid gate of the red verdict unreachable, a page whose sea was not at N is judged and passes", async () => {
  const clean = frame(LW, LH, SEA);
  const pages = geoidPages({
    geoidFrame: clean,
    ellipsoidFrame: clean,
    receipt: RECEIPT_OFF,
  });
  assertNotRun(
    byId(waterProofReadings(pages), `${GEO}:webgpu:geoid-red:run1:red`),
    /geoid receipt did not pass/,
  );
  const mutated = await importMutated(MODULE_PATH, [
    ["if (receipt.pass !== true) {", "if (false && receipt.pass !== true) {"],
  ]);
  const v = byId(
    mutated.waterProofReadings(pages),
    `${GEO}:webgpu:geoid-red:run1:red`,
  );
  assert.equal(v.pass, true, "the mutant judges a sea that was not at N");
});

test("INERTNESS: with the seabed threshold unreachable, a force-red frame equal to the plain one passes", async () => {
  const pages = seabedPages({ plain: plainSea(), red: plainSea() });
  assertFail(byId(waterProofReadings(pages), SB_ID));
  const mutated = await importMutated(MODULE_PATH, [
    [
      "const pass = fraction >= proof.minChangedFraction;",
      "const pass = true;",
    ],
  ]);
  assert.equal(byId(mutated.waterProofReadings(pages), SB_ID).pass, true);
});

test("INERTNESS: with the seabed tolerance made inclusive, a frame off by exactly the tolerance passes", async () => {
  const pages = seabedPages({
    plain: plainSea(),
    red: frame(LW, LH, [SEA[0] + 8, SEA[1] + 8, SEA[2] + 8]),
  });
  assertFail(byId(waterProofReadings(pages), SB_ID));
  const mutated = await importMutated(MODULE_PATH, [
    ["delta > proof.tolerance", "delta >= proof.tolerance"],
  ]);
  assert.equal(byId(mutated.waterProofReadings(pages), SB_ID).pass, true);
});

test("INERTNESS: with the foam comparison reading only the first layer, a reset of the last layer passes", async () => {
  const reset = rebasePage("default", {
    greys: SMOOTH,
    foam: [FOAM_OK(["a", "b", "c"]), FOAM_OK(["a", "b", "z"])],
  });
  assertFail(
    byId(waterProofReadings([reset]), rbId("default", "foam-continuous")),
  );
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      REBASE_MODULE,
      [
        [
          "a.layerHashes.every((hash, layer) => hash === b.layerHashes[layer])",
          "a.layerHashes[0] === b.layerHashes[0]",
        ],
      ],
    ],
  ]);
  assert.equal(
    byId(
      mutated.waterProofReadings([reset]),
      rbId("default", "foam-continuous"),
    ).pass,
    true,
  );
});

test("a page whose water dial did not apply is NOT RUN, never judged: the lamp pair of a dive that did not happen", async () => {
  const sized = (grey) => ({
    width: 1280,
    height: 720,
    data: new Uint8Array(1280 * 720 * 4).fill(grey),
  });
  // The lamp-on page's frames are brighter than the lamp-off page's by 20.
  const on = sized(80);
  const off = sized(60);
  const readImage = (file) => (file.includes("/lamp-off/") ? off : on);
  const stepsOf = (pageName) =>
    ["e0", "e2"].map((label, i) => ({
      label,
      offset: { east: 2 * i },
      capture: { path: `/unused/${pageName}/${label}.png` },
    }));
  const record = (pageName, notApplied) => ({
    cell: "E-DIVE-30",
    renderer: "webgpu",
    page: pageName,
    run: 1,
    notRun: null,
    stage: { dials: {}, notApplied },
    cameraSteps: { steps: stepsOf(pageName) },
  });
  const id = "E-DIVE-30:webgpu:run1:lamp-stable-30m";
  const unapplied = [
    record("scene", ["waterDiveDepthMeters", "waterSubmersibleLight"]),
    record("lamp-off", []),
  ];
  const ran = waterProofReadings(
    [record("scene", []), record("lamp-off", [])],
    { readImage },
  );
  assert.equal(byId(ran, id).pass, true);
  const skipped = byId(waterProofReadings(unapplied, { readImage }), id);
  assert.equal(skipped.pass, false);
  assert.equal(skipped.notRun, true);
  assert.match(skipped.reason, /waterDiveDepthMeters/);
  // The lamp-off page's own dial reads the same way.
  const offSkipped = byId(
    waterProofReadings(
      [record("scene", []), record("lamp-off", ["waterSubmersibleLight"])],
      { readImage },
    ),
    id,
  );
  assert.equal(offSkipped.notRun, true);
  assert.match(offSkipped.reason, /waterSubmersibleLight/);
  const mutated = await importMutated(MODULE_PATH, [
    ["if (unapplied.length > 0) {", "if (false && unapplied.length > 0) {"],
  ]);
  const inert = mutated.waterProofReadings(unapplied, { readImage });
  assert.equal(byId(inert, id).pass, true);
});

test("INERTNESS: with the baked N dropped, a geoid-relative window cannot be resolved and the step is NOT RUN", async () => {
  const pages = [
    divePage("dive", {
      gates: ["allow", "refuse"],
      expectedPath: ["allow", "refuse"],
    }),
  ];
  assertPass(byId(waterProofReadings(pages), pathId("dive")));
  const mutated = await importMutated(MODULE_PATH, [
    [
      "geoidMeters: record.stage?.syntheticTerrain?.bakedAt?.geoidMeters ?? null,",
      "geoidMeters: null,",
    ],
  ]);
  assert.equal(
    byId(mutated.waterProofReadings(pages), pathId("dive")).notRun,
    true,
  );
});

// ---------------------------------------------------------------------------
// relief-ocean-hidden (E-FFT-relief).
// ---------------------------------------------------------------------------

const RELIEF = "E-FFT-relief";
const RELIEF_PROOF = WATER_PROOF_CELLS[RELIEF].proof;
const reliefId = (name) => `${RELIEF}:webgpu:run1:${name}`;
/** The ocean drawn over the red globe; a faint ocean that leaves the red dominant. */
const OCEAN_ON_RED = [30, 70, 110];
const FAINT_ON_RED = [230, 20, 30];
const RELIEF_SETTINGS = RELIEF_PROOF.pairs.map((pair) => pair.name);
/** The cell's verdict ids in the order the kind writes them: the controls, then the land. */
const RELIEF_IDS = [
  ...RELIEF_SETTINGS.flatMap((name) => [
    `relief-globe-drawn-${name}`,
    `relief-ocean-drawn-${name}`,
  ]),
  ...RELIEF_SETTINGS.flatMap((name) => [
    `relief-agree-${name}`,
    `relief-red-${name}`,
  ]),
].map(reliefId);
const isLandVerdict = (v) => /:relief-(agree|red)-/.test(v.id);

/**
 * The 32 pages of the relief cell as a tree that keeps the ocean off the land
 * draws them: every page red but the seabed with the ocean on, which shows the
 * ocean. `frames` overrides a page's frame by name, `extra` its record.
 */
function reliefPages(frames = {}, extra = {}) {
  return Object.keys(WATER_PROOF_CELLS[RELIEF].variants).map((name) =>
    page(RELIEF, name, {
      capture: shot(
        frames[name] ??
          frame(LW, LH, name.endsWith("-sea") ? OCEAN_ON_RED : RED),
      ),
      ...(extra[name] ?? {}),
    }),
  );
}
/** A red land with the ocean drawn over rows y0..y1. */
const oceanOverLand = (y0, y1, rgb = OCEAN_ON_RED) =>
  frame(LW, LH, RED, [[0, y0, LW, y1, rgb]]);

test("relief: the cell's eight settings each pair a land page with the ocean on and off and a seabed page with the ocean on and off (cell table)", () => {
  assert.equal(RELIEF_PROOF.kind, "relief-ocean-hidden");
  assert.deepEqual(RELIEF_SETTINGS, [
    "h600-default",
    "h600-default-nolog",
    "h600-depthtest",
    "h600-depthtest-nolog",
    "h5000-default",
    "h5000-default-nolog",
    "h5000-depthtest",
    "h5000-depthtest-nolog",
  ]);
  const pages = [];
  for (const pair of RELIEF_PROOF.pairs) {
    assert.deepEqual(
      [pair.landPage, pair.landOffPage, pair.seaPage, pair.seaOffPage],
      ["land", "land-off", "sea", "sea-off"].map((s) => `${pair.name}-${s}`),
    );
    pages.push(pair.landPage, pair.landOffPage, pair.seaPage, pair.seaOffPage);
  }
  assert.deepEqual(pages, Object.keys(WATER_PROOF_CELLS[RELIEF].variants));
  assert.equal(RELIEF_PROOF.provisional, true);
  assert.equal(RELIEF_PROOF.maxChangedPx, 0);
  assert.equal(RELIEF_PROOF.red.maxFraction, 0);
});

test("relief (RL1): every land frame equal to its ocean-off frame, with both controls of every setting holding, passes all 32 verdicts, provisional", () => {
  const result = waterProofReadings(reliefPages());
  assert.deepEqual(
    result.verdicts.map((v) => v.id),
    RELIEF_IDS,
  );
  for (const v of result.verdicts) {
    assertPass(v);
    assert.equal(v.provisional, true, v.id);
  }
  const agree = byId(result, reliefId("relief-agree-h5000-depthtest-nolog"));
  assert.equal(agree.changedPx, 0);
  assert.equal(agree.altitudeMeters, 5000);
  assert.equal(agree.logDepth, false);
  assert.equal(agree.depthTestAgainstTerrain, true);
  const kept = byId(result, reliefId("relief-red-h600-default"));
  assert.equal(kept.lostRedPx, 0);
  assert.equal(kept.offRedPx, LW * LH);
  assert.equal(
    byId(result, reliefId("relief-globe-drawn-h600-default")).fraction,
    1,
  );
  assert.equal(
    byId(result, reliefId("relief-ocean-drawn-h600-default")).fraction,
    1,
  );
  assert.equal(
    readingOf(result, reliefId("relief-agree-h600-default")).judged,
    true,
  );
});

test("relief (RL2) NEGATIVE CONTROL: the ocean drawn over the land on one setting fails that setting's agree and red verdicts with the count; one pixel is enough; the other settings pass", () => {
  const result = waterProofReadings(
    reliefPages({ "h5000-default-nolog-land": oceanOverLand(0, 30) }),
  );
  const agree = byId(result, reliefId("relief-agree-h5000-default-nolog"));
  assertFail(agree);
  assert.equal(agree.changedPx, LW * 30);
  assert.match(
    agree.reason,
    /ocean pixels over the land at h5000-default-nolog/,
  );
  assert.match(
    agree.reason,
    /page "h5000-default-nolog-land" against page "h5000-default-nolog-land-off"/,
  );
  const red = byId(result, reliefId("relief-red-h5000-default-nolog"));
  assertFail(red);
  assert.equal(red.lostRedPx, LW * 30);
  assert.deepEqual(red.bbox, { x0: 0, y0: 0, x1: LW, y1: 30 });
  assert.match(red.reason, /the ocean is drawn over the land/);
  for (const v of result.verdicts) {
    if (!v.id.endsWith("-h5000-default-nolog") || !isLandVerdict(v)) {
      assertPass(v);
    }
  }
  const one = waterProofReadings(
    reliefPages({
      "h600-depthtest-land": frame(LW, LH, RED, [[7, 9, 8, 10, OCEAN_ON_RED]]),
    }),
  );
  assertFail(byId(one, reliefId("relief-agree-h600-depthtest")));
  assertFail(byId(one, reliefId("relief-red-h600-depthtest")));
});

test("relief (RL3): a faint ocean that leaves the land red-dominant fails agree and passes red; two levels is within the tolerance", () => {
  const faint = waterProofReadings(
    reliefPages({ "h600-default-land": oceanOverLand(50, 60, FAINT_ON_RED) }),
  );
  const agree = byId(faint, reliefId("relief-agree-h600-default"));
  assertFail(agree);
  assert.equal(agree.maxDelta, 30);
  assertPass(byId(faint, reliefId("relief-red-h600-default")));
  const near = waterProofReadings(
    reliefPages({ "h600-default-land": oceanOverLand(50, 60, [253, 2, 2]) }),
  );
  assertPass(byId(near, reliefId("relief-agree-h600-default")));
  assertPass(byId(near, reliefId("relief-red-h600-default")));
});

test("relief (RL4): a seabed control that shows no ocean makes that control and the land verdicts of ITS setting NOT RUN, even over a land the ocean covers; a setting whose own controls hold is judged, and an ocean over its land fails", () => {
  const result = waterProofReadings(
    reliefPages({
      "h5000-depthtest-sea": frame(LW, LH, RED),
      "h5000-depthtest-land": oceanOverLand(0, 20),
      "h600-default-land": oceanOverLand(0, 30),
    }),
  );
  assertNotRun(
    byId(result, reliefId("relief-ocean-drawn-h5000-depthtest")),
    /the ocean is not drawn at h5000-depthtest: .*0 of 57600 pixels/,
  );
  const stopped = [
    "relief-agree-h5000-depthtest",
    "relief-red-h5000-depthtest",
  ];
  for (const name of stopped) {
    const v = byId(result, reliefId(name));
    assertNotRun(
      v,
      /the controls of h5000-depthtest do not hold.*the ocean is not drawn at h5000-depthtest/,
    );
    assert.equal(v.provisional, true, v.id);
  }
  // The land's numbers stay as unjudged readings.
  const reading = readingOf(result, reliefId("relief-agree-h5000-depthtest"));
  assert.equal(reading.judged, false);
  assert.equal(reading.changedPx, LW * 20);
  // The setting whose controls hold is judged: the ocean over its land fails.
  assertFail(byId(result, reliefId("relief-agree-h600-default")));
  assertFail(byId(result, reliefId("relief-red-h600-default")));
  const judged = readingOf(result, reliefId("relief-agree-h600-default"));
  assert.equal(judged.judged, true);
  assert.equal(judged.changedPx, LW * 30);
  // Every other setting passes, and the other controls are judged on their own pages.
  for (const v of result.verdicts.filter(isLandVerdict)) {
    if (
      !stopped.map(reliefId).includes(v.id) &&
      !/relief-(agree|red)-h600-default$/.test(v.id)
    ) {
      assertPass(v);
    }
  }
  assertPass(byId(result, reliefId("relief-ocean-drawn-h600-default")));
  assertPass(byId(result, reliefId("relief-globe-drawn-h5000-depthtest")));
  // An ocean on less than the control's fraction is as good as none.
  const faint = waterProofReadings(
    reliefPages({
      "h600-depthtest-nolog-sea": oceanOverLand(0, 1),
    }),
  );
  assertNotRun(
    byId(faint, reliefId("relief-ocean-drawn-h600-depthtest-nolog")),
    /the ocean is not drawn/,
  );
  for (const v of faint.verdicts.filter(isLandVerdict)) {
    if (/-h600-depthtest-nolog$/.test(v.id)) {
      assertNotRun(v, /the controls of h600-depthtest-nolog do not hold/);
    } else {
      assertPass(v);
    }
  }
});

test("relief (RL5): a land page with the ocean off that shows no red globe makes that control and the land verdicts of its setting NOT RUN, 'the globe is not drawn'; the other settings pass", () => {
  const grey = frame(LW, LH, [90, 90, 90]);
  const result = waterProofReadings(
    reliefPages({ "h600-default-land-off": grey, "h600-default-land": grey }),
  );
  assertNotRun(
    byId(result, reliefId("relief-globe-drawn-h600-default")),
    /the globe is not drawn at h600-default/,
  );
  for (const v of result.verdicts.filter(isLandVerdict)) {
    if (/-h600-default$/.test(v.id)) {
      assertNotRun(v, /the globe is not drawn at h600-default/);
    } else {
      assertPass(v);
    }
  }
  assertPass(byId(result, reliefId("relief-globe-drawn-h5000-default")));
});

test("relief (RL6): a missing or unreadable land page stops its own setting only; so does a missing or unread control page; frames of different sizes are NOT RUN", () => {
  const noLand = waterProofReadings(
    reliefPages().filter((p) => p.page !== "h600-depthtest-land"),
  );
  for (const name of [
    "relief-agree-h600-depthtest",
    "relief-red-h600-depthtest",
  ]) {
    assertNotRun(
      byId(noLand, reliefId(name)),
      /page "h600-depthtest-land" is missing/,
    );
  }
  assertPass(byId(noLand, reliefId("relief-agree-h600-default")));
  const noSeaOff = waterProofReadings(
    reliefPages().filter((p) => p.page !== "h5000-default-sea-off"),
  );
  assertNotRun(
    byId(noSeaOff, reliefId("relief-ocean-drawn-h5000-default")),
    /the ocean control of h5000-default cannot be read: page "h5000-default-sea-off" is missing/,
  );
  for (const v of noSeaOff.verdicts.filter(isLandVerdict)) {
    if (/-h5000-default$/.test(v.id)) {
      assertNotRun(v, /page "h5000-default-sea-off" is missing/);
    } else {
      assertPass(v);
    }
  }
  const stopped = waterProofReadings(
    reliefPages(
      {},
      { "h600-default-land-off": { notRun: "the stage did not apply x" } },
    ),
  );
  for (const v of stopped.verdicts.filter(isLandVerdict)) {
    if (/-h600-default$/.test(v.id)) {
      assertNotRun(
        v,
        /the globe control of h600-default cannot be read: .*did not run/,
      );
    } else {
      assertPass(v);
    }
  }
  const sized = waterProofReadings(
    reliefPages({ "h600-default-land": frame(LW, LH + 10, RED) }),
  );
  assertNotRun(
    byId(sized, reliefId("relief-agree-h600-default")),
    /differ in size/,
  );
  assertNotRun(
    byId(sized, reliefId("relief-red-h600-default")),
    /differ in size/,
  );
});

test("INERTNESS (MRA): with the land frames' comparison unreachable, an ocean drawn over the land passes the agree verdict", async () => {
  const covered = reliefPages({ "h600-default-land": oceanOverLand(0, 30) });
  assertFail(
    byId(waterProofReadings(covered), reliefId("relief-agree-h600-default")),
  );
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      RELIEF_MODULE,
      [
        [
          "const pass = agree.changedPx <= proof.maxChangedPx;",
          "const pass = true || agree.changedPx <= proof.maxChangedPx;",
        ],
      ],
    ],
  ]);
  assert.equal(
    byId(
      mutated.waterProofReadings(covered),
      reliefId("relief-agree-h600-default"),
    ).pass,
    true,
  );
});

test("INERTNESS (MRR): with the red-kept comparison unreachable, an ocean drawn over the land passes the red verdict", async () => {
  const covered = reliefPages({ "h600-default-land": oceanOverLand(0, 30) });
  assertFail(
    byId(waterProofReadings(covered), reliefId("relief-red-h600-default")),
  );
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      RELIEF_MODULE,
      [
        [
          "const pass = lost.fraction <= red.maxFraction;",
          "const pass = true || lost.fraction <= red.maxFraction;",
        ],
      ],
    ],
  ]);
  assert.equal(
    byId(
      mutated.waterProofReadings(covered),
      reliefId("relief-red-h600-default"),
    ).pass,
    true,
  );
});

test("INERTNESS (MRC): with the controls' gate unreachable, a setting whose seabed control shows no ocean is judged and passes", async () => {
  const noOcean = reliefPages({ "h5000-depthtest-sea": frame(LW, LH, RED) });
  for (const v of waterProofReadings(noOcean).verdicts.filter(isLandVerdict)) {
    if (/-h5000-depthtest$/.test(v.id)) {
      assertNotRun(v, /the controls of h5000-depthtest do not hold/);
    } else {
      assertPass(v);
    }
  }
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      RELIEF_MODULE,
      [["refusals.length === 0", "true || refusals.length === 0"]],
    ],
  ]);
  const judged = mutated
    .waterProofReadings(noOcean)
    .verdicts.filter(isLandVerdict);
  assert.equal(judged.length, 16);
  for (const v of judged) {
    assert.equal(v.pass, true, `the mutant judges ${v.id}`);
    assert.notEqual(v.notRun, true);
  }
});

test("INERTNESS (MRS): with the controls' scope widened to the whole cell, an ocean over the land of a setting whose own controls hold reads NOT RUN instead of failing", async () => {
  const pages = reliefPages({
    "h5000-depthtest-sea": frame(LW, LH, RED),
    "h600-default-land": oceanOverLand(0, 30),
  });
  assertFail(
    byId(waterProofReadings(pages), reliefId("relief-agree-h600-default")),
  );
  const mutated = await importMutatedWith(MODULE_PATH, [
    [
      RELIEF_MODULE,
      [
        [
          "refusalsBySetting.get(pair.name) ?? []",
          "[...refusalsBySetting.values()].flat()",
        ],
      ],
    ],
  ]);
  const widened = mutated.waterProofReadings(pages);
  for (const name of ["relief-agree-h600-default", "relief-red-h600-default"]) {
    assertNotRun(
      byId(widened, reliefId(name)),
      /the ocean is not drawn at h5000-depthtest/,
    );
  }
});

// ---------------------------------------------------------------------------
// SWEEP: every verdict id of every proof cell, with one unapplied dial.
// ---------------------------------------------------------------------------

/** One run of every proof cell (and the E-FFT-ifft frozen window) on which every verdict is judged. */
function judgedRun() {
  const clean = frame(LW, LH, SEA);
  const bluff = (cell) =>
    ["dive", "control"].map((pageName) => ({
      ...divePage(pageName, {
        gates: pageName === "dive" ? ["allow", "refuse"] : ["refuse", "refuse"],
        expectedPath:
          pageName === "dive" ? ["allow", "refuse"] : ["refuse", "refuse"],
      }),
      cell,
    }));
  const receiptOnly = (cell) =>
    ["dive", "control"].map((pageName) =>
      page(cell, pageName, { kind: "dive-gate", geoidReceipt: RECEIPT_OK }),
    );
  return [
    ...lidPages({ red: clean }),
    ...geoidPages({ geoidFrame: clean, ellipsoidFrame: clean }),
    ...seabedPages({
      plain: plainSea(),
      red: frame(LW, LH, SEA, [[0, LID_FIRST_ROW, LW, LH, [200, 40, 40]]]),
    }),
    ...divePages({ lamp30: [20, 20, 20, 20, 20] }),
    ...nadirPages(),
    ...reliefPages(),
    ...columnPages(),
    rebasePage("default", { greys: SMOOTH }),
    rebasePage("cascades-alt", { greys: SMOOTH }),
    drivePage([0, 1, 2].map((i) => censusRow(i))),
    hsPage("jonswap", 3.4),
    hsPage("phillips", 2.5),
    ...bluff("E-DG-bluff-idle"),
    ...bluff("E-DG-bluff-diving"),
    ...receiptOnly("E-DG-geoid-sea"),
    ...receiptOnly("E-DG-upsampled-offline"),
    ifftPage("stockham", { hasSkip: true, frozenPasses: ["Globe"] }),
    ifftPage("pingpong", { hasSkip: true, frozenPasses: ["Globe"] }),
  ];
}

/** The pages a verdict reads: its own page, or the pages its cell's proof pairs. */
function pagesReadBy(verdictId) {
  const [cellId, , ...rest] = verdictId.split(":");
  const name = rest[rest.length - 1];
  if (rest.length === 3) {
    return [rest[0]];
  }
  const proof = WATER_PROOF_CELLS[cellId].proof;
  if (name === "lid-red") {
    return [proof.redPage];
  }
  if (name === "seabed-drawn") {
    return [proof.plainPage, proof.redPage];
  }
  if (name === "hs-ratio") {
    return [proof.jonswapPage, proof.phillipsPage];
  }
  if (name.startsWith("lamp-stable-")) {
    const pair = proof.pairs.find((p) => `lamp-stable-${p.name}` === name);
    return [pair.onPage, pair.offPage];
  }
  // The globe cell: every verdict also reads the force-red control.
  if (name === "globe-drawn") {
    return [proof.controlPage];
  }
  if (name === "globe-independence-red") {
    return [proof.redPage, proof.controlPage];
  }
  if (name.startsWith("globe-independence-")) {
    const pair = proof.pairs.find(
      (p) => `globe-independence-${p.name}` === name,
    );
    return [pair.shownPage, pair.hiddenPage, proof.controlPage];
  }
  // The relief cell: a control reads its own setting's pages; a land verdict
  // its own land pair and its own setting's control pages.
  if (name.startsWith("relief-")) {
    const pairOf = (kind) =>
      proof.pairs.find((p) => `relief-${kind}-${p.name}` === name);
    if (pairOf("globe-drawn")) {
      return [pairOf("globe-drawn").landOffPage];
    }
    if (pairOf("ocean-drawn")) {
      return [pairOf("ocean-drawn").seaPage, pairOf("ocean-drawn").seaOffPage];
    }
    const land = pairOf("agree") ?? pairOf("red");
    return [land.landPage, land.landOffPage, land.seaPage, land.seaOffPage];
  }
  const twin = (proof.twins ?? []).find((t) => `column-${t.name}` === name);
  if (twin !== undefined) {
    return twin.pairs.flatMap((pair) => [pair.logPage, pair.noLogPage]);
  }
  const group = proof.groups.find((g) => `column-${g.name}` === name);
  return group.pairs.flatMap((pair) => [pair.defaultPage, pair.depthTestPage]);
}

/** A copy of a page record whose stage read `dial` back not applied. */
function withUnappliedDial(record, dial, withReason) {
  const stage = record.stage ?? {};
  return {
    ...record,
    stage: {
      ...stage,
      dials: {
        ...(stage.dials ?? {}),
        [dial]: {
          requested: true,
          observed: undefined,
          applied: false,
          ...(withReason
            ? { reason: `${dial}-property is not a property here` }
            : {}),
        },
      },
      notApplied: [...(stage.notApplied ?? []), dial],
    },
  };
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("SWEEP: with one water or scene dial unapplied, no verdict of any proof cell that reads the page passes or fails; every other verdict is unchanged; INERTNESS: with the clause unreachable they are judged again", async (t) => {
  const decoded = new Map();
  const readImage = (file) => {
    if (!decoded.has(file)) {
      decoded.set(file, readPng(file));
    }
    return decoded.get(file);
  };
  const run = judgedRun();
  const control = waterProofReadings(run, { readImage });
  // The control: every verdict of the run is judged (a pass), none NOT RUN.
  const ids = control.verdicts.map((v) => v.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const v of control.verdicts) {
    assertPass(v);
  }
  const cellsJudged = new Set(ids.map((id) => id.split(":")[0]));
  for (const cellId of Object.keys(WATER_PROOF_CELLS)) {
    if (
      WATER_PROOF_CELLS[cellId].proof ||
      WATER_PROOF_CELLS[cellId].geoidReceipt
    ) {
      assert.ok(cellsJudged.has(cellId), `the sweep judges ${cellId}`);
    }
  }
  assert.ok(cellsJudged.has("E-FFT-ifft"));
  const before = new Map(control.verdicts.map((v) => [v.id, v]));
  const dials = [...LANDING_WATER_DIALS, ...WATER_SCENE_DIALS];
  let swept = 0;
  const sweptIds = new Set();
  // Every page in turn, one dial each (the dials taken in turn, with and
  // without the stage's own reason).
  for (const [index, record] of run.entries()) {
    const dial = dials[index % dials.length];
    const withReason = index % 2 === 0;
    const pages = run.map((other, i) =>
      i === index ? withUnappliedDial(other, dial, withReason) : other,
    );
    const result = waterProofReadings(pages, { readImage });
    assert.deepEqual(result.verdicts.map((v) => v.id).sort(), [...ids].sort());
    const named = withReason
      ? new RegExp(
          `${escapeRe(dial)} \\(${escapeRe(dial)}-property is not a property here\\)`,
        )
      : new RegExp(escapeRe(dial));
    for (const v of result.verdicts) {
      const [cellId] = v.id.split(":");
      if (cellId === record.cell && pagesReadBy(v.id).includes(record.page)) {
        assertNotRun(v, named);
        swept += 1;
        sweptIds.add(v.id);
      } else {
        assert.equal(v.pass, before.get(v.id).pass, v.id);
        assert.equal(v.notRun === true, false, v.id);
      }
    }
  }
  // Every verdict id of the run was read NOT RUN at least once.
  assert.deepEqual([...sweptIds].sort(), [...ids].sort());
  t.diagnostic(
    `${ids.length} verdict ids over ${run.length} pages; ${swept} NOT RUN readings`,
  );
  // Every dial on every page at once: nothing of any proof cell is judged.
  for (const dial of dials) {
    const result = waterProofReadings(
      run.map((record) => withUnappliedDial(record, dial, false)),
      { readImage },
    );
    for (const v of result.verdicts) {
      assertNotRun(v, new RegExp(`did not apply: ${escapeRe(dial)}`));
    }
  }
  const mutated = await importMutated(MODULE_PATH, [
    ["if (unapplied.length > 0) {", "if (false && unapplied.length > 0) {"],
  ]);
  const inert = mutated.waterProofReadings(
    run.map((record) => withUnappliedDial(record, "waterTideEnabled", true)),
    { readImage },
  );
  for (const v of inert.verdicts) {
    assert.equal(v.pass, true, `the mutant judges ${v.id}`);
  }
});
