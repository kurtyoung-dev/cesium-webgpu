// globe-dive-gate-lateral.spec.mjs — the dive gate read along a lateral path, against the engine's real gate.
// @purpose Pins the lateral path of lib/globe-dive-gate-steps.mjs: the camera is moved sideways over a synthetic coast (sea, a +20 m plateau, a +34 m plateau, all under a global water mask and a geoid of -30 m), the engine's REAL water facade and dive gate (Scene/GlobeWater.js, Scene/GlobeWaterDiveGate.js, stateless: the 25 m exit band only while a dive is in progress) are read per step by a read that writes nothing, and `diveGatePathVerdict` compares each step with its registered allow / refuse (NOT RUN off the geoid window, red on a wrong path). The round-1 latching gate is an engine MUTANT here, the negative control of the stateless rule.
// @status ACTIVE
//
// NO BROWSER. The gate is the engine's own: `GlobeWater` and `GlobeWaterDiveGate`
// load in Node after `enableEngineTsResolution()`. What is a fake is the world
// around them, and each fake copies a real rule, cited beside it:
//   - the globe gives the gate its tile as a page's does: its `_getHeightTile`
//     and `_renderedSurfaceTiles` are the real `Globe.prototype` members
//     (`fixtures/dive-gate-globe.mjs`), over a quadtree holding the tile and a
//     drawn list holding it;
//   - the rendered tile is shaped exactly as `sampleRenderedTileWaterAtCamera`
//     reads it (GlobeWaterDiveGate.js:92-257): a one-texel `_generatedWaterMask`
//     of 255 (water), `_waterMaskFromProvider: true`, `hasOceanWater` unset, so
//     none of the inland exemptions (:441-449) opens and only the sea-level band
//     decides (:453, :334-380);
//   - the globe's terrain provider is a non-ellipsoid object, which resolves the
//     datum to GEOID (Core/VerticalDatum.js, `fromTerrainProvider`), and the
//     geoid grid is a stub installed through `GeoidUndulationGrid.setEgm2008ForTesting`
//     (Core/GeoidUndulationGrid.js:291) that returns the sea's undulation;
//   - the wheel follows the controller's dive rule (Scene/SSCCInputHelpers.js:364-409
//     and the collision clamp :411-426), including that a refused read with a
//     depth clears it (:370-378);
//   - with `controllerClamp`, every controller update also reads the gate for the
//     terrain clamp (Scene/ScreenSpaceCameraController.js:549-553, 676-680),
//     a plain read of the stateless gate, which changes nothing.
// THE GATE IS STATELESS NOW. `isDiveInProgress` (GlobeWaterDiveGate.js:314-320) reads
// the facade's dive depth and the camera's height, and nothing a previous check
// returned (rule 5, :409-411): there is no `_isDiveActive` on the facade, so
// the piece's save/restore read has no latch to guard and reports `isDiveActive:
// null`. What the spec measures instead, on the REAL facade and gate: the two
// ruled answers (idle at +20 m: refuse; diving, depth > 0, at +20 m: allow, at
// +34 m: refuse) and that the answer at a pose is the same however the camera got
// there. The round-1 latch is kept as ENGINE MUTANTS of today's gate, loaded by
// `importMutated` with the facade (`gate` option of `makeLateralWorld`):
// `latchingGate` writes `water._isDiveActive` on every gate call and reads it in
// `isDiveInProgress` (what round 1 did), `neverInProgressGate` and
// `alwaysInProgressGate` make the exit band unreachable / unconditional.
//
// WHICH EAST. `step.lateral` east / north are metres in the ENU frame of the
// PLACEMENT point (`lon`, `lat`), second order in the offset; nothing here is the
// FFT ocean's patch frame (that one is transported at anchor rebases); the gate
// reads the camera's cartographic position and the tile under it.
//
// The page functions run serialised, in a `vm` context with `viewer` as the only
// global, as `page.evaluate` runs them; their results cross as JSON.
//
// WHAT IT CANNOT SHOW. That a browser's controller reads the same, and the
// terrain a real tile set streams: the Edge job's.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
  asDiveGateGlobe,
  quadtreeHolding,
  realGlobeMembers,
} from "./fixtures/dive-gate-globe.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import * as steps from "./lib/globe-dive-gate-steps.mjs";
import { pageRenderFrames } from "./lib/landing-page-frames.mjs";

enableEngineTsResolution();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STEPS_PATH = path.join(HERE, "lib", "globe-dive-gate-steps.mjs");
const ENGINE_SCENE = path.resolve(
  HERE,
  "..",
  "..",
  "packages",
  "engine",
  "Source",
  "Scene",
);
const ENGINE_CORE = path.resolve(ENGINE_SCENE, "..", "Core");

const { default: GlobeWater } = await import(
  new URL(
    `file:///${path.join(ENGINE_SCENE, "GlobeWater.js").replace(/\\/g, "/")}`,
  ).href
);
const { default: GeoidUndulationGrid } = await import(
  new URL(
    `file:///${path.join(ENGINE_CORE, "GeoidUndulationGrid.js").replace(/\\/g, "/")}`,
  ).href
);

const { default: GeographicTilingScheme } = await import(
  new URL(
    `file:///${path.join(ENGINE_CORE, "GeographicTilingScheme.js").replace(/\\/g, "/")}`,
  ).href
);
const GLOBE_MEMBERS = await realGlobeMembers();

const GATE_PATH = path.join(ENGINE_SCENE, "GlobeWaterDiveGate.js");
const IN_PROGRESS_DEPTH = "if (waterFacade._diveDepthMeters > 0.0) {";
const IN_PROGRESS_CAMERA =
  "return Number.isFinite(cameraHeight) && cameraHeight < localSeaLevel;";

/**
 * Round 1's gate: every gate call writes its answer to `waterFacade._isDiveActive`
 * and the band of the next call is picked from it. A mutant of today's gate
 * (the stateless one), carried as a named fixture, never as the engine.
 */
const latchingGate = await importMutated(GATE_PATH, [
  [
    IN_PROGRESS_DEPTH,
    "if (waterFacade._isDiveActive === true || waterFacade._diveDepthMeters > 0.0) {",
  ],
  [
    "export function evaluateDiveAtSurfaceHeight(waterFacade, globeHeight) {",
    "export function evaluateDiveAtSurfaceHeightStateless(waterFacade, globeHeight) {",
  ],
  [
    "const GlobeWaterDiveGate = Object.freeze({",
    `export function evaluateDiveAtSurfaceHeight(waterFacade, globeHeight) {
  const allowed = evaluateDiveAtSurfaceHeightStateless(waterFacade, globeHeight);
  waterFacade._isDiveActive = allowed;
  return allowed;
}
const GlobeWaterDiveGate = Object.freeze({`,
  ],
]);

/** The exit band made unreachable: a dive in progress is never seen. */
const neverInProgressGate = await importMutated(GATE_PATH, [
  [IN_PROGRESS_DEPTH, "if (false && waterFacade._diveDepthMeters > 0.0) {"],
  [IN_PROGRESS_CAMERA, "return false && Number.isFinite(cameraHeight);"],
]);

/** The exit band made unconditional: a dive is always in progress. */
const alwaysInProgressGate = await importMutated(GATE_PATH, [
  [IN_PROGRESS_DEPTH, "if (true) {"],
]);

const LATCHING = { module: latchingGate, latchKey: true };
const NEVER_IN_PROGRESS = { module: neverInProgressGate, latchKey: false };
const ALWAYS_IN_PROGRESS = { module: alwaysInProgressGate, latchKey: false };

// ---------------------------------------------------------------------------
// The synthetic coast
// ---------------------------------------------------------------------------

const ORIGIN = { lon: 6.9, lat: 62.1 };
/** The geoid undulation the grid stub returns, in metres. */
const GEOID_N = -30;
/** Terrain height (ellipsoidal metres) of the sea, plateau A (+20 m), plateau B (+34 m). */
const SEA = GEOID_N;
const PLATEAU_A = GEOID_N + 20;
const PLATEAU_B = GEOID_N + 34;
const PLATEAU_A_EAST = 1000;
const PLATEAU_B_EAST = 2000;
const PLATEAU_HALF_WIDTH = 300;
const STUB_CESIUM_URL = `data:text/javascript,${encodeURIComponent(
  "export const Cartesian3 = { fromDegrees: (lon, lat, height) => ({ lon, lat, height }) };",
)}`;

const DEG = Math.PI / 180;
const A = 6378137.0;
const E2 = 0.0066943799901413165;

/** Metres east of the origin of a longitude (spec-side inverse of the step's offset). */
function eastMetersOf(lonDeg) {
  const s = Math.sin(ORIGIN.lat * DEG);
  const n = A / Math.sqrt(1 - E2 * s * s);
  return (lonDeg - ORIGIN.lon) * DEG * n * Math.cos(ORIGIN.lat * DEG);
}

/** Longitude of a point `east` metres east of the origin. */
function lonAtEast(east) {
  const s = Math.sin(ORIGIN.lat * DEG);
  const n = A / Math.sqrt(1 - E2 * s * s);
  return ORIGIN.lon + east / (n * Math.cos(ORIGIN.lat * DEG)) / DEG;
}

/** The terrain height under a longitude. */
function terrainAt(lonDeg) {
  const east = eastMetersOf(lonDeg);
  if (Math.abs(east - PLATEAU_A_EAST) <= PLATEAU_HALF_WIDTH) {
    return PLATEAU_A;
  }
  if (Math.abs(east - PLATEAU_B_EAST) <= PLATEAU_HALF_WIDTH) {
    return PLATEAU_B;
  }
  return SEA;
}

// ---------------------------------------------------------------------------
// The world: the real facade and gate inside a fake viewer
// ---------------------------------------------------------------------------

/** One wheel notch's zoom distance and the controller constants the dive depth step reads. */
const WHEEL_NOTCH_METERS = 20;
const RANGE_WINDOW_RATIO = 0.1;
const ZOOM_FACTOR = 5.0;

/**
 * @param {{controllerClamp?: boolean, gate?: ({module: object, latchKey:
 *   boolean}|null)}} [setup] `controllerClamp`: every controller update reads
 *   the gate for the terrain clamp. `gate`: null (the default) leaves the
 *   REAL facade's own gate; an engine mutant's module replaces
 *   `canDiveAtSurfaceHeight` of the real facade, and `latchKey` gives the
 *   facade the `_isDiveActive` key round 1's constructor set.
 */
function makeLateralWorld({ controllerClamp = false, gate = null } = {}) {
  GeoidUndulationGrid.setEgm2008ForTesting({ sample: () => GEOID_N });
  const seen = { accessorHits: 0, wheels: [], moves: [], settles: [] };
  const queue = [];
  const camera = {
    lon: ORIGIN.lon,
    lat: ORIGIN.lat,
    height: 200,
    get positionCartographic() {
      return {
        longitude: this.lon * DEG,
        latitude: this.lat * DEG,
        height: this.height,
      };
    },
    setView({ destination }) {
      this.lon = destination.lon;
      this.lat = destination.lat;
      this.height = destination.height;
    },
  };
  const controller = {
    minimumZoomDistance: 1,
    enableCollisionDetection: true,
  };
  // One rendered tile over the whole coast: a single water texel, from the
  // provider (the global mask), no hydrography.
  const tile = {
    level: 10,
    rectangle: {
      west: (ORIGIN.lon - 0.5) * DEG,
      east: (ORIGIN.lon + 0.5) * DEG,
      south: (ORIGIN.lat - 0.5) * DEG,
      north: (ORIGIN.lat + 0.5) * DEG,
    },
    data: {
      renderedMesh: {},
      _generatedWaterMask: Uint8Array.of(255),
      _waterMaskFromProvider: true,
    },
  };
  const scene = {
    camera,
    screenSpaceCameraController: controller,
    _globeHeight: undefined,
    _globeHeightDirty: true,
    _renderedPose: "",
    get globeHeight() {
      return this._globeHeight;
    },
    canvas: {
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: 800,
        height: 400,
      }),
    },
    // Scene.initializeFrame: refresh the globe height when stale, then run the
    // controller update (the only consumer of the wheel).
    initializeFrame() {
      if (this._globeHeightDirty) {
        this._globeHeight = terrainAt(camera.lon);
        this._globeHeightDirty = false;
      }
      runController();
    },
    // Scene.render: marks the height stale when the camera moved.
    render() {
      const pose = `${camera.lon}|${camera.lat}|${camera.height}`;
      if (pose !== this._renderedPose) {
        this._renderedPose = pose;
        this._globeHeightDirty = true;
      }
    },
  };
  const globe = {
    // A non-ellipsoid provider resolves the datum to GEOID.
    terrainProvider: {},
    _water: undefined,
    get water() {
      seen.accessorHits++;
      if (this._water === undefined) {
        const facade = new GlobeWater(scene, globe);
        if (gate !== null) {
          if (gate.latchKey) {
            facade._isDiveActive = false;
          }
          facade.canDiveAtSurfaceHeight = (height) =>
            gate.module.evaluateDiveAtSurfaceHeight(facade, height);
        }
        this._water = facade;
      }
      return this._water;
    },
  };
  asDiveGateGlobe(globe, GLOBE_MEMBERS, {
    levelZeroTiles: quadtreeHolding(new GeographicTilingScheme(), [tile]),
    drawn: [tile],
  });
  scene.globe = globe;

  // SSCCInputHelpers.js:364-426, the zoom-in branch (diff > 0).
  function zoomIn() {
    const globeHeight = scene.globeHeight;
    const water = globe._water;
    const minHeight = controller.minimumZoomDistance;
    const distanceMeasure = camera.height - globeHeight;
    let distance = WHEEL_NOTCH_METERS;
    const allowWaterDive =
      water !== undefined && water.canDiveAtSurfaceHeight(globeHeight);
    if (
      water !== undefined &&
      !allowWaterDive &&
      water.disableWaterCollision === true &&
      water.diveDepthMeters > 0.0
    ) {
      water.diveDepthMeters = 0.0;
    }
    if (allowWaterDive) {
      const diveSurfaceDist = Math.max(minHeight + 2.0, 14.0);
      if (distanceMeasure - distance <= diveSurfaceDist) {
        const diveStep = Math.max(
          2.5,
          (14.0 + water.diveDepthMeters * 0.45) *
            RANGE_WINDOW_RATIO *
            Math.max(ZOOM_FACTOR, 1.0),
        );
        water.diveDepthMeters = Math.min(
          11000.0,
          water.diveDepthMeters + diveStep,
        );
        if (distanceMeasure <= diveSurfaceDist + 0.5) {
          return;
        }
        distance = Math.max(0.0, distanceMeasure - diveSurfaceDist);
      }
    }
    if (distance > 0.0 && Math.abs(distanceMeasure - minHeight) < 1.0) {
      return;
    }
    if (distanceMeasure - distance < minHeight) {
      distance = distanceMeasure - minHeight - 1.0;
    }
    camera.height -= distance;
  }

  // ScreenSpaceCameraController.js:549-568: the terrain clamp reads the gate
  // (`_adjustHeightForTerrain`, called from update at :676-680).
  function clamp() {
    const allow =
      globe._water?.canDiveAtSurfaceHeight(scene.globeHeight) === true;
    const floor = scene.globeHeight + controller.minimumZoomDistance;
    if (!allow && Number.isFinite(scene.globeHeight) && camera.height < floor) {
      camera.height = floor;
    }
  }

  function runController() {
    for (const deltaY of queue.splice(0, queue.length)) {
      if (deltaY < 0) {
        zoomIn();
      }
    }
    if (controllerClamp && controller.enableCollisionDetection) {
      clamp();
    }
  }

  const viewer = { scene, clock: { currentTime: Object.freeze({}) } };
  const context = vm.createContext({
    viewer,
    requestAnimationFrame: (callback) => {
      setImmediate(() => callback(0));
      return 0;
    },
  });
  const page = {
    // Serialised as Playwright serialises it: source text in, JSON out.
    evaluate: async (fn, arg) => {
      const script = new vm.Script(`(${fn.toString()})`, {
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      });
      const result = await script.runInContext(context)(
        arg === undefined ? undefined : JSON.parse(JSON.stringify(arg)),
      );
      return result === undefined
        ? undefined
        : JSON.parse(JSON.stringify(result));
    },
    mouse: {
      move: async (x, y) => seen.moves.push([x, y]),
      wheel: async (_dx, deltaY) => {
        seen.wheels.push(deltaY);
        queue.push(deltaY);
      },
    },
  };
  const settle = async (frames) => {
    seen.settles.push(frames);
    return page.evaluate(pageRenderFrames, { frames });
  };
  return { scene, globe, camera, page, settle, seen };
}

// ---------------------------------------------------------------------------
// The two ruled paths
// ---------------------------------------------------------------------------

const WINDOW_SEA = { relativeTo: "geoid", min: -5, max: 5 };
const WINDOW_A = { relativeTo: "geoid", min: 15, max: 25 };
const WINDOW_B = { relativeTo: "geoid", min: 29, max: 39 };

/** Idle: start on plateau A (the wheel is refused there), step off to the sea, step back. */
const IDLE_CASE = {
  step: {
    lon: lonAtEast(PLATEAU_A_EAST),
    lat: ORIGIN.lat,
    height: 300,
    disableWaterCollision: true,
    wheelNotches: 2,
    moduleUrl: STUB_CESIUM_URL,
    lateral: {
      settleFramesPerStep: 5,
      steps: [
        {
          label: "sea",
          east: -PLATEAU_A_EAST,
          height: 100,
          globeHeightWindow: WINDOW_SEA,
        },
        {
          label: "plateau A",
          east: 0,
          height: 100,
          globeHeightWindow: WINDOW_A,
        },
      ],
    },
  },
  expectedPath: ["allow", "refuse"],
};

/** Diving: wheel down at the sea first (a dive is active), then walk onto A and B. */
const DIVING_CASE = {
  step: {
    lon: ORIGIN.lon,
    lat: ORIGIN.lat,
    height: SEA + 40,
    disableWaterCollision: true,
    wheelNotches: 3,
    moduleUrl: STUB_CESIUM_URL,
    lateral: {
      settleFramesPerStep: 5,
      steps: [
        {
          label: "plateau A",
          east: PLATEAU_A_EAST,
          height: 100,
          globeHeightWindow: WINDOW_A,
        },
        {
          label: "plateau B",
          east: PLATEAU_B_EAST,
          height: 100,
          globeHeightWindow: WINDOW_B,
        },
      ],
    },
  },
  expectedPath: ["allow", "refuse"],
};

/**
 * Run one case through the cell page and judge it.
 *
 * @param {object} theCase `{step, expectedPath}`.
 * @param {object} [options]
 * @param {object} [options.module] The steps module (a mutant, or the real one).
 * @param {boolean} [options.controllerClamp]
 * @param {number|null} [options.geoidMeters]
 * @param {{module: object, latchKey: boolean}|null} [options.gate] An engine
 *   mutant's gate (null: the real one).
 */
async function runCase(
  theCase,
  {
    module = steps,
    controllerClamp = false,
    geoidMeters = GEOID_N,
    gate = null,
  } = {},
) {
  const world = makeLateralWorld({ controllerClamp, gate });
  try {
    const { diveGate } = await module.runDiveGateCellPage({
      page: world.page,
      rig: {
        id: "lateral",
        dials: {
          diveGateStep: theCase.step,
          diveCollisionDisabled: true,
          diveGatePathExpected: theCase.expectedPath,
        },
      },
      settle: world.settle,
    });
    const verdict = module.diveGatePathVerdict(
      "cell",
      { diveGate },
      { geoidMeters },
    );
    return { world, diveGate, verdict };
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
}

const gates = (diveGate) =>
  diveGate.outcome.receipt.lateral.map((entry) => entry.gate);

test("the world reads as the ruled coast: the terrain is the plateaus above the geoid sea", () => {
  assert.equal(terrainAt(ORIGIN.lon), GEOID_N);
  assert.equal(terrainAt(lonAtEast(PLATEAU_A_EAST)), GEOID_N + 20);
  assert.equal(terrainAt(lonAtEast(PLATEAU_B_EAST)), GEOID_N + 34);
});

test("idle path [sea, plateau A], wheelNotches 0: allow at sea, refuse at +20 m, and the verdict passes", async () => {
  const { diveGate, verdict, world } = await runCase(IDLE_CASE);
  assert.equal(diveGate.outcome.readable, true, diveGate.outcome.detail);
  const lateral = diveGate.outcome.receipt.lateral;
  assert.deepEqual(gates(diveGate), ["allow", "refuse"]);
  assert.deepEqual(
    lateral.map((entry) => entry.globeHeight),
    [SEA, PLATEAU_A],
  );
  // No dive is in progress at either step (depth 0, the camera above the sea),
  // so the 15 m enter band decides plateau A. Today's facade has no latch key:
  // the receipt's flag is null, not a measurement.
  assert.deepEqual(
    lateral.map((entry) => entry.diveDepthBefore),
    [0, 0],
  );
  assert.deepEqual(
    lateral.map((entry) => entry.isDiveActive),
    [null, null],
  );
  assert.equal(verdict.id, "cell:dive-gate-path");
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
  assert.equal(verdict.notRun, undefined);
  assert.equal(
    world.seen.accessorHits,
    1,
    "only the first placement creates the facade",
  );
});

test("diving path [plateau A, plateau B] after a wheel at the sea: allow at +20 m, refuse at +34 m", async () => {
  const { diveGate, verdict } = await runCase(DIVING_CASE);
  assert.equal(diveGate.outcome.readable, true, diveGate.outcome.detail);
  const lateral = diveGate.outcome.receipt.lateral;
  assert.ok(
    diveGate.record.steps.at(-1).diveDepthMeters > 0,
    "the wheel at the sea counted dive depth",
  );
  assert.deepEqual(gates(diveGate), ["allow", "refuse"]);
  assert.deepEqual(
    lateral.map((entry) => entry.globeHeight),
    [PLATEAU_A, PLATEAU_B],
  );
  assert.ok(
    lateral[0].diveDepthBefore > 0,
    "A is read with a dive in progress (a positive depth): the 25 m exit band",
  );
  assert.equal(lateral[0].isDiveActive, null, "no latch key on today's facade");
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
});

test("the step's wheel on a lateral step grows or clears the depth, and both depths are recorded", async () => {
  const theCase = {
    ...DIVING_CASE,
    step: {
      ...DIVING_CASE.step,
      lateral: {
        settleFramesPerStep: 5,
        steps: [
          { label: "sea again", east: 0, height: SEA + 40, wheelNotches: 3 },
          {
            label: "plateau B",
            east: PLATEAU_B_EAST,
            height: 100,
            wheelNotches: 1,
          },
        ],
      },
    },
    expectedPath: ["allow", "refuse"],
  };
  const { diveGate } = await runCase(theCase);
  const [sea, plateau] = diveGate.outcome.receipt.lateral;
  assert.ok(
    sea.diveDepthAfter > sea.diveDepthBefore,
    "a dive at the sea grows",
  );
  assert.equal(plateau.gate, "refuse");
  assert.equal(
    plateau.diveDepthBefore > 0,
    true,
    "the walk to B kept the depth",
  );
  assert.equal(
    plateau.diveDepthAfter,
    0,
    "a wheel refused at B clears the depth",
  );
});

// ---------------------------------------------------------------------------
// The no-latch read
// ---------------------------------------------------------------------------

/** The facade's primitive own fields, as a JSON string (what a read must not change). */
const primitiveFieldsOf = (water) =>
  JSON.stringify(
    Object.entries(water).filter(
      ([, value]) => value === null || typeof value !== "object",
    ),
  );

test("today's facade has no _isDiveActive key: the no-latch read reports null, and neither read writes a facade field", async () => {
  const world = makeLateralWorld();
  try {
    await world.page.evaluate(steps.pagePlaceDiveCamera, {
      lon: ORIGIN.lon,
      lat: ORIGIN.lat,
      height: SEA + 40,
      disableWaterCollision: true,
      moduleUrl: STUB_CESIUM_URL,
    });
    await world.settle(3);
    const water = world.globe._water;
    assert.equal("_isDiveActive" in water, false, "the engine has no latch");
    const before = primitiveFieldsOf(water);
    const quiet = await world.page.evaluate(steps.pageReadDiveStateNoLatch);
    assert.equal(quiet.gateAllows, true, "the sea is diveable");
    assert.equal(quiet.isDiveActive, null, "null: no latch to guard, no claim");
    assert.equal(
      primitiveFieldsOf(water),
      before,
      "the quiet read wrote nothing",
    );
    await world.page.evaluate(steps.pageReadDiveState);
    assert.equal(
      primitiveFieldsOf(water),
      before,
      "the plain read wrote nothing",
    );
    assert.equal("_isDiveActive" in water, false);
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
});

/**
 * The gate at a place, read after a history of other places: place the facade
 * at the sea, visit each east offset (metres from the origin, at 100 m) with a
 * plain read there, and read the gate at `finalEast`. `depth` is the facade's
 * dive depth set by the application at the final place (null: left alone).
 */
async function gateAfterHistory({
  history,
  finalEast,
  depth = null,
  gate = null,
  controllerClamp = false,
}) {
  const world = makeLateralWorld({ gate, controllerClamp });
  try {
    await world.page.evaluate(steps.pagePlaceDiveCamera, {
      lon: ORIGIN.lon,
      lat: ORIGIN.lat,
      height: SEA + 40,
      disableWaterCollision: true,
      moduleUrl: STUB_CESIUM_URL,
    });
    const visit = async (east) => {
      await world.page.evaluate(steps.pagePlaceLateralCamera, {
        lon: ORIGIN.lon,
        lat: ORIGIN.lat,
        east,
        height: 100,
        moduleUrl: STUB_CESIUM_URL,
      });
      await world.settle(3);
      return world.page.evaluate(steps.pageReadDiveState);
    };
    for (const east of history) {
      await visit(east);
    }
    if (depth !== null) {
      world.globe._water.diveDepthMeters = depth;
    }
    return (await visit(finalEast)).gateAllows;
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
}

const HISTORIES = [
  [],
  [0],
  [0, 0, 0],
  [0, PLATEAU_B_EAST, 0],
  [PLATEAU_B_EAST, 0, PLATEAU_B_EAST],
];

test("the same place and state give the same answer however the camera got there: plateau A idle refuses and plateau A with a dive depth allows, after any history", async () => {
  for (const history of HISTORIES) {
    assert.equal(
      await gateAfterHistory({ history, finalEast: PLATEAU_A_EAST }),
      false,
      `idle at +20 m after ${JSON.stringify(history)}`,
    );
    assert.equal(
      await gateAfterHistory({
        history,
        finalEast: PLATEAU_A_EAST,
        depth: 5,
      }),
      true,
      `diving at +20 m after ${JSON.stringify(history)}`,
    );
    assert.equal(
      await gateAfterHistory({
        history,
        finalEast: PLATEAU_B_EAST,
        depth: 5,
      }),
      false,
      `diving at +34 m after ${JSON.stringify(history)}`,
    );
  }
});

test("NEGATIVE CONTROL (round-1 latching gate, an engine mutant): the answer at plateau A depends on the history, so the path-independence assertion is live", async () => {
  const answers = [];
  for (const history of HISTORIES) {
    answers.push(
      await gateAfterHistory({
        history,
        finalEast: PLATEAU_A_EAST,
        gate: LATCHING,
      }),
    );
  }
  // Same place, same depth (0): a read at the sea beforehand latches the 25 m
  // band, a read at plateau B (refused, writes false) unlatches it.
  assert.deepEqual(answers, [false, true, true, true, false]);
});

test("a facade with no _isDiveActive key (the base tree) reads null and gains no key", async () => {
  // MAIN has no GlobeWaterDiveGate.js: the gate is the +-110 m band and writes nothing.
  const water = {
    _disableWaterCollision: true,
    disableWaterCollision: true,
    diveDepthMeters: 0,
    canDiveAtSurfaceHeight(height) {
      return (
        this._disableWaterCollision === true &&
        Number.isFinite(height) &&
        Math.abs(height) <= 110
      );
    },
  };
  const viewer = {
    scene: {
      globeHeight: 20,
      camera: { positionCartographic: { height: 50 } },
      screenSpaceCameraController: { minimumZoomDistance: 1 },
      globe: { _water: water },
    },
  };
  const state = await vm.runInNewContext(
    `(${steps.pageReadDiveStateNoLatch.toString()})()`,
    { viewer },
  );
  assert.equal(state.gateAllows, true);
  assert.equal(state.isDiveActive, null);
  assert.equal("_isDiveActive" in water, false);
});

test("INERTNESS (on the round-1 latching gate): with the save/restore removed, the read at the sea latches and plateau A reads through the exit band", async () => {
  const live = await runCase(IDLE_CASE, { gate: LATCHING });
  assert.deepEqual(gates(live.diveGate), ["allow", "refuse"]);
  assert.deepEqual(
    live.diveGate.outcome.receipt.lateral.map((entry) => entry.isDiveActive),
    [false, false],
    "the saved value is reported, the flag is restored after each read",
  );
  assert.equal(live.verdict.pass, true, JSON.stringify(live.verdict));
  const mutated = await importMutated(STEPS_PATH, [
    ["water._isDiveActive = saved;", "void saved;"],
  ]);
  const run = await runCase(IDLE_CASE, { module: mutated, gate: LATCHING });
  assert.deepEqual(
    gates(run.diveGate),
    ["allow", "allow"],
    "the sea read latched the 25 m band, so +20 m passed",
  );
  assert.equal(run.verdict.pass, false);
});

test("INERTNESS (engine): with the exit band unreachable the diving path reads [refuse, refuse]; with it unconditional the idle path reads [allow, allow]", async () => {
  const diving = await runCase(DIVING_CASE);
  assert.deepEqual(gates(diving.diveGate), ["allow", "refuse"]);
  assert.equal(diving.verdict.pass, true, JSON.stringify(diving.verdict));
  const never = await runCase(DIVING_CASE, { gate: NEVER_IN_PROGRESS });
  assert.deepEqual(
    gates(never.diveGate),
    ["refuse", "refuse"],
    "a dive in progress never widens the band: +20 m is refused",
  );
  assert.equal(never.verdict.pass, false);

  const idle = await runCase(IDLE_CASE);
  assert.deepEqual(gates(idle.diveGate), ["allow", "refuse"]);
  const always = await runCase(IDLE_CASE, { gate: ALWAYS_IN_PROGRESS });
  assert.deepEqual(
    gates(always.diveGate),
    ["allow", "allow"],
    "the exit band at every check: idle +20 m is allowed",
  );
  assert.equal(always.verdict.pass, false);
});

// ---------------------------------------------------------------------------
// The verdict: negative control, windows, the mixed path
// ---------------------------------------------------------------------------

test("NEGATIVE CONTROL: a wrong registered path reads red, naming the step that differs", async () => {
  const { verdict } = await runCase({
    ...IDLE_CASE,
    expectedPath: ["allow", "allow"],
  });
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, undefined);
  assert.deepEqual(
    verdict.steps.map((row) => row.pass),
    [true, false],
  );
  assert.equal(verdict.steps[1].label, "plateau A");
});

test("a step off its geoid window is NOT RUN, naming the step and the window", async () => {
  const wrongWindow = {
    ...IDLE_CASE,
    step: {
      ...IDLE_CASE.step,
      lateral: {
        ...IDLE_CASE.step.lateral,
        steps: [
          IDLE_CASE.step.lateral.steps[0],
          {
            ...IDLE_CASE.step.lateral.steps[1],
            globeHeightWindow: { relativeTo: "geoid", min: 29, max: 39 },
          },
        ],
      },
    },
  };
  const { verdict } = await runCase(wrongWindow);
  assert.equal(verdict.notRun, true);
  assert.equal(verdict.pass, false);
  assert.match(verdict.reason, /globe-height-off-window: step "plateau A"/u);
  assert.match(verdict.reason, /outside \[-1, 9\] m/u);
});

test("a geoid window with the geoid unread is NOT RUN, and an ellipsoid window needs no geoid", async () => {
  const unread = await runCase(IDLE_CASE, { geoidMeters: null });
  assert.equal(unread.verdict.notRun, true);
  assert.match(unread.verdict.reason, /the geoid was not read/u);

  const ellipsoid = {
    ...IDLE_CASE,
    step: {
      ...IDLE_CASE.step,
      lateral: {
        ...IDLE_CASE.step.lateral,
        steps: [
          {
            ...IDLE_CASE.step.lateral.steps[0],
            globeHeightWindow: { relativeTo: "ellipsoid", min: -35, max: -25 },
          },
          {
            ...IDLE_CASE.step.lateral.steps[1],
            globeHeightWindow: { relativeTo: "ellipsoid", min: -15, max: -5 },
          },
        ],
      },
    },
  };
  const { verdict } = await runCase(ellipsoid, { geoidMeters: null });
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
});

test("an unreadable outcome, an unread gate and a malformed registered path are NOT RUN, never a pass", () => {
  const readable = (lateral) => ({
    diveGate: {
      expectedPath: ["allow", "refuse"],
      step: { lateral: { steps: [{ label: "a" }, { label: "b" }] } },
      outcome: { readable: true, receipt: { lateral } },
    },
  });
  const entry = (label, gate) => ({ label, gate, globeHeight: 0 });
  const unreadable = steps.diveGatePathVerdict("c", {
    diveGate: {
      expectedPath: ["allow"],
      outcome: { readable: false, reason: "wheel-unread", detail: "stayed" },
    },
  });
  assert.equal(unreadable.notRun, true);
  assert.match(unreadable.reason, /^wheel-unread: stayed/u);

  const gateUnread = steps.diveGatePathVerdict(
    "c",
    readable([entry("a", "allow"), entry("b", null)]),
  );
  assert.equal(gateUnread.notRun, true);
  assert.match(gateUnread.reason, /step "b": the gate was not read/u);

  const wrongLength = steps.diveGatePathVerdict("c", {
    diveGate: { ...readable([entry("a", "allow")]).diveGate },
  });
  assert.equal(wrongLength.notRun, true);
  assert.match(wrongLength.reason, /^expected-path-malformed:/u);

  assert.equal(steps.diveGatePathVerdict("c", { diveGate: {} }), null);
  assert.equal(steps.diveGatePathVerdict("c", {}), null);
  const noLateral = steps.diveGatePathVerdict("c", readable([]));
  assert.equal(noLateral.notRun, true);
  assert.match(noLateral.reason, /^lateral-missing:/u);
});

test("INERTNESS: a verdict that compares only the first step lets a mixed path pass", async () => {
  const mixed = { ...IDLE_CASE, expectedPath: ["allow", "allow"] };
  assert.equal((await runCase(mixed)).verdict.pass, false);
  const mutated = await importMutated(STEPS_PATH, [
    ["pass: rows.every((row) => row.pass),", "pass: rows[0].pass,"],
  ]);
  const run = await runCase(mixed, { module: mutated });
  assert.equal(run.verdict.pass, true, "the mutant reads only step one");
});

test("INERTNESS: with the window check unreachable, a step off its window passes", async () => {
  const wrongWindow = {
    ...IDLE_CASE,
    step: {
      ...IDLE_CASE.step,
      lateral: {
        ...IDLE_CASE.step.lateral,
        steps: [
          IDLE_CASE.step.lateral.steps[0],
          {
            ...IDLE_CASE.step.lateral.steps[1],
            globeHeightWindow: { relativeTo: "geoid", min: 29, max: 39 },
          },
        ],
      },
    },
  };
  assert.equal((await runCase(wrongWindow)).verdict.notRun, true);
  const mutated = await importMutated(STEPS_PATH, [
    [
      "entry.globeHeight < resolved.min ||",
      "false && entry.globeHeight < resolved.min ||",
    ],
    [
      "entry.globeHeight > resolved.max\n",
      "false && entry.globeHeight > resolved.max\n",
    ],
  ]);
  const run = await runCase(wrongWindow, { module: mutated });
  assert.equal(run.verdict.notRun, undefined);
  assert.equal(run.verdict.pass, true);
});

test("INERTNESS: with the cell page's pass-through of the registered path removed, there is no path verdict", async () => {
  assert.notEqual((await runCase(IDLE_CASE)).verdict, null);
  const mutated = await importMutated(STEPS_PATH, [
    ["? dials.diveGatePathExpected\n", "? null\n"],
  ]);
  assert.equal((await runCase(IDLE_CASE, { module: mutated })).verdict, null);
});

// ---------------------------------------------------------------------------
// The placement: where a lateral step puts the camera
// ---------------------------------------------------------------------------

test("a lateral step moves the camera by the east / north offset in metres, at the given or the current height", async () => {
  const world = makeLateralWorld();
  try {
    await world.page.evaluate(steps.pagePlaceDiveCamera, {
      lon: ORIGIN.lon,
      lat: ORIGIN.lat,
      height: 120,
      disableWaterCollision: true,
      moduleUrl: STUB_CESIUM_URL,
    });
    const hitsAfterPlacement = world.seen.accessorHits;
    const east = await world.page.evaluate(steps.pagePlaceLateralCamera, {
      lon: ORIGIN.lon,
      lat: ORIGIN.lat,
      east: 1000,
      north: 500,
      moduleUrl: STUB_CESIUM_URL,
    });
    assert.equal(east.ok, true);
    assert.equal(east.height, 120, "the current height is kept");
    // Independent derivation: the offset in the origin's local east/north frame,
    // from geocentric coordinates.
    const ecef = (lonDeg, latDeg, h) => {
      const lon = lonDeg * DEG;
      const lat = latDeg * DEG;
      const s = Math.sin(lat);
      const n = A / Math.sqrt(1 - E2 * s * s);
      return [
        (n + h) * Math.cos(lat) * Math.cos(lon),
        (n + h) * Math.cos(lat) * Math.sin(lon),
        (n * (1 - E2) + h) * s,
      ];
    };
    const p0 = ecef(ORIGIN.lon, ORIGIN.lat, 120);
    const p1 = ecef(east.lon, east.lat, east.height);
    const d = p1.map((v, i) => v - p0[i]);
    const lon0 = ORIGIN.lon * DEG;
    const lat0 = ORIGIN.lat * DEG;
    const eastDir = [-Math.sin(lon0), Math.cos(lon0), 0];
    const northDir = [
      -Math.sin(lat0) * Math.cos(lon0),
      -Math.sin(lat0) * Math.sin(lon0),
      Math.cos(lat0),
    ];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    assert.ok(Math.abs(dot(d, eastDir) - 1000) < 1, `east ${dot(d, eastDir)}`);
    assert.ok(
      Math.abs(dot(d, northDir) - 500) < 1,
      `north ${dot(d, northDir)}`,
    );

    const high = await world.page.evaluate(steps.pagePlaceLateralCamera, {
      lon: ORIGIN.lon,
      lat: ORIGIN.lat,
      east: 0,
      height: 800,
      moduleUrl: STUB_CESIUM_URL,
    });
    assert.equal(world.camera.height, 800);
    assert.equal(high.ok, true);
    assert.equal(
      world.globe._water.disableWaterCollision,
      true,
      "the flag the placement set stands",
    );
    assert.equal(
      world.seen.accessorHits,
      hitsAfterPlacement,
      "a lateral step never touches the creating accessor",
    );
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
});

test("the offset is the placement's own ENU east / north to second order: 2 km east at 62 N is 2000 m east and under 1 m off north", async () => {
  const world = makeLateralWorld();
  try {
    await world.page.evaluate(steps.pagePlaceDiveCamera, {
      lon: ORIGIN.lon,
      lat: ORIGIN.lat,
      height: 100,
      disableWaterCollision: true,
      moduleUrl: STUB_CESIUM_URL,
    });
    const placed = await world.page.evaluate(steps.pagePlaceLateralCamera, {
      lon: ORIGIN.lon,
      lat: ORIGIN.lat,
      east: 2000,
      north: 0,
      moduleUrl: STUB_CESIUM_URL,
    });
    const ecef = (lonDeg, latDeg, h) => {
      const lon = lonDeg * DEG;
      const lat = latDeg * DEG;
      const s = Math.sin(lat);
      const n = A / Math.sqrt(1 - E2 * s * s);
      return [
        (n + h) * Math.cos(lat) * Math.cos(lon),
        (n + h) * Math.cos(lat) * Math.sin(lon),
        (n * (1 - E2) + h) * s,
      ];
    };
    const p0 = ecef(ORIGIN.lon, ORIGIN.lat, 100);
    const p1 = ecef(placed.lon, placed.lat, placed.height);
    const d = p1.map((v, i) => v - p0[i]);
    const lon0 = ORIGIN.lon * DEG;
    const lat0 = ORIGIN.lat * DEG;
    const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
    const eastDir = [-Math.sin(lon0), Math.cos(lon0), 0];
    const northDir = [
      -Math.sin(lat0) * Math.cos(lon0),
      -Math.sin(lat0) * Math.sin(lon0),
      Math.cos(lat0),
    ];
    assert.ok(Math.abs(dot(d, eastDir) - 2000) < 1, `east ${dot(d, eastDir)}`);
    assert.ok(Math.abs(dot(d, northDir)) < 1, `north ${dot(d, northDir)}`);
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
});

test("a lateral step whose module cannot be imported is a placement reason, and the receipt then lists no gate for it", async () => {
  const theCase = {
    ...IDLE_CASE,
    step: {
      ...IDLE_CASE.step,
      lateral: {
        settleFramesPerStep: 2,
        steps: [{ label: "x", east: 5 }],
      },
    },
    expectedPath: ["allow"],
  };
  const world = makeLateralWorld();
  try {
    // Fail only the lateral import: the main placement loads the stub.
    const realEvaluate = world.page.evaluate;
    world.page.evaluate = (fn, arg) =>
      realEvaluate(
        fn,
        fn === steps.pagePlaceLateralCamera
          ? {
              ...arg,
              moduleUrl: "data:text/javascript,throw new Error('no build')",
            }
          : arg,
      );
    const { record, outcome } = await steps.runDiveGateSteps({
      page: world.page,
      step: theCase.step,
      settle: world.settle,
    });
    assert.equal(record.lateral[0].placed.ok, false);
    assert.match(record.lateral[0].placed.reason, /could not be imported/u);
    assert.equal(record.lateral[0].before, null);
    assert.equal(outcome.receipt.lateral[0].gate, null);
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
});

// ---------------------------------------------------------------------------
// What the engine does when the controller also reads the gate every frame
// ---------------------------------------------------------------------------

test("with the controller's per-frame clamp read, the idle path [sea, plateau A] still reads [allow, refuse] on today's engine: the clamp's read latches nothing", async () => {
  const { diveGate, verdict } = await runCase(IDLE_CASE, {
    controllerClamp: true,
  });
  assert.equal(diveGate.outcome.readable, true, diveGate.outcome.detail);
  assert.deepEqual(gates(diveGate), ["allow", "refuse"]);
  assert.deepEqual(
    diveGate.outcome.receipt.lateral.map((entry) => entry.isDiveActive),
    [null, null],
  );
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
});

test("NEGATIVE CONTROL (round-1 FINDING as a fixture: the clamp's read latches on a latching gate): the idle path reads [allow, allow] and the ruled idle refusal is lost", async () => {
  const { diveGate, verdict } = await runCase(IDLE_CASE, {
    controllerClamp: true,
    gate: LATCHING,
  });
  assert.equal(diveGate.outcome.readable, true, diveGate.outcome.detail);
  assert.deepEqual(gates(diveGate), ["allow", "allow"]);
  assert.deepEqual(
    diveGate.outcome.receipt.lateral.map((entry) => entry.isDiveActive),
    [true, true],
  );
  assert.equal(
    verdict.pass,
    false,
    "the ruled idle refusal is not what a latching engine returns",
  );
});

test("with the controller's per-frame clamp read the diving path still reads [allow, refuse]", async () => {
  const { diveGate, verdict } = await runCase(DIVING_CASE, {
    controllerClamp: true,
  });
  assert.deepEqual(gates(diveGate), ["allow", "refuse"]);
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
});

// ---------------------------------------------------------------------------
// The zoom inertia (signed Ostinedhil): a wheel notch keeps moving the camera
// for about 0.55 s after it. The world below models that tail as one more
// zoom movement on the first frame 330 to 550 ms after the last notch, on a
// clock that each rendered frame advances by 16 ms and `waitForTimeout`
// advances by its argument. A lateral step placed inside that window takes the
// tail at the new pose; over the sea at 10 m that is one dive step.
// ---------------------------------------------------------------------------

const FRAME_MS = 16;
const INERTIA_TAIL_FROM_MS = 330;
const INERTIA_TAIL_UNTIL_MS = 550;

/** The lateral world with the controller's zoom inertia and a clock. */
function inertiaWorld(options = {}) {
  const world = makeLateralWorld(options);
  let clock = 0;
  let lastWheel = null;
  let lastDelta = 0;
  let tailDone = true;
  world.seen.tails = [];
  world.seen.waits = [];
  const wheel = world.page.mouse.wheel;
  world.page.mouse.wheel = async (dx, deltaY) => {
    lastWheel = clock;
    lastDelta = deltaY;
    tailDone = false;
    return wheel(dx, deltaY);
  };
  world.page.waitForTimeout = async (ms) => {
    world.seen.waits.push(ms);
    clock += ms;
  };
  const settleOne = world.settle;
  const settle = async (frames) => {
    for (let frame = 0; frame < frames; frame++) {
      clock += FRAME_MS;
      const since = clock - lastWheel;
      if (
        !tailDone &&
        lastWheel !== null &&
        since >= INERTIA_TAIL_FROM_MS &&
        since < INERTIA_TAIL_UNTIL_MS
      ) {
        tailDone = true;
        world.seen.tails.push({ since, lon: world.camera.lon });
        // The tail: one more zoom movement the probe did not give.
        await wheel(0, lastDelta);
      }
      await settleOne(1);
    }
  };
  return { ...world, settle, now: () => clock };
}

/** One notch at the sea, then the sea at 10 m (a dive step if zoomed) and plateau A, both idle. */
const INERTIA_CASE = {
  step: {
    lon: ORIGIN.lon,
    lat: ORIGIN.lat,
    height: SEA + 40,
    disableWaterCollision: true,
    wheelNotches: 1,
    moduleUrl: STUB_CESIUM_URL,
    lateral: {
      settleFramesPerStep: 5,
      steps: [
        {
          label: "sea low",
          east: 500,
          height: SEA + 10,
          globeHeightWindow: WINDOW_SEA,
        },
        {
          label: "plateau A",
          east: PLATEAU_A_EAST,
          height: 100,
          globeHeightWindow: WINDOW_A,
        },
      ],
    },
  },
  expectedPath: ["allow", "refuse"],
};

async function runInertiaCase(module = steps, theCase = INERTIA_CASE) {
  const world = inertiaWorld();
  try {
    const { diveGate } = await module.runDiveGateCellPage({
      page: world.page,
      rig: {
        id: "lateral-inertia",
        dials: {
          diveGateStep: theCase.step,
          diveCollisionDisabled: true,
          diveGatePathExpected: theCase.expectedPath,
        },
      },
      settle: world.settle,
      now: world.now,
    });
    const verdict = module.diveGatePathVerdict(
      "cell",
      { diveGate },
      { geoidMeters: GEOID_N },
    );
    return { world, diveGate, verdict };
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
}

const NO_INERTIA_WAIT = [
  "if (remaining <= 0) {",
  "if (true || remaining <= 0) {",
];
const NO_DEPTH_CHECK = [
  "entry.diveDepthBefore !== entry.diveDepthAtPlacement",
  "false && entry.diveDepthBefore !== entry.diveDepthAtPlacement",
];

test("zoom inertia: each lateral step waits until 1,000 ms after the last notch, so the tail lands at the placement pose and the path is judged", async () => {
  const { diveGate, verdict, world } = await runInertiaCase();
  assert.equal(diveGate.outcome.readable, true, diveGate.outcome.detail);
  const lateral = diveGate.outcome.receipt.lateral;
  assert.deepEqual(
    world.seen.tails,
    [],
    "no inertia tail reached a lateral pose",
  );
  assert.equal(
    world.seen.waits.length,
    1,
    "the first step waited; the second had no new notch",
  );
  assert.ok(world.seen.waits[0] > 0);
  assert.ok(
    lateral[0].msSinceLastWheel >= steps.ZOOM_INERTIA_SETTLE_MS,
    `placed ${lateral[0].msSinceLastWheel} ms after the notch`,
  );
  assert.equal(lateral[0].inertiaWaitedMs, world.seen.waits[0]);
  assert.deepEqual(
    lateral.map((entry) => [entry.diveDepthAtPlacement, entry.diveDepthBefore]),
    [
      [0, 0],
      [0, 0],
    ],
  );
  assert.deepEqual(gates(diveGate), ["allow", "refuse"]);
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
  assert.equal(verdict.notRun, undefined);
  // Each step names the gate branch its inputs select (lib/dive-gate-inputs.mjs).
  for (const entry of lateral) {
    assert.equal(typeof entry.gateBranch, "string", JSON.stringify(entry));
  }
  assert.ok(
    diveGate.record.lastNotchInputs,
    "the inputs were read at the last notch",
  );
});

test("zoom inertia: with the wait made unreachable the tail adds a dive step at the first lateral pose, and the path reads NOT RUN naming it (mutant)", async () => {
  const mutated = await importMutated(STEPS_PATH, [NO_INERTIA_WAIT]);
  const { diveGate, verdict, world } = await runInertiaCase(mutated);
  assert.equal(
    world.seen.tails.length,
    1,
    "the tail fired at the lateral pose",
  );
  const lateral = diveGate.outcome.receipt.lateral;
  assert.equal(lateral[0].diveDepthAtPlacement, 0);
  assert.ok(lateral[0].diveDepthBefore > 0, "the tail counted a dive step");
  assert.equal(verdict.notRun, true, JSON.stringify(verdict));
  assert.notEqual(verdict.pass, true);
  assert.match(
    verdict.reason,
    /^zoom-inertia: step "sea low": the dive depth moved from 0 m to /,
  );
});

test("zoom inertia: with the wait and the depth check both unreachable the inertia's dive step reads plateau A in the exit band, a red for a kit reason (mutant)", async () => {
  const mutated = await importMutated(STEPS_PATH, [
    NO_INERTIA_WAIT,
    NO_DEPTH_CHECK,
  ]);
  const { diveGate, verdict } = await runInertiaCase(mutated);
  assert.deepEqual(gates(diveGate), ["allow", "allow"]);
  assert.equal(verdict.notRun, undefined);
  assert.equal(
    verdict.pass,
    false,
    "judged, and red: this is the red the guard turns into NOT RUN",
  );
});

/**
 * A lateral step that wheels a notch of its own, then an idle step. The wheel
 * of step one (at the sea, 10 m above it) is a dive step; its tail lands
 * 330 to 550 ms after it, so step two (plateau A at 10 m above it, in the dive
 * the wheel began) must be placed only after that tail has run out.
 */
const LATERAL_WHEEL_CASE = {
  step: {
    ...INERTIA_CASE.step,
    lateral: {
      settleFramesPerStep: 5,
      steps: [
        {
          label: "sea wheel",
          east: 500,
          height: SEA + 10,
          wheelNotches: 1,
          globeHeightWindow: WINDOW_SEA,
        },
        {
          label: "plateau A low",
          east: PLATEAU_A_EAST,
          height: PLATEAU_A + 10,
          globeHeightWindow: WINDOW_A,
        },
      ],
    },
  },
  expectedPath: ["allow", "allow"],
};

/** The lateral wheel loop's own clock read, made inert (the other clock read of that kind is the dive step's). */
const NO_LATERAL_WHEEL_CLOCK = [
  "\n          lastWheelAt = now();",
  "\n          void now();",
];

test("zoom inertia: a lateral step's own wheel is waited out too, so the idle step after it is placed after the tail and the path is judged", async () => {
  const { diveGate, verdict, world } = await runInertiaCase(
    steps,
    LATERAL_WHEEL_CASE,
  );
  assert.equal(diveGate.outcome.readable, true, diveGate.outcome.detail);
  const lateral = diveGate.outcome.receipt.lateral;
  assert.equal(
    world.seen.waits.length,
    2,
    "the first step waited out the dive step's notch and the second waited out the first step's own notch",
  );
  assert.deepEqual(world.seen.tails, [], "no inertia tail reached a pose");
  assert.ok(
    lateral[1].msSinceLastWheel >= steps.ZOOM_INERTIA_SETTLE_MS,
    `placed ${lateral[1].msSinceLastWheel} ms after the notch`,
  );
  assert.equal(lateral[1].inertiaWaitedMs, world.seen.waits[1]);
  assert.ok(
    lateral[0].diveDepthAfter > 0,
    "the first step's own wheel dived, so the second step is read inside a dive",
  );
  assert.equal(
    lateral[1].diveDepthAtPlacement,
    lateral[1].diveDepthBefore,
    "the dive depth did not move during the second step's idle settle",
  );
  assert.deepEqual(gates(diveGate), ["allow", "allow"]);
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
  assert.equal(verdict.notRun, undefined);
});

test("zoom inertia: with the lateral wheel loop's own clock read inert the second step is not waited for, the tail lands at its pose, and the path reads NOT RUN zoom-inertia (mutant)", async () => {
  const mutated = await importMutated(STEPS_PATH, [NO_LATERAL_WHEEL_CLOCK]);
  const { diveGate, verdict, world } = await runInertiaCase(
    mutated,
    LATERAL_WHEEL_CASE,
  );
  assert.equal(world.seen.waits.length, 1, "only the first step waited");
  assert.equal(world.seen.tails.length, 1, "the tail fired at a lateral pose");
  const lateral = diveGate.outcome.receipt.lateral;
  assert.ok(
    lateral[1].diveDepthBefore > lateral[1].diveDepthAtPlacement,
    "the tail counted a dive step at the second pose",
  );
  assert.equal(verdict.notRun, true, JSON.stringify(verdict));
  assert.notEqual(verdict.pass, true);
  assert.match(
    verdict.reason,
    /^zoom-inertia: step "plateau A low": the dive depth moved from /,
  );
});

test("zoom inertia: the path verdict reads a depth that moved during a settle as NOT RUN, and a record without the placement depth (banked before the guard) as before", async () => {
  const receiptOf = (lateral) => ({
    diveGate: {
      expectedPath: ["allow"],
      step: { lateral: { steps: [{}] } },
      outcome: { readable: true, receipt: { lateral } },
    },
  });
  const moved = steps.diveGatePathVerdict(
    "cell",
    receiptOf([
      {
        label: "sea",
        gate: "allow",
        globeHeight: 0,
        diveDepthAtPlacement: 0,
        diveDepthBefore: 2.5,
        msSinceLastWheel: 520,
      },
    ]),
  );
  assert.equal(moved.notRun, true);
  assert.match(
    moved.reason,
    /^zoom-inertia: step "sea": the dive depth moved from 0 m to 2\.5 m .*placed 520 ms after/,
  );
  const banked = steps.diveGatePathVerdict(
    "cell",
    receiptOf([
      { label: "sea", gate: "allow", globeHeight: 0, diveDepthBefore: 2.5 },
    ]),
  );
  assert.equal(banked.pass, true, JSON.stringify(banked));
  const still = steps.diveGatePathVerdict(
    "cell",
    receiptOf([
      {
        label: "sea",
        gate: "allow",
        globeHeight: 0,
        diveDepthAtPlacement: 2.5,
        diveDepthBefore: 2.5,
      },
    ]),
  );
  assert.equal(still.pass, true, JSON.stringify(still));
  // Mutant: the depth check unreachable judges the moved step.
  const mutated = await importMutated(STEPS_PATH, [NO_DEPTH_CHECK]);
  const judged = mutated.diveGatePathVerdict(
    "cell",
    receiptOf([
      {
        label: "sea",
        gate: "allow",
        globeHeight: 0,
        diveDepthAtPlacement: 0,
        diveDepthBefore: 2.5,
      },
    ]),
  );
  assert.equal(
    judged.pass,
    true,
    "the mutant judges a step read at a depth the path did not set",
  );
});

test("zoom inertia: the wait is skipped with no notch before, measured when the window has passed, and said when the page cannot wait", async () => {
  const none = await steps.waitOutZoomInertia({
    page: {},
    lastWheelAt: null,
    now: () => 5000,
    settleMs: 1000,
  });
  assert.deepEqual(none, {
    sinceLastWheelMs: null,
    waitedMs: 0,
    waited: false,
    reason: "no wheel notch before this step",
  });
  const passed = await steps.waitOutZoomInertia({
    page: {},
    lastWheelAt: 1000,
    now: () => 2500,
    settleMs: 1000,
  });
  assert.deepEqual(passed, {
    sinceLastWheelMs: 1500,
    waitedMs: 0,
    waited: false,
  });
  const cannot = await steps.waitOutZoomInertia({
    page: {},
    lastWheelAt: 1000,
    now: () => 1200,
    settleMs: 1000,
  });
  assert.equal(cannot.waited, false);
  assert.equal(cannot.reason, "the page has no waitForTimeout");
  let clock = 1200;
  const asked = [];
  const waited = await steps.waitOutZoomInertia({
    page: {
      waitForTimeout: async (ms) => {
        asked.push(ms);
        clock += ms;
      },
    },
    lastWheelAt: 1000,
    now: () => clock,
    settleMs: 1000,
  });
  assert.deepEqual(asked, [800]);
  assert.deepEqual(waited, {
    sinceLastWheelMs: 1000,
    waitedMs: 800,
    waited: true,
  });
});
