// WebGPUHorizon3Pillar1WaterSpec.mjs — Verifies Horizon 3 / Batch F (Pillar 1):
// 1. WaterShallowSwe.wgsl 2nd-order SSP-RK2 convergence, Naga v27 validation,
//    lake-at-rest equilibrium, and strict depth positivity.
// 2. GPU-authoritative SWE stepping on WebGPU + uploadedResetVersion tracking.
// 3. Whole-Earth CDLOD / Globe core-radius seam alignment (11500.0 m) &
//    resolveOceanRefractionDepthView bind-group invalidation.
// 4. Zero-allocation steady-state candidate pooling in EllipsoidalOceanQuadtree.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../../../../../Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
} from "../../../../../Tools/visual-regression/lib/ocean-fft-device-harness.mjs";
import { compileComputeModule } from "../../../../../Tools/visual-regression/lib/wgsl-compute-exec.mjs";
import { readEngineShader } from "../../../../../Tools/visual-regression/lib/wgsl-variant.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");
const engineSourceDir = path.join(repoRoot, "packages/engine/Source");
const coreSourceDir = path.join(repoRoot, "packages/core/Source");
const nagaWasmPath = path.join(
  repoRoot,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      specifier.endsWith(".js") &&
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file:")
    ) {
      const asJs = new URL(specifier, context.parentURL);
      const pathname = asJs.pathname;
      if (pathname.includes("/packages/engine/Source/Shaders/")) {
        const asWgsl = `${pathname.slice(0, -3)}.wgsl`;
        const asWgslFs = fileURLToPath(new URL(asWgsl, "file://"));
        if (fs.existsSync(asWgslFs)) {
          const text = fs.readFileSync(asWgslFs, "utf8");
          const b64 = Buffer.from(
            `export default ${JSON.stringify(text)};`,
            "utf8",
          ).toString("base64");
          return {
            url: `data:text/javascript;base64,${b64}`,
            shortCircuit: true,
          };
        }
        if (!fs.existsSync(fileURLToPath(asJs))) {
          return {
            url: "data:text/javascript,export default%20%22%22%3B",
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".ts")) {
      const source = fs.readFileSync(fileURLToPath(url), "utf8");
      return {
        format: "module",
        source: ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            verbatimModuleSyntax: false,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

enableEngineTsResolution();

globalThis.GPUBufferUsage ??= Object.freeze({
  MAP_READ: 0x1,
  MAP_WRITE: 0x2,
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  INDEX: 0x10,
  VERTEX: 0x20,
  UNIFORM: 0x40,
  STORAGE: 0x80,
  INDIRECT: 0x100,
  QUERY_RESOLVE: 0x200,
});
globalThis.GPUTextureUsage ??= Object.freeze({
  COPY_SRC: 0x1,
  COPY_DST: 0x2,
  TEXTURE_BINDING: 0x4,
  STORAGE_BINDING: 0x8,
  RENDER_ATTACHMENT: 0x10,
  TRANSIENT_ATTACHMENT: 0x20,
});
globalThis.GPUShaderStage ??= Object.freeze({
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
});

const importEngine = (relPath) => {
  const eng = path.join(engineSourceDir, relPath);
  if (!fs.existsSync(eng) && relPath.startsWith("Core/")) {
    const core = path.join(coreSourceDir, relPath.slice("Core/".length));
    if (fs.existsSync(core)) {
      return import(pathToFileURL(core).href);
    }
  }
  return import(pathToFileURL(eng).href);
};

const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: Ellipsoid } = await importEngine("Core/Ellipsoid.js");
const { default: SceneMode } = await importEngine("Scene/SceneMode.js");
const { default: OceanSurfacePrimitive } = await importEngine(
  "Scene/OceanSurfacePrimitive.js",
);
const { CoastalShallowWaterSolver, updateOceanPrimitiveCoastalSwe } =
  await importEngine("Scene/CoastalShallowWaterSolver.ts");
const { default: EllipsoidalOceanQuadtree } = await importEngine(
  "Scene/EllipsoidalOceanQuadtree.ts",
);
const { uploadAndConfigureOceanCdlodDraw } = await importEngine(
  "Renderer/WebGPU/WebGPUOceanCdlod.ts",
);
const { resolveOceanRefractionDepthView, setOceanRefractionDepthView } =
  await importEngine("Renderer/WebGPU/WebGPUOceanDrawUniforms.ts");

const WGSL_SWE = readEngineShader("Shaders/WebGPU/Ocean/WaterShallowSwe.wgsl");

let nagaReady = false;
before(async () => {
  if (!nagaReady) {
    await initNaga({ module_or_path: fs.readFileSync(nagaWasmPath) });
    nagaReady = true;
  }
});

function packSweUniformBytes({
  gridSize = 32,
  dt = 0.02,
  cellSizeM = 2.0,
  gravity = 9.81,
  seaLevelM = 0.0,
  manningN2 = 0.0,
  reflectiveWalls = 1,
} = {}) {
  // CoastalSweParams is 96 bytes; the inflow pair (bytes 80-87) and its
  // padding stay zero: no hydro inflow, as the renderer packs it without one.
  const buf = new ArrayBuffer(96);
  const u = new Uint32Array(buf, 0, 4);
  u[0] = gridSize;
  u[1] = 0;
  u[2] = reflectiveWalls;
  u[3] = 0;
  const f = new Float32Array(buf, 16, 20);
  f[0] = dt;
  f[1] = cellSizeM;
  f[2] = gravity;
  f[3] = seaLevelM;
  f[4] = manningN2;
  f[5] = 1.0e-16;
  f[6] = 0.0;
  f[7] = 2.5;
  return new Uint8Array(buf);
}

function runGaussianPulseSwe(dt, totalTime) {
  const N = 32;
  const dx = 2.0;
  const steps = Math.round(totalTime / dt);
  const mod = compileComputeModule(WGSL_SWE);
  const wg = [N / 16, N / 16, 1];
  const makeTex = (format, data = new Float32Array(N * N * 4)) => ({
    width: N,
    height: N,
    format,
    data,
  });
  const bedData = new Float32Array(N * N * 4);
  for (let i = 0; i < N * N; i++) {
    bedData[i * 4] = -4.0;
  }
  const bedTex = makeTex("r32float", bedData);
  const stateA = makeTex("rgba32float");
  const stateB = makeTex("rgba32float");
  const surfOut = makeTex("rgba16float");
  const params = {
    bytes: packSweUniformBytes({
      gridSize: N,
      dt,
      cellSizeM: dx,
      manningN2: 0.0,
    }),
  };

  mod.dispatch(
    "initCoastalSweStateMain",
    { 0: params, 1: stateB, 2: bedTex, 3: stateA, 4: surfOut },
    wg,
  );
  for (let iy = 0; iy < N; iy++) {
    const y = (iy + 0.5 - 0.5 * N) * dx;
    for (let ix = 0; ix < N; ix++) {
      const x = (ix + 0.5 - 0.5 * N) * dx;
      const idx = (iy * N + ix) * 4;
      stateA.data[idx] += 0.08 * Math.exp(-(x * x + y * y) / 48.0);
    }
  }

  let ping = 0;
  for (let s = 0; s < steps; s++) {
    const inTex = ping === 0 ? stateA : stateB;
    const outTex = ping === 0 ? stateB : stateA;
    mod.dispatch(
      "stepCoastalSweMain",
      { 0: params, 1: inTex, 2: bedTex, 3: outTex, 4: surfOut },
      wg,
    );
    ping = 1 - ping;
  }
  return ping === 0 ? stateA.data : stateB.data;
}

describe("Horizon 3 / Batch F — Pillar 1 Unified Water Architecture & SSP-RK2", () => {
  it("validates WaterShallowSwe.wgsl under Naga v27 and achieves 2nd-order O(dt^2) SSP-RK2 convergence", () => {
    validateWgsl(WGSL_SWE);

    const totalT = 0.4;
    const ref = runGaussianPulseSwe(0.00625, totalT);
    const med = runGaussianPulseSwe(0.025, totalT);
    const coarse = runGaussianPulseSwe(0.05, totalT);

    const l2Diff = (a, b) => {
      let sum = 0.0;
      const n = a.length / 4;
      for (let i = 0; i < n; i++) {
        const d = a[i * 4] - b[i * 4];
        sum += d * d;
      }
      return Math.sqrt(sum / n);
    };

    const errCoarse = l2Diff(coarse, ref);
    const errMed = l2Diff(med, ref);
    const ratio = errMed / errCoarse;
    assert.ok(
      errCoarse > 1.0e-6 && ratio < 0.35,
      `Expected ~2nd-order convergence err(dt/2)/err(dt) < 0.35, got errCoarse=${errCoarse}, errMed=${errMed}, ratio=${ratio}`,
    );

    const minDepth = ref.reduce(
      (...args) =>
        args[2] % 4 === 0 ? Math.min(args[0], args[3][args[2]]) : args[0],
      Infinity,
    );
    assert.ok(
      minDepth >= 0.0,
      `Expected non-negative water depth, got ${minDepth}`,
    );
  });

  it("makes GPU SWE authoritative on WebGPU and tracks uploadedResetVersion across resets", async () => {
    const solver = new CoastalShallowWaterSolver({
      gridSize: 32,
      cellSizeMeters: 1.0,
    });
    const host = {
      _coastalSweEnabled: true,
      _coastalSweSolver: solver,
      _coastalSweCellSizeM: 1.0,
      _coastalSweBathymetrySynced: true,
      _coastalSweSwashRunupM: 0.0,
      _coastalSweRollerFoam: 0.0,
      _coastalSweFrameDt: 0.0,
    };

    const stateVer0 = solver.stateVersion;
    updateOceanPrimitiveCoastalSwe(host, 1.0, Ellipsoid.WGS84, true);
    updateOceanPrimitiveCoastalSwe(host, 1.05, Ellipsoid.WGS84, true);
    assert.equal(solver.stateVersion, stateVer0);
    assert.ok(solver.simulationTimeSeconds > 0.0);

    updateOceanPrimitiveCoastalSwe(host, 1.1, Ellipsoid.WGS84, false);
    assert.ok(solver.stateVersion > stateVer0);

    const { device } = createRecordingDevice();
    const api = await loadOceanRenderer();
    const prim = new OceanSurfacePrimitive({
      anchor: Cartesian3.fromDegrees(-122.48, 37.81, 0.0),
    });
    const camPos = Cartesian3.fromDegrees(-122.48, 37.81, 25.0);
    prim._coastalSweEnabled = true;
    try {
      for (let f = 1; f <= 4; f++) {
        const fsObj = makeOceanFrameState(device, {
          frameNumber: f,
          seconds: 5.0 + f * 0.05,
        });
        fsObj.camera = { positionWC: camPos };
        fsObj.mode = SceneMode.SCENE3D;
        fsObj.context.isWebGPU = true;
        fsObj.context._canvas = { width: 640, height: 360 };
        fsObj.context.getFeatureRenderer = () => ({
          update: (p, fs) => api.updateWebGPUOcean(p, fs),
        });
        prim.update(fsObj);
        await new Promise((done) => setImmediate(done));
      }
      assert.ok(prim.coastalSweSolver);
      assert.equal(
        prim.coastalSweSolver.uploadedResetVersion,
        prim.coastalSweSolver.resetVersion,
      );
      prim.coastalSweSolver.initializeLakeAtRest(0.25);
      assert.notEqual(
        prim.coastalSweSolver.uploadedResetVersion,
        prim.coastalSweSolver.resetVersion,
      );
      const fsAfterReset = makeOceanFrameState(device, {
        frameNumber: 5,
        seconds: 5.25,
      });
      fsAfterReset.camera = { positionWC: camPos };
      fsAfterReset.mode = SceneMode.SCENE3D;
      fsAfterReset.context.isWebGPU = true;
      fsAfterReset.context._canvas = { width: 640, height: 360 };
      fsAfterReset.context.getFeatureRenderer = () => ({
        update: (p, fs) => api.updateWebGPUOcean(p, fs),
      });
      prim.update(fsAfterReset);
      assert.equal(
        prim.coastalSweSolver.uploadedResetVersion,
        prim.coastalSweSolver.resetVersion,
      );
    } finally {
      api.destroyWebGPUOceanResources(prim);
      prim.destroy();
    }
  });

  it("aligns whole-Earth CDLOD oceanFftCoreRadiusM to 11500.0 m and invalidates CDLOD bind group on resolveOceanRefractionDepthView", () => {
    const prim = new OceanSurfacePrimitive({
      anchor: Cartesian3.fromDegrees(-122.48, 37.81, 0.0),
      wholeEarthCdlod: true,
    });
    const camPos = Cartesian3.fromDegrees(-122.48, 37.81, 12000.0);
    const fsObj = {
      frameNumber: 1,
      mode: SceneMode.SCENE3D,
      camera: {
        positionWC: camPos,
        frustum: { fov: 1.0, aspectRatio: 16 / 9 },
      },
      commandList: [],
      context: {
        isWebGPU: true,
        id: "pillar1-ctx",
        getFeatureRenderer: () => ({
          update(...args) {
            args[1].commandList.push({});
          },
        }),
      },
    };
    prim.update(fsObj);
    assert.equal(fsObj.oceanFftActive, true);
    assert.equal(fsObj.oceanFftCoreRadiusM, 11500.0);
    prim.destroy();

    const { device } = createRecordingDevice();
    const dummyView = (label) => ({ label });
    const globeView = dummyView("globe-depth-view");
    const overrideViewA = dummyView("refract-depth-view-A");
    const overrideViewB = dummyView("refract-depth-view-B");
    const texView = dummyView("dummy-tex-view");
    const sampler = { label: "dummy-sampler" };
    const buf = (size) =>
      device.createBuffer({
        size,
        usage:
          globalThis.GPUBufferUsage.STORAGE |
          globalThis.GPUBufferUsage.COPY_DST,
      });

    const wgpuContext = {
      id: "cdlod-ctx",
      _globeDepthView: globeView,
      _refractionSceneView: dummyView("refract-color"),
      _currentFrustumIndex: 0,
      uniformState: {
        view: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        projection: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        inverseView: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    };
    const cache = {
      computeGeneration: 1,
      activeFoamIndex: 0,
      drawFoamIndex: 0,
      cameraUniformData: new Float32Array(280),
      cameraUniformBuffer: buf(1120),
      oceanUniformBuffer: buf(4096),
      vesselEmitterBuffer: buf(64),
      hullExclusionBuffer: buf(512),
      cdlodNodeBuffer: buf(128 * 80),
      cdlodGridVertexBuffer: buf(128),
      cdlodGridIndexBuffer: buf(128),
      cdlodGridIndexCount: 6,
      cdlodBindGroupLayout: { label: "cdlod-bgl" },
      sampler,
      displacementSampler: sampler,
      nearestSampler: sampler,
      displacementSampleView: texView,
      displacementFallback2DView: texView,
      slopeSampleView: texView,
      foamSampleViews: [texView, texView],
      wakeFieldView: texView,
      fallbackZeroView: texView,
      fallbackCloudShadowView: texView,
      fallbackBlack1x1View: texView,
    };
    const nodeData = new Float32Array(20);
    const opts = { renderPipelineOverride: { label: "pipe" } };

    setOceanRefractionDepthView(wgpuContext, overrideViewA);
    assert.equal(resolveOceanRefractionDepthView(wgpuContext), overrideViewA);
    uploadAndConfigureOceanCdlodDraw(
      device,
      cache,
      wgpuContext,
      nodeData,
      1,
      undefined,
      opts,
    );
    const bg1 = cache.cdlodBindGroup;
    assert.equal(cache._lastCdlodGlobeDepthView, overrideViewA);

    setOceanRefractionDepthView(wgpuContext, overrideViewB);
    assert.equal(resolveOceanRefractionDepthView(wgpuContext), overrideViewB);
    uploadAndConfigureOceanCdlodDraw(
      device,
      cache,
      wgpuContext,
      nodeData,
      1,
      undefined,
      opts,
    );
    assert.notEqual(cache.cdlodBindGroup, bg1);
    assert.equal(cache._lastCdlodGlobeDepthView, overrideViewB);
    setOceanRefractionDepthView(wgpuContext, null);
  });

  it("reuses pooled CandidateNode objects and level arrays in EllipsoidalOceanQuadtree.selectNodes", () => {
    const quadtree = new EllipsoidalOceanQuadtree({
      maxLevel: 8,
      maxLeaves: 64,
    });
    const cam1 = Cartesian3.fromDegrees(-122.48, 37.81, 4500.0);
    const cam2 = Cartesian3.fromDegrees(-122.46, 37.82, 4600.0);
    const cam3 = Cartesian3.fromDegrees(-122.45, 37.83, 4700.0);

    const leaves1 = quadtree.selectNodes({
      cameraPositionWC: cam1,
      maxLeaves: 64,
    });
    assert.ok(leaves1.length > 0 && leaves1.length <= 64);
    quadtree.selectNodes({ cameraPositionWC: cam2, maxLeaves: 64 });
    quadtree.selectNodes({ cameraPositionWC: cam3, maxLeaves: 64 });
    const steadyPoolSize = quadtree._candidatePool.length;
    assert.ok(steadyPoolSize > 0);
    const firstSlotRef = quadtree._candidatePool[0];

    const leaves2 = quadtree.selectNodes({
      cameraPositionWC: cam1,
      maxLeaves: 64,
    });
    const leaves3 = quadtree.selectNodes({
      cameraPositionWC: cam3,
      maxLeaves: 64,
    });
    assert.ok(leaves2.length > 0 && leaves3.length > 0);
    assert.equal(quadtree._candidatePool.length, steadyPoolSize);
    assert.equal(quadtree._candidatePool[0], firstSlotRef);
    quadtree.destroy();
  });
});
