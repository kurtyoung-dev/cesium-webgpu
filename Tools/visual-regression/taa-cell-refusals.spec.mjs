// taa-cell-refusals.spec.mjs: the TAA cell's camera step, frame-number pin and dials refuse bad values before a browser, and run as written on a fake page.
//
// @purpose Node spec of lib/camera-motion-steps.mjs, lib/frame-number-pin.mjs, lib/taa-dials.mjs, lib/landing-polyline-dial.mjs, lib/landing-quad-dial.mjs and their use by lib/frame-sequence-steps.mjs and the landing stage: one table of bad values, each refused in Node (by its validator and, through the rig, as the stage's `rig-dial-unsupported`) before any browser starts; the pure pose of every frame of a yaw and a translation; and `runFrameSequence` on a fake page placing one pose per frame from the origin, pinning the scene frame number of its first frame, not stopping before the motion's last frame, capturing from a frame index and carrying the frame digest; plus `pageApplyTaaDials` on fake WebGPU and WebGL scenes (with the scene quality preset dial: set through the scene's setter before the TAA and FXAA dials, read back with the scene's settings recorded and not judged, null setting nothing, its domain and its msaaSamples refusal, and its four cells staged), and the stage extension building the polylines and the control's flat quads (one opaque, flat, synchronous primitive of walls) on a fake namespace.
// @status ACTIVE
//
// THE FAKE PAGE runs each page function in this process with a fake viewer:
// a scene whose `render` adds one to its frame number (read back through
// `getDebugSnapshot`), whose camera records every `setView`, and whose pending
// pipeline count is 0. The placement's math is the engine's own Core classes
// (fixtures/camera-steps-engine-barrel.mjs). Nothing here is the engine's
// renderer.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import {
  cameraMotionPose,
  cameraMotionViolations,
} from "./lib/camera-motion-steps.mjs";
import {
  frameNumberStop,
  startFrameNumberViolations,
} from "./lib/frame-number-pin.mjs";
import {
  frameSequenceViolations,
  runFrameSequence,
} from "./lib/frame-sequence-steps.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import { applyAfterStage } from "./lib/landing-stage-extensions.mjs";
import { polylineDialViolations } from "./lib/landing-polyline-dial.mjs";
import { quadDialViolations } from "./lib/landing-quad-dial.mjs";
import { TAA_CELLS, TAA_FLAT_QUADS } from "./lib/landing-taa-cells.mjs";
import { QUALITY_PRESET_CELLS } from "./lib/landing-quality-preset-cells.mjs";
import { LANDING_CELLS, rigForPage } from "./lib/landing-cell-table.mjs";
import { loadRigs } from "./lib/rig-registry.mjs";
import {
  SCENE_QUALITY_PRESETS,
  SCENE_QUALITY_PRESET_DIAL,
  TAA_NEGATIVE_CONTROL_DIAL,
  TAA_NEGATIVE_CONTROL_RIG,
  pageApplyTaaDials,
  taaDialViolations,
} from "./lib/taa-dials.mjs";
import rig from "./rigs/taa-sky-bars.mjs";
import controlRig from "./rigs/taa-sky-bars-control.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const BARREL_URL = pathToFileURL(
  path.join(here, "fixtures", "camera-steps-engine-barrel.mjs"),
).href;
enableEngineTsResolution();
const C = await import(BARREL_URL);

const YAW = Object.freeze({
  mode: "yaw",
  fromFrame: 2,
  frames: 3,
  radiansPerFrame: 0.004,
});
const goodSequence = (extra = {}) => ({
  startFrameNumber: 600,
  changes: [],
  captureFrom: "start",
  afterResolvedFrames: 0,
  maxFrames: 5,
  settleReads: 1,
  digest: true,
  cameraMotion: YAW,
  ...extra,
});

// Every row: a bad value and the words its refusal must carry. `sequence`
// rows go through frameSequenceViolations and, as the rig's frameSequence,
// through the stage; `dials` rows through the stage only.
const BAD = [
  {
    name: "a camera motion with no mode",
    sequence: {
      cameraMotion: { fromFrame: 0, frames: 2, radiansPerFrame: 0.01 },
    },
    says: "cameraMotion.mode must be one of yaw, translate",
  },
  {
    name: "a yaw of zero",
    sequence: { cameraMotion: { ...YAW, radiansPerFrame: 0 } },
    says: "radiansPerFrame must be a finite non-zero number",
  },
  {
    name: "a yaw too large",
    sequence: { cameraMotion: { ...YAW, radiansPerFrame: 0.2 } },
    says: "|r| <= 0.05",
  },
  {
    name: "a yaw that is not a number",
    sequence: { cameraMotion: { ...YAW, radiansPerFrame: "0.01" } },
    says: "radiansPerFrame",
  },
  {
    name: "a translation along no axis",
    sequence: {
      cameraMotion: {
        mode: "translate",
        fromFrame: 0,
        frames: 2,
        metresPerFrame: { east: 0 },
      },
    },
    says: "moves along no axis",
  },
  {
    name: "a translation along an unknown axis",
    sequence: {
      cameraMotion: {
        mode: "translate",
        fromFrame: 0,
        frames: 2,
        metresPerFrame: { west: 10 },
      },
    },
    says: "metresPerFrame.west is not an axis",
  },
  {
    name: "a translation with a yaw",
    sequence: {
      cameraMotion: {
        mode: "translate",
        fromFrame: 0,
        frames: 2,
        metresPerFrame: { east: 10 },
        radiansPerFrame: 0.01,
      },
    },
    says: "radiansPerFrame applies to mode yaw only",
  },
  {
    name: "a motion that ends past maxFrames",
    sequence: { cameraMotion: { ...YAW, fromFrame: 3, frames: 3 } },
    says: "not below maxFrames 5",
  },
  {
    name: "a motion of no frames",
    sequence: { cameraMotion: { ...YAW, frames: 0 } },
    says: "frames must be an integer >= 1",
  },
  {
    name: "a motion field the piece does not know",
    sequence: { cameraMotion: { ...YAW, speed: 2 } },
    says: "cameraMotion.speed is not a cameraMotion field",
  },
  {
    name: "a motion origin without a height",
    sequence: { cameraMotion: { ...YAW, origin: { lon: 0, lat: 0 } } },
    says: "origin.height must be a finite number",
  },
  {
    name: "a start frame number of 0",
    sequence: { startFrameNumber: 0 },
    says: "startFrameNumber must be an integer in 1..",
  },
  {
    name: "a start frame number that is not an integer",
    sequence: { startFrameNumber: 600.5 },
    says: "startFrameNumber must be an integer",
  },
  {
    name: "a capture start past maxFrames",
    sequence: { captureFrom: { frame: 5 } },
    says: "captureFrom {frame}",
  },
  {
    name: "a digest that is not a boolean",
    sequence: { digest: "yes" },
    says: "digest must be a boolean",
  },
  {
    name: "taaEnabled not a boolean",
    dials: { taaEnabled: 1 },
    says: "taaEnabled=1",
  },
  {
    name: "fxaaEnabled not a boolean",
    dials: { fxaaEnabled: "off" },
    says: 'fxaaEnabled="off"',
  },
  {
    name: "a blend weight of 0",
    dials: { taaEnabled: true, taaBlendWeightNegativeControl: 0 },
    says: "taaBlendWeightNegativeControl=0",
  },
  {
    name: "a blend weight above 1",
    dials: { taaEnabled: true, taaBlendWeightNegativeControl: 1.5 },
    says: "taaBlendWeightNegativeControl=1.5",
  },
  {
    name: "a blend weight without TAA on",
    dials: { taaEnabled: false, taaBlendWeightNegativeControl: 0.1 },
    says: "needs taaEnabled: true",
  },
  {
    name: "a polyline of one point",
    dials: {
      polylines: [
        { ...rig.dials.polylines[0], positionsDegreesHeights: [0, 0, 0] },
      ],
    },
    says: "positionsDegreesHeights must be finite",
  },
  {
    name: "a polyline of no width",
    dials: { polylines: [{ ...rig.dials.polylines[0], width: 0 }] },
    says: "width must be a positive number",
  },
  {
    name: "a flat quad that is not opaque",
    dials: { flatQuads: [{ ...TAA_FLAT_QUADS[0], color: [0, 1, 0, 0.5] }] },
    says: "alpha 1 (opaque)",
  },
  {
    name: "a flat quad whose west point is east of its east point",
    dials: {
      flatQuads: [
        { ...TAA_FLAT_QUADS[0], positionsDegrees: [0.02, 0.36, 0.01, 0.36] },
      ],
    },
    says: "the west point west of the east",
  },
  {
    name: "a flat quad on two latitudes",
    dials: {
      flatQuads: [
        { ...TAA_FLAT_QUADS[0], positionsDegrees: [0.01, 0.36, 0.02, 0.37] },
      ],
    },
    says: "one latitude",
  },
  {
    name: "a flat quad with no height span",
    dials: {
      flatQuads: [{ ...TAA_FLAT_QUADS[0], maximumHeight: 1000 }],
    },
    says: "the minimum below the maximum",
  },
  {
    name: "two flat quads of one name",
    dials: { flatQuads: [TAA_FLAT_QUADS[0], TAA_FLAT_QUADS[0]] },
    says: "unique non-empty string",
  },
  {
    name: "a scene quality preset the engine does not have",
    dials: { sceneQualityPreset: "extreme" },
    says: 'sceneQualityPreset="extreme"',
  },
  {
    name: "a scene quality preset beside the stage's own msaaSamples dial",
    dials: { sceneQualityPreset: "high", msaaSamples: 4 },
    says: "sceneQualityPreset writes msaaSamples",
  },
];

for (const row of BAD) {
  test(`refused before a browser: ${row.name}`, () => {
    if (row.sequence !== undefined) {
      const violations = frameSequenceViolations(goodSequence(row.sequence));
      assert.ok(
        violations.some((v) => v.includes(row.says)),
        `frameSequenceViolations names "${row.says}": ${JSON.stringify(violations)}`,
      );
    }
    const dials =
      row.sequence !== undefined
        ? { ...rig.dials, frameSequence: goodSequence(row.sequence) }
        : { ...rig.dials, ...row.dials };
    assert.throws(
      () => landingStagePayload({ ...rig, dials }),
      (error) =>
        error.reason === "rig-dial-unsupported" &&
        error.message.includes(row.says),
      `the stage refuses with rig-dial-unsupported naming "${row.says}"`,
    );
  });
}

test("every TAA page the cells plan passes every validator: the table is not refused", async () => {
  const rigs = new Map((await loadRigs()).map((r) => [r.id, r]));
  for (const [cell, row] of Object.entries(TAA_CELLS)) {
    for (const page of Object.keys(row.variants)) {
      const staged = rigForPage(rigs.get(row.rig), { cell, page });
      assert.deepEqual(
        frameSequenceViolations(staged.dials.frameSequence),
        [],
        `${cell} ${page}`,
      );
      assert.deepEqual(
        taaDialViolations(staged.dials, { rigId: staged.id }),
        [],
        `${cell} ${page}`,
      );
      assert.deepEqual(
        polylineDialViolations(staged.dials.polylines),
        [],
        `${cell} ${page}`,
      );
      if (staged.dials.flatQuads !== undefined) {
        assert.deepEqual(
          quadDialViolations(staged.dials.flatQuads),
          [],
          `${cell} ${page}`,
        );
      }
      assert.doesNotThrow(() => landingStagePayload(staged), `${cell} ${page}`);
    }
  }
  assert.deepEqual(cameraMotionViolations(YAW, { maxFrames: 5 }), []);
  assert.deepEqual(startFrameNumberViolations(600), []);
});

test("the pose of each frame comes from the origin: the origin before the motion, then one step per frame, then held", () => {
  const origin = {
    lon: 1,
    lat: 2,
    height: 3,
    heading: 0.5,
    pitch: -0.1,
    roll: 0,
  };
  const headings = [0, 1, 2, 3, 4, 5, 6].map(
    (i) => cameraMotionPose(YAW, origin, i).orientation.heading,
  );
  assert.deepEqual(
    headings.map((h) => Number((h - 0.5).toFixed(6))),
    [0, 0, 0.004, 0.008, 0.012, 0.012, 0.012],
  );
  const move = {
    mode: "translate",
    fromFrame: 1,
    frames: 2,
    metresPerFrame: { east: 160, up: -5 },
  };
  assert.deepEqual(cameraMotionPose(move, origin, 0).offset, {
    east: 0,
    north: 0,
    up: 0,
  });
  assert.deepEqual(cameraMotionPose(move, origin, 2).offset, {
    east: 320,
    north: 0,
    up: -10,
  });
  assert.deepEqual(cameraMotionPose(move, origin, 9).offset, {
    east: 320,
    north: 0,
    up: -10,
  });
  assert.equal(cameraMotionPose(move, origin, 9).orientation.heading, 0.5);
});

/** A fake viewer whose render adds one to the frame number. */
function fakeWorld({ frameNumber = 100, rendererType = "webgpu" } = {}) {
  let number = frameNumber;
  let clock = 1000;
  const views = [];
  let position = null;
  const scene = {
    taaEnabled: false,
    postProcessStages: { fxaa: { enabled: true } },
    context: {
      rendererType,
      isWebGPU: rendererType === "webgpu",
      getRendererStatistics: () => ({
        pipelineCache: { pending: 0, created: 3 },
      }),
    },
    camera: {
      setView(view) {
        views.push({
          heading: view.orientation.heading,
          destination: view.destination,
        });
        position = view.destination;
      },
      get positionWC() {
        return position;
      },
    },
    getDebugSnapshot: () => ({ scene: { frameNumber: number } }),
    initializeFrame() {},
    render() {
      number++;
      // A second of page time a frame: the water path's 1,500 ms settle is met
      // on the second or third frame, before the motion's last.
      clock += 1000;
    },
  };
  return {
    viewer: { scene, clock: { currentTime: {} } },
    views,
    now: () => clock,
    frameNumber: () => number,
  };
}

function fakePage(world) {
  return {
    async evaluate(fn, arg) {
      const saved = {
        viewer: globalThis.viewer,
        raf: globalThis.requestAnimationFrame,
        perf: Object.getOwnPropertyDescriptor(globalThis, "performance"),
      };
      globalThis.viewer = world.viewer;
      globalThis.requestAnimationFrame = (resolve) => resolve();
      Object.defineProperty(globalThis, "performance", {
        value: { now: () => world.now() },
        configurable: true,
        writable: true,
      });
      try {
        // Serialised as page.evaluate serialises it: the source, no closure;
        // a string is an expression, evaluated as the page evaluates one.
        if (typeof fn === "string") {
          // eslint-disable-next-line no-new-func
          const expression = new Function(`return (${fn});`);
          return JSON.parse(JSON.stringify(await expression()));
        }
        // eslint-disable-next-line no-new-func
        const revived = new Function(`return (${fn.toString()});`)();
        return JSON.parse(JSON.stringify(await revived(arg)));
      } finally {
        globalThis.viewer = saved.viewer;
        globalThis.requestAnimationFrame = saved.raf;
        Object.defineProperty(globalThis, "performance", saved.perf);
      }
    },
  };
}

test("runFrameSequence with the camera step and the pin: one pose per frame, the first frame under the target, the digest on the page's capture", async () => {
  const world = fakeWorld({ frameNumber: 120 });
  const shots = [];
  const capture = async (name) => {
    const shot = {
      name,
      path: `/fake/${name}.png`,
      sha256: `sha-${name}`,
      frame: world.frameNumber(),
    };
    shots.push(shot);
    return shot;
  };
  const staged = {
    camera: { lon: 0, lat: 0, height: 10000, heading: 0, pitch: 0, roll: 0 },
    dials: { frameSequence: goodSequence({ captureFrom: { frame: 1 } }) },
  };
  const record = await runFrameSequence({
    page: fakePage(world),
    rig: staged,
    capture,
    base: "t",
    moduleUrl: BARREL_URL,
  });
  // The pin: 479 frames from 120 to 599, so the first frame drew under 600.
  assert.equal(record.frameNumber?.pinned, true);
  assert.equal(record.frameNumber?.before, 120);
  assert.equal(record.frameNumber?.rendered, 479);
  assert.equal(record.frameNumber?.start, 600);
  assert.equal(record.frameNumber?.end, 604);
  assert.equal(
    frameNumberStop(record.frameNumber, { frames: 5, target: 600 }),
    null,
  );
  // Five frames although the pipelines read 0 from the start: the motion's
  // last frame (index 4) is the earliest the sequence may stop.
  assert.equal(record.frames.length, 5);
  assert.deepEqual(
    record.frames.map((f) => f.motionStep),
    [0, 0, 1, 2, 3],
  );
  // The origin, then one placement before every frame, each from the origin.
  assert.deepEqual(
    world.views.map((v) => Number(v.heading.toFixed(6))),
    [0, 0, 0, 0.004, 0.008, 0.012],
  );
  const first = world.views[0].destination;
  for (const view of world.views) {
    assert.equal(
      C.Cartesian3.equals(view.destination, first),
      true,
      "a yaw never moves the camera",
    );
  }
  // captureFrom {frame: 1}: frames 1 to 4 captured, frame 0 not.
  assert.deepEqual(
    record.frames.map((f) => f.capture !== null),
    [false, true, true, true, true],
  );
  assert.deepEqual(shots.at(-1).sequence, [
    "sha-t-f0001",
    "sha-t-f0002",
    "sha-t-f0003",
    "sha-t-f0004",
  ]);
});

test("the pin refuses a page already past its target, and the record says why", async () => {
  const world = fakeWorld({ frameNumber: 900 });
  const record = await runFrameSequence({
    page: fakePage(world),
    rig: {
      camera: { lon: 0, lat: 0, height: 10000 },
      dials: { frameSequence: goodSequence() },
    },
    capture: async (name) => ({ name, path: `/fake/${name}`, sha256: name }),
    base: "t",
    moduleUrl: BARREL_URL,
  });
  assert.equal(record.frameNumber?.pinned, false);
  assert.match(record.frameNumber?.reason, /already at frame 900/);
  assert.match(
    frameNumberStop(record.frameNumber, { frames: 5, target: 600 }),
    /^frame-number-unpinned/,
  );
});

test("the TAA dials on a fake WebGPU and a fake WebGL scene: the scene switches read back, the control dial only where the effect exists", async () => {
  const gpu = fakeWorld({ rendererType: "webgpu" });
  const effect = { blendWeight: 0.1, enabled: true };
  // The first frame drawn with TAA on adds the effect, as the engine does.
  const render = gpu.viewer.scene.render;
  gpu.viewer.scene.render = () => {
    render();
    if (gpu.viewer.scene.taaEnabled) {
      gpu.viewer.scene._alternateSceneRenderer = {
        _postProcess: { taaEffect: effect },
      };
    }
  };
  const answer = await fakePage(gpu).evaluate(pageApplyTaaDials, {
    dials: {
      taaEnabled: true,
      fxaaEnabled: false,
      taaBlendWeightNegativeControl: 0.03,
    },
  });
  assert.deepEqual(answer.notApplied, []);
  assert.equal(answer.dials.taaEnabled.observed, true);
  assert.equal(answer.dials.fxaaEnabled.observed, false);
  assert.equal(answer.dials.taaBlendWeightNegativeControl.observed, 0.03);
  assert.equal(answer.dials.taaBlendWeightNegativeControl.engineDefault, 0.1);
  assert.equal(answer.dials.taaBlendWeightNegativeControl.drewFrames, 1);
  assert.equal(effect.blendWeight, 0.03);

  const gl = fakeWorld({ rendererType: "webgl" });
  const glAnswer = await fakePage(gl).evaluate(pageApplyTaaDials, {
    dials: { taaEnabled: true, taaBlendWeightNegativeControl: 0.03 },
  });
  assert.deepEqual(glAnswer.notApplied, []);
  assert.equal(
    glAnswer.dials.taaBlendWeightNegativeControl.observed,
    "not-applicable",
  );

  // A WebGPU scene where no effect appears: the control dial does not apply.
  const none = fakeWorld({ rendererType: "webgpu" });
  const noneAnswer = await fakePage(none).evaluate(pageApplyTaaDials, {
    dials: { taaEnabled: true, taaBlendWeightNegativeControl: 0.03 },
  });
  assert.deepEqual(noneAnswer.notApplied, ["taaBlendWeightNegativeControl"]);
  assert.match(
    noneAnswer.dials.taaBlendWeightNegativeControl.reason,
    /no TAA effect/,
  );
});

test("the stage extension builds the rig's polylines and applies its TAA dials after the stage, each read back into the stage's dials", async () => {
  // A module standing in for the Cesium namespace the polyline stage needs.
  const NAMESPACE = `data:text/javascript,${encodeURIComponent(
    [
      "export class PolylineCollection { constructor() { this.items = []; } add(p) { this.items.push(p); } }",
      "export class BufferPolylineCollection { add() {} }",
      "export class BufferPolylineMaterial {}",
      "export class Color { constructor(...c) { this.c = c; } }",
      "export const Material = { fromType: () => ({}) };",
      "export const Cartesian3 = { fromDegreesArrayHeights: (a) => a };",
    ].join("\n"),
  )}`;
  const world = fakeWorld({ rendererType: "webgpu" });
  const added = [];
  world.viewer.scene.primitives = { add: (c) => added.push(c), remove() {} };
  const staged = { dials: {}, notApplied: [] };
  const payload = landingStagePayload(
    rigForPage(rig, { cell: "E-TAA-yaw", page: "on-p603" }),
  );
  await applyAfterStage(
    fakePage(world),
    { ...payload, moduleUrl: NAMESPACE },
    staged,
    null,
  );
  assert.equal(added.length, 1, "one PolylineCollection");
  assert.equal(staged.dials.polylines?.applied, true);
  assert.deepEqual(staged.dials.polylines?.observed?.names, [
    "bar-a",
    "bar-b",
    "bar-c",
    "bar-d",
    "bar-e",
    "bar-f",
  ]);
  assert.equal(staged.dials.taaEnabled?.applied, true);
  assert.equal(staged.dials.taaEnabled?.observed, true);
  assert.equal(staged.dials.fxaaEnabled?.observed, false);
  assert.deepEqual(staged.notApplied, []);
  assert.equal(world.viewer.scene.taaEnabled, true);
});

test("the stage extension builds the control's flat quads after its polylines: one opaque, flat, synchronous primitive of one wall per quad, read back", async () => {
  // A module standing in for the Cesium namespace the two stages need; it
  // records what the quad stage asks of it.
  const NAMESPACE = `data:text/javascript,${encodeURIComponent(
    [
      "export const seen = globalThis.__quadSeen = { walls: [], appearances: [], primitives: [] };",
      "export class PolylineCollection { constructor() { this.items = []; } add(p) { this.items.push(p); } }",
      "export class BufferPolylineCollection { add() {} }",
      "export class BufferPolylineMaterial {}",
      "export class Color { constructor(...c) { this.c = c; } }",
      "export const Material = { fromType: () => ({}) };",
      "export const Cartesian3 = { fromDegreesArrayHeights: (a) => a, fromDegreesArray: (a) => a };",
      "export class GeometryInstance { constructor(o) { Object.assign(this, o); } }",
      "export const WallGeometry = { fromConstantHeights: (o) => { seen.walls.push(o); return o; } };",
      "export class PerInstanceColorAppearance { constructor(o) { seen.appearances.push(o); } static FLAT_VERTEX_FORMAT = 'position-only'; }",
      "export const ColorGeometryInstanceAttribute = { fromColor: (c) => c };",
      "export class Primitive { constructor(o) { seen.primitives.push(o); Object.assign(this, o); } }",
    ].join("\n"),
  )}`;
  const world = fakeWorld({ rendererType: "webgpu" });
  const added = [];
  world.viewer.scene.primitives = {
    add: (c) => {
      added.push(c);
      return c;
    },
    remove() {},
  };
  const staged = { dials: {}, notApplied: [] };
  const payload = landingStagePayload(
    rigForPage(controlRig, { cell: "E-TAA-control", page: "quad-p603" }),
  );
  assert.deepEqual(payload.flatQuads, TAA_FLAT_QUADS);
  await applyAfterStage(
    fakePage(world),
    { ...payload, moduleUrl: NAMESPACE },
    staged,
    null,
  );
  const seen = globalThis.__quadSeen;
  assert.equal(
    added.length,
    2,
    "the polylines' collection, then the quads' primitive",
  );
  assert.equal(staged.dials.flatQuads?.applied, true);
  assert.deepEqual(
    staged.dials.flatQuads?.observed?.names,
    TAA_FLAT_QUADS.map((q) => q.name),
  );
  assert.equal(seen.primitives.length, 1);
  assert.equal(seen.primitives[0].asynchronous, false);
  assert.equal(
    seen.primitives[0].geometryInstances.length,
    TAA_FLAT_QUADS.length,
  );
  assert.deepEqual(seen.appearances, [{ flat: true, translucent: false }]);
  assert.equal(seen.walls.length, TAA_FLAT_QUADS.length);
  seen.walls.forEach((wall, i) => {
    assert.deepEqual(wall.positions, TAA_FLAT_QUADS[i].positionsDegrees);
    assert.equal(wall.minimumHeight, TAA_FLAT_QUADS[i].minimumHeight);
    assert.equal(wall.maximumHeight, TAA_FLAT_QUADS[i].maximumHeight);
    assert.equal(wall.vertexFormat, "position-only");
  });
  assert.deepEqual(staged.notApplied, []);
  delete globalThis.__quadSeen;
});

test("the negative-control dial is the control's only: no rig declares it, no cell but E-TAA-control lays it, and the stage refuses it on every stageable rig but the control's", async () => {
  const rigs = await loadRigs();
  const byId = new Map(rigs.map((r) => [r.id, r]));
  assert.ok(
    byId.has(TAA_NEGATIVE_CONTROL_RIG),
    "the control's rig is registered",
  );
  let refusedOn = 0;
  for (const registered of rigs) {
    assert.equal(
      registered.dials?.[TAA_NEGATIVE_CONTROL_DIAL],
      undefined,
      `rig ${registered.id} declares the negative-control dial`,
    );
    let stageable = true;
    try {
      landingStagePayload(registered);
    } catch {
      stageable = false;
    }
    if (!stageable) {
      continue;
    }
    const withDial = {
      ...registered,
      dials: {
        ...registered.dials,
        taaEnabled: true,
        [TAA_NEGATIVE_CONTROL_DIAL]: 0.1,
      },
    };
    if (registered.id === TAA_NEGATIVE_CONTROL_RIG) {
      assert.doesNotThrow(() => landingStagePayload(withDial), registered.id);
      continue;
    }
    assert.throws(
      () => landingStagePayload(withDial),
      (error) =>
        error.reason === "rig-dial-unsupported" &&
        error.message.includes("negative control's only"),
      `rig ${registered.id} accepts the negative-control dial`,
    );
    refusedOn++;
  }
  assert.ok(refusedOn > 100, `the stage refused the dial on ${refusedOn} rigs`);
  let laidBy = 0;
  for (const [cell, row] of Object.entries(LANDING_CELLS)) {
    const pages = row.variants ? Object.keys(row.variants) : ["scene"];
    for (const page of pages) {
      const staged = rigForPage(byId.get(row.rig), { cell, page });
      if (staged?.dials?.[TAA_NEGATIVE_CONTROL_DIAL] === undefined) {
        continue;
      }
      assert.equal(cell, "E-TAA-control", `${cell} ${page} lays the dial`);
      assert.equal(staged.id, TAA_NEGATIVE_CONTROL_RIG, `${cell} ${page}`);
      laidBy++;
    }
  }
  assert.equal(laidBy, 9, "the control's nine blend-weight pages lay the dial");
});

// THE SCENE QUALITY PRESET DIAL. A fake scene whose `qualityPreset` accessor
// stands in for the engine's setter: it records each value it is given and
// writes the settings a preset table writes, so the order of the page
// function and what it reads back are observable without the engine.

/** A fake world whose scene has a quality preset setter and a globe. */
function presetWorld({ turnsTaaOn = true } = {}) {
  const world = fakeWorld({ rendererType: "webgpu" });
  const scene = world.viewer.scene;
  const calls = [];
  let volumetricReads = 0;
  const volumetric = { cloudVolumetricQuality: "auto" };
  scene.msaaSamples = 1;
  scene.context.reverseZ = false;
  scene.globe = {
    maximumScreenSpaceError: 2,
    atmosphericConditions: { volumetricFog: { quality: "auto" } },
    defaultCloudCollection: {
      // The engine creates the block on this read; the fake counts reads.
      get volumetric() {
        volumetricReads++;
        return volumetric;
      },
    },
  };
  let preset = "custom";
  Object.defineProperty(scene, "qualityPreset", {
    configurable: true,
    enumerable: true,
    get: () => preset,
    set(value) {
      calls.push(value);
      preset = value ?? "custom";
      if (preset === "custom") {
        return;
      }
      scene.postProcessStages.fxaa.enabled = true;
      scene.msaaSamples = 4;
      scene.globe.maximumScreenSpaceError = 1.5;
      scene.globe.defaultCloudCollection.volumetric.cloudVolumetricQuality =
        "high";
      if (turnsTaaOn) {
        scene.taaEnabled = true;
        scene.globe.atmosphericConditions.volumetricFog.quality = "high";
      } else {
        // A table that writes a field nothing reads, as before the fix.
        scene._taaEnabled = true;
      }
    },
  });
  return { world, scene, calls, volumetricReads: () => volumetricReads };
}

test("the scene quality preset dial sets scene.qualityPreset through its setter before the TAA and FXAA dials, reads the preset back and records what the scene holds after it", async () => {
  const { world, scene, calls } = presetWorld();
  const answer = await fakePage(world).evaluate(pageApplyTaaDials, {
    dials: { [SCENE_QUALITY_PRESET_DIAL]: "high", fxaaEnabled: false },
  });
  assert.deepEqual(calls, ["high"], "the setter took the preset once");
  assert.deepEqual(answer.notApplied, []);
  const entry = answer.dials[SCENE_QUALITY_PRESET_DIAL];
  assert.equal(entry.applied, true);
  assert.equal(entry.observed, "high");
  assert.deepEqual(entry.profile, {
    taaEnabled: true,
    msaaSamples: 4,
    fxaaEnabled: true,
    contextReverseZ: false,
    globeMaximumScreenSpaceError: 1.5,
    volumetricFogQuality: "high",
    cloudVolumetricQuality: "high",
  });
  // The FXAA dial ran after the preset, so the rig's FXAA setting holds.
  assert.equal(answer.dials.fxaaEnabled.observed, false);
  assert.equal(scene.postProcessStages.fxaa.enabled, false);
});

test("a tree whose preset leaves TAA off still applies the dial: the profile is recorded, not judged, so its page is not NOT RUN", async () => {
  const { world } = presetWorld({ turnsTaaOn: false });
  const answer = await fakePage(world).evaluate(pageApplyTaaDials, {
    dials: { [SCENE_QUALITY_PRESET_DIAL]: "high" },
  });
  assert.deepEqual(answer.notApplied, []);
  const { profile } = answer.dials[SCENE_QUALITY_PRESET_DIAL];
  assert.equal(profile.taaEnabled, false);
  assert.equal(profile.volumetricFogQuality, "auto");
  assert.equal(profile.msaaSamples, 4);
});

test("a null preset sets nothing: the setter is never called and the cloud block is never read", async () => {
  const { world, calls, volumetricReads } = presetWorld();
  const answer = await fakePage(world).evaluate(pageApplyTaaDials, {
    dials: { [SCENE_QUALITY_PRESET_DIAL]: null },
  });
  assert.deepEqual(calls, []);
  assert.equal(volumetricReads(), 0);
  assert.deepEqual(answer.notApplied, []);
  const entry = answer.dials[SCENE_QUALITY_PRESET_DIAL];
  assert.equal(entry.applied, true);
  assert.equal(entry.observed, "custom");
  assert.match(entry.reason, /sets no preset/);
  assert.equal(entry.profile.taaEnabled, false);
  assert.equal(entry.profile.msaaSamples, 1);
  assert.match(entry.profile.cloudVolumetricQuality, /not read/);
});

test("a tree without scene.qualityPreset reads the preset dial not applied, with the reason", async () => {
  const answer = await fakePage(fakeWorld()).evaluate(pageApplyTaaDials, {
    dials: { [SCENE_QUALITY_PRESET_DIAL]: "high" },
  });
  assert.deepEqual(answer.notApplied, [SCENE_QUALITY_PRESET_DIAL]);
  assert.match(
    answer.dials[SCENE_QUALITY_PRESET_DIAL].reason,
    /qualityPreset is not a property here/,
  );
});

test("the preset names are the engine's own QUALITY_PRESETS", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    path.join(
      here,
      "..",
      "..",
      "packages",
      "engine",
      "Source",
      "Scene",
      "QualityPreset.ts",
    ),
    "utf8",
  );
  const list = /QUALITY_PRESETS[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\]/.exec(
    source,
  );
  assert.ok(list, "QualityPreset.ts declares QUALITY_PRESETS");
  const names = [...list[1].matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...SCENE_QUALITY_PRESETS], names);
});

test("the quality-preset cells: four poses on both renderers, a control page that sets no preset, a high page that stages the rig and, at the default view, an ultra page; none refused", async () => {
  const rigs = new Map((await loadRigs()).map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(QUALITY_PRESET_CELLS), [
    "E-QP-default",
    "E-QP-orbit",
    "E-QP-flight",
    "E-QP-ground",
  ]);
  for (const [cell, row] of Object.entries(QUALITY_PRESET_CELLS)) {
    assert.equal(LANDING_CELLS[cell], row, `${cell} is in the landing table`);
    const rig = rigs.get(row.rig);
    assert.ok(rig, `${cell}: rig ${row.rig} is registered`);
    assert.deepEqual([...rig.renderers].sort(), ["webgl", "webgpu"], cell);
    assert.deepEqual(Object.keys(rig.dials), [SCENE_QUALITY_PRESET_DIAL], cell);
    assert.equal(rig.dials[SCENE_QUALITY_PRESET_DIAL], "high", cell);
    const pages =
      cell === "E-QP-default"
        ? ["control", "high", "ultra"]
        : ["control", "high"];
    assert.deepEqual(Object.keys(row.variants), pages, cell);
    assert.equal(row.controlPage, "control", cell);
    assert.notEqual(row.identity, true, cell);
    const control = rigForPage(rig, { cell, page: "control" });
    const high = rigForPage(rig, { cell, page: "high" });
    assert.equal(control.dials[SCENE_QUALITY_PRESET_DIAL], null, cell);
    assert.equal(high, rig, `${cell}: the high page stages the rig itself`);
    const staging = [control, high];
    if (pages.includes("ultra")) {
      const ultra = rigForPage(rig, { cell, page: "ultra" });
      assert.deepEqual(
        ultra.dials,
        { [SCENE_QUALITY_PRESET_DIAL]: "ultra" },
        cell,
      );
      assert.equal(ultra.camera, rig.camera, cell);
      assert.equal(ultra.clock, rig.clock, cell);
      staging.push(ultra);
    }
    for (const staged of staging) {
      assert.deepEqual(
        taaDialViolations(staged.dials, { rigId: staged.id }),
        [],
        `${cell} ${staged.dials[SCENE_QUALITY_PRESET_DIAL] ?? "control"}`,
      );
      assert.doesNotThrow(() => landingStagePayload(staged), cell);
    }
  }
  assert.equal(
    rigs.get("quality-preset-high-pinned").clock,
    rigs.get("default-3d-pinned").clock,
    "E-QP-default's rig is default-3d-pinned's instant",
  );
  assert.equal(rigs.get("quality-preset-high-pinned").camera, null);
});
