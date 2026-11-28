// @purpose Executes the real public cloud configuration and the real initial march recipe to show the startup, single-deck and realized previews are off for a default-configured viewer and on only when cloudProgressiveStartup is set, with an inertness mutant that flips the shipped default.
// @status ACTIVE
//
// WHAT IT PINS. The single-deck and realized previews are reachable only through
// `cloudProgressiveStartup`: `initialCloudMarchRecipe` adds the preview lighting
// define, and the single-deck and realized extension defines, only when that flag
// is `true` (and the scene is baked, single-deck and carries no optional weather).
// The existing recipe specs set the flag themselves, so none of them observes the
// default. This spec reads the default through the real `CloudVolumetrics` and
// `CloudCollection`, hands the configuration the collection resolves to the real
// recipe function, and asserts that nothing preview-shaped is requested; then it
// sets the flag and asserts the preview is requested.
//
// WHERE THE GUARD LIVES. `Scene/CloudVolumetrics.js` (the dial's `?? false`
// default) and `Renderer/WebGPU/WebGPUCloudMarchRecipe.ts`. The first is a file
// the preview unit shares with the W5/W6 wave, and the control-census in the
// shared control loader names the extracted control modules the unit adds, so on
// a tree without the unit this spec is red by design.
import assert from "node:assert/strict";
import test from "node:test";
import {
  loadControls,
  projected,
} from "./cloud-spatial-proxy-public-controls-support.mjs";
import { loadStartupEngine } from "./cloud-march-startup-test-support.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();
const { ShaderDefineExt } =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUShaderDefines.ts");

const DEFAULT_LINE =
  "this.cloudProgressiveStartup = options.cloudProgressiveStartup ?? false;";
const HEIGHT_METERS = 1200;
const FORMAT = "bgra8unorm";

const { api } = await loadControls();
const engine = await loadStartupEngine();

function recipeFor(subjectApi, set) {
  const { volumetric, config } = projected(subjectApi);
  if (set) volumetric.cloudProgressiveStartup = true;
  const resolved = set ? { ...config, cloudProgressiveStartup: true } : config;
  return {
    resolved,
    recipe: engine.initialCloudMarchRecipe(resolved, HEIGHT_METERS, FORMAT),
  };
}

// The default contract: the flag reads false end to end and no preview define
// is requested by the initial recipe.
function assertPreviewOffByDefault(subjectApi) {
  const { volumetric, config } = projected(subjectApi);
  assert.equal(volumetric.cloudProgressiveStartup, false);
  assert.equal(config.cloudProgressiveStartup, false);
  const { recipe } = recipeFor(subjectApi, false);
  assert.ok(recipe, "a neutral default scene forecasts an initial recipe");
  assert.equal(
    recipe.definesHi & engine.ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
    0,
    "no preview lighting define by default",
  );
  assert.equal(
    "definesExt" in recipe,
    false,
    "no single-deck or realized preview extension define by default",
  );
}

test("a default-configured viewer requests no startup, single-deck or realized preview", () => {
  assertPreviewOffByDefault(api);
});

test("setting cloudProgressiveStartup requests the preview lighting and the single-deck extension", () => {
  const { recipe } = recipeFor(api, true);
  assert.ok(recipe);
  assert.notEqual(
    recipe.definesHi & engine.ShaderDefineHi.CLOUD_LIGHTING_PREVIEW,
    0,
  );
  assert.equal(typeof recipe.definesExt, "number");
  assert.ok(recipe.definesExt > 0);
});

test("the realized extension rides on the single-deck extension only while the weather source is explicitly off", () => {
  const { resolved } = recipeFor(api, true);
  const off = engine.initialCloudMarchRecipe(resolved, HEIGHT_METERS, FORMAT);
  assert.notEqual(
    off.definesExt & ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW,
    0,
  );
  assert.notEqual(off.definesExt & ShaderDefineExt.CLOUD_REALIZED_PREVIEW, 0);
  const weather = engine.initialCloudMarchRecipe(
    { ...resolved, cloudWeatherMap: true },
    HEIGHT_METERS,
    FORMAT,
  );
  assert.notEqual(
    weather.definesExt & ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW,
    0,
  );
  assert.equal(weather.definesExt & ShaderDefineExt.CLOUD_REALIZED_PREVIEW, 0);
});

test("a multi-deck scene never takes the single-deck extension, even with the flag set", () => {
  const { resolved } = recipeFor(api, true);
  const recipe = engine.initialCloudMarchRecipe(
    { ...resolved, cloudMultiDeck: true },
    HEIGHT_METERS,
    FORMAT,
  );
  assert.ok(recipe);
  assert.equal("definesExt" in recipe, false);
});

test("inertness mutant: a shipped default of true is detected by the default contract", async () => {
  const { api: mutant } = await loadControls([
    {
      file: "Scene/CloudVolumetrics.js",
      before: DEFAULT_LINE,
      after: DEFAULT_LINE.replace("?? false", "?? true"),
    },
  ]);
  assert.throws(() => assertPreviewOffByDefault(mutant), assert.AssertionError);
});

const SPECIALIZATION_LINE =
  "experimental.cloudSingleDeckSpecialization =\n      options.experimental?.cloudSingleDeckSpecialization ?? false;";

// The opt-in contract: the dial reads false end to end, a default viewer
// forecasts no full-quality single-deck march, and setting the dial through
// the public object forecasts it for the same neutral scene.
function assertSpecializationOptIn(subjectApi) {
  const off = projected(subjectApi);
  assert.equal(
    off.volumetric.experimental.cloudSingleDeckSpecialization,
    false,
  );
  assert.equal(off.config.cloudSingleDeckSpecialization, false);
  const offRecipe = engine.initialCloudMarchRecipe(
    off.config,
    HEIGHT_METERS,
    FORMAT,
  );
  assert.equal(
    offRecipe.definesExt ?? 0,
    0,
    "a default viewer forecasts no full-quality single-deck march",
  );
  const on = projected(subjectApi);
  on.volumetric.experimental.cloudSingleDeckSpecialization = true;
  const onConfig = on.collection._resolveVolumetricConfig();
  assert.equal(onConfig.cloudSingleDeckSpecialization, true);
  assert.equal(
    engine.initialCloudMarchRecipe(onConfig, HEIGHT_METERS, FORMAT).definesExt,
    ShaderDefineExt.CLOUD_SINGLE_DECK_FULL,
    "the dial forecasts the full-quality single-deck march",
  );
  assert.throws(() => {
    on.volumetric.experimental.cloudSingleDeckSpecialization = 1;
  }, subjectApi.DeveloperError);
}

test("the full-quality single-deck march is opt-in through its experimental dial", () => {
  assertSpecializationOptIn(api);
});

test("inertness mutant: a shipped specialization default of true is detected", async () => {
  const { api: mutant } = await loadControls([
    {
      file: "Scene/CloudVolumetrics.js",
      before: SPECIALIZATION_LINE,
      after: SPECIALIZATION_LINE.replace("?? false", "?? true"),
    },
  ]);
  assert.throws(() => assertSpecializationOptIn(mutant), assert.AssertionError);
});
