// camera-steps.spec.mjs - the camera-step piece against the real engine math and
// a fake scene that copies the engine's ocean frame rules. Pure Node: no
// browser, no GPU, no network.
//
// @purpose Asserts lib/camera-steps.mjs: the step-data validation, the ENU placement (offset, curvature drop discarded, height held at origin plus up) against an independent geodetic computation, the per-frame ocean census on a TIP-shaped and a MAIN-shaped fake scene (sleeping ocean, lost ocean, MAIN's missing flag), the anchor rebase read as anchorChanged at the 12 km crossing, the poses and drive walks (captures, readback labels, warm-up), the ocean offsets read after each pose's last frame and at a drive's first and last frames (plain copied arrays, null where the primitive lacks a field, null with no primitive), and the census verdict, and the same census and record read from the engine's own OceanSurfacePrimitive.update (the flag, the one anchor rebase, the patch frame as the origin's true east-north-up and then the outgoing east carried into the new tangent plane, the per-cascade fields and the up axis), with a negative control and inertness mutants for the clauses it pins.
// @status ACTIVE
//
// WHAT IS REAL AND WHAT IS FAKE. The placement runs against the engine's own
// Cartesian3, Cartographic, Transforms, Matrix4, Ellipsoid and Math (the barrel
// fixtures/camera-steps-engine-barrel.mjs); the expected positions come from
// the independent WGS84 formulas below, not from the engine. Most tests use a
// fake scene that copies these engine rules (a fake kinder than the engine
// would make the census worthless); the tests under "The real primitive" run
// the engine's own OceanSurfacePrimitive.update behind a fake scene and a fake
// feature renderer instead:
//   - Scene.js:3809 and :3817: every frame empties frameState.commandList and
//     sets frameState.oceanFftActive = false. Globe.js:1574 resets the flag
//     again at the globe's beginFrame. Main's tip has no oceanFftActive field
//     (FrameState.js:308 is on the base tree only) and empties the list at its
//     own Scene.js; the "main" fake is that shape.
//   - OceanSurfacePrimitive.js:557: the primitive resets the flag first;
//     :683-691: while the camera's height above the sea is outside
//     [-80 m, 15 km] it returns, pushing no command; :595-620: it rebases the
//     fixed anchor _a0 when the east or north offset from it exceeds
//     4 * patchExtent (patchExtent 3000 m, :139) and carries the frame to the
//     new anchor by parallel transport (:520-535) unless the jump is beyond
//     256 patches (:600-612); :717-728: the flag is true only when the feature
//     renderer added a command this frame.
//   - Renderer/WebGPU/WebGPUOceanRenderer.ts:514-520 and :908-909: the draw
//     command lives in primitive._webgpuCache.command, created on the first
//     awake frame, pushed into frameState.commandList each awake frame (the
//     flag is also set there).
//   - Scene/GlobeWaterOcean.js:152-155: disabling the ocean sets _primitive to
//     undefined. Scene/Globe.js:735-738: the public `water` accessor creates
//     the facade, so the fake's accessor throws: a census that read it fails.
//   - Scene/Camera.js:746: setView stores the destination and positionWC
//     reads it back (the camera's orientation is relative to the east-north-up
//     frame of the destination, CameraHelpers.js:43-75, and is not modelled).
//
// WHICH EAST. A pose's east is the true east of the ORIGIN, which is the patch
// frame at the first anchor; at a carried rebase the patch frame is the
// outgoing east carried into the new tangent plane, not the true east of the
// new anchor. The real-primitive tests state both with independent arithmetic.
//
// NEGATIVE CONTROLS. A camera above 15 km makes the ocean sleep, and the
// verdict must read FAIL; an ocean disabled mid-drive must read FAIL from the
// frame it vanishes; a row whose flag is false while a command is listed must
// read FAIL (the flag wins where it exists).
//
// MUTANTS (each makes one clause unreachable and shows the key case change):
//   - the ENU height reset removed -> the 12 km placement's height is wrong;
//   - the verdict's pass made always true -> the sleeping-ocean verdict passes;
//   - the anchor comparison made unreachable -> the rebase is not seen;
//   - the command-list lookup always true -> MAIN's fallback verdict passes
//     for a sleeping ocean;
//   - the ocean read made unreachable -> no pose carries ocean offsets.
//
// WHAT THIS CANNOT PROVE. That frameState.commandList still holds the frame's
// commands after scene.render() returns on the real WebGPU path, and that the
// real camera's setView agrees with the fake's; the browser job checks both.
//
// Runner home: test-visual-probe-contracts.

import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE_FILE = path.join(here, "lib", "camera-steps.mjs");
const BARREL_URL = pathToFileURL(
  path.join(here, "fixtures", "camera-steps-engine-barrel.mjs"),
).href;

enableEngineTsResolution();
const C = await import(BARREL_URL);
const real = await import(pathToFileURL(MODULE_FILE).href);
const {
  CAMERA_STEPS_DIAL,
  cameraStepsViolations,
  cameraStepsCensusVerdict,
  pagePlaceCameraStep,
  pageRenderFramesWithOceanCensus,
  runCameraSteps,
} = real;

// ---------------------------------------------------------------------------
// Independent WGS84 (no engine code): geodetic <-> ECEF, ENU basis.
// ---------------------------------------------------------------------------
const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);
const RAD = Math.PI / 180;

function geodeticToEcef(lonDeg, latDeg, h) {
  const lon = lonDeg * RAD;
  const lat = latDeg * RAD;
  const s = Math.sin(lat);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
  return [
    (n + h) * Math.cos(lat) * Math.cos(lon),
    (n + h) * Math.cos(lat) * Math.sin(lon),
    (n * (1 - WGS84_E2) + h) * s,
  ];
}

/** Bounded fixed-point iteration (12 rounds), exact to well below a micrometre. */
function ecefToGeodetic([x, y, z]) {
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  let h = 0;
  for (let i = 0; i < 12; i++) {
    const s = Math.sin(lat);
    const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
    h = p / Math.cos(lat) - n;
    lat = Math.atan2(z, p * (1 - (WGS84_E2 * n) / (n + h)));
  }
  return { lonDeg: Math.atan2(y, x) / RAD, latDeg: lat / RAD, h };
}

function enuBasis(lonDeg, latDeg) {
  const lon = lonDeg * RAD;
  const lat = latDeg * RAD;
  return {
    east: [-Math.sin(lon), Math.cos(lon), 0],
    north: [
      -Math.sin(lat) * Math.cos(lon),
      -Math.sin(lat) * Math.sin(lon),
      Math.cos(lat),
    ],
    up: [
      Math.cos(lat) * Math.cos(lon),
      Math.cos(lat) * Math.sin(lon),
      Math.sin(lat),
    ],
  };
}

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm3 = (a) => Math.hypot(a[0], a[1], a[2]);

/**
 * Where a placement must land: the origin's surface point plus the offset
 * along the origin's east / north on the tangent plane, dropped to the
 * ellipsoid along the normal, lifted to origin height plus up.
 */
function expectedPlacement(origin, east, north, up) {
  const surface = geodeticToEcef(origin.lon, origin.lat, 0);
  const basis = enuBasis(origin.lon, origin.lat);
  const flat = [0, 1, 2].map(
    (k) => surface[k] + east * basis.east[k] + north * basis.north[k],
  );
  const foot = ecefToGeodetic(flat);
  const ecef = geodeticToEcef(foot.lonDeg, foot.latDeg, origin.height + up);
  return { ecef, lonDeg: foot.lonDeg, latDeg: foot.latDeg };
}

// ---------------------------------------------------------------------------
// The fake world.
// ---------------------------------------------------------------------------
const PATCH_EXTENT_M = 3000; // OceanSurfacePrimitive.js:139
const SLEEP_MIN_M = -80; // OceanSurfacePrimitive.js:342
const SLEEP_MAX_M = 15000; // OceanSurfacePrimitive.js:343
const ORIGIN = { lon: -122.45, lat: 37.75, height: 80 };
const NADIR = -Math.PI / 2;

/**
 * A scene of `tree` "tip" (has frameState.oceanFftActive) or "main" (none).
 * `rendererPushes: false` is an awake primitive whose feature renderer adds no
 * command; `withPrimitive: false` is an ocean that was never enabled.
 */
function makeWorld({
  tree = "tip",
  rendererPushes = true,
  withPrimitive = true,
  startHeight = ORIGIN.height,
} = {}) {
  const tip = tree === "tip";
  const frameState = { commandList: [], frameNumber: 0 };
  if (tip) {
    frameState.oceanFftActive = false;
  }
  const camera = {
    positionWC: new C.Cartesian3(
      ...geodeticToEcef(ORIGIN.lon, ORIGIN.lat, startHeight),
    ),
    log: [],
    // Camera.js:746 (setView)
    setView({ destination, orientation }) {
      this.positionWC = C.Cartesian3.clone(destination);
      this.log.push({
        destination: [destination.x, destination.y, destination.z],
        orientation,
      });
    },
  };
  const primitive = {
    _a0: undefined,
    _a0East: new C.Cartesian3(),
    _a0North: new C.Cartesian3(),
    _a0Up: new C.Cartesian3(),
    _patchExtent: PATCH_EXTENT_M,
    _webgpuCache: undefined,
    update(fs) {
      if (tip) {
        fs.oceanFftActive = false; // OceanSurfacePrimitive.js:557
      }
      const cameraPos = camera.positionWC;
      const subpoint = C.Ellipsoid.WGS84.scaleToGeodeticSurface(
        cameraPos,
        new C.Cartesian3(),
      );
      const up = C.Ellipsoid.WGS84.geodeticSurfaceNormal(
        subpoint,
        new C.Cartesian3(),
      );
      const heightAboveSea = C.Cartesian3.dot(
        C.Cartesian3.subtract(cameraPos, subpoint, new C.Cartesian3()),
        up,
      );
      // OceanSurfacePrimitive.js:683-691
      if (!(heightAboveSea >= SLEEP_MIN_M && heightAboveSea <= SLEEP_MAX_M)) {
        return;
      }
      // OceanSurfacePrimitive.js:498-507 (the true basis) and, at a rebase,
      // :520-535 (the outgoing east carried into the new tangent plane).
      const establish = (previousEast = null) => {
        this._a0 = C.Cartesian3.clone(subpoint);
        const enu = C.Transforms.eastNorthUpToFixedFrame(
          this._a0,
          C.Ellipsoid.WGS84,
          new C.Matrix4(),
        );
        C.Matrix4.getColumn(enu, 0, this._a0East);
        C.Matrix4.getColumn(enu, 1, this._a0North);
        C.Matrix4.getColumn(enu, 2, this._a0Up);
        C.Cartesian3.normalize(this._a0East, this._a0East);
        C.Cartesian3.normalize(this._a0North, this._a0North);
        C.Cartesian3.normalize(this._a0Up, this._a0Up);
        if (previousEast !== null) {
          const lift = C.Cartesian3.multiplyByScalar(
            this._a0Up,
            C.Cartesian3.dot(previousEast, this._a0Up),
            new C.Cartesian3(),
          );
          const east = C.Cartesian3.subtract(
            previousEast,
            lift,
            new C.Cartesian3(),
          );
          C.Cartesian3.normalize(east, this._a0East);
          C.Cartesian3.cross(this._a0Up, this._a0East, this._a0North);
          C.Cartesian3.normalize(this._a0North, this._a0North);
        }
      };
      if (this._a0 === undefined) {
        establish();
      }
      const delta = C.Cartesian3.subtract(
        subpoint,
        this._a0,
        new C.Cartesian3(),
      );
      const offE = C.Cartesian3.dot(delta, this._a0East);
      const offN = C.Cartesian3.dot(delta, this._a0North);
      // OceanSurfacePrimitive.js:595-620
      if (
        Math.abs(offE) > this._patchExtent * 4 ||
        Math.abs(offN) > this._patchExtent * 4
      ) {
        const carried =
          Math.abs(offE) <= 250 * 256 && Math.abs(offN) <= 250 * 256;
        establish(carried ? C.Cartesian3.clone(this._a0East) : null);
      }
      // WebGPUOceanRenderer.ts:514-520, :908-909: the cache exists from the first awake
      // frame, the command with the first push.
      this._webgpuCache ??= { command: undefined };
      const before = fs.commandList.length;
      if (rendererPushes) {
        this._webgpuCache.command ??= { _isOceanSurface: true };
        fs.commandList.push(this._webgpuCache.command);
        if (tip) {
          fs.oceanFftActive = true; // WebGPUOceanRenderer.ts:908
        }
      }
      if (tip) {
        // OceanSurfacePrimitive.js:717-728
        fs.oceanFftActive = fs.commandList.length > before;
      }
    },
  };
  const ocean = { _primitive: withPrimitive ? primitive : undefined };
  const globe = {
    _water: { _ocean: ocean },
    get water() {
      throw new Error("the census read the public globe.water accessor");
    },
  };
  const scene = {
    camera,
    frameState,
    globe,
    initializeFrame() {},
    render() {
      frameState.commandList.length = 0; // Scene.js:3809
      if (tip) {
        frameState.oceanFftActive = false; // Scene.js:3817; Globe.js:1574
      }
      frameState.frameNumber += 1;
      if (ocean._primitive) {
        ocean._primitive.update(frameState);
      }
    },
  };
  return {
    scene,
    camera,
    frameState,
    primitive,
    ocean,
    viewer: { scene, clock: { currentTime: 0 } },
  };
}

const installed = [];
function makePage(world, { onEvaluate } = {}) {
  globalThis.viewer = world.viewer;
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  installed.push(true);
  let calls = 0;
  return {
    evaluate: async (fn, arg) => {
      calls += 1;
      if (onEvaluate) {
        onEvaluate(fn, calls);
      }
      return fn(arg);
    },
  };
}
after(() => {
  delete globalThis.viewer;
  delete globalThis.requestAnimationFrame;
});

const rigOf = (cameraSteps) => ({
  camera: { ...ORIGIN, heading: 0, pitch: NADIR, roll: 0 },
  dials: { [CAMERA_STEPS_DIAL]: cameraSteps },
});

const POSES = [
  { label: "o" },
  { label: "e11998", east: 11998 },
  { label: "e11999", east: 11999 },
  { label: "e12000.5", east: 12000.5 },
  { label: "e12001.5", east: 12001.5 },
];

// ---------------------------------------------------------------------------
// Validation.
// ---------------------------------------------------------------------------
test("cameraStepsViolations accepts the shapes the dial documents", () => {
  assert.equal(CAMERA_STEPS_DIAL, "cameraSteps");
  assert.deepEqual(
    cameraStepsViolations({
      mode: "poses",
      origin: { ...ORIGIN, heading: 0, pitch: NADIR, roll: 0 },
      steps: POSES,
      settleFrames: 30,
      capture: true,
      readback: { field: "foam", atLabels: ["e11999", "e12000.5"] },
    }),
    [],
  );
  assert.deepEqual(
    cameraStepsViolations({
      mode: "drive",
      drive: { east: 12500, frames: 5000 },
    }),
    [],
  );
});

test("cameraStepsViolations refuses each broken field by name", () => {
  const has = (spec, fragment) =>
    assert.ok(
      cameraStepsViolations(spec).some((v) => v.includes(fragment)),
      `${JSON.stringify(spec)} should violate "${fragment}": ${JSON.stringify(cameraStepsViolations(spec))}`,
    );
  has(null, "must be an object");
  has({ mode: "walk" }, "mode must be");
  has({ mode: "poses" }, "non-empty steps");
  has({ mode: "poses", steps: [{ label: "a" }, { label: "a" }] }, "not unique");
  has({ mode: "poses", steps: [{ label: "" }] }, "non-empty string");
  has(
    { mode: "poses", steps: [{ label: "a", east: Infinity }] },
    "steps[0].east",
  );
  has({ mode: "poses", steps: [{ label: "a", up: "2" }] }, "steps[0].up");
  has(
    { mode: "poses", steps: POSES, origin: { lon: 1, lat: 2 } },
    "origin.height",
  );
  has(
    {
      mode: "poses",
      steps: POSES,
      origin: { lon: 1, lat: 2, height: 3, pitch: NaN },
    },
    "origin.pitch",
  );
  has({ mode: "poses", steps: POSES, settleFrames: -1 }, "settleFrames");
  has({ mode: "poses", steps: POSES, settleFrames: 1.5 }, "settleFrames");
  has({ mode: "poses", steps: POSES, capture: "yes" }, "capture must");
  has(
    {
      mode: "poses",
      steps: POSES,
      readback: { field: "foam", atLabels: ["nope"] },
    },
    'names "nope"',
  );
  has(
    {
      mode: "poses",
      steps: POSES,
      readback: { field: "hue", atLabels: ["o"] },
    },
    "readback.field",
  );
  has({ mode: "poses", steps: POSES, drive: { frames: 3 } }, "no drive");
  has({ mode: "drive" }, "needs a drive");
  has({ mode: "drive", drive: { frames: 0 } }, "drive.frames");
  has({ mode: "drive", drive: { frames: 5001 } }, "drive.frames");
  has({ mode: "drive", drive: { frames: 2.5 } }, "drive.frames");
  has({ mode: "drive", drive: { frames: 5, east: NaN } }, "drive.east");
  has({ mode: "drive", drive: { frames: 5 }, steps: POSES }, "no steps");
});

// ---------------------------------------------------------------------------
// Placement on the real engine math.
// ---------------------------------------------------------------------------
const PLACEMENT_CASES = [
  { east: 0, north: 0, up: 0 },
  { east: 11998, north: 0, up: 0 },
  { east: 12000.5, north: 0, up: 0 },
  { east: 12000.5, north: 0, up: 25 },
  { east: 9000, north: 8000, up: 0 },
];

/** Place with `mod`'s function and measure against the independent expectation. */
async function measurePlacement(mod, { east, north, up }) {
  const world = makeWorld();
  const page = makePage(world);
  const result = await page.evaluate(mod.pagePlaceCameraStep, {
    moduleUrl: BARREL_URL,
    origin: ORIGIN,
    offset: { east, north, up },
    orientation: { heading: 0.3, pitch: NADIR, roll: 0 },
  });
  const expected = expectedPlacement(ORIGIN, east, north, up);
  const placed = world.camera.log.at(-1);
  const got = ecefToGeodetic(placed.destination);
  const surfaceFoot = geodeticToEcef(got.lonDeg, got.latDeg, 0);
  const origin0 = geodeticToEcef(ORIGIN.lon, ORIGIN.lat, 0);
  return {
    result,
    placed,
    expected,
    heightError: Math.abs(got.h - (ORIGIN.height + up)),
    positionError: norm3(sub3(placed.destination, expected.ecef)),
    chordMeters: norm3(sub3(surfaceFoot, origin0)),
    offsetMeters: Math.hypot(east, north),
  };
}

const placementWithinTolerance = (m) =>
  m.result.ok === true &&
  m.heightError < 1e-3 &&
  m.positionError < 1e-3 &&
  Math.abs(m.chordMeters - m.offsetMeters) < 0.5;

test("pagePlaceCameraStep lands at the offset with height origin plus up", async () => {
  for (const c of PLACEMENT_CASES) {
    const m = await measurePlacement(real, c);
    assert.equal(m.result.ok, true, JSON.stringify(m.result));
    assert.ok(
      m.heightError < 1e-3,
      `${JSON.stringify(c)} height off by ${m.heightError} m`,
    );
    assert.ok(
      m.positionError < 1e-3,
      `${JSON.stringify(c)} position off by ${m.positionError} m`,
    );
    assert.ok(
      Math.abs(m.chordMeters - m.offsetMeters) < 0.5,
      `${JSON.stringify(c)}: ${m.chordMeters} m from the origin, wanted ${m.offsetMeters}`,
    );
    // The page reports what the camera holds.
    assert.ok(Math.abs(m.result.observed.lon - m.expected.lonDeg) < 1e-9);
    assert.ok(Math.abs(m.result.observed.lat - m.expected.latDeg) < 1e-9);
    assert.ok(
      Math.abs(m.result.observed.height - (ORIGIN.height + c.up)) < 1e-3,
    );
    assert.deepEqual(m.placed.orientation, {
      heading: 0.3,
      pitch: NADIR,
      roll: 0,
    });
  }
});

test("pagePlaceCameraStep answers a reason, never a throw, for an absent page or module", async () => {
  delete globalThis.viewer;
  const noViewer = await pagePlaceCameraStep({
    moduleUrl: BARREL_URL,
    origin: ORIGIN,
    offset: { east: 0, north: 0, up: 0 },
    orientation: { heading: 0, pitch: 0, roll: 0 },
  });
  assert.equal(noViewer.ok, false);
  assert.match(noViewer.reason, /no viewer\.scene\.camera/);
  const page = makePage(makeWorld());
  const noModule = await page.evaluate(pagePlaceCameraStep, {
    moduleUrl: pathToFileURL(path.join(here, "fixtures", "no-such-barrel.mjs"))
      .href,
    origin: ORIGIN,
    offset: { east: 0, north: 0, up: 0 },
    orientation: { heading: 0, pitch: 0, roll: 0 },
  });
  assert.equal(noModule.ok, false);
  assert.match(noModule.reason, /did not load/);
});

test("MUTANT: without the height reset the 12 km placement is wrong, the origin placement is not", async () => {
  const mutant = await importMutated(MODULE_FILE, [
    [
      "const height = origin.height + offset.up;",
      "const height = carto.height + origin.height + offset.up;",
    ],
  ]);
  const atOrigin = await measurePlacement(mutant, PLACEMENT_CASES[0]);
  assert.equal(placementWithinTolerance(atOrigin), true);
  const at12km = await measurePlacement(mutant, PLACEMENT_CASES[2]);
  assert.equal(placementWithinTolerance(at12km), false);
  // The tangent plane stands about d^2 / 2R above the surface at 12 km.
  assert.ok(
    at12km.heightError > 10 && at12km.heightError < 13,
    String(at12km.heightError),
  );
  assert.equal(
    placementWithinTolerance(await measurePlacement(real, PLACEMENT_CASES[2])),
    true,
  );
});

// ---------------------------------------------------------------------------
// The census.
// ---------------------------------------------------------------------------
const flagsOf = (rows) => rows.map((r) => r.oceanFftActive);
const listedOf = (rows) => rows.map((r) => r.oceanCommandListed);
const moveTo = (world, heightM) => {
  world.camera.positionWC = new C.Cartesian3(
    ...geodeticToEcef(ORIGIN.lon, ORIGIN.lat, heightM),
  );
};

async function censusRun(world, heightsPerFrame, mod = real) {
  const page = makePage(world);
  const rows = [];
  let previousA0 = null;
  for (const h of heightsPerFrame) {
    moveTo(world, h);
    const answer = await page.evaluate(mod.pageRenderFramesWithOceanCensus, {
      frames: 1,
      previousA0,
    });
    rows.push(...answer.census);
    previousA0 = answer.census.at(-1).a0;
  }
  return rows.map((row, index) => ({ ...row, frame: index }));
}

test("census on an awake TIP ocean: flag true, command listed, anchor recorded and still", async () => {
  const world = makeWorld();
  const page = makePage(world);
  const answer = await page.evaluate(pageRenderFramesWithOceanCensus, {
    frames: 3,
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(flagsOf(answer.census), [true, true, true]);
  assert.deepEqual(listedOf(answer.census), [true, true, true]);
  assert.deepEqual(
    answer.census.map((r) => r.frame),
    [0, 1, 2],
  );
  assert.equal(answer.census[0].a0.length, 3);
  assert.ok(answer.census[0].a0.every(Number.isFinite));
  assert.deepEqual(
    answer.census.map((r) => r.anchorChanged),
    [null, false, false],
  );
  const verdict = cameraStepsCensusVerdict("tip-awake", {
    cameraSteps: {
      steps: [{ label: "x", placed: { ok: true }, census: answer.census }],
    },
  });
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
  assert.equal(verdict.framesCensused, 3);
  assert.deepEqual(verdict.framesWithoutOcean, []);
});

/** The negative control: a camera that climbs above 15 km after two awake frames. */
async function sleepingVerdict(mod) {
  const rows = await censusRun(makeWorld(), [80, 80, 20000, 20000], mod);
  return {
    rows,
    verdict: mod.cameraStepsCensusVerdict("sleeping", {
      steps: [{ label: "climb", placed: { ok: true }, census: rows }],
    }),
  };
}

test("NEGATIVE CONTROL: a sleeping ocean reads flag false and the verdict FAIL", async () => {
  const { rows, verdict } = await sleepingVerdict(real);
  assert.deepEqual(flagsOf(rows), [true, true, false, false]);
  assert.deepEqual(listedOf(rows), [true, true, false, false]);
  assert.equal(verdict.pass, false);
  assert.equal(verdict.notRun, undefined);
  assert.deepEqual(verdict.framesWithoutOcean, [2, 3]);
  assert.equal(verdict.framesCensused, 4);
  assert.equal(verdict.allFramesDark, undefined);
  assert.match(verdict.reason, /2 of 4/);
});

test("an ocean that never woke reads null command, a0 null, and every frame dark", async () => {
  const rows = await censusRun(makeWorld(), [20000, 20000, 20000]);
  assert.deepEqual(flagsOf(rows), [false, false, false]);
  assert.deepEqual(listedOf(rows), [null, null, null]);
  assert.ok(rows.every((r) => r.a0 === null && r.anchorChanged === null));
  const verdict = cameraStepsCensusVerdict("never", {
    steps: [{ label: "x", placed: { ok: true }, census: rows }],
  });
  assert.equal(verdict.pass, false);
  assert.equal(verdict.allFramesDark, true);
  assert.match(verdict.reason, /census is void/);
});

test("an awake primitive whose renderer pushes nothing reads flag false", async () => {
  const rows = await censusRun(makeWorld({ rendererPushes: false }), [80, 80]);
  assert.deepEqual(flagsOf(rows), [false, false]);
  assert.deepEqual(listedOf(rows), [null, null]);
});

test("a world with no ocean primitive reads null everywhere and never touches globe.water", async () => {
  const rows = await censusRun(makeWorld({ withPrimitive: false }), [80, 80]);
  assert.deepEqual(flagsOf(rows), [false, false]);
  assert.deepEqual(listedOf(rows), [null, null]);
  assert.ok(rows.every((r) => r.a0 === null));
});

test("MAIN-shaped scene: no flag field reads null and the verdict falls back to the command list", async () => {
  const world = makeWorld({ tree: "main" });
  assert.equal("oceanFftActive" in world.frameState, false);
  const awake = await censusRun(world, [80, 80, 80]);
  assert.deepEqual(flagsOf(awake), [null, null, null]);
  assert.deepEqual(listedOf(awake), [true, true, true]);
  const passes = cameraStepsCensusVerdict("main-awake", {
    steps: [{ label: "x", placed: { ok: true }, census: awake }],
  });
  assert.equal(passes.pass, true, JSON.stringify(passes));
});

/** MAIN-shaped, awake then sleeping: the fallback must read the sleep as FAIL. */
async function mainSleepingVerdict(mod) {
  const rows = await censusRun(
    makeWorld({ tree: "main" }),
    [80, 80, 20000, 20000],
    mod,
  );
  return {
    rows,
    verdict: mod.cameraStepsCensusVerdict("main-sleeping", {
      steps: [{ label: "x", placed: { ok: true }, census: rows }],
    }),
  };
}

test("MAIN-shaped scene that falls asleep: the fallback reads FAIL", async () => {
  const { rows, verdict } = await mainSleepingVerdict(real);
  assert.deepEqual(flagsOf(rows), [null, null, null, null]);
  assert.deepEqual(listedOf(rows), [true, true, false, false]);
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.framesWithoutOcean, [2, 3]);
});

test("NEGATIVE CONTROL: where the flag exists it wins over a listed command", () => {
  const rows = [
    {
      frame: 0,
      oceanFftActive: false,
      oceanCommandListed: true,
      a0: null,
      anchorChanged: null,
    },
  ];
  const verdict = cameraStepsCensusVerdict("flag-wins", {
    steps: [{ label: "x", placed: { ok: true }, census: rows }],
  });
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.framesWithoutOcean, [0]);
});

test("verdict: no frame is not run, a refused placement fails, the frame list stops at ten", () => {
  const none = cameraStepsCensusVerdict("none", {
    cameraSteps: { steps: [{ label: "x", placed: { ok: true }, census: [] }] },
  });
  assert.equal(none.pass, false);
  assert.equal(none.notRun, true);
  assert.equal(none.framesCensused, 0);
  const refused = cameraStepsCensusVerdict("refused", {
    cameraSteps: {
      steps: [
        {
          label: "bad",
          placed: { ok: false, reason: "no camera" },
          census: [],
        },
      ],
    },
  });
  assert.equal(refused.pass, false);
  assert.equal(refused.notRun, undefined);
  assert.match(refused.reason, /bad: the placement was refused \(no camera\)/);
  const dark = Array.from({ length: 25 }, (_, frame) => ({
    frame,
    oceanFftActive: false,
    oceanCommandListed: null,
    a0: null,
    anchorChanged: null,
  }));
  const long = cameraStepsCensusVerdict("long", {
    steps: [{ label: "x", placed: { ok: true }, census: dark }],
  });
  assert.deepEqual(long.framesWithoutOcean, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(long.framesCensused, 25);
});

test("MUTANT: a verdict that always passes lets the sleeping ocean through", async () => {
  const mutant = await importMutated(MODULE_FILE, [
    ["pass: failingCount === 0,", "pass: true,"],
  ]);
  assert.equal((await sleepingVerdict(real)).verdict.pass, false);
  assert.equal((await sleepingVerdict(mutant)).verdict.pass, true);
});

test("MUTANT: a command-list lookup that is always true lets MAIN's sleeping ocean through", async () => {
  const mutant = await importMutated(MODULE_FILE, [
    [
      "command && Array.isArray(list) ? list.includes(command) : null",
      "command && Array.isArray(list) ? true : null",
    ],
  ]);
  assert.equal((await mainSleepingVerdict(real)).verdict.pass, false);
  assert.equal((await mainSleepingVerdict(mutant)).verdict.pass, true);
});

// ---------------------------------------------------------------------------
// The walks.
// ---------------------------------------------------------------------------
function recorders() {
  const captures = [];
  const readbacks = [];
  return {
    captures,
    readbacks,
    capture: async (name) => {
      captures.push(name);
      return { name };
    },
    readback: async (page, options) => {
      readbacks.push({
        options,
        frameNumber: page.world.frameState.frameNumber,
      });
      return { available: true, field: options.field };
    },
  };
}

/** The 12 km rebase walk: poses on a TIP fake, 2 censused frames each. */
async function rebaseWalk(mod, { readbackSpec } = {}) {
  const world = makeWorld();
  const page = makePage(world);
  page.world = world;
  const rec = recorders();
  const result = await mod.runCameraSteps({
    page,
    rig: rigOf({
      mode: "poses",
      steps: POSES,
      settleFrames: 2,
      ...(readbackSpec ? { readback: readbackSpec } : {}),
    }),
    settle: async () => {
      throw new Error(
        "settle is the probe's renderer and is not used by the walk",
      );
    },
    capture: rec.capture,
    base: "water-rebase",
    readback: rec.readback,
    moduleUrl: BARREL_URL,
  });
  return { world, result, rec };
}

const changedPairs = (steps) =>
  steps.flatMap((s) =>
    s.census.map((row, i) => [s.label, i, row.anchorChanged]),
  );

test("poses walk: the anchor rebases once, at the first frame past 12000 m", async () => {
  const { world, result, rec } = await rebaseWalk(real);
  const record = result.cameraSteps;
  assert.equal(record.mode, "poses");
  assert.deepEqual(record.origin, {
    ...ORIGIN,
    heading: 0,
    pitch: NADIR,
    roll: 0,
  });
  assert.deepEqual(
    record.steps.map((s) => s.label),
    POSES.map((p) => p.label),
  );
  for (const step of record.steps) {
    assert.equal(step.placed.ok, true, JSON.stringify(step.placed));
    assert.equal(step.census.length, 2);
    assert.deepEqual(flagsOf(step.census), [true, true]);
    assert.deepEqual(listedOf(step.census), [true, true]);
  }
  assert.deepEqual(
    record.steps.map((s) => s.offset),
    [
      { east: 0, north: 0, up: 0 },
      { east: 11998, north: 0, up: 0 },
      { east: 11999, north: 0, up: 0 },
      { east: 12000.5, north: 0, up: 0 },
      { east: 12001.5, north: 0, up: 0 },
    ],
  );
  const trues = changedPairs(record.steps).filter(
    ([, , changed]) => changed === true,
  );
  assert.deepEqual(trues, [["e12000.5", 0, true]]);
  // The first frame of the walk has no previous anchor; every other frame has one.
  assert.equal(record.steps[0].census[0].anchorChanged, null);
  assert.ok(
    changedPairs(record.steps)
      .slice(1)
      .every(([, , changed]) => changed === true || changed === false),
  );
  // The anchor moves at the crossing and nowhere before it.
  const a0Of = (label) =>
    record.steps.find((s) => s.label === label).census.at(-1).a0;
  assert.deepEqual(a0Of("e11999"), a0Of("o"));
  assert.notDeepEqual(a0Of("e12000.5"), a0Of("e11999"));
  assert.deepEqual(a0Of("e12001.5"), a0Of("e12000.5"));
  // One capture per pose, named base-label; the camera was placed with the origin's orientation.
  assert.deepEqual(
    rec.captures,
    POSES.map((p) => `water-rebase-${p.label}`),
  );
  assert.deepEqual(
    record.steps.map((s) => s.capture.name),
    rec.captures,
  );
  assert.deepEqual(world.camera.log.at(-1).orientation, {
    heading: 0,
    pitch: NADIR,
    roll: 0,
  });
  // 5 poses x 2 frames, each a widget frame.
  assert.equal(world.frameState.frameNumber, 10);
  const verdict = cameraStepsCensusVerdict("rebase", result);
  assert.equal(verdict.pass, true, JSON.stringify(verdict));
  assert.equal(verdict.framesCensused, 10);
});

test("MUTANT: an anchor comparison that never runs hides the rebase", async () => {
  const mutant = await importMutated(MODULE_FILE, [
    [
      "previous !== null && a0 !== null",
      "false && previous !== null && a0 !== null",
    ],
  ]);
  const real12 = changedPairs(
    (await rebaseWalk(real)).result.cameraSteps.steps,
  ).filter(([, , c]) => c === true);
  const mutated = changedPairs(
    (await rebaseWalk(mutant)).result.cameraSteps.steps,
  ).filter(([, , c]) => c === true);
  assert.equal(real12.length, 1);
  assert.equal(mutated.length, 0);
});

test("poses walk reads the foam field at the named labels only, after that label's frames", async () => {
  const { world, result, rec } = await rebaseWalk(real, {
    readbackSpec: { field: "foam", atLabels: ["e11999", "e12000.5"] },
  });
  assert.equal(rec.readbacks.length, 2);
  assert.deepEqual(
    rec.readbacks.map((r) => r.options),
    [
      { frames: 0, field: "foam" },
      { frames: 0, field: "foam" },
    ],
  );
  // After the frames of the third pose (6) and of the fourth (8).
  assert.deepEqual(
    rec.readbacks.map((r) => r.frameNumber),
    [6, 8],
  );
  assert.deepEqual(
    result.cameraSteps.steps.filter((s) => s.readback).map((s) => s.label),
    ["e11999", "e12000.5"],
  );
  assert.equal(world.frameState.frameNumber, 10);
});

test("a readback that throws is recorded, not thrown", async () => {
  const world = makeWorld();
  const page = makePage(world);
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "poses",
      steps: [{ label: "a" }],
      settleFrames: 1,
      capture: false,
      readback: { field: "foam", atLabels: ["a"] },
    }),
    readback: async () => {
      throw new Error("device lost");
    },
    moduleUrl: BARREL_URL,
  });
  assert.equal(result.cameraSteps.steps[0].readback.available, false);
  assert.match(result.cameraSteps.steps[0].readback.reason, /device lost/);
});

test("capture: false and a missing capture function both skip the captures", async () => {
  for (const dial of [{ capture: false }, {}]) {
    const world = makeWorld();
    const page = makePage(world);
    const rec = recorders();
    await runCameraSteps({
      page,
      rig: rigOf({
        mode: "poses",
        steps: [{ label: "a" }],
        settleFrames: 1,
        ...dial,
      }),
      capture: dial.capture === false ? rec.capture : undefined,
      moduleUrl: BARREL_URL,
    });
    assert.deepEqual(rec.captures, []);
  }
});

test("a refused placement is recorded with its reason and stops the walk", async () => {
  const world = makeWorld();
  const page = makePage(world);
  const rec = recorders();
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "poses",
      steps: [{ label: "a" }, { label: "b", east: 5 }, { label: "c", east: 9 }],
      settleFrames: 1,
    }),
    capture: rec.capture,
    base: "refuse",
    moduleUrl: pathToFileURL(path.join(here, "fixtures", "no-such-barrel.mjs"))
      .href,
  });
  assert.equal(result.cameraSteps.steps.length, 1);
  assert.equal(result.cameraSteps.steps[0].placed.ok, false);
  assert.match(result.cameraSteps.steps[0].placed.reason, /did not load/);
  assert.deepEqual(rec.captures, []);
  assert.equal(world.frameState.frameNumber, 0);
  const verdict = cameraStepsCensusVerdict("refused-walk", result);
  assert.equal(verdict.pass, false);
  assert.match(verdict.reason, /a: the placement was refused/);
});

test("runCameraSteps throws a TypeError for a bad dial or no origin", async () => {
  const page = makePage(makeWorld());
  await assert.rejects(
    runCameraSteps({
      page,
      rig: rigOf({ mode: "drive", drive: { frames: 0 } }),
    }),
    /drive\.frames/,
  );
  await assert.rejects(
    runCameraSteps({
      page,
      rig: {
        dials: { cameraSteps: { mode: "poses", steps: [{ label: "a" }] } },
      },
    }),
    /no origin\.lon/,
  );
});

/** Great-circle-free check: chord from the origin's surface point to the camera's surface foot. */
function distanceFromOrigin(logged) {
  const got = ecefToGeodetic(logged.destination);
  return norm3(
    sub3(
      geodeticToEcef(got.lonDeg, got.latDeg, 0),
      geodeticToEcef(ORIGIN.lon, ORIGIN.lat, 0),
    ),
  );
}

test("drive walk: one placement and one censused frame per step, linear to 12.5 km, start and end captured", async () => {
  const world = makeWorld();
  const page = makePage(world);
  const rec = recorders();
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "drive",
      drive: { east: 12500, frames: 5 },
      settleFrames: 2,
    }),
    capture: rec.capture,
    base: "drive",
    moduleUrl: BARREL_URL,
  });
  const drive = result.cameraSteps.drive;
  assert.deepEqual(result.cameraSteps.steps, []);
  assert.equal(drive.frames, 5);
  assert.deepEqual(
    drive.census.map((r) => r.frame),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(flagsOf(drive.census), [true, true, true, true, true]);
  // 1 placement for the warm-up plus 5 along the path.
  assert.equal(world.camera.log.length, 6);
  const path5 = world.camera.log.slice(1).map(distanceFromOrigin);
  [0, 3125, 6250, 9375, 12500].forEach((want, i) =>
    assert.ok(
      Math.abs(path5[i] - want) < 0.5,
      `frame ${i}: ${path5[i]} vs ${want}`,
    ),
  );
  // 2 warm-up frames (not judged) + 5 driven frames.
  assert.equal(world.frameState.frameNumber, 7);
  assert.deepEqual(rec.captures, ["drive-start", "drive-end"]);
  // The 12.5 km drive crosses the rebase: the anchor changed once on the path.
  assert.equal(drive.census.filter((r) => r.anchorChanged === true).length, 1);
  assert.equal(drive.census[0].anchorChanged, false);
  assert.equal(cameraStepsCensusVerdict("drive", result).pass, true);
});

test("drive walk with one frame stays at the origin and captures once", async () => {
  const world = makeWorld();
  const page = makePage(world);
  const rec = recorders();
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "drive",
      drive: { east: 12500, frames: 1 },
      settleFrames: 0,
    }),
    capture: rec.capture,
    base: "one",
    moduleUrl: BARREL_URL,
  });
  assert.equal(result.cameraSteps.drive.census.length, 1);
  assert.ok(distanceFromOrigin(world.camera.log[0]) < 0.5);
  assert.deepEqual(rec.captures, ["one-start"]);
});

test("NEGATIVE CONTROL: an ocean switched off mid-drive reads FAIL from the frame it vanishes", async () => {
  const world = makeWorld();
  const page = makePage(world, {
    onEvaluate: (fn, call) => {
      // Call 1 is the first placement (no warm-up); placements are the odd calls.
      if (fn === pagePlaceCameraStep && call === 5) {
        world.ocean._primitive = undefined; // GlobeWaterOcean.js:153-155
      }
    },
  });
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "drive",
      drive: { east: 12500, frames: 5 },
      settleFrames: 0,
    }),
    moduleUrl: BARREL_URL,
  });
  const drive = result.cameraSteps.drive;
  assert.deepEqual(flagsOf(drive.census), [true, true, false, false, false]);
  assert.deepEqual(listedOf(drive.census), [true, true, null, null, null]);
  const verdict = cameraStepsCensusVerdict("lost", result);
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.framesWithoutOcean, [2, 3, 4]);
});

test("NEGATIVE CONTROL: poses that lift the camera above 15 km read FAIL at those poses", async () => {
  const world = makeWorld();
  const page = makePage(world);
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "poses",
      steps: [{ label: "low" }, { label: "high", up: 20000 }],
      settleFrames: 2,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  const verdict = cameraStepsCensusVerdict("high", result);
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.framesWithoutOcean, [2, 3]);
  assert.deepEqual(flagsOf(result.cameraSteps.steps[1].census), [false, false]);
});

// ---------------------------------------------------------------------------
// The ocean offsets (`ocean`) read after a pose's last frame.
// ---------------------------------------------------------------------------
/**
 * Give the fake primitive the offset fields the real one carries
 * (OceanSurfacePrimitive.js:165-178, :199-202; _cascadeLengths from
 * OceanSpectrumProperties.js:21) and make its update set the uv offset from the
 * frame number, as the real update sets it each awake frame (:623-624).
 */
function withOffsets(world, { cascadeUvOffsets, tipLengths = true } = {}) {
  const p = world.primitive;
  const update = p.update;
  p._patchLength = 250;
  p._phaseOffsetX = 0.25;
  p._phaseOffsetY = 0.5;
  p._anchor = new C.Cartesian3(1, 2, 3);
  if (tipLengths) {
    p._cascadeLengths = Object.freeze([250, 42, 7]);
  }
  if (cascadeUvOffsets) {
    p._cascadeUvOffsets = cascadeUvOffsets;
  }
  p.update = function (fs) {
    this._uvOffsetX = fs.frameNumber;
    this._uvOffsetY = -fs.frameNumber;
    update.call(this, fs);
  };
  return world;
}

const oceanOf = async (world, extra = {}) => {
  const page = makePage(world);
  const answer = await page.evaluate(pageRenderFramesWithOceanCensus, {
    frames: 2,
    readOcean: true,
    ...extra,
  });
  return answer;
};

test("ocean offsets without the second round's fields: copied plain arrays, cascade offsets null", async () => {
  const world = withOffsets(makeWorld());
  const answer = await oceanOf(world);
  assert.equal(answer.ok, true);
  const ocean = answer.ocean;
  assert.deepEqual(ocean.uvOffset, [2, -2]);
  assert.deepEqual(ocean.phaseOffset, [0.25, 0.5]);
  assert.equal(ocean.cascadeUvOffsets, null);
  assert.equal(ocean.cascadePhaseOffsets, null);
  assert.equal(ocean.patchLength, 250);
  assert.deepEqual(ocean.cascadeLengthsRaw, [250, 42, 7]);
  assert.notEqual(ocean.cascadeLengthsRaw, world.primitive._cascadeLengths);
  assert.deepEqual(ocean.anchor, [1, 2, 3]);
  assert.equal(ocean.a0.length, 3);
  assert.ok(ocean.a0.every(Number.isFinite));
  near3(ocean.a0East, 1);
  near3(ocean.a0North, 1);
  // The record crosses the page boundary: it must survive a JSON round trip.
  assert.deepEqual(JSON.parse(JSON.stringify(ocean)), ocean);
});

function near3(vector, length) {
  assert.equal(vector.length, 3);
  assert.ok(Math.abs(Math.hypot(...vector) - length) < 1e-9);
}

test("ocean offsets with the second round's Float64Array fields: plain arrays of 4, copied", async () => {
  const cuv = new Float64Array([0.1, 0.2, 0.3, 0.4]);
  const cph = new Float64Array([0.5, 0.6, 0.7, 0.8]);
  const world = withOffsets(makeWorld(), { cascadeUvOffsets: cuv });
  world.primitive._cascadePhaseOffsets = cph;
  const { ocean } = await oceanOf(world);
  assert.ok(Array.isArray(ocean.cascadeUvOffsets));
  assert.deepEqual(ocean.cascadeUvOffsets, [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(ocean.cascadePhaseOffsets, [0.5, 0.6, 0.7, 0.8]);
  cuv[0] = 9;
  assert.equal(ocean.cascadeUvOffsets[0], 0.1);
});

test("ocean offsets: a wrong-length or non-finite field reads null, a missing primitive reads null, no read adds no key", async () => {
  const world = withOffsets(makeWorld(), {
    cascadeUvOffsets: new Float64Array([0.1, 0.2, 0.3]),
  });
  world.primitive._phaseOffsetY = NaN;
  const { ocean } = await oceanOf(world);
  assert.equal(ocean.cascadeUvOffsets, null);
  assert.equal(ocean.phaseOffset, null);
  assert.deepEqual(ocean.uvOffset, [2, -2]);

  const gone = makeWorld({ withPrimitive: false });
  const answer = await oceanOf(gone);
  assert.equal(answer.ok, true);
  assert.equal(answer.ocean, null);

  const quiet = await makePage(makeWorld()).evaluate(
    pageRenderFramesWithOceanCensus,
    { frames: 1 },
  );
  assert.equal("ocean" in quiet, false);
});

test("ocean offsets: a primitive that throws on read gives null, not a throw", async () => {
  const world = withOffsets(makeWorld());
  Object.defineProperty(world.primitive, "_patchLength", {
    get() {
      throw new Error("private field read failed");
    },
  });
  const answer = await oceanOf(world);
  assert.equal(answer.ok, true);
  assert.equal(answer.ocean, null);
});

test("poses walk records ocean after each pose's last censused frame", async () => {
  const world = withOffsets(makeWorld());
  const page = makePage(world);
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "poses",
      steps: POSES,
      settleFrames: 2,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  const steps = result.cameraSteps.steps;
  // Two frames per pose, so the last frame of pose k is frame 2 * (k + 1).
  assert.deepEqual(
    steps.map((s) => s.ocean.uvOffset),
    [2, 4, 6, 8, 10].map((n) => [n, -n]),
  );
  assert.ok(steps.every((s) => s.ocean.anchor.length === 3));
  assert.ok(steps.every((s) => s.ocean.cascadeUvOffsets === null));
});

test("poses walk on a MAIN-shaped primitive records null for the fields MAIN lacks", async () => {
  const world = withOffsets(makeWorld({ tree: "main" }), { tipLengths: false });
  delete world.primitive._phaseOffsetX;
  delete world.primitive._phaseOffsetY;
  const page = makePage(world);
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "poses",
      steps: POSES.slice(0, 2),
      settleFrames: 1,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  for (const step of result.cameraSteps.steps) {
    assert.equal(step.ocean.phaseOffset, null);
    assert.equal(step.ocean.cascadeLengthsRaw, null);
    assert.equal(step.ocean.cascadeUvOffsets, null);
    assert.equal(step.ocean.patchLength, 250);
  }
});

test("a pose whose primitive is gone records ocean null", async () => {
  const world = withOffsets(makeWorld({ withPrimitive: false }));
  const result = await runCameraSteps({
    page: makePage(world),
    rig: rigOf({
      mode: "poses",
      steps: POSES.slice(0, 2),
      settleFrames: 1,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  assert.deepEqual(
    result.cameraSteps.steps.map((s) => s.ocean),
    [null, null],
  );
});

test("drive walk reads ocean at its first and last frames only", async () => {
  const world = withOffsets(makeWorld());
  const page = makePage(world);
  const reads = [];
  const evaluate = page.evaluate;
  page.evaluate = async (fn, arg) => {
    if (fn === pageRenderFramesWithOceanCensus) {
      reads.push(arg.readOcean);
    }
    return evaluate(fn, arg);
  };
  const result = await runCameraSteps({
    page,
    rig: rigOf({
      mode: "drive",
      drive: { east: 12500, frames: 5 },
      settleFrames: 0,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  assert.deepEqual(reads, [true, false, false, false, true]);
  const { first, last } = result.cameraSteps.drive.ocean;
  assert.deepEqual(first.uvOffset, [1, -1]);
  assert.deepEqual(last.uvOffset, [5, -5]);

  const single = await runCameraSteps({
    page: makePage(withOffsets(makeWorld())),
    rig: rigOf({
      mode: "drive",
      drive: { east: 100, frames: 1 },
      settleFrames: 0,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  assert.deepEqual(single.cameraSteps.drive.ocean.first.uvOffset, [1, -1]);
  assert.deepEqual(single.cameraSteps.drive.ocean.last.uvOffset, [1, -1]);
});

test("MUTANT: an ocean read that never runs leaves every pose without ocean", async () => {
  const mutant = await importMutated(MODULE_FILE, [
    [
      "  if (readOcean) {\n    return {\n      ok: true,\n      census,",
      "  if (false && readOcean) {\n    return {\n      ok: true,\n      census,",
    ],
  ]);
  const result = await mutant.runCameraSteps({
    page: makePage(withOffsets(makeWorld())),
    rig: rigOf({
      mode: "poses",
      steps: POSES.slice(0, 2),
      settleFrames: 1,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  assert.deepEqual(
    result.cameraSteps.steps.map((s) => s.ocean),
    [null, null],
  );
});

// ---------------------------------------------------------------------------
// The real primitive: the engine's own OceanSurfacePrimitive.update behind a
// fake scene and a fake feature renderer, read by the same census.
// ---------------------------------------------------------------------------
const ENGINE_SOURCE_URL = pathToFileURL(
  path.join(here, "..", "..", "packages", "engine", "Source") + path.sep,
).href;
const OceanSurfacePrimitive = (
  await import(`${ENGINE_SOURCE_URL}Scene/OceanSurfacePrimitive.js`)
).default;
const VerticalDatum = (
  await import(`${ENGINE_SOURCE_URL}Core/VerticalDatum.js`)
).default;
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
/** The carry of the patch frame at a rebase (:618) made unreachable. */
const NoTransportPrimitive = (
  await importMutated(ENGINE_PRIMITIVE_FILE, [
    [
      "transportAnchorEast(this, previousEast);",
      "if (false) { transportAnchorEast(this, previousEast); }",
    ],
  ])
).default;

/**
 * The real primitive behind a fake scene. The fake feature renderer adds the
 * ocean command the way WebGPUOceanRenderer.ts:514-520 and :908-909 do, or adds
 * none (\`rendererPushes: false\`), so the flag the primitive sets from the
 * command list (:717-728) is the engine's own.
 */
function makeRealWorld({
  PrimitiveClass = OceanSurfacePrimitive,
  rendererPushes = true,
} = {}) {
  const primitive = new PrimitiveClass({
    verticalDatum: VerticalDatum.ELLIPSOID,
    tideEnabled: false,
  });
  const camera = {
    positionWC: new C.Cartesian3(
      ...geodeticToEcef(ORIGIN.lon, ORIGIN.lat, ORIGIN.height),
    ),
    setView({ destination }) {
      this.positionWC = C.Cartesian3.clone(destination);
    },
  };
  const frameState = {
    camera,
    commandList: [],
    frameNumber: 0,
    oceanFftActive: false,
    context: {
      isWebGPU: true,
      uniformState: undefined,
      getFeatureRenderer: () => ({
        update(p, fs) {
          if (rendererPushes) {
            p._webgpuCache ??= { command: { _isOceanSurface: true } };
            fs.commandList.push(p._webgpuCache.command);
          }
        },
      }),
    },
  };
  const scene = {
    camera,
    frameState,
    globe: { _water: { _ocean: { _primitive: primitive } } },
    initializeFrame() {},
    render() {
      frameState.commandList.length = 0; // Scene.js:3809
      frameState.oceanFftActive = false; // Scene.js:3817
      frameState.frameNumber += 1;
      primitive.update(frameState);
    },
  };
  return { scene, camera, frameState, primitive };
}

async function realWalk(world, steps, { mod = real } = {}) {
  globalThis.viewer = { scene: world.scene, clock: { currentTime: 0 } };
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  const result = await mod.runCameraSteps({
    page: { evaluate: async (fn, arg) => fn(arg) },
    rig: rigOf({
      mode: "poses",
      steps,
      settleFrames: 2,
      capture: false,
    }),
    moduleUrl: BARREL_URL,
  });
  return result;
}

/** The angle between two vectors, exact for tiny angles (atan2, not acos). */
const angleBetween = (a, b) =>
  Math.atan2(
    norm3([
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ]),
    dot3(a, b),
  );

/** Independent: \`previousEast\` carried into the tangent plane at \`anchor\`. */
function carriedEast(previousEast, anchor) {
  const g = ecefToGeodetic(anchor);
  const up = enuBasis(g.lonDeg, g.latDeg).up;
  const lift = dot3(previousEast, up);
  const east = [
    previousEast[0] - lift * up[0],
    previousEast[1] - lift * up[1],
    previousEast[2] - lift * up[2],
  ];
  const length = norm3(east);
  return east.map((v) => v / length);
}

let rebaseWalkMemo;
const getRealRebaseWalk = () =>
  (rebaseWalkMemo ??= realWalk(makeRealWorld(), POSES));

test("real primitive: the census flag is the engine's own, true with a command, false without one and above 15 km", async () => {
  const awake = await realWalk(makeRealWorld(), [
    { label: "low" },
    { label: "high", up: 20000 },
  ]);
  const [low, high] = awake.cameraSteps.steps;
  assert.deepEqual(flagsOf(low.census), [true, true]);
  assert.deepEqual(listedOf(low.census), [true, true]);
  assert.deepEqual(flagsOf(high.census), [false, false]);
  assert.deepEqual(listedOf(high.census), [false, false]);
  assert.equal(cameraStepsCensusVerdict("real", awake).pass, false);

  const noCommand = await realWalk(
    makeRealWorld({ rendererPushes: false }),
    POSES.slice(0, 1),
  );
  assert.deepEqual(flagsOf(noCommand.cameraSteps.steps[0].census), [
    false,
    false,
  ]);
  assert.equal(cameraStepsCensusVerdict("real", noCommand).pass, false);

  const onlyLow = await realWalk(makeRealWorld(), POSES.slice(0, 1));
  assert.equal(cameraStepsCensusVerdict("real", onlyLow).pass, true);
});

test("real primitive: the anchor rebases once at the first frame past 12000 m, and the record carries the patch frame", async () => {
  const result = await getRealRebaseWalk();
  const steps = result.cameraSteps.steps;
  const trues = changedPairs(steps).filter(([, , changed]) => changed === true);
  assert.deepEqual(trues, [["e12000.5", 0, true]]);
  assert.equal(cameraStepsCensusVerdict("real", result).pass, true);
  // At the first anchor the patch frame is the true east-north-up of the
  // origin's surface point: the frame the poses' offsets are measured in.
  const o = enuBasis(ORIGIN.lon, ORIGIN.lat);
  const first = steps[0].ocean;
  assert.ok(angleBetween(first.a0East, o.east) < 1e-9);
  assert.ok(angleBetween(first.a0North, o.north) < 1e-9);
  assert.ok(angleBetween(first.a0Up, o.up) < 1e-9);
  // Every pose's record carries the engine's own up for its anchor.
  for (const step of steps) {
    const g = ecefToGeodetic(step.ocean.a0);
    assert.ok(
      angleBetween(step.ocean.a0Up, enuBasis(g.lonDeg, g.latDeg).up) < 1e-9,
      `a0Up of ${step.label}`,
    );
    assert.equal(step.ocean.cascadeUvOffsets.length, 4);
    assert.equal(step.ocean.cascadePhaseOffsets.length, 4);
  }
  // The per-cascade phase is zero until the rebase and carried after it.
  assert.deepEqual(steps[2].ocean.cascadePhaseOffsets, [0, 0, 0, 0]);
  assert.ok(steps[3].ocean.cascadePhaseOffsets.some((v) => v !== 0));
});

test("real primitive: at the carried rebase the patch frame is the outgoing east carried into the new tangent plane, turned from true east by the meridian convergence", async () => {
  const steps = (await getRealRebaseWalk()).cameraSteps.steps;
  const before = steps[2].ocean;
  const after = steps[3].ocean;
  assert.deepEqual(after.a0East.length, 3);
  // Independent arithmetic: the old east projected into the new tangent plane.
  const expected = carriedEast(before.a0East, after.a0);
  assert.ok(
    angleBetween(after.a0East, expected) < 1e-9,
    `carried east: ${angleBetween(after.a0East, expected)} rad`,
  );
  // True east of the new anchor, and the turn between the two against
  // dLon * sin(lat) from the two anchors' geodetic positions.
  const g0 = ecefToGeodetic(before.a0);
  const g1 = ecefToGeodetic(after.a0);
  const trueEast = enuBasis(g1.lonDeg, g1.latDeg).east;
  const turn = angleBetween(after.a0East, trueEast);
  const convergence =
    (g1.lonDeg - g0.lonDeg) *
    RAD *
    Math.sin(((g0.latDeg + g1.latDeg) / 2) * RAD);
  assert.ok(turn > 1e-3, `the patch frame is turned: ${turn} rad`);
  assert.ok(
    Math.abs(turn / convergence - 1) < 0.03,
    `turn ${turn} rad against dLon * sin(lat) ${convergence} rad`,
  );
  // The pose's offset is the origin's true east: the same walk places the
  // camera 12000.5 m east of the origin on the tangent plane (the placement
  // tests above), and the patch frame at the first anchor is that east.
  assert.deepEqual(steps[3].offset, { east: 12000.5, north: 0, up: 0 });
});

test("MUTANT: with the engine's frame transport unreachable the patch frame is the true east of the new anchor and the carried-east premise reads false", async () => {
  const mutant = await realWalk(
    makeRealWorld({ PrimitiveClass: NoTransportPrimitive }),
    POSES,
  );
  const steps = mutant.cameraSteps.steps;
  const expected = carriedEast(steps[2].ocean.a0East, steps[3].ocean.a0);
  assert.ok(
    angleBetween(steps[3].ocean.a0East, expected) > 1e-4,
    "the frame is the true east, not the carried one",
  );
  const g1 = ecefToGeodetic(steps[3].ocean.a0);
  assert.ok(
    angleBetween(steps[3].ocean.a0East, enuBasis(g1.lonDeg, g1.latDeg).east) <
      1e-9,
  );
});

test("MUTANT: an a0Up read that never runs leaves the record without the engine's up", async () => {
  const mutant = await importMutated(MODULE_FILE, [
    ["a0Up: vec3(primitive._a0Up),", "a0Up: null,"],
  ]);
  const result = await realWalk(makeRealWorld(), POSES.slice(0, 1), {
    mod: mutant,
  });
  assert.equal(result.cameraSteps.steps[0].ocean.a0Up, null);
  const ok = await realWalk(makeRealWorld(), POSES.slice(0, 1));
  assert.equal(ok.cameraSteps.steps[0].ocean.a0Up.length, 3);
});

test("the fake ocean's anchor, rebase flags and patch frame agree with the real primitive's over the 12 km walk", async () => {
  const fake = (await rebaseWalk(real)).result.cameraSteps.steps;
  const engine = (await getRealRebaseWalk()).cameraSteps.steps;
  assert.equal(fake.length, engine.length);
  assert.deepEqual(changedPairs(fake), changedPairs(engine));
  for (const [k, step] of engine.entries()) {
    const a = step.ocean;
    const b = fake[k].ocean;
    assert.ok(norm3(sub3(a.a0, b.a0)) < 1e-6, `anchor of ${step.label}`);
    for (const key of ["a0East", "a0North", "a0Up"]) {
      assert.ok(
        angleBetween(a[key], b[key]) < 1e-9,
        `${key} of ${step.label}: ${angleBetween(a[key], b[key])} rad`,
      );
    }
  }
});
