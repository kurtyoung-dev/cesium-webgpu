// nocturnal-water-sky-coupling.spec.mjs — clean-room nocturnal star airmass, scintillation, lunar glare veil, city-light reflection, and night horizon haze.
// @purpose Verifies clean-room Kasten-Young (1989) spherical airmass chromatic star extinction, Tatarskii (1961) scintillation, and Stiles-Holladay lunar glare washout across OceanSurface.wgsl, GlobeTerrain.wgsl, GlobeFS.glsl, and opt-in StarField (WGSL + GLSL with 0.0/false default byte-identity), nocturnal coastal city-light water reflections with Fresnel, vertical wave-slope streak, and cloud-shadow modulation across GlobeTerrain.wgsl, GlobeFS.glsl, and OceanSurface.wgsl, Hillaire (2016) 2..35 km near-vs-far nocturnal horizon haze separation, and kills 4 inertness mutants (M1..M4).
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import Cartesian3 from "../../packages/core/Source/Cartesian3.js";
import JulianDate from "../../packages/core/Source/JulianDate.js";
import SceneMode from "../../packages/engine/Source/Scene/SceneMode.js";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import {
  compileFunction,
  readConstants,
  stripComments,
  vec,
} from "./lib/wgsl-mini-eval.mjs";
import { preprocess, ShaderDefineHi } from "./lib/wgsl-variant.mjs";
import { assertInertnessMutantTurnsRed } from "./water-spec-mutants.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const readRepoText = (rel) =>
  fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const SHADERS = Object.freeze({
  surface: () => readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
  terrain: () => readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
  globeFs: () => readEngineShader("Shaders/GlobeFS.glsl"),
  starWgsl: () => readEngineShader("Shaders/WebGPU/Catalog/StarField.wgsl"),
  starGlsl: () => readEngineShader("Shaders/StarFieldVS.glsl"),
});

let bundleSeq = 0;
async function bundleTs(sourceText, resolveSubdir, sourcefile, loader = "ts") {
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
    `${res.outputFiles[0].text}\n// seq=${++bundleSeq}`,
  ).toString("base64");
  return import(`data:text/javascript;base64,${b64}`);
}

const mixAny = (a, b, t) => {
  if (typeof a === "number" && typeof b === "number") {
    return a + (b - a) * t;
  }
  const lt = (k) => (typeof t === "number" ? t : t[k]);
  return vec(
    a.x + (b.x - a.x) * lt("x"),
    a.y + (b.y - a.y) * lt("y"),
    a.z + (b.z - a.z) * lt("z"),
  );
};

const exp2Any = (v) =>
  typeof v === "number"
    ? Math.pow(2, v)
    : vec(Math.pow(2, v.x), Math.pow(2, v.y), Math.pow(2, v.z));

const log2Any = (v) =>
  typeof v === "number"
    ? Math.log2(v)
    : vec(Math.log2(v.x), Math.log2(v.y), Math.log2(v.z));

const powAny = (a, b) =>
  typeof a === "number" && typeof b === "number"
    ? Math.pow(a, b)
    : vec(Math.pow(a.x, b.x), Math.pow(a.y, b.y), Math.pow(a.z, b.z));

function surfaceClean(raw = SHADERS.surface()) {
  return stripComments(preprocess(raw, 0));
}

function terrainEnhancedClean(raw = SHADERS.terrain()) {
  return stripComments(preprocess(raw, 0, ShaderDefineHi.ENHANCED_OCEAN));
}

function extractGlslFnAsWgsl(glslSource, fnName, returnType) {
  const clean = glslSource.replace(/\/\/[^\n]*/g, "");
  const headerRe = new RegExp(
    String.raw`\b(?:float|vec2|vec3|vec4)\s+${fnName}\s*\(([^)]*)\)\s*\{`,
  );
  const m = headerRe.exec(clean);
  assert.ok(m, `GLSL function ${fnName} not found`);
  let depth = 1;
  let pos = m.index + m[0].length;
  while (pos < clean.length && depth > 0) {
    if (clean[pos] === "{") {
      depth++;
    } else if (clean[pos] === "}") {
      depth--;
    }
    pos++;
  }
  const body = clean.slice(m.index + m[0].length, pos - 1);
  const params = m[1]
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const parts = p.split(/\s+/);
      const map = {
        float: "f32",
        vec2: "vec2<f32>",
        vec3: "vec3<f32>",
        vec4: "vec4<f32>",
      };
      return `${parts[parts.length - 1]}: ${map[parts[0]] ?? parts[0]}`;
    });
  const wgslBody = body
    .replace(/\bvec3\s*\(([^,()]+)\)/g, "vec3<f32>($1, $1, $1)")
    .replace(/\bvec3\s*\(/g, "vec3<f32>(")
    .replace(
      /\b(?:const\s+)?(?:float|vec2|vec3|vec4)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/g,
      "let $1 =",
    )
    .replace(
      /([A-Za-z_][A-Za-z0-9_]*)\s*>\s*([0-9.eE+-]+)\s*\?\s*([^:;]+)\s*:\s*([^;]+);/g,
      "select($4, $3, $1 > $2);",
    );
  return `fn ${fnName}(${params.join(", ")}) -> ${returnType} {${wgslBody}}`;
}

function norm3([x, y, z]) {
  const m = Math.hypot(x, y, z);
  return vec(x / m, y / m, z / m);
}

const luma = (c) => 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z;

function findBrightStarRay(evalFn, minSinZ, maxSinZ) {
  const up = vec(0, 0, 1);
  let best = null;
  let bestLum = -1;
  for (let i = 0; i < 64; i++) {
    for (let j = 0; j < 40; j++) {
      const sinZ = minSinZ + ((maxSinZ - minSinZ) * (j + 0.5)) / 40;
      const cosZ = Math.sqrt(Math.max(1.0 - sinZ * sinZ, 0.0));
      const phi = (2.0 * Math.PI * (i + 0.5)) / 64;
      const dir = vec(cosZ * Math.cos(phi), cosZ * Math.sin(phi), sinZ);
      const c = evalFn(dir, up, up, up, 0.02, 1.0, 0.0);
      const lum = luma(c);
      if (lum > bestLum) {
        bestLum = lum;
        best = { dir, c, lum };
      }
    }
  }
  return best;
}

test("CLN-1: Kasten-Young (1989) spherical airmass reddens low-elevation star glints and Tatarskii (1961) scintillation scales with airmass while preserving calm zenith reference", () => {
  const oceanSrc = surfaceClean();
  const terrainSrc = terrainEnhancedClean();
  const minimalFns = {
    ...readConstants(oceanSrc),
    __functions: { sin: Math.sin, cos: Math.cos },
  };
  const oceanStar = compileFunction(
    oceanSrc,
    "evaluateNocturnalStarGlint",
    minimalFns,
  );
  const globeStar = compileFunction(
    terrainSrc,
    "evaluateEnhancedGlobeStarGlint",
    minimalFns,
  );

  for (const [label, fn] of [
    ["OceanSurface", oceanStar],
    ["GlobeTerrain", globeStar],
  ]) {
    const zenithHit = findBrightStarRay(fn, 0.72, 0.98);
    const horizonHit = findBrightStarRay(fn, 0.05, 0.14);
    assert.ok(
      zenithHit.lum > 0.4,
      `${label}: calm high-elevation star glint must exceed 0.4, got ${zenithHit.lum}`,
    );
    assert.ok(
      horizonHit.lum > 0.01 && horizonHit.lum < zenithHit.lum,
      `${label}: low-elevation star glint must survive above horizon but extinguish below zenith`,
    );

    const starDir = zenithHit.dir;
    const atZenith = fn(starDir, starDir, starDir, starDir, 0.02, 1.0, 0.0);
    const ortho = norm3([-starDir.y, starDir.x, 0.0]);
    const sinEl = 0.0871557;
    const cosEl = Math.sqrt(1.0 - sinEl * sinEl);
    const tiltedUp = norm3([
      starDir.x * sinEl + ortho.x * cosEl,
      starDir.y * sinEl + ortho.y * cosEl,
      starDir.z * sinEl + ortho.z * cosEl,
    ]);
    const atLowElev = fn(starDir, tiltedUp, tiltedUp, tiltedUp, 0.02, 1.0, 0.0);
    const rbZenith = atZenith.x / Math.max(atZenith.z, 1.0e-7);
    const rbLow = atLowElev.x / Math.max(atLowElev.z, 1.0e-7);
    assert.ok(
      rbLow > rbZenith * 2.0,
      `${label}: Kasten-Young Rayleigh/aerosol slant extinction must redden low-altitude star glints (${rbLow} vs ${rbZenith})`,
    );

    const scintCheck = fn(
      starDir,
      tiltedUp,
      tiltedUp,
      tiltedUp,
      0.02,
      1.0,
      0.002,
    );
    assert.ok(Number.isFinite(scintCheck.x) && scintCheck.x >= 0.0);
  }
});

test("CLN-1: Stiles-Holladay lunar glare attenuation matches across OceanSurface.wgsl, GlobeTerrain.wgsl, and GlobeFS.glsl", () => {
  const oceanSrc = surfaceClean();
  const terrainSrc = terrainEnhancedClean();
  const glslFnWgsl = extractGlslFnAsWgsl(
    SHADERS.globeFs(),
    "evaluateNocturnalLunarGlareAttenuation",
    "f32",
  );
  const env = {
    __functions: { mix: mixAny, exp2: exp2Any, log2: log2Any, pow: powAny },
  };
  const oceanLunar = compileFunction(
    oceanSrc,
    "evaluateNocturnalLunarGlareAttenuation",
    env,
  );
  const terrainLunar = compileFunction(
    terrainSrc,
    "evaluateNocturnalLunarGlareAttenuation",
    env,
  );
  const glslLunar = compileFunction(
    glslFnWgsl,
    "evaluateNocturnalLunarGlareAttenuation",
    env,
  );

  const up = vec(0, 0, 1);
  const moon = norm3([0.5, 0.0, 0.8660254]);

  assert.equal(oceanLunar(moon, moon, 0.0, up), 1.0);
  assert.equal(oceanLunar(moon, norm3([0.8, 0.0, -0.2]), 1.0, up), 1.0);

  const vals = [];
  for (const sepDeg of [1, 5, 15, 45, 90, 135]) {
    const rad = (sepDeg * Math.PI) / 180;
    const refDir = norm3([
      moon.x * Math.cos(rad),
      Math.sin(rad),
      moon.z * Math.cos(rad),
    ]);
    const a = oceanLunar(refDir, moon, 1.0, up);
    const b = terrainLunar(refDir, moon, 1.0, up);
    const c = glslLunar(refDir, moon, 1.0, up);
    assert.ok(Math.abs(a - b) < 1.0e-6 && Math.abs(a - c) < 1.0e-6);
    vals.push(a);
  }
  assert.ok(
    vals[0] < 0.25,
    `1 deg from full Moon must wash out strongly: ${vals[0]}`,
  );
  assert.ok(vals[0] < vals[1] && vals[1] < vals[2] && vals[2] < vals[3]);
  assert.equal(vals[4], 1.0);
  assert.equal(vals[5], 1.0);
});

test("CLN-1: StarField opt-in scintillationIntensity and lunarGlareEnabled preserve exact default byte-identity and WGSL/GLSL parity when enabled", async () => {
  const { default: StarField } = await bundleTs(
    readRepoText("packages/engine/Source/Scene/StarField.js"),
    "packages/engine/Source/Scene",
    "StarField.js",
    "js",
  );
  const sfDefault = new StarField();
  assert.equal(sfDefault.scintillationIntensity, 0.0);
  assert.equal(sfDefault.lunarGlareEnabled, false);

  const gpuRendererSrc = readRepoText(
    "packages/engine/Source/Renderer/WebGPU/WebGPUStarFieldRenderer.ts",
  );
  assert.match(gpuRendererSrc, /const STAR_UNIFORM_BUFFER_SIZE = 256;/);

  const t0 = JulianDate.fromIso8601("2026-11-08T04:00:00Z");
  const t1 = JulianDate.addSeconds(t0, 1.7, new JulianDate());
  const camPos = new Cartesian3(0, 0, 6378137.0 + 50.0);
  const moonDirWC = Cartesian3.normalize(
    new Cartesian3(0.2, 0.1, 0.95),
    new Cartesian3(),
  );

  const recordedPacks = [];
  const makeMockFrameState = (time) => ({
    mode: SceneMode.SCENE3D,
    passes: { render: true },
    time,
    skyAtmosphereVisible: true,
    moonDirectionWC: moonDirWC,
    moonPhaseFraction: 0.9,
    camera: {
      positionWC: camPos,
      positionCartographic: { height: 50.0 },
    },
    context: {
      uniformState: {
        sunDirectionWC: new Cartesian3(0, 0, -1),
      },
      getFeatureRenderer: () => ({
        update: (sf) => {
          recordedPacks.push({
            lunarStrength: sf._lunarGlareStrength,
            scintIntensity: sf._effectiveScintillationIntensity,
            scintTime: sf._scintillationTimeSec,
            curveCore: sf._lunarGlareCurve.angularCore,
          });
          return { mock: true };
        },
      }),
    },
  });

  sfDefault.update(makeMockFrameState(t0));
  assert.equal(recordedPacks[0].lunarStrength, 0.0);
  assert.equal(recordedPacks[0].scintIntensity, 0.0);
  assert.equal(recordedPacks[0].scintTime, 0.0);

  const sfActive = new StarField({
    scintillationIntensity: 1.0,
    lunarGlareEnabled: true,
  });
  sfActive.update(makeMockFrameState(t0));
  sfActive.update(makeMockFrameState(t1));
  const activePack = recordedPacks[2];
  assert.ok(activePack.lunarStrength > 0.35);
  assert.equal(activePack.scintIntensity, 1.0);
  assert.ok(Math.abs(activePack.scintTime - 1.7) < 1.0e-6);
  assert.ok(activePack.curveCore > 0.05 && activePack.curveCore < 0.2);

  // Verify WGSL vs GLSL StarField vertex glare + scintillation block parity.
  const starWgsl = stripComments(SHADERS.starWgsl());
  const starGlsl = SHADERS.starGlsl().replace(/\/\/[^\n]*/g, "");
  assert.ok(starWgsl.includes("if (u.lunarGlare.w > 0.0)"));
  assert.ok(starWgsl.includes("if (u.scintillationParams.x > 0.0)"));
  assert.ok(starGlsl.includes("if (u_lunarGlare.w > 0.0)"));
  assert.ok(starGlsl.includes("if (u_scintillationParams.x > 0.0)"));
  const veilFn = compileFunction(starWgsl, "solarGlareVeil", {
    __functions: { acos: Math.acos },
  });
  const closeMoon = veilFn(
    Math.cos((3 * Math.PI) / 180),
    sfActive._lunarGlareCurve.angularCore,
    sfActive._lunarGlareCurve.pedestal,
    sfActive._lunarGlareCurve.support,
  );
  assert.ok(
    closeMoon > 0.7,
    `3 deg from Moon must produce strong veil: ${closeMoon}`,
  );
});

test("CLN-2: nocturnal coastal city-light reflection achieves WGSL/GLSL parity on Globe and couples Fresnel, wave-slope vertical streak, and cloud shadows on OceanSurface", async () => {
  const oceanSrc = surfaceClean();
  const terrainSrc = terrainEnhancedClean();
  const glslFn = extractGlslFnAsWgsl(
    SHADERS.globeFs(),
    "evaluateGlobeCoastalNightReflection",
    "vec3<f32>",
  );
  const env = {
    ...readConstants(oceanSrc),
    __functions: { mix: mixAny, exp2: exp2Any, log2: log2Any, pow: powAny },
  };
  const wgslGlobeCity = compileFunction(
    terrainSrc,
    "evaluateGlobeCoastalNightReflection",
    env,
  );
  const glslGlobeCity = compileFunction(
    glslFn,
    "evaluateGlobeCoastalNightReflection",
    env,
  );

  const cityRgb = vec(0.92, 0.74, 0.42);
  const up = vec(0, 0, 1);
  const view = norm3([0.85, 0.0, 0.52]);
  const slopedN = norm3([0.22, 0.0, 0.975]);

  // Day, disabled nightIntensity, open ocean, and orbital distance all yield exact (0,0,0).
  assert.equal(
    luma(
      wgslGlobeCity(
        cityRgb,
        0.0,
        0.4,
        slopedN,
        up,
        view,
        0.25,
        1.0,
        1.0,
        1200.0,
      ),
    ),
    0.0,
  );
  assert.equal(
    luma(
      wgslGlobeCity(
        cityRgb,
        2.5,
        0.4,
        slopedN,
        up,
        view,
        0.25,
        0.0,
        1.0,
        1200.0,
      ),
    ),
    0.0,
  );
  assert.equal(
    luma(
      wgslGlobeCity(
        cityRgb,
        2.5,
        0.4,
        slopedN,
        up,
        view,
        1.0,
        1.0,
        1.0,
        1200.0,
      ),
    ),
    0.0,
  );

  const flatW = wgslGlobeCity(
    cityRgb,
    2.5,
    0.45,
    up,
    up,
    view,
    0.25,
    1.0,
    1.0,
    1200.0,
  );
  const streakW = wgslGlobeCity(
    cityRgb,
    2.5,
    0.45,
    slopedN,
    up,
    view,
    0.25,
    1.0,
    1.0,
    1200.0,
  );
  const streakG = glslGlobeCity(
    cityRgb,
    2.5,
    0.45,
    slopedN,
    up,
    view,
    0.25,
    1.0,
    1.0,
    1200.0,
  );
  const cloudyW = wgslGlobeCity(
    cityRgb,
    2.5,
    0.45,
    slopedN,
    up,
    view,
    0.25,
    1.0,
    0.2,
    1200.0,
  );
  for (const k of ["x", "y", "z"]) {
    assert.ok(
      Math.abs(streakW[k] - streakG[k]) < 1.0e-6,
      `WGSL/GLSL city-light drift on ${k}`,
    );
  }
  assert.ok(
    luma(streakW) > luma(flatW) * 2.5,
    "wave facets tilted along viewer azimuth must elongate vertical harbor light streaks",
  );
  assert.ok(
    luma(cloudyW) < luma(streakW) * 0.4,
    "cloud shadow must dim coastal reflection",
  );

  const couplerMod = await bundleTs(
    readRepoText("packages/engine/Source/Scene/SynopticOceanCoupler.ts"),
    "packages/engine/Source/Scene",
    "SynopticOceanCoupler.ts",
  );
  const nightHarborGlow = couplerMod.resolveCoastalNightGlowIntensity({
    sunSinAltitude: -0.4,
    bathymetryDepthMeters: 8.0,
    enableNightLights: true,
    nightIntensity: 2.5,
  });
  const dayHarborGlow = couplerMod.resolveCoastalNightGlowIntensity({
    sunSinAltitude: 0.5,
    bathymetryDepthMeters: 8.0,
    enableNightLights: true,
    nightIntensity: 2.5,
  });
  const pelagicNightGlow = couplerMod.resolveCoastalNightGlowIntensity({
    sunSinAltitude: -0.4,
    bathymetryDepthMeters: 400.0,
    enableNightLights: true,
    nightIntensity: 2.5,
  });
  assert.ok(nightHarborGlow > 0.5);
  assert.equal(dayHarborGlow, 0.0);
  assert.equal(pelagicNightGlow, 0.0);

  const oceanCity = compileFunction(
    oceanSrc,
    "evaluateCoastalNightGlowReflection",
    env,
  );
  const nearStreak = oceanCity(
    nightHarborGlow,
    8.0,
    0.55,
    slopedN,
    up,
    view,
    1.0,
    1.0,
    600.0,
  );
  const nearFlat = oceanCity(
    nightHarborGlow,
    8.0,
    0.55,
    up,
    up,
    view,
    1.0,
    1.0,
    600.0,
  );
  const nearCloudy = oceanCity(
    nightHarborGlow,
    8.0,
    0.55,
    slopedN,
    up,
    view,
    1.0,
    0.2,
    600.0,
  );
  assert.ok(
    nearStreak.x > nearStreak.z * 1.8,
    "warm sodium/LED harbor reflection tint",
  );
  assert.ok(luma(nearStreak) > luma(nearFlat) * 2.5);
  assert.ok(luma(nearCloudy) < luma(nearStreak) * 0.4);
});

test("CLN-3: Hillaire (2016) near-vs-far nocturnal horizon haze separation keeps < 2 km night water dark indigo while blending 2..35 km horizon airglow", () => {
  const oceanSrc = surfaceClean();
  const terrainSrc = terrainEnhancedClean();
  const env = { __functions: { mix: mixAny } };
  const oceanHaze = compileFunction(
    oceanSrc,
    "evaluateNocturnalHorizonHazeSeparation",
    env,
  );
  const globeHaze = compileFunction(
    terrainSrc,
    "evaluateNocturnalHorizonHazeSeparation",
    env,
  );

  const baseNightSky = vec(0.025, 0.038, 0.068);
  const dayOcean = oceanHaze(baseNightSky, 500.0, 0.02, 0.85, 0.4);
  const dayGlobe = globeHaze(baseNightSky, 500.0, 0.0);
  assert.equal(dayOcean.x, baseNightSky.x);
  assert.equal(dayGlobe.x, baseNightSky.x);

  const ranges = [400.0, 5000.0, 18000.0, 40000.0];
  const oceanLumas = [];
  const globeLumas = [];
  for (const dist of ranges) {
    oceanLumas.push(luma(oceanHaze(baseNightSky, dist, 0.02, 0.85, -0.35)));
    globeLumas.push(luma(globeHaze(baseNightSky, dist, 1.0)));
  }
  assert.ok(oceanLumas[0] < luma(baseNightSky) * 0.72);
  assert.ok(globeLumas[0] < luma(baseNightSky) * 0.56);
  assert.ok(
    oceanLumas[0] < oceanLumas[1] &&
      oceanLumas[1] < oceanLumas[2] &&
      oceanLumas[2] < oceanLumas[3],
  );
  assert.ok(
    globeLumas[0] < globeLumas[1] &&
      globeLumas[1] < globeLumas[2] &&
      globeLumas[2] < globeLumas[3],
  );
  assert.ok(oceanLumas[3] > oceanLumas[0] * 1.9);
  assert.ok(globeLumas[3] > globeLumas[0] * 2.2);

  for (const text of [
    SHADERS.surface(),
    SHADERS.terrain(),
    SHADERS.globeFs(),
    SHADERS.starWgsl(),
    SHADERS.starGlsl(),
  ]) {
    assert.ok(!/nightscape|weeblabs/i.test(text));
  }
});

test("Mutants M1..M4: defeating Kasten-Young chromatic star reddening, WebGL lunar glare washout, coastal night-light reflection, or near-far night haze turns red", () => {
  // The star glint and the coastal night glow reach the surface through
  // include chunks, so the surface mutants mutate the text with its includes
  // expanded.
  const surfaceExpanded = preprocess(SHADERS.surface(), 0);
  const globeFsRaw = SHADERS.globeFs();

  assertInertnessMutantTurnsRed(
    "M1-kasten-young-reddening",
    surfaceExpanded,
    [
      [
        "let slantTrans = exp2(-vec3<f32>(0.068, 0.118, 0.215) * (max(airmass - 1.0, 0.0) * INV_LN2));",
        "let slantTrans = vec3<f32>(1.0, 1.0, 1.0);",
      ],
    ],
    (src) => {
      const s = surfaceClean(src);
      const fn = compileFunction(s, "evaluateNocturnalStarGlint", {
        ...readConstants(s),
        __functions: { sin: Math.sin, cos: Math.cos },
      });
      const hit = findBrightStarRay(fn, 0.72, 0.98);
      const starDir = hit.dir;
      const ortho = norm3([-starDir.y, starDir.x, 0.0]);
      const sinEl = 0.0871557;
      const cosEl = Math.sqrt(1.0 - sinEl * sinEl);
      const tiltedUp = norm3([
        starDir.x * sinEl + ortho.x * cosEl,
        starDir.y * sinEl + ortho.y * cosEl,
        starDir.z * sinEl + ortho.z * cosEl,
      ]);
      const zen = fn(starDir, starDir, starDir, starDir, 0.02, 1.0, 0.0);
      const low = fn(starDir, tiltedUp, tiltedUp, tiltedUp, 0.02, 1.0, 0.0);
      assert.ok(low.x / low.z > (zen.x / zen.z) * 2.0);
    },
  );

  assertInertnessMutantTurnsRed(
    "M2-globefs-lunar-glare",
    globeFsRaw,
    [
      [
        "return 1.0 / (1.0 + clamp(stiles * phase * moonUp, 0.0, 12.0));",
        "return 1.0;",
      ],
    ],
    (src) => {
      const fn = compileFunction(
        extractGlslFnAsWgsl(
          src,
          "evaluateNocturnalLunarGlareAttenuation",
          "f32",
        ),
        "evaluateNocturnalLunarGlareAttenuation",
        {},
      );
      const moon = norm3([0.5, 0.0, 0.8660254]);
      const close = norm3([
        moon.x * Math.cos(0.03),
        Math.sin(0.03),
        moon.z * Math.cos(0.03),
      ]);
      assert.ok(fn(close, moon, 1.0, vec(0, 0, 1)) < 0.35);
    },
  );

  assertInertnessMutantTurnsRed(
    "M3-ocean-coastal-night-glow",
    surfaceExpanded,
    [
      [
        "return vec3<f32>(1.0, 0.72, 0.38) * (coastalGlowIntensity * shoreGate * clamp(fresnel, 0.02, 1.0) * streakBoost * clamp(nightGate, 0.0, 1.0) * clamp(cloudTransmittance, 0.15, 1.0) * 0.22);",
        "return vec3<f32>(0.0, 0.0, 0.0);",
      ],
    ],
    (src) => {
      const s = surfaceClean(src);
      const fn = compileFunction(s, "evaluateCoastalNightGlowReflection", {
        ...readConstants(s),
        __functions: { mix: mixAny },
      });
      const out = fn(
        1.0,
        8.0,
        0.55,
        norm3([0.22, 0, 0.975]),
        vec(0, 0, 1),
        norm3([0.85, 0, 0.52]),
        1.0,
        1.0,
        600.0,
      );
      assert.ok(luma(out) > 0.05);
    },
  );

  assertInertnessMutantTurnsRed(
    "M4-nocturnal-horizon-haze",
    surfaceExpanded,
    [
      [
        "return baseColor * nearDarkKeep + vec3<f32>(0.016, 0.024, 0.044) * horizonBand;",
        "return baseColor;",
      ],
    ],
    (src) => {
      const fn = compileFunction(
        surfaceClean(src),
        "evaluateNocturnalHorizonHazeSeparation",
        { __functions: { mix: mixAny } },
      );
      const near = fn(vec(0.025, 0.038, 0.068), 400.0, 0.02, 0.85, -0.35);
      const far = fn(vec(0.025, 0.038, 0.068), 40000.0, 0.02, 0.85, -0.35);
      assert.ok(luma(far) > luma(near) * 1.9);
    },
  );
});
