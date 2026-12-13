// @purpose Behavioral verification of two-layer composite single-channel coastal preservation, unread nibble repack removal, unclamped ESTUARY region depth, nearest categorical PMTiles upsampling, smooth sub-texel river attenuation, shared WeatherMapSeam polar categorical filtering, and regional TideConstituentGrid weight clamping.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/water-classification-dive-and-datum.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");
const CORE_DIR = path.join(ENGINE_SRC, "Core");
const SCENE_DIR = path.join(ENGINE_SRC, "Scene");
const COAST_ASSET = path.join(
  ENGINE_SRC,
  "Assets/WaterMask/ne50mCoastlines.bin",
);
const LAKE_ASSET = path.join(ENGINE_SRC, "Assets/WaterMask/ne10mLakes.bin");
const RAD = Math.PI / 180.0;

async function mustTurnRed(check, ...args) {
  let failure;
  try {
    await check(...args);
  } catch (error) {
    failure = error;
  }
  assert.ok(
    failure,
    "check passed against the mutant; behaviour is not pinned",
  );
  assert.equal(
    failure.code,
    "ERR_ASSERTION",
    `mutant crashed instead of failing an assertion: ${failure}`,
  );
}

// ---------------------------------------------------------------------------
// Group C: Two-layer composite 1-channel coastal preservation (W2B-E3), MQ-10
// hold (W2B-E4), unclamped ESTUARY depth (W2B-E8), river sub-texel, PMTiles G
// ---------------------------------------------------------------------------

function loadWcpBundle(overrides = []) {
  return bundle({
    path: path.join(SCENE_DIR, "__wcp-dorlas-spec.ts"),
    source:
      'export * from "./WaterClassificationProvider.js"; export { default as LakeWaterClassificationProvider } from "./WaterClassificationProvider.js";',
    real: [
      "WaterClassificationProvider.ts",
      "LakeWaterClassificationProvider.ts",
      "RiverWaterClassificationProvider.ts",
      "PMTilesWaterAndBathymetryProvider.ts",
      "CloudTiledWaterAndBathymetryProvider.ts",
      "GlobalCoastlineWaterClassificationProvider.ts",
      "GlobalCoastlineAntimeridian.ts",
      "BathymetryTensorMap.ts",
      "WeatherMapSeam.ts",
    ],
    preseed: [
      path.join(SCENE_DIR, "WaterClassificationProvider.ts"),
      path.join(SCENE_DIR, "LakeWaterClassificationProvider.ts"),
      path.join(SCENE_DIR, "RiverWaterClassificationProvider.ts"),
      path.join(SCENE_DIR, "PMTilesWaterAndBathymetryProvider.ts"),
      path.join(SCENE_DIR, "CloudTiledWaterAndBathymetryProvider.ts"),
      path.join(SCENE_DIR, "BathymetryTensorMap.ts"),
      path.join(SCENE_DIR, "Weather/WeatherMapSeam.ts"),
    ],
    overrides,
  });
}

function checkWaterClassificationContracts(ns) {
  const coastBuf = fs.readFileSync(COAST_ASSET);
  const lakeBuf = fs.readFileSync(LAKE_ASSET);
  const coast = new ns.GlobalCoastlineWaterClassificationProvider(
    coastBuf.buffer.slice(
      coastBuf.byteOffset,
      coastBuf.byteOffset + coastBuf.byteLength,
    ),
  );
  const lakes = new ns.LakeWaterClassificationProvider(
    lakeBuf.buffer.slice(
      lakeBuf.byteOffset,
      lakeBuf.byteOffset + lakeBuf.byteLength,
    ),
  );
  const tensorBytes = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    tensorBytes[i * 4] = 160;
    tensorBytes[i * 4 + 1] = 80;
    tensorBytes[i * 4 + 2] = 200; // non-zero substrate
    tensorBytes[i * 4 + 3] = 220; // non-zero tidal range
  }
  const composite = new ns.CompositeWaterClassificationProvider(
    [coast, lakes],
    {
      bathymetryTensor: {
        width: 16,
        height: 16,
        bathymetryBytes: tensorBytes,
      },
    },
  );

  // W2B-E3 / DEF B13: Ocean-only coastal tile (Hawaii / Oahu coast with no NE10m lake)
  // MUST remain 1-channel (no _rgbaHydroData bloat) even when bathymetryTensor is attached!
  const oahuCoast = {
    west: -158.3 * RAD,
    south: 21.2 * RAD,
    east: -157.6 * RAD,
    north: 21.8 * RAD,
  };
  assert.equal(lakes.intersectsRectangle(oahuCoast), false);
  const coastalMask = composite.generateWaterMask(oahuCoast, 64);
  assert.equal(coastalMask.length, 64 * 64);
  assert.equal(
    coastalMask._rgbaHydroData,
    undefined,
    "Ocean-only coastal composite tile stays 1-channel r8/LUMINANCE when tensor is attached",
  );

  // When a tile DOES carry RGBA hydro metadata (e.g. via an overlapping ESTUARY region),
  // code-0 ocean texels keep rgba[o4 + 1] === 0 (no unread substrate/tidal upper-nibble repack),
  // default ESTUARY depth is 18 m, and user-supplied ESTUARY maxDepthMeters is NOT clamped to 40 m!
  const regions = {
    version: 1,
    _regions: [
      {
        id: "estuary_default",
        west: -158.25 * RAD,
        south: 21.25 * RAD,
        east: -158.15 * RAD,
        north: 21.35 * RAD,
        waterType: "ESTUARY",
      },
      {
        id: "estuary_deep_fjord_mouth",
        west: -157.85 * RAD,
        south: 21.25 * RAD,
        east: -157.75 * RAD,
        north: 21.35 * RAD,
        waterType: "ESTUARY",
        maxDepthMeters: 90.0,
      },
    ],
  };
  composite.setWaterRegions(regions);
  const withRegions = composite.generateWaterMask(oahuCoast, 64);
  const rgba = withRegions._rgbaHydroData;
  assert.ok(rgba && rgba.length === 64 * 64 * 4);

  let sawCleanOceanMetaG = false;
  let defaultEstuaryB = -1;
  let customEstuaryB = -1;
  for (let r = 0; r < 64; r++) {
    const lat =
      oahuCoast.north - ((r + 0.5) / 64) * (oahuCoast.north - oahuCoast.south);
    for (let c = 0; c < 64; c++) {
      const lon =
        oahuCoast.west + ((c + 0.5) / 64) * (oahuCoast.east - oahuCoast.west);
      const idx = r * 64 + c;
      const o4 = idx * 4;
      assert.equal(rgba[o4], withRegions[idx], "R channel matches luminance");
      const code = rgba[o4 + 1] & 0x0f;
      if (withRegions[idx] > 0 && code === 0) {
        assert.equal(
          rgba[o4 + 1],
          0,
          "ocean code-0 texel carries no unread upper-nibble repack",
        );
        sawCleanOceanMetaG = true;
      }
      if (
        lon > -158.22 * RAD &&
        lon < -158.18 * RAD &&
        lat > 21.28 * RAD &&
        lat < 21.32 * RAD
      ) {
        defaultEstuaryB = rgba[o4 + 2];
      }
      if (
        lon > -157.82 * RAD &&
        lon < -157.78 * RAD &&
        lat > 21.28 * RAD &&
        lat < 21.32 * RAD
      ) {
        customEstuaryB = rgba[o4 + 2];
      }
    }
  }
  assert.equal(sawCleanOceanMetaG, true);
  assert.equal(
    defaultEstuaryB,
    Math.round(Math.sqrt(18.0 / 11000.0) * 255),
    "default ESTUARY depth encodes 18 m",
  );
  assert.equal(
    customEstuaryB,
    Math.round(Math.sqrt(90.0 / 11000.0) * 255),
    "user ESTUARY maxDepthMeters = 90 m is preserved without [5, 40] clamping",
  );

  // PMTiles upsampleParentTile selects categorical G byte from nearest parent texel (i11 for SE child).
  const pmt = new ns.PMTilesWaterAndBathymetryProvider({ tileSize: 16 });
  const parentRgba = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const o4 = (y * 16 + x) * 4;
      parentRgba[o4] = 255;
      // Checkerboard categorical G: (x + y) odd -> code 4 (hypersaline), even -> code 1 (alpine)
      parentRgba[o4 + 1] = ((x + y) & 1) === 1 ? 4 : 1;
      parentRgba[o4 + 2] = 100;
      parentRgba[o4 + 3] = 125;
    }
  }
  const parentEntry = pmt.putTile(4, 5, 3, parentRgba);
  const childEntry = pmt.upsampleParentTile(parentEntry, 10, 6, 5);
  const codes = new Set();
  for (let i = 0; i < 16 * 16; i++) {
    codes.add(childEntry.rgbaHydroData[i * 4 + 1] & 0x0f);
  }
  assert.deepEqual(
    [...codes].sort(),
    [1, 4],
    "upsampleParentTile preserves nearest categorical G codes across parent texel boundaries",
  );
  assert.equal(
    childEntry.rgbaHydroData[(0 * 16 + 2) * 4 + 1] & 0x0f,
    4,
    "child texel (r=0, c=2, wx=0.75) selects nearest parent texel (x1=1 -> code 4), not top-left (x0=0 -> code 1)",
  );

  // Continuous sub-texel river width attenuation has no step jump at tileSpanRad = 0.04.
  const riverBuf = new ArrayBuffer(8 + 40 + 2 * 6);
  const rdv = new DataView(riverBuf);
  rdv.setUint32(0, 0x5231454e, true); // "NE1R"
  rdv.setUint32(4, 1, true);
  rdv.setFloat64(8, -0.05, true);
  rdv.setFloat64(16, 0.0, true);
  rdv.setFloat64(24, 0.05, true);
  rdv.setFloat64(32, 0.0001, true);
  rdv.setFloat32(40, 0.00015, true); // sub-texel half-width (~950 m)
  rdv.setUint32(44, 2 | (9 << 28), true);
  rdv.setUint16(48, 0, true);
  rdv.setUint16(50, 32768, true);
  rdv.setUint16(52, 65535, true);
  rdv.setUint16(54, 65535, true);
  rdv.setUint16(56, 32768, true);
  rdv.setUint16(58, 65535, true);
  const rivers = new ns.RiverWaterClassificationProvider(riverBuf);
  const belowStep = rivers.augmentWaterMask(
    new Uint8Array([0]),
    { west: -0.0195, south: -0.0195, east: 0.0195, north: 0.0195 },
    64,
  );
  const aboveStep = rivers.augmentWaterMask(
    new Uint8Array([0]),
    { west: -0.0205, south: -0.0205, east: 0.0205, north: 0.0205 },
    64,
  );
  const maxBelow = Math.max(...belowStep);
  const maxAbove = Math.max(...aboveStep);
  assert.ok(
    Math.abs(maxBelow - maxAbove) <= 15,
    `expected smooth sub-texel coverage across 0.04 rad span, got ${maxBelow} vs ${maxAbove}`,
  );
}

test("Group C: two-layer composite preserves 1-channel coastal masks, drops unread nibble repack, and preserves user ESTUARY depth", async () => {
  const live = await loadWcpBundle();
  checkWaterClassificationContracts(live);
});

test("Group C mutants: forcing !tensor RGBA on coastal tiles, clamping ESTUARY maxDepthMeters, or top-left-only categorical upsampling all fail with AssertionError", async () => {
  const mTensorGate = await loadWcpBundle([
    {
      basename: "WaterClassificationProvider.ts",
      label: "C-m1-tensor-gate",
      mutate: (s) =>
        s.replace(
          "    if (\n      overlappingRegions.length === 0 &&\n      hydroMask._rgbaHydroData === undefined\n    ) {",
          "    if (\n      !tensor &&\n      overlappingRegions.length === 0 &&\n      hydroMask._rgbaHydroData === undefined\n    ) {",
        ),
    },
  ]);
  await mustTurnRed(checkWaterClassificationContracts, mTensorGate);

  const mEstuaryClamp = await loadWcpBundle([
    {
      basename: "WaterClassificationProvider.ts",
      label: "C-m2-estuary-clamp",
      mutate: (s) =>
        s.replace(
          "const depthM = reg.maxDepthMeters ?? (isEstuary ? 18.0 : 45.0);",
          "const depthM = isEstuary ? Math.min(40.0, reg.maxDepthMeters ?? 18.0) : (reg.maxDepthMeters ?? 45.0);",
        ),
    },
  ]);
  await mustTurnRed(checkWaterClassificationContracts, mEstuaryClamp);

  const mTopLeftUpsample = await loadWcpBundle([
    {
      basename: "PMTilesWaterAndBathymetryProvider.ts",
      label: "C-m3-topleft-upsample",
      mutate: (s) =>
        s.replace(
          "dstRgba[o4 + 1] = srcRgba[(nearY * size + nearX) * 4 + 1];",
          "dstRgba[o4 + 1] = srcRgba[i00 + 1];",
        ),
    },
  ]);
  await mustTurnRed(checkWaterClassificationContracts, mTopLeftUpsample);

  const mUnattenuatedRiver = await loadWcpBundle([
    {
      basename: "RiverWaterClassificationProvider.ts",
      label: "C-m4-step-river-atten",
      mutate: (s) =>
        s.replace(
          "          const subPixelAtten = Math.max(\n            0.0,\n            Math.min(1.0, rawHw / Math.max(minKernelHw, 1e-12)),\n          );",
          "          const subPixelAtten =\n            Math.max(rectangle.east - rectangle.west, rectangle.north - rectangle.south) > 0.04\n              ? 0.2\n              : 1.0;",
        ),
    },
  ]);
  await mustTurnRed(checkWaterClassificationContracts, mUnattenuatedRiver);
});

// ---------------------------------------------------------------------------
// Group D: Shared WeatherMapSeam polar categorical mode & BathymetryTensorMap
// ---------------------------------------------------------------------------

function loadSeamAndBathymetry(overrides = []) {
  return bundle({
    path: path.join(SCENE_DIR, "__bathy-seam-dorlas-spec.ts"),
    source: `
      export * from "./Weather/WeatherMapSeam.js";
      export * from "./BathymetryTensorMap.js";
    `,
    real: ["WeatherMapSeam.ts", "BathymetryTensorMap.ts"],
    preseed: [
      path.join(SCENE_DIR, "Weather/WeatherMapSeam.ts"),
      path.join(SCENE_DIR, "BathymetryTensorMap.ts"),
    ],
    overrides,
  });
}

function checkPolarCategoricalAndBathymetry(ns) {
  const w = 16;
  const h = 8;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o4 = (y * w + x) * 4;
      const eastHalf = x >= w / 2;
      rgba[o4] = eastHalf ? 200 : 40; // continuous depth byte
      rgba[o4 + 1] = eastHalf ? 255 : 0; // categorical Jerlov: 0 vs 255 (never 128!)
      rgba[o4 + 2] = x < 10 ? 255 : 0; // categorical substrate majority = 255
      rgba[o4 + 3] = eastHalf ? 180 : 60; // continuous tidal byte
    }
  }
  const midRowBefore = rgba.slice(3 * w * 4, 4 * w * 4);
  ns.applyEquirectPolarLowPass(rgba, w, h, { categoricalChannels: [1, 2] });

  // Mid-latitude row (y = 3, below 59 deg) is untouched byte-for-byte.
  assert.deepEqual(rgba.slice(3 * w * 4, 4 * w * 4), midRowBefore);

  // North polar cap row (y = 0) is single-valued across all longitudes AND
  // preserves discrete categories (0 or 255, never blended midpoint 128!).
  for (let x = 0; x < w; x++) {
    const o4 = x * 4;
    assert.equal(rgba[o4], 120, "continuous R depth averaged at pole");
    assert.equal(
      rgba[o4 + 1],
      0,
      "categorical G tie resolves deterministically to valid class 0, never 128",
    );
    assert.equal(
      rgba[o4 + 2],
      255,
      "categorical B picks majority class 255, never blended value",
    );
    assert.equal(rgba[o4 + 3], 120, "continuous A tide averaged at pole");
  }

  // Out-of-range byte clamps in decodeJerlovType and decodeSubstrate.
  assert.equal(ns.decodeJerlovType(-50), 0);
  assert.equal(ns.decodeJerlovType(500), 9);
  assert.equal(ns.decodeSubstrate(-25), 0);
  assert.equal(ns.decodeSubstrate(400), 4);

  // Single owner check: BathymetryTensorMap.ts has zero local `function applyEquirectPolarLowPass` definition.
  const bathySrc = fs.readFileSync(
    path.join(SCENE_DIR, "BathymetryTensorMap.ts"),
    "utf8",
  );
  assert.doesNotMatch(bathySrc, /function\s+applyEquirectPolarLowPass/);
}

test("Group D: shared WeatherMapSeam categorical polar low-pass keeps poles single-valued without blending categories, and BathymetryTensorMap clamps out-of-range bytes", async () => {
  const live = await loadSeamAndBathymetry();
  checkPolarCategoricalAndBathymetry(live);
});

test("Group D mutants: ignoring categoricalChannels in WeatherMapSeam or removing decodeJerlovType clamp fails with AssertionError", async () => {
  const mScalarAll = await loadSeamAndBathymetry([
    {
      basename: "WeatherMapSeam.ts",
      label: "D-m1-ignore-categorical",
      mutate: (s) =>
        s.replace(
          "  const cat = options?.categoricalChannels;\n  if (!cat || cat.length === 0) {",
          "  const cat = options?.categoricalChannels;\n  if (true || !cat || cat.length === 0) {",
        ),
    },
  ]);
  await mustTurnRed(checkPolarCategoricalAndBathymetry, mScalarAll);

  const mUnclampedJerlov = await loadSeamAndBathymetry([
    {
      basename: "BathymetryTensorMap.ts",
      label: "D-m2-unclamped-jerlov",
      mutate: (s) =>
        s.replace(
          "return Math.round((clamp(g, 0, 255) / 255.0) * 9.0);",
          "return Math.round((g / 255.0) * 9.0);",
        ),
    },
  ]);
  await mustTurnRed(checkPolarCategoricalAndBathymetry, mUnclampedJerlov);
});

// ---------------------------------------------------------------------------
// Group E: TideConstituentGrid regional out-of-bounds [0, 1] weight clamp
// ---------------------------------------------------------------------------

function checkRegionalTideClamp(TideConstituentGrid) {
  // Build a valid regional 2x2 TCG1 binary buffer: west=-10 deg, north=50 deg, step=10 deg -> east=0, south=40.
  const buf = new ArrayBuffer(32 + 4 + 2 * 2 * 2 * 2);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x31474354, true); // "TCG1"
  dv.setUint16(4, 1, true); // version 1
  dv.setUint16(6, 1000, true); // unitsPerMetre (mm)
  dv.setUint32(8, 2, true); // nx = 2
  dv.setUint32(12, 2, true); // ny = 2
  dv.setInt32(16, -10_000_000, true); // westDegrees micro-degrees
  dv.setInt32(20, 50_000_000, true); // northDegrees micro-degrees
  dv.setUint32(24, 10_000_000, true); // stepDegrees micro-degrees
  dv.setUint16(28, 1, true); // constituentCount = 1
  dv.setUint16(30, 0, true);
  // Constituent ASCII id "M2\0\0" at offset 32
  const idBytes = new Uint8Array(buf, 32, 4);
  idBytes[0] = 0x4d;
  idBytes[1] = 0x32;

  // Node values (in mm): west column = 1000 mm (1.0 m), east column = 2000 mm (2.0 m)
  const i16 = new Int16Array(buf, 36, 8);
  i16[0] = 1000;
  i16[1] = 0;
  i16[2] = 2000;
  i16[3] = 0;
  i16[4] = 1000;
  i16[5] = 0;
  i16[6] = 2000;
  i16[7] = 0;

  const grid = new TideConstituentGrid(buf);
  const station = grid.createStation();
  // Query well east of the regional grid (lon = +30 deg, lat = +45 deg):
  // clamped fx=1.0 must yield 2.0 m (east boundary), never extrapolate to 5.0 m!
  grid.sampleInto(30.0, 45.0, station);
  assert.equal(station.valid, true);
  assert.equal(station.coverage, 1.0);
  assert.ok(
    Math.abs(station.amplitudeM[0] - 2.0) < 1e-6,
    `expected clamped boundary amplitude 2.0 m, got ${station.amplitudeM[0]}`,
  );
}

test("Group E: TideConstituentGrid clamps regional out-of-bounds bilinear weights to [0, 1]", async () => {
  const TideConstituentGrid = (
    await import("../../packages/engine/Source/Core/TideConstituentGrid.js")
  ).default;
  checkRegionalTideClamp(TideConstituentGrid);
});

test("Group E mutant: unclamped fx/fy in TideConstituentGrid extrapolates regional amplitudes and fails with AssertionError", async () => {
  const tcgPath = path.join(CORE_DIR, "TideConstituentGrid.js");
  const mutant = await importMutated(tcgPath, [
    [
      "  const fx = Math.min(Math.max(x - x0, 0.0), 1.0);\n  const fy = Math.min(Math.max(y - y0, 0.0), 1.0);",
      "  const fx = x - x0;\n  const fy = y - y0;",
    ],
  ]);
  await mustTurnRed(checkRegionalTideClamp, mutant.default);
});
