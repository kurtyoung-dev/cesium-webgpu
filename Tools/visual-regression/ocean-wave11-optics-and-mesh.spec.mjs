// ocean-wave11-optics-and-mesh.spec.mjs — spectral ocean mesh isotropy, radial Nyquist window, anisotropic LEAN glints, C2 SWE, foam, caustics, and AgX tonemap.
// @purpose Verifies isotropic checkerboard ocean grid triangulation vs CDLOD morph parity, circular radial Nyquist spectrum rolloff, L2 prime rotation and Marangoni capillary damping, wind-aligned anisotropic Smith-GGX with sub-pixel LEAN variance AA and Ross-Bruneton grazing Fresnel mask, Sigg-Hadwiger 4-tap C2 cubic B-spline SWE sampling, cellular bubble-percolation foam with aerated plume emulsion and WGSL/GLSL Lekner-Dorf wet darkening, 3-wavelength chromatic Hessian seabed caustics, WGSL/GLSL AgX [5/6] Pade tonemapping parity, and kills 5 inertness mutants (M1..M5).
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import Tonemapper, {
  validateTonemapper,
} from "../../packages/engine/Source/Scene/Tonemapper.js";
import { getComputeKernel } from "./fixtures/ocean-three-cascade-support.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import {
  compileFunction,
  readConstants,
  stripComments,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  ShaderDefineHi,
  shaderDefines,
} from "./lib/wgsl-variant.mjs";
import { assertInertnessMutantTurnsRed } from "./water-spec-mutants.mjs";

const { ShaderDefineExt } = shaderDefines;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const readRepoText = (rel) =>
  fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const SHADERS = Object.freeze({
  init: () =>
    readEngineShader("Shaders/WebGPU/Ocean/OceanInitialSpectrum.wgsl"),
  surface: () => readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
  terrain: () => readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
  globeFs: () => readEngineShader("Shaders/GlobeFS.glsl"),
  tonemap: () =>
    preprocess(
      readEngineShader("Shaders/WebGPU/PostProcess/Tonemapping.wgsl"),
      0,
      0,
      0,
    ),
  tonemapF16: () =>
    preprocess(
      readEngineShader("Shaders/WebGPU/PostProcess/Tonemapping.wgsl"),
      0,
      0,
      ShaderDefineExt.SHADER_F16,
    ),
  csmTonemap: () =>
    readEngineShader("Shaders/WebGPU/chunks/functions/csm_tonemapping.wgsl"),
  agxGlsl: () =>
    readEngineShader("Shaders/PostProcessStages/AgxTonemapping.glsl"),
});

globalThis.GPUBufferUsage ??= {
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
};

let bundleCounter = 0;
async function bundleTsSource(
  sourceText,
  resolveSubdir,
  sourcefile,
  loader = "ts",
) {
  const res = await build({
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
    logLevel: "silent",
    stdin: {
      contents: sourceText,
      resolveDir: path.join(ROOT, resolveSubdir),
      sourcefile,
      loader,
    },
  });
  const b64 = Buffer.from(
    `${res.outputFiles[0].text}\n// seq=${++bundleCounter}`,
  ).toString("base64");
  return import(`data:text/javascript;base64,${b64}`);
}

function captureOceanGridBuffers(createOceanGridFn) {
  const device = {
    createBuffer: (desc) => ({ ...desc, data: null }),
    queue: {
      writeBuffer: (buf, _offset, data) => {
        buf.data = data.slice();
      },
    },
  };
  const cache = {};
  createOceanGridFn(device, cache);
  return {
    vertices: cache.gridVertexBuffer.data,
    indices: cache.gridIndexBuffer.data,
  };
}

const mixScalarOrVec = (a, b, t) => {
  if (typeof a === "number" && typeof b === "number") {
    return a + (b - a) * t;
  }
  const f = (k) => a[k] + (b[k] - a[k]) * (typeof t === "number" ? t : t[k]);
  if ("w" in a) {
    return vec4(f("x"), f("y"), f("z"), f("w"));
  }
  return "z" in a ? vec(f("x"), f("y"), f("z")) : vec2(f("x"), f("y"));
};

const powScalarOrVec = (a, b) => {
  if (typeof a === "number" && typeof b === "number") {
    return Math.pow(a, b);
  }
  const f = (k) =>
    Math.pow(
      typeof a === "number" ? a : a[k],
      typeof b === "number" ? b : b[k],
    );
  return vec(f("x"), f("y"), f("z"));
};

const log2Vec3 = (v) =>
  typeof v === "number"
    ? Math.log2(v)
    : vec(Math.log2(v.x), Math.log2(v.y), Math.log2(v.z));

const surfaceClean = (raw = SHADERS.surface(), ext = 0) =>
  stripComments(preprocess(raw, 0, 0, ext));

function surfaceGlobals(stripped) {
  return {
    ...readConstants(stripped),
    SlopeMap: null,
    DisplacementSampler: null,
    CoastalSweSurface: null,
    __functions: {
      mix: mixScalarOrVec,
      pow: powScalarOrVec,
      sin: Math.sin,
      cos: Math.cos,
      log2: log2Vec3,
    },
  };
}

function compileAnisoGlint(s) {
  const g = surfaceGlobals(s);
  const dGgx = compileFunction(s, "celestialDistributionGGX", g);
  const g1 = compileFunction(s, "celestialSmithG1", g);
  return compileFunction(s, "evaluateAnisotropicLeanGlintScale", {
    ...g,
    __functions: {
      ...g.__functions,
      celestialDistributionGGX: dGgx,
      celestialSmithG1: g1,
    },
  });
}

function compileHessianCaustics(s) {
  const g = surfaceGlobals(s);
  const jerlov = compileFunction(s, "jerlovExtinctionSigma", g);
  const beer = compileFunction(s, "evaluateBeerLambertTransmittance", {
    ...g,
    __functions: { ...g.__functions, jerlovExtinctionSigma: jerlov },
  });
  return compileFunction(s, "evaluateChromaticHessianCaustics", {
    ...g,
    __functions: { ...g.__functions, evaluateBeerLambertTransmittance: beer },
  });
}

function extractGlslFn(glslSource, fnName) {
  const clean = glslSource.replace(/\/\/[^\n]*/g, "");
  const headerRe = new RegExp(
    String.raw`\b(?:float|vec2|vec3|vec4)\s+${fnName}\s*\(([^)]*)\)\s*\{`,
  );
  const m = headerRe.exec(clean);
  assert.ok(m, `GLSL function ${fnName} not found`);
  let depth = 1;
  let pos = m.index + m[0].length;
  for (; pos < clean.length && depth > 0; pos++) {
    depth += clean[pos] === "{" ? 1 : clean[pos] === "}" ? -1 : 0;
  }
  const typeMap = {
    float: "f32",
    vec2: "vec2<f32>",
    vec3: "vec3<f32>",
    vec4: "vec4<f32>",
  };
  const params = m[1]
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const parts = p.split(/\s+/);
      return `${parts.at(-1)}: ${typeMap[parts[0]] ?? parts[0]}`;
    });
  const wgslBody = clean
    .slice(m.index + m[0].length, pos - 1)
    .replace(/\.r\b/g, ".x")
    .replace(/\.g\b/g, ".y")
    .replace(/\.b\b/g, ".z")
    .replace(/\bvec3\s*\(([^,()]+)\)/g, "vec3<f32>($1, $1, $1)")
    .replace(/\b(vec[234])\s*\(/g, "$1<f32>(")
    .replace(
      /\b(?:const\s+)?(?:float|vec[234])\s+([A-Za-z_]\w*)\s*=/g,
      "let $1 =",
    )
    .replace(
      /([A-Za-z_]\w*)\s*>\s*([0-9.eE+-]+)\s*\?\s*([^:;]+)\s*:\s*([^;]+);/g,
      "select($4, $3, $1 > $2);",
    )
    .replace(/,(\s*\))/g, "$1");
  return `fn ${fnName}(${params.join(", ")}) -> vec3<f32> {${wgslBody}}`;
}

function measureCrestInterpolationRms(grid, thetaRad) {
  const { vertices, indices } = grid;
  const kx = 6.0 * Math.PI * Math.cos(thetaRad);
  const ky = 6.0 * Math.PI * Math.sin(thetaRad);
  const wave = (u, v) => Math.cos(kx * u + ky * v);
  let sqErr = 0.0;
  let samples = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t] * 2;
    const i1 = indices[t + 1] * 2;
    const i2 = indices[t + 2] * 2;
    const u0 = vertices[i0];
    const v0 = vertices[i0 + 1];
    const u1 = vertices[i1];
    const v1 = vertices[i1 + 1];
    const u2 = vertices[i2];
    const v2 = vertices[i2 + 1];
    const u = (u0 + u1 + u2) / 3.0;
    const v = (v0 + v1 + v2) / 3.0;
    const interp = (wave(u0, v0) + wave(u1, v1) + wave(u2, v2)) / 3.0;
    const d = interp - wave(u, v);
    sqErr += d * d;
    samples++;
  }
  return Math.sqrt(sqErr / samples);
}

test("NSO-1: createOceanGrid alternates checkerboard diagonals isotropically while createCdlodUnitGrid preserves morph-invariant b-c parity", async () => {
  const drawMod = await bundleTsSource(
    readRepoText(
      "packages/engine/Source/Renderer/WebGPU/WebGPUOceanDrawUniforms.ts",
    ),
    "packages/engine/Source/Renderer/WebGPU",
    "WebGPUOceanDrawUniforms.ts",
  );
  const cdlodMod = await bundleTsSource(
    readRepoText("packages/engine/Source/Scene/EllipsoidalOceanQuadtree.ts"),
    "packages/engine/Source/Scene",
    "EllipsoidalOceanQuadtree.ts",
  );

  const oceanGrid = captureOceanGridBuffers(drawMod.createOceanGrid);
  const rmsPlus45 = measureCrestInterpolationRms(oceanGrid, Math.PI / 4);
  const rmsMinus45 = measureCrestInterpolationRms(oceanGrid, -Math.PI / 4);
  assert.ok(
    Math.abs(rmsPlus45 - rmsMinus45) < 1.0e-12,
    `checkerboard triangulation must treat +45 and -45 deg crests identically: ${rmsPlus45} vs ${rmsMinus45}`,
  );

  const cdlodGrid = cdlodMod.createCdlodUnitGrid(16);
  const cdlodBias = Math.abs(
    measureCrestInterpolationRms(cdlodGrid, Math.PI / 4) -
      measureCrestInterpolationRms(cdlodGrid, -Math.PI / 4),
  );
  assert.ok(cdlodBias > 0.01, "CDLOD unit grid retains uniform b-c diagonals");
  const vertCount = cdlodGrid.vertices.length / 2;
  for (let idx = 0; idx < vertCount; idx++) {
    const u = cdlodGrid.vertices[idx * 2];
    const v = cdlodGrid.vertices[idx * 2 + 1];
    const morphed = cdlodMod.morphCdlodGridUv(u, v, 1.0, 16);
    assert.ok(Math.abs(morphed.u * 8 - Math.round(morphed.u * 8)) < 1.0e-9);
    assert.ok(Math.abs(morphed.v * 8 - Math.round(morphed.v * 8)) < 1.0e-9);
  }
});

test("NSO-1: OceanInitialSpectrum applies circular radial Nyquist rolloff in single-cascade mode and zeroes Cartesian corner modes beyond nyqLayer", () => {
  const initRaw = SHADERS.init();
  const initStripped = stripComments(initRaw);
  const N = 64;
  const paramsSingle = {
    size: N,
    patchLength: 250.0,
    cascadeLength0: 250.0,
    cascadeLength1: 42.0,
    cascadeLength2: 7.0,
  };
  const cascadeLengthAt = compileFunction(initStripped, "cascadeLengthAt", {
    params: paramsSingle,
  });
  const smoothBandStep = compileFunction(initStripped, "smoothBandStep", {});
  const bandWindowSingle = compileFunction(initStripped, "cascadeBandWindow", {
    PI: Math.PI,
    params: paramsSingle,
    __functions: { cascadeLengthAt, smoothBandStep },
  });
  const nyq0 = 0.5 * N * ((2.0 * Math.PI) / 250.0);
  assert.equal(bandWindowSingle(0.5 * nyq0, 0, 1), 1.0);
  const midRolloff = bandWindowSingle(0.84 * nyq0, 0, 1);
  assert.ok(midRolloff > 0.1 && midRolloff < 0.9);
  assert.equal(bandWindowSingle(0.98 * nyq0, 0, 1), 0.0);

  const paramsTriple = { ...paramsSingle, size: 256 };
  const cascadeLengthAt3 = compileFunction(initStripped, "cascadeLengthAt", {
    params: paramsTriple,
  });
  const bandWindow3 = compileFunction(initStripped, "cascadeBandWindow", {
    PI: Math.PI,
    params: paramsTriple,
    __functions: { cascadeLengthAt: cascadeLengthAt3, smoothBandStep },
  });
  for (const k of [0.08, 0.35, 1.1, 4.5, 15.0, 45.0]) {
    const sum =
      bandWindow3(k, 0, 3) + bandWindow3(k, 1, 3) + bandWindow3(k, 2, 3);
    assert.ok(
      Math.abs(sum - 1.0) < 1.0e-6,
      `partition drift at k=${k}: ${sum}`,
    );
  }

  const noiseData = new Float32Array(3 * N * N * 4).fill(0.75);
  const h0Out = new Float32Array(3 * N * N * 4).fill(-1);
  const ab = new ArrayBuffer(80);
  const u32 = new Uint32Array(ab);
  const f32 = new Float32Array(ab);
  u32[0] = N;
  u32[1] = 3;
  f32.set([250, 9.81, 1, 0, 14, 4, 0.35, 0.25, 2000], 2);
  u32[11] = 1;
  f32.set([250, 42, 7, 3.3, 120000, 8], 12);
  const tex3 = (data) => ({
    width: N,
    height: N,
    depthOrArrayLayers: 3,
    format: "rgba32float",
    data,
  });
  const kernel = getComputeKernel(initRaw, { withPrelude: true });
  kernel.dispatch(
    "initialSpectrum",
    { 0: tex3(noiseData), 1: tex3(h0Out), 2: { bytes: new Uint8Array(ab) } },
    [N / 8, N / 8, 3],
  );
  const cornerIdx = (0 * N * N + 4 * N + 4) * 4;
  assert.deepEqual(
    Array.from(h0Out.slice(cornerIdx, cornerIdx + 4)),
    [0, 0, 0, 0],
  );
  const interiorIdx = (0 * N * N + 32 * N + 40) * 4;
  assert.ok(Math.hypot(h0Out[interiorIdx], h0Out[interiorIdx + 1]) > 0.0);
});

test("NSO-2: L2 prime rotation R / R^T is orthogonal and Marangoni capillary damping attenuates slope in persistent foam wakes", () => {
  const stripped = surfaceClean(
    SHADERS.surface(),
    ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
  );
  const base = surfaceGlobals(stripped);
  const normSq =
    base.CASCADE_L2_COS * base.CASCADE_L2_COS +
    base.CASCADE_L2_SIN * base.CASCADE_L2_SIN;
  assert.ok(Math.abs(normSq - 1.0) < 1.0e-6);

  const recordedUvs = [];
  const layerVecs = [
    vec4(0, 0, 0, 0),
    vec4(0, 0, 0, 0),
    vec4(1.0, 0.5, 0.0, 0.0),
  ];
  const sampleSlope = compileFunction(
    stripped,
    "sampleMultiCascadeSlopeCdlod",
    {
      ...base,
      __functions: {
        ...base.__functions,
        dpdx: () => vec2(0.001, 0.0),
        dpdy: () => vec2(0.0, 0.001),
        resolvedCascadeLengths: () => vec4(250.0, 42.0, 7.0, 3.0),
        textureSampleGrad: (_tex, _samp, uv, layer) => {
          if (layer === 2) {
            recordedUvs.push([uv.x, uv.y]);
          }
          return layerVecs[layer];
        },
      },
    },
  );
  const out = sampleSlope(vec2(2.0, 3.0), 1.0);
  const rawU2 = (2.0 * 250.0) / 7.0;
  const rawV2 = (3.0 * 250.0) / 7.0;
  const expU = rawU2 * base.CASCADE_L2_COS - rawV2 * base.CASCADE_L2_SIN;
  assert.ok(Math.abs(recordedUvs[0][0] - expU) < 1.0e-4);
  assert.ok(
    Math.abs(out.x - (base.CASCADE_L2_COS + 0.5 * base.CASCADE_L2_SIN)) <
      1.0e-6,
  );
  assert.ok(
    Math.abs(out.y - (-base.CASCADE_L2_SIN + 0.5 * base.CASCADE_L2_COS)) <
      1.0e-6,
  );

  const marangoni = compileFunction(
    stripped,
    "applyMarangoniCapillaryDamping",
    base,
  );
  const undamped = marangoni(vec4(0.4, -0.3, 0.3, 0.2), 0.0, 1.0);
  const damped = marangoni(vec4(0.4, -0.3, 0.3, 0.2), 1.0, 1.0);
  assert.ok(Math.abs(undamped.x - 0.4) < 1.0e-7);
  assert.ok(Math.abs(damped.x - 0.4 * 0.45) < 1.0e-6);
  assert.ok(damped.z < undamped.z, "LEAN second moment scales consistently");
  assert.equal(damped.w, 0.2, "Jacobian foam lane .w must not be corrupted");

  const fragSlice = stripped.slice(stripped.indexOf("fn shadeOceanFragment"));
  assert.ok(
    fragSlice.indexOf("samplePersistentFoamCdlod(") <
      fragSlice.indexOf("assembleOceanWorldNormal("),
  );
  assert.equal(
    (fragSlice.match(/samplePersistentFoamCdlod\(/g) ?? []).length,
    1,
  );
});

test("NSO-3: wind-aligned anisotropic Smith-GGX + sub-pixel LEAN variance AA and Ross-Bruneton grazing Fresnel self-masking", () => {
  const stripped = surfaceClean();
  const base = surfaceGlobals(stripped);
  const rendererTs = readRepoText(
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts",
  );
  assert.match(
    rendererTs,
    /set4\(0,\s*scratchAnchorEnc\.high,\s*wLen\s*>\s*1\.0e-6/,
  );
  assert.match(
    rendererTs,
    /set4\(4,\s*scratchAnchorEnc\.low,\s*wLen\s*>\s*1\.0e-6/,
  );

  const evalAniso = compileAnisoGlint(stripped);
  const east = vec(1, 0, 0);
  const north = vec(0, 1, 0);
  const n = vec(0, 0, 1);
  const aniso = (vw, lt, w, a, sv) =>
    evalAniso(n, vw, lt, east, north, w, a, sv);
  const v = normalize3([0.32, 0.0, 0.94]);
  const l = normalize3([-0.12, 0.0, 0.99]);

  assert.equal(aniso(v, l, vec2(0, 0), 0.08, 0.0), 1.0);
  const upwindScale = aniso(v, l, vec2(1, 0), 0.12, 0.0);
  const crosswindScale = aniso(
    normalize3([0.0, 0.32, 0.94]),
    normalize3([0.0, -0.12, 0.99]),
    vec2(1, 0),
    0.12,
    0.0,
  );
  assert.ok(Math.abs(upwindScale - crosswindScale) > 0.05);

  const vSpec = normalize3([0.4, 0.0, 0.9]);
  const lSpec = normalize3([-0.4, 0.0, 0.9]);
  assert.ok(
    aniso(vSpec, lSpec, vec2(1, 0), 0.06, 0.08) <
      aniso(vSpec, lSpec, vec2(1, 0), 0.06, 0.0),
  );

  const evalGrazing = compileFunction(
    stripped,
    "evaluateGrazingMaskedFresnel",
    base,
  );
  assert.ok(Math.abs(evalGrazing(0.02, 0.4) - 0.02) < 1.0e-7);
  assert.ok(evalGrazing(0.99, 0.5) < evalGrazing(0.99, 0.02));
  assert.ok(evalGrazing(0.99, 1.0) <= 0.78 + 1.0e-6);
});

test("NSO-4: Sigg-Hadwiger 4-tap cubic B-spline SWE sampler achieves C2 smoothness across texel seams with 0 taps outside domain", () => {
  const stripped = surfaceClean();
  const base = surfaceGlobals(stripped);
  const G = 256;
  const grid = new Float32Array(G * G);
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      grid[j * G + i] = Math.max(0.0, 4.0 - Math.abs(i - 128) * 0.5);
    }
  }
  let tapCount = 0;
  const bilinearSample = (uv) => {
    tapCount++;
    const x = Math.min(Math.max(uv.x * G - 0.5, 0), G - 1.000001);
    const y = Math.min(Math.max(uv.y * G - 0.5, 0), G - 1.000001);
    const i0 = Math.floor(x);
    const j0 = Math.floor(y);
    const fx = x - i0;
    const fy = y - j0;
    const v00 = grid[j0 * G + i0];
    const v10 = grid[j0 * G + i0 + 1];
    const v01 = grid[(j0 + 1) * G + i0];
    const v11 = grid[(j0 + 1) * G + i0 + 1];
    const val =
      (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
    return vec4(val, 0.0, 0.0, 0.0);
  };

  const sampleSwe = compileFunction(stripped, "sampleCoastalSweSurface", {
    ...base,
    ocean: { refractionParams: vec4(0.0, 0.0, 0.0, 1000.0) },
    __functions: {
      ...base.__functions,
      textureSampleLevel: (_t, _s, uv) => bilinearSample(uv),
    },
  });

  tapCount = 0;
  assert.equal(sampleSwe(1500.0, 0.0).x, 0.0);
  assert.equal(tapCount, 0);

  const seamX = (128.5 / G - 0.5) * 2000.0;
  tapCount = 0;
  assert.ok(sampleSwe(seamX, 0.0).x > 3.5);
  assert.equal(tapCount, 4);

  const eps = 0.04;
  const dLeft = (sampleSwe(seamX, 0).x - sampleSwe(seamX - eps, 0).x) / eps;
  const dRight = (sampleSwe(seamX + eps, 0).x - sampleSwe(seamX, 0).x) / eps;
  const uSeam = 128.5 / G;
  const uEps = eps / 2000.0;
  const bLeft =
    (bilinearSample(vec2(uSeam, 0.5)).x -
      bilinearSample(vec2(uSeam - uEps, 0.5)).x) /
    eps;
  const bRight =
    (bilinearSample(vec2(uSeam + uEps, 0.5)).x -
      bilinearSample(vec2(uSeam, 0.5)).x) /
    eps;
  assert.ok(Math.abs(bRight - bLeft) > 0.1);
  assert.ok(
    Math.abs(dRight - dLeft) < 1.0e-3,
    `4-tap cubic B-spline must be C2 smooth across the texel ridge, got ${Math.abs(dRight - dLeft)}`,
  );
});

test("NSO-5: cellular percolation foam lace, Deane-Stokes aerated plume emulsion, and WGSL/GLSL Lekner-Dorf wet darkening parity", () => {
  const stripped = surfaceClean();
  const base = surfaceGlobals(stripped);
  const foamLace = compileFunction(stripped, "evaluateFoamLace", base);

  assert.equal(foamLace(vec2(0.37, -0.81), 0.0), 1.0);
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < 16; i++) {
    for (let j = 0; j < 16; j++) {
      const uv = vec2(i / 16 + 0.031, j / 16 + 0.019);
      const a = foamLace(uv, 1.0);
      const b = foamLace(vec2(uv.x + 20160.0, uv.y - 15121.0), 1.0);
      assert.ok(Math.abs(a - b) < 1.0e-7, "unit-tile periodicity broken");
      minV = Math.min(minV, a);
      maxV = Math.max(maxV, a);
    }
  }
  assert.ok(
    maxV - minV > 0.45,
    `cellular percolation foam range=${maxV - minV}`,
  );

  const evaluatePade56Sigmoid = compileFunction(
    stripped,
    "evaluatePade56Sigmoid",
    base,
  );
  const evalPlume = compileFunction(
    stripped,
    "evaluateAeratedPlumeAndWhitecap",
    {
      ...base,
      __functions: { ...base.__functions, evaluatePade56Sigmoid },
    },
  );
  const deepWater = vec(0.02, 0.08, 0.13);
  const shallowTint = vec(0.05, 0.24, 0.34);
  const calm = evalPlume(deepWater, shallowTint, 0.0, 0.0, 0.7, 1.0);
  const plumeOnly = evalPlume(deepWater, shallowTint, 0.0, 0.9, 0.7, 1.0);
  const crestCap = evalPlume(deepWater, shallowTint, 0.9, 0.9, 0.7, 1.0);
  assert.ok(Math.abs(calm.y - deepWater.y) < 1.0e-7);
  assert.ok(plumeOnly.y > deepWater.y && plumeOnly.z > plumeOnly.x * 1.8);
  assert.ok(crestCap.x > plumeOnly.x + 0.25);

  const terrainEnhanced = stripComments(
    preprocess(SHADERS.terrain(), 0, ShaderDefineHi.ENHANCED_OCEAN),
  );
  const wgslLekner = compileFunction(
    terrainEnhanced,
    "evaluateLeknerDorfWetAlbedo",
    base,
  );
  const glslLekner = compileFunction(
    extractGlslFn(SHADERS.globeFs(), "evaluateLeknerDorfWetAlbedo"),
    "evaluateLeknerDorfWetAlbedo",
    base,
  );
  for (const albedo of [
    vec(0.45, 0.38, 0.28),
    vec(0.78, 0.74, 0.66),
    vec(0.18, 0.16, 0.14),
  ]) {
    assert.ok(Math.abs(wgslLekner(albedo, 0.0).x - albedo.x) < 1.0e-7);
    for (const w of [0.25, 0.65, 1.0]) {
      const a = wgslLekner(albedo, w);
      const b = glslLekner(albedo, w);
      assert.ok(Math.abs(a.x - b.x) < 1.0e-7);
      assert.ok(Math.abs(a.y - b.y) < 1.0e-7);
      assert.ok(Math.abs(a.z - b.z) < 1.0e-7);
      assert.ok(a.x < albedo.x && a.y < albedo.y && a.z < albedo.z);
    }
  }
  const midRatio = wgslLekner(vec(0.4, 0.4, 0.4), 1.0).x / 0.4;
  const hiRatio = wgslLekner(vec(0.85, 0.85, 0.85), 1.0).x / 0.85;
  assert.ok(midRatio < hiRatio);
});

test("NSO-6: analytical 3-wavelength chromatic Hessian seabed caustics disperse RGB at focal crests and gate on depth, sun, and clouds", () => {
  const evalCaustics = compileHessianCaustics(surfaceClean());
  const up = vec(0, 0, 1);
  const sun = normalize3([0.2, 0.0, 0.98]);
  const dNx = vec(0.11, 0.0, 0.0);
  const dNy = vec(0.0, 0.11, 0.0);
  const caust = (dx, dy, s, d, c = 1.0) =>
    evalCaustics(dx, dy, up, s, up, d, 0.05, 1.0, c, 40.0);

  const flat = caust(vec(0, 0, 0), vec(0, 0, 0), sun, 1.6);
  assert.ok(flat.x === 1.0 && flat.y === 1.0 && flat.z === 1.0);

  const focused = caust(dNx, dNy, sun, 1.6);
  assert.ok(focused.x > 1.05 && focused.y > focused.x && focused.z > focused.y);
  assert.ok(caust(dNx, dNy, sun, 10.0).y < focused.y);
  assert.equal(caust(dNx, dNy, sun, 24.0).y, 1.0);
  assert.equal(caust(dNx, dNy, vec(0, 0, -0.4), 1.6).y, 1.0);
  assert.ok(caust(dNx, dNy, sun, 1.6, 0.2).y - 1.0 < (focused.y - 1.0) * 0.35);
});

test("NSO-7: [5/6] Pade rational sigmoid and Tonemapper.AGX preserve WGSL/GLSL parity, desaturate intense glints, and leave modes 0..4 untouched", async () => {
  assert.equal(Tonemapper.AGX, "AGX");
  assert.equal(validateTonemapper(Tonemapper.AGX), true);
  const { default: PostProcessStageLibrary } = await bundleTsSource(
    readRepoText("packages/engine/Source/Scene/PostProcessStageLibrary.js"),
    "packages/engine/Source/Scene",
    "PostProcessStageLibrary.js",
    "js",
  );
  const agxStage = PostProcessStageLibrary.createAgxTonemappingStage();
  assert.ok(agxStage && agxStage.fragmentShader.includes("agxTonemap"));

  const strippedSurface = surfaceClean();
  const base = surfaceGlobals(strippedSurface);
  const pade = compileFunction(strippedSurface, "evaluatePade56Sigmoid", base);
  assert.equal(pade(0.0), 0.0);
  assert.equal(pade(1.0), 1.0);
  assert.ok(Math.abs(pade(0.5) - 0.5) < 1.0e-7);
  for (let i = 1; i < 20; i++) {
    const x = i / 20;
    assert.ok(
      Math.abs(pade(x) - (0.5 + 0.5 * Math.tanh(6.0 * (x - 0.5)))) < 2.5e-3,
    );
  }

  const compileAgxPair = (src, chName, fnName) => {
    const ch = compileFunction(src, chName, base);
    return compileFunction(src, fnName, {
      ...base,
      __functions: { ...base.__functions, [chName]: ch },
    });
  };
  const wgslToneSrc = stripComments(SHADERS.tonemap()).replace(
    /,(\s*\))/g,
    "$1",
  );
  const wgslAgx = compileAgxPair(wgslToneSrc, "agxPade56Channel", "agxTonemap");
  const csmSrc = stripComments(SHADERS.csmTonemap()).replace(/,(\s*\))/g, "$1");
  const csmAgx = compileAgxPair(
    csmSrc,
    "csm_agxPade56Channel",
    "csm_agxTonemap",
  );
  const f16Src = stripComments(SHADERS.tonemapF16())
    .replace(/^enable\s+f16\s*;/m, "")
    .replace(/\bvec3<f16>/g, "vec3<f32>")
    .replace(/\bf16\b/g, "f32")
    .replace(/([0-9]+\.[0-9]+(?:e[+-]?[0-9]+)?)h\b/g, "$1")
    .replace(/,(\s*\))/g, "$1");
  const f16Agx = compileAgxPair(f16Src, "agxPade56ChannelF16", "agxTonemap");

  const glslRaw = SHADERS.agxGlsl();
  const glslPadeCh = compileFunction(
    extractGlslFn(glslRaw, "agxPade56Channel").replace(
      "-> vec3<f32>",
      "-> f32",
    ),
    "agxPade56Channel",
    base,
  );
  const glslAgx = compileFunction(
    extractGlslFn(glslRaw, "agxTonemap"),
    "agxTonemap",
    {
      ...base,
      __functions: { ...base.__functions, agxPade56Channel: glslPadeCh },
    },
  );

  for (const sample of [
    vec(0.02, 0.08, 0.13),
    vec(0.18, 0.18, 0.18),
    vec(50, 20, 0.5),
  ]) {
    const [w, c, g, h] = [
      wgslAgx(sample),
      csmAgx(sample),
      glslAgx(sample),
      f16Agx(sample),
    ];
    for (const k of ["x", "y", "z"]) {
      assert.ok(Math.abs(w[k] - c[k]) < 1.0e-6);
      assert.ok(Math.abs(w[k] - g[k]) < 1.0e-5, `WGSL/GLSL AgX drift on ${k}`);
      assert.ok(Math.abs(w[k] - h[k]) < 2.5e-3, `f16 AgX drift on ${k}`);
    }
  }
  const grey = wgslAgx(vec(0.18, 0.18, 0.18));
  assert.ok(grey.x > 0.14 && grey.x < 0.25);
  const glint = wgslAgx(vec(50.0, 20.0, 0.5));
  assert.ok(
    glint.x > 0.9 &&
      glint.y > 0.88 &&
      glint.z > 0.78 &&
      Math.max(glint.x, glint.y, glint.z) -
        Math.min(glint.x, glint.y, glint.z) <
        0.18,
  );
  for (const fn of [
    "aces",
    "filmic",
    "modifiedReinhard",
    "pbrNeutral",
    "agx",
    "reinhard",
  ]) {
    assert.ok(wgslToneSrc.includes(`mapped = ${fn}Tonemap(exposed`));
  }
});

test("Mutants M1..M5: disabling checkerboard parity, Marangoni damping, anisotropic LEAN glint, 4-tap SWE, or chromatic Hessian caustics turns red", async () => {
  const drawSrc = readRepoText(
    "packages/engine/Source/Renderer/WebGPU/WebGPUOceanLifecycle.ts",
  );
  const surfaceRaw = SHADERS.surface();

  const mutantDrawSrc = drawSrc.replace(
    "if (((i + j) & 1) === 0) {",
    "if (true || ((i + j) & 1) === 0) {",
  );
  assert.notEqual(mutantDrawSrc, drawSrc);
  const mutantDrawMod = await bundleTsSource(
    mutantDrawSrc,
    "packages/engine/Source/Renderer/WebGPU",
    "WebGPUOceanLifecycle.ts",
  );
  const biasedGrid = captureOceanGridBuffers(mutantDrawMod.createOceanGrid);
  assert.throws(() => {
    const diff = Math.abs(
      measureCrestInterpolationRms(biasedGrid, Math.PI / 4) -
        measureCrestInterpolationRms(biasedGrid, -Math.PI / 4),
    );
    assert.ok(diff < 1.0e-12);
  }, assert.AssertionError);

  assertInertnessMutantTurnsRed(
    "M2-marangoni-damping",
    surfaceRaw,
    [
      [
        "let slopeSample = applyMarangoniCapillaryDamping(rawSlopeSample, persistentFoam, detailFade);",
        "let slopeSample = rawSlopeSample;",
      ],
    ],
    (src) => {
      const s = surfaceClean(src);
      assert.ok(
        s
          .slice(s.indexOf("fn shadeOceanFragment"))
          .includes("applyMarangoniCapillaryDamping("),
      );
    },
  );

  assertInertnessMutantTurnsRed(
    "M3-anisotropic-lean-glint",
    surfaceRaw,
    [
      [
        "return clamp((dAniso / max(1.0 + lambdaV + lambdaL, 1.0e-6)) / max(dIso * gIso, 1.0e-7), 0.05, 4.0);",
        "return 1.0;",
      ],
    ],
    (src) => {
      const fn = compileAnisoGlint(surfaceClean(src));
      const run = (sv) =>
        fn(
          vec(0, 0, 1),
          normalize3([0.4, 0, 0.9]),
          normalize3([-0.4, 0, 0.9]),
          vec(1, 0, 0),
          vec(0, 1, 0),
          vec2(1, 0),
          0.08,
          sv,
        );
      assert.ok(run(0.08) < run(0.0));
    },
  );

  assertInertnessMutantTurnsRed(
    "M4-swe-cubic-bspline",
    surfaceRaw,
    [
      [
        "return (row0 * g0.y + row1 * g1.y) * win;",
        "return textureSampleLevel(CoastalSweSurface, DisplacementSampler, uvSwe, 0.0) * win;",
      ],
    ],
    (src) => {
      const s = surfaceClean(src);
      const G = 256;
      const fn = compileFunction(s, "sampleCoastalSweSurface", {
        ...surfaceGlobals(s),
        ocean: { refractionParams: vec4(0, 0, 0, 1000) },
        __functions: {
          ...surfaceGlobals(s).__functions,
          textureSampleLevel: (_t, _sp, uv) => {
            const x = uv.x * G - 0.5;
            const i0 = Math.floor(x);
            const fx = x - i0;
            const v0 = Math.max(0, 4.0 - Math.abs(i0 - 128) * 0.5);
            const v1 = Math.max(0, 4.0 - Math.abs(i0 + 1 - 128) * 0.5);
            return vec4(v0 * (1 - fx) + v1 * fx, 0, 0, 0);
          },
        },
      });
      const seamX = (128.5 / G - 0.5) * 2000.0;
      const eps = 0.04;
      const dL = (fn(seamX, 0).x - fn(seamX - eps, 0).x) / eps;
      const dR = (fn(seamX + eps, 0).x - fn(seamX, 0).x) / eps;
      assert.ok(Math.abs(dR - dL) < 1.0e-3);
    },
  );

  assertInertnessMutantTurnsRed(
    "M5-chromatic-hessian-caustics",
    surfaceRaw,
    [
      [
        "return max(vec3<f32>(1.0, 1.0, 1.0) + focusBoost * evaluateBeerLambertTransmittance(bathyJerlov, bathyDepth) * gate, vec3<f32>(0.25, 0.25, 0.25));",
        "return vec3<f32>(1.0, 1.0, 1.0);",
      ],
    ],
    (src) => {
      const fn = compileHessianCaustics(surfaceClean(src));
      const c = fn(
        vec(0.11, 0, 0),
        vec(0, 0.11, 0),
        vec(0, 0, 1),
        normalize3([0.2, 0, 0.98]),
        vec(0, 0, 1),
        1.6,
        0.05,
        1,
        1,
        40,
      );
      assert.ok(c.z > c.y && c.y > c.x && c.x > 1.05);
    },
  );
});

function normalize3([x, y, z]) {
  const m = Math.hypot(x, y, z);
  return vec(x / m, y / m, z / m);
}
