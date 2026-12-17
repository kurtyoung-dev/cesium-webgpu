// water-proof-rigs.spec.mjs - the twelve rigs of the water proof cells against the cell table, the landing stage's dial rules, the geoid bake and the synthetic terrain's geometry. Pure Node: no browser, no GPU, no network.
//
// @purpose Asserts rigs/water-proof-*.mjs: every WATER_PROOF_CELLS row's rig loads through loadRigs() and validates, every page of every proof cell builds a landing stage payload (no refusal, valid synthetic terrain and camera-step data), every geoid N literal in a geoid-sea rig (camera heights, dive-gate step heights and windows) equals the bake at the rig's point to 0.01 m, the plateaus lie at their stated east offsets, and each dive-gate placement and lateral step lands on the surface its height window registers, and the relief cell's 32 pages stage the land at +50 m or the column rig's seabed with the dials their names say; with negative controls and inertness mutants for the clauses it pins.
// @status ACTIVE
//
// WHAT IS REAL AND WHAT IS FAKE. The rigs, the cell table, the stage payload and
// the geoid bake are the real modules. The only fakes are two small copies of
// engine/kit rules, each named where it is used:
//   - `lateralDestination` copies the ENU-to-degrees rule of
//     lib/globe-dive-gate-steps.mjs:296-308 (pagePlaceLateralCamera: the WGS84
//     prime-vertical and meridian radii at the placement latitude, at the
//     target height);
//   - `greatCircleMeters` is the haversine on a sphere of the WGS84 semi-major
//     axis, independent of the rigs' own formula
//     (lon + east / (6378137 * cos(lat)) * 180 / PI).
//
// NEGATIVE CONTROLS. A geoid-sea rig with its camera height 1 m off N must be
// refused by the N check; a plateau moved 100 m must be refused by the distance
// check; a lateral step moved 500 m must be refused by the surface check; a rig
// with no readiness must be refused by the registry validator.
//
// MUTANTS (each makes one clause unreachable and shows the key case change):
//   - the N comparison always passes -> the 1 m-off rig passes;
//   - the plateau distance comparison always passes -> the moved plateau passes;
//   - the geoid bake shifted by 1 m (lib/synthetic-terrain-provider.mjs, loaded
//     through importMutated) -> every geoid-sea rig fails its N check.
//
// WHAT THIS CANNOT PROVE. That the engine's terrain under the camera reads the
// registered heights, and that the page draws what the headers say: the browser
// job (probe-landing-cells.mjs) reads both.
//
// Runner home: test-visual-regression-node.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cameraStepsViolations } from "./lib/camera-steps.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  LANDING_CELLS,
  pagesOfCell,
  rigForPage,
} from "./lib/landing-cell-table.mjs";
import { WATER_PROOF_CELLS } from "./lib/landing-water-proof-cells.mjs";
import { loadRigs, validateRig } from "./lib/rig-registry.mjs";
import {
  loadGeoidGrid,
  sampleGeoidDegrees,
  syntheticTerrainPayload,
  syntheticTerrainViolations,
} from "./lib/synthetic-terrain-provider.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TERRAIN_MODULE = path.join(here, "lib", "synthetic-terrain-provider.mjs");

const NADIR = -1.5707963267948966;
const SEMI_MAJOR = 6378137.0;

/** What the brief fixes per rig; heights that carry N are checked separately. */
const EXPECTED = Object.freeze({
  "water-proof-fft-lid-geoid": {
    cell: "E-FFT-lid-geoid",
    renderers: ["webgpu"],
    camera: { lon: 78, lat: 2, heading: 0, pitch: NADIR },
    clock: "2026-06-21T06:30:00Z",
    fftOcean: true,
  },
  "water-proof-fft-lid-seabed": {
    cell: "E-FFT-lid-seabed",
    renderers: ["webgpu"],
    camera: { lon: -140, lat: 20, height: 300, heading: 0, pitch: NADIR },
    clock: "2026-06-21T21:00:00Z",
    fftOcean: true,
  },
  "water-proof-dive-30-pan": {
    cell: "E-DIVE-30",
    renderers: ["webgl", "webgpu"],
    camera: { lon: -140, lat: 20, height: 10, heading: 0, pitch: -0.35 },
    clock: "2026-06-21T21:00:00Z",
    fftOcean: false,
    // The submersible lamp is compared across pages (lamp on against off), so
    // the wave epoch is pinned to the clock although the FFT ocean is not set.
    epochPinned: true,
  },
  "water-proof-fft-column-seabed": {
    cell: "E-FFT-column",
    renderers: ["webgpu"],
    camera: { lon: -140, lat: 20, height: 40, heading: 0, pitch: -0.6 },
    clock: "2026-06-21T21:00:00Z",
    fftOcean: true,
  },
  "water-proof-fft-relief-land": {
    cell: "E-FFT-relief",
    renderers: ["webgpu"],
    camera: { lon: -140, lat: 20, height: 600, heading: 0, pitch: -0.6 },
    clock: "2026-06-21T21:00:00Z",
    fftOcean: true,
  },
  "water-proof-fft-rebase-80m": {
    cell: "E-FFT-rebase",
    renderers: ["webgpu"],
    camera: { lon: -140, lat: 20, height: 80, heading: 0, pitch: NADIR },
    clock: "2026-06-21T21:00:00Z",
    fftOcean: true,
  },
  "water-proof-fft-drive-12km": {
    cell: "E-FFT-drive",
    renderers: ["webgpu"],
    camera: { lon: -140, lat: 20, height: 80, heading: 0, pitch: NADIR },
    clock: "2026-06-21T21:00:00Z",
    fftOcean: true,
  },
  "water-proof-dg-geoid-sea": {
    cell: "E-DG-geoid-sea",
    renderers: ["webgl", "webgpu"],
    camera: { lon: 78, lat: 2, heading: 0, pitch: -0.6 },
    clock: "2026-06-21T06:30:00Z",
    fftOcean: false,
    gateOnly: true,
  },
  "water-proof-dg-bluff-idle": {
    cell: "E-DG-bluff-idle",
    renderers: ["webgl", "webgpu"],
    camera: { lon: 78, lat: 2, heading: 0, pitch: -0.6 },
    clock: "2026-06-21T06:30:00Z",
    fftOcean: false,
    gateOnly: true,
  },
  "water-proof-dg-bluff-diving": {
    cell: "E-DG-bluff-diving",
    renderers: ["webgl", "webgpu"],
    camera: { lon: 78, lat: 2, heading: 0, pitch: -0.6 },
    clock: "2026-06-21T06:30:00Z",
    fftOcean: false,
    gateOnly: true,
  },
  "water-proof-dg-upsampled": {
    cell: "E-DG-upsampled-offline",
    renderers: ["webgl", "webgpu"],
    camera: { lon: 78, lat: 2, heading: 0, pitch: -0.6 },
    clock: "2026-06-21T06:30:00Z",
    fftOcean: false,
    gateOnly: true,
  },
  "water-proof-own-mask-identity": {
    cell: "E-OWNMASK-id",
    renderers: ["webgl", "webgpu"],
    camera: { lon: -140, lat: 19.97, height: 6000, heading: 0, pitch: -0.5 },
    clock: "2026-06-21T21:00:00Z",
    fftOcean: false,
  },
});

/**
 * The N-bearing literals of each geoid-sea rig: where in the rig the number
 * is, and the offset from N it must equal. A lateral window with
 * `relativeTo: "geoid"` carries no N and is not listed.
 */
const N_LITERALS = Object.freeze({
  "water-proof-fft-lid-geoid": [{ at: "camera.height", offset: 300 }],
  "water-proof-dg-geoid-sea": [
    { at: "camera.height", offset: 150 },
    { at: "dials.diveGateStep.height", offset: 150 },
    { at: "dials.diveGateStep.globeHeightWindow.min", offset: -1 },
    { at: "dials.diveGateStep.globeHeightWindow.max", offset: 1 },
  ],
  "water-proof-dg-upsampled": [
    { at: "camera.height", offset: 150 },
    { at: "dials.diveGateStep.height", offset: 150 },
    { at: "dials.diveGateStep.globeHeightWindow.min", offset: -2 },
    { at: "dials.diveGateStep.globeHeightWindow.max", offset: 2 },
  ],
  "water-proof-dg-bluff-idle": [
    { at: "camera.height", offset: 150 },
    { at: "dials.diveGateStep.height", offset: 120 },
    { at: "dials.diveGateStep.globeHeightWindow.min", offset: 33 },
    { at: "dials.diveGateStep.globeHeightWindow.max", offset: 35 },
    { at: "dials.diveGateStep.lateral.steps.0.height", offset: 60 },
    { at: "dials.diveGateStep.lateral.steps.1.height", offset: 60 },
  ],
  "water-proof-dg-bluff-diving": [
    { at: "camera.height", offset: 150 },
    { at: "dials.diveGateStep.height", offset: 150 },
    { at: "dials.diveGateStep.globeHeightWindow.min", offset: -1 },
    { at: "dials.diveGateStep.globeHeightWindow.max", offset: 1 },
    { at: "dials.diveGateStep.lateral.steps.0.height", offset: 60 },
    { at: "dials.diveGateStep.lateral.steps.1.height", offset: 60 },
  ],
});

/** The plateau east offsets of the bluff rigs, metres east of (78, 2). */
const PLATEAU_EAST = Object.freeze({ A: 1000, B: 2000 });
const BLUFF_RIGS = Object.freeze([
  "water-proof-dg-bluff-idle",
  "water-proof-dg-bluff-diving",
]);

/** 0.01 m: the rounding of an N literal. */
const N_TOLERANCE_METERS = 0.005 + 1e-9;
/** Plateau positions are written to 6 decimals; 1 m is the brief's bound. */
const PLATEAU_TOLERANCE_METERS = 1;

// ---------------------------------------------------------------------------
// The check helpers. The two that carry a mutant are self-contained (their
// source is re-imported with one clause made unreachable).
// ---------------------------------------------------------------------------

/**
 * The N-bearing literals of a rig that are not N + offset.
 *
 * @param {object} rig A rig record.
 * @param {Array<{at: string, offset: number}>} expectations Dotted paths into the rig.
 * @param {number} geoidMeters N at the rig's point.
 * @param {number} toleranceMeters The match tolerance.
 * @returns {string[]} One sentence per literal that does not match.
 */
function nLiteralFailures(rig, expectations, geoidMeters, toleranceMeters) {
  const failures = [];
  for (const { at, offset } of expectations) {
    const actual = at.split(".").reduce((node, key) => node?.[key], rig);
    const expected = geoidMeters + offset;
    if (!(Math.abs(actual - expected) <= toleranceMeters)) {
      failures.push(
        `${rig.id} ${at}: ${actual} is not N + ${offset} = ${expected}`,
      );
    }
  }
  return failures;
}

/**
 * The plateaus that are not at their stated east offset from the origin.
 *
 * @param {Array<{id: string, lon: number, lat: number}>} plateaus The terrain's plateaus.
 * @param {Record<string, number>} expectedEast Metres east of the origin, by plateau id.
 * @param {{lon: number, lat: number}} origin The point the offsets are from.
 * @param {number} toleranceMeters The match tolerance.
 * @param {(a: object, b: object) => number} distanceMeters Great-circle distance.
 * @returns {string[]} One sentence per plateau that does not match.
 */
function plateauDistanceFailures(
  plateaus,
  expectedEast,
  origin,
  toleranceMeters,
  distanceMeters,
) {
  const failures = [];
  for (const plateau of plateaus) {
    const want = expectedEast[plateau.id];
    const distance = distanceMeters(origin, plateau);
    if (!(Math.abs(distance - want) <= toleranceMeters)) {
      failures.push(
        `plateau ${plateau.id} is ${distance.toFixed(2)} m from the origin, not ${want} m`,
      );
    }
  }
  return failures;
}

/** Re-import a self-contained function with one anchor replaced (exactly once). */
async function mutatedFunction(fn, anchor, replacement) {
  const source = fn.toString().replace(/\r\n/g, "\n");
  const count = source.split(anchor).length - 1;
  assert.equal(count, 1, `the mutant anchor must occur once, found ${count}`);
  const body = source.replace(anchor, () => replacement);
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(`export ${body}`).toString("base64")}`
  );
  return module[fn.name];
}

/** Haversine on a sphere of the WGS84 semi-major axis. Independent of the rigs' formula. */
function greatCircleMeters(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * SEMI_MAJOR * Math.asin(Math.sqrt(h));
}

/**
 * Where a lateral step puts the camera: the placement lon/lat shifted by the
 * east/north metres. Copies the rule of lib/globe-dive-gate-steps.mjs:296-308
 * (pagePlaceLateralCamera): WGS84 radii of curvature at the placement latitude,
 * east over (prime vertical + target height) * cos(lat), north over (meridian +
 * target height).
 */
function lateralDestination({ lon, lat, east = 0, north = 0, height }) {
  const eccentricitySquared = 0.0066943799901413165;
  const latRad = (lat * Math.PI) / 180;
  const sine = Math.sin(latRad);
  const w = Math.sqrt(1 - eccentricitySquared * sine * sine);
  const primeVertical = SEMI_MAJOR / w;
  const meridian = (SEMI_MAJOR * (1 - eccentricitySquared)) / (w * w * w);
  return {
    lon:
      lon +
      ((east / ((primeVertical + height) * Math.cos(latRad))) * 180) / Math.PI,
    lat: lat + ((north / (meridian + height)) * 180) / Math.PI,
  };
}

/**
 * Where the dive-gate placements of a bluff rig land, against the surface each
 * registers: the main step and every lateral step must stand on the plateau
 * (or the open sea) whose height their window names.
 *
 * @returns {string[]} One sentence per placement that is off its surface.
 */
function surfaceFailures(rig, geoidMeters) {
  const failures = [];
  const plateaus = rig.dials.terrain.plateaus ?? [];
  const step = rig.dials.diveGateStep;
  const surfaceAbove = (point) => {
    const under = plateaus.find(
      (plateau) => greatCircleMeters(point, plateau) <= plateau.radiusMeters,
    );
    return under === undefined ? 0 : under.heightAboveBaseMeters;
  };
  const check = (label, point, window, absolute) => {
    const above = surfaceAbove(point);
    const centre = (window.min + window.max) / 2;
    const want = absolute ? geoidMeters + above : above;
    if (Math.abs(centre - want) > 1e-6) {
      failures.push(
        `${rig.id} ${label}: the window centre ${centre} is not the surface ${want} (the point stands ${above} m above the sea)`,
      );
    }
    if (window.max - window.min > 4 + 1e-9) {
      failures.push(`${rig.id} ${label}: the window is wider than 4 m`);
    }
  };
  check("main", step, step.globeHeightWindow, true);
  for (const item of step.lateral?.steps ?? []) {
    const point = lateralDestination({
      lon: step.lon,
      lat: step.lat,
      east: item.east ?? 0,
      north: item.north ?? 0,
      height: item.height,
    });
    check(
      item.label,
      point,
      item.globeHeightWindow,
      item.globeHeightWindow.relativeTo !== "geoid",
    );
  }
  return failures;
}

/** Every key that carries a height in a rig's camera and dive-gate step. */
function heightPaths(rig) {
  const paths = ["camera.height"];
  const step = rig.dials?.diveGateStep;
  if (step) {
    paths.push("dials.diveGateStep.height");
    if (step.globeHeightWindow) {
      paths.push(
        "dials.diveGateStep.globeHeightWindow.min",
        "dials.diveGateStep.globeHeightWindow.max",
      );
    }
    (step.lateral?.steps ?? []).forEach((item, index) => {
      if (item.height !== undefined) {
        paths.push(`dials.diveGateStep.lateral.steps.${index}.height`);
      }
    });
  }
  return paths;
}

// ---------------------------------------------------------------------------
// Fixtures: the registry, the stage payloads, the bake.
// ---------------------------------------------------------------------------

const rigs = await loadRigs();
const rigsById = new Map(rigs.map((rig) => [rig.id, rig]));
const proofRigIds = Object.keys(EXPECTED);
const grid = loadGeoidGrid();

/** The proof cells keyed by the rig they run. */
const cellOfRig = new Map(
  Object.entries(WATER_PROOF_CELLS).map(([cell, row]) => [row.rig, cell]),
);

/** The rig's first page, staged: the rig with that page's variant dials laid over. */
function stagedRig(rigId, page = null) {
  const rig = rigsById.get(rigId);
  const cell = cellOfRig.get(rigId);
  const entry = { cell, page: page ?? pagesOfCell(WATER_PROOF_CELLS[cell])[0] };
  return rigForPage(rig, entry);
}

/** N at the point a rig's camera stands over, from the stage payload's own bake. */
function bakedGeoid(rigId) {
  const payload = landingStagePayload(stagedRig(rigId));
  return payload.syntheticTerrain?.bakedAt?.geoidMeters ?? null;
}

// ---------------------------------------------------------------------------
// 1. The registry.
// ---------------------------------------------------------------------------

test("every proof cell's rig loads through the registry and validates", () => {
  assert.equal(proofRigIds.length, 12);
  for (const rigId of proofRigIds) {
    const rig = rigsById.get(rigId);
    assert.ok(rig, `${rigId} is in the registry`);
    assert.deepEqual(validateRig(rig), [], `${rigId} validates`);
  }
  for (const [cell, row] of Object.entries(WATER_PROOF_CELLS)) {
    assert.ok(
      rigsById.has(row.rig),
      `${cell}: rig ${row.rig} is in the registry`,
    );
    assert.ok(LANDING_CELLS[cell], `${cell} is in the landing table`);
  }
  assert.deepEqual(
    [...cellOfRig.keys()].filter((id) => id.startsWith("water-proof-")).sort(),
    [...proofRigIds].sort(),
    "the cells name exactly the twelve new rigs",
  );
  assert.equal(new Set(rigs.map((rig) => rig.id)).size, rigs.length);
});

test("the registry validator refuses a proof rig with no readiness (negative control)", () => {
  const { readiness, ...rest } = rigsById.get("water-proof-fft-lid-geoid");
  assert.ok(readiness);
  assert.notDeepEqual(validateRig(rest), []);
});

test("each rig carries the brief's pose, clock, renderers and common fields", () => {
  for (const rigId of proofRigIds) {
    const rig = rigsById.get(rigId);
    const want = EXPECTED[rigId];
    assert.equal(
      LANDING_CELLS[want.cell].rig,
      rigId,
      `${rigId} is ${want.cell}'s rig`,
    );
    assert.equal(rig.page, "Apps/CesiumViewer/index.html", rigId);
    assert.deepEqual(rig.tags, ["water"], rigId);
    assert.deepEqual(rig.viewport, { width: 1280, height: 720 }, rigId);
    assert.deepEqual(
      rig.readiness,
      { kind: "settleFrames", frames: 120 },
      rigId,
    );
    assert.deepEqual(rig.renderers, want.renderers, rigId);
    assert.equal(rig.clock, want.clock, rigId);
    assert.equal(
      rig.declaredBy,
      "the water proof cells of the second water Edge job (lib/landing-water-proof-cells.mjs)",
      rigId,
    );
    assert.equal(rig.dials.pinClock, true, rigId);
    assert.equal(rig.dials.imagery, "naturalEarth", rigId);
    assert.equal(typeof rig.description, "string", rigId);
    for (const [key, value] of Object.entries(want.camera)) {
      assert.equal(rig.camera[key], value, `${rigId} camera.${key}`);
    }
    assert.equal(rig.camera.roll, 0, rigId);
    if (want.fftOcean) {
      assert.equal(rig.dials.waterOceanEnabled, true, rigId);
      assert.equal(rig.dials.enableEnhancedOcean, true, rigId);
      assert.equal(
        rig.dials.waterSimulationEpoch,
        rig.clock,
        `${rigId} epoch is the clock`,
      );
    } else if (want.epochPinned === true) {
      // A rig with the lamp pins the epoch: the globe's own wave clock adopts the
      // first timed frame of each page load when none is pinned, so two loads of
      // one page showed different seas (the ranges of three loads read 11.395,
      // 7.332 and 0.670) and a lamp-on page could not be set against a lamp-off one.
      assert.equal(
        rig.dials.waterSimulationEpoch,
        rig.clock,
        `${rigId} epoch is the clock`,
      );
    } else {
      assert.equal(rig.dials.waterSimulationEpoch, undefined, rigId);
    }
    assert.equal(rig.frames, want.gateOnly ? "gate-only" : undefined, rigId);
  }
});

test("the own-mask identity rig sets no water dial at all", () => {
  const dials = rigsById.get("water-proof-own-mask-identity").dials;
  assert.deepEqual(Object.keys(dials).sort(), [
    "imagery",
    "pinClock",
    "terrain",
  ]);
  assert.deepEqual(dials.terrain, {
    kind: "synthetic",
    base: "flat",
    heightMeters: 0,
    plateaus: [
      {
        id: "island",
        lon: -140,
        lat: 20.0,
        radiusMeters: 2500,
        heightAboveBaseMeters: 40,
      },
    ],
    ownWaterMask: "water-except-plateaus",
  });
});

// ---------------------------------------------------------------------------
// 2. The landing stage accepts every page of every proof cell.
// ---------------------------------------------------------------------------

test("every page of every proof cell builds a landing stage payload", () => {
  let pages = 0;
  for (const [cell, row] of Object.entries(WATER_PROOF_CELLS)) {
    if (!proofRigIds.includes(row.rig)) {
      continue;
    }
    for (const page of pagesOfCell(row)) {
      const rig = rigForPage(rigsById.get(row.rig), { cell, page });
      let payload;
      assert.doesNotThrow(() => {
        payload = landingStagePayload(rig);
      }, `${cell}/${page} stages`);
      assert.equal(payload.rigId, row.rig);
      pages += 1;
      const terrain = rig.dials.terrain;
      if (terrain !== null && typeof terrain === "object") {
        assert.deepEqual(
          syntheticTerrainViolations(terrain),
          [],
          `${cell}/${page} terrain`,
        );
        assert.equal(payload.syntheticTerrain.kind, "synthetic");
      }
      if (rig.dials.cameraSteps !== undefined) {
        assert.deepEqual(
          cameraStepsViolations(rig.dials.cameraSteps),
          [],
          `${cell}/${page} cameraSteps`,
        );
        assert.ok(payload.stepDials.includes("cameraSteps"));
      }
    }
  }
  // Pages over the twelve rigs: lid-geoid 2, lid-seabed 2, dive-30 4 (lamp on and off at 30 m and 200 m), column 8, relief 32 (eight settings, the land and the seabed, the ocean on and off), rebase 2, drive 1, four dive-gate cells 2 each, own-mask 1.
  assert.equal(pages, 2 + 2 + 4 + 8 + 32 + 2 + 1 + 2 * 4 + 1);
});

test("the camera-step dials are the shapes the brief fixes", () => {
  const dive = rigsById.get("water-proof-dive-30-pan").dials;
  assert.deepEqual(
    dive.cameraSteps.steps.map((s) => [s.label, s.east]),
    [
      ["e0", 0],
      ["e2", 2],
      ["e4", 4],
      ["e6", 6],
      ["e8", 8],
    ],
  );
  assert.equal(dive.waterDisableCollision, true);
  assert.equal(dive.waterDiveDepthMeters, 30);
  assert.equal(dive.waterSubmersibleLight, true);
  const rebase = rigsById.get("water-proof-fft-rebase-80m").dials.cameraSteps;
  assert.deepEqual(
    rebase.steps.map((s) => [s.label, s.east ?? 0]),
    [
      ["O", 0],
      ["e11998", 11998],
      ["e11999", 11999],
      ["e12000.5", 12000.5],
      ["e12001.5", 12001.5],
    ],
  );
  assert.deepEqual(rebase.readback, {
    field: "foam",
    atLabels: ["e11999", "e12000.5"],
  });
  assert.equal(LANDING_CELLS["E-FFT-rebase"].proof.rebaseStepIndex, 3);
  assert.deepEqual(
    rigsById.get("water-proof-fft-drive-12km").dials.cameraSteps,
    {
      mode: "drive",
      drive: { east: 12500, frames: 750 },
      settleFrames: 30,
      capture: true,
    },
  );
});

test("the lid cell's ellipsoid page lays the ellipsoid and 300 m; the seabed rigs lay -20 m", () => {
  const ellipsoid = stagedRig("water-proof-fft-lid-geoid", "ellipsoid-red");
  const payload = landingStagePayload(ellipsoid);
  assert.equal(ellipsoid.dials.terrain, "ellipsoid");
  assert.equal(payload.camera.height, 300);
  assert.equal(payload.syntheticTerrain ?? null, null);
  assert.equal(ellipsoid.dials.globeFragmentDebug, "force-red");
  for (const rigId of [
    "water-proof-fft-lid-seabed",
    "water-proof-fft-column-seabed",
  ]) {
    const dials = rigsById.get(rigId).dials;
    assert.equal(dials.terrain.base, "flat", rigId);
    assert.equal(dials.terrain.heightMeters, -20, rigId);
    assert.equal(dials.waterOceanVerticalDatum, "ELLIPSOID", rigId);
    assert.equal(dials.waterTideEnabled, false, rigId);
  }
  assert.equal(
    rigsById.get("water-proof-fft-lid-seabed").dials.globeFragmentDebug,
    undefined,
    "the seabed cell's pages lay the debug mode",
  );
  assert.equal(
    rigsById.get("water-proof-dg-upsampled").dials.terrain.maxLevel,
    6,
  );
});

// ---------------------------------------------------------------------------
// 3. The N literals against the bake.
// ---------------------------------------------------------------------------

test("the bake at (78, 2) is the grid's N, and the geoid-sea pages bake it", () => {
  const n = sampleGeoidDegrees(grid, 78, 2);
  assert.ok(
    Math.abs(n - -103.53) < 0.005,
    `N at (78, 2) is about -103.53 m, got ${n}`,
  );
  for (const rigId of Object.keys(N_LITERALS)) {
    const baked = bakedGeoid(rigId);
    assert.ok(Number.isFinite(baked), `${rigId} bakes N`);
    assert.ok(
      Math.abs(
        baked -
          sampleGeoidDegrees(
            grid,
            EXPECTED[rigId].camera.lon,
            EXPECTED[rigId].camera.lat,
          ),
      ) < 1e-9,
      `${rigId} bakes the grid's N`,
    );
  }
});

test("every geoid N literal in a rig equals the bake at the rig's point to 0.01 m", () => {
  for (const [rigId, expectations] of Object.entries(N_LITERALS)) {
    const rig = rigsById.get(rigId);
    assert.deepEqual(
      nLiteralFailures(
        rig,
        expectations,
        bakedGeoid(rigId),
        N_TOLERANCE_METERS,
      ),
      [],
      rigId,
    );
    // Each literal is written rounded to 0.01 m.
    for (const { at } of expectations) {
      const value = at.split(".").reduce((node, key) => node?.[key], rig);
      assert.equal(
        Math.round(value * 100) / 100,
        value,
        `${rigId} ${at} is a 0.01 m literal`,
      );
    }
  }
});

test("no height of a geoid-sea rig escapes the N table", () => {
  for (const [rigId, expectations] of Object.entries(N_LITERALS)) {
    const listed = new Set(expectations.map((e) => e.at));
    for (const at of heightPaths(rigsById.get(rigId))) {
      assert.ok(
        listed.has(at),
        `${rigId} ${at} carries a height the table does not pin`,
      );
    }
    for (const at of listed) {
      assert.ok(
        heightPaths(rigsById.get(rigId)).includes(at),
        `${rigId} ${at} is a real height`,
      );
    }
  }
});

test("a rig copy with N off by 1 m is refused (negative control)", () => {
  const rig = rigsById.get("water-proof-fft-lid-geoid");
  const off = {
    ...rig,
    camera: { ...rig.camera, height: rig.camera.height + 1 },
  };
  const failures = nLiteralFailures(
    off,
    N_LITERALS["water-proof-fft-lid-geoid"],
    bakedGeoid("water-proof-fft-lid-geoid"),
    N_TOLERANCE_METERS,
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /camera\.height/);
  // And a window edge off by 1 m in a dive-gate rig.
  const gate = rigsById.get("water-proof-dg-geoid-sea");
  const offWindow = structuredClone(gate);
  offWindow.dials.diveGateStep.globeHeightWindow.max += 1;
  assert.equal(
    nLiteralFailures(
      offWindow,
      N_LITERALS["water-proof-dg-geoid-sea"],
      bakedGeoid("water-proof-dg-geoid-sea"),
      N_TOLERANCE_METERS,
    ).length,
    1,
  );
});

test("mutant: the N comparison always passes -> the 1 m case reads green", async () => {
  const mutated = await mutatedFunction(
    nLiteralFailures,
    "if (!(Math.abs(actual - expected) <= toleranceMeters)) {",
    "if (false && !(Math.abs(actual - expected) <= toleranceMeters)) {",
  );
  const rig = rigsById.get("water-proof-fft-lid-geoid");
  const off = {
    ...rig,
    camera: { ...rig.camera, height: rig.camera.height + 1 },
  };
  const n = bakedGeoid("water-proof-fft-lid-geoid");
  const expectations = N_LITERALS["water-proof-fft-lid-geoid"];
  assert.equal(
    nLiteralFailures(off, expectations, n, N_TOLERANCE_METERS).length,
    1,
  );
  assert.deepEqual(mutated(off, expectations, n, N_TOLERANCE_METERS), []);
});

test("mutant: the geoid bake shifted by 1 m -> every geoid-sea rig fails its N check", async () => {
  const mutatedTerrain = await importMutated(TERRAIN_MODULE, [
    [
      "return h * (1.0 / grid.unitsPerMetre);",
      "return h * (1.0 / grid.unitsPerMetre) + 1;",
    ],
  ]);
  for (const [rigId, expectations] of Object.entries(N_LITERALS)) {
    const rig = rigsById.get(rigId);
    const staged = stagedRig(rigId);
    const payload = mutatedTerrain.syntheticTerrainPayload(
      staged.dials.terrain,
      {
        camera: staged.camera,
      },
    );
    const realPayload = syntheticTerrainPayload(staged.dials.terrain, {
      camera: staged.camera,
    });
    assert.ok(
      Math.abs(
        payload.bakedAt.geoidMeters - realPayload.bakedAt.geoidMeters - 1,
      ) < 1e-9,
      `${rigId}: the mutant moved the bake by 1 m`,
    );
    assert.deepEqual(
      nLiteralFailures(
        rig,
        expectations,
        realPayload.bakedAt.geoidMeters,
        N_TOLERANCE_METERS,
      ),
      [],
      `${rigId} passes against the real bake`,
    );
    assert.equal(
      nLiteralFailures(
        rig,
        expectations,
        payload.bakedAt.geoidMeters,
        N_TOLERANCE_METERS,
      ).length,
      expectations.length,
      `${rigId} fails every literal against the shifted bake`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. The plateaus.
// ---------------------------------------------------------------------------

test("the bluff rigs' plateaus lie at their stated east offsets within 1 m", () => {
  for (const rigId of BLUFF_RIGS) {
    const rig = rigsById.get(rigId);
    const plateaus = rig.dials.terrain.plateaus;
    assert.deepEqual(
      plateaus.map((p) => p.id),
      ["A", "B"],
      rigId,
    );
    assert.deepEqual(
      plateaus.map((p) => [p.radiusMeters, p.heightAboveBaseMeters]),
      [
        [300, 20],
        [300, 34],
      ],
      rigId,
    );
    assert.deepEqual(
      plateauDistanceFailures(
        plateaus,
        PLATEAU_EAST,
        { lon: 78, lat: 2 },
        PLATEAU_TOLERANCE_METERS,
        greatCircleMeters,
      ),
      [],
      rigId,
    );
    assert.equal(rig.dials.terrain.base, "geoidSea", rigId);
    assert.equal(rig.dials.terrain.ownWaterMask, undefined, rigId);
  }
  // The two bluff rigs lay one terrain.
  assert.deepEqual(
    rigsById.get(BLUFF_RIGS[0]).dials.terrain,
    rigsById.get(BLUFF_RIGS[1]).dials.terrain,
  );
});

test("a plateau moved 100 m is refused (negative control)", () => {
  const plateaus = structuredClone(
    rigsById.get(BLUFF_RIGS[0]).dials.terrain.plateaus,
  );
  plateaus[0].lon +=
    (100 / (SEMI_MAJOR * Math.cos((2 * Math.PI) / 180))) * (180 / Math.PI);
  const failures = plateauDistanceFailures(
    plateaus,
    PLATEAU_EAST,
    { lon: 78, lat: 2 },
    PLATEAU_TOLERANCE_METERS,
    greatCircleMeters,
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /plateau A/);
});

test("mutant: the plateau distance comparison always passes -> the moved plateau reads green", async () => {
  const mutated = await mutatedFunction(
    plateauDistanceFailures,
    "if (!(Math.abs(distance - want) <= toleranceMeters)) {",
    "if (false && !(Math.abs(distance - want) <= toleranceMeters)) {",
  );
  const plateaus = structuredClone(
    rigsById.get(BLUFF_RIGS[0]).dials.terrain.plateaus,
  );
  plateaus[1].lon += 0.001;
  const args = [
    plateaus,
    PLATEAU_EAST,
    { lon: 78, lat: 2 },
    PLATEAU_TOLERANCE_METERS,
    greatCircleMeters,
  ];
  assert.equal(plateauDistanceFailures(...args).length, 1);
  assert.deepEqual(mutated(...args), []);
});

test("each dive-gate placement stands on the surface its window registers", () => {
  for (const rigId of BLUFF_RIGS) {
    const rig = rigsById.get(rigId);
    const n = bakedGeoid(rigId);
    assert.deepEqual(surfaceFailures(rig, n), [], rigId);
  }
  // The main steps: idle over plateau B, diving at the open sea point.
  const idle = rigsById.get("water-proof-dg-bluff-idle").dials.diveGateStep;
  const b = rigsById.get("water-proof-dg-bluff-idle").dials.terrain.plateaus[1];
  assert.ok(
    greatCircleMeters(idle, b) < 1,
    "the idle main step is over the centre of B",
  );
  assert.equal(idle.wheelNotches, 1);
  assert.deepEqual(
    idle.lateral.steps.map((s) => [s.label, s.east, s.wheelNotches]),
    [
      ["sea", -2000, 0],
      ["plateau-A", -1000, 0],
    ],
  );
  assert.equal(idle.lateral.settleFramesPerStep, 30);
  const diving = rigsById.get("water-proof-dg-bluff-diving").dials.diveGateStep;
  assert.equal(diving.lon, 78);
  assert.equal(diving.lat, 2);
  assert.equal(diving.wheelNotches, 12);
  assert.deepEqual(
    diving.lateral.steps.map((s) => [s.label, s.east, s.wheelNotches]),
    [
      ["plateau-A", 1000, 1],
      ["plateau-B", 2000, 1],
    ],
  );
  assert.equal(diving.lateral.settleFramesPerStep, 30);
});

test("a lateral step moved 500 m off its plateau is refused (negative control)", () => {
  const rig = structuredClone(rigsById.get("water-proof-dg-bluff-idle"));
  rig.dials.diveGateStep.lateral.steps[1].east = -1500;
  const failures = surfaceFailures(
    rig,
    bakedGeoid("water-proof-dg-bluff-idle"),
  );
  assert.equal(failures.length, 1);
  assert.match(failures[0], /plateau-A/);
});

// ---------------------------------------------------------------------------
// 5. The dive-gate rigs agree with their cells.
// ---------------------------------------------------------------------------

test("each dive-gate rig carries its cell's dive-page expectations and a matching path", () => {
  for (const rigId of Object.keys(EXPECTED).filter(
    (id) => EXPECTED[id].gateOnly,
  )) {
    const rig = rigsById.get(rigId);
    const row = WATER_PROOF_CELLS[EXPECTED[rigId].cell];
    assert.equal(row.kind, "dive-gate", rigId);
    assert.equal(
      rig.dials.diveCollisionDisabled,
      row.variants.dive.diveCollisionDisabled,
      rigId,
    );
    assert.equal(
      rig.dials.diveGateExpected,
      row.variants.dive.diveGateExpected,
      rigId,
    );
    assert.deepEqual(
      rig.dials.diveGatePathExpected,
      row.variants.dive.diveGatePathExpected,
      rigId,
    );
    const lateral = rig.dials.diveGateStep.lateral;
    if (lateral === undefined) {
      assert.equal(rig.dials.diveGatePathExpected, undefined, rigId);
    } else {
      assert.equal(
        rig.dials.diveGatePathExpected.length,
        lateral.steps.length,
        rigId,
      );
      assert.deepEqual(
        row.variants.control.diveGatePathExpected.length,
        lateral.steps.length,
        rigId,
      );
      // Keys runLateralSteps (lib/globe-dive-gate-steps.mjs:412-447) reads.
      for (const item of lateral.steps) {
        assert.deepEqual(
          Object.keys(item).filter(
            (key) =>
              ![
                "label",
                "east",
                "north",
                "height",
                "wheelNotches",
                "globeHeightWindow",
              ].includes(key),
          ),
          [],
          `${rigId} ${item.label}`,
        );
      }
      assert.equal(
        new Set(lateral.steps.map((s) => s.label)).size,
        lateral.steps.length,
      );
    }
    const step = rig.dials.diveGateStep;
    assert.equal(step.settleFramesBeforeFirst, 120, rigId);
    assert.equal(step.settleFramesPerNotch, 30, rigId);
    for (const page of row.geoidReceipt.pages) {
      assert.ok(
        pagesOfCell(row).includes(page),
        `${rigId} receipt page ${page}`,
      );
    }
  }
  assert.equal(
    rigsById.get("water-proof-dg-geoid-sea").dials.diveGateStep.wheelNotches,
    12,
  );
  assert.deepEqual(pagesOfCell(WATER_PROOF_CELLS["E-FFT-lid-geoid"]), [
    "geoid-red",
    "ellipsoid-red",
  ]);
  assert.deepEqual(WATER_PROOF_CELLS["E-FFT-lid-geoid"].geoidReceipt.pages, [
    "geoid-red",
  ]);
});

// ---------------------------------------------------------------------------
// Round 3: the dive cell's four pages and the globe cell's seven.
// ---------------------------------------------------------------------------

/** A copy of a dial table without the named keys. */
const dialsWithout = (dials, keys) =>
  Object.fromEntries(
    Object.entries(dials).filter(([key]) => !keys.includes(key)),
  );

test("the dive cell's four pages differ from the rig only in the lamp and the dive depth; every one pins the epoch to the rig clock and stages", () => {
  const rigId = "water-proof-dive-30-pan";
  const base = rigsById.get(rigId);
  assert.deepEqual(pagesOfCell(WATER_PROOF_CELLS["E-DIVE-30"]), [
    "scene",
    "lamp-off",
    "deep",
    "deep-lamp-off",
  ]);
  const want = {
    scene: { lamp: true, depth: 30 },
    "lamp-off": { lamp: false, depth: 30 },
    deep: { lamp: true, depth: 200 },
    "deep-lamp-off": { lamp: false, depth: 200 },
  };
  for (const [page, { lamp, depth }] of Object.entries(want)) {
    const rig = stagedRig(rigId, page);
    assert.equal(rig.dials.waterSubmersibleLight, lamp, page);
    assert.equal(rig.dials.waterDiveDepthMeters, depth, page);
    assert.equal(rig.dials.waterSimulationEpoch, base.clock, `${page} epoch`);
    const lamps = ["waterSubmersibleLight", "waterDiveDepthMeters"];
    assert.deepEqual(
      dialsWithout(rig.dials, lamps),
      dialsWithout(base.dials, lamps),
      `${page} changes only the lamp and the depth`,
    );
    assert.doesNotThrow(() => landingStagePayload(rig), `${page} stages`);
  }
  // The pan itself is every page's: five poses with a capture each.
  assert.deepEqual(
    stagedRig(rigId, "deep-lamp-off").dials.cameraSteps,
    base.dials.cameraSteps,
  );
});

test("the globe cell's seven pages stage on the FFT nadir rig, each differing from it by the dials its name says; the control lays the globe alone", () => {
  const cell = WATER_PROOF_CELLS["E-FFT-nadir-globe"];
  assert.equal(LANDING_CELLS["E-FFT-nadir-globe"].rig, "fft-ocean-nadir-on");
  const base = rigsById.get(cell.rig);
  assert.deepEqual(base.renderers, ["webgpu"]);
  assert.deepEqual(pagesOfCell(cell), [
    "ctx",
    "iso",
    "ctx-red",
    "globe-red",
    "ctx-depthtest",
    "ctx-lid",
    "iso-lid",
  ]);
  const laid = {
    ctx: {},
    iso: { globeShow: false },
    "ctx-red": { globeFragmentDebug: "force-red" },
    "globe-red": { waterOceanEnabled: false, globeFragmentDebug: "force-red" },
    "ctx-depthtest": { globeDepthTestAgainstTerrain: true },
    "ctx-lid": { enableEnhancedOcean: true, globalWaterMask: true },
    "iso-lid": {
      enableEnhancedOcean: true,
      globalWaterMask: true,
      globeShow: false,
    },
  };
  for (const [page, dials] of Object.entries(laid)) {
    const rig = rigForPage(base, { cell: "E-FFT-nadir-globe", page });
    assert.deepEqual(rig.dials, { ...base.dials, ...dials }, page);
    assert.doesNotThrow(() => landingStagePayload(rig), `${page} stages`);
  }
  // The classic globe: the rig sets neither the enhanced ocean nor a water mask.
  assert.equal(base.dials.enableEnhancedOcean, undefined);
  assert.equal(base.dials.globalWaterMask, undefined);
  assert.equal(base.dials.waterOceanEnabled, true);
  assert.equal(base.dials.terrain, "ellipsoid");
  // Every page of the cell is the ocean's frame except the control, which has
  // the ocean off: the only page where the force-red globe can be seen whole.
  const oceanOff = Object.entries(laid)
    .filter(([, dials]) => dials.waterOceanEnabled === false)
    .map(([page]) => page);
  assert.deepEqual(oceanOff, [cell.proof.controlPage]);
});

test("the relief cell's 32 pages stage on the relief rig, each differing from it by the dials its name says: force-red on every page, the camera height, the depth test, the log depth, the ocean off on the -off pages and the column rig's seabed on the -sea pages", () => {
  const cellId = "E-FFT-relief";
  const cell = WATER_PROOF_CELLS[cellId];
  const base = rigsById.get(cell.rig);
  const column = rigsById.get("water-proof-fft-column-seabed");
  // The land stands 50 m above the sea (datum ELLIPSOID puts the sea at 0 m,
  // the global mask reads open sea there); the positive control's seabed is
  // the column rig's, 20 m under it.
  assert.deepEqual(base.dials.terrain, {
    kind: "synthetic",
    base: "flat",
    heightMeters: 50,
  });
  assert.equal(base.dials.waterOceanVerticalDatum, "ELLIPSOID");
  assert.equal(base.dials.globalWaterMask, true);
  // The column rig's scene but for the terrain and the camera height.
  assert.deepEqual(
    dialsWithout(base.dials, ["terrain"]),
    dialsWithout(column.dials, ["terrain"]),
  );
  assert.deepEqual(
    { ...base.camera, height: 0 },
    { ...column.camera, height: 0 },
  );
  const seabed = column.dials.terrain;
  assert.deepEqual(seabed, {
    kind: "synthetic",
    base: "flat",
    heightMeters: -20,
  });
  const kinds = [
    ["land", false, false],
    ["land-off", false, true],
    ["sea", true, false],
    ["sea-off", true, true],
  ];
  const planned = [];
  for (const height of [600, 5000]) {
    for (const depth of ["default", "depthtest"]) {
      for (const log of ["", "-nolog"]) {
        for (const [kind, sea, off] of kinds) {
          const page = `h${height}-${depth}${log}-${kind}`;
          planned.push(page);
          const rig = rigForPage(base, { cell: cellId, page });
          const laid = {
            globeFragmentDebug: "force-red",
            ...(depth === "depthtest"
              ? { globeDepthTestAgainstTerrain: true }
              : {}),
            ...(log === "-nolog" ? { logarithmicDepthBuffer: false } : {}),
            ...(sea ? { terrain: seabed } : {}),
            ...(off ? { waterOceanEnabled: false } : {}),
          };
          assert.deepEqual(rig.dials, { ...base.dials, ...laid }, page);
          assert.deepEqual(rig.camera, { ...base.camera, height }, page);
          const payload = landingStagePayload(rig);
          assert.equal(
            payload.syntheticTerrain.heightMeters,
            sea ? -20 : 50,
            page,
          );
          assert.equal(payload.water.waterOceanEnabled, !off, page);
        }
      }
    }
  }
  assert.deepEqual(pagesOfCell(cell).slice().sort(), planned.slice().sort());
  assert.equal(planned.length, 32);
});
