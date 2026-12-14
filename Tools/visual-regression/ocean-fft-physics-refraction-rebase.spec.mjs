// ocean-fft-physics-refraction-rebase.spec.mjs — pure-Node behavioral certification for spectral FFT physics, LEAN slope-variance mips, and synchronous ellipsoid anchor rebase.
// @purpose Executes OceanInitialSpectrum, OceanTimeSpectrum, OceanTwiddle, OceanStockhamIFFT, OceanMerge, and OceanSurface out of their shipped WGSL sources alongside WebGPUOceanRenderer and OceanSurfacePrimitive, killing all 6 physics, mip-chain, normal, and rebase behavioral mutants with AssertionError.
// @status ACTIVE

import { Cartesian3, Ellipsoid, JulianDate } from "@cesium/core";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getComputeKernel as getPreludeComputeKernel } from "./fixtures/ocean-three-cascade-support.mjs";
import { mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
} from "./lib/ocean-fft-device-harness.mjs";
import { compileComputeModule } from "./lib/wgsl-compute-exec.mjs";
import {
  compileFunction,
  evaluate,
  extractFunction,
  isVec,
  laneCount,
  laneValues,
  parseExpression,
  readConstants,
  stripComments,
  tokenize,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import { engineShaderPath } from "./lib/engine-shader-source.mjs";
import { preprocess, readEngineShader } from "./lib/wgsl-variant.mjs";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

const { default: VerticalDatum } =
  await import("../../packages/engine/Source/Core/VerticalDatum.js");
const { default: GlobeWaterOcean } =
  await import("../../packages/engine/Source/Scene/GlobeWaterOcean.js");
const { default: OceanSurfacePrimitive } =
  await import("../../packages/engine/Source/Scene/OceanSurfacePrimitive.js");
const {
  bestShift2D,
  deterministicGaussPair,
  measureCrestConvergenceAndFoam,
  runAnchorRebaseFlight,
  significantWaveHeight,
} = await import("./fixtures/ocean-fft-physics-rebase-support.mjs");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");

const WGSL_INIT = readEngineShader(
  "Shaders/WebGPU/Ocean/OceanInitialSpectrum.wgsl",
);
// The ocean harness hands a mutant transform each file's absolute POSIX path;
// this is the initial-spectrum shader's path in that form, taken from the kit.
const INIT_SPECTRUM_PATH = engineShaderPath(
  "Shaders/WebGPU/Ocean/OceanInitialSpectrum.wgsl",
)
  .split("\\")
  .join("/");
const isInitialSpectrum = (file) => file === INIT_SPECTRUM_PATH;
const WGSL_TIME = readEngineShader(
  "Shaders/WebGPU/Ocean/OceanTimeSpectrum.wgsl",
);
const WGSL_MERGE = readEngineShader("Shaders/WebGPU/Ocean/OceanMerge.wgsl");
const WGSL_SURFACE = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");

const N = 256;
const LOG2N = 8;
const CASCADES = 3;
const ACTIVE_MODE_BAND = 20;

function liftUnary(fn) {
  return (v) => {
    if (!isVec(v)) {
      return fn(v);
    }
    const mapped = laneValues(v).map(fn);
    const count = laneCount(v);
    if (count === 2) {
      return vec2(mapped[0], mapped[1]);
    }
    if (count === 4) {
      return vec4(mapped[0], mapped[1], mapped[2], mapped[3]);
    }
    return vec(mapped[0], mapped[1], mapped[2]);
  };
}

const MATH_EXT = {
  cos: liftUnary(Math.cos),
  sin: liftUnary(Math.sin),
  exp: liftUnary(Math.exp),
  tanh: liftUnary(Math.tanh),
  pow: Math.pow,
  f32: Number,
  i32: (v) => v | 0,
};

function mutation(suffix, from, to) {
  let applied = 0;
  const transform = (file, text) => {
    if (!file.endsWith(suffix)) {
      return text;
    }
    const normalized = text.replace(/\r\n/g, "\n");
    const parts = normalized.split(from);
    assert.equal(parts.length, 2, `mutation anchor in ${suffix}: ${from}`);
    applied += 1;
    return parts.join(to);
  };
  transform.applied = () => applied;
  return transform;
}

/** Wrap `createRecordingDevice` so textures track `mipLevelCount` and per-mip views. */
function createMipAwareDevice(options = {}) {
  const { device, log } = createRecordingDevice(options);
  const baseCreateTexture = device.createTexture.bind(device);
  device.createTexture = (descriptor) => {
    const tex = baseCreateTexture(descriptor);
    const baseView = tex.createView.bind(tex);
    tex.views = [];
    tex.createView = (viewDesc = {}) => {
      const view = baseView(viewDesc);
      tex.views.push(view);
      return view;
    };
    return tex;
  };
  return { device, log };
}

/** Advance renderer frames while explicitly stepping scene time (`seconds`). */
async function stepOceanFrames(api, device, log, prim, times, configureFrame) {
  const start = log.dispatches.length;
  const firstFrame = log.frame;
  const states = [];
  for (let i = 0; i < times.length; i++) {
    log.beginFrame(firstFrame + i);
    const fsObj = makeOceanFrameState(device, {
      frameNumber: firstFrame + i,
      seconds: times[i],
    });
    if (configureFrame) {
      configureFrame(fsObj, i);
    }
    api.updateWebGPUOcean(prim, fsObj);
    states.push(fsObj);
    await new Promise((done) => setImmediate(done));
  }
  log.frame = firstFrame + times.length;
  const grouped = Array.from({ length: times.length }, () => []);
  for (const d of log.dispatches.slice(start)) {
    grouped[d.frame - firstFrame].push(d);
  }
  return { grouped, states };
}

const computeKernelCache = new Map();
function getComputeKernel(code) {
  if (!computeKernelCache.has(code)) {
    computeKernelCache.set(code, compileComputeModule(code));
  }
  return computeKernelCache.get(code);
}

function bindingsOf(dispatch) {
  const bindings = {};
  for (const entry of dispatch.entries) {
    bindings[entry.binding] = entry.texture ?? entry.buffer;
  }
  return bindings;
}

function compileOceanPhysicsEvaluators({
  initSrc = WGSL_INIT,
  timeSrc = WGSL_TIME,
  mergeSrc = WGSL_MERGE,
} = {}) {
  const initClean = stripComments(initSrc);
  const timeClean = stripComments(timeSrc);
  const mergeClean = stripComments(mergeSrc);
  const initConsts = readConstants(initClean);
  const timeConsts = readConstants(timeClean);
  const cmul = compileFunction(timeClean, "cmul", { __functions: MATH_EXT });
  const evolveMode = compileFunction(timeClean, "evolveMode", {
    ...timeConsts,
    __functions: { ...MATH_EXT, cmul },
  });
  const makeSpectrum = (params) => {
    const env = { ...initConsts, params, __functions: { ...MATH_EXT } };
    for (const fnName of [
      "cascadeLengthAt",
      "smoothBandStep",
      "cascadeBandWindow",
      "evaluateTmaFactor",
      "jonswapTma",
      "phillips",
      "phillipsForCascade",
      "evaluateSpectrumMode",
    ]) {
      env.__functions[fnName] = compileFunction(initClean, fnName, env);
    }
    return env.__functions.evaluateSpectrumMode;
  };
  const makeMerge = (params) => {
    const fn = (name) =>
      compileFunction(mergeClean, name, { params, __functions: MATH_EXT });
    return {
      dispNorm: fn("dispNorm"),
      assembleSlopeAndJacobian: fn("assembleSlopeAndJacobian"),
      assembleDisplacementTexel: fn("assembleDisplacementTexel"),
      downsampleSlopeMip2x2: fn("downsampleSlopeMip2x2"),
    };
  };
  return { cmul, evolveMode, makeSpectrum, makeMerge };
}

let sharedIfftHarnessPromise;
async function getSharedIfftHarness() {
  sharedIfftHarnessPromise ??= (async () => {
    const api = await loadOceanRenderer();
    const { device, log } = createMipAwareDevice();
    const prim = makeOceanPrimitive();
    const { grouped } = await stepOceanFrames(
      api,
      device,
      log,
      prim,
      [0, 0.25, 0.5],
    );
    const bake = grouped.find((g) => g.length > 0);
    assert.ok(bake, "renderer must emit bake dispatches once pipelines settle");
    const twiddle = bake.find((d) => d.entryPoint === "precompute");
    assert.ok(twiddle, "bake frame must record twiddle precompute");
    getComputeKernel(twiddle.code).dispatch(
      twiddle.entryPoint,
      bindingsOf(twiddle),
      twiddle.workgroups,
    );
    return { api, device, log, prim };
  })();
  return sharedIfftHarnessPromise;
}

const makeMergeParams = (
  size,
  _pad0,
  patchLength = 250,
  choppiness = 1,
  foamThreshold = 0.6,
  foamScale = 1.2,
) =>
  Object.assign(
    {
      size,
      _pad0,
      patchLength,
      choppiness,
      heightScale: 1,
      foamThreshold,
      foamScale,
    },
    {
      _pad1: CASCADES,
      cascadeLength0: patchLength,
      cascadeLength1: 42,
      cascadeLength2: 7,
      _pad2: 0,
    },
  );

async function evaluateSpectralFieldAtSceneTime(o = {}) {
  const {
    seconds,
    windX = 1.0,
    windZ = 0.0,
    windSpeed = 12.0,
    amplitude = 4.0,
    patchLength = 250.0,
    dirDamp = 0.0,
    choppiness = 1.35,
  } = o;
  const evaluators = o.evaluators ?? compileOceanPhysicsEvaluators();
  const { api, device, log, prim } = await getSharedIfftHarness();
  Object.assign(prim, {
    _windDirX: windX,
    _windDirZ: windZ,
    _windSpeed: windSpeed,
    _amplitude: amplitude,
    _patchLength: patchLength,
    _dirDamp: dirDamp,
    _choppiness: choppiness,
    _heightScale: 1.0,
    _paramsDirty: true,
  });
  const { grouped } = await stepOceanFrames(api, device, log, prim, [seconds]);
  const frameDispatches = grouped[0];
  const evolveDispatch = frameDispatches.find((d) => d.entryPoint === "evolve");
  assert.ok(evolveDispatch, "steady frame must dispatch evolve");
  const timeUB = bindingsOf(evolveDispatch)[3];
  const shaderTime = new DataView(
    timeUB.bytes.buffer,
    timeUB.bytes.byteOffset,
    timeUB.bytes.byteLength,
  ).getFloat32(16, true);

  const specParams = Object.assign(
    {
      size: N,
      _pad0: CASCADES,
      patchLength,
      gravity: 9.81,
      windX,
      windZ,
      windSpeed,
      amplitude,
      smallWave: 0.5,
      dirDamp,
      _pad1: 0.0,
    },
    {
      spectrumModel: o.spectrumModel ?? 1,
      cascadeLength0: patchLength,
      cascadeLength1: 42,
      cascadeLength2: 7,
      jonswapGamma: 3.3,
      jonswapFetchMeters: 100000,
      directionalSpreadExponent: 12,
      _pad2: 0,
      _pad3: 0,
    },
  );
  const evalSpectrum = evaluators.makeSpectrum(specParams);

  const specDyDx = new Float32Array(CASCADES * N * N * 4);
  const specDz = new Float32Array(CASCADES * N * N * 4);
  const dk = (2.0 * Math.PI) / patchLength;
  const invSqrt2 = 0.70710678118;
  const half = N >> 1;

  for (let mz = -ACTIVE_MODE_BAND; mz <= ACTIVE_MODE_BAND; mz++) {
    for (let mx = -ACTIVE_MODE_BAND; mx <= ACTIVE_MODE_BAND; mx++) {
      if (mx === 0 && mz === 0) {
        continue;
      }
      const x = mx + half;
      const y = mz + half;
      const kVec = vec2(mx * dk, mz * dk);
      const pPlus = evalSpectrum(kVec, 0, patchLength, CASCADES);
      const pMinus = evalSpectrum(
        vec2(-kVec.x, -kVec.y),
        0,
        patchLength,
        CASCADES,
      );
      if (pPlus === 0 && pMinus === 0) {
        continue;
      }
      const [g0x, g0y] = deterministicGaussPair(mx, mz, 0);
      const [gmx, gmy] = deterministicGaussPair(-mx, -mz, 0);
      const sPlus = invSqrt2 * Math.sqrt(pPlus);
      const sMinus = invSqrt2 * Math.sqrt(pMinus);
      const h0 = vec2(g0x * sPlus, g0y * sPlus);
      const h0MinusConj = vec2(gmx * sMinus, -gmy * sMinus);
      const kLen = Math.hypot(mx * dk, mz * dk);
      const w = Math.sqrt(9.81 * kLen);
      const h = evaluators.evolveMode(h0, h0MinusConj, w, shaderTime);
      const dx = evaluators.cmul(vec2(0.0, -(mx * dk) / kLen), h);
      const dz = evaluators.cmul(vec2(0.0, -(mz * dk) / kLen), h);
      const oIdx = (y * N + x) * 4;
      specDyDx[oIdx] = Math.fround(h.x - dx.y);
      specDyDx[oIdx + 1] = Math.fround(h.y + dx.x);
      specDz[oIdx] = Math.fround(dz.x);
      specDz[oIdx + 1] = Math.fround(dz.y);
    }
  }

  const evolveBindings = bindingsOf(evolveDispatch);
  evolveBindings[1].data = specDyDx;
  evolveBindings[2].data = specDz;

  let rawDyDx = null;
  let rawDz = null;
  for (const d of frameDispatches) {
    if (d.entryPoint.endsWith("Stockham")) {
      getComputeKernel(d.code).dispatch(
        d.entryPoint,
        bindingsOf(d),
        d.workgroups,
      );
    } else if (d.entryPoint === "merge") {
      const mb = bindingsOf(d);
      rawDyDx = mb[0].data;
      rawDz = mb[1].data;
      break;
    }
  }
  assert.ok(rawDyDx && rawDz, "Stockham IFFT output must feed merge 0 & 1");

  const mergeOps = evaluators.makeMerge(
    makeMergeParams(N, 0, patchLength, choppiness, 0.85, 1.5),
  );
  const gain = mergeOps.dispNorm();
  const dyGrid = new Float64Array(N * N);
  const dxGrid = new Float64Array(N * N);
  const dzGrid = new Float64Array(N * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const s = (((x + y) & 1) === 0 ? 1.0 : -1.0) * gain;
      const i = (y * N + x) * 4;
      const idx = y * N + x;
      dyGrid[idx] = rawDyDx[i] * s;
      dxGrid[idx] = rawDyDx[i + 1] * s;
      dzGrid[idx] = rawDz[i] * s;
    }
  }
  return {
    dyGrid,
    dxGrid,
    dzGrid,
    mergeOps,
    shaderTime,
    patchLength,
    choppiness,
  };
}

/**
 * `compileFunction` from the mini evaluator, with the body tokenised and
 * parsed once instead of on every call. The evaluation of each statement is the
 * evaluator's own `evaluate`, so a sweep of the whole wavenumber grid takes
 * seconds rather than hours and reads the same shader text.
 */
function compileFunctionOnce(src, name, globals) {
  const { params, body } = extractFunction(src, name);
  const tokens = tokenize(body);
  const steps = [];
  let pos = 0;
  while (pos < tokens.length) {
    const tok = tokens[pos];
    if (tok.text === "let" || tok.text === "var") {
      let cursor = pos + 2;
      if (tokens[cursor].text === ":") {
        while (tokens[cursor].text !== "=") {
          cursor += 1;
        }
      }
      const parsed = parseExpression(tokens, cursor + 1);
      steps.push({
        kind: "let",
        name: tokens[pos + 1].text,
        node: parsed.node,
      });
      pos = parsed.next + 1;
    } else if (tok.text === "return") {
      steps.push({
        kind: "return",
        node: parseExpression(tokens, pos + 1).node,
      });
      break;
    } else if (tok.text === "if") {
      const cond = parseExpression(tokens, pos + 2);
      let depth = 0;
      let close = cond.next + 1;
      for (; close < tokens.length; close += 1) {
        if (tokens[close].text === "{") {
          depth += 1;
        } else if (tokens[close].text === "}") {
          depth -= 1;
          if (depth === 0) {
            break;
          }
        }
      }
      const inner = tokens.slice(cond.next + 2, close);
      assert.equal(inner[0].text, "return", "only a guarded return");
      steps.push({
        kind: "if",
        cond: cond.node,
        node: parseExpression(inner, 1).node,
      });
      pos = close + 1;
    } else {
      throw new Error(`unsupported statement starting at ${tok.text}`);
    }
  }
  return (...args) => {
    const env = Object.create(globals);
    params.forEach((p, i) => {
      env[p] = args[i];
    });
    for (const step of steps) {
      if (step.kind === "let") {
        env[step.name] = evaluate(step.node, env);
      } else if (step.kind === "return") {
        return evaluate(step.node, env);
      } else if (evaluate(step.cond, env) === true) {
        return evaluate(step.node, env);
      }
    }
    throw new Error(`${name} fell through without returning`);
  };
}

/** The `name: type` members of `struct <structName>` in shipped WGSL, in order. */
function readStructFields(wgsl, structName) {
  const match = new RegExp(`struct\\s+${structName}\\s*\\{([^}]*)\\}`).exec(
    stripComments(wgsl),
  );
  assert.ok(match, `struct ${structName} must exist in the shipped shader`);
  return match[1]
    .split(",")
    .map((member) => member.trim())
    .filter((member) => member.length > 0)
    .map((member) => {
      const [name, type] = member.split(":").map((part) => part.trim());
      assert.ok(
        type === "u32" || type === "f32",
        `${structName}.${name} is ${type}; only u32 and f32 members are decoded`,
      );
      return { name, type };
    });
}

/** Reads a uniform buffer's words as the named u32 / f32 members of a struct. */
function decodeStructWords(buffer, fields) {
  const view = new DataView(
    buffer.bytes.buffer,
    buffer.bytes.byteOffset,
    buffer.bytes.byteLength,
  );
  const words = {};
  fields.forEach(({ name, type }, i) => {
    words[name] =
      type === "u32"
        ? view.getUint32(i * 4, true)
        : view.getFloat32(i * 4, true);
  });
  return words;
}

/**
 * Feeds a primitive to the real renderer until a bake frame records an
 * `initialSpectrum` dispatch, and returns that frame's dispatches.
 */
async function recordOceanBakeFrame(api, prim) {
  const { device, log } = createRecordingDevice();
  for (let i = 0; i < 6; i++) {
    log.beginFrame(i);
    api.updateWebGPUOcean(
      prim,
      makeOceanFrameState(device, { frameNumber: i, seconds: 10 + 0.25 * i }),
    );
    await new Promise((done) => setImmediate(done));
    if (log.dispatches.some((d) => d.entryPoint === "initialSpectrum")) {
      break;
    }
  }
  const init = log.dispatches.find((d) => d.entryPoint === "initialSpectrum");
  assert.ok(init, "the renderer must record an initialSpectrum bake dispatch");
  return log.dispatches.filter((d) => d.frame === init.frame);
}

/**
 * Decodes the spectrum inputs of a recorded bake: the init, merge and time
 * uniform buffers by the member order of the shipped structs.
 */
function decodeOceanBake(frame) {
  const pick = (entryPoint) => {
    const dispatch = frame.find((d) => d.entryPoint === entryPoint);
    assert.ok(dispatch, `bake frame must record ${entryPoint}`);
    return dispatch;
  };
  const init = pick("initialSpectrum");
  const evolve = pick("evolve");
  const merge = pick("merge");
  const initBuffer = bindingsOf(init)[2];
  assert.equal(initBuffer.label, "Ocean init params");
  return {
    init,
    evolve,
    merge,
    params: decodeStructWords(
      initBuffer,
      readStructFields(init.code, "InitParams"),
    ),
    mergeParams: decodeStructWords(
      bindingsOf(merge)[3],
      readStructFields(merge.code, "MergeParams"),
    ),
    timeParams: decodeStructWords(
      bindingsOf(evolve)[3],
      readStructFields(evolve.code, "TimeParams"),
    ),
  };
}

/**
 * The mini-evaluated spectrum functions of an `initialSpectrum` shader text
 * (the text the renderer compiled), bound to the decoded init words.
 */
function makeSpectrumFunctions(initSrc, params, compile = compileFunctionOnce) {
  const clean = stripComments(initSrc);
  const env = {
    ...readConstants(clean),
    params,
    __functions: { ...MATH_EXT },
  };
  for (const name of [
    "cascadeLengthAt",
    "smoothBandStep",
    "cascadeBandWindow",
    "evaluateTmaFactor",
    "jonswapTma",
    "phillips",
    "phillipsForCascade",
    "evaluateSpectrumMode",
  ]) {
    env.__functions[name] = compile(clean, name, env);
  }
  return env.__functions;
}

/**
 * Analytic significant wave height of a recorded bake. The kernel fills the
 * texels x, y in 1..N-1 of each cascade c with a pair h0(k), conj(h0(-k)) of
 * mean power P_c(k) and P_c(-k), so the surface variance is
 * gain^2 * sum_c sum_texels [P_c(k) + P_c(-k)] and Hs = 4 sqrt(variance).
 * P comes from the shipped `evaluateSpectrumMode` run by the mini evaluator
 * over the recorded init words. The merge gain is the shipped `dispNorm()`,
 * which is already the merge `heightScale`. The realised height of the same
 * bake is measured separately, on the kernels themselves
 * (`measureRealisedSpectrum`).
 */
function evaluateExpectedSpectrum(decoded) {
  const { params, mergeParams } = decoded;
  const fns = makeSpectrumFunctions(decoded.init.code, params);
  const gain = compileFunctionOnce(
    stripComments(decoded.merge.code),
    "dispNorm",
    {
      params: mergeParams,
      __functions: MATH_EXT,
    },
  )();
  const cascadeCount = params._pad0;
  const tables = [];
  const perCascadeHs = [];
  let variance = 0;
  for (let c = 0; c < cascadeCount; c++) {
    const lengthM = fns.cascadeLengthAt(c);
    const dk = (2.0 * Math.PI) / lengthM;
    const table = new Float64Array(N * N);
    for (let y = 1; y < N; y++) {
      for (let x = 1; x < N; x++) {
        table[y * N + x] = fns.evaluateSpectrumMode(
          vec2((x - N / 2) * dk, (y - N / 2) * dk),
          c,
          lengthM,
          cascadeCount,
        );
      }
    }
    let power = 0;
    for (let y = 1; y < N; y++) {
      for (let x = 1; x < N; x++) {
        power += table[y * N + x] + table[(N - y) * N + (N - x)];
      }
    }
    tables.push(table);
    perCascadeHs.push(4.0 * gain * Math.sqrt(power));
    variance += gain * gain * power;
  }
  return { hs: 4.0 * Math.sqrt(variance), perCascadeHs, tables, gain, fns };
}

/**
 * Significant wave height realised by the bake's own noise, measured on the
 * product's kernels: the recorded `precompute`, `initialSpectrum`, `evolve`,
 * both Stockham passes and the first `merge` each run, in the order the
 * renderer dispatches them, on the bindings the renderer recorded for them,
 * with the compute kit's math prelude for the builtins the kit lacks. The h0
 * texture, the evolve packing, the dispersion law and the merge sign and gain
 * are therefore the shaders' own, and nothing of the spectrum is rebuilt in the
 * spec. The variance is the sum over cascades of each layer's spatial variance
 * of the merge's height output.
 */
function measureRealisedSpectrum(decoded, frame) {
  const { params } = decoded;
  const cascadeCount = params._pad0;
  assert.equal(
    decoded.mergeParams._pad0,
    0,
    "the first recorded merge is the full-resolution pass, not a mip step",
  );
  const run = (dispatch) =>
    getPreludeComputeKernel(dispatch.code.replace(/\r\n/g, "\n"), {
      withPrelude: true,
    }).dispatch(dispatch.entryPoint, bindingsOf(dispatch), dispatch.workgroups);

  const noise = bindingsOf(decoded.init)[0];
  assert.ok(
    noise.data.some((v) => v !== 0),
    "the renderer must have uploaded noise before the bake",
  );
  const h0 = bindingsOf(decoded.init)[1];
  assert.equal(
    bindingsOf(decoded.evolve)[0],
    h0,
    "evolve must read the texture initialSpectrum writes",
  );

  run(frame.find((d) => d.entryPoint === "precompute"));
  run(decoded.init);
  assert.ok(
    h0.data.some((v) => v !== 0),
    "the initialSpectrum dispatch must fill the h0 texture",
  );
  run(decoded.evolve);
  let ran = false;
  for (const d of frame) {
    if (d.entryPoint.endsWith("Stockham")) {
      run(d);
      ran = true;
    }
  }
  assert.ok(ran, "the bake frame must record the Stockham passes");
  run(decoded.merge);

  const displacement = bindingsOf(decoded.merge)[2];
  let variance = 0;
  const perCascadeHs = [];
  for (let c = 0; c < cascadeCount; c++) {
    let sum = 0;
    let sumSq = 0;
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const height = displacement.data[((c * N + y) * N + x) * 4 + 1];
        sum += height;
        sumSq += height * height;
      }
    }
    const mean = sum / (N * N);
    const layerVariance = sumSq / (N * N) - mean * mean;
    perCascadeHs.push(4.0 * Math.sqrt(layerVariance));
    variance += layerVariance;
  }
  return { hs: 4.0 * Math.sqrt(variance), perCascadeHs };
}

/** The primitive a `GlobeWaterOcean` facade creates when it is enabled. */
function makeFacadePrimitive(spectrumModel) {
  const facade = new GlobeWaterOcean({
    primitives: { add() {}, remove() {} },
  });
  if (spectrumModel !== undefined) {
    facade.spectrumModel = spectrumModel;
  }
  facade.enabled = true;
  return facade.primitive;
}

// Calibration pins: expected Hs in metres at the shipped defaults, within
// +-3 %. The JONSWAP+TMA and Phillips values scale with amplitude.
const SPECTRUM_CALIBRATION_TOLERANCE = 0.03;
// The renderer's noise is one fixed realisation, which scatters about the
// expectation by a few percent; this is its band. A kernel that scales the
// whole spectrum (a changed normalisation constant) moves the ratio by that
// factor and leaves the band.
const REALISED_OVER_EXPECTED_BAND = [0.9, 1.1];
const SPECTRUM_CALIBRATION_CONFIGURATIONS = [
  {
    label: "facade default",
    createPrimitive: () => makeFacadePrimitive(),
    spectrumModel: 1,
    amplitude: 4,
    expectedHs: 3.35,
    measureRealised: true,
  },
  {
    label: "OceanSurfacePrimitive default",
    createPrimitive: () => new OceanSurfacePrimitive(),
    spectrumModel: 1,
    amplitude: 1,
    expectedHs: 1.67,
  },
  {
    label: "facade default",
    createPrimitive: () => makeFacadePrimitive("phillips"),
    spectrumModel: 0,
    amplitude: 4,
    expectedHs: 2.5,
  },
  {
    label: "OceanSurfacePrimitive default",
    createPrimitive: () =>
      new OceanSurfacePrimitive({ spectrumModel: "phillips" }),
    spectrumModel: 0,
    amplitude: 1,
    expectedHs: 1.25,
  },
];

let defaultOceanRendererPromise;

/**
 * Calibrates the shipped default spectrum. For each configuration a real
 * primitive goes to the real renderer; the init and merge words of its bake,
 * and the shader text the bake compiled, give the analytic expectation, which
 * is pinned; for a configuration with `measureRealised` the bake's own noise is
 * run through the shipped kernels (initialSpectrum, evolve, twiddle, Stockham,
 * merge) and the realised height is held to a band around the expectation. `transform` rewrites engine text the renderer loads.
 */
async function assertShippedSpectrumCalibration({
  transform,
  configurations = SPECTRUM_CALIBRATION_CONFIGURATIONS,
} = {}) {
  let api;
  if (transform) {
    api = await loadOceanRenderer({ transform });
  } else {
    defaultOceanRendererPromise ??= loadOceanRenderer();
    api = await defaultOceanRendererPromise;
  }
  const results = [];
  for (const config of configurations) {
    const frame = await recordOceanBakeFrame(api, config.createPrimitive());
    const decoded = decodeOceanBake(frame);
    const w = decoded.params;
    const modelName = config.spectrumModel === 1 ? "JONSWAP+TMA" : "Phillips";
    const inputs =
      `A = ${w.amplitude}, U = ${w.windSpeed} m/s, ` +
      (config.spectrumModel === 1
        ? `fetch ${w.jonswapFetchMeters / 1000} km, spread ${w.directionalSpreadExponent}, `
        : `smallWave ${w.smallWave}, `) +
      `L = ${w.cascadeLength0}/${w.cascadeLength1}/${w.cascadeLength2} m`;
    const name = `${modelName} ${config.label} (${inputs})`;

    for (const [member, actual, wanted] of [
      ["size", w.size, N],
      ["cascade count", w._pad0, CASCADES],
      ["spectrumModel", w.spectrumModel, config.spectrumModel],
      ["amplitude", w.amplitude, config.amplitude],
      ["windSpeed", w.windSpeed, 12],
      ["wind direction x", w.windX, 1],
      ["wind direction z", w.windZ, 0],
      ["gravity", w.gravity, Math.fround(9.81)],
      ["cascadeLength0", w.cascadeLength0, 379],
      ["cascadeLength1", w.cascadeLength1, 67],
      ["cascadeLength2", w.cascadeLength2, 11],
      ["smallWave", w.smallWave, 1],
      ["dirDamp", w.dirDamp, Math.fround(0.15)],
      ["seabed depth", w._pad1, 0],
      ["jonswapGamma", w.jonswapGamma, Math.fround(3.3)],
      ["jonswapFetchMeters", w.jonswapFetchMeters, 120000],
      ["directionalSpreadExponent", w.directionalSpreadExponent, 8],
      ["merge heightScale", decoded.mergeParams.heightScale, 1],
    ]) {
      assert.equal(
        actual,
        wanted,
        `${name}: the shipped bake uploads ${member} = ${actual}, the calibration is pinned at ${wanted}`,
      );
    }

    const expected = evaluateExpectedSpectrum(decoded);
    // The once-parsed evaluator must agree with the evaluator's own
    // `compileFunction` on a few modes of every cascade.
    const reference = makeSpectrumFunctions(
      decoded.init.code,
      w,
      compileFunction,
    );
    for (let c = 0; c < w._pad0; c++) {
      const lengthM = expected.fns.cascadeLengthAt(c);
      const dk = (2.0 * Math.PI) / lengthM;
      for (const [x, y] of [
        [129, 128],
        [131, 130],
        [140, 150],
        [100, 128],
        [128, 170],
        [200, 60],
      ]) {
        const k = vec2((x - N / 2) * dk, (y - N / 2) * dk);
        const fast = expected.fns.evaluateSpectrumMode(k, c, lengthM, w._pad0);
        const slow = reference.evaluateSpectrumMode(k, c, lengthM, w._pad0);
        assert.ok(
          Math.abs(fast - slow) <= 1e-9 * Math.max(Math.abs(slow), 1e-30),
          `${name}: cascade ${c} mode (${x}, ${y}) P = ${fast} differs from the reference evaluator's ${slow}`,
        );
      }
    }
    const perCascade = expected.perCascadeHs
      .map((v) => v.toFixed(4))
      .join(" / ");
    const result = {
      name,
      expectedHs: expected.hs,
      perCascadeHs: expected.perCascadeHs,
    };
    assert.ok(
      Math.abs(expected.hs / config.expectedHs - 1) <=
        SPECTRUM_CALIBRATION_TOLERANCE,
      `${name}: expected Hs ${expected.hs.toFixed(4)} m (cascades ${perCascade} m, gain ${expected.gain}) must be within ${SPECTRUM_CALIBRATION_TOLERANCE * 100} % of ${config.expectedHs} m`,
    );

    if (config.measureRealised) {
      const realised = measureRealisedSpectrum(decoded, frame);
      const ratio = realised.hs / expected.hs;
      result.realisedHs = realised.hs;
      result.realisedOverExpected = ratio;
      assert.ok(
        ratio >= REALISED_OVER_EXPECTED_BAND[0] &&
          ratio <= REALISED_OVER_EXPECTED_BAND[1],
        `${name}: realised Hs ${realised.hs.toFixed(4)} m over expected ${expected.hs.toFixed(4)} m is ${ratio.toFixed(4)}, outside [${REALISED_OVER_EXPECTED_BAND.join(", ")}], the sampling tolerance of one noise realisation (realised cascades ${realised.perCascadeHs.map((v) => v.toFixed(4)).join(" / ")} m)`,
      );
    }
    results.push(result);
  }
  return results;
}

test("1. Spectral FFT physics: dk^2 Hs calibration, calm-sea zero, 4-azimuth downwind propagation under stepped scene time, 12 h phase wrap, and Gerstner crest convergence", async (t) => {
  const evalAt = (seconds, windX = 1.0, windZ = 0.0, extra = {}) =>
    evaluateSpectralFieldAtSceneTime({ seconds, windX, windZ, ...extra });

  const calmSpeed = await evalAt(1.5, 1.0, 0.0, { windSpeed: 0.0 });
  assert.equal(significantWaveHeight(calmSpeed.dyGrid), 0.0);
  const calmDir = await evalAt(1.5, 0.0, 0.0, { windSpeed: 14.0 });
  assert.equal(significantWaveHeight(calmDir.dyGrid), 0.0);

  const f0 = await evalAt(10.0, 1.0, 0.0);
  const f1 = await evalAt(11.4, 1.0, 0.0);
  assert.ok(Math.abs(f1.shaderTime - f0.shaderTime - 1.4) < 1e-4);
  for (const result of await assertShippedSpectrumCalibration()) {
    t.diagnostic(
      `${result.name}: expected Hs ${result.expectedHs.toFixed(4)} m` +
        (result.realisedHs === undefined
          ? ""
          : `, realised ${result.realisedHs.toFixed(4)} m (ratio ${result.realisedOverExpected.toFixed(4)})`),
    );
  }
  const eastShift = bestShift2D(f0.dyGrid, f1.dyGrid);
  assert.ok(
    eastShift.bestDx >= 4 && Math.abs(eastShift.bestDz) <= 2,
    `east wind must propagate +x: ${JSON.stringify(eastShift)}`,
  );

  for (const [wx, wz, expectSign] of [
    [-1.0, 0.0, (s) => s.bestDx <= -4 && Math.abs(s.bestDz) <= 2],
    [0.0, 1.0, (s) => s.bestDz >= 4 && Math.abs(s.bestDx) <= 2],
    [0.0, -1.0, (s) => s.bestDz <= -4 && Math.abs(s.bestDx) <= 2],
  ]) {
    const a0 = await evalAt(4.0, wx, wz);
    const a1 = await evalAt(5.4, wx, wz);
    const shift = bestShift2D(a0.dyGrid, a1.dyGrid);
    assert.ok(
      expectSign(shift),
      `wind (${wx}, ${wz}) must propagate downwind: ${JSON.stringify(shift)}`,
    );
  }

  const late0 = await evalAt(43200.0, 1.0, 0.0);
  const late1 = await evalAt(43201.4, 1.0, 0.0);
  const lateShift = bestShift2D(late0.dyGrid, late1.dyGrid);
  assert.ok(
    Number.isFinite(significantWaveHeight(late1.dyGrid)) &&
      lateShift.bestDx > 0,
  );

  const crestStats = measureCrestConvergenceAndFoam(f0);
  assert.ok(
    crestStats.meanCrestStep < crestStats.meanTroughStep,
    `Gerstner -lambda must pinch crests (${crestStats.meanCrestStep}) < troughs (${crestStats.meanTroughStep})`,
  );
  assert.ok(crestStats.positiveFoam > 0 && crestStats.foamCrestCov > 0);
});

// Default: one merge dispatch per mip level. With spdMipPyramid on: the merge
// pass and four downsample dispatches.
async function assertSlopeMipChainAndNormal(
  transform,
  { spdMipPyramid = false } = {},
) {
  const api = await loadOceanRenderer(transform ? { transform } : {});
  const { device, log } = createMipAwareDevice();
  const prim = makeOceanPrimitive(spdMipPyramid ? { spdMipPyramid } : {});
  const { grouped } = await stepOceanFrames(
    api,
    device,
    log,
    prim,
    [0.0, 0.5, 1.0],
  );
  const steady = grouped.at(-1);
  assert.ok(steady && steady.length > 0, "steady frame must dispatch compute");

  const liveTex = log.liveTextures();
  const slopeTex = liveTex.find((t) => t.label === "Ocean slope-variance");
  const dispTex = liveTex.find((t) => t.label === "Ocean displacement");
  assert.ok(slopeTex && dispTex, "renderer must allocate slope + displacement");
  assert.equal(slopeTex.mipLevelCount, LOG2N + 1);
  assert.equal(dispTex.mipLevelCount, LOG2N + 1);

  const merges = steady.filter((d) => d.entryPoint === "merge");
  assert.equal(merges.length, spdMipPyramid ? 1 : 1 + LOG2N);

  const readMergeParams = (d) => {
    const ub = bindingsOf(d)[3];
    const dv = new DataView(
      ub.bytes.buffer,
      ub.bytes.byteOffset,
      ub.bytes.byteLength,
    );
    return { size: dv.getUint32(0, true), isMip: dv.getUint32(4, true) };
  };
  assert.deepEqual(readMergeParams(merges[0]), { size: 256, isMip: 0 });
  if (!spdMipPyramid) {
    assert.equal(
      steady.filter((d) => d.entryPoint === "spdDownsample4Mips").length,
      0,
    );
    assert.deepEqual(merges[0].workgroups, [32, 32, CASCADES]);

    const mipSizes = [];
    const mipGroups = [];
    for (let s = 1; s <= LOG2N; s++) {
      const md = merges[s];
      const p = readMergeParams(md);
      assert.equal(p.isMip, s);
      mipSizes.push(p.size);
      mipGroups.push(md.workgroups);
      const byB = (b) =>
        md.bindGroup.descriptor.entries.find((e) => e.binding === b).resource;
      assert.equal(byB(0).baseMipLevel, s - 1);
      assert.equal(byB(4).baseMipLevel, s);
      assert.equal(byB(1).baseMipLevel, s - 1);
      assert.equal(byB(2).baseMipLevel, s);
    }
    assert.deepEqual(mipSizes, [128, 64, 32, 16, 8, 4, 2, 1]);
    assert.deepEqual(
      mipGroups,
      Array.from({ length: 8 }, (_, i) => [
        Math.max(1, 16 >> i),
        Math.max(1, 16 >> i),
        CASCADES,
      ]),
    );
    assertSlopeVarianceDownsample();
    return;
  }
  const activeLayers = merges[0].workgroups[2];
  assert.ok(activeLayers >= 1 && activeLayers <= CASCADES);
  assert.deepEqual(merges[0].workgroups, [32, 32, activeLayers]);

  const spdPasses = steady.filter((d) => d.entryPoint === "spdDownsample4Mips");
  assert.equal(spdPasses.length, 4);
  const readSpdParams = (d) => {
    const ub = bindingsOf(d)[5];
    const dv = new DataView(
      ub.bytes.buffer,
      ub.bytes.byteOffset,
      ub.bytes.byteLength,
    );
    return {
      srcSize: dv.getUint32(0, true),
      firstLayer: dv.getUint32(4, true),
      activeLayers: dv.getUint32(8, true),
    };
  };
  assert.deepEqual(
    spdPasses.map((d) => readSpdParams(d).srcSize),
    [256, 16, 256, 16],
  );
  assert.deepEqual(
    spdPasses.map((d) => d.workgroups),
    [
      [8, 8, activeLayers],
      [1, 1, activeLayers],
      [8, 8, activeLayers],
      [1, 1, activeLayers],
    ],
  );
  for (let i = 0; i < 4; i++) {
    const baseMip = i % 2 === 0 ? 0 : 4;
    const byB = (b) =>
      spdPasses[i].bindGroup.descriptor.entries.find((e) => e.binding === b)
        .resource;
    for (let b = 0; b <= 4; b++) {
      assert.equal(byB(b).baseMipLevel, baseMip + b);
    }
  }
  assertSlopeVarianceDownsample();
}

// The 2x2 slope-variance downsample keeps the LEAN variance of the children.
function assertSlopeVarianceDownsample() {
  const { downsampleSlopeMip2x2 } = compileOceanPhysicsEvaluators().makeMerge(
    makeMergeParams(128, 1),
  );
  const avg = downsampleSlopeMip2x2(
    vec4(0.4, -0.2, 0.2, 0.1),
    vec4(-0.4, 0.2, 0.2, 0.3),
    vec4(0.2, 0.3, 0.13, 0.0),
    vec4(-0.2, -0.3, 0.13, 0.4),
  );
  const leanVar = avg.z - (avg.x * avg.x + avg.y * avg.y);
  assert.ok(Math.abs(avg.x) < 1e-9 && Math.abs(avg.y) < 1e-9 && leanVar > 0.16);
}

function assertSurfaceNormalDependsOnSlopeMap(surfaceSrc = WGSL_SURFACE) {
  const clean = stripComments(preprocess(surfaceSrc, 0, 0));
  const assembleNormal = compileFunction(clean, "assembleOceanWorldNormal", {});
  const dispZero = vec4(0, 0, 0, 0);
  const evalN = (s) =>
    assembleNormal(
      s,
      dispZero,
      1,
      1,
      1,
      vec(0, 1, 0),
      vec(0, 0, 1),
      vec(1, 0, 0),
    );
  const flatN = evalN(vec4(0, 0, 0, 0));
  const tiltedN = evalN(vec4(0.55, -0.35, 0.425, 0));
  assert.ok(
    flatN.x > 0.999 && Math.abs(flatN.y) < 1e-6 && Math.abs(flatN.z) < 1e-6,
  );
  assert.ok(
    tiltedN.y < -0.4 && tiltedN.z > 0.25 && tiltedN.x < 0.88,
    `tilted SlopeMap sample must tilt world normal: ${JSON.stringify(tiltedN)}`,
  );
}

test("2. LEAN 9-mip slope-variance chain (128..1) and SlopeMap-driven world normal", async () => {
  await assertSlopeMipChainAndNormal();
  await assertSlopeMipChainAndNormal(undefined, { spdMipPyramid: true });
  assertSurfaceNormalDependsOnSlopeMap();
});

test("3. 6 km patch edge window, synchronous 12 km rebase, 5,000 km f32 UV wrap & periodic foam lace, simulationEpoch pin, and oceanFftActive flag", async () => {
  runAnchorRebaseFlight();

  const surfaceClean = stripComments(preprocess(WGSL_SURFACE, 0, 0));
  const surfaceConsts = readConstants(surfaceClean);
  const edgeWin = compileFunction(
    surfaceClean,
    "computePatchEdgeWindow",
    surfaceConsts,
  );
  assert.equal(edgeWin(0.0, 0.0, 3000.0), 1.0);
  assert.equal(edgeWin(2400.0, 0.0, 3000.0), 1.0);
  assert.ok(
    edgeWin(2775.0, 0.0, 3000.0) > 0.1 && edgeWin(2775.0, 0.0, 3000.0) < 0.9,
  );
  assert.equal(edgeWin(3000.0, 0.0, 3000.0), 0.0);

  const foamLace = compileFunction(surfaceClean, "evaluateFoamLace", {
    ...surfaceConsts,
    __functions: MATH_EXT,
  });
  assert.ok(
    Math.abs(
      foamLace(vec2(0.37, 0.81), 1.0) -
        foamLace(vec2(20160.37, -15120.19), 1.0),
    ) < 1e-7,
  );

  const facade = new GlobeWaterOcean({
    primitives: { add() {}, remove() {} },
  });
  const pinnedEpoch = JulianDate.fromIso8601("2026-06-21T16:00:00Z");
  facade.verticalDatum = VerticalDatum.ELLIPSOID;
  facade.simulationEpoch = pinnedEpoch;
  facade.enabled = true;
  const backing = facade.primitive;
  assert.equal(backing._epochPinned, true);

  const api = await loadOceanRenderer();
  const sampleWarmupSlot = async (pinned, configureFrame) => {
    const { device, log } = createMipAwareDevice();
    const p = makeOceanPrimitive({ _foamStrength: 1.0, _epochPinned: pinned });
    const { states } = await stepOceanFrames(
      api,
      device,
      log,
      p,
      [0.0, 0.5, 1.0],
      configureFrame,
    );
    const ub = new Float32Array(
      log.liveBuffers().find((b) => b.label === "Ocean UB").bytes.buffer,
    );
    return { states, slot23: ub[23] };
  };
  const unpinned = await sampleWarmupSlot(false, (fsObj) => {
    fsObj.waterSimulationEpoch = pinnedEpoch;
  });
  assert.equal(unpinned.states[0].oceanFftActive, undefined);
  assert.equal(unpinned.states.at(-1).oceanFftActive, true);
  assert.ok(unpinned.slot23 < 0.05);
  const pinned = await sampleWarmupSlot(true);
  assert.ok(Math.abs(pinned.slot23 - 1.0) < 1e-6);

  const sleepFs = {
    oceanFftActive: true,
    context: {
      isWebGPU: true,
      uniformState: {},
      getFeatureRenderer: () => ({ update() {} }),
    },
    camera: {
      positionWC: Cartesian3.fromRadians(0, 0, 25000.0, Ellipsoid.WGS84),
    },
    time: pinnedEpoch,
  };
  backing.update(sleepFs);
  assert.equal(sleepFs.oceanFftActive, false);
});

test("4. BEHAVIOURAL MUTANTS: M-A, M-B, M-C, M-D, MY-4, MY-13, the unwrapped phase and the dropped phase fail with AssertionError", async () => {
  const rejectsAssert = (fn) => assert.rejects(fn, { code: "ERR_ASSERTION" });

  // The renderer compiles the rewritten initial-spectrum text, so the recorded
  // dispatch, and the expectation read from it, carry the mutant.
  let mAApplied = 0;
  const mATransform = (file, text) => {
    if (!isInitialSpectrum(file)) {
      return text;
    }
    mAApplied += 1;
    return mutateOrFail(
      text,
      (s) => s.replaceAll("(dk * dk) *", "1.0 *"),
      "M-A omit dk^2",
    );
  };
  await assert.rejects(
    () =>
      assertShippedSpectrumCalibration({
        transform: mATransform,
        configurations: SPECTRUM_CALIBRATION_CONFIGURATIONS.slice(0, 1),
      }),
    (error) => {
      assert.equal(error.code, "ERR_ASSERTION");
      assert.match(error.message, /expected Hs .* must be within 3 %/s);
      return true;
    },
  );
  assert.ok(mAApplied >= 1, "M-A must reach the renderer's shader text");

  // The initial-spectrum kernel's normalisation constant dropped to 1.0 makes
  // every cascade 1.414 times taller. The analytic expectation does not read
  // that constant, so only the realised height, measured on the dispatched
  // kernel, can reject it.
  let mNormApplied = 0;
  const mNormTransform = (file, text) => {
    if (!isInitialSpectrum(file)) {
      return text;
    }
    mNormApplied += 1;
    return mutateOrFail(
      text,
      (s) => s.replace("let invSqrt2 = 0.70710678118;", "let invSqrt2 = 1.0;"),
      "M-NORM initialSpectrum normalisation 1/sqrt(2) -> 1",
    );
  };
  await assert.rejects(
    () =>
      assertShippedSpectrumCalibration({
        transform: mNormTransform,
        configurations: SPECTRUM_CALIBRATION_CONFIGURATIONS.slice(0, 1),
      }),
    (error) => {
      assert.equal(error.code, "ERR_ASSERTION");
      assert.match(
        error.message,
        /realised Hs .* over expected .* is 1\.37\d+, outside/s,
      );
      return true;
    },
  );
  assert.ok(mNormApplied >= 1, "M-NORM must reach the renderer's shader text");

  const mBTime = mutateOrFail(
    WGSL_TIME,
    (s) =>
      s
        .replace(
          "let ep = vec2<f32>(cos(phase), -sin(phase));",
          "let ep = vec2<f32>(cos(phase), sin(phase));",
        )
        .replace(
          "let em = vec2<f32>(cos(phase), sin(phase));",
          "let em = vec2<f32>(cos(phase), -sin(phase));",
        ),
    "M-B upwind sign",
  );
  await rejectsAssert(async () => {
    const ev = compileOceanPhysicsEvaluators({ timeSrc: mBTime });
    const a0 = await evaluateSpectralFieldAtSceneTime({
      seconds: 10,
      evaluators: ev,
    });
    const a1 = await evaluateSpectralFieldAtSceneTime({
      seconds: 11.4,
      evaluators: ev,
    });
    assert.ok(bestShift2D(a0.dyGrid, a1.dyGrid).bestDx > 0);
  });

  const mCMerge = mutateOrFail(
    WGSL_MERGE,
    (s) =>
      s.replace(
        "vec4<f32>(-lambda * dx, dy, -lambda * dz, foam)",
        "vec4<f32>(lambda * dx, dy, lambda * dz, foam)",
      ),
    "M-C +lambda trough pinch",
  );
  await rejectsAssert(async () => {
    const ev = compileOceanPhysicsEvaluators({ mergeSrc: mCMerge });
    const f = await evaluateSpectralFieldAtSceneTime({
      seconds: 10,
      evaluators: ev,
    });
    assert.ok(
      measureCrestConvergenceAndFoam(f).meanCrestStep <
        measureCrestConvergenceAndFoam(f).meanTroughStep,
    );
  });

  const MutatedPrim = (
    await importMutated(
      path.join(ENGINE_SRC, "Scene/OceanSurfacePrimitive.js"),
      [
        [
          "    establishAnchorBasis(this, subpoint, ellipsoid);\n    offE = 0.0;\n    offN = 0.0;",
          "    this._a0 = undefined;\n    return;",
        ],
      ],
    )
  ).default;
  assert.throws(() => runAnchorRebaseFlight(MutatedPrim), {
    code: "ERR_ASSERTION",
  });

  // The accumulated phase is never wrapped, so the float32 UV grows without
  // bound over a long flight.
  const MutatedUnwrapped = (
    await importMutated(
      path.join(ENGINE_SRC, "Scene/OceanSurfacePrimitive.js"),
      [
        [
          "  const r = value % 1.0;\n  return r < 0.0 ? r + 1.0 : r;",
          "  return value;",
        ],
      ],
    )
  ).default;
  assert.throws(() => runAnchorRebaseFlight(MutatedUnwrapped), {
    code: "ERR_ASSERTION",
  });

  // A rebase drops the accumulated fractional phase instead of carrying it, so
  // the waves jump by the fraction at the rebase.
  const MutatedPhaseDropped = (
    await importMutated(
      path.join(ENGINE_SRC, "Scene/OceanSurfacePrimitive.js"),
      [
        [
          "    if (Math.abs(offE) <= L * 256.0 && Math.abs(offN) <= L * 256.0) {",
          "    if (false && Math.abs(offE) <= L * 256.0 && Math.abs(offN) <= L * 256.0) {",
        ],
      ],
    )
  ).default;
  assert.throws(() => runAnchorRebaseFlight(MutatedPhaseDropped), {
    code: "ERR_ASSERTION",
  });

  // MY-4: the per-level merge loop never runs (default), and the downsample
  // dispatches never record (spdMipPyramid on).
  const mY4 = mutation(
    "WebGPUOceanSpdAndMultiRate.ts",
    "for (let s = 1; s <= dims.log2n; s++) {\n    const bg = cache.mipBindGroups[s - 1];",
    "for (let s = 1; false && s <= dims.log2n; s++) {\n    const bg = cache.mipBindGroups[s - 1];",
  );
  await rejectsAssert(() => assertSlopeMipChainAndNormal(mY4));
  assert.equal(mY4.applied(), 1);
  const mY4Spd = mutation(
    "WebGPUOceanSpdAndMultiRate.ts",
    "    recordOceanSpdMipDispatches(computePass, cache, activeLayers)\n  ) {",
    "    false\n  ) {",
  );
  await rejectsAssert(() =>
    assertSlopeMipChainAndNormal(mY4Spd, { spdMipPyramid: true }),
  );
  assert.equal(mY4Spd.applied(), 1);

  const mY13 = mutateOrFail(
    WGSL_SURFACE,
    (s) =>
      s
        .replace("slopeSample.x + cascadeRippleE", "0.0 + cascadeRippleE")
        .replace("slopeSample.y + cascadeRippleN", "0.0 + cascadeRippleN"),
    "MY-13 ignore SlopeMap",
  );
  assert.throws(() => assertSurfaceNormalDependsOnSlopeMap(mY13), {
    code: "ERR_ASSERTION",
  });
});
