// globe-terrain-debug-views.spec.mjs - the globe's three terrain debug views on WebGPU devices with and without the `primitive-index` feature.
// @purpose Drives the real globe renderer (its tile loop, ocean tier and camera uniform packer), its debug-fragment shader factory and pipeline selectors, the central pipeline cache, the primitive-index utilities, the feature negotiator, the device pool, the loss-recovery manager and the WebGPUContext capability getter against fake adapters and devices that apply the WebGPU rules for `@builtin(primitive_index)` (a device created with the `primitive-index` feature, a module that opens with `enable primitive_index;` before every declaration), and asserts what the engine requests from the adapter, which WGSL it hands the device, which debug views get a pipeline and on which passes, the sea-lid record under those views, that no debug pipeline moves the enhanced ocean's classic-to-enhanced fade, and what `supportsTriangulationDebug` answers on a first, a shared and a replacement device.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import {
  engineShaderPath,
  readEngineShader,
} from "./lib/engine-shader-source.mjs";
import {
  initSync as initNagaSync,
  validate_wgsl as validateWgsl,
} from "../../packages/engine/Source/ThirdParty/naga-wasm/naga_wasm.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENGINE_SOURCE = path.join(ROOT, "packages/engine/Source");
const WEBGPU_DIR = path.join(ENGINE_SOURCE, "Renderer/WebGPU");

initNagaSync({
  module: fs.readFileSync(
    path.join(ENGINE_SOURCE, "ThirdParty/naga-wasm/naga_wasm_bg.wasm"),
  ),
});

const FEATURE = "primitive-index";
const DIRECTIVE = "enable primitive_index;";
const GLOBE_WGSL = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");

globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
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
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};

// ─────────────────────────────────────────────────────────────────────────────
// The WebGPU rules the fakes apply. WGSL's enable-extension table pairs
// `primitive_index` with the GPUFeatureName "primitive-index"; a directive must
// precede every declaration; createShaderModule reports a validation error for
// an enable whose feature the device was not created with, and for a builtin
// used without its extension; requestDevice rejects a feature the adapter does
// not offer.
// ─────────────────────────────────────────────────────────────────────────────

// WGSL (and TS) text without its line and block comments.
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
}

const BUILTIN_RE = /@builtin\s*\(\s*primitive_index\s*\)/;

/** What a device with `features` reports for a module with `code`. */
function shaderModuleErrors(code, features) {
  const text = stripComments(code);
  const errors = [];
  const directive = /\benable\s+primitive_index\s*;/.exec(text);
  if (directive) {
    if (!features.has(FEATURE)) {
      errors.push(
        "enable primitive_index; names an extension whose feature the device was not created with",
      );
    }
    const before = text
      .slice(0, directive.index)
      .replace(/\b(?:enable|requires|diagnostic)\b[^;]*;/g, "");
    if (before.trim() !== "") {
      errors.push("a directive after a declaration");
    }
  } else if (BUILTIN_RE.test(text)) {
    errors.push(
      "use of '@builtin(primitive_index)' requires enabling extension 'primitive_index'",
    );
  }
  return errors;
}

function fragmentEntryPoints(code) {
  return [...stripComments(code).matchAll(/@fragment\s+fn\s+(\w+)/g)].map(
    (m) => m[1],
  );
}

function makeDevice(featureList, name, { rejectModule = null } = {}) {
  const features = new Set(featureList);
  const log = { modules: [], pipelines: [], uncaptured: [] };
  const scopes = [];
  const report = (errors) => {
    const scope = scopes.at(-1);
    (scope ? scope.errors : log.uncaptured).push(...errors);
  };
  let settleLost;
  const device = {
    name,
    features,
    limits: { maxSampledTexturesPerShaderStage: 32 },
    lost: new Promise((resolve) => {
      settleLost = resolve;
    }),
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
    },
    pushErrorScope(filter) {
      scopes.push({ filter, errors: [] });
    },
    popErrorScope() {
      const scope = scopes.pop();
      const first = scope?.errors[0];
      return Promise.resolve(first === undefined ? null : { message: first });
    },
    createShaderModule(descriptor) {
      const errors = shaderModuleErrors(descriptor.code, features);
      // A device that refuses a module for a reason of its own (a driver bug).
      if (rejectModule?.test(descriptor.label ?? "")) {
        errors.push("the device refused this module");
      }
      const module = {
        __kind: "shader",
        label: descriptor.label,
        code: descriptor.code,
        errors,
        fragmentEntryPoints: fragmentEntryPoints(descriptor.code),
      };
      log.modules.push(module);
      report(errors);
      return module;
    },
    createRenderPipeline(descriptor) {
      const errors = [];
      for (const stage of [descriptor.vertex, descriptor.fragment]) {
        if (stage && stage.module.errors.length > 0) {
          errors.push(`stage module ${stage.module.label} is invalid`);
        }
      }
      if (
        descriptor.fragment &&
        !descriptor.fragment.module.fragmentEntryPoints.includes(
          descriptor.fragment.entryPoint,
        )
      ) {
        errors.push(
          `no fragment entry point ${descriptor.fragment.entryPoint}`,
        );
      }
      const pipeline = { __kind: "pipeline", descriptor, errors };
      log.pipelines.push(pipeline);
      report(errors);
      return pipeline;
    },
    createRenderPipelineAsync(descriptor) {
      const pipeline = device.createRenderPipeline(descriptor);
      return pipeline.errors.length > 0
        ? Promise.reject(new Error(pipeline.errors[0]))
        : Promise.resolve(pipeline);
    },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createSampler: (descriptor) => ({ ...descriptor }),
    createBuffer: () => ({ destroy() {} }),
    createTexture: (descriptor) => ({
      ...descriptor,
      createView: () => ({}),
      destroy() {},
    }),
    destroy() {
      settleLost({ reason: "destroyed", message: "destroyed" });
    },
  };
  return {
    device,
    log,
    lose: () => settleLost({ reason: "unknown", message: "GPU process gone" }),
  };
}

/** A fake adapter: requestDevice grants exactly the requested features. */
function makeAdapter(featureList, name) {
  const requests = [];
  const made = [];
  const adapter = {
    name,
    features: new Set(featureList),
    limits: {},
    info: {},
    async requestDevice(descriptor = {}) {
      const requiredFeatures = [...(descriptor.requiredFeatures ?? [])];
      requests.push({ requiredFeatures });
      for (const feature of requiredFeatures) {
        if (!adapter.features.has(feature)) {
          throw new TypeError(`${feature} is not supported by ${name}`);
        }
      }
      const fake = makeDevice(requiredFeatures, `${name}/device${made.length}`);
      made.push(fake);
      return fake.device;
    },
  };
  return { adapter, requests, made };
}

const fakeGpu = {
  adapters: [],
  requestAdapter: async () => fakeGpu.adapters.shift() ?? null,
  getPreferredCanvasFormat: () => "bgra8unorm",
};
Object.defineProperty(globalThis.navigator, "gpu", {
  value: fakeGpu,
  configurable: true,
  writable: true,
});

// ─────────────────────────────────────────────────────────────────────────────
// The real engine graph: one bundle, so the pool the recovery manager reaches
// is the pool the spec acquires from.
// ─────────────────────────────────────────────────────────────────────────────

const REAL = [
  "WebGPUGlobeSurfaceRenderer.ts",
  "WebGPUGlobeFrameEffectsBindGroups.ts",
  "WebGPUGlobeWaterAndMaterialBindGroups.ts",
  "WebGPUGlobeTilePassBatcher.ts",
  "WebGPUGlobeCaptureAndWireframeCommands.ts",
  "WebGPUGlobeSurfacePipelines.ts",
  "WebGPUGlobeDerivedPassPipelines.ts",
  "WebGPUGlobeSurfacePipelineKey.ts",
  "WebGPUGlobeSurfaceShaders.ts",
  "WebGPUGlobeSurfaceTypes.ts",
  "WebGPUGlobeSurfaceOceanTiers.ts",
  "WebGPUShaderModuleCache.ts",
  "WebGPUShaderPreprocessor.ts",
  "WebGPUShaderDefines.ts",
  "WebGPURenderPipelineCache.ts",
  "WebGPURenderPipelineTypes.ts",
  "WebGPURenderPipelineDescriptorBuilder.ts",
  "WebGPURenderPipelineAsyncWarmup.ts",
  "WebGPUDeviceInvalidationBus.ts",
  "WebGPUPrimitiveIndexUtils.ts",
  "WebGPUFeatureFlags.ts",
  "WebGPUDevicePool.ts",
  "WebGPUDeviceLossRecovery.ts",
  "WebGPUDeviceRuntimeCapabilities.ts",
  "WebGPUContext.ts",
  "WebGPUContextDeviceLoss.ts",
  "RendererType.ts",
  "defined.js",
];

const ENTRY = [
  'export { WebGPUGlobeSurfaceRenderer } from "./WebGPUGlobeSurfaceRenderer.js";',
  'export { buildPipelineDescriptor, selectDebugFragmentPipeline, selectPipeline } from "./WebGPUGlobeSurfacePipelines.js";',
  'export { getDebugFragmentShaderModule } from "./WebGPUGlobeSurfaceShaders.js";',
  'export { GLOBE_SEA_LID_FRAGMENT_ENTRY, globeDrewSeaWithoutLid, noteGlobeDepthPipeline } from "./WebGPUGlobeSurfaceOceanTiers.js";',
  'export { ShaderDefine } from "./WebGPUShaderDefines.js";',
  'export { PRIMITIVE_INDEX_ENABLE_DIRECTIVE, PRIMITIVE_INDEX_FEATURE, WebGPUPrimitiveIndexUtils } from "./WebGPUPrimitiveIndexUtils.js";',
  'export { DESIRED_FEATURES } from "./WebGPUFeatureFlags.js";',
  'export { WebGPUDevicePool } from "./WebGPUDevicePool.js";',
  'export { DeviceLossState, WebGPUDeviceLossRecovery } from "./WebGPUDeviceLossRecovery.js";',
  'export { buildDeviceLossRecoveryFor } from "./WebGPUContextDeviceLoss.js";',
  'export { markDeviceLost } from "./WebGPUDeviceInvalidationBus.js";',
  'export { WebGPUContext } from "./WebGPUContext.js";',
].join("\n");

const ns = await bundle({
  path: path.join(WEBGPU_DIR, "__globe-terrain-debug-views-spec.ts"),
  source: ENTRY,
  real: REAL,
  preseed: REAL.filter((name) => name.endsWith(".ts")).map((name) =>
    fs.existsSync(path.join(WEBGPU_DIR, name))
      ? path.join(WEBGPU_DIR, name)
      : path.join(ENGINE_SOURCE, "Renderer", name),
  ),
});

// DebugFragmentMode is a const enum; its values are fixed by the type's doc.
const MODES = [
  { name: "triangulation", mode: 1, entry: "fragmentDebugTri" },
  { name: "terrain LOD", mode: 2, entry: "fragmentDebugLod" },
  { name: "terrain normals", mode: 3, entry: "fragmentDebugNormal" },
];
const TILE = {
  isQuantized: false,
  hasNormals: true,
  hasWebMercatorT: false,
  isBlend: false,
  strideBytes: 36,
};

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function bootRenderer(device, { enhancedOcean = false } = {}) {
  const renderer = new ns.WebGPUGlobeSurfaceRenderer();
  renderer.initialize(device, GLOBE_WGSL, "bgra8unorm");
  renderer._logDepthEnabled = true;
  if (enhancedOcean) {
    renderer._applyEnhancedOceanState(true);
  }
  return renderer;
}

function selectDebug(renderer, mode, geodetic = false) {
  return ns.selectDebugFragmentPipeline(
    renderer,
    mode,
    TILE.isQuantized,
    TILE.hasNormals,
    TILE.hasWebMercatorT,
    TILE.isBlend,
    TILE.strideBytes,
    geodetic,
  );
}

/** A WebGPUContext as `_initialize` leaves it, on `device`. */
function contextOn(device) {
  const context = Object.create(ns.WebGPUContext.prototype);
  context._device = device;
  context._isDestroyed = false;
  // The backing field of the real `_isTerminallyLost` accessor, as the constructor leaves it.
  context._terminallyLost = false;
  context._primitiveIndexUtilsCache = ns.WebGPUPrimitiveIndexUtils;
  return context;
}

/**
 * A WebGPUContext on an acquired device, wired to the real loss-recovery
 * manager through the real host adapter (`buildDeviceLossRecoveryFor`), with
 * the context's re-initialization hooks reduced to no-ops.
 */
function recoveringContext({ device, adapter }, options) {
  const context = contextOn(device);
  const own = {
    _adapter: adapter,
    _deviceFromPool: true,
    _options: options,
    _context: {},
    _initializeContextLimits() {},
    _reconfigureCanvas() {},
    _initializeDefaultTextures() {},
    _clearAllCaches() {},
    _rollbackRecoveredDevice() {},
    destroy() {},
  };
  for (const [key, value] of Object.entries(own)) {
    Object.defineProperty(context, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  return context;
}

/**
 * Naga cannot parse `enable primitive_index;` yet, but it enforces the rule
 * that a directive precedes every declaration. Swapping the directive for one
 * Naga knows keeps its position and validates everything else.
 */
function nagaEntryPoints(code) {
  const parsed = JSON.parse(
    validateWgsl(code.split(DIRECTIVE).join("enable f16;")),
  );
  return parsed.entryPoints.map((entry) => entry.name).sort();
}

/** A renderer that has selected each debug view's pipeline, for its modules. */
function viewsOn(device, { enhancedOcean = false, geodetic = false } = {}) {
  const renderer = bootRenderer(device, { enhancedOcean });
  for (const { mode } of MODES) {
    selectDebug(renderer, mode, geodetic);
  }
  return { renderer };
}

// ─────────────────────────────────────────────────────────────────────────────
// The renderer's real tile loop: `createTileCommands`, with the real pipeline
// selection, shader factory, wireframe module, sea-lid record, ocean tier and
// camera uniform packer, in a bundle of its own. What the loop reaches besides
// those is a bounded fake (as the ocean refraction spec fakes it): tile
// buffers, the tile uniforms, bind groups, the globe material's text helpers.
// B1 hands the loop a central pipeline cache that creates every pipeline on
// the fake device, which checks it as WebGPU would; B3 hands it the real
// `WebGPURenderPipelineCache`, over a device whose asynchronous compiles the
// spec holds and releases.
// ─────────────────────────────────────────────────────────────────────────────

const TILE_LOOP_REAL = [
  "WebGPUGlobeSurfaceRenderer.ts",
  "WebGPUGlobeFrameEffectsBindGroups.ts",
  "WebGPUGlobeWaterAndMaterialBindGroups.ts",
  "WebGPUGlobeTilePassBatcher.ts",
  "WebGPUGlobeCaptureAndWireframeCommands.ts",
  "WebGPUGlobeSurfaceTypes.ts",
  "WebGPUGlobeSurfacePipelines.ts",
  // The colour targets of every globe pipeline descriptor.
  "WebGPUSceneFBTargetHelpers.ts",
  "WebGPUGlobeDerivedPassPipelines.ts",
  "WebGPUGlobeSurfacePipelineKey.ts",
  "WebGPUGlobeSurfaceShaders.ts",
  "WebGPUGlobeSurfaceOceanTiers.ts",
  "WebGPUGlobeSurfaceWireframe.ts",
  "WebGPUPickCommandHelpers.ts",
  "WebGPUShaderModuleCache.ts",
  "WebGPUShaderPreprocessor.ts",
  "WebGPUShaderDefines.ts",
  "WebGPUPrimitiveIndexUtils.ts",
  "WebGPUDeviceInvalidationBus.ts",
  "webgpuTypeHelpers.ts",
  // The camera uniforms every tile command binds, which pack the ocean
  // tier's deficit, and the central pipeline cache, as the renderer has them.
  "WebGPUGlobeSurfaceCameraUB.ts",
  "WebGPUGlobeSurfaceCameraBlocksUB.ts",
  "WebGPUOceanWeatherCoupling.ts",
  "WebGPUGlobeSurfaceWaterUB.ts",
  "WebGPUCloudShadowFrame.ts",
  "WebGPURenderPipelineCache.ts",
  "WebGPURenderPipelineTypes.ts",
  "WebGPURenderPipelineDescriptorBuilder.ts",
  "WebGPURenderPipelineAsyncWarmup.ts",
  "WebGPUSceneFBTargetHelpers.ts",
  "WebGPUPipelineDescriptorUtils.ts",
  "WebGPUDepthConfig.ts",
  "CelestialWaterReflection.js",
];
const tileLoop = await bundle({
  path: path.join(WEBGPU_DIR, "__globe-terrain-debug-views-tile-loop.ts"),
  source: [
    'export { WebGPUGlobeSurfaceRenderer } from "./WebGPUGlobeSurfaceRenderer.js";',
    'export { GlobeOceanTierTransition, GlobeUnderwaterWarmPlan, OCEAN_TRANSITION_DURATION_MS, globeDrewSeaWithoutLid, noteGlobeDepthPipeline } from "./WebGPUGlobeSurfaceOceanTiers.js";',
    'export { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";',
    'export { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";',
    'export { isDeviceSuspect } from "./WebGPUDeviceInvalidationBus.js";',
    'export { CAMERA_UNIFORM_BYTES, CAMERA_UNIFORM_FLOATS } from "./WebGPUGlobeSurfaceTypes.js";',
  ].join("\n"),
  real: TILE_LOOP_REAL,
  realDir: path.join(ENGINE_SOURCE, "Core"),
  preseed: TILE_LOOP_REAL.filter((name) => name.endsWith(".ts")).map((name) =>
    path.join(WEBGPU_DIR, name),
  ),
  stubSources: {
    "./WebGPURTEAssertions.js":
      "export const assertCameraRTERoundTrip = () => {};",
    "../../Scene/GlobeSurfaceTileProviderRendering.js":
      "export const isUndergroundVisible = (_tp, fs) => Boolean(fs?.cameraUnderground);",
    "./WebGPULogDepth.js":
      "export const recordLogDepthEncoder = () => {};\nexport const isWebGPULogDepthActive = () => false;\nexport const isWebGPUPickLogDepthActive = () => false;",
    "./WebGPUGlobeSurfaceTileBuffers.js":
      "export const getTileKey = (t) => `${t.level}_${t.x}_${t.y}`;\nexport const getOrCreateTileBuffers = () => ({ vertexBuffer: {}, indexBuffer: { size: 4800 }, indexCount: 1200, indexFormat: 'uint16', strideFloats: 6, strideBytes: 24, isQuantized: false, hasNormals: true, hasWebMercatorT: false, hasGeodeticSurfaceNormals: false, shadowCastUB: {} });\nexport const evictStaleResources = () => {};\nexport const removeImageryTexture = () => {};",
    "./WebGPUGlobeSurfaceTileUB.js":
      "export const createTileUniformBuffer = () => ({ buffer: {}, offset: 0, size: 2000 });",
    "./WebGPUGlobeMaterial.js": [
      "export const buildMaterialPrelude = () => ({ prelude: '', uboLayout: [], uboSize: 16, textureNames: [] });",
      "export const rewriteMaterialBody = (body) => body;",
      "export const assembleMaterialWGSLSource = (base) => base;",
      "export const packMaterialUBO = () => new Float32Array(4);",
      "export const aggregateCompositeUniforms = () => ({});",
      "export const resolveMaterialTextureView = () => null;",
      "export const warnGlobeMaterialFallback = () => {};",
    ].join("\n"),
  },
});

const MATERIAL = {
  type: "SpecMaterial",
  uniforms: {},
  wgslShaderSource: "fn specMaterial() {}",
};

/** A central pipeline cache that creates each pipeline on the device. */
function makeCentral(device, compiled = () => true) {
  const made = new Map();
  return {
    compiled,
    getPipelineSync(descriptor) {
      if (typeof descriptor?.name !== "string") {
        return null;
      }
      if (!this.compiled(descriptor.name)) {
        return null;
      }
      if (!made.has(descriptor.name)) {
        made.set(
          descriptor.name,
          device.createRenderPipeline({
            ...descriptor,
            label: descriptor.name,
          }),
        );
      }
      return made.get(descriptor.name);
    },
    getPipeline() {
      return new Promise(() => {});
    },
    warm() {},
  };
}

/**
 * A globe renderer on `device`, as `initialize` and the first frame leave it:
 * `slots` imagery layers per pass, the ocean tier on the clock `now`, and the
 * central pipeline cache `central` (by default one that creates on demand).
 */
function makeTileRenderer(
  device,
  { compiled, central = null, slots = 16, now = () => 1000 } = {},
) {
  const nothing = () => ({});
  return Object.assign(
    Object.create(tileLoop.WebGPUGlobeSurfaceRenderer.prototype),
    {
      _isInitialized: true,
      _device: device,
      _shaderCode: GLOBE_WGSL,
      _shaderModuleCache: new tileLoop.WebGPUShaderModuleCache(device),
      _scenePipelineFormatGeneration: 0,
      _imagerySlotCount: slots,
      _lastProbeFlag: false,
      _diagTileCount: 0,
      _diagShouldLog: () => false,
      _cameraUniformData: new Float32Array(tileLoop.CAMERA_UNIFORM_FLOATS),
      _cameraMvpScratch: new Float64Array(16),
      _enhancedOceanEnabled: false,
      _underwaterOpticsEnabled: false,
      _waterProviderParityEnabled: false,
      _oceanTier: new tileLoop.GlobeOceanTierTransition(now),
      _underwaterWarmPlan: new tileLoop.GlobeUnderwaterWarmPlan(),
      _bindGroupCache: { beginFrame: nothing },
      _eclipseUniforms: { prepare: nothing },
      _getOrCreateBindGroup0: () => ({ bindGroup: {}, dynamicOffsets: [0, 0] }),
      _createTextureBindGroup: nothing,
      _createWaterOceanBindGroup: nothing,
      _getOrCreateFrameEffectsBindGroup: nothing,
      _createWaterOceanMaterialBindGroup: nothing,
      _centralPipelineCache: central ?? makeCentral(device, compiled),
      _pipelineCache: new Map(),
      _fallbackPipelineCache: new Map(),
      _debugFragmentPipelineCache: new Map(),
      _wireframePipelineCache: new Map(),
      _wireframeIndexCache: new Map(),
      _capturePipelineCache: new Map(),
      _materialPipelineCache: new Map(),
      _debugFragmentShaderModules: new Map(),
      _clipDistancesShaderModules: new Map(),
      _canvasFormat: "rgba16float",
      // A multisampled scene, so the pick descriptor's single-sample rename
      // has a suffix to rewrite.
      _sampleCount: 4,
      _pipelineLayout: { label: "globe pipeline layout" },
      _logDepthEnabled: false,
      _imageryReduced: false,
    },
  );
}

const VIEW_FLAGS = {
  triangulation: "debugShowTriangulation",
  "terrain LOD": "debugShowTerrainLOD",
  "terrain normals": "debugShowTerrainNormals",
};
let tileFrameNumber = 1000;

const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const EYE_WC = { x: 6388137.0, y: 0.0, z: 0.0 };

/** The UniformState members the camera uniform packer reads. */
function uniformStateAt() {
  return {
    view: identity(),
    projection: identity(),
    modelViewProjectionRelativeToEye: identity(),
    previousViewProjection: identity(),
    encodedCameraPositionMCHigh: { ...EYE_WC },
    encodedCameraPositionMCLow: { x: 0, y: 0, z: 0 },
    cameraPosition: { ...EYE_WC },
    lightDirectionEC: { x: 0, y: 0, z: 1 },
    sunDirectionWC: { x: 1, y: 0, z: 0 },
    lightDirectionWC: { x: 1, y: 0, z: 0 },
    lightColor: { x: 1, y: 1, z: 1 },
    pixelRatio: 1,
    gamma: 2.2,
    eyeHeight: 10000.0,
  };
}

// The camera uniform lane the packer writes the ocean tier's deficit into,
// found from the packer itself (`deficitLane` below).
let DEFICIT_LANE = -1;

/**
 * One frame of one globe tile through the real `createTileCommands`: the
 * commands it builds, each as the pipeline it draws, whether the frame's
 * record keeps the globe's sea, the deficit each command's camera uniforms
 * pack, and whether the frame asked for another.
 */
function drawTile(renderer, { views = [], globe = {}, enhancedOcean = true }) {
  const packed = [];
  const frameState = {
    frameNumber: tileFrameNumber++,
    mode: 3,
    afterRender: [],
    camera: { positionWC: { ...EYE_WC }, position: { ...EYE_WC } },
    fog: { enabled: false, density: 0 },
    verticalExaggeration: 1,
    context: {
      uniformAllocator: {
        allocateAndWrite: (data, size) => {
          if (size === tileLoop.CAMERA_UNIFORM_BYTES) {
            packed.push(
              new Float32Array(
                data.buffer.slice(
                  data.byteOffset,
                  data.byteOffset + data.byteLength,
                ),
              ),
            );
          }
          return { buffer: {}, offset: 0 };
        },
      },
      useHardwareClipDistances: globe.clipDistances === true,
    },
  };
  for (const view of views) {
    frameState[VIEW_FLAGS[view]] = true;
  }
  if (globe.translucent) {
    frameState.globeTranslucencyState = {
      translucent: true,
      _backFaceTranslucent: globe.translucentBackFace === true,
    };
  }
  const tileProvider = { showSkirts: true, enableEnhancedOcean: enhancedOcean };
  if (globe.clipDistances) {
    tileProvider.clippingPlanes = { length: 1, unionClippingRegions: true };
  }
  if (globe.material) {
    tileProvider.material = MATERIAL;
  }
  if (globe.backFaceCulling === false) {
    tileProvider.backFaceCulling = false;
  }
  const built = renderer.createTileCommands(
    {
      level: 12,
      x: 410,
      y: 905,
      rectangle: { west: 0.0, south: 0.0, east: 0.01, north: 0.01 },
    },
    {
      renderedMesh: {
        center: { x: 0, y: 0, z: 0 },
        indexCountWithoutSkirts: 960,
        indices: new Uint16Array([0, 1, 2, 2, 1, 3]),
      },
      // Ready imagery layers; more than the renderer's slots per pass make
      // the tile draw imagery overdraw passes.
      imagery: Array.from({ length: globe.imageryLayers ?? 0 }, () => ({
        readyImagery: { imageryLayer: {} },
      })),
    },
    tileProvider,
    frameState,
    uniformStateAt(),
  );
  const commands = built ?? [];
  const drawn = commands.map(({ pipeline }) => {
    const descriptor = pipeline.descriptor;
    return {
      name: descriptor.label ?? descriptor.name,
      fragmentEntry: descriptor.fragment?.entryPoint,
      fragmentModule: descriptor.fragment?.module?.label,
      blend: Boolean(descriptor.fragment?.targets?.[0]?.blend),
      cullMode: descriptor.primitive?.cullMode,
      depthWrite: descriptor.depthStencil?.depthWriteEnabled,
      errors: pipeline.errors,
    };
  });
  return {
    commands,
    drawn,
    keepsTheSea: tileLoop.globeDrewSeaWithoutLid(frameState),
    packed,
    deficits: packed.map((data) => data[DEFICIT_LANE]),
    frameRequested: frameState.afterRender.length > 0,
    // The builder's other outputs: the passes it wanted and could not build
    // (`frameState.commandsDeferred`, which `scene.renderReady` reads), and
    // the null of a tile that built nothing (which its caller counts).
    outputs: {
      commandsDeferred: frameState.commandsDeferred ?? 0,
      nullReturn: built === null,
    },
  };
}

// The drawn commands on one line, so a failing comparison stays short.
const signature = (drawn) =>
  drawn
    .map((p) =>
      [
        p.name,
        p.fragmentEntry,
        p.fragmentModule,
        p.blend,
        p.cullMode,
        p.depthWrite,
        p.errors.length,
      ].join("|"),
    )
    .join(" ; ");

/** Whether the real tile loop draws `view`'s own pipeline on `device`. */
function drawsView(device, view) {
  const { drawn } = drawTile(makeTileRenderer(device), { views: [view] });
  const entry = MODES.find((m) => m.name === view).entry;
  return drawn.some((p) => p.fragmentEntry === entry && p.errors.length === 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// A. Every WGSL source the engine compiles, or hands out as text, that takes
//    `@builtin(primitive_index)`.
// ─────────────────────────────────────────────────────────────────────────────

const WITH = () => makeDevice([FEATURE], "with");
const WITHOUT = () => makeDevice([], "without");

/**
 * The camera uniform lane the real packer writes the ocean tier's deficit
 * into: the one lane that differs between two frames whose deficits differ.
 */
function deficitLane() {
  const lanesFor = (deficit) => {
    const renderer = makeTileRenderer(WITH().device);
    renderer._getOceanTransitionDeficit = () => deficit;
    return drawTile(renderer, { enhancedOcean: false }).packed[0];
  };
  const low = lanesFor(0.25);
  const high = lanesFor(0.75);
  const lanes = [...low.keys()].filter((i) => low[i] !== high[i]);
  assert.equal(lanes.length, 1, `one lane carries the deficit: ${lanes}`);
  assert.deepEqual(
    [low[lanes[0]], high[lanes[0]]],
    [0.25, 0.75],
    "the packer writes the tier's deficit as it reads it",
  );
  return lanes[0];
}
DEFICIT_LANE = deficitLane();

function debugModuleCode(device, options) {
  const { renderer } = viewsOn(device, options);
  const modules = [...renderer._debugFragmentShaderModules.values()];
  assert.equal(modules.length, 1, "one debug module per define-set");
  return modules[0];
}

const SOURCES = [
  {
    source: "globe debug module, device with the feature, classic ocean",
    file: "Renderer/WebGPU/WebGPUGlobeSurfaceShaders.ts",
    make: () => {
      const { device } = WITH();
      return { device, module: debugModuleCode(device) };
    },
    directive: true,
    pick: /^fragmentDebug/,
    entries: ["fragmentDebugLod", "fragmentDebugNormal", "fragmentDebugTri"],
  },
  {
    source:
      "globe debug module, device with the feature, enhanced ocean, geodetic normals",
    file: "Renderer/WebGPU/WebGPUGlobeSurfaceShaders.ts",
    make: () => {
      const { device } = WITH();
      return {
        device,
        module: debugModuleCode(device, {
          enhancedOcean: true,
          geodetic: true,
        }),
      };
    },
    directive: true,
    pick: /^fragmentDebug/,
    entries: ["fragmentDebugLod", "fragmentDebugNormal", "fragmentDebugTri"],
  },
  {
    source: "globe debug module, device without the feature, classic ocean",
    file: "Renderer/WebGPU/WebGPUGlobeSurfaceShaders.ts",
    make: () => {
      const { device } = WITHOUT();
      return { device, module: debugModuleCode(device) };
    },
    directive: false,
    pick: /^fragmentDebug/,
    entries: ["fragmentDebugLod", "fragmentDebugNormal"],
  },
  {
    source:
      "globe debug module, device without the feature, enhanced ocean, geodetic normals",
    file: "Renderer/WebGPU/WebGPUGlobeSurfaceShaders.ts",
    make: () => {
      const { device } = WITHOUT();
      return {
        device,
        module: debugModuleCode(device, {
          enhancedOcean: true,
          geodetic: true,
        }),
      };
    },
    directive: false,
    pick: /^fragmentDebug/,
    entries: ["fragmentDebugLod", "fragmentDebugNormal"],
  },
  {
    source: "WebGPUPrimitiveIndexUtils.generateFaceColorWGSL",
    file: "Renderer/WebGPU/WebGPUPrimitiveIndexUtils.ts",
    make: () => {
      const { device } = WITH();
      const code = ns.WebGPUPrimitiveIndexUtils.generateFaceColorWGSL();
      return { device, module: device.createShaderModule({ code }) };
    },
    directive: true,
    pick: /^fragment/,
    entries: ["fragmentMain"],
  },
  {
    source: "WebGPUPrimitiveIndexUtils.generatePrimitivePickWGSL",
    file: "Renderer/WebGPU/WebGPUPrimitiveIndexUtils.ts",
    make: () => {
      const { device } = WITH();
      const code = ns.WebGPUPrimitiveIndexUtils.generatePrimitivePickWGSL();
      return { device, module: device.createShaderModule({ code }) };
    },
    directive: true,
    pick: /^fragment/,
    entries: ["fragmentMain"],
  },
];

test("A1. every primitive_index source carries the directive on a device with the feature, and the device accepts it", () => {
  for (const row of SOURCES) {
    const { module } = row.make();
    const code = module.code;
    assert.deepEqual(
      module.errors,
      [],
      `${row.source}: the device must accept the module`,
    );
    const text = stripComments(code);
    if (row.directive) {
      assert.equal(
        text.trimStart().startsWith(DIRECTIVE),
        true,
        `${row.source}: the module must open with ${DIRECTIVE}`,
      );
      assert.equal(
        text.split(DIRECTIVE).length,
        2,
        `${row.source}: the directive appears once`,
      );
    } else {
      assert.equal(
        /primitive_index/.test(text),
        false,
        `${row.source}: without the feature the module names primitive_index nowhere`,
      );
    }
    assert.deepEqual(
      nagaEntryPoints(code).filter((name) => row.pick.test(name)),
      [...row.entries].sort(),
      `${row.source}: Naga validates the module and finds its fragment entry points`,
    );
  }
});

test("A2. the directive's position is what Naga checks: moved after a declaration, the module is refused", () => {
  const { module } = SOURCES[0].make();
  const moved = module.code.replace(`${DIRECTIVE}\n`, "") + `\n${DIRECTIVE}\n`;
  assert.throws(() => nagaEntryPoints(moved), /global directive/);
  assert.deepEqual(shaderModuleErrors(moved, new Set([FEATURE])), [
    "a directive after a declaration",
  ]);
});

test("A3. the support probe compiles nothing and answers the device's feature set", () => {
  for (const [make, expected] of [
    [WITH, true],
    [WITHOUT, false],
  ]) {
    const { device, log } = make();
    assert.equal(ns.WebGPUPrimitiveIndexUtils.isSupported(device), expected);
    assert.equal(ns.WebGPUPrimitiveIndexUtils.isSupported(device), expected);
    assert.equal(log.modules.length, 0, "isSupported creates no module");
  }
  assert.equal(ns.PRIMITIVE_INDEX_FEATURE, FEATURE);
  assert.equal(ns.PRIMITIVE_INDEX_ENABLE_DIRECTIVE, DIRECTIVE);
});

function engineFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ENGINE_SOURCE, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (rel !== "ThirdParty") {
        engineFiles(full, out);
      }
    } else if (
      /\.(ts|js|wgsl)$/.test(entry.name) &&
      // Shader `.js` files are build output generated from the `.wgsl` beside them.
      !(rel.startsWith("Shaders/") && entry.name.endsWith(".js"))
    ) {
      out.push(rel);
    }
  }
  return out;
}

test("A4. the class is closed: no other engine source takes @builtin(primitive_index), and the chunk is built by no one", () => {
  const files = engineFiles(ENGINE_SOURCE);
  const takers = files
    .filter((rel) =>
      BUILTIN_RE.test(
        stripComments(fs.readFileSync(path.join(ENGINE_SOURCE, rel), "utf8")),
      ),
    )
    .sort();
  assert.deepEqual(
    takers,
    [...new Set(SOURCES.map((row) => row.file))].sort(),
    "every engine source that takes the builtin is a row of SOURCES",
  );
  // The chunk's path below packages/engine/Source, from the kit's reader.
  const chunk = path
    .relative(
      ENGINE_SOURCE,
      engineShaderPath(
        "Shaders/WebGPU/chunks/functions/csm_primitiveIndex.wgsl",
      ),
    )
    .split(path.sep)
    .join("/");
  assert.equal(files.includes(chunk), true);
  assert.equal(
    BUILTIN_RE.test(stripComments(readEngineShader(chunk))),
    false,
    "the chunk's helpers take the index as a plain u32",
  );
  const includers = files.filter(
    (rel) =>
      rel !== chunk &&
      /csm_primitiveIndex/.test(
        stripComments(fs.readFileSync(path.join(ENGINE_SOURCE, rel), "utf8")),
      ),
  );
  assert.deepEqual(includers, [], "no engine source includes the chunk");
});

// ─────────────────────────────────────────────────────────────────────────────
// B. Which views get a pipeline, on both kinds of device.
// ─────────────────────────────────────────────────────────────────────────────

// The globes of the table: each one exercises decisions of the tile command
// builder that a debug view used to switch off.
const GLOBES = [
  { globe: "opaque", config: {} },
  {
    globe: "translucent, opaque back face",
    config: { translucent: true },
  },
  {
    globe: "translucent, translucent back face",
    config: { translucent: true, translucentBackFace: true },
  },
  { globe: "hardware clip distances", config: { clipDistances: true } },
  { globe: "a globe material", config: { material: true } },
  {
    globe: "a translucent globe with a material",
    config: { translucent: true, material: true },
  },
  { globe: "back-face culling off", config: { backFaceCulling: false } },
  {
    globe: "three imagery layers, one slot per pass",
    config: { imageryLayers: 3, slots: 1 },
  },
];

// Each decision, read off production's own frame (the control), so the
// comparison below is never vacuous: the control must exercise it.
const DECISIONS = [
  {
    decision: "the blend variant for a translucent globe's colour pass",
    // The material override builds its own opaque first pass (production's
    // choice, kept as it is).
    applies: (c) => c.translucent === true && c.material !== true,
    holds: (drawn) => drawn.some((p) => p.blend && p.depthWrite === false),
  },
  {
    decision: "hardware clip distances",
    applies: (c) => c.clipDistances === true,
    holds: (drawn) => drawn.some((p) => p.name.includes(", clipDist")),
  },
  {
    decision: "culling off",
    applies: (c) => c.backFaceCulling === false,
    holds: (drawn) => drawn.some((p) => p.cullMode === "none"),
  },
  {
    decision: "the globe material",
    applies: (c) => c.material === true,
    holds: (drawn) =>
      drawn.some((p) => /^Globe material module/.test(p.fragmentModule)),
  },
  {
    decision: "the depth-only front-face pre-pass",
    applies: (c) => c.translucent === true && !c.translucentBackFace,
    holds: (drawn) => drawn.some((p) => p.name.includes("depthOnlyFrontFace")),
  },
  {
    decision: "the depth-only back-face pre-pass and the translucent back face",
    applies: (c) => c.translucentBackFace === true,
    holds: (drawn) =>
      drawn.some((p) => p.name.includes("depthOnlyBackFace")) &&
      drawn.some((p) => p.name.includes("translucentBackFace")),
  },
  {
    decision: "the imagery overdraw passes, one blend pass per further slot",
    applies: (c) => (c.imageryLayers ?? 0) > (c.slots ?? 16),
    holds: (drawn, c) =>
      drawn.length === Math.ceil(c.imageryLayers / c.slots) &&
      drawn.slice(1).every((p) => p.blend),
  },
];

// The states of the table. `draws` names the view whose own pipeline must
// draw; without it, a requested view is refused and the tile must draw
// exactly what the same globe draws with no view.
const STATES = [
  {
    state: "LOD view drawn",
    features: [FEATURE],
    views: ["terrain LOD"],
    draws: "terrain LOD",
  },
  {
    state: "normals view drawn, no feature",
    features: [],
    views: ["terrain normals"],
    draws: "terrain normals",
  },
  {
    state: "triangulation view drawn",
    features: [FEATURE],
    views: ["triangulation"],
    draws: "triangulation",
  },
  {
    state: "triangulation refused (no feature)",
    features: [],
    views: ["triangulation"],
  },
  {
    state: "triangulation and LOD requested, no feature: LOD draws",
    features: [],
    views: ["triangulation", "terrain LOD"],
    draws: "terrain LOD",
  },
  {
    state: "triangulation and LOD requested, the feature: triangulation draws",
    features: [FEATURE],
    views: ["triangulation", "terrain LOD"],
    draws: "triangulation",
  },
  {
    state: "LOD refused (the device rejects the debug module)",
    features: [FEATURE],
    views: ["terrain LOD"],
    rejectModule: /debug variants/,
  },
  {
    state: "LOD refused (its pipeline still compiling)",
    features: [FEATURE],
    views: ["terrain LOD"],
    compiled: (name) => !/, debug/.test(name),
  },
  {
    // Production's blend pipelines compile too, so a pass of the control is
    // deferred (an imagery overdraw pass) or the whole tile builds nothing (a
    // translucent globe's first pass); the decisions are not all the
    // control's to take in this state.
    state:
      "LOD refused (its pipeline still compiling) while production's blend pipelines compile",
    features: [FEATURE],
    views: ["terrain LOD"],
    compiled: (name) => !/, debug/.test(name) && !/, blend,/.test(name),
    partial: true,
  },
];

test("B1. every decision of the tile command builder through the real tile loop: a debug view that draws its own pipeline draws it alone, on its first pass only (a debug colour is not its imagery, so no overdraw pass); a refused view (the feature, the device's verdict, a pending compile) draws exactly what production draws, on every globe and every pass; every output is compared (the commands, the record, the deferred-pass count, the null return); a view the device cannot draw counts as not requested", async () => {
  let rows = 0;
  let deferringControls = 0;
  let nullControls = 0;
  for (const enhancedOcean of [true, false]) {
    for (const { globe, config } of GLOBES) {
      for (const s of STATES) {
        const label = `B1 ${s.state}, ${globe}, enhanced ocean ${enhancedOcean}`;
        const { device, log } = makeDevice(s.features, s.state, {
          rejectModule: s.rejectModule ?? null,
        });
        const renderer = makeTileRenderer(device, {
          compiled: s.compiled,
          slots: config.slots,
        });
        const control = drawTile(renderer, { globe: config, enhancedOcean });
        deferringControls += control.outputs.commandsDeferred > 0 ? 1 : 0;
        nullControls += control.outputs.nullReturn ? 1 : 0;
        for (const { decision, applies, holds } of DECISIONS) {
          if (applies(config) && !s.partial) {
            assert.ok(
              holds(control.drawn, config),
              `${label}: the control takes ${decision}`,
            );
          }
        }
        let frame = drawTile(renderer, {
          views: s.views,
          globe: config,
          enhancedOcean,
        });
        if (s.rejectModule) {
          // The device's verdict arrives with the error scope; the next frame
          // is the first that knows it.
          await flush();
          frame = drawTile(renderer, {
            views: s.views,
            globe: config,
            enhancedOcean,
          });
        }
        if (s.draws) {
          const entry = MODES.find((m) => m.name === s.draws).entry;
          assert.deepEqual(
            frame.drawn.map((p) => [p.fragmentEntry, p.errors]),
            [[entry, []]],
            `${label}: the view draws its own pipeline, alone (no pre-pass, no material), and the device accepts it`,
          );
          assert.equal(
            /^enable primitive_index;/.test(
              frame.commands[0].pipeline.descriptor.fragment.module.code,
            ),
            s.features.includes(FEATURE),
            `${label}: the module opens with the directive exactly on a device with the feature`,
          );
          assert.equal(
            frame.keepsTheSea,
            enhancedOcean,
            `${label}: a frame a debug view draws keeps the sea (no lid in its entry points)`,
          );
          assert.deepEqual(
            frame.outputs,
            { commandsDeferred: 0, nullReturn: false },
            `${label}: the view draws its own pipeline and defers no pass (commandsDeferred 0: a later pass is skipped, not deferred), and the tile is not null`,
          );
        } else {
          assert.equal(
            signature(frame.drawn),
            signature(control.drawn),
            `${label}: a refused view draws exactly what production draws`,
          );
          assert.equal(
            frame.keepsTheSea,
            control.keepsTheSea,
            `${label}: a refused view records what production records`,
          );
          assert.deepEqual(
            frame.outputs,
            control.outputs,
            `${label}: a refused view draws exactly what production draws: the deferred-pass count (commandsDeferred) and the null return are production's`,
          );
        }
        if (!s.rejectModule) {
          assert.deepEqual(log.uncaptured, [], `${label}: nothing refused`);
        }
        rows++;
      }
    }
  }
  assert.equal(rows, 2 * GLOBES.length * STATES.length);
  // The comparisons above are not vacuous: some control defers a pass, and
  // some control builds nothing.
  assert.ok(deferringControls > 0, "a control defers a pass");
  assert.ok(nullControls > 0, "a control builds nothing and returns null");
});

// ─────────────────────────────────────────────────────────────────────────────
// B3. The enhanced ocean's classic-to-enhanced fade, across a flip with the
//     classic pipelines stashed as the fallback, through the real tile loop,
//     the real central pipeline cache and the real camera uniforms.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A device whose asynchronous pipeline compiles wait while `held(label)` says
 * so, until `release(which)` lets the matching ones finish. A pipeline over an
 * invalid module is rejected as WebGPU rejects it, with a validation error.
 */
function makeHoldingDevice(featureList, name, { rejectModule, held }) {
  const fake = makeDevice(featureList, name, { rejectModule });
  const { device } = fake;
  const waiting = [];
  const settle = (descriptor) => {
    const pipeline = device.createRenderPipeline(descriptor);
    return pipeline.errors.length > 0
      ? Promise.reject(
          Object.assign(new Error(pipeline.errors[0]), {
            name: "GPUPipelineError",
            reason: "validation",
          }),
        )
      : Promise.resolve(pipeline);
  };
  device.createRenderPipelineAsync = (descriptor) => {
    const label = descriptor.label ?? "";
    if (!held(label)) {
      return settle(descriptor);
    }
    return new Promise((resolve, reject) => {
      waiting.push({
        label,
        run: () => settle(descriptor).then(resolve, reject),
      });
    });
  };
  fake.release = (which) => {
    for (const compile of waiting.splice(0)) {
      if (which(compile.label)) {
        compile.run();
      } else {
        waiting.push(compile);
      }
    }
  };
  return fake;
}

/** The scene's async-resource monitor, as the central cache reports to it. */
function makeMonitor() {
  const events = [];
  return {
    events,
    begin: (info) => {
      const token = { ...info };
      events.push({ event: "begin", token });
      return token;
    },
    resolve: (token) => events.push({ event: "resolve", token }),
    reject: (token) => events.push({ event: "reject", token }),
  };
}

const enhancedLabel = (label) => /enhOcean/.test(label);
const debugLabel = (label) => /, debug/.test(label);
const isDebugEntry = (entry) =>
  /^fragmentDebug/.test(entry?.descriptor?.fragment?.entryPoint ?? "");

// The frames of the flip and what the device does after each: the classic
// pipelines compile at once; the enhanced ones wait, the pre-pass pipelines
// first, then the rest, so the fade starts at the first enhanced resolution
// production makes, wherever it is.
const FLIP = [
  { at: 0, enhanced: false },
  { at: 16, enhanced: false },
  { at: 32, enhanced: true },
  {
    at: 48,
    enhanced: true,
    release: (label) =>
      enhancedLabel(label) &&
      !debugLabel(label) &&
      /depthOnly|translucentBackFace/.test(label),
  },
  { at: 64, enhanced: true },
  {
    at: 80,
    enhanced: true,
    release: (label) => enhancedLabel(label) && !debugLabel(label),
  },
  { at: 96, enhanced: true },
  { at: 300, enhanced: true },
  { at: 500, enhanced: true },
  { at: 700, enhanced: true },
  { at: 900, enhanced: true },
];

// The views of the flip. `on` is the frames the view is requested in;
// `heldDebug` keeps the view's own compile waiting for the whole flip;
// `turns` changes the globe from a frame on, which asks production for
// variants it has not selected yet while the view draws (every cache wipe
// costs the view its own pipeline for a frame, so production selects the
// globe's variants of the moment on the frame of the flip itself).
const FLIP_VIEWS = [
  {
    state: "triangulation refused (no feature)",
    features: [],
    view: "triangulation",
    refused: true,
  },
  {
    state: "LOD refused (the pipeline cache rejects the debug pipeline)",
    features: [FEATURE],
    view: "terrain LOD",
    rejectModule: /debug variants/,
    refused: true,
  },
  {
    state: "LOD refused (its pipeline still compiling)",
    features: [FEATURE],
    view: "terrain LOD",
    heldDebug: true,
    refused: true,
  },
  { state: "LOD view drawing", features: [FEATURE], view: "terrain LOD" },
  {
    state: "triangulation view drawing",
    features: [FEATURE],
    view: "triangulation",
  },
  {
    state: "normals view drawing, no feature",
    features: [],
    view: "terrain normals",
  },
  {
    state: "LOD view switched off while the fade pends",
    features: [FEATURE],
    view: "terrain LOD",
    on: (i) => i <= 3,
  },
  {
    state: "LOD view switched off while the fade runs",
    features: [FEATURE],
    view: "terrain LOD",
    on: (i) => i <= 6,
  },
  {
    state:
      "LOD view drawing while the globe turns translucent (a translucent back face) as the fade pends",
    features: [FEATURE],
    view: "terrain LOD",
    turns: { at: 3, config: { translucent: true, translucentBackFace: true } },
  },
  {
    state:
      "LOD view drawing while the globe turns translucent (an opaque back face) as the fade pends",
    features: [FEATURE],
    view: "terrain LOD",
    turns: { at: 3, config: { translucent: true } },
  },
  {
    // One imagery slot per pass: the tile gains two imagery overdraw passes
    // while the view draws, so production must select their variants under
    // the view, or switching it off defers passes production's own frames
    // do not.
    state:
      "LOD view drawing while the tile gains imagery overdraw passes, switched off after the fade",
    features: [FEATURE],
    view: "terrain LOD",
    slots: 1,
    turns: { at: 4, config: { imageryLayers: 3 } },
    on: (i) => i <= 7,
  },
];

/** The ocean tier as production reads it. */
const tierState = (tier) => ({
  generation: tier._generation,
  pending: tier._pending,
  pendingSinceMs: tier._pendingSinceMs,
  startMs: tier._startMs,
  abandoned: tier._abandoned,
  resolvedEnhanced: tier._resolvedEnhanced,
  deficit: tier.deficit,
});

/** Records every entry the renderer's three ocean-tier hooks see. */
function spyOnTierHooks(renderer) {
  const seen = { stamped: [], resolved: [], failed: [] };
  const proto = tileLoop.WebGPUGlobeSurfaceRenderer.prototype;
  for (const [hook, list] of [
    ["_stampOceanPipelineEntry", seen.stamped],
    ["_noteEnhancedOceanPipelineResolved", seen.resolved],
    ["_noteEnhancedOceanPipelineFailed", seen.failed],
  ]) {
    renderer[hook] = (entry) => {
      list.push(entry);
      return proto[hook].call(renderer, entry);
    };
  }
  return seen;
}

/** One globe through the flip, with `view` requested in the frames `on` says. */
async function flipRun(
  config,
  { features, rejectModule, heldDebug, view, on, turns, slots },
) {
  const clock = { ms: 0 };
  const fake = makeHoldingDevice(features, "flip", {
    rejectModule: rejectModule ?? null,
    held: (label) =>
      debugLabel(label) ? heldDebug === true : enhancedLabel(label),
  });
  const monitor = makeMonitor();
  const central = new tileLoop.WebGPURenderPipelineCache(
    fake.device,
    "flip",
    undefined,
    monitor,
  );
  const renderer = makeTileRenderer(fake.device, {
    central,
    slots: slots ?? config.slots,
    now: () => clock.ms,
  });
  const hooks = spyOnTierHooks(renderer);
  const frames = [];
  for (const [i, step] of FLIP.entries()) {
    clock.ms = step.at;
    const requested = view !== undefined && (on ? on(i) : true);
    const frame = drawTile(renderer, {
      views: requested ? [view] : [],
      globe: turns && i >= turns.at ? { ...config, ...turns.config } : config,
      enhancedOcean: step.enhanced,
    });
    frames.push({ ...frame, requested, tier: tierState(renderer._oceanTier) });
    await flush();
    // Read before the next compile completes, which withdraws a suspicion.
    frames[i].suspect = tileLoop.isDeviceSuspect(fake.device);
    if (step.release) {
      fake.release(step.release);
      await flush();
    }
  }
  return { frames, renderer, central, monitor, hooks, device: fake.device };
}

const distinct = (values) => [...new Set(values)];
const productionStamps = (run) =>
  [...run.renderer._pipelineCache.values()]
    .map((e) => `${e.descriptor.name}|${e.oceanGeneration}|${e.builtEnhanced}`)
    .sort()
    .join(" ; ");
const begun = (run, which) =>
  run.monitor.events
    .filter((e) => e.event === "begin" && which(e.token.label ?? ""))
    .map((e) => e.token.label)
    .sort();

// Every effect of selecting, compiling, rejecting or resolving a debug
// pipeline that could outlive its pass, from the code: where a debug entry
// could reach it, and what must be true. One loop asserts every row on every
// run of the flip.
const EFFECTS = [
  {
    effect: "the ocean tier's stamp (resolveGlobePipelineEntry)",
    reach:
      "yes, as every globe entry: the stamp is the entry's own record (the lid mark reads it), and the tier reads it only in the two notes below",
    must: "a debug entry carries the stamp of its own build and nothing else; production's stamps are the control's",
    check: ({ run, control, debugEntries }) => {
      const generation = run.renderer._oceanTier.generation;
      assert.ok(
        debugEntries.every(
          (e) => e.oceanGeneration === generation && e.builtEnhanced === true,
        ),
        "every debug entry built after the flip is stamped as built with the enhanced ocean",
      );
      assert.ok(
        run.hooks.stamped.filter(isDebugEntry).length >= debugEntries.length,
      );
      assert.equal(productionStamps(run), productionStamps(control));
    },
  },
  {
    effect: "the tier's resolved note (noteResolved starts or ends the fade)",
    reach: "no",
    must: "no debug entry reaches it; the tier is the control's every frame",
    check: ({ run, control }) => {
      assert.equal(run.hooks.resolved.filter(isDebugEntry).length, 0);
      assert.equal(
        JSON.stringify(run.frames.map((f) => f.tier)),
        JSON.stringify(control.frames.map((f) => f.tier)),
      );
    },
  },
  {
    effect: "the tier's failed note (noteFailed abandons the fade)",
    reach: "no",
    must: "no debug entry reaches it; the fade is never abandoned for one",
    check: ({ run, control }) => {
      assert.equal(run.hooks.failed.filter(isDebugEntry).length, 0);
      assert.deepEqual(
        run.frames.map((f) => f.tier.abandoned),
        control.frames.map((f) => f.tier.abandoned),
      );
    },
  },
  {
    effect: "the lid mark and the record of what drew",
    reach:
      "the mark: yes, on its resolution, as every globe entry; the record: the frames a debug view draws",
    must: "no debug pipeline carries the lid (its entry point never runs it); a frame a view draws keeps the sea, any other records what production records",
    check: ({ run, control, debugEntries, viewEntry }) => {
      for (const entry of debugEntries.filter((e) => e.pipeline)) {
        const frameState = { frameNumber: 1 };
        tileLoop.noteGlobeDepthPipeline(frameState, entry.pipeline);
        assert.ok(tileLoop.globeDrewSeaWithoutLid(frameState));
      }
      run.frames.forEach((f, i) => {
        const draws = f.drawn.some((p) => p.fragmentEntry === viewEntry);
        assert.equal(
          f.keepsTheSea,
          draws ? FLIP[i].enhanced : control.frames[i].keepsTheSea,
        );
      });
    },
  },
  {
    effect: "the entry's own fallback and pending fields",
    reach: "a debug entry's own fields only",
    must: "no debug entry has a fallback, no debug pipeline is a fallback, a settled debug compile leaves pending false",
    check: ({ run, debugEntries, scenario }) => {
      assert.ok(debugEntries.every((e) => !e.fallbackPipeline));
      const fallbacks = [...run.renderer._fallbackPipelineCache.values()];
      assert.ok(fallbacks.length > 0, "the flip stashed a fallback");
      assert.ok(
        fallbacks.every(
          (p) => !/^fragmentDebug/.test(p.descriptor.fragment?.entryPoint),
        ),
      );
      assert.ok(
        debugEntries.every((e) => e.pending === (scenario.heldDebug === true)),
      );
    },
  },
  {
    effect: "a failure memo",
    reach:
      "the renderer's debug-module memo; the central cache keeps none, and marks a device suspect only on a non-validation rejection",
    must: "a refused debug module is remembered only where no production selection reads; a rejected debug pipeline leaves nothing in the central cache and the device not suspect",
    check: ({ run, debugEntries, scenario }) => {
      const memo = [...run.renderer._debugFragmentShaderModules.values()];
      assert.equal(
        memo.includes(null),
        scenario.rejectModule !== undefined,
        "the refusal is remembered in the debug-module map",
      );
      for (const module of run.renderer._clipDistancesShaderModules.values()) {
        assert.ok(!/debug/.test(module?.label ?? ""));
      }
      for (const entry of debugEntries.filter((e) => !e.pipeline)) {
        assert.equal(run.central.getPipelineSync(entry.descriptor), undefined);
      }
      assert.deepEqual(
        run.frames.map((f) => f.suspect),
        run.frames.map(() => false),
        "the device is never suspect after a frame",
      );
    },
  },
  {
    effect: "a frame request",
    reach:
      "the central cache's monitor, while a debug compile runs; the tier's request: no",
    must: "the tier asks for the frames the control asks for; every debug compile's token settles with it; production's compiles are the control's",
    check: ({ run, control, scenario }) => {
      assert.deepEqual(
        run.frames.map((f) => f.frameRequested),
        control.frames.map((f) => f.frameRequested),
      );
      const settled = run.monitor.events.filter(
        (e) => e.event !== "begin" && debugLabel(e.token.label ?? ""),
      ).length;
      // A held compile has not settled, so its token is still out.
      const debugBegun = begun(run, debugLabel).length;
      assert.equal(settled, scenario.heldDebug ? 0 : debugBegun);
      const production = (label) => !debugLabel(label);
      assert.equal(
        begun(run, production).join(" ; "),
        begun(control, production).join(" ; "),
      );
    },
  },
  {
    effect: "a cache key or module shared with a production entry",
    reach: "no",
    must: "no debug pipeline's renderer or central key is production's, and no production descriptor names a debug module",
    check: ({ run, debugEntries }) => {
      const production = [...run.renderer._pipelineCache.entries()];
      const keyOf = (entry) => run.central.generateCacheKey(entry.descriptor);
      const productionKeys = new Set(production.map(([, e]) => keyOf(e)));
      for (const key of run.renderer._debugFragmentPipelineCache.keys()) {
        assert.ok(!run.renderer._pipelineCache.has(key));
      }
      assert.ok(debugEntries.every((e) => !productionKeys.has(keyOf(e))));
      const debugModules = new Set(
        debugEntries.map((e) => e.descriptor.fragment.module),
      );
      assert.ok(
        production.every(
          ([, e]) => !debugModules.has(e.descriptor.fragment?.module),
        ),
      );
    },
  },
];

test("B3. across an enhanced flip with the classic pipelines stashed, a debug view refused (the feature, the pipeline cache's rejection, a pending compile) or drawing leaves the ocean's fade where production's own frames leave it, every frame and every pass (the tier, the deficit each camera uniform block packs, the frame request); switched off after the flip, the view leaves production's fade and draws as they are without it; the table of every effect a debug pipeline could leave behind holds on every run", async () => {
  const quiet = { error: console.error, warn: console.warn };
  console.error = () => {};
  console.warn = () => {};
  try {
    let rows = 0;
    let deferringControls = 0;
    let nullControls = 0;
    for (const { globe, config } of GLOBES) {
      // Production's own frames: the same globe, the same flip, no view.
      const controls = new Map();
      for (const scenario of FLIP_VIEWS) {
        const turnsKey = JSON.stringify([
          scenario.turns ?? null,
          scenario.slots ?? null,
        ]);
        if (!controls.has(turnsKey)) {
          controls.set(
            turnsKey,
            await flipRun(config, {
              features: [FEATURE],
              turns: scenario.turns,
              slots: scenario.slots,
            }),
          );
        }
        const control = controls.get(turnsKey);
        const run = await flipRun(config, scenario);
        const viewEntry = MODES.find((m) => m.name === scenario.view).entry;
        const label = `B3 ${scenario.state}, ${globe}`;
        const why = scenario.refused
          ? "a refused view draws exactly what production draws"
          : "a drawing view's pipelines are not production's";
        let drewTheView = 0;
        run.frames.forEach((f, i) => {
          const c = control.frames[i];
          const at = `${label}, frame ${i} (${FLIP[i].at} ms${FLIP[i].enhanced ? ", enhanced" : ""}${f.requested ? ", view requested" : ""})`;
          // Every command either frame builds packs the deficit of
          // production's own tier at that frame (a drawing view can draw
          // where production still waits for a variant, and the reverse).
          assert.deepEqual(
            {
              tier: f.tier,
              packed: distinct([...f.deficits, ...c.deficits]),
              frameRequested: f.frameRequested,
            },
            {
              tier: c.tier,
              packed:
                f.deficits.length + c.deficits.length > 0
                  ? [Math.fround(c.tier.deficit)]
                  : [],
              frameRequested: c.frameRequested,
            },
            `${at}: ${why}: the ocean tier, the deficit every command's camera uniforms pack and the frame request are production's`,
          );
          const draws = f.drawn.some((p) => p.fragmentEntry === viewEntry);
          if (draws) {
            drewTheView++;
            assert.deepEqual(
              f.drawn.map((p) => p.fragmentEntry),
              [viewEntry],
              `${at}: the view draws its own pipeline, alone, on its first pass only`,
            );
            assert.deepEqual(
              f.outputs,
              { commandsDeferred: 0, nullReturn: false },
              `${at}: the view draws its own pipeline and defers no pass (commandsDeferred 0: a later pass is skipped, not deferred), and the tile is not null`,
            );
          } else {
            assert.equal(
              signature(f.drawn),
              signature(c.drawn),
              `${at}: ${scenario.refused ? why : "a frame the view does not draw is production's"}`,
            );
            assert.deepEqual(
              f.outputs,
              c.outputs,
              `${at}: ${scenario.refused ? why : "a frame the view does not draw is production's"}: the deferred-pass count (commandsDeferred) and the null return are production's`,
            );
          }
        });
        deferringControls += control.frames.filter(
          (c) => c.outputs.commandsDeferred > 0,
        ).length;
        nullControls += control.frames.filter(
          (c) => c.outputs.nullReturn,
        ).length;
        // The view draws from the frame after each cache wipe that its own
        // compile needs (the first frame, and the flip), while requested.
        const expected = scenario.refused
          ? 0
          : run.frames.filter((f, i) => f.requested && i !== 0 && i !== 2)
              .length;
        assert.equal(
          drewTheView,
          expected,
          `${label}: the frames the view draws`,
        );
        const debugEntries = [
          ...run.renderer._debugFragmentPipelineCache.values(),
        ];
        for (const row of EFFECTS) {
          try {
            row.check({ run, control, scenario, debugEntries, viewEntry });
          } catch (error) {
            error.message = `${label}: the table, ${row.effect} (reached: ${row.reach}; must: ${row.must}): ${error.message}`;
            throw error;
          }
        }
        rows++;
      }
    }
    assert.equal(rows, GLOBES.length * FLIP_VIEWS.length);
    // The comparisons of the builder's outputs are not vacuous: some control
    // frame defers a pass, and some builds nothing.
    assert.ok(deferringControls > 0, "a control frame defers a pass");
    assert.ok(nullControls > 0, "a control frame builds nothing");
  } finally {
    console.error = quiet.error;
    console.warn = quiet.warn;
  }
});

test("B2. the real selector and descriptor builder each refuse the triangulation view on a device without the feature (the tile loop no longer asks them, B1): the selector hands back no pipeline and the descriptor keeps the production fragment stage", () => {
  const { device } = WITHOUT();
  const renderer = bootRenderer(device);
  const descriptor = ns.buildPipelineDescriptor(
    renderer,
    TILE.isQuantized,
    TILE.hasNormals,
    TILE.hasWebMercatorT,
    TILE.isBlend,
    TILE.strideBytes,
    MODES[0].mode,
  );
  assert.equal(descriptor.fragment.entryPoint, "fragmentMain");
  assert.equal(descriptor.fragment.module, descriptor.vertex.module);
  const { device: withDevice } = WITH();
  const withDescriptor = ns.buildPipelineDescriptor(
    bootRenderer(withDevice),
    TILE.isQuantized,
    TILE.hasNormals,
    TILE.hasWebMercatorT,
    TILE.isBlend,
    TILE.strideBytes,
    MODES[0].mode,
  );
  assert.equal(withDescriptor.fragment.entryPoint, "fragmentDebugTri");
  assert.equal(
    selectDebug(bootRenderer(WITHOUT().device), MODES[0].mode)?.descriptor
      ?.fragment?.entryPoint ?? null,
    null,
    "B2: the selector refuses the triangulation view without the feature",
  );
  assert.equal(
    selectDebug(bootRenderer(WITH().device), MODES[0].mode)?.descriptor
      ?.fragment?.entryPoint,
    "fragmentDebugTri",
    "B2: and builds it with the feature",
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// C. The capability getter.
// ─────────────────────────────────────────────────────────────────────────────

test("C1. supportsTriangulationDebug answers whether the triangulation view can draw, before and after the first read", async () => {
  const preInit = Object.create(ns.WebGPUContext.prototype);
  preInit._device = null;
  preInit._primitiveIndexUtilsCache = null;
  assert.equal(preInit.supportsTriangulationDebug, false, "pre-init");

  for (const [make, expected] of [
    [WITH, true],
    [WITHOUT, false],
  ]) {
    const { device } = make();
    const context = contextOn(device);
    const first = context.supportsTriangulationDebug;
    assert.equal(typeof ns.WebGPUPrimitiveIndexUtils.isSupported, "function");
    assert.equal(first, expected, `${device.name}: the first read`);
    const draws = drawsView(device, "triangulation");
    await flush();
    assert.equal(
      context.supportsTriangulationDebug,
      first,
      `${device.name}: the answer does not flip once the error scopes settle`,
    );
    assert.equal(
      draws,
      first,
      `${device.name}: the getter answers whether the real tile loop draws the triangulation view`,
    );
  }
});

test("C2. supportsTriangulationDebug is false while the device cannot draw: lost, terminally lost, or the context destroyed", () => {
  const cases = [
    ["the device lost", (context) => ns.markDeviceLost(context._device)],
    [
      "the context terminally lost",
      (context) => {
        context._terminallyLost = true;
      },
    ],
    [
      "the context destroyed",
      (context) => {
        context._isDestroyed = true;
      },
    ],
  ];
  for (const [state, enter] of cases) {
    const { device } = WITH();
    const context = contextOn(device);
    assert.equal(context.supportsTriangulationDebug, true, `${state}: before`);
    enter(context);
    assert.equal(context.supportsTriangulationDebug, false, state);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// D. Every place a device is requested or shared.
// ─────────────────────────────────────────────────────────────────────────────

const features = (offers, extra = []) =>
  offers ? [FEATURE, "clip-distances", ...extra] : ["clip-distances", ...extra];

async function waitHealthy(recovery, context, lost) {
  // The manager's first attempt waits its real 500 ms backoff.
  for (let i = 0; i < 400; i++) {
    if (
      recovery.state === ns.DeviceLossState.HEALTHY &&
      context._device !== lost
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`recovery did not settle: state ${recovery.state}`);
}

async function replaceAfterLoss({
  first,
  second,
  route,
  requiredFeatures = undefined,
  extra = [],
}) {
  ns.WebGPUDevicePool._resetInstance();
  const a = makeAdapter(features(first, extra), "adapter1");
  const b = makeAdapter(features(second, extra), "adapter2");
  fakeGpu.adapters = [a.adapter];
  const pooled = route !== "direct";
  const acquired = await ns.WebGPUDevicePool.instance.acquireDevice({
    forceNewDevice: !pooled,
    requiredFeatures,
  });
  const context = recoveringContext(acquired, {
    useDevicePool: pooled ? undefined : false,
    requiredFeatures,
  });
  const recovery = ns.buildDeviceLossRecoveryFor(context);
  recovery.setupHandler(acquired.device);
  const before = context.supportsTriangulationDebug;
  // A pool route that meets no adapter fails, and the manager falls back to
  // the direct request, which gets the second adapter.
  fakeGpu.adapters =
    route === "direct after the pool failed" ? [null, b.adapter] : [b.adapter];
  a.made[0].lose();
  await flush(4);
  const duringLoss = context.supportsTriangulationDebug;
  await waitHealthy(recovery, context, acquired.device);
  assert.equal(b.made.length, 1, `${route}: one replacement device`);
  assert.equal(context._device, b.made[0].device);
  const after = context.supportsTriangulationDebug;
  await recovery.dispose();
  return {
    device: context._device,
    request: b.requests.at(-1),
    answers: { before, duringLoss, after },
  };
}

const ROUTES = ["pool", "direct", "direct after the pool failed"];
const PLACES = [
  {
    place: "the first request, a pooled context",
    run: async ({ first }) => {
      ns.WebGPUDevicePool._resetInstance();
      const a = makeAdapter(features(first), "adapter1");
      fakeGpu.adapters = [a.adapter];
      const { device } = await ns.WebGPUDevicePool.instance.acquireDevice({});
      return [{ device, request: a.requests.at(-1) }];
    },
  },
  {
    place: "the first request, a context with its own device",
    run: async ({ first }) => {
      ns.WebGPUDevicePool._resetInstance();
      const a = makeAdapter(features(first), "adapter1");
      fakeGpu.adapters = [a.adapter];
      const { device } = await ns.WebGPUDevicePool.instance.acquireDevice({
        forceNewDevice: true,
      });
      return [{ device, request: a.requests.at(-1) }];
    },
  },
  {
    place: "the pool's shared device, two contexts",
    run: async ({ first }) => {
      ns.WebGPUDevicePool._resetInstance();
      const a = makeAdapter(features(first), "adapter1");
      fakeGpu.adapters = [a.adapter];
      const one = await ns.WebGPUDevicePool.instance.acquireDevice({});
      const two = await ns.WebGPUDevicePool.instance.acquireDevice({});
      assert.equal(two.isShared, true);
      assert.equal(
        two.device,
        one.device,
        "the second context shares the device",
      );
      assert.equal(a.requests.length, 1, "one device request for two contexts");
      return [
        { device: one.device, request: a.requests[0] },
        { device: two.device, request: a.requests[0] },
      ];
    },
  },
  ...ROUTES.map((route) => ({
    place: `the replacement after a loss, ${route}`,
    route,
    run: async ({ first, second }) => [
      await replaceAfterLoss({ first, second, route }),
    ],
  })),
];

const OFFERS = [
  { first: true, second: true },
  { first: false, second: false },
  { first: true, second: false, replacementOnly: true },
  { first: false, second: true, replacementOnly: true },
];

// The pool renegotiates against the replacement adapter; the direct request
// asks for what the lost device had that the new adapter still offers (ruled
// to differ on purpose, S-1113-75 ruling 4).
const expectedFeature = (route, { first, second }) =>
  route === undefined ? first : route === "pool" ? second : first && second;

test("D1. every place a device is requested or shared asks for the feature where the adapter offers it (the pool renegotiates, the direct replacement asks for what the lost device had), and the context answers for the device it got, as the real tile loop draws", async () => {
  for (const { place, run, route } of PLACES) {
    for (const offer of OFFERS) {
      if (offer.replacementOnly && route === undefined) {
        continue;
      }
      const expected = expectedFeature(route, offer);
      const label = `${place} (first adapter offers ${offer.first}, replacement adapter ${offer.second})`;
      const results = await run(offer);
      for (const { device, request, answers } of results) {
        if (answers) {
          assert.deepEqual(
            answers,
            { before: offer.first, duringLoss: false, after: expected },
            `${label}: the recovering context's answer before, during and after the loss`,
          );
        }
        assert.equal(
          request.requiredFeatures.includes(FEATURE),
          expected,
          `${label}: the device request`,
        );
        assert.equal(device.features.has(FEATURE), expected, label);
        assert.equal(
          contextOn(device).supportsTriangulationDebug,
          expected,
          `${label}: the context's answer`,
        );
        assert.equal(
          drawsView(device, "triangulation"),
          expected,
          `${label}: the triangulation view`,
        );
        assert.ok(drawsView(device, "terrain LOD"), `${label}: the LOD view`);
        assert.ok(
          drawsView(device, "terrain normals"),
          `${label}: the normals view`,
        );
      }
    }
  }
  ns.WebGPUDevicePool._resetInstance();
});

test("D3. a context's own requiredFeatures: every replacement asks for them; where the replacement adapter lacks one, the direct request still names it, so the device is refused rather than handed over without it", async () => {
  const requiredFeatures = ["shader-f16"];
  for (const route of ROUTES) {
    const { request } = await replaceAfterLoss({
      first: true,
      second: true,
      route,
      requiredFeatures,
      extra: requiredFeatures,
    });
    assert.ok(
      request.requiredFeatures.includes("shader-f16"),
      `D3 ${route}: the replacement asks for the context's required feature`,
    );
    assert.ok(
      request.requiredFeatures.includes(FEATURE),
      `D3 ${route}: and for primitive-index`,
    );
  }
  // The direct request on an adapter without the required feature.
  ns.WebGPUDevicePool._resetInstance();
  const a = makeAdapter(features(true, requiredFeatures), "adapter1");
  const b = makeAdapter(features(true), "adapter2");
  fakeGpu.adapters = [a.adapter];
  const acquired = await ns.WebGPUDevicePool.instance.acquireDevice({
    forceNewDevice: true,
    requiredFeatures,
  });
  const host = {
    _adapter: acquired.adapter,
    _device: acquired.device,
    _deviceFromPool: false,
    _isDestroyed: false,
    _isTerminallyLost: false,
    _options: { useDevicePool: false, requiredFeatures },
    _context: {},
    _setAdapter(adapter) {
      host._adapter = adapter;
    },
    _setDevice(device) {
      host._device = device;
    },
    _initializeContextLimits() {},
    _reconfigureCanvas() {},
    _initializeDefaultTextures() {},
    _clearAllCaches() {},
    _rollbackRecoveredDevice() {},
    _finalizeTerminalLoss() {},
  };
  const adapters = [b.adapter];
  const recovery = new ns.WebGPUDeviceLossRecovery(host, 1, {
    delay: () => Promise.resolve(),
    requestAdapter: async () => adapters.shift() ?? null,
  });
  recovery.setupHandler(acquired.device);
  a.made[0].lose();
  for (let i = 0; i < 50 && recovery.state !== ns.DeviceLossState.FATAL; i++) {
    await flush(1);
  }
  assert.deepEqual(
    b.requests.map((r) => r.requiredFeatures.includes("shader-f16")),
    [true],
    "D3 direct, adapter without the required feature: the request still names it",
  );
  assert.equal(b.made.length, 0, "D3: no device is handed over without it");
  assert.equal(recovery.state, ns.DeviceLossState.FATAL);
  await recovery.dispose();
  ns.WebGPUDevicePool._resetInstance();
});

test("D2. the negotiator lists the feature", () => {
  assert.equal(ns.DESIRED_FEATURES.includes(FEATURE), true);
});
