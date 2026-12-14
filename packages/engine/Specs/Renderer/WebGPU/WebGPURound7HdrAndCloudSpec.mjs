// Verifies unified linear-HDR SkyAtmosphere output, J2000 Milky Way band,
// twilight LUT horizon penumbra smoothing, froxel cloud-shadow coupling, and
// legacy WebGPUShaderCache retirement in WebGPUContext.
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
const { naga, preprocess, defaultVariant } = await loadNagaAndPreprocess();

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Ellipsoid } = await importEngine("Core/Ellipsoid.js");
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: SkyAtmosphere } = await importEngine("Scene/SkyAtmosphere.js");

const { AerialPerspectiveEffect } = await importBundledTs(
  "Renderer/WebGPU/WebGPUAerialPerspectiveEffect.ts",
);
const { updateAerialPerspectiveFrameData } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPostProcessFrameData.ts",
);
const { updateWebGPUSkyAtmosphere } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSkyAtmosphereRenderer.js",
);

describe("WebGPU HDR Sky, Twilight LUT & Froxel Cloud Shadow Integration", () => {
  it("compiles SkyAtmosphere, AtmosphereLUT, AerialPerspective, and AerialPerspectiveFroxel WGSL through Naga v27", () => {
    const shaderPaths = [
      "Shaders/WebGPU/Environment/SkyAtmosphere.wgsl",
      "Shaders/WebGPU/Compute/AtmosphereLUT.wgsl",
      "Shaders/WebGPU/PostProcess/AerialPerspective.wgsl",
      "Shaders/WebGPU/Compute/AerialPerspectiveFroxel.wgsl",
    ];
    for (const rel of shaderPaths) {
      const raw = readFileSync(path.join(engineSourceDir, rel), "utf8");
      const processed = preprocess(raw, defaultVariant);
      assert.doesNotThrow(
        () => naga.validate_wgsl(processed),
        `${rel} failed Naga v27 WGSL validation`,
      );
    }
  });

  it("defaults SkyAtmosphere HDR/MilkyWay flags to off and packs them into uniformData[63] & [111]", () => {
    const defaultSky = new SkyAtmosphere(Ellipsoid.WGS84);
    assert.equal(defaultSky.linearHdrOutput, false);
    assert.equal(defaultSky.milkyWayIntensity, 0.0);

    const fake = createFakeGpuDevice();
    fake.device.createSampler = (desc) => ({ label: desc?.label ?? "sampler" });
    fake.device.queue.submit = () => {};
    const dummyView = fake.device
      .createTexture({
        label: "lut",
        size: [2, 2, 1],
        format: "rgba16float",
        usage: 4,
      })
      .createView();
    const perfMgr = {
      shouldRecomputeAtmosphereLUT: () => false,
      shouldRecomputeMoonAtmosphereLUT: () => false,
      ensureAtmosphereLUTResources: () => ({
        transmittanceView: dummyView,
        inscatterView: dummyView,
        moonTransmittanceView: dummyView,
        moonInscatterView: dummyView,
        multipleScatterView: dummyView,
        skyViewView: dummyView,
      }),
      getAtmosphereLUTResources: () => ({
        transmittanceView: dummyView,
        inscatterView: dummyView,
        moonTransmittanceView: dummyView,
        moonInscatterView: dummyView,
        multipleScatterView: dummyView,
        skyViewView: dummyView,
      }),
      getAtmosphereLUTParams: () => ({}),
      dispatchAtmosphereLUT: () => true,
      dispatchAtmosphereExtendedLUT() {},
      invalidateAtmosphereLUT() {},
      invalidateMoonAtmosphereLUT() {},
    };

    const sky = new SkyAtmosphere(Ellipsoid.WGS84);
    sky.linearHdrOutput = true;
    sky.milkyWayIntensity = 1.35;

    const frameState = {
      frameNumber: 3,
      mode: 3,
      passes: { render: true },
      sunDirectionWC: new Cartesian3(0, 1, 0),
      camera: {
        positionWC: new Cartesian3(Ellipsoid.WGS84.maximumRadius + 15000, 0, 0),
        positionCartographic: { height: 15000 },
        viewMatrix: Matrix4.IDENTITY,
        frustum: {
          near: 1,
          far: 1e7,
          left: -1,
          right: 1,
          bottom: -1,
          top: 1,
          projectionMatrix: Matrix4.IDENTITY,
        },
      },
      cullingVolume: {},
      context: {
        device: fake.device,
        presentationFormat: "bgra8unorm",
        depthFormat: "depth24plus-stencil8",
        scenePipelineFormat: "rgba16float",
        _msaaSamples: 1,
        _scenePipelineFormatGeneration: 0,
        supportsComputeShaders: true,
        uniformState: {
          view3D: Matrix4.IDENTITY,
          projection: Matrix4.IDENTITY,
          viewRotation3D: Matrix4.IDENTITY,
        },
        performanceManager: perfMgr,
      },
    };

    updateWebGPUSkyAtmosphere(sky, frameState);
    const f32 = sky._webgpuCache?.uniformData;
    assert.ok(f32);
    assert.equal(f32[63], 1.0);
    assert.ok(Math.abs(f32[111] - 1.35) < 1e-6);

    const skyWgsl = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Environment/SkyAtmosphere.wgsl",
      ),
      "utf8",
    );
    assert.ok(skyWgsl.includes("SKY_LINEAR_HDR_EXPOSURE_SCALE"));
    assert.ok(skyWgsl.includes("computeMilkyWayGlow"));
  });

  it("smooths the twilight horizon penumbra in AtmosphereLUT.wgsl computeSkyView", () => {
    const lutWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Compute/AtmosphereLUT.wgsl"),
      "utf8",
    );
    const skyViewStart = lutWgsl.indexOf("fn computeSkyView");
    assert.ok(skyViewStart > 0);
    const skyViewBody = lutWgsl.slice(skyViewStart);
    assert.ok(
      skyViewBody.includes(
        "smoothstep(cosHorizon - 0.015, cosHorizon + 0.015, cosSunAtP)",
      ),
    );
    assert.ok(!skyViewBody.includes("sunEarthHit.x < 0.0"));
  });

  it("packs 84-float FroxelUniforms (cloudShadowVP + linearHdrOutput) and caches froxel bake bind group across steady frames", async () => {
    const fake = createFakeGpuDevice();
    fake.device.createRenderPipelineAsync = async (desc) =>
      fake.device.createRenderPipeline(desc);
    const createdBindGroups = [];
    const origCreateBindGroup = fake.device.createBindGroup.bind(fake.device);
    fake.device.createBindGroup = (desc) => {
      createdBindGroups.push(desc.label);
      return origCreateBindGroup(desc);
    };

    const effect = new AerialPerspectiveEffect({
      froxel: true,
      froxelMaxDistance: 40000,
    });
    effect.initialize(fake.device, 128, 128, "rgba16float");
    await Promise.resolve();

    const cloudVp = [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 10, 20, 30, 1];
    const cloudShadowTexA = fake.device.createTexture({
      label: "cloudShadowA",
      size: [4, 4],
      format: "rgba16float",
      usage: 4,
    });
    const cloudShadowTexB = fake.device.createTexture({
      label: "cloudShadowB",
      size: [4, 4],
      format: "rgba16float",
      usage: 4,
    });
    const shadowViewA = cloudShadowTexA.createView();
    const shadowViewB = cloudShadowTexB.createView();
    effect.setCloudShadowView(shadowViewA);

    effect.setFrameData({
      cameraPositionWC: [6378137, 0, 0],
      sunDirectionWC: [0, 1, 0],
      innerRadius: 6378137,
      atmosphereThickness: 111000,
      near: 1,
      far: 1e7,
      lightIntensity: 50,
      rayleighCoefficient: [5.5e-6, 13e-6, 28.4e-6],
      rayleighScaleHeight: 8000,
      mieCoefficient: [21e-6, 21e-6, 21e-6],
      mieScaleHeight: 1200,
      mieAnisotropy: 0.76,
      inverseProjection: Array.from({ length: 16 }, (...args) =>
        args[1] % 5 === 0 ? 1 : 0,
      ),
      inverseView: Array.from({ length: 16 }, (...args) =>
        args[1] % 5 === 0 ? 1 : 0,
      ),
      cloudShadowActive: true,
      cloudShadowVP: cloudVp,
      cloudShadowAbsorption: 0.08,
      cloudShadowStrength: 0.9,
      linearHdrOutput: true,
    });

    const froxelF32 = fake.bufferUploads.get(
      "AerialPerspective-Froxel-Uniforms",
    );
    assert.ok(froxelF32);
    assert.equal(froxelF32.length, 84);
    assert.equal(froxelF32[64], 1);
    assert.equal(froxelF32[76], 10);
    assert.equal(froxelF32[80], 1.0);
    assert.ok(Math.abs(froxelF32[81] - 0.08) < 1e-6);
    assert.ok(Math.abs(froxelF32[82] - 0.9) < 1e-6);
    assert.equal(froxelF32[83], 1.0);

    const srcView = fake.device
      .createTexture({
        label: "src",
        size: [128, 128],
        format: "rgba16float",
        usage: 20,
      })
      .createView();
    const depthView = fake.device
      .createTexture({
        label: "depth",
        size: [128, 128],
        format: "depth32float",
        usage: 20,
      })
      .createView();
    const sampler = fake.device.createSampler();

    const enc1 = fake.device.createCommandEncoder();
    effect.execute(enc1, srcView, depthView, sampler);
    const enc2 = fake.device.createCommandEncoder();
    effect.execute(enc2, srcView, depthView, sampler);
    const bakeBuildsBeforeSwap = createdBindGroups.filter(
      (l) => l === "AerialPerspective-Froxel-Bake-BG",
    ).length;
    assert.equal(bakeBuildsBeforeSwap, 1);

    effect.setCloudShadowView(shadowViewB);
    const enc3 = fake.device.createCommandEncoder();
    effect.execute(enc3, srcView, depthView, sampler);
    const bakeBuildsAfterSwap = createdBindGroups.filter(
      (l) => l === "AerialPerspective-Froxel-Bake-BG",
    ).length;
    assert.equal(bakeBuildsAfterSwap, 2);

    let forwardedHdr = null;
    updateAerialPerspectiveFrameData(
      {
        aerialPerspectiveEffect: {
          setTransmittanceView() {},
          setSkyViewView() {},
          setMultipleScatterView() {},
          setUseMultiScatterLut() {},
          setHillaireLutViews() {},
          setFroxelEnabled() {},
          setIntensity() {},
          setInscatterScale() {},
          setCloudShadowView() {},
          setFrameData(fd) {
            forwardedHdr = fd.linearHdrOutput;
          },
        },
      },
      {
        context: {
          uniformState: {
            cameraPosition: { x: 6378137, y: 0, z: 0 },
            sunDirectionWC: { x: 0, y: 1, z: 0 },
            inverseProjection: Array.from({ length: 16 }, () => 0),
            inverseView: Array.from({ length: 16 }, () => 0),
          },
        },
        camera: { frustum: { near: 1, far: 1e7 } },
        skyAtmosphere: { linearHdrOutput: true },
      },
    );
    assert.equal(forwardedHdr, true);
    effect.destroy();
  });

  it("removes dead WebGPUShaderCache wiring from WebGPUContext while keeping deprecated legacy modules", () => {
    const ctxSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUContext.ts"),
      "utf8",
    );
    assert.ok(!ctxSrc.includes("WebGPUShaderCache"));
    assert.ok(!ctxSrc.includes("_webgpuShaderCache"));
    assert.ok(!ctxSrc.includes('"shaderCache"'));

    const legacyCacheSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUShaderCache.ts"),
      "utf8",
    );
    const legacyBuilderSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WGSLShaderBuilder.js"),
      "utf8",
    );
    assert.ok(legacyCacheSrc.includes("@deprecated"));
    assert.ok(legacyBuilderSrc.includes("@deprecated"));
  });
});
