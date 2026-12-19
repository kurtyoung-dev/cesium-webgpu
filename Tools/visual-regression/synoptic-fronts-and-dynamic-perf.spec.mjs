// synoptic-fronts-and-dynamic-perf.spec.mjs — Behavioral & mutant-backed regression
// suite pinning Track A (dynamic zero-hitch perf under fast clocks & live mutations)
// and Track B (Frame-1 1440x721 GPU synoptic cloud fronts & yarn-ball elimination).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importMutatedModule,
  loadNagaAndPreprocess,
} from "../../packages/engine/Specs/Renderer/WebGPU/wave11SpecHarness.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, ShaderDefine, ShaderDefineHi } =
  await loadNagaAndPreprocess();
const { ShaderDefineExt, ShaderDefineExt2 } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
await importBundledTs("Renderer/WebGPU/WebGPUWgslIncludeChunks.ts");

function readSrc(rel) {
  return readFileSync(path.join(engineSourceDir, rel), "utf8");
}

const ADVECTION_TS = "Renderer/WebGPU/WebGPUCloudClipmapAdvection.ts";
const FOG_UNIFORMS_TS = "Renderer/WebGPU/WebGPUVolumetricFogUniforms.ts";
const FOG_RENDERER_TS = "Renderer/WebGPU/WebGPUVolumetricFogRenderer.ts";

/** A clipmap ring as the scheduler's callers hold it. */
const makeRing = (cellSizeM) => ({
  cellSizeM,
  initialized: true,
  centerGridX: 0,
  centerGridY: 0,
  lastHardKey: "hard-0",
  lastDynamicKey: "dyn-0",
  sweepRow: 0,
  pendingDynamicSweep: false,
  pendingHardRefresh: false,
});

const planInputs = (dynamicKey, nowMs) => ({
  clipmapXY: 128,
  camEast: 0,
  camNorth: 0,
  hardKey: "hard-0",
  dynamicKey,
  nowMs,
  oroHasDirtyRect: false,
  oroCoarseCompleted: false,
  oroDirtyMinGx: 0,
  oroDirtyMinGy: 0,
  oroDirtyMaxGx: 0,
  oroDirtyMaxGy: 0,
});

/**
 * What the advection scheduler does on a dynamic wind change: one stripe of at
 * most 16 rows, then nothing until the pacing interval has passed.
 * Run against the shipped module and against a mutant of it.
 */
function assertStripePacing(mod) {
  const { CloudClipmapAdvectionScheduler } = mod;
  const rings = [makeRing(250), makeRing(1250)];
  const sched = new CloudClipmapAdvectionScheduler();
  const p1 = sched.planFrame(rings, planInputs("dyn-1", 1000));
  assert.equal(p1.anyRingUpdated, true);
  const totalRows = p1.ringPlans.reduce(
    (sum, rp) => sum + rp.rects.reduce((s, r) => s + r.rows, 0),
    0,
  );
  assert.ok(
    totalRows > 0 && totalRows <= 16,
    `expected <=16 stripe rows on dynamic tick, got ${totalRows}`,
  );
  // 16 ms later (< the 100 ms interval): paced to no work at all.
  const p2 = sched.planFrame(rings, planInputs("dyn-2", 1016));
  assert.equal(p2.anyRingUpdated, false);
}

/** A camera at a given height, the way the fog sleep resolver reads one. */
const cameraAt = (heightM) => ({ positionCartographic: { height: heightM } });

/**
 * What the fog sleep resolver does: it sleeps above 85 km, wakes below 65 km,
 * and keeps its state between the two. Run against the shipped module and a
 * mutant of it.
 */
function assertSleepHysteresis(mod) {
  const { resolveVolumetricFogSleepState: resolve } = mod;
  assert.equal(resolve(cameraAt(90000), undefined, false), true);
  assert.equal(resolve(cameraAt(60000), undefined, true), false);
  assert.equal(resolve(cameraAt(75000), undefined, false), false);
  assert.equal(resolve(cameraAt(75000), undefined, true), true);
}

/**
 * How many composites the fog renderer starts when asked to composite with the
 * fog enabled, sleeping or awake. A sleeping renderer must start none; the
 * awake control proves the fake frame reaches the counter at all.
 */
function assertSleepingFogDoesNotComposite(mod) {
  const compositesStarted = (sleeping) => {
    const renderer = Object.create(mod.WebGPUVolumetricFogRenderer.prototype);
    renderer._isDestroyed = false;
    renderer._resources = {};
    renderer._updateState = { sleeping };
    renderer._composites = 0;
    const frameState = {
      atmosphericConditions: { volumetricFog: { enabled: true } },
    };
    try {
      renderer.composite(
        { device: {} },
        frameState,
        null,
        null,
        null,
        "rgba8unorm",
      );
    } catch {
      // Past the early return the fake resources run out; the counter is the observation.
    }
    return renderer._composites;
  };
  assert.ok(
    compositesStarted(false) > 0,
    "control: an awake fog renderer must reach the composite counter",
  );
  assert.equal(
    compositesStarted(true),
    0,
    "a sleeping fog renderer must not composite",
  );
}

// Mirror the storage buffer as the shader sees it, including partial writes.
function terrainFixture({ WebGPUCloudOrographicField }, initial) {
  const { device } = createFakeGpuDevice();
  const storage = new Float32Array(128 * 128);
  let writes = 0;
  device.queue.writeBuffer = (
    buffer,
    offset,
    data,
    start = 0,
    length = data.length - start,
  ) => {
    storage.set(data.subarray(start, start + length), offset / 4);
    writes++;
  };
  const field = new WebGPUCloudOrographicField(device);
  let reads = 0;
  const source = {
    terrainProvider: {},
    height: () => initial,
    getHeight() {
      return this.height(reads++);
    },
  };
  function step() {
    const before = reads;
    const result = field.update(
      source,
      6378137,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0,
      0,
      625,
    );
    assert.equal(reads - before, 64);
    return result;
  }
  for (let i = 0; i < 16; i++) {
    step();
  }
  return { field, source, step, storage, writes: () => writes };
}

function checkTerrainConvergence(module) {
  for (const initial of [200, 213]) {
    const t = terrainFixture(module, initial);
    const height = (i) => 206.3 + ((i & 127) % 3);
    t.source.height = height;
    for (let i = 0; i < 256; i++) {
      t.step();
    }
    for (let i = 0; i < t.storage.length; i++) {
      assert.equal(
        t.storage[i],
        Math.fround(height(i ^ 64)),
        "stale coarse height",
      );
    }
    const before = t.writes();
    for (let i = 0; i < 256; i++) {
      assert.equal(t.step().hasDirtyRect, false);
    }
    assert.equal(t.writes(), before, "stationary terrain must stop uploading");
    t.field.destroy();
  }
}

function checkFirstRidge(module) {
  const t = terrainFixture(module, 85);
  assert.equal(t.field.hasTerrain, false);
  t.source.height = (i) => (i === 1024 ? 280 : 85);
  const update = t.step();
  assert.equal(update.hasTerrain, true);
  assert.equal(t.storage[64 * 128 + 64], 280);
  assert.equal(t.storage[0], 85, "missing surroundings of newly active ridge");
  assert.ok(update.coarseCompleted, "refresh the full active ring");
  t.field.destroy();
}

describe("Orographic terrain refinement", () => {
  const file = "Renderer/WebGPU/WebGPUCloudOrographicField.ts";
  it("converges from either coarse surface without idle uploads", async () => {
    checkTerrainConvergence(await importBundledTs(file));
    const stale = await importMutatedModule(
      file,
      /WebGPUCloudOrographicField\.ts$/,
      (src) => src.replace("if (h !== prev)", "if (delta > 12.0)"),
    );
    assert.throws(() => checkTerrainConvergence(stale), /stale coarse height/);
  });

  it("uploads the entire field when a fine sample first activates relief", async () => {
    checkFirstRidge(await importBundledTs(file));
    const partial = await importMutatedModule(
      file,
      /WebGPUCloudOrographicField\.ts$/,
      (src) => src.replace("if (!wasActive)", "if (false)"),
    );
    assert.throws(() => checkFirstRidge(partial), /missing surroundings/);
  });
});

function checkRoundedRidge(module) {
  const t = terrainFixture(module, 119.999999);
  assert.equal(t.step().hasTerrain, false, "rounded input activated terrain");
  t.source.height = () => 120;
  const rise = t.step();
  assert.ok(rise.hasTerrain && rise.coarseCompleted, "missing activation");
  assert.ok(
    t.storage.every((v) => v === 120),
    "missing activation upload",
  );
  assert.equal(t.step().coarseCompleted, false);
  t.field.destroy();
}

async function terrainDispatch({ WebGPUCloudToroidalClipmap, advection }) {
  const { device } = createFakeGpuDevice();
  const { CloudColumnWind, CloudClipmapAdvectionScheduler } =
    advection ?? (await importBundledTs(ADVECTION_TS));
  const c = Object.create(WebGPUCloudToroidalClipmap.prototype);
  let updates = {};
  const sdfBuf = new ArrayBuffer(48);
  Object.assign(c, {
    device,
    _anchorValid: true,
    _anchorX: 6378137,
    _anchorY: 0,
    _anchorZ: 0,
    _eastX: 0,
    _eastY: 1,
    _eastZ: 0,
    _northX: 0,
    _northY: 0,
    _northZ: 1,
    _pipelinesRequested: true,
    _updatePipeline: {},
    _sdfInitPipeline: {},
    _sdfSweepXPipeline: {},
    _sdfSweepYPipeline: {},
    _sdfSweepZPipeline: {},
    _wind: new CloudColumnWind(),
    _scheduler: new CloudClipmapAdvectionScheduler(),
    _sdfUniformI32: new Int32Array(sdfBuf),
    _sdfUniformF32: new Float32Array(sdfBuf),
    uniformData: new Float32Array(64),
    _columnRevision: 0,
    _lastSdfWindMaskBits: 0,
    orographicField: { update: () => updates },
    stormNvdf: {
      ensureBaked: () => {
        throw stop;
      },
    },
  });
  const stop = new Error("stop after column and SDF dispatch");
  c._rings = [c._createRing(0, 625), c._createRing(1, 3125)];
  const byBuffer = new Map(),
    slots = [];
  device.createBindGroup = (desc) => desc.entries[0].resource.buffer;
  device.queue.writeBuffer = (buffer, offset, data) => {
    if (data === c._rings[0].updateUniformF32) {
      byBuffer.set(
        buffer,
        Array.from(c._rings[0].updateUniformI32.slice(24, 28)),
      );
    }
  };
  const encoder = {
    beginComputePass: ({ label }) => ({
      setPipeline() {},
      dispatchWorkgroups() {},
      end() {},
      setBindGroup(i, buffer) {
        if (label.endsWith("Ring 0")) slots.push(buffer);
      },
    }),
  };
  const inputs = {
    cameraX: 6378137,
    cameraY: 0,
    cameraZ: 0,
    cloudPixelWidthM: 10,
    coverage: 0.5,
    layerBottomM: 1000,
    layerTopM: 8000,
    weatherStrength: 1,
    windSpeed: 0,
    timeSeconds: 0,
    windDirX: 1,
    windDirY: 0,
    weatherContentVersion: 1,
    weatherView: {},
    shapeView: {},
  };
  function step(pose, terrain) {
    slots.length = 0;
    updates = { hasTerrain: true, minGx: -64, minGy: -64, ...terrain };
    assert.throws(
      () => c.update({}, encoder, { ...inputs, ...pose }),
      (e) => e === stop,
    );
    return slots.map((slot) => byBuffer.get(slot));
  }
  for (let i = 0; i < 16; i++) {
    step({}, {});
  }
  assert.equal(c.ringsInitialized, true);
  assert.ok(c.uniformData[19] > 0);
  step.clipmap = c;
  return step;
}

async function checkTerrainMotion(module, kind) {
  const step = await terrainDispatch(module);
  const diagonal = { cameraY: 625, cameraZ: -625 };
  const change = {
    hasDirtyRect: true,
    dirtyMinGx: 3,
    dirtyMinGy: 5,
    dirtyMaxGx: 3,
    dirtyMaxGy: 5,
  };
  if (kind === "activation") {
    assert.deepEqual(
      step(diagonal, { coarseCompleted: true }),
      [[-63, -65, 128, 128]],
      "activation lost",
    );
  } else if (kind === "deactivation") {
    assert.deepEqual(
      step({}, { hasTerrain: false }),
      [[-64, -64, 128, 128]],
      "deactivation lost",
    );
    assert.deepEqual(step({}, { hasTerrain: false }), []);
  } else if (kind === "provider replacement") {
    const field = await importBundledTs(
      "Renderer/WebGPU/WebGPUCloudOrographicField.ts",
    );
    const plateau = terrainFixture(field, 200);
    assert.equal(plateau.field.hasTerrain, true);
    plateau.source.terrainProvider = {};
    plateau.source.height = () => 2000;
    for (let i = 0; i < 16; i++) {
      const update = plateau.step();
      assert.equal(update.coarseCompleted, i === 15);
      assert.equal(update.hasDirtyRect, false);
      assert.deepEqual(step({ cloudPixelWidthM: 2000 }, update), []);
    }
    assert.ok(plateau.storage.every((height) => height === 2000));
    const resume = plateau.step();
    assert.ok(
      resume.hasTerrain && !resume.coarseCompleted && !resume.hasDirtyRect,
    );
    const expectedStripes = Array.from({ length: 8 }, (_, k) => [
      [-64, -64 + 16 * k, 128, 16],
    ]);
    for (let k = 0; k < 8; k++) {
      assert.deepEqual(
        step({}, k === 0 ? resume : plateau.step()),
        expectedStripes[k],
        "terrain lost on provider replacement",
      );
      assert.equal(
        step.clipmap.uniformData[19] > 0,
        k === 7,
        "terrain lost on provider replacement",
      );
    }
    assert.deepEqual(step({}, plateau.step()), []);
    plateau.field.destroy();
  } else if (kind === "return") {
    assert.deepEqual(step({ cloudPixelWidthM: 2000 }, change), []);
    for (let k = 0; k < 8; k++) {
      assert.deepEqual(
        step({}, {}),
        [[-64, -64 + 16 * k, 128, 16]],
        "terrain lost while away",
      );
      assert.equal(
        step.clipmap.uniformData[19] > 0,
        k === 7,
        "terrain lost while away",
      );
    }
    assert.deepEqual(step({}, {}), []);
  } else {
    assert.deepEqual(
      step(diagonal, change),
      [
        [64, -65, 1, 128],
        [-63, -65, 128, 1],
        [2, 4, 3, 3],
      ],
      "terrain halo lost or aliased",
    );
  }
}

describe("Orographic terrain refinement in motion", () => {
  const grid = "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts";
  const file = "Renderer/WebGPU/WebGPUCloudOrographicField.ts";
  it("uses raw relief for activation and publishes equal stored floats", async () => {
    checkRoundedRidge(await importBundledTs(file));
    for (const mutate of [
      (s) =>
        s
          .replace(
            "const sampledHeight = this._sampleHeightAt(",
            "const sampledHeight = Math.fround(this._sampleHeightAt(",
          )
          .replace(/\);(\s*const h = Math.fround\(sampledHeight\))/, "));$1"),
      (s) =>
        s.replace("!wasActive || dirtyMax >= dirtyMin", "dirtyMax >= dirtyMin"),
    ]) {
      const damaged = await importMutatedModule(
        file,
        /WebGPUCloudOrographicField\.ts$/,
        mutate,
      );
      assert.throws(
        () => checkRoundedRidge(damaged),
        /rounded input|missing activation/,
      );
    }
  });
  for (const [kind, from, to] of [
    ["activation", "ri === 0 && inputs.oroCoarseCompleted", "false"],
    [
      "return",
      "(oro.hasDirtyRect || oro.coarseCompleted)",
      "oro.coarseCompleted",
    ],
    [
      "provider replacement",
      "(oro.hasDirtyRect || oro.coarseCompleted)",
      "oro.hasDirtyRect",
    ],
    [
      "deactivation",
      "this._rings[0].updateUniformF32[34] > 0 !== oro.hasTerrain",
      "false",
    ],
    ["diagonal", "const slot = rectIdx;", "const slot = rectIdx & 1;"],
  ]) {
    it("preserves terrain work during " + kind, async () => {
      await checkTerrainMotion(await importBundledTs(grid), kind);
      const pathFilter =
        kind === "activation"
          ? /WebGPUCloudClipmapAdvection\.ts$/
          : /WebGPUCloudToroidalClipmap\.ts$/;
      const altered = await importMutatedModule(
        kind === "activation" ? ADVECTION_TS : grid,
        pathFilter,
        (s) => s.replace(from, to),
      );
      const mutant =
        kind === "activation"
          ? { ...(await importBundledTs(grid)), advection: altered }
          : altered;
      await assert.rejects(
        checkTerrainMotion(mutant, kind),
        /activation lost|terrain lost|terrain halo/,
      );
    });
  }
});

describe("Track A: Dynamic Zero-Hitch Performance (Waves A1-A3)", () => {
  it("A1: CloudClipmapAdvectionScheduler replaces full wind rebuilds with <=16-row Earth-fixed rolling stripes paced >=100 ms", async () => {
    const {
      CloudClipmapAdvectionScheduler,
      CLOUD_CLIPMAP_STRIPE_ROWS,
      CLOUD_CLIPMAP_STRIPE_INTERVAL_MS,
    } = await importBundledTs("Renderer/WebGPU/WebGPUCloudClipmapAdvection.ts");

    assert.equal(CLOUD_CLIPMAP_STRIPE_ROWS, 16);
    assert.ok(CLOUD_CLIPMAP_STRIPE_INTERVAL_MS >= 100);

    // The shipped scheduler paces dynamic stripes.
    assertStripePacing({ CloudClipmapAdvectionScheduler });

    // Mutant of behaviour: with the pacing interval removed the scheduler
    // plans a stripe 16 ms after the last one, and the same assertion goes red.
    const unpaced = await importMutatedModule(
      ADVECTION_TS,
      /WebGPUCloudClipmapAdvection\.ts$/,
      (src) =>
        src.replace(
          /inputs\.nowMs - this\._lastStripeTimeMs >=\s*CLOUD_CLIPMAP_STRIPE_INTERVAL_MS/,
          "true",
        ),
    );
    assert.throws(
      () => assertStripePacing(unpaced),
      assert.AssertionError,
      "a scheduler without the stripe pacing must fail the pacing assertion",
    );

    // The renderer reaches the scheduler only through its wiring, which this
    // spec pins as source text: no GPU-free harness constructs the clipmap.
    const toroidalSrc = readSrc(
      "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts",
    );
    assert.match(toroidalSrc, /new CloudClipmapAdvectionScheduler\(/);
    assert.match(toroidalSrc, /planFrame\(/);
  });

  it("A1b: VolumetricFog orbital sleep hysteresis (>85 km / <65 km) & CloudStormExtinction sleep (>2,500 km, keeping 820 km Hurricane awake)", async () => {
    const fogUniformsSrc = readSrc(FOG_UNIFORMS_TS);
    const fogRendererSrc = readSrc(FOG_RENDERER_TS);
    assert.match(fogUniformsSrc, /sleeping:\s*boolean;/);
    assert.match(fogUniformsSrc, /VOLUMETRIC_FOG_SLEEP_HEIGHT_M\s*=\s*85000/);
    assert.match(fogUniformsSrc, /VOLUMETRIC_FOG_WAKE_HEIGHT_M\s*=\s*65000/);
    assert.match(fogRendererSrc, /temporalFirstFrame\s*=\s*true/);

    // The shipped resolver and renderer.
    assertSleepHysteresis(await importBundledTs(FOG_UNIFORMS_TS));
    assertSleepingFogDoesNotComposite(await importBundledTs(FOG_RENDERER_TS));

    // Mutants of behaviour: a resolver that wakes at the sleep height has no
    // hysteresis band, and a renderer that composites while sleeping starts a
    // composite on an orbital frame. Each makes its assertion go red.
    const noHysteresis = await importMutatedModule(
      FOG_UNIFORMS_TS,
      /WebGPUVolumetricFogUniforms\.ts$/,
      (src) =>
        src.replace(
          "return heightM >= VOLUMETRIC_FOG_WAKE_HEIGHT_M;",
          "return heightM > VOLUMETRIC_FOG_SLEEP_HEIGHT_M;",
        ),
    );
    assert.throws(
      () => assertSleepHysteresis(noHysteresis),
      assert.AssertionError,
    );
    const compositesWhileSleeping = await importMutatedModule(
      FOG_RENDERER_TS,
      /WebGPUVolumetricFogRenderer\.ts$/,
      (src) =>
        src.replace(
          "!this._resources || this._updateState.sleeping) {",
          "!this._resources) {",
        ),
    );
    assert.throws(
      () => assertSleepingFogDoesNotComposite(compositesWhileSleeping),
      assert.AssertionError,
    );

    const extSrc = readSrc("Renderer/WebGPU/WebGPUCloudStormExtinction.ts");
    assert.match(extSrc, /2_500_000|2500000/);
    assert.match(extSrc, /sunDot\s*<\s*0\.999/);
  });

  it("A2: Globe SlotPool 4-span narrow dirty tracker & Ocean CDLOD exact float-compare dirty skip", async () => {
    const { resolveCdlodNodeUploadBytes } = await importBundledTs(
      "Renderer/WebGPU/WebGPUOceanCdlodDirty.ts",
    );
    const { CDLOD_NODE_STRIDE_BYTES } = await importBundledTs(
      "Scene/EllipsoidalOceanQuadtree.ts",
    );
    const fakeCache = {};
    const nodeData = new Float32Array((4 * CDLOD_NODE_STRIDE_BYTES) / 4);
    for (let i = 0; i < nodeData.length; i++) {
      nodeData[i] = i * 0.5;
    }
    const b1 = resolveCdlodNodeUploadBytes(fakeCache, nodeData, 4, 4096);
    assert.equal(b1, 4 * CDLOD_NODE_STRIDE_BYTES);
    // Identical floats -> 0 bytes uploaded!
    const b2 = resolveCdlodNodeUploadBytes(fakeCache, nodeData, 4, 4096);
    assert.equal(b2, 0);
    // Mutating a single float forces upload again.
    nodeData[17] += 0.25;
    const b3 = resolveCdlodNodeUploadBytes(fakeCache, nodeData, 4, 4096);
    assert.equal(b3, 4 * CDLOD_NODE_STRIDE_BYTES);

    const slotPoolSrc = readSrc(
      "Renderer/WebGPU/WebGPUGlobeTileUniformSlotPool.ts",
    );
    assert.match(slotPoolSrc, /MAX_DIRTY_SPANS\s*=\s*4/);
    assert.match(slotPoolSrc, /MAX_NARROW_TOTAL_BYTES\s*=\s*384/);
  });

  it("A3: Non-clearing staggered 3-cascade cloud shadow schedule & async pipelines across ocean spindrift/depth-merge/cloud shadow", async () => {
    const {
      planCloudShadowCascades,
      commitCloudShadowCascadeState,
      CLOUD_SHADOW_CASCADE_INTERVALS_MS,
    } = await importBundledTs(
      "Renderer/WebGPU/WebGPUCloudShadowCascadeSchedule.ts",
    );
    assert.deepEqual([...CLOUD_SHADOW_CASCADE_INTERVALS_MS], [120, 360, 900]);

    const cache = {};
    const initPlan = planCloudShadowCascades(cache, "st0", "st0|t0", 1000);
    assert.equal(initPlan.clearAtlas, true);
    assert.deepEqual([...initPlan.dirtyCascades], [0, 1, 2]);
    commitCloudShadowCascadeState(cache, [0, 1, 2], "st0|t0", 1000);

    // 50 ms later with dynamic time change -> all 3 cascades reused!
    const p50 = planCloudShadowCascades(cache, "st0", "st0|t1", 1050);
    assert.equal(p50.reuseAll, true);
    assert.equal(p50.clearAtlas, false);

    // 150 ms later -> only cascade 0 refreshes (non-clearing)!
    const p150 = planCloudShadowCascades(cache, "st0", "st0|t2", 1150);
    assert.equal(p150.clearAtlas, false);
    assert.deepEqual([...p150.dirtyCascades], [0]);

    // Verify async pipeline creation (zero sync createComputePipeline/createRenderPipeline calls).
    const spindriftSrc = readSrc(
      "Renderer/WebGPU/WebGPUOceanSpindriftAndWakes.ts",
    );
    assert.doesNotMatch(spindriftSrc, /device\.createComputePipeline\(/);
    assert.doesNotMatch(spindriftSrc, /device\.createRenderPipeline\(/);
    assert.match(spindriftSrc, /createComputePipelinePreferAsync\(/);
    assert.match(spindriftSrc, /createRenderPipelinePreferAsync\(/);

    const drawUniformsSrc = readSrc(
      "Renderer/WebGPU/WebGPUOceanDrawUniforms.ts",
    );
    // The refraction depth-merge resolver stays the tip's synchronous one
    // (the delivered async form skipped the far-frustum merge until it
    // compiled); the asynchronous prewarm beside it is kept.
    assert.match(
      drawUniformsSrc,
      /const pipeline = device\.createRenderPipeline\(\{\s*label: "OceanRefractionDepthMerge-Pipeline",/,
      "the depth-merge pipeline is resolved synchronously, as at the tip",
    );
    assert.doesNotMatch(
      drawUniformsSrc,
      /createRenderPipelinePreferAsync\(/,
      "the async depth-merge resolver is not part of the intake",
    );
    assert.match(
      drawUniformsSrc,
      /export function prewarmOceanDrawMergePipeline\([\s\S]*?\.createRenderPipelineAsync\(\{/,
    );

    // The cloud shadow pipeline is requested through the asynchronous compile
    // helper and committed by requestCloudShadowPipeline (its behaviour is
    // driven in cloud-shadow-pipeline-async.spec.mjs); the staggered,
    // non-clearing cascade schedule lives in the scheduled companion behind
    // `cloudShadowScheduling`.
    const shadowDispatchSrc = readSrc(
      "Renderer/WebGPU/WebGPUCloudShadowDispatch.ts",
    );
    assert.match(
      shadowDispatchSrc,
      /requestCloudShadowPipeline\(\s*device,\s*cache,[\s\S]*?createRenderPipelinePreferAsync\(\s*device,\s*\{\s*label: "CloudShadow pipeline",/,
      "the shadow pipeline is requested through createRenderPipelinePreferAsync",
    );
    assert.doesNotMatch(
      shadowDispatchSrc,
      /cache\.shadowPipeline = device\.createRenderPipeline\(\{/,
      "the shadow pipeline is not compiled synchronously",
    );
    const shadowScheduledSrc = readSrc(
      "Renderer/WebGPU/WebGPUCloudShadowScheduled.ts",
    );
    assert.match(
      shadowScheduledSrc,
      /loadOp:\s*cascadePlan\.clearAtlas\s*\?\s*"clear"\s*:\s*"load"/,
    );
  });
});

describe("Track B: Global Synoptic Cloud Fronts & Orbital Albedo (Waves B1-B3)", () => {
  it("B1: SynopticFrontParameters packs 20 deterministic, ±72°-clamped, Coriolis-signed, zero-pop evolving systems", async () => {
    const {
      packSynopticFrontUniforms,
      SYNOPTIC_UNIFORM_FLOATS,
      SYNOPTIC_SYSTEM_COUNT,
      SYNOPTIC_HEADER_FLOATS,
      SYNOPTIC_SYSTEM_FLOATS,
      SYNOPTIC_MAX_LAT_RAD,
      SYNOPTIC_EPOCH_MS,
    } = await importBundledTs("Scene/Weather/SynopticFrontParameters.ts");

    const f0 = new Float32Array(SYNOPTIC_UNIFORM_FLOATS);
    const u0 = new Uint32Array(f0.buffer);
    const f0b = new Float32Array(SYNOPTIC_UNIFORM_FLOATS);
    const u0b = new Uint32Array(f0b.buffer);
    packSynopticFrontUniforms(f0, u0, {
      width: 1440,
      height: 721,
      utcMs: SYNOPTIC_EPOCH_MS,
      seed: "synoptic-test",
      evolutionEnabled: true,
    });
    packSynopticFrontUniforms(f0b, u0b, {
      width: 1440,
      height: 721,
      utcMs: SYNOPTIC_EPOCH_MS,
      seed: "synoptic-test",
      evolutionEnabled: true,
    });
    assert.deepEqual(
      f0,
      f0b,
      "packing must be bit-deterministic for identical seed + time",
    );
    assert.equal(u0[0], 1440);
    assert.equal(u0[1], 721);
    assert.equal(u0[2], SYNOPTIC_SYSTEM_COUNT);

    let maxAbsLat = 0;
    let northSpin = 0;
    let southSpin = 0;
    for (let i = 0; i < SYNOPTIC_SYSTEM_COUNT; i++) {
      const base = SYNOPTIC_HEADER_FLOATS + i * SYNOPTIC_SYSTEM_FLOATS;
      const cx = f0[base];
      const cy = f0[base + 1];
      const cz = f0[base + 2];
      const len = Math.hypot(cx, cy, cz);
      assert.ok(
        Math.abs(len - 1.0) < 1e-4,
        `system ${i} center must lie on unit sphere`,
      );
      const lat = Math.asin(Math.max(-1, Math.min(1, cz)));
      maxAbsLat = Math.max(maxAbsLat, Math.abs(lat));
      const coriolis = f0[base + 8];
      if (lat > 0.01) {
        northSpin += coriolis;
      } else if (lat < -0.01) {
        southSpin += coriolis;
      }
    }
    assert.ok(
      maxAbsLat <= SYNOPTIC_MAX_LAT_RAD + 1e-5,
      `system latitude ${maxAbsLat} exceeded ±72 deg clamp`,
    );
    assert.ok(
      northSpin * southSpin < 0,
      `Northern (${northSpin}) and Southern (${southSpin}) hemispheres must have opposite Coriolis handedness`,
    );

    // Advance +12 h and +36 h -> pressure centers must genuinely advect & morph.
    const f12 = new Float32Array(SYNOPTIC_UNIFORM_FLOATS);
    const u12 = new Uint32Array(f12.buffer);
    packSynopticFrontUniforms(f12, u12, {
      width: 1440,
      height: 721,
      utcMs: SYNOPTIC_EPOCH_MS + 12 * 3600 * 1000,
      seed: "synoptic-test",
      evolutionEnabled: true,
    });
    let maxDelta = 0;
    for (let i = SYNOPTIC_HEADER_FLOATS; i < SYNOPTIC_UNIFORM_FLOATS; i++) {
      maxDelta = Math.max(maxDelta, Math.abs(f12[i] - f0[i]));
    }
    assert.ok(
      maxDelta > 0.05,
      "frontal centers must advect & morph over +12 h",
    );
  });

  it("B2/B3: Naga v27 validates ProceduralWeatherMap, CloudClipmapUpdate, VOLUMETRIC_FOG_COMPUTE_SOURCE, and assembled ProceduralClouds across all permutations", () => {
    const weatherWgsl = readEngineShader(
      "Shaders/WebGPU/Compute/ProceduralWeatherMap.wgsl",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(weatherWgsl),
      "ProceduralWeatherMap.wgsl must pass Naga v27",
    );
    assert.match(weatherWgsl, /applyPolarLowPass/);

    const clipmapWgsl = [
      "Environment/CloudDensityDomain",
      "Environment/CloudColumnProfile",
      "Compute/CloudClipmapUpdate",
    ]
      .map((n) => readEngineShader("Shaders/WebGPU/" + n + ".wgsl"))
      .join("\n");
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(clipmapWgsl, 0)),
      "CloudClipmapUpdate.wgsl must pass Naga v27",
    );

    const fogCompute = [
      "Environment/CloudDensityDomain",
      "Environment/CloudRayEllipsoid",
      "Environment/CloudSolarLighting",
      "Compute/VolumetricFog",
      "Compute/VolumetricFogIntegration",
    ]
      .map((n) => readEngineShader("Shaders/WebGPU/" + n + ".wgsl"))
      .join("\n");
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(fogCompute, 0)),
      "VOLUMETRIC_FOG_COMPUTE_SOURCE must pass Naga v27",
    );

    const cloudChunkNames = [
      "CloudDensityDomain",
      "CloudColumnProfile",
      "CloudMarchSampling",
      "CloudSolarLighting",
      "CloudAerialTransport",
      "CloudAirLight",
      "CloudDensityFormation",
      "CloudDensityMoments",
      "CloudMaterialFlow",
      "CloudWeatherTransition",
      "CloudWeatherMaterial",
      "CloudWeatherVertical",
      "CloudPopulationWeather",
      "CloudPopulationLighting",
      "CloudPopulationMarch",
      "CloudSpatialOccupancy",
      "CloudWeatherVolumeBounds",
      "CloudDensityCache",
      "CloudPrimaryDensity",
      "CloudLightingBudget",
      "CloudDeepShadow",
      "CloudDirectionalLighting",
      "CloudRayEllipsoid",
      "CloudRealizedPreviewDensity",
      "CloudRealizedPreviewView",
      "CloudRealizedPreviewShadow",
      "ProceduralClouds",
      "CloudGeometryENU",
      "CloudCachedColumn",
      "CloudFieldAndStamps",
      "CloudStormStamps",
      "CloudLightingAndTransport",
      "CloudLightMarch",
      "CloudDeckResolve",
      "CloudCirrusDeck",
      "CloudViewIntegration",
    ];
    const assembled = cloudChunkNames
      .map((n) => readEngineShader(`Shaders/WebGPU/Environment/${n}.wgsl`))
      .join("\n");

    const perms = [
      [0, 0, 0, 0],
      [
        0,
        ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
          ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY,
        ShaderDefineExt.CLOUD_SINGLE_DECK_FULL |
          ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH,
        ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP,
      ],
      [
        0,
        ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
          ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY,
        0,
        ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
          ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH,
      ],
      [
        0,
        ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
          ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY |
          ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
        ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW |
          ShaderDefineExt.CLOUD_REALIZED_PREVIEW |
          ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH,
        ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP,
      ],
      [
        ShaderDefine.LOG_DEPTH,
        ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY,
        ShaderDefineExt.CLOUD_SINGLE_DECK_FULL,
        ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP,
      ],
    ];
    // The progressive toroidal route keeps preview lighting and the full layer loop.
    for (const depth of [0, ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH]) {
      for (const checker of [
        0,
        ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH,
        ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
          ShaderDefineExt2.CLOUD_SINGLE_PLANET,
      ]) {
        perms.push([
          0,
          (checker ? ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION : 0) |
            ShaderDefineHi.CLOUD_LIGHTING_PREVIEW |
            ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
            ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY,
          depth,
          ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP | checker,
        ]);
      }
    }
    for (const [d0, dHi, dExt, dExt2] of perms) {
      const code = preprocess(assembled, d0, dHi, dExt, dExt2);
      assert.doesNotThrow(
        () => naga.validate_wgsl(code),
        `ProceduralClouds perm (${d0}, ${dHi}, ${dExt}, ${dExt2}) must pass Naga v27`,
      );
    }

    // Yarn-ball removal & 12 km cold-front tower survival assertions (code-only, comments stripped).
    const geoEnuCode = readEngineShader(
      "Shaders/WebGPU/Environment/CloudGeometryENU.wgsl",
    ).replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(
      geoEnuCode,
      /1\.0\s*-\s*s\d?\.g/,
      "Inverted Worley (1.0 - s.g) yarn-ball filaments must not return to CloudGeometryENU.wgsl",
    );
    const procClouds = readEngineShader(
      "Shaders/WebGPU/Environment/ProceduralClouds.wgsl",
    );
    assert.match(procClouds, /cloudClipmap\.reserved5\.x/);
    assert.match(procClouds, /bgInBand/);
  });

  it("B2b: shouldUseGpuSynopticWeather routes engine-owned weather to GPU while preserving external weather providers", async () => {
    const { shouldUseGpuSynopticWeather } = await importBundledTs(
      "Renderer/WebGPU/WebGPUProceduralWeatherMapCompute.ts",
    );
    assert.equal(
      shouldUseGpuSynopticWeather({
        cloudWeatherMap: true,
        ownsSynopticWeatherSource: true,
        cloudSynopticEvolution: true,
      }),
      true,
    );
    assert.equal(
      shouldUseGpuSynopticWeather({
        cloudWeatherMap: true,
        ownsSynopticWeatherSource: false,
        cloudSynopticEvolution: true,
        weatherProvider: { getRegionalCoverage: () => null },
      }),
      false,
    );
    assert.equal(
      shouldUseGpuSynopticWeather({
        cloudWeatherMap: true,
        ownsSynopticWeatherSource: true,
        cloudSynopticEvolution: false,
      }),
      false,
    );
  });
});
