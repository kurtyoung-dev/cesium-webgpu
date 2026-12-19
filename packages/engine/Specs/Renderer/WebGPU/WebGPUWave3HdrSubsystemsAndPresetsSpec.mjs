// WebGPUWave3HdrSubsystemsAndPresetsSpec.mjs — Verifies Wave 3 deliverables:
// - Naga v27 WGSL validation of Aurora, VegetationPBR, OceanSurface, and CloudNoiseBc3SliceEncode
// - Strict < 1,000L .ts / < 950L OceanSurface.wgsl line ceilings and Scene/ WebGPU-import isolation
// - Pre-tonemap linear-HDR compositor (shader-blit widen, weather depthLoadOp: "load", CLOUD_LINEAR_HDR)
// - All 5 Wave 3 subsystems (Vegetation WebGPU+WebGL, DatedRegionalCoverage, WaterTier/OceanSurface, VIIRS Night, Aurora)
// - Unified QualityPreset, WebGPUCloudNoiseCompressed3D cleanup/mip-chain/caching, and WebGPUMotionVectorHelpers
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
const { naga } = await loadNagaAndPreprocess();

const { preprocess } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { ShaderDefine, ShaderDefineExt, ShaderDefineExt2, ShaderSourceId } =
  await importBundledTs("Renderer/WebGPU/WebGPUShaderDefines.ts");
const { resolveOceanSurfaceShaderSource } = await importBundledTs(
  "Renderer/WebGPU/WebGPUOceanLifecycle.ts",
);
const {
  beginPreTonemapHdrEnvironmentalComposition,
  commitEnvironmentalFullscreenStage,
  destroyEnvironmentalEffectsCompositor,
  resolvePreTonemapHdrCompositionResult,
} = await importBundledTs(
  "Renderer/WebGPU/WebGPUEnvironmentalEffectsCompositor.ts",
);
const { hasActiveEnvironmentalEffects } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSceneRendererEnvironmentalEffects.ts",
);
const { adaptRegionalCoverageToBracket } = await importBundledTs(
  "Renderer/WebGPU/WebGPUCloudRegionalResources.ts",
);
const { applyOceanTierCoupling } = await importBundledTs(
  "Renderer/WebGPU/WebGPUOceanTierCoupling.ts",
);
const { buildHydrographyPyramidTile } = await importBundledTs(
  "Scene/HydrographyMaskPyramid.ts",
);
const { updateSceneNightCityLights } = await importBundledTs(
  "Scene/Atmosphere/ViirsNightCityController.ts",
);
const { createDefaultRealismSnapshot, readRealismSnapshotFromScene } =
  await importBundledTs("Renderer/WebGPU/WebGPUPostProcessRealismSync.ts");
const { executeWebGPUAurora, destroyAuroraResources } = await importBundledTs(
  "Renderer/WebGPU/WebGPUAuroraRenderer.ts",
);
const {
  applySceneQualityPreset,
  isValidQualityPreset,
  QUALITY_PRESETS,
  resolveViewerReverseZForPreset,
} = await importBundledTs("Scene/QualityPreset.ts");
const { encodeCloudNoise3DSlicedBc3, warmCloudNoiseBc3PipelineAsync } =
  await importBundledTs("Renderer/WebGPU/WebGPUCloudNoiseCompressed3D.ts");
const {
  computeScreenSpaceMotionVector2D,
  packPreviousViewProjectionOrFallback,
  resolveMotionReactiveMaskWeight,
} = await importBundledTs("Renderer/WebGPU/WebGPUMotionVectorHelpers.ts");
const { WebGPUVegetationScatterRenderer, renderWebGPUVegetationScatter } =
  await importBundledTs("Renderer/WebGPU/WebGPUVegetationScatterRenderer.ts");
const { VegetationScatterCollection } = await importBundledTs(
  "Scene/VegetationScatterCollection.ts",
);
const { default: FeatureRendererKey } = await importEngine(
  "Renderer/FeatureRendererKey.js",
);

const TOUCHED_TS_CEILINGS = [
  "Renderer/WebGPU/WebGPUWeatherRendererPipelineHelpers.ts",
  "Renderer/WebGPU/WebGPUWeatherRenderer.ts",
  "Renderer/WebGPU/WebGPUContactShadowsEffect.ts",
  "Renderer/WebGPU/WebGPUNPROutlineEffect.ts",
  "Renderer/WebGPU/WebGPUCloudCacheTypes.ts",
  "Renderer/WebGPU/WebGPUCloudTemporalAndAttachments.ts",
  "Renderer/WebGPU/WebGPUCloudBindGroupFactory.ts",
  "Renderer/WebGPU/WebGPUCloudFrameUniformPacker.ts",
  "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "Renderer/WebGPU/WebGPUCloudMarchPipelines.ts",
  "Renderer/WebGPU/WebGPUEnvironmentalEffectsCompositor.ts",
  "Renderer/WebGPU/WebGPUSceneRendererEnvironmentalEffects.ts",
  "Renderer/WebGPU/WebGPUSceneRendererPostFrustumChain.ts",
  "Renderer/WebGPU/WebGPUSceneRendererPostAndDebugPasses.ts",
  "Renderer/WebGPU/WebGPUSceneRenderer.ts",
  "Renderer/WebGPU/WebGPUVegetationScatterRenderer.ts",
  "Renderer/WebGPU/WebGPUCloudRegionalResources.ts",
  "Renderer/WebGPU/WebGPUOceanTierCoupling.ts",
  "Renderer/WebGPU/WebGPUOceanRenderer.ts",
  "Renderer/WebGPU/WebGPUFeatureRenderersWave3.ts",
  "Renderer/WebGPU/WebGPUFeatureRenderers.ts",
  "Renderer/WebGPU/WebGPUAuroraRenderer.ts",
  "Renderer/WebGPU/WebGPUCloudNoiseCompressed3D.ts",
  "Renderer/WebGPU/WebGPUCloudNoiseResources.ts",
  "Renderer/WebGPU/WebGPUMotionVectorHelpers.ts",
  "Scene/Atmosphere/ViirsNightCityController.ts",
  "Scene/QualityPreset.ts",
];

const SCENE_ISOLATION_FILES = [
  "Scene/QualityPreset.ts",
  "Scene/Atmosphere/ViirsNightCityController.ts",
  "Scene/WebGLVegetationScatterRenderer.js",
  "Scene/VegetationScatterCollection.ts",
];

function validateWgsl(code, label) {
  assert.doesNotThrow(
    () => naga.validate_wgsl(code),
    `Naga validation failed for ${label}`,
  );
}

describe("Wave 3 Linear-HDR Cohesion, Unwired Subsystems & Quality Presets", () => {
  it("validates Aurora.wgsl, VegetationPBR.wgsl, OceanSurface.wgsl, and CloudNoiseBc3SliceEncode.wgsl under Naga v27", () => {
    const auroraRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Environment/Aurora.wgsl"),
      "utf8",
    );
    validateWgsl(preprocess(auroraRaw, 0, 0, 0), "Aurora.wgsl");

    const vegRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/VegetationPBR.wgsl"),
      "utf8",
    );
    validateWgsl(preprocess(vegRaw, 0, 0, 0), "VegetationPBR.wgsl (standard)");
    validateWgsl(
      preprocess(vegRaw, ShaderDefine.LOG_DEPTH, 0, 0),
      "VegetationPBR.wgsl (LOG_DEPTH)",
    );

    const oceanRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    );
    for (const useF16 of [false, true]) {
      const resolved = resolveOceanSurfaceShaderSource(oceanRaw, useF16);
      validateWgsl(
        preprocess(
          resolved,
          ShaderDefine.LOG_DEPTH,
          0,
          ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
        ),
        `OceanSurface.wgsl (f16=${useF16})`,
      );
    }

    const bc3Raw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/CloudNoiseBc3SliceEncode.wgsl",
      ),
      "utf8",
    );
    validateWgsl(preprocess(bc3Raw, 0, 0, 0), "CloudNoiseBc3SliceEncode.wgsl");
  });

  it("enforces < 1,000L .ts ceiling, < 950L OceanSurface.wgsl ceiling, and Scene/ WebGPU-import isolation", () => {
    for (const rel of TOUCHED_TS_CEILINGS) {
      const lines = readFileSync(path.join(engineSourceDir, rel), "utf8").split(
        /\r?\n/,
      ).length;
      assert.ok(lines < 1000, `${rel} has ${lines} lines (limit < 1000)`);
    }

    const oceanLines = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    ).split(/\r?\n/).length;
    assert.ok(
      oceanLines < 950,
      `OceanSurface.wgsl has ${oceanLines} lines (limit < 950)`,
    );

    for (const rel of SCENE_ISOLATION_FILES) {
      const src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.doesNotMatch(
        src,
        /(?:from|import\s*\()\s*["'][^"']*Renderer\/WebGPU/,
        `${rel} must remain strictly free of Renderer/WebGPU imports`,
      );
    }
  });

  it("verifies CLOUD_LINEAR_HDR, pre-tonemap rgba16float compositor shader blit, and weather depthLoadOp: load", () => {
    assert.ok(ShaderDefineExt2.CLOUD_LINEAR_HDR > 0);
    const cloudIntegration = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Environment/CloudViewIntegration.wgsl",
      ),
      "utf8",
    );
    assert.match(cloudIntegration, /\/\/>>ifdef CLOUD_LINEAR_HDR/);

    const envEffectsSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUSceneRendererEnvironmentalEffects.ts",
      ),
      "utf8",
    );
    assert.match(envEffectsSrc, /depthLoadOp:\s*"load"/);
    assert.doesNotMatch(envEffectsSrc, /depthLoadOp:\s*"clear"/);

    const { device, textures } = createFakeGpuDevice();
    let encoderEnded = 0;
    let passDraws = 0;
    const fakeContext = {
      _device: device,
      _currentCommandEncoder: {
        beginRenderPass: () => ({
          setPipeline: () => {},
          setBindGroup: () => {},
          draw: () => {
            passDraws++;
          },
          end: () => {},
        }),
      },
      endCurrentRenderPass: () => {
        encoderEnded++;
      },
    };
    const resolvedView = { label: "resolved_rg11b10" };
    const state = beginPreTonemapHdrEnvironmentalComposition(
      fakeContext,
      resolvedView,
      1280,
      720,
    );
    assert.ok(state);
    assert.equal(state.format, "rgba16float");
    assert.equal(encoderEnded, 1);
    assert.equal(passDraws, 1);
    assert.ok(textures.length >= 2);
    assert.equal(textures[0].format, "rgba16float");

    assert.equal(
      resolvePreTonemapHdrCompositionResult(fakeContext, state),
      null,
    );
    commitEnvironmentalFullscreenStage(state, true);
    const hdrOut = resolvePreTonemapHdrCompositionResult(fakeContext, state);
    assert.ok(hdrOut);
    assert.equal(hdrOut.colorTexture.format, "rgba16float");

    destroyEnvironmentalEffectsCompositor(fakeContext);
    assert.equal(
      hasActiveEnvironmentalEffects(
        { scene: { _frameState: {}, _enableSSR: false }, context: {} },
        { plan: { active: false }, renderer: null, preparation: null },
        null,
      ),
      false,
    );
    assert.equal(
      hasActiveEnvironmentalEffects(
        {
          scene: { _frameState: {}, aurora: { enabled: true } },
          context: {},
        },
        { plan: { active: false }, renderer: null, preparation: null },
        null,
      ),
      true,
    );
  });

  it("verifies dated regional coverage adapter, water tier coupling, and VIIRS Night City controller", () => {
    assert.equal(adaptRegionalCoverageToBracket(null), null);
    const tile = {
      id: "cov-0",
      source: "synthetic",
      timeMs: 1767225600000,
      layer: "coverage",
      bounds: { west: -1.0, south: -0.5, east: 1.0, north: 0.5 },
      width: 2,
      height: 2,
      // An RGBA8 page declares its encoding (RegionalCoverageDescriptor).
      encoding: "observed-inferred-rgba8",
      bytes: new Uint8Array([
        128, 255, 0, 0, 64, 128, 0, 0, 0, 255, 0, 0, 255, 255, 0, 0,
      ]),
    };
    const bracket = adaptRegionalCoverageToBracket(tile);
    assert.ok(bracket);
    assert.equal(bracket.temporalAlpha, 0);
    assert.equal(bracket.epoch0.coverage.coverage.length, 4);
    assert.ok(Math.abs(bracket.epoch0.coverage.coverage[3] - 1.0) < 1e-6);

    const hydroTile = buildHydrographyPyramidTile({
      sourceId: "overture-maps-water",
      width: 8,
      height: 8,
      worldCoverClasses: new Uint8Array(64).fill(80),
    });
    const primOff = { enableTierCoupling: false, _cdlodEnabled: true };
    const offOut = applyOceanTierCoupling(primOff, {
      camera: { positionWC: { x: 6378200, y: 0, z: 0 } },
    });
    assert.equal(offOut.coupled, false);
    assert.equal(primOff._unifiedWaveUniforms, undefined);

    const primOn = {
      enableTierCoupling: true,
      _cdlodEnabled: true,
      _windSpeed: 10,
      _windDirX: 1,
      _windDirZ: 0,
      hydrographyTile: hydroTile,
    };
    const onOut = applyOceanTierCoupling(primOn, {
      camera: {
        positionWC: { x: 6378300, y: 0, z: 0 },
        positionCartographic: { longitude: 0, latitude: 0, height: 150 },
      },
    });
    assert.equal(onOut.coupled, true);
    assert.equal(onOut.bypassHeuristicWaterMask, true);
    assert.equal(primOn._unifiedWaveUniforms.length, 24);

    const offFrame = {};
    assert.equal(
      updateSceneNightCityLights(
        { nightCityLights: { enabled: false } },
        offFrame,
      ),
      null,
    );
    assert.equal(offFrame.nightCityLights, undefined);

    const onFrame = {
      camera: { positionWC: { x: 6378200, y: 0, z: 0 } },
      context: { uniformState: { sunDirectionWC: { x: -1, y: 0, z: 0 } } },
    };
    const viirsState = updateSceneNightCityLights(
      {
        nightCityLights: {
          enabled: true,
          cells: [
            {
              longitudeRad: 0,
              latitudeRad: 0,
              viirsRadianceNwCm2Sr: 45,
              roadDensity: 0.8,
            },
          ],
        },
      },
      onFrame,
    );
    assert.ok(viirsState);
    assert.equal(viirsState.contributorCount, 1);
    assert.equal(viirsState.contributors.length, 1);
    assert.equal(viirsState.surfaceEmission.stage, "linear-hdr-pre-tonemap");
    assert.ok(viirsState.surfaceEmission.emissiveRgb[0] > 0);

    const realismSnap = createDefaultRealismSnapshot();
    const skyGlowActive = readRealismSnapshotFromScene(
      { _frameState: onFrame },
      realismSnap,
    );
    assert.equal(skyGlowActive, true);
    assert.equal(realismSnap.skyGlowEnabled, true);
    assert.ok(realismSnap.skyGlowIntensity >= 0.85);
  });

  it("verifies Aurora ground-to-orbit shell clamp and Vegetation RTE rotation/fallback fixes", () => {
    const auroraWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Environment/Aurora.wgsl"),
      "utf8",
    );
    assert.match(auroraWgsl, /hitInner\.x < 0\.0 && hitInner\.y > 0\.0/);
    assert.match(auroraWgsl, /tStart = max\(tStart, hitInner\.y\)/);

    const webgpuVegSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUVegetationScatterRenderer.ts",
      ),
      "utf8",
    );
    assert.match(webgpuVegSrc, /_scratchViewRot/);
    assert.doesNotMatch(
      webgpuVegSrc,
      /Matrix4\.multiply\(us\.projection,\s*us\.view,/,
    );

    const webglVegSrc = readFileSync(
      path.join(engineSourceDir, "Scene/WebGLVegetationScatterRenderer.js"),
      "utf8",
    );
    assert.match(webglVegSrc, /batch\.instanceData\.floatView/);
    assert.doesNotMatch(webglVegSrc, /float32View/);
    assert.match(webglVegSrc, /u_regionOriginRTE/);
    assert.match(webglVegSrc, /czm_vertexLogDepth/);
    assert.match(webglVegSrc, /czm_writeLogDepth/);

    const cloudDeckResolve = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Environment/CloudDeckResolve.wgsl",
      ),
      "utf8",
    );
    assert.match(cloudDeckResolve, /\/\/>>ifdef CLOUD_LINEAR_HDR/);

    const viewerJs = readFileSync(
      path.join(engineSourceDir, "../../widgets/Source/Viewer/Viewer.js"),
      "utf8",
    );
    const asyncIdx = viewerJs.indexOf("Viewer.createAsync = async function");
    assert.ok(asyncIdx >= 0);
    assert.match(
      viewerJs.slice(asyncIdx, asyncIdx + 600),
      /resolveViewerReverseZForPreset/,
    );

    const webgpuCtxSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUContext.ts"),
      "utf8",
    );
    assert.match(webgpuCtxSrc, /get reverseZ\(\): boolean/);
    assert.match(webglVegSrc, /new Cartesian3\(/);
  });

  it("verifies Aurora renderer (OVATION 360x181 & analytic oval) + Vegetation WebGPU Pass.OPAQUE draw submission", () => {
    assert.equal(FeatureRendererKey.AURORA, 59);
    assert.equal(FeatureRendererKey.COUNT, 60);
    assert.equal(ShaderSourceId.AURORA_RENDER, 96);

    const { device } = createFakeGpuDevice();
    let auroraDraws = 0;
    const auroraCtx = {
      _device: device,
      presentationFormat: "bgra8unorm",
      _currentCommandEncoder: {
        beginRenderPass: () => ({
          setPipeline: () => {},
          setBindGroup: () => {},
          draw: () => {
            auroraDraws++;
          },
          end: () => {},
        }),
      },
    };
    const ovationGrid = new Float32Array(360 * 181).fill(0.5);
    const drewGeo = executeWebGPUAurora(
      auroraCtx,
      { frameNumber: 1, camera: { positionWC: { x: 0, y: 0, z: 7e6 } } },
      { label: "color" },
      { label: "depth" },
      { label: "out" },
      {
        aurora: {
          enabled: true,
          spaceWeatherPacket: {
            oval: {
              authority: "ovation",
              frame: "geographic",
              hemisphere: "both",
              gridWidth: 360,
              gridHeight: 181,
              intensity: ovationGrid,
              bounds: {
                west: -Math.PI,
                south: -Math.PI / 2,
                east: Math.PI,
                north: Math.PI / 2,
              },
              intensityScale: "normalized",
            },
          },
        },
      },
      "rgba16float",
    );
    assert.equal(drewGeo, true);
    assert.equal(auroraDraws, 1);
    destroyAuroraResources(auroraCtx);

    const vegRenderer = new WebGPUVegetationScatterRenderer();
    const vegCol = new VegetationScatterCollection({
      show: true,
      west: -0.01,
      south: -0.01,
      east: 0.01,
      north: 0.01,
      gridCols: 4,
      gridRows: 4,
      maxInstances: 32,
    });
    const frameState = {
      commandList: [],
      camera: { positionWC: { x: 6378200, y: 0, z: 0 } },
    };
    const drawState = vegRenderer.update(
      device,
      vegCol,
      { _device: device, presentationFormat: "bgra8unorm" },
      frameState,
    );
    assert.ok(drawState);
    assert.equal(frameState.commandList.length, 1);
    assert.equal(typeof renderWebGPUVegetationScatter, "function");
    assert.equal(vegCol.isDestroyed(), false);
    vegCol.destroy();
    assert.equal(vegCol.isDestroyed(), true);
    vegRenderer.destroy();
  });

  it("verifies QualityPreset, WebGPUCloudNoiseCompressed3D mip-chain/cleanup, and MotionVector helpers", async () => {
    assert.deepEqual(QUALITY_PRESETS, [
      "low",
      "medium",
      "high",
      "ultra",
      "custom",
    ]);
    assert.equal(isValidQualityPreset("ultra"), true);
    assert.equal(isValidQualityPreset("bogus"), false);
    assert.equal(
      resolveViewerReverseZForPreset("custom", undefined),
      undefined,
    );
    assert.equal(resolveViewerReverseZForPreset("ultra", undefined), true);
    assert.equal(resolveViewerReverseZForPreset("ultra", false), false);

    const untouched = {
      globe: { maximumScreenSpaceError: 2.0 },
      msaaSamples: 1,
    };
    assert.equal(applySceneQualityPreset(untouched, "custom"), null);
    assert.equal(untouched.globe.maximumScreenSpaceError, 2.0);
    const highProfile = applySceneQualityPreset(untouched, "high");
    assert.equal(highProfile.preset, "high");
    assert.equal(untouched.globe.maximumScreenSpaceError, 1.5);
    assert.equal(untouched.msaaSamples, 4);

    const { device, buffers } = createFakeGpuDevice();
    device.features = { has: (f) => f === "texture-compression-bc-sliced-3d" };
    device.queue.writeBuffer = () => {};
    const warmed = await warmCloudNoiseBc3PipelineAsync(device);
    assert.equal(warmed, true);

    const encoder = {
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: () => {},
        end: () => {},
      }),
      copyBufferToTexture: () => {},
    };
    const fakeSourceTex = {
      createView: () => ({ label: "srcMip" }),
    };
    const bc3 = encodeCloudNoise3DSlicedBc3(
      device,
      encoder,
      fakeSourceTex,
      16,
      "CloudShapeTest",
    );
    assert.ok(bc3);
    assert.equal(bc3.mipLevelCount, 5); // 16 -> 8 -> 4 -> 2 -> 1
    assert.equal(buffers.filter((b) => b.destroyed).length, 0);
    bc3.releaseTransientBuffers();
    assert.equal(buffers.filter((b) => b.destroyed).length, 10); // 5 staging + 5 params

    const mv = computeScreenSpaceMotionVector2D(0.2, 0.0, 1.0, 0.0, 0.0, 1.0);
    assert.ok(Math.abs(mv[0] - 0.1) < 1e-6);
    const mat = new Float32Array(16);
    packPreviousViewProjectionOrFallback(mat, 0, null, null);
    assert.equal(mat[0], 1);
    assert.ok(
      resolveMotionReactiveMaskWeight("ocean", 1.0) >
        resolveMotionReactiveMaskWeight("terrain", 1.0),
    );
  });
});
