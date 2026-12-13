#!/usr/bin/env node
// Probe: WebGPU pipeline warmup latency telemetry and declarative post-process frame-graph culling/pooling.
// @purpose Drives the default WebGPU globe (rig globe-pipeline-warmup-latency) through HDR + Bloom + FXAA + AutoExposure steps, capturing the scene canvas and verifying zero uncaptured WebGPU errors, bounded latent warmup telemetry, 5-axis transient pool bounds, and AutoExposure dead-pass culling when Tonemap is bypassed.
// @status ACTIVE
// @runtime lib/probe-runtime.mjs

import { attachPageDiagnostics } from "../lib/attach-page-diagnostics.mjs";
import { decodePng } from "../lib/png-decode.mjs";
import { armWebGPUDevices, errorGateInit } from "../lib/webgpu-error-gate.mjs";
import { captureUrlFor } from "./lib/capture.mjs";
import { DET_BROWSER_SETUP } from "./lib/determinism-kit.mjs";
import {
  pageReadPendingPipelines,
  pageWaitForPendingPipelines,
} from "./lib/landing-pipeline-wait.mjs";
import { PIPELINE_WAIT_DEFAULTS } from "./lib/landing-stage-contract.mjs";
import { colourDiversity } from "./lib/metrics/colour-diversity.mjs";
import {
  WARMUP_FRAMEGRAPH_STEPS,
  judgeWarmupStep,
  pageApplyWarmupStep,
  pageSetupWarmupProbe,
} from "./lib/pipeline-warmup-latency-steps.mjs";
import {
  ProbeRefusal,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import RIG from "./rigs/globe-pipeline-warmup-latency.mjs";

const CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";
const CANVAS_SELECTOR = ".cesium-widget canvas";
const STABLE_FRAMES = 24;
const SETTLE_CAP_FRAMES = 1200;

export const WARMUP_PROBE_LIMITS = Object.freeze({
  nonBlackFloor: 0.05,
  minCompileCount: 1,
  maxConcurrentCap: 2,
  maxPoolTextures: 4,
});

const NAVIGATION_BUDGET_MS = 120_000;
const SETTLE_BUDGET_MS = 180_000;
const STEP_BUDGET_MS = 60_000;

function acceptChromeStrip(report, step) {
  if (!Array.isArray(report?.leftovers) || report.leftovers.length > 0) {
    throw new ProbeRefusal(
      "capture-chrome-over-canvas",
      `step ${step}: viewer chrome remained over canvas`,
      { step, widgets: report ?? null },
    );
  }
}

function consoleErrorsSince(diagnostics, from) {
  return [
    ...diagnostics.console.filter((m) => m.type === "error" && m.seq >= from),
    ...diagnostics.errors.filter((m) => m.seq >= from),
  ]
    .sort((a, b) => a.seq - b.seq)
    .map(({ text }) => text);
}

function nextSeq(diagnostics) {
  const all = [...diagnostics.console, ...diagnostics.errors];
  return all.reduce((max, m) => Math.max(max, m.seq + 1), 0);
}

async function captureWarmupSequence({
  browser,
  origin,
  run,
  outputDirectory,
  captures,
}) {
  const context = await browser.newContext({ viewport: { ...RIG.viewport } });
  try {
    const page = await context.newPage();
    const diagnostics = attachPageDiagnostics(page);
    try {
      await page.addInitScript(errorGateInit);
      const url = new URL(captureUrlFor({ rig: RIG, origin }));
      url.searchParams.set("renderer", "webgpu");
      await page.goto(url.href, {
        waitUntil: "networkidle",
        timeout: NAVIGATION_BUDGET_MS,
      });
      await page.waitForFunction(() => !!globalThis.viewer, null, {
        timeout: NAVIGATION_BUDGET_MS,
      });
      const armed = await armWebGPUDevices(page);
      if (!(armed.total > 0)) {
        throw new ProbeRefusal(
          "error-gate-unarmed",
          "the page has no WebGPU device to arm the error gate on",
          armed,
        );
      }
      const settle = await page.evaluate(pageSetupWarmupProbe, {
        moduleUrl: CESIUM_MODULE_URL,
        dials: RIG.dials,
        clock: RIG.clock,
        det: DET_BROWSER_SETUP,
        minFrames: RIG.readiness.frames,
        maxFrames: Math.max(RIG.readiness.frames, SETTLE_CAP_FRAMES),
        stableFrames: STABLE_FRAMES,
      });
      const pipelines = await page.evaluate(pageWaitForPendingPipelines, {
        ...PIPELINE_WAIT_DEFAULTS,
        readerSource: pageReadPendingPipelines.toString(),
      });

      const steps = [];
      let gateFrom = 0;
      for (const step of WARMUP_FRAMEGRAPH_STEPS) {
        const consoleFrom = nextSeq(diagnostics);
        const state = await page.evaluate(pageApplyWarmupStep, {
          tonemapEnabled: step.tonemapEnabled,
          frames: RIG.readiness.frames,
          gateFrom,
        });
        gateFrom = state.gate?.total ?? gateFrom;
        acceptChromeStrip(
          await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`),
          step.id,
        );
        const shot = await captureElement({
          page,
          selector: CANVAS_SELECTOR,
          name: `${String(steps.length).padStart(2, "0")}-${step.id}-run${run}`,
          outputDirectory,
          captures,
        });
        const image = decodePng(shot.buffer);
        const diversity = colourDiversity(image);
        const record = {
          step: step.id,
          expectCulledAutoExposure: step.expectCulledAutoExposure,
          ...state,
          consoleErrors: consoleErrorsSince(diagnostics, consoleFrom),
          frame: {
            nonBlackFraction: diversity.nonBlackFraction,
            colourBuckets: diversity.colourBuckets,
          },
          capture: { name: shot.name, sha256: shot.sha256 },
        };
        record.judgement = judgeWarmupStep(record, WARMUP_PROBE_LIMITS);
        console.log(
          `[probe-pipeline-warmup-latency] run${run} ${step.id}: ${record.judgement.pass ? "PASS" : "FAIL"} compiles=${state.warmup?.compileCount ?? "n/a"} p95=${state.warmup?.compileMsP95 ?? "n/a"}ms pool=${state.frameGraph?.poolAllocatedTextures ?? "n/a"} culled=${state.frameGraph?.lastCulledPasses ?? "n/a"} gpuErrors=${state.gate?.errors.length ?? "n/a"}${record.judgement.reasons.length ? ` - ${record.judgement.reasons.join("; ")}` : ""}`,
        );
        steps.push(record);
      }
      return { run, rig: RIG.id, settle, pipelines, steps };
    } finally {
      diagnostics.detach();
    }
  } finally {
    await context.close();
  }
}

export const descriptor = {
  name: "pipeline-warmup-latency",
  title:
    "WebGPU bounded pipeline warmup latency telemetry and declarative post-process frame-graph verification",
  outputSubdirectory: "pipeline-warmup-latency",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  workBudgetMs: () =>
    NAVIGATION_BUDGET_MS +
    SETTLE_BUDGET_MS +
    WARMUP_FRAMEGRAPH_STEPS.length * STEP_BUDGET_MS,
  async cells({ browser, run, origin, outputDirectory, captures }) {
    return [
      await captureWarmupSequence({
        browser,
        origin,
        run,
        outputDirectory,
        captures,
      }),
    ];
  },
  verdicts(cells) {
    return cells.flatMap((cell) =>
      cell.steps.map((record) => ({
        id: `run${cell.run}-${record.step}`,
        pass: record.judgement.pass,
        reasons: record.judgement.reasons,
      })),
    );
  },
  receipt(cells) {
    return { rig: RIG.id, limits: WARMUP_PROBE_LIMITS, cells };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
