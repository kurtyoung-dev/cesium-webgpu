// water-settle.spec.mjs - the water path's settle rule, in one place, and where the probe applies it.
// @purpose Pin lib/water-settle.mjs: the settle clock (`createSettleTracker`: settled once the pipelines have read 0 pending on every frame for `WATER_SETTLE_MS` of page time from the frame the run began, a pending read or a change restarting it, never frames), `settleWaterPage` against a fake page (frames until settled; a page without the enhanced ocean or without a readable water path renders none; a renderer with no pending readout waits the same milliseconds on the clock alone; a page that never settles stops at the deadline, timed out), `stabilityOf` (the direct check within the measured repeat band); lib/landing-water-proof-steps.mjs `settleStagedPage` (every staged page but a frame sequence); and, through the real descriptor on the fake browser, that the probe settles a staged water page before its captures and that a page which did not settle reads NOT RUN `water-not-settled` in every verdict.
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import { p14Log } from "./fixtures/probe-landing-cells-support.mjs";
import { makeFakeBrowser, makeSmallPng } from "./lib/landing-fake-browser.mjs";
import { waterProofReadings } from "./lib/landing-water-proof-verdicts.mjs";
import { settleStagedPage } from "./lib/landing-water-proof-steps.mjs";
import { runProbe } from "./lib/probe-runtime.mjs";
import {
  WATER_SETTLE_DEADLINE_MS,
  WATER_SETTLE_MS,
  WATER_STABILITY,
  captureStabilityStop,
  createSettleTracker,
  settleWaterPage,
  stabilityOf,
  waterSettleStop,
  withSecondCapture,
} from "./lib/water-settle.mjs";
import { descriptor } from "./probe-landing-cells.mjs";

let TEMP_ROOT = "";
before(() => {
  TEMP_ROOT = mkLaneTmp("water-settle-");
});
after(() => {
  removeLaneTmp(TEMP_ROOT);
});

/**
 * A fake page that answers the settle's two page functions by name: the water
 * path, and one frame whose page time advances `frameMs` and whose pending
 * count after it is `pendingAt(frame)`.
 */
function fakePage({
  enhanced = true,
  frameMs = 250,
  pendingAt = () => 0,
  available = true,
  throws = false,
  errorAt = () => undefined,
} = {}) {
  let frames = 0;
  let clock = 1000;
  const calls = [];
  return {
    calls,
    frames: () => frames,
    async evaluate(fn) {
      calls.push(fn.name);
      if (fn.name === "pageReadWaterPath") {
        if (throws) {
          throw new Error("Execution context was destroyed");
        }
        return { enhanced, globeShow: true };
      }
      if (fn.name === "pageRenderSettleFrame") {
        const index = frames++;
        clock += frameMs;
        const readable =
          typeof available === "function" ? available(index) : available;
        const error = errorAt(index);
        return {
          pageTimeMs: clock,
          pendingBefore: readable ? pendingAt(index) : null,
          pendingAfter: readable ? pendingAt(index) : null,
          available: readable,
          ...(error === undefined ? {} : { error }),
        };
      }
      throw new Error(`unexpected page function ${fn.name}`);
    },
  };
}

// ---------------------------------------------------------------------------
// The clock
// ---------------------------------------------------------------------------

test("the settle clock: 0 pending on every frame for WATER_SETTLE_MS of page time, a pending read or a restart beginning it again", () => {
  assert.equal(WATER_SETTLE_MS, 1500);
  const tracker = createSettleTracker();
  const at = (pageTimeMs, pendingAfter = 0, available = true) =>
    tracker.observe({ pageTimeMs, pendingAfter, available });
  assert.equal(at(0), false, "the run begins");
  assert.equal(at(1499), false, "1,499 ms is inside the settle");
  assert.equal(at(1500), true, "1,500 ms of 0 pending is settled");
  assert.equal(at(1600), true, "and stays settled");
  assert.deepEqual(tracker.state(), {
    settleMs: 1500,
    zeroSinceMs: 0,
    settledAtMs: 1500,
  });
  assert.equal(at(1700, 2), false, "a pending read ends it");
  assert.equal(at(1800), false);
  assert.equal(at(3299), false);
  assert.equal(at(3300), true, "1,500 ms after the run began again");
  tracker.restart();
  assert.equal(at(3400), false, "a change restarts it");
  assert.equal(at(4900), true);
  // A renderer with no pending readout never settles by the tracker.
  const unavailable = createSettleTracker();
  assert.equal(
    unavailable.observe({ pageTimeMs: 0, pendingAfter: 0, available: false }),
    false,
  );
  assert.equal(
    unavailable.observe({
      pageTimeMs: 99_999,
      pendingAfter: 0,
      available: false,
    }),
    false,
  );
});

test("the settle is milliseconds, never frames: 7 frames at 250 ms or 2 frames at 1,500 ms", async () => {
  const slow = fakePage({ frameMs: 250 });
  const atQuarter = await settleWaterPage({ page: slow });
  assert.equal(atQuarter.applies, true);
  assert.equal(atQuarter.timedOut, false);
  // The run begins on the first frame; 6 x 250 ms later is the seventh.
  assert.equal(atQuarter.frames, 7);
  assert.equal(atQuarter.settledAtMs - atQuarter.zeroSinceMs, 1500);
  assert.equal(atQuarter.pendingAvailable, true);
  const long = await settleWaterPage({ page: fakePage({ frameMs: 1500 }) });
  assert.equal(long.frames, 2);
  // Pending pipelines first: the run begins once they read 0.
  const pending = await settleWaterPage({
    page: fakePage({ frameMs: 250, pendingAt: (frame) => (frame < 4 ? 1 : 0) }),
  });
  assert.equal(pending.frames, 11);
  assert.equal(pending.settledAtMs - pending.zeroSinceMs, 1500);
});

test("settleWaterPage renders nothing for a page without the enhanced ocean or a water path, waits on the clock without a pending readout, and times out at the deadline", async () => {
  const off = fakePage({ enhanced: false });
  assert.deepEqual(await settleWaterPage({ page: off }), {
    applies: false,
    reason: "the enhanced ocean is off",
  });
  assert.equal(off.frames(), 0);
  const gone = fakePage({ throws: true });
  const unread = await settleWaterPage({ page: gone });
  assert.equal(unread.applies, false);
  assert.match(unread.reason, /the water path could not be read/);
  assert.equal(gone.frames(), 0);
  // WebGL: no pending readout; the same milliseconds from the first frame.
  const webgl = await settleWaterPage({
    page: fakePage({ available: false, frameMs: 250 }),
  });
  assert.equal(webgl.applies, true);
  assert.equal(webgl.timedOut, false);
  assert.equal(webgl.pendingAvailable, false);
  assert.equal(webgl.frames, 7);
  assert.equal(webgl.lastMs - webgl.startedAtMs, 1500);
  // Pipelines that never resolve: the deadline in page time.
  const stuck = await settleWaterPage({
    page: fakePage({ frameMs: 1000, pendingAt: () => 3 }),
  });
  assert.equal(stuck.timedOut, true);
  assert.equal(stuck.settledAtMs, null);
  assert.equal(stuck.frames, WATER_SETTLE_DEADLINE_MS / 1000 + 1);
});

test("stabilityOf: two captures within the measured repeat band are stable, one channel step more is not", () => {
  const image = (value) => ({
    width: 4,
    height: 4,
    data: new Uint8ClampedArray(64).map((_, i) => (i % 4 === 3 ? 255 : value)),
  });
  assert.deepEqual(WATER_STABILITY, {
    gapMs: 500,
    tolerance: 1,
    maxChangedPx: 0,
  });
  assert.equal(stabilityOf(image(50), image(50)).stable, true);
  assert.equal(stabilityOf(image(50), image(51)).stable, true);
  const moved = stabilityOf(image(50), image(52));
  assert.equal(moved.stable, false);
  assert.equal(moved.changedPx, 16);
  assert.equal(moved.maxDelta, 2);
  // A capture that cannot be compared is never stable, and never throws.
  const unread = stabilityOf(image(50), { width: 4, height: 4, data: [] });
  assert.equal(unread.stable, false);
  assert.equal(typeof unread.reason, "string");
});

test("settleStagedPage settles every staged page but a frame sequence, keeps the receipt on the stage record and answers the NOT RUN reason of a page that did not settle", async () => {
  const page = fakePage({ frameMs: 500 });
  const staged = {};
  const stop = await settleStagedPage({
    page,
    rig: { dials: { globeShow: true } },
    staged,
  });
  assert.equal(stop, null);
  assert.equal(staged.waterSettle.applies, true);
  assert.equal(staged.waterSettle.timedOut, false);
  assert.equal(page.frames(), 4);
  const stuckStaged = {};
  const stuckStop = await settleStagedPage({
    page: fakePage({ frameMs: 2000, pendingAt: () => 1 }),
    rig: { dials: {} },
    staged: stuckStaged,
  });
  assert.equal(stuckStaged.waterSettle.timedOut, true);
  assert.match(stuckStop, /^water-not-settled: /);
  const sequence = fakePage();
  const sequenceStaged = {};
  await settleStagedPage({
    page: sequence,
    rig: { dials: { frameSequence: { captureFrom: "last" } } },
    staged: sequenceStaged,
  });
  assert.equal(sequenceStaged.waterSettle, undefined);
  // A page outside the rule carries no receipt.
  const offStaged = {};
  await settleStagedPage({
    page: fakePage({ enhanced: false }),
    rig: { dials: {} },
    staged: offStaged,
  });
  assert.equal(Object.hasOwn(offStaged, "waterSettle"), false);
  const unreadStaged = {};
  await settleStagedPage({
    page: fakePage({ throws: true }),
    rig: { dials: {} },
    staged: unreadStaged,
  });
  assert.equal(unreadStaged.waterSettle?.unread, true);
  assert.deepEqual(sequence.calls, [], "a frame sequence settles itself");
});

// ---------------------------------------------------------------------------
// The probe
// ---------------------------------------------------------------------------

async function probeRun(name, cells, waterProof, fake = {}) {
  const dir = path.join(TEMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "out");
  const log = { ...p14Log(), evaluated: [] };
  const code = await runProbe(descriptor, {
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
    ],
    launch: async () => makeFakeBrowser(log, { waterProof, ...fake }),
    preflight: async () => ({ ok: true, records: [] }),
  });
  const report = JSON.parse(
    fs.readFileSync(path.join(out, "landing-cells-report.json"), "utf8"),
  );
  const verdicts = report.verdicts ?? report.runtime?.verdicts ?? [];
  return { code, report, log, verdicts };
}

test("the probe settles a staged water page before its startup frames and captures, and a page that does not settle reads NOT RUN water-not-settled", async () => {
  const settled = await probeRun("settled", "E-FFT-column", {
    waterPath: { enhanced: true, globeShow: true },
  });
  const pages = settled.report.pages.filter(
    (record) => record.cell === "E-FFT-column",
  );
  assert.ok(pages.length > 0, "the cell ran");
  for (const record of pages) {
    const receipt = record.stage?.waterSettle;
    assert.equal(receipt?.applies, true, `${record.page} settled`);
    assert.equal(receipt.timedOut, false);
    assert.ok(receipt.settledAtMs - receipt.zeroSinceMs >= WATER_SETTLE_MS);
    // Ruling 6: an epoch-pinned steady page takes the second capture.
    assert.ok(
      record.captureStability?.length > 0,
      `${record.page} second capture`,
    );
    assert.ok(record.captureStability.every((row) => row.stable === true));
  }
  // In call order, the settle's frames come before the startup measure.
  const names = settled.log.evaluated
    .filter((entry) => entry.pageIndex === settled.log.evaluated[0].pageIndex)
    .map((entry) => entry.name);
  const firstSettle = names.indexOf("pageRenderSettleFrame");
  assert.ok(firstSettle >= 0, "the page rendered settle frames");
  const startup = names.findIndex((name) => /startup/i.test(name ?? ""));
  if (startup >= 0) {
    assert.ok(firstSettle < startup, "the settle precedes the startup frames");
  }
  // Stuck pipelines: the deadline, and every verdict of the cell NOT RUN.
  let clock = 0;
  const stuck = await probeRun("stuck", "E-FFT-column", {
    waterPath: { enhanced: true, globeShow: true },
    settleFrame: () => {
      clock += 2000;
      return {
        pageTimeMs: clock,
        pendingBefore: 1,
        pendingAfter: 1,
        available: true,
      };
    },
  });
  const timedOut = stuck.report.pages.filter(
    (record) =>
      record.cell === "E-FFT-column" &&
      record.stage?.waterSettle?.timedOut === true,
  );
  assert.ok(timedOut.length > 0, "a page timed out");
  for (const record of timedOut) {
    assert.match(
      record.notRun ?? "",
      /^water-not-settled: the pipelines did not read 0 pending for 1500 ms of page time within \d+ frames \(60000 ms\)$/,
    );
    assert.equal(
      record.capture ?? null,
      null,
      "no capture of an unsettled page",
    );
  }
  // The renderer check is read before the settle and stays judged; every
  // other verdict of the cell reads an unsettled page and is NOT RUN.
  const cellVerdicts = stuck.verdicts.filter(
    (v) => v.id.startsWith("E-FFT-column:") && !v.id.endsWith(":renderer"),
  );
  assert.ok(cellVerdicts.length > 0, "the cell has verdicts");
  for (const verdict of cellVerdicts) {
    assert.equal(verdict.pass, false, verdict.id);
    assert.equal(verdict.notRun, true, `${verdict.id}: ${verdict.reason}`);
  }
  assert.ok(
    cellVerdicts.some((v) => /water-not-settled/.test(v.reason ?? "")),
    "the reason names the settle",
  );
});

// ---------------------------------------------------------------------------
// Never silent (C7) and the steady pages' second capture (ruling 6)
// ---------------------------------------------------------------------------

test("[rule:settle-never-silent] an unread water path, a settle frame that threw and a WebGPU page settled on the clock alone are NOT RUN", async () => {
  assert.match(
    waterSettleStop({
      applies: false,
      unread: true,
      reason: "the water path could not be read: gone",
    }),
    /^water-path-unread: the water path could not be read: gone$/,
  );
  assert.equal(
    waterSettleStop({ applies: false, reason: "the enhanced ocean is off" }),
    null,
  );
  // The readout is read per frame: missing on two frames, the page settles by
  // the tracker, and a WebGPU page says it could not vouch for those frames.
  const partly = await settleWaterPage({
    page: fakePage({ frameMs: 250, available: (index) => index >= 2 }),
  });
  assert.equal(partly.timedOut, false);
  assert.equal(partly.clockOnlyFrames, 2);
  assert.equal(partly.pendingAvailable, false);
  assert.equal(partly.settledAtMs - partly.zeroSinceMs, 1500);
  assert.match(
    waterSettleStop(partly, { rendererType: "webgpu" }),
    /^water-settle-unread: the WebGPU page's pending pipelines could not be read on 2 of 9 settle frames/,
  );
  assert.equal(waterSettleStop(partly, { rendererType: "webgl" }), null);
  const threw = await settleWaterPage({
    page: fakePage({
      errorAt: (index) => (index === 1 ? "device lost" : undefined),
    }),
  });
  assert.match(
    waterSettleStop(threw, { rendererType: "webgpu" }),
    /^water-settle-render-error: 1 settle frame\(s\) threw \(first: device lost\)$/,
  );
  const clean = await settleWaterPage({ page: fakePage() });
  assert.equal(waterSettleStop(clean, { rendererType: "webgpu" }), null);
});

/** A capture that writes the frame it is given as a PNG in `dir`. */
function pngCapture(dir, frameFor) {
  const names = [];
  return {
    names,
    capture: async (name) => {
      const pixels = frameFor(names.length);
      names.push(name);
      const file = path.join(dir, `${name}.png`);
      fs.writeFileSync(file, Buffer.from(encodeRgbaPng(pixels, 4, 4)));
      return { name, path: file };
    },
  };
}
const grey = (value, odd = null) => {
  const pixels = new Uint8Array(64).fill(value);
  for (let i = 3; i < 64; i += 4) {
    pixels[i] = 255;
  }
  if (odd !== null) {
    pixels[0] = odd;
  }
  return pixels;
};

test("[rule:second-capture] a steady page on an epoch-pinned rig takes a second capture after each capture; one that moved is NOT RUN capture-not-settled", async () => {
  const dir = path.join(TEMP_ROOT, "second-capture");
  fs.mkdirSync(dir, { recursive: true });
  const rig = { dials: { waterSimulationEpoch: "2026-06-21T21:00:00Z" } };
  const settledRecord = () => ({ stage: { waterSettle: { applies: true } } });
  // The same picture again: stable.
  const same = pngCapture(dir, () => grey(80));
  const record = settledRecord();
  const page = fakePage({ frameMs: 250 });
  const capture = withSecondCapture({
    page,
    rig,
    record,
    kind: "capture",
    capture: same.capture,
  });
  const shot = await capture("cell-page");
  assert.equal(shot.name, "cell-page");
  assert.deepEqual(same.names, ["cell-page", "cell-page-stable"]);
  assert.equal(record.captureStability.length, 1);
  assert.equal(record.captureStability[0].stable, true);
  assert.ok(record.captureStability[0].gapMs >= WATER_STABILITY.gapMs);
  assert.equal(record.captureStability[0].frames, 3);
  // The row carries what the verdicts judge it by: the counts within the steady band and the frame's size.
  assert.equal(record.captureStability[0].totalPx, 16);
  assert.equal(record.captureStability[0].tolerance, 1);
  assert.equal(captureStabilityStop(record), null);
  // One pixel two steps brighter in the second capture: moved.
  const moved = pngCapture(dir, (index) =>
    index === 0 ? grey(80) : grey(80, 82),
  );
  const movedRecord = settledRecord();
  await withSecondCapture({
    page: fakePage(),
    rig,
    record: movedRecord,
    kind: "camera-steps",
    capture: moved.capture,
  })("step");
  assert.match(
    captureStabilityStop(movedRecord),
    /^capture-not-settled: the capture "step" and its second capture 500 ms later differ \(1 px beyond 1, max delta 2; the steady band allows 0 of 16 px\)$/,
  );
  // No second capture: a frame sequence, a rig without the pinned epoch, a page outside the settle rule.
  for (const [kind, theRig, theRecord] of [
    ["frame-sequence", rig, settledRecord()],
    ["capture", { dials: {} }, settledRecord()],
    ["capture", rig, { stage: {} }],
  ]) {
    const once = pngCapture(dir, () => grey(80));
    await withSecondCapture({
      page: fakePage(),
      rig: theRig,
      record: theRecord,
      kind,
      capture: once.capture,
    })("x");
    assert.deepEqual(once.names, ["x"]);
    assert.equal(theRecord.captureStability, undefined);
  }
});

test("[rule:second-capture] through the probe: an epoch-pinned page whose two captures differ reads NOT RUN capture-not-settled in every water proof verdict that reads its captures", async () => {
  let shots = 0;
  const moving = await probeRun(
    "moving",
    "E-FFT-lid",
    { waterPath: { enhanced: true, globeShow: true } },
    { screenshotFor: () => makeSmallPng(8, 8, shots++ % 2 === 1) },
  );
  const pages = moving.report.pages.filter(
    (record) => record.cell === "E-FFT-lid",
  );
  assert.ok(pages.length > 0);
  for (const record of pages) {
    assert.ok(
      record.captureStability?.some((row) => row.stable === false),
      record.page,
    );
  }
  const proof = moving.verdicts.filter(
    (v) =>
      v.id.startsWith("E-FFT-lid:") &&
      !/:(stage|renderer|no-unexpected-device-loss)$/.test(v.id),
  );
  assert.ok(proof.length > 0, "the cell has proof verdicts");
  assert.ok(
    proof.every((v) => v.notRun === true && v.pass === false),
    "none judged",
  );
  assert.ok(
    proof.some((v) => /capture-not-settled/.test(v.reason ?? "")),
    "the reason names it",
  );
  // The verdict file reads it on a made record too.
  const made = waterProofReadings([
    {
      cell: "E-FFT-lid",
      renderer: "webgpu",
      run: 0,
      page: "force-red",
      notRun: null,
      stage: { notApplied: [], dials: {} },
      capture: {
        name: "force-red",
        path: "force-red.png",
        width: 8,
        height: 8,
      },
      captureStability: [
        {
          name: "force-red",
          stable: false,
          gapMs: 520,
          changedPx: 3,
          maxDelta: 4,
        },
      ],
    },
  ]);
  assert.ok(
    made.verdicts.some((v) =>
      /capture-not-settled: the capture "force-red"/.test(v.reason ?? ""),
    ),
  );
});
