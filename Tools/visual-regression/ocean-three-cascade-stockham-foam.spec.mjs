// ocean-three-cascade-stockham-foam.spec.mjs — Wave 6A three-cascade JONSWAP+TMA
// spectral ocean, 2D-array Stockham IFFT + dual displacement/slope mip chain,
// ping-pong temporal whitecap foam advection, GlobeWater-sourced RTE vessel
// wakes, 17-constituent EOT20 harmonic tide atlas, and scene-time pause gates.
//
// @purpose Verifies 3-cascade [250, 42, 7] m JONSWAP+TMA spectral synthesis and shoaling Hs monotonicity, band-limited vertex mip sampling, 3-layer Stockham IFFT + dual mip chain vs f64 IDFT, ping-pong OceanFoamAdvect persistence without a copy texture, GlobeWater-sourced f64 RTE vessel wakes, 17-constituent EOT20 TCG1 tide atlas with TideModel fallback, unchanged-scene-time compute pause, the spectrum-model selector (renderer InitParams word 11 for a primitive and the GlobeWaterOcean facade, the shipped WGSL branch, the compiled kernel's H0), and kills 11 behavioral mutants (M1..M4, R1..R3, R5, R8, plus the renderer and WGSL selector mutants) with AssertionError.
// @status ACTIVE

import { Cartesian3, Ellipsoid, JulianDate } from "@cesium/core";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import HarmonicTideModel from "../../packages/engine/Source/Core/HarmonicTideModel.js";
import TidalConstituents from "../../packages/engine/Source/Core/TidalConstituents.js";
import TideConstituentGrid from "../../packages/engine/Source/Core/TideConstituentGrid.js";
import TideModel from "../../packages/engine/Source/Core/TideModel.js";
import VerticalDatum from "../../packages/engine/Source/Core/VerticalDatum.js";
import FeatureRendererKey from "../../packages/engine/Source/Renderer/FeatureRendererKey.js";
import { EOT20_TIDE_CREDIT_HTML } from "../../packages/engine/Source/Scene/OceanTideAtlasHelper.js";
import { EOT20_17 } from "../build-eot20-constituent-grid.mjs";
import {
  CASCADES,
  EQUATOR_RADIUS,
  getComputeKernel,
  getOceanRendererApi,
  loadPackerModule,
  makeMockSceneAndGlobe,
  N,
  replayThreeCascadeStockham,
  REPO_ROOT,
} from "./fixtures/ocean-three-cascade-support.mjs";
import {
  engineShaderPath,
  readEngineShader,
} from "./lib/engine-shader-source.mjs";
import {
  createRecordingDevice,
  makeOceanFrameState,
  makeOceanPrimitive,
  runOceanFrames,
} from "./lib/ocean-fft-device-harness.mjs";
import {
  compileFunction,
  readConstants,
  stripComments,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { preprocess } from "./lib/wgsl-variant.mjs";
import { assertBehavioralMutantTurnsRed } from "./water-spec-mutants.mjs";

// OceanSpectrumProperties.js names its TypeScript sibling with the build
// convention's `.js` specifier, so the engine import goes through the kit's
// resolver (lib/engine-ts-resolver.mjs).
enableEngineTsResolution();
const { default: GlobeWaterOcean } =
  await import("../../packages/engine/Source/Scene/GlobeWaterOcean.js");
const { default: OceanSurfacePrimitive, computeSeaLevelOffset } =
  await import("../../packages/engine/Source/Scene/OceanSurfacePrimitive.js");

const SHADER_PATHS = Object.freeze({
  init: () =>
    engineShaderPath("Shaders/WebGPU/Ocean/OceanInitialSpectrum.wgsl"),
  stockham: () =>
    engineShaderPath("Shaders/WebGPU/Ocean/OceanStockhamIFFT.wgsl"),
  foam: () => engineShaderPath("Shaders/WebGPU/Ocean/OceanFoamAdvect.wgsl"),
  surface: () => engineShaderPath("Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
});

const SHADER_TEXT = Object.freeze({
  init: () =>
    readEngineShader("Shaders/WebGPU/Ocean/OceanInitialSpectrum.wgsl"),
  foam: () => readEngineShader("Shaders/WebGPU/Ocean/OceanFoamAdvect.wgsl"),
  surface: () => readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
});

const arrayTex = (grid, format, data) => ({
  width: grid,
  height: grid,
  depthOrArrayLayers: CASCADES,
  format,
  data,
});

function cleanSurfaceWgsl(raw = SHADER_TEXT.surface()) {
  return stripComments(preprocess(raw, new Set()));
}

function evaluateShoalingHsSweep(initWgslSource, depthsM, gridN = 64) {
  const total = CASCADES * gridN * gridN;
  const noiseData = new Float32Array(total * 4);
  for (let i = 0; i < total; i++) {
    noiseData[i * 4] = 1.0;
  }
  const mod = getComputeKernel(initWgslSource, { withPrelude: true });
  const hsByDepth = [];
  let h0Sample = null;
  for (const depthM of depthsM) {
    const h0Data = new Float32Array(total * 4);
    const ab = new ArrayBuffer(80);
    const u32 = new Uint32Array(ab);
    const f32 = new Float32Array(ab);
    u32[0] = gridN;
    u32[1] = CASCADES;
    f32.set([250, 9.81, 1, 0, 14, 4, 0.35, 0.25, depthM], 2);
    u32[11] = 1;
    f32.set([250, 42, 7, 3.3, 120000, 8], 12);
    mod.dispatch(
      "initialSpectrum",
      {
        0: arrayTex(gridN, "rgba32float", noiseData),
        1: arrayTex(gridN, "rgba32float", h0Data),
        2: { bytes: new Uint8Array(ab) },
      },
      [gridN / 8, gridN / 8, CASCADES],
    );
    let variance = 0.0;
    for (let i = 0; i < total; i++) {
      variance += h0Data[i * 4] ** 2 + h0Data[i * 4 + 1] ** 2;
    }
    hsByDepth.push(4.0 * Math.sqrt(variance));
    h0Sample ??= { gridN, h0Data };
  }
  return { hsByDepth, h0Sample };
}

function dispatchFoamStep(mod, grid, prev, disp, dt, tau, windSpeed = 0) {
  const next = new Float32Array(CASCADES * grid * grid * 4);
  const ab = new ArrayBuffer(64);
  const u32 = new Uint32Array(ab);
  const f32 = new Float32Array(ab);
  u32[0] = grid;
  u32[1] = CASCADES;
  f32.set([dt, tau, 1, 0, windSpeed, 1, 250, 42, 7], 2);
  mod.dispatch(
    "advectFoam",
    {
      0: arrayTex(grid, "rgba16float", prev),
      1: arrayTex(grid, "rgba16float", disp),
      2: arrayTex(grid, "rgba16float", next),
      3: { bytes: new Uint8Array(ab) },
    },
    [Math.max(1, grid / 8), Math.max(1, grid / 8), CASCADES],
  );
  return next;
}

test("1. Three-cascade [250, 42, 7] m JONSWAP+TMA spectrum, partition of unity, TMA shoaling Hs monotonicity, and band-limited vertex mip sampling", async () => {
  const { globe } = await makeMockSceneAndGlobe();
  assert.equal(globe.water.ocean.spectrumModel, "jonswap");
  // The delivered cascade retune: 379 / 67 / 11 m (the tip's 250 / 42 / 7).
  assert.deepEqual(globe.water.ocean.cascadeLengths, [379, 67, 11]);
  assert.equal(globe.water.ocean.foamDecayTau, 2.75);
  assert.equal(globe.water.ocean.jonswapGamma, 3.3);
  assert.equal(globe.water.ocean.jonswapFetchMeters, 120000);
  assert.equal(globe.water.ocean.directionalSpreadExponent, 8.0);

  const prim = new OceanSurfacePrimitive({ globe });
  assert.equal(prim.spectrumModel, "jonswap");
  assert.deepEqual(prim.cascadeLengths, [379, 67, 11]);
  prim.spectrumModel = "phillips";
  assert.equal(prim.spectrumModel, "phillips");
  prim.spectrumModel = "jonswap";
  const [l0, l1, l2] = prim.cascadeLengths;
  assert.ok(Math.abs(l0 / l1 - 379 / 67) < 1.0e-3);
  assert.ok(Math.abs(l1 / l2 - 67 / 11) < 1.0e-6);

  const initRaw = SHADER_TEXT.init();
  const initClean = stripComments(initRaw);
  const initEnv = {
    PI: Math.PI,
    params: {
      size: 256,
      patchLength: 379,
      cascadeLength0: 379,
      cascadeLength1: 67,
      cascadeLength2: 11,
    },
    __functions: { f32: (x) => Number(x) },
  };
  initEnv.__functions.cascadeLengthAt = compileFunction(
    initClean,
    "cascadeLengthAt",
    initEnv,
  );
  initEnv.__functions.smoothBandStep = compileFunction(
    initClean,
    "smoothBandStep",
    initEnv,
  );
  const bandWindow = compileFunction(initClean, "cascadeBandWindow", initEnv);
  for (const kTest of [0.04, 0.25, 0.95, 1.4, 5.5, 9.8, 45.0]) {
    const sum =
      bandWindow(kTest, 0, 3) +
      bandWindow(kTest, 1, 3) +
      bandWindow(kTest, 2, 3);
    assert.ok(Math.abs(sum - 1.0) < 1.0e-5, `band sum at k=${kTest}: ${sum}`);
  }
  assert.ok(bandWindow(0.08, 0, 3) > 0.99);
  // The delivered windows hand cascade 1 the band [4.5 dk1, 2 dk2] =
  // [0.42, 1.14] rad/m at 67 / 11 m.
  assert.ok(bandWindow(0.7, 1, 3) > 0.99);
  assert.ok(bandWindow(16.0, 2, 3) > 0.99);

  const { hsByDepth, h0Sample } = evaluateShoalingHsSweep(
    initRaw,
    [500, 25, 8, 3],
  );
  assert.ok(
    hsByDepth[0] > hsByDepth[1] &&
      hsByDepth[1] > hsByDepth[2] &&
      hsByDepth[2] > hsByDepth[3] &&
      hsByDepth[3] > 0.05,
    `TMA shoaling Hs must decrease strictly across 500>25>8>3 m: ${hsByDepth}`,
  );
  const { gridN, h0Data } = h0Sample;
  for (let l = 0; l < CASCADES; l++) {
    const pos = ((l * gridN + 19) * gridN + 37) * 4;
    const neg = ((l * gridN + (gridN - 19)) * gridN + (gridN - 37)) * 4;
    assert.ok(Math.abs(h0Data[pos + 2] - h0Data[neg]) < 1.0e-6);
    assert.ok(Math.abs(h0Data[pos + 3] + h0Data[neg + 1]) < 1.0e-6);
  }

  const computeMip = compileFunction(
    cleanSurfaceWgsl(),
    "computeCascadeMipLevel",
    { __functions: { log2: Math.log2 } },
  );
  const m0 = computeMip(10.5, 250.0);
  const m1 = computeMip(10.5, 42.0);
  assert.ok(m0 > 3.5 && m0 < 4.5 && m1 > m0 + 2.0);
  assert.equal(computeMip(10.5, 7.0), 8.0);
  assert.equal(computeMip(0.0, 7.0), 0.0);
  assert.equal(computeMip(0.015, 250.0), 0.0);
});

// The ocean renderer with the primitive's spdMipPyramid switch read as on.
const SPD_MIP_PYRAMID_ON = (file, text) => {
  if (!file.endsWith("/WebGPUOceanRenderer.ts")) {
    return text;
  }
  const from = "cache.useSpdMipPyramid = p.spdMipPyramid === true;";
  assert.equal(text.split(from).length, 2, "the switch is read once");
  return text.replace(from, "cache.useSpdMipPyramid = true;");
};

test("2. Recorded 3-layer Stockham IFFT (horizontal -> vertical) + merge + 8 dual displacement/slope mip downsamples match f64 2D IDFT", async () => {
  // Default: the merge pass and one merge dispatch per mip level. With
  // spdMipPyramid on: the merge pass and four downsample dispatches.
  for (const [transform, merges, downsamples] of [
    [undefined, 9, 0],
    [SPD_MIP_PYRAMID_ON, 1, 4],
  ]) {
    const replay = await replayThreeCascadeStockham({
      runMips: true,
      transform,
    });
    assert.ok(replay.idft.maxRef > 0.25 && replay.idft.maxErr < 1.0e-5);
    assert.deepEqual(
      replay.executedStages.filter((s) => s.entryPoint.endsWith("Stockham")),
      [
        { entryPoint: "horizontalStockham", workgroups: [256, 3, 1] },
        { entryPoint: "verticalStockham", workgroups: [256, 3, 1] },
      ],
    );
    assert.equal(
      replay.executedStages.filter((s) => s.entryPoint === "merge").length,
      merges,
    );
    assert.equal(
      replay.executedStages.filter((s) => s.entryPoint === "spdDownsample4Mips")
        .length,
      downsamples,
    );
    const dispMip8 = replay.mipMap.get(replay.dispTexture)?.get(8);
    const slopeMip8 = replay.mipMap.get(replay.slopeTexture)?.get(8);
    assert.ok(dispMip8 && slopeMip8);
    for (let l = 0; l < CASCADES; l++) {
      let sumDispY = 0;
      let sumSlopeSq = 0;
      const base = l * N * N * 4;
      for (let i = 0; i < N * N; i++) {
        sumDispY += replay.dispTexture.data[base + i * 4 + 1];
        sumSlopeSq += replay.slopeTexture.data[base + i * 4 + 2];
      }
      assert.ok(sumSlopeSq > 0.0);
      assert.ok(
        Math.abs(dispMip8.data[l * 4 + 1] - sumDispY / (N * N)) < 1.0e-5,
      );
      assert.ok(
        Math.abs(slopeMip8.data[l * 4 + 2] - sumSlopeSq / (N * N)) < 1.0e-5,
      );
    }
  }
});

test("3. Ping-pong OceanFoamAdvect persistence (0 FoamResolved copy texture, 0 steady createBindGroup) and fragment foam response", async () => {
  const api = await getOceanRendererApi();
  const { device, log } = createRecordingDevice();
  const prim = makeOceanPrimitive({ _epochPinned: true });
  await runOceanFrames(api, device, log, prim, 2);

  // The delivered foam look adds a static foam-lace LUT; it is not foam history.
  const foamHist = log
    .liveTextures()
    .filter(
      (t) => t.label.includes("foam") && !t.label.includes("foam-lace LUT"),
    );
  assert.equal(foamHist.length, 2);
  for (const tex of foamHist) {
    assert.equal(tex.depthOrArrayLayers, 3);
    assert.equal(tex.format, "rgba16float");
  }

  const fsA = makeOceanFrameState(device, { frameNumber: 10, seconds: 2.0 });
  log.beginFrame(10);
  api.updateWebGPUOcean(prim, fsA);
  const foamTexA = fsA.commandList[0].bindGroups[0].resolvedEntries.find(
    (e) => e.binding === 7,
  ).texture;

  const fsB = makeOceanFrameState(device, { frameNumber: 11, seconds: 2.5 });
  log.beginFrame(11);
  api.updateWebGPUOcean(prim, fsB);
  const foamTexB = fsB.commandList[0].bindGroups[0].resolvedEntries.find(
    (e) => e.binding === 7,
  ).texture;
  assert.notEqual(foamTexA, foamTexB);

  const bgCached = log.bindGroups.length;
  const fsC = makeOceanFrameState(device, { frameNumber: 12, seconds: 3.0 });
  log.beginFrame(12);
  api.updateWebGPUOcean(prim, fsC);
  assert.equal(log.bindGroups.length, bgCached);

  const foamMod = getComputeKernel(SHADER_TEXT.foam(), { withPrelude: true });
  const g = 16;
  const prev = new Float32Array(CASCADES * g * g * 4);
  const disp = new Float32Array(CASCADES * g * g * 4);
  for (let i = 0; i < CASCADES * g * g; i++) {
    disp[i * 4 + 3] = 0.9;
  }
  const injected = dispatchFoamStep(foamMod, g, prev, disp, 0.1, 2.75, 10.0);
  assert.ok(injected[0] > 0.7);
  disp.fill(0.0);
  const decayed = dispatchFoamStep(foamMod, g, injected, disp, 1.0, 2.75, 0.0);
  // Cascade 0 decays over 1.65 x foamDecayTau: exp(-1 / (2.75 * 1.65)) = 0.802.
  const layer0Decay = Math.exp(-1.0 / (2.75 * 1.65));
  assert.ok(
    decayed[0] > 0.45 &&
      Math.abs(decayed[0] - injected[0] * layer0Decay) < 1.0e-4,
    `cascade 0 foam decays by ${layer0Decay} over 1 s: ${decayed[0]} from ${injected[0]}`,
  );

  const composeFoam = compileFunction(
    cleanSurfaceWgsl(),
    "composeOceanFragmentFoam",
    {},
  );
  const low = composeFoam(0, vec4(0, 0, 0, 0.04), 0, 1, 0.95, 1, 1);
  const high = composeFoam(decayed[0], vec4(0, 0, 0, 0.04), 0, 1, 0.95, 1, 1);
  assert.ok(high > low + 0.35);
});

test("4. GlobeWater-sourced vessel wakes: public API hygiene, HIGH+relief wake-off === 0, frame-0 anchor readiness, f64 RTE accuracy, GPU upload, and WGSL Kelvin V-wake", async () => {
  const { globe, WaterQualityPreset } = await makeMockSceneAndGlobe();
  const prim = new OceanSurfacePrimitive({ globe });
  for (const forbidden of [
    "eot20TideSource",
    "vesselEmitters",
    "setVesselEmitters",
    "isLandCulled",
    "oceanCoverage",
  ]) {
    assert.equal(forbidden in prim, false, `forbidden: ${forbidden}`);
  }

  globe.water.qualityPreset = WaterQualityPreset.HIGH;
  globe.water.ocean.verticalDatum = VerticalDatum.ELLIPSOID;
  globe.water.ocean.enabled = true;
  assert.equal(globe.water.vesselWakeEnabled, false);

  const api = await getOceanRendererApi();
  const epoch = JulianDate.fromIso8601("2026-06-21T12:00:00Z");
  const makeFullFs = (dev, frameNo, camWC) => {
    const f = makeOceanFrameState(dev, {
      frameNumber: frameNo,
      seconds: frameNo * 0.5,
    });
    f.context.isWebGPU = true;
    f.context.getFeatureRenderer = (k) =>
      k === FeatureRendererKey.FFT_OCEAN
        ? {
            update: api.updateWebGPUOcean,
            destroy: api.destroyWebGPUOceanResources,
          }
        : undefined;
    f.camera = { positionWC: camWC };
    f.time = JulianDate.addSeconds(epoch, frameNo * 0.5, new JulianDate());
    return f;
  };

  const { device: devOff } = createRecordingDevice();
  prim.update(
    makeFullFs(devOff, 0, new Cartesian3(EQUATOR_RADIUS + 85, 1250.25, -840.5)),
  );
  assert.equal(prim._vesselWakeCount, 0);
  assert.ok(prim._vesselWakeData.every((v) => v === 0));

  const { globe: globeActive } = await makeMockSceneAndGlobe();
  globeActive.water.addVesselWakeEmitter({
    x: 42.375,
    y: -18.625,
    vx: 9.0,
    vy: 0.0,
    lengthMeters: 40.0,
  });
  const primActive = new OceanSurfacePrimitive({
    globe: globeActive,
    verticalDatum: VerticalDatum.ELLIPSOID,
    simulationEpoch: epoch,
  });
  const { device: devOn } = createRecordingDevice();
  const camWC = new Cartesian3(EQUATOR_RADIUS + 60.25, 1345.125, -2410.375);
  primActive.update(makeFullFs(devOn, 0, camWC));
  await new Promise((r) => setImmediate(r));
  assert.equal(primActive._vesselWakeCount, 1);

  const worldX =
    primActive._anchor.x +
    42.375 * primActive._east.x -
    18.625 * primActive._north.x;
  const worldY =
    primActive._anchor.y +
    42.375 * primActive._east.y -
    18.625 * primActive._north.y;
  const worldZ =
    primActive._anchor.z +
    42.375 * primActive._east.z -
    18.625 * primActive._north.z;
  const rteErr = Math.max(
    Math.abs(primActive._vesselWakeData[0] - (worldX - camWC.x)),
    Math.abs(primActive._vesselWakeData[1] - (worldY - camWC.y)),
    Math.abs(primActive._vesselWakeData[2] - (worldZ - camWC.z)),
  );
  assert.ok(rteErr < 1.0e-4, `planet-scale RTE error ${rteErr}`);

  const fsReady = makeFullFs(devOn, 1, camWC);
  primActive.update(fsReady);
  const wakeBuf = fsReady.commandList[0].bindGroups[0].resolvedEntries.find(
    (e) => e.binding === 8,
  ).buffer;
  assert.equal(wakeBuf.size, 768);
  const gpu = new Float32Array(wakeBuf.bytes.buffer);
  assert.ok(
    Math.abs(gpu[3] - 9.0) < 1.0e-4 && gpu[7] === 40.0 && gpu[8] === 1.0,
  );

  const surfaceClean = cleanSurfaceWgsl();
  const wakeEnv = {
    ocean: {
      up: vec(primActive._up.x, primActive._up.y, primActive._up.z),
      vesselWakeParams: vec4(1.0, 1.0, 0.5, 0.0),
    },
    __functions: {
      sin: Math.sin,
      cos: Math.cos,
      exp: Math.exp,
      cross: (a, b) =>
        vec(
          a.y * b.z - a.z * b.y,
          a.z * b.x - a.x * b.z,
          a.x * b.y - a.y * b.x,
        ),
    },
  };
  wakeEnv.__functions.computeKelvinVesselWake = compileFunction(
    surfaceClean,
    "computeKelvinVesselWake",
    wakeEnv,
  );
  const evalWake = compileFunction(
    surfaceClean,
    "evaluateVesselWakeEmitter",
    wakeEnv,
  );
  const em = {
    posRteAndSpeed: vec4(gpu[0], gpu[1], gpu[2], gpu[3]),
    headingAndLength: vec4(gpu[4], gpu[5], gpu[6], gpu[7]),
    params: vec4(gpu[8], gpu[9], gpu[10], gpu[11]),
  };
  const stern = evalWake(
    em,
    1,
    vec(
      gpu[0] - gpu[4] * 45 + primActive._north.x * 12,
      gpu[1] - gpu[5] * 45 + primActive._north.y * 12,
      gpu[2] - gpu[6] * 45 + primActive._north.z * 12,
    ),
    1.0,
  );
  const bow = evalWake(
    em,
    1,
    vec(gpu[0] + gpu[4] * 30, gpu[1] + gpu[5] * 30, gpu[2] + gpu[6] * 30),
    1.0,
  );
  assert.ok(Math.abs(stern.x) > 1.0e-3 && stern.y > 0.02);
  assert.equal(bow.x, 0.0);
  assert.equal(bow.y, 0.0);
});

function buildSyntheticEot20Tcg1Buffer() {
  const count = EOT20_17.length;
  const samples = 18;
  const buf = new ArrayBuffer(32 + count * 4 + samples * count * 2);
  const v = new DataView(buf);
  [
    [0, "setUint32", 0x31474354],
    [4, "setUint16", 1],
    [6, "setUint16", 1000],
    [8, "setUint32", 3],
    [12, "setUint32", 3],
    [16, "setInt32", -180000000],
    [20, "setInt32", 90000000],
    [24, "setUint32", 90000000],
    [28, "setUint16", count],
  ].forEach(([off, fn, val]) => v[fn](off, val, true));
  const ids = new Uint8Array(buf, 32, count * 4);
  const values = new Int16Array(buf, 32 + count * 4, samples * count);
  for (let i = 0; i < values.length; i += 2) {
    values[i] = -32768;
  }
  for (let c = 0; c < count; c++) {
    for (let b = 0; b < Math.min(4, EOT20_17[c].length); b++) {
      ids[c * 4 + b] = EOT20_17[c].charCodeAt(b);
    }
    for (const cell of [0, 1, 3, 4]) {
      values[c * samples + cell * 2] = 320 - c * 15;
      values[c * samples + cell * 2 + 1] = 95 + c * 7;
    }
  }
  return buf;
}

test("5. 17-constituent EOT20 harmonic tides via GlobeWaterOcean, SHA-256 verification, CC-BY 4.0 credit, and TideModel fallback on unloaded/failed/land queries", async () => {
  assert.equal(TidalConstituents.PRIMARY.length, 8);
  assert.equal(TidalConstituents.ALL.length, 10);
  assert.equal(TidalConstituents.EOT20.length, 17);
  assert.equal(EOT20_17.length, 17);
  for (const id of EOT20_17) {
    assert.ok(TidalConstituents.fromId(id), `missing constituent ${id}`);
  }

  const nM2 = TidalConstituents.nodalCorrection(TidalConstituents.M2, 1.15);
  const nM4 = TidalConstituents.nodalCorrection(TidalConstituents.M4, 1.15);
  const nJ1 = TidalConstituents.nodalCorrection(TidalConstituents.J1, 1.15);
  assert.ok(Math.abs(nM4.f - nM2.f * nM2.f) < 1.0e-12);
  assert.ok(Math.abs(nM4.u - 2.0 * nM2.u) < 1.0e-12);
  assert.ok(nJ1.f > 0.8 && nJ1.f < 1.2 && nJ1.u !== 0.0);

  const t0 = JulianDate.fromIso8601("2026-08-10T00:00:00Z");
  const stM4 = HarmonicTideModel.createStation([TidalConstituents.M4]);
  stM4.amplitudeM[0] = 0.5;
  stM4.valid = true;
  const predM4 = HarmonicTideModel.predict(t0, stM4);
  assert.ok(
    predM4.valid &&
      predM4.heightM === predM4.overtideM &&
      predM4.overtideM !== 0,
  );

  const tcgBuf = buildSyntheticEot20Tcg1Buffer();
  const expectedHex = crypto
    .createHash("sha256")
    .update(new Uint8Array(tcgBuf))
    .digest("hex");
  const { globe } = await makeMockSceneAndGlobe();
  globe.water.ocean.verticalDatum = VerticalDatum.ELLIPSOID;
  globe.water.ocean.enabled = true;
  const prim = globe.water.ocean._primitive;
  assert.ok(prim instanceof OceanSurfacePrimitive);

  const oceanAnchor = Cartesian3.fromDegrees(-135.0, 45.0, 0.0);
  const eqOcean = TideModel.equilibriumHeight(t0, oceanAnchor);
  assert.ok(Math.abs(eqOcean) > 1.0e-4);
  assert.ok(
    Math.abs(
      computeSeaLevelOffset(prim, oceanAnchor, { time: t0 }, Ellipsoid.WGS84) -
        eqOcean,
    ) < 1.0e-9,
  );

  const dataUri = `data:application/octet-stream;base64,${Buffer.from(tcgBuf).toString("base64")}`;
  await assert.rejects(
    () => globe.water.ocean.loadTideAtlas(dataUri, { sha256: "0".repeat(64) }),
    /SHA-256 mismatch/,
  );
  assert.equal(globe.water.ocean.tideAtlas, undefined);
  assert.ok(
    Math.abs(
      computeSeaLevelOffset(prim, oceanAnchor, { time: t0 }, Ellipsoid.WGS84) -
        eqOcean,
    ) < 1.0e-9,
  );

  const grid = await globe.water.ocean.loadTideAtlas(dataUri, {
    sha256: expectedHex,
  });
  assert.ok(grid instanceof TideConstituentGrid);
  const credits = [];
  const harmonicOffset = computeSeaLevelOffset(
    prim,
    oceanAnchor,
    {
      time: t0,
      creditDisplay: { addCreditToNextFrame: (c) => credits.push(c.html) },
    },
    Ellipsoid.WGS84,
  );
  assert.ok(Math.abs(harmonicOffset - eqOcean) > 0.05);
  assert.deepEqual(credits, [EOT20_TIDE_CREDIT_HTML]);

  const landAnchor = Cartesian3.fromDegrees(0.0, -75.0, 0.0);
  const st = grid.createStation();
  grid.sampleInto(0.0, -75.0, st);
  assert.equal(st.valid, false);
  const eqLand = TideModel.equilibriumHeight(t0, landAnchor);
  assert.ok(Math.abs(eqLand) > 1.0e-4);
  assert.ok(
    Math.abs(
      computeSeaLevelOffset(prim, landAnchor, { time: t0 }, Ellipsoid.WGS84) -
        eqLand,
    ) < 1.0e-9,
  );
});

test("6. Unchanged scene time pauses compute passes cleanly without reading frameState.clock", async () => {
  for (const rel of [
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanComputeChain.ts",
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.equal(src.includes("frameState.clock"), false);
  }
  const api = await getOceanRendererApi();
  // Default: one merge dispatch per mip level (15 dispatches to bake, 28 after
  // one more frame). With spdMipPyramid on: four downsample dispatches instead
  // (11 and 20).
  for (const [overrides, bake, afterStep] of [
    [{}, 15, 28],
    [{ spdMipPyramid: true }, 11, 20],
  ]) {
    const { device, log } = createRecordingDevice();
    const prim = makeOceanPrimitive(overrides);

    log.beginFrame(0);
    api.updateWebGPUOcean(
      prim,
      makeOceanFrameState(device, { frameNumber: 0, seconds: 10.0 }),
    );
    await new Promise((r) => setImmediate(r));
    log.beginFrame(1);
    api.updateWebGPUOcean(
      prim,
      makeOceanFrameState(device, { frameNumber: 1, seconds: 10.0 }),
    );
    assert.equal(log.computePasses.length, 1);
    assert.equal(log.dispatches.length, bake);

    for (const f of [2, 3]) {
      log.beginFrame(f);
      const fsPaused = makeOceanFrameState(device, {
        frameNumber: f,
        seconds: 10.0,
      });
      api.updateWebGPUOcean(prim, fsPaused);
      assert.equal(fsPaused.commandList.length, 1);
    }
    assert.equal(log.computePasses.length, 1);
    assert.equal(log.dispatches.length, bake);

    log.beginFrame(4);
    api.updateWebGPUOcean(
      prim,
      makeOceanFrameState(device, { frameNumber: 4, seconds: 10.05 }),
    );
    assert.equal(log.computePasses.length, 2);
    assert.equal(log.dispatches.length, afterStep);
  }
});

test("7. BEHAVIORAL MUTANTS: M1..M4, R1..R3, R5, and R8 turn RED with AssertionError", async () => {
  const singleMut = (file, a, b) => [{ file, replacements: [[a, b]] }];
  const stockhamGate = (targetPath, suffix) => async (ctx) => {
    const transform = ctx.mutated
      ? (f, t) => (f.endsWith(suffix) ? ctx.readSource(targetPath) : t)
      : undefined;
    const replay = await replayThreeCascadeStockham({ transform, layers: 1 });
    assert.ok(replay.idft.maxErr < 1.0e-5);
  };

  await assertBehavioralMutantTurnsRed(
    "M1-stockham-twiddle-sign",
    singleMut(
      SHADER_PATHS.stockham(),
      "let tw = vec2<f32>(data.r, -data.g);",
      "let tw = vec2<f32>(data.r, data.g);",
    ),
    stockhamGate(SHADER_PATHS.stockham(), "OceanStockhamIFFT.wgsl"),
  );

  await assertBehavioralMutantTurnsRed(
    "M2-tma-finite-depth-inert",
    singleMut(
      SHADER_PATHS.init(),
      "  if (depth <= 0.0) {\n    return 1.0;\n  }",
      "  if (true || depth <= 0.0) {\n    return 1.0;\n  }",
    ),
    (ctx) => {
      const { hsByDepth } = evaluateShoalingHsSweep(
        ctx.readSource(SHADER_PATHS.init()),
        [500, 15, 3],
        32,
      );
      assert.ok(hsByDepth[0] > hsByDepth[1] && hsByDepth[1] > hsByDepth[2]);
    },
  );

  await assertBehavioralMutantTurnsRed(
    "M3-foam-advect-decay-inert",
    singleMut(
      SHADER_PATHS.foam(),
      "let decayFactor = exp(-dtPos / max(params.decayTau * layerTauScale, 1.0e-3));",
      "let decayFactor = 1.0;",
    ),
    (ctx) => {
      const mod = getComputeKernel(ctx.readSource(SHADER_PATHS.foam()), {
        withPrelude: true,
      });
      const prev = new Float32Array(CASCADES * 8 * 8 * 4);
      for (let i = 0; i < CASCADES * 8 * 8; i++) {
        prev[i * 4] = 0.8;
      }
      const disp = new Float32Array(CASCADES * 8 * 8 * 4);
      const next = dispatchFoamStep(mod, 8, prev, disp, 1.2, 2.75, 0.0);
      // Cascade 0 over 1.2 s: 0.8 * exp(-1.2 / (2.75 * 1.65)) = 0.614.
      assert.ok(
        Math.abs(next[0] - 0.8 * Math.exp(-1.2 / (2.75 * 1.65))) < 1.0e-4,
        `cascade 0 foam decays to ${0.8 * Math.exp(-1.2 / (2.75 * 1.65))}: ${next[0]}`,
      );
    },
  );

  const packerRel = "packages/engine/Source/Scene/OceanVesselWakePacker.ts";
  await assertBehavioralMutantTurnsRed(
    "M4-vessel-packer-f32-truncation",
    singleMut(
      packerRel,
      "const rteX = worldX - cameraWC.x;",
      "const rteX = Math.fround(worldX) - Math.fround(cameraWC.x);",
    ),
    async (ctx) => {
      const mod = await loadPackerModule(ctx.readSource(packerRel));
      const cam = new Cartesian3(6378137.25, 1234567.35, -2345678.45);
      const out = mod.createOceanVesselWakeBuffer();
      const count = mod.packOceanVesselWakes(
        {
          globeWater: {
            vesselWakeEnabled: true,
            vesselWakeIntensity: 1.0,
            vesselWakeEmitters: [
              {
                positionWC: { x: cam.x + 12.183, y: cam.y, z: cam.z },
                vx: 7.0,
                vy: 1.0,
              },
            ],
          },
          anchor: cam,
          east: new Cartesian3(0, 1, 0),
          north: new Cartesian3(0, 0, 1),
          up: new Cartesian3(1, 0, 0),
          cameraWC: cam,
        },
        out,
      );
      assert.equal(count, 1);
      assert.ok(Math.abs(out[0] - 12.183) < 1.0e-4);
    },
  );

  await assertBehavioralMutantTurnsRed(
    "R1-vertical-stockham-transposed-coord",
    singleMut(
      SHADER_PATHS.stockham(),
      "let coord = vec2<i32>(i32(wid.x), i32(t)); // lane = row, workgroup = column",
      "let coord = vec2<i32>(i32(t), i32(wid.x));",
    ),
    stockhamGate(SHADER_PATHS.stockham(), "OceanStockhamIFFT.wgsl"),
  );

  const chainRel =
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanComputeChain.ts";
  await assertBehavioralMutantTurnsRed(
    "R2-stockham-v-wrong-source-field",
    singleMut(
      chainRel,
      'stockhamBindGroup("Ocean Stockham V BG", 1, 0)',
      'stockhamBindGroup("Ocean Stockham V BG", 0, 0)',
    ),
    stockhamGate(chainRel, "WebGPUOceanComputeChain.ts"),
  );

  const rendererRel =
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts";
  await assertBehavioralMutantTurnsRed(
    "R3-vessel-wake-upload-inert",
    singleMut(
      rendererRel,
      "if (draw.vesselEmitterBuffer && p._vesselWakeData) {",
      "if (false && draw.vesselEmitterBuffer && p._vesselWakeData) {",
    ),
    async (ctx) => {
      const transform = ctx.mutated
        ? (f, t) =>
            f.endsWith("WebGPUOceanRenderer.ts")
              ? ctx.readSource(rendererRel)
              : t
        : undefined;
      const api = await getOceanRendererApi(transform);
      const { device, log } = createRecordingDevice();
      const wakeData = new Float32Array(192);
      wakeData.set([0, 0, 0, 8.5, 0, 1.0, 0, 36.0, 1.0, 8.0], 0);
      const prim = makeOceanPrimitive({
        _vesselWakeData: wakeData,
        _vesselWakeCount: 1,
        _vesselWakeIntensity: 1.0,
      });
      await runOceanFrames(api, device, log, prim, 2);
      const fsDraw = makeOceanFrameState(device, {
        frameNumber: 3,
        seconds: 1.0,
      });
      log.beginFrame(3);
      api.updateWebGPUOcean(prim, fsDraw);
      const gpuBuf = fsDraw.commandList[0].bindGroups[0].resolvedEntries.find(
        (e) => e.binding === 8,
      ).buffer;
      const gpuFloats = new Float32Array(gpuBuf.bytes.buffer);
      assert.ok(gpuFloats[3] > 8.0 && gpuFloats[8] > 0.5);
    },
  );

  await assertBehavioralMutantTurnsRed(
    "R5-fragment-persistent-foam-inert",
    singleMut(
      SHADER_PATHS.surface(),
      "let combinedJacobianFoam = max(persistentFoam, dispCenter.w);",
      "let combinedJacobianFoam = max(0.0 * persistentFoam, dispCenter.w);",
    ),
    (ctx) => {
      const composeFoam = compileFunction(
        cleanSurfaceWgsl(ctx.readSource(SHADER_PATHS.surface())),
        "composeOceanFragmentFoam",
        {},
      );
      const base = composeFoam(0, vec4(0, 0, 0, 0.03), 0, 1, 0.9, 1, 1);
      const adv = composeFoam(0.65, vec4(0, 0, 0, 0.03), 0, 1, 0.9, 1, 1);
      assert.ok(adv > base + 0.4);
    },
  );

  await assertBehavioralMutantTurnsRed(
    "R8-foam-advect-dispatch-inert",
    singleMut(
      chainRel,
      "if (cache.foamAdvectPipeline && foamBG) {",
      "if (false && cache.foamAdvectPipeline && foamBG) {",
    ),
    async (ctx) => {
      const transform = ctx.mutated
        ? (f, t) =>
            f.endsWith("WebGPUOceanComputeChain.ts")
              ? ctx.readSource(chainRel)
              : t
        : undefined;
      const api = await getOceanRendererApi(transform);
      const { device, log } = createRecordingDevice();
      const prim = makeOceanPrimitive();
      log.beginFrame(0);
      api.updateWebGPUOcean(
        prim,
        makeOceanFrameState(device, { frameNumber: 0, seconds: 0.0 }),
      );
      await new Promise((r) => setImmediate(r));
      const dispTex = log
        .liveTextures()
        .find((t) => t.label === "Ocean displacement");
      // Cascades 1 and 2 inject foam only on a crest: smoothstep(0.02, 0.22,
      // disp.y) is 1 at 0.3 m.
      for (let l = 0; l < CASCADES; l++) {
        dispTex.data[l * N * N * 4 + 1] = 0.3;
        dispTex.data[l * N * N * 4 + 3] = 0.85;
      }
      const startIdx = log.dispatches.length;
      const fsBake = makeOceanFrameState(device, {
        frameNumber: 1,
        seconds: 0.25,
      });
      log.beginFrame(1);
      api.updateWebGPUOcean(prim, fsBake);
      for (const d of log.dispatches.slice(startIdx)) {
        if (d.entryPoint === "advectFoam") {
          const bindings = {};
          for (const e of d.entries) {
            bindings[e.binding] = e.texture ?? e.buffer;
          }
          getComputeKernel(d.code.replace(/\r\n/g, "\n"), {
            withPrelude: true,
          }).dispatch("advectFoam", bindings, d.workgroups);
        }
      }
      const foamTex = fsBake.commandList[0].bindGroups[0].resolvedEntries.find(
        (e) => e.binding === 7,
      ).texture;
      assert.ok(
        foamTex.data[0] > 0.5 &&
          foamTex.data[N * N * 4] > 0.5 &&
          foamTex.data[2 * N * N * 4] > 0.5,
      );
    },
  );
});

const toLf = (text) => text.replace(/\r\n/g, "\n");

// The fields of `struct InitParams`, in declaration order. Each is one 4-byte
// word of the uniform, so the order is the byte layout the renderer fills.
function readInitParamsLayout(initWgsl) {
  const match = /struct InitParams \{([^}]*)\}/.exec(stripComments(initWgsl));
  assert.ok(match, "OceanInitialSpectrum.wgsl declares struct InitParams");
  const layout = match[1]
    .split(",")
    .map((field) => field.trim())
    .filter((field) => field.length > 0)
    .map((field) => {
      const [name, type] = field.split(":").map((part) => part.trim());
      return { name, type };
    });
  assert.equal(layout.length, 20, "InitParams is 20 words (80 bytes)");
  return layout;
}

function decodeInitParams(bytes, layout) {
  assert.equal(bytes.byteLength, layout.length * 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const params = {};
  layout.forEach(({ name, type }, word) => {
    params[name] =
      type === "u32"
        ? view.getUint32(word * 4, true)
        : view.getFloat32(word * 4, true);
  });
  return params;
}

const SELECTOR_BAKE_FRAME_BUDGET = 8;

// Runs renderer frames until the primitive's next bake dispatches
// `initialSpectrum`, then returns that dispatch with a copy of the InitParams
// bytes bound to it and their decoding.
async function captureNextBake(session, layout) {
  const { api, device, log, prim } = session;
  const before = log.dispatches.length;
  for (let i = 0; i < SELECTOR_BAKE_FRAME_BUDGET; i++) {
    const frame = session.frame++;
    log.beginFrame(frame);
    api.updateWebGPUOcean(
      prim,
      makeOceanFrameState(device, { frameNumber: frame, seconds: frame / 60 }),
    );
    await new Promise((done) => setImmediate(done));
    const dispatch = log.dispatches
      .slice(before)
      .find((d) => d.entryPoint === "initialSpectrum");
    if (dispatch) {
      const uniform = dispatch.entries.find((e) => e.binding === 2).buffer;
      assert.equal(uniform.label, "Ocean init params");
      const bytes = uniform.bytes.slice();
      const params = decodeInitParams(bytes, layout);
      assert.equal(params.size, N, "the bake wrote the InitParams buffer");
      assert.equal(params._pad0, CASCADES);
      return { dispatch, bytes, params };
    }
  }
  assert.fail(
    `no initialSpectrum bake within ${SELECTOR_BAKE_FRAME_BUDGET} frames`,
  );
}

function startSelectorSession(api, prim) {
  const { device, log } = createRecordingDevice();
  return { api, device, log, prim, frame: 0 };
}

// Word 11 of the InitParams the renderer writes follows the primitive's
// selected model, on a first bake and again after the model is switched.
async function assertRendererWritesSelectedModel(
  api,
  layout,
  prim,
  switchToJonswap,
) {
  assert.equal(
    layout.findIndex((f) => f.name === "spectrumModel"),
    11,
  );
  const session = startSelectorSession(api, prim);
  const phillips = await captureNextBake(session, layout);
  assert.equal(
    phillips.params.spectrumModel,
    0,
    "a phillips primitive bakes InitParams word 11 = 0",
  );
  switchToJonswap();
  const jonswap = await captureNextBake(session, layout);
  assert.equal(
    jonswap.params.spectrumModel,
    1,
    "switching to jonswap re-bakes InitParams word 11 = 1",
  );
  return { phillips, jonswap };
}

const SELECTOR_FUNCTIONS = [
  "cascadeLengthAt",
  "smoothBandStep",
  "cascadeBandWindow",
  "evaluateTmaFactor",
  "jonswapTma",
  "phillips",
  "phillipsForCascade",
  "evaluateSpectrumMode",
];

function compileSpectrumFunctions(initWgsl, params) {
  const clean = stripComments(initWgsl);
  const env = {
    ...readConstants(clean),
    params,
    __functions: {
      exp: Math.exp,
      pow: Math.pow,
      f32: Number,
      i32: (value) => value | 0,
    },
  };
  for (const name of SELECTOR_FUNCTIONS) {
    env.__functions[name] = compileFunction(clean, name, env);
  }
  return env.__functions;
}

// Wavenumbers on layer 0 around the JONSWAP peak of the default sea (12 m/s
// wind, 120 km fetch: peak k = 0.086 rad/m = 5.2 * dk for L0 = 379 m).
const SELECTOR_MODES = Object.freeze([
  [5, 0],
  [6, 0],
  [5, 1],
  [6, 1],
]);
const SELECTOR_MIN_RELATIVE_SPLIT = 0.5;
const SELECTOR_MIN_POWER_SPLIT = 0.1;

// `evaluateSpectrumMode` returns the Phillips spectrum for word 11 = 0 and the
// JONSWAP+TMA spectrum for word 11 = 1, and the two differ at the peak.
function assertShaderBranchesOnModel(initWgsl, baseParams) {
  const lengthM = baseParams.cascadeLength0;
  const dk = (2.0 * Math.PI) / lengthM;
  const phillipsSide = compileSpectrumFunctions(initWgsl, {
    ...baseParams,
    spectrumModel: 0,
  });
  const jonswapSide = compileSpectrumFunctions(initWgsl, {
    ...baseParams,
    spectrumModel: 1,
  });
  const splits = [];
  for (const [mx, mz] of SELECTOR_MODES) {
    const args = [vec2(mx * dk, mz * dk), 0, lengthM, CASCADES];
    const viaWord0 = phillipsSide.evaluateSpectrumMode(...args);
    const viaWord1 = jonswapSide.evaluateSpectrumMode(...args);
    assert.equal(
      viaWord0,
      phillipsSide.phillipsForCascade(...args),
      `word 11 = 0 evaluates phillipsForCascade at mode (${mx}, ${mz})`,
    );
    assert.equal(
      viaWord1,
      jonswapSide.jonswapTma(...args),
      `word 11 = 1 evaluates jonswapTma at mode (${mx}, ${mz})`,
    );
    assert.ok(viaWord0 > 0 && viaWord1 > 0);
    const split = Math.abs(viaWord1 - viaWord0) / viaWord0;
    assert.ok(
      split > SELECTOR_MIN_RELATIVE_SPLIT,
      `the two spectra differ by more than ${SELECTOR_MIN_RELATIVE_SPLIT * 100} % at mode (${mx}, ${mz}): ${split}`,
    );
    splits.push(viaWord1 / viaWord0);
  }
  return splits;
}

function h0PowerSum(h0Data) {
  let power = 0.0;
  for (let i = 0; i < h0Data.length; i += 4) {
    power += h0Data[i] ** 2 + h0Data[i + 1] ** 2;
  }
  return power;
}

// Runs the `initialSpectrum` kernel the renderer compiled, on the noise it
// uploaded and the InitParams it recorded, with word 11 forced to each model.
function measureKernelH0Power(bake, initWgsl) {
  const { dispatch, bytes } = bake;
  assert.equal(
    toLf(dispatch.code),
    toLf(initWgsl),
    "the recorded bake dispatches the shader text under test",
  );
  assert.deepEqual(dispatch.workgroups, [N / 8, N / 8, CASCADES]);
  const kernel = getComputeKernel(toLf(dispatch.code), { withPrelude: true });
  const noise = dispatch.entries.find((e) => e.binding === 0).texture;
  const powerFor = (model) => {
    const uniform = bytes.slice();
    new Uint32Array(uniform.buffer)[11] = model;
    const h0 = arrayTex(
      N,
      "rgba32float",
      new Float32Array(CASCADES * N * N * 4),
    );
    kernel.dispatch(
      "initialSpectrum",
      { 0: noise, 1: h0, 2: { bytes: uniform } },
      dispatch.workgroups,
    );
    return h0PowerSum(h0.data);
  };
  return { phillips: powerFor(0), jonswap: powerFor(1) };
}

// One gate for the whole selector path: the renderer writes word 11 for a
// phillips and a jonswap primitive and for the GlobeWaterOcean facade, the
// shipped shader branches on it, and the compiled kernel's H0 follows it.
async function assertSpectrumModelSelector({ api, initWgsl }) {
  const layout = readInitParamsLayout(initWgsl);
  const phillipsPrim = new OceanSurfacePrimitive({ spectrumModel: "phillips" });
  const { phillips, jonswap } = await assertRendererWritesSelectedModel(
    api,
    layout,
    phillipsPrim,
    () => {
      phillipsPrim.spectrumModel = "jonswap";
    },
  );

  const facade = new GlobeWaterOcean({
    primitives: { add() {}, remove() {} },
  });
  facade.spectrumModel = "phillips";
  facade.enabled = true;
  await assertRendererWritesSelectedModel(api, layout, facade.primitive, () => {
    facade.spectrumModel = "jonswap";
  });

  const peakRatios = assertShaderBranchesOnModel(initWgsl, phillips.params);

  const power = measureKernelH0Power(jonswap, initWgsl);
  const powerSplit = Math.abs(power.jonswap - power.phillips) / power.phillips;
  assert.ok(power.phillips > 0 && power.jonswap > 0);
  assert.ok(
    powerSplit > SELECTOR_MIN_POWER_SPLIT,
    `the H0 power sums for word 11 = 0 and 1 differ by more than ${SELECTOR_MIN_POWER_SPLIT * 100} %: ${power.phillips} vs ${power.jonswap}`,
  );
  return { peakRatios, power, powerSplit };
}

test("8. FFT ocean spectrum-model selector: renderer InitParams word 11, shader branch and kernel H0 follow it, and two selector mutants turn RED with AssertionError", async (t) => {
  const rendererRel =
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts";
  const initPath = SHADER_PATHS.init();
  const rewritten = { renderer: 0, shader: 0 };
  let measured;
  let failure;
  const gate = async (ctx) => {
    const transform = ctx.mutated
      ? (file, text) => {
          if (file.endsWith("WebGPUOceanRenderer.ts")) {
            const source = ctx.readSource(rendererRel);
            rewritten.renderer += source === text ? 0 : 1;
            return source;
          }
          if (file.endsWith("OceanInitialSpectrum.wgsl")) {
            const source = ctx.readSource(initPath);
            rewritten.shader += source === text ? 0 : 1;
            return source;
          }
          return text;
        }
      : undefined;
    try {
      const result = await assertSpectrumModelSelector({
        api: await getOceanRendererApi(transform),
        initWgsl: ctx.readSource(initPath),
      });
      measured ??= result;
    } catch (err) {
      failure = err;
      throw err;
    }
  };
  const singleMut = (file, a, b) => [{ file, replacements: [[a, b]] }];
  const killedBy = () => String(failure?.message).split("\n")[0];

  await assertBehavioralMutantTurnsRed(
    "S1-renderer-spectrum-model-constant",
    singleMut(
      rendererRel,
      'iu[11] = p._spectrumModel === "phillips" ? 0 : 1;',
      "iu[11] = 1;",
    ),
    gate,
  );
  assert.deepEqual(rewritten, { renderer: 1, shader: 0 });
  t.diagnostic(`S1 killed by: ${killedBy()}`);

  failure = undefined;
  await assertBehavioralMutantTurnsRed(
    "S2-shader-spectrum-model-branch-constant",
    singleMut(initPath, "if (i32(params.spectrumModel) == 1) {", "if (true) {"),
    gate,
  );
  assert.deepEqual(rewritten, { renderer: 1, shader: 1 });
  t.diagnostic(`S2 killed by: ${killedBy()}`);

  t.diagnostic(
    `jonswap/phillips at modes ${JSON.stringify(SELECTOR_MODES)} on layer 0: ${measured.peakRatios.map((r) => r.toFixed(3)).join(", ")}; kernel H0 power phillips ${measured.power.phillips.toPrecision(5)}, jonswap ${measured.power.jonswap.toPrecision(5)}, relative split ${measured.powerSplit.toFixed(3)}`,
  );
});
