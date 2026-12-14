// @purpose Behavioral verification of the rendered-tile water-mask dive gate (cases a, a', b, c, c', d, EGM2008 geoid + tide hysteresis, ancestor UV remapping, region maxDepthMeters, qualityPreset reset, MQ-10 hold; j, the culled tile under a pitched camera that the drawn list lacks) and DONE-tile async water-mask epoch upgrades without [255] ocean flooding.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/water-dive-gate-and-epoch.spec.mjs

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
// The modules @cesium/core owns (Ellipsoid among them) live in its own package.
const CORE_PACKAGE_SRC = path.join(ROOT, "packages/core/Source");
const SCENE_DIR = path.join(ENGINE_SRC, "Scene");
const RAD = Math.PI / 180.0;

const GENERATED_ENGINE_INPUTS = [
  "Shaders/Builtin/CzmBuiltins.js",
  "Shaders/BufferPolylineMaterialVS.js",
  "Shaders/BufferPolylineMaterialFS.js",
  "Shaders/PolylineCommon.js",
  "Shaders/BufferPolygonMaterialVS.js",
  "Shaders/BufferPolygonMaterialFS.js",
];

const SKIP_UNBUILT = (() => {
  const missing = GENERATED_ENGINE_INPUTS.filter(
    (rel) => !fs.existsSync(path.join(ENGINE_SRC, rel)),
  );
  return missing.length === 0
    ? false
    : `the engine shader build has not run (${missing.length} generated modules absent, first ${missing[0]})`;
})();

async function mustTurnRed(check, ...args) {
  let failure;
  try {
    await check(...args);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, "check passed against mutant; behaviour is not pinned");
  assert.equal(
    failure.code,
    "ERR_ASSERTION",
    `mutant crashed instead of failing an assertion: ${failure}`,
  );
}

// ---------------------------------------------------------------------------
// Group A: Dive gate, rendered-tile sampler, geoid/tide hysteresis & regions
// ---------------------------------------------------------------------------

const DIVE_HOOKS = "__waterDiveDatumHooks";

const DIVE_STUBS = {
  "../Core/Resource.js":
    "export default class Resource { constructor(o) { this.url = o; } }",
  "../Core/buildModuleUrl.js":
    "export default function buildModuleUrl(p) { return p; }",
  "../Core/GeoidUndulationGrid.js": `
    export default {
      loadEgm2008Async() {
        if (globalThis.${DIVE_HOOKS}) globalThis.${DIVE_HOOKS}.loadCalls++;
      },
      getEgm2008: () => globalThis.${DIVE_HOOKS}?.geoidGrid,
    };`,
  "./OceanSurfacePrimitive.js": `
    export default class OceanSurfacePrimitive {
      constructor(o) {
        this._detailScale = o.detailScale;
        this._foamStrength = o.foamStrength;
        this._celestialReflection = o.celestialReflection;
      }
    }
    export function cloneSimulationEpoch(e) { return e; }`,
};

function loadDiveBundle({ mutate, overrides = [], label = "live" } = {}) {
  const source = fs
    .readFileSync(path.join(SCENE_DIR, "GlobeWater.js"), "utf8")
    .replace(/\r\n/g, "\n");
  return bundle({
    path: path.join(SCENE_DIR, "GlobeWater.js"),
    source: `${source}\nexport { GlobeWater };\nexport * from "./GlobeWaterDiveGate.js";\n`,
    real: [
      "GlobeWater",
      "WaterRegionCollection",
      "OctreeNode",
      "GlobeWaterDiveGate",
      "GlobeWaterOcean",
      "CelestialWaterReflection",
      "BathymetryTensorMap",
      "BathymetryOceanographicOptics",
      "WeatherMapSeam",
    ],
    realDir: CORE_DIR,
    stubSources: DIVE_STUBS,
    mutate,
    overrides,
    label,
  });
}

function makeHydroTile({
  rect,
  size = 4,
  maskFill = 255,
  hydroTypeCode = 0,
  alpha = 125,
  fromProvider = true,
  hasOceanWater,
  level = 10,
}) {
  const mask = new Uint8Array(size * size).fill(maskFill);
  let rgba;
  if (hydroTypeCode !== undefined && alpha !== undefined) {
    rgba = new Uint8Array(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      rgba[i * 4] = mask[i];
      rgba[i * 4 + 1] = (hydroTypeCode & 0x0f) | (6 << 4);
      rgba[i * 4 + 2] = 120;
      rgba[i * 4 + 3] = alpha;
    }
    mask._rgbaHydroData = rgba;
  }
  if (hasOceanWater !== undefined) {
    mask._hasOceanWater = hasOceanWater;
  }
  return {
    level,
    rectangle: rect,
    data: {
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: fromProvider,
      _generatedWaterMask: fromProvider ? mask : undefined,
      terrainData: fromProvider ? undefined : { waterMask: mask },
      waterMaskTexture: {
        _webgpuSource: {
          width: size,
          height: size,
          arrayBufferView: mask,
          rgbaArrayBufferView: rgba,
          waterProviderMask: fromProvider,
        },
      },
    },
  };
}

function checkDiveGateMatrix(ns) {
  globalThis[DIVE_HOOKS] = { geoidGrid: undefined, loadCalls: 0 };
  const rect = {
    west: -120.5 * RAD,
    south: 38.8 * RAD,
    east: -119.5 * RAD,
    north: 39.4 * RAD,
  };
  const tiles = [];
  const globe = {
    enableEnhancedOcean: false,
    oceanCelestialReflection: false,
    oceanFoamThreshold: 0.65,
    terrainProvider: { hasWaterMask: true },
    ellipsoid: {
      cartographicToCartesian(_c, result = {}) {
        result.x = 6378137.0;
        result.y = 0.0;
        result.z = 0.0;
        return result;
      },
    },
    get _renderedSurfaceTiles() {
      return tiles;
    },
  };
  const scene = {
    camera: {
      positionCartographic: {
        longitude: -120.0 * RAD,
        latitude: 39.1 * RAD,
        height: 8.0,
      },
    },
    frameState: { time: { dayNumber: 2460000, secondsOfDay: 0 } },
    primitives: { add() {}, remove() {} },
  };
  const water = new ns.GlobeWater(scene, globe);
  assert.equal("enablePlayasAndReefs" in water, false);
  assert.equal(water.canDiveAtSurfaceHeight(0), false);
  water.disableWaterCollision = true;

  // (c) Ellipsoid globe with NO water masks and ocean.enabled === false:
  // preserves HEAD's |globeHeight| <= 110 m band in both directions.
  globe.terrainProvider = { hasWaterMask: false };
  assert.equal(water.canDiveAtSurfaceHeight(0), true);
  assert.equal(water.canDiveAtSurfaceHeight(-104), true);
  assert.equal(water.canDiveAtSurfaceHeight(250), false);

  // (c') Same mask-less globe with ocean.enabled === true: gates against
  // local sea level (geoidN + tide) with the 15 m enter band while no dive is
  // in progress (the camera is 112 m above local sea level here) and the 25 m
  // exit band while one is (a positive dive depth).
  globe.terrainProvider = { hasWaterMask: true };
  water.ocean.enabled = true;
  water.ocean.tideEnabled = false;
  globalThis[DIVE_HOOKS].geoidGrid = { sample: () => -104.0 };
  water.disableWaterCollision = false;
  water.disableWaterCollision = true;
  assert.equal(water.canDiveAtSurfaceHeight(-82), false);
  assert.equal(water.canDiveAtSurfaceHeight(-94), true);
  assert.equal(
    water.canDiveAtSurfaceHeight(-82),
    false,
    "an allowed check does not widen the band while no dive is in progress",
  );
  assert.equal(water.canDiveAtSurfaceHeight(0), false);
  water.diveDepthMeters = 5.0;
  assert.equal(
    water.canDiveAtSurfaceHeight(-82),
    true,
    "a dive in progress keeps the 25 m exit band",
  );
  assert.equal(water.canDiveAtSurfaceHeight(-70), false);
  water.diveDepthMeters = 0.0;
  water.ocean.enabled = false;

  // Dry land texels ALWAYS refused: Death Valley (-86 m) and Netherlands polder
  // (-4 m orthometric = +39 m ellipsoidal over realistic +43 m EGM2008 geoid).
  globalThis[DIVE_HOOKS].geoidGrid = { sample: () => 43.0 };
  tiles.splice(0, tiles.length, {
    level: 9,
    rectangle: rect,
    data: {
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: true,
      _generatedWaterMask: new Uint8Array([0]),
    },
  });
  assert.equal(water.canDiveAtSurfaceHeight(-86), false);
  assert.equal(water.canDiveAtSurfaceHeight(39), false);

  // (a) Fjord wall (+600 m) inside a [255] ocean tile (geoid +40 m): refuse cliff, allow fjord water.
  globalThis[DIVE_HOOKS].geoidGrid = { sample: () => 40.0 };
  tiles.splice(0, tiles.length, {
    level: 8,
    rectangle: rect,
    data: {
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: true,
      _generatedWaterMask: new Uint8Array([255]),
    },
  });
  assert.equal(water.canDiveAtSurfaceHeight(600), false);
  assert.equal(water.canDiveAtSurfaceHeight(44), true);

  // (a') Coastal cliff (+150 m, and +50 m on provider coastline mask) on 256^2 mask whose camera texel is water.
  water.disableWaterCollision = false;
  water.disableWaterCollision = true;
  globalThis[DIVE_HOOKS].geoidGrid = { sample: () => 0.0 };
  const cliffMask = new Uint8Array(256 * 256).fill(255);
  tiles.splice(0, tiles.length, {
    level: 11,
    rectangle: rect,
    data: {
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: true,
      _generatedWaterMask: cliffMask,
      waterMaskTexture: {
        _webgpuSource: {
          width: 256,
          height: 256,
          arrayBufferView: cliffMask,
          waterProviderMask: true,
        },
      },
    },
  });
  assert.equal(water.canDiveAtSurfaceHeight(150), false);
  assert.equal(water.canDiveAtSurfaceHeight(50), false);
  assert.equal(water.canDiveAtSurfaceHeight(4), true);

  // (b) Lake Ontario (74.7 m orthometric, ~39 m ellipsoidal, geoid -36 m):
  // allowed on terrain-supplied CWT mask (!_waterMaskFromProvider), refused on dry shore.
  globalThis[DIVE_HOOKS].geoidGrid = { sample: () => -36.0 };
  const ontarioCwtMask = new Uint8Array(16).fill(255);
  ontarioCwtMask[0] = 0; // NW texel dry shoreline
  tiles.splice(0, tiles.length, {
    level: 10,
    rectangle: rect,
    data: {
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: false,
      terrainData: { waterMask: ontarioCwtMask },
      waterMaskTexture: {
        _webgpuSource: {
          width: 4,
          height: 4,
          arrayBufferView: ontarioCwtMask,
          waterProviderMask: false,
        },
      },
    },
  });
  assert.equal(water.canDiveAtSurfaceHeight(39), true);
  assert.equal(water.canDiveAtSurfaceHeight(150), false);
  scene.camera.positionCartographic = {
    longitude: rect.west * 0.9 + rect.east * 0.1,
    latitude: rect.north * 0.9 + rect.south * 0.1,
    height: 45.0,
  };
  assert.equal(water.canDiveAtSurfaceHeight(39), false);
  scene.camera.positionCartographic = {
    longitude: -120.0 * RAD,
    latitude: 39.1 * RAD,
    height: 8.0,
  };

  // Elevated alpine Lake Tahoe (+1897 m, hydroTypeCode = 1), Dead Sea (-430 m,
  // hydroTypeCode = 4 hypersaline lake), and playa exclusion (hydroTypeCode = 5).
  tiles.splice(0, tiles.length, makeHydroTile({ rect, hydroTypeCode: 1 }));
  assert.equal(water.canDiveAtSurfaceHeight(1897), true);
  tiles.splice(0, tiles.length, makeHydroTile({ rect, hydroTypeCode: 4 }));
  assert.equal(water.canDiveAtSurfaceHeight(-430), true);
  tiles.splice(0, tiles.length, makeHydroTile({ rect, hydroTypeCode: 5 }));
  assert.equal(water.canDiveAtSurfaceHeight(1200), false);

  // (d) Upsampled child tile adopting ancestor's 4x4 waterMaskTexture via
  // south-origin waterMaskTranslationAndScale + north-row-0 V inversion.
  globalThis[DIVE_HOOKS].geoidGrid = { sample: () => 0.0 };
  const ancestor4x4 = new Uint8Array(16);
  ancestor4x4[0 * 4 + 2] = 255;
  ancestor4x4[0 * 4 + 3] = 255;
  ancestor4x4[1 * 4 + 2] = 255;
  ancestor4x4[1 * 4 + 3] = 255;
  const sharedAncestorTex = {
    _webgpuSource: {
      width: 4,
      height: 4,
      arrayBufferView: ancestor4x4,
      waterProviderMask: false,
    },
  };
  scene.camera.positionCartographic = {
    longitude: -119.75 * RAD,
    latitude: 39.25 * RAD,
    height: 5.0,
  };
  tiles.splice(0, tiles.length, {
    level: 12,
    rectangle: {
      west: -120.0 * RAD,
      south: 39.1 * RAD,
      east: -119.5 * RAD,
      north: 39.4 * RAD,
    },
    data: {
      _waterMaskFromProvider: false,
      waterMaskTexture: sharedAncestorTex,
      waterMaskTranslationAndScale: { x: 0.5, y: 0.5, z: 0.5, w: 0.5 },
    },
  });
  assert.equal(water.canDiveAtSurfaceHeight(0), true);
  tiles[0].data.waterMaskTranslationAndScale = {
    x: 0.5,
    y: 0.0,
    z: 0.5,
    w: 0.5,
  };
  assert.equal(water.canDiveAtSurfaceHeight(0), false);
  tiles[0].data.waterMaskTranslationAndScale = {
    x: 0.0,
    y: 0.5,
    z: 0.5,
    w: 0.5,
  };
  assert.equal(water.canDiveAtSurfaceHeight(0), false);

  // Regions & qualityPreset semantics:
  const added = water.regions.add({
    id: "chesapeake",
    west: -77.0 * RAD,
    south: 36.8 * RAD,
    east: -75.8 * RAD,
    north: 39.5 * RAD,
    waterType: ns.WaterType.ESTUARY,
    maxDepthMeters: 85.0,
  });
  assert.equal(added.maxDepthMeters, 85.0);
  const defaultEstuary = water.evaluateBiomeOptics(ns.WaterType.ESTUARY);
  const customEstuary = water.evaluateBiomeOptics(ns.WaterType.OCEAN, {
    longitudeRadians: -76.2 * RAD,
    latitudeRadians: 38.0 * RAD,
  });
  assert.ok(
    customEstuary.waveSpectrum.significantWaveHeightMeters >
      defaultEstuary.waveSpectrum.significantWaveHeightMeters,
  );

  water.qualityPreset = ns.WaterQualityPreset.HIGH;
  globe.oceanFoamThreshold = 0.91;
  water.qualityPreset = ns.WaterQualityPreset.HIGH;
  assert.equal(globe.oceanFoamThreshold, 0.58);
  globalThis[DIVE_HOOKS] = undefined;
}

function makeDiveRig(ns) {
  globalThis[DIVE_HOOKS] = { geoidGrid: undefined, loadCalls: 0 };
  const rect = {
    west: -120.5 * RAD,
    south: 38.8 * RAD,
    east: -119.5 * RAD,
    north: 39.4 * RAD,
  };
  const tiles = [];
  const globe = {
    enableEnhancedOcean: false,
    oceanCelestialReflection: false,
    oceanFoamThreshold: 0.65,
    terrainProvider: { hasWaterMask: true },
    ellipsoid: {
      cartographicToCartesian(_c, result = {}) {
        result.x = 6378137.0;
        result.y = 0.0;
        result.z = 0.0;
        return result;
      },
    },
    get _renderedSurfaceTiles() {
      return tiles;
    },
  };
  const scene = {
    camera: {
      positionCartographic: {
        longitude: -120.0 * RAD,
        latitude: 39.1 * RAD,
        height: 8.0,
      },
    },
    frameState: { time: { dayNumber: 2460000, secondsOfDay: 0 } },
    primitives: { add() {}, remove() {} },
  };
  const water = new ns.GlobeWater(scene, globe);
  water.disableWaterCollision = true;
  return { water, globe, scene, tiles, rect, hooks: globalThis[DIVE_HOOKS] };
}

// The arms of the dive gate the matrix above reaches only through a lake code or
// the sea-level band: an inland-only provider, a terrain-supplied mask inside the
// +-110 m band, the tide term of local sea level, the ellipsoid datum, and the
// +-110 m fallback while the geoid grid is still loading.
function checkDiveGateInlandTideAndDatumArms(ns) {
  const { water, tiles, rect, hooks } = makeDiveRig(ns);
  const plainMaskTile = ({ fromProvider, mask }) => ({
    level: 9,
    rectangle: rect,
    data: {
      _waterMaskEvaluated: true,
      _waterMaskFromProvider: fromProvider,
      _generatedWaterMask: fromProvider ? mask : undefined,
      terrainData: fromProvider ? undefined : { waterMask: mask },
    },
  });
  const maskOf = (hasOceanWater) => {
    const mask = new Uint8Array(16).fill(255);
    if (hasOceanWater !== undefined) {
      mask._hasOceanWater = hasOceanWater;
    }
    return mask;
  };

  // (e) A lake-only provider mask (`_hasOceanWater === false`) is inland evidence
  // at any elevation; the same mask from a provider that carries ocean water is
  // not, and a mid-altitude shore texel is refused.
  hooks.geoidGrid = { sample: () => 0.0 };
  tiles.splice(
    0,
    tiles.length,
    plainMaskTile({ fromProvider: true, mask: maskOf(false) }),
  );
  assert.equal(water.canDiveAtSurfaceHeight(1897), true);
  tiles.splice(
    0,
    tiles.length,
    plainMaskTile({ fromProvider: true, mask: maskOf(true) }),
  );
  assert.equal(water.canDiveAtSurfaceHeight(1897), false);
  assert.equal(water.canDiveAtSurfaceHeight(2), true);

  // (f) A terrain-supplied mask (not the provider's) is trusted inside the
  // +-110 m band, away from local sea level, and refused outside it.
  hooks.geoidGrid = { sample: () => -36.0 };
  tiles.splice(
    0,
    tiles.length,
    plainMaskTile({ fromProvider: false, mask: maskOf(undefined) }),
  );
  assert.equal(water.canDiveAtSurfaceHeight(39), true);
  assert.equal(water.canDiveAtSurfaceHeight(150), false);

  // (g) Local sea level is geoid N plus the tide: with N = -104 m and a +20 m
  // tide a 15 m enter band holds -84 m +- 15 m and refuses the bare geoid.
  water.ocean.enabled = true;
  tiles.splice(0, tiles.length);
  hooks.geoidGrid = { sample: () => -104.0 };
  water.ocean.tideEnabled = true;
  water.ocean.tideCallback = () => 20.0;
  water.disableWaterCollision = false;
  water.disableWaterCollision = true;
  assert.equal(water.canDiveAtSurfaceHeight(-82), true);
  water.disableWaterCollision = false;
  water.disableWaterCollision = true;
  assert.equal(water.canDiveAtSurfaceHeight(-110), false);
  water.ocean.tideEnabled = false;
  water.disableWaterCollision = false;
  water.disableWaterCollision = true;
  assert.equal(water.canDiveAtSurfaceHeight(-82), false);
  assert.equal(water.canDiveAtSurfaceHeight(-110), true);

  // (h) An ellipsoid datum puts local sea level at 0 m whatever the geoid grid says.
  water.ocean.verticalDatum = "ELLIPSOID";
  water.disableWaterCollision = false;
  water.disableWaterCollision = true;
  assert.equal(water.canDiveAtSurfaceHeight(-104), false);
  assert.equal(water.canDiveAtSurfaceHeight(6), true);
  water.ocean.verticalDatum = "GEOID";

  // (i) While the geoid grid is still loading the gate keeps the +-110 m band and
  // asks for the grid exactly once.
  hooks.geoidGrid = undefined;
  water.disableWaterCollision = false;
  water.disableWaterCollision = true;
  const loadsBefore = hooks.loadCalls;
  assert.equal(water.canDiveAtSurfaceHeight(100), true);
  assert.equal(water.canDiveAtSurfaceHeight(250), false);
  assert.equal(water.canDiveAtSurfaceHeight(100), true);
  assert.equal(hooks.loadCalls - loadsBefore, 1);
  globalThis[DIVE_HOOKS] = undefined;
}

test("Group A: dive gate pins (a), (a'), (b), (c), (c'), (d), EGM2008 geoid hysteresis, hydro codes, and region semantics", async () => {
  const live = await loadDiveBundle();
  checkDiveGateMatrix(live);
});

test("Group A arms: inland-only provider (e), terrain mask band (f), tide term (g), ellipsoid datum (h) and the geoid-loading fallback (i), both directions", async () => {
  const live = await loadDiveBundle();
  checkDiveGateInlandTideAndDatumArms(live);
});

// The level-zero tile of the geographic tiling scheme that holds the point and
// one child per level down to `depth`, each containing the point: the camera's
// quadtree path. Every tile starts with no data (nothing loaded).
function quadtreePathTo(lon, lat, depth) {
  const root = {
    level: 0,
    rectangle: {
      west: lon < 0 ? -Math.PI : 0,
      south: -Math.PI / 2,
      east: lon < 0 ? 0 : Math.PI,
      north: Math.PI / 2,
    },
    data: undefined,
  };
  let tile = root;
  for (let level = 1; level <= depth; level++) {
    const r = tile.rectangle;
    const midLon = (r.west + r.east) / 2;
    const midLat = (r.south + r.north) / 2;
    const east = lon >= midLon;
    const north = lat >= midLat;
    const child = {
      level,
      rectangle: {
        west: east ? midLon : r.west,
        east: east ? r.east : midLon,
        south: north ? midLat : r.south,
        north: north ? r.north : midLat,
      },
      data: undefined,
    };
    tile[`_${north ? "north" : "south"}${east ? "east" : "west"}Child`] = child;
    tile = child;
  }
  return { levelZeroTiles: [root], tile };
}

// (j) A camera pitched forward does not draw the ground beneath it: this
// frame's drawn list holds only the ground ahead, while the camera's quadtree
// path holds the tile under it, culled, with a mesh and a provider mask. The
// gate reads that tile, so with the FFT ocean off the sea-level band decides
// (the 110 m band would allow every height below), a dry texel there refuses,
// and a camera that draws no globe tile at all (looking at the sky) still has
// the ground under it.
function checkDiveGateReadsTheCulledTileUnderTheCamera(ns, member) {
  const { water, globe, scene, tiles, hooks } = makeDiveRig(ns);
  const N = -104.0;
  hooks.geoidGrid = { sample: () => N };
  water.ocean.tideEnabled = false;
  const camera = scene.camera.positionCartographic;
  camera.height = N + 120.0;
  const { levelZeroTiles, tile: under } = quadtreePathTo(
    camera.longitude,
    camera.latitude,
    12,
  );
  globe._surface = { _levelZeroTiles: levelZeroTiles };
  // The member of the real Globe.prototype, over the walk Globe.getHeight uses.
  globe._getHeightTile = member;
  const r = under.rectangle;
  const ahead = {
    level: under.level,
    rectangle: {
      west: r.west,
      east: r.east,
      south: r.north + (r.north - r.south) * 1e-3,
      north: r.north + (r.north - r.south),
    },
    data: {
      _waterMaskEvaluated: true,
      _generatedWaterMask: new Uint8Array([255]),
    },
  };
  const tileData = (byte) => ({
    renderedMesh: {},
    _waterMaskEvaluated: true,
    _waterMaskFromProvider: true,
    _generatedWaterMask: new Uint8Array([byte]),
  });
  const at = (h) => water.canDiveAtSurfaceHeight(h);

  tiles.splice(0, tiles.length, ahead);
  under.data = tileData(255);
  assert.equal(
    at(N + 34.0),
    false,
    "a plateau 34 m above the sea under a culled ocean tile is refused",
  );
  assert.equal(at(N + 20.0), false, "20 m above the sea with no dive: refused");
  assert.equal(at(N), true, "the sea under a culled ocean tile is allowed");
  water.diveDepthMeters = 5.0;
  assert.equal(at(N + 20.0), true, "a dive in progress keeps the 25 m band");
  assert.equal(at(N + 34.0), false, "34 m is refused even in a dive");
  water.diveDepthMeters = 0.0;

  under.data = tileData(0);
  assert.equal(at(N), false, "a culled dry tile under the camera is refused");

  tiles.splice(0, tiles.length);
  under.data = tileData(255);
  assert.equal(
    at(N + 34.0),
    false,
    "with no drawn tile at all the culled ocean tile still decides",
  );
  globalThis[DIVE_HOOKS] = undefined;
}

// Globe#_getHeightTile of the real Globe.js, bundled from the tree with the walk
// Globe.getHeight uses (findGlobeHeightTile), SceneMode and Core kept real and
// every other import stubbed; the member reads only the globe's quadtree.
async function loadHeightTileMember() {
  const globeFile = path.join(SCENE_DIR, "Globe.js");
  const ns = await bundle({
    path: globeFile,
    source: fs.readFileSync(globeFile, "utf8").replace(/\r\n/g, "\n"),
    real: ["findGlobeHeightTile", "SceneMode"],
    realDir: CORE_DIR,
  });
  return ns.default.prototype._getHeightTile;
}

test("Group A culled tile (j): a drawn list without the camera's tile still gates by the tile under the camera", async () => {
  const live = await loadDiveBundle();
  checkDiveGateReadsTheCulledTileUnderTheCamera(
    live,
    await loadHeightTileMember(),
  );
});

test("Group A culled tile (j) mutant: the height's tile made unreachable turns (j) RED with an AssertionError", async () => {
  const anchor = "if (defined(heightTile)) {";
  const mutant = await loadDiveBundle({
    overrides: [
      {
        basename: "GlobeWaterDiveGate",
        label: "J-m1-walk-unreachable",
        mutate: (s) => {
          const normalized = s.replace(/\r\n/g, "\n");
          assert.equal(
            normalized.split(anchor).length - 1,
            1,
            "mutant J-m1: anchor must occur exactly once",
          );
          return normalized.replace(anchor, () =>
            anchor.replace("if (", "if (false && "),
          );
        },
      },
    ],
  });
  const member = await loadHeightTileMember();
  await mustTurnRed(
    checkDiveGateReadsTheCulledTileUnderTheCamera,
    mutant,
    member,
  );
  // Red for its own reason: the 110 m band answers the plateau.
  assert.throws(
    () => checkDiveGateReadsTheCulledTileUnderTheCamera(mutant, member),
    /a plateau 34 m above the sea under a culled ocean tile is refused/,
  );
});

// The two surfaces whose ocean water is gated against local sea level: a
// mask-less globe with the FFT ocean on, and a provider ocean texel.
const SEA_LEVEL_GATED_SURFACES = [
  { name: "mask-less globe, FFT ocean on", oceanEnabled: true, tile: false },
  { name: "provider ocean texel", oceanEnabled: false, tile: true },
];

function makeSeaLevelRig(ns, surface, geoidN) {
  const rig = makeDiveRig(ns);
  rig.hooks.geoidGrid = { sample: () => geoidN };
  rig.water.ocean.tideEnabled = false;
  rig.water.ocean.enabled = surface.oceanEnabled;
  if (surface.tile) {
    rig.tiles.splice(0, rig.tiles.length, {
      level: 8,
      rectangle: rig.rect,
      data: {
        _waterMaskEvaluated: true,
        _waterMaskFromProvider: true,
        _generatedWaterMask: new Uint8Array([255]),
      },
    });
  }
  return rig;
}

// The band follows the dive state at the moment of the check: the 15 m enter
// band while no dive is in progress, the 25 m exit band while the dive depth is
// positive or the camera is below local sea level. The same surface height and
// the same camera and facade state give the same answer whatever was checked
// before, on the real facade and gate.
function checkDiveBandFollowsDiveState(ns) {
  const N = -104.0;
  for (const surface of SEA_LEVEL_GATED_SURFACES) {
    const { water, scene } = makeSeaLevelRig(ns, surface, N);
    const camera = scene.camera.positionCartographic;
    const at = (h) => water.canDiveAtSurfaceHeight(h);
    const say = (text) => `${surface.name}: ${text}`;

    // Not diving: the camera hovers 50 m above local sea level and pans from
    // open sea onto a bluff inside the same ocean texel.
    camera.height = N + 50.0;
    assert.equal(at(N), true, say("open sea at local sea level is allowed"));
    assert.equal(
      at(N + 20.0),
      false,
      say("a 20 m bluff is refused right after an allowed check over open sea"),
    );
    assert.equal(at(N + 10.0), true, say("10 m is inside the enter band"));
    assert.equal(at(N + 22.0), false, say("22 m is refused while not diving"));

    // A dive depth counted by the wheel-zoom dive (or set by the application).
    water.diveDepthMeters = 5.0;
    assert.equal(
      at(N + 20.0),
      true,
      say("a dive in progress keeps the 25 m band"),
    );
    assert.equal(at(N + 34.0), false, say("34 m is refused even in a dive"));
    assert.equal(
      at(N + 20.0),
      true,
      say("a refusal does not end the dive band while the dive goes on"),
    );
    water.diveDepthMeters = 0.0;
    assert.equal(
      at(N + 20.0),
      false,
      say("once the dive is over the 15 m band is back"),
    );

    // The camera itself below local sea level, with no dive depth counted.
    camera.height = N - 10.0;
    assert.equal(
      at(N + 20.0),
      true,
      say("a camera below local sea level is in a dive"),
    );
    assert.equal(at(N + 34.0), false, say("34 m is refused below sea level"));
    camera.height = N + 0.5;
    assert.equal(
      at(N + 20.0),
      false,
      say("a camera just above local sea level is not diving"),
    );

    // Path independence: for each state, a sweep of surface heights gives the
    // same answers forwards, backwards, interleaved with checks made in the
    // other states, and on a fresh facade.
    const states = [
      { height: N + 50.0, depth: 0.0, band: 15.0 },
      { height: N + 50.0, depth: 5.0, band: 25.0 },
      { height: N - 10.0, depth: 0.0, band: 25.0 },
    ];
    const heights = [];
    for (let h = N - 40.0; h <= N + 40.0; h += 2.0) {
      heights.push(h);
    }
    for (const state of states) {
      const enter = (target, w) => {
        target.height = state.height;
        w.diveDepthMeters = state.depth;
      };
      const expected = heights.map((h) => Math.abs(h - N) <= state.band);
      enter(camera, water);
      const forward = heights.map(at);
      const backward = [...heights].reverse().map(at).reverse();
      const interleaved = heights.map((h) => {
        for (const other of states) {
          camera.height = other.height;
          water.diveDepthMeters = other.depth;
          at(N);
          at(N + 20.0);
          at(N + 34.0);
        }
        enter(camera, water);
        return at(h);
      });
      const fresh = makeSeaLevelRig(ns, surface, N);
      enter(fresh.scene.camera.positionCartographic, fresh.water);
      const freshAnswers = heights.map((h) =>
        fresh.water.canDiveAtSurfaceHeight(h),
      );
      const where = `height ${state.height}, depth ${state.depth}`;
      assert.deepEqual(
        forward,
        expected,
        say(`${where}: the band is ${state.band} m`),
      );
      assert.deepEqual(backward, forward, say(`${where}: order-independent`));
      assert.deepEqual(
        interleaved,
        forward,
        say(`${where}: history-independent`),
      );
      assert.deepEqual(
        freshAnswers,
        forward,
        say(`${where}: same on a fresh facade`),
      );
    }
  }
  globalThis[DIVE_HOOKS] = undefined;
}

test("Group A dive band: the 15 m band holds at every check while no dive is in progress, the 25 m band while one is, and the answer depends on the current state only", async () => {
  const live = await loadDiveBundle();
  checkDiveBandFollowsDiveState(live);
});

test("Group A dive band mutants: a band keyed on the previous result, a forced enter band, or either dive-in-progress arm made unreachable turns the band check RED with an AssertionError", async () => {
  const gate = (label, rewrites) => ({
    basename: "GlobeWaterDiveGate",
    label,
    mutate: (s) => {
      let text = s.replace(/\r\n/g, "\n");
      for (const [from, to] of rewrites) {
        assert.equal(
          text.split(from).length - 1,
          1,
          `mutant ${label}: anchor must occur exactly once: ${from}`,
        );
        text = text.replace(from, () => to);
      }
      return text;
    },
  });
  const BAND_CHOICE =
    "const band = isDiveInProgress(waterFacade, cameraCarto, localSeaLevel)\n      ? DIVE_SURFACE_EXIT_BAND_METERS\n      : DIVE_SURFACE_ENTER_BAND_METERS;";
  const cases = [
    // The previous check's result decides the band again.
    gate("D-m1-band-from-previous-result", [
      [
        BAND_CHOICE,
        "const band = waterFacade._lastDiveAllowed === true\n      ? DIVE_SURFACE_EXIT_BAND_METERS\n      : DIVE_SURFACE_ENTER_BAND_METERS;",
      ],
      [
        "  return isWithinLocalSeaLevelBand(waterFacade, globeHeight, cameraCarto);\n}",
        "  return (waterFacade._lastDiveAllowed = isWithinLocalSeaLevelBand(waterFacade, globeHeight, cameraCarto));\n}",
      ],
      [
        "      ? isWithinLocalSeaLevelBand(waterFacade, globeHeight, cameraCarto)\n",
        "      ? (waterFacade._lastDiveAllowed = isWithinLocalSeaLevelBand(waterFacade, globeHeight, cameraCarto))\n",
      ],
    ]),
    gate("D-m2-enter-band-forced", [
      [BAND_CHOICE, "const band = DIVE_SURFACE_ENTER_BAND_METERS;"],
    ]),
    gate("D-m3-dive-depth-arm-off", [
      ["  if (waterFacade._diveDepthMeters > 0.0) {", "  if (false) {"],
    ]),
    gate("D-m4-submerged-camera-arm-off", [
      [
        "  return Number.isFinite(cameraHeight) && cameraHeight < localSeaLevel;",
        "  return false;",
      ],
    ]),
  ];
  checkDiveBandFollowsDiveState(await loadDiveBundle());
  for (const overrideSpec of cases) {
    const mutant = await loadDiveBundle({ overrides: [overrideSpec] });
    await mustTurnRed(checkDiveBandFollowsDiveState, mutant);
  }
});

const GATE_FILE = path.join(SCENE_DIR, "GlobeWaterDiveGate.js");
const EGM2008_ASSET = path.join(ENGINE_SRC, "Assets/Geoid/egm2008-0p5deg.i16");

// The gate runs against the REAL GeoidUndulationGrid and the shipped EGM2008
// asset: no stub supplies the grid API, so a method the class does not have
// (the gate once called `getLoadedEgm2008` and `sampleRadians`, which only the
// stubbed bundle above provided) leaves the geoid band unreachable and this
// check red.
async function checkDiveGateOnTheRealGeoidGrid(gate) {
  const { default: GeoidUndulationGrid } = await import(
    pathToFileURL(path.join(CORE_DIR, "GeoidUndulationGrid.js")).href
  );
  const asset = fs.readFileSync(EGM2008_ASSET);
  const grid = new GeoidUndulationGrid(
    asset.buffer.slice(asset.byteOffset, asset.byteOffset + asset.byteLength),
  );
  GeoidUndulationGrid.setEgm2008ForTesting(grid);
  try {
    const longitude = -120.0 * RAD;
    const latitude = 39.1 * RAD;
    const geoidN = grid.sample(longitude, latitude);
    assert.ok(
      geoidN < -20 && geoidN > -30,
      `EGM2008 at Lake Tahoe is about -23.7 m, got ${geoidN}`,
    );
    // The fields the gate reads from the facade, at the values the real
    // GlobeWater constructor gives them (collision disabled).
    const facade = {
      _disableWaterCollision: true,
      _diveDepthMeters: 0.0,
      _geoidLoadRequested: false,
      _scene: {
        camera: { positionCartographic: { longitude, latitude, height: 8 } },
        frameState: { time: { dayNumber: 2460000, secondsOfDay: 0 } },
      },
      _globe: {
        _renderedSurfaceTiles: [],
        terrainProvider: { hasWaterMask: true },
        ellipsoid: (
          await import(
            pathToFileURL(path.join(CORE_PACKAGE_SRC, "Ellipsoid.js")).href
          )
        ).default.WGS84,
      },
      _ocean: { _enabled: true, verticalDatum: "GEOID", tideEnabled: false },
    };
    // At local sea level (geoid N, no tide) the dive is allowed.
    assert.equal(gate.evaluateDiveAtSurfaceHeight(facade, geoidN + 4), true);
    // 54 m above local sea level is inside the +-110 m mask-less band but
    // outside the 15 m enter band around geoid N + tide: only the real geoid
    // grid can refuse it.
    assert.equal(gate.evaluateDiveAtSurfaceHeight(facade, 30), false);
    // A dive in progress keeps the wider 25 m exit band: 20 m above sea level
    // is refused while the camera (8 m ellipsoidal, about 32 m above local sea
    // level) is not diving, and held once a dive depth is counted.
    assert.equal(gate.evaluateDiveAtSurfaceHeight(facade, geoidN + 20), false);
    facade._diveDepthMeters = 5.0;
    assert.equal(gate.evaluateDiveAtSurfaceHeight(facade, geoidN + 20), true);
    assert.equal(gate.evaluateDiveAtSurfaceHeight(facade, geoidN + 34), false);
    facade._diveDepthMeters = 0.0;
    // The camera below local sea level is a dive in progress too.
    facade._scene.camera.positionCartographic.height = geoidN - 10;
    assert.equal(gate.evaluateDiveAtSurfaceHeight(facade, geoidN + 20), true);
    facade._scene.camera.positionCartographic.height = 8;
    assert.equal(gate.evaluateDiveAtSurfaceHeight(facade, geoidN + 20), false);
    assert.equal(
      facade._geoidLoadRequested,
      false,
      "a loaded grid is never requested again",
    );
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
}

test("Group A real grid: the geoid band refuses a height the mask-less band would allow, on the shipped EGM2008 grid", async () => {
  const gate = await import(pathToFileURL(GATE_FILE).href);
  await checkDiveGateOnTheRealGeoidGrid(gate);
});

test("Group A real grid (mutants): asking the grid for a method it does not have turns the real-grid check RED with an AssertionError", async () => {
  const wrongAccessor = await importMutated(GATE_FILE, [
    [
      "GeoidUndulationGrid.getEgm2008();",
      "GeoidUndulationGrid.getLoadedEgm2008?.();",
    ],
  ]);
  await mustTurnRed(checkDiveGateOnTheRealGeoidGrid, wrongAccessor);
  const wrongSampler = await importMutated(GATE_FILE, [
    ["geoidGrid.sample(\n", "geoidGrid.sampleRadians(\n"],
  ]);
  // The invented sampler method throws a TypeError on the real grid; the check
  // must not pass against it.
  await assert.rejects(() => checkDiveGateOnTheRealGeoidGrid(wrongSampler));
});

test("Group A arms mutants: each arm made unreachable turns the arms check RED with an AssertionError", async () => {
  const gate = (label, from, to) => ({
    basename: "GlobeWaterDiveGate",
    label,
    mutate: (s) => {
      const normalized = s.replace(/\r\n/g, "\n");
      assert.equal(
        normalized.split(from).length - 1,
        1,
        `mutant ${label}: anchor must occur exactly once`,
      );
      return normalized.replace(from, () => to);
    },
  });
  const cases = [
    gate(
      "E-m1-inland-only-provider-off",
      "const isInlandOnlyProvider = tileSample.hasOceanWater === false;",
      "const isInlandOnlyProvider = false;",
    ),
    gate(
      "E-m2-terrain-mask-band-off",
      "const isTerrainMaskInBand =\n    tileSample.fromProvider === false &&\n    Math.abs(globeHeight) <= SEA_LEVEL_SURFACE_TOLERANCE_METERS;",
      "const isTerrainMaskInBand = false;",
    ),
    gate(
      "E-m3-tide-term-off",
      "geoidMeters + evaluateTideOffsetAtCamera(waterFacade, scene, cameraCarto);",
      "geoidMeters + 0.0;",
    ),
    gate(
      "E-m4-ellipsoid-datum-off",
      "} else if (resolvedDatum === VerticalDatum.ELLIPSOID) {\n    geoidMeters = 0.0;",
      "} else if (false && resolvedDatum === VerticalDatum.ELLIPSOID) {\n    geoidMeters = 0.0;",
    ),
    gate(
      "E-m5-geoid-loading-fallback-off",
      "  return Math.abs(globeHeight) <= SEA_LEVEL_SURFACE_TOLERANCE_METERS;\n}\n\n/**\n * Evaluates whether the camera may dive",
      "  return false;\n}\n\n/**\n * Evaluates whether the camera may dive",
    ),
    gate(
      "E-m6-geoid-load-request-off",
      "    !waterFacade._geoidLoadRequested &&\n",
      "    false &&\n",
    ),
  ];
  checkDiveGateInlandTideAndDatumArms(await loadDiveBundle());
  for (const overrideSpec of cases) {
    const mutant = await loadDiveBundle({ overrides: [overrideSpec] });
    await mustTurnRed(checkDiveGateInlandTideAndDatumArms, mutant);
  }
});

test("Group A mutants: dry-land guard, M-E3 height arm, inland code arm, ancestor UV scale+V-flip, mask-less band, hysteresis, and ESTUARY depth all fail with AssertionError", async () => {
  const cases = [
    [
      "GlobeWaterDiveGate",
      "A-m1-dry-guard",
      (s) =>
        s.replace(
          "if (defined(tileSample) && tileSample.evaluated && !tileSample.hasWater) {",
          "if (false && defined(tileSample) && tileSample.evaluated && !tileSample.hasWater) {",
        ),
    ],
    [
      "GlobeWaterDiveGate",
      "A-m2-height-stand-in-M-E3-inverse",
      (s) =>
        s.replace(
          "if (isHydroInland || isInlandOnlyProvider || isTerrainMaskInBand) {",
          "if (isHydroInland || isInlandOnlyProvider || isTerrainMaskInBand || globeHeight > SEA_LEVEL_SURFACE_TOLERANCE_METERS) {",
        ),
    ],
    [
      "GlobeWaterDiveGate",
      "A-m3-inland-code-disabled-M-E3",
      (s) =>
        s.replace(
          "const isHydroInland =\n    tileSample.hasHydroRgba === true &&\n    isHydroInlandWaterCode(tileSample.hydroTypeCode);",
          "const isHydroInland = false;",
        ),
    ],
    [
      "GlobeWaterDiveGate",
      "A-m4-ignore-ancestor-uv",
      (s) =>
        s.replace(
          "const ts = surfaceTile.waterMaskTranslationAndScale;",
          "const ts = undefined;",
        ),
    ],
    [
      "GlobeWaterDiveGate",
      "A-m5-omit-v-inversion",
      (s) =>
        s.replace("const vNorth = 1.0 - vSouth;", "const vNorth = vSouth;"),
    ],
    [
      "GlobeWaterDiveGate",
      "A-m6-maskless-refuses",
      (s) =>
        s.replace(
          ": Math.abs(globeHeight) <= SEA_LEVEL_SURFACE_TOLERANCE_METERS;",
          ": false;",
        ),
    ],
    [
      "GlobeWaterDiveGate",
      "A-m7-no-hysteresis",
      (s) =>
        s.replace(
          "const band = isDiveInProgress(waterFacade, cameraCarto, localSeaLevel)\n      ? DIVE_SURFACE_EXIT_BAND_METERS\n      : DIVE_SURFACE_ENTER_BAND_METERS;",
          "const band = DIVE_SURFACE_ENTER_BAND_METERS;",
        ),
    ],
    [
      "GlobeWater",
      "A-m8-omit-region-max-depth",
      (s) =>
        s.replace(
          "        overrides.waterDepthMeters ??\n        regionOverride?.maxDepthMeters ??",
          "        overrides.waterDepthMeters ??",
        ),
    ],
  ];

  for (const [basename, label, mutate] of cases) {
    const mutant =
      basename === "GlobeWater"
        ? await loadDiveBundle({ mutate, label })
        : await loadDiveBundle({
            overrides: [{ basename, label, mutate }],
          });
    await mustTurnRed(checkDiveGateMatrix, mutant);
  }
});

// ---------------------------------------------------------------------------
// Group B: [255]-flood removal & DONE-tile async epoch upgrade (terrainOnly = false)
// ---------------------------------------------------------------------------

function loadWcpBundle(overrides = []) {
  return bundle({
    path: path.join(SCENE_DIR, "__wcp-epoch-spec.ts"),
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

async function withDomGlobalsAsync(fn) {
  const restore = [];
  for (const name of [
    "ImageBitmap",
    "HTMLCanvasElement",
    "HTMLImageElement",
    "HTMLVideoElement",
    "OffscreenCanvas",
    "ImageData",
    "GPUTextureUsage",
  ]) {
    if (!(name in globalThis)) {
      globalThis[name] =
        name === "GPUTextureUsage"
          ? { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
          : class {};
      restore.push(name);
    }
  }
  try {
    return await fn();
  } finally {
    for (const name of restore) {
      delete globalThis[name];
    }
  }
}

async function checkDoneTileAsyncEpochUpgrade(modules) {
  return withDomGlobalsAsync(() =>
    checkDoneTileAsyncEpochUpgradeInner(modules),
  );
}

async function checkDoneTileAsyncEpochUpgradeInner({
  wcpModule,
  tileModule,
  tileProviderModule,
}) {
  const {
    PMTilesWaterAndBathymetryProvider,
    CloudTiledWaterAndBathymetryProvider,
    CompositeWaterClassificationProvider,
    MAGIC_CWT1,
  } = wcpModule;
  const GlobeSurfaceTile = tileModule.default;
  const GlobeSurfaceTileProvider = tileProviderModule.default;
  const QuadtreeTileLoadState = (
    await import("../../packages/engine/Source/Scene/QuadtreeTileLoadState.js")
  ).default;
  const TerrainState = (
    await import("../../packages/engine/Source/Scene/TerrainState.js")
  ).default;

  // 1. CloudTiled async miss returns undefined (not [255]) and bumps epoch on cell decode.
  const dirBuf = new ArrayBuffer(16 + 16);
  const dv = new DataView(dirBuf);
  dv.setUint32(0, MAGIC_CWT1, true);
  dv.setUint16(4, 1, true);
  dv.setUint16(6, 1, true);
  dv.setUint32(8, 16, true);
  dv.setUint32(12, 1, true);
  dv.setUint32(16, 32, true);
  dv.setUint32(20, 16, true);
  dv.setUint32(24, 1, true);
  dv.setUint32(28, 1, true);

  let resolveCell;
  const cwt = new CloudTiledWaterAndBathymetryProvider({
    directoryOrArchiveBuffer: dirBuf,
    rangeFetcher: () =>
      new Promise((resolve) => {
        resolveCell = resolve;
      }),
  });
  const epochAfterDir = cwt.epoch;
  const cwtRect = { west: -0.1, south: -0.1, east: 0.1, north: 0.1 };
  assert.equal(cwt.generateWaterMask(cwtRect, 32), undefined);
  resolveCell(new Uint8Array(16));
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(cwt.epoch > epochAfterDir);

  // 2. Real GlobeSurfaceTile + GlobeSurfaceTileProvider with terrainOnly = false:
  // tile reaches QuadtreeTileLoadState.DONE on frame 1 (pending mask -> undefined),
  // does not spin on frame 2, and upgrades its waterMaskTexture on frame 3 via
  // showTileThisFrame once putTile bumps epoch (killing M-E4).
  let fetchCalls = 0;
  let fetchedCoord;
  const pmtiles = new PMTilesWaterAndBathymetryProvider({
    tileSize: 16,
    minStreamingLevel: 1,
    maxStreamingLevel: 8,
    tileFetcher: (lvl, tx, ty) => {
      fetchCalls++;
      fetchedCoord = { level: lvl, x: tx, y: ty };
      return new Promise(() => {});
    },
  });
  const composite = new CompositeWaterClassificationProvider([pmtiles]);
  assert.equal(composite.epoch, 0);

  let generateCalls = 0;
  const origGenerate = composite.generateWaterMask.bind(composite);
  composite.generateWaterMask = (r, s) => {
    generateCalls++;
    return origGenerate(r, s);
  };

  const tileRect = {
    west: 0.0,
    south: 0.0,
    east: Math.PI * 0.25,
    north: Math.PI * 0.25,
  };
  const context = {
    webgl2: true,
    limits: { maximumTextureSize: 8192 },
    cache: {
      tile_waterMaskData: {
        allWaterTexture: {
          referenceCount: 1,
          allWater: true,
          isDestroyed: () => false,
          destroy() {},
        },
        sampler: undefined,
      },
    },
    _gl: {
      activeTexture() {},
      createTexture: () => ({}),
      bindTexture() {},
      pixelStorei() {},
      texParameteri() {},
      texParameterf() {},
      texImage2D() {},
      generateMipmap() {},
      deleteTexture() {},
    },
  };

  const surfaceTile = new GlobeSurfaceTile();
  surfaceTile.terrainData = {
    waterMask: undefined,
    wasCreatedByUpsampling: () => false,
  };
  surfaceTile.terrainState = TerrainState.READY;
  surfaceTile.mesh = {
    vertices: new Float32Array(12),
    indices: new Uint16Array([0, 1, 2]),
  };
  surfaceTile.updateExaggeration = () => {};

  const tile = {
    x: 4,
    y: 1,
    level: 2,
    rectangle: tileRect,
    data: surfaceTile,
    state: QuadtreeTileLoadState.LOADING,
    renderable: false,
    upsampledFromParent: false,
    _loadedCallbacks: {},
    get needsLoading() {
      return this.state < QuadtreeTileLoadState.DONE;
    },
  };

  const terrainProvider = { hasWaterMask: false };
  const imageryLayerCollection = { length: 0 };
  const quadtree = { tileProvider: null };
  const mockTileProvider = {
    hasWaterMask: true,
    waterClassificationProvider: composite,
    _terrainProvider: terrainProvider,
    _quadtree: quadtree,
    _tilesToRenderByTextureCount: [],
    _hasFillTilesThisFrame: false,
    _hasLoadedTilesThisFrame: false,
    _debug: { tilesRendered: 0, texturesRendered: 0 },
  };
  quadtree.tileProvider = mockTileProvider;
  const frameState = { context };

  // Frame 1: drive real processStateMachine with terrainOnly = false!
  GlobeSurfaceTile.processStateMachine(
    tile,
    frameState,
    terrainProvider,
    undefined,
    imageryLayerCollection,
    quadtree,
    [],
    false,
  );
  GlobeSurfaceTileProvider.prototype.showTileThisFrame.call(
    mockTileProvider,
    tile,
    frameState,
  );

  assert.equal(tile.state, QuadtreeTileLoadState.DONE);
  assert.equal(tile.needsLoading, false);
  assert.equal(surfaceTile.waterMaskTexture, undefined);
  assert.equal(surfaceTile._waterMaskPendingAsync, true);
  assert.equal(fetchCalls, 1);
  assert.equal(generateCalls, 1);

  // Frame 2: tile is DONE and decode is still pending (epoch === 0) -> zero spin!
  GlobeSurfaceTileProvider.prototype.showTileThisFrame.call(
    mockTileProvider,
    tile,
    frameState,
  );
  assert.equal(generateCalls, 1);

  // Async tile arrives and decodes into PMTiles -> bumps epoch!
  const decodedRgba = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    const isLake = i >= 64 && i < 192;
    decodedRgba[i * 4] = isLake ? 255 : 0;
    decodedRgba[i * 4 + 1] = isLake ? 2 | (7 << 4) : 0;
    decodedRgba[i * 4 + 2] = 110;
    decodedRgba[i * 4 + 3] = 125;
  }
  pmtiles.putTile(
    fetchedCoord.level,
    fetchedCoord.x,
    fetchedCoord.y,
    decodedRgba,
  );
  assert.ok(composite.epoch > 0);

  // Frame 3: tile is DONE; showTileThisFrame upgrades the DONE tile in place!
  GlobeSurfaceTileProvider.prototype.showTileThisFrame.call(
    mockTileProvider,
    tile,
    frameState,
  );
  assert.ok(surfaceTile.waterMaskTexture !== undefined);
  const firstUploadedTex = surfaceTile.waterMaskTexture;
  assert.equal(surfaceTile._waterMaskPendingAsync, false);
  assert.equal(surfaceTile._waterMaskEvaluated, true);
  assert.equal(
    firstUploadedTex._webgpuSource.rgbaArrayBufferView[64 * 4 + 1] & 0x0f,
    2,
  );

  // Frame 4: sibling epoch bump preserves unchanged tile waterMaskTexture without GPU churn!
  pmtiles.putTile(2, 0, 0, decodedRgba);
  GlobeSurfaceTileProvider.prototype.showTileThisFrame.call(
    mockTileProvider,
    tile,
    frameState,
  );
  assert.equal(surfaceTile.waterMaskTexture, firstUploadedTex);
  assert.equal(firstUploadedTex.isDestroyed(), false);
}

test(
  "Group B: async providers omit [255] flood and upgrade visible DONE tiles (terrainOnly = false) when epoch advances",
  { skip: SKIP_UNBUILT },
  async () => {
    const wcpModule =
      await import("../../packages/engine/Source/Scene/WaterClassificationProvider.js");
    const tileModule =
      await import("../../packages/engine/Source/Scene/GlobeSurfaceTile.js");
    const tileProviderModule =
      await import("../../packages/engine/Source/Scene/GlobeSurfaceTileProvider.js");
    await checkDoneTileAsyncEpochUpgrade({
      wcpModule,
      tileModule,
      tileProviderModule,
    });
  },
);

test(
  "Group B mutants (kills M-E4): disabling DONE-tile showTileThisFrame upgrade, restoring [255] flood, or omitting epoch bump each fail with AssertionError",
  { skip: SKIP_UNBUILT },
  async () => {
    const tilePath = path.join(SCENE_DIR, "GlobeSurfaceTile.js");
    const tpPath = path.join(SCENE_DIR, "GlobeSurfaceTileProvider.js");

    const wcpLive =
      await import("../../packages/engine/Source/Scene/WaterClassificationProvider.js");
    const tileLive = await import(pathToFileURL(tilePath).href);
    const tpLive = await import(pathToFileURL(tpPath).href);

    const tpNoDoneUpgrade = await importMutated(tpPath, [
      ["surfaceTile._waterMaskProviderEpoch !== (wcp.epoch ?? 0)", "false"],
    ]);
    await mustTurnRed(checkDoneTileAsyncEpochUpgrade, {
      wcpModule: wcpLive,
      tileModule: tileLive,
      tileProviderModule: tpNoDoneUpgrade,
    });

    const wcpFlood = await loadWcpBundle([
      {
        basename: "PMTilesWaterAndBathymetryProvider.ts",
        label: "B-m2-restore-255-flood",
        mutate: (s) =>
          s
            .replace(/\r\n/g, "\n")
            .replace(
              "    if (this._fallbackProvider?.generateWaterMask) {\n      return this._fallbackProvider.generateWaterMask(rectangle, size);\n    }\n    return undefined;",
              "    if (this._fallbackProvider?.generateWaterMask) {\n      return this._fallbackProvider.generateWaterMask(rectangle, size);\n    }\n    return new Uint8Array([255]);",
            ),
      },
    ]);
    await mustTurnRed(checkDoneTileAsyncEpochUpgrade, {
      wcpModule: wcpFlood,
      tileModule: tileLive,
      tileProviderModule: tpLive,
    });

    const wcpNoEpoch = await loadWcpBundle([
      {
        basename: "PMTilesWaterAndBathymetryProvider.ts",
        label: "B-m3-omit-epoch-bump",
        mutate: (s) =>
          s
            .replace(/\r\n/g, "\n")
            .replace(
              "    this._epoch++;\n    return this._cacheSet(`L${level}_X${x}_Y${y}`, entry);",
              "    return this._cacheSet(`L${level}_X${x}_Y${y}`, entry);",
            ),
      },
    ]);
    await mustTurnRed(checkDoneTileAsyncEpochUpgrade, {
      wcpModule: wcpNoEpoch,
      tileModule: tileLive,
      tileProviderModule: tpLive,
    });
  },
);
