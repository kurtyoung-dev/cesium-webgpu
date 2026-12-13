#!/usr/bin/env node
// Probe: Wave 10 regional weather coverage/condensate/formation, zero-repack [t0, t1] GPU time bracket, and WebGPU/WebGL2 column coupling parity.
// @purpose Drives rig globe-cloud-regional-weather on WebGPU and WebGL2 through synoptic baseline, regional storm [t0, t1] activation, and in-bracket clock scrubbing, verifying zero WebGPU errors, zero texture re-uploads on clock scrub, and live precipitation/surface/ocean coupling on both backends.
// @status ACTIVE
// @runtime lib/probe-runtime.mjs

import { attachPageDiagnostics } from "../lib/attach-page-diagnostics.mjs";
import { decodePng } from "../lib/png-decode.mjs";
import { armWebGPUDevices, errorGateInit } from "../lib/webgpu-error-gate.mjs";
import { captureUrlFor } from "./lib/capture.mjs";
import {
  REGIONAL_WEATHER_STEPS,
  judgeRegionalWeatherStep,
  measureSkyCloudFraction,
  measureSkyMeanLuma,
  pageApplyRegionalWeatherStep,
  pageSetupRegionalWeatherProbe,
} from "./lib/cloud-regional-weather-steps.mjs";
import { DET_BROWSER_SETUP } from "./lib/determinism-kit.mjs";
import {
  pageReadPendingPipelines,
  pageWaitForPendingPipelines,
} from "./lib/landing-pipeline-wait.mjs";
import { PIPELINE_WAIT_DEFAULTS } from "./lib/landing-stage-contract.mjs";
import { colourDiversity } from "./lib/metrics/colour-diversity.mjs";
import {
  ProbeRefusal,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import RIG from "./rigs/globe-cloud-regional-weather.mjs";

const CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";
const CANVAS_SELECTOR = ".cesium-widget canvas";
const STABLE_FRAMES = 24;
const SETTLE_CAP_FRAMES = 1200;

export const REGIONAL_WEATHER_PROBE_LIMITS = Object.freeze({
  nonBlackFloor: 0.05,
  minPrecipIntensity: 0.2,
  minSurfaceWetness: 0.2,
  alphaTolerance: 0.05,
  minSkyCloudFraction: 0.03,
  minTemporalSkyLumaDelta: 5.0,
});

const NAVIGATION_BUDGET_MS = 120_000;
const SETTLE_BUDGET_MS = 180_000;
const STEP_BUDGET_MS = 60_000;

function acceptChromeStrip(report, step, extraErrors = []) {
  if (!Array.isArray(report?.leftovers) || report.leftovers.length > 0) {
    throw new ProbeRefusal(
      "capture-chrome-over-canvas",
      `step ${step}: viewer chrome remained over canvas${extraErrors.length ? ` (${extraErrors.join(" | ")})` : ""}`,
      { step, widgets: report ?? null, extraErrors },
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

async function captureRegionalSequenceForRenderer({
  browser,
  origin,
  run,
  renderer,
  outputDirectory,
  captures,
}) {
  const context = await browser.newContext({ viewport: { ...RIG.viewport } });
  try {
    const page = await context.newPage();
    const diagnostics = attachPageDiagnostics(page);
    try {
      if (renderer === "webgpu") {
        await page.addInitScript(errorGateInit);
      }
      const url = new URL(captureUrlFor({ rig: RIG, origin }));
      url.searchParams.set("renderer", renderer);
      await page.goto(url.href, {
        waitUntil: "networkidle",
        timeout: NAVIGATION_BUDGET_MS,
      });
      await page.waitForFunction(() => !!globalThis.viewer, null, {
        timeout: NAVIGATION_BUDGET_MS,
      });
      if (renderer === "webgpu") {
        const armed = await armWebGPUDevices(page);
        if (!(armed.total > 0)) {
          throw new ProbeRefusal(
            "error-gate-unarmed",
            "the page has no WebGPU device to arm the error gate on",
            armed,
          );
        }
      }
      const settle = await page.evaluate(pageSetupRegionalWeatherProbe, {
        moduleUrl: CESIUM_MODULE_URL,
        camera: RIG.camera,
        dials: RIG.dials,
        clock: RIG.clock,
        det: DET_BROWSER_SETUP,
        minFrames: RIG.readiness.frames,
        maxFrames: Math.max(RIG.readiness.frames, SETTLE_CAP_FRAMES),
        stableFrames: STABLE_FRAMES,
      });
      const pipelines =
        renderer === "webgpu"
          ? await page.evaluate(pageWaitForPendingPipelines, {
              ...PIPELINE_WAIT_DEFAULTS,
              readerSource: pageReadPendingPipelines.toString(),
            })
          : null;

      const steps = [];
      let gateFrom = 0;
      let prevUploads = {
        arrayUploads: 0,
        condensateUploads: 0,
        uniformUploads: 0,
      };
      for (const step of REGIONAL_WEATHER_STEPS) {
        const consoleFrom = nextSeq(diagnostics);
        const state = await page.evaluate(pageApplyRegionalWeatherStep, {
          regionalEnabled: step.regionalEnabled,
          clockIso: step.clockIso,
          frames: RIG.readiness.frames,
          gateFrom,
          prevUploads,
          waitForPipelinesSource:
            renderer === "webgpu"
              ? pageWaitForPendingPipelines.toString()
              : null,
          readPipelinesSource:
            renderer === "webgpu" ? pageReadPendingPipelines.toString() : null,
          pipelineWaitDefaults: PIPELINE_WAIT_DEFAULTS,
        });
        gateFrom = state.gate?.total ?? gateFrom;
        if (state.regionalTelemetry) {
          prevUploads = {
            arrayUploads: state.regionalTelemetry.arrayUploads,
            condensateUploads: state.regionalTelemetry.condensateUploads,
            uniformUploads: state.regionalTelemetry.uniformUploads,
          };
        }
        const panelMsg = await page.evaluate(
          () =>
            document
              .querySelector(".cesium-widget-errorPanel-content")
              ?.textContent?.trim() ?? "",
        );
        acceptChromeStrip(
          await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`),
          `${renderer}-${step.id}`,
          [
            ...(panelMsg ? [panelMsg.slice(0, 400)] : []),
            ...consoleErrorsSince(diagnostics, 0).slice(0, 4),
          ],
        );
        const shot = await captureElement({
          page,
          selector: CANVAS_SELECTOR,
          name: `${String(steps.length).padStart(2, "0")}-${renderer}-${step.id}-run${run}`,
          outputDirectory,
          captures,
        });
        const image = decodePng(shot.buffer);
        const diversity = colourDiversity(image);
        const skyCloudFraction = measureSkyCloudFraction(image);
        const skyMeanLuma = measureSkyMeanLuma(image);
        const prevStep = steps.length > 0 ? steps[steps.length - 1] : null;
        const previousSkyMeanLuma =
          prevStep?.regionalEnabled === true
            ? prevStep.frame?.skyMeanLuma
            : undefined;
        const record = {
          step: step.id,
          regionalEnabled: step.regionalEnabled,
          expectZeroReupload: step.expectZeroReupload,
          expectedAlpha: step.expectedAlpha,
          ...state,
          consoleErrors: consoleErrorsSince(diagnostics, consoleFrom),
          frame: {
            nonBlackFraction: diversity.nonBlackFraction,
            colourBuckets: diversity.colourBuckets,
            skyCloudFraction,
            skyMeanLuma,
            ...(typeof previousSkyMeanLuma === "number"
              ? { previousSkyMeanLuma }
              : {}),
          },
          capture: { name: shot.name, sha256: shot.sha256 },
        };
        record.judgement = judgeRegionalWeatherStep(
          record,
          REGIONAL_WEATHER_PROBE_LIMITS,
        );
        console.log(
          `[probe-cloud-regional-weather-parity] run${run} ${renderer} ${step.id}: ${record.judgement.pass ? "PASS" : "FAIL"} arrayUp=${state.regionalTelemetry?.arrayUploads ?? "n/a"} dArray=${state.regionalTelemetry?.arrayUploadsDelta ?? "n/a"} alpha=${state.regionalTelemetry?.temporalAlpha?.toFixed?.(2) ?? "n/a"} skyCloud=${skyCloudFraction.toFixed(4)} precip=${state.coupledWeather?.precipitationKind ?? "n/a"}(${state.coupledWeather?.precipitationIntensity?.toFixed?.(2) ?? "n/a"}) gpuErrors=${state.gate?.errors.length ?? 0}${record.judgement.reasons.length ? ` - ${record.judgement.reasons.join("; ")}` : ""}`,
        );
        steps.push(record);
      }
      return { run, renderer, rig: RIG.id, settle, pipelines, steps };
    } finally {
      diagnostics.detach();
    }
  } finally {
    await context.close();
  }
}

export const descriptor = {
  name: "cloud-regional-weather-parity",
  title:
    "Wave 10 regional weather coverage/condensate/formation, zero-repack [t0, t1] time bracket, and WebGPU/WebGL2 column coupling verification",
  outputSubdirectory: "cloud-regional-weather-parity",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  workBudgetMs: () =>
    RIG.renderers.length *
    (NAVIGATION_BUDGET_MS +
      SETTLE_BUDGET_MS +
      REGIONAL_WEATHER_STEPS.length * STEP_BUDGET_MS),
  async cells({ browser, run, origin, outputDirectory, captures }) {
    const out = [];
    for (const renderer of RIG.renderers) {
      out.push(
        await captureRegionalSequenceForRenderer({
          browser,
          origin,
          run,
          renderer,
          outputDirectory,
          captures,
        }),
      );
    }
    return out;
  },
  verdicts(cells) {
    return cells.flatMap((cell) =>
      cell.steps.map((record) => ({
        id: `run${cell.run}-${cell.renderer}-${record.step}`,
        pass: record.judgement.pass,
        reasons: record.judgement.reasons,
      })),
    );
  },
  receipt(cells) {
    return { rig: RIG.id, limits: REGIONAL_WEATHER_PROBE_LIMITS, cells };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
