// Verifies Track 1 (OceanTierCoupling GPU uniform lane packing), Track 3A
// (global camera-following vegetation streaming + terrain elevation + ocean
// exclusion), and Track 3B (global 64-corridor permissive VIIRS catalog +
// tileProvider streaming groundwork).
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  coreSourceDir,
  createFakeGpuDevice,
  ensureWave11HooksRegistered,
  importBundledTs,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();

const Cartesian3 = (
  await import(pathToFileURL(path.join(coreSourceDir, "Cartesian3.js")).href)
).default;
const {
  applyOceanTierCoupling,
  packOceanTierCouplingUniform,
  decodeOceanTierCouplingUniform,
} = await importBundledTs("Renderer/WebGPU/WebGPUOceanTierCoupling.ts");
const {
  VegetationScatterCollection,
  resolveGlobalVegetationBiome,
  computeSnappedGlobalVegetationCell,
} = await importBundledTs("Scene/VegetationScatterCollection.ts");
const { WebGPUVegetationScatterRenderer } = await importBundledTs(
  "Renderer/WebGPU/WebGPUVegetationScatterRenderer.ts",
);
const {
  GLOBAL_VIIRS_CITY_CORRIDORS,
  queryGlobalViirsCells,
  updateSceneNightCityLights,
} = await importBundledTs("Scene/Atmosphere/ViirsNightCityController.ts");

describe("Global Ocean Tier Coupling, Vegetation Streaming [WIP], and VIIRS Catalog [WIP]", () => {
  it("packs OceanTierCoupling weights into negative cascadeLengths.w only when enabled", () => {
    const primOff = { enableTierCoupling: false, _cdlodEnabled: true };
    assert.equal(packOceanTierCouplingUniform(primOff, 3), 3);
    assert.equal(decodeOceanTierCouplingUniform(3).active, false);

    const primOn = {
      enableTierCoupling: true,
      _cdlodEnabled: true,
      _windSpeed: 14.0,
      _windDirX: 0.707,
      _windDirZ: 0.707,
    };
    const outcome = applyOceanTierCoupling(primOn, {
      camera: {
        positionWC: Cartesian3.fromDegrees(-159.5, 22.25, 35.0),
        positionCartographic: {
          longitude: -2.78,
          latitude: 0.388,
          height: 35.0,
        },
      },
    });
    assert.equal(outcome.coupled, true);
    const lane = packOceanTierCouplingUniform(primOn, 3);
    assert.ok(lane < -0.5, `Expected negative coupled lane, got ${lane}`);
    const decoded = decodeOceanTierCouplingUniform(lane);
    assert.equal(decoded.active, true);
    assert.ok(Math.abs(decoded.ssrWeight - primOn._ssrWeight) <= 0.011);
    assert.ok(Math.abs(decoded.envMapWeight - primOn._envMapWeight) <= 0.011);
  });

  it("streams world-locked global vegetation cells across biomes, clamps to DEM, rejects water, and hides at orbit", () => {
    assert.equal(
      resolveGlobalVegetationBiome(0, (-3.1 * Math.PI) / 180, 120).biome,
      "tropical-canopy",
    );
    assert.equal(
      resolveGlobalVegetationBiome(0, (62.1 * Math.PI) / 180, 200).biome,
      "boreal-conifer",
    );
    assert.equal(
      resolveGlobalVegetationBiome(0, (37.7 * Math.PI) / 180, 2900).biome,
      "alpine-rock",
    );

    const cellA = computeSnappedGlobalVegetationCell(
      -2.1378,
      0.6591,
      240,
      950,
      2026,
    );
    const cellB = computeSnappedGlobalVegetationCell(
      -2.137801,
      0.659101,
      240,
      950,
      2026,
    );
    assert.equal(cellA.cellKey, cellB.cellKey);
    assert.equal(cellA.cellSeed, cellB.cellSeed);

    const fake = createFakeGpuDevice();
    const renderer = new WebGPUVegetationScatterRenderer();

    // Land site in Yosemite (high elevation temperate)
    const collection = new VegetationScatterCollection({
      show: true,
      globalStreaming: true,
      gridCols: 12,
      gridRows: 12,
      elevationSampler: () => 1220.0,
    });
    const yosemitePos = Cartesian3.fromDegrees(-119.59, 37.74, 1450);
    collection.update({
      camera: {
        positionWC: yosemitePos,
        positionCartographic: {
          longitude: (-119.59 * Math.PI) / 180,
          latitude: (37.74 * Math.PI) / 180,
          height: 1450,
        },
      },
      context: {
        getFeatureRenderer: () => ({
          update: (c, fs) => renderer.update(fake.device, c, undefined, fs),
        }),
      },
    });
    assert.equal(collection.streamingStats.wip, true);
    assert.equal(collection.streamingStats.active, true);
    assert.equal(collection.streamingStats.biome, "temperate-forest");
    assert.ok(collection.streamingStats.instanceCount > 0);
    assert.equal(collection.streamingStats.waterRejectedCells, 0);
    assert.ok(
      Math.abs(collection.streamingStats.meanElevationMeters - 1220) < 1,
    );

    // Move over open ocean (elevation 0 <= minLandElevationMeters): all cells rejected
    collection.options.elevationSampler = () => 0.0;
    collection.markDirty();
    const oceanPos = Cartesian3.fromDegrees(-159.5, 22.25, 200);
    collection.update({
      camera: {
        positionWC: oceanPos,
        positionCartographic: {
          longitude: (-159.5 * Math.PI) / 180,
          latitude: (22.25 * Math.PI) / 180,
          height: 200,
        },
      },
      context: {
        getFeatureRenderer: () => ({
          update: (c, fs) => renderer.update(fake.device, c, undefined, fs),
        }),
      },
    });
    assert.equal(collection.streamingStats.instanceCount, 0);
    assert.ok(collection.streamingStats.waterRejectedCells > 0);

    // Move to orbital altitude (500 km): streaming deactivates cleanly
    collection.options.elevationSampler = () => 100.0;
    collection.markDirty();
    collection.update({
      camera: {
        positionWC: Cartesian3.fromDegrees(-60.6, -3.1, 500000),
        positionCartographic: {
          longitude: (-60.6 * Math.PI) / 180,
          latitude: (-3.1 * Math.PI) / 180,
          height: 500000,
        },
      },
      context: {},
    });
    assert.equal(collection.streamingStats.active, false);
    renderer.destroy();
  });

  it("serves 64+ permissive global VIIRS corridors dynamically across continents and triggers async tileProvider", async () => {
    assert.ok(GLOBAL_VIIRS_CITY_CORRIDORS.length >= 60);
    for (const c of GLOBAL_VIIRS_CITY_CORRIDORS) {
      assert.equal(c.license, "Public-Domain");
      assert.ok(!c.sourceId.toLowerCase().includes("osm"));
    }

    const tokyoQ = queryGlobalViirsCells(
      Cartesian3.fromDegrees(139.7, 35.6, 800000),
    );
    assert.equal(tokyoQ.nearestCorridorName, "Tokyo");
    assert.ok(tokyoQ.cells.length >= 8);

    const europeQ = queryGlobalViirsCells(
      Cartesian3.fromDegrees(2.3, 48.8, 800000),
    );
    assert.equal(europeQ.nearestCorridorName, "Paris");

    const nycQ = queryGlobalViirsCells(
      Cartesian3.fromDegrees(-74.0, 40.7, 800000),
    );
    assert.equal(nycQ.nearestCorridorName, "New York-Newark");

    let providerCalls = 0;
    const scene = {
      nightCityLights: {
        enabled: true,
        globalCatalog: true,
        tileProvider: async () => {
          providerCalls += 1;
          return [
            {
              longitudeRad: (31.24 * Math.PI) / 180,
              latitudeRad: (30.04 * Math.PI) / 180,
              viirsRadianceNwCm2Sr: 120,
              sourceId: "nasa-viirs-black-marble",
              license: "Public-Domain",
            },
          ];
        },
      },
    };
    const fs = {
      camera: { positionWC: Cartesian3.fromDegrees(31.23, 30.04, 900000) },
      context: { uniformState: { sunDirectionWC: { x: -1, y: 0, z: 0 } } },
    };
    const pub = updateSceneNightCityLights(scene, fs);
    assert.ok(pub !== null);
    assert.equal(pub.wip, true);
    assert.equal(pub.mode, "global-catalog");
    assert.ok(pub.activeRegionName?.includes("Cairo"));
    assert.ok(pub.contributorCount > 0);
    assert.equal(providerCalls, 1);
    // Repeated call on same 10-deg tile hits LRU cache (no duplicate fetch).
    await new Promise((r) => setTimeout(r, 10));
    updateSceneNightCityLights(scene, fs);
    assert.equal(providerCalls, 1);
  });
});
