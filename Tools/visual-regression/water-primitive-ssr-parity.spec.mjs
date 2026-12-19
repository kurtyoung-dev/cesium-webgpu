// water-primitive-ssr-parity.spec.mjs — browser-free behavioural and inertness
// spec for primitive `Material.Water` (Flat + Lit), opaque water G-buffer MRT
// emission, `WebGPUSSREffect` presentation-format + `shader-f16` rebuild, and
// `Scene` SSR tunable declarations.
//
// @purpose Executes the shipped `PrimitiveMatWaterFlat` and `PrimitiveMatWaterLit` helpers via `wgsl-mini-eval` and Naga WASM, drives the real `WebGPUPrimitiveCommands`, `WebGPUSSREffect` and `Scene` constructor AST in Node, and proves every contract goes red under an unreachable-branch or pre-fix mutant.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/water-primitive-ssr-parity.spec.mjs
//
// WHAT IT PROVES:
//   A. `PrimitiveMatWaterFlat` reconstructs off-axis planetary cameras from
//      real `EncodedCartesian3` splits within <= 1.0 m altitude and <= 1e-4 deg
//      radial up-direction error in f32 (`__round: Math.fround`), drops the
//      unread `viewDist` varying, and validates both Flat and Lit preprocessed
//      WGSL variants through Naga WASM.
//   B. Both Water shaders sample the 4 `czm_getWaterNoise` octaves with
//      `fract(...)` at mip level 0.0 clamped inside `[0.5/dims, 1 - 0.5/dims]`,
//      read `specularMapTexture` at level 0.0 with half-texel clamp (no `fract`
//      wrap), and apply `Water.glsl:33`'s `specularMapValue` wave-normal fade.
//   C. `PrimitiveMatWaterLit` preserves WebGL `czm_phong` lighting by default
//      (`sunHorizonGate == 0.0` in the 64-byte `Material.Water` UBO), gates
//      horizon-clamped sun shading behind `sunHorizonGate > 0.0`, and packs
//      SSR-eligible roughness (< 0.6) on water and SSR-rejected roughness
//      (> 0.6) on masked land.
//   D. `WebGPUPrimitiveCommands` selects `fragmentMainMrt` + `emitsGBuffer: true`
//      exclusively for opaque `matWaterLit` when `isSceneFBMrtMode()` and
//      attachment demand allow it, selects `fragmentMain` + `emitsGBuffer: false`
//      for translucent, depth-fail, non-water lit materials, single-target passes
//      and demand-suppressed passes without touching `ShaderDefine.CAPTURE_MODE`,
//      keeps the default `clamp-to-edge` sampler, and preserves material/texture
//      bind groups across pipeline rebuilds.
//   E. `WebGPUSSREffect.executeSSR` targets `context.presentationFormat` (even
//      when `scenePipelineFormat === "rgba16float"` on an SDR `"bgra8unorm"`
//      swapchain), rebuilds its render pipeline on `presentationFormat` and real
//      `context.useShaderF16 && context.hasFeature("shader-f16")` transitions
//      while preserving layout/sampler/UBO allocations, and carries no test-only
//      `supportsShaderF16` hook.
//   F. `Scene.js` declares and initializes all five SSR tunables with the exact
//      defaults `executeSSR` uploads (`200.0`, `0.5`, `96`, `2.0`, `0.5`).
//   M. Inertness mutants make each clause unreachable or restore the rejected
//      formula on a copy of the source and require `assert.AssertionError`.

import {
  Cartesian3,
  Ellipsoid,
  EncodedCartesian3,
  Math as CesiumMath,
  Matrix4,
} from "@cesium/core";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import {
  engineShaderPath,
  readEngineShader,
} from "./lib/engine-shader-source.mjs";
import { bundle, scanImports, stem } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import {
  compileFunction,
  stripComments,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";

enableEngineTsResolution();

const { preprocess: preprocessShaderSource } =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUShaderPreprocessor.ts");
const { ShaderDefine } =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUShaderDefines.ts");
const { substituteClusteredLightingGroup } =
  await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUClusteredLightingBGL.ts");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const ENGINE_SOURCE = path.join(ROOT, "packages", "engine", "Source");
const CORE_DIR = path.join(ENGINE_SOURCE, "Core");
const COMMANDS_PATH = path.join(
  ENGINE_SOURCE,
  "Renderer",
  "WebGPU",
  "WebGPUPrimitiveCommands.ts",
);
const SSR_EFFECT_PATH = path.join(
  ENGINE_SOURCE,
  "Renderer",
  "WebGPU",
  "WebGPUSSREffect.ts",
);
const SHADERS_PATH = path.join(
  ENGINE_SOURCE,
  "Renderer",
  "WebGPU",
  "WebGPUPrimitiveShaders.js",
);
const SCENE_PATH = path.join(ENGINE_SOURCE, "Scene", "Scene.js");
const MATERIAL_PATH = path.join(ENGINE_SOURCE, "Scene", "Material.js");

await initNaga({
  module_or_path: fs.readFileSync(
    path.join(
      ROOT,
      "Tools",
      "shader-pipeline",
      "naga-wasm-tools",
      "naga_wasm_tools_bg.wasm",
    ),
  ),
});

const FLAT_WGSL = readEngineShader(
  "Shaders/WebGPU/Primitive/PrimitiveMatWaterFlat.wgsl",
);
const LIT_WGSL = readEngineShader(
  "Shaders/WebGPU/Primitive/PrimitiveMatWaterLit.wgsl",
);
const WATER_GLSL = readEngineShader("Shaders/Materials/Water.glsl");

function installWebGPUGlobals() {
  globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  globalThis.GPUBufferUsage ??= {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
  };
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
  globalThis.HTMLCanvasElement ??= class HTMLCanvasElement {};
  globalThis.HTMLImageElement ??= class HTMLImageElement {};
  globalThis.HTMLVideoElement ??= class HTMLVideoElement {};
  globalThis.ImageBitmap ??= class ImageBitmap {};
  globalThis.OffscreenCanvas ??= class OffscreenCanvas {};
  if (!globalThis.navigator?.gpu) {
    Object.defineProperty(globalThis, "navigator", {
      value: { gpu: { getPreferredCanvasFormat: () => "bgra8unorm" } },
      configurable: true,
      writable: true,
    });
  }
}

installWebGPUGlobals();

function readLF(filePath) {
  return fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
}

function replaceOnce(source, anchor, replacement) {
  const occurrences = source.split(anchor).length - 1;
  assert.equal(
    occurrences,
    1,
    `expected anchor once, found ${occurrences}: ${anchor.slice(0, 80)}`,
  );
  return source.replace(anchor, () => replacement);
}

// ── Generated shader modules without a build ────────────────────────────────
//
// The engine imports each shader as `import X from ".../Shaders/<path>.js"`,
// a module `gulp build` generates from the tracked `<path>.wgsl` (or `.glsl`)
// and that is ignored by git, so a never-built tree has none. The generated
// module's default export is the source text, byte for byte after LF
// normalisation, so every bundle below hands the stub bundler that text as an
// explicit stub source for the generated specifier, read through the kit's
// shader reader. The bundle is the same on a built tree: it never loads the
// generated file.

const WEBGPU_DIR = path.join(ENGINE_SOURCE, "Renderer", "WebGPU");

// Stub sources for the generated shader modules the given engine files import.
// `only` keeps the modules whose basename is in the list (the ones a bundle
// holds real); every other shader import stays the bundler's inert stub.
function generatedShaderStubs(files, { only } = {}) {
  const stubs = {};
  for (const file of files) {
    for (const specifier of scanImports(readLF(file)).keys()) {
      if (!specifier.startsWith(".") || !specifier.endsWith(".js")) {
        continue;
      }
      const resolved = path.resolve(path.dirname(file), specifier);
      const relative = path
        .relative(ENGINE_SOURCE, resolved)
        .split(path.sep)
        .join("/");
      if (
        !relative.startsWith("Shaders/") ||
        (only && !only.some((entry) => stem(entry) === stem(specifier)))
      ) {
        continue;
      }
      const base = relative.slice(0, -".js".length);
      const kind = ["wgsl", "glsl"].find((extension) =>
        fs.existsSync(engineShaderPath(`${base}.${extension}`)),
      );
      assert.ok(kind, `no tracked shader source behind ${specifier}`);
      stubs[specifier] =
        `export default ${JSON.stringify(readEngineShader(`${base}.${kind}`))};`;
    }
  }
  return stubs;
}

// The entry plus every `Renderer/WebGPU` module a bundle keeps real: the files
// whose imports can name a generated shader module.
function realBundleFiles(entryPath, real) {
  const files = [entryPath];
  for (const name of fs.readdirSync(WEBGPU_DIR)) {
    if (real.some((entry) => stem(entry) === stem(name))) {
      files.push(path.join(WEBGPU_DIR, name));
    }
  }
  return files;
}

// `bundle` from the stub bundler, with the real shader text behind every
// generated shader module the bundle keeps real.
function bundleWithShaders(options) {
  return bundle({
    ...options,
    stubSources: generatedShaderStubs(
      realBundleFiles(options.path, options.real),
      { only: options.real },
    ),
  });
}

const SSR_REAL = [
  "WebGPUBindGroupLayoutHelpers",
  "WebGPULogDepth",
  "WebGPUPostProcessF16Templates",
  "WebGPUShaderModuleCache",
  "WebGPUShaderPreprocessor",
  "WebGPUShaderDefines",
  "WebGPUWgslIncludeChunks",
  "ScreenSpaceReflections",
];

const ClusteredLightingChunk = readEngineShader(
  "Shaders/WebGPU/chunks/structs/ClusteredLighting.wgsl",
);

// `getShaderSource` from the real `WebGPUPrimitiveShaders` over every shader
// module it imports.
const { getShaderSource } = await bundle({
  path: SHADERS_PATH,
  source: readLF(SHADERS_PATH),
  real: ["defined"],
  realDir: CORE_DIR,
  label: "primitive-shaders",
  stubSources: generatedShaderStubs([SHADERS_PATH]),
});

// The real `WebGPUSSREffect`, with only its layout helpers, shader module
// cache and log-depth predicate real around it.
const ssrModule = await bundleWithShaders({
  path: SSR_EFFECT_PATH,
  source: readLF(SSR_EFFECT_PATH),
  real: SSR_REAL,
  label: "ssr-effect",
});

// Component-wise WGSL `fract` and `mix` helpers for `wgsl-mini-eval` `__functions`.
function wgslFractScalar(v) {
  const f = Math.fround(v);
  return Math.fround(f - Math.floor(f));
}

function wgslFract(v) {
  if (typeof v === "number") {
    return wgslFractScalar(v);
  }
  return vec2(wgslFractScalar(v.x), wgslFractScalar(v.y));
}

function wgslMix(a, b, t) {
  if (typeof a === "number" && typeof b === "number") {
    return Math.fround(a + (b - a) * t);
  }
  const weight = typeof t === "number" ? { x: t, y: t, z: t } : t;
  return vec(
    Math.fround(a.x + (b.x - a.x) * weight.x),
    Math.fround(a.y + (b.y - a.y) * weight.y),
    Math.fround(a.z + (b.z - a.z) * weight.z),
  );
}

// ── Group A helpers: off-axis EncodedCartesian3 camera evaluation ───────────

function buildPlanetaryCameraSamples() {
  const samples = [
    // Named diagnostic views from REVIEW_CELDUIN_W1C F2.
    { lonDeg: -79.9959, latDeg: 40.4406, heightM: 300.0 },
    { lonDeg: 120.0, latDeg: -30.0, heightM: 400000.0 },
    { lonDeg: 0.0, latDeg: 0.0, heightM: 15.0 },
    { lonDeg: 179.95, latDeg: 66.5, heightM: 12500.0 },
    { lonDeg: -45.25, latDeg: -72.1, heightM: 850000.0 },
  ];
  let seed = 0x5f3759df;
  const nextUnit = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < 512; i += 1) {
    samples.push({
      lonDeg: nextUnit() * 360.0 - 180.0,
      latDeg: nextUnit() * 178.0 - 89.0,
      heightM: nextUnit() * 900000.0 + 1.0,
    });
  }
  return samples;
}

function checkCameraUpAndAltitudeLaw(flatShaderText) {
  const evalFn = compileFunction(
    stripComments(flatShaderText),
    "computeCameraUpAndAltitude",
    { __round: Math.fround },
  );
  const innerRadius = 6356752.314245179;
  const innerRadiusF32 = Math.fround(innerRadius);
  const encoded = new EncodedCartesian3();
  const samples = buildPlanetaryCameraSamples();

  for (const s of samples) {
    const pos = Cartesian3.fromDegrees(
      s.lonDeg,
      s.latDeg,
      s.heightM,
      Ellipsoid.WGS84,
    );
    EncodedCartesian3.fromCartesian(pos, encoded);

    const exactLen = Cartesian3.magnitude(pos);
    const exactAlt = Math.max(0.0, exactLen - innerRadiusF32);
    const exactUp = Cartesian3.normalize(pos, new Cartesian3());

    const out = evalFn(
      vec(
        Math.fround(encoded.high.x),
        Math.fround(encoded.high.y),
        Math.fround(encoded.high.z),
      ),
      vec(
        Math.fround(encoded.low.x),
        Math.fround(encoded.low.y),
        Math.fround(encoded.low.z),
      ),
      innerRadiusF32,
    );

    const altErr = Math.abs(out.w - exactAlt);
    const outUp = new Cartesian3(out.x, out.y, out.z);
    const crossMag = Cartesian3.magnitude(
      Cartesian3.cross(outUp, exactUp, new Cartesian3()),
    );
    const dotUp = Cartesian3.dot(outUp, exactUp);
    const angleDeg = CesiumMath.toDegrees(Math.atan2(crossMag, dotUp));

    assert.ok(
      altErr <= 1.0,
      `off-axis camera (${s.latDeg.toFixed(2)}, ${s.lonDeg.toFixed(2)}, ${s.heightM.toFixed(0)} m) altitude error ${altErr.toFixed(3)} m exceeds 1.0 m`,
    );
    assert.ok(
      angleDeg <= 1.0e-4,
      `off-axis camera (${s.latDeg.toFixed(2)}, ${s.lonDeg.toFixed(2)}) up-direction error ${angleDeg.toExponential(3)} deg exceeds 1e-4 deg`,
    );
  }
}

// ── Group B helpers: classicWaterNoiseTap + Water.glsl:33 normal law ────────

function compileWaterSamplingSuite(shaderText) {
  const cleanSrc = stripComments(shaderText);
  const clampFn = compileFunction(cleanSrc, "clampWaterTexCoord", {
    __round: Math.fround,
  });
  const normalFn = compileFunction(cleanSrc, "computeWaterTangentNormal", {
    __round: Math.fround,
    __functions: { mix: wgslMix },
  });

  return {
    evalNoise(uv, time, dims = [256, 256]) {
      const taps = [];
      const fns = {
        fract: wgslFract,
        mix: wgslMix,
        textureDimensions: () => vec2(dims[0], dims[1]),
        clampWaterTexCoord: (coord, texDims) => clampFn(coord, texDims),
        textureSampleLevel: (_tex, _samp, coord, lod) => {
          taps.push({ u: coord.x, v: coord.y, lod });
          return vec4(
            Math.fround(0.25 + 0.5 * coord.x),
            Math.fround(0.35 + 0.4 * coord.y),
            Math.fround(0.85),
            1.0,
          );
        },
      };
      const tapFn = compileFunction(cleanSrc, "classicWaterNoiseTap", {
        __round: Math.fround,
        __functions: fns,
        normalMapTexture: "normalTex",
        textureSampler: "samp",
      });
      fns.classicWaterNoiseTap = (coord) => tapFn(coord);
      const noiseFn = compileFunction(cleanSrc, "classicWaterNoise", {
        __round: Math.fround,
        __functions: fns,
      });
      const value = noiseFn(
        vec2(Math.fround(uv[0]), Math.fround(uv[1])),
        Math.fround(time),
      );
      return { value, taps };
    },
    evalMask(uv, dims = [128, 64]) {
      const taps = [];
      const fns = {
        textureDimensions: () => vec2(dims[0], dims[1]),
        clampWaterTexCoord: (coord, texDims) => clampFn(coord, texDims),
        textureSampleLevel: (_tex, _samp, coord, lod) => {
          taps.push({ u: coord.x, v: coord.y, lod });
          return vec4(coord.x, 0.0, 0.0, 1.0);
        },
      };
      const maskFn = compileFunction(cleanSrc, "sampleWaterSpecularMask", {
        __round: Math.fround,
        __functions: fns,
        specularMapTexture: "specTex",
        textureSampler: "samp",
      });
      const value = maskFn(vec2(Math.fround(uv[0]), Math.fround(uv[1])));
      return { value, taps };
    },
    evalNormal(rawNoise, amplitude, fade, specularMapValue) {
      return normalFn(
        vec(
          Math.fround(rawNoise[0]),
          Math.fround(rawNoise[1]),
          Math.fround(rawNoise[2]),
        ),
        Math.fround(amplitude),
        Math.fround(fade),
        Math.fround(specularMapValue),
      );
    },
  };
}

function glslWaterNormalReference(rawNoise, amplitude, fade, specularMapValue) {
  if (amplitude <= 0.0) {
    return { x: 0.0, y: 0.0, z: 1.0 };
  }
  const nx = (rawNoise[0] / Math.max(fade, 1.0)) * specularMapValue;
  const ny = (rawNoise[1] / Math.max(fade, 1.0)) * specularMapValue;
  const nz =
    50.0 * (1.0 - specularMapValue) +
    (rawNoise[2] / amplitude) * specularMapValue;
  const len = Math.hypot(nx, ny, nz);
  return { x: nx / len, y: ny / len, z: nz / len };
}

// Tap coordinates `czm_getWaterNoise` (getWaterNoise.glsl) reads at angle 0,
// after the sampler's half-texel clamp. Written from the GLSL, not the WGSL.
function glslWaterNoiseTapReference(uv, time, dims) {
  const fract = (x) => x - Math.floor(x);
  const octaves = [
    { scale: [103.0, 103.0], dir: [1.0 / 17.0, 0.0], offset: 0.0 },
    { scale: [107.0, 107.0], dir: [-1.0 / 29.0, 0.0], offset: 0.23 },
    { scale: [897.0, 983.0], dir: [1.0 / 101.0, 1.0 / 59.0], offset: 0.51 },
    { scale: [991.0, 877.0], dir: [-1.0 / 109.0, -1.0 / 57.0], offset: 0.71 },
  ];
  const half = [0.5 / dims[0], 0.5 / dims[1]];
  return octaves.map((o) => {
    const u = fract(uv[0] / o.scale[0] + time * o.dir[0] + o.offset);
    const v = fract(uv[1] / o.scale[1] + time * o.dir[1] + o.offset);
    return {
      u: Math.min(Math.max(u, half[0]), 1.0 - half[0]),
      v: Math.min(Math.max(v, half[1]), 1.0 - half[1]),
    };
  });
}

function checkWaterSamplingAndNormalLaw(shaderText, label) {
  const suite = compileWaterSamplingSuite(shaderText);
  const dims = [256, 128];
  const minU = 0.5 / dims[0];
  const maxU = 1.0 - minU;
  const minV = 0.5 / dims[1];
  const maxV = 1.0 - minV;

  // Coordinates far outside one texture repeat (and negative ones) must wrap
  // through `fract` exactly as the GLSL does; a clamp in place of the wrap
  // collapses every octave onto an edge texel.
  for (const [uv, time] of [
    [[1234.5, 4321.25], 3.7],
    [[-77.25, 250.5], 11.0],
    [[5.0e4, -3.0e4], 0.0],
    [[321.0, 654.0], 120.0],
  ]) {
    const { taps: farTaps } = suite.evalNoise(uv, time, dims);
    const expected = glslWaterNoiseTapReference(uv, time, dims);
    assert.equal(farTaps.length, 4, `${label}: expected 4 octave taps`);
    for (let i = 0; i < 4; i++) {
      assert.ok(
        Math.abs(farTaps[i].u - expected[i].u) <= 5.0e-4 &&
          Math.abs(farTaps[i].v - expected[i].v) <= 5.0e-4,
        `${label}: octave ${i} tap (${farTaps[i].u}, ${farTaps[i].v}) at uv=${uv} t=${time} must match the GLSL wrapped tap (${expected[i].u}, ${expected[i].v})`,
      );
    }
  }

  // Border-straddling coordinates: octave 0 lands exactly at 0.0 when uv=0, time=0.
  const { taps } = suite.evalNoise([0.0, 103.0 * 0.999999], 0.0, dims);
  assert.equal(taps.length, 4, `${label}: expected 4 water-noise octave taps`);
  for (const tap of taps) {
    assert.equal(tap.lod, 0.0, `${label}: water noise tap must sample mip 0.0`);
    assert.ok(
      tap.u >= minU - 1.0e-7 && tap.u <= maxU + 1.0e-7,
      `${label}: tap.u=${tap.u} escaped half-texel clamp [${minU}, ${maxU}]`,
    );
    assert.ok(
      tap.v >= minV - 1.0e-7 && tap.v <= maxV + 1.0e-7,
      `${label}: tap.v=${tap.v} escaped half-texel clamp [${minV}, ${maxV}]`,
    );
  }

  // Specular mask at st = (1.0, 0.0) must clamp to (1 - halfTexel, halfTexel), NOT fract-wrap to 0.
  const maskHi = suite.evalMask([1.0, 0.0], dims);
  assert.equal(maskHi.taps.length, 1);
  assert.equal(maskHi.taps[0].lod, 0.0);
  assert.ok(
    Math.abs(maskHi.taps[0].u - maxU) <= 1.0e-6,
    `${label}: specular mask u=1.0 must clamp to ${maxU}, got ${maskHi.taps[0].u}`,
  );
  assert.ok(
    Math.abs(maskHi.taps[0].v - minV) <= 1.0e-6,
    `${label}: specular mask v=0.0 must clamp to ${minV}, got ${maskHi.taps[0].v}`,
  );

  // Land texel (`specularMapValue == 0.0`): `Water.glsl:33` fades wave slope to flat (0, 0, 1).
  const landNormal = suite.evalNormal([0.65, -0.55, 0.4], 0.25, 1.0, 0.0);
  assert.ok(
    Math.abs(landNormal.x) <= 1.0e-6 &&
      Math.abs(landNormal.y) <= 1.0e-6 &&
      Math.abs(landNormal.z - 1.0) <= 1.0e-6,
    `${label}: masked non-water normal must fade to (0,0,1), got (${landNormal.x}, ${landNormal.y}, ${landNormal.z})`,
  );

  // Open water (`specularMapValue == 1.0`) and shoreline (`0.35`) match `Water.glsl:27-35`.
  for (const mask of [1.0, 0.35]) {
    const actual = suite.evalNormal([0.42, -0.31, 0.78], 0.2, 2.5, mask);
    const ref = glslWaterNormalReference([0.42, -0.31, 0.78], 0.2, 2.5, mask);
    assert.ok(
      Math.hypot(actual.x - ref.x, actual.y - ref.y, actual.z - ref.z) <=
        1.0e-5,
      `${label}: tangent normal diverged from Water.glsl at mask=${mask}`,
    );
  }

  // Zero amplitude stays finite (0, 0, 1).
  const zeroAmp = suite.evalNormal([0.5, 0.5, 0.5], 0.0, 1.0, 1.0);
  assert.ok(
    Number.isFinite(zeroAmp.x) &&
      Number.isFinite(zeroAmp.y) &&
      Math.abs(zeroAmp.z - 1.0) <= 1.0e-6,
  );
}

// ── Group C helpers: czm_phong lighting parity + sunHorizonGate ─────────────

function checkWaterLightingLaw(litShaderText) {
  const cleanSrc = stripComments(litShaderText);
  const lightFn = compileFunction(cleanSrc, "computeWaterLightingTerms", {
    __round: Math.fround,
    __functions: { mix: wgslMix },
  });
  const packFn = compileFunction(cleanSrc, "packWaterNormalRoughness", {
    __round: Math.fround,
    __functions: { mix: wgslMix },
  });

  const geomN = vec(0.0, 0.0, 1.0);
  const pertN = (() => {
    const l = Math.hypot(0.15, 0.25, 0.956556);
    return vec(
      Math.fround(0.15 / l),
      Math.fround(0.25 / l),
      Math.fround(0.956556 / l),
    );
  })();
  const viewDir = vec(0.0, 0.0, 1.0);
  const nightSun = (() => {
    const l = Math.hypot(0.3, 0.2, -0.932738);
    return vec(
      Math.fround(0.3 / l),
      Math.fround(0.2 / l),
      Math.fround(-0.932738 / l),
    );
  })();
  const daySun = (() => {
    const l = Math.hypot(0.2, 0.3, 0.932738);
    return vec(
      Math.fround(0.2 / l),
      Math.fround(0.3 / l),
      Math.fround(0.932738 / l),
    );
  })();

  const expectedPhongDiffuse = Math.fround(
    0.5 * (Math.max(pertN.z, 0.0) + Math.max(pertN.y, 0.0)),
  );

  // Default (`sunHorizonGate = 0.0`) must match HEAD / WebGL `czm_phong` at both day and night.
  for (const sun of [daySun, nightSun]) {
    const out = lightFn(geomN, pertN, sun, viewDir, Math.fround(0.8), 0.0);
    assert.equal(out.x, 0.5, "default water ambient must equal czm_phong 0.5");
    assert.ok(
      Math.abs(out.y - expectedPhongDiffuse) <= 1.0e-6,
      `default water diffuse ${out.y} diverged from czm_phong ${expectedPhongDiffuse}`,
    );
  }

  // Opt-in (`sunHorizonGate = 1.0`) clamps direct sun diffuse + specular to 0 below the horizon.
  const nightGated = lightFn(
    geomN,
    pertN,
    nightSun,
    viewDir,
    Math.fround(0.8),
    1.0,
  );
  assert.equal(nightGated.y, 0.0, "opted-in night sun diffuse must be 0");
  assert.equal(nightGated.z, 0.0, "opted-in night sun specular must be 0");

  const dayGated = lightFn(
    geomN,
    pertN,
    daySun,
    viewDir,
    Math.fround(0.8),
    1.0,
  );
  assert.ok(
    dayGated.y > 0.3 && dayGated.z > 0.0,
    "opted-in daytime sun diffuse and specular must be positive",
  );

  // Packed G-buffer roughness: < 0.6 on water (`waterMask = 1`), > 0.6 on masked land (`waterMask = 0`).
  const waterPacked = packFn(pertN, 1.0, 1.0);
  const landPacked = packFn(pertN, 1.0, 0.0);
  assert.ok(
    waterPacked.w >= Math.fround(0.08) && waterPacked.w < 0.6,
    `water G-buffer roughness ${waterPacked.w} must be < 0.6 for SSR`,
  );
  assert.ok(
    landPacked.w > 0.6,
    `masked-out land roughness ${landPacked.w} must exceed SSR's 0.6 cutoff`,
  );
}

// ── Group D helpers: real WebGPUPrimitiveCommands pipeline & bind-group rig ─

const COMMANDS_REAL = [
  "defined",
  "WebGPUBindGroupLayoutHelpers",
  "WebGPUPrimitiveShaders",
  "WebGPUPrimitiveVertexLayouts",
  "WebGPUPrimitiveShaderTemplates",
  "WebGPUSceneFBTargetHelpers",
  "WebGPUPrimitiveWaterMrt",
  // Shader modules, layouts and pipelines are built through the per-device
  // primitive pipeline cache, which calls the device on a miss; its key reads
  // the depth-stencil state, which the scene depth configuration resolves.
  "WebGPUPrimitivePipelineCache",
  "WebGPUDepthConfig",
  "WebGPUShaderPreprocessor",
  "WebGPUShaderDefines",
  "WebGPUShaderModule",
  "WebGPUTexture",
  "RenderStateToPipelineVariant",
  "WebGPUPrimitiveMaterialTextureSource",
  "WebGPUPrimitiveCameraQuaternion",
  "WebGPUClusteredLightingBGL",
  "ClusteredLighting",
  "PrimitiveMatWaterLit",
  "PrimitiveMatWaterFlat",
  "PrimitiveMatImageLit",
  "csm_samplePointShadow",
  "csm_polylineCommon",
  "Pass",
  "SceneMode",
  "ShadowMode",
];

function makeRecordingMaterialDevice() {
  const record = {
    samplers: [],
    pipelines: [],
    shaderModules: [],
    bindGroups: [],
  };
  const device = {
    createBindGroupLayout: (descriptor) => ({
      label: descriptor.label,
      entries: descriptor.entries ?? [],
    }),
    createBindGroup(descriptor) {
      const bg = {
        label: descriptor.label,
        layout: descriptor.layout,
        entries: descriptor.entries ?? [],
      };
      record.bindGroups.push(bg);
      return bg;
    },
    createBuffer: (descriptor) => ({
      label: descriptor.label,
      size: descriptor.size,
      destroy() {},
    }),
    createSampler(descriptor = {}) {
      record.samplers.push(descriptor);
      return { descriptor };
    },
    createPipelineLayout: (descriptor) => ({
      bindGroupLayouts: descriptor.bindGroupLayouts,
    }),
    createShaderModule(descriptor) {
      const mod = { label: descriptor.label, code: descriptor.code };
      record.shaderModules.push(mod);
      return mod;
    },
    createRenderPipeline(descriptor) {
      const entry = {
        label: descriptor.label,
        entryPoint: descriptor.fragment?.entryPoint,
        targets: descriptor.fragment?.targets,
      };
      record.pipelines.push(entry);
      return entry;
    },
    createTexture: (descriptor) => ({
      label: descriptor.label,
      createView: () => ({ view: descriptor.label }),
      destroy() {},
    }),
    queue: {
      writeBuffer() {},
      writeTexture() {},
    },
  };
  return { device, record };
}

function makeWaterPrimitiveFixture({ withDepthFail = false } = {}) {
  const vertexCount = 3;
  const geom = {
    attributes: {
      position3DHigh: {
        values: new Float32Array(vertexCount * 3),
        componentsPerAttribute: 3,
      },
      position3DLow: {
        values: new Float32Array(vertexCount * 3),
        componentsPerAttribute: 3,
      },
      normal: {
        values: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        componentsPerAttribute: 3,
      },
      st: {
        values: new Float32Array([0, 0, 1, 0, 0, 1]),
        componentsPerAttribute: 2,
      },
    },
    indices: new Uint16Array([0, 1, 2]),
    primitiveType: 4,
  };
  const primitive = {
    _geometries: [geom],
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    _allowPicking: false,
    _pickIds: [],
  };
  if (withDepthFail) {
    primitive._depthFailAppearance = { flat: false, closed: false };
    primitive._depthFailMaterial = {
      type: "Water",
      uniforms: {},
      _uniformBuffer: { gpuData: new Float32Array(16), isDirty: true },
    };
  }
  return primitive;
}

function checkMaterialWaterMrtAndBindGroups(commandsMod, fbHelpersMod) {
  try {
    fbHelpersMod.setSceneFBMrtMode(true);
    const { device, record } = makeRecordingMaterialDevice();
    const context = {
      device,
      scenePipelineFormat: "rgba16float",
      pickPipelineFormat: "rgba8unorm",
      _scenePipelineFormatGeneration: 0,
      _attachmentDemand: { gbufferDemanded: true },
      uniformState: {
        view: Matrix4.clone(Matrix4.IDENTITY),
        projection: Matrix4.clone(Matrix4.IDENTITY),
      },
    };
    const frameState = {
      context,
      camera: { positionWC: new Cartesian3(6378137.0, 0.0, 0.0) },
      mode: 3,
      frameNumber: 1,
    };
    const waterMaterial = {
      type: "Water",
      uniforms: {},
      _uniformBuffer: { gpuData: new Float32Array(16), isDirty: false },
    };

    // 1. Opaque `matWaterLit` + depth-fail twin in MRT mode.
    const opaquePrim = makeWaterPrimitiveFixture({ withDepthFail: true });
    commandsMod.createWebGPUMaterialCommands(
      opaquePrim,
      { flat: false, closed: false },
      waterMaterial,
      false,
      false,
      [],
      [],
      frameState,
    );
    assert.equal(record.pipelines.length, 2);
    const [mainPipe, dfPipe] = record.pipelines;
    assert.equal(mainPipe.entryPoint, "fragmentMainMrt");
    assert.equal(mainPipe.targets.length, 2);
    assert.equal(mainPipe.targets[1].format, "rgba16float");
    assert.equal(mainPipe.targets[1].writeMask, 0xf);

    assert.equal(dfPipe.entryPoint, "fragmentMain");
    assert.equal(dfPipe.targets.length, 2);
    assert.equal(dfPipe.targets[1].writeMask, 0);

    // Default sampler on Water stays `clamp-to-edge`, never `repeat` (W1C-F4).
    assert.ok(record.samplers.length >= 1);
    for (const samp of record.samplers) {
      assert.notEqual(samp.addressModeU, "repeat");
      assert.notEqual(samp.addressModeV, "repeat");
    }

    // Bind-group preservation across pipeline format-generation rebuild (W1C-F6).
    const matBgBefore = opaquePrim._webgpuCache.materialBindGroup;
    const texBgBefore = opaquePrim._webgpuCache.textureBindGroup;
    assert.ok(matBgBefore && texBgBefore);
    context._scenePipelineFormatGeneration = 1;
    commandsMod.createWebGPUMaterialCommands(
      opaquePrim,
      { flat: false, closed: false },
      waterMaterial,
      false,
      false,
      [],
      [],
      frameState,
    );
    assert.equal(record.pipelines.length, 4, "main + depthFail rebuilt");
    assert.equal(
      opaquePrim._webgpuCache.materialBindGroup,
      matBgBefore,
      "materialBindGroup must survive pipeline rebuild without re-allocation",
    );
    assert.equal(
      opaquePrim._webgpuCache.textureBindGroup,
      texBgBefore,
      "textureBindGroup must survive pipeline rebuild without re-upload",
    );

    // 2. Translucent `matWaterLit` binds `fragmentMain` with slot-1 writeMask 0.
    const transPrim = makeWaterPrimitiveFixture();
    commandsMod.createWebGPUMaterialCommands(
      transPrim,
      { flat: false, closed: false },
      waterMaterial,
      true,
      false,
      [],
      [],
      frameState,
    );
    const transPipe = record.pipelines.at(-1);
    assert.equal(transPipe.entryPoint, "fragmentMain");
    assert.equal(transPipe.targets.length, 2);
    assert.equal(transPipe.targets[1].writeMask, 0);

    // 3. Non-water lit material (`Image`) keeps `fragmentMain` and writeMask 0 (DEF B6).
    const imagePrim = makeWaterPrimitiveFixture();
    commandsMod.createWebGPUMaterialCommands(
      imagePrim,
      { flat: false, closed: false },
      {
        type: "Image",
        uniforms: {},
        _uniformBuffer: { gpuData: new Float32Array(8), isDirty: false },
      },
      false,
      false,
      [],
      [],
      frameState,
    );
    const imagePipe = record.pipelines.at(-1);
    assert.equal(imagePipe.entryPoint, "fragmentMain");
    assert.equal(imagePipe.targets[1].writeMask, 0);

    // 4. Demand suppression (`gbufferDemanded: false`) drops Water back to `fragmentMain` + writeMask 0.
    // Dropping demand rebuilds only the main pipeline (the depth-fail twin never
    // emits the G-buffer), so exactly one new pipeline record must appear.
    context._attachmentDemand = { gbufferDemanded: false };
    const pipelinesBeforeSuppression = record.pipelines.length;
    commandsMod.createWebGPUMaterialCommands(
      opaquePrim,
      { flat: false, closed: false },
      waterMaterial,
      false,
      false,
      [],
      [],
      frameState,
    );
    assert.equal(
      record.pipelines.length,
      pipelinesBeforeSuppression + 1,
      "dropping G-buffer demand rebuilds the main pipeline",
    );
    const suppressedPipe = record.pipelines.at(-1);
    assert.equal(suppressedPipe.entryPoint, "fragmentMain");
    assert.equal(suppressedPipe.targets.length, 2);
    assert.equal(suppressedPipe.targets[1].writeMask, 0);

    // 5. Single-target pass (`setSceneFBMrtMode(false)`) builds 1-target `fragmentMain` pipeline.
    context._attachmentDemand = { gbufferDemanded: true };
    fbHelpersMod.setSceneFBMrtMode(false);
    commandsMod.createWebGPUMaterialCommands(
      opaquePrim,
      { flat: false, closed: false },
      waterMaterial,
      false,
      false,
      [],
      [],
      frameState,
    );
    const singlePipe = record.pipelines.at(-2);
    const singleDfPipe = record.pipelines.at(-1);
    assert.equal(singlePipe.entryPoint, "fragmentMain");
    assert.equal(singlePipe.targets.length, 1);
    assert.equal(singleDfPipe.entryPoint, "fragmentMain");
    assert.equal(singleDfPipe.targets.length, 1);
  } finally {
    fbHelpersMod.setSceneFBMrtMode(true);
  }
}

// ── Group E helpers: WebGPUSSREffect presentationFormat & shader-f16 ────────

function makeSSRHarness() {
  const features = new Set();
  const created = {
    shaderModules: [],
    bindGroupLayouts: [],
    pipelineLayouts: [],
    pipelines: [],
    samplers: [],
    buffers: [],
    passes: [],
    uploads: [],
  };
  const device = {
    features,
    createShaderModule(desc) {
      created.shaderModules.push(desc);
      return { label: desc.label };
    },
    createBindGroupLayout(desc) {
      const bgl = { label: desc.label, entries: desc.entries };
      created.bindGroupLayouts.push(bgl);
      return bgl;
    },
    createPipelineLayout(desc) {
      const pl = { label: desc.label, bindGroupLayouts: desc.bindGroupLayouts };
      created.pipelineLayouts.push(pl);
      return pl;
    },
    createRenderPipeline(desc) {
      const p = {
        label: desc.label,
        layout: desc.layout,
        targetFormat: desc.fragment?.targets?.[0]?.format,
        shaderLabel: desc.fragment?.module?.label,
      };
      created.pipelines.push(p);
      return p;
    },
    createSampler(desc) {
      const s = { ...desc };
      created.samplers.push(s);
      return s;
    },
    createBuffer(desc) {
      const b = {
        ...desc,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      created.buffers.push(b);
      return b;
    },
    createTexture(desc) {
      return {
        ...desc,
        createView: () => ({ format: desc.format }),
        destroy() {},
      };
    },
    createBindGroup: (desc) => ({ ...desc }),
    createCommandEncoder: () => ({
      beginRenderPass(desc) {
        const passRec = {
          attachmentFormat: desc.colorAttachments?.[0]?.view?.format,
          pipeline: null,
        };
        created.passes.push(passRec);
        return {
          setPipeline(p) {
            passRec.pipeline = p;
          },
          setBindGroup() {},
          draw() {},
          end() {},
        };
      },
      finish: () => ({}),
    }),
    queue: {
      writeBuffer(_buf, _offset, data) {
        created.uploads.push(new Float32Array(data));
      },
      submit() {},
    },
  };

  let supportsHookTouched = false;
  const rawContext = {
    _device: device,
    _canvas: { width: 640, height: 360 },
    scenePipelineFormat: "rgba16float",
    presentationFormat: "bgra8unorm",
    useShaderF16: false,
    hasFeature: (name) => features.has(name),
    uniformState: {
      projection: new Float32Array(16),
      inverseProjection: new Float32Array(16),
    },
  };
  Object.defineProperty(rawContext, "supportsShaderF16", {
    get() {
      supportsHookTouched = true;
      return true;
    },
  });

  return {
    device,
    features,
    created,
    context: rawContext,
    wasSupportsHookTouched: () => supportsHookTouched,
  };
}

function checkSSREffectContract(ssrMod) {
  const { created, features, context, wasSupportsHookTouched } =
    makeSSRHarness();
  const frameState = { context, useLogDepth: false };
  const scene = {
    ssrMaxDistance: 200.0,
    ssrThickness: 0.5,
    ssrMaxSteps: 96,
    ssrStride: 2.0,
    ssrReflectionStrength: 0.5,
  };
  const colorView = { id: "color" };
  const depthView = { id: "depth" };
  const normalView = { id: "normal" };

  // Frame 1: HDR scene FB (`rgba16float`) on SDR swapchain (`bgra8unorm`).
  const sdrOut = { format: "bgra8unorm" };
  assert.equal(
    ssrMod.executeSSR(
      context,
      frameState,
      colorView,
      depthView,
      normalView,
      sdrOut,
      scene,
    ),
    true,
  );
  assert.equal(created.pipelines.length, 1);
  assert.equal(
    created.passes[0].pipeline.targetFormat,
    created.passes[0].attachmentFormat,
    "SSR pass pipeline target format must match its presentation-format attachment",
  );
  assert.equal(created.pipelines[0].targetFormat, "bgra8unorm");
  assert.equal(created.pipelines[0].shaderLabel, "SSR shader");

  // Frame 2: steady state reuses cached pipeline.
  ssrMod.executeSSR(
    context,
    frameState,
    colorView,
    depthView,
    normalView,
    sdrOut,
    scene,
  );
  assert.equal(created.pipelines.length, 1);

  // Frame 3: HDR canvas presentation (`rgba16float`) rebuilds pipeline, keeps BGL/PL/sampler/UBO.
  context.presentationFormat = "rgba16float";
  const hdrOut = { format: "rgba16float" };
  ssrMod.executeSSR(
    context,
    frameState,
    colorView,
    depthView,
    normalView,
    hdrOut,
    scene,
  );
  assert.equal(created.pipelines.length, 2);
  assert.equal(
    created.passes[2].pipeline.targetFormat,
    created.passes[2].attachmentFormat,
  );
  assert.equal(created.pipelines[1].targetFormat, "rgba16float");
  assert.equal(created.bindGroupLayouts.length, 1);
  assert.equal(created.pipelineLayouts.length, 1);
  assert.equal(created.samplers.length, 1);
  assert.equal(created.buffers.length, 1);

  // Frame 4: `useShaderF16 = true` without device `shader-f16` grant stays on f32.
  context.useShaderF16 = true;
  ssrMod.executeSSR(
    context,
    frameState,
    colorView,
    depthView,
    normalView,
    hdrOut,
    scene,
  );
  assert.equal(created.pipelines.length, 2);

  // Frame 5: device grants `shader-f16` -> real `useShaderF16 && hasFeature("shader-f16")` rebuilds f16.
  features.add("shader-f16");
  ssrMod.executeSSR(
    context,
    frameState,
    colorView,
    depthView,
    normalView,
    hdrOut,
    scene,
  );
  assert.equal(created.pipelines.length, 3);
  assert.equal(created.pipelines[2].shaderLabel, "SSR shader (f16)");
  assert.equal(created.bindGroupLayouts.length, 1);
  assert.equal(created.pipelineLayouts.length, 1);
  assert.equal(created.samplers.length, 1);
  assert.equal(created.buffers.length, 1);
  assert.equal(
    wasSupportsHookTouched(),
    false,
    "executeSSR must never read a test-only supportsShaderF16 property",
  );

  ssrMod.destroySSRResources(context);
  assert.equal(context._ssrCache, undefined);
}

// ── Group F helpers: Scene.js constructor AST execution ─────────────────────

function evaluateSceneSSRConstructorBlock(sceneSource) {
  const sf = ts.createSourceFile(
    "Scene.js",
    sceneSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const initBodies = [];
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === "Scene") {
      for (const member of stmt.members) {
        if (ts.isConstructorDeclaration(member) && member.body) {
          initBodies.push(member.body);
        } else if (
          ts.isMethodDeclaration(member) &&
          member.name.getText(sf) === "_initialize" &&
          member.body
        ) {
          initBodies.push(member.body);
        }
      }
    }
  }
  assert.equal(
    initBodies.length,
    2,
    "Scene constructor + _initialize not found",
  );

  // Extract every `this._enableSSR = ...` and `this.ssr* = ...` statement in initialization order.
  const ssrStatements = [];
  for (const body of initBodies) {
    for (const stmt of body.statements) {
      const text = stmt.getText(sf);
      if (
        /^\s*(?:if\s*\([^)]*\)\s*)?this\.(?:_enableSSR|ssr[A-Z]\w*)\s*=/.test(
          text,
        )
      ) {
        ssrStatements.push(text);
      }
    }
  }
  const receiver = {};
  vm.runInNewContext(
    `(function () {\n${ssrStatements.join("\n")}\n}).call(target);`,
    { target: receiver },
  );
  return receiver;
}

function checkSceneSSRTunables(sceneSource) {
  const scene = evaluateSceneSSRConstructorBlock(sceneSource);
  const expected = {
    _enableSSR: false,
    ssrMaxDistance: 200.0,
    ssrThickness: 0.5,
    ssrMaxSteps: 96,
    ssrStride: 2.0,
    ssrReflectionStrength: 0.5,
  };
  for (const [key, val] of Object.entries(expected)) {
    assert.equal(
      Object.hasOwn(scene, key),
      true,
      `Scene constructor must initialize ${key}`,
    );
    assert.equal(scene[key], val, `Scene#${key} default mismatch`);
  }

  // Feed the Scene-constructed defaults and a mutated override into `executeSSR`.
  const { created, context } = makeSSRHarness();
  const view = { format: "bgra8unorm" };
  ssrModule.executeSSR(
    context,
    { context, useLogDepth: false },
    view,
    view,
    view,
    view,
    scene,
  );
  const u0 = created.uploads[0];
  assert.equal(u0[36], 200.0);
  assert.equal(u0[37], 0.5);
  assert.equal(u0[38], 96.0);
  assert.equal(u0[39], 2.0);
  assert.equal(u0[42], 0.5);

  scene.ssrMaxDistance = 325.0;
  scene.ssrReflectionStrength = 0.75;
  ssrModule.executeSSR(
    context,
    { context, useLogDepth: false },
    view,
    view,
    view,
    view,
    scene,
  );
  const u1 = created.uploads[1];
  assert.equal(u1[36], 325.0);
  assert.equal(u1[42], 0.75);
}

// ── Tests ───────────────────────────────────────────────────────────────────

test("A1: PrimitiveMatWaterFlat and PrimitiveMatWaterLit validate through Naga WASM in hyperbolic and LOG_DEPTH variants", () => {
  const flatSource = getShaderSource("matWaterFlat");
  const litShaderSource = getShaderSource("matWaterLit");

  // The text validated below must be the tracked shader. The engine returns
  // PrimitiveMatWaterFlat.wgsl unchanged; for PrimitiveMatWaterLit it prepends
  // the csm_samplePointShadow chunk its marker asks for (injectChunks in
  // WebGPUPrimitiveShaders.js), so the tracked text must follow that chunk whole.
  // Naga accepts an empty module, so without this an empty stub would pass.
  const pointShadowChunk = readEngineShader(
    "Shaders/WebGPU/chunks/functions/csm_samplePointShadow.wgsl",
  );
  assert.equal(
    flatSource,
    FLAT_WGSL,
    "getShaderSource(matWaterFlat) is not the tracked PrimitiveMatWaterFlat.wgsl",
  );
  assert.equal(
    litShaderSource,
    `${pointShadowChunk}\n${LIT_WGSL}`,
    "getShaderSource(matWaterLit) is not csm_samplePointShadow followed by the tracked PrimitiveMatWaterLit.wgsl",
  );

  const litSource = `${substituteClusteredLightingGroup(
    ClusteredLightingChunk,
    3,
  )}\n${litShaderSource}`;

  for (const [label, src] of [
    ["PrimitiveMatWaterFlat", flatSource],
    ["PrimitiveMatWaterLit", litSource],
  ]) {
    for (const defines of [0, ShaderDefine.LOG_DEPTH]) {
      const wgsl = preprocessShaderSource(src, defines);
      assert.doesNotThrow(
        () => validateWgsl(wgsl),
        `${label} (defines=${defines}) failed Naga validation`,
      );
    }
  }
  assert.doesNotMatch(
    FLAT_WGSL,
    /\bviewDist\b/,
    "PrimitiveMatWaterFlat must not carry the unread viewDist varying",
  );
});

test("A2: PrimitiveMatWaterFlat off-axis EncodedCartesian3 camera altitude and radial up stay within 1 m and 1e-4 deg", () => {
  checkCameraUpAndAltitudeLaw(FLAT_WGSL);
});

test("B1: PrimitiveMatWaterLit and PrimitiveMatWaterFlat obey classicWaterNoiseTap level-0 fract clamping and Water.glsl:33 mask fade", () => {
  assert.match(
    WATER_GLSL,
    /normalTangentSpace\s*=\s*mix\(vec3\(0\.0,\s*0\.0,\s*50\.0\),\s*normalTangentSpace,\s*specularMapValue\);/,
    "Water.glsl:33 reference premise moved",
  );
  checkWaterSamplingAndNormalLaw(LIT_WGSL, "PrimitiveMatWaterLit");
  checkWaterSamplingAndNormalLaw(FLAT_WGSL, "PrimitiveMatWaterFlat");
});

test("C1: PrimitiveMatWaterLit preserves default czm_phong lighting, 64-byte UBO layout, opt-in sunHorizonGate, and SSR roughness", async () => {
  const matBundle = await bundleWithShaders({
    path: MATERIAL_PATH,
    source: readLF(MATERIAL_PATH),
    real: ["defined", "MaterialHelpers", "MaterialUniformBuffer", "Water"],
    realDir: CORE_DIR,
    label: "material-water-ubo-check",
  });
  const Material = matBundle.default;
  const water = Material.fromType("Water");
  assert.ok(water._uniformBuffer?.gpuData instanceof Float32Array);
  assert.equal(
    water._uniformBuffer.gpuData.byteLength,
    64,
    "Material.Water UBO must remain 64 bytes (16 floats)",
  );
  assert.equal(
    water._uniformBuffer.gpuData[13],
    0.0,
    "float 13 (sunHorizonGate) must zero-initialize by default",
  );
  checkWaterLightingLaw(LIT_WGSL);
});

test("D1: WebGPUPrimitiveCommands routes opaque matWaterLit to fragmentMainMrt and preserves bind groups and clamp samplers", async () => {
  const fbHelpers =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUSceneFBTargetHelpers.ts");
  const waterMrtMod =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUPrimitiveWaterMrt.ts");
  fbHelpers.setSceneFBMrtMode(true);
  assert.deepEqual(
    waterMrtMod.resolveMaterialWaterMrtConfig("matWaterLit", false, {
      _attachmentDemand: { gbufferDemanded: true },
    }),
    {
      mrtActive: true,
      emitsGBuffer: true,
      fragmentEntryPoint: "fragmentMainMrt",
    },
  );
  assert.deepEqual(
    waterMrtMod.resolveMaterialWaterMrtConfig("matWaterLit", true, {
      _attachmentDemand: { gbufferDemanded: true },
    }),
    {
      mrtActive: true,
      emitsGBuffer: false,
      fragmentEntryPoint: "fragmentMain",
    },
  );
  assert.deepEqual(
    waterMrtMod.resolveMaterialWaterMrtConfig("matWaterLit", false, {
      _attachmentDemand: { gbufferDemanded: false },
    }),
    {
      mrtActive: true,
      emitsGBuffer: false,
      fragmentEntryPoint: "fragmentMain",
    },
    "no G-buffer reader demands slot 1, so water does not emit it",
  );
  fbHelpers.setSceneFBMrtMode(false);
  assert.deepEqual(
    waterMrtMod.resolveMaterialWaterMrtConfig("matWaterLit", false, {
      _attachmentDemand: { gbufferDemanded: true },
    }),
    {
      mrtActive: false,
      emitsGBuffer: false,
      fragmentEntryPoint: "fragmentMain",
    },
  );
  fbHelpers.setSceneFBMrtMode(true);

  // Bundle `WebGPUPrimitiveCommands` with a tiny export shim so `setSceneFBMrtMode` inside the bundle is driven directly.
  const jointEntry = `${readLF(COMMANDS_PATH)}\nexport { setSceneFBMrtMode } from "./WebGPUSceneFBTargetHelpers.js";\n`;
  const jointMod = await bundleWithShaders({
    path: COMMANDS_PATH,
    source: jointEntry,
    real: COMMANDS_REAL,
    realDir: CORE_DIR,
    label: "water-mrt-joint",
    preseed: [SHADERS_PATH],
  });
  checkMaterialWaterMrtAndBindGroups(jointMod, jointMod);
});

test("E1: WebGPUSSREffect targets presentationFormat and rebuilds on format and real shader-f16 transitions", () => {
  checkSSREffectContract(ssrModule);
});

test("F1: Scene.js initializes all five SSR tunables to executeSSR's defaults", () => {
  checkSceneSSRTunables(readLF(SCENE_PATH));
});

// ── Group M: Behavioural inertness mutants (Principle 10) ───────────────────

test("M1 (inertness): targeting scenePipelineFormat instead of presentationFormat in WebGPUSSREffect fails E1", async () => {
  const mutatedSsr = await bundleWithShaders({
    path: SSR_EFFECT_PATH,
    source: replaceOnce(
      readLF(SSR_EFFECT_PATH),
      'context.presentationFormat ?? "bgra8unorm"',
      'context.scenePipelineFormat ?? "bgra8unorm"',
    ),
    real: SSR_REAL,
    label: "mutant-ssr-scene-pipeline-format",
  });
  assert.throws(
    () => checkSSREffectContract(mutatedSsr),
    assert.AssertionError,
  );
});

test("M2 (inertness): skipping SSR pipeline rebuild after cache.initialized fails E1", async () => {
  const mutatedSsr = await bundleWithShaders({
    path: SSR_EFFECT_PATH,
    source: replaceOnce(
      readLF(SSR_EFFECT_PATH),
      "cache.pipelineFormat === targetFormat &&\n    cache.useShaderF16 === useShaderF16",
      "true",
    ),
    real: SSR_REAL,
    label: "mutant-ssr-no-rebuild",
  });
  assert.throws(
    () => checkSSREffectContract(mutatedSsr),
    assert.AssertionError,
  );
});

test("M3 (inertness): w1c's first-order camera projection fails A2's off-axis EncodedCartesian3 accuracy law", () => {
  const mutatedFlat = replaceOnce(
    FLAT_WGSL,
    [
      "    let cameraWC = camHigh + camLow;",
      "    let camLen = max(length(cameraWC), 1.0);",
      "    let upDir = cameraWC / camLen;",
      "    let cameraAltitude = max(0.0, camLen - innerRadius);",
    ].join("\n"),
    [
      "    let camHighLen = max(length(camHigh), 1.0);",
      "    let upDir = camHigh / camHighLen;",
      "    let cameraAltitude = max(0.0, (camHighLen - innerRadius) + dot(upDir, camLow));",
    ].join("\n"),
  );
  assert.throws(
    () => checkCameraUpAndAltitudeLaw(mutatedFlat),
    assert.AssertionError,
  );
});

test("M4 (inertness): forcing unconditional horizon-clamped sun shading in PrimitiveMatWaterLit fails C1", () => {
  const mutatedLit = replaceOnce(
    LIT_WGSL,
    "let gateWeight = clamp(sunHorizonGate, 0.0, 1.0);",
    "let gateWeight = 1.0;",
  );
  assert.throws(() => checkWaterLightingLaw(mutatedLit), assert.AssertionError);
});

test("M5 (inertness): dropping Water.glsl:33 mask fade or half-texel clamp fails B1", () => {
  const noMaskFade = replaceOnce(
    LIT_WGSL,
    "let masked = mix(vec3<f32>(0.0, 0.0, 50.0), scaled, mask);",
    "let masked = scaled;",
  );
  assert.throws(
    () => checkWaterSamplingAndNormalLaw(noMaskFade, "mutant-no-mask-fade"),
    assert.AssertionError,
  );

  const noClamp = replaceOnce(
    LIT_WGSL,
    "return clamp(uv, halfTexel, vec2<f32>(1.0) - halfTexel);",
    "return uv;",
  );
  assert.throws(
    () => checkWaterSamplingAndNormalLaw(noClamp, "mutant-no-clamp"),
    assert.AssertionError,
  );
});

test("M6 (inertness): disabling matWaterLit G-buffer emission or nulling bind groups on rebuild fails D1", async () => {
  const jointEntry = `${readLF(COMMANDS_PATH)}\nexport { setSceneFBMrtMode } from "./WebGPUSceneFBTargetHelpers.js";\n`;
  const mrtDisabledMod = await bundleWithShaders({
    path: COMMANDS_PATH,
    source: jointEntry,
    real: COMMANDS_REAL,
    realDir: CORE_DIR,
    overrides: [
      {
        basename: "WebGPUPrimitiveWaterMrt",
        mutate: (src) =>
          replaceOnce(
            src,
            'shaderType === "matWaterLit" &&',
            'false && shaderType === "matWaterLit" &&',
          ),
        label: "mutant-mrt-disabled",
      },
    ],
    label: "mutant-mrt-disabled",
    preseed: [SHADERS_PATH],
  });
  assert.throws(
    () => checkMaterialWaterMrtAndBindGroups(mrtDisabledMod, mrtDisabledMod),
    assert.AssertionError,
  );

  const bgNulledSource = replaceOnce(
    jointEntry,
    "  cache.mrtEnabled = waterMrt.mrtActive;\n  cache.emitsGBuffer = waterMrt.emitsGBuffer;\n  cache.pipelineFormatGeneration = sceneFormatGen;",
    "  cache.mrtEnabled = waterMrt.mrtActive;\n  cache.emitsGBuffer = waterMrt.emitsGBuffer;\n  cache.pipelineFormatGeneration = sceneFormatGen;\n  cache.materialBindGroup = null;\n  cache.textureBindGroup = null;",
  );
  const bgNulledMod = await bundleWithShaders({
    path: COMMANDS_PATH,
    source: bgNulledSource,
    real: COMMANDS_REAL,
    realDir: CORE_DIR,
    label: "mutant-bg-nulled",
    preseed: [SHADERS_PATH],
  });
  assert.throws(
    () => checkMaterialWaterMrtAndBindGroups(bgNulledMod, bgNulledMod),
    assert.AssertionError,
  );

  const demandIgnoredMod = await bundleWithShaders({
    path: COMMANDS_PATH,
    source: jointEntry,
    real: COMMANDS_REAL,
    realDir: CORE_DIR,
    overrides: [
      {
        basename: "WebGPUPrimitiveWaterMrt",
        mutate: (src) =>
          replaceOnce(
            src,
            "    mrtActive &&\n    gbufferDemanded;",
            "    mrtActive;",
          ),
        label: "mutant-demand-ignored",
      },
    ],
    label: "mutant-demand-ignored",
    preseed: [SHADERS_PATH],
  });
  assert.throws(
    () =>
      checkMaterialWaterMrtAndBindGroups(demandIgnoredMod, demandIgnoredMod),
    assert.AssertionError,
  );
});

test("M7 (inertness): making Scene.js SSR tunable initialization unreachable fails F1", () => {
  const mutatedScene = replaceOnce(
    readLF(SCENE_PATH),
    "    this.ssrMaxDistance = 200.0;",
    "    if (false) this.ssrMaxDistance = 200.0;",
  );
  assert.throws(
    () => checkSceneSSRTunables(mutatedScene),
    assert.AssertionError,
  );
});
