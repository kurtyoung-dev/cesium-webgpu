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
