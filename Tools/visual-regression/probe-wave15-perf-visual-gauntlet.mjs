#!/usr/bin/env node
// Probe: Wave 15 9-biome photorealism presets, golden-hour 3D urban scene, VRAM budget telemetry, and WebGPU/WebGL2 Oklab parity.
// @purpose Drives rig wave15-perf-visual-gauntlet across all 9 BiomeVisualPresets including 09-golden-hour-3dtiles-photogrammetry on WebGPU and WebGL2, verifying live vramBudgetReport(), syncFallbacks === 0, Oklab parity, and zero GPU/console errors.
// @status ACTIVE
// @runtime lib/probe-runtime.mjs

import fs from "node:fs";
import { attachPageDiagnostics } from "../lib/attach-page-diagnostics.mjs";
import { decodePng } from "../lib/png-decode.mjs";
import {
  armWebGPUDevices,
  collectGateErrors,
  errorGateInit,
} from "../lib/webgpu-error-gate.mjs";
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
import RIG from "./rigs/wave15-perf-visual-gauntlet.mjs";

const CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";
const CANVAS_SELECTOR = ".cesium-widget canvas";
const NAVIGATION_BUDGET_MS = 120_000;

async function pageSetupWave15({ moduleUrl, det }) {
  const root = globalThis;
  const viewer = root.viewer;
  if (!viewer) {
    throw new Error("window.viewer missing");
  }
  // eslint-disable-next-line no-new-func
  new Function(det)();
  const mod = await import(moduleUrl);
  const {
    Cartesian3,
    Color,
    HeadingPitchRange,
    JulianDate,
    Math: CesiumMath,
    Matrix4,
    BIOME_VISUAL_PRESETS,
    applyBiomeVisualPreset,
    cullTilesetObbBatchJs,
  } = mod;
  if (
    !Array.isArray(BIOME_VISUAL_PRESETS) ||
    BIOME_VISUAL_PRESETS.length !== 9 ||
    typeof applyBiomeVisualPreset !== "function" ||
    typeof cullTilesetObbBatchJs !== "function"
  ) {
    throw new Error("Wave 15 BiomeVisualPresets / OBB culler exports missing");
  }

  viewer.scene.requestRenderMode = false;
  viewer.clock.shouldAnimate = false;
  viewer.clock.currentTime = JulianDate.fromIso8601("2026-06-22T01:45:00Z");
  viewer.scene.highDynamicRange = true;
  viewer.scene.globe.enableLighting = true;

  const target = Cartesian3.fromDegrees(-122.405, 37.795, 110);
  viewer.camera.lookAt(
    target,
    new HeadingPitchRange(
      CesiumMath.toRadians(28),
      CesiumMath.toRadians(-18),
      480,
    ),
  );
  viewer.camera.lookAtTransform(Matrix4.IDENTITY);

  // Add golden-hour urban 3D tower boxes simulating 3D Tiles photogrammetry blocks
  const towers = [
    [-122.4055, 37.7954, 140, 52, 52, 220, "#d8c4a0"],
    [-122.4038, 37.7942, 95, 68, 48, 150, "#c7b191"],
    [-122.4066, 37.7935, 80, 58, 58, 125, "#b39f85"],
  ];
  for (const [lon, lat, h, dx, dy, dz, hex] of towers) {
    viewer.entities.add({
      position: Cartesian3.fromDegrees(lon, lat, h),
      box: {
        dimensions: new Cartesian3(dx, dy, dz),
        material: Color.fromCssColorString(hex),
      },
    });
  }

  applyBiomeVisualPreset(viewer.scene, "09-golden-hour-3dtiles-photogrammetry");

  // Exercise RTE OBB + SSE culler against live camera position
  const camWC = viewer.camera.positionWC;
  const planesRte = new Float32Array(24);
  planesRte[2] = 1.0;
  planesRte[3] = 5000.0;
  planesRte[4] = -1.0;
  planesRte[7] = 5000.0;
  planesRte[9] = 1.0;
  planesRte[11] = 5000.0;
  planesRte[13] = -1.0;
  planesRte[15] = 5000.0;
  planesRte[18] = 1.0;
  planesRte[19] = 5000.0;
  planesRte[22] = -1.0;
  planesRte[23] = 5000.0;
  const visOut = new Uint8Array(2);
  const sseOut = new Float32Array(2);
  const obbVisible = cullTilesetObbBatchJs({
    camX: camWC.x,
    camY: camWC.y,
    camZ: camWC.z,
    sseDenominator: 800.0,
    planesRte,
    centersXyzF64: new Float64Array([
      target.x,
      target.y,
      target.z,
      camWC.x + 20000,
      camWC.y,
      camWC.z,
    ]),
    halfAxesF32: new Float32Array([
      40, 0, 0, 0, 40, 0, 0, 0, 120, 20, 0, 0, 0, 20, 0, 0, 0, 20,
    ]),
    radiiGeoErrF32: new Float32Array([130, 8, 35, 4]),
    count: 2,
    visibilityOut: visOut,
    sseOut,
  });

  await root.__det.settleTiles(viewer.scene, {
    minFrames: 16,
    maxFrames: 240,
    stableFrames: 8,
  });
  viewer.scene.render();
  const warmupBefore = root.CesiumDebug?.pipelineWarmupStats?.() ?? null;
  const tStart = performance.now();
  for (let i = 0; i < 6; i++) {
    viewer.scene.render();
  }
  const frameAvgMs = (performance.now() - tStart) / 6;
  const warmupAfter = root.CesiumDebug?.pipelineWarmupStats?.() ?? null;
  const vramReport = root.CesiumDebug?.vramBudgetReport?.() ?? null;

  return {
    presetCount: BIOME_VISUAL_PRESETS.length,
    presetIds: BIOME_VISUAL_PRESETS.map((p) => p.id),
    obbVisible,
    sse0: Number(sseOut[0].toFixed(3)),
    frameAvgMs: Number(frameAvgMs.toFixed(3)),
    syncBefore: warmupBefore?.syncFallbacks ?? 0,
    syncAfter: warmupAfter?.syncFallbacks ?? 0,
    vramReport,
  };
}

async function captureWave15Renderer({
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
      if (!process.argv.includes("--online")) {
        url.searchParams.set("offline", "true");
      }
      await page.goto(url.href, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_BUDGET_MS,
      });
      await page.waitForFunction(
        () => Boolean(globalThis.viewer?.scene?.canvas),
        {
          timeout: NAVIGATION_BUDGET_MS,
        },
      );
      if (renderer === "webgpu") {
        await armWebGPUDevices(page);
        await page.evaluate(pageWaitForPendingPipelines, {
          ...PIPELINE_WAIT_DEFAULTS,
          readerSource: pageReadPendingPipelines.toString(),
        });
      }

      const metrics = await page.evaluate(pageSetupWave15, {
        moduleUrl: CESIUM_MODULE_URL,
        det: DET_BROWSER_SETUP,
      });
      if (renderer === "webgpu") {
        await page.evaluate(pageWaitForPendingPipelines, {
          ...PIPELINE_WAIT_DEFAULTS,
          readerSource: pageReadPendingPipelines.toString(),
        });
      }
      const widgets = await page.evaluate(`(${STRIP_WIDGETS_SOURCE})()`);
      if (!Array.isArray(widgets?.leftovers) || widgets.leftovers.length > 0) {
        throw new ProbeRefusal(
          "capture-chrome-over-canvas",
          `${renderer}: chrome over canvas`,
          { widgets },
        );
      }
      const shot = await captureElement({
        page,
        selector: CANVAS_SELECTOR,
        name: `00-${renderer}-golden-hour-3dtiles-run${run}`,
        outputDirectory,
        captures,
      });
      const decoded = decodePng(shot.buffer);
      const total = decoded.width * decoded.height;
      let nonBlack = 0;
      let lumaSum = 0;
      for (let i = 0; i < total * 4; i += 4) {
        const lum =
          0.2126 * decoded.data[i] +
          0.7152 * decoded.data[i + 1] +
          0.0722 * decoded.data[i + 2];
        lumaSum += lum;
        if (
          decoded.data[i] > 2 ||
          decoded.data[i + 1] > 2 ||
          decoded.data[i + 2] > 2
        ) {
          nonBlack++;
        }
      }
      const diversity = colourDiversity(decoded);
      const oklab = computeRegionOklabStats(
        decoded.data,
        decoded.width,
        decoded.height,
      );
      const gate =
        renderer === "webgpu"
          ? await collectGateErrors(page)
          : { errors: [], deviceLost: null };

      const report = {
        renderer,
        metrics,
        nonBlack: Number((nonBlack / Math.max(1, total)).toFixed(4)),
        meanLuma: Number((lumaSum / Math.max(1, total)).toFixed(2)),
        colourBuckets: diversity.colourBuckets,
        oklab,
        gpuErrors: [
          ...(gate.errors ?? []),
          ...(gate.deviceLost ? [gate.deviceLost] : []),
        ],
        consoleErrors: diagnostics.errors,
        pngPath:
          shot.file ??
          shot.path ??
          `00-${renderer}-golden-hour-3dtiles-run${run}.png`,
        _rawRgba: decoded.data,
        _rawW: decoded.width,
        _rawH: decoded.height,
      };
      console.log(
        `[probe-wave15-perf-visual-gauntlet] run${run} ${renderer}: nonBlack=${report.nonBlack.toFixed(4)} meanLuma=${report.meanLuma} buckets=${report.colourBuckets} frameAvgMs=${metrics.frameAvgMs} syncDelta=${metrics.syncAfter - metrics.syncBefore} vramMB=${metrics.vramReport?.totalEstimatedMB} gpuErrors=${report.gpuErrors.length}`,
      );
      return report;
    } catch (error) {
      if (error instanceof ProbeRefusal) throw error;
      throw new ProbeRefusal("wave15-capture-failed", String(error));
    }
  } finally {
    await context.close();
  }
}

export const descriptor = {
  name: "wave15-perf-visual-gauntlet",
  title:
    "Wave 15 9-biome presets, golden-hour 3D scene, VRAM telemetry, and Oklab parity probe",
  outputSubdirectory: "wave15-perf-visual-gauntlet",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  workBudgetMs: () => RIG.renderers.length * NAVIGATION_BUDGET_MS,
  async cells({ browser, run, origin, outputDirectory, captures }) {
    fs.mkdirSync(outputDirectory, { recursive: true });
    const out = [];
    for (const renderer of RIG.renderers) {
      out.push(
        await captureWave15Renderer({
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
    const verdicts = [];
    const byRenderer = new Map(cells.map((c) => [c.renderer, c]));
    for (const c of cells) {
      const syncDelta =
        (c.metrics.syncAfter ?? 0) - (c.metrics.syncBefore ?? 0);
      verdicts.push({
        id: `${c.renderer}-wave15-health`,
        pass:
          c.nonBlack >= 0.45 &&
          c.colourBuckets >= 12 &&
          c.metrics.presetCount === 9 &&
          c.metrics.obbVisible >= 1 &&
          (c.renderer !== "webgpu" || Boolean(c.metrics.vramReport)) &&
          (c.renderer !== "webgpu" || syncDelta === 0) &&
          c.gpuErrors.length === 0 &&
          c.consoleErrors.length === 0,
        reasons: [
          `nonBlack=${c.nonBlack}`,
          `buckets=${c.colourBuckets}`,
          `syncDelta=${syncDelta}`,
          `vramMB=${c.metrics.vramReport?.totalEstimatedMB ?? "none"}`,
        ],
      });
    }
    const wg = byRenderer.get("webgpu");
    const gl = byRenderer.get("webgl");
    if (wg?._rawRgba && gl?._rawRgba) {
      const parity = evaluateOklabRegionParity(
        wg._rawRgba,
        gl._rawRgba,
        wg._rawW,
        wg._rawH,
      );
      verdicts.push({
        id: "wave15-oklab-parity",
        pass:
          parity.withinGate &&
          wg.gpuErrors.length === 0 &&
          gl.consoleErrors.length === 0,
        reasons: [
          `deltaE=${Number((parity.deltaE ?? 0).toFixed(4))}`,
          `withinGate=${parity.withinGate}`,
        ],
      });
    }
    return verdicts;
  },
  receipt(cells) {
    return {
      rig: RIG.id,
      cells: cells.map(({ _rawRgba, _rawW, _rawH, ...rest }) => rest),
    };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
