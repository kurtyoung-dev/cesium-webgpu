// @purpose Executes actual preview density and coordinate functions with controlled texture seams.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { viewKit } from "./support.mjs";
const { sourceReader, loadSubject } = viewKit;
export async function prepareNumeric() {
  const map = process.env.CLOUD_D2_REALIZED_OVERRIDES;
  const overrides = map
    ? JSON.parse(fs.readFileSync(path.resolve(map), "utf8"))
    : {};
  const reader = sourceReader({ overrides });
  const subject = await loadSubject({ repoRoot: reader.root, overrides });
  const shared = await import(
    pathToFileURL(
      path.join(
        reader.root,
        "Tools/visual-regression/lib/engine-shader-source.mjs",
      ),
    ).href
  );
  const composed = shared.composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
    (r) => reader.read("packages/engine/Source/" + r),
  );
  const H = subject.registry.ShaderDefineHi,
    E = subject.registry.ShaderDefineExt;
  assert.equal(E.CLOUD_REALIZED_PREVIEW, 2 ** 20, "new distinct identity");
  const hi =
    H.CLOUD_NOISE_BAKED_ONLY |
    H.CLOUD_MORPHOLOGY_BASE_ONLY |
    H.CLOUD_LIGHTING_PREVIEW;
  const ext = E.CLOUD_SINGLE_DECK_PREVIEW;
  const off = subject.preprocess(composed, 0, hi, ext),
    on = subject.preprocess(composed, 0, hi, ext | E.CLOUD_REALIZED_PREVIEW);
  assert.notEqual(on, off, "selected new family has distinct source");
  const rt = await import("./numeric-runtime.mjs");
  const domain = await import(
    pathToFileURL(
      path.join(
        reader.root,
        "packages/engine/Source/Renderer/WebGPU/WebGPUCloudDensityDomain.ts",
      ),
    ).href
  );
  return { reader, subject, rt, domain, off, on };
}
function structures(text) {
  const result = new Map();
  for (const m of text.matchAll(/\bstruct\s+(\w+)\s*\{([\s\S]*?)\}/g)) {
    const fields = [];
    let begin = 0,
      depth = 0;
    for (let i = 0; i <= m[2].length; i++) {
      const c = m[2][i];
      if (c === "<") depth++;
      if (c === ">") depth--;
      if ((c === "," && depth === 0) || i === m[2].length) {
        const chunk = m[2]
          .slice(begin, i)
          .trim()
          .replace(/@\w+\([^)]*\)\s*/g, "");
        const field = chunk.match(/^(\w+)\s*:\s*(.+)$/);
        if (field) fields.push([field[1], field[2]]);
        else assert.equal(chunk, "", "recognized actual struct field");
        begin = i + 1;
      }
    }
    result.set(m[1], fields);
  }
  return result;
}
export function numericWitness(
  prepared,
  text,
  {
    puff = 0.45,
    time = 23,
    clear = false,
    coverage = 0.55,
    erosion = 0.18,
  } = {},
) {
  const { runtime, expression, vec, vec2, vec4, laneValues, stripComments } =
    prepared.rt;
  const structs = structures(stripComments(text)),
    trace = [],
    g = {
      __round: Math.fround,
      __functions: {},
      cloud: {},
      cloudShapeTex: { kind: "shape" },
      cloudDetailTex: { kind: "detail" },
      cloudNoiseSampler: { kind: "noise" },
      weatherTex: { kind: "weather" },
      weatherSampler: { kind: "weather" },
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
  const copy = (x) =>
    x && typeof x === "object"
      ? Array.isArray(x)
        ? x.map(copy)
        : Object.fromEntries(Object.entries(x).map(([k, v]) => [k, copy(v)]))
      : x;
  g.__zero = zero;
  for (const [name, rows] of structs)
    g.__functions[name] = (...a) => {
      assert.equal(a.length, rows.length, "constructor " + name);
      return Object.fromEntries(rows.map(([n], i) => [n, copy(a[i])]));
    };
  Object.assign(g.__functions, {
    array: (...v) => v,
    mat3: (...v) => ({ __mat3: v.map(laneValues) }),
    sin: Math.sin,
    cos: Math.cos,
    atan: Math.atan,
    atan2: Math.atan2,
    asin: Math.asin,
    acos: Math.acos,
    log: Math.log,
    all: (v) => (typeof v === "boolean" ? v : laneValues(v).every(Boolean)),
    textureDimensions: (t) =>
      t.kind === "shape"
        ? vec(128, 128, 128)
        : t.kind === "detail"
          ? vec(32, 32, 32)
          : vec2(2, 2),
    textureNumLevels: (t) => (t.kind === "detail" ? 6 : 8),
    textureSampleLevel: (texture, sampler, coordinates, mip, ...rest) => {
      trace.push({
        texture: texture.kind,
        sampler: sampler.kind,
        coordinates: laneValues(coordinates),
        mip,
        rest,
      });
      assert.notEqual(
        texture.kind,
        "weather",
        "known OFF executes no weather read",
      );
      const v = clear ? 0.05 : 0.82;
      return texture.kind === "shape"
        ? vec4(v, 0.2, 0.3, 0.4)
        : vec4(0.72, 0.48, 0.56, 0.3);
    },
    textureLoad: () => assert.fail("known OFF executes no weather load"),
  });
  for (const m of stripComments(text).matchAll(
    /\bconst\s+(\w+)\s*:\s*([^=;]+)=([^;]+);/g,
  ))
    g[m[1]] = expression(m[3], g);
  const cloud = zero("CloudUniforms");
  Object.assign(cloud, {
    coverage,
    densityMultiplier: 0.8,
    profileDensityScale: 1,
    profileExtinction: 1,
    profileShape: 1,
    anvilBias: 0,
    weatherMapEnabled: 0,
    weatherStrength: 1,
    weatherChannelStrength: 1,
    planetRadius: 6378137,
    planetPolarRadius: 6356752.314245,
    cloudLayerBottom: 1700,
    cloudLayerTop: 4900,
    qualityFlags: 1 | 4096 | 8192,
    puffSize: puff,
    erosionStrength: erosion,
    curlAmplitude: 0,
    mammatusStrength: 0,
    speciesMode: 0,
    speciesStrength: 0,
    featureMode: 0,
    featureStrength: 0,
    specialMode: 0,
    genusFibreStrength: 0,
    genusFibreAnisotropy: 1,
    genusFibreShear: 0,
    phaseG1: 0.8,
    windDirection: vec2(0.8, 0.6),
    windSpeed: 2,
    time,
    absorptionCoeff: 0.6,
    weatherTexBounds: vec4(-Math.PI, -Math.PI / 2, 2 * Math.PI, Math.PI),
    encodedCameraHigh: vec(6378000, -4194304, 2097152),
    encodedCameraLow: vec(137, 0.125, -0.125),
  });
  for (const [k, v] of Object.entries(cloud)) {
    if (typeof v === "number") cloud[k] = Math.fround(v);
    else if (v && "x" in v) {
      const a = laneValues(v).map(Math.fround);
      cloud[k] = [vec2, vec, vec4][a.length - 2](...a);
    }
  }
  const data = new Float32Array(196),
    h = cloud.encodedCameraHigh,
    l = cloud.encodedCameraLow;
  prepared.domain.writeCloudDensityAdvectedOriginPhases(
    data,
    148,
    h.x + l.x,
    h.y + l.y,
    h.z + l.z,
    cloud.puffSize,
    cloud.windDirection.x,
    cloud.windDirection.y,
    cloud.windSpeed,
    cloud.time,
  );
  prepared.domain.writeCloudMorphologyOriginHighLow(
    data,
    160,
    h.x + l.x,
    h.y + l.y,
    h.z + l.z,
    cloud.windDirection.x,
    cloud.windDirection.y,
    cloud.windSpeed,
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
  const names = [...text.matchAll(/\bfn\s+(\w+)\s*\(/g)].map((m) => m[1]);
  assert.equal(new Set(names).size, names.length, "unique compiled functions");
  const f = runtime(text, g, names),
    queries = [];
  for (const name of ["planetDensityEnabled", "highPrecisionEnabled"]) {
    const actual = g.__functions[name];
    g.__functions[name] = (...args) => {
      queries.push(name);
      return actual(...args);
    };
  }
  return { f, g, cloud, trace, queries, vec, vec2, vec4, laneValues, copy };
}
export function observations(
  w,
  { relative = [125.25, -250.5, 375.125], height = 0.37, footprint = 125 } = {},
) {
  const { f, cloud, vec, copy } = w,
    r = vec(...relative.map(Math.fround)),
    hi = vec(
      -cloud.encodedCameraHigh.x,
      -cloud.encodedCameraHigh.y,
      -cloud.encodedCameraHigh.z,
    ),
    low = vec(
      -cloud.encodedCameraLow.x,
      -cloud.encodedCameraLow.y,
      -cloud.encodedCameraLow.z,
    );
  const world = vec(
    ...relative.map((v, i) =>
      Math.fround(
        Math.fround(Math.fround(v) - w.laneValues(hi)[i]) -
          w.laneValues(low)[i],
      ),
    ),
  );
  const coordinates = f.cloudDensityCoordinatesAtRelative(r),
    morph = f.cloudMorphologyCoordinateAtRelative(r);
  const macro = f.cloudMacroSampleAt(
    world,
    coordinates,
    morph,
    Math.fround(height),
    cloud.cloudLayerBottom,
    cloud.cloudLayerTop,
    Math.fround(footprint),
  );
  const base = f.cloudBaseFromMacro(macro),
    density = f.cloudDensityFromMacro(macro, Math.fround(height));
  const relativeDensity = f.cloudDensityRelativeWithFootprint(
    r,
    hi,
    low,
    Math.fround(height),
    cloud.cloudLayerBottom,
    cloud.cloudLayerTop,
    Math.fround(footprint),
  );
  const worldDensity = f.cloudDensityWithFootprint(
    world,
    Math.fround(height),
    cloud.cloudLayerBottom,
    cloud.cloudLayerTop,
    Math.fround(footprint),
  );
  const worldBase = f.cloudBaseDensity(
    world,
    Math.fround(height),
    cloud.cloudLayerBottom,
    cloud.cloudLayerTop,
  );
  return copy({
    coordinates,
    morph,
    macro,
    base,
    density,
    relativeDensity,
    worldDensity,
    worldBase,
    trace: w.trace,
  });
}
