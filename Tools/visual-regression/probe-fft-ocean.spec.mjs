// probe-fft-ocean.spec.mjs - the FFT ocean probe on the shared runtime, in Node.
// @purpose Pins probe-fft-ocean.mjs without a browser: its sessions stage registered rigs whose dials the landing stage accepts (the FFT ocean on/off through waterOceanEnabled, the globe hidden through globeShow, a clock step for the wave-motion capture), the metrics and verdicts pass healthy captures and fail a frozen sea, an unapplied dial, a missing capture and an unarmed error gate refuse, a black globe-shown capture refuses (capture-black), the last rig of every session is staged with the pipeline wait and a wait that timed out or left pipelines pending refuses, a stage that reports WebGL refuses (renderer-mismatch), and a failed served-build preflight refuses before any launch; with inertness mutants of the temporal floor, the unapplied-dial refusal, the black check, the wait, the pending refusal and the renderer check.
// @status ACTIVE
//
// Lane A salvage (Andustar) of the water-w5 rework: the w5 spec's descriptor,
// healthy/regressed and preflight cases re-derived for the rig-staged probe.

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  PROBE_EXIT_CODES,
  ProbeRefusal,
  exitCodeForOutcome,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { loadRigs, rigById, validateRig } from "./lib/rig-registry.mjs";
import {
  FFT_OCEAN_BANDS,
  FFT_OCEAN_PROVISIONAL_BAND,
  FFT_OCEAN_RIGS,
  FFT_OCEAN_SESSIONS,
  analyzeFftOceanCaptures,
  captureNonBlackPct,
  descriptor,
  fftOceanVerdicts,
  refuseBlackCapture,
  refuseCapturedWhilePipelinesPending,
  refuseUnappliedDials,
  stageFftOceanSession,
  summarizeFftOceanCells,
} from "./probe-fft-ocean.mjs";

const PROBE_FILE = fileURLToPath(
  new URL("./probe-fft-ocean.mjs", import.meta.url),
);

function makeSolidImage(width, height, r, g, b, a = 255) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, channels: 4, data };
}

const HEALTHY = {
  "off1.png": makeSolidImage(16, 16, 40, 60, 90),
  "off1b.png": makeSolidImage(16, 16, 40, 60, 91),
  "off2.png": makeSolidImage(16, 16, 40, 60, 90),
  "iso-off.png": makeSolidImage(16, 16, 0, 0, 0),
  "iso-on.png": makeSolidImage(16, 16, 30, 80, 140),
  "iso-on-t2.png": makeSolidImage(16, 16, 45, 95, 160),
  "ctx-on.png": makeSolidImage(16, 16, 30, 80, 140),
};
const CROP = { x0: 2, y0: 2, x1: 14, y1: 14 };

function makeCells({ armedDevices = 1 } = {}) {
  return FFT_OCEAN_SESSIONS.map((session) => ({
    run: 0,
    id: session.id,
    rigs: [...session.rigs],
    capture: { path: `${session.id}.png` },
    temporalCapture: session.temporal ? { path: `${session.id}-t2.png` } : null,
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

function healthyVerdicts(fftOceanVerdictsFn = fftOceanVerdicts, load) {
  const cells = makeCells();
  const summary = summarizeFftOceanCells(
    cells,
    load ?? ((file) => HEALTHY[file]),
    CROP,
  );
  return fftOceanVerdictsFn(cells, summary);
}

test("descriptor: shared-runtime contract and the six sessions in order", () => {
  assert.equal(descriptor.name, "fft-ocean");
  assert.equal(descriptor.outputSubdirectory, "fft-ocean");
  assert.equal(descriptor.receiptEnvelope, "runtime");
  assert.ok(
    descriptor.servedArtifacts.includes("Apps/CesiumViewer/index.html"),
  );
  assert.deepEqual(
    FFT_OCEAN_SESSIONS.map((session) => session.id),
    ["off1", "off1b", "off2", "iso-off", "iso-on", "ctx-on"],
  );
  assert.deepEqual(
    FFT_OCEAN_SESSIONS.find((session) => session.id === "off2").rigs,
    [FFT_OCEAN_RIGS.on, FFT_OCEAN_RIGS.off],
    "off2 is enabled-then-disabled",
  );
});

test("every session rig is registered, valid, WebGPU, and stages through the landing stage with the dials its role needs", async () => {
  const rigs = await loadRigs();
  const role = {
    [FFT_OCEAN_RIGS.off]: { ocean: false, globe: undefined },
    [FFT_OCEAN_RIGS.on]: { ocean: true, globe: undefined },
    [FFT_OCEAN_RIGS.isolatedOff]: { ocean: false, globe: false },
    [FFT_OCEAN_RIGS.isolatedOn]: { ocean: true, globe: false },
  };
  for (const [id, want] of Object.entries(role)) {
    const rig = rigById(rigs, id);
    assert.deepEqual(validateRig(rig), [], id);
    assert.deepEqual(rig.renderers, ["webgpu"], id);
    const payload = landingStagePayload(rig);
    assert.equal(payload.water.waterOceanEnabled, want.ocean, id);
    assert.equal(payload.globe.globeShow, want.globe, id);
    assert.equal(payload.water.waterSimulationEpoch, rig.clock, id);
  }
  const iso = rigById(rigs, FFT_OCEAN_RIGS.isolatedOn);
  const steps = iso.dials.clockSteps;
  assert.equal(steps.length, 1);
  const seconds = (Date.parse(steps[0]) - Date.parse(iso.clock)) / 1000;
  assert.ok(seconds > 0, "the clock step moves scene time forward");
  assert.ok(iso.dials.settleFramesPerStep > 0);
  assert.deepEqual(
    landingStagePayload(iso).stepDials.sort(),
    ["clockSteps", "settleFramesPerStep"],
    "the stage leaves the step dials to lib/clock-steps.mjs",
  );
});

test("metrics and verdicts pass healthy captures; a frozen sea fails temporal-animation (exit 1)", () => {
  const metrics = analyzeFftOceanCaptures(
    {
      off1: HEALTHY["off1.png"],
      off1b: HEALTHY["off1b.png"],
      off2: HEALTHY["off2.png"],
      isoOff: HEALTHY["iso-off.png"],
      isoOn: HEALTHY["iso-on.png"],
      isoOnT2: HEALTHY["iso-on-t2.png"],
    },
    CROP,
  );
  assert.equal(metrics.offGate, 0);
  assert.equal(metrics.isoCoverageOff, 0);
  assert.equal(metrics.isoCoverageOn, 1);
  assert.ok(metrics.isoTemporal > FFT_OCEAN_BANDS.minTemporalLumaDelta);

  const verdicts = healthyVerdicts();
  assert.equal(verdicts.length, 4);
  assert.ok(verdicts.every((verdict) => verdict.pass === true));
  assert.equal(exitCodeForOutcome({ verdicts }), PROBE_EXIT_CODES.OK);

  const frozen = healthyVerdicts(fftOceanVerdicts, (file) =>
    file === "iso-on-t2.png" ? HEALTHY["iso-on.png"] : HEALTHY[file],
  );
  assert.equal(
    frozen.find((verdict) => verdict.id === "temporal-animation").pass,
    false,
  );
  assert.equal(
    exitCodeForOutcome({ verdicts: frozen }),
    PROBE_EXIT_CODES.FAILURE,
  );

  const leftBehind = healthyVerdicts(fftOceanVerdicts, (file) =>
    file === "off2.png" ? makeSolidImage(16, 16, 90, 120, 160) : HEALTHY[file],
  );
  assert.equal(
    leftBehind.find((verdict) => verdict.id === "off-gate-parity").pass,
    false,
    "an OFF session that still shows the ocean fails the OFF gate",
  );
});

// An empty isolated patch: the globe-hidden ON capture equals the OFF one.
function assertEmptyPatchFailsCoverage(verdictsFn) {
  const verdicts = healthyVerdicts(verdictsFn, (file) =>
    file === "iso-on.png" ? HEALTHY["iso-off.png"] : HEALTHY[file],
  );
  assert.equal(
    verdicts.find((verdict) => verdict.id === "isolated-coverage").pass,
    false,
    "an ON capture that paints nothing fails isolated-coverage",
  );
  assert.equal(exitCodeForOutcome({ verdicts }), PROBE_EXIT_CODES.FAILURE);
}

test("an empty isolated patch (ON capture equals OFF) fails isolated-coverage (exit 1)", () => {
  assertEmptyPatchFailsCoverage(fftOceanVerdicts);
});

// A calm dark navy sea over the black isolated OFF frame: every pixel differs
// from OFF, but luma (~14) sits under the old luma floor of 20.
const DARK_NAVY = makeSolidImage(16, 16, 8, 14, 30);

function darkNavyVerdicts(verdictsFn, summarizeFn = summarizeFftOceanCells) {
  const cells = makeCells();
  const summary = summarizeFn(
    cells,
    (file) => (file === "iso-on.png" ? DARK_NAVY : HEALTHY[file]),
    CROP,
  );
  return { summary, verdicts: verdictsFn(cells, summary) };
}

function assertDarkNavyPassesCoverage(verdictsFn, summarizeFn) {
  const { summary, verdicts } = darkNavyVerdicts(verdictsFn, summarizeFn);
  assert.equal(summary.metrics.isoCoverageOn, 1);
  assert.equal(
    verdicts.find((verdict) => verdict.id === "isolated-coverage").pass,
    true,
    "a dark sea that differs from the black OFF frame everywhere is full coverage",
  );
}

test("a dark navy sea (luma ~14) reads coverage 1 and passes; the old luma-floor reading of the same frame is 0", () => {
  assertDarkNavyPassesCoverage(fftOceanVerdicts);
  const { summary } = darkNavyVerdicts(fftOceanVerdicts);
  assert.equal(summary.metrics.isoCoverageOff, 0);
  assert.equal(
    summary.metrics.isoBrightCoverageOn,
    0,
    "negative control: the old luma-floor rule reads this frame as empty (it would fail the verdict)",
  );
  assert.equal(summary.metrics.isoBrightCoverageOff, 0);
  const oldRule =
    summary.metrics.isoBrightCoverageOn >=
    summary.metrics.isoBrightCoverageOff + FFT_OCEAN_BANDS.minCoverageDelta;
  assert.equal(oldRule, false);
});

test("a sea within the diff tolerance of the OFF frame is not coverage", () => {
  const cells = makeCells();
  const summary = summarizeFftOceanCells(
    cells,
    (file) =>
      file === "iso-on.png" ? makeSolidImage(16, 16, 2, 1, 2) : HEALTHY[file],
    CROP,
  );
  assert.equal(summary.metrics.isoCoverageOn, 0);
  const verdicts = fftOceanVerdicts(cells, summary);
  assert.equal(
    verdicts.find((verdict) => verdict.id === "isolated-coverage").pass,
    false,
  );
});

test("inertness mutant: the diff-tolerance compare made unreachable reads the dark navy sea as empty, so the dark-navy check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "      if (channelDiff > tolerance) {",
      "      if (false && channelDiff > tolerance) {",
    ],
  ]);
  assertDarkNavyPassesCoverage(fftOceanVerdicts);
  assert.throws(
    () =>
      assertDarkNavyPassesCoverage(
        mutated.fftOceanVerdicts,
        mutated.summarizeFftOceanCells,
      ),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant: the coverage floor made unreachable lets an empty patch pass, so the empty-patch check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "pass: metrics.isoCoverageOn >= coverageFloor,",
      "pass: true || metrics.isoCoverageOn >= coverageFloor,",
    ],
  ]);
  assert.throws(
    () => assertEmptyPatchFailsCoverage(mutated.fftOceanVerdicts),
    (error) => error instanceof assert.AssertionError,
  );
});

test("a missing capture and an unarmed error gate refuse (ProbeRefusal), they are never a measured red", () => {
  const cells = makeCells();
  cells.find((cell) => cell.id === "iso-on").temporalCapture = null;
  assert.throws(
    () => summarizeFftOceanCells(cells, (file) => HEALTHY[file], CROP),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "fft-ocean-captures-missing" &&
      /isoOnT2/.test(error.message),
  );
  const unarmed = makeCells({ armedDevices: 0 });
  assert.throws(
    () =>
      fftOceanVerdicts(
        unarmed,
        summarizeFftOceanCells(unarmed, (file) => HEALTHY[file], CROP),
      ),
    (error) =>
      error instanceof ProbeRefusal && error.reason === "error-gate-unarmed",
  );
});

const ABSENT_OCEAN_STAGE = Object.freeze({
  notApplied: ["waterOceanEnabled"],
  dials: {
    waterOceanEnabled: {
      requested: true,
      observed: undefined,
      applied: false,
      reason: "enabled is not a property here",
    },
  },
});

function assertAbsentOceanRefuses(refuse) {
  assert.throws(
    () => refuse("iso-on", FFT_OCEAN_RIGS.isolatedOn, ABSENT_OCEAN_STAGE),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "rig-dial-not-applied" &&
      error.details.reasons.waterOceanEnabled ===
        "enabled is not a property here",
  );
}

test("a session whose stage did not apply the ocean dial refuses, naming the dial and its reason", () => {
  assertAbsentOceanRefuses(refuseUnappliedDials);
  assert.doesNotThrow(() =>
    refuseUnappliedDials("off1", FFT_OCEAN_RIGS.off, {
      notApplied: [],
      dials: {},
    }),
  );
});

test("runProbe refuses a failed served-build preflight without launching a browser", async () => {
  await withLaneTmp("fft-ocean-refusal-", async (tmpDir) => {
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

test("inertness mutant: the temporal floor made unreachable lets a frozen sea pass, so the frozen-sea check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "pass: metrics.isoTemporal > bands.minTemporalLumaDelta,",
      "pass: true || metrics.isoTemporal > bands.minTemporalLumaDelta,",
    ],
  ]);
  const frozenCheck = (verdictsFn) => {
    const cells = makeCells();
    const summary = mutated.summarizeFftOceanCells(
      cells,
      (file) =>
        file === "iso-on-t2.png" ? HEALTHY["iso-on.png"] : HEALTHY[file],
      CROP,
    );
    assert.equal(
      verdictsFn(cells, summary).find((v) => v.id === "temporal-animation")
        .pass,
      false,
    );
  };
  frozenCheck(fftOceanVerdicts);
  assert.throws(
    () => frozenCheck(mutated.fftOceanVerdicts),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant: the unapplied-dial refusal made unreachable no longer refuses, so the refusal check goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "  if (notApplied.length > 0) {",
      "  if (false && notApplied.length > 0) {",
    ],
  ]);
  assert.throws(
    () => assertAbsentOceanRefuses(mutated.refuseUnappliedDials),
    (error) => error instanceof assert.AssertionError,
  );
});

test("PROVISIONAL: the two bands no Edge capture has registered are named as such in the verdicts that use them, and the registered temporal floor is not", () => {
  const verdicts = healthyVerdicts();
  const byId = (id) => verdicts.find((verdict) => verdict.id === id);
  for (const id of ["off-gate-parity", "isolated-coverage"]) {
    assert.equal(byId(id).provisional, true, id);
    assert.equal(byId(id).provisionalBand, FFT_OCEAN_PROVISIONAL_BAND, id);
    assert.match(byId(id).provisionalBand, /^provisional:/u);
  }
  for (const id of ["device-and-page-errors", "temporal-animation"]) {
    assert.equal(byId(id).provisional, undefined, id);
  }
  // Also on a failing verdict: the name rides with the band, not with the pass.
  const empty = healthyVerdicts(fftOceanVerdicts, (name) =>
    name === "iso-on.png" ? HEALTHY["iso-off.png"] : HEALTHY[name],
  );
  const coverage = empty.find((verdict) => verdict.id === "isolated-coverage");
  assert.equal(coverage.pass, false);
  assert.equal(coverage.provisional, true);
});

test("inertness mutant: the coverage verdict without its provisional mark goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      '    id: "isolated-coverage",\n    provisional: true,\n',
      '    id: "isolated-coverage",\n',
    ],
  ]);
  const verdicts = healthyVerdicts(mutated.fftOceanVerdicts);
  assert.equal(
    verdicts.find((verdict) => verdict.id === "isolated-coverage").provisional,
    undefined,
    "the mutant drops the mark the pin above requires",
  );
});

// ---------------------------------------------------------------------------
// Water-kit round 3 (Coldfells): a page or a frame that is not what the
// verdicts assume is a refusal, never a pass.
// ---------------------------------------------------------------------------

const BLACK = makeSolidImage(16, 16, 0, 0, 0);
const REFUSAL_EXIT = PROBE_EXIT_CODES.REFUSAL;

// F1: a globe-shown capture that is black refuses, naming the session and the
// capture; frames that clear the bar are measured as before.
function assertBlackOffCaptureRefuses(summarize) {
  const cells = makeCells();
  cells.find((cell) => cell.id === "off1").capture.name = "fft-ocean-off1-run0";
  assert.throws(
    () =>
      summarize(
        cells,
        (file) => (file === "off1.png" ? BLACK : HEALTHY[file]),
        CROP,
      ),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "capture-black" &&
      error.exitCode === REFUSAL_EXIT &&
      /off1/.test(error.message) &&
      /fft-ocean-off1-run0/.test(error.message) &&
      error.details.sessionId === "off1" &&
      error.details.capture === "fft-ocean-off1-run0" &&
      error.details.nonBlackPct === 0,
  );
}

test("F1: a session whose OFF capture is black refuses capture-black (exit 3), naming the session and the capture", () => {
  assertBlackOffCaptureRefuses(summarizeFftOceanCells);
  for (const name of ["off1b", "off2"]) {
    assert.throws(
      () =>
        summarizeFftOceanCells(
          makeCells(),
          (file) => (file === `${name}.png` ? BLACK : HEALTHY[file]),
          CROP,
        ),
      (error) =>
        error instanceof ProbeRefusal &&
        error.reason === "capture-black" &&
        error.details.sessionId === name,
      name,
    );
  }
  assert.equal(
    exitCodeForOutcome({ refusal: { reason: "capture-black" } }),
    REFUSAL_EXIT,
  );
});

test("F1: frames that clear the bar are measured as today; the globe-hidden OFF frame is black by design and a black ocean frame is a measured red, not a refusal", () => {
  const healthy = healthyVerdicts();
  assert.equal(healthy.length, 4);
  assert.ok(healthy.every((verdict) => verdict.pass === true));
  assert.equal(
    captureNonBlackPct(HEALTHY["iso-off.png"]),
    0,
    "the isolated OFF frame is black in a healthy run",
  );
  const blackOcean = healthyVerdicts(fftOceanVerdicts, (file) =>
    file === "iso-on.png" ? BLACK : HEALTHY[file],
  );
  assert.equal(
    blackOcean.find((verdict) => verdict.id === "isolated-coverage").pass,
    false,
    "an ocean that paints nothing is the coverage verdict's red",
  );
  // A dim sea is above the bar: only an essentially black frame is refused.
  assert.equal(captureNonBlackPct(makeSolidImage(16, 16, 8, 14, 30)), 100);
  assert.equal(refuseBlackCapture("off1", "c", HEALTHY["off1.png"]), 100);
});

test("F1: the session table says which sessions show the globe, and it agrees with the registered rigs", async () => {
  const rigs = await loadRigs();
  for (const session of FFT_OCEAN_SESSIONS) {
    const last = rigById(rigs, session.rigs[session.rigs.length - 1]);
    assert.equal(
      session.globeShown,
      last.dials.globeShow !== false,
      `${session.id}: globeShown against ${last.id}`,
    );
  }
});

// F2 and F3: the session's staging, with a fake stage.
const fakeRig = (id) => ({ id, readiness: { frames: 1 } });
const DRAINED = Object.freeze({
  requested: true,
  available: true,
  pendingAtStart: 4,
  pendingAtEnd: 0,
  pendingMax: 4,
  createdAtEnd: 9,
  framesWaited: 120,
  waitedMs: 800,
  timedOut: false,
});
const WEBGPU_STAGED = Object.freeze({
  rendererType: "webgpu",
  notApplied: [],
  dials: {},
});

async function stageWith({
  session,
  rigIds,
  results,
  calls = [],
  stageSession = stageFftOceanSession,
}) {
  const record = { stages: [], pipelines: null };
  let n = 0;
  await stageSession({
    page: {},
    session,
    sessionRigs: rigIds.map(fakeRig),
    record,
    armed: { armed: 1, found: 1, total: 1 },
    pageErrors: () => ["console error"],
    stage: async ({ rig, waitForPendingPipelines }) => {
      calls.push({ rig: rig.id, wait: waitForPendingPipelines });
      const result = results[n++] ?? {};
      return { staged: WEBGPU_STAGED, pipelines: null, ...result };
    },
  });
  return record;
}

async function assertLastRigWaits(stageSession) {
  const calls = [];
  const record = await stageWith({
    session: { id: "off2" },
    rigIds: ["fft-ocean-nadir-on", "fft-ocean-nadir-off"],
    results: [{}, { pipelines: DRAINED }],
    calls,
    stageSession,
  });
  assert.deepEqual(calls, [
    { rig: "fft-ocean-nadir-on", wait: false },
    { rig: "fft-ocean-nadir-off", wait: true },
  ]);
  assert.deepEqual(record.pipelines, DRAINED);
  assert.equal(record.stages.length, 2);
  const single = [];
  await stageWith({
    session: { id: "off1" },
    rigIds: ["fft-ocean-nadir-off"],
    results: [{ pipelines: DRAINED }],
    calls: single,
    stageSession,
  });
  assert.deepEqual(single, [{ rig: "fft-ocean-nadir-off", wait: true }]);
}

test("F2: the last rig of every session is staged with the pipeline wait, the session records pipelines, and the earlier rigs do not wait", async () => {
  await assertLastRigWaits(stageFftOceanSession);
});

function assertPendingPipelinesRefuse(pipelines, message) {
  return assert.rejects(
    () =>
      stageWith({
        session: { id: "iso-on" },
        rigIds: ["fft-ocean-nadir-isolated-on"],
        results: [{ pipelines }],
      }),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "captured-while-pipelines-pending" &&
      error.exitCode === REFUSAL_EXIT &&
      /iso-on/.test(error.message) &&
      message.test(error.message) &&
      error.details.sessionId === "iso-on",
  );
}

test("F2: a wait that timed out, ended with pipelines pending, could not read the cache or left no record refuses captured-while-pipelines-pending (exit 3)", async () => {
  await assertPendingPipelinesRefuse(
    { ...DRAINED, timedOut: true, pendingAtEnd: 3, framesWaited: 3600 },
    /timed out after 3600 frames with 3 pending/,
  );
  await assertPendingPipelinesRefuse(
    { ...DRAINED, pendingAtEnd: 2 },
    /2 pipelines were still pending/,
  );
  await assertPendingPipelinesRefuse(
    {
      requested: true,
      available: false,
      pendingAtEnd: null,
      reason: "the render pipeline cache is WebGPU-only",
    },
    /could not be read \(the render pipeline cache is WebGPU-only\)/,
  );
  await assertPendingPipelinesRefuse(null, /no wait was recorded/);
  // Negative control: a drained wait stages cleanly.
  await assert.doesNotReject(() =>
    stageWith({
      session: { id: "iso-on" },
      rigIds: ["fft-ocean-nadir-isolated-on"],
      results: [{ pipelines: DRAINED }],
    }),
  );
});

// F3: a stage that reports WebGL refuses before anything else is read.
const WEBGL_STAGED = Object.freeze({
  rendererType: "webgl",
  notApplied: ["waterOceanEnabled"],
  dials: {},
  gpuAdapter: { available: false, reason: "webgl" },
  contextCreation: {
    fallback: {
      fromRenderer: "webgpu",
      stage: "requestAdapter",
      message: "no adapter",
    },
  },
});

function assertWebglStageRefuses(stageSession) {
  return assert.rejects(
    () =>
      stageWith({
        session: { id: "ctx-on" },
        rigIds: ["fft-ocean-nadir-on"],
        results: [
          {
            staged: WEBGL_STAGED,
            pipelines: { ...DRAINED, available: false },
          },
        ],
        stageSession,
      }),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "renderer-mismatch" &&
      error.exitCode === REFUSAL_EXIT &&
      /ctx-on:fft-ocean-nadir-on: asked for webgpu, the page ran on webgl/.test(
        error.message,
      ) &&
      /requestAdapter: no adapter/.test(error.message) &&
      error.details.armed.armed === 1 &&
      error.details.pageErrors[0] === "console error",
  );
}

test("F3: a stage reporting webgl refuses renderer-mismatch (exit 3) naming both renderers and what the page says about the fallback, ahead of the unapplied-dial and pipeline refusals", async () => {
  await assertWebglStageRefuses(stageFftOceanSession);
  await assert.rejects(
    () =>
      stageWith({
        session: { id: "ctx-on" },
        rigIds: ["fft-ocean-nadir-on"],
        results: [
          { staged: { rendererType: null, notApplied: [], dials: {} } },
        ],
      }),
    (error) =>
      error instanceof ProbeRefusal &&
      error.reason === "renderer-mismatch" &&
      /unknown renderer/.test(error.message),
    "a stage that read no renderer is not WebGPU",
  );
});

test("inertness mutant MF1: the black-capture check made unreachable lets a black OFF frame through, so F1 goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "  if (!(nonBlackPct >= minNonBlackPct)) {",
      "  if (false && !(nonBlackPct >= minNonBlackPct)) {",
    ],
  ]);
  assertBlackOffCaptureRefuses(summarizeFftOceanCells);
  assert.throws(
    () => assertBlackOffCaptureRefuses(mutated.summarizeFftOceanCells),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant MF2: the wait passed false on the last rig, so F2 goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "      waitForPendingPipelines: isLast,",
      "      waitForPendingPipelines: false,",
    ],
  ]);
  await assertLastRigWaits(stageFftOceanSession);
  await assert.rejects(
    () => assertLastRigWaits(mutated.stageFftOceanSession),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant MF3: the pending-pipelines refusal made unreachable lets a timed-out wait through, so F2 goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    ["  if (drained) {\n    return;\n  }", "  if (true) {\n    return;\n  }"],
  ]);
  const timedOut = { ...DRAINED, timedOut: true, pendingAtEnd: 3 };
  const refuses = (refuse) =>
    assert.throws(
      () => refuse("iso-on", timedOut),
      (error) => error.reason === "captured-while-pipelines-pending",
    );
  refuses(refuseCapturedWhilePipelinesPending);
  assert.throws(
    () => refuses(mutated.refuseCapturedWhilePipelinesPending),
    (error) => error instanceof assert.AssertionError,
  );
});

test("inertness mutant MF4: the renderer check made unreachable lets a WebGL stage through, so F3 goes red", async () => {
  const mutated = await importMutated(PROBE_FILE, [
    [
      "    refuseRendererMismatch({\n      label: `${session.id}:${rig.id}`,",
      "    false && refuseRendererMismatch({\n      label: `${session.id}:${rig.id}`,",
    ],
  ]);
  await assertWebglStageRefuses(stageFftOceanSession);
  await assert.rejects(
    () => assertWebglStageRefuses(mutated.stageFftOceanSession),
    (error) => error instanceof assert.AssertionError,
  );
});
