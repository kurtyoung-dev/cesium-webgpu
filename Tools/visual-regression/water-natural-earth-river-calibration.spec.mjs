// water-natural-earth-river-calibration.spec.mjs
// @purpose Pins pure Natural Earth 1:10m (ca96624a) river-mask provenance, physical channel half-width calibration, delta/distributary tapering, and cos(lat)-scaled metric coastal EDT isotropy, with live inertness mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { computeDistanceTransform2D } from "../build-global-bathymetry-tensor.mjs";
import {
  buildRiverBinary,
  calibrateNaturalEarthHalfWidthMeters,
  naturalEarthRiversFromGeojson,
} from "../build-global-river-binary.mjs";
import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

enableEngineTsResolution();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const RIVER_BUILDER_PATH = path.join(
  ROOT,
  "Tools/build-global-river-binary.mjs",
);
const BATHY_BUILDER_PATH = path.join(
  ROOT,
  "Tools/build-global-bathymetry-tensor.mjs",
);
const SHIPPED_RIVERS_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/ne10mRivers.bin",
);

const { RiverWaterClassificationProvider } =
  await import("../../packages/engine/Source/Scene/WaterClassificationProvider.ts");

const RAD = Math.PI / 180.0;
const EARTH_RADIUS_M = 6378137.0;

function sampleCorridorMask(provider, lonDeg, latDeg, halfSpanDeg = 0.03) {
  const rect = {
    west: (lonDeg - halfSpanDeg) * RAD,
    south: (latDeg - halfSpanDeg) * RAD,
    east: (lonDeg + halfSpanDeg) * RAD,
    north: (latDeg + halfSpanDeg) * RAD,
  };
  const mask = provider.augmentWaterMask(new Uint8Array([0]), rect, 64);
  if (!mask) {
    return { maxVal: 0, active: 0 };
  }
  let maxVal = 0;
  let active = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] > maxVal) maxVal = mask[i];
    if (mask[i] > 0) active++;
  }
  return { maxVal, active };
}

function makeLineFeature(properties, coordinates) {
  return {
    type: "Feature",
    properties: { featurecla: "River", ...properties },
    geometry: {
      type: "LineString",
      coordinates: coordinates ?? [
        [10.0, 10.0],
        [10.25, 10.25],
        [10.5, 10.5],
      ],
    },
  };
}

function assertCalibrationFixtures(extractRivers) {
  const geojson = {
    type: "FeatureCollection",
    features: [
      makeLineFeature({ name: "Nile", scalerank: 1, min_zoom: 2.0 }),
      makeLineFeature({ name: "Rosetta Branch", scalerank: 1, min_zoom: 2.0 }),
      makeLineFeature({
        name: "Nile",
        note: "Damietta distributary",
        scalerank: 2,
        min_zoom: 2.1,
      }),
      makeLineFeature({
        name: "Amazonas North Arm",
        scalerank: 1,
        min_zoom: 1.5,
      }),
      makeLineFeature({ name: "Amazonas", scalerank: 1, min_zoom: 1.5 }),
      makeLineFeature({ name: "Congo", scalerank: 1, min_zoom: 1.7 }),
      makeLineFeature({ name: "Rio Negro", scalerank: 2, min_zoom: 2.1 }),
      makeLineFeature({ name: "Paraná", scalerank: 1, min_zoom: 1.7 }),
      makeLineFeature({ name: "Yangtze", scalerank: 1, min_zoom: 1.7 }),
      makeLineFeature({ name: "Mekong", scalerank: 2, min_zoom: 2.0 }),
      makeLineFeature({ name: "Mississippi", scalerank: 1, min_zoom: 2.0 }),
      makeLineFeature({ name: "Unnamed Tributary", scalerank: 3 }),
      makeLineFeature({
        featurecla: "Lake Centerline",
        name: "Lake Victoria Centerline",
        scalerank: 1,
        min_zoom: 1.5,
      }),
    ],
  };

  const rivers = extractRivers(geojson);
  assert.equal(
    rivers.length,
    12,
    "12 river features must survive while the Lake Centerline is excluded",
  );

  const [
    nile,
    rosetta,
    damietta,
    amazonArm,
    amazonas,
    congo,
    rioNegro,
    parana,
    yangtze,
    mekong,
    mississippi,
    noMinZoomTrib,
  ] = rivers;

  assert.equal(nile.mouthHalfWidthMeters, 500);
  assert.equal(nile.strahlerOrder, 10);
  assert.equal(nile.taper, false);

  assert.equal(rosetta.mouthHalfWidthMeters, 220);
  assert.ok(
    rosetta.mouthHalfWidthMeters < nile.mouthHalfWidthMeters,
    "Rosetta delta branch must taper narrower than the Nile mainstem",
  );
  assert.equal(damietta.mouthHalfWidthMeters, 158);
  assert.ok(
    amazonArm.mouthHalfWidthMeters <= 260,
    "Delta/arm distributaries must clamp to <= 260 m half-width",
  );

  assert.equal(amazonas.mouthHalfWidthMeters, 2600);
  assert.equal(congo.mouthHalfWidthMeters, 1800);
  assert.equal(rioNegro.mouthHalfWidthMeters, 1800);
  assert.equal(parana.mouthHalfWidthMeters, 1600);
  assert.equal(yangtze.mouthHalfWidthMeters, 1500);
  assert.equal(mekong.mouthHalfWidthMeters, 1100);
  assert.equal(mississippi.mouthHalfWidthMeters, 750);

  // Missing min_zoom falls back cleanly to scalerank without NaN.
  assert.equal(noMinZoomTrib.mouthHalfWidthMeters, 259);
  assert.equal(noMinZoomTrib.strahlerOrder, 8);
}

function assertDefaultBuildExcludesCanonical(buildFn) {
  withLaneTmp("river-pure-ne-", (dir) => {
    const sampleRivers = naturalEarthRiversFromGeojson({
      type: "FeatureCollection",
      features: [
        makeLineFeature({ name: "Nile", scalerank: 1, min_zoom: 2.0 }, [
          [31.22, 30.0],
          [31.23, 30.05],
          [31.24, 30.1],
        ]),
      ],
    });
    const outPath = path.join(dir, "pure.bin");
    const built = buildFn(outPath, sampleRivers);
    assert.equal(
      built.riverCount,
      1,
      "Default buildRiverBinary must emit only the supplied Natural Earth rivers (0 canonical chords)",
    );

    const buf = fs.readFileSync(outPath);
    const provider = new RiverWaterClassificationProvider(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    );

    assert.equal(
      sampleCorridorMask(provider, 31.23, 30.05).maxVal,
      255,
      "True Cairo Nile channel must rasterize full-strength water",
    );
    assert.equal(
      sampleCorridorMask(provider, 31.205, 28.6).active,
      0,
      "Egypt Asyut-Cairo desert chord must remain completely dry",
    );
    assert.equal(
      sampleCorridorMask(provider, -89.2887, 37.2).active,
      0,
      "Illinois farmland chord must remain completely dry",
    );
  });
}

function assertMetricEdtIsotropy(edt2d) {
  const w = 720;
  const h = 360;
  const mask = new Uint8Array(w * h);

  // Row 59 center is 90 - 59.5 * 0.5 = 60.25 deg N (cos(lat) = 0.4962).
  const seedRow = 59;
  const seedCol = 360;
  mask[seedRow * w + seedCol] = 1;

  const distSq = edt2d(mask, w, h);
  // +-4 deg longitude = 8 columns; +-2 deg latitude = 4 rows.
  // At 60.25 deg N, 8 * cos(60.25 deg) = 3.970 metric cells vs 4.000 meridional cells.
  const dLon4 = Math.sqrt(distSq[seedRow * w + (seedCol + 8)]);
  const dLat2 = Math.sqrt(distSq[(seedRow + 4) * w + seedCol]);
  assert.ok(
    Math.abs(dLon4 - dLat2) < 0.25,
    `Expected isotropic metric coastal distance at 60N (+-4 deg lon = ${dLon4.toFixed(3)} vs +-2 deg lat = ${dLat2.toFixed(3)})`,
  );

  // Periodic east-west wrap across +-180 deg at 60.25 deg N.
  const wrapMask = new Uint8Array(w * h);
  wrapMask[seedRow * w + 0] = 1;
  const wrapDistSq = edt2d(wrapMask, w, h);
  const dWrap = Math.sqrt(wrapDistSq[seedRow * w + (w - 1)]);
  const expectedCos = Math.cos((90.0 - (seedRow + 0.5) * 0.5) * RAD);
  assert.ok(
    Math.abs(dWrap - expectedCos) < 1e-3,
    `Expected 1-column periodic wrap distance ${expectedCos.toFixed(4)}, got ${dWrap.toFixed(4)}`,
  );
}

test("1. Shipped ne10mRivers.bin contains 1,971 pure Natural Earth polylines, preserves true Nile & Mississippi channels, and leaves Egypt desert & Illinois farmland dry", () => {
  const buf = fs.readFileSync(SHIPPED_RIVERS_PATH);
  assert.equal(buf.byteLength, 1170470);
  assert.equal(buf.readUInt32LE(0), 0x5231454e);
  assert.equal(buf.readUInt32LE(4), 1971);

  const provider = new RiverWaterClassificationProvider(
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  );

  const cairoNile = sampleCorridorMask(provider, 31.23, 30.05);
  assert.equal(cairoNile.maxVal, 255);
  assert.ok(cairoNile.active >= 400, `Cairo Nile active=${cairoNile.active}`);

  const mississippi = sampleCorridorMask(provider, -89.435, 37.2);
  assert.equal(mississippi.maxVal, 255);
  assert.ok(
    mississippi.active >= 400,
    `Mississippi active=${mississippi.active}`,
  );

  // Synthetic canonical straight-line chords previously cut across desert and farmland.
  assert.deepEqual(sampleCorridorMask(provider, 31.205, 28.6), {
    maxVal: 0,
    active: 0,
  });
  assert.deepEqual(sampleCorridorMask(provider, 30.8, 29.5), {
    maxVal: 0,
    active: 0,
  });
  assert.deepEqual(sampleCorridorMask(provider, -89.2887, 37.2), {
    maxVal: 0,
    active: 0,
  });

  // Verify shipped Egypt polylines reflect physical ~500 m Nile mainstem and ~220 m delta branches.
  const egyptHalfWidths = [];
  for (const r of provider._rivers) {
    for (let i = 0; i < r.vertices.length; i += 3) {
      const lonDeg = r.vertices[i] / RAD;
      const latDeg = r.vertices[i + 1] / RAD;
      if (lonDeg >= 25 && lonDeg <= 34 && latDeg >= 22 && latDeg <= 32) {
        egyptHalfWidths.push(Math.round(r.baseHalfWidthRad * EARTH_RADIUS_M));
        break;
      }
    }
  }
  assert.ok(
    egyptHalfWidths.some((hw) => hw >= 400 && hw <= 550),
    `Expected Nile mainstem in [400, 550] m, got ${egyptHalfWidths.join(", ")}`,
  );
  assert.ok(
    egyptHalfWidths.filter((hw) => hw >= 180 && hw <= 260).length >= 2,
    `Expected Rosetta and Damietta branches in [180, 260] m, got ${egyptHalfWidths.join(", ")}`,
  );
  assert.ok(
    egyptHalfWidths.every((hw) => hw <= 560),
    `No Egypt river polyline may exceed 560 m half-width, got ${egyptHalfWidths.join(", ")}`,
  );
});

test("2. naturalEarthRiversFromGeojson calibrates major trunks, tapers delta branches, orders scaleranks monotonically, and handles missing min_zoom", () => {
  assertCalibrationFixtures(naturalEarthRiversFromGeojson);

  // Monotonicity across scalerank 1..9 without name overrides.
  let prevHw = Infinity;
  let prevOrder = Infinity;
  for (let sr = 1; sr <= 9; sr++) {
    const { mouthHalfWidthMeters, strahlerOrder } =
      calibrateNaturalEarthHalfWidthMeters({ name: "Generic Creek" }, sr);
    assert.ok(
      mouthHalfWidthMeters <= prevHw,
      `Expected non-increasing half-width at scalerank ${sr}: ${mouthHalfWidthMeters} <= ${prevHw}`,
    );
    assert.ok(
      strahlerOrder <= prevOrder,
      `Expected non-increasing Strahler order at scalerank ${sr}: ${strahlerOrder} <= ${prevOrder}`,
    );
    prevHw = mouthHalfWidthMeters;
    prevOrder = strahlerOrder;
  }
  assert.equal(
    calibrateNaturalEarthHalfWidthMeters({ min_zoom: null }, 3)
      .mouthHalfWidthMeters,
    259,
  );

  // Scalerank > 9 is dropped by naturalEarthRiversFromGeojson.
  assert.equal(
    naturalEarthRiversFromGeojson({
      type: "FeatureCollection",
      features: [makeLineFeature({ scalerank: 10 })],
    }).length,
    0,
  );

  assertDefaultBuildExcludesCanonical(buildRiverBinary);
});

test("3. computeDistanceTransform2D scales longitude steps by cos(lat) for high-latitude metric isotropy and wraps +-180 deg", () => {
  assertMetricEdtIsotropy(computeDistanceTransform2D);
});

test("4. Inertness Mutant B: unscaled horizontal EDT in build-global-bathymetry-tensor.mjs fails 60N isotropy with AssertionError", async () => {
  const mutated = await importMutated(BATHY_BUILDER_PATH, [
    [
      "edt1d(f, d, v, z, w * 2, cosLat * cosLat);",
      "edt1d(f, d, v, z, w * 2, false ? cosLat * cosLat : 1.0);",
    ],
  ]);
  assert.throws(
    () => assertMetricEdtIsotropy(mutated.computeDistanceTransform2D),
    assert.AssertionError,
  );
});

test("5. Inertness Mutant C: unconditionally prepending CANONICAL_WORLD_RIVERS in buildRiverBinary fails with AssertionError", async () => {
  const mutated = await importMutated(RIVER_BUILDER_PATH, [
    [
      "const allRivers = options.includeCanonical",
      "const allRivers = (true || options.includeCanonical)",
    ],
  ]);
  assert.throws(
    () => assertDefaultBuildExcludesCanonical(mutated.buildRiverBinary),
    assert.AssertionError,
  );
});

test("6. Inertness Mutant E: bypassing delta/distributary branch width tapering fails with AssertionError", async () => {
  const mutatedUnreachable = await importMutated(RIVER_BUILDER_PATH, [
    ["if (!isDeltaOrBranch) {", "if (true || !isDeltaOrBranch) {"],
  ]);
  assert.throws(
    () =>
      assertCalibrationFixtures(
        mutatedUnreachable.naturalEarthRiversFromGeojson,
      ),
    assert.AssertionError,
  );

  const mutatedScale = await importMutated(RIVER_BUILDER_PATH, [
    ["Math.round(halfWidthMeters * 0.44)", "Math.round(halfWidthMeters * 1.0)"],
  ]);
  assert.throws(
    () => assertCalibrationFixtures(mutatedScale.naturalEarthRiversFromGeojson),
    assert.AssertionError,
  );
});

test("7. Inertness Mutant F: disabling major-trunk width calibration (Amazonas 2600 m -> 500 m) fails with AssertionError", async () => {
  const mutated = await importMutated(RIVER_BUILDER_PATH, [
    [
      "    if (\n      effectiveRank <= 2 &&\n      /\\b(amazon|amazonas|solimoes)\\b/.test(primaryName)\n    ) {",
      "    if (\n      false &&\n      effectiveRank <= 2 &&\n      /\\b(amazon|amazonas|solimoes)\\b/.test(primaryName)\n    ) {",
    ],
  ]);
  assert.throws(
    () => assertCalibrationFixtures(mutated.naturalEarthRiversFromGeojson),
    assert.AssertionError,
  );
});
