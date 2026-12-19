// @purpose Behavioral verification of WebGPU globe ocean-tier and water-provider-parity pipeline fallbacks, debug-fragment define-tuple module caching, executed f32 clip-distance camera-term RTE precision, and stub-level single-copy water-mask uploads with frame-queued retirement.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/water-globe-pipeline-fallback-and-hydro-upload.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import nodeTest from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  evaluate,
  parseExpression,
  tokenize,
  vec,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  initSync as initNagaSync,
  validate_wgsl as validateWgsl,
} from "../../packages/engine/Source/ThirdParty/naga-wasm/naga_wasm.js";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const engineSourceDir = path.join(root, "packages/engine/Source");
const webgpuDir = path.join(engineSourceDir, "Renderer/WebGPU");
const sceneDir = path.join(engineSourceDir, "Scene");

initNagaSync({
  module: fs.readFileSync(
    path.join(engineSourceDir, "ThirdParty/naga-wasm/naga_wasm_bg.wasm"),
  ),
});

const REAL_GLOBE_WGSL = readEngineShader(
  "Shaders/WebGPU/Globe/GlobeTerrain.wgsl",
);

const { default: Cartesian3 } =
  await import("../../packages/core/Source/Cartesian3.js");
const { default: EncodedCartesian3 } =
  await import("../../packages/core/Source/EncodedCartesian3.js");
const { default: PixelFormat } =
  await import("../../packages/core/Source/PixelFormat.js");
const { default: PixelDatatype } =
  await import("../../packages/core/Source/PixelDatatype.js");
const { default: Texture } =
  await import("../../packages/engine/Source/Renderer/Texture.js");
const {
  CompositeWaterClassificationProvider,
  GlobalCoastlineWaterClassificationProvider,
  default: LakeWaterClassificationProvider,
} = await import("../../packages/engine/Source/Scene/WaterClassificationProvider.js");

const GENERATED_ENGINE_INPUTS = [
  "Shaders/Builtin/CzmBuiltins.js",
  "Shaders/BufferPolylineMaterialVS.js",
  "Shaders/BufferPolylineMaterialFS.js",
  "Shaders/PolylineCommon.js",
  "Shaders/BufferPolygonMaterialVS.js",
  "Shaders/BufferPolygonMaterialFS.js",
];

const missingGenerated = GENERATED_ENGINE_INPUTS.filter(
  (rel) => !fs.existsSync(path.join(engineSourceDir, rel)),
);
const SKIP_UNBUILT =
  missingGenerated.length === 0
    ? false
    : `engine shader build absent (${missingGenerated[0]})`;

function swap(basename, anchor, replacement, label) {
  return {
    basename,
    label,
    mutate: (source) => {
      const normalized = source.replace(/\r\n/g, "\n");
      const count = normalized.split(anchor).length - 1;
      assert.equal(
        count,
        1,
        `mutant ${label}: expected anchor once in ${basename}, found ${count}`,
      );
      return normalized.replace(anchor, () => replacement);
    },
  };
}

const RENDERER_REAL = [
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
  "WebGPUGlobeSurfaceWaterMasks.ts",
  "WebGPUSceneFBTargetHelpers.ts",
  "WebGPUShaderModuleCache.ts",
  "WebGPUShaderPreprocessor.ts",
  "WebGPUShaderDefines.ts",
  "WebGPURenderPipelineCache.ts",
  "WebGPURenderPipelineTypes.ts",
  "WebGPURenderPipelineDescriptorBuilder.ts",
  "WebGPURenderPipelineAsyncWarmup.ts",
  "WebGPUDeviceInvalidationBus.ts",
  "AsyncResourceMonitor.ts",
  "WebGLStubTexture.ts",
  "WebGLStubTextureUploadHelpers.ts",
  "WebGLStateConverters.ts",
  "defined.js",
];

const RENDERER_ENTRY = [
  'export { WebGPUGlobeSurfaceRenderer } from "./WebGPUGlobeSurfaceRenderer.js";',
  "export {",
  "  selectPipeline,",
  "  selectTranslucentBackFacePipeline,",
  "  selectDepthOnlyBackFacePipeline,",
  "  selectDepthOnlyFrontFacePipeline,",
  '} from "./WebGPUGlobeSurfacePipelines.js";',
  "export {",
  "  getDebugFragmentShaderModule,",
  "  getClipDistancesShaderModule,",
  "  buildClipDistancesShaderSource,",
  "  oceanDefinesHi,",
  "  oceanDefinesExt,",
  '} from "./WebGPUGlobeSurfaceShaders.js";',
  "export {",
  "  getOrCreateWaterMaskTexture,",
  "  clearWaterMaskTextureCache,",
  '} from "./WebGPUGlobeSurfaceWaterMasks.js";',
  'export { GlobeOceanTierTransition } from "./WebGPUGlobeSurfaceOceanTiers.js";',
  'export { WebGPURenderPipelineCache } from "./WebGPURenderPipelineCache.js";',
  'export { ShaderDefine, ShaderDefineHi } from "./WebGPUShaderDefines.js";',
  'export { preprocess } from "./WebGPUShaderPreprocessor.js";',
  "export {",
  "  TEXTURE_CONSTANTS,",
  "  WebGLStubTextureRegistry,",
  "  createTextureStubs,",
  '} from "./Stubs/WebGLStubTexture.js";',
  'export { bytesPerTexel } from "./WebGLStateConverters.js";',
].join("\n");

function importGraph(overrides = []) {
  return bundle({
    path: path.join(webgpuDir, "__water-fallback-hydro-spec.ts"),
    source: RENDERER_ENTRY,
    real: RENDERER_REAL,
    preseed: [
      path.join(webgpuDir, "WebGPUGlobeSurfaceRenderer.ts"),
      path.join(webgpuDir, "WebGPUGlobeSurfacePipelines.ts"),
      path.join(webgpuDir, "WebGPUGlobeSurfacePipelineKey.ts"),
      path.join(webgpuDir, "WebGPUGlobeSurfaceShaders.ts"),
      path.join(webgpuDir, "WebGPUGlobeSurfaceOceanTiers.ts"),
      path.join(webgpuDir, "WebGPUGlobeSurfaceWaterMasks.ts"),
      path.join(webgpuDir, "Stubs/WebGLStubTexture.ts"),
      path.join(webgpuDir, "WebGLStateConverters.ts"),
    ],
    overrides,
  });
}

function makeFakeDevice({ hold = false } = {}) {
  const log = {
    shaderModules: [],
    textures: [],
    writes: [],
    sync: [],
    async: [],
    held: [],
  };
  const device = {
    limits: { maxSampledTexturesPerShaderStage: 32 },
    features: new Set(["clip-distances"]),
    queue: {
      writeBuffer() {},
      writeTexture(dest, data, layout, size) {
        log.writes.push({ dest, byteLength: data.byteLength, layout, size });
      },
      copyExternalImageToTexture() {},
      submit() {},
    },
    createShaderModule(descriptor) {
      const module = {
        __kind: "shader",
        label: descriptor.label,
        code: descriptor.code,
      };
      log.shaderModules.push(module);
      return module;
    },
    createRenderPipeline(descriptor) {
      const pipeline = { __kind: "pipeline", label: descriptor.label };
      log.sync.push(pipeline);
      return pipeline;
    },
    createRenderPipelineAsync(descriptor) {
      const pipeline = { __kind: "pipeline", label: descriptor.label };
      log.async.push(pipeline);
      if (!hold) {
        return Promise.resolve(pipeline);
      }
      return new Promise((resolve, reject) => {
        log.held.push({
          label: descriptor.label,
          pipeline,
          release: () => resolve(pipeline),
          reject: (err) => reject(err),
        });
      });
    },
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createSampler: (desc) => ({ ...desc }),
    createTexture(descriptor) {
      const tex = {
        label: descriptor.label,
        format: descriptor.format,
        size: descriptor.size,
        mipLevelCount: descriptor.mipLevelCount ?? 1,
        destroyed: false,
        createView: () => ({ of: descriptor.label }),
        destroy() {
          tex.destroyed = true;
        },
      };
      log.textures.push(tex);
      return tex;
    },
    createBuffer: () => ({ destroy() {} }),
    pushErrorScope() {},
    popErrorScope: () => Promise.resolve(null),
  };
  return { device, log };
}

function bootRenderer(ns, { hold = false, wgsl } = {}) {
  const { device, log } = makeFakeDevice({ hold });
  const renderer = new ns.WebGPUGlobeSurfaceRenderer();
  renderer.initialize(
    device,
    wgsl ??
      "@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }\n",
    "bgra8unorm",
  );
  renderer._centralPipelineCache = new ns.WebGPURenderPipelineCache(device);
  renderer._logDepthEnabled = true;
  const clock = { now: 1000 };
  renderer._oceanTier = new ns.GlobeOceanTierTransition(() => clock.now);
  return { renderer, device, log, clock };
}

function selectMain(
  ns,
  renderer,
  {
    isQuantized = false,
    normals = true,
    hasWebMercatorT = false,
    isBlend = false,
    stride = normals ? 36 : 32,
    clipDistances = false,
    hasGeodeticSurfaceNormals = false,
    disableCulling = false,
  } = {},
) {
  return ns.selectPipeline(
    renderer,
    isQuantized,
    normals,
    hasWebMercatorT,
    isBlend,
    stride,
    clipDistances,
    hasGeodeticSurfaceNormals,
    disableCulling,
  );
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function releaseAllHeld(log) {
  while (log.held.length > 0) {
    const batch = log.held.splice(0, log.held.length);
    for (const item of batch) {
      item.release();
    }
    await flushMicrotasks();
  }
}

const BASE_GRAPH = await importGraph();

// ─────────────────────────────────────────────────────────────────────────────
// Section A: Ocean-tier & WaterProviderParity pipeline fallback (Poros F1, F3)
// ─────────────────────────────────────────────────────────────────────────────

async function scenarioS0StartupParityFallback(ns) {
  // Case 1: Tier 0 already warm in `_centralPipelineCache` (for example from prewarm
  // before any tile draws), and `_fallbackPipelineCache` is empty when WPP activates
  // on the same renderer (`great-lakes` startup sequence).
  const warm = bootRenderer(ns, { hold: true });
  assert.equal(selectMain(ns, warm.renderer), null);
  assert.ok(warm.log.held.length >= 1);
  const tier0Pipeline = warm.log.held[0].pipeline;
  await releaseAllHeld(warm.log);
  assert.equal(selectMain(ns, warm.renderer), tier0Pipeline);

  // Clear local caches before `_applyWaterProviderParityState(true)` so `_fallbackPipelineCache`
  // starts empty (matching cold prewarm where Tier 0 lives only in `_centralPipelineCache`).
  warm.renderer._pipelineCache.clear();
  warm.renderer._fallbackPipelineCache.clear();
  warm.renderer._applyWaterProviderParityState(true);

  const frame1 = selectMain(ns, warm.renderer);
  assert.equal(
    frame1,
    tier0Pipeline,
    "S0 frame 1 with warm Tier 0 must draw Tier 0 immediately (zero black frames)",
  );
  assert.equal(
    warm.log.sync.length,
    0,
    "must never compile synchronously on the render path",
  );
  assert.ok(warm.log.held.length >= 1);
  const wppPipeline = warm.log.held[0].pipeline;
  assert.notEqual(wppPipeline, tier0Pipeline);
  await releaseAllHeld(warm.log);
  assert.equal(
    selectMain(ns, warm.renderer),
    wppPipeline,
    "swaps from Tier 0 fallback to WPP once async compile settles",
  );

  // Case 2: Cold start with WPP ON and empty `_centralPipelineCache` — schedules async Tier 0
  // bootstrap alongside WPP (`log.sync.length === 0`) and adopts Tier 0 as soon as it resolves.
  const cold = bootRenderer(ns, { hold: true });
  cold.renderer._applyWaterProviderParityState(true);
  assert.equal(selectMain(ns, cold.renderer), null);
  assert.equal(cold.log.sync.length, 0);
  const wppTargetHeld = cold.log.held.find(
    (h) => h.label.includes("wpp") && h.label.includes("opaque"),
  );
  const tier0BootIdx = cold.log.held.findIndex(
    (h) => !h.label.includes("wpp") && h.label.includes("opaque"),
  );
  assert.ok(wppTargetHeld, "cold S0 schedules target WPP opaque pipeline");
  assert.ok(
    tier0BootIdx >= 0,
    "cold S0 schedules async Tier 0 opaque bootstrap",
  );
  const [tier0Held] = cold.log.held.splice(tier0BootIdx, 1);
  tier0Held.release();
  await flushMicrotasks();
  assert.equal(
    selectMain(ns, cold.renderer),
    tier0Held.pipeline,
    "adopts resolved Tier 0 bootstrap while WPP compile is still in flight",
  );
  await releaseAllHeld(cold.log);
  assert.equal(selectMain(ns, cold.renderer), wppTargetHeld.pipeline);
}

nodeTest(
  "A1. S0 WATER_PROVIDER_PARITY adopts warm Tier 0 on frame 1 (zero black frames) and bootstraps Tier 0 async when cold",
  async () => {
    await scenarioS0StartupParityFallback(BASE_GRAPH);
  },
);

async function scenarioBidirectionalTierSweepsAndPriorTierProbes(ns) {
  // Sweep 1: Tier 0 -> Enhanced (Tier 1) -> Underwater (Tier 2) -> Tier 0
  const env1 = bootRenderer(ns, { hold: true });
  assert.equal(selectMain(ns, env1.renderer), null);
  await releaseAllHeld(env1.log);
  const pTier0 = selectMain(ns, env1.renderer);
  assert.ok(pTier0, "Tier 0 settled");

  env1.renderer._applyEnhancedOceanState(true, false);
  const f0To1 = selectMain(ns, env1.renderer);
  assert.equal(
    f0To1,
    pTier0,
    "Tier 0 -> Tier 1 draws stashed Tier 0 on frame 1",
  );
  await releaseAllHeld(env1.log);
  const pTier1 = selectMain(ns, env1.renderer);
  assert.notEqual(pTier1, pTier0);

  env1.renderer._applyUnderwaterOpticsState(true);
  const f1To2 = selectMain(ns, env1.renderer);
  assert.equal(
    f1To2,
    pTier1,
    "Tier 1 -> Tier 2 draws stashed Tier 1 on frame 1",
  );
  await releaseAllHeld(env1.log);
  const pTier2 = selectMain(ns, env1.renderer);
  assert.notEqual(pTier2, pTier1);

  env1.renderer._applyUnderwaterOpticsState(false);
  env1.renderer._applyEnhancedOceanState(false, false);
  const f2To0 = selectMain(ns, env1.renderer);
  assert.equal(f2To0, pTier0, "Tier 2 -> Tier 0 draws warm Tier 0 immediately");
  assert.equal(env1.log.sync.length, 0);

  // Sweep 2 (fresh renderer so Enhanced is initially cold):
  // Tier 0 -> WPP -> Enhanced (Tier 1, with WPP true) -> WPP -> Tier 0
  const env2 = bootRenderer(ns, { hold: true });
  assert.equal(selectMain(ns, env2.renderer), null);
  await releaseAllHeld(env2.log);
  const p2Tier0 = selectMain(ns, env2.renderer);
  assert.ok(p2Tier0);

  env2.renderer._applyWaterProviderParityState(true);
  const f0ToWpp = selectMain(ns, env2.renderer);
  assert.equal(f0ToWpp, p2Tier0, "Tier 0 -> WPP draws Tier 0 on frame 1");
  await releaseAllHeld(env2.log);
  const pWpp = selectMain(ns, env2.renderer);
  assert.notEqual(pWpp, p2Tier0);

  env2.renderer._applyEnhancedOceanState(true, false);
  const fWppTo1 = selectMain(ns, env2.renderer);
  assert.equal(fWppTo1, pWpp, "WPP -> Tier 1 draws stashed WPP on frame 1");
  await releaseAllHeld(env2.log);
  const pTier1WithWpp = selectMain(ns, env2.renderer);
  assert.notEqual(pTier1WithWpp, pWpp);

  env2.renderer._applyEnhancedOceanState(false, true);
  const f1ToWpp = selectMain(ns, env2.renderer);
  assert.equal(
    f1ToWpp,
    pWpp,
    "Tier 1 -> WPP resolves warm WPP immediately without blank frame",
  );

  env2.renderer._applyWaterProviderParityState(false);
  const fWppTo0 = selectMain(ns, env2.renderer);
  assert.equal(
    fWppTo0,
    p2Tier0,
    "WPP -> Tier 0 resolves warm Tier 0 immediately without blank frame",
  );
  assert.equal(env2.log.sync.length, 0);
}

async function scenarioFreshKeyPriorTierSyncProbes(ns) {
  // Probe 1 (`paritySync`): warm ONLY WPP for `{ hasWebMercatorT: true }` in `_centralPipelineCache`
  // (Tier 0 is NOT warm for `{ hasWebMercatorT: true }`), clear `_fallbackPipelineCache` to simulate
  // a tile layout not active in the immediately preceding frame, flip to Enhanced + WPP, and request
  // `{ hasWebMercatorT: true }`. `resolveCachedFallbackPipeline` must find `paritySync` synchronously!
  const shared = bootRenderer(ns, { hold: true });
  shared.renderer._applyWaterProviderParityState(true);
  assert.equal(
    selectMain(ns, shared.renderer, { hasWebMercatorT: true }),
    null,
  );
  const wppMercHeld = shared.log.held.find(
    (h) => h.label.includes("wpp") && h.label.includes("opaque"),
  );
  assert.ok(wppMercHeld);
  wppMercHeld.release();
  await flushMicrotasks();
  const pWppMerc = selectMain(ns, shared.renderer, { hasWebMercatorT: true });
  assert.equal(pWppMerc, wppMercHeld.pipeline);
  shared.log.held.length = 0;

  shared.renderer._pipelineCache.clear();
  shared.renderer._fallbackPipelineCache.clear();
  shared.renderer._applyEnhancedOceanState(true, false);
  const parityFallback = selectMain(ns, shared.renderer, {
    hasWebMercatorT: true,
  });
  assert.equal(
    parityFallback,
    pWppMerc,
    "fresh key in Tier 1 + WPP must adopt warm WPP from _centralPipelineCache via paritySync",
  );

  // Probe 2 (`tier1Sync`): warm ONLY Tier 1 for `{ isQuantized: true, stride: 16 }` in
  // `_centralPipelineCache`, clear `_fallbackPipelineCache` to simulate a newly refined quantized
  // tile arriving right after descending to Tier 2, and request `{ isQuantized: true, stride: 16 }`.
  // Must adopt `tier1Sync` synchronously!
  const sharedTier1 = bootRenderer(ns, { hold: true });
  sharedTier1.renderer._applyEnhancedOceanState(true, false);
  assert.equal(
    selectMain(ns, sharedTier1.renderer, { isQuantized: true, stride: 16 }),
    null,
  );
  const tier1QuantHeld = sharedTier1.log.held.find(
    (h) => h.label.includes("enhOcean") && h.label.includes("opaque"),
  );
  assert.ok(tier1QuantHeld);
  tier1QuantHeld.release();
  await flushMicrotasks();
  const pTier1Quant = selectMain(ns, sharedTier1.renderer, {
    isQuantized: true,
    stride: 16,
  });
  assert.equal(pTier1Quant, tier1QuantHeld.pipeline);
  sharedTier1.log.held.length = 0;

  sharedTier1.renderer._pipelineCache.clear();
  sharedTier1.renderer._fallbackPipelineCache.clear();
  sharedTier1.renderer._applyUnderwaterOpticsState(true);
  const tier1Fallback = selectMain(ns, sharedTier1.renderer, {
    isQuantized: true,
    stride: 16,
  });
  assert.equal(
    tier1Fallback,
    pTier1Quant,
    "fresh key in Tier 2 must adopt warm Tier 1 from _centralPipelineCache via tier1Sync",
  );
}

nodeTest(
  "A2. Bidirectional sweeps (S0<->S1<->S2 and S0<->WPP<->S1) and fresh-key prior-tier probes never drop a frame",
  async () => {
    await scenarioBidirectionalTierSweepsAndPriorTierProbes(BASE_GRAPH);
    await scenarioFreshKeyPriorTierSyncProbes(BASE_GRAPH);
  },
);

async function scenarioClipDistanceAndColdWppOffAndTranslucency(ns) {
  // S2 & S3: Clip-distance (`_CD`) pipelines across Enhanced ON -> OFF and WPP ON -> OFF
  // when Tier 0 `_CD` is NOT yet warm in `_centralPipelineCache`.
  const cdEnv = bootRenderer(ns, { hold: true, wgsl: REAL_GLOBE_WGSL });
  cdEnv.renderer._applyEnhancedOceanState(true, false);
  assert.equal(selectMain(ns, cdEnv.renderer, { clipDistances: true }), null);
  // Release ONLY the Tier 1 `_CD` pipeline so Tier 0 `_CD` remains cold in central cache.
  const tier1CdHeld = cdEnv.log.held.shift();
  tier1CdHeld.release();
  await flushMicrotasks();
  const pTier1Cd = selectMain(ns, cdEnv.renderer, { clipDistances: true });
  assert.equal(pTier1Cd, tier1CdHeld.pipeline);

  // Flip Enhanced OFF: `_fallbackPipelineCache` holds `pTier1Cd` under the tier-independent `_CD` key!
  cdEnv.renderer._applyEnhancedOceanState(false, false);
  assert.equal(
    selectMain(ns, cdEnv.renderer, { clipDistances: true }),
    pTier1Cd,
    "S2: Enhanced ON -> OFF keeps drawing stashed _CD pipeline while Tier 0 _CD compiles",
  );

  // Same for S3 (WPP ON -> OFF on `_CD`) and S4 (WPP ON cold -> resolves before Tier 0 -> WPP OFF).
  const wppEnv = bootRenderer(ns, { hold: true, wgsl: REAL_GLOBE_WGSL });
  wppEnv.renderer._applyWaterProviderParityState(true);
  assert.equal(selectMain(ns, wppEnv.renderer), null);
  const wppMainHeld = wppEnv.log.held.shift();
  wppMainHeld.release();
  await flushMicrotasks();
  const pWppMain = selectMain(ns, wppEnv.renderer);
  assert.equal(pWppMain, wppMainHeld.pipeline);

  assert.equal(selectMain(ns, wppEnv.renderer, { clipDistances: true }), null);
  // Drop pending Tier 0 bootstrap and release only WPP `_CD`.
  const wppCdHeld = wppEnv.log.held.find((h) => h.label.includes("clipDist"));
  assert.ok(wppCdHeld);
  wppCdHeld.release();
  await flushMicrotasks();
  const pWppCd = selectMain(ns, wppEnv.renderer, { clipDistances: true });
  assert.equal(pWppCd, wppCdHeld.pipeline);

  // Flip WPP OFF while Tier 0 main and Tier 0 `_CD` are BOTH still cold in `_centralPipelineCache`!
  wppEnv.renderer._applyWaterProviderParityState(false);
  assert.equal(
    selectMain(ns, wppEnv.renderer),
    pWppMain,
    "S4: WPP ON -> OFF keeps drawing stashed WPP pipeline while Tier 0 compiles",
  );
  assert.equal(
    selectMain(ns, wppEnv.renderer, { clipDistances: true }),
    pWppCd,
    "S3: WPP ON -> OFF keeps drawing stashed WPP _CD pipeline while Tier 0 _CD compiles",
  );

  // S5: Globe translucency passes (`isBlend`, `disableCulling`, translucent back-face,
  // depth-only back-face, depth-only front-face) across UP and DOWN tier flips!
  const transEnv = bootRenderer(ns, { hold: true, wgsl: REAL_GLOBE_WGSL });
  const selectAllFive = (r) => [
    selectMain(ns, r, { isBlend: true }),
    selectMain(ns, r, { isBlend: true, disableCulling: true }),
    ns.selectTranslucentBackFacePipeline(r, false, true, false, false, 36),
    ns.selectDepthOnlyBackFacePipeline(r, false, true, false, false, 36),
    ns.selectDepthOnlyFrontFacePipeline(r, false, true, false, false, 36),
  ];

  assert.deepEqual(selectAllFive(transEnv.renderer), [
    null,
    null,
    null,
    null,
    null,
  ]);
  await releaseAllHeld(transEnv.log);
  const tier0Trans = selectAllFive(transEnv.renderer);
  assert.equal(
    tier0Trans.every((p) => p !== null),
    true,
    "all 5 translucency passes settled in Tier 0",
  );

  // Flip UP to WPP (and hold target compiles): all 5 passes draw stashed Tier 0 pipelines!
  transEnv.renderer._applyWaterProviderParityState(true);
  assert.deepEqual(
    selectAllFive(transEnv.renderer),
    tier0Trans,
    "S5 UP (Tier 0 -> WPP): all 5 translucency passes draw stashed Tier 0 pipelines",
  );
  await releaseAllHeld(transEnv.log);
  const wppTrans = selectAllFive(transEnv.renderer);
  assert.equal(
    wppTrans.every((p, idx) => p !== null && p !== tier0Trans[idx]),
    true,
    "all 5 translucency passes swapped to WPP pipelines",
  );

  // Replace `_centralPipelineCache` with a cold cache to prove DOWN flip (`WPP -> Tier 0`)
  // draws the stashed WPP translucency pipelines even if Tier 0 is cold!
  transEnv.renderer._centralPipelineCache = new ns.WebGPURenderPipelineCache(
    transEnv.device,
  );
  transEnv.renderer._applyWaterProviderParityState(false);
  assert.deepEqual(
    selectAllFive(transEnv.renderer),
    wppTrans,
    "S5 DOWN (WPP -> Tier 0): all 5 translucency passes draw stashed WPP pipelines",
  );
}

nodeTest(
  "A3-A5. S2/S3 clip-distance (_CD), S4 cold WPP->Tier0, and S5 translucency passes stay non-null across tier flips",
  async () => {
    await scenarioClipDistanceAndColdWppOffAndTranslucency(BASE_GRAPH);
  },
);

nodeTest(
  "A6. (mutants) narrowing S0 fallback gate, disabling paritySync/tier1Sync probes, or polluting local cacheKey with tier flags is DETECTED",
  async () => {
    const narrowS0 = await importGraph([
      swap(
        "WebGPUGlobeSurfacePipelines.ts",
        "    if (\n      !entry.fallbackPipeline &&\n      (oceanDefinesHi(host) !== 0 || oceanDefinesExt(host) !== 0)\n    )",
        "    if (!entry.fallbackPipeline && host._enhancedOceanEnabled)",
        "narrow-s0-gate",
      ),
    ]);
    await assert.rejects(
      () => scenarioS0StartupParityFallback(narrowS0),
      assert.AssertionError,
    );

    const deadParityProbe = await importGraph([
      swap(
        "WebGPUGlobeSurfaceOceanTiers.ts",
        "  if (wpp) {",
        "  if (false && wpp) {",
        "dead-parity-sync",
      ),
    ]);
    await assert.rejects(
      () => scenarioFreshKeyPriorTierSyncProbes(deadParityProbe),
      assert.AssertionError,
    );

    const deadTier1Probe = await importGraph([
      swap(
        "WebGPUGlobeSurfaceOceanTiers.ts",
        "  if (host._underwaterOpticsEnabled) {",
        "  if (false && host._underwaterOpticsEnabled) {",
        "dead-tier1-sync",
      ),
    ]);
    await assert.rejects(
      () => scenarioFreshKeyPriorTierSyncProbes(deadTier1Probe),
      assert.AssertionError,
    );

    const keyPolluted = await importGraph([
      swap(
        "WebGPUGlobeSurfacePipelines.ts",
        '  const cacheKey = buildGlobePipelineCacheKey({\n    kind: "color",',
        '  const cacheKey = `${oceanDefinesHi(host)}_` + buildGlobePipelineCacheKey({\n    kind: "color",',
        "tier-polluted-local-key",
      ),
    ]);
    await assert.rejects(
      () => scenarioClipDistanceAndColdWppOffAndTranslucency(keyPolluted),
      assert.AssertionError,
    );
  },
);

async function scenarioUnderwaterTierClipDistanceStash(ns) {
  // Tier 1 -> Tier 2 -> Tier 1 on a clip-distance (`_CD`) variant. The `_CD`
  // module map is wiped on every flip, so the only source of a drawable `_CD`
  // pipeline across the flip is the stash taken by `_applyUnderwaterOpticsState`.
  const env = bootRenderer(ns, { hold: true, wgsl: REAL_GLOBE_WGSL });
  env.renderer._applyEnhancedOceanState(true, false);
  assert.equal(selectMain(ns, env.renderer, { clipDistances: true }), null);
  const tier1CdHeld = env.log.held.find((h) => h.label.includes("clipDist"));
  assert.ok(tier1CdHeld, "Tier 1 _CD pipeline compile was requested");
  tier1CdHeld.release();
  await flushMicrotasks();
  const pTier1Cd = selectMain(ns, env.renderer, { clipDistances: true });
  assert.equal(pTier1Cd, tier1CdHeld.pipeline);

  env.renderer._applyUnderwaterOpticsState(true);
  assert.equal(
    selectMain(ns, env.renderer, { clipDistances: true }),
    pTier1Cd,
    "Tier 1 -> Tier 2 keeps drawing the stashed _CD pipeline while Tier 2 compiles",
  );
  const tier2CdHeld = env.log.held.find(
    (h) => h.label.includes("clipDist") && h.label.includes("enhOceanUw"),
  );
  assert.ok(tier2CdHeld, "Tier 2 _CD pipeline compile was requested");
  tier2CdHeld.release();
  await flushMicrotasks();
  const pTier2Cd = selectMain(ns, env.renderer, { clipDistances: true });
  assert.equal(pTier2Cd, tier2CdHeld.pipeline);

  // Back down to Tier 1 with a cold central cache: the stashed Tier 2 pipeline
  // is the only thing that can draw.
  env.renderer._centralPipelineCache = new ns.WebGPURenderPipelineCache(
    env.device,
  );
  env.renderer._applyUnderwaterOpticsState(false);
  assert.equal(
    selectMain(ns, env.renderer, { clipDistances: true }),
    pTier2Cd,
    "Tier 2 -> Tier 1 keeps drawing the stashed _CD pipeline while Tier 1 recompiles",
  );
}

const PASS_FALLBACK_LOOKUP =
  "      pipeline: null,\n      fallbackPipeline: host._fallbackPipelineCache?.get(cacheKey) ?? null,\n";
const PASS_FALLBACK_DEAD =
  "      pipeline: null,\n      fallbackPipeline: null,\n";

nodeTest(
  "A7. (mutants) the fallback survives a tier flip on every pass: a skipped stash, a per-pass lookup made dead, a tier-carrying key or a WPP-blind Tier 0 each turn a scenario RED",
  async () => {
    // Control: the underwater `_CD` scenario passes on the real graph.
    await scenarioUnderwaterTierClipDistanceStash(BASE_GRAPH);

    const stashSkipped = (anchorHead, label) =>
      swap(
        "WebGPUGlobeSurfaceRenderer.ts",
        `${anchorHead}    stashResolvedPipelinesAsFallback(\n      this._pipelineCache,\n      this._fallbackPipelineCache,\n    );\n`,
        anchorHead,
        label,
      );
    // The water-provider-parity and underwater flips invalidate through
    // `_invalidatePipelines()`, which stashes and then clears; the mutant keeps
    // every clear of that call and drops only its stash.
    const invalidationSkipsStash = (anchorHead, label) =>
      swap(
        "WebGPUGlobeSurfaceRenderer.ts",
        `${anchorHead}    this._invalidatePipelines();\n`,
        `${anchorHead}    this._pipelineCache.clear();\n    this._oceanTier.invalidate();\n    clearGlobeSecondaryPipelineCaches(this);\n`,
        label,
      );
    const passFallbackDead = (tail, label) =>
      swap(
        "WebGPUGlobeSurfacePipelines.ts",
        `${tail}    entry = {\n      descriptor,\n${PASS_FALLBACK_LOOKUP}`,
        `${tail}    entry = {\n      descriptor,\n${PASS_FALLBACK_DEAD}`,
        label,
      );
    const passKeyCarriesTier = (kind, label) =>
      swap(
        "WebGPUGlobeSurfacePipelines.ts",
        `  const cacheKey = buildGlobePipelineCacheKey({\n    kind: "${kind}",`,
        `  const cacheKey = \`\${oceanDefinesHi(host)}_\` + buildGlobePipelineCacheKey({\n    kind: "${kind}",`,
        label,
      );
    const translucency = scenarioClipDistanceAndColdWppOffAndTranslucency;

    const cases = [
      {
        mutant: swap(
          "WebGPUGlobeSurfaceOceanTiers.ts",
          "  if (pipelineCache.size === 0) {\n    return;\n  }\n  fallbackCache.clear();",
          "  if (true) {\n    return;\n  }\n  fallbackCache.clear();",
          "stash-is-a-noop",
        ),
        scenario: translucency,
      },
      {
        mutant: stashSkipped(
          "      this._underwaterWarmPlan.reset();\n    }\n",
          "enhanced-flip-skips-stash",
        ),
        scenario: translucency,
      },
      {
        mutant: invalidationSkipsStash(
          "    if (this._enhancedOceanEnabled) {\n      return;\n    }\n",
          "wpp-flip-skips-stash",
        ),
        scenario: translucency,
      },
      {
        mutant: invalidationSkipsStash(
          "    this._underwaterOpticsEnabled = effective;\n",
          "underwater-flip-skips-stash",
        ),
        scenario: scenarioUnderwaterTierClipDistanceStash,
      },
      {
        mutant: passFallbackDead(
          '      true, // translucentBackFace — sets cullMode: "front" + blend ALPHA\n    );\n',
          "translucent-back-face-ignores-fallback",
        ),
        scenario: translucency,
      },
      {
        mutant: passFallbackDead(
          "      true, // depthOnlyBackFace\n      false, // translucentBackFace\n    );\n",
          "depth-only-back-face-ignores-fallback",
        ),
        scenario: translucency,
      },
      {
        mutant: passFallbackDead(
          "      true, // depthOnlyFrontFace\n    );\n",
          "depth-only-front-face-ignores-fallback",
        ),
        scenario: translucency,
      },
      {
        mutant: passKeyCarriesTier(
          "translucentBackFace",
          "translucent-back-face-key-carries-tier",
        ),
        scenario: translucency,
      },
      {
        mutant: passKeyCarriesTier(
          "depthOnlyBackFace",
          "depth-only-back-face-key-carries-tier",
        ),
        scenario: translucency,
      },
      {
        mutant: passKeyCarriesTier(
          "depthOnlyFrontFace",
          "depth-only-front-face-key-carries-tier",
        ),
        scenario: translucency,
      },
      {
        mutant: swap(
          "WebGPUGlobeSurfaceOceanTiers.ts",
          "    _waterProviderParityEnabled: waterProviderParity,\n",
          "    _waterProviderParityEnabled: host._waterProviderParityEnabled,\n",
          "tier0-descriptor-keeps-wpp",
        ),
        scenario: scenarioS0StartupParityFallback,
      },
    ];
    for (const { mutant, scenario } of cases) {
      const graph = await importGraph([mutant]);
      await assert.rejects(
        () => scenario(graph),
        assert.AssertionError,
        `mutant ${mutant.label} must turn ${scenario.name} RED with an AssertionError`,
      );
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// Section B: Debug fragment shader modules across ocean tiers + Naga (Poros F6)
// ─────────────────────────────────────────────────────────────────────────────

// Builds a define word from real `ShaderDefine` member names. A misspelt or
// non-numeric member fails here instead of silently ORing to mask 0.
function defineWordFromNames(ns, names) {
  let word = 0;
  for (const name of names) {
    const value = ns.ShaderDefine[name];
    assert.equal(typeof value, "number", `ShaderDefine.${name} must exist`);
    assert.ok(
      Number.isInteger(value) && value >= 0,
      `ShaderDefine.${name} must be a non-negative integer`,
    );
    word |= value;
  }
  assert.notEqual(word, 0, "define word must not be mask 0");
  return word;
}

// Runs the debug-module checks for one define word on a fresh renderer and
// returns the tier-0 module code so callers can compare across masks.
function debugFragmentModulesForMask(ns, defines) {
  const { renderer, device } = bootRenderer(ns, { wgsl: REAL_GLOBE_WGSL });

  // Direct define-tuple keying on a shared `_debugFragmentShaderModules` map (before clear):
  // distinct `(defines, definesHi, definesExt)` tuples must produce distinct modules and valid WGSL.
  const sharedDebugCache = new Map();
  const makeHostFor = (flags) => ({
    _device: device,
    _shaderCode: REAL_GLOBE_WGSL,
    _debugFragmentShaderModules: sharedDebugCache,
    _clipDistancesShaderModules: new Map(),
    ...flags,
  });

  const modTier0 = ns.getDebugFragmentShaderModule(
    makeHostFor({
      _enhancedOceanEnabled: false,
      _underwaterOpticsEnabled: false,
      _waterProviderParityEnabled: false,
    }),
    defines,
  );
  const modWpp = ns.getDebugFragmentShaderModule(
    makeHostFor({
      _enhancedOceanEnabled: false,
      _underwaterOpticsEnabled: false,
      _waterProviderParityEnabled: true,
    }),
    defines,
  );
  const modEnhanced = ns.getDebugFragmentShaderModule(
    makeHostFor({
      _enhancedOceanEnabled: true,
      _underwaterOpticsEnabled: false,
      _waterProviderParityEnabled: true,
    }),
    defines,
  );
  const modTier2 = ns.getDebugFragmentShaderModule(
    makeHostFor({
      _enhancedOceanEnabled: true,
      _underwaterOpticsEnabled: true,
      _waterProviderParityEnabled: true,
    }),
    defines,
  );

  // The terrain define word (`definesExt2`) is keyed and preprocessed like the
  // ocean words: terrain PBR synthesis on, every ocean flag off.
  const modTerrainExt2 = ns.getDebugFragmentShaderModule(
    makeHostFor({
      _enhancedOceanEnabled: false,
      _underwaterOpticsEnabled: false,
      _waterProviderParityEnabled: false,
      _terrainPbrSynthesisEnabled: true,
    }),
    defines,
  );

  const mods = [modTier0, modWpp, modEnhanced, modTier2, modTerrainExt2];
  for (const mod of mods) {
    assert.ok(mod && typeof mod.code === "string");
    assert.equal(
      /^\s*\/\/>>(?:ifdef|else|endif)\b/m.test(mod.code),
      false,
      "all //>>ifdef directives must be expanded before appending debug entry points",
    );
    const validated = validateWgsl(mod.code);
    assert.equal(typeof validated, "string");
  }
  assert.notEqual(modTier0, modWpp);
  assert.notEqual(modWpp, modEnhanced);
  assert.notEqual(modEnhanced, modTier2);
  assert.notEqual(
    modTier0.code,
    modWpp.code,
    "WPP debug shader must preprocess with WATER_PROVIDER_PARITY active",
  );
  assert.notEqual(
    modWpp.code,
    modEnhanced.code,
    "Enhanced ocean debug shader must preprocess with ENHANCED_OCEAN active",
  );
  assert.notEqual(
    modEnhanced.code,
    modTier2.code,
    "Tier 2 debug shader must preprocess with UNDERWATER_OPTICS active",
  );
  assert.notEqual(modTier0, modTerrainExt2);
  assert.notEqual(
    modTier0.code,
    modTerrainExt2.code,
    "Terrain PBR debug shader must preprocess with GLOBE_TERRAIN_PBR_SYNTHESIS active",
  );

  // Renderer state transitions must also clear `renderer._debugFragmentShaderModules`.
  ns.getDebugFragmentShaderModule(renderer, defines);
  assert.equal(renderer._debugFragmentShaderModules.size, 1);
  renderer._applyWaterProviderParityState(true);
  assert.equal(renderer._debugFragmentShaderModules.size, 0);

  ns.getDebugFragmentShaderModule(renderer, defines);
  assert.equal(renderer._debugFragmentShaderModules.size, 1);
  renderer._applyEnhancedOceanState(true, false);
  assert.equal(renderer._debugFragmentShaderModules.size, 0);

  ns.getDebugFragmentShaderModule(renderer, defines);
  assert.equal(renderer._debugFragmentShaderModules.size, 1);
  renderer._applyUnderwaterOpticsState(true);
  assert.equal(renderer._debugFragmentShaderModules.size, 0);
  return modTier0.code;
}

function scenarioDebugFragmentModulesAcrossTiers(ns) {
  const logDepth = defineWordFromNames(ns, ["LOG_DEPTH"]);
  const logDepthNormal = defineWordFromNames(ns, [
    "LOG_DEPTH",
    "GEODETIC_NORMAL",
  ]);
  const codeByMask = new Map();
  for (const defines of [logDepth, logDepthNormal, 0]) {
    codeByMask.set(defines, debugFragmentModulesForMask(ns, defines));
  }
  assert.notEqual(
    codeByMask.get(logDepthNormal),
    codeByMask.get(0),
    "LOG_DEPTH | GEODETIC_NORMAL must reach preprocessing and change the module code",
  );
}

nodeTest(
  "B1. getDebugFragmentShaderModule keys by (defines, definesHi, definesExt), validates under Naga across all 4 ocean regimes, and clears on state transitions",
  () => {
    scenarioDebugFragmentModulesAcrossTiers(BASE_GRAPH);
  },
);

nodeTest(
  "B2. (mutants) dropping definesHi from debug moduleKey, preprocessing debug source with hi=0, or skipping cache clear is DETECTED",
  async () => {
    const staleKey = await importGraph([
      swap(
        "WebGPUGlobeSurfaceShaders.ts",
        "  const moduleKey = `${defines >>> 0}|${definesHi >>> 0}|${definesExt >>> 0}|${definesExt2 >>> 0}`;",
        "  const moduleKey = `${defines >>> 0}`;",
        "debug-key-lo-only",
      ),
    ]);
    assert.throws(
      () => scenarioDebugFragmentModulesAcrossTiers(staleKey),
      assert.AssertionError,
    );

    const staleTerrainKey = await importGraph([
      swap(
        "WebGPUGlobeSurfaceShaders.ts",
        "  const moduleKey = `${defines >>> 0}|${definesHi >>> 0}|${definesExt >>> 0}|${definesExt2 >>> 0}`;",
        "  const moduleKey = `${defines >>> 0}|${definesHi >>> 0}|${definesExt >>> 0}`;",
        "debug-key-no-ext2",
      ),
    ]);
    assert.throws(
      () => scenarioDebugFragmentModulesAcrossTiers(staleTerrainKey),
      assert.AssertionError,
    );

    const stalePreprocess = await importGraph([
      swap(
        "WebGPUGlobeSurfaceShaders.ts",
        "  // WGSL like `f(a); g(b));`.\n  const preprocessedBase = preprocessShaderSource(\n    host._shaderCode,\n    defines,\n    definesHi,\n    definesExt,\n    definesExt2,\n  );",
        "  // WGSL like `f(a); g(b));`.\n  const preprocessedBase = preprocessShaderSource(\n    host._shaderCode,\n    defines,\n    0,\n    0,\n    0,\n  );",
        "debug-preprocess-hi-zero",
      ),
    ]);
    assert.throws(
      () => scenarioDebugFragmentModulesAcrossTiers(stalePreprocess),
      assert.AssertionError,
    );

    const missingClear = await importGraph([
      swap(
        "WebGPUGlobeFrameEffectsBindGroups.ts",
        "export function clearGlobeSecondaryPipelineCaches(\n  host: GlobeFrameEffectsAndLifecycleHost,\n): void {\n  host._wireframePipelineCache.clear();\n  host._debugFragmentPipelineCache.clear();\n  host._capturePipelineCache.clear();\n  host._materialPipelineCache.clear();\n  host._debugFragmentShaderModules.clear();\n  host._clipDistancesShaderModules.clear();\n}",
        "export function clearGlobeSecondaryPipelineCaches(\n  host: GlobeFrameEffectsAndLifecycleHost,\n): void {\n  host._wireframePipelineCache.clear();\n  host._debugFragmentPipelineCache.clear();\n  host._capturePipelineCache.clear();\n  host._materialPipelineCache.clear();\n  host._clipDistancesShaderModules.clear();\n}",
        "missing-wpp-debug-clear",
      ),
    ]);
    assert.throws(
      () => scenarioDebugFragmentModulesAcrossTiers(missingClear),
      assert.AssertionError,
    );
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// Section C: Executed f32 clip-distance camera-term RTE law (Poros F7 / W1A-F7)
// ─────────────────────────────────────────────────────────────────────────────

function evalWgslF32(exprText, env) {
  const tokens = tokenize(exprText);
  const parsed = parseExpression(tokens, 0);
  assert.equal(parsed.next, tokens.length, "unconsumed trailing WGSL tokens");
  return evaluate(parsed.node, env);
}

function f32Vec3(cart) {
  return [Math.fround(cart.x), Math.fround(cart.y), Math.fround(cart.z)];
}

function scenarioClipDistanceF32Precision(ns) {
  const defines = defineWordFromNames(ns, ["LOG_DEPTH", "GEODETIC_NORMAL"]);
  const preprocessed = ns.preprocess(REAL_GLOBE_WGSL, defines, 0, 0);
  assert.notEqual(
    preprocessed,
    ns.preprocess(REAL_GLOBE_WGSL, 0, 0, 0),
    "the clip-distance source must carry the LOG_DEPTH and GEODETIC_NORMAL blocks",
  );
  const cdWgsl = ns.buildClipDistancesShaderSource(preprocessed);

  // 1. Validate the augmented clip-distance WGSL module with Naga.
  assert.equal(typeof validateWgsl(cdWgsl), "string");

  // 2. Extract the live WGSL statements emitted into `vertexMainClipDistances`.
  const eyeMatch = /let\s+cdEyePos\s*=\s*([^;]+);/.exec(cdWgsl);
  const clipMatch = /out\.clipDistances\[cdI\]\s*=\s*([^;]+);/.exec(cdWgsl);
  assert.ok(eyeMatch, "emitted WGSL must bind cdEyePos");
  assert.ok(clipMatch, "emitted WGSL must assign out.clipDistances[cdI]");
  const eyeExpr = eyeMatch[1].trim();
  const clipExpr = clipMatch[1].trim();

  const evalClipAt = (posF32Arr, cameraF64, normalUnit, planeDistFromEye) => {
    const encoded = EncodedCartesian3.fromCartesian(cameraF64);
    const highF32 = f32Vec3(encoded.high);
    const lowF32 = f32Vec3(encoded.low);
    const baseEnv = {
      __round: Math.fround,
      position3DWC: vec(posF32Arr[0], posF32Arr[1], posF32Arr[2]),
      camera: {
        encodedCameraHigh: vec(highF32[0], highF32[1], highF32[2]),
        encodedCameraLow: vec(lowF32[0], lowF32[1], lowF32[2]),
      },
      eq: vec4(
        Math.fround(normalUnit[0]),
        Math.fround(normalUnit[1]),
        Math.fround(normalUnit[2]),
        Math.fround(planeDistFromEye),
      ),
    };
    const cdEyePos = evalWgslF32(eyeExpr, baseEnv);
    const clipVal = evalWgslF32(clipExpr, {
      ...baseEnv,
      cdEyePos,
    });
    const posOnlyExact = [
      posF32Arr[0] - cameraF64.x,
      posF32Arr[1] - cameraF64.y,
      posF32Arr[2] - cameraF64.z,
    ];
    const camTermErr = Math.hypot(
      cdEyePos.x - posOnlyExact[0],
      cdEyePos.y - posOnlyExact[1],
      cdEyePos.z - posOnlyExact[2],
    );
    const exactClip =
      posOnlyExact[0] * Math.fround(normalUnit[0]) +
      posOnlyExact[1] * Math.fround(normalUnit[1]) +
      posOnlyExact[2] * Math.fround(normalUnit[2]) +
      Math.fround(planeDistFromEye);
    return { cdEyePos, clipVal, camTermErr, exactClip };
  };

  // Near-plane sub-meter camera test at WGS84 Earth surface (Lake Michigan, |Z| ~ 4.24e6 m,
  // where 1 f32 ULP is 0.5 m!). Vertex is already f32 `position3DWC`; camera sits at a
  // sub-meter offset so `(encodedCameraHigh + encodedCameraLow)` rounds `low` by up to 0.25 m
  // per axis, flipping the sign of a clip plane 0.12 m from the vertex if `high + low` is
  // summed before subtracting from `position3DWC`!
  const anchor = Cartesian3.fromDegrees(-87.62, 41.88, 176.0);
  const posF32 = f32Vec3(anchor);
  // Place camera at `(posF32 - [0.21, -0.22, 0.23])` so `posOnlyExact = [0.21, -0.22, 0.23]`.
  const camNear = new Cartesian3(
    posF32[0] - 0.21,
    posF32[1] + 0.22,
    posF32[2] - 0.23,
  );
  // Choose normal along `[+1, -1, +1] / sqrt(3)` where `dot(posOnlyExact, n) = +0.38105 m`,
  // and place plane at `-0.26105 m` so true clip distance is `+0.12 m` (unclipped!).
  const invSqrt3 = 1 / Math.sqrt(3);
  const planeNormal = [invSqrt3, -invSqrt3, invSqrt3];
  const expectedDot =
    0.21 * Math.fround(planeNormal[0]) +
    -0.22 * Math.fround(planeNormal[1]) +
    0.23 * Math.fround(planeNormal[2]);
  const nearRes = evalClipAt(posF32, camNear, planeNormal, 0.12 - expectedDot);
  assert.ok(
    nearRes.camTermErr < 0.005,
    `camera-term f32 error must be < 5 mm, got ${nearRes.camTermErr}`,
  );
  assert.ok(
    nearRes.clipVal > 0 && Math.abs(nearRes.clipVal - 0.12) < 0.005,
    `near-plane clip distance must stay positive (+0.12 m), got ${nearRes.clipVal}`,
  );

  // Global sweep across 400 deterministic Earth-surface points and sub-meter..500m camera offsets.
  let maxCamTermErr = 0;
  for (let i = 0; i < 400; i++) {
    const lon = -180 + ((i * 73) % 360);
    const lat = -75 + ((i * 41) % 151);
    const height = (i % 17) * 55.0;
    const p = Cartesian3.fromDegrees(lon, lat, height);
    const pF32 = f32Vec3(p);
    const scale = i % 2 === 0 ? 0.35 : 42.7;
    const cam = new Cartesian3(
      pF32[0] + scale * Math.cos(i * 0.7),
      pF32[1] + scale * Math.sin(i * 1.1),
      pF32[2] - scale * Math.cos(i * 0.3),
    );
    const res = evalClipAt(pF32, cam, planeNormal, 0.0);
    if (res.camTermErr > maxCamTermErr) {
      maxCamTermErr = res.camTermErr;
    }
  }
  assert.ok(
    maxCamTermErr < 0.005,
    `400-point global camera-term f32 error must stay < 5 mm, got ${maxCamTermErr}`,
  );
}

nodeTest(
  "C1. Executed f32 clip-distance WGSL preserves sub-millimeter camera-term precision and exact near-plane clip sign at Earth radius",
  () => {
    scenarioClipDistanceF32Precision(BASE_GRAPH);
  },
);

nodeTest(
  "C2. (equivalence + mutant) unparenthesized MP3b still PASSES f32 execution while catastrophic camera-sum MP3 FAILS with AssertionError",
  async () => {
    // MP3b: dropping the redundant outer parentheses around left-associative `-` is
    // mathematically identical in WGSL f32 and MUST still pass (proving no text-shape fragility).
    const mp3b = await importGraph([
      swap(
        "WebGPUGlobeSurfaceShaders.ts",
        "let cdEyePos = (position3DWC - camera.encodedCameraHigh) - camera.encodedCameraLow;",
        "let cdEyePos = position3DWC - camera.encodedCameraHigh - camera.encodedCameraLow;",
        "mp3b-unparenthesized",
      ),
    ]);
    scenarioClipDistanceF32Precision(mp3b);

    // MP3: summing `(camera.encodedCameraHigh + camera.encodedCameraLow)` in f32 rounds away
    // sub-meter `encodedCameraLow` at Earth radius, flipping near-plane clip sign -> DETECTED!
    const mp3 = await importGraph([
      swap(
        "WebGPUGlobeSurfaceShaders.ts",
        "let cdEyePos = (position3DWC - camera.encodedCameraHigh) - camera.encodedCameraLow;",
        "let cdEyePos = position3DWC - (camera.encodedCameraHigh + camera.encodedCameraLow);",
        "mp3-catastrophic-camera-sum",
      ),
    ]);
    assert.throws(
      () => scenarioClipDistanceF32Precision(mp3),
      assert.AssertionError,
    );
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// Section D: Single-copy water-mask stub deferral & retirement (Poros F4, F6)
// ─────────────────────────────────────────────────────────────────────────────

function withDomGlobals(fn) {
  const restore = [];
  for (const name of [
    "ImageBitmap",
    "HTMLCanvasElement",
    "HTMLImageElement",
    "HTMLVideoElement",
    "OffscreenCanvas",
    "ImageData",
    "GPUTextureUsage",
  ]) {
    if (!(name in globalThis)) {
      globalThis[name] =
        name === "GPUTextureUsage"
          ? { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
          : class {};
      restore.push(name);
    }
  }
  try {
    return fn();
  } finally {
    for (const name of restore) {
      delete globalThis[name];
    }
  }
}

function makeStubBackedContext(ns, device, { resourceGeneration = 1 } = {}) {
  const textureRegistry = new ns.WebGLStubTextureRegistry();
  const stubState = {
    device,
    resourceGeneration,
    context: null,
    currentCommandEncoder: null,
    currentRenderPassEncoder: null,
    activeTextureUnit: 0,
    textureBindings: new Map(),
    textureRegistry,
    pixelStore: {
      unpackFlipY: false,
      unpackPremultiplyAlpha: false,
      unpackAlignment: 4,
    },
    enqueueMipGeneration: () => false,
    encodeMipGenerationInCurrentEncoder: () => false,
    cancelMipGeneration() {},
  };
  const context = {
    webgl2: true,
    device,
    limits: { maximumTextureSize: 8192 },
    cache: {
      tile_waterMaskData: {
        allWaterTexture: { referenceCount: 1, allWater: true },
        sampler: undefined,
      },
    },
    _gl: {
      ...ns.TEXTURE_CONSTANTS,
      ...ns.createTextureStubs(stubState, () => {}),
    },
  };
  return { context, stubState, textureRegistry };
}

const COAST_ASSET = path.join(
  engineSourceDir,
  "Assets/WaterMask/ne50mCoastlines.bin",
);
const LAKE_ASSET = path.join(
  engineSourceDir,
  "Assets/WaterMask/ne10mLakes.bin",
);
const RAD = Math.PI / 180.0;

async function scenarioEndToEndTileWaterMaskSingleCopy(ns, tileModuleOrUrl) {
  const { default: GlobeSurfaceTile } =
    typeof tileModuleOrUrl === "string"
      ? await import(tileModuleOrUrl)
      : tileModuleOrUrl;
  const { default: TerrainState } =
    await import("../../packages/engine/Source/Scene/TerrainState.js");
  const { default: QuadtreeTileLoadState } =
    await import("../../packages/engine/Source/Scene/QuadtreeTileLoadState.js");

  const coastBuf = fs.readFileSync(COAST_ASSET);
  const lakeBuf = fs.readFileSync(LAKE_ASSET);
  const coast = new GlobalCoastlineWaterClassificationProvider(
    coastBuf.buffer.slice(
      coastBuf.byteOffset,
      coastBuf.byteOffset + coastBuf.byteLength,
    ),
  );
  const lake = new LakeWaterClassificationProvider(
    lakeBuf.buffer.slice(
      lakeBuf.byteOffset,
      lakeBuf.byteOffset + lakeBuf.byteLength,
    ),
  );
  const composite = new CompositeWaterClassificationProvider([coast, lake]);

  const driveTile = (provider, rectangle, terrainWaterMask) =>
    withDomGlobals(() => {
      const { device, log } = makeFakeDevice();
      const { context, textureRegistry } = makeStubBackedContext(ns, device);
      const surfaceTile = new GlobeSurfaceTile();
      surfaceTile.terrainState = TerrainState.READY;
      surfaceTile.terrainData = {
        waterMask: terrainWaterMask,
        wasCreatedByUpsampling: () => false,
      };
      const tile = {
        state: QuadtreeTileLoadState.LOADING,
        data: surfaceTile,
        rectangle,
        x: 0,
        y: 0,
        level: 14,
        parent: undefined,
        renderable: false,
        upsampledFromParent: false,
        _loadedCallbacks: {},
      };
      const quadtree = {
        tileProvider: {
          hasWaterMask: terrainWaterMask !== undefined,
          waterClassificationProvider: provider,
        },
      };
      GlobeSurfaceTile.processStateMachine(
        tile,
        { context },
        { hasWaterMask: terrainWaterMask !== undefined },
        undefined,
        undefined,
        quadtree,
        [],
        true,
      );
      const wm = surfaceTile.waterMaskTexture;
      assert.ok(wm, "expected tile waterMaskTexture");
      const host = {
        _device: device,
        _waterMaskTextureCache: new Map(),
      };
      const view = ns.getOrCreateWaterMaskTexture(host, wm);
      assert.ok(view, "expected GPUTextureView");
      const gpuBytes = log.textures.reduce((acc, t) => {
        const [w, h] = Array.isArray(t.size)
          ? t.size
          : [t.size.width, t.size.height];
        return acc + w * h * ns.bytesPerTexel(t.format);
      }, 0);
      return {
        wm,
        labels: log.textures.map((t) => t.label),
        gpuBytes,
        stubLive: textureRegistry.getDiagnostics().liveTextureCount,
      };
    });

  // 1. Composite hydro tile (Lake Michigan, 128x128): 1 single rgba8unorm GPU texture
  //    (64 KiB), 0 GLStub_Texture, and WebGL logical size stays 16 KiB LUMINANCE!
  const lakeMichigan = driveTile(composite, {
    west: -87.1875 * RAD,
    south: 42.1875 * RAD,
    east: -84.375 * RAD,
    north: 45.0 * RAD,
  });
  assert.equal(lakeMichigan.wm.sizeInBytes, 16384);
  assert.equal(lakeMichigan.stubLive, 0);
  assert.equal(lakeMichigan.labels.length, 1);
  assert.match(lakeMichigan.labels[0], /^Globe water hydro mask wm_/);
  assert.equal(lakeMichigan.gpuBytes, 65536);

  // 2. Pure coastline provider mask (Kauai, 256x256 SDF): 1 single r8unorm GPU texture (64 KiB), 0 GLStub_Texture!
  const kauaiCoast = driveTile(coast, {
    west: -159.8 * RAD,
    south: 21.8 * RAD,
    east: -159.2 * RAD,
    north: 22.3 * RAD,
  });
  assert.equal(kauaiCoast.wm.sizeInBytes, 65536);
  assert.equal(kauaiCoast.stubLive, 0);
  assert.equal(kauaiCoast.labels.length, 1);
  assert.match(kauaiCoast.labels[0], /^Globe water mask wm_/);
  assert.equal(kauaiCoast.gpuBytes, 65536);

  // 3. Terrain-owned water mask with no provider override: 1 single GLStub_Texture (64 KiB)!
  const terrainMask = new Uint8Array(256 * 256);
  terrainMask.fill(255, 0, 128 * 256);
  const pacificTerrain = driveTile(
    lake,
    {
      west: -150 * RAD,
      south: 10 * RAD,
      east: -149 * RAD,
      north: 11 * RAD,
    },
    terrainMask,
  );
  assert.equal(pacificTerrain.stubLive, 1);
  assert.deepEqual(pacificTerrain.labels, ["GLStub_Texture"]);
  assert.equal(pacificTerrain.gpuBytes, 65536);
}

nodeTest(
  "D1. End-to-end GlobeSurfaceTile + Texture + stub allocates 1 GPU texture for composite, provider, and terrain water masks",
  { skip: SKIP_UNBUILT },
  async () => {
    await scenarioEndToEndTileWaterMaskSingleCopy(
      BASE_GRAPH,
      pathToFileURL(path.join(sceneDir, "GlobeSurfaceTile.js")).href,
    );
  },
);

function scenarioLazyCompatibilityAndGenerationSafety(ns) {
  withDomGlobals(() => {
    const { device, log } = makeFakeDevice();
    const { context, stubState, textureRegistry } = makeStubBackedContext(
      ns,
      device,
    );

    const bytes = new Uint8Array(16 * 16);
    bytes.fill(170);
    const deferredTex = Texture.create({
      context,
      pixelFormat: PixelFormat.LUMINANCE,
      pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
      source: { width: 16, height: 16, arrayBufferView: bytes },
      flipY: false,
      deferStubAllocation: true,
    });
    assert.equal(log.textures.length, 0, "no eager GLStub_Texture");
    assert.equal(textureRegistry.getDiagnostics().liveTextureCount, 0);

    // Reading `_webgpuTexture` from a legacy compatibility caller lazily materializes once.
    const lazyFirst = deferredTex._texture._webgpuTexture;
    assert.ok(lazyFirst?.texture);
    assert.equal(log.textures.length, 1);
    assert.equal(log.writes.length, 1);
    assert.equal(log.writes[0].byteLength, 256);
    assert.equal(deferredTex._texture._webgpuTexture, lazyFirst);
    assert.equal(log.textures.length, 1);

    // Destroying an unmaterialized deferred Texture never allocates a GPU texture.
    const destroyedBeforeRead = Texture.create({
      context,
      pixelFormat: PixelFormat.LUMINANCE,
      pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
      source: { width: 16, height: 16, arrayBufferView: bytes },
      flipY: false,
      deferStubAllocation: true,
    });
    destroyedBeforeRead.destroy();
    assert.equal(destroyedBeforeRead._texture._webgpuTexture, null);
    assert.equal(log.textures.length, 1);

    // Rolling `resourceGeneration` prevents a stale generation's deferred bytes from
    // materializing on a newer generation without re-upload.
    const genBound = Texture.create({
      context,
      pixelFormat: PixelFormat.LUMINANCE,
      pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
      source: { width: 16, height: 16, arrayBufferView: bytes },
      flipY: false,
      deferStubAllocation: true,
    });
    stubState.resourceGeneration = 2;
    assert.equal(genBound._texture._webgpuTexture, null);
    assert.equal(log.textures.length, 1);
  });
}

function scenarioFrameQueuedRetirementVsDestroyTeardown(ns) {
  withDomGlobals(() => {
    const { renderer, device, log } = bootRenderer(ns);
    const scheduled = [];
    const inlineNoted = [];
    const mockContext = {
      scheduleTextureDestroy(tex) {
        scheduled.push(tex);
      },
      noteInlineTextureDestroy(tex) {
        inlineNoted.push(tex);
      },
    };
    renderer._webgpuContext = mockContext;

    const makeProviderMask = (id) => ({
      _id: id,
      _context: { device },
      _webgpuSource: {
        width: 8,
        height: 8,
        arrayBufferView: new Uint8Array(64),
        waterProviderMask: true,
      },
    });

    // 1. Tile eviction (`_webgpuTextureCacheCleanup`) schedules deferred retirement (`0` inline destroy).
    const wmTile = makeProviderMask("tile_evict");
    assert.ok(ns.getOrCreateWaterMaskTexture(renderer, wmTile));
    const gpuTileTex = log.textures[0];
    assert.equal(gpuTileTex.destroyed, false);
    wmTile._webgpuTextureCacheCleanup();
    assert.deepEqual(scheduled, [gpuTileTex]);
    assert.equal(
      gpuTileTex.destroyed,
      false,
      "tile eviction mid-frame must schedule retirement, not destroy inline",
    );

    // 2. Non-teardown cache clear (`immediate = false`) also schedules retirement.
    const wmFlush = makeProviderMask("cache_flush");
    assert.ok(ns.getOrCreateWaterMaskTexture(renderer, wmFlush));
    const gpuFlushTex = log.textures[1];
    ns.clearWaterMaskTextureCache(renderer, false);
    assert.deepEqual(scheduled, [gpuTileTex, gpuFlushTex]);
    assert.equal(gpuFlushTex.destroyed, false);

    // 3. `renderer.destroy()` (`immediate = true`) notes inline destroy and destroys immediately.
    const wmTeardown = makeProviderMask("teardown");
    assert.ok(ns.getOrCreateWaterMaskTexture(renderer, wmTeardown));
    const gpuTeardownTex = log.textures[2];
    renderer.destroy();
    assert.deepEqual(inlineNoted, [gpuTeardownTex]);
    assert.equal(
      gpuTeardownTex.destroyed,
      true,
      "renderer.destroy() must destroy remaining water-mask textures immediately",
    );
  });
}

nodeTest(
  "D2-D3. Deferred stub textures lazily materialize for compatibility callers, honor resourceGeneration, and retire via scheduleTextureDestroy until renderer.destroy()",
  () => {
    scenarioLazyCompatibilityAndGenerationSafety(BASE_GRAPH);
    scenarioFrameQueuedRetirementVsDestroyTeardown(BASE_GRAPH);
  },
);

nodeTest(
  "D4. (mutants) dropping GlobeSurfaceTile deferStubAllocation, disabling stub deferral, or destroying inline on tile eviction is DETECTED",
  { skip: SKIP_UNBUILT },
  async () => {
    const mutatedTilePath = path.join(sceneDir, "GlobeSurfaceTile.js");
    const noTileDefer = await importMutated(mutatedTilePath, [
      [
        "      deferStubAllocation:\n        defined(waterMask._rgbaHydroData) ||\n        waterMask !== surfaceTile.terrainData?.waterMask,",
        "      deferStubAllocation: false,",
      ],
    ]);
    await assert.rejects(
      () => scenarioEndToEndTileWaterMaskSingleCopy(BASE_GRAPH, noTileDefer),
      assert.AssertionError,
    );

    const deadStubDefer = await importGraph([
      swap(
        "WebGLStubTexture.ts",
        "        wrapper._isDeferringNativeAllocation() &&",
        "        false && wrapper._isDeferringNativeAllocation() &&",
        "dead-stub-defer",
      ),
    ]);
    await assert.rejects(
      () =>
        scenarioEndToEndTileWaterMaskSingleCopy(
          deadStubDefer,
          pathToFileURL(mutatedTilePath).href,
        ),
      assert.AssertionError,
    );

    const inlineEvict = await importGraph([
      swap(
        "WebGPUGlobeSurfaceWaterMasks.ts",
        '  if (!immediate && typeof context?.scheduleTextureDestroy === "function") {',
        '  if (false && !immediate && typeof context?.scheduleTextureDestroy === "function") {',
        "inline-destroy-on-evict",
      ),
    ]);
    assert.throws(
      () => scenarioFrameQueuedRetirementVsDestroyTeardown(inlineEvict),
      assert.AssertionError,
    );
  },
);

// Group 2 binding 14 is declared only by the enhanced-ocean shader. A page
// with no enabled flow source and the enhanced ocean off binds the tip's own
// vector placeholder there and creates no hydro-flow buffer.
const GROUP2_ENTRY =
  'export { resolveGlobeGroup2Resources } from "./WebGPUGlobeWaterAndMaterialBindGroups.js";';
const HYDRO_FLOW_GATE_ANCHOR = [
  "    host._enhancedOceanEnabled ||",
  "    (hydroFlowSource?.enabled === true && !hydroFlowSource.isDestroyed())",
  "      ? syncHydroFlowGpuBuffer(device, hydroFlowSource)",
].join("\n");

function importGroup2Graph(overrides = []) {
  return bundle({
    path: path.join(webgpuDir, "__globe-group2-binding14-spec.ts"),
    source: GROUP2_ENTRY,
    // WebGPUVectorTileResources.ts is real: the binding-14 placeholder is
    // sized from its VECTOR_TILE_PLACEHOLDER_BYTES with Math.max.
    real: [
      "WebGPUGlobeWaterAndMaterialBindGroups.ts",
      "WebGPUHydroFlowBuffer.ts",
      "WebGPUVectorTileResources.ts",
    ],
    overrides,
  });
}

function resolveBinding14(ns, { enhancedOcean, source }) {
  const buffers = [];
  const device = {
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
    createBuffer(descriptor) {
      const buffer = {
        label: descriptor.label,
        size: descriptor.size,
        destroy() {},
      };
      buffers.push(buffer);
      return buffer;
    },
    createBindGroup: (descriptor) => ({ ...descriptor }),
    createSampler: () => ({}),
  };
  const ids = new WeakMap();
  let nextId = 1;
  const host = {
    _device: device,
    _placeholderView: { of: "placeholder view" },
    _noWaterMaskView: { of: "no water mask view" },
    _sampler: { of: "sampler" },
    _placeholderMaterialUBO: null,
    _placeholderVectorBuffer: null,
    _cloudShadowView: null,
    _cloudShadowSampler: null,
    _toroidalClipmapEnabled: false,
    _enhancedOceanEnabled: enhancedOcean,
    _currentFrameState: null,
    _bindGroupCache: {
      idOf(object) {
        if (!ids.has(object)) {
          ids.set(object, nextId++);
        }
        return ids.get(object);
      },
    },
    _diagShouldLog: () => false,
  };
  const hadUsage = "GPUBufferUsage" in globalThis;
  if (!hadUsage) {
    globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8, UNIFORM: 64 };
  }
  try {
    const resolved = ns.resolveGlobeGroup2Resources(
      host,
      null,
      { hydroFlowClipmap: source },
      null,
      null,
      null,
    );
    return { host, buffers, resolved };
  } finally {
    if (!hadUsage) {
      delete globalThis.GPUBufferUsage;
    }
  }
}

function hydroFlowSourceStub(enabled) {
  return {
    enabled,
    version: 1,
    gpuByteLength: 4096,
    isDestroyed: () => false,
    getGpuBufferBytes: () => new Uint8Array(4096),
  };
}

function assertDefaultBinding14(ns) {
  for (const source of [undefined, hydroFlowSourceStub(false)]) {
    const { host, buffers, resolved } = resolveBinding14(ns, {
      enhancedOcean: false,
      source,
    });
    const labels = buffers.map((b) => b.label);
    assert.deepEqual(
      labels,
      ["Globe material placeholder UBO", "Globe vector tile placeholder"],
      `no flow source enabled and the enhanced ocean off: the only buffers ` +
        `created are the tip's material placeholder UBO and vector tile ` +
        `placeholder, and no HydroFlowClipmap buffer (got ${JSON.stringify(labels)})`,
    );
    assert.equal(resolved.kind, "standard");
    assert.equal(
      resolved.hydroFlowBuffer,
      host._placeholderVectorBuffer,
      "binding 14 holds the tip's vector tile placeholder",
    );
  }
}

function assertEnhancedOceanBinding14(ns) {
  const { buffers, resolved } = resolveBinding14(ns, {
    enhancedOcean: true,
    source: undefined,
  });
  const hydro = buffers.filter((b) => /HydroFlowClipmap/.test(b.label));
  assert.equal(
    hydro.length,
    1,
    "enhanced ocean on: one HydroFlowClipmap disabled placeholder buffer",
  );
  assert.equal(hydro[0].label, "HydroFlowClipmap disabled placeholder (80 B)");
  assert.equal(hydro[0].size, 80, "the enhanced-ocean shader needs 80 bytes");
  assert.equal(resolved.hydroFlowBuffer, hydro[0]);
}

nodeTest(
  "group 2 binding 14: no flow source and the enhanced ocean off bind the vector placeholder and create no hydro-flow buffer",
  async () => {
    const ns = await importGroup2Graph();
    assertDefaultBinding14(ns);
    assertEnhancedOceanBinding14(ns);

    const { buffers, resolved } = resolveBinding14(ns, {
      enhancedOcean: false,
      source: hydroFlowSourceStub(true),
    });
    const shared = buffers.filter((b) =>
      /^HydroFlowClipmap shared storage/.test(b.label),
    );
    assert.equal(
      shared.length,
      1,
      "an enabled flow source with the enhanced ocean off still uploads the clipmap",
    );
    assert.equal(shared[0].size, 4096);
    assert.equal(resolved.hydroFlowBuffer, shared[0]);
  },
);

nodeTest(
  "group 2 binding 14: the default-page gate and the enhanced-ocean arm are each load-bearing",
  async () => {
    const alwaysHydro = await importGroup2Graph([
      swap(
        "WebGPUGlobeWaterAndMaterialBindGroups.ts",
        HYDRO_FLOW_GATE_ANCHOR,
        HYDRO_FLOW_GATE_ANCHOR.replace(
          "    host._enhancedOceanEnabled ||",
          "    true ||",
        ),
        "binding14-placeholder-unreachable",
      ),
    ]);
    assert.throws(
      () => assertDefaultBinding14(alwaysHydro),
      assert.AssertionError,
    );

    const noEnhancedArm = await importGroup2Graph([
      swap(
        "WebGPUGlobeWaterAndMaterialBindGroups.ts",
        HYDRO_FLOW_GATE_ANCHOR,
        HYDRO_FLOW_GATE_ANCHOR.replace(
          "    host._enhancedOceanEnabled ||",
          "    false ||",
        ),
        "binding14-enhanced-ocean-arm-unreachable",
      ),
    ]);
    assert.throws(
      () => assertEnhancedOceanBinding14(noEnhancedArm),
      assert.AssertionError,
    );
  },
);
