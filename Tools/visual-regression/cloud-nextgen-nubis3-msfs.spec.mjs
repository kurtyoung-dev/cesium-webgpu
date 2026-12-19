// Unit + structural regression pins for Waves A-D (Nubis3 + MSFS 2024 Upgrade):
//   - Core-spec rgba8unorm metric anisotropic 3D SDF (zero r8unorm storage textures)
//   - Shared 768 KB @group(1) @binding(5) storage buffer (6/8 storage buffers, 15/16 textures)
//   - Wave B checkerboard Bayer slot + high-speed wind advection cap (2,500 m)
//   - Wave C dynamic storm extinction sizing + extended-reach lightning bounce (2.5x radius)
//   - Wave D GeoJSON feed + live track interpolation + amortized orographic sampling
//   - File-size ceilings (< 1,000L TS, < 950L OceanSurface.wgsl) & Scene/ purity

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  importBundledTs,
  importMutatedModule,
} from "../../packages/engine/Specs/Renderer/WebGPU/wave11SpecHarness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const engineSrc = path.join(root, "packages", "engine", "Source");

test("Forecast matches the initial checkerboard march without publishing it", async () => {
  const { enableEngineTsResolution } =
    await import("./lib/engine-ts-resolver.mjs");
  enableEngineTsResolution();
  const {
    cloudCheckerboardAllowed,
    cloudMarchDefinesExt2,
    initialCloudMarchRecipe,
  } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudMarchRecipe.ts");
  const { ShaderDefineExt2: bits } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUShaderDefines.ts");
  const cache = Object.freeze({
    toroidalClipmap: { isReady: true },
    linearHdrActive: false,
    checkerboardActive: false,
    reconstructionEnabled: false,
    attachmentsEnabled: false,
  });
  const forecast = (tier, eligible, targets = cache) =>
    initialCloudMarchRecipe(
      { cloudVolumetricQuality: tier },
      2900,
      "bgra8unorm",
      { targets, checkerboardEligible: eligible },
    );
  const grid = bits.CLOUD_TOROIDAL_CLIPMAP;
  const quarter = grid | bits.CLOUD_CHECKERBOARD_MARCH;
  const single = quarter | bits.CLOUD_SINGLE_PLANET;
  assert.notEqual(single, quarter);
  const enabled = { cloudCheckerboardMarch: true };
  assert.equal(cloudCheckerboardAllowed(cache, {}, false), false);
  assert.equal(
    cloudCheckerboardAllowed(cache, { cloudCheckerboardMarch: false }, false),
    false,
  );
  assert.equal(cloudCheckerboardAllowed(cache, enabled, false), true);
  // The opt-in needs both half resolution and a temporal history. Native
  // High must stay full resolution even when a checkerboard is requested.
  for (const tier of ["low", "medium", "interactive"]) {
    assert.equal(forecast(tier, true).format, "rgba16float");
    assert.equal(forecast(tier, true).definesExt2, single);
    assert.equal(forecast(tier, false).definesExt2, grid);
  }
  assert.equal(forecast("high", true).definesExt2, grid);
  assert.equal(forecast("high", true).format, "bgra8unorm");
  assert.equal(
    forecast("low", true, { ...cache, linearHdrActive: true }).definesExt2,
    single | bits.CLOUD_LINEAR_HDR,
  );
  assert.equal(
    forecast("low", true, { ...cache, toroidalClipmap: null }).definesExt2,
    bits.CLOUD_CHECKERBOARD_MARCH,
  );
  // A failed history allocation keeps the ordinary key. The forecast never
  // marks a resource active or licenses the ordinary draw to use a quarter key.
  assert.equal(cloudMarchDefinesExt2(cache), grid);
  assert.equal(
    cloudMarchDefinesExt2({ ...cache, checkerboardActive: true }),
    quarter,
  );
  const disabled = { ...cache, toroidalClipmapRequested: false };
  assert.equal(cloudMarchDefinesExt2(disabled), 0);
  assert.equal(
    forecast("interactive", true, disabled).definesExt2,
    bits.CLOUD_CHECKERBOARD_MARCH,
  );
  const qf =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudTierPresets.ts");
  const required = [
    qf.CLOUD_QF_HIGH_PRECISION,
    qf.CLOUD_QF_NOISE_BAKED,
    qf.CLOUD_QF_PLANET_DENSITY,
  ];
  const baked = required.reduce((a, b) => a | b, 0);
  const uniformData = new Float32Array(75);
  const active = { ...cache, uniformData, checkerboardActive: true };
  for (const flags of [baked, baked | qf.CLOUD_QF_LIGHT_CONE]) {
    uniformData[74] = flags;
    assert.equal(cloudMarchDefinesExt2(active), single);
    assert.equal(cloudMarchDefinesExt2(active, false), grid);
    assert.equal(
      cloudMarchDefinesExt2({ ...active, toroidalClipmap: null }),
      bits.CLOUD_CHECKERBOARD_MARCH,
    );
  }
  for (const flags of [
    ...required.map((bit) => baked & ~bit),
    baked | qf.CLOUD_QF_MULTI_DECK,
    NaN,
    -1,
    Infinity,
    baked + 0.5,
  ]) {
    uniformData[74] = flags;
    assert.equal(cloudMarchDefinesExt2(active), quarter);
  }
  for (const flag of ["attachmentsEnabled", "reconstructionEnabled"]) {
    assert.equal(
      cloudCheckerboardAllowed({ ...cache, [flag]: true }, enabled, false),
      false,
    );
  }
  for (const flag of ["cloudSpatialHlod", "cloudSpatialImpostor"]) {
    assert.equal(
      cloudCheckerboardAllowed(cache, { ...enabled, [flag]: true }, false),
      false,
    );
  }
  const reuse = { ...enabled, cloudReusePrimaryIntegral: true };
  assert.equal(cloudCheckerboardAllowed(cache, reuse, true), false);
  assert.equal(cloudCheckerboardAllowed(cache, reuse, false), true);
});

test("A brick can reject a probe but cannot move the next coarse or fine sample", () => {
  const wgsl = (file) =>
    fs.readFileSync(
      path.join(engineSrc, "Shaders/WebGPU", file + ".wgsl"),
      "utf8",
    );
  const march = wgsl("Environment/ProceduralClouds");
  const field = wgsl("Environment/CloudFieldAndStamps");
  const sdf = wgsl("Compute/CloudClipmapSdf");
  assert.doesNotMatch(march, /jumpedInterval|sampleCloudClipmapSafeJumpMeters/);
  assert.match(
    march,
    /!fine && canClassifyColumn &&[\s\S]{0,60}cloudProbeBrickEmpty/,
  );
  assert.match(
    march,
    /previousCoarseInterval = interval;\s+interval = min\(interval \+ coarseSpan/,
  );
  assert.match(
    march,
    /interval = max\(previousCoarseInterval, processedInterval\)/,
  );
  assert.match(sdf, /let occupied = maxD > 0\.0;/);
  assert.doesNotMatch(sdf, /0\.004/); // Even a single 1/255 voxel contributes.
  const guard = Number(
    field.match(/const BRICK_FILTER_MARGIN = ([\d.]+);/)?.[1],
  );
  assert.ok(guard > 0.125 && guard < 0.25);
  assert.match(field, /insideZ && \(insideXY \|\| gap\.r > 0\.0\)/);
  assert.match(field, /insideXY && select\(gap\.b, gap\.g,/);
  // Enumerate all 27 relative occupied-brick positions. A horizontal gap
  // covers the current slab only. A vertical gap covers this column only.
  // Never infer that an adjacent column on an adjacent slab is empty.
  const samples = [
    0,
    0.01,
    0.1249,
    0.125,
    guard,
    0.5,
    1 - guard,
    0.8751,
    0.99,
    1,
  ];
  const interior = (x) => x >= guard && x <= 1 - guard;
  const taps = (x) =>
    [Math.floor(4 * x - 0.5), Math.floor(4 * x - 0.5) + 1].map((i) =>
      Math.floor(i / 4),
    );
  for (const x of samples)
    for (const y of samples)
      for (const z of samples) {
        const xy = interior(x) && interior(y);
        for (const i of [-1, 0, 1])
          for (const j of [-1, 0, 1])
            for (const k of [-1, 0, 1]) {
              if (!i && !j && !k) continue;
              const horizontalGap = k !== 0;
              const verticalGap =
                i !== 0 || j !== 0 || k !== (z < 0.5 ? -1 : 1);
              if (interior(z) ? xy || horizontalGap : xy && verticalGap) {
                assert.ok(
                  !(
                    taps(x).includes(i) &&
                    taps(y).includes(j) &&
                    taps(z).includes(k)
                  ),
                );
              }
            }
      }
});

test("Rolling wind preserves both time samples across wraps, reversal and camera steps", async () => {
  const { CloudClipmapAdvectionScheduler, CloudColumnWind } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudClipmapAdvection.ts");
  const wind = new CloudColumnWind();
  const grid = new Float32Array(64);
  const rings = [625, 3125].map((cellSizeM) => ({
    cellSizeM,
    initialized: false,
    centerGridX: 0,
    centerGridY: 0,
    lastHardKey: "",
    lastDynamicKey: "",
    sweepRow: 0,
    pendingDynamicSweep: false,
    pendingHardRefresh: false,
  }));
  const clock = new CloudClipmapAdvectionScheduler();
  const slots = rings.map(() => Array(128));
  let tick = 0;
  const origin = -372007.03125;
  const render = (delta, north = 0, defer = false) => {
    wind.advance(origin + delta, rings, grid);
    const dynamicKey = String(wind.centerMeters);
    const plans = clock.planFrame(rings, {
      clipmapXY: 128,
      camEast: 0,
      camNorth: north,
      hardKey: "deck",
      nowMs: tick++ * 120,
      dynamicKey,
      deferRollingStripe: defer,
      oroHasDirtyRect: false,
      oroCoarseCompleted: false,
    }).ringPlans;
    let rows = 0;
    for (const plan of plans) {
      const r = rings[plan.ringIndex];
      for (const rect of plan.rects) {
        rows += rect.rows;
        assert.ok(
          rect.gy0 >= plan.targetGy - 64 &&
            rect.gy0 + rect.rows <= plan.targetGy + 64,
        );
        for (let y = rect.gy0; y < rect.gy0 + rect.rows; ++y) {
          slots[plan.ringIndex][y & 127] = [...wind.positions];
        }
      }
      r.initialized = true;
      r.centerGridY = plan.targetGy;
      if (plan.advanceHardKey) r.lastHardKey = "deck";
      if (plan.advanceDynamicKey) r.lastDynamicKey = dynamicKey;
      wind.record(r, plan.advanceDynamicKey);
    }
    for (const ring of slots) {
      for (const cell of ring) {
        const value = cell.reduce(
          (s, x, i) => s + (x - origin) * grid[60 + i],
          0,
        );
        assert.ok(
          Math.abs(value - delta) < 0.0001,
          `stale slot at ${delta}, got ${value}`,
        );
      }
    }
    return rows;
  };
  assert.equal(render(0), 256);
  for (let d = 2; d <= 720; d += 2) {
    // A southward move during each sweep must never skip a physical row.
    assert.ok(render(d, -625 * Math.floor(d / 22)) <= 17);
  }
  for (let d = 718; d >= -360; d -= 2) assert.ok(render(d, -20000) <= 16);
  assert.equal(render(-360, -20000), 0);
  // Outrun the rolling updates while they are deferred, then reverse.
  assert.equal(render(400, -20000, true), 256);
  assert.equal(render(-200, -20000, true), 256);
  assert.equal(render(-200, -20000, true), 0);
});

test("A settled wind jump beyond both rings evaluates the requested column exactly", async () => {
  const { CloudColumnWind } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudClipmapAdvection.ts");
  for (const origin of [-372004.609375, 275995.390625]) {
    for (const sign of [-1, 1]) {
      const wind = new CloudColumnWind();
      const rings = [{ initialized: false }, { initialized: false }];
      const grid = new Float32Array(64);
      let now = 0;
      const step = (offset) => {
        now += 40;
        wind.advance(origin + offset * sign, rings, grid, now);
        const refills = rings.filter((r) => !r.initialized).length;
        for (const ring of rings) {
          if (!ring.initialized) {
            wind.record(ring, true);
            ring.initialized = true;
          }
        }
        return refills;
      };
      assert.equal(step(0), 2);
      const check = (offset) => {
        const active = Array.from(wind.positions).filter(
          (_, i) => grid[60 + i] > 0,
        );
        assert.deepEqual(active, [Math.fround(origin + offset * sign)]);
      };
      check(0);
      assert.equal(step(1200), 0);
      assert.equal(step(1200), 2);
      check(1200);
      assert.equal(step(1200), 0);
      assert.equal(step(0), 0);
      assert.equal(step(0), 2);
      check(0);
      assert.equal(step(0), 0);
      // The neighboring sample is already resident. Keep fractional motion.
      assert.equal(step(60), 0);
      assert.equal(step(60), 0);
      assert.ok(Math.abs(grid[60] - 2 / 3) < 1e-6);
    }
  }
});

test("An orbit return refreshes stale cells before the grid becomes visible", async () => {
  const { enableEngineTsResolution } =
    await import("./lib/engine-ts-resolver.mjs");
  enableEngineTsResolution();
  const { CloudClipmapAdvectionScheduler } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudClipmapAdvection.ts");
  const schedule = (resumingGrid, state = {}, inputs = {}) => {
    const rings = [625, 3125].map((cellSizeM) => ({
      cellSizeM,
      initialized: true,
      centerGridX: 0,
      centerGridY: 0,
      lastHardKey: "deck",
      lastDynamicKey: "morning",
      sweepRow: 0,
      pendingDynamicSweep: false,
      pendingHardRefresh: false,
      ...state,
    }));
    const frame = new CloudClipmapAdvectionScheduler().planFrame(rings, {
      clipmapXY: 128,
      camEast: 0,
      camNorth: 0,
      hardKey: "deck",
      dynamicKey: "evening",
      nowMs: 0,
      oroHasDirtyRect: false,
      oroCoarseCompleted: false,
      resumingGrid,
      ...inputs,
    });
    return { rings, frame };
  };
  const runRollingOrbitReturn = (state = {}, inputs = {}) => {
    const rings = [625, 3125].map((cellSizeM) => ({
      cellSizeM,
      initialized: true,
      centerGridX: 0,
      centerGridY: 0,
      lastHardKey: "deck",
      lastDynamicKey: "morning",
      sweepRow: 0,
      pendingDynamicSweep: false,
      pendingHardRefresh: false,
      ...state,
    }));
    const sched = new CloudClipmapAdvectionScheduler();
    const written = [new Set(), new Set()];
    const hardKey = inputs.hardKey ?? "deck";
    const dynamicKey = inputs.dynamicKey ?? "evening";
    for (let step = 0; step < 16; step++) {
      const frame = sched.planFrame(rings, {
        clipmapXY: 128,
        camEast: 0,
        camNorth: 0,
        hardKey,
        dynamicKey,
        nowMs: step * 16,
        oroHasDirtyRect: false,
        oroCoarseCompleted: false,
        resumingGrid: true,
        ...inputs,
      });
      assert.equal(frame.ringPlans.length, 1);
      const plan = frame.ringPlans[0];
      assert.equal(plan.rects.length, 1);
      assert.equal(plan.rects[0].cols, 128);
      assert.equal(plan.rects[0].rows, 16);
      for (let r = 0; r < plan.rects[0].rows; r++) {
        written[plan.ringIndex].add(plan.rects[0].gy0 + r);
      }
      const ring = rings[plan.ringIndex];
      ring.centerGridX = plan.targetGx;
      ring.centerGridY = plan.targetGy;
      if (plan.markInitialized) ring.initialized = true;
      if (plan.advanceHardKey) ring.lastHardKey = hardKey;
      if (plan.advanceDynamicKey) ring.lastDynamicKey = dynamicKey;
      if (step < 15) {
        assert.equal(frame.runSdfPass, false);
        assert.ok(!rings[0].initialized || !rings[1].initialized);
      } else {
        assert.equal(plan.markInitialized, true);
        assert.equal(plan.advanceHardKey, true);
        assert.equal(plan.advanceDynamicKey, true);
        assert.equal(frame.runSdfPass, true);
      }
    }
    for (let ri = 0; ri < 2; ri++) {
      assert.equal(rings[ri].initialized, true);
      assert.equal(rings[ri].pendingDynamicSweep, false);
      assert.equal(rings[ri].sweepRow, 0);
      assert.equal(written[ri].size, 128);
    }
  };
  runRollingOrbitReturn({ sweepRow: 80, pendingDynamicSweep: true });
  const fresh = { lastDynamicKey: "evening" };
  assert.equal(schedule(true, fresh).frame.anyRingUpdated, false);
  runRollingOrbitReturn(fresh, { hardKey: "storm" });
  const ordinary = schedule(false).frame.ringPlans;
  assert.equal(ordinary.length, 1);
  assert.equal(ordinary[0].rects[0].rows, 16);
  // A new epoch halfway through a sweep cannot certify rows from the first
  // epoch. Keep progressing under continuous changes, then converge at rest.
  for (const final of ["evening", "morning"]) {
    const rings = schedule(false, { lastDynamicKey: "evening" }).rings;
    for (const r of rings) r.lastDynamicKey = "morning";
    const owner = new CloudClipmapAdvectionScheduler();
    const atlas = rings.map(() => Array(128).fill("morning"));
    let writes = 0;
    for (let i = 0; i < 36; ++i) {
      const dynamicKey = i < 6 ? "noon" : final;
      const frame = owner.planFrame(rings, {
        clipmapXY: 128,
        camEast: 0,
        camNorth: 0,
        hardKey: "deck",
        dynamicKey,
        nowMs: i * 150,
        oroHasDirtyRect: false,
        oroCoarseCompleted: false,
        resumingGrid: false,
      });
      assert.ok(frame.ringPlans.length <= 1);
      for (const plan of frame.ringPlans) {
        const r = rings[plan.ringIndex],
          rows = atlas[plan.ringIndex];
        for (const rect of plan.rects) {
          ++writes;
          rows.fill(dynamicKey, rect.gy0 + 64, rect.gy0 + 64 + rect.rows);
        }
        if (plan.advanceDynamicKey) {
          assert.ok(
            rows.every((key) => key === dynamicKey),
            "mixed wind rows published",
          );
          r.lastDynamicKey = dynamicKey;
        }
      }
    }
    assert.equal(writes, 32);
    assert.ok(
      rings.every((r) => r.lastDynamicKey === final && !r.pendingDynamicSweep),
    );
    assert.ok(atlas.every((rows) => rows.every((key) => key === final)));
  }
});

test("A large scalar wind step replaces both column rings and the shadow together", async () => {
  const directory = "Renderer/WebGPU/";
  const owner = directory + "WebGPUCloudCheckerboard.ts";
  const { WebGPUCloudToroidalClipmap } = await importBundledTs(
    directory + "WebGPUCloudToroidalClipmap.ts",
  );
  const { CLOUD_MATERIAL_FLOW_OFFSET } = await importBundledTs(
    directory + "WebGPUCloudUniformLayout.ts",
  );
  const { publishPackedCloudWind } = await importBundledTs(owner);

  function exercise(publish) {
    const map = Object.create(WebGPUCloudToroidalClipmap.prototype);
    const u = new Float32Array(256);
    const cache = { uniformData: u, toroidalClipmap: map, shadowSnapEpoch: 7 };
    let frame = 0;
    u[43] = 0.48;
    u[48] = 1;
    u[50] = 20;
    function step(seconds, expectedJump) {
      map._rings = [{ initialized: true }, { initialized: true }];
      map._reflectionFrame = { frameNumber: frame };
      const prev = cache.shadowSnapEpoch;
      // The public coverage pass unpublishes the frame before a new upload.
      if (cache.scalarWind) cache.scalarWind.frame = undefined;
      u[35] = seconds;
      publish(cache, ++frame);
      assert.equal(
        cache.shadowSnapEpoch,
        prev + Number(expectedJump),
        "shadow epoch",
      );
      assert.ok(
        map._rings.every((ring) => ring.initialized === !expectedJump),
        "both rings",
      );
      assert.equal(
        map.getReflectionProbeInputs() === null,
        expectedJump,
        "old reflection",
      );
    }
    step(-18000, false);
    for (let j = 1; j <= 16; j++) step(-18000 + 10 * j, false);
    step(-17715, false); // Exactly 2,500 m.
    step(-17475, true);
    step(-17475, false);
    step(-17955, true);
    step(-17715, true);
    u[48] = 0;
    u[49] = 1;
    step(-17715, true);
    u[CLOUD_MATERIAL_FLOW_OFFSET + 1] = 1;
    step(800, false);
    u[CLOUD_MATERIAL_FLOW_OFFSET + 1] = 0;
    step(600, false);
    u[43] = 0;
    step(900, false);
    u[50] = 0;
    step(1200, false);
    u[43] = 0.48;
    step(1400, false);
    step(1900, false);
  }
  exercise(publishPackedCloudWind);
  const inert = await importMutatedModule(
    owner,
    /WebGPUCloudCheckerboard\.ts$/,
    (source) => source.replace("if (windJump) {", "if (false && windJump) {"),
  );
  assert.throws(() => exercise(inert.publishPackedCloudWind), /shadow epoch/);
});

test("One projected scale controls grid updates, sampling and the expanded shell", async () => {
  const { cloudColumnLod } = await importBundledTs(
    "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts",
  );
  // A fixed 40 km footprint at 960 pixels stays resolved even from orbit.
  const narrow = cloudColumnLod(40000 / 960);
  assert.equal(narrow.grid, 1);
  assert.equal(narrow.satellite, 0);
  let prev = narrow;
  for (let metres = 42; metres <= 1600; metres++) {
    const current = cloudColumnLod(metres);
    assert.ok(current.grid >= 0 && current.grid <= prev.grid);
    assert.ok(current.satellite >= prev.satellite && current.satellite <= 1);
    assert.ok(prev.grid - current.grid < 0.01);
    assert.ok(current.satellite - prev.satellite < 0.01);
    prev = current;
  }
  assert.equal(prev.grid, 0);
  assert.equal(prev.satellite, 1);
  assert.equal(cloudColumnLod(145).grid, 1);
});

test("The temporal shell follows convective activation and independent storm bounds", async () => {
  const { WebGPUCloudToroidalClipmap } = await importBundledTs(
    "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts",
  );
  const map = Object.create(WebGPUCloudToroidalClipmap.prototype);
  const u = new Float32Array(64);
  map.uniformData = u;
  map._rings = [{ lastHardKey: "west" }, { lastHardKey: "east" }];
  const staggeredKey = map.columnShadowKey;
  map._rings[1].lastHardKey = "west";
  assert.notEqual(map.columnShadowKey, staggeredKey);
  // While rows stream in, a shadow can be reused. Each ring's completed
  // weather sweep must invalidate that map even if the clock has stopped.
  for (const ring of map._rings) {
    const old = map.columnShadowKey;
    ring.pendingDynamicSweep = true;
    ring.sweepRow = 64;
    assert.equal(map.columnShadowKey, old);
    ring.lastDynamicKey = "3|18";
    assert.notEqual(map.columnShadowKey, old);
  }
  assert.equal(map.expandedTopMeters, 0);
  assert.equal(map.expandedBaseMeters, Infinity);
  // Tower detail can remain resolved when the cache reaches zero weight.
  u[56] = 12500;
  assert.equal(map.expandedTopMeters, 12500);
  u[19] = 1;
  assert.equal(map.expandedTopMeters, 12500);
  u[33] = 1;
  u[35] = 15000;
  u[36] = 900;
  assert.equal(map.expandedTopMeters, 15000);
  assert.equal(map.expandedBaseMeters, 900);
  u[19] = 0;
  assert.equal(map.expandedTopMeters, 15000);
  u[33] = 0;
  assert.equal(map.expandedTopMeters, 12500);
  u[56] = 0;
  assert.equal(map.expandedTopMeters, 0);
});

test("Only structural shell changes interrupt temporal history during a zoom", async () => {
  const { WebGPUCloudToroidalClipmap } = await importBundledTs(
    "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts",
  );
  const {
    CLOUD_TEMPORAL_RESET_DECK_BOUNDS: cut,
    CLOUD_TEMPORAL_RESET_TELEPORT: jump,
    classifyCloudTemporalHistoryReset: classify,
    commitCloudTemporalHistoryState: commit,
    createCloudTemporalHistoryState,
    createCloudTemporalHistorySample,
    setCloudTemporalDeckBounds,
  } = await importBundledTs("Renderer/WebGPU/WebGPUCloudTemporalHistory.ts");
  const map = Object.create(WebGPUCloudToroidalClipmap.prototype);
  const u = new Float32Array(64);
  map.uniformData = u;
  const state = createCloudTemporalHistoryState();
  const sample = createCloudTemporalHistorySample();
  Object.assign(sample, {
    frameNumber: 0,
    temporalActive: true,
    transformValid: true,
  });
  const deck = (bottom = 1350, top = 10800, clip = map) =>
    setCloudTemporalDeckBounds(sample, bottom, top, clip);
  const advance = (expected) => {
    sample.frameNumber++;
    assert.equal(classify(state, sample), expected);
    commit(state, sample, true);
  };
  u[56] = 12500;
  deck();
  commit(state, sample, true);
  for (const ceiling of [12499, 11800, 10800, 10800, 11600, 12500]) {
    u[56] = ceiling;
    u[19] = ceiling === 12500 ? 1 : 0;
    sample.cameraZ += 15000;
    deck();
    assert.equal(map.expandedTopMeters, ceiling);
    advance(0);
  }
  u[33] = 1;
  u[35] = 15000;
  u[36] = 900;
  deck();
  advance(cut);
  deck(1350, 11000);
  commit(state, sample, false);
  advance(cut);
  deck(1400, 11000);
  advance(cut);
  u[36] = 0;
  deck(1400, 11000);
  advance(cut);
  u[35] = 14999;
  deck(1400, 11000);
  advance(cut);
  u[56] = 0;
  deck(1400, 11000);
  advance(cut);
  u[33] = 0;
  deck(1400, 11000);
  advance(cut);
  setCloudTemporalDeckBounds(sample, 1400, 11000);
  advance(cut);
  advance(0);
  sample.cameraZ += 50001;
  advance(jump);
});

test("The selected clipmap cuts history once per actual orbital shortcut change", async () => {
  const load = (name) => importBundledTs("Renderer/WebGPU/" + name + ".ts");
  const { cloudClipmapUsesOrbitalShortcut: usesShortcut } = await load(
    "WebGPUCloudMarchRecipe",
  );
  const { ShaderDefineExt, ShaderDefineHi } = await load("WebGPUShaderDefines");
  const {
    CLOUD_TEMPORAL_RESET_ORBITAL_SHORTCUT: cut,
    classifyCloudTemporalHistoryReset: classify,
    commitCloudTemporalHistoryState: commit,
    createCloudTemporalHistoryState,
    createCloudTemporalHistorySample,
  } = await load("WebGPUCloudTemporalHistory");
  const state = createCloudTemporalHistoryState();
  const sample = createCloudTemporalHistorySample();
  const u = new Float32Array(64);
  const data = new Float32Array(128);
  const cache = {
    uniformData: data,
    selectedMarchDefinesHi: 0,
    selectedMarchDefinesExt: 0,
  };
  data[64] = 2;
  u[56] = 12451;
  Object.assign(sample, {
    frameNumber: 0,
    cameraZ: 205000,
    deckBottom: 1350,
    deckTop: 10800,
    temporalActive: true,
    transformValid: true,
    clipmapActive: true,
    convectiveExpansion: true,
  });
  commit(state, sample, true);
  const check = (height, expected) => {
    data[63] = sample.cameraZ = height;
    sample.frameNumber++;
    u[56]--;
    sample.orbitalShortcut = usesShortcut(cache, u);
    assert.equal(classify(state, sample), expected);
    commit(state, sample, true);
  };
  check(206249.6875, 0);
  check(211159.015625, cut);
  check(210000, 0);
  check(209999, cut);
  check(206249.6875, 0);
  u[57] = 0.99;
  check(206249.6875, cut);
  check(210000, 0);
  u[57] = 0.989;
  check(210000, 0);
  check(209999, cut);
  u[33] = 1;
  check(211159.015625, 0);
  u[33] = 0;
  data[64] = 0;
  check(211159.015625, 0);
  data[64] = 1;
  cache.selectedMarchDefinesExt = ShaderDefineExt.CLOUD_REALIZED_PREVIEW;
  check(211159.015625, 0);
  cache.selectedMarchDefinesExt = 0;
  cache.selectedMarchDefinesHi = ShaderDefineHi.CLOUD_WEATHER_VERTICAL;
  check(211159.015625, 0);
  cache.selectedMarchDefinesHi = ShaderDefineHi.CLOUD_WEATHER_POPULATIONS;
  check(211159.015625, 0);
  cache.selectedMarchDefinesHi = 0;
  check(211159.015625, cut);
});

test("History backtraces the packed density wind in both clock directions", async () => {
  const { enableEngineTsResolution } =
    await import("./lib/engine-ts-resolver.mjs");
  enableEngineTsResolution();
  const { computeCloudWindAdvectionDelta } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudCheckerboard.ts");
  const { CLOUD_MATERIAL_FLOW_OFFSET } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUCloudUniformLayout.ts");
  const data = new Float32Array(196);
  data.set([0.7, 0.3, 20], 48);
  const cache = { temporalFirstFrame: false, uniformData: data };
  const preset = { temporalUpdateFraction: 1 / 8 };
  const tick = (t, lon = 0) => {
    const radius = 6378137;
    const camera = {
      x: radius * Math.cos(lon),
      y: radius * Math.sin(lon),
      z: 0,
    };
    data[35] = t;
    return computeCloudWindAdvectionDelta(cache, preset, true, camera);
  };
  tick(0);
  for (const [t, dt] of [
    [1, 1],
    [0, -1],
    [0, 0],
  ]) {
    const { wdx, wdy, wdz } = tick(t);
    assert.ok(Math.hypot(wdx, wdy + dt * 14, wdz + dt * 6) < 1e-5);
  }
  tick(18000);
  const still = { wdx: 0, wdy: 0, wdz: 0, adaptiveBlend: 1 / 8 };
  assert.deepEqual(tick(18000, 0.001), still);
  assert.deepEqual(tick(18000, Math.PI / 2), still);
  const moving = tick(18001, Math.PI / 2);
  assert.ok(Math.hypot(moving.wdx - 14, moving.wdy, moving.wdz + 6) < 1e-5);
  data[CLOUD_MATERIAL_FLOW_OFFSET + 1] = 1;
  assert.deepEqual(tick(18002), still);
  data[CLOUD_MATERIAL_FLOW_OFFSET + 1] = 0;
  assert.deepEqual(tick(12), still);
  assert.ok(Math.abs(tick(13).wdy + 14) < 1e-5);
  assert.equal(tick(213).wdy, 0);
});

test("Wave A: CloudClipmapSdf & CloudClipmapUpdate use core-spec rgba8unorm (zero r8unorm storage)", () => {
  const sdfWgsl = fs.readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Compute/CloudClipmapSdf.wgsl"),
    "utf8",
  );
  const updWgsl = fs.readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Compute/CloudClipmapUpdate.wgsl"),
    "utf8",
  );
  const clipmapTs = fs.readFileSync(
    path.join(engineSrc, "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts"),
    "utf8",
  );
  assert.ok(
    !sdfWgsl.includes("r8unorm"),
    "CloudClipmapSdf must not require r8unorm storage",
  );
  assert.ok(
    !updWgsl.includes("r8unorm"),
    "CloudClipmapUpdate must not require r8unorm storage",
  );
  assert.ok(
    !clipmapTs.includes('"r8unorm"'),
    "WebGPUCloudToroidalClipmap must use core-spec rgba8unorm",
  );
  assert.ok(
    sdfWgsl.includes("fn initBrickSdf"),
    "initBrickSdf entry point present",
  );
  assert.ok(sdfWgsl.includes("fn sweepSdfX"), "sweepSdfX entry point present");
  assert.ok(sdfWgsl.includes("fn sweepSdfY"), "sweepSdfY entry point present");
  assert.ok(sdfWgsl.includes("fn sweepSdfZ"), "sweepSdfZ entry point present");
  const profile = fs.readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Environment/CloudColumnProfile.wgsl"),
    "utf8",
  );
  assert.match(profile, /\bcloudEffectiveCoverage\(coverage\)/);
  assert.match(updWgsl, /let cell = cloudColumnProfile\(/);
  assert.match(updWgsl, /cell\.r, second\.r, third\.r, cell\.b/);
  assert.match(updWgsl, /cell\.a, second\.a, third\.a/);
  assert.match(sdfWgsl, /max\(v\.r, max\(v\.g, v\.b\)\)/);
  assert.doesNotMatch(profile, /fn \w*[Ee]ffectiveCoverage\(/);
  assert.doesNotMatch(updWgsl, /fn \w*[Ee]ffectiveCoverage\(/);
  assert.match(
    clipmapTs,
    /CloudDensityDomainWGSL.*CloudColumnProfileWGSL.*CloudClipmapUpdateWGSL/,
  );
});

test("Wave B-D: WebGPU core-spec binding & struct-size ceilings remain intact", () => {
  const fieldWgsl = fs.readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Environment/CloudFieldAndStamps.wgsl"),
    "utf8",
  );
  const oceanWgsl = fs.readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
    "utf8",
  );
  const oceanLines = oceanWgsl.split(/\r?\n/).length;
  assert.ok(
    oceanLines < 950,
    `OceanSurface.wgsl must stay < 950L (got ${oceanLines})`,
  );

  // @group(1) has strictly 2 sampled 3D textures (bindings 1 & 2) + 2 read-only storage buffers (bindings 4 & 5)
  const g1Textures =
    fieldWgsl.match(
      /@group\(1\)\s+@binding\(\d+\)\s+var\s+\w+\s*:\s*texture_/g,
    ) ?? [];
  const g1Storage =
    fieldWgsl.match(/@group\(1\)\s+@binding\(\d+\)\s+var<storage/g) ?? [];
  assert.equal(
    g1Textures.length,
    2,
    "fragment @group(1) sampled texture count must stay 2 (13+2 = 15 <= 16)",
  );
  assert.equal(
    g1Storage.length,
    2,
    "fragment @group(1) storage buffer count must stay 2 (4+2 = 6 <= 8)",
  );

  // Every new & touched <1,000L TS module stays strictly < 1,000L
  const boundedFiles = [
    "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts",
    "Renderer/WebGPU/WebGPUCloudStormExtinction.ts",
    "Renderer/WebGPU/WebGPUCloudStormNvdf.ts",
    "Renderer/WebGPU/WebGPUCloudOrographicField.ts",
    "Renderer/WebGPU/WebGPUCloudCheckerboard.ts",
    "Renderer/WebGPU/WebGPUCloudTemporalAndAttachments.ts",
    "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
    "Renderer/WebGPU/WebGPUVolumetricFogUniforms.ts",
    "Renderer/WebGPU/WebGPUOceanWeatherCoupling.ts",
    "Renderer/WebGPU/WebGPUGlobeSurfaceCameraBlocksUB.ts",
  ];
  for (const rel of boundedFiles) {
    const lines = fs
      .readFileSync(path.join(engineSrc, rel), "utf8")
      .split(/\r?\n/).length;
    assert.ok(lines < 1000, `${rel} must remain < 1,000 lines (got ${lines})`);
  }

  // Scene/ purity: CloudStormRegistry & AtmosphericConditions never import Renderer/WebGPU
  for (const rel of [
    "Scene/CloudStormRegistry.ts",
    "Scene/AtmosphericConditions.js",
  ]) {
    const src = fs.readFileSync(path.join(engineSrc, rel), "utf8");
    assert.ok(
      !src.includes("Renderer/WebGPU"),
      `${rel} must not import Renderer/WebGPU`,
    );
  }
});

test("Wave C & D: CloudStormRegistry extended lightning bounce, GeoJSON feed & live track interpolation", async () => {
  const coreMod = await import(
    pathToFileURL(path.join(root, "packages/core/Build/Unminified/index.js"))
      .href
  );
  const engineMod = await import(
    pathToFileURL(path.join(root, "packages/engine/Build/Unminified/index.js"))
      .href
  );
  const { CloudStormType, CloudVolumetrics } = engineMod;
  const { Cartesian3 } = coreMod;

  const vol = new CloudVolumetrics();
  const reg = vol.storms;
  const CloudStormRegistryCtor = reg.constructor;
  const added = reg.fromGeoJsonFeed({
    features: [
      {
        id: "ok-cb",
        geometry: { type: "Point", coordinates: [-97.5, 35.4] },
        properties: {
          type: "SUPERCELL_CB",
          radius: 26000,
          anvilSpread: 46000,
          lightningRate: 1.0,
          intensity: 1.0,
        },
      },
    ],
  });
  assert.equal(added.length, 1);
  assert.equal(added[0].type, CloudStormType.SUPERCELL_CB);

  // Camera 42 km south of Oklahoma supercell: outside local rain, INSIDE extended 2.5x lightning reach!
  const cam42km = Cartesian3.fromDegrees(-97.45, 35.02, 5200);
  let peakBounce = 0;
  for (let t = 0; t < 6.0; t += 0.05) {
    peakBounce = Math.max(
      peakBounce,
      reg.sampleStormLightningBounce(cam42km, t),
    );
  }
  assert.ok(
    peakBounce > 0.25,
    `Expected visible extended lightning bounce at 42 km (got ${peakBounce})`,
  );

  // Live track interpolation
  const trackFeed = CloudStormRegistryCtor.createLiveTrackFeed([
    {
      id: "cyclone-alpha",
      type: CloudStormType.HURRICANE,
      waypoints: [
        { timeSeconds: 0, longitude: -88.0, latitude: 24.0, intensity: 0.6 },
        { timeSeconds: 100, longitude: -90.0, latitude: 26.0, intensity: 1.0 },
      ],
    },
  ]);
  reg.setLiveFeed(trackFeed);
  reg.tickLiveFeed(50);
  const moved = reg.get("cyclone-alpha");
  assert.ok(moved, "Live track storm created");
  assert.ok(
    Math.abs(moved.longitude - -89.0) < 1e-6,
    `Midpoint lon expected -89, got ${moved.longitude}`,
  );
  assert.ok(
    Math.abs(moved.latitude - 25.0) < 1e-6,
    `Midpoint lat expected 25, got ${moved.latitude}`,
  );
  assert.ok(
    Math.abs(moved.intensity - 0.8) < 1e-6,
    `Midpoint intensity expected 0.8, got ${moved.intensity}`,
  );
});
