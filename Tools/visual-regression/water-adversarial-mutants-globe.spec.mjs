// water-adversarial-mutants-globe.spec.mjs — behavioral adversarial mutant suite for GlobeTerrain.wgsl water shading, CPU uniform packers, and probe-water-cells pending-pipeline refusal gating.
// @purpose Executes GlobeTerrain.wgsl ENHANCED_OCEAN / UNDERWATER_OPTICS wave-coordinate, evaluateStochasticWaveField, micro-surface, coastal-swell, and computeSubmergedVolumeComposite logic fed by real bundled CameraUB (272 floats) and TileUB (500 floats) plus probe-water-cells W5-B1/W5-B3 refusal laws, killing ADV-3a (MB1), ADV-3b, MX1 (MB2), MX2, ADV-5, and I2 with AssertionError.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import {
  byVariant,
  makeFakeBrowser,
} from "./fixtures/probe-water-cells-support.mjs";
import { engineShaderPath } from "./lib/engine-shader-source.mjs";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import { pageWaitForPendingPipelines } from "./lib/landing-cell-stage.mjs";
import {
  PROBE_EXIT_CODES,
  ProbeRefusal,
  UNMEASURED_REASONS,
  exitCodeForOutcome,
  verdictResultLabel,
} from "./lib/probe-refusal.mjs";
import { replaceFunctionBody } from "./lib/wgsl-function-body.mjs";
import {
  compileFunction,
  extractFunction,
  isVec,
  laneCount,
  laneValues,
  readConstants,
  stripComments,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  parseWgslStructLayout,
  unpackWgslStruct,
} from "./lib/wgsl-struct-layout.mjs";
import { ShaderDefineHi, preprocess } from "./lib/wgsl-variant.mjs";
import {
  assertBehavioralMutantTurnsRed,
  readLf,
} from "./water-spec-mutants.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_SRC = path.resolve(HERE, "../../packages/engine/Source");
const ENGINE_CORE_DIR = path.join(ENGINE_SRC, "Core");
const ENGINE_WGPU = path.join(ENGINE_SRC, "Renderer/WebGPU");
const GLOBE_TERRAIN_PATH = engineShaderPath(
  "Shaders/WebGPU/Globe/GlobeTerrain.wgsl",
);
const CAMERA_UB_PATH = path.join(ENGINE_WGPU, "WebGPUGlobeSurfaceCameraUB.ts");
const TILE_UB_PATH = path.join(ENGINE_WGPU, "WebGPUGlobeSurfaceTileUB.ts");
const PROBE_WATER_CELLS_PATH = path.join(HERE, "probe-water-cells.mjs");
const TEMP_ROOT = mkLaneTmp("water-adversarial-globe-");
after(() => removeLaneTmp(TEMP_ROOT));

const compileWgslFn = (src, name, globals) =>
  compileFunction(
    src
      .replace(/,(\s*\))/g, "$1")
      .replace(/(?<![.\w])([A-Za-z_]\w*)\.xy\b/g, "vec2<f32>($1.x, $1.y)")
      .replace(/(?<![.\w])([A-Za-z_]\w*)\.zw\b/g, "vec2<f32>($1.z, $1.w)"),
    name,
    globals,
  );

function makeVec(size, lanes) {
  if (size === 4) return vec4(lanes[0], lanes[1], lanes[2], lanes[3]);
  return size === 3
    ? vec(lanes[0], lanes[1], lanes[2])
    : vec2(lanes[0], lanes[1]);
}

const liftWgslScalar =
  (fn) =>
  (...args) => {
    const vectors = args.filter(isVec);
    if (vectors.length === 0) return fn(...args);
    const size = laneCount(vectors[0]);
    const cols = args.map((a) =>
      isVec(a) ? laneValues(a) : new Array(size).fill(a),
    );
    return makeVec(
      size,
      Array.from({ length: size }, (_, i) => fn(...cols.map((arr) => arr[i]))),
    );
  };

const WGSL_EXTRA_BUILTINS = {
  fract: liftWgslScalar((x) => x - Math.floor(x)),
  sin: liftWgslScalar(Math.sin),
  cos: liftWgslScalar(Math.cos),
  exp: liftWgslScalar(Math.exp),
  mix: liftWgslScalar((a, b, t) => a + (b - a) * t),
};

function periodicNormalTextureSampleGrad(_tex, _sampler, coord) {
  const tau = 2.0 * Math.PI;
  const u = coord.x - Math.floor(coord.x);
  const v = coord.y - Math.floor(coord.y);
  const nx =
    0.5 +
    0.22 * Math.sin(tau * (2 * u + v)) +
    0.14 * Math.cos(tau * (u - 3 * v));
  const ny =
    0.5 +
    0.21 * Math.cos(tau * (u + 2 * v)) -
    0.13 * Math.sin(tau * (3 * u - v));
  return makeVec(4, [nx, ny, 0.96, 1.0]);
}

let cachedUbPackersPromise = null;

function getRealGlobeUbPackers() {
  if (!cachedUbPackersPromise) {
    const realAllowlist = [
      "WebGPUGlobeSurfaceCameraUB.ts",
      "WebGPUGlobeSurfaceCameraBlocksUB.ts",
      // The camera-blocks packer reads the storm lightning bounce (0 with no storm).
      "WebGPUOceanWeatherCoupling.ts",
      "WebGPUGlobeSurfaceWaterUB.ts",
      "WebGPUGlobeSurfaceTileUB.ts",
      "WebGPUGlobeSurfaceTileBlocksUB.ts",
      "WebGPUGlobeSurfaceTypes.ts",
      "WebGPUGlobeTunables.ts",
      "WebGPUGlobeLightingFade.ts",
      "WebGPUVectorTileResources.ts",
      "webgpuTypeHelpers.ts",
      "GlobeSurfaceWeathering.ts",
    ];
    const stubSources = {
      "../../Scene/GlobeSurfaceTileProviderRendering.js":
        "export const isUndergroundVisible = () => false;\nexport const clipRectangleAntimeridian = (r) => r;",
      "../../Scene/CelestialWaterReflection.js":
        "export const resolveCelestialWaterTail = () => ({ enabled: 0, roughness: 0.08, sunIntensity: 1, sinAngularRadius: 0.00465, moonDirection: { x: 0, y: 0, z: 0 }, moonPhase: 0, moonIntensity: 0, moonSinAngularRadius: 0.0045 });",
      "../../Scene/GlobeNightImagery.js":
        "export const nightImageryTileIsRetired = () => false;\nexport const resolveNightImageryFadeTilePixels = () => 256;",
      "../../Scene/GlobeOceanWaveClock.js":
        "export const OCEAN_WAVE_NOMINAL_FPS = 60.0;",
      "../../Scene/SceneMode.js":
        "export default { MORPHING: 0, COLUMBUS_VIEW: 1, SCENE2D: 2, SCENE3D: 3 };",
      "./WebGPURTEAssertions.js":
        "export const assertCameraRTERoundTrip = () => {};",
      "./WebGPULogDepth.js": "export const recordLogDepthEncoder = () => {};",
      "./WebGPUCloudShadowFrame.js":
        "export const writeCloudShadowViewProjectionRelativeToEye = () => {};",
      "./WebGPUGlobeFragmentDebug.js":
        "export const getActiveDebugSentinel = () => null;",
      "./WebGPUGlobeSurfaceTextures.js":
        "export const resolveImageryProjection = () => ({ isMercator: false });",
    };
    const loadUb = (ubPath) =>
      bundle({
        path: ubPath,
        source: readLf(ubPath),
        real: realAllowlist,
        realDir: ENGINE_CORE_DIR,
        stubSources,
      });
    cachedUbPackersPromise = Promise.all([
      loadUb(CAMERA_UB_PATH),
      loadUb(TILE_UB_PATH),
    ]).then(([cameraUbMod, tileUbMod]) => ({ cameraUbMod, tileUbMod }));
  }
  return cachedUbPackersPromise;
}

const WGS84_A = 6378137.0;
const WGS84_B = 6356752.314245179;
const WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A);

function cartographicToEcef(lonRad, latRad, heightM) {
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * sinLat * sinLat);
  return {
    x: (n + heightM) * cosLat * Math.cos(lonRad),
    y: (n + heightM) * cosLat * Math.sin(lonRad),
    z: (n * (1.0 - WGS84_E2) + heightM) * sinLat,
  };
}

function enuBasisAt(lonRad, latRad) {
  const sL = Math.sin(lonRad),
    cL = Math.cos(lonRad),
    sP = Math.sin(latRad),
    cP = Math.cos(latRad);
  return {
    east: { x: -sL, y: cL, z: 0 },
    north: { x: -sP * cL, y: -sP * sL, z: cP },
    up: { x: cP * cL, y: cP * sL, z: sP },
  };
}

function packGlobeUniforms(packers, cameraLayout, tileLayout, opts) {
  const { eyeLonRad, eyeLatRad, eyeHeightM, tileRect, waveTime = 14.5 } = opts;
  globalThis.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x8 };
  const eyeWC = cartographicToEcef(eyeLonRad, eyeLatRad, eyeHeightM);
  const hi = {
    x: Math.fround(eyeWC.x),
    y: Math.fround(eyeWC.y),
    z: Math.fround(eyeWC.z),
  };
  const lo = { x: eyeWC.x - hi.x, y: eyeWC.y - hi.y, z: eyeWC.z - hi.z };
  const camHost = {
    _cameraUniformData: new Float32Array(cameraLayout.totalFloats),
    _cameraMvpScratch: new Float64Array(16),
    _diagShouldLog: () => false,
  };
  const tileHost = {
    _device: null,
    _imageryTextureCache: new Map(),
    _waterMaskTextureCache: new Map(),
    _tileUniformData: new Float32Array(tileLayout.totalFloats),
    _tileUniformU32View: new Uint32Array(tileLayout.totalFloats),
    _diagLastLayerCountLogMs: Infinity,
    _diagLastFogLogMs: Infinity,
    _diagFogMissingLogged: true,
    _diagShouldLog: () => false,
  };
  const fakeDevice = {
    createBuffer: ({ size }) => ({ size }),
    queue: { writeBuffer() {} },
  };
  const id4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const sunDir = { x: 0.3, y: 0.4, z: 0.866 };
  const uniformState = {
    view: id4,
    projection: id4,
    view3D: id4,
    modelViewProjectionRelativeToEye: id4,
    cameraPosition: eyeWC,
    encodedCameraPositionMCHigh: hi,
    encodedCameraPositionMCLow: lo,
    lightDirectionEC: sunDir,
    sunDirectionWC: sunDir,
    sunDirectionEC: sunDir,
    moonDirectionEC: { x: 0, y: 0, z: -1 },
    currentFrustum: { x: 0.5, y: 1.0e7 },
    eyeHeight: eyeHeightM,
    eyeCartographic: { x: eyeLonRad, y: eyeLatRad, z: eyeHeightM },
    eyeEllipsoidCurvature: { x: 1 / WGS84_A, y: 1 / WGS84_B },
    eyeToEnu: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    oceanWaveSeconds: waveTime,
  };
  const oneOver = { x: 1 / WGS84_A, y: 1 / WGS84_A, z: 1 / WGS84_B };
  const tileProvider = {
    enableEnhancedOcean: true,
    hasWaterMask: true,
    showWaterEffect: true,
    oceanNormalMap: {},
    oceanVerticalDatum: "ELLIPSOID",
    oceanTideEnabled: false,
    oceanWaveSeconds: waveTime,
    tilingScheme: {
      ellipsoid: { maximumRadius: WGS84_A, oneOverRadii: oneOver },
    },
  };
  const frameState = {
    mode: 3,
    frameNumber: 1,
    camera: { positionWC: eyeWC, positionCartographic: { height: eyeHeightM } },
    context: {},
    fog: { enabled: false, density: 0, minimumBrightness: 0 },
  };
  const width = tileRect.east - tileRect.west;
  const height = tileRect.north - tileRect.south;
  const tile = {
    level: 13,
    x: 1024,
    y: 3500,
    rectangle: { ...tileRect, width, height },
  };
  const mesh = { center: eyeWC, minimumHeight: -50, maximumHeight: 50 };
  const sTile = { renderedMesh: mesh, waterMaskTexture: {} };
  const { cameraUbMod, tileUbMod } = packers;
  cameraUbMod.createCameraUniformBuffer(
    camHost,
    fakeDevice,
    uniformState,
    sTile,
    tileProvider,
    mesh,
    frameState,
    tile,
  );
  tileUbMod.createTileUniformBuffer(
    tileHost,
    fakeDevice,
    sTile,
    tileProvider,
    frameState,
    tile,
    [],
    false,
  );
  return {
    camera: unpackWgslStruct(cameraLayout, camHost._cameraUniformData),
    tile: unpackWgslStruct(tileLayout, tileHost._tileUniformData),
    eyeWC,
  };
}

function sliceBetween(source, startMarker, endMarker, label) {
  const s = source.indexOf(startMarker);
  assert.ok(s >= 0, `${label}: missing start marker ${startMarker}`);
  const e = source.indexOf(endMarker, s);
  assert.ok(e > s, `${label}: missing end marker ${endMarker}`);
  return source.slice(s, e);
}

// Assemble a straight-line WGSL probe function from the contiguous wave-phase,
// stochastic wave, micro-surface octave-2, and coastal-swell blocks in computeEnhancedOcean.
function buildOceanWorldLockEvaluator(wgslEnhanced) {
  const stripped = stripComments(wgslEnhanced);
  const constants = readConstants(stripped);
  const body = extractFunction(stripped, "computeEnhancedOcean").body;
  const euvBlock = sliceBetween(
    body,
    "let spanNorm = tile.oceanWavePhaseB.zw;",
    "var waveN =",
    "euv",
  );
  // The block stops before the hydro-flow read (binding 14); the probe binds
  // the hydro locals at their values with no hydro source (header0.x = 0:
  // flow inactive, zero current).
  const worldRepBlock = sliceBetween(
    body,
    "let worldRep1 =",
    "let hydroFlowActive = hydroFlowBuffer.header0.x > 0.5;",
    "worldRep",
  );
  const stochasticBlock = sliceBetween(
    body,
    "let stochasticWave =",
    "waveN = normalize(mix(waveN, deGriddedWaveN, subHarmonicBlend));",
    "stochastic",
  );
  const microBlock = sliceBetween(
    body,
    "let microAdv = riverFlowAdvection * 0.25;",
    "catsPawGust = mix(",
    "micro",
  );
  const swellBlock = sliceBetween(
    body,
    "let swellStochastic =",
    "coastalSwellTrain =",
    "swell",
  );
  const swellExpr = sliceBetween(
    body,
    "coastalSwellTrain =",
    "let coastalHomogenizeGate =",
    "swellExpr",
  )
    .replace(/^coastalSwellTrain\s*=\s*/, "")
    .replace(/;\s*\}\s*$/, ";");

  const probeWgsl = `fn __evalWorldLockedWaveProbe(uv: vec2<f32>, uvDx: vec2<f32>, uvDy: vec2<f32>, fragEnuFromEye: vec2<f32>, t: f32, camAlt: f32, distance: f32) -> vec4<f32> {
  ${euvBlock}
  let baseWaveN = sampleOceanWaveNormals(euvLocal, euvDx, euvDy, tile.oceanWavePhaseA.xy, tile.oceanWavePhaseA.zw, tile.oceanWavePhaseB.xy, t);
  let waveN = baseWaveN;
  let waveTangentSlope = baseWaveN.xy;
  ${worldRepBlock}
  let hydroFlowActive = false;
  let hydroFlow = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  let hydroCosLatInv = 1.0;
  let oceanCurrentShift = vec2<f32>(0.0, 0.0);
  let wRot1: f32 = 0.6;
  let wRot2: f32 = 0.6;
  ${stochasticBlock}
  let outWaveN = normalize(mix(waveN, deGriddedWaveN, subHarmonicBlend));
  let underwaterClock = t;
  let microPhase = fract(worldRep2) * 6.2831853;
  let riverFlowAdvection = vec2<f32>(0.0, 0.0);
  ${microBlock}
  let microSurfaceGate = 1.0 - smoothstep(90.0, 320.0, distance);
  let catsPaw = mix(0.5, 0.5 + 0.32 * microTrigB.x + 0.18 * microTrigB.y, microSurfaceGate);
  let slick = smoothstep(0.55, 0.88, microTrigB.z * microTrigB.w) * microSurfaceGate;
  let coastalSwellBand = smoothstep(160.0, 900.0, camAlt) * 0.8;
  ${swellBlock}
  let swellVal = ${swellExpr}
  return vec4<f32>(outWaveN.x + baseWaveN.x * 0.25, outWaveN.y + baseWaveN.y * 0.25, catsPaw + slick, swellVal);
}`;

  return (camera, tile, args) => {
    const globals = {
      ...constants,
      camera,
      tile,
      oceanNormalMap: {},
      oceanNormalSampler: {},
      __functions: {
        ...WGSL_EXTRA_BUILTINS,
        textureSampleGrad: periodicNormalTextureSampleGrad,
      },
    };
    for (const fnName of [
      "oceanOctaveLodWeight",
      "sampleOceanWaveNormals",
      "evaluateStochasticWaveField",
      // The surface call site goes through this wrapper (seabed-lattice cross
      // phase from camera.waterWaveGroupControl.zw).
      "evaluateOceanWaveGroup",
    ]) {
      globals.__functions[fnName] = compileWgslFn(stripped, fnName, globals);
    }
    return compileWgslFn(probeWgsl, "__evalWorldLockedWaveProbe", globals)(
      args.uv,
      args.uvDx,
      args.uvDy,
      args.fragEnuFromEye,
      args.t,
      args.camAlt,
      args.distance,
    );
  };
}

const maxVec4Delta = (a, b) =>
  Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.z - b.z),
    Math.abs(a.w - b.w),
  );

async function runWorldLockAndSeamGate(ctx) {
  const packers = await getRealGlobeUbPackers();
  const src = ctx.readSource(GLOBE_TERRAIN_PATH);
  const wgslEnhanced = preprocess(src, 0, ShaderDefineHi.ENHANCED_OCEAN);
  const cameraLayout = parseWgslStructLayout(wgslEnhanced, "CameraUniforms");
  const tileLayout = parseWgslStructLayout(wgslEnhanced, "TileUniforms");
  assert.equal(cameraLayout.totalFloats, 272);
  assert.equal(tileLayout.totalFloats, 500);
  const evalProbe = buildOceanWorldLockEvaluator(wgslEnhanced);

  // Real level-13 GeographicTilingScheme dyadic tile seam (16384 x 8192 grid):
  // tileWest = x=1023, tileEast = x=1024 along -157.5 deg longitude.
  const deg = Math.PI / 180.0;
  const spanLon = (360.0 / 16384.0) * deg;
  const spanLat = (180.0 / 8192.0) * deg;
  const seamLon = (-180.0 + (1024 * 360.0) / 16384.0) * deg;
  const south = (-90.0 + (5060 * 180.0) / 8192.0) * deg;
  const lat = south + 0.5 * spanLat;
  const westRect = {
    west: seamLon - spanLon,
    south,
    east: seamLon,
    north: south + spanLat,
  };
  const eastRect = {
    west: seamLon,
    south,
    east: seamLon + spanLon,
    north: south + spanLat,
  };

  // Fixed ECEF ocean fragment at the seam midpoint; camera pans +50 m East.
  const targetWC = cartographicToEcef(seamLon, lat, 0.0);
  const basis = enuBasisAt(seamLon, lat);
  const camAlt = 250.0;
  const dLon50m = 50.0 / (WGS84_A * Math.cos(lat));
  const eyeLonA = seamLon - 0.5 * dLon50m;
  const packAt = (eyeLonRad, tileRect) =>
    packGlobeUniforms(packers, cameraLayout, tileLayout, {
      eyeLonRad,
      eyeLatRad: lat,
      eyeHeightM: camAlt,
      tileRect,
    });
  const poseA = packAt(eyeLonA, eastRect);
  const poseB = packAt(eyeLonA + dLon50m, eastRect);
  const westPacked = packAt(eyeLonA, westRect);

  const evalAt = (packed, uv) => {
    const dx = targetWC.x - packed.eyeWC.x;
    const dy = targetWC.y - packed.eyeWC.y;
    const dz = targetWC.z - packed.eyeWC.z;
    const fragEnuFromEye = makeVec(2, [
      dx * basis.east.x + dy * basis.east.y + dz * basis.east.z,
      dx * basis.north.x + dy * basis.north.y + dz * basis.north.z,
    ]);
    return evalProbe(packed.camera, packed.tile, {
      uv: makeVec(2, [uv.x, uv.y]),
      uvDx: makeVec(2, [1.0e-4, 0.0]),
      uvDy: makeVec(2, [0.0, 1.0e-4]),
      fragEnuFromEye,
      t: packed.tile.time,
      camAlt,
      distance: 255.0,
    });
  };

  const panDelta = maxVec4Delta(
    evalAt(poseA, vec2(0.37, 0.5)),
    evalAt(poseB, vec2(0.37, 0.5)),
  );
  assert.ok(
    panDelta < 1.0e-5,
    `+50 m camera pan drifted ocean wave shading by ${panDelta}`,
  );
  const seamDelta = maxVec4Delta(
    evalAt(westPacked, vec2(1.0, 0.5)),
    evalAt(poseA, vec2(0.0, 0.5)),
  );
  assert.ok(
    seamDelta < 1.0e-5,
    `adjacent tileWest/tileEast seam jumped by ${seamDelta}`,
  );
}

// Lower the two side-effect-free `if (gate > 1.0e-3) { color = mix(...); }`
// blocks in computeSubmergedVolumeComposite into equivalent `select(...)` mixes.
function lowerSubmergedCompositeForMiniEval(wgslSource) {
  return wgslSource
    .replace(
      "if (photicDiveGate > 1.0e-3) {",
      "let __photicGateActive = select(0.0, photicDiveGate, photicDiveGate > 1.0e-3);",
    )
    .replace(
      "    color = mix(color, photicVolumeColor, photicDiveGate);\n  }",
      "  let __afterPhoticColor = mix(color, photicVolumeColor, __photicGateActive);",
    )
    .replace(
      "if (abyssalDiveGate > 1.0e-3) {",
      "let __abyssalGateActive = select(0.0, abyssalDiveGate, abyssalDiveGate > 1.0e-3);",
    )
    .replace(
      "    color = mix(color, abyssalVolumeColor, abyssalDiveGate);\n  }\n  return color;",
      "  return mix(__afterPhoticColor, abyssalVolumeColor, __abyssalGateActive);",
    );
}

async function runSubmergedOpticsAltitudeSweepGate(ctx) {
  const packers = await getRealGlobeUbPackers();
  const defines =
    ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.UNDERWATER_OPTICS;
  const wgslUw = preprocess(ctx.readSource(GLOBE_TERRAIN_PATH), 0, defines);
  const cameraLayout = parseWgslStructLayout(wgslUw, "CameraUniforms");
  const tileLayout = parseWgslStructLayout(wgslUw, "TileUniforms");
  assert.equal(cameraLayout.totalFloats, 272);
  assert.equal(tileLayout.totalFloats, 500);

  const lowered = stripComments(lowerSubmergedCompositeForMiniEval(wgslUw));
  const constants = readConstants(lowered);
  const deg = Math.PI / 180.0;
  const tileRect = {
    west: -157.6 * deg,
    south: 21.2 * deg,
    east: -157.5 * deg,
    north: 21.3 * deg,
  };
  const surfaceColor = makeVec(3, [0.03, 0.14, 0.24]);

  const evalAtEyeHeight = (eyeHeightM) => {
    const packed = packGlobeUniforms(packers, cameraLayout, tileLayout, {
      eyeLonRad: -157.55 * deg,
      eyeLatRad: 21.25 * deg,
      eyeHeightM,
      tileRect,
    });
    const globals = {
      ...constants,
      camera: packed.camera,
      tile: packed.tile,
      __functions: { ...WGSL_EXTRA_BUILTINS },
    };
    const fnName = "computePhoticSeafloorCaustics";
    globals.__functions[fnName] = compileWgslFn(lowered, fnName, globals);
    const out = compileWgslFn(
      lowered,
      "computeSubmergedVolumeComposite",
      globals,
    )(
      surfaceColor,
      60.0,
      0.85,
      makeVec(2, [0.04, -0.03]),
      makeVec(2, [12.35, -7.8]),
      makeVec(2, [6.0, 30.0]),
      0.42,
      8.5,
      32.0,
      1.0,
      1.0,
    );
    return Math.hypot(
      out.x - surfaceColor.x,
      out.y - surfaceColor.y,
      out.z - surfaceColor.z,
    );
  };

  const subDelta = evalAtEyeHeight(-12.0);
  assert.ok(
    subDelta > 0.05,
    `expected submerged -12 m delta > 0.05, got ${subDelta}`,
  );
  for (const altM of [
    0.05, 0.2, 0.5, 2.0, 5.0, 10.0, 14.0, 18.0, 24.0, 28.0, 36.0, 50.0, 150.0,
  ]) {
    const delta = evalAtEyeHeight(altM);
    assert.ok(Number.isFinite(delta), `airborne ${altM} m produced NaN`);
    if (altM >= 0.2)
      assert.equal(
        delta,
        0,
        `airborne ${altM} m triggered submergence (${delta})`,
      );
  }
}

async function runStuckPagePipelineWait(arg) {
  const prevViewer = globalThis.viewer;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => queueMicrotask(cb);
  const stats = { pipelineCache: { pending: 2, created: 4 } };
  const context = {
    isWebGPU: true,
    rendererType: "webgpu",
    getRendererStatistics: () => stats,
  };
  globalThis.viewer = {
    clock: { currentTime: 0 },
    scene: { render() {}, context },
  };
  try {
    return await pageWaitForPendingPipelines({
      ...arg,
      maxFrames: 5,
      settleReads: 2,
    });
  } finally {
    if (prevViewer === undefined) delete globalThis.viewer;
    else globalThis.viewer = prevViewer;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  }
}

let adv7RunCounter = 0;

async function runRefusalAndPendingPipelineGate(ctx) {
  const unmeasured = UNMEASURED_REASONS.CONTENDED;
  assert.equal(
    exitCodeForOutcome({
      verdicts: [
        { id: "v-fail", pass: false },
        { id: "v-notrun", pass: false, notRun: true },
        { id: "v-unmeasured", pass: false, notRun: true, unmeasured },
      ],
    }),
    PROBE_EXIT_CODES.FAILURE,
  );
  assert.equal(
    exitCodeForOutcome({
      verdicts: [{ id: "v-notrun", pass: false, notRun: true }],
    }),
    PROBE_EXIT_CODES.FAILURE,
  );
  assert.equal(
    exitCodeForOutcome({
      refusal: new ProbeRefusal("pipelines-undrained", "cache stuck"),
      verdicts: [{ id: "v-notrun", pass: false, notRun: true }],
    }),
    PROBE_EXIT_CODES.REFUSAL,
  );

  const waterProbeMod = await ctx.importModule(PROBE_WATER_CELLS_PATH);
  adv7RunCounter += 1;
  const browser = makeFakeBrowser(
    { urls: [], contexts: 0 },
    {
      pipelines: (_rigId, r, arg) =>
        r === "webgpu" ? runStuckPagePipelineWait(arg) : null,
    },
  );
  const records = await waterProbeMod.descriptor.cells({
    browser,
    run: 0,
    options: { arm: "before", cells: "coast-50km", renderers: ["webgpu"] },
    origin: "http://localhost:8080",
    outputDirectory: path.join(TEMP_ROOT, `adv7-${adv7RunCounter}`),
    captures: [],
  });

  const onRec = byVariant(records, "on");
  assert.ok(onRec.pipelines, "expected record.pipelines on leg-2 WebGPU cell");
  assert.equal(onRec.pipelines.requested, true);
  assert.equal(onRec.pipelines.timedOut, true);
  assert.equal(typeof onRec.notRun, "string");
  assert.ok(
    onRec.notRun.startsWith("the render pipeline cache did not drain ("),
  );
  assert.equal(onRec.capture, undefined);

  const summary = waterProbeMod.summarizeWaterRecords(records);
  const verdicts = waterProbeMod.waterVerdicts(records, summary, null, {
    arm: "before",
  });
  const stageVerdict = verdicts.find(
    (v) => v.id === "coast-50km:on:webgpu:run0:stage",
  );
  assert.ok(stageVerdict);
  assert.equal(stageVerdict.notRun, true);
  assert.equal(verdictResultLabel(stageVerdict), "NOT RUN");
}

const killGlobe = (label, replacements, gate = runWorldLockAndSeamGate) =>
  assertBehavioralMutantTurnsRed(
    label,
    [{ file: GLOBE_TERRAIN_PATH, replacements }],
    gate,
  );

const killWaterProbe = (label, replacements) =>
  assertBehavioralMutantTurnsRed(
    label,
    [
      {
        file: PROBE_WATER_CELLS_PATH,
        rewriteRelativeImports: true,
        replacements,
      },
    ],
    runRefusalAndPendingPipelineGate,
  );

test("ADV-3 (W5-PIN): GlobeTerrain ENHANCED_OCEAN wave phases and evaluateStochasticWaveField stay stationary across +50 m camera pan and tileWest/tileEast seam, killing ADV-3a (MB1), ADV-3b, MX1 (MB2), and MX2", async () => {
  await killGlobe("ADV-3a / MB1 (worldRep1 camera-relative fragEnuFromEye)", [
    [
      "  let worldRep1 = tile.oceanWavePhaseA.xy + euvLocal * OCEAN_OCTAVE_REPEATS_1;",
      "  let worldRep1 = fragEnuFromEye / 150.0;",
    ],
  ]);
  await killGlobe("ADV-3b (0.73 harmonic in evaluateStochasticWaveField)", [
    [
      "  let p0 = vec2<f32>(\n    dir0.x + dir0.y,",
      "  let p0 = vec2<f32>(\n    dir0.x * 0.73 + dir0.y,",
    ],
  ]);
  await killGlobe("MX1 / MB2 (worldRep2 camera-relative fragEnuFromEye)", [
    [
      "  let worldRep2 = tile.oceanWavePhaseA.zw + euvLocal * OCEAN_OCTAVE_REPEATS_2;",
      "  let worldRep2 = fragEnuFromEye / 50.0;",
    ],
  ]);
  await killGlobe(
    "MX2 (evaluateStochasticWaveField call site fragEnuFromEye)",
    [
      [
        "      let stochasticWave = evaluateOceanWaveGroup(worldGroupRep, euvLocal, t);",
        "      let stochasticWave = evaluateOceanWaveGroup(fragEnuFromEye / 1200.0, euvLocal, t);",
      ],
    ],
  );
  await killGlobe(
    "MX2b (evaluateOceanWaveGroup cross-phase argument fragEnuFromEye)",
    [
      [
        "      let stochasticWave = evaluateOceanWaveGroup(worldGroupRep, euvLocal, t);",
        "      let stochasticWave = evaluateOceanWaveGroup(worldGroupRep, euvLocal + fragEnuFromEye * 1.3e-6, t);",
      ],
    ],
  );
  await killGlobe(
    "ADV-3 whole-body replaceFunctionBody non-periodic stochastic wave",
    (src) =>
      replaceFunctionBody(
        src,
        "evaluateStochasticWaveField",
        "  let s = sin(waveCoord.x * 0.37 + t);\n  return vec4<f32>(s, -s, 0.85, s);",
      ),
  );
});

test("ADV-5: computeSubmergedVolumeComposite engages underwater (-12 m) and stays 0 across airborne sweep (>= 0.2 m), killing [16, 40] m airborne notch mutant", async () => {
  await killGlobe(
    "ADV-5 ([16, 40] m airborne submergence notch in computeSubmergedVolumeComposite)",
    [
      [
        `  let presetPhoticGate =
    smoothstep(7.0, 11.0, waterDepth) *
    (1.0 - smoothstep(24.0, 36.0, waterDepth)) *
    smoothstep(16.0, 17.5, rawEyeH) *
    (1.0 - smoothstep(20.0, 22.5, rawEyeH)) *
    presetGateKeep;`,
        `  let presetPhoticGate =
    smoothstep(16.0, 17.5, rawEyeH) *
    (1.0 - smoothstep(36.0, 40.0, rawEyeH)) *
    presetGateKeep;`,
      ],
    ],
    runSubmergedOpticsAltitudeSweepGate,
  );
});

test("ADV-7 (W5-B1 / W5-B3): exitCodeForOutcome preserves FAILURE ahead of notRun and probe-water-cells marks undrained pipelines NOT RUN, killing mutant I2", async () => {
  await killWaterProbe(
    "I2a (probe-water-cells waitForPendingPipelines: false)",
    [["waitForPendingPipelines: true,", "waitForPendingPipelines: false,"]],
  );
  await killWaterProbe("I2b (probe-water-cells timedOut guard bypassed)", [
    [
      "pipelines?.timedOut === true ||\n        (pipelines?.pendingAtEnd ?? pipelines?.finalPending ?? 0) > 0",
      "false",
    ],
  ]);
});
