// globe-surface-gbuffer-slot1.spec.mjs - the globe's scene-framebuffer pipelines write the G-buffer slot.
// @purpose Pins that every WebGPU globe pipeline drawing into the two-target scene framebuffer is created with slot 1 (the rgba16float normal-roughness G-buffer) written in full, as the inline targets the globe built before the shared target helper did, by executing the real selectors down to device.createRenderPipeline.
// @status ACTIVE
//
// THE BEHAVIOUR. `GlobeTerrain.wgsl`'s `fragmentMain`, the three debug entry
// points and the wireframe (which draws `fragmentMain`) emit
// `@location(1) normalRoughness` in every non-capture variant, and consumers
// such as ambient occlusion read the eye-space normal from that attachment. The
// globe therefore declares slot 1 as `{ format: "rgba16float", writeMask: 0xf }`
// wherever it draws into the scene framebuffer, the depth-only variants
// included (they mask slot 0, the scene colour, only). The shared helper
// `makeSceneFBTargets` gives slot 1 a zero mask unless `emitsGBuffer` is set,
// which is right for pipelines whose shaders do not emit it and wrong for these.
//
// WHAT IS REAL. WebGPUGlobeSurfaceRenderer.ts, WebGPUGlobeSurfacePipelines.ts,
// WebGPUGlobeDerivedPassPipelines.ts, WebGPUGlobeSurfaceWireframe.ts,
// WebGPUSceneFBTargetHelpers.ts and the material path run as written; each
// case calls the selector the renderer calls and reads the descriptor the
// recording device was handed by `createRenderPipeline`. With no central cache
// the selectors create the pipeline directly, so the recorded descriptor is
// the one a device would validate.
//
// THE CLASS. Every globe pipeline that draws into the scene framebuffer, one
// row each in `SCENE_FB_CASES`; the capture and pick pipelines draw into other
// passes and are the negative rows.
//
// Run: node --test Tools/visual-regression/globe-surface-gbuffer-slot1.spec.mjs

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readEngineShader } from "./lib/engine-shader-source.mjs";
import { installWebGPUModuleHooks } from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = path.resolve(here, "../../packages/engine/Source");
const load = (rel) => import(pathToFileURL(path.join(engine, rel)).href);

const { WebGPUGlobeSurfaceRenderer } = await load(
  "Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
);
const pipelines = await load("Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts");
const { selectWireframePipeline } = await load(
  "Renderer/WebGPU/WebGPUGlobeSurfaceWireframe.ts",
);
const { WebGPUShaderModuleCache } = await load(
  "Renderer/WebGPU/WebGPUShaderModuleCache.ts",
);
const { DebugFragmentMode } = await load(
  "Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts",
);
const { isSceneFBMrtMode, setSceneFBMrtMode } = await load(
  "Renderer/WebGPU/WebGPUSceneFBTargetHelpers.ts",
);
const { default: Material } = await load("Scene/Material.js");

// MaterialHelpers classifies uniform values against these DOM constructors.
globalThis.HTMLImageElement ??= class HTMLImageElement {};
globalThis.HTMLCanvasElement ??= class HTMLCanvasElement {};
globalThis.ImageBitmap ??= class ImageBitmap {};
globalThis.OffscreenCanvas ??= class OffscreenCanvas {};
globalThis.HTMLVideoElement ??= class HTMLVideoElement {};

const GLOBE_TERRAIN_WGSL = readEngineShader(
  "Shaders/WebGPU/Globe/GlobeTerrain.wgsl",
);

/** The slot-1 target the globe declared inline before the shared helper. */
const GBUFFER_SLOT1 = { format: "rgba16float", writeMask: 0xf };
const SCENE_FORMAT = "bgra8unorm";

/** A real renderer on a recording device; every pipeline it creates is recorded. */
function makeRenderer() {
  const renderer = new WebGPUGlobeSurfaceRenderer();
  const created = [];
  renderer._device = {
    features: new Set(["primitive-index", "clip-distances"]),
    limits: {},
    createShaderModule(descriptor) {
      return { kind: "module", label: descriptor.label ?? "" };
    },
    createBuffer() {
      return { destroy() {} };
    },
    createRenderPipeline(descriptor) {
      created.push(descriptor);
      return { descriptor };
    },
    pushErrorScope() {},
    popErrorScope() {
      return Promise.resolve(null);
    },
    queue: { writeBuffer() {} },
  };
  renderer._pipelineLayout = { kind: "layout" };
  renderer._shaderModuleCache = new WebGPUShaderModuleCache(renderer._device);
  renderer._shaderCode = GLOBE_TERRAIN_WGSL;
  renderer._canvasFormat = SCENE_FORMAT;
  renderer._pickFormat = "rgba8unorm";
  renderer._sampleCount = 1;
  renderer._centralPipelineCache = null;
  return { renderer, created };
}

/** Uncompressed, with normals and web-mercator T (stride 32). */
const G = { q: false, n: true, m: true, stride: 32 };

/**
 * Every globe pipeline that draws into the scene framebuffer, built through
 * the selector the renderer calls. `slot0Mask` is the scene-colour mask the
 * variant keeps (0 for the depth-only variants).
 */
const SCENE_FB_CASES = [
  {
    name: "colour, opaque",
    slot0Mask: 0xf,
    build: (r) => pipelines.selectPipeline(r, G.q, G.n, G.m, false, G.stride),
  },
  {
    name: "colour, blend",
    slot0Mask: 0xf,
    build: (r) => pipelines.selectPipeline(r, G.q, G.n, G.m, true, G.stride),
  },
  {
    name: "colour, quantized",
    slot0Mask: 0xf,
    build: (r) => pipelines.selectPipeline(r, true, G.n, G.m, false, 20),
  },
  {
    name: "colour, no cull (underground)",
    slot0Mask: 0xf,
    build: (r) =>
      pipelines.selectPipeline(
        r,
        G.q,
        G.n,
        G.m,
        false,
        G.stride,
        false,
        false,
        true,
      ),
  },
  {
    name: "colour, geodetic normals",
    slot0Mask: 0xf,
    build: (r) =>
      pipelines.selectPipeline(r, G.q, G.n, G.m, false, 44, false, true),
  },
  {
    name: "colour, clip distances",
    slot0Mask: 0xf,
    build: (r) =>
      pipelines.selectPipeline(r, G.q, G.n, G.m, false, G.stride, true),
  },
  {
    name: "translucent back face",
    slot0Mask: 0xf,
    build: (r) =>
      pipelines.selectTranslucentBackFacePipeline(r, G.q, G.n, G.m, G.stride),
  },
  {
    name: "depth-only back face",
    slot0Mask: 0,
    build: (r) =>
      pipelines.selectDepthOnlyBackFacePipeline(r, G.q, G.n, G.m, G.stride),
  },
  {
    name: "depth-only front face",
    slot0Mask: 0,
    build: (r) =>
      pipelines.selectDepthOnlyFrontFacePipeline(r, G.q, G.n, G.m, G.stride),
  },
  ...[
    ["debug triangulation", "TRIANGULATION"],
    ["debug LOD", "LOD"],
    ["debug normal", "NORMAL"],
  ].map(([name, mode]) => ({
    name,
    slot0Mask: 0xf,
    build: (r) =>
      pipelines.selectDebugFragmentPipeline(
        r,
        DebugFragmentMode[mode],
        G.q,
        G.n,
        G.m,
        false,
        G.stride,
      ),
  })),
  {
    name: "globe material",
    slot0Mask: 0xf,
    build: (r) =>
      r._getOrCreateMaterialPipeline(
        Material.fromType("WaterMask"),
        G.q,
        G.n,
        G.m,
        false,
        G.stride,
        false,
        false,
      )?.pipeline ?? null,
  },
  {
    name: "wireframe",
    slot0Mask: 0xf,
    build: (r) => selectWireframePipeline(r, G.q, G.n, G.m, G.stride),
  },
];

/** Builds one case and returns the descriptor the device was handed. */
function createdDescriptor(testCase) {
  const { renderer, created } = makeRenderer();
  const pipeline = testCase.build(renderer);
  assert.ok(pipeline, `${testCase.name}: a pipeline is created`);
  assert.equal(
    created.length,
    1,
    `${testCase.name}: exactly one createRenderPipeline call`,
  );
  return created[0];
}

test("every globe pipeline that draws into the scene framebuffer writes slot 1 in full, as the globe did before the shared helper", () => {
  assert.equal(isSceneFBMrtMode(), true, "the scene pass starts in MRT mode");
  const rows = [];
  for (const testCase of SCENE_FB_CASES) {
    const descriptor = createdDescriptor(testCase);
    const targets = descriptor.fragment.targets;
    assert.equal(targets.length, 2, `${testCase.name}: two scene targets`);
    assert.equal(targets[0].format, SCENE_FORMAT, `${testCase.name}: slot 0`);
    assert.equal(
      targets[0].writeMask ?? 0xf,
      testCase.slot0Mask,
      `${testCase.name}: the slot-0 mask`,
    );
    assert.deepEqual(
      { format: targets[1].format, writeMask: targets[1].writeMask ?? 0xf },
      GBUFFER_SLOT1,
      `${testCase.name}: slot 1 is the G-buffer, written in full`,
    );
    rows.push(testCase.name);
  }
  assert.equal(rows.length, SCENE_FB_CASES.length);
  assert.equal(rows.length, 14, "the class has fourteen rows");
});

test("negative rows: the capture and pick pipelines draw into other passes and declare no G-buffer slot", () => {
  {
    const { renderer, created } = makeRenderer();
    const pipeline = pipelines.selectCapturePipeline(
      renderer,
      G.q,
      G.n,
      G.m,
      G.stride,
      "rgba16float",
    );
    assert.ok(pipeline, "the capture pipeline is created");
    const targets = created.at(-1).fragment.targets;
    assert.deepEqual(
      targets.map((t) => t.format),
      ["rgba16float"],
      "capture: one cube-face target",
    );
  }
  {
    const { renderer, created } = makeRenderer();
    const pipeline = pipelines.selectPickPipeline(
      renderer,
      G.q,
      G.n,
      G.m,
      G.stride,
    );
    assert.ok(pipeline, "the pick pipeline is created");
    const formats = created
      .at(-1)
      .fragment.targets.filter(Boolean)
      .map((t) => t.format);
    assert.deepEqual(formats, ["rgba8unorm"], "pick: the pick target alone");
  }
});

test("the one-target topology (the attachment-demand registry's, off unless forced) drops slot 1 for the globe as for every helper consumer", (t) => {
  t.after(() => setSceneFBMrtMode(true));
  setSceneFBMrtMode(false);
  const descriptor = createdDescriptor(SCENE_FB_CASES[0]);
  assert.deepEqual(
    descriptor.fragment.targets.map((target) => target.format),
    [SCENE_FORMAT],
  );
});
