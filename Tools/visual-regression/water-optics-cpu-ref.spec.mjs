// water-optics-cpu-ref.spec.mjs
// @purpose Pins the pure Tools-only CPU water optics reference models, shipped WGSL underwater/caustics/Snell-rim/CCD/benthic/Kelvin execution via wgsl-mini-eval, and lazy zero-Proxy BathymetryTensorMap catalog tree-shaking.
// @status ACTIVE

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import util from "node:util";
import esbuild from "esbuild";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import {
  compileFunction,
  isVec,
  laneCount,
  laneValues,
  stripComments,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  hiVariant,
  readEngineShader,
  ShaderDefineHi,
} from "./lib/wgsl-variant.mjs";
import {
  CARBONATE_COMPENSATION_DEPTH_M,
  evaluateBenthicMicroRelief,
  evaluateSeabedSubstrateOptics,
  evaluateShoreRefractionAndSwashOptics,
  evaluateSnellsWindowOptics,
  SEAWATER_REFRACTIVE_INDEX,
  SNELL_CRITICAL_ANGLE_RAD,
  SUBSTRATE_CODES,
} from "./lib/water-optics-cpu-ref.mjs";

enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const cpuRefPath = path.join(here, "lib", "water-optics-cpu-ref.mjs");
const bathyPath = path.join(
  root,
  "packages/engine/Source/Scene/BathymetryTensorMap.ts",
);
const envPath = path.join(
  root,
  "packages/engine/Source/Scene/Weather/EnvironmentalTensorMap.ts",
);

const bathyMod = await import(pathToFileURL(bathyPath).href);
const envMod = await import(pathToFileURL(envPath).href);

function liftWgslScalar(scalarFn) {
  return (...args) => {
    const vecArg = args.find((arg) => isVec(arg));
    if (!vecArg) {
      return scalarFn(...args);
    }
    const size = laneCount(vecArg);
    const cols = args.map((arg) =>
      isVec(arg) ? laneValues(arg) : new Array(size).fill(arg),
    );
    const out = Array.from({ length: size }, (_, i) =>
      scalarFn(...cols.map((col) => col[i])),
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

const WGSL_EXTRA_FUNCTIONS = {
  sin: liftWgslScalar(Math.sin),
  cos: liftWgslScalar(Math.cos),
  exp: liftWgslScalar(Math.exp),
  fract: liftWgslScalar((x) => x - Math.floor(x)),
  step: liftWgslScalar((edge, x) => (x < edge ? 0.0 : 1.0)),
  mix: liftWgslScalar((a, b, t) => a + (b - a) * t),
};

function compileUnderwaterWgsl(wgslText, eyeHeight = -10.0) {
  const clean = stripComments(wgslText).replace(/,\s*\)/g, ")");
  const baseGlobals = {
    camera: {
      eyeCartographic: vec(0.0, 0.0, eyeHeight),
      hdrControl: vec4(0.0, 0.0, 0.0, 0.0),
      rovSpotlightGain: 0.0,
      emergenceWetness: 0.0,
      waterCameraControl: vec4(0.0, 0.0, 0.0, 0.0),
    },
    tile: {
      oceanTideHeight: 0.0,
    },
    __functions: { ...WGSL_EXTRA_FUNCTIONS },
  };
  const causticsFn = compileFunction(
    clean,
    "computePhoticSeafloorCaustics",
    baseGlobals,
  );
  const kelvinFn = compileFunction(
    clean,
    "evaluateGlobeVesselWakeSingle",
    baseGlobals,
  );
  const underwaterGlobals = {
    ...baseGlobals,
    __functions: {
      ...WGSL_EXTRA_FUNCTIONS,
      computePhoticSeafloorCaustics: causticsFn,
    },
  };
  const underwaterFn = compileFunction(
    clean,
    "computeUnderwaterVerticalOpticsAndBenthic",
    underwaterGlobals,
  );
  return { causticsFn, kelvinFn, underwaterFn };
}

const rawGlobeWgsl = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
const underwaterVariantWgsl = hiVariant(
  rawGlobeWgsl,
  ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.UNDERWATER_OPTICS,
);

test("1. water-optics-cpu-ref imports synchronously in a clean Node process with zero TS-resolver hook side-effect", () => {
  const probeScript = `
    import assert from "node:assert/strict";
    import { pathToFileURL } from "node:url";
    const mod = await import(${JSON.stringify(pathToFileURL(cpuRefPath).href)});
    assert.equal(mod.SEAWATER_REFRACTIVE_INDEX, 1.333333);
    assert.equal(mod.CARBONATE_COMPENSATION_DEPTH_M, 4500.0);
    await assert.rejects(
      () => import(${JSON.stringify(pathToFileURL(bathyPath).href)}),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    console.log("PURE_OK");
  `;
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", probeScript],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(
    res.status,
    0,
    `subprocess failed: ${res.stderr}\n${res.stdout}`,
  );
  assert.match(res.stdout, /PURE_OK/);
  assert.ok(
    Math.abs(
      SNELL_CRITICAL_ANGLE_RAD - Math.asin(1.0 / SEAWATER_REFRACTIVE_INDEX),
    ) < 1e-12,
  );
});

test("2. CPU reference models match SeabedSubstrateType codes and relocated/internal exports are pruned from engine modules", () => {
  assert.deepEqual({ ...SUBSTRATE_CODES }, { ...bathyMod.SeabedSubstrateType });

  for (const removed of [
    "SNELL_CRITICAL_ANGLE_RAD",
    "CARBONATE_COMPENSATION_DEPTH_M",
    "BATHYMETRY_SHELF_DEPTH_M",
    "SEAWATER_REFRACTIVE_INDEX",
    "evaluateSnellsWindowOptics",
    "evaluateSeabedSubstrateOptics",
    "evaluateBenthicMicroRelief",
    "evaluateShoreRefractionAndSwashOptics",
  ]) {
    assert.equal(bathyMod[removed], undefined);
  }

  for (const internalEnvConst of [
    "WIND_COMPONENT_RANGE_MPS",
    "PRESSURE_ANOMALY_MIN_HPA",
    "PRESSURE_ANOMALY_MAX_HPA",
    "PRESSURE_ANOMALY_RANGE_HPA",
    "TEMPERATURE_MIN_C",
    "TEMPERATURE_MAX_C",
    "TEMPERATURE_RANGE_C",
    "MAX_SIGNIFICANT_WAVE_HEIGHT_M",
    "MAX_BEAUFORT_SCALE",
  ]) {
    assert.equal(envMod[internalEnvConst], undefined);
  }
  assert.equal(envMod.WIND_COMPONENT_MIN_MPS, -60.0);
  assert.equal(envMod.WIND_COMPONENT_MAX_MPS, 60.0);
  assert.equal(envMod.STANDARD_MSLP_HPA, 1013.25);

  const snellZenith = evaluateSnellsWindowOptics(1.0);
  const snellTir = evaluateSnellsWindowOptics(0.45);
  assert.equal(snellZenith.isTotalInternalReflection, false);
  assert.ok(snellZenith.transmittanceToSky > 0.97);
  assert.equal(snellTir.isTotalInternalReflection, true);
  assert.equal(snellTir.transmittanceToSky, 0.0);

  const ooze = evaluateSeabedSubstrateOptics(3600.0, SUBSTRATE_CODES.SAND);
  const clay = evaluateSeabedSubstrateOptics(5200.0, SUBSTRATE_CODES.SAND);
  assert.equal(ooze.carbonateOozeFraction, 1.0);
  assert.equal(clay.carbonateOozeFraction, 0.0);
  assert.equal(CARBONATE_COMPENSATION_DEPTH_M, 4500.0);

  const closeRelief = evaluateBenthicMicroRelief(
    18.0,
    25.0,
    SUBSTRATE_CODES.CORAL_REEF,
    0.2,
    0.52,
    0.52,
  );
  const farRelief = evaluateBenthicMicroRelief(
    18.0,
    180.0,
    SUBSTRATE_CODES.CORAL_REEF,
    0.2,
    0.52,
    0.52,
  );
  assert.ok(closeRelief.coralVoronoiCellIntensity > 0.8);
  assert.equal(farRelief.coralVoronoiCellIntensity, 0.0);
  assert.equal(farRelief.distanceFade, 0.0);

  const surfZone = evaluateShoreRefractionAndSwashOptics(0.54, 1.2, 0.3, 0.5);
  assert.ok(surfZone.refractionAlignmentFactor > 0.8);
  assert.ok(surfZone.subsurfaceBubblePlumeIntensity > 0.5);
  const wetBeach = evaluateShoreRefractionAndSwashOptics(0.45, 1.2, 0.3, 0.5);
  assert.ok(wetBeach.wetSandFilmFactor > 0.6);
});

test("3. inertness mutants on all four functions in lib/water-optics-cpu-ref.mjs fail with ERR_ASSERTION", async () => {
  const checkSnell = (mod) => {
    const tir = mod.evaluateSnellsWindowOptics(0.45);
    assert.equal(tir.isTotalInternalReflection, true);
    assert.equal(tir.transmittanceToSky, 0.0);
  };
  checkSnell({ evaluateSnellsWindowOptics });
  const mSnell = await importMutated(cpuRefPath, [
    ["if (sin2ThetaT >= 1.0) {", "if (false && sin2ThetaT >= 1.0) {"],
  ]);
  await assert.rejects(async () => checkSnell(mSnell), {
    code: "ERR_ASSERTION",
  });

  const checkSubstrate = (mod) => {
    const shallow = mod.evaluateSeabedSubstrateOptics(
      3600.0,
      SUBSTRATE_CODES.ABYSSAL_SEDIMENT,
    );
    const deep = mod.evaluateSeabedSubstrateOptics(
      5200.0,
      SUBSTRATE_CODES.ABYSSAL_SEDIMENT,
    );
    assert.equal(shallow.carbonateOozeFraction, 1.0);
    assert.equal(deep.carbonateOozeFraction, 0.0);
    assert.ok(deep.albedo.r < shallow.albedo.r * 0.6);
  };
  checkSubstrate({ evaluateSeabedSubstrateOptics });
  const mSubstrate = await importMutated(cpuRefPath, [
    ["const ccdFactor = clamp(", "const ccdFactor = 1.0 + 0.0 * clamp("],
  ]);
  await assert.rejects(async () => checkSubstrate(mSubstrate), {
    code: "ERR_ASSERTION",
  });

  const checkRelief = (mod) => {
    const near = mod.evaluateBenthicMicroRelief(
      18.0,
      30.0,
      SUBSTRATE_CODES.CORAL_REEF,
      0.2,
      0.52,
      0.52,
    );
    const far = mod.evaluateBenthicMicroRelief(
      18.0,
      180.0,
      SUBSTRATE_CODES.CORAL_REEF,
      0.2,
      0.52,
      0.52,
    );
    assert.ok(near.coralVoronoiCellIntensity > 0.8);
    assert.equal(far.coralVoronoiCellIntensity, 0.0);
  };
  checkRelief({ evaluateBenthicMicroRelief });
  const mRelief = await importMutated(cpuRefPath, [
    ["const tFade = clamp(", "const tFade = 0.0 * clamp("],
  ]);
  await assert.rejects(async () => checkRelief(mRelief), {
    code: "ERR_ASSERTION",
  });

  const checkShore = (mod) => {
    const surf = mod.evaluateShoreRefractionAndSwashOptics(0.54, 1.2, 0.3, 0.5);
    assert.ok(surf.refractionAlignmentFactor > 0.8);
  };
  checkShore({ evaluateShoreRefractionAndSwashOptics });
  const mShore = await importMutated(cpuRefPath, [
    [
      "const refractionAlignmentFactor =",
      "const refractionAlignmentFactor = 0.0 *",
    ],
  ]);
  await assert.rejects(async () => checkShore(mShore), {
    code: "ERR_ASSERTION",
  });
});

test("4. shipped WGSL computePhoticSeafloorCaustics extinguishes below photic depth and kills depth-window mutant", async () => {
  const verifyCaustics = (wgsl) => {
    const { causticsFn } = compileUnderwaterWgsl(wgsl);
    const shallow = causticsFn(vec2(0.22, -0.18), 6.0, 0.85, 1.2, 35.0);
    const deep = causticsFn(vec2(0.22, -0.18), 80.0, 0.85, 1.2, 35.0);
    assert.ok(
      shallow.x > 0.01 && shallow.y > 0.01 && shallow.z > 0.01,
      "6 m photic seafloor must receive non-zero RGB caustics",
    );
    assert.equal(deep.x, 0.0);
    assert.equal(deep.y, 0.0);
    assert.equal(deep.z, 0.0);
  };

  verifyCaustics(underwaterVariantWgsl);

  const mutatedWgsl = underwaterVariantWgsl.replace(
    "1.0 - smoothstep(24.0, 55.0, waterDepth)",
    "1.0",
  );
  assert.notEqual(mutatedWgsl, underwaterVariantWgsl);
  await assert.rejects(async () => verifyCaustics(mutatedWgsl), {
    code: "ERR_ASSERTION",
  });
});

test("5. shipped WGSL Snell critical-cone 31-point rim sweep pins exact 9-point RGB dispersion band vs single-eta CPU model and kills TIR mutant", async () => {
  const evalSnellRim = (wgsl, cosThetaI) => {
    const { underwaterFn } = compileUnderwaterWgsl(wgsl, -10.0);
    const sinThetaI = Math.sqrt(Math.max(0.0, 1.0 - cosThetaI * cosThetaI));
    return underwaterFn(
      15.0,
      vec(0.0, 0.0, 1.0),
      vec(sinThetaI, 0.0, cosThetaI),
      vec(0.0, 0.0, -1.0),
      vec2(0.0, 0.0),
      vec2(0.0, 0.0),
      0.0,
      50.0,
    );
  };

  // Wide sweep outside the ~0.2 deg dispersion rim band: 100% TIR/transmission agreement.
  for (const cosThetaI of [
    0.05, 0.25, 0.45, 0.65, 0.68, 0.75, 0.85, 0.95, 1.0,
  ]) {
    const cpu = evaluateSnellsWindowOptics(cosThetaI);
    const wgslRgb = evalSnellRim(underwaterVariantWgsl, cosThetaI);
    const wgslZero = wgslRgb.x === 0 && wgslRgb.y === 0 && wgslRgb.z === 0;
    if (cosThetaI <= 0.65) {
      assert.equal(cpu.isTotalInternalReflection, true);
      assert.equal(wgslZero, true);
    } else if (cosThetaI <= 0.77) {
      assert.equal(cpu.isTotalInternalReflection, false);
      assert.equal(wgslZero, false);
    } else {
      // Near zenith (1.790244 * sin^2 < 0.68), rim dispersion fades to 0 while sky transmits.
      assert.equal(cpu.isTotalInternalReflection, false);
      assert.equal(wgslZero, true);
    }
  }

  // Exact 31-point critical-cone rim sweep: cosThetaI = 0.6550 .. 0.6700 step 0.0005.
  // WGSL per-channel critical cosines:
  //   Red   (n_R^2 = 1.771561): cos_crit_R ≈ 0.659944
  //   CPU   (eta^2 = 1.777777): cos_crit   ≈ 0.661438
  //   Green (n_G^2 = 1.779556): cos_crit_G ≈ 0.661876
  //   Blue  (n_B^2 = 1.790244): cos_crit_B ≈ 0.664401
  const rimDisagreements = [];
  for (let i = 0; i <= 30; i += 1) {
    const cosThetaI = Number((0.655 + i * 0.0005).toFixed(4));
    const cpu = evaluateSnellsWindowOptics(cosThetaI);
    const rgb = evalSnellRim(underwaterVariantWgsl, cosThetaI);
    const allChannelsOpen = rgb.x > 0 && rgb.y > 0 && rgb.z > 0;
    const allChannelsClosed = rgb.x === 0 && rgb.y === 0 && rgb.z === 0;

    if (cosThetaI <= 0.6595) {
      assert.equal(cpu.isTotalInternalReflection, true);
      assert.equal(allChannelsClosed, true);
    } else if (cosThetaI >= 0.6645) {
      assert.equal(cpu.isTotalInternalReflection, false);
      assert.equal(allChannelsOpen, true);
      assert.ok(
        rgb.z > rgb.y && rgb.y > rgb.x,
        `expected B > G > R prismatic rim dispersion at cos=${cosThetaI}`,
      );
    } else {
      rimDisagreements.push({
        cosThetaI,
        cpuTir: cpu.isTotalInternalReflection,
        rgb,
      });
    }
  }

  assert.equal(
    rimDisagreements.length,
    9,
    "expected exact 9-point (~0.2 deg) dispersion band in [0.6600, 0.6640]",
  );

  // Pin exact physics across the 9-point dispersion rim band:
  const at06600 = rimDisagreements[0];
  assert.equal(at06600.cosThetaI, 0.66);
  assert.equal(at06600.cpuTir, true);
  assert.ok(at06600.rgb.x > 0.01 && at06600.rgb.y === 0 && at06600.rgb.z === 0);

  const at06615 = rimDisagreements[3];
  assert.equal(at06615.cosThetaI, 0.6615);
  assert.equal(at06615.cpuTir, false);
  assert.ok(at06615.rgb.x > 0.01 && at06615.rgb.y === 0 && at06615.rgb.z === 0);

  const at06640 = rimDisagreements[8];
  assert.equal(at06640.cosThetaI, 0.664);
  assert.equal(at06640.cpuTir, false);
  assert.ok(
    at06640.rgb.x > 0.01 && at06640.rgb.y > 0.01 && at06640.rgb.z === 0,
  );

  // Kill WGSL blue-channel TIR cutoff mutant:
  const assertBlueCutInTir = (wgsl) => {
    const tir = evalSnellRim(wgsl, 0.655);
    assert.equal(
      tir.z,
      0.0,
      "blue rim dispersion must cut off to 0 inside TIR",
    );
  };
  assertBlueCutInTir(underwaterVariantWgsl);
  const mutatedTirWgsl = underwaterVariantWgsl.replace(
    "step(1.0, 1.790244 * sin2ThetaI)",
    "0.0",
  );
  assert.notEqual(mutatedTirWgsl, underwaterVariantWgsl);
  await assert.rejects(async () => assertBlueCutInTir(mutatedTirWgsl), {
    code: "ERR_ASSERTION",
  });
});

test("6. shipped WGSL CCD (3,600 m vs 5,200 m) grading tracks abyssal transition and kills Gabilgathol M4", async () => {
  const verifyCcdSweep = (wgsl) => {
    const { underwaterFn } = compileUnderwaterWgsl(wgsl, -2500.0);
    const evalDepth = (depthM) =>
      underwaterFn(
        depthM,
        vec(0.0, 0.0, 1.0),
        vec(1.0, 0.0, 0.0),
        vec(0.0, 0.0, -1.0),
        vec2(0.0, 0.0),
        vec2(0.0, 0.0),
        0.0,
        200.0,
      );

    const aboveCcd = evalDepth(3600.0);
    const midCcd = evalDepth(4500.0);
    const belowCcd = evalDepth(5200.0);

    // Isolated output is `-abyssalTint`, shifting from (-0.015, -0.025, -0.045) above 3,800 m
    // to (-0.055, -0.085, -0.125) below 5,000 m as carbonate ooze dissolves to abyssal clay.
    assert.ok(belowCcd.x < midCcd.x && midCcd.x < aboveCcd.x - 0.01);
    assert.ok(belowCcd.z < midCcd.z && midCcd.z < aboveCcd.z - 0.02);
    assert.ok(aboveCcd.z - belowCcd.z > 0.075);
  };

  verifyCcdSweep(underwaterVariantWgsl);

  // Gabilgathol M4: neutralize ccdTransition -> must fail with ERR_ASSERTION.
  const mutantM4 = underwaterVariantWgsl.replace(
    "let ccdTransition = smoothstep(3800.0, 5000.0, waterDepth);",
    "let ccdTransition = 0.0;",
  );
  assert.notEqual(mutantM4, underwaterVariantWgsl);
  await assert.rejects(async () => verifyCcdSweep(mutantM4), {
    code: "ERR_ASSERTION",
  });
});

test("7. shipped WGSL benthic micro-relief distance fade and Kelvin 19.47 deg stern V-wake kill inertness mutants", async () => {
  const verifyBenthicFade = (wgsl) => {
    const { underwaterFn } = compileUnderwaterWgsl(wgsl, -12.0);
    const sampleDelta = (distM) => {
      const textured = underwaterFn(
        18.0,
        vec(0.0, 0.0, 1.0),
        vec(1.0, 0.0, 0.0),
        vec(0.0, 0.0, -1.0),
        vec2(0.35, 0.25),
        vec2(0.35, 0.25),
        0.0,
        distM,
      );
      const flat = underwaterFn(
        18.0,
        vec(0.0, 0.0, 1.0),
        vec(1.0, 0.0, 0.0),
        vec(0.0, 0.0, -1.0),
        vec2(0.0, 0.0),
        vec2(0.0, 0.0),
        0.0,
        distM,
      );
      return textured.y - flat.y;
    };
    const close30m = sampleDelta(30.0);
    const mid120m = sampleDelta(120.0);
    const far180m = sampleDelta(180.0);
    assert.ok(close30m > 0.05, "30 m benthic micro-relief must be active");
    // 1 - smoothstep(45, 150, 120) = 0.198 of the close-range relief.
    assert.ok(
      mid120m > 0.0 && mid120m < close30m * 0.5,
      `120 m benthic micro-relief must be fading: ${mid120m} against ${close30m} at 30 m`,
    );
    assert.equal(far180m, 0.0, "180 m benthic micro-relief must fade to 0");
  };

  verifyBenthicFade(underwaterVariantWgsl);
  const mutatedBenthic = underwaterVariantWgsl.replace(
    "1.0 - smoothstep(45.0, 150.0, distance)",
    "1.0",
  );
  assert.notEqual(mutatedBenthic, underwaterVariantWgsl);
  await assert.rejects(async () => verifyBenthicFade(mutatedBenthic), {
    code: "ERR_ASSERTION",
  });

  const verifyKelvinWake = (wgsl) => {
    const { kelvinFn } = compileUnderwaterWgsl(wgsl, 10.0);
    // Emitter at (95, 165) heading (0.8, 0.6) at 10 m/s, length 42 m, beam 8.5 m.
    // Stern distance s = 200 m, lateral cusp offset r = 200 * 0.3535534 * 0.94 ≈ 66.47 m.
    const e0 = vec4(95.0, 165.0, 0.8, 0.6);
    const e1 = vec4(10.0, 42.0, 8.5, 1.0);
    const s = 200.0;
    const rCusp = s * 0.3535534 * 0.94;
    const sternCuspEnu = vec2(
      95.0 - 0.8 * s - 0.6 * rCusp,
      165.0 - 0.6 * s + 0.8 * rCusp,
    );
    const bowAheadEnu = vec2(95.0 + 0.8 * 60.0, 165.0 + 0.6 * 60.0);
    // Outside 19.47 deg cusp (armRatio ≈ 1.207 > 1.20, still inside early-exit r <= 96.75 m):
    const rOutsideWedge = 92.0;
    const outsideWedgeEnu = vec2(
      95.0 - 0.8 * s - 0.6 * rOutsideWedge,
      165.0 - 0.6 * s + 0.8 * rOutsideWedge,
    );

    const sternWake = kelvinFn(sternCuspEnu, e0, e1, 0.0, 1.0);
    const bowWake = kelvinFn(bowAheadEnu, e0, e1, 0.0, 1.0);
    const outsideWake = kelvinFn(outsideWedgeEnu, e0, e1, 0.0, 1.0);

    assert.ok(
      sternWake.y > 0.05,
      "Kelvin 19.47 deg stern cusp must produce foam",
    );
    assert.equal(bowWake.x, 0.0);
    assert.equal(bowWake.y, 0.0);
    assert.ok(
      outsideWake.y < sternWake.y * 0.08,
      "Kelvin cusp envelope must decay sharply outside the 19.47 deg wedge",
    );
  };

  verifyKelvinWake(underwaterVariantWgsl);
  const mutatedKelvin = underwaterVariantWgsl.replace(
    "1.0 - smoothstep(1.0, 1.20, armRatio)",
    "1.0",
  );
  assert.notEqual(mutatedKelvin, underwaterVariantWgsl);
  await assert.rejects(async () => verifyKelvinWake(mutatedKelvin), {
    code: "ERR_ASSERTION",
  });
});

test("8. BathymetryTensorMap defers survey construction at import and WMTSBathymetryTensorTileProvider holds a plain non-Proxy array", () => {
  const resolverUrl = pathToFileURL(
    path.join(here, "lib", "engine-ts-resolver.mjs"),
  ).href;
  const bathyUrl = pathToFileURL(bathyPath).href;
  const spyScript = `
    import assert from "node:assert/strict";
    const { enableEngineTsResolution } = await import(${JSON.stringify(resolverUrl)});
    enableEngineTsResolution();
    const realMax = Math.max;
    let calls = 0;
    Math.max = (...args) => {
      calls += 1;
      return realMax(...args);
    };
    const mod = await import(${JSON.stringify(bathyUrl)});
    const importCalls = calls;
    const len = mod.GLOBAL_WMTS_BATHYMETRY_SURVEYS.length;
    const accessCalls = calls - importCalls;
    const secondBefore = calls;
    const direct = mod.getGlobalWmtsBathymetrySurveys();
    const cachedCalls = calls - secondBefore;
    Math.max = realMax;
    console.log(JSON.stringify({ importCalls, accessCalls, cachedCalls, len, directLen: direct.length }));
  `;
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", spyScript],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(
    res.status,
    0,
    `laziness spy subprocess failed: ${res.stderr}\n${res.stdout}`,
  );
  const stats = JSON.parse(res.stdout.trim());
  assert.equal(
    stats.importCalls,
    0,
    "0 createSurveyPatch Math.max calls may run when importing BathymetryTensorMap.ts",
  );
  assert.ok(
    stats.accessCalls >= 94,
    `expected >= 94 Math.max calls across 47 lazy survey patches, got ${stats.accessCalls}`,
  );
  assert.equal(stats.cachedCalls, 0, "second catalog access must be memoized");
  assert.equal(stats.len, 47);
  assert.equal(stats.directLen, 47);

  const directSurveys = bathyMod.getGlobalWmtsBathymetrySurveys();
  assert.equal(util.types.isProxy(directSurveys), false);
  const provider = new bathyMod.WMTSBathymetryTensorTileProvider({
    tileSize: 8,
  });
  assert.equal(util.types.isProxy(provider._surveys), false);
  assert.equal(provider._surveys, directSurveys);
});

test("9. esbuild tree-shakes the 47-patch WMTS survey catalog from live engine imports and kills eager-catalog mutant M5", async () => {
  const liveSyms = [
    "parseBundledBathymetryTensor",
    "setGlobalBundledBathymetryTensor",
    "evaluateUnderwaterVerticalProfile",
    "evaluateWaterlineMeniscusAndWetness",
    "evaluatePolarSeaIceAndGlacialOptics",
    "evaluateKelvinWakeAndBuoyancyQuery",
    "evaluateCase2BioOpticalIOP",
    "evaluateFetchLimitedWaveSpectrum",
    "getGlobalBundledBathymetryTensor",
    "wmtsCoordAtLonLat",
    "wmtsTileRectangle",
    "buildProceduralBathymetryTensor",
  ].join(", ");
  const entryContents = `import { ${liveSyms} } from "./packages/engine/Source/Scene/BathymetryTensorMap.ts";\nexport const live = [${liveSyms}];\n`;

  const bundleLiveImports = async (plugins = []) => {
    const built = await esbuild.build({
      stdin: {
        contents: entryContents,
        resolveDir: root,
        loader: "ts",
      },
      bundle: true,
      minify: true,
      format: "esm",
      write: false,
      plugins,
    });
    const text = built.outputFiles[0].text;
    assert.equal(
      text.includes("volcanic-fringing-reef-01"),
      false,
      "WMTS synthetic survey catalog must be tree-shaken from live engine imports",
    );
    return text;
  };

  const cleanBundle = await bundleLiveImports();
  assert.ok(Buffer.byteLength(cleanBundle, "utf8") < 15000);

  // Mutant M5: eagerly evaluate and retain getGlobalWmtsBathymetrySurveys() at module top level.
  const fs = (await import("node:fs")).default;
  const realBathySource = fs.readFileSync(bathyPath, "utf8");
  const eagerPlugin = {
    name: "mutant-m5-eager-surveys",
    setup(build) {
      build.onLoad({ filter: /BathymetryTensorMap\.ts$/ }, () => ({
        contents: `${realBathySource}\nglobalThis.__eagerWmtsSurveys = getGlobalWmtsBathymetrySurveys();\n`,
        loader: "ts",
      }));
    },
  };

  await assert.rejects(async () => bundleLiveImports([eagerPlugin]), {
    code: "ERR_ASSERTION",
  });
});

test("10. GLOBAL_WMTS_BATHYMETRY_SURVEYS behaves as a 47-element array: keys, for-in, assign, length descriptor, deep equality and inspect", () => {
  const resolverUrl = pathToFileURL(
    path.join(here, "lib", "engine-ts-resolver.mjs"),
  ).href;
  const bathyUrl = pathToFileURL(bathyPath).href;
  const inspectScript = `
    import util from "node:util";
    const { enableEngineTsResolution } = await import(${JSON.stringify(resolverUrl)});
    enableEngineTsResolution();
    const realMax = Math.max;
    let calls = 0;
    Math.max = (...args) => {
      calls += 1;
      return realMax(...args);
    };
    const mod = await import(${JSON.stringify(bathyUrl)});
    const importCalls = calls;
    const text = util.inspect(mod.GLOBAL_WMTS_BATHYMETRY_SURVEYS);
    Math.max = realMax;
    console.log(JSON.stringify({
      importCalls,
      hasId: text.includes("volcanic-fringing-reef-01"),
    }));
  `;
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", inspectScript],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(
    res.status,
    0,
    `inspect subprocess failed: ${res.stderr}\n${res.stdout}`,
  );
  const stats = JSON.parse(res.stdout.trim());
  assert.equal(stats.importCalls, 0, "importing must build no catalogue");
  assert.equal(
    stats.hasId,
    true,
    "an untouched view must inspect as the catalogue",
  );

  const x = bathyMod.GLOBAL_WMTS_BATHYMETRY_SURVEYS;
  const plain = [...bathyMod.getGlobalWmtsBathymetrySurveys()];
  const expectedKeys = Array.from({ length: 47 }, (_, i) => String(i));

  assert.equal(Array.isArray(x), true);
  assert.equal(x.length, 47);
  assert.doesNotThrow(() => Object.keys(x));
  assert.deepEqual(Object.keys(x), expectedKeys);
  assert.doesNotThrow(() => Object.entries(x));
  assert.equal(Object.entries(x).length, 47);

  let forInCount = 0;
  assert.doesNotThrow(() => {
    // An unfiltered for-in on purpose: it must see exactly the 47 indices a
    // plain array shows.
    // eslint-disable-next-line guard-for-in
    for (const _key in x) {
      forInCount += 1;
    }
  });
  assert.equal(forInCount, 47);

  assert.doesNotThrow(() => Object.assign({}, x));
  assert.equal(Object.keys(Object.assign({}, x)).length, 47);
  assert.doesNotThrow(() => Object.getOwnPropertyDescriptor(x, "length"));
  assert.equal(Object.getOwnPropertyDescriptor(x, "length").value, 47);

  assert.deepStrictEqual(x, plain);
  assert.deepStrictEqual([...x], plain);
  assert.equal(x[0], plain[0]);
  assert.equal(JSON.stringify(x), JSON.stringify(plain));
  assert.ok(util.inspect(x).includes("volcanic-fringing-reef-01"));
});
