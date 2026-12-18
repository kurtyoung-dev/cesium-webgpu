// WebGPUWave9DecompAndFrameGraphSpec.mjs — Wave 9A (<1,000L decomposition & re-export parity),
// Wave 9B-1 (WebGPUPostProcessFrameGraph compiler, dead-pass culling, 5-axis transient pooling),
// and Wave 9B-2 (latent warmup queue, compute warm() non-overwrite & latency telemetry) + 5 mutants.
// @purpose Pins Wave 9A hotspot decomposition (<1,000 lines + re-export surface), Wave 9B-1 declarative post-process frame graph (AutoExposure dead-pass culling, 5-axis transient pooling, Bloom/GodRay half-res sharing, self-skip hazard guard), and Wave 9B-2 bounded latent pipeline warmup + latency telemetry, backed by five runtime esbuild inertness mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, transformSync } from "esbuild";
import {
  mkLaneTmp,
  removeLaneTmp,
} from "../../../../../Tools/lib/lane-tmp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const engineSourcePrefix = pathToFileURL(engineSourceDir + path.sep).href;
const canonicalCesiumWasmGlueUrl = pathToFileURL(
  path.join(repoRoot, "packages/wasm/pkg/cesium_wasm.js"),
).href;
const mutantScratchDir = mkLaneTmp("wave9-mutants-", {
  laneName: process.env.CESIUM_LANE ?? "eldacar",
});
const mutantScratchPrefix = pathToFileURL(mutantScratchDir + path.sep).href;
let mutantSeq = 0;

globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
  TRANSIENT_ATTACHMENT: 32,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith("ThirdParty/Workers/cesium_wasm.js") ||
      specifier.endsWith("ThirdParty\\Workers\\cesium_wasm.js")
    ) {
      return { url: canonicalCesiumWasmGlueUrl, shortCircuit: true };
    }
    const effectiveContext =
      context.parentURL?.startsWith(mutantScratchPrefix) &&
      !specifier.startsWith(".") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("node:")
        ? { ...context, parentURL: import.meta.url }
        : context;
    try {
      return nextResolve(specifier, effectiveContext);
    } catch (err) {
      if (
        err?.code === "ERR_MODULE_NOT_FOUND" &&
        specifier.endsWith(".js") &&
        context.parentURL?.startsWith("file:")
      ) {
        const tsCandidate = new URL(
          `${specifier.slice(0, -3)}.ts`,
          context.parentURL,
        );
        if (existsSync(fileURLToPath(tsCandidate))) {
          return { url: tsCandidate.href, shortCircuit: true };
        }
        if (specifier.includes("/Shaders/")) {
          return {
            url: `data:text/javascript,export default "fn vertexMain() -> @builtin(position) vec4f { return vec4f(0.0); } fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }";`,
            shortCircuit: true,
          };
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".ts")) {
      const tsSource = readFileSync(fileURLToPath(url), "utf8");
      const { code } = transformSync(tsSource, {
        loader: "ts",
        format: "esm",
        target: "es2022",
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    if (url.startsWith(engineSourcePrefix) && url.endsWith(".js")) {
      return nextLoad(url, { ...context, format: "module" });
    }
    return nextLoad(url, context);
  },
});

after(() => {
  removeLaneTmp(mutantScratchDir);
});

async function importEngineModule(relFromEngineSource) {
  return import(
    pathToFileURL(path.join(engineSourceDir, relFromEngineSource)).href
  );
}

async function importEngineMutant(relFromEngineSource, mutateFn) {
  const absTarget = path.join(engineSourceDir, relFromEngineSource);
  const original = readFileSync(absTarget, "utf8");
  const mutated = mutateFn(original);
  assert.notEqual(
    mutated,
    original,
    `Mutant on ${relFromEngineSource} produced identical source`,
  );
  const outFile = path.join(
    mutantScratchDir,
    `mutant-${++mutantSeq}-${path.basename(relFromEngineSource)}.mjs`,
  );
  await build({
    stdin: {
      contents: mutated,
      resolveDir: path.dirname(absTarget),
      sourcefile: absTarget,
      loader: absTarget.endsWith(".ts") ? "ts" : "js",
    },
    bundle: true,
    packages: "external",
    format: "esm",
    platform: "neutral",
    target: "es2022",
    outfile: outFile,
    plugins: [
      {
        name: "resolve-ts-and-shaders",
        setup(b) {
          b.onResolve({ filter: /cesium_wasm\.js$/ }, () => ({
            path: canonicalCesiumWasmGlueUrl,
            external: true,
          }));
          b.onResolve({ filter: /\/Shaders\/.*\.js$/ }, () => ({
            path: "shader-stub",
            namespace: "shader-stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "shader-stub" }, () => ({
            contents: `export default "";`,
            loader: "js",
          }));
          b.onResolve({ filter: /^\..*\.js$/ }, (args) => {
            const tsPath = path.resolve(
              args.resolveDir,
              `${args.path.slice(0, -3)}.ts`,
            );
            if (existsSync(tsPath)) {
              return { path: tsPath };
            }
            return null;
          });
        },
      },
    ],
  });
  return import(pathToFileURL(outFile).href);
}

function createRecordingDevice() {
  let nextId = 1;
  const createdTextures = [];
  const renderPasses = [];
  const computePasses = [];
  const copiedBuffers = [];
  function makeTexture(desc = {}) {
    const tex = {
      id: `tex-${nextId++}`,
      label: desc.label ?? "unnamed-tex",
      size: desc.size,
      format: desc.format,
      usage: desc.usage,
      sampleCount: desc.sampleCount ?? 1,
      destroyed: false,
      createView: (vd) => ({
        id: `view-${nextId++}`,
        label: vd?.label ?? `${tex.label}-view`,
        texture: tex,
      }),
      destroy() {
        tex.destroyed = true;
      },
    };
    createdTextures.push(tex);
    return tex;
  }
  const makePipe =
    (prefix) =>
    (d = {}) => ({
      id: `${prefix}-${nextId++}`,
      label: d.label ?? "",
      getBindGroupLayout: () => ({ id: `auto-bgl-${nextId++}` }),
    });
  const device = {
    features: new Set(),
    limits: {},
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: () => Promise.resolve(null),
    addEventListener() {},
    createTexture: makeTexture,
    createSampler: (d = {}) => ({
      id: `sampler-${nextId++}`,
      label: d.label ?? "",
    }),
    createBuffer: (d = {}) => ({
      id: `buf-${nextId++}`,
      label: d.label ?? "",
      size: d.size ?? 64,
      destroy() {},
      mapAsync: () => Promise.resolve(),
      getMappedRange: () => new Float32Array(16).buffer,
      unmap() {},
    }),
    createShaderModule: (d = {}) => ({
      id: `sm-${nextId++}`,
      label: d.label ?? "",
    }),
    createBindGroupLayout: (d = {}) => ({
      id: `bgl-${nextId++}`,
      label: d.label ?? "",
    }),
    createPipelineLayout: (d = {}) => ({
      id: `pl-${nextId++}`,
      label: d.label ?? "",
    }),
    createBindGroup: (d = {}) => ({
      id: `bg-${nextId++}`,
      label: d.label ?? "",
      entries: d.entries ?? [],
    }),
    createRenderPipeline: makePipe("rp"),
    createRenderPipelineAsync: (d = {}) =>
      Promise.resolve(device.createRenderPipeline(d)),
    createComputePipeline: makePipe("cp"),
    createComputePipelineAsync: (d = {}) =>
      Promise.resolve(device.createComputePipeline(d)),
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  };
  function createEncoder() {
    return {
      beginRenderPass(desc) {
        const binds = [];
        renderPasses.push({
          label: desc?.label ?? "",
          targetView: desc?.colorAttachments?.[0]?.view ?? null,
          binds,
        });
        return {
          setPipeline() {},
          setBindGroup: (group, bg) => binds.push({ group, bg }),
          draw() {},
          end() {},
        };
      },
      beginComputePass(desc) {
        computePasses.push({ label: desc?.label ?? "" });
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          end() {},
        };
      },
      copyBufferToBuffer: (src, srcOff, dst, dstOff, size) =>
        copiedBuffers.push({ src, srcOff, dst, dstOff, size }),
      copyTextureToTexture() {},
    };
  }
  return {
    device,
    createdTextures,
    renderPasses,
    computePasses,
    copiedBuffers,
    createEncoder,
    makeTexture,
  };
}

const WAVE9_BOUNDED_FILES = [
  "Renderer/WebGPU/WebGPURenderPipelineCache.ts",
  "Renderer/WebGPU/WebGPURenderPipelineTypes.ts",
  "Renderer/WebGPU/WebGPURenderPipelineDescriptorBuilder.ts",
  "Renderer/WebGPU/WebGPURenderPipelineAsyncWarmup.ts",
  "Renderer/WebGPU/WebGPUComputePipelineCache.ts",
  "Renderer/WebGPU/Stubs/WebGLStubTexture.ts",
  "Renderer/WebGPU/Stubs/WebGLStubTextureUploadHelpers.ts",
  "Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts",
  "Renderer/WebGPU/WebGPUGlobeDerivedPassPipelines.ts",
  "Renderer/WebGPU/WebGPUGlobeSurfacePipelineDescriptor.ts",
  "Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
  "Renderer/WebGPU/WebGPUGlobeFrameEffectsBindGroups.ts",
  "Renderer/WebGPU/WebGPUGlobeWaterAndMaterialBindGroups.ts",
  "Renderer/WebGPU/WebGPUGlobeTilePassBatcher.ts",
  "Renderer/WebGPU/WebGPUGlobeCaptureAndWireframeCommands.ts",
  "Renderer/WebGPU/WebGPUModelMaterialAndLightPack.ts",
  "Renderer/WebGPU/WebGPUModelLightUniformPack.ts",
  "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
  "Renderer/WebGPU/WebGPUModelMaterialBGLAndSamplers.ts",
  "Renderer/WebGPU/WebGPUModelVertexAndColorBuilders.ts",
  "Renderer/WebGPU/WebGPUModelDerivedPipelineBuilders.ts",
  "Renderer/WebGPU/WebGPUModelShaderComposition.ts",
  "Renderer/WebGPU/WebGPUModelVariantStateAndGetters.ts",
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "Renderer/WebGPU/WebGPUCloudCacheTypes.ts",
  "Renderer/WebGPU/WebGPUCloudDestroyLifecycle.ts",
  "Renderer/WebGPU/WebGPUCloudBindGroupFactory.ts",
  "Renderer/WebGPU/WebGPUCloudRegionalAndWeatherTextures.ts",
  "Renderer/WebGPU/WebGPUCloudTemporalAndAttachments.ts",
  "Renderer/WebGPU/WebGPUCloudFrameUniformPacker.ts",
  "Renderer/WebGPU/WebGPUCloudShadowDispatch.ts",
  "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
  "Renderer/WebGPU/WebGPUPostProcessFrameGraph.ts",
  "Renderer/WebGPU/WebGPUPostProcessFrameChain.ts",
  "Renderer/WebGPU/WebGPUPostProcessPipeline.ts",
  "Renderer/WebGPU/WebGPUPostProcessFrameEntry.ts",
  "Scene/CesiumDebugSubsystems.js",
  "Scene/CesiumDebugVramLedger.js",
  "Scene/CesiumDebug.js",
];

describe("Wave 9A: <1,000-line hotspot decomposition & re-export parity", () => {
  it("keeps every Wave 9 decomposed host and companion file strictly under 1,000 lines", () => {
    for (const relPath of WAVE9_BOUNDED_FILES) {
      const abs = path.join(engineSourceDir, relPath);
      const lineCount = readFileSync(abs, "utf8").split(/\r?\n/).length;
      assert.ok(
        lineCount < 1000,
        `${relPath} has ${lineCount} lines (must be < 1000)`,
      );
    }
    const specLineCount = readFileSync(
      fileURLToPath(import.meta.url),
      "utf8",
    ).split(/\r?\n/).length;
    assert.ok(specLineCount < 1000, `Spec file has ${specLineCount} lines`);
  });

  it("preserves public exports and prototype methods across all 6 decomposed host modules", async () => {
    const [
      renderCacheMod,
      stubTexMod,
      globePipesMod,
      globeRendererMod,
      modelCacheMod,
      cloudMod,
    ] = await Promise.all([
      importEngineModule("Renderer/WebGPU/WebGPURenderPipelineCache.ts"),
      importEngineModule("Renderer/WebGPU/Stubs/WebGLStubTexture.ts"),
      importEngineModule("Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts"),
      importEngineModule("Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts"),
      importEngineModule("Renderer/WebGPU/WebGPUModelPipelineCache.ts"),
      importEngineModule("Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts"),
    ]);
    assert.equal(typeof renderCacheMod.WebGPURenderPipelineCache, "function");
    assert.equal(typeof renderCacheMod.webgpuObjectIdentity, "function");
    assert.equal(typeof stubTexMod.WebGLStubTextureRegistry, "function");
    assert.equal(typeof stubTexMod.createTextureStubs, "function");
    assert.equal(typeof stubTexMod.getWebGPUTextureForDevice, "function");
    assert.equal(typeof globePipesMod.selectPipeline, "function");
    assert.equal(
      typeof globePipesMod.selectDepthOnlyBackFacePipeline,
      "function",
    );
    assert.equal(
      typeof globePipesMod.resolveCapturePipelineEntrySync,
      "function",
    );
    assert.equal(
      typeof globeRendererMod.WebGPUGlobeSurfaceRenderer,
      "function",
    );
    assert.equal(typeof globeRendererMod.DebugFragmentMode, "object");

    const modelProto = modelCacheMod.default.prototype;
    for (const method of [
      "getDepthWritePipeline",
      "getVelocityPipeline",
      "getClassificationPipeline",
      "getCapturePipeline",
      "getSilhouetteModelPipeline",
      "maybeUpdateForSceneFormat",
      "destroy",
    ]) {
      assert.equal(typeof modelProto[method], "function", method);
    }
    assert.equal(typeof cloudMod.executeProceduralClouds, "function");
    assert.equal(typeof cloudMod.prepareCloudFrameAndEncodeMask, "function");
    assert.equal(typeof cloudMod.isPreparedCloudFrame, "function");
    assert.equal(typeof cloudMod.publishCloudIblCoverage, "function");
    assert.equal(typeof cloudMod.destroyProceduralCloudResources, "function");
  });
});

describe("Wave 9B-1: WebGPUPostProcessFrameGraph dead-pass culling, 5-axis pooling & hazard guards", () => {
  it("culls AutoExposure via reverse-reachability when Tonemap is disabled and keeps it when Tonemap is enabled", async () => {
    const { WebGPUPostProcessPipeline } = await importEngineModule(
      "Renderer/WebGPU/WebGPUPostProcessPipeline.ts",
    );
    const env = createRecordingDevice();
    const pipeline = new WebGPUPostProcessPipeline();
    pipeline.initialize(env.device, 640, 360, "bgra8unorm", true);
    pipeline.addTonemapping(env.device, "bgra8unorm");
    pipeline.addBloom(env.device, "bgra8unorm");
    pipeline.addAutoExposure(env.device);
    pipeline.autoExposureEnabled = true;

    const sceneTex = env.makeTexture({ label: "SceneColor" });
    const sourceView = sceneTex.createView({ label: "scene-source-view" });
    const destView = env
      .makeTexture({ label: "CanvasSwap" })
      .createView({ label: "canvas-dest-view" });
    const depthView = env
      .makeTexture({ label: "SceneDepth" })
      .createView({ label: "depth-view" });
    const runFrame = () =>
      pipeline.execute(
        env.createEncoder(),
        sourceView,
        destView,
        depthView,
        sceneTex,
      );

    // 1. Tonemap enabled -> AutoExposure is live.
    runFrame();
    assert.equal(env.computePasses.length, 2);
    assert.equal(pipeline.getFrameGraphStats().lastCulledPasses, 0);

    // 2. Disable Tonemap (Bloom still enabled) -> AutoExposure is culled!
    env.computePasses.length = 0;
    env.renderPasses.length = 0;
    pipeline.setStageEnabled("Tonemap", false);
    runFrame();
    assert.equal(env.computePasses.length, 0);
    assert.equal(pipeline.getFrameGraphStats().lastCulledPasses, 1);
    assert.ok(
      env.renderPasses.some((p) => p.label === "PostProcess-IdentityBlit"),
    );

    // 3. Disable Bloom too (only AutoExposure enabled, Tonemap disabled) -> still culled!
    env.computePasses.length = 0;
    env.renderPasses.length = 0;
    pipeline.setStageEnabled("Bloom", false);
    runFrame();
    assert.equal(env.computePasses.length, 0);
    assert.equal(pipeline.getFrameGraphStats().lastCulledPasses, 1);
    assert.equal(env.renderPasses.length, 1);
    assert.equal(env.renderPasses[0].label, "PostProcess-IdentityBlit");
  });

  it("culls orphaned auxiliary nodes while executing non-cullable auxiliary nodes", async () => {
    const { WebGPUPostProcessPipeline } = await importEngineModule(
      "Renderer/WebGPU/WebGPUPostProcessPipeline.ts",
    );
    const env = createRecordingDevice();
    const pipeline = new WebGPUPostProcessPipeline();
    pipeline.initialize(env.device, 320, 180, "bgra8unorm", false);
    let orphanRan = false;
    let liveAuxRan = false;
    pipeline._frameGraph.registerAuxiliaryNode({
      id: "OrphanDebugPass",
      reads: ["scene_color"],
      writes: ["unused_debug_target"],
      execute: () => {
        orphanRan = true;
      },
    });
    pipeline._frameGraph.registerAuxiliaryNode({
      id: "LiveDiagnosticSink",
      reads: ["scene_color"],
      writes: ["telemetry_sink"],
      nonCullable: true,
      execute: () => {
        liveAuxRan = true;
      },
    });
    const src = env.makeTexture({ label: "Src" }).createView();
    const dst = env.makeTexture({ label: "Dst" }).createView();
    pipeline.execute(env.createEncoder(), src, dst, null);
    assert.equal(orphanRan, false);
    assert.equal(liveAuxRan, true);
    assert.equal(pipeline.getFrameGraphStats().lastCulledPasses, 1);
  });

  it("aliases full-res and half-res transient targets deterministically across Bloom, GodRay, DoF, HeatShimmer, ColdOptics, Tonemap, ColorGrading & FXAA while protecting TAA history and imported views", async () => {
    const { WebGPUPostProcessPipeline } = await importEngineModule(
      "Renderer/WebGPU/WebGPUPostProcessPipeline.ts",
    );
    const { sanitizeTransientUsage } = await importEngineModule(
      "Renderer/WebGPU/WebGPUPostProcessFrameGraph.ts",
    );

    // Format capability guard: bgra8unorm strips STORAGE_BINDING; rgba16float preserves it.
    const texUsage = globalThis.GPUTextureUsage;
    const combinedUsage =
      texUsage.RENDER_ATTACHMENT |
      texUsage.TEXTURE_BINDING |
      texUsage.STORAGE_BINDING;
    assert.equal(
      sanitizeTransientUsage("bgra8unorm", combinedUsage) &
        texUsage.STORAGE_BINDING,
      0,
    );
    assert.notEqual(
      sanitizeTransientUsage("rgba16float", combinedUsage) &
        texUsage.STORAGE_BINDING,
      0,
    );

    const env = createRecordingDevice();
    const pipeline = new WebGPUPostProcessPipeline();
    pipeline.initialize(env.device, 800, 600, "bgra8unorm", true);
    pipeline.addBloom(env.device, "rgba16float");
    pipeline.addGodRay(env.device, "rgba16float");
    pipeline.addDepthOfField(env.device, "rgba16float");
    pipeline.addHeatShimmer(env.device, "rgba16float", { intensity: 0.5 });
    pipeline.addColdOptics(env.device, "rgba16float", { intensity: 0.6 });
    pipeline.addTAA(env.device, "rgba16float");
    pipeline.setStageEnabled("TAA", true);
    pipeline.addTonemapping(env.device, "bgra8unorm");
    pipeline.addColorGrading(env.device, "bgra8unorm");
    pipeline.addFXAA(env.device, "bgra8unorm");
    await new Promise((r) => setImmediate(r));

    const srcView = env
      .makeTexture({
        label: "ImportedScene",
        size: { width: 800, height: 600 },
      })
      .createView();
    const dstView = env
      .makeTexture({ label: "ImportedDest", size: { width: 800, height: 600 } })
      .createView();
    const depthView = env
      .makeTexture({
        label: "ImportedDepth",
        size: { width: 800, height: 600 },
      })
      .createView();

    // Frame 1 seeds TAA history; frames 2 and 3 run full steady-state accumulation.
    pipeline.execute(env.createEncoder(), srcView, dstView, depthView);
    env.renderPasses.length = 0;
    pipeline.execute(env.createEncoder(), srcView, dstView, depthView);
    const frame2Targets = env.renderPasses.map((p) => p.targetView);

    env.renderPasses.length = 0;
    pipeline.execute(env.createEncoder(), srcView, dstView, depthView);
    const frame3Targets = env.renderPasses.map((p) => p.targetView);

    // Deterministic target assignment on steady-state frames (alternating TAA history excluded).
    assert.equal(frame2Targets.length, frame3Targets.length);
    const nonTaaIndices = env.renderPasses
      .map((p, idx) => (p.label === "TAA_Pass" ? -1 : idx))
      .filter((idx) => idx >= 0);
    for (const idx of nonTaaIndices) {
      assert.equal(
        frame2Targets[idx],
        frame3Targets[idx],
        `Pass ${idx} (${env.renderPasses[idx].label}) must reuse identical GPUTextureView across steady-state frames`,
      );
    }

    // Pool allocation check: only 2 full-res transient pool slots (PostProcess-Ping & PostProcess-Pong)
    // and 1 shared half-res scratch texture (`PostProcess-HalfRes-400x300-0`)!
    const stats = pipeline.getFrameGraphStats();
    assert.equal(
      stats.poolAllocatedTextures,
      3,
      "Expected 2 full-res ping/pong slots + 1 shared half-res scratch texture",
    );
    assert.ok(
      stats.aliasedSavedTextures >= 6,
      `Expected >= 6 saved transient textures via aliasing, got ${stats.aliasedSavedTextures}`,
    );
    assert.equal(pipeline._frameGraph.isPooledView(srcView), false);
    assert.equal(pipeline._frameGraph.isPooledView(dstView), false);

    // TAA's output view is persistent history, never in the transient pool.
    const taaPass = env.renderPasses.find((p) => p.label === "TAA_Pass");
    assert.ok(taaPass, "TAA_Pass must execute");
    assert.equal(
      pipeline._frameGraph.isPooledView(taaPass.targetView),
      false,
      "TAA history view must never enter the transient pool",
    );
  });

  it("never returns a forbidden input view when an upstream stage self-skips (self-skip hazard guard)", async () => {
    const { WebGPUPostProcessFrameGraph } = await importEngineModule(
      "Renderer/WebGPU/WebGPUPostProcessFrameGraph.ts",
    );
    const env = createRecordingDevice();
    const fg = new WebGPUPostProcessFrameGraph();
    const seeded = fg.seedPrimaryPingPong(env.device, 256, 256, "rgba16float");

    fg.beginFrame();
    // Simulate currentView === seeded.pingView while seeded.pingView was not marked inUse.
    const nextSlot = fg.acquireFullResTarget(
      env.device,
      256,
      256,
      "rgba16float",
      [seeded.pingView],
    );
    assert.notEqual(
      nextSlot.view,
      seeded.pingView,
      "FrameGraph must never alias a view listed in forbidViews",
    );
    assert.equal(nextSlot.view, seeded.pongView);
    assert.equal(fg.getStats().selfSkipHazardGuards, 1);
    fg.endFrame();
  });

  it("rejects three runtime `if (false && ...)` inertness mutants in WebGPUPostProcessFrameGraph", async () => {
    const env = createRecordingDevice();

    // Mutant FG-1: make dead-pass culling unreachable (`if (false && isCulled)`).
    const mutantCull = await importEngineMutant(
      "Renderer/WebGPU/WebGPUPostProcessFrameGraph.ts",
      (src) => src.replace("if (isCulled) {", "if (false && isCulled) {"),
    );
    const planMut = mutantCull.compileFrameGraphNodes(
      "mut",
      [
        {
          id: "AutoExposure",
          reads: ["scene_color"],
          writes: ["tonemap_exposure_ubo"],
        },
        {
          id: "PostProcess-IdentityBlit",
          reads: ["scene_color"],
          writes: ["canvas_present"],
          nonCullable: true,
        },
      ],
      new Map(),
    );
    assert.equal(
      planMut.culledNodeIds.length,
      0,
      "FG-1 inertness mutant must fail to cull unreachable AutoExposure",
    );

    // Mutant FG-2: make 5-axis pool reuse unreachable (`if (false && !forbidden)`).
    const mutantPool = await importEngineMutant(
      "Renderer/WebGPU/WebGPUPostProcessFrameGraph.ts",
      (src) => src.replace("if (!forbidden) {", "if (false && !forbidden) {"),
    );
    const fgNoReuse = new mutantPool.WebGPUPostProcessFrameGraph();
    fgNoReuse.seedPrimaryPingPong(env.device, 128, 128, "rgba16float");
    fgNoReuse.beginFrame();
    fgNoReuse.acquireFullResTarget(env.device, 128, 128, "rgba16float", []);
    fgNoReuse.endFrame();
    assert.ok(
      fgNoReuse.getStats().poolAllocatedTextures > 2,
      "FG-2 inertness mutant must allocate extra textures instead of reusing seeded slots",
    );

    // Mutant FG-3: make self-skip hazard guard unreachable (`if (false && forbidViews[f] === candidate.view)`).
    const mutantHazard = await importEngineMutant(
      "Renderer/WebGPU/WebGPUPostProcessFrameGraph.ts",
      (src) =>
        src.replace(
          "if (forbidViews[f] === candidate.view) {",
          "if (false && forbidViews[f] === candidate.view) {",
        ),
    );
    const fgNoGuard = new mutantHazard.WebGPUPostProcessFrameGraph();
    const seeded = fgNoGuard.seedPrimaryPingPong(
      env.device,
      128,
      128,
      "rgba16float",
    );
    fgNoGuard.beginFrame();
    const hazardous = fgNoGuard.acquireFullResTarget(
      env.device,
      128,
      128,
      "rgba16float",
      [seeded.pingView],
    );
    assert.equal(hazardous.view, seeded.pingView);
  });
});

describe("Wave 9B-2: WebGPUPipelineLatentWarmupQueue, compute warm() non-overwrite & latency telemetry", () => {
  it("caps latent warmup concurrency at maxConcurrent=2, orders by ascending priority, and drains on microtasks with zero frame ticks", async () => {
    const { WebGPUPipelineLatentWarmupQueue } = await importEngineModule(
      "Renderer/WebGPU/WebGPURenderPipelineAsyncWarmup.ts",
    );
    const env = createRecordingDevice();
    const queue = new WebGPUPipelineLatentWarmupQueue(2);
    const startOrder = [];
    const resolvers = new Map();
    let maxObservedInFlight = 0;
    const makeTask = (key, priority) => ({
      key,
      priority,
      device: env.device,
      isAlreadyWarm: () => false,
      executeWarm: () => {
        startOrder.push(key);
        maxObservedInFlight = Math.max(
          maxObservedInFlight,
          queue.getStats().inFlight,
        );
        return new Promise((resolve) => {
          resolvers.set(key, resolve);
        });
      },
    });

    // First two tasks immediately occupy both in-flight slots; remaining 4 queue by priority!
    const p1 = queue.enqueue(makeTask("initial-a", 20));
    const p2 = queue.enqueue(makeTask("initial-b", 20));
    const pCloud = queue.enqueue(makeTask("cloud-p30", 30));
    const pOcean = queue.enqueue(makeTask("ocean-p20", 20));
    const pGlobe = queue.enqueue(makeTask("globe-p0", 0));
    const pSky = queue.enqueue(makeTask("sky-p10", 10));

    assert.equal(queue.getStats().inFlight, 2);
    assert.equal(queue.getStats().queued, 4);

    // Resolve all tasks purely via microtasks — zero Scene/Context frame calls!
    const flushQueue = () => new Promise((r) => setImmediate(r));
    resolvers.get("initial-a")(true);
    resolvers.get("initial-b")(true);
    await flushQueue();
    resolvers.get("globe-p0")(true);
    resolvers.get("sky-p10")(true);
    await flushQueue();
    resolvers.get("ocean-p20")(true);
    resolvers.get("cloud-p30")(true);
    const outcomes = await Promise.all([p1, p2, pGlobe, pSky, pOcean, pCloud]);

    assert.deepEqual(outcomes, [true, true, true, true, true, true]);
    assert.ok(
      maxObservedInFlight <= 2,
      `Expected maxObservedInFlight <= 2, got ${maxObservedInFlight}`,
    );
    assert.deepEqual(startOrder.slice(2), [
      "globe-p0",
      "sky-p10",
      "ocean-p20",
      "cloud-p30",
    ]);
    assert.equal(queue.getStats().completed, 6);
  });

  it("prevents zombie cache population after clear()/destroy() and prevents compute warmAsync from overwriting getOrCreateSync", async () => {
    const { WebGPUComputePipelineCache } = await importEngineModule(
      "Renderer/WebGPU/WebGPUComputePipelineCache.ts",
    );
    let pendingResolve = null;
    const asyncPipe = { id: "async-compute-pipeline" };
    const syncPipe = { id: "sync-compute-pipeline" };
    const mockDevice = {
      lost: new Promise(() => {}),
      createComputePipeline: () => syncPipe,
      createComputePipelineAsync: () =>
        new Promise((resolve) => {
          pendingResolve = resolve;
        }),
    };

    const cache = new WebGPUComputePipelineCache(mockDevice, "ctx-wave9");
    const desc = {
      name: "HiZ_Downsample",
      layout: { id: "layout-1" },
      compute: { module: { id: "mod-1" }, entryPoint: "main" },
    };

    // 1. Race: warmAsync starts, then getOrCreateSync wins synchronously before warmAsync settles.
    const warmPromise = cache.warmAsync(desc);
    const materializedSync = cache.getOrCreateSync(desc);
    assert.equal(materializedSync, syncPipe);
    assert.equal(cache.getSyncFallbackCount(), 1);

    pendingResolve(asyncPipe);
    const warmStored = await warmPromise;
    assert.equal(
      warmStored,
      false,
      "warmAsync must report false when getOrCreateSync already populated the key",
    );
    assert.equal(
      cache.getPipelineSync(desc),
      syncPipe,
      "warmAsync must never overwrite the pipeline returned by getOrCreateSync",
    );

    // 2. Generation guard: clear() while warmAsync is in flight drops the stale completion.
    const desc2 = {
      name: "Ocean_FFT",
      layout: { id: "layout-2" },
      compute: { module: { id: "mod-2" }, entryPoint: "main" },
    };
    const staleWarm = cache.warmAsync(desc2);
    cache.clear();
    pendingResolve({ id: "zombie-pipeline" });
    assert.equal(await staleWarm, false);
    assert.equal(
      cache.getCacheSize(),
      0,
      "Cleared cache must remain empty after stale async warmup settles",
    );
  });

  it("tracks bounded-ring p50/p95 compile latency and exposes CesiumDebug.pipelineWarmupStats() & postProcess().frameGraph", async () => {
    const {
      PipelineCompileLatencyTracker,
      WebGPUPipelineLatentWarmupQueue,
      buildPipelineWarmupStatsSnapshot,
    } = await importEngineModule(
      "Renderer/WebGPU/WebGPURenderPipelineAsyncWarmup.ts",
    );
    const { createCesiumDebugSubsystemCommands } = await importEngineModule(
      "Scene/CesiumDebugSubsystems.js",
    );

    const tracker = new PipelineCompileLatencyTracker();
    for (let i = 1; i <= 300; i++) {
      tracker.recordCompileDuration(i);
    }
    tracker.recordSyncFallback();
    const summary = tracker.summarize();
    assert.equal(summary.compileCount, 300);
    assert.equal(summary.syncFallbacks, 1);
    assert.equal(summary.compileMsMax, 300);
    assert.ok(summary.compileMsP95 >= 285 && summary.compileMsP95 <= 300);
    assert.ok(summary.compileMsP50 >= 165 && summary.compileMsP50 <= 180);

    const queue = new WebGPUPipelineLatentWarmupQueue(2);
    const snap = buildPipelineWarmupStatsSnapshot(queue, {
      getLatencySummary: () => summary,
      getCacheSize: () => 14,
      getWrongModuleHits: () => 0,
    });
    assert.equal(snap.backend, "webgpu");
    assert.equal(snap.maxConcurrent, 2);
    assert.equal(snap.syncFallbacks, 1);
    assert.equal(snap.renderCacheSize, 14);

    const webglCmds = createCesiumDebugSubsystemCommands({
      _context: { isWebGPU: false },
    });
    assert.equal(webglCmds.pipelineWarmupStats().backend, "webgl2");

    const webgpuCmds = createCesiumDebugSubsystemCommands({
      _context: {
        isWebGPU: true,
        webgpuPipelineCache: { getWarmupStats: () => snap },
      },
      _alternateSceneRenderer: {
        _postProcess: {
          hasActiveStages: true,
          _width: 800,
          _height: 600,
          getFrameGraphStats: () => ({
            lastLivePasses: 4,
            lastCulledPasses: 1,
            poolAllocatedTextures: 2,
          }),
        },
      },
    });
    assert.equal(webgpuCmds.pipelineWarmupStats().renderCacheSize, 14);
    assert.equal(webgpuCmds.postProcess().frameGraph.lastCulledPasses, 1);
  });

  it("rejects two runtime `if (false && ...)` inertness mutants in WebGPURenderPipelineAsyncWarmup and WebGPUComputePipelineCache", async () => {
    const env = createRecordingDevice();

    // Mutant WU-1: make priority insertion unreachable (`if (false && task.priority < existing.task.priority)`).
    const mutantQueueMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPURenderPipelineAsyncWarmup.ts",
      (src) =>
        src.replace(
          "if (task.priority < existing.task.priority) {",
          "if (false && task.priority < existing.task.priority) {",
        ),
    );
    const qMut = new mutantQueueMod.WebGPUPipelineLatentWarmupQueue(1);
    const ranOrder = [];
    let releaseFirst = null;
    const tFirst = qMut.enqueue({
      key: "first",
      priority: 10,
      device: env.device,
      isAlreadyWarm: () => false,
      executeWarm: () => {
        ranOrder.push("first");
        return new Promise((r) => {
          releaseFirst = r;
        });
      },
    });
    const tLow = qMut.enqueue({
      key: "low-p30",
      priority: 30,
      device: env.device,
      isAlreadyWarm: () => false,
      executeWarm: async () => {
        ranOrder.push("low-p30");
        return true;
      },
    });
    const tHigh = qMut.enqueue({
      key: "high-p0",
      priority: 0,
      device: env.device,
      isAlreadyWarm: () => false,
      executeWarm: async () => {
        ranOrder.push("high-p0");
        return true;
      },
    });
    releaseFirst(true);
    await Promise.all([tFirst, tLow, tHigh]);
    assert.deepEqual(
      ranOrder,
      ["first", "low-p30", "high-p0"],
      "WU-1 inertness mutant must degrade to FIFO instead of priority order",
    );

    // Mutant WU-2: make compute warmAsync non-overwrite guard unreachable (`if (false && this.cache.has(key))`).
    const mutantComputeMod = await importEngineMutant(
      "Renderer/WebGPU/WebGPUComputePipelineCache.ts",
      (src) =>
        src.replace(
          "if (this.cache.has(key)) {",
          "if (false && this.cache.has(key)) {",
        ),
    );
    let resolveAsync = null;
    const syncObj = { id: "sync" };
    const asyncObj = { id: "async-overwriter" };
    const mutCache = new mutantComputeMod.WebGPUComputePipelineCache({
      lost: new Promise(() => {}),
      createComputePipeline: () => syncObj,
      createComputePipelineAsync: () =>
        new Promise((r) => {
          resolveAsync = r;
        }),
    });
    const d = {
      name: "TestCompute",
      layout: { id: "l" },
      compute: { module: { id: "m" }, entryPoint: "main" },
    };
    const wp = mutCache.warmAsync(d);
    mutCache.getOrCreateSync(d);
    resolveAsync(asyncObj);
    await wp;
    assert.equal(
      mutCache.getPipelineSync(d),
      asyncObj,
      "WU-2 inertness mutant must overwrite the synchronous pipeline",
    );
  });
});
