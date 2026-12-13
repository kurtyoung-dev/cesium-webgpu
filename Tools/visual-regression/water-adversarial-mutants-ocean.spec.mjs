// water-adversarial-mutants-ocean.spec.mjs — behavioral adversarial mutant suite for the WebGPU FFT spectral ocean compute chain and GPU resource lifecycle.
// @purpose Executes the real 5-shader Stockham FFT ocean pipeline (OceanInitialSpectrum -> OceanTwiddle -> OceanTimeSpectrum -> OceanStockhamIFFT -> OceanMerge) via compileComputeModule and the real WebGPUOceanRenderer / WebGPUGlobeSurfaceTextures lifecycle over createRecordingDevice, killing ADV-1a, ADV-1b, ADV-2a, ADV-2b (W6A-X6), ADV-4a, ADV-4b, and ADV-4c with AssertionError.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { engineShaderPath } from "./lib/engine-shader-source.mjs";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
} from "./lib/ocean-fft-device-harness.mjs";
import { compileComputeModule } from "./lib/wgsl-compute-exec.mjs";
import {
  assertBehavioralMutantTurnsRed,
  readLf,
} from "./water-spec-mutants.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_WEBGPU_DIR = path.resolve(
  HERE,
  "../../packages/engine/Source/Renderer/WebGPU",
);

const INIT_SPECTRUM_PATH = engineShaderPath(
  "Shaders/WebGPU/Ocean/OceanInitialSpectrum.wgsl",
);
const TWIDDLE_PATH = engineShaderPath("Shaders/WebGPU/Ocean/OceanTwiddle.wgsl");
const TIME_SPECTRUM_PATH = engineShaderPath(
  "Shaders/WebGPU/Ocean/OceanTimeSpectrum.wgsl",
);
const STOCKHAM_IFFT_PATH = engineShaderPath(
  "Shaders/WebGPU/Ocean/OceanStockhamIFFT.wgsl",
);
const MERGE_PATH = engineShaderPath("Shaders/WebGPU/Ocean/OceanMerge.wgsl");

const OCEAN_RENDERER_PATH = path.join(
  ENGINE_WEBGPU_DIR,
  "WebGPUOceanRenderer.ts",
);
const GLOBE_TEXTURES_PATH = path.join(
  ENGINE_WEBGPU_DIR,
  "WebGPUGlobeSurfaceTextures.ts",
);
const WATER_MASKS_PATH = path.join(
  ENGINE_WEBGPU_DIR,
  "WebGPUGlobeSurfaceWaterMasks.ts",
);

const N = 256;
const LOG2_N = 8;
const CASCADES = 3;

// Standard WGSL math builtins used by OceanInitialSpectrum / OceanTimeSpectrum /
// OceanMerge that wgsl-compute-exec resolves as module-level f32 functions.
const OCEAN_COMPUTE_PRELUDE = `
fn max(a: f32, b: f32) -> f32 { return select(b, a, a > b); }
fn min(a: f32, b: f32) -> f32 { return select(b, a, a < b); }
fn clamp(x: f32, lo: f32, hi: f32) -> f32 { return min(max(x, lo), hi); }
fn dot(a: vec2<f32>, b: vec2<f32>) -> f32 { return a.x * b.x + a.y * b.y; }
fn length(v: vec2<f32>) -> f32 { return sqrt(dot(v, v)); }
fn exp(x: f32) -> f32 {
  let xc = clamp(x, -80.0, 80.0);
  var h = xc * 0.0009765625;
  var s = 1.0 + h * (1.0 + h * (0.5 + h * 0.16666667));
  for (var iter: u32 = 0u; iter < 10u; iter = iter + 1u) {
    s = s * s;
  }
  return s;
}
fn log(x: f32) -> f32 {
  var y = max(x, 1.0e-18);
  for (var iter: u32 = 0u; iter < 10u; iter = iter + 1u) {
    y = sqrt(y);
  }
  let u = (y - 1.0) / (y + 1.0);
  let u2 = u * u;
  return 2048.0 * u * (1.0 + u2 * (0.33333334 + u2 * 0.2));
}
fn pow(a: f32, b: f32) -> f32 {
  return exp(b * log(max(a, 1.0e-18)));
}
fn tanh(x: f32) -> f32 {
  let e2 = exp(2.0 * clamp(x, -10.0, 10.0));
  return (e2 - 1.0) / (e2 + 1.0);
}
`;

const compiledKernelCache = new Map();

function prepareComputeWgsl(source, withPrelude) {
  if (!withPrelude) {
    return source;
  }
  return `${OCEAN_COMPUTE_PRELUDE}\n${source}`;
}

function getCompiledKernel(source, { withPrelude = false } = {}) {
  const prepared = prepareComputeWgsl(source, withPrelude);
  let mod = compiledKernelCache.get(prepared);
  if (!mod) {
    mod = compileComputeModule(prepared);
    compiledKernelCache.set(prepared, mod);
  }
  return mod;
}

function makeTexture(
  width,
  height,
  format,
  data = null,
  depthOrArrayLayers = CASCADES,
) {
  return {
    width,
    height,
    depthOrArrayLayers,
    format,
    data: data ?? new Float32Array(width * height * depthOrArrayLayers * 4),
  };
}

function packWords(spec) {
  const bytes = new Uint8Array(spec.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < spec.length; i++) {
    const [kind, value] = spec[i];
    if (kind === "u32") {
      view.setUint32(i * 4, value >>> 0, true);
    } else {
      view.setFloat32(i * 4, value, true);
    }
  }
  return { bytes };
}

// Deterministic 3-cascade Box-Muller Gaussian noise texture in WebGPUOceanComputeChain's layout (3 rgba32float layers; its own LCG generator, .xy filled).
function buildDeterministicNoiseTexture(size) {
  const total = CASCADES * size * size;
  const data = new Float32Array(total * 4);
  let state = 0x9e3779b9;
  const nextUnit = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296.0;
  };
  for (let i = 0; i < total; i++) {
    const u1 = Math.max(nextUnit(), 1e-7);
    const u2 = nextUnit();
    const mag = Math.sqrt(-2.0 * Math.log(u1));
    const ang = 2.0 * Math.PI * u2;
    data[i * 4] = Math.fround(mag * Math.cos(ang));
    data[i * 4 + 1] = Math.fround(mag * Math.sin(ang));
  }
  return makeTexture(size, size, "rgba32float", data, CASCADES);
}

const SHARED_NOISE_TEX = buildDeterministicNoiseTexture(N);
const twiddleTextureCache = new Map();

function getTwiddleTexture(twiddleSource) {
  let tex = twiddleTextureCache.get(twiddleSource);
  if (!tex) {
    const mod = getCompiledKernel(twiddleSource, { withPrelude: false });
    tex = makeTexture(LOG2_N, N, "rgba32float", null, 1);
    const ub = packWords([
      ["u32", N],
      ["u32", LOG2_N],
      ["u32", 0],
      ["u32", 0],
    ]);
    mod.dispatch("precompute", { 0: tex, 1: ub }, [LOG2_N, N / 64, 1]);
    twiddleTextureCache.set(twiddleSource, tex);
  }
  return tex;
}

const h0Cache = new Map();
const stockhamFieldCache = new Map();

function getInitialSpectrumTexture(initSource, p = {}) {
  const {
    patchLength = 250.0,
    gravity = 9.81,
    windX = 1.0,
    windZ = 0.0,
    windSpeed = 15.0,
    amplitude = 4.5,
    smallWave = 0.25,
    dirDamp = 0.05,
    spectrumModel = 1,
  } = p;
  const key = JSON.stringify([
    initSource,
    patchLength,
    gravity,
    windX,
    windZ,
    windSpeed,
    amplitude,
    smallWave,
    dirDamp,
    spectrumModel,
  ]);
  let h0 = h0Cache.get(key);
  if (!h0) {
    const mod = getCompiledKernel(initSource, { withPrelude: true });
    h0 = makeTexture(N, N, "rgba32float");
    const ub = packWords([
      ["u32", N],
      ["u32", CASCADES],
      ["f32", patchLength],
      ["f32", gravity],
      ["f32", windX],
      ["f32", windZ],
      ["f32", windSpeed],
      ["f32", amplitude],
      ["f32", smallWave],
      ["f32", dirDamp],
      ["f32", 0.0],
      ["u32", spectrumModel],
      ["f32", patchLength],
      ["f32", 42.0],
      ["f32", 7.0],
      ["f32", 3.3],
      ["f32", 120000.0],
      ["f32", 8.0],
      ["f32", 0.0],
      ["f32", 0.0],
    ]);
    mod.dispatch("initialSpectrum", { 0: SHARED_NOISE_TEX, 1: h0, 2: ub }, [
      N / 8,
      N / 8,
      CASCADES,
    ]);
    h0Cache.set(key, h0);
  }
  return h0;
}

function runStockhamSpatialFields(ctx, params) {
  const initSource = ctx.readSource(INIT_SPECTRUM_PATH);
  const twiddleSource = ctx.readSource(TWIDDLE_PATH);
  const timeSource = ctx.readSource(TIME_SPECTRUM_PATH);
  const stockhamSource = ctx.readSource(STOCKHAM_IFFT_PATH);
  const { patchLength = 250.0, gravity = 9.81, time = 2.1 } = params;
  const cacheKey = JSON.stringify([
    initSource,
    twiddleSource,
    timeSource,
    stockhamSource,
    params,
  ]);
  let fields = stockhamFieldCache.get(cacheKey);
  if (!fields) {
    const h0 = getInitialSpectrumTexture(initSource, params);
    const twiddle = getTwiddleTexture(twiddleSource);
    const timeMod = getCompiledKernel(timeSource, { withPrelude: true });
    const stockhamMod = getCompiledKernel(stockhamSource);
    const specDyDx = makeTexture(N, N, "rg32float");
    const specDz = makeTexture(N, N, "rg32float");
    const timeUb = packWords([
      ["u32", N],
      ["u32", CASCADES],
      ["f32", patchLength],
      ["f32", gravity],
      ["f32", time],
      ["f32", 0.0],
      ["f32", patchLength],
      ["f32", 42.0],
      ["f32", 7.0],
      ["f32", 0.0],
      ["f32", 0.0],
      ["f32", 0.0],
    ]);
    timeMod.dispatch("evolve", { 0: h0, 1: specDyDx, 2: specDz, 3: timeUb }, [
      N / 8,
      N / 8,
      CASCADES,
    ]);
    const stockhamUb = packWords([
      ["u32", 0],
      ["u32", CASCADES],
      ["u32", 0],
      ["u32", 0],
    ]);
    const rowDyDx = makeTexture(N, N, "rg32float");
    const rowDz = makeTexture(N, N, "rg32float");
    stockhamMod.dispatch(
      "horizontalStockham",
      {
        0: twiddle,
        1: specDyDx,
        2: specDz,
        3: rowDyDx,
        4: rowDz,
        5: stockhamUb,
      },
      [N, CASCADES, 1],
    );
    const fieldDyDx = makeTexture(N, N, "rg32float");
    const fieldDz = makeTexture(N, N, "rg32float");
    stockhamMod.dispatch(
      "verticalStockham",
      {
        0: twiddle,
        1: rowDyDx,
        2: rowDz,
        3: fieldDyDx,
        4: fieldDz,
        5: stockhamUb,
      },
      [N, CASCADES, 1],
    );
    fields = { fieldDyDx, fieldDz };
    stockhamFieldCache.set(cacheKey, fields);
  }
  return fields;
}

function runMergePass(mergeSource, fieldDyDx, fieldDz, opts = {}) {
  const {
    patchLength = 250.0,
    choppiness = 1.4,
    heightScale = 1.0,
    foamThreshold = 0.92,
    foamScale = 1.8,
  } = opts;
  const mergeMod = getCompiledKernel(mergeSource, { withPrelude: true });
  const dispTex = makeTexture(N, N, "rgba16float");
  const slopeTex = makeTexture(N, N, "rgba16float");
  const mergeUb = packWords([
    ["u32", N],
    ["u32", 0],
    ["f32", patchLength],
    ["f32", choppiness],
    ["f32", heightScale],
    ["f32", foamThreshold],
    ["f32", foamScale],
    ["f32", CASCADES],
    ["f32", patchLength],
    ["f32", 42.0],
    ["f32", 7.0],
    ["f32", 0.0],
  ]);
  mergeMod.dispatch(
    "merge",
    { 0: fieldDyDx, 1: fieldDz, 2: dispTex, 3: mergeUb, 4: slopeTex },
    [N / 8, N / 8, CASCADES],
  );
  return { dispTex, slopeTex };
}

function runCrestFoamJacobianGate(ctx) {
  const patchLength = 250.0;
  const choppiness = 1.4;
  const { fieldDyDx, fieldDz } = runStockhamSpatialFields(ctx, {
    patchLength,
    windX: 1.0,
    windZ: 0.0,
    windSpeed: 15.0,
    amplitude: 4.5,
    smallWave: 0.25,
    dirDamp: 0.05,
    time: 2.1,
  });
  const mergeSource = ctx.readSource(MERGE_PATH);
  const { dispTex } = runMergePass(mergeSource, fieldDyDx, fieldDz, {
    patchLength,
    choppiness,
    foamThreshold: 0.92,
    foamScale: 1.8,
  });
  // Unclamped linear Jacobian readout (`foam = clamp((3.5 - J) * 0.2, 0, 1)`)
  // recovers OceanMerge.wgsl's exact `jacobian` across J in (-1.5, 3.5).
  const { dispTex: linearJTex } = runMergePass(
    mergeSource,
    fieldDyDx,
    fieldDz,
    {
      patchLength,
      choppiness,
      foamThreshold: 3.5,
      foamScale: 0.2,
    },
  );

  const count = N * N;
  const dyArr = new Float64Array(count);
  const foamArr = new Float64Array(count);
  const jacArr = new Float64Array(count);
  let sumDy = 0.0;
  let sumFoam = 0.0;
  let sumJac = 0.0;
  let minJ = Infinity;
  let dyAtMinJ = 0.0;

  for (let i = 0; i < count; i++) {
    const dy = dispTex.data[i * 4 + 1];
    const foam = dispTex.data[i * 4 + 3];
    const linFoam = linearJTex.data[i * 4 + 3];
    const jac = 3.5 - linFoam / 0.2;
    dyArr[i] = dy;
    foamArr[i] = foam;
    jacArr[i] = jac;
    sumDy += dy;
    sumFoam += foam;
    sumJac += jac;
    if (jac < minJ) {
      minJ = jac;
      dyAtMinJ = dy;
    }
  }

  const meanDy = sumDy / count;
  const meanFoam = sumFoam / count;
  const meanJac = sumJac / count;
  let varDy = 0.0;
  let covDyJac = 0.0;
  let covDyFoam = 0.0;
  for (let i = 0; i < count; i++) {
    const dDy = dyArr[i] - meanDy;
    varDy += dDy * dDy;
    covDyJac += dDy * (jacArr[i] - meanJac);
    covDyFoam += dDy * (foamArr[i] - meanFoam);
  }
  const stdDy = Math.sqrt(varDy / count);
  covDyJac /= count;
  covDyFoam /= count;

  let crestFoamSum = 0.0;
  let crestCount = 0;
  let troughFoamSum = 0.0;
  let troughCount = 0;
  for (let i = 0; i < count; i++) {
    if (dyArr[i] >= meanDy + stdDy) {
      crestFoamSum += foamArr[i];
      crestCount += 1;
    } else if (dyArr[i] <= meanDy - stdDy) {
      troughFoamSum += foamArr[i];
      troughCount += 1;
    }
  }
  assert.ok(crestCount > 0 && troughCount > 0, "expected non-empty tails");
  const crestMeanFoam = crestFoamSum / crestCount;
  const troughMeanFoam = troughFoamSum / troughCount;

  assert.ok(
    covDyJac < -1e-3,
    `expected negative cov(dy, J) < -1e-3 on wave crests, got ${covDyJac}`,
  );
  assert.ok(
    covDyFoam > 1e-4,
    `expected positive crest-foam covariance > 1e-4, got ${covDyFoam}`,
  );
  assert.ok(
    crestMeanFoam > 1.5 * Math.max(troughMeanFoam, 1e-6),
    `expected crest foam (${crestMeanFoam}) > 1.5x trough foam (${troughMeanFoam})`,
  );
  assert.ok(
    dyAtMinJ > meanDy + 0.5 * stdDy,
    `expected min(J)=${minJ} to occur on a crest (dy=${dyAtMinJ}), meanDy=${meanDy}, stdDy=${stdDy}`,
  );
}

function measureDownwindPeakShift(dy0, dy1, maxLag = 12, sampleStride = 2) {
  let bestScore = -Infinity;
  let bestDx = 0;
  let bestDz = 0;
  for (let lagZ = -maxLag; lagZ <= maxLag; lagZ++) {
    for (let lagX = -maxLag; lagX <= maxLag; lagX++) {
      let score = 0.0;
      for (let y = 0; y < N; y += sampleStride) {
        const y1 = (y + lagZ + N) % N;
        for (let x = 0; x < N; x += sampleStride) {
          const x1 = (x + lagX + N) % N;
          score += dy0[(y * N + x) * 4 + 1] * dy1[(y1 * N + x1) * 4 + 1];
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestDx = lagX;
        bestDz = lagZ;
      }
    }
  }
  return { bestDx, bestDz, bestScore };
}

function runDownwindPropagationGate(ctx) {
  const azimuthsDeg = [0, 90, 180, 225];
  const mergeSource = ctx.readSource(MERGE_PATH);
  for (const deg of azimuthsDeg) {
    const rad = (deg * Math.PI) / 180.0;
    const windX = Math.cos(rad);
    const windZ = Math.sin(rad);
    const common = {
      patchLength: 250.0,
      windX,
      windZ,
      windSpeed: 14.0,
      amplitude: 4.0,
      smallWave: 0.35,
      dirDamp: 0.0,
    };
    const f0 = runStockhamSpatialFields(ctx, { ...common, time: 0.0 });
    const f1 = runStockhamSpatialFields(ctx, { ...common, time: 1.6 });
    const m0 = runMergePass(mergeSource, f0.fieldDyDx, f0.fieldDz, {
      patchLength: 250.0,
      choppiness: 1.0,
    });
    const m1 = runMergePass(mergeSource, f1.fieldDyDx, f1.fieldDz, {
      patchLength: 250.0,
      choppiness: 1.0,
    });
    const { bestDx, bestDz } = measureDownwindPeakShift(
      m0.dispTex.data,
      m1.dispTex.data,
    );
    const shiftMag = Math.hypot(bestDx, bestDz);
    const downwindDot = bestDx * windX + bestDz * windZ;
    const crossMag = Math.abs(-windZ * bestDx + windX * bestDz);
    assert.ok(
      shiftMag >= 1.0,
      `azimuth ${deg} deg: expected non-zero wave propagation shift, got (${bestDx}, ${bestDz})`,
    );
    assert.ok(
      downwindDot > 0.7 * shiftMag,
      `azimuth ${deg} deg: expected strictly downwind shift along (${windX.toFixed(3)}, ${windZ.toFixed(3)}), got (${bestDx}, ${bestDz}), dot=${downwindDot}`,
    );
    assert.ok(
      crossMag < downwindDot,
      `azimuth ${deg} deg: cross-wind drift (${crossMag}) exceeded downwind advance (${downwindDot})`,
    );
  }
}

function assertCommandBindsOnlyLiveResources(command, contextLabel) {
  assert.ok(command, `${contextLabel}: expected emitted WebGPUDrawCommand`);
  for (const vb of command.vertexBuffers ?? []) {
    assert.equal(
      vb.destroyed,
      false,
      `${contextLabel}: destroyed vertex buffer bound on draw command`,
    );
  }
  if (command.indexBuffer) {
    assert.equal(
      command.indexBuffer.destroyed,
      false,
      `${contextLabel}: destroyed index buffer bound on draw command`,
    );
  }
  const groups = [...(command.bindGroups ?? [])];
  for (const resolver of command.bindGroupResolvers ?? []) {
    const resolved = resolver(0);
    if (resolved) {
      groups.push(resolved);
    }
  }
  for (const bg of groups) {
    for (const entry of bg?.resolvedEntries ?? []) {
      if (entry.texture) {
        assert.equal(
          entry.texture.destroyed,
          false,
          `${contextLabel}: destroyed GPUTexture (${entry.texture.label}) bound at binding ${entry.binding}`,
        );
      }
      if (entry.buffer) {
        assert.equal(
          entry.buffer.destroyed,
          false,
          `${contextLabel}: destroyed GPUBuffer (${entry.buffer.label}) bound at binding ${entry.binding}`,
        );
      }
    }
  }
}

async function runOceanRendererToggleLifecycleGate(ctx) {
  const api = await loadOceanRenderer({
    transform: (absPosix) => ctx.readSource(absPosix),
  });
  const { device, log } = createRecordingDevice();
  const prim = makeOceanPrimitive();

  for (let frame = 0; frame < 3; frame++) {
    log.beginFrame(frame);
    const fs = makeOceanFrameState(device, {
      frameNumber: frame,
      seconds: frame / 60,
    });
    api.updateWebGPUOcean(prim, fs);
    await new Promise((done) => setImmediate(done));
  }

  const baselineTextures = log.liveTextures().length;
  const baselineBuffers = log.liveBuffers().length;
  assert.ok(baselineTextures > 0, "expected live ocean GPU textures");
  assert.ok(baselineBuffers > 0, "expected live ocean GPU buffers");

  for (let step = 0; step < 20; step++) {
    const frameNumber = 3 + step;
    log.beginFrame(frameNumber);
    const fs = makeOceanFrameState(device, {
      frameNumber,
      seconds: frameNumber / 60,
    });
    fs.context.scenePipelineFormat =
      step % 2 === 0 ? "bgra8unorm" : "rgba16float";
    fs.context._msaaSamples = step % 3 === 0 ? 4 : 1;
    fs.context._scenePipelineFormatGeneration = step + 1;
    fs.useLogDepth = step % 2 === 1;

    api.updateWebGPUOcean(prim, fs);
    await new Promise((done) => setImmediate(done));

    // Second frame at the toggled state resolves the async render pipeline and
    // records the draw command against the live OceanCache resources.
    log.beginFrame(frameNumber * 100 + 1);
    const steadyFs = makeOceanFrameState(device, {
      frameNumber: frameNumber * 100 + 1,
      seconds: (frameNumber + 0.5) / 60,
    });
    steadyFs.context.scenePipelineFormat = fs.context.scenePipelineFormat;
    steadyFs.context._msaaSamples = fs.context._msaaSamples;
    steadyFs.context._scenePipelineFormatGeneration =
      fs.context._scenePipelineFormatGeneration;
    steadyFs.useLogDepth = fs.useLogDepth;
    api.updateWebGPUOcean(prim, steadyFs);

    assert.equal(
      log.liveTextures().length,
      baselineTextures,
      `toggle ${step}: liveTextures grew from ${baselineTextures} to ${log.liveTextures().length}`,
    );
    assert.equal(
      log.liveBuffers().length,
      baselineBuffers,
      `toggle ${step}: liveBuffers grew from ${baselineBuffers} to ${log.liveBuffers().length}`,
    );
    assert.equal(
      steadyFs.commandList.length,
      1,
      `toggle ${step}: expected 1 ocean draw command`,
    );
    assertCommandBindsOnlyLiveResources(
      steadyFs.commandList[0],
      `toggle ${step}`,
    );
  }

  api.destroyWebGPUOceanResources(prim);
  assert.equal(
    log.liveTextures().length,
    0,
    "destroyWebGPUOceanResources must release all ocean GPUTextures",
  );
  assert.equal(
    log.liveBuffers().length,
    0,
    "destroyWebGPUOceanResources must release all ocean GPUBuffers",
  );
}

async function runWaterMaskDeferredRetireGate(ctx) {
  globalThis.ImageBitmap ??= class ImageBitmap {};
  globalThis.HTMLCanvasElement ??= class HTMLCanvasElement {};
  globalThis.HTMLImageElement ??= class HTMLImageElement {};

  const unmutatedWaterMasks = readLf(WATER_MASKS_PATH);
  const currentWaterMasks = ctx.readSource(WATER_MASKS_PATH);
  const overrides =
    currentWaterMasks !== unmutatedWaterMasks
      ? [
          {
            basename: "WebGPUGlobeSurfaceWaterMasks.ts",
            mutate: () => currentWaterMasks,
            label: "water-masks-mutant",
          },
        ]
      : [];

  const globeTexturesMod = await bundle({
    path: GLOBE_TEXTURES_PATH,
    source: ctx.readSource(GLOBE_TEXTURES_PATH),
    real: ["WebGPUGlobeSurfaceWaterMasks.ts", "WebGPUGlobeSurfaceTypes.ts"],
    overrides,
  });

  const { device, log } = createRecordingDevice({ asyncPipelines: false });
  const deferredDestroyQueue = [];
  const host = {
    _device: device,
    _imageryTextureCache: new Map(),
    _waterMaskTextureCache: new Map(),
    _webgpuContext: {
      enqueueTextureMipGeneration: () => false,
      scheduleTextureDestroy(tex) {
        if (tex) {
          deferredDestroyQueue.push(tex);
        }
      },
      noteInlineTextureDestroy() {},
    },
    _diagShouldLog: () => false,
  };

  for (let cycle = 0; cycle < 20; cycle++) {
    const wm = {
      _id: `hydro_${cycle}`,
      _webgpuSource: {
        width: 4,
        height: 4,
        arrayBufferView: new Uint8Array(16).fill(255),
        waterProviderMask: true,
      },
    };
    const view = globeTexturesMod.getOrCreateWaterMaskTexture(host, wm);
    assert.ok(view?.texture, `cycle ${cycle}: expected water-mask view`);
    assert.equal(view.texture.destroyed, false);

    // Tile eviction happens mid-frame while an open pass still binds `view`:
    // retirement must defer `texture.destroy()` until after `queue.submit()`.
    wm._webgpuTextureCacheCleanup();
    assert.equal(
      view.texture.destroyed,
      false,
      `cycle ${cycle}: water-mask GPUTexture destroyed inline before queue.submit`,
    );

    device.queue.submit([]);
    for (const retired of deferredDestroyQueue.splice(0)) {
      retired.destroy();
    }
    assert.equal(
      view.texture.destroyed,
      true,
      `cycle ${cycle}: water-mask GPUTexture was not destroyed on post-submit flush`,
    );
    assert.equal(
      log.liveTextures().length,
      0,
      `cycle ${cycle}: expected 0 live water-mask textures after post-submit flush`,
    );
  }
}

function killAnchor(label, file, anchor, replacement, gateFn) {
  return assertBehavioralMutantTurnsRed(
    label,
    [{ file, replacements: [[anchor, replacement]] }],
    gateFn,
  );
}

test("ADV-1: Stockham FFT + OceanMerge concentrates Jacobian folding and foam on wave crests and kills ADV-1a & ADV-1b", async () => {
  await killAnchor(
    "ADV-1a (OceanMerge Jacobian sign flip)",
    MERGE_PATH,
    "  let jxx = 1.0 - lambda * dDxdx;\n  let jzz = 1.0 - lambda * dDzdz;",
    "  let jxx = 1.0 + lambda * dDxdx;\n  let jzz = 1.0 + lambda * dDzdz;",
    runCrestFoamJacobianGate,
  );
  await killAnchor(
    "ADV-1b (OceanTimeSpectrum +kxN/+kzN trough-sharpening flip)",
    TIME_SPECTRUM_PATH,
    "  let dx = cmul(vec2<f32>(0.0, -kxN), h);\n  let dz = cmul(vec2<f32>(0.0, -kzN), h);",
    "  let dx = cmul(vec2<f32>(0.0, kxN), h);\n  let dz = cmul(vec2<f32>(0.0, kzN), h);",
    runCrestFoamJacobianGate,
  );
});

test("ADV-2 (W6A-X6): Stockham FFT propagates waves strictly downwind across 4 azimuths and kills ADV-2a & ADV-2b", async () => {
  await killAnchor(
    "ADV-2a (OceanTimeSpectrum e^{+iwt} upwind phase flip)",
    TIME_SPECTRUM_PATH,
    "  let ep = vec2<f32>(cos(phase), -sin(phase));  // e^{-iwt}\n  let em = vec2<f32>(cos(phase), sin(phase));   // e^{+iwt}",
    "  let ep = vec2<f32>(cos(phase), sin(phase));\n  let em = vec2<f32>(cos(phase), -sin(phase));",
    runDownwindPropagationGate,
  );
  await killAnchor(
    "ADV-2b (W6A-X6 OceanStockhamIFFT twiddle imaginary sign flip)",
    STOCKHAM_IFFT_PATH,
    "  let tw = vec2<f32>(data.r, -data.g);",
    "  let tw = vec2<f32>(data.r, data.g);",
    runDownwindPropagationGate,
  );
});

test("ADV-4: Ocean renderer format/MSAA/logDepth toggles and water-mask eviction preserve 0 leaks / 0 in-flight destroys and kill ADV-4a, ADV-4b, ADV-4c", async () => {
  await killAnchor(
    "ADV-4a (WebGPUOceanRenderer re-allocating OceanCache on pipeline state change)",
    OCEAN_RENDERER_PATH,
    `    rebuildOceanRenderPipelineState(
      draw,
      renderModule,
      renderPipelineDescriptor,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
      wholeEarthCdlod,
      useShaderF16,
    );`,
    `    initializeOceanResources(
      context,
      device,
      cache,
      sceneFormat,
      sampleCount,
      sceneGen,
      logDepthActive,
      mrtActive,
      wholeEarthCdlod,
      useShaderF16,
    );`,
    runOceanRendererToggleLifecycleGate,
  );
  await killAnchor(
    "ADV-4b (WebGPUGlobeSurfaceWaterMasks inline destroy before queue.submit)",
    WATER_MASKS_PATH,
    '  if (!immediate && typeof context?.scheduleTextureDestroy === "function") {',
    '  if (false && !immediate && typeof context?.scheduleTextureDestroy === "function") {',
    runWaterMaskDeferredRetireGate,
  );
  await killAnchor(
    "ADV-4c (WebGPUGlobeSurfaceWaterMasks dropped scheduleTextureDestroy leak)",
    WATER_MASKS_PATH,
    "    context.scheduleTextureDestroy(texture);",
    "    void texture;",
    runWaterMaskDeferredRetireGate,
  );
});
