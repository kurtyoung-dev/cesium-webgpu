// water-dive-gate-culled-tile.spec.mjs - the water dive gate reads the tile the terrain height is read from, drawn this frame or culled.
// @purpose Pin, on the real GlobeWaterDiveGate.js, the real Globe.js member Globe#_getHeightTile through which the gate reads the height's tile, the real findGlobeHeightTile.js (the one walk Globe.getHeight and the gate share) and the shipped EGM2008 grid, that the dive gate decides from the tile Globe.getHeight reads the height under the camera from whether or not this frame drew it (a camera pitched forward does not draw the ground beneath it): the plateau above a provider ocean mask is refused by the local sea-level band, the same tile gives the same answers drawn or culled for every kind of water mask, a coarse drawn tile over the camera does not outrank the finer tile under it, a deeper tile without a mesh does not decide, a camera exactly on a shared tile edge (the meridian, the equator) is answered from the height's tile when a drawn tile across the edge holds the other mask at the same level or one level finer; that on those edges the real Globe#_getHeightTile returns one of the tree's own tiles, the one the walk returns, and the real Globe.getHeight picks on that tile alone and returns its height, whether the globe has no drawn list, an empty one, a drawn list holding the tile across the edge or a coarser tile over the camera, or every tile carrying its parent, and in each of those whether the globe has a surface, the walk gives a tile, the z-axis intersection of the surface normal is defined (a unit sphere is not) and the pick hits or misses (on a miss getHeight picks on the walk's tile alone and returns undefined; with no walked tile the member and getHeight return undefined and nothing is picked; where the intersection is undefined the bounding region is read from the walk's tile alone); that the walk sends a point on a shared edge to the first child in south-west, south-east, north-west, north-east order, takes a lone north-east child without testing it, keeps the deepest tile with a rendered mesh, and gives undefined without a mesh or outside every level-zero tile; and that each clause made unreachable or reordered turns its own case red.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/water-dive-gate-culled-tile.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");
const CORE_DIR = path.join(ENGINE_SRC, "Core");
const CORE_PACKAGE_SRC = path.join(ROOT, "packages/core/Source");
const GATE_FILE = path.join(ENGINE_SRC, "Scene/GlobeWaterDiveGate.js");
const WALK_FILE = path.join(ENGINE_SRC, "Scene/findGlobeHeightTile.js");
const GLOBE_FILE = path.join(ENGINE_SRC, "Scene/Globe.js");
const EGM2008_ASSET = path.join(ENGINE_SRC, "Assets/Geoid/egm2008-0p5deg.i16");
const RAD = Math.PI / 180.0;

// The plateau rig of the dive-gate Edge rows: the geoid sea about 103.5 m below
// the ellipsoid, no FFT ocean, a provider ocean mask on the ground.
const LON = 78.017977 * RAD;
const LAT = 2.0 * RAD;
const DEPTH = 17;
const MESH = Object.freeze({ mesh: "rendered" });

// The anchors the inertness mutants rewrite in GlobeWaterDiveGate.js: the
// height's tile decides, and the drawn tiles are searched only without it.
const WALK_REACHED = "if (defined(heightTile)) {";
const DRAWN_ONLY_WITHOUT_IT = "} else if (hasDrawnTiles) {";
const DRAWN_BEST_LEVEL = "let bestLevel = -1;";
// The anchors in findGlobeHeightTile.js: the mesh test in the descent and
// after it, the child order, the level-zero lookup and its miss.
const MESH_REQUIRED =
  "defined(tile.data) &&\n      defined(tile.data.renderedMesh)";
const MESH_AT_THE_END =
  "!defined(tile) ||\n    !defined(tile.data) ||\n    !defined(tile.data.renderedMesh)";
const CHILD_ORDER = [
  "tileIfContainsCartographic(tile._southwestChild, cartographic) ||",
  "      tileIfContainsCartographic(tile._southeastChild, cartographic) ||",
  "      tileIfContainsCartographic(tile._northwestChild, cartographic) ||",
  "      tile._northeastChild;",
].join("\n");
const NORTH_FIRST = [
  "tileIfContainsCartographic(tile._northwestChild, cartographic) ||",
  "      tileIfContainsCartographic(tile._northeastChild, cartographic) ||",
  "      tileIfContainsCartographic(tile._southwestChild, cartographic) ||",
  "      tile._southeastChild;",
].join("\n");
const LEVEL_ZERO_PICK = "tile = levelZeroTiles[i];";
const OUTSIDE_EVERY_LEVEL_ZERO_TILE = "if (i >= length) {";
const NORTH_EAST_UNTESTED = "tile._northeastChild;";
// The anchors in Globe.js: the member that hands the gate the height's tile,
// and Globe.getHeight's call of the walk.
const MEMBER_CALL =
  "return findGlobeHeightTile(this._surface?._levelZeroTiles, cartographic);";
const GET_HEIGHT_LEVEL_ZERO_TILES = "this._surface._levelZeroTiles,";

async function loadRealGrid() {
  const { default: GeoidUndulationGrid } = await import(
    pathToFileURL(path.join(CORE_DIR, "GeoidUndulationGrid.js")).href
  );
  const { default: Ellipsoid } = await import(
    pathToFileURL(path.join(CORE_PACKAGE_SRC, "Ellipsoid.js")).href
  );
  const asset = fs.readFileSync(EGM2008_ASSET);
  const grid = new GeoidUndulationGrid(
    asset.buffer.slice(asset.byteOffset, asset.byteOffset + asset.byteLength),
  );
  return { GeoidUndulationGrid, Ellipsoid, grid };
}

async function withRealGrid(check) {
  const { GeoidUndulationGrid, Ellipsoid, grid } = await loadRealGrid();
  GeoidUndulationGrid.setEgm2008ForTesting(grid);
  try {
    const N = grid.sample(LON, LAT);
    assert.ok(
      N < -100 && N > -107,
      `EGM2008 at (78, 2) is about -103.5 m, got ${N}`,
    );
    return await check({ N, ellipsoid: Ellipsoid.WGS84 });
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
}

// The same grid at another place: N is whatever the grid holds there.
async function withRealGridAt(lon, lat, check) {
  const { GeoidUndulationGrid, Ellipsoid, grid } = await loadRealGrid();
  GeoidUndulationGrid.setEgm2008ForTesting(grid);
  try {
    const N = grid.sample(lon, lat);
    assert.ok(Number.isFinite(N), `EGM2008 has a value at the pose, got ${N}`);
    return await check({ N, ellipsoid: Ellipsoid.WGS84 });
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
}

// The two level-zero tiles of the geographic tiling scheme and, under the one
// that holds the point, all four children at every level down to `depth`. Only
// the child on the point's path continues; its three siblings carry a mesh and
// an all-land mask, so a walk that left the path would read dry land.
function quadtreeTo(lon, lat, depth) {
  const westRoot = {
    level: 0,
    rectangle: {
      west: -Math.PI,
      south: -Math.PI / 2,
      east: 0,
      north: Math.PI / 2,
    },
    data: undefined,
  };
  const eastRoot = {
    level: 0,
    rectangle: {
      west: 0,
      south: -Math.PI / 2,
      east: Math.PI,
      north: Math.PI / 2,
    },
    data: undefined,
  };
  let tile = lon < 0 ? westRoot : eastRoot;
  const pathTiles = [tile];
  for (let level = 1; level <= depth; level++) {
    const r = tile.rectangle;
    const midLon = (r.west + r.east) / 2;
    const midLat = (r.south + r.north) / 2;
    let next;
    for (const north of [false, true]) {
      for (const east of [false, true]) {
        const child = {
          level,
          rectangle: {
            west: east ? midLon : r.west,
            east: east ? r.east : midLon,
            south: north ? midLat : r.south,
            north: north ? r.north : midLat,
          },
          data: dryLand(),
        };
        tile[`_${north ? "north" : "south"}${east ? "east" : "west"}Child`] =
          child;
        if (north === lat >= midLat && east === lon >= midLon) {
          child.data = undefined;
          next = child;
        }
      }
    }
    tile = next;
    pathTiles.push(tile);
  }
  return { levelZeroTiles: [westRoot, eastRoot], path: pathTiles };
}

// A drawn tile at the same level just north of `tile`: the ground the pitched
// camera looks at, which never contains the camera.
function tileAhead(tile) {
  const r = tile.rectangle;
  const height = r.north - r.south;
  return {
    level: tile.level,
    rectangle: {
      west: r.west,
      east: r.east,
      south: r.north + height * 1e-3,
      north: r.north + height,
    },
    data: providerOcean(),
  };
}

// The texel (north row first) of a size x size mask over `rect` that holds the point.
function texelOf(rect, lon, lat, size) {
  const u = (lon - rect.west) / (rect.east - rect.west);
  const vNorth = 1.0 - (lat - rect.south) / (rect.north - rect.south);
  const col = Math.min(size - 1, Math.max(0, Math.floor(u * size)));
  const row = Math.min(size - 1, Math.max(0, Math.floor(vNorth * size)));
  return row * size + col;
}

// A 4 x 4 mask whose texel under the point is `under` and every other texel the opposite.
function maskWithTexelUnder(rect, under) {
  const mask = new Uint8Array(16).fill(under === 0 ? 255 : 0);
  mask[texelOf(rect, LON, LAT, 4)] = under;
  return mask;
}

function dryLand() {
  return {
    renderedMesh: MESH,
    _waterMaskEvaluated: true,
    _waterMaskFromProvider: true,
    _generatedWaterMask: new Uint8Array([0]),
  };
}

// A provider ocean mask: one byte, all water, drawn with the shared all-water texture.
function providerOcean() {
  const mask = new Uint8Array([255]);
  mask._hasOceanWater = true;
  return {
    renderedMesh: MESH,
    waterMaskTexture: { referenceCount: 1 },
    _waterMaskEvaluated: true,
    _waterMaskFromProvider: true,
    _generatedWaterMask: mask,
  };
}

// The kinds of water mask a tile under the camera can hold, each built for the
// tile's own rectangle (and, for an upsampled tile, its real ancestor's).
const KINDS = {
  "provider ocean": () => providerOcean(),
  // A dry texel under the camera at a coast: the provider mask is water on every
  // other texel, the sea the pitched camera looks at.
  "coast, dry texel under the camera": (tile) => {
    const mask = maskWithTexelUnder(tile.rectangle, 0);
    mask._hasOceanWater = true;
    return {
      renderedMesh: MESH,
      waterMaskTexture: {
        _webgpuSource: {
          width: 4,
          height: 4,
          arrayBufferView: mask,
          waterProviderMask: true,
        },
      },
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: true,
      _generatedWaterMask: mask,
    };
  },
  // An upsampled tile adopting its real ancestor's terrain mask texture through
  // waterMaskTranslationAndScale (as GlobeSurfaceTile computes it).
  "upsampled, ancestor water under the camera": (tile, ancestor) =>
    upsampledAdopting(tile, ancestor, 255),
  "upsampled, ancestor dry under the camera": (tile, ancestor) =>
    upsampledAdopting(tile, ancestor, 0),
  // Streamed terrain that carries its own mask (not the provider's).
  "terrain-own mask": (tile) => {
    const mask = maskWithTexelUnder(tile.rectangle, 255);
    return {
      renderedMesh: MESH,
      terrainData: { waterMask: mask },
      waterMaskTexture: {
        _webgpuSource: {
          width: 4,
          height: 4,
          arrayBufferView: mask,
          waterProviderMask: false,
        },
      },
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: false,
    };
  },
  // A provider mask from an earlier provider epoch whose upgrade has not run:
  // the gate reads the mask the tile holds.
  "provider ocean, upgrade pending (earlier epoch held)": () => ({
    ...providerOcean(),
    _waterMaskProviderReady: true,
    _waterMaskProviderEpoch: 1,
  }),
  // A provider mask still being generated: the texture was released and nothing
  // is evaluated yet.
  "provider mask pending (nothing held)": () => ({
    renderedMesh: MESH,
    waterMaskTexture: undefined,
    _waterMaskEvaluated: false,
    _waterMaskPendingAsync: true,
    _waterMaskFromProvider: false,
    _generatedWaterMask: undefined,
  }),
};

function upsampledAdopting(tile, ancestor, under) {
  const src = ancestor.rectangle;
  const r = tile.rectangle;
  const mask = maskWithTexelUnder(src, under);
  return {
    renderedMesh: MESH,
    terrainData: { waterMask: undefined, wasCreatedByUpsampling: () => true },
    waterMaskTexture: {
      _webgpuSource: {
        width: 4,
        height: 4,
        arrayBufferView: mask,
        waterProviderMask: false,
      },
    },
    waterMaskTranslationAndScale: {
      x: (r.west - src.west) / (src.east - src.west),
      y: (r.south - src.south) / (src.north - src.south),
      z: (r.east - r.west) / (src.east - src.west),
      w: (r.north - r.south) / (src.north - src.south),
    },
    _waterMaskEvaluated: false,
    _waterMaskFromProvider: false,
  };
}

// The facade fields the gate reads, at the values the real GlobeWater gives
// them with collision disabled; `drawn` is this frame's drawn tile list. The
// globe's `_getHeightTile` is the member of the real Globe.prototype, from
// Globe.js bundled with the real walk (or a mutant of either), never a copy.
function makeFacade({
  N,
  ellipsoid,
  levelZeroTiles,
  drawn,
  member,
  oceanOn = false,
  camera = { longitude: LON, latitude: LAT },
}) {
  assert.equal(
    typeof member,
    "function",
    "the facade's globe needs Globe#_getHeightTile",
  );
  return {
    _disableWaterCollision: true,
    _diveDepthMeters: 0.0,
    _geoidLoadRequested: false,
    _ocean: oceanOn
      ? { _enabled: true, verticalDatum: "GEOID", tideEnabled: false }
      : undefined,
    _scene: {
      camera: {
        positionCartographic: {
          longitude: camera.longitude,
          latitude: camera.latitude,
          height: N + 120,
        },
      },
      frameState: { time: { dayNumber: 2461213, secondsOfDay: 23400 } },
    },
    _globe: {
      _renderedSurfaceTiles: drawn,
      _surface: { _levelZeroTiles: levelZeroTiles },
      _getHeightTile: member,
      terrainProvider: { hasWaterMask: false },
      ellipsoid,
    },
  };
}

// The heights each kind is read at, above the geoid sea N, and two absolute ones.
const OFFSETS = [-10, 0, 12, 20, 34, 100];
const ABSOLUTE = [150];
// The full sweep of the drawn-or-culled comparison, at both dive states.
const SWEEP = [];
for (let h = -40; h <= 120; h += 2) {
  SWEEP.push(h);
}

function answers(gate, facade, N, depth) {
  facade._diveDepthMeters = depth;
  return [
    ...OFFSETS.map((dh) => gate.evaluateDiveAtSurfaceHeight(facade, N + dh)),
    ...ABSOLUTE.map((h) => gate.evaluateDiveAtSurfaceHeight(facade, h)),
  ];
}

// Expected answers at OFFSETS then ABSOLUTE, no dive in progress. N is about
// -103.5 m, so N - 10 lies outside the 110 m band and N + 100 inside it.
// BAND: the 15 m band around local sea level. BAND_110: main's |h| <= 110 m.
// TERRAIN: a terrain-supplied water texel, allowed within 110 m and otherwise
// held to the sea-level band (so N - 10 is allowed by the band).
const BAND = [true, true, true, false, false, false, false];
const NONE = [false, false, false, false, false, false, false];
const BAND_110 = [false, true, true, true, true, true, false];
const TERRAIN = [true, true, true, true, true, true, false];
const EXPECTED = {
  "provider ocean": { off: BAND, on: BAND },
  "coast, dry texel under the camera": { off: NONE, on: NONE },
  "upsampled, ancestor water under the camera": { off: TERRAIN, on: TERRAIN },
  "upsampled, ancestor dry under the camera": { off: NONE, on: NONE },
  "terrain-own mask": { off: TERRAIN, on: TERRAIN },
  "provider ocean, upgrade pending (earlier epoch held)": {
    off: BAND,
    on: BAND,
  },
  "provider mask pending (nothing held)": { off: BAND_110, on: BAND },
};

async function checkPlateauFromTheCulledTile({ gate, member }) {
  await withRealGrid(({ N, ellipsoid }) => {
    const { levelZeroTiles, path: tiles } = quadtreeTo(LON, LAT, DEPTH);
    const under = tiles[DEPTH];
    under.data = providerOcean();
    for (const drawn of [[tileAhead(under)], [], undefined]) {
      const facade = makeFacade({
        N,
        ellipsoid,
        levelZeroTiles,
        drawn,
        member,
      });
      const what =
        drawn === undefined
          ? "no drawn list"
          : `${drawn.length} drawn tile(s) ahead`;
      const at = (h) => gate.evaluateDiveAtSurfaceHeight(facade, h);
      assert.equal(
        at(N + 34),
        false,
        `${what}: the plateau 34 m above the geoid sea is refused (15 m band, not 110 m)`,
      );
      assert.equal(
        at(N + 20),
        false,
        `${what}: 20 m above the sea with no dive is refused`,
      );
      assert.equal(at(N), true, `${what}: the sea itself is allowed`);
      facade._diveDepthMeters = 2.5;
      assert.equal(
        at(N + 20),
        true,
        `${what}: a dive in progress keeps the 25 m band`,
      );
      assert.equal(
        at(N + 34),
        false,
        `${what}: 34 m is refused even in a dive`,
      );
    }
  });
}

async function checkSameAnswersDrawnOrCulled({ gate, member }) {
  await withRealGrid(({ N, ellipsoid }) => {
    for (const [kind, build] of Object.entries(KINDS)) {
      for (const oceanOn of [false, true]) {
        const { levelZeroTiles, path: tiles } = quadtreeTo(LON, LAT, DEPTH);
        const under = tiles[DEPTH];
        under.data = build(under, tiles[DEPTH - 3]);
        const say = (text) =>
          `${kind}, FFT ocean ${oceanOn ? "on" : "off"}: ${text}`;
        const drawnFacade = makeFacade({
          N,
          ellipsoid,
          levelZeroTiles,
          drawn: [under],
          member,
          oceanOn,
        });
        const culledFacade = makeFacade({
          N,
          ellipsoid,
          levelZeroTiles,
          drawn: [tileAhead(under)],
          member,
          oceanOn,
        });
        assert.deepEqual(
          answers(gate, drawnFacade, N, 0.0),
          EXPECTED[kind][oceanOn ? "on" : "off"],
          say("the drawn tile's answers"),
        );
        for (const depth of [0.0, 2.5]) {
          drawnFacade._diveDepthMeters = depth;
          culledFacade._diveDepthMeters = depth;
          const drawnSweep = SWEEP.map((dh) =>
            gate.evaluateDiveAtSurfaceHeight(drawnFacade, N + dh),
          );
          const culledSweep = SWEEP.map((dh) =>
            gate.evaluateDiveAtSurfaceHeight(culledFacade, N + dh),
          );
          assert.deepEqual(
            culledSweep,
            drawnSweep,
            say(
              `culled, the tile gives the answers it gives drawn (dive depth ${depth} m)`,
            ),
          );
        }
      }
    }
  });
}

async function checkFinerTileUnderTheCameraDecides({ gate, member }) {
  await withRealGrid(({ N, ellipsoid }) => {
    // A coarse tile over the camera is drawn (its finer children are still
    // loading); the finer culled tile under the camera holds a dry coast texel.
    const coarse = quadtreeTo(LON, LAT, 15);
    coarse.path[6].data = providerOcean();
    coarse.path[15].data = KINDS["coast, dry texel under the camera"](
      coarse.path[15],
    );
    const coarseDrawn = makeFacade({
      N,
      ellipsoid,
      levelZeroTiles: coarse.levelZeroTiles,
      drawn: [coarse.path[6]],
      member,
    });
    assert.equal(
      gate.evaluateDiveAtSurfaceHeight(coarseDrawn, N),
      false,
      "a coarse drawn ocean tile over the camera does not outrank the finer culled tile's dry texel",
    );
    // With no finer tile holding a mesh, the drawn coarse tile decides.
    coarse.path[15].data = undefined;
    assert.equal(
      gate.evaluateDiveAtSurfaceHeight(coarseDrawn, N),
      true,
      "with nothing finer under the camera the drawn coarse ocean tile decides",
    );

    // The deepest tile with a rendered MESH decides (the height's tile): a deeper
    // tile on the path whose terrain has arrived but has no mesh yet does not.
    const deep = quadtreeTo(LON, LAT, DEPTH);
    deep.path[15].data = providerOcean();
    deep.path[DEPTH].data = {
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: true,
      _generatedWaterMask: new Uint8Array([0]),
    };
    const meshless = makeFacade({
      N,
      ellipsoid,
      levelZeroTiles: deep.levelZeroTiles,
      drawn: [tileAhead(deep.path[15])],
      member,
    });
    assert.equal(
      gate.evaluateDiveAtSurfaceHeight(meshless, N),
      true,
      "a deeper tile without a rendered mesh does not decide",
    );
  });
}

// ---------------------------------------------------------------------------
// A camera exactly on a shared tile edge.
// ---------------------------------------------------------------------------

// The two level-zero tiles of the geographic tiling scheme; `fill` gives every
// tile its data as it is made.
function makeLevelZeroTiles(fill) {
  return [
    { west: -Math.PI, east: 0 },
    { west: 0, east: Math.PI },
  ].map(({ west, east }) => ({
    level: 0,
    rectangle: { west, south: -Math.PI / 2, east, north: Math.PI / 2 },
    data: fill(),
  }));
}

// Gives `tile` its four children once, as the quadtree makes them together.
function ensureChildren(tile, fill) {
  if (tile._southwestChild !== undefined) {
    return;
  }
  const r = tile.rectangle;
  const midLon = (r.west + r.east) / 2;
  const midLat = (r.south + r.north) / 2;
  for (const north of [false, true]) {
    for (const east of [false, true]) {
      tile[`_${north ? "north" : "south"}${east ? "east" : "west"}Child`] = {
        level: tile.level + 1,
        rectangle: {
          west: east ? midLon : r.west,
          east: east ? r.east : midLon,
          south: north ? midLat : r.south,
          north: north ? r.north : midLat,
        },
        data: fill(),
      };
    }
  }
}

// The quadtree path to a point down to `depth`, chosen by geometry alone, never
// by the walk. A point on an edge goes to the side `ties` names: with neither
// `east` nor `north` it is the side the height's walk takes (the first
// level-zero tile, then south before north and west before east, the order
// south-west, south-east, north-west, north-east); the tile across an edge
// takes the other side.
function pathTo(levelZeroTiles, carto, depth, ties, fill) {
  const { longitude: lon, latitude: lat } = carto;
  let tile = (ties.east ? lon >= 0 : lon > 0)
    ? levelZeroTiles[1]
    : levelZeroTiles[0];
  const tiles = [tile];
  for (let level = 1; level <= depth; level++) {
    ensureChildren(tile, fill);
    const r = tile.rectangle;
    const midLon = (r.west + r.east) / 2;
    const midLat = (r.south + r.north) / 2;
    const east = ties.east ? lon >= midLon : lon > midLon;
    const north = ties.north ? lat >= midLat : lat > midLat;
    tile = tile[`_${north ? "north" : "south"}${east ? "east" : "west"}Child`];
    tiles.push(tile);
  }
  return tiles;
}

const EDGE_DEPTH = 17;
// Cartesian3.fromDegrees(0, 5.6, 500) has longitude exactly 0: the edge between
// the two level-zero tiles and between every pair of tiles beside the meridian
// (where the meridian crosses the coast at Tema). fromDegrees(5.6, 0, 500) has
// latitude exactly 0: the south-north edge between the level-one tiles of a
// level-zero tile and between every pair of tiles beside the equator below
// them, where the walk's child order decides.
const EDGES = {
  meridian: {
    name: "the meridian (camera at fromDegrees(0, 5.6, 500))",
    degrees: [0, 5.6],
    on: "longitude",
    across: { east: true, north: false },
  },
  equator: {
    name: "the equator (camera at fromDegrees(5.6, 0, 500))",
    degrees: [5.6, 0],
    on: "latitude",
    across: { east: false, north: true },
  },
};

async function edgePose([lonDegrees, latDegrees]) {
  const { default: Cartesian3 } = await import(
    pathToFileURL(path.join(CORE_PACKAGE_SRC, "Cartesian3.js")).href
  );
  const { default: Ellipsoid } = await import(
    pathToFileURL(path.join(CORE_PACKAGE_SRC, "Ellipsoid.js")).href
  );
  return Ellipsoid.WGS84.cartesianToCartographic(
    Cartesian3.fromDegrees(lonDegrees, latDegrees, 500),
  );
}

const EDGE_MASKS = { ocean: providerOcean, dry: dryLand };

// The height's tile holds one mask and a drawn tile across the edge the other,
// at the same level or one level finer. Every other tile with a mesh (the
// height path's ancestors, every sibling, the tile across and its ancestors)
// holds the other mask too, so reading any tile but the height's flips the
// answer. Both ways round: ocean under the camera allows at the sea, dry land
// refuses.
async function checkTheHeightTileDecidesOnAnEdge(
  { gate, walk, member },
  edgeKey,
  finer,
) {
  const edge = EDGES[edgeKey];
  const pose = await edgePose(edge.degrees);
  assert.equal(
    pose[edge.on],
    0,
    `${edge.name}: the camera lies exactly on the edge (${edge.on} 0)`,
  );
  await withRealGridAt(pose.longitude, pose.latitude, ({ N, ellipsoid }) => {
    for (const [under, across, allowed] of [
      ["ocean", "dry", true],
      ["dry", "ocean", false],
    ]) {
      const say = (text) =>
        `${edge.name}, ${under} under the camera, ${across} in the drawn tile across the edge ${finer ? "one level finer" : "at the same level"}: ${text}`;
      const fill = EDGE_MASKS[across];
      const levelZeroTiles = makeLevelZeroTiles(fill);
      const heightTile = pathTo(
        levelZeroTiles,
        pose,
        EDGE_DEPTH,
        { east: false, north: false },
        fill,
      )[EDGE_DEPTH];
      const acrossTile = pathTo(
        levelZeroTiles,
        pose,
        EDGE_DEPTH + (finer ? 1 : 0),
        edge.across,
        fill,
      ).at(-1);
      heightTile.data = EDGE_MASKS[under]();
      assert.notEqual(acrossTile, heightTile, say("two different tiles"));
      for (const tile of [heightTile, acrossTile]) {
        const r = tile.rectangle;
        assert.ok(
          pose.longitude >= r.west &&
            pose.longitude <= r.east &&
            pose.latitude >= r.south &&
            pose.latitude <= r.north,
          say(`the level-${tile.level} tile holds the camera on its edge`),
        );
      }
      const facade = makeFacade({
        N,
        ellipsoid,
        levelZeroTiles,
        drawn: [acrossTile],
        member,
        camera: pose,
      });
      assert.equal(
        gate.evaluateDiveAtSurfaceHeight(facade, N),
        allowed,
        say(
          `the gate answers from the tile the height is read from (${allowed ? "allow" : "refuse"} at the sea)`,
        ),
      );
      assert.equal(
        walk(levelZeroTiles, facade._scene.camera.positionCartographic),
        heightTile,
        say("the height's walk reaches the tile on the first side of the edge"),
      );
    }
  });
}

const onTheEdge = (edgeKey, finer) => (rig) =>
  checkTheHeightTileDecidesOnAnEdge(rig, edgeKey, finer);

// ---------------------------------------------------------------------------
// The real Globe on the same edges: its member and Globe.getHeight.
// ---------------------------------------------------------------------------

// Every tile of a tree made of the raw child fields.
function tilesOfTree(levelZeroTiles) {
  const tiles = new Set();
  const pending = [...levelZeroTiles];
  while (pending.length > 0) {
    const tile = pending.pop();
    tiles.add(tile);
    for (const field of [
      "_southwestChild",
      "_southeastChild",
      "_northwestChild",
      "_northeastChild",
    ]) {
      if (tile[field] !== undefined) {
        pending.push(tile[field]);
      }
    }
  }
  return tiles;
}

// The class: everything the real Globe#_getHeightTile and Globe.getHeight could
// consult besides the walk. A real globe's surface carries the tiles drawn this
// frame (read through the getter Globe#_renderedSurfaceTiles) and every built
// tile carries its parent; a member or getHeight that preferred a drawn tile or
// took a parent would answer from another tile than the walk's. One row per
// shape of globe, crossed with the edges, the tile across at the same level and
// one level finer, and every decision the two take outside the walk (GLOBE_FRAMES:
// a surface or none, a walked tile or none, the z-axis intersection defined or
// not, the pick hitting or missing), gives the table REAL_GLOBE_CASES; one loop
// asserts it.
// `drawn` makes the surface's drawn list from the world (undefined: the surface
// has no drawn list at all); `parents` gives every built tile its `parent`.
const COARSE_LEVEL = 8;
const GLOBE_SHAPES = [
  {
    key: "plain",
    name: "a globe with no drawn list",
    drawn: () => undefined,
  },
  {
    key: "empty",
    name: "a globe whose drawn list is empty",
    drawn: () => [],
  },
  {
    key: "across",
    name: "a globe whose drawn list holds the meshed tile across the edge",
    drawn: ({ acrossTile }) => [acrossTile],
  },
  {
    key: "coarse",
    name: "a globe whose drawn list holds a coarser tile over the camera",
    drawn: ({ coarseTile }) => [coarseTile],
  },
  {
    key: "coarse-across",
    name: "a globe whose drawn list holds a coarser tile on the far side of the edge over the camera",
    drawn: ({ coarseAcrossTile }) => [coarseAcrossTile],
  },
  {
    key: "parents",
    name: "a globe whose every built tile carries its parent",
    drawn: () => undefined,
    parents: true,
  },
];
const DRAWN_SHAPE_KEYS = ["across", "coarse", "coarse-across"];
// The decisions the real member and the real getHeight take outside the walk,
// each entered both ways: the globe has a surface or none (the member); the walk
// gives a tile or none; the z-axis intersection of the surface normal is defined
// (the WGS84 ellipsoid) or not (a unit sphere, where getHeight reads the
// bounding region of the walk's tile); the pick on the walk's tile hits or
// misses. `walk` is whether the walk gives a tile (otherwise no tile on the
// height path has a mesh, while the tiles across the edge do); `pick` is what
// the pick on the walk's tile does; `unit` puts the tiling scheme on a unit
// sphere; `surface: false` is a globe with no surface.
const GLOBE_FRAMES = [
  {
    key: "hit",
    name: "the walk gives a tile and the pick on it hits",
    surface: true,
    walk: true,
    pick: "hit",
    unit: false,
  },
  {
    key: "miss",
    name: "the walk gives a tile and the pick on it misses",
    surface: true,
    walk: true,
    pick: "miss",
    unit: false,
  },
  {
    key: "hit-unit",
    name: "on a unit sphere (no z-axis intersection) the walk gives a tile and the pick on it hits",
    surface: true,
    walk: true,
    pick: "hit",
    unit: true,
  },
  {
    key: "miss-unit",
    name: "on a unit sphere (no z-axis intersection) the walk gives a tile and the pick on it misses",
    surface: true,
    walk: true,
    pick: "miss",
    unit: true,
  },
  {
    key: "none",
    name: "no tile on the path has a mesh",
    surface: true,
    walk: false,
    unit: false,
  },
  {
    key: "none-unit",
    name: "on a unit sphere no tile on the path has a mesh",
    surface: true,
    walk: false,
    unit: true,
  },
  {
    key: "no-surface",
    name: "the globe has no surface",
    surface: false,
  },
];
// A case exists for a frame and a shape unless the pair contradicts itself: a
// globe with no surface has no drawn list or parents, and a drawn tile on the
// height path that has a mesh is a tile the walk would give.
const frameHoldsShape = (frame, shape) =>
  frame.surface ? frame.walk || shape.key !== "coarse" : shape.key === "plain";
const REAL_GLOBE_CASES = Object.keys(EDGES).flatMap((edgeKey) =>
  [false, true].flatMap((finer) =>
    GLOBE_FRAMES.flatMap((frame) =>
      GLOBE_SHAPES.filter(
        (shape) => frameHoldsShape(frame, shape) && (frame.surface || !finer),
      ).map((shape) => ({ edgeKey, finer, frame, shape })),
    ),
  ),
);

// Gives every tile of a tree made of the raw child fields its `parent`, as a
// quadtree tile has it (undefined for a level-zero tile).
function giveParents(levelZeroTiles) {
  for (const tile of tilesOfTree(levelZeroTiles)) {
    for (const field of [
      "_southwestChild",
      "_southeastChild",
      "_northwestChild",
      "_northeastChild",
    ]) {
      if (tile[field] !== undefined) {
        tile[field].parent = tile;
      }
    }
  }
  for (const root of levelZeroTiles) {
    root.parent = undefined;
  }
}

// A quadtree tile's public child getters (and `children`) create the child they
// are asked for. Every tile of the tree gets them here as getters that record
// the read in `reads` and hand back the raw field, so a member or getHeight that
// goes through one fails an assertion naming it instead of throwing.
const CREATING_GETTERS = [
  "southwestChild",
  "southeastChild",
  "northwestChild",
  "northeastChild",
  "children",
];
function recordCreatingGetters(levelZeroTiles, reads) {
  for (const tile of tilesOfTree(levelZeroTiles)) {
    for (const name of CREATING_GETTERS) {
      Object.defineProperty(tile, name, {
        configurable: true,
        get() {
          reads.push(name);
          return name === "children" ? undefined : tile[`_${name}`];
        },
      });
    }
  }
}

// The edge worlds again, every tile with a mesh (but where the case's frame says
// no tile on the height path has one) and a terrain pick that records which tile
// it was called on and returns the camera's point at a height of 1000 m plus
// that tile's id (or misses, on the walk's tile, where the frame says so). Every
// tile's bounding region is a getter that records which tile it was read from.
// The real Globe.prototype members run on a globe made from Globe.prototype, so
// the real _renderedSurfaceTiles getter runs over a surface that carries the
// quadtree, the tiling scheme Globe.getHeight reads and the drawn list the
// case's shape names. What Globe#_getHeightTile returns must be one of the
// tree's own tile objects, or undefined where the walk gives none: a bundle that
// stubbed the walk would return a Proxy, which the gate reads as an evaluated
// water texel.
async function checkTheRealGlobeCase(
  { Globe, walk, Ellipsoid, Cartesian3 },
  { edgeKey, finer, frame, shape },
) {
  const edge = EDGES[edgeKey];
  const pose = await edgePose(edge.degrees);
  const say = (text) =>
    `${edge.name}, the tile across the edge ${finer ? "one level finer" : "at the same level"}, ${frame.name}, ${shape.name}: ${text}`;
  assert.equal(
    pose[edge.on],
    0,
    say(`the camera lies exactly on the edge (${edge.on} 0)`),
  );
  const globe = Object.create(Globe.prototype);
  if (!frame.surface) {
    globe._surface = undefined;
    let noSurfaceTile;
    try {
      noSurfaceTile = Globe.prototype._getHeightTile.call(globe, pose);
    } catch (error) {
      assert.fail(
        say(
          `Globe#_getHeightTile (real Globe.js) does not throw without a surface (threw ${error.name})`,
        ),
      );
    }
    assert.ok(
      noSurfaceTile === undefined,
      say(
        "Globe#_getHeightTile (real Globe.js) returns undefined without a surface",
      ),
    );
    return;
  }
  const tilingEllipsoid = frame.unit ? Ellipsoid.UNIT_SPHERE : Ellipsoid.WGS84;
  const picked = [];
  const regionReads = [];
  const missing = new Set();
  let serial = 0;
  const fill = () => {
    const id = ++serial;
    return {
      renderedMesh: MESH,
      id,
      get tileBoundingRegion() {
        regionReads.push(id);
        return { minimumHeight: -20000 };
      },
      pick(ray, mode, projection, cullBackFaces, result) {
        picked.push(id);
        if (missing.has(id)) {
          return undefined;
        }
        return Cartesian3.fromRadians(
          pose.longitude,
          pose.latitude,
          1000 + id,
          tilingEllipsoid,
          result,
        );
      },
    };
  };
  const levelZeroTiles = makeLevelZeroTiles(fill);
  const heightPath = pathTo(
    levelZeroTiles,
    pose,
    EDGE_DEPTH,
    { east: false, north: false },
    fill,
  );
  const heightTile = heightPath[EDGE_DEPTH];
  const acrossTile = pathTo(
    levelZeroTiles,
    pose,
    EDGE_DEPTH + (finer ? 1 : 0),
    edge.across,
    fill,
  ).at(-1);
  assert.notEqual(acrossTile, heightTile, say("two different tiles"));
  const coarseTile = heightPath[COARSE_LEVEL];
  const coarseAcrossTile = pathTo(
    levelZeroTiles,
    pose,
    EDGE_DEPTH,
    edge.across,
    fill,
  )[COARSE_LEVEL];
  if (frame.pick === "miss") {
    missing.add(heightTile.data.id);
  }
  if (!frame.walk) {
    for (const tile of heightPath) {
      tile.data.renderedMesh = undefined;
    }
  }
  if (shape.parents) {
    giveParents(levelZeroTiles);
    assert.equal(
      heightTile.parent?.level,
      heightTile.level - 1,
      say("the height's tile carries its parent"),
    );
  }
  const reads = [];
  recordCreatingGetters(levelZeroTiles, reads);
  const drawn = shape.drawn({ acrossTile, coarseTile, coarseAcrossTile });
  for (const tile of drawn ?? []) {
    const r = tile.rectangle;
    assert.ok(
      pose.longitude >= r.west &&
        pose.longitude <= r.east &&
        pose.latitude >= r.south &&
        pose.latitude <= r.north &&
        tile.data.renderedMesh === MESH &&
        tile !== heightTile,
      say(
        "every drawn tile is meshed, covers the camera and is not the height's tile",
      ),
    );
  }
  const surface = {
    _levelZeroTiles: levelZeroTiles,
    _tileProvider: {
      tilingScheme: { projection: undefined, ellipsoid: tilingEllipsoid },
    },
  };
  if (drawn !== undefined) {
    surface._tilesToRender = drawn;
  }
  globe._surface = surface;
  assert.ok(
    globe._renderedSurfaceTiles === drawn,
    say("the real _renderedSurfaceTiles getter reads the surface's drawn list"),
  );
  const expectedTile = frame.walk ? heightTile : undefined;
  regionReads.length = 0;

  const memberTile = Globe.prototype._getHeightTile.call(globe, pose);
  assert.ok(
    !frame.walk || tilesOfTree(levelZeroTiles).has(memberTile),
    say(
      `Globe#_getHeightTile (real Globe.js) returns one of the tree's own tile objects (got ${typeof memberTile})`,
    ),
  );
  assert.deepEqual(
    reads,
    [],
    say(
      "Globe#_getHeightTile (real Globe.js) reads no creating child getter of a tile",
    ),
  );
  const walkTile = walk(levelZeroTiles, pose);
  // Identity, not deep equality: a diff of two tiles that point at their
  // parents is the whole tree.
  assert.ok(
    memberTile === walkTile,
    say(
      frame.walk
        ? "Globe#_getHeightTile (real Globe.js) returns the tile the walk returns"
        : "Globe#_getHeightTile (real Globe.js) returns undefined when the walk gives no tile",
    ),
  );
  assert.ok(
    walkTile === expectedTile,
    say(
      frame.walk
        ? "the walk returns the height path's tile, on the first side of the edge"
        : "the walk gives no tile when no tile on the path has a mesh",
    ),
  );

  picked.length = 0;
  regionReads.length = 0;
  let height;
  try {
    height = Globe.prototype.getHeight.call(globe, pose);
  } catch (error) {
    assert.fail(
      say(
        `Globe#getHeight (real Globe.js) does not throw (threw ${error.name}: ${String(error.message).split("\n")[0]})`,
      ),
    );
  }
  assert.deepEqual(
    picked,
    frame.walk ? [heightTile.data.id] : [],
    say(
      !frame.walk
        ? "Globe#getHeight (real Globe.js) picks on no tile when the walk gives none"
        : frame.pick === "miss"
          ? "Globe#getHeight (real Globe.js) picks on that same tile, and only on it, when the pick on the walk's tile misses"
          : "Globe#getHeight (real Globe.js) picks on that same tile, and only on it",
    ),
  );
  if (frame.walk && frame.pick === "hit") {
    assert.ok(
      Math.abs(height - (1000 + heightTile.data.id)) < 1e-3,
      say(
        `Globe#getHeight (real Globe.js) returns that tile's height (got ${height})`,
      ),
    );
  } else {
    assert.ok(
      height === undefined,
      say(
        `Globe#getHeight (real Globe.js) returns undefined when it has no height to read (got ${height})`,
      ),
    );
  }
  assert.deepEqual(
    [...new Set(regionReads)],
    frame.unit && frame.walk ? [heightTile.data.id] : [],
    say(
      frame.unit && frame.walk
        ? "Globe#getHeight (real Globe.js) reads the bounding region from the walk's tile and from no other"
        : "Globe#getHeight (real Globe.js) reads no bounding region while the z-axis intersection is defined or no tile is walked",
    ),
  );
  assert.deepEqual(
    reads,
    [],
    say(
      "Globe#getHeight (real Globe.js) reads no creating child getter of a tile",
    ),
  );
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The one loop over a table of cases. `reasonFor(case)` is the assertion text a
// mutant must fail the case on (the case's own message names its shape), or
// undefined when the case must stay green.
async function everyRealGlobeCase(
  rig,
  reasonFor = () => undefined,
  cases = REAL_GLOBE_CASES,
) {
  for (const c of cases) {
    const reason = reasonFor(c);
    const check = (r) => checkTheRealGlobeCase(r, c);
    if (reason === undefined) {
      await check(rig);
    } else {
      await mustTurnRed(
        check,
        rig,
        new RegExp(`${escapeRegExp(c.shape.name)}: ${reason.source}`),
      );
    }
  }
}

const casesOnTheEdge = (edgeKey) =>
  REAL_GLOBE_CASES.filter((c) => c.edgeKey === edgeKey);

// ---------------------------------------------------------------------------
// The walk Globe.getHeight and the gate share, on its own.
// ---------------------------------------------------------------------------

const meshed = () => ({ renderedMesh: MESH });
const bare = () => undefined;

// QuadtreeTile's public child getters create the child; on these mock tiles
// reading one fails, so a walk that would create a tile cannot pass.
function sealTree(levelZeroTiles) {
  const pending = [...levelZeroTiles];
  while (pending.length > 0) {
    const tile = pending.pop();
    for (const name of [
      "southwestChild",
      "southeastChild",
      "northwestChild",
      "northeastChild",
      "children",
    ]) {
      Object.defineProperty(tile, name, {
        get() {
          throw new Error(`the walk read ${name}, which creates a tile`);
        },
      });
    }
    for (const field of [
      "_southwestChild",
      "_southeastChild",
      "_northwestChild",
      "_northeastChild",
    ]) {
      if (tile[field] !== undefined) {
        pending.push(tile[field]);
      }
    }
  }
  return levelZeroTiles;
}

const reach = (walk, levelZeroTiles, longitude, latitude) =>
  walk(levelZeroTiles, { longitude, latitude, height: 0 });

function checkTheWalk(walk) {
  const roots = sealTree(makeLevelZeroTiles(meshed));
  assert.equal(
    reach(walk, roots, 0, 0.3),
    roots[0],
    "a point on the level-zero edge belongs to the first level-zero tile",
  );

  // The east level-zero tile and its four children, all with a mesh: the
  // children meet at longitude pi / 2 and latitude 0.
  const tree = makeLevelZeroTiles(meshed);
  ensureChildren(tree[1], meshed);
  sealTree(tree);
  const east = tree[1];
  const mid = Math.PI / 2;
  assert.equal(
    reach(walk, tree, mid, 0),
    east._southwestChild,
    "a corner of four children belongs to the south-west child",
  );
  assert.equal(
    reach(walk, tree, mid, -0.5),
    east._southwestChild,
    "the south-west / south-east edge belongs to the south-west child",
  );
  assert.equal(
    reach(walk, tree, 2.0, 0),
    east._southeastChild,
    "the south-east / north-east edge belongs to the south-east child",
  );
  assert.equal(
    reach(walk, tree, mid, 0.5),
    east._northwestChild,
    "the north-west / north-east edge belongs to the north-west child",
  );
  assert.equal(
    reach(walk, tree, 2.0, 0.5),
    east._northeastChild,
    "a point inside the north-east child reaches it",
  );

  // One path to (2.0, 0.5) down to level 8: meshes at levels 2 and 5, a
  // level-7 tile whose terrain arrived but has no mesh.
  const deep = makeLevelZeroTiles(bare);
  const tiles = pathTo(
    deep,
    { longitude: 2.0, latitude: 0.5 },
    8,
    { east: false, north: false },
    bare,
  );
  sealTree(deep);
  tiles[2].data = meshed();
  tiles[5].data = meshed();
  tiles[7].data = { _waterMaskEvaluated: true };
  assert.equal(
    reach(walk, deep, 2.0, 0.5),
    tiles[5],
    "the deepest tile with a rendered mesh wins, not a deeper tile without one",
  );
  tiles[2].data = undefined;
  tiles[5].data = undefined;
  assert.equal(
    reach(walk, deep, 2.0, 0.5),
    undefined,
    "a path with no rendered mesh gives undefined",
  );
  deep[1].data = meshed();
  assert.equal(
    reach(walk, deep, 2.0, 0.5),
    deep[1],
    "the level-zero tile alone with a mesh is the tile",
  );

  // A regional tiling scheme whose level-zero tiles both hold a mesh.
  const regional = sealTree(
    [
      { west: -1, east: 0 },
      { west: 0, east: 1 },
    ].map(({ west, east: e }) => ({
      level: 0,
      rectangle: { west, south: -0.5, east: e, north: 0.5 },
      data: meshed(),
    })),
  );
  assert.equal(
    reach(walk, regional, 0.5, 0.8),
    undefined,
    "a point outside every level-zero rectangle gives undefined",
  );
  assert.equal(
    reach(walk, undefined, 0.5, 0.2),
    undefined,
    "no level-zero tiles give undefined",
  );
  assert.equal(
    reach(walk, [], 0.5, 0.2),
    undefined,
    "an empty level-zero list gives undefined",
  );

  // The north-east child is the descent's last resort and is taken without
  // testing that it contains the point, as Globe.getHeight always took it: a
  // tile whose only child is a north-east child that does not contain the point
  // still descends into it, and that child (with a mesh) is the tile. The walk
  // kept this behaviour when it moved out of Globe.getHeight, on purpose.
  const lone = makeLevelZeroTiles(meshed);
  const r = lone[1].rectangle;
  const northEast = {
    level: 1,
    rectangle: {
      west: (r.west + r.east) / 2,
      east: r.east,
      south: (r.south + r.north) / 2,
      north: r.north,
    },
    data: meshed(),
  };
  lone[1]._northeastChild = northEast;
  sealTree(lone);
  assert.ok(
    !(
      0.5 >= northEast.rectangle.west &&
      0.5 <= northEast.rectangle.east &&
      -0.5 >= northEast.rectangle.south &&
      -0.5 <= northEast.rectangle.north
    ),
    "the lone north-east child does not contain the point",
  );
  assert.equal(
    reach(walk, lone, 0.5, -0.5),
    northEast,
    "a lone north-east child that does not contain the point is still the tile (the north-east child is taken untested)",
  );
}

// Applies each [anchor, replacement] pair to a source, each anchor required to
// occur exactly once (as lib/import-mutated.mjs requires).
const replaceEachOnce = (edits, file) => (source) => {
  let text = source;
  for (const [anchor, replacement] of edits) {
    const count = text.split(anchor).length - 1;
    if (count !== 1) {
      throw new Error(
        `the anchor must occur exactly once in ${file}, found ${count}: ${anchor.slice(0, 80)}`,
      );
    }
    text = text.replace(anchor, () => replacement);
  }
  return text;
};

// Globe.js bundled from the tree as globe-water-facade.spec.mjs bundles it, with
// the walk, SceneMode and Core kept real and every other import stubbed (the
// members read none of them). The bundle also exports the walk the members
// call, so the spec pins that same walk. A walk edit rewrites
// findGlobeHeightTile.js inside the bundle, so Globe#_getHeightTile and
// Globe.getHeight call the mutant; a Globe edit rewrites Globe.js.
const GLOBE_APPEND = `
import findGlobeHeightTileForSpec from "./findGlobeHeightTile.js";
import { Ellipsoid as EllipsoidForSpec } from "@cesium/core";
import { Cartesian3 as Cartesian3ForSpec } from "@cesium/core";
export {
  findGlobeHeightTileForSpec as walk,
  EllipsoidForSpec as Ellipsoid,
  Cartesian3ForSpec as Cartesian3,
};
`;

function bundleGlobe({ walkEdits, globeEdits }) {
  const source = fs.readFileSync(GLOBE_FILE, "utf8").replace(/\r\n/g, "\n");
  return bundle({
    path: GLOBE_FILE,
    source: `${source}\n${GLOBE_APPEND}\n`,
    real: ["findGlobeHeightTile", "SceneMode"],
    realDir: CORE_DIR,
    mutate:
      globeEdits === undefined
        ? undefined
        : replaceEachOnce(globeEdits, GLOBE_FILE),
    label: "Globe.js mutant",
    overrides:
      walkEdits === undefined
        ? []
        : [
            {
              basename: "findGlobeHeightTile",
              label: "findGlobeHeightTile.js mutant",
              mutate: replaceEachOnce(walkEdits, WALK_FILE),
            },
          ],
  });
}

let realGlobeBundle;

async function loadRig({ gateEdits, walkEdits, globeEdits } = {}) {
  const gate =
    gateEdits === undefined
      ? await import(pathToFileURL(GATE_FILE).href)
      : await importMutated(GATE_FILE, gateEdits);
  const globeModule =
    walkEdits === undefined && globeEdits === undefined
      ? await (realGlobeBundle ??= bundleGlobe({}))
      : await bundleGlobe({ walkEdits, globeEdits });
  const Globe = globeModule.default;
  return {
    gate,
    walk: globeModule.walk,
    member: Globe.prototype._getHeightTile,
    Globe,
    Ellipsoid: globeModule.Ellipsoid,
    Cartesian3: globeModule.Cartesian3,
  };
}

async function mustTurnRed(check, rig, reason) {
  let failure;
  try {
    await check(rig);
  } catch (error) {
    failure = error;
  }
  assert.ok(
    failure,
    "the check passed against the mutant: the clause is not pinned",
  );
  assert.equal(
    failure.code,
    "ERR_ASSERTION",
    `the mutant crashed instead of failing an assertion: ${failure}`,
  );
  assert.match(
    failure.message,
    reason,
    `the mutant failed for another reason: ${failure.message}`,
  );
}

const GATE_ANSWERS_FROM_HEIGHT_TILE =
  /the gate answers from the tile the height is read from/;

test("the plateau above a provider ocean mask is refused from the culled tile under a pitched camera (FFT ocean off), with or without drawn tiles", async () => {
  await checkPlateauFromTheCulledTile(await loadRig());
});

test("the same tile gives the same answers drawn or culled: provider ocean, coast dry texel, upsampled (water and dry), terrain-own mask, upgrade pending, mask pending; FFT ocean off and on", async () => {
  await checkSameAnswersDrawnOrCulled(await loadRig());
});

test("the finer tile under the camera decides: a coarse drawn tile does not outrank it, a deeper tile without a mesh does not decide", async () => {
  await checkFinerTileUnderTheCameraDecides(await loadRig());
});

test("a camera exactly on the meridian: the gate answers from the height's tile when the drawn tile across the edge holds the other mask, at the same level and one level finer", async () => {
  const rig = await loadRig();
  await onTheEdge("meridian", false)(rig);
  await onTheEdge("meridian", true)(rig);
});

test("a camera exactly on the equator (a south-north edge the child order decides): the gate answers from the height's tile when the drawn tile across the edge holds the other mask, at the same level and one level finer", async () => {
  const rig = await loadRig();
  await onTheEdge("equator", false)(rig);
  await onTheEdge("equator", true)(rig);
});

test("the real Globe.js on the meridian: Globe#_getHeightTile returns one of the tree's own tiles, the one the walk returns, and Globe.getHeight picks on that tile alone and returns its height, with the tile across at the same level and one level finer, on a globe with no drawn list, an empty one, one drawn tile across the edge or coarser, and every tile carrying its parent", async () => {
  await everyRealGlobeCase(
    await loadRig(),
    undefined,
    casesOnTheEdge("meridian"),
  );
});

test("the real Globe.js on the equator: Globe#_getHeightTile returns one of the tree's own tiles, the one the walk returns, and Globe.getHeight picks on that tile alone and returns its height, with the tile across at the same level and one level finer, on a globe with no drawn list, an empty one, one drawn tile across the edge or coarser, and every tile carrying its parent", async () => {
  await everyRealGlobeCase(
    await loadRig(),
    undefined,
    casesOnTheEdge("equator"),
  );
});

test("the walk Globe.getHeight and the gate share: an edge goes to the first child in south-west, south-east, north-west, north-east order, the deepest tile with a mesh wins, no mesh or no level-zero tile gives undefined, a lone north-east child is taken untested, and no tile is created", async () => {
  const { walk } = await loadRig();
  checkTheWalk(walk);
});

test("mutant M1: the height's tile made unreachable turns the plateau and drawn-or-culled checks red (the 110 m band answers)", async () => {
  const rig = await loadRig({
    gateEdits: [[WALK_REACHED, WALK_REACHED.replace("if (", "if (false && ")]],
  });
  await mustTurnRed(
    checkPlateauFromTheCulledTile,
    rig,
    /plateau 34 m above the geoid sea is refused/,
  );
  await mustTurnRed(
    checkSameAnswersDrawnOrCulled,
    rig,
    /provider ocean, FFT ocean off: culled, the tile gives the answers it gives drawn/,
  );
  await mustTurnRed(
    checkFinerTileUnderTheCameraDecides,
    rig,
    /coarse drawn ocean tile over the camera does not outrank/,
  );
});

test("mutant M2: a covering drawn tile outranking the height's tile turns both edges red at the same level and one level finer, and the coarse-drawn case", async () => {
  const rig = await loadRig({
    gateEdits: [[DRAWN_ONLY_WITHOUT_IT, "}\n  if (hasDrawnTiles) {"]],
  });
  // With no drawn tile over the camera the precedence cannot show.
  await checkPlateauFromTheCulledTile(rig);
  for (const edgeKey of ["meridian", "equator"]) {
    for (const finer of [false, true]) {
      await mustTurnRed(
        onTheEdge(edgeKey, finer),
        rig,
        GATE_ANSWERS_FROM_HEIGHT_TILE,
      );
    }
  }
  await mustTurnRed(
    checkFinerTileUnderTheCameraDecides,
    rig,
    /coarse drawn ocean tile over the camera does not outrank/,
  );
});

test("mutant M4: the level comparison restored (a strictly finer covering drawn tile outranks the height's tile) turns the one-level-finer edges red; at the same level the height's tile still decides", async () => {
  const rig = await loadRig({
    gateEdits: [
      [DRAWN_ONLY_WITHOUT_IT, "}\n  if (hasDrawnTiles) {"],
      [
        DRAWN_BEST_LEVEL,
        "let bestLevel = defined(heightTile) ? (heightTile.level ?? 0) + 1 : -1;",
      ],
    ],
  });
  for (const edgeKey of ["meridian", "equator"]) {
    await onTheEdge(edgeKey, false)(rig);
    await mustTurnRed(
      onTheEdge(edgeKey, true),
      rig,
      GATE_ANSWERS_FROM_HEIGHT_TILE,
    );
  }
});

test("mutant M3: dropping the walk's rendered-mesh requirement lets a deeper tile without a mesh decide", async () => {
  const rig = await loadRig({
    walkEdits: [
      [MESH_REQUIRED, "defined(tile.data)"],
      [MESH_AT_THE_END, "!defined(tile) ||\n    !defined(tile.data)"],
    ],
  });
  await mustTurnRed(
    checkFinerTileUnderTheCameraDecides,
    rig,
    /deeper tile without a rendered mesh does not decide/,
  );
  await mustTurnRed(
    ({ walk }) => checkTheWalk(walk),
    rig,
    /the deepest tile with a rendered mesh wins/,
  );
});

test("mutant W1: the walk's child order changed (north children first) turns the equator edge red, at the same level and one level finer, and the walk's own corner pin", async () => {
  const rig = await loadRig({ walkEdits: [[CHILD_ORDER, NORTH_FIRST]] });
  for (const finer of [false, true]) {
    await mustTurnRed(
      onTheEdge("equator", finer),
      rig,
      GATE_ANSWERS_FROM_HEIGHT_TILE,
    );
  }
  // The meridian is a level-zero edge: the child order cannot show there.
  await onTheEdge("meridian", true)(rig);
  await mustTurnRed(
    ({ walk }) => checkTheWalk(walk),
    rig,
    /a corner of four children belongs to the south-west child/,
  );
});

test("mutant W2: the level-zero tiles searched last to first turns the meridian edge red, at the same level and one level finer, and the walk's level-zero pin", async () => {
  const rig = await loadRig({
    walkEdits: [[LEVEL_ZERO_PICK, "tile = levelZeroTiles[length - 1 - i];"]],
  });
  for (const finer of [false, true]) {
    await mustTurnRed(
      onTheEdge("meridian", finer),
      rig,
      GATE_ANSWERS_FROM_HEIGHT_TILE,
    );
  }
  await onTheEdge("equator", true)(rig);
  await mustTurnRed(
    ({ walk }) => checkTheWalk(walk),
    rig,
    /a point on the level-zero edge belongs to the first level-zero tile/,
  );
});

test("mutant W3: the walk's final mesh check removed gives a tile for a path with no mesh", async () => {
  const rig = await loadRig({
    walkEdits: [[MESH_AT_THE_END, "!defined(tile)"]],
  });
  await mustTurnRed(
    ({ walk }) => checkTheWalk(walk),
    rig,
    /a path with no rendered mesh gives undefined/,
  );
});

test("mutant W4: the walk's miss of every level-zero tile made unreachable gives a tile outside them", async () => {
  const rig = await loadRig({
    walkEdits: [
      [
        OUTSIDE_EVERY_LEVEL_ZERO_TILE,
        OUTSIDE_EVERY_LEVEL_ZERO_TILE.replace("if (", "if (false && "),
      ],
    ],
  });
  await mustTurnRed(
    ({ walk }) => checkTheWalk(walk),
    rig,
    /a point outside every level-zero rectangle gives undefined/,
  );
});

test("mutant W5: the walk's north-east fall-through tested turns the lone north-east child pin red; every gate case and the real Globe stay green", async () => {
  const rig = await loadRig({
    walkEdits: [
      [
        NORTH_EAST_UNTESTED,
        "tileIfContainsCartographic(tile._northeastChild, cartographic);",
      ],
    ],
  });
  await mustTurnRed(
    ({ walk }) => checkTheWalk(walk),
    rig,
    /a lone north-east child that does not contain the point is still the tile/,
  );
  await onTheEdge("meridian", true)(rig);
  await onTheEdge("equator", true)(rig);
  await everyRealGlobeCase(rig);
});

const REAL_MEMBER_RETURNS_THE_WALKS_TILE =
  /Globe#_getHeightTile \(real Globe\.js\) returns the tile the walk returns/;
const REAL_GET_HEIGHT_PICKS_THE_WALKS_TILE =
  /Globe#getHeight \(real Globe\.js\) picks on that same tile, and only on it/;
const REAL_MEMBER_RETURNS_A_TREE_TILE =
  /Globe#_getHeightTile \(real Globe\.js\) returns one of the tree's own tile objects/;
const REAL_MEMBER_RETURNS_UNDEFINED_WITHOUT_A_TILE =
  /Globe#_getHeightTile \(real Globe\.js\) returns undefined when the walk gives no tile/;
const REAL_GET_HEIGHT_PICKS_NO_TILE_WITHOUT_ONE =
  /Globe#getHeight \(real Globe\.js\) picks on no tile when the walk gives none/;
const REAL_GET_HEIGHT_PICKS_THE_WALKS_TILE_ON_A_MISS =
  /Globe#getHeight \(real Globe\.js\) picks on that same tile, and only on it, when the pick on the walk's tile misses/;
const REAL_GET_HEIGHT_READS_THE_WALKS_REGION =
  /Globe#getHeight \(real Globe\.js\) reads the bounding region from the walk's tile and from no other/;
const REAL_MEMBER_DOES_NOT_THROW_WITHOUT_A_SURFACE =
  /Globe#_getHeightTile \(real Globe\.js\) does not throw without a surface/;
const REAL_GET_HEIGHT_READS_NO_CREATING_GETTER =
  /Globe#getHeight \(real Globe\.js\) reads no creating child getter of a tile/;

// The assertion of the case that names what the member (or getHeight's pick)
// must do in the case's frame.
const memberTextOf = (c) =>
  c.frame.walk
    ? REAL_MEMBER_RETURNS_THE_WALKS_TILE
    : REAL_MEMBER_RETURNS_UNDEFINED_WITHOUT_A_TILE;
const pickTextOf = (c) =>
  !c.frame.walk
    ? REAL_GET_HEIGHT_PICKS_NO_TILE_WITHOUT_ONE
    : c.frame.pick === "miss"
      ? REAL_GET_HEIGHT_PICKS_THE_WALKS_TILE_ON_A_MISS
      : REAL_GET_HEIGHT_PICKS_THE_WALKS_TILE;
const isDrawn = (c) => DRAWN_SHAPE_KEYS.includes(c.shape.key);

test("mutant Y1: Globe#_getHeightTile made unreachable turns the real-Globe pins red on both edges, and every gate case that reads the height's tile through it", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        MEMBER_CALL,
        MEMBER_CALL.replace("return ", "return false ? ").replace(
          /;$/,
          " : undefined;",
        ),
      ],
    ],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.surface && c.frame.walk
      ? REAL_MEMBER_RETURNS_A_TREE_TILE
      : undefined,
  );
  for (const edgeKey of ["meridian", "equator"]) {
    for (const finer of [false, true]) {
      await mustTurnRed(
        onTheEdge(edgeKey, finer),
        rig,
        GATE_ANSWERS_FROM_HEIGHT_TILE,
      );
    }
  }
  await mustTurnRed(
    checkPlateauFromTheCulledTile,
    rig,
    /plateau 34 m above the geoid sea is refused/,
  );
  await mustTurnRed(
    checkSameAnswersDrawnOrCulled,
    rig,
    /provider ocean, FFT ocean off: culled, the tile gives the answers it gives drawn/,
  );
  await mustTurnRed(
    checkFinerTileUnderTheCameraDecides,
    rig,
    /coarse drawn ocean tile over the camera does not outrank/,
  );
  checkTheWalk(rig.walk);
});

test("mutant Y4: Globe#_getHeightTile walking the level-zero tiles last to first turns the real-Globe pin and the gate red on the meridian; the equator stays green", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        MEMBER_CALL,
        MEMBER_CALL.replace(
          "this._surface?._levelZeroTiles",
          "this._surface?._levelZeroTiles?.slice().reverse()",
        ),
      ],
    ],
  });
  // A point off the level-zero edge lies in one level-zero tile only.
  await everyRealGlobeCase(rig, (c) =>
    c.edgeKey === "meridian" && c.frame.surface ? memberTextOf(c) : undefined,
  );
  for (const finer of [false, true]) {
    await mustTurnRed(
      onTheEdge("meridian", finer),
      rig,
      GATE_ANSWERS_FROM_HEIGHT_TILE,
    );
    await onTheEdge("equator", finer)(rig);
  }
});

// A covering drawn tile, read through the real _renderedSurfaceTiles getter,
// taken before the walk.
const DRAWN_TILE_FIRST =
  "this._renderedSurfaceTiles?.find(\n        (t) =>\n          Rectangle.contains(t.rectangle, cartographic) &&\n          defined(t.data?.renderedMesh),\n      ) ?? ";
const GET_HEIGHT_WALK =
  "const tile = findGlobeHeightTile(\n      this._surface._levelZeroTiles,\n      cartographic,\n    );";

const GET_HEIGHT_RESULT =
  "    if (!defined(intersection)) {\n      return undefined;\n    }\n\n    return ellipsoid.cartesianToCartographic(\n      intersection,\n      scratchGetHeightCartographic,\n    ).height;";
const P11_1_REPLACE =
  "    const drawnOnMiss = defined(intersection)\n      ? undefined\n      : this._renderedSurfaceTiles?.find(\n          (t) =>\n            t !== tile &&\n            Rectangle.contains(t.rectangle, cartographic) &&\n            defined(t.data?.renderedMesh),\n        );\n    const hit = defined(drawnOnMiss)\n      ? drawnOnMiss.data.pick(\n          ray,\n          SceneMode.SCENE3D,\n          projection,\n          false,\n          scratchGetHeightIntersection,\n        )\n      : intersection;\n    if (!defined(hit)) {\n      return undefined;\n    }\n\n    return ellipsoid.cartesianToCartographic(\n      hit,\n      scratchGetHeightCartographic,\n    ).height;";
const P11_2_REPLACE =
  "    const hit = defined(intersection)\n      ? intersection\n      : tile.parent?.data?.pick(\n          ray,\n          SceneMode.SCENE3D,\n          projection,\n          false,\n          scratchGetHeightIntersection,\n        );\n    if (!defined(hit)) {\n      return undefined;\n    }\n\n    return ellipsoid.cartesianToCartographic(\n      hit,\n      scratchGetHeightCartographic,\n    ).height;";
const GET_HEIGHT_NO_TILE =
  "    if (!defined(tile)) {\n      return undefined;\n    }\n\n    const projection = this._surface._tileProvider.tilingScheme.projection;";
const P11_3_REPLACE =
  "    if (!defined(tile)) {\n      const drawnTile = this._renderedSurfaceTiles?.find(\n        (t) =>\n          Rectangle.contains(t.rectangle, cartographic) &&\n          defined(t.data?.renderedMesh),\n      );\n      if (!defined(drawnTile)) {\n        return undefined;\n      }\n      return Globe.prototype.getHeight.call(\n        { _surface: { ...this._surface, _levelZeroTiles: [drawnTile] } },\n        cartographic,\n      );\n    }\n\n    const projection = this._surface._tileProvider.tilingScheme.projection;";
const MEMBER_HEAD =
  "  _getHeightTile(cartographic) {\n    return findGlobeHeightTile(this._surface?._levelZeroTiles, cartographic);";
const P11_4_REPLACE =
  "  _getHeightTile(cartographic) {\n    if (!defined(findGlobeHeightTile(this._surface?._levelZeroTiles, cartographic))) {\n      return this._renderedSurfaceTiles?.find(\n        (t) =>\n          Rectangle.contains(t.rectangle, cartographic) &&\n          defined(t.data?.renderedMesh),\n      );\n    }\n    return findGlobeHeightTile(this._surface?._levelZeroTiles, cartographic);";
const BOUNDING_REGION_READ =
  "      if (defined(tile.data.tileBoundingRegion)) {\n        minimumHeight = tile.data.tileBoundingRegion.minimumHeight;\n      }";
const Z1_REPLACE =
  "      const regionTile =\n        this._renderedSurfaceTiles?.find(\n          (t) =>\n            Rectangle.contains(t.rectangle, cartographic) &&\n            defined(t.data?.renderedMesh),\n        ) ?? tile;\n      if (defined(regionTile.data.tileBoundingRegion)) {\n        minimumHeight = regionTile.data.tileBoundingRegion.minimumHeight;\n      }";
const MEMBER_SURFACE_GUARD =
  "    return findGlobeHeightTile(this._surface?._levelZeroTiles, cartographic);";
const S1_REPLACE =
  "    return findGlobeHeightTile(this._surface._levelZeroTiles, cartographic);";

test("mutant E1: Globe#_getHeightTile preferring a covering drawn tile to the walk turns the member's pin red wherever the drawn list holds such a tile, and nowhere else; getHeight stays green", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        MEMBER_CALL,
        MEMBER_CALL.replace("return ", `return ${DRAWN_TILE_FIRST}`),
      ],
    ],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.surface && isDrawn(c) ? memberTextOf(c) : undefined,
  );
});

test("mutant E2: Globe.getHeight preferring a covering drawn tile to the walk turns getHeight's pin red wherever the drawn list holds such a tile, and nowhere else; the member stays green", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        GET_HEIGHT_WALK,
        GET_HEIGHT_WALK.replace(
          "const tile = ",
          `const tile = ${DRAWN_TILE_FIRST}`,
        ),
      ],
    ],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.surface && isDrawn(c) ? pickTextOf(c) : undefined,
  );
});

test("mutant P1: Globe.getHeight taking the parent of the walk's tile when it has one turns getHeight's pin red where every built tile carries its parent, and nowhere else; the member stays green", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        GET_HEIGHT_WALK,
        GET_HEIGHT_WALK.replace("const tile = ", "const walked = ").concat(
          "\n    const tile = walked?.parent ?? walked;",
        ),
      ],
    ],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.shape.key === "parents" && c.frame.walk ? pickTextOf(c) : undefined,
  );
});

test("mutant P2: Globe#_getHeightTile taking the parent of the walk's tile when it has one turns the member's pin red where every built tile carries its parent, and nowhere else; getHeight stays green", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        MEMBER_CALL,
        "const walked = findGlobeHeightTile(this._surface?._levelZeroTiles, cartographic);\n    return walked?.parent ?? walked;",
      ],
    ],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.shape.key === "parents" && c.frame.walk ? memberTextOf(c) : undefined,
  );
});

test("mutant P3: Globe.getHeight going through a creating child getter of the walk's result turns getHeight's pin red in every case, on the assertion that names the getter, with the same tile picked; the member stays green", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        GET_HEIGHT_WALK,
        GET_HEIGHT_WALK.replace("const tile = ", "const walked = ").concat(
          "\n    const tile = walked?.southwestChild ?? walked;",
        ),
      ],
    ],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.surface && c.frame.walk
      ? REAL_GET_HEIGHT_READS_NO_CREATING_GETTER
      : undefined,
  );
});

test("mutant P11-1: Globe.getHeight reading a covering drawn tile when the pick on the walk's tile misses turns getHeight's pin red in every miss case where the drawn list holds one, on the assertion that names the miss; hits and the member stay green", async () => {
  const rig = await loadRig({
    globeEdits: [[GET_HEIGHT_RESULT, P11_1_REPLACE]],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.pick === "miss" && isDrawn(c) ? pickTextOf(c) : undefined,
  );
});

test("mutant P11-2: Globe.getHeight taking the parent of the walk's tile when the pick on it misses turns getHeight's pin red in every miss case where every built tile carries its parent, on the assertion that names the miss", async () => {
  const rig = await loadRig({
    globeEdits: [[GET_HEIGHT_RESULT, P11_2_REPLACE]],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.pick === "miss" && c.shape.key === "parents"
      ? pickTextOf(c)
      : undefined,
  );
});

test("mutant P11-3: Globe.getHeight reading a covering drawn tile when the walk gives no tile turns getHeight's pin red in every no-tile case where the drawn list holds a meshed tile, on the assertion that names it; the member stays green", async () => {
  const rig = await loadRig({
    globeEdits: [[GET_HEIGHT_NO_TILE, P11_3_REPLACE]],
  });
  await everyRealGlobeCase(rig, (c) =>
    !c.frame.walk && isDrawn(c) ? pickTextOf(c) : undefined,
  );
});

test("mutant P11-4: Globe#_getHeightTile handing out a covering drawn tile when the walk gives no tile turns the member's pin red in every no-tile case where the drawn list holds a meshed tile, on the assertion that names it; getHeight stays green", async () => {
  const rig = await loadRig({
    globeEdits: [[MEMBER_HEAD, P11_4_REPLACE]],
  });
  await everyRealGlobeCase(rig, (c) =>
    !c.frame.walk && isDrawn(c) ? memberTextOf(c) : undefined,
  );
});

test("mutant Z1: Globe.getHeight reading the bounding region from a covering drawn tile where the z-axis intersection is undefined turns getHeight's pin red on a unit sphere where the drawn list holds one, on the assertion that names the region; the other frames stay green", async () => {
  const rig = await loadRig({
    globeEdits: [[BOUNDING_REGION_READ, Z1_REPLACE]],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.unit && c.frame.walk && isDrawn(c)
      ? REAL_GET_HEIGHT_READS_THE_WALKS_REGION
      : undefined,
  );
});

test("mutant S1: Globe#_getHeightTile reading the quadtree of a globe with no surface without the guard turns the member's pin red on the no-surface case, on the assertion that names the throw; every other case stays green", async () => {
  const rig = await loadRig({
    globeEdits: [[MEMBER_SURFACE_GUARD, S1_REPLACE]],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.frame.surface ? undefined : REAL_MEMBER_DOES_NOT_THROW_WITHOUT_A_SURFACE,
  );
});

test("mutant Y2: Globe.getHeight walking the level-zero tiles last to first turns the real-Globe pin red on the meridian (it picks on the tile across); the member, the gate and the equator stay green", async () => {
  const rig = await loadRig({
    globeEdits: [
      [
        GET_HEIGHT_LEVEL_ZERO_TILES,
        "this._surface._levelZeroTiles?.slice().reverse(),",
      ],
    ],
  });
  await everyRealGlobeCase(rig, (c) =>
    c.edgeKey === "meridian" && c.frame.surface ? pickTextOf(c) : undefined,
  );
  for (const finer of [false, true]) {
    await onTheEdge("meridian", finer)(rig);
  }
});
