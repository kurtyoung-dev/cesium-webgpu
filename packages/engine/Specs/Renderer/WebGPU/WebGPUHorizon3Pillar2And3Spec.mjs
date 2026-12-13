// WebGPUHorizon3Pillar2And3Spec.mjs — Verifies Horizon 3 / Batch G (Pillars 2 & 3):
// 1. Add-only 4th define word ShaderDefineExt2 across WebGPUShaderDefines,
//    WebGPUShaderPreprocessor (preprocess 5th arg + LRU promotion),
//    WebGPUShaderModuleCache, WebGPURenderPipelineTypes, and WebGPURenderPipelineCache.
// 2. WebGPUWave15ShaderSpecializer capability delegation + device-keyed F16 cache.
// 3. WebGPUPostProcessFrameFusion terminal FXAA/ColorGrading direct-to-canvas fusion,
//    WebGPUEnvironmentalEffectsCompositor bypass plan, Linear-HDR FrameGraph hook,
//    and Push-vs-Pull Regional Cloud ADR.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";
import ts from "typescript";

import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const webgpuDir = path.join(engineSourceDir, "Renderer/WebGPU");

registerHooks({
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

const importWebGpu = (file) =>
  import(pathToFileURL(path.join(webgpuDir, file)).href);

const {
  ShaderDefine,
  ShaderDefineExt,
  ShaderDefineExt2,
  resolveDefineBit,
  resolveDefineBitExt2,
} = await importWebGpu("WebGPUShaderDefines.ts");
const { preprocess } = await importWebGpu("WebGPUShaderPreprocessor.ts");
const { WebGPUShaderModuleCache } = await importWebGpu(
  "WebGPUShaderModuleCache.ts",
);
const { WebGPURenderPipelineCache } = await importWebGpu(
  "WebGPURenderPipelineCache.ts",
);
const {
  hasShaderF16,
  hasWgslSubgroups,
  getOrCreateWave15F16GlobeShaderModule,
} = await importWebGpu("WebGPUWave15ShaderSpecializer.ts");
const { executeUnfusedDisplayTail } = await importWebGpu(
  "WebGPUPostProcessFrameFusion.ts",
);
const { resolveEnvironmentalPresentationPlan } = await importWebGpu(
  "WebGPUEnvironmentalEffectsCompositor.ts",
);
const { LINEAR_HDR_PRE_TONEMAP_ANCHOR, registerLinearHdrOpticalPass } =
  await importWebGpu("WebGPUPostProcessFrameChain.ts");
const { WebGPUPostProcessFrameGraph } = await importWebGpu(
  "WebGPUPostProcessFrameGraph.ts",
);

function makeFakeDevice(features = []) {
  let modId = 0;
  return {
    features: new Set(features),
    createShaderModule({ code, label }) {
      return { id: ++modId, code, label };
    },
  };
}

describe("Horizon 3 / Batch G — Pillar 2 ShaderDefineExt2, LRU cache & specializer", () => {
  it("supports ShaderDefineExt2 end-to-end across defines, preprocessor, module cache, and pipeline keys", () => {
    assert.equal(ShaderDefineExt2.EXT2_WORD_PROBE, 1);
    assert.equal(resolveDefineBitExt2("EXT2_WORD_PROBE"), 1);
    assert.throws(
      () => resolveDefineBit("EXT2_WORD_PROBE"),
      /is an EXT2-word define \(ShaderDefineExt2\)/,
    );

    const wgsl = [
      "//>>ifdef EXT2_WORD_PROBE",
      "const PROBE_ACTIVE: u32 = 1u;",
      "//>>else",
      "const PROBE_ACTIVE: u32 = 0u;",
      "//>>endif",
    ].join("\n");

    const plain = preprocess(wgsl, 0, 0, 0, 0);
    const active = preprocess(wgsl, 0, 0, 0, ShaderDefineExt2.EXT2_WORD_PROBE);
    assert.equal(plain.includes("PROBE_ACTIVE: u32 = 0u;"), true);
    assert.equal(active.includes("PROBE_ACTIVE: u32 = 1u;"), true);

    const dev = makeFakeDevice();
    const cache = new WebGPUShaderModuleCache(dev);
    assert.throws(
      () => cache.getOrCreate(0, wgsl, 0, "bad-bit31", 0, 0, 0, 0x80000000),
      RangeError,
    );
    const m0 = cache.getOrCreate(0, wgsl, 0, "ext2-off", 0, 0, 0, 0);
    const m1 = cache.getOrCreate(
      0,
      wgsl,
      0,
      "ext2-on",
      0,
      0,
      0,
      ShaderDefineExt2.EXT2_WORD_PROBE,
    );
    assert.notEqual(m0, m1);
    assert.equal(m0.code.includes("PROBE_ACTIVE: u32 = 0u;"), true);
    assert.equal(m1.code.includes("PROBE_ACTIVE: u32 = 1u;"), true);
    assert.equal(cache.size(), 2);
    cache.destroy();
    assert.equal(cache.size(), 0);

    const pipeCache = new WebGPURenderPipelineCache(dev);
    const baseDesc = {
      name: "ProbePipe",
      vertex: { module: m0, entryPoint: "vsMain" },
      defines: ShaderDefine.GEODETIC_NORMAL,
    };
    const keyPlain = pipeCache.describeCacheKey(baseDesc);
    const keyZero = pipeCache.describeCacheKey({ ...baseDesc, definesExt2: 0 });
    const keyExt2 = pipeCache.describeCacheKey({
      ...baseDesc,
      definesExt2: ShaderDefineExt2.EXT2_WORD_PROBE,
    });
    assert.equal(keyZero, keyPlain);
    assert.equal(keyExt2.endsWith("|dfx2:1"), true);
    assert.notEqual(keyExt2, keyPlain);
  });

  it("promotes repeatedly hit templates in WebGPUShaderPreprocessor via LRU eviction", async () => {
    const preSrc = fs.readFileSync(
      path.join(webgpuDir, "WebGPUShaderPreprocessor.ts"),
      "utf8",
    );
    const bundled = await build({
      stdin: {
        contents: `${preSrc}\nexport { getParsedTemplate, _templateCache, MAX_TEMPLATE_CACHE_ENTRIES };`,
        resolveDir: webgpuDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
    });
    const mod = await import(
      `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
    );

    mod._templateCache.clear();
    const hotSrc = "// hot\n//>>ifdef GEODETIC_NORMAL\nfn h(){}\n//>>endif";
    const hotTemplate = mod.getParsedTemplate(hotSrc);
    const halfCount = Math.ceil(mod.MAX_TEMPLATE_CACHE_ENTRIES / 2) + 1;
    for (let i = 0; i < halfCount; i++) {
      mod.preprocess(`// fillA-${i}\n${hotSrc}`, 0);
    }
    // Hit hotSrc to promote it to MRU before evicting older templates past capacity.
    assert.equal(mod.getParsedTemplate(hotSrc), hotTemplate);
    for (let i = 0; i < halfCount; i++) {
      mod.preprocess(`// fillB-${i}\n${hotSrc}`, 0);
    }
    assert.equal(mod._templateCache.size, mod.MAX_TEMPLATE_CACHE_ENTRIES);
    assert.equal(mod._templateCache.has(hotSrc), true);
  });

  it("delegates capability checks and isolates F16 compiled modules per GPUDevice on the same host", () => {
    const devNo = makeFakeDevice([]);
    const devF16Sub = makeFakeDevice(["shader-f16", "subgroups"]);
    assert.equal(hasShaderF16(devNo), false);
    assert.equal(hasWgslSubgroups(devNo), false);
    assert.equal(hasShaderF16(devF16Sub), true);
    assert.equal(hasWgslSubgroups(devF16Sub), true);

    const host = {};
    const devA = makeFakeDevice(["shader-f16"]);
    const devB = makeFakeDevice(["shader-f16"]);
    const mA1 = getOrCreateWave15F16GlobeShaderModule(
      host,
      devA,
      "@fragment fn fsMain() {}",
      "k0",
      "GlobeA",
    );
    const mA2 = getOrCreateWave15F16GlobeShaderModule(
      host,
      devA,
      "@fragment fn fsMain() {}",
      "k0",
      "GlobeA",
    );
    const mB = getOrCreateWave15F16GlobeShaderModule(
      host,
      devB,
      "@fragment fn fsMain() {}",
      "k0",
      "GlobeB",
    );
    assert.equal(mA1, mA2);
    assert.notEqual(mA1, mB);
  });
});

describe("Horizon 3 / Batch G — Pillar 3 Display-Tail Fusion, Bypass Plan, FrameGraph Hook & ADR", () => {
  it("fuses terminal FXAA / ColorGrading directly into destView without trailing copy pass", () => {
    const destView = { id: "dest" };
    const startView = { id: "start" };
    const pingView = { id: "ping" };
    const pongView = { id: "pong" };

    function runTail({ identityColorMode, withTonemap, withFrameGraph }) {
      const stageCalls = [];
      const copyCalls = [];
      const host = {
        _device: null,
        _fuseDisplayTail: true,
        _frameGraph: withFrameGraph
          ? new WebGPUPostProcessFrameGraph()
          : undefined,
        _intermediateFormat: "bgra8unorm",
        _canvasFormat: "bgra8unorm",
        _identityColorMode: identityColorMode,
        _sampler: null,
        _tonemapStage: withTonemap
          ? { name: "Tonemap", enabled: true, pipeline: { id: "pT" } }
          : null,
        _colorGradingStage: null,
        _fxaaStage: { name: "FXAA", enabled: true, pipeline: { id: "pF" } },
        _userStages: [],
        _libraryStages: [],
        _customStages: [],
        _pingView: pingView,
        _pongView: pongView,
        _executeSinglePassStage(...args) {
          const [, stage, src, dst] = args;
          stageCalls.push({ name: stage.name, src, dst });
        },
        _executeCopyStage(...args) {
          const [, src, dst] = args;
          copyCalls.push({ src, dst });
        },
      };
      executeUnfusedDisplayTail(
        host,
        {},
        startView,
        destView,
        null,
        startView,
        null,
        undefined,
        640,
        360,
        "bgra8unorm",
        "bgra8unorm",
      );
      return { stageCalls, copyCalls };
    }

    const fused = runTail({
      identityColorMode: 0,
      withTonemap: true,
      withFrameGraph: true,
    });
    assert.equal(fused.copyCalls.length, 0);
    assert.equal(fused.stageCalls.length, 2);
    assert.equal(fused.stageCalls[0].name, "Tonemap");
    assert.equal(fused.stageCalls[1].name, "FXAA");
    assert.equal(fused.stageCalls[1].dst, destView);

    const unfused = runTail({
      identityColorMode: 1,
      withTonemap: true,
      withFrameGraph: true,
    });
    assert.equal(unfused.copyCalls.length, 1);
    assert.equal(unfused.copyCalls[0].dst, destView);

    const graphless = runTail({
      identityColorMode: 0,
      withTonemap: true,
      withFrameGraph: false,
    });
    assert.equal(graphless.copyCalls.length, 1);
    assert.equal(graphless.copyCalls[0].dst, destView);
  });

  it("plans zero-ping bypass for single fullscreen stage and registers linear-HDR FrameGraph passes", () => {
    const singleBypass = resolveEnvironmentalPresentationPlan({
      fullscreenStageCount: 1,
      hasInPlaceWeather: false,
      fogFollows: false,
    });
    assert.deepEqual(singleBypass, {
      mode: "bypass-final-blit",
      needsPingTexture: false,
      needsFinalBlit: false,
    });

    const multiStage = resolveEnvironmentalPresentationPlan({
      fullscreenStageCount: 2,
      hasInPlaceWeather: false,
      fogFollows: false,
    });
    assert.deepEqual(multiStage, {
      mode: "ping-pong-then-blit",
      needsPingTexture: true,
      needsFinalBlit: true,
    });

    const fg = new WebGPUPostProcessFrameGraph();
    registerLinearHdrOpticalPass(fg, "AtmoScattering", [
      "scene_color",
      "depth",
    ]);
    assert.equal(fg.auxiliaryNodes.length, 1);
    assert.deepEqual(fg.auxiliaryNodes[0].writes, [
      LINEAR_HDR_PRE_TONEMAP_ANCHOR,
    ]);
  });

  it("records the Push-vs-Pull Regional Cloud ADR decision", () => {
    // The decision is read from the invariants it fixes in the tree, not
    // from a note outside it: regional clouds are pushed through
    // WeatherRegionalResidency into fixed bindings (@binding(29) the weather
    // array, @binding(20) the condensate volume) that exist only under the
    // ShaderDefineExt bits 16..18, the quarter-resolution pull prototype is
    // gone, and further growth goes to ShaderDefineExt2.
    const regionalBits = [
      ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE,
      ShaderDefineExt.CLOUD_REGIONAL_CONDENSATE,
      ShaderDefineExt.CLOUD_REGIONAL_FORMATION_GUIDE,
    ];
    assert.deepEqual(regionalBits, [1 << 16, 1 << 17, 1 << 18]);
    const regionalMask = regionalBits.reduce((mask, bit) => mask | bit, 0);

    const transition = fs.readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Environment/CloudWeatherTransition.wgsl",
      ),
      "utf8",
    );
    const weatherArray =
      /@group\(0\) @binding\(29\) var regionalWeatherArrayTex: texture_2d_array<f32>;/;
    const condensate =
      /@group\(0\) @binding\(20\) var regionalCondensateTex: texture_3d<f32>;/;
    const off = preprocess(transition, 0, 0, 0, 0);
    const on = preprocess(transition, 0, 0, regionalMask >>> 0, 0);
    assert.equal(weatherArray.test(off), false, "weather array bound off");
    assert.equal(condensate.test(off), false, "condensate bound off");
    assert.equal(weatherArray.test(on), true, "weather array not bound on");
    assert.equal(condensate.test(on), true, "condensate not bound on");

    const resources = fs.readFileSync(
      path.join(webgpuDir, "WebGPUCloudRegionalResources.ts"),
      "utf8",
    );
    assert.equal(
      resources.includes(
        'from "../../Scene/Weather/WeatherRegionalResidency.js"',
      ),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(webgpuDir, "WebGPUCloudRegionalVolume.ts")),
      false,
    );
    assert.equal(typeof ShaderDefineExt2.EXT2_WORD_PROBE, "number");
  });
});
