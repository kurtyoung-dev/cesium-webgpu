// frame-sequence-steps.spec.mjs - the frame-sequence step piece and its dials, against a fake page.
// @purpose Pin lib/frame-sequence-steps.mjs (the `frameSequence` validator, and the sequencing of `runFrameSequence` against a fake page whose render pipeline cache reports a scripted pending count and whose clock advances a set time per frame: when the water path's settle (lib/water-settle.mjs, wall-clock time from the last 0-pending read) is reached and each change applies, which frames are the window (settled false), the reference's second capture for the direct check, which frames are captured, what each frame's record carries, when the sequence stops) and lib/frame-sequence-dials.mjs (each dial's domain, and `pageApplySequenceDials` applying and reading back each dial on a fake viewer, a tree without the property reading `applied: false`), and the stage extension's use of both (lib/landing-stage-extensions.mjs: the stage dials split out and applied, a bad `frameSequence` refused as `rig-dial-unsupported` before a browser).
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.
//
// THE FAKE PAGE. `evaluate(fn, arg)` calls the page function in this process
// with `globalThis.viewer` a fake viewer: a scene whose `initializeFrame` and
// `render` count frames, whose context reports the pending count of a
// scripted cache (`pendingAt(frame)`, plus what a change requests), whose
// `performance.now()` advances `frameMs` per rendered frame (1,000 ms unless a
// test says otherwise: the 1,500 ms settle is then met on the third frame of a
// 0-pending run), and whose globe has the properties the dials set. Nothing
// here is the engine.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  FRAME_SEQUENCE_CHANGE_DIALS,
  FRAME_SEQUENCE_STAGE_DIALS,
  frameSequenceDialViolations,
  pageApplySequenceDials,
} from "./lib/frame-sequence-dials.mjs";
import {
  FRAME_SEQUENCE_DEFAULTS,
  frameSequenceViolations,
  runFrameSequence,
} from "./lib/frame-sequence-steps.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import { landingStagePayload } from "./lib/landing-cell-stage.mjs";
import {
  applyAfterStage,
  extensionPayload,
  splitExtensionDials,
} from "./lib/landing-stage-extensions.mjs";
import { SWITCH_CELLS } from "./lib/landing-switch-cells.mjs";
import { LANDING_CELLS, rigForPage } from "./lib/landing-cell-table.mjs";
import {
  CSM_AMORTIZE_CELL,
  CSM_AMORTIZE_FRAMES,
  CSM_AMORTIZE_RIG,
  CSM_AMORTIZE_SWITCH,
} from "./lib/landing-csm-amortize-cells.mjs";
import { loadRigs, rigById } from "./lib/rig-registry.mjs";
import { runCameraStepsPage } from "./lib/landing-water-proof-steps.mjs";
import { WATER_SETTLE_MS, WATER_STABILITY } from "./lib/water-settle.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STEPS_FILE = path.join(HERE, "lib", "frame-sequence-steps.mjs");
const DIALS_FILE = path.join(HERE, "lib", "frame-sequence-dials.mjs");

// ---------------------------------------------------------------------------
// The fake viewer and page
// ---------------------------------------------------------------------------

/**
 * A colour class with what the base colour dial reads of the engine's Color:
 * the four channels, `fromCssColorString` (`rgb(r,g,b)` and three names;
 * undefined for anything else, as the engine's), `equals` and
 * `toCssColorString`.
 */
class FakeColor {
  constructor(red, green, blue, alpha) {
    this.red = red;
    this.green = green;
    this.blue = blue;
    this.alpha = alpha;
  }

  static fromCssColorString(text) {
    const named = {
      red: [1, 0, 0, 1],
      blue: [0, 0, 1, 1],
      navy: [0, 0, 0.5, 1],
    };
    const rgb = /^rgb\((\d+),(\d+),(\d+)\)$/.exec(text);
    if (rgb !== null) {
      return new FakeColor(rgb[1] / 255, rgb[2] / 255, rgb[3] / 255, 1);
    }
    return Object.hasOwn(named, text)
      ? new FakeColor(...named[text])
      : undefined;
  }

  equals(other) {
    return (
      other instanceof FakeColor &&
      other.red === this.red &&
      other.green === this.green &&
      other.blue === this.blue &&
      other.alpha === this.alpha
    );
  }

  toCssColorString() {
    const byte = (c) => Math.round(c * 255);
    return `rgb(${byte(this.red)},${byte(this.green)},${byte(this.blue)})`;
  }
}

/**
 * A fake viewer. `pendingAt(frame)` is the cache's pending count once `frame`
 * frames have been rendered; a change that sets a debug view requests
 * `requestOnChange` more pipelines, each resolving one frame later.
 */
function fakeWorld({
  pendingAt = () => 0,
  requestOnChange = 0,
  available = true,
  frameMs = 1000,
} = {}) {
  let rendered = 0;
  let extra = 0;
  let clock = 1000;
  const pending = () => pendingAt(rendered) + extra;
  const scene = {
    debugShowTriangulation: false,
    debugShowTerrainLOD: false,
    debugShowTerrainNormals: false,
    debugShowGlobeWireframe: false,
    triangulationDebugSupported: true,
    _logarithmicDepthBuffer: true,
    get logarithmicDepthBuffer() {
      return this._logarithmicDepthBuffer;
    },
    set logarithmicDepthBuffer(value) {
      this._logarithmicDepthBuffer = value;
      extra += requestOnChange;
    },
    context: {
      isWebGPU: available,
      rendererType: available ? "webgpu" : "webgl",
      getRendererStatistics: () => ({
        pipelineCache: { pending: pending(), created: 7 },
      }),
    },
    initializeFrame() {},
    render() {
      rendered++;
      clock += frameMs;
      if (extra > 0) {
        extra--;
      }
    },
    globe: {
      enableEnhancedOcean: true,
      translucency: { enabled: false, frontFaceAlpha: 1, backFaceAlpha: 1 },
      _surface: { tileProvider: { _debug: { wireframe: false } } },
      baseColor: new FakeColor(0, 0, 0.5, 1),
    },
  };
  const request = () => {
    extra += requestOnChange;
  };
  for (const key of [
    "debugShowTriangulation",
    "debugShowTerrainLOD",
    "debugShowTerrainNormals",
  ]) {
    let value = false;
    Object.defineProperty(scene, key, {
      get: () => value,
      set: (v) => {
        value = v;
        request();
      },
      enumerable: true,
      configurable: true,
    });
  }
  const viewer = { scene, clock: { currentTime: {} } };
  return {
    viewer,
    rendered: () => rendered,
    now: () => clock,
  };
}

/** A fake page over `world`: page functions run here with its viewer installed. */
function fakePage(world) {
  const calls = [];
  return {
    calls,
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
        calls.push(fn.name);
        // Serialised as page.evaluate serialises it: the source, no closure.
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

/** A capture that records the frame count at capture time. */
function fakeCapture(world) {
  const shots = [];
  const capture = async (name) => {
    const shot = { name, path: `/fake/${name}.png`, atFrame: world.rendered() };
    shots.push(shot);
    return shot;
  };
  return { capture, shots };
}

async function run(spec, worldOptions) {
  const world = fakeWorld(worldOptions);
  const page = fakePage(world);
  const { capture, shots } = fakeCapture(world);
  const record = await runFrameSequence({
    page,
    rig: { dials: { frameSequence: spec } },
    capture,
    base: "cell-webgpu-run0-page",
  });
  return { record, shots, world, page };
}

// ---------------------------------------------------------------------------
// The validator
// ---------------------------------------------------------------------------

const GOOD = [
  {},
  { warmupFrames: 2, afterResolvedFrames: 0, maxFrames: 1, settleReads: 3 },
  {
    changes: [
      { label: "on", at: "resolved", dials: { debugShowTerrainLOD: true } },
      {
        label: "off",
        at: "resolved",
        afterFrames: 2,
        dials: { debugShowTerrainLOD: false },
      },
    ],
  },
  {
    changes: [
      { label: "a", at: { frame: 3 }, dials: { enableEnhancedOcean: true } },
      {
        label: "b",
        at: { frame: 3 },
        dials: { logarithmicDepthBuffer: false },
      },
    ],
    captureFrom: "first-change",
  },
  { captureFrom: "last" },
  { captureFrom: "last", stability: true },
  {
    changes: [
      {
        label: "t",
        at: "resolved",
        dials: {
          globeTranslucency: { enabled: true, backFaceAlpha: 0.5 },
          globeTileWireframe: true,
          debugShowGlobeWireframe: true,
          debugShowTriangulation: true,
          debugShowTerrainNormals: false,
        },
      },
    ],
  },
];

// One row per rule of the validator: the spec and a part of the sentence it must give.
const BAD = [
  [null, "must be an object"],
  [[], "must be an object"],
  [{ frames: 3 }, "frames is not a frameSequence field"],
  [{ warmupFrames: -1 }, "warmupFrames must be an integer >= 0"],
  [{ afterResolvedFrames: 1.5 }, "afterResolvedFrames must be an integer >= 0"],
  [{ maxFrames: 0 }, "maxFrames must be an integer in 1..600"],
  [{ maxFrames: 601 }, "maxFrames must be an integer in 1..600"],
  [{ settleReads: 0 }, "settleReads must be an integer >= 1"],
  [{ captureFrom: "end" }, "captureFrom must be"],
  [
    { captureFrom: "first-change" },
    'captureFrom "first-change" needs a change',
  ],
  [{ changes: {} }, "changes must be an array"],
  [
    {
      changes: Array.from({ length: 5 }, (_, i) => ({
        label: `c${i}`,
        at: "resolved",
        dials: { debugShowTerrainLOD: true },
      })),
    },
    "at most 4 changes",
  ],
  [{ changes: [7] }, "changes[0] must be an object"],
  [
    { changes: [{ label: "x", at: "resolved", dials: { a: 1 }, when: 1 }] },
    "changes[0].when is not a change field",
  ],
  [
    { changes: [{ at: "resolved", dials: { enableEnhancedOcean: true } }] },
    "changes[0].label must be a non-empty string",
  ],
  [
    {
      changes: [
        { label: "x", at: "resolved", dials: { enableEnhancedOcean: true } },
        { label: "x", at: "resolved", dials: { enableEnhancedOcean: false } },
      ],
    },
    'changes[1].label "x" is not unique',
  ],
  [
    {
      changes: [
        { label: "x", at: "soon", dials: { enableEnhancedOcean: true } },
      ],
    },
    'changes[0].at must be "resolved" or {frame: integer >= 0}',
  ],
  [
    {
      changes: [
        {
          label: "x",
          at: { frame: 2, then: 1 },
          dials: { enableEnhancedOcean: true },
        },
      ],
    },
    'changes[0].at takes only "frame"',
  ],
  [
    {
      changes: [
        { label: "x", at: { frame: 5 }, dials: { enableEnhancedOcean: true } },
        { label: "y", at: { frame: 4 }, dials: { enableEnhancedOcean: false } },
      ],
    },
    "changes[1].at.frame 4 is before the change before it (5)",
  ],
  [
    {
      maxFrames: 10,
      changes: [
        { label: "x", at: { frame: 10 }, dials: { enableEnhancedOcean: true } },
      ],
    },
    "is not below maxFrames 10",
  ],
  [
    {
      changes: [
        {
          label: "x",
          at: { frame: 1 },
          afterFrames: 2,
          dials: { enableEnhancedOcean: true },
        },
      ],
    },
    'changes[0].afterFrames applies to at "resolved" only',
  ],
  [
    {
      changes: [
        {
          label: "x",
          at: "resolved",
          afterFrames: -2,
          dials: { enableEnhancedOcean: true },
        },
      ],
    },
    "changes[0].afterFrames must be an integer >= 0",
  ],
  [
    { changes: [{ label: "x", at: "resolved", dials: {} }] },
    "changes[0].dials must be a non-empty object",
  ],
  [{ captureFrom: "last", stability: 1 }, "stability must be a boolean"],
  [{ stability: true }, 'stability applies to captureFrom "last" only'],
  [
    { changes: [{ label: "x", at: "resolved", dials: { globeShow: false } }] },
    "changes[0].dials globeShow (not a dial here)",
  ],
  [
    {
      changes: [
        { label: "x", at: "resolved", dials: { debugShowTerrainLOD: 1 } },
      ],
    },
    "changes[0].dials debugShowTerrainLOD=1",
  ],
];

test("the validator passes every good dial and gives each bad one its own sentence", () => {
  for (const spec of GOOD) {
    assert.deepEqual(frameSequenceViolations(spec), [], JSON.stringify(spec));
  }
  for (const [spec, sentence] of BAD) {
    const violations = frameSequenceViolations(spec);
    assert.ok(
      violations.some((v) => v.includes(sentence)),
      `${JSON.stringify(spec)}: ${JSON.stringify(violations)} lacks "${sentence}"`,
    );
  }
  assert.deepEqual(FRAME_SEQUENCE_DEFAULTS, {
    warmupFrames: 0,
    afterResolvedFrames: 3,
    maxFrames: 240,
    settleReads: 1,
    captureFrom: "start",
  });
});

// ---------------------------------------------------------------------------
// The dials
// ---------------------------------------------------------------------------

// One row per dial domain: a value inside and one outside.
const DOMAIN_ROWS = [
  ["logarithmicDepthBuffer", false, "no"],
  ["enableEnhancedOcean", true, 1],
  ["debugShowTriangulation", true, null],
  ["debugShowTerrainLOD", false, "true"],
  ["debugShowTerrainNormals", true, 0],
  ["debugShowGlobeWireframe", true, {}],
  ["globeTileWireframe", false, []],
  ["globeTranslucency", { frontFaceAlpha: 0.5 }, { frontFaceAlpha: 1.5 }],
  ["globeTranslucency", { enabled: true }, {}],
  ["globeTranslucency", { backFaceAlpha: 0 }, { alpha: 0.5 }],
  ["globeTranslucency", { enabled: false }, { enabled: "yes" }],
  ["globeBaseColor", "rgb(128,128,128)", [0.5, 0.5, 0.5, 1]],
  ["globeBaseColor", "blue", ""],
  ["globeBaseColor", "#0d26d9", 3],
  ["shadows", true, "on"],
  ["shadows", false, 1],
  ["useCascadedShadowMaps", true, null],
  ["useCascadedShadowMaps", false, "false"],
  ["cascadedShadowMapAmortizeFarCascades", true, "on"],
  ["cascadedShadowMapAmortizeFarCascades", false, 0],
];

test("every dial has a domain, and the stage dials are the change dials but the three existing ones", () => {
  assert.deepEqual(
    [...FRAME_SEQUENCE_CHANGE_DIALS].sort(),
    [
      ...FRAME_SEQUENCE_STAGE_DIALS,
      "enableEnhancedOcean",
      "globeBaseColor",
      "logarithmicDepthBuffer",
    ].sort(),
  );
  for (const [key, inside, outside] of DOMAIN_ROWS) {
    assert.deepEqual(frameSequenceDialViolations({ [key]: inside }), [], key);
    assert.equal(
      frameSequenceDialViolations({ [key]: outside }).length,
      1,
      `${key}=${JSON.stringify(outside)}`,
    );
  }
  assert.deepEqual(
    frameSequenceDialViolations(
      { enableEnhancedOcean: true },
      { allowed: FRAME_SEQUENCE_STAGE_DIALS },
    ),
    ["enableEnhancedOcean (not a dial here)"],
  );
  assert.deepEqual(frameSequenceDialViolations("x"), [
    "the dials must be an object",
  ]);
});

test("pageApplySequenceDials applies and reads back every dial, and a tree without the property reads applied false", async () => {
  const world = fakeWorld();
  const page = fakePage(world);
  const all = {
    logarithmicDepthBuffer: false,
    enableEnhancedOcean: false,
    debugShowTriangulation: true,
    debugShowTerrainLOD: true,
    debugShowTerrainNormals: true,
    debugShowGlobeWireframe: true,
    globeTileWireframe: true,
    globeTranslucency: {
      enabled: true,
      frontFaceAlpha: 0.5,
      backFaceAlpha: 0.5,
    },
    globeBaseColor: "rgb(64,128,192)",
  };
  const answer = await page.evaluate(pageApplySequenceDials, { dials: all });
  assert.deepEqual(answer.notApplied, []);
  for (const key of Object.keys(all)) {
    assert.equal(answer.dials[key].applied, true, key);
  }
  const { red, green, blue, alpha } = world.viewer.scene.globe.baseColor;
  assert.deepEqual(
    [red, green, blue, alpha],
    [64 / 255, 128 / 255, 192 / 255, 1],
  );
  assert.equal(answer.dials.globeBaseColor.observed, "rgb(64,128,192)");
  assert.equal(answer.dials.debugShowTriangulation.supported, true);
  assert.equal(world.viewer.scene.debugShowTerrainLOD, true);
  assert.equal(
    world.viewer.scene.globe._surface.tileProvider._debug.wireframe,
    true,
  );
  assert.deepEqual(world.viewer.scene.globe.translucency, {
    enabled: true,
    frontFaceAlpha: 0.5,
    backFaceAlpha: 0.5,
  });
  assert.equal(world.viewer.scene.globe.enableEnhancedOcean, false);
  assert.equal(world.viewer.scene.logarithmicDepthBuffer, false);

  // A tree without the properties: each dial reads applied false with a reason.
  const bare = fakeWorld();
  delete bare.viewer.scene.globe.translucency;
  delete bare.viewer.scene.globe._surface;
  delete bare.viewer.scene.globe.baseColor;
  delete bare.viewer.scene.debugShowGlobeWireframe;
  bare.viewer.scene.triangulationDebugSupported = false;
  const missing = await fakePage(bare).evaluate(pageApplySequenceDials, {
    dials: {
      globeTranslucency: { enabled: true },
      globeTileWireframe: true,
      debugShowGlobeWireframe: true,
      debugShowTriangulation: true,
      globeBaseColor: "blue",
      notADial: true,
    },
  });
  assert.deepEqual(missing.notApplied.sort(), [
    "debugShowGlobeWireframe",
    "globeBaseColor",
    "globeTileWireframe",
    "globeTranslucency",
    "notADial",
  ]);
  assert.match(missing.dials.globeBaseColor.reason, /not a property here/);
  assert.match(missing.dials.globeTranslucency.reason, /not a property here/);
  assert.match(missing.dials.globeTileWireframe.reason, /not a property here/);
  assert.equal(missing.dials.debugShowTriangulation.applied, true);
  assert.equal(missing.dials.debugShowTriangulation.supported, false);

  // A setter that does not take the value reads back what it holds.
  const stubborn = fakeWorld();
  Object.defineProperty(stubborn.viewer.scene.globe, "enableEnhancedOcean", {
    get: () => true,
    set: () => {},
  });
  const refused = await fakePage(stubborn).evaluate(pageApplySequenceDials, {
    dials: { enableEnhancedOcean: false },
  });
  assert.equal(refused.dials.enableEnhancedOcean.applied, false);
  assert.match(refused.dials.enableEnhancedOcean.reason, /reads back true/);

  // A globe whose base colour setter keeps its own colour reads back that one.
  const keeps = fakeWorld();
  const kept = new FakeColor(0, 0, 0.5, 1);
  Object.defineProperty(keeps.viewer.scene.globe, "baseColor", {
    get: () => kept,
    set: () => {},
  });
  const ignored = await fakePage(keeps).evaluate(pageApplySequenceDials, {
    dials: { globeBaseColor: "blue" },
  });
  assert.equal(ignored.dials.globeBaseColor.applied, false);
  assert.equal(ignored.dials.globeBaseColor.observed, "rgb(0,0,128)");
  assert.match(
    ignored.dials.globeBaseColor.reason,
    /reads back "rgb\(0,0,128\)"/,
  );

  // A string the Color class does not parse is not applied, and the globe
  // keeps its colour.
  const odd = fakeWorld();
  const unparsed = await fakePage(odd).evaluate(pageApplySequenceDials, {
    dials: { globeBaseColor: "bluish" },
  });
  assert.equal(unparsed.dials.globeBaseColor.applied, false);
  assert.match(unparsed.dials.globeBaseColor.reason, /is not a CSS colour/);
  assert.equal(odd.viewer.scene.globe.baseColor.blue, 0.5);
});

test("the globe's base colour stays the stage's own dial at the stage; a change may switch it", () => {
  const split = splitExtensionDials({
    id: "base-colour",
    dials: { globeBaseColor: "rgb(0,0,0)" },
  });
  assert.equal(split.own.globeBaseColor, "rgb(0,0,0)");
  assert.deepEqual(split.violations, []);
  assert.deepEqual(
    frameSequenceDialViolations(
      { globeBaseColor: "blue" },
      { allowed: FRAME_SEQUENCE_STAGE_DIALS },
    ),
    ["globeBaseColor (not a dial here)"],
  );
  assert.deepEqual(frameSequenceDialViolations({ globeBaseColor: "blue" }), []);
});

test("mutant: the base colour read-back made unreachable, a colour the globe kept reads applied", async () => {
  const mutated = await importMutated(DIALS_FILE, [
    [
      "!!read && ColorClass.fromCssColorString(value).equals(read);",
      "true || (!!read && ColorClass.fromCssColorString(value).equals(read));",
    ],
  ]);
  const keeps = fakeWorld();
  const kept = new FakeColor(0, 0, 0.5, 1);
  Object.defineProperty(keeps.viewer.scene.globe, "baseColor", {
    get: () => kept,
    set: () => {},
  });
  const answer = await fakePage(keeps).evaluate(
    mutated.pageApplySequenceDials,
    { dials: { globeBaseColor: "blue" } },
  );
  assert.equal(answer.dials.globeBaseColor.applied, true);
});

test("mutant: the read-back made unreachable, a dial the tree did not take reads applied", async () => {
  const mutated = await importMutated(DIALS_FILE, [
    [
      "const applied = Object.is(observed, value);",
      "const applied = true || Object.is(observed, value);",
    ],
  ]);
  const stubborn = fakeWorld();
  Object.defineProperty(stubborn.viewer.scene.globe, "enableEnhancedOcean", {
    get: () => true,
    set: () => {},
  });
  const answer = await fakePage(stubborn).evaluate(
    mutated.pageApplySequenceDials,
    { dials: { enableEnhancedOcean: false } },
  );
  assert.equal(answer.dials.enableEnhancedOcean.applied, true);
});

// The engine's shadow map keeps `enabled` behind a class accessor.
class FakeShadowMap {
  constructor({ keeps = null } = {}) {
    this._enabled = false;
    this._keeps = keeps;
  }

  get enabled() {
    return this._enabled;
  }

  set enabled(value) {
    this._enabled = this._keeps === null ? value : this._keeps;
  }
}

/** A fake world whose scene has the shadow map and the cascade switch. */
function shadowWorld(options) {
  const world = fakeWorld();
  world.viewer.scene.shadowMap = new FakeShadowMap(options);
  world.viewer.scene.useCascadedShadowMaps = false;
  return world;
}

test("the shadow dials set the shadow map and the cascades and read each back, at the stage and in a change", async () => {
  assert.ok(FRAME_SEQUENCE_STAGE_DIALS.includes("shadows"));
  assert.ok(FRAME_SEQUENCE_STAGE_DIALS.includes("useCascadedShadowMaps"));
  assert.ok(FRAME_SEQUENCE_CHANGE_DIALS.includes("shadows"));
  assert.ok(FRAME_SEQUENCE_CHANGE_DIALS.includes("useCascadedShadowMaps"));
  const world = shadowWorld();
  const on = await fakePage(world).evaluate(pageApplySequenceDials, {
    dials: { shadows: true, useCascadedShadowMaps: true },
  });
  assert.deepEqual(on, {
    dials: {
      shadows: { requested: true, observed: true, applied: true },
      useCascadedShadowMaps: { requested: true, observed: true, applied: true },
    },
    notApplied: [],
  });
  assert.equal(world.viewer.scene.shadowMap.enabled, true);
  assert.equal(world.viewer.scene.useCascadedShadowMaps, true);
  // Switched back between two frames, each reads back its new value.
  const off = await fakePage(world).evaluate(pageApplySequenceDials, {
    dials: { shadows: false, useCascadedShadowMaps: false },
  });
  assert.deepEqual(off.notApplied, []);
  assert.equal(world.viewer.scene.shadowMap.enabled, false);
  assert.equal(world.viewer.scene.useCascadedShadowMaps, false);
  // A value outside the domain is refused before a browser, at the stage and
  // in a change.
  assert.deepEqual(
    frameSequenceDialViolations(
      { shadows: "on", useCascadedShadowMaps: 1 },
      { allowed: FRAME_SEQUENCE_STAGE_DIALS },
    ),
    ['shadows="on"', "useCascadedShadowMaps=1"],
  );
  assert.deepEqual(frameSequenceDialViolations({ shadows: null }), [
    "shadows=null",
  ]);
});

test("a tree without the shadow map or the cascade switch, or a shadow map that keeps its value, reads applied false", async () => {
  const bare = fakeWorld();
  const missing = await fakePage(bare).evaluate(pageApplySequenceDials, {
    dials: { shadows: true, useCascadedShadowMaps: true },
  });
  assert.deepEqual(missing.notApplied.sort(), [
    "shadows",
    "useCascadedShadowMaps",
  ]);
  assert.match(
    missing.dials.shadows.reason,
    /scene.shadowMap is not a property here/,
  );
  assert.match(
    missing.dials.useCascadedShadowMaps.reason,
    /useCascadedShadowMaps is not a property here/,
  );
  const stubborn = shadowWorld({ keeps: false });
  const refused = await fakePage(stubborn).evaluate(pageApplySequenceDials, {
    dials: { shadows: true },
  });
  assert.equal(refused.dials.shadows.applied, false);
  assert.equal(refused.dials.shadows.observed, false);
  assert.match(refused.dials.shadows.reason, /enabled reads back false/);
  const pinned = shadowWorld();
  Object.defineProperty(pinned.viewer.scene, "useCascadedShadowMaps", {
    get: () => false,
    set: () => {},
  });
  const ignored = await fakePage(pinned).evaluate(pageApplySequenceDials, {
    dials: { useCascadedShadowMaps: true },
  });
  assert.equal(ignored.dials.useCascadedShadowMaps.applied, false);
  assert.match(
    ignored.dials.useCascadedShadowMaps.reason,
    /useCascadedShadowMaps reads back false/,
  );
});

test("the shadow rigs, staged: one asks for the cascades, the other turns the shadow map on, and each switch cell's on page adds the other", async () => {
  const rigs = await loadRigs();
  const stage = async (id, extra = {}) => {
    const rig = rigById(rigs, id);
    assert.ok(rig, `rig ${id} is registered`);
    const split = splitExtensionDials({
      ...rig,
      dials: { ...rig.dials, ...extra },
    });
    assert.deepEqual(split.violations, [], id);
    const payload = extensionPayload(split, rig.camera);
    const world = shadowWorld();
    const answer = await fakePage(world).evaluate(pageApplySequenceDials, {
      dials: payload.sequenceDials ?? {},
    });
    assert.deepEqual(answer.notApplied, [], id);
    return {
      sequence: payload.sequenceDials ?? {},
      switches: (payload.switchDials ?? []).map((d) => [d.name, d.value]),
      shadowMap: world.viewer.scene.shadowMap.enabled,
      cascades: world.viewer.scene.useCascadedShadowMaps,
    };
  };
  assert.deepEqual(await stage("csm-truck-cascade3-pinned"), {
    sequence: { useCascadedShadowMaps: true },
    switches: [],
    shadowMap: false,
    cascades: true,
  });
  assert.deepEqual(await stage("shadow-truck-cascade3-pinned"), {
    sequence: { shadows: true },
    switches: [],
    shadowMap: true,
    cascades: false,
  });
  const shadowCell = SWITCH_CELLS["E-SW-shadow-map"];
  const csmCell = SWITCH_CELLS["E-SW-csm"];
  assert.equal(shadowCell.rig, "csm-truck-cascade3-pinned");
  assert.equal(csmCell.rig, "shadow-truck-cascade3-pinned");
  assert.deepEqual(await stage(shadowCell.rig, shadowCell.variants.on), {
    sequence: { useCascadedShadowMaps: true },
    switches: [["switchShadowMap", true]],
    shadowMap: false,
    cascades: true,
  });
  assert.deepEqual(await stage(csmCell.rig, csmCell.variants.on), {
    sequence: { shadows: true },
    switches: [["switchCascadedShadowMaps", true]],
    shadowMap: true,
    cascades: false,
  });
});

/** A shadow world whose scene has the far-cascade amortization switch, off. */
function amortizeWorld() {
  const world = shadowWorld();
  world.viewer.scene[CSM_AMORTIZE_SWITCH] = false;
  return world;
}

test("the amortization dial sets the scene's switch and reads it back, at the stage and in a change; a tree without it, or a scene that keeps its value, reads applied false", async () => {
  assert.ok(FRAME_SEQUENCE_STAGE_DIALS.includes(CSM_AMORTIZE_SWITCH));
  assert.ok(FRAME_SEQUENCE_CHANGE_DIALS.includes(CSM_AMORTIZE_SWITCH));
  const world = amortizeWorld();
  const on = await fakePage(world).evaluate(pageApplySequenceDials, {
    dials: { [CSM_AMORTIZE_SWITCH]: true },
  });
  assert.deepEqual(on, {
    dials: {
      [CSM_AMORTIZE_SWITCH]: { requested: true, observed: true, applied: true },
    },
    notApplied: [],
  });
  assert.equal(world.viewer.scene[CSM_AMORTIZE_SWITCH], true);
  // Switched back between two frames, it reads back its new value.
  const off = await fakePage(world).evaluate(pageApplySequenceDials, {
    dials: { [CSM_AMORTIZE_SWITCH]: false },
  });
  assert.deepEqual(off.notApplied, []);
  assert.equal(world.viewer.scene[CSM_AMORTIZE_SWITCH], false);
  // A tree without the switch (a base tree) reads applied false.
  const bare = await fakePage(shadowWorld()).evaluate(pageApplySequenceDials, {
    dials: { [CSM_AMORTIZE_SWITCH]: true },
  });
  assert.deepEqual(bare.notApplied, [CSM_AMORTIZE_SWITCH]);
  assert.match(
    bare.dials[CSM_AMORTIZE_SWITCH].reason,
    /cascadedShadowMapAmortizeFarCascades is not a property here/,
  );
  // A scene that keeps its value reads applied false, with what it read.
  const pinned = amortizeWorld();
  Object.defineProperty(pinned.viewer.scene, CSM_AMORTIZE_SWITCH, {
    get: () => false,
    set: () => {},
  });
  const ignored = await fakePage(pinned).evaluate(pageApplySequenceDials, {
    dials: { [CSM_AMORTIZE_SWITCH]: true },
  });
  assert.equal(ignored.dials[CSM_AMORTIZE_SWITCH].applied, false);
  assert.match(
    ignored.dials[CSM_AMORTIZE_SWITCH].reason,
    /cascadedShadowMapAmortizeFarCascades reads back false/,
  );
  // A value outside the domain is refused before a browser.
  assert.deepEqual(
    frameSequenceDialViolations(
      { [CSM_AMORTIZE_SWITCH]: "on" },
      { allowed: FRAME_SEQUENCE_STAGE_DIALS },
    ),
    ['cascadedShadowMapAmortizeFarCascades="on"'],
  );
});

test("the amortization cell's pages, staged on its rig: the shadow map and the cascades on every page, the switch on the on page alone, each sequence valid", async () => {
  const rigs = await loadRigs();
  const cell = LANDING_CELLS[CSM_AMORTIZE_CELL];
  assert.equal(cell.rig, CSM_AMORTIZE_RIG);
  assert.equal(cell.kind, "frame-sequence");
  assert.equal(cell.controlPage, "amortize-off");
  const rig = rigById(rigs, CSM_AMORTIZE_RIG);
  assert.ok(rig, `rig ${CSM_AMORTIZE_RIG} is registered`);
  assert.deepEqual(rig.renderers, ["webgpu"]);
  const staged = {};
  for (const page of Object.keys(cell.variants)) {
    const pageRig = rigForPage(rig, { cell: CSM_AMORTIZE_CELL, page });
    const split = splitExtensionDials(pageRig);
    assert.deepEqual(split.violations, [], page);
    assert.deepEqual(
      frameSequenceViolations(pageRig.dials.frameSequence),
      [],
      page,
    );
    const payload = extensionPayload(split, pageRig.camera);
    const world = amortizeWorld();
    const answer = await fakePage(world).evaluate(pageApplySequenceDials, {
      dials: payload.sequenceDials ?? {},
    });
    assert.deepEqual(answer.notApplied, [], page);
    const scene = world.viewer.scene;
    staged[page] = {
      sequence: payload.sequenceDials ?? {},
      shadowMap: scene.shadowMap.enabled,
      cascades: scene.useCascadedShadowMaps,
      amortize: scene[CSM_AMORTIZE_SWITCH],
    };
  }
  const both = { shadows: true, useCascadedShadowMaps: true };
  const common = { shadowMap: true, cascades: true };
  assert.deepEqual(staged, {
    "amortize-off": { sequence: both, ...common, amortize: false },
    "amortize-on": {
      sequence: { ...both, [CSM_AMORTIZE_SWITCH]: true },
      ...common,
      amortize: true,
    },
    toggle: { sequence: both, ...common, amortize: false },
  });
  // The off and on pages run one sequence; the toggle adds its changes.
  const { changes, ...toggleRest } = cell.variants.toggle.frameSequence;
  assert.deepEqual(
    cell.variants["amortize-on"].frameSequence,
    cell.variants["amortize-off"].frameSequence,
  );
  assert.deepEqual(toggleRest, cell.variants["amortize-off"].frameSequence);
  assert.deepEqual(
    changes.map((c) => [c.label, c.at.frame, c.dials[CSM_AMORTIZE_SWITCH]]),
    [
      ["on", 2, true],
      ["off", 6, false],
      ["on-again", 24, true],
    ],
  );
});

test("each page's sequence on the fake page: every frame renders with the switch its page names, the toggle's from the frame each change names, and every frame is captured", async () => {
  const rigs = await loadRigs();
  const rig = rigById(rigs, CSM_AMORTIZE_RIG);
  const framesOf = async (page) => {
    const pageRig = rigForPage(rig, { cell: CSM_AMORTIZE_CELL, page });
    // The camera step and the frame-number pin need the engine; the fake page
    // runs the rest of the sequence.
    const { cameraMotion, startFrameNumber, ...rest } =
      pageRig.dials.frameSequence;
    assert.equal(cameraMotion?.mode, "translate", page);
    assert.ok(startFrameNumber >= 1, page);
    const world = amortizeWorld();
    const fake = fakePage(world);
    // The stage dials first, as the stage extension applies them.
    const payload = extensionPayload(
      splitExtensionDials(pageRig),
      pageRig.camera,
    );
    await fake.evaluate(pageApplySequenceDials, {
      dials: payload.sequenceDials ?? {},
    });
    // The switch each rendered frame was drawn with.
    const seen = [];
    const render = world.viewer.scene.render;
    world.viewer.scene.render = function () {
      seen.push(this[CSM_AMORTIZE_SWITCH]);
      return render.call(this);
    };
    const { capture, shots } = fakeCapture(world);
    const record = await runFrameSequence({
      page: fake,
      rig: { dials: { frameSequence: rest } },
      capture,
      base: `${CSM_AMORTIZE_CELL}-webgpu-run0-${page}`,
    });
    assert.equal(record.frames.length, CSM_AMORTIZE_FRAMES, page);
    assert.equal(shots.length, CSM_AMORTIZE_FRAMES, page);
    assert.equal(shots.at(-1).sequence.length, CSM_AMORTIZE_FRAMES, page);
    assert.deepEqual(record.notApplied, [], page);
    return { seen, record };
  };
  const span = (from, to, value) =>
    Array.from({ length: to - from }, () => value);
  const off = await framesOf("amortize-off");
  assert.deepEqual(off.seen, span(0, CSM_AMORTIZE_FRAMES, false));
  const on = await framesOf("amortize-on");
  assert.deepEqual(on.seen, span(0, CSM_AMORTIZE_FRAMES, true));
  const toggle = await framesOf("toggle");
  assert.deepEqual(toggle.seen, [
    ...span(0, 2, false),
    ...span(2, 6, true),
    ...span(6, 24, false),
    ...span(24, CSM_AMORTIZE_FRAMES, true),
  ]);
  assert.deepEqual(
    toggle.record.changes.map((c) => [c.label, c.appliedBeforeFrame]),
    [
      ["on", 2],
      ["off", 6],
      ["on-again", 24],
    ],
  );
});

// ---------------------------------------------------------------------------
// The sequencing
// ---------------------------------------------------------------------------

test("a sequence applies each change once the water path settled, captures every frame, marks the window and stops settled plus M frames later", async () => {
  // The stage left 2 pipelines pending: they resolve after the second frame.
  const { record, shots } = await run(
    {
      warmupFrames: 1,
      changes: [
        { label: "on", at: "resolved", dials: { debugShowTerrainLOD: true } },
        {
          label: "off",
          at: "resolved",
          afterFrames: 1,
          dials: { debugShowTerrainLOD: false },
        },
      ],
      afterResolvedFrames: 2,
      maxFrames: 40,
      settleReads: 1,
    },
    { pendingAt: (frame) => Math.max(0, 2 - frame), requestOnChange: 3 },
  );
  assert.equal(record.stop.reason, "resolved");
  assert.deepEqual(record.notApplied, []);
  assert.equal(record.pendingAvailable, true);
  assert.equal(record.settleMs, WATER_SETTLE_MS);
  // Frames 0 and 1 read 1 and 0 pending after them: the 0-pending run begins
  // at frame 1 and reaches 1,500 ms of page time at frame 3 (1,000 ms a
  // frame): settled at 3, so "on" applies before frame 4. "on" requests 3
  // pipelines, resolving one a frame: frames 4, 5, 6 read 2, 1, 0 after them,
  // the run begins at 6 and settles at 8; "off" waits one frame more
  // (afterFrames 1) and applies before frame 10. "off" requests 3 more:
  // frames 10, 11, 12 read 2, 1, 0: settled at 14, stop after frame 16.
  assert.deepEqual(
    record.changes.map((c) => [c.label, c.appliedBeforeFrame]),
    [
      ["on", 4],
      ["off", 10],
    ],
  );
  assert.equal(record.resolvedAtFrame, 14);
  assert.equal(record.frames.length, 17);
  assert.deepEqual(
    record.frames.map((f) => f.pendingAfter),
    [1, 0, 0, 0, 2, 1, 0, 0, 0, 0, 2, 1, 0, 0, 0, 0, 0],
  );
  assert.deepEqual(
    record.frames.map((f) => f.pendingBefore),
    [2, 1, 0, 0, 3, 2, 1, 0, 0, 0, 3, 2, 1, 0, 0, 0, 0],
  );
  // The window: from the start and from each change to the settle.
  assert.deepEqual(
    record.frames.map((f) => f.settled),
    [
      ...[false, false, false, true],
      ...[false, false, false, false, true, true],
      ...[false, false, false, false, true, true, true],
    ],
  );
  assert.deepEqual(record.frames[5].changes, ["on"]);
  assert.deepEqual(record.frames[11].changes, ["on", "off"]);
  assert.deepEqual(record.frames[0].changes, []);
  // Every frame captured, each after its own frame, named by its index.
  assert.equal(shots.length, 17);
  assert.deepEqual(
    shots.map((s) => s.atFrame),
    Array.from({ length: 17 }, (_, i) => i + 1),
  );
  assert.equal(record.frames[4].capture.name, "cell-webgpu-run0-page-f0004");
  // The page time rises frame by frame; a change carries the time of the frame before it.
  assert.ok(
    record.frames.every(
      (f, i) => i === 0 || f.pageTimeMs > record.frames[i - 1].pageTimeMs,
    ),
  );
  assert.equal(record.changes[0].pageTimeMs, record.frames[3].pageTimeMs);
  assert.equal(record.changes[0].dials.debugShowTerrainLOD.applied, true);
});

test("the settle is wall-clock time, never frames: 1,500 ms of 0 pending is 95 fast frames or 2 slow ones", async () => {
  const spec = {
    changes: [
      { label: "on", at: "resolved", dials: { debugShowTerrainLOD: true } },
    ],
    afterResolvedFrames: 0,
    maxFrames: 200,
    captureFrom: "first-change",
  };
  // 16 ms a frame: the run begins at frame 0, 1,500 ms later is frame 94.
  const fast = await run(spec, { frameMs: 16 });
  assert.equal(fast.record.changes[0]?.appliedBeforeFrame, 95);
  const waited =
    fast.record.changes[0].pageTimeMs - fast.record.frames[0].pageTimeMs;
  assert.ok(
    waited >= WATER_SETTLE_MS,
    `the change waited ${waited} ms of page time`,
  );
  assert.ok(fast.record.frames.slice(0, 94).every((f) => f.settled === false));
  // 2,000 ms a frame: the second frame of the run is already past the settle.
  const slow = await run(spec, { frameMs: 2000 });
  assert.equal(slow.record.changes[0]?.appliedBeforeFrame, 2);
  // A pending read inside the settle restarts the clock.
  const broken = await run(spec, {
    frameMs: 400,
    pendingAt: (frame) => (frame === 3 ? 1 : 0),
  });
  // The run begins at 0, breaks at frame 2 (pendingAt(3)), begins again at 3
  // and reaches 1,500 ms at frame 7 (4 x 400 = 1,600).
  assert.equal(broken.record.changes[0]?.appliedBeforeFrame, 8);
});

test("a reference with the direct check takes a second capture at least the stability gap later", async () => {
  const { record, shots } = await run(
    { captureFrom: "last", stability: true, afterResolvedFrames: 0 },
    { frameMs: 100 },
  );
  // Settled at frame 15 (1,500 ms of page time), the capture there, then
  // frames for 500 ms and the second capture.
  assert.equal(record.frames.length, 16);
  assert.equal(shots.length, 2);
  assert.equal(
    record.frames.at(-1).capture?.name,
    "cell-webgpu-run0-page-f0015",
  );
  assert.equal(
    record.stability?.capture?.name,
    "cell-webgpu-run0-page-f0015-stable",
  );
  assert.ok(record.stability.gapMs >= WATER_STABILITY.gapMs);
  assert.equal(record.stability.frames, 5);
  assert.equal(shots[1].atFrame - shots[0].atFrame, 5);
  // Without the check: one capture, no second.
  const plain = await run(
    { captureFrom: "last", afterResolvedFrames: 0 },
    { frameMs: 100 },
  );
  assert.equal(plain.shots.length, 1);
  assert.equal(plain.record.stability, undefined);
});

test("a change at a frame number applies before that frame; captureFrom first-change skips the frames before it", async () => {
  const { record, shots } = await run(
    {
      changes: [
        {
          label: "flip",
          at: { frame: 3 },
          dials: { enableEnhancedOcean: false },
        },
      ],
      afterResolvedFrames: 1,
      captureFrom: "first-change",
    },
    {},
  );
  assert.equal(record.changes[0].appliedBeforeFrame, 3);
  // The change restarts the settle: the run begins at 3, settles at 5, stop after 6.
  assert.deepEqual(
    record.frames.map((f) => f.capture === null),
    [true, true, true, false, false, false, false],
  );
  assert.equal(shots.length, 4);
  assert.equal(record.stop.reason, "resolved");
});

test("settleReads counts consecutive zero reads; warmupFrames holds the first change", async () => {
  const { record } = await run(
    {
      warmupFrames: 8,
      settleReads: 4,
      changes: [
        {
          label: "on",
          at: "resolved",
          dials: { debugShowTerrainNormals: true },
        },
      ],
      afterResolvedFrames: 0,
    },
    { pendingAt: (frame) => (frame === 2 ? 1 : 0) },
  );
  // Zero after frames 0, 2, 3, 4, 5 (frame 1 reads 1): the settle's time is
  // met at frame 4, four reads in a row first at frame 5; the warm-up holds
  // the change to frame 8. After it the time is met at 10 and the reads at 11.
  assert.equal(record.changes[0].appliedBeforeFrame, 8);
  assert.equal(record.resolvedAtFrame, 11);
  assert.equal(record.frames.length, 12);
});

test("a cache that never resolves stops at maxFrames and lists the change that never came; a WebGL page never resolves", async () => {
  const stuck = await run(
    {
      maxFrames: 6,
      changes: [
        { label: "on", at: "resolved", dials: { debugShowTerrainLOD: true } },
      ],
    },
    { pendingAt: () => 4 },
  );
  assert.equal(stuck.record.frames.length, 6);
  assert.equal(stuck.record.stop.reason, "unapplied-change");
  assert.deepEqual(stuck.record.notApplied, ["on:never-applied"]);
  assert.equal(stuck.record.resolvedAtFrame, null);

  const webgl = await run({ maxFrames: 5 }, { available: false });
  assert.equal(webgl.record.pendingAvailable, false);
  assert.equal(webgl.record.stop.reason, "max-frames");
  assert.equal(webgl.record.frames.length, 5);
});

test("captureFrom last captures only the frame the sequence stops on; a change dial that did not apply is listed", async () => {
  const last = await run({ captureFrom: "last", afterResolvedFrames: 2 }, {});
  assert.equal(last.shots.length, 1);
  assert.equal(last.record.frames.length, 5);
  assert.equal(
    last.record.frames.at(-1).capture.name,
    "cell-webgpu-run0-page-f0004",
  );
  assert.ok(last.record.frames.slice(0, -1).every((f) => f.capture === null));

  const world = fakeWorld();
  delete world.viewer.scene.globe._surface;
  const page = fakePage(world);
  const { capture } = fakeCapture(world);
  const record = await runFrameSequence({
    page,
    rig: {
      dials: {
        frameSequence: {
          changes: [
            {
              label: "wire",
              at: { frame: 1 },
              dials: { globeTileWireframe: true },
            },
          ],
        },
      },
    },
    capture,
    base: "b",
  });
  assert.deepEqual(record.notApplied, ["wire:globeTileWireframe"]);
});

test("runFrameSequence refuses a dial the validator refuses", async () => {
  await assert.rejects(
    run({ maxFrames: 0 }, {}),
    /frameSequence: maxFrames must be an integer in 1\.\.600/,
  );
});

// ---------------------------------------------------------------------------
// The stage extension
// ---------------------------------------------------------------------------

const RIG = {
  id: "seq-rig",
  camera: { lon: 0, lat: 0, height: 100, heading: 0, pitch: -1, roll: 0 },
  dials: {
    pinClock: true,
    debugShowTerrainLOD: true,
    globeTranslucency: { enabled: true, frontFaceAlpha: 0.5 },
    frameSequence: {
      changes: [
        { label: "x", at: "resolved", dials: { debugShowTerrainLOD: false } },
      ],
    },
  },
};

test("the stage extension splits out the stage dials, keeps frameSequence as a step dial and applies the stage dials after the stage", () => {
  const split = splitExtensionDials(RIG);
  assert.deepEqual(split.sequence, {
    debugShowTerrainLOD: true,
    globeTranslucency: { enabled: true, frontFaceAlpha: 0.5 },
  });
  assert.deepEqual(split.violations, []);
  assert.ok("frameSequence" in split.own);
  assert.deepEqual(extensionPayload(split, RIG.camera), {
    sequenceDials: split.sequence,
  });
  const payload = landingStagePayload(RIG);
  assert.ok(payload.stepDials.includes("frameSequence"));
  assert.deepEqual(payload.sequenceDials, split.sequence);
  assert.equal(payload.scene.debugShowTerrainLOD, undefined);
});

test("a bad stage dial and a bad frameSequence are refused before a browser as rig-dial-unsupported", () => {
  for (const [dials, named] of [
    [{ debugShowTerrainLOD: "on" }, /debugShowTerrainLOD="on"/],
    [{ globeTranslucency: { frontFaceAlpha: 2 } }, /globeTranslucency=/],
    [{ frameSequence: { maxFrames: 0 } }, /frameSequence \(maxFrames must be/],
    [
      {
        frameSequence: {
          changes: [{ label: "x", at: "resolved", dials: { globeShow: true } }],
        },
      },
      /frameSequence \(changes\[0\]\.dials globeShow \(not a dial here\)\)/,
    ],
  ]) {
    assert.throws(
      () =>
        landingStagePayload({ ...RIG, dials: { pinClock: true, ...dials } }),
      (error) =>
        error?.reason === "rig-dial-unsupported" && named.test(error.message),
      JSON.stringify(dials),
    );
  }
});

test("the stage extension applies the stage dials after the stage, a dial the tree lacks joining notApplied", async () => {
  const world = fakeWorld();
  delete world.viewer.scene.globe._surface;
  const staged = { dials: { pinClock: { applied: true } }, notApplied: [] };
  await applyAfterStage(
    fakePage(world),
    {
      moduleUrl: "/x.js",
      sequenceDials: {
        debugShowTerrainNormals: true,
        globeTileWireframe: true,
      },
    },
    staged,
    null,
  );
  assert.equal(
    staged.dials.debugShowTerrainNormals?.applied,
    true,
    "the stage dial is applied in the page and read back",
  );
  assert.equal(world.viewer.scene.debugShowTerrainNormals, true);
  assert.equal(staged.dials.globeTileWireframe?.applied, false);
  assert.deepEqual(staged.notApplied, ["globeTileWireframe"]);
});

test("the water proof step page runs the frame sequence for a rig that carries one, its last captured frame the page's capture", async () => {
  const world = fakeWorld();
  const { capture, shots } = fakeCapture(world);
  let out;
  try {
    out = await runCameraStepsPage({
      page: fakePage(world),
      rig: { dials: { frameSequence: { afterResolvedFrames: 1 } } },
      settle: async () => {
        throw new Error("a frame sequence renders its own frames");
      },
      capture,
      base: "E-SEQ-x-webgpu-run0-page",
    });
  } catch (error) {
    assert.fail(
      `the frame-sequence page ran another step: ${error?.message ?? error}`,
    );
  }
  assert.equal(out.frameSequence.frames.length, 4);
  assert.equal(shots.length, 4);
  assert.equal(out.capture.name, "E-SEQ-x-webgpu-run0-page-f0003");
  assert.equal(out.cameraSteps, undefined);
});

// ---------------------------------------------------------------------------
// Inertness mutants of the sequencing
// ---------------------------------------------------------------------------

test("mutant: the resolution made unreachable, a change at resolved never applies", async () => {
  const mutated = await importMutated(STEPS_FILE, [
    [
      "if (resolvedAt === null && settled && zeroRun >= spec.settleReads) {",
      "if (false && resolvedAt === null && settled && zeroRun >= spec.settleReads) {",
    ],
  ]);
  const world = fakeWorld();
  const { capture } = fakeCapture(world);
  const record = await mutated.runFrameSequence({
    page: fakePage(world),
    rig: {
      dials: {
        frameSequence: {
          maxFrames: 8,
          changes: [
            {
              label: "on",
              at: "resolved",
              dials: { debugShowTerrainLOD: true },
            },
          ],
        },
      },
    },
    capture,
    base: "b",
  });
  assert.deepEqual(record.notApplied, ["on:never-applied"]);
});

test("mutant: the per-frame capture made unreachable, no frame is captured", async () => {
  const mutated = await importMutated(STEPS_FILE, [
    ["    if (capturing) {", "    if (false && capturing) {"],
  ]);
  const world = fakeWorld();
  const { capture, shots } = fakeCapture(world);
  await mutated.runFrameSequence({
    page: fakePage(world),
    rig: { dials: { frameSequence: { afterResolvedFrames: 2 } } },
    capture,
    base: "b",
  });
  assert.equal(shots.length, 0);
});

test("a change restarts the settle even when it asks for no pipeline: the frames after it are the window for the settle's milliseconds", async () => {
  // Nothing pending at any frame; the flip asks the fake for no pipeline.
  const { record } = await run(
    {
      changes: [
        {
          label: "flip",
          at: "resolved",
          dials: { enableEnhancedOcean: false },
        },
      ],
      afterResolvedFrames: 1,
    },
    { frameMs: 1000 },
  );
  // Settled at frame 2, the flip before frame 3; 3 and 4 are the window
  // (1,000 and 2,000 ms of the run would be 1,500 at frame 5).
  assert.equal(record.changes[0].appliedBeforeFrame, 3);
  assert.deepEqual(
    record.frames.map((f) => f.settled),
    [false, false, true, false, false, true, true],
  );
});
