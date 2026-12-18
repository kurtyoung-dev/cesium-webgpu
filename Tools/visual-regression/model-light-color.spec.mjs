// model-light-color.spec.mjs - `Model#lightColor` reaches the WebGPU model light block.
// @purpose Pins that a WebGPU model with `lightColor` set packs, as the product its PBR shader lights the direct terms with (`sunColor * sunIntensity`), exactly that colour whatever the scene light's colour, intensity or eclipse dimming - the value WebGL's LightingPipelineStage hands `model_lightColorHdr` - and that a model without it packs the scene light's colour and intensity unchanged, byte for byte against a model that never had the property; and that packing a coloured model changes neither the frame's shared light nor the block a later uncoloured model packs. Each test runs on a fresh module instance and stands alone.
// @status ACTIVE
//
// WHAT IT DRIVES. `packLightUniforms` itself, bundled from the engine source
// with esbuild, and WebGL's `LightingPipelineStage.process` against a
// recording shader builder, as the oracle for the colour WebGL lights the same
// model with. Generated shader modules are stubbed and `@cesium/core` resolves
// to its `Source/` files, so the spec needs no build.
//
// WHAT WEBGL DOES. With `model.lightColor` defined, the lighting stage adds
// `USE_CUSTOM_LIGHT_COLOR` and the uniform `model_lightColorHdr`, which
// returns `model.lightColor` as given; `LightingStageFS.glsl` then uses it in
// place of `czm_lightColorHdr` (the scene light's colour times its intensity,
// eclipse-dimmed) for the direct, sheen and clearcoat terms. Ambient, image-
// based lighting and the additional `scene.lights` are unaffected. Undefined
// (the default) leaves the scene light in charge.
//
// THE PREMISE IT CHECKS FIRST. The WebGPU shader reads the scene light only as
// the product `light.sunColor * light.sunIntensity`. If a shader term ever
// reads one without the other, the product compared below is no longer what
// the shader uses, and the first test fails.
//
// SHARED FRAME STATE. Every model in a frame packs from the same frame state
// and the same light object, so the last test packs an uncoloured model, then
// a coloured one, then the uncoloured one again through one frame state, and
// requires the light, the frame state and the second uncoloured block to be
// exactly what they were.
//
// Run: node --test Tools/visual-regression/model-light-color.spec.mjs

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test, { beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

import { readEngineShader } from "./lib/engine-shader-source.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const root = resolve(directory, "../..");
const engineRoot = resolve(root, "packages/engine/Source");
const coreSource = resolve(root, "packages/core/Source");

// `@cesium/core` as its build writes `index.js`: one default re-export per
// `Source/*.js` file except `typedArrayTypes.js`.
const coreIndex = readdirSync(coreSource)
  .filter((name) => name.endsWith(".js") && name !== "typedArrayTypes.js")
  .map((name) => {
    const binding = name.slice(0, -3).replace(/[.-]/g, "_");
    const file = resolve(coreSource, name).replace(/\\/g, "/");
    return `export { default as ${binding} } from ${JSON.stringify(file)};`;
  })
  .join("\n");

const sourceOnly = {
  name: "model-light-color-source-only",
  setup(b) {
    b.onResolve({ filter: /^@cesium\/core$/ }, () => ({
      path: "core-index",
      namespace: "core-index",
    }));
    b.onLoad({ filter: /.*/, namespace: "core-index" }, () => ({
      contents: coreIndex,
      loader: "js",
      resolveDir: coreSource,
    }));
    b.onResolve({ filter: /Shaders\/.*\.js$/ }, (a) => ({
      path: a.path,
      namespace: "shader-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "shader-stub" }, () => ({
      contents: 'export default "";',
      loader: "js",
    }));
  },
};

// One entry, so `SunLight` here is the class `packLightUniforms` tests with
// `instanceof`.
const bundle = await build({
  stdin: {
    contents: [
      'export { packLightUniforms } from "./Renderer/WebGPU/WebGPUModelMaterialAndLightPack.ts";',
      'export { MODEL_LIGHT_UNIFORM_BYTES } from "./Renderer/WebGPU/WebGPUModelCameraArena.ts";',
      'export { default as LightingPipelineStage } from "./Scene/Model/LightingPipelineStage.js";',
      'export { default as LightingModel } from "./Scene/Model/LightingModel.js";',
      'export { default as SunLight } from "./Scene/SunLight.js";',
      'export { default as DirectionalLight } from "./Scene/DirectionalLight.js";',
      'export { Cartesian3, Color, Matrix4 } from "@cesium/core";',
    ].join("\n"),
    resolveDir: engineRoot,
    sourcefile: "model-light-color-entry.ts",
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  target: "es2022",
  write: false,
  logLevel: "silent",
  plugins: [sourceOnly],
});
const bundleUrl = `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`;

// Every test runs on a fresh instance of the bundle (a distinct fragment is a
// distinct module), so no test can inherit module state that the code under
// test left behind in an earlier one: each passes or fails alone, in any order
// and under --test-name-pattern.
let packLightUniforms;
let MODEL_LIGHT_UNIFORM_BYTES;
let LightingPipelineStage;
let LightingModel;
let SunLight;
let DirectionalLight;
let Cartesian3;
let Color;
let Matrix4;
let instance = 0;
beforeEach(async () => {
  instance++;
  ({
    packLightUniforms,
    MODEL_LIGHT_UNIFORM_BYTES,
    LightingPipelineStage,
    LightingModel,
    SunLight,
    DirectionalLight,
    Cartesian3,
    Color,
    Matrix4,
  } = await import(`${bundleUrl}#test-${instance}`));
});

const SUN_COLOR = [4, 5, 6];
const SUN_INTENSITY = 7;

function frameFor(light, extra = {}) {
  return {
    context: {
      uniformState: {
        lightDirectionEC: new Cartesian3(0.3, 0.4, 0.866),
        cameraPosition: new Cartesian3(1.0, 2.0, 3.0),
      },
    },
    light,
    lights: undefined,
    eclipseSceneLightFactor: 1.0,
    ...extra,
  };
}

function packInto(frameState, model) {
  const data = new Float32Array(MODEL_LIGHT_UNIFORM_BYTES / 4);
  packLightUniforms(data, frameState, model);
  return data;
}

function pack(model, light, extra = {}) {
  return packInto(frameFor(light, extra), model);
}

// The colour `ModelPBRComplete.wgsl` lights a direct term with.
function shaderLight(data) {
  return SUN_COLOR.map((i) => data[i] * data[SUN_INTENSITY]);
}

function webglLightColorHdr(model) {
  const defines = [];
  const uniforms = [];
  const renderResources = {
    model,
    lightingOptions: { lightingModel: LightingModel.PBR },
    shaderBuilder: {
      addDefine: (name) => defines.push(name),
      addUniform: (type, name) => uniforms.push(name),
      addFragmentLines: () => {},
    },
    uniformMap: {},
  };
  LightingPipelineStage.process(renderResources, {});
  return {
    defines,
    uniforms,
    value: renderResources.uniformMap.model_lightColorHdr?.(),
  };
}

const modelWithout = () => ({ modelMatrix: Matrix4.clone(Matrix4.IDENTITY) });
const modelWith = (lightColor) => ({
  modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
  lightColor,
});
const sceneLights = () => [
  ["the default sun", new SunLight(), {}],
  [
    "a coloured directional light",
    new DirectionalLight({
      direction: new Cartesian3(0.0, 0.0, -1.0),
      color: new Color(1.0, 0.8, 0.6, 1.0),
      intensity: 3.5,
    }),
    {},
  ],
  ["an eclipsed sun", new SunLight(), { eclipseSceneLightFactor: 0.25 }],
  [
    "a sun with sky irradiance",
    new SunLight(),
    { atmosphereSkyIrradiance: new Cartesian3(0.3, 0.35, 0.5) },
  ],
];

const close = (actual, expected, what) => {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= 1e-6,
      `${what}: channel ${i} is ${actual[i]}, expected ${expected[i]}`,
    );
  }
};

test("premise: the WebGPU model shader reads the scene light only as sunColor * sunIntensity", () => {
  const wgsl = readEngineShader("Shaders/WebGPU/Model/ModelPBRComplete.wgsl");
  const colourReads = wgsl.match(/\blight\.sunColor\b/g) ?? [];
  const intensityReads = wgsl.match(/\blight\.sunIntensity\b/g) ?? [];
  const products =
    wgsl.match(/\blight\.sunColor\s*\*\s*light\.sunIntensity\b/g) ?? [];
  assert.ok(products.length >= 1, "no sunColor * sunIntensity product found");
  assert.equal(colourReads.length, products.length);
  assert.equal(intensityReads.length, products.length);
});

test("a model with lightColor packs that colour as the shader's light, under any scene light", () => {
  const lightColor = new Cartesian3(0.9, 0.4, 0.15);
  const model = modelWith(lightColor);
  const webgl = webglLightColorHdr(model);
  assert.ok(webgl.defines.includes("USE_CUSTOM_LIGHT_COLOR"));
  assert.ok(webgl.uniforms.includes("model_lightColorHdr"));
  const oracle = [webgl.value.x, webgl.value.y, webgl.value.z];
  close(oracle, [0.9, 0.4, 0.15], "WebGL's model_lightColorHdr");
  for (const [name, light, extra] of sceneLights()) {
    close(shaderLight(pack(model, light, extra)), oracle, name);
  }
});

test("a black lightColor is a colour, not an absent one", () => {
  const model = modelWith(new Cartesian3(0.0, 0.0, 0.0));
  const webgl = webglLightColorHdr(model);
  assert.ok(webgl.defines.includes("USE_CUSTOM_LIGHT_COLOR"));
  close(shaderLight(pack(model, new SunLight())), [0, 0, 0], "black");
});

test("a model without lightColor packs the scene light's colour and intensity unchanged", () => {
  // As Model holds it: a getter over a field the constructor cloned from an
  // undefined option.
  class ModelWithoutLightColor {
    constructor() {
      this.modelMatrix = Matrix4.clone(Matrix4.IDENTITY);
      this._lightColor = Cartesian3.clone(undefined);
    }
    get lightColor() {
      return this._lightColor;
    }
  }
  for (const [name, light, extra] of sceneLights()) {
    const factor = extra.eclipseSceneLightFactor ?? 1.0;
    const bare = pack(
      { modelMatrix: Matrix4.clone(Matrix4.IDENTITY) },
      light,
      extra,
    );
    const unset = pack(new ModelWithoutLightColor(), light, extra);
    const webgl = webglLightColorHdr(new ModelWithoutLightColor());
    assert.equal(webgl.defines.includes("USE_CUSTOM_LIGHT_COLOR"), false);
    close(
      SUN_COLOR.map((i) => bare[i]),
      [light.color.red, light.color.green, light.color.blue].map((c) =>
        Math.fround(c * factor),
      ),
      `${name}: sunColor`,
    );
    assert.equal(bare[SUN_INTENSITY], Math.fround(light.intensity), name);
    assert.deepEqual(
      Buffer.from(unset.buffer),
      Buffer.from(bare.buffer),
      `${name}: an unset lightColor must pack the same bytes as no property`,
    );
  }
});

test("lightColor moves only the sun colour and intensity, nothing else in the block", () => {
  for (const [name, light, extra] of sceneLights()) {
    const without = pack(
      { modelMatrix: Matrix4.clone(Matrix4.IDENTITY) },
      light,
      extra,
    );
    const withColour = pack(
      modelWith(new Cartesian3(0.55, 0.7, 0.1)),
      light,
      extra,
    );
    for (let i = 0; i < without.length; i++) {
      if (SUN_COLOR.includes(i) || i === SUN_INTENSITY) {
        continue;
      }
      assert.ok(
        Object.is(without[i], withColour[i]),
        `${name}: float ${i} changed from ${without[i]} to ${withColour[i]}`,
      );
    }
  }
});

test("a model with lightColor leaves the frame's light and a later model's block as they were", () => {
  for (const [name, light, extra] of sceneLights()) {
    // One frame state and one light, shared by every model in the frame, as
    // the renderer shares them.
    const frameState = frameFor(light, extra);
    const lightBefore = {
      color: Color.clone(light.color),
      intensity: light.intensity,
    };
    const frameBefore = {
      eclipseSceneLightFactor: frameState.eclipseSceneLightFactor,
      atmosphereSkyIrradiance: frameState.atmosphereSkyIrradiance
        ? Cartesian3.clone(frameState.atmosphereSkyIrradiance)
        : undefined,
    };
    const lightColor = new Cartesian3(0.9, 0.4, 0.15);

    const before = packInto(frameState, modelWithout());
    const coloured = packInto(frameState, modelWith(lightColor));
    const after = packInto(frameState, modelWithout());

    close(shaderLight(coloured), [0.9, 0.4, 0.15], `${name}: coloured model`);
    assert.ok(
      Color.equals(light.color, lightBefore.color),
      `${name}: the frame's light colour changed to ${light.color}`,
    );
    assert.equal(light.intensity, lightBefore.intensity, name);
    assert.equal(
      frameState.eclipseSceneLightFactor,
      frameBefore.eclipseSceneLightFactor,
      name,
    );
    if (frameBefore.atmosphereSkyIrradiance) {
      assert.ok(
        Cartesian3.equals(
          frameState.atmosphereSkyIrradiance,
          frameBefore.atmosphereSkyIrradiance,
        ),
        `${name}: the sky irradiance changed`,
      );
    }
    assert.ok(
      Cartesian3.equals(lightColor, new Cartesian3(0.9, 0.4, 0.15)),
      `${name}: the model's own lightColor changed`,
    );
    assert.deepEqual(
      Buffer.from(after.buffer),
      Buffer.from(before.buffer),
      `${name}: a model without lightColor packed after a coloured one must pack the bytes it packed before it`,
    );
  }
});
