// water-underwater-bathymetry-support.mjs — Phase 13 multi-biome optics & showcase assertions.
// @purpose Companion assertion helper for water-underwater-bathymetry-regimes.spec.mjs covering Case-2 CDOM/Chl-a/SPM bio-optics, fetch-limited JONSWAP & river flow advection, OSM biome tags, landmarks, and Sandcastle2 bookmarks.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { readEngineShader } from "../lib/engine-shader-source.mjs";

export function assertPhase13MultiBiomeRealism({
  root,
  GlobeWater,
  JerlovWaterType,
  OsmWaterTypeAdapter,
  WaterType,
  buildProceduralBathymetryTensor,
  evaluateCase2BioOpticalIOP,
  evaluateFetchLimitedWaveSpectrum,
}) {
  const swampOptics = evaluateCase2BioOpticalIOP({
    cdomConcentration: 1.4,
    chlorophyllConcentration: 1.2,
    mineralSpmConcentration: 0.18,
    stagnantMarginFactor: 0.85,
  });
  assert.ok(
    swampOptics.sigmaA.b > swampOptics.sigmaA.g * 2.5 &&
      swampOptics.sigmaA.b > swampOptics.sigmaA.r * 2.5 &&
      swampOptics.gordonSubsurfaceAlbedo.r >
        swampOptics.gordonSubsurfaceAlbedo.b,
    "CDOM humic tannin absorption must extinguish blue far more strongly than green/red and shift Gordon albedo toward warm amber-brown",
  );
  assert.ok(
    swampOptics.duckweedMatCoverage > 0.35 &&
      swampOptics.biogenicIridescenceStrength > 0.4,
    "Swamp/wetland IOP must activate duckweed mat coverage and biogenic thin-film iridescence",
  );

  const glacialOptics = evaluateCase2BioOpticalIOP({
    cdomConcentration: 0.02,
    chlorophyllConcentration: 0.04,
    mineralSpmConcentration: 1.25,
    glacialRockFlourFraction: 1.0,
  });
  assert.ok(
    glacialOptics.sigmaBb.g > 0.14 &&
      glacialOptics.sigmaBb.b > 0.14 &&
      glacialOptics.gordonSubsurfaceAlbedo.g >
        glacialOptics.gordonSubsurfaceAlbedo.r,
    "Glacial rock-flour SPM must produce high cyan-turquoise backscattering albedo",
  );

  const hypersalineOptics = evaluateCase2BioOpticalIOP({
    cdomConcentration: 0.08,
    chlorophyllConcentration: 0.05,
    mineralSpmConcentration: 0.35,
    salinityPermil: 290.0,
  });
  assert.ok(
    hypersalineOptics.refractiveIndex > 1.35 &&
      hypersalineOptics.haliteSaltCrustFactor > 0.85,
    `Hypersaline brine must elevate index of refraction above 1.35 (got ${hypersalineOptics.refractiveIndex}) and activate halite salt-crust rim`,
  );

  const swampWave = evaluateFetchLimitedWaveSpectrum({
    fetchMeters: 90.0,
    windSpeedMetersPerSecond: 6.0,
    vegetationCanopyDamping: 0.85,
  });
  const lakeWave = evaluateFetchLimitedWaveSpectrum({
    fetchMeters: 4500.0,
    windSpeedMetersPerSecond: 8.5,
  });
  const oceanWave = evaluateFetchLimitedWaveSpectrum({
    fetchMeters: 500000.0,
    windSpeedMetersPerSecond: 12.0,
  });
  const riverFlow = evaluateFetchLimitedWaveSpectrum({
    fetchMeters: 320.0,
    windSpeedMetersPerSecond: 4.0,
    waterDepthMeters: 1.4,
    flowSpeedMetersPerSecond: 2.4,
    riverBedSlope: 0.025,
    timeSeconds: 1.25,
  });

  assert.equal(
    swampWave.octaveWeights.swell150m,
    0.0,
    "Short-fetch swamp (90 m) must suppress 150 m ocean swell to zero",
  );
  assert.ok(
    swampWave.glassMirrorCalmFactor > 0.75,
    "Sheltered canopy-damped swamp must exhibit high glass-mirror calm factor",
  );
  assert.ok(
    lakeWave.octaveWeights.swell150m === 0.0 &&
      lakeWave.octaveWeights.windWave15m > 0.45 &&
      oceanWave.octaveWeights.swell150m === 1.0,
    "Inland lake (4.5 km fetch) must retain 15 m wind chop while suppressing 150 m open-ocean swell",
  );
  assert.ok(
    riverFlow.anisotropicFlowAdvection.riffleChevronIntensity > 0.25 &&
      Math.abs(
        riverFlow.anisotropicFlowAdvection.phaseBlendWeight0 +
          riverFlow.anisotropicFlowAdvection.phaseBlendWeight1 -
          1.0,
      ) < 1e-6,
    "River flow advection must synthesize V-chevron riffles and unit-sum 2-phase sawtooth weights",
  );

  assert.equal(
    OsmWaterTypeAdapter.classifyTags({ wetland: "swamp" }).waterType,
    WaterType.SWAMP,
  );
  assert.equal(
    OsmWaterTypeAdapter.classifyTags({ water: "glacial_lake" }).waterType,
    WaterType.DEEP_GLACIAL_LAKE,
  );
  assert.equal(
    OsmWaterTypeAdapter.classifyTags({ water: "rift_lake" }).waterType,
    WaterType.ANCIENT_RIFT_LAKE,
  );
  assert.equal(
    OsmWaterTypeAdapter.classifyTags({ water: "salt_lake" }).waterType,
    WaterType.HYPERSALINE_LAKE,
  );
  assert.equal(
    OsmWaterTypeAdapter.classifyTags({ water: "blackwater" }).waterType,
    WaterType.BLACKWATER_RIVER,
  );
  assert.equal(
    OsmWaterTypeAdapter.classifyTags({ water: "estuary" }).waterType,
    WaterType.ESTUARY,
  );

  const mockScene = { primitives: { add() {}, remove() {} } };
  const water = new GlobeWater(mockScene, {});
  const baikalBiome = water.evaluateBiomeOptics(WaterType.ANCIENT_RIFT_LAKE);
  assert.equal(baikalBiome.waterType, WaterType.ANCIENT_RIFT_LAKE);
  assert.ok(baikalBiome.waveSpectrum.octaveWeights.chop50m > 0.8);

  const tensor = buildProceduralBathymetryTensor(360, 181);
  const baikal = tensor.sample(
    (108.0 * Math.PI) / 180.0,
    (53.5 * Math.PI) / 180.0,
  );
  const glacial = tensor.sample(
    (-116.2 * Math.PI) / 180.0,
    (51.4 * Math.PI) / 180.0,
  );
  const everglades = tensor.sample(
    (-80.8 * Math.PI) / 180.0,
    (25.6 * Math.PI) / 180.0,
  );
  assert.ok(
    baikal.depthMeters > 1000.0 && baikal.jerlovType === JerlovWaterType.TYPE_I,
    `Lake Baikal landmark must resolve to >1000 m depth and Jerlov Type I clarity, got depth=${baikal.depthMeters}`,
  );
  assert.equal(
    glacial.jerlovType,
    JerlovWaterType.COASTAL_5,
    "Canadian Rockies glacial lake landmark must resolve to Jerlov Coastal 5 rock-flour scattering",
  );
  assert.equal(
    everglades.jerlovType,
    JerlovWaterType.COASTAL_9,
    "Florida Everglades swamp landmark must resolve to Jerlov Coastal 9 CDOM/peat",
  );

  const globeWgsl = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl", {
    eol: "native",
  });
  for (const sym of [
    "fn evaluateMultiBiomeHydroOptics(",
    "riftGrabenDropoff",
    "cdomTanninAbsorption",
    "glacialRockFlourGlow",
    "fetchWaveAttenuation",
    "riverFlowAdvection",
    "swampDuckweedMat",
    "biogenicIridescence",
    "haliteSaltCrustRim",
    "riftMethaneIce",
    "localHorizonReflection",
  ]) {
    assert.ok(globeWgsl.includes(sym), `GlobeTerrain.wgsl missing ${sym}`);
  }

  const oceanSurfaceWgsl = readEngineShader(
    "Shaders/WebGPU/Ocean/OceanSurface.wgsl",
  );
  const oceanOpticsChunk = fs
    .readFileSync(
      path.resolve(
        root,
        "packages/engine/Source/Renderer/WebGPU/WebGPUWgslOceanChunks.ts",
      ),
      "utf8",
    )
    .replace(/\r\n/g, "\n");
  assert.ok(
    oceanSurfaceWgsl.includes(
      '//>>include "chunks/ocean/oceanShadingHelpers"',
    ) &&
      !oceanSurfaceWgsl.includes("horizonConeGate") &&
      !oceanOpticsChunk.includes("horizonConeGate") &&
      oceanOpticsChunk.includes(
        "let skyColor = mix(horizonSkyH, zenithH, pow(skyUpH, OceanHalf(0.62)));",
      ),
    "the ocean sky optics chunk blends the horizon sky into the zenith over pow(skyUp, 0.62) with no horizon-cone sky occlusion term",
  );

  const galleryDir = path.resolve(
    root,
    "packages/sandcastle/gallery/webgpu-global-water-weather",
  );
  const mainJs = fs.readFileSync(path.join(galleryDir, "main.js"), "utf8");
  const indexHtml = fs.readFileSync(
    path.join(galleryDir, "index.html"),
    "utf8",
  );
  for (const biomeBookmark of [
    "baikalRift",
    "evergladesSwamp",
    "rockiesGlacial",
    "deadSeaBrine",
  ]) {
    assert.ok(
      mainJs.includes(`${biomeBookmark}: {`) &&
        indexHtml.includes(`flyToLocation('${biomeBookmark}')`),
      `Sandcastle2 showcase must expose multi-biome bookmark '${biomeBookmark}'`,
    );
  }
}
