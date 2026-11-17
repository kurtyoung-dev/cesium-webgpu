// @purpose Executes the actual detailed material/population/column/formed/mip functions over explicit GPU resource seams.
// @status ACTIVE
import { renderer, program } from "./source-support.mjs";
import {
  runtime,
  expression,
  vec,
  vec2,
  vec4,
  laneValues,
  stripComments,
} from "./runtime-support.mjs";
export { vec, vec2, vec4, laneValues };
const clone = (x) =>
  typeof x === "object" && x !== null
    ? Array.isArray(x)
      ? x.map(clone)
      : Object.fromEntries(Object.entries(x).map(([k, v]) => [k, clone(v)]))
    : x;
function fields(text) {
  const out = new Map();
  for (const m of text.matchAll(/\bstruct\s+(\w+)\s*\{([\s\S]*?)\}/g)) {
    const rows = [];
    let from = 0,
      depth = 0;
    for (let i = 0; i <= m[2].length; i++) {
      const c = m[2][i];
      if (c === "<") depth++;
      if (c === ">") depth--;
      if ((c === "," && depth === 0) || i === m[2].length) {
        const row = m[2]
          .slice(from, i)
          .trim()
          .replace(/@\w+\([^)]*\)\s*/g, "")
          .match(/^(\w+)\s*:\s*(.+)$/);
        if (row) rows.push([row[1], row[2]]);
        else if (m[2].slice(from, i).trim())
          throw Error(
            "unsupported struct field " + m[1] + ": " + m[2].slice(from, i),
          );
        from = i + 1;
      }
    }
    out.set(m[1], rows);
  }
  return out;
}
const normalNames = [
  "cloudPopulationMacro",
  "cloudMacroSampleAt",
  "cloudDensityFromMacro",
  "cloudSpatialProxyMaterialColumn",
  "cloudFormedNodeColumn",
  "cloudDensityCoordinatesAtRelative",
  "cloudMorphologyCoordinateAtRelative",
  "cloudMaterialNoiseOffset",
  "bakedBase",
  "speciesFactor",
  "mammatusFactor",
  "featureFactor",
  "cloudWeatherMaterialAt",
];
function packMaterial({
  billowy = 0,
  tower = 0,
  phase = 0.6,
  density = 1,
  extinction = 1,
  fibre = 0,
} = {}) {
  const s = 255,
    d = Math.round(density * 65535),
    e = Math.round(extinction * 65535),
    p = Math.round(phase * 65535),
    f = Math.round(fibre * 255);
  return [
    (s | (d << 8) | ((e & 255) << 24)) >>> 0,
    ((e >>> 8) | (billowy << 8) | (tower << 16) | ((p & 255) << 24)) >>> 0,
    ((p >>> 8) | (f << 8)) >>> 0,
  ];
}
export function witness(options = {}) {
  const prepared = program(options);
  let text = prepared.selected.source + "\n" + prepared.selected.mipSource;
  if (options.mutateShader) text = options.mutateShader(text);
  const structs = fields(stripComments(text)),
    trace = [],
    g = {
      __round: options.round === false ? undefined : Math.fround,
      __functions: {},
      cloud: {},
      cloudShapeTex: { kind: "shape" },
      cloudDetailTex: { kind: "detail" },
      cloudNoiseSampler: { kind: "noiseSampler" },
      weatherTex: { kind: "weather" },
      weatherSampler: { kind: "weatherSampler" },
      cloudSpatialProxyBuild: { samples: vec4(0, options.samples ?? 4, 0, 0) },
      cloudFormedNodeMipDomain: {
        domain: vec4(...new Float32Array([0.92, 0.24, 0.12, 0.1])),
      },
    };
  function zero(type) {
    if (/^vec2/.test(type)) return vec2(0, 0);
    if (/^vec3/.test(type)) return vec(0, 0, 0);
    if (/^vec4/.test(type)) return vec4(0, 0, 0, 0);
    if (type === "bool") return false;
    if (structs.has(type))
      return Object.fromEntries(
        structs.get(type).map(([n, t]) => [n, zero(t)]),
      );
    if (type.startsWith("array")) return [];
    return 0;
  }
  g.__zero = zero;
  for (const [name, rows] of structs)
    g.__functions[name] = (...args) => {
      if (args.length !== rows.length)
        throw Error("struct constructor arity " + name);
      return Object.fromEntries(rows.map(([n], i) => [n, clone(args[i])]));
    };
  Object.assign(g.__functions, {
    array: (...v) => v,
    mat3: (...v) => {
      if (v.length !== 3 || v.some((x) => laneValues(x).length !== 3))
        throw Error("mat3 columns");
      return { __mat3: v.map(laneValues) };
    },
    sin: Math.sin,
    cos: Math.cos,
    atan: Math.atan,
    atan2: Math.atan2,
    all: (v) => (typeof v === "boolean" ? v : laneValues(v).every(Boolean)),
    round: (v) =>
      typeof v === "number"
        ? Math.round(v)
        : [vec2, vec, vec4][laneValues(v).length - 2](
            ...laneValues(v).map(Math.round),
          ),
    arrayLength: (v) => {
      if (!Array.isArray(v))
        throw Error("arrayLength GPU storage seam requires array");
      return v.length;
    },
    bitcastF32: (v) => new Float32Array(new Uint32Array([v]).buffer)[0],
    textureDimensions: (texture) =>
      texture.kind === "weather"
        ? vec2(2, 2)
        : texture.kind === "detail"
          ? vec(32, 32, 32)
          : vec(128, 128, 128),
    textureNumLevels: (texture) => (texture.kind === "detail" ? 6 : 8),
    textureNumLayers: () => 11,
    textureLoad: (texture, position, layer) => {
      trace.push({
        name: "textureLoad",
        kind: texture.kind,
        position: laneValues(position),
        layer,
      });
      if (texture.kind !== "weather")
        throw Error("unsupported loaded texture seam");
      if (layer === 0) return vec4(0.7, 0.5, 0, 0.5);
      const population = Math.floor((layer - 2) / 3),
        part = (layer - 2) % 3;
      if (population < 0 || population > 2)
        throw Error("weather plane outside fixture");
      if (part === 0) return vec4([0.55, 0.7, 0.85][population], 0.5, 0, 0.5);
      if (part === 1) return vec4(0, 0, 96 / 255, 9 / 255);
      return vec4(1, 1, 0, 0);
    },
    textureSampleLevel: (texture, sampler, coordinates, mip, ...rest) => {
      trace.push({
        name: "textureSampleLevel",
        kind: texture.kind,
        sampler: sampler.kind,
        coordinates: laneValues(coordinates),
        mip,
        rest,
      });
      if (texture.kind === "shape")
        return vec4(options.clear ? 0.15 : 0.82, 0.2, 0.3, 0.4);
      if (texture.kind === "detail") return vec4(0.72, 0.48, 0.56, 0.3);
      if (texture.kind === "weather") return vec4(0.7, 0.5, 0, 0.5);
      throw Error("unsupported sampled texture seam");
    },
  });
  const constants = /\bconst\s+(\w+)\s*:\s*([^=;]+)=([^;]+);/g;
  for (const m of stripComments(text).matchAll(constants))
    g[m[1]] = expression(m[3], g);
  const cloud = zero("CloudUniforms");
  Object.assign(cloud, {
    coverage: 0.55,
    densityMultiplier: 0.8,
    profileDensityScale: 1,
    profileExtinction: 1,
    profileShape: 1,
    anvilBias: 0,
    weatherMapEnabled: 1,
    weatherStrength: 1,
    weatherChannelStrength: 1,
    planetRadius: 6378137,
    planetPolarRadius: 6356752.314245,
    cloudLayerBottom: 0,
    cloudLayerTop: 1200,
    deckBoundsLow: vec2(0, 1200),
    deckBoundsMid: vec2(0, 1200),
    deckBoundsHigh: vec2(0, 1200),
    weatherTexBounds: vec4(-Math.PI, -Math.PI / 2, 2 * Math.PI, Math.PI),
    qualityFlags: 1 | 4096 | 8192,
    puffSize: options.puff ?? 0.45,
    erosionStrength: 0.18,
    curlAmplitude: 0,
    curlFrequency: 2,
    mammatusStrength: 0,
    mammatusDepth: 0.2,
    mammatusScale: 1,
    speciesMode: options.morphology === false ? 0 : 1,
    speciesStrength: options.morphology === false ? 0 : 0.65,
    speciesScale: 0.8,
    speciesParam: 0,
    featureMode: 0,
    featureStrength: 0,
    featureScale: 1,
    featureParam: 0,
    genusFibreStrength: 0,
    genusFibreAnisotropy: 1,
    genusFibreShear: 0,
    phaseG1: 0.8,
    windDirection: vec2(0.8, 0.6),
    windSpeed: 2,
    time: options.time ?? 23,
    materialFlowEnabled: options.wind ? 1 : 0,
    materialFlowAge: options.wind ? 3 : 0,
    absorptionCoeff: 0.6,
  });
  for (const [name, value] of Object.entries(cloud)) {
    if (typeof value === "number") cloud[name] = Math.fround(value);
    else if (value && typeof value === "object" && "x" in value) {
      const lanes = laneValues(value).map(Math.fround);
      cloud[name] = [vec2, vec, vec4][lanes.length - 2](...lanes);
    }
  }
  const data = new Float32Array(196),
    high = vec(6378000, 0, 0),
    low = vec(137, 0.125, -0.125);
  cloud.encodedCameraHigh = high;
  cloud.encodedCameraLow = low;
  data.set(laneValues(high), 120);
  data.set(laneValues(low), 124);
  data[74] = cloud.qualityFlags;
  data[96] = cloud.puffSize;
  const domain = prepared.api.load(renderer + "WebGPUCloudDensityDomain.ts");
  domain.writeCloudDensityAdvectedOriginPhases(
    data,
    148,
    high.x + low.x,
    high.y + low.y,
    high.z + low.z,
    cloud.puffSize,
    cloud.windDirection.x,
    cloud.windDirection.y,
    options.wind ? 0 : cloud.windSpeed,
    cloud.time,
  );
  domain.writeCloudMorphologyOriginHighLow(
    data,
    160,
    high.x + low.x,
    high.y + low.y,
    high.z + low.z,
    cloud.windDirection.x,
    cloud.windDirection.y,
    options.wind ? 0 : cloud.windSpeed,
    cloud.time,
  );
  for (const [n, at] of [
    ["densityShapeOriginPhase", 148],
    ["densityWarpOriginPhase", 152],
    ["densityDetailOriginPhase", 156],
    ["densityMorphologyOriginHigh", 160],
    ["densityMorphologyOriginLow", 164],
  ])
    cloud[n] = vec(...data.slice(at, at + 3));
  g.cloud = cloud;
  const packed = [],
    header = [];
  for (const material of [
    { billowy: 255, phase: 0.8 },
    { billowy: 0, phase: 0.3 },
    { billowy: 255, phase: 0.6 },
    { tower: 255, phase: 0.9 },
  ]) {
    const words = packMaterial(material),
      offset = packed.length;
    header.push(vec4(2, 2, offset, 1));
    for (const word of words) packed.push(word, word, word, word);
  }
  while (header.length < 8) header.push(vec4(0, 0, 0, 0));
  g.cloudWeatherMaterials = {
    reference: vec4(1, Math.fround(0.8), 0, 0),
    fields: header,
    packed,
  };
  g.cloudMaterialFlow = {
    grid: vec4(2, 2, 4, 1),
    nodes: Array.from({ length: 6 }, () => ({
      displacement: options.flowZero ? vec4(0, 0, 0, 0) : vec4(3, -2, 1, 0),
      velocity: options.flowZero ? vec4(0, 0, 0, 0) : vec4(6, 4, -2, 0),
    })),
  };
  const names = [...text.matchAll(/\bfn\s+(\w+)\s*\(/g)].map((m) => m[1]);
  if (new Set(names).size !== names.length)
    throw Error("duplicate selected WGSL function");
  const f = runtime(text, g, names);
  for (const name of normalNames)
    if (f[name]) {
      const fn = f[name];
      f[name] = (...args) => {
        const value = fn(...args);
        trace.push({ name, args: clone(args), value: clone(value) });
        return value;
      };
    }
  return {
    prepared,
    text,
    g,
    f,
    cloud,
    data,
    trace,
    structs,
    run: () => f.cloudFormedNodeColumn(vec(1, 0, 0)),
  };
}
