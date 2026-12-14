/**
 * Pure-Node behaviour spec: the pick pipeline of a polyline Primitive takes the
 * scene's depth-stencil state, as every other pick pipeline does.
 *
 * The pick pass draws into the pick framebuffer, whose depth attachment has the
 * scene's depth format (`getSceneDepthFormat(device)` in
 * `WebGPUPickFramebuffer.ts`). Under the opt-in reverse-Z depth the format is
 * `depth32float-stencil8` and depth compares are flipped, so a pipeline with a
 * literal `depth24plus-stencil8` / `less-equal` state cannot draw into that
 * pass. The real `ensurePolylinePickPipeline` runs against a recording fake
 * device, with the real scene depth configuration (`WebGPUDepthConfig`,
 * `WebGPUDeviceInvalidationBus`).
 *
 * The class: a depth-stencil state handed straight to
 * `device.createRenderPipeline` is resolved by nothing downstream (the central
 * pipeline cache and `descriptorToGPU` resolve the states that pass through
 * them). `DIRECT_DEPTH_STATES` lists every such state under
 * `Renderer/WebGPU`, each with the reason it is right under both depth
 * conventions; one loop asserts that none of them is a literal scene depth
 * format, and the scan must find exactly the listed sites.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPolylinePickDepthStateSpec.mjs
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { installWebGPUTestConstants } from "./installWebGPUTestConstants.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const CORE_DIR = resolve(ENGINE_SOURCE, "Core");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");

const REAL = [
  "defined",
  "WebGPUPrimitivePolylinePick",
  // The pick pipeline, its layouts and its shader module are built through the
  // per-device primitive pipeline cache, which calls the device on a miss.
  "WebGPUPrimitivePipelineCache",
  "WebGPUDepthConfig",
  "WebGPUDeviceInvalidationBus",
  "WebGPUBindGroupLayoutHelpers",
  "WebGPULogDepth",
  "WebGPUShaderDefines",
];

const STUBS = {
  "./WebGPUBuffer.js":
    "export default { createVertexBuffer: () => ({ destroy() {} }) };",
  "./WebGPUDrawCommand.js":
    "export default class WebGPUDrawCommand { constructor(options) { Object.assign(this, options); } }",
  "./WebGPUShaderPreprocessor.js": [
    "export function preprocess(code, defines) { return { code, defines }; }",
    "export function expandIncludes(source) { return source; }",
  ].join("\n"),
  "./WebGPUShaderModule.js":
    "export default { create(options) { return { module: { label: options.label } }; } };",
};

async function loadPick() {
  installWebGPUTestConstants();
  return bundle({
    path: join(WEBGPU_DIR, "__polyline-pick-depth-state.ts"),
    source: [
      'export { ensurePolylinePickPipeline } from "./WebGPUPrimitivePolylinePick.js";',
      'export { getSceneDepthFormat, registerDeviceDepthConfig } from "./WebGPUDepthConfig.js";',
    ].join("\n"),
    real: REAL,
    realDir: CORE_DIR,
    stubSources: STUBS,
  });
}

/** A fake device that records the render pipelines it is asked to build. */
function recordingDevice() {
  const pipelines = [];
  const device = {
    createBindGroupLayout: (d) => ({ label: d.label, entries: d.entries }),
    createBindGroup: (d) => ({ label: d.label }),
    createBuffer: (d) => ({ label: d.label, size: d.size, destroy() {} }),
    createPipelineLayout: (d) => ({ bindGroupLayouts: d.bindGroupLayouts }),
    createRenderPipeline(d) {
      pipelines.push(d);
      return { label: d.label };
    },
    queue: { writeBuffer() {} },
  };
  return { device, pipelines };
}

function buildPickPipeline(ns, device) {
  ns.ensurePolylinePickPipeline(
    device,
    { pickPipelineFormat: "rgba8unorm", _pickLogDepthWriteEnabled: false },
    { useLogDepth: false },
    {},
    "polyline colour appearance source",
    { layout: { arrayStride: 168, stepMode: "vertex", attributes: [] } },
  );
}

test("on the default device the polyline pick pipeline keeps the forward-Z scene depth state", async () => {
  const ns = await loadPick();
  const { device, pipelines } = recordingDevice();
  buildPickPipeline(ns, device);
  assert.equal(pipelines.length, 1, "one pick pipeline is built");
  const state = pipelines[0].depthStencil;
  assert.equal(state.format, "depth24plus-stencil8");
  assert.equal(state.format, ns.getSceneDepthFormat(device));
  assert.equal(state.depthCompare, "less-equal");
  assert.equal(state.depthWriteEnabled, true);
  assert.equal(state.depthBias, undefined);
});

test("on a reverse-Z device the polyline pick pipeline takes the pick framebuffer's depth format and the flipped compare", async () => {
  const ns = await loadPick();
  const { device, pipelines } = recordingDevice();
  ns.registerDeviceDepthConfig(device, {
    depthFormat: "depth32float-stencil8",
    reverseZ: true,
  });
  buildPickPipeline(ns, device);
  assert.equal(pipelines.length, 1, "one pick pipeline is built");
  const state = pipelines[0].depthStencil;
  assert.equal(
    state.format,
    ns.getSceneDepthFormat(device),
    "the pick framebuffer's depth attachment has the scene's depth format",
  );
  assert.equal(state.format, "depth32float-stencil8");
  assert.equal(
    state.depthCompare,
    "greater-equal",
    "reverse-Z flips the pick pipeline's depth compare",
  );
  assert.equal(state.depthWriteEnabled, true);
});

// Every depth-stencil state under Renderer/WebGPU that is handed straight to
// `device.createRenderPipeline(Async)`, by file and format expression, with why
// it is right under both depth conventions.
const DIRECT_DEPTH_STATES = [
  {
    file: "WebGPUEnvironmentalEffectsCompositor.ts",
    format: "depthFormat",
    why: "compare `always`, depth writes off: the same under either convention",
  },
  {
    file: "WebGPUInvertClassification.ts",
    format: "(spread)",
    why: "spreads a base built from getSceneDepthFormat(device) with compare `always`",
  },
  {
    file: "WebGPUInvertClassification.ts",
    format: "(spread)",
    why: "the second stencil pass over the same base",
  },
  {
    file: "WebGPUModelDerivedPipelineBuilders.ts",
    format: '"depth24plus"',
    why: "an offscreen target with its own depth texture, not the scene's",
  },
  {
    file: "WebGPUShadowCastPipelines.js",
    format: '"depth32float"',
    why: "the shadow map's own depth format",
  },
  {
    file: "WebGPUShadowCastPipelines.js",
    format: '"depth32float"',
    why: "the asynchronous twin of the shadow-map pipeline",
  },
  {
    file: "WebGPUSnapFramebuffer.ts",
    format: "getSceneDepthFormat(device)",
    why: "the scene's format, compare `not-equal`: the same under either convention",
  },
  {
    file: "WebGPUVegetationScatterRenderer.ts",
    format: "depthFormat",
    why: "chooses its compare from the device's reverse-Z state itself",
  },
];

const SCENE_DEPTH_LITERALS = new Set([
  '"depth24plus-stencil8"',
  '"depth32float-stencil8"',
]);

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (/\.(js|ts)$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(path);
    }
  }
  return out;
}

/** The name of the call whose argument list most closely encloses `at`. */
function enclosingCall(text, at) {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = text[i];
    if (c === ")" || c === "}" || c === "]") {
      depth++;
    } else if (c === "(" || c === "{" || c === "[") {
      if (depth === 0 && c === "(") {
        const name = /([\w$.]+)\s*$/.exec(text.slice(Math.max(0, i - 80), i));
        return name ? name[1] : "";
      }
      if (depth > 0) {
        depth--;
      }
    }
  }
  return "";
}

function directDepthStates() {
  const found = [];
  for (const path of sourceFiles(WEBGPU_DIR)) {
    const text = readFileSync(path, "utf8").split("\r\n").join("\n");
    for (const match of text.matchAll(/depthStencil\s*:\s*\{/g)) {
      if (
        !/createRenderPipeline(Async)?$/.test(enclosingCall(text, match.index))
      ) {
        continue;
      }
      const body = text.slice(match.index + match[0].length);
      const format = /^\s*\.\.\./.test(body)
        ? "(spread)"
        : (/format\s*:\s*([^,\n]+)/.exec(body)?.[1].trim() ?? "(none)");
      found.push({
        file: relative(WEBGPU_DIR, path).split("\\").join("/"),
        format,
      });
    }
  }
  return found;
}

test("no depth-stencil state handed straight to the device carries a literal scene depth format", () => {
  const key = (s) => `${s.file} ${s.format}`;
  const found = directDepthStates();
  assert.deepEqual(
    found.map(key).sort(),
    DIRECT_DEPTH_STATES.map(key).sort(),
    "every depth-stencil state passed straight to createRenderPipeline is listed, with its reason",
  );
  for (const state of found) {
    assert.ok(
      !SCENE_DEPTH_LITERALS.has(state.format),
      `${state.file}: a literal ${state.format} reaches the device unresolved; wrap it in resolveSceneDepthStencil`,
    );
  }
});
