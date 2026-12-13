// water-3dtiles-volume-and-wake.spec.mjs — pure-Node behavioral certification for 3D Tiles / glTF WATER_SCENE_VOLUME optics, NIT-2 non-Earth ellipsoid curvature drop, globe.show=false ocean coupling, and real GlobeWater Lord Kelvin 19.47° vessel wakes in GlobeTerrain.wgsl.
// @purpose Executes WebGPUSceneWaterVolume, WebGPUEffectsBindGroup, ModelPBRComplete.wgsl WATER_SCENE_VOLUME (ext[23]), and GlobeTerrain.wgsl evaluateGlobeVesselWakeSingle (ENHANCED_OCEAN), validates Naga + 0 extra textures/samplers, and kills behavioral mutants with AssertionError.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import Cartographic from "../../packages/engine/Source/Core/Cartographic.js";
import Ellipsoid from "../../packages/engine/Source/Core/Ellipsoid.js";
import SceneMode from "../../packages/engine/Source/Scene/SceneMode.js";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { bundle, mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import { analyze as analyzeDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import {
  compileFunction,
  evaluate,
  extractFunction,
  parseExpression,
  stripComments,
  tokenize,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  readEngineShader,
  ShaderDefine,
  shaderDefines,
} from "./lib/wgsl-variant.mjs";

const { ShaderDefineHi, ShaderDefineExt } = shaderDefines;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

const liftVec = (fn) => (v) => {
  if (typeof v === "object" && v !== null) {
    if (v.__lanes === 2) return vec2(fn(v.x), fn(v.y));
    if ("w" in v) return vec4(fn(v.x), fn(v.y), fn(v.z), fn(v.w));
    if ("z" in v) return vec(fn(v.x), fn(v.y), fn(v.z));
    return vec2(fn(v.x), fn(v.y));
  }
  return fn(v);
};

const WGSL_FNS = {
  exp: liftVec(Math.exp),
  fract: liftVec((x) => x - Math.floor(x)),
  cross: (a, b) =>
    vec(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x),
  mix: (a, b, t) => {
    if (typeof a === "object" && a !== null && "z" in a) {
      const tx = typeof t === "object" ? t.x : t;
      const ty = typeof t === "object" ? t.y : t;
      const tz = typeof t === "object" ? t.z : t;
      return vec(
        a.x + (b.x - a.x) * tx,
        a.y + (b.y - a.y) * ty,
        a.z + (b.z - a.z) * tz,
      );
    }
    return a + (b - a) * t;
  },
};

let modelFullWgsl = "";
let globeWgsl = "";

before(async () => {
  await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
  const { substituteClusteredLightingGroup } =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUClusteredLightingBGL.ts");
  const cl = substituteClusteredLightingGroup(
    readEngineShader("Shaders/WebGPU/chunks/structs/ClusteredLighting.wgsl"),
    3,
  );
  modelFullWgsl = `${cl}\n${readEngineShader("Shaders/WebGPU/Model/ModelPBRComplete.wgsl")}`;
  globeWgsl = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
});

test("1. ModelPBRComplete.wgsl WATER_SCENE_VOLUME (ext[23]) validates in Naga with 0 extra textures and 0 extra samplers", () => {
  const defaultSrc = preprocess(modelFullWgsl, 0, 0, 0);
  const volumeSrc = preprocess(
    modelFullWgsl,
    0,
    0,
    ShaderDefineExt.WATER_SCENE_VOLUME,
  );
  const logVolumeSrc = preprocess(
    modelFullWgsl,
    ShaderDefine.LOG_DEPTH,
    0,
    ShaderDefineExt.WATER_SCENE_VOLUME,
  );

  assert.ok(!defaultSrc.includes("sceneWaterOptics"));
  assert.ok(volumeSrc.includes("sceneWaterOptics: vec4<f32>"));
  assert.ok(volumeSrc.includes("globeWaterStyle2: vec4<f32>"));

  const defMeta = JSON.parse(validateWgsl(defaultSrc));
  const volMeta = JSON.parse(validateWgsl(volumeSrc));
  const logVolMeta = JSON.parse(validateWgsl(logVolumeSrc));

  assert.equal(
    volMeta.bindings.length,
    defMeta.bindings.length,
    "WATER_SCENE_VOLUME must add 0 extra texture or sampler bindings",
  );
  assert.equal(logVolMeta.bindings.length, defMeta.bindings.length);

  for (const [label, src] of [
    ["ModelPBRComplete[WATER_SCENE_VOLUME]", volumeSrc],
    ["ModelPBRComplete[LOG_DEPTH+WATER_SCENE_VOLUME]", logVolumeSrc],
  ]) {
    const u = analyzeDerivativeUniformity(src);
    assert.deepEqual(u.violations ?? [], [], `uniformity ${label}`);
  }
});

function compileModelVolumeEvaluators(
  volumeWgsl,
  effectsObj,
  eyeToWorldDiag = vec(1.0, 1.0, 1.0),
) {
  const stripped = stripComments(volumeWgsl);
  const caustics = compileFunction(stripped, "computePhoticSeafloorCaustics", {
    __functions: WGSL_FNS,
  });
  const heightAndWetness = compileFunction(
    stripped,
    "evaluateModelWaterHeightAndWetness",
    {
      effects: effectsObj,
      __functions: WGSL_FNS,
    },
  );
  const submergedOptics = compileFunction(
    stripped,
    "evaluateModelSubmergedOptics",
    {
      effects: effectsObj,
      __functions: {
        ...WGSL_FNS,
        computePhoticSeafloorCaustics: caustics,
      },
    },
  );
  const applyVolume = compileFunction(
    stripped,
    "applyModelSubmergedWaterVolume",
    {
      light: { eyeToWorldRotation: eyeToWorldDiag },
      __functions: {
        ...WGSL_FNS,
        evaluateModelSubmergedOptics: submergedOptics,
      },
    },
  );
  return { caustics, heightAndWetness, submergedOptics, applyVolume };
}

test("2. Wave 6C NIT-2 & WATER_SCENE_VOLUME optics: shoreline meniscus wetness, Jerlov Beer-Lambert extinction, caustics, globe.show=false coupling, and Moon/Mars/WGS84/2D curvature drop", async () => {
  const volMod =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUSceneWaterVolume.js");
  const effectsPath = path.join(
    ENGINE_SRC,
    "Renderer/WebGPU/WebGPUEffectsBindGroup.js",
  );
  const effectsMod = await bundle({
    path: effectsPath,
    source: fs.readFileSync(effectsPath, "utf8").replace(/\r\n/g, "\n"),
    real: ["WebGPUSceneWaterVolume.js"],
  });
  assert.equal(effectsMod.EFFECTS_UNIFORM_SIZE, 800);

  // B-AZAGHUL-1: bare Object.create(WebGPUModelPipelineCache.prototype) fixture
  // (where _waterSceneVolumeEnabled is undefined) must treat active=false as a no-op!
  const cachePath = path.join(
    ENGINE_SRC,
    "Renderer/WebGPU/WebGPUModelPipelineCache.ts",
  );
  const cacheMod = await bundle({
    path: cachePath,
    source: fs.readFileSync(cachePath, "utf8").replace(/\r\n/g, "\n"),
    real: ["WebGPUShaderDefines.ts"],
  });
  const WebGPUModelPipelineCache = cacheMod.default;
  assert.equal(
    WebGPUModelPipelineCache.prototype.maybeUpdateForWaterSceneVolume.call(
      Object.create(WebGPUModelPipelineCache.prototype),
      false,
    ),
    false,
    "bare Object.create(WebGPUModelPipelineCache.prototype) must return false without throwing on active=false",
  );

  // Verify globe.show = false + OceanSurfacePrimitive coupling!
  const camEarth = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(12.0, 45.0, 20.0),
  );
  const oceanOnlyFrameState = {
    frameNumber: 42,
    mode: SceneMode.SCENE3D,
    camera: { positionWC: camEarth },
    _oceanSceneWaterPrimitive: {
      show: true,
      isDestroyed: () => false,
      ellipsoid: Ellipsoid.WGS84,
      seaLevelOffset: 0.0,
      windSpeed: 10.0,
      causticsIntensity: 0.85,
      jerlovWaterType: "TYPE_IB",
      _simulationSeconds: 12.5,
    },
    _oceanSceneWaterFrame: 42,
  };
  assert.equal(
    volMod.isSceneWaterVolumeActive(oceanOnlyFrameState),
    true,
    "globe.show = false with active OceanSurfacePrimitive must activate WATER_SCENE_VOLUME",
  );

  // Verify NIT-2 ellipsoid-aware inverse curvature end-to-end through packSceneWaterAndVesselWakeUniforms -> ModelPBRComplete.wgsl!
  const mars = new Ellipsoid(3396190.0, 3396190.0, 3376200.0);
  const packBodyEffects = (ellipsoid, mode = SceneMode.SCENE3D) => {
    const camBody = ellipsoid.cartographicToCartesian(
      Cartographic.fromRadians(0.25, 0.4, 5.0),
    );
    const ud = new Float32Array(200);
    volMod.packSceneWaterAndVesselWakeUniforms(ud, {
      frameNumber: 43,
      mode,
      camera: { positionWC: camBody },
      _oceanSceneWaterPrimitive: {
        show: true,
        isDestroyed: () => false,
        ellipsoid,
        seaLevelOffset: 0.0,
        windSpeed: 13.333333,
        causticsIntensity: 0.85,
        jerlovWaterType: "TYPE_IB",
        _simulationSeconds: 4.2,
      },
      _oceanSceneWaterFrame: 43,
    });
    const o0 = volMod.SCENE_WATER_OPTICS_OFFSET;
    const o1 = volMod.SCENE_WATER_SURFACE_OFFSET;
    const o2 = volMod.GLOBE_WATER_STYLE2_OFFSET;
    return {
      ud,
      invCurv: ud[o2 + 2],
      effects: {
        sceneWaterOptics: vec4(ud[o0], -5.0, ud[o0 + 2], ud[o0 + 3]),
        sceneWaterSurface: vec4(0.0, 0.0, 1.0, ud[o1 + 3]),
        globeWaterStyle2: vec4(ud[o2], 1.2, ud[o2 + 2], ud[o2 + 3]),
      },
    };
  };
  const packedWgs = packBodyEffects(Ellipsoid.WGS84, SceneMode.SCENE3D);
  const packedMars = packBodyEffects(mars, SceneMode.SCENE3D);
  const packedMoon = packBodyEffects(Ellipsoid.MOON, SceneMode.SCENE3D);
  const packed2D = packBodyEffects(Ellipsoid.WGS84, SceneMode.SCENE2D);
  assert.ok(
    packedMoon.invCurv > packedMars.invCurv &&
      packedMars.invCurv > packedWgs.invCurv &&
      packedWgs.invCurv > 0,
    "packSceneWaterAndVesselWakeUniforms must pack ellipsoid-specific 1/R into globeWaterStyle2.z",
  );
  assert.equal(packed2D.invCurv, 0.0);

  const volumeSrc = preprocess(
    modelFullWgsl,
    0,
    0,
    ShaderDefineExt.WATER_SCENE_VOLUME,
  );

  // Evaluate curved horizon drop at 6 km horizontal distance from camera (0.5 * 6000^2 / R):
  // On Moon (~10.36 m drop) vs WGS84 (~2.83 m drop) vs 2D (0.0 m drop)!
  const evalWgs = compileModelVolumeEvaluators(volumeSrc, packedWgs.effects);
  const evalMoon = compileModelVolumeEvaluators(volumeSrc, packedMoon.effects);
  const evalPlanar = compileModelVolumeEvaluators(volumeSrc, packed2D.effects);

  const farHorizFrag = vec(6000.0, 0.0, -5.0);
  const hPlanar = evalPlanar.heightAndWetness(farHorizFrag).x;
  const hWgs = evalWgs.heightAndWetness(farHorizFrag).x;
  const hMoon = evalMoon.heightAndWetness(farHorizFrag).x;
  assert.ok(Math.abs(hPlanar) < 1e-6);
  assert.ok(
    hMoon > hWgs * 3.2 && hWgs > 2.5,
    `Moon horizon drop (${hMoon} m) must exceed 3.2x WGS84 (${hWgs} m)`,
  );

  // Meniscus wetness tapers from 1 at waterline (hWater = 0) to 0 above wetnessBandM (1.2 m).
  const splashLow = evalWgs.heightAndWetness(vec(0.0, 0.0, -4.85)).y;
  const splashDry = evalWgs.heightAndWetness(vec(0.0, 0.0, -3.2)).y;
  assert.ok(splashLow > 0.75, `expected wet meniscus > 0.75, got ${splashLow}`);
  assert.equal(splashDry, 0.0);

  // Submerged Beer-Lambert RGB differential absorption (red absorbed much faster than blue in clear Jerlov water!).
  const whiteAlbedo = vec(0.8, 0.8, 0.8);
  const shallow = evalWgs.submergedOptics(
    whiteAlbedo,
    -1.5,
    vec2(2.3, -1.7),
    1.0,
  );
  const deep = evalWgs.submergedOptics(
    whiteAlbedo,
    -18.0,
    vec2(2.3, -1.7),
    0.0,
  );
  assert.ok(
    deep.z > deep.x * 4.0 && deep.x < shallow.x,
    "Jerlov Type IB Beer-Lambert extinction must attenuate red strongly relative to blue with depth",
  );

  // N-AZAGHUL-2 (M-AZ-9a): execute applyModelSubmergedWaterVolume wrapper directly!
  const submergedSample = {
    enabled: true,
    hWater: -8.0,
    horizUV: vec2(2.3, -1.7),
    upWC: vec(0.0, 0.0, 1.0),
  };
  const normalUpEC = vec(0.0, 0.0, 1.0);
  const appliedSubmerged = evalWgs.applyVolume(
    whiteAlbedo,
    submergedSample,
    normalUpEC,
  );
  const expectedSubmerged = evalWgs.submergedOptics(
    whiteAlbedo,
    -8.0,
    vec2(2.3, -1.7),
    1.0,
  );
  assert.ok(
    Math.abs(appliedSubmerged.x - expectedSubmerged.x) < 1e-6 &&
      Math.abs(appliedSubmerged.y - expectedSubmerged.y) < 1e-6 &&
      Math.abs(appliedSubmerged.z - expectedSubmerged.z) < 1e-6 &&
      appliedSubmerged.x < whiteAlbedo.x * 0.4,
    "applyModelSubmergedWaterVolume must attenuate submerged fragments to match evaluateModelSubmergedOptics",
  );
  const appliedDisabled = evalWgs.applyVolume(
    whiteAlbedo,
    { ...submergedSample, enabled: false },
    normalUpEC,
  );
  const appliedAboveWater = evalWgs.applyVolume(
    whiteAlbedo,
    { ...submergedSample, hWater: 0.0 },
    normalUpEC,
  );
  assert.deepEqual(appliedDisabled, whiteAlbedo);
  assert.deepEqual(appliedAboveWater, whiteAlbedo);
});

function runGlobeKelvinWakeAssertions(enhancedGlobeWgsl, volMod) {
  const stripped = stripComments(enhancedGlobeWgsl);
  const evalSingleWake = compileFunction(
    stripped,
    "evaluateGlobeVesselWakeSingle",
    { __functions: WGSL_FNS },
  );
  const buildWakeLoopEvaluator = (ud) => {
    const hdrOff = volMod.GLOBE_VESSEL_WAKE_HEADER_OFFSET;
    const emOff = volMod.GLOBE_VESSEL_WAKE_EMITTERS_OFFSET;
    const emitters = [];
    for (let k = 0; k < 16; k++) {
      const o = emOff + k * 4;
      emitters.push(vec4(ud[o], ud[o + 1], ud[o + 2], ud[o + 3]));
    }
    const { params, body } = extractFunction(
      stripped,
      "computeKelvinVesselWake",
    );
    const rewrittenBody = body.replace(
      /effects\.globeVesselWakeEmitters\[([^\]]+)\]/g,
      "__wakeSlot($1)",
    );
    const findClose = (toks, openIdx, openCh, closeCh) => {
      let depth = 0;
      for (let m = openIdx; m < toks.length; m++) {
        if (toks[m].text === openCh) depth++;
        else if (toks[m].text === closeCh && --depth === 0) return m;
      }
      throw new Error(`unclosed ${openCh}`);
    };
    const execBlock = (toks, env) => {
      let p = 0;
      while (p < toks.length) {
        const t = toks[p].text;
        if (t === "let" || t === "var") {
          const name = toks[p + 1].text;
          let eq = p + 2;
          while (toks[eq].text !== "=") eq++;
          const expr = parseExpression(toks, eq + 1);
          env[name] = evaluate(expr.node, env);
          p = expr.next + 1;
        } else if (t === "return") {
          const expr = parseExpression(toks, p + 1);
          return { kind: "return", value: evaluate(expr.node, env) };
        } else if (t === "break") {
          return { kind: "break" };
        } else if (t === "if") {
          const cond = parseExpression(toks, p + 2);
          const braceOpen = cond.next + 1;
          const braceClose = findClose(toks, braceOpen, "{", "}");
          if (evaluate(cond.node, env) === true) {
            const r = execBlock(toks.slice(braceOpen + 1, braceClose), env);
            if (r) return r;
          }
          p = braceClose + 1;
        } else if (t === "for") {
          const parenClose = findClose(toks, p + 1, "(", ")");
          const hdr = toks.slice(p + 2, parenClose);
          const s1 = hdr.findIndex((x) => x.text === ";");
          const s2 = hdr.findIndex((x, i) => i > s1 && x.text === ";");
          execBlock(hdr.slice(0, s1 + 1), env);
          const condExpr = parseExpression(hdr, s1 + 1);
          const stepName = hdr[s2 + 1].text;
          const stepExpr = parseExpression(hdr, s2 + 3);
          const bOpen = parenClose + 1;
          const bClose = findClose(toks, bOpen, "{", "}");
          const loopToks = toks.slice(bOpen + 1, bClose);
          for (let guard = 0; guard < 64; guard++) {
            if (evaluate(condExpr.node, env) !== true) break;
            const r = execBlock(loopToks, env);
            if (r?.kind === "return") return r;
            if (r?.kind === "break") break;
            env[stepName] = evaluate(stepExpr.node, env);
          }
          p = bClose + 1;
        } else if (toks[p + 1]?.text === "=") {
          const expr = parseExpression(toks, p + 2);
          env[t] = evaluate(expr.node, env);
          p = expr.next + 1;
        } else {
          throw new Error(`unexpected token in wake loop: ${t}`);
        }
      }
      return undefined;
    };
    const bodyTokens = tokenize(rewrittenBody);
    return (...args) => {
      const env = {
        effects: {
          globeVesselWakeHeader: vec4(
            ud[hdrOff],
            ud[hdrOff + 1],
            ud[hdrOff + 2],
            ud[hdrOff + 3],
          ),
        },
        __functions: {
          ...WGSL_FNS,
          i32: (x) => Math.trunc(x),
          __wakeSlot: (idx) => emitters[Math.trunc(idx)],
          evaluateGlobeVesselWakeSingle: evalSingleWake,
        },
      };
      params.forEach((nm, idx) => {
        env[nm] = args[idx];
      });
      const res = execBlock(bodyTokens, env);
      assert.equal(res?.kind, "return");
      return res.value;
    };
  };

  const camWC = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(-122.45, 37.81, 40.0),
  );
  const shipLon = (-122.4535 * Math.PI) / 180.0;
  const shipLat = (37.8125 * Math.PI) / 180.0;

  // 1. Disabled / empty emitters -> 0 active count & 0 wake even at old phantom (95, 165)!
  const offUd = new Float32Array(200);
  volMod.packSceneWaterAndVesselWakeUniforms(
    offUd,
    { camera: { positionWC: camWC }, mode: SceneMode.SCENE3D },
    {
      consumer: "globe",
      globeWater: {
        vesselWakeEnabled: false,
        vesselWakeIntensity: 1.0,
        vesselWakeEmitters: [
          {
            longitudeRadians: shipLon,
            latitudeRadians: shipLat,
            vx: 11.0,
            vy: 0.0,
            lengthMeters: 90.0,
            beamMeters: 16.0,
          },
        ],
      },
    },
  );
  assert.equal(offUd[volMod.GLOBE_VESSEL_WAKE_HEADER_OFFSET], 0);

  // 2. Active real emitter at arbitrary coordinates != (95, 165) heading East (+E = (1, 0)).
  const onUd = new Float32Array(200);
  volMod.packSceneWaterAndVesselWakeUniforms(
    onUd,
    { camera: { positionWC: camWC }, mode: SceneMode.SCENE3D },
    {
      consumer: "globe",
      globeWater: {
        vesselWakeEnabled: true,
        vesselWakeIntensity: 1.0,
        vesselWakeEmitters: [
          {
            longitudeRadians: shipLon,
            latitudeRadians: shipLat,
            vx: 12.0,
            vy: 0.0,
            lengthMeters: 80.0,
            beamMeters: 14.0,
          },
          {
            x: 240.0,
            y: -190.0,
            vx: 0.0,
            vy: 10.0,
            lengthMeters: 60.0,
            beamMeters: 12.0,
          },
        ],
      },
    },
  );
  assert.equal(onUd[volMod.GLOBE_VESSEL_WAKE_HEADER_OFFSET], 2);

  const base0 = volMod.GLOBE_VESSEL_WAKE_EMITTERS_OFFSET;
  const e0 = vec4(
    onUd[base0],
    onUd[base0 + 1],
    onUd[base0 + 2],
    onUd[base0 + 3],
  );
  const e1 = vec4(
    onUd[base0 + 4],
    onUd[base0 + 5],
    onUd[base0 + 6],
    onUd[base0 + 7],
  );
  assert.ok(
    Math.hypot(e0.x - 95.0, e0.y - 165.0) > 100.0,
    "emitter ENU position must come from real vessel coordinates, not (95, 165)",
  );

  // Sample ahead of bow (s < -halfBeam) -> exact 0 wake!
  const aheadSample = evalSingleWake(
    vec2(e0.x + e0.z * 40.0, e0.y + e0.w * 40.0),
    e0,
    e1,
    3.5,
    1.0,
  );
  assert.equal(aheadSample.x, 0.0);
  assert.equal(aheadSample.y, 0.0);

  // Sample outside the 19.47° Kelvin wedge (cross-track r = 120 m at aft distance s = 100 m) -> exact 0 wake!
  const outsideWedge = evalSingleWake(
    vec2(
      e0.x - e0.z * 100.0 - e0.w * 120.0,
      e0.y - e0.w * 100.0 + e0.z * 120.0,
    ),
    e0,
    e1,
    3.5,
    1.0,
  );
  assert.equal(outsideWedge.x, 0.0);
  assert.equal(outsideWedge.y, 0.0);

  // Sample right on the 19.47° Lord Kelvin cusp arm (r ≈ s * tan(19.47°) = 120 * 0.35355 = 42.4 m) AND stern prop-wash centerline!
  const sAft = 120.0;
  const rCusp = sAft * 0.3535534;
  const onKelvinCusp = evalSingleWake(
    vec2(e0.x - e0.z * sAft - e0.w * rCusp, e0.y - e0.w * sAft + e0.z * rCusp),
    e0,
    e1,
    3.5,
    1.0,
  );
  const onPropWash = evalSingleWake(
    vec2(e0.x - e0.z * 30.0, e0.y - e0.w * 30.0),
    e0,
    e1,
    3.5,
    1.0,
  );
  assert.ok(
    Math.abs(onKelvinCusp.x) > 1e-3 || onKelvinCusp.y > 0.02,
    `Kelvin 19.47° cusp arm must produce active wave/foam, got (${onKelvinCusp.x}, ${onKelvinCusp.y})`,
  );
  assert.ok(
    onPropWash.y > 0.1,
    `stern prop-wash centerline must produce foam > 0.1, got ${onPropWash.y}`,
  );

  // Second emitter at (240, -190) heading North (0, 1) also produces independent stern wake!
  const base1 = base0 + 8;
  const e20 = vec4(
    onUd[base1],
    onUd[base1 + 1],
    onUd[base1 + 2],
    onUd[base1 + 3],
  );
  const e21 = vec4(
    onUd[base1 + 4],
    onUd[base1 + 5],
    onUd[base1 + 6],
    onUd[base1 + 7],
  );
  const stern2 = evalSingleWake(vec2(240.0, -225.0), e20, e21, 3.5, 1.0);
  assert.ok(
    stern2.y > 0.08,
    "second vessel emitter must produce independent wake",
  );

  // Full multi-emitter loop `computeKelvinVesselWake` consuming `effects.globeVesselWakeHeader` + `effects.globeVesselWakeEmitters`:
  const evalOffLoop = buildWakeLoopEvaluator(offUd);
  const phantomSample = evalOffLoop(vec2(95.0, 165.0), 3.5, 1.0);
  assert.equal(phantomSample.x, 0.0);
  assert.equal(phantomSample.y, 0.0);

  const evalOnLoop = buildWakeLoopEvaluator(onUd);
  const fullPropWash1 = evalOnLoop(
    vec2(e0.x - e0.z * 30.0, e0.y - e0.w * 30.0),
    3.5,
    1.0,
  );
  const fullStern2 = evalOnLoop(vec2(240.0, -225.0), 3.5, 1.0);
  assert.ok(
    fullPropWash1.y > 0.1 && fullStern2.y > 0.08,
    `computeKelvinVesselWake loop must superpose all active GlobeWater emitters, got (${fullPropWash1.y}, ${fullStern2.y})`,
  );
}

test("3. DEF B29 (NEW-WATER-VESSEL-WAKE-NOT-WIRED): GlobeTerrain.wgsl ENHANCED_OCEAN consumes real GlobeWater emitters with Lord Kelvin 19.47° V-wakes and zero phantom ship", async () => {
  const volMod =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUSceneWaterVolume.js");
  const enhancedSrc = preprocess(
    globeWgsl,
    ShaderDefine.HAS_WATER_MASK,
    ShaderDefineHi.ENHANCED_OCEAN,
    0,
  );
  assert.ok(!enhancedSrc.includes("vec2<f32>(95.0, 165.0)"));
  assert.doesNotThrow(() => validateWgsl(enhancedSrc));
  runGlobeKelvinWakeAssertions(enhancedSrc, volMod);
});

test("4. BEHAVIOURAL MUTANTS: hardcoded Earth curvature (NIT-2), broken globe.show=false coupling, and phantom/inert vessel wake all fail with AssertionError", async () => {
  const volMod =
    await import("../../packages/engine/Source/Renderer/WebGPU/WebGPUSceneWaterVolume.js");

  // Mutant A: Hardcode 1.0 / 6371008.8 in ModelPBRComplete.wgsl instead of effects.globeWaterStyle2.z (NIT-2 regression)!
  const volumeSrc = preprocess(
    modelFullWgsl,
    0,
    0,
    ShaderDefineExt.WATER_SCENE_VOLUME,
  );
  const hardcodedEarthMutant = mutateOrFail(
    volumeSrc,
    (s) =>
      s.replace(
        "let invCurvatureRadius = max(effects.globeWaterStyle2.z, 0.0);",
        "let invCurvatureRadius = 1.0 / 6371008.8;",
      ),
    "M-VOL-1 hardcoded Earth radius",
  );
  assert.throws(
    () => {
      const invWgs84 = volMod.computeLocalMeanInverseCurvature(
        Ellipsoid.WGS84,
        0.4,
        SceneMode.SCENE3D,
      );
      const invMoon = volMod.computeLocalMeanInverseCurvature(
        Ellipsoid.MOON,
        0.4,
        SceneMode.SCENE3D,
      );
      const eWgs = compileModelVolumeEvaluators(hardcodedEarthMutant, {
        sceneWaterOptics: vec4(1.0, -5.0, 1.0, 4.2),
        sceneWaterSurface: vec4(0.0, 0.0, 1.0, 0.6),
        globeWaterStyle2: vec4(0.85, 1.2, invWgs84, 1.0),
      });
      const eMoon = compileModelVolumeEvaluators(hardcodedEarthMutant, {
        sceneWaterOptics: vec4(1.0, -5.0, 1.0, 4.2),
        sceneWaterSurface: vec4(0.0, 0.0, 1.0, 0.6),
        globeWaterStyle2: vec4(0.85, 1.2, invMoon, 1.0),
      });
      const hWgs = eWgs.heightAndWetness(vec(6000.0, 0.0, -5.0)).x;
      const hMoon = eMoon.heightAndWetness(vec(6000.0, 0.0, -5.0)).x;
      assert.ok(hMoon > hWgs * 3.2);
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant B: Drop OceanSurfacePrimitive check in isSceneWaterVolumeActive (breaking globe.show = false)!
  const volPath = path.join(
    ENGINE_SRC,
    "Renderer/WebGPU/WebGPUSceneWaterVolume.js",
  );
  const volSrc = fs.readFileSync(volPath, "utf8").replace(/\r\n/g, "\n");
  const mutVolMod = await bundle({
    path: volPath,
    source: volSrc,
    real: ["defined.js"],
    mutate: (t) => t.replace("op?.show === true ||", "false ||"),
    label: "M-VOL-2 drop globe.show=false ocean coupling",
  });
  assert.throws(
    () => {
      assert.equal(
        mutVolMod.isSceneWaterVolumeActive({
          frameNumber: 7,
          _oceanSceneWaterPrimitive: { show: true, isDestroyed: () => false },
          _oceanSceneWaterFrame: 7,
        }),
        true,
      );
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant C: Make evaluateGlobeVesselWakeSingle inert (`if (true || openWaterGate <= 0.12)`).
  const enhancedSrc = preprocess(
    globeWgsl,
    ShaderDefine.HAS_WATER_MASK,
    ShaderDefineHi.ENHANCED_OCEAN,
    0,
  );
  const inertWakeMutant = mutateOrFail(
    enhancedSrc,
    (s) =>
      s.replace(
        "if (openWaterGate <= 0.12) {",
        "if (true || openWaterGate <= 0.12) {",
      ),
    "M-VOL-3 inert globe vessel wake",
  );
  assert.throws(
    () => {
      runGlobeKelvinWakeAssertions(inertWakeMutant, volMod);
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant D (M-AZ-9a): Make applyModelSubmergedWaterVolume wrapper inert (`if (true || sample.enabled == false ...)`).
  const inertWrapperMutant = mutateOrFail(
    volumeSrc,
    (s) =>
      s.replace(
        "if (sample.enabled == false || sample.hWater >= 0.0) {",
        "if (true || sample.enabled == false || sample.hWater >= 0.0) {",
      ),
    "M-AZ-9a inert applyModelSubmergedWaterVolume wrapper",
  );
  assert.throws(
    () => {
      const evalMut = compileModelVolumeEvaluators(inertWrapperMutant, {
        sceneWaterOptics: vec4(1.0, -5.0, 1.0, 4.2),
        sceneWaterSurface: vec4(0.0, 0.0, 1.0, 0.6),
        globeWaterStyle2: vec4(0.85, 1.2, 1.0 / 6371008.8, 1.0),
      });
      const out = evalMut.applyVolume(
        vec(0.8, 0.8, 0.8),
        {
          enabled: true,
          hWater: -8.0,
          horizUV: vec2(2.3, -1.7),
          upWC: vec(0.0, 0.0, 1.0),
        },
        vec(0.0, 0.0, 1.0),
      );
      assert.ok(out.x < 0.8 * 0.4);
    },
    { code: "ERR_ASSERTION" },
  );
});
