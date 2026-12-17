import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

// Behaviour of the WebGPU point-cloud eye-dome lighting replay. Under eye-dome
// lighting the point cloud's own draw is turned off and the points are drawn
// again into the off-screen target, and that replay is what reaches the
// screen. These tests pin that the replay of an ordinary point cloud draws
// what its own draw draws: its per-point normal and style buffer is bound, and
// its shader is the point draw shader with the eye-dome target added.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../");
const engineSrc = path.join(root, "packages/engine/Source");

const tsResolvePlugin = {
  name: "cesium-ts-ext",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      const candidateJs = path.resolve(args.resolveDir, args.path);
      if (!fs.existsSync(candidateJs)) {
        const candidateTs = `${candidateJs.slice(0, -3)}.ts`;
        if (fs.existsSync(candidateTs)) {
          return { path: candidateTs };
        }
      }
      return undefined;
    });
  },
};

// The GPU-LOD replay's generated shader module exists only after a build;
// these tests never draw a GPU-LOD cloud, so a stand-in keeps them build-free.
const lodShaderStubPlugin = {
  name: "edl-lod-shader-stub",
  setup(build) {
    build.onResolve({ filter: /PointCloudEDLDepth\.js$/ }, () => ({
      path: "PointCloudEDLDepth.js",
      namespace: "edl-lod-shader-stub",
    }));
    build.onLoad({ filter: /.*/, namespace: "edl-lod-shader-stub" }, () => ({
      contents: 'export default "// GPU-LOD replay shader stand-in";',
      loader: "js",
    }));
  },
};

async function importBundledTs(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(engineSrc, relPath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [lodShaderStubPlugin, tsResolvePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const importEngine = (rel) =>
  import(pathToFileURL(path.join(engineSrc, rel)).href);

const { encodePointCloudEDLReplayDraw } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPointCloudEDLReplay.ts",
);
const { POINT_CLOUD_WGSL } = await importEngine(
  "Renderer/WebGPU/WebGPUPointCloudShaders.ts",
);
const { ShaderDefineExt2 } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);

function fakeDevice() {
  return {
    features: new Set(),
    limits: {},
    createShaderModule: (descriptor) => ({ kind: "module", ...descriptor }),
    createBindGroupLayout: (descriptor) => ({ kind: "bgl", descriptor }),
    createPipelineLayout: (descriptor) => ({ kind: "layout", descriptor }),
    createRenderPipeline: (descriptor) => ({ kind: "pipeline", descriptor }),
    createBindGroup: (descriptor) => ({ kind: "bindGroup", descriptor }),
  };
}

function fakeCache(device) {
  return {
    device,
    colorFormat: "rgba16float",
    depthShaderModule: null,
    depthUniformBGL: null,
    depthEffectsBGL: null,
    depthPipeline: null,
    depthPipelineAux: null,
    lodDepthPipeline: null,
    lodDepthStorageBGL: null,
    depthUniformBindGroups: new WeakMap(),
  };
}

function recordingPass() {
  const calls = [];
  const record =
    (name) =>
    (...args) =>
      calls.push({ name, args });
  return {
    calls,
    encoder: {
      setPipeline: record("setPipeline"),
      setBindGroup: record("setBindGroup"),
      setVertexBuffer: record("setVertexBuffer"),
      draw: record("draw"),
      drawIndirect: record("drawIndirect"),
    },
  };
}

function source(withAux) {
  return {
    uniformBuffer: { id: "uniforms" },
    quadVertexBuffer: { id: "quad" },
    instanceBuffer: { id: "instances" },
    instanceCount: 7,
    effectsBindGroup: { id: "effects" },
    effectsBindGroupLayout: { id: "effects-layout" },
    auxInstanceBuffer: withAux ? { id: "aux" } : null,
  };
}

function replay(withAux) {
  const device = fakeDevice();
  const cache = fakeCache(device);
  const pass = recordingPass();
  encodePointCloudEDLReplayDraw(pass.encoder, cache, source(withAux));
  const pipelines = pass.calls.filter((c) => c.name === "setPipeline");
  assert.equal(pipelines.length, 1, "one pipeline per replayed cloud");
  return { calls: pass.calls, pipeline: pipelines[0].args[0].descriptor };
}

const vertexBuffersBound = (calls) =>
  calls
    .filter((c) => c.name === "setVertexBuffer")
    .map((c) => [c.args[0], c.args[1].id]);

test("eye-dome lighting replays a point cloud with normals or a style with its aux buffer in slot 2", () => {
  const { calls, pipeline } = replay(true);
  assert.deepEqual(vertexBuffersBound(calls), [
    [0, "quad"],
    [1, "instances"],
    [2, "aux"],
  ]);
  assert.equal(
    pipeline.vertex.buffers.length,
    3,
    "the pipeline declares the aux buffer",
  );
  assert.deepEqual(
    pipeline.vertex.buffers[2].attributes.map((a) => a.shaderLocation),
    [4, 5],
  );
  assert.match(pipeline.vertex.module.code, /normalAndSize/);
  const draws = calls.filter((c) => c.name === "draw");
  assert.deepEqual(draws[0].args, [6, 7, 0, 0]);
});

test("eye-dome lighting replays a point cloud without normals or a style with no aux buffer", () => {
  const { calls, pipeline } = replay(false);
  assert.deepEqual(vertexBuffersBound(calls), [
    [0, "quad"],
    [1, "instances"],
  ]);
  assert.equal(pipeline.vertex.buffers.length, 2);
  assert.doesNotMatch(pipeline.vertex.module.code, /normalAndSize/);
});

test("the replay shader is the point draw shader: normal shading, style, clipping and shadows, plus the eye-dome target", () => {
  const { pipeline } = replay(true);
  const code = pipeline.fragment.module.code;
  assert.equal(
    pipeline.vertex.module,
    pipeline.fragment.module,
    "one module for both stages",
  );
  for (const [what, pattern] of [
    ["normal shading", /u\.lightDirAndNormalShading\.w > 0\.5/],
    ["the style colour", /input\.colorAndAlpha \* input\.styleColor/],
    ["points the style hides", /input\.vHidden > 0\.5/],
    ["clipping planes", /pointCloudClipByPlanes\(input\.worldPos\)/],
    ["shadows", /samplePointCloudShadow\(input\.positionEC\)/],
    ["the eye-dome target", /@location\(1\) eyeDepthAndDeviceDepth: vec2<f32>/],
    [
      "the eye-dome target's value",
      /vec2<f32>\(max\(input\.eyeDepth, 1\.0e-4\), fragDepth\)/,
    ],
  ]) {
    assert.match(code, pattern, what);
  }
  assert.deepEqual(
    pipeline.fragment.targets.map((t) => t.format),
    ["rgba16float", "rg32float"],
  );
});

// The eye-dome blocks in the point draw shader, removed by text: the
// `//>>ifdef POINT_CLOUD_EDL_DEPTH` branch dropped and its `//>>else` branch
// kept. The point draw's own module must preprocess to the same text.
function withoutEyeDomeBlocks(source) {
  return source.replace(
    /\/\/>>ifdef POINT_CLOUD_EDL_DEPTH\n[\s\S]*?(?:\/\/>>else\n([\s\S]*?))?\/\/>>endif\n/g,
    (...groups) => groups[1] ?? "",
  );
}

test("the point draw's own module is unchanged by the eye-dome blocks", () => {
  const blocks = POINT_CLOUD_WGSL.match(/\/\/>>ifdef POINT_CLOUD_EDL_DEPTH/g);
  assert.ok(blocks && blocks.length >= 3, "the eye-dome blocks are present");
  const stripped = withoutEyeDomeBlocks(POINT_CLOUD_WGSL);
  assert.doesNotMatch(stripped, /POINT_CLOUD_EDL_DEPTH|eyeDepth/);
  for (const ext2 of [0, ShaderDefineExt2.POINT_CLOUD_HAS_AUX_ATTRS]) {
    assert.equal(
      preprocess(POINT_CLOUD_WGSL, 0, 0, 0, ext2),
      preprocess(stripped, 0, 0, 0, ext2),
      `ext2 ${ext2}`,
    );
  }
});
