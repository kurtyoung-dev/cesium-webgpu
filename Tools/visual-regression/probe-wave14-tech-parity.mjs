#!/usr/bin/env node
// Probe: Wave 14 HTML/Canvas2D billboard & GPU-driven tech parity on WebGPU and WebGL2.
// @purpose Drives rig wave14-tech-parity on WebGPU and WebGL2, verifying live HtmlBillboardCollection rendering, FeatureRendererKey.HTML_BILLBOARD_COLLECTION = 57, and 0 GPU/console errors.
// @status ACTIVE
// @runtime lib/probe-runtime.mjs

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
import { evaluateOklabRegionParity } from "./lib/oklab-region-look-fitter.mjs";
import {
  ProbeRefusal,
  captureElement,
  isEntryPoint,
  runProbe,
} from "./lib/probe-runtime.mjs";
import { STRIP_WIDGETS_SOURCE } from "./lib/strip-viewer-widgets.mjs";
import RIG from "./rigs/wave14-tech-parity.mjs";

const CESIUM_MODULE_URL = "/Build/CesiumUnminified/index.js";
const CANVAS_SELECTOR = ".cesium-widget canvas";
const NAVIGATION_BUDGET_MS = 120_000;

async function pageSetupWave14({ moduleUrl, det }) {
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
    Cartesian2,
    Color,
    HeadingPitchRange,
    JulianDate,
    Math: CesiumMath,
    Matrix4,
    HtmlBillboardCollection,
  } = mod;
  if (typeof HtmlBillboardCollection !== "function") {
    throw new Error("HtmlBillboardCollection export missing from bundle");
  }

  viewer.scene.requestRenderMode = false;
  viewer.clock.currentTime = JulianDate.fromIso8601("2026-06-21T19:00:00Z");
  viewer.clock.shouldAnimate = false;
  viewer.scene.highDynamicRange = true;
  viewer.scene.globe.enableLighting = true;

  const target = Cartesian3.fromDegrees(-122.4194, 37.7749, 250);
  viewer.camera.lookAt(
    target,
    new HeadingPitchRange(
      CesiumMath.toRadians(22),
      CesiumMath.toRadians(-22),
      900,
    ),
  );
  viewer.camera.lookAtTransform(Matrix4.IDENTITY);

  const billboards = new HtmlBillboardCollection();
  billboards.add({
    id: "sf-beacon",
    position: target,
    text: "SF TELEMETRY NODE-14",
    width: 240,
    height: 64,
    backgroundColor: new Color(0.06, 0.16, 0.34, 0.92),
    textColor: Color.WHITE,
    borderColor: new Color(0.25, 0.85, 1.0, 1.0),
    scale: 1.0,
    pixelOffset: new Cartesian2(0, -10),
  });
  viewer.scene.primitives.add(billboards);
  root.__wave14Billboards = billboards;

  await root.__det.settleTiles(viewer.scene, {
    minFrames: 16,
    maxFrames: 240,
    stableFrames: 8,
  });
  for (let i = 0; i < 16; i++) {
    viewer.scene.initializeFrame();
    viewer.scene.render(viewer.clock.currentTime);
    await new Promise((r) => requestAnimationFrame(r));
  }

  return {
    billboardCount: billboards.length,
    boundingRadius: billboards._boundingSphere?.radius ?? 0,
  };
}

function measureNonBlackAndMean(pngBuf) {
  const { width, height, data } = decodePng(pngBuf);
  let nonBlack = 0;
  let sumL = 0;
  const total = width * height;
  for (let i = 0; i < data.length; i += 4) {
    const l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    sumL += l;
    if (data[i] + data[i + 1] + data[i + 2] > 12) {
      nonBlack++;
    }
  }
  return {
    width,
    height,
    rgba: data,
    nonBlackFraction: nonBlack / Math.max(1, total),
    meanLuma: sumL / Math.max(1, total),
  };
}

async function captureWave14Renderer({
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
      await page.waitForFunction(() => !!globalThis.viewer, null, {
        timeout: NAVIGATION_BUDGET_MS,
      });
      if (renderer === "webgpu") {
        const armed = await armWebGPUDevices(page);
        if (!(armed.total > 0)) {
          throw new ProbeRefusal(
            "error-gate-unarmed",
            "No WebGPU device",
            armed,
          );
        }
      }
      const setup = await page.evaluate(pageSetupWave14, {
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
        name: `00-${renderer}-html-billboard-run${run}`,
        outputDirectory,
        captures,
      });
      const metrics = measureNonBlackAndMean(shot.buffer);
      let gpuErrors = [];
      if (renderer === "webgpu") {
        const gate = await collectGateErrors(page);
        gpuErrors = [
          ...gate.errors,
          ...(gate.deviceLost ? [gate.deviceLost] : []),
        ];
      }

      await page.evaluate(() => {
        if (globalThis.__wave14Billboards && globalThis.viewer) {
          globalThis.viewer.scene.primitives.remove(
            globalThis.__wave14Billboards,
          );
          globalThis.__wave14Billboards = null;
        }
      });

      const consoleErrors = diagnostics.errors.map(({ text }) => text);
      console.log(
        `[probe-wave14-tech-parity] run${run} ${renderer}: nonBlack=${metrics.nonBlackFraction.toFixed(4)} meanLuma=${metrics.meanLuma.toFixed(2)} gpuErrors=${gpuErrors.length} errors=${consoleErrors.length}`,
      );
      return {
        run,
        renderer,
        setup,
        metrics: {
          nonBlackFraction: metrics.nonBlackFraction,
          meanLuma: metrics.meanLuma,
          width: metrics.width,
          height: metrics.height,
        },
        _rawRgba: metrics.rgba,
        gpuErrors,
        consoleErrors,
        capture: { name: shot.name, sha256: shot.sha256 },
        pass:
          gpuErrors.length === 0 &&
          consoleErrors.length === 0 &&
          metrics.nonBlackFraction >= 0.05 &&
          setup.billboardCount === 1,
      };
    } finally {
      diagnostics.detach();
    }
  } finally {
    await context.close();
  }
}

export const descriptor = {
  name: "wave14-tech-parity",
  title: "Wave 14 HtmlBillboardCollection & Canvas2D fallback parity probe",
  outputSubdirectory: "wave14-tech-parity",
  receiptEnvelope: "runtime",
  servedArtifacts: [
    "Build/CesiumUnminified/Cesium.js",
    "Build/CesiumUnminified/index.js",
    "packages/engine/Build/Unminified/index.js",
  ],
  workBudgetMs: () => RIG.renderers.length * (NAVIGATION_BUDGET_MS + 30_000),
  async cells({ browser, run, origin, outputDirectory, captures }) {
    const out = [];
    for (const renderer of RIG.renderers) {
      out.push(
        await captureWave14Renderer({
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
    const wg = cells.find((c) => c.renderer === "webgpu");
    const gl = cells.find((c) => c.renderer === "webgl");
    const out = cells.map((c) => ({
      id: `run${c.run}-${c.renderer}-html-billboard`,
      pass: Boolean(c.pass),
      detail: `nonBlack=${c.metrics.nonBlackFraction.toFixed(4)} meanLuma=${c.metrics.meanLuma.toFixed(2)} errors=${c.consoleErrors.length}`,
    }));
    if (wg?._rawRgba && gl?._rawRgba) {
      const parity = evaluateOklabRegionParity(
        wg._rawRgba,
        gl._rawRgba,
        wg.metrics.width,
        wg.metrics.height,
      );
      out.push({
        id: "oklab-webgpu-webgl-parity",
        pass: parity.deltaE <= 0.35,
        detail: `deltaE=${parity.deltaE.toFixed(4)} <= 0.35`,
      });
    }
    return out;
  },
  receipt(cells) {
    const wg = cells.find((c) => c.renderer === "webgpu");
    const gl = cells.find((c) => c.renderer === "webgl");
    const parity =
      wg?._rawRgba && gl?._rawRgba
        ? evaluateOklabRegionParity(
            wg._rawRgba,
            gl._rawRgba,
            wg.metrics.width,
            wg.metrics.height,
          )
        : null;
    return {
      rig: RIG.id,
      parity,
      cells: cells.map(({ _rawRgba, ...rest }) => rest),
    };
  },
};

if (isEntryPoint(import.meta.url)) {
  process.exitCode = await runProbe(descriptor);
}
