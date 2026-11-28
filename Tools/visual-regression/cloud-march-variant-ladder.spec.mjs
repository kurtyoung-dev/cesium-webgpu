// @purpose Runs the shipped cloud march selector, recipe functions and pipeline variant cache over the classes the
// full-quality single-deck march touches: the opt-in dial, every runtime change of an input the variant folds or
// requires (no frame goes undrawn while a drawable pipeline is resident), each selector guard, and the exact families.
// @status ACTIVE
//
// The requests and selections are the renderer's own `requestCloudMarchPipeline` and `selectCloudMarchPipeline`,
// extracted from its source by the recipe runtime kit, over the actual recipe and pipeline modules. A pipeline compiles
// only when the spec settles its pending request, as a later frame would find it.
import test from "node:test";
import assert from "node:assert/strict";
import {
  engine,
  kit,
  H,
  E,
  P,
  packed,
  sourceOff,
  tick,
} from "./cloud-realized-preview/support.mjs";

const FULL = E.CLOUD_SINGLE_DECK_FULL;
const NEUTRAL_HI = H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_MORPHOLOGY_BASE_ONLY;
const EMIT = H.CLOUD_MARCH_EMIT_RECONSTRUCTION;
const PREVIEW_FAMILY = E.CLOUD_SINGLE_DECK_PREVIEW | E.CLOUD_REALIZED_PREVIEW;
const MATERIAL = E.CLOUD_WEATHER_MATERIAL;
const RESET = engine.load(
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudTemporalHistory.ts",
).CLOUD_TEMPORAL_RESET_RESOURCE;
const BAKED = P.CLOUD_QF_NOISE_BAKED,
  PLANET = P.CLOUD_QF_PLANET_DENSITY,
  PRECISE = P.CLOUD_QF_HIGH_PRECISION,
  CONE = P.CLOUD_QF_LIGHT_CONE,
  DECKS = P.CLOUD_QF_MULTI_DECK;
const NEUTRAL_FLAGS = BAKED | PLANET | PRECISE;

const resolve = (e, d, features, emit, knownOff, dial) =>
  e.recipe.cloudMarchDefinesExt(d, features, false, emit, knownOff, dial);

function frame(flags, slots = {}) {
  const d = packed();
  d[74] = flags;
  for (const [slot, value] of Object.entries(slots)) d[slot] = value;
  return d;
}

const ON = { cloudWeatherMap: false, cloudSingleDeckSpecialization: true };
const STATES = {
  variant: { config: ON, flags: NEUTRAL_FLAGS },
  "weather map on": {
    config: { ...ON, cloudWeatherMap: true },
    flags: NEUTRAL_FLAGS,
  },
  "external provider": {
    config: { ...ON, weatherProvider: { getPackedTexture: () => null } },
    flags: NEUTRAL_FLAGS,
  },
  "multi-deck": {
    config: { ...ON, cloudMultiDeck: true },
    flags: NEUTRAL_FLAGS | DECKS,
  },
  "low precision": {
    config: { ...ON, cloudHighPrecision: false },
    flags: BAKED | PLANET,
  },
  "flat density domain": { config: ON, flags: BAKED | PRECISE },
  "dial off": { config: { cloudWeatherMap: false }, flags: NEUTRAL_FLAGS },
};
const dialOff = (state) => ({
  ...state,
  config: { ...state.config, cloudSingleDeckSpecialization: false },
});
// Every runtime change of an input the variant folds or requires, on a no-cone
// tier, into the variant and out of it.
const TOGGLES = Object.keys(STATES)
  .filter((name) => name !== "variant")
  .flatMap((name) => [
    [`enter the variant from ${name}`, STATES[name], STATES.variant],
    [`leave the variant for ${name}`, STATES.variant, STATES[name]],
  ]);

function driver(subject = engine) {
  const c = kit.caller(subject);
  const f = kit.fixture(subject);
  f.cache.uniformData = packed();
  const set = (state) => {
    f.cache.realizedPreviewSourceOff = sourceOff(state.config);
    f.cache.singleDeckSpecialization =
      state.config.cloudSingleDeckSpecialization === true;
    f.cache.uniformData[74] = state.flags;
  };
  const draw = (format = "bgra8unorm", progressive = false) =>
    c.selectCloudMarchPipeline(f.context, f.cache, format, progressive);
  const compile = async () => {
    for (let i = 0; i < f.pending.length; i++)
      if (!f.pending[i].done) {
        f.pending[i].done = true;
        f.settle(i);
      }
    await tick();
  };
  return {
    c,
    f,
    set,
    draw,
    compile,
    async settle(state) {
      set(state);
      draw();
      await compile();
      return draw();
    },
  };
}
const key = (pipeline) => pipeline?.label.replace("ProceduralClouds ", "");

// One row per guard or decision of the selector. `on` is the extension the
// request resolves with the dial set, `off` without it.
const SELECTOR = [
  ["the ruled frame", NEUTRAL_FLAGS, {}, {}, 0, true, FULL, 0],
  ["multi-deck frame", NEUTRAL_FLAGS | DECKS, {}, {}, 0, true, 0, 0],
  ["light-cone frame", NEUTRAL_FLAGS | CONE, {}, {}, 0, true, 0, 0],
  ["low-precision frame", BAKED | PLANET, {}, {}, 0, true, 0, 0],
  ["flat-domain frame", BAKED | PRECISE, {}, {}, 0, true, 0, 0],
  ["procedural-noise frame", PLANET | PRECISE, {}, {}, 0, true, 0, 0],
  ["non-base morphology", NEUTRAL_FLAGS, { 75: 1 }, {}, 0, true, 0, 0],
  ["weather source on", NEUTRAL_FLAGS, {}, {}, 0, false, 0, 0],
  [
    "preview request",
    NEUTRAL_FLAGS,
    {},
    { preview: true },
    0,
    true,
    PREVIEW_FAMILY,
    PREVIEW_FAMILY,
  ],
  ["reconstruction emission", NEUTRAL_FLAGS, {}, {}, EMIT, true, 0, 0],
  ["optional feature", NEUTRAL_FLAGS, {}, { vertical: true }, 0, true, 0, 0],
  [
    "typed material",
    NEUTRAL_FLAGS,
    {},
    { materials: true },
    0,
    true,
    MATERIAL,
    MATERIAL,
  ],
  [
    "selected full family",
    NEUTRAL_FLAGS,
    {},
    { selectedDefinesHi: NEUTRAL_HI, selectedDefinesExt: FULL },
    EMIT,
    true,
    FULL,
    0,
  ],
  [
    "primary-reuse full family",
    NEUTRAL_FLAGS | DECKS,
    {},
    { primaryReuseDefinesHi: NEUTRAL_HI, primaryReuseDefinesExt: FULL },
    0,
    false,
    FULL,
    0,
  ],
  [
    "selected ordinary family",
    NEUTRAL_FLAGS,
    {},
    { selectedDefinesHi: NEUTRAL_HI, selectedDefinesExt: 0 },
    EMIT,
    true,
    0,
    0,
  ],
  [
    "selected full family with a non-neutral high word",
    NEUTRAL_FLAGS,
    {},
    { selectedDefinesHi: H.CLOUD_NOISE_BAKED_ONLY, selectedDefinesExt: FULL },
    0,
    true,
    0,
    0,
  ],
  [
    "mixed pair: a primary-reuse extension without its high word outranks the selected full family",
    NEUTRAL_FLAGS,
    {},
    {
      selectedDefinesHi: NEUTRAL_HI,
      selectedDefinesExt: FULL,
      primaryReuseDefinesExt: MATERIAL,
    },
    0,
    true,
    MATERIAL,
    MATERIAL,
  ],
  [
    "extension word without a recipe",
    NEUTRAL_FLAGS,
    {},
    { selectedDefinesExt: FULL },
    0,
    true,
    0,
    0,
  ],
];

// Every row is checked before the one assertion, so a red names each row that
// disagrees.
function assertRows(rows, check) {
  const wrong = [];
  for (const row of rows) wrong.push(...check(row));
  assert.equal(wrong.join("; "), "");
}

test("each selector decision resolves the ruled extension with the dial on and off", () => {
  assertRows(
    SELECTOR,
    ([name, flags, slots, features, emit, knownOff, on, off]) => {
      const d = frame(flags, slots);
      const wrong = [];
      if (resolve(engine, d, features, emit, knownOff, true) !== on)
        wrong.push(name);
      if (resolve(engine, d, features, emit, knownOff, false) !== off)
        wrong.push(name + " (dial off)");
      return wrong;
    },
  );
});

const FORECAST = [
  ["neutral source-off scene", {}, FULL],
  ["weather map on", { cloudWeatherMap: true }, 0],
  ["weather map unset", { cloudWeatherMap: undefined }, 0],
  ["external provider", { weatherProvider: {} }, 0],
  ["multi-deck scene", { cloudMultiDeck: true }, 0],
  ["low precision", { cloudHighPrecision: false }, 0],
  ["light-cone tier", { cloudVolumetricQuality: "medium" }, 0],
  // The escape hatch: a quality other than the baked one marches live noise.
  ["live-noise escape hatch", { cloudQuality: 96 }, 0],
  [
    "progressive single deck",
    { cloudProgressiveStartup: true },
    PREVIEW_FAMILY,
  ],
  [
    "progressive multi-deck",
    { cloudProgressiveStartup: true, cloudMultiDeck: true },
    0,
  ],
];

test("the forecast takes the specialization only for the ruled scene, and only with the dial set", () => {
  assertRows(FORECAST, ([name, options, on]) => {
    const config = {
      cloudVolumetricQuality: "cinematic",
      cloudWeatherMap: false,
      ...options,
    };
    const forecast = (dial) =>
      engine.recipe.initialCloudMarchRecipe(
        { ...config, cloudSingleDeckSpecialization: dial },
        800,
        "bgra8unorm",
      )?.definesExt ?? 0;
    const wrong = [];
    if (forecast(true) !== on) wrong.push(name);
    if (forecast(false) !== (on & ~FULL)) wrong.push(name + " (dial off)");
    return wrong;
  });
});

test("with the dial off no request, forecast, module or pipeline carries the full-quality bit", async () => {
  const features = [
    {},
    { preview: true },
    { materials: true },
    { vertical: true },
    { selectedDefinesHi: NEUTRAL_HI, selectedDefinesExt: 0 },
    { primaryReuseDefinesHi: NEUTRAL_HI, primaryReuseDefinesExt: 0 },
  ];
  for (let flags = 0; flags < 32; flags++) {
    const bits =
      (flags & 1 ? BAKED : 0) |
      (flags & 2 ? PLANET : 0) |
      (flags & 4 ? PRECISE : 0) |
      (flags & 8 ? CONE : 0) |
      (flags & 16 ? DECKS : 0);
    for (const request of features)
      for (const emit of [0, EMIT])
        for (const knownOff of [true, false]) {
          const d = frame(bits);
          const off = resolve(engine, d, request, emit, knownOff, false);
          const on = resolve(engine, d, request, emit, knownOff, true);
          assert.equal(off & FULL, 0);
          assert(
            on === off || (on === FULL && off === 0),
            "the dial only adds the bit",
          );
        }
  }
  for (const quality of ["low", "medium", "high", "cinematic", "auto"])
    for (const cloudWeatherMap of [false, true, undefined])
      for (const cloudProgressiveStartup of [undefined, true])
        for (const cloudMultiDeck of [undefined, true]) {
          const recipe = engine.recipe.initialCloudMarchRecipe(
            {
              cloudVolumetricQuality: quality,
              cloudWeatherMap,
              cloudProgressiveStartup,
              cloudMultiDeck,
            },
            800,
            "bgra8unorm",
          );
          assert.equal((recipe?.definesExt ?? 0) & FULL, 0, quality);
        }
  // The whole runtime class below, driven with the dial off from the start.
  for (const [name, from, to] of TOGGLES) {
    const drive = driver();
    await drive.settle(dialOff(from));
    await drive.settle(dialOff(to));
    assert.equal(drive.f.cache.selectedMarchDefinesExt & FULL, 0, name);
    for (const row of drive.f.descriptors)
      assert.equal(row.definesExt & FULL, 0, name);
    for (const module of drive.f.modules)
      assert.equal(module.label.includes("definesExt=16384"), false, name);
  }
});

test("a change into or out of the variant draws the resident pipeline until the requested one is ready", async () => {
  for (const [name, from, to] of TOGGLES) {
    const drive = driver();
    const before = await drive.settle(from);
    assert.ok(before, name + ": the settled frame draws");
    const module = drive.f.cache.maskShaderModule;
    const selected = drive.f.cache.selectedMarchDefinesExt;
    const requests = drive.f.pending.length;
    drive.f.cache.temporalHistoryPendingResetReasons = 0;
    drive.set(to);
    const during = drive.draw();
    assert.ok(
      during === before,
      name + ": the frame draws the resident pipeline",
    );
    assert.equal(
      drive.f.cache.selectedMarchDefinesExt,
      selected,
      name + ": selected family while the stand-in draws",
    );
    assert.equal(
      drive.f.pending.length,
      requests + 1,
      name + ": only the requested recipe compiles",
    );
    assert.notEqual(
      key(before),
      drive.f.pending.at(-1).d.name.replace("ProceduralClouds ", ""),
      name,
    );
    assert.ok(
      drive.f.cache.maskShaderModule === module,
      name + ": mask module",
    );
    assert.equal(
      drive.f.cache.temporalHistoryPendingResetReasons & RESET,
      0,
      name + ": the history continues while the same pipeline draws",
    );
    await drive.compile();
    const after = drive.draw();
    assert.ok(
      after && after !== before,
      name + ": the requested pipeline takes over",
    );
    assert.equal(
      (drive.f.cache.selectedMarchDefinesExt & FULL) !== 0,
      to === STATES.variant,
      name + ": selected family",
    );
    assert.ok(
      drive.f.cache.maskShaderModule !== module,
      name + ": mask follows",
    );
    assert.notEqual(
      drive.f.cache.temporalHistoryPendingResetReasons & RESET,
      0,
      name + ": the history restarts at the hand-over",
    );
  }
});

const ORDINARY_MODULE = `ProceduralClouds shader (definesHi=${NEUTRAL_HI})`;
const FEATURES = [
  ["typed-material", "weatherMaterialsRequested"],
  ["deep-shadow", "deepShadowActive"],
  ["density-moments", "densityMomentsEnabled"],
  ["spatial-occupancy", "spatialOccupancyActive"],
];
// Every change that makes a frame eligible for the variant while the drawn
// march is not that frame's ordinary counterpart. `steps` runs from a fresh
// driver; the last step makes the frame eligible. `expect` is "counterpart"
// (its compiled ordinary counterpart draws) or "waits" (nothing that can draw
// it is compiled: the frame waits for the one march it requested).
const ELIGIBLE = [
  ...FEATURES.flatMap(([name, field]) => [
    [
      `${name}: the weather map and the feature off together`,
      [
        [STATES["weather map on"], { [field]: true }],
        [STATES.variant, { [field]: false }],
      ],
      "counterpart",
    ],
    [
      `${name}: the weather map off, then the feature off`,
      [
        [STATES["weather map on"], { [field]: true }],
        [STATES.variant, { [field]: true }],
        [STATES.variant, { [field]: false }],
      ],
      "counterpart",
    ],
    [
      `${name}: the dial on and the feature off together`,
      [
        [STATES["dial off"], { [field]: true }],
        [STATES.variant, { [field]: false }],
      ],
      "counterpart",
    ],
  ]),
  [
    "multi-deck off from a typed-material march",
    [
      [STATES["multi-deck"], { weatherMaterialsRequested: true }],
      [STATES.variant, { weatherMaterialsRequested: false }],
    ],
    "counterpart",
  ],
  ["a cold start", [[STATES.variant, {}]], "waits"],
  [
    "a drawn regional-heights march whose ordinary counterpart never compiled",
    [
      [STATES["dial off"], { weatherVerticalRequested: true }],
      [STATES.variant, { weatherVerticalRequested: false }],
    ],
    "waits",
  ],
  [
    "a drawn march of another format",
    [
      [STATES["dial off"], {}],
      [STATES.variant, {}, "rgba16float"],
    ],
    "waits",
  ],
];

test("a frame eligible for the variant draws its compiled ordinary counterpart, whatever march drew before", async () => {
  for (const [name, steps, expect] of ELIGIBLE) {
    const drive = driver();
    let drawn = null;
    for (const [state, fields] of steps.slice(0, -1)) {
      Object.assign(drive.f.cache, fields);
      drive.set(state);
      drive.draw();
      await drive.compile();
      drawn = drive.draw();
      assert.ok(drawn, name + ": the setup frame draws");
    }
    const [state, fields, format = "bgra8unorm"] = steps.at(-1);
    const requests = drive.f.pending.length;
    const modules = drive.f.modules.length;
    drive.f.cache.temporalHistoryPendingResetReasons = 0;
    Object.assign(drive.f.cache, fields);
    drive.set(state);
    const during = drive.draw(format);
    assert.equal(
      drive.f.pending.length,
      requests + 1,
      name + ": only the variant compiles",
    );
    assert.equal(
      drive.f.pending.at(-1).d.name,
      `ProceduralClouds ${format}:${NEUTRAL_HI}:ext=${FULL}`,
      name + ": the variant is requested",
    );
    assert.equal(drive.f.modules.length, modules + 1, name + ": one module");
    if (expect === "waits") {
      assert.ok(during === null, name + ": the frame waits");
    } else {
      assert.equal(
        key(during),
        `bgra8unorm:${NEUTRAL_HI}`,
        name + ": the frame draws its ordinary counterpart",
      );
      assert.ok(during !== drawn, name + ": not the march drawn before");
      assert.equal(drive.f.cache.selectedMarchDefinesExt, 0, name);
      assert.equal(
        drive.f.cache.maskShaderModule.label,
        ORDINARY_MODULE,
        name + ": the mask and shadow follow the counterpart",
      );
      assert.notEqual(
        drive.f.cache.temporalHistoryPendingResetReasons & RESET,
        0,
        name + ": the history restarts at the counterpart",
      );
    }
    drive.f.cache.temporalHistoryPendingResetReasons = 0;
    await drive.compile();
    const after = drive.draw(format);
    assert.equal(
      key(after),
      `${format}:${NEUTRAL_HI}:ext=${FULL}`,
      name + ": the variant takes over",
    );
    assert.equal(
      drive.f.cache.maskShaderModule.label,
      `${ORDINARY_MODULE} (definesExt=${FULL})`,
      name + ": the mask and shadow follow the variant",
    );
    assert.notEqual(
      drive.f.cache.temporalHistoryPendingResetReasons & RESET,
      0,
      name + ": the history restarts at the variant",
    );
  }
});

// The preview transitions: a drawn realized preview and a requested plain
// single-deck preview of the same high word, both ways, dial off and on. The
// outcome is main's: the requested preview compiles while nothing draws, then
// it draws.
const PREVIEWS = [true, false].flatMap((dial) =>
  [
    ["realized to plain", true, false],
    ["plain to realized", false, true],
  ].map(([name, fromOff, toOff]) => [
    `${name}, dial ${dial ? "on" : "off"}`,
    {
      config: {
        cloudWeatherMap: fromOff ? false : true,
        cloudSingleDeckSpecialization: dial,
      },
      flags: NEUTRAL_FLAGS,
    },
    {
      config: {
        cloudWeatherMap: toOff ? false : true,
        cloudSingleDeckSpecialization: dial,
      },
      flags: NEUTRAL_FLAGS,
    },
  ]),
);

test("a preview transition draws nothing in place of the requested preview, as main does", async () => {
  for (const [name, from, to] of PREVIEWS) {
    const drive = driver();
    drive.set(from);
    drive.draw("bgra8unorm", true);
    await drive.compile();
    const before = drive.draw("bgra8unorm", true);
    assert.ok(before, name + ": the first preview draws");
    const requests = drive.f.pending.length;
    drive.set(to);
    assert.ok(
      drive.draw("bgra8unorm", true) === null,
      name + ": nothing stands in for the requested preview",
    );
    assert.equal(drive.f.pending.length, requests + 1, name + ": one compile");
    await drive.compile();
    const after = drive.draw("bgra8unorm", true);
    assert.ok(
      after && after !== before,
      name + ": the requested preview draws",
    );
  }
});

test("leaving the variant for another color format draws nothing in its place, as main does", async () => {
  const drive = driver();
  assert.ok(await drive.settle(STATES.variant), "the variant draws");
  drive.set(STATES["multi-deck"]);
  assert.equal(
    drive.draw("rgba16float"),
    null,
    "a drawn variant of another format does not stand in",
  );
});

test("a drawable frame of the actual renderer carries the resolved dial into the march request", async () => {
  const { loadCentral, prepare, fixture } =
    await import("./cloud-view-resource-lifecycle-caller.support.mjs");
  const central = await loadCentral();
  for (const dial of [false, true]) {
    const f = fixture(central, false);
    f.config = {
      ...f.config,
      cloudWeatherMap: false,
      cloudSingleDeckSpecialization: dial,
    };
    assert.equal(prepare(central, f).kind, "prepared");
    assert.equal(
      f.context._cloudCache.singleDeckSpecialization,
      dial,
      `the frame's request reads the dial (${dial})`,
    );
  }
});

test("the exact families keep the bit only with the dial on", () => {
  const c = kit.caller(engine);
  for (const dial of [true, false])
    for (const [exact, emit] of [
      [{ selectedDefinesHi: NEUTRAL_HI, selectedDefinesExt: FULL }, true],
      [
        { primaryReuseDefinesHi: NEUTRAL_HI, primaryReuseDefinesExt: FULL },
        false,
      ],
      [
        { primaryReuseDefinesHi: NEUTRAL_HI, primaryReuseDefinesExt: FULL },
        true,
      ],
    ]) {
      const f = kit.fixture(engine);
      f.cache.uniformData = packed();
      f.cache.realizedPreviewSourceOff = true;
      f.cache.singleDeckSpecialization = dial;
      c.requestCloudMarchPipeline(
        f.context,
        f.cache,
        "rgba16float",
        emit,
        exact,
      );
      assert.equal(f.descriptors.length, 1);
      assert.equal(
        f.descriptors[0].definesExt,
        dial ? FULL : 0,
        `dial ${dial}`,
      );
    }
});
