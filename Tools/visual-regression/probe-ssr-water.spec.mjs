// probe-ssr-water.spec.mjs - the SSR water probe on the shared runtime, in Node.
// @purpose Pins probe-ssr-water.mjs without a browser: its four colour cells stage registered rigs that differ only in enableSSR and deferredLighting and its overlay cell is the SSR-on cell plus the G-buffer normal overlay, all with a valid lake + wall polygon list, the diffs and verdicts pass an engaged reflection and fail a missing one or a deferred-lighting divergence, the lake-gbuffer-normal verdict fails a lake that wears the ground's normal and passes one that writes its own (NOT RUN when the overlay is not shown), both bands no Edge capture has registered are marked provisional, an unbuilt scene, a page that ran on WebGL, a missing capture and an unarmed error gate refuse, and a failed served-build preflight refuses before any launch; with inertness mutants of the engagement floor and the unbuilt-scene refusal.
// @status ACTIVE
//
// Lane A salvage (Andustar) of the water-w5 rework: the w5 spec's descriptor,
// engagement and preflight cases re-derived for the rig-staged probe. The
// overlay cell, its verdict and the renderer refusal are water-kit round 3
// (Coldfells); the overlay metric's own cases are in ssr-gbuffer-overlay.spec.mjs.

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import { polygonScenePayload } from "./lib/polygon-primitive-scene.mjs";
import {
  PROBE_EXIT_CODES,
  ProbeRefusal,
  exitCodeForOutcome,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { verdictResultLabel } from "./lib/probe-refusal.mjs";
import { loadRigs, rigById, validateRig } from "./lib/rig-registry.mjs";
import {
  SSR_WATER_BANDS,
  SSR_WATER_CELLS,
  SSR_WATER_OVERLAY_REGIONS,
  SSR_WATER_PROVISIONAL_BAND,
  compareSsrImages,
  descriptor,
  readCenterPixel,
  refuseUnbuiltScene,
  ssrWaterVerdicts,
  stageSsrWaterCell,
  summarizeSsrWaterCells,
} from "./probe-ssr-water.mjs";

const PROBE_FILE = fileURLToPath(
  new URL("./probe-ssr-water.mjs", import.meta.url),
);

function makeImage(width, height, paint) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paint(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { width, height, channels: 4, data };
}

const LAKE = makeImage(20, 20, () => [13, 26, 51]);
// SSR on: the bottom quarter of the frame shows the wall's orange reflection.
const REFLECTED = makeImage(20, 20, (x, y) =>
  y >= 15 ? [200, 140, 20] : [13, 26, 51],
);

function makeCells(images, { armedDevices = 1 } = {}) {
  return SSR_WATER_CELLS.map(({ label, rig }) => ({
    run: 0,
    label,
    rig,
    capture: images[label] ? { path: label } : null,
    gate: {
      deviceLost: null,
      errorCount: 0,
      errors: [],
      armedDevices,
      pageErrors: [],
      pageErrorCount: 0,
    },
  }));
}

// Cell E's overlay frames, 20 x 20: the lake's rows 2-7 and the open ground's
// rows 12-17 are the regions the spec hands the summary (the probe's own
// regions are pixels of the rig's 1280x720 viewport). The G-buffer normal of
// open ground reads (128, 232, 55) in the banked overlay frames.
const GROUND_NORMAL = [128, 232, 55];
const SMALL_REGIONS = Object.freeze({
  surface: { x0: 2, y0: 2, x1: 18, y1: 8 },
  ground: { x0: 2, y0: 12, x1: 18, y1: 18 },
});
const overlayWith = (lakePaint) =>
  makeImage(20, 20, (x, y) =>
    y >= 2 && y < 8 ? lakePaint(x, y) : GROUND_NORMAL,
  );
// The lake writes a normal of its own, with a ripple (the patched build's shape).
const OVERLAY_WRITTEN = overlayWith((x) => [
  140 + (x % 3) * 3,
  249 + (x % 2),
  160 + (x % 4) * 2,
]);
// The lake wears the ground's normal, flat (main's shape: the lit lake writes none).
const OVERLAY_GROUND = overlayWith(() => GROUND_NORMAL);
// A normal of its own but flat: no ripple.
const OVERLAY_FLAT_OWN = overlayWith(() => [143, 249, 163]);
// The ground's colour with a ripple: varies, but does not differ from the ground.
const OVERLAY_RIPPLE_ON_GROUND = overlayWith((x) => [
  128 + (x % 3),
  232 + (x % 2),
  55 + (x % 4),
]);

const HEALTHY = {
  "a-ssr-off-def-off": LAKE,
  "b-ssr-on-def-off": REFLECTED,
  "c-ssr-on-def-on": REFLECTED,
  "d-ssr-off-def-on": LAKE,
  "e-ssr-on-gbuffer-normals": OVERLAY_WRITTEN,
};

function verdictsFor(images, verdictsFn = ssrWaterVerdicts, summarize) {
  const cells = makeCells(images);
  const summary = (summarize ?? summarizeSsrWaterCells)(
    cells,
    (label) => images[label],
    SSR_WATER_BANDS.mismatchChannelSum,
    SMALL_REGIONS,
  );
  return verdictsFn(cells, summary);
}

test("descriptor: shared-runtime contract and the five cells in order", () => {
  assert.equal(descriptor.name, "ssr-water");
  assert.equal(descriptor.outputSubdirectory, "ssr-water");
  assert.equal(descriptor.receiptEnvelope, "runtime");
  assert.ok(
    descriptor.servedArtifacts.includes("Apps/CesiumViewer/index.html"),
  );
  assert.deepEqual(
    SSR_WATER_CELLS.map((cell) => cell.label),
    [
      "a-ssr-off-def-off",
      "b-ssr-on-def-off",
      "c-ssr-on-def-on",
      "d-ssr-off-def-on",
      "e-ssr-on-gbuffer-normals",
    ],
  );
});

// The four colour cells: one rig each, differing only in the two dials.
const COLOUR_CELLS = SSR_WATER_CELLS.slice(0, 4);
const stripRig = (rig, dialKeys) => {
  const { id: _id, description: _description, ...rest } = rig;
  const dials = { ...rest.dials };
  for (const key of dialKeys) {
    delete dials[key];
  }
  return JSON.stringify({ ...rest, dials });
};

test("the four colour cell rigs are registered and valid, differ only in enableSSR and deferredLighting, and carry the lake + wall polygons", async () => {
  const rigs = await loadRigs();
  const want = {
    "a-ssr-off-def-off": [false, false],
    "b-ssr-on-def-off": [true, false],
    "c-ssr-on-def-on": [true, true],
    "d-ssr-off-def-on": [false, true],
  };
  let shared = null;
  for (const { label, rig: id } of COLOUR_CELLS) {
    const rig = rigById(rigs, id);
    assert.deepEqual(validateRig(rig), [], id);
    const payload = landingStagePayload(rig);
    assert.deepEqual(
      [payload.scene.enableSSR, payload.scene.deferredLighting],
      want[label],
      id,
    );
    assert.equal(payload.scene.ssrReflectionStrength, 1, id);
    assert.equal(payload.globe.globeEnableLighting, true, id);
    assert.equal(payload.scene.debugShowGBufferNormals, undefined, id);
    const polygons = polygonScenePayload(rig).polygons;
    assert.deepEqual(
      polygons.map((polygon) => polygon.id),
      ["lake", "wall"],
      id,
    );
    assert.ok(
      polygons[1].extrudedHeight > polygons[1].height,
      "the wall stands",
    );
    const stripped = stripRig(rig, ["enableSSR", "deferredLighting"]);
    shared ??= stripped;
    assert.equal(stripped, shared, `${id} differs only in the two dials`);
  }
});

test("the overlay cell's rig is cell B plus the G-buffer normal overlay and nothing else", async () => {
  const rigs = await loadRigs();
  const overlay = SSR_WATER_CELLS.find(
    (cell) => cell.label === "e-ssr-on-gbuffer-normals",
  );
  const rig = rigById(rigs, overlay.rig);
  const cellB = rigById(rigs, "ssr-water-lake-wall-ssr-on-deferred-off");
  assert.deepEqual(validateRig(rig), []);
  assert.deepEqual(rig.renderers, ["webgpu"]);
  const payload = landingStagePayload(rig);
  assert.equal(payload.scene.debugShowGBufferNormals, true);
  assert.equal(payload.scene.enableSSR, true);
  assert.equal(payload.scene.deferredLighting, false);
  assert.equal(
    stripRig(rig, ["debugShowGBufferNormals"]),
    stripRig({ ...cellB, declaredBy: rig.declaredBy }, []),
    "cell E equals cell B but for the overlay dial (and who declared it)",
  );
  assert.deepEqual(
    polygonScenePayload(rig).polygons.map((polygon) => polygon.id),
    ["lake", "wall"],
  );
});

test("an engaged reflection passes; no reflection, or a deferred-lighting divergence, fails (exit 1)", () => {
  const healthy = verdictsFor(HEALTHY);
  assert.equal(healthy.length, 4);
  assert.deepEqual(
    healthy.map((verdict) => verdict.id),
    [
      "device-and-page-errors",
      "ssr-engagement",
      "lake-gbuffer-normal",
      "deferred-lighting-gate-noop",
    ],
  );
  assert.ok(healthy.every((verdict) => verdict.pass === true));
  assert.equal(exitCodeForOutcome({ verdicts: healthy }), PROBE_EXIT_CODES.OK);

  const dark = verdictsFor({
    ...HEALTHY,
    "b-ssr-on-def-off": LAKE,
    "c-ssr-on-def-on": LAKE,
  });
  assert.equal(dark.find((v) => v.id === "ssr-engagement").pass, false);
  assert.equal(
    exitCodeForOutcome({ verdicts: dark }),
    PROBE_EXIT_CODES.FAILURE,
  );

  const diverged = verdictsFor({ ...HEALTHY, "c-ssr-on-def-on": LAKE });
  assert.equal(
    diverged.find((v) => v.id === "deferred-lighting-gate-noop").pass,
    false,
  );

  const diff = compareSsrImages(LAKE, REFLECTED);
  assert.equal(diff.mismatchPct, 25);
  assert.deepEqual(readCenterPixel(LAKE), { r: 13, g: 26, b: 51, a: 255 });
});

const lakeVerdict = (overlay, verdictsFn, summarize) =>
  verdictsFor(
    { ...HEALTHY, "e-ssr-on-gbuffer-normals": overlay },
    verdictsFn,
    summarize,
  ).find((verdict) => verdict.id === "lake-gbuffer-normal");

// O1: the property of the water batch is that the lit lake writes a G-buffer
// normal of its own, read on the overlay frame against the open ground.
function assertLakeNormalRule(verdictsFn, summarize) {
  // The patched build's shape: a colour of its own, rippling.
  const written = lakeVerdict(OVERLAY_WRITTEN, verdictsFn, summarize);
  assert.equal(written.pass, true, written.detail);
  assert.ok(written.measured.channelDistance >= 16, written.detail);
  assert.ok(written.measured.lakeVariation >= 0.02, written.detail);
  // Main's shape: the lake wears the ground's normal, flat: not written.
  const onGround = lakeVerdict(OVERLAY_GROUND, verdictsFn, summarize);
  assert.equal(onGround.pass, false, onGround.detail);
  assert.equal(onGround.measured.channelDistance, 0);
  assert.equal(onGround.measured.lakeVariation, 0);
  assert.notEqual(onGround.notRun, true, "a measured red, not a NOT RUN");
  // A normal of its own but with no ripple does not vary.
  const flatOwn = lakeVerdict(OVERLAY_FLAT_OWN, verdictsFn, summarize);
  assert.equal(flatOwn.pass, false, flatOwn.detail);
  assert.ok(flatOwn.measured.channelDistance >= 16);
  assert.equal(flatOwn.measured.lakeVariation, 0);
  // A ripple in the ground's own colour does not differ from the ground.
  const rippleOnGround = lakeVerdict(
    OVERLAY_RIPPLE_ON_GROUND,
    verdictsFn,
    summarize,
  );
  assert.equal(rippleOnGround.pass, false, rippleOnGround.detail);
  assert.ok(rippleOnGround.measured.lakeVariation >= 0.02);
  assert.ok(rippleOnGround.measured.channelDistance < 16);
}

test("O1: the lake-gbuffer-normal verdict passes a lake that writes its own rippling normal and fails main's shape (the ground's normal, flat), a flat normal and a ripple in the ground's colour", () => {
  assertLakeNormalRule(ssrWaterVerdicts);
  const main = verdictsFor({
    ...HEALTHY,
    "e-ssr-on-gbuffer-normals": OVERLAY_GROUND,
  });
  assert.equal(
    exitCodeForOutcome({ verdicts: main }),
    PROBE_EXIT_CODES.FAILURE,
    "main's shape fails the run",
  );
});

test("O1: a run whose overlay frame equals its colour frame reads NOT RUN, never a pass: the overlay was not shown", () => {
  const verdicts = verdictsFor({
    ...HEALTHY,
    "e-ssr-on-gbuffer-normals": HEALTHY["b-ssr-on-def-off"],
  });
  const lake = verdicts.find((verdict) => verdict.id === "lake-gbuffer-normal");
  assert.equal(lake.pass, false);
  assert.equal(lake.notRun, true);
  assert.equal(verdictResultLabel(lake), "NOT RUN");
  assert.match(lake.reason, /overlay was not shown/);
  assert.notEqual(exitCodeForOutcome({ verdicts }), PROBE_EXIT_CODES.OK);
});

test("O3: ssr-engagement and lake-gbuffer-normal carry provisional: true with the band's name, pass or fail; the registered verdicts do not; the engagement rule is unchanged", () => {
  const healthy = verdictsFor(HEALTHY);
  const failing = verdictsFor({
    ...HEALTHY,
    "b-ssr-on-def-off": LAKE,
    "c-ssr-on-def-on": LAKE,
    "e-ssr-on-gbuffer-normals": OVERLAY_GROUND,
  });
  for (const verdicts of [healthy, failing]) {
    for (const id of ["ssr-engagement", "lake-gbuffer-normal"]) {
      const verdict = verdicts.find((entry) => entry.id === id);
      assert.equal(verdict.provisional, true, id);
      assert.equal(verdict.provisionalBand, SSR_WATER_PROVISIONAL_BAND, id);
      assert.match(verdict.provisionalBand, /^provisional:/u);
    }
    for (const id of [
      "device-and-page-errors",
      "deferred-lighting-gate-noop",
    ]) {
      assert.equal(
        verdicts.find((entry) => entry.id === id).provisional,
        undefined,
        id,
      );
    }
  }
  // The engagement rule itself: A vs B at the 1 % floor, as before.
  const engagement = (verdicts) =>
    verdicts.find((entry) => entry.id === "ssr-engagement");
  assert.equal(engagement(healthy).pass, true);
  assert.equal(engagement(healthy).bound, SSR_WATER_BANDS.minEngagementDiffPct);
  assert.equal(engagement(failing).pass, false);
});

test("the overlay regions are boxes inside the rig's viewport that do not overlap", async () => {
  const rigs = await loadRigs();
  const { viewport } = rigById(
    rigs,
    "ssr-water-lake-wall-ssr-on-gbuffer-normals",
  );
  const { surface, ground } = SSR_WATER_OVERLAY_REGIONS;
  for (const box of [surface, ground]) {
    assert.ok(box.x0 >= 0 && box.y0 >= 0, JSON.stringify(box));
    assert.ok(box.x1 <= viewport.width && box.y1 <= viewport.height);
    assert.ok(box.x1 > box.x0 && box.y1 > box.y0);
  }
  assert.ok(
    surface.y1 <= ground.y0 || ground.y1 <= surface.y0,
    "the lake and ground regions are on different rows",
  );
});

// Main's per-pixel rule (probe-ssr-water.mjs at a46ed8feeb): d = |dR| + |dG| +
// |dB|, mismatched when d > 30. A single channel off by 11 is NOT a mismatch;
// a channel sum of 31 is.
function assertMainChannelSumRule(compare) {
  const base = makeImage(10, 10, () => [100, 100, 100]);
  const shifted = (dr, dg, db) =>
    makeImage(10, 10, () => [100 + dr, 100 + dg, 100 + db]);
  assert.equal(compare(base, shifted(11, 0, 0)).mismatchPct, 0);
  assert.equal(compare(base, shifted(10, 10, 10)).mismatchPct, 0);
  assert.equal(compare(base, shifted(10, 10, 11)).mismatchPct, 100);
  assert.equal(compare(base, shifted(20, 6, 6)).mismatchPct, 100);
  assert.equal(compare(base, shifted(10, 10, 11)).meanDelta, 31);
}

test("compareSsrImages keeps main's rule: a pixel is mismatched when |dR|+|dG|+|dB| > 30", () => {
  assertMainChannelSumRule(compareSsrImages);
});

test("inertness mutant: the channel-sum mismatch count made unreachable fails main's rule", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    ["    if (d > channelSum) {", "    if (false && d > channelSum) {"],
  ]);
  assert.throws(
    () => assertMainChannelSumRule(mutated.compareSsrImages),
    (error) => error instanceof assert.AssertionError,
  );
});

test("a missing capture and an unarmed error gate refuse (ProbeRefusal), they are never a measured red", () => {
  const missing = makeCells({ ...HEALTHY, "c-ssr-on-def-on": undefined });
  assert.throws(
    () => summarizeSsrWaterCells(missing, (label) => HEALTHY[label]),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "ssr-water-captures-missing" &&
      /c-ssr-on-def-on/.test(error.message),
  );
  const unarmed = makeCells(HEALTHY, { armedDevices: 0 });
  assert.throws(
    () =>
      ssrWaterVerdicts(
        unarmed,
        summarizeSsrWaterCells(
          unarmed,
          (label) => HEALTHY[label],
          SSR_WATER_BANDS.mismatchChannelSum,
          SMALL_REGIONS,
        ),
      ),
    (error) =>
      error instanceof ProbeRefusal && error.reason === "error-gate-unarmed",
  );
});

const RIG = Object.freeze({
  id: "ssr-water-lake-wall-ssr-on-deferred-off",
  polygons: [{ id: "lake" }, { id: "wall" }],
});

function assertUnbuiltRefuses(refuse) {
  assert.throws(
    () =>
      refuse(
        "b-ssr-on-def-off",
        RIG,
        {
          notApplied: ["enableSSR"],
          dials: { enableSSR: { reason: "enableSSR is not a property here" } },
        },
        { added: ["lake", "wall"] },
      ),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "rig-scene-not-built" &&
      error.details.notApplied.includes("enableSSR"),
  );
  assert.throws(
    () =>
      refuse(
        "b-ssr-on-def-off",
        RIG,
        { notApplied: [], dials: {} },
        { added: ["lake"] },
      ),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "rig-scene-not-built" &&
      error.details.absent.includes("wall"),
  );
}

test("a cell whose dials or polygons were not built refuses, naming what is missing", () => {
  assertUnbuiltRefuses(refuseUnbuiltScene);
  assert.doesNotThrow(() =>
    refuseUnbuiltScene(
      "a",
      RIG,
      { notApplied: [], dials: {} },
      { added: ["lake", "wall"] },
    ),
  );
});

test("runProbe refuses a failed served-build preflight without launching a browser", async () => {
  await withLaneTmp("ssr-water-refusal-", async (tmpDir) => {
    let launched = false;
    const code = await runProbe(descriptor, {
      argv: ["--output", tmpDir],
      repositoryRoot: tmpDir,
      preflight: async () => ({
        ok: false,
        mismatches: [
          { artifact: "Apps/CesiumViewer/index.html", reason: "stubbed" },
        ],
      }),
      launch: async () => {
        launched = true;
        throw new Error("must not launch a browser on a failed preflight");
      },
    });
    assert.equal(code, PROBE_EXIT_CODES.REFUSAL);
    assert.equal(launched, false);
  });
});

test("inertness mutant: the engagement floor made unreachable lets a missing reflection pass, so the no-reflection check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "pass: ssrEngagement.mismatchPct >= bands.minEngagementDiffPct,",
      "pass: true || ssrEngagement.mismatchPct >= bands.minEngagementDiffPct,",
    ],
  ]);
  const darkCheck = (verdictsFn) => {
    const dark = verdictsFor(
      { ...HEALTHY, "b-ssr-on-def-off": LAKE, "c-ssr-on-def-on": LAKE },
      verdictsFn,
      mutated.summarizeSsrWaterCells,
    );
    assert.equal(dark.find((v) => v.id === "ssr-engagement").pass, false);
  };
  darkCheck(ssrWaterVerdicts);
  assert.throws(
    () => darkCheck(mutated.ssrWaterVerdicts),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant: the unbuilt-scene refusal made unreachable no longer refuses, so the refusal check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "  if (notApplied.length > 0 || absent.length > 0) {",
      "  if (false && (notApplied.length > 0 || absent.length > 0)) {",
    ],
  ]);
  assert.throws(
    () => assertUnbuiltRefuses(mutated.refuseUnbuiltScene),
    (error) => error instanceof assert.AssertionError,
  );
});

test("a missing overlay capture refuses, naming cell E, like any missing capture", () => {
  const missing = makeCells({
    ...HEALTHY,
    "e-ssr-on-gbuffer-normals": undefined,
  });
  assert.throws(
    () =>
      summarizeSsrWaterCells(
        missing,
        (label) => HEALTHY[label],
        SSR_WATER_BANDS.mismatchChannelSum,
        SMALL_REGIONS,
      ),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "ssr-water-captures-missing" &&
      /e-ssr-on-gbuffer-normals/.test(error.message),
  );
});

// A page that ran on WebGL is not the scene the verdicts assume: the cell
// refuses (exit 3) naming both renderers and what the page can say about why.
const POLYGON_RIG = Object.freeze({
  id: "ssr-water-lake-wall-ssr-on-deferred-off",
  polygons: [{ id: "lake" }, { id: "wall" }],
});
const fakeStage = (staged) => async () => ({ staged });
const WEBGL_STAGED = Object.freeze({
  rendererType: "webgl",
  notApplied: [],
  dials: {},
  gpuAdapter: { available: false, reason: "webgl" },
  contextCreation: {
    requestedRenderer: "webgpu",
    resolvedRenderer: "webgl",
    selectionReason: "explicit",
    attempts: [
      {
        renderer: "webgpu",
        status: "failed",
        stage: "requestDevice",
        message: "device request failed",
      },
      { renderer: "webgl", status: "succeeded", stage: null, message: null },
    ],
    fallback: {
      fromRenderer: "webgpu",
      stage: "requestDevice",
      message: "device request failed",
    },
  },
});

async function stageWebglCell(stageFn = stageSsrWaterCell, calls = []) {
  const record = { armed: { armed: 0, found: 0, total: 0 } };
  await stageFn({
    page: {},
    rig: POLYGON_RIG,
    label: "b-ssr-on-def-off",
    record,
    pageErrors: () => ["Failed to create a WebGPU device"],
    stage: fakeStage(WEBGL_STAGED),
    stagePolygons: async () => {
      calls.push("polygons");
      return { added: ["lake", "wall"] };
    },
  });
  return record;
}

function assertWebglCellRefuses(stageFn) {
  return assert.rejects(
    () => stageWebglCell(stageFn),
    (error) =>
      error instanceof ProbeRefusal &&
      error.exitCode === PROBE_EXIT_CODES.REFUSAL &&
      error.reason === "renderer-mismatch" &&
      /asked for webgpu, the page ran on webgl/.test(error.message) &&
      /requestDevice: device request failed/.test(error.message) &&
      error.details.requested === "webgpu" &&
      error.details.observed === "webgl" &&
      error.details.contextCreation.fallback.stage === "requestDevice" &&
      error.details.armed.armed === 0 &&
      error.details.pageErrors[0] === "Failed to create a WebGPU device",
  );
}

test("F3: a cell whose page ran on WebGL refuses renderer-mismatch (exit 3) with the page's own account of the fallback, before any polygon is added", async () => {
  await assertWebglCellRefuses(stageSsrWaterCell);
  const calls = [];
  await assert.rejects(() => stageWebglCell(stageSsrWaterCell, calls));
  assert.deepEqual(calls, [], "no polygon was staged on the wrong renderer");
  // Negative control: the same cell on WebGPU stages its polygons.
  const record = { armed: { armed: 1, found: 1, total: 1 } };
  await stageSsrWaterCell({
    page: {},
    rig: POLYGON_RIG,
    label: "b-ssr-on-def-off",
    record,
    stage: fakeStage({ rendererType: "webgpu", notApplied: [], dials: {} }),
    stagePolygons: async () => ({ added: ["lake", "wall"] }),
  });
  assert.deepEqual(record.polygons.added, ["lake", "wall"]);
  assert.equal(record.stage.rendererType, "webgpu");
});

test("inertness mutant: the renderer check made unreachable lets a WebGL page through, so the renderer-mismatch check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "  refuseRendererMismatch({\n    label,",
      "  false && refuseRendererMismatch({\n    label,",
    ],
  ]);
  await assert.rejects(
    () => assertWebglCellRefuses(mutated.stageSsrWaterCell),
    (error) =>
      error instanceof assert.AssertionError || error?.code === "ERR_ASSERTION",
  );
});

test("inertness mutant: the lake verdict's pass forced true passes main's shape, so the O1 check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    ["      pass: decision.pass,", "      pass: true || decision.pass,"],
  ]);
  assertLakeNormalRule(ssrWaterVerdicts);
  assert.throws(
    () =>
      assertLakeNormalRule(
        mutated.ssrWaterVerdicts,
        mutated.summarizeSsrWaterCells,
      ),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant: the overlay-not-shown branch made unreachable no longer reads NOT RUN, so the NOT RUN check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "  if (gbufferOverlayVsB.changedPx === 0) {",
      "  if (false && gbufferOverlayVsB.changedPx === 0) {",
    ],
  ]);
  const notRunCheck = (verdictsFn, summarize) => {
    const lake = verdictsFor(
      { ...HEALTHY, "e-ssr-on-gbuffer-normals": HEALTHY["b-ssr-on-def-off"] },
      verdictsFn,
      summarize,
    ).find((verdict) => verdict.id === "lake-gbuffer-normal");
    assert.equal(lake.notRun, true);
  };
  notRunCheck(ssrWaterVerdicts);
  assert.throws(
    () => notRunCheck(mutated.ssrWaterVerdicts, mutated.summarizeSsrWaterCells),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant: the engagement verdict without its provisional mark goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      '    id: "ssr-engagement",\n    provisional: true,\n    provisionalBand: SSR_WATER_PROVISIONAL_BAND,\n',
      '    id: "ssr-engagement",\n',
    ],
  ]);
  const verdicts = verdictsFor(
    HEALTHY,
    mutated.ssrWaterVerdicts,
    mutated.summarizeSsrWaterCells,
  );
  assert.equal(
    verdicts.find((verdict) => verdict.id === "ssr-engagement").provisional,
    undefined,
    "the mutant drops the mark O3 requires",
  );
});

// The regions are pixels of the rig's 1280 x 720 viewport: a frame of another
// size refuses rather than measuring the wrong pixels.
function assertWrongSizedFrameRefuses(summarize) {
  assert.throws(
    () =>
      summarize(
        makeCells(HEALTHY),
        (label) => HEALTHY[label],
        SSR_WATER_BANDS.mismatchChannelSum,
        SSR_WATER_OVERLAY_REGIONS,
      ),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "ssr-water-overlay-region-outside-frame" &&
      error.exitCode === PROBE_EXIT_CODES.REFUSAL &&
      /20x20/.test(error.message) &&
      error.details.width === 20,
  );
}

test("a frame the overlay regions do not fit refuses ssr-water-overlay-region-outside-frame (exit 3), never a measurement of the wrong pixels", () => {
  assertWrongSizedFrameRefuses(summarizeSsrWaterCells);
});

test("inertness mutant: the region-outside-frame refusal made unreachable lets the range error through, so the refusal check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "    if (error instanceof RangeError) {",
      "    if (false && error instanceof RangeError) {",
    ],
  ]);
  assert.throws(
    () => assertWrongSizedFrameRefuses(mutated.summarizeSsrWaterCells),
    (error) => error instanceof assert.AssertionError,
  );
});
