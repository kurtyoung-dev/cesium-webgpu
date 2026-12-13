#!/usr/bin/env node
// Probe: Wave 11 post-process realism, surface weathering, and capillary ocean parity on WebGPU and WebGL2.
// @purpose Drives rig wave11-realism-parity on WebGPU and WebGL2 across day (LocalTone, GradeLut, AiryRainbow, snow, wetness) and dusk (SkyGlow, LensRain), asserting zero GPU/console errors and measurable visual deltas.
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
  ProbeRefusal,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import {
  WAVE11_REALISM_STEPS,
  judgeWave11RealismStep,
  measureImageMeanLuma,
  measureSkyBandOptics,
  pageApplyWave11RealismStep,
  pageSetupWave11Realism,
} from "./lib/wave11-realism-steps.mjs";
import RIG from "./rigs/wave11-realism-parity.mjs";

const CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";
const CANVAS_SELECTOR = ".cesium-widget canvas";

export const WAVE11_REALISM_LIMITS = Object.freeze({
  nonBlackFloor: 0.05,
  minColourBuckets: 12,
  minDayDuskLumaDelta: 4.0,
});

const NAVIGATION_BUDGET_MS = 120_000;
const STEP_BUDGET_MS = 60_000;

async function captureWave11Renderer({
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
            "No WebGPU device to arm",
            armed,
          );
        }
      }
      const setup = await page.evaluate(pageSetupWave11Realism, {
        moduleUrl: CESIUM_MODULE_URL,
        camera: RIG.camera,
        dials: RIG.dials,
        clock: RIG.clock,
        det: DET_BROWSER_SETUP,
        minFrames: RIG.readiness.frames,
        maxFrames: 600,
      });

      const steps = [];
      let gateFrom = 0;
      for (const step of WAVE11_REALISM_STEPS) {
        const state = await page.evaluate(pageApplyWave11RealismStep, {
          moduleUrl: CESIUM_MODULE_URL,
          step,
          renderer,
          gateFrom,
        });
        if (renderer === "webgpu") {
          await page.evaluate(pageWaitForPendingPipelines, {
            ...PIPELINE_WAIT_DEFAULTS,
            readerSource: pageReadPendingPipelines.toString(),
          });
        }
        gateFrom = state.gate?.total ?? gateFrom;
        const widgets = await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`);
        if (
          !Array.isArray(widgets?.leftovers) ||
          widgets.leftovers.length > 0
        ) {
          throw new ProbeRefusal(
            "capture-chrome-over-canvas",
            `step ${step.id}: chrome over canvas`,
            { widgets },
          );
        }
        const shot = await captureElement({
          page,
          selector: CANVAS_SELECTOR,
          name: `${String(steps.length).padStart(2, "0")}-${renderer}-${step.id}-run${run}`,
          outputDirectory,
          captures,
        });
        const image = decodePng(shot.buffer);
        const diversity = colourDiversity(image);
        const meanLuma = measureImageMeanLuma(image);
        const skyOptics = measureSkyBandOptics(image);
        const prevDayLuma =
          steps.length > 0 ? steps[0].frame?.meanLuma : undefined;
        const record = {
          step: step.id,
          renderer,
          requireTileset: Boolean(step.requireTileset),
          ...state,
          consoleErrors: diagnostics.errors.map(({ text }) => text),
          frame: {
            nonBlackFraction: diversity.nonBlackFraction,
            colourBuckets: diversity.colourBuckets,
            meanLuma,
            skyMeanChroma: skyOptics.skyMeanChroma,
            skyMeanWarmth: skyOptics.skyMeanWarmth,
            ...(typeof prevDayLuma === "number"
              ? { dayMeanLuma: prevDayLuma }
              : {}),
          },
          capture: { name: shot.name, sha256: shot.sha256 },
        };
        record.judgement = judgeWave11RealismStep(
          record,
          WAVE11_REALISM_LIMITS,
        );
        console.log(
          `[probe-wave11-realism-parity] run${run} ${renderer} ${step.id}: ${record.judgement.pass ? "PASS" : "FAIL"} luma=${meanLuma.toFixed(1)} buckets=${diversity.colourBuckets} skyChroma=${skyOptics.skyMeanChroma.toFixed(1)} skyWarm=${skyOptics.skyMeanWarmth.toFixed(1)} tiles=${state.tilesetLoaded} delit=${state.delitTextureCount} gpuErrors=${state.gate?.errors?.length ?? 0}`,
        );
        steps.push(record);
      }
      return { run, renderer, rig: RIG.id, setup, steps };
    } finally {
      diagnostics.detach();
    }
  } finally {
    await context.close();
  }
}

export const descriptor = {
  name: "wave11-realism-parity",
  title:
    "Wave 11 realism post-process, ocean optics, and surface weathering WebGPU/WebGL2 probe",
  outputSubdirectory: "wave11-realism-parity",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  workBudgetMs: () =>
    RIG.renderers.length *
    (NAVIGATION_BUDGET_MS + WAVE11_REALISM_STEPS.length * STEP_BUDGET_MS),
  async cells({ browser, run, origin, outputDirectory, captures }) {
    const out = [];
    for (const renderer of RIG.renderers) {
      out.push(
        await captureWave11Renderer({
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
    return { rig: RIG.id, limits: WAVE11_REALISM_LIMITS, cells };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
