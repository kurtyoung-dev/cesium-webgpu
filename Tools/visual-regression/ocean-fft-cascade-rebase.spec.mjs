// ocean-fft-cascade-rebase.spec.mjs — every FFT ocean cascade stays world-locked across the 12 km anchor rebase.
// @purpose Flies the real OceanSurfacePrimitive through the real WebGPUOceanRenderer on a recording device across the anchor rebase, decodes the OceanUniforms the renderer uploads, and runs the shipped OceanSurface.wgsl sampling functions (displacement, slope, persistent foam) on them, requiring every cascade to sample the same tile phase at a fixed world point on every frame, for the default and two custom cascade-length sets, on an equatorial east leg and on 45 deg N east and north legs read 300 m off the track; pins the anchor frame rule (true frame on the first frame, after a reset and after a jump beyond the carry; parallel transport on a rebase); inertness mutants (primitive carry, renderer upload, shader law, each north half, the true frame on a rebase, the jump and first-frame rules) turn it red.
// @status ACTIVE
//
// WHAT RUNS. `OceanSurfacePrimitive.update` (anchor, rebase, per-cascade phase
// carry), `WebGPUOceanRenderer.updateWebGPUOcean` (bundled by the device
// harness; it packs the "Ocean UB" bytes the GPU would read), and the shipped
// WGSL functions `cascadeZeroUv`, `cascadeDetailUvs`, `sampleMultiBandDisp`,
// `sampleMultiCascadeSlope` and `samplePersistentFoam`, evaluated by
// `lib/wgsl-mini-eval.mjs`. The texture fetches are the one stand-in: they
// record the coordinate and layer each cascade is sampled at and return a field
// with period one tile, as the repeat sampler does.
//
// WHY A WORLD POINT. The surface coordinate of a fixed point on the sea must not
// move while the camera flies (the waves evolve in time, never with the
// camera). Between rebases that is the anchor offset; at the rebase it is the
// carried phase. A cascade sampled as a scaled copy of the cascade-0
// coordinate loses a fraction of its own tile whenever the rebase drops whole
// cascade-0 tiles that are not whole tiles of it.
//
// WHY OFF THE EQUATOR AND OFF THE TRACK. A fixed sea point P moves at the
// rebase by dot(P - A1, e1 - e0) along each axis, where e0 and e1 are the
// frames of the old and new anchors. On the equator, flying east, a fresh
// east-north-up frame at A1 does not turn about the vertical; at 45 deg N it
// turns by the meridian convergence and P, 300 m north of the track, moves
// about 0.57 m. Flying due north no frame turns, which separates the north
// carry (cascade 0, the detail cascades, the upload and the shader's north
// terms, all exactly 0 on the equatorial east leg) from the frame rule.

import { Cartesian3, Cartographic, Ellipsoid, Matrix4 } from "@cesium/core";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readEngineShader } from "./lib/engine-shader-source.mjs";
import { mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
} from "./lib/ocean-fft-device-harness.mjs";
import {
  compileFunction,
  laneValues,
  stripComments,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const { default: Transforms } =
  await import("../../packages/engine/Source/Core/Transforms.js");
const { default: VerticalDatum } =
  await import("../../packages/engine/Source/Core/VerticalDatum.js");
const { default: FeatureRendererKey } =
  await import("../../packages/engine/Source/Renderer/FeatureRendererKey.js");
const { default: OceanSurfacePrimitive } =
  await import("../../packages/engine/Source/Scene/OceanSurfacePrimitive.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRIMITIVE_PATH = path.resolve(
  HERE,
  "../../packages/engine/Source/Scene/OceanSurfacePrimitive.js",
);
const SURFACE_WGSL = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");

const EQUATOR_RADIUS = 6378137.0;
const PATCH_EXTENT = 3000.0;
// Not a whole number of any cascade's tile, so a lost fraction shows as a jump.
const STRIDE_M = 437.3;
const STEPS = 34;
// A sea point the camera passes on the rebase frame (the anchor rebases once
// the camera is more than 4 x 3000 m from it, between steps 27 and 28).
const MARKER_EAST_M = 12100.0;
// Largest allowed move, in metres on the sea, of the point a cascade samples at
// the marker: the change in tiles times the cascade's tile length. Two things
// set the floor, both well under a millimetre and the same for every tile
// length: the f32 rounding of the cascade-0 offset, and the planar anchor frame
// itself (offsets are tangent-plane projections, so a 12 km rebase moves a
// nearby point by about 3e-4 m). A lost fraction of a tile moves it metres,
// and a frame turned about the vertical by the meridian convergence (about
// 1.9e-3 rad per 12 km rebase at 45 deg N) moves a point 300 m off the track
// by about 0.6 m. The bound is the seat's for the off-track legs: 2 mm.
const JUMP_TOLERANCE_M = 2.0e-3;

const LENGTH_SETS = Object.freeze([
  { name: "default [250, 42, 7] m", lengths: undefined },
  { name: "custom [300, 37, 5.3] m", lengths: [300.0, 37.0, 5.3] },
  { name: "sub-metre [250, 42, 0.75] m", lengths: [250.0, 42.0, 0.75] },
]);

// The off-track legs fly from 45 deg N, where the true east-north-up frame of
// a point 12 km east turns about the vertical by dLon * sin(lat) against the
// frame it left; a sea point 300 m off the track reads that turn.
const LAT_45 = Math.PI / 4.0;
const OFF_TRACK_M = 300.0;

/**
 * The flights, each a camera path at 40 m by step and a fixed sea point the
 * camera passes near on the rebase frame. Distances along a parallel or a
 * meridian are converted with the equatorial radius; the legs need a fixed
 * point and a steady stride, not survey accuracy.
 */
const FLIGHTS = Object.freeze({
  equatorEast: {
    name: "east along the equator",
    camera: (step) =>
      Cartesian3.fromRadians(
        (step * STRIDE_M) / EQUATOR_RADIUS,
        0.0,
        40.0,
        Ellipsoid.WGS84,
      ),
    marker: () =>
      Cartesian3.fromRadians(
        MARKER_EAST_M / EQUATOR_RADIUS,
        0.0,
        0.0,
        Ellipsoid.WGS84,
      ),
  },
  lat45East: {
    name: "east at 45 deg N, sea point 300 m north of the track",
    camera: (step) =>
      Cartesian3.fromRadians(
        (step * STRIDE_M) / (EQUATOR_RADIUS * Math.cos(LAT_45)),
        LAT_45,
        40.0,
        Ellipsoid.WGS84,
      ),
    marker: () =>
      Cartesian3.fromRadians(
        MARKER_EAST_M / (EQUATOR_RADIUS * Math.cos(LAT_45)),
        LAT_45 + OFF_TRACK_M / EQUATOR_RADIUS,
        0.0,
        Ellipsoid.WGS84,
      ),
  },
  lat45North: {
    name: "due north from 45 deg N, sea point 300 m east of the track",
    camera: (step) =>
      Cartesian3.fromRadians(
        0.0,
        LAT_45 + (step * STRIDE_M) / EQUATOR_RADIUS,
        40.0,
        Ellipsoid.WGS84,
      ),
    marker: () =>
      Cartesian3.fromRadians(
        OFF_TRACK_M / (EQUATOR_RADIUS * Math.cos(LAT_45)),
        LAT_45 + MARKER_EAST_M / EQUATOR_RADIUS,
        0.0,
        Ellipsoid.WGS84,
      ),
  },
});

function wrapDistance(a, b) {
  const d = (((a - b) % 1.0) + 1.0) % 1.0;
  return Math.min(d, 1.0 - d);
}

// A field with period one tile per layer, different per texture, so a sampled
// value changes whenever the coordinate changes by a fraction of a tile.
function periodicTexel(kind, uv, layer) {
  const [u, v] = laneValues(uv);
  const a = 2.0 * Math.PI * u;
  const b = 2.0 * Math.PI * v;
  const k = kind.length + layer;
  return vec4(
    Math.sin(a + 0.3 * k) + 0.4 * Math.cos(b),
    Math.cos(a - b + 0.1 * k),
    0.5 + 0.25 * Math.sin(a + 2.0 * b),
    0.5 + 0.25 * Math.cos(2.0 * a - b + k),
  );
}

// The evaluator reads members by name and has no swizzles; the one shim of
// this spec gives a vec4 the vec2 halves it lacks, the only swizzles the law
// uses.
function withHalves(v) {
  const [x, y, z, w] = laneValues(v);
  if (!("xy" in v)) {
    Object.defineProperty(v, "xy", { value: vec2(x, y), enumerable: false });
  }
  if (!("zw" in v)) {
    Object.defineProperty(v, "zw", { value: vec2(z, w), enumerable: false });
  }
  return v;
}

function compileSurfaceLaw(wgslText, ocean, samples) {
  const clean = stripComments(wgslText);
  const record = (texture, uv, layer) => {
    samples.push({ kind: texture.kind, layer, uv: laneValues(uv).slice(0, 2) });
    return periodicTexel(texture.kind, uv, layer);
  };
  const globals = {
    ocean,
    Displacement: { kind: "displacement" },
    SlopeMap: { kind: "slope" },
    FoamMap: { kind: "foam" },
    DisplacementSampler: {},
    __functions: {
      dpdx: () => vec2(0.002, 0.0),
      dpdy: () => vec2(0.0, 0.002),
      textureSampleLevel: (texture, _sampler, uv, layer) =>
        record(texture, uv, layer),
      textureSampleGrad: (texture, _sampler, uv, layer) =>
        record(texture, uv, layer),
      textureSample: (texture, _sampler, uv, layer) =>
        record(texture, uv, layer),
    },
  };
  for (const name of [
    "cascadeZeroUv",
    "resolvedCascadeLengths",
    "cascadeDetailUvs",
    "computeCascadeMipLevel",
    "sampleMultiBandDisp",
    "sampleMultiCascadeSlope",
    "samplePersistentFoam",
  ]) {
    const compiled = compileFunction(clean, name, globals);
    globals.__functions[name] =
      name === "cascadeDetailUvs" ? (uv) => withHalves(compiled(uv)) : compiled;
  }
  return globals.__functions;
}

// The fields of `struct OceanUniforms` this law reads, decoded from the bytes
// the renderer uploaded, by their float index in the packing order.
function decodeOceanUniforms(bytes) {
  const od = new Float32Array(bytes.buffer.slice(bytes.byteOffset));
  return {
    patchExtent: od[11],
    patchL: od[19],
    uvOffset: vec2(od[32], od[33]),
    cascadeLengths: vec4(od[64], od[65], od[66], od[67]),
    cascadeUvOffsets: withHalves(vec4(od[72], od[73], od[74], od[75])),
  };
}

/**
 * Fly a real primitive through the real renderer (east along the equator
 * unless another flight is named) and sample the shipped surface law at a
 * fixed sea point on every frame.
 *
 * @returns {Promise<{frames: object[], rebaseFrame: number}>}
 */
async function flyAcrossRebase({
  PrimitiveClass = OceanSurfacePrimitive,
  rendererOptions = {},
  wgslText = SURFACE_WGSL,
  cascadeLengths,
  flight = FLIGHTS.equatorEast,
}) {
  const api = await loadOceanRenderer(rendererOptions);
  const { device, log } = createRecordingDevice();
  const prim = new PrimitiveClass({
    tideEnabled: false,
    verticalDatum: VerticalDatum.ELLIPSOID,
    patchExtent: PATCH_EXTENT,
  });
  if (cascadeLengths !== undefined) {
    prim.cascadeLengths = cascadeLengths;
    assert.deepEqual(
      Array.from(prim.cascadeLengths),
      cascadeLengths,
      "the public setter accepts the cascade lengths",
    );
  }
  const marker = flight.marker();
  let frameNumber = 0;
  const runFrame = async (step) => {
    const frameState = makeOceanFrameState(device, {
      frameNumber,
      seconds: frameNumber * 0.5,
    });
    frameNumber += 1;
    frameState.camera = { positionWC: flight.camera(step) };
    frameState.context.isWebGPU = true;
    frameState.context.getFeatureRenderer = (key) => {
      assert.equal(key, FeatureRendererKey.FFT_OCEAN);
      return { update: (p, fs) => api.updateWebGPUOcean(p, fs) };
    };
    log.beginFrame(frameState.frameNumber);
    prim.update(frameState);
    await new Promise((done) => setImmediate(done));
    return frameState;
  };

  // The render pipeline resolves asynchronously; hold the camera still until
  // the renderer draws and has uploaded the ocean uniforms.
  let warm = false;
  for (let i = 0; i < 12 && !warm; i++) {
    const fs = await runFrame(0);
    warm = fs.commandList.length > 0;
  }
  assert.ok(warm, "the renderer must draw the ocean within 12 frames");
  const ub = log.liveBuffers().find((b) => b.label === "Ocean UB");
  assert.ok(ub, "the renderer must allocate the ocean uniform buffer");

  const frames = [];
  let rebaseFrame = -1;
  for (let step = 0; step < STEPS; step++) {
    const a0Before = prim._a0 ? Cartesian3.clone(prim._a0) : undefined;
    const fs = await runFrame(step);
    assert.ok(fs.commandList.length > 0, `step ${step} must draw`);
    if (a0Before && !Cartesian3.equals(a0Before, prim._a0)) {
      assert.equal(rebaseFrame, -1, "the flight rebases exactly once");
      rebaseFrame = step;
    }
    const ocean = decodeOceanUniforms(ub.bytes);
    const rel = Cartesian3.subtract(marker, prim._anchor, new Cartesian3());
    const planeM = vec2(
      Cartesian3.dot(rel, prim._east),
      Cartesian3.dot(rel, prim._north),
    );
    const samples = [];
    const law = compileSurfaceLaw(wgslText, ocean, samples);
    const uv0 = law.cascadeZeroUv(planeM);
    const disp = law.sampleMultiBandDisp(uv0, 1.0, 0.0);
    const slope = law.sampleMultiCascadeSlope(uv0, 1.0);
    const foam = law.samplePersistentFoam(uv0, 1.0);
    frames.push({
      step,
      ocean,
      planeM: laneValues(planeM).slice(0, 2),
      samples,
      values: [...laneValues(disp), ...laneValues(slope), foam],
    });
  }
  assert.ok(rebaseFrame > 0, "the flight must cross the 12 km rebase");
  return { frames, rebaseFrame };
}

/**
 * The gate: every texture fetch of every cascade samples, at the fixed sea
 * point, the same coordinate modulo one tile on every frame of the flight,
 * the rebase frame included, and the summed displacement, slope and foam the
 * shader assembles there do not change.
 */
async function assertCascadesWorldLocked(options) {
  const { frames, rebaseFrame } = await flyAcrossRebase(options);
  const first = frames[0];
  const keyOf = (s) => `${s.kind}/${s.layer}`;
  const reference = new Map(first.samples.map((s) => [keyOf(s), s.uv]));
  for (const kind of ["displacement", "slope", "foam"]) {
    for (const layer of [0, 1, 2]) {
      assert.ok(
        reference.has(`${kind}/${layer}`),
        `the shader samples ${kind} cascade ${layer} at the sea point`,
      );
    }
  }
  const tileM = [
    first.ocean.patchL,
    first.ocean.cascadeLengths.y,
    first.ocean.cascadeLengths.z,
  ];
  const worst = new Map();
  for (const frame of frames) {
    for (const s of frame.samples) {
      const ref = reference.get(keyOf(s));
      const jump =
        Math.max(wrapDistance(s.uv[0], ref[0]), wrapDistance(s.uv[1], ref[1])) *
        tileM[s.layer];
      const prior = worst.get(keyOf(s));
      if (!prior || jump > prior.jump) {
        worst.set(keyOf(s), { jump, step: frame.step });
      }
    }
  }
  for (const [key, { jump, step }] of worst) {
    assert.ok(
      jump < JUMP_TOLERANCE_M,
      `${options.label}: ${key} moves ${jump} m at a fixed sea point ` +
        `on step ${step} (rebase on step ${rebaseFrame})`,
    );
  }
  // The same bound on what the shader assembles there: each term is a
  // unit-amplitude field with a gradient of 2 pi per tile, and the slope sum
  // adds the squares of nine of them.
  const valueTolerance =
    (18.0 * Math.PI * JUMP_TOLERANCE_M) / Math.min(...tileM);
  for (const frame of frames) {
    frame.values.forEach((value, i) => {
      assert.ok(
        Math.abs(value - first.values[i]) < valueTolerance,
        `${options.label}: assembled surface value ${i} changes by ` +
          `${value - first.values[i]} on step ${frame.step} ` +
          `(rebase on step ${rebaseFrame})`,
      );
    });
  }
  return { worst, rebaseFrame, frames };
}

test("1. Displacement, slope and persistent foam of all three cascades stay world-locked across the anchor rebase, for the default and two custom cascade-length sets", async (t) => {
  for (const set of LENGTH_SETS) {
    const { worst, rebaseFrame } = await assertCascadesWorldLocked({
      label: set.name,
      cascadeLengths: set.lengths,
    });
    const largest = Math.max(...[...worst.values()].map((w) => w.jump));
    t.diagnostic(
      `${set.name}: rebase on step ${rebaseFrame}, largest move ${largest} m`,
    );
  }
});

test("2. INERTNESS MUTANTS: no per-cascade carry, no per-cascade upload, and the scaled cascade-0 coordinate each turn the gate red with AssertionError", async () => {
  const rejectsAssert = (fn) => assert.rejects(fn, { code: "ERR_ASSERTION" });

  // The primitive no longer carries cascades 1 and 2 across the rebase.
  const NoCarry = (
    await importMutated(PRIMITIVE_PATH, [
      ["      carryCascadePhases(this, offE, offN);\n", ""],
    ])
  ).default;
  await rejectsAssert(() =>
    assertCascadesWorldLocked({
      label: "mutant: no per-cascade carry",
      PrimitiveClass: NoCarry,
    }),
  );

  // The renderer uploads zero for the cascade 1 and 2 offsets.
  let uploadsMutated = 0;
  const noUpload = (file, text) => {
    if (!file.endsWith("WebGPUOceanRenderer.ts")) {
      return text;
    }
    const from = "const cascadeUv = p._cascadeUvOffsets;";
    assert.equal(text.split(from).length, 2, "upload anchor present once");
    uploadsMutated += 1;
    return text.replace(from, "const cascadeUv = [0.0, 0.0, 0.0, 0.0];");
  };
  await rejectsAssert(() =>
    assertCascadesWorldLocked({
      label: "mutant: no per-cascade upload",
      rendererOptions: { transform: noUpload },
    }),
  );
  assert.ok(uploadsMutated >= 1, "the upload mutant reached the renderer");

  // The shader samples cascades 1 and 2 as scaled copies of the cascade-0
  // coordinate, the law that loses a fraction of their tiles at a rebase.
  const scaledCopy = mutateOrFail(
    SURFACE_WGSL,
    (s) =>
      s.replace(
        "planeM / l1 + ocean.cascadeUvOffsets.xy, planeM / l2 + ocean.cascadeUvOffsets.zw",
        "uv * (ocean.patchL / l1), uv * (ocean.patchL / l2)",
      ),
    "scaled cascade-0 coordinate",
  );
  await rejectsAssert(() =>
    assertCascadesWorldLocked({
      label: "mutant: scaled cascade-0 coordinate",
      wgslText: scaledCopy,
    }),
  );
});

test("3. Flying east at 45 deg N, a sea point 300 m north of the track keeps every cascade, both halves, within 2 mm across the anchor rebase, for the default and two custom cascade-length sets", async (t) => {
  for (const set of LENGTH_SETS) {
    const { worst, rebaseFrame } = await assertCascadesWorldLocked({
      label: `${FLIGHTS.lat45East.name}, ${set.name}`,
      cascadeLengths: set.lengths,
      flight: FLIGHTS.lat45East,
    });
    const largest = Math.max(...[...worst.values()].map((w) => w.jump));
    t.diagnostic(
      `45N east, ${set.name}: rebase on step ${rebaseFrame}, largest move ${largest} m`,
    );
  }
});

test("4. Flying due north from 45 deg N, a sea point 300 m east of the track keeps every cascade, both halves, within 2 mm across the anchor rebase, and the rebase carries a north phase that is not a whole tile of any cascade", async (t) => {
  for (const set of LENGTH_SETS) {
    const { worst, rebaseFrame, frames } = await assertCascadesWorldLocked({
      label: `${FLIGHTS.lat45North.name}, ${set.name}`,
      cascadeLengths: set.lengths,
      flight: FLIGHTS.lat45North,
    });
    // The leg must exercise the north half: on the rebase frame the uploaded
    // north phase of every cascade is a fraction of a tile, so a dropped
    // north carry would move the sea point.
    const ocean = frames[rebaseFrame].ocean;
    const northPhases = {
      "cascade 0": ocean.uvOffset.y,
      "cascade 1": ocean.cascadeUvOffsets.y,
      "cascade 2": ocean.cascadeUvOffsets.w,
    };
    for (const [name, phase] of Object.entries(northPhases)) {
      const fraction = wrapDistance(phase, 0.0);
      assert.ok(
        fraction > 0.02,
        `${set.name}: the north flight carries ${name}'s north phase ${phase}, ` +
          "too near a whole tile to tell a dropped carry",
      );
    }
    const largest = Math.max(...[...worst.values()].map((w) => w.jump));
    t.diagnostic(
      `45N north, ${set.name}: rebase on step ${rebaseFrame}, largest move ${largest} m`,
    );
  }
});

const FRAME_EPSILON = 1.0e-12;

function trueEnuAt(point) {
  const ground = Ellipsoid.WGS84.scaleToGeodeticSurface(
    point,
    new Cartesian3(),
  );
  const m = Transforms.eastNorthUpToFixedFrame(
    ground,
    Ellipsoid.WGS84,
    new Matrix4(),
  );
  const axis = (i) =>
    Cartesian3.normalize(
      Matrix4.getColumn(m, i, new Cartesian3()),
      new Cartesian3(),
    );
  return { ground, east: axis(0), north: axis(1), up: axis(2) };
}

function axisGap(a, b) {
  return Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.z - b.z),
  );
}

function assertFrameIsTrueEnu(prim, point, what) {
  const enu = trueEnuAt(point);
  for (const [name, axis] of [
    ["east", prim._east],
    ["north", prim._north],
    ["up", prim._up],
  ]) {
    const gap = axisGap(axis, enu[name]);
    assert.ok(
      gap < FRAME_EPSILON,
      `${what}: the patch ${name} axis is off the true east-north-up ${name} by ${gap}`,
    );
  }
}

// Runs the real primitive's update only (no feature renderer resolves), for
// the frame and phase state it publishes.
function makePrimitiveDriver() {
  const { device } = createRecordingDevice();
  let frameNumber = 0;
  return (prim, positionWC) => {
    const frameState = makeOceanFrameState(device, {
      frameNumber,
      seconds: frameNumber * 0.5,
    });
    frameNumber += 1;
    frameState.camera = { positionWC };
    frameState.context.isWebGPU = true;
    frameState.context.getFeatureRenderer = () => undefined;
    prim.update(frameState);
  };
}

/**
 * The frame rule. The first frame, and the first frame after `resetAnchor`,
 * take the true east-north-up frame at the camera's ground point. A rebase
 * within the carry keeps the true up of the new anchor and turns the patch
 * east away from true east by the meridian convergence dLon * sin(lat) (the
 * named trade of the transported frame). A jump beyond the carry keeps no
 * phase and takes the true frame at the new ground point again.
 */
function assertFrameRule(PrimitiveClass = OceanSurfacePrimitive) {
  const drive = makePrimitiveDriver();
  const options = {
    tideEnabled: false,
    verticalDatum: VerticalDatum.ELLIPSOID,
    patchExtent: PATCH_EXTENT,
  };
  const flight = FLIGHTS.lat45East;

  const prim = new PrimitiveClass(options);
  drive(prim, flight.camera(0));
  assertFrameIsTrueEnu(prim, flight.camera(0), "first frame");
  const a0 = Cartesian3.clone(prim._a0);
  for (let step = 1; step < STEPS; step++) {
    drive(prim, flight.camera(step));
  }
  assert.ok(!Cartesian3.equals(a0, prim._a0), "the flight rebases");

  const enu = trueEnuAt(prim._a0);
  const upGap = axisGap(prim._up, enu.up);
  assert.ok(upGap < FRAME_EPSILON, `rebase: the patch up is off by ${upGap}`);
  const heading = Math.atan2(
    Cartesian3.dot(prim._east, enu.north),
    Cartesian3.dot(prim._east, enu.east),
  );
  const from = Cartographic.fromCartesian(a0);
  const to = Cartographic.fromCartesian(prim._a0);
  const convergence = (to.longitude - from.longitude) * Math.sin(to.latitude);
  assert.ok(
    Math.abs(Math.abs(heading) - convergence) < 0.02 * convergence,
    `rebase: the patch east turns ${heading} rad from true east, ` +
      `against the meridian convergence ${convergence} rad`,
  );
  const carried = [
    prim._phaseOffsetX,
    prim._phaseOffsetY,
    ...prim._cascadePhaseOffsets,
  ];
  assert.ok(
    carried.some((p) => p !== 0.0),
    "the rebase carries a phase for the jump to clear",
  );

  // A camera teleport 100 km on, beyond the carry of 256 cascade-0 tiles.
  const away = Cartographic.fromCartesian(flight.camera(STEPS - 1));
  const jumpTo = Cartesian3.fromRadians(
    away.longitude + 100000.0 / (EQUATOR_RADIUS * Math.cos(LAT_45)),
    LAT_45,
    40.0,
    Ellipsoid.WGS84,
  );
  drive(prim, jumpTo);
  assertFrameIsTrueEnu(prim, jumpTo, "jump beyond the carry");
  const cleared = [
    prim._phaseOffsetX,
    prim._phaseOffsetY,
    prim._uvOffsetX,
    prim._uvOffsetY,
    ...prim._cascadePhaseOffsets,
    ...prim._cascadeUvOffsets,
  ];
  assert.deepEqual(
    cleared,
    new Array(cleared.length).fill(0.0),
    "jump beyond the carry: every cascade phase and offset is 0",
  );

  // A second primitive flies the same leg, then its anchor is reset.
  const reset = new PrimitiveClass(options);
  for (let step = 0; step < STEPS; step++) {
    drive(reset, flight.camera(step));
  }
  reset.resetAnchor();
  drive(reset, flight.camera(STEPS - 1));
  assertFrameIsTrueEnu(
    reset,
    flight.camera(STEPS - 1),
    "first frame after resetAnchor",
  );
}

test("5. The frame rule: the first frame and a reset take the true east-north-up frame, a rebase turns the patch east from true east by the meridian convergence, and a jump beyond the carry clears every phase and takes the true frame again", () => {
  assertFrameRule();
});

test("6. INERTNESS MUTANTS of the off-track legs and the frame rule each turn their check red with AssertionError; the north leg turns no frame, so a true frame on the rebase stays green on it", async (t) => {
  // Each mutant must fail on the assertion that measures what it breaks, not
  // on an incidental one (the flight's draw or rebase-count checks).
  const GATE = /moves \S+ m at a fixed sea point|assembled surface value/;
  const matching = (pattern) => (err) => {
    assert.equal(err?.code, "ERR_ASSERTION", String(err));
    assert.match(err.message, pattern);
    t.diagnostic(err.message.split("\n")[0]);
    return true;
  };
  const rejectsAssert = (fn, pattern = GATE) =>
    assert.rejects(fn, matching(pattern));
  const throwsAssert = (fn, pattern) => assert.throws(fn, matching(pattern));
  const mutantPrimitive = async (pairs) =>
    (await importMutated(PRIMITIVE_PATH, pairs)).default;
  const east45 = (label, extra) =>
    assertCascadesWorldLocked({ label, flight: FLIGHTS.lat45East, ...extra });
  const north45 = (label, extra) =>
    assertCascadesWorldLocked({ label, flight: FLIGHTS.lat45North, ...extra });

  // The rebase keeps the fresh true east-north-up frame at the new anchor.
  const TrueFrameOnRebase = await mutantPrimitive([
    ["      transportAnchorEast(this, previousEast);\n", ""],
  ]);
  await rejectsAssert(() =>
    east45("mutant: true frame on the rebase", {
      PrimitiveClass: TrueFrameOnRebase,
    }),
  );
  // Control: flying due north the true frame does not turn about the
  // vertical, so the same mutant passes the north leg.
  await north45("control: true frame on the rebase, north leg", {
    PrimitiveClass: TrueFrameOnRebase,
  });

  // The detail cascades' north carry is dropped.
  const NoNorthCarry = await mutantPrimitive([
    [
      "    phase[i + 1] = wrapUnitPhase(phase[i + 1] + offN / length);\n",
      "    phase[i + 1] = phase[i + 1];\n",
    ],
  ]);
  await rejectsAssert(() =>
    north45("mutant: no detail-cascade north carry", {
      PrimitiveClass: NoNorthCarry,
    }),
  );

  // Cascade 0's north carry is dropped.
  const NoZeroNorthCarry = await mutantPrimitive([
    [
      "      this._phaseOffsetY = wrapUnitPhase(this._phaseOffsetY + offN / L);\n",
      "",
    ],
  ]);
  await rejectsAssert(() =>
    north45("mutant: no cascade-0 north carry", {
      PrimitiveClass: NoZeroNorthCarry,
    }),
  );

  // The renderer uploads zero for the two north offsets.
  let northBytesMutated = 0;
  const noNorthBytes = (file, text) => {
    if (!file.endsWith("WebGPUOceanRenderer.ts")) {
      return text;
    }
    let out = text;
    for (const index of [73, 75]) {
      const from = `od[${index}] = cascadeUv?.[${index - 72}] ?? 0.0;`;
      assert.equal(
        out.split(from).length,
        2,
        `od[${index}] anchor present once`,
      );
      out = out.replace(from, `od[${index}] = 0.0;`);
    }
    northBytesMutated += 1;
    return out;
  };
  await rejectsAssert(() =>
    north45("mutant: od[73] and od[75] zeroed", {
      rendererOptions: { transform: noNorthBytes },
    }),
  );
  assert.ok(
    northBytesMutated >= 1,
    "the north-bytes mutant reached the renderer",
  );

  // The shader drops the .y and .w terms of the detail offsets.
  const noNorthTerms = mutateOrFail(
    SURFACE_WGSL,
    (s) =>
      s.replace(
        "planeM / l1 + ocean.cascadeUvOffsets.xy, planeM / l2 + ocean.cascadeUvOffsets.zw",
        "planeM / l1 + vec2<f32>(ocean.cascadeUvOffsets.x, 0.0), planeM / l2 + vec2<f32>(ocean.cascadeUvOffsets.z, 0.0)",
      ),
    "detail offsets without .y and .w",
  );
  await rejectsAssert(() =>
    north45("mutant: shader .y and .w terms zeroed", {
      wgslText: noNorthTerms,
    }),
  );

  // A jump beyond the carry transports the old frame instead of taking the
  // true frame at the new ground point.
  const JumpTransports = await mutantPrimitive([
    [
      "    if (carried) {\n      transportAnchorEast(this, previousEast);\n",
      "    if (true) {\n      transportAnchorEast(this, previousEast);\n",
    ],
  ]);
  throwsAssert(
    () => assertFrameRule(JumpTransports),
    /^jump beyond the carry: the patch \w+ axis is off/,
  );

  // A jump beyond the carry keeps every phase.
  const JumpKeepsPhases = await mutantPrimitive([
    [
      "      this._phaseOffsetX = 0.0;\n      this._phaseOffsetY = 0.0;\n      this._cascadePhaseOffsets.fill(0.0);\n",
      "",
    ],
  ]);
  throwsAssert(
    () => assertFrameRule(JumpKeepsPhases),
    /^jump beyond the carry: every cascade phase and offset is 0/,
  );

  // The first frame (and the first after a reset) transports whatever east
  // the primitive last held.
  const ESTABLISH_TRANSPORTS = [
    "  if (!defined(this._a0)) {\n    establishAnchorBasis(this, subpoint, ellipsoid);\n",
    "  if (!defined(this._a0)) {\n" +
      "    const heldEast = Cartesian3.clone(this._a0East, scratchPreviousEast);\n" +
      "    establishAnchorBasis(this, subpoint, ellipsoid);\n" +
      "    transportAnchorEast(this, heldEast);\n",
  ];
  const EstablishTransports = await mutantPrimitive([ESTABLISH_TRANSPORTS]);
  throwsAssert(
    () => assertFrameRule(EstablishTransports),
    /^first frame after resetAnchor: the patch \w+ axis is off/,
  );

  // The same on the very first frame, from a primitive that starts with an
  // east axis of (1, 0, 0) instead of none.
  const FirstFrameTransports = await mutantPrimitive([
    [
      "  this._a0East = new Cartesian3();\n",
      "  this._a0East = new Cartesian3(1.0, 0.0, 0.0);\n",
    ],
    ESTABLISH_TRANSPORTS,
  ]);
  throwsAssert(
    () => assertFrameRule(FirstFrameTransports),
    /^first frame: the patch \w+ axis is off/,
  );
});
