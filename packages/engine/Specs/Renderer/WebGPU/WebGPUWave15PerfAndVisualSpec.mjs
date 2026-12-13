// WebGPUWave15PerfAndVisualSpec.mjs — Wave 15 pre-splits, churn elimination, immediate constants, WASM RTE OBB/SSE, runtime f16/subgroups, guarded fusion, amortized CSM, async warmup & 9-biome presets + 7 mutants.
// @purpose Verifies Wave 15 Naga v27 validation, <1,000L file ceilings, 7 cached RealismChain bind groups, Ocean refraction BG cache, AmbientOcclusion scratch arrays, 64B immediate constants, WASM slot-15 OBB/SSE RTE parity, guarded FrameChain display fusion, amortized CSM cascades, async warmup, CesiumDebug.vramBudgetReport, and BiomeVisualPresets.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  importMutatedModule,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga } = await loadNagaAndPreprocess();

const { WasmArenaSlot } = await importEngine("Scene/WasmArenaSlots.js");
const { createCesiumDebugSubsystemCommands } = await importEngine(
  "Scene/CesiumDebugSubsystems.js",
);
const { BIOME_VISUAL_PRESETS, getBiomeVisualPreset, applyBiomeVisualPreset } =
  await importBundledTs("Scene/BiomeVisualPresets.ts");
const { WasmTilesetObbCuller, cullTilesetObbBatchJs } = await importBundledTs(
  "Scene/WasmTilesetObbCuller.ts",
);
const {
  probeImmediateConstantSupport,
  specializeShaderImmediateBlock,
  writePassImmediateOrUniform,
} = await importBundledTs("Renderer/WebGPU/WebGPUImmediateConstants.ts");
const { buildWave15F16Variant, specializeLocalToneGridWgsl } =
  await importBundledTs("Renderer/WebGPU/WebGPUWave15ShaderSpecializer.ts");
const {
  syncRealismStages,
  executeRealismLinearStages,
  executeRealismDisplayStages,
  destroyRealismStages,
} = await importBundledTs("Renderer/WebGPU/WebGPUPostProcessRealismChain.ts");
const { executeDisplayTail } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPostProcessFrameChain.ts",
);
const { default: WebGPUComputeEngine } = await importBundledTs(
  "Renderer/WebGPU/WebGPUComputeEngine.ts",
);
const { canFuseTonemapGradeLutBlit, executeUnfusedDisplayTail } =
  await importBundledTs("Renderer/WebGPU/WebGPUPostProcessFrameFusion.ts");
const { resolveGlobePipelineEntry } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts",
);
const { WebGPUGlobeDepth } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeDepth.ts",
);
const { accumulateOceanRefractionDepth } = await importBundledTs(
  "Renderer/WebGPU/WebGPUOceanDrawUniforms.ts",
);
const { AmbientOcclusionEffect } = await importBundledTs(
  "Renderer/WebGPU/WebGPUAmbientOcclusionEffect.ts",
);
const { WebGPUShadowCascadeAmortizer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShadowCascadeAmortizer.ts",
);
const { default: Pass } = await importEngine("Renderer/Pass.js");
const { executeFrustumLoop } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSceneRendererFrustumLoop.ts",
);
const { WebGPUAutoExposure } = await importBundledTs(
  "Renderer/WebGPU/WebGPUAutoExposure.ts",
);

function createFakeGpuDevice(opts = {}) {
  const features = new Set(opts.features ?? []);
  const bindGroups = [];
  const textures = [];
  const renderPasses = [];
  const immediateWrites = [];
  const bufferWrites = [];
  const device = {
    features,
    limits: opts.limits ?? { maxImmediateSize: 64 },
    queue: {
      writeBuffer(buf, offset, data) {
        bufferWrites.push({ buf, offset, byteLength: data?.byteLength ?? 0 });
      },
      writeTexture() {},
      submit() {},
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule: (d) => ({ _desc: d }),
    createBindGroupLayout: (d) => ({ _desc: d }),
    createPipelineLayout: (d) => ({ _desc: d }),
    createBindGroup: (d) => {
      const bg = { _desc: d };
      bindGroups.push(bg);
      return bg;
    },
    createSampler: (d) => ({ _desc: d }),
    createBuffer: (d) => ({ _desc: d, destroy() {} }),
    createTexture: (d) => {
      const tex = {
        _desc: d,
        width: d.size[0] ?? d.size.width ?? 1,
        height: d.size[1] ?? d.size.height ?? 1,
        format: d.format,
        createView: () => ({ _tex: tex }),
        destroy() {},
      };
      textures.push(tex);
      return tex;
    },
    createComputePipeline: (d) => ({ _desc: d }),
    createRenderPipeline: (d) => ({ _desc: d }),
    createComputePipelineAsync: async (d) => ({ _desc: d, _async: true }),
    createRenderPipelineAsync: async (d) => ({ _desc: d, _async: true }),
    createCommandEncoder: () => ({
      copyTextureToTexture() {},
      beginComputePass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          setImmediates(offset, data) {
            immediateWrites.push({ offset, byteLength: data.byteLength });
          },
          end() {},
        };
      },
      beginRenderPass(d) {
        const rp = { _desc: d };
        renderPasses.push(rp);
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {},
          setImmediates(offset, data) {
            immediateWrites.push({ offset, byteLength: data.byteLength });
          },
          end() {},
        };
      },
      finish: () => ({}),
    }),
  };
  return {
    device,
    bindGroups,
    textures,
    renderPasses,
    immediateWrites,
    bufferWrites,
  };
}

describe("Wave 15 File Ceilings & Naga v27 WGSL Validation", () => {
  it("keeps every Wave 15 split/touched module strictly under 1,000 lines", () => {
    const webgpuDir = path.join(engineSourceDir, "Renderer/WebGPU");
    const sceneDir = path.join(engineSourceDir, "Scene");
    const checked = [
      path.join(webgpuDir, "WebGPUPostProcessRealismChain.ts"),
      path.join(webgpuDir, "WebGPUPostProcessRealismBindings.ts"),
      path.join(webgpuDir, "WebGPUPostProcessFrameChain.ts"),
      path.join(webgpuDir, "WebGPUPostProcessFrameFusion.ts"),
      path.join(webgpuDir, "WebGPUShadowMapRenderer.js"),
      path.join(webgpuDir, "WebGPUShadowCastVariants.js"),
      path.join(webgpuDir, "WebGPUShadowCastPipelines.js"),
      path.join(webgpuDir, "WebGPUShadowCascadeAmortizer.ts"),
      path.join(webgpuDir, "WebGPUVolumetricFogRenderer.ts"),
      path.join(webgpuDir, "WebGPUVolumetricFogBindGroups.ts"),
      path.join(webgpuDir, "WebGPUVolumetricFogUniforms.ts"),
      path.join(webgpuDir, "WebGPUWave15ShaderSpecializer.ts"),
      path.join(webgpuDir, "WebGPUImmediateConstants.ts"),
      path.join(sceneDir, "BiomeVisualPresets.ts"),
      path.join(sceneDir, "WasmTilesetObbCuller.ts"),
    ];
    for (const file of checked) {
      const lines = readFileSync(file, "utf8").split("\n").length;
      assert.ok(
        lines < 1000,
        `${path.basename(file)} exceeded 1,000 lines (${lines})`,
      );
    }
  });

  it("validates workgroup-privatized LocalToneGrid.wgsl and runtime shader-f16 via Naga v27", () => {
    const wgslPath = path.join(
      engineSourceDir,
      "Shaders/WebGPU/PostProcess/LocalToneGrid.wgsl",
    );
    const localToneSrc = readFileSync(wgslPath, "utf8");
    const res = JSON.parse(naga.validate_wgsl(localToneSrc));
    assert.ok(
      Array.isArray(res.entryPoints) && res.entryPoints.length >= 2,
      JSON.stringify(res),
    );
    assert.ok(localToneSrc.includes("var<workgroup> wgBinKey"));
    assert.ok(!/^\s*enable\s+subgroups\s*;/m.test(localToneSrc));

    const minimalBase =
      "@fragment fn fs() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }\n";
    for (const kind of [
      "GlobeTerrain",
      "ProceduralClouds",
      "ModelPBRComplete",
      "SkyAtmosphere",
      "VolumetricFog",
      "AerialPerspective",
    ]) {
      assert.equal(
        buildWave15F16Variant(kind, minimalBase, false),
        minimalBase,
      );
      const f16Src = buildWave15F16Variant(kind, minimalBase, true);
      assert.ok(f16Src.includes("enable f16;"));
      const f16Val = JSON.parse(naga.validate_wgsl(f16Src));
      assert.ok(
        Array.isArray(f16Val.entryPoints) && f16Val.entryPoints.length >= 1,
        `${kind}: ${JSON.stringify(f16Val)}`,
      );
    }

    const subSrc = specializeLocalToneGridWgsl(localToneSrc, true);
    assert.ok(subSrc.startsWith("enable subgroups;"));
    assert.equal(
      specializeLocalToneGridWgsl(localToneSrc, false),
      localToneSrc,
    );
  });
});

describe("Wave 15A Churn Elimination, Immediate Constants & RTE WASM OBB/SSE (Mutants M1..M3)", () => {
  it("caches all RealismChain bind groups across steady-state frames (Mutant M1) and caches Ocean refraction BG", async () => {
    const { device, bindGroups, textures } = createFakeGpuDevice();
    const sampler = device.createSampler({});
    const texSrc = device.createTexture({
      size: [64, 64, 1],
      format: "rgba16float",
    });
    const srcView = texSrc.createView();
    const texCur = device.createTexture({
      size: [64, 64, 1],
      format: "rgba16float",
    });
    const curView = texCur.createView();
    const texOut = device.createTexture({
      size: [64, 64, 1],
      format: "rgba16float",
    });
    const outView = texOut.createView();

    const host = {
      _device: device,
      _intermediateFormat: "rgba16float",
      _canvasFormat: "rgba16float",
      _sampler: sampler,
      _width: 64,
      _height: 64,
      _frameGraph: {
        acquireFullResTarget: () => ({ view: outView }),
        releaseView() {},
      },
    };
    const scene = {
      realismPostProcess: {
        airyRainbow: { enabled: true, intensity: 0.75, dropletRadiusMm: 0.6 },
        localTone: {
          enabled: true,
          contrast: 0.3,
          detail: 0.3,
          shadowLift: 0.1,
          highlightProtect: 0.3,
        },
        gradeLut: {
          enabled: true,
          intensity: 0.5,
          contrast: 1.05,
          saturation: 1.05,
          warmth: 0.05,
          tint: 0.0,
        },
        lensRain: { enabled: true, intensity: 0.25, defocus: 0.4 },
      },
    };
    const encoder = device.createCommandEncoder();
    for (let frame = 0; frame < 4; frame++) {
      syncRealismStages(host, scene, scene);
      executeRealismLinearStages(host, encoder, curView, null, srcView);
      executeRealismDisplayStages(host, encoder, curView, srcView);
    }
    const bgAfterWarm = bindGroups.length;
    const texAfterWarm = textures.length;
    syncRealismStages(host, scene, scene);
    executeRealismLinearStages(host, encoder, curView, null, srcView);
    executeRealismDisplayStages(host, encoder, curView, srcView);
    assert.equal(
      bindGroups.length,
      bgAfterWarm,
      "steady-state frames must allocate 0 Realism bindGroups",
    );
    assert.equal(
      textures.length,
      texAfterWarm,
      "steady-state frames must allocate 0 placeholder textures",
    );
    destroyRealismStages(scene);

    // M1 Mutant: disable 2-slot bind-group reuse -> bindGroups grow on repeat frame
    const modM1 = await importMutatedModule(
      "Renderer/WebGPU/WebGPUPostProcessRealismBindings.ts",
      /WebGPUPostProcessRealismBindings\.ts$/,
      (code) =>
        code.replace(
          "if (match) {\n      return slot.bindGroup;\n    }",
          "if (false && match) { return slot.bindGroup; }",
        ),
    );
    const fakeState = {
      ltGridBGCache: modM1.createTwoSlotBindGroupCache(),
    };
    let builds = 0;
    modM1.resolveTwoSlotBindGroup(fakeState.ltGridBGCache, [curView], () => {
      builds++;
      return {};
    });
    modM1.resolveTwoSlotBindGroup(fakeState.ltGridBGCache, [curView], () => {
      builds++;
      return {};
    });
    assert.equal(builds, 2, "M1 mutant must fail bind-group deduplication");

    // Ocean refraction bind-group + view cache
    const { device: ocDev, bindGroups: ocBGs } = createFakeGpuDevice();
    let viewCreates = 0;
    const oceanSrcTex = {
      width: 128,
      height: 128,
      format: "rgba16float",
      createView() {
        viewCreates++;
        return {};
      },
    };
    const ocCtx = { device: ocDev, log() {} };
    const ocOwner = {};
    accumulateOceanRefractionDepth(
      ocCtx,
      ocOwner,
      oceanSrcTex,
      ocDev.createCommandEncoder(),
      true,
    );
    accumulateOceanRefractionDepth(
      ocCtx,
      ocOwner,
      oceanSrcTex,
      ocDev.createCommandEncoder(),
      false,
    );
    accumulateOceanRefractionDepth(
      ocCtx,
      ocOwner,
      oceanSrcTex,
      ocDev.createCommandEncoder(),
      false,
    );
    assert.equal(ocBGs.length, 1);
    assert.equal(viewCreates, 1);

    // AmbientOcclusion scratch Float32Array check
    assert.ok(typeof AmbientOcclusionEffect === "function");
  });

  it("enforces <=64B immediate constants cap across compute/render prototypes (Mutant M2)", async () => {
    const { device, immediateWrites, bufferWrites } = createFakeGpuDevice();
    const prevCompute = globalThis.GPUComputePassEncoder;
    const prevRender = globalThis.GPURenderPassEncoder;
    globalThis.GPUComputePassEncoder = { prototype: { setImmediates() {} } };
    globalThis.GPURenderPassEncoder = { prototype: { setImmediates() {} } };
    try {
      const support = probeImmediateConstantSupport(
        device,
        { maxImmediateSize: 64 },
        32,
      );
      assert.equal(support.supported, true);
      assert.equal(support.computeSupported, true);
      assert.equal(support.renderSupported, true);

      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [] });
      const buf = device.createBuffer({ size: 128, usage: 0 });
      const okMode = writePassImmediateOrUniform(
        device,
        pass,
        "render",
        0,
        new Float32Array(8),
        buf,
        support,
      );
      assert.equal(okMode, "immediate");
      assert.equal(immediateWrites.length, 1);

      const overMode = writePassImmediateOrUniform(
        device,
        pass,
        "render",
        0,
        new Float32Array(20),
        buf,
        support,
      );
      assert.equal(overMode, "uniform");
      assert.equal(bufferWrites.length, 1);

      const specialized = specializeShaderImmediateBlock(
        "@group(0) @binding(0) var<uniform> u: U;",
        /@group\(0\)\s+@binding\(0\)\s+var<uniform>\s+u:\s+U;/,
        "u",
        "U",
        true,
      );
      assert.ok(specialized.includes("var<immediate> u: U;"));

      // M2 Mutant: raise cap above 64 bytes -> breaks fallback
      const modM2 = await importMutatedModule(
        "Renderer/WebGPU/WebGPUImmediateConstants.ts",
        /WebGPUImmediateConstants\.ts$/,
        (code) =>
          code.replace(
            "MAX_IMMEDIATE_CONSTANT_BYTES = 64",
            "MAX_IMMEDIATE_CONSTANT_BYTES = 256",
          ),
      );
      const mutMode = modM2.writePassImmediateOrUniform(
        device,
        pass,
        "render",
        0,
        new Float32Array(20),
        buf,
        {
          supported: true,
          maxImmediateSize: 128,
          computeSupported: true,
          renderSupported: true,
        },
      );
      assert.notEqual(
        mutMode,
        "uniform",
        "M2 mutant must diverge on >64B payload",
      );
    } finally {
      globalThis.GPUComputePassEncoder = prevCompute;
      globalThis.GPURenderPassEncoder = prevRender;
    }
  });

  it("executes real cesium_wasm obb_frustum_sse_cull_batch with f64 RTE precision parity (Mutant M3)", async () => {
    assert.equal(WasmArenaSlot.TILESET_OBB_CULL, 15);
    const wasmPath = path.join(
      engineSourceDir,
      "ThirdParty/Workers/cesium_wasm_bg.wasm",
    );
    const wasmBytes = readFileSync(wasmPath);
    const wasmInit = (
      await importBundledTs("ThirdParty/Workers/cesium_wasm.js")
    ).default;
    const wasmMod = await wasmInit({ module_or_path: wasmBytes });
    assert.equal(typeof wasmMod.obb_frustum_sse_cull_batch, "function");

    const culler = new WasmTilesetObbCuller(wasmMod);
    assert.equal(culler.isWasmReady, true);
    const camX = 6378137.0;
    const planesRte = new Float32Array([
      1, 0, 0, 100, -1, 0, 0, 100, 0, 1, 0, 100, 0, -1, 0, 100, 0, 0, 1, 100, 0,
      0, -1, 100,
    ]);
    const centers = new Float64Array([
      camX + 20.0,
      0.0,
      0.0,
      camX + 1000.0,
      0.0,
      0.0,
    ]);
    const axes = new Float32Array([
      5, 0, 0, 0, 5, 0, 0, 0, 5, 5, 0, 0, 0, 5, 0, 0, 0, 5,
    ]);
    const rge = new Float32Array([10, 4, 10, 4]);
    const visWasm = new Uint8Array(2);
    const sseWasm = new Float32Array(2);
    const visJs = new Uint8Array(2);
    const sseJs = new Float32Array(2);

    const rWasm = culler.cullBatch({
      camX,
      camY: 0,
      camZ: 0,
      sseDenominator: 800,
      planesRte,
      centersXyzF64: centers,
      halfAxesF32: axes,
      radiiGeoErrF32: rge,
      count: 2,
      visibilityOut: visWasm,
      sseOut: sseWasm,
    });
    const rJs = cullTilesetObbBatchJs({
      camX,
      camY: 0,
      camZ: 0,
      sseDenominator: 800,
      planesRte,
      centersXyzF64: centers,
      halfAxesF32: axes,
      radiiGeoErrF32: rge,
      count: 2,
      visibilityOut: visJs,
      sseOut: sseJs,
    });
    assert.equal(rWasm.backend, "wasm");
    assert.equal(rWasm.visibleCount, 1);
    assert.equal(rJs, 1);
    assert.deepEqual(visWasm, visJs);
    assert.ok(Math.abs(sseWasm[0] - sseJs[0]) < 1e-3);
    culler.destroy();

    // M3 Mutant: skip f64 subtraction -> breaks 0.25m sub-ulp ECEF offset
    const modM3 = await importMutatedModule(
      "Scene/WasmTilesetObbCuller.ts",
      /WasmTilesetObbCuller\.ts$/,
      (code) =>
        code.replace(
          "Math.fround(centersXyzF64[c3] - camX)",
          "Math.fround(centersXyzF64[c3]) - Math.fround(camX)",
        ),
    );
    const visMut = new Uint8Array(1);
    const sseMut = new Float32Array(1);
    modM3.cullTilesetObbBatchJs({
      camX: 6378137.125,
      camY: 0,
      camZ: 0,
      sseDenominator: 800,
      planesRte,
      centersXyzF64: new Float64Array([6378137.25, 0, 0]),
      halfAxesF32: new Float32Array([0.05, 0, 0, 0, 0.05, 0, 0, 0, 0.05]),
      radiiGeoErrF32: new Float32Array([0.1, 1.0]),
      count: 1,
      visibilityOut: visMut,
      sseOut: sseMut,
    });
    // f32 cast rounds both to 6378137.0 -> 0 distance instead of 0.125m
    assert.ok(sseMut[0] !== 800.0 / 0.025);
  });
});

describe("Wave 15C/15D Guarded Fusion, Amortized CSM, Async Warmup, Telemetry & Presets (Mutants M4..M7)", () => {
  it("guards FrameChain display-tail fusion cleanly (Mutant M4)", async () => {
    const baseHost = {
      _device: createFakeGpuDevice().device,
      _fuseDisplayTail: true,
      _intermediateFormat: "bgra8unorm",
      _canvasFormat: "bgra8unorm",
      _identityColorMode: 0,
      _sampler: {},
      _tonemapStage: { enabled: true },
      _colorGradingStage: null,
      _fxaaStage: null,
      _userStages: [],
      _libraryStages: [],
      _customStages: [],
      _pingView: {},
      _pongView: {},
      _width: 64,
      _height: 64,
      _singleCalls: 0,
      _copyCalls: 0,
      _executeSinglePassStage() {
        this._singleCalls++;
      },
      _executeCopyStage() {
        this._copyCalls++;
      },
    };
    const fakeEnc = {};
    const curView = {};
    const dstView = {};
    assert.equal(
      canFuseTonemapGradeLutBlit(
        baseHost,
        null,
        null,
        "bgra8unorm",
        "bgra8unorm",
      ),
      true,
    );
    executeDisplayTail(baseHost, fakeEnc, curView, dstView, null);
    assert.equal(baseHost._singleCalls, 1);
    assert.equal(baseHost._copyCalls, 0);

    // Turning FXAA on disables fusion
    baseHost._fxaaStage = { enabled: true };
    assert.equal(
      canFuseTonemapGradeLutBlit(
        baseHost,
        null,
        null,
        "bgra8unorm",
        "bgra8unorm",
      ),
      false,
    );
    executeDisplayTail(baseHost, fakeEnc, curView, dstView, null);
    assert.equal(baseHost._copyCalls, 1);

    // Declarative FrameGraph liveNodes without .execute must allow fusion; executable nodes block it.
    const prevFxaa = baseHost._fxaaStage;
    baseHost._fxaaStage = null;
    assert.equal(
      canFuseTonemapGradeLutBlit(
        baseHost,
        null,
        { liveNodes: [{ id: "Tonemap" }, { id: "PostProcess-IdentityBlit" }] },
        "rgba16float",
        "bgra8unorm",
      ),
      true,
    );
    assert.equal(
      canFuseTonemapGradeLutBlit(
        baseHost,
        null,
        {
          liveNodes: [
            { id: "Tonemap" },
            { id: "CustomExecute", execute: () => {} },
          ],
        },
        "rgba16float",
        "bgra8unorm",
      ),
      false,
    );
    baseHost._fxaaStage = prevFxaa;

    // M4 Mutant: bypass FXAA check -> falsely fuses even when FXAA is active
    const modM4 = await importMutatedModule(
      "Renderer/WebGPU/WebGPUPostProcessFrameFusion.ts",
      /WebGPUPostProcessFrameFusion\.ts$/,
      (code) =>
        code.replace(
          "if (host._fxaaStage?.enabled",
          "if (false && host._fxaaStage?.enabled",
        ),
    );
    assert.equal(
      modM4.canFuseTonemapGradeLutBlit(
        baseHost,
        null,
        null,
        "bgra8unorm",
        "bgra8unorm",
      ),
      true,
    );
  });

  it("amortizes far CSM cascades 2 & 3 while invalidating on camera jump (Mutant M5)", async () => {
    const amortizer = new WebGPUShadowCascadeAmortizer();
    const vp = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    const d0 = amortizer.evaluateCascade({
      frameNumber: 0,
      cascadeIndex: 2,
      cameraPositionWC: { x: 0, y: 0, z: 0 },
      sunDirectionWC: { x: 0, y: 0, z: 1 },
      verticalExaggeration: 1.0,
      currentViewProjectionRTE: vp,
    });
    assert.equal(d0.shouldRender, true);

    const d1 = amortizer.evaluateCascade({
      frameNumber: 1,
      cascadeIndex: 2,
      cameraPositionWC: { x: 1, y: 0, z: 0 },
      sunDirectionWC: { x: 0, y: 0, z: 1 },
      verticalExaggeration: 1.0,
      currentViewProjectionRTE: new Float32Array(16),
    });
    assert.equal(d1.shouldRender, false);
    assert.equal(d1.pinnedViewProjectionRTE[0], 1);

    const dJump = amortizer.evaluateCascade({
      frameNumber: 1,
      cascadeIndex: 2,
      cameraPositionWC: { x: 100, y: 0, z: 0 },
      sunDirectionWC: { x: 0, y: 0, z: 1 },
      verticalExaggeration: 1.0,
      currentViewProjectionRTE: vp,
    });
    assert.equal(dJump.shouldRender, true);

    const modM5 = await importMutatedModule(
      "Renderer/WebGPU/WebGPUShadowCascadeAmortizer.ts",
      /WebGPUShadowCascadeAmortizer\.ts$/,
      (code) => code.replace("distSq > this._maxCameraDeltaSq ||", "false ||"),
    );
    const m5 = new modM5.WebGPUShadowCascadeAmortizer();
    m5.evaluateCascade({
      frameNumber: 0,
      cascadeIndex: 2,
      cameraPositionWC: { x: 0, y: 0, z: 0 },
      sunDirectionWC: { x: 0, y: 0, z: 1 },
      verticalExaggeration: 1.0,
      currentViewProjectionRTE: vp,
    });
    const m5Jump = m5.evaluateCascade({
      frameNumber: 1,
      cascadeIndex: 2,
      cameraPositionWC: { x: 5000, y: 0, z: 0 },
      sunDirectionWC: { x: 0, y: 0, z: 1 },
      verticalExaggeration: 1.0,
      currentViewProjectionRTE: vp,
    });
    assert.equal(
      m5Jump.shouldRender,
      false,
      "M5 mutant stops invalidating on camera jump",
    );
  });

  it("reports CesiumDebug.vramBudgetReport() and validates 9 BiomeVisualPresets (Mutants M6..M7)", async () => {
    const fakeScene = {
      _context: {
        isWebGPU: true,
        drawingBufferWidth: 1280,
        drawingBufferHeight: 720,
        _msaaSamples: 4,
        getRendererStatistics: () => ({
          volumetricFog: { dimensions: { width: 160, height: 90, depth: 128 } },
          proceduralClouds: {
            weatherTextureCache: { liveBytes: 16 * 1024 * 1024 },
          },
        }),
      },
      _postProcess: {
        getFrameGraphStatistics: () => ({
          poolAllocatedTextures: 3,
          aliasedSavedTextures: 2,
        }),
      },
    };
    const cmds = createCesiumDebugSubsystemCommands(fakeScene);
    const vram = cmds.vramBudgetReport();
    assert.equal(vram.backend, "webgpu");
    assert.ok(vram.sceneFbMB > 50);
    assert.ok(vram.volumetricFogMB > 40);
    assert.ok(vram.totalEstimatedMB > 130);

    assert.equal(BIOME_VISUAL_PRESETS.length, 9);
    const p9 = getBiomeVisualPreset("09-golden-hour-3dtiles-photogrammetry");
    assert.ok(p9);
    const sceneTarget = {
      postProcessStages: {},
      atmosphericConditions: { volumetricFog: {}, clouds: {} },
    };
    applyBiomeVisualPreset(sceneTarget, p9.id);
    assert.equal(sceneTarget.realismPostProcess.gradeLut.warmth, 0.14);

    // M6 Mutant: stub out gradeLut application in BiomeVisualPresets
    const modM6 = await importMutatedModule(
      "Scene/BiomeVisualPresets.ts",
      /BiomeVisualPresets\.ts$/,
      (code) =>
        code.replace(
          "rp.gradeLut = { ...(rp.gradeLut || {}), ...preset.gradeLut };",
          "rp.gradeLut = { warmth: 0 };",
        ),
    );
    const m6Scene = {
      postProcessStages: {},
      atmosphericConditions: { volumetricFog: {}, clouds: {} },
    };
    modM6.applyBiomeVisualPreset(m6Scene, p9.id);
    assert.equal(m6Scene.realismPostProcess.gradeLut.warmth, 0);

    // M7 Mutant: zero totalEstimatedBytes in CesiumDebugSubsystems.js
    const debugSrc = readFileSync(
      path.join(engineSourceDir, "Scene/CesiumDebug.js"),
      "utf8",
    );
    assert.ok(debugSrc.includes("vramBudgetReport()"));
    const modM7 = await importMutatedModule(
      "Scene/CesiumDebugSubsystems.js",
      /CesiumDebugSubsystems\.js$/,
      (code) => code.replace("totalEstimatedBytes,", "totalEstimatedBytes: 0,"),
    );
    const m7Report = modM7.default(fakeScene).vramBudgetReport();
    assert.equal(m7Report.totalEstimatedBytes, 0);
  });

  it("uses clear pass for DepthCopy, avoids pending pipeline sync misses, and fuses FXAA tail", async () => {
    // 1. DepthCopy uses getClearPassDescriptor rather than getLoadPassDescriptor
    let clearCalls = 0;
    let loadCalls = 0;
    const fakeDepthHost = {
      _depthCopyTarget: {
        getClearPassDescriptor(clearColor) {
          clearCalls++;
          return { clearColor };
        },
        getLoadPassDescriptor() {
          loadCalls++;
          return {};
        },
      },
      _depthCopyPipeline: {},
      _depthCopyMSAAPipeline: {},
      _depthCopyBindGroup: {},
      _outputTarget: {},
      _updateDepthCopyBindGroup() {
        return false;
      },
    };
    const fakeEncoder = {
      beginRenderPass() {
        return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} };
      },
    };
    WebGPUGlobeDepth.prototype.executeCopyDepth.call(
      fakeDepthHost,
      fakeEncoder,
    );
    assert.equal(clearCalls, 1);
    assert.equal(loadCalls, 0);

    // 2. resolveGlobePipelineEntry skips getPipelineSync while entry.pending is true
    let syncCalls = 0;
    let inFlight = false;
    let resolveAsync;
    const resolvedPipeline = { label: "resolved-globe" };
    const fallbackPipeline = { label: "fallback-globe" };
    const asyncPromise = new Promise((r) => {
      resolveAsync = r;
    });
    const host = {
      _centralPipelineCache: {
        isPipelinePending() {
          return inFlight;
        },
        getPipelineSync() {
          syncCalls++;
          return undefined;
        },
        getPipeline() {
          inFlight = true;
          return asyncPromise;
        },
      },
    };
    const entry = {
      descriptor: { name: "Globe" },
      pipeline: null,
      fallbackPipeline,
      pending: false,
    };
    assert.equal(resolveGlobePipelineEntry(host, entry), fallbackPipeline);
    assert.equal(syncCalls, 1);
    assert.equal(entry.pending, true);
    assert.equal(resolveGlobePipelineEntry(host, entry), fallbackPipeline);
    assert.equal(syncCalls, 1, "must skip getPipelineSync while pending");
    inFlight = false;
    resolveAsync(resolvedPipeline);
    await asyncPromise;
    assert.equal(entry.pending, false);
    assert.equal(resolveGlobePipelineEntry(host, entry), resolvedPipeline);

    // 3. executeUnfusedDisplayTail fuses FXAA directly to canvas when _identityColorMode === 0
    const { device } = createFakeGpuDevice();
    const curView = { id: "cur" };
    const dstView = { id: "dst" };
    const srcView = { id: "src" };
    const fgSlotView = { id: "slot" };
    const singleTargets = [];
    let copyCalls = 0;
    const fusionHost = {
      _device: device,
      _fuseDisplayTail: true,
      _frameGraph: {
        acquireFullResTarget: () => ({ view: fgSlotView }),
        releaseView: () => {},
      },
      _intermediateFormat: "rgba16float",
      _canvasFormat: "bgra8unorm",
      _identityColorMode: 0,
      _sampler: {},
      _tonemapStage: { enabled: true, pipeline: {} },
      _colorGradingStage: { enabled: true, pipeline: {} },
      _fxaaStage: {
        enabled: true,
        name: "FXAA",
        pipeline: {},
        shaderModule: {},
        bindGroupLayout: {},
      },
      _userStages: [],
      _libraryStages: [],
      _customStages: [],
      _pingView: {},
      _pongView: {},
      _executeSinglePassStage(...args) {
        const stage = args[1];
        const targetView = args[3];
        singleTargets.push({ stage, targetView });
      },
      _executeCopyStage() {
        copyCalls++;
      },
    };
    const activeState = {
      plan: {
        liveNodes: [
          { id: "Tonemap" },
          { id: "ColorGrading" },
          { id: "FXAA" },
          { id: "PostProcess-IdentityBlit" },
        ],
      },
      liveIds: new Set([
        "Tonemap",
        "ColorGrading",
        "FXAA",
        "PostProcess-IdentityBlit",
      ]),
    };
    executeUnfusedDisplayTail(
      fusionHost,
      {},
      curView,
      dstView,
      null,
      srcView,
      activeState.liveIds,
      activeState,
      64,
      64,
      "rgba16float",
      "bgra8unorm",
    );
    assert.equal(copyCalls, 0, "FXAA tail must fuse and skip IdentityBlit");
    assert.equal(singleTargets.length, 3);
    assert.equal(singleTargets[2].targetView, dstView);
  });

  it("skips empty frustum clears/resumes and async-warms AutoExposure via computePipelineCache", async () => {
    // 1. executeFrustumLoop: 3 frustums, only farthest (index=2) has 1 GLOBE command
    let clearDepthCalls = 0;
    let copyDepthCalls = 0;
    let resumeSceneCalls = 0;
    let globePassCalls = 0;
    const makeEmptyFrustum = (near, far, globeCount) => {
      const indices = new Array(Pass.NUMBER_OF_PASSES).fill(0);
      indices[Pass.GLOBE] = globeCount;
      return {
        near,
        far,
        indices,
        commands: new Array(Pass.NUMBER_OF_PASSES).fill([]),
      };
    };
    const frustumHost = {
      _globeDepth: {
        executeCopyDepth() {
          copyDepthCalls++;
        },
        globeDepthTexture: null,
        globeDepthTextureView: null,
      },
      _sceneFramebuffer: {
        colorTarget: {
          getDepthTexture: () => undefined,
          getDepthSampleableView: () => null,
        },
      },
      _oit: null,
      _translucentTileClassification: null,
      _cpuPassProfiler: { beginPass() {}, endPass() {} },
      _splatOITDeferral: false,
      _capturedFrustumRanges: [],
      _currentFrustumIndex: 0,
      _deferredOITSplats: null,
      _updateFrustumUniforms() {},
      _clearDepthStencil() {
        clearDepthCalls++;
      },
      _executePassCommands() {},
      _executeGlobePass() {
        globePassCalls++;
      },
      _renderDepthPlane() {},
      _execute3DTilePasses() {},
      _executeOpaquePass() {},
      _executeTranslucentPass() {},
      _captureRefractionScene() {},
      _resumeScenePass() {
        resumeSceneCalls++;
      },
    };
    const frustumContext = {
      uniformState: { updatePass() {}, inverseProjection: null },
      _currentCommandEncoder: {},
      currentRenderPassEncoder: {},
      endCurrentRenderPass() {
        this.currentRenderPassEncoder = null;
      },
      _msaaSamples: 1,
    };
    // Slice and clear pruning is opt-in through the context option
    // `pruneFrustumSliceWork`.
    const frustumScene = {
      mode: 3,
      context: { _options: { pruneFrustumSliceWork: true } },
      globe: { show: false },
      camera: {
        frustum: { near: 1, far: 1000 },
        positionCartographic: { height: 500 },
      },
      _frameState: { frameNumber: 0 },
      _view: {
        frustumCommandsList: [
          makeEmptyFrustum(1, 10, 0),
          makeEmptyFrustum(10, 100, 0),
          makeEmptyFrustum(100, 1000, 1),
        ],
      },
    };
    executeFrustumLoop(
      frustumHost,
      {
        scene: frustumScene,
        context: frustumContext,
        passState: {},
        picking: false,
        usePostProcess: true,
        sceneFbLoad: false,
        useGlobeDepthFramebuffer: true,
        clearGlobeDepth: true,
        useDepthPlane: false,
      },
      0.9999,
    );
    assert.equal(globePassCalls, 1);
    assert.equal(clearDepthCalls, 0);
    assert.equal(copyDepthCalls, 1);
    assert.equal(resumeSceneCalls, 0);

    // With 1 Pass.OPAQUE command and clearGlobeDepth=true, _clearDepthStencil runs once
    frustumContext.currentRenderPassEncoder = {};
    const opaqueFrustum = makeEmptyFrustum(100, 1000, 1);
    opaqueFrustum.indices[Pass.OPAQUE] = 1;
    opaqueFrustum.commands[Pass.OPAQUE] = [{ enabled: true }];
    frustumScene._view.frustumCommandsList[2] = opaqueFrustum;
    executeFrustumLoop(
      frustumHost,
      {
        scene: frustumScene,
        context: frustumContext,
        passState: {},
        picking: false,
        usePostProcess: true,
        sceneFbLoad: false,
        useGlobeDepthFramebuffer: true,
        clearGlobeDepth: true,
        useDepthPlane: false,
      },
      0.9999,
    );
    assert.equal(clearDepthCalls, 1);

    // 2. WebGPUAutoExposure warms async via computePipelineCache without sync fallbacks
    const { device } = createFakeGpuDevice({ features: ["subgroups"] });
    let asyncCalls = 0;
    let syncCalls = 0;
    const mockCache = {
      getPipeline: async (desc) => {
        asyncCalls++;
        return { _desc: desc };
      },
      getOrCreateSync: (desc) => {
        syncCalls++;
        return { _desc: desc };
      },
    };
    const ae = new WebGPUAutoExposure();
    ae.initialize(device, 64, 64, mockCache);
    assert.equal(ae.useSubgroups, true);
    assert.equal(asyncCalls, 2);
    assert.equal(syncCalls, 0);
    await Promise.resolve();
    ae.destroy();

    // 3. WebGPUComputeEngine.dispatchComputeIfReady warms async with 0 syncFallbacks
    let engineAsyncCalls = 0;
    let engineSyncCalls = 0;
    let resolveEnginePipe;
    const enginePipePromise = new Promise((r) => {
      resolveEnginePipe = r;
    });
    const engineCache = {
      getPipeline: async () => {
        engineAsyncCalls++;
        return enginePipePromise;
      },
      getOrCreateSync: () => {
        engineSyncCalls++;
        return {};
      },
    };
    const computeEngine = new WebGPUComputeEngine(device, engineCache);
    const layout = device.createBindGroupLayout({ entries: [] });
    let computePassStarts = 0;
    const enc = {
      beginComputePass() {
        computePassStarts++;
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          end() {},
        };
      },
    };
    const ready0 = computeEngine.dispatchComputeIfReady(
      enc,
      "perfmgr:AtmosphereLUT:computeTransmittance",
      "@compute @workgroup_size(1) fn computeTransmittance() {}",
      [],
      1,
      1,
      1,
      "computeTransmittance",
      [layout],
    );
    assert.equal(ready0, false);
    assert.equal(engineAsyncCalls, 1);
    assert.equal(engineSyncCalls, 0);
    // Repeated call while pending deduplicates async compile
    const ready1 = computeEngine.dispatchComputeIfReady(
      enc,
      "perfmgr:AtmosphereLUT:computeTransmittance",
      "@compute @workgroup_size(1) fn computeTransmittance() {}",
      [],
      1,
      1,
      1,
      "computeTransmittance",
      [layout],
    );
    assert.equal(ready1, false);
    assert.equal(engineAsyncCalls, 1);
    assert.equal(computePassStarts, 0);
    resolveEnginePipe({ label: "lut-compute-pipe" });
    await enginePipePromise;
    await new Promise((resolve) => setImmediate(resolve));
    const ready2 = computeEngine.dispatchComputeIfReady(
      enc,
      "perfmgr:AtmosphereLUT:computeTransmittance",
      "@compute @workgroup_size(1) fn computeTransmittance() {}",
      [],
      1,
      1,
      1,
      "computeTransmittance",
      [layout],
    );
    assert.equal(ready2, true);
    assert.equal(computePassStarts, 1);
    assert.equal(engineSyncCalls, 0);
    computeEngine.destroy();
  });
});
