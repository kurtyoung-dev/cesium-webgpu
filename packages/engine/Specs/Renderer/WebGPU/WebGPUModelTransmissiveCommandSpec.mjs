// WebGPUModelTransmissiveCommandSpec.mjs
// @purpose Runs the real WebGPU model renderer's command build to pin that exactly the colour commands of KHR_materials_transmission materials carry isTransmissive, in the pass their alpha mode and model give them, and that a silhouetted model's silhouette colour command is marked to draw after its owner's surfaces, so the frustum loop can draw the glass after a capture of the scene behind it and the silhouette after the glass.
// @status ACTIVE
//
// HOW IT IS TESTED
//
// The real `updateWebGPUModel` runs over the real engine tree (esbuild's own
// resolution) against a fake device and bare context and pipeline-cache
// instances made with `Object.create`, the way the pick-emission spec drives
// it. `MODEL_CASES` lists every way a model primitive's colour command is
// built; one loop reads `isTransmissive` and the pass off the command each
// case emits. `SILHOUETTE_CASES` adds a silhouette to a model and reads both
// commands it emits. What the frustum loop does with the flag and the mark is
// pinned by `WebGPUSceneRendererTransmissivePassSpec.mjs`.
//
// Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUModelTransmissiveCommandSpec.mjs

import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import Pass from "../../../Source/Renderer/Pass.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../../..");
const engineSource = resolve(repoRoot, "packages/engine/Source");
const webgpuDir = resolve(engineSource, "Renderer/WebGPU");

const lf = (text) => text.split("\r\n").join("\n");

const PASS_NAMES = Object.fromEntries(
  Object.entries(Pass).map(([name, value]) => [value, name]),
);

//
// `updateWebGPUModel` runs over the real engine tree. Node has no WebGPU, so
// the spec's usage-flag namespaces are defined as the WebGPU specification
// gives them, and the shader wrapper modules a build would generate are made
// from their `.wgsl`/`.glsl` sources by the build's own
// `shaderSourceToJavaScript` (an aggregated GLSL index with no source becomes
// the empty string, as in the webgpu-only build).

globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};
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
globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
globalThis.GPUColorWrite ??= {
  RED: 0x1,
  GREEN: 0x2,
  BLUE: 0x4,
  ALPHA: 0x8,
  ALL: 0xf,
};
globalThis.GPUMapMode ??= { READ: 0x0001, WRITE: 0x0002 };

const shadersDir = resolve(engineSource, "Shaders") + sep;
const { shaderSourceToJavaScript } = await import(
  new URL("../../../../../scripts/build.js", import.meta.url).href
);

// A few engine sources import siblings by the package name, which resolves
// to the package index a build generates. Each such import is served from the
// sources it names instead: every name maps to the one source file of that
// name, so the bundle does not depend on a build having run.
const sourceByName = new Map();
(function indexSources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "ThirdParty") {
        indexSources(full);
      }
    } else if (/\.(js|ts)$/.test(entry.name)) {
      const name = entry.name.replace(/\.(js|ts)$/, "");
      sourceByName.set(name, sourceByName.has(name) ? null : full);
    }
  }
})(engineSource);

const shaderWrapperPlugin = {
  name: "shader-wrappers",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^@cesium\/engine$/ }, (args) => ({
      path: args.importer,
      namespace: "engine-by-name",
    }));
    pluginBuild.onLoad(
      { filter: /.*/, namespace: "engine-by-name" },
      async (args) => {
        const importer = lf(await readFile(args.path, "utf8"));
        const pattern =
          /^import\s*\{([^}]*)\}\s*from\s*"@cesium\/engine"\s*;/gm;
        const lines = [];
        for (const match of importer.matchAll(pattern)) {
          for (const part of match[1].split(",")) {
            const name = part.trim().split(/\s+as\s+/)[0];
            if (name.length === 0) {
              continue;
            }
            const file = sourceByName.get(name);
            assert.ok(file, `one engine source named ${name}`);
            const specifier = `./${relative(engineSource, file).split(sep).join("/")}`;
            lines.push(
              `export { default as ${name} } from ${JSON.stringify(specifier)};`,
            );
          }
        }
        return {
          contents: lines.join("\n"),
          loader: "js",
          resolveDir: engineSource,
        };
      },
    );
    pluginBuild.onResolve({ filter: /\.js$/ }, (args) => {
      if (args.kind === "entry-point") {
        return undefined;
      }
      const resolved = resolve(args.resolveDir, args.path);
      if (!resolved.startsWith(shadersDir) || existsSync(resolved)) {
        return undefined;
      }
      for (const extension of [".wgsl", ".glsl"]) {
        const sourcePath = resolved.replace(/\.js$/, extension);
        if (existsSync(sourcePath)) {
          return { path: sourcePath, namespace: "shader-source" };
        }
      }
      return { path: resolved, namespace: "empty-shader" };
    });
    pluginBuild.onLoad(
      { filter: /.*/, namespace: "shader-source" },
      async (args) => ({
        contents: shaderSourceToJavaScript(
          lf(await readFile(args.path, "utf8")),
          "",
        ),
        loader: "js",
      }),
    );
    pluginBuild.onLoad({ filter: /.*/, namespace: "empty-shader" }, () => ({
      contents: 'export default "";',
      loader: "js",
    }));
  },
};

const MODEL_BARREL = [
  'export { WebGPUContext } from "./WebGPUContext.js";',
  'export { default as WebGPUModelPipelineCache } from "./WebGPUModelPipelineCache.js";',
  'export { MODEL_TOPOLOGY_TRIANGLE_LIST } from "./WebGPUModelTopology.js";',
  'export { updateWebGPUModel } from "./WebGPUModelRenderer.js";',
  'export { default as Cartesian3 } from "../../Core/Cartesian3.js";',
  'export { default as Matrix4 } from "../../Core/Matrix4.js";',
  'export { default as SceneMode } from "../../Scene/SceneMode.js";',
  "",
].join("\n");

const modelBundle = await build({
  stdin: {
    contents: MODEL_BARREL,
    resolveDir: webgpuDir,
    sourcefile: "transmissive-model-barrel.ts",
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  target: "es2022",
  logLevel: "silent",
  absWorkingDir: repoRoot,
  plugins: [shaderWrapperPlugin],
});
const modelModule = await import(
  `data:text/javascript;base64,${Buffer.from(modelBundle.outputFiles[0].text).toString("base64")}`
);

/** A fake device: creation methods return opaque markers. */
function makeDevice() {
  const pass = () => {
    const encoder = {};
    for (const name of [
      "end",
      "finish",
      "setPipeline",
      "setBindGroup",
      "setVertexBuffer",
      "setIndexBuffer",
      "draw",
      "drawIndexed",
      "dispatchWorkgroups",
      "copyBufferToBuffer",
      "copyTextureToTexture",
    ]) {
      encoder[name] = () => undefined;
    }
    encoder.beginRenderPass = pass;
    encoder.beginComputePass = pass;
    return encoder;
  };
  const marker = (kind) => (descriptor) => ({
    kind,
    label: descriptor?.label,
    size: descriptor?.size,
    createView: () => ({ kind: "textureView" }),
    destroy() {},
  });
  return {
    limits: {
      maxSampledTexturesPerShaderStage: 32,
      maxStorageBufferBindingSize: 134217728,
    },
    features: new Set(),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
    createCommandEncoder: pass,
    createBuffer: marker("buffer"),
    createTexture: marker("texture"),
    createSampler: marker("sampler"),
    createBindGroupLayout: marker("bindGroupLayout"),
    createPipelineLayout: marker("pipelineLayout"),
    createBindGroup: marker("bindGroup"),
    createShaderModule: marker("shaderModule"),
    createRenderPipeline: marker("pipeline"),
    createRenderPipelineAsync: (descriptor) =>
      Promise.resolve(marker("pipeline")(descriptor)),
    pushErrorScope() {},
    popErrorScope: () => Promise.resolve(null),
  };
}

/**
 * A `WebGPUContext` made with `Object.create`, so the constructor's device
 * work never runs; the fields are those the model update reads.
 */
function makeContext(device) {
  const { Cartesian3, Matrix4, WebGPUContext } = modelModule;
  const context = Object.create(WebGPUContext.prototype);
  const define = (name, value) =>
    Object.defineProperty(context, name, {
      value,
      configurable: true,
      enumerable: true,
    });
  context._id = "transmissive-spec";
  context._canvas = { width: 800, height: 600 };
  context._options = { featureLevel: "core" };
  context._nextPickColor = new Uint32Array(1);
  context._pickObjects = new Map();
  context._pickKinds = new Map();
  context._sceneHasTransmission = false;
  context._refractionSceneView = null;
  context.isDestroyed = () => false;
  context.hasFeature = () => false;
  define("enabledFeatures", []);
  define("device", device);
  define("resourceGeneration", 1);
  define("scenePipelineFormat", "bgra8unorm");
  define("depthFormat", "depth24plus-stencil8");
  define("webgpuPipelineCache", null);
  define("uniformState", {
    view: Matrix4.clone(Matrix4.IDENTITY, new Matrix4()),
    projection: Matrix4.clone(Matrix4.IDENTITY, new Matrix4()),
    cameraPosition: new Cartesian3(-10, -10, -10),
  });
  define("modelCameraArena", {
    beginFrame() {},
    acquire: () => ({
      bindGroup: { kind: "cameraBindGroup" },
      dynamicOffsets: [],
    }),
    acquireLightSlice: () => ({ kind: "lightSlice" }),
  });
  define("uniformAllocator", { beginFrame() {} });
  context._environmentDemandRegistry = { getTelemetry: () => ({}) };
  context._environmentRefreshScheduler = { getTelemetry: () => ({}) };
  return context;
}

/**
 * A `WebGPUModelPipelineCache` made with `Object.create`; every pipeline it is
 * asked for is ready, and its default resources are opaque markers.
 */
function makePipelineCache(device) {
  const { MODEL_TOPOLOGY_TRIANGLE_LIST, WebGPUModelPipelineCache } =
    modelModule;
  const cache = Object.create(WebGPUModelPipelineCache.prototype);
  Object.assign(cache, {
    _device: device,
    _pickFormat: "bgra8unorm",
    _depthFormat: "depth24plus-stencil8",
    _pickLogDepthEnabled: false,
    _logDepthEnabled: false,
    _primitiveTopology: MODEL_TOPOLOGY_TRIANGLE_LIST,
    _pickPipelines: new Map(),
    _classificationPipelines: new Map(),
    _pipelines: new Map(),
    _sampleCount: 1,
    _metadataMatTransport: false,
    _metadataClassHash: 0,
    _customShaderClassHash: 0,
    _cameraBGL: { kind: "cameraBGL" },
    _instanceBGL: { kind: "instanceBGL" },
    _effectsBGL: { kind: "effectsBGL" },
    _sceneFormatGeneration: 0,
    _presentationFormat: "bgra8unorm",
    _splitEnabled: false,
    _modelColorEnabled: false,
    _silhouetteEnabled: false,
    _samplerCache: new Map(),
    _materialBGLCache: new Map(),
    _pipelineLayoutCache: new Map(),
    _shaderModuleCache: new Map(),
    _metadataShaderModuleCache: new Map(),
    _metadataWGSL: "",
    _metadataPickWGSL: "",
    _metadataPickClassHash: 0,
  });
  cache._getOrCreateShaderModule = () => ({ kind: "shaderModule" });
  cache._getOrCreatePipelineLayout = () => ({ kind: "pipelineLayout" });
  cache._getOrCreateMaterialBGL = (defines) => ({
    kind: "materialBGL",
    defines,
  });
  cache._defaultFeatureIdEntries = () => [];
  cache.getPipeline = (alphaMode) => ({ kind: "colorPipeline", alphaMode });
  cache.getDepthWritePipeline = () => ({ kind: "depthWritePipeline" });
  cache.getClassificationPipeline = () => ({ kind: "classificationPipeline" });
  cache.getOITColorConfig = () => null;
  cache.getSilhouetteModelPipeline = () => ({
    kind: "silhouetteStencilPipeline",
  });
  cache.getSilhouetteColorPipeline = (...args) => ({
    kind: "silhouetteColorPipeline",
    translucent: args[3],
  });
  for (const name of [
    "_defaultIBLCubemapView",
    "_defaultIBLSampler",
    "_defaultSHBuffer",
    "_defaultBrdfLutView",
    "_defaultBrdfLutSampler",
    "_defaultPropertyTexture",
    "_defaultPropertyTextureView",
    "_propertyTextureSampler",
    "_defaultWhiteTexture",
    "_defaultWhiteTextureView",
    "_defaultNormalTexture",
    "_defaultNormalTextureView",
    "_defaultBlackTexture",
    "_defaultBlackTextureView",
    "_defaultSampler",
    "_defaultNormalBuffer",
    "_defaultTangentBuffer",
    "_defaultUVBuffer",
    "_defaultColorBuffer",
    "_defaultJointsBuffer",
    "_defaultWeightsBuffer",
    "_defaultFeatureIdBuffer",
    "_defaultJointBuffer",
    "_defaultMorphDeltaBuffer",
    "_defaultMorphWeightBuffer",
    "_defaultInstancingBuffer",
    "_defaultInstanceBG",
    "_defaultFeatureUniformBuffer",
  ]) {
    cache[name] = { kind: name };
  }
  return cache;
}

/** One triangle with the given glTF material, in a model of one node. */
function makeModel(device, pipelineCache, material, modelOptions) {
  return {
    show: true,
    ready: true,
    customShader: undefined,
    classificationType: undefined,
    opaquePass: Pass.OPAQUE,
    _content: undefined,
    _cull: true,
    _minimumPixelSize: 0,
    shadows: 0,
    isInvisible: () => false,
    splitDirection: 0,
    color: undefined,
    silhouetteSize: 0,
    modelMatrix: undefined,
    allowPicking: true,
    structuralMetadata: undefined,
    ...modelOptions,
    _webgpuCache: {
      device,
      resourceGeneration: 1,
      pipelineCache,
      _enqueueTextureMipGeneration: undefined,
      _cancelTextureMipGeneration: undefined,
      cameraData: null,
      lightData: null,
      primitives: {},
      geometryViews: {},
      nodes: {},
    },
    _sceneGraph: {
      _runtimeNodes: [
        {
          runtimePrimitives: [
            {
              primitive: {
                attributes: [
                  {
                    semantic: "POSITION",
                    typedArray: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
                  },
                ],
                material,
              },
            },
          ],
        },
      ],
      _computedModelMatrix: undefined,
    },
  };
}

function makeFrameState(context) {
  const { Cartesian3, SceneMode } = modelModule;
  const plane = (x, y, z, w) => ({ x, y, z, w });
  return {
    context,
    commandList: [],
    commandsDeferred: 0,
    mode: SceneMode.SCENE3D,
    frameNumber: 1,
    cameraUnderground: false,
    passes: { render: true, pick: false, pickVoxel: false, offscreen: false },
    shadowMaps: [],
    cullingVolume: {
      planes: [
        plane(1, 0, 0, 1000),
        plane(-1, 0, 0, 1000),
        plane(0, 1, 0, 1000),
        plane(0, -1, 0, 1000),
        plane(0, 0, 1, 1000),
      ],
    },
    camera: { positionWC: new Cartesian3(-10, -10, -10) },
  };
}

const TRANSMISSION = { transmissionFactor: 1.0 };

// Every way a model primitive's colour command is built, with the pass it
// draws in and whether it carries `isTransmissive`.
const MODEL_CASES = [
  {
    name: "an opaque material without transmission",
    material: { doubleSided: false },
    pass: Pass.OPAQUE,
    isTransmissive: false,
  },
  {
    name: "an opaque transmissive material",
    material: { doubleSided: false, transmission: TRANSMISSION },
    pass: Pass.OPAQUE,
    isTransmissive: true,
  },
  {
    name: "a masked transmissive material",
    material: {
      doubleSided: false,
      alphaMode: "MASK",
      transmission: TRANSMISSION,
    },
    pass: Pass.OPAQUE,
    isTransmissive: true,
  },
  {
    name: "a transmissive material in 3D Tiles content",
    material: { doubleSided: false, transmission: TRANSMISSION },
    model: { opaquePass: Pass.CESIUM_3D_TILE },
    pass: Pass.CESIUM_3D_TILE,
    isTransmissive: true,
  },
  {
    name: "an alpha-blended transmissive material",
    material: {
      doubleSided: false,
      alphaMode: "BLEND",
      transmission: TRANSMISSION,
    },
    pass: Pass.TRANSLUCENT,
    isTransmissive: true,
  },
  {
    name: "a transmissive material on a terrain classification model",
    material: { doubleSided: false, transmission: TRANSMISSION },
    model: { classificationType: 0 },
    pass: Pass.TERRAIN_CLASSIFICATION,
    isTransmissive: false,
    sceneHasTransmission: true,
  },
];

test("the model renderer marks exactly the commands of transmissive materials isTransmissive, in the pass their alpha mode gives them", () => {
  for (const testCase of MODEL_CASES) {
    const device = makeDevice();
    const context = makeContext(device);
    const pipelineCache = makePipelineCache(device);
    const model = makeModel(
      device,
      pipelineCache,
      testCase.material,
      testCase.model,
    );
    const frameState = makeFrameState(context);
    try {
      modelModule.updateWebGPUModel(model, frameState);
    } catch (error) {
      // The bundle runs from a data URL; a raw stack would print all of it.
      assert.fail(`${testCase.name}: updateWebGPUModel threw ${error.message}`);
    }
    const colour = frameState.commandList.filter((cmd) => !cmd.pickOnly);
    assert.equal(
      colour.length,
      1,
      `${testCase.name}: one colour command (got ${frameState.commandList.length} commands)`,
    );
    assert.equal(
      colour[0].pass,
      testCase.pass,
      `${testCase.name}: drawn in ${PASS_NAMES[testCase.pass]}`,
    );
    assert.equal(
      colour[0].isTransmissive,
      testCase.isTransmissive,
      `${testCase.name}: isTransmissive is ${testCase.isTransmissive}`,
    );
    assert.equal(
      context._sceneHasTransmission,
      testCase.sceneHasTransmission ?? testCase.isTransmissive,
      `${testCase.name}: the frame's transmission flag matches`,
    );
  }
});

// A silhouetted model: its surface stamps the stencil and its silhouette
// colour command draws where the stencil is not stamped, in the pass the
// silhouette colour's alpha gives it.
const SILHOUETTE_CASES = [
  {
    name: "a transmissive material with an opaque silhouette",
    material: { doubleSided: false, transmission: TRANSMISSION },
    silhouetteAlpha: 1.0,
    surface: { pass: Pass.OPAQUE, isTransmissive: true },
    silhouettePass: Pass.OPAQUE,
  },
  {
    name: "a material without transmission with an opaque silhouette",
    material: { doubleSided: false },
    silhouetteAlpha: 1.0,
    surface: { pass: Pass.OPAQUE, isTransmissive: false },
    silhouettePass: Pass.OPAQUE,
  },
  {
    name: "a transmissive material with a translucent silhouette",
    material: { doubleSided: false, transmission: TRANSMISSION },
    silhouetteAlpha: 0.5,
    surface: { pass: Pass.OPAQUE, isTransmissive: true },
    silhouettePass: Pass.TRANSLUCENT,
  },
];

test("a model's silhouette colour command follows its surfaces: pushed after them, owned by the model, marked _drawsAfterOwnerSurfaces and not transmissive; the surface is not marked", () => {
  for (const testCase of SILHOUETTE_CASES) {
    const device = makeDevice();
    const context = makeContext(device);
    const pipelineCache = makePipelineCache(device);
    // Turning silhouettes on empties every pipeline map of the cache.
    pipelineCache._lifecycleEpoch = 0;
    for (const name of [
      "_pendingColorPipelines",
      "_snapPipelines",
      "_depthWritePipelines",
      "_velocityPipelines",
      "_silhouetteModelPipelines",
      "_silhouetteColorPipelines",
      "_pickHoverPipelines",
      "_pickPrecisePass1Pipelines",
      "_pickPrecisePass2Pipelines",
      "_pickMetadataPipelines",
    ]) {
      pipelineCache[name] = new Map();
    }
    const model = makeModel(device, pipelineCache, testCase.material, {
      silhouetteSize: 2.0,
      silhouetteColor: {
        red: 1.0,
        green: 0.0,
        blue: 0.0,
        alpha: testCase.silhouetteAlpha,
      },
    });
    const frameState = makeFrameState(context);
    try {
      modelModule.updateWebGPUModel(model, frameState);
    } catch (error) {
      // The bundle runs from a data URL; a raw stack would print all of it.
      assert.fail(`${testCase.name}: updateWebGPUModel threw ${error.message}`);
    }
    const colour = frameState.commandList.filter((cmd) => !cmd.pickOnly);
    assert.equal(
      colour.length,
      2,
      `${testCase.name}: a surface and a silhouette command (got ${frameState.commandList.length} commands)`,
    );
    const [surface, silhouette] = colour;
    assert.equal(
      surface.pass,
      testCase.surface.pass,
      `${testCase.name}: the surface is drawn in ${PASS_NAMES[testCase.surface.pass]}`,
    );
    assert.equal(
      surface.isTransmissive,
      testCase.surface.isTransmissive,
      `${testCase.name}: the surface's isTransmissive is ${testCase.surface.isTransmissive}`,
    );
    assert.notEqual(
      surface._drawsAfterOwnerSurfaces,
      true,
      `${testCase.name}: the surface is not marked to draw after its owner's surfaces`,
    );
    assert.equal(
      silhouette.pipeline?.kind,
      "silhouetteColorPipeline",
      `${testCase.name}: the second command is the silhouette colour command`,
    );
    assert.equal(
      silhouette.pass,
      testCase.silhouettePass,
      `${testCase.name}: the silhouette is drawn in ${PASS_NAMES[testCase.silhouettePass]}`,
    );
    assert.equal(
      silhouette._drawsAfterOwnerSurfaces,
      true,
      `${testCase.name}: the silhouette is marked to draw after its owner's surfaces`,
    );
    assert.equal(
      silhouette.owner,
      model,
      `${testCase.name}: the silhouette's owner is the model`,
    );
    assert.equal(
      surface.owner,
      model,
      `${testCase.name}: the surface's owner is the model`,
    );
    assert.equal(
      silhouette.isTransmissive,
      false,
      `${testCase.name}: the silhouette is not transmissive`,
    );
  }
});
