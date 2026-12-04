/**
 * @purpose Pins the pieces of the globe's pipeline warm at globe attach that need no device: the scene target's sample count and colour format as the two functions the first frame and the attach-time warm share compute them (and that the scene framebuffer settles on the format that function names), the view of the renderer the warm builds its descriptors against (and that the renderer itself is not written), the scene-side request (what is read off the scene, that an orthographic frustum means no logarithmic depth, and every case in which nothing is asked for), and the two calls that reach it: a scene asks the globe it is given, and the globe asks for its scene's context. Pure Node. That the warmed pipelines are the ones the first frame is served, and that a warm between frames leaves the renderer on the state its frames settled on, is pinned on the real cache in globe-pipeline-prewarm.spec.mjs (E6 to E6f).
 * @status ACTIVE
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const engineSource = resolve(directory, "../../packages/engine/Source");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      specifier.endsWith(".js") &&
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file:")
    ) {
      const asJs = new URL(specifier, context.parentURL);
      if (
        asJs.pathname.includes("/packages/engine/Source/Shaders/") &&
        !fs.existsSync(fileURLToPath(asJs))
      ) {
        return {
          url: "data:text/javascript,export default%20%22%22%3B",
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".ts")) {
      const source = fs.readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            verbatimModuleSyntax: false,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

enableEngineTsResolution();

const engine = (relativePath) =>
  import(pathToFileURL(resolve(engineSource, relativePath)).href);
const { sceneTargetSampleCount, sceneTargetColorFormat } = await engine(
  "Renderer/WebGPU/WebGPUSceneFramebuffer.ts",
);
const { withExpectedSceneTarget } = await engine(
  "Renderer/WebGPU/WebGPUGlobeSurfaceWarmup.ts",
);
const { warmUpExpectedGlobePipelineVariants } = await engine(
  "Scene/GlobeSurfacePipelineWarmup.ts",
);
const { default: OrthographicFrustum } = await engine(
  "Core/OrthographicFrustum.js",
);
const { default: OrthographicOffCenterFrustum } = await engine(
  "Core/OrthographicOffCenterFrustum.js",
);
const { default: PerspectiveFrustum } = await engine(
  "Core/PerspectiveFrustum.js",
);

const deviceWith = (...features) => ({ features: new Set(features) });

test("the scene target's sample count is the scene's request mapped to 1 or 4, and 1 under temporal anti-aliasing", () => {
  assert.equal(sceneTargetSampleCount(false, undefined), 1);
  assert.equal(sceneTargetSampleCount(false, 0), 1);
  assert.equal(sceneTargetSampleCount(false, 1), 1);
  assert.equal(sceneTargetSampleCount(false, 2), 4);
  assert.equal(sceneTargetSampleCount(false, 4), 4);
  assert.equal(sceneTargetSampleCount(false, 8), 4);
  assert.equal(sceneTargetSampleCount(true, 4), 1);
  assert.equal(sceneTargetSampleCount(true, undefined), 1);
});

test("the scene target's colour format is the canvas format, or under HDR the float format the device renders best", () => {
  assert.equal(
    sceneTargetColorFormat(deviceWith(), false, "bgra8unorm"),
    "bgra8unorm",
  );
  assert.equal(
    sceneTargetColorFormat(
      deviceWith("rg11b10ufloat-renderable"),
      false,
      "rgba8unorm",
    ),
    "rgba8unorm",
    "without HDR the device's float formats do not matter",
  );
  assert.equal(
    sceneTargetColorFormat(deviceWith(), true, "bgra8unorm"),
    "rgba16float",
  );
  assert.equal(
    sceneTargetColorFormat(
      deviceWith("rg11b10ufloat-renderable"),
      true,
      "bgra8unorm",
    ),
    "rg11b10ufloat",
  );
});

test("the scene framebuffer allocates its colour target in the format that function names", async () => {
  // The real class, its render-target dependency stubbed: the format it
  // settles on is decided before anything is allocated.
  const { WebGPUSceneFramebuffer } = await bundle({
    path: resolve(engineSource, "Renderer/WebGPU/WebGPUSceneFramebuffer.ts"),
    source: fs
      .readFileSync(
        resolve(engineSource, "Renderer/WebGPU/WebGPUSceneFramebuffer.ts"),
        "utf8",
      )
      .split("\r\n")
      .join("\n"),
    real: [],
  });
  const allocating = (...features) => ({
    ...deviceWith(...features),
    createTexture: (descriptor) => ({
      width: descriptor.size[0],
      height: descriptor.size[1],
      createView: () => ({ label: descriptor.label }),
      destroy() {},
    }),
  });
  const settlesOn = (device, hdr, canvasFormat) => {
    const framebuffer = new WebGPUSceneFramebuffer();
    framebuffer.update(device, 640, 480, hdr, 1, canvasFormat);
    return framebuffer.colorFormat;
  };
  for (const [features, hdr, canvasFormat] of [
    [[], false, "bgra8unorm"],
    [["rg11b10ufloat-renderable"], false, "rgba8unorm"],
    [[], true, "bgra8unorm"],
    [["rg11b10ufloat-renderable"], true, "bgra8unorm"],
  ]) {
    assert.equal(
      settlesOn(allocating(...features), hdr, canvasFormat),
      sceneTargetColorFormat(deviceWith(...features), hdr, canvasFormat),
      `hdr ${hdr}, canvas ${canvasFormat}, features [${features}]`,
    );
  }
  assert.equal(
    settlesOn(allocating("rg11b10ufloat-renderable"), true, "bgra8unorm"),
    "rg11b10ufloat",
  );
});

test("the warm builds against a view of the renderer pinned to the expected target, and the renderer itself is not written", () => {
  const layout = { name: "the pipeline layout" };
  const host = {
    _canvasFormat: "bgra8unorm",
    _sampleCount: 1,
    _logDepthEnabled: false,
    _enhancedOceanEnabled: true,
    _underwaterOpticsEnabled: true,
    _pipelineLayout: layout,
  };
  const before = { ...host };

  const classic = withExpectedSceneTarget(host, {
    colorFormat: "rg11b10ufloat",
    sampleCount: 4,
    logDepth: true,
    enhancedOcean: false,
  });
  assert.deepEqual(
    [
      classic._canvasFormat,
      classic._sampleCount,
      classic._logDepthEnabled,
      classic._enhancedOceanEnabled,
      classic._underwaterOpticsEnabled,
    ],
    ["rg11b10ufloat", 4, true, false, false],
    "the view carries the expected target; the classic ocean has no underwater tier",
  );
  assert.equal(
    classic._pipelineLayout,
    layout,
    "everything the scene's requests do not decide is read through to the renderer",
  );
  assert.equal(Object.getPrototypeOf(classic), host);

  const enhanced = withExpectedSceneTarget(host, {
    colorFormat: "bgra8unorm",
    sampleCount: 1,
    logDepth: false,
    enhancedOcean: true,
  });
  assert.equal(enhanced._enhancedOceanEnabled, true);
  assert.equal(
    Object.hasOwn(enhanced, "_underwaterOpticsEnabled"),
    false,
    "under the enhanced ocean the underwater tier stays the renderer's own",
  );
  assert.equal(enhanced._underwaterOpticsEnabled, true);

  assert.deepEqual(
    host,
    before,
    "the renderer's own target state is its frames' to adopt",
  );
});

/** A globe renderer that records what it was asked for. */
function recordingRenderer(overrides = {}) {
  const calls = [];
  return {
    calls,
    renderer: {
      isInitialized: true,
      isDestroyed: () => false,
      prewarmExpectedPipelines(context, expected) {
        calls.push({ context, expected });
        return 2;
      },
      ...overrides,
    },
  };
}
const device = { name: "device" };
const renderersOf = (renderer) => ({
  get: (key) => (key === device ? renderer : undefined),
});
const sceneWith = (overrides = {}) => ({
  msaaSamples: 4,
  taaEnabled: false,
  highDynamicRange: false,
  logarithmicDepthBuffer: true,
  camera: { frustum: new PerspectiveFrustum() },
  globe: { enableEnhancedOcean: false },
  ...overrides,
});

test("at the attach the renderer is handed what the scene asks its target for", () => {
  const { renderer, calls } = recordingRenderer();
  const context = { device };
  assert.equal(
    warmUpExpectedGlobePipelineVariants(
      renderersOf(renderer),
      context,
      sceneWith(),
    ),
    2,
    "the count the renderer offered is returned",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context, context);
  assert.deepEqual(calls[0].expected, {
    msaaSamples: 4,
    taaEnabled: false,
    highDynamicRange: false,
    useLogDepth: true,
    enhancedOcean: false,
  });

  warmUpExpectedGlobePipelineVariants(
    renderersOf(renderer),
    context,
    sceneWith({
      msaaSamples: 1,
      taaEnabled: true,
      highDynamicRange: true,
      globe: { enableEnhancedOcean: true },
    }),
  );
  assert.deepEqual(calls[1].expected, {
    msaaSamples: 1,
    taaEnabled: true,
    highDynamicRange: true,
    useLogDepth: true,
    enhancedOcean: true,
  });
});

test("an orthographic frustum, or a scene without the logarithmic depth buffer, means no logarithmic depth", () => {
  const { renderer, calls } = recordingRenderer();
  const ask = (overrides) =>
    warmUpExpectedGlobePipelineVariants(
      renderersOf(renderer),
      { device },
      sceneWith(overrides),
    );
  ask({ camera: { frustum: new OrthographicFrustum() } });
  ask({ camera: { frustum: new OrthographicOffCenterFrustum() } });
  ask({ logarithmicDepthBuffer: false });
  ask({ camera: undefined });
  assert.deepEqual(
    calls.map((call) => call.expected.useLogDepth),
    [false, false, false, true],
    "a scene with no camera to ask is taken as perspective, as a default scene is",
  );
});

test("nothing is asked for where there is nothing to warm", () => {
  const { renderer, calls } = recordingRenderer();
  const renderers = renderersOf(renderer);
  const scene = sceneWith();
  assert.equal(warmUpExpectedGlobePipelineVariants(renderers, null, scene), 0);
  assert.equal(
    warmUpExpectedGlobePipelineVariants(renderers, {}, scene),
    0,
    "a context with no device: the WebGL renderer",
  );
  assert.equal(
    warmUpExpectedGlobePipelineVariants(renderers, { device }, undefined),
    0,
  );
  assert.equal(
    warmUpExpectedGlobePipelineVariants(
      renderers,
      { device },
      sceneWith({ globe: undefined }),
    ),
    0,
    "a scene with no globe",
  );
  assert.equal(
    warmUpExpectedGlobePipelineVariants(
      renderersOf(undefined),
      { device },
      scene,
    ),
    0,
    "a device whose globe renderer does not exist yet",
  );
  for (const overrides of [
    { isDestroyed: () => true },
    { isInitialized: false },
    { prewarmExpectedPipelines: undefined },
  ]) {
    const other = recordingRenderer(overrides);
    assert.equal(
      warmUpExpectedGlobePipelineVariants(
        renderersOf(other.renderer),
        { device },
        scene,
      ),
      0,
    );
    assert.equal(other.calls.length, 0);
  }
  assert.equal(calls.length, 0, "the renderer was never called");
});

// ──────────── The two calls that reach the request: Scene and Globe ─────────
//
// `Scene.js` and `Globe.js` are bundled with their dependencies stubbed, and
// the real setter and the real method are run on objects made from the real
// prototypes: what is asserted is the call, not the text that makes it.

const readEngine = (relativePath) =>
  fs
    .readFileSync(resolve(engineSource, relativePath), "utf8")
    .split("\r\n")
    .join("\n");

const SCENE_CALL = "    globe?._warmSurfacePipelines?.(this);\n";
const GLOBE_CALL = "    warmUpGlobePipelinesAhead(scene.context, scene);\n";
const unreachable = (call) => (source) =>
  source.replace(
    call,
    `    if (false) {\n  ${call.replace(/\n$/, "")}\n    }\n`,
  );

/**
 * The real `Scene` class, every dependency but `defined` stubbed.
 *
 * @param {Function} [mutate] A rewrite of `Scene.js`.
 * @returns {Promise<Function>} The class.
 */
async function loadScene(mutate) {
  const namespace = await bundle({
    path: resolve(engineSource, "Scene/Scene.js"),
    source: readEngine("Scene/Scene.js"),
    real: ["defined.js"],
    ...(mutate ? { mutate, label: "scene-attach-call-unreachable" } : {}),
  });
  return namespace.default;
}

/**
 * A scene as its globe setter reads it, made from the real prototype.
 *
 * @param {Function} Scene The class.
 * @returns {object} The scene.
 */
function sceneShell(Scene) {
  const scene = Object.create(Scene.prototype);
  scene._globe = undefined;
  scene._removeGlobeCallbacks = [];
  return scene;
}

/**
 * A globe as the scene's setter reads it, recording the request it is sent.
 *
 * @param {object} [overrides] Fields to replace.
 * @returns {{globe: object, asked: object[]}} The globe and the scenes that asked it.
 */
function globeShell(overrides = {}) {
  const asked = [];
  const event = () => ({ addEventListener: () => () => {} });
  return {
    asked,
    globe: {
      imageryLayersUpdatedEvent: event(),
      terrainProviderChanged: event(),
      destroy: () => undefined,
      _warmSurfacePipelines(scene) {
        asked.push(scene);
      },
      ...overrides,
    },
  };
}

test("a scene asks the globe it is given for its first pipelines, once, and passes itself", async () => {
  const scene = sceneShell(await loadScene());
  const { globe, asked } = globeShell();
  scene.globe = globe;
  assert.equal(scene.globe, globe);
  assert.equal(asked.length, 1);
  assert.equal(asked[0], scene);

  scene.globe = globe;
  assert.equal(asked.length, 1, "the same globe assigned again is not asked");

  // A globe-shaped object that takes no such request, and no globe at all.
  const plain = globeShell({ _warmSurfacePipelines: undefined });
  scene.globe = plain.globe;
  assert.equal(scene.globe, plain.globe);
  scene.globe = undefined;
  assert.equal(scene.globe, undefined);
  assert.equal(asked.length, 1);
});

test("mutant: with the scene's call unreachable the globe is never asked", async () => {
  const scene = sceneShell(await loadScene(unreachable(SCENE_CALL)));
  const { globe, asked } = globeShell();
  scene.globe = globe;
  assert.equal(scene.globe, globe);
  assert.equal(
    asked.length,
    0,
    "the test above would be red: nothing but this call reaches the globe",
  );
});

/**
 * The real `Globe` class beside a recording stand-in for the module its
 * request goes to, both from one module graph.
 *
 * @param {Function} [mutate] A rewrite of `Globe.js`.
 * @returns {Promise<{Globe: Function, calls: Array}>} The class and the recorded calls.
 */
async function loadGlobe(mutate) {
  return bundle({
    path: resolve(engineSource, "Scene/__globe-warm-ahead.js"),
    source: [
      'export { default as Globe } from "./Globe.js";',
      'export { calls } from "./GlobeSurfaceTileProviderRendering.js";',
      "",
    ].join("\n"),
    real: ["Globe.js", "defined.js"],
    preseed: [resolve(engineSource, "Scene/Globe.js")],
    overrides: mutate
      ? [
          {
            basename: "Globe.js",
            mutate,
            label: "globe-attach-request-unreachable",
          },
        ]
      : [],
    stubSources: {
      "./GlobeSurfaceTileProviderRendering.js": [
        "export const calls = [];",
        "export function warmUpGlobePipelinesAhead(context, scene) {",
        "  calls.push([context, scene]);",
        "  return 2;",
        "}",
        "",
      ].join("\n"),
    },
  });
}

test("a globe asks for its pipelines with its scene's context and the scene", async () => {
  const { Globe, calls } = await loadGlobe();
  const scene = { context: { name: "the scene's context" } };
  Object.create(Globe.prototype)._warmSurfacePipelines(scene);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], scene.context);
  assert.equal(calls[0][1], scene);
});

test("mutant: with the globe's request unreachable nothing is asked for", async () => {
  const { Globe, calls } = await loadGlobe(unreachable(GLOBE_CALL));
  Object.create(Globe.prototype)._warmSurfacePipelines({ context: {} });
  assert.equal(
    calls.length,
    0,
    "the test above would be red: nothing but this request leaves the globe",
  );
});
