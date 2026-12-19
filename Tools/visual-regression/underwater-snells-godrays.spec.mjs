// underwater-snells-godrays.spec.mjs — pure-Node behavioral & adversarial mutant certification for two-sided submerged 48.61 deg Snell's window ceiling, chromatic rim dispersion, dynamic C13 oct-sky + cloud-shadow coupling, and quarter-res volumetric caustic god-rays with bilateral depth-aware upsampling (ACC-C5).
// @purpose Executes evaluateSubmergedSnellsWindowCeiling out of OceanSurface.wgsl via wgsl-mini-eval, executes marchUnderwaterGodRaysMain and upsampleUnderwaterGodRaysBilateralMain out of WaterUnderwaterGodRays.wgsl via wgsl-compute-exec, drives WebGPUOceanRenderer + WebGPUUnderwaterVolumePass on a recording GPUDevice across airborne/dive/abyssal/CDLOD/teardown regimes, validates WGSL variants through Naga + derivative uniformity, and kills 7 adversarial inertness mutants with AssertionError.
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
const Cartesian3 = (await import("../../packages/core/Source/Cartesian3.js"))
  .default;
const OceanSurfacePrimitive = (
  await import(`${ENG}/Scene/OceanSurfacePrimitive.js`)
).default;
const { ShaderSourceId } = await import(
  `${ENG}/Renderer/WebGPU/WebGPUShaderDefines.ts`
);

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

const WGSL_SURFACE = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
const WGSL_GOD_RAYS = readEngineShader(
  "Shaders/WebGPU/Ocean/WaterUnderwaterGodRays.wgsl",
);
const DEG_TO_RAD = Math.PI / 180.0;
const SNELL_CRIT_DEG = Math.asin(1.0 / 1.333) / DEG_TO_RAD;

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

function buildSnellEvaluator(surfaceSrc, overrides = {}) {
  const clean = stripComments(preprocess(surfaceSrc, 0, 0));
  const consts = readConstants(clean);
  const jerlovFn = compileFunction(clean, "jerlovExtinctionSigma", consts);
  const beerFn = compileFunction(clean, "evaluateBeerLambertTransmittance", {
    ...consts,
    __functions: { jerlovExtinctionSigma: jerlovFn },
  });
  const octSkyWeight = overrides.octSkyBlend ?? 0.85;
  const s = overrides.octSkyScale ?? 1.0;
  const octFn = compileFunction(clean, "sampleOceanOctSkyProbe", {
    ...consts,
    oceanAtmo: {
      octSkyRow0: vec4(0.18 * s, 0.24 * s, 0.28 * s, 0.18 * s),
      octSkyRow1: vec4(0.32 * s, 0.54 * s, 0.62 * s, 0.32 * s),
      octSkyRow2: vec4(0.3 * s, 0.58 * s, 0.66 * s, 0.3 * s),
      octSkyRow3: vec4(0.18 * s, 0.24 * s, 0.28 * s, 0.18 * s),
      octSkyZenithTint: vec4(0.22 * s, 0.52 * s, 0.96 * s, octSkyWeight),
      octSkyHorizonTint: vec4(0.62 * s, 0.76 * s, 0.94 * s, 0.2),
    },
  });
  const snellFn = compileFunction(
    clean,
    "evaluateSubmergedSnellsWindowCeiling",
    {
      ...consts,
      ocean: {
        deepColor: overrides.deepColor ?? vec(0.008, 0.045, 0.11),
        shallowColor: overrides.shallowColor ?? vec(0.035, 0.21, 0.27),
        moonDirection: vec(0.0, 0.0, 1.0),
        celestialMoonPhase: 0.5,
      },
      __functions: {
        sampleOceanOctSkyProbe: octFn,
        evaluateBeerLambertTransmittance: beerFn,
      },
    },
  );

  const east = vec(1, 0, 0);
  const north = vec(0, 1, 0);
  const up = vec(0, 0, 1);
  return (degFromZenith, opts = {}) => {
    const rad = degFromZenith * DEG_TO_RAD;
    const viewDir = vec(-Math.sin(rad), 0.0, -Math.cos(rad));
    return snellFn(
      viewDir,
      up,
      east,
      north,
      up,
      opts.sunDir ?? vec(0.0, 0.5, 0.8660254),
      opts.zenithSky ?? vec(0.24, 0.52, 0.92),
      opts.dayWeight ?? 1.0,
      opts.cloudTransmittance ?? 1.0,
      opts.eyeDist ?? 4.0,
      opts.bathyJerlov ?? 0.5,
      opts.backdropRgb ?? vec(0.34, 0.28, 0.18),
      opts.backdropValidWeight ?? 1.0,
      opts.edgeAlpha ?? 1.0,
      opts.godRayRgb ?? vec(0.0, 0.0, 0.0),
    );
  };
}

function rgbDist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function rgbLum(v) {
  return 0.2126 * v.x + 0.7152 * v.y + 0.0722 * v.z;
}

function assertSubmergedSnellsWindowRadiometry(surfaceSrc = WGSL_SURFACE) {
  assert.ok(
    Math.abs(SNELL_CRIT_DEG - 48.6066) < 0.01 &&
      Math.abs(Math.cos(SNELL_CRIT_DEG * DEG_TO_RAD) - 0.661225) < 1.0e-5,
  );

  const evalBrightProbe = buildSnellEvaluator(surfaceSrc, {
    octSkyBlend: 0.9,
    octSkyScale: 1.35,
  });
  const evalDisabledProbe = buildSnellEvaluator(surfaceSrc, {
    octSkyBlend: 0.0,
    octSkyScale: 0.0,
  });

  // 1. Inside critical cone (0..47.5 deg): refracted sky + dynamic C13 octSky transmit strongly.
  const brightInCfg = { zenithSky: vec(0.75, 0.85, 1.0), eyeDist: 1.5 };
  const blackInCfg = {
    zenithSky: vec(0.0, 0.0, 0.0),
    sunDir: vec(0.0, 0.0, -1.0),
    eyeDist: 1.5,
  };
  for (const deg of [0.0, 18.0, 34.0, 45.0, 47.5]) {
    assert.ok(
      rgbDist(
        evalDisabledProbe(deg, brightInCfg),
        evalDisabledProbe(deg, blackInCfg),
      ) > 0.08,
      `inside Snell cone (${deg} deg) must transmit refracted sky dome`,
    );
  }

  // 2. Outside critical cone (49.0..89.0 deg): exact 100% TIR (0 sky leakage, positive benthic/column upwelling).
  const skyBrightOut = {
    zenithSky: vec(0.95, 0.98, 1.0),
    sunDir: vec(0.766, 0.0, 0.6428),
    eyeDist: 2.0,
  };
  const skyZeroOut = {
    zenithSky: vec(0.0, 0.0, 0.0),
    sunDir: vec(0.0, 0.0, -1.0),
    eyeDist: 2.0,
  };
  const coralOut = {
    backdropRgb: vec(0.62, 0.5, 0.3),
    backdropValidWeight: 1.0,
    eyeDist: 2.0,
  };
  const basaltOut = {
    backdropRgb: vec(0.02, 0.03, 0.04),
    backdropValidWeight: 1.0,
    eyeDist: 2.0,
  };
  for (const deg of [49.0, 56.0, 68.0, 82.0, 89.0]) {
    assert.ok(
      rgbDist(
        evalBrightProbe(deg, skyBrightOut),
        evalDisabledProbe(deg, skyZeroOut),
      ) < 1.0e-9,
      `outside 48.61 deg cone (${deg} deg) must exhibit exact 100% TIR with zero sky transmission`,
    );
    assert.ok(
      rgbLum(evalDisabledProbe(deg, coralOut)) >
        rgbLum(evalDisabledProbe(deg, basaltOut)) + 0.08,
      `outside 48.61 deg cone (${deg} deg) TIR must reflect underwater seabed upwelling`,
    );
  }

  // 3. Dynamic C13 octSky probe response inside cone & monotonic cloudTransmittance dimming.
  const octBase = { zenithSky: vec(0.12, 0.22, 0.36), eyeDist: 1.5 };
  assert.ok(
    rgbLum(evalBrightProbe(25.0, octBase)) >
      rgbLum(evalDisabledProbe(25.0, octBase)) + 0.04,
    "dynamic C13 octahedral sky probe must modulate inside-cone Snell transmission",
  );

  const [inClear, inBroken, inStorm] = [1.0, 0.5, 0.1].map((tr) =>
    rgbLum(evalBrightProbe(22.0, { cloudTransmittance: tr, eyeDist: 2.0 })),
  );
  assert.ok(
    inClear > inBroken && inBroken > inStorm,
    "cloudTransmittance must monotonically dim inside-cone refracted sky",
  );

  const [tirClear, tirBroken, tirStorm] = [1.0, 0.5, 0.1].map((tr) =>
    rgbLum(evalBrightProbe(62.0, { cloudTransmittance: tr, eyeDist: 2.0 })),
  );
  assert.ok(
    tirClear > tirBroken && tirBroken > tirStorm,
    "cloudTransmittance must monotonically dim outside-cone TIR upwelling",
  );

  // 4. Chromatic RGB dispersion on the ~48.6 deg critical rim (n_B = 1.337 > n_G = 1.333 > n_R = 1.331).
  // Blue reaches TIR earliest (~48.41 deg), Green at ~48.61 deg, Red at ~48.71 deg.
  const rimOpts = {
    zenithSky: vec(0.45, 0.45, 0.45),
    sunDir: vec(0.0, -1.0, 0.0),
    eyeDist: 0.2,
    bathyJerlov: 0.0,
    backdropRgb: vec(0.05, 0.05, 0.05),
  };
  const cZenith = evalDisabledProbe(0.0, rimOpts);
  const cInnerRim = evalDisabledProbe(46.8, rimOpts);
  const cOuterRim = evalDisabledProbe(48.52, rimOpts);
  const bgRatioZenith = cZenith.z / cZenith.y;
  const bgRatioInner = cInnerRim.z / cInnerRim.y;
  const rbRatioInner = cInnerRim.x / cInnerRim.z;
  const rbRatioOuter = cOuterRim.x / cOuterRim.z;
  assert.ok(
    bgRatioInner > bgRatioZenith + 0.03 && rbRatioOuter > rbRatioInner + 0.12,
    "chromatic rim dispersion must boost blue on inner rim (~46.8 deg) and shift red/amber on outer cutoff (~48.52 deg)",
  );
}

function packGodRayUniformBytes(overrides = {}) {
  const buf = new ArrayBuffer(192);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  const cfg = {
    quarterW: 16,
    quarterH: 16,
    fullW: 32,
    fullH: 32,
    slopeSize: 32,
    depthTexW: 32,
    depthTexH: 32,
    depthMode: 1,
    submergedDepthM: 8.0,
    maxMarchDistM: 32.0,
    fallbackSceneDepthM: 28.0,
    cloudTransmittance: 1.0,
    jerlovType: 0.5,
    causticStrength: 1.8,
    depthSigmaM: 0.35,
    hgAnisotropyG: 0.76,
    sunDir: [0.0, 0.0, 1.0],
    sunIntensity: 1.35,
    up: [0.0, 0.0, 1.0],
    seaSurfaceRelCamY: 8.0,
    east: [1.0, 0.0, 0.0],
    uvOffset: [0.0, 0.0],
    north: [0.0, 1.0, 0.0],
    camForward: [0.0, 0.0, 1.0],
    tanHalfFovX: 0.35,
    camRight: [1.0, 0.0, 0.0],
    tanHalfFovY: 0.35,
    camUp: [0.0, 1.0, 0.0],
    cascadeLengths: [64.0, 18.0, 5.0],
    sliceNear: 0.1,
    sliceFar: 200.0,
    ...overrides,
  };

  u32.set([
    cfg.quarterW,
    cfg.quarterH,
    cfg.fullW,
    cfg.fullH,
    cfg.slopeSize,
    cfg.depthTexW,
    cfg.depthTexH,
    cfg.depthMode,
  ]);
  f32.set(
    [
      cfg.submergedDepthM,
      cfg.maxMarchDistM,
      cfg.fallbackSceneDepthM,
      cfg.cloudTransmittance,
      cfg.jerlovType,
      cfg.causticStrength,
      cfg.depthSigmaM,
      cfg.hgAnisotropyG,
      ...cfg.sunDir,
      cfg.sunIntensity,
      ...cfg.up,
      cfg.seaSurfaceRelCamY,
      ...cfg.east,
      cfg.uvOffset[0],
      ...cfg.north,
      cfg.uvOffset[1],
      ...cfg.camForward,
      cfg.tanHalfFovX,
      ...cfg.camRight,
      cfg.tanHalfFovY,
      ...cfg.camUp,
      ...cfg.cascadeLengths,
      cfg.sliceNear,
      cfg.sliceFar,
    ],
    8,
  );
  return new Uint8Array(buf);
}

function makeSlopeArrayTexture(size, curvatureSign = 0.0) {
  const layers = 3;
  const data = new Float32Array(size * size * layers * 4);
  if (curvatureSign !== 0.0) {
    // Populate periodic wave crests whose negative divergence -d(sx)/dx - d(sy)/dy
    // around the origin (east=0, north=0 -> texel 0/size wrap) has sign `curvatureSign`.
    const twoPi = 2.0 * Math.PI;
    for (let layer = 0; layer < layers; layer++) {
      for (let y = 0; y < size; y++) {
        const py = (y / size) * twoPi;
        for (let x = 0; x < size; x++) {
          const px = (x / size) * twoPi;
          const idx = ((layer * size + y) * size + x) * 4;
          data[idx] = -curvatureSign * 0.32 * Math.sin(px);
          data[idx + 1] = -curvatureSign * 0.32 * Math.sin(py);
        }
      }
    }
  }
  return {
    width: size,
    height: size,
    depthOrArrayLayers: layers,
    format: "rg32float",
    data,
  };
}

function makeHyperbolicDepthTex(width, height, near, far, linearDepthFn) {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const z = linearDepthFn(x, y);
      // Inverse of near * far / (far - d * (far - near)): d = far * (z - near) / (z * (far - near))
      const rawD = (far * (z - near)) / (z * (far - near));
      data[(y * width + x) * 4] = Math.max(0.0, Math.min(1.0, rawD));
    }
  }
  return { width, height, format: "r32float", data };
}

function assertUnderwaterGodRaysComputePhysics(godRaysSrc = WGSL_GOD_RAYS) {
  const mod = compileComputeModule(godRaysSrc);
  assert.deepEqual(mod.entryPoints.get("marchUnderwaterGodRaysMain"), {
    workgroupSize: [8, 8, 1],
  });
  assert.deepEqual(
    mod.entryPoints.get("upsampleUnderwaterGodRaysBilateralMain"),
    {
      workgroupSize: [8, 8, 1],
    },
  );

  const runMarchCenter = (slopeCurv, paramOverrides = {}) => {
    const qW = 8;
    const qH = 8;
    const quarterOut = {
      width: qW,
      height: qH,
      format: "rgba16float",
      data: new Float32Array(qW * qH * 4),
    };
    const dummyQuarterIn = {
      width: 1,
      height: 1,
      format: "rgba16float",
      data: new Float32Array(4),
    };
    const depthTex = makeHyperbolicDepthTex(16, 16, 0.1, 200.0, () => 26.0);
    mod.dispatch(
      "marchUnderwaterGodRaysMain",
      {
        0: {
          bytes: packGodRayUniformBytes({
            quarterW: qW,
            quarterH: qH,
            fullW: 16,
            fullH: 16,
            depthTexW: 16,
            depthTexH: 16,
            tanHalfFovX: 0.02,
            tanHalfFovY: 0.02,
            ...paramOverrides,
          }),
        },
        1: makeSlopeArrayTexture(32, slopeCurv),
        2: depthTex,
        3: dummyQuarterIn,
        4: quarterOut,
      },
      [1, 1, 1],
    );
    const i = (4 * qW + 4) * 4;
    return [
      quarterOut.data[i],
      quarterOut.data[i + 1],
      quarterOut.data[i + 2],
      quarterOut.data[i + 3],
    ];
  };

  // 1. Focal caustic convergence boosts shaft radiance over flat surface; diverging trough dims it.
  const tiltPose = {
    camForward: [0.0, 0.2, 0.9797959],
    camRight: [1.0, 0.0, 0.0],
    camUp: [0.0, 0.9797959, -0.2],
    seaSurfaceRelCamY: 6.0,
    submergedDepthM: 6.0,
  };
  const flatShaft = runMarchCenter(0.0, tiltPose);
  const crestFocalShaft = runMarchCenter(1.0, tiltPose);
  const troughShaft = runMarchCenter(-1.0, tiltPose);
  const overcastCrestShaft = runMarchCenter(1.0, {
    ...tiltPose,
    cloudTransmittance: 0.2,
  });
  assert.ok(
    crestFocalShaft[1] > flatShaft[1] * 1.35 &&
      flatShaft[1] > troughShaft[1] &&
      crestFocalShaft[1] > overcastCrestShaft[1] * 3.5,
    "positive wave-crest focal convergence must boost volumetric shaft radiance and scale with cloudTransmittance",
  );

  // 2. Henyey-Greenstein forward scattering (g = 0.76): cos(gamma) = 0.98 >> cos(gamma) = 0.0.
  const horizBasis = {
    camForward: [1.0, 0.0, 0.0],
    camRight: [0.0, 1.0, 0.0],
    camUp: [0.0, 0.0, 1.0],
  };
  const hgForward = runMarchCenter(0.0, {
    sunDir: [0.0, 0.0, 1.0],
    camForward: [0.1989975, 0.0, 0.98],
    camRight: [0.0, 1.0, 0.0],
    camUp: [-0.98, 0.0, 0.1989975],
    maxMarchDistM: 5.0,
    seaSurfaceRelCamY: 12.0,
    submergedDepthM: 12.0,
  });
  const hgSide = runMarchCenter(0.0, {
    sunDir: [0.0, 0.0, 1.0],
    ...horizBasis,
    maxMarchDistM: 5.0,
    seaSurfaceRelCamY: 12.0,
    submergedDepthM: 12.0,
  });
  assert.ok(
    hgForward[2] > hgSide[2] * 8.0,
    "Henyey-Greenstein forward scattering (cosGamma=0.98) must strongly exceed side-scatter (cosGamma=0.0)",
  );
  // 2b. Dual-lobe off-sun shaft visibility (P11 cosGamma ~= 0.09): focused crest shafts stay clearly legible.
  const offSunCrest = runMarchCenter(0.0, {
    sunDir: [0.0, 0.0, 1.0],
    camForward: [0.9959, 0.0, 0.09],
    camRight: [0.0, 1.0, 0.0],
    camUp: [-0.09, 0.0, 0.9959],
    maxMarchDistM: 12.0,
    seaSurfaceRelCamY: 4.5,
    submergedDepthM: 4.5,
  });
  assert.ok(
    offSunCrest[1] > 0.04 && offSunCrest[2] > 0.05,
    "off-sun dual-lobe god-ray shafts must stay legible at cosGamma~=0.09",
  );

  // 3. Monotonic Beer-Lambert attenuation with depth & Jerlov turbidity, plus red-first spectral absorption.
  const [d3, d15, d40] = [3.0, 15.0, 40.0].map((d) =>
    runMarchCenter(0.0, {
      ...horizBasis,
      maxMarchDistM: 10.0,
      seaSurfaceRelCamY: d,
      submergedDepthM: d,
      jerlovType: 0.5,
    }),
  );
  assert.ok(
    d3[2] > d15[2] && d15[2] > d40[2] && d15[0] / d15[2] < d3[0] / d3[2],
    "volumetric god-rays must attenuate monotonically with depth and absorb red faster than blue",
  );

  const [jerlovClear, jerlovCoastal] = [0.0, 4.5].map((jerlovType) =>
    runMarchCenter(0.0, {
      ...horizBasis,
      maxMarchDistM: 14.0,
      seaSurfaceRelCamY: 14.0,
      submergedDepthM: 14.0,
      jerlovType,
    }),
  );
  assert.ok(
    jerlovClear[2] > jerlovCoastal[2] * 3.0,
    "coastal Jerlov turbidity must extinguish blue volumetric shafts faster than clear oceanic water",
  );

  // 4. Bilateral depth-aware upsample across a 2 m foreground silhouette vs 25 m sunlit water column.
  const qW = 8;
  const qH = 8;
  const fullW = 32;
  const fullH = 32;
  const quarterTex = {
    width: qW,
    height: qH,
    format: "rgba16float",
    data: new Float32Array(qW * qH * 4),
  };
  const bgShaft = [0.64, 0.88, 1.0];
  for (let y = 0; y < qH; y++) {
    for (let x = 0; x < qW; x++) {
      const idx = (y * qW + x) * 4;
      if (x < 4) {
        quarterTex.data[idx] = 0.0;
        quarterTex.data[idx + 1] = 0.0;
        quarterTex.data[idx + 2] = 0.0;
        quarterTex.data[idx + 3] = 2.0;
      } else {
        quarterTex.data[idx] = bgShaft[0];
        quarterTex.data[idx + 1] = bgShaft[1];
        quarterTex.data[idx + 2] = bgShaft[2];
        quarterTex.data[idx + 3] = 25.0;
      }
    }
  }
  const edgeDepthTex = makeHyperbolicDepthTex(fullW, fullH, 0.1, 200.0, (x) =>
    x < 16 ? 2.0 : 25.0,
  );
  const runUpsample = (depthSigmaM) => {
    const upsampledOut = {
      width: fullW,
      height: fullH,
      format: "rgba16float",
      data: new Float32Array(fullW * fullH * 4),
    };
    mod.dispatch(
      "upsampleUnderwaterGodRaysBilateralMain",
      {
        0: {
          bytes: packGodRayUniformBytes({
            quarterW: qW,
            quarterH: qH,
            fullW,
            fullH,
            depthTexW: fullW,
            depthTexH: fullH,
            depthMode: 1,
            depthSigmaM,
          }),
        },
        1: makeSlopeArrayTexture(4, 0.0),
        2: edgeDepthTex,
        3: quarterTex,
        4: upsampledOut,
      },
      [4, 4, 1],
    );
    // Pixel x = 15 (last foreground pixel before x = 16 background): qfX = (15.5/32)*8 - 0.5 = 3.375,
    // so bilinear tent weight on background tapX = 4 is 0.375 (37.5% bleed without depth weight!).
    const fgBorderIdx = (16 * fullW + 15) * 4;
    return upsampledOut.data[fgBorderIdx + 2] / bgShaft[2];
  };

  const bilateralBleed = runUpsample(0.35);
  const unguidedBleed = runUpsample(1.0e6);
  assert.ok(
    bilateralBleed < 0.02,
    `bilateral depth-aware upsample must keep foreground silhouette bleed < 2% (got ${(bilateralBleed * 100).toFixed(3)}%)`,
  );
  assert.ok(
    unguidedBleed > 0.2,
    `unguided tent upsample across 2m/25m silhouette must bleed > 20% as control (got ${(unguidedBleed * 100).toFixed(2)}%)`,
  );
}

async function assertUnderwaterRendererLifecycle({ transform } = {}) {
  const api = await loadOceanRenderer(transform ? { transform } : {});
  const { device, log } = createRecordingDevice();
  const prim = new OceanSurfacePrimitive({
    anchorPosition: Cartesian3.fromDegrees(-149.8, -17.5, 0.0),
    celestialReflection: true,
    underwaterGodRays: true,
    underwaterWaveCeiling: true,
  });

  const timestampLabels = [];
  const runFrame = async (frameNumber, cameraAltM, opts = {}) => {
    const p = opts.prim ?? prim;
    log.beginFrame(frameNumber);
    const camPos = Cartesian3.fromDegrees(-149.8, -17.5, cameraAltM);
    const fsObj = makeOceanFrameState(device, {
      frameNumber,
      seconds: 20.0 + frameNumber,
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
    fsObj.mode = 3;
    if (opts.wholeEarthCdlod) {
      p._wholeEarthCdlod = true;
      p._cdlodNodeData = new Float32Array([
        0.0, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 0.0,
      ]);
      p._cdlodLeafCount = 1;
    } else {
      p._wholeEarthCdlod = false;
    }
    p.update(fsObj);
    await new Promise((done) => setImmediate(done));
    return fsObj;
  };

  // 1. Airborne (+15 m): 0 god-ray dispatches, 0 volume textures/pipelines, airborne depth-writing pipeline.
  await runFrame(1, 15.0);
  await runFrame(2, 15.0);
  const fsAir = await runFrame(3, 15.0);
  assert.equal(fsAir.commandList.length, 1);
  const airCmd = fsAir.commandList[0];
  assert.equal(airCmd.pipeline.descriptor.depthStencil.depthWriteEnabled, true);
  assert.ok(!String(airCmd.pipeline.label ?? "").includes("/submerged=1"));
  const isGodRayDispatch = (d) =>
    d.entryPoint === "marchUnderwaterGodRaysMain" ||
    d.entryPoint === "upsampleUnderwaterGodRaysBilateralMain";
  const isUwObj = (o) => String(o.label ?? "").startsWith("Underwater");
  assert.equal(log.dispatches.filter(isGodRayDispatch).length, 0);
  assert.equal(log.textures.filter(isUwObj).length, 0);
  assert.equal(log.pipelines.filter(isUwObj).length, 0);
  const airBG = airCmd.bindGroupResolvers[0]();
  const airEntry1 = airBG.descriptor.entries.find((e) => e.binding === 1);
  const airEntry11 = airBG.descriptor.entries.find((e) => e.binding === 11);
  assert.equal(
    new Float32Array(airEntry1.resource.buffer.bytes.buffer, 0, 76)[62],
    0.0,
  );
  assert.ok(airEntry11 && !isUwObj(airEntry11.resource.texture));

  // 2. Coral-shelf dive (-12 m): cached underside submerged pipeline (/submerged=1, frontFace: "cw",
  // cullMode: "front", depthWriteEnabled: true, fragmentMainSubmerged) + quarter-res march [20, 12, 1] + upsample [80, 45, 1].
  await runFrame(4, -12.0);
  const fsDive = await runFrame(5, -12.0);
  assert.equal(fsDive.commandList.length, 1);
  const diveCmd = fsDive.commandList[0];
  assert.ok(String(diveCmd.pipeline.label ?? "").includes("/submerged=1"));
  assert.equal(diveCmd.pipeline.descriptor.primitive.frontFace, "cw");
  assert.equal(diveCmd.pipeline.descriptor.primitive.cullMode, "front");
  assert.equal(
    diveCmd.pipeline.descriptor.depthStencil.depthWriteEnabled,
    true,
  );
  assert.equal(
    diveCmd.pipeline.descriptor.depthStencil.depthCompare,
    "less-equal",
  );
  assert.match(
    String(diveCmd.pipeline.descriptor.fragment?.entryPoint ?? ""),
    /^fragmentMain(Mrt)?Submerged$/,
  );
  assert.ok(timestampLabels.includes("Underwater volumetric god-rays"));

  const f5March = log.dispatches.filter(
    (d) => d.frame === 5 && d.entryPoint === "marchUnderwaterGodRaysMain",
  );
  const f5Upsample = log.dispatches.filter(
    (d) =>
      d.frame === 5 &&
      d.entryPoint === "upsampleUnderwaterGodRaysBilateralMain",
  );
  assert.equal(f5March.length, 1);
  assert.equal(f5Upsample.length, 1);
  assert.deepEqual(f5March[0].workgroups, [20, 12, 1]);
  assert.deepEqual(f5Upsample[0].workgroups, [80, 45, 1]);

  const diveBG = diveCmd.bindGroupResolvers[0]();
  const diveEntry1 = diveBG.descriptor.entries.find((e) => e.binding === 1);
  const diveEntry11 = diveBG.descriptor.entries.find((e) => e.binding === 11);
  const diveOd = new Float32Array(
    diveEntry1.resource.buffer.bytes.buffer,
    0,
    76,
  );
  assert.ok(diveOd[62] > 11.9);
  assert.ok(
    diveEntry11 &&
      diveEntry11.resource.texture.width === 640 &&
      diveEntry11.resource.texture.height === 360 &&
      diveEntry11.resource.texture.format === "rgba16float",
  );

  // Verify wholeEarthCdlod warmup fallback + resolved /submerged=1 selection.
  await runFrame(6, -12.0, { wholeEarthCdlod: true });
  const fsCdlodWarmup = await runFrame(7, -12.0, { wholeEarthCdlod: true });
  assert.equal(fsCdlodWarmup.commandList.length, 1);
  const fsCdlodDive = await runFrame(8, -12.0, { wholeEarthCdlod: true });
  assert.equal(fsCdlodDive.commandList.length, 1);
  const cdlodPipe = fsCdlodDive.commandList[0].pipeline;
  assert.ok(
    String(cdlodPipe.label ?? "").includes("/submerged=1") &&
      cdlodPipe.descriptor.primitive.frontFace === "cw" &&
      cdlodPipe.descriptor.primitive.cullMode === "front" &&
      cdlodPipe.descriptor.depthStencil.depthWriteEnabled === true &&
      /^fragmentMain(Mrt)?Submerged$/.test(
        String(cdlodPipe.descriptor.fragment?.entryPoint ?? ""),
      ),
  );

  // 3. Deep abyssal extinction (-90 m < -80 m sleep floor): 0 god-ray dispatches.
  await runFrame(9, 15.0);
  const fsAbyssPrim = await runFrame(10, -90.0);
  assert.equal(fsAbyssPrim.commandList.length, 0);
  log.beginFrame(11);
  const fsAbyssDirect = makeOceanFrameState(device, {
    frameNumber: 11,
    seconds: 30.0,
    canvasWidth: 640,
    canvasHeight: 360,
  });
  fsAbyssDirect.context.isWebGPU = true;
  fsAbyssDirect.context._canvas = { width: 640, height: 360 };
  prim._wholeEarthCdlod = false;
  prim._cameraSubmergedDepthM = 90.0;
  api.updateWebGPUOcean(prim, fsAbyssDirect);
  const abyssGodRays = log.dispatches.filter(
    (d) => (d.frame === 10 || d.frame === 11) && isGodRayDispatch(d),
  );
  assert.equal(abyssGodRays.length, 0);
  assert.equal(fsAbyssDirect.commandList.length, 1);
  const abyssBG = fsAbyssDirect.commandList[0].bindGroupResolvers[0]();
  const abyssEntry1 = abyssBG.descriptor.entries.find((e) => e.binding === 1);
  assert.ok(
    new Float32Array(abyssEntry1.resource.buffer.bytes.buffer, 0, 76)[62] <=
      0.05,
  );

  // 4. The same dive with underwaterGodRays absent: 0 god-ray dispatches and
  // a zero god-ray slot in the ocean uniforms.
  const primOff = new OceanSurfacePrimitive({
    anchorPosition: Cartesian3.fromDegrees(-149.8, -17.5, 0.0),
    celestialReflection: true,
  });
  assert.equal(primOff.underwaterGodRays, false);
  assert.equal(primOff.underwaterWaveCeiling, false);
  await runFrame(12, -12.0, { prim: primOff });
  await runFrame(13, -12.0, { prim: primOff });
  const fsOff = await runFrame(14, -12.0, { prim: primOff });
  const offGodRays = log.dispatches.filter(
    (d) => d.frame >= 12 && d.frame <= 14 && isGodRayDispatch(d),
  );
  assert.equal(offGodRays.length, 0);
  assert.equal(fsOff.commandList.length, 1);
  // With underwaterWaveCeiling absent the dive keeps the airborne pipeline.
  const offPipe = fsOff.commandList[0].pipeline;
  assert.ok(!String(offPipe.label ?? "").includes("/submerged=1"));
  assert.equal(offPipe.descriptor.depthStencil.depthWriteEnabled, true);
  const offBG = fsOff.commandList[0].bindGroupResolvers[0]();
  const offEntry1 = offBG.descriptor.entries.find((e) => e.binding === 1);
  assert.ok(
    new Float32Array(offEntry1.resource.buffer.bytes.buffer, 0, 76)[62] <= 0.05,
  );
  api.destroyWebGPUOceanResources(primOff);

  // 5. Full GPU handle teardown: 0 leaked textures or buffers.
  api.destroyWebGPUOceanResources(prim);
  assert.equal(log.liveTextures().length, 0);
  assert.equal(log.liveBuffers().length, 0);
}

test("Suite 1: Physical 48.61 deg Snell's window ceiling, 100% TIR upwelling, chromatic rim dispersion, C13 oct-sky + cloud-shadow coupling, and Naga f32/f16 + derivative uniformity", () => {
  assert.equal(ShaderSourceId.WATER_UNDERWATER_GOD_RAYS, 74);
  assertSubmergedSnellsWindowRadiometry(WGSL_SURFACE);

  for (const [lo, hi] of [
    [0, 0],
    [ShaderDefine.LOG_DEPTH, 0],
    [0, ShaderDefineHi.OCEAN_ELLIPSOIDAL_CDLOD],
    [ShaderDefine.LOG_DEPTH, ShaderDefineHi.OCEAN_ELLIPSOIDAL_CDLOD],
  ]) {
    const f32Wgsl = preprocess(WGSL_SURFACE, lo, hi);
    assert.doesNotThrow(() => validateWgsl(f32Wgsl));
    assert.deepEqual(analyzeDerivativeUniformity(f32Wgsl).violations ?? [], []);
    const f16Wgsl = `enable f16;\n${f32Wgsl
      .replace("alias OceanHalf = f32;", "alias OceanHalf = f16;")
      .replace(
        "alias OceanHalf3 = vec3<f32>;",
        "alias OceanHalf3 = vec3<f16>;",
      )}`;
    assert.doesNotThrow(() => validateWgsl(f16Wgsl));
  }
  assert.doesNotThrow(() => validateWgsl(preprocess(WGSL_GOD_RAYS, 0, 0)));
});

test("Suite 2: Quarter-res WaterUnderwaterGodRays.wgsl focal caustic convergence, Henyey-Greenstein phase, Beer-Lambert depth/Jerlov extinction, and < 2% bilateral silhouette bleed", () => {
  assertUnderwaterGodRaysComputePhysics(WGSL_GOD_RAYS);
});

test("Suite 3: WebGPUOceanRenderer + WebGPUUnderwaterVolumePass airborne 0-cost gate, two-sided /submerged=1 pipeline (planar & CDLOD), quarter-res dispatches, -90 m abyssal sleep, and 0-leak teardown", async () => {
  await assertUnderwaterRendererLifecycle();
});

test("Suite 4: 7 adversarial inertness mutants (M1..M7) across OceanSurface.wgsl, WaterUnderwaterGodRays.wgsl, WebGPUUnderwaterVolumePass.ts, and WebGPUOceanRenderer.ts are 100% killed with AssertionError", async () => {
  const ERR = { code: "ERR_ASSERTION" };

  // M1: Perturb 1.333 -> 1.15 in evaluateSubmergedSnellsWindowCeiling (shifts critical cone away from 48.61 deg).
  const m1Surface = replaceOnce(
    WGSL_SURFACE,
    "let etaWaterToAir = 1.333;",
    "let etaWaterToAir = 1.15;",
    "M1 IOR 1.333 -> 1.15",
  );
  assert.throws(() => assertSubmergedSnellsWindowRadiometry(m1Surface), ERR);

  // M2: Force snellWindowMask = 1.0 outside 48.61 deg critical cone (breaks Total Internal Reflection).
  const m2Surface = replaceOnce(
    WGSL_SURFACE,
    "let snellWindowMask = clamp((1.0 - rSubmerged) * select(0.0, 1.0, insideCone), 0.0, 1.0);",
    "let snellWindowMask = 1.0;",
    "M2 force snellWindowMask = 1.0",
  );
  assert.throws(() => assertSubmergedSnellsWindowRadiometry(m2Surface), ERR);

  // M3: Zero out dynamic octSky & cloudTransmittance coupling in evaluateSubmergedSnellsWindowCeiling.
  const m3Surface = replaceOnce(
    replaceOnce(
      WGSL_SURFACE,
      "let octSky = sampleOceanOctSkyProbe(refrSkyDir, surfEast, surfNorth, upDir); let cloudT = clamp(cloudTransmittance, 0.0, 1.0);",
      "let octSky = sampleOceanOctSkyProbe(refrSkyDir, surfEast, surfNorth, upDir); let cloudT = 1.0;",
      "M3a cloudT",
    ),
    "* octSky.w;",
    "* (0.0 * octSky.w);",
    "M3b octSky",
  );
  assert.throws(() => assertSubmergedSnellsWindowRadiometry(m3Surface), ERR);

  // M4: Bypass airborne submergedDepthM <= 0.05 gate in WebGPUUnderwaterVolumePass.ts.
  const m4Transform = makeRendererMutation(
    "WebGPUUnderwaterVolumePass.ts",
    "depthM > UNDERWATER_SUBMERGED_MIN_DEPTH_M",
    "depthM >= 0.0",
    "M4 bypass airborne gate",
  );
  await assert.rejects(
    () => assertUnderwaterRendererLifecycle({ transform: m4Transform }),
    ERR,
  );
  assert.equal(m4Transform.applied(), 1);

  // M5: Disable depth-edge exponential weight in upsampleUnderwaterGodRaysBilateralMain.
  const m5GodRays = replaceOnce(
    WGSL_GOD_RAYS,
    "let wDepth = expApprox(-zDiff / fmax(depthDenom, 1.0e-4));",
    "let wDepth = 1.0;",
    "M5 disable bilateral depth weight",
  );
  assert.throws(() => assertUnderwaterGodRaysComputePhysics(m5GodRays), ERR);

  // M6: Force airborne cache.renderPipeline even when submergedDepthM > 0.05 in WebGPUOceanRenderer.ts.
  const m6Transform = makeRendererMutation(
    "WebGPUOceanRenderer.ts",
    "submergedDepthM > 0.05",
    "false && submergedDepthM > 0.05",
    "M6 force airborne pipeline underwater",
  );
  await assert.rejects(
    () => assertUnderwaterRendererLifecycle({ transform: m6Transform }),
    ERR,
  );
  assert.equal(m6Transform.applied(), 1);

  // M7: Raise UNDERWATER_EXTINCTION_SLEEP_DEPTH_M past 90 m in WebGPUUnderwaterVolumePass.ts (breaks abyssal sleep floor).
  const m7Transform = makeRendererMutation(
    "WebGPUUnderwaterVolumePass.ts",
    "UNDERWATER_EXTINCTION_SLEEP_DEPTH_M = 80.0",
    "UNDERWATER_EXTINCTION_SLEEP_DEPTH_M = 200.0",
    "M7 break abyssal sleep depth ceiling",
  );
  await assert.rejects(
    () => assertUnderwaterRendererLifecycle({ transform: m7Transform }),
    ERR,
  );
  assert.equal(m7Transform.applied(), 1);
});
