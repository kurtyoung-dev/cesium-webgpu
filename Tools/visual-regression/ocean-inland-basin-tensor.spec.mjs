// ocean-inland-basin-tensor.spec.mjs
// @purpose Verifies OBT1 Public-Domain Ocean/Inland Basin Tensor, WorldTerrainWaterMaskProvider inland lake/river/orthometric-fuse classification, and zero ocean surf/tides on inland water bodies.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { JulianDate } from "@cesium/core";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
enableEngineTsResolution();

const { default: GeoidUndulationGrid } =
  await import("../../packages/engine/Source/Core/GeoidUndulationGrid.js");
const { default: HydroFlowClipmap } =
  await import("../../packages/engine/Source/Scene/HydroFlowClipmap.ts");
const {
  evaluateSurfEligibility,
  MAGIC_OBT1,
  ORTHOMETRIC_OCEAN_FUSE_METERS,
  parseBundledOceanBasinTensor,
  setGlobalBundledOceanBasinTensor,
} = await import("../../packages/engine/Source/Scene/OceanBasinTensorMap.ts");
const { WorldTerrainWaterMaskProvider } =
  await import("../../packages/engine/Source/Scene/WorldTerrainWaterMaskProvider.ts");

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const OBT_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/globalOceanBasinTensor.bin",
);
const EGM_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/Geoid/egm2008-0p5deg.i16",
);
const RAD = Math.PI / 180.0;

function readArrayBuffer(filePath) {
  const buf = fs.readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

test("1. OBT1 binary parses deterministically and separates world oceans from inland lakes, endorheic seas, and rivers", () => {
  const ab = readArrayBuffer(OBT_PATH);
  assert.equal(ab.byteLength, 1_036_812);
  const view = new DataView(ab);
  assert.equal(view.getUint32(0, true), MAGIC_OBT1);

  const tensor = parseBundledOceanBasinTensor(ab);
  assert.equal(tensor.width, 720);
  assert.equal(tensor.height, 360);

  // Flagship exposed ocean coasts MUST have high ocean membership & fetch > 0.7
  const oceans = [
    ["Hanalei Bay", -159.5, 22.21],
    ["Biarritz", -1.56, 43.48],
    ["SF Bay", -122.5, 37.8],
    ["Reykjavik", -21.95, 64.15],
  ];
  for (const [name, lonDeg, latDeg] of oceans) {
    const s = tensor.sample(lonDeg * RAD, latDeg * RAD);
    assert.ok(
      s.oceanMembership01 >= 0.85,
      `${name}: expected oceanMembership01 >= 0.85, got ${s.oceanMembership01}`,
    );
    const elig = evaluateSurfEligibility(
      tensor,
      lonDeg * RAD,
      latDeg * RAD,
      1,
      0.0,
    );
    assert.ok(
      elig > 0.7,
      `${name}: expected surfEligibility > 0.7, got ${elig}`,
    );
  }

  // Flagship inland lakes, endorheic seas & rivers MUST have surfEligibility === 0.0
  const inlands = [
    ["Lake Tahoe", -120.03, 39.09],
    ["Lake Geneva", 6.55, 46.45],
    ["Caspian Sea", 51.0, 41.5],
    ["Dead Sea", 35.5, 31.5],
    ["Lake Superior", -87.0, 47.7],
    ["Amazon Basin", -60.0, -3.13],
  ];
  for (const [name, lonDeg, latDeg] of inlands) {
    const s = tensor.sample(lonDeg * RAD, latDeg * RAD);
    assert.equal(
      s.oceanMembership01,
      0.0,
      `${name}: expected oceanMembership01 === 0, got ${s.oceanMembership01}`,
    );
    assert.equal(
      evaluateSurfEligibility(tensor, lonDeg * RAD, latDeg * RAD, 1, 0.0),
      0.0,
      `${name}: expected surfEligibility === 0.0`,
    );
  }

  // Unmapped elevated alpine reservoir (> +12 m orthometric) MUST get 0.0 surf even on ocean cell
  assert.equal(
    evaluateSurfEligibility(
      tensor,
      -159.5 * RAD,
      22.21 * RAD,
      1,
      ORTHOMETRIC_OCEAN_FUSE_METERS + 400.0,
    ),
    0.0,
  );
});

test("2. WorldTerrainWaterMaskProvider reclassifies inland lakes, preserves L11+ rivers, and enforces CPU EGM2008 +12 m orthometric fuse", () => {
  const obt = parseBundledOceanBasinTensor(readArrayBuffer(OBT_PATH));
  const egm = new GeoidUndulationGrid(readArrayBuffer(EGM_PATH));
  GeoidUndulationGrid.setEgm2008ForTesting(egm);
  setGlobalBundledOceanBasinTensor(obt);

  try {
    const makeTile = (
      keyNum,
      lonDeg,
      latDeg,
      spanDeg,
      minHeightM,
      level = 12,
    ) => {
      const rect = {
        west: (lonDeg - spanDeg * 0.5) * RAD,
        south: (latDeg - spanDeg * 0.5) * RAD,
        east: (lonDeg + spanDeg * 0.5) * RAD,
        north: (latDeg + spanDeg * 0.5) * RAD,
      };
      return {
        level,
        x: keyNum,
        y: keyNum,
        rectangle: rect,
        data: {
          tileBoundingRegion: {
            minimumHeight: minHeightM,
            maximumHeight: minHeightM + 5,
          },
          terrainData: { waterMask: new Uint8Array([255]) },
        },
      };
    };

    const provider = new WorldTerrainWaterMaskProvider();
    provider.setOceanBasinTensor(obt);

    // 2a. Verify high-geoid ocean coasts (+14.15 m Hanalei, +49.24 m Biarritz, +66.54 m Reykjavik)
    //     stay classified as ocean (waterTypeCode === 1) with high fetch nibble (>= 11).
    for (const [name, lonDeg, latDeg] of [
      ["Hanalei Bay", -159.5, 22.21],
      ["Biarritz", -1.56, 43.48],
      ["Reykjavik", -21.95, 64.15],
    ]) {
      const geoidM = egm.sample(lonDeg * RAD, latDeg * RAD);
      assert.ok(
        geoidM > 12.0,
        `${name} must have geoid > +12 m (got ${geoidM})`,
      );
      const tile = makeTile(10, lonDeg, latDeg, 0.05, geoidM);
      provider.clear();
      provider.syncFromQuadtree({ _tilesToRender: [tile] }, undefined);
      const mask = provider.augmentWaterMask(
        new Uint8Array([0]),
        tile.rectangle,
        16,
      );
      assert.ok(mask && mask._rgbaHydroData);
      const centerG = mask._rgbaHydroData[(8 * 16 + 8) * 4 + 1];
      const code = centerG & 0x0f;
      const fetchNibble = (centerG >>> 4) & 0x0f;
      assert.equal(code, 1, `${name}: expected ocean code 1, got ${code}`);
      assert.ok(
        fetchNibble >= 11,
        `${name}: expected fetchNibble >= 11, got ${fetchNibble}`,
      );
    }

    // 2b. Lake Tahoe (OBT1 inland + 1897 m altitude) MUST be reclassified non-ocean with 0 fetch nibble
    const tahoeTile = makeTile(20, -120.03, 39.09, 0.05, 1897.0);
    provider.clear();
    provider.syncFromQuadtree({ _tilesToRender: [tahoeTile] }, undefined);
    const tahoeMask = provider.augmentWaterMask(
      new Uint8Array([0]),
      tahoeTile.rectangle,
      16,
    );
    const tahoeG = tahoeMask._rgbaHydroData[(8 * 16 + 8) * 4 + 1];
    assert.notEqual(
      tahoeG & 0x0f,
      1,
      "Lake Tahoe must not be classified as ocean",
    );
    assert.equal(
      (tahoeG >>> 4) & 0x0f,
      0,
      "Lake Tahoe must have 0 fetch nibble",
    );

    // 2c. Unmapped L14 alpine reservoir at +450 m orthometric right inside a coastal cell
    //     MUST be caught by the CPU EGM2008 +12 m orthometric fuse!
    const hanaleiGeoid = egm.sample(-159.5 * RAD, 22.21 * RAD);
    const alpineTile = makeTile(
      30,
      -159.5,
      22.21,
      0.02,
      hanaleiGeoid + 450.0,
      14,
    );
    provider.clear();
    provider.syncFromQuadtree({ _tilesToRender: [alpineTile] }, undefined);
    const alpineMask = provider.augmentWaterMask(
      new Uint8Array([0]),
      alpineTile.rectangle,
      16,
    );
    const alpineG = alpineMask._rgbaHydroData[(8 * 16 + 8) * 4 + 1];
    assert.equal(
      alpineG & 0x0f,
      7,
      "Unmapped +450 m alpine reservoir must trip EGM2008 orthometric fuse to code 7",
    );
    assert.equal((alpineG >>> 4) & 0x0f, 0);

    // 2d. Freshwater lake-only fallback emitting code=1 with _hasOceanWater=false must NOT leak as ocean
    const lakeFallback = {
      ready: true,
      intersectsRectangle: () => true,
      augmentWaterMask: (_m, _r, sz) => {
        const out = new Uint8Array(sz * sz).fill(255);
        const rgba = new Uint8Array(sz * sz * 4);
        for (let i = 0; i < sz * sz; i++) {
          rgba[i * 4] = 255;
          rgba[i * 4 + 1] = 1; // freshwater lake code=1 from LakeWaterClassificationProvider
          rgba[i * 4 + 3] = 200;
        }
        out._rgbaHydroData = rgba;
        out._hasOceanWater = false;
        return out;
      },
    };
    provider.clear();
    provider.setOceanBasinTensor(null); // isolate fallback bug fix without OBT1
    setGlobalBundledOceanBasinTensor(null);
    provider.setFallbackProvider(lakeFallback);
    const lowTile = makeTile(40, -120.03, 39.09, 0.05, 0.0, 12);
    provider.syncFromQuadtree({ _tilesToRender: [lowTile] }, undefined);
    const lakeMask = provider.augmentWaterMask(
      new Uint8Array([0]),
      lowTile.rectangle,
      16,
    );
    assert.equal(
      lakeMask._rgbaHydroData[(8 * 16 + 8) * 4 + 1] & 0x0f,
      7,
      "lake-only fallback code=1 must be remapped to inland code 7",
    );

    // 2e. L12 wet river tile must preserve waterTypeCode === 9 (not dropped by suppressCoarseRiver!)
    const riverFallback = {
      ready: true,
      intersectsRectangle: () => true,
      augmentWaterMask: (_m, _r, sz) => {
        const out = new Uint8Array(sz * sz).fill(255);
        const rgba = new Uint8Array(sz * sz * 4);
        for (let i = 0; i < sz * sz; i++) {
          rgba[i * 4] = 255;
          rgba[i * 4 + 1] = 9;
          rgba[i * 4 + 3] = 128;
        }
        out._rgbaHydroData = rgba;
        out._hasOceanWater = false;
        return out;
      },
    };
    provider.setFallbackProvider(riverFallback);
    const riverMask = provider.augmentWaterMask(
      new Uint8Array([0]),
      lowTile.rectangle,
      16,
    );
    assert.equal(
      riverMask._rgbaHydroData[(8 * 16 + 8) * 4 + 1] & 0x0f,
      9,
      "L12 World Terrain wet river channel must preserve waterTypeCode === 9",
    );
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
    setGlobalBundledOceanBasinTensor(undefined);
  }
});

test("3. HydroFlowClipmap gates tidal bobbing strictly to connected oceans (Lake Tahoe gets 0.0 m shift)", () => {
  const obt = parseBundledOceanBasinTensor(readArrayBuffer(OBT_PATH));
  const clipmap = new HydroFlowClipmap({
    oceanBasinTensor: obt,
    refreshIntervalSeconds: 60.0,
  });
  clipmap.enabled = true;
  assert.equal(clipmap.tideProvenance, "analytic-bathymetry-prior");

  const t0 = JulianDate.fromIso8601("2026-06-21T12:00:00Z");
  const tahoeLon = -120.03 * RAD;
  const tahoeLat = 39.09 * RAD;
  clipmap.updateForFrame(tahoeLon, tahoeLat, { time: t0 }, true, 1.0);
  const tahoeFlow = clipmap.sampleAt(tahoeLon, tahoeLat);
  assert.equal(
    tahoeFlow.surfaceShiftM,
    0.0,
    `Lake Tahoe must have 0.0 m tidal shift, got ${tahoeFlow.surfaceShiftM}`,
  );
  assert.equal(clipmap.getLocalSpringRangeMeters(tahoeLon, tahoeLat), 0.0);

  // Mid-ocean Hanalei Bay MUST receive non-zero tidal response & spring range > 0
  const hanaleiLon = -159.5 * RAD;
  const hanaleiLat = 22.21 * RAD;
  clipmap.updateForFrame(hanaleiLon, hanaleiLat, { time: t0 }, true, 1.0);
  const hanaleiFlow = clipmap.sampleAt(hanaleiLon, hanaleiLat);
  assert.ok(
    Math.abs(hanaleiFlow.surfaceShiftM) > 0.01,
    `Hanalei ocean must have non-zero tidal shift, got ${hanaleiFlow.surfaceShiftM}`,
  );
  assert.ok(clipmap.getLocalSpringRangeMeters(hanaleiLon, hanaleiLat) > 0.1);
});
