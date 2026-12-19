// water-whole-earth-integration-and-perf.spec.mjs — Whole-Earth cross-subsystem integration, 5-consumer < 1 mm sea-level synchronization, 3-round GPU/CPU performance pruning, <= 1.0e-5 radiance invariance, multi-context isolation, CesiumDebug.waterStatus(), flagship Sandcastle presets, and M1..M6 inertness mutants.
// @purpose Executes WaterUnderwaterGodRays.wgsl, UNDERWATER_VOLUME_COMPOSITE_WGSL, OceanSurface.wgsl, GlobeTerrain.wgsl, WebGPUOceanRenderer, WebGPUUnderwaterVolumePass, OceanTideAtlasHelper, OceanSurfacePrimitive, EllipsoidalOceanQuadtree, GlobeWaterDiveGate, WebGPUGlobeSurfaceTileUB, WebGPUGlobeSurfaceWaterUB, WebGPUSceneWaterVolume, and CesiumDebug across whole-Earth regimes and 6 adversarial mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as Naga from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import * as H from "./lib/ocean-fft-device-harness.mjs";
import { compileComputeModule } from "./lib/wgsl-compute-exec.mjs";
import { analyze as analyzeDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import * as M from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  readEngineShader,
  shaderDefines,
} from "./lib/wgsl-variant.mjs";

enableEngineTsResolution();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENG = path.join(ROOT, "packages/engine/Source");
const NAGA_WASM = `${ROOT}/Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm`;
const DEG = Math.PI / 180.0;
const toPosix = (p) => p.split("\\").join("/");

const WGSL_GOD_RAYS = readEngineShader(
  "Shaders/WebGPU/Ocean/WaterUnderwaterGodRays.wgsl",
);
const WGSL_OCEAN = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
const WGSL_GLOBE = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
const { ShaderDefine, ShaderDefineHi, ShaderDefineExt, ShaderSourceId } =
  shaderDefines;

let nagaReady = false;
before(async () => {
  if (!nagaReady) {
    await Naga.default({ module_or_path: fs.readFileSync(NAGA_WASM) });
    nagaReady = true;
  }
});

H.createRecordingDevice();
const BUNDLE_SPEC =
  "Core/Cartesian3.js:default as Cartesian3;Core/Cartographic.js:default as Cartographic;Core/Ellipsoid.js:default as Ellipsoid;Core/GeoidUndulationGrid.js:default as GeoidUndulationGrid;Core/HarmonicTideModel.js:default as HarmonicTideModel;Core/JulianDate.js:default as JulianDate;Core/Rectangle.js:default as Rectangle;Core/TidalConstituents.js:default as TidalConstituents;Core/TideConstituentGrid.js:default as TideConstituentGrid;Core/VerticalDatum.js:default as VerticalDatum;Scene/CesiumDebug.js:default as installCesiumDebug;Scene/OceanSurfacePrimitive.js:default as OceanSurfacePrimitive;Scene/EllipsoidalOceanQuadtree.ts:EllipsoidalOceanQuadtree;Scene/GlobeWaterDiveGate.js:evaluateLocalSeaLevelAtCamera;Scene/OceanTideAtlasHelper.js:sampleTideAtlasWithCachedPhasors, evaluateUnifiedTideMeters, evaluateUnifiedSeaLevelMeters;Renderer/WebGPU/WebGPUOceanRenderer.ts:updateWebGPUOcean, destroyWebGPUOceanResources;Renderer/WebGPU/WebGPUGlobeSurfaceTileUB.ts:createTileUniformBuffer;Renderer/WebGPU/WebGPUUnderwaterVolumePass.ts:executeUnderwaterVolumeComposite, UNDERWATER_VOLUME_COMPOSITE_WGSL;Renderer/WebGPU/WebGPUOceanLifecycle.ts:resolveOceanSurfaceShaderSource;Renderer/WebGPU/WebGPUGlobeSurfaceWaterUB.ts:resolveWaterCameraLanes, writeWaterCameraTail;Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts:OCEAN_TIDE_HEIGHT_OFFSET, TILE_UNIFORM_FLOATS, WATER_CAMERA_CONTROL_OFFSET;Renderer/WebGPU/WebGPUSceneWaterVolume.js:isSceneWaterVolumeActive, packSceneWaterAndVesselWakeUniforms, SCENE_WATER_OPTICS_OFFSET, SCENE_WATER_SURFACE_OFFSET, GLOBE_WATER_STYLE2_OFFSET";

function kv(s, o = {}) {
  for (const p of s.split(";")) {
    const [k, v] = p.split("=");
    o[k] =
      v === "true" ? true : v === "false" ? false : Number.isNaN(+v) ? v : +v;
  }
  return o;
}

let bundleNonce = 0;
async function loadIntegrationBundle({ transform = (_, text) => text } = {}) {
  const contents = BUNDLE_SPEC.split(";")
    .map((it) => {
      const [r, n] = it.split(":");
      let file = path.join(ENG, r);
      if (!fs.existsSync(file) && r.startsWith("Core/")) {
        const core = path.join(
          ENG,
          "../../core/Source",
          r.slice("Core/".length),
        );
        if (fs.existsSync(core)) {
          file = core;
        }
      }
      return `export { ${n} } from ${JSON.stringify(toPosix(file))};`;
    })
    .join("\n");
  const resolveDir = path.join(ENG, "Renderer/WebGPU");
  const stdin = { contents, resolveDir, sourcefile: "uinen.js", loader: "js" };
  const plugin = {
    name: "uinen-harness",
    setup(b) {
      b.onResolve({ filter: /Shaders\/WebGPU\/.+\.js$/ }, (a) => {
        const s = H.resolveShaderModuleSource(a.resolveDir, a.path);
        return s === undefined ? undefined : { path: s };
      });
      b.onLoad({ filter: /\.wgsl$/ }, async (a) => {
        const s = (await fs.promises.readFile(a.path, "utf8")).replaceAll(
          "\r\n",
          "\n",
        );
        const out = JSON.stringify(transform(toPosix(a.path), s));
        return { contents: `export default ${out};`, loader: "js" };
      });
      b.onLoad({ filter: /\.(ts|js)$/ }, async (a) => {
        if (a.path.includes("node_modules")) return undefined;
        const raw = await fs.promises.readFile(a.path, "utf8");
        const s = raw.replaceAll("\r\n", "\n");
        const loader = a.path.endsWith(".ts") ? "ts" : "js";
        return { contents: transform(toPosix(a.path), s), loader };
      });
    },
  };
  const opts = kv(
    "bundle=true;write=false;format=esm;platform=node;target=es2022;logLevel=silent",
    { stdin, plugins: [plugin] },
  );
  const res = await build(opts);
  const b64 = Buffer.from(`${res.outputFiles[0].text}\n//${++bundleNonce}`);
  return import(`data:text/javascript;base64,${b64.toString("base64")}`);
}

const B = await loadIntegrationBundle();
const { Cartesian3, Cartographic, Ellipsoid, GeoidUndulationGrid } = B;
const { HarmonicTideModel, JulianDate, Rectangle, TidalConstituents } = B;
const { TideConstituentGrid, VerticalDatum } = B;

function replaceOnce(source, from, to, label, count = 1) {
  const parts = source.replaceAll("\r\n", "\n").split(from);
  assert.equal(parts.length, count + 1, `anchor ${label}`);
  return parts.join(to);
}

async function mustFailWithAssertion(fn, label) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught && caught.code === "ERR_ASSERTION", `mutant ${label}`);
}

const countLfText = (raw) => {
  const s = raw.replaceAll("\r\n", "\n");
  return s.endsWith("\n") ? s.split("\n").length - 1 : s.split("\n").length;
};
const countLfLines = (rel) =>
  countLfText(fs.readFileSync(path.join(ROOT, rel), "utf8"));

function createRenderPassRecorder() {
  const [draws, enc] = [[], { pipeline: null, setBindGroup() {}, end() {} }];
  enc.setPipeline = (p) => (enc.pipeline = p);
  enc.draw = (...a) => draws.push({ args: a, pipeline: enc.pipeline });
  return { encoder: enc, draws };
}

function writeGridHeader(v, magic, units, nx, ny, count = 0) {
  [0, magic, 8, nx, 12, ny, 24, 45000000].forEach((n, i, a) => {
    if (i % 2 === 0) v.setUint32(n, a[i + 1], true);
  });
  v.setUint16(4, 1, true);
  v.setUint16(6, units, true);
  v.setInt32(16, -180000000, true);
  v.setInt32(20, 90000000, true);
  if (count > 0) v.setUint16(28, count, true);
}

function buildSyntheticTcg1Atlas() {
  const [ids, amps] = ["M2,S2,K1,O1".split(","), [780, 310, 190, 145]];
  const hdr = 32 + ids.length * 4;
  const buf = new ArrayBuffer(hdr + 45 * 2 * ids.length * 2);
  writeGridHeader(new DataView(buf), 0x31474354, 1000, 9, 5, ids.length);
  Buffer.from("M2\0\0S2\0\0K1\0\0O1\0\0").copy(new Uint8Array(buf, 32, 16));
  const vals = new Int16Array(buf, hdr, 90 * ids.length);
  for (let c = 0; c < ids.length; c++) {
    for (let i = 0; i < 45; i++) {
      const [x, y] = [i % 9, (i / 9) | 0];
      const ph = 0.35 * c + 0.22 * (x === 8 ? 0 : x) - 0.18 * y;
      vals[c * 90 + i * 2] = Math.round(amps[c] * Math.cos(ph));
      vals[c * 90 + i * 2 + 1] = Math.round(amps[c] * Math.sin(ph));
    }
  }
  return new TideConstituentGrid(buf);
}

function buildSyntheticEgm1Grid() {
  const buf = new ArrayBuffer(32 + 90);
  writeGridHeader(new DataView(buf), 0x314d4745, 100, 9, 5);
  const vals = new Int16Array(buf, 32, 45);
  for (let i = 0; i < 45; i++) {
    const [x, y] = [i % 9, (i / 9) | 0];
    vals[i] = -2640 + (x === 8 ? 0 : x) * 160 - y * 180;
  }
  return new GeoidUndulationGrid(buf);
}

const V2 = (x, y) => swz(M.vec2(x, y));
const V3 = (x, y, z) => swz(M.vec(x, y, z));
const V4 = (x, y, z, w) => swz(M.vec4(x, y, z, w));
const mkV = (n, a) => (n === 2 ? V2(...a) : n === 3 ? V3(...a) : V4(...a));

function swz(v) {
  if (!M.isVec(v) || "rgb" in v) return v;
  const n = M.laneCount(v);
  const g = (fn) => ({ get: fn, configurable: true });
  const p = { r: g(() => v.x), g: g(() => v.y), b: g(() => v.z) };
  p.rgb = g(() => V3(v.x, v.y, v.z));
  if (!("xy" in v)) p.xy = g(() => V2(v.x, v.y));
  if (n >= 3 && !("xyz" in v)) p.xyz = g(() => V3(v.x, v.y, v.z));
  if (n === 4) Object.assign(p, { a: g(() => v.w), zw: g(() => V2(v.z, v.w)) });
  return Object.defineProperties(v, p);
}

function lift(fn) {
  return (...a) => {
    const va = a.find(M.isVec);
    if (!va) return fn(...a);
    const n = M.laneCount(va);
    const cs = a.map((x) => (M.isVec(x) ? M.laneValues(x) : Array(n).fill(x)));
    return mkV(
      n,
      cs[0].map((_, i) => fn(...cs.map((c) => c[i]))),
    );
  };
}

function parseWgslProps(spec) {
  const out = {};
  for (const entry of spec.split(";")) {
    const [k, raw] = entry.split(":");
    const nums = raw.split(",").map(Number);
    out[k] = nums.length === 1 ? nums[0] : mkV(nums.length, nums);
  }
  return out;
}

function findCloseBrace(tokens, i, depth = 0) {
  for (; i < tokens.length; i++) {
    if (tokens[i].text === "{") depth += 1;
    else if (tokens[i].text === "}" && --depth === 0) return i;
  }
  throw new Error("unclosed brace");
}

function resolveEnvOwner(env, name) {
  let cur = env;
  while (cur && !Object.hasOwn(cur, name)) cur = Object.getPrototypeOf(cur);
  return cur ?? env;
}

const vecAdd = lift((a, b) => a + b);
function runWgslRange(tokens, pos, end, env) {
  const evAt = (i) => {
    const p = M.parseExpression(tokens, i);
    return [swz(M.evaluate(p.node, env)), p.next + 1];
  };
  while (pos < end) {
    const tok = tokens[pos];
    if (tok.text === "let" || tok.text === "var") {
      const name = tokens[pos + 1].text;
      let cur = pos + 2;
      if (tokens[cur]?.text === ":") {
        while (tokens[cur].text !== "=" && tokens[cur].text !== ";") cur += 1;
      }
      [env[name], pos] =
        tokens[cur].text === ";" ? [{}, cur + 1] : evAt(cur + 1);
    } else if (tok.text === "return") {
      return { returned: true, value: evAt(pos + 1)[0] };
    } else if (tok.text === "if") {
      const cond = M.parseExpression(tokens, pos + 2);
      const cThen = findCloseBrace(tokens, cond.next + 1);
      let [nx, elseR] = [cThen + 1, null];
      if (tokens[nx]?.text === "else") {
        const cElse = findCloseBrace(tokens, nx + 1);
        [elseR, nx] = [[nx + 2, cElse], cElse + 1];
      }
      const br = M.evaluate(cond.node, env) ? [cond.next + 2, cThen] : elseR;
      if (br) {
        const r = runWgslRange(tokens, br[0], br[1], Object.create(env));
        if (r.returned || r.broke) return r;
      }
      pos = nx;
    } else if (tok.text === "loop") {
      const cLoop = findCloseBrace(tokens, pos + 1);
      for (let it = 0; it < 32; it++) {
        const r = runWgslRange(tokens, pos + 2, cLoop, Object.create(env));
        if (r.returned) return r;
        if (r.broke) break;
      }
      pos = cLoop + 1;
    } else if (tok.text === "break") {
      return { returned: false, broke: true, value: undefined };
    } else if (tok.text === "_" && tokens[pos + 1]?.text === "=") {
      pos = evAt(pos + 2)[1];
    } else if (tok.kind === "id") {
      const [t, op] = [tok.text, tokens[pos + 1]?.text];
      if (op === ".") [env[t][tokens[pos + 2].text], pos] = evAt(pos + 4);
      else if (op === "=") [resolveEnvOwner(env, t)[t], pos] = evAt(pos + 2);
      else if (op === "+" && tokens[pos + 2]?.text === "=") {
        const [rhs, nx] = evAt(pos + 3);
        [resolveEnvOwner(env, t)[t], pos] = [vecAdd(env[t], rhs), nx];
      } else throw new Error(`unsupported token ${t}`);
    } else throw new Error(`unsupported token ${tok.text}`);
  }
  return { returned: false, value: undefined };
}

function compileWgslBlockFn(cleanSrc, name, globals) {
  const { params, body } = M.extractFunction(cleanSrc, name);
  const tokens = M.tokenize(body);
  return (...args) => {
    const env = Object.create(globals);
    params.forEach((p, idx) => (env[p] = swz(args[idx])));
    return runWgslRange(tokens, 0, tokens.length, env).value;
  };
}

function buildUnprunedReferenceOceanWgsl(src) {
  const g1 =
    "if (cameraSubmerged) { shaded = shadeSubmergedOceanCeiling(input); }";
  const swaps = [
    [
      "halfExt <= 0.0 || abs(localEastM) >= halfExt || abs(localNorthM) >= halfExt",
      "halfExt <= 0.0",
    ],
    ["if (win <= 1.0e-4)", "if (false)"],
    // The near-field-only fetches (wake scroll field, wake, SWE) are
    // unconditional in the reference.
    [
      "if (nearDetailActive) { wakeScroll = sampleWakeScrollField(relShoreOrigin, surfEast, surfNorth, detailFade); }",
      "wakeScroll = sampleWakeScrollField(relShoreOrigin, surfEast, surfNorth, detailFade);",
    ],
    [
      "if (nearDetailActive) { wakeRawFrag = evaluateVesselWakes(input.posRelEye, detailFade); sweFrag = sampleCoastalSweSurface(shoreEastM, shoreNorthM); }",
      "wakeRawFrag = evaluateVesselWakes(input.posRelEye, detailFade); sweFrag = sampleCoastalSweSurface(shoreEastM, shoreNorthM);",
    ],
    // Two gates open the foam fetches; the reference opens both: the
    // persistent-foam fetch, behind the dry early-out, and the de-tile
    // rotated-foam fetch.
    [
      "if (!dryEarlyOut && ocean.foamStrength > 0.0 && altitudeHandover > 1.0e-3)",
      "if (true)",
    ],
    ["if (ocean.foamStrength > 0.0 && altitudeHandover > 1.0e-3)", "if (true)"],
    [
      "if (nightGate > 1.0e-4 && oceanAtmo.celestialStarAndRain.x > 1.0e-4 && lunarVeil > 1.0e-4 && cloudTransmittance > 1.0e-4 && nightGate * oceanAtmo.celestialStarAndRain.x * lunarVeil * cloudTransmittance > 2.0e-6)",
      "if (true)",
    ],
    [
      "if (altitudeHandover > 1.0e-3 || coastShoreFoam > 1.0e-4 || bathySurf.z > 1.0e-4 || bathySurf.w > 1.0e-4 || nearDetailActive)",
      "if (true)",
    ],
    [
      "if (foamCandidate > 0.01 && ocean.foamStrength > 0.0 && detailFade > 1.0e-5 && altitudeHandover > 1.0e-3)",
      "if (true)",
    ],
    // The god-ray sample is unconditional above the water in the reference.
    [
      g1,
      `if (!cameraSubmerged) { let _uGod = sampleUnderwaterGodRays(input.position); } ${g1}`,
    ],
  ];
  return swaps.reduce(
    (acc, [a, b, count], i) => replaceOnce(acc, a, b, `u${i}`, count),
    src,
  );
}

function buildOceanShaderEvaluator(oceanWgsl) {
  const raw = M.stripComments(preprocess(oceanWgsl, 0, 0, 0));
  const clean = raw.replace(/\b(\d+)u\b/g, "$1");
  const consts = M.readConstants(clean);
  for (const [k, v] of Object.entries(consts)) consts[k] = swz(v);
  const counts = {};
  const resetCounts = () =>
    kv("godRays=0;sweTaps=0;foamTaps=0;foamLace=0;starGlint=0", counts);
  resetCounts();
  const disp = parseWgslProps(
    "a:0.14,0.62,-0.09,0.16;b:-0.04,0.18,0.03,0.24;c:0.01,0.06,-0.02,0.32",
  );
  const dispLayers = [disp.a, disp.b, disp.c];
  const vc =
    (n) =>
    (...a) => {
      const flat =
        a.length === 1 && !M.isVec(a[0])
          ? Array(n).fill(a[0])
          : a.flatMap((x) => (M.isVec(x) ? M.laneValues(x) : [x]));
      return mkV(n, flat);
    };
  const tap = (k, val) => (counts[k]++ >= 0 ? val : val);
  const fns = {
    u32: (x) => x >>> 0,
    OceanHalf: Math.fround,
    OceanHalf3: (...a) =>
      V3(...(M.isVec(a[0]) ? M.laneValues(a[0]) : a).map(Math.fround)),
    fract: lift((x) => x - Math.floor(x)),
    mix: lift((a, b, t) => a + (b - a) * t),
    reflect: (i, n) => {
      const k = 2 * M.BUILTINS.dot(n, i);
      return V3(i.x - n.x * k, i.y - n.y * k, i.z - n.z * k);
    },
    refract: (i, n, eta) => {
      const ndi = M.BUILTINS.dot(n, i);
      const k = 1 - eta * eta * (1 - ndi * ndi);
      if (k < 0) return V3(0, 0, 0);
      const s = eta * ndi + Math.sqrt(k);
      return V3(eta * i.x - s * n.x, eta * i.y - s * n.y, eta * i.z - s * n.z);
    },
    cross: (a, b) =>
      V3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x),
    dpdx: (v) => (M.laneCount(v) === 2 ? V2(0.002, 0) : V3(0.001, 0.0005, 0)),
    dpdy: (v) => (M.laneCount(v) === 2 ? V2(0, 0.002) : V3(0.0004, 0.0012, 0)),
    textureDimensions: () => V2(256, 256),
    textureLoad: (t) =>
      t === "GlobeDepth" ? V4(0.45, 0.1, 0, 1) : V4(0, 0, 0, 1),
    textureSampleLevel: (t, _s, uv, l) => {
      if (t === "Displacement") return dispLayers[l | 0];
      if (t === "FoamMap")
        return tap("foamTaps", V4([0.24, 0.42, 0.61][l | 0], 0, 0, 1));
      if (t === "CoastalSweSurface")
        return tap("sweTaps", V4(0.32 * Math.cos(uv.x * 3), 0.28, 0, 1));
      if (t === "UnderwaterGodRays")
        return tap("godRays", V4(0.085, 0.19, 0.24, 14));
      if (t === "WakeScrollField") return V4(0, 0, 0, 0);
      return t === "RefractionScene"
        ? V4(0.09, 0.22, 0.27, 1)
        : V4(0.15, 0, 0, 1);
    },
    textureSample: () => V4(0.06, -0.04, 0.018, 0.14),
    textureSampleGrad: () => V4(0.06, -0.04, 0.018, 0.14),
    evaluateVesselWakes: () => V2(0, 0),
    sampleSurfaceFlowClipmap: () => V4(0, 0, 0, 0),
    unpackSurfaceFlowTexel: () => V4(0, 0, 0, 0),
    sampleOceanToroidalClipmap: () => ({
      covered: false,
      hydro: V4(1, 0, 0, 0),
      depthMeters: 85,
      waterTypeCode: 1,
      activeRingTexelRad: 19.5 / 6378137,
      activeLayer: 0,
      activeRingUv: V2(0.5, 0.5),
      shoreDistMeters: 5000,
      fetchExposure: 1,
    }),
    evaluateOceanCoastalDepthMeters: () => 85,
    evaluateOceanShelfDistanceMeters: () => 5000,
    evaluateOceanBasinFetchScale: () => 1,
    sampleOceanShoreNormalEN: () => V2(0, 1),
    evaluateDecimaShorelineSurfFragment: () => V4(0, 0, 0, 0),
    evaluateOceanRefractionOnlyReefTint: (c) => c,
    evaluateOceanCoastalSsr: () => V4(0, 0, 0, 0),
    evaluateOceanShallowShelfRefraction: (c) => c,
    evaluateOceanDeTileSlope: (_u, _dx, _dy, sl, v) => V3(sl.x, sl.y, v),
    evaluateDirectionalSlopeCovariance: () => V3(0.002, 0.002, 0),
    evaluateDirectionalLeanGlintScale: () => 1,
    evaluateCrestJacobianSss: () => 0,
    evaluateCrestJacobianSssWithD0: () => 0,
    pack2x16float: () => 0,
    unpack2x16float: () => V2(0, 0),
    inverseSqrt: lift((x) => 1 / Math.sqrt(Math.max(x, 1e-12))),
    exp2: lift((x) => Math.pow(2, x)),
    log2: lift(Math.log2),
  };
  [2, 3, 4].forEach((n) => (fns[`vec${n}`] = vc(n)));
  "sin,cos,exp,round,tanh".split(",").forEach((k) => (fns[k] = lift(Math[k])));
  "clamp,smoothstep,max,min,normalize,select"
    .split(",")
    .forEach((k) => (fns[k] = (...a) => swz(M.BUILTINS[k](...a))));
  const texList =
    "Displacement,SlopeMap,FoamMap,CoastalSweSurface,UnderwaterGodRays,GlobeDepth,RefractionScene,CloudShadowMap,DisplacementSampler,WakeScrollField,FoamLaceLut,SkyCloudEnvProbe,OceanClampSampler";
  const texMap = Object.fromEntries(texList.split(",").map((n) => [n, n]));
  const ocean = parseWgslProps(
    `patchL:250;patchExtent:4000;waveFadeNear:2500;waveFadeFar:18000;foamStrength:1;detailScale:1;invRadius:${1 / 6378137};east:1,0,0;north:0,1,0;up:0,0,1;shallowColor:0.04,0.24,0.3;deepColor:0.008,0.045,0.11;uvOffset:0,0;anchorHigh:0,0,0;anchorLow:0,0,0;cascadeLengths:250,42,7,0;cascadeUvOffsets:0,0,0,0;bathymetry:9.5,1.2,0,0;refractionParams:1,1,1,256;vesselWakeParams:0,0,0,0;viewRow0:1,0,0,0.5;viewRow1:0,1,0,50000;viewRow2:0,0,1,1;celestialEnable:1;celestialRoughness:0.07;celestialSinAngularRadius:0.00465;celestialSunIntensity:2.2;celestialMoonSinAngularRadius:0.00452;celestialMoonIntensity:0.25;celestialMoonPhase:0;_p0:0.8;_p1:0.6`,
  );
  ocean.sunDirection = swz(M.BUILTINS.normalize(V3(0.35, 0.25, 0.9)));
  ocean.moonDirection = swz(M.BUILTINS.normalize(V3(-0.2, 0.4, 0.88)));
  const oceanAtmo = parseWgslProps(
    "cloudShadowParams:0,0.6,0.8,0.92;octSkyRow0:0.18,0.24,0.28,0.18;octSkyRow1:0.32,0.54,0.62,0.32;octSkyRow2:0.3,0.58,0.66,0.3;octSkyRow3:0.18,0.24,0.28,0.18;octSkyZenithTint:0.22,0.52,0.96,0.65;octSkyHorizonTint:0.62,0.76,0.94,0.2;celestialStarAndRain:0.85,0.42,0,0;hdrControl:0,0,0,0",
  );
  const id4 = Array(16).fill(0);
  [0, 5, 10, 15].forEach((i) => (id4[i] = 1));
  oceanAtmo.cloudShadowMatrix = M.mat4(id4);
  const camera = parseWgslProps(
    "encodedCameraHigh:0,0,0;encodedCameraLow:0,0,0;viewportSize:1920,1080;logDepthNearFar:0.1,10000000;logDepthFactor:1;_pad1:0",
  );
  // The toroidal hydro clipmap uniform, as a page with no hydro source packs
  // it: `clipmapControl.x` below 0.25 is the shader's "no clipmap" branch.
  const oceanToroidalClipmap = {
    rings: [],
    _reserved0: V4(0, 0, 0, 0),
    clipmapControl: V4(0, 0, 0, 0),
  };
  // The surface flow buffer of a page with no flow source: `header0.x` below
  // 0.5 is the shader's "flow inactive" branch.
  const surfaceFlowBuffer = {
    header0: V4(0, 0, 0, 0),
    header1: V4(0, 0, 0, 0),
    header2: V4(0, 0, 0, 0),
    header3: V4(0, 0, 0, 0),
  };
  const state = {
    ...consts,
    ...texMap,
    OVR_REVERSE_Z: false,
    camera,
    ocean,
    oceanAtmo,
    oceanToroidalClipmap,
    surfaceFlowBuffer,
  };
  state.__functions = fns;
  const skip = new Set(
    "vertexMain,fragmentMain,fragmentMainMrt,fragmentMainEarlyZ,fragmentMainMrtEarlyZ,fragmentMainSubmerged,fragmentMainMrtSubmerged,fragmentMainSubmergedEarlyZ,fragmentMainMrtSubmergedEarlyZ,evaluateVesselWakes,shadeOceanFragment,sampleSurfaceFlowClipmap,unpackSurfaceFlowTexel,sampleOceanToroidalClipmap,evaluateOceanCoastalDepthMeters,evaluateOceanShelfDistanceMeters,evaluateOceanBasinFetchScale,sampleOceanShoreNormalEN,evaluateDecimaShorelineSurfFragment,evaluateOceanRefractionOnlyReefTint,evaluateOceanCoastalSsr,evaluateOceanShallowShelfRefraction,evaluateOceanDeTileSlope,evaluateDirectionalSlopeCovariance,evaluateDirectionalLeanGlintScale,evaluateCrestJacobianSss,evaluateCrestJacobianSssWithD0".split(
      ",",
    ),
  );
  for (const m of clean.matchAll(/\bfn\s+([A-Za-z0-9_]+)\s*\(/g)) {
    const name = m[1];
    if (skip.has(name)) continue;
    const fn = compileWgslBlockFn(clean, name, state);
    if (name === "sampleFoamLaceLutWindRotated" || name === "evaluateFoamLace")
      fns[name] = (...a) => tap("foamLace", fn(...a));
    else if (name === "evaluateCalibratedNocturnalStarGlint")
      fns[name] = (...a) => tap("starGlint", fn(...a));
    else fns[name] = fn;
  }
  const shade = compileWgslBlockFn(clean, "shadeOceanFragment", state);
  return { shadeOceanFragment: shade, state, counts, resetCounts };
}

function checkCompositeMaskContract(godRaysWgsl) {
  const clean = M.stripComments(godRaysWgsl);
  const __functions = { fclamp: M.BUILTINS.clamp, fmax: Math.max };
  const env = { ...M.readConstants(clean), __functions };
  const fnName = "evaluateUnderwaterVolumeCompositeMask";
  const fn = M.compileFunction(clean, fnName, env);
  const ok1 = fn(-0.6, 12, 18) === 1 && fn(0, 12, 40) === 1;
  assert.ok(ok1 && fn(0.7, 12, 6) === 1);
  const mid = fn(0.7, 12, (12 / 0.7) * 0.93);
  assert.ok(fn(0.7, 12, 12 / 0.7) === 0 && mid > 0.45 && mid < 0.55);
}

async function checkCompositePassContract(api) {
  const { device } = H.createRecordingDevice({ asyncPipelines: false });
  const comp = (c, m) =>
    api.executeUnderwaterVolumeComposite(c, m, "depth24plus");
  const mkCtx = (fn, id) => {
    const fsx = H.makeOceanFrameState(device, { frameNumber: fn, seconds: fn });
    const rec = createRenderPassRecorder();
    Object.assign(fsx.context, { id, _currentRenderPassEncoder: rec.encoder });
    return [fsx, rec.draws];
  };
  const [fsAir, drawsAir] = mkCtx(1, "air");
  const primAir = H.makeOceanPrimitive({
    _cameraSubmergedDepthM: 0.0,
    underwaterGodRays: true,
  });
  api.updateWebGPUOcean(primAir, fsAir);
  assert.ok(!comp(fsAir.context, false) && drawsAir.length === 0);

  const [fsAbyss, drawsAbyss] = mkCtx(2, "abyss");
  const primAbyss = H.makeOceanPrimitive({
    _cameraSubmergedDepthM: 90.0,
    underwaterGodRays: true,
  });
  api.updateWebGPUOcean(primAbyss, fsAbyss);
  assert.ok(!comp(fsAbyss.context, false) && drawsAbyss.length === 0);

  const [fsDive, drawsDive] = mkCtx(3, "ctx-dive");
  const [s, c] = [Math.sin(-55 * DEG), Math.cos(-55 * DEG)];
  const vStr = `1,0,0,0,0,${c},${s},0,0,${-s},${c},0,0,0,0,1`;
  fsDive.context.uniformState.view = vStr.split(",").map(Number);
  const [fsSplitAir, drawsSplit] = mkCtx(3, "ctx-split-air");
  const diveSpec =
    "_cameraSubmergedDepthM=12;_causticsEnabled=true;_causticsIntensity=0.9";
  // Submerged inside the window but with the switch absent: no dispatch and
  // nothing composited.
  const [fsOff, drawsOff] = mkCtx(3, "ctx-dive-off");
  const primOff = H.makeOceanPrimitive(kv(diveSpec));
  api.updateWebGPUOcean(primOff, fsOff);
  assert.ok(!comp(fsOff.context, true) && drawsOff.length === 0);
  const primDive = H.makeOceanPrimitive(
    kv(`${diveSpec};underwaterGodRays=true`),
  );
  api.updateWebGPUOcean(primDive, fsDive);
  api.updateWebGPUOcean(primAir, fsSplitAir);
  assert.ok(fsDive.commandList.length === 1 && !comp(fsSplitAir.context, true));
  const diveOk = comp(fsDive.context, true);
  assert.ok(drawsSplit.length === 0 && diveOk && drawsDive.length === 1);
  assert.deepEqual(drawsDive[0].args, [3, 1, 0, 0]);
  const tgts = drawsDive[0].pipeline.descriptor.fragment.targets;
  const b0 = tgts[0].blend.color;
  assert.ok(b0.srcFactor === "one" && b0.dstFactor === "one-minus-src-alpha");
  assert.ok(tgts[1].writeMask === 0 && !comp(fsDive.context, true));
  for (const p of [primAir, primAbyss, primOff, primDive]) {
    api.destroyWebGPUOceanResources(p);
  }
}

function checkFiveConsumerSeaLevelSync(api) {
  const [atlas, egm] = [buildSyntheticTcg1Atlas(), buildSyntheticEgm1Grid()];
  const prevEgm = GeoidUndulationGrid.getEgm2008();
  GeoidUndulationGrid.setEgm2008ForTesting(egm);
  try {
    const time = JulianDate.fromIso8601("2026-08-19T14:20:00Z");
    const [E84, lon, lat] = [Ellipsoid.WGS84, -77.35 * DEG, 25.08 * DEG];
    const posWC = Cartesian3.fromRadians(lon, lat, 0, E84);
    const camWC = Cartesian3.fromRadians(lon, lat, 18, E84);
    const seaOpts = kv(
      "tideEnabled=true;tideExaggeration=1.35;meanSeaLevelPressure=985",
      { verticalDatum: VerticalDatum.GEOID, tideAtlas: atlas },
    );
    const refSt = atlas.createStation();
    atlas.sampleInto(-77.35, 25.08, refSt);
    const hSt = HarmonicTideModel.predict(time, refSt).heightM;
    const hPh = api.sampleTideAtlasWithCachedPhasors(atlas, time, lon, lat);
    assert.ok(Math.abs(hSt) > 0.02 && Math.abs(hSt - hPh) < 1.0e-6);

    const ctx = { isWebGPU: true, uniformState: { cameraPosition: camWC } };
    const oPrim = new api.OceanSurfacePrimitive(seaOpts);
    const mp = { ellipsoid: E84 };
    const fsNoG = { frameNumber: 1, time, globe: { show: false } };
    fsNoG.oceanSurfacePrimitive = oPrim;
    Object.assign(fsNoG, { mapProjection: mp, context: ctx });
    assert.equal(api.isSceneWaterVolumeActive(fsNoG), true);
    const ud = new Float32Array(256);
    api.packSceneWaterAndVesselWakeUniforms(ud, fsNoG);
    const oO = api.SCENE_WATER_OPTICS_OFFSET;
    const oS = api.SCENE_WATER_SURFACE_OFFSET;
    const oG = api.GLOBE_WATER_STYLE2_OFFSET;
    const nLen = Math.hypot(ud[oS], ud[oS + 1], ud[oS + 2]);
    assert.ok(ud[oO] === 1 && nLen > 0.99 && ud[oG + 2] > 1e-8);
    assert.ok(ud[oS + 3] > 0.05 && ud[oG] > 0.1 && ud[oG + 1] > 0.35);
    const hSceneWater = ud[oO + 1] + 18.0;

    const prim = new api.OceanSurfacePrimitive(seaOpts);
    const noop = () => ({ update() {} });
    const sCtx = { isWebGPU: true, getFeatureRenderer: noop };
    const cam = { positionWC: camWC };
    prim.update({ frameNumber: 1, time, mode: 3, camera: cam, context: sCtx });
    const hOceanPrim = prim._anchorHeightM;
    assert.ok(hOceanPrim < -20.0);

    const qt = new api.EllipsoidalOceanQuadtree({ enableWasm: false });
    const surge = (1013.25 - 985) * 0.01;
    const qtO = { ...seaOpts, cameraPositionWC: camWC, ellipsoid: E84 };
    Object.assign(qtO, { time, surgeHeightMeters: surge, maxLevel: 8 });
    const inLon = (l) => l.level === 8 && lon >= l.west && lon <= l.east;
    const inLat = (l) => lat >= l.south && lat <= l.north;
    const leaf = qt.selectNodes(qtO).find((l) => inLon(l) && inLat(l));
    assert.ok(leaf);
    const seaB = { ...seaOpts, ellipsoid: E84, time };
    seaB.resolvedDatum = VerticalDatum.GEOID;
    const evS = (lonRad, latRad, p) =>
      api.evaluateUnifiedSeaLevelMeters({ ...seaB, lonRad, latRad, posWC: p });
    const swP = Cartesian3.fromRadians(leaf.west, leaf.south, 0, E84);
    const swSeaRef = evS(leaf.west, leaf.south, swP);
    assert.ok(Math.abs(leaf.cornerTides.sw - swSeaRef) < 1.0e-3);
    const hQuadtree = evS(lon, lat, posWC) + (leaf.cornerTides.sw - swSeaRef);

    const dGlb = { ellipsoid: E84, terrainProvider: {} };
    const dOwn = { _globe: dGlb, _ocean: seaOpts };
    const dScn = { frameState: { time }, globe: dGlb, verticalExaggeration: 1 };
    const cg = new Cartographic(lon, lat, 18);
    const hDiveGate = api.evaluateLocalSeaLevelAtCamera(dOwn, dScn, cg);

    const nFl = B.TILE_UNIFORM_FLOATS;
    const th = kv(
      "_diagLastLayerCountLogMs=0;_diagLastFogLogMs=0;_diagFogMissingLogged=false",
    );
    th._tileUniformData = new Float32Array(nFl);
    th._tileUniformU32View = new Uint32Array(nFl);
    th._imageryTextures = th._imageryMercatorTextures = new Map();
    const { device } = H.createRecordingDevice({ asyncPipelines: false });
    const tp = kv(
      "hasWaterMask=true;showWaterEffect=true;showWaterMask=true;enableEnhancedOcean=true;oceanTideEnabled=true;oceanTideExaggeration=1.35;oceanMeanSeaLevelPressure=985",
      { oceanTideAtlas: atlas },
    );
    const fsT = { time, mode: 3, fog: { enabled: false }, camera: cam };
    fsT.mapProjection = mp;
    fsT.context = { webgpuUniformRing: null };
    const rc = new Rectangle(lon - 1e-6, lat - 1e-6, lon + 1e-6, lat + 1e-6);
    const tRec = { level: 12, x: 0, y: 0, rectangle: rc };
    const wm = { waterMaskTexture: {} };
    api.createTileUniformBuffer(th, device, wm, tp, fsT, tRec, [], false);
    const hTileUb =
      egm.sample(lon, lat) + th._tileUniformData[B.OCEAN_TIDE_HEIGHT_OFFSET];

    const values = [hOceanPrim, hQuadtree, hDiveGate, hTileUb, hSceneWater];
    values.forEach((v) => assert.ok(Number.isFinite(v)));
    assert.ok(Math.max(...values) - Math.min(...values) < 1.0e-3);
  } finally {
    GeoidUndulationGrid.setEgm2008ForTesting(prevEgm);
  }
}

function checkSweShorelineSwashContract(api) {
  const rawGlobe = preprocess(WGSL_GLOBE, 0, ShaderDefineHi.ENHANCED_OCEAN, 0);
  const clean = M.stripComments(rawGlobe).replace(/,\s*\)/g, ")");
  const { sin, min, max } = Math;
  const fns = { sin, min, max, clamp: M.BUILTINS.clamp, vec2: V2 };
  const fnName = "evaluateCoastalSweShorelineSwash";
  const swashFn = compileWgslBlockFn(clean, fnName, { __functions: fns });
  const rc = new Rectangle(-77.4 * DEG, 25 * DEG, -77.3 * DEG, 25.1 * DEG);
  const tile = { level: 12, x: 100, y: 200, rectangle: rc };
  const us = { cameraPosition: Cartesian3.fromDegrees(-77.35, 25.05, 15.0) };
  const packSwe = (on) => {
    const out = new Float32Array(280);
    const prim = kv(
      `_coastalSweEnabled=${on};_coastalSweSwashRunupM=0.85;_coastalSweRollerFoam=0.62`,
    );
    const fsS = { frameNumber: 1, _oceanSceneWaterPrimitive: prim };
    const lanes = api.resolveWaterCameraLanes(
      {},
      { enableEnhancedOcean: true },
      us,
      fsS,
    );
    api.writeWaterCameraTail(
      out,
      B.WATER_CAMERA_CONTROL_OFFSET,
      lanes,
      tile,
      true,
    );
    return out;
  };
  const [fOff, fOn] = [packSwe(false), packSwe(true)];
  assert.ok(fOff[242] === 0 && fOff[243] === 0);
  const swOk = Math.abs(fOn[242] - 0.85) < 1e-6;
  assert.ok(swOk && Math.abs(fOn[243] - 0.62) < 1e-6);
  const sOff = swashFn(0.04, 0.7, 0.9, fOff[242], fOff[243], 0.8);
  const sOn = swashFn(0.04, 0.7, 0.9, fOn[242], fOn[243], 0.8);
  assert.ok(sOff.x === 0.04 && sOff.y === 0);
  assert.ok(sOn.x > sOff.x + 0.02 && sOn.y > 0.2);
}

const REGIMES = [
  "coastalSweHarborInside|0.4,0.2,0.89|256|1.1|0|960,540,0.5,85|0.35,0.62|60,45,-14|0.95|4,0,0,0",
  "openOceanSwellOutsideSwe|0.45,0.15,0.88|256|1|0|800,500,0.5,610|1.4,-0.8|520,310,-18|0.92|0,0,0,0",
  "submergedReefMinus12m|0.2,0.15,0.96|256|0.8|0|960,420,0.4,16|0.22,0.41|6,4,12|1|0,1,0,0",
  "nocturnalCoastalStarGlint|0.4,0.2,-0.45|0|0.9|1.8|920,560,0.5,140|0.75,0.3|110,80,-22|0.96|0,0,1,0",
  "orbitalHandover450km|0.3,0.2,0.93|-1|1|0|960,540,0.99,450000|12.3,-8.4|120000,80000,-426000|0|0,0,0,1",
];

function checkPrunedOceanShaderAndRadiance(oceanWgsl) {
  const pruned = buildOceanShaderEvaluator(oceanWgsl);
  const uWgsl = buildUnprunedReferenceOceanWgsl(oceanWgsl);
  const unpruned = buildOceanShaderEvaluator(uWgsl);
  const nums = (s) => s.split(",").map(Number);
  for (const row of REGIMES) {
    const [name, sunS, refrS, foamS, padS, posS, uvS, relS, fadeS, expS] =
      row.split("|");
    const [refrW, foam, pad1, fade] = [refrS, foamS, padS, fadeS].map(Number);
    const [px, py, pz, zDiv] = nums(posS);
    const [eSwe, eGod, eStar, orbital] = nums(expS);
    for (const ev of [pruned, unpruned]) {
      ev.resetCounts();
      const o = ev.state.ocean;
      o.sunDirection = swz(M.BUILTINS.normalize(V3(...nums(sunS))));
      const rf = refrW > 0 ? 1 : 0;
      const isSub = name === "submergedReefMinus12m";
      o.refractionParams =
        refrW < 0 ? V4(0, 0, 0, 256) : V4(rf, rf, isSub ? 1 : 0, refrW);
      Object.assign(o, { foamStrength: foam, celestialMoonPhase: 0 });
      ev.state.camera._pad1 = pad1;
    }
    const [uv, posRelEye] = [V2(...nums(uvS)), V3(...nums(relS))];
    // `v_disp` is the vertex stage's summed displacement: the three
    // cascade layers the harness's Displacement sampler returns, added.
    const v_disp = V4(
      0.14 - 0.04 + 0.01,
      0.62 + 0.18 + 0.06,
      -0.09 + 0.03 - 0.02,
      0.16,
    );
    const input = {
      position: V4(px, py, pz, 1 / zDiv),
      uv,
      posRelEye,
      fade,
      v_disp,
    };
    const outP = pruned.shadeOceanFragment(input);
    const outR = unpruned.shadeOceanFragment(input);
    const [cP, cR] = [pruned.counts, unpruned.counts];
    assert.ok(
      cP.sweTaps === eSwe && cP.godRays === eGod && cP.starGlint === eStar,
      name,
    );
    if (unpruned.state.ocean.refractionParams.z > 0.05)
      assert.equal(cR.godRays, 1);
    if (name === "openOceanSwellOutsideSwe")
      assert.ok(cR.sweTaps === 4 && cR.starGlint === 1);
    // The foam-lace LUT is a near-field lookup (it is skipped beyond the
    // near-detail range with or without the prunes), so at orbit the reference
    // has foam fetches but no lace sample, and every near regime above the
    // water samples it once. A submerged camera shades the surface from below
    // (`shadeSubmergedOceanCeiling`), which samples no foam lace.
    if (orbital)
      assert.ok(
        !cP.foamTaps && !cP.foamLace && cR.foamTaps >= 1 && cR.foamLace === 0,
        `${name}: pruned shader fetches no foam; reference fetches foam, no lace`,
      );
    else if (unpruned.state.ocean.refractionParams.z > 0.05)
      assert.ok(
        cP.foamLace === 0 && cR.foamLace === 0,
        `${name}: the submerged ceiling samples no foam lace`,
      );
    else
      assert.ok(
        cP.foamLace === 1 && cR.foamLace === 1,
        `${name}: the foam-lace LUT is sampled once in the near field`,
      );
    const [pL, rL] = [M.laneValues(outP.color), M.laneValues(outR.color)];
    const maxDiff = Math.max(...pL.map((v, i) => Math.abs(v - rL[i])));
    assert.ok(maxDiff <= 1.0e-5, name);
  }
}

async function checkDirtyGatedStorageUploads(api) {
  const { device } = H.createRecordingDevice({ asyncPipelines: false });
  let [vesselWrites, hullWrites] = [0, 0];
  const origWrite = device.queue.writeBuffer.bind(device.queue);
  device.queue.writeBuffer = (buf, off, data, dOff, sz) => {
    if (buf.label === "Ocean vessel wakes") vesselWrites += 1;
    else if (buf.label === "Ocean hull OBB exclusions") hullWrites += 1;
    return origWrite(buf, off, data, dOff, sz);
  };
  const wD = new Float32Array(192);
  const hD = new Float32Array(128);
  const nD = new Float32Array(20);
  wD.set([40, 0, 0, 9.5, 1, 0, 0, 110, 1, 16]);
  hD.set([65, 11, 8, 4], 12);
  nD.set([6378137, 0, 0, 0, 0.02, 0.02, 800, 1200]);
  const pEx = { _cdlodNodeData: nD, _vesselWakeData: wD };
  pEx._hullExclusionData = hD;
  const prim = H.makeOceanPrimitive(
    kv(
      "_wholeEarthCdlod=true;_cdlodLeafCount=1;_vesselWakeCount=1;_vesselWakeIntensity=1;_hullExclusionCount=1",
      pEx,
    ),
  );
  const step = (n) => {
    const f = H.makeOceanFrameState(device, { frameNumber: n, seconds: n });
    api.updateWebGPUOcean(prim, f);
  };
  step(1);
  assert.ok(vesselWrites === 1 && hullWrites === 1);
  for (let i = 0; i < 10; i++) step(2 + i);
  assert.ok(vesselWrites === 1 && hullWrites === 1);
  [wD[0], hD[12]] = [54.25, 72.5];
  step(15);
  assert.ok(vesselWrites === 2 && hullWrites === 2);
  api.destroyWebGPUOceanResources(prim);
}

const assertValidWgsl = (src) =>
  assert.ok(JSON.parse(Naga.validate_wgsl(src)).entryPoints.length >= 1);
const mutBundle = (sfx, from, to, id) =>
  loadIntegrationBundle({
    transform: (p, t) => (p.endsWith(sfx) ? replaceOnce(t, from, to, id) : t),
  });

test("Suite 1: Naga validation, zero registry growth, ceiling double-count mask, and multi-context submerged composite pass", async () => {
  const ids = Object.values(ShaderSourceId).filter(
    (id) => typeof id === "number" && id >= 64 && id <= 95,
  );
  assert.equal(Math.max(...ids), 75);
  assertValidWgsl(WGSL_GOD_RAYS);
  const ep = compileComputeModule(WGSL_GOD_RAYS).entryPoints;
  assert.ok(ep.has("marchUnderwaterGodRaysMain"));
  assertValidWgsl(B.UNDERWATER_VOLUME_COMPOSITE_WGSL);
  checkCompositeMaskContract(WGSL_GOD_RAYS);
  await checkCompositePassContract(B);
});

test("Suite 2: 5-consumer < 1 mm TCG1 harmonic + storm-surge sea-level sync, globe.show=false 3D Tiles Frame-1 activation, and SWE shoreline swash", () => {
  checkFiveConsumerSeaLevelSync(B);
  checkSweShorelineSwashContract(B);
  const { M2, K1 } = TidalConstituents;
  const st = HarmonicTideModel.createStation([M2, K1]);
  st.valid = true;
  st.amplitudeM.set([0.82, 0.31]);
  st.phaseLagRadians.set([0.4, 1.1]);
  const jd = JulianDate.fromIso8601("2026-09-01T06:00:00Z");
  const expectedH = HarmonicTideModel.predict(jd, st).heightM;
  const evH = (t) => HarmonicTideModel.predict(t, st).heightM;
  const hMod = { evaluateHeight: evH };
  const posWC = Cartesian3.fromDegrees(-122.4, 37.8, 0.0);
  const spec = `lonRad=${-122.4 * DEG};latRad=${37.8 * DEG};tideEnabled=true;tideExaggeration=1`;
  const opts = kv(spec, { time: jd, posWC, harmonicTideModel: hMod });
  const hModel = B.evaluateUnifiedTideMeters(opts);
  assert.ok(Math.abs(expectedH) > 0.05 && Math.abs(hModel - expectedH) < 1e-9);
});

test("Suite 3: OceanSurface.wgsl < 950 lines, Naga f32/f16 + derivative uniformity, 5-regime <= 1.0e-5 invariance, sleep & non-instantiating _water, and dirty-gated writes", async () => {
  assert.ok(countLfText(WGSL_OCEAN) < 950);
  const [ldBit, extBit] = [
    ShaderDefine.LOG_DEPTH,
    ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
  ];
  for (const useF16 of [false, true]) {
    const resolved = B.resolveOceanSurfaceShaderSource(WGSL_OCEAN, useF16);
    for (const lo of [0, ldBit]) {
      for (const ext of [0, extBit]) {
        const src = preprocess(resolved, lo, 0, ext);
        assertValidWgsl(src);
        assert.deepEqual(analyzeDerivativeUniformity(src), []);
      }
    }
  }
  checkPrunedOceanShaderAndRadiance(WGSL_OCEAN);

  let [waterGetterCalls, couplerCalls] = [0, 0];
  const mockGlobe = Object.defineProperty({ _water: undefined }, "water", {
    get: () => ({ n: ++waterGetterCalls }),
  });
  const sleepPrim = new B.OceanSurfacePrimitive({ globe: mockGlobe });
  sleepPrim._synopticCoupler = { update: () => couplerCalls++ };
  const time = JulianDate.fromIso8601("2026-07-10T12:00:00Z");
  const noop = () => ({ update() {} });
  const context = { isWebGPU: true, getFeatureRenderer: noop };
  const runSleep = (frameNumber, a) => {
    const camera = { positionWC: Cartesian3.fromDegrees(0, 0, a) };
    sleepPrim.update({ frameNumber, time, mode: 3, camera, context });
  };
  runSleep(1, 25000);
  runSleep(2, -95);
  assert.equal(couplerCalls, 0);
  runSleep(3, 15);
  assert.ok(waterGetterCalls === 0 && mockGlobe._water === undefined);
  await checkDirtyGatedStorageUploads(B);
});

test("Suite 4: Dual-GPUDevice WeakMap isolation + 0-leak destroy(), CesiumDebug.waterStatus() (< 1,000 lines), and flagship Sandcastle presets", () => {
  const mkDev = () => H.createRecordingDevice({ asyncPipelines: false });
  const [recA, recB] = [mkDev(), mkDev()];
  const mkFs = (dev, fn) => {
    const fsx = H.makeOceanFrameState(dev, { frameNumber: fn, seconds: fn });
    fsx.context._currentRenderPassEncoder = createRenderPassRecorder().encoder;
    return fsx;
  };
  const [fsA, fsB] = [mkFs(recA.device, 1), mkFs(recB.device, 1)];
  const pSpec = (d) =>
    kv(
      `_cameraSubmergedDepthM=${d};_coastalSweEnabled=true;_coastalSweCellSizeMeters=2;underwaterGodRays=true`,
    );
  const [primA, primB] = [12, 0].map((d) => H.makeOceanPrimitive(pSpec(d)));
  B.updateWebGPUOcean(primA, fsA);
  B.updateWebGPUOcean(primB, fsB);
  assert.notEqual(primA._webgpuCache, primB._webgpuCache);
  const comp = (ctx) =>
    B.executeUnderwaterVolumeComposite(ctx, false, "depth24plus");
  assert.ok(comp(fsA.context) && !comp(fsB.context));
  primB._cameraSubmergedDepthM = 8.0;
  const fsB2 = mkFs(recB.device, 2);
  B.updateWebGPUOcean(primB, fsB2);
  assert.equal(comp(fsB2.context), true);
  const liveCnt = (r) =>
    r.log.liveBuffers().length + r.log.liveTextures().length;
  assert.ok(liveCnt(recA) > 0 && liveCnt(recB) > 0);
  B.destroyWebGPUOceanResources(primA);
  assert.ok(liveCnt(recA) === 0 && liveCnt(recB) > 0);
  B.destroyWebGPUOceanResources(primB);
  assert.equal(liveCnt(recB), 0);

  for (const f of ["CesiumDebug.js", "CesiumDebugSubsystems.js"]) {
    assert.ok(countLfLines(`packages/engine/Source/Scene/${f}`) < 1000);
  }
  let lazyTouched = false;
  const idleGlobe = Object.defineProperty({ _water: undefined }, "water", {
    get: () => ({ ok: (lazyTouched = true) }),
  });
  const [prevWin, origTable] = [globalThis.window, console.table];
  console.table = () => {};
  try {
    globalThis.window = {};
    const ctx = { isWebGPU: true };
    const runDbg = (globe, p) => {
      const _frameState = { _oceanSceneWaterPrimitive: p };
      B.installCesiumDebug({ scene: { context: ctx, globe, _frameState } });
      return globalThis.window.CesiumDebug.waterStatus();
    };
    const stIdle = runDbg(idleGlobe, undefined);
    const nKeys = Object.keys(stIdle).length;
    assert.ok(!lazyTouched && !stIdle.globeWaterConfigured && nKeys === 19);
    const _webgpuCache = kv("underwaterGodRaysActive=true", {
      displacementTexture: {},
    });
    const livePrim = kv(
      "show=true;_enabled=true;_wholeEarthCdlod=true;_cdlodLeafCount=3;_multiRateCascades=true;_cameraSubmergedDepthM=11.5;_coastalSweEnabled=true;_coastalSweSwashRunupM=0.74;_coastalSweRollerFoam=0.51;_resolvedVerticalDatum=geoid;_anchorHeightM=-24.2;_lastTideHeightM=0.68;_lastSurgeHeightM=0.28;_vesselWakeCount=2;_hullExclusionCount=1",
      { _webgpuCache },
    );
    const clip = kv("anyRingReady=true;ringCount=4;ringSize=256;gpuBaked=true");
    const globe = {
      _water: { _ocean: kv("enabled=true;verticalDatum=geoid") },
      _toroidalClipmap: clip,
    };
    const sL = runDbg(globe, livePrim);
    assert.ok(sL.backend === "webgpu" && sL.fftComputeActive);
    assert.ok(sL.wholeEarthCdlod && sL.multiRateCascades);
    assert.ok(sL.underwaterGodRaysActive && sL.cdlodLeafCount === 3);
    assert.ok(sL.coastalSweSwashRunupM === 0.74 && sL.toroidalClipmap.gpuBaked);
  } finally {
    [console.table, globalThis.window] = [origTable, prevWin];
  }

  const scDir = `${ROOT}/packages/sandcastle/gallery/webgpu-global-water-weather`;
  const [mainJs, indexHtml] = ["main.js", "index.html"].map((f) =>
    fs.readFileSync(`${scDir}/${f}`, "utf8"),
  );
  const nImp = (mainJs.match(/^\s*import\s+/gm) ?? []).length;
  const hasCes = mainJs.includes('import * as Cesium from "cesium";');
  assert.ok(nImp === 1 && hasCes && !mainJs.includes("._primitive"));
  const scIds =
    "coastalSweHarbor,chromaticReefCaustics,nocturnalCityHarbor".split(",");
  for (const id of scIds) {
    const inHtml = indexHtml.includes(`selectFeatureScenario('${id}')`);
    assert.ok(mainJs.includes(`"${id}"`) && inHtml, id);
  }
});

test("Suite 5 (Mutants M1..M6): Every integration and perf contract fails with ERR_ASSERTION when mutated", async () => {
  const m2From =
    "  if (!(\n    Number.isFinite(depthM) &&\n    depthM > UNDERWATER_SUBMERGED_MIN_DEPTH_M &&\n    depthM <= UNDERWATER_EXTINCTION_SLEEP_DEPTH_M\n  )) {\n    cache.underwaterGodRaysActive = false;\n    cache.underwaterGodRaysView = null;\n    return null;\n  }";
  const m2To =
    "  if (!(Number.isFinite(depthM) && depthM > UNDERWATER_SUBMERGED_MIN_DEPTH_M && depthM <= UNDERWATER_EXTINCTION_SLEEP_DEPTH_M)) {\n    cache._underwaterCompositeActive = true;\n    cache.underwaterGodRaysActive = true;\n    cache.underwaterUpsampledSampleView = {} as GPUTextureView;\n    cache.underwaterParamsBuffer = {} as GPUBuffer;\n    if (wgpuContext) activeCompositeByContext.set(wgpuContext, { active: true, device, cache });\n    return null;\n  }";
  const m5From =
    "  if (\n    cache._vesselUploadInit === true &&\n    cache._lastVesselWakeCount === count &&\n    cache._lastVesselWakeDigest === digest\n  ) {\n    return false;\n  }";
  const m6a =
    "halfExt <= 0.0 || abs(localEastM) >= halfExt || abs(localNorthM) >= halfExt";
  const m1a = "return 1.0 - t * t * (3.0 - 2.0 * t);";
  const m1Src = replaceOnce(WGSL_GOD_RAYS, m1a, "return 1.0;", "M1");
  const m6Mid = replaceOnce(WGSL_OCEAN, m6a, "halfExt <= 0.0", "M6a");
  const m6Src = replaceOnce(m6Mid, "if (win <= 1.0e-4)", "if (false)", "M6b");
  const checkMut = (id, sfx, a, b, fn) =>
    mustFailWithAssertion(async () => fn(await mutBundle(sfx, a, b, id)), id);
  const cPass = checkCompositePassContract;
  const cSea = checkFiveConsumerSeaLevelSync;
  const cSwash = checkSweShorelineSwashContract;
  const cDirty = checkDirtyGatedStorageUploads;
  const m3a = "return sampled.heightM;";
  const [m4a, m4b] = ["if (!sweActive) {", "if (true || !sweActive) {"];
  const m5b = "  if (false) { return false; }";
  await mustFailWithAssertion(() => checkCompositeMaskContract(m1Src), "M1");
  await checkMut("M2", "WebGPUUnderwaterVolumePass.ts", m2From, m2To, cPass);
  await checkMut("M3", "OceanTideAtlasHelper.js", m3a, "return 0.0;", cSea);
  await checkMut("M4", "WebGPUGlobeSurfaceWaterUB.ts", m4a, m4b, cSwash);
  await checkMut("M5", "WebGPUOceanLifecycle.ts", m5From, m5b, cDirty);
  await mustFailWithAssertion(
    () => checkPrunedOceanShaderAndRadiance(m6Src),
    "M6",
  );
});
