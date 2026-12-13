// @purpose Pins explicit weather-source intent, packed realization identity, forecast and actual caller cache invalidation.
// @status ACTIVE
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  engine,
  kit,
  root,
  gpu,
  H,
  E,
  P,
  sourceOff,
  packed,
  ext,
  extOn,
  family,
  tick,
  read,
} from "./support.mjs";
test("resolved source intent requires explicit OFF and never infers absence from pending resources", () => {
  assert.equal(sourceOff({}), false);
  assert.equal(sourceOff({ cloudWeatherMap: false }), true);
  for (const weatherProvider of [
    {},
    { isPreparing: true },
    { getPackedTexture: () => null },
    () => null,
  ])
    assert.equal(sourceOff({ cloudWeatherMap: false, weatherProvider }), false);
  for (const key of [
    "cloudGeographicWind",
    "cloudWeatherInterpolation",
    "cloudVerticalWeather",
    "cloudIndependentWeatherLayers",
    "cloudWeatherMaterials",
  ])
    for (const value of [true, 1, null, "false", {}])
      assert.equal(
        sourceOff({ cloudWeatherMap: false, [key]: value }),
        false,
        key,
      );
  for (const value of [true, undefined, null, 0])
    assert.equal(sourceOff({ cloudWeatherMap: value }), false);
  assert.equal(
    sourceOff({ cloudWeatherMap: false, cloudHighPrecision: false }),
    false,
  );
});
test("actual Collection supplies a pending provider to the source-intent decision", async () => {
  const { loadControls } = await import(
    pathToFileURL(
      path.join(
        root,
        "Tools/visual-regression/cloud-spatial-proxy-public-controls-support.mjs",
      ),
    ).href
  );
  const a = (await loadControls()).api,
    c = new a.CloudCollection({
      volumetric: { enabled: true, cloudWeatherMap: false },
    });
  c._weatherState = {
    provider: { isPreparing: true, getPackedTexture: () => null },
  };
  const config = c._resolveVolumetricConfig();
  assert.equal(config.weatherProvider, c._weatherState.provider);
  assert.equal(sourceOff(config), false);
});
test("packed family requires preview, neutral morphology, single deck and actual baked/planet/RTE bits", () => {
  assert.equal(E.CLOUD_REALIZED_PREVIEW, 2 ** 20);
  assert.equal(ext(), family);
  assert.equal(ext(packed(), {}, true), 0);
  for (const bit of [
    P.CLOUD_QF_NOISE_BAKED,
    P.CLOUD_QF_PLANET_DENSITY,
    P.CLOUD_QF_HIGH_PRECISION,
  ]) {
    const d = packed();
    d[74] &= ~bit;
    assert.equal(ext(d) & E.CLOUD_REALIZED_PREVIEW, 0);
  }
  const d = packed();
  d[64] = 1;
  assert.equal(
    ext(d),
    E.CLOUD_SINGLE_DECK_PREVIEW,
    "packed contradiction cannot specialize",
  );
  d[64] = 0;
  assert.equal(
    ext(d, { preview: true }, false),
    E.CLOUD_SINGLE_DECK_PREVIEW,
    "unbound flag never proves source intent",
  );
  for (const [slot, value] of [
    [75, 1],
    [128, 1],
    [168, 1],
    [175, 1],
  ]) {
    const d = packed();
    d[slot] = value;
    assert.equal(ext(d) & E.CLOUD_REALIZED_PREVIEW, 0);
  }
  for (const key of [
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
  ])
    assert.equal(
      ext(packed(), { preview: true, [key]: true }) & E.CLOUD_REALIZED_PREVIEW,
      0,
      key,
    );
  const multi = packed();
  multi[74] |= P.CLOUD_QF_MULTI_DECK;
  assert.equal(ext(multi), 0);
});
test("forecast uses resolved intent and matches packed family while ON/unknown/default/final stay ordinary", () => {
  for (const quality of ["low", "medium", "high", "cinematic", "auto"])
    for (const sourceConfig of [
      { cloudWeatherMap: false },
      { cloudWeatherMap: true },
      {},
      { cloudWeatherMap: false, weatherProvider: { isPreparing: true } },
    ]) {
      const config = {
        ...sourceConfig,
        cloudProgressiveStartup: true,
        cloudVolumetricQuality: quality,
      };
      const r = engine.recipe.initialCloudMarchRecipe(
          config,
          1000,
          "bgra8unorm",
        ),
        preset = P.resolveCloudPreset(P.buildCloudQualityInputs(config, 1000));
      const d = packed();
      if (preset.noiseSource !== P.CloudNoiseSource.BAKED)
        d[74] = P.CLOUD_QF_HIGH_PRECISION;
      assert.equal(
        r.definesExt ?? 0,
        ext(d, { preview: true }, sourceOff(config)),
      );
      const final = engine.recipe.initialCloudMarchRecipe(
        { ...config, cloudProgressiveStartup: false },
        1000,
        "bgra8unorm",
      );
      assert.equal(final.definesExt ?? 0, 0);
    }
  const stale = engine.recipe.cloudMarchDefinesExt(
    packed(),
    {
      primaryReuseDefinesHi: previewHi(),
      primaryReuseDefinesExt: family | E.CLOUD_WEATHER_MATERIAL,
    },
    false,
    0,
    true,
  );
  assert.equal(stale, E.CLOUD_WEATHER_MATERIAL);
  function previewHi() {
    return (
      H.CLOUD_NOISE_BAKED_ONLY |
      H.CLOUD_MORPHOLOGY_BASE_ONLY |
      H.CLOUD_LIGHTING_PREVIEW
    );
  }
});
async function cachePredicate(e = engine, { mutate } = {}) {
  const c = kit.caller(e, { mutate }),
    f = kit.fixture(e);
  f.cache.uniformData = packed();
  f.cache.realizedPreviewSourceOff = true;
  c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
    preview: true,
  });
  assert.equal(f.descriptors[0].definesExt, family);
  const first = f.settle(0);
  await tick();
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    first,
  );
  assert.equal(
    f.cache.maskShaderModule,
    f.modules[0],
    "actual shadow/mask module follows selected family",
  );
  f.cache.realizedPreviewSourceOff = false;
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    null,
  );
  assert.equal(f.descriptors[1].definesExt, E.CLOUD_SINGLE_DECK_PREVIEW);
  assert.equal(
    f.modules.length,
    2,
    "different family words require distinct real modules",
  );
  assert.notEqual(f.modules[0], f.modules[1]);
  const ordinary = f.settle(1);
  await tick();
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    ordinary,
  );
  assert.equal(f.cache.maskShaderModule, f.modules[1]);
  f.cache.realizedPreviewSourceOff = true;
  assert.equal(
    c.requestCloudMarchPipeline(f.context, f.cache, "bgra8unorm", false, {
      preview: true,
    }),
    first,
  );
  return f;
}
test("actual caller and caches separate current source intent and switch mask/shadow module", async () => {
  await cachePredicate();
});
test("lost identity, sticky source intent and inert packed eligibility fail the same executed predicates", async () => {
  await assert.rejects(
    () =>
      cachePredicate(engine, {
        mutate: (s) =>
          s.replace("    cache.realizedPreviewSourceOff,", "    false,"),
      }),
    assert.AssertionError,
  );
  // Both anchors are prepareCloudMarchVariant's own lines: cloudMarchRecipeKey
  // above it reads the same recipe field.
  const wrong = kit.makeEngine({
    mutations: {
      [gpu + "WebGPUCloudMarchPipelines.ts"]: (s) =>
        s.replace(
          "const { format, definesHi } = recipe;\n  const definesExt = recipe.definesExt ?? 0;",
          "const { format, definesHi } = recipe;\n  const definesExt = 0;",
        ),
    },
  });
  await assert.rejects(() => cachePredicate(wrong), assert.AssertionError);
  const wrongKey = kit.makeEngine({
    mutations: {
      [gpu + "WebGPUCloudMarchPipelines.ts"]: (s) =>
        s.replace(
          'const ordinaryKey = `${format}:${definesHi}${definesExt ? `:ext=${definesExt}` : ""}',
          "const ordinaryKey = `${format}:${definesHi}",
        ),
    },
  });
  await assert.rejects(() => cachePredicate(wrongKey), assert.AssertionError);
  const wrongModule = kit.makeEngine({
    mutations: {
      [gpu + "WebGPUShaderModuleCache.ts"]: (s) =>
        s
          .replace(
            "this._modulesByExt.get(definesExt)",
            "this._modulesByExt.get(0)",
          )
          .replace(
            "this._modulesByExt.set(definesExt, words)",
            "this._modulesByExt.set(0, words)",
          ),
    },
  });
  await assert.rejects(
    () => cachePredicate(wrongModule),
    assert.AssertionError,
  );
  const inert = kit.makeEngine({
    mutations: {
      [gpu + "WebGPUCloudMarchRecipe.ts"]: (s) =>
        s.replace(
          /const realized =\s*realizedSourceOff === true &&/,
          "const realized = false && realizedSourceOff === true &&",
        ),
    },
  });
  assert.notEqual(
    inert.recipe.cloudMarchDefinesExt(
      packed(),
      { preview: true },
      false,
      0,
      true,
    ),
    family,
  );
});
import { readCloudRendererFamilySourceSync } from "../lib/cloud-renderer-family-source.mjs";

test("production pack computes source intent from resolved config and forecast/caller consume it", () => {
  const s = readCloudRendererFamilySourceSync();
  assert(
    s.includes(
      "cache.realizedPreviewSourceOff = cloudRealizedPreviewSourceOff(config);",
    ),
  );
  assert(s.includes("    cache.realizedPreviewSourceOff,"));
  assert(s.includes("config: spatialOptions,"));
});

test("append-only bit20 ledger and actual registry preserve every previous identity", () => {
  const before = JSON.parse(
    fs.readFileSync(
      new URL("./fixtures/registry-before.json", import.meta.url),
      "utf8",
    ),
  );
  for (const table of [
    "ShaderDefine",
    "ShaderDefineHi",
    "ShaderDefineExt",
    "ShaderSourceId",
  ])
    for (const [key, value] of Object.entries(before[table]))
      assert.equal(engine.defines[table][key], value, key);
  assert.deepEqual(
    Object.keys(E).filter((k) => !(k in before.ShaderDefineExt)),
    [
      "CLOUD_REALIZED_PREVIEW",
      "CLOUD_SINGLE_DECK_FULL",
      "WATER_TOROIDAL_CLIPMAP",
      "OCEAN_ELLIPSOIDAL_CDLOD",
      "WATER_SCENE_VOLUME",
      "GLOBE_IMAGERY_ARRAY",
      "IBL_SH_SUBGROUPS",
      "PRIMITIVE_LIT_SHADING",
      "MODEL_SCENE_IBL",
      "DUAL_SOURCE_OIT",
      "SHADER_F16",
      "CLOUD_REVERSE_Z_DEPTH",
      "GLOBE_SURFACE_WEATHERING",
      "CLOUD_REGIONAL_WEATHER_COVERAGE",
      "CLOUD_REGIONAL_CONDENSATE",
      "CLOUD_REGIONAL_FORMATION_GUIDE",
    ],
  );
  const ledger = JSON.parse(
    read("Tools/visual-regression/fixtures/shader-registry-layout.json"),
  );
  assert.deepEqual(
    ledger.entries.filter((x) => x.name === "CLOUD_REALIZED_PREVIEW"),
    [
      {
        word: "ext",
        bit: 20,
        name: "CLOUD_REALIZED_PREVIEW",
        owner: "cloud-expansion",
        status: "consumed",
      },
    ],
  );
});

test("the full-quality specialization requires the four packed decisions and explicit source intent", () => {
  const full = E.CLOUD_SINGLE_DECK_FULL;
  assert.equal(full, 2 ** 14);
  const config = {
    cloudVolumetricQuality: "cinematic",
    cloudWeatherMap: false,
    cloudSingleDeckSpecialization: true,
  };
  const forecast = (options) =>
    engine.recipe.initialCloudMarchRecipe(
      { ...config, ...options },
      800,
      "bgra8unorm",
    );
  assert.equal(forecast({}).definesExt, full);
  assert.equal(extOn(packed(), {}), full);
  for (const flag of [
    P.CLOUD_QF_NOISE_BAKED,
    P.CLOUD_QF_PLANET_DENSITY,
    P.CLOUD_QF_HIGH_PRECISION,
    P.CLOUD_QF_LIGHT_CONE,
    P.CLOUD_QF_MULTI_DECK,
  ]) {
    const data = packed();
    data[74] ^= flag;
    assert.equal(extOn(data, {}), 0);
  }
  for (const options of [
    { cloudMultiDeck: true },
    { cloudWeatherMap: true },
    { weatherProvider: {} },
    { cloudHighPrecision: false },
    { cloudVolumetricQuality: "medium" },
  ]) {
    assert.equal(forecast(options).definesExt ?? 0, 0);
  }
  assert.equal(extOn(packed(), {}, false), 0);
  assert.equal(extOn(packed(), { vertical: true }), 0);
  assert.equal(extOn(packed(), { populations: true }), 0);
  assert.equal(extOn(packed(), { materials: true }), E.CLOUD_WEATHER_MATERIAL);
  const mutant = kit.makeEngine({
    mutations: {
      [gpu + "WebGPUCloudMarchRecipe.ts"]: (s) =>
        s.replace(
          "return ShaderDefineExt.CLOUD_SINGLE_DECK_FULL;",
          "return ordinary;",
        ),
    },
  });
  assert.equal(
    mutant.recipe.cloudMarchDefinesExt(packed(), {}, false, 0, true, true),
    0,
  );
});

test("emission and primary reuse preserve the selected full-quality shader family", () => {
  const full = E.CLOUD_SINGLE_DECK_FULL;
  const baseHi = H.CLOUD_NOISE_BAKED_ONLY | H.CLOUD_MORPHOLOGY_BASE_ONLY;
  const material = E.CLOUD_WEATHER_MATERIAL;
  const selected = { selectedDefinesHi: baseHi, selectedDefinesExt: full };
  const primary = {
    primaryReuseDefinesHi: baseHi,
    primaryReuseDefinesExt: full,
  };
  const c = kit.caller(engine);
  for (const emit of [false, true]) {
    for (const [exact, wanted] of [
      [selected, full],
      [primary, full],
      [{ ...selected, ...primary, selectedDefinesExt: material }, full],
      [{ ...selected, ...primary, primaryReuseDefinesExt: material }, material],
      [{ ...selected, primaryReuseDefinesHi: baseHi }, 0],
      [{ ...selected, selectedDefinesHi: H.CLOUD_LIGHTING_PREVIEW }, 0],
      [{ ...primary, primaryReuseDefinesExt: material | full }, material],
      [{ ...selected, selectedDefinesExt: 0 }, 0],
      [{ selectedDefinesExt: full }, 0],
      [{ primaryReuseDefinesExt: full }, 0],
      [{ selectedDefinesHi: baseHi, primaryReuseDefinesExt: full }, 0],
    ]) {
      const f = kit.fixture(engine);
      f.cache.uniformData = packed();
      f.cache.realizedPreviewSourceOff = true;
      f.cache.singleDeckSpecialization = true;
      const expectedHi =
        (exact.primaryReuseDefinesHi ?? exact.selectedDefinesHi ?? baseHi) |
        (exact.primaryReuseDefinesHi !== undefined
          ? H.CLOUD_PRIMARY_REUSE
          : 0) |
        (emit ? H.CLOUD_MARCH_EMIT_RECONSTRUCTION : 0);
      c.requestCloudMarchPipeline(
        f.context,
        f.cache,
        "rgba16float",
        emit,
        exact,
      );
      assert.equal(f.descriptors[0].definesHi, expectedHi);
      assert.equal(f.descriptors[0].definesExt, wanted);
      assert(
        f.cache.marchPipelines.has(
          `rgba16float:${expectedHi}${wanted ? `:ext=${wanted}` : ""}`,
        ),
      );
    }
  }
});
