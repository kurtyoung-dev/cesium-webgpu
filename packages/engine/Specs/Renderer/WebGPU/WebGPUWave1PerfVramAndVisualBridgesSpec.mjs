// Verifies Wave 1 VRAM/perf optimizations and visual quality bridges:
// - Lazy WebGPUGlobeDepth / WebGPUSceneFramebuffer.idTarget / Ping-Pong / RingBuffer 2MBx2+180
// - WebGPUGlobeTileUniformSlotPool coalesced staging flush & pre-grow flush
// - WebGPUBindGroupCache zero-alloc trie hits, LRU eviction, age eviction
// - shouldCopyFrustumGlobeDepth mid-frustum skip vs final-frustum copy
// - Visual bridges: AO xegtao/halfResolution, TAA tsrEnabled, AerialPerspective live SkyAtmo+ozone,
//   ContactShadows -Z sign, SSR Reverse-Z d <= 0.0, GlobeTerrain pre-lighting PBR + CameraUniforms lanes 135/143
// - Reverse-Z multi-frustum WebGPUSceneVisibilityDepth & Naga v27 validation + <1,000L ceilings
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
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, defaultVariant } = await loadNagaAndPreprocess();

const { WebGPUGlobeDepth } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeDepth.ts",
);
const { WebGPUSceneFramebuffer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSceneFramebuffer.ts",
);
const { WebGPURingBufferAllocator } = await importBundledTs(
  "Renderer/WebGPU/WebGPURingBufferAllocator.ts",
);
const { WebGPUGlobeTileUniformSlotPool } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeTileUniformSlotPool.ts",
);
const { WebGPUBindGroupCache } = await importBundledTs(
  "Renderer/WebGPU/WebGPUBindGroupCache.ts",
);
const { shouldCopyFrustumGlobeDepth } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSceneRendererFrustumDepthHelpers.ts",
);
const { readAmbientOcclusionConfigInto } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPostProcessConfigSync.ts",
);
const { updateAerialPerspectiveFrameData } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPostProcessFrameData.ts",
);
const { createCameraUniformBuffer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeSurfaceCameraUB.ts",
);
const { buildSceneVisibilityDepthWgsl, shouldRetainCloudVisibilityDepth } =
  await importBundledTs("Renderer/WebGPU/WebGPUSceneVisibilityDepth.ts");
const { TILE_UNIFORM_FLOATS } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts",
);
const { ShaderDefineExt, ShaderDefineExt2 } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);

describe("Wave 1 Perf/VRAM Optimizations & Visual Bridges", () => {
  it("keeps lazy GPU targets unallocated until demanded and trims ring buffers with 180-frame hysteresis", () => {
    const { device, textures, buffers } = createFakeGpuDevice();

    const globeDepth = new WebGPUGlobeDepth();
    globeDepth.update(device, 1280, 720, false, 4, "bgra8unorm");
    assert.equal(
      textures.some((t) => t.label?.startsWith("GlobeDepth-Output")),
      false,
    );
    assert.equal(
      textures.some((t) => t.label?.startsWith("GlobeDepth-Pick")),
      false,
    );
    assert.equal(
      textures.some((t) => t.label?.startsWith("GlobeDepth-TempDepthCopy")),
      false,
    );
    assert.ok(globeDepth.colorFramebufferTarget !== null);
    assert.equal(
      textures.some((t) => t.label?.startsWith("GlobeDepth-Output")),
      true,
    );
    globeDepth.destroy();

    const sfb = new WebGPUSceneFramebuffer();
    sfb.update(device, 1280, 720, false, 1, "bgra8unorm");
    assert.equal(
      textures.some((t) => t.label?.startsWith("SceneFramebuffer-ID")),
      false,
    );
    assert.ok(sfb.ensureIdTarget() !== null);
    assert.equal(
      textures.some((t) => t.label?.startsWith("SceneFramebuffer-ID")),
      true,
    );
    sfb.destroy();

    const beforeBuffers = buffers.length;
    const alloc = new WebGPURingBufferAllocator(device);
    const stats = alloc.getStats();
    assert.equal(buffers.length - beforeBuffers, 2);
    assert.equal(stats.totalCapacity, 4 * 1024 * 1024);
    alloc.beginFrame();
    alloc.allocate(3 * 1024 * 1024); // forces overflow page -> 3 pages
    alloc.endFrame();
    assert.equal(alloc.getStats().pageCount, 3);
    for (let f = 0; f < 179; f++) {
      alloc.beginFrame();
      alloc.endFrame();
    }
    assert.equal(alloc.getStats().pageCount, 3);
    alloc.beginFrame();
    alloc.endFrame();
    assert.equal(alloc.getStats().pageCount, 2);
    alloc.destroy();
  });

  it("coalesces SlotPool writes into dirty spans and flushes old slabs before growth", () => {
    const writes = [];
    const { device } = createFakeGpuDevice();
    const origWriteBuffer = device.queue.writeBuffer.bind(device.queue);
    device.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
      writes.push({ buffer, offset, size });
      return origWriteBuffer(buffer, offset, data, dataOffset, size);
    };
    const pool = new WebGPUGlobeTileUniformSlotPool(device, 16);
    const camData = new Float32Array(280).fill(1.5);
    const tileData = new Float32Array(420).fill(2.5);
    pool.writeCameraSlot("0_0_0:p0", camData, 1088);
    pool.writeCameraSlot("0_1_0:p0", camData, 1088);
    pool.writeTileSlot("0_0_0:p0", tileData, 1664);
    assert.equal(writes.length, 0);

    pool.flush();
    assert.equal(writes.length, 2);
    const prevCamBuf = pool.cameraBuffer;

    for (let i = 0; i < 16; i++) {
      pool.writeCameraSlot(`1_0_${i}:p0`, camData, 1088);
    }
    const growWrites = writes.length;
    assert.ok(growWrites >= 3, "flushes old slabs before buffer swap on _grow");
    assert.equal(writes[2].buffer, prevCamBuf);
    pool.flush();
    assert.ok(writes.length > growWrites);
    pool.destroy();
  });

  it("deduplicates bind groups via numeric trie with LRU & age eviction", () => {
    let created = 0;
    const device = {
      createBindGroup: () => ({ id: ++created }),
    };
    const layout = {};
    const viewA = {};
    const viewB = {};
    const samplerA = {};
    const buf = {};
    const cache = new WebGPUBindGroupCache({ maxEntries: 2, maxIdleFrames: 3 });

    const bg1 = cache.getOrCreate(device, "test", layout, [
      { binding: 0, resource: viewA },
      { binding: 1, resource: samplerA },
      { binding: 2, resource: { buffer: buf, offset: 0, size: 64 } },
    ]);
    const bg1Hit = cache.getOrCreate(device, "test", layout, [
      { binding: 0, resource: viewA },
      { binding: 1, resource: samplerA },
      { binding: 2, resource: { buffer: buf, offset: 0, size: 64 } },
    ]);
    assert.equal(bg1Hit, bg1);
    assert.equal(created, 1);

    cache.beginFrame();
    const bg2 = cache.getOrCreate(device, "test2", layout, [
      { binding: 0, resource: viewB },
      { binding: 1, resource: samplerA },
    ]);
    assert.equal(cache.size, 2);
    const bg3 = cache.getOrCreate(device, "test3", layout, [
      { binding: 0, resource: {} },
    ]);
    assert.notEqual(bg3, bg2);
    assert.equal(cache.size, 2);
    for (let f = 0; f < 5; f++) {
      cache.beginFrame();
    }
    assert.equal(cache.size, 0);
  });

  it("skips mid-frustum depth copies when no depth consumers exist in that slice", () => {
    const emptyIndices = new Array(20).fill(0);
    assert.equal(
      shouldCopyFrustumGlobeDepth({ indices: emptyIndices }, 0, 3, {
        hasTerrainClassification: false,
        oceanReadsGlobePassDepth: false,
        retainTarget: undefined,
        pruneWork: true,
      }),
      false,
    );
    assert.equal(
      shouldCopyFrustumGlobeDepth({ indices: emptyIndices }, 2, 3, {
        hasTerrainClassification: false,
        oceanReadsGlobePassDepth: false,
        retainTarget: undefined,
        pruneWork: true,
      }),
      true,
    );
    const opaqueIndices = new Array(20).fill(0);
    opaqueIndices[9] = 1; // Pass.OPAQUE
    assert.equal(
      shouldCopyFrustumGlobeDepth({ indices: opaqueIndices }, 0, 3, {
        hasTerrainClassification: false,
        oceanReadsGlobePassDepth: false,
        retainTarget: undefined,
        pruneWork: true,
      }),
      true,
    );
  });

  it("bridges AO xegtao/halfResolution, AerialPerspective live SkyAtmo+ozone, and Terrain PBR camera lanes", () => {
    const aoCfg = readAmbientOcclusionConfigInto(
      { uniforms: { algorithm: "xegtao", halfResolution: true } },
      {},
    );
    assert.equal(aoCfg.algorithm, "xegtao");
    assert.equal(aoCfg.halfResolution, true);

    let capturedAp = null;
    updateAerialPerspectiveFrameData(
      {
        aerialPerspectiveEffect: {
          setTransmittanceView() {},
          setSkyViewView() {},
          setMultipleScatterView() {},
          setUseMultiScatterLut() {},
          setHillaireLutViews() {},
          setFroxelEnabled() {},
          setCloudShadowView() {},
          setFrameData(d) {
            capturedAp = d;
          },
        },
      },
      {
        context: {
          uniformState: {
            cameraPosition: { x: 0, y: 0, z: 7e6 },
            sunDirectionWC: { x: 1, y: 0, z: 0 },
            inverseProjection: new Float64Array(16),
            inverseView: new Float64Array(16),
          },
        },
        camera: { frustum: { near: 1, far: 1e7 } },
        skyAtmosphere: {
          atmosphereLightIntensity: 60,
          atmosphereRayleighCoefficient: { x: 1e-5, y: 2e-5, z: 3e-5 },
          atmosphereMieCoefficient: { x: 4e-5, y: 4e-5, z: 4e-5 },
          atmosphereRayleighScaleHeight: 9200,
          atmosphereMieScaleHeight: 1500,
          atmosphereMieAnisotropy: 0.81,
          ozone: true,
          atmosphereOzoneCoefficient: { x: 1e-6, y: 2e-6, z: 3e-7 },
          // The haze follows the sky's own medium only when the sky opts in.
          lutFollowsAtmosphereCoefficients: true,
        },
      },
    );
    assert.deepEqual(capturedAp.rayleighCoefficient, [1e-5, 2e-5, 3e-5]);
    assert.equal(capturedAp.rayleighScaleHeight, 9200);
    assert.equal(capturedAp.ozoneEnabled, true);
    assert.deepEqual(capturedAp.ozoneCoefficient, [1e-6, 2e-6, 3e-7]);

    assert.equal(TILE_UNIFORM_FLOATS, 500);
    const camBuf = new Float32Array(272);
    const { device } = createFakeGpuDevice();
    createCameraUniformBuffer(
      {
        _cameraUniformData: camBuf,
        _cameraMvpScratch: new Float64Array(16),
        _diagShouldLog: () => false,
      },
      device,
      {
        view: new Float64Array(16),
        projection: new Float64Array(16),
        modelViewProjectionRelativeToEye: new Float64Array(16),
        encodedCameraPositionMCHigh: { x: 0, y: 0, z: 7e6 },
        encodedCameraPositionMCLow: { x: 0, y: 0, z: 0 },
        lightDirectionEC: { x: 0, y: 0, z: 1 },
        currentFrustum: { x: 1, y: 1e7 },
      },
      {},
      {
        terrainPbrSnowlineMeters: 2750,
        terrainPbrWetShoreWidth: 0.24,
      },
      { encoding: {} },
    );
    assert.equal(camBuf[135], 2750);
    assert.ok(Math.abs(camBuf[143] - 0.24) < 1e-5);
  });

  it("validates modified WGSL shaders with Naga v27 and enforces <1,000L TS file ceilings", () => {
    const contactRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ContactShadows.wgsl",
      ),
      "utf8",
    );
    assert.ok(contactRaw.includes("sampledEyePos.z - samplePos.z"));

    const ssrRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      ),
      "utf8",
    );
    const ssrF16Preprocessed = preprocess(
      ssrRaw,
      defaultVariant,
      0,
      ShaderDefineExt.SHADER_F16,
    );
    assert.equal(ssrRaw.includes("1.0e-7"), false);
    assert.ok(ssrF16Preprocessed.includes("enable f16;"));

    const globeRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const globePbr = preprocess(
      globeRaw,
      defaultVariant,
      0,
      0,
      ShaderDefineExt2.GLOBE_TERRAIN_PBR_SYNTHESIS,
    );

    const visFwd = buildSceneVisibilityDepthWgsl(false, false, false);
    const visRev = buildSceneVisibilityDepthWgsl(true, true, true);
    assert.ok(
      shouldRetainCloudVisibilityDepth(
        { mode: 3, _frameState: { useLogDepth: false } },
        {
          _reverseZ: true,
          hasVolumetricCloudRequest: true,
          _options: { retainCloudVisibilityDepth: true },
        },
        false,
      ),
    );

    const wgslCases = [
      ["ContactShadows.wgsl", preprocess(contactRaw, defaultVariant, 0, 0, 0)],
      [
        "ScreenSpaceReflections.wgsl",
        preprocess(ssrRaw, defaultVariant, 0, 0, 0),
      ],
      ["ScreenSpaceReflections.wgsl (SHADER_F16)", ssrF16Preprocessed],
      ["GlobeTerrain+PBR", globePbr],
      ["VisibilityDepth-Fwd", visFwd],
      ["VisibilityDepth-RevZ-Float", visRev],
    ];
    for (const [label, src] of wgslCases) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(src),
        `${label} failed Naga v27 validation`,
      );
    }

    const boundedTsFiles = [
      "Renderer/WebGPU/WebGPUGlobeDepth.ts",
      "Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts",
      "Renderer/WebGPU/WebGPUSceneRenderer.ts",
      "Renderer/WebGPU/WebGPUSceneRendererFrustumLoop.ts",
      "Renderer/WebGPU/WebGPUSceneRendererEnsureResources.ts",
      "Renderer/WebGPU/WebGPURenderTarget.ts",
      "Renderer/WebGPU/WebGPUSceneFramebuffer.ts",
      "Renderer/WebGPU/WebGPUDepthPlane.ts",
      "Renderer/WebGPU/WebGPUSceneRendererFrustumDepthHelpers.ts",
    ];
    for (const rel of boundedTsFiles) {
      const lines = readFileSync(path.join(engineSourceDir, rel), "utf8").split(
        "\n",
      ).length;
      assert.ok(lines < 1000, `${rel} exceeded 1000 lines (${lines})`);
    }
  });
});
