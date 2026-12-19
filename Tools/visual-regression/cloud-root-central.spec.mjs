// @purpose Exercises actual renderer optional-family preparation and paired mask/visible selection.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  loadCentral,
  fixture,
  prepare,
  late,
  pipeline,
  group,
  settleRenderPipelines,
} from "./cloud-root-central.support.mjs";
Error.stackTraceLimit = 0;
const engine = await loadCentral();
test("OFF allocates no optional bridge; ready mask and visible use one owned family", () => {
  let f = fixture(engine, false);
  let outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  assert.equal(engine.bridgeState.instances.length, 0);
  engine.cancelPreparedCloudFrame(outcome);
  f = fixture(engine);
  outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  const owner = engine.bridgeState.instances.at(-1);
  assert.ok(owner, "central bridge hook must construct an optional owner");
  assert.equal(
    pipeline(
      f.receipts.passes.find(
        (p) =>
          p.descriptor?.label === "ProceduralClouds transmittance-mask pass",
      ),
    ),
    owner.family.maskPipeline,
  );
  assert.equal(late(engine, f, outcome), true);
  const passes = f.receipts.passes.filter((p) => p.calls);
  assert.ok(passes.some((p) => pipeline(p) === owner.family.mainPipeline));
  for (const p of passes.filter((p) =>
    [owner.family.maskPipeline, owner.family.mainPipeline].includes(
      pipeline(p),
    ),
  ))
    assert.equal(group(p), owner.group);
});

test("pending before mask freezes ordinary pair even after optional readiness changes", () => {
  engine.bridgeState.mode = "pending";
  const f = fixture(engine),
    outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  const owner = engine.bridgeState.instances.at(-1),
    mask = f.receipts.passes.find(
      (p) => p.descriptor?.label === "ProceduralClouds transmittance-mask pass",
    );
  assert.notEqual(pipeline(mask), owner.family.maskPipeline);
  engine.bridgeState.mode = "ready";
  assert.equal(late(engine, f, outcome), true);
  const visible = f.receipts.passes.find(
    (p) => p.descriptor?.label === "ProceduralClouds pass",
  );
  assert.notEqual(pipeline(visible), owner.family.mainPipeline);
  assert.notEqual(group(visible), owner.group);
});
test("ready family becoming stale after mask aborts visible instead of one-pass detailed fallback", () => {
  const f = fixture(engine),
    outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  const before = f.receipts.passes.length;
  engine.bridgeState.current = false;
  assert.equal(late(engine, f, outcome), false);
  assert.equal(f.receipts.passes.length, before);
  engine.bridgeState.current = true;
});
test("successor encoder is admitted only after producer submit and family receives exact successor", () => {
  const f = fixture(engine),
    outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  engine.completePreparedCloudMask(outcome);
  f.context.endFrame();
  const successor = f.makeEncoder({ label: "successor" });
  f.context._currentCommandEncoder = successor;
  assert.equal(late(engine, f, outcome), true);
  assert.equal(engine.bridgeState.calls.at(-1).encoder, successor);
  assert.equal(engine.bridgeState.frames.at(-1).encoderCurrent({}), false);
});
test("ordinary shadow pipeline remains separate from optional visible family", async () => {
  const f = fixture(engine);
  f.config.cloudCastShadows = true;
  await compileShadowPipeline(f);
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  assert.equal(late(engine, f, outcome), true);
  const owner = engine.bridgeState.instances.at(-1),
    shadows = f.receipts.passes.filter((p) =>
      /shadow/i.test(p.descriptor?.label ?? ""),
    );
  assert.ok(shadows.length > 0);
  for (const pass of shadows) {
    assert.notEqual(pipeline(pass), owner.family.mainPipeline);
    assert.notEqual(pipeline(pass), owner.family.maskPipeline);
    assert.notEqual(group(pass), owner.group);
  }
});
test("context teardown detaches bridge before foreign failure and continues typed cleanup", async () => {
  const f = fixture(engine);
  await f.context.getFeatureRendererAsync(
    engine.FeatureRendererKey.PROCEDURAL_CLOUDS,
  );
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  engine.cancelPreparedCloudFrame(outcome);
  const cache = f.context._cloudCache,
    owner = engine.bridgeState.instances.at(-1),
    typed = cache.typedWeather;
  engine.bridgeState.throwDestroy = true;
  const errors = [],
    old = console.error;
  console.error = (...args) => errors.push(args);
  try {
    f.context.destroy();
  } finally {
    console.error = old;
    engine.bridgeState.throwDestroy = false;
  }
  assert.equal(owner.detached, true);
  assert.equal(owner.destroyed, 1);
  assert.equal(cache.spatialRootBridge, null);
  assert.equal(typed.buffer, null);
  assert.equal(f.deviceDestroyed, 1);
  assert.ok(errors.length > 0);
});
test("source witness tracks actual ownership and publication version while excluding retired frame lease", () => {
  const f = fixture(engine);
  const bytes = new Uint8Array(1440 * 721 * 4),
    current = { bytes, width: 1440, height: 721, contentVersion: 1 };
  const provider = {
    version: 7,
    getPackedPublication: () => ({ version: 7, current, previous: null }),
  };
  f.config.weatherProvider = provider;
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  const frame = engine.bridgeState.frames.at(-1),
    cache = f.context._cloudCache;
  assert.equal(frame.sourceCurrent(), true);
  assert.equal(frame.encoderCurrent(f.encoder), true);
  engine.cancelPreparedCloudFrame(outcome);
  f.context.endFrame();
  assert.equal(frame.encoderCurrent(f.encoder), false);
  assert.equal(frame.sourceCurrent(), true);
  for (const [object, key, replacement] of [
    [f.context, "_device", {}],
    [f.context, "_cloudCache", {}],
    [cache, "noise", {}],
    [cache, "noisePreparation", {}],
    [cache, "typedWeather", {}],
    [cache, "weatherView", {}],
    [cache, "weatherProviderBytes", new Uint8Array(bytes)],
    [provider, "version", 8],
    [f.context, "resourceGeneration", 2],
    [cache.typedWeather.materials, "generation", 99],
    [f.config, "weatherProvider", {}],
    [cache, "selectedMarchDefinesHi", cache.selectedMarchDefinesHi ^ 1],
    [cache, "selectedMarchDefinesExt", cache.selectedMarchDefinesExt ^ 1],
  ]) {
    const original = object[key];
    object[key] = replacement;
    assert.equal(frame.sourceCurrent(), false, key);
    object[key] = original;
    assert.equal(frame.sourceCurrent(), true, key + " restored");
  }
  const bufferDescriptor = Object.getOwnPropertyDescriptor(
    cache.typedWeather,
    "buffer",
  );
  Object.defineProperty(cache.typedWeather, "buffer", {
    configurable: true,
    value: { replaced: true },
  });
  assert.equal(frame.sourceCurrent(), false, "material buffer identity");
  Object.defineProperty(cache.typedWeather, "buffer", bufferDescriptor);
  assert.equal(frame.sourceCurrent(), true, "material buffer restored");
  assert.equal(frame.selectedPipeline, cache.selectedMarchPipeline);
  assert.equal(frame.selectedDefinesHi, cache.selectedMarchDefinesHi);
  assert.ok(Number.isInteger(frame.requestedDefinesHi));
});

async function assertFamily(type) {
  const f = fixture(type),
    outcome = prepare(type, f);
  assert.equal(outcome.kind, "prepared");
  const owner = type.bridgeState.instances.at(-1);
  assert.ok(owner, "central bridge hook must construct an optional owner");
  const mask = f.receipts.passes.find(
    (p) => p.descriptor?.label === "ProceduralClouds transmittance-mask pass",
  );
  assert.ok(
    pipeline(mask) === owner.family.maskPipeline,
    "mask pipeline family identity",
  );
  assert.ok(group(mask) === owner.group, "mask group family identity");
  assert.equal(late(type, f, outcome), true);
  const visible = f.receipts.passes.find(
    (p) => p.descriptor?.label === "ProceduralClouds pass",
  );
  assert.ok(
    pipeline(visible) === owner.family.mainPipeline,
    "visible pipeline family identity",
  );
  assert.ok(group(visible) === owner.group, "visible group family identity");
}
test("actual prepare one-pass pipeline and wrong group mutations fail same family predicate", async () => {
  await assertFamily(engine);
  for (const [targetName, from, to] of [
    [
      "WebGPUProceduralCloudRenderer.ts",
      "candidateSpatialFamily = prepareCloudSpatialRootBridgeFrame(",
      "candidateSpatialFamily = null && prepareCloudSpatialRootBridgeFrame(",
    ],
    [
      "WebGPUCloudCompositeAndMaskPass.ts",
      "spatialDraw?.mainPipeline ?? cache.pipeline!",
      "cache.pipeline!",
    ],
    [
      "WebGPUCloudCompositeAndMaskPass.ts",
      "spatialFamily ? spatialEarlyDraw!.bindGroup : earlyMaskGroup",
      "earlyMaskGroup",
    ],
  ]) {
    const type = await loadCentral((text, name) => {
      if (name !== targetName) return text;
      assert.ok(text.includes(from));
      return text.replace(from, to);
    });
    await assert.rejects(assertFamily(type), assert.AssertionError);
  }
});
async function assertAbort(type) {
  const f = fixture(type),
    outcome = prepare(type, f);
  assert.equal(outcome.kind, "prepared");
  type.bridgeState.current = false;
  assert.equal(late(type, f, outcome), false);
  assert.equal(
    f.receipts.passes.filter(
      (p) => p.descriptor?.label === "ProceduralClouds pass",
    ).length,
    0,
  );
}
test("unreachable stale-family abort cannot quietly choose one-pass detailed fallback", async () => {
  await assertAbort(engine);
  engine.bridgeState.current = true;
  // The late-pass abort lives in the bind-group companion's executeLate.
  const mutant = await loadCentral((text, name) => {
    if (name !== "WebGPUCloudBindGroupFactory.ts") return text;
    const from =
      "if (spatialFamily && !spatialDraw) {\n      return false;\n    }";
    assert.ok(text.includes(from), "stale-family abort anchor");
    return text.replace(
      from,
      "if (false && spatialFamily && !spatialDraw) {\n      return false;\n    }",
    );
  });
  await assert.rejects(assertAbort(mutant), assert.AssertionError);
});
async function assertCleanup(type) {
  const f = fixture(type);
  await f.context.getFeatureRendererAsync(
    type.FeatureRendererKey.PROCEDURAL_CLOUDS,
  );
  const outcome = prepare(type, f);
  type.cancelPreparedCloudFrame(outcome);
  const owner = type.bridgeState.instances.at(-1);
  assert.ok(owner, "central bridge hook must construct an optional owner");
  f.context.destroy();
  assert.equal(owner.detached, true);
  assert.equal(owner.destroyed, 1);
}
test("unreachable bridge cleanup fails actual context teardown predicate", async () => {
  await assertCleanup(engine);
  const mutant = await loadCentral((text, name) =>
    name === "WebGPUCloudDestroyLifecycle.ts"
      ? text.replace(
          "spatialRootBridge?.destroy();",
          "false && spatialRootBridge?.destroy();",
        )
      : text,
  );
  await assert.rejects(assertCleanup(mutant), assert.AssertionError);
});

test("candidate family refused before mask stays ordinary for both passes", () => {
  engine.bridgeState.current = true;
  const f = fixture(engine);
  engine.bridgeState.deny.add(f.encoder);
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  const owner = engine.bridgeState.instances.at(-1);
  assert.ok(owner, "central bridge hook must construct an optional owner");
  engine.bridgeState.deny.delete(f.encoder);
  assert.equal(late(engine, f, outcome), true);
  for (const pass of f.receipts.passes.filter((p) => p.calls)) {
    assert.ok(pipeline(pass) !== owner.family.maskPipeline);
    assert.ok(pipeline(pass) !== owner.family.mainPipeline);
  }
});
test("stale successor after mask aborts visible; unrelated encoder never satisfies witness", () => {
  const f = fixture(engine),
    outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  engine.completePreparedCloudMask(outcome);
  f.context.endFrame();
  const next = f.makeEncoder({ label: "refused-successor" });
  f.context._currentCommandEncoder = next;
  engine.bridgeState.deny.add(next);
  assert.equal(late(engine, f, outcome), false);
  assert.equal(
    f.receipts.passes.filter(
      (p) => p.descriptor?.label === "ProceduralClouds pass",
    ).length,
    0,
  );
  engine.bridgeState.deny.delete(next);
});
async function assertWitness(type) {
  const f = fixture(type),
    bytes = new Uint8Array(1440 * 721 * 4),
    current = { bytes, width: 1440, height: 721, contentVersion: 1 },
    provider = {
      version: 7,
      getPackedPublication: () => ({ version: 7, current, previous: null }),
    };
  f.config.weatherProvider = provider;
  const outcome = prepare(type, f);
  assert.equal(outcome.kind, "prepared");
  const frame = type.bridgeState.frames.at(-1);
  assert.equal(frame.sourceCurrent(), true);
  type.cancelPreparedCloudFrame(outcome);
  f.context.endFrame();
  assert.equal(frame.encoderCurrent(f.encoder), false);
  assert.equal(frame.sourceCurrent(), true);
  provider.version++;
  assert.equal(frame.sourceCurrent(), false);
}
test("source epoch witness cannot become unreachable or inherit a completed frame lease", async () => {
  await assertWitness(engine);
  for (const to of [
    "sourceCurrent: () => true ||",
    "sourceCurrent: () => lease.usable && !lease.terminal &&",
  ]) {
    const mutant = await loadCentral((text, name) => {
      if (name !== "WebGPUCloudRegionalAndWeatherTextures.ts") return text;
      assert.ok(text.includes("sourceCurrent: () =>"));
      return text.replace("sourceCurrent: () =>", to);
    });
    await assert.rejects(assertWitness(mutant), assert.AssertionError);
  }
});

async function assertRecipe(type) {
  const f = fixture(type);
  f.config.cloudDirectionalLighting = true;
  const outcome = prepare(type, f);
  assert.equal(outcome.kind, "prepared");
  const frame = type.bridgeState.frames.at(-1),
    cache = f.context._cloudCache,
    features = type.cloudMarchActiveFeatures(cache);
  assert.equal(
    frame.requestedDefinesHi,
    type.cloudMarchDefines(
      frame.data,
      features,
      cache.geographicWindRequested,
      0,
    ),
  );
  assert.equal(
    frame.requestedDefinesExt,
    type.cloudMarchFeatureDefinesExt(features),
  );
  assert.equal(frame.selectedDefinesHi, cache.selectedMarchDefinesHi);
  assert.equal(frame.selectedDefinesExt, cache.selectedMarchDefinesExt);
  assert.ok(frame.selectedPipeline === cache.selectedMarchPipeline);
  type.cancelPreparedCloudFrame(outcome);
}
test("central hook supplies actual requested recipe separately from selected provided pipeline and masks", async () => {
  await assertRecipe(engine);
  const mutant = await loadCentral((text, name) =>
    name === "WebGPUCloudRegionalAndWeatherTextures.ts"
      ? text.replace(
          "requestedDefinesHi: cloudMarchDefines(",
          "requestedDefinesHi: 12345 + cloudMarchDefines(",
        )
      : text,
  );
  await assert.rejects(assertRecipe(mutant), assert.AssertionError);
});

function nextFrame(f) {
  f.frameState.frameNumber++;
  f.context._currentCommandEncoder = f.makeEncoder({
    label: "next accepted frame",
  });
}
// The shadow pipeline compiles asynchronously: one frame requests it, the
// device settles the compile, and the following frames can draw shadows.
async function compileShadowPipeline(f) {
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  assert.equal(late(engine, f, outcome), true);
  engine.completePreparedCloudMask(outcome);
  f.context.endFrame();
  nextFrame(f);
  const settled = await settleRenderPipelines(f);
  assert.deepEqual(
    settled.map((request) => request.descriptor.label),
    ["CloudShadow pipeline"],
  );
}
function parked(type) {
  const f = fixture(type),
    outcome = prepare(type, f);
  assert.equal(outcome.kind, "prepared");
  assert.equal(late(type, f, outcome), true);
  type.completePreparedCloudMask(outcome);
  f.context.endFrame();
  const owner = type.bridgeState.instances.at(-1);
  nextFrame(f);
  return { f, owner };
}
async function assertAcceptedCancel(type, mode) {
  const { f, owner } = parked(type),
    before = owner.cancelled ?? 0,
    cache = f.context._cloudCache;
  if (mode === "off") f.config.cloudSpatialHlod = false;
  if (mode === "noise") {
    cache.noise = null;
    cache.noiseBaked = false;
  }
  if (mode === "pipeline") {
    cache.marchPipelines.clear();
    f.context.webgpuPipelineCache.getPipelineSync = () => null;
    f.context.webgpuPipelineCache.getPipeline = () => new Promise(() => {});
  }
  const outcome = prepare(type, f);
  if (mode === "off") assert.equal(outcome.kind, "prepared");
  else {
    assert.equal(outcome.kind, "negative");
    assert.equal(outcome.reason, "resource-not-ready");
  }
  assert.ok(
    (owner.cancelled ?? 0) > before,
    mode + " accepted lease cancels parked family",
  );
  if (mode === "off")
    assert.equal(owner.cancelled - before, 1, "ready OFF path cancels once");
  type.cancelPreparedCloudFrame(outcome);
}
async function assertBusyPreserves(type) {
  const f = fixture(type),
    original = prepare(type, f);
  assert.equal(original.kind, "prepared");
  const owner = type.bridgeState.instances.at(-1),
    before = owner.cancelled ?? 0;
  nextFrame(f);
  f.config.cloudSpatialHlod = false;
  const contender = prepare(type, f);
  assert.equal(contender.kind, "negative");
  assert.equal(contender.reason, "preparation-busy");
  assert.equal(
    owner.cancelled ?? 0,
    before,
    "busy lease cannot cancel predecessor",
  );
  type.cancelPreparedCloudFrame(original);
}
for (const mode of ["off", "noise", "pipeline"])
  test(
    "accepted " + mode + " path cancels prior parked optional family",
    async () => {
      await assertAcceptedCancel(engine, mode);
    },
  );
test("busy contender with OFF request leaves predecessor optional family untouched", async () => {
  await assertBusyPreserves(engine);
});
test("accepted cancellation and busy preservation production mutants fail actual lease behavior", async () => {
  for (const [mode, from, to] of [
    [
      "off",
      "if (!spatialRequested) {\n      cache.spatialRootBridge?.cancel();\n    }",
      "if (false && !spatialRequested) {\n      cache.spatialRootBridge?.cancel();\n    }",
    ],
    [
      "noise",
      "if (!noise) {\n      cache.spatialRootBridge?.cancel();",
      "if (!noise) {\n      false && cache.spatialRootBridge?.cancel();",
    ],
    [
      "pipeline",
      "if (!marchPipeline) {\n      cache.spatialRootBridge?.cancel();",
      "if (!marchPipeline) {\n      false && cache.spatialRootBridge?.cancel();",
    ],
    [
      "busy",
      "if (attempt.busy) {",
      "if (attempt.busy) {\n    context._cloudCache?.spatialRootBridge?.cancel();",
    ],
  ]) {
    // The OFF cancellation lives with the attempt's cache and spatial setup in
    // the lifecycle companion.
    const targetName =
      mode === "busy" || mode === "off"
        ? "WebGPUCloudDestroyLifecycle.ts"
        : "WebGPUProceduralCloudRenderer.ts";
    const mutant = await loadCentral((text, name) => {
      if (name !== targetName) return text;
      assert.ok(text.includes(from), "R1 mutation anchor " + mode);
      return text.replace(from, to);
    });
    await assert.rejects(
      mode === "busy"
        ? assertBusyPreserves(mutant)
        : assertAcceptedCancel(mutant, mode),
      assert.AssertionError,
    );
  }
});

async function assertLateSnapshot(type) {
  const f = fixture(type),
    outcome = prepare(type, f);
  assert.equal(outcome.kind, "prepared");
  const owner = type.bridgeState.instances.at(-1),
    mask = f.receipts.passes.find(
      (p) => p.descriptor?.label === "ProceduralClouds transmittance-mask pass",
    ),
    early = group(mask);
  assert.ok(early.color === f.color);
  assert.equal(
    type.executePreparedCloudFrame(
      f.context,
      f.frameState,
      f.snapshotView,
      f.depth,
      f.output,
      outcome,
    ),
    true,
  );
  const visible = f.receipts.passes.find(
    (p) => p.descriptor?.label === "ProceduralClouds pass",
  );
  assert.ok(pipeline(visible) === owner.family.mainPipeline);
  assert.ok(group(visible).owner === owner);
  assert.ok(
    group(visible).color === f.snapshotView,
    "visible owned group receives actual postprocess snapshot",
  );
  assert.ok(group(visible) !== early);
}
test("same optional family rebinds actual late postprocess snapshot instead of early mask color", async () => {
  await assertLateSnapshot(engine);
  // The late rebind lives in the bind-group companion's executeLate, whose
  // depth view stands in for the non-color binding.
  const mutant = await loadCentral((text, name) => {
    if (name !== "WebGPUCloudBindGroupFactory.ts") return text;
    const from = "spatialFamily?.forEncoder(encoder, colorTextureView)";
    assert.ok(text.includes(from));
    return text.replace(
      from,
      "spatialFamily?.forEncoder(encoder, depthTextureView)",
    );
  });
  await assert.rejects(assertLateSnapshot(mutant), assert.AssertionError);
});

async function assertCancelErrorSettlement(type, submitted, fault = "cancel") {
  const { f } = parked(type),
    cache = f.context._cloudCache,
    encoder = f.context._currentCommandEncoder,
    error = new Error("accepted OFF cancellation failure");
  f.config.cloudSpatialHlod = false;
  if (fault === "getter")
    Object.defineProperty(f.config, "cloudSpatialHlod", {
      configurable: true,
      get() {
        throw error;
      },
    });
  const attempt = type.beginCloudFrameAttempt(
    f.context,
    f.frameState,
    Object.freeze({ cancelFailure: true, view: f.view }),
  );
  let thrown;
  type.bridgeState.cancelError = error;
  try {
    type.prepareCloudFrameAndEncodeMask(
      f.context,
      f.frameState,
      attempt,
      f.color,
      f.depth,
      f.config,
      true,
    );
  } catch (value) {
    thrown = value;
  } finally {
    type.bridgeState.cancelError = null;
    if (fault === "getter")
      Object.defineProperty(f.config, "cloudSpatialHlod", {
        configurable: true,
        writable: true,
        value: false,
      });
  }
  assert.ok(thrown === error, "same cancellation error identity");
  const lease = cache.openPreparationLease;
  assert.ok(lease);
  assert.ok(attempt.originalError === error);
  assert.equal(attempt.finalized, true);
  assert.equal(lease.godRayFutureOpen, false);
  assert.equal(lease.lateVisibleFutureOpen, false);
  assert.equal(
    late(type, f, undefined),
    false,
    "throw produced no executable public outcome",
  );
  const rawUsableWhilePending = lease.usable;
  assert.equal(lease.terminal, false);
  assert.equal(lease.pendingEncoders.size, 1);
  assert.ok(lease.pendingEncoders.has(encoder));
  assert.equal(
    f.context._afterCommandEncoderSubmitCallbacks.has(encoder),
    true,
    "actual context retains exact pending callback",
  );
  const contender = prepare(type, f);
  assert.equal(contender.kind, "negative");
  assert.equal(contender.reason, "preparation-busy");
  if (submitted) f.context.endFrame();
  else {
    f.context._drainCommandEncoderSubmitCallbacks(encoder, false);
    f.context._currentCommandEncoder = null;
  }
  assert.equal(lease.pendingEncoders.size, 0);
  assert.equal(
    f.context._afterCommandEncoderSubmitCallbacks.has(encoder),
    false,
    "actual context callback removed after disposition",
  );
  assert.equal(lease.submittedEncoders.has(encoder), submitted);
  assert.equal(lease.abandonedEncoders.has(encoder), !submitted);
  assert.equal(lease.terminal, true);
  assert.equal(cache.openPreparationLease, null);
  nextFrame(f);
  f.config.cloudSpatialHlod = true;
  const recovered = prepare(type, f);
  assert.equal(
    recovered.kind,
    "prepared",
    "next frame can prepare after disposition",
  );
  type.cancelPreparedCloudFrame(recovered);
  f.context.endFrame();
  return {
    fault,
    submitted,
    rawUsableWhilePending,
    finalized: attempt.finalized,
    pendingAfterDisposition: lease.pendingEncoders.size,
    terminal: lease.terminal,
  };
}
test("accepted OFF cancellation or option getter error preserves identity and closes futures while exact encoder hold survives", async (t) => {
  for (const fault of ["cancel", "getter"])
    for (const submitted of [true, false])
      t.diagnostic(
        JSON.stringify(
          await assertCancelErrorSettlement(engine, submitted, fault),
        ),
      );
});

test("unreachable error record or cancellation settlement fails same public recovery predicate", async () => {
  for (const [from, to] of [
    [
      "attempt.originalError = error;",
      "false && (attempt.originalError = error);",
    ],
    [
      "cancelCloudPreparationLease(lease);",
      "false && cancelCloudPreparationLease(lease);",
    ],
  ]) {
    // The accepted option guard is initializeCloudAttemptCacheAndSpatial in
    // the lifecycle companion; the renderer keeps only its call.
    const mutant = await loadCentral((text, name) => {
      if (name !== "WebGPUCloudDestroyLifecycle.ts") return text;
      const start = text.indexOf("  const spatialOptions = config as");
      assert.ok(start >= 0, "accepted option guard anchor");
      const tail = text.slice(start);
      assert.ok(tail.includes(from), "guard settlement mutation anchor");
      return text.slice(0, start) + tail.replace(from, to);
    });
    await assert.rejects(
      assertCancelErrorSettlement(mutant, true),
      assert.AssertionError,
    );
  }
});

async function assertHalfFamily(type) {
  const f = fixture(type);
  f.config.cloudQuality = 64;
  f.config.cloudVolumetricQuality = "medium";
  const outcome = prepare(type, f);
  assert.equal(outcome.kind, "prepared");
  const cache = f.context._cloudCache,
    owner = type.bridgeState.instances.at(-1);
  assert.ok(owner, "medium half family admitted");
  assert.equal(
    cache.observability.halfResActive,
    1,
    "actual medium layout executes half path",
  );
  assert.equal(late(type, f, outcome), true);
  const half = f.receipts.passes.find(
    (pass) => pass.descriptor?.label === "ProceduralClouds half-res pass",
  );
  assert.ok(half, "actual half-res pass recorded");
  assert.ok(
    pipeline(half) === owner.family.mainPipeline,
    "half pass uses owned family pipeline",
  );
  assert.ok(
    group(half).owner === owner,
    "half pass uses same owned family group",
  );
}
test("medium preset actual half-resolution pass uses paired family and rejects one-pass fallback", async () => {
  await assertHalfFamily(engine);
  // The half pass prefers the owned family, then the fixed-quality and steady
  // pipelines, then the ordinary half pipeline; the mutant drops only the
  // family preference.
  const mutant = await loadCentral((text, name) => {
    if (name !== "WebGPUCloudCompositeAndMaskPass.ts") return text;
    const from =
      "(spatialDraw?.mainPipeline ??\n              columnPipeline ??";
    assert.ok(text.includes(from));
    return text.replace(from, "(columnPipeline ??");
  });
  await assert.rejects(assertHalfFamily(mutant), assert.AssertionError);
});

// Keep the camera and the simulation clock stationary while only the scheduling
// switch changes. A local draw invalidates the previously scheduled projection.
// The shadow pipeline is compiled before the first measured frame.
async function fixedSun(height) {
  const f = fixture(engine, false);
  const position = { x: 6378137 + height, y: 0, z: 0 };
  f.frameState.camera.positionWC = position;
  f.frameState.camera.positionCartographic.height = height;
  f.frameState.camera.directionWC = { x: -1, y: 0, z: 0 };
  Object.assign(f.context.uniformState, {
    cameraPosition: position,
    cameraPositionWC: position,
    sunDirectionWC: { x: 0.8, y: 0.6, z: 0 },
  });
  f.config.cloudCastShadows = true;
  await compileShadowPipeline(f);
  return f;
}

function shadowFrame(f, scheduled) {
  f.config.cloudShadowScheduling = scheduled;
  const before = f.receipts.passes.length;
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  assert.equal(late(engine, f, outcome), true);
  const cache = f.context._cloudCache;
  assert.equal(cache.shadowActive, true);
  const maps = f.receipts.passes
    .slice(before)
    .filter((pass) => pass.descriptor?.label === "CloudShadow map pass");
  for (const pass of maps) {
    assert.equal(pass.descriptor.colorAttachments[0].view, cache.shadowView);
  }
  assert.equal(cache.shadowPublicationFrame, f.frameState.frameNumber);
  const result = {
    count: maps.length,
    width: cache.shadowTexture.descriptor.size.width,
    size: cache.shadowSize,
    texture: cache.shadowTexture,
    view: cache.shadowView,
    key: cache.shadowLastRenderKey,
    absorption: cache.shadowAbsorption,
  };
  engine.completePreparedCloudMask(outcome);
  f.context.endFrame();
  nextFrame(f);
  return result;
}

test("scheduled shadows can republish a resident map after receiver retirement", async () => {
  for (const height of [1000, 350000]) {
    const f = await fixedSun(height);
    const first = shadowFrame(f, true);
    const cache = f.context._cloudCache;
    cache.shadowActive = false;
    cache.shadowCascadeActive = false;
    const reused = shadowFrame(f, true);
    assert.equal(reused.texture, first.texture);
    assert.equal(reused.view, first.view);
    assert.equal(reused.count, 0);
    assert.equal(reused.key, first.key);
  }
});

test("disabling scheduling restores the ordinary map and forces a refresh on re-entry", async () => {
  for (const height of [350000, 1000]) {
    const control = shadowFrame(await fixedSun(height), false);
    assert.equal(control.width, 512);
    assert.equal(control.count, 1);
    const f = await fixedSun(height);
    const first = shadowFrame(f, true);
    assert.equal(first.count, 1);
    assert.equal(first.width, height > 250000 ? 1024 : 512);
    assert.ok(first.key);
    assert.equal(shadowFrame(f, true).count, 0);
    const off = shadowFrame(f, false);
    assert.equal(off.width, control.width);
    assert.equal(off.size, control.size);
    assert.equal(off.absorption, control.absorption);
    assert.equal(off.count, control.count);
    assert.equal(off.key, undefined);
    assert.equal(off.texture, f.context._cloudCache.localShadowTexture);
    assert.equal(off.view, f.context._cloudCache.localShadowView);
    const again = shadowFrame(f, true);
    assert.equal(again.count, 1);
    assert.equal(again.texture, first.texture);
    assert.equal(again.view, first.view);
    assert.equal(shadowFrame(f, true).count, 0);
  }
});

test("shadow teardown releases both maps exactly once from either target", async () => {
  for (const finishLocal of [false, true]) {
    const f = await fixedSun(350000);
    shadowFrame(f, true);
    const c = f.context._cloudCache;
    const calls = [];
    for (const texture of [c.localShadowTexture, c.planetaryShadowTexture]) {
      assert.ok(texture);
      const destroy = texture.destroy.bind(texture);
      texture.destroy = () => {
        calls.push(texture);
        destroy();
      };
    }
    if (finishLocal) shadowFrame(f, false);
    const local = c.localShadowTexture;
    const planet = c.planetaryShadowTexture;
    engine.destroyProceduralCloudResources(f.context);
    assert.equal(calls.filter((x) => x === local).length, 1);
    assert.equal(calls.filter((x) => x === planet).length, 1);
    for (const k of ["shadow", "localShadow", "planetaryShadow"]) {
      assert.equal(c[k + "Texture"], null);
      assert.equal(c[k + "View"], null);
    }
  }
});

test("an ordinary draw forces a full cascade clear on scheduled re-entry", async () => {
  const f = await fixedSun(1000);
  f.config.cloudShadowCascades = true;
  function atlas(scheduled) {
    const start = f.receipts.passes.length;
    shadowFrame(f, scheduled);
    const cache = f.context._cloudCache;
    assert.equal(cache.shadowCascadeInitialized, scheduled);
    return f.receipts.passes
      .slice(start)
      .filter(
        (pass) => pass.descriptor?.label === "CloudShadow cascade atlas pass",
      )
      .map((pass) => {
        const target = pass.descriptor.colorAttachments[0];
        assert.equal(target.view, cache.shadowCascadeView);
        assert.deepEqual(
          pass.calls.filter((x) => x.op === "viewport").map((x) => x.bounds),
          [0, 1, 2].map((i) => [0, 512 * i, 512, 512, 0, 1]),
        );
        return target.loadOp;
      });
  }
  assert.deepEqual(atlas(true), ["clear"]);
  assert.deepEqual(atlas(true), []);
  assert.deepEqual(atlas(false), ["clear"]);
  assert.deepEqual(atlas(true), ["clear"]);
  assert.deepEqual(atlas(true), []);
});

test("the selected storm interval survives a scheduling round trip", async () => {
  const f = await fixedSun(1000);
  f.config.cloudLayerBottom = 1500;
  f.config.cloudLayerTop = 4000;
  f.config.cloudToroidalClipmap = true;
  const cache = f.context._cloudCache;
  const data = new Float32Array(64);
  data[56] = 12500;
  cache.toroidalClipmap = Object.create(
    engine.WebGPUCloudToroidalClipmap.prototype,
    {
      stormData: { value: new Float32Array(4) },
      uniformData: { value: data },
      isReady: { value: true },
      bindGroupLayout: { value: {} },
      bindGroup: { value: {} },
      columnHardShadowKey: { value: "column" },
      columnShadowKey: { value: "stationary" },
      stormShadowKey: { value: "0:0" },
      setActiveStormCount: { value() {} },
      update: { value() {} },
    },
  );
  const bit = engine.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP;
  // The clipmap march binds group 1, so its shadow pipeline compiles anew.
  await compileShadowPipeline(f);
  for (const scheduled of [true, false, true]) {
    const before = f.receipts.passes.length;
    assert.equal(shadowFrame(f, scheduled).count, 1);
    assert.ok(cache.selectedMarchDefinesExt2 & bit);
    const pass = f.receipts.passes
      .slice(before)
      .find((p) => p.descriptor?.label === "CloudShadow map pass");
    assert.ok(
      pass.calls.some(
        (x) =>
          x.op === "bind" &&
          x.index === 1 &&
          x.bindGroup === cache.toroidalClipmap.bindGroup,
      ),
    );
    assert.equal(cache.shadowBottomMeters, 1500);
    assert.equal(cache.shadowTopMeters, 12500);
    assert.ok(cache.shadowBottomMeters < 5000 && 5000 < cache.shadowTopMeters);
  }
  f.config.cloudToroidalClipmap = false;
  await compileShadowPipeline(f);
  shadowFrame(f, false);
  assert.equal(cache.selectedMarchDefinesExt2 & bit, 0);
  assert.equal(cache.shadowTopMeters, 4000);
});

test("a view released before encoder abandonment cannot lend unsubmitted shadows to its successor", async () => {
  const f = await fixedSun(1000);
  f.config.cloudShadowScheduling = true;
  f.config.cloudShadowCascades = true;
  const outcome = prepare(engine, f);
  assert.equal(outcome.kind, "prepared");
  assert.equal(late(engine, f, outcome), true);
  const cache = f.context._cloudCache;
  const encoder = f.context._currentCommandEncoder;
  assert.ok(cache.shadowLastRenderKey);
  assert.equal(cache.shadowCascadeInitialized, true);
  assert.equal(cache.shadowPendingWrite.encoder, encoder);
  assert.equal(cache.shadowPublicationView, f.view);
  engine.completePreparedCloudMask(outcome);
  engine.releaseCloudViewResources(f.context, f.view);
  assert.equal(cache.shadowPublicationView, null);
  f.context._drainCommandEncoderSubmitCallbacks(encoder, false);
  f.context._currentCommandEncoder = null;
  assert.equal(cache.openPreparationLease, null);
  nextFrame(f);
  f.view = { effectiveContext: f.context };
  const before = f.receipts.passes.length;
  assert.equal(
    shadowFrame(f, true).count,
    1,
    "replacement must draw a fresh map",
  );
  const atlas = f.receipts.passes
    .slice(before)
    .find((p) => p.descriptor?.label === "CloudShadow cascade atlas pass");
  assert.ok(atlas);
  assert.equal(atlas.descriptor.colorAttachments[0].loadOp, "clear");
  assert.equal(atlas.calls.filter((x) => x.op === "viewport").length, 3);
  assert.equal(shadowFrame(f, true).count, 0);
});
