/**
 * @purpose Pins the WebGPU post-process display tail of a page that sets nothing new to the main line's pass list and formats (main's lists held as literals), and that the context's fuseDisplayTail option restores the fused tail.
 * @status ACTIVE
 *
 * The main line runs every display stage (tonemap, user and library stages,
 * colour grading, custom stages, FXAA) into the intermediate format and ends
 * with one identity blit to the canvas. Display-tail fusion lets the last
 * stage write straight to the canvas instead; under HDR that skips the
 * `rgba16float` round trip and moves pixels by one 8-bit level. It runs only
 * when the pipeline's `_fuseDisplayTail` is set, which the scene renderer
 * copies from the context option `fuseDisplayTail` (default false).
 *
 * The main line's pass list for each tail is a literal below (each stage into
 * the intermediate format, then the identity blit to the canvas); the tree's
 * `executeDisplayTail` runs on a recording host and is compared with it.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  installWebGPUModuleHooks,
  recordingDevice,
} from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(directory, "../..");
const engineWebGPU = resolve(
  repoRoot,
  "packages/engine/Source/Renderer/WebGPU",
);

const { executeDisplayTail } = await import(
  pathToFileURL(resolve(engineWebGPU, "WebGPUPostProcessFrameChain.ts")).href
);
const { WebGPUPostProcessFrameGraph } = await import(
  pathToFileURL(resolve(engineWebGPU, "WebGPUPostProcessFrameGraph.ts")).href
);

const CANVAS = "bgra8unorm";

/**
 * A pipeline host on a recording device. Each executed pass is recorded as
 * `<stage>-><format of the target>`, with the canvas view written `canvas`.
 */
function displayHost({ hdr, stages, fuse }) {
  const { device } = recordingDevice();
  const intermediate = hdr ? "rgba16float" : CANVAS;
  const calls = [];
  const canvasView = { kind: "canvasView", format: CANVAS };
  const target = (view) => (view === canvasView ? "canvas" : view.format);
  const stage = (name) => ({
    name,
    enabled: true,
    pipeline: { kind: "renderPipeline", label: name },
    shaderModule: { kind: "shaderModule" },
    bindGroupLayout: { kind: "bindGroupLayout" },
  });
  const host = {
    _device: device,
    _frameGraph: new WebGPUPostProcessFrameGraph(),
    _fuseDisplayTail: fuse,
    _width: 64,
    _height: 64,
    _intermediateFormat: intermediate,
    _canvasFormat: CANVAS,
    _identityColorMode: 0,
    _sampler: { kind: "sampler" },
    _tonemapStage: stages.includes("Tonemap") ? stage("Tonemap") : null,
    _colorGradingStage: stages.includes("ColorGrading")
      ? stage("ColorGrading")
      : null,
    _fxaaStage: stages.includes("FXAA") ? stage("FXAA") : null,
    _customStages: stages.includes("Custom") ? [stage("Custom")] : [],
    _userStages: [],
    _libraryStages: [],
    _pingView: { kind: "pingView", format: intermediate },
    _pongView: { kind: "pongView", format: intermediate },
    _executeSinglePassStage(encoder, s, source, targetView) {
      calls.push(`${s.name}->${target(targetView)}`);
    },
    _executeCopyStage(encoder, source, targetView) {
      calls.push(`Blit->${target(targetView)}`);
    },
  };
  const sceneView = { kind: "sceneView", format: intermediate };
  return { host, calls, canvasView, sceneView };
}

function runTree(options) {
  const { host, calls, canvasView, sceneView } = displayHost(options);
  executeDisplayTail(host, {}, sceneView, canvasView, null);
  return calls;
}

// Every display-tail shape a page reaches with the main line's options: HDR on
// or off, and each combination of tonemap, colour grading, a custom stage and
// FXAA, with the main line's pass list. E-D-HDR is the first row.
const TAILS = Object.freeze([
  {
    label: "HDR, tonemap only (E-D-HDR)",
    hdr: true,
    stages: ["Tonemap"],
    main: ["Tonemap->rgba16float", "Blit->canvas"],
  },
  {
    label: "HDR, tonemap and FXAA",
    hdr: true,
    stages: ["Tonemap", "FXAA"],
    main: ["Tonemap->rgba16float", "FXAA->rgba16float", "Blit->canvas"],
  },
  {
    label: "HDR, tonemap, grading and FXAA",
    hdr: true,
    stages: ["Tonemap", "ColorGrading", "FXAA"],
    main: [
      "Tonemap->rgba16float",
      "ColorGrading->rgba16float",
      "FXAA->rgba16float",
      "Blit->canvas",
    ],
  },
  {
    label: "HDR, tonemap and a custom stage",
    hdr: true,
    stages: ["Tonemap", "Custom"],
    main: ["Tonemap->rgba16float", "Custom->rgba16float", "Blit->canvas"],
  },
  {
    label: "SDR, nothing enabled",
    hdr: false,
    stages: [],
    main: ["Blit->canvas"],
  },
  {
    label: "SDR, FXAA only",
    hdr: false,
    stages: ["FXAA"],
    main: ["FXAA->bgra8unorm", "Blit->canvas"],
  },
  {
    label: "SDR, grading and FXAA",
    hdr: false,
    stages: ["ColorGrading", "FXAA"],
    main: ["ColorGrading->bgra8unorm", "FXAA->bgra8unorm", "Blit->canvas"],
  },
]);

test("a page that sets nothing new runs the main line's display tail, pass for pass and format for format", () => {
  for (const tail of TAILS) {
    const tree = runTree({ ...tail, fuse: false });
    assert.deepEqual(tree, tail.main, `${tail.label}: display tail`);
  }
});

test("a new post-process pipeline has fusion off", async () => {
  const { WebGPUPostProcessPipeline } = await import(
    pathToFileURL(resolve(engineWebGPU, "WebGPUPostProcessPipeline.ts")).href
  );
  assert.equal(new WebGPUPostProcessPipeline()._fuseDisplayTail, false);
});

test("fuseDisplayTail lets the last stage write straight to the canvas", () => {
  assert.deepEqual(runTree({ hdr: true, stages: ["Tonemap"], fuse: true }), [
    "Tonemap->canvas",
  ]);
  assert.deepEqual(
    runTree({ hdr: true, stages: ["Tonemap", "FXAA"], fuse: true }),
    ["Tonemap->rgba16float", "FXAA->canvas"],
  );
  // With nothing to fuse into, the blit stays.
  assert.deepEqual(runTree({ hdr: false, stages: [], fuse: true }), [
    "Blit->canvas",
  ]);
});
