// frustum-split-reader.spec.mjs - the frustum split reader: its pure parts against exact arithmetic, its page side
// against the engine's real camera and a fake scene, and the step that calls it. Pure Node: no browser, no GPU, no
// network.
//
// @purpose Asserts lib/frustum-split-reader.mjs and its call from lib/landing-water-proof-steps.mjs: the projection decode returns the near and far of a [0, 1] and of a [-1, 1] projection built here (packed with an eye rotation, as the ocean's camera block is); the first-row-nearer search finds the first row below each split on a depth column and null when the plane never reaches it; the packed-depth decode inverts the hyperbolic depth of a frustum; the sampled rows follow the crossings; the page side over the engine's real Camera reproduces the two crossing rows the diagnostician's tables record (the 100 m split at row 139 on the sea and, in a re-aimed form, the ground) against a pinhole derivation that uses no reader code, decodes the ocean slices, samples the packed depth at the rows the crossings name with the flip of the readback's origin, runs self-contained in a fresh context, and never throws on a page without a viewer, a camera, an ocean, a PickDepth or a canvas size; the steps file reads the record only when the cell asks for it; with inertness mutants for the decode, the search and the steps call.
// @status ACTIVE
//
// Signed: Eastbight (water-kit round 3).
//
// WHAT IS REAL AND WHAT IS FAKE. Real: the engine's Camera (its own PerspectiveFrustum and getPickRay), Cartesian2/3,
// Ray, Plane, IntersectionTests, Ellipsoid and Pass, re-exported through a barrel written under this spec's lane temp
// root. Fake: the scene around the camera (canvas, frame state, the command lists, the ocean primitive's cache and the
// PickDepth readback), which copies the shapes the reader's header names.
//
// THE INDEPENDENT EXPECTATION uses no reader code: the camera looks along heading 0 at pitch p from a height d above
// a plane; the centre ray of row y has the camera-frame direction forward + k up with k = (H / 2 - (y + 0.5)) / f,
// f = (W / 2) / tan(fov / 2); its vertical component is sin p + k cos p, so it meets the plane at eye depth
// d / -(sin p + k cos p). The first row whose eye depth is below a split S is the smallest integer y with
// y + 0.5 > H / 2 - f k_S, k_S = (-d / S - sin p) / cos p. Every row and split of the cases below sits at least 0.3 of
// a row from a tie, which the spec asserts.
//
// THE PACKED-DEPTH CODE. A hyperbolic [0, 1] depth of a frustum [n, f] is z = f (d - n) / (d (f - n)); the case writes
// that forward form here and checks the reader's decode against it (and against 1 - n / d, the form it takes for
// f >> n).
//
// MUTANTS (each makes one clause unreachable and shows the key case change):
//   - the decode's A + 1 and A - 1 swapped -> the projection cases read the wrong far (F1);
//   - the search's `d < split` made `d <= 0` -> the search finds nothing (F2);
//   - the steps file's `cell.frustumSplits === true` made unreachable -> the record is never read (F5).
//
// WHAT THIS CANNOT PROVE. That the browser's scene carries the fields the fake supplies (the browser job reads them),
// and that PickDepth's readback origin is the one the fake copies (Scene/PickDepth.js:278; the diagnostician's
// browser reading agrees: rows 138 to 267 decode to the water's eye depth).
//
// Runner home: test-visual-regression-node.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const READER_FILE = path.join(here, "lib", "frustum-split-reader.mjs");
const STEPS_FILE = path.join(here, "lib", "landing-water-proof-steps.mjs");
const FFT_BARREL_FILE = path.join(
  here,
  "fixtures",
  "fft-core-engine-barrel.mjs",
);
const ENGINE_DIR = path.join(here, "..", "..", "packages", "engine", "Source");

enableEngineTsResolution();

const lane = mkLaneTmp("frustum-split-reader-");
after(() => removeLaneTmp(lane));
const BARREL_FILE = path.join(lane, "barrel.mjs");
const CORE_DIR = path.join(here, "..", "..", "packages", "core", "Source");
const engineUrl = (relative) => {
  const eng = path.join(ENGINE_DIR, relative);
  return pathToFileURL(
    !fs.existsSync(eng) && relative.startsWith("Core/")
      ? path.join(CORE_DIR, relative.slice("Core/".length))
      : eng,
  ).href;
};
fs.writeFileSync(
  BARREL_FILE,
  [
    `export * from ${JSON.stringify(pathToFileURL(FFT_BARREL_FILE).href)};`,
    ...[
      ["Cartesian2", "Core/Cartesian2.js"],
      ["Ray", "Core/Ray.js"],
      ["Plane", "Core/Plane.js"],
      ["IntersectionTests", "Core/IntersectionTests.js"],
      ["Pass", "Renderer/Pass.js"],
    ].map(
      ([name, file]) =>
        `export { default as ${name} } from ${JSON.stringify(engineUrl(file))};`,
    ),
    "",
  ].join("\n"),
);
const BARREL_URL = pathToFileURL(BARREL_FILE).href;

const C = await import(BARREL_URL);
const reader = await import(pathToFileURL(READER_FILE).href);
const {
  decodePackedDepth,
  decodeProjectionNearFar,
  firstRowNearer,
  pageReadFrustumSplits,
  readFrustumSplits,
  sampleRows,
} = reader;
const steps = await import(pathToFileURL(STEPS_FILE).href);

const WIDTH = 1280;
const HEIGHT = 720;
const FOV_DEGREES = 60;
const F_PX = WIDTH / 2 / Math.tan((FOV_DEGREES * Math.PI) / 360);
const PITCH = -0.6;
const POSE = { lon: -140, lat: 20, height: 40, heading: 0, pitch: PITCH };

const close = (actual, expected, relative, what) => {
  const slack = Math.abs(expected) * relative;
  assert.ok(
    Math.abs(actual - expected) <= slack,
    `${what}: ${actual} vs ${expected} (relative ${relative})`,
  );
};

// ---------------------------------------------------------------------------
// Independent arithmetic (no reader code).
// ---------------------------------------------------------------------------
// The eye depth where the centre ray of `row` meets a plane `d` metres below the camera.
const planeDepthAtRow = (row, d) => {
  const k = (HEIGHT / 2 - (row + 0.5)) / F_PX;
  return d / -(Math.sin(PITCH) + k * Math.cos(PITCH));
};
// The first row whose eye depth is below `split`, solved in closed form and checked for ties.
function expectedFirstRow(d, split) {
  const k = (-d / split - Math.sin(PITCH)) / Math.cos(PITCH);
  const yStar = HEIGHT / 2 - F_PX * k;
  const edge = yStar - 0.5;
  assert.ok(
    Math.abs(edge - Math.round(edge)) > 0.3,
    `a tie: the split ${split} on a plane ${d} m down lies ${edge} (within 0.3 of a row edge)`,
  );
  return Math.floor(edge) + 1;
}

// A 4 x 4 column-major product, rows and columns as nested arrays of numbers.
const matmul = (a, b) => {
  const out = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      for (let k = 0; k < 4; k += 1) {
        out[r][c] += a[r][k] * b[k][c];
      }
    }
  }
  return out;
};
const flattenColumnMajor = (m, Type = Float64Array) => {
  const out = new Type(16);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      out[c * 4 + r] = m[r][c];
    }
  }
  return out;
};
// An eye rotation with no translation, from two turns.
const rotation = (a, b) => {
  const rz = [
    [Math.cos(a), -Math.sin(a), 0, 0],
    [Math.sin(a), Math.cos(a), 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const rx = [
    [1, 0, 0, 0],
    [0, Math.cos(b), -Math.sin(b), 0],
    [0, Math.sin(b), Math.cos(b), 0],
    [0, 0, 0, 1],
  ];
  return matmul(rz, rx);
};
// The standard perspective projections; `zeroToOne` picks the clip-z range.
const perspective = (n, f, zeroToOne) => {
  const A = zeroToOne ? -f / (f - n) : -(f + n) / (f - n);
  const B = zeroToOne ? -(f * n) / (f - n) : -(2 * f * n) / (f - n);
  return [
    [1.7, 0, 0, 0],
    [0, 0.9, 0, 0],
    [0, 0, A, B],
    [0, 0, -1, 0],
  ];
};
// The hyperbolic [0, 1] depth of an eye depth d under [n, f].
const encodeDepth = (d, n, f) => (f * (d - n)) / (d * (f - n));

// ---------------------------------------------------------------------------
// F1 - the projection decode.
// ---------------------------------------------------------------------------
test("F1: the projection decode returns the near and far of a [0, 1] and of a [-1, 1] projection packed with an eye rotation", () => {
  const R = rotation(0.3, 1.1);
  for (const [n, f] of [
    [0.1, 100],
    [99.99, 99999],
    [1e5, 1e8],
    [1, 1000],
  ]) {
    const zeroToOne = decodeProjectionNearFar(
      flattenColumnMajor(matmul(perspective(n, f, true), R)),
    );
    close(zeroToOne.zeroToOne.near, n, 1e-9, `[0, 1] near of [${n}, ${f}]`);
    close(zeroToOne.zeroToOne.far, f, 1e-9, `[0, 1] far of [${n}, ${f}]`);
    const minusOne = decodeProjectionNearFar(
      flattenColumnMajor(matmul(perspective(n, f, false), R)),
    );
    close(minusOne.minusOneToOne.near, n, 1e-9, `[-1, 1] near of [${n}, ${f}]`);
    close(minusOne.minusOneToOne.far, f, 1e-9, `[-1, 1] far of [${n}, ${f}]`);
    // The other reading of the same block is not the frustum (the two ranges differ
    // in A and B, so reading a [0, 1] block as [-1, 1] halves the near).
    close(zeroToOne.minusOneToOne.near, n / 2, 1e-3, "the wrong convention");
  }
});

test("F1: a float32 block of the real ocean's shape (44 floats, the log-depth bounds after the 16) decodes within float32 precision, and a short or non-finite block reads null", () => {
  const block = new Float32Array(44);
  block.set(
    flattenColumnMajor(
      matmul(perspective(0.1, 100, true), rotation(-0.4, 0.8)),
      Float32Array,
    ),
  );
  block[18] = 0.1;
  block[19] = 100;
  const decoded = decodeProjectionNearFar(block);
  close(decoded.zeroToOne.near, 0.1, 1e-5, "near");
  close(decoded.zeroToOne.far, 100, 1e-3, "far");
  assert.deepEqual(decoded.logDepthNearFar, [
    Math.fround(0.1),
    Math.fround(100),
  ]);
  assert.equal(decodeProjectionNearFar(new Float32Array(15)), null);
  assert.equal(decodeProjectionNearFar(null), null);
  const nan = new Float64Array(16);
  nan[14] = Number.NaN;
  assert.equal(decodeProjectionNearFar(nan), null);
});

test("F1 MUTANT: with the decode's A + 1 and A - 1 swapped the projection cases read the wrong far", async () => {
  const mutant = await importMutated(READER_FILE, [
    [
      "zeroToOne: { near: B / A, far: B / (A + 1) },",
      "zeroToOne: { near: B / A, far: B / (A - 1) },",
    ],
    [
      "minusOneToOne: { near: B / (A - 1), far: B / (A + 1) },",
      "minusOneToOne: { near: B / (A + 1), far: B / (A - 1) },",
    ],
  ]);
  const block = flattenColumnMajor(
    matmul(perspective(0.1, 100, true), rotation(0.3, 1.1)),
  );
  const wrong = mutant.decodeProjectionNearFar(block);
  assert.ok(
    Math.abs(wrong.zeroToOne.far - 100) > 1,
    `the swapped decode still read ${wrong.zeroToOne.far}`,
  );
  const right = decodeProjectionNearFar(block);
  close(right.zeroToOne.far, 100, 1e-9, "unmutated far");
});

// ---------------------------------------------------------------------------
// F2 - the first row nearer than a split.
// ---------------------------------------------------------------------------
test("F2: the first row below each interior split on a depth column, null when the plane never reaches it", () => {
  // Sky (no hit) on rows 0-99, then a plane falling linearly from 200 m at
  // row 100 to 40 m at row 719.
  const slope = (200 - 40) / (719 - 100);
  const depths = Array.from({ length: HEIGHT }, (_, y) =>
    y < 100 ? null : 200 - slope * (y - 100),
  );
  // d(y) < S  <=>  y > 100 + (200 - S) / slope.
  const expectedFor = (split) => {
    const edge = 100 + (200 - split) / slope;
    assert.ok(Math.abs(edge - Math.round(edge)) > 0.1, `tie at ${edge}`);
    return Math.floor(edge) + 1;
  };
  assert.equal(firstRowNearer(depths, 150), expectedFor(150));
  assert.equal(firstRowNearer(depths, 100), expectedFor(100));
  assert.equal(firstRowNearer(depths, 60), expectedFor(60));
  // Every depth is below a far split: the first row that has a hit.
  assert.equal(firstRowNearer(depths, 1e5), 100);
  // The plane never gets as near as 30 m, and never as far below 200 m.
  assert.equal(firstRowNearer(depths, 30), null);
  assert.equal(firstRowNearer(depths, 200), 101);
});

test("F2: a depth equal to the split is not below it, a depth behind the camera never counts, and an empty column reads null", () => {
  assert.equal(firstRowNearer([null, 120, 100, 99], 100), 3);
  assert.equal(firstRowNearer([-5, 120, 90], 100), 2);
  assert.equal(firstRowNearer([null, null, null], 100), null);
  assert.equal(firstRowNearer([], 100), null);
  assert.equal(firstRowNearer([0, undefined, 50], 100), 2);
});

test("F2 MUTANT: with the search's `d < split` made `d <= 0` the search finds nothing", async () => {
  const mutant = await importMutated(READER_FILE, [
    [
      "if (d !== null && d !== undefined && d > 0 && d < split) {",
      "if (d !== null && d !== undefined && d > 0 && d <= 0) {",
    ],
  ]);
  const depths = [null, 200, 150, 99, 60];
  assert.equal(firstRowNearer(depths, 100), 3);
  assert.equal(mutant.firstRowNearer(depths, 100), null);
});

// ---------------------------------------------------------------------------
// F3 - the packed depth, and the rows it is read at.
// ---------------------------------------------------------------------------
test("F3: the packed-depth decode inverts the hyperbolic depth of a frustum, on every range the diagnostician's tables list", () => {
  for (const [n, f] of [
    [0.1, 100],
    [100, 1e5],
    [0.1, 1e10],
  ]) {
    for (const share of [0.0001, 0.3, 0.77, 0.999]) {
      const d = n + (Math.min(f, 1000 * n + 10) - n) * share;
      const z = encodeDepth(d, n, f);
      if (z > 0 && z < 1) {
        close(decodePackedDepth(z, n, f), d, 1e-6, `[${n}, ${f}] at ${d}`);
      }
    }
  }
  // For f >> n the packing is 1 - n / d (the form the plan names).
  const n = 0.1;
  const f = 1e10;
  for (const d of [1, 40, 80.6, 120.8]) {
    close(decodePackedDepth(1 - n / d, n, f), d, 1e-6, `1 - n / d at ${d}`);
  }
});

test("F3: a value of 0 (nothing written), 1 (the far plane), NaN or a frustum that is not a range decodes to null", () => {
  assert.equal(decodePackedDepth(0, 0.1, 100), null);
  assert.equal(decodePackedDepth(1, 0.1, 100), null);
  assert.equal(decodePackedDepth(Number.NaN, 0.1, 100), null);
  assert.equal(decodePackedDepth(0.5, 100, 100), null);
  assert.equal(decodePackedDepth(0.5, 100, 10), null);
  assert.equal(decodePackedDepth(0.5, undefined, 100), null);
});

test("F3: the rows the packed depth is read at are each crossing row, the row above it and every 40th row, inside the frame, sorted and unique", () => {
  const rows = sampleRows([139, 407, null, 0, 139], 720, 40);
  const expected = new Set([138, 139, 406, 407, 0]);
  for (let r = 0; r < 720; r += 40) {
    expected.add(r);
  }
  assert.deepEqual(
    rows,
    [...expected].sort((a, b) => a - b),
  );
  // A crossing on row 0 has no row above it; one past the frame is dropped.
  assert.ok(!rows.includes(-1));
  assert.deepEqual(sampleRows([0, 800], 720, 0), [0]);
  assert.deepEqual(sampleRows([], 0, 40), []);
  assert.deepEqual(sampleRows(undefined, 100, 40), [0, 40, 80]);
});

// ---------------------------------------------------------------------------
// The fake scene around the real camera.
// ---------------------------------------------------------------------------
const PASS = C.Pass;
const frustumList = () => [
  {
    near: 0.1,
    far: 100,
    indices: { [PASS.GLOBE]: 17, [PASS.OPAQUE]: 1 },
    commands: { [PASS.OPAQUE]: [{ _isOceanSurface: true }] },
  },
  {
    near: 100,
    far: 1e5,
    indices: { [PASS.GLOBE]: 21, [PASS.OPAQUE]: 2 },
    commands: { [PASS.OPAQUE]: [{}, { _isOceanSurface: true }] },
  },
  {
    near: 1e5,
    far: 1e8,
    indices: { [PASS.GLOBE]: 0, [PASS.OPAQUE]: 1 },
    commands: { [PASS.OPAQUE]: [{ _isOceanSurface: true }] },
  },
  {
    near: 1e8,
    far: 1e10,
    indices: { [PASS.GLOBE]: 0, [PASS.OPAQUE]: 1 },
    commands: { [PASS.OPAQUE]: [{ _isOceanSurface: true }] },
  },
];
const SPLITS = [0.1, 100, 1e5, 1e8, 1e10];
const GROUND_M = -21;

// A packed ocean camera block for a [near, far] range under an eye rotation.
const oceanBlock = (n, f, a, b) => {
  const block = new Float32Array(44);
  block.set(
    flattenColumnMajor(
      matmul(perspective(n, f, true), rotation(a, b)),
      Float32Array,
    ),
  );
  return block;
};

function makeScene({
  pose = POSE,
  sea = 0,
  ground = GROUND_M,
  withOcean = true,
  withPickDepth = true,
  withFrusta = true,
  splits = SPLITS,
  canvas = { clientWidth: WIDTH, clientHeight: HEIGHT },
  readDepth = null,
  camera = true,
} = {}) {
  const frameState = {
    mode: C.SceneMode.SCENE3D,
    frustumSplits: splits,
    useLogDepth: false,
  };
  const scene = {
    drawingBufferWidth: WIDTH,
    drawingBufferHeight: HEIGHT,
    canvas,
    mapProjection: new C.GeographicProjection(),
    mode: C.SceneMode.SCENE3D,
    context: { clipSpaceConvention: C.ClipSpaceConvention.WEBGPU },
    frameState,
    logarithmicDepthBuffer: false,
    farToNearRatio: 1000,
    globe: {
      getHeight: () => ground,
    },
  };
  if (withOcean) {
    scene.globe._water = {
      _ocean: {
        _primitive: {
          _anchorHeightM: sea,
          _webgpuCache: {
            cameraUniformData: oceanBlock(1e8, 1e10, 0.2, 0.5),
            oceanUniformData: Object.assign(new Float32Array(76), {
              51: 1e8,
              55: 1e10,
              60: 1,
              61: 0.5,
            }),
            sliceSlots: new Map([
              [
                3,
                {
                  cameraData: oceanBlock(0.1, 100, -0.3, 0.9),
                  oceanData: Object.assign(new Float32Array(76), {
                    51: 0.1,
                    55: 100,
                    60: 1,
                    61: 0.25,
                  }),
                },
              ],
            ]),
          },
        },
      },
    };
  }
  if (withFrusta) {
    scene._view = { frustumCommandsList: frustumList() };
  }
  if (withPickDepth) {
    // The nearest frustum's packed depth of the sea: 0 where the sea is not in
    // [0.1, 100] (nothing written), the hyperbolic depth where it is. The
    // readback's origin is the bottom-left, so window y = HEIGHT - 1 - row.
    const seaDown = pose.height - sea;
    const defaultRead = (_ctx, _x, y) => {
      const depth = planeDepthAtRow(HEIGHT - 1 - y, seaDown);
      return depth > 0.1 && depth < 100 ? encodeDepth(depth, 0.1, 100) : 0;
    };
    scene._picking = {
      getPickDepth: () => ({
        readDepthAsync: async (ctx, x, y) =>
          (readDepth ?? defaultRead)(ctx, x, y),
        _asyncDepthTexture: { format: "r32float" },
      }),
    };
  }
  if (camera) {
    scene.camera = new C.Camera(scene);
    scene.camera.setView({
      destination: C.Cartesian3.fromDegrees(pose.lon, pose.lat, pose.height),
      orientation: {
        heading: pose.heading,
        pitch: pose.pitch,
        roll: 0,
      },
    });
  }
  return scene;
}

async function readWith(scene, args = {}) {
  const saved = globalThis.viewer;
  globalThis.viewer = scene === null ? undefined : { scene };
  try {
    return await pageReadFrustumSplits({ moduleUrl: BARREL_URL, ...args });
  } finally {
    if (saved === undefined) {
      delete globalThis.viewer;
    } else {
      globalThis.viewer = saved;
    }
  }
}

// ---------------------------------------------------------------------------
// The page side over the real camera.
// ---------------------------------------------------------------------------
test("the fake camera agrees with the pinhole derivation before the reader is asked: the sea plane's top, middle and bottom rows at 40 m are the diagnostician's figures", () => {
  // The tables of the second sitting: depth top 134.69, mid 70.79, bottom 48.06.
  close(planeDepthAtRow(0, 40), 134.69, 1e-3, "top");
  close(planeDepthAtRow(HEIGHT / 2, 40), 70.79, 1e-3, "mid");
  close(planeDepthAtRow(HEIGHT - 1, 40), 48.06, 1e-3, "bottom");
});

test("F2 on the page: the 100 m split cuts the sea 40 m below the camera at the row the closed form gives (139), and the ground 61 m down at its own", async () => {
  const r = await readWith(makeScene());
  assert.equal(r.available, true, r.reason);
  assert.deepEqual(r.splits, SPLITS);
  assert.equal(r.seaHeight, 0);
  assert.equal(r.groundHeight, GROUND_M);
  close(r.cameraHeight, 40, 1e-6, "camera height");
  const sea = r.seaPlane.crossings;
  assert.deepEqual(
    sea.map((c) => c.split),
    [100, 1e5, 1e8],
  );
  assert.equal(expectedFirstRow(40, 100), 139);
  assert.equal(sea[0].firstRowNearer, 139);
  // The splits beyond the plane's depths are crossed on the first row that has a hit.
  assert.equal(sea[1].firstRowNearer, 0);
  assert.equal(sea[2].firstRowNearer, 0);
  assert.equal(sea[1].depthAboveRow, null);
  // The two sides of the 100 m crossing straddle 100 m.
  assert.ok(sea[0].depthAboveRow >= 100, `above ${sea[0].depthAboveRow}`);
  assert.ok(sea[0].depthAtRow < 100, `at ${sea[0].depthAtRow}`);
  close(sea[0].depthAtRow, planeDepthAtRow(139, 40), 1e-6, "depth at row");
  close(r.seaPlane.depthAtTopRow, 134.69, 1e-3, "top row depth");
  close(r.seaPlane.depthAtMiddleRow, 70.79, 1e-3, "middle row depth");
  close(r.seaPlane.depthAtBottomRow, 48.06, 1e-3, "bottom row depth");

  const groundRow = expectedFirstRow(61, 100);
  assert.equal(r.groundPlane.height, GROUND_M);
  assert.equal(r.groundPlane.crossings[0].firstRowNearer, groundRow);
  assert.ok(groundRow > 139, "the ground's crossing lies below the sea's");
});

test("F2 on the page: a higher camera moves the crossing row by the closed form (negative control: a reader that ignored the pose would read 139)", async () => {
  const pose = { ...POSE, height: 52 };
  const r = await readWith(makeScene({ pose }));
  const row = r.seaPlane.crossings[0].firstRowNearer;
  const k = (-52 / 100 - Math.sin(PITCH)) / Math.cos(PITCH);
  const edge = HEIGHT / 2 - F_PX * k - 0.5;
  assert.ok(Math.abs(edge - Math.round(edge)) > 0.3);
  assert.equal(row, Math.floor(edge) + 1);
  assert.notEqual(row, 139);
});

test("the frustum buckets are read per frustum with their execution index and the ocean command counted", async () => {
  const r = await readWith(makeScene());
  assert.equal(r.frusta.length, 4);
  assert.deepEqual(r.frusta[0], {
    index: 0,
    executionIndex: 3,
    near: 0.1,
    far: 100,
    globe: 17,
    opaque: 1,
    oceanSurface: 1,
  });
  assert.equal(r.frusta[1].globe, 21);
  assert.equal(r.frusta[1].opaque, 2);
  assert.equal(r.frusta[1].oceanSurface, 1);
  assert.equal(r.frusta[3].executionIndex, 0);
  assert.deepEqual(r.canvas, { width: WIDTH, height: HEIGHT });
  assert.equal(r.farToNearRatio, 1000);
  assert.equal(r.useLogDepth, false);
  assert.equal(r.logarithmicDepthBuffer, false);
  close(r.cameraFrustum.fovy, 0.62803, 1e-4, "the camera's vertical fov");
});

test("F1 on the page: each ocean slice's packed block decodes to the range it was built for, with the tail's own near and far beside it", async () => {
  const r = await readWith(makeScene());
  assert.equal(r.oceanSlices.length, 2);
  const [main, slice] = r.oceanSlices;
  assert.equal(main.executionIndex, 0);
  close(main.camera.zeroToOne.near, 1e8, 1e-3, "main near");
  close(main.camera.zeroToOne.far, 1e10, 1e-2, "main far");
  assert.equal(main.tailNear, 1e8);
  assert.equal(main.tailFar, 1e10);
  assert.equal(main.globeDepthActive, 1);
  assert.equal(main.refractionParamsY, 0.5);
  assert.equal(slice.executionIndex, 3);
  close(slice.camera.zeroToOne.near, 0.1, 1e-5, "slice near");
  close(slice.camera.zeroToOne.far, 100, 1e-3, "slice far");
  assert.equal(slice.tailFar, 100);
  assert.equal(slice.refractionParamsY, 0.25);
});

test("the packed depth is read at the rows the crossings name, the rows above them and every 40th row, with the readback's origin flipped, and decodes to the sea's eye depth", async () => {
  const r = await readWith(makeScene());
  assert.equal(r.packedDepth.available, true, r.packedDepth.reason);
  assert.equal(r.packedDepth.texture, "r32float");
  const groundRow = expectedFirstRow(61, 100);
  const expectedRows = new Set([138, 139, groundRow - 1, groundRow, 0]);
  for (let row = 0; row < HEIGHT; row += 40) {
    expectedRows.add(row);
  }
  assert.deepEqual(
    r.packedDepth.rows,
    [...expectedRows].sort((a, b) => a - b),
  );
  assert.equal(r.packedDepth.samples.length, expectedRows.size * 3);
  assert.deepEqual(
    [...new Set(r.packedDepth.samples.map((s) => s.col))],
    [320, 640, 960],
  );
  for (const sample of r.packedDepth.samples) {
    const seaDepth = planeDepthAtRow(sample.row, 40);
    if (seaDepth > 0.1 && seaDepth < 100) {
      close(
        sample.eyeDepthNearest,
        seaDepth,
        1e-6,
        `row ${sample.row} decoded under the nearest frustum`,
      );
      // Decoded under the camera's whole range the same value is another depth.
      assert.notEqual(sample.eyeDepthCamera, null);
      assert.ok(
        Math.abs(sample.eyeDepthCamera - seaDepth) > 1e-3 * seaDepth ||
          seaDepth < 1,
        `row ${sample.row} decodes the same under both scales`,
      );
    } else {
      // Nothing written there: the value is 0 and no scale decodes it.
      assert.equal(sample.z, 0);
      assert.equal(sample.eyeDepthNearest, null);
    }
  }
  // Row 139 is inside the nearest frustum, row 138 the one above the split
  // (above 100 m: nothing written in the nearest frustum).
  const row138 = r.packedDepth.samples.find((s) => s.row === 138);
  const row139 = r.packedDepth.samples.find((s) => s.row === 139);
  assert.equal(row138.z, 0);
  assert.ok(row139.z > 0 && row139.z < 1);
});

test("the readback's origin: a depth source that depends on the window y reads the row from the top", async () => {
  // z encodes the window y directly: z = (y + 1) / 1000. Row r is read at
  // y = 719 - r.
  const r = await readWith(
    makeScene({ readDepth: (_ctx, _x, y) => (y + 1) / 1000 }),
  );
  for (const sample of r.packedDepth.samples) {
    assert.equal(sample.z, (HEIGHT - 1 - sample.row + 1) / 1000);
  }
});

// ---------------------------------------------------------------------------
// F4 - it never throws.
// ---------------------------------------------------------------------------
test("F4: a page without a viewer, without a camera, or whose Cesium module does not load reads unavailable with the reason", async () => {
  const none = await readWith(null);
  assert.equal(none.available, false);
  assert.match(none.reason, /no viewer\.scene/);
  const noCamera = await readWith(makeScene({ camera: false }));
  assert.equal(noCamera.available, false);
  assert.match(noCamera.reason, /no camera/);
  const noModule = await readWith(makeScene(), {
    moduleUrl: pathToFileURL(path.join(lane, "missing.mjs")).href,
  });
  assert.equal(noModule.available, false);
  assert.match(noModule.reason, /did not load/);
});

test("F4: a page without an ocean reads the rest and says why the sea and the slices are missing", async () => {
  const r = await readWith(makeScene({ withOcean: false }));
  assert.equal(r.available, true, r.reason);
  assert.equal(r.seaPlane, null);
  assert.equal(r.seaHeight, null);
  assert.equal(r.oceanSlices, null);
  assert.match(r.oceanSlicesReason, /no ocean primitive/);
  // The ground is still read: it comes from the globe, not the ocean.
  assert.equal(r.groundPlane.crossings.length, 3);
  assert.equal(r.frusta.length, 4);
});

test("F4: a page without PickDepth, with a readback that throws, or with no canvas size reads packedDepth unavailable and keeps the rest", async () => {
  const noPick = await readWith(makeScene({ withPickDepth: false }));
  assert.equal(noPick.available, true);
  assert.equal(noPick.packedDepth.available, false);
  assert.match(noPick.packedDepth.reason, /no PickDepth\.readDepthAsync/);
  assert.equal(noPick.seaPlane.crossings[0].firstRowNearer, 139);

  const throws = await readWith(
    makeScene({
      readDepth: () => {
        throw new Error("device lost");
      },
    }),
  );
  assert.equal(throws.available, true);
  assert.equal(throws.packedDepth.available, false);
  assert.match(throws.packedDepth.reason, /device lost/);
  assert.equal(throws.oceanSlices.length, 2);

  const noSize = await readWith(makeScene({ canvas: {} }));
  assert.equal(noSize.available, true);
  assert.equal(noSize.seaPlane, null);
  assert.equal(noSize.packedDepth.available, false);
  assert.match(noSize.packedDepth.reason, /no client size/);
});

test("F4: a page without a command list or without splits says so and reads no crossings", async () => {
  const noList = await readWith(makeScene({ withFrusta: false }));
  assert.deepEqual(noList.frusta, []);
  assert.match(noList.frustaReason, /no frustumCommandsList/);
  const noSplits = await readWith(makeScene({ splits: null }));
  assert.equal(noSplits.splits, null);
  assert.match(noSplits.splitsReason, /not an array/);
  assert.deepEqual(noSplits.seaPlane.crossings, []);
  const badHeight = makeScene();
  badHeight.globe.getHeight = () => {
    throw new Error("no terrain");
  };
  const r = await readWith(badHeight);
  assert.equal(r.groundHeight, null);
  assert.equal(r.groundPlane, null);
  assert.ok(r.seaPlane);
});

test("the page function is self-contained: run in a fresh context with no module scope it returns the same record, and its pure mode returns the functions this module exports", async () => {
  const saved = globalThis.viewer;
  const scene = makeScene();
  globalThis.viewer = { scene };
  let inMain;
  try {
    inMain = await pageReadFrustumSplits({ moduleUrl: BARREL_URL });
  } finally {
    delete globalThis.viewer;
    if (saved !== undefined) {
      globalThis.viewer = saved;
    }
  }
  const script = new vm.Script(`(${pageReadFrustumSplits.toString()})`, {
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  const sandbox = vm.createContext({ viewer: { scene } });
  const fresh = script.runInContext(sandbox);
  const inFresh = await fresh({ moduleUrl: BARREL_URL });
  assert.equal(inFresh.available, true, inFresh.reason);
  assert.deepEqual(
    JSON.parse(JSON.stringify(inFresh)),
    JSON.parse(JSON.stringify(inMain)),
  );
  const pure = pageReadFrustumSplits({ pure: true });
  // Each call builds its own closures: the same source, the same answers.
  assert.equal(String(pure.decodeProjection), String(decodeProjectionNearFar));
  assert.equal(String(pure.firstRowNearer), String(firstRowNearer));
  assert.equal(String(pure.decodePackedDepth), String(decodePackedDepth));
  assert.equal(String(pure.sampleRows), String(sampleRows));
  assert.equal(pure.firstRowNearer([null, 120, 90], 100), 2);
  assert.equal(
    pure.decodePackedDepth(0.5, 0.1, 100),
    decodePackedDepth(0.5, 0.1, 100),
  );
});

// ---------------------------------------------------------------------------
// The Node-side caller and F5 - the steps call.
// ---------------------------------------------------------------------------
test("readFrustumSplits hands the page function the module URL and the row step, and survives a failing page", async () => {
  const calls = [];
  const page = {
    evaluate: async (fn, arg) => {
      calls.push({ name: fn.name, arg });
      return { available: true, canned: true };
    },
  };
  const out = await readFrustumSplits(page, { moduleUrl: "/x.js" });
  assert.deepEqual(out, { available: true, canned: true });
  assert.deepEqual(calls, [
    {
      name: "pageReadFrustumSplits",
      arg: { moduleUrl: "/x.js", rowStep: 40 },
    },
  ]);
  const failing = await readFrustumSplits({
    evaluate: async () => {
      throw new Error("page closed");
    },
  });
  assert.equal(failing.available, false);
  assert.match(failing.reason, /page closed/);
});

const stepsPage = () => {
  const evaluated = [];
  return {
    evaluated,
    evaluate: async (fn, arg) => {
      evaluated.push(fn.name);
      if (fn.name === "pageReadFrustumSplits") {
        return { available: true, splits: [0.1, 100, 1e10], arg };
      }
      return { available: false, reason: "not canned" };
    },
  };
};

test("F5: the steps file reads the frustum split only when the cell asks for it", async () => {
  const asked = stepsPage();
  const out = await steps.runWaterProofPageReads({
    page: asked,
    cell: { frustumSplits: true },
    entry: { page: "h40-default" },
    staged: {},
  });
  assert.deepEqual(asked.evaluated, ["pageReadFrustumSplits"]);
  assert.equal(out.frustumSplits.available, true);
  assert.deepEqual(out.frustumSplits.splits, [0.1, 100, 1e10]);
  assert.equal(out.frustumSplits.arg.moduleUrl, steps.WATER_PROOF_MODULE_URL);

  // Negative controls: a cell that does not ask reads nothing of the kind.
  for (const cell of [
    {},
    { frustumSplits: false },
    { frustumSplits: "true" },
    { fftCore: false },
    undefined,
  ]) {
    const quiet = stepsPage();
    const none = await steps.runWaterProofPageReads({
      page: quiet,
      cell,
      entry: { page: "h40-default" },
      staged: {},
    });
    assert.deepEqual(quiet.evaluated, [], JSON.stringify(cell));
    assert.equal(Object.hasOwn(none, "frustumSplits"), false);
  }

  // The frustum read does not displace the FFT core read of the same cell.
  const both = stepsPage();
  const bothOut = await steps.runWaterProofPageReads({
    page: both,
    cell: { frustumSplits: true, fftCore: true },
    entry: { page: "h40-default" },
    staged: {},
  });
  assert.deepEqual([...both.evaluated].sort(), [
    "pageReadFftCore",
    "pageReadFrustumSplits",
  ]);
  assert.ok(bothOut.fftCore && bothOut.frustumSplits);
});

test("F5 MUTANT: with the steps call made unreachable the cell's record never carries the frustum split", async () => {
  const mutant = await importMutated(STEPS_FILE, [
    [
      "if (cell?.frustumSplits === true) {",
      "if (false && cell?.frustumSplits === true) {",
    ],
  ]);
  const page = stepsPage();
  const out = await mutant.runWaterProofPageReads({
    page,
    cell: { frustumSplits: true },
    entry: { page: "h40-default" },
    staged: {},
  });
  assert.deepEqual(page.evaluated, []);
  assert.equal(Object.hasOwn(out, "frustumSplits"), false);
});
