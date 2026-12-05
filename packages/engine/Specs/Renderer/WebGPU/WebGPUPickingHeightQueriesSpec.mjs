/**
 * Pure-Node behaviour spec: `sampleHeight` and `clampToHeight` honour
 * `objectsToExclude` and `width` on a context without synchronous readback,
 * and WebGL's synchronous call is unchanged.
 *
 * The real `Scene/PickingHeightQueries.js` runs against a recording stand-in
 * for `PickingRayHelpers.js`: the synchronous `pickFromRay` returns a set
 * result, and `pickFromRayAsync` returns a promise the spec resolves, so the
 * spec decides when the offscreen ray's depth has been read back. Heights are
 * read as the position's z, so a served answer is recognisable.
 *
 * The class: an excluding query (exclusions, or a width other than the
 * default) casts the offscreen ray, is cold until it lands, and is then served
 * to the identical question (same position, width and excluded objects in any
 * array) while the answer is at most two rendered frames old. Anything else is
 * a different question, and a query with neither keeps the live-view path.
 *
 * Run:
 * npm run test-model-webgpu
 * node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPickingHeightQueriesSpec.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import Cartesian3 from "../../../Source/Core/Cartesian3.js";
import Cartographic from "../../../Source/Core/Cartographic.js";
import Ellipsoid from "../../../Source/Core/Ellipsoid.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCENE = resolve(HERE, "../../../Source/Scene");
const CORE_DIR = resolve(HERE, "../../../Source/Core");
const PATH = resolve(SCENE, "PickingHeightQueries.js");

// The stand-in shares its recorder through a global the spec resets per test.
const RAY_HELPERS_STUB = [
  "const rig = () => globalThis.__heightQueryRig;",
  "export const offscreenDefaultWidth = 0.1;",
  "export function pickFromRay(...args) { rig().calls.push(['pickFromRay', args]); return rig().syncResult; }",
  "export function pickFromRayAsync(...args) {",
  "  rig().calls.push(['pickFromRayAsync', args]);",
  "  return new Promise((resolve, reject) => rig().pending.push({ args, resolve, reject }));",
  "}",
  "export function getRayForSampleHeight(scene, c) { return { kind: 'geodetic', longitude: c.longitude, latitude: c.latitude }; }",
  "export function getRayForClampToHeight(scene, cartesian) { return { kind: 'geodetic-from-cartesian', cartesian }; }",
  "export function getHeightFromCartesian(scene, c) { return c.z; }",
  "export function deferPromiseUntilPostRender(scene, p) { return p; }",
  "export function sampleHeightMostDetailed() { return Promise.resolve(); }",
  "export function clampToHeightMostDetailed() { return Promise.resolve(); }",
].join("\n");

let modulePromise;
function loadModule() {
  modulePromise ??= (async () => {
    const source = (await readFile(PATH, "utf8")).split("\r\n").join("\n");
    return bundle({
      path: PATH,
      source,
      real: ["defined", "SceneMode"],
      realDir: CORE_DIR,
      stubSources: { "./PickingRayHelpers.js": RAY_HELPERS_STUB },
    });
  })();
  return modulePromise;
}

function makeRig() {
  const rig = { calls: [], pending: [], syncResult: undefined };
  globalThis.__heightQueryRig = rig;
  return rig;
}

function makeScene({ synchronous, frameNumber = 10 }) {
  return {
    mode: 3, // SceneMode.SCENE3D
    sampleHeightSupported: true,
    clampToHeightSupported: true,
    ellipsoid: Ellipsoid.WGS84,
    context: { supportsSynchronousReadback: synchronous },
    frameState: { frameNumber },
  };
}

function makePicking(liveSurface) {
  return {
    liveCalls: 0,
    _reconstructHeightSurfaceWebGPU() {
      this.liveCalls++;
      return liveSurface;
    },
  };
}

const flush = () => new Promise((resolveFlush) => setImmediate(resolveFlush));

const asyncCalls = (rig) =>
  rig.calls.filter(([name]) => name === "pickFromRayAsync");

test("WebGL leg: pickFromRay gets the caller's exclusions and width, unchanged, with requirePosition and not most-detailed", async () => {
  const m = await loadModule();
  const rig = makeRig();
  rig.syncResult = { position: new Cartesian3(1, 2, 33) };
  const scene = makeScene({ synchronous: true });
  const picking = makePicking(undefined);
  const exclude = [{ name: "entity" }];
  const carto = Cartographic.fromDegrees(10, 20);

  const height = m.pickingSampleHeight(picking, scene, carto, exclude, 3.5);
  assert.equal(height, 33, "WebGL leg: the height of the picked position");
  const result = new Cartesian3();
  const clamped = m.pickingClampToHeight(
    picking,
    scene,
    Cartesian3.fromDegrees(10, 20),
    exclude,
    3.5,
    result,
  );
  assert.equal(clamped, result, "WebGL leg: clampToHeight fills the result");
  assert.ok(Cartesian3.equals(clamped, rig.syncResult.position));

  assert.equal(rig.calls.length, 2);
  for (const [name, args] of rig.calls) {
    assert.equal(name, "pickFromRay", "WebGL leg: the synchronous ray only");
    assert.equal(args.length, 7, "WebGL leg: the 7-argument pickFromRay");
    assert.equal(args[0], picking);
    assert.equal(args[1], scene);
    assert.equal(
      args[3],
      exclude,
      "WebGL leg: the caller's own exclusion array",
    );
    assert.equal(args[4], 3.5, "WebGL leg: the caller's width");
    assert.equal(args[5], true, "WebGL leg: requirePosition");
    assert.equal(args[6], false, "WebGL leg: not most-detailed");
  }
  assert.equal(picking.liveCalls, 0);
});

test("without exclusions or a width, a context without synchronous readback keeps the live-view path", async () => {
  const m = await loadModule();
  const rig = makeRig();
  const scene = makeScene({ synchronous: false });
  const picking = makePicking(new Cartesian3(0, 0, 42));
  const carto = Cartographic.fromDegrees(10, 20);

  assert.equal(m.pickingSampleHeight(picking, scene, carto), 42);
  assert.equal(m.pickingSampleHeight(picking, scene, carto, [], 0.1), 42);
  const clamped = m.pickingClampToHeight(
    picking,
    scene,
    Cartesian3.fromDegrees(10, 20),
  );
  assert.equal(clamped.z, 42);
  assert.equal(picking.liveCalls, 3, "the live-view lookup answers all three");
  assert.deepEqual(rig.calls, [], "no ray is cast for a plain query");
});

test("an excluding sampleHeight casts the offscreen ray, is cold, then serves the identical question", async () => {
  const m = await loadModule();
  const rig = makeRig();
  const scene = makeScene({ synchronous: false, frameNumber: 10 });
  const picking = makePicking(new Cartesian3(0, 0, 999));
  const entity = { name: "entity" };
  const carto = Cartographic.fromDegrees(10, 20);

  assert.equal(
    m.pickingSampleHeight(picking, scene, carto, [entity]),
    undefined,
    "an excluding sampleHeight is cold until its ray lands",
  );
  assert.equal(
    picking.liveCalls,
    0,
    "an excluding sampleHeight never reads the live view",
  );
  const launched = asyncCalls(rig);
  assert.equal(
    launched.length,
    1,
    "an excluding sampleHeight casts one offscreen ray",
  );
  const [, args] = launched[0];
  assert.equal(args[0], picking);
  assert.equal(
    args[2].kind,
    "geodetic",
    "the ray is the geodetic one WebGL casts",
  );
  assert.equal(args[2].longitude, carto.longitude);
  assert.equal(args[2].latitude, carto.latitude);
  assert.deepEqual(args[3], [entity], "the ray excludes the caller's objects");
  assert.equal(args[4], 0.1, "the default width");
  assert.equal(args[5], true);
  assert.equal(args[6], false);

  rig.pending[0].resolve({ position: new Cartesian3(0, 0, 7) });
  await flush();

  assert.equal(
    m.pickingSampleHeight(picking, scene, carto, [entity]),
    7,
    "the same members in a new array is the identical question, and is served",
  );
  assert.equal(
    asyncCalls(rig).length,
    1,
    "at most one ray per question per frame",
  );

  scene.frameState.frameNumber = 12;
  assert.equal(
    m.pickingSampleHeight(picking, scene, carto, [entity]),
    7,
    "an answer two rendered frames old is served",
  );
  assert.equal(
    asyncCalls(rig).length,
    2,
    "each later frame refreshes the question",
  );

  scene.frameState.frameNumber = 13;
  assert.equal(
    m.pickingSampleHeight(picking, scene, carto, [entity]),
    undefined,
    "an answer three rendered frames old is not served past the age cap",
  );

  rig.pending[1].resolve({ position: new Cartesian3(0, 0, 8) });
  await flush();
  assert.equal(
    m.pickingSampleHeight(picking, scene, carto, [entity]),
    8,
    "the refresh launched at frame 12 answers at frame 13",
  );
});

test("a different position, width or exclusion list is a different question", async () => {
  const m = await loadModule();
  const rig = makeRig();
  const scene = makeScene({ synchronous: false, frameNumber: 20 });
  const picking = makePicking(undefined);
  const a = { name: "a" };
  const b = { name: "b" };
  const carto = Cartographic.fromDegrees(30, 40);

  m.pickingSampleHeight(picking, scene, carto, [a, b], 2);
  rig.pending[0].resolve({ position: new Cartesian3(0, 0, 5) });
  await flush();
  assert.equal(
    m.pickingSampleHeight(picking, scene, carto, [b, a], 2),
    5,
    "the same members in another order is the identical question",
  );

  const cases = [
    ["a different width is a different question", carto, [a, b], 3],
    ["a different exclusion list is a different question", carto, [a], 2],
    [
      "a superset exclusion list is a different question",
      carto,
      [a, b, { name: "c" }],
      2,
    ],
    [
      "a different position is a different question",
      Cartographic.fromDegrees(30, 41),
      [a, b],
      2,
    ],
  ];
  for (const [message, position, exclude, width] of cases) {
    assert.equal(
      m.pickingSampleHeight(picking, scene, position, exclude, width),
      undefined,
      message,
    );
  }
});

test("a non-default width alone takes the offscreen ray with that width", async () => {
  const m = await loadModule();
  const rig = makeRig();
  const scene = makeScene({ synchronous: false, frameNumber: 30 });
  const picking = makePicking(new Cartesian3(0, 0, 999));

  assert.equal(
    m.pickingSampleHeight(
      picking,
      scene,
      Cartographic.fromDegrees(1, 2),
      undefined,
      4,
    ),
    undefined,
  );
  const launched = asyncCalls(rig);
  assert.equal(
    launched.length,
    1,
    "a non-default width alone takes the offscreen ray",
  );
  assert.equal(launched[0][1][4], 4, "the ray has the caller's width");
  assert.deepEqual(launched[0][1][3], [], "and excludes nothing");
  assert.equal(picking.liveCalls, 0);
});

test("an excluding clampToHeight is cold, then serves a copy of the ray's position", async () => {
  const m = await loadModule();
  const rig = makeRig();
  const scene = makeScene({ synchronous: false, frameNumber: 40 });
  const picking = makePicking(new Cartesian3(0, 0, 999));
  const entity = { name: "entity" };
  const target = Cartesian3.fromDegrees(-75, 40, 300);

  assert.equal(
    m.pickingClampToHeight(picking, scene, target, [entity]),
    undefined,
    "an excluding clampToHeight is cold until its ray lands",
  );
  const launched = asyncCalls(rig);
  assert.equal(
    launched.length,
    1,
    "an excluding clampToHeight casts one offscreen ray",
  );
  const expected = Cartographic.fromCartesian(target, Ellipsoid.WGS84);
  assert.equal(launched[0][1][2].longitude, expected.longitude);
  assert.equal(launched[0][1][2].latitude, expected.latitude);

  const hit = new Cartesian3(1, 2, 3);
  rig.pending[0].resolve({ position: hit });
  await flush();
  const result = new Cartesian3();
  const clamped = m.pickingClampToHeight(
    picking,
    scene,
    target,
    [entity],
    undefined,
    result,
  );
  assert.equal(
    clamped,
    result,
    "the answer is written into the caller's result",
  );
  assert.ok(
    Cartesian3.equals(clamped, hit),
    "an excluding clampToHeight serves the ray's position",
  );
  assert.notEqual(clamped, hit);

  assert.equal(
    m.pickingSampleHeight(picking, scene, expected, [entity]),
    3,
    "sampleHeight at the same place asks the same question",
  );
  assert.equal(picking.liveCalls, 0);
});
