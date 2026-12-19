// probe-ssr-water.spec.mjs - the SSR water probe on the shared runtime, in Node.
// @purpose Pins probe-ssr-water.mjs without a browser: its four colour cells stage registered rigs that differ only in enableSSR and deferredLighting and its overlay cell is the SSR-on cell plus the G-buffer normal overlay, all with a valid lake + wall polygon list, the diffs and verdicts pass an engaged reflection and fail a missing one or a deferred-lighting divergence, the lake-gbuffer-normal verdict fails a lake that wears the ground's normal and passes one that writes its own (NOT RUN when the overlay is not shown), both bands no Edge capture has registered are marked provisional, an unbuilt scene, a page that ran on WebGL, a missing capture and an unarmed error gate refuse, and a failed served-build preflight refuses before any launch; the HDR cell set (--cells hdr) stages cells F-H alone (cell C plus highDynamicRange, unifiedLinearHdr, aerialPerspective and cloudsEnabled false, G with SSR off, H with aerial perspective off) and the default run cells A-E as before, every HDR page carries the render-loop hold and every cloud-pinning cell's page the cloud probe harness (cells A-E the error gate alone), an HDR stage at a frame number other than 0 refuses frame-not-pinned, F-against-G and F-against-H liveness under main's channel-sum rule FAIL and keep identity against a base run NOT RUN, identity is read only on matching frame numbers, a base report that is not another run's HDR receipt refuses, and, on real files in lane temp, a base frame is compared only when shown to be the base run's (a banked report naming frames in the folder this run writes, a frame rewritten after its report, one gone and a record without a sha256 keep identity NOT RUN; a report banked with its frames beside it, and a base run in its own folder, read as before); with inertness mutants of the engagement floor, the unbuilt-scene refusal and the base frame reader.
// @status ACTIVE
//
// Lane A salvage (Andustar) of the water-w5 rework: the w5 spec's descriptor,
// engagement and preflight cases re-derived for the rig-staged probe. The
// overlay cell, its verdict and the renderer refusal are water-kit round 3
// (Coldfells); the overlay metric's own cases are in ssr-gbuffer-overlay.spec.mjs.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { readPng } from "../lib/png-decode.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import { errorGateInit } from "../lib/webgpu-error-gate.mjs";
import {
  FAKE_CESIUM_URL,
  createFakeViewer,
} from "./fixtures/landing-cell-stage-support.mjs";
import { installCloudProbeHarness } from "./lib/cloud-probe-harness.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  landingStagePayload,
  stageLandingCellInPage,
} from "./lib/landing-cell-stage.mjs";
import { RENDER_LOOP_HOLD_INIT_SOURCE } from "./lib/landing-init-scripts.mjs";
import { polygonScenePayload } from "./lib/polygon-primitive-scene.mjs";
import {
  PROBE_EXIT_CODES,
  ProbeRefusal,
  buildMarkdownSummary,
  exitCodeForOutcome,
  parseProbeArgs,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { ProbeUsageError } from "./lib/probe-runtime-args.mjs";
import { verdictResultLabel } from "./lib/probe-refusal.mjs";
import { loadRigs, rigById, validateRig } from "./lib/rig-registry.mjs";
import {
  SSR_WATER_HDR_BANDS,
  SSR_WATER_HDR_CELLS,
  readSsrHdrBase,
  refuseUnpinnedFrame,
  summarizeSsrHdrCells,
} from "./lib/ssr-water-hdr-cells.mjs";
import { S5_STATUS_EXIT_CODES } from "./lib/verdict-exit-gate.mjs";
import {
  SSR_WATER_BANDS,
  SSR_WATER_CELLS,
  SSR_WATER_OVERLAY_REGIONS,
  SSR_WATER_PROVISIONAL_BAND,
  compareSsrImages,
  descriptor,
  installSsrWaterInitScripts,
  readCenterPixel,
  refuseUnbuiltScene,
  runSsrWaterCell,
  ssrWaterCellSet,
  ssrWaterSummary,
  ssrWaterVerdicts,
  stageSsrWaterCell,
  summarizeSsrWaterCells,
} from "./probe-ssr-water.mjs";

const PROBE_FILE = fileURLToPath(
  new URL("./probe-ssr-water.mjs", import.meta.url),
);
const HDR_CELLS_FILE = fileURLToPath(
  new URL("./lib/ssr-water-hdr-cells.mjs", import.meta.url),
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

// The HDR cell set (--cells hdr): cells F-H, staged alone. F is cell C plus
// highDynamicRange, unifiedLinearHdr, aerialPerspective and cloudsEnabled
// false; G is F with SSR off and H is F with aerial perspective off.
const HDR_LABELS = Object.freeze([
  "f-ap-unified-hdr",
  "g-ap-unified-hdr-ssr-off",
  "h-ap-unified-hdr-ap-off",
]);
const HDR_CELLS = Object.freeze({
  "f-ap-unified-hdr": {
    rig: "ssr-water-lake-wall-ap-unified-hdr",
    enableSSR: true,
    aerialPerspective: true,
  },
  "g-ap-unified-hdr-ssr-off": {
    rig: "ssr-water-lake-wall-ap-unified-hdr-ssr-off",
    enableSSR: false,
    aerialPerspective: true,
  },
  "h-ap-unified-hdr-ap-off": {
    rig: "ssr-water-lake-wall-ap-unified-hdr-ap-off",
    enableSSR: true,
    aerialPerspective: false,
  },
});
const HDR_DIALS = Object.freeze([
  "highDynamicRange",
  "unifiedLinearHdr",
  "aerialPerspective",
  "cloudsEnabled",
]);
const parseSsrArgs = (argv) => parseProbeArgs(argv, descriptor.args);

test("cell sets: the default run stages cells A-E as before and --cells hdr stages cells F-H alone, each holding the render loop; an unknown set, or --base-report without the HDR set, is the caller's error", () => {
  assert.equal(ssrWaterCellSet(parseSsrArgs([])), SSR_WATER_CELLS);
  assert.equal(
    ssrWaterCellSet(parseSsrArgs(["--cells", "matrix"])),
    SSR_WATER_CELLS,
  );
  const hdr = ssrWaterCellSet(parseSsrArgs(["--cells", "hdr"]));
  assert.equal(hdr, SSR_WATER_HDR_CELLS);
  assert.deepEqual(
    hdr.map((cell) => cell.label),
    HDR_LABELS,
  );
  assert.deepEqual(
    hdr.map((cell) => cell.holdRenderLoop),
    [true, true, true],
  );
  assert.ok(SSR_WATER_CELLS.every((cell) => cell.holdRenderLoop === undefined));
  assert.equal(descriptor.workBudgetMs(parseSsrArgs([])), 5 * 90_000);
  assert.equal(
    descriptor.workBudgetMs(parseSsrArgs(["--cells", "hdr"])),
    3 * 90_000,
  );
  assert.throws(() => parseSsrArgs(["--cells", "all"]), ProbeUsageError);
  assert.throws(
    () => parseSsrArgs(["--base-report", "main/ssr-water-report.json"]),
    ProbeUsageError,
  );
  assert.equal(
    parseSsrArgs(["--cells", "hdr", "--base-report", "main/r.json"]).baseReport,
    "main/r.json",
  );
});

test("cells F-H are cell C plus highDynamicRange, unifiedLinearHdr, aerialPerspective and cloudsEnabled false, G with SSR off and H with aerial perspective off, and nothing else", async () => {
  const rigs = await loadRigs();
  const cellC = rigById(rigs, "ssr-water-lake-wall-ssr-on-deferred-on");
  for (const [label, want] of Object.entries(HDR_CELLS)) {
    const row = SSR_WATER_HDR_CELLS.find((cell) => cell.label === label);
    assert.equal(row?.rig, want.rig, label);
    const rig = rigById(rigs, want.rig);
    assert.deepEqual(validateRig(rig), [], want.rig);
    assert.deepEqual(rig.renderers, ["webgpu"], want.rig);
    const payload = landingStagePayload(rig);
    assert.equal(payload.scene.highDynamicRange, true, want.rig);
    assert.equal(payload.scene.unifiedLinearHdr, true, want.rig);
    assert.equal(
      payload.scene.aerialPerspective,
      want.aerialPerspective,
      want.rig,
    );
    assert.equal(payload.scene.enableSSR, want.enableSSR, want.rig);
    assert.equal(payload.scene.deferredLighting, true, want.rig);
    assert.equal(payload.scene.ssrReflectionStrength, 1, want.rig);
    // The clouds are pinned off: the stage drives the cloud harness and reads
    // the pin back.
    assert.equal(payload.cloudsEnabled, false, want.rig);
    assert.equal(payload.needsCloudHarness, true, want.rig);
    assert.deepEqual(
      polygonScenePayload(rig).polygons.map((polygon) => polygon.id),
      ["lake", "wall"],
      want.rig,
    );
    // Cell C's record but for those dials, enableSSR and who declared it.
    assert.equal(
      stripRig({ ...rig, declaredBy: cellC.declaredBy }, [
        ...HDR_DIALS,
        "enableSSR",
      ]),
      stripRig(cellC, ["enableSSR"]),
      want.rig + " is cell C plus the HDR dials",
    );
  }
});

// A stub browser for runSsrWaterCell: each context records its init scripts;
// the page answers the stage with `frameNumberAtStage` and stops the cell at
// the polygon stage (after the frame pin) with STUB_STOP.
const STUB_STOP = "stub: stopped at the polygon stage";

// Names a page's init script (the spec compares names: a function does not
// cross the test runner's process boundary in a failure report).
function scriptName(script) {
  if (script === errorGateInit) {
    return "error-gate";
  }
  if (script === installCloudProbeHarness) {
    return "cloud-harness";
  }
  if (script?.content === RENDER_LOOP_HOLD_INIT_SOURCE) {
    return "render-loop-hold";
  }
  return "other";
}
const HDR_PAGE_SCRIPTS = Object.freeze([
  "error-gate",
  "cloud-harness",
  "render-loop-hold",
]);
function makeCellBrowser({ frameNumberAtStage = 0 } = {}) {
  const contexts = [];
  const makePage = () => ({
    on() {},
    off() {},
    async goto() {},
    async waitForFunction() {},
    async evaluate(fn, arg) {
      if (fn === stageLandingCellInPage) {
        return {
          rigId: arg.rigId,
          rendererType: "webgpu",
          dials: {},
          notApplied: [],
          frameNumberAtStage,
          renderLoopHold: null,
        };
      }
      if (fn?.name === "pagePolygonScene") {
        throw new Error(STUB_STOP);
      }
      if (String(fn).includes("__armWebGPUDevice")) {
        return { armed: 1, found: 1, total: 1 };
      }
      throw new Error(`unstubbed evaluate: ${String(fn).slice(0, 80)}`);
    },
  });
  return {
    contexts,
    async newContext() {
      const context = {
        scripts: [],
        async addInitScript(script) {
          context.scripts.push(script);
        },
        async newPage() {
          return makePage();
        },
        async close() {},
      };
      contexts.push(context);
      return context;
    },
  };
}

async function runCellToStop(cellSpec, browserOptions) {
  const rigs = await loadRigs();
  const browser = makeCellBrowser(browserOptions);
  let error = null;
  try {
    await runSsrWaterCell({
      browser,
      origin: "http://localhost:8094",
      cellSpec,
      rig: rigById(rigs, cellSpec.rig),
      run: 0,
      outputDirectory: "unused",
      captures: [],
    });
  } catch (caught) {
    error = caught;
  }
  return {
    scripts: browser.contexts[0]?.scripts.map(scriptName) ?? null,
    error,
  };
}

test("a cell whose rig pins a cloud dial has the cloud probe harness installed on its page, every HDR cell's page holds the render loop, and cells A-E's pages carry the error gate alone, as before", async () => {
  const rigs = await loadRigs();
  for (const cellSpec of SSR_WATER_HDR_CELLS) {
    const payload = landingStagePayload(rigById(rigs, cellSpec.rig));
    assert.equal(payload.needsCloudHarness, true, cellSpec.label);
    const { scripts, error } = await runCellToStop(cellSpec);
    assert.equal(error?.message, STUB_STOP, cellSpec.label);
    assert.deepEqual(scripts, HDR_PAGE_SCRIPTS, cellSpec.label);
  }
  for (const cellSpec of SSR_WATER_CELLS) {
    const payload = landingStagePayload(rigById(rigs, cellSpec.rig));
    assert.equal(payload.needsCloudHarness, false, cellSpec.label);
    const { scripts, error } = await runCellToStop(cellSpec);
    assert.equal(error?.message, STUB_STOP, cellSpec.label);
    assert.deepEqual(scripts, ["error-gate"], cellSpec.label);
  }
});

test("an HDR cell whose stage finds a frame number other than 0 refuses frame-not-pinned (exit 3) before its polygons; at frame 0 it goes on, and cells A-E do not pin their frame", async () => {
  const [cellF] = SSR_WATER_HDR_CELLS;
  for (const frame of [1, 3, null]) {
    const { error } = await runCellToStop(cellF, { frameNumberAtStage: frame });
    assert.ok(
      error instanceof ProbeRefusal && error.reason === "frame-not-pinned",
      String(error),
    );
    assert.equal(error.exitCode, PROBE_EXIT_CODES.REFUSAL);
    assert.equal(error.details.frameNumberAtStage, frame);
  }
  const atZero = await runCellToStop(cellF, { frameNumberAtStage: 0 });
  assert.equal(atZero.error?.message, STUB_STOP);
  const cellC = SSR_WATER_CELLS[2];
  const unpinned = await runCellToStop(cellC, { frameNumberAtStage: 3 });
  assert.equal(unpinned.error?.message, STUB_STOP);
  assert.doesNotThrow(() =>
    refuseUnpinnedFrame("f", { frameNumberAtStage: 0 }),
  );
});

test("descriptor.cells stages cell F first and no cell of A-E with --cells hdr, cell A first without it, and refuses a base report in its own output directory before any page", async () => {
  await withLaneTmp("ssr-water-cells-", async (tmpDir) => {
    for (const [argv, firstScripts] of [
      [["--cells", "hdr"], HDR_PAGE_SCRIPTS],
      [[], ["error-gate"]],
    ]) {
      const browser = makeCellBrowser();
      await assert.rejects(
        descriptor.cells({
          browser,
          run: 0,
          options: parseSsrArgs(argv),
          origin: "http://localhost:8094",
          outputDirectory: tmpDir,
          captures: [],
        }),
        (error) => error.message === STUB_STOP,
      );
      assert.equal(browser.contexts.length, 1);
      assert.deepEqual(
        browser.contexts[0].scripts.map(scriptName),
        firstScripts,
      );
    }
    const browser = makeCellBrowser();
    await assert.rejects(
      descriptor.cells({
        browser,
        run: 0,
        options: parseSsrArgs([
          "--cells",
          "hdr",
          "--base-report",
          path.join(tmpDir, "ssr-water-report.json"),
        ]),
        origin: "http://localhost:8094",
        outputDirectory: tmpDir,
        captures: [],
      }),
      (error) =>
        error instanceof ProbeRefusal &&
        error.reason === "base-report-same-output",
    );
    assert.equal(browser.contexts.length, 0);
  });
});

// Runs the scripts a cell's context installs on this process's global (the
// page's window), then stages cell F's cloud pin on a fake viewer whose clouds
// start on. Only the pin: the fake viewer takes no camera, clock or scene
// dial, and the render-loop hold (a source string) is not run here.
async function stageCloudPinAfterInitScripts(installInitScripts) {
  const rigs = await loadRigs();
  const rig = rigById(rigs, "ssr-water-lake-wall-ap-unified-hdr");
  const scripts = [];
  await installInitScripts(
    {
      async addInitScript(script) {
        scripts.push(script);
      },
    },
    { rig, cellSpec: SSR_WATER_HDR_CELLS[0] },
  );
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const savedWindow = globalThis.window;
  globalThis.window = globalThis;
  try {
    for (const script of scripts) {
      if (typeof script === "function") {
        script();
      }
    }
    globalThis.viewer = createFakeViewer();
    let volumetricOn = true;
    globalThis.viewer.scene.globe.defaultCloudCollection = {
      volumetric: {},
      get enableVolumetric() {
        return volumetricOn;
      },
      set enableVolumetric(value) {
        volumetricOn = value === true;
      },
    };
    const payload = landingStagePayload(rig);
    return await stageLandingCellInPage({
      ...payload,
      moduleUrl: FAKE_CESIUM_URL,
      camera: null,
      clock: null,
      scene: {},
      globe: {},
    });
  } finally {
    delete globalThis.viewer;
    delete globalThis.__cloudProbe;
    delete globalThis.__webgpuGate;
    delete globalThis.__armWebGPUDevice;
    if (hadWindow) {
      globalThis.window = savedWindow;
    } else {
      delete globalThis.window;
    }
  }
}

const HDR_RIG = Object.freeze({
  id: "ssr-water-lake-wall-ap-unified-hdr",
  polygons: [{ id: "lake" }, { id: "wall" }],
});

test("the harness on cell F's page makes its cloudsEnabled pin apply and read back false; on a page without it the pin reads applied: false and the cell refuses", async () => {
  const staged = await stageCloudPinAfterInitScripts(
    installSsrWaterInitScripts,
  );
  const row = staged.dials.cloudsEnabled;
  assert.equal(row?.applied, true, JSON.stringify(row));
  assert.equal(row.observed, false);
  assert.ok(!staged.notApplied.includes("cloudsEnabled"));
  const bare = await stageCloudPinAfterInitScripts(async (context) => {
    await context.addInitScript(errorGateInit);
  });
  assert.equal(bare.dials.cloudsEnabled.applied, false);
  assert.throws(
    () =>
      refuseUnbuiltScene("f-ap-unified-hdr", HDR_RIG, bare, {
        added: ["lake", "wall"],
      }),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "rig-scene-not-built" &&
      error.details.notApplied.includes("cloudsEnabled"),
  );
});

// HDR frames, 20 x 20. F is the reflected frame under haze; G is F without the
// reflection (SSR off: rows 15-19 differ, 100 px); H is F without the haze
// (aerial perspective off: every pixel differs, 400 px).
const HAZED_REFLECTED = makeImage(20, 20, (x, y) =>
  y >= 15 ? [210, 152, 44] : [40, 52, 74],
);
const HAZED_LAKE = makeImage(20, 20, () => [40, 52, 74]);
const HDR_HEALTHY = Object.freeze({
  "f-ap-unified-hdr": HAZED_REFLECTED,
  "g-ap-unified-hdr-ssr-off": HAZED_LAKE,
  "h-ap-unified-hdr-ap-off": REFLECTED,
});
// F with a channel sum of `by` added to pixel (0, 0), or to every pixel.
const hazedPlus = (by, everyPixel = false) =>
  makeImage(20, 20, (x, y) => {
    const [r, g, b] = y >= 15 ? [210, 152, 44] : [40, 52, 74];
    return everyPixel || (x === 0 && y === 0) ? [r + by, g, b] : [r, g, b];
  });

function makeHdrCells(images, { frames = [460, 460, 460], prefix = "" } = {}) {
  return SSR_WATER_HDR_CELLS.map(({ label, rig }, index) => ({
    run: 0,
    label,
    rig,
    capture: images[label] ? { path: prefix + label } : null,
    frameNumberAtCapture: frames[index],
    gate: {
      deviceLost: null,
      errorCount: 0,
      errors: [],
      armedDevices: 1,
      pageErrors: [],
      pageErrorCount: 0,
    },
  }));
}

const LIVE_VERDICTS = Object.freeze([
  { id: "hdr-ssr-liveness", pass: true },
  { id: "hdr-ap-liveness", pass: true },
]);

// This run's verdicts through the probe's own path (gate, then the HDR
// verdicts); `base` is the other build's run: its frames, images, verdicts.
function hdrVerdicts(images, { frames, base = null } = {}) {
  const cells = makeHdrCells(images, { frames });
  const byPath = new Map(Object.entries(images));
  let baseRun = null;
  if (base !== null) {
    for (const [label, image] of Object.entries(base.images)) {
      byPath.set("base:" + label, image);
    }
    baseRun = {
      path: "main/ssr-water-report.json",
      cells: makeHdrCells(base.images, {
        frames: base.frames,
        prefix: "base:",
      }),
      verdicts: base.verdicts ?? LIVE_VERDICTS,
    };
  }
  // The base frames come from the same in-memory disk as this run's; the
  // frame reader's own checks are pinned on real files below.
  const summary = summarizeSsrHdrCells(cells, (file) => byPath.get(file), {
    base: baseRun,
    loadBaseFrame: (capture) => ({ image: byPath.get(capture.path) }),
  });
  return ssrWaterVerdicts(cells, summary);
}
const verdictById = (verdicts, id) =>
  verdicts.find((verdict) => verdict.id === id);

test("liveness is a verdict: F vs G (SSR) and F vs H (aerial perspective) must each move a pixel past main's channel-sum rule of 30; a reading of 0, or noise under the rule, FAILS the leg's precondition and the run (exit 1)", () => {
  assert.equal(SSR_WATER_HDR_BANDS.livenessChannelSum, 30);
  assert.equal(
    SSR_WATER_HDR_BANDS.livenessChannelSum,
    SSR_WATER_BANDS.mismatchChannelSum,
  );
  const healthy = hdrVerdicts(HDR_HEALTHY);
  assert.deepEqual(
    healthy.map((verdict) => [verdict.id, verdict.pass]),
    [
      ["device-and-page-errors", true],
      ["hdr-frames-pinned", true],
      ["hdr-ssr-liveness", true],
      ["hdr-ap-liveness", true],
    ],
  );
  assert.equal(verdictById(healthy, "hdr-ssr-liveness").measured, 100);
  assert.equal(verdictById(healthy, "hdr-ap-liveness").measured, 400);
  assert.equal(exitCodeForOutcome({ verdicts: healthy }), PROBE_EXIT_CODES.OK);
  for (const [control, id, other] of [
    ["g-ap-unified-hdr-ssr-off", "hdr-ssr-liveness", "hdr-ap-liveness"],
    ["h-ap-unified-hdr-ap-off", "hdr-ap-liveness", "hdr-ssr-liveness"],
  ]) {
    const dead = hdrVerdicts({ ...HDR_HEALTHY, [control]: HAZED_REFLECTED });
    assert.equal(verdictById(dead, id).pass, false, control);
    assert.equal(verdictById(dead, id).notRun, undefined, control);
    assert.equal(verdictById(dead, id).measured, 0, control);
    assert.match(verdictById(dead, id).detail, /precondition fails/, control);
    assert.equal(verdictById(dead, other).pass, true, control);
    assert.equal(
      exitCodeForOutcome({ verdicts: dead }),
      PROBE_EXIT_CODES.FAILURE,
      control,
    );
    // Noise under the rule on every pixel is not liveness; it is recorded.
    const noisy = hdrVerdicts({
      ...HDR_HEALTHY,
      [control]: hazedPlus(5, true),
    });
    assert.equal(verdictById(noisy, id).pass, false, control);
    assert.match(
      verdictById(noisy, id).detail,
      /400 px differ at all; largest channel sum 5\)/,
      control,
    );
    // A pixel exactly at the rule does not count; one past it does.
    const atRule = hdrVerdicts({ ...HDR_HEALTHY, [control]: hazedPlus(30) });
    assert.equal(verdictById(atRule, id).pass, false, control);
    const pastRule = hdrVerdicts({ ...HDR_HEALTHY, [control]: hazedPlus(31) });
    assert.equal(verdictById(pastRule, id).pass, true, control);
    assert.equal(verdictById(pastRule, id).measured, 1, control);
  }
});

test("identity against a base run is read only when both runs are live and on one set of frame numbers: then every pixel of F-H must equal the base's; otherwise hdr-identity is NOT RUN, never a pass", () => {
  const same = { images: HDR_HEALTHY, frames: [460, 460, 460] };
  const equal = verdictById(
    hdrVerdicts(HDR_HEALTHY, { base: same }),
    "hdr-identity",
  );
  assert.equal(equal.pass, true);
  assert.deepEqual(equal.measured, {
    "f-ap-unified-hdr": 0,
    "g-ap-unified-hdr-ssr-off": 0,
    "h-ap-unified-hdr-ap-off": 0,
  });
  // One level of one channel of one pixel of F differs: a measured FAIL.
  const drift = verdictById(
    hdrVerdicts(HDR_HEALTHY, {
      base: {
        ...same,
        images: { ...HDR_HEALTHY, "f-ap-unified-hdr": hazedPlus(1) },
      },
    }),
    "hdr-identity",
  );
  assert.equal(drift.pass, false);
  assert.equal(drift.notRun, undefined);
  assert.equal(drift.measured["f-ap-unified-hdr"], 1);
  for (const [why, verdicts, reason] of [
    [
      "SSR dead in this run",
      hdrVerdicts(
        { ...HDR_HEALTHY, "g-ap-unified-hdr-ssr-off": HAZED_REFLECTED },
        { base: same },
      ),
      /this run's SSR liveness reads 0/,
    ],
    [
      "aerial perspective dead in this run",
      hdrVerdicts(
        { ...HDR_HEALTHY, "h-ap-unified-hdr-ap-off": HAZED_REFLECTED },
        { base: same },
      ),
      /this run's aerial-perspective liveness reads 0/,
    ],
    [
      "the base run not live",
      hdrVerdicts(HDR_HEALTHY, {
        base: {
          ...same,
          verdicts: [
            { id: "hdr-ssr-liveness", pass: false },
            { id: "hdr-ap-liveness", pass: true },
          ],
        },
      }),
      /base run's liveness verdicts did not both pass/,
    ],
    [
      "the base run on other frames",
      hdrVerdicts(HDR_HEALTHY, { base: { ...same, frames: [461, 461, 461] } }),
      /base run captured frames/,
    ],
    [
      "this run's frames not pinned",
      hdrVerdicts(HDR_HEALTHY, { frames: [460, 461, 460], base: same }),
      /this run's frame numbers are not pinned/,
    ],
  ]) {
    const identity = verdictById(verdicts, "hdr-identity");
    assert.equal(identity.pass, false, why);
    assert.equal(identity.notRun, true, why);
    assert.match(identity.reason, reason, why);
  }
  // Without a base run there is no identity verdict; unpinned or unread frame
  // numbers fail their own verdict.
  assert.equal(
    verdictById(hdrVerdicts(HDR_HEALTHY), "hdr-identity"),
    undefined,
  );
  for (const frames of [
    [460, 461, 460],
    [null, null, null],
  ]) {
    assert.equal(
      verdictById(hdrVerdicts(HDR_HEALTHY, { frames }), "hdr-frames-pinned")
        .pass,
      false,
      JSON.stringify(frames),
    );
  }
  // A missing HDR capture refuses like any other.
  assert.throws(
    () =>
      summarizeSsrHdrCells(
        makeHdrCells({ ...HDR_HEALTHY, "g-ap-unified-hdr-ssr-off": undefined }),
        (label) => HDR_HEALTHY[label],
      ),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "ssr-water-captures-missing" &&
      /g-ap-unified-hdr-ssr-off/.test(error.message),
  );
});

test("a base report is read before any page: one in this run's output directory, one that cannot be read, and one that is not an ssr-water --cells hdr receipt refuse (exit 3)", () => {
  const good = JSON.stringify({
    probe: "ssr-water",
    cellSet: "hdr",
    cells: [],
    verdicts: [],
  });
  assert.equal(readSsrHdrBase({ baseReport: "" }), null);
  assert.deepEqual(
    readSsrHdrBase(
      { baseReport: "main/ssr-water-report.json" },
      "patched",
      () => good,
    ),
    { path: "main/ssr-water-report.json", cells: [], verdicts: [] },
  );
  const refusal = (reason) => (error) =>
    error instanceof ProbeRefusal &&
    error.reason === reason &&
    error.exitCode === PROBE_EXIT_CODES.REFUSAL;
  assert.throws(
    () =>
      readSsrHdrBase(
        { baseReport: "out/ssr-water-report.json" },
        "out",
        () => good,
      ),
    refusal("base-report-same-output"),
  );
  assert.throws(
    () =>
      readSsrHdrBase({ baseReport: "x.json" }, null, () => {
        throw new Error("ENOENT");
      }),
    refusal("base-report-unreadable"),
  );
  for (const report of [
    { probe: "ssr-water", cells: [], verdicts: [] },
    { probe: "water-cells", cellSet: "hdr", cells: [], verdicts: [] },
  ]) {
    assert.throws(
      () =>
        readSsrHdrBase({ baseReport: "x.json" }, null, () =>
          JSON.stringify(report),
        ),
      refusal("base-report-invalid"),
    );
  }
});

// Runs on real files in lane temp. A run writes its three HDR frames into an
// output folder under the probe's names and records each capture as
// captureElement does (the absolute path and the sha256 of the PNG bytes);
// its receipt holds those records.
function writeHdrRun(directory, images) {
  fs.mkdirSync(directory, { recursive: true });
  return makeHdrCells(images).map((cell) => {
    const image = images[cell.label];
    const bytes = encodeRgbaPng(image.data, image.width, image.height);
    const file = path.join(directory, `ssr-water-${cell.label}-run0.png`);
    fs.writeFileSync(file, bytes);
    return {
      ...cell,
      capture: {
        name: `ssr-water-${cell.label}-run0`,
        path: file,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        width: image.width,
        height: image.height,
      },
    };
  });
}

function writeHdrReceipt(file, cells) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      probe: "ssr-water",
      cellSet: "hdr",
      cells,
      verdicts: LIVE_VERDICTS,
    }),
  );
  return file;
}

// hdr-identity of this run against the receipt at `report`, read as the probe
// reads it: the report before any page (with this run's output folder), then
// the summary at the receipt, after this run wrote its frames. `early: false`
// takes the read at the receipt alone (the early refusal is pinned below).
function identityAgainst(
  hdr,
  report,
  cells,
  outputDirectory,
  { early = true } = {},
) {
  if (early) {
    hdr.readSsrHdrBase({ baseReport: report }, outputDirectory);
  }
  const summary = hdr.summarizeSsrHdrCells(cells, readPng, {
    base: hdr.readSsrHdrBase({ baseReport: report }),
  });
  return {
    identity: verdictById(ssrWaterVerdicts(cells, summary), "hdr-identity"),
    summary,
  };
}

const HDR_DRIFT = Object.freeze({
  ...HDR_HEALTHY,
  "f-ap-unified-hdr": hazedPlus(1),
});

// The stale bank: main's run writes into the default output folder and its
// receipt is banked alone. `staleBankFolders` lays it out; `staleBank` then
// lets the next run, on a build whose F differs by one level of one channel
// of one pixel, write its frames into that folder, and reads the banked
// receipt at the receipt alone.
function staleBankFolders(tmp) {
  const output = path.join(tmp, "Tools", "visual-regression", "output", "ssr");
  const baseCells = writeHdrRun(output, HDR_HEALTHY);
  const report = writeHdrReceipt(
    path.join(output, "ssr-water-report.json"),
    baseCells,
  );
  const bank = path.join(tmp, "bank", "ssr-water-main-report.json");
  fs.mkdirSync(path.dirname(bank), { recursive: true });
  fs.copyFileSync(report, bank);
  return { output, bank, baseCells };
}

function staleBank(hdr, tmp) {
  const { output, bank } = staleBankFolders(tmp);
  return identityAgainst(hdr, bank, writeHdrRun(output, HDR_DRIFT), output, {
    early: false,
  });
}

const fileSha = (file) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");

test("at the receipt, a banked base report whose frames this run overwrote is hdr-identity NOT RUN with the reason, never a PASS of each frame against itself", () =>
  withLaneTmp("ssr-water-stale-bank-", (tmp) => {
    const { identity, summary } = staleBank(
      { readSsrHdrBase, summarizeSsrHdrCells },
      tmp,
    );
    assert.equal(identity.pass, false);
    assert.equal(identity.notRun, true);
    for (const label of Object.keys(HDR_HEALTHY)) {
      assert.equal(summary.base.identity[label].measured, false, label);
      assert.match(
        summary.base.identity[label].reason,
        /no frame the base run wrote is on disk: .*bank.* is missing; .* lies in this run's output folder/,
        label,
      );
    }
    assert.equal(verdictResultLabel(identity), "NOT RUN");
    assert.equal(
      exitCodeForOutcome({ verdicts: [identity] }),
      PROBE_EXIT_CODES.FAILURE,
    );
  }));

test("inertness: with the base frame read from the recorded path, the stale bank reads hdr-identity PASS, every frame 0 px against itself (the defect the frame reader closes)", async () => {
  const mutated = await importMutated(HDR_CELLS_FILE, [
    [
      "readSsrHdrBaseFrame(capture, { report: base.path, runDirectories })",
      "({ image: loadImage(capture.path), file: capture.path })",
    ],
  ]);
  withLaneTmp("ssr-water-stale-bank-", (tmp) => {
    const { identity } = staleBank(mutated, tmp);
    assert.equal(identity.pass, true);
    assert.deepEqual(identity.measured, {
      "f-ap-unified-hdr": 0,
      "g-ap-unified-hdr-ssr-off": 0,
      "h-ap-unified-hdr-ap-off": 0,
    });
  });
});

test("a report banked with its frames beside it is a base as it stands, and a base run in its own folder reads as before: equal frames PASS, one level of one pixel FAILS, measured", () =>
  withLaneTmp("ssr-water-bank-", (tmp) => {
    const output = path.join(tmp, "output", "ssr");
    writeHdrReceipt(
      path.join(output, "ssr-water-report.json"),
      writeHdrRun(output, HDR_HEALTHY),
    );
    const bankFolder = path.join(tmp, "bank", "main");
    fs.cpSync(output, bankFolder, { recursive: true });
    const bank = path.join(bankFolder, "ssr-water-report.json");
    const inPlace = path.join(tmp, "main", "ssr-water-report.json");
    writeHdrReceipt(inPlace, writeHdrRun(path.dirname(inPlace), HDR_HEALTHY));
    const tipFolder = path.join(tmp, "tip");
    for (const [report, folder] of [
      [bank, output],
      [inPlace, tipFolder],
    ]) {
      for (const [images, differing] of [
        [HDR_DRIFT, 1],
        [HDR_HEALTHY, 0],
      ]) {
        const cells = writeHdrRun(folder, images);
        const { identity, summary } = identityAgainst(
          { readSsrHdrBase, summarizeSsrHdrCells },
          report,
          cells,
          folder,
        );
        const why = `${path.basename(path.dirname(report))}, ${differing}`;
        assert.equal(identity.notRun, undefined, why);
        assert.equal(identity.pass, differing === 0, why);
        assert.equal(identity.measured["f-ap-unified-hdr"], differing, why);
        assert.equal(identity.measured["g-ap-unified-hdr-ssr-off"], 0, why);
        assert.equal(
          summary.base.identity["f-ap-unified-hdr"].baseFrame,
          path.join(
            path.dirname(report),
            "ssr-water-f-ap-unified-hdr-run0.png",
          ),
          why,
        );
      }
    }
  }));

test("a base frame rewritten after its report, one gone from disk, and a record without a sha256 refuse before any page (base-frames-unusable, exit 3) and are hdr-identity NOT RUN with the reason at the receipt", () =>
  withLaneTmp("ssr-water-base-frame-", (tmp) => {
    const report = path.join(tmp, "main", "ssr-water-report.json");
    const baseCells = writeHdrRun(path.dirname(report), HDR_HEALTHY);
    const tipFolder = path.join(tmp, "tip");
    const read = () =>
      identityAgainst(
        { readSsrHdrBase, summarizeSsrHdrCells },
        report,
        writeHdrRun(tipFolder, HDR_HEALTHY),
        tipFolder,
        { early: false },
      ).identity;
    const unmeasured = (identity, pattern, why) => {
      assert.throws(
        () => readSsrHdrBase({ baseReport: report }, tipFolder),
        (error) =>
          error instanceof ProbeRefusal &&
          error.reason === "base-frames-unusable" &&
          error.exitCode === PROBE_EXIT_CODES.REFUSAL &&
          pattern.test(error.message),
        why,
      );
      assert.equal(identity.pass, false, why);
      assert.equal(identity.notRun, true, why);
      assert.match(identity.reason, pattern, why);
    };
    writeHdrReceipt(report, baseCells);
    // A later run in main's folder rewrote F with other bytes.
    writeHdrRun(path.dirname(report), HDR_DRIFT);
    unmeasured(
      read(),
      /f-ap-unified-hdr: .* is not the frame the base run wrote \(sha256 [0-9a-f]{64}, recorded [0-9a-f]{64}\)/,
      "rewritten",
    );
    fs.rmSync(baseCells[0].capture.path);
    unmeasured(read(), /f-ap-unified-hdr: .* is missing/, "gone");
    writeHdrRun(path.dirname(report), HDR_HEALTHY);
    writeHdrReceipt(
      report,
      baseCells.map((cell) => ({
        ...cell,
        capture: { ...cell.capture, sha256: undefined },
      })),
    );
    unmeasured(read(), /carries no sha256/, "no sha256");
  }));

// descriptor.cells on real files: the probe's own first step, then the stub
// browser of the cell tests (each page stops at the polygon stage).
async function cellsAgainst(probe, bank, outputDirectory) {
  const browser = makeCellBrowser();
  let error = null;
  try {
    await probe.descriptor.cells({
      browser,
      run: 0,
      options: parseSsrArgs(["--cells", "hdr", "--base-report", bank]),
      origin: "http://localhost:8094",
      outputDirectory,
      captures: [],
    });
  } catch (caught) {
    error = caught;
  }
  return { error, pages: browser.contexts.length };
}

test("a base whose only frames lie where this run writes refuses before any page or frame (base-frames-unusable, exit 3 = STRUCTURAL), its frames untouched; a base banked with its frames, or in its own untouched folder, runs as before", async () => {
  await withLaneTmp("ssr-water-early-", async (tmp) => {
    const { output, bank, baseCells } = staleBankFolders(tmp);
    const before = baseCells.map((cell) => fileSha(cell.capture.path));
    const stale = await cellsAgainst({ descriptor }, bank, output);
    assert.ok(stale.error instanceof ProbeRefusal, String(stale.error));
    assert.equal(stale.error.reason, "base-frames-unusable");
    assert.equal(stale.error.exitCode, PROBE_EXIT_CODES.REFUSAL);
    assert.equal(stale.error.exitCode, S5_STATUS_EXIT_CODES.STRUCTURAL);
    assert.match(stale.error.message, /lies in this run's output folder/);
    assert.match(stale.error.message, /bank the report with its frames/);
    assert.deepEqual(Object.keys(stale.error.details.frames).sort(), [
      ...Object.keys(HDR_HEALTHY),
    ]);
    assert.equal(stale.pages, 0, "no page was opened");
    assert.deepEqual(
      baseCells.map((cell) => fileSha(cell.capture.path)),
      before,
      "the base frames are as the base run wrote them",
    );
    // The negative control: the same base banked with its frames beside it
    // (the default folder as above), and a base in its own folder read in
    // place by a run with another --output, both stage cell F as before.
    const bankFolder = path.join(tmp, "bank", "main");
    fs.cpSync(output, bankFolder, { recursive: true });
    const inPlace = path.join(tmp, "main", "ssr-water-report.json");
    writeHdrReceipt(inPlace, writeHdrRun(path.dirname(inPlace), HDR_HEALTHY));
    for (const [report, folder] of [
      [path.join(bankFolder, "ssr-water-report.json"), output],
      [inPlace, path.join(tmp, "tip")],
    ]) {
      const sound = await cellsAgainst({ descriptor }, report, folder);
      assert.equal(sound.error?.message, STUB_STOP, report);
      assert.equal(sound.pages, 1, report);
    }
    // The same folder in another letter case is the same folder on Windows.
    if (process.platform === "win32") {
      assert.throws(
        () =>
          readSsrHdrBase(
            { baseReport: path.join(output.toUpperCase(), "r.json") },
            output,
            () => "{}",
          ),
        (error) => error?.reason === "base-report-same-output",
      );
    }
  });
});

test("inertness: with the frame refusal unreachable, or the probe's early read removed, the stale bank reaches a page", async () => {
  const lib = await importMutated(HDR_CELLS_FILE, [
    [
      "refuseBaseThatCannotServe(file, report.cells, outputDirectory);",
      "void 0;",
    ],
  ]);
  const probe = await importMutated(PROBE_FILE, [
    ["readSsrHdrBase(options, outputDirectory);", "void 0;"],
  ]);
  await withLaneTmp("ssr-water-early-", async (tmp) => {
    const { output, bank } = staleBankFolders(tmp);
    assert.doesNotThrow(() => lib.readSsrHdrBase({ baseReport: bank }, output));
    const reached = await cellsAgainst(probe, bank, output);
    assert.equal(reached.error?.message, STUB_STOP);
    assert.equal(reached.pages, 1);
  });
});

test("the summary names why each verdict that did not pass did not (a NOT RUN identity names the base frame), and a run whose verdicts all passed prints the default summary alone", async () => {
  const runtimeReceipt = (verdicts) => ({
    generatedAt: "2026-12-19T00:00:00.000Z",
    origin: "http://localhost:8094",
    servedBuildAssertion: "passed",
    exitCode: exitCodeForOutcome({ verdicts }),
    verdicts,
  });
  const receipt = { probe: "ssr-water" };
  const passed = runtimeReceipt(hdrVerdicts(HDR_HEALTHY));
  assert.equal(
    descriptor.summary(receipt, passed),
    buildMarkdownSummary(receipt, passed, descriptor.title),
  );
  await withLaneTmp("ssr-water-summary-", async (tmp) => {
    const { identity } = staleBank(
      { readSsrHdrBase, summarizeSsrHdrCells },
      tmp,
    );
    const notRun = runtimeReceipt([identity]);
    const text = descriptor.summary(receipt, notRun);
    assert.ok(
      text.startsWith(buildMarkdownSummary(receipt, notRun, descriptor.title)),
    );
    assert.match(text, /\| hdr-identity \| NOT RUN \|/);
    assert.match(
      text,
      /- hdr-identity: NOT RUN: f-ap-unified-hdr: no frame the base run wrote is on disk: .* lies in this run's output folder/,
    );
    const mutated = await importMutated(PROBE_FILE, [
      ["(verdict) => verdict?.pass !== true", "() => false"],
    ]);
    assert.doesNotMatch(
      mutated.ssrWaterSummary(receipt, notRun),
      /lies in this run's output folder/,
    );
    assert.equal(ssrWaterSummary(receipt, notRun), text);
  });
});
