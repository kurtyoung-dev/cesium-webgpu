import test from "node:test";
import assert from "node:assert/strict";
import { load, boot, settle } from "./globe-demand-prewarm.support.mjs";
function change(source, from, to) {
  assert.equal(source.split(from).length, 2, "live mutation anchor");
  return source.replace(from, to);
}
// The options object of the first-frame warm. The warm at globe attach hands
// the renderer the same globe flag in an object of its own, so the anchor
// carries the call it belongs to.
const HINT_ANCHOR =
  "  return renderer!.prewarmDefaultPipelines(context!, scene!.frameState, {\n" +
  "    enhancedOcean: scene!.globe!.enableEnhancedOcean === true,\n";
const LOOP_ANCHOR =
  "  for (const variant of DEFAULT_GLOBE_PIPELINE_PREWARM) {\n";
const ADOPT_ANCHOR =
  "  applyEnhancedOcean(options?.enhancedOcean === true);\n  return cache;\n";
// Re-inserts the provider hint, the option that carries it and the skip it
// feeds, the way a filter on "this provider reports no vertex normals" reads.
const reinsertHintedSkip = {
  mutateSceneWarm: (source) =>
    change(
      source,
      HINT_ANCHOR,
      HINT_ANCHOR +
        "    terrainVertexNormals: scene!.terrainProvider?.hasVertexNormals,\n",
    ),
  mutateWarm: (source) =>
    change(
      change(
        source,
        ADOPT_ANCHOR,
        "  applyEnhancedOcean(options?.enhancedOcean === true);\n" +
          "  host.skipNormals = options?.terrainVertexNormals === false;\n" +
          "  return cache;\n",
      ),
      LOOP_ANCHOR,
      LOOP_ANCHOR +
        "    if (variant.hasNormals && host.skipNormals) {\n      continue;\n    }\n",
    ),
};
// Drops the normals layout for every provider.
const reinsertBlanketSkip = {
  mutateWarm: (source) =>
    change(
      source,
      LOOP_ANCHOR,
      LOOP_ANCHOR + "    if (variant.hasNormals) {\n      continue;\n    }\n",
    ),
};
const BOTH_OFFERED = /both vertex layouts are offered/;
// A provider's own report about vertex normals, as the scene hands it over.
const providers = {
  "reports no vertex normals": (api, f) => {
    f.scene.terrainProvider = { hasVertexNormals: false };
  },
  "reports vertex normals": (api, f) => {
    f.scene.terrainProvider = { hasVertexNormals: true };
  },
  "is absent": (api, f) => {
    delete f.scene.terrainProvider;
  },
  "is the real EllipsoidTerrainProvider": (api, f) => {
    f.scene.terrainProvider = Object.create(
      api.EllipsoidTerrainProvider.prototype,
    );
  },
};
async function bothLayoutsOracle(
  options,
  provider = "reports no vertex normals",
) {
  const api = await load(options),
    f = boot(api, false);
  providers[provider](api, f);
  assert.equal(
    api.warmUpGlobePipelines(f.context, f.scene),
    2,
    "both vertex layouts are offered",
  );
  await settle();
  const opaque = f.calls.filter((c) => c.descriptor.label.includes("opaque"));
  const flat = opaque.filter((c) => /, noNormals,/.test(c.descriptor.label));
  const normal = opaque.filter((c) => /, normals,/.test(c.descriptor.label));
  assert.equal(
    flat.length === 1 && normal.length === 1 && opaque.length === 2,
    true,
    "both vertex layouts reach the device",
  );
  assert.equal(flat[0].descriptor.vertex.buffers[0].arrayStride, 28);
  assert.equal(normal[0].descriptor.vertex.buffers[0].arrayStride, 32);
  return { api, f };
}
for (const provider of Object.keys(providers)) {
  test(`a provider that ${provider} is offered both the 28-byte and the 32-byte layout`, async () => {
    await bothLayoutsOracle(undefined, provider);
  });
}
test("re-inserting the hinted normals skip turns the no-normals provider case red", async () => {
  await assert.rejects(bothLayoutsOracle(reinsertHintedSkip), {
    name: "AssertionError",
    message: BOTH_OFFERED,
  });
});
test("the hinted skip leaves a provider with normals untouched, so the red above is the skip", async () => {
  await bothLayoutsOracle(reinsertHintedSkip, "reports vertex normals");
});
test("re-inserting a skip of the normals layout for every provider turns the absent-provider case red", async () => {
  await assert.rejects(bothLayoutsOracle(reinsertBlanketSkip, "is absent"), {
    name: "AssertionError",
    message: BOTH_OFFERED,
  });
});
test("the first 32-byte demand after the warm finds the warmed pipeline and compiles no opaque one", async () => {
  const { api, f } = await bothLayoutsOracle();
  const opaqueCount = () =>
    f.calls.filter((c) => c.descriptor.label.includes("opaque")).length;
  const compiled = opaqueCount();
  const pipeline = api.selectPipeline(f.renderer, false, true, true, false, 32);
  assert(pipeline, "the normals pipeline is ready on its first request");
  await settle();
  assert.equal(
    opaqueCount(),
    compiled,
    "no opaque pipeline is compiled on demand",
  );
  const actual = f.calls.find((c) => c.pipeline === pipeline),
    expected = api.buildPipelineDescriptor(
      f.renderer,
      false,
      true,
      true,
      false,
      32,
    );
  assert.match(actual.descriptor.label, /, normals, opaque/);
  assert.deepEqual(actual.descriptor.vertex.buffers, expected.vertex.buffers);
  assert.equal(actual.descriptor.vertex.buffers[0].arrayStride, 32);
  assert.equal(actual.descriptor.vertex.module, expected.vertex.module);
  assert.equal(actual.descriptor.layout, expected.layout);
});
test("with the normals skip re-inserted the first 32-byte demand finds nothing ready", async () => {
  const api = await load(reinsertHintedSkip),
    f = boot(api, false);
  api.warmUpGlobePipelines(f.context, f.scene);
  await settle();
  assert.equal(
    api.selectPipeline(f.renderer, false, true, true, false, 32),
    null,
  );
});
async function invalidationOracle(options) {
  const { api, f } = await bothLayoutsOracle(options);
  const before = f.renderer._centralPipelineCache;
  const cache = new api.WebGPURenderPipelineCache(f.device, "second");
  f.context.webgpuPipelineCache = cache;
  f.context.scenePipelineFormat = "rgba16float";
  f.context._msaaSamples = 1;
  f.context._logDepthWriteEnabled = false;
  f.scene.globe.enableEnhancedOcean = true;
  f.renderer._pipelineCache.set("old", { pipeline: { old: true } });
  assert.equal(api.warmUpGlobePipelines(f.context, f.scene), 2);
  await settle();
  assert.notEqual(f.renderer._centralPipelineCache, before);
  assert.equal(f.renderer._centralPipelineCache, cache);
  assert.equal(f.renderer._canvasFormat, "rgba16float");
  assert.equal(f.renderer._sampleCount, 1);
  assert.equal(f.renderer._logDepthEnabled, false);
  assert.equal(f.renderer._enhancedOceanEnabled, true);
  assert.equal(f.renderer._pipelineCache.size, 0);
}
test("scene target cache/format/MSAA/log-depth and enhanced-ocean invalidation remain live", () =>
  invalidationOracle());
test("making enhanced-ocean invalidation unreachable defeats the actual transition oracle", async () => {
  await assert.rejects(
    invalidationOracle({
      mutateWarm: (source) =>
        change(
          source,
          "applyEnhancedOcean(options?.enhancedOcean === true);",
          "if (false) applyEnhancedOcean(options?.enhancedOcean === true);",
        ),
    }),
    assert.AssertionError,
  );
});
test("original scene-renderer once-per-context warm latch remains effective", async () => {
  const api = await load(),
    f = boot(api, false),
    host = { _globePipelineWarmAttempts: 0 };
  let offers = 0;
  const original = f.cache.warm.bind(f.cache);
  f.cache.warm = (d) => {
    offers++;
    return original(d);
  };
  api.WebGPUSceneRenderer.prototype._warmGlobePipelines.call(
    host,
    f.scene,
    f.context,
  );
  await settle();
  assert.equal(offers, 2);
  const latched = host._globePipelineWarmAttempts;
  assert(latched > 1);
  api.WebGPUSceneRenderer.prototype._warmGlobePipelines.call(
    host,
    f.scene,
    f.context,
  );
  await settle();
  assert.equal(offers, 2);
  assert.equal(host._globePipelineWarmAttempts, latched);
});

test("clock weather and cloud control value changes create no new pipeline recipe", async () => {
  const { api, f } = await bothLayoutsOracle();
  const count = f.calls.length;
  f.scene.clock = { currentTime: 12345 };
  f.scene.globe.defaultCloudCollection = {
    volumetric: {
      cloudCoverage: 0.9,
      cloudWindSpeed: 8,
      experimental: { cloudWeatherMaterials: true },
    },
  };
  assert.equal(api.warmUpGlobePipelines(f.context, f.scene), 2);
  await settle();
  assert.equal(f.calls.length, count);
});
