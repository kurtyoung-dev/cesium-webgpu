// @purpose Supplies actual shader functions and finite resource inputs to population zero-factor behavior tests.
// @status ACTIVE
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ENGINE_SOURCE_ROOT,
  readEngineShader,
} from "./lib/engine-shader-source.mjs";
import { undoPopulationZeroFactor } from "./cloud-population-zero-factor-source.mjs";
export const root = path.resolve(ENGINE_SOURCE_ROOT, "../../..");
export const dependencies = new Set();
export function read(relative) {
  dependencies.add(relative);
  return fs
    .readFileSync(path.join(root, relative), "utf8")
    .replace(/\r\n/g, "\n");
}
export const shaderDir = "packages/engine/Source/Shaders/WebGPU/Environment/";
const lib = "Tools/visual-regression/";
const variants = await import(
  pathToFileURL(path.join(root, lib + "lib/wgsl-variant.mjs"))
);
export const { preprocess, ShaderDefineHi: H, shaderDefines } = variants;
export const E = shaderDefines.ShaderDefineExt;
export const { composeRendererTemplate } = await import(
  pathToFileURL(path.join(root, lib + "lib/engine-shader-source.mjs"))
);
export function source(stage, name) {
  const override = process.env.CLOUD_POPULATION_ZERO_FACTOR_TEST_SOURCE_DIR;
  const text = override
    ? fs.readFileSync(path.join(override, name), "utf8").replace(/\r\n/g, "\n")
    : readEngineShader("Shaders/WebGPU/Environment/" + name);
  if (stage === "after") return text;
  if (stage === "before") return undoPopulationZeroFactor(text, name);
  throw Error("unknown source stage " + stage);
}
export function composed(stage) {
  return composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (relative) => {
      if (
        ["CloudPopulationWeather.wgsl", "CloudPopulationMarch.wgsl"].includes(
          path.basename(relative),
        )
      )
        return source(stage, path.basename(relative));
      return read("packages/engine/Source/" + relative);
    },
  );
}
export function body(source, name) {
  const begin = source.indexOf("fn " + name + "(");
  if (begin < 0) throw Error("missing function " + name);
  const open = source.indexOf("{", begin);
  let depth = 1,
    end = open + 1;
  for (; end < source.length && depth; end++) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
  }
  if (depth) throw Error("unclosed " + name);
  return source.slice(begin, end);
}
// The march as the renderer compiles it (the density functions read the shell
// geometry from CloudGeometryENU.wgsl), through the shared assembler.
export const densitySource = composeRendererTemplate(
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
  "PROCEDURAL_CLOUDS_SOURCE",
  (relative) => read("packages/engine/Source/" + relative),
);
export const hi =
  H.CLOUD_WEATHER_POPULATIONS |
  H.CLOUD_WEATHER_VERTICAL |
  H.CLOUD_WEATHER_TRANSITION |
  H.CLOUD_NOISE_BAKED_ONLY |
  H.CLOUD_MORPHOLOGY_BASE_ONLY;
export function variant(text, typed = true, extra = 0) {
  return preprocess(text, 0, hi | extra, typed ? E.CLOUD_WEATHER_MATERIAL : 0);
}
const helper = lib + "cloud-spatial-proxy-consumer-wgsl-eval.mjs";
let evaluator = read(helper);
function replace(from, to) {
  if (!evaluator.includes(from)) throw Error("evaluator extension drift");
  evaluator = evaluator.replace(from, to);
}
replace(
  'new URL("./lib/wgsl-mini-eval.mjs", import.meta.url)',
  "new URL(" +
    JSON.stringify(
      pathToFileURL(path.join(root, lib + "lib/wgsl-mini-eval.mjs")).href,
    ) +
    ")",
);
replace("globals.__zero?.(type)", "globals.__zero?.(type, name)");
replace(
  "        if (expression(header, env)) {\n          const outcome = execute(body, env, globals);\n          if (outcome) return outcome;\n        }",
  '        const matches = expression(header, env);\n        if (matches) {\n          const outcome = execute(body, env, globals);\n          if (outcome) return outcome;\n        }\n        if (tokens[end]?.text === "else") {\n          if (tokens[end+1]?.text !== "{") throw Error("only braced else supported");\n          const otherEnd=blockEnd(tokens,end+1);\n          if (!matches) {const outcome=execute(tokens.slice(end+2,otherEnd-1),env,globals);if(outcome)return outcome;}\n          at=otherEnd; continue;\n        }',
);
export const {
  runtime,
  vec: v,
  vec2: v2,
  vec4: v4,
} = await import(
  "data:text/javascript;base64," + Buffer.from(evaluator).toString("base64")
);
export const finite = (x) =>
  typeof x === "number"
    ? Number.isFinite(x)
    : Array.isArray(x)
      ? x.every(finite)
      : Object.values(x).every(finite);
export function macro(preErosion, densityFactor) {
  return {
    preErosion,
    densityFactor,
    coordinates: { detail: v(0.2, 0.3, 0.4) },
    morphologyCoordinate: v(0.4, 0.5, 0.6),
    detailMipLevel: 1,
    profileHeight: 0.5,
    material: { fibrePhase: v4(0.1, 0.2, 0.3, 0.4) },
  };
}
export function densityRuntime(text, typed, { curl = 0 } = {}) {
  const trace = [];
  const g = {
    __round: Math.fround,
    // A camera on the ground: the orbital erosion fade is 1 there.
    cloud: {
      curlAmplitude: curl,
      curlFrequency: 0.3,
      erosionStrength: 0.2,
      cameraGeodeticHeight: 0,
    },
    cloudDetailTex: {},
    cloudNoiseSampler: {},
    __functions: {
      textureSampleLevel: (...args) => {
        trace.push(["detail", args[2], args[3]]);
        return v4(0.6, 0.1, 0.2, 0.3);
      },
      curlNoise3: (position) => {
        trace.push(["curl", position]);
        return v(0.1, 0.2, 0.3);
      },
      remap: (value, a, b, c, d) => ((value - a) / (b - a)) * (d - c) + c,
      cloudWeatherErosionWeight: () => 0.8,
      genusErosionDepthScale: () => 0.5,
      genusErosionHeightWeight: () => 0.7,
    },
  };
  // The orbital erosion fade reads the satellite weight, compiled from the
  // same source (off the clipmap: smoothstep of the camera height).
  const f = runtime(variant(densitySource, typed), g, [
    "cloudDensityFromMacro",
    "cloudSatelliteWeight",
  ]);
  const dfm = f.cloudDensityFromMacro;
  f.cloudDensityFromMacro = (...args) => {
    trace.push(["DFM", args[0].densityFactor]);
    return dfm(...args);
  };
  return { trace, g, f };
}
export function helperRun(text, typed, sample, options) {
  const state = densityRuntime(text, typed, options);
  state.f.cloudPopulationMacro = () => sample;
  runtime(variant(text, typed), state.g, [
    "cloudPopulationDensity",
    "cloudPopulationTotalDensity",
  ]);
  return {
    value: state.f.cloudPopulationDensity(v(1, 2, 3), 1, 2),
    trace: state.trace,
  };
}
export function primaryRun(text, typed, samples, options) {
  const state = densityRuntime(text, typed, options);
  let calls = 0;
  Object.assign(state.g, {
    relative: v(1, 2, 3),
    footprint: 2,
    worldPos: v(1, 2, 3),
    sunDir: v(1, 0, 0),
    cosTheta: 0.3,
    bounds: v2(0, 2),
    centerHigh: v(0, 0, 0),
    centerLow: v(0, 0, 0),
  });
  Object.assign(state.g.cloud, {
    cloudBaseColor: v(0.5, 0.6, 0.7),
    cloudTopColor: v(0.8, 0.9, 1),
    ambientIntensity: 0.6,
    ambientFloor: 0.1,
    silverLiningIntensity: 0.2,
  });
  Object.assign(state.f, {
    cloudPopulationMacro: () => samples[calls++],
    cloudPopulationAmbientColors: () => [v(0.2, 0.3, 0.4), v(0.4, 0.5, 0.6)],
    effectiveAbsorption: () => 0.25,
    specialShadeTint: () => v(0.9, 0.8, 0.7),
    cloudShellAxes: () => v(10, 10, 9),
    ellipsoidShellHeightFractionRTE: () => 0.5,
    observe: (
      solar,
      silver,
      ambient,
      sigma,
      populationSolar,
      populationPhase,
    ) => ({ solar, silver, ambient, sigma, populationSolar, populationPhase }),
  });
  state.g.__zero = (type, name) =>
    name === "populationSolar"
      ? [v(0, 0, 0), v(0, 0, 0), v(0, 0, 0)]
      : name === "populationPhase"
        ? [0, 0, 0]
        : 0;
  const selected = variant(text, typed);
  const begin = selected.indexOf("    var ambientColors"),
    end = selected.indexOf("    if (sigma <= 0.0) { continue; }", begin);
  if (begin < 0 || end < begin)
    throw Error("primary population accumulation seam drift");
  const fragment = selected.slice(begin, end);
  const observe = typed
    ? "populationSolar, populationPhase"
    : "array(), array()";
  const wrapped =
    "fn testPrimary() -> f32 {\n" +
    fragment +
    "\n return observe(solarSource,silverSource,ambientSource,sigma," +
    observe +
    ");\n}";
  runtime(wrapped, state.g, ["testPrimary"]);
  return { value: state.f.testPrimary(), trace: state.trace, calls };
}
export function macroRun(text, typed, highPrecision, point) {
  const trace = [];
  const cloud = {
    encodedCameraHigh: v(3, -1, 4),
    encodedCameraLow: v(0.125, 0.25, -0.125),
    planetRadius: 10,
    planetPolarRadius: 9,
    puffSize: 2,
  };
  const g = {
    __round: Math.fround,
    cloud,
    __zero: () => 0,
    __functions: {
      cloudPopulationBounds: () => v2(0, 2),
      highPrecisionEnabled: () => {
        trace.push("precision");
        return highPrecision;
      },
      planetDensityEnabled: () => true,
      noiseBakedEnabled: () => true,
      cloudDefaultWeatherMaterial: () => ({ fibrePhase: v4(0, 0, 0, 0.5) }),
      cloudDensityCoordinatesAtRelative: () => {
        trace.push("coordinates");
        return { detail: v(0.1, 0.2, 0.3), population: -1 };
      },
      cloudMorphologyCoordinateAtRelative: () => v(0.4, 0.5, 0.6),
      advanceCloudDensityCoordinates: (coordinates) => ({ ...coordinates }),
      cloudMacroSampleAt: (
        world,
        coordinates,
        morphology,
        height,
        bottom,
        top,
        footprint,
      ) => ({
        preErosion: 0.7,
        densityFactor: 1.5,
        coordinates,
        morphologyCoordinate: morphology,
        detailMipLevel: 1,
        profileHeight: height,
        world,
        bottom,
        top,
        footprint,
      }),
      CloudMacroSample: (...args) => {
        const material = typed ? args.shift() : undefined;
        const [
          preErosion,
          densityFactor,
          coordinates,
          morphologyCoordinate,
          detailMipLevel,
          profileHeight,
        ] = args;
        return {
          ...(typed ? { material } : {}),
          preErosion,
          densityFactor,
          coordinates,
          morphologyCoordinate,
          detailMipLevel,
          profileHeight,
        };
      },
    },
  };
  const f = runtime(variant(densitySource, typed), g, [
    "cloudShellAxes",
    "ellipsoidShellHeightFraction",
    "ellipsoidShellHeightFractionRTE",
  ]);
  for (const n of [
    "ellipsoidShellHeightFraction",
    "ellipsoidShellHeightFractionRTE",
  ]) {
    const fn = f[n];
    f[n] = (...args) => {
      trace.push(n);
      return fn(...args);
    };
  }
  runtime(variant(text, typed), g, [
    "cloudCoordinatesForPopulation",
    "cloudPopulationMacro",
  ]);
  const relative = v(
    point.x - cloud.encodedCameraHigh.x - cloud.encodedCameraLow.x,
    point.y - cloud.encodedCameraHigh.y - cloud.encodedCameraLow.y,
    point.z - cloud.encodedCameraHigh.z - cloud.encodedCameraLow.z,
  );
  return { value: f.cloudPopulationMacro(relative, 1, 2), trace };
}
