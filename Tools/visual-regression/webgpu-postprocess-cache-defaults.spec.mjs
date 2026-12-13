// webgpu-postprocess-cache-defaults.spec.mjs — characterization of the WebGPU
// post-process cache a stage collection is given. Pure Node: no browser, no
// GPU, no build.
//
// @purpose Executes the real WebGPU post-process bridge through its public exports and pins, field by field and in order, the cache the sync gives a collection, the defaults a cache-less configure runs on, and the tone-mapper map that fills `tonemapMode`.
// @status ACTIVE
//
// ── WHAT THIS PINS ──────────────────────────────────────────────────────────
//
// Today's behaviour, not a judgement of it. The cache a collection receives on
// its first sync is the default cache with seven fields then written by the
// sync itself; every other field is the default as it stands. The table below
// is that cache, every field, in the order the cache object carries them.
//
// One case pins a known disagreement (D5): the default cache says tone mapping
// is off, but the sync falls back to ON when the collection has no
// `_tonemapping` stage, so a collection the sync has seen reads
// `tonemappingEnabled: true`. The configure pass overwrites it with the scene's
// `highDynamicRange` every frame; this spec records the cache as it is.
//
// ── HOW IT REACHES THE CODE ─────────────────────────────────────────────────
//
// Through the bridge's public exports only (`updateWebGPUPostProcessStages`,
// `configureWebGPUPostProcessPipeline`), bundled from a synthetic entry with
// every module under `Renderer/WebGPU/` kept real (`realDir`), so the code runs
// wherever in that directory it is defined. No source text is read or
// matched. Modules outside that directory are Proxy stubs; the pipeline is a
// recording object, never the real class.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const engineWebGPU = resolve(
  directory,
  "../../packages/engine/Source/Renderer/WebGPU",
);

// Module-scope code in the real WebGPU modules may read these bitfield
// globals, which Node does not define. No assertion reads a usage flag.
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

/** Every source file of the directory, scanned for stub bindings up front. */
function directorySources() {
  return readdirSync(engineWebGPU, { recursive: true })
    .map(String)
    .filter((name) => /\.(ts|js)$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => join(engineWebGPU, name));
}

const bridge = await bundle({
  path: resolve(engineWebGPU, "__pp-cache-defaults-entry.ts"),
  source: [
    "export {",
    "  updateWebGPUPostProcessStages,",
    "  configureWebGPUPostProcessPipeline,",
    '} from "./WebGPUPostProcessStageCollection.js";',
  ].join("\n"),
  real: [],
  realDir: engineWebGPU,
  preseed: directorySources(),
});

/**
 * The cache the first sync gives a collection with no stages, no tone-mapping
 * stage and no tone-mapper, every field in the order the cache carries it.
 * `[field, value, origin]`: origin `sync` means the sync wrote it this call,
 * `default` means it is the default cache's own value.
 */
const FIRST_SYNC_CACHE = Object.freeze([
  ["initialized", true, "sync"],
  ["fxaaEnabled", false, "sync"],
  ["tonemappingEnabled", true, "sync (D5: the fallback is true)"],
  ["tonemapMode", 4, "sync (PBR_NEUTRAL for an absent tone-mapper)"],
  ["ambientOcclusionEnabled", false, "sync"],
  ["bloomEnabled", false, "sync"],
  ["depthOfFieldEnabled", false, "sync"],
  ["godRayEnabled", false, "default"],
  ["godRayInitialized", false, "default"],
  ["sunHaloEnabled", false, "default"],
  ["sunHaloInitialized", false, "default"],
  ["sunBloomEnabled", false, "default"],
  ["sunBloomInitialized", false, "default"],
  ["heatShimmerEnabled", false, "default"],
  ["heatShimmerInitialized", false, "default"],
  ["coldOpticsEnabled", false, "default"],
  ["coldOpticsInitialized", false, "default"],
  ["aerialPerspectiveEnabled", false, "default"],
  ["aerialPerspectiveInitialized", false, "default"],
  ["colorGradingEnabled", false, "default"],
  ["colorGradingInitialized", false, "default"],
  ["bloomInitialized", false, "default"],
  ["aoInitialized", false, "default"],
  ["dofInitialized", false, "default"],
  ["bloomContrast", 128.0, "default"],
  ["bloomBrightness", -0.3, "default"],
  ["bloomDelta", 1.0, "default"],
  ["bloomSigma", 2.0, "default"],
  ["bloomStepSize", 1.0, "default"],
  ["bloomGlowOnly", false, "default"],
  ["aoIntensity", 3.0, "default"],
  ["aoBias", 0.1, "default"],
]);

function firstSync(collection) {
  bridge.updateWebGPUPostProcessStages(collection, { frameNumber: 1 });
  return collection._webgpuCache;
}

/**
 * A recording pipeline: every call is logged by name and arguments; the
 * effect slots read null so no effect is added; any other member is a no-op.
 */
function recordingPipeline() {
  const calls = [];
  const slots = {
    taaEffect: null,
    motionBlurEffect: null,
    bloomEffect: null,
    ambientOcclusionEffect: null,
    depthOfFieldEffect: null,
    sunHaloEffect: null,
    sunBloomEffect: null,
    godRayEffect: null,
    heatShimmerEffect: null,
    coldOpticsEffect: null,
    aerialPerspectiveEffect: null,
    hasColorGradingStage: false,
  };
  const pipeline = new Proxy(slots, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === "symbol") return undefined;
      return (...args) => {
        calls.push([key, ...args]);
      };
    },
    set(target, key, value) {
      calls.push([`set ${String(key)}`, value]);
      return true;
    },
  });
  return { pipeline, calls };
}

test("the first sync gives a stage-less collection today's cache, every field in order", () => {
  const cache = firstSync({});
  assert.deepEqual(
    Object.keys(cache),
    FIRST_SYNC_CACHE.map(([field]) => field),
    "the cache's fields, in order",
  );
  for (const [field, value, origin] of FIRST_SYNC_CACHE) {
    assert.equal(cache[field], value, `${field} (${origin})`);
  }
});

test("the first sync clears the collection's changed flag and keeps its cache across syncs", () => {
  const collection = { _activeStagesChanged: true };
  const cache = firstSync(collection);
  assert.equal(collection._activeStagesChanged, false);
  bridge.updateWebGPUPostProcessStages(collection, { frameNumber: 2 });
  assert.equal(
    collection._webgpuCache,
    cache,
    "the second sync reuses the object",
  );
});

test("D5 pinned: tonemappingEnabled is true without a `_tonemapping` stage, against the default's false", () => {
  assert.equal(
    firstSync({}).tonemappingEnabled,
    true,
    "absent stage: the fallback",
  );
  assert.equal(
    firstSync({ _tonemapping: { enabled: false } }).tonemappingEnabled,
    false,
    "a present stage is read",
  );
  assert.equal(
    firstSync({ _tonemapping: { enabled: true } }).tonemappingEnabled,
    true,
  );
});

test("the sync reads each collection flag it owns", () => {
  const cache = firstSync({
    fxaa: { enabled: true },
    bloom: { enabled: true },
    ambientOcclusion: { enabled: true },
    _stages: [{ name: "czm_depth_of_field", enabled: true }],
  });
  assert.equal(cache.fxaaEnabled, true);
  assert.equal(cache.bloomEnabled, true);
  assert.equal(cache.ambientOcclusionEnabled, true);
  assert.equal(cache.depthOfFieldEnabled, true);
});

// The public tone-mapper option, as the collection stores it, to the WebGPU
// mode the cache carries: REINHARD 0, ACES 1, FILMIC 2, MODIFIED_REINHARD 3,
// PBR_NEUTRAL 4, and PBR_NEUTRAL for anything else.
const TONEMAPPER_TO_MODE = Object.freeze([
  ["REINHARD", 0],
  ["ACES", 1],
  ["FILMIC", 2],
  ["MODIFIED_REINHARD", 3],
  ["PBR_NEUTRAL", 4],
  ["AGX", 5],
  ["UNKNOWN_OP", 4],
  ["reinhard", 4],
  [undefined, 4],
]);

test("the tone-mapper the collection stores maps to today's mode", () => {
  for (const [tonemapper, mode] of TONEMAPPER_TO_MODE) {
    assert.equal(
      firstSync({ _tonemapper: tonemapper }).tonemapMode,
      mode,
      `_tonemapper ${tonemapper}`,
    );
    assert.equal(
      firstSync({ tonemapper }).tonemapMode,
      mode,
      `public tonemapper ${tonemapper} when _tonemapper is absent`,
    );
  }
  assert.equal(
    firstSync({ _tonemapper: "ACES", tonemapper: "FILMIC" }).tonemapMode,
    1,
    "the stored `_tonemapper` wins over the public getter",
  );
});

test("a configure with no cache runs on a fresh default and stores nothing", () => {
  const collection = {};
  const { pipeline, calls } = recordingPipeline();
  bridge.configureWebGPUPostProcessPipeline(
    pipeline,
    collection,
    {},
    "bgra8unorm",
    {},
  );
  assert.equal(collection._webgpuCache, undefined, "the default is not stored");
  const named = (name) => calls.filter((call) => call[0] === name);
  // The default's own tone-mapping mode, REINHARD 0, not the sync's 4.
  assert.deepEqual(named("setTonemappingMode"), [["setTonemappingMode", 0]]);
  assert.deepEqual(named("setStageEnabled"), [
    ["setStageEnabled", "TAA", false],
    ["setStageEnabled", "MotionBlur", false],
    ["setStageEnabled", "FXAA", false],
    ["setStageEnabled", "Tonemap", false],
    ["setStageEnabled", "ColorGrading", false],
    ["setStageEnabled", "Bloom", false],
    ["setStageEnabled", "AmbientOcclusion", false],
    ["setStageEnabled", "DepthOfField", false],
  ]);
  assert.deepEqual(named("setTonemappingExposure"), [
    ["setTonemappingExposure", 1],
  ]);
  assert.deepEqual(named("setTonemapDither"), [["setTonemapDither", 0]]);
});
