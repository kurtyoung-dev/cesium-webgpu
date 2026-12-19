// @purpose Pins packed/forecast eligibility, actual caller selection and module/cache identity for single-deck startup previews.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  makeEngine,
  caller,
  fixture,
  read,
  gpu,
  census,
} from "./recipe-runtime.mjs";
const engine = makeEngine(),
  { recipe: R, features: F, defines: D, presets: P } = engine;
const H = D.ShaderDefineHi,
  E = D.ShaderDefineExt,
  S = E.CLOUD_SINGLE_DECK_PREVIEW;
const data = () => {
  const d = new Float32Array(196);
  d[74] = P.CLOUD_QF_NOISE_BAKED;
  return d;
};
const ext = (d = data(), f = { preview: true }, geo = false, emit = 0) =>
  R.cloudMarchDefinesExt(d, f, geo, emit);
const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
test("append-only bit19 and consumed ledger entry match actual engine consumers", () => {
  assert.equal(S, 2 ** 19);
  const base = makeEngine({ base: true }).defines;
  for (const table of [
    "ShaderDefine",
    "ShaderDefineHi",
    "ShaderDefineExt",
    "ShaderSourceId",
  ])
    for (const [k, v] of Object.entries(base[table]))
      assert.equal(D[table][k], v, k);
  const ledger = JSON.parse(
    read("Tools/visual-regression/fixtures/shader-registry-layout.json"),
  );
  const rows = Object.values(ledger).find(
    (x) =>
      Array.isArray(x) && x.some((v) => v.name === "CLOUD_SINGLE_DECK_PREVIEW"),
  );
  assert.deepEqual(
    rows.filter((x) => x.name === "CLOUD_SINGLE_DECK_PREVIEW"),
    [
      {
        word: "ext",
        bit: 19,
        name: "CLOUD_SINGLE_DECK_PREVIEW",
        owner: "cloud-expansion",
        status: "consumed",
      },
    ],
  );
});
test("eligible packed preview specializes; final/ordinary Ext remains exactly production ordinary helper", () => {
  assert.equal(ext(), S);
  assert.equal(ext(data(), {}), 0);
  for (const f of [
    { materials: true },
    { materials: true, vertical: true, populations: true },
    {
      primaryReuseDefinesHi: 768,
      primaryReuseDefinesExt: E.CLOUD_WEATHER_MATERIAL,
    },
  ])
    assert.equal(ext(data(), f), F.cloudMarchFeatureDefinesExt(f));
});
test("every optional/emitted/reuse/geo recipe rejects specialization and keeps ordinary Ext", () => {
  for (const k of [
    "materials",
    "moments",
    "spatial",
    "bounds",
    "density",
    "directional",
    "deep",
    "primary",
    "contribution",
    "transition",
    "vertical",
    "populations",
  ]) {
    const f = { preview: true, [k]: true };
    assert.equal(ext(data(), f), F.cloudMarchFeatureDefinesExt(f), k);
  }
  assert.equal(ext(data(), { preview: true }, true), 0);
  assert.equal(
    ext(data(), { preview: true }, false, H.CLOUD_MARCH_EMIT_RECONSTRUCTION),
    0,
  );
  for (const f of [
    { preview: true, primaryReuseDefinesHi: 0 },
    { preview: true, primaryReuseDefinesExt: 0 },
    { preview: true, primaryReuseDefinesHi: 768, primaryReuseDefinesExt: 4 },
  ])
    assert.equal(ext(data(), f), F.cloudMarchFeatureDefinesExt(f));
});
test("packed multi-deck and invalid flags reject; toggles derive from current bytes", () => {
  const d = data();
  assert.equal(ext(d), S);
  d[74] |= P.CLOUD_QF_MULTI_DECK;
  assert.equal(ext(d), 0);
  d[74] &= ~P.CLOUD_QF_MULTI_DECK;
  assert.equal(ext(d), S);
  for (const v of [NaN, Infinity, -1, 0.5, 2 ** 32]) {
    d[74] = v;
    assert.equal(ext(d), 0, String(v));
  }
});
test("stale preview Ext cannot be smuggled through a primary-reuse recipe", () => {
  assert.equal(
    ext(data(), {
      primaryReuseDefinesHi: 768,
      primaryReuseDefinesExt: S | E.CLOUD_WEATHER_MATERIAL,
    }),
    E.CLOUD_WEATHER_MATERIAL,
  );
});
test("nonneutral morphology and live-noise previews keep ordinary shader", () => {
  for (const [i, v] of [
    [75, 1],
    [128, 1],
    [132, 1],
    [136, 1],
    [140, 1],
    [168, 1],
  ]) {
    const d = data();
    d[i] = v;
    if (i === 132 || i === 136 || i === 140) d[i + 1] = 1;
    assert.equal(ext(d), 0, "slot" + i);
  }
  const d = data();
  d[74] = 0;
  assert.equal(ext(d), 0);
});
test("forecast-to-packed Ext identity comes from actual quality resolver across supported tiers/multi-deck state", () => {
  let n = 0;
  for (const quality of ["low", "medium", "high", "cinematic", "auto"])
    for (const progressive of [false, true])
      for (const multi of [false, true])
        for (const height of [1000, 150000]) {
          const config = {
            cloudVolumetricQuality: quality,
            cloudQuality: 64,
            cloudProgressiveStartup: progressive,
            cloudMultiDeck: multi,
          };
          const forecast = R.initialCloudMarchRecipe(
            config,
            height,
            "bgra8unorm",
          );
          assert.ok(forecast);
          const preset = P.resolveCloudPreset(
            P.buildCloudQualityInputs(config, height),
          );
          const block = P.buildCloudQualityBlock(preset, {
            bakedNoiseResident: true,
            halfResActive: preset.renderResScale < 1,
            temporalActive: false,
            erosionStrengthOverride: undefined,
          });
          const d = data();
          d[74] = block.qualityFlags | (multi ? P.CLOUD_QF_MULTI_DECK : 0);
          const f = progressive ? { preview: true } : {};
          assert.equal(
            forecast.definesExt ?? 0,
            ext(d, f),
            "forecast packed " + JSON.stringify(config) + " " + height,
          );
          n++;
        }
  assert.equal(n, 40);
});
test("unsupported forecast remains existing null; progressive OFF bytes and ordinary result remain baseline", () => {
  for (const config of [
    { cloudVerticalWeather: true },
    { cloudIndependentWeatherLayers: true },
    { cloudWeatherMaterials: true },
    { cloudGeographicWind: true },
    { cloudType: 1 },
    { cloudCurlAmplitude: 1 },
    { cloudMammatusStrength: 1 },
    { cloudSpecies: "x" },
  ])
    assert.equal(
      R.initialCloudMarchRecipe(
        { ...config, cloudProgressiveStartup: true },
        1000,
        "bgra8unorm",
      ),
      null,
    );
  const base = makeEngine({ base: true }).recipe;
  for (const cloudVolumetricQuality of [
    "low",
    "medium",
    "high",
    "cinematic",
    "auto",
  ])
    assert.deepEqual(
      R.initialCloudMarchRecipe({ cloudVolumetricQuality }, 1000, "bgra8unorm"),
      base.initialCloudMarchRecipe(
        { cloudVolumetricQuality },
        1000,
        "bgra8unorm",
      ),
    );
});
test("actual caller uses specialized cache key; toggled multi-deck cannot select cached single-deck module", async () => {
  const c = caller(engine),
    f = fixture(engine);
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    null,
  );
  assert.equal(f.descriptors[0].definesExt, S);
  const single = f.settle(0);
  await tick();
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    single,
  );
  f.cache.uniformData[74] |= P.CLOUD_QF_MULTI_DECK;
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    null,
  );
  assert.equal(f.descriptors[1].definesExt, 0);
  assert.notEqual(f.modules[0], f.modules[1]);
  const generic = f.settle(1);
  await tick();
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    generic,
  );
  f.cache.uniformData[74] &= ~P.CLOUD_QF_MULTI_DECK;
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    single,
  );
});
test("actual selector passes optional state to preview eligibility and retains ordinary fallback", () => {
  const c = caller(engine),
    f = fixture(engine);
  f.cache.weatherVerticalRequested = true;
  assert.equal(
    c.selectCloudMarchPipeline(f.context, f.cache, "bgra8unorm", true),
    null,
  );
  assert.equal(f.descriptors[0].definesExt, 0);
});
test("delayed specialized publication stays a separate variant and invalidated owner cannot publish", async () => {
  const c = caller(engine),
    f = fixture(engine);
  c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
    preview: true,
  });
  f.cache.uniformData[74] |= P.CLOUD_QF_MULTI_DECK;
  c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
    preview: true,
  });
  const stale = f.settle(0);
  await tick();
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    null,
  );
  assert.notEqual(f.cache.selectedMarchDefinesExt, S);
  f.cache.marchRequestGuard.invalidate();
  f.settle(1);
  await tick();
  assert.equal([...f.cache.marchPipelines.values()].includes(stale), true);
  assert.equal(
    f.cache.marchPipelines.get(
      "bgra8unorm:" +
        (H.CLOUD_NOISE_BAKED_ONLY |
          H.CLOUD_MORPHOLOGY_BASE_ONLY |
          H.CLOUD_LIGHTING_PREVIEW),
    ),
    null,
  );
});
test("inert packed multi-deck/forecast/caller/cache guards expose the intended wrong acceptance", () => {
  const p = gpu + "WebGPUCloudMarchRecipe.ts";
  const bad = makeEngine({
    mutations: {
      [p]: (s) => s.replace("(data[74] & CLOUD_QF_MULTI_DECK) === 0", "true"),
    },
  });
  const d = data();
  d[74] |= P.CLOUD_QF_MULTI_DECK;
  assert.equal(
    bad.recipe.cloudMarchDefinesExt(d, { preview: true }, false, 0),
    S,
    "removed guard admits multi-deck",
  );
  const wrongForecast = makeEngine({
    mutations: {
      [p]: (s) =>
        s.replace(
          "config.cloudProgressiveStartup === true &&\n    config.cloudMultiDeck !== true",
          "config.cloudProgressiveStartup === true &&\n    true",
        ),
    },
  });
  assert.equal(
    wrongForecast.recipe.initialCloudMarchRecipe(
      {
        cloudProgressiveStartup: true,
        cloudMultiDeck: true,
        cloudVolumetricQuality: "high",
      },
      1000,
      "bgra8unorm",
    ).definesExt,
    S,
  );
  const badCaller = caller(engine, {
      mutate: (s) =>
        s.replace(
          "      ...active,\n      preview: true,",
          "      preview: true,",
        ),
    }),
    f = fixture(engine);
  f.cache.weatherVerticalRequested = true;
  badCaller.selectCloudMarchPipeline(f.context, f.cache, "bgra8unorm", true);
  assert.equal(f.descriptors[0].definesExt, S);
  const pipelines = gpu + "WebGPUCloudMarchPipelines.ts";
  const badCache = makeEngine({
      mutations: {
        // prepareCloudMarchVariant's own line: cloudMarchRecipeKey above it
        // reads the same recipe field.
        [pipelines]: (s) =>
          s.replace(
            "const { format, definesHi } = recipe;\n  const definesExt = recipe.definesExt ?? 0;",
            "const { format, definesHi } = recipe;\n  const definesExt = 0;",
          ),
      },
    }),
    g = fixture(badCache);
  caller(badCache).requestCloudMarchPipeline(
    g.context,
    g.cache,
    "bgra8unorm",
    false,
    { preview: true },
  );
  assert.equal(
    g.descriptors[0].definesExt,
    0,
    "cache mutation loses Ext identity",
  );
});
test.after(() => {
  const file = process.env.CLOUD_SINGLE_DECK_RECIPE_CENSUS;
  if (file)
    fs.writeFileSync(
      path.resolve(file),
      JSON.stringify(census(), null, 2) + "\n",
    );
});

test("a resident toroidal preview keeps the cirrus and vortex contributions", async () => {
  const api = caller(engine);
  const clip = D.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP;
  const previewBits = S | E.CLOUD_REALIZED_PREVIEW;
  for (const sourceOff of [false, true]) {
    for (const reverseZDepth of [false, true]) {
      for (const specialize of [false, true]) {
        for (const checker of [false, true]) {
          const f = fixture(engine);
          const { cache } = f;
          cache.checkerboardActive = checker;
          const ready = new Map();
          cache.uniformData[74] |=
            P.CLOUD_QF_HIGH_PRECISION | P.CLOUD_QF_PLANET_DENSITY;
          cache.realizedPreviewSourceOff = sourceOff;
          cache.singleDeckSpecialization = specialize;
          cache.toroidalClipmap = { isReady: true, bindGroupLayout: {} };
          const config = {
            cloudVolumetricQuality: "interactive",
            cloudProgressiveStartup: true,
            cloudCheckerboardMarch: checker,
            cloudWeatherMap: !sourceOff,
            cloudSingleDeckSpecialization: specialize,
          };
          for (const on of [false, true, false]) {
            cache.toroidalClipmapRequested = on;
            const forecast = R.initialCloudMarchRecipe(
              { ...config, cloudToroidalClipmap: on },
              2400,
              "bgra8unorm",
              { targets: cache, reverseZDepth, checkerboardEligible: checker },
            );
            assert.ok(forecast);
            const request = () =>
              api.requestCloudMarchPipeline(
                f.context,
                cache,
                forecast.format,
                false,
                { preview: true, reverseZDepth },
              );
            const index = on ? 1 : 0;
            if (!ready.has(on)) {
              const previous = cache.maskShaderModule;
              assert.equal(request(), null);
              assert.equal(cache.maskShaderModule, previous);
              assert.equal(f.pending.length, index + 1);
              ready.set(on, f.settle(index));
              await tick();
            }
            assert.equal(request(), ready.get(on));
            const draw = f.pending[index].d;
            assert.equal(cache.maskShaderModule, draw.fragment.module);
            assert.equal(cache.selectedMarchDefinesExt2, draw.definesExt2);
            assert.equal(cache.selectedMarchDefinesExt, draw.definesExt);
            assert.equal(cache.selectedMarchDefinesHi, draw.definesHi);
            assert.equal(Boolean(draw.definesExt2 & clip), on);
            assert.equal(
              Boolean(
                draw.definesExt2 & D.ShaderDefineExt2.CLOUD_SINGLE_PLANET,
              ),
              checker && on,
            );
            assert.equal(
              Boolean(
                draw.definesExt2 & D.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH,
              ),
              checker,
            );
            assert.deepEqual(
              draw.fragment.targets.map((t) => t.format),
              checker ? [forecast.format, "rgba16float"] : [forecast.format],
            );
            assert.equal(
              draw.fragment.module.code.includes("return CloudMarchOutput("),
              checker,
            );
            assert.equal(forecast.definesExt2 ?? 0, draw.definesExt2);
            assert.equal(forecast.definesExt ?? 0, draw.definesExt);
            assert.equal(forecast.definesHi, draw.definesHi);
            assert.ok(draw.definesHi & H.CLOUD_LIGHTING_PREVIEW);
            assert.equal(
              Boolean(draw.definesExt & E.CLOUD_REVERSE_Z_DEPTH),
              reverseZDepth,
            );
            assert.equal(draw.definesExt & E.CLOUD_SINGLE_DECK_FULL, 0);
            assert.equal(
              draw.definesExt & previewBits,
              on ? 0 : S | (sourceOff ? E.CLOUD_REALIZED_PREVIEW : 0),
            );
            const source = draw.fragment.module.code;
            const view = source.slice(source.indexOf("fn integrateCloudView("));
            assert.equal(view.includes("marchCirrusDeck("), on);
            assert.equal(view.includes("marchTornadoVortices("), on);
            assert.ok(view.includes("marchDeck("));
          }
          assert.equal(f.descriptors.length, 2);
          assert.notEqual(ready.get(false), ready.get(true));
        }
      }
    }
  }
});
