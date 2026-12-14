// globe-pipeline-prewarm.spec.mjs — browser-free contract for WHEN the globe's
// first-frame pipeline variants are pre-cooked, and for the cache key they are
// cooked under. Pure Node: no browser, no GPU, no build.
//
// @purpose Replays the runtime MSAA sample-count sequencing a context and its scene renderer produce, and requires the globe's first pipeline requests to be served by the warm rather than compiled on the render path.
// @status ACTIVE
//
// ── WHAT THIS IS ABOUT ──────────────────────────────────────────────────────
//
// A globe pipeline bakes the scene target's colour format and its MSAA sample
// count, and the sample count lands in TWO places the central pipeline cache
// keys on: the descriptor name (`, samples=N`) and `multisample.count`. A
// context's sample count is its own default until the scene renderer writes the
// scene's requested count at the top of the first frame — 1 at init against a
// default scene's 4 — so a warm placed at context init produces pipelines under
// a key nothing ever asks for. Cached, counted as created, and never served.
//
// That is not hypothetical: it is what an earlier init-time warm did, and the
// spec that covered it could not see the defect because it handed the warm and
// the request the same sample count. Both sides agreed by construction, so the
// test certified the brief instead of the runtime.
//
// This file therefore replays the asymmetry rather than assuming it away:
//
//   * `context._msaaSamples` comes from a REAL `WebGPUContext` instance's own
//     field initialiser — executed, not copied.
//   * the first-frame value comes from the REAL `WebGPUSceneRenderer`
//     `prepareFrame`, computed from a scene-shaped object the way a viewer's
//     `Scene` presents itself.
//   * the warm is reached exactly as production reaches it — through the seam at
//     the end of `prepareFrame`, its dynamic import, and the device-keyed
//     renderer the context's init-time warm created.
//   * the request is `selectPipeline`, driven with the argument shape
//     `createTileCommands` uses, through the REAL central cache.
//
// A test that cannot fail for the original reason is not a test, so E2 runs the
// removed shape — warm at init — and REQUIRES nothing to be served.
//
// ── WHAT IS MIRRORED RATHER THAN EXECUTED, AND WHY ──────────────────────────
//
// Two things. Both are named here rather than hidden, and both are guarded.
//
//   1. The `WebGPUContext` CONSTRUCTOR BODY is neutralised once it has stored
//      its canvas and options, so a context can be constructed without a
//      canvas, a device or a WebGL compatibility stub. The options are kept
//      because real getters read them: `prewarmGlobeRendererEnabled`, which
//      the globe's tile-provider seam consults before it warms, reads
//      `_options`. Class FIELD INITIALISERS still run — they are where
//      `_msaaSamples`, `_sceneColorFormat` and `_logDepthWriteEnabled` come
//      from — and every getter read here (`fragmentDepth`,
//      `scenePipelineFormat`, `webgpuPipelineCache`) is the real one on the real
//      prototype.
//
//   2. The four lines `createTileCommands` runs on its first frame, where the
//      scene-format generation differs and the renderer adopts the context's
//      colour format, sample count and log-depth state and clears its local
//      cache. Driving the real block needs a whole tile fixture. The mirror's
//      INPUTS are the real context, E5b pins the mirror against the real source
//      so a drift fails loudly, and E4 flips one mirrored input to prove the
//      cache key reads it.
//
// Run: node --test Tools/visual-regression/globe-pipeline-prewarm.spec.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";

// WebGPU enum bitmask constants used by initialize() helpers when running in Node.
globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x0001,
  COPY_DST: 0x0002,
  TEXTURE_BINDING: 0x0004,
  STORAGE_BINDING: 0x0008,
  RENDER_ATTACHMENT: 0x0010,
};
globalThis.GPUShaderStage ??= {
  VERTEX: 0x0001,
  FRAGMENT: 0x0002,
  COMPUTE: 0x0004,
};
globalThis.GPUColorWrite ??= {
  RED: 0x0001,
  GREEN: 0x0002,
  BLUE: 0x0004,
  ALPHA: 0x0008,
  ALL: 0x000f,
};

const directory = dirname(fileURLToPath(import.meta.url));
const engineSource = resolve(directory, "../../packages/engine/Source");
const engineWebGPU = resolve(engineSource, "Renderer/WebGPU");
const engineScene = resolve(engineSource, "Scene");
const engineRenderer = resolve(engineSource, "Renderer");
const engineCore = resolve(engineSource, "Core");

const GLOBE_RENDERER_FAMILY = [
  resolve(engineWebGPU, "WebGPUGlobeSurfaceRenderer.ts"),
  resolve(engineWebGPU, "WebGPUGlobeTilePassBatcher.ts"),
  resolve(engineWebGPU, "WebGPUGlobeTileFramePrep.ts"),
];
const TERRAIN_ENCODING_PATH = resolve(engineCore, "TerrainEncoding.js");
const TERRAIN_FILL_MESH_PATH = resolve(engineScene, "TerrainFillMesh.js");
const HEIGHTMAP_TERRAIN_DATA_PATH = resolve(
  engineCore,
  "HeightmapTerrainData.js",
);
const SCENE_PATH = resolve(engineScene, "Scene.js");

/**
 * Reads a source file and normalises its line terminators, so anchors in this
 * file match regardless of the checkout's autocrlf setting.
 *
 * @param {string} path Absolute path to read.
 * @returns {Promise<string>} LF-normalised source.
 */
async function readSource(path) {
  return (await readFile(path, "utf8")).split("\r\n").join("\n");
}

const GLOBE_RENDERER_SOURCE = (
  await Promise.all(GLOBE_RENDERER_FAMILY.map((p) => readSource(p)))
).join("\n");
const TERRAIN_ENCODING_SOURCE = await readSource(TERRAIN_ENCODING_PATH);
const TERRAIN_FILL_MESH_SOURCE = await readSource(TERRAIN_FILL_MESH_PATH);
const HEIGHTMAP_TERRAIN_DATA_SOURCE = await readSource(
  HEIGHTMAP_TERRAIN_DATA_PATH,
);
const SCENE_SOURCE = await readSource(SCENE_PATH);

// One synthetic entry so the context, the scene renderer, the globe renderer,
// the pipeline factory, the shader-module cache and the central cache all come
// from a SINGLE module graph. Two bundles would give the warm and the request
// two copies of the module cache, and the shader-identity fold in the cache key
// would then separate keys that are one key at runtime — the test would pass or
// fail for a reason the harness invented.
const ENTRY_PATH = resolve(engineWebGPU, "__globe-pipeline-prewarm.ts");
const ENTRY_SOURCE = [
  'export { WebGPUContext } from "./WebGPUContext.js";',
  'export { WebGPUSceneRenderer } from "./WebGPUSceneRenderer.js";',
  'export { WebGPUGlobeSurfaceRenderer } from "./WebGPUGlobeSurfaceRenderer.js";',
  "export {",
  "  selectPipeline,",
  "  DEFAULT_GLOBE_PIPELINE_PREWARM,",
  '} from "./WebGPUGlobeSurfacePipelines.js";',
  'export { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";',
  'export { isWebGPULogDepthActive } from "./WebGPULogDepth.js";',
  "export {",
  "  warmUpGlobeRenderer,",
  "  warmUpGlobePipelines,",
  "  warmUpGlobePipelinesAhead,",
  '} from "../../Scene/GlobeSurfaceTileProviderRendering.js";',
  'export { default as FeatureRendererKey } from "../FeatureRendererKey.js";',
  "",
].join("\n");

// Everything the warm and the request both touch is real. `GraphicsContext` is
// real because a stubbed base class turns `super()` into a Proxy and the derived
// field initialisers then land on it rather than on the instance — which would
// silently replace the very value under test.
const REAL = [
  "WebGPUGlobeSurfacePipelines.ts",
  "WebGPUGlobeSurfaceWarmup.ts",
  "GlobeSurfacePipelineWarmup.ts",
  "WebGPUGlobeSurfacePipelineKey.ts",
  "WebGPUGlobeSurfaceOceanTiers.ts",
  "WebGPUGlobeSurfaceLayouts.ts",
  "WebGPUGlobeSurfaceShaders.ts",
  "WebGPUGlobeSurfaceTypes.ts",
  "WebGPUShaderModuleCache.ts",
  "WebGPUShaderPreprocessor.ts",
  "WebGPUShaderDefines.ts",
  "WebGPURenderPipelineCache.ts",
  "WebGPUDeviceInvalidationBus.ts",
  "WebGPUDepthConfig.ts",
  "AsyncResourceMonitor.ts",
  "WebGPUGlobeSurfaceRenderer.ts",
  "WebGPULogDepth.ts",
  "WebGPUContext.ts",
  "GraphicsContext.ts",
  "WebGPUSceneRenderer.ts",
  "WebGPUSceneRendererEnsureResources.ts",
  // The sample count and the colour format of the scene target: the first
  // frame and the warm at globe attach both take them from here.
  "WebGPUSceneFramebuffer.ts",
  "WebGPUSceneFBTargetHelpers.ts",
  "WebGPUAttachmentDemandRegistry.ts",
  "GlobeSurfaceTileProviderRendering.js",
  "FeatureRendererKey.js",
  "Pass.js",
  "SceneMode.js",
  "defined.js",
  // The attach-time warm asks whether the camera's frustum is one of these; a
  // stubbed class would answer for every object.
  "OrthographicFrustum.js",
  "OrthographicOffCenterFrustum.js",
];

// esbuild resolves in parallel, so a stub can be materialised before the real
// file that imports the most from it is loaded. Naming the big importers here
// makes the stub surface deterministic instead of order-dependent.
const PRESEED = [
  resolve(engineWebGPU, "WebGPUContext.ts"),
  resolve(engineWebGPU, "WebGPUSceneRenderer.ts"),
  resolve(engineWebGPU, "WebGPUGlobeSurfaceRenderer.ts"),
  resolve(engineWebGPU, "WebGPUGlobeSurfacePipelines.ts"),
  resolve(engineWebGPU, "WebGPURenderPipelineCache.ts"),
  resolve(engineRenderer, "GraphicsContext.ts"),
  resolve(engineScene, "GlobeSurfaceTileProviderRendering.js"),
];

// See "WHAT IS MIRRORED" above. The `if` keeps the parameter used, so the
// neutralised constructor still reads as a function of its arguments. The
// constructor's own options assignment runs before the early return.
const NEUTRALISE_CONTEXT_CONSTRUCTOR = {
  basename: "WebGPUContext.ts",
  label: "context-constructor-body-neutralised",
  mutate: (source) =>
    source.replace(
      "    this._canvas = canvas;\n    this._options = options;",
      "    this._canvas = canvas;\n    this._options = options;\n    if (canvas === undefined) {\n      return;\n    }\n    return;",
    ),
};

// A minimal but syntactically real WGSL body, with no `//>>ifdef` directives, so
// the preprocessor passes it through unchanged and the module cache keys purely
// on (sourceId, defines).
const FAKE_WGSL =
  "@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }\n";

/**
 * A device fake with the surface the globe renderer's `initialize`, the shader
 * cache and the central pipeline cache touch. Every created object is a fresh
 * identity, which is what lets a test assert that the pipeline a request was
 * served IS the one the warm built.
 *
 * @returns {object} The fake device plus its call logs.
 */
function makeFakeDevice() {
  const shaderModules = [];
  const pipelines = [];
  const device = {
    limits: { maxSampledTexturesPerShaderStage: 32 },
    features: new Set(),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
    createShaderModule(descriptor) {
      const module = { __kind: "shader", label: descriptor.label };
      shaderModules.push(module);
      return module;
    },
    createRenderPipeline(descriptor) {
      const pipeline = { __kind: "pipeline", label: descriptor.label };
      pipelines.push(pipeline);
      return pipeline;
    },
    createRenderPipelineAsync(descriptor) {
      const pipeline = { __kind: "pipeline", label: descriptor.label };
      pipelines.push(pipeline);
      return Promise.resolve(pipeline);
    },
    createBindGroupLayout() {
      return { __kind: "bindGroupLayout" };
    },
    createPipelineLayout() {
      return { __kind: "pipelineLayout" };
    },
    createSampler() {
      return { __kind: "sampler" };
    },
    createTexture() {
      return {
        __kind: "texture",
        createView: () => ({ __kind: "textureView" }),
        destroy() {},
      };
    },
    createBuffer() {
      return { __kind: "buffer", destroy() {} };
    },
    pushErrorScope() {},
    popErrorScope() {
      return Promise.resolve(null);
    },
  };
  return { device, shaderModules, pipelines };
}

/**
 * Yields to the event loop until the cache has finished creating `count`
 * pipelines, and fails rather than letting a later assertion read a half-built
 * cache and report a mismatch that is really a race.
 *
 * @param {object} cache The central pipeline cache.
 * @param {number} count How many creations to wait for.
 * @param {string} what What is being waited on, for the failure message.
 */
async function settle(cache, count, what) {
  for (let i = 0; i < 200; i++) {
    if (cache.getStats().created >= count) {
      return;
    }
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.fail(
    `${what}: the cache never finished ${count} creations ` +
      `(created ${cache.getStats().created})`,
  );
}

/**
 * Yields a fixed number of times, for the legs that must show that nothing
 * happened. A count rather than a condition, because there is no condition to
 * wait for — only the absence of one.
 */
async function drain() {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

/**
 * Builds a context, a globe renderer and a scene renderer the way a WebGPU
 * viewer's boot does, and stops just before the first frame.
 *
 * `warmUpGlobeRenderer` is the context's own init-time warm: it constructs the
 * device-keyed renderer through the registered feature-renderer descriptor and
 * runs the real `initialize`. The RendererClass registered here is a subclass
 * that records the instance, because the WeakMap holding it is module-private —
 * construction, initialization and every later lookup are the production ones.
 *
 * @param {Record<string, unknown>} namespace The bundled namespace.
 * @returns {object} The context, renderer, scene renderer and device.
 */
function boot(namespace) {
  const { device, shaderModules, pipelines } = makeFakeDevice();
  const context = new namespace.WebGPUContext({}, {});
  context._device = device;
  // `warmUpGlobeRenderer` reads this before falling back to
  // `navigator.gpu.getPreferredCanvasFormat()`, which does not exist in Node.
  context.canvasFormat = "bgra8unorm";

  let renderer = null;
  class CapturingGlobeRenderer extends namespace.WebGPUGlobeSurfaceRenderer {
    constructor(...args) {
      super(...args);
      renderer = this;
    }
  }
  context.registerFeatureRenderer(namespace.FeatureRendererKey.GLOBE_SURFACE, {
    RendererClass: CapturingGlobeRenderer,
    getShaderCode: () => FAKE_WGSL,
  });
  namespace.warmUpGlobeRenderer(context);

  const sceneRenderer = new namespace.WebGPUSceneRenderer();
  // The scene framebuffer reports the colour format the scene target settled
  // on. Supplied rather than allocated: the real one needs a device that can
  // create textures with real formats. This is the SDR case, where the scene
  // target takes the canvas format.
  sceneRenderer._sceneFramebuffer = {
    update() {},
    colorFormat: "bgra8unorm",
  };
  context._canvas = { width: 1024, height: 640 };

  return { context, renderer, sceneRenderer, device, shaderModules, pipelines };
}

/**
 * A scene-shaped object with the fields `prepareFrame` and the warm read.
 *
 * @param {number} msaaSamples The scene's requested sample count.
 * @param {boolean} [withGlobe] Whether the scene has a globe.
 * @returns {object} The scene-shaped object.
 */
function makeScene(msaaSamples, withGlobe = true) {
  return {
    msaaSamples,
    taaEnabled: false,
    globe: withGlobe ? { enableEnhancedOcean: false } : undefined,
    // A default viewer resolves log depth ON: `Scene.defaultLogDepthBuffer` is
    // true, a WebGPU context's `fragmentDepth` is true, and a default camera's
    // frustum is perspective. E1 asserts that through the real gate rather than
    // trusting this literal.
    frameState: { useLogDepth: true },
  };
}

/**
 * Replays the adoption `createTileCommands` performs on its first frame, when
 * the renderer's scene-format generation differs from the context's: it takes
 * the context's colour format and sample count, resolves the log-depth gate,
 * and clears the renderer-local pipeline cache.
 *
 * Every value is re-derived from the context, NOT read back off the prewarm, so
 * the request side shares no state with the warm and an agreement between them
 * is a fact about the cache key rather than about this function.
 *
 * @param {Record<string, unknown>} namespace The bundled namespace.
 * @param {object} renderer The globe renderer.
 * @param {object} context The context.
 * @param {object} frameState The frame state.
 * @param {number} [sampleCountOverride] Request-side sample count, for E4.
 */
function adoptSceneTargetAsATileWould(
  namespace,
  renderer,
  context,
  frameState,
  sampleCountOverride,
) {
  // The lazy central-cache capture the same method performs, under the same
  // `if (!this._centralPipelineCache)` guard: a globe that already has one
  // keeps it. Without this line a renderer with no cache falls back to
  // synchronous creation and every request looks served.
  renderer._centralPipelineCache =
    renderer._centralPipelineCache ?? context.webgpuPipelineCache ?? null;
  renderer._canvasFormat =
    context.scenePipelineFormat ?? renderer._canvasFormat;
  renderer._sampleCount = sampleCountOverride ?? context._msaaSamples ?? 1;
  renderer._logDepthEnabled = namespace.isWebGPULogDepthActive(
    context,
    frameState,
  );
  renderer._pipelineCache.clear();
}

/**
 * Requests one variant the way the opaque first colour pass of a tile does:
 * cull back, no clip distances, no geodetic surface normals, not a subsequent
 * imagery pass and not a translucent globe.
 *
 * @param {Record<string, unknown>} namespace The bundled namespace.
 * @param {object} renderer The globe renderer.
 * @param {object} variant One `DEFAULT_GLOBE_PIPELINE_PREWARM` entry.
 * @returns {object|null} The pipeline, or null while it is still cooking.
 */
function requestPipelineAsATileWould(namespace, renderer, variant) {
  return namespace.selectPipeline(
    renderer,
    variant.isQuantized,
    variant.hasNormals,
    variant.hasWebMercatorT,
    false,
    variant.strideBytes,
    false,
    false,
    false,
  );
}

/**
 * Runs every prewarm variant through the request path and reports, per variant,
 * whether the central cache served it synchronously.
 *
 * @param {Record<string, unknown>} namespace The bundled namespace.
 * @param {object} renderer The globe renderer.
 * @param {object} cache The central cache.
 * @returns {object} The per-variant results and the hit delta.
 */
function requestFirstFrameVariants(namespace, renderer, cache) {
  const before = { ...cache.getStats() };
  const served = [];
  for (const variant of namespace.DEFAULT_GLOBE_PIPELINE_PREWARM) {
    const pipeline = requestPipelineAsATileWould(namespace, renderer, variant);
    served.push([variant.label, pipeline !== null, pipeline]);
  }
  const after = cache.getStats();
  return { served, hitDelta: after.hits - before.hits };
}

/**
 * Bundles the acceptance graph, optionally through extra source mutations.
 *
 * @param {Array} [extraOverrides] Rewrites applied to real dependencies.
 * @returns {Promise<Record<string, unknown>>} The module namespace.
 */
function importPrewarmGraph(extraOverrides = []) {
  return bundle({
    path: ENTRY_PATH,
    source: ENTRY_SOURCE,
    real: REAL,
    preseed: PRESEED,
    overrides: [NEUTRALISE_CONTEXT_CONSTRUCTOR, ...extraOverrides],
  });
}

/**
 * The MSAA sample count a `Scene` gives itself when the caller names none,
 * read out of the real `Scene.js` line rather than copied. A change to that
 * default therefore moves this spec with it instead of leaving a stale literal
 * behind, and a change to the SHAPE of the line fails loudly rather than
 * silently reverting to a guess.
 *
 * @returns {number} The default.
 */
function sceneMsaaSamplesDefault() {
  const match = SCENE_SOURCE.match(
    /this\._msaaSamples = options\.msaaSamples \?\? (\d+);/,
  );
  assert.ok(
    match,
    "Scene.js no longer takes its sample count from an " +
      "`options.msaaSamples ?? N` default — the shape this spec reads has " +
      "moved and the sequencing it replays may no longer be the runtime's",
  );
  return Number(match[1]);
}

// ───────────────────── E1: the acceptance condition ─────────────────────────

test("E1 the globe's first pipeline requests are served by the warm", async () => {
  const namespace = await importPrewarmGraph();
  const { context, renderer, sceneRenderer } = boot(namespace);

  // The left half of the asymmetry, executed: a real context's own field
  // initialiser, on a real instance, over the real GraphicsContext base.
  assert.equal(
    context._msaaSamples,
    1,
    "a context initialises its sample count to 1; if that changed, the " +
      "sequencing this spec replays is no longer the runtime's",
  );

  const sceneSamples = sceneMsaaSamplesDefault();
  assert.notEqual(
    sceneSamples,
    context._msaaSamples,
    "the scene default and the context default must DIFFER, or this spec is " +
      "the harness-supplied-context defect it exists to prevent: both sides " +
      "would agree by construction and a warm at init would look correct",
  );

  const scene = makeScene(sceneSamples);
  const cache = context.webgpuPipelineCache;
  assert.ok(cache, "the context must publish a central pipeline cache");
  assert.equal(
    cache.getStats().created,
    0,
    "nothing may be pre-cooked before the first frame runs",
  );

  // The right half, executed: the real first `prepareFrame`, which computes the
  // requested count from the scene and writes it onto the context — and, at its
  // end, reaches the warm.
  sceneRenderer.prepareFrame({ scene, context, useHDR: false });
  assert.equal(
    context._msaaSamples,
    sceneSamples,
    "the first frame must write the scene's requested sample count",
  );

  await settle(cache, namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length, "E1");
  const warmed = cache.listPipelineVariants();
  assert.equal(
    warmed.length,
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length,
    "every first-frame variant must be warmed",
  );
  for (const row of warmed) {
    assert.match(
      row.key,
      new RegExp(`samples=${sceneSamples}\\b`),
      "a warmed key must carry the sample count the frame requested, not the " +
        `context's init default — got ${row.key}`,
    );
  }
  const warmedKeys = new Set(warmed.map((row) => row.key));
  const warmedPipelines = new Set(warmed.map((row) => row.pipeline));

  // The request side, re-derived from the context alone.
  adoptSceneTargetAsATileWould(
    namespace,
    renderer,
    context,
    scene.frameState,
    undefined,
  );
  assert.equal(
    renderer._logDepthEnabled,
    true,
    "a default WebGPU viewer resolves log depth ON through the real gate; if " +
      "this is false the warm and the request are agreeing on the wrong " +
      "define set and the premise has moved",
  );

  const { served, hitDelta } = requestFirstFrameVariants(
    namespace,
    renderer,
    cache,
  );
  assert.deepEqual(
    served.map(([label, hit]) => [label, hit]),
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.map((variant) => [
      variant.label,
      true,
    ]),
    "every first-frame variant must be served from the warm",
  );
  assert.equal(
    hitDelta,
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length,
    "each request must be a cache HIT, not a fresh build",
  );
  for (const [label, , pipeline] of served) {
    assert.ok(
      warmedPipelines.has(pipeline),
      `${label} was served a pipeline the warm did not build`,
    );
  }

  // Speculative builds must not hold the frame-readiness gate open. Asserted
  // while builds really are inflight — `selectPipeline` warms the blend
  // counterpart of each opaque variant on its first request, so there is a
  // deterministic window here with background work pending.
  assert.ok(
    cache.getStats().pending > 0,
    "vacuity check: background warms must still be inflight for the next " +
      "assertion to say anything",
  );
  assert.equal(
    context.pendingResourceCount,
    0,
    "a background warm must not raise the context's foreground pending " +
      "count — `Scene.renderReady` reads it, and a warm that held it open " +
      "would keep a settled scene reporting unready",
  );

  // The key the request computed, taken from the descriptor the request itself
  // built and stored, not re-derived here.
  const requestedKeys = [...renderer._pipelineCache.values()].map((entry) =>
    cache.describeCacheKey(entry.descriptor),
  );
  assert.equal(
    requestedKeys.length,
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length,
    "each request must have left exactly one renderer-local entry",
  );
  for (const key of requestedKeys) {
    assert.ok(
      warmedKeys.has(key),
      `a requested descriptor's cache key is not one of the warmed keys: ${key}`,
    );
  }

  assert.equal(
    cache.getStats().wrongModuleHits,
    0,
    "a served hit must carry the modules the requester asked for",
  );
});

// ─────────────── E2: the negative control — the removed shape ───────────────

test("E2 a warm at context init serves nothing", async () => {
  const namespace = await importPrewarmGraph();
  const { context, renderer, sceneRenderer } = boot(namespace);
  const cache = context.webgpuPipelineCache;
  const sceneSamples = sceneMsaaSamplesDefault();

  // The removed shape: warm while the context still holds its own default,
  // because no scene has spoken yet.
  const offered = namespace.warmUpGlobePipelines(context, makeScene(1));
  assert.equal(
    offered,
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length,
    "vacuity check: the init-time warm must actually offer every variant, or " +
      "this control proves nothing",
  );
  await settle(cache, namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length, "E2");
  for (const row of cache.listPipelineVariants()) {
    assert.match(
      row.key,
      /samples=1\b/,
      `an init-time warm keys at the context default — got ${row.key}`,
    );
  }

  // The first frame arrives and writes the scene's request. The scene carries
  // no globe, so the in-frame warm declines — exactly as it does for a viewer
  // built with `globe: false` — and this control measures the init warm alone.
  sceneRenderer.prepareFrame({
    scene: makeScene(sceneSamples, false),
    context,
    useHDR: false,
  });
  assert.equal(context._msaaSamples, sceneSamples);
  await drain();
  assert.equal(
    cache.getStats().created,
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length,
    "the globe-less frame must not have warmed anything further",
  );

  adoptSceneTargetAsATileWould(
    namespace,
    renderer,
    context,
    makeScene(sceneSamples).frameState,
    undefined,
  );
  const { served, hitDelta } = requestFirstFrameVariants(
    namespace,
    renderer,
    cache,
  );
  assert.deepEqual(
    served.map(([label, hit]) => [label, hit]),
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.map((variant) => [
      variant.label,
      false,
    ]),
    "an init-time warm must serve NOTHING — this is the defect the acceptance " +
      "condition exists to catch, and a spec that cannot see it here is not " +
      "evidence for E1",
  );
  assert.equal(hitDelta, 0, "an init-time warm must produce zero cache hits");
});

// ───────────────────────── E3: inertness mutant ─────────────────────────────

test("E3 mutant: the seam must be live, not merely present", async () => {
  const namespace = await importPrewarmGraph([
    {
      basename: "WebGPUSceneRenderer.ts",
      label: "prewarm-seam-unreachable",
      mutate: (source) =>
        source.replace(
          "    this._warmGlobePipelines(scene, context);",
          "    if (false && scene !== undefined) {\n      this._warmGlobePipelines(scene, context);\n    }",
        ),
    },
  ]);
  const { context, renderer, sceneRenderer } = boot(namespace);
  const cache = context.webgpuPipelineCache;
  const sceneSamples = sceneMsaaSamplesDefault();
  const scene = makeScene(sceneSamples);

  sceneRenderer.prepareFrame({ scene, context, useHDR: false });
  assert.equal(
    context._msaaSamples,
    sceneSamples,
    "the mutation must leave the rest of prepareFrame intact",
  );
  await drain();
  assert.equal(
    cache.getStats().created,
    0,
    "vacuity check: with the seam unreachable nothing may be warmed",
  );

  adoptSceneTargetAsATileWould(
    namespace,
    renderer,
    context,
    scene.frameState,
    undefined,
  );
  const { served, hitDelta } = requestFirstFrameVariants(
    namespace,
    renderer,
    cache,
  );
  assert.equal(
    served.filter(([, hit]) => hit).length,
    0,
    "with the seam unreachable every request must miss",
  );
  assert.equal(hitDelta, 0, "an unreachable seam must produce zero hits");
});

// ──────────────── E4: the key reads the requested sample count ──────────────

test("E4 mutant: a request at a different sample count misses", async () => {
  const namespace = await importPrewarmGraph();
  const { context, renderer, sceneRenderer } = boot(namespace);
  const cache = context.webgpuPipelineCache;
  const sceneSamples = sceneMsaaSamplesDefault();
  const scene = makeScene(sceneSamples);

  sceneRenderer.prepareFrame({ scene, context, useHDR: false });
  await settle(cache, namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length, "E4");

  // Everything as E1, except the one number: the request side asks at the
  // context's init default instead of the count the frame settled on.
  adoptSceneTargetAsATileWould(
    namespace,
    renderer,
    context,
    scene.frameState,
    1,
  );
  assert.notEqual(
    renderer._sampleCount,
    context._msaaSamples,
    "vacuity check: the mutant must actually change the requested count",
  );
  const { served, hitDelta } = requestFirstFrameVariants(
    namespace,
    renderer,
    cache,
  );
  assert.equal(
    served.filter(([, hit]) => hit).length,
    0,
    "the cache key must carry the sample count: a request at a different " +
      "count must not be served the warmed pipeline",
  );
  assert.equal(hitDelta, 0, "a differing sample count must produce zero hits");
});

// ──────── E5: the prewarm list and the mirrored adoption are current ────────

test("E5 the warmed variants are the ones the terrain paths encode", async () => {
  const namespace = await importPrewarmGraph();
  const { default: TerrainEncoding } = await bundle({
    path: TERRAIN_ENCODING_PATH,
    source: TERRAIN_ENCODING_SOURCE,
    real: [],
    realDir: engineCore,
  });
  const center = { x: 0, y: 0, z: 0 };

  // `TerrainFillMesh` builds this encoding directly for the fills it makes from
  // level 4 down: no bounding box, so quantization falls back to NONE, with
  // vertex normals and Web-Mercator T both on.
  assert.ok(
    TERRAIN_FILL_MESH_SOURCE.includes(
      "    const encoding = new TerrainEncoding(\n" +
        "      center,\n" +
        "      undefined,\n" +
        "      undefined,\n" +
        "      undefined,\n" +
        "      undefined,\n" +
        "      true,\n" +
        "      true,\n" +
        "      hasGeodeticSurfaceNormals,",
    ),
    "TerrainFillMesh no longer builds its fill encoding with vertex normals " +
      "and Web-Mercator T and no bounding box — the 32-byte prewarm entry is " +
      "derived from that call and must be re-derived",
  );
  const fill = new TerrainEncoding(
    center,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    true,
    false,
    1.0,
    0.0,
  );

  // The constant-height heightmap `TerrainFillMesh` uses at levels 1 through 3,
  // and everything `EllipsoidTerrainProvider` produces: Web-Mercator T is
  // unconditional, and a heightmap never carries vertex normals.
  assert.ok(
    HEIGHTMAP_TERRAIN_DATA_SOURCE.includes("includeWebMercatorT: true"),
    "HeightmapTerrainData no longer requests the Web-Mercator texture " +
      "coordinate unconditionally — the 28-byte prewarm entry rests on it",
  );
  const coarseExtentMetres = 2.5e6;
  const heightmap = new TerrainEncoding(
    center,
    {
      minimum: { x: 0, y: 0, z: 0 },
      maximum: { x: coarseExtentMetres, y: coarseExtentMetres, z: 1.0e3 },
    },
    0,
    0,
    { __kind: "fromENU" },
    false,
    true,
    false,
    1.0,
    0.0,
  );
  assert.equal(
    heightmap.quantization,
    0,
    "a coarse tile must encode unquantized, or the first frames are not the " +
      "unquantized case this prewarm list covers",
  );

  // A tile small enough to quantize, so the assertion above is a statement
  // about extent rather than about quantization being unreachable.
  const deep = new TerrainEncoding(
    center,
    {
      minimum: { x: 0, y: 0, z: 0 },
      maximum: { x: 3.0e3, y: 3.0e3, z: 3.0e2 },
    },
    0,
    100,
    { __kind: "fromENU" },
    true,
    true,
    false,
    1.0,
    0.0,
  );
  assert.notEqual(
    deep.quantization,
    heightmap.quantization,
    "quantization must still be reachable for a small tile, or the coarse " +
      "assertion above is vacuous",
  );

  const measured = [
    {
      isQuantized: heightmap.quantization !== 0,
      hasNormals: heightmap.hasVertexNormals,
      hasWebMercatorT: heightmap.hasWebMercatorT,
      strideBytes: heightmap.stride * 4,
    },
    {
      isQuantized: fill.quantization !== 0,
      hasNormals: fill.hasVertexNormals,
      hasWebMercatorT: fill.hasWebMercatorT,
      strideBytes: fill.stride * 4,
    },
  ];
  assert.deepEqual(
    namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.map((variant) => ({
      isQuantized: variant.isQuantized,
      hasNormals: variant.hasNormals,
      hasWebMercatorT: variant.hasWebMercatorT,
      strideBytes: variant.strideBytes,
    })),
    measured,
    "the prewarm list must match what the real TerrainEncoding produces for " +
      "the meshes a globe draws first",
  );
});

test("E5b the mirrored first-frame adoption still matches the renderer", () => {
  // `adoptSceneTargetAsATileWould` mirrors what `createTileCommands` does on
  // its first frame. Pin each line against the real source, windowed on the
  // block it lives in, so a drift fails here rather than silently making the
  // request side fictional.
  const branch = GLOBE_RENDERER_SOURCE.indexOf(
    "if (this._scenePipelineFormatGeneration !== ctxGen) {",
  );
  assert.ok(branch > 0, "the scene-format generation branch has moved");
  const window = GLOBE_RENDERER_SOURCE.slice(branch, branch + 1800);
  for (const anchor of [
    "this._canvasFormat = newFormat;",
    "._msaaSamples ?? 1;",
    "this._pipelineCache.clear();",
  ]) {
    assert.ok(
      window.includes(anchor),
      `the first-frame adoption no longer contains \`${anchor}\`; the mirror ` +
        `in this spec is stale`,
    );
  }

  // The lazy central-cache capture sits above the generation branch, so it
  // gets its own window.
  const capture = GLOBE_RENDERER_SOURCE.indexOf(
    "// Capture the central pipeline cache from the context.",
  );
  assert.ok(capture > 0, "the central-cache capture comment has moved");
  assert.match(
    GLOBE_RENDERER_SOURCE.slice(capture, capture + 900),
    /if \(!this\._centralPipelineCache\) \{[\s\S]*this\._centralPipelineCache =/,
    "createTileCommands no longer captures the central pipeline cache from " +
      "the context under an if-absent guard; the mirror in this spec is stale",
  );

  assert.match(
    GLOBE_RENDERER_SOURCE,
    /this\._logDepthEnabled = isWebGPULogDepthActive\(\s*frameState\.context,\s*frameState,\s*\);/,
    "the renderer no longer resolves log depth through the shared gate each " +
      "frame; the mirror in this spec is stale",
  );
});

// ─────────── E6: the warm at globe attach, ahead of the first frame ─────────
//
// A globe is attached to its scene while the rest of the application is still
// being constructed, well before the first frame. E2 shows why a warm at
// context init is useless: it keys at the context's own default. The warm at
// the attach does not read the context's sample count at all: it is handed
// what the SCENE asks for, and derives the target state with the functions the
// first frame calls. These tests replay that order — attach, then the first
// frame — on the same real context, and require the frame's requests to be
// served by what the attach started.

/**
 * A scene-shaped object as it stands when a globe is attached to it: no frame
 * has run, so the frame state has decided nothing yet, and the warm reads the
 * scene's own requests.
 *
 * @param {number} msaaSamples The scene's requested sample count.
 * @returns {object} The scene-shaped object.
 */
function makeAttachedScene(msaaSamples) {
  return {
    ...makeScene(msaaSamples),
    highDynamicRange: false,
    logarithmicDepthBuffer: true,
    // A default camera's frustum is perspective: any object that is not an
    // orthographic frustum.
    camera: { frustum: {} },
    frameState: { useLogDepth: false },
  };
}

/**
 * The scene's own update, as far as this spec reads it: the frame decides the
 * depth encoding before the scene renderer prepares the frame.
 *
 * @param {object} scene The scene-shaped object.
 */
function beginFirstFrame(scene) {
  scene.frameState.useLogDepth = true;
}

// What the CONTEXT gives the scene target beside what the scene asks for: the
// canvas format the target takes without HDR, and the master switch of
// logarithmic depth. The first frame reads both, so the warm at the attach
// must read both as well, or it builds under keys no frame asks for.
const ATTACH_CONTEXTS = [
  {
    name: "a canvas that presents bgra8unorm, logarithmic depth on",
    presentationFormat: "bgra8unorm",
    logDepthWrite: true,
  },
  {
    name: "a canvas that presents rgba8unorm",
    presentationFormat: "rgba8unorm",
    logDepthWrite: true,
  },
  {
    name: "a context whose logarithmic depth is switched off",
    presentationFormat: "bgra8unorm",
    logDepthWrite: false,
  },
];

for (const target of ATTACH_CONTEXTS) {
  test(`E6 a warm at globe attach, from the scene's own requests, serves the first frame: ${target.name}`, async () => {
    const namespace = await importPrewarmGraph();
    const { context, renderer, sceneRenderer } = boot(namespace);
    context._presentationFormat = target.presentationFormat;
    context._logDepthWriteEnabled = target.logDepthWrite;
    // The scene framebuffer of a scene without HDR settles on the canvas
    // format: the stand-in reports what the real one would.
    sceneRenderer._sceneFramebuffer.colorFormat = target.presentationFormat;
    const cache = context.webgpuPipelineCache;
    const sceneSamples = sceneMsaaSamplesDefault();
    const count = namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length;
    const scene = makeAttachedScene(sceneSamples);

    // The attach: the context still holds its own default, and must keep it.
    assert.equal(context._msaaSamples, 1);
    const offered = namespace.warmUpGlobePipelinesAhead(context, scene);
    assert.equal(
      offered,
      count,
      "every first-frame variant must be offered when the globe is attached",
    );
    assert.equal(
      context._msaaSamples,
      1,
      "the sample count on the context is the first frame's to write; the " +
        "attach-time warm reads the scene's request and must leave it alone",
    );
    await settle(cache, count, "E6 attach");
    const warmed = cache.listPipelineVariants();
    assert.equal(warmed.length, count);
    for (const row of warmed) {
      assert.match(
        row.key,
        new RegExp(`samples=${sceneSamples}\\b`),
        "a pipeline warmed at the attach must carry the sample count the scene " +
          `asks for, not the context's init default — got ${row.key}`,
      );
      assert.ok(
        row.key.includes(`|tg:0:${target.presentationFormat}:`),
        `a pipeline warmed at the attach must target the canvas format — got ${row.key}`,
      );
      assert.equal(
        row.key.includes(", ld=1"),
        target.logDepthWrite,
        `a pipeline warmed at the attach must follow the context's logarithmic depth switch — got ${row.key}`,
      );
    }
    const warmedPipelines = new Set(warmed.map((row) => row.pipeline));

    // The first frame: it writes the scene's request and makes its own offer.
    beginFirstFrame(scene);
    sceneRenderer.prepareFrame({ scene, context, useHDR: false });
    assert.equal(context._msaaSamples, sceneSamples);
    await drain();
    assert.equal(
      cache.getStats().created,
      count,
      "the frame's own offer must add nothing: every variant it asks for was " +
        "asked for at the attach, under the same key",
    );

    adoptSceneTargetAsATileWould(
      namespace,
      renderer,
      context,
      scene.frameState,
      undefined,
    );
    assert.equal(renderer._logDepthEnabled, target.logDepthWrite);
    assert.equal(renderer._canvasFormat, target.presentationFormat);
    const { served, hitDelta } = requestFirstFrameVariants(
      namespace,
      renderer,
      cache,
    );
    assert.deepEqual(
      served.map(([label, hit]) => [label, hit]),
      namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.map((variant) => [
        variant.label,
        true,
      ]),
      "every first-frame variant must be served",
    );
    assert.equal(hitDelta, count, "each request must be a cache HIT");
    for (const [label, , pipeline] of served) {
      assert.ok(
        warmedPipelines.has(pipeline),
        `${label} was served a pipeline the attach-time warm did not build`,
      );
    }
    assert.equal(cache.getStats().wrongModuleHits, 0);
  });
}

test("E6b when the scene's request changes between the attach and the first frame, the frame's own offer serves it", async () => {
  const namespace = await importPrewarmGraph();
  const { context, renderer, sceneRenderer } = boot(namespace);
  const cache = context.webgpuPipelineCache;
  const sceneSamples = sceneMsaaSamplesDefault();
  const count = namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length;
  const scene = makeAttachedScene(sceneSamples);

  namespace.warmUpGlobePipelinesAhead(context, scene);
  await settle(cache, count, "E6b attach");
  const atAttach = new Set(
    cache.listPipelineVariants().map((row) => row.pipeline),
  );

  // The application switches MSAA off before the first frame is drawn.
  scene.msaaSamples = 1;
  beginFirstFrame(scene);
  sceneRenderer.prepareFrame({ scene, context, useHDR: false });
  assert.equal(context._msaaSamples, 1);
  await settle(cache, 2 * count, "E6b frame");

  adoptSceneTargetAsATileWould(
    namespace,
    renderer,
    context,
    scene.frameState,
    undefined,
  );
  const { served, hitDelta } = requestFirstFrameVariants(
    namespace,
    renderer,
    cache,
  );
  assert.equal(
    served.filter(([, hit]) => hit).length,
    count,
    "the frame's own offer must serve the changed request",
  );
  assert.equal(hitDelta, count);
  for (const [label, , pipeline] of served) {
    assert.ok(
      !atAttach.has(pipeline),
      `${label} was served a pipeline built for the request the scene no longer makes`,
    );
  }
});

test("E6c mutant: the attach-time warm must use the scene's sample count, not a fixed one", async () => {
  const namespace = await importPrewarmGraph([
    {
      basename: "WebGPUGlobeSurfaceRenderer.ts",
      label: "expected-sample-count-fixed-at-one",
      mutate: (source) =>
        source.replace(
          "        sampleCount: sceneTargetSampleCount(\n          expected.taaEnabled === true,\n          expected.msaaSamples,\n        ),",
          "        sampleCount: sceneTargetSampleCount(\n          expected.taaEnabled === true,\n          1,\n        ),",
        ),
    },
  ]);
  const { context, renderer, sceneRenderer } = boot(namespace);
  const cache = context.webgpuPipelineCache;
  const sceneSamples = sceneMsaaSamplesDefault();
  const count = namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length;
  const scene = makeAttachedScene(sceneSamples);

  assert.equal(namespace.warmUpGlobePipelinesAhead(context, scene), count);
  await settle(cache, count, "E6c attach");
  const atAttach = new Set(
    cache.listPipelineVariants().map((row) => row.pipeline),
  );
  for (const row of cache.listPipelineVariants()) {
    assert.match(
      row.key,
      /samples=1\b/,
      "vacuity check: the mutation must have moved the warmed key",
    );
  }

  beginFirstFrame(scene);
  sceneRenderer.prepareFrame({ scene, context, useHDR: false });
  await settle(cache, 2 * count, "E6c frame");
  adoptSceneTargetAsATileWould(
    namespace,
    renderer,
    context,
    scene.frameState,
    undefined,
  );
  const { served } = requestFirstFrameVariants(namespace, renderer, cache);
  assert.equal(
    served.filter(([, , pipeline]) => atAttach.has(pipeline)).length,
    0,
    "with the scene's count ignored, nothing the attach built may be what the " +
      "first frame is served: E6's last assertion would be red",
  );
});

test("E6d mutant: the attach-time warm must be live, not merely present", async () => {
  const namespace = await importPrewarmGraph([
    {
      basename: "GlobeSurfaceTileProviderRendering.js",
      label: "attach-warm-unreachable",
      mutate: (source) =>
        source.replace(
          "    return warmUpExpectedGlobePipelineVariants(\n      _webgpuGlobeRenderers,\n      context,\n      scene,\n    );",
          "    if (false && scene !== undefined) {\n      return warmUpExpectedGlobePipelineVariants(\n        _webgpuGlobeRenderers,\n        context,\n        scene,\n      );\n    }\n    return 0;",
        ),
    },
  ]);
  const { context } = boot(namespace);
  const cache = context.webgpuPipelineCache;
  const scene = makeAttachedScene(sceneMsaaSamplesDefault());

  assert.equal(namespace.warmUpGlobePipelinesAhead(context, scene), 0);
  await drain();
  assert.equal(
    cache.getStats().created,
    0,
    "with the attach-time warm unreachable nothing is built before the first " +
      "frame: E6's first assertion would be red",
  );
});

// ───── E6g/E6h: a warm at globe attach that fails fails nothing else ─────
//
// The warm is an offer, reached from inside the assignment of a scene's globe,
// which a viewer makes while it is being constructed. The first frame's own
// offer swallows its failure; this one must as well, or a failed offer would
// fail the construction of the viewer.

/**
 * The attach-time warm on a renderer whose request throws, with the console's
 * warnings collected.
 *
 * @param {Record<string, unknown>} namespace The bundled namespace.
 * @returns {{offered: number|null, thrown: unknown, lines: string[],
 *   context: object}} What the warm returned or threw.
 */
function attachWithAFailingWarm(namespace) {
  const { context, renderer } = boot(namespace);
  const scene = makeAttachedScene(sceneMsaaSamplesDefault());
  renderer.prewarmExpectedPipelines = () => {
    throw new Error("the warm failed");
  };
  const lines = [];
  const warn = console.warn;
  console.warn = (...args) => lines.push(args.map(String).join(" "));
  let offered = null;
  let thrown = null;
  try {
    offered = namespace.warmUpGlobePipelinesAhead(context, scene);
  } catch (error) {
    thrown = error;
  } finally {
    console.warn = warn;
  }
  return { offered, thrown, lines, context };
}

test("E6g a warm at globe attach that fails offers nothing and does not throw into the assignment", async () => {
  const run = attachWithAFailingWarm(await importPrewarmGraph());
  assert.equal(run.thrown, null);
  assert.equal(run.offered, 0);
  await drain();
  assert.equal(run.context.webgpuPipelineCache.getStats().created, 0);
  // Silent, as the first frame's offer is: nothing in the guard can fail.
  assert.deepEqual(run.lines, []);
});

test("E6h mutant: without the guard the failure leaves the assignment", async () => {
  const run = attachWithAFailingWarm(
    await importPrewarmGraph([
      {
        basename: "GlobeSurfaceTileProviderRendering.js",
        label: "attach-warm-failure-rethrown",
        mutate: (source) =>
          source.replace(
            "  } catch {\n    // Speculative: the first frame makes its own offer, and the render path\n    // builds every variant it needs anyway.\n    return 0;\n  }",
            "  } finally {\n    // The guard removed: a failure leaves the function.\n  }",
          ),
      },
    ]),
  );
  assert.equal(run.offered, null);
  assert.match(
    String(run.thrown),
    /the warm failed/,
    "E6g's first assertion would be red",
  );
});

// ───── E6e/E6f: a warm at globe attach writes nothing onto the renderer ─────
//
// A globe can be attached at any time, not only before the first frame, and
// the tile path adopts the context's colour format and sample count only when
// the context reports a new scene-format generation. A warm that wrote the
// target it derived onto the renderer would therefore leave a state behind
// that no frame corrects, whenever the scene takes its request back before
// the next frame: the next pipeline the globe asked for would be built for a
// target the frame does not draw into.

/**
 * The scene-target state a globe renderer builds its pipelines from.
 *
 * @param {object} renderer The globe renderer.
 * @returns {object} The state, by value.
 */
function targetStateOf(renderer) {
  return {
    canvasFormat: renderer._canvasFormat,
    sampleCount: renderer._sampleCount,
    logDepth: renderer._logDepthEnabled,
    enhancedOcean: renderer._enhancedOceanEnabled,
    underwaterOptics: renderer._underwaterOpticsEnabled,
    localPipelines: renderer._pipelineCache.size,
  };
}

/**
 * One frame, then a globe attached under requests the scene takes back before
 * its next frame, then that frame and the first request for a vertex layout
 * the globe has not drawn yet.
 *
 * @param {Record<string, unknown>} namespace The bundled namespace.
 * @returns {Promise<object>} What the renderer held and what was built.
 */
async function attachBetweenFramesUnderAWithdrawnRequest(namespace) {
  const { context, renderer, sceneRenderer } = boot(namespace);
  const cache = context.webgpuPipelineCache;
  const sceneSamples = sceneMsaaSamplesDefault();
  const count = namespace.DEFAULT_GLOBE_PIPELINE_PREWARM.length;
  const scene = makeAttachedScene(sceneSamples);
  const keys = () => cache.listPipelineVariants().map((row) => row.key);

  // A frame has run: the context holds the scene's request and the renderer
  // has adopted it, as its first tile does.
  beginFirstFrame(scene);
  sceneRenderer.prepareFrame({ scene, context, useHDR: false });
  await settle(cache, count, "the first frame");
  adoptSceneTargetAsATileWould(
    namespace,
    renderer,
    context,
    scene.frameState,
    undefined,
  );
  requestFirstFrameVariants(namespace, renderer, cache);
  // The first opaque request of a layout warms its blend counterpart.
  await drain();
  const settled = targetStateOf(renderer);
  const generation = context._scenePipelineFormatGeneration;
  const beforeAttach = new Set(keys());
  const createdBeforeAttach = cache.getStats().created;

  // The application asks for another target and swaps the globe ...
  scene.taaEnabled = true;
  scene.highDynamicRange = true;
  scene.logarithmicDepthBuffer = false;
  scene.globe = { enableEnhancedOcean: true };
  const offered = namespace.warmUpGlobePipelinesAhead(context, scene);
  await settle(cache, createdBeforeAttach + count, "the attach between frames");
  const attachKeys = keys().filter((key) => !beforeAttach.has(key));
  // ... and takes the requests back before the next frame.
  scene.taaEnabled = false;
  scene.highDynamicRange = false;
  scene.logarithmicDepthBuffer = true;
  scene.globe = { enableEnhancedOcean: false };
  const afterAttach = targetStateOf(renderer);

  // The next frame sees the requests it saw before, so no generation moves
  // and no tile adopts anything.
  sceneRenderer.prepareFrame({ scene, context, useHDR: false });
  await drain();
  const generationMoved = context._scenePipelineFormatGeneration !== generation;
  // Quantized terrain: a layout this globe has not asked for yet.
  const beforeRequest = new Set(keys());
  const created = cache.getStats().created;
  namespace.selectPipeline(
    renderer,
    true,
    false,
    true,
    false,
    16,
    false,
    false,
    false,
  );
  await settle(cache, created + 1, "the new layout's pipeline");
  await drain();
  const requestKeys = keys().filter((key) => !beforeRequest.has(key));

  return {
    sceneSamples,
    count,
    offered,
    settled,
    afterAttach,
    attachKeys,
    generationMoved,
    requestKeys,
  };
}

test("E6e a globe attached between frames, under requests the scene takes back before its next frame, leaves the renderer on the state its frames settled on", async () => {
  const run = await attachBetweenFramesUnderAWithdrawnRequest(
    await importPrewarmGraph(),
  );

  assert.equal(run.offered, run.count);
  assert.equal(
    run.attachKeys.length,
    run.count,
    "vacuity check: the attach must have warmed pipelines of its own, for " +
      "the target the scene asked for at that moment",
  );
  for (const key of run.attachKeys) {
    // Temporal anti-aliasing renders single-sampled whatever the scene's
    // sample count asks for.
    assert.match(key, /, samples=1\)/, key);
    assert.match(key, /, enhOcean/, key);
    assert.doesNotMatch(key, /, ld=1/, key);
    assert.match(key, /\|tg:0:rgba16float:/, key);
  }

  assert.equal(run.settled.sampleCount, run.sceneSamples);
  assert.deepEqual(
    run.afterAttach,
    run.settled,
    "the attach-time warm must write nothing onto the renderer: its target " +
      "state is its frames' to adopt",
  );
  assert.equal(
    run.generationMoved,
    false,
    "the frame after the attach sees the requests the frame before it saw",
  );
  assert.ok(
    run.requestKeys.length > 0,
    "the new layout must have been asked for",
  );
  for (const key of run.requestKeys) {
    assert.match(
      key,
      new RegExp(`, samples=${run.sceneSamples}\\)`),
      "a pipeline asked for after the attach must be built for the target " +
        `the frames draw into — got ${key}`,
    );
    assert.match(key, /, ld=1/, key);
    assert.match(key, /\|tg:0:bgra8unorm:/, key);
    assert.doesNotMatch(key, /enhOcean/, key);
  }
});

test("E6f mutant: a warm that writes its target onto the renderer leaves the next pipeline built for a target no frame draws into", async () => {
  const run = await attachBetweenFramesUnderAWithdrawnRequest(
    await importPrewarmGraph([
      {
        basename: "WebGPUGlobeSurfaceWarmup.ts",
        label: "expected-target-written-onto-the-renderer",
        mutate: (source) =>
          source.replace(
            "  return Object.assign(Object.create(host) as T, {\n    _canvasFormat: state.colorFormat,",
            "  return Object.assign(host, {\n    _canvasFormat: state.colorFormat,",
          ),
      },
    ]),
  );

  assert.equal(run.attachKeys.length, run.count);
  assert.notDeepEqual(
    run.afterAttach,
    run.settled,
    "E6e's state assertion would be red",
  );
  assert.equal(run.afterAttach.sampleCount, 1);
  assert.equal(run.generationMoved, false);
  assert.ok(run.requestKeys.length > 0);
  for (const key of run.requestKeys) {
    assert.match(
      key,
      /, samples=1\)/,
      "E6e's last assertions would be red: with the withdrawn request left " +
        `on the renderer the new layout is built single-sampled — got ${key}`,
    );
  }
});

// ───── E7: the count the frame writes is the count the attach derives ─────

test("E7 a frame writes the sample count the scene asks for, mapped to 1 or 4, and one under temporal anti-aliasing", async () => {
  const namespace = await importPrewarmGraph();
  // Every kind of value `scene.msaaSamples` can hold. WebGPU textures and
  // pipelines accept 1 and 4 samples only: a request above 1 is given 4, and
  // anything else 1. Every scene-pass pipeline and target reads the count
  // written here.
  for (const [msaaSamples, taaEnabled, written] of [
    [1, false, 1],
    [2, false, 4],
    [3, false, 4],
    [4, false, 4],
    [5, false, 4],
    [6, false, 4],
    [7, false, 4],
    [8, false, 4],
    [undefined, false, 1],
    [0, false, 1],
    [-1, false, 1],
    [-4, false, 1],
    [0.5, false, 1],
    [1.5, false, 4],
    [2.5, false, 4],
    [Number.NaN, false, 1],
    [2, true, 1],
    [4, true, 1],
    [8, true, 1],
    [undefined, true, 1],
  ]) {
    const { context, sceneRenderer } = boot(namespace);
    const allocated = [];
    sceneRenderer._sceneFramebuffer = {
      update(device, width, height, hdr, numSamples) {
        allocated.push(numSamples);
      },
      colorFormat: "bgra8unorm",
    };
    const scene = { ...makeScene(msaaSamples), taaEnabled };
    sceneRenderer.prepareFrame({ scene, context, useHDR: false });
    const label = `a scene asking for ${msaaSamples} samples, temporal anti-aliasing ${taaEnabled}`;
    assert.equal(context._msaaSamples, written, label);
    assert.deepEqual(
      allocated,
      [written],
      `${label}: the scene target is allocated at that count`,
    );
    await drain();
  }
});
