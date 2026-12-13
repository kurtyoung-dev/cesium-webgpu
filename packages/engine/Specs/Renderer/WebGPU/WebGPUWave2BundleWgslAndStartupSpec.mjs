// WebGPUWave2BundleWgslAndStartupSpec.mjs — Verifies Wave 2 optimizations:
// - 13 folded PostProcess `SHADER_F16` shaders validate under Naga v27 (f32 & f16)
// - New `csm_*` WGSL include chunks & Primitive/SSR callers expand cleanly
// - `WebGPUShaderPreprocessor` MAX_TEMPLATE_CACHE_ENTRIES >= 128
// - `WebGPUAutoExposure` lazy GPU buffer/pipeline init when enabled === false
// - Async background warmup helpers (`warmDepthResolvePipelineAsync`, `warmIdentityBlitPipelineAsync`)
// - `TaskProcessor` single Blob URL cache + `DataCloneError` retry + WASM `compiledModule` precedence + worker cap <= 6
// - Compressed KTX2 cubemap detection & header parser + `< 1,000L` `.ts` ceilings
// - `Build/CesiumWebGL` hygiene (0 `.wgsl`, 0 `naga-wasm`, 0 `RendererWorker.js`) when built
// @status ACTIVE

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importEngine,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga } = await loadNagaAndPreprocess();

const { preprocess } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { ShaderDefine, ShaderDefineExt } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { resolvePostProcessF16Source } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPostProcessF16Templates.ts",
);
const { WebGPUAutoExposure } = await importBundledTs(
  "Renderer/WebGPU/WebGPUAutoExposure.ts",
);
const { getDepthResolvePipeline, warmDepthResolvePipelineAsync } =
  await importBundledTs("Renderer/WebGPU/WebGPUDepthResolveMSAA.ts");
const {
  createIdentityBlitPipeline,
  IdentityBlitColorMode,
  warmIdentityBlitPipelineAsync,
} = await importBundledTs(
  "Renderer/WebGPU/WebGPUPostProcessFormatPipelines.ts",
);
const { substituteClusteredLightingGroup } = await importBundledTs(
  "Renderer/WebGPU/WebGPUClusteredLightingBGL.ts",
);
const { WebGPUOIT } = await importBundledTs("Renderer/WebGPU/WebGPUOIT.ts");
const ClusteredLightingChunk = (
  await importEngine("Shaders/WebGPU/chunks/structs/ClusteredLighting.js")
).default;

const repoRoot = path.resolve(engineSourceDir, "../../..");

const FOLDED_POSTPROCESS_SHADERS = [
  "AmbientOcclusionGenerate.wgsl",
  "AmbientOcclusionModulate.wgsl",
  "BloomComposite.wgsl",
  "BrightPass.wgsl",
  "ColorGrading.wgsl",
  "DepthOfField.wgsl",
  "FXAA.wgsl",
  "FidelityFXUpscale.wgsl",
  "GaussianBlur1D.wgsl",
  "GodRayComposite.wgsl",
  "GodRayGenerate.wgsl",
  "ScreenSpaceReflections.wgsl",
  "Tonemapping.wgsl",
];

describe("Wave 2 Bundle, WGSL & Startup Prewarm", () => {
  it("validates all 13 folded PostProcess SHADER_F16 shaders under Naga v27 for both f32 and f16 legs", () => {
    const postDir = path.join(engineSourceDir, "Shaders/WebGPU/PostProcess");
    for (const file of FOLDED_POSTPROCESS_SHADERS) {
      const f16Counterpart = path.join(
        postDir,
        file.replace(/\.wgsl$/, "_f16.wgsl"),
      );
      assert.equal(
        existsSync(f16Counterpart),
        false,
        `${f16Counterpart} should stay folded and deleted on disk`,
      );
      const raw = readFileSync(path.join(postDir, file), "utf8");
      const f32Code = resolvePostProcessF16Source(raw, false);
      const f16Code = resolvePostProcessF16Source(raw, true);

      assert.ok(
        !/^\s*enable\s+f16\s*;/m.test(f32Code),
        `${file} f32 must omit enable f16`,
      );
      assert.ok(
        /^\s*enable\s+f16\s*;/m.test(f16Code),
        `${file} f16 must enable f16`,
      );
      const enablePos = f16Code.search(/^\s*enable\s+f16\s*;/m);
      const declPos = f16Code.search(
        /^\s*(struct|@group|@vertex|@fragment|@compute|fn)\b/m,
      );
      assert.ok(
        enablePos >= 0 && (declPos === -1 || enablePos < declPos),
        `${file} f16 enable directive must precede declarations`,
      );

      for (const [leg, code] of [
        ["f32", f32Code],
        ["f16", f16Code],
      ]) {
        assert.doesNotThrow(
          () => naga.validate_wgsl(code),
          `${file} (${leg}) failed Naga v27 validation`,
        );
      }
    }
  });

  it("expands new csm_* include chunks in PrimitiveBasicColor/Textured & validates under Naga v27", async () => {
    const chunkNames = [
      "chunks/functions/csm_translateRelativeToEye",
      "chunks/functions/csm_vertexLogDepth",
      "chunks/functions/csm_updatePositionDepth",
      "chunks/functions/csm_writeLogDepth",
      "chunks/functions/csm_logDepth",
      "chunks/functions/csm_nearFarScalar",
    ];
    for (const name of chunkNames) {
      const snippet = preprocess(
        `//>>include "${name}"\nfn _probeStub() {}`,
        0,
      );
      assert.ok(!snippet.includes("//>>include"), `${name} failed to expand`);
    }

    const primMod = await importEngine(
      "Renderer/WebGPU/WebGPUPrimitiveShaders.js",
    );

    for (const key of ["basic", "basicTextured", "phong", "phongTextured"]) {
      let code = primMod.getShaderSource(key);
      assert.ok(
        !code.includes("//>>include"),
        `${key} left unexpanded //>>include`,
      );
      assert.ok(
        code.includes("//>>ifdef LOG_DEPTH"),
        `${key} stripped //>>ifdef LOG_DEPTH prematurely in injectChunks`,
      );
      if (code.includes("evalClusteredLights(")) {
        const clGroup = key.includes("Textured") ? 3 : 2;
        code = `${substituteClusteredLightingGroup(ClusteredLightingChunk, clGroup)}\n${code}`;
      }
      const hyperCode = preprocess(code, 0);
      assert.doesNotThrow(
        () => naga.validate_wgsl(hyperCode),
        `${key} (hyperbolic) failed Naga v27 validation`,
      );
      const logCode = preprocess(code, ShaderDefine.LOG_DEPTH);
      assert.ok(
        logCode.includes("frag_depth") && logCode.includes("csm_writeLogDepth"),
        `${key} missing LOG_DEPTH frag_depth output after preprocessing with ShaderDefine.LOG_DEPTH`,
      );
      assert.doesNotThrow(
        () => naga.validate_wgsl(logCode),
        `${key} (LOG_DEPTH) failed Naga v27 validation`,
      );
      const oitLogCode = WebGPUOIT.injectOITOutput(logCode, "fragmentMain");
      assert.ok(
        oitLogCode.includes("@builtin(frag_depth)"),
        `${key} OIT LOG_DEPTH missing @builtin(frag_depth)`,
      );
      assert.doesNotThrow(
        () => naga.validate_wgsl(oitLogCode),
        `${key} (OIT LOG_DEPTH) failed Naga v27 validation`,
      );
    }

    assert.equal(typeof ShaderDefineExt.SHADER_F16, "number");
  });

  it("enforces <1,000 line ceilings on modified TypeScript files and cache bump >= 128", () => {
    const preprocSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUShaderPreprocessor.ts"),
      "utf8",
    );
    const cacheMatch = preprocSrc.match(
      /MAX_TEMPLATE_CACHE_ENTRIES\s*=\s*(\d+)/,
    );
    assert.ok(cacheMatch, "missing MAX_TEMPLATE_CACHE_ENTRIES");
    assert.ok(
      Number(cacheMatch[1]) >= 128,
      `expected MAX_TEMPLATE_CACHE_ENTRIES >= 128, got ${cacheMatch[1]}`,
    );

    const filesUnder1000 = [
      "Renderer/WebGPU/WebGPUAutoExposure.ts",
      "Renderer/WebGPU/WebGPUSceneRendererEnsureResources.ts",
      "Renderer/WebGPU/WebGPUDepthResolveMSAA.ts",
      "Renderer/WebGPU/WebGPUPostProcessFormatPipelines.ts",
      "Renderer/WebGPU/WebGPUBrdfLutGenerator.ts",
      "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
      "Renderer/WebGPU/WebGPUWgslIncludeChunks.ts",
      "Renderer/WebGPU/WebGPUClusteredLightingDispatcher.ts",
      "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
      "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
    ];
    for (const rel of filesUnder1000) {
      const lines = readFileSync(path.join(engineSourceDir, rel), "utf8").split(
        /\r?\n/,
      ).length;
      assert.ok(lines < 1000, `${rel} exceeded 999 lines (${lines})`);
    }
  });

  it("defers AutoExposure GPU buffer/pipeline allocation when disabled and allocates lazily when enabled", async () => {
    const createdBuffers = [];
    const createdPipelines = [];
    const { device } = createFakeGpuDevice();
    const origCreateBuffer = device.createBuffer.bind(device);
    device.createBuffer = (desc) => {
      const buf = origCreateBuffer(desc);
      buf.mapAsync ??= async () => {};
      buf.getMappedRange ??= () => new Float32Array([0.5]).buffer;
      buf.unmap ??= () => {};
      createdBuffers.push(desc);
      return buf;
    };
    const origCreateComputePipeline = device.createComputePipeline.bind(device);
    device.createComputePipeline = (desc) => {
      createdPipelines.push(desc);
      return origCreateComputePipeline(desc);
    };

    const autoExp = new WebGPUAutoExposure({ enabled: false });
    autoExp.initialize(device, 640, 360, null);
    assert.equal(
      createdBuffers.length,
      0,
      "disabled init must allocate 0 buffers",
    );
    assert.equal(
      createdPipelines.length,
      0,
      "disabled init must allocate 0 pipelines",
    );

    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer ??= () => {};
    encoder.beginComputePass ??= () => ({
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups() {},
      end() {},
    });
    const fakeView = device
      .createTexture({
        size: { width: 640, height: 360 },
        format: "rgba16float",
        usage: 4,
      })
      .createView();
    autoExp.dispatchView(encoder, fakeView);
    assert.equal(
      createdBuffers.length,
      0,
      "disabled dispatchView must stay lazy",
    );

    autoExp.enabled = true;
    autoExp.dispatchView(encoder, fakeView);
    assert.ok(
      createdBuffers.length > 0,
      "enabling autoExposure must lazily allocate buffers",
    );
    assert.ok(
      createdPipelines.length > 0,
      "enabling autoExposure must lazily compile pipelines",
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  it("prewarms DepthResolveMSAA and IdentityBlit pipelines asynchronously into per-device caches", async () => {
    const { device } = createFakeGpuDevice();
    let syncRenderPipelines = 0;
    let asyncRenderPipelines = 0;
    const origSync = device.createRenderPipeline.bind(device);
    device.createRenderPipeline = (desc) => {
      syncRenderPipelines++;
      return origSync(desc);
    };
    device.createRenderPipelineAsync = async (desc) => {
      asyncRenderPipelines++;
      return origSync(desc);
    };

    const r16Warmed = await warmDepthResolvePipelineAsync(device, "r16float");
    const r32Warmed = await warmDepthResolvePipelineAsync(device, "r32float");
    const blitWarmed = await warmIdentityBlitPipelineAsync(
      device,
      "bgra8unorm",
      IdentityBlitColorMode.IDENTITY,
    );
    assert.equal(r16Warmed, true);
    assert.equal(r32Warmed, true);
    assert.equal(blitWarmed, true);
    assert.equal(asyncRenderPipelines, 3);
    assert.equal(
      syncRenderPipelines,
      0,
      "prewarm must not synchronously compile",
    );

    getDepthResolvePipeline(device, "r16float");
    getDepthResolvePipeline(device, "r32float");
    createIdentityBlitPipeline(
      device,
      "bgra8unorm",
      IdentityBlitColorMode.IDENTITY,
    );
    assert.equal(
      syncRenderPipelines,
      0,
      "post-prewarm sync getters should hit cache with 0 sync compiles",
    );
  });

  it("caches embedded worker Blob URL, retries DataCloneError, caps geometry workers <= 6, and prefers compiledModule", () => {
    const taskSrc = readFileSync(
      path.join(engineSourceDir, "Core/TaskProcessor.js"),
      "utf8",
    );
    assert.ok(taskSrc.includes("_cachedEmbeddedWorkersBlobUrl"));
    assert.ok(taskSrc.includes("DataCloneError"));
    assert.ok(!taskSrc.includes("_warmUpTransferCapability"));

    const geomHelpersSrc = readFileSync(
      path.join(engineSourceDir, "Scene/PrimitiveGeometryHelpers.js"),
      "utf8",
    );
    assert.ok(
      /Math\.min\(\s*Math\.max\(FeatureDetection\.hardwareConcurrency\s*-\s*1,\s*1\),\s*6\s*,?\s*\)/.test(
        geomHelpersSrc,
      ),
      "numberOfCreationWorkers must be capped <= 6",
    );

    for (const [workerFile, expectedToken] of [
      ["Workers/decodeDraco.js", "if (defined(compiledModule))"],
      ["Workers/transcodeKTX2.js", "if (defined(compiledModule))"],
      ["Workers/decodeI3S.js", "if (defined(wasmConfig.wasmModule))"],
    ]) {
      const workerSrc = readFileSync(
        path.join(engineSourceDir, workerFile),
        "utf8",
      );
      assert.ok(
        workerSrc.includes(expectedToken),
        `${workerFile} missing compiledModule precedence`,
      );
      assert.equal(
        /[^!]defined\(compiledModule\)\s*&&\s*!defined\(wasmConfig\.wasmBinary\)/.test(
          workerSrc,
        ),
        false,
        `${workerFile} should not skip compiledModule when wasmBinary is defined`,
      );
    }
  });

  it("detects compressed cubemap support and validates/rejects KTX2 payloads safely", async () => {
    const panoMod = await importBundledTs(
      "Renderer/WebGPU/WebGPUCubeMapPanoramaRenderer.js",
    );
    assert.equal(
      panoMod.detectCompressedCubeFormat({
        features: { has: (f) => f === "texture-compression-bc" },
      }),
      "bc7-rgba-unorm",
    );
    assert.equal(
      panoMod.detectCompressedCubeFormat({
        features: { has: (f) => f === "texture-compression-astc" },
      }),
      "astc-4x4-unorm",
    );
    assert.equal(
      panoMod.detectCompressedCubeFormat({ features: { has: () => false } }),
      null,
    );

    const ktx2Buf = new ArrayBuffer(128);
    const u8 = new Uint8Array(ktx2Buf);
    u8.set(
      [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a],
      0,
    );
    const dv = new DataView(ktx2Buf);
    dv.setUint32(12, 145, true); // VK_FORMAT_BC7_UNORM_BLOCK
    dv.setUint32(20, 64, true);
    dv.setUint32(24, 64, true);
    dv.setUint32(36, 6, true);
    dv.setUint32(40, 1, true);
    dv.setUint32(44, 0, true); // supercompression = 0
    dv.setBigUint64(80, 104n, true);
    dv.setBigUint64(88, 16n, true);
    const parsed = panoMod.parseKtx2CubePayload(ktx2Buf);
    assert.ok(parsed);
    assert.equal(parsed.format, "bc7-rgba-unorm");
    assert.equal(parsed.faceCount, 6);
    assert.equal(parsed.levels.length, 1);

    dv.setUint32(44, 1, true); // BasisLZ supercompressed -> rejected for fast path
    assert.equal(panoMod.parseKtx2CubePayload(ktx2Buf), null);
  });

  it("ensures Build/CesiumWebGL excludes WebGPU shaders, naga-wasm, and RendererWorker.js when built", () => {
    const webglBuildDir = path.join(repoRoot, "Build/CesiumWebGL");
    if (!existsSync(webglBuildDir)) {
      return;
    }
    const walk = (dir, out = []) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, out);
        } else {
          out.push(path.relative(webglBuildDir, full).replace(/\\/g, "/"));
        }
      }
      return out;
    };
    const files = walk(webglBuildDir);
    assert.equal(
      files.filter((f) => f.endsWith(".wgsl")).length,
      0,
      "Build/CesiumWebGL must contain 0 .wgsl files",
    );
    assert.equal(
      files.filter((f) => f.includes("naga-wasm")).length,
      0,
      "Build/CesiumWebGL must exclude naga-wasm",
    );
    assert.equal(
      files.includes("Workers/RendererWorker.js"),
      false,
      "Build/CesiumWebGL must exclude Workers/RendererWorker.js",
    );
  });
});
