// Verifies GPU-instanced biome vegetation (V1-V5), ModelLodChain 4-stage
// hierarchy, RTE WGS84 ENU scatter & WebGL2 fallback, ViirsBlackMarbleCoupler
// pre-tonemap night city emission, ESLint Core/Scene layering boundaries, and
// Naga v27 WGSL compilation.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  coreSourceDir,
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  loadNagaAndPreprocess,
  repoRoot,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess } = await loadNagaAndPreprocess();

const { ShaderSourceId } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const FeatureRendererKey = (
  await import(
    pathToFileURL(path.join(engineSourceDir, "Renderer/FeatureRendererKey.js"))
      .href
  )
).default;
const Cartesian3 = (
  await import(pathToFileURL(path.join(coreSourceDir, "Cartesian3.js")).href)
).default;
const {
  DEFAULT_VEGETATION_LOD_CHAIN,
  selectModelLodStage,
  encodeOctahedralImpostorUv,
  decodeOctahedralImpostorUv,
} = await importBundledTs("Scene/Model/ModelLodChain.ts");
const {
  VEGETATION_MAX_INSTANCES,
  VEGETATION_INSTANCE_STRIDE_BYTES,
  VEGETATION_INSTANCE_FLOATS,
  computeGeodeticEnuFrame,
  encodeRteHighLow,
  evaluateCrysisMainBend,
  scatterVegetationCpuTwin,
  VegetationScatterCollection,
} = await importBundledTs("Scene/VegetationScatterCollection.ts");
const { WebGPUVegetationScatterRenderer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUVegetationScatterRenderer.ts",
);
const {
  VIIRS_NIGHT_PERMISSIVE_SOURCES,
  extractViirsSkyGlowContributors,
  packViirsSkyGlowUniformsRTE,
  evaluateViirsSurfaceEmission,
} = await importBundledTs("Scene/Atmosphere/ViirsBlackMarbleCoupler.ts");

describe("WebGPU Biome Vegetation, VIIRS Night Cities & Layer Hygiene", () => {
  it("validates VegetationScatter, VegetationPBR, and BlackMarbleSkyGlow through Naga v27", () => {
    const scatterRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/VegetationScatter.wgsl",
      ),
      "utf8",
    );
    const pbrRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/VegetationPBR.wgsl"),
      "utf8",
    );
    const skyGlowRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/BlackMarbleSkyGlow.wgsl",
      ),
      "utf8",
    );

    assert.doesNotThrow(() => naga.validate_wgsl(preprocess(scatterRaw, 0)));
    assert.doesNotThrow(() => naga.validate_wgsl(preprocess(pbrRaw, 0)));
    assert.doesNotThrow(() => naga.validate_wgsl(preprocess(skyGlowRaw, 0)));
    assert.equal(FeatureRendererKey.VEGETATION_SCATTER, 58);
    assert.equal(FeatureRendererKey.COUNT, 60);
    assert.equal(ShaderSourceId.VEGETATION_SCATTER, 128);
    assert.equal(ShaderSourceId.VEGETATION_RENDER, 129);
  });

  it("provides a 4-stage ModelLodChain with hysteresis and octahedral impostor encoding", () => {
    assert.equal(DEFAULT_VEGETATION_LOD_CHAIN.length, 4);
    assert.equal(selectModelLodStage(48, 120).stage.name, "full-mesh");
    assert.equal(selectModelLodStage(20, 900).stage.name, "simplified-mesh");
    assert.equal(
      selectModelLodStage(6, 5000).stage.name,
      "octahedral-impostor",
    );
    assert.equal(
      selectModelLodStage(1, 25000).stage.name,
      "terrain-detail-albedo",
    );

    // Hysteresis keeps stage 0 right inside its 12% overlap margin.
    assert.equal(selectModelLodStage(33, 370, 0).stageIndex, 0);

    for (const [dx, dy, dz] of [
      [0, 0, 1],
      [0.4, -0.3, 0.85],
      [-0.7, 0.2, 0.68],
    ]) {
      const [u, v] = encodeOctahedralImpostorUv(dx, dy, dz);
      const [rx, ry, rz] = decodeOctahedralImpostorUv(u, v);
      const len = Math.hypot(dx, dy, dz);
      assert.ok(Math.abs(rx - dx / len) < 1e-5);
      assert.ok(Math.abs(ry - dy / len) < 1e-5);
      assert.ok(Math.abs(rz - dz / len) < 1e-5);
    }
  });

  it("maintains sub-millimeter RTE precision, WGS84 ENU stems, Crysis bend, and WebGL2 CPU fallback", () => {
    assert.equal(VEGETATION_MAX_INSTANCES, 65536);
    assert.equal(VEGETATION_INSTANCE_STRIDE_BYTES, 48);
    assert.equal(VEGETATION_INSTANCE_FLOATS, 12);

    const exact = Cartesian3.fromRadians(-2.14159, 0.654321, 1234.5678);
    const rte = encodeRteHighLow(exact.x, exact.y, exact.z);
    const errMeters = Math.hypot(
      rte.high[0] + rte.low[0] - exact.x,
      rte.high[1] + rte.low[1] - exact.y,
      rte.high[2] + rte.low[2] - exact.z,
    );
    assert.ok(
      errMeters < 1e-3,
      `RTE high+low error at Earth radius should stay < 1mm (got ${errMeters}m)`,
    );

    const enu = computeGeodeticEnuFrame(exact.x, exact.y, exact.z);
    const dotEN =
      enu.east[0] * enu.north[0] +
      enu.east[1] * enu.north[1] +
      enu.east[2] * enu.north[2];
    const dotEU =
      enu.east[0] * enu.up[0] +
      enu.east[1] * enu.up[1] +
      enu.east[2] * enu.up[2];
    const dotNU =
      enu.north[0] * enu.up[0] +
      enu.north[1] * enu.up[1] +
      enu.north[2] * enu.up[2];
    assert.ok(Math.abs(dotEN) < 1e-12);
    assert.ok(Math.abs(dotEU) < 1e-12);
    assert.ok(Math.abs(dotNU) < 1e-12);

    const origStem = [0.25, -0.1, 6.0];
    const origLen = Math.hypot(...origStem);
    const bent = evaluateCrysisMainBend(
      origStem[0],
      origStem[1],
      origStem[2],
      12.0,
      -5.0,
      0.06,
    );
    assert.ok(Math.abs(Math.hypot(...bent) - origLen) < 1e-6);

    const runA = scatterVegetationCpuTwin({
      west: -2.142,
      south: 0.654,
      east: -2.14,
      north: 0.656,
      gridCols: 16,
      gridRows: 16,
      maxInstances: 999999,
      seed: 42,
      worldCoverClasses: new Uint8Array([10, 10, 80, 10]),
      gridWidth: 2,
      gridHeight: 2,
    });
    const runB = scatterVegetationCpuTwin({
      west: -2.142,
      south: 0.654,
      east: -2.14,
      north: 0.656,
      gridCols: 16,
      gridRows: 16,
      seed: 42,
      worldCoverClasses: new Uint8Array([10, 10, 80, 10]),
      gridWidth: 2,
      gridHeight: 2,
    });
    assert.equal(runA.instanceCount, runB.instanceCount);
    assert.ok(runA.instanceCount > 0 && runA.instanceCount < 256);

    const offCollection = new VegetationScatterCollection({
      show: false,
      west: -2.142,
      south: 0.654,
      east: -2.14,
      north: 0.656,
    });
    assert.equal(offCollection.buildWebGL2Fallback(200, 30), null);

    const fallbackCollection = new VegetationScatterCollection({
      show: true,
      west: -2.142,
      south: 0.654,
      east: -2.14,
      north: 0.656,
      gridCols: 8,
      gridRows: 8,
    });
    const webglBatch = fallbackCollection.buildWebGL2Fallback(200, 40);
    assert.ok(webglBatch !== null && webglBatch.instanceCount === 64);
    assert.equal(webglBatch.castsCsmShadow, true);

    const fake = createFakeGpuDevice();
    const renderer = new WebGPUVegetationScatterRenderer();
    const drawState = renderer.update(fake.device, fallbackCollection);
    assert.ok(drawState !== null);
    assert.equal(fake.computePasses.length, 1);
    assert.equal(drawState.castsCsmShadow, true);
    renderer.destroy();
    assert.ok(fake.buffers.every((b) => b.destroyed));
  });

  it("enforces permissive VIIRS night sources, pre-tonemap linear-HDR emission, and ESLint layer rules", () => {
    for (const src of VIIRS_NIGHT_PERMISSIVE_SOURCES) {
      assert.ok(!src.license.toLowerCase().includes("odbl"));
      assert.equal(src.allowsCommercialStaticEmbed, true);
    }

    assert.throws(() =>
      extractViirsSkyGlowContributors([
        {
          longitudeRad: -2.13,
          latitudeRad: 0.66,
          viirsRadianceNwCm2Sr: 40,
          sourceId: "bad-osm",
          license: "ODbL-1.0",
        },
      ]),
    );

    const cameraWC = Cartesian3.fromRadians(-2.13, 0.66, 2500.0);
    const out = new Float32Array(32);
    const packedCount = packViirsSkyGlowUniformsRTE(
      [
        {
          longitudeRad: -2.13,
          latitudeRad: 0.66,
          viirsRadianceNwCm2Sr: 55.0,
          roadDensity: 0.85,
          ledFraction: 0.6,
        },
      ],
      cameraWC,
      out,
    );
    assert.equal(packedCount, 1);
    assert.ok(Math.hypot(out[0], out[1], out[2]) < 5000.0);
    assert.ok(out[3] !== 0.0);

    const nightGlow = evaluateViirsSurfaceEmission({
      viirsRadianceNwCm2Sr: 45.0,
      roadDensity: 0.9,
      buildingFraction: 0.8,
      cameraDistanceMeters: 800.0,
      sunElevationSin: -0.25,
    });
    const dayGlow = evaluateViirsSurfaceEmission({
      viirsRadianceNwCm2Sr: 45.0,
      roadDensity: 0.9,
      buildingFraction: 0.8,
      cameraDistanceMeters: 800.0,
      sunElevationSin: 0.45,
    });
    assert.equal(nightGlow.stage, "linear-hdr-pre-tonemap");
    assert.ok(nightGlow.emissiveRgb[0] > 0.2);
    assert.ok(nightGlow.streetBloomIntensity > 0.1);
    assert.equal(dayGlow.emissiveRgb[0], 0.0);

    const eslintText = readFileSync(
      path.join(repoRoot, "eslint.config.js"),
      "utf8",
    );
    assert.ok(eslintText.includes("no-restricted-imports"));
    assert.ok(eslintText.includes("Renderer/WebGPU/*"));
  });
});
