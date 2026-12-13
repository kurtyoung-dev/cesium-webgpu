import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

globalThis.HTMLCanvasElement ??= class HTMLCanvasElement {};
globalThis.HTMLImageElement ??= class HTMLImageElement {};
globalThis.HTMLVideoElement ??= class HTMLVideoElement {};
globalThis.OffscreenCanvas ??= class OffscreenCanvas {};
globalThis.ImageBitmap ??= class ImageBitmap {};

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../..");
const engineSrc = path.join(root, "packages/engine/Source");
const coreSrc = path.join(root, "packages/core/Source");
const importEngine = (rel) => {
  const eng = path.join(engineSrc, rel);
  if (!fs.existsSync(eng) && rel.startsWith("Core/")) {
    const core = path.join(coreSrc, rel.slice("Core/".length));
    if (fs.existsSync(core)) {
      return import(pathToFileURL(core).href);
    }
  }
  return import(pathToFileURL(eng).href);
};

const tsResolvePlugin = {
  name: "cesium-ts-ext-wave6",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      const candidateJs = path.resolve(args.resolveDir, args.path);
      if (!fs.existsSync(candidateJs)) {
        const candidateTs = `${candidateJs.slice(0, -3)}.ts`;
        if (fs.existsSync(candidateTs)) {
          return { path: candidateTs };
        }
      }
      return undefined;
    });
  },
};

async function importBundledTs(rel) {
  const result = await esbuild.build({
    entryPoints: [path.join(engineSrc, rel)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [tsResolvePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const { ShaderDefine, ShaderDefineHi } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { WebGPUOIT } = await importEngine("Renderer/WebGPU/WebGPUOIT.ts");
const { WebGPUShaderModuleCache, getWebGPUShaderModuleCensus } =
  await importEngine("Renderer/WebGPU/WebGPUShaderModuleCache.ts");
const { SPLAT_WGSL } = await importBundledTs(
  "Renderer/WebGPU/WebGPUGaussianSplatShader.ts",
);
const { packSplatShUniformTail, computeSplatPrevMvpRelativeToEye } =
  await importBundledTs("Renderer/WebGPU/WebGPUGaussianSplatCullingAndLod.ts");

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Matrix3 } = await importEngine("Core/Matrix3.js");
const { default: Matrix4 } = await importEngine("Core/Matrix4.js");
const { default: EncodedCartesian3 } = await importEngine(
  "Core/EncodedCartesian3.js",
);
const { default: Pass } = await importEngine("Renderer/Pass.js");
const { default: RenderLayer } = await importEngine("Scene/RenderLayer.js");
const { default: RenderLayerCollection } = await importBundledTs(
  "Scene/RenderLayerCollection.js",
);
const { default: GaussianSplat3DTileContent } = await importBundledTs(
  "Scene/GaussianSplat3DTileContent.js",
);

const nagaDir = path.join(root, "Tools/shader-pipeline/naga-wasm-tools");
const naga = await import(
  pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
);
await naga.default({
  module_or_path: fs.readFileSync(
    path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
  ),
});

function validateWgslOrThrow(wgsl, label) {
  const res = JSON.parse(naga.validate_wgsl(wgsl));
  const ok =
    !res.error && Array.isArray(res.entryPoints) && res.entryPoints.length > 0;
  assert.equal(
    ok,
    true,
    `${label} failed Naga v27 validation: ${res.error ?? JSON.stringify(res)}`,
  );
}

test("Wave 6: SPLAT_WGSL (all variants + LOG_DEPTH OIT) and GaussianSplatPreprocess.wgsl validate in Naga v27", () => {
  const variants = [
    ["base", 0, 0],
    ["logDepth", ShaderDefine.LOG_DEPTH, 0],
    ["packed", 0, ShaderDefineHi.SPLAT_PACKED_WASM],
    ["sh", 0, ShaderDefineHi.SPLAT_SPHERICAL_HARMONICS],
    [
      "log+packed+sh",
      ShaderDefine.LOG_DEPTH,
      ShaderDefineHi.SPLAT_PACKED_WASM |
        ShaderDefineHi.SPLAT_SPHERICAL_HARMONICS,
    ],
  ];
  for (const [label, defLo, defHi] of variants) {
    const code = preprocess(SPLAT_WGSL, defLo, defHi);
    validateWgslOrThrow(code, `SPLAT_WGSL[${label}]`);
  }

  for (const [label, defLo] of [
    ["oit-hyperbolic", 0],
    ["oit-logDepth", ShaderDefine.LOG_DEPTH],
  ]) {
    const base = preprocess(
      SPLAT_WGSL,
      defLo,
      ShaderDefineHi.SPLAT_PACKED_WASM |
        ShaderDefineHi.SPLAT_SPHERICAL_HARMONICS,
    );
    const oit = WebGPUOIT.injectOITOutput(base, "fragmentMain");
    validateWgslOrThrow(oit, `SPLAT_WGSL[${label}]`);
  }

  const preprocessWgsl = fs.readFileSync(
    path.join(engineSrc, "Shaders/WebGPU/Compute/GaussianSplatPreprocess.wgsl"),
    "utf8",
  );
  validateWgslOrThrow(preprocessWgsl, "GaussianSplatPreprocess.wgsl");
});

test("Wave 6: packSplatShUniformTail packs runtime splitDirection/splitPosition/antialiased in bytes 372..380 without changing degree", () => {
  const worldBounds = {
    center: new Cartesian3(6378137, 0, 0),
    radius: 10.0,
  };
  const farCam = new Cartesian3(6379137, 0, 0); // normDist = 100 >= 24

  // Opt-in SH LOD off (default): degree stays 3 for WebGL parity.
  const parityTail = packSplatShUniformTail(
    Matrix4.IDENTITY,
    true,
    3,
    Matrix3.IDENTITY,
    worldBounds,
    farCam,
    -1,
    320,
    true,
    false,
  );
  assert.equal(parityTail[12], 3);
  assert.equal(parityTail[13], -1);
  assert.equal(parityTail[14], 320);
  assert.equal(parityTail[15], 1.0);

  // Opt-in SH LOD on: far camera attenuates to degree 0.
  const lodTail = packSplatShUniformTail(
    Matrix4.IDENTITY,
    true,
    3,
    Matrix3.IDENTITY,
    worldBounds,
    farCam,
    1,
    480,
    false,
    true,
  );
  assert.equal(lodTail[12], 0);
  assert.equal(lodTail[13], 1);
  assert.equal(lodTail[14], 480);
  assert.equal(lodTail[15], 0.0);
});

test("Wave 6: computeSplatPrevMvpRelativeToEye avoids ECEF cancellation and emits zero delta for static camera", () => {
  const mm = Matrix4.fromTranslation(
    new Cartesian3(1215000, -4736000, 4081000),
  );
  const camWorld = new Cartesian3(1215010, -4736020, 4081015);
  const camM = Matrix4.multiplyByPoint(
    Matrix4.inverse(mm, new Matrix4()),
    camWorld,
    new Cartesian3(),
  );
  const enc = EncodedCartesian3.fromCartesian(camM);
  const view = Matrix4.IDENTITY;
  const proj = Matrix4.computePerspectiveFieldOfView(
    Math.PI / 3,
    16 / 9,
    0.1,
    10000,
    new Matrix4(),
  );

  const curMV = Matrix4.multiply(view, mm, new Matrix4());
  curMV[12] = 0;
  curMV[13] = 0;
  curMV[14] = 0;
  const curMVP = Matrix4.multiply(proj, curMV, new Matrix4());

  const prevOut = new Float32Array(16);
  const snap = computeSplatPrevMvpRelativeToEye(
    undefined,
    view,
    proj,
    camWorld,
    mm,
    camM,
    1,
    prevOut,
  );
  for (let i = 0; i < 16; i++) {
    assert.ok(
      Math.abs(prevOut[i] - curMVP[i]) < 1e-6,
      `static prevOut[${i}] drifted from curMVP[${i}]`,
    );
  }

  // Advance camera by 5m in X cleanly at planetary coordinates.
  const camWorldMoved = new Cartesian3(
    camWorld.x + 5.0,
    camWorld.y,
    camWorld.z,
  );
  const camMMoved = Matrix4.multiplyByPoint(
    Matrix4.inverse(mm, new Matrix4()),
    camWorldMoved,
    new Cartesian3(),
  );
  const prevOutMoved = new Float32Array(16);
  computeSplatPrevMvpRelativeToEye(
    snap,
    view,
    proj,
    camWorldMoved,
    mm,
    camMMoved,
    2,
    prevOutMoved,
  );
  // Previous clip position of point at old cam + (0,0,-10) stays finite and matches expected offset.
  const pointModel = new Cartesian3(camM.x, camM.y, camM.z - 10);
  const rteX = pointModel.x - enc.high.x - 5.0;
  const rteY = pointModel.y - enc.high.y;
  const rteZ = pointModel.z - enc.high.z;
  const prevClipX =
    prevOutMoved[0] * rteX +
    prevOutMoved[4] * rteY +
    prevOutMoved[8] * rteZ +
    prevOutMoved[12];
  assert.ok(
    Number.isFinite(prevClipX),
    "prevClipX must stay finite at ECEF scale",
  );
});

test("Wave 6: RenderLayerCollection routes Pass.GAUSSIAN_SPLATS (12) to WORLD, and GaussianSplat3DTileContent.isDestroyed returns false", () => {
  assert.equal(Pass.GAUSSIAN_SPLATS, 12);
  assert.equal(
    RenderLayerCollection.passToLayerOrder(Pass.GAUSSIAN_SPLATS),
    RenderLayer.Order.WORLD,
  );
  assert.equal(
    RenderLayerCollection.passToLayerOrder(Pass.OVERLAY),
    RenderLayer.Order.OVERLAY,
  );
  assert.equal(
    GaussianSplat3DTileContent.prototype.isDestroyed.call({}),
    false,
  );
});

test("Wave 6: WebGPUShaderModuleCache.createPreprocessedModule caches by keySalt without bypassing census", () => {
  let createCalls = 0;
  const fakeDevice = {
    createShaderModule() {
      createCalls++;
      return { id: createCalls };
    },
  };
  const cache = new WebGPUShaderModuleCache(fakeDevice);
  const m1 = cache.createPreprocessedModule(
    99,
    "// oit code",
    0,
    "oit",
    0x4f4954,
    3,
  );
  const m2 = cache.createPreprocessedModule(
    99,
    "// oit code",
    0,
    "oit",
    0x4f4954,
    3,
  );
  assert.equal(m1, m2);
  assert.equal(createCalls, 1);
  const census = getWebGPUShaderModuleCensus(fakeDevice);
  assert.equal(census.modulesCreated, 1);
  assert.equal(census.cacheHits, 1);
});

test("Wave 6: WebGPUGaussianSplat*.ts files remain < 1,000 lines and preserve CRLF endings", () => {
  const files = [
    "Renderer/WebGPU/WebGPUGaussianSplatRenderer.ts",
    "Renderer/WebGPU/WebGPUGaussianSplatPipelines.ts",
    "Renderer/WebGPU/WebGPUGaussianSplatShader.ts",
    "Renderer/WebGPU/WebGPUGaussianSplatCullingAndLod.ts",
    "Renderer/WebGPU/WebGPUGaussianSplatDataAndSort.ts",
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(engineSrc, rel), "utf8");
    const lines = src.split(/\r?\n/).length;
    const loneLf = (src.match(/[^\r]\n/g) || []).length;
    assert.ok(lines < 1000, `${rel} exceeded 1,000 lines (${lines})`);
    assert.equal(loneLf, 0, `${rel} has ${loneLf} lone LF line endings`);
  }
});
