import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const { naga, preprocess, ShaderDefine, ShaderDefineHi } =
  await loadNagaAndPreprocess();

const { default: WebGPUContext } = await importBundledTs(
  "Renderer/WebGPU/WebGPUContext.ts",
);
const { WebGPUHiZOcclusionDispatcher } = await importBundledTs(
  "Renderer/WebGPU/WebGPUHiZOcclusionDispatcher.ts",
);
const { default: WebGPUGPUCuller, CullMode } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGPUCuller.ts",
);
const {
  createSSRTemporalFilterState,
  resolveSSRIntermediateOutputView,
  executeSSRTemporalResolve,
  destroySSRTemporalFilterState,
} = await importBundledTs("Renderer/WebGPU/WebGPUSSRTemporalFilter.ts");
const { canFuseTonemapGradeLutBlit, executeGuardedFusedDisplayTail } =
  await importEngine("Renderer/WebGPU/WebGPUPostProcessFrameFusion.js");
const { getOrCreateRealismState } = await importEngine(
  "Renderer/WebGPU/WebGPUPostProcessRealismBindings.js",
);
const {
  reprojectWebMercatorWebGPU,
  uploadAndReprojectMercatorImage,
  beginImageryReprojectionBatch,
  flushImageryReprojectionBatch,
  destroyWebGPUImageryReprojectionResources,
} = await importBundledTs("Renderer/WebGPU/WebGPUImageryReprojection.ts");
const { default: WebGPUComputeEngine } = await importBundledTs(
  "Renderer/WebGPU/WebGPUComputeEngine.ts",
);
const { WebGPUModelDeformDispatcher } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelDeformDispatcher.ts",
);
const { default: WebGPUModelMorphTargets } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelMorphTargets.js",
);
const { default: ModelRuntimePrimitive } = await importEngine(
  "Scene/Model/ModelRuntimePrimitive.js",
);
const { default: GlobeSurfaceTile } = await importEngine(
  "Scene/GlobeSurfaceTile.js",
);
const { default: TerrainState } = await importEngine("Scene/TerrainState.js");
const { default: QuadtreeTileLoadState } = await importEngine(
  "Scene/QuadtreeTileLoadState.js",
);

describe("Horizon 1A: GPU Frame-Time & Bind-Group / Pipeline Churn", () => {
  it("1. Validates ModelPBRComplete.wgsl (velocityVertexMain split) & SSRTemporalFilter.wgsl (MRT) with Naga", () => {
    const clChunk = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/chunks/structs/ClusteredLighting.wgsl",
      ),
      "utf8",
    )
      .split("__CL_GROUP__")
      .join("3");
    const modelSrc = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
      "utf8",
    );
    const modelRaw = `${clChunk}\n${modelSrc}`;
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(modelRaw, 0, 0)),
      "Naga failed ModelPBRComplete base",
    );
    assert.doesNotThrow(
      () =>
        naga.validate_wgsl(
          preprocess(
            modelRaw,
            ShaderDefine.LOG_DEPTH,
            ShaderDefineHi.MODEL_HAS_COLOR,
          ),
        ),
      "Naga failed ModelPBRComplete LOG_DEPTH+COLOR",
    );

    const vsStart = modelSrc.indexOf("fn computeCurrentVertex(");
    const vsMainStart = modelSrc.indexOf("@vertex fn vertexMain(");
    const velMainStart = modelSrc.indexOf("@vertex fn velocityVertexMain(");
    assert.ok(
      vsStart >= 0 && vsMainStart > vsStart && velMainStart > vsMainStart,
    );
    const currentBody = modelSrc.slice(vsStart, vsMainStart);
    assert.equal(currentBody.includes("previousJointMatrices"), false);
    assert.equal(currentBody.includes("previousMorphWeights"), false);
    assert.equal(currentBody.includes("previousInstanceTransforms"), false);
    const velBody = modelSrc.slice(velMainStart, velMainStart + 2500);
    assert.ok(velBody.includes("previousJointMatrices"));
    assert.ok(velBody.includes("previousMorphWeights"));
    assert.ok(velBody.includes("previousInstanceTransforms"));

    const ssrTemporal = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/SSRTemporalFilter.wgsl",
      ),
      "utf8",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(ssrTemporal),
      "SSRTemporalFilter.wgsl with fragmentMainMrt must pass Naga",
    );
    assert.ok(ssrTemporal.includes("fn fragmentMainMrt("));
  });

  it("2. WebGPUContext structural keys & O(1) size-bucketed buffer pools avoid JSON.stringify and _bindGroupCache", () => {
    const src = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUContext.ts"),
      "utf8",
    );
    assert.equal(src.includes("_bindGroupCache"), false);
    assert.equal(src.includes("JSON.stringify(descriptor)"), false);

    const fake = createFakeGpuDevice();
    const ctx = Object.create(WebGPUContext.prototype);
    ctx._device = fake.device;
    Object.defineProperty(ctx, "_isDeviceUnavailable", { value: false });
    ctx._samplerCache = new Map();
    ctx._bindGroupLayoutCache = new Map();
    ctx._bufferPool = new Map();
    ctx._bufferPoolCounts = new Map();
    ctx._uniformBufferBuckets = new Map();
    ctx._uniformBufferPool = { length: 0 };

    const s1 = ctx.getOrCreateSampler({
      minFilter: "linear",
      magFilter: "linear",
    });
    const s2 = ctx.getOrCreateSampler({
      minFilter: "linear",
      magFilter: "linear",
    });
    assert.equal(s1, s2);

    const ub1 = ctx.getUniformBuffer(100);
    assert.equal(ub1.size, 256);
    ctx.returnUniformBuffer(ub1);
    assert.equal(ctx._uniformBufferPool.length, 1);
    const ub2 = ctx.getUniformBuffer(200);
    assert.equal(ub2, ub1);
    assert.equal(ctx._uniformBufferPool.length, 0);

    const pb1 = ctx.getPooledBuffer(
      "storage",
      300,
      globalThis.GPUBufferUsage.STORAGE,
    );
    assert.equal(pb1.size, 512);
    ctx.returnPooledBuffer("storage", pb1);
    const pb2 = ctx.getPooledBuffer(
      "storage",
      400,
      globalThis.GPUBufferUsage.STORAGE,
    );
    assert.equal(pb2, pb1);
  });

  it("3. HiZOcclusionDispatcher and WebGPUGPUCuller reuse cached bind groups across steady frames", async () => {
    const fake = createFakeGpuDevice();
    fake.device.createComputePipelineAsync = async (desc) =>
      fake.device.createComputePipeline(desc);
    let createViewCount = 0;
    let createBindGroupCount = 0;
    const origCreateBg = fake.device.createBindGroup.bind(fake.device);
    fake.device.createBindGroup = (desc) => {
      createBindGroupCount++;
      return origCreateBg(desc);
    };
    const origCreateTexture = fake.device.createTexture;
    fake.device.createTexture = (desc) => {
      const tex = origCreateTexture(desc);
      const origView = tex.createView.bind(tex);
      tex.createView = (vDesc) => {
        createViewCount++;
        return origView(vDesc);
      };
      return tex;
    };

    const hiz = new WebGPUHiZOcclusionDispatcher(fake.device);
    hiz.setHiZShaderSource("/* hiz */");
    hiz.setOcclusionShaderSource("/* occ */");
    assert.equal(hiz.allocate(64, 64, 16, 4), true);

    const depthView = { label: "SceneDepthView" };
    hiz.setDepthTexture(depthView, true);
    const afterAllocBgs = createBindGroupCount;
    const afterAllocViews = createViewCount;
    const makeEncoder = () => fake.device.createCommandEncoder();

    assert.equal(hiz.buildHiZPyramid(makeEncoder(), 1), true);
    const bgsAfterFrame1 = createBindGroupCount;
    const viewsAfterFrame1 = createViewCount;
    assert.ok(bgsAfterFrame1 > afterAllocBgs);
    assert.ok(viewsAfterFrame1 > afterAllocViews);

    // Frame 2 with unchanged depthView: zero new createBindGroup or createView!
    assert.equal(hiz.buildHiZPyramid(makeEncoder(), 2), true);
    assert.equal(createBindGroupCount, bgsAfterFrame1);
    assert.equal(createViewCount, viewsAfterFrame1);
    hiz.destroy();

    const culler = new WebGPUGPUCuller(fake.device, { maxObjects: 32 });
    await culler.initialize("/* cull */");
    const cullerBgBefore = createBindGroupCount;
    culler.dispatch(makeEncoder(), 8, CullMode.VISIBILITY);
    assert.equal(createBindGroupCount, cullerBgBefore + 1);
    culler.dispatch(makeEncoder(), 12, CullMode.COUNT);
    assert.equal(createBindGroupCount, cullerBgBefore + 1);
    const extBuf = { label: "ExternalIndirect" };
    culler.dispatch(makeEncoder(), 8, CullMode.COUNT, extBuf);
    assert.equal(createBindGroupCount, cullerBgBefore + 2);
    culler.destroy();
  });

  it("4. SSRTemporalFilter runs single-pass MRT and reuses per-slot bind groups", () => {
    const fake = createFakeGpuDevice();
    let createBindGroupCount = 0;
    const origCreateBg = fake.device.createBindGroup.bind(fake.device);
    fake.device.createBindGroup = (desc) => {
      createBindGroupCount++;
      return origCreateBg(desc);
    };
    let passCount = 0;
    const enc = {
      beginRenderPass() {
        passCount++;
        return {
          setPipeline() {},
          setBindGroup() {},
          draw() {},
          end() {},
        };
      },
    };
    const state = createSSRTemporalFilterState();
    const outView = { label: "SSROut" };
    const depthView = { label: "SceneDepth" };
    resolveSSRIntermediateOutputView(fake.device, state, 64, 64, "rgba16float");
    assert.ok(state.pipelineMrt);

    executeSSRTemporalResolve(
      fake.device,
      enc,
      state,
      depthView,
      outView,
      undefined,
      undefined,
      undefined,
      0,
      0.1,
      1000,
    );
    assert.equal(passCount, 1);
    const bgsAfter1 = createBindGroupCount;

    // Frame 2 (other ping-pong slot) builds 2nd slot's BG, then frame 3 reuses 0's BG
    executeSSRTemporalResolve(
      fake.device,
      enc,
      state,
      depthView,
      outView,
      undefined,
      undefined,
      undefined,
      0,
      0.1,
      1000,
    );
    assert.equal(passCount, 2);
    executeSSRTemporalResolve(
      fake.device,
      enc,
      state,
      depthView,
      outView,
      undefined,
      undefined,
      undefined,
      0,
      0.1,
      1000,
    );
    assert.equal(passCount, 3);
    assert.equal(createBindGroupCount, bgsAfter1 + 1);
    destroySSRTemporalFilterState(state);
  });

  it("5. WebGPUPostProcessFrameFusion fuses HDR Tonemap without GradeLut and blocks GradeLut format mismatch", () => {
    const fake = createFakeGpuDevice();
    let singleCalls = 0;
    const host = {
      _device: fake.device,
      _identityColorMode: 0,
      _sampler: {},
      _tonemapStage: {
        name: "Tonemap",
        enabled: true,
        pipeline: { label: "HdrPipeline" },
        shaderModule: { label: "TonemapShader" },
        bindGroupLayout: { label: "TonemapBGL" },
        targetFormat: "rgba16float",
      },
      _colorGradingStage: null,
      _fxaaStage: null,
      _userStages: [],
      _libraryStages: [],
      _customStages: [],
      _pingView: {},
      _pongView: {},
      _executeSinglePassStage(...args) {
        const stage = args[1];
        singleCalls++;
        assert.notEqual(stage.pipeline, undefined);
      },
      _executeCopyStage() {
        assert.fail("Copy stage must not run when HDR Tonemap fuses");
      },
    };

    assert.equal(
      canFuseTonemapGradeLutBlit(host, null, null, "rgba16float", "bgra8unorm"),
      true,
    );
    const fused = executeGuardedFusedDisplayTail(
      host,
      {},
      { label: "cur" },
      { label: "dst" },
      { label: "src" },
      null,
      null,
      64,
      64,
      "rgba16float",
      "bgra8unorm",
    );
    assert.equal(fused, true);
    assert.equal(singleCalls, 1);
    // Original HDR pipeline restored after canvas target draw
    assert.equal(host._tonemapStage.pipeline.label, "HdrPipeline");
    assert.equal(host._tonemapStage._canvasTargetFormat, "bgra8unorm");

    // GradeLut active with HDR intermediate !== canvas safely refuses fusion
    const realismState = getOrCreateRealismState(
      host,
      fake.device,
      "rgba16float",
    );
    realismState.active = true;
    realismState.snapshot.gradeLutEnabled = true;
    realismState.snapshot.gradeLutIntensity = 0.5;
    assert.equal(
      canFuseTonemapGradeLutBlit(host, null, null, "rgba16float", "bgra8unorm"),
      false,
    );
  });

  it("6. WebGPUImageryReprojection single-submits per tile and batches explicit batches", () => {
    const fake = createFakeGpuDevice();
    let submits = 0;
    fake.device.queue.submit = () => {
      submits++;
    };
    fake.device.queue.copyExternalImageToTexture = () => {};
    const srcTex = fake.device.createTexture({
      size: [8, 8],
      format: "rgba8unorm",
      usage: globalThis.GPUTextureUsage.TEXTURE_BINDING,
    });

    reprojectWebMercatorWebGPU(fake.device, srcTex, 8, 8, -0.5, 0.5);
    assert.equal(submits, 1);

    submits = 0;
    uploadAndReprojectMercatorImage(fake.device, {}, 8, 8, -0.5, 0.5);
    assert.equal(submits, 1);

    submits = 0;
    beginImageryReprojectionBatch(fake.device);
    reprojectWebMercatorWebGPU(fake.device, srcTex, 8, 8, -0.5, 0.5);
    reprojectWebMercatorWebGPU(fake.device, srcTex, 8, 8, -0.2, 0.2);
    assert.equal(submits, 0);
    flushImageryReprojectionBatch(fake.device);
    assert.equal(submits, 1);

    destroyWebGPUImageryReprojectionResources(fake.device);
  });

  it("7. ModelRuntimePrimitive(nativeRendererOnly) skips legacy GLSL stages and preserves shared stages", () => {
    const fakePrim = new ModelRuntimePrimitive({
      primitive: { attributes: [], primitiveType: 4, featureIds: [] },
      node: {},
      model: {
        allowPicking: true,
        customShader: { fragmentShaderText: "void fragmentMain() {}" },
        style: undefined,
        pointCloudShading: undefined,
        imageryLayers: [{ id: 1 }],
        _enableShowOutline: false,
        hasVerticalExaggeration: true,
      },
    });
    const fakeFrameState = {
      context: { webgl2: true },
      mode: 3, // SCENE3D
      scene3DOnly: true,
      verticalExaggeration: 2.0,
    };
    fakePrim.configurePipeline(fakeFrameState, true);
    const names = fakePrim.pipelineStages.map((s) => s.name);
    assert.ok(names.includes("GeometryPipelineStage"));
    assert.ok(names.includes("MaterialPipelineStage"));
    assert.ok(names.includes("CustomShaderPipelineStage"));
    assert.ok(names.includes("AlphaPipelineStage"));
    assert.ok(names.includes("PrimitiveStatisticsPipelineStage"));
    assert.equal(names.includes("LightingPipelineStage"), false);
    assert.equal(names.includes("PickingPipelineStage"), false);
    assert.equal(names.includes("ImageryPipelineStage"), false);
  });

  it("8. Dirty-gated morph/deform uploads, ComputeEngine module cache, and Globe VA WebGPU skip work", () => {
    const fake = createFakeGpuDevice();
    let writes = 0;
    let shaderModulesCreated = 0;
    const origCreateShaderModule = fake.device.createShaderModule.bind(
      fake.device,
    );
    fake.device.createShaderModule = (desc) => {
      shaderModulesCreated++;
      return origCreateShaderModule(desc);
    };
    fake.device.queue.writeBuffer = () => {
      writes++;
    };
    const primCache = {};
    const geometry = {
      vertexCount: 4,
      morphTargetCount: 1,
      morphTargets: [{ positions: new Float32Array(12) }],
    };
    // Frame 1 creates + seeds both current & previous weight buffers cleanly (3 writes: deltas + curr + prev)
    WebGPUModelMorphTargets.ensureMorphTargetResources(
      fake.device,
      primCache,
      geometry,
      [0.25],
      false,
    );
    const writesAfterCreate = writes;
    assert.equal(writesAfterCreate, 3);
    // Frame 2 with unchanged weights uploads 0 bytes because Frame 1 initialized prev===curr
    WebGPUModelMorphTargets.ensureMorphTargetResources(
      fake.device,
      primCache,
      geometry,
      [0.25],
      false,
    );
    assert.equal(writes, writesAfterCreate);
    // Frame 3 changes weight -> writes prev + curr (2 writes)
    WebGPUModelMorphTargets.ensureMorphTargetResources(
      fake.device,
      primCache,
      geometry,
      [0.75],
      false,
    );
    assert.equal(writes, writesAfterCreate + 2);
    // Frame 4 stabilizes at 0.75 -> syncs prev once (1 write), Frame 5 -> 0 writes
    WebGPUModelMorphTargets.ensureMorphTargetResources(
      fake.device,
      primCache,
      geometry,
      [0.75],
      false,
    );
    assert.equal(writes, writesAfterCreate + 3);
    WebGPUModelMorphTargets.ensureMorphTargetResources(
      fake.device,
      primCache,
      geometry,
      [0.75],
      false,
    );
    assert.equal(writes, writesAfterCreate + 3);

    const engine = new WebGPUComputeEngine(fake.device);
    const modulesBefore = shaderModulesCreated;
    engine.createPipeline("@compute @workgroup_size(1) fn main() {}", "main");
    engine.createPipeline("@compute @workgroup_size(1) fn main() {}", "main");
    assert.equal(shaderModulesCreated, modulesBefore + 1);
    engine.destroy();

    const disp = new WebGPUModelDeformDispatcher(fake.device);
    disp.initialize("/* deform */");
    disp.destroy();

    let vaCreated = 0;
    const origCreateVA = GlobeSurfaceTile._createVertexArrayForMesh;
    GlobeSurfaceTile._createVertexArrayForMesh = () => {
      vaCreated++;
      return {};
    };
    try {
      const surfaceTile = new GlobeSurfaceTile();
      surfaceTile.mesh = {
        vertices: new Float32Array(3),
        indices: new Uint16Array(3),
        encoding: { exaggeration: 1.0, exaggerationRelativeHeight: 0.0 },
      };
      surfaceTile.terrainState = TerrainState.TRANSFORMED;
      const mockTile = {
        data: surfaceTile,
        state: QuadtreeTileLoadState.LOADING,
        renderable: false,
        upsampledFromParent: false,
        rectangle: {},
        level: 0,
        x: 0,
        y: 0,
      };
      GlobeSurfaceTile.processStateMachine(
        mockTile,
        {
          context: { isWebGPU: true },
          passes: { render: true },
          verticalExaggeration: 1.0,
          verticalExaggerationRelativeHeight: 0.0,
        },
        { ready: true, getTileDataAvailable: () => false },
        undefined,
        { length: 0 },
        undefined,
        [],
        false,
      );
      assert.equal(surfaceTile.terrainState, TerrainState.READY);
      assert.equal(surfaceTile.vertexArray, undefined);
      assert.equal(mockTile.renderable, true);
      assert.equal(vaCreated, 0);
    } finally {
      GlobeSurfaceTile._createVertexArrayForMesh = origCreateVA;
    }
  });
});
