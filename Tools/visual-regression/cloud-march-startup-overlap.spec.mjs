// @purpose Pins overlapping cloud march preparation to the requested real first-frame recipe while noise remains pending.
// @status ACTIVE

import "./cloud-march-steady-admission.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  descriptorSnapshot,
  flushPromises,
  loadStartupEngine,
  makeStartupFixture,
  observeEarlyRequest,
} from "./cloud-march-startup-test-support.mjs";

Error.stackTraceLimit = 0;

test("the actual renderer requests its main march before noise resolves without packing or selecting", async () => {
  const engine = await loadStartupEngine();
  const fixture = await observeEarlyRequest(engine);
  await fixture.settleMarch();
  assert.equal(
    fixture.cache.selectedMarchPipeline,
    null,
    "compile completion cannot select an undrawable frame",
  );
  assert.equal(fixture.cache.noiseBaked, false);
  assert.equal(fixture.run(), false);
  assert.equal(fixture.cache.executeSerial, 0);
  engine.destroyProceduralCloudResources(fixture.context);
  await fixture.settleNoise();
});

test("mutant: an unreachable early preparation branch is detected on the production renderer path", async () => {
  const engine = await loadStartupEngine({ inertEarlyRequest: true });
  await assert.rejects(
    observeEarlyRequest(engine),
    /one real march request must start before noise resolves/,
  );
});

test("ready noise reuses the same exact pipeline recipe and only then draws", async () => {
  const engine = await loadStartupEngine();
  const fixture = await observeEarlyRequest(engine, { cloudQuality: 128 });
  const early = descriptorSnapshot(fixture.marchRequests[0].descriptor);
  await fixture.settleMarch();
  await fixture.settleNoise();
  assert.equal(fixture.run(), true);
  assert.equal(fixture.cache.noiseBaked, true);
  assert.equal(fixture.cache.executeSerial, 1);
  assert.equal(fixture.marchRequests.length, 1);
  assert.equal(fixture.cache.selectedMarchDefinesHi, early.definesHi);
  assert.equal(
    fixture.cache.selectedMarchPipeline,
    fixture.marchRequests[0].pipeline,
  );
  assert.equal(fixture.frameState.commandsDeferred, 0);
  engine.destroyProceduralCloudResources(fixture.context);
});

test("the initial neutral recipe agrees with the ordinary packed request across tiers, raw quality and height", async () => {
  const engine = await loadStartupEngine();
  const configs = [
    {},
    { cloudQuality: 32 },
    { cloudQuality: 64 },
    { cloudQuality: 96 },
    { cloudQuality: 128 },
    { cloudVolumetricQuality: "low", cloudQuality: 64 },
    { cloudVolumetricQuality: "medium", cloudQuality: 64 },
    { cloudVolumetricQuality: "high", cloudQuality: 64 },
    { cloudVolumetricQuality: "cinematic", cloudQuality: 64 },
    ...[0, 1500, 2500, 10000, 1000000].map((height) => ({
      cloudVolumetricQuality: "auto",
      cloudQuality: 64,
      testHeight: height,
    })),
  ];
  for (const entry of configs) {
    const { testHeight, ...config } = entry;
    const fixture = makeStartupFixture(engine, config);
    if (testHeight !== undefined)
      fixture.frameState.camera.positionCartographic.height = testHeight;
    assert.equal(fixture.run(), false);
    await flushPromises();
    assert.equal(fixture.marchRequests.length, 1, JSON.stringify(config));
    const early = descriptorSnapshot(fixture.marchRequests[0].descriptor);
    await fixture.settleMarch();
    await fixture.settleNoise();
    for (
      let frame = 0;
      frame < 3 && fixture.cache.executeSerial === 0;
      frame++
    ) {
      fixture.run();
      await fixture.settleMarch();
    }
    assert.equal(
      fixture.cache.executeSerial > 0,
      true,
      "ordinary renderer must eventually draw the requested tier",
    );
    assert.equal(
      fixture.cache.selectedMarchDefinesHi,
      early.definesHi,
      JSON.stringify(entry),
    );
    assert.equal(
      fixture.cache.selectedMarchPipeline,
      fixture.marchRequests[0].pipeline,
    );
    assert.equal(
      fixture.marchRequests.length,
      1,
      "matching ordinary recipe must reuse early compilation",
    );
    engine.destroyProceduralCloudResources(fixture.context);
  }
});

test("a changed pending config does not select its obsolete prepared recipe", async () => {
  const engine = await loadStartupEngine();
  const fixture = await observeEarlyRequest(engine, { cloudQuality: 128 });
  const original = fixture.marchRequests[0];
  fixture.config.cloudVolumetricQuality = "high";
  fixture.config.cloudQuality = 64;
  assert.equal(fixture.run(), false);
  await flushPromises();
  assert.equal(fixture.marchRequests.length, 2);
  await fixture.settleMarch();
  assert.equal(fixture.cache.selectedMarchPipeline, null);
  await fixture.settleNoise();
  for (let frame = 0; frame < 3 && fixture.cache.executeSerial === 0; frame++) {
    fixture.run();
    await fixture.settleMarch();
  }
  assert.ok(fixture.cache.executeSerial > 0);
  assert.notEqual(fixture.cache.selectedMarchPipeline, original.pipeline);
  assert.equal(
    fixture.cache.selectedMarchPipeline,
    fixture.marchRequests[1].pipeline,
  );
  engine.destroyProceduralCloudResources(fixture.context);
});

test("an old device or replaced cache cannot publish a pending march pipeline", async () => {
  const engine = await loadStartupEngine();
  for (const replacement of ["device", "cache"]) {
    const fixture = await observeEarlyRequest(engine);
    const oldCache = fixture.cache;
    if (replacement === "device")
      fixture.context._device = { ...fixture.device };
    else fixture.context._cloudCache = {};
    await fixture.settleMarch();
    assert.ok(
      [...oldCache.marchPipelines.values()].every(
        (pipeline) => pipeline === null,
      ),
    );
    assert.equal(oldCache.selectedMarchPipeline, null);
    fixture.context._device = fixture.device;
    fixture.context._cloudCache = oldCache;
    engine.destroyProceduralCloudResources(fixture.context);
    await fixture.settleNoise();
  }
});

test("normal half-resolution preparation admits orbit and excludes flight at the same explicit low quality", async () => {
  const engine = await loadStartupEngine({ captureSteady: true });
  const fixture = makeStartupFixture(engine, {
    cloudVolumetricQuality: "low",
    cloudQuality: 64,
  });
  fixture.frameState.camera.positionCartographic.height = 200000;
  fixture.run();
  await fixture.settleMarch();
  await fixture.settleNoise();
  fixture.run();
  await fixture.settleMarch();
  fixture.run();
  fixture.frameState.camera.positionCartographic.height = 1000;
  fixture.run();
  fixture.frameState.camera.positionCartographic.height = 200000;
  fixture.run();
  assert.deepEqual(engine.steadyEligibility.slice(-3), [true, false, true]);
  engine.destroyProceduralCloudResources(fixture.context);
});

test("unsupported material and startup modes do not speculate or select a march while noise is pending", async () => {
  const engine = await loadStartupEngine();
  const unsupported = [
    { cloudGeographicWind: true },
    { cloudDirectionalLighting: true },
    { cloudDeepShadowCache: true },
    { cloudWeatherInterpolation: true },
    { cloudVerticalWeather: true },
    { cloudIndependentWeatherLayers: true },
    { cloudType: 1 },
    { cloudCurlAmplitude: 0.1 },
    { cloudMammatusStrength: 0.2 },
    { cloudSpecies: "lenticularis" },
    { cloudSpeciesMode: 1 },
    { cloudFeature: "incus" },
    { cloudFeatureMode: 1 },
    { cloudSpecial: "tuba" },
    { cloudSpecialShadeMode: 1 },
  ];
  for (const config of unsupported) {
    const fixture = makeStartupFixture(engine, config);
    assert.equal(fixture.run(), false);
    await flushPromises();
    assert.equal(fixture.marchRequests.length, 0, JSON.stringify(config));
    assert.equal(fixture.cache.selectedMarchPipeline, null);
    assert.equal(fixture.cache.executeSerial, 0);
    engine.destroyProceduralCloudResources(fixture.context);
    await fixture.settleNoise();
  }
});

test("normal half-resolution preparation admits orbit and excludes flight at the same explicit low quality", async () => {
  const engine = await loadStartupEngine({ captureSteady: true });
  const fixture = makeStartupFixture(engine, {
    cloudVolumetricQuality: "low",
    cloudQuality: 64,
  });
  fixture.frameState.camera.positionCartographic.height = 200000;
  fixture.run();
  await fixture.settleMarch();
  await fixture.settleNoise();
  fixture.run();
  await fixture.settleMarch();
  fixture.run();
  fixture.frameState.camera.positionCartographic.height = 1000;
  fixture.run();
  fixture.frameState.camera.positionCartographic.height = 200000;
  fixture.run();
  assert.deepEqual(engine.steadyEligibility.slice(-3), [true, false, true]);
  engine.destroyProceduralCloudResources(fixture.context);
});

test("later frames and a realization override do not start an initial speculative recipe", async () => {
  const engine = await loadStartupEngine();
  for (const condition of ["later-frame", "override"]) {
    const fixture = makeStartupFixture(engine);
    if (condition === "later-frame") fixture.cache.executeSerial = 1;
    else fixture.cache.realizationOverride = { primarySteps: 32 };
    assert.equal(fixture.run(), false);
    await flushPromises();
    assert.equal(fixture.marchRequests.length, 0, condition);
    assert.equal(fixture.cache.selectedMarchPipeline, null);
    engine.destroyProceduralCloudResources(fixture.context);
    await fixture.settleNoise();
  }
});

test("normal half-resolution preparation admits orbit and excludes flight at the same explicit low quality", async () => {
  const engine = await loadStartupEngine({ captureSteady: true });
  const fixture = makeStartupFixture(engine, {
    cloudVolumetricQuality: "low",
    cloudQuality: 64,
  });
  fixture.frameState.camera.positionCartographic.height = 200000;
  fixture.run();
  await fixture.settleMarch();
  await fixture.settleNoise();
  fixture.run();
  await fixture.settleMarch();
  fixture.run();
  fixture.frameState.camera.positionCartographic.height = 1000;
  fixture.run();
  fixture.frameState.camera.positionCartographic.height = 200000;
  fixture.run();
  assert.deepEqual(engine.steadyEligibility.slice(-3), [true, false, true]);
  engine.destroyProceduralCloudResources(fixture.context);
});
