import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadContextFeatureCleanup,
  makeCleanupFixture,
} from "./cloud-context-feature-cleanup.support.mjs";

Error.stackTraceLimit = 0;
const engine = await loadContextFeatureCleanup();
async function typedFixture(type = engine) {
  const fixture = makeCleanupFixture(type),
    context = fixture.context;
  const descriptor = await context.getFeatureRendererAsync(
    type.FeatureRendererKey.PROCEDURAL_CLOUDS,
  );
  const cache = type.ensureCloudCache(context);
  const owner = (cache.typedWeather = new type.CloudTypedWeather(
    fixture.device,
    context,
  ));
  return { fixture, context, descriptor, cache, owner };
}
async function assertContextQuiescence(type) {
  const { fixture, context, cache, owner, descriptor } =
    await typedFixture(type);
  const neutral = owner.buffer;
  assert.equal(owner.neutral.allocatedBytes, 160);
  context.destroy();
  assert.equal(fixture.cleanupErrors.length, 0);
  assert.equal(
    owner.neutral.allocatedBytes,
    0,
    "context-owned neutral storage is acknowledged",
  );
  assert.equal(typeof descriptor.destroyContext, "function");
  assert.equal(owner.materials.allocatedBytes, 0);
  assert.equal(owner.buffer, null);
  assert.equal(neutral.destroyed, true);
  assert.equal(context._pendingTextureDestroys.length, 0);
  assert.equal(cache.openPreparationLease, null);
  context.destroy();
}
test("actual registered context cleanup releases typed neutral storage before native device teardown", async () => {
  await assertContextQuiescence(engine);
});
test("legacy owner destroy is never substituted and detached context hooks tolerate reentry and failure", () => {
  const context = new engine.GraphicsContext(),
    events = [],
    errors = [];
  context.log = (level, message) => errors.push({ level, message });
  context.isDestroyed = () => false;
  const key = engine.FeatureRendererKey.PROCEDURAL_CLOUDS;
  const first = {
    destroy() {
      assert.fail("scene-owner destroy must stay untouched");
    },
    destroyContext() {
      events.push("first");
      assert.equal(context.registeredFeatureCount, 0);
      context._destroyFeatureRenderers();
      context.registerFeatureRenderer(key, {
        destroyContext() {
          assert.fail("resurrection");
        },
      });
      throw new Error("hook failed");
    },
  };
  context.registerFeatureRenderer(0, first);
  context.registerFeatureRenderer(1, first);
  context.registerFeatureRenderer(2, {
    destroyContext() {
      events.push("second");
    },
  });
  context._destroyFeatureRenderers();
  context._destroyFeatureRenderers();
  assert.deepEqual(events, ["first", "second"]);
  assert.equal(errors.length, 1);
  assert.equal(context.registeredFeatureCount, 0);
  assert.equal(context.getFeatureRendererReadiness(key).kind, "unsupported");
});
test("pending lazy renderer cannot publish or restart after registry teardown", async () => {
  const context = new engine.GraphicsContext();
  context.isDestroyed = () => false;
  context.log = () => {};
  let resolve,
    calls = 0;
  const completion = new Promise((done) => (resolve = done));
  context.registerFeatureRendererLoader(7, () => {
    calls++;
    return completion;
  });
  context.getFeatureRendererReadiness(7);
  await Promise.resolve();
  context._destroyFeatureRenderers();
  resolve({
    destroy() {
      assert.fail("no scene owner");
    },
  });
  await completion;
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(context.getFeatureRendererReadiness(7).kind, "unsupported");
  context.registerFeatureRendererLoader(7, async () => {
    calls++;
    return {};
  });
  await Promise.resolve();
  assert.equal(calls, 1);
});
test("two context-owned registrations sharing an actual pooled device clean only their own typed resources", async () => {
  const first = await typedFixture(),
    second = await typedFixture();
  const device = first.fixture.device;
  // Both context owners use the same native handle, as the pool does in multi-view.
  second.context._device = device;
  second.cache.device = device;
  second.owner.destroy();
  second.cache.typedWeather = second.owner = new engine.CloudTypedWeather(
    device,
    second.context,
  );
  first.context._deviceFromPool = second.context._deviceFromPool = true;
  const pool = engine.WebGPUDevicePool.instance;
  pool._primaryDevice = {
    device,
    refCount: 2,
    isLost: false,
    isIntentionallyDestroyed: false,
  };
  first.context.destroy();
  assert.equal(first.owner.neutral.allocatedBytes, 0);
  assert.equal(second.owner.neutral.allocatedBytes, 160);
  assert.equal(second.owner.buffer.destroyed, false);
  assert.equal(first.fixture.deviceDestroyed ?? 0, 0);
  second.context.destroy();
  assert.equal(second.owner.neutral.allocatedBytes, 0);
  assert.equal(first.fixture.deviceDestroyed, 1);
});
test("context-only cleanup closes submitted late futures without relaxing ordinary scene cleanup", async () => {
  for (const submitted of [false, true]) {
    const { fixture, context, cache } = await typedFixture();
    engine.setCloudTransmittanceCapture(context, true);
    cache.noiseBaked = true;
    cache.noise = {
      shapeSampleView: {},
      detailSampleView: {},
      sampler3d: {},
      shapePWSampleView: null,
    };
    const attempt = engine.beginCloudFrameAttempt(
      context,
      fixture.frameState,
      Object.freeze({}),
    );
    const outcome = engine.prepareCloudFrameAndEncodeMask(
      context,
      fixture.frameState,
      attempt,
      fixture.color,
      fixture.depth,
      fixture.config,
      true,
    );
    assert.equal(outcome.kind, "prepared");
    if (submitted) {
      engine.completePreparedCloudMask(outcome);
      context.endFrame();
    }
    assert.ok(cache.openPreparationLease);
    assert.throws(
      () => engine.destroyProceduralCloudResources(context),
      /open frame attempt/,
    );
    if (!submitted)
      assert.throws(
        () => engine.destroyCloudContextResources(context),
        /unsettled encoder/,
      );
    context.destroy();
    assert.equal(cache.openPreparationLease, null);
    assert.equal(context._pendingTextureDestroys.length, 0);
    assert.equal(fixture.cleanupErrors.length, 0);
  }
});
test("unreachable registered cloud context hook and generic hook invocation are detected", async () => {
  for (const overrides of [
    {
      "WebGPUFeatureRenderers.ts": (source) =>
        source.replace(
          "destroyContext: () => mod.destroyCloudContextResources(context),",
          "destroyContext: () => { if (false) { mod.destroyCloudContextResources(context); } },",
        ),
    },
    {
      "FeatureRendererContextCleanup.ts": (source) =>
        source.replace(
          "renderer.destroyContext?.();",
          "if (false) { renderer.destroyContext?.(); }",
        ),
    },
    {
      "FeatureRendererContextCleanup.ts": (source) =>
        source.replace("renderer.destroyContext?.();", "renderer.destroy?.();"),
    },
  ]) {
    const mutant = await loadContextFeatureCleanup(overrides);
    await assert.rejects(
      () => assertContextQuiescence(mutant),
      assert.AssertionError,
    );
  }
});

test("a failing context hook is visible and does not interrupt cloud ACK or later device release", async () => {
  const { fixture, context, owner } = await typedFixture();
  context.registerFeatureRenderer(0, {
    destroyContext() {
      throw new Error("broken context owner");
    },
  });
  context.destroy();
  assert.equal(fixture.cleanupErrors.length, 1);
  assert.match(fixture.cleanupErrors[0].message, /broken context owner/);
  assert.equal(owner.neutral.allocatedBytes, 0);
  assert.equal(fixture.deviceDestroyed, 1);
});
