// gpu-pass-timing-blind-spots.spec.mjs - the MSAA demand resolve reaches the GPU pass profiler, and the globe logical counters only observe.
// @purpose Runs the real ensureSceneRendererColorResolved (WebGPUSceneRendererFrustumAndOpaquePasses.ts) on a recording encoder and pins that the resolve pass asks the context for timestamp writes under its own label when per-pass GPU timing is armed and opens with the exact descriptor when it is not; and runs the real globe frame-reuse and tile fast-path functions (WebGPUGlobeTileFastPath.ts) to pin that a frame counted by the logical counters takes the same frame-prep reuse, shared effects bind group, fast-path lookup and fast-path recording decisions as an uncounted one, that those functions leave framePrepReuses to the preparation that skips, and that fastPathTileHits counts a served tile and never a miss.
// @status ACTIVE
//
// These tests fail if:
//   - the demand resolve opens its pass without asking the context for
//     timestamp writes, so `CesiumDebug.gpuPassCost(true)` never lists the MSAA
//     resolve and its cost hides in `unprofiledMs` or outside `frameMs`;
//   - the resolve's default path starts allocating a descriptor per frame, or
//     attaches `timestampWrites` while the profiler is off;
//   - turning the globe logical counters on changes which tiles reuse the frame
//     prepared for an earlier tile, how often the frame effects bind group is
//     built, whether the fast path is looked up, or whether a built tile is
//     recorded for it, so a counted run measures a different path from the one
//     it counts;
//   - the frame-reuse key check counts a reuse itself (the frame preparation
//     counts the calls that really skip it; WebGPUGlobeTileFrameReuseSpec.mjs
//     pins that count), a served tile is not counted, or a miss is.
// WebGL has no timestamp-query pass profiler and no globe tile fast path, so
// there is no twin to keep in step.
//
// Runner home: `test-visual-regression-node-b`, beside the two
// gpu-timestamp-* specs.
// Run: node --test Tools/visual-regression/gpu-pass-timing-blind-spots.spec.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";

const webgpuDirectory = fileURLToPath(
  new URL("../../packages/engine/Source/Renderer/WebGPU/", import.meta.url),
);

const RESOLVE_LABEL = "SceneFramebuffer-Color_demand_resolve";

function load(basename, stubSources = {}) {
  const entryPath = path.join(webgpuDirectory, basename);
  const source = readFileSync(entryPath, "utf8").replaceAll("\r\n", "\n");
  return bundle({ path: entryPath, source, real: [], stubSources });
}

/**
 * A stand-in for WebGPUContext.withRenderPassTimestamps: armed, it registers
 * the pass by label and returns a copy carrying timestampWrites; disarmed, it
 * returns the descriptor object unchanged, as the real one does.
 */
function makeAccessor(armed, registered) {
  return (descriptor) => {
    registered.calls++;
    if (!armed) {
      return descriptor;
    }
    registered.labels.push(descriptor.label);
    return {
      ...descriptor,
      timestampWrites: {
        querySet: { label: "pass timestamps" },
        beginningOfPassWriteIndex: registered.labels.length * 2 - 2,
        endOfPassWriteIndex: registered.labels.length * 2 - 1,
      },
    };
  };
}

function makeResolveWorld({ armed, msaaSamples = 4, pending = true }) {
  const opened = [];
  const ended = [];
  const encoder = {
    beginRenderPass(descriptor) {
      opened.push(descriptor);
      return {
        end() {
          ended.push(descriptor);
        },
      };
    },
  };
  const resolveDescriptor = Object.freeze({
    label: RESOLVE_LABEL,
    colorAttachments: Object.freeze([
      Object.freeze({
        view: { label: "msaa color" },
        loadOp: "load",
        storeOp: "store",
        resolveTarget: { label: "single-sample color" },
      }),
    ]),
  });
  const host = {
    _sceneFramebuffer: {
      colorTarget: {
        createColorResolvePassDescriptor: () => resolveDescriptor,
      },
    },
  };
  const registered = { calls: 0, labels: [] };
  const context = {
    _sceneColorResolveElisionEnabled: true,
    _msaaSamples: msaaSamples,
    _sceneColorResolvePending: pending,
    _currentCommandEncoder: encoder,
    _attachmentDemandActual: { sceneColorResolveOpens: 0 },
    endCurrentRenderPass() {},
    withRenderPassTimestamps: makeAccessor(armed, registered),
  };
  return { host, context, opened, ended, registered, resolveDescriptor };
}

test("armed: the MSAA demand resolve is timed under its own label", async () => {
  const api = await load("WebGPUSceneRendererFrustumAndOpaquePasses.ts");
  const world = makeResolveWorld({ armed: true });
  api.ensureSceneRendererColorResolved(world.host, world.context);

  assert.equal(world.opened.length, 1, "one resolve pass opens");
  assert.equal(world.ended.length, 1, "and it ends");
  assert.deepEqual(world.registered.labels, [RESOLVE_LABEL]);
  const descriptor = world.opened[0];
  assert.ok(
    descriptor.timestampWrites,
    "the resolve pass carries the timestamp writes the context returned",
  );
  assert.equal(descriptor.label, RESOLVE_LABEL);
  assert.equal(
    descriptor.colorAttachments,
    world.resolveDescriptor.colorAttachments,
    "the attachments are the resolve descriptor's own",
  );
  assert.equal(world.context._sceneColorResolvePending, false);
  assert.equal(world.context._attachmentDemandActual.sceneColorResolveOpens, 1);
});

test("disarmed: the resolve opens with the exact descriptor and no timestamp writes", async () => {
  const api = await load("WebGPUSceneRendererFrustumAndOpaquePasses.ts");
  const world = makeResolveWorld({ armed: false });
  api.ensureSceneRendererColorResolved(world.host, world.context);

  assert.equal(world.opened.length, 1);
  assert.equal(
    world.opened[0],
    world.resolveDescriptor,
    "the default path passes the same object through (no per-frame allocation)",
  );
  assert.equal(world.opened[0].timestampWrites, undefined);
  assert.equal(world.registered.labels.length, 0);
});

test("negative control: no resolve, no timestamp request, when nothing is pending or MSAA is off", async () => {
  const api = await load("WebGPUSceneRendererFrustumAndOpaquePasses.ts");
  for (const options of [
    { armed: true, msaaSamples: 1 },
    { armed: true, pending: false },
  ]) {
    const world = makeResolveWorld(options);
    api.ensureSceneRendererColorResolved(world.host, world.context);
    assert.equal(world.opened.length, 0, JSON.stringify(options));
    assert.equal(world.registered.calls, 0, JSON.stringify(options));
  }
});

// The fast path's own dependencies, bounded: no debug view, a tile key from the
// tile's address, matrices read as given, and numeric uniform offsets. Every
// other import of WebGPUGlobeTileFastPath.ts stays a stub.
const FAST_PATH_STUBS = {
  "./WebGPUGlobeFragmentDebug.js":
    "export function getActiveDebugSentinel() {\n  return null;\n}\n",
  "./WebGPUGlobeSurfaceCameraUB.js":
    "export function createCameraUniformBuffer() {}\n",
  "./WebGPUGlobeSurfaceTileUB.js":
    "export const OCEAN_WAVE_SECOND_SPEED = 1;\nexport const OCEAN_WAVE_TIME_PERIOD = 1000;\n",
  "./WebGPUGlobeSurfaceTypes.js":
    "export const OCEAN_WAVE_SECONDS_OFFSET = 0;\nexport const TIME_OFFSET = 0;\n",
  "./WebGPUGlobeSurfaceTileBuffers.js":
    "export function getTileKey(tile) {\n  return `${tile.level}_${tile.x}_${tile.y}`;\n}\n",
  "./webgpuTypeHelpers.js": "export function m4Values(m) {\n  return m;\n}\n",
};

function loadFastPath() {
  return load("WebGPUGlobeTileFastPath.ts", FAST_PATH_STUBS);
}

/**
 * Drives the frame-reuse functions the way prepareGlobeTileFrame does for
 * `tilesPerFrame` tiles over `frames` frames, and returns every decision.
 */
function runFrames(fp, counters, { frames = 2, tilesPerFrame = 3 } = {}) {
  const reuse = fp.createGlobeTileFrameReuse();
  const context = { id: "ctx-spec" };
  const tileProvider = {};
  const effectsBuilt = [];
  const host = {
    _cloudShadowView: null,
    _getOrCreateFrameEffectsBindGroup() {
      const bindGroup = { label: `effects-${effectsBuilt.length}` };
      effectsBuilt.push(bindGroup);
      return bindGroup;
    },
  };
  const decisions = [];
  for (let f = 1; f <= frames; f++) {
    const frameState = { frameNumber: f, context, passes: { pick: false } };
    for (let t = 0; t < tilesPerFrame; t++) {
      const reused = fp.canReuseGlobeTileFramePrep(
        reuse,
        frameState,
        tileProvider,
        counters,
      );
      if (!reused) {
        fp.rememberGlobeTileFramePrep(reuse, tileProvider);
      }
      const bindGroup = fp.resolveSharedGlobeFrameEffects(
        reuse,
        host,
        {},
        frameState,
        tileProvider,
        {},
      );
      decisions.push({ f, t, reused, effects: bindGroup.label });
    }
  }
  return { decisions, effectsBuilt: effectsBuilt.length, reuse };
}

test("a counted frame takes the same reuse decisions as an uncounted one", async () => {
  const fp = await loadFastPath();
  const uncounted = runFrames(fp, null);
  const counters = Object.create(null);
  const counted = runFrames(fp, counters);

  assert.deepEqual(counted.decisions, uncounted.decisions);
  assert.equal(counted.effectsBuilt, uncounted.effectsBuilt);
  // Two frames of three tiles: the first tile of each frame prepares, the
  // other two reuse; one effects bind group per frame.
  assert.deepEqual(
    uncounted.decisions.map((d) => d.reused),
    [false, true, true, false, true, true],
  );
  assert.equal(uncounted.effectsBuilt, 2);
  assert.deepEqual(
    { ...counters },
    {},
    "the key check counts nothing itself; the preparation that skips counts",
  );
});

test("frame zero never reuses, counted or not", async () => {
  const fp = await loadFastPath();
  for (const counters of [null, Object.create(null)]) {
    const reuse = fp.createGlobeTileFrameReuse();
    const frameState = { frameNumber: 0, context: {}, passes: {} };
    const provider = {};
    fp.canReuseGlobeTileFramePrep(reuse, frameState, provider, counters);
    fp.rememberGlobeTileFramePrep(reuse, provider);
    assert.equal(
      fp.canReuseGlobeTileFramePrep(reuse, frameState, provider, counters),
      false,
    );
  }
});

/**
 * One tile through the fast path as createTileCommands drives it under
 * `scene.useGlobeRenderBundles`: key the frame, look the tile up (a miss),
 * record the commands the full builder made, then look it up again.
 */
function runFastPathTile(fp, counters) {
  const reuse = fp.createGlobeTileFrameReuse();
  const slotPool = {
    generation: 1,
    hasInitializedSlot: () => true,
    patchCameraSlotFloat() {},
    patchTileSlotFloat() {},
  };
  const host = {
    _tileUniformSlotPool: slotPool,
    _cloudShadowView: null,
    _oceanNormalMapView: null,
    _toroidalClipmapView: null,
    _tileBufferCache: { has: () => true },
    _pipelineFastVersion: 3,
    _oceanTier: { deficit: 0 },
  };
  const frameState = {
    frameNumber: 5,
    context: { id: "ctx-spec" },
    passes: { render: true },
    mode: 3,
  };
  const tileProvider = {};
  const uniformState = {
    modelViewProjectionRelativeToEye: new Float64Array(16),
  };
  const tile = { level: 9, x: 1, y: 3, rectangle: {} };
  const surfaceTile = { renderedMesh: { label: "mesh" }, imagery: [] };
  const bindGroup3 = { label: "frame effects" };
  const commands = [{ label: "tile command" }];
  const lookUp = () => {
    fp.canReuseGlobeTileFramePrep(reuse, frameState, tileProvider, counters);
    return fp.tryGlobeTileFastCommands(
      reuse,
      host,
      {},
      tile,
      surfaceTile,
      tileProvider,
      frameState,
      uniformState,
      bindGroup3,
    );
  };
  const first = lookUp();
  fp.recordGlobeTileFastCommands(
    reuse,
    host,
    {
      passCount: 1,
      tileKey: "9_1_3",
      readyLayers: [],
      flags: { debugWireframe: false, globeTranslucent: false },
    },
    surfaceTile,
    bindGroup3,
    commands,
    true,
  );
  const recorded = reuse.fastCache.has(surfaceTile);
  const second = lookUp();
  return { first, recorded, second, commands };
}

test("a counted tile is recorded for the fast path and served from it, as an uncounted one is", async () => {
  const fp = await loadFastPath();
  const uncounted = runFastPathTile(fp, null);
  assert.equal(uncounted.first, null, "an unseen tile misses");
  assert.equal(uncounted.recorded, true);
  assert.equal(uncounted.second, uncounted.commands);

  const counters = Object.create(null);
  const counted = runFastPathTile(fp, counters);
  assert.equal(counted.first, null, "an unseen tile misses");
  assert.equal(
    counted.recorded,
    true,
    "the counters kept the built tile out of the fast-path cache",
  );
  assert.equal(
    counted.second,
    counted.commands,
    "the counters kept the recorded tile off the fast path",
  );
});

test("fastPathTileHits counts a served tile, and never a miss", async () => {
  const fp = await loadFastPath();
  const counters = Object.create(null);
  const run = runFastPathTile(fp, counters);
  assert.equal(run.first, null);
  assert.equal(run.second, run.commands);
  assert.equal(counters.fastPathTileHits, 1, "one miss and one hit");
});
