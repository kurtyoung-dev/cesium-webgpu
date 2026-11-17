// @purpose Executes progressive cloud startup through the production renderer, from deferred noise and preview through the requested final-quality pipeline.
// @status ACTIVE

import assert from "node:assert/strict";
import test from "node:test";
import {
  flushPromises,
  makeStartupFixture,
} from "./cloud-march-startup-test-support.mjs";
import { loadProgressiveEngine } from "./cloud-progressive-startup-test-support.mjs";

Error.stackTraceLimit = 0;

async function observeProgressivePending(engine, config = {}) {
  const fixture = makeStartupFixture(engine, {
    cloudProgressiveStartup: true,
    ...config,
  });
  const before = [...fixture.cache.uniformData];
  assert.equal(fixture.run(), false);
  await flushPromises();
  assert.ok(fixture.noiseRequests.length >= 3);
  assert.ok(fixture.noiseRequests.every((request) => !request.settled));
  assert.equal(
    fixture.marchRequests.length,
    1,
    "the preview must be requested while cloud noise is still pending",
  );
  const preview = fixture.marchRequests[0];
  assert.notEqual(
    preview.descriptor.definesHi & engine.ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
    0,
    "the early recipe must be the preview variant",
  );
  assert.equal(fixture.cache.startupPreviewDrawn, false);
  assert.equal(fixture.cache.selectedMarchPipeline, null);
  assert.equal(fixture.cache.noiseBaked, false);
  assert.equal(fixture.cache.executeSerial, 0);
  assert.deepEqual([...fixture.cache.uniformData], before);
  assert.equal(fixture.receipts.passes.length, 0);
  assert.equal(fixture.frameState.commandsDeferred, 1);
  assert.equal(fixture.frameState.afterRender.length, 1);
  assert.equal(fixture.run(), false);
  await flushPromises();
  assert.equal(
    fixture.marchRequests.length,
    1,
    "pending preview requests must deduplicate",
  );
  return fixture;
}

test("explicit progressive startup requests only the exact preview while noise is pending", async () => {
  const engine = await loadProgressiveEngine();
  const fixture = await observeProgressivePending(engine);
  await fixture.settleMarch();
  assert.equal(fixture.cache.selectedMarchPipeline, null);
  assert.equal(fixture.cache.startupPreviewDrawn, false);
  assert.equal(
    fixture.run(),
    false,
    "a ready preview cannot draw before real noise",
  );
  assert.equal(fixture.cache.executeSerial, 0);
  assert.equal(
    fixture.marchRequests.length,
    1,
    "compilation alone cannot start the final-quality shader",
  );
  engine.destroyProceduralCloudResources(fixture.context);
  await fixture.settleNoise();
});

test("the first encoded preview precedes final compilation, remains visible while it is pending, and upgrades when ready", async () => {
  const engine = await loadProgressiveEngine();
  const fixture = await observeProgressivePending(engine, {
    cloudQuality: 128,
  });
  const preview = fixture.marchRequests[0];
  await fixture.settleMarch();
  await fixture.settleNoise();
  assert.equal(fixture.run(), true);
  assert.equal(fixture.cache.executeSerial, 1);
  assert.equal(fixture.cache.startupPreviewDrawn, true);
  assert.equal(fixture.cache.usingStartupPreview, true);
  assert.equal(fixture.cache.selectedMarchPipeline, preview.pipeline);
  assert.equal(
    fixture.marchRequests.length,
    1,
    "final compilation starts only after an actual preview draw",
  );
  const quality = [
    fixture.cache.uniformData[44],
    fixture.cache.uniformData[45],
  ];
  assert.equal(
    fixture.run(),
    true,
    "the ready preview remains drawable while final quality compiles",
  );
  assert.equal(fixture.marchRequests.length, 2);
  const final = fixture.marchRequests[1];
  assert.equal(
    final.descriptor.definesHi & engine.ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
    0,
  );
  assert.equal(fixture.cache.selectedMarchPipeline, preview.pipeline);
  assert.equal(fixture.cache.usingStartupPreview, true);
  assert.equal(fixture.run(), true);
  assert.equal(
    fixture.marchRequests.length,
    2,
    "the final request must deduplicate while preview draws continue",
  );
  await fixture.settleMarch();
  assert.equal(
    fixture.cache.selectedMarchPipeline,
    preview.pipeline,
    "async completion cannot replace the selected frame",
  );
  assert.equal(fixture.run(), true);
  assert.equal(fixture.cache.selectedMarchPipeline, final.pipeline);
  assert.equal(fixture.cache.usingStartupPreview, false);
  assert.deepEqual(
    [fixture.cache.uniformData[44], fixture.cache.uniformData[45]],
    quality,
    "the requested primary/light counts survive the preview-to-final transition",
  );
  assert.equal(fixture.frameState.commandsDeferred, 0);
  engine.destroyProceduralCloudResources(fixture.context);
});

test("progressive preview target and defines agree with the first real draw across baked tiers and raw quality", async () => {
  const engine = await loadProgressiveEngine();
  for (const config of [
    { cloudQuality: 32 },
    { cloudQuality: 64 },
    { cloudQuality: 128 },
    { cloudVolumetricQuality: "low", cloudQuality: 64 },
    { cloudVolumetricQuality: "medium", cloudQuality: 64 },
    { cloudVolumetricQuality: "high", cloudQuality: 64 },
  ]) {
    const fixture = await observeProgressivePending(engine, config);
    const early = fixture.marchRequests[0];
    await fixture.settleMarch();
    await fixture.settleNoise();
    assert.equal(fixture.run(), true, JSON.stringify(config));
    assert.equal(fixture.cache.selectedMarchPipeline, early.pipeline);
    assert.equal(
      fixture.cache.selectedMarchDefinesHi,
      early.descriptor.definesHi,
    );
    assert.equal(fixture.cache.usingStartupPreview, true);
    assert.equal(
      fixture.marchRequests.length,
      1,
      "the first draw must reuse the exact early preview recipe",
    );
    engine.destroyProceduralCloudResources(fixture.context);
  }
});

test("omitted and false progressive settings still prepare the final variant without a preview", async () => {
  const engine = await loadProgressiveEngine();
  for (const setting of [undefined, false]) {
    const fixture = makeStartupFixture(engine);
    if (setting === undefined) delete fixture.config.cloudProgressiveStartup;
    else fixture.config.cloudProgressiveStartup = setting;
    assert.equal(fixture.run(), false);
    await flushPromises();
    assert.equal(fixture.marchRequests.length, 1);
    assert.equal(
      fixture.marchRequests[0].descriptor.definesHi &
        engine.ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
      0,
    );
    assert.equal(fixture.cache.startupPreviewDrawn, false);
    engine.destroyProceduralCloudResources(fixture.context);
    await fixture.settleNoise();
  }
});

test("mutant: restoring the old progressive forecast skip is detected on the real renderer path", async () => {
  const engine = await loadProgressiveEngine({ restoreForecastSkip: true });
  await assert.rejects(
    observeProgressivePending(engine),
    /the preview must be requested while cloud noise is still pending/,
  );
});
