// atmosphere-ocean-coupling.spec.mjs — pure-Node behavioral certification for C13 1440x721 synoptic wind/gust/fetch/rain-damping ocean coupling, dynamic 4x4 octahedral cloud-sky reflection probe, C11-163 Slice 2 procedural nocturnal star-field glint splat, and C11-163 Slice 3 S5a RTE Beer-Lambert cloud-shadow gating across OceanSurface and GlobeTerrain (ENHANCED_OCEAN).
// @purpose Executes SynopticOceanCoupler, GlobeWaterOcean, OceanSurfacePrimitive, WebGPUOceanRenderer, WebGPUOceanDrawUniforms, OceanSurface.wgsl, and GlobeTerrain.wgsl out of shipped source, validates WGSL variants through Naga + derivative uniformity, and kills 8 adversarial inertness mutants with AssertionError.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { bundle, mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
} from "./lib/ocean-fft-device-harness.mjs";
import { analyze as analyzeDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import {
  compileFunction,
  mat4,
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
const Ellipsoid = (await import(`../../packages/core/Source/Ellipsoid.js`))
  .default;
const GlobeWaterOcean = (await import(`${ENG}/Scene/GlobeWaterOcean.js`))
  .default;
const OceanSurfacePrimitive = (
  await import(`${ENG}/Scene/OceanSurfacePrimitive.js`)
).default;
const liveCoupler = await import(`${ENG}/Scene/SynopticOceanCoupler.ts`);
const tensorMod = await import(
  `${ENG}/Scene/Weather/EnvironmentalTensorMap.ts`
);
const { SynopticWeatherSource } = await import(
  `${ENG}/Scene/Weather/SynopticWeatherSource.ts`
);
const { WEATHER_MAP_TEX_HEIGHT, WEATHER_MAP_TEX_WIDTH } = await import(
  `${ENG}/Scene/Weather/WeatherMapSeam.ts`
);
const { WeatherProvider } = await import(
  `${ENG}/Scene/Weather/WeatherProvider.ts`
);
const cloudShadowMod = await import(
  `${ENG}/Renderer/WebGPU/WebGPUCloudShadowFrame.ts`
);

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const COUPLER_PATH = path.join(
  ROOT,
  "packages/engine/Source/Scene/SynopticOceanCoupler.ts",
);
const COUPLER_SRC = fs
  .readFileSync(COUPLER_PATH, "utf8")
  .replace(/\r\n/g, "\n");
const DRAW_UNIFORMS_PATH = path.join(
  ROOT,
  "packages/engine/Source/Renderer/WebGPU/WebGPUOceanDrawUniforms.ts",
);
// The ocean's atmosphere block (cloud-shadow projection, shadow mode, sky
// probe) is packed by this module, which WebGPUOceanDrawUniforms.ts re-exports.
const ATMO_UNIFORMS_PATH = path.join(
  ROOT,
  "packages/engine/Source/Renderer/WebGPU/WebGPUOceanAtmosphereUniforms.ts",
);
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

const WGSL_SURFACE = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
const WGSL_GLOBE = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
const DEG_TO_RAD = Math.PI / 180.0;

let nagaReady = false;
before(async () => {
  if (!nagaReady) {
    await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
    nagaReady = true;
  }
});

function mutation(suffix, from, to) {
  let applied = 0;
  const transform = (file, text) => {
    if (!file.endsWith(suffix)) return text;
    const parts = text.replace(/\r\n/g, "\n").split(from);
    assert.equal(parts.length, 2, `mutation anchor in ${suffix}: ${from}`);
    applied += 1;
    return parts.join(to);
  };
  transform.applied = () => applied;
  return transform;
}

async function loadMutatedCoupler(from, to, label) {
  return bundle({
    path: COUPLER_PATH,
    source: COUPLER_SRC,
    real: ["WeatherMapSeam", "EnvironmentalTensorMap", "WeatherTypes"],
    mutate: (src) => src.replace(from, to),
    label,
  });
}

function angleDeltaRad(a, b) {
  const d = (a - b) % (2.0 * Math.PI);
  return d > Math.PI ? d - 2.0 * Math.PI : d < -Math.PI ? d + 2.0 * Math.PI : d;
}

function buildGlobalSynopticTensorFixture() {
  const w = WEATHER_MAP_TEX_WIDTH;
  const h = WEATHER_MAP_TEX_HEIGHT;
  const atmosphericBytes = new Uint8Array(w * h * 4);
  const marineBytes = new Uint8Array(w * h * 4);

  const evalCyclone = (lon, lat, centerLon, centerLat) => {
    const dLon = angleDeltaRad(lon, centerLon) * Math.cos(centerLat);
    const dLat = lat - centerLat;
    const distRad = Math.hypot(dLon, dLat);
    const core = Math.exp(-(distRad * distRad) / (0.045 * 0.045));
    if (core < 1.0e-4) return null;
    const az = Math.atan2(dLat, dLon);
    const tang = 28.0 * core;
    return {
      u: -Math.sin(az) * tang,
      v: Math.cos(az) * tang,
      p: 1013.25 - 48.0 * core,
      cov: Math.min(1.0, 0.15 + 0.85 * core),
      rain: Math.min(1.0, Math.max(0.0, (core - 0.18) / 0.72)),
    };
  };

  for (let y = 0; y < h; y++) {
    const lat = 0.5 * Math.PI - (y / (h - 1)) * Math.PI;
    for (let x = 0; x < w; x++) {
      const lon = -Math.PI + (x / w) * (2.0 * Math.PI);
      let u = 4.0;
      let v = 0.5;
      let p = 1022.0;
      let cov = 0.06;
      let rain = 0.0;
      const cA = evalCyclone(lon, lat, -60.0 * DEG_TO_RAD, 20.0 * DEG_TO_RAD);
      const cB = evalCyclone(lon, lat, 178.6 * DEG_TO_RAD, 20.0 * DEG_TO_RAD);
      const cyc = cA && (!cB || cA.p < cB.p) ? cA : cB;
      if (cyc) {
        ({ u, v, p, cov, rain } = cyc);
      } else if (Math.abs(lat) > 84.0 * DEG_TO_RAD) {
        u = -7.5 * Math.sin(lon);
        v = -7.5 * Math.sin(lat) * Math.cos(lon);
        p = 1008.0;
        cov = 0.35;
      }
      const spd = Math.hypot(u, v);
      const wEnc = tensorMod.encodeWindVector(u, v);
      const idx = (y * w + x) * 4;
      atmosphericBytes[idx] = wEnc.r;
      atmosphericBytes[idx + 1] = wEnc.g;
      atmosphericBytes[idx + 2] = tensorMod.encodePressureAnomaly(p - 1013.25);
      atmosphericBytes[idx + 3] = tensorMod.encodeTemperature(22.0);
      marineBytes[idx] = Math.round(cov * 255.0);
      marineBytes[idx + 1] = tensorMod.encodeBeaufortScale(
        Math.min(12.0, spd / 2.5),
      );
      marineBytes[idx + 2] = tensorMod.encodeSignificantWaveHeight(
        Math.min(18.0, 0.02 * spd * spd),
      );
      marineBytes[idx + 3] = Math.round(rain * 255.0);
    }
  }
  return { width: w, height: h, atmosphericBytes, marineBytes };
}

const GLOBAL_TENSOR_FIXTURE = buildGlobalSynopticTensorFixture();

function makeRainSample(precipitationRate, cloudCoverage) {
  return {
    windU: 10,
    windV: 0,
    windSpeed: 10,
    windHeadingRad: 0,
    pressureHpa: 1008,
    stormSurgeMeters: 0.05,
    temperatureC: 24,
    cloudCoverage,
    beaufortScale: 5,
    significantWaveHeightM: 2.0,
    precipitationRate,
  };
}

function assertSynopticWindGustAndRainCoupling(couplerMod) {
  const { evaluateSynopticOceanState } = couplerMod;
  const sampleDeg = (lonDeg, latDeg) =>
    evaluateSynopticOceanState(
      GLOBAL_TENSOR_FIXTURE,
      lonDeg * DEG_TO_RAD,
      latDeg * DEG_TO_RAD,
    );
  const calm = sampleDeg(-30.0, 25.0);
  const storm = sampleDeg(-58.6, 20.0);
  assert.ok(storm.windSpeed > calm.windSpeed * 3.5 && storm.windSpeed > 16.0);
  assert.ok(storm.gustVariance > 0.45 && calm.gustVariance < 0.05);
  assert.ok(
    storm.effectiveDirectionalSpreadExponent < 8.4 &&
      calm.effectiveDirectionalSpreadExponent > 11.5 &&
      storm.effectiveDirectionalSpreadExponent <
        calm.effectiveDirectionalSpreadExponent - 3.0,
  );
  assert.ok(storm.gustFoamMultiplier > 1.35 && calm.gustFoamMultiplier < 1.05);
  assert.ok(
    storm.jonswapGamma > calm.jonswapGamma + 0.6 &&
      storm.stormSurgeMeters > calm.stormSurgeMeters + 0.25,
  );

  const [rain0, rainMid, rainHeavy] = [
    [0.0, 0.3],
    [0.4, 0.75],
    [0.9, 0.96],
  ].map(([r, c]) => evaluateSynopticOceanState(makeRainSample(r, c), 0.0, 0.0));
  assert.equal(rain0.smallWaveMultiplier, 1.0);
  assert.ok(
    rain0.smallWaveMultiplier > rainMid.smallWaveMultiplier &&
      rainMid.smallWaveMultiplier > rainHeavy.smallWaveMultiplier &&
      rainHeavy.smallWaveMultiplier >= 0.18 &&
      rainHeavy.smallWaveMultiplier < 0.25,
  );
  assert.ok(
    rain0.rainSurfaceRoughnessBoost === 0.0 &&
      rainMid.rainSurfaceRoughnessBoost > 0.03 &&
      rainHeavy.rainSurfaceRoughnessBoost > rainMid.rainSurfaceRoughnessBoost &&
      rainHeavy.rainSurfaceRoughnessBoost <= 0.08,
  );

  const twinInterior = sampleDeg(-58.725, 20.0);
  const seamWest = sampleDeg(-179.875, 20.0);
  const seamEast = sampleDeg(179.875, 20.0);
  const seamWrap = sampleDeg(539.875, 20.0);
  assert.ok(
    Math.abs(seamEast.windSpeed - seamWrap.windSpeed) < 1.0e-9 &&
      Math.abs(seamEast.gustVariance - seamWrap.gustVariance) < 1.0e-9,
  );
  assert.ok(
    Math.abs(
      seamEast.pressureGradientHpaPer100Km -
        twinInterior.pressureGradientHpaPer100Km,
    ) < 0.35 &&
      Math.abs(seamWest.pressureHpa - seamEast.pressureHpa) < 6.0 &&
      seamEast.pressureGradientHpaPer100Km > 8.0 &&
      seamWest.pressureGradientHpaPer100Km > 8.0,
  );

  for (const degLat of [-89.8, 89.8, 94.0]) {
    const pole = sampleDeg(45.0, degLat);
    assert.ok(
      Number.isFinite(pole.windSpeed) &&
        Number.isFinite(pole.gustVariance) &&
        Number.isFinite(pole.effectiveDirectionalSpreadExponent) &&
        Math.abs(Math.hypot(pole.windDirX, pole.windDirZ) - 1.0) < 1.0e-6,
    );
  }
}

test("Suite 1: C13 1440x721 synoptic wind, barometric gust variance, fetch/gamma, rain capillary damping, antimeridian/polar seam, and GlobeWaterOcean/OceanSurfacePrimitive wiring", async () => {
  assertSynopticWindGustAndRainCoupling(liveCoupler);

  const synopticSrc = new SynopticWeatherSource(11, 180, 91);
  const weatherField = await synopticSrc.fetchField({
    time: new Date(Date.UTC(2026, 10, 7, 12, 0, 0)),
  });
  const fromField = liveCoupler.evaluateSynopticOceanState(
    weatherField,
    -40.0 * DEG_TO_RAD,
    35.0 * DEG_TO_RAD,
  );
  assert.ok(
    fromField.windSpeed > 0.1 &&
      fromField.jonswapFetchMeters >= 25000.0 &&
      fromField.smallWaveMultiplier <= 1.0,
  );

  const provider = new WeatherProvider({
    getCapabilities: () => synopticSrc.getCapabilities(),
    fetchField: () => Promise.resolve(weatherField),
  });
  const ready = new Promise((r) => provider.changed.addEventListener(r));
  assert.equal(provider.getPackedTexture(1440, 721), null);
  await ready;
  assert.ok(provider.getEnvironmentalTensors());
  const fromProvider = liveCoupler.evaluateSynopticOceanState(
    provider,
    -40.0 * DEG_TO_RAD,
    35.0 * DEG_TO_RAD,
  );
  assert.ok(
    Math.abs(fromProvider.windSpeed - fromField.windSpeed) < 0.6 &&
      fromProvider.windSpeed > 0.1,
  );

  const prim = new OceanSurfacePrimitive({
    anchorPosition: Cartesian3.fromDegrees(-58.6, 20.0, 0.0),
    windSpeed: 9.5,
    smallWave: 1.0,
  });
  prim._paramsDirty = false;
  prim.update({
    mode: 3,
    context: {
      isWebGPU: true,
      getFeatureRenderer: () => ({ update() {} }),
      uniformState: { sunDirectionWC: new Cartesian3(0, 0, 1) },
    },
    camera: { positionWC: Cartesian3.fromDegrees(-58.6, 20.0, 120.0) },
  });
  assert.equal(prim.windSpeed, 9.5);
  assert.equal(prim._paramsDirty, false);

  const oceanFacade = new GlobeWaterOcean(
    { primitives: { add() {}, remove: (p) => p.destroy() } },
    { ellipsoid: Ellipsoid.WGS84 },
  );
  oceanFacade.verticalDatum = 0;
  oceanFacade.enabled = true;
  oceanFacade._primitive._paramsDirty = false;
  const applied = oceanFacade.applySynopticWeather(
    GLOBAL_TENSOR_FIXTURE,
    -58.6 * DEG_TO_RAD,
    20.0 * DEG_TO_RAD,
  );
  assert.ok(applied && applied.windSpeed > 16.0);
  assert.equal(oceanFacade._primitive._paramsDirty, true);
  assert.ok(
    oceanFacade.smallWave < 1.0 &&
      Math.abs(oceanFacade.smallWave - applied.smallWaveMultiplier) < 1.0e-6,
  );
  assert.equal(oceanFacade.synopticState, applied);
  oceanFacade.enabled = false;
});

function assertOctSkyProbeRoundTripAndRadiometry(
  couplerMod,
  surfaceSrc = WGSL_SURFACE,
) {
  const {
    decodeOctahedralUV,
    encodeOctahedralDir,
    evaluateDynamicCloudSkyOctProbe,
  } = couplerMod;

  for (const [rx, ry, rz] of [
    [0, 0, 1],
    [1, 0, 0.25],
    [-0.6, 0.7, 0.38],
    [0.4, -0.8, 0.45],
    [-0.5, -0.5, -0.7071],
  ]) {
    const len = Math.hypot(rx, ry, rz);
    const unit = { x: rx / len, y: ry / len, z: rz / len };
    const uv = encodeOctahedralDir(unit);
    assert.ok(uv.x >= -1.0 && uv.x <= 1.0 && uv.y >= -1.0 && uv.y <= 1.0);
    const dec = decodeOctahedralUV(uv);
    assert.ok(
      Math.abs(1.0 - (unit.x * dec.x + unit.y * dec.y + unit.z * dec.z)) <
        1.0e-10,
    );
  }

  const probeAt = (cov, rain, extra = {}) =>
    evaluateDynamicCloudSkyOctProbe({
      sunSinAltitude: 0.82,
      sunEast: 0.57,
      sunNorth: 0.0,
      cloudCoverage: cov,
      precipitationRate: rain,
      ...extra,
    });
  const clearNoon = probeAt(0.0, 0.0);
  const brokenClouds = probeAt(0.5, 0.15);
  const stormOvercast = probeAt(0.95, 0.85);
  const disabledProbe = probeAt(0.5, 0.0, { enabled: false });
  const twilightProbe = probeAt(0.15, 0.0, {
    sunSinAltitude: 0.02,
    sunEast: 0.999,
  });

  assert.equal(disabledProbe.blendWeight, 0.0);
  assert.ok(
    clearNoon.cloudTransmittance > brokenClouds.cloudTransmittance &&
      brokenClouds.cloudTransmittance > stormOvercast.cloudTransmittance,
  );
  assert.ok(
    clearNoon.zenithTint[2] > brokenClouds.zenithTint[2] &&
      brokenClouds.zenithTint[2] > stormOvercast.zenithTint[2],
  );
  assert.ok(
    twilightProbe.horizonTint[0] / twilightProbe.horizonTint[2] >
      clearNoon.horizonTint[0] / clearNoon.horizonTint[2],
  );

  const cleanSurface = stripComments(preprocess(surfaceSrc, 0, 0));
  const rowVec = (w, i) => vec4(w[i], w[i + 1], w[i + 2], w[i + 3]);
  const evalWgslProbe = (p) =>
    compileFunction(cleanSurface, "sampleOceanOctSkyProbe", {
      oceanAtmo: {
        octSkyRow0: rowVec(p.weights, 0),
        octSkyRow1: rowVec(p.weights, 4),
        octSkyRow2: rowVec(p.weights, 8),
        octSkyRow3: rowVec(p.weights, 12),
        octSkyZenithTint: vec4(
          p.zenithTint[0],
          p.zenithTint[1],
          p.zenithTint[2],
          p.blendWeight,
        ),
        octSkyHorizonTint: vec4(
          p.horizonTint[0],
          p.horizonTint[1],
          p.horizonTint[2],
          p.cloudCoverage,
        ),
      },
    });

  const e = vec(1, 0, 0);
  const n = vec(0, 1, 0);
  const u = vec(0, 0, 1);
  assert.deepEqual(evalWgslProbe(disabledProbe)(u, e, n, u), vec4(0, 0, 0, 0));
  const sunClear = evalWgslProbe(clearNoon)(vec(0.57, 0.0, 0.82), e, n, u);
  const antiClear = evalWgslProbe(clearNoon)(vec(-0.57, 0.0, 0.82), e, n, u);
  const sunStorm = evalWgslProbe(stormOvercast)(vec(0.57, 0.0, 0.82), e, n, u);
  assert.ok(sunClear.z > antiClear.z && sunClear.z > sunStorm.z);
}

test("Suite 2: Dynamic 4x4 octahedral cloud-sky reflection probe round-trip & WGSL radiometry", () => {
  assertOctSkyProbeRoundTripAndRadiometry(liveCoupler);
});

function assertNocturnalStarGlintRadiometry(
  couplerMod,
  surfaceSrc = WGSL_SURFACE,
  globeSrc = WGSL_GLOBE,
) {
  const { resolveNocturnalStarGlintControl } = couplerMod;
  const starCtrl = (overrides = {}) =>
    resolveNocturnalStarGlintControl({
      celestialReflection: true,
      sunSinAltitude: -0.32,
      cloudCoverage: 0.0,
      cloudTransmittance: 1.0,
      baseRoughness: 0.03,
      windSpeed: 2.0,
      ...overrides,
    });

  const offCtrl = starCtrl({ celestialReflection: false });
  assert.equal(offCtrl.intensity, 0.0);
  assert.equal(offCtrl.siderealPhaseRad, 0.0);
  assert.equal(starCtrl({ sunSinAltitude: 0.25 }).intensity, 0.0);

  const glassy = starCtrl({
    julianDate: { dayNumber: 2461352, secondsOfDay: 7200 },
  });
  const breezy = starCtrl({ windSpeed: 12.0 });
  const stormy = starCtrl({
    baseRoughness: 0.06,
    windSpeed: 24.0,
    gustVariance: 0.9,
  });
  const overcast = starCtrl({ cloudCoverage: 0.92, cloudTransmittance: 0.15 });
  assert.ok(
    glassy.intensity > 0.85 &&
      glassy.intensity > breezy.intensity &&
      breezy.intensity > stormy.intensity &&
      stormy.intensity === 0.0 &&
      overcast.intensity < glassy.intensity * 0.05,
  );
  assert.ok(
    glassy.siderealPhaseRad > 0.0 && glassy.siderealPhaseRad < 2.0 * Math.PI,
  );

  const cleanSurface = stripComments(preprocess(surfaceSrc, 0, 0));
  const oceanStarFn = compileFunction(
    cleanSurface,
    "evaluateNocturnalStarGlint",
    {
      ...readConstants(cleanSurface),
      __functions: { sin: Math.sin, cos: Math.cos },
    },
  );
  const cleanGlobe = stripComments(
    preprocess(globeSrc, 0, ShaderDefineHi.ENHANCED_OCEAN),
  );
  const globeStarFn = compileFunction(
    cleanGlobe,
    "evaluateEnhancedGlobeStarGlint",
    { __functions: { sin: Math.sin, cos: Math.cos } },
  );

  let brightDir = null;
  let darkDir = null;
  for (let iy = 0; iy < 34 && (!brightDir || !darkDir); iy++) {
    for (let ix = 0; ix < 34 && (!brightDir || !darkDir); ix++) {
      const f = (a, b) => {
        const s = Math.sin(ix * a + iy * b) * 43758.5453;
        return s - Math.floor(s);
      };
      const h1 = f(127.1, 311.7);
      const ox = ((ix + 0.22 + 0.56 * f(269.5, 183.3)) / 34.0) * 2.0 - 1.0;
      const oy = ((iy + 0.22 + 0.56 * f(419.2, 371.9)) / 34.0) * 2.0 - 1.0;
      const sz = 1.0 - Math.abs(ox) - Math.abs(oy);
      if (sz <= 0.35) continue;
      const len = Math.hypot(ox, oy, sz);
      const d = vec(ox / len, oy / len, sz / len);
      if (h1 > 0.92 && !brightDir) brightDir = d;
      else if (h1 < 0.35 && !darkDir) darkDir = d;
    }
  }
  assert.ok(brightDir && darkDir);

  const up = vec(0, 0, 1);
  const lum = (c) => 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z;
  for (const fn of [oceanStarFn, globeStarFn]) {
    assert.deepEqual(fn(brightDir, up, up, up, 0.025, 0.0, 0.0), vec(0, 0, 0));
    assert.deepEqual(fn(darkDir, up, up, up, 0.025, 1.0, 0.0), vec(0, 0, 0));
    const calmHit = fn(brightDir, up, up, up, 0.025, 1.0, 0.0);
    const modHit = fn(brightDir, up, up, up, 0.11, 1.0, 0.0);
    const roughHit = fn(brightDir, up, up, up, 0.25, 1.0, 0.0);
    const shadowed = fn(brightDir, up, up, up, 0.025, 0.05, 0.0);
    const shifted = fn(brightDir, up, up, up, 0.025, 1.0, 0.35);
    assert.ok(
      lum(calmHit) > 0.4 &&
        lum(calmHit) > lum(modHit) &&
        lum(modHit) > 0.0 &&
        lum(roughHit) === 0.0,
    );
    assert.ok(Math.abs(lum(shadowed) - lum(calmHit) * 0.05) < 1.0e-6);
    assert.ok(lum(shifted) < lum(calmHit) * 0.01);
  }
}

test("Suite 3: C11-163 Slice 2 procedural nocturnal star-field glint radiometry on OceanSurface and GlobeTerrain", () => {
  assertNocturnalStarGlintRadiometry(liveCoupler);
});

async function assertCloudShadowS5aAndSubsurfaceMonotonicity({
  drawTransform,
  surfaceSrc = WGSL_SURFACE,
  globeSrc = WGSL_GLOBE,
} = {}) {
  const readLfText = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
  const drawTxt = readLfText(DRAW_UNIFORMS_PATH);
  const atmoTxt = readLfText(ATMO_UNIFORMS_PATH);
  assert.ok(
    atmoTxt.includes("writeCloudShadowViewProjectionRelativeToEye(") &&
      !atmoTxt.includes("writeCloudShadowViewProjection(") &&
      !drawTxt.includes("writeCloudShadowViewProjection("),
  );

  const api = await loadOceanRenderer(
    drawTransform ? { transform: drawTransform } : {},
  );
  const { device, log } = createRecordingDevice();
  const camPos = Cartesian3.fromDegrees(-77.5, 24.5, 65.0);
  const sunDir = Cartesian3.normalize(
    new Cartesian3(0.35, -0.55, 0.75),
    new Cartesian3(),
  );
  const shadowFrame = cloudShadowMod.createCloudShadowFrame();
  assert.equal(
    cloudShadowMod.computeCloudShadowFrame(
      shadowFrame,
      camPos.x,
      camPos.y,
      camPos.z,
      sunDir.x,
      sunDir.y,
      sunDir.z,
      24000.0,
      cloudShadowMod.CLOUD_SHADOW_WGS84_A,
      cloudShadowMod.CLOUD_SHADOW_WGS84_B,
    ),
    true,
  );
  const customShadowView = { kind: "view", label: "LiveCloudShadowView" };

  const prim = new OceanSurfacePrimitive({
    anchorPosition: Cartesian3.fromDegrees(-77.5, 24.5, 0.0),
    celestialReflection: true,
  });
  prim.applySynopticWeather(
    GLOBAL_TENSOR_FIXTURE,
    -77.5 * DEG_TO_RAD,
    24.5 * DEG_TO_RAD,
  );

  let fsObj = null;
  for (const frameNumber of [1, 2]) {
    log.beginFrame(frameNumber);
    fsObj = makeOceanFrameState(device, {
      frameNumber,
      seconds: 12.0 + frameNumber,
    });
    fsObj.context.isWebGPU = true;
    fsObj.context.getFeatureRenderer = () => ({
      update: (p, fs) => api.updateWebGPUOcean(p, fs),
    });
    fsObj.context.uniformState.cameraPosition = camPos;
    fsObj.context.uniformState.sunDirectionWC = sunDir;
    fsObj.camera = { positionWC: camPos };
    fsObj.mode = 3;
    fsObj.context._cloudCache = {
      shadowActive: true,
      shadowCascadeActive: false,
      shadowView: customShadowView,
      shadowFrame,
      shadowAbsorption: 0.12,
      shadowStrength: 1.0,
    };
    prim.update(fsObj);
    await new Promise((done) => setImmediate(done));
  }
  assert.equal(fsObj.commandList.length, 1);

  const resolvedBG = fsObj.commandList[0].bindGroupResolvers[0]();
  const entry9 = resolvedBG.descriptor.entries.find((e) => e.binding === 9);
  const entry10 = resolvedBG.descriptor.entries.find((e) => e.binding === 10);
  // 52 floats: main's 48 (cloud-shadow matrix and params, star/rain, the
  // oct sky probe) with `hdrControl: vec4<f32>` appended at byte 192.
  assert.ok(
    entry9 && entry9.resource.offset === 512 && entry9.resource.size === 208,
  );
  assert.equal(entry10.resource, customShadowView);
  assert.equal(
    log.liveBuffers().length,
    31,
    '31 live GPU buffers: the merge loop\'s 26, the two downsample parameter buffers, the Stockham layer-parameter buffer, "Ocean hydro-flow disabled placeholder (80 B)" and "Ocean toroidal clipmap UBO (192 B)"',
  );

  const atmoFloats = new Float32Array(
    entry9.resource.buffer.bytes.buffer,
    entry9.resource.buffer.bytes.byteOffset + 512,
    52,
  );
  assert.deepEqual(
    Array.from(atmoFloats.slice(48, 52)),
    [0, 0, 0, 0],
    "hdrControl is zero with no linear-HDR ocean and no enhanced handover",
  );
  assert.equal(atmoFloats[16], 1.0);
  assert.ok(atmoFloats[43] > 0.3);
  const synProbe = prim._octSkyProbe;
  assert.deepEqual(
    Array.from(atmoFloats.slice(24, 40)),
    Array.from(synProbe.weights.slice(0, 16), (w) => Math.fround(w)),
    "ad[24..39] carry the synoptic oct sky probe's weights, not the live analytic fallback probe",
  );
  assert.equal(
    atmoFloats[43],
    Math.fround(Math.max(0.0, Math.min(1.0, synProbe.blendWeight))),
    "ad[43] is the synoptic oct sky probe's blend weight, not the live analytic fallback's 0.86",
  );

  const cleanSurface = stripComments(preprocess(surfaceSrc, 0, 0));
  const surfaceConsts = readConstants(cleanSurface);
  const beerFn = compileFunction(
    cleanSurface,
    "evaluateOceanCloudBeerTransmittance",
    surfaceConsts,
  );
  const evalTransAtTau = (tauSample) =>
    compileFunction(cleanSurface, "sampleOceanCloudTransmittance", {
      ...surfaceConsts,
      oceanAtmo: {
        cloudShadowMatrix: mat4(Array.from(atmoFloats.slice(0, 16))),
        cloudShadowParams: vec4(
          atmoFloats[16],
          atmoFloats[17],
          atmoFloats[18],
          1.0,
        ),
      },
      __functions: {
        evaluateOceanCloudBeerTransmittance: beerFn,
        loadCloudShadowOpticalDepth: (uv) => {
          assert.ok(uv.x > 0.35 && uv.x < 0.65 && uv.y > 0.35 && uv.y < 0.65);
          return tauSample;
        },
      },
    })(vec(15.0, -20.0, -65.0));

  const tClear = evalTransAtTau(0.0);
  const tHalf = evalTransAtTau(5.8);
  const tDense = evalTransAtTau(19.2);
  assert.ok(
    Math.abs(tClear - 1.0) < 1.0e-6 &&
      tClear > tHalf &&
      tHalf > tDense &&
      tDense < 0.15,
  );

  const mixFn = (a, b, t) =>
    typeof a === "object"
      ? vec(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t)
      : a + (b - a) * t;
  const halfHelpers = {
    OceanHalf: (v) => v,
    OceanHalf3: (...args) =>
      args.length === 1 ? args[0] : vec(args[0], args[1], args[2]),
    exp: Math.exp,
    mix: mixFn,
  };
  const bodyFn = compileFunction(cleanSurface, "evaluateOceanWaterBodyOptics", {
    __functions: halfHelpers,
  });
  const skySssFn = compileFunction(
    cleanSurface,
    "evaluateOceanSkyAndSubsurfaceOptics",
    { __functions: { ...halfHelpers, evaluateOceanWaterBodyOptics: bodyFn } },
  );
  const evalSss = (tr) =>
    skySssFn(
      ...[
        vec(0.0, 0.42, 0.48),
        vec(0.003, 0.018, 0.042),
        0.55,
        0.4,
        1.3,
        25.0,
        1.0,
        0.08,
        0.35,
        0.85 * tr,
        0.95 * tr,
        0.8 * (0.35 + 0.65 * tr),
        1.0,
        1.0,
        vec(0, 0, 0),
        0.0,
      ],
    );
  assert.ok(evalSss(1.0).y > evalSss(0.5).y && evalSss(0.5).y > evalSss(0.1).y);

  const cleanGlobe = stripComments(
    preprocess(globeSrc, 0, ShaderDefineHi.ENHANCED_OCEAN),
  );
  const globeScalesFn = compileFunction(
    cleanGlobe,
    "evaluateEnhancedOceanCloudScales",
    {},
  );
  const fresnelFn = compileFunction(cleanGlobe, "fresnelDielectric", {});
  const globeSssFn = compileFunction(
    cleanGlobe,
    "computeSubsurfaceScattering",
    {
      __functions: { fresnelDielectric: fresnelFn },
    },
  );
  const baseGlobeSss = globeSssFn(
    vec(0, -0.8, 0.6),
    vec(0, 0.8, 0.6),
    vec(0, 0, 1),
  );
  const [sc1, sc05, sc01] = [1.0, 0.5, 0.1].map(globeScalesFn);
  assert.ok(
    sc1.x === 1.0 &&
      sc1.y === 1.0 &&
      sc1.x > sc05.x &&
      sc05.x > sc01.x &&
      sc1.y > sc05.y &&
      sc05.y > sc01.y &&
      sc01.y > 0.28 &&
      baseGlobeSss.y * sc1.x > baseGlobeSss.y * sc05.x,
  );

  api.destroyWebGPUOceanResources(prim);
}

test("Suite 4: C11-163 Slice 3 S5a RTE cloud-shadow specular & subsurface monotonicity, Naga validation, and derivative uniformity", async () => {
  await assertCloudShadowS5aAndSubsurfaceMonotonicity();

  for (const [lo, hi] of [
    [0, 0],
    [ShaderDefine.LOG_DEPTH, 0],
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
});

test("Suite 5: 8 adversarial inertness mutants across SynopticOceanCoupler, WebGPUOceanDrawUniforms, OceanSurface, and GlobeTerrain are 100% killed with AssertionError", async () => {
  const ERR = { code: "ERR_ASSERTION" };
  for (const [from, to, label] of [
    ["const gust = clamp01(", "const gust = 0.0 * clamp01(", "M1 gust inert"],
    [
      "smallWaveMultiplier: capDamp,",
      "smallWaveMultiplier: 1.0,",
      "M2 rain inert",
    ],
    [
      "const east = sampleAt(wrapLongitudeRad(lon + dLon), lat);",
      "const east = sampleAt(Math.min(Math.PI, lon + dLon), lat);",
      "M3 antimeridian wrap broken",
    ],
  ]) {
    const mod = await loadMutatedCoupler(from, to, label);
    assert.throws(() => assertSynopticWindGustAndRainCoupling(mod), ERR);
  }

  const m4 = await loadMutatedCoupler(
    "if (p.celestialReflection !== true) {",
    "if (false && p.celestialReflection !== true) {",
    "M4 nocturnal star-glint celestialReflection gate defeated",
  );
  assert.throws(() => assertNocturnalStarGlintRadiometry(m4), ERR);

  for (const [from, to] of [
    ["ad[16] = shadowMode;", "ad[16] = 0.0;"],
    ["probe.blendWeight > 0.0 &&", "false && probe.blendWeight > 0.0 &&"],
  ]) {
    const m = mutation("WebGPUOceanAtmosphereUniforms.ts", from, to);
    await assert.rejects(
      () => assertCloudShadowS5aAndSubsurfaceMonotonicity({ drawTransform: m }),
      ERR,
    );
    assert.equal(m.applied(), 1);
  }

  const surfaceM7 = mutateOrFail(
    WGSL_SURFACE,
    (s) =>
      s.replace(
        "let activeSample = oceanAtmo.cloudShadowParams.x > 0.5 && inside;",
        "let activeSample = false && oceanAtmo.cloudShadowParams.x > 0.5 && inside;",
      ),
    "M7 OceanSurface S5a cloud-shadow gate unreachable",
  );
  await assert.rejects(
    () =>
      assertCloudShadowS5aAndSubsurfaceMonotonicity({ surfaceSrc: surfaceM7 }),
    ERR,
  );

  const globeM8a = mutateOrFail(
    WGSL_GLOBE,
    (s) =>
      s.replace(
        "return vec2<f32>(t, 0.28 + 0.72 * t);",
        "return vec2<f32>(1.0, 1.0);",
      ),
    "M8a GlobeTerrain ENHANCED_OCEAN cloud scales forced to 1",
  );
  await assert.rejects(
    () => assertCloudShadowS5aAndSubsurfaceMonotonicity({ globeSrc: globeM8a }),
    ERR,
  );

  const globeM8b = mutateOrFail(
    WGSL_GLOBE,
    (s) =>
      s.replace(
        "if (starGate <= 0.0 || dot(normalEC, viewDirEC) <= 0.0 || dot(reflectDirWC, upWC) <= 0.01) {",
        "if (true || starGate <= 0.0 || dot(normalEC, viewDirEC) <= 0.0 || dot(reflectDirWC, upWC) <= 0.01) {",
      ),
    "M8b GlobeTerrain ENHANCED_OCEAN star glint forced unreachable",
  );
  assert.throws(
    () =>
      assertNocturnalStarGlintRadiometry(liveCoupler, WGSL_SURFACE, globeM8b),
    ERR,
  );
});
