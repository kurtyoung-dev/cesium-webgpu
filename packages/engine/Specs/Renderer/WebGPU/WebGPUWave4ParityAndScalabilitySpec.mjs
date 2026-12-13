// WebGPUWave4ParityAndScalabilitySpec.mjs — Verifies Wave 4 deliverables:
// - Naga v27 WGSL validation of ModelPBRComplete (MODEL_HAS_VELOCITY OFF/ON + clearcoat IBL),
//   Compute/VegetationScatter, ReprojectWebMercator, GlobeTerrain + 6 Material.js wgsl: types,
//   and WebGPUPointCloudShaders (POINT_CLOUD_WGSL / POINT_CLOUD_LOD_WGSL)
// - Device invalidation bus markDeviceDestroyed suppression in WebGPURenderPipelineCache
// - WebGPUOIT MSAA=4 accumulation/resolve target allocation and teardown
// - WebGPUModelTopology frontFace CW vs omitted default
// - WebGPUPostProcessEffectRegistration runtime AO algorithm rebuild
// - WasmTilesetObbCuller OOM fallback + preCullTilesetChildrenObb skips
// - EntityVisualizerPartition constant vs dynamic partitioning
// - WebGPURenderBundleManager duplicate frameId idempotency
// - Strict < 1,000L .ts ceilings and Scene/Core/DataSources WebGPU isolation
// @status ACTIVE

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
globalThis.HTMLCanvasElement ??= class HTMLCanvasElement {};
globalThis.HTMLImageElement ??= class HTMLImageElement {};
globalThis.HTMLVideoElement ??= class HTMLVideoElement {};
globalThis.ImageBitmap ??= class ImageBitmap {};
globalThis.OffscreenCanvas ??= class OffscreenCanvas {};
const { naga } = await loadNagaAndPreprocess();

const { preprocess } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { ShaderDefine, ShaderDefineExt, ShaderDefineExt2 } =
  await importBundledTs("Renderer/WebGPU/WebGPUShaderDefines.ts");
const { substituteClusteredLightingGroup } = await importBundledTs(
  "Renderer/WebGPU/WebGPUClusteredLightingBGL.ts",
);
const { composeModelColorShaderSource } = await importBundledTs(
  "Renderer/WebGPU/WebGPUModelShaderComposition.ts",
);
const { markDeviceDestroyed, markDeviceLost, isDeviceDestroyed } =
  await importBundledTs("Renderer/WebGPU/WebGPUDeviceInvalidationBus.ts");
const { WebGPURenderPipelineCache } = await importBundledTs(
  "Renderer/WebGPU/WebGPURenderPipelineCache.ts",
);
const { WebGPUOIT } = await importBundledTs("Renderer/WebGPU/WebGPUOIT.ts");
const { MODEL_TOPOLOGY_TRIANGLE_LIST, modelPrimitiveState } =
  await importBundledTs("Renderer/WebGPU/WebGPUModelTopology.ts");
const { registerAmbientOcclusion, rebuildAmbientOcclusion } =
  await importBundledTs(
    "Renderer/WebGPU/WebGPUPostProcessEffectRegistration.ts",
  );
const {
  buildMaterialPrelude,
  rewriteMaterialBody,
  assembleMaterialWGSLSource,
} = await importBundledTs("Renderer/WebGPU/WebGPUGlobeMaterial.ts");
const { POINT_CLOUD_WGSL, POINT_CLOUD_LOD_WGSL } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPointCloudShaders.ts",
);
const { WebGPURenderBundleManager } = await importBundledTs(
  "Renderer/WebGPU/WebGPURenderBundleManager.ts",
);
const { cullTilesetObbBatchJs, preCullTilesetChildrenObb } = await importEngine(
  "Scene/WasmTilesetObbCuller.js",
);
const { _setCesiumWasmForTest } = await importEngine("Scene/WasmLoader.js");

const { default: ClusteredLightingChunk } = await importEngine(
  "Shaders/WebGPU/chunks/structs/ClusteredLighting.js",
);
const { default: Material } = await importEngine("Scene/Material.js");
const { default: AssociativeArray } = await importEngine(
  "Core/AssociativeArray.js",
);
const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: CullingVolume } = await importEngine("Core/CullingVolume.js");
const { default: OrthographicFrustum } = await importEngine(
  "Core/OrthographicFrustum.js",
);
const { default: PerspectiveFrustum } = await importEngine(
  "Core/PerspectiveFrustum.js",
);
const { default: CallbackProperty } = await importEngine(
  "DataSources/CallbackProperty.js",
);
const { default: ConstantProperty } = await importEngine(
  "DataSources/ConstantProperty.js",
);
const { partitionVisualizerCollectionChanged } = await importEngine(
  "DataSources/EntityVisualizerPartition.js",
);

const TOUCHED_TS_CEILINGS = [
  "Renderer/WebGPU/WebGPUOIT.ts",
  "Renderer/WebGPU/WebGPUAmbientOcclusionEffect.ts",
  "Renderer/WebGPU/WebGPURenderPipelineCache.ts",
  "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
  "Renderer/WebGPU/WebGPUModelVariantStateAndGetters.ts",
  "Renderer/WebGPU/WebGPUModelIBLAndInstanceBindGroups.ts",
  "Renderer/WebGPU/WebGPUModelShaderComposition.ts",
  "Renderer/WebGPU/WebGPUPointCloudRenderer.ts",
  "Renderer/WebGPU/WebGPUPointCloudLodAndVelocity.ts",
  "Renderer/WebGPU/WebGPUPointCloudPipelinesAndBuffers.ts",
  "Renderer/WebGPU/WebGPUImageryReprojection.ts",
  "Renderer/WebGPU/WebGPUGlobeMaterial.ts",
  "Renderer/WebGPU/WebGPURenderBundleManager.ts",
  "Scene/WasmTilesetObbCuller.ts",
];

const BUNDLE_ISOLATION_FILES = [
  "Scene/WasmTilesetObbCuller.ts",
  "Scene/Model/ModelSceneGraph.js",
  "Scene/Model/MaterialPipelineStage.js",
  "Scene/SkyAtmosphere.js",
  "Scene/Globe.js",
  "DataSources/EntityVisualizerPartition.js",
  "DataSources/BillboardVisualizer.js",
  "DataSources/LabelVisualizer.js",
  "DataSources/PointVisualizer.js",
];

function validateWgsl(code, label) {
  assert.doesNotThrow(
    () => naga.validate_wgsl(code),
    `Naga validation failed for ${label}`,
  );
}

describe("Wave 4 Parity, Bugfixes & CPU Scalability", () => {
  it("validates ModelPBRComplete (MODEL_HAS_VELOCITY OFF & ON + clearcoat IBL) under Naga v27", () => {
    const modelRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
      "utf8",
    );
    assert.ok(
      modelRaw.includes("1.0 - F_cc_ibl * ccFactor"),
      "Clearcoat specular IBL base attenuation must be present",
    );

    const clChunk = substituteClusteredLightingGroup(ClusteredLightingChunk, 3);
    const fullSource = `${clChunk}\n${modelRaw}`;
    const baseLo =
      ShaderDefine.MODEL_HAS_BASE_COLOR_TEXTURE | ShaderDefine.LOG_DEPTH;

    const colorOnly = preprocess(fullSource, baseLo, 0, 0, 0);
    assert.ok(
      !colorOnly.includes("velocityVertexMain"),
      "Color shader without MODEL_HAS_VELOCITY must strip velocityVertexMain",
    );
    assert.ok(
      !colorOnly.includes("previousClipPos"),
      "Color shader without MODEL_HAS_VELOCITY must strip @location(8) previousClipPos",
    );
    validateWgsl(colorOnly, "ModelPBRComplete.wgsl (MODEL_HAS_VELOCITY OFF)");

    const velocityCode = preprocess(
      fullSource,
      baseLo,
      0,
      ShaderDefineExt.MODEL_SCENE_IBL,
      ShaderDefineExt2.MODEL_HAS_VELOCITY,
    );
    assert.ok(
      velocityCode.includes("velocityVertexMain"),
      "Velocity shader with MODEL_HAS_VELOCITY must keep velocityVertexMain",
    );
    assert.ok(
      velocityCode.includes("fragmentVelocityMain"),
      "Velocity shader with MODEL_HAS_VELOCITY must keep fragmentVelocityMain",
    );
    validateWgsl(
      velocityCode,
      "ModelPBRComplete.wgsl (MODEL_HAS_VELOCITY ON + MODEL_SCENE_IBL)",
    );

    const khrAnisoCode = preprocess(
      fullSource,
      baseLo | ShaderDefine.MODEL_HAS_KHR_TEXTURES,
      0,
      ShaderDefineExt.MODEL_SCENE_IBL,
      0,
    );
    assert.ok(
      khrAnisoCode.includes("hasValidTangent") &&
        khrAnisoCode.includes("material.anisotropyFactors.z > 0.5") &&
        khrAnisoCode.includes("tanLenSq > 1.0e-6 && bitanLenSq > 1.0e-6"),
      "ModelPBRComplete.wgsl must guard missing tangents and untextured anisotropyFactors.z",
    );
    validateWgsl(
      khrAnisoCode,
      "ModelPBRComplete.wgsl (MODEL_HAS_KHR_TEXTURES + MODEL_SCENE_IBL)",
    );

    const host = {
      _normalizeMaterialDefines: (md) => md >>> 0,
      _metadataClassHash: 0,
      _metadataPickClassHash: 0,
      _customShaderClassHash: 0,
      _splitEnabled: false,
      _modelColorEnabled: false,
      _silhouetteEnabled: false,
      _waterSceneVolumeEnabled: false,
      _metadataMatTransport: false,
      _logDepthEnabled: true,
      _metadataWGSL: "",
      _metadataPickWGSL: "",
      _customShaderWGSL: "",
    };
    const composedColor = composeModelColorShaderSource(
      host,
      0,
      ShaderDefine.LOG_DEPTH,
    );
    const composedVel = composeModelColorShaderSource(
      host,
      0,
      ShaderDefine.LOG_DEPTH,
      undefined,
      ShaderDefineExt2.MODEL_HAS_VELOCITY,
    );
    assert.notEqual(
      composedColor.moduleKey,
      composedVel.moduleKey,
      "Velocity shader composition must get a distinct moduleKey from color composition",
    );
  });

  it("validates VegetationScatter.wgsl, ReprojectWebMercator.wgsl, PointCloud shaders, and all 6 new Globe Materials under Naga v27", () => {
    const vegRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/VegetationScatter.wgsl",
      ),
      "utf8",
    );
    assert.ok(
      vegRaw.includes("originHigh.w") && vegRaw.includes("originLow.w"),
      "VegetationScatter.wgsl must read species minH/maxH scale from originHigh.w / originLow.w",
    );
    validateWgsl(preprocess(vegRaw, 0, 0, 0), "Compute/VegetationScatter.wgsl");

    const reprojectRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/ReprojectWebMercator.wgsl"),
      "utf8",
    );
    validateWgsl(
      preprocess(reprojectRaw, 0, 0, 0),
      "ReprojectWebMercator.wgsl",
    );

    validateWgsl(POINT_CLOUD_WGSL, "WebGPUPointCloudShaders POINT_CLOUD_WGSL");
    validateWgsl(
      POINT_CLOUD_LOD_WGSL,
      "WebGPUPointCloudShaders POINT_CLOUD_LOD_WGSL",
    );

    const globeRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    assert.ok(
      globeRaw.includes("+ m.emission"),
      "GlobeTerrain.wgsl must add material emission term",
    );

    for (const type of [
      Material.GridType,
      Material.StripeType,
      Material.CheckerboardType,
      Material.DotType,
      Material.RimLightingType,
      Material.FadeType,
    ]) {
      const material = Material.fromType(type);
      const built = buildMaterialPrelude(material);
      assert.ok(built, `buildMaterialPrelude must succeed for ${type}`);
      const body = rewriteMaterialBody(
        material.wgslShaderSource,
        built.uboLayout,
        built.textureNames,
      );
      const assembled = assembleMaterialWGSLSource(
        globeRaw,
        built.prelude,
        body,
      );
      const code = preprocess(
        assembled,
        ShaderDefine.MATERIAL_APPLY | ShaderDefine.LOG_DEPTH,
        0,
      );
      validateWgsl(code, `GlobeTerrain.wgsl + Material(${type})`);
      material.destroy();
    }
  });

  it("suppresses lost-device error spam on destroyed devices and wires OIT MSAA=4 + model CW frontFace", () => {
    const fake = createFakeGpuDevice();
    const device = fake.device;
    assert.equal(isDeviceDestroyed(device), false);
    markDeviceLost(device);
    markDeviceDestroyed(device);
    assert.equal(isDeviceDestroyed(device), true);

    const cache = new WebGPURenderPipelineCache(device, "wave4-test");
    const origError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(" "));
    try {
      assert.throws(() => {
        cache.getOrCreateSync("destroyed-test", {
          label: "destroyed-test",
          layout: "auto",
          vertex: { module: { label: "m" }, entryPoint: "vs" },
        });
      });
    } finally {
      console.error = origError;
    }
    assert.equal(
      errors.length,
      0,
      "Destroyed device must not emit false-alarm lost-device console.error messages",
    );

    const oit = new WebGPUOIT(null);
    oit.update(device, 128, 64, 4);
    assert.equal(oit.sampleCount, 4);
    const depthView = { label: "msaa-depth-view" };
    const pass4 = oit.getAccumulationPassDescriptor(depthView);
    assert.ok(pass4);
    assert.equal(pass4.colorAttachments.length, 2);
    assert.ok(
      pass4.colorAttachments[0].resolveTarget,
      "MSAA=4 OIT must set resolveTarget on accumulation attachment",
    );
    assert.ok(
      pass4.colorAttachments[1].resolveTarget,
      "MSAA=4 OIT must set resolveTarget on revealage attachment",
    );
    assert.equal(pass4.colorAttachments[0].storeOp, "discard");

    oit.update(device, 128, 64, 1);
    assert.equal(oit.sampleCount, 1);
    const pass1 = oit.getAccumulationPassDescriptor(depthView);
    assert.equal(pass1.colorAttachments[0].resolveTarget, undefined);
    assert.equal(pass1.colorAttachments[0].storeOp, "store");
    oit.destroy();

    const defaultState = modelPrimitiveState(
      MODEL_TOPOLOGY_TRIANGLE_LIST,
      "back",
    );
    assert.equal(defaultState.frontFace, undefined);
    const ccwState = modelPrimitiveState(
      MODEL_TOPOLOGY_TRIANGLE_LIST,
      "back",
      "ccw",
    );
    assert.equal(ccwState.frontFace, undefined);
    const cwState = modelPrimitiveState(
      MODEL_TOPOLOGY_TRIANGLE_LIST,
      "back",
      "cw",
    );
    assert.equal(cwState.frontFace, "cw");
  });

  it("rebuilds ambient occlusion runtime algorithm without error and handles WasmTilesetObbCuller OOM/skips", () => {
    const fake = createFakeGpuDevice();
    const device = fake.device;
    const host = {
      _aoEffect: null,
      _width: 64,
      _height: 64,
      _intermediateFormat: "rgba16float",
    };

    registerAmbientOcclusion(host, device, "bgra8unorm", {
      algorithm: "hbao",
      enabled: true,
    });
    const first = host._aoEffect;
    assert.ok(first);
    assert.equal(first._config.algorithm, "hbao");

    rebuildAmbientOcclusion(host, device, "bgra8unorm", {
      algorithm: "gtao",
      enabled: true,
    });
    assert.ok(host._aoEffect);
    assert.notEqual(
      host._aoEffect,
      first,
      "rebuildAmbientOcclusion must replace prior AO instance",
    );
    assert.equal(host._aoEffect._config.algorithm, "gtao");
    host._aoEffect.destroy();

    const planesRte = new Float32Array(24);
    for (let i = 0; i < 6; i++) {
      planesRte[i * 4 + 2] = -1;
      planesRte[i * 4 + 3] = 1000;
    }
    const count = 4;
    const vis = new Uint8Array(count);
    const sse = new Float32Array(count);
    const centers = new Float64Array(count * 3);
    const halfAxes = new Float32Array(count * 9);
    halfAxes[0] = 10;
    halfAxes[4] = 10;
    halfAxes[8] = 10;
    const radiiGeo = new Float32Array([10, 4, 10, 4, 10, 4, 10, 4]);
    const written = cullTilesetObbBatchJs({
      camX: 0,
      camY: 0,
      camZ: 0,
      sseDenominator: 1,
      planesRte,
      centersXyzF64: centers,
      halfAxesF32: halfAxes,
      radiiGeoErrF32: radiiGeo,
      count,
      visibilityOut: vis,
      sseOut: sse,
    });
    assert.equal(written, count);

    const insideTile = {
      _visibilityPlaneMask: CullingVolume.MASK_INSIDE,
      _tileset: { _wasmObbCullThreshold: 1 },
    };
    const untouchedChild = { _visibilityPlaneMask: 42 };
    preCullTilesetChildrenObb(insideTile, [untouchedChild, untouchedChild], {
      camera: { frustum: new PerspectiveFrustum() },
    });
    assert.equal(untouchedChild._visibilityPlaneMask, 42);

    const parentTile = {
      _visibilityPlaneMask: 1,
      _tileset: { _wasmObbCullThreshold: 1, _updatedVisibilityFrame: 7 },
    };
    preCullTilesetChildrenObb(parentTile, [untouchedChild, untouchedChild], {
      camera: { frustum: new OrthographicFrustum() },
    });
    assert.equal(untouchedChild._visibilityPlaneMask, 42);

    // Also verify OOM (basePtr === 0) WASM allocation falls back cleanly to JS
    _setCesiumWasmForTest({
      _wasm_arena_alloc: () => 0,
      obb_frustum_sse_cull_batch: () => {
        throw new Error("must not call WASM kernel on OOM basePtr === 0");
      },
    });
    const oomVis = new Uint8Array(count);
    const oomSse = new Float32Array(count);
    try {
      const oomWritten = cullTilesetObbBatchJs({
        camX: 0,
        camY: 0,
        camZ: 0,
        sseDenominator: 1,
        planesRte,
        centersXyzF64: centers,
        halfAxesF32: halfAxes,
        radiiGeoErrF32: radiiGeo,
        count,
        visibilityOut: oomVis,
        sseOut: oomSse,
      });
      assert.equal(oomWritten, count);
    } finally {
      _setCesiumWasmForTest(null);
    }
  });

  it("partitions constant vs dynamic visualizer entities and enforces beginFrame duplicate-id idempotency", () => {
    const fake = createFakeGpuDevice();
    const mgr = new WebGPURenderBundleManager(fake.device);
    mgr.beginFrame(5);
    assert.equal(mgr.statistics.currentFrame, 1);
    mgr.beginFrame(5);
    assert.equal(
      mgr.statistics.currentFrame,
      1,
      "Duplicate beginFrame(5) must be idempotent",
    );
    mgr.beginFrame(6);
    assert.equal(mgr.statistics.currentFrame, 2);
    mgr.destroy();

    const viz = {
      _items: new AssociativeArray(),
      _dynamicItems: new AssociativeArray(),
      _constantItems: new AssociativeArray(),
      _dirtyConstantItems: new AssociativeArray(),
      _cluster: undefined,
    };
    const constEntity = {
      id: "const-1",
      _position: new ConstantProperty(new Cartesian3(1, 0, 0)),
      billboard: { show: new ConstantProperty(true) },
    };
    const dynEntity = {
      id: "dyn-1",
      _position: new CallbackProperty(() => new Cartesian3(2, 0, 0), false),
      billboard: { show: new ConstantProperty(true) },
    };

    partitionVisualizerCollectionChanged(
      viz,
      "billboard",
      ["show"],
      (e) => ({ entity: e }),
      () => {},
      [constEntity, dynEntity],
      [],
      [],
    );
    assert.equal(viz._items.length, 2);
    assert.equal(viz._constantItems.length, 1);
    assert.equal(viz._dirtyConstantItems.length, 1);
    assert.equal(viz._dynamicItems.length, 1);
    assert.ok(viz._constantItems.contains("const-1"));
    assert.ok(viz._dynamicItems.contains("dyn-1"));
  });

  it("enforces < 1,000L .ts file ceilings and Scene/Core/DataSources WebGPU isolation", () => {
    for (const rel of TOUCHED_TS_CEILINGS) {
      const lines = readFileSync(path.join(engineSourceDir, rel), "utf8").split(
        /\r?\n/,
      ).length;
      assert.ok(lines < 1000, `${rel} has ${lines} lines (limit < 1000)`);
    }

    for (const rel of BUNDLE_ISOLATION_FILES) {
      const src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.ok(
        !/Renderer\/WebGPU\//.test(src),
        `${rel} must not statically import Renderer/WebGPU/`,
      );
    }
  });
});
