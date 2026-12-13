// @purpose Executes the actual split renderer's intent packing, preview selection and pending-provider invalidation.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { root, E, P } from "./support.mjs";
const { loadRenderer, once } = await import(
  pathToFileURL(
    path.join(
      root,
      "Tools/visual-regression/cloud-formed-current/root-tests/renderer-transport-support.mjs",
    ),
  ).href
);
async function predicate(mutate) {
  const { api, make, settle } = await loadRenderer(mutate);
  const f = make({
    cloudWeatherMap: false,
    cloudProgressiveStartup: true,
    cloudVolumetricQuality: "high",
    cloudQuality: 64,
    cloudHighPrecision: true,
  });
  try {
    f.run();
    await f.settleNoise();
    f.run();
    await f.settleMarch();
    f.run();
    await settle();
    assert.equal(
      f.cache.realizedPreviewSourceOff,
      true,
      "actual pack computes explicit source OFF",
    );
    assert.equal(
      f.cache.uniformData[64],
      0,
      "ordinary material branch really has weather disabled",
    );
    assert.equal(f.cache.uniformData[44], 96);
    assert.equal(f.cache.uniformData[45], 8);
    assert.equal(
      f.cache.uniformData[74] &
        (P.CLOUD_QF_NOISE_BAKED |
          P.CLOUD_QF_HIGH_PRECISION |
          P.CLOUD_QF_PLANET_DENSITY),
      P.CLOUD_QF_NOISE_BAKED |
        P.CLOUD_QF_HIGH_PRECISION |
        P.CLOUD_QF_PLANET_DENSITY,
    );
    const familyObserved = [...f.cache.marchPipelines.keys()].some((k) =>
      k.endsWith(
        ":ext=" + (E.CLOUD_SINGLE_DECK_PREVIEW | E.CLOUD_REALIZED_PREVIEW),
      ),
    );
    assert.equal(
      familyObserved,
      true,
      "actual forecast/pack have one family identity",
    );
    f.config.weatherProvider = {
      version: 0,
      isPreparing: true,
      getPackedTexture: () => null,
    };
    f.run();
    await settle();
    assert.equal(
      f.cache.uniformData[64],
      0,
      "pending provider is still unbound",
    );
    assert.equal(
      f.cache.realizedPreviewSourceOff,
      false,
      "provider intent invalidates even while resources are unbound",
    );
    assert.equal(
      (f.cache.selectedMarchDefinesExt ?? 0) & E.CLOUD_REALIZED_PREVIEW,
      0,
      "actual selected provider draw cannot reuse OFF shader",
    );
    delete f.config.weatherProvider;
    f.cache.startupPreviewDrawn = false;
    f.run();
    await settle();
    assert.equal(
      f.cache.realizedPreviewSourceOff,
      true,
      "current resolved config can reselect family",
    );
    assert.equal(
      f.cache.selectedMarchDefinesExt & E.CLOUD_REALIZED_PREVIEW,
      E.CLOUD_REALIZED_PREVIEW,
    );
  } finally {
    api.destroyProceduralCloudResources(f.context);
    f.context._drainAfterCommandEncoderSubmitCallbacks(false);
  }
}
test("actual Renderer packs intent and switches selected preview for a pending provider without lowering requested quality", async () => {
  await predicate();
});
test("inert actual intent packing and sticky OFF inference fail the same renderer behavioral predicate", async () => {
  const needle =
    "cache.realizedPreviewSourceOff = cloudRealizedPreviewSourceOff(config);";
  await assert.rejects(
    () =>
      predicate((s, name) =>
        name === "WebGPUCloudFrameUniformPacker.ts"
          ? once(s, needle, "cache.realizedPreviewSourceOff = false;")
          : s,
      ),
    (e) =>
      e instanceof assert.AssertionError &&
      e.message.includes("actual pack computes explicit source OFF"),
  );
  await assert.rejects(
    () =>
      predicate((s, name) =>
        name === "WebGPUCloudFrameUniformPacker.ts"
          ? once(s, needle, "cache.realizedPreviewSourceOff = true;")
          : s,
      ),
    (e) =>
      e instanceof assert.AssertionError &&
      e.message.includes("provider intent invalidates"),
  );
});
