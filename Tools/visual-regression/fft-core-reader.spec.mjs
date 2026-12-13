// fft-core-reader.spec.mjs - the FFT core boundary reader against the real
// engine camera and projection math and a fake scene that copies the engine's
// frame rules. Pure Node: no browser, no GPU, no network.
//
// @purpose Asserts lib/fft-core-reader.mjs: the boundary row of the E-FFT-ifft pose against an independent closed-form pinhole derivation (in both clip-space conventions), the horizon-limited answer for a nadir camera whose view cannot reach the core edge, the unavailable answers for a MAIN-shaped frame state and for an inactive ocean, the use of the sea height (negative control), the node-side wrapper, the radius the real OceanSurfacePrimitive publishes (0.7 of the patch extent while a command is listed), and inertness mutants for the clauses it pins.
// @status ACTIVE
//
// WHAT IS REAL AND WHAT IS FAKE. The camera is the engine's own Camera with its
// own PerspectiveFrustum (the barrel fixtures/fft-core-engine-barrel.mjs), and
// the projection is the engine's own SceneTransforms.worldToWindowCoordinates,
// so the reader runs over real view and projection matrices. The scene around
// them is a fake that copies these engine rules (a fake kinder than the engine
// would make the reader worthless):
//   - Scene/Camera.js:215-217: the camera's frustum aspect ratio is the
//     drawing buffer's width over its height and its fov is 60 degrees;
//     packages/core/Source/PerspectiveFrustum.js:439-443: for an aspect ratio above 1 the fov
//     is the HORIZONTAL angle (fovy = 2 atan(tan(fov / 2) / aspect)).
//   - Scene/SceneTransforms.js:121-145: the projection reads
//     scene.frameState (mode), scene.canvas.clientWidth / clientHeight and
//     scene.context.clipSpaceConvention; :290-296 returns undefined for a
//     point behind the camera; :305 flips y so it counts down from the top.
//   - Scene/FrameState.js:308 and :318 (TIP): oceanFftActive and
//     oceanFftCoreRadiusM exist from construction (false, 0.0); the primitive
//     sets the radius to patchExtent * 0.7 (3000 * 0.7 = 2100 m,
//     Scene/OceanSurfacePrimitive.js:139, :722-727) when its command was
//     added. MAIN has neither field (FrameState.js has no oceanFft* names), so
//     the MAIN-shaped frame state carries neither.
//   - Scene/Globe.js:693 / :736, Scene/GlobeWater.js:428 / :482,
//     Scene/GlobeWaterOcean.js:43 / :121, Scene/OceanSurfacePrimitive.js:217 /
//     :443: the sea height is globe._water._ocean._primitive._anchorHeightM.
//   - The core is a disc about the camera's ground point (GlobeTerrain.wgsl:
//     8833-8841), so no east enters: the reader's east-north-up basis only
//     sweeps bearings, and the expectation below sweeps them in its own basis.
//
// THE INDEPENDENT EXPECTATION uses no engine code: a camera at height h above
// the sea looks along heading H and pitch p; its forward, right and up vectors
// follow from those angles; the core edge point for bearing b is
// (R sin b, R cos b, -h) from the camera in east-north-up; its pinhole
// coordinates are x = W/2 + f (p.right / p.forward), y = H/2 - f (p.up /
// p.forward) with f = (W / 2) / tan(fov / 2). The boundary row is the largest
// y over a fine bearing scan among points ahead of the camera on the canvas
// (0 <= x <= W, 0 <= y <= H).
//
// NEGATIVE CONTROLS. A sea at -100 m (a geoid sea) read as the ellipsoid must
// move the row by whole rows; a camera that cannot see the edge must read
// horizon-limited, not a row; a camera whose frame lies wholly beyond the edge
// must read the frame bottom, not horizon-limited.
//
// MUTANTS (each makes one clause unreachable and shows the key case change):
//   - the sea height read replaced by 0 -> the geoid case moves to the
//     ellipsoid row;
//   - the largest-y selection replaced by the smallest y -> the pose's row
//     moves up by whole rows;
//   - the largest-y selection replaced by the first visible point -> a rolled
//     camera's row moves (an unrolled camera's two side points are level, so
//     that pose cannot tell the first from the largest);
//   - the canvas filter on x removed -> the pose's row moves down;
//   - the frame-beyond-the-core branch made unreachable -> the 5000 m camera
//     reads horizon limited instead of the frame-bottom row.
//
// WHAT THIS CANNOT PROVE. That the real page's scene, canvas and camera expose
// the fields the fake supplies (the browser job reads them), that the reader's
// core radius matches the lid in the shader's draw, and that the red-dominant
// pixels of a captured frame start where this row says (a capture measurement).
//
// Runner home: test-visual-probe-contracts.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE_FILE = path.join(here, "lib", "fft-core-reader.mjs");
const BARREL_URL = pathToFileURL(
  path.join(here, "fixtures", "fft-core-engine-barrel.mjs"),
).href;

enableEngineTsResolution();
const C = await import(BARREL_URL);
const real = await import(pathToFileURL(MODULE_FILE).href);
const {
  CORE_ROW_MARGIN_PX,
  FFT_CORE_DEFAULT_SAMPLES,
  FFT_CORE_MODULE_URL,
  pageReadFftCore,
  readFftCore,
} = real;

const WIDTH = 1280;
const HEIGHT = 720;
const FOV_DEGREES = 60;
const RADIUS_M = 3000 * 0.7;
// A roll that makes the two canvas sides of the edge unequal.
const ROLL = -0.15;

// The E-FFT-ifft rig pose (rigs/ocean-fft-patch-rebase.mjs).
const RIG = {
  lon: -140.0,
  lat: 20.0,
  height: 35,
  heading: 0.785398,
  pitch: -0.22,
  roll: 0,
};

// ---------------------------------------------------------------------------
// Independent pinhole derivation (no engine code).
// ---------------------------------------------------------------------------
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

function expectedBoundaryRow({
  heightAboveSea,
  heading,
  pitch,
  radius,
  scan = 20000,
}) {
  const forward = [
    Math.sin(heading) * Math.cos(pitch),
    Math.cos(heading) * Math.cos(pitch),
    Math.sin(pitch),
  ];
  const right = [Math.cos(heading), -Math.sin(heading), 0];
  const up = cross(right, forward);
  const f = WIDTH / 2 / Math.tan((FOV_DEGREES * Math.PI) / 360);
  let best = -Infinity;
  let inside = 0;
  for (let i = 0; i < scan; i += 1) {
    const b = (2 * Math.PI * i) / scan;
    const p = [radius * Math.sin(b), radius * Math.cos(b), -heightAboveSea];
    const d = dot(p, forward);
    if (d <= 0) {
      continue;
    }
    const x = WIDTH / 2 + (f * dot(p, right)) / d;
    const y = HEIGHT / 2 - (f * dot(p, up)) / d;
    if (x >= 0 && x <= WIDTH && y >= 0 && y <= HEIGHT) {
      inside += 1;
      best = Math.max(best, y);
    }
  }
  return inside === 0 ? null : best;
}

// Row of the ground point straight ahead along the heading (closed form).
function aheadRow({ heightAboveSea, pitch, radius }) {
  const f = WIDTH / 2 / Math.tan((FOV_DEGREES * Math.PI) / 360);
  const depression = Math.atan(heightAboveSea / radius);
  return HEIGHT / 2 - f * Math.tan(-pitch - depression);
}

// ---------------------------------------------------------------------------
// The fake scene around the real Camera and SceneTransforms.
// ---------------------------------------------------------------------------
function makeScene({
  pose = RIG,
  anchor = 0,
  active = true,
  radius = RADIUS_M,
  tipShaped = true,
  convention = C.ClipSpaceConvention.WEBGPU,
  withPrimitive = true,
} = {}) {
  const frameState = { mode: C.SceneMode.SCENE3D };
  if (tipShaped) {
    frameState.oceanFftActive = active;
    frameState.oceanFftCoreRadiusM = active ? radius : 0.0;
  }
  const scene = {
    drawingBufferWidth: WIDTH,
    drawingBufferHeight: HEIGHT,
    canvas: { clientWidth: WIDTH, clientHeight: HEIGHT },
    mapProjection: new C.GeographicProjection(),
    mode: C.SceneMode.SCENE3D,
    context: { clipSpaceConvention: convention },
    frameState,
    globe: withPrimitive
      ? { _water: { _ocean: { _primitive: { _anchorHeightM: anchor } } } }
      : {},
  };
  scene.camera = new C.Camera(scene);
  scene.camera.setView({
    destination: C.Cartesian3.fromDegrees(pose.lon, pose.lat, pose.height),
    orientation: {
      heading: pose.heading,
      pitch: pose.pitch,
      roll: pose.roll ?? 0,
    },
  });
  return scene;
}

async function readWith(mod, scene, args = {}) {
  const saved = globalThis.viewer;
  globalThis.viewer = { scene };
  try {
    return await mod.pageReadFftCore({ moduleUrl: BARREL_URL, ...args });
  } finally {
    if (saved === undefined) {
      delete globalThis.viewer;
    } else {
      globalThis.viewer = saved;
    }
  }
}

const read = (scene, args) => readWith(real, scene, args);

// ---------------------------------------------------------------------------
// The fixture agrees with the independent derivation before the reader is asked.
// ---------------------------------------------------------------------------
test("the real camera and projection agree with the closed form for the point ahead", () => {
  const scene = makeScene();
  const origin = C.Cartesian3.fromDegrees(RIG.lon, RIG.lat, 0);
  const enu = C.Transforms.eastNorthUpToFixedFrame(
    origin,
    C.Ellipsoid.WGS84,
    new C.Matrix4(),
  );
  const ahead = C.Matrix4.multiplyByPoint(
    enu,
    new C.Cartesian3(
      RADIUS_M * Math.sin(RIG.heading),
      RADIUS_M * Math.cos(RIG.heading),
      0,
    ),
    new C.Cartesian3(),
  );
  const px = C.SceneTransforms.worldToWindowCoordinates(scene, ahead);
  assert.ok(px, "the point ahead projects");
  const expected = aheadRow({
    heightAboveSea: RIG.height,
    pitch: RIG.pitch,
    radius: RADIUS_M,
  });
  assert.ok(
    Math.abs(px.y - expected) < 0.75,
    `engine ${px.y} vs closed form ${expected}`,
  );
  assert.ok(Math.abs(px.x - WIDTH / 2) < 0.75, `engine x ${px.x}`);
});

// ---------------------------------------------------------------------------
// The E-FFT-ifft pose.
// ---------------------------------------------------------------------------
for (const [name, convention] of [
  ["WebGPU", C.ClipSpaceConvention.WEBGPU],
  ["WebGL", C.ClipSpaceConvention.WEBGL],
]) {
  test(`E-FFT-ifft pose, R = 2100 m, ${name} clip space: the boundary row is inside the frame, below the horizon, and matches the independent row`, async () => {
    const out = await read(makeScene({ convention }));
    assert.equal(out.available, true, out.reason);
    assert.equal(out.coreRadiusM, RADIUS_M);
    assert.equal(out.oceanFftActive, true);
    assert.equal(out.seaHeightM, 0);
    assert.equal(out.horizonLimited, false);
    assert.equal(out.method, "SceneTransforms.worldToWindowCoordinates");
    assert.ok(out.projected > 0 && out.projected <= FFT_CORE_DEFAULT_SAMPLES);

    const horizonRow =
      HEIGHT / 2 -
      (WIDTH / 2 / Math.tan((FOV_DEGREES * Math.PI) / 360)) *
        Math.tan(-RIG.pitch);
    assert.ok(
      out.boundaryRow > 0 && out.boundaryRow < HEIGHT,
      `${out.boundaryRow}`,
    );
    assert.ok(
      out.boundaryRow > horizonRow,
      `row ${out.boundaryRow} must be below the horizon row ${horizonRow}`,
    );

    const expected = expectedBoundaryRow({
      heightAboveSea: RIG.height,
      heading: RIG.heading,
      pitch: RIG.pitch,
      radius: RADIUS_M,
    });
    assert.ok(
      Math.abs(out.boundaryRow - expected) < 1,
      `reader ${out.boundaryRow} vs independent ${expected}`,
    );
    // The lowest edge row sits at the canvas side, lower than the point ahead.
    const ahead = aheadRow({
      heightAboveSea: RIG.height,
      pitch: RIG.pitch,
      radius: RADIUS_M,
    });
    assert.ok(
      out.boundaryRow > ahead + 1,
      `${out.boundaryRow} vs ahead ${ahead}`,
    );
  });
}

test("the row does not depend on the sample count (the canvas crossing is refined)", async () => {
  const coarse = await read(makeScene());
  const fine = await read(makeScene(), { samples: 720 });
  const few = await read(makeScene(), { samples: 8 });
  assert.equal(fine.available, true);
  assert.ok(Math.abs(coarse.boundaryRow - fine.boundaryRow) < 0.1);
  assert.ok(Math.abs(few.boundaryRow - fine.boundaryRow) < 0.1);
  assert.ok(CORE_ROW_MARGIN_PX > 0);
});

test("a rolled camera: the row is the largest y over the canvas, not the first point", async () => {
  const pose = { ...RIG, roll: ROLL };
  const out = await read(makeScene({ pose }));
  assert.equal(out.available, true, out.reason);
  // Fine scan with the engine's own projection (selection pin, not geometry).
  const scene = makeScene({ pose });
  const origin = C.Cartesian3.fromDegrees(pose.lon, pose.lat, 0);
  const enu = C.Transforms.eastNorthUpToFixedFrame(
    origin,
    C.Ellipsoid.WGS84,
    new C.Matrix4(),
  );
  let best = -Infinity;
  for (let i = 0; i < 4096; i += 1) {
    const b = (2 * Math.PI * i) / 4096;
    const p = C.Matrix4.multiplyByPoint(
      enu,
      new C.Cartesian3(RADIUS_M * Math.sin(b), RADIUS_M * Math.cos(b), 0),
      new C.Cartesian3(),
    );
    const px = C.SceneTransforms.worldToWindowCoordinates(scene, p);
    if (px && px.x >= 0 && px.x <= WIDTH && px.y >= 0 && px.y <= HEIGHT) {
      best = Math.max(best, px.y);
    }
  }
  assert.ok(
    Math.abs(out.boundaryRow - best) < 0.5,
    `reader ${out.boundaryRow} vs scan ${best}`,
  );
});

// ---------------------------------------------------------------------------
// Horizon-limited: the core edge is beyond what the view reaches.
// ---------------------------------------------------------------------------
test("a nadir camera at 300 m cannot see the 2100 m edge: boundaryRow -1, horizon limited", async () => {
  const pose = { ...RIG, height: 300, heading: 0, pitch: -Math.PI / 2 };
  assert.equal(
    expectedBoundaryRow({
      heightAboveSea: 300,
      heading: 0,
      pitch: -Math.PI / 2 + 1e-9,
      radius: RADIUS_M,
    }),
    null,
    "the independent derivation sees no edge point on the canvas either",
  );
  const out = await read(makeScene({ pose }));
  assert.equal(out.available, true, out.reason);
  assert.equal(out.boundaryRow, -1);
  assert.equal(out.horizonLimited, true);
});

test("a camera at 5000 m looking near the horizon has the whole frame beyond the 2100 m edge: the row is the frame bottom, not horizon limited", async () => {
  const pose = { ...RIG, height: 5000 };
  assert.equal(
    expectedBoundaryRow({
      heightAboveSea: 5000,
      heading: RIG.heading,
      pitch: RIG.pitch,
      radius: RADIUS_M,
    }),
    null,
    "the independent derivation sees no edge point on the canvas",
  );
  const out = await read(makeScene({ pose }));
  assert.equal(out.available, true, out.reason);
  assert.equal(out.boundaryRow, HEIGHT);
  assert.equal(out.horizonLimited, false);
});

// ---------------------------------------------------------------------------
// Unavailable answers.
// ---------------------------------------------------------------------------
test("a MAIN-shaped frame state (no oceanFftCoreRadiusM) reads unavailable with the tip-only reason", async () => {
  const out = await read(makeScene({ tipShaped: false }));
  assert.equal(out.available, false);
  assert.equal(
    out.reason,
    "tip-only: frameState.oceanFftCoreRadiusM absent on this tree",
  );
  assert.equal(out.boundaryRow, null);
});

test("an inactive FFT ocean (radius 0) reads unavailable with the not-active reason", async () => {
  const out = await read(makeScene({ active: false }));
  assert.equal(out.available, false);
  assert.equal(out.reason, "the FFT ocean was not active on the last frame");
  assert.equal(out.coreRadiusM, 0);
  assert.equal(out.oceanFftActive, false);
  assert.equal(out.boundaryRow, null);
});

test("a stale core radius beside a reset ocean flag reads unavailable with the not-active reason; mutant: the flag clause made unreachable judges the stale disc", async () => {
  // Scene.js:3817 clears only oceanFftActive at the start of a frame; the
  // radius is cleared by Globe.beginFrame (Globe.js:1574-1575) and by the
  // primitive's own update (OceanSurfacePrimitive.js:557-558). A frame with
  // no globe that the primitive did not update keeps the last radius.
  const scene = makeScene({ active: true });
  scene.frameState.oceanFftActive = false;
  const out = await read(scene);
  assert.equal(out.available, false);
  assert.equal(out.reason, "the FFT ocean was not active on the last frame");
  assert.equal(out.coreRadiusM, RADIUS_M);
  assert.equal(out.oceanFftActive, false);
  assert.equal(out.boundaryRow, null);
  const mutated = await importMutated(MODULE_FILE, [
    [
      "if (!active || !Number.isFinite(radius) || radius <= 0) {",
      "if (false || !Number.isFinite(radius) || radius <= 0) {",
    ],
  ]);
  const inert = await readWith(mutated, scene);
  assert.equal(inert.available, true, "the mutant reads a stale disc");
  assert.equal(typeof inert.boundaryRow, "number");
});

test("a page with no viewer, and a Cesium module that does not load, read unavailable and never throw", async () => {
  const saved = globalThis.viewer;
  delete globalThis.viewer;
  try {
    const none = await pageReadFftCore({ moduleUrl: BARREL_URL });
    assert.equal(none.available, false);
    assert.match(none.reason, /no viewer\.scene/);
  } finally {
    if (saved !== undefined) {
      globalThis.viewer = saved;
    }
  }
  const broken = await read(makeScene(), {
    moduleUrl: pathToFileURL(path.join(here, "fixtures", "no-such-barrel.mjs"))
      .href,
  });
  assert.equal(broken.available, false);
  assert.match(broken.reason, /did not load/);
});

// ---------------------------------------------------------------------------
// The sea height is used (negative control).
// ---------------------------------------------------------------------------
test("a geoid sea at -100 m moves the row by whole rows against an ellipsoid read, and matches the 135 m derivation", async () => {
  const geoid = await read(makeScene({ anchor: -100 }));
  const ellipsoid = await read(makeScene({ anchor: 0 }));
  assert.equal(geoid.available, true, geoid.reason);
  assert.equal(geoid.seaHeightM, -100);
  const expectedGeoid = expectedBoundaryRow({
    heightAboveSea: RIG.height + 100,
    heading: RIG.heading,
    pitch: RIG.pitch,
    radius: RADIUS_M,
  });
  const ignoring = expectedBoundaryRow({
    heightAboveSea: RIG.height,
    heading: RIG.heading,
    pitch: RIG.pitch,
    radius: RADIUS_M,
  });
  assert.ok(Math.abs(geoid.boundaryRow - expectedGeoid) < 1);
  assert.ok(
    Math.abs(expectedGeoid - ignoring) > 10,
    `the control must separate the two reads: ${expectedGeoid} vs ${ignoring}`,
  );
  assert.ok(Math.abs(geoid.boundaryRow - ellipsoid.boundaryRow) > 10);
});

test("a non-finite anchor height reads as the ellipsoid", async () => {
  const out = await read(makeScene({ anchor: Number.NaN }));
  assert.equal(out.seaHeightM, 0);
  const none = await read(makeScene({ withPrimitive: false }));
  assert.equal(none.seaHeightM, 0);
  assert.equal(none.available, true);
});

// ---------------------------------------------------------------------------
// Node side.
// ---------------------------------------------------------------------------
test("readFftCore hands the page function the module URL and sample count, and survives a failing page", async () => {
  const calls = [];
  const page = {
    evaluate: async (fn, arg) => {
      calls.push({ fn, arg });
      return { available: true, boundaryRow: 123 };
    },
  };
  const out = await readFftCore(page);
  assert.equal(out.boundaryRow, 123);
  assert.equal(calls[0].fn, pageReadFftCore);
  assert.deepEqual(calls[0].arg, {
    moduleUrl: FFT_CORE_MODULE_URL,
    samples: FFT_CORE_DEFAULT_SAMPLES,
  });
  await readFftCore(page, { moduleUrl: "/x.js", samples: 128 });
  assert.deepEqual(calls[1].arg, { moduleUrl: "/x.js", samples: 128 });

  const failing = {
    evaluate: async () => {
      throw new Error("page crashed");
    },
  };
  const failed = await readFftCore(failing);
  assert.equal(failed.available, false);
  assert.match(failed.reason, /page crashed/);
  assert.equal(CORE_ROW_MARGIN_PX, 8);
});

// ---------------------------------------------------------------------------
// Inertness mutants.
// ---------------------------------------------------------------------------
test("mutant: the sea height ignored moves the geoid case to the ellipsoid row", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    [
      "const seaHeightM = Number.isFinite(anchor) ? anchor : 0;",
      "const seaHeightM = false && Number.isFinite(anchor) ? anchor : 0;",
    ],
  ]);
  const geoid = await readWith(mutated, makeScene({ anchor: -100 }));
  const expectedGeoid = expectedBoundaryRow({
    heightAboveSea: RIG.height + 100,
    heading: RIG.heading,
    pitch: RIG.pitch,
    radius: RADIUS_M,
  });
  assert.equal(geoid.seaHeightM, 0);
  assert.ok(
    Math.abs(geoid.boundaryRow - expectedGeoid) > 10,
    "the geoid case must go red when the sea height is ignored",
  );
});

test("mutant: the largest-y selection replaced by the smallest y moves the pose's row up", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    ["let boundaryRow = -Infinity;", "let boundaryRow = Infinity;"],
    ["if (pt.y > boundaryRow) {", "if (pt.y < boundaryRow) {"],
  ]);
  const out = await readWith(mutated, makeScene());
  const expected = expectedBoundaryRow({
    heightAboveSea: RIG.height,
    heading: RIG.heading,
    pitch: RIG.pitch,
    radius: RADIUS_M,
  });
  assert.ok(
    Math.abs(out.boundaryRow - expected) > 1.5,
    `mutant ${out.boundaryRow} vs ${expected} must be red`,
  );
});

test("mutant: the largest-y selection replaced by the first visible point moves a rolled pose", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    ["if (pt.y > boundaryRow) {", "if (visibleCount === 1) {"],
  ]);
  const pose = { ...RIG, roll: ROLL };
  const realRolled = await read(makeScene({ pose }));
  const mutantRolled = await readWith(mutated, makeScene({ pose }));
  assert.ok(
    Math.abs(realRolled.boundaryRow - mutantRolled.boundaryRow) > 1.5,
    `real ${realRolled.boundaryRow} vs first-point ${mutantRolled.boundaryRow}`,
  );
});

test("mutant: the frame-beyond-the-core branch made unreachable reads the 5000 m camera as horizon limited", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    [
      "visibleCount === 0 && belowFrame > 0 && aboveFrame === 0;",
      "false && visibleCount === 0 && belowFrame > 0 && aboveFrame === 0;",
    ],
  ]);
  const out = await readWith(
    mutated,
    makeScene({ pose: { ...RIG, height: 5000 } }),
  );
  assert.equal(out.boundaryRow, -1, "the beyond-core case must go red");
  assert.equal(out.horizonLimited, true);
});

test("mutant: the canvas-width filter removed moves the pose's row down", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    [
      "pt !== null && pt.x >= 0 && pt.x <= width && pt.y >= 0 && pt.y <= height;",
      "pt !== null && pt.y >= 0 && pt.y <= height;",
    ],
  ]);
  const realOut = await read(makeScene());
  const out = await readWith(mutated, makeScene());
  assert.ok(
    out.boundaryRow - realOut.boundaryRow > 2,
    `mutant ${out.boundaryRow} vs real ${realOut.boundaryRow}`,
  );
});

// ---------------------------------------------------------------------------
// The radius is the engine's own (the real primitive publishes it).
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

/**
 * The frame state the real OceanSurfacePrimitive.update leaves after one frame
 * (Scene/OceanSurfacePrimitive.js:557-558, :717-728) with a feature renderer
 * that lists an ocean command or none, behind a scene with no camera: the
 * reader stops after it has read the radius and the flag.
 */
function sceneAfterRealUpdate({ rendererPushes, patchExtent }) {
  const primitive = new OceanSurfacePrimitive({
    verticalDatum: VerticalDatum.ELLIPSOID,
    tideEnabled: false,
    patchExtent,
  });
  const frameState = {
    camera: { positionWC: C.Cartesian3.fromDegrees(-140, 20, 80) },
    commandList: [],
    oceanFftActive: false,
    oceanFftCoreRadiusM: 0,
    context: {
      isWebGPU: true,
      uniformState: undefined,
      getFeatureRenderer: () => ({
        update(_primitive, fs) {
          if (rendererPushes) {
            fs.commandList.push({ _isOceanSurface: true });
          }
        },
      }),
    },
  };
  primitive.update(frameState);
  return {
    frameState,
    globe: { _water: { _ocean: { _primitive: primitive } } },
  };
}

test("the core radius the reader takes is the real primitive's: 0.7 of the patch extent while a command is listed, 0 and inactive otherwise", async () => {
  // Independent arithmetic: 0.7 * 3000 = 2100 m, 0.7 * 4000 = 2800 m.
  for (const [patchExtent, radius] of [
    [3000, 2100],
    [4000, 2800],
  ]) {
    const out = await read(
      sceneAfterRealUpdate({ rendererPushes: true, patchExtent }),
    );
    assert.equal(out.coreRadiusM, radius, `patch extent ${patchExtent}`);
    assert.equal(out.oceanFftActive, true);
    assert.equal(out.seaHeightM, 0);
    // The scene has no camera: the reader got past the radius and the flag.
    assert.equal(out.reason, "the scene has no camera position");
  }
  const idle = await read(
    sceneAfterRealUpdate({ rendererPushes: false, patchExtent: 3000 }),
  );
  assert.equal(idle.coreRadiusM, 0);
  assert.equal(idle.oceanFftActive, false);
  assert.equal(idle.reason, "the FFT ocean was not active on the last frame");
});

test("mutant: a core radius fixed at the default 2100 m reads the wrong disc for a 4000 m patch extent", async () => {
  const mutated = await importMutated(MODULE_FILE, [
    ["const radius = frameState?.oceanFftCoreRadiusM;", "const radius = 2100;"],
  ]);
  const scene = sceneAfterRealUpdate({
    rendererPushes: true,
    patchExtent: 4000,
  });
  const realOut = await read(scene);
  const out = await readWith(mutated, scene);
  assert.equal(realOut.coreRadiusM, 2800);
  assert.equal(out.coreRadiusM, 2100);
  assert.notEqual(out.coreRadiusM, realOut.coreRadiusM);
});
