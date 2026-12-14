// coastal-shallow-water-swe.spec.mjs — pure-Node behavioral, analytical, WGSL compute, recording-device, and adversarial mutant certification for the opt-in GPU compute 2D Shallow-Water Equations (SWE) coastal & harbor solver (ACC-C6).
// @purpose Executes CoastalShallowWaterSolver and the real shipped WaterShallowSwe.wgsl (via wgsl-compute-exec) across 500-step closed-basin conservation, lake-at-rest equilibrium, Ritter (1892) dam-break and Thacker (1981) parabolic-basin shoreline convergence, harbor breakwater diffraction, recording-device MQ-14 0-cost default-off vs opt-in OceanSurface.wgsl + ModelPBRComplete.wgsl WATER_SCENE_VOLUME coupling, Naga validation, and 6 adversarial inertness mutants (M1..M6).
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
} from "./lib/ocean-fft-device-harness.mjs";
import { compileComputeModule } from "./lib/wgsl-compute-exec.mjs";
import { analyze as analyzeDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import {
  compileFunction,
  readConstants,
  stripComments,
  vec,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  readEngineShader,
  ShaderDefine,
  ShaderDefineHi,
} from "./lib/wgsl-variant.mjs";

enableEngineTsResolution();

const ENG = "../../packages/engine/Source";
const Cartesian3 = (await import(`../../packages/core/Source/Cartesian3.js`))
  .default;
const Cartographic = (
  await import(`../../packages/core/Source/Cartographic.js`)
).default;
const Ellipsoid = (await import(`../../packages/core/Source/Ellipsoid.js`))
  .default;
const SceneMode = (await import(`${ENG}/Scene/SceneMode.js`)).default;
const OceanSurfacePrimitive = (
  await import(`${ENG}/Scene/OceanSurfacePrimitive.js`)
).default;
const GlobeWaterOcean = (await import(`${ENG}/Scene/GlobeWaterOcean.js`))
  .default;
const {
  CoastalShallowWaterSolver,
  DEFAULT_COASTAL_SWE_CELL_SIZE_M,
  DEFAULT_COASTAL_SWE_GRID_SIZE,
} = await import(`${ENG}/Scene/CoastalShallowWaterSolver.ts`);
const {
  GLOBE_WATER_STYLE2_OFFSET,
  SCENE_WATER_OPTICS_OFFSET,
  SCENE_WATER_SURFACE_OFFSET,
  packSceneWaterAndVesselWakeUniforms,
} = await import(`${ENG}/Renderer/WebGPU/WebGPUSceneWaterVolume.js`);
const { substituteClusteredLightingGroup } = await import(
  `${ENG}/Renderer/WebGPU/WebGPUClusteredLightingBGL.ts`
);
const {
  ShaderDefine: EngineShaderDefine,
  ShaderDefineExt: EngineShaderDefineExt,
  ShaderDefineHi: EngineShaderDefineHi,
  ShaderSourceId,
} = await import(`${ENG}/Renderer/WebGPU/WebGPUShaderDefines.ts`);

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);
const WGSL_SWE = readEngineShader("Shaders/WebGPU/Ocean/WaterShallowSwe.wgsl");
const WGSL_SURFACE = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
const WGSL_CLUSTERED = substituteClusteredLightingGroup(
  readEngineShader("Shaders/WebGPU/chunks/structs/ClusteredLighting.wgsl"),
  3,
);
const WGSL_MODEL = readEngineShader(
  "Shaders/WebGPU/Model/ModelPBRComplete.wgsl",
);

let nagaReady = false;
before(async () => {
  if (!nagaReady) {
    await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
    nagaReady = true;
  }
});

function replaceOnce(source, from, to, label) {
  const normalized = source.replace(/\r\n/g, "\n");
  const parts = normalized.split(from);
  assert.equal(parts.length, 2, `mutation anchor (${label}): ${from}`);
  return parts.join(to);
}

function makeRendererMutation(fileSuffix, from, to, label) {
  let applied = 0;
  const transform = (absPathPosix, text) => {
    if (!absPathPosix.endsWith(fileSuffix)) {
      return text;
    }
    applied += 1;
    return replaceOnce(text, from, to, label);
  };
  transform.applied = () => applied;
  return transform;
}

function packWgslSweParams(c = {}) {
  const buf = new ArrayBuffer(96);
  const u = new Uint32Array(buf, 0, 4);
  u[0] = c.gridSize ?? 32;
  u[1] = c.spongeWidth ?? 16;
  u[2] = c.reflectiveWalls ?? 1;
  u[3] = c.hasSwell ?? 0;
  const f = new Float32Array(buf, 16, 20);
  f[0] = c.dt ?? 0.025;
  f[1] = c.cellSizeM ?? 1.0;
  f[2] = c.gravity ?? 9.81;
  f[3] = c.seaLevelM ?? 0.0;
  f[4] = c.manningN2 ?? 4.84e-4;
  f[5] = c.epsH4 ?? 1e-16;
  f[6] = c.spongeStrength ?? 0.0;
  f[7] = c.foamDecayTau ?? 2.5;
  f[8] = c.simTime ?? 0.0;
  f[9] = c.originXM ?? 0.0;
  f[10] = c.originYM ?? 0.0;
  f[11] = c.swellAmpM ?? 0.0;
  f[12] = c.swellK ?? 0.0;
  f[13] = c.swellDirX ?? 1.0;
  f[14] = c.swellDirY ?? 0.0;
  f[15] = c.swellPhase ?? 0.0;
  f[16] = c.inflowU ?? 0.0;
  f[17] = c.inflowV ?? 0.0;
  f[18] = 0.0;
  f[19] = 0.0;
  return new Uint8Array(buf);
}

function buildHarborSeawallBed(gridSize, cellSizeM) {
  const bed = new Float32Array(gridSize * gridSize);
  for (let iy = 0; iy < gridSize; iy++) {
    const y = (iy + 0.5 - 0.5 * gridSize) * cellSizeM;
    for (let ix = 0; ix < gridSize; ix++) {
      const x = (ix + 0.5 - 0.5 * gridSize) * cellSizeM;
      const shoal = 1.35 * Math.exp(-(x * x + y * y) / 42.0);
      const beach = Math.max(-2.6, -2.6 + 0.22 * (x + 2.0));
      let b = Math.max(beach, -2.6 + shoal);
      if (x >= 9.0 && Math.abs(y) <= 7.0) {
        b = 4.0;
      }
      bed[iy * gridSize + ix] = b;
    }
  }
  return bed;
}

function executeWgslSweClosedBasin(
  wgslSource,
  { steps = 500, waveAmp = 0.75 },
) {
  const mod = compileComputeModule(wgslSource);
  assert.deepEqual(mod.entryPoints.get("stepCoastalSweMain"), {
    workgroupSize: [16, 16, 1],
  });
  const N = 16;
  const dx = 2.0;
  const wg = [N / 16, N / 16, 1];
  const bedData = buildHarborSeawallBed(N, dx);
  const bedRgba = new Float32Array(N * N * 4);
  for (let i = 0; i < N * N; i++) {
    bedRgba[i * 4] = bedData[i];
  }
  const makeTex = (format, data = new Float32Array(N * N * 4)) => ({
    width: N,
    height: N,
    format,
    data,
  });
  const bedTex = makeTex("r32float", bedRgba);
  const stateA = makeTex("rgba32float");
  const stateB = makeTex("rgba32float");
  const surfOut = makeTex("rgba16float");
  const params = {
    bytes: packWgslSweParams({
      gridSize: N,
      reflectiveWalls: 1,
      spongeStrength: 0.0,
      dt: 0.04,
      cellSizeM: dx,
      seaLevelM: 0.0,
    }),
  };

  mod.dispatch(
    "initCoastalSweStateMain",
    { 0: params, 1: stateB, 2: bedTex, 3: stateA, 4: surfOut },
    wg,
  );

  if (waveAmp > 0.0) {
    for (let iy = 0; iy < N; iy++) {
      const y = (iy + 0.5 - 0.5 * N) * dx;
      for (let ix = 0; ix < N; ix++) {
        const x = (ix + 0.5 - 0.5 * N) * dx;
        const idx = (iy * N + ix) * 4;
        if (stateA.data[idx] > 0.4) {
          const r2 = (x + 7.5) * (x + 7.5) + y * y;
          stateA.data[idx] += waveAmp * Math.exp(-r2 / 14.0);
        }
      }
    }
  }

  let initialMass = 0.0;
  for (let i = 0; i < N * N; i++) {
    initialMass += stateA.data[i * 4];
  }

  let ping = 0;
  let minDepth = Infinity;
  let nonFiniteCount = 0;
  for (let s = 0; s < steps; s++) {
    const src = ping === 0 ? stateA : stateB;
    const dst = ping === 0 ? stateB : stateA;
    mod.dispatch(
      "stepCoastalSweMain",
      { 0: params, 1: src, 2: bedTex, 3: dst, 4: surfOut },
      wg,
    );
    ping = 1 - ping;
    for (let i = 0; i < N * N * 4; i++) {
      const v = dst.data[i];
      if (!Number.isFinite(v)) {
        nonFiniteCount += 1;
      } else if ((i & 3) === 0 && v < minDepth) {
        minDepth = v;
      }
    }
  }

  const finalTex = ping === 0 ? stateA : stateB;
  mod.dispatch(
    "packCoastalSweSurfaceMain",
    { 0: params, 1: finalTex, 2: bedTex, 3: stateA, 4: surfOut },
    wg,
  );

  let finalMass = 0.0;
  let maxEtaErr = 0.0;
  let maxSpeed = 0.0;
  for (let i = 0; i < N * N; i++) {
    const h = finalTex.data[i * 4];
    finalMass += h;
    if (h > 1.0e-4) {
      maxEtaErr = Math.max(maxEtaErr, Math.abs(h + bedData[i]));
    }
    maxSpeed = Math.max(
      maxSpeed,
      Math.abs(surfOut.data[i * 4 + 2]),
      Math.abs(surfOut.data[i * 4 + 3]),
    );
  }

  return {
    relMassDrift:
      Math.abs(finalMass - initialMass) / Math.max(initialMass, 1e-9),
    minDepth,
    nonFiniteCount,
    maxEtaErr,
    maxSpeed,
  };
}

function buildSurfaceSweEvaluators(surfaceSrc, halfExtentM) {
  const clean = stripComments(preprocess(surfaceSrc, 0, 0));
  const consts = readConstants(clean);
  const sampleFn = compileFunction(clean, "sampleCoastalSweSurface", {
    ...consts,
    ocean: { refractionParams: vec4(0.0, 0.0, 0.0, halfExtentM) },
    CoastalSweSurface: { __kind: "tex" },
    DisplacementSampler: { __kind: "samp" },
    __functions: {
      textureSampleLevel: (_t, _s, uv) =>
        vec4(0.42 + 0.1 * uv.x, 0.65, 0.8, -0.3),
    },
  });
  const blendFn = compileFunction(clean, "blendCoastalSweSurfaceFoam", consts);
  const foamFn = compileFunction(clean, "composeOceanFragmentFoam", consts);
  return { sampleFn, blendFn, foamFn };
}

function buildModelSwashEvaluator(modelSrc, effectsUniforms) {
  const volumeSrc = stripComments(
    preprocess(modelSrc, 0, 0, EngineShaderDefineExt.WATER_SCENE_VOLUME),
  );
  return compileFunction(volumeSrc, "evaluateModelWaterHeightAndWetness", {
    ...readConstants(volumeSrc),
    effects: effectsUniforms,
    __functions: {
      cross: (a, b) =>
        vec(
          a.y * b.z - a.z * b.y,
          a.z * b.x - a.x * b.z,
          a.x * b.y - a.y * b.x,
        ),
    },
  });
}

function assertShaderSweCoupling(surfaceSrc, modelSrc) {
  const evalOff = buildSurfaceSweEvaluators(surfaceSrc, 0.0);
  const evalOn = buildSurfaceSweEvaluators(surfaceSrc, 128.0);
  assert.equal(evalOff.sampleFn(10.0, -8.0).x, 0.0);
  const sweCenter = evalOn.sampleFn(0.0, 0.0);
  assert.ok(sweCenter.x > 0.4 && sweCenter.y > 0.6);
  assert.equal(evalOn.sampleFn(140.0, 0.0).x, 0.0);
  const z4 = vec4(0, 0, 0, 0);
  const slope4 = vec4(0, 0, 0, 0.05);
  const foamBase = evalOn.foamFn(
    0.05,
    slope4,
    evalOn.blendFn(0.0, z4),
    1,
    1,
    1,
    1,
  );
  const foamSwe = evalOn.foamFn(
    0.05,
    slope4,
    evalOn.blendFn(0.0, sweCenter),
    1,
    1,
    1,
    1,
  );
  assert.ok(foamSwe > foamBase + 0.45);

  const camBody = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(-122.48, 37.81, 5.0),
  );
  const packSwash = (sweEnabled) => {
    const ud = new Float32Array(200);
    packSceneWaterAndVesselWakeUniforms(ud, {
      frameNumber: 50,
      mode: SceneMode.SCENE3D,
      camera: { positionWC: camBody },
      _oceanSceneWaterPrimitive: {
        show: true,
        isDestroyed: () => false,
        ellipsoid: Ellipsoid.WGS84,
        seaLevelOffset: 0.0,
        windSpeed: 10.0,
        coastalSweEnabled: sweEnabled,
        _coastalSweEnabled: sweEnabled,
        _coastalSweSwashRunupM: 1.4,
        _coastalSweRollerFoam: 0.8,
      },
      _oceanSceneWaterFrame: 50,
    });
    const o = SCENE_WATER_OPTICS_OFFSET;
    const s = GLOBE_WATER_STYLE2_OFFSET;
    return {
      sceneWaterOptics: vec4(ud[o], -5.0, ud[o + 2], ud[o + 3]),
      sceneWaterSurface: vec4(0, 0, 1, ud[SCENE_WATER_SURFACE_OFFSET + 3]),
      globeWaterStyle2: vec4(ud[s], ud[s + 1], ud[s + 2], ud[s + 3]),
      vesselWakeBow: z4,
      vesselWakeHeading: z4,
      vesselWakeOptics: z4,
    };
  };
  const seawallFrag = vec(0.0, 0.0, -3.7);
  const calmSample = buildModelSwashEvaluator(
    modelSrc,
    packSwash(false),
  )(seawallFrag);
  const swashSample = buildModelSwashEvaluator(
    modelSrc,
    packSwash(true),
  )(seawallFrag);
  assert.equal(calmSample.y, 0.0);
  assert.ok(swashSample.y > 0.35 && swashSample.x < calmSample.x - 0.3);
}

async function assertSweRendererIntegration({ transform } = {}) {
  const { device, log } = createRecordingDevice({ asyncPipelines: true });
  const shaderModules = [];
  const baseCreateShader = device.createShaderModule.bind(device);
  device.createShaderModule = (desc) => {
    const m = baseCreateShader(desc);
    shaderModules.push(m);
    return m;
  };
  const api = await loadOceanRenderer({ transform });
  const anchor = Cartesian3.fromDegrees(-122.48, 37.81, 0.0);
  const prim = new OceanSurfacePrimitive({ anchor, patchExtent: 3000.0 });
  const entryOf = (fs, b) =>
    fs.commandList[0].bindGroupResolvers[0]().descriptor.entries.find(
      (e) => e.binding === b,
    );
  try {
    assert.ok(!prim.coastalSweEnabled && prim.coastalSweSolver === undefined);
    assert.equal(
      prim.coastalSweCellSizeMeters,
      DEFAULT_COASTAL_SWE_CELL_SIZE_M,
    );

    const timestampLabels = [];
    const runFrame = async (frameNumber, wholeEarthCdlod = false) => {
      log.beginFrame(frameNumber);
      const camPos = Cartesian3.fromDegrees(-122.48, 37.81, 25.0);
      const fsObj = makeOceanFrameState(device, {
        frameNumber,
        seconds: 10.0 + frameNumber * 0.05,
        canvasWidth: 640,
        canvasHeight: 360,
      });
      fsObj.context.isWebGPU = true;
      fsObj.context._canvas = { width: 640, height: 360 };
      fsObj.context.withComputePassTimestamps = (desc, label) => {
        timestampLabels.push(label);
        return desc;
      };
      fsObj.context.getFeatureRenderer = () => ({
        update: (p, fs) => api.updateWebGPUOcean(p, fs),
      });
      fsObj.context.uniformState.cameraPosition = camPos;
      fsObj.camera = { positionWC: camPos };
      fsObj.mode = SceneMode.SCENE3D;
      prim._wholeEarthCdlod = wholeEarthCdlod;
      if (wholeEarthCdlod) {
        prim._cdlodNodeData = new Float32Array([0, 0, 1, 1, 0, 1, 0, 0]);
        prim._cdlodLeafCount = 1;
      }
      prim.update(fsObj);
      await new Promise((done) => setImmediate(done));
      return fsObj;
    };

    // 1. MQ-14 Default-off: 0 SWE resources/dispatches, 14 airborne textures + 31 buffers, od[63] === 0.0.
    // The 29 include one 48-byte step buffer per slope/displacement mip level
    // (1..8): the per-level merge path is the default mip pyramid
    // (`spdMipPyramid` is off by default), and its buffers stay resident.
    await runFrame(1);
    await runFrame(2);
    const fsOff = await runFrame(3);
    assert.equal(fsOff.commandList.length, 1);
    const isSweDispatch = (d) => d.entryPoint.includes("CoastalSwe");
    const isSweObj = (o) => String(o.label ?? "").startsWith("Coastal 2D SWE");
    assert.equal(prim.coastalSweSolver === undefined, true);
    assert.equal(log.dispatches.filter(isSweDispatch).length, 0);
    assert.equal(log.textures.filter(isSweObj).length, 0);
    assert.equal(log.buffers.filter(isSweObj).length, 0);
    assert.equal(shaderModules.length, 9);
    assert.equal(
      log.liveTextures().length,
      14,
      '14 live textures: the 11 simulation textures, plus "Ocean toroidal clipmap inactive fallback (1x1x10)", "Ocean cellular foam-lace LUT (128x128)" and "Ocean probe unbaked 1x1 rgba16float fallback"',
    );
    assert.equal(
      log.liveBuffers().length,
      31,
      '31 live GPU buffers: the merge loop\'s 26, the two downsample parameter buffers, the Stockham layer-parameter buffer, "Ocean hydro-flow disabled placeholder (80 B)" and "Ocean toroidal clipmap UBO (192 B)"',
    );
    assert.equal(
      log
        .liveBuffers()
        .filter((b) => /^Ocean slope mip \d+$/.test(String(b.label ?? "")))
        .length,
      8,
    );
    assert.equal(
      new Float32Array(
        entryOf(fsOff, 1).resource.buffer.bytes.buffer,
        0,
        72,
      )[63],
      0.0,
    );
    assert.ok(!isSweObj(entryOf(fsOff, 14).resource.texture));

    // 2. Opt-in coastalSweEnabled === true: 16x16 workgroups, timestamp label, @binding(14) planar & CDLOD.
    prim.coastalSweEnabled = true;
    prim.coastalSweCellSizeMeters = 0.2;
    assert.equal(prim.coastalSweCellSizeMeters, 0.5);
    prim.coastalSweCellSizeMeters = 5.0;
    assert.equal(prim.coastalSweCellSizeMeters, 2.0);
    prim.coastalSweCellSizeMeters = 1.0;

    await runFrame(4);
    const fsOn = await runFrame(5);
    assert.ok(prim.coastalSweSolver instanceof CoastalShallowWaterSolver);
    assert.equal(prim.coastalSweSolver.gridSize, DEFAULT_COASTAL_SWE_GRID_SIZE);
    assert.ok(timestampLabels.includes("Coastal 2D SWE solver"));

    const sweSteps = log.dispatches.filter(
      (d) => d.frame === 5 && d.entryPoint === "stepCoastalSweMain",
    );
    assert.ok(sweSteps.length >= 1 && sweSteps.length <= 8);
    assert.deepEqual(sweSteps[0].workgroups, [16, 16, 1]);
    assert.equal(
      new Float32Array(
        entryOf(fsOn, 1).resource.buffer.bytes.buffer,
        0,
        72,
      )[63],
      128.0,
    );
    const onTex14 = entryOf(fsOn, 14).resource.texture;
    assert.ok(
      isSweObj(onTex14) &&
        onTex14.width === 256 &&
        onTex14.format === "rgba16float",
    );

    await runFrame(6, true);
    const fsCdlod = await runFrame(7, true);
    assert.ok(isSweObj(entryOf(fsCdlod, 14).resource.texture));
  } finally {
    api.destroyWebGPUOceanResources(prim);
    prim.destroy();
  }
  assert.ok(log.liveTextures().length === 0 && log.liveBuffers().length === 0);
  assertShaderSweCoupling(WGSL_SURFACE, WGSL_MODEL);
}

test("Suite 1: Registry ID 75, Naga validation, 500-step closed-basin mass conservation (<= 1e-4), lake-at-rest equilibrium (< 1e-5), and strict positivity on CPU & shipped WaterShallowSwe.wgsl", () => {
  assert.equal(ShaderSourceId.WATER_SHALLOW_SWE, 75);
  assert.equal(Object.keys(EngineShaderDefine).length, 31);
  assert.equal(Object.keys(EngineShaderDefineHi).length, 31);
  assert.equal(Object.keys(EngineShaderDefineExt).length, 31);

  validateWgsl(WGSL_SWE);
  for (const [lo, hi] of [
    [0, 0],
    [ShaderDefine.LOG_DEPTH, 0],
    [0, ShaderDefineHi.OCEAN_ELLIPSOIDAL_CDLOD],
    [ShaderDefine.LOG_DEPTH, ShaderDefineHi.OCEAN_ELLIPSOIDAL_CDLOD],
  ]) {
    const variant = preprocess(WGSL_SURFACE, lo, hi);
    validateWgsl(variant);
    assert.deepEqual(analyzeDerivativeUniformity(variant), []);
  }
  const modelVol = preprocess(
    `${WGSL_CLUSTERED}\n${WGSL_MODEL}`,
    0,
    0,
    EngineShaderDefineExt.WATER_SCENE_VOLUME,
  );
  validateWgsl(modelVol);
  assert.deepEqual(analyzeDerivativeUniformity(modelVol), []);

  // 1A. CPU CoastalShallowWaterSolver lake-at-rest & 500-step closed-basin conservation
  const restBed = buildHarborSeawallBed(48, 1.0);
  const initBed = (s) => {
    for (let iy = 0; iy < 48; iy++) {
      for (let ix = 0; ix < 48; ix++) {
        s.setBedElevation(ix, iy, restBed[iy * 48 + ix]);
      }
    }
    s.initializeLakeAtRest(0.0);
  };
  const cpuRest = new CoastalShallowWaterSolver({
    gridSize: 48,
    cellSizeMeters: 1.0,
    spongeStrength: 0.0,
  });
  initBed(cpuRest);
  for (let s = 0; s < 80; s++) {
    cpuRest.stepSubstep(0.025);
  }
  const restReport = cpuRest.computeLakeAtRestResidual(0.0);
  assert.ok(
    restReport.maxSurfaceError < 1.0e-5 && restReport.maxSpeed < 1.0e-5,
  );
  assert.ok(restReport.minDepth >= 0.0 && !restReport.hasNonFinite);

  const cpuBasin = new CoastalShallowWaterSolver({
    gridSize: 48,
    cellSizeMeters: 1.0,
    spongeStrength: 0.0,
  });
  initBed(cpuBasin);
  for (let iy = 0; iy < 48; iy++) {
    const y = cpuBasin.cellCenterY(iy);
    for (let ix = 0; ix < 48; ix++) {
      const x = cpuBasin.cellCenterX(ix);
      const h0 = cpuBasin.getCellDepth(ix, iy);
      if (h0 > 0.4) {
        const hump = 0.75 * Math.exp(-((x + 8.0) * (x + 8.0) + y * y) / 16.0);
        cpuBasin.setCellState(ix, iy, h0 + hump, 0.0, 0.0, 0.0);
      }
    }
  }
  const v0 = cpuBasin.computeTotalVolume();
  let cpuMinDepth = Infinity;
  let cpuHasNonFinite = false;
  for (let s = 0; s < 500; s++) {
    cpuBasin.stepSubstep(0.025);
    const rep = cpuBasin.computeLakeAtRestResidual(0.0);
    cpuMinDepth = Math.min(cpuMinDepth, rep.minDepth);
    cpuHasNonFinite = cpuHasNonFinite || rep.hasNonFinite;
  }
  const cpuDrift = Math.abs(cpuBasin.computeTotalVolume() - v0) / v0;
  assert.ok(cpuDrift <= 1.0e-4 && cpuMinDepth >= 0.0 && !cpuHasNonFinite);

  // 1B. Real shipped WaterShallowSwe.wgsl lake-at-rest & 500-step closed-basin conservation
  const wgslRest = executeWgslSweClosedBasin(WGSL_SWE, {
    steps: 60,
    waveAmp: 0.0,
  });
  assert.ok(wgslRest.maxEtaErr < 1.0e-5 && wgslRest.maxSpeed < 1.0e-5);
  assert.ok(wgslRest.minDepth >= 0.0 && wgslRest.nonFiniteCount === 0);

  const wgsl500 = executeWgslSweClosedBasin(WGSL_SWE, {
    steps: 500,
    waveAmp: 0.75,
  });
  assert.ok(wgsl500.relMassDrift <= 1.0e-4 && wgsl500.minDepth >= 0.0);
  assert.equal(wgsl500.nonFiniteCount, 0);
});

test("Suite 2: Analytical 1D Ritter (1892) wet/dry dam-break and Thacker (1981) oscillating parabolic-basin shoreline convergence across N = 64 -> 128 -> 256", () => {
  const g = 9.81;
  const run1DConvergence = (tTarget, setupCell, exactAt, frontTol) => {
    const out = [];
    for (const N of [64, 128, 256]) {
      const dx = 128.0 / N;
      const s = new CoastalShallowWaterSolver({
        gridSize: N,
        cellSizeMeters: dx,
        manningN: 0.0,
        spongeStrength: 0.0,
      });
      for (let iy = 0; iy < N; iy++) {
        for (let ix = 0; ix < N; ix++) {
          const [bed, hInit] = setupCell(s.cellCenterX(ix));
          s.setBedElevation(ix, iy, bed);
          s.setCellState(ix, iy, hInit, 0.0, 0.0, 0.0);
        }
      }
      const dt = 0.04 * dx;
      const steps = Math.round(tTarget / dt);
      const tActual = steps * dt;
      for (let k = 0; k < steps; k++) {
        s.stepSubstep(dt);
      }
      const midY = N >> 1;
      let l1 = 0.0;
      let l2Sq = 0.0;
      let frontX = -Infinity;
      for (let ix = 0; ix < N; ix++) {
        const x = s.cellCenterX(ix);
        const hNum = s.getCellDepth(ix, midY);
        const err = Math.abs(hNum - exactAt(x, tActual));
        l1 += err * dx;
        l2Sq += err * err * dx;
        if (hNum > frontTol) {
          frontX = Math.max(frontX, x);
        }
      }
      out.push({
        N,
        l1: l1 / 128.0,
        l2: Math.sqrt(l2Sq / 128.0),
        frontX,
        tActual,
      });
    }
    assert.ok(
      out[2].l1 < out[1].l1 &&
        out[1].l1 < out[0].l1 &&
        out[2].l2 < out[1].l2 &&
        out[1].l2 < out[0].l2,
    );
    return out;
  };

  // 2A. Analytical 1D Ritter (1892) wet/dry dam-break similarity solution
  const hL = 1.6;
  const c0 = Math.sqrt(g * hL);
  const ritter = run1DConvergence(
    3.0,
    (x) => [0.0, x < 0.0 ? hL : 0.0],
    (x, t) =>
      x <= -c0 * t
        ? hL
        : x < 2.0 * c0 * t
          ? ((2.0 * c0 - x / t) * (2.0 * c0 - x / t)) / (9.0 * g)
          : 0.0,
    0.05,
  );
  const exactRitterFront =
    (2.0 * c0 - Math.sqrt(9.0 * g * 0.05)) * ritter[2].tActual;
  assert.ok(Math.abs(ritter[2].frontX - exactRitterFront) < 1.25);

  // 2B. Analytical Thacker (1981) planar oscillating parabolic-basin moving-shoreline solution
  const h0 = 1.5;
  const a = 36.0;
  const A = 8.0;
  const omega = Math.sqrt(2.0 * g * h0) / a;
  const thacker = run1DConvergence(
    (0.5 * Math.PI) / omega,
    (x) => [
      h0 * ((x * x) / (a * a) - 1.0),
      Math.max(0.0, h0 * (1.0 - ((x - A) * (x - A)) / (a * a))),
    ],
    (x, t) => {
      const xc = A * Math.cos(omega * t);
      return Math.max(0.0, h0 * (1.0 - ((x - xc) * (x - xc)) / (a * a)));
    },
    5.0e-3,
  );
  const exactThackerShore = A * Math.cos(omega * thacker[2].tActual) + a;
  assert.ok(Math.abs(thacker[2].frontX - exactThackerShore) < 1.5);
});

function runHarborBreakwaterDiffraction({ spongeStrength = 0.85 } = {}) {
  const N = 96;
  const solver = new CoastalShallowWaterSolver({
    gridSize: N,
    cellSizeMeters: 1.0,
    spongeStrength,
    manningN: 0.02,
  });
  solver.rebuildBathymetryFromClipmap(
    {
      ready: true,
      sampleBathymetryDepthMeters: (lon) => (lon > 5.5e-6 ? 1.2 : 3.2),
    },
    0.0,
    0.0,
    6378137.0,
    3.2,
  );
  const addBox = (minX, maxX, minY, maxY, crestElevationMeters) =>
    solver.addObstacleBox({ minX, maxX, minY, maxY, crestElevationMeters });
  addBox(-4.0, 0.0, -48.0, -6.0, 3.5);
  addBox(-4.0, 0.0, 6.0, 48.0, 3.5);
  addBox(28.0, 34.0, -30.0, 30.0, 0.35);
  solver.initializeLakeAtRest(0.0);
  solver.setIncidentSwell({
    amplitudeMeters: 0.55,
    wavelengthMeters: 22.0,
    directionX: 1.0,
    directionY: 0.0,
    phaseRadians: 0.0,
  });

  let peakIncidentShoal = 0.0;
  let peakGap = 0.0;
  let peakLee = 0.0;
  let maxFoam = 0.0;
  const absEta = (x, y) => Math.abs(solver.sampleHeightAndFoam(x, y).etaMeters);
  for (let step = 0; step < 260; step++) {
    solver.stepSubstep(0.045);
    if (step >= 140) {
      peakIncidentShoal = Math.max(peakIncidentShoal, absEta(-16.0, 0.0));
      peakGap = Math.max(peakGap, absEta(4.0, 0.0));
      peakLee = Math.max(peakLee, absEta(12.0, 16.0));
      for (let iy = 16; iy < N - 16; iy++) {
        for (let ix = 16; ix < N - 16; ix++) {
          maxFoam = Math.max(maxFoam, solver.getCellFoam(ix, iy));
        }
      }
    }
  }
  return {
    peakIncidentShoal,
    peakGap,
    peakLee,
    maxFoam,
    maxSwashRunup: solver.maxSwashRunupMeters,
    solver,
  };
}

test("Suite 3: Harbor breakwater gap diffraction, outer 16-texel spectral sponge coupling, roller foam, clipmap toroidal shift, and GlobeWaterOcean facade", () => {
  const res = runHarborBreakwaterDiffraction({ spongeStrength: 0.85 });
  assert.ok(
    res.peakLee > 0.01 &&
      res.peakLee < res.peakGap &&
      res.peakGap < res.peakIncidentShoal,
  );
  assert.ok(res.maxFoam > 0.02 && res.maxSwashRunup > 0.05);

  const bVer0 = res.solver.bathymetryVersion;
  const rVer0 = res.solver.resetVersion;
  res.solver.applyToroidalOriginShift(3.0, -2.0);
  assert.equal(res.solver.bathymetryVersion, bVer0 + 1);
  assert.equal(res.solver.resetVersion, rVer0 + 1);
  assert.ok(res.solver.computeLakeAtRestResidual(0.0).minDepth >= 0.0);

  const anchor = Cartesian3.fromDegrees(-122.48, 37.81, 0.0);
  const specPrim = new OceanSurfacePrimitive({
    anchor,
    coastalSweCellSizeMeters: 0.1,
  });
  assert.equal(specPrim.coastalSweEnabled, false);
  assert.equal(specPrim.coastalSweCellSizeMeters, 0.5);
  specPrim.coastalSweCellSizeMeters = 9.0;
  assert.equal(specPrim.coastalSweCellSizeMeters, 2.0);
  specPrim.destroy();

  const gwOcean = new GlobeWaterOcean({ _oceanSurfacePrimitive: undefined });
  assert.equal(gwOcean.coastalSweEnabled, false);
  assert.equal(gwOcean.coastalSweCellSizeMeters, 1.0);
  gwOcean.coastalSweEnabled = true;
  gwOcean.coastalSweCellSizeMeters = 0.75;
  assert.ok(
    gwOcean.coastalSweEnabled && gwOcean.coastalSweCellSizeMeters === 0.75,
  );
});

test("Suite 4: Recording-device MQ-14 default-off 0-cost gate, 16x16 SWE compute dispatches, OceanSurface.wgsl @binding(14) planar/CDLOD coupling, ModelPBRComplete.wgsl swash wetness, and 0-leak teardown", async () => {
  await assertSweRendererIntegration();
});

test("Suite 5: 6 adversarial inertness mutants (M1..M6) across WaterShallowSwe.wgsl, CoastalShallowWaterKernel.ts, WebGPUShallowWaterCompute.ts, OceanSurface.wgsl, and ModelPBRComplete.wgsl are 100% killed with AssertionError", async () => {
  const ERR = { name: "AssertionError" };
  const mutWgsl = (src, from, to, id) => replaceOnce(src, from, to, id);

  // M1: Corrupt flux conservation factor in WaterShallowSwe.wgsl (breaks <= 1e-4 500-step mass conservation).
  const m1 = mutWgsl(
    WGSL_SWE,
    "let dH = -(fluxR.x - fluxL.x) * invDx;",
    "let dH = -(1.08 * fluxR.x - fluxL.x) * invDx;",
    "M1",
  );
  assert.throws(
    () =>
      assert.ok(
        executeWgslSweClosedBasin(m1, { steps: 500, waveAmp: 0.75 })
          .relMassDrift <= 1.0e-4,
      ),
    ERR,
  );

  // M2: Remove positivity clamp in WaterShallowSwe.wgsl (produces negative depth h < 0 on dry beach/seawall).
  const m2 = mutWgsl(
    WGSL_SWE,
    "var h = fmax(0.0, sC.x + dt * (rhsX.x + rhsY.x));",
    "var h = sC.x + dt * (rhsX.x + rhsY.x) - 0.05;",
    "M2",
  );
  assert.throws(() => {
    const r = executeWgslSweClosedBasin(m2, { steps: 40, waveAmp: 0.75 });
    assert.ok(r.minDepth >= 0.0 && r.nonFiniteCount === 0);
  }, ERR);

  // M3: Break centered hydrostatic bed-slope source term in WaterShallowSwe.wgsl (destroys lake-at-rest equilibrium).
  const m3 = mutWgsl(
    WGSL_SWE,
    "let sCen = -0.5 * g * (hRRaw + hLRaw) * (bRRaw - bLRaw);",
    "let sCen = 0.0;",
    "M3",
  );
  assert.throws(() => {
    const r = executeWgslSweClosedBasin(m3, { steps: 60, waveAmp: 0.0 });
    assert.ok(r.maxEtaErr < 1.0e-5 && r.maxSpeed < 1.0e-5);
  }, ERR);

  // M4: Bypass coastalSweEnabled default-off gate in WebGPUShallowWaterCompute.ts (violates MQ-14).
  const m4 = makeRendererMutation(
    "WebGPUShallowWaterCompute.ts",
    "if (p._coastalSweEnabled !== true)",
    "if (false && p._coastalSweEnabled !== true)",
    "M4",
  );
  await assert.rejects(
    () => assertSweRendererIntegration({ transform: m4 }),
    ERR,
  );
  assert.equal(m4.applied(), 1);

  // M5: Zero out outer 16-texel spectral sponge relaxation (kills incident swell entry & harbor diffraction).
  assert.throws(() => {
    const r = runHarborBreakwaterDiffraction({ spongeStrength: 0.0 });
    assert.ok(
      r.peakLee > 0.01 &&
        r.peakLee < r.peakGap &&
        r.peakGap < r.peakIncidentShoal,
    );
  }, ERR);

  // M6: Disconnect OceanSurface.wgsl roller-foam & ModelPBRComplete.wgsl seawall swash wetness coupling.
  const m6a = mutWgsl(
    WGSL_SURFACE,
    "return clamp(baseWakeFoam + max(sweSample.y, 0.0) * 0.95, 0.0, 1.0);",
    "return clamp(baseWakeFoam, 0.0, 1.0);",
    "M6a",
  );
  assert.throws(() => assertShaderSweCoupling(m6a, WGSL_MODEL), ERR);
  const m6b = mutWgsl(
    WGSL_MODEL,
    "let swashRunupM = max(activeAmpM - 0.65, 0.0);",
    "let swashRunupM = 0.0;",
    "M6b",
  );
  assert.throws(() => assertShaderSweCoupling(WGSL_SURFACE, m6b), ERR);
});

// A clipmap that is not ocean-only (a page that sets only `hydroClipmapUrl`)
// bakes the tip's coast: the SDF radius its feature gives (none here) and no
// wet-side EDT. The ocean-only clipmap keeps its delivered radius ladder.
async function bakeJobRadii(options, feature) {
  const { ToroidalHydroClipmap } =
    await import("../../packages/engine/Source/Scene/ToroidalHydroClipmap.ts");
  const clipmap = new ToroidalHydroClipmap({
    ringSizeTexels: 32,
    ringCount: 3,
    maxStripUploadsPerFrame: 64,
    gpuComputeBake: true,
    ...options,
  });
  clipmap.setFeatureProvider(() => ({ oceanDefault: true, ...feature }));
  clipmap.updateForCamera(0.1, 0.2, undefined, {
    context: { isWebGPU: true },
  });
  const jobs = clipmap.drainGpuBakeJobs(64);
  clipmap.destroy();
  assert.ok(jobs.length >= 3, "every ring queues GPU bake jobs");
  const byRing = new Map();
  for (const job of jobs) {
    const seen = byRing.get(job.ringIndex);
    const entry = [job.params.sdfRadiusTexels, job.params.wetSideCoastEdt];
    if (seen) {
      assert.deepEqual(entry, seen, `ring ${job.ringIndex} bakes one way`);
    }
    byRing.set(job.ringIndex, entry);
  }
  return [...byRing.entries()].sort((a, b) => a[0] - b[0]);
}

test("Suite 6: A clipmap that is not ocean-only bakes the coast its feature gives (no default SDF radius, no wet-side EDT), as the tip does; the ocean-only clipmap keeps the 12 / 12 / 10 ladder and the wet-side EDT", async () => {
  assert.deepEqual(await bakeJobRadii({}, {}), [
    [0, [undefined, false]],
    [1, [undefined, false]],
    [2, [undefined, false]],
  ]);
  assert.deepEqual(await bakeJobRadii({}, { sdfRadiusTexels: 3 }), [
    [0, [3, false]],
    [1, [3, false]],
    [2, [3, false]],
  ]);
  assert.deepEqual(await bakeJobRadii({ oceanOnly: true }, {}), [
    [0, [12, true]],
    [1, [12, true]],
    [2, [10, true]],
  ]);
});
