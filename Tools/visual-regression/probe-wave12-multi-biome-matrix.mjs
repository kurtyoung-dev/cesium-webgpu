#!/usr/bin/env node
// Probe: Wave 12 8-biome multi-discipline verification matrix on WebGPU and WebGL2.
// @purpose Drives rig wave12-multi-biome-matrix across all 8 canonical biomes on WebGPU and WebGL2, recording Oklab regional parity, warmup syncFallbacks === 0, and zero GPU/console errors across 16 biome captures.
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
  computeRegionOklabStats,
  evaluateOklabRegionParity,
} from "./lib/oklab-region-look-fitter.mjs";
import {
  ProbeRefusal,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import {
  WAVE12_BIOME_STEPS,
  judgeWave12BiomeRecord,
  pageApplyWave12BiomeStep,
  pageSetupWave12Matrix,
} from "./lib/wave12-multi-biome-steps.mjs";
import RIG from "./rigs/wave12-multi-biome-matrix.mjs";

const CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";
const CANVAS_SELECTOR = ".cesium-widget canvas";
const NAVIGATION_BUDGET_MS = 120_000;
const STEP_BUDGET_MS = 60_000;

async function captureWave12Renderer({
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
      const setup = await page.evaluate(pageSetupWave12Matrix, {
        moduleUrl: CESIUM_MODULE_URL,
        det: DET_BROWSER_SETUP,
      });

      const steps = [];
      let gateFrom = 0;
      for (const step of WAVE12_BIOME_STEPS) {
        const state = await page.evaluate(pageApplyWave12BiomeStep, {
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
        const oklabUpper = computeRegionOklabStats(
          image.data,
          image.width,
          image.height,
          {
            x: 0,
            y: 0,
            width: image.width,
            height: Math.floor(image.height * 0.4),
          },
        );
        const oklabLower = computeRegionOklabStats(
          image.data,
          image.width,
          image.height,
          {
            x: 0,
            y: Math.floor(image.height * 0.4),
            width: image.width,
            height: Math.floor(image.height * 0.6),
          },
        );
        const record = {
          step: step.id,
          renderer,
          ...state,
          consoleErrors: diagnostics.errors.map(({ text }) => text),
          frame: {
            nonBlackFraction: diversity.nonBlackFraction,
            colourBuckets: diversity.colourBuckets,
            oklabSkyL: oklabUpper.meanL,
            oklabSurfaceL: oklabLower.meanL,
            oklabFull: computeRegionOklabStats(
              image.data,
              image.width,
              image.height,
            ),
            _rawRgba: image.data,
            _rawW: image.width,
            _rawH: image.height,
          },
          capture: { name: shot.name, sha256: shot.sha256 },
        };
        record.judgement = judgeWave12BiomeRecord(record);
        console.log(
          `[probe-wave12-multi-biome-matrix] run${run} ${renderer} ${step.id}: ${record.judgement.pass ? "PASS" : "FAIL"} buckets=${diversity.colourBuckets} skyL=${oklabUpper.meanL.toFixed(3)} surfL=${oklabLower.meanL.toFixed(3)} syncFallbacks=${state.warmup?.syncFallbacks ?? 0} gpuErrors=${state.gate?.errors?.length ?? 0}`,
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
  name: "wave12-multi-biome-matrix",
  title:
    "Wave 12 8-biome simulation, volumetric plume, ambient probe, and Oklab parity probe",
  outputSubdirectory: "wave12-multi-biome-matrix",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  workBudgetMs: () =>
    RIG.renderers.length *
    (NAVIGATION_BUDGET_MS + WAVE12_BIOME_STEPS.length * STEP_BUDGET_MS),
  async cells({ browser, run, origin, outputDirectory, captures }) {
    const out = [];
    for (const renderer of RIG.renderers) {
      out.push(
        await captureWave12Renderer({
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
    const byRenderer = new Map(cells.map((c) => [c.renderer, c]));
    const wgpuSteps = byRenderer.get("webgpu")?.steps ?? [];
    const wglSteps = byRenderer.get("webgl")?.steps ?? [];
    const oklabParity = [];
    for (let i = 0; i < wgpuSteps.length; i++) {
      const a = wgpuSteps[i];
      const b = wglSteps[i];
      if (a?.frame?._rawRgba && b?.frame?._rawRgba) {
        const p = evaluateOklabRegionParity(
          a.frame._rawRgba,
          b.frame._rawRgba,
          a.frame._rawW,
          a.frame._rawH,
        );
        oklabParity.push({ step: a.step, ...p });
      }
    }
    const cleanCells = cells.map((cell) => ({
      ...cell,
      steps: cell.steps.map((s) => {
        const { _rawRgba, _rawW, _rawH, ...restFrame } = s.frame;
        return { ...s, frame: restFrame };
      }),
    }));
    return { rig: RIG.id, oklabParity, cells: cleanCells };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
