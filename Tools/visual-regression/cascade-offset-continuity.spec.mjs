// cascade-offset-continuity.spec.mjs - the per-cascade offset continuity metric
// against the engine's own anchor update: the ocean offsets come from the real
// OceanSurfacePrimitive.update running in Node, read by the real camera-steps
// walk. Pure Node: no browser, no GPU, no network.
//
// @purpose Asserts lib/metrics/cascade-offset-continuity.mjs end to end against the engine's own anchor update (OceanSurfacePrimitive.js:556-645) read by lib/camera-steps.mjs: a 12 km east walk with its carried rebase leaves every residual of every pair of all three cascades at zero (verdict green); with the engine's cascade-phase carry made unreachable the same walk reads red with the jump the independent arithmetic gives; a sign flip in the engine's offsets reads red on the pairs without a rebase; pairs crossing a tile edge, a west walk, a walk over several rebases at (-140, 20) and 70 N, and cascade lengths [300, 50, 9] stay green; the pair's own patch frame is the east the metric uses; a record of main's shape (neither per-cascade lengths nor per-cascade offsets) is checked on the resampled 42 m and 7 m bands as well, where main's whole-tile rebase reads red, while a record with per-cascade offsets keeps its one cascade; and unreadable input is not measured, with inertness mutants for the per-cascade branch, the wrap, the rebase pair, the pair frame and the main-shape branch.
// @status ACTIVE
//
// WHAT IS REAL AND WHAT IS FAKE. Real: OceanSurfacePrimitive and its update
// (the anchor, the 4 * patchExtent rebase with the carried phase of every
// cascade and the transported patch frame, the uv offsets and the per-cascade
// uv offsets: OceanSurfacePrimitive.js:568-645), the camera placement of
// lib/camera-steps.mjs, and the engine's Cartesian3, Ellipsoid, Transforms and
// Matrix4. Fake:
//   - the frame state and the context: update reads frameState.context
//     .isWebGPU (:563), frameState.camera.positionWC (:569) and, past the
//     sleep test (:689), context.getFeatureRenderer (:719); the fake context
//     answers true / the camera's position / undefined, so no feature renderer
//     draws. The anchor logic (:576-645) precedes all of that and is what the
//     metric reads.
//   - the camera: Camera.js:746 (setView) stores the destination and
//     positionWC reads it back.
//   - the scene: scene.render empties the command list, then the primitive
//     updates (Scene.js:3809 TIP).
// The expected values come from the independent arithmetic below (the truth
// east of the subpoint from the step-0 east-north-up frame, divided by each
// cascade's length), not from the metric.
//
// WHICH EAST. The metric projects every pair on the PATCH frame (the
// primitive's `_a0East` / `_a0North` recorded at the pair's first step). The
// frame is the true east-north-up of the first anchor, and after each carried
// rebase the old east projected into the new tangent plane
// (OceanSurfacePrimitive.js:498-535), so it turns from true east by the
// meridian convergence. The tests below measure that: at 70 N after three
// rebases the patch frame is 1.7e-2 rad from the true east of the subpoint,
// the metric reads every cascade at zero on the engine's own record, and the
// same record read in the true east-north-up of each pair reads red, so no
// verdict of the metric is the convergence turn.
//
// NEGATIVE CONTROLS. The engine with the carry of the cascade phases made
// unreachable (the jump of the earlier round, produced by the real update on
// a scratch copy) must read RED with the jump the independent arithmetic
// gives on cascades 1 and 2 and cascade 0 clean; a sign flip in the engine's
// per-cascade offsets must read RED on pairs without a rebase.
//
// MUTANTS (each makes one clause unreachable and shows the key case change):
//   - the per-cascade offset branch of the metric unreachable -> the engine's
//     green walk reads red;
//   - the wrap into [-0.5, 0.5) removed -> a pair that crosses a tile edge
//     reads a residual of one tile;
//   - the rebase pair taken one pair early -> the rebase residual reads zero;
//   - the pair's own patch frame replaced by step 0's -> a walk of four
//     rebases leaves the limit;
//   - the main-shape branch (resampled bands) unreachable -> main's whole-tile
//     rebase reads green on cascade 0 alone.
//
// WHAT THIS CANNOT PROVE. That the browser's ocean primitive, with a geoid
// datum and tide, keeps the sea-level shift small enough for the 0.01 limit
// (see the metric's header), and that the shader samples the offsets the way
// the metric reads them (OceanSurface.wgsl:143-148 is a source line here).
//
// Runner home: test-visual-regression-node.

import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const METRIC_FILE = path.join(
  here,
  "lib",
  "metrics",
  "cascade-offset-continuity.mjs",
);
const BARREL_URL = pathToFileURL(
  path.join(here, "fixtures", "camera-steps-engine-barrel.mjs"),
).href;
const SOURCE_URL = pathToFileURL(
  path.join(here, "..", "..", "packages", "engine", "Source") + path.sep,
).href;

enableEngineTsResolution();
const C = await import(BARREL_URL);
const OceanSurfacePrimitive = (
  await import(`${SOURCE_URL}Scene/OceanSurfacePrimitive.js`)
).default;
const VerticalDatum = (await import(`${SOURCE_URL}Core/VerticalDatum.js`))
  .default;
const { runCameraSteps, CAMERA_STEPS_DIAL } =
  await import("./lib/camera-steps.mjs");
const metric = await import(pathToFileURL(METRIC_FILE).href);
const {
  cascadeOffsetContinuity,
  resolveCascadeLengths,
  DEFAULT_CASCADE_LENGTHS,
} = metric;

// The engine's default cascade lengths (patch length 379 m; detail cascades
// of 67 m and 11 m). The metric's own DEFAULT_CASCADE_LENGTHS [250, 42, 7]
// stays the lengths of main's resampled bands; the engine records carry their
// own lengths and the metric reads those.
const ENGINE_CASCADE_LENGTHS = [379, 67, 11];
const [L0, L1, L2] = ENGINE_CASCADE_LENGTHS;
const ORIGIN = { lon: 72.8, lat: 18.9, height: 100 };
const POSES = [
  { label: "o" },
  { label: "e11998", east: 11998 },
  { label: "e11999", east: 11999 },
  { label: "e12000.5", east: 12000.5 },
  { label: "e12001.5", east: 12001.5 },
];
/** The pair (e11999 -> e12000.5) is the one the 4 * 3000 m threshold crosses. */
const REBASE_STEP_INDEX = 3;

// ---------------------------------------------------------------------------
// Independent arithmetic (no metric code).
// ---------------------------------------------------------------------------
const fracPart = (x) => x - Math.floor(x);
/**
 * Where a cascade of tile length `lengthC` lands, in tiles, when the anchor
 * moves to a point `eastM` metres from where its phase is zero and the phase is
 * not carried: the distance from `eastM / lengthC` to the nearest whole tile.
 * Pure arithmetic on the independent truth east; no engine value.
 */
const expectedJump = (eastM, lengthC) => {
  const f = fracPart(eastM / lengthC);
  return Math.min(f, 1 - f);
};

// ---------------------------------------------------------------------------
// The world: the engine's own primitive behind a fake scene.
// ---------------------------------------------------------------------------
function makeWorld({
  primitiveOptions = {},
  afterUpdate = null,
  mutatePrimitive = null,
  origin = ORIGIN,
  PrimitiveClass = OceanSurfacePrimitive,
} = {}) {
  const primitive = new PrimitiveClass({
    verticalDatum: VerticalDatum.ELLIPSOID,
    tideEnabled: false,
    ...primitiveOptions,
  });
  if (mutatePrimitive) {
    mutatePrimitive(primitive);
  }
  const camera = {
    positionWC: C.Cartesian3.fromDegrees(origin.lon, origin.lat, origin.height),
    // Camera.js:746 (setView) / :340 (positionWC)
    setView({ destination }) {
      this.positionWC = C.Cartesian3.clone(destination);
    },
  };
  const frameState = {
    camera,
    commandList: [],
    frameNumber: 0,
    // OceanSurfacePrimitive.js:477, :616
    context: {
      isWebGPU: true,
      getFeatureRenderer: () => undefined,
      uniformState: undefined,
    },
  };
  // The independent truth: the subpoint's east-north offset from the first
  // frame's subpoint, in that subpoint's east-north basis.
  const truth = { first: null, basis: null, frames: [] };
  const scene = {
    camera,
    frameState,
    globe: { _water: { _ocean: { _primitive: primitive } } },
    initializeFrame() {},
    render() {
      frameState.commandList.length = 0; // Scene.js:3809 (TIP)
      frameState.frameNumber += 1;
      primitive.update(frameState);
      const sub = C.Ellipsoid.WGS84.scaleToGeodeticSurface(
        camera.positionWC,
        new C.Cartesian3(),
      );
      if (truth.first === null) {
        truth.first = C.Cartesian3.clone(sub);
        const enu = C.Transforms.eastNorthUpToFixedFrame(
          sub,
          C.Ellipsoid.WGS84,
          new C.Matrix4(),
        );
        truth.basis = [0, 1].map((column) =>
          C.Cartesian3.normalize(
            C.Matrix4.getColumn(enu, column, new C.Cartesian3()),
            new C.Cartesian3(),
          ),
        );
      }
      const delta = C.Cartesian3.subtract(sub, truth.first, new C.Cartesian3());
      const at = {
        east: C.Cartesian3.dot(delta, truth.basis[0]),
        north: C.Cartesian3.dot(delta, truth.basis[1]),
      };
      truth.frames.push(at);
      if (afterUpdate) {
        afterUpdate(primitive, at);
      }
    },
  };
  return { primitive, scene, camera, truth, viewer: { scene, clock: {} } };
}

function makePage(world) {
  globalThis.viewer = world.viewer;
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  return { evaluate: async (fn, arg) => fn(arg) };
}
after(() => {
  delete globalThis.viewer;
  delete globalThis.requestAnimationFrame;
});

async function walk(world, steps = POSES, origin = ORIGIN) {
  const page = makePage(world);
  const result = await runCameraSteps({
    page,
    rig: {
      camera: { ...origin, heading: 0, pitch: -1.2, roll: 0 },
      dials: {
        [CAMERA_STEPS_DIAL]: {
          mode: "poses",
          steps,
          settleFrames: 2,
          capture: false,
        },
      },
    },
    moduleUrl: BARREL_URL,
  });
  return result.cameraSteps.steps;
}

const near = (actual, expected, tolerance, what) =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${what}: ${actual} is not within ${tolerance} of ${expected}`,
  );
/** The distance, in tiles, between two tile coordinates (they repeat every 1). */
const tileDistance = (a, b) => Math.abs(a - b - Math.round(a - b));
/** The step's last frame of a walk of `settleFrames: 2`, and a step's first. */
const lastFrameOfStep = (k) => 2 * (k + 1) - 1;
const firstFrameOfStep = (k) => 2 * k;

// ---------------------------------------------------------------------------
// The engine as it stands, and two scratch copies of it made wrong on purpose
// (every anchor occurs exactly once in OceanSurfacePrimitive.js).
// ---------------------------------------------------------------------------
const ENGINE_PRIMITIVE_FILE = path.join(
  here,
  "..",
  "..",
  "packages",
  "engine",
  "Source",
  "Scene",
  "OceanSurfacePrimitive.js",
);
/** The carry of the cascade phases at a rebase (:603) made unreachable. */
const NoCarryPrimitive = (
  await importMutated(ENGINE_PRIMITIVE_FILE, [
    [
      "carryCascadePhases(this, offE, offN);",
      "if (false) { carryCascadePhases(this, offE, offN); }",
    ],
  ])
).default;
/** The sign of the detail cascades' sampled offset (:493-494) flipped. */
const SignFlippedPrimitive = (
  await importMutated(ENGINE_PRIMITIVE_FILE, [
    [
      "uv[i] = wrapUnitPhase(phase[i] + offE / length);",
      "uv[i] = wrapUnitPhase(phase[i] - offE / length);",
    ],
    [
      "uv[i + 1] = wrapUnitPhase(phase[i + 1] + offN / length);",
      "uv[i + 1] = wrapUnitPhase(phase[i + 1] - offN / length);",
    ],
  ])
).default;

const engineWorld = makeWorld();
const engine = await walk(engineWorld);
const noCarryWorld = makeWorld({ PrimitiveClass: NoCarryPrimitive });
const noCarry = await walk(noCarryWorld);
const flipped = await walk(makeWorld({ PrimitiveClass: SignFlippedPrimitive }));
// ---------------------------------------------------------------------------
// The engine's own walk: what the update records, and the metric on it.
// ---------------------------------------------------------------------------

test("the walk records the engine's own offsets: the anchor follows the subpoint and every cascade is at the wrapped truth east over its length", () => {
  assert.equal(engine.length, POSES.length);
  for (const step of engine) {
    assert.ok(step.ocean, `${step.label} has ocean offsets`);
    assert.equal(step.ocean.cascadeUvOffsets.length, 4);
    assert.equal(step.ocean.cascadePhaseOffsets.length, 4);
    assert.deepEqual(step.ocean.cascadeLengthsRaw, ENGINE_CASCADE_LENGTHS);
    assert.equal(step.ocean.patchLength, L0);
  }
  // The anchor of every step is the subpoint under the camera: its east offset
  // from step 0 along the first basis equals the independent truth.
  const world = engineWorld;
  const e0 = engine[0].ocean;
  for (const [k, step] of engine.entries()) {
    const a = step.ocean.anchor;
    const d = [a[0] - e0.anchor[0], a[1] - e0.anchor[1], a[2] - e0.anchor[2]];
    const east =
      d[0] * e0.a0East[0] + d[1] * e0.a0East[1] + d[2] * e0.a0East[2];
    near(east, world.truth.frames[lastFrameOfStep(k)].east, 0.01, `E of ${k}`);
  }
  near(
    world.truth.frames[lastFrameOfStep(3)].east,
    12000.5,
    0.05,
    "the placement is 12000.5 m east",
  );
  // Before the rebase every phase is zero; the rebase (the first frame of step
  // 3) folds the outgoing offset of that frame into each cascade's own phase.
  for (const k of [0, 1, 2]) {
    assert.deepEqual(engine[k].ocean.phaseOffset, [0, 0]);
    assert.deepEqual(engine[k].ocean.cascadePhaseOffsets, [0, 0, 0, 0]);
  }
  const rebased = world.truth.frames[firstFrameOfStep(3)];
  const [, l1, l2] = ENGINE_CASCADE_LENGTHS;
  const phases = engine[3].ocean.cascadePhaseOffsets;
  near(
    tileDistance(phases[0], rebased.east / l1),
    0,
    0.002,
    "cascade 1 east phase",
  );
  near(
    tileDistance(phases[1], rebased.north / l1),
    0,
    0.002,
    "cascade 1 north phase",
  );
  near(
    tileDistance(phases[2], rebased.east / l2),
    0,
    0.002,
    "cascade 2 east phase",
  );
  near(
    tileDistance(phases[3], rebased.north / l2),
    0,
    0.002,
    "cascade 2 north phase",
  );
  near(
    tileDistance(engine[3].ocean.phaseOffset[0], rebased.east / L0),
    0,
    0.002,
    "cascade 0 phase",
  );
  // At every step the cascade's sample coordinate is the truth east over its
  // length, modulo a tile: the texture is anchored to the world, and the
  // engine wraps the detail cascades' offsets to [0, 1) on every frame.
  for (const [k, step] of engine.entries()) {
    const at = world.truth.frames[lastFrameOfStep(k)];
    const own = step.ocean.cascadeUvOffsets;
    assert.ok(
      own.every((v) => v >= 0 && v < 1),
      `step ${k} wrapped: ${own}`,
    );
    near(tileDistance(own[0], at.east / l1), 0, 0.002, `c1 east at ${k}`);
    near(tileDistance(own[1], at.north / l1), 0, 0.002, `c1 north at ${k}`);
    near(tileDistance(own[2], at.east / l2), 0, 0.002, `c2 east at ${k}`);
    near(tileDistance(own[3], at.north / l2), 0, 0.002, `c2 north at ${k}`);
    near(
      tileDistance(step.ocean.uvOffset[0], at.east / L0),
      0,
      0.002,
      `c0 east at ${k}`,
    );
  }
});

test("the engine's carried rebase reads GREEN: every residual of every pair of all three cascades is zero", () => {
  const r = cascadeOffsetContinuity(engine, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(r.measured, true);
  assert.equal(r.pass, true, r.reason);
  assert.equal(r.reason, undefined);
  assert.deepEqual(
    r.cascades.map((c) => c.lengthM),
    ENGINE_CASCADE_LENGTHS,
  );
  assert.equal(r.cascades.length, 3);
  assert.equal(r.cascades[1].residuals.length, POSES.length - 1);
  assert.ok(r.maxRebaseResidual < 1e-6, `rebase ${r.maxRebaseResidual}`);
  assert.ok(r.maxOtherResidual < 1e-6, `other ${r.maxOtherResidual}`);
  // The pair displacements are the truth east and north steps of the walk.
  const frames = engineWorld.truth.frames;
  r.pairs.forEach((pair, p) => {
    const before = frames[lastFrameOfStep(p)];
    const after = frames[lastFrameOfStep(p + 1)];
    near(pair.dEast, after.east - before.east, 0.01, `dEast of pair ${p}`);
    near(pair.dNorth, after.north - before.north, 0.01, `dNorth of pair ${p}`);
  });
});

test("NEGATIVE CONTROL: the engine with the carry of the cascade phases unreachable reads RED, cascade 0 clean and cascades 1 and 2 jumping by the independent arithmetic", () => {
  const r = cascadeOffsetContinuity(noCarry, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(r.measured, true);
  assert.equal(r.pass, false);
  assert.deepEqual(
    r.cascades.map((c) => c.lengthM),
    ENGINE_CASCADE_LENGTHS,
  );
  const [c0, c1, c2] = r.cascades;
  assert.ok(c0.rebaseResidual < 0.002, `cascade 0 rebase ${c0.rebaseResidual}`);
  for (const c of [c0, c1, c2]) {
    c.residuals.forEach(([rx, ry], pair) => {
      if (c.cascade === 0 || pair !== REBASE_STEP_INDEX - 1) {
        assert.ok(
          Math.abs(rx) < 0.002 && Math.abs(ry) < 0.002,
          `cascade ${c.cascade} pair ${pair}: ${rx}, ${ry}`,
        );
      }
    });
  }
  // The anchor moves to the subpoint at pose 3 and the phase is not carried, so
  // the coordinate restarts at zero: the jump is the distance from the truth
  // east of that pose, in tiles, to the nearest whole tile.
  const east = noCarryWorld.truth.frames[lastFrameOfStep(3)].east;
  near(
    c1.rebaseResidual,
    expectedJump(east, L1),
    0.002,
    "cascade 1 against east / 67",
  );
  near(
    c2.rebaseResidual,
    expectedJump(east, L2),
    0.002,
    "cascade 2 against east / 11",
  );
  // 12000.5 / 67 = 179.112 and 12000.5 / 11 = 1090.955: jumps of 0.112 and
  // 0.045 of a tile, each more than four times the metric's 0.01 limit.
  assert.ok(c1.rebaseResidual > 0.1 && c2.rebaseResidual > 0.04);
  assert.ok(r.maxOtherResidual < 0.002);
  assert.match(r.reason, /jumps 0\.\d+ of a tile across the rebase pair/);
});

test("NEGATIVE CONTROL: a sign flip in the engine's detail-cascade offsets reads RED on the pairs that carry no rebase", () => {
  const r = cascadeOffsetContinuity(flipped, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(r.measured, true);
  assert.equal(r.pass, false);
  assert.ok(r.maxOtherResidual > 0.1, `other ${r.maxOtherResidual}`);
  assert.match(
    r.reason,
    /the non-rebase pairs do not advance as dE \/ L_c: the offset convention differs from the formula/,
  );
  // Cascade 0 uses the uv offset the flip does not touch and stays clean.
  assert.ok(
    r.cascades[0].residuals.every(
      ([rx, ry]) => Math.abs(rx) < 0.002 && Math.abs(ry) < 0.002,
    ),
  );
});

test("MUTANT: with the wrap into a tile removed the carried rebase and a pair of the 7 m cascade leave zero", async () => {
  const mutant = await importMutated(METRIC_FILE, [
    [
      "const wrapHalf = (x) => x - Math.floor(x + 0.5);",
      "const wrapHalf = (x) => x;",
    ],
  ]);
  const r = mutant.cascadeOffsetContinuity(engine, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  // Cascade 0 drops 31 whole patches at the rebase (12000.5 / 379 = 31.66).
  assert.ok(
    r.cascades[0].rebaseResidual > 25,
    `cascade 0 rebase residual ${r.cascades[0].rebaseResidual} should be the unwrapped 31`,
  );
  // The engine wraps the 11 m cascade to [0, 1) while the pair covers 1090 tiles.
  assert.ok(
    Math.abs(r.cascades[2].residuals[0][0]) > 1000,
    `cascade 2 pair 0 residual ${r.cascades[2].residuals[0][0]}`,
  );
});

test("MUTANT: the rebase pair taken one pair early reads the rebase residual as zero", async () => {
  const mutant = await importMutated(METRIC_FILE, [
    [
      "const rebasePair = rebaseStepIndex - 1;",
      "const rebasePair = rebaseStepIndex - 2;",
    ],
  ]);
  const r = mutant.cascadeOffsetContinuity(noCarry, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.ok(r.cascades[1].rebaseResidual < 0.002);
});

test("MUTANT: with the per-cascade offset branch unreachable the engine's green walk reads red with the jump the whole-patch phase gives", async () => {
  const mutant = await importMutated(METRIC_FILE, [
    [
      "if (Array.isArray(own) && own.length === 4 && own.every(isNumber)) {",
      "if (false && Array.isArray(own) && own.length === 4 && own.every(isNumber)) {",
    ],
  ]);
  const r = mutant.cascadeOffsetContinuity(engine, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(r.pass, false);
  // The cascade-0 phase drops 31 whole patches (31 * 379 = 11749 m) at the
  // rebase, which the detail cascades, read as scaled copies of it, do not
  // re-tile.
  near(
    r.cascades[1].rebaseResidual,
    expectedJump(31 * L0, L1),
    0.002,
    "falls back to the scaled cascade-0 rule",
  );
  near(
    r.cascades[2].rebaseResidual,
    expectedJump(31 * L0, L2),
    0.002,
    "falls back to the scaled cascade-0 rule",
  );
});

// ---------------------------------------------------------------------------
// Tile edges, the west, several rebases, and which east.
// ---------------------------------------------------------------------------

test("pairs that cross a tile edge of the 7 m cascade, east and west, stay at zero", async () => {
  for (const sign of [1, -1]) {
    const steps = [0, 3, 6, 9, 12, 15].map((m) => ({
      label: `m${sign * m}`,
      east: sign * m,
    }));
    const world = makeWorld();
    const records = await walk(world, steps);
    const own = records.map((s) => s.ocean.cascadeUvOffsets);
    assert.ok(own.every((o) => o.every((v) => v >= 0 && v < 1)));
    // The coordinate really wrapped across the walk: 15 m is 2.14 tiles.
    const c2 = own.map((o) => o[2]);
    const deltas = c2.slice(1).map((v, i) => v - c2[i]);
    assert.ok(
      deltas.some((d) => Math.sign(d) !== sign),
      `cascade 2 coordinate wraps (sign ${sign}): ${c2}`,
    );
    const r = cascadeOffsetContinuity(records, { rebaseStepIndex: 2 });
    assert.equal(r.measured, true);
    assert.equal(r.pass, true, r.reason);
    assert.ok(
      r.maxOtherResidual < 1e-6 && r.maxRebaseResidual < 1e-6,
      `sign ${sign}: ${r.maxOtherResidual}, ${r.maxRebaseResidual}`,
    );
  }
});

/** A walk east over three carried rebases of the 12 km anchor (13, 26 and 39 km). */
const LONG_STEPS = [0, 11000, 13000, 24000, 26000, 37000, 39000].map((m) => ({
  label: `e${m}`,
  east: m,
}));

for (const lat of [20, 70]) {
  test(`a walk over three carried rebases at (-140, ${lat}) stays at zero on the patch frame, and the frame is turned from true east`, async () => {
    const origin = { lon: -140, lat, height: 100 };
    const records = await walk(makeWorld({ origin }), LONG_STEPS, origin);
    const anchors = new Set(records.map((s) => s.ocean.a0.join()));
    assert.ok(anchors.size >= 4, `anchors ${anchors.size}`);
    const r = cascadeOffsetContinuity(records, { rebaseStepIndex: 2 });
    assert.equal(r.measured, true);
    assert.equal(r.pass, true, r.reason);
    assert.ok(
      Math.max(r.maxRebaseResidual, r.maxOtherResidual) < 1e-5,
      `residual ${r.maxRebaseResidual}, ${r.maxOtherResidual}`,
    );
    // The patch frame at the steps just after a carried rebase against the
    // true east of that subpoint: the meridian convergence, longitude change
    // times sin(latitude), in the tangent plane (independent arithmetic).
    const lon0 = C.Cartographic.fromCartesian(
      C.Cartesian3.fromArray(records[0].ocean.anchor),
    ).longitude;
    for (const k of [2, 4, 6]) {
      const ocean = records[k].ocean;
      const anchor = C.Cartesian3.fromArray(ocean.anchor);
      const carto = C.Cartographic.fromCartesian(anchor);
      const enu = C.Transforms.eastNorthUpToFixedFrame(
        anchor,
        C.Ellipsoid.WGS84,
        new C.Matrix4(),
      );
      const trueEast = C.Cartesian3.normalize(
        C.Matrix4.getColumn(enu, 0, new C.Cartesian3()),
        new C.Cartesian3(),
      );
      const patchEast = C.Cartesian3.fromArray(ocean.a0East);
      const turn = Math.acos(
        Math.min(1, C.Cartesian3.dot(trueEast, patchEast)),
      );
      const convergence = (carto.longitude - lon0) * Math.sin(carto.latitude);
      near(turn / convergence, 1, 0.03, `turn after step ${k}`);
    }
    // At 70 N after three rebases the turn is about 0.017 rad: 34 m of an east
    // chord of 2 km would read as north if the pair were projected on the true
    // east-north-up of its subpoint, which is 4.8 tiles of the 7 m cascade.
    const trueFrames = records.map((s) => {
      const enu = C.Transforms.eastNorthUpToFixedFrame(
        C.Cartesian3.fromArray(s.ocean.anchor),
        C.Ellipsoid.WGS84,
        new C.Matrix4(),
      );
      const column = (i) =>
        C.Cartesian3.pack(
          C.Cartesian3.normalize(
            C.Matrix4.getColumn(enu, i, new C.Cartesian3()),
            new C.Cartesian3(),
          ),
          [],
        );
      return {
        ...s,
        ocean: { ...s.ocean, a0East: column(0), a0North: column(1) },
      };
    });
    const onTrue = cascadeOffsetContinuity(trueFrames, { rebaseStepIndex: 2 });
    assert.equal(onTrue.measured, true);
    assert.equal(onTrue.pass, false);
  });
}

test("MUTANT: with every pair projected on step 0's frame instead of its own, a walk of three rebases leaves the limit", async () => {
  const origin = { lon: -140, lat: 20, height: 100 };
  const records = await walk(makeWorld({ origin }), LONG_STEPS, origin);
  const mutant = await importMutated(METRIC_FILE, [
    [
      "const from = steps[k - 1].ocean;",
      "const from = { ...steps[k - 1].ocean, a0East: steps[0].ocean.a0East, a0North: steps[0].ocean.a0North };",
    ],
  ]);
  const r = mutant.cascadeOffsetContinuity(records, { rebaseStepIndex: 2 });
  assert.equal(r.measured, true);
  assert.equal(r.pass, false);
  assert.ok(r.maxOtherResidual > 0.01, `other ${r.maxOtherResidual}`);
});

test("an uncarried jump of more than 256 patches reads red on cascade 0 as well: the engine drops the phase by design", async () => {
  // 256 patches of 379 m are 97024 m: the last step lies beyond the carry.
  const steps = [0, 4000, 8000, 100123].map((m) => ({
    label: `e${m}`,
    east: m,
  }));
  const world = makeWorld();
  const records = await walk(world, steps);
  const r = cascadeOffsetContinuity(records, { rebaseStepIndex: 3 });
  assert.equal(r.measured, true);
  assert.equal(r.pass, false);
  const east = world.truth.frames[lastFrameOfStep(3)].east;
  near(
    r.cascades[0].rebaseResidual,
    tileDistance(east / L0, 0),
    0.002,
    "cascade 0 against the truth east / 379",
  );
});

// ---------------------------------------------------------------------------
// Cascade lengths and the MAIN shape.
// ---------------------------------------------------------------------------
test("resolveCascadeLengths copies the renderer rule", () => {
  // WebGPUOceanRenderer.ts:604-621; DEFAULT_CASCADE_LENGTHS WebGPUOceanComputeChain.ts:45-47.
  assert.deepEqual(DEFAULT_CASCADE_LENGTHS, [250, 42, 7]);
  assert.deepEqual(resolveCascadeLengths(250, [250, 42, 7]), [250, 42, 7]);
  assert.deepEqual(resolveCascadeLengths(300, [300, 50, 9]), [300, 50, 9]);
  // raw[0] is the default while the patch is not: the patch wins.
  assert.deepEqual(resolveCascadeLengths(300, [250, 50, 9]), [300, 50, 9]);
  // a non-positive or missing entry falls back to the default / the patch.
  assert.deepEqual(resolveCascadeLengths(300, [0, 0, -1]), [300, 42, 7]);
  assert.deepEqual(resolveCascadeLengths(250, [300]), [300, 42, 7]);
  // no raw list: cascade 0 only, of the patch length (250 when absent).
  assert.deepEqual(resolveCascadeLengths(300, null), [300]);
  assert.deepEqual(resolveCascadeLengths(undefined, undefined), [250]);
});

test("cascadeLengthsRaw [300, 50, 9] sets the lengths: the carried rebase is green and, with the carry unreachable, cascade 1 stays near a whole tile and cascade 2 does not", async () => {
  const options = { patchLength: 300, cascadeLengths: [300, 50, 9] };
  const carriedWorld = makeWorld({ primitiveOptions: options });
  const carried = await walk(carriedWorld);
  assert.deepEqual(carried[0].ocean.cascadeLengthsRaw, [300, 50, 9]);
  assert.equal(carried[0].ocean.patchLength, 300);
  const green = cascadeOffsetContinuity(carried, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(green.measured, true);
  assert.deepEqual(
    green.cascades.map((c) => c.lengthM),
    [300, 50, 9],
  );
  assert.equal(green.pass, true, green.reason);
  assert.ok(green.maxRebaseResidual < 1e-6 && green.maxOtherResidual < 1e-6);

  // Without the carry the anchor restarts the coordinate at the truth east of
  // pose 3 (12000.5 m): 240.01 tiles of 50 m, 1333.39 tiles of 9 m.
  const noCarryWorld3 = makeWorld({
    primitiveOptions: options,
    PrimitiveClass: NoCarryPrimitive,
  });
  const r = cascadeOffsetContinuity(await walk(noCarryWorld3), {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  const east = noCarryWorld3.truth.frames[lastFrameOfStep(3)].east;
  assert.ok(r.cascades[0].rebaseResidual < 0.002);
  near(
    r.cascades[1].rebaseResidual,
    expectedJump(east, 50),
    0.002,
    "cascade 1 rebase residual",
  );
  near(
    r.cascades[2].rebaseResidual,
    expectedJump(east, 9),
    0.002,
    "cascade 2 rebase residual",
  );
  assert.ok(r.cascades[1].rebaseResidual < 0.05);
  assert.ok(r.cascades[2].rebaseResidual > 0.3);
  assert.equal(r.pass, false);
  // The default lengths would have read cascade 1 as a jump of 0.27: not applied.
  assert.notEqual(r.cascades[1].lengthM, 42);
});

test("cascade 0 advances per the primitive's patch length, not per the first cascade length", async () => {
  // patchLength 250 with cascadeLengths [300, 50, 9]: the renderer synthesises
  // cascade 0 at 300 m (WebGPUOceanRenderer.ts:604-612) but the primitive's
  // offset and the shader's patchL are both 250 m (OceanSurfacePrimitive.js:623,
  // OceanSurface.wgsl:131-134).
  const steps = await walk(
    makeWorld({
      primitiveOptions: { patchLength: 250, cascadeLengths: [300, 50, 9] },
    }),
    [0, 100, 250, 400].map((m) => ({ label: `e${m}`, east: m })),
  );
  assert.equal(steps[0].ocean.patchLength, 250);
  assert.deepEqual(steps[0].ocean.cascadeLengthsRaw, [300, 50, 9]);
  const r = cascadeOffsetContinuity(steps, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(r.measured, true);
  assert.deepEqual(
    r.cascades.map((c) => c.lengthM),
    [250, 50, 9],
  );
  assert.equal(r.pass, true, r.reason);
  const mutant = await importMutated(METRIC_FILE, [
    [
      "c === 0 && isNumber(first.patchLength) && first.patchLength > 0",
      "false && isNumber(first.patchLength) && first.patchLength > 0",
    ],
  ]);
  const wrong = mutant.cascadeOffsetContinuity(steps, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(wrong.pass, false);
  assert.ok(wrong.maxOtherResidual > 0.05, `other ${wrong.maxOtherResidual}`);
});

test("MAIN shape: with no per-cascade lengths only cascade 0, of the patch length, is checked", async () => {
  const steps = await walk(
    makeWorld({ mutatePrimitive: (p) => delete p._cascadeLengths }),
  );
  assert.equal(steps[0].ocean.cascadeLengthsRaw, null);
  const r = cascadeOffsetContinuity(steps, {
    rebaseStepIndex: REBASE_STEP_INDEX,
  });
  assert.equal(r.measured, true);
  assert.equal(r.cascadesChecked, 1);
  assert.deepEqual(
    r.cascades.map((c) => c.lengthM),
    [L0],
  );
  assert.equal(r.pass, true, r.reason);
});

// ---------------------------------------------------------------------------
// Not measured.
// ---------------------------------------------------------------------------
test("unreadable input is not measured, with a reason", () => {
  const options = { rebaseStepIndex: REBASE_STEP_INDEX };
  const two = engine.slice(0, 2);
  assert.equal(
    cascadeOffsetContinuity(two, { rebaseStepIndex: 1 }).measured,
    false,
  );
  const noOcean = engine.map((s) => ({ ...s, ocean: null }));
  assert.match(cascadeOffsetContinuity(noOcean, options).reason, /only 0 of 5/);
  for (const bad of [0, 5, -1, 1.5, undefined, "3"]) {
    const r = cascadeOffsetContinuity(engine, { rebaseStepIndex: bad });
    assert.equal(r.measured, false, `rebaseStepIndex ${String(bad)}`);
    assert.match(r.reason, /rebaseStepIndex/);
  }
  const noBasis = engine.map((s, i) =>
    i === 0 ? { ...s, ocean: { ...s.ocean, a0East: null } } : s,
  );
  assert.match(cascadeOffsetContinuity(noBasis, options).reason, /basis/);
  const noAnchor = engine.map((s, i) =>
    i === 2 ? { ...s, ocean: { ...s.ocean, anchor: null } } : s,
  );
  assert.match(
    cascadeOffsetContinuity(noAnchor, options).reason,
    /step 2.*no anchor/,
  );
  const noUv = engine.map((s, i) =>
    i === 4 ? { ...s, ocean: { ...s.ocean, uvOffset: null } } : s,
  );
  assert.match(
    cascadeOffsetContinuity(noUv, options).reason,
    /step 4.*uvOffset/,
  );
  assert.equal(cascadeOffsetContinuity("steps", options).measured, false);
  assert.equal(
    cascadeOffsetContinuity(engine, { rebaseStepIndex: 3, maxResidual: -1 })
      .measured,
    false,
  );
});

test("the limit is the caller's: a limit above the largest jump passes it, one just below fails it", () => {
  const options = { rebaseStepIndex: REBASE_STEP_INDEX };
  const largest = cascadeOffsetContinuity(noCarry, options).maxRebaseResidual;
  const east = noCarryWorld.truth.frames[lastFrameOfStep(3)].east;
  near(
    largest,
    Math.max(expectedJump(east, L1), expectedJump(east, L2)),
    0.002,
    "the largest jump is the larger detail cascade's",
  );
  assert.equal(
    cascadeOffsetContinuity(noCarry, {
      ...options,
      maxResidual: largest + 0.01,
    }).pass,
    true,
  );
  assert.equal(
    cascadeOffsetContinuity(noCarry, {
      ...options,
      maxResidual: largest - 0.01,
    }).pass,
    false,
  );
});

// ---------------------------------------------------------------------------
// Main's own shape: neither per-cascade lengths nor per-cascade offsets.
// ---------------------------------------------------------------------------
// Main's tip snaps its anchor and its offset to whole 250 m tiles and rebases
// once the subpoint is more than 4 * 3000 m from the anchor reference, to the
// subpoint itself (main's Scene/OceanSurfacePrimitive.js:446-465); its 42 m and
// 7 m bands are resamples of the cascade-0 coordinate. The walk below is that
// law on a flat east axis, so the expected jumps are this file's arithmetic,
// not the metric's. Eastbight, water-kit round 3 (from the diagnostician's
// candidate, its arithmetic re-derived here).
function mainShapeWalk() {
  const L = 250;
  let a0 = 0;
  return [0, 11998, 11999, 12000.5, 12001.5].map((east) => {
    let off = east - a0;
    if (Math.abs(off) > 4 * 3000) {
      a0 = east;
      off = 0;
    }
    const snap = Math.round(off / L) * L;
    return {
      label: `e${east}`,
      ocean: {
        anchor: [a0 + snap, 0, 0],
        a0: [a0, 0, 0],
        a0East: [1, 0, 0],
        a0North: [0, 1, 0],
        uvOffset: [snap / L, 0],
        cascadeUvOffsets: null,
        patchLength: L,
        cascadeLengthsRaw: null,
      },
    };
  });
}

test("K1: MAIN's own shape (neither per-cascade lengths nor offsets): the resampled 42 m and 7 m bands are checked, and the whole-tile rebase reads RED on them", () => {
  const r = cascadeOffsetContinuity(mainShapeWalk(), {
    rebaseStepIndex: REBASE_STEP_INDEX,
    maxResidual: 0.02,
  });
  assert.equal(r.measured, true);
  assert.equal(r.cascadesChecked, 3);
  assert.deepEqual(
    r.cascades.map((c) => c.lengthM),
    [250, 42, 7],
  );
  assert.equal(r.pass, false);
  // 48 whole tiles drop out of cascade 0; the new anchor sits 0.5 m off the
  // old lattice, so cascade 0 moves 0.5 / 250 of a tile and the resampled
  // bands move by the fraction of 12,000.5 m in their own tiles.
  near(r.cascades[0].rebaseResidual, 0.5 / 250, 1e-9, "cascade 0");
  near(r.cascades[1].rebaseResidual, expectedJump(12000.5, 42), 1e-9, "42 m");
  near(r.cascades[2].rebaseResidual, expectedJump(12000.5, 7), 1e-9, "7 m");
  // The same figures by hand: 12000.5 / 42 = 285.726 (0.274 of a tile away
  // from 286) and 12000.5 / 7 = 1714.357 (0.357 away from 1714).
  near(r.cascades[1].rebaseResidual, 0.2738, 1e-4, "42 m by hand");
  near(r.cascades[2].rebaseResidual, 0.3571, 1e-4, "7 m by hand");
  assert.ok(r.maxOtherResidual < 1e-9, `other pairs ${r.maxOtherResidual}`);
  assert.match(r.reason, /cascade [12] jumps/);
});

test("K1: with the 12 km walk's whole-tile drop absent, main's shape reads green on all three bands (negative control: a walk with no rebase)", () => {
  const steps = mainShapeWalk().slice(0, 3);
  // Three steps, the rebase index on the last pair: no pair crosses a rebase.
  const r = cascadeOffsetContinuity(steps, {
    rebaseStepIndex: 2,
    maxResidual: 0.02,
  });
  assert.equal(r.measured, true);
  assert.equal(r.cascadesChecked, 3);
  assert.equal(r.pass, true, r.reason);
});

test("K1 MUTANT: with the main-shape branch unreachable, main's whole-tile rebase reads GREEN on cascade 0 alone", async () => {
  const mutant = await importMutated(METRIC_FILE, [
    [
      "  const resampledBands =\n    !Array.isArray(first.cascadeLengthsRaw) &&",
      "  const resampledBands =\n    false &&\n    !Array.isArray(first.cascadeLengthsRaw) &&",
    ],
  ]);
  const r = mutant.cascadeOffsetContinuity(mainShapeWalk(), {
    rebaseStepIndex: REBASE_STEP_INDEX,
    maxResidual: 0.02,
  });
  assert.equal(r.cascadesChecked, 1);
  assert.equal(r.pass, true);
});

test("K2: a record with per-cascade offsets but no per-cascade lengths keeps its one cascade, even when the walk is main's whole-tile drop", () => {
  // The negative control of K1: the branch reads a record's shape, not the
  // walk. The engine of this tree carries cascadeUvOffsets, so its record
  // must never be resampled (the existing "MAIN shape" case above runs the
  // real primitive; this one pins the discriminator on the main-shape walk).
  const steps = mainShapeWalk().map((s) => ({
    ...s,
    ocean: { ...s.ocean, cascadeUvOffsets: [0, 0, 0, 0] },
  }));
  const r = cascadeOffsetContinuity(steps, {
    rebaseStepIndex: REBASE_STEP_INDEX,
    maxResidual: 0.02,
  });
  assert.equal(r.measured, true);
  assert.equal(r.cascadesChecked, 1);
  assert.deepEqual(
    r.cascades.map((c) => c.lengthM),
    [250],
  );
  near(r.cascades[0].rebaseResidual, 0.5 / 250, 1e-9, "cascade 0");
});
