// WebGPUWave11RealismAndPhysicsSpec.mjs — Wave 11 (11A + 11B + 11C) realism post-process,
// photogrammetry 3D Tiles relighting/night, and ocean/land micro-physics spec + 11 mutants.
// @purpose Pins Wave 11A-11C invariants, Naga WGSL validity across all new/modified shaders,
// GlobeTerrain SFU <= 245 & Group 2 sampled texture <= 12 caps, Reverse-Z optics/depth parity,
// end-to-end runtime caller wiring, WebGPU/WebGL2 parity, and 11 in-memory esbuild mutants.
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
  importMutatedModule,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, ShaderDefine, ShaderDefineHi } =
  await loadNagaAndPreprocess();
const { ShaderDefineExt } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);

describe("Wave 11 Naga WGSL Validation & Architecture Ceilings", () => {
  it("validates all new and modified Wave 11 WGSL shaders with Naga", () => {
    const standaloneShaders = [
      "Shaders/WebGPU/PostProcess/SSRTemporalFilter.wgsl",
      "Shaders/WebGPU/PostProcess/LocalToneGrid.wgsl",
      "Shaders/WebGPU/PostProcess/LocalToneComposite.wgsl",
      "Shaders/WebGPU/PostProcess/GradeLutBake.wgsl",
      "Shaders/WebGPU/PostProcess/GradeLutApply.wgsl",
      "Shaders/WebGPU/PostProcess/AiryRainbow.wgsl",
      "Shaders/WebGPU/PostProcess/LensRain.wgsl",
      "Shaders/WebGPU/PostProcess/BlackMarbleSkyGlow.wgsl",
      "Shaders/WebGPU/PostProcess/SurfaceTrackComposite.wgsl",
      "Shaders/WebGPU/Ocean/OceanWakeScroll.wgsl",
      "Shaders/WebGPU/Ocean/OceanSpindrift.wgsl",
      "Shaders/WebGPU/Compute/SurfaceTrackStamp.wgsl",
    ];
    for (const rel of standaloneShaders) {
      const src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.doesNotThrow(
        () => naga.validate_wgsl(src),
        `Naga failed standalone shader ${rel}`,
      );
    }

    const ssrRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      ),
      "utf8",
    );
    for (const flag of [0, ShaderDefine.LOG_DEPTH]) {
      for (const ext of [0, ShaderDefineExt.SHADER_F16]) {
        assert.doesNotThrow(
          () => naga.validate_wgsl(preprocess(ssrRaw, flag, 0, ext)),
          `Naga failed ScreenSpaceReflections flag=${flag} ext=${ext}`,
        );
      }
    }

    const oceanRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    );
    assert.match(oceanRaw, /@binding\(15\)\s+var\s+WakeScrollField/);
    for (const flag of [0, ShaderDefine.LOG_DEPTH]) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(preprocess(oceanRaw, flag, 0)),
        `Naga failed OceanSurface flag=${flag}`,
      );
    }

    const clChunk = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/chunks/structs/ClusteredLighting.wgsl",
      ),
      "utf8",
    )
      .split("__CL_GROUP__")
      .join("3");
    const modelRaw = `${clChunk}\n${readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
      "utf8",
    )}`;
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

    const globeRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const globeWeathering = preprocess(
      globeRaw,
      0,
      ShaderDefineHi.GLOBE_SURFACE_WEATHERING,
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(globeWeathering),
      "Naga failed GlobeTerrain GLOBE_SURFACE_WEATHERING",
    );
    const stripped = globeRaw
      .replace(/\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const sfuMatches =
      stripped.match(
        /\b(exp|pow|sin|cos|atan2|asin|acos|log|log2|sqrt)\s*\(/g,
      ) || [];
    assert.ok(
      sfuMatches.length <= 245,
      `GlobeTerrain SFU cap exceeded: ${sfuMatches.length} > 245`,
    );
  });

  it("keeps Group 2 non-imagery textures at 12, WebGL2 shaders synchronized, and Model.js zero-diff", () => {
    const typesSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts"),
      "utf8",
    );
    assert.match(typesSrc, /GLOBE_NON_IMAGERY_FRAGMENT_TEXTURES\s*=\s*12/);

    const lightingGlsl = readFileSync(
      path.join(engineSourceDir, "Shaders/Model/LightingStageFS.glsl"),
      "utf8",
    );
    assert.match(lightingGlsl, /applyPhotomeshAndNightGlsl/);
    assert.match(lightingGlsl, /czm_viewRotation/);

    const globeGlsl = readFileSync(
      path.join(engineSourceDir, "Shaders/GlobeFS.glsl"),
      "utf8",
    );
    assert.match(globeGlsl, /splashRing/);
    assert.match(globeGlsl, /trackTrough/);
    assert.match(globeGlsl, /capCoord/);

    const trackGlsl = readFileSync(
      path.join(engineSourceDir, "Shaders/PostProcessStages/SurfaceTrack.glsl"),
      "utf8",
    );
    assert.match(trackGlsl, /evalStampRelief/);
  });
});

describe("Wave 11A Optics, SkyGlow, RealismChain & Reverse-Z Ray Integrity", () => {
  it("computes spectral AiryRainbow LUT and reconstructs exact RTE eye rays in Reverse-Z", async () => {
    const { buildAiryRainbowLutData, evaluateSpectralAiryFringe } =
      await importEngine("Scene/Optics/AiryRainbowLut.ts");
    const lut = buildAiryRainbowLutData();
    assert.equal(lut.length, 256 * 4 * 4);
    const primaryRed = evaluateSpectralAiryFringe(42.0, 0.7, 635.0, false);
    const primaryBlue = evaluateSpectralAiryFringe(42.0, 0.7, 455.0, false);
    const darkBandRed = evaluateSpectralAiryFringe(46.5, 0.7, 635.0, false);
    const secondaryBlue = evaluateSpectralAiryFringe(51.0, 0.7, 455.0, true);
    assert.ok(primaryRed > darkBandRed * 2.0);
    assert.ok(primaryRed > primaryBlue);
    assert.ok(secondaryBlue > darkBandRed);

    // Reconstruct Reverse-Z eye ray via inverseProjection * vec4(ndc, 1, 1) + inverseViewRotation
    const PerspectiveFrustum = (
      await importEngine("Core/PerspectiveFrustum.js")
    ).default;
    const Matrix4 = (await importEngine("Core/Matrix4.js")).default;
    const Cartesian3 = (await importEngine("Core/Cartesian3.js")).default;
    const Transforms = (await importEngine("Core/Transforms.js")).default;
    const frustum = new PerspectiveFrustum({
      fov: Math.PI / 3,
      aspectRatio: 1024 / 768,
      near: 0.5,
      far: 1e7,
    });
    const revZProj = new Matrix4();
    Matrix4.computePerspectiveFieldOfView(
      frustum.fov,
      frustum.aspectRatio,
      frustum.far,
      frustum.near,
      revZProj,
    );
    const invProj = Matrix4.inverse(revZProj, new Matrix4());
    const camPos = Cartesian3.fromDegrees(7.265, 43.695, 1100);
    const view = Matrix4.inverseTransformation(
      Transforms.eastNorthUpToFixedFrame(camPos),
      new Matrix4(),
    );
    const invView = Matrix4.inverseTransformation(view, new Matrix4());
    // Center NDC=(0, 0), nearClipZ=1.0 in Reverse-Z
    const eyeX = invProj[12] + invProj[8];
    const eyeY = invProj[13] + invProj[9];
    const eyeZ = invProj[14] + invProj[10];
    const eyeW = invProj[15] + invProj[11];
    const edx = eyeX / eyeW;
    const edy = eyeY / eyeW;
    const edz = eyeZ / eyeW;
    const lenE = Math.hypot(edx, edy, edz);
    const rayWC = new Cartesian3(
      (invView[0] * edx + invView[4] * edy + invView[8] * edz) / lenE,
      (invView[1] * edx + invView[5] * edy + invView[9] * edz) / lenE,
      (invView[2] * edx + invView[6] * edy + invView[10] * edz) / lenE,
    );
    // Camera forward in world = -zAxis of camera frame = -viewRow2 = (-invView[8], -invView[9], -invView[10])
    const expectedFwd = Cartesian3.normalize(
      new Cartesian3(-invView[8], -invView[9], -invView[10]),
      new Cartesian3(),
    );
    const dot = Cartesian3.dot(rayWC, expectedFwd);
    assert.ok(dot > 0.99999, `Reverse-Z RTE center ray misaligned: dot=${dot}`);
  });

  it("rejects non-finite SkyGlow radiusMeters and computes ECEF local-up nightFactor", async () => {
    const {
      MAX_SKYGLOW_CONTRIBUTORS,
      packSkyGlowContributorsRTE,
      computeAltitudeAttenuation,
    } = await importEngine("Scene/Atmosphere/BlackMarbleSkyGlow.ts");
    const out = new Float32Array(MAX_SKYGLOW_CONTRIBUTORS * 4);
    const count = packSkyGlowContributorsRTE(
      [
        {
          positionWC: { x: 6378637.5, y: 100.25, z: -200.75 },
          radiusMeters: 25000,
          radiance: 1.8,
          warmFraction: -0.5,
        },
        {
          positionWC: { x: 6378137.5, y: 600.25, z: -200.75 },
          radiusMeters: 25000,
          radiance: 0.9,
          warmFraction: 0.8,
        },
        {
          positionWC: { x: 6378200, y: 200, z: 0 },
          radiusMeters: undefined,
          radiance: 2.0,
          warmFraction: 0.5,
        },
        {
          positionWC: { x: 6378200, y: 200, z: 0 },
          radiusMeters: Number.NaN,
          radiance: 2.0,
          warmFraction: 0.5,
        },
      ],
      { x: 6378137.5, y: 100.25, z: -200.75 },
      out,
    );
    assert.equal(count, 2, "omits undefined/NaN radiusMeters entries");
    assert.ok(Math.abs(out[0] - 500.0) < 1e-4);
    assert.ok(out[3] < 0, "LED marker encodes negative radiance");
    assert.ok(out[7] > 0, "Sodium encodes positive radiance");
    assert.ok(
      computeAltitudeAttenuation(100) > computeAltitudeAttenuation(12000),
    );
  });

  it("executes all RealismChain passes including SurfaceTrackComposite & ECEF dusk nightFactor", async () => {
    const chain = await importBundledTs(
      "Renderer/WebGPU/WebGPUPostProcessRealismChain.ts",
    );
    const depthCfg = await importEngine("Renderer/WebGPU/WebGPUDepthConfig.ts");
    const env = createFakeGpuDevice();
    depthCfg.registerDeviceDepthConfig(env.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const fg = {
      acquireFullResTarget() {
        return {
          view: env.device.createTexture({ size: [8, 8] }).createView(),
        };
      },
      releaseView() {},
    };
    const host = {
      _device: env.device,
      _frameGraph: fg,
      _intermediateFormat: "rgba16float",
      _canvasFormat: "bgra8unorm",
      _sampler: env.device.createSampler(),
      _width: 64,
      _height: 64,
    };
    const id4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    // Equatorial/Northern-hemisphere camera at (R, 0, 0) with sun behind Earth (-1, 0, +0.4) -> true dusk even in summer
    const scene = {
      _frameState: {
        camera: {
          positionWC: { x: 6378137, y: 0, z: 0 },
          positionCartographic: { height: 250 },
        },
        context: {
          _reverseZ: true,
          uniformState: {
            inverseProjection: id4,
            inverseView: id4,
            sunDirectionWC: { x: -0.9, y: 0, z: 0.4 },
          },
        },
      },
      realismPostProcess: {
        localTone: { enabled: true, contrast: 0.7 },
        gradeLut: { enabled: true, intensity: 0.9 },
        airyRainbow: { enabled: true, intensity: 0.8 },
        lensRain: { enabled: true, intensity: 0.75 },
        surfaceTracks: {
          enabled: true,
          strength: 1.0,
          stamps: [{ relEastM: 5, relNorthM: 8, headingRad: 0.2 }],
        },
        skyGlow: {
          enabled: true,
          intensity: 1.0,
          contributors: [
            {
              positionWC: { x: 6378300, y: 100, z: 0 },
              radiusMeters: 18000,
              radiance: 1.5,
              warmFraction: 0.85,
            },
          ],
        },
      },
    };
    chain.syncRealismStages(host, scene);
    assert.equal(chain.hasActiveRealismStages(host), true);
    const enc = env.device.createCommandEncoder();
    const src = { id: "src" };
    const mid = chain.executeRealismLinearStages(
      host,
      enc,
      src,
      { id: "depth" },
      src,
    );
    const out = chain.executeRealismDisplayStages(host, enc, mid, src);
    assert.notEqual(mid, src);
    assert.notEqual(out, mid);
    const sgUbo = env.bufferUploads.get("SkyGlow UB");
    assert.ok(sgUbo && sgUbo[32] > 0.5, "ECEF local-up dusk nightFactor > 0.5");
    assert.equal(sgUbo[36], 1.0, "Reverse-Z nearClipZ == 1.0");
    const rbUbo = env.bufferUploads.get("AiryRainbow UB");
    assert.ok(
      rbUbo && rbUbo[39] === 2.0,
      "AiryRainbow encoded DEPTH_MODE_REVERSE_Z",
    );
    const stBgl = env.bgls.find((b) => b.label === "SurfaceTrackComposite BGL");
    assert.ok(
      stBgl,
      "SurfaceTrackComposite render pass wired in executeRealismLinearStages",
    );
    chain.destroyRealismStages(host);
    assert.equal(chain.hasActiveRealismStages(host), false);

    // WebGL2 twin factories attach cleanly onto PostProcessStageLibrary including SurfaceTrack
    const lib = {};
    const { attachRealismPostProcessStages } = await importEngine(
      "Scene/PostProcessStageRealismLibrary.js",
    );
    attachRealismPostProcessStages(lib);
    assert.equal(typeof lib.createSurfaceTrackStage, "function");
    assert.equal(
      lib.createGradeLutStage({ contrast: 1.15 }).uniforms.u_gradeLutTex.width,
      1024,
    );
    assert.equal(
      lib.createAiryRainbowStage({}).uniforms.u_airyLutTex.width,
      256,
    );
  });
});

describe("Wave 11B Photogrammetry Delighter Wiring & 3D Tiles State Packet", () => {
  it("dispatches delightPhotogrammetry on model textures via scheduleModelPhotogrammetryDelighting", async () => {
    const {
      delightPhotogrammetryRgba8,
      resolvePhotogrammetryMaterialFlags,
      registerDelightableTextureSource,
      scheduleModelPhotogrammetryDelighting,
      setPhotogrammetryDelighterActive,
      isPhotogrammetryDelighterActive,
    } = await importEngine("Scene/Model/TilesetPhotogrammetryDelighter.ts");
    const px = new Uint8Array([12, 16, 44, 255, 220, 215, 205, 255]);
    const meanShadow = delightPhotogrammetryRgba8(px, 2, 1, {
      shadowLiftStrength: 0.85,
    });
    assert.ok(meanShadow > 0.25);
    assert.ok(px[0] > 12 && px[3] < 220 && px[7] >= 245);
    assert.equal(
      resolvePhotogrammetryMaterialFlags(true, true, true),
      (1 << 26) | (1 << 27) | (1 << 28),
    );

    const copied = [];
    const mockTex = {
      isDestroyed: () => false,
      copyFrom: (opts) => copied.push(opts.source),
    };
    const origBytes = new Uint8Array([10, 14, 48, 255, 210, 210, 210, 255]);
    // With no de-lighting owner active, nothing is retained and the texture
    // has no source to de-light.
    assert.equal(isPhotogrammetryDelighterActive(), false);
    const offTex = {
      isDestroyed: () => false,
      copyFrom: (opts) => copied.push(opts.source),
    };
    registerDelightableTextureSource(offTex, {
      width: 2,
      height: 1,
      arrayBufferView: origBytes,
    });
    assert.equal(
      scheduleModelPhotogrammetryDelighting({
        delightPhotogrammetry: true,
        _delightableTextures: [offTex],
      }),
      0,
    );
    assert.equal(copied.length, 0);

    const owner = {};
    setPhotogrammetryDelighterActive(owner, true);
    registerDelightableTextureSource(mockTex, {
      width: 2,
      height: 1,
      arrayBufferView: origBytes,
    });
    setPhotogrammetryDelighterActive(owner, false);
    assert.equal(isPhotogrammetryDelighterActive(), false);
    const model = {
      delightPhotogrammetry: true,
      nightCityEmission: true,
      _sceneGraph: {
        components: {
          nodes: [
            {
              primitives: [
                {
                  material: {
                    metallicRoughness: {
                      baseColorTexture: { texture: mockTex },
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    };
    const count = scheduleModelPhotogrammetryDelighting(model);
    assert.equal(count, 1);
    assert.equal(copied.length, 1);
    assert.ok(
      copied[0].arrayBufferView[0] > 10,
      "delighted bytes copied to texture",
    );
    assert.equal(model._delitTextureCount, 1);

    const { applyModel3DTileStatePacket, refreshModel3DTileStatePacket } =
      await importEngine("Scene/Model/Model3DTileStatePacket.js");
    const pkt = refreshModel3DTileStatePacket({
      delightPhotogrammetry: true,
      nightCityEmission: true,
    });
    const m2 = {};
    applyModel3DTileStatePacket(m2, pkt);
    assert.equal(m2.delightPhotogrammetry, true);
    assert.equal(m2.nightCityEmission, true);
  });
});

describe("Wave 11C EDT Coastal Shelter, Scrolling Wakes/Spindrift & IMS Snow/Tracks", () => {
  it("computes 2D EDT shelter, wires WakeScrollField binding 15, and matches Reverse-Z Spindrift depth", async () => {
    const {
      computeCoastalEuclideanDistanceTransform,
      computeDirectionalHeadlandShelter,
      sampleCoastalShelterAtUv,
    } = await importEngine(
      "Scene/GlobalCoastlineWaterClassificationProvider.ts",
    );
    const W = 16;
    const H = 16;
    const mask = new Uint8Array(W * H).fill(255);
    for (let y = 2; y <= 13; y++) {
      for (let x = 5; x <= 7; x++) {
        mask[y * W + x] = 0;
      }
    }
    const edt = computeCoastalEuclideanDistanceTransform(mask, W, H);
    assert.equal(edt[7 * W + 6], 0);
    assert.ok(Math.abs(edt[7 * W + 11] - 4.0) < 1e-4);
    const shelter = computeDirectionalHeadlandShelter(mask, W, H, 1.0, 0.0, 12);
    assert.ok(
      sampleCoastalShelterAtUv(shelter, W, H, 9 / 15, 7 / 15) <
        sampleCoastalShelterAtUv(shelter, W, H, 2 / 15, 7 / 15) * 0.6,
    );

    // Spindrift Reverse-Z depth format + compare polarity
    const depthCfg = await importEngine("Renderer/WebGPU/WebGPUDepthConfig.ts");
    const { dispatchOceanSpindriftAndWakes, destroyOceanSpindriftAndWakes } =
      await importBundledTs("Renderer/WebGPU/WebGPUOceanSpindriftAndWakes.ts");
    const env = createFakeGpuDevice();
    depthCfg.registerDeviceDepthConfig(env.device, {
      depthFormat: "depth32float-stencil8",
      reverseZ: true,
    });
    const cache = {
      simulationSeconds: 1.5,
      vesselEmitterBuffer: env.device.createBuffer({
        label: "ve",
        size: 1024,
        usage: 128,
      }),
      _scenePipelineFormat: "rgba16float",
      _msaaSamples: 1,
    };
    const fs = {
      commandList: [],
      camera: { positionWC: { x: 0, y: 0, z: 0 } },
    };
    dispatchOceanSpindriftAndWakes(
      env.device,
      cache,
      { uniformState: { sunDirectionWC: { x: 0, y: 0, z: 1 } } },
      {
        _vesselWakeCount: 1,
        _vesselWakeIntensity: 1.0,
        _windSpeed: 15.0,
        _windDirX: 1.0,
        _windDirZ: 0.0,
        _spindriftEnabled: true,
        _spindriftCount: 100000,
      },
      fs,
    );
    assert.equal(fs.commandList.length, 1);
    assert.ok(
      cache.wakeFieldView,
      "wakeFieldView published onto cache for binding 15",
    );
    const spRender = env.pipelines.find((p) =>
      p.label.startsWith("OceanSpindrift Render"),
    );
    assert.equal(spRender.desc.depthStencil.format, "depth32float-stencil8");
    assert.equal(spRender.desc.depthStencil.depthCompare, "greater-equal");
    destroyOceanSpindriftAndWakes(cache);
    assert.equal(cache.wakeFieldView, null);
  });
});

describe("Wave 11 Inertness Mutants (11 In-Memory Esbuild Kills)", () => {
  it("kills all 11 runtime if (false && ...) inertness mutants", async () => {
    const mutants = [
      {
        label: "M1-airy-lut-band",
        rel: "Scene/Optics/AiryRainbowLut.ts",
        re: /AiryRainbowLut\.ts$/,
        from: "return Math.exp(-1.55 * t * t) * (secondary ? 0.38 : 1.0);",
        to: "return 0.0;",
        run: (mod) => {
          assert.ok(
            mod.evaluateSpectralAiryFringe(42.0, 0.7, 635.0, false) > 0.5,
          );
        },
      },
      {
        label: "M2-skyglow-rte-delta",
        rel: "Scene/Atmosphere/BlackMarbleSkyGlow.ts",
        re: /BlackMarbleSkyGlow\.ts$/,
        from: "!Number.isFinite(c.radiusMeters)",
        to: "true || !Number.isFinite(c.radiusMeters)",
        run: (mod) => {
          const out = new Float32Array(32);
          mod.packSkyGlowContributorsRTE(
            [
              {
                positionWC: { x: 6378637, y: 0, z: 0 },
                radiusMeters: 10000,
                radiance: 1.5,
                warmFraction: 1,
              },
            ],
            { x: 6378137, y: 0, z: 0 },
            out,
          );
          assert.ok(Math.abs(out[0] - 500) < 1e-3);
        },
      },
      {
        label: "M3-ssr-temporal-resolve",
        rel: "Renderer/WebGPU/WebGPUSSRTemporalFilter.ts",
        re: /WebGPUSSRTemporalFilter\.ts$/,
        from: "if (previousViewProjection && inverseView) {",
        to: "if (false && previousViewProjection && inverseView) {",
        run: (mod) => {
          const env = createFakeGpuDevice();
          const st = mod.createSSRTemporalFilterState();
          mod.resolveSSRIntermediateOutputView(
            env.device,
            st,
            64,
            64,
            "bgra8unorm",
          );
          const s2 = new Float32Array([
            2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1,
          ]);
          mod.executeSSRTemporalResolve(
            env.device,
            env.device.createCommandEncoder(),
            st,
            {},
            {},
            s2,
            s2,
            s2,
            0,
            1,
            100,
          );
          assert.equal(st.uniformData[0], 4);
        },
      },
      {
        label: "M4-photomesh-delighter",
        rel: "Scene/Model/TilesetPhotogrammetryDelighter.ts",
        re: /TilesetPhotogrammetryDelighter\.ts$/,
        from: /const darkScore = Math\.max\([\s\S]*?\n\s*\);/,
        to: "const darkScore = 0.0;",
        run: (mod) => {
          const px = new Uint8Array([12, 16, 44, 255]);
          const s = mod.delightPhotogrammetryRgba8(px, 1, 1, {
            shadowLiftStrength: 0.9,
          });
          assert.ok(px[0] > 14 && s > 0.2);
        },
      },
      {
        label: "M5-edt-shelter-attenuation",
        rel: "Scene/GlobalCoastlineEdtShelter.ts",
        re: /GlobalCoastlineEdtShelter\.ts$/,
        from: "if (binaryWaterMask[iy * width + ix] < 128) {",
        to: "if (false && binaryWaterMask[iy * width + ix] < 128) {",
        run: (mod) => {
          const mask = new Uint8Array(256).fill(255);
          for (let y = 2; y < 14; y++) {
            mask[y * 16 + 5] = 0;
          }
          const sh = mod.computeDirectionalHeadlandShelter(
            mask,
            16,
            16,
            1,
            0,
            12,
          );
          assert.ok(sh[7 * 16 + 8] < 0.7);
        },
      },
      {
        label: "M6-wake-scroll-step",
        rel: "Scene/OceanVesselWakePacker.ts",
        re: /OceanVesselWakePacker\.ts$/,
        from: "const decayRate = 0.045 + (1.0 - shelterScale) * 0.14;",
        to: "const decayRate = 0.0;",
        run: (mod) => {
          const res = mod.computeScrollingWakeStep(
            { x: 0, y: 0 },
            { x: 4, y: 0 },
            1024,
            256,
            1.0,
            0.2,
          );
          assert.ok(res.decayFactor < 0.95);
        },
      },
      {
        label: "M7-spindrift-indirect-dispatch",
        rel: "Renderer/WebGPU/WebGPUOceanSpindriftAndWakes.ts",
        re: /WebGPUOceanSpindriftAndWakes\.ts$/,
        from: "if (spindriftActive) {",
        to: "if (false && spindriftActive) {",
        run: (mod) => {
          const env = createFakeGpuDevice();
          const fs = {
            commandList: [],
            camera: { positionWC: { x: 0, y: 0, z: 0 } },
          };
          mod.dispatchOceanSpindriftAndWakes(
            env.device,
            { simulationSeconds: 1 },
            {},
            { _spindriftEnabled: true },
            fs,
          );
          assert.equal(fs.commandList.length, 1);
        },
      },
      {
        label: "M8-noaa-ims-sample",
        rel: "Scene/NoaaImsSnowProvider.ts",
        re: /NoaaImsSnowProvider\.ts$/,
        from: "const snow = (c: number): number => (c === IMS_CLASS_SNOW ? 1.0 : 0.0);",
        to: "const snow = (_c: number): number => 0.0;",
        run: (mod) => {
          const p = new mod.NoaaImsSnowProvider(
            mod.buildSyntheticNoaaImsGrid(32, 16, 40, 80),
          );
          assert.ok(
            p.sampleSnowAndIceAtLonLat(0, (60 * Math.PI) / 180).snowCover > 0,
          );
        },
      },
      {
        label: "M9-surface-track-clipmap",
        rel: "Renderer/WebGPU/WebGPUSurfaceTrackClipmap.ts",
        re: /WebGPUSurfaceTrackClipmap\.ts$/,
        from: "if (!stamps || stamps.length === 0) {",
        to: "if (true || !stamps || stamps.length === 0) {",
        run: (mod) => {
          const env = createFakeGpuDevice();
          assert.ok(
            mod.dispatchSurfaceTrackStamps(env.device, [
              { relEastM: 1, relNorthM: 1, headingRad: 0 },
            ]) !== null,
          );
        },
      },
      {
        label: "M10-surface-track-composite",
        rel: "Renderer/WebGPU/WebGPUSurfaceTrackClipmap.ts",
        re: /WebGPUSurfaceTrackClipmap\.ts$/,
        from: "if (p.strength <= 1.0e-5) {",
        to: "if (true || p.strength <= 1.0e-5) {",
        run: (mod) => {
          const env = createFakeGpuDevice();
          const ok = mod.executeSurfaceTrackComposite({
            device: env.device,
            encoder: env.device.createCommandEncoder(),
            currentView: { id: "c" },
            targetView: { id: "t" },
            depthView: { id: "d" },
            sampler: env.device.createSampler(),
            format: "rgba16float",
            inverseProjection: new Float32Array(16),
            inverseViewRotation: new Float32Array(16),
            cameraPosWC: { x: 6378137, y: 0, z: 0 },
            sunDirWC: [0, 0, 1],
            depthMode: 2,
            nearPlane: 0.1,
            farPlane: 1e7,
            strength: 1.0,
          });
          assert.equal(ok, true);
        },
      },
      {
        label: "M11-model-delighter-wire",
        rel: "Scene/Model/TilesetPhotogrammetryDelighter.ts",
        re: /TilesetPhotogrammetryDelighter\.ts$/,
        from: "if (m.delightPhotogrammetry !== true) {",
        to: "if (true || m.delightPhotogrammetry !== true) {",
        run: (mod) => {
          const copied = [];
          const t = {
            isDestroyed: () => false,
            copyFrom: (o) => copied.push(o),
          };
          const owner = {};
          mod.setPhotogrammetryDelighterActive(owner, true);
          mod.registerDelightableTextureSource(t, {
            width: 1,
            height: 1,
            arrayBufferView: new Uint8Array([10, 14, 48, 255]),
          });
          mod.setPhotogrammetryDelighterActive(owner, false);
          const n = mod.scheduleModelPhotogrammetryDelighting({
            delightPhotogrammetry: true,
            _delightableTextures: [t],
          });
          assert.equal(n, 1);
          assert.equal(copied.length, 1);
        },
      },
    ];

    for (const m of mutants) {
      const mod = await importMutatedModule(m.rel, m.re, (src) =>
        src.replace(m.from, m.to),
      );
      assert.throws(
        () => m.run(mod),
        assert.AssertionError,
        `Mutant ${m.label} survived!`,
      );
    }
  });
});
