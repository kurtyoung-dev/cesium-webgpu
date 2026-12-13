/**
 * KHR material-extension parity probe — Batch 207+ (wave0).
 * @purpose Loads each KHR material-extension model on both backends in fresh pages; gates renders, GPU errors, and the DOM error panel (shader compile failures)
 * @status ACTIVE
 *
 * Loads each KHR material-extension test model on BOTH backends, renders ~60
 * frames, captures the canvas, and records for each (model, renderer):
 *   (a) renders        — model.ready AND non-black pixels present
 *   (b) gpuErrors      — WebGPU uncaptured/scoped device errors via the gate
 *   (c) renderErrorDom — WebGL/WebGPU "An error occurred while rendering"
 *                        error panel (cesium-widget-errorPanel) present in DOM,
 *                        which is how a shader COMPILE FAILURE surfaces
 *                        (e.g. the WebGL KHR_materials_anisotropy FS bug).
 *
 * The known WebGL anisotropy compile failure is the motivating case: a "fix"
 * that renders pixels but still shows the error panel is NOT clean.
 *
 * Each model is loaded in a FRESH page (fresh viewer + fresh device) so a fault
 * on one model can't poison the gate state of the next.
 *
 * Usage: node Tools/visual-regression/probe-khr-extensions-parity.mjs
 *   PROBE_BASE     (default http://localhost:8134)
 *   PROBE_RENDERER (optional: "webgpu" | "webgl" — default runs both)
 */
import { chromium } from "playwright";
import {
  errorGateInit,
  armWebGPUDevices,
  collectGateErrors,
  attachConsoleErrorGate,
} from "../lib/webgpu-error-gate.mjs";
import fs, { createReadStream } from "fs";
import http from "http";
import path from "path";

const ONLY = process.env.PROBE_RENDERER; // optional single-backend
const OUT = "Tools/visual-regression/output";

const MODELS = [
  "Anisotropy",
  "Clearcoat",
  "Sheen",
  "Specular",
  "Volume",
  "Transmission",
  "Iridescence",
];
const urlFor = (name) =>
  `/Apps/SampleData/models/TestKHRExtensions/TestKhr${name}.gltf`;

const STATIC_MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".gltf": "model/gltf+json",
  ".glb": "model/gltf-binary",
  ".bin": "application/octet-stream",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ktx2": "image/ktx2",
  ".svg": "image/svg+xml",
  ".glsl": "text/plain",
  ".wgsl": "text/plain",
};

async function startStaticServer(rootDir = process.cwd()) {
  const repoRoot = path.resolve(rootDir);
  const server = http.createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
      const rel = urlPath === "/" ? "/index.html" : urlPath;
      const abs = path.resolve(repoRoot, "." + rel);
      if (!abs.startsWith(repoRoot)) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      const stat = await fs.promises.stat(abs).catch(() => null);
      if (!stat || !stat.isFile()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, {
        "content-type":
          STATIC_MIME[path.extname(abs).toLowerCase()] ??
          "application/octet-stream",
        "cache-control": "no-store",
      });
      createReadStream(abs).pipe(res);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

/** Capture one (model, renderer) in a fresh page. */
async function captureOne(baseUrl, renderer, name) {
  const browser = await chromium.launch({
    channel: "msedge",
    headless: true,
    args: ["--enable-unsafe-webgpu"],
  });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const consoleFaults = attachConsoleErrorGate(page);
  await page.addInitScript(errorGateInit);
  await page.goto(
    `${baseUrl}/Apps/CesiumViewer/index.html?renderer=${renderer}`,
    {
      waitUntil: "networkidle",
      timeout: 90000,
    },
  );
  await page.waitForFunction(() => !!window.viewer, { timeout: 90000 });

  // Arm the WebGPU gate as early as the device exists (before draws).
  await armWebGPUDevices(page);

  const info = await page.evaluate(async (modelUrl) => {
    const C = await import("/Build/CesiumUnminified/index.js");
    const v = window.viewer;
    const scene = v.scene;
    // Clean background so model pixels are unambiguous.
    scene.globe.show = false;
    scene.skyBox.show = false;
    scene.skyAtmosphere.show = false;
    scene.backgroundColor = C.Color.BLACK;

    let loadError = null;
    let model = null;
    try {
      const modelMatrix = C.Transforms.eastNorthUpToFixedFrame(
        C.Cartesian3.fromDegrees(-75, 40, 0),
      );
      model = await C.Model.fromGltfAsync({
        url: modelUrl,
        modelMatrix,
        scale: 1.0,
      });
      scene.primitives.add(model);
    } catch (e) {
      loadError = String(e && e.message ? e.message : e);
    }

    if (model) {
      for (let i = 0; i < 600 && !model.ready; i++) {
        try {
          scene.render();
        } catch (e) {
          loadError = `render-throw: ${String(e && e.message ? e.message : e)}`;
          break;
        }
        await new Promise((r) => requestAnimationFrame(r));
      }
      if (model.ready && model.boundingSphere) {
        v.camera.viewBoundingSphere(
          model.boundingSphere,
          new C.HeadingPitchRange(
            0.3,
            -0.35,
            model.boundingSphere.radius * 3.0,
          ),
        );
        v.camera.lookAtTransform(C.Matrix4.IDENTITY);
      }
      for (let i = 0; i < 60; i++) {
        try {
          scene.render();
        } catch (e) {
          loadError =
            loadError ||
            `render-throw: ${String(e && e.message ? e.message : e)}`;
          break;
        }
        await new Promise((r) => requestAnimationFrame(r));
      }
    }

    return {
      ready: !!(model && model.ready),
      loadError,
    };
  }, urlFor(name));

  // Re-arm (device may have been created lazily) + let async faults flush.
  await armWebGPUDevices(page);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  const gate = await collectGateErrors(page);

  // Detect the "An error occurred while rendering" panel (shader compile fail).
  const renderErrorDom = await page.evaluate(() => {
    const panel = document.querySelector(".cesium-widget-errorPanel");
    if (!panel) {
      return null;
    }
    const header = panel.querySelector(".cesium-widget-errorPanel-header");
    const body = panel.querySelector(".cesium-widget-errorPanel-scroll");
    return {
      header: header ? header.textContent.trim() : "(no header)",
      body: body ? body.textContent.trim().slice(0, 600) : "(no body)",
    };
  });

  // Screenshot the canvas + decode for a non-black pixel count.
  await page.evaluate(() => {
    window.viewer.scene.canvas.setAttribute("data-khr", "1");
  });
  const png = await page
    .locator('canvas[data-khr="1"]')
    .screenshot({ type: "png" });
  const stats = await page.evaluate(async (b64) => {
    const blob = await (await fetch(`data:image/png;base64,${b64}`)).blob();
    const bmp = await createImageBitmap(blob);
    const off = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = off.getContext("2d");
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    let nonBlack = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumLuma = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      if (r + g + b > 18) {
        nonBlack++;
        sumR += r;
        sumG += g;
        sumB += b;
        sumLuma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
    }
    const denom = Math.max(1, nonBlack);
    return {
      w: bmp.width,
      h: bmp.height,
      total: d.length / 4,
      nonBlack,
      meanRgb: [
        +(sumR / denom).toFixed(2),
        +(sumG / denom).toFixed(2),
        +(sumB / denom).toFixed(2),
      ],
      meanLuma: +(sumLuma / denom).toFixed(2),
    };
  }, Buffer.from(png).toString("base64"));

  const pngPath = `${OUT}/khr-${name.toLowerCase()}-${renderer}.png`;
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(pngPath, png);

  await browser.close();

  return {
    model: name,
    renderer,
    ready: info.ready,
    loadError: info.loadError,
    nonBlack: stats.nonBlack,
    nonBlackPct: +((100 * stats.nonBlack) / stats.total).toFixed(2),
    meanRgb: stats.meanRgb,
    meanLuma: stats.meanLuma,
    gpuErrors: gate.errors,
    deviceLost: gate.deviceLost,
    armedDevices: gate.armedDevices,
    consoleFaults: consoleFaults.slice(0, 6),
    renderErrorDom,
    pngPath,
  };
}

const ownedServer = process.env.PROBE_BASE ? null : await startStaticServer();
const BASE = process.env.PROBE_BASE || ownedServer.baseUrl;

const renderers = ONLY ? [ONLY] : ["webgpu", "webgl"];
const results = [];
try {
  for (const r of renderers) {
    for (const m of MODELS) {
      process.stderr.write(`[probe] ${r} / ${m} ...\n`);

      const res = await captureOne(BASE, r, m);
      results.push(res);
      process.stderr.write(
        `[probe]   ready=${res.ready} nonBlack=${res.nonBlack} (${res.nonBlackPct}%) ` +
          `luma=${res.meanLuma} gpuErr=${res.gpuErrors.length} domErr=${!!res.renderErrorDom}\n`,
      );
    }
  }
} finally {
  if (ownedServer) {
    await new Promise((resolve) => ownedServer.server.close(resolve));
  }
}

// Verdict per (model,renderer): clean = ready, non-trivial pixels, no GPU
// error, no device loss, no render-error panel, no load error.
const summary = results.map((res) => {
  const clean =
    res.ready &&
    res.nonBlack > 50 &&
    res.meanLuma > 4 &&
    res.gpuErrors.length === 0 &&
    !res.deviceLost &&
    !res.renderErrorDom &&
    !res.loadError;
  return {
    model: res.model,
    renderer: res.renderer,
    clean,
    ready: res.ready,
    nonBlack: res.nonBlack,
    nonBlackPct: res.nonBlackPct,
    meanRgb: res.meanRgb,
    meanLuma: res.meanLuma,
    gpuErrors: res.gpuErrors,
    deviceLost: res.deviceLost,
    renderErrorDom: res.renderErrorDom,
    loadError: res.loadError,
    consoleFaults: res.consoleFaults,
    pngPath: res.pngPath,
  };
});

const parityPairs = [];
if (!ONLY) {
  for (const m of MODELS) {
    const gpu = summary.find((s) => s.model === m && s.renderer === "webgpu");
    const gl = summary.find((s) => s.model === m && s.renderer === "webgl");
    if (gpu && gl) {
      const coverageRatio =
        Math.min(gpu.nonBlack, gl.nonBlack) /
        Math.max(1, Math.max(gpu.nonBlack, gl.nonBlack));
      const lumaDiff = Math.abs(gpu.meanLuma - gl.meanLuma);
      parityPairs.push({
        model: m,
        bothClean: gpu.clean && gl.clean,
        coverageRatio: +coverageRatio.toFixed(3),
        lumaDiff: +lumaDiff.toFixed(2),
      });
    }
  }
}

fs.writeFileSync(
  `${OUT}/khr-extensions-parity-report.json`,
  JSON.stringify({ summary, parityPairs }, null, 2),
);

console.log(JSON.stringify({ summary, parityPairs }, null, 2));

const failures = summary.filter((s) => !s.clean);
const coverageFailures = parityPairs.filter(
  (p) => !p.bothClean || p.coverageRatio < 0.25,
);
if (failures.length === 0 && coverageFailures.length === 0) {
  console.log("KHR PARITY PASS — all extensions render clean on both backends");
} else {
  console.log(
    `KHR PARITY FAIL — ${failures.length} broken, ${coverageFailures.length} coverage mismatches:\n` +
      failures
        .map(
          (f) =>
            `  ${f.model}/${f.renderer}: ` +
            (f.renderErrorDom
              ? `RENDER-ERROR-PANEL("${f.renderErrorDom.header}")`
              : f.loadError
                ? `LOAD-ERROR(${f.loadError})`
                : f.gpuErrors.length
                  ? `GPU-ERROR(${f.gpuErrors[0]})`
                  : f.deviceLost
                    ? `DEVICE-LOST(${f.deviceLost})`
                    : !f.ready
                      ? "NOT-READY"
                      : `BLACK(nonBlack=${f.nonBlack}, luma=${f.meanLuma})`),
        )
        .join("\n"),
  );
}
process.exit(failures.length === 0 && coverageFailures.length === 0 ? 0 : 1);
