// synthetic-terrain-provider.spec.mjs - the synthetic terrain provider, its geoid baking and its geoid receipt, run against the real engine classes in Node.
// @purpose Pin that the geoid reader agrees with the engine's GeoidUndulationGrid, that the page provider hands the engine real HeightmapTerrainData whose heights, plateaus, child mask and own water mask are what the spec asked for, that the dive gate's reader sees that mask, and that the geoid receipt goes red when the baked undulation is off.
// @status ACTIVE
//
// Runner home: test-visual-regression-node.
//
// WHAT RUNS FOR REAL. `HeightmapTerrainData`, `GeographicTilingScheme`,
// `GeoidUndulationGrid`, `VerticalDatum`, `EllipsoidTerrainProvider`, the
// dive gate's `sampleRenderedTileWaterAtCamera` and the ocean facade's
// `geoidUndulationMeters` getter are the engine's own, loaded from source
// through `fixtures/synthetic-terrain-engine-barrel.mjs`.
//
// WHAT IS FAKED, AND THE RULE EACH FAKE COPIES.
//   - `globe`: a plain object holding `terrainProvider` and `ellipsoid`
//     (`Scene/Globe.js` stores the provider the same way; the spec reads back
//     `globe.terrainProvider === provider`).
//   - the globe handed to the dive gate: built by `fixtures/dive-gate-globe.mjs`,
//     whose `_getHeightTile` and `_renderedSurfaceTiles` are the members of the
//     real `Globe.prototype` (the gate reads the tile through them and through
//     nothing else; a plain `{ _surface: { _tilesToRender } }` gives it no tile),
//     over a quadtree holding the tile's path from level zero and a drawn list.
//   - the rendered surface tile handed to the dive gate: the fields
//     `updateTileWaterMask` leaves on a tile whose terrain brings its own
//     mask - `terrainData` = the provider's data (`Scene/GlobeSurfaceTile.js:841-842`),
//     `_waterMaskFromProvider` false (`:905-906`, `terrainHasOwnMask` true),
//     `_waterMaskEvaluated` true (`:903-904`), `waterMaskTranslationAndScale`
//     (0, 0, 1, 1) and a texture whose `_webgpuSource` is
//     `{width, height, arrayBufferView, rgbaArrayBufferView, waterProviderMask}`
//     for a mask longer than one byte (`:1426-1434`), the shared all-water
//     texture (no `_webgpuSource`) for a one-byte mask 255 (`:1385-1389`);
//     a terrain with no own mask never reaches that code (`:813-816`).
//   - `GeoidUndulationGrid.loadEgm2008Async` (`Core/GeoidUndulationGrid.js:234`):
//     resolves the grid, or `undefined` on failure (it never rejects, :253-260),
//     or never resolves.
//   - the ocean facade: an object whose prototype is the real `GlobeWaterOcean`
//     with a `_primitive` holding `_geoidUndulationM`, the field the real
//     getter reads (`Scene/GlobeWaterOcean.js:599-605`).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  asDiveGateGlobe,
  quadtreeHolding,
  realGlobeMembers,
} from "./fixtures/dive-gate-globe.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { pageReadDiveGateInputs } from "./lib/dive-gate-inputs.mjs";
import { pageScopeClosureViolations } from "./lib/page-scope-closure.mjs";
import * as lib from "./lib/synthetic-terrain-provider.mjs";

enableEngineTsResolution();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB_FILE = path.join(HERE, "lib", "synthetic-terrain-provider.mjs");
const DIVE_GATE_INPUTS_FILE = path.join(HERE, "lib", "dive-gate-inputs.mjs");
const BARREL_URL = pathToFileURL(
  path.join(HERE, "fixtures", "synthetic-terrain-engine-barrel.mjs"),
).href;
const Cesium = await import(BARREL_URL);
const GLOBE_MEMBERS = await realGlobeMembers();

const assetBytes = fs.readFileSync(lib.GEOID_ASSET);
const assetBuffer = assetBytes.buffer.slice(
  assetBytes.byteOffset,
  assetBytes.byteOffset + assetBytes.byteLength,
);
const realGrid = new Cesium.GeoidUndulationGrid(assetBuffer);
const readGrid = lib.readGeoidGrid(assetBytes);

/** South of Sri Lanka: N = -97.76 m. */
const CAMERA_A = { lon: 80.5, lat: 6 };
/** New Guinea sea: N = +73.02 m. */
const CAMERA_B = { lon: 147, lat: -6 };
const MEAN_RADIUS =
  (2 * Cesium.Ellipsoid.WGS84.maximumRadius +
    Cesium.Ellipsoid.WGS84.minimumRadius) /
  3;

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Spherical-law-of-cosines distance on the mean radius (not the haversine the module uses). */
function sphereDistance(lon1, lat1, lon2, lat2) {
  const rad = Math.PI / 180;
  const c =
    Math.sin(lat1 * rad) * Math.sin(lat2 * rad) +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos((lon2 - lon1) * rad);
  return MEAN_RADIUS * Math.acos(Math.min(1, Math.max(-1, c)));
}

function makeGlobe() {
  const globe = {
    terrainProvider: undefined,
    ellipsoid: Cesium.Ellipsoid.WGS84,
  };
  globalThis.viewer = { scene: { globe } };
  return globe;
}

/** Install through the page function (module `mod`, default the real one). */
async function install(spec, camera, { mod = lib, halfSpanDeg } = {}) {
  const globe = makeGlobe();
  const payload = lib.syntheticTerrainPayload(spec, { camera, halfSpanDeg });
  const record = await mod.pageInstallSyntheticTerrain({
    moduleUrl: BARREL_URL,
    terrain: payload,
  });
  return { globe, payload, record, provider: globe.terrainProvider };
}

async function tileAt(provider, lon, lat, level) {
  const { x, y } = provider.tilingScheme.positionToTileXY(
    Cesium.Cartographic.fromDegrees(lon, lat),
    level,
  );
  const data = await provider.requestTileGeometry(x, y, level);
  const rectangle = provider.tilingScheme.tileXYToRectangle(x, y, level);
  return { x, y, level, data, rectangle };
}

/** Longitude / latitude (degrees) of sample (col, row) of a heightmap over `rectangle`. */
function sampleLonLat(rectangle, size, col, row) {
  const toDeg = 180 / Math.PI;
  return {
    lon:
      (rectangle.west +
        (col / (size - 1)) * (rectangle.east - rectangle.west)) *
      toDeg,
    lat:
      (rectangle.north -
        (row / (size - 1)) * (rectangle.north - rectangle.south)) *
      toDeg,
  };
}

/** Largest |height - undulation of the real grid| over every sample of a tile. */
function maxGeoidError(tile, size = 65) {
  const buffer = tile.data._buffer;
  let worst = 0;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const { lon, lat } = sampleLonLat(tile.rectangle, size, col, row);
      worst = Math.max(
        worst,
        Math.abs(buffer[row * size + col] - realGrid.sampleDegrees(lon, lat)),
      );
    }
  }
  return worst;
}

const GEOID_SEA = { kind: "synthetic", base: "geoidSea" };

test("the geoid reader agrees with the engine's GeoidUndulationGrid at 200+ points", () => {
  assert.equal(readGrid.nx, realGrid.longitudeCount);
  assert.equal(readGrid.ny, realGrid.latitudeCount);
  assert.equal(readGrid.step, realGrid.stepDegrees);
  const points = [];
  for (const lon of [
    -180, -179.9999, 0, 179.9999, 180, 180.25, -180.25, 540.1,
  ]) {
    for (const lat of [-90, -89.99, 0, 89.99, 90, 95, -95]) {
      points.push([lon, lat]);
    }
  }
  const next = rng(7);
  for (let i = 0; i < 300; i++) {
    points.push([next() * 400 - 200, next() * 190 - 95]);
  }
  assert.ok(points.length >= 200);
  for (const [lon, lat] of points) {
    const ours = lib.sampleGeoidDegrees(readGrid, lon, lat);
    const theirs = realGrid.sampleDegrees(lon, lat);
    assert.ok(
      Math.abs(ours - theirs) <= 1e-9,
      `(${lon}, ${lat}): ${ours} vs ${theirs}`,
    );
  }
});

test("the geoid reader refuses what the engine refuses", () => {
  const withHeader = (edit) => {
    const copy = assetBuffer.slice(0);
    edit(new DataView(copy));
    return copy;
  };
  assert.throws(
    () => lib.readGeoidGrid(withHeader((v) => v.setUint32(0, 0, true))),
    /magic/,
  );
  assert.throws(
    () => lib.readGeoidGrid(withHeader((v) => v.setUint16(4, 2, true))),
    /version/,
  );
  assert.throws(() => lib.readGeoidGrid(assetBuffer.slice(0, 31)), /truncated/);
  assert.throws(
    () => lib.readGeoidGrid(assetBuffer.slice(0, 1000)),
    /bytes; .* required/,
  );
  assert.throws(
    () => lib.readGeoidGrid(withHeader((v) => v.setUint32(12, 1, true))),
    /malformed/,
  );
  assert.throws(
    () => lib.readGeoidGrid(withHeader((v) => v.setUint32(24, 0, true))),
    /malformed/,
  );
  assert.throws(() => lib.readGeoidGrid("nope"), /ArrayBuffer/);
  // The engine itself refuses the same bytes (the refusals are copies of its).
  assert.throws(
    () =>
      new Cesium.GeoidUndulationGrid(
        withHeader((v) => v.setUint32(0, 0, true)),
      ),
  );
});

test("a baked patch, bilinear inside its box, equals the whole grid", () => {
  const centres = [
    CAMERA_A,
    CAMERA_B,
    { lon: 0, lat: 0 },
    { lon: -179.4, lat: 20 },
    { lon: 179.6, lat: -20 },
    { lon: 10, lat: 89.4 },
    { lon: 10, lat: -89.6 },
    { lon: 80.25, lat: 6.25 },
  ];
  const next = rng(11);
  let checked = 0;
  for (const centre of centres) {
    for (const halfSpanDeg of [1, 0.3]) {
      const patch = lib.bakeGeoidPatch(readGrid, { ...centre, halfSpanDeg });
      const east = patch.west + (patch.nx - 1) * patch.step;
      const south = patch.north - (patch.ny - 1) * patch.step;
      assert.equal(patch.metres.length, patch.nx * patch.ny);
      // The patch covers the requested box wherever the grid does.
      assert.ok(patch.west <= Math.max(centre.lon - halfSpanDeg, -180) + 1e-9);
      assert.ok(east >= Math.min(centre.lon + halfSpanDeg, 180) - 1e-9);
      assert.ok(patch.north >= Math.min(centre.lat + halfSpanDeg, 90) - 1e-9);
      assert.ok(south <= Math.max(centre.lat - halfSpanDeg, -90) + 1e-9);
      for (let i = 0; i < 40; i++) {
        const lon = patch.west + next() * (east - patch.west);
        const lat = south + next() * (patch.north - south);
        const ours = lib.sampleGeoidPatch(patch, lon, lat);
        const theirs = lib.sampleGeoidDegrees(readGrid, lon, lat);
        assert.ok(
          Math.abs(ours - theirs) <= 1e-9,
          `${JSON.stringify(centre)} (${lon}, ${lat})`,
        );
        assert.ok(Math.abs(ours - realGrid.sampleDegrees(lon, lat)) <= 1e-9);
        checked += 1;
      }
      // The corners and the edges of the box are nodes' interpolation, too.
      for (const [lon, lat] of [
        [patch.west, patch.north],
        [east, south],
        [patch.west, south],
        [east, patch.north],
      ]) {
        assert.ok(
          Math.abs(
            lib.sampleGeoidPatch(patch, lon, lat) -
              realGrid.sampleDegrees(lon, lat),
          ) <= 1e-9,
        );
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 200);
  // The patch is small: it is the part of the grid the box needs.
  const patch = lib.bakeGeoidPatch(readGrid, { ...CAMERA_A });
  assert.equal(patch.nx, 5);
  assert.equal(patch.ny, 5);
});

test("a spec is validated, and the payload is JSON-safe data", () => {
  assert.equal(lib.isSyntheticTerrainSpec(GEOID_SEA), true);
  assert.equal(lib.isSyntheticTerrainSpec("ellipsoid"), false);
  assert.equal(lib.isSyntheticTerrainSpec(null), false);
  assert.equal(lib.isSyntheticTerrainSpec({ kind: "other" }), false);
  const good = {
    kind: "synthetic",
    base: "flat",
    heightMeters: -20,
    plateaus: [
      { id: "a", lon: 1, lat: 2, radiusMeters: 500, heightAboveBaseMeters: 20 },
    ],
    maxLevel: 4,
    ownWaterMask: "water-except-plateaus",
    heightmapSize: 33,
  };
  assert.deepEqual(lib.syntheticTerrainViolations(good), []);
  const bad = [
    ["terrain", null],
    ["terrain", "ellipsoid"],
    ["base", { ...good, base: "sea" }],
    ["kind", { ...good, kind: "x" }],
    ["key", { ...good, extra: 1 }],
    ["heightMeters", { ...good, heightMeters: "1" }],
    [
      "geoid heightMeters",
      { kind: "synthetic", base: "geoidSea", heightMeters: 3 },
    ],
    ["plateaus", { ...good, plateaus: {} }],
    ["plateau id", { ...good, plateaus: [{ ...good.plateaus[0], id: "" }] }],
    [
      "plateau dup",
      { ...good, plateaus: [good.plateaus[0], good.plateaus[0]] },
    ],
    ["plateau lat", { ...good, plateaus: [{ ...good.plateaus[0], lat: 91 }] }],
    [
      "plateau radius",
      { ...good, plateaus: [{ ...good.plateaus[0], radiusMeters: 0 }] },
    ],
    ["plateau key", { ...good, plateaus: [{ ...good.plateaus[0], r: 1 }] }],
    ["maxLevel", { ...good, maxLevel: 1.5 }],
    ["maxLevel negative", { ...good, maxLevel: -1 }],
    ["mask", { ...good, ownWaterMask: true }],
    ["mask without plateaus", { ...good, plateaus: [] }],
    ["size", { ...good, heightmapSize: 1 }],
  ];
  for (const [label, spec] of bad) {
    assert.ok(
      lib.syntheticTerrainViolations(spec).length > 0,
      `${label} must be refused`,
    );
  }
  assert.throws(
    () => lib.syntheticTerrainPayload({ ...good, base: "sea" }),
    /invalid synthetic terrain/,
  );
  assert.throws(() => lib.syntheticTerrainPayload(GEOID_SEA), /camera/);
  assert.throws(
    () =>
      lib.syntheticTerrainPayload(GEOID_SEA, { camera: { lon: 0, lat: 91 } }),
    /camera/,
  );

  const payload = lib.syntheticTerrainPayload(
    { ...GEOID_SEA, plateaus: good.plateaus },
    { camera: CAMERA_A },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);
  assert.ok(Array.isArray(payload.geoidPatch.metres));
  assert.equal(payload.heightmapSize, 65);
  assert.equal(payload.ownWaterMask, false);
  assert.equal(payload.maxLevel, null);
  assert.equal(payload.heightMeters, null);
  assert.deepEqual(payload.bakedAt, {
    ...CAMERA_A,
    geoidMeters: realGrid.sampleDegrees(CAMERA_A.lon, CAMERA_A.lat),
  });
  const flat = lib.syntheticTerrainPayload({ kind: "synthetic", base: "flat" });
  assert.equal(flat.geoidPatch, null);
  assert.equal(flat.bakedAt, null);
  assert.equal(flat.heightMeters, 0);
});

test("a geoid sea delivers real HeightmapTerrainData whose heights are the undulation", async () => {
  const { record, provider, payload } = await install(GEOID_SEA, CAMERA_A);
  assert.equal(record.applied, true);
  assert.equal(record.reason, undefined);
  assert.equal(record.observed.constructor, "SyntheticTerrainProvider");
  assert.equal(record.observed.base, "geoidSea");
  assert.equal(record.observed.hasWaterMask, false);
  assert.equal(record.observed.maxLevel, null);
  assert.deepEqual(record.provider, {
    hasWaterMask: false,
    maxLevel: null,
    autoDatum: "GEOID",
  });
  assert.equal(record.requested.base, "geoidSea");
  assert.equal(Math.abs(payload.bakedAt.geoidMeters) > 50, true);

  const tile = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  assert.ok(tile.data instanceof Cesium.HeightmapTerrainData);
  assert.ok(tile.data._buffer instanceof Float32Array);
  assert.equal(tile.data._width, 65);
  assert.equal(tile.data._height, 65);
  assert.equal(tile.data._buffer.length, 65 * 65);
  // The whole tile lies inside the baked box.
  const first = sampleLonLat(tile.rectangle, 65, 0, 0);
  const last = sampleLonLat(tile.rectangle, 65, 64, 64);
  assert.ok(first.lon > CAMERA_A.lon - 1 && last.lon < CAMERA_A.lon + 1);
  assert.ok(first.lat < CAMERA_A.lat + 1 && last.lat > CAMERA_A.lat - 1);
  const error = maxGeoidError(tile);
  assert.ok(error <= 1e-3, `max error ${error} m`);
  // The sea is not at 0 m: a zero terrain would be ~98 m off here.
  assert.ok(tile.data._buffer.every((h) => h < -90 && h > -105));

  const other = await install(GEOID_SEA, CAMERA_B);
  const tileB = await tileAt(other.provider, CAMERA_B.lon, CAMERA_B.lat, 9);
  assert.ok(maxGeoidError(tileB) <= 1e-3);
  assert.ok(tileB.data._buffer.every((h) => h > 60));
});

test("a flat sea is at the requested height, with a plateau above it", async () => {
  const flat = await install(
    { kind: "synthetic", base: "flat", heightMeters: -20 },
    CAMERA_A,
  );
  const tile = await tileAt(flat.provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  assert.ok(tile.data._buffer.every((h) => h === -20));
  const zero = await install({ kind: "synthetic", base: "flat" }, CAMERA_A);
  const tileZero = await tileAt(zero.provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  assert.ok(tileZero.data._buffer.every((h) => h === 0));

  const radius = 2000;
  const plateaus = [
    { id: "p", ...CAMERA_A, radiusMeters: radius, heightAboveBaseMeters: 34 },
  ];
  for (const base of [
    { kind: "synthetic", base: "flat", heightMeters: -20, plateaus },
    { ...GEOID_SEA, plateaus },
  ]) {
    const { provider } = await install(base, CAMERA_A);
    for (const level of [9, 11]) {
      const t = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, level);
      let inside = 0;
      let outside = 0;
      for (let row = 0; row < 65; row++) {
        for (let col = 0; col < 65; col++) {
          const { lon, lat } = sampleLonLat(t.rectangle, 65, col, row);
          const baseHeight =
            base.base === "flat" ? -20 : realGrid.sampleDegrees(lon, lat);
          const d = sphereDistance(lon, lat, CAMERA_A.lon, CAMERA_A.lat);
          const h = t.data._buffer[row * 65 + col];
          if (d <= radius - 1) {
            inside += 1;
            assert.ok(
              Math.abs(h - (baseHeight + 34)) <= 1e-3,
              `inside (${col}, ${row}) ${h}`,
            );
          } else if (d >= radius + 1) {
            outside += 1;
            assert.ok(
              Math.abs(h - baseHeight) <= 1e-3,
              `outside (${col}, ${row}) ${h}`,
            );
          }
        }
      }
      assert.ok(
        inside > 0 && outside > 0,
        `level ${level}: ${inside} inside, ${outside} outside`,
      );
    }
    // A tile away from the plateau carries none of it.
    const far = await tileAt(
      provider,
      CAMERA_A.lon + 0.6,
      CAMERA_A.lat + 0.6,
      9,
    );
    assert.ok(far.data._buffer.every((h) => h < 0));
  }
});

test("data exists only to maxLevel: the child mask and the availability follow it", async () => {
  const limited = await install({ ...GEOID_SEA, maxLevel: 5 }, CAMERA_A);
  assert.equal(limited.record.provider.maxLevel, 5);
  assert.equal(limited.record.observed.maxLevel, 5);
  for (const level of [0, 1, 4, 5]) {
    const tile = await tileAt(
      limited.provider,
      CAMERA_A.lon,
      CAMERA_A.lat,
      level,
    );
    const children = [
      [tile.x * 2, tile.y * 2],
      [tile.x * 2 + 1, tile.y * 2],
      [tile.x * 2, tile.y * 2 + 1],
      [tile.x * 2 + 1, tile.y * 2 + 1],
    ];
    for (const [cx, cy] of children) {
      assert.equal(
        tile.data.isChildAvailable(tile.x, tile.y, cx, cy),
        level < 5,
        `level ${level} child (${cx}, ${cy})`,
      );
    }
    assert.equal(
      limited.provider.getTileDataAvailable(tile.x, tile.y, level),
      true,
    );
  }
  assert.equal(limited.provider.getTileDataAvailable(0, 0, 5), true);
  assert.equal(limited.provider.getTileDataAvailable(0, 0, 6), false);
  await assert.rejects(
    limited.provider.requestTileGeometry(0, 0, 6),
    /no data at level 6/,
  );

  const open = await install(GEOID_SEA, CAMERA_A);
  const tile = await tileAt(open.provider, CAMERA_A.lon, CAMERA_A.lat, 12);
  assert.equal(
    tile.data.isChildAvailable(tile.x, tile.y, tile.x * 2, tile.y * 2),
    true,
  );
  assert.equal(open.provider.getTileDataAvailable(0, 0, 25), true);
  const zero = await install({ ...GEOID_SEA, maxLevel: 0 }, CAMERA_A);
  const root = await tileAt(zero.provider, CAMERA_A.lon, CAMERA_A.lat, 0);
  assert.equal(
    root.data.isChildAvailable(root.x, root.y, root.x * 2, root.y * 2),
    false,
  );
});

test("the provider has the interface of the engine's EllipsoidTerrainProvider", async () => {
  const { provider, globe } = await install(
    { ...GEOID_SEA, heightmapSize: 33 },
    CAMERA_A,
  );
  const real = new Cesium.EllipsoidTerrainProvider();
  for (const name of Object.getOwnPropertyNames(
    Cesium.EllipsoidTerrainProvider.prototype,
  )) {
    if (name !== "constructor") {
      assert.ok(name in provider, `provider lacks ${name}`);
    }
  }
  assert.equal(provider.hasVertexNormals, false);
  assert.equal(provider.availability, undefined);
  assert.equal(provider.credit, undefined);
  assert.equal(provider.loadTileDataAvailability(0, 0, 3), undefined);
  assert.ok(provider.errorEvent instanceof Cesium.Event);
  assert.ok(provider.tilingScheme instanceof Cesium.GeographicTilingScheme);
  assert.equal(provider.tilingScheme.ellipsoid, Cesium.Ellipsoid.WGS84);
  assert.equal(globe.terrainProvider, provider);
  // :80-82 with the provider's own heightmap width (the real one uses 64).
  for (const level of [0, 3, 10]) {
    const expected =
      Cesium.TerrainProvider.getEstimatedLevelZeroGeometricErrorForAHeightmap(
        Cesium.Ellipsoid.WGS84,
        33,
        2,
      ) /
      (1 << level);
    assert.equal(provider.getLevelMaximumGeometricError(level), expected);
    assert.ok(
      Math.abs(
        provider.getLevelMaximumGeometricError(level) * 33 -
          real.getLevelMaximumGeometricError(level) * 64,
      ) < 1e-6,
    );
  }
  const tile = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, 8);
  assert.equal(tile.data._buffer.length, 33 * 33);
});

test("the own water mask exists exactly when it was asked for, and has the requested content", async () => {
  const radius = 2000;
  const plateaus = [
    { id: "p", ...CAMERA_A, radiusMeters: radius, heightAboveBaseMeters: 20 },
  ];
  const none = await install({ ...GEOID_SEA, plateaus }, CAMERA_A);
  assert.equal(none.provider.hasWaterMask, false);
  assert.equal(
    (await tileAt(none.provider, CAMERA_A.lon, CAMERA_A.lat, 9)).data.waterMask,
    undefined,
  );
  const explicitOff = await install(
    { ...GEOID_SEA, ownWaterMask: false },
    CAMERA_A,
  );
  assert.equal(explicitOff.provider.hasWaterMask, false);
  assert.equal(
    (await tileAt(explicitOff.provider, 0, 0, 3)).data.waterMask,
    undefined,
  );

  const water = await install(
    { ...GEOID_SEA, ownWaterMask: "water" },
    CAMERA_A,
  );
  assert.equal(water.provider.hasWaterMask, true);
  assert.equal(water.record.provider.hasWaterMask, true);
  assert.equal(water.record.observed.hasWaterMask, true);
  const waterTile = await tileAt(water.provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  assert.ok(waterTile.data.waterMask instanceof Uint8Array);
  assert.deepEqual([...waterTile.data.waterMask], [255]);

  const mixed = await install(
    { ...GEOID_SEA, plateaus, ownWaterMask: "water-except-plateaus" },
    CAMERA_A,
  );
  assert.equal(mixed.provider.hasWaterMask, true);
  const tile = await tileAt(mixed.provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  const mask = tile.data.waterMask;
  assert.ok(mask instanceof Uint8Array);
  assert.equal(mask.length, 256 * 256);
  let zeros = 0;
  const { west, east, north, south } = tile.rectangle;
  const toDeg = 180 / Math.PI;
  for (let row = 0; row < 256; row++) {
    const lat = (north - ((row + 0.5) / 256) * (north - south)) * toDeg;
    for (let col = 0; col < 256; col++) {
      const lon = (west + ((col + 0.5) / 256) * (east - west)) * toDeg;
      const d = sphereDistance(lon, lat, CAMERA_A.lon, CAMERA_A.lat);
      const value = mask[row * 256 + col];
      assert.ok(value === 0 || value === 255);
      if (d <= radius - 1) {
        assert.equal(value, 0, `texel (${col}, ${row}) is on the plateau`);
      } else if (d >= radius + 1) {
        assert.equal(value, 255, `texel (${col}, ${row}) is water`);
      }
      zeros += value === 0 ? 1 : 0;
    }
  }
  assert.ok(zeros > 100, `${zeros} land texels`);
  // Row 0 is north: the plateau centre (the camera) is south of the tile's
  // north edge and its row index agrees.
  const centreRow = Math.floor(
    ((north - CAMERA_A.lat / toDeg) / (north - south)) * 256,
  );
  const centreCol = Math.floor(
    ((CAMERA_A.lon / toDeg - west) / (east - west)) * 256,
  );
  assert.equal(mask[centreRow * 256 + centreCol], 0);
  const farTile = await tileAt(
    mixed.provider,
    CAMERA_A.lon + 0.6,
    CAMERA_A.lat + 0.6,
    9,
  );
  assert.equal(farTile.data.waterMask.length, 256 * 256);
  assert.ok(farTile.data.waterMask.every((v) => v === 255));
});

test("a failed install reads applied false with a reason and never throws", async () => {
  const payload = lib.syntheticTerrainPayload(GEOID_SEA, { camera: CAMERA_A });
  delete globalThis.viewer;
  const noGlobe = await lib.pageInstallSyntheticTerrain({
    moduleUrl: BARREL_URL,
    terrain: payload,
  });
  assert.equal(noGlobe.applied, false);
  assert.match(noGlobe.reason, /globe/);
  assert.equal(noGlobe.provider, null);
  makeGlobe();
  const noPatch = await lib.pageInstallSyntheticTerrain({
    moduleUrl: BARREL_URL,
    terrain: { ...payload, geoidPatch: null },
  });
  assert.equal(noPatch.applied, false);
  assert.match(noPatch.reason, /geoidPatch/);
  const junk = await lib.pageInstallSyntheticTerrain({
    moduleUrl: BARREL_URL,
    terrain: "ellipsoid",
  });
  assert.equal(junk.applied, false);
  const badModule = await lib.pageInstallSyntheticTerrain({
    moduleUrl: "data:text/javascript,export const X = 1;",
    terrain: payload,
  });
  assert.equal(badModule.applied, false);
  assert.match(badModule.reason, /lacks/);
  const noModule = await lib.pageInstallSyntheticTerrain({
    moduleUrl: "file:///nonexistent/engine.mjs",
    terrain: payload,
  });
  assert.equal(noModule.applied, false);
  assert.match(noModule.reason, /threw/);
});

/**
 * The tile the engine's scene holds after `updateTileWaterMask` ran for a tile
 * whose terrain brought its own mask (see the header for each field's rule).
 */
function renderedTile(tile) {
  const mask = tile.data.waterMask;
  let waterMaskTexture;
  if (mask === undefined) {
    waterMaskTexture = undefined;
  } else if (mask.length === 1) {
    waterMaskTexture = { referenceCount: 1 };
  } else {
    waterMaskTexture = {
      referenceCount: 1,
      _webgpuSource: {
        width: 256,
        height: 256,
        arrayBufferView: mask,
        rgbaArrayBufferView: undefined,
        waterProviderMask: false,
      },
    };
  }
  return {
    rectangle: tile.rectangle,
    level: tile.level,
    x: tile.x,
    y: tile.y,
    data: {
      terrainData: tile.data,
      // A drawn tile has a mesh; the height walk returns only such a tile
      // (`Scene/findGlobeHeightTile.js`).
      renderedMesh: {},
      waterMaskTexture,
      waterMaskTranslationAndScale: new Cesium.Cartesian4(0, 0, 1, 1),
      _waterMaskEvaluated: mask !== undefined,
      _waterMaskFromProvider: false,
      _generatedWaterMask: undefined,
    },
  };
}

/**
 * The globe the dive gate reads on a page holding `drawnTile` (a
 * {@link renderedTile}): the real Globe members over a quadtree holding the
 * tile's path, the tile drawn this frame or (`culled`) not.
 */
function gateGlobe(provider, drawnTile, { culled = false } = {}) {
  return asDiveGateGlobe({}, GLOBE_MEMBERS, {
    levelZeroTiles: quadtreeHolding(provider.tilingScheme, [drawnTile]),
    drawn: culled ? [] : [drawnTile],
  });
}

test("the dive gate's reader reads the terrain's own mask: land on a plateau texel, water off it", async () => {
  const radius = 2000;
  const plateaus = [
    { id: "p", ...CAMERA_A, radiusMeters: radius, heightAboveBaseMeters: 20 },
  ];
  const { provider } = await install(
    { ...GEOID_SEA, plateaus, ownWaterMask: "water-except-plateaus" },
    CAMERA_A,
  );
  const tile = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  const globe = gateGlobe(provider, renderedTile(tile));
  const at = (lon, lat) =>
    Cesium.sampleRenderedTileWaterAtCamera(
      globe,
      Cesium.Cartographic.fromDegrees(lon, lat),
    );
  const onPlateau = at(CAMERA_A.lon, CAMERA_A.lat);
  assert.equal(onPlateau.evaluated, true);
  assert.equal(onPlateau.fromProvider, false);
  assert.equal(onPlateau.hasWater, false);
  assert.equal(onPlateau.maskValue, 0);
  // A point near the tile corner, more than a radius from the plateau centre.
  const corner = sampleLonLat(tile.rectangle, 65, 2, 2);
  assert.ok(
    sphereDistance(corner.lon, corner.lat, CAMERA_A.lon, CAMERA_A.lat) >
      radius + 500,
  );
  const off = at(corner.lon, corner.lat);
  assert.equal(off.evaluated, true);
  assert.equal(off.fromProvider, false);
  assert.equal(off.hasWater, true);
  assert.equal(off.maskValue, 255);

  // The all-water one-byte mask reads as water.
  const all = await install({ ...GEOID_SEA, ownWaterMask: "water" }, CAMERA_A);
  const allTile = await tileAt(all.provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  const allGlobe = gateGlobe(all.provider, renderedTile(allTile));
  const allRead = Cesium.sampleRenderedTileWaterAtCamera(
    allGlobe,
    Cesium.Cartographic.fromDegrees(CAMERA_A.lon, CAMERA_A.lat),
  );
  assert.equal(allRead.hasWater, true);
  assert.equal(allRead.fromProvider, false);

  // A terrain with no own mask leaves the tile unevaluated.
  const none = await install(GEOID_SEA, CAMERA_A);
  const noneTile = await tileAt(none.provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  const noneRead = Cesium.sampleRenderedTileWaterAtCamera(
    gateGlobe(none.provider, renderedTile(noneTile)),
    Cesium.Cartographic.fromDegrees(CAMERA_A.lon, CAMERA_A.lat),
  );
  assert.deepEqual(noneRead, { evaluated: false, hasWater: false });
});

test("the datum of the synthetic provider is GEOID and the ellipsoid provider's is ELLIPSOID", async () => {
  const { provider, record } = await install(GEOID_SEA, CAMERA_A);
  assert.equal(
    Cesium.VerticalDatum.fromTerrainProvider(provider),
    Cesium.VerticalDatum.GEOID,
  );
  assert.equal(record.provider.autoDatum, Cesium.VerticalDatum.GEOID);
  assert.equal(
    Cesium.VerticalDatum.resolve(Cesium.VerticalDatum.AUTO, provider),
    Cesium.VerticalDatum.GEOID,
  );
  assert.equal(
    Cesium.VerticalDatum.fromTerrainProvider(
      new Cesium.EllipsoidTerrainProvider(),
    ),
    Cesium.VerticalDatum.ELLIPSOID,
  );
});

/** Run `body` with `loadEgm2008Async` replaced (restored after). */
async function withGridLoader(loader, body) {
  const original = Cesium.GeoidUndulationGrid.loadEgm2008Async;
  Cesium.GeoidUndulationGrid.loadEgm2008Async = loader;
  try {
    return await body();
  } finally {
    Cesium.GeoidUndulationGrid.loadEgm2008Async = original;
  }
}

const loadsGrid = () => Promise.resolve(realGrid);

/** The undulation the provider delivers at a sample of a level-9 tile, and where. */
async function deliveredSample(provider, camera) {
  const tile = await tileAt(provider, camera.lon, camera.lat, 9);
  const { lon, lat } = sampleLonLat(tile.rectangle, 65, 32, 32);
  return { lon, lat, meters: tile.data._buffer[32 * 65 + 32] };
}

test("the geoid receipt passes when the baked undulation matches the engine's grid", async () => {
  const { provider } = await install(GEOID_SEA, CAMERA_A);
  const sample = await deliveredSample(provider, CAMERA_A);
  await withGridLoader(loadsGrid, async () => {
    const receipt = await lib.pageGeoidReceipt({
      moduleUrl: BARREL_URL,
      lon: sample.lon,
      lat: sample.lat,
      bakedMeters: sample.meters,
    });
    assert.equal(receipt.available, true);
    assert.equal(receipt.gridLoaded, true);
    assert.equal(receipt.facadeMeters, null);
    assert.equal(receipt.deltaFacadeM, null);
    assert.equal(receipt.withinTolerance, true);
    assert.ok(
      Math.abs(
        receipt.gridMeters - realGrid.sampleDegrees(sample.lon, sample.lat),
      ) === 0,
    );
    assert.ok(receipt.deltaGridM < 1e-3);
    assert.equal(receipt.reason, undefined);
    const verdict = lib.geoidReceiptVerdict("geoid-receipt", receipt);
    assert.equal(verdict.pass, true);
    assert.equal(verdict.notRun, undefined);
  });
});

test("the geoid receipt is RED (not run) when the baked undulation is off by 1 m", async () => {
  const { provider } = await install(GEOID_SEA, CAMERA_A);
  const sample = await deliveredSample(provider, CAMERA_A);
  await withGridLoader(loadsGrid, async () => {
    const receipt = await lib.pageGeoidReceipt({
      moduleUrl: BARREL_URL,
      lon: sample.lon,
      lat: sample.lat,
      bakedMeters: sample.meters + 1,
    });
    assert.equal(receipt.gridLoaded, true);
    assert.ok(Math.abs(receipt.deltaGridM - 1) < 1e-3);
    assert.equal(receipt.withinTolerance, false);
    assert.match(receipt.reason, /differs/);
    const verdict = lib.geoidReceiptVerdict("geoid-receipt", receipt);
    assert.equal(verdict.pass, false);
    assert.equal(verdict.notRun, true);
    // A wider tolerance admits it: the tolerance is the only judge.
    const lenient = await lib.pageGeoidReceipt({
      moduleUrl: BARREL_URL,
      lon: sample.lon,
      lat: sample.lat,
      bakedMeters: sample.meters + 1,
      toleranceM: 1.5,
    });
    assert.equal(lib.geoidReceiptVerdict("geoid-receipt", lenient).pass, true);
  });
});

test("the geoid receipt reads the ocean facade's applied undulation and judges it too", async () => {
  const { provider, globe } = await install(GEOID_SEA, CAMERA_A);
  const sample = await deliveredSample(provider, CAMERA_A);
  const facade = (undulation) => {
    const ocean = Object.create(Cesium.GlobeWaterOcean.prototype);
    ocean._primitive = { _geoidUndulationM: undulation };
    return { _ocean: ocean };
  };
  await withGridLoader(loadsGrid, async () => {
    const run = (extra) =>
      lib.pageGeoidReceipt({
        moduleUrl: BARREL_URL,
        lon: sample.lon,
        lat: sample.lat,
        bakedMeters: sample.meters,
        ...extra,
      });
    // The engine applied the same undulation: pass.
    globe._water = facade(sample.meters + 0.1);
    const agree = await run();
    assert.equal(agree.facadeMeters, sample.meters + 0.1);
    assert.ok(Math.abs(agree.deltaFacadeM - 0.1) < 1e-9);
    assert.equal(lib.geoidReceiptVerdict("r", agree).pass, true);
    // The ocean applied 0 (an ellipsoid datum on a geoid terrain): RED.
    globe._water = facade(0);
    const zero = await run();
    assert.equal(zero.facadeMeters, 0);
    assert.ok(zero.deltaFacadeM > 90);
    assert.equal(zero.withinTolerance, false);
    assert.equal(lib.geoidReceiptVerdict("r", zero).notRun, true);
    // A facade whose ocean has no primitive is not read, not judged.
    globe._water = { _ocean: Object.create(Cesium.GlobeWaterOcean.prototype) };
    globe._water._ocean._primitive = undefined;
    const idle = await run();
    assert.equal(idle.facadeMeters, null);
    assert.equal(idle.deltaFacadeM, null);
    assert.equal(lib.geoidReceiptVerdict("r", idle).pass, true);
  });
});

test("a grid load that never resolves times out, bounded, and the cell is NOT RUN", async () => {
  await withGridLoader(
    () => new Promise(() => {}),
    async () => {
      const started = Date.now();
      const receipt = await lib.pageGeoidReceipt({
        moduleUrl: BARREL_URL,
        lon: 80,
        lat: 6,
        bakedMeters: -97,
        timeoutMs: 60,
      });
      assert.ok(Date.now() - started < 5000);
      assert.equal(receipt.available, true);
      assert.equal(receipt.gridLoaded, false);
      assert.equal(receipt.withinTolerance, false);
      assert.match(receipt.reason, /did not load within 60 ms/);
      const verdict = lib.geoidReceiptVerdict("r", receipt);
      assert.equal(verdict.pass, false);
      assert.equal(verdict.notRun, true);
    },
  );
  // A load that resolves undefined (the engine's failure form), a rejecting
  // load, garbage inputs and a missing class never throw either.
  await withGridLoader(
    () => Promise.resolve(undefined),
    async () => {
      const receipt = await lib.pageGeoidReceipt({
        moduleUrl: BARREL_URL,
        lon: 1,
        lat: 1,
        bakedMeters: 0,
      });
      assert.equal(receipt.gridLoaded, false);
      assert.match(receipt.reason, /failed to load/);
      assert.equal(lib.geoidReceiptVerdict("r", receipt).notRun, true);
    },
  );
  await withGridLoader(
    () => Promise.reject(new Error("net")),
    async () => {
      const receipt = await lib.pageGeoidReceipt({
        moduleUrl: BARREL_URL,
        lon: 1,
        lat: 1,
        bakedMeters: 0,
      });
      assert.equal(receipt.gridLoaded, false);
    },
  );
  const garbage = await lib.pageGeoidReceipt({
    moduleUrl: BARREL_URL,
    lon: "x",
    lat: 1,
    bakedMeters: 0,
  });
  assert.equal(garbage.available, false);
  const noClass = await lib.pageGeoidReceipt({
    moduleUrl: "data:text/javascript,export const X = 1;",
    lon: 1,
    lat: 1,
    bakedMeters: 0,
  });
  assert.equal(noClass.available, false);
  assert.match(noClass.reason, /not a property here/);
  assert.equal(lib.geoidReceiptVerdict("r", null).notRun, true);
  assert.equal(lib.geoidReceiptVerdict("r", undefined).notRun, true);
});

// NEGATIVE CONTROLS - inputs that must read RED.

test("negative control: a geoid sea whose patch is zeroed fails the height assertion", async () => {
  const globe = makeGlobe();
  const payload = lib.syntheticTerrainPayload(GEOID_SEA, { camera: CAMERA_A });
  payload.geoidPatch.metres = payload.geoidPatch.metres.map(() => 0);
  await lib.pageInstallSyntheticTerrain({
    moduleUrl: BARREL_URL,
    terrain: payload,
  });
  const tile = await tileAt(
    globe.terrainProvider,
    CAMERA_A.lon,
    CAMERA_A.lat,
    9,
  );
  // The same measure that is under 1e-3 m for the real patch.
  assert.ok(maxGeoidError(tile) > 90, `max error ${maxGeoidError(tile)} m`);
  const good = await install(GEOID_SEA, CAMERA_A);
  assert.ok(
    maxGeoidError(await tileAt(good.provider, CAMERA_A.lon, CAMERA_A.lat, 9)) <=
      1e-3,
  );
});

test("negative control: an ellipsoid forced as a geoid fails the receipt", async () => {
  // Heights 0 under a GEOID datum: the provider is not an ellipsoid provider,
  // so the datum resolves to GEOID while the sea sits at 0 m.
  const { provider } = await install(
    { kind: "synthetic", base: "flat", heightMeters: 0 },
    CAMERA_A,
  );
  assert.equal(
    Cesium.VerticalDatum.fromTerrainProvider(provider),
    Cesium.VerticalDatum.GEOID,
  );
  const sample = await deliveredSample(provider, CAMERA_A);
  assert.equal(sample.meters, 0);
  await withGridLoader(loadsGrid, async () => {
    const receipt = await lib.pageGeoidReceipt({
      moduleUrl: BARREL_URL,
      lon: sample.lon,
      lat: sample.lat,
      bakedMeters: sample.meters,
    });
    assert.equal(receipt.gridLoaded, true);
    assert.ok(receipt.deltaGridM > 90, `delta ${receipt.deltaGridM}`);
    assert.equal(receipt.withinTolerance, false);
    const verdict = lib.geoidReceiptVerdict("r", receipt);
    assert.equal(verdict.pass, false);
    assert.equal(verdict.notRun, true);
  });
});

/**
 * The decision the engine's own dive gate takes (`evaluateDiveAtSurfaceHeight`,
 * Scene/GlobeWaterDiveGate.js:456-492; stateless) over a rendered tile of this
 * provider's terrain. A minimal facade carries the five fields the gate reads
 * (`_disableWaterCollision`, `_diveDepthMeters`, `_ocean`, `_globe`,
 * `_scene.camera.positionCartographic`); the globe is {@link gateGlobe}'s.
 */
function gateDecision(provider, tile, camera, globeHeight) {
  const globe = gateGlobe(provider, renderedTile(tile));
  const facade = {
    _disableWaterCollision: true,
    _diveDepthMeters: 0,
    _ocean: undefined,
    _globe: globe,
    _scene: {
      camera: {
        positionCartographic: Cesium.Cartographic.fromDegrees(
          camera.lon,
          camera.lat,
          300,
        ),
      },
    },
  };
  return Cesium.evaluateDiveAtSurfaceHeight(facade, globeHeight);
}

test("the engine's dive gate decides from the terrain's own mask: a dry plateau texel refuses where the mask-less band would allow, a water texel allows", async () => {
  const plateaus = [
    { id: "p", ...CAMERA_A, radiusMeters: 2000, heightAboveBaseMeters: 20 },
  ];
  const spec = {
    ...GEOID_SEA,
    plateaus,
    ownWaterMask: "water-except-plateaus",
  };
  const { provider } = await install(spec, CAMERA_A);
  const tile = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  const heights = Array.from(tile.data._buffer);
  const plateauTop = Math.max(...heights);
  const sea = Math.min(...heights);
  assert.ok(
    plateauTop - sea >= 20,
    "the plateau stands 20 m or more above the lowest sea texel (the geoid slopes across the tile)",
  );
  assert.ok(Math.abs(plateauTop) <= 110, "inside the mask-less +-110 m band");
  // Rule 2 (:469-471): the camera texel is dry land, so no dive.
  assert.equal(gateDecision(provider, tile, CAMERA_A, plateauTop), false);
  // The same height under a terrain with no own mask: no tile mask evaluated,
  // ocean off, so the mask-less band decides (rule 3, :473-477) and allows.
  const none = await install(GEOID_SEA, CAMERA_A);
  const noneTile = await tileAt(none.provider, CAMERA_A.lon, CAMERA_A.lat, 9);
  assert.equal(
    gateDecision(none.provider, noneTile, CAMERA_A, plateauTop),
    true,
  );
  // A water texel off the plateau, from a terrain-supplied mask inside the
  // +-110 m band (rule 4, :483-488): allowed.
  const corner = sampleLonLat(tile.rectangle, 65, 2, 2);
  assert.equal(gateDecision(provider, tile, corner, sea), true);
});

// THE CLASS: every globe the kit hands the engine's dive gate is the globe a
// page gives it. The gate reads its tile through `Globe#_getHeightTile` and,
// only when that gives none, `Globe#_renderedSurfaceTiles`; it no longer reads
// `_surface._tilesToRender` itself. Each tile shape the kit hands the gate is
// read three ways: through the real-member globe with the tile drawn, with the
// tile culled (the height walk alone finds it), and through the plain
// `{ _surface: { _tilesToRender } }` shape (no tile at all: the negative
// control that the members are what the gate reads).
const PLATEAU_OWN_MASK = {
  ...GEOID_SEA,
  plateaus: [
    { id: "p", ...CAMERA_A, radiusMeters: 2000, heightAboveBaseMeters: 20 },
  ],
  ownWaterMask: "water-except-plateaus",
};

async function providerTile(spec, level = 9) {
  const { provider } = await install(spec, CAMERA_A);
  const tile = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, level);
  return { provider, tile };
}

const GATE_GLOBE_CASES = [
  {
    id: "terrain's own mask, plateau texel (this file, dry)",
    async build() {
      const { provider, tile } = await providerTile(PLATEAU_OWN_MASK);
      return {
        scheme: provider.tilingScheme,
        tile: renderedTile(tile),
        at: CAMERA_A,
      };
    },
    expected: { evaluated: true, hasWater: false, fromProvider: false },
  },
  {
    id: "terrain's own mask, sea texel off the plateau (this file, water)",
    async build() {
      const { provider, tile } = await providerTile(PLATEAU_OWN_MASK);
      return {
        scheme: provider.tilingScheme,
        tile: renderedTile(tile),
        at: sampleLonLat(tile.rectangle, 65, 2, 2),
      };
    },
    expected: { evaluated: true, hasWater: true, fromProvider: false },
  },
  {
    id: "terrain's one-byte all-water mask (this file)",
    async build() {
      const { provider, tile } = await providerTile({
        ...GEOID_SEA,
        ownWaterMask: "water",
      });
      return {
        scheme: provider.tilingScheme,
        tile: renderedTile(tile),
        at: CAMERA_A,
      };
    },
    expected: { evaluated: true, hasWater: true, fromProvider: false },
  },
  {
    id: "terrain with no own mask (this file, unevaluated)",
    async build() {
      const { provider, tile } = await providerTile(GEOID_SEA);
      return {
        scheme: provider.tilingScheme,
        tile: renderedTile(tile),
        at: CAMERA_A,
      };
    },
    expected: { evaluated: false, hasWater: false },
  },
  {
    id: "one-texel provider mask over a hand-made rectangle (globe-dive-gate-lateral.spec.mjs)",
    async build() {
      const deg = Math.PI / 180;
      const origin = { lon: 6.9, lat: 62.1 };
      const tile = {
        level: 10,
        rectangle: {
          west: (origin.lon - 0.5) * deg,
          east: (origin.lon + 0.5) * deg,
          south: (origin.lat - 0.5) * deg,
          north: (origin.lat + 0.5) * deg,
        },
        data: {
          renderedMesh: {},
          _generatedWaterMask: Uint8Array.of(255),
          _waterMaskFromProvider: true,
        },
      };
      return {
        scheme: new Cesium.GeographicTilingScheme(),
        tile,
        at: { lon: origin.lon + 0.02, lat: origin.lat },
      };
    },
    expected: { evaluated: true, hasWater: true, fromProvider: true },
  },
];

test("every tile shape the kit hands the dive gate is read through the real Globe members, drawn or culled, and not through the plain drawn-list shape", async () => {
  assert.equal(GATE_GLOBE_CASES.length, 5);
  for (const row of GATE_GLOBE_CASES) {
    const { scheme, tile, at } = await row.build();
    const carto = Cesium.Cartographic.fromDegrees(at.lon, at.lat);
    const levelZeroTiles = quadtreeHolding(scheme, [tile]);
    const drawn = Cesium.sampleRenderedTileWaterAtCamera(
      asDiveGateGlobe({}, GLOBE_MEMBERS, { levelZeroTiles, drawn: [tile] }),
      carto,
    );
    const culled = Cesium.sampleRenderedTileWaterAtCamera(
      asDiveGateGlobe({}, GLOBE_MEMBERS, { levelZeroTiles, drawn: [] }),
      carto,
    );
    for (const [key, value] of Object.entries(row.expected)) {
      assert.equal(drawn?.[key], value, `${row.id}: drawn, ${key}`);
      assert.equal(culled?.[key], value, `${row.id}: culled, ${key}`);
    }
    assert.deepEqual(
      culled,
      drawn,
      `${row.id}: the height walk finds the tile`,
    );
    assert.equal(
      Cesium.sampleRenderedTileWaterAtCamera(
        { _surface: { _tilesToRender: [tile] } },
        carto,
      ),
      undefined,
      `${row.id}: the plain drawn-list shape gives the gate no tile`,
    );
  }
});

test("the page's dive-gate input reader records the tile the gate samples: the height tile, not a coarser drawn one", async () => {
  const { provider, tile } = await providerTile(PLATEAU_OWN_MASK);
  // The camera's level-9 tile is culled this frame; its level-8 parent, a
  // tile of the same provider, is drawn.
  const fine = renderedTile(tile);
  const coarse = renderedTile(
    await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, 8),
  );
  const globe = asDiveGateGlobe(
    { terrainProvider: provider, ellipsoid: Cesium.Ellipsoid.WGS84 },
    GLOBE_MEMBERS,
    {
      levelZeroTiles: quadtreeHolding(provider.tilingScheme, [coarse, fine]),
      drawn: [coarse],
    },
  );
  const camera = {
    positionCartographic: Cesium.Cartographic.fromDegrees(
      CAMERA_A.lon,
      CAMERA_A.lat,
      300,
    ),
  };
  const read = async (reader) => {
    globalThis.viewer = { scene: { globe, camera, globeHeight: 0 } };
    return reader({ moduleUrl: BARREL_URL });
  };
  const inputs = await read(pageReadDiveGateInputs);
  assert.equal(inputs.ok, true, inputs.reason);
  assert.equal(inputs.tileSample.evaluated, true);
  assert.equal(inputs.tileSample.hasWater, false, "the gate reads the plateau");
  assert.equal(inputs.tileList.source, "globe._getHeightTile");
  assert.equal(inputs.tileList.length, 1);
  assert.equal(inputs.tile.level, 9, "the record names the tile the gate read");
  assert.equal(inputs.tile.x, fine.x);
  // A globe without the members (main) is read through its drawn list.
  globe._getHeightTile = undefined;
  const mainLike = await read(pageReadDiveGateInputs);
  assert.equal(mainLike.tileList.source, "globe._renderedSurfaceTiles");
  assert.equal(mainLike.tile.level, 8);
  globe._getHeightTile = GLOBE_MEMBERS.getHeightTile;
  // The height-tile pick made unreachable: the record names the drawn tile
  // while the gate read another.
  const dead = await importMutated(DIVE_GATE_INPUTS_FILE, [
    [
      'carto !== undefined && typeof globe._getHeightTile === "function"',
      'false && carto !== undefined && typeof globe._getHeightTile === "function"',
    ],
  ]);
  const mutated = await read(dead.pageReadDiveGateInputs);
  assert.equal(mutated.tile.level, 8);
  assert.notEqual(mutated.tileList.source, "globe._getHeightTile");
});

// INERTNESS MUTANTS - each makes the clause unreachable and asserts the key case changes.

test("mutant: the plateau test unreachable removes the plateau from the heights and the mask", async () => {
  const plateaus = [
    { id: "p", ...CAMERA_A, radiusMeters: 2000, heightAboveBaseMeters: 34 },
  ];
  const spec = {
    kind: "synthetic",
    base: "flat",
    heightMeters: -20,
    plateaus,
    ownWaterMask: "water-except-plateaus",
  };
  const centre = async (mod) => {
    const { provider } = await install(spec, CAMERA_A, { mod });
    const tile = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, 11);
    const heights = tile.data._buffer;
    return {
      max: Math.max(...heights),
      zeros: tile.data.waterMask.filter((v) => v === 0).length,
    };
  };
  const real = await centre(lib);
  assert.equal(real.max, 14);
  assert.ok(real.zeros > 0);
  const mutated = await importMutated(LIB_FILE, [
    [
      "if (distanceMeters <= p.radiusMeters) {",
      "if (false && distanceMeters <= p.radiusMeters) {",
    ],
  ]);
  const dead = await centre(mutated);
  assert.equal(dead.max, -20);
  assert.equal(dead.zeros, 0);
});

test("mutant: a child mask that is always 15 breaks the maxLevel case", async () => {
  const probe = async (mod) => {
    const { provider } = await install(
      { ...GEOID_SEA, maxLevel: 5 },
      CAMERA_A,
      { mod },
    );
    const tile = await tileAt(provider, CAMERA_A.lon, CAMERA_A.lat, 5);
    return tile.data.isChildAvailable(tile.x, tile.y, tile.x * 2, tile.y * 2);
  };
  assert.equal(await probe(lib), false);
  const mutated = await importMutated(LIB_FILE, [
    [
      "childTileMask: hasLimit ? (level < maxLevel ? 15 : 0) : 15,",
      "childTileMask: 15,",
    ],
  ]);
  assert.equal(await probe(mutated), true);
});

test("mutant: a receipt whose tolerance check is always true passes the 1 m error", async () => {
  const { provider } = await install(GEOID_SEA, CAMERA_A);
  const sample = await deliveredSample(provider, CAMERA_A);
  const verdictFor = (mod) =>
    withGridLoader(loadsGrid, async () =>
      lib.geoidReceiptVerdict(
        "r",
        await mod.pageGeoidReceipt({
          moduleUrl: BARREL_URL,
          lon: sample.lon,
          lat: sample.lat,
          bakedMeters: sample.meters + 1,
        }),
      ),
    );
  assert.equal((await verdictFor(lib)).pass, false);
  const mutated = await importMutated(LIB_FILE, [
    ["deltaGridM <= toleranceM &&", "true &&"],
  ]);
  assert.equal((await verdictFor(mutated)).pass, true);
});

test("the page functions are self-contained", () => {
  const source = fs.readFileSync(LIB_FILE, "utf8");
  const driver =
    "\nexport async function probeDriver(page) {\n" +
    "  await page.evaluate(pageInstallSyntheticTerrain, {});\n" +
    "  await page.evaluate(pageGeoidReceipt, {});\n}\n";
  assert.deepEqual(pageScopeClosureViolations(source + driver), []);
  // Negative control: a page function reaching a module binding is reported.
  const leaky = (source + driver).replace(
    "const maskSize = 256;",
    "const maskSize = 256 + DEFAULT_HEIGHTMAP_SIZE * 0;",
  );
  assert.notEqual(leaky, source + driver);
  assert.ok(pageScopeClosureViolations(leaky).length > 0);
});
