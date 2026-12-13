// water-wgsl-fastpaths.spec.mjs
// @purpose Certifies WGSL shader fast-paths across OceanSurface.wgsl (distant-ring 3->1 cascade fetch pruning, Kelvin wake sphere early-out, hardware enable f16 optics path + CDLOD/planar module-cache wiring) and GlobeTerrain.wgsl ENHANCED_OCEAN (continental dry-land early-out, uniform-derivative Nyquist octave culling, orbital Cox-Munk streak convergence, and globe vessel wake circle early-out), plus >= 4 behavioral mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
} from "./lib/ocean-fft-device-harness.mjs";
import { analyze as checkDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import {
  compileFunction,
  isVec,
  laneCount,
  laneValues,
  mat4,
  readConstants,
  stripComments,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  ShaderDefine,
  ShaderDefineHi,
  shaderDefines,
} from "./lib/wgsl-variant.mjs";

enableEngineTsResolution();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const NAGA_DIR = path.join(ROOT, "Tools/shader-pipeline/naga-wasm-tools");

const { ShaderDefineExt, ShaderSourceId } = shaderDefines;
const { isOceanShaderF16Active, resolveOceanSurfaceShaderSource } =
  await import(
    pathToFileURL(
      path.join(
        ROOT,
        "packages/engine/Source/Renderer/WebGPU/WebGPUOceanLifecycle.ts",
      ),
    ).href
  );

const OCEAN_WGSL = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
const GLOBE_WGSL = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");

let naga = null;

before(async () => {
  naga = await import(
    pathToFileURL(path.join(NAGA_DIR, "naga_wasm_tools.js")).href
  );
  await naga.default({
    module_or_path: fs.readFileSync(
      path.join(NAGA_DIR, "naga_wasm_tools_bg.wasm"),
    ),
  });
});

function readRepoLf(relPath) {
  return fs
    .readFileSync(path.join(ROOT, relPath), "utf8")
    .replace(/\r\n/g, "\n");
}

function countLfLines(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  const parts = normalized.split("\n");
  return normalized.endsWith("\n") ? parts.length - 1 : parts.length;
}

const f16Arr = new Float16Array(1);
const roundBinary16 =
  typeof Math.f16round === "function"
    ? Math.f16round
    : (value) => {
        f16Arr[0] = Number(value);
        return f16Arr[0];
      };

function liftScalar(fn) {
  return (...args) => {
    const vecArg = args.find((a) => isVec(a));
    if (!vecArg) {
      return fn(...args);
    }
    const size = laneCount(vecArg);
    const cols = args.map((a) =>
      isVec(a) ? laneValues(a) : new Array(size).fill(a),
    );
    const out = Array.from({ length: size }, (_, i) =>
      fn(...cols.map((col) => col[i])),
    );
    if (size === 2) {
      return vec2(out[0], out[1]);
    }
    if (size === 4) {
      return vec4(out[0], out[1], out[2], out[3]);
    }
    return vec(out[0], out[1], out[2]);
  };
}

function makeMathFns(counter = null) {
  const bump = (key) => {
    if (counter) {
      counter[key] = (counter[key] ?? 0) + 1;
    }
  };
  return {
    sin: liftScalar((x) => {
      bump("trig");
      return Math.sin(x);
    }),
    cos: liftScalar((x) => {
      bump("trig");
      return Math.cos(x);
    }),
    exp: liftScalar((x) => {
      bump("exp");
      return Math.exp(x);
    }),
    atan2: (y, x) => {
      bump("trig");
      return Math.atan2(y, x);
    },
    asin: (x) => {
      bump("trig");
      return Math.asin(x);
    },
    fract: liftScalar((x) => {
      bump("fract");
      return x - Math.floor(x);
    }),
    step: liftScalar((edge, x) => (x < edge ? 0.0 : 1.0)),
    mix: liftScalar((a, b, t) => a + (b - a) * t),
    cross: (a, b) => {
      bump("cross");
      return vec(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
      );
    },
  };
}

function buildOceanSamplingHarness(oceanWgsl) {
  const clean = stripComments(
    preprocess(oceanWgsl, 0, 0, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD),
  );
  const consts = readConstants(clean);
  const taps = { disp: [], slope: [], foam: [] };
  const resetTaps = () => {
    taps.disp.length = 0;
    taps.slope.length = 0;
    taps.foam.length = 0;
  };
  const dispLayers = [
    vec4(0.18, 0.85, -0.14, 0.12),
    vec4(-0.06, 0.24, 0.05, 0.28),
    vec4(0.02, 0.09, -0.03, 0.44),
  ];
  const slopeLayers = [
    vec4(0.11, -0.07, 0.032, 0.15),
    vec4(-0.05, 0.09, 0.024, 0.34),
    vec4(0.04, 0.06, 0.018, 0.52),
  ];
  const foamLayers = [0.22, 0.48, 0.74];

  const baseFns = {
    ...makeMathFns(),
    resolvedCascadeLengths: () => vec(250.0, 42.0, 7.0),
    dpdx: () => vec2(0.002, 0.0),
    dpdy: () => vec2(0.0, 0.002),
    textureSampleLevel: (tex, _sampler, _uv, layer, mip) => {
      if (tex === "Displacement") {
        taps.disp.push({ layer, mip });
        return dispLayers[layer];
      }
      if (tex === "FoamMap") {
        taps.foam.push({ layer, mip });
        return vec4(foamLayers[layer], 0, 0, 1);
      }
      throw new Error(`unexpected texture ${String(tex)}`);
    },
    textureSampleGrad: (tex, _sampler, _uv, layer, dx, dy) => {
      assert.equal(tex, "SlopeMap");
      taps.slope.push({ layer, dx, dy });
      return slopeLayers[layer];
    },
  };
  const baseEnv = {
    ...consts,
    Displacement: "Displacement",
    SlopeMap: "SlopeMap",
    FoamMap: "FoamMap",
    DisplacementSampler: "Sampler",
    __functions: baseFns,
  };
  baseFns.computeCascadeMipLevel = compileFunction(
    clean,
    "computeCascadeMipLevel",
    baseEnv,
  );
  return {
    taps,
    resetTaps,
    dispLayers,
    slopeLayers,
    foamLayers,
    sampleMultiBandDisp: compileFunction(
      clean,
      "sampleMultiBandDispCdlod",
      baseEnv,
    ),
    sampleMultiCascadeSlope: compileFunction(
      clean,
      "sampleMultiCascadeSlopeCdlod",
      baseEnv,
    ),
    samplePersistentFoam: compileFunction(
      clean,
      "samplePersistentFoamCdlod",
      baseEnv,
    ),
  };
}

function buildOceanOpticsEvaluator(oceanWgsl, useHalfPrecision) {
  const clean = stripComments(preprocess(oceanWgsl, 0, 0, 0));
  const consts = readConstants(clean);
  const round = useHalfPrecision ? roundBinary16 : Math.fround;
  const fns = {
    ...makeMathFns(),
    f32: (x) => Math.fround(x),
    OceanHalf: (x) => round(x),
    OceanHalf3: (...args) =>
      args.length === 1 && isVec(args[0])
        ? vec(round(args[0].x), round(args[0].y), round(args[0].z))
        : vec(round(args[0]), round(args[1]), round(args[2])),
  };
  const env = {
    ...consts,
    __round: round,
    __functions: fns,
  };
  fns.evaluateOceanWaterBodyOptics = compileFunction(
    clean,
    "evaluateOceanWaterBodyOptics",
    env,
  );
  const fullEnv = {
    ...consts,
    __round: Math.fround,
    __functions: fns,
  };
  return compileFunction(clean, "evaluateOceanSkyAndSubsurfaceOptics", fullEnv);
}

test("1. Structural limits (< 950 lines), zero registry claims, Naga f32+f16 8-variant validation, and derivative uniformity", () => {
  const sourceIds = Object.values(ShaderSourceId).filter(
    (v) => typeof v === "number" && v >= 64 && v <= 95,
  );
  assert.equal(
    Math.max(...sourceIds),
    75,
    "highest water-ocean ShaderSourceId must match WATER_SHALLOW_SWE (75)",
  );
  assert.equal(ShaderSourceId.OCEAN_CDLOD_INDIRECT, 73);
  assert.equal(ShaderSourceId.WATER_UNDERWATER_GOD_RAYS, 74);
  assert.equal(ShaderSourceId.WATER_SHALLOW_SWE, 75);
  assert.equal(
    Object.keys(ShaderDefineExt).length,
    31,
    "ShaderDefineExt count matches registry layout",
  );
  assert.equal(
    Object.values(ShaderDefine).filter((v) => typeof v === "number").length,
    31,
  );
  assert.equal(
    Object.values(ShaderDefineHi).filter((v) => typeof v === "number").length,
    31,
  );

  assert.ok(
    countLfLines(OCEAN_WGSL) < 950,
    `OceanSurface.wgsl line count ${countLfLines(OCEAN_WGSL)} >= 950`,
  );
  for (const rel of [
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanLifecycle.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanSpdAndMultiRate.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanCdlod.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanComputeChain.ts",
    "Tools/visual-regression/water-wgsl-fastpaths.spec.mjs",
  ]) {
    const n = countLfLines(readRepoLf(rel));
    assert.ok(n < 950, `${rel} has ${n} lines (must remain < 950)`);
  }

  const oceanVariants = [
    [0, 0],
    [ShaderDefine.LOG_DEPTH, 0],
    [0, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD],
    [ShaderDefine.LOG_DEPTH, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD],
  ];
  let validatedOceanCount = 0;
  for (const useF16 of [false, true]) {
    const resolved = resolveOceanSurfaceShaderSource(OCEAN_WGSL, useF16);
    if (useF16) {
      assert.ok(resolved.startsWith("enable f16;\n"));
      assert.ok(resolved.includes("alias OceanHalf = f16;"));
      assert.ok(resolved.includes("alias OceanHalf3 = vec3<f16>;"));
    } else {
      assert.equal(resolved, OCEAN_WGSL);
      assert.ok(!resolved.includes("enable f16;"));
    }
    for (const [defs, defsExt] of oceanVariants) {
      const wgsl = preprocess(resolved, defs, 0, defsExt);
      naga.validate_wgsl(wgsl);
      assert.deepEqual(checkDerivativeUniformity(wgsl), []);
      validatedOceanCount += 1;
    }
  }
  assert.equal(validatedOceanCount, 8);

  const globeEnhancedDefinesHi =
    ShaderDefineHi.HAS_WATER_MASK | ShaderDefineHi.ENHANCED_OCEAN;
  for (const defsExt of [0, ShaderDefineExt.WATER_TOROIDAL_CLIPMAP]) {
    const wgsl = preprocess(GLOBE_WGSL, 0, globeEnhancedDefinesHi, defsExt);
    naga.validate_wgsl(wgsl);
    assert.deepEqual(checkDerivativeUniformity(wgsl), []);
  }
});

test("2. ACC-S1: 3 -> 1 cascade fetch pruning (-66.7%), C1 continuity across detailFade = 1e-3, and 0-ULP Kelvin wake bounding sphere", () => {
  const h = buildOceanSamplingHarness(OCEAN_WGSL);
  const uv = vec2(0.37, -0.61);

  h.resetTaps();
  const dispFar = h.sampleMultiBandDisp(uv, 0.0, 12.0);
  const slopeFar = h.sampleMultiCascadeSlope(uv, 0.0);
  const foamFar = h.samplePersistentFoam(uv, 0.0);
  assert.equal(h.taps.disp.length, 1, "distant disp fetches 3 -> 1");
  assert.equal(h.taps.slope.length, 1, "distant slope fetches 3 -> 1");
  assert.equal(h.taps.foam.length, 1, "distant foam fetches 3 -> 1");
  assert.equal(h.taps.disp[0].layer, 0);
  assert.equal(h.taps.slope[0].layer, 0);
  assert.equal(h.taps.foam[0].layer, 0);
  assert.deepEqual(dispFar, h.dispLayers[0]);
  assert.ok(Math.abs(foamFar - h.foamLayers[0]) < 1.0e-9);
  assert.ok(Math.abs(slopeFar.z - h.slopeLayers[0].z) < 1.0e-9);

  h.resetTaps();
  const dispNear = h.sampleMultiBandDisp(uv, 1.0, 0.5);
  const slopeNear = h.sampleMultiCascadeSlope(uv, 1.0);
  const foamNear = h.samplePersistentFoam(uv, 1.0);
  assert.deepEqual(
    h.taps.disp.map((t) => t.layer),
    [0, 1, 2],
  );
  assert.deepEqual(
    h.taps.slope.map((t) => t.layer),
    [0, 1, 2],
  );
  assert.deepEqual(
    h.taps.foam.map((t) => t.layer),
    [0, 1, 2],
  );
  assert.ok(
    Math.abs(
      dispNear.y - (h.dispLayers[0].y + h.dispLayers[1].y + h.dispLayers[2].y),
    ) < 1.0e-9,
  );
  const expectedL2SlopeX =
    h.slopeLayers[2].x * 0.97154916 + h.slopeLayers[2].y * 0.236838;
  assert.ok(
    Math.abs(
      slopeNear.x -
        (h.slopeLayers[0].x + h.slopeLayers[1].x + expectedL2SlopeX),
    ) < 1.0e-7,
  );
  assert.ok(Math.abs(foamNear - h.foamLayers[2] * 0.85) < 1.0e-9);

  // Continuity across the detailFade = 1.0e-3 prune threshold (< 1e-3 step) and smooth [0, 0.25] ramp.
  for (const [step, count] of [
    [1.0e-4, 50],
    [5.0e-4, 500],
  ]) {
    let prev = 0.0;
    for (let i = 1; i <= count; i += 1) {
      const fade = i * step;
      const dA = h.sampleMultiBandDisp(uv, prev, 2.0);
      const dB = h.sampleMultiBandDisp(uv, fade, 2.0);
      const sA = h.sampleMultiCascadeSlope(uv, prev);
      const sB = h.sampleMultiCascadeSlope(uv, fade);
      const fA = h.samplePersistentFoam(uv, prev);
      const fB = h.samplePersistentFoam(uv, fade);
      for (const k of ["x", "y", "z", "w"]) {
        assert.ok(Math.abs(dB[k] - dA[k]) < 1.0e-3);
        assert.ok(Math.abs(sB[k] - sA[k]) < 1.0e-3);
      }
      assert.ok(Math.abs(fB - fA) < 1.0e-3);
      prev = fade;
    }
  }

  // Kelvin vessel wake bounding-sphere early-out: 0-ULP parity with unpruned cone.
  const cleanOcean = stripComments(preprocess(OCEAN_WGSL, 0, 0, 0));
  const unprunedOcean = cleanOcean.replace(
    "if (dot(relWorld, relWorld) > maxWakeRadius * maxWakeRadius) { return vec2<f32>(0.0, 0.0); }",
    "",
  );
  assert.notEqual(unprunedOcean, cleanOcean);
  const fastCounter = {};
  const wakeFast = compileFunction(cleanOcean, "computeKelvinVesselWake", {
    __functions: makeMathFns(fastCounter),
  });
  const wakeRef = compileFunction(unprunedOcean, "computeKelvinVesselWake", {
    __functions: makeMathFns(),
  });
  const heading = vec(0.8, 0.6, 0.0);
  const up = vec(0.0, 0.0, 1.0);
  fastCounter.cross = 0;
  const farOut = wakeFast(
    vec(2600, -2600, 0),
    heading,
    up,
    11,
    140,
    22,
    1,
    3,
    1,
  );
  assert.equal(farOut.x, 0.0);
  assert.equal(farOut.y, 0.0);
  assert.equal(fastCounter.cross, 0, "out-of-sphere wake skips cross/sin/cos");

  let nonZeroSamples = 0;
  for (let x = -3500; x <= 3500; x += 175) {
    for (let y = -3500; y <= 3500; y += 175) {
      const got = wakeFast(vec(x, y, 0), heading, up, 11, 140, 22, 1, 3.5, 0.9);
      const want = wakeRef(vec(x, y, 0), heading, up, 11, 140, 22, 1, 3.5, 0.9);
      assert.equal(got.x, want.x);
      assert.equal(got.y, want.y);
      if (got.x !== 0 || got.y !== 0) {
        nonZeroSamples += 1;
      }
    }
  }
  assert.ok(
    nonZeroSamples > 40,
    `expected active wake samples, got ${nonZeroSamples}`,
  );
});

test("3. ACC-S1: useShaderF16 device/cache wiring (planar + CDLOD) without compute churn, and < 1.5e-3 binary16 optics parity", async () => {
  assert.equal(
    isOceanShaderF16Active({ useShaderF16: true }, { features: new Set() }),
    false,
  );
  assert.equal(
    isOceanShaderF16Active(
      { useShaderF16: false },
      { features: new Set(["shader-f16"]) },
    ),
    false,
  );
  assert.equal(
    isOceanShaderF16Active(
      { useShaderF16: true },
      { features: new Set(["shader-f16"]) },
    ),
    true,
  );

  const api = await loadOceanRenderer();
  const createdModules = [];
  const { device } = createRecordingDevice();
  device.features = new Set(["shader-f16"]);
  const origCreateModule = device.createShaderModule.bind(device);
  device.createShaderModule = (desc) => {
    createdModules.push(desc);
    return origCreateModule(desc);
  };

  // 1) Context with useShaderF16 = false -> f32 shader module, no enable f16.
  const prim = makeOceanPrimitive();
  const fs0 = makeOceanFrameState(device, { frameNumber: 0, seconds: 0 });
  fs0.context.useShaderF16 = false;
  api.updateWebGPUOcean(prim, fs0);
  await new Promise((done) => setImmediate(done));

  const surfaceF32 = createdModules.find((m) => m.label === "Ocean surface");
  assert.ok(surfaceF32, "expected planar Ocean surface module");
  assert.ok(!surfaceF32.code.includes("enable f16;"));
  assert.ok(surfaceF32.code.includes("alias OceanHalf = f32;"));
  const computeGenBefore = prim._webgpuCache.computeGeneration;
  const renderGenBefore = prim._webgpuCache.renderPipelineGeneration;

  // 2) Enable context.useShaderF16 = true on f16-capable device -> enable f16 module, computeGeneration unchanged.
  const fs1 = makeOceanFrameState(device, { frameNumber: 1, seconds: 0.05 });
  fs1.context.useShaderF16 = true;
  api.updateWebGPUOcean(prim, fs1);
  await new Promise((done) => setImmediate(done));

  const surfaceF16 = createdModules
    .filter((m) => m.label === "Ocean surface")
    .at(-1);
  assert.ok(surfaceF16.code.startsWith("enable f16;\n"));
  assert.ok(surfaceF16.code.includes("alias OceanHalf = f16;"));
  assert.equal(prim._webgpuCache.computeGeneration, computeGenBefore);
  assert.equal(prim._webgpuCache.renderPipelineGeneration, renderGenBefore + 1);

  // 3) Transition to wholeEarthCdlod = true with useShaderF16 = true -> CDLOD module has both cdlodNodes and enable f16.
  prim._wholeEarthCdlod = true;
  prim._cdlodLeafCount = 4;
  prim._cdlodNodeData = new Float32Array(4 * 20);
  const fs2 = makeOceanFrameState(device, { frameNumber: 2, seconds: 0.1 });
  fs2.context.useShaderF16 = true;
  api.updateWebGPUOcean(prim, fs2);
  await new Promise((done) => setImmediate(done));

  const cdlodF16 = createdModules.find(
    (m) => m.label === "Ocean CDLOD surface",
  );
  assert.ok(cdlodF16, "expected Ocean CDLOD surface module");
  assert.ok(cdlodF16.code.startsWith("enable f16;\n"));
  assert.ok(cdlodF16.code.includes("alias OceanHalf = f16;"));
  assert.ok(
    cdlodF16.code.includes("cdlodNodes"),
    "CDLOD module must preprocess with ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD",
  );
  assert.equal(prim._webgpuCache.computeGeneration, computeGenBefore);
  api.destroyWebGPUOceanResources(prim);

  // 4) Device WITHOUT shader-f16 feature must stay on f32 even when context.useShaderF16 === true.
  const noF16Modules = [];
  const { device: devNoF16 } = createRecordingDevice();
  devNoF16.features = new Set();
  const origNoF16 = devNoF16.createShaderModule.bind(devNoF16);
  devNoF16.createShaderModule = (desc) => {
    noF16Modules.push(desc);
    return origNoF16(desc);
  };
  const primNoF16 = makeOceanPrimitive();
  const fsNoF16 = makeOceanFrameState(devNoF16, { frameNumber: 0, seconds: 0 });
  fsNoF16.context.useShaderF16 = true;
  api.updateWebGPUOcean(primNoF16, fsNoF16);
  assert.ok(
    !noF16Modules
      .find((m) => m.label === "Ocean surface")
      .code.includes("enable f16;"),
  );
  api.destroyWebGPUOceanResources(primNoF16);

  // 5) Numerical parity (< 1.5e-3) between f16 and f32 optics across day, twilight, night, and shallow shelf.
  const evalF32 = buildOceanOpticsEvaluator(OCEAN_WGSL, false);
  const evalF16 = buildOceanOpticsEvaluator(OCEAN_WGSL, true);
  const shallow = vec(0.06, 0.34, 0.38);
  const deep = vec(0.008, 0.035, 0.09);
  const backdrop = vec(0.12, 0.22, 0.25);
  const regimes = [
    { name: "day-open", sunElev: 0.72, skyUp: 0.45, depth: 0.0, jerlov: 1.0 },
    { name: "twilight", sunElev: -0.06, skyUp: 0.12, depth: 0.0, jerlov: 1.5 },
    { name: "night", sunElev: -0.55, skyUp: 0.3, depth: 0.0, jerlov: 1.0 },
    {
      name: "shallow-shelf",
      sunElev: 0.64,
      skyUp: 0.28,
      depth: 12.0,
      jerlov: 2.0,
    },
  ];
  const evalOptics = (fn, s, r) =>
    fn(
      s,
      deep,
      r.sunElev,
      r.skyUp,
      1.85,
      r.depth,
      r.jerlov,
      0.18,
      0.52,
      0.65,
      0.55,
      0.42,
      0.9,
      1.0,
      backdrop,
      0.0,
    );
  for (const r of regimes) {
    const c32 = evalOptics(evalF32, shallow, r);
    const c16 = evalOptics(evalF16, shallow, r);
    for (const k of ["x", "y", "z"]) {
      const err = Math.abs(c16[k] - c32[k]);
      assert.ok(
        err < 1.5e-3,
        `${r.name}.${k} f16 vs f32 error ${err} >= 1.5e-3`,
      );
    }
  }
  const clampedExtreme = evalOptics(evalF16, vec(1.0e6, 1.0e6, 1.0e6), {
    sunElev: 0.5,
    skyUp: 0.3,
    depth: 90000.0,
    jerlov: 1.0,
  });
  assert.ok(
    Number.isFinite(clampedExtreme.x) &&
      Number.isFinite(clampedExtreme.y) &&
      Number.isFinite(clampedExtreme.z),
    "[-65000, 65000] clamp must prevent binary16 Inf/NaN overflow",
  );
});

test("4. ACC-S2: GlobeTerrain ENHANCED_OCEAN dry-land early-out, Nyquist wave culling, Cox-Munk orbital convergence, and 0-ULP globe wake circle", () => {
  const globeEnhanced = stripComments(
    preprocess(
      GLOBE_WGSL,
      0,
      ShaderDefineHi.HAS_WATER_MASK | ShaderDefineHi.ENHANCED_OCEAN,
      0,
    ),
  );
  const consts = readConstants(globeEnhanced);
  const counter = {};
  const mathFns = makeMathFns(counter);
  const env = {
    ...consts,
    camera: { lighting: { w: 1.0 } },
    __functions: mathFns,
  };
  const dryLandFn = compileFunction(
    globeEnhanced,
    "isEnhancedOceanDryLandFastExit",
    env,
  );
  const nyquistFn = compileFunction(
    globeEnhanced,
    "evaluateGlobeWaveNyquistWeight",
    env,
  );
  mathFns.evaluateGlobeWaveNyquistWeight = nyquistFn;
  const mesoStreakFn = compileFunction(
    globeEnhanced,
    "evaluateOrbitalWindMesoStreak",
    env,
  );
  mathFns.evaluateOrbitalWindMesoStreak = mesoStreakFn;
  const coxMunkFn = compileFunction(
    globeEnhanced,
    "computeCoxMunkOrbitalGlint",
    env,
  );
  const globeWakeFn = compileFunction(
    globeEnhanced,
    "evaluateGlobeVesselWakeSingle",
    env,
  );

  // 1) Continental dry-land early-out vs water/river/submerged/blue-ortho bay safety.
  assert.equal(
    dryLandFn(0.0, 0.0, false, 12.0, 250.0, 8000.0, vec(0.32, 0.26, 0.18)),
    true,
    "sandy desert",
  );
  assert.equal(
    dryLandFn(0.0, 0.0, false, 85.0, 500.0, 15000.0, vec(0.12, 0.13, 0.11)),
    true,
    "forest upland >= 36 m",
  );
  assert.equal(
    dryLandFn(0.0, 0.0, false, 2.0, 40000.0, 150000.0, vec(0.05, 0.12, 0.22)),
    true,
    "high altitude >= 120 km",
  );
  assert.equal(
    dryLandFn(0.15, 0.15, false, 0.0, 250.0, 8000.0, vec(0.32, 0.26, 0.18)),
    false,
    "coastal water mask > 0",
  );
  assert.equal(
    dryLandFn(0.0, 0.08, false, 2.0, 250.0, 8000.0, vec(0.32, 0.26, 0.18)),
    false,
    "shoreline wideBoundaryMask > 0",
  );
  assert.equal(
    dryLandFn(0.0, 0.0, true, 120.0, 500.0, 8000.0, vec(0.32, 0.26, 0.18)),
    false,
    "river channel",
  );
  assert.equal(
    dryLandFn(0.0, 0.0, false, 80.0, -2.5, 500.0, vec(0.32, 0.26, 0.18)),
    false,
    "submerged camera",
  );
  assert.equal(
    dryLandFn(0.0, 0.0, false, 1.0, 180.0, 10000.0, vec(0.04, 0.09, 0.14)),
    false,
    "low-lying unmasked blue-ortho bay",
  );

  // 2) Continuous Nyquist culling & orbital Cox-Munk convergence.
  assert.equal(nyquistFn(0.0), 1.0);
  assert.equal(nyquistFn(0.22), 1.0);
  let prevW = 1.0;
  for (const cpp of [0.25, 0.3, 0.35, 0.4, 0.45, 0.48]) {
    const w = nyquistFn(cpp);
    assert.ok(w < prevW, `expected strict decrease at ${cpp}: ${w} < ${prevW}`);
    prevW = w;
  }
  assert.equal(nyquistFn(0.48), 0.0);
  assert.equal(nyquistFn(1.25), 0.0);

  const enuBasis = mat4([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  counter.trig = 0;
  assert.equal(mesoStreakFn(vec(0.8, 0.6, 0.0), 0.0, -0.85, -0.52, 0.002), 0.5);
  assert.equal(
    counter.trig,
    0,
    "high-orbit mesoStreak skips all 8 transcendental ops",
  );

  // Neighboring high-orbit pixels must have smooth glint without streak shimmer.
  const orbitalSamples = [];
  for (let i = 0; i < 8; i += 1) {
    const lon = 0.4 + i * 0.004;
    const pMC = vec(
      Math.cos(lon) * 6378137.0,
      Math.sin(lon) * 6378137.0,
      1.2e6,
    );
    const glint = coxMunkFn(
      vec(0, 0, 1),
      vec(0.08, 0.02, 0.9966),
      vec(-0.08, -0.02, 0.9966),
      pMC,
      enuBasis,
      0.0,
      1.0,
      0.002,
    );
    orbitalSamples.push(glint.x);
  }
  for (let i = 1; i < orbitalSamples.length; i += 1) {
    assert.ok(
      Math.abs(orbitalSamples[i] - orbitalSamples[i - 1]) < 1.0e-4,
      `high-orbit Cox-Munk shimmer detected: ${orbitalSamples[i - 1]} -> ${orbitalSamples[i]}`,
    );
  }

  // 3) Globe vessel wake bounding-circle early-out: 0-ULP parity across [-3200 m, +3200 m]^2.
  const unprunedGlobe = globeEnhanced.replace(
    /if\s*\(dot\(rel,\s*rel\)\s*>\s*maxWakeRadius\s*\*\s*maxWakeRadius\)\s*\{\s*return\s+vec2<f32>\(0\.0,\s*0\.0\);\s*\}/,
    "",
  );
  assert.notEqual(unprunedGlobe, globeEnhanced);
  const globeWakeRef = compileFunction(
    unprunedGlobe,
    "evaluateGlobeVesselWakeSingle",
    { ...consts, __functions: makeMathFns() },
  );
  const e0 = vec4(120.0, -80.0, 0.6, 0.8);
  const e1 = vec4(9.5, 95.0, 16.0, 1.2);
  counter.trig = 0;
  counter.fract = 0;
  const wakeFar = globeWakeFn(vec2(-2800, 2900), e0, e1, 4.0, 1.0);
  assert.equal(wakeFar.x, 0.0);
  assert.equal(wakeFar.y, 0.0);
  assert.equal(counter.trig + counter.fract, 0);

  let activeGlobeWake = 0;
  for (let x = -3200; x <= 3200; x += 160) {
    for (let y = -3200; y <= 3200; y += 160) {
      const got = globeWakeFn(vec2(x, y), e0, e1, 4.2, 1.0);
      const want = globeWakeRef(vec2(x, y), e0, e1, 4.2, 1.0);
      assert.equal(got.x, want.x);
      assert.equal(got.y, want.y);
      if (got.x !== 0 || got.y !== 0) {
        activeGlobeWake += 1;
      }
    }
  }
  assert.ok(
    activeGlobeWake > 25,
    `expected active globe wake samples, got ${activeGlobeWake}`,
  );
});

test("5. Behavioral mutants M-S1-DISP-PRUNE, M-S1-F16-GATE, M-S2-DRYLAND, and M-S2-NYQUIST fail with AssertionError", async () => {
  // M-S1-DISP-PRUNE: disable detailFade <= 1.0e-3 early-out in sampleMultiBandDispCdlod.
  const mDisp = OCEAN_WGSL.replaceAll(
    "if (detailFade <= 1.0e-3) { return d0; }",
    "if (false && detailFade <= 1.0e-3) { return d0; }",
  );
  assert.notEqual(mDisp, OCEAN_WGSL);
  assert.throws(() => {
    const h = buildOceanSamplingHarness(mDisp);
    h.sampleMultiBandDisp(vec2(0.25, 0.5), 0.0, 10.0);
    assert.equal(h.taps.disp.length, 1);
  }, assert.AssertionError);

  // M-S1-F16-GATE: bypass device.features.has("shader-f16") in WebGPUOceanLifecycle.ts.
  const apiMut = await loadOceanRenderer({
    transform(filePath, text) {
      if (!filePath.endsWith("/WebGPUOceanLifecycle.ts")) {
        return text;
      }
      const next = text.replace(
        'Boolean(device?.features?.has?.("shader-f16"))',
        "true",
      );
      assert.notEqual(next, text);
      return next;
    },
  });
  await assert.rejects(async () => {
    const mods = [];
    const { device } = createRecordingDevice();
    device.features = new Set();
    const base = device.createShaderModule.bind(device);
    device.createShaderModule = (d) => {
      mods.push(d);
      return base(d);
    };
    const prim = makeOceanPrimitive();
    const fsObj = makeOceanFrameState(device, { frameNumber: 0, seconds: 0 });
    fsObj.context.useShaderF16 = true;
    apiMut.updateWebGPUOcean(prim, fsObj);
    apiMut.destroyWebGPUOceanResources(prim);
    assert.ok(
      !mods
        .find((m) => m.label === "Ocean surface")
        .code.includes("enable f16;"),
    );
  }, assert.AssertionError);

  // M-S2-DRYLAND: make isEnhancedOceanDryLandFastExit inert (always false).
  const globeEnhanced = stripComments(
    preprocess(
      GLOBE_WGSL,
      0,
      ShaderDefineHi.HAS_WATER_MASK | ShaderDefineHi.ENHANCED_OCEAN,
      0,
    ),
  );
  const mDryInert = globeEnhanced.replace(
    "return redDominantDry || uplandNonRiver;",
    "return false;",
  );
  assert.notEqual(mDryInert, globeEnhanced);
  assert.throws(() => {
    const fn = compileFunction(mDryInert, "isEnhancedOceanDryLandFastExit", {});
    assert.equal(
      fn(0.0, 0.0, false, 50.0, 300.0, 9000.0, vec(0.3, 0.25, 0.18)),
      true,
    );
  }, assert.AssertionError);

  // M-S2-NYQUIST: make evaluateGlobeWaveNyquistWeight constant 1.0 (no Nyquist roll-off).
  const mNyq = globeEnhanced.replace(
    "return 1.0 - smoothstep(0.22, 0.48, max(cyclesPerPixel, 0.0));",
    "return 1.0;",
  );
  assert.notEqual(mNyq, globeEnhanced);
  assert.throws(() => {
    const fn = compileFunction(mNyq, "evaluateGlobeWaveNyquistWeight", {});
    assert.equal(fn(0.65), 0.0);
  }, assert.AssertionError);
});
