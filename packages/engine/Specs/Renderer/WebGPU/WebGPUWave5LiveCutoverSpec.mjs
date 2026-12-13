import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { after, before, describe, it } from "node:test";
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
const mutantScratchDir = mkLaneTmp("wave5-mutants-", {
  laneName: process.env.CESIUM_LANE ?? "eldacar",
});
const mutantScratchPrefix = pathToFileURL(mutantScratchDir + path.sep).href;
let mutantSeq = 0;

if (typeof globalThis.GPUMapMode === "undefined") {
  globalThis.GPUMapMode = {
    READ: 0x0001,
    WRITE: 0x0002,
  };
}

if (typeof globalThis.GPUBufferUsage === "undefined") {
  globalThis.GPUBufferUsage = {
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
}
if (typeof globalThis.GPUTextureUsage === "undefined") {
  globalThis.GPUTextureUsage = {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
}
if (typeof globalThis.GPUShaderStage === "undefined") {
  globalThis.GPUShaderStage = {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  };
}

registerHooks({
  resolve(specifier, context, nextResolve) {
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
    return nextLoad(url, context);
  },
});

function createRecordingDevice() {
  const computeDispatches = [];
  const renderPasses = [];
  const bufferCopies = [];
  const bufferWrites = [];
  let nextId = 1;

  const device = {
    features: {
      has: (f) => f === "subgroups",
    },
    limits: {
      maxSampledTexturesPerShaderStage: 32,
      maxSamplersPerShaderStage: 32,
      maxStorageBuffersPerShaderStage: 16,
      maxVertexBuffers: 16,
    },
    pushErrorScope() {},
    async popErrorScope() {
      return null;
    },
    async createRenderPipelineAsync(desc) {
      return device.createRenderPipeline(desc);
    },
    queue: {
      writeBuffer(buf, offset, data) {
        bufferWrites.push({ buf, offset, data });
      },
      writeTexture() {},
      submit() {},
    },
    createShaderModule({ label, code }) {
      return { id: nextId++, label, code };
    },
    createBindGroupLayout({ label, entries }) {
      return { id: nextId++, label, entries };
    },
    createPipelineLayout({ label, bindGroupLayouts }) {
      return { id: nextId++, label, bindGroupLayouts };
    },
    createComputePipeline({ label, compute }) {
      return { id: nextId++, label, entryPoint: compute.entryPoint };
    },
    async createComputePipelineAsync(desc) {
      return device.createComputePipeline(desc);
    },
    createRenderPipeline({ label, vertex, fragment }) {
      return {
        id: nextId++,
        label,
        vertexEntry: vertex?.entryPoint,
        fragmentEntry: fragment?.entryPoint,
      };
    },
    createBindGroup({ label, entries }) {
      return { id: nextId++, label, entries };
    },
    createBuffer({ label, size, usage }) {
      let destroyed = false;
      const backing = new ArrayBuffer(Math.max(16, size));
      return {
        id: nextId++,
        label,
        size,
        usage,
        get destroyed() {
          return destroyed;
        },
        destroy() {
          destroyed = true;
        },
        mapAsync: async () => {},
        getMappedRange: (offset = 0, byteLen = size) =>
          backing.slice(offset, offset + byteLen),
        unmap() {},
      };
    },
    createTexture({ label, size, format, usage }) {
      let destroyed = false;
      return {
        id: nextId++,
        label,
        size,
        format,
        usage,
        get destroyed() {
          return destroyed;
        },
        createView() {
          return { id: nextId++, label: `${label}_view` };
        },
        destroy() {
          destroyed = true;
        },
      };
    },
    createSampler({ label }) {
      return { id: nextId++, label };
    },
    createCommandEncoder({ label } = {}) {
      return {
        label,
        clearBuffer() {},
        copyBufferToBuffer(src, srcOff, dst, dstOff, bytes) {
          bufferCopies.push({ src, srcOff, dst, dstOff, bytes });
        },
        beginRenderPass() {
          return {
            setPipeline() {},
            setBindGroup() {},
            draw() {},
            end() {},
          };
        },
        beginComputePass(desc = {}) {
          let activePipeline = null;
          return {
            setPipeline(p) {
              activePipeline = p;
            },
            setBindGroup() {},
            dispatchWorkgroups(x, y = 1, z = 1) {
              computeDispatches.push({
                passLabel: desc.label,
                entryPoint: activePipeline?.entryPoint,
                pipelineLabel: activePipeline?.label,
                workgroups: [x, y, z],
              });
            },
            end() {},
          };
        },
        finish() {
          return { label };
        },
      };
    },
    _computeDispatches: computeDispatches,
    _renderPasses: renderPasses,
    _bufferCopies: bufferCopies,
    _bufferWrites: bufferWrites,
  };
  return device;
}

async function importMutatedModule(
  relPathFromEngineSource,
  needle,
  replacement,
) {
  const absPath = path.join(engineSourceDir, relPathFromEngineSource);
  const original = readFileSync(absPath, "utf8");
  assert.ok(
    original.includes(needle),
    `Expected mutation anchor in ${relPathFromEngineSource}: ${needle}`,
  );
  const mutated = original.replace(needle, replacement);
  assert.notEqual(mutated, original);

  const bundled = await build({
    stdin: {
      contents: mutated,
      resolveDir: path.dirname(absPath),
      sourcefile: path.basename(absPath),
      loader: absPath.endsWith(".ts") ? "ts" : "js",
    },
    bundle: true,
    packages: "external",
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
    plugins: [
      {
        name: "resolve-ts-for-js",
        setup(b) {
          b.onResolve({ filter: /^\..*\.js$/ }, (args) => {
            const candidateJs = path.resolve(args.resolveDir, args.path);
            if (existsSync(candidateJs)) {
              return { path: pathToFileURL(candidateJs).href, external: true };
            }
            const candidateTs = candidateJs.replace(/\.js$/, ".ts");
            if (existsSync(candidateTs)) {
              return { path: pathToFileURL(candidateTs).href, external: true };
            }
            return null;
          });
        },
      },
    ],
  });
  const tmpFile = path.join(mutantScratchDir, `mutant-${++mutantSeq}.mjs`);
  writeFileSync(tmpFile, bundled.outputFiles[0].text, "utf8");
  return import(pathToFileURL(tmpFile).href);
}

describe("Wave 5A + 5B decompositions, live scene cutovers, and inertness mutants", () => {
  let Cartesian3;
  let ExtrapolationType;
  let HermitePolynomialApproximation;
  let JulianDate;
  let LagrangePolynomialApproximation;
  let LinearApproximation;
  let Matrix4;
  let Resource;
  let FeatureRendererKey;
  let registerWebGPUFeatureRenderers;
  let ParticleSystem;
  let getWebGPUParticleSystemStatistics;
  let WebGPUSceneRenderer;
  let executeBatchIndirect;
  let encodeTwoPhaseSceneOcclusion;
  let initWebGPUHiZOcclusion;
  let sortGaussianSplatsForFrame;
  let updateWebGPUPointCloud;
  let destroyWebGPUPointCloudResources;
  let Cesium3DTileStyle;
  let Cesium3DTileStyleEngine;
  let MetadataWGSLPipelineStage;
  let Cesium3DTileset;
  let GeoJsonDataSource;
  let CzmlDataSource;
  let computeWebGPUEntityClusterGrid;
  let destroyWebGPUEntityCluster;
  let EntityClusterGPU;
  let PackedSampledPositionEvaluator;
  let SampledPositionProperty;
  let SampledPositionKernel;

  before(async () => {
    Cartesian3 = (await import("../../../../core/Source/Cartesian3.js"))
      .default;
    ExtrapolationType = (
      await import("../../../../core/Source/ExtrapolationType.js")
    ).default;
    HermitePolynomialApproximation = (
      await import("../../../../core/Source/HermitePolynomialApproximation.js")
    ).default;
    JulianDate = (await import("../../../../core/Source/JulianDate.js"))
      .default;
    LagrangePolynomialApproximation = (
      await import("../../../../core/Source/LagrangePolynomialApproximation.js")
    ).default;
    LinearApproximation = (
      await import("../../../../core/Source/LinearApproximation.js")
    ).default;
    Matrix4 = (await import("../../../../core/Source/Matrix4.js")).default;
    Resource = (await import("../../../Source/Core/Resource.js")).default;
    FeatureRendererKey = (
      await import("../../../Source/Renderer/FeatureRendererKey.js")
    ).default;
    ({ registerWebGPUFeatureRenderers } =
      await import("../../../Source/Renderer/WebGPU/WebGPUFeatureRenderers.js"));
    ParticleSystem = (await import("../../../Source/Scene/ParticleSystem.js"))
      .default;
    ({ getWebGPUParticleSystemStatistics } =
      await import("../../../Source/Renderer/WebGPU/WebGPUParticleSystemRenderer.js"));
    ({ WebGPUSceneRenderer, executeBatchIndirect } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSceneRenderer.js"));
    ({ encodeTwoPhaseSceneOcclusion } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSceneRendererGpuCulling.js"));
    ({ initWebGPUHiZOcclusion } =
      await import("../../../Source/Renderer/WebGPU/WebGPUHiZOcclusionDispatcher.js"));
    ({ sortGaussianSplatsForFrame } =
      await import("../../../Source/Renderer/WebGPU/WebGPUGaussianSplatDataAndSort.js"));
    ({ updateWebGPUPointCloud, destroyWebGPUPointCloudResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPointCloudRenderer.js"));
    Cesium3DTileStyle = (
      await import("../../../Source/Scene/Cesium3DTileStyle.js")
    ).default;
    Cesium3DTileStyleEngine = (
      await import("../../../Source/Scene/Cesium3DTileStyleEngine.js")
    ).default;
    MetadataWGSLPipelineStage = (
      await import("../../../Source/Scene/Model/MetadataWGSLPipelineStage.js")
    ).default;
    Cesium3DTileset = (await import("../../../Source/Scene/Cesium3DTileset.js"))
      .default;
    GeoJsonDataSource = (
      await import("../../../Source/DataSources/GeoJsonDataSource.js")
    ).default;
    CzmlDataSource = (
      await import("../../../Source/DataSources/CzmlDataSource.js")
    ).default;
    ({ computeWebGPUEntityClusterGrid, destroyWebGPUEntityCluster } =
      await import("../../../Source/Renderer/WebGPU/WebGPUEntityClusterDispatcher.js"));
    EntityClusterGPU = (
      await import("../../../Source/DataSources/EntityClusterGPU.js")
    ).default;
    PackedSampledPositionEvaluator = (
      await import("../../../Source/DataSources/PackedSampledPositionEvaluator.js")
    ).default;
    SampledPositionProperty = (
      await import("../../../Source/DataSources/SampledPositionProperty.js")
    ).default;
    SampledPositionKernel = (
      await import("../../../Source/Scene/SampledPositionKernel.js")
    ).default;
  });

  after(() => {
    removeLaneTmp(mutantScratchDir);
  });

  it("keeps all 8 decomposed Wave 5A host modules and companions strictly below 1,000 lines", () => {
    const mustBeUnder1000 = [
      "DataSources/GeoJsonDataSource.js",
      "DataSources/GeoJsonDataSourceProcessors.js",
      "DataSources/CzmlDataSource.js",
      "Scene/Model/MetadataWGSLPipelineStage.js",
      "Scene/Cesium3DTileset.js",
      "Renderer/WebGPU/WebGPUPointCloudRenderer.ts",
      "Renderer/WebGPU/WebGPUGaussianSplatRenderer.ts",
      "Renderer/WebGPU/WebGPUSceneRenderer.ts",
      "Renderer/WebGPU/WebGPUModelRenderer.ts",
      "Renderer/WebGPU/WebGPUModelPrimitiveResourcePrep.ts",
      "Renderer/WebGPU/WebGPUParticleSystemRenderer.ts",
      "DataSources/PackedSampledPositionEvaluator.ts",
    ];
    for (const rel of mustBeUnder1000) {
      const lines = readFileSync(path.join(engineSourceDir, rel), "utf8").split(
        /\r?\n/,
      ).length;
      assert.ok(
        lines < 1000,
        `${rel} has ${lines} lines (must be strictly < 1000)`,
      );
    }
  });

  it("5B.1 routes ParticleSystem through FeatureRendererKey.PARTICLE_SYSTEM and emits indexed indirect draw commands (plus inertness mutant)", async () => {
    assert.equal(FeatureRendererKey.PARTICLE_SYSTEM, 54);
    assert.equal(FeatureRendererKey.COUNT, 60);

    const registered = new Map();
    const device = createRecordingDevice();
    registerWebGPUFeatureRenderers({
      device,
      registerFeatureRenderer(key, impl) {
        registered.set(key, impl);
      },
      registerFeatureRendererLoader(key, loader) {
        registered.set(key, loader);
      },
    });
    const particleFr = registered.get(FeatureRendererKey.PARTICLE_SYSTEM);
    assert.ok(particleFr && typeof particleFr.update === "function");

    const commandList = [];
    const frameState = {
      mode: 3, // SceneMode.SCENE3D
      time: JulianDate.fromIso8601("2026-11-22T00:00:00Z"),
      frameNumber: 1,
      useLogDepth: true,
      commandList,
      context: {
        device,
        drawingBufferWidth: 1280,
        drawingBufferHeight: 720,
        scenePipelineFormat: "rgba16float",
        depthFormat: "depth24plus-stencil8",
        uniformState: {
          view: Matrix4.IDENTITY,
          projection: Matrix4.IDENTITY,
          cameraPosition: new Cartesian3(6378137.0, 0.0, 0.0),
          currentFrustum: { x: 0.1, y: 1e7 },
          oneOverLog2FarDepthFromNearPlusOne: 0.05,
        },
        getFeatureRenderer(key) {
          return key === FeatureRendererKey.PARTICLE_SYSTEM
            ? particleFr
            : undefined;
        },
      },
    };

    const ConeEmitter = (await import("../../../Source/Scene/ConeEmitter.js"))
      .default;
    const Matrix3 = (await import("../../../../core/Source/Matrix3.js"))
      .default;
    const rotatedModel = Matrix4.fromRotationTranslation(
      Matrix3.fromRotationZ(Math.PI * 0.5),
      new Cartesian3(10.0, 20.0, 30.0),
    );
    const ps = new ParticleSystem({
      enableGpuCompute: true,
      emissionRate: 50,
      particleLife: 2.0,
      speed: 5.0,
      emitter: new ConeEmitter(0.4),
      modelMatrix: rotatedModel,
    });
    ps.update(frameState);
    frameState.time = JulianDate.addSeconds(
      frameState.time,
      0.5,
      new JulianDate(),
    );
    ps.update(frameState);

    assert.equal(
      ps._billboardCollection,
      undefined,
      "GPU compute path must bypass CPU BillboardCollection creation",
    );
    assert.ok(commandList.length >= 1, "Expected indirect WebGPUDrawCommand");
    const cmd = commandList[commandList.length - 1];
    assert.ok(cmd.drawIndirectBuffer, "Command must bind drawIndirectBuffer");
    assert.ok(cmd.indexBuffer, "Command must bind quad indexBuffer");
    const stats = getWebGPUParticleSystemStatistics(ps);
    assert.equal(stats.stepsDispatched, 2);

    // Verify zero default drag, ConeEmitter (type 2), and 3x3 rotated basis in simulate params writeBuffer
    const simWrite = device._bufferWrites.find(
      (w) => w.buf?.size === 192 && w.data?.byteLength === 192,
    );
    assert.ok(simWrite, "Expected 192-byte simulate params uniform upload");
    const rawBuf =
      simWrite.data instanceof ArrayBuffer
        ? simWrite.data
        : simWrite.data.buffer;
    const f32 = new Float32Array(rawBuf, simWrite.data.byteOffset ?? 0, 48);
    assert.equal(f32[7], 0.0, "Default dragCoefficient must be 0.0");
    assert.equal(f32[35], 2.0, "ConeEmitter must encode emitterType === 2");
    assert.ok(Math.abs(f32[33] - 1.0) < 1e-5, "Basis X rotated to +Y");

    // Verify Resource/URI image waits while in-flight rather than rendering procedural white disc, then emits once resolved
    const cmdCountBeforeUri = commandList.length;
    let resolveSmokeImage;
    const pendingImgResource = new Resource({
      url: "https://example.invalid/smoke.png",
    });
    pendingImgResource.fetchImage = () =>
      new Promise((r) => {
        resolveSmokeImage = r;
      });
    const uriPs = new ParticleSystem({
      enableGpuCompute: true,
      image: pendingImgResource,
      emissionRate: 10,
    });
    uriPs.update(frameState);
    assert.equal(
      commandList.length,
      cmdCountBeforeUri,
      "Unresolved Resource/URI image must wait rather than substituting fallback disc",
    );
    resolveSmokeImage({ width: 4, height: 4 });
    await new Promise((r) => setTimeout(r, 0));
    uriPs.update(frameState);
    assert.equal(commandList.length, cmdCountBeforeUri + 1);
    uriPs.destroy();

    // Custom { emit(particle) } emitter must fall back to CPU path rather than silently dropping custom emission
    const customEmitterPs = new ParticleSystem({
      enableGpuCompute: true,
      emitter: { emit() {} },
      emissionRate: 5,
    });
    assert.throws(() => {
      customEmitterPs.update(frameState);
    });

    // With the option absent the system stays on the CPU BillboardCollection
    // path even though particleFr is registered on frameState.context.
    const defaultPs = new ParticleSystem({
      emissionRate: 10,
      emitter: new ConeEmitter(0.4),
    });
    assert.equal(defaultPs.enableGpuCompute, false);
    assert.throws(() => {
      defaultPs.update(frameState);
    });
    assert.equal(getWebGPUParticleSystemStatistics(defaultPs), null);

    // Discriminating inertness mutant: WITH particleFr registered on frameState.context,
    // disabling enableGpuCompute in ParticleSystem.js must bypass particleFr and hit CPU _billboardCollection.
    const MutatedParticleSystem = (
      await importMutatedModule(
        "Scene/ParticleSystem.js",
        "this.enableGpuCompute === true",
        "false && this.enableGpuCompute === true",
      )
    ).default;
    const mutatedPs = new MutatedParticleSystem({
      enableGpuCompute: true,
      emissionRate: 10,
    });
    assert.throws(() => {
      mutatedPs.update(frameState);
    });

    ps.destroy();
    assert.equal(getWebGPUParticleSystemStatistics(ps), null);
  });

  it("5B.2 wires WebGPUTwoPhaseOcclusionDispatcher onto WebGPUSceneRenderer and executeBatchIndirect", async () => {
    const device = createRecordingDevice();
    const renderer = new WebGPUSceneRenderer();
    renderer.setTwoPhaseOcclusionEnabled(true);
    assert.equal(renderer.twoPhaseOcclusionEnabled, true);

    const context = {
      device,
      drawingBufferWidth: 512,
      drawingBufferHeight: 512,
      webgpuComputePipelineCache: null,
    };
    assert.equal(initWebGPUHiZOcclusion(context, 512, 512, 64), true);

    // Trigger async initialize of TwoPhaseOcclusionDispatcher, then settle microtasks.
    const encoder1 = device.createCommandEncoder();
    const depthTex = device.createTexture({
      label: "Depth",
      size: { width: 512, height: 512, depthOrArrayLayers: 1 },
      format: "depth24plus-stencil8",
      usage: 0x14,
    });
    const soa = {
      centerX: new Float32Array([0, 0, 10, -10]),
      centerY: new Float32Array([0, 5, 0, 0]),
      centerZ: new Float32Array([-20, -30, -40, -50]),
      radius: new Float32Array([2, 2, 2, 2]),
      count: 4,
    };
    const occParams = {
      viewProjection: Matrix4.toArray(Matrix4.IDENTITY),
      screenWidth: 512,
      screenHeight: 512,
      nearPlane: 0.1,
      farPlane: 1000,
    };

    encodeTwoPhaseSceneOcclusion(
      renderer,
      context,
      encoder1,
      depthTex.createView(),
      soa,
      occParams,
      4,
      1,
    );
    await new Promise((r) => setTimeout(r, 10));

    const encoder2 = device.createCommandEncoder();
    const out = encodeTwoPhaseSceneOcclusion(
      renderer,
      context,
      encoder2,
      depthTex.createView(),
      soa,
      occParams,
      4,
      2,
    );
    assert.ok(out && out.phase1 && out.phase2);
    assert.equal(
      context._activeGpuFilteredIndirectBuffer,
      undefined,
      "Pass.OPAQUE stream compaction must not overwrite _activeGpuFilteredIndirectBuffer for Pass.CESIUM_3D_TILE",
    );
    context._activeGpuFilteredIndirectBuffer = out.phase1.indirectBuffer;
    assert.equal(renderer.getTwoPhaseOcclusionStatistics().phase1Dispatches, 1);
    assert.equal(renderer.getTwoPhaseOcclusionStatistics().phase2Dispatches, 1);

    // Verify executeBatchIndirect consumes _activeGpuFilteredIndirectBuffer!
    const indirectCalls = [];
    const mockRenderPass = {
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      drawIndexedIndirect(buf, offset) {
        indirectCalls.push({ buf, offset });
      },
    };
    const sharedPipe = { id: 99 };
    const sharedIb = { buffer: { id: 88 } };
    const sharedVb = [{ buffer: { id: 77 } }];
    const sharedBg = [{ id: 66 }];
    const cmds = [
      {
        isWebGPUDrawCommand: true,
        pipeline: sharedPipe,
        bindGroups: sharedBg,
        vertexBuffers: sharedVb,
        indexBuffer: sharedIb,
        indexCount: 36,
        instanceCount: 1,
      },
      {
        isWebGPUDrawCommand: true,
        pipeline: sharedPipe,
        bindGroups: sharedBg,
        vertexBuffers: sharedVb,
        indexBuffer: sharedIb,
        indexCount: 36,
        instanceCount: 1,
      },
    ];
    executeBatchIndirect(
      cmds,
      2,
      { frameState: { passes: {} } },
      {
        ...context,
        currentRenderPassEncoder: mockRenderPass,
        indirectDrawManager: {
          indexed: true,
          strideInBytes: 20,
          beginFrame() {},
          submitBatch: () => 0,
          flush() {},
          executeBatchIndexed() {
            throw new Error(
              "Should have used _activeGpuFilteredIndirectBuffer",
            );
          },
        },
      },
      {},
    );
    assert.equal(indirectCalls.length, 2);
    assert.equal(indirectCalls[0].buf, out.phase1.indirectBuffer);

    // Verify full two-phase tile batch indirect pass (Phase 1 slot gate -> Phase 1 draw -> Hi-Z -> Phase 2 disocclusion -> Phase 2 draw) + cleanup
    const { executeTwoPhaseTileBatchIndirect, destroySceneRendererResources } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSceneRendererGpuCulling.js");
    const phaseCalls = [];
    const tilePassEncoder = {
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      drawIndexedIndirect(buf, offset) {
        phaseCalls.push({ buf, offset });
      },
    };
    const srcIndBuf = device.createBuffer({
      label: "SrcIndirect",
      size: 64,
      usage: 0x18c,
    });
    const twoPhaseCtx = {
      ...context,
      _currentCommandEncoder: device.createCommandEncoder(),
      _depthSampleableView: depthTex.createView(),
      currentRenderPassEncoder: tilePassEncoder,
      endCurrentRenderPass() {},
      uniformState: {
        viewProjection: Matrix4.toArray(Matrix4.IDENTITY),
        currentFrustum: { x: 0.1, y: 1000.0 },
        frameState: { frameNumber: 5 },
      },
      indirectDrawManager: {
        indexed: true,
        indirectBuffer: srcIndBuf,
        strideInBytes: 20,
        beginFrame() {},
        submitBatch: () => 0,
        flush() {},
      },
    };
    renderer._lastContext = twoPhaseCtx;
    renderer._resumeScenePass = () => {};
    const ranTwoPhase = executeTwoPhaseTileBatchIndirect(
      renderer,
      { near: 0.1, far: 1000.0 },
      cmds.map((c) => ({
        ...c,
        boundingVolume: { center: new Cartesian3(0, 0, -25), radius: 2.0 },
      })),
      2,
      { frameState: { passes: {} } },
      twoPhaseCtx,
      {},
    );
    assert.equal(ranTwoPhase, true);
    assert.equal(
      phaseCalls.length,
      4,
      "Expected 2 Phase-1 slot-gated draws + 2 Phase-2 disocclusion draws",
    );
    assert.notEqual(
      phaseCalls[0].buf,
      phaseCalls[2].buf,
      "Phase 1 and Phase 2 must replay distinct slot-gated indirect buffers",
    );
    const { getOrCreateTwoPhaseTileHiZDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUSceneRendererGpuCulling.js");
    const { getOrCreateWebGPUHiZDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUHiZOcclusionDispatcher.js");
    const twoPhaseHiZ = getOrCreateTwoPhaseTileHiZDispatcher(
      renderer,
      twoPhaseCtx,
      320,
      240,
      2,
    );
    const opaqueHiZ = getOrCreateWebGPUHiZDispatcher(twoPhaseCtx);
    assert.ok(twoPhaseHiZ);
    assert.ok(opaqueHiZ);
    assert.notEqual(
      twoPhaseHiZ,
      opaqueHiZ,
      "Pass.CESIUM_3D_TILE two-phase occlusion must isolate its Hi-Z dispatcher from Pass.OPAQUE",
    );

    // Disabling two-phase occlusion and destroying renderer must clear _activeGpuFilteredIndirectBuffer
    twoPhaseCtx._activeGpuFilteredIndirectBuffer = out.phase1.indirectBuffer;
    renderer.setTwoPhaseOcclusionEnabled(false);
    assert.equal(twoPhaseCtx._activeGpuFilteredIndirectBuffer, null);
    twoPhaseCtx._activeGpuFilteredIndirectBuffer = out.phase1.indirectBuffer;
    destroySceneRendererResources(renderer);
    assert.equal(twoPhaseCtx._activeGpuFilteredIndirectBuffer, null);
    opaqueHiZ.destroy();

    // Discriminating inertness mutant for 5B.2
    const mutatedCulling = await importMutatedModule(
      "Renderer/WebGPU/WebGPUSceneRendererGpuCulling.ts",
      "if (numFrustums > 1)",
      "if (true || numFrustums > 1)",
    );
    const mutatedRenderer = new WebGPUSceneRenderer();
    mutatedRenderer.setTwoPhaseOcclusionEnabled(true);
    assert.equal(
      mutatedCulling.executeTwoPhaseTileBatchIndirect(
        mutatedRenderer,
        { near: 0.1, far: 1000.0 },
        cmds,
        2,
        { frameState: { passes: {} } },
        twoPhaseCtx,
        {},
      ),
      false,
    );
  });

  it("5B.3 dispatches WebGPURadixSortDispatcher on Gaussian splats >= 1024 and respects inertness mutant", async () => {
    const device = createRecordingDevice();
    const splatCount = 1024;
    const cache = {
      splatCount,
      layoutPacked: true,
      splatBuffer: device.createBuffer({
        label: "Splats",
        size: splatCount * 32,
        usage: 0x88,
      }),
      sortedIndexBuffer: device.createBuffer({
        label: "SortedIndices",
        size: splatCount * 4,
        usage: 0x88,
      }),
      comparatorSorts: 0,
      providedSortUploads: 0,
      supersededSortUploads: 0,
    };
    const primitive = { enableGpuRadixSort: true };
    sortGaussianSplatsForFrame(
      device,
      { device },
      primitive,
      {},
      cache,
      Matrix4.toArray(Matrix4.IDENTITY),
      Matrix4.toArray(Matrix4.IDENTITY),
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      0.1,
    );
    assert.equal(cache.gpuRadixSorts, 1);
    assert.ok(
      cache.gpuIndirectDrawArgsBuffer,
      "GPU radix sort must publish indirectDrawArgsBuffer to cache for visibleCount drawIndirect",
    );
    const WebGPUDrawCommand = (
      await import("../../../Source/Renderer/WebGPU/WebGPUDrawCommand.js")
    ).default;
    const splatCmd = new WebGPUDrawCommand({
      pipeline: { id: 1 },
      bindGroups: [],
      vertexBuffers: [],
      vertexCount: 6,
      instanceCount: splatCount,
      drawIndirectBuffer: cache.gpuIndirectDrawArgsBuffer,
      drawIndirectOffset: 0,
    });
    assert.equal(
      splatCmd.clone().drawIndirectBuffer,
      cache.gpuIndirectDrawArgsBuffer,
    );
    const { SPLAT_WGSL } =
      await import("../../../Source/Renderer/WebGPU/WebGPUGaussianSplatShader.js");
    assert.ok(
      SPLAT_WGSL.includes("splatIdx == 0xffffffffu"),
      "Gaussian splat VS must discard 0xffffffffu culled tail sentinel",
    );
    assert.ok(
      device._computeDispatches.some(
        (d) => d.entryPoint === "preprocessGaussianSplats",
      ),
    );
    assert.ok(
      device._computeDispatches.some(
        (d) => d.entryPoint === "scatterRadixPass",
      ),
    );

    // Inertness mutant: gating off gpuRequested must skip GPU radix sort.
    const mutatedMod = await importMutatedModule(
      "Renderer/WebGPU/WebGPUGaussianSplatDataAndSort.ts",
      "primFlags.enableGpuRadixSort === true",
      "false && primFlags.enableGpuRadixSort === true",
    );
    const mutatedDevice = createRecordingDevice();
    const mutatedCache = {
      ...cache,
      gpuRadixSorts: 0,
      radixSortDispatcher: null,
    };
    mutatedMod.sortGaussianSplatsForFrame(
      mutatedDevice,
      { device: mutatedDevice },
      primitive,
      {},
      mutatedCache,
      Matrix4.toArray(Matrix4.IDENTITY),
      Matrix4.toArray(Matrix4.IDENTITY),
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      0.1,
    );
    assert.equal(mutatedCache.gpuRadixSorts, 0);

    // An absent or false enableGpuRadixSort keeps the CPU sort order: no
    // compute dispatch and no indirect draw arguments.
    for (const offPrimitive of [{}, { enableGpuRadixSort: false }]) {
      const offDevice = createRecordingDevice();
      const offCache = {
        ...cache,
        gpuRadixSorts: 0,
        radixSortDispatcher: null,
        gpuIndirectDrawArgsBuffer: null,
      };
      sortGaussianSplatsForFrame(
        offDevice,
        { device: offDevice },
        offPrimitive,
        {},
        offCache,
        Matrix4.toArray(Matrix4.IDENTITY),
        Matrix4.toArray(Matrix4.IDENTITY),
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: 0 },
        0.1,
      );
      assert.equal(offCache.gpuRadixSorts, 0);
      assert.equal(offCache.gpuIndirectDrawArgsBuffer, null);
      assert.equal(offDevice._computeDispatches.length, 0);
    }
  });

  it("5B.4 dispatches WebGPUModelDeformDispatcher for > 8 morph targets or model.enableComputeDeform (plus inertness mutant)", async () => {
    const { WebGPUModelDeformDispatcher } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelDeformDispatcher.js");
    const device = createRecordingDevice();
    const disp = new WebGPUModelDeformDispatcher(device);
    const handle = disp.createPrimitiveResources({
      vertexCount: 4,
      positions: new Float32Array(12),
      normals: new Float32Array(12),
      morphDeltas: new Float32Array(4 * 10 * 12),
      morphTargetCount: 10,
      jointCount: 0,
    });
    const enc = device.createCommandEncoder();
    assert.equal(
      disp.dispatchDeform(enc, handle, {
        morphWeights: new Float32Array(10).fill(0.25),
      }),
      true,
    );
    assert.equal(disp.getStatistics().dispatches, 1);
    assert.ok(
      device._computeDispatches.some((d) => d.entryPoint === "deformVertices"),
    );
    handle.destroy();
    disp.destroy();

    // Verify real extractPrimitiveGeometry -> prepareWebGPUModelPrimitive packs > 8 glTF morphTargets
    // into non-placeholder GPU storage, binds deformHandle.*VertexBuffer, sets tileBatchFlags.w = 1.0,
    // and fails under a discriminating inertness mutant on WebGPUModelPrimitiveResourcePrep.ts.
    const { extractPrimitiveGeometry } =
      await import("../../../Source/Scene/Model/ModelPrimitiveGeometry.js");
    const WebGPUModelPipelineCache = (
      await import("../../../Source/Renderer/WebGPU/WebGPUModelPipelineCache.js")
    ).default;
    const { prepareWebGPUModelPrimitive } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelPrimitiveResourcePrep.js");
    const { maybeRunModelPrimitiveComputeDeform } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelDeformDispatcher.js");

    const makeMorphRuntimePrim = () => {
      const morphTargets = [];
      for (let t = 0; t < 10; t++) {
        morphTargets.push({
          attributes: [
            {
              semantic: "POSITION",
              typedArray: new Float32Array(12).fill(t + 1),
            },
            { semantic: "NORMAL", typedArray: new Float32Array(12).fill(0.1) },
            { semantic: "TANGENT", typedArray: new Float32Array(12).fill(0.2) },
          ],
        });
      }
      return {
        primitive: {
          attributes: [
            {
              semantic: "POSITION",
              typedArray: new Float32Array(12),
              count: 4,
            },
            { semantic: "NORMAL", typedArray: new Float32Array(12), count: 4 },
            { semantic: "TANGENT", typedArray: new Float32Array(16), count: 4 },
          ],
          morphTargets,
        },
      };
    };
    const realGeom = extractPrimitiveGeometry(makeMorphRuntimePrim());
    assert.equal(realGeom.morphTargetCount, 10);
    assert.equal(
      realGeom.morphTargetDeltas,
      undefined,
      "extractPrimitiveGeometry populates morphTargets, never morphTargetDeltas",
    );

    const liveDevice = createRecordingDevice();
    const pipelineCache = new WebGPUModelPipelineCache(liveDevice);
    const modelCache = { primitives: {}, nodes: {} };
    const makePrepArgs = (dev, pCache, mCache, rpObj) => [
      {
        model: { opaquePass: 4, allowPicking: false },
        frameState: { passes: { render: true }, taaEnabled: true },
        pipelineWarmupOnly: false,
        context: { device: dev },
        resetTemporalHistory: false,
        preparationWork: null,
        device: dev,
        cache: mCache,
        enqueueMip: null,
        pipelineCache: pCache,
        isClassifier: false,
        modelSplitDirection: 0,
        modelSplitPositionPx: 0,
        modelColor: null,
        modelHasColor: false,
        modelColorBlend: 0,
        modelHasSilhouette: false,
        modelMatrix: Matrix4.IDENTITY,
      },
      {
        nodeIdx: 0,
        runtimeNode: { morphWeights: new Float32Array(10).fill(0.2) },
        prims: [rpObj],
        nodeModelMatrix: Matrix4.IDENTITY,
        project2DActive: false,
        project2DNodeWorld: null,
        hasSkinning: false,
        nodeJointBuffer: pCache.defaultJointBuffer,
        nodePrevJointBuffer: pCache.defaultJointBuffer,
        hasInstancing: false,
        instanceBuffer: pCache.defaultInstancingBuffer,
        instanceCount: 1,
        prevNodeModelMatrixForPack: Matrix4.IDENTITY,
      },
      0,
    ];

    const prep = prepareWebGPUModelPrimitive(
      ...makePrepArgs(
        liveDevice,
        pipelineCache,
        modelCache,
        makeMorphRuntimePrim(),
      ),
    );
    assert.ok(prep);
    assert.equal(prep.primHasMorphTargets, false);
    assert.ok(prep.primCache.deformHandle);
    assert.ok(prep.primCache.deformHandle.morphDeltasBuffer);
    assert.equal(
      prep.primCache.deformHandle.morphDeltasBuffer.size,
      4 * 10 * 12 * 4,
      "morphDeltasBuffer must hold 4 vertices * 10 targets * 12 floats * 4 bytes",
    );
    assert.notEqual(
      prep.primCache.deformHandle.morphDeltasBuffer,
      modelCache.deformDispatcher._placeholderBuffer,
      "10-target glTF morphTargets must pack into dedicated GPU storage, never the 64-byte zero placeholder",
    );
    assert.equal(
      prep.vertexBuffers[0],
      prep.primCache.deformHandle.positionBuffer,
    );
    assert.equal(
      prep.primCache.materialData[179],
      1.0,
      "tileBatchFlags.w must enable compute-deformed prevPositionMC TAA velocity",
    );
    assert.ok(
      liveDevice._computeDispatches.some(
        (d) => d.entryPoint === "unpackDeformedStreams",
      ),
    );

    // Discriminating inertness mutant on WebGPUModelPrimitiveResourcePrep.ts
    const mutatedPrepMod = await importMutatedModule(
      "Renderer/WebGPU/WebGPUModelPrimitiveResourcePrep.ts",
      "computeDeformActive && !project2DActive",
      "false && computeDeformActive && !project2DActive",
    );
    const mutDev = createRecordingDevice();
    const mutPCache = new WebGPUModelPipelineCache(mutDev);
    const mutMCache = { primitives: {}, nodes: {} };
    const mutPrep = mutatedPrepMod.prepareWebGPUModelPrimitive(
      ...makePrepArgs(mutDev, mutPCache, mutMCache, makeMorphRuntimePrim()),
    );
    assert.notEqual(
      mutPrep.vertexBuffers[0],
      mutPrep.primCache.deformHandle.positionBuffer,
    );
    assert.equal(mutPrep.primCache.materialData[179], 0);

    // Discriminating inertness mutant on WebGPUModelDeformDispatcher.ts
    const mutatedDeform = await importMutatedModule(
      "Renderer/WebGPU/WebGPUModelDeformDispatcher.ts",
      "if (!enableComputeDeform)",
      "if (true || !enableComputeDeform)",
    );
    const mutatedPrimCache = {
      vertexCount: 4,
      morphTargetCount: 10,
      hasSkinningAttributes: false,
      deformHandle: null,
    };
    const mutatedActive = mutatedDeform.maybeRunModelPrimitiveComputeDeform({
      device: createRecordingDevice(),
      context: { device: createRecordingDevice() },
      model: {},
      cache: { nodes: {} },
      primCache: mutatedPrimCache,
      nodeIdx: 0,
      geometry: realGeom,
      primHasMorphTargets: true,
      primHasSkinning: false,
      morphWeights: new Float32Array(10).fill(0.2),
      resetTemporalHistory: false,
      pipelineWarmupOnly: false,
    });
    assert.equal(mutatedActive, false);
    assert.equal(mutatedPrimCache.deformHandle, null);
    prep.primCache.deformHandle.destroy();
    modelCache.deformDispatcher?.destroy();
    mutPrep.primCache.deformHandle?.destroy();
    mutMCache.deformDispatcher?.destroy();
    pipelineCache.destroy();
    mutPCache.destroy();
    void maybeRunModelPrimitiveComputeDeform;
  });

  it("5B.5 dispatches WebGPUPointCloudSplatDispatcher, emits composite draw command without duplicate quad draw, and respects inertness mutant", async () => {
    const { isWebGPUPointCloudReady } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPointCloudRenderer.js");
    const device = createRecordingDevice();
    const commandList = [];
    const pointCloud = {
      enableAtomicSplatting: true,
      _pointsLength: 4,
      _parsedContent: {
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
        colors: new Uint8Array([
          255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255,
        ]),
      },
      modelMatrix: Matrix4.IDENTITY,
    };
    const context = {
      device,
      resourceGeneration: 1,
      drawingBufferWidth: 320,
      drawingBufferHeight: 240,
      scenePipelineFormat: "rgba16float",
      uniformState: {
        view: Matrix4.IDENTITY,
        projection: Matrix4.IDENTITY,
        cameraPosition: new Cartesian3(0, 0, 10),
        currentFrustum: { x: 0.1, y: 1000.0 },
      },
    };
    updateWebGPUPointCloud(pointCloud, {
      context,
      frameNumber: 1,
      commandList,
      taaEnabled: false,
    });
    const pcCache = pointCloud._webgpuCache;
    assert.ok(pcCache.atomicSplatOutput);
    assert.ok(pcCache.atomicSplatCompositeCommand);
    assert.equal(commandList.length, 1);
    assert.equal(commandList[0], pcCache.atomicSplatCompositeCommand);
    assert.equal(
      pcCache.command,
      null,
      "Atomic splat composite path must not also emit duplicate instanced-quad command",
    );
    assert.equal(isWebGPUPointCloudReady(pointCloud), true);
    assert.equal(pcCache.atomicSplatDispatches, 1);
    assert.ok(
      device._computeDispatches.some(
        (d) => d.entryPoint === "splatPointsDepth",
      ),
    );
    assert.ok(
      device._computeDispatches.some(
        (d) => d.entryPoint === "resolvePointCloudSplats",
      ),
    );
    destroyWebGPUPointCloudResources(pointCloud);

    // Discriminating inertness mutant for 5B.5
    const mutatedPc = await importMutatedModule(
      "Renderer/WebGPU/WebGPUPointCloudRenderer.ts",
      "pointCloud.enableAtomicSplatting === true",
      "false && pointCloud.enableAtomicSplatting === true",
    );
    const mutatedCloud = {
      ...pointCloud,
      _webgpuCache: undefined,
    };
    const mutatedCommands = [];
    mutatedPc.updateWebGPUPointCloud(mutatedCloud, {
      context: { ...context, device: createRecordingDevice() },
      frameNumber: 1,
      commandList: mutatedCommands,
      taaEnabled: false,
    });
    assert.equal(
      mutatedCloud._webgpuCache.atomicSplatCompositeCommand,
      undefined,
    );
    mutatedPc.destroyWebGPUPointCloudResources(mutatedCloud);
  });

  it("5B.6 emits compiled TileStyleWGSL evaluators inside MetadataWGSLPipelineStage.generateMetadataWGSL (plus inertness mutant)", async () => {
    const styleEngine = new Cesium3DTileStyleEngine();
    styleEngine.style = new Cesium3DTileStyle({
      show: "${height} > 25.0",
      color: "color('cyan', 0.8)",
    });

    const mockModel = {
      _content: { _tileset: { _styleEngine: styleEngine } },
      structuralMetadata: {
        propertyAttributes: [
          {
            properties: {
              height: {
                attribute: "_HEIGHT",
                classProperty: {
                  id: "height",
                  type: "SCALAR",
                  valueType: "FLOAT32",
                  componentType: "FLOAT32",
                  hasValueTransform: false,
                },
              },
            },
          },
        ],
      },
    };
    const mockPrimitive = {
      attributes: [
        {
          semantic: undefined,
          name: "_HEIGHT",
          type: "SCALAR",
          count: 2,
          typedArray: new Float32Array([10, 40]),
        },
      ],
      propertyAttributeIds: [0],
      propertyTextureIds: [],
      featureIds: [],
    };

    const res = MetadataWGSLPipelineStage.generateMetadataWGSL(
      mockModel,
      mockPrimitive,
    );
    assert.ok(res && res.wgsl.includes("fn evaluateTileStyleShow"));
    assert.ok(res.wgsl.includes("fn evaluateTileStyleColor"));
    assert.ok(res.wgsl.includes("fn applyMetadataTileStyle"));

    // Verify parameterized $param O(1) uniform packing into MaterialUniforms without shader rebuild
    const { packActiveWgslTileStyleUniforms } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelMaterialAndLightPack.js");
    const {
      resolveWebGPUModelMetadata,
      getWebGPUModelMetadataCacheDiagnostics,
      resetWebGPUModelMetadataCacheForSpecs,
    } =
      await import("../../../Source/Renderer/WebGPU/WebGPUModelMetadataCache.js");
    resetWebGPUModelMetadataCacheForSpecs();
    styleEngine.style = {
      style: {
        show: "${height} > $minH",
        color: "color('cyan', 0.8)",
      },
      _ready: true,
    };
    styleEngine.getCompiledWgslStyle(
      [{ propertyId: "height", fieldName: "height", wgslType: "f32" }],
      { minH: 20.0 },
    );
    const d1 = resolveWebGPUModelMetadata(mockModel, mockPrimitive);
    assert.ok(d1.metadataWGSL.includes("applyMetadataTileStyle"));
    assert.ok(
      typeof d1.wgslStyleSchemaKey === "string" &&
        d1.wgslStyleSchemaKey.length > 0,
    );
    const buildsAfterInit =
      getWebGPUModelMetadataCacheDiagnostics().codegenBuildCount;
    styleEngine.updateWgslStyleParameters({ minH: 42.5 });
    resolveWebGPUModelMetadata(mockModel, mockPrimitive);
    assert.equal(
      getWebGPUModelMetadataCacheDiagnostics().codegenBuildCount,
      buildsAfterInit,
      "$param updates must not trigger WGSL codegen rebuild",
    );
    const matData = new Float32Array(192);
    assert.equal(
      packActiveWgslTileStyleUniforms(
        mockModel,
        matData,
        d1.wgslStyleSchemaKey,
      ),
      true,
    );
    assert.equal(
      matData[178],
      2.0,
      "tileBatchFlags.z must be 2.0 when $param or non-table metadata owns WGSL style evaluation",
    );
    assert.equal(matData[120], 42.5, "_pad_se0.x must carry $minH uniform");
    assert.equal(
      packActiveWgslTileStyleUniforms(mockModel, new Float32Array(192), "miss"),
      false,
      "mismatched schemaKey must not bind another primitive's compiled WGSL style",
    );

    // Verify property-table-only (usesNonTableMetadata === false) $param style ALSO sets tileBatchFlags.z === 2.0 via compiled.uniformSlots
    const tableOnlyEngine = new Cesium3DTileStyleEngine();
    tableOnlyEngine.style = {
      style: {
        show: "${floors} >= $minFloors",
        color: "color('orange', $opacity)",
      },
      _ready: true,
    };
    const compiledTableParam = tableOnlyEngine.getCompiledWgslStyle(
      [{ propertyId: "floors", fieldName: "floors", wgslType: "f32" }],
      { minFloors: 5.0, opacity: 0.65 },
    );
    assert.ok(compiledTableParam.uniformSlots.size === 2);
    compiledTableParam.usesNonTableMetadata = false;
    const tableParamMat = new Float32Array(192);
    assert.equal(
      packActiveWgslTileStyleUniforms(
        { _styleEngine: tableOnlyEngine },
        tableParamMat,
        "floors:floors:f32|",
      ),
      true,
    );
    assert.equal(
      tableParamMat[178],
      2.0,
      "property-table $param style (usesNonTableMetadata === false, uniformSlots.size > 0) must set tileBatchFlags.z === 2.0",
    );
    assert.ok(Math.abs(tableParamMat[120] - 5.0) < 1e-6);
    assert.ok(Math.abs(tableParamMat[121] - 0.65) < 1e-6);

    // Reassigning a static property-table-compatible style sets tileBatchFlags.z === 1.0 (no double-styling on BatchTexture tiles)
    styleEngine.style = new Cesium3DTileStyle({
      show: "${height} > 10.0",
      color: "color('lime', 1.0)",
    });
    styleEngine.getCompiledWgslStyle([
      { propertyId: "height", fieldName: "height", wgslType: "f32" },
    ]);
    const staticTableMat = new Float32Array(192);
    assert.equal(
      packActiveWgslTileStyleUniforms(
        mockModel,
        staticTableMat,
        "height:height:f32|",
      ),
      true,
    );
    assert.equal(
      staticTableMat[178],
      1.0,
      "static non-$param table style sets tileBatchFlags.z === 1.0 so BatchTexture tiles avoid double-styling",
    );
    resolveWebGPUModelMetadata(mockModel, mockPrimitive);
    assert.equal(
      getWebGPUModelMetadataCacheDiagnostics().codegenBuildCount,
      buildsAfterInit + 1,
    );

    // Inertness mutant: disabling packActiveWgslTileStyleUniforms must leave tileBatchFlags.z === 0
    const mutatedPack = await importMutatedModule(
      "Renderer/WebGPU/WebGPUModelMaterialAndLightPack.ts",
      "if (!compiled || compiled.compilable !== true)",
      "if (true || !compiled || compiled.compilable !== true)",
    );
    const mutatedMatData = new Float32Array(192);
    assert.equal(
      mutatedPack.packActiveWgslTileStyleUniforms(mockModel, mutatedMatData),
      false,
    );
    assert.equal(mutatedMatData[178], 0);
  });

  it("5B.7 & 5B.8 route Cesium3DTileset.loadJson, GeoJsonDataSource, and CzmlDataSource through off-thread ArrayBuffer ingest + chunked YieldScheduler", async () => {
    const toExactArrayBuffer = (obj) => {
      const u8 = new TextEncoder().encode(JSON.stringify(obj));
      return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    };
    const sampleTileset = {
      asset: { version: "1.1" },
      geometricError: 64,
      root: {
        boundingVolume: { box: [0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10] },
        geometricError: 0,
      },
    };
    const dataUri = `data:application/json;base64,${Buffer.from(
      JSON.stringify(sampleTileset),
    ).toString("base64")}`;
    let arrayBufferSpyCalls = 0;
    let capturedAcceptHeader = null;
    const origFetchAb = Resource.prototype.fetchArrayBuffer;
    Resource.prototype.fetchArrayBuffer = function (...args) {
      arrayBufferSpyCalls++;
      capturedAcceptHeader = this.headers?.Accept ?? null;
      return origFetchAb.apply(this, args);
    };
    let parsedTileset;
    let defaultTileset;
    let defaultAbCalls;
    try {
      // With no options the tileset json is fetched with fetchJson, never as bytes.
      defaultTileset = await Cesium3DTileset.loadJson(dataUri);
      defaultAbCalls = arrayBufferSpyCalls;
      parsedTileset = await Cesium3DTileset.loadJson(dataUri, {
        offThreadIngest: true,
      });
    } finally {
      Resource.prototype.fetchArrayBuffer = origFetchAb;
    }
    assert.equal(defaultAbCalls, 0);
    assert.equal(defaultTileset.asset.version, "1.1");
    assert.equal(arrayBufferSpyCalls, 1);
    assert.equal(capturedAcceptHeader, "application/json,*/*;q=0.01");
    assert.equal(parsedTileset.asset.version, "1.1");

    // Plain non-Jasmine fetchJson override (no .and property) must be honored cleanly
    const customRes = new Resource({ url: dataUri });
    let customFetchJsonCalled = false;
    customRes.fetchJson = async () => {
      customFetchJsonCalled = true;
      return sampleTileset;
    };
    await Cesium3DTileset.loadJson(customRes, { offThreadIngest: true });
    assert.equal(customFetchJsonCalled, true);

    // UTF-8 byteLength check on multi-byte characters in Workers/ingest3DTileJson.js
    const hadSelf = Object.prototype.hasOwnProperty.call(globalThis, "self");
    const prevSelf = globalThis.self;
    if (!hadSelf) {
      globalThis.self = globalThis;
    }
    let _ingest3DTileJsonKernel;
    try {
      ({ _ingest3DTileJsonKernel } =
        await import("../../../Source/Workers/ingest3DTileJson.js"));
    } finally {
      if (!hadSelf) {
        delete globalThis.self;
      } else {
        globalThis.self = prevSelf;
      }
    }
    const emojiJson = JSON.stringify({
      ...sampleTileset,
      extras: { label: "🚀🌍" },
    });
    const kernelOut = _ingest3DTileJsonKernel({
      payload: emojiJson,
      includeSummary: true,
    });
    assert.equal(
      kernelOut.summary.byteLength,
      new TextEncoder().encode(emojiJson).byteLength,
    );
    assert.ok(kernelOut.summary.byteLength > emojiJson.length);

    // Discriminating inertness mutant for 5B.7
    const MutatedTileset = (
      await importMutatedModule(
        "Scene/Cesium3DTileset.js",
        "resource.fetchJson !== _defaultResourceFetchJson",
        "true || resource.fetchJson !== _defaultResourceFetchJson",
      )
    ).default;
    let mutatedAbCalls = 0;
    Resource.prototype.fetchArrayBuffer = function (...args) {
      mutatedAbCalls++;
      return origFetchAb.apply(this, args);
    };
    try {
      await MutatedTileset.loadJson(dataUri, { offThreadIngest: true });
    } finally {
      Resource.prototype.fetchArrayBuffer = origFetchAb;
    }
    assert.equal(mutatedAbCalls, 0);

    // GeoJSON chunked + ArrayBuffer ingest (LineString avoids DOM canvas PinBuilder in Node)
    const geoFeatures = [];
    for (let i = 0; i < 300; i++) {
      geoFeatures.push({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: [
            [-75.0 + i * 0.001, 40.0],
            [-74.99 + i * 0.001, 40.01],
          ],
        },
        properties: { idx: i },
      });
    }
    const geoBytes = toExactArrayBuffer({
      type: "FeatureCollection",
      features: geoFeatures,
    });
    const geoDs = await new GeoJsonDataSource().load(geoBytes, {
      chunkedIngest: true,
      budgetMs: 1,
    });
    assert.equal(geoDs.entities.values.length, 300);

    // CZML chunked + ArrayBuffer ingest
    const czmlPackets = [
      { id: "document", version: "1.0", name: "ChunkedCZML" },
    ];
    for (let i = 0; i < 280; i++) {
      czmlPackets.push({
        id: `sat-${i}`,
        position: { cartographicDegrees: [-75.0, 40.0, 1000.0 + i] },
      });
    }
    const czmlBytes = toExactArrayBuffer(czmlPackets);
    const czmlDs = await new CzmlDataSource().load(czmlBytes, {
      chunkedIngest: true,
      budgetMs: 1,
    });
    assert.equal(czmlDs.entities.values.length, 280);
    assert.equal(czmlDs.name, "ChunkedCZML");

    // Url loads of 256+ records: with no options the json comes from fetchJson
    // and is processed in one pass (the only suspension is the loading one);
    // offThreadIngest fetches bytes and processes in chunks.
    const toDataUri = (obj) =>
      `data:application/json;base64,${Buffer.from(JSON.stringify(obj)).toString("base64")}`;
    const ingestCases = [
      {
        name: "GeoJSON",
        make: () => new GeoJsonDataSource(),
        uri: toDataUri({ type: "FeatureCollection", features: geoFeatures }),
        count: 300,
      },
      {
        name: "CZML",
        make: () => new CzmlDataSource(),
        uri: toDataUri(czmlPackets),
        count: 280,
      },
    ];
    for (const ingestCase of ingestCases) {
      for (const offThreadIngest of [undefined, true]) {
        const ds = ingestCase.make();
        let suspends = 0;
        const origSuspend = ds.entities.suspendEvents;
        ds.entities.suspendEvents = function (...args) {
          suspends++;
          return origSuspend.apply(this, args);
        };
        let abCalls = 0;
        Resource.prototype.fetchArrayBuffer = function (...args) {
          abCalls++;
          return origFetchAb.apply(this, args);
        };
        try {
          await ds.load(
            ingestCase.uri,
            offThreadIngest ? { offThreadIngest, budgetMs: 1 } : undefined,
          );
        } finally {
          Resource.prototype.fetchArrayBuffer = origFetchAb;
        }
        const label = `${ingestCase.name} offThreadIngest=${offThreadIngest}`;
        assert.equal(ds.entities.values.length, ingestCase.count, label);
        assert.equal(abCalls, offThreadIngest ? 1 : 0, label);
        if (offThreadIngest) {
          assert.ok(suspends >= 2, label);
        } else {
          assert.equal(suspends, 1, label);
        }
      }
    }
    assert.ok(
      geoBytes.byteLength > 0 && czmlBytes.byteLength > 0,
      "Caller-owned ArrayBuffers must never be detached",
    );
  });

  it("5B.9 dispatches 4-stage GPU union-find EntityCluster passes and merges cluster roots in EntityClusterGPU", async () => {
    const device = createRecordingDevice();
    const ctx = { device };
    const coords = new Float32Array([
      100, 100, 0, 0, 115, 105, 0, 0, 400, 400, 0, 0,
    ]);
    const grid = await computeWebGPUEntityClusterGrid(
      ctx,
      coords,
      3,
      16,
      16,
      50,
      0,
      0,
    );
    assert.ok(grid);
    assert.equal(grid.cellClusterRoot.length, 256);
    assert.equal(grid.clusterCounts.length, 256);
    const dispatchedEntries = device._computeDispatches.map(
      (d) => d.entryPoint,
    );
    assert.deepEqual(dispatchedEntries, [
      "main",
      "initClusterUnionFind",
      "mergeClusterNeighborhood3x3",
      "compressAndAggregateClusters",
    ]);
    destroyWebGPUEntityCluster(ctx);

    // Verify EntityClusterGPU.clusterWithGrid consumes cellClusterRoot + clusterCounts
    const cellCounts = new Uint32Array(16);
    const cellRep = new Uint32Array(16).fill(0xffffffff);
    const cellClusterRoot = new Uint32Array(16).fill(0xffffffff);
    const clusterCounts = new Uint32Array(16);
    cellCounts[5] = 1;
    cellCounts[6] = 1;
    cellRep[5] = 0;
    cellRep[6] = 1;
    // GPU union-find merged cell 6 into root cell 5:
    cellClusterRoot[5] = 5;
    cellClusterRoot[6] = 5;
    clusterCounts[5] = 2;

    const fakePoints = [
      {
        coord: { x: 100, y: 100 },
        index: 0,
        clustered: false,
        collection: {
          get: () => ({ position: new Cartesian3(1000, 0, 0), id: "e0" }),
        },
      },
      {
        coord: { x: 130, y: 100 },
        index: 1,
        clustered: false,
        collection: {
          get: () => ({ position: new Cartesian3(1020, 0, 0), id: "e1" }),
        },
      },
    ];
    const clusters = EntityClusterGPU.clusterWithGrid(
      {
        _gpuGrid: {
          generation: 1,
          pointCount: 2,
          pixelRange: 50,
          gridCols: 4,
          cellCounts,
          cellRep,
          pointCellId: new Uint32Array([5, 6]),
          cellClusterRoot,
          clusterCounts,
        },
      },
      fakePoints,
      50,
      2,
    );
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].numPoints, 2);
    assert.equal(clusters[0].position.x, 1010);

    // Discriminating inertness mutant for 5B.9: when GPU union-find clusterCounts prunes a root
    // below minimumClusterSize (clusterCounts[5] = 0), GPU union-find path emits 0 clusters,
    // whereas disabling the GPU union-find branch falls back to CPU range merge and emits 1 cluster.
    const prunedClusterCounts = new Uint32Array(16);
    const baselinePruned = EntityClusterGPU.clusterWithGrid(
      {
        _gpuGrid: {
          generation: 2,
          pointCount: 2,
          pixelRange: 50,
          gridCols: 4,
          cellCounts,
          cellRep,
          pointCellId: new Uint32Array([5, 6]),
          cellClusterRoot,
          clusterCounts: prunedClusterCounts,
        },
      },
      fakePoints.map((p) => ({ ...p, clustered: false })),
      50,
      2,
    );
    assert.equal(baselinePruned.length, 0);
    const MutatedClusterGPU = (
      await importMutatedModule(
        "DataSources/EntityClusterGPU.js",
        "defined(cellClusterRoot) &&",
        "false && defined(cellClusterRoot) &&",
      )
    ).default;
    const mutatedCpuFallback = MutatedClusterGPU.clusterWithGrid(
      {
        _gpuGrid: {
          generation: 2,
          pointCount: 2,
          pixelRange: 50,
          gridCols: 4,
          cellCounts,
          cellRep,
          pointCellId: new Uint32Array([5, 6]),
          cellClusterRoot,
          clusterCounts: prunedClusterCounts,
        },
      },
      fakePoints.map((p) => ({ ...p, clustered: false })),
      50,
      2,
    );
    assert.equal(mutatedCpuFallback.length, 1);

    // Multi-cluster-per-root test (R2-B4): 5 points at (40, 10..14) in cell 0
    // plus 1 bridge point at (62, 10) and 19 dense points at (110, 10..14) in cell 1
    // (pixelRange = 60, minimumClusterSize = 2) must form [6, 19] with 0 abandoned points.
    const multiCollection = {
      get(idx) {
        return {
          position: new Cartesian3((idx >= 6 ? 2000 : 1000) + idx, 0, 0),
          id: `m${idx}`,
        };
      },
    };
    const multiPts = [];
    const multiPointCells = new Uint32Array(25);
    for (let i = 0; i < 5; i++) {
      multiPts.push({
        coord: { x: 40, y: 10 + i },
        index: multiPts.length,
        clustered: false,
        collection: multiCollection,
      });
      multiPointCells[i] = 0;
    }
    multiPts.push({
      coord: { x: 62, y: 10 },
      index: 5,
      clustered: false,
      collection: multiCollection,
    });
    multiPointCells[5] = 1;
    for (let i = 0; i < 19; i++) {
      const idx = 6 + i;
      multiPts.push({
        coord: { x: 110, y: 10 + (i % 5) },
        index: idx,
        clustered: false,
        collection: multiCollection,
      });
      multiPointCells[idx] = 1;
    }
    const multiCounts = new Uint32Array(16);
    multiCounts[0] = 5;
    multiCounts[1] = 20;
    const multiRep = new Uint32Array(16).fill(0xffffffff);
    multiRep[0] = 0;
    multiRep[1] = 5;
    const multiRoot = new Uint32Array(16).fill(0xffffffff);
    multiRoot[0] = 0;
    multiRoot[1] = 0;
    const multiClusterCounts = new Uint32Array(16);
    multiClusterCounts[0] = 25;
    const multiClusters = EntityClusterGPU.clusterWithGrid(
      {
        _gpuGrid: {
          generation: 3,
          pointCount: 25,
          pixelRange: 60,
          gridCols: 4,
          cellCounts: multiCounts,
          cellRep: multiRep,
          pointCellId: multiPointCells,
          cellClusterRoot: multiRoot,
          clusterCounts: multiClusterCounts,
        },
      },
      multiPts,
      60,
      2,
    );
    assert.deepEqual(
      multiClusters.map((c) => c.numPoints),
      [6, 19],
    );
    assert.equal(
      multiPts.filter((p) => !p.clustered).length,
      0,
      "All 25 points across multi-cluster merged GPU root must be claimed",
    );

    // Verify WebGPUPointPrimitiveRenderer.buildInstanceData suppresses _clusterShow = false
    const { buildInstanceData } =
      await import("../../../Source/Renderer/WebGPU/WebGPUPointPrimitiveRenderer.js");
    const mockCollection = {
      _pointPrimitivesLength: 2,
      _pointPrimitives: [
        {
          _position: new Cartesian3(6378137, 0, 0),
          _pixelSize: 8,
          _outlineWidth: 0,
          _color: { red: 1, green: 1, blue: 0, alpha: 1 },
          _outlineColor: { red: 0, green: 0, blue: 0, alpha: 1 },
          _show: true,
          _clusterShow: false,
        },
        {
          _position: new Cartesian3(6378200, 0, 0),
          _pixelSize: 8,
          _outlineWidth: 0,
          _color: { red: 1, green: 1, blue: 0, alpha: 1 },
          _outlineColor: { red: 0, green: 0, blue: 0, alpha: 1 },
          _show: true,
          _clusterShow: true,
        },
      ],
    };
    const packedPts = buildInstanceData(mockCollection);
    assert.equal(
      packedPts.instanceData[15],
      0.0,
      "_clusterShow === false must zero packed show scalar",
    );
    assert.equal(packedPts.instanceData[28 + 15], 1.0);
  });

  it("5B.10 evaluates SampledPositionProperty via PackedSampledPositionEvaluator across Linear, Lagrange, and Hermite + SampledPositionKernel Hermite/Lagrange", async (testContext) => {
    const epoch = JulianDate.fromIso8601("2026-11-22T12:00:00Z");
    const prop = new SampledPositionProperty();
    prop.forwardExtrapolationType = ExtrapolationType.HOLD;
    prop.backwardExtrapolationType = ExtrapolationType.HOLD;

    for (let k = 0; k < 10; k++) {
      const t = JulianDate.addSeconds(epoch, k * 10, new JulianDate());
      prop.addSample(
        t,
        new Cartesian3(6378137 + k * 100, k * 50, Math.sin(k * 0.4) * 500),
      );
    }

    // Off by default: the property evaluates through its SampledProperty and
    // builds no packed evaluator.
    const offTime = JulianDate.addSeconds(epoch, 35.5, new JulianDate());
    assert.equal(SampledPositionProperty.packedEvaluation, false);
    assert.deepEqual(
      prop.getValue(offTime, new Cartesian3()),
      prop._property.getValue(offTime, new Cartesian3()),
    );
    assert.equal(prop._packedEvaluator, null);
    SampledPositionProperty.packedEvaluation = true;
    testContext.after(() => {
      SampledPositionProperty.packedEvaluation = false;
    });

    for (const algo of [
      { interpolationDegree: 1, interpolationAlgorithm: LinearApproximation },
      {
        interpolationDegree: 3,
        interpolationAlgorithm: LagrangePolynomialApproximation,
      },
      {
        interpolationDegree: 3,
        interpolationAlgorithm: HermitePolynomialApproximation,
      },
    ]) {
      prop.setInterpolationOptions(algo);
      assert.equal(
        prop._packedEvaluator,
        null,
        "setInterpolationOptions must invalidate _packedEvaluator",
      );
      const queryTime = JulianDate.addSeconds(epoch, 35.5, new JulianDate());
      const fastVal = prop.getValue(queryTime, new Cartesian3());
      const refVal = prop._property.getValue(queryTime, new Cartesian3());
      assert.ok(
        prop._packedEvaluator instanceof PackedSampledPositionEvaluator,
      );
      assert.ok(Cartesian3.distance(fastVal, refVal) < 1e-6);
    }

    const batchOut = prop._packedEvaluator.evaluateBatch([0, 25, 55, 90]);
    assert.equal(batchOut.length, 12);
    assert.ok(Number.isFinite(batchOut[0]));

    // Verify SampledPositionKernel O(log K) Hermite & Lagrange modes
    for (const mode of ["linear", "hermite", "lagrange"]) {
      const fam = SampledPositionKernel.create({
        maxKeyframes: 8,
        interpolation: mode,
      });
      assert.equal(fam.interpolation, mode);
      assert.ok(fam.kernel.includes("SPK_MODE"));
      const lanes = fam.packInstance([
        { time: 0, position: new Cartesian3(0, 0, 0) },
        { time: 10, position: new Cartesian3(100, 50, 0) },
        { time: 20, position: new Cartesian3(200, 0, 0) },
        { time: 30, position: new Cartesian3(300, -50, 0) },
      ]);
      const mid = fam.sample(lanes, 15);
      assert.ok(Math.abs(mid.x - 150) < 1e-3);
    }

    // Final-interval cubic polynomial exactness check for Lagrange 4-point clamped stencil (t=25 on [0,10,20,30])
    const lagrangeFam = SampledPositionKernel.create({
      maxKeyframes: 8,
      interpolation: "lagrange",
    });
    const cubicLanes = lagrangeFam.packInstance([
      { time: 0, position: new Cartesian3(0, 0, 0) },
      { time: 10, position: new Cartesian3(1000, 0, 0) },
      { time: 20, position: new Cartesian3(8000, 0, 0) },
      { time: 30, position: new Cartesian3(27000, 0, 0) },
    ]);
    const finalIntervalSample = lagrangeFam.sample(cubicLanes, 25);
    assert.ok(
      Math.abs(finalIntervalSample.x - 15625) < 1e-2,
      `Expected cubic Lagrange 25^3=15625 on final interval, got ${finalIntervalSample.x}`,
    );

    // Discriminating inertness mutant for 5B.10
    const MutatedSampledPositionProperty = (
      await importMutatedModule(
        "DataSources/SampledPositionProperty.js",
        "if (!defined(this._packedEvaluator))",
        "if (false && !defined(this._packedEvaluator))",
      )
    ).default;
    const mProp = new MutatedSampledPositionProperty();
    // The mutant's own copy of the switch is on, so only the mutation keeps
    // the evaluator from being built.
    MutatedSampledPositionProperty.packedEvaluation = true;
    mProp.addSample(epoch, new Cartesian3(1, 2, 3));
    mProp.addSample(
      JulianDate.addSeconds(epoch, 10, new JulianDate()),
      new Cartesian3(11, 22, 33),
    );
    mProp.getValue(JulianDate.addSeconds(epoch, 5, new JulianDate()));
    assert.equal(mProp._packedEvaluator, null);
  });
});
