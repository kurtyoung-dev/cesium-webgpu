// Verifies unified 7-tier water contracts, WebGPUOceanTypes re-exports,
// permissive GPU hydrography pyramid building, WaterClipmap integration,
// altitude-scaled SSR handover, OceanSurface flight-altitude env reflections,
// and Naga v27 WGSL compilation across OceanSurface, WaterShallowSwe,
// ScreenSpaceReflections, WaterClipmapBake, and GlobeTerrain.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, defaultVariant } = await loadNagaAndPreprocess();

const { ShaderDefine, ShaderDefineHi, ShaderDefineExt } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const {
  WATER_TIER_COUNT,
  WATER_TIER_IDS,
  WATER_TIER_CATALOG,
  UNIFIED_WAVE_UNIFORM_FLOATS,
  resolveActiveWaterTier,
  computeSsrEnvMapHandover,
  coupleSynopticWindAndBathymetry,
  packUnifiedWaveState,
} = await importBundledTs("Scene/WaterTierContract.ts");
const WebGPUOceanTypes = await importBundledTs(
  "Renderer/WebGPU/WebGPUOceanTypes.ts",
);
const {
  HYDROGRAPHY_PERMISSIVE_SOURCES,
  evaluateWorldCoverHydroClass,
  encodeBathymetryDepthByte,
  decodeBathymetryDepthByte,
  buildHydrographyPyramidTile,
  shouldBypassHeuristicWaterMask,
} = await importBundledTs("Scene/HydrographyMaskPyramid.ts");
const { prepareWaterClipmapGpuInputs } = await importBundledTs(
  "Renderer/WebGPU/WebGPUWaterClipmapCompute.ts",
);
const { computeAltitudeScaledSsrParams } = await importBundledTs(
  "Renderer/WebGPU/WebGPUSSREffect.ts",
);

describe("WebGPU Global Water Tiers, Hydrography Pyramid & Flight Reflections", () => {
  it("validates OceanSurface, WaterShallowSwe, ScreenSpaceReflections, WaterClipmapBake, and GlobeTerrain through Naga v27", () => {
    const readWgsl = (rel) =>
      readFileSync(path.join(engineSourceDir, "Shaders/WebGPU", rel), "utf8");
    const oceanRaw = readWgsl("Ocean/OceanSurface.wgsl");
    const sweRaw = readWgsl("Ocean/WaterShallowSwe.wgsl");
    const ssrRaw = readWgsl("PostProcess/ScreenSpaceReflections.wgsl");
    const clipRaw = readWgsl("Globe/WaterClipmapBake.wgsl");
    const globeRaw = readWgsl("Globe/GlobeTerrain.wgsl");

    const cases = [
      ["OceanSurface planar", preprocess(oceanRaw, defaultVariant, 0, 0)],
      [
        "OceanSurface LOG_DEPTH",
        preprocess(oceanRaw, ShaderDefine.LOG_DEPTH, 0, 0),
      ],
      [
        "OceanSurface CDLOD",
        preprocess(
          oceanRaw,
          defaultVariant,
          0,
          ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
        ),
      ],
      [
        "OceanSurface LOG_DEPTH + CDLOD",
        preprocess(
          oceanRaw,
          ShaderDefine.LOG_DEPTH,
          0,
          ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
        ),
      ],
      ["WaterShallowSwe", preprocess(sweRaw, 0)],
      ["ScreenSpaceReflections default", preprocess(ssrRaw, 0)],
      [
        "ScreenSpaceReflections LOG_DEPTH",
        preprocess(ssrRaw, ShaderDefine.LOG_DEPTH),
      ],
      ["WaterClipmapBake", preprocess(clipRaw, 0)],
      [
        "GlobeTerrain ENHANCED_OCEAN + WATER_TOROIDAL_CLIPMAP",
        preprocess(
          globeRaw,
          ShaderDefine.LOG_DEPTH,
          ShaderDefineHi.ENHANCED_OCEAN,
          ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
        ),
      ],
    ];

    for (const [label, wgsl] of cases) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(wgsl),
        `${label} should pass Naga v27 validation`,
      );
    }
    assert.ok(
      oceanRaw.includes("evaluateFlightAltitudeEnvReflection"),
      "OceanSurface.wgsl must define evaluateFlightAltitudeEnvReflection",
    );
  });

  it("unifies all 7 water tiers, synoptic+bathymetry coupling, and 24-float uniform packing", () => {
    assert.equal(WATER_TIER_COUNT, 7);
    assert.equal(WATER_TIER_CATALOG.length, 7);
    assert.equal(UNIFIED_WAVE_UNIFORM_FLOATS, 24);
    assert.equal(
      WebGPUOceanTypes.WATER_TIER_COUNT,
      WATER_TIER_COUNT,
      "WebGPUOceanTypes must re-export WaterTierContract constants",
    );
    assert.equal(
      WebGPUOceanTypes.resolveOceanIfftKernel("pingpong"),
      "pingpong",
    );
    assert.equal(
      WebGPUOceanTypes.resolveOceanIfftKernel("stockham"),
      "stockham",
    );

    assert.equal(
      resolveActiveWaterTier({ eyeHeightMeters: 100, isWebGLFallback: true })
        .id,
      WATER_TIER_IDS.CLASSIC_WEBGL_PARITY,
    );
    assert.equal(
      resolveActiveWaterTier({
        eyeHeightMeters: 10,
        submergedDepthMeters: 5.0,
      }).id,
      WATER_TIER_IDS.UNDERWATER_PELAGIC_OPTICS,
    );
    assert.equal(
      resolveActiveWaterTier({
        eyeHeightMeters: 250,
        inlandClipmapActive: true,
      }).id,
      WATER_TIER_IDS.INLAND_CLIPMAP_HYDROGRAPHY,
    );
    assert.equal(
      resolveActiveWaterTier({
        eyeHeightMeters: 200,
        shallowSweActive: true,
        waterDepthMeters: 8.0,
      }).id,
      WATER_TIER_IDS.COASTAL_SHALLOW_SWE,
    );
    assert.equal(
      resolveActiveWaterTier({ eyeHeightMeters: 3000, cdlodEnabled: true }).id,
      WATER_TIER_IDS.ELLIPSOIDAL_CDLOD_FFT,
    );
    assert.equal(
      resolveActiveWaterTier({ eyeHeightMeters: 300, planarOceanEnabled: true })
        .id,
      WATER_TIER_IDS.PLANAR_REGIONAL_FFT,
    );
    assert.equal(
      resolveActiveWaterTier({
        eyeHeightMeters: 20000,
        enhancedOceanEnabled: true,
      }).id,
      WATER_TIER_IDS.GLOBE_ENHANCED_OCEAN,
    );

    const stormShallow = coupleSynopticWindAndBathymetry({
      synopticSource: {
        windU: 16.0,
        windV: 8.0,
        pressureHpa: 988.0,
        cloudCoverage: 0.85,
        precipitationRate: 0.3,
      },
      waterDepthMeters: 3.5,
      coastDistanceMeters: 30.0,
      eyeHeightMeters: 50.0,
    });
    const calmDeep = coupleSynopticWindAndBathymetry({
      synopticSource: { windU: 2.0, windV: 0.5, pressureHpa: 1018.0 },
      waterDepthMeters: 4200.0,
      coastDistanceMeters: 50000.0,
      eyeHeightMeters: 8500.0,
    });

    assert.ok(
      stormShallow.significantWaveHeightM > calmDeep.significantWaveHeightM,
      "storm shallow water should have larger significant wave height than calm sea",
    );
    assert.ok(
      stormShallow.breakingSurfIntensity > calmDeep.breakingSurfIntensity,
      "coastal shallow surf zone must exceed deep ocean breaking intensity",
    );
    assert.ok(
      stormShallow.ssrWeight > calmDeep.ssrWeight &&
        calmDeep.envMapWeight > stormShallow.envMapWeight,
      "high altitude must shift reflection weight from SSR to dynamic env-map",
    );

    for (const sample of [stormShallow, calmDeep]) {
      const packed = packUnifiedWaveState(sample);
      assert.equal(packed.length, UNIFIED_WAVE_UNIFORM_FLOATS);
      for (let i = 0; i < packed.length; i++) {
        assert.ok(Number.isFinite(packed[i]), `packed[${i}] must be finite`);
      }
    }
  });

  it("builds permissive GPU hydrography pyramids and integrates with prepareWaterClipmapGpuInputs", () => {
    assert.ok(HYDROGRAPHY_PERMISSIVE_SOURCES.length >= 4);
    for (const src of HYDROGRAPHY_PERMISSIVE_SOURCES) {
      assert.ok(
        !src.license.toLowerCase().includes("odbl"),
        `Source ${src.id} must not use ODbL`,
      );
      assert.equal(src.allowsCommercialStaticEmbed, true);
    }

    assert.throws(() =>
      buildHydrographyPyramidTile({
        width: 8,
        height: 8,
        west: -0.1,
        south: 0.5,
        east: 0.1,
        north: 0.7,
        sourceId: "bad-osm",
        license: "ODbL-1.0",
      }),
    );

    assert.equal(evaluateWorldCoverHydroClass(80).isWater, true);
    assert.equal(evaluateWorldCoverHydroClass(90).label, "wetland");
    assert.equal(evaluateWorldCoverHydroClass(95).label, "mangrove");
    assert.equal(evaluateWorldCoverHydroClass(10).isWater, false);

    for (const depth of [1.0, 25.0, 400.0, 3800.0]) {
      const encoded = encodeBathymetryDepthByte(depth);
      const decoded = decodeBathymetryDepthByte(encoded);
      assert.ok(
        Math.abs(decoded - depth) <= Math.max(2.0, depth * 0.08),
        `Bathymetry roundtrip at ${depth}m got ${decoded}m`,
      );
    }

    const wcGrid = new Uint8Array(16).fill(10);
    for (let i = 8; i < 16; i++) {
      wcGrid[i] = 80;
    }
    const pyramid = buildHydrographyPyramidTile({
      width: 16,
      height: 16,
      west: -2.14,
      south: 0.65,
      east: -2.12,
      north: 0.67,
      sourceId: "overture-maps-water",
      license: "CDLA-Permissive-2.0",
      mipLevels: 4,
      worldCoverClasses: wcGrid,
      worldCoverWidth: 4,
      worldCoverHeight: 4,
    });

    assert.equal(pyramid.levels.length, 4);
    assert.equal(pyramid.levels[0].width, 16);
    assert.equal(pyramid.levels[3].width, 2);
    assert.ok(pyramid.waterCoverage >= 0.45 && pyramid.waterCoverage <= 0.55);
    assert.equal(shouldBypassHeuristicWaterMask(pyramid), true);

    const clipInputs = prepareWaterClipmapGpuInputs({
      width: 16,
      height: 16,
      west: -2.14,
      south: 0.65,
      east: -2.12,
      north: 0.67,
      baseRgbaHydro: pyramid.levels[0].hydroRgba,
    });
    assert.equal(clipInputs.width, 16);
    assert.equal(clipInputs.height, 16);
    assert.equal(clipInputs.srcHydroRgba.byteLength, 16 * 16 * 4);
  });

  it("preserves SSR defaults unless ssrAltitudeScaled is enabled and smoothly hands off over 700m-10km", () => {
    const passthrough = computeAltitudeScaledSsrParams({
      altitudeMeters: 8000,
      baseMaxDistance: 200,
      baseReflectionStrength: 0.5,
      enabled: false,
    });
    assert.equal(passthrough.maxDistance, 200);
    assert.equal(passthrough.reflectionStrength, 0.5);

    const seaLevel = computeAltitudeScaledSsrParams({
      altitudeMeters: 20,
      baseMaxDistance: 700,
      baseReflectionStrength: 0.6,
      enabled: true,
    });
    const highFlight = computeAltitudeScaledSsrParams({
      altitudeMeters: 9500,
      baseMaxDistance: 700,
      baseReflectionStrength: 0.6,
      enabled: true,
    });

    assert.ok(seaLevel.ssrWeight > 0.95);
    assert.ok(
      highFlight.reflectionStrength < seaLevel.reflectionStrength * 0.15,
      "SSR reflection strength should gracefully decay by ~10km flight altitude",
    );
    const handoverMid = computeSsrEnvMapHandover(3000, 0.08, 700);
    assert.ok(
      Math.abs(handoverMid.ssrWeight + handoverMid.envMapWeight - 1.0) < 1e-6,
    );
  });
});
