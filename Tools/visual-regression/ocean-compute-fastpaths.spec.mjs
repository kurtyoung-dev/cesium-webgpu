// ocean-compute-fastpaths.spec.mjs — Wave 7B WebGPU compute fastpaths:
//   ACC-C1 (ShaderSourceId.OCEAN_SLOPE_MIP_SPD = 71, OceanSlopeMipSpd.wgsl),
//   ACC-C2 (1/2/4 multi-rate Stockham cascade scheduling + OceanFoamAdvect layerDt),
//   ACC-C3 (ShaderSourceId.WATER_CLIPMAP_BAKE = 72, WaterClipmapBake.wgsl + WebGPUWaterClipmapCompute.ts),
//   ACC-C4 (ShaderSourceId.OCEAN_CDLOD_INDIRECT = 73, OceanCdlodIndirect.wgsl + indirect WebGPUOceanCdlod.ts).
// @purpose Certifies Naga validity, WebGPU baseline storage-texture (<= 4) and workgroup-LDS (<= 16 KiB) limits, SPD 8-mip numerical equivalence (< 1e-6) and 13 -> 9 steady dispatch reduction, 1/2/4 multi-rate Stockham workgroup reduction (-41.7%) and foam ping-pong layerDt invariance, GPU 2D EDT + bathymetry <= 1 u8 LSB parity with rasterizeWaterMaskTileKernel, GPU frustum/horizon/land-mask CDLOD indirect compaction, and behavioral mutant kills.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
  runOceanFrames,
} from "./lib/ocean-fft-device-harness.mjs";
import { compileComputeModule } from "./lib/wgsl-compute-exec.mjs";
import { engineShaderPath } from "./lib/engine-shader-source.mjs";
import { preprocess, shaderDefines } from "./lib/wgsl-variant.mjs";
import { getComputeKernel } from "./fixtures/ocean-three-cascade-support.mjs";
import Cartesian3 from "../../packages/core/Source/Cartesian3.js";
import EncodedCartesian3 from "../../packages/core/Source/EncodedCartesian3.js";
const { default: GlobeWaterOcean } =
  await import("../../packages/engine/Source/Scene/GlobeWaterOcean.js");
const { default: OceanSurfacePrimitive } =
  await import("../../packages/engine/Source/Scene/OceanSurfacePrimitive.js");

const { ShaderDefineExt, ShaderSourceId } = shaderDefines;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

const readLf = (rel) =>
  fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const SHADER_PATHS = {
  spd: path.relative(
    ROOT,
    engineShaderPath("Shaders/WebGPU/Ocean/OceanSlopeMipSpd.wgsl"),
  ),
  clipmap: path.relative(
    ROOT,
    engineShaderPath("Shaders/WebGPU/Globe/WaterClipmapBake.wgsl"),
  ),
  cdlod: path.relative(
    ROOT,
    engineShaderPath("Shaders/WebGPU/Ocean/OceanCdlodIndirect.wgsl"),
  ),
  foam: path.relative(
    ROOT,
    engineShaderPath("Shaders/WebGPU/Ocean/OceanFoamAdvect.wgsl"),
  ),
};

const WGSL_TYPE_BYTES = {
  f32: 4,
  u32: 4,
  i32: 4,
  "vec2<f32>": 8,
  "vec2<u32>": 8,
  "vec4<f32>": 16,
  "vec4<u32>": 16,
};

function auditComputeShaderLimits(source) {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  const storageTextures = [
    ...code.matchAll(/\btexture_storage_2d(?:_array)?\s*</g),
  ].length;
  let ldsBytes = 0;
  for (const m of code.matchAll(
    /\bvar<workgroup>\s+\w+\s*:\s*array<\s*([^,]+?)\s*,\s*(\d+)u?\s*>/g,
  )) {
    const elem = m[1].replace(/\s+/g, "");
    const stride = WGSL_TYPE_BYTES[elem];
    assert.ok(stride > 0, `unknown workgroup array element type: ${elem}`);
    ldsBytes += stride * Number(m[2]);
  }
  return { storageTextures, ldsBytes };
}

const packU32Words = (words) => ({
  bytes: new Uint8Array(new Uint32Array(words).buffer),
});

function bundleEngineModule(relPath, extra = {}) {
  return bundle({
    path: path.join(ROOT, relPath),
    source: readLf(relPath),
    real: [],
    realDir: ENGINE_SRC,
    ...extra,
  });
}

/** Reference 8-step CPU 2x2 box-filter mip pyramid in IEEE f32. */
function cpuBoxPyramid8(baseData, baseSize, layers) {
  const F = Math.fround;
  const mips = [baseData];
  let prev = baseData;
  let prevSize = baseSize;
  for (let level = 1; level <= 8; level++) {
    const nextSize = Math.max(1, prevSize >> 1);
    const out = new Float32Array(nextSize * nextSize * layers * 4);
    for (let layer = 0; layer < layers; layer++) {
      for (let y = 0; y < nextSize; y++) {
        for (let x = 0; x < nextSize; x++) {
          const sx0 = x * 2;
          const sy0 = y * 2;
          const sx1 = Math.min(prevSize - 1, sx0 + 1);
          const sy1 = Math.min(prevSize - 1, sy0 + 1);
          const oOut = ((layer * nextSize + y) * nextSize + x) * 4;
          const i00 = ((layer * prevSize + sy0) * prevSize + sx0) * 4;
          const i10 = ((layer * prevSize + sy0) * prevSize + sx1) * 4;
          const i01 = ((layer * prevSize + sy1) * prevSize + sx0) * 4;
          const i11 = ((layer * prevSize + sy1) * prevSize + sx1) * 4;
          for (let c = 0; c < 4; c++) {
            const s = F(
              F(F(prev[i00 + c] + prev[i10 + c]) + prev[i01 + c]) +
                prev[i11 + c],
            );
            out[oOut + c] = F(s * 0.25);
          }
        }
      }
    }
    mips.push(out);
    prev = out;
    prevSize = nextSize;
  }
  return mips;
}

function assertSpdMatchesCpuPyramid(spdWgsl, baseData, layers = 3) {
  const mod = compileComputeModule(spdWgsl);
  const makeMip = (dim, data = null) => ({
    width: dim,
    height: dim,
    depthOrArrayLayers: layers,
    format: "rgba16float",
    data,
  });
  const m = [256, 128, 64, 32, 16, 8, 4, 2, 1].map((d, i) =>
    makeMip(d, i === 0 ? baseData : null),
  );
  for (const [b, sz, wg] of [
    [0, 256, 8],
    [4, 16, 1],
  ]) {
    const binds = {
      0: m[b],
      1: m[b + 1],
      2: m[b + 2],
      3: m[b + 3],
      4: m[b + 4],
      5: packU32Words([sz, 0, layers, 0]),
    };
    mod.dispatch("spdDownsample4Mips", binds, [wg, wg, layers]);
  }
  const cpuMips = cpuBoxPyramid8(baseData, 256, layers);
  for (let level = 1; level <= 8; level++) {
    const g = m[level].data;
    const c = cpuMips[level];
    let maxErr = 0;
    for (let i = 0; i < g.length; i++) {
      maxErr = Math.max(maxErr, Math.abs(g[i] - c[i]));
    }
    assert.ok(maxErr < 1.0e-6, `mip ${level} err ${maxErr} >= 1e-6`);
  }
}

function assertClipmapSdfAndBathyParity(
  clipmapWgsl,
  gpuComputeMod,
  kernelMod,
  params,
) {
  const cpuRef = kernelMod.rasterizeWaterMaskTile(params);
  const cpuHydro = new Uint8Array(cpuRef.hydroBuffer);
  const cpuBathy = new Uint8Array(cpuRef.bathyBuffer);
  const hasPolys = (params.polygons?.length ?? 0) > 0;
  const prepared = hasPolys
    ? gpuComputeMod.prepareWaterClipmapGpuInputs(params, {
        preRasterizedHydro: new Uint8Array(
          kernelMod.rasterizeWaterMaskTile({
            ...params,
            sdfRadiusTexels: 0,
          }).hydroBuffer,
        ),
        applySdf: true,
      })
    : gpuComputeMod.prepareWaterClipmapGpuInputs(params);

  const mod = compileComputeModule(clipmapWgsl);
  const { width: w, height: h } = prepared;
  const srcHydroData = Float32Array.from(prepared.srcHydroRgba, (v) => v / 255);
  const bw = Math.max(1, prepared.bathyWidth);
  const bh = Math.max(1, prepared.bathyHeight);
  const srcBathyData = new Float32Array(bw * bh * 4);
  for (let i = 0; i < prepared.srcBathyDepths.length; i++) {
    srcBathyData[i * 4] = prepared.srcBathyDepths[i];
    srcBathyData[i * 4 + 3] = 1.0;
  }
  const edtHoriz = { width: w, height: h, format: "rg32float", data: null };
  const dstHydro = { width: w, height: h, format: "rgba8unorm", data: null };
  const dstBathy = { width: w, height: h, format: "rgba8unorm", data: null };
  const bindings = {
    0: { width: w, height: h, format: "rgba8unorm", data: srcHydroData },
    1: { width: bw, height: bh, format: "r32float", data: srcBathyData },
    2: edtHoriz,
    3: edtHoriz,
    4: dstHydro,
    5: dstBathy,
    6: { bytes: new Uint8Array(prepared.uniformBytes) },
  };
  mod.dispatch("bakeClipmapEdtHorizontal", bindings, [1, h, 1]);
  mod.dispatch("bakeClipmapEdtVerticalAndBathy", bindings, [w, 1, 1]);

  let maxHydroDiff = 0;
  let maxBathyDiff = 0;
  for (let i = 0; i < cpuHydro.length; i++) {
    const gh = Math.round(dstHydro.data[i] * 255);
    const gb = Math.round(dstBathy.data[i] * 255);
    maxHydroDiff = Math.max(maxHydroDiff, Math.abs(gh - cpuHydro[i]));
    maxBathyDiff = Math.max(maxBathyDiff, Math.abs(gb - cpuBathy[i]));
  }
  assert.ok(maxHydroDiff <= 1, `hydro diff ${maxHydroDiff} > 1 u8 LSB`);
  assert.ok(maxBathyDiff <= 1, `bathy diff ${maxBathyDiff} > 1 u8 LSB`);
}

function assertFoamMultiRateDecayInvariance(foamRawWgsl) {
  const foamMod = getComputeKernel(foamRawWgsl, { withPrelude: true });
  const dim = 8;
  const layers = 3;
  const makeArr = () => ({
    width: dim,
    height: dim,
    depthOrArrayLayers: layers,
    format: "rgba16float",
    data: new Float32Array(dim * dim * layers * 4),
  });
  const zeroDisp = makeArr();
  const ping = [makeArr(), makeArr()];
  const seeds = [0.8, 0.5, 0.3];
  for (let l = 0; l < layers; l++) {
    for (let p = 0; p < dim * dim; p++) {
      ping[0].data[(l * dim * dim + p) * 4] = Math.fround(seeds[l]);
      ping[0].data[(l * dim * dim + p) * 4 + 3] = 1.0;
    }
  }
  const dt = 0.05;
  const [tau, layerTauScale] = [1.25, [1.65, 0.92, 0.92]];
  const steps = [
    [2, 1, dt, dt, dt],
    [1, 2, 2 * dt, 2 * dt, dt],
    [2, 1, 3 * dt, dt, dt],
    [0, 3, 4 * dt, 2 * dt, dt],
  ];
  let active = 0;
  for (let s = 0; s < steps.length; s++) {
    const [firstLayer, , d0, d1, d2] = steps[s];
    const buf = new ArrayBuffer(64);
    new Uint32Array(buf, 0, 2).set([dim, layers]);
    new Uint32Array(buf, 48, 1)[0] = firstLayer;
    new Float32Array(buf, 8, 2).set([dt, tau]);
    new Float32Array(buf, 32, 3).set([250, 42, 7]);
    new Float32Array(buf, 52, 3).set([d0, d1, d2]);
    const next = 1 - active;
    const binds = {
      0: ping[active],
      1: zeroDisp,
      2: ping[next],
      3: { bytes: new Uint8Array(buf) },
    };
    foamMod.dispatch("advectFoam", binds, [1, 1, layers]);
    if (s === 0) {
      assert.equal(ping[next].data[0], Math.fround(seeds[0]));
      assert.equal(ping[next].data[dim * dim * 4], Math.fround(seeds[1]));
    }
    active = next;
  }
  for (let l = 0; l < layers; l++) {
    const expected = seeds[l] * Math.exp((-4 * dt) / (tau * layerTauScale[l]));
    assert.ok(Math.abs(ping[active].data[l * dim * dim * 4] - expected) < 1e-4);
  }
}

function assertCdlodIndirectCompaction64(cdlodWgsl) {
  const mod = compileComputeModule(cdlodWgsl);
  const candidateCount = 64;
  const maxNodes = 1024;
  const strideFloats = 20;
  const candidateFloats = new Float32Array(maxNodes * strideFloats);
  const camEnc = EncodedCartesian3.fromCartesian(
    Cartesian3.fromRadians(0.0, 0.0, 2000.0),
  );
  const occW = 16;
  const occH = 8;
  const occData = new Float32Array(occW * occH * 4);
  for (let y = 0; y < occH; y++) {
    for (let x = 0; x < occW; x++) {
      occData[(y * occW + x) * 4] = x < 4 ? 0.0 : 1.0;
      occData[(y * occW + x) * 4 + 3] = 1.0;
    }
  }
  const planes = [
    [0, 1, 0, 120000],
    [0, -1, 0, 120000],
    [0, 0, 1, 120000],
    [0, 0, -1, 120000],
    [1, 0, 0, 2.0e7],
    [-1, 0, 0, 2.0e7],
  ];
  const expectedVisible = [];
  for (let i = 0; i < candidateCount; i++) {
    const bucket = i % 4;
    const alt = (i & 4) !== 0;
    let lon;
    let lat;
    let waterFlag = 1.0;
    if (bucket === 0) {
      lon = 0.002 + (i >> 2) * 0.0004;
      lat = (((i >> 2) % 5) - 2) * 0.0015;
      expectedVisible.push(i);
    } else if (bucket === 1) {
      [lon, lat] = alt ? [0.06, 0.0] : [0.0, -0.06];
    } else if (bucket === 2) {
      [lon, lat] = [Math.PI, (((i >> 2) % 3) - 1) * 0.002];
    } else {
      [lon, lat, waterFlag] = alt ? [0.003, 0.002, -1.0] : [-2.6, 0.0, 1.0];
    }
    const { high: hi, low: lo } = EncodedCartesian3.fromCartesian(
      Cartesian3.fromRadians(lon, lat, 0.0),
    );
    const b = i * strideFloats;
    candidateFloats.set([hi.x, hi.y, hi.z, 4, lo.x, lo.y, lo.z, waterFlag], b);
    candidateFloats.set([lon, lat, 0.002, 0.002, 0.25], b + 8);
  }
  assert.equal(expectedVisible.length, 16);

  const paramBuf = new ArrayBuffer(160);
  new Uint32Array(paramBuf, 0, 8).set([
    candidateCount,
    maxNodes,
    2400,
    6,
    1,
    1,
    occW,
    occH,
  ]);
  const f32 = new Float32Array(paramBuf);
  const { high: ch, low: cl } = camEnc;
  f32.set([ch.x, ch.y, ch.z, 12, cl.x, cl.y, cl.z, 0.02], 8);
  planes.forEach((pl, p) => f32.set(pl, 16 + p * 4));

  const compactBytes = new Uint8Array(maxNodes * 80);
  const indirectBytes = new Uint8Array(20);
  new Uint32Array(indirectBytes.buffer).set([99, 99, 99, 99, 99]);
  const bindings = {
    0: { bytes: new Uint8Array(candidateFloats.buffer) },
    1: { bytes: compactBytes },
    2: { bytes: indirectBytes },
    3: { bytes: new Uint8Array(paramBuf) },
    4: { width: occW, height: occH, format: "rgba8unorm", data: occData },
  };
  mod.dispatch("resetCdlodIndirectArgs", bindings, [1, 1, 1]);
  assert.deepEqual(
    [...new Uint32Array(indirectBytes.buffer)],
    [2400, 0, 0, 0, 0],
  );
  mod.dispatch("cullAndCompactCdlodNodes", bindings, [1, 1, 1]);
  assert.deepEqual(
    [...new Uint32Array(indirectBytes.buffer)],
    [2400, expectedVisible.length, 0, 0, 0],
  );
  const compactFloats = new Float32Array(compactBytes.buffer);
  for (let slot = 0; slot < expectedVisible.length; slot++) {
    const srcIdx = expectedVisible[slot];
    for (let f = 0; f < strideFloats; f++) {
      assert.equal(
        compactFloats[slot * strideFloats + f],
        candidateFloats[srcIdx * strideFloats + f],
      );
    }
  }
}

before(async () => {
  await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
});

test("1. ShaderSourceId 71..73 registry, 0 new ShaderDefineExt bits, Naga validation, and baseline limits", () => {
  assert.equal(ShaderSourceId.OCEAN_SLOPE_MIP_SPD, 71);
  assert.equal(ShaderSourceId.WATER_CLIPMAP_BAKE, 72);
  assert.equal(ShaderSourceId.OCEAN_CDLOD_INDIRECT, 73);

  const extEntries = Object.entries(ShaderDefineExt);
  assert.equal(extEntries.length, 31, "ShaderDefineExt count matches layout");
  assert.equal(ShaderDefineExt.WATER_TOROIDAL_CLIPMAP, 1 << 21);
  assert.equal(ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD, 1 << 22);
  assert.equal(ShaderDefineExt.WATER_SCENE_VOLUME, 1 << 23);
  assert.ok(extEntries.every(([, bit]) => bit > 0 && bit <= 1 << 30));

  const layoutJson = JSON.parse(
    readLf("Tools/visual-regression/fixtures/shader-registry-layout.json"),
  );
  const sourceIds = Object.values(layoutJson).find(
    (v) => Array.isArray(v) && v.some((r) => r.id === 71),
  );
  assert.ok(sourceIds, "expected ShaderSourceId list in layout JSON");
  for (const [idNum, expectedName] of [
    [71, "OCEAN_SLOPE_MIP_SPD"],
    [72, "WATER_CLIPMAP_BAKE"],
    [73, "OCEAN_CDLOD_INDIRECT"],
  ]) {
    const row = sourceIds.find((r) => r.id === idNum);
    assert.ok(row && row.name === expectedName);
    assert.equal(row.owner, "water-ocean");
    assert.equal(row.status, "consumed");
  }

  for (const [k, relPath] of Object.entries(SHADER_PATHS)) {
    if (k === "foam") {
      continue;
    }
    const preprocessed = preprocess(readLf(relPath), 0, 0, 0);
    validateWgsl(preprocessed);
    const { storageTextures, ldsBytes } =
      auditComputeShaderLimits(preprocessed);
    assert.ok(storageTextures <= 4 && ldsBytes <= 16384, relPath);
  }
  assert.deepEqual(auditComputeShaderLimits(readLf(SHADER_PATHS.spd)), {
    storageTextures: 4,
    ldsBytes: 4096,
  });
  assert.deepEqual(auditComputeShaderLimits(readLf(SHADER_PATHS.clipmap)), {
    storageTextures: 3,
    ldsBytes: 12288,
  });
  assert.deepEqual(auditComputeShaderLimits(readLf(SHADER_PATHS.cdlod)), {
    storageTextures: 0,
    ldsBytes: 0,
  });
  const lines = (rel) => readLf(rel).split("\n").length - 1;
  assert.ok(lines(SHADER_PATHS.clipmap) < 250);
  assert.ok(lines(SHADER_PATHS.cdlod) < 250);
  assert.ok(
    lines(
      "packages/engine/Source/Renderer/WebGPU/WebGPUWaterClipmapCompute.ts",
    ) < 500,
  );
  for (const capped of [
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanSpdAndMultiRate.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanComputeChain.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeToroidalClipmap.ts",
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanCdlod.ts",
    "packages/engine/Source/Scene/ToroidalHydroClipmap.ts",
    "packages/engine/Source/Scene/EllipsoidalOceanQuadtree.ts",
    "packages/engine/Source/Scene/EllipsoidalOceanQuadtreeSeams.ts",
    "Tools/visual-regression/ocean-compute-fastpaths.spec.mjs",
  ]) {
    assert.ok(lines(capped) < 950, `${capped} >= 950 lines`);
  }
});

test("2. ACC-C1: OceanSlopeMipSpd.wgsl 2-pass pyramid matches 8-step CPU box filter (< 1e-6) and cuts steady dispatches 13 -> 9", async () => {
  const spdWgsl = readLf(SHADER_PATHS.spd);
  const layers = 3;
  const dispBase = new Float32Array(256 * 256 * layers * 4);
  const slopeBase = new Float32Array(256 * 256 * layers * 4);
  for (let layer = 0; layer < layers; layer++) {
    const k = layer + 1;
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const o = ((layer * 256 + y) * 256 + x) * 4;
        const fx = x / 256;
        const fy = y / 256;
        const p2 = 2 * Math.PI;
        dispBase[o] = Math.fround(
          Math.sin(p2 * k * fx) * Math.cos(p2 * (k + 1) * fy) + 0.35 * layer,
        );
        dispBase[o + 1] = Math.fround(
          0.75 * Math.cos(2 * p2 * fx - p2 * fy) - 0.15 * k,
        );
        dispBase[o + 2] = Math.fround(
          (x === 73 && y === 141 ? 6.0 : 0.0) + 0.25 * (fx - fy),
        );
        dispBase[o + 3] = Math.fround(0.4 + 0.2 * Math.sin(3 * p2 * (fx + fy)));
        const sx = Math.fround(0.12 * fx + 0.08 * k);
        const sy = Math.fround(-0.09 * fy + 0.05 * Math.sin(4 * p2 * fx));
        slopeBase[o] = sx;
        slopeBase[o + 1] = sy;
        slopeBase[o + 2] = Math.fround(sx * sx + 0.02 * layer);
        slopeBase[o + 3] = Math.fround(sy * sy + 0.01);
      }
    }
  }
  assertSpdMatchesCpuPyramid(spdWgsl, dispBase, layers);
  assertSpdMatchesCpuPyramid(spdWgsl, slopeBase, layers);

  const api = await loadOceanRenderer();
  const { device, log } = createRecordingDevice();
  // spdMipPyramid off (the default): one merge dispatch per mip level.
  const basePrim = makeOceanPrimitive({ ifftKernel: "stockham" });
  const baseFrames = await runOceanFrames(api, device, log, basePrim, 3);
  assert.equal(baseFrames[1].length, 15, "bake frame = 15 dispatches");
  assert.equal(baseFrames[2].length, 13, "steady Stockham = 13 dispatches");
  assert.equal(
    baseFrames[2].filter((d) => d.entryPoint === "spdDownsample4Mips").length,
    0,
  );
  assert.equal(baseFrames[2].filter((d) => d.entryPoint === "merge").length, 9);
  api.destroyWebGPUOceanResources(basePrim);
  const prim = makeOceanPrimitive({
    ifftKernel: "stockham",
    spdMipPyramid: true,
  });
  const frames = await runOceanFrames(api, device, log, prim, 3);
  assert.equal(frames[1].length, 11, "bake frame = 11 dispatches (was 15)");
  assert.equal(frames[2].length, 9, "steady Stockham = 9 dispatches (was 13)");
  assert.equal(
    frames[2].filter((d) => d.entryPoint === "spdDownsample4Mips").length,
    4,
  );
  assert.equal(frames[2].filter((d) => d.entryPoint === "merge").length, 1);
  // With the switch on and no downsample pipeline, the per-level merges run.
  prim._webgpuCache.spdMipPipeline = null;
  const [fallback] = await runOceanFrames(api, device, log, prim, 1);
  assert.equal(fallback.filter((d) => d.entryPoint === "merge").length, 9);
  api.destroyWebGPUOceanResources(prim);
});

test("3. ACC-C2: 1/2/4 multi-rate Stockham cascade amortization (-41.7% workgroups), dirty/jump resets, and foam layerDt invariance", async () => {
  assert.equal(new OceanSurfacePrimitive().multiRateCascades, false);
  assert.equal(new GlobeWaterOcean().multiRateCascades, false);

  const api = await loadOceanRenderer();
  const { device, log } = createRecordingDevice();
  const prim = makeOceanPrimitive({
    ifftKernel: "stockham",
    _multiRateCascades: true,
    _anchor: { x: 6378137.0, y: 0.0, z: 0.0 },
  });
  const camPos = { x: 6378137.5, y: 0.0, z: 25.0 };
  const stepFrame = (frameNumber, timeSeconds) => {
    log.beginFrame(frameNumber);
    const fs = makeOceanFrameState(device, {
      frameNumber,
      seconds: timeSeconds,
    });
    fs.context.uniformState.cameraPosition = camPos;
    api.updateWebGPUOcean(prim, fs);
  };

  stepFrame(0, 0.0);
  await new Promise((done) => setImmediate(done));

  const readEvolveLayers = (fromIdx) => {
    const slice = log.dispatches.slice(fromIdx);
    const ev = slice.find((d) => d.entryPoint === "evolve");
    assert.ok(ev, "expected evolve dispatch");
    const sb = ev.entries.find((e) => e.binding === 3).snapshotBytes;
    const dv = new DataView(sb.buffer, sb.byteOffset, sb.byteLength);
    const firstLayer = dv.getUint32(36, true);
    const activeLayers = ev.workgroups[2];
    const sh = slice.find((d) => d.entryPoint === "horizontalStockham");
    assert.equal(sh.workgroups[1], activeLayers);
    return { firstLayer, activeLayers };
  };

  const schedules = [];
  for (let f = 1; f <= 8; f++) {
    const start = log.dispatches.length;
    stepFrame(f, f * 0.05);
    schedules.push(readEvolveLayers(start));
  }
  assert.deepEqual(schedules[0], { firstLayer: 0, activeLayers: 3 });
  assert.deepEqual(
    schedules.slice(1, 5).map((s) => s.activeLayers),
    [1, 2, 1, 3],
  );
  assert.deepEqual(
    schedules.slice(1, 5).map((s) => s.firstLayer),
    [2, 1, 2, 0],
  );
  assert.deepEqual(
    schedules.slice(5, 8).map((s) => s.activeLayers),
    [1, 2, 1],
  );
  const fourFrameUpdates = schedules
    .slice(1, 5)
    .reduce((acc, s) => acc + s.activeLayers, 0);
  assert.equal(fourFrameUpdates, 7);
  assert.ok(Math.abs((12 - fourFrameUpdates) / 12 - 5 / 12) < 1.0e-12);

  prim._paramsDirty = true;
  prim._windSpeed = 16.0;
  let mark = log.dispatches.length;
  stepFrame(9, 9 * 0.05);
  assert.deepEqual(readEvolveLayers(mark), { firstLayer: 0, activeLayers: 3 });

  mark = log.dispatches.length;
  stepFrame(10, 10 * 0.05);
  assert.deepEqual(readEvolveLayers(mark), { firstLayer: 2, activeLayers: 1 });

  camPos.y += 750.0;
  mark = log.dispatches.length;
  stepFrame(11, 11 * 0.05);
  assert.deepEqual(readEvolveLayers(mark), { firstLayer: 0, activeLayers: 3 });

  prim._multiRateCascades = false;
  for (let f = 12; f <= 14; f++) {
    mark = log.dispatches.length;
    stepFrame(f, f * 0.05);
    assert.deepEqual(readEvolveLayers(mark), {
      firstLayer: 0,
      activeLayers: 3,
    });
  }
  api.destroyWebGPUOceanResources(prim);
  assertFoamMultiRateDecayInvariance(readLf(SHADER_PATHS.foam));
});

test("4. ACC-C3: WaterClipmapBake.wgsl 2D EDT + bathymetry <= 1 u8 LSB parity and ToroidalHydroClipmap GPU bake + polygon fallback", async () => {
  await loadOceanRenderer();
  const kernelMod =
    await import("../../packages/engine/Source/Core/rasterizeWaterMaskTileKernel.ts");
  const clipmapSceneMod =
    await import("../../packages/engine/Source/Scene/ToroidalHydroClipmap.ts");
  const gpuComputeMod = await bundleEngineModule(
    "packages/engine/Source/Renderer/WebGPU/WebGPUWaterClipmapCompute.ts",
  );
  const gpuClipmapHostMod = await bundleEngineModule(
    "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeToroidalClipmap.ts",
  );
  const clipmapWgsl = readLf(SHADER_PATHS.clipmap);

  const bathyGridA = new Float32Array(17 * 17);
  for (let gy = 0; gy < 17; gy++) {
    for (let gx = 0; gx < 17; gx++) {
      bathyGridA[gy * 17 + gx] = Math.max(
        0,
        (gx - 2.5) * 18.0 + 6.0 * Math.sin(gy * 0.4),
      );
    }
  }
  const islandPoly = [];
  for (let k = 0; k < 16; k++) {
    const a = (2 * Math.PI * k) / 16;
    islandPoly.push(
      -0.015 + 0.0022 * Math.cos(a),
      0.345 + 0.0022 * Math.sin(a),
    );
  }
  assertClipmapSdfAndBathyParity(clipmapWgsl, gpuComputeMod, kernelMod, {
    width: 64,
    height: 64,
    west: -0.02,
    south: 0.34,
    east: -0.01,
    north: 0.35,
    oceanDefault: true,
    defaultWaterTypeCode: 1,
    defaultOpticalClass: 0.18,
    defaultDepthMeters: 80.0,
    sdfRadiusTexels: 4,
    polygons: [
      { coords: islandPoly, invert: true },
      {
        coords: [-0.02, 0.34, -0.0182, 0.34, -0.0182, 0.35, -0.02, 0.35],
        invert: true,
      },
    ],
    bathymetry: { width: 17, height: 17, depthsMeters: bathyGridA },
  });

  const wB = 48;
  const hB = 32;
  const rgbaB = new Uint8Array(wB * hB * 4);
  const rgbaC = new Uint8Array(wB * hB * 4);
  for (let y = 0; y < hB; y++) {
    for (let x = 0; x < wB; x++) {
      const o = (y * wB + x) * 4;
      const wet = Math.abs(y - (15 + 4 * Math.sin(x * 0.18))) < 7.5;
      rgbaB.set([wet ? 255 : 0, wet ? 9 : 0, 152, wet ? 96 : 0], o);
      const bay = x > 28 && y > 6 && y < 26;
      rgbaC.set(
        [
          wet || bay ? 255 : 0,
          bay ? 1 : wet ? 9 : 0,
          bay ? 24 + y : 152,
          wet || bay ? 96 : 0,
        ],
        o,
      );
    }
  }
  for (const baseRgbaHydro of [rgbaB, rgbaC]) {
    assertClipmapSdfAndBathyParity(clipmapWgsl, gpuComputeMod, kernelMod, {
      width: wB,
      height: hB,
      west: 0.1,
      south: -0.2,
      east: 0.106,
      north: -0.196,
      oceanDefault: false,
      sdfRadiusTexels: 3,
      baseRgbaHydro,
    });
  }

  const { device, log } = createRecordingDevice();
  const host = {
    _device: device,
    _toroidalBindGroupLayout2: null,
    _waterMaskSampler: null,
    _toroidalClipmapTexture: null,
    _toroidalClipmapView: null,
    _toroidalClipmapRingSize: 0,
    _toroidalClipmapLayerCount: 0,
    _retiredWaterMaskTextures: [],
  };
  const clipmap = new clipmapSceneMod.ToroidalHydroClipmap({
    ringSizeTexels: 64,
    ringCount: 2,
    maxStripUploadsPerFrame: 4,
  });
  clipmap.setFeatureProvider(() => ({
    oceanDefault: true,
    sdfRadiusTexels: 2,
  }));
  clipmap._gpuUploadActive = true;
  clipmap.updateForCamera(0.1, 0.2, undefined, { context: { isWebGPU: true } });
  assert.equal(clipmap.getStats().totalStripUploads, 0);
  assert.equal(clipmap.getStats().pendingSubRects, 8);
  assert.equal(
    gpuClipmapHostMod.uploadToroidalClipmapStrips(host, clipmap, 4),
    4,
  );
  assert.equal(clipmap.getStats().pendingSubRects, 4);
  assert.equal(
    gpuClipmapHostMod.uploadToroidalClipmapStrips(host, clipmap, 4),
    4,
  );
  assert.equal(clipmap.anyRingReady, true);
  assert.equal(clipmap.getStats().pendingSubRects, 0);
  assert.equal(clipmap.getStats().totalStripUploads, 8);
  const countEp = (ep) =>
    log.dispatches.filter((d) => d.entryPoint === ep).length;
  assert.equal(countEp("bakeClipmapEdtHorizontal"), 8);
  assert.equal(countEp("bakeClipmapEdtVerticalAndBathy"), 8);
  assert.deepEqual(
    [...new Set(log.copies.map((c) => c.dst.origin.z))].sort((a, b) => a - b),
    [0, 1, 2, 3],
  );

  const clipmapPoly = new clipmapSceneMod.ToroidalHydroClipmap({
    ringSizeTexels: 32,
    ringCount: 1,
    maxStripUploadsPerFrame: 8,
  });
  clipmapPoly.setFeatureProvider(() => ({
    polygons: [{ coords: [-0.005, -0.005, 0.005, -0.005, 0.005, 0.005] }],
  }));
  clipmapPoly.updateForCamera(0, 0, undefined, { context: { isWebGPU: true } });
  assert.equal(clipmapPoly.drainGpuBakeJobs(8).length, 0);
  assert.equal(
    gpuClipmapHostMod.uploadToroidalClipmapStrips(host, clipmapPoly),
    4,
  );
  gpuClipmapHostMod.releaseToroidalClipmapTexture(host, true);
  clipmap.destroy();
  clipmapPoly.destroy();
});

test("5. ACC-C4: OceanCdlodIndirect.wgsl 64-candidate frustum/horizon/land-mask compaction and lazy drawIndirectBuffer wiring", async () => {
  assertCdlodIndirectCompaction64(readLf(SHADER_PATHS.cdlod));

  const api = await loadOceanRenderer();
  const { device, log } = createRecordingDevice();
  const nodeData = new Float32Array(40);
  const enc = EncodedCartesian3.fromCartesian(Cartesian3.fromRadians(0, 0, 0));
  nodeData.set([
    enc.high.x,
    enc.high.y,
    enc.high.z,
    2.0,
    enc.low.x,
    enc.low.y,
    enc.low.z,
    1.0,
    0.0,
    0.0,
    0.01,
    0.01,
  ]);
  nodeData.set(nodeData.subarray(0, 20), 20);

  const prim = makeOceanPrimitive({
    _wholeEarthCdlod: true,
    _gpuIndirectCull: false,
    _cdlodNodeData: nodeData,
    _cdlodLeafCount: 2,
  });
  const camPos = Cartesian3.fromRadians(0.0, 0.0, 500.0);
  const step = (frameNumber, t) => {
    log.beginFrame(frameNumber);
    const fs = makeOceanFrameState(device, { frameNumber, seconds: t });
    fs.camera = { positionWC: camPos };
    fs.cullingVolume = { planes: [{ x: 1, y: 0, z: 0, w: 50000 }] };
    api.updateWebGPUOcean(prim, fs);
    return fs.commandList;
  };

  step(0, 0.0);
  await new Promise((done) => setImmediate(done));
  assert.equal(step(1, 0.05)[0].drawIndirectBuffer, undefined);
  const hasCullPipeline = () =>
    log.pipelines.some(
      (p) => p.descriptor?.compute?.entryPoint === "cullAndCompactCdlodNodes",
    );
  assert.equal(hasCullPipeline(), false);

  prim._gpuIndirectCull = true;
  const dispatchBefore = log.dispatches.length;
  const cmdsOn = step(2, 0.1);
  assert.ok(cmdsOn[0].drawIndirectBuffer);
  assert.ok(
    (cmdsOn[0].drawIndirectBuffer.usage & GPUBufferUsage.INDIRECT) !== 0 &&
      (cmdsOn[0].drawIndirectBuffer.usage & GPUBufferUsage.STORAGE) !== 0,
  );
  assert.equal(hasCullPipeline(), true);
  const newEps = log.dispatches.slice(dispatchBefore).map((d) => d.entryPoint);
  assert.ok(newEps.includes("resetCdlodIndirectArgs"));
  assert.ok(newEps.includes("cullAndCompactCdlodNodes"));
  api.destroyWebGPUOceanResources(prim);
});

test("6. BEHAVIORAL MUTANTS: M-SPD, M-FOAM-DT, M-CLIPMAP-EDT, and M-CDLOD-CULL turn RED with AssertionError", async () => {
  await loadOceanRenderer();
  const spdWgsl = readLf(SHADER_PATHS.spd);
  const spdMutant = spdWgsl.replace(
    "avg2 = 0.25 * (sTile[r0] + sTile[r0 + 1u] + sTile[r1] + sTile[r1 + 1u]);",
    "avg2 = 0.5 * (sTile[r0] + sTile[r0 + 1u] + sTile[r1] + sTile[r1 + 1u]);",
  );
  assert.notEqual(spdMutant, spdWgsl);
  assert.throws(
    () =>
      assertSpdMatchesCpuPyramid(
        spdMutant,
        new Float32Array(256 * 256 * 3 * 4).fill(1.0),
        3,
      ),
    assert.AssertionError,
  );

  const foamRaw = readLf(SHADER_PATHS.foam);
  const foamMutant = foamRaw.replace(
    "let dtPos = max(layerDtAt(layer), 0.0);",
    "let dtPos = max(params.dt, 0.0);",
  );
  assert.notEqual(foamMutant, foamRaw);
  assert.throws(
    () => assertFoamMultiRateDecayInvariance(foamMutant),
    assert.AssertionError,
  );

  const kernelMod =
    await import("../../packages/engine/Source/Core/rasterizeWaterMaskTileKernel.ts");
  const computeRel =
    "packages/engine/Source/Renderer/WebGPU/WebGPUWaterClipmapCompute.ts";
  const mutatedComputeMod = await bundleEngineModule(computeRel, {
    mutate: (s) => s.replace("u32[3] = applySdf;", "u32[3] = 0;"),
    label: "M-CLIPMAP-APPLY-SDF",
  });
  const islandParams = {
    width: 32,
    height: 32,
    west: 0,
    south: 0,
    east: 0.01,
    north: 0.01,
    oceanDefault: true,
    sdfRadiusTexels: 4,
    polygons: [
      {
        coords: [0.004, 0.004, 0.006, 0.004, 0.006, 0.006, 0.004, 0.006],
        invert: true,
      },
    ],
  };
  assert.throws(
    () =>
      assertClipmapSdfAndBathyParity(
        readLf(SHADER_PATHS.clipmap),
        mutatedComputeMod,
        kernelMod,
        islandParams,
      ),
    assert.AssertionError,
  );

  const clipmapWgsl = readLf(SHADER_PATHS.clipmap);
  const clipmapWgslMutant = clipmapWgsl.replace(
    "let dySq = f32(ny - y) * f32(ny - y);",
    "let dySq = INF_DIST_SQ;",
  );
  assert.notEqual(clipmapWgslMutant, clipmapWgsl);
  const realComputeMod = await bundleEngineModule(computeRel);
  assert.throws(
    () =>
      assertClipmapSdfAndBathyParity(
        clipmapWgslMutant,
        realComputeMod,
        kernelMod,
        islandParams,
      ),
    assert.AssertionError,
  );

  const cdlodWgsl = readLf(SHADER_PATHS.cdlod);
  const cdlodMutant = cdlodWgsl.replace(
    "if (visible && params.horizonCullEnabled != 0u) {",
    "if (false && visible && params.horizonCullEnabled != 0u) {",
  );
  assert.notEqual(cdlodMutant, cdlodWgsl);
  assert.throws(
    () => assertCdlodIndirectCompaction64(cdlodMutant),
    assert.AssertionError,
  );
});
