// globe-material-lighting-switch.spec.mjs - a globe material lights the WebGPU globe only behind Globe#enableMaterialLighting.
// @purpose Pins that the globe material's surface lighting (its normal replacing the surface normal with an east-north-up tangent frame, the colour re-lit from it, its emission and its specular) compiles into the globe material module only while Globe#enableMaterialLighting is true, that the switch is off for a page that sets nothing, that it reaches the renderer through Globe.beginFrame and the frame sync, and that a run-time flip draws through the other module and pipeline on the next call; executes the real Globe, frame sync, renderer, material and GlobeTerrain.wgsl.
// @status ACTIVE
//
// THE BEHAVIOUR. With the switch off, a bound globe material composites its
// diffuse colour and alpha over the surface and nothing else, which is what
// the globe drew before the lighting block existed (the identity of every
// MATERIAL_APPLY variant with that text is held by
// globe-terrain-default-variant-identity.spec.mjs). With it on, the module
// carries the lighting block. WebGL's GlobeFS.glsl blends diffuse and alpha
// only and ignores the switch.
//
// THE CLASS. `LIGHTING_CASES` lists every change the lighting block makes to
// the material module, each with the text it adds and, where the off arm has
// one, the text it replaces. One loop asserts each row in both states.
//
// WHAT IS REAL. Globe.js runs bundled with its unrelated imports stubbed
// (lib/engine-stub-bundler.mjs). The frame sync, the renderer, its material
// path and the shader-module cache run as written over a recording device;
// the material is `Material.fromType("WaterMask")` and the base source is
// GlobeTerrain.wgsl.
//
// Run: node --test Tools/visual-regression/globe-material-lighting-switch.spec.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readEngineShader } from "./lib/engine-shader-source.mjs";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import { installWebGPUModuleHooks } from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const here = path.dirname(fileURLToPath(import.meta.url));
const engine = path.resolve(here, "../../packages/engine/Source");
const load = (rel) => import(pathToFileURL(path.join(engine, rel)).href);

const { WebGPUGlobeSurfaceRenderer } = await load(
  "Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
);
const { syncGlobeToroidalAndWeatheringState } = await load(
  "Renderer/WebGPU/WebGPUGlobeFrameEffectsBindGroups.ts",
);
const { buildPipelineDescriptor } = await load(
  "Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts",
);
const { WebGPUShaderModuleCache } = await load(
  "Renderer/WebGPU/WebGPUShaderModuleCache.ts",
);
const { preprocess } = await load(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { ShaderDefine, ShaderDefineExt2 } = await load(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { oceanDefinesHi } = await load(
  "Renderer/WebGPU/WebGPUGlobeSurfaceShaders.ts",
);
const { DebugFragmentMode } = await load(
  "Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts",
);
const { default: Material } = await load("Scene/Material.js");

globalThis.HTMLImageElement ??= class HTMLImageElement {};
globalThis.HTMLCanvasElement ??= class HTMLCanvasElement {};
globalThis.ImageBitmap ??= class ImageBitmap {};
globalThis.OffscreenCanvas ??= class OffscreenCanvas {};
globalThis.HTMLVideoElement ??= class HTMLVideoElement {};

const GLOBE_TERRAIN_WGSL = readEngineShader(
  "Shaders/WebGPU/Globe/GlobeTerrain.wgsl",
);
const LIGHTING_BIT = ShaderDefineExt2.GLOBE_MATERIAL_LIGHTING;

/**
 * Every change the lighting block makes to the material module: `on` is the
 * text it compiles in, `off` the text of the diffuse-and-alpha composite it
 * replaces (null where the off arm has nothing in its place).
 */
const LIGHTING_CASES = [
  {
    name: "the surface normal is mutable",
    on: "  var normalEC = normalize(input.v_normalEC);\n",
    off: "  let normalEC = normalize(input.v_normalEC);\n",
  },
  {
    name: "the material reads the normalised base normal",
    on: "  matInput.normalEC = baseNormalEC;\n",
    off: "  matInput.normalEC = normalEC;\n",
  },
  {
    name: "an east-north-up tangent frame",
    on: "matInput.tangentToEyeMatrix = mat3x3<f32>(tEastEC, tNorthEC, baseNormalEC);\n",
    off: "  matInput.tangentToEyeMatrix = mat3x3<f32>(\n    vec3<f32>(1.0, 0.0, 0.0),\n",
  },
  {
    name: "the material's normal replaces the surface normal",
    on: "    normalEC = normalize(m.normal);\n",
    off: null,
  },
  {
    name: "the material's emission is added",
    on: "  color = mix(color, m.diffuse, m.alpha) + m.emission;\n",
    off: "  color = mix(color, m.diffuse, m.alpha);\n  alpha = max(alpha, m.alpha);\n",
  },
  {
    name: "the colour is re-lit from the perturbed normal",
    on: "      color = color * clamp(perturbedNdotL / baseNdotL, 0.25, 2.0);\n",
    off: null,
  },
  {
    name: "a specular lobe is added",
    on: "    color = color + matSpec * camera.lightColor.rgb * max(m.alpha, 0.0);\n",
    off: null,
  },
];

const count = (text, needle) => text.split(needle).length - 1;

/** Asserts every class row for one state of the switch. */
function assertLightingRows(code, lit, label) {
  for (const row of LIGHTING_CASES) {
    if (lit) {
      assert.ok(count(code, row.on) >= 1, `${label}: ${row.name} (on text)`);
      if (row.off !== null) {
        assert.equal(
          count(code, row.off),
          0,
          `${label}: ${row.name} (off text gone)`,
        );
      }
    } else {
      assert.equal(count(code, row.on), 0, `${label}: ${row.name} absent`);
      if (row.off !== null) {
        assert.equal(
          count(code, row.off),
          1,
          `${label}: ${row.name} (off text)`,
        );
      }
    }
  }
}

/** A real renderer on a recording device with a real shader-module cache. */
function makeRenderer(state = {}) {
  const renderer = new WebGPUGlobeSurfaceRenderer();
  const modules = [];
  renderer._device = {
    features: new Set(),
    limits: {},
    createShaderModule(descriptor) {
      const module = { code: descriptor.code, label: descriptor.label ?? "" };
      modules.push(module);
      return module;
    },
    createBuffer() {
      return { destroy() {} };
    },
    createRenderPipeline(descriptor) {
      return { descriptor };
    },
    pushErrorScope() {},
    popErrorScope() {
      return Promise.resolve(null);
    },
    queue: { writeBuffer() {} },
  };
  renderer._pipelineLayout = { kind: "layout" };
  renderer._shaderModuleCache = new WebGPUShaderModuleCache(renderer._device);
  renderer._shaderCode = GLOBE_TERRAIN_WGSL;
  renderer._canvasFormat = "bgra8unorm";
  renderer._sampleCount = 1;
  renderer._centralPipelineCache = null;
  Object.assign(renderer, state);
  return { renderer, modules };
}

const GEOMETRY = [false, true, true, false, 32, false, false];

function materialPipeline(renderer, material) {
  const result = renderer._getOrCreateMaterialPipeline(material, ...GEOMETRY);
  assert.ok(result, "the material pipeline is built");
  const module = result.pipeline.descriptor.fragment.module;
  assert.equal(result.pipeline.descriptor.vertex.module, module);
  return { ...result, module };
}

/** The production module the colour path compiles for the same geometry. */
function productionDescriptor(renderer) {
  return buildPipelineDescriptor(
    renderer,
    false,
    true,
    true,
    false,
    32,
    DebugFragmentMode.NONE,
    false,
    false,
    false,
  );
}

const OCEAN_STATES = {
  default: {},
  waterProviderParity: { _waterProviderParityEnabled: true },
};

// ───────────────────────────── the page ─────────────────────────────

async function loadGlobe(mutate, label) {
  const globePath = path.join(engine, "Scene/Globe.js");
  const source = readFileSync(globePath, "utf8").replaceAll("\r\n", "\n");
  const scene = path.join(engine, "Scene");
  const ns = await bundle({
    path: globePath,
    source,
    real: [
      "CloudCollection",
      "CloudCollectionHelpers",
      "CloudVolumetrics",
      "CloudRenderMode",
      "CloudType",
      "CloudWeatherState",
      "CumulusCloud",
      "AtmosphericConditions",
      "FeatureRendererKey",
      "Frozen",
      "defined",
      "Math",
    ],
    preseed: [
      "CloudCollection.js",
      "CloudWeatherState.js",
      "CumulusCloud.js",
      "AtmosphericConditions.js",
    ].map((name) => path.join(scene, name)),
    mutate,
    label,
  });
  return ns.default;
}

/** Runs the real Globe.beginFrame and returns what it handed the tile provider. */
function handedToTileProvider(Globe, set) {
  const globe = new Globe({ maximumRadius: 6378137, minimumRadius: 6356752 });
  globe._oceanNormalMapResourceDirty = false;
  if (set !== undefined) {
    globe.enableMaterialLighting = set;
  }
  const tileProvider = {};
  const surface = globe._surface;
  globe._surface = new Proxy(surface, {
    get: (target, key) => (key === "tileProvider" ? tileProvider : target[key]),
  });
  globe.beginFrame({ passes: { render: true }, mode: 3, afterRender: [] });
  return { globe, tileProvider };
}

test("a page that sets nothing: Globe#enableMaterialLighting is false and beginFrame hands false to the tile provider; set, it hands true", async () => {
  const Globe = await loadGlobe();
  const fresh = handedToTileProvider(Globe);
  assert.equal(fresh.globe.enableMaterialLighting, false);
  assert.equal(fresh.tileProvider.enableMaterialLighting, false);
  assert.equal(
    handedToTileProvider(Globe, true).tileProvider.enableMaterialLighting,
    true,
  );
});

test("the property is documented as experimental, default false, and says what WebGL does", () => {
  const source = readFileSync(
    path.join(engine, "Scene/Globe.js"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const end = source.indexOf("    this.enableMaterialLighting = false;\n");
  assert.ok(end > 0, "the property is declared");
  const doc = source.slice(source.lastIndexOf("/**", end), end);
  assert.match(doc, /@type \{boolean\}/);
  assert.match(doc, /@default false/);
  assert.match(doc, /@experimental/);
  assert.match(doc, /WebGL ignores this property/);
});

test("the renderer mirrors the tile provider's switch each frame through the real frame sync", () => {
  const { renderer } = makeRenderer();
  assert.equal(
    renderer._globeMaterialLightingEnabled,
    false,
    "off at construction",
  );
  for (const [value, expected] of [
    [true, true],
    [undefined, false],
    [false, false],
    ["true", false],
    [1, false],
  ]) {
    syncGlobeToroidalAndWeatheringState(
      renderer,
      { enableMaterialLighting: value },
      null,
    );
    assert.equal(
      renderer._globeMaterialLightingEnabled,
      expected,
      `tile provider value ${String(value)}`,
    );
  }
});

// ───────────────────────────── the module ─────────────────────────────

test("switch off: the material module is the production define set plus MATERIAL_APPLY with no lighting bit, and no lighting row compiles", () => {
  const material = Material.fromType("WaterMask");
  let cells = 0;
  for (const logDepth of [true, false]) {
    for (const [oceanName, ocean] of Object.entries(OCEAN_STATES)) {
      const label = `off logDepth=${logDepth} ocean=${oceanName}`;
      const { renderer } = makeRenderer({
        _logDepthEnabled: logDepth,
        ...ocean,
      });
      const prod = productionDescriptor(renderer);
      const { module, entry } = materialPipeline(renderer, material);
      assert.equal(
        module.code,
        preprocess(
          entry.wgslSource,
          prod.defines | ShaderDefine.MATERIAL_APPLY,
          oceanDefinesHi(renderer),
        ),
        `${label}: the plain preprocess`,
      );
      assert.doesNotMatch(module.label, /ext2=/, `${label}: no ext2 word`);
      assertLightingRows(module.code, false, label);
      cells++;
    }
  }
  assert.equal(cells, 4);
});

test("switch on: the material module carries GLOBE_MATERIAL_LIGHTING and every lighting row", () => {
  const material = Material.fromType("WaterMask");
  let cells = 0;
  for (const logDepth of [true, false]) {
    for (const [oceanName, ocean] of Object.entries(OCEAN_STATES)) {
      const label = `on logDepth=${logDepth} ocean=${oceanName}`;
      const { renderer } = makeRenderer({
        _logDepthEnabled: logDepth,
        _globeMaterialLightingEnabled: true,
        ...ocean,
      });
      const prod = productionDescriptor(renderer);
      const { module, entry } = materialPipeline(renderer, material);
      assert.match(
        module.label,
        new RegExp(`ext2=0x${LIGHTING_BIT.toString(16)}\\)`),
        `${label}: the module is labelled with the lighting bit`,
      );
      assert.equal(
        module.code,
        preprocess(
          entry.wgslSource,
          prod.defines | ShaderDefine.MATERIAL_APPLY,
          oceanDefinesHi(renderer),
          0,
          LIGHTING_BIT,
        ),
        `${label}: the preprocess with the lighting bit`,
      );
      assertLightingRows(module.code, true, label);
      cells++;
    }
  }
  assert.equal(cells, 4);
});

test("a run-time flip draws through the other module and pipeline on the next call; flipping back reuses the first; the production module is untouched", () => {
  const material = Material.fromType("WaterMask");
  const { renderer } = makeRenderer({ _logDepthEnabled: true });
  const productionBefore = productionDescriptor(renderer).fragment.module;
  const off = materialPipeline(renderer, material);
  renderer._globeMaterialLightingEnabled = true;
  const on = materialPipeline(renderer, material);
  assert.notEqual(on.module, off.module, "on: another module");
  assert.notEqual(on.pipeline, off.pipeline, "on: another pipeline");
  assertLightingRows(on.module.code, true, "after the flip on");
  renderer._globeMaterialLightingEnabled = false;
  const offAgain = materialPipeline(renderer, material);
  assert.equal(offAgain.pipeline, off.pipeline, "off again: the off pipeline");
  assertLightingRows(offAgain.module.code, false, "after the flip off");
  renderer._globeMaterialLightingEnabled = true;
  assert.equal(
    materialPipeline(renderer, material).pipeline,
    on.pipeline,
    "on again: the on pipeline",
  );
  assert.equal(
    productionDescriptor(renderer).fragment.module,
    productionBefore,
    "the production module is the same object with the switch on",
  );
  assert.equal(renderer._materialPipelineCache.size, 2, "one entry per state");
});
