// water-globe-continuum-worldlock.spec.mjs — Layer-4 enhanced-ocean world-lock,
// seam-continuity, coarse wave-group anti-tiling, categorical river sampling,
// ochre-river specular retention, celestial variance coupling, and 2D fade pins.
// @purpose Executes the real CPU tile/camera wave-phase packers and shipped GlobeTerrain.wgsl ENHANCED_OCEAN shader code via wgsl-mini-eval to prove camera-pan world-lock, cross-tile and antimeridian seam continuity, ~1.2 km wave-group anti-tiling, point-loaded river classification/tangent safety, ochre-river mask retention, lighting/moon/celestial coupling, and 2D/CV highlight fade, with behavioral inertness mutants MB1, MB2/MX1, MX2, M_GROUP, MB6, M_OCHRE_RIVER, and M_2D_HIGHLIGHT_FADE.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import {
  ShaderDefineHi,
  preprocess,
  readEngineShader,
} from "./lib/wgsl-variant.mjs";
import {
  BUILTINS,
  compileFunction,
  evaluate,
  isVec,
  laneCount,
  laneValues,
  parseExpression,
  stripComments,
  tokenize,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const engine = path.join(root, "packages", "engine", "Source");
const webgpu = path.join(engine, "Renderer", "WebGPU");
const engineUrl = (rel) => {
  const eng = path.join(engine, rel);
  if (!fs.existsSync(eng) && rel.startsWith("Core/")) {
    const core = path.join(
      root,
      "packages",
      "core",
      "Source",
      rel.slice("Core/".length),
    );
    if (fs.existsSync(core)) {
      return pathToFileURL(core).href;
    }
  }
  return pathToFileURL(eng).href;
};

const { default: Cartesian3 } = await import(engineUrl("Core/Cartesian3.js"));
const { default: Cartographic } = await import(
  engineUrl("Core/Cartographic.js")
);
const { default: Ellipsoid } = await import(engineUrl("Core/Ellipsoid.js"));
const { default: Rectangle } = await import(engineUrl("Core/Rectangle.js"));
const { default: Transforms } = await import(engineUrl("Core/Transforms.js"));

const ub = await bundle({
  path: path.join(webgpu, "__water-continuum-spec.ts"),
  source: [
    'export { createTileUniformBuffer } from "./WebGPUGlobeSurfaceTileUB.js";',
    'export { OCEAN_GROUP_REPEATS, resolveWaterCameraLanes, writeWaterCameraTail } from "./WebGPUGlobeSurfaceWaterUB.js";',
    'export { OCEAN_WAVE_PHASE_A_OFFSET, OCEAN_WAVE_PHASE_B_OFFSET, TILE_UNIFORM_FLOATS, WATER_CAMERA_CONTROL_OFFSET, WATER_WAVE_GROUP_CONTROL_OFFSET, CAMERA_UNIFORM_FLOATS } from "./WebGPUGlobeSurfaceTypes.js";',
  ].join("\n"),
  real: [
    "WebGPUGlobeSurfaceTileUB.ts",
    "WebGPUGlobeSurfaceTileBlocksUB.ts",
    "WebGPUGlobeSurfaceTypes.ts",
    "WebGPUGlobeSurfaceWaterUB.ts",
    "WebGPUGlobeSurfaceCameraUB.ts",
    "WebGPUGlobeSurfaceCameraBlocksUB.ts",
    "WebGPUGlobeTunables.ts",
    "WebGPUVectorTileResources.ts",
    "WebGPUGlobeLightingFade.ts",
    "CelestialWaterReflection.js",
    "GlobeNightImagery.js",
    "GlobeOceanWaveClock.js",
    "GlobeSurfaceWeathering.ts",
    "SceneMode.js",
  ],
  realDir: path.join(engine, "Core"),
  preseed: [
    path.join(webgpu, "WebGPUGlobeSurfaceTileUB.ts"),
    path.join(webgpu, "WebGPUGlobeSurfaceTileBlocksUB.ts"),
    path.join(webgpu, "WebGPUGlobeSurfaceCameraUB.ts"),
    path.join(webgpu, "WebGPUGlobeSurfaceCameraBlocksUB.ts"),
    path.join(webgpu, "WebGPUGlobeSurfaceWaterUB.ts"),
  ],
  stubSources: {
    "../../Core/TideModel.js":
      "export default { equilibriumHeight() { return 0.0; } };",
    "./WebGPUGlobeFragmentDebug.js":
      "export const getActiveDebugSentinel = () => null;",
  },
});
const {
  OCEAN_WAVE_PHASE_A_OFFSET,
  OCEAN_WAVE_PHASE_B_OFFSET,
  TILE_UNIFORM_FLOATS,
  WATER_CAMERA_CONTROL_OFFSET,
  WATER_WAVE_GROUP_CONTROL_OFFSET,
  CAMERA_UNIFORM_FLOATS,
  createTileUniformBuffer,
  OCEAN_GROUP_REPEATS,
  resolveWaterCameraLanes,
  writeWaterCameraTail,
} = ub;

const RAW_GLOBE_WGSL = readEngineShader(
  "Shaders/WebGPU/Globe/GlobeTerrain.wgsl",
);
const ENHANCED_UW_WGSL = stripComments(
  preprocess(
    RAW_GLOBE_WGSL,
    0,
    (ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.UNDERWATER_OPTICS) >>> 0,
  ),
);
const compileWgslFn = (src, name, globals) =>
  compileFunction(src.replace(/,(\s*\))/g, "$1"), name, globals);

function withSwizzles(v) {
  if (!isVec(v)) return v;
  const n = laneCount(v);
  const base =
    n === 2
      ? vec2(v.x, v.y)
      : n === 3
        ? vec(v.x, v.y, v.z)
        : { x: v.x, y: v.y, z: v.z, w: v.w };
  const props = {
    xy: { get: () => withSwizzles(vec2(v.x, v.y)) },
    yx: { get: () => withSwizzles(vec2(v.y, v.x)) },
    r: { get: () => v.x },
    g: { get: () => v.y },
  };
  if (n >= 3) {
    props.xyz = { get: () => withSwizzles(vec(v.x, v.y, v.z)) };
    props.b = { get: () => v.z };
  }
  if (n === 4) {
    props.zw = { get: () => withSwizzles(vec2(v.z, v.w)) };
    props.a = { get: () => v.w };
  }
  return Object.defineProperties(base, props);
}

function makeVecCtor(arity) {
  return (...args) => {
    const flat = [];
    for (const arg of args) {
      if (isVec(arg)) flat.push(...laneValues(arg));
      else flat.push(arg);
    }
    if (flat.length === 1) while (flat.length < arity) flat.push(flat[0]);
    assert.equal(flat.length, arity, `vec${arity} expected ${arity} lanes`);
    if (arity === 2) return withSwizzles(vec2(flat[0], flat[1]));
    if (arity === 3) return withSwizzles(vec(flat[0], flat[1], flat[2]));
    return withSwizzles(vec4(flat[0], flat[1], flat[2], flat[3]));
  };
}

const V2 = makeVecCtor(2);
const V3 = makeVecCtor(3);
const V4 = makeVecCtor(4);
const liftUnary = (fn) => (x) =>
  isVec(x) ? makeVecCtor(laneCount(x))(...laneValues(x).map(fn)) : fn(x);
const fractScalar = (x) => x - Math.floor(x);

function readShaderConstants(src, floatNames, vec3Names) {
  const fnMap = { vec3: makeVecCtor(3) };
  const out = { __functions: fnMap };
  for (const name of floatNames) {
    const m = new RegExp(
      `\\bconst\\s+${name}\\s*:\\s*f32\\s*=\\s*([^;]+);`,
    ).exec(src);
    assert.ok(m !== null, `missing WGSL float constant ${name}`);
    out[name] = evaluate(parseExpression(tokenize(m[1]), 0).node, out);
  }
  for (const name of vec3Names) {
    const m = new RegExp(
      `\\bconst\\s+${name}\\s*:\\s*vec3<f32>\\s*=\\s*([^;]+);`,
    ).exec(src);
    assert.ok(m !== null, `missing WGSL vec3 constant ${name}`);
    out[name] = evaluate(parseExpression(tokenize(m[1]), 0).node, out);
  }
  delete out.__functions;
  return out;
}

const SHADER_CONSTS = readShaderConstants(
  ENHANCED_UW_WGSL,
  [
    "PI",
    "OCEAN_OCTAVE_REPEATS_1",
    "OCEAN_OCTAVE_REPEATS_2",
    "OCEAN_OCTAVE_REPEATS_3",
    "OCEAN_GROUP_REPEATS",
    "OCEAN_SEABED_REPEATS",
    "CELESTIAL_WATER_F0",
    "CELESTIAL_DISC_WIDEN",
    "CELESTIAL_MIN_ROUGHNESS",
    "CELESTIAL_DISTANCE_ROUGHEN",
    "CELESTIAL_MOON_RISE_SIN",
    "CELESTIAL_NIGHT_BAND_SIN",
  ],
  ["CELESTIAL_SUN_TINT", "CELESTIAL_MOON_TINT"],
);

function makeWgslGlobals(extra = {}) {
  const baseFunctions = {
    vec2: V2,
    vec3: V3,
    vec4: V4,
    fract: liftUnary(fractScalar),
    sin: liftUnary(Math.sin),
    cos: liftUnary(Math.cos),
    exp: liftUnary(Math.exp),
    abs: liftUnary(Math.abs),
    sqrt: liftUnary(Math.sqrt),
    asin: liftUnary(Math.asin),
    acos: liftUnary(Math.acos),
    atan2: (y, x) => Math.atan2(y, x),
    step: (e, x) => {
      if (!isVec(x)) return x < e ? 0.0 : 1.0;
      const xv = laneValues(x);
      const ev = isVec(e) ? laneValues(e) : xv.map(() => e);
      return makeVecCtor(xv.length)(
        ...xv.map((v, i) => (v < ev[i] ? 0.0 : 1.0)),
      );
    },
    mix: (a, b, t) => {
      if (!isVec(a) && !isVec(b)) return a + (b - a) * t;
      const av = isVec(a) ? laneValues(a) : laneValues(b).map(() => a);
      const bv = isVec(b) ? laneValues(b) : laneValues(a).map(() => b);
      const tv = isVec(t) ? laneValues(t) : av.map(() => t);
      return makeVecCtor(av.length)(
        ...av.map((v, i) => v + (bv[i] - v) * tv[i]),
      );
    },
    clamp: (...args) => withSwizzles(BUILTINS.clamp(...args)),
    smoothstep: (...args) => withSwizzles(BUILTINS.smoothstep(...args)),
    max: (...args) => withSwizzles(BUILTINS.max(...args)),
    min: (...args) => withSwizzles(BUILTINS.min(...args)),
    normalize: (...args) => withSwizzles(BUILTINS.normalize(...args)),
    select: (fVal, tVal, cond) => withSwizzles(cond ? tVal : fVal),
    reflect: (i, n) => {
      const k = 2.0 * BUILTINS.dot(n, i);
      return V3(i.x - k * n.x, i.y - k * n.y, i.z - k * n.z);
    },
    ...(extra.__functions ?? {}),
  };
  return { ...SHADER_CONSTS, ...extra, __functions: baseFunctions };
}

function sliceExactlyOnce(src, startAnchor, endAnchor) {
  const n = src.split(startAnchor).length - 1;
  assert.equal(n, 1, `start anchor count=${n}: ${startAnchor}`);
  const rest = src.slice(src.indexOf(startAnchor));
  const endIdx = rest.indexOf(endAnchor);
  assert.ok(endIdx >= 0, `missing end anchor: ${endAnchor}`);
  return rest.slice(0, endIdx);
}

function packRealTileAndCameraPhases(rectangle, enhanced = true) {
  let tileArr = null;
  const fs = {
    mode: 3,
    frameNumber: 1,
    context: {
      uniformAllocator: {
        allocateAndWrite(d) {
          tileArr = new Float32Array(
            d.buffer,
            d.byteOffset,
            TILE_UNIFORM_FLOATS,
          ).slice();
          return { buffer: {}, offset: 0 };
        },
      },
    },
  };
  const tile = { level: 11, x: 245, y: 812, rectangle };
  const tp = {
    enableEnhancedOcean: enhanced,
    showWaterEffect: true,
    oceanTideEnabled: false,
  };
  const surfaceTile = {
    renderedMesh: { center: new Cartesian3(0, 0, 0) },
    waterMaskTexture: {},
  };
  const host = {
    _tileUniformData: new Float32Array(TILE_UNIFORM_FLOATS),
    _tileUniformU32View: new Uint32Array(TILE_UNIFORM_FLOATS),
    _diagShouldLog: () => false,
    _diagLastLayerCountLogMs: 0,
    _diagLastFogLogMs: 0,
    _diagFogMissingLogged: true,
  };
  createTileUniformBuffer(host, {}, surfaceTile, tp, fs, tile, [], false);
  assert.ok(tileArr !== null, "expected real createTileUniformBuffer output");
  const cam = new Float32Array(CAMERA_UNIFORM_FLOATS);
  const lanes = resolveWaterCameraLanes({}, tp, undefined, {
    mode: 3,
    frameNumber: 1,
  });
  writeWaterCameraTail(cam, WATER_CAMERA_CONTROL_OFFSET, lanes, tile, enhanced);
  const slice4 = (arr, off) => V4(...arr.subarray(off, off + 4));
  return {
    oceanWavePhaseA: slice4(tileArr, OCEAN_WAVE_PHASE_A_OFFSET),
    oceanWavePhaseB: slice4(tileArr, OCEAN_WAVE_PHASE_B_OFFSET),
    waterWaveGroupControl: slice4(cam, WATER_WAVE_GROUP_CONTROL_OFFSET),
  };
}

function buildWorldPhaseEvaluator(wgslSrc = ENHANCED_UW_WGSL) {
  // The slice stops before the hydro-flow block (binding 14); the wrappers
  // bind its locals at their values with no hydro source (header0.x = 0:
  // flow inactive, zero current, zero hydro tide shift).
  const worldRepSlice = sliceExactlyOnce(
    wgslSrc,
    "let worldRep1 = tile.oceanWavePhaseA.xy + euvLocal * OCEAN_OCTAVE_REPEATS_1;",
    "let hydroFlowActive = hydroFlowBuffer.header0.x > 0.5;",
  );
  const subHarmonicSlice = sliceExactlyOnce(
    wgslSrc,
    // The call's arguments are left to the behaviour checks (MB1 and
    // MX-group-cross-phase mutate them).
    "let stochasticWave = evaluateOceanWaveGroup(",
    "let gradAx =",
  );
  const microSlice = sliceExactlyOnce(
    wgslSrc,
    "let microPhase = fract(",
    "var riverFlowAdvection = vec2<f32>(0.0);",
  );
  const microGustSlice = sliceExactlyOnce(
    wgslSrc,
    "let microAdv = riverFlowAdvection * 0.25;",
    "  }\n  let slickDamping =",
  )
    .replace("catsPawGust =", "let outCatsPawGust =")
    .replace("surfactantSlick =", "let outSurfactantSlick =");
  const reefSlice = sliceExactlyOnce(
    wgslSrc,
    "let reefPhase = fract(worldGroupRep) * 6.2831853;",
    "  }\n  let refractedRipple =",
  ).replace("reefShoalPattern =", "let outReefShoalPattern =");
  const mesoSlice = sliceExactlyOnce(
    wgslSrc,
    "let mesoStochastic = evaluateStochasticWaveField(worldGroupRep, underwaterClock * 0.35, vec2<f32>(0.0));",
    "  }\n\n  let coastalSwellBand =",
  ).replace("mesoSurfaceMod =", "let outMesoSurfaceMod =");
  const swellSlice = sliceExactlyOnce(
    wgslSrc,
    "let swellStochastic = evaluateStochasticWaveField(worldGroupRep, underwaterClock, vec2<f32>(0.0));",
    "  }\n\n  let coastalHomogenizeGate =",
  ).replace("coastalSwellTrain =", "let outCoastalSwellTrain =");
  const causticPhaseSlice = sliceExactlyOnce(
    wgslSrc,
    "let causticWorldPhase = fract(worldRep3) * 6.2831853;",
    "let lensEnuFromEye =",
  );
  const submergedCoordSlice = sliceExactlyOnce(
    wgslSrc,
    "let horizAngle = eyePlanar.x / max(distance, 14.0);",
    "let manualDiveGate =",
  );
  // One-line wiring sites taken from the shader itself, so a camera-relative
  // term added to any of them reaches the evaluator.
  const oneLine = (anchor) =>
    `${sliceExactlyOnce(wgslSrc, anchor, ";\n").trimEnd()};`;
  const seabedSlice = sliceExactlyOnce(
    wgslSrc,
    "let seabedRep = ",
    "let fetchWaveAttenuation =",
  );
  const seabedLayerSlice = [
    oneLine("let sp = "),
    oneLine("let spAbyss = "),
  ].join("\n  ");
  const localEnuSlice = oneLine("let localEnuMeters = ");
  const swampPhaseSlice = oneLine("let swampGroupPhase = ");

  const surfFnSrc = sliceExactlyOnce(
    wgslSrc,
    "fn computeShoreSurfRollersAndSwash(",
    "fn computePolarSeaIceAndGlacialPlume(",
  ).replace("if (!hasShallowBathymetry)", "if (hasShallowBathymetry == false)");

  const globals = makeWgslGlobals({
    camera: {
      ellipsoidInverseRadiiX: 1.0 / Ellipsoid.WGS84.radii.x,
      ellipsoidInverseRadiiZ: 1.0 / Ellipsoid.WGS84.radii.z,
      waterWaveGroupControl: makeVecCtor(4)(0, 0, 0, 0),
    },
    tile: {
      oceanWavePhaseA: makeVecCtor(4)(0, 0, 0, 0),
      oceanWavePhaseB: makeVecCtor(4)(0, 0, 0, 0),
    },
  });
  globals.__functions.evaluateStochasticWaveField = compileWgslFn(
    wgslSrc,
    "evaluateStochasticWaveField",
    globals,
  );
  // The surface call goes through the group wrapper, which adds the
  // seabed-lattice cross phase (camera.waterWaveGroupControl.zw).
  globals.__functions.evaluateOceanWaveGroup = compileWgslFn(
    wgslSrc,
    "evaluateOceanWaveGroup",
    globals,
  );
  globals.__functions.ellipsoidMeanRadius = compileWgslFn(
    wgslSrc,
    "ellipsoidMeanRadius",
    globals,
  );
  const evalSurf = compileWgslFn(
    surfFnSrc,
    "computeShoreSurfRollersAndSwash",
    globals,
  );
  const evalCaustics = compileWgslFn(
    wgslSrc,
    "computePhoticSeafloorCaustics",
    globals,
  );

  const wrapperSrc = `
fn __evalWorldLockedContinuum(uv: vec2<f32>, sphereDir: vec3<f32>, t: f32, enuFromEye: vec2<f32>) -> vec4<f32> {
  let spanNorm = tile.oceanWavePhaseB.zw;
  let euvLocal = uv * spanNorm;
  let euvDx = vec2<f32>(1.0e-5, 0.0);
  let euvDy = vec2<f32>(0.0, 1.0e-5);
  ${worldRepSlice}
  let hydroFlowActive = false;
  let hydroFlow = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  let hydroCosLatInv = 1.0;
  let oceanCurrentShift = vec2<f32>(0.0, 0.0);
  ${subHarmonicSlice}
  ${microSlice}
  let riverFlowAdvection = vec2<f32>(0.0, 0.0);
  let underwaterClock = t;
  let microSurfaceGate = 0.85;
  let fetchWaveAttenuation = 0.90;
  ${microGustSlice}
  ${reefSlice}
  let mesoBandWeight = 0.75;
  let highlightFade = 1.0;
  ${mesoSlice}
  let coastalSwellBand = 0.65;
  let waveTangentSlope = vec2<f32>(0.08, -0.05);
  ${swellSlice}
  ${causticPhaseSlice}
  ${seabedSlice}
  let eyePlanar = vec2<f32>(3.0, 40.0);
  let distance = 45.0;
  ${submergedCoordSlice}
  ${seabedLayerSlice}
  return vec4<f32>(
    groupEnvelope + fract(coordRotA.x) * 0.1 + outCoastalSwellTrain,
    outCatsPawGust + outSurfactantSlick + outReefShoalPattern,
    outMesoSurfaceMod.z * 100.0 + periodicCausticUV.x + periodicCausticUV.y,
    sp.x + sp.y + spAbyss.x + spAbyss.y
  );
}`;
  const evalContinuum = compileWgslFn(
    wrapperSrc,
    "__evalWorldLockedContinuum",
    globals,
  );
  // The coordinate the shore-surf call receives and the swamp phase, both read
  // from the shader's own binding lines.
  const sitesSrc = `
fn __evalWorldLockedSites(uv: vec2<f32>, t: f32, enuFromEye: vec2<f32>) -> vec4<f32> {
  let spanNorm = tile.oceanWavePhaseB.zw;
  let euvLocal = uv * spanNorm;
  ${worldRepSlice}
  ${localEnuSlice}
  ${swampPhaseSlice}
  return vec4<f32>(swampGroupPhase.x, swampGroupPhase.y, localEnuMeters.x, localEnuMeters.y);
}`;
  const evalSites = compileWgslFn(sitesSrc, "__evalWorldLockedSites", globals);

  return (
    rectangle,
    lonDeg,
    latDeg,
    cameraShiftEnuMeters = [0, 0],
    t = 12.5,
  ) => {
    const packed = packRealTileAndCameraPhases(rectangle, true);
    globals.tile.oceanWavePhaseA = packed.oceanWavePhaseA;
    globals.tile.oceanWavePhaseB = packed.oceanWavePhaseB;
    globals.camera.waterWaveGroupControl = packed.waterWaveGroupControl;

    const lonRad = (lonDeg * Math.PI) / 180.0;
    const latRad = (latDeg * Math.PI) / 180.0;
    const u = (lonRad - rectangle.west) / rectangle.width;
    const v = (latRad - rectangle.south) / rectangle.height;
    const posWC = Ellipsoid.WGS84.cartographicToCartesian(
      new Cartographic(lonRad, latRad, 0.0),
    );
    const enu = Transforms.eastNorthUpToFixedFrame(posWC, Ellipsoid.WGS84);
    const east = new Cartesian3(enu[0], enu[1], enu[2]);
    const north = new Cartesian3(enu[4], enu[5], enu[6]);
    const deltaWC = Cartesian3.fromElements(
      -east.x * cameraShiftEnuMeters[0] - north.x * cameraShiftEnuMeters[1],
      -east.y * cameraShiftEnuMeters[0] - north.y * cameraShiftEnuMeters[1],
      -east.z * cameraShiftEnuMeters[0] - north.z * cameraShiftEnuMeters[1],
    );
    const enuFromEye = V2(
      Cartesian3.dot(deltaWC, east),
      Cartesian3.dot(deltaWC, north),
    );
    const zScale = (Ellipsoid.WGS84.radii.x / Ellipsoid.WGS84.radii.z) ** 2;
    const scaled = Cartesian3.normalize(
      new Cartesian3(posWC.x, posWC.y, posWC.z * zScale),
      new Cartesian3(),
    );
    const continuum = evalContinuum(
      V2(u, v),
      V3(scaled.x, scaled.y, scaled.z),
      t,
      enuFromEye,
    );
    const euvLocal = V2(
      u * packed.oceanWavePhaseB.z,
      v * packed.oceanWavePhaseB.w,
    );
    const rep = (p, k) => V2(p.x + euvLocal.x * k, p.y + euvLocal.y * k);
    const worldRep1 = rep(
      packed.oceanWavePhaseA,
      SHADER_CONSTS.OCEAN_OCTAVE_REPEATS_1,
    );
    const worldGroupRep = rep(
      packed.waterWaveGroupControl,
      SHADER_CONSTS.OCEAN_GROUP_REPEATS,
    );
    const worldRep3 = rep(
      packed.oceanWavePhaseB,
      SHADER_CONSTS.OCEAN_OCTAVE_REPEATS_3,
    );
    const stochastic = globals.__functions.evaluateOceanWaveGroup(
      worldGroupRep,
      euvLocal,
      t,
    );
    const sites = evalSites(V2(u, v), t, enuFromEye);
    // The surf call receives the coordinate the shader binds; it must equal
    // the world-locked phase modulo the unit period.
    const surfCoord = V2(sites.z, sites.w);
    for (const lane of ["x", "y"]) {
      const d = fractScalar(surfCoord[lane] - worldRep1[lane] + 0.5) - 0.5;
      assert.ok(
        Math.abs(d) <= 1e-3,
        `shore-surf coordinate ${lane} is not the world-locked octave phase (off by ${d})`,
      );
    }
    const surf = evalSurf(0.55, -2.2, t, 180.0, surfCoord);
    const causticUv = V2(
      Math.sin(fractScalar(worldRep3.x) * 6.2831853) * 0.45 + 0.02,
      Math.cos(fractScalar(worldRep3.y) * 6.2831853) * 0.45 - 0.01,
    );
    const caustics = evalCaustics(causticUv, 6.0, 0.85, t, 45.0);
    return { continuum, stochastic, surf, caustics, swamp: sites };
  };
}

function assertContinuumMatch(a, b, tol, label) {
  for (const lane of ["x", "y", "z", "w"]) {
    assert.ok(
      Math.abs(a.continuum[lane] - b.continuum[lane]) <= tol,
      `${label}: continuum.${lane} drifted (${a.continuum[lane]} vs ${b.continuum[lane]})`,
    );
    assert.ok(
      Math.abs(a.stochastic[lane] - b.stochastic[lane]) <= tol,
      `${label}: stochastic.${lane} drifted (${a.stochastic[lane]} vs ${b.stochastic[lane]})`,
    );
    assert.ok(
      Math.abs(a.surf[lane] - b.surf[lane]) <= tol,
      `${label}: surf.${lane} drifted (${a.surf[lane]} vs ${b.surf[lane]})`,
    );
  }
  for (const lane of ["x", "y", "z"]) {
    assert.ok(
      Math.abs(a.caustics[lane] - b.caustics[lane]) <= tol,
      `${label}: caustics.${lane} drifted (${a.caustics[lane]} vs ${b.caustics[lane]})`,
    );
  }
  for (const lane of ["x", "y"]) {
    assert.ok(
      Math.abs(a.swamp[lane] - b.swamp[lane]) <= tol,
      `${label}: swamp group phase ${lane} drifted (${a.swamp[lane]} vs ${b.swamp[lane]})`,
    );
  }
}

test("world-lock pan invariance: +50 m and +250 m camera pans keep wave, micro, surf, caustic, and submerged phases fixed", () => {
  const evalAt = buildWorldPhaseEvaluator();
  const rect = Rectangle.fromDegrees(-158.0, 21.0, -157.5, 21.5);
  const base = evalAt(rect, -157.842, 21.276, [0, 0]);
  const pan50 = evalAt(rect, -157.842, 21.276, [50.0, -30.0]);
  const pan250 = evalAt(rect, -157.842, 21.276, [250.0, 180.0]);
  assertContinuumMatch(base, pan50, 1e-12, "+50 m camera pan");
  assertContinuumMatch(base, pan250, 1e-12, "+250 m camera pan");
});

test("cross-tile and ±180° antimeridian seam continuity: adjacent quadtree tiles and dateline wrap match without phase jumps", () => {
  const evalAt = buildWorldPhaseEvaluator();
  // Level-11 geographic quadtree tile width (360° / 4096 = 0.087890625°).
  const span = 360.0 / 4096.0;
  const r = Rectangle.fromDegrees;
  const westTile = r(-157.5 - span, 21.25, -157.5, 21.25 + span);
  const eastTile = r(-157.5, 21.25, -157.5 + span, 21.25 + span);
  assertContinuumMatch(
    evalAt(westTile, -157.5, 21.29),
    evalAt(eastTile, -157.5, 21.29),
    5e-4,
    "east-west tile seam",
  );
  const southTile = r(-157.5, 21.25 - span, -157.5 + span, 21.25);
  const northTile = r(-157.5, 21.25, -157.5 + span, 21.25 + span);
  assertContinuumMatch(
    evalAt(southTile, -157.46, 21.25),
    evalAt(northTile, -157.46, 21.25),
    5e-4,
    "north-south tile seam",
  );
  const antiEast = r(180.0 - span, -6.25, 180.0, -6.25 + span);
  const antiWest = r(-180.0, -6.25, -180.0 + span, -6.25 + span);
  assertContinuumMatch(
    evalAt(antiEast, 180.0, -6.21),
    evalAt(antiWest, -180.0, -6.21),
    5e-4,
    "±180° antimeridian seam",
  );
});

// East-west shifts of the surface wave-group field at the equator. The field
// reads two integer lattices, the group lattice (OCEAN_GROUP_REPEATS) and the
// seabed lattice that gives each surface direction its cross phase
// (OCEAN_SEABED_REPEATS). It repeats exactly only where both wrap together:
// 33396 and 1000 share the factor 4, so a quarter turn is the shortest exact
// east-west repeat, and one group cell (1 / 33396 turn, ~1.2 km) no longer is.
function groupTilingDeltas(evalAt) {
  const rect = Rectangle.fromDegrees(-140.0, -0.5, -139.0, 0.5);
  const baseLon = -139.5;
  const at0 = evalAt(rect, baseLon, 0.0);
  // A long shift is read in the tile that holds it, as a render would: the
  // tile span is packed as f32, so extrapolating one tile by a quarter turn
  // would measure the packing error instead of the field.
  const delta = (turns, ownTile = false) => {
    const lon = baseLon + 360.0 * turns;
    const at = ownTile
      ? evalAt(Rectangle.fromDegrees(lon - 0.5, -0.5, lon + 0.5, 0.5), lon, 0.0)
      : evalAt(rect, lon, 0.0);
    return {
      env: Math.abs(at0.stochastic.z - at.stochastic.z),
      warp:
        Math.abs(at0.stochastic.x - at.stochastic.x) +
        Math.abs(at0.stochastic.y - at.stochastic.y),
    };
  };
  return {
    step150m: delta(1 / SHADER_CONSTS.OCEAN_OCTAVE_REPEATS_1),
    groupCell: delta(1 / OCEAN_GROUP_REPEATS),
    quarterTurn: delta(0.25, true),
  };
}

test("coarse wave-group anti-tiling (W4A-F7): 150 m and 1 / 33396 (~1.2 km) equatorial steps break periodicity while a quarter turn repeats cleanly", () => {
  assert.equal(OCEAN_GROUP_REPEATS, 33396.0);
  assert.equal(SHADER_CONSTS.OCEAN_GROUP_REPEATS, 33396.0);
  assert.equal(SHADER_CONSTS.OCEAN_SEABED_REPEATS, 1000.0);
  const d = groupTilingDeltas(buildWorldPhaseEvaluator());
  assert.ok(
    d.step150m.env > 1e-3 && d.step150m.warp > 1e-3,
    `150 m shift must not tile: ${JSON.stringify(d.step150m)}`,
  );
  assert.ok(
    d.groupCell.env > 1e-3 && d.groupCell.warp > 1e-3,
    `one group cell (~1.2 km) must not tile: ${JSON.stringify(d.groupCell)}`,
  );
  assert.ok(
    d.quarterTurn.env < 5e-5 && d.quarterTurn.warp < 5e-5,
    `a quarter turn must repeat cleanly: ${JSON.stringify(d.quarterTurn)}`,
  );
});

// Top-level comma split of a WGSL argument or parameter list.
function splitTopLevel(listText) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < listText.length; i++) {
    const ch = listText[i];
    if (ch === "(" || ch === "<") depth++;
    else if (ch === ")" || ch === ">") depth--;
    else if (ch === "," && depth === 0) {
      out.push(listText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = listText.slice(start).trim();
  if (last.length > 0) out.push(last);
  return out;
}

// The text between the parenthesis that opens at `openIdx` and its match.
function balancedParenBody(src, openIdx) {
  assert.equal(src[openIdx], "(");
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === "(") depth++;
    else if (src[i] === ")") {
      depth--;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  throw new Error("unbalanced parenthesis");
}

// The parameter names of WGSL function `fnName` and the argument expressions
// of its one call that starts with `callAnchor`, matched by position.
function callArgumentsByParameter(wgslSrc, fnName, callAnchor) {
  const fnAnchor = `fn ${fnName}(`;
  assert.equal(wgslSrc.split(fnAnchor).length - 1, 1, fnAnchor);
  const fnOpen = wgslSrc.indexOf(fnAnchor) + fnAnchor.length - 1;
  const params = splitTopLevel(balancedParenBody(wgslSrc, fnOpen)).map((p) =>
    p.split(":")[0].trim(),
  );
  assert.equal(wgslSrc.split(callAnchor).length - 1, 1, callAnchor);
  const callAt = wgslSrc.indexOf(callAnchor);
  const args = splitTopLevel(
    balancedParenBody(wgslSrc, callAt + callAnchor.length - 1),
  );
  assert.equal(args.length, params.length, `${fnName}: every parameter passed`);
  const byName = new Map(params.map((p, i) => [p, args[i]]));
  return { byName, callAt };
}

// The submerged composite, evaluated from the shipped shader text. Stage 1
// evaluates, in computeEnhancedOcean's scope, the expressions the call site
// passes for the composite's `seabedMeters` and `eyePlanar` parameters
// (matched by parameter position, with every `let` binding they read). Stage
// 2 runs the composite's own lines on those values: the refraction wobble and
// `horizAngle`, the seabed coordinates `sp` / `wp` / `spAbyss`, the god-ray
// fan, the Snell window radius and its ripple, the marine-snow phases and the
// ROV beam cones and shafts.
function buildSubmergedCompositeEvaluator(wgslSrc = ENHANCED_UW_WGSL) {
  const { byName, callAt } = callArgumentsByParameter(
    wgslSrc,
    "computeSubmergedVolumeComposite",
    "= computeSubmergedVolumeComposite(",
  );
  const scope = wgslSrc.slice(
    wgslSrc.indexOf("fn computeEnhancedOcean("),
    callAt,
  );
  const given = new Set(["uv", "positionEC", "sphereDir"]);
  const seabedArg = byName.get("seabedMeters");
  const eyePlanarArg = byName.get("eyePlanar");
  assert.ok(seabedArg && eyePlanarArg, "the composite takes both coordinates");
  const stage1Src = `
fn __evalSubmergedArgs(uv: vec2<f32>, positionEC: vec3<f32>, sphereDir: vec3<f32>) -> vec4<f32> {
  ${letBindingsFor(`${seabedArg} ${eyePlanarArg}`, scope, given).join("\n  ")}
  let __seabed = ${seabedArg};
  let __eyePlanar = ${eyePlanarArg};
  return vec4<f32>(__seabed.x, __seabed.y, __eyePlanar.x, __eyePlanar.y);
}`;

  const oneLine = (anchor) =>
    `${sliceExactlyOnce(wgslSrc, anchor, ";\n").trimEnd()};`;
  const coordBlock = sliceExactlyOnce(
    wgslSrc,
    "let horizAngle = eyePlanar.x / max(distance, 14.0);",
    "let manualDiveGate =",
  );
  const fanBlock = sliceExactlyOnce(
    wgslSrc,
    "let fanRayCoord = ",
    "let fanShaftProd =",
  );
  const beamBlock = sliceExactlyOnce(
    wgslSrc,
    "let rovSpotlightGain = select(0.25, camera.rovSpotlightGain, camera.rovSpotlightGain > 0.001);\n    let leftBeamDist",
    "let rovBeamAtten =",
  );
  const rippleFactor = sliceExactlyOnce(wgslSrc, "(0.75 + 0.25 * sin(", ");\n");
  const stage2Head = `
  ${coordBlock}
  ${oneLine("let sp = ")}
  ${oneLine("let warpP = ")}
  ${oneLine("let wp = ")}
  ${oneLine("let spAbyss = ")}
  ${fanBlock}
  ${oneLine("let snellRadial = ")}
  ${oneLine("let snellRippleSp =")}
  ${oneLine("let snellRippleX =")}
  let snellRipple = ${rippleFactor});
  ${oneLine("let hydrosolA = ")}
  ${oneLine("let hydrosolB = ")}
  ${beamBlock}
  ${oneLine("let rovVolumetricShafts =")}`;
  const sig =
    "(seabedMeters: vec2<f32>, eyePlanar: vec2<f32>, distance: f32, viewCosUp: f32, underwaterClock: f32) -> vec4<f32>";
  const stages = {
    viewA: "vec4<f32>(horizAngle, fanRayCoord, fanShaftA, snellRadial)",
    viewB:
      "vec4<f32>(hydrosolA + 2.0 * hydrosolB, leftBeamDist, rightBeamDist, rovVolumetricShafts.x * 100.0)",
    viewC: "vec4<f32>(fanShaftB, snellRipple, 0.0, 0.0)",
    seabed: "vec4<f32>(sp.x, sp.y, spAbyss.x, spAbyss.y)",
  };

  const globals = makeWgslGlobals({
    camera: {
      ellipsoidInverseRadiiX: 1.0 / Ellipsoid.WGS84.radii.x,
      ellipsoidInverseRadiiZ: 1.0 / Ellipsoid.WGS84.radii.z,
      waterWaveGroupControl: makeVecCtor(4)(0, 0, 0, 0),
      rovSpotlightGain: 1.0,
    },
    tile: {
      oceanWavePhaseA: makeVecCtor(4)(0, 0, 0, 0),
      oceanWavePhaseB: makeVecCtor(4)(0, 0, 0, 0),
    },
  });
  globals.__functions.length = (v) =>
    Math.hypot(...(isVec(v) ? laneValues(v) : [v]));
  globals.__functions.ellipsoidMeanRadius = compileWgslFn(
    wgslSrc,
    "ellipsoidMeanRadius",
    globals,
  );
  const stage1 = compileWgslFn(stage1Src, "__evalSubmergedArgs", globals);
  const compiled = {};
  for (const [name, ret] of Object.entries(stages)) {
    compiled[name] = compileWgslFn(
      `fn __eval_${name}${sig} {${stage2Head}\n  return ${ret};\n}`,
      `__eval_${name}`,
      globals,
    );
  }

  // The fragment's world position (lon, lat) and its eye-space position; a
  // camera pan with a fixed view ray moves the fragment with the camera.
  return (rectangle, lonDeg, latDeg, positionEC, viewCosUp, t = 7.25) => {
    const packed = packRealTileAndCameraPhases(rectangle, true);
    globals.tile.oceanWavePhaseA = packed.oceanWavePhaseA;
    globals.tile.oceanWavePhaseB = packed.oceanWavePhaseB;
    globals.camera.waterWaveGroupControl = packed.waterWaveGroupControl;
    const lonRad = (lonDeg * Math.PI) / 180.0;
    const latRad = (latDeg * Math.PI) / 180.0;
    const u = (lonRad - rectangle.west) / rectangle.width;
    const v = (latRad - rectangle.south) / rectangle.height;
    const posWC = Ellipsoid.WGS84.cartographicToCartesian(
      new Cartographic(lonRad, latRad, 0.0),
    );
    const zScale = (Ellipsoid.WGS84.radii.x / Ellipsoid.WGS84.radii.z) ** 2;
    const sphere = Cartesian3.normalize(
      new Cartesian3(posWC.x, posWC.y, posWC.z * zScale),
      new Cartesian3(),
    );
    const a = stage1(
      V2(u, v),
      V3(positionEC[0], positionEC[1], positionEC[2]),
      V3(sphere.x, sphere.y, sphere.z),
    );
    const seabedMeters = V2(a.x, a.y);
    const eyePlanar = V2(a.z, a.w);
    const distance = Math.hypot(...positionEC);
    const run = (name) =>
      compiled[name](seabedMeters, eyePlanar, distance, viewCosUp, t);
    return {
      seabedMeters,
      eyePlanar,
      view: [run("viewA"), run("viewB"), run("viewC")],
      seabed: run("seabed"),
    };
  };
}

const VIEW_ANGLE_LABELS = [
  ["horizAngle", "fanRayCoord", "fanShaftA", "snellRadial"],
  ["hydrosol", "leftBeamDist", "rightBeamDist", "rovVolumetricShafts"],
  ["fanShaftB", "snellRipple", "-", "-"],
];

const metresToDegrees = (latDeg, eastM, northM) => {
  const R = Ellipsoid.WGS84.radii.x;
  return [
    (eastM / (R * Math.cos((latDeg * Math.PI) / 180.0))) * (180.0 / Math.PI),
    (northM / R) * (180.0 / Math.PI),
  ];
};

// A camera pan with a fixed view ray: the fragment moves with the camera across
// the world-locked seabed, and every view-angle term must stay as it was. The
// review's case is positionEC (10, -5, -40) under 2 m steps of east pan.
function checkSubmergedViewAnglesFollowTheViewRay(wgslSrc) {
  const evalAt = buildSubmergedCompositeEvaluator(wgslSrc);
  const rect = Rectangle.fromDegrees(-158.0, 21.0, -157.5, 21.5);
  const views = [
    { positionEC: [10.0, -5.0, -40.0], viewCosUp: 0.62 },
    { positionEC: [-14.0, -9.0, -26.0], viewCosUp: 0.35 },
  ];
  for (const { positionEC, viewCosUp } of views) {
    const base = evalAt(rect, -157.842, 21.276, positionEC, viewCosUp);
    const distance = Math.hypot(...positionEC);
    let seabedMoved = 0;
    for (const [east, north] of [
      [2.0, 0.0],
      [4.0, 0.0],
      [6.0, 0.0],
      [8.0, 0.0],
      [0.0, 7.5],
      [50.0, -30.0],
      [250.0, 180.0],
    ]) {
      const [dLon, dLat] = metresToDegrees(21.276, east, north);
      const panned = evalAt(
        rect,
        -157.842 + dLon,
        21.276 + dLat,
        positionEC,
        viewCosUp,
      );
      for (let k = 0; k < base.view.length; k++) {
        for (const [i, lane] of ["x", "y", "z", "w"].entries()) {
          assert.ok(
            Math.abs(panned.view[k][lane] - base.view[k][lane]) <= 1e-12,
            `${VIEW_ANGLE_LABELS[k][i]} moved under a (${east}, ${north}) m pan at view ${positionEC}: ${base.view[k][lane]} -> ${panned.view[k][lane]}`,
          );
        }
      }
      seabedMoved = Math.max(
        seabedMoved,
        Math.abs(panned.seabed.x - base.seabed.x) +
          Math.abs(panned.seabed.y - base.seabed.y),
      );
    }
    // Control: the pan really moves the fragment across the world-pinned
    // seabed, so the seabed terms do change.
    assert.ok(
      seabedMoved > 1e-3,
      `the pan must move the world-pinned seabed coordinate (moved ${seabedMoved})`,
    );
    // The eye-relative law, computed here independently of the shader.
    assert.ok(
      Math.abs(base.view[0].x - positionEC[0] / Math.max(distance, 14.0)) <
        1e-12,
      `horizAngle is the fragment's horizontal angle off the view axis (${base.view[0].x})`,
    );
    assert.ok(
      Math.abs(base.eyePlanar.y - -positionEC[2]) < 1e-12,
      "the eye-planar argument is (x, -z) of the eye-space position",
    );
  }
}

test("submerged view-angle terms follow the view ray: horizAngle, god-ray fan, Snell window, marine snow and ROV beams stay fixed under camera pan while the seabed terms stay world-locked", () => {
  checkSubmergedViewAnglesFollowTheViewRay(ENHANCED_UW_WGSL);
});

test("INERTNESS MUTANTS — horizAngle read from the world-locked lattice again, or the call site passing the world-locked coordinate as the eye-planar argument, turns the view-angle check RED", () => {
  const swap = (from, to) => {
    assert.equal(ENHANCED_UW_WGSL.split(from).length - 1, 1, from);
    return ENHANCED_UW_WGSL.replace(from, to);
  };
  for (const mutant of [
    swap(
      "let horizAngle = eyePlanar.x / max(distance, 14.0);",
      "let horizAngle = sin(seabedMeters.x * 0.42) * 0.35;",
    ),
    swap(
      "    seabedMeters,\n    submergedEyePlanar,\n",
      "    seabedMeters,\n    seabedMeters,\n",
    ),
    // The god-ray shaft B and the Snell ripple read the seabed again.
    swap("sin(eyePlanar.y * 0.04)", "sin(seabedMeters.y * 0.84)"),
    swap(
      "(0.75 + 0.25 * sin(snellRippleX * 2.5",
      "(0.75 + 0.25 * sin(wp.x * 2.5",
    ),
  ]) {
    assert.throws(() => checkSubmergedViewAnglesFollowTheViewRay(mutant), {
      code: "ERR_ASSERTION",
    });
  }
});

// The seabed of a dive at metric sizes, on a world-pinned coordinate: the
// gains main applied per metre (0.11 for the near floor, 0.085 for the abyss),
// no exact repeat inside the 105-125 m detail fade, and a coordinate that is
// continuous across tile edges and the antimeridian, wrapping only on the
// seabed lattice's cell lines (every 1/1000 of a turn, offset by half a cell).
function checkSeabedAtMetricSizes(wgslSrc) {
  const evalAt = buildSubmergedCompositeEvaluator(wgslSrc);
  const eye = [10.0, -5.0, -40.0];
  for (const [lat, lon, rect] of [
    [21.276, -157.842, Rectangle.fromDegrees(-158.0, 21.0, -157.5, 21.5)],
    [45.31, 12.405, Rectangle.fromDegrees(12.2, 45.1, 12.6, 45.5)],
    [-60.22, -40.73, Rectangle.fromDegrees(-41.0, -60.5, -40.5, -60.0)],
  ]) {
    const at = (east, north) => {
      const [dLon, dLat] = metresToDegrees(lat, east, north);
      return evalAt(rect, lon + dLon, lat + dLat, eye, 0.6);
    };
    const o = at(0, 0);
    // A fixed seabed point keeps its coordinate whatever the eye-space
    // position (the camera) is.
    const [dLon, dLat] = metresToDegrees(lat, 0, 0);
    const other = evalAt(
      rect,
      lon + dLon,
      lat + dLat,
      [-30.0, -12.0, -9.0],
      0.2,
    );
    assert.ok(
      Math.abs(other.seabedMeters.x - o.seabedMeters.x) < 1e-9 &&
        Math.abs(other.seabedMeters.y - o.seabedMeters.y) < 1e-9,
      `the seabed coordinate at ${lat} is pinned to the world point`,
    );
    // Mean metric gradient over 100 m (the refraction wobble averages out).
    const e = at(100.0, 0.0);
    const n = at(0.0, 100.0);
    const grads = [
      ["sp east", (e.seabed.x - o.seabed.x) / 100.0, 0.11],
      ["sp north", (n.seabed.y - o.seabed.y) / 100.0, 0.11],
      ["spAbyss east", (e.seabed.z - o.seabed.z) / 100.0, 0.085],
      ["spAbyss north", (n.seabed.w - o.seabed.w) / 100.0, 0.085],
    ];
    for (const [name, g, want] of grads) {
      assert.ok(
        Math.abs(g - want) <= 0.1 * want,
        `${name} gradient at lat ${lat} is ${g} per metre, main's is ${want}`,
      );
    }
    // No exact repeat inside the detail fade: the round-1 lattice repeated
    // every 15 m east and 7.5 m north.
    for (const [east, north] of [
      [15.0, 0.0],
      [0.0, 7.5],
      [30.0, 0.0],
      [0.0, 15.0],
      [60.0, 30.0],
      [120.0, 0.0],
    ]) {
      const s = at(east, north);
      assert.ok(
        Math.abs(s.seabed.x - o.seabed.x) + Math.abs(s.seabed.y - o.seabed.y) >
          0.5,
        `the seabed repeats after (${east}, ${north}) m at lat ${lat}`,
      );
    }
  }
}

// Continuity of the seabed coordinate along long sweeps that cross tile edges
// (and the antimeridian): every 10 m step moves it by 10 m along the step's
// axis, except a step that crosses a predicted cell line, where it wraps by
// one cell. Nothing else may jump.
function checkSeabedContinuity(wgslSrc) {
  const evalAt = buildSubmergedCompositeEvaluator(wgslSrc);
  const eye = [10.0, -5.0, -40.0];
  // Level-13 geographic tiles, so every sweep crosses several tile edges.
  const span = 360.0 / 2 ** 13;
  const tileAt = (lonDeg, latDeg) => {
    const x = Math.floor((lonDeg + 180.0) / span);
    const y = Math.floor((latDeg + 90.0) / span);
    const west = -180.0 + x * span;
    const south = -90.0 + y * span;
    return Rectangle.fromDegrees(west, south, west + span, south + span);
  };
  // Cell index of the half-offset seabed lattice, from the angle alone (east
  // modulo the 1000 cells of a turn, so the antimeridian is not a crossing).
  const cellOf = (lonDeg, latDeg) => [
    (Math.floor(((lonDeg + 180.0) / 360.0) * 1000.0 + 0.5) + 1000) % 1000,
    Math.floor(((latDeg + 90.0) / 180.0) * 1000.0 + 0.5),
  ];
  const sweeps = [
    // East along 21.3 N over 6 km, crossing tile edges and the cell line at
    // 157.86 W.
    { lon0: -157.88, lat0: 21.3, dEast: 10.0, dNorth: 0.0, steps: 600 },
    // North along 157.8 W over 6 km, crossing tile edges and the cell line at
    // 21.15 N.
    { lon0: -157.8, lat0: 21.13, dEast: 0.0, dNorth: 10.0, steps: 600 },
    // East across the antimeridian at 6.2 S.
    { lon0: 179.98, lat0: -6.2, dEast: 10.0, dNorth: 0.0, steps: 450 },
  ];
  let wraps = 0;
  for (const sw of sweeps) {
    let lon = sw.lon0;
    let lat = sw.lat0;
    let prev = evalAt(tileAt(lon, lat), lon, lat, eye, 0.6);
    let prevCell = cellOf(lon, lat);
    for (let i = 0; i < sw.steps; i++) {
      const [dLon, dLat] = metresToDegrees(lat, sw.dEast, sw.dNorth);
      lon += dLon;
      lat += dLat;
      if (lon > 180.0) lon -= 360.0;
      const cur = evalAt(tileAt(lon, lat), lon, lat, eye, 0.6);
      const cell = cellOf(lon, lat);
      const dx = cur.seabedMeters.x - prev.seabedMeters.x;
      const dy = cur.seabedMeters.y - prev.seabedMeters.y;
      const crossedEast = cell[0] !== prevCell[0];
      const crossedNorth = cell[1] !== prevCell[1];
      if (crossedEast || crossedNorth) {
        wraps++;
        assert.ok(
          Math.abs(dx) > 1000.0 || Math.abs(dy) > 1000.0,
          `a predicted cell line at (${lon}, ${lat}) wraps the coordinate`,
        );
      } else {
        assert.ok(
          Math.abs(dx - sw.dEast) < 0.2 && Math.abs(dy - sw.dNorth) < 0.2,
          `the seabed coordinate jumps by (${dx}, ${dy}) m on a ${sw.dEast}/${sw.dNorth} m step at (${lon}, ${lat})`,
        );
      }
      prev = cur;
      prevCell = cell;
    }
  }
  assert.ok(wraps >= 2, `the sweeps cross the known cell lines (${wraps})`);
}

test("the seabed of a dive keeps main's metric sizes on a world-pinned coordinate: 0.11 and 0.085 per metre east and north, no exact repeat inside the detail fade", () => {
  checkSeabedAtMetricSizes(ENHANCED_UW_WGSL);
});

test("the seabed coordinate is continuous across tile edges and the antimeridian and wraps only on the predicted seabed-lattice cell lines", () => {
  checkSeabedContinuity(ENHANCED_UW_WGSL);
});

test("INERTNESS MUTANTS — the folded 15 m lattice, the round-1 feature scale, or an eye-relative seabed coordinate turns the seabed checks RED", () => {
  const swap = (from, to) => {
    assert.equal(ENHANCED_UW_WGSL.split(from).length - 1, 1, from);
    return ENHANCED_UW_WGSL.replace(from, to);
  };
  // The round-1 coordinate: the 15 m ripple lattice.
  assert.throws(
    () =>
      checkSeabedAtMetricSizes(
        swap(
          "    seabedMeters,\n    submergedEyePlanar,\n",
          "    worldRep3,\n    submergedEyePlanar,\n",
        ),
      ),
    { code: "ERR_ASSERTION" },
  );
  // The round-1 feature frequency, about 3.6 times main's.
  assert.throws(
    () =>
      checkSeabedAtMetricSizes(
        swap(
          "let sp = seabedMeters * 0.11 + rteWaveRefract;",
          "let sp = seabedMeters * 0.40 + rteWaveRefract;",
        ),
      ),
    { code: "ERR_ASSERTION" },
  );
  // Main's eye-relative coordinate: it swims with the camera.
  assert.throws(
    () =>
      checkSeabedAtMetricSizes(
        swap(
          "    seabedMeters,\n    submergedEyePlanar,\n",
          "    submergedEyePlanar,\n    submergedEyePlanar,\n",
        ),
      ),
    { code: "ERR_ASSERTION" },
  );
  // A seam that is not a cell line: the lattice offset dropped puts one on
  // the antimeridian.
  assert.throws(
    () =>
      checkSeabedContinuity(
        swap("fract(seabedRep + vec2<f32>(0.5))", "fract(seabedRep)"),
      ),
    { code: "ERR_ASSERTION" },
  );
});

// What the lens and the floor receive from the benthic call: the lens
// waterline and droplets read the eye-relative `lensUV`, the floor caustics
// the world-locked caustic uv. Stage 1 evaluates both call arguments in
// computeEnhancedOcean's scope by parameter position; stage 2 runs the
// lens lines of computeUnderwaterVerticalOpticsAndBenthic on them.
// wgsl-mini-eval multiplies only mat4 by vec4, so the 3x3 ENU frame is passed
// as a mat4 and the eye-space position as a vec4 with w = 0 (the same
// product).
function buildBenthicLensEvaluator(wgslSrc = ENHANCED_UW_WGSL) {
  const { byName, callAt } = callArgumentsByParameter(
    wgslSrc,
    "computeUnderwaterVerticalOpticsAndBenthic",
    "benthicOptics =\n      computeUnderwaterVerticalOpticsAndBenthic(",
  );
  const scope = wgslSrc
    .slice(wgslSrc.indexOf("fn computeEnhancedOcean("), callAt)
    .replaceAll(
      "camera.eyeToEnu * positionEC",
      "camera.eyeToEnu * vec4<f32>(positionEC, 0.0)",
    );
  const given = new Set(["uv", "positionEC", "waveTangentSlope"]);
  const lensArg = byName.get("lensUV");
  const floorArg = byName.get("uv");
  assert.ok(lensArg && floorArg, "the benthic call takes both uvs");
  const stage1 = `
fn __evalBenthicArgs(uv: vec2<f32>, positionEC: vec3<f32>, waveTangentSlope: vec2<f32>) -> vec4<f32> {
  ${letBindingsFor(`${lensArg} ${floorArg}`, scope, given).join("\n  ")}
  let __lens = ${lensArg};
  let __floor = ${floorArg};
  return vec4<f32>(__lens.x, __lens.y, __floor.x, __floor.y);
}`;
  const oneLine = (anchor) =>
    `${sliceExactlyOnce(wgslSrc, anchor, ";\n").trimEnd()};`;
  const stage2 = `
fn __evalLens(uv: vec2<f32>, lensUV: vec2<f32>, time: f32) -> vec2<f32> {
  ${oneLine("let meniscusWaveLine = ")}
  ${oneLine("let dropletStreak = ")}
  return vec2<f32>(meniscusWaveLine, dropletStreak);
}`;
  const globals = makeWgslGlobals({
    camera: { eyeToEnu: { __mat4: [] } },
    tile: {
      oceanWavePhaseA: makeVecCtor(4)(0, 0, 0, 0),
      oceanWavePhaseB: makeVecCtor(4)(0, 0, 0, 0),
    },
  });
  const args = compileWgslFn(stage1, "__evalBenthicArgs", globals);
  const lens = compileWgslFn(stage2, "__evalLens", globals);
  return (rectangle, lonDeg, latDeg, positionEC, eyeToEnuColumns) => {
    const packed = packRealTileAndCameraPhases(rectangle, true);
    globals.tile.oceanWavePhaseA = packed.oceanWavePhaseA;
    globals.tile.oceanWavePhaseB = packed.oceanWavePhaseB;
    globals.camera.eyeToEnu = { __mat4: eyeToEnuColumns };
    const u = ((lonDeg * Math.PI) / 180.0 - rectangle.west) / rectangle.width;
    const v = ((latDeg * Math.PI) / 180.0 - rectangle.south) / rectangle.height;
    const a = args(
      V2(u, v),
      V3(positionEC[0], positionEC[1], positionEC[2]),
      V2(0.03, -0.02),
    );
    const out = lens(V2(a.z, a.w), V2(a.x, a.y), 3.5);
    return { lens: [out.x, out.y], floorUv: [a.z, a.w] };
  };
}

// A low eye over shallow water panning sideways with a fixed view ray: the
// lens waterline and droplets stay put while the floor caustic uv moves with
// the world.
function checkLensTermsFollowTheCamera(wgslSrc) {
  const evalAt = buildBenthicLensEvaluator(wgslSrc);
  const rect = Rectangle.fromDegrees(-158.0, 21.0, -157.5, 21.5);
  // East-north-up from eye space for a camera looking north and down.
  const enuCols = [1, 0, 0, 0, 0, 0.6, 0.8, 0, 0, -0.8, 0.6, 0, 0, 0, 0, 1];
  let dropletSeen = 0;
  for (const positionEC of [
    [1.5, -2.0, -3.0],
    [-4.0, -6.0, -8.0],
    [0.5, -2.0, -3.0],
  ]) {
    const base = evalAt(rect, -157.842, 21.276, positionEC, enuCols);
    dropletSeen = Math.max(dropletSeen, base.lens[1]);
    let floorMoved = 0;
    for (const east of [0.5, 1.0, 1.5, 2.0, 4.0, 7.5, 15.0]) {
      const [dLon] = metresToDegrees(21.276, east, 0.0);
      const p = evalAt(rect, -157.842 + dLon, 21.276, positionEC, enuCols);
      assert.ok(
        Math.abs(p.lens[0] - base.lens[0]) <= 1e-12 &&
          Math.abs(p.lens[1] - base.lens[1]) <= 1e-12,
        `the lens waterline / droplets moved under a ${east} m pan: ${base.lens} -> ${p.lens}`,
      );
      floorMoved = Math.max(
        floorMoved,
        Math.abs(p.floorUv[0] - base.floorUv[0]) +
          Math.abs(p.floorUv[1] - base.floorUv[1]),
      );
    }
    assert.ok(
      floorMoved > 1e-3,
      `the floor caustic uv stays world-pinned and moves under the pan (${floorMoved})`,
    );
  }
  // Control: at least one view shows a droplet streak, so both lens terms are
  // exercised.
  assert.ok(dropletSeen > 0.1, `a droplet streak is in view (${dropletSeen})`);
}

test("the lens waterline meniscus and droplet rivulets follow the camera, not the sea: fixed under a camera pan with a fixed view ray, while the floor caustic uv stays world-pinned", () => {
  checkLensTermsFollowTheCamera(ENHANCED_UW_WGSL);
});

test("INERTNESS MUTANTS — the lens terms reading the world-locked caustic uv again, or the call site passing it as the lens uv, turns the lens check RED", () => {
  const swap = (from, to) => {
    assert.equal(ENHANCED_UW_WGSL.split(from).length - 1, 1, from);
    return ENHANCED_UW_WGSL.replace(from, to);
  };
  for (const mutant of [
    swap("sin(lensUV.x * 6.0", "sin(uv.x * 6.0"),
    swap(
      "        periodicCausticUV,\n        lensUV,\n",
      "        periodicCausticUV,\n        periodicCausticUV,\n",
    ),
  ]) {
    assert.throws(() => checkLensTermsFollowTheCamera(mutant), {
      code: "ERR_ASSERTION",
    });
  }
});

function buildRiverAndOpticsEvaluators(wgslSrc = ENHANCED_UW_WGSL) {
  const tangentSlice = sliceExactlyOnce(
    wgslSrc,
    "let riverTangentSample = select(",
    "let strahlerChannelGate =",
  );
  const ochreMaskSlice = sliceExactlyOnce(
    wgslSrc,
    "let baseLumaEarly = dot(baseColor, vec3<f32>(0.299, 0.587, 0.114));",
    "let diffuseHighlight =",
  );
  const terminatorMoonSlice = sliceExactlyOnce(
    wgslSrc,
    "let moonDirEC = vec3<f32>(",
    "let postOceanNightScale =",
  );
  const fadePrefix = "geoUV, geoUV_dx, geoUV_dy, waterMask,\n        ";
  const callFadeSlice = sliceExactlyOnce(
    wgslSrc,
    fadePrefix,
    ",\n        input.v_distance, safeFragHeight",
  ).slice(fadePrefix.length);

  const globals = makeWgslGlobals({
    camera: {
      oceanTransitionDeficit: 0.0,
      eyeCartographic: V3(0.0, 0.0, 120.0),
      waterCameraControl: V4(0.0, 0.0, 0.0, 0.0),
      celestialControl: V4(1.0, 0.08, 1.0, 0.00465),
      celestialMoonDirectionAndPhase: V4(0.0, 0.45, 0.893, 1.0),
      celestialMoonControl: V4(1.0, 0.0045, 0.0, 0.0),
      enableLighting: 1.0,
      lighting: V4(0.9, 0.3, 1.0, 0.4),
    },
    tile: {
      oceanTideHeight: 0.0,
      hsbShift: V4(0.0, 0.0, 0.0, 1.0),
      lightingFade: 0.72,
      groundAtmosphereControl: V4(1.0, 0.08, 10.0, 0.0),
    },
  });
  for (const fnName of [
    "celestialNightGate",
    "celestialDistributionGGX",
    "celestialSmithG1",
    "celestialGlint",
  ]) {
    globals.__functions[fnName] = compileWgslFn(wgslSrc, fnName, globals);
  }
  const evalCelestialSpec = compileWgslFn(
    wgslSrc,
    "computeCelestialWaterSpecular",
    globals,
  );

  const evalRiver = compileWgslFn(
    `fn __evalRiver(wmMetaBilinear: vec4<f32>, wmLoaded: vec4<f32>, hasHydroRgba: f32, isHydroRiver: f32) -> vec3<f32> {
      let waveTangentSlope = vec2<f32>(0.02, -0.01);
      let hydroTypeCode = select(0.0, 9.0, isHydroRiver > 0.5);
      ${tangentSlice
        .replace(
          "hasHydroRgba && hydroTypeCode == 9u",
          "(hasHydroRgba > 0.5 && hydroTypeCode == 9.0)",
        )
        .replace("hasHydroRgba)", "hasHydroRgba > 0.5)")}
      return vec3<f32>(riverChannelTangent.x, riverChannelTangent.y, decodedRiverTangent.x);
    }`,
    "__evalRiver",
    globals,
  );
  const evalOchreGate = compileWgslFn(
    `fn __evalOchreGate(baseColor: vec3<f32>, waterMaskValue: f32, bedHeight: f32, distance: f32, isHydroRiverFlag: f32) -> f32 {
      let hasHydroRgba = isHydroRiverFlag > 0.5;
      let isHydroRiver = isHydroRiverFlag > 0.5;
      let oceanTransition = 1.0 - clamp(camera.oceanTransitionDeficit, 0.0, 1.0);
      let flightToSurfaceHandover = 1.0 - smoothstep(3000.0, 12000.0, distance);
      let eyeWaterAltitude = camera.eyeCartographic.z - camera.waterCameraControl.w - tile.oceanTideHeight;
      let allAltitudeCoastGate = 1.0 - smoothstep(800000.0, 2000000.0, eyeWaterAltitude);
      let coastalWashSuppress = max(flightToSurfaceHandover, allAltitudeCoastGate);
      let multiBiomeGate = 0.0; let nonSwampBiomeWeight = 0.0; let hypersalineWeight = 0.0;
      let swampBiomeGate = 0.0; let tidalShift = 0.0; let tidalWaterMask = waterMaskValue;
      let hydroFlowActive = false; let tidalWaterMaskHydro = tidalWaterMask;
      ${ochreMaskSlice.replace("hasHydroRgba && hydroTypeCode == 9u", "isHydroRiver")}
      return coastalEffectiveMask;
    }`,
    "__evalOchreGate",
    globals,
  );
  const evalTerminatorAndMoon = compileWgslFn(
    `fn __evalTerminatorAndMoon(rawSunAlt: f32, sunHorizonWarmth: f32, twilightBlueHourGate: f32) -> vec2<f32> {
      let normalEC = vec3<f32>(0.0, 0.0, 1.0);
      let sunDirEC = normalize(vec3<f32>(sqrt(max(0.0, 1.0 - rawSunAlt * rawSunAlt)), 0.0, rawSunAlt));
      let nightBiolumGate = celestialNightGate(normalEC, sunDirEC);
      ${terminatorMoonSlice}
      return vec2<f32>(terminatorCompBoost, moonUpGate);
    }`,
    "__evalTerminatorAndMoon",
    globals,
  );
  const evalFadeSelector = compileWgslFn(
    `fn __evalFadeSelector() -> f32 { return ${callFadeSlice}; }`,
    "__evalFadeSelector",
    globals,
  );

  return {
    globals,
    evalRiver,
    evalOchreGate,
    evalTerminatorAndMoon,
    evalCelestialSpec,
    evalFadeSelector,
  };
}

test("categorical river sampling, ochre-river mask retention, lighting/moon/celestial coupling, and 2D highlight fade behave as specified", () => {
  const ev = buildRiverAndOpticsEvaluators();
  const wmLoaded = V4(0.85, (9 + (6 << 4)) / 255, 1.0, 125 / 255);
  const wmBilinearSmeared = V4(0.42, 4.5 / 255, 0.5, 125 / 255);
  const riverTangent = ev.evalRiver(wmBilinearSmeared, wmLoaded, 1.0, 1.0);
  assert.ok(riverTangent.x > 0.99 && Math.abs(riverTangent.y) < 1e-3);

  const ochreColor = V3(0.24, 0.18, 0.09);
  assert.ok(ev.evalOchreGate(ochreColor, 0.72, 12.0, 800.0, 1.0) > 0.45);
  assert.ok(ev.evalOchreGate(ochreColor, 0.72, 12.0, 800.0, 0.0) < 0.05);

  ev.globals.camera.enableLighting = 0.0;
  assert.equal(ev.evalTerminatorAndMoon(0.03, 0.9, 0.0).x, 1.0);
  ev.globals.camera.enableLighting = 1.0;
  assert.ok(ev.evalTerminatorAndMoon(0.03, 0.9, 0.0).x > 1.8);
  assert.equal(ev.evalTerminatorAndMoon(0.45, 0.0, 0.0).y, 0.0);
  assert.ok(ev.evalTerminatorAndMoon(-0.35, 0.0, 0.0).y > 0.8);

  // The glint's own distance roughening: a fainter wave field gives a wider,
  // dimmer lobe (the rest of the celestial call is pinned by the glint-lobe
  // test below).
  const up = V3(0.0, 0.0, 1.0);
  const glintFull = ev.evalCelestialSpec(up, up, up, up, 1.0, 1.0);
  const glintFaded = ev.evalCelestialSpec(up, up, up, up, 0.2, 1.0);
  assert.ok(glintFaded.x < glintFull.x * 0.35);

  ev.globals.camera.enableLighting = 1.0;
  ev.globals.camera.lighting = V4(0.9, 0.3, 1.0, 0.4);
  assert.equal(ev.evalFadeSelector(), 0.08);
  ev.globals.camera.lighting = V4(0.9, 0.3, 0.0, 0.0);
  assert.equal(ev.evalFadeSelector(), 0.72);
  ev.globals.camera.enableLighting = 0.0;
  assert.equal(ev.evalFadeSelector(), 0.08);
});

test("INERTNESS MUTANTS — MB1, MB2/MX1, MX2, M_GROUP, MB6, M_OCHRE_RIVER, and M_2D_HIGHLIGHT_FADE each fail behavioral assertions", () => {
  const rect = Rectangle.fromDegrees(-158.0, 21.0, -157.5, 21.5);
  const assertPanMutantFails = (name, before, after) => {
    const mutated = ENHANCED_UW_WGSL.replace(before, after);
    assert.notEqual(mutated, ENHANCED_UW_WGSL, `${name} did not mutate source`);
    const evalMut = buildWorldPhaseEvaluator(mutated);
    assert.throws(
      () =>
        assertContinuumMatch(
          evalMut(rect, -157.8, 21.25, [0, 0]),
          evalMut(rect, -157.8, 21.25, [50, 0]),
          1e-9,
          name,
        ),
      { code: "ERR_ASSERTION" },
    );
  };

  assertPanMutantFails(
    "MB1",
    "let worldGroupRep = camera.waterWaveGroupControl.xy + euvLocal * OCEAN_GROUP_REPEATS;",
    "let worldGroupRep = camera.waterWaveGroupControl.xy + euvLocal * OCEAN_GROUP_REPEATS + enuFromEye * 0.005;",
  );
  assertPanMutantFails(
    "MB2/MX1",
    "let microPhase = fract(worldRep2) * 6.2831853;",
    "let microPhase = fract(worldRep2 + enuFromEye * 0.007) * 6.2831853;",
  );
  assertPanMutantFails(
    "MX2",
    "let worldRep3 = tile.oceanWavePhaseB.xy + euvLocal * OCEAN_OCTAVE_REPEATS_3;",
    "let worldRep3 = tile.oceanWavePhaseB.xy + euvLocal * OCEAN_OCTAVE_REPEATS_3 + enuFromEye * 0.03;",
  );
  assertPanMutantFails(
    "MX-swamp-phase",
    "let swampGroupPhase = fract(worldGroupRep) * 6.2831853;",
    "let swampGroupPhase = fract(worldGroupRep + enuFromEye * 0.005) * 6.2831853;",
  );
  assertPanMutantFails(
    "MX-surf-coordinate",
    "let localEnuMeters = worldRep1;",
    "let localEnuMeters = worldRep1 + enuFromEye * 0.005;",
  );
  assertPanMutantFails(
    "MX-submerged-coordinate",
    "let seabedRep = camera.waterWaveGroupControl.zw + euvLocal * OCEAN_SEABED_REPEATS;",
    "let seabedRep = camera.waterWaveGroupControl.zw + euvLocal * OCEAN_SEABED_REPEATS + enuFromEye * 0.0005;",
  );
  // The group wrapper's second argument sets the seabed-lattice cross phase.
  assertPanMutantFails(
    "MX-group-cross-phase",
    "let stochasticWave = evaluateOceanWaveGroup(worldGroupRep, euvLocal, t);",
    "let stochasticWave = evaluateOceanWaveGroup(worldGroupRep, euvLocal + enuFromEye * 1.3e-6, t);",
  );

  // M_GROUP (W4A-F7): driving both lattices of the group field at
  // OCEAN_OCTAVE_REPEATS_1 restores exact 150 m grid repetition.
  const mGroupWgsl = ENHANCED_UW_WGSL.replace(
    "let worldGroupRep = camera.waterWaveGroupControl.xy + euvLocal * OCEAN_GROUP_REPEATS;",
    "let worldGroupRep = tile.oceanWavePhaseA.xy + euvLocal * OCEAN_OCTAVE_REPEATS_1;",
  ).replace(
    "let region = camera.waterWaveGroupControl.zw + euvLocal * OCEAN_SEABED_REPEATS;",
    "let region = tile.oceanWavePhaseA.xy + euvLocal * OCEAN_OCTAVE_REPEATS_1;",
  );
  assert.notEqual(mGroupWgsl, ENHANCED_UW_WGSL);
  assert.equal(
    mGroupWgsl.includes("let region = tile.oceanWavePhaseA.xy"),
    true,
  );
  // M_CROSS: without the cross phase and the bend, one group cell
  // (1 / 33396 turn) repeats exactly again.
  const mCrossWgsl = ENHANCED_UW_WGSL.replace(
    "let crossPhase = vec2<f32>(-region.y, region.x);",
    "let crossPhase = vec2<f32>(0.0);",
  ).replace(
    "let bend = (tri * tri * (3.0 - 2.0 * tri) - 0.5) * 0.30;",
    "let bend = (tri * tri * (3.0 - 2.0 * tri) - 0.5) * 0.0;",
  );
  assert.equal(mCrossWgsl.includes("let crossPhase = vec2<f32>(0.0);"), true);
  assert.equal(mCrossWgsl.includes("- 0.5) * 0.0;"), true);
  assert.throws(
    () => {
      const d = groupTilingDeltas(buildWorldPhaseEvaluator(mCrossWgsl));
      assert.ok(d.groupCell.env > 1e-3 && d.groupCell.warp > 1e-3);
    },
    { code: "ERR_ASSERTION" },
  );
  const evalMGroup = buildWorldPhaseEvaluator(mGroupWgsl);
  assert.throws(
    () => {
      const eqRect = Rectangle.fromDegrees(-140.0, -0.5, -139.0, 0.5);
      const a = evalMGroup(eqRect, -139.5, 0.0);
      const b = evalMGroup(
        eqRect,
        -139.5 + 360.0 / SHADER_CONSTS.OCEAN_OCTAVE_REPEATS_1,
        0.0,
      );
      assert.ok(Math.abs(a.continuum.x - b.continuum.x) > 1e-3);
    },
    { code: "ERR_ASSERTION" },
  );

  const mb6Wgsl = ENHANCED_UW_WGSL.replace(
    "let riverTangentSample = select(wmMetaBilinear, wmLoaded, hasHydroRgba);",
    "let riverTangentSample = select(wmMetaBilinear, wmMetaBilinear, hasHydroRgba);",
  );
  assert.notEqual(mb6Wgsl, ENHANCED_UW_WGSL);
  const mb6Eval = buildRiverAndOpticsEvaluators(mb6Wgsl);
  assert.throws(
    () => {
      const out = mb6Eval.evalRiver(
        V4(0.42, 4.5 / 255, 0.5, 125 / 255),
        V4(0.85, (9 + (6 << 4)) / 255, 1.0, 125 / 255),
        1.0,
        1.0,
      );
      assert.ok(out.x > 0.99);
    },
    { code: "ERR_ASSERTION" },
  );

  const mOchreWgsl = ENHANCED_UW_WGSL.replace(
    "riverMask * greenCanopyReject,",
    "0.0 * greenCanopyReject,",
  );
  assert.notEqual(mOchreWgsl, ENHANCED_UW_WGSL);
  const mOchreEval = buildRiverAndOpticsEvaluators(mOchreWgsl);
  assert.throws(
    () =>
      assert.ok(
        mOchreEval.evalOchreGate(V3(0.24, 0.18, 0.09), 0.72, 12.0, 800.0, 1.0) >
          0.45,
      ),
    { code: "ERR_ASSERTION" },
  );

  const m2dWgsl = ENHANCED_UW_WGSL.replace(
    "select(tile.groundAtmosphereControl.y, tile.lightingFade, camera.enableLighting > 0.5 && camera.lighting.z <= 0.5)",
    "select(tile.groundAtmosphereControl.y, tile.groundAtmosphereControl.y, camera.enableLighting > 0.5 && camera.lighting.z <= 0.5)",
  );
  assert.notEqual(m2dWgsl, ENHANCED_UW_WGSL);
  const m2dEval = buildRiverAndOpticsEvaluators(m2dWgsl);
  m2dEval.globals.camera.enableLighting = 1.0;
  m2dEval.globals.camera.lighting = V4(0.9, 0.3, 0.0, 0.0);
  assert.throws(() => assert.equal(m2dEval.evalFadeSelector(), 0.72), {
    code: "ERR_ASSERTION",
  });
});

// The `let` bindings of `scope` that `expr` needs, dependencies first, read
// from the shader's own lines (the binding closest before the use wins).
// Names in `given` are supplied by the caller and are not resolved.
function letBindingsFor(expr, scope, given, seen = new Set()) {
  const out = [];
  for (const m of expr.matchAll(/\b([A-Za-z_]\w*)\b/g)) {
    const name = m[1];
    if (given.has(name) || seen.has(name)) continue;
    const re = new RegExp(`\\blet\\s+${name}\\s*=`, "g");
    let at = -1;
    let headLen = 0;
    for (const hit of scope.matchAll(re)) {
      at = hit.index;
      headLen = hit[0].length;
    }
    if (at < 0) continue;
    seen.add(name);
    const end = scope.indexOf(";\n", at);
    assert.ok(end > at, `unterminated binding ${name}`);
    const line = scope.slice(at, end + 1);
    out.push(...letBindingsFor(line.slice(headLen), scope, given, seen));
    out.push(line);
  }
  return out;
}

// What the enhanced arm hands the celestial glint, evaluated from the shipped
// text: the intensity argument at the `computeCelestialWaterSpecular` call
// (by parameter position, with every binding it reads), the glint's own
// roughness law, and the Toksvig variance line.
function buildCelestialGlintSiteEvaluator(wgslSrc) {
  const fnAnchor = "fn computeCelestialWaterSpecular(";
  const fnOpen = wgslSrc.indexOf(fnAnchor) + fnAnchor.length - 1;
  const params = splitTopLevel(balancedParenBody(wgslSrc, fnOpen)).map((p) =>
    p.split(":")[0].trim(),
  );
  const callAnchor = "oceanContribution += computeCelestialWaterSpecular(";
  assert.equal(wgslSrc.split(callAnchor).length - 1, 1);
  const callAt = wgslSrc.indexOf(callAnchor);
  const args = splitTopLevel(
    balancedParenBody(wgslSrc, callAt + callAnchor.length - 1),
  );
  assert.equal(args.length, params.length);
  const intensityArg = args[params.indexOf("waveIntensity")];
  const scope = wgslSrc.slice(
    wgslSrc.indexOf("fn computeEnhancedOcean("),
    callAt,
  );
  const given = new Set(["waveIntensity", "waveNormalVariance"]);
  const bindings = letBindingsFor(intensityArg, scope, given).join("\n  ");
  const fnText = sliceExactlyOnce(wgslSrc, fnAnchor, "let nightGate");
  const roughLine = fnText.slice(
    fnText.indexOf("let roughness = "),
    fnText.indexOf(";\n", fnText.indexOf("let roughness = ")) + 1,
  );
  const globals = makeWgslGlobals({
    camera: { celestialControl: V4(1.0, 0.08, 1.0, 0.00465) },
  });
  const intensityAt = compileWgslFn(
    `fn __glintIntensity(waveIntensity: f32, waveNormalVariance: f32) -> f32 {
  ${bindings}
  return ${intensityArg};
}`,
    "__glintIntensity",
    globals,
  );
  const roughnessAt = compileWgslFn(
    `fn __glintRoughness(waveIntensity: f32) -> f32 {
  ${roughLine}
  return roughness;
}`,
    "__glintRoughness",
    globals,
  );
  const normalVarianceAt = compileWgslFn(
    `fn __toksvigVariance(uvFootprint: f32) -> f32 {
  ${sliceExactlyOnce(wgslSrc, "let normalVariance = clamp(", ";\n")};
  return normalVariance;
}`,
    "__toksvigVariance",
    globals,
  );
  return { intensityAt, roughnessAt, normalVarianceAt };
}

// A sunset or moonrise glint from a 2 m eye, 1-5 km out: the octave march
// still resolves the waves there (its weights reach 0 only from 70 km), so the
// glint keeps the tight lobe of its base roughness, while the Toksvig variance
// of the same pixels already sits at its 0.22 cap. The roughness rises only as
// the march's wave intensity falls.
function checkCelestialGlintKeepsTightLobe(wgslSrc) {
  const ev = buildCelestialGlintSiteEvaluator(wgslSrc);
  const pixelAngle = (60.0 * Math.PI) / 180.0 / 1080.0;
  const base = ev.roughnessAt(1.0);
  for (const d of [1000.0, 2000.0, 3000.0, 5000.0]) {
    const footprintM = (d * d * pixelAngle) / 2.0;
    const variance = ev.normalVarianceAt(
      footprintM / (2.0 * Math.PI * 6378137.0),
    );
    assert.ok(
      variance > 0.2,
      `the Toksvig variance is at its cap at ${d} m (${variance})`,
    );
    const r = ev.roughnessAt(ev.intensityAt(1.0, variance));
    assert.ok(
      Math.abs(r - base) <= 0.1 * base,
      `glint roughness at ${d} m from a 2 m eye stays within 10 % of ${base}: ${r}`,
    );
  }
  let prev = -Infinity;
  for (const w of [1.0, 0.75, 0.5, 0.25, 0.0]) {
    const r = ev.roughnessAt(ev.intensityAt(w, 0.22));
    assert.ok(
      r >= prev - 1e-12,
      `roughness rises as the wave intensity falls (${w}: ${r})`,
    );
    prev = r;
  }
  assert.ok(prev > base * 2.0, "a fully faded wave field roughens the glint");
}

test("celestial glint keeps a tight lobe wherever the octave march resolves the waves: a 2 m eye at 1-5 km gets the base roughness, and roughness rises only as the march fades", () => {
  checkCelestialGlintKeepsTightLobe(ENHANCED_UW_WGSL);
});

test("INERTNESS MUTANT — coupling the glint roughness to the Toksvig variance again turns the glint-lobe check RED", () => {
  const anchor =
    "    oceanContribution += computeCelestialWaterSpecular(\n      waterNormal,\n      viewDir,\n      sunDirEC,\n      normalEC,\n      waveIntensity,\n";
  assert.equal(ENHANCED_UW_WGSL.split(anchor).length - 1, 1);
  const coupled = ENHANCED_UW_WGSL.replace(
    anchor,
    "    let baseCelestialRoughness = clamp(\n      camera.celestialControl.y + (1.0 - waveIntensity) * CELESTIAL_DISTANCE_ROUGHEN,\n      CELESTIAL_MIN_ROUGHNESS,\n      1.0,\n    );\n    let coupledCelestialRoughness = clamp(\n      sqrt(baseCelestialRoughness * baseCelestialRoughness + 2.0 * waveNormalVariance),\n      CELESTIAL_MIN_ROUGHNESS,\n      1.0,\n    );\n    let celestialWaveIntensity =\n      1.0 - (coupledCelestialRoughness - camera.celestialControl.y) / CELESTIAL_DISTANCE_ROUGHEN;\n    oceanContribution += computeCelestialWaterSpecular(\n      waterNormal,\n      viewDir,\n      sunDirEC,\n      normalEC,\n      celestialWaveIntensity,\n",
  );
  assert.throws(() => checkCelestialGlintKeepsTightLobe(coupled), {
    code: "ERR_ASSERTION",
  });
});

// The fragment's river floor at a river/land classification edge, from the
// shipped text: the river-fraction lines of the hydrography block and the
// mask lines that read it (`fragRiverMask`, `verifiedRawWaterMask`,
// `nonSwampDryReject`, `coastalKarstElevationReject`, `defaultWaterMask`).
// Two test-side adapters, because wgsl-mini-eval has no `if` body with
// assignments and no u32 bit operations: the fraction's final assignment is
// read as a `let`, and the texel classification (`waterMaskTexelIsRiver`, the
// shader's own two-line rule: type code 9 in the low nibble of G) and the
// nearest-texel `isFragRiver` are computed here from the same synthetic
// texture. The bilinear mask sample is computed here too, with texel centres
// at +0.5 as the sampler has them.
function buildRiverEdgeEvaluator(wgslSrc = ENHANCED_UW_WGSL) {
  // The shader computes the fraction only under its guard (a river texel or a
  // partly-water fragment); otherwise the fraction keeps its 0.0 start. The
  // guard's condition is read from the shader and the fraction evaluated as
  // select(0.0, mix(...), guard); the guard's closing brace is dropped.
  const guard = sliceExactlyOnce(
    wgslSrc,
    "if (isFragRiver || (rawWaterMask > 0.001",
    ") {\n",
  ).slice("if (".length);
  const fraction = sliceExactlyOnce(
    wgslSrc,
    "let riverTc = waterUV * wmDim - 0.5;",
    "      }\n      var wideBoundaryMask",
  )
    .replace(/\n\s*\}\s*$/, "")
    .replace(
      "fragRiverFraction = mix(",
      "let fragRiverFraction = select(0.0, mix(",
    )
    .replace(/riverF\.y\);\s*$/, `riverF.y), ${guard});`);
  const oneLine = (anchor) =>
    `${sliceExactlyOnce(wgslSrc, anchor, ";\n").trimEnd()};`;
  const body = [
    fraction,
    oneLine("let fragRiverMask = "),
    oneLine("let verifiedRawWaterMask = "),
    oneLine("let nonSwampDryReject = "),
    oneLine("let coastalKarstElevationReject ="),
    oneLine("let defaultWaterMask = "),
  ].join("\n  ");
  const W = 8;
  const H = 8;
  // Columns 0-3 are a full-coverage river (R 1, type 9), columns 4-7 land.
  const texel = (c, r) => {
    const cc = Math.min(Math.max(c, 0), W - 1);
    const river = cc < 4;
    void r;
    return { r: river ? 1.0 : 0.0, code: river ? 9 : 0 };
  };
  const globals = makeWgslGlobals({});
  globals.__functions.waterMaskTexelIsRiver = (coord) =>
    texel(Math.trunc(coord.x), Math.trunc(coord.y)).code === 9 ? 1.0 : 0.0;
  const evalEdge = compileWgslFn(
    `fn __evalRiverEdge(waterUV: vec2<f32>, wmDim: vec2<f32>, rawWaterMask: f32, isFragRiver: bool, closeOrthoGate: f32, inlandRiverImageryWater: f32, strongBlueCyanWater: f32) -> vec4<f32> {
  let fragBiome = vec4<f32>(0.0);
  let warmDryLandReject = 0.2;
  let safeFragHeight = 2.0;
  let flatWaterSlopeKeep = 1.0;
  let fragNonVeg = 1.0;
  let baySeaLevelGate = 0.0;
  let orthoWaterSupplement = 0.0;
  ${body}
  return vec4<f32>(defaultWaterMask, verifiedRawWaterMask, nonSwampDryReject, fragRiverMask);
}`,
    "__evalRiverEdge",
    globals,
  );
  // `x` in texels across the tile's mask (the river/land edge is at x = 4).
  return (x, y, closeOrthoGate, imagery) => {
    const tc = [x - 0.5, y - 0.5];
    const base = [Math.floor(tc[0]), Math.floor(tc[1])];
    const f = [tc[0] - base[0], tc[1] - base[1]];
    const R = (c, r) => texel(c, r).r;
    const raw =
      (R(base[0], base[1]) * (1 - f[0]) + R(base[0] + 1, base[1]) * f[0]) *
        (1 - f[1]) +
      (R(base[0], base[1] + 1) * (1 - f[0]) +
        R(base[0] + 1, base[1] + 1) * f[0]) *
        f[1];
    const isRiver = texel(Math.floor(x), Math.floor(y)).code === 9;
    return evalEdge(
      V2(x / W, y / H),
      V2(W, H),
      raw,
      isRiver,
      closeOrthoGate,
      imagery.inland,
      imagery.blue,
    );
  };
}

// At the river/land texel edge the water mask the coast coverage reads is
// continuous (main draws 0.5 on both sides), at far range (closeOrthoGate 0)
// and near range over blue water (closeOrthoGate 1); and a muddy ochre river,
// which fails every imagery test, still draws in its interior near the camera.
function checkRiverFloorContinuousAtTheBank(wgslSrc) {
  const evalAt = buildRiverEdgeEvaluator(wgslSrc);
  const blue = { inland: 0.0, blue: 1.0 };
  const ochre = { inland: 0.0, blue: 0.0 };
  for (const [gate, imagery] of [
    [0.0, blue],
    [0.0, ochre],
    [1.0, blue],
  ]) {
    for (const y of [2.5, 4.0, 5.3]) {
      const riverSide = evalAt(4.0 - 1e-6, y, gate, imagery);
      const landSide = evalAt(4.0 + 1e-6, y, gate, imagery);
      assert.ok(
        Math.abs(riverSide.x - landSide.x) < 0.05,
        `the river mask steps at the bank (closeOrthoGate ${gate}): ${riverSide.x} | ${landSide.x}`,
      );
    }
    // And a sweep across the bank has no jump anywhere.
    let prev = evalAt(2.0, 3.5, gate, imagery).x;
    for (let x = 2.0 + 1 / 64; x <= 6.0; x += 1 / 64) {
      const cur = evalAt(x, 3.5, gate, imagery).x;
      assert.ok(
        Math.abs(cur - prev) < 0.05,
        `the river mask jumps by ${cur - prev} at x = ${x} (closeOrthoGate ${gate})`,
      );
      prev = cur;
    }
  }
  const interior = evalAt(1.5, 3.5, 1.0, ochre);
  assert.ok(
    interior.x > 0.4,
    `an ochre river keeps drawing in its interior near the camera (${interior.x})`,
  );
}

test("with the river mask the river floor is continuous across a river/land texel edge, and an ochre river still draws in its interior", () => {
  checkRiverFloorContinuousAtTheBank(ENHANCED_UW_WGSL);
});

test("INERTNESS MUTANT — the nearest-texel river floor turns the bank-continuity check RED", () => {
  const anchor =
    "let fragRiverMask = fragRiverFraction * smoothstep(0.20, 0.65, rawWaterMask);";
  assert.equal(ENHANCED_UW_WGSL.split(anchor).length - 1, 1);
  const nearest = ENHANCED_UW_WGSL.replace(
    anchor,
    "let fragRiverMask = select(0.0, smoothstep(0.20, 0.65, rawWaterMask), isFragRiver);",
  );
  assert.throws(() => checkRiverFloorContinuousAtTheBank(nearest), {
    code: "ERR_ASSERTION",
  });
});
