// WebGPUWave14TechAndGpuDrivenSpec.mjs — Wave 14 tier-2 hardware capabilities, HtmlBillboardCollection, GaussianSplat LOD/RGBA8, RenderBundleManager keying, and Meshlet culling + 7 mutants.
// @purpose Verifies Wave 14 Naga v27 WGSL validation, FeatureRendererKey.HTML_BILLBOARD_COLLECTION=57/COUNT=58, runtime-gated swizzle/BC3/tier-2/WGSL-2026, HtmlBillboardCollection Canvas2D fallback, packed splat RGBA8 offset, RenderBundleManager descriptor isolation, and Meshlet compute culling.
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

const { default: BoundingSphere } = await importEngine(
  "Core/BoundingSphere.js",
);
const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Color } = await importEngine("Core/Color.js");
const { default: FeatureRendererKey } = await importEngine(
  "Renderer/FeatureRendererKey.js",
);
const { setDeviceRuntimeCapabilitiesForTest, getDeviceRuntimeCapabilities } =
  await importBundledTs("Renderer/WebGPU/WebGPUDeviceRuntimeCapabilities.ts");
const { supportsTextureComponentSwizzle, createSwizzledTextureView } =
  await importBundledTs("Renderer/WebGPU/WebGPUTextureSwizzle.ts");
const { resolveCompressed3DNoiseFormat, encodeCloudNoise3DSlicedBc3 } =
  await importBundledTs("Renderer/WebGPU/WebGPUCloudNoiseCompressed3D.ts");
const { specializeWgslSource } = await importBundledTs(
  "Renderer/WebGPU/WebGPUWgsl2026Specializer.ts",
);
const { buildProbeShGpuState, supportsAmbientProbeTier2SinglePass } =
  await importBundledTs("Renderer/WebGPU/WebGPUAmbientProbeShResources.ts");
const { updateWebGPUAmbientProbeVolume } = await importBundledTs(
  "Renderer/WebGPU/WebGPUAmbientProbeVolumeRenderer.ts",
);
const { HtmlBillboardCollection, rasterizeHtmlBillboardSurface } =
  await importBundledTs("Scene/HtmlBillboardCollection.ts");
const {
  updateWebGPUHtmlBillboardCollection,
  destroyWebGPUHtmlBillboardCollectionResources,
  getWebGPUHtmlBillboardCollectionStatistics,
} = await importBundledTs("Renderer/WebGPU/WebGPUHtmlBillboardRenderer.ts");
const { registerWave14FeatureRenderers } = await importBundledTs(
  "Renderer/WebGPU/WebGPUWave14FeatureRenderers.ts",
);
const { computeSplatEffectiveShDegree } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGaussianSplatCullingAndLod.ts",
);
const { WebGPURenderBundleManager, buildRenderBundleCacheKey } =
  await importBundledTs("Renderer/WebGPU/WebGPURenderBundleManager.ts");
const { WebGPUMeshletClusterCuller, buildMeshletClustersFromIndexedMesh } =
  await importBundledTs("Renderer/WebGPU/WebGPUMeshletClusterCuller.ts");
const { registerDeviceDepthConfig } = await importBundledTs(
  "Renderer/WebGPU/WebGPUDepthConfig.ts",
);

function createFakeGpuDevice(opts = {}) {
  const features = new Set(opts.features ?? []);
  const limits = opts.limits ?? { maxStorageTexturesPerShaderStage: 4 };
  const viewsCreated = [];
  const computePipelines = [];
  const computePasses = [];
  const renderBundles = [];
  const copiesToTexture = [];
  const writeBufferCalls = [];
  const device = {
    features,
    limits,
    queue: {
      writeBuffer(buf, offset, data) {
        writeBufferCalls.push({ buf, offset, data });
      },
      writeTexture() {},
      submit() {},
    },
    pushErrorScope() {},
    popErrorScope: async () => null,
    createShaderModule: (d) => ({ _desc: d }),
    createBindGroupLayout: (d) => ({ _desc: d }),
    createPipelineLayout: (d) => ({ _desc: d }),
    createBindGroup: (d) => ({ _desc: d }),
    createSampler: (d) => ({ _desc: d }),
    createBuffer: (d) => ({ _desc: d, destroy() {} }),
    createTexture: (d) => ({
      _desc: d,
      destroy() {},
      createView(vd) {
        viewsCreated.push(vd ?? {});
        return { _viewDesc: vd ?? {} };
      },
    }),
    createComputePipeline: (d) => {
      const p = { _desc: d };
      computePipelines.push(p);
      return p;
    },
    createRenderPipeline: (d) => ({ _desc: d }),
    createRenderBundleEncoder: (d) => {
      renderBundles.push(d);
      return {
        finish: () => ({ _bundleDesc: d }),
      };
    },
    createCommandEncoder: () => ({
      beginComputePass(d) {
        const calls = [];
        computePasses.push({ desc: d, calls });
        return {
          setPipeline(p) {
            calls.push({ op: "setPipeline", label: p?._desc?.label });
          },
          setBindGroup() {},
          dispatchWorkgroups(x, y = 1, z = 1) {
            calls.push({ op: "dispatch", x, y, z });
          },
          end() {},
        };
      },
      copyBufferToTexture(src, dst, size) {
        copiesToTexture.push({ src, dst, size });
      },
      finish() {
        return {};
      },
    }),
  };
  return {
    device,
    viewsCreated,
    computePipelines,
    computePasses,
    renderBundles,
    copiesToTexture,
    writeBufferCalls,
  };
}

describe("Wave 14 WGSL Naga validation & FeatureRendererKey invariants", () => {
  it("validates all Wave 14 on-disk WGSL shaders cleanly under naga v27", () => {
    for (const rel of [
      "Shaders/WebGPU/Compute/CloudNoiseBc3SliceEncode.wgsl",
      "Shaders/WebGPU/Compute/MeshletClusterCull.wgsl",
      "Shaders/WebGPU/Primitive/HtmlBillboard.wgsl",
      "Shaders/WebGPU/Compute/GaussianSplatPreprocess.wgsl",
    ]) {
      const src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.doesNotThrow(
        () => naga.validate_wgsl(src),
        `Naga failed on ${rel}`,
      );
      assert.ok(
        !src.includes("requires linear_indexing;") &&
          !src.includes("requires uniform_buffer_standard_layout;") &&
          !src.includes("enable subgroups;"),
        `${rel} must keep experimental directives synthesized at runtime in TS`,
      );
    }
  });

  it("assigns HTML_BILLBOARD_COLLECTION = 57 with COUNT === 60 and registers renderer", () => {
    assert.equal(FeatureRendererKey.HTML_BILLBOARD_COLLECTION, 57);
    assert.equal(FeatureRendererKey.COUNT, 60);
    const map = new Map();
    registerWave14FeatureRenderers({
      registerFeatureRenderer(k, v) {
        map.set(k, v);
      },
    });
    assert.ok(map.has(FeatureRendererKey.HTML_BILLBOARD_COLLECTION));
  });
});

describe("Wave 14A Hardware tier-2 features & runtime WGSL 2026 specializer", () => {
  it("gates texture-component-swizzle strictly by runtime cap / feature (Mutant M1)", async () => {
    const { device: noSwiz, viewsCreated: viewsNo } = createFakeGpuDevice();
    setDeviceRuntimeCapabilitiesForTest(noSwiz, {
      textureComponentSwizzle: false,
    });
    assert.equal(
      getDeviceRuntimeCapabilities(noSwiz).textureComponentSwizzle,
      false,
    );
    assert.equal(supportsTextureComponentSwizzle(noSwiz), false);
    const texNo = noSwiz.createTexture({ format: "r8unorm" });
    createSwizzledTextureView(noSwiz, texNo, { label: "v0" }, "rrr1");
    assert.equal(viewsNo[0].swizzle, undefined);

    const { device: yesSwiz, viewsCreated: viewsYes } = createFakeGpuDevice({
      features: ["texture-component-swizzle"],
    });
    assert.equal(supportsTextureComponentSwizzle(yesSwiz), true);
    const texYes = yesSwiz.createTexture({ format: "r8unorm" });
    createSwizzledTextureView(yesSwiz, texYes, { label: "v1" }, "rrr1");
    assert.equal(viewsYes[0].swizzle, "rrr1");

    // Mutant M1: stripping support gate breaks refusal on unsupported hardware
    const mutSwiz = await importMutatedModule(
      "Renderer/WebGPU/WebGPUTextureSwizzle.ts",
      /WebGPUTextureSwizzle\.ts$/,
      (s) =>
        s.replace(
          "if (supportsTextureComponentSwizzle(device) && swizzle.length === 4)",
          "if (swizzle.length === 4)",
        ),
    );
    const { device: fakeNo, viewsCreated: fakeViewsNo } = createFakeGpuDevice();
    await assert.rejects(async () => {
      const t = fakeNo.createTexture({ format: "r8unorm" });
      mutSwiz.createSwizzledTextureView(fakeNo, t, { label: "m" }, "rrr1");
      assert.equal(fakeViewsNo[0].swizzle, undefined);
    });
  });

  it("gates compressed 3D cloud noise and selects tier-2 single-pass SH relight cleanly (Mutants M2 & M3)", async () => {
    const { device: coreDev } = createFakeGpuDevice();
    assert.equal(resolveCompressed3DNoiseFormat(coreDev), null);
    assert.equal(
      encodeCloudNoise3DSlicedBc3(
        coreDev,
        coreDev.createCommandEncoder(),
        coreDev.createTexture({}),
        16,
        "core",
      ),
      null,
    );
    assert.equal(supportsAmbientProbeTier2SinglePass(coreDev), false);

    // Mutant M2: BC3 encoder bypass fails refusal on non-BC3 device
    const mutBc3 = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudNoiseCompressed3D.ts",
      /WebGPUCloudNoiseCompressed3D\.ts$/,
      (s) =>
        s.replace(
          'if (!device.features?.has?.("texture-compression-bc-sliced-3d")) {',
          "if (false) {",
        ),
    );
    await assert.rejects(async () => {
      const res = mutBc3.encodeCloudNoise3DSlicedBc3(
        coreDev,
        coreDev.createCommandEncoder(),
        coreDev.createTexture({}),
        8,
        "m",
      );
      assert.equal(res, null);
    });

    const {
      device: bc3Dev,
      computePasses: bc3Passes,
      copiesToTexture: bc3Copies,
      writeBufferCalls: bc3Writes,
    } = createFakeGpuDevice({
      features: ["texture-compression-bc-sliced-3d"],
    });
    assert.equal(resolveCompressed3DNoiseFormat(bc3Dev), "bc3-rgba-unorm");
    const bc3Res = encodeCloudNoise3DSlicedBc3(
      bc3Dev,
      bc3Dev.createCommandEncoder(),
      bc3Dev.createTexture({}),
      8,
      "noise",
    );
    assert.ok(bc3Res);
    assert.equal(bc3Res.format, "bc3-rgba-unorm");
    assert.equal(bc3Res.bytesPerRow, 256);
    assert.equal(bc3Res.bytesPerRow % 256, 0);
    assert.equal(bc3Res.compressionRatio, 4);
    assert.equal(bc3Res.mipLevelCount, 4);
    assert.equal(bc3Passes.length, 4);
    assert.equal(bc3Writes.length, 4);
    const bc3Dispatch = bc3Passes[0].calls.find((c) => c.op === "dispatch");
    assert.equal(bc3Dispatch.z, 8);
    assert.equal(bc3Copies.length, 4);
    assert.equal(bc3Copies[0].src.bytesPerRow % 256, 0);

    // Alignment mutant: unaligned bytesPerRow violates 256-byte WebGPU requirement
    const mutAlign = await importMutatedModule(
      "Renderer/WebGPU/WebGPUCloudNoiseCompressed3D.ts",
      /WebGPUCloudNoiseCompressed3D\.ts$/,
      (s) =>
        s.replace(
          "const alignedBytesPerRow0 = Math.ceil(rawBytesPerRow0 / 256) * 256;",
          "const alignedBytesPerRow0 = rawBytesPerRow0;",
        ),
    );
    await assert.rejects(async () => {
      const r = mutAlign.encodeCloudNoise3DSlicedBc3(
        bc3Dev,
        bc3Dev.createCommandEncoder(),
        bc3Dev.createTexture({}),
        8,
        "badAlign",
      );
      assert.equal(r.bytesPerRow % 256, 0);
    });

    // Tier-2 single-pass vs core 2-pass AmbientProbe relight + Mutant M3
    const { device: t2Dev, computePasses } = createFakeGpuDevice({
      features: ["texture-formats-tier2"],
      limits: { maxStorageTexturesPerShaderStage: 8 },
    });
    assert.equal(supportsAmbientProbeTier2SinglePass(t2Dev), true);
    const state = buildProbeShGpuState(t2Dev, 8);
    assert.equal(state.tier2SinglePassActive, true);
    const vol = {
      modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 6378137, 0, 0, 1],
      halfExtents: new Cartesian3(50, 50, 50),
      gridSize: 8,
      intensity: 1,
      skyWeight: 1,
      temporalHysteresis: 0,
      occlusionScale: 0.5,
      skyZenithColor: Color.BLUE,
      skyHorizonColor: Color.CYAN,
      groundAlbedo: Color.BROWN,
      computeSunElevationSin: () => 0.4,
    };
    updateWebGPUAmbientProbeVolume(vol, {
      context: {
        device: t2Dev,
        scenePipelineFormat: "rgba16float",
        depthFormat: "depth24plus-stencil8",
        sampleCount: 1,
        uniformState: {
          viewProjection: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          sunDirectionWC: new Cartesian3(1, 0, 0),
        },
      },
      camera: { positionWC: new Cartesian3(6378200, 0, 0) },
      commandList: [],
    });
    assert.equal(vol._webgpuState.computeDispatches, 1);
    assert.equal(
      computePasses[0].calls.filter((c) => c.op === "dispatch").length,
      1,
    );

    const mutT2 = await importMutatedModule(
      "Renderer/WebGPU/WebGPUAmbientProbeShResources.ts",
      /WebGPUAmbientProbeShResources\.ts$/,
      (s) =>
        s.replace("return maxStorage >= SH_TEXTURE_COUNT;", "return false;"),
    );
    await assert.rejects(async () => {
      assert.equal(mutT2.supportsAmbientProbeTier2SinglePass(t2Dev), true);
    });
  });

  it("synthesizes WGSL 2026 directives at runtime strictly when capabilities hold", () => {
    const { device } = createFakeGpuDevice({ features: ["shader-f16"] });
    const base = "@compute @workgroup_size(1) fn m() {}";
    const specialized = specializeWgslSource(
      base,
      device,
      { f16: true, linearIndexing: true, subgroups: true },
      { linearIndexing: true, subgroups: false },
    );
    assert.ok(
      specialized.appliedDirectives.includes("requires linear_indexing;"),
    );
    assert.ok(specialized.appliedDirectives.includes("enable f16;"));
    assert.ok(!specialized.appliedDirectives.includes("enable subgroups;"));
    assert.ok(
      specialized.code.startsWith("requires linear_indexing;\nenable f16;"),
    );
  });
});

describe("Wave 14B HtmlBillboardCollection WebGPU & Canvas2D fallback (Mutant M4)", () => {
  it("rasterizes deterministic Canvas2D/vector fallback & emits Pass.TRANSLUCENT with _shaderCode undefined", () => {
    const col = new HtmlBillboardCollection();
    const entry = col.add({
      position: new Cartesian3(6378137, 0, 0),
      text: "SECTOR-14",
      width: 160,
      height: 48,
    });
    const surf = rasterizeHtmlBillboardSurface(entry);
    assert.equal(surf.width, 160);
    assert.equal(surf.height, 48);
    assert.equal(surf.data.length, 160 * 48 * 4);
    assert.ok(surf.data.some((v) => v > 0));

    const { device } = createFakeGpuDevice();
    registerDeviceDepthConfig(device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const cmdList = [];
    updateWebGPUHtmlBillboardCollection(col, {
      context: {
        device,
        drawingBufferWidth: 1024,
        drawingBufferHeight: 768,
        scenePipelineFormat: "rgba16float",
        depthFormat: "depth32float-stencil8",
        msaaSamples: 1,
        uniformState: {
          viewProjection: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        },
      },
      camera: { positionWC: new Cartesian3(6378200, 0, 0) },
      commandList: cmdList,
    });
    assert.equal(cmdList.length, 1);
    assert.equal(cmdList[0]._shaderCode, undefined);
    const stats = getWebGPUHtmlBillboardCollectionStatistics(col);
    assert.equal(stats.activeSlots, 1);
    assert.equal(stats.drawCalls, 1);
    destroyWebGPUHtmlBillboardCollectionResources(col);
    assert.equal(
      getWebGPUHtmlBillboardCollectionStatistics(col).activeSlots,
      0,
    );

    // Mutant M4 check: collection remains strictly backend-agnostic
    const sceneSrc = readFileSync(
      path.join(engineSourceDir, "Scene/HtmlBillboardCollection.ts"),
      "utf8",
    );
    assert.ok(
      !sceneSrc.includes("Renderer/WebGPU/") && !sceneSrc.includes("isWebGPU"),
    );
  });
});

describe("Wave 14C & 14D Gaussian Splat packed RGBA fix, BundleManager keying & Meshlet culling (Mutants M5..M7)", () => {
  it("reads RGBA8 from packed WASM splats[base + 7u] (Mutant M5) and attenuates far SH degree", () => {
    const wgsl = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/GaussianSplatPreprocess.wgsl",
      ),
      "utf8",
    );
    const m = wgsl.match(/let rgba\s*=\s*splats\[base \+ (\d+)u\];/);
    assert.ok(m, "Expected indexed packed splat RGBA read");
    const rgbaWordOffset = Number(m[1]);
    assert.equal(rgbaWordOffset, 7);

    // Decode a real 32-byte WASM splat record (word 3 = 0u unused, word 7 = RGBA8 [255, 128, 64, 255])
    const packedSplat = new Uint32Array(8);
    const f32View = new Float32Array(packedSplat.buffer);
    f32View[0] = 1.0;
    f32View[1] = 2.0;
    f32View[2] = 3.0;
    packedSplat[3] = 0;
    packedSplat[7] = (255 << 24) | (64 << 16) | (128 << 8) | 255;
    const decodeAlpha = (wordOffset) =>
      ((packedSplat[wordOffset] >>> 24) & 0xff) / 255.0;
    assert.equal(decodeAlpha(rgbaWordOffset), 1.0);
    assert.equal(decodeAlpha(3), 0.0);

    assert.equal(computeSplatEffectiveShDegree(3, 10, 5), 3);
    assert.equal(computeSplatEffectiveShDegree(3, 35, 5), 2);
    assert.equal(computeSplatEffectiveShDegree(3, 65, 5), 1);
    assert.equal(computeSplatEffectiveShDegree(3, 130, 5), 0);
  });

  it("isolates RenderBundle cache keys by full attachment descriptor incl. readOnly flags & fixes double _statEphemeral++ (Mutant M6)", async () => {
    const { device, renderBundles } = createFakeGpuDevice();
    const mgr = new WebGPURenderBundleManager(device);
    const descRw = {
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth24plus-stencil8",
      sampleCount: 1,
      depthReadOnly: false,
      stencilReadOnly: false,
    };
    const descDro = {
      colorFormats: ["rgba16float"],
      depthStencilFormat: "depth24plus-stencil8",
      sampleCount: 1,
      depthReadOnly: true,
      stencilReadOnly: true,
    };
    const k1 = buildRenderBundleCacheKey("terrain_0", descRw);
    const k2 = buildRenderBundleCacheKey("terrain_0", descDro);
    const k3 = buildRenderBundleCacheKey("terrain_0", {
      colorFormats: ["bgra8unorm"],
      depthStencilFormat: "depth32float-stencil8",
      sampleCount: 4,
    });
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);
    const b1 = mgr.getOrCreate("terrain_0", descRw, () => 2);
    const b2 = mgr.getOrCreate("terrain_0", descDro, () => 3);
    assert.notEqual(b1, b2);
    assert.equal(renderBundles[0].depthReadOnly, false);
    assert.equal(renderBundles[1].depthReadOnly, true);
    assert.equal(renderBundles[1].stencilReadOnly, true);
    assert.equal(mgr.has("terrain_0", descRw), true);
    assert.equal(mgr.has("terrain_0", descDro), true);
    assert.equal(mgr.statistics.cacheSize, 2);
    mgr.invalidate("terrain_0", descDro);
    assert.equal(mgr.has("terrain_0", descRw), true);
    assert.equal(mgr.has("terrain_0", descDro), false);
    mgr.getOrCreate("terrain_0", descDro, () => 3);
    assert.equal(mgr.statistics.cacheSize, 2);

    mgr.freeze();
    mgr.getOrCreate(
      "ephemeral_tile",
      {
        colorFormats: ["rgba16float"],
        depthStencilFormat: "depth24plus-stencil8",
        sampleCount: 1,
      },
      () => 1,
    );
    assert.equal(mgr.statistics.ephemeralBuilds, 1);

    // Mutant M6: dropping depthReadOnly/stencilReadOnly from key collapses read-only onto read-write
    const mutMgrMod = await importMutatedModule(
      "Renderer/WebGPU/WebGPURenderBundleManager.ts",
      /WebGPURenderBundleManager\.ts$/,
      (s) =>
        s
          .replace(
            "const droPart = descriptor.depthReadOnly ? 1 : 0;",
            "const droPart = 0;",
          )
          .replace(
            "const sroPart = descriptor.stencilReadOnly ? 1 : 0;",
            "const sroPart = 0;",
          ),
    );
    const mutMgr = new mutMgrMod.WebGPURenderBundleManager(device);
    await assert.rejects(async () => {
      mutMgr.getOrCreate("terrain_0", descRw, () => 2);
      mutMgr.getOrCreate("terrain_0", descDro, () => 3);
      assert.equal(mutMgr.statistics.cacheSize, 2);
    });
  });

  it("partitions indexed geometry into <= 64-triangle meshlets and dispatches compute cull (Mutant M7)", async () => {
    const positions = new Float32Array(130 * 3 * 3);
    const indices = new Uint16Array(130 * 3);
    for (let t = 0; t < 130; t++) {
      const baseV = t * 3;
      positions[baseV * 3 + 0] = t;
      positions[baseV * 3 + 1] = 0;
      positions[baseV * 3 + 2] = 0;
      positions[baseV * 3 + 3] = t + 0.5;
      positions[baseV * 3 + 4] = 1;
      positions[baseV * 3 + 5] = 0;
      positions[baseV * 3 + 6] = t + 1;
      positions[baseV * 3 + 7] = 0;
      positions[baseV * 3 + 8] = 0;
      indices[t * 3 + 0] = baseV;
      indices[t * 3 + 1] = baseV + 1;
      indices[t * 3 + 2] = baseV + 2;
    }
    const clusters = buildMeshletClustersFromIndexedMesh(positions, indices);
    assert.equal(clusters.length, 3);
    assert.equal(clusters[0].indexCount, 64 * 3);
    assert.equal(clusters[2].indexCount, 2 * 3);
    const sph = BoundingSphere.fromPoints([
      new Cartesian3(0, 0, 0),
      new Cartesian3(1, 1, 0),
    ]);
    assert.ok(sph.radius > 0);

    const { device, computePasses } = createFakeGpuDevice();
    const culler = new WebGPUMeshletClusterCuller(device);
    culler.uploadClusters(clusters);
    const planes = new Float32Array(24);
    for (let i = 0; i < 6; i++) {
      planes[i * 4 + 3] = 1000;
    }
    culler.dispatchCull(
      device.createCommandEncoder(),
      clusters.length,
      planes,
      [0, 0, -10],
      true,
    );
    assert.equal(culler.dispatches, 1);
    assert.equal(
      computePasses[0].calls.filter((c) => c.op === "dispatch").length,
      2,
    );
    culler.destroy();

    // Mutant M7: skipping dispatchCull fails dispatch expectation
    const mutCullMod = await importMutatedModule(
      "Renderer/WebGPU/WebGPUMeshletClusterCuller.ts",
      /WebGPUMeshletClusterCuller\.ts$/,
      (s) => s.replace("if (clusterCount <= 0 || !this._bg) {", "if (true) {"),
    );
    const fake2 = createFakeGpuDevice();
    const mCuller = new mutCullMod.WebGPUMeshletClusterCuller(fake2.device);
    mCuller.uploadClusters(clusters);
    await assert.rejects(async () => {
      mCuller.dispatchCull(
        fake2.device.createCommandEncoder(),
        clusters.length,
        planes,
        [0, 0, -10],
        true,
      );
      assert.equal(mCuller.dispatches, 1);
    });
  });
});
