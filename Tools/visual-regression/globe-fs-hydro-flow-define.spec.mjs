// globe-fs-hydro-flow-define.spec.mjs - the WebGL globe fragment shader a
// water-mask page compiles with flow advection off is the tip's text.
//
//   node --test Tools/visual-regression/globe-fs-hydro-flow-define.spec.mjs
//
// @purpose Pins that GlobeFS.glsl's hydro-flow code compiles only under HYDRO_FLOW_ADVECTION, which GlobeSurfaceShaderSet pushes only while flow advection is on, so a water-mask page without it compiles the tip's fragment shader.
// @status ACTIVE
//
// The define list comes from the real `GlobeSurfaceShaderSet` (bundled with
// the shared stub bundler, as `globe-shaderset-flag-injectivity.spec.mjs`
// does); the spec only reads what the real code pushed. Both shader texts are
// then run through the conditional directives of a GLSL preprocessor
// (`#if`, `#ifdef`, `#ifndef`, `#elif`, `#else`, `#endif`, `defined`, `!`,
// `&&`, `||`, comparisons), which throws on any expression it does not know.
// The reference text is GlobeFS.glsl at commit cfdba88562.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const ENGINE_SOURCE = resolve(REPO_ROOT, "packages/engine/Source");
const ENGINE_SCENE = resolve(ENGINE_SOURCE, "Scene");
const SHADER_SET_PATH = resolve(ENGINE_SCENE, "GlobeSurfaceShaderSet.js");
const GLOBE_FS_REL = "packages/engine/Source/Shaders/GlobeFS.glsl";
const REFERENCE_COMMIT = "cfdba88562";

const ENTRY_SOURCE = [
  'export { default as GlobeSurfaceShaderSet } from "./GlobeSurfaceShaderSet.js";',
  'export { default as SceneMode } from "./SceneMode.js";',
  'export { default as TerrainQuantization } from "../Core/TerrainQuantization.js";',
  "",
].join("\n");

const PUSH_ANCHOR = [
  "      if (applyHydroFlowAdvection) {",
  '        fs.defines.push("HYDRO_FLOW_ADVECTION");',
  "      }",
].join("\n");

function importShaderSet(overrides = []) {
  return bundle({
    path: resolve(ENGINE_SCENE, "__globe-fs-hydro-flow-define.js"),
    source: ENTRY_SOURCE,
    real: [
      "GlobeSurfaceShaderSet.js",
      "ShaderProgram.js",
      "SceneMode.js",
      "TerrainQuantization.js",
      "defined.js",
    ],
    preseed: [
      SHADER_SET_PATH,
      resolve(ENGINE_SOURCE, "Renderer/ShaderProgram.js"),
    ],
    overrides,
  });
}

function swapInShaderSet(anchor, replacement, label) {
  return {
    basename: "GlobeSurfaceShaderSet.js",
    label,
    mutate: (source) => {
      const count = source.split(anchor).length - 1;
      assert.equal(count, 1, `mutant ${label}: anchor found ${count} times`);
      return source.replace(anchor, () => replacement);
    },
  };
}

function makeShaderSource() {
  return {
    defines: [],
    sources: [],
    clone() {
      return makeShaderSource();
    },
  };
}

/** The fragment #define list the real shader set pushes for a water-mask page. */
function waterMaskPageDefines(ns, applyHydroFlowAdvection, patch = {}) {
  let captured = null;
  const context = {
    id: "globe-fs-hydro-flow-define",
    webgl2: true,
    shaderCache: {
      getShaderProgram(options) {
        captured = [...options.fragmentShaderSource.defines];
        return { destroy() {} };
      },
    },
  };
  const set = new ns.GlobeSurfaceShaderSet();
  set.baseVertexShaderSource = makeShaderSource();
  set.baseFragmentShaderSource = makeShaderSource();
  set.material = undefined;
  const options = {
    frameState: { mode: ns.SceneMode.SCENE3D, context },
    surfaceTile: {
      renderedMesh: {
        encoding: {
          quantization: ns.TerrainQuantization.NONE,
          getAttributeLocations() {
            return { position3DAndHeight: 0 };
          },
        },
      },
      vectorData: undefined,
      clippedByBoundaries: false,
    },
    numberOfDayTextures: 1,
    hasWaterMask: true,
    showReflectiveOcean: true,
    showOceanWaves: true,
    applyHydroFlowAdvection,
    enableLighting: true,
    dynamicAtmosphereLighting: true,
    dynamicAtmosphereLightingFromSun: false,
    showGroundAtmosphere: true,
    perFragmentGroundAtmosphere: false,
    hasVertexNormals: false,
    useWebMercatorProjection: false,
    enableFog: true,
    enableClippingPlanes: false,
    enableClippingPolygons: false,
    clippedByBoundaries: false,
    hasImageryLayerCutout: false,
    colorCorrect: false,
    highlightFillTile: false,
    colorToAlpha: false,
    hasGeodeticSurfaceNormals: false,
    hasExaggeration: false,
    showUndergroundColor: false,
    translucent: false,
    applyVectors: false,
    fogCompanionEnabled: false,
    groundAtmosphereCompanionEnabled: false,
    _skipFogCompanionPrewarm: true,
    _skipGroundAtmosphereCompanionPrewarm: true,
  };
  set.getShaderProgram(Object.assign(options, patch));
  assert.ok(captured, "the shader set compiled a program");
  return captured;
}

/** Evaluates one #if / #elif expression; throws on anything unrecognised. */
function evaluateCondition(expression, defines) {
  let text = expression
    .replace(/\/\/.*$/, "")
    .replace(/defined\s*\(\s*(\w+)\s*\)/g, (_, n) => (defines.has(n) ? 1 : 0))
    .replace(/defined\s+(\w+)/g, (_, n) => (defines.has(n) ? 1 : 0));
  text = text.replace(/\b[A-Za-z_]\w*\b/g, (name) => {
    const value = defines.get(name);
    return value === undefined || value === "" ? "0" : String(Number(value));
  });
  assert.match(
    text,
    /^[\s0-9.()!&|<>=+-]*$/,
    `unsupported preprocessor expression: ${expression}`,
  );
  // eslint-disable-next-line no-new-func
  return Boolean(Function(`"use strict"; return (${text});`)());
}

/** Applies the conditional directives and returns the lines that compile. */
function preprocess(source, defineList) {
  const defines = new Map();
  for (const entry of defineList) {
    const [name, ...value] = entry.trim().split(/\s+/);
    defines.set(name, value.join(" "));
  }
  const out = [];
  // Each frame: [parentActive, thisBranchActive, anyBranchTaken]
  const stack = [];
  const active = () => stack.every((f) => f.active);
  for (const line of source.replace(/\r\n/g, "\n").split("\n")) {
    const m = line.match(/^\s*#\s*(ifdef|ifndef|if|elif|else|endif)\b(.*)$/);
    if (!m) {
      if (active()) {
        const def = line.match(/^\s*#\s*define\s+(\w+)\s*(.*)$/);
        if (def) {
          defines.set(def[1], def[2].trim());
        }
        out.push(line);
      }
      continue;
    }
    const [, directive, rest] = m;
    if (directive === "ifdef" || directive === "ifndef" || directive === "if") {
      const parentActive = active();
      let value;
      if (directive === "ifdef") {
        value = defines.has(rest.trim().split(/\s+/)[0]);
      } else if (directive === "ifndef") {
        value = !defines.has(rest.trim().split(/\s+/)[0]);
      } else {
        value = parentActive ? evaluateCondition(rest, defines) : false;
      }
      stack.push({ active: value, taken: value });
    } else if (directive === "elif") {
      const frame = stack.at(-1);
      assert.ok(frame, "#elif without #if");
      stack.pop();
      const parentActive = active();
      stack.push(frame);
      const value =
        !frame.taken && parentActive && evaluateCondition(rest, defines);
      frame.active = value;
      frame.taken = frame.taken || value;
    } else if (directive === "else") {
      const frame = stack.at(-1);
      assert.ok(frame, "#else without #if");
      frame.active = !frame.taken;
      frame.taken = true;
    } else {
      assert.ok(stack.pop(), "#endif without #if");
    }
  }
  assert.equal(stack.length, 0, "unbalanced conditional directives");
  return out.join("\n");
}

const LIVE = await importShaderSet();
const CURRENT_FS = readFileSync(resolve(REPO_ROOT, GLOBE_FS_REL), "utf8");
const REFERENCE_FS = execFileSync(
  "git",
  ["show", `${REFERENCE_COMMIT}:${GLOBE_FS_REL}`],
  { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
);

function assertFlowOffIsReferenceText(ns) {
  const defines = waterMaskPageDefines(ns, false);
  assert.ok(
    defines.includes("SHOW_OCEAN_WAVES"),
    "a water-mask page with waves",
  );
  assert.equal(
    preprocess(CURRENT_FS, defines),
    preprocess(REFERENCE_FS, defines),
    "flow advection off: the preprocessed GlobeFS text is the reference text",
  );
}

function assertFlowOnCompilesHydroFlow(ns) {
  const defines = waterMaskPageDefines(ns, true);
  const text = preprocess(CURRENT_FS, defines);
  assert.notEqual(text, preprocess(REFERENCE_FS, defines));
  for (const needle of [
    "uniform sampler2D u_hydroFlowClipmap;",
    "vec4 sampleHydroFlowClipmap(vec2 lonLatRad)",
    "vec4 hydroFlowCoast = sampleHydroFlowClipmap(hydroLonLat);",
    "textureCoordinates = flowFreeTextureCoordinates - flowUvShift;",
    "textureCoordinates = flowFreeTextureCoordinates - flowUvShift * 1.4;",
    "textureCoordinates = flowFreeTextureCoordinates;",
    "float wmCode = mod(wmByteG, 16.0);",
  ]) {
    assert.ok(text.includes(needle), `flow advection on compiles: ${needle}`);
  }
}

test("H1 flow advection off: a water-mask page compiles the reference GlobeFS text", () => {
  const defines = waterMaskPageDefines(LIVE, false);
  assert.equal(defines.includes("HYDRO_FLOW_ADVECTION"), false);
  assertFlowOffIsReferenceText(LIVE);
});

test("H2 flow advection on: HYDRO_FLOW_ADVECTION is pushed and the hydro-flow code compiles", () => {
  const defines = waterMaskPageDefines(LIVE, true);
  assert.equal(defines.includes("HYDRO_FLOW_ADVECTION"), true);
  assertFlowOnCompilesHydroFlow(LIVE);
});

test("H3 the define needs ocean waves: without them it is not pushed", () => {
  const defines = waterMaskPageDefines(LIVE, true, { showOceanWaves: false });
  assert.equal(defines.includes("SHOW_OCEAN_WAVES"), false);
  assert.equal(defines.includes("HYDRO_FLOW_ADVECTION"), false);
});

test("H4 the push is load-bearing in both directions", async () => {
  const neverPushed = await importShaderSet([
    swapInShaderSet(PUSH_ANCHOR, "", "hydro-flow-define-push-removed"),
  ]);
  assert.throws(
    () => assertFlowOnCompilesHydroFlow(neverPushed),
    assert.AssertionError,
  );
  const alwaysPushed = await importShaderSet([
    swapInShaderSet(
      PUSH_ANCHOR,
      PUSH_ANCHOR.replace(
        "if (applyHydroFlowAdvection)",
        "if (showOceanWaves)",
      ),
      "hydro-flow-define-push-unconditional",
    ),
  ]);
  assert.throws(
    () => assertFlowOffIsReferenceText(alwaysPushed),
    assert.AssertionError,
  );
});
