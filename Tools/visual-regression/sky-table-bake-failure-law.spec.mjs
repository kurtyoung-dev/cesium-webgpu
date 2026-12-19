// sky-table-bake-failure-law.spec.mjs - what the sky's atmosphere tables do after a failed bake, with volumetric clouds off and on.
// @purpose Drives the real `ensureLutBindGroup` of WebGPUSkyAtmosphereRenderer.js through every failed bake (sun, extended, moon) with clouds off and on, and asserts whether the failed bake is retried and whether the tables publish: with clouds off the base sky path (no retry, published on the sun bake alone), with clouds on the retry and the stricter ready condition.
// @status ACTIVE
//
// With volumetric clouds off the sky path is the base's: a failed sun, moon or
// extended bake is not retried, the extended bake's result is not read, and
// the tables publish on the sun bake's own result. With clouds on a failed
// bake is retried on the next frame and only a complete sun bake (extended
// tables included) publishes. `cloud-curved-air-transport.spec.mjs` keeps the
// cadence and the failed-sun case; this file holds the class of failed bakes.
//
// Two scenarios per row. FIRST: the first frame's bake of that kind fails,
// the next frame changes nothing and every bake succeeds. MOVED: a first frame
// succeeds, then the light moves so that only that light's tables are dirty
// (the sun turns about the observer's up, so the observer-relative elevation
// the cloud path compares stays the same) and its bake fails, then a frame
// changes nothing. "Retried" is whether the failed kind of bake runs again on
// that last frame.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundle } from "./lib/engine-stub-bundler.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const skyRendererPath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUSkyAtmosphereRenderer.js",
);
const radius = 6378137;

async function loadEnsure() {
  const text = fs
    .readFileSync(skyRendererPath, "utf8")
    .replaceAll("\r\n", "\n");
  const engine = await bundle({
    path: skyRendererPath,
    source: `${text}\nexport { ensureLutBindGroup as __ensureLutBindGroup };\n`,
    real: [],
    realDir: path.join(root, "packages/engine/Source/Core"),
  });
  return engine.__ensureLutBindGroup;
}

function skyRig(cloudsOn) {
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
  };
  const views = {
    transmittanceView: {},
    inscatterView: {},
    moonTransmittanceView: {},
    moonInscatterView: {},
    multipleScatterView: {},
    skyViewView: {},
  };
  const bakes = { sun: 0, extended: 0, moon: 0 };
  const failing = new Set();
  const manager = {
    sunDirty: false,
    moonDirty: false,
    invalidateAtmosphereLUT() {
      this.sunDirty = true;
    },
    shouldRecomputeAtmosphereLUT() {
      const dirty = this.sunDirty;
      this.sunDirty = false;
      return dirty;
    },
    invalidateMoonAtmosphereLUT() {
      this.moonDirty = true;
    },
    shouldRecomputeMoonAtmosphereLUT() {
      const dirty = this.moonDirty;
      this.moonDirty = false;
      return dirty;
    },
    ensureAtmosphereLUTResources() {
      return views;
    },
    dispatchAtmosphereLUT(encoder, device, params, which) {
      bakes[which]++;
      return !failing.has(which);
    },
    dispatchAtmosphereExtendedLUT() {
      bakes.extended++;
      return !failing.has("extended");
    },
  };
  const device = {
    createTexture: () => ({ createView: () => ({}) }),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({ finish: () => ({}) }),
    queue: { submit() {} },
  };
  const context = {};
  Object.defineProperty(context, "performanceManager", { value: manager });
  Object.defineProperty(context, "supportsComputeShaders", { value: true });
  // The observer stands on the x axis; both lights sit 53 degrees from its up.
  const frameState = {
    frameNumber: 0,
    sunDirectionWC: { x: 0.6, y: 0.8, z: 0 },
    moonDirectionWC: { x: 0, y: 0.6, z: 0.8 },
    camera: { positionWC: { x: radius, y: 0, z: 0 } },
    atmosphericConditions: {
      lighting: {},
      weather: {},
      clouds: { enableVolumetric: cloudsOn },
    },
  };
  const skyAtmosphere = {
    _ellipsoid: { radii: { x: radius, y: radius, z: radius } },
    atmosphereLightIntensity: 50,
  };
  const cache = { lutBindGroupLayout: {} };
  return {
    manager,
    skyAtmosphere,
    views,
    bakes,
    failing,
    cache,
    frameState,
    frame(ensure) {
      frameState.frameNumber += 1;
      ensure(cache, context, device, frameState, skyAtmosphere);
    },
  };
}

/** The light whose tables a failed bake of this kind belongs to, turned so only its tables are dirty. */
function moveLight(rig, bake) {
  if (bake === "moon") {
    rig.frameState.moonDirectionWC = { x: 0, y: 0.8, z: 0.6 };
  } else {
    // A turn about the observer's up: the sun direction changes, its
    // elevation above the observer does not.
    rig.frameState.sunDirectionWC = { x: 0.6, y: 0, z: 0.8 };
  }
}

// The class: one failed bake of each kind, with clouds off and on. `published`
// is whether the tables publish on the failing first frame; `retried` whether
// the failed kind of bake runs again on the frame after the failure.
const FIRST_FRAME = [
  { bake: "sun", clouds: false, published: false, retried: false },
  { bake: "extended", clouds: false, published: true, retried: false },
  { bake: "moon", clouds: false, published: true, retried: false },
  { bake: "sun", clouds: true, published: false, retried: true },
  { bake: "extended", clouds: true, published: false, retried: true },
  { bake: "moon", clouds: true, published: true, retried: true },
];
const MOVED = [
  { bake: "sun", clouds: false, retried: false },
  { bake: "extended", clouds: false, retried: false },
  { bake: "moon", clouds: false, retried: false },
  { bake: "sun", clouds: true, retried: true },
  { bake: "extended", clouds: true, retried: true },
  { bake: "moon", clouds: true, retried: true },
];

function label(row) {
  return `a failed ${row.bake} bake with clouds ${row.clouds ? "on" : "off"}`;
}

function firstFrameOutcome(ensure, row) {
  const rig = skyRig(row.clouds);
  rig.failing.add(row.bake);
  rig.frame(ensure);
  assert.equal(rig.bakes[row.bake], 1, `${label(row)}: the bake ran once`);
  const published = rig.cache.lutReady === true;
  rig.failing.clear();
  rig.frame(ensure);
  return { published, retried: rig.bakes[row.bake] > 1 };
}

function movedOutcome(ensure, row) {
  const rig = skyRig(row.clouds);
  rig.frame(ensure);
  assert.equal(
    rig.cache.lutReady,
    true,
    `${label(row)}: the first frame publishes`,
  );
  const before = rig.bakes[row.bake];
  moveLight(rig, row.bake);
  rig.failing.add(row.bake);
  rig.frame(ensure);
  assert.equal(
    rig.bakes[row.bake],
    before + 1,
    `${label(row)}: the moved light's bake ran`,
  );
  const failedAt = rig.bakes[row.bake];
  rig.failing.clear();
  rig.frame(ensure);
  return { retried: rig.bakes[row.bake] > failedAt };
}

test("a failed bake on the first frame: retried and published as the clouds state requires", async () => {
  const ensure = await loadEnsure();
  const wrong = [];
  for (const row of FIRST_FRAME) {
    const outcome = firstFrameOutcome(ensure, row);
    if (outcome.published !== row.published) {
      wrong.push(`${label(row)}: published ${outcome.published}`);
    }
    if (outcome.retried !== row.retried) {
      wrong.push(`${label(row)}: retried ${outcome.retried}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("a failed bake after the light moved: retried only with clouds on", async () => {
  const ensure = await loadEnsure();
  const wrong = [];
  for (const row of MOVED) {
    const outcome = movedOutcome(ensure, row);
    if (outcome.retried !== row.retried) {
      wrong.push(`${label(row)}: retried ${outcome.retried}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("negative control: a turn about the observer's up changes the sun, not its observer elevation", async () => {
  // Without this, the clouds-on MOVED rows could be retried by the observer
  // path rather than by the failed bake, and would pin nothing.
  const ensure = await loadEnsure();
  const rig = skyRig(true);
  rig.frame(ensure);
  const recorded = rig.cache.lastSkyViewSunCosZenith;
  moveLight(rig, "sun");
  rig.frame(ensure);
  assert.equal(rig.bakes.sun, 2, "the turn re-bakes the sun tables");
  assert.ok(
    Math.abs(rig.cache.lastSkyViewSunCosZenith - recorded) < 1e-12,
    "and the observer elevation it records is unchanged",
  );
  rig.frame(ensure);
  assert.equal(rig.bakes.sun, 2, "so a healthy turn is not baked again");
});

async function loadLutEngine(mutate, overrides = []) {
  const file = path.join(
    path.dirname(skyRendererPath),
    "WebGPUAtmosphereLUT.ts",
  );
  const engine = await bundle({
    path: file,
    source: fs.readFileSync(file, "utf8"),
    real: [
      "WebGPUAtmosphereLUT",
      "WebGPUAtmosphereHillaireLUT",
      "WebGPUBindGroupLayoutHelpers",
      "WebGPUDeviceInvalidationBus",
      "WebGPUSkyLutDirection",
    ],
    mutate,
    overrides,
    label: "inert first sky-view retry",
  });
  return engine;
}

async function checkFirstHillaireView(engine, entry, priorRevision) {
  const ensure = await loadEnsure();
  let pending = entry;
  const attempted = [];
  const rig = extendedRig(engine.dispatchAtmosphereExtendedLUT, (name) => {
    attempted.push(name);
    return name !== pending;
  });
  const { manager, views } = rig;
  Object.assign(views, {
    skyViewRevision: priorRevision,
    paramsBuffer: {},
    paramsData: new Float32Array(24),
  });
  Object.assign(rig.skyAtmosphere, {
    hillaireLut: true,
    useScatteringLut: true,
    multipleScattering: true,
  });
  let calls = 0;
  manager.dispatchAtmosphereHillaireLUT = (encoder, device, params) => {
    calls++;
    views.device = device;
    device.queue.writeBuffer = () => {};
    device.createBindGroupLayout = () => ({});
    return engine.dispatchAtmosphereHillaireLUT(
      manager,
      encoder,
      device,
      params,
    );
  };

  rig.frame(ensure);
  assert.ok(attempted.includes(entry), entry);
  assert.equal(views.skyViewRevision, priorRevision);
  assert.notEqual(rig.cache.lutReady, true);
  rig.frame(ensure);
  if (priorRevision > 0) {
    assert.equal(calls, 1, "a previous sky write covers a later miss");
    return;
  }
  assert.equal(calls, 2, "retry the first Hillaire sky view");
  assert.equal(views.skyViewRevision, 0);
  pending = undefined;
  rig.frame(ensure);
  assert.equal(views.skyViewRevision, 1);
  assert.equal(views.hillaireSkyViewActive, true);
  assert.equal(rig.cache.lutReady, true);
  rig.frame(ensure);
  assert.equal(calls, 3, "stop after the first write");
  if (entry === "computeSkyViewHillaire") {
    assert.equal(
      attempted.filter((name) => name === "computeMultiScatterPsiHillaire")
        .length,
      1,
      "reuse the completed static tables",
    );
  }
  moveLight(rig, "sun");
  pending = "computeSkyViewHillaire";
  rig.frame(ensure);
  pending = undefined;
  rig.frame(ensure);
  assert.equal(calls, 4, "preserve the policy after a light change");
  assert.equal(views.skyViewRevision, 1);
}

test("a clear observer retries an unwritten Hillaire sky through each pending stage", async () => {
  const engine = await loadLutEngine();
  const inert = await loadLutEngine(undefined, [
    {
      basename: "WebGPUAtmosphereHillaireLUT",
      label: "inert first Hillaire sky retry",
      mutate: (text) =>
        text.replace(
          "lut.skyViewRevision === 0 &&\n    (lut.coldStartSkyViewRetries ?? 0) < MAX_COLD_START_SKY_RETRIES",
          "false",
        ),
    },
  ]);
  for (const entry of [
    "computeTransmittance",
    "computeTransmittanceHillaire",
    "computeMultiScatterPsiHillaire",
    "computeSkyViewHillaire",
  ]) {
    await checkFirstHillaireView(engine, entry, 0);
    await checkFirstHillaireView(engine, entry, 1);
    await assert.rejects(
      () => checkFirstHillaireView(inert, entry, 0),
      /retry the first Hillaire sky view/,
    );
  }
});

async function loadExtended(mutate) {
  return (await loadLutEngine(mutate)).dispatchAtmosphereExtendedLUT;
}

function extendedRig(extended, isReady) {
  const rig = skyRig(false);
  const { manager, views } = rig;
  Object.assign(views, {
    width: 64,
    inscatterHeight: 32,
    transmittanceHeight: 16,
    extendedSampler: {},
    extendedBindGroupLayout: {},
    extendedBindGroup: {},
    emptyGroup0BindGroupLayout: {},
    emptyGroup0BindGroup: {},
    skyViewRevision: 0,
    multipleScatterWritten: undefined,
  });
  Object.assign(manager, {
    _context: { supportsComputeShaders: true },
    _atmosphereLutResources: views,
    dispatchComputeIfReady(...args) {
      return isReady(args[6]);
    },
    // Forwards the caller's retry argument, as the performance manager does.
    dispatchAtmosphereExtendedLUT(encoder, device, retrySkyView) {
      rig.bakes.extended++;
      return extended(this, encoder, device, retrySkyView);
    },
  });
  return rig;
}

async function assertColdSkyRetry(extended) {
  const ensure = await loadEnsure();
  let pending = "computeSkyView";
  const rig = extendedRig(extended, (entry) => entry !== pending);
  // The sky renderer asks for the retry only when the sky view is sampled.
  rig.skyAtmosphere.useScatteringLut = true;
  const { views } = rig;
  rig.frame(ensure);
  assert.equal(views.skyViewRevision, 0);
  assert.equal(rig.cache.lutReady, true, "base sun publication is unchanged");
  rig.frame(ensure);
  assert.equal(rig.bakes.extended, 2, "retry an unwritten first sky view");
  assert.equal(views.skyViewRevision, 0);
  pending = "computeIrradiance";
  rig.frame(ensure);
  assert.equal(
    views.skyViewRevision,
    1,
    "sky wrote despite pending irradiance",
  );
  rig.frame(ensure);
  assert.equal(rig.bakes.extended, 3, "stop retrying after a sky write");
  pending = "computeSkyView";
  moveLight(rig, "sun");
  rig.frame(ensure);
  assert.equal(rig.bakes.extended, 4);
  pending = undefined;
  rig.frame(ensure);
  assert.equal(rig.bakes.extended, 4, "preserve later failure behavior");
  assert.equal(views.skyViewRevision, 1);
}

test("a missing first sky-view dispatch is retried until the shared texture has content", async () => {
  await assertColdSkyRetry(await loadExtended());
  const inert = await loadExtended((text) =>
    text.replace(
      "lut.skyViewRevision === 0 &&\n    (lut.coldStartSkyViewRetries ?? 0) < MAX_COLD_START_SKY_RETRIES",
      "false",
    ),
  );
  await assert.rejects(
    () => assertColdSkyRetry(inert),
    /retry an unwritten first sky view/,
  );
});

// With `useScatteringLut` unset nothing samples the sky view, and the sky
// renderer passes `retrySkyView` false: a missed first sky view stays missed.
async function assertUnsampledSkyNoRetry(extended) {
  const ensure = await loadEnsure();
  const rig = extendedRig(extended, (entry) => entry !== "computeSkyView");
  const { views } = rig;
  rig.frame(ensure);
  assert.equal(views.skyViewRevision, 0);
  assert.equal(rig.bakes.extended, 1);
  assert.equal(rig.cache.lutReady, true, "base sun publication is unchanged");
  rig.frame(ensure);
  rig.frame(ensure);
  assert.equal(
    rig.bakes.extended,
    1,
    "an unsampled sky view schedules no re-bake",
  );
  assert.equal(views.skyViewRevision, 0);
}

test("a missing first sky-view dispatch is not retried when nothing samples the sky view", async () => {
  await assertUnsampledSkyNoRetry(await loadExtended());
  const ungated = await loadExtended((text) =>
    text.replace(
      "retrySkyView &&\n    lut.skyViewRevision === 0",
      "lut.skyViewRevision === 0",
    ),
  );
  await assert.rejects(
    () => assertUnsampledSkyNoRetry(ungated),
    /an unsampled sky view schedules no re-bake/,
  );
});

async function assertColdMultipleScattering(extended) {
  const ensure = await loadEnsure();
  let pending = "computeMultipleScattering";
  const rig = extendedRig(extended, (entry) => entry !== pending);
  rig.skyAtmosphere.multipleScattering = true;
  const { views, cache, bakes } = rig;
  rig.frame(ensure);
  assert.equal(views.skyViewRevision, 1, "the sky pass itself succeeded");
  assert.equal(cache.lutReady, true, "publish the available base sky");
  rig.frame(ensure);
  assert.equal(
    bakes.extended,
    2,
    "retry the first missing multiple-scattering write",
  );
  assert.equal(views.skyViewRevision, 2);
  pending = "computeIrradiance";
  rig.frame(ensure);
  assert.equal(bakes.extended, 3);
  assert.equal(views.multipleScatterWritten, true);
  rig.frame(ensure);
  assert.equal(bakes.extended, 3, "pending irradiance alone does not retry");
  pending = "computeMultipleScattering";
  moveLight(rig, "sun");
  rig.frame(ensure);
  assert.equal(bakes.extended, 4);
  pending = undefined;
  rig.frame(ensure);
  assert.equal(bakes.extended, 4, "retain the existing table on a later miss");
  assert.equal(views.skyViewRevision, 4);
}

test("a written sky view can still lack its first multiple-scattering table", async () => {
  await assertColdMultipleScattering(await loadExtended());
  const inert = await loadExtended((text) =>
    text.replace(
      "lut.multipleScatterWritten = msOk;",
      "lut.multipleScatterWritten = true;",
    ),
  );
  await assert.rejects(
    () => assertColdMultipleScattering(inert),
    /retry the first missing multiple-scattering write/,
  );
});

async function assertScatteringOnDemand(engine) {
  const ensure = await loadEnsure();
  let pending = true;
  const rig = extendedRig(
    engine.dispatchAtmosphereExtendedLUT,
    (entry) => entry !== "computeMultipleScattering" || !pending,
  );
  const { skyAtmosphere, bakes, views } = rig;
  rig.manager.ensureAtmosphereLUTResources = function (device) {
    views.device = device;
    return engine.ensureAtmosphereLUTResources(this, device);
  };
  rig.frame(ensure);
  rig.frame(ensure);
  assert.equal(bakes.extended, 1, "leave the default sky at rest");
  assert.equal(views.skyViewRevision, 1);
  skyAtmosphere.multipleScattering = true;
  rig.frame(ensure);
  assert.equal(bakes.extended, 2, "retry on first use without a Sun change");
  skyAtmosphere.multipleScattering = false;
  rig.frame(ensure);
  assert.equal(bakes.extended, 2, "turning the effect off stops the retry");
  pending = false;
  skyAtmosphere.multipleScattering = true;
  rig.frame(ensure);
  rig.frame(ensure);
  assert.equal(bakes.extended, 3, "one successful write ends the retry");
  assert.equal(views.multipleScatterWritten, true);
}

test("an unused multiple-scattering texture waits for the first request", async () => {
  await assertScatteringOnDemand(await loadLutEngine());
  const inert = await loadLutEngine((text) =>
    text.replace(
      "multipleScatterWritten: cached!.multipleScatterWritten,",
      "multipleScatterWritten: undefined,",
    ),
  );
  await assert.rejects(
    () => assertScatteringOnDemand(inert),
    /retry on first use without a Sun change/,
  );
});
