// @purpose Exercise convective grid reconstruction at the input to fine erosion.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  preprocess,
  shaderDefines,
} from "../../../../../Tools/visual-regression/lib/wgsl-variant.mjs";
import {
  tokenize,
  parseExpression,
  evaluate,
  compileFunction,
  stripComments,
  vec,
  vec2,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";

function shader(name) {
  const url = new URL(
    `../../../Source/Shaders/WebGPU/Environment/${name}.wgsl`,
    import.meta.url,
  );
  return stripComments(readFileSync(url, "utf8"));
}
const marchFile = new URL(
  "../../../Source/Shaders/WebGPU/Environment/ProceduralClouds.wgsl",
  import.meta.url,
);
const rawMarch = readFileSync(marchFile, "utf8");
const march = stripComments(
  preprocess(
    rawMarch,
    0,
    0,
    0,
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP,
  ),
);
const profile = shader("CloudColumnProfile");
const transport = shader("CloudLightingAndTransport");

function expression(source) {
  const tokens = tokenize(source);
  const { node, next } = parseExpression(tokens, 0);
  assert.equal(next, tokens.length, source);
  return (env) => evaluate(node, env);
}
function one(source, regex) {
  const matches = [...source.matchAll(regex)];
  assert.equal(matches.length, 1, String(regex));
  return matches[0][1];
}
function between(source, first, last) {
  const begin = source.indexOf(first);
  assert.ok(begin >= 0, first);
  const end = source.indexOf(last, begin + first.length);
  assert.ok(end >= 0, last);
  return source.slice(begin, end);
}

// Evaluate assignments to the actual field, using the supplied values at
// texture reads. Unsupported statements fail closed.
function assignments(source) {
  const statements = source
    .trim()
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const actions = statements.map((statement) => {
    const match =
      /^(?:(?:let|var)\s+)?([\w.]+)\s*(=|-=|\+=|\*=)\s*([\s\S]+)$/.exec(
        statement,
      );
    assert.ok(match, statement);
    const [, target, op, value] = match;
    const run = expression(value);
    const keys = target.split(".");
    return (env) => {
      const object = keys.length === 2 ? env[keys[0]] : env;
      const key = keys.at(-1);
      const result = run(env);
      if (op === "=") {
        object[key] = result;
      } else if (op === "-=") {
        object[key] -= result;
      } else if (op === "+=") {
        object[key] += result;
      } else {
        object[key] *= result;
      }
    };
  });
  return (env) => {
    for (const run of actions) {
      run(env);
    }
  };
}
const mix = (a, b, t) => a * (1 - t) + b * t;
function field(source) {
  const front = expression(
    one(source, /\bactiveFrontDeck\s*=\s*(effDeckTop[^;]+);/g),
  );
  const frontDetail = expression(
    one(source, /\blet frontDetail\s*=\s*([^;]+);/g),
  );
  const coarse = between(source, "let clipGate =", "base = cloudBaseFromMacro");
  const coarseGuard = expression(
    one(source, /if\s*\(([^()]+)\)\s*\{\s*let clipGate =/g),
  );
  const clipGate = expression(one(coarse, /let clipGate\s*=\s*([^;]+);/g));
  const towerMod = expression(
    one(coarse, /towerMacroMod\s*=\s*(clamp[^;]+);/g),
  );
  const updateGrid = assignments(
    between(coarse, "let clipSoft =", "\n        }"),
  );
  const fine = between(source, "let erosionH = select(", "let cellWeight = ");
  const fineGuard = expression(
    one(fine, /if\s*\(([^{}]+?)\)\s*\{\s*let shTurret =/g),
  );
  const deck = expression(
    one(source, /deckBillows = (columnSunWeight[^;]+);/g),
  );
  const initial = expression(one(source, /var surfaceWeight = ([^;]+);/g));
  const storm = assignments(
    between(source, "let stampInfluence =", "let towerWeight ="),
  );
  const local = expression(one(fine, /surfaceWeight = (deckBillows[^;]+);/g));
  const carve = expression(one(fine, /if \(([^{}]+)\) \{\s*let dryWeight =/g));
  const extent = one(source, /(let tower = [^;]+;)/g);
  const correction = assignments(
    extent + between(fine, "let dryWeight =", "let skinW ="),
  );
  const tail = assignments(between(fine, "let skinW =", "\n        }"));
  const helpers = {
    mix,
    cloudColumnDryFraction: compileFunction(profile, "cloudColumnDryFraction"),
    remap: compileFunction(source, "remap"),
  };
  return (options) => {
    const input = {
      weather: 0.25,
      column: 0.8,
      weight: 1,
      billow: 0,
      deckTop: 4000,
      effDeckTop: 12500,
      orbitalBlend: 0,
      add: 0,
      override: 0,
      ...options,
    };
    const env = {
      ...input,
      macroSample: { preErosion: input.weather },
      clipmapSample: {
        weight: input.weight,
        density: input.column,
        detailMask: 0.55,
      },
      stormSample: { densityAdd: input.add, overrideWeight: input.override },
      shTurret: { a: input.billow },
      localCauliFbm: 0.85,
      __functions: helpers,
      columnAdded: 0,
      towerMacroMod: 1,
      columnSunWeight: 1,
    };
    env.activeFrontDeck = front(env);
    env.frontDetail = frontDetail(env);
    if (coarseGuard(env)) {
      env.clipGate = clipGate(env);
      if (input.column > 0.001 && env.activeFrontDeck) {
        env.towerMacroMod = towerMod(env);
      }
      updateGrid(env);
    }
    const grid = env.macroSample.preErosion;
    storm(env);
    env.deckBillows = env.activeFrontDeck ? 0 : deck(env);
    env.surfaceWeight = env.deckBillows > 0 ? local(env) : initial(env);
    if (fineGuard(env) && carve(env)) {
      correction(env);
      tail(env);
    }
    return {
      grid,
      fine: env.macroSample.preErosion,
      weight: env.surfaceWeight,
    };
  };
}
const candidate = field(march);
const disabledSource = march.replace(
  /(macroSample\.preErosion\s*-=\s*)(columnAdded\b)/,
  "$1(0.0 * $2)",
);
assert.notEqual(
  disabledSource,
  march,
  "inertness mutant must disable the subtraction",
);
const inert = field(disabledSource);
function near(actual, expected, tolerance = 1e-8) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual} vs ${expected}`,
  );
}
const amount = (options) => inert(options).fine - candidate(options).fine;
function checkDry(sample) {
  const v = sample({ weather: 0.25 });
  assert.ok(v.grid > 0.45, "fixture produced appreciable added mass");
  near(v.fine, 0.25);
}

test("a measured condensate brick uses uncarved occupancy and blends the carved mass", () => {
  const H = shaderDefines.ShaderDefineHi,
    E = shaderDefines.ShaderDefineExt,
    Q = shaderDefines.ShaderDefineExt2;
  const wgsl = stripComments(
    preprocess(
      rawMarch,
      0,
      H.CLOUD_NOISE_BAKED_ONLY,
      E.CLOUD_REGIONAL_CONDENSATE | E.CLOUD_REGIONAL_WEATHER_COVERAGE,
      Q.CLOUD_TOROIDAL_CLIPMAP,
    ),
  );
  const fine = between(
    wgsl,
    "let erosionH = select(",
    "if (stormSample.overrideWeight > 0.001)",
  );
  const clip = between(
    wgsl,
    "fn cloudDensityFromMacroClipmap(",
    "fn cloudDensityAtCoordinates(",
  );
  const helpers = { remap: compileFunction(wgsl, "remap"), mix };
  helpers.cloudClipmapErode = compileFunction(wgsl, "cloudClipmapErode", {
    __functions: helpers,
  });
  const run = (src, rx) =>
    expression(one(src, rx).replaceAll("*providerDensity", "providerDensity"));
  const track = run(fine, /if\s*\((condSample\.y > 0\.0 &&[^)]*?)\)\s*\{/g);
  const refTurret = run(
    fine,
    /providerDensity = (cloudClipmapErode\(uncarvedBase[^;]+);/g,
  );
  const curTurret = run(
    fine,
    /macroSample\.preErosion = (cloudClipmapErode\(macroSample[^;]+);/g,
  );
  const refFine = run(
    clip,
    /\*providerDensity = (cloudClipmapErode\(\*providerDensity[^;]+);/g,
  );
  const curFine = run(clip, /density = (cloudClipmapErode\(density[^;]+);/g);
  const scaled = run(clip, /return (density \* sample\.densityFactor[^;]+);/g);
  const applyBodyBoost = assignments(
    one(fine, /let coreBodyBoost\s*=[^;]+;([^}]+)\}/g),
  );
  const target = run(fine, /let targetCondDensity = ([\s\S]*?);/g);
  const blend = run(fine, /density = (mix\(density, targetCondDensity[^;]+);/g);
  assert.match(
    fine,
    /density = cloudDensityFromMacroClipmap\([^;]*&providerDensity/,
  );
  assert.equal((clip.match(/textureSampleLevel\(/g) ?? []).length, 1);
  function fixture(before, after, confidence, disable = false) {
    const env = {
      uncarvedBase: before,
      macroSample: { preErosion: after, densityFactor: 0.81 },
      sample: { densityFactor: 0.81 },
      turretCarve: 0.2,
      erosionLo: 0.19,
      fill: 0.91,
      coreBodyBoost: 1.32,
      frontDetail: 1.0,
      condSample: vec2(0.6, confidence),
      __functions: helpers,
    };
    env.providerDensity = -1;
    if (track(env) && !disable) {
      env.providerDensity = refTurret(env);
      env.providerDensity = refFine(env);
    }
    env.density = curTurret(env);
    env.density = curFine(env);
    env.density = scaled(env);
    applyBodyBoost(env);
    env.targetCondDensity = target(env);
    return { density: env.density, output: blend(env) };
  }
  for (const [before, after] of [
    [0.65, 0.2],
    [0.2, 0.1],
    [0.8, 0.6],
    [0.8, 0.8],
  ]) {
    for (const support of [0, 0.4, 1]) {
      const actual = fixture(before, after, support);
      const beforeDensity = fixture(before, before, 0).density;
      const measured =
        beforeDensity > 0.001 ? Math.max(actual.density, 0.65 * 0.6) : 0.6;
      near(actual.output, mix(actual.density, measured, support));
    }
  }
  near(fixture(0.65, 0.2, 1).output, 0.39);
  near(fixture(0.3527912088, 0.2, 1).output, 0.39);
  near(fixture(0.3525832, 0.2, 1).output, 0.6);
  near(fixture(0.65, 0.2, 1, true).output, 0.6);
});

test("dry convective air sheds the grid contribution and retains the underlying weather", () => {
  checkDry(candidate);
  assert.throws(() => checkDry(inert), assert.AssertionError);
  for (const weather of [0, 0.18, 0.47, 0.92]) {
    for (const billow of [0, 0.25, 0.38, 1]) {
      const v = candidate({ weather, billow });
      assert.ok(v.fine >= Math.min(weather, v.grid) - 1e-8);
      assert.ok(v.fine <= v.grid + 1e-8);
    }
  }
});
test("wet cells, low columns, additive stamps and override stamps retain their previous density", () => {
  for (const options of [
    { billow: 0.9 },
    { billow: 1, column: 1 },
    { column: 0.12 },
    { add: 0.2 },
    { override: 0.5 },
    { weight: 0 },
    { orbitalBlend: 0.9 },
    { deckTop: 12500 },
  ]) {
    near(amount(options), 0);
  }
  // With no positive grid contribution, subtraction would suppress unrelated weather.
  const reduced = candidate({ weather: 1, column: 0.305 });
  assert.ok(
    reduced.grid < 0.999,
    "reconstruction lowers the original density in this control",
  );
  near(reduced.fine, reduced.grid);
});
test("known clear and missing regional coverage stay distinct when the column carries no weight", () => {
  const coverage = shader("CloudWeatherTransition");
  function control(regional) {
    const override = compileFunction(
      coverage,
      "cloudRegionalCoverageOverride",
      {
        __functions: { mix, cloudRegionalCoverageSample: () => regional },
      },
    );
    return candidate({ weather: override(vec(0, 0, 0), 0.6), weight: 0 }).fine;
  }
  near(control(vec2(0, 1)), 0);
  near(control(vec2(0, 0)), 0.6);
});
test("the correction varies continuously through wetness, column support, stamps and orbital range", () => {
  for (const [key, boundary] of [
    ["billow", 0.15],
    ["billow", 0.45],
    ["column", 0.3],
    ["column", 0.55],
    ["weight", 0.05],
    ["weight", 0.2],
    ["add", 0.005],
    ["override", 0.005],
    ["orbitalBlend", 0.7],
  ]) {
    near(
      amount({ [key]: boundary - 1e-7 }),
      amount({ [key]: boundary + 1e-7 }),
      1e-4,
    );
  }
  for (const [key, mid, end] of [
    ["billow", 0.3, 1],
    ["orbitalBlend", 0.35, 0.7],
    ["add", 0.0025, 0.005],
    ["override", 0.0025, 0.005],
  ]) {
    const full = amount({ [key]: 0 }),
      partial = amount({ [key]: mid });
    assert.ok(full > partial && partial > amount({ [key]: end }), key);
  }
});
test("convective eligibility fades as the shell extension crosses 500 metres", () => {
  // The unconstrained front top is 12,500 m for a weather map. Holding it fixed
  // and stepping the public deck top through 12,000 m isolates this cutoff.
  const below = amount({ deckTop: 12000.1, effDeckTop: 12500 });
  const above = amount({ deckTop: 11999.9, effDeckTop: 12500 });
  near(below, above, 0.001);
});

test("a shallow deck shades sheltered hollows without carving the grid", () => {
  const shallow = { deckTop: 2150, effDeckTop: 2150, column: 0.55 };
  const sample = (options) => {
    const result = candidate({ ...shallow, ...options });
    near(result.fine, result.grid);
    return result.weight;
  };
  near(sample({}), 1);
  for (const [key, half, off] of [
    ["weight", 0.125, 0.05],
    ["add", 0.0025, 0.005],
    ["override", 0.0025, 0.005],
    ["orbitalBlend", 0.2, 0.35],
  ]) {
    near(sample({ [key]: half }), 0.5);
    near(sample({ [key]: off }), 0);
  }
  const light = (source) => {
    const cloudHollowDepth = compileFunction(source, "cloudHollowDepth");
    const apply = assignments(
      one(
        march,
        /if \(!activeFrontDeck\) \{\s*(cauliSunTau \+= cloudHollowDepth[^;]+;)/g,
      ),
    );
    return (localCauliFbm, cauliDomeFacing, surfaceWeight) => {
      const env = {
        localCauliFbm,
        cauliDomeFacing,
        surfaceWeight,
        occScale: 0.5,
        cauliSunTau: 0,
        __functions: { cloudHollowDepth },
      };
      apply(env);
      return env.cauliSunTau;
    };
  };
  const depth = light(transport);
  const check = (fn) => assert.ok(fn(0.2, 0.1, 1) > fn(0.2, 0.9, 1));
  check(depth);
  assert.throws(
    () => check(light(transport.replace("weight * valley", "0.0 * valley"))),
    assert.AssertionError,
  );
  near(depth(0.2, 0.1, 0.5), 0.5 * depth(0.2, 0.1, 1));
  near(depth(0.2, 0.1, 0), 0);
  near(depth(0.9, 0.1, 1), 0);
});

test("the turret and both sunlight taps displace the same wind-advected surface", async () => {
  const { runtime, vec4 } =
    await import("../../../../../Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs");
  const { readConstants } =
    await import("../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs");
  const domain = stripComments(
    preprocess(
      readFileSync(
        new URL(
          "../../../Source/Shaders/WebGPU/Environment/CloudDensityDomain.wgsl",
          import.meta.url,
        ),
        "utf8",
      ),
      0,
      0,
      0,
      0,
    ),
  );
  const constants = readConstants(domain);
  const channels = ["x", "y", "z"];
  const map = (value, fn) => vec(...channels.map((k) => fn(value[k], k)));
  const scale = (v, k) => map(v, (x) => x * k);
  const wrap = (x) => x - Math.floor(x);
  const rotate = (m, v) =>
    vec(
      ...[0, 1, 2].map(
        (i) =>
          m.__mat3[i] * v.x + m.__mat3[i + 3] * v.y + m.__mat3[i + 6] * v.z,
      ),
    );
  const reads = [];
  const texel = (phase) =>
    vec4(
      wrap(phase.y + 0.18),
      wrap(phase.z + 0.43),
      wrap(phase.x + 0.67),
      0.91,
    );
  const texture = (kind, sampler, phase, mip) => {
    assert.equal(sampler, "repeat");
    reads.push({ kind, phase, mip });
    return texel(phase);
  };
  const cloud = {
    puffSize: 0.73,
    curlAmplitude: 0,
    curlFrequency: 0.4,
    moonDirection: vec(0.8, 0.48, -0.36),
  };
  const sunDir = vec(0.48, -0.8, 0.36);
  const wind = (pos) =>
    vec(0.18 + 0.00021 * pos.y, -0.07 + 0.00013 * pos.z, 0.1 - 0.00019 * pos.x);
  const origin = {
    canonical: vec(0, 0, 0),
    shape: vec(0.995, 0.002, 0.55),
    warp: vec(0.55, 0.31, 0.22),
    detail: vec(0.93, 0.05, 0.71),
  };
  const env = {
    ...constants,
    cloud,
    sunDir,
    samplePos: vec(0, 0, 0),
    densityCoordinates: origin,
    cloudShapeTex: "shape",
    cloudDetailTex: "detail",
    cloudNoiseSampler: "repeat",
    turretScale: 2,
    turretMip: 0.3,
    sunMip: 0.3,
    orbitalBlend: 0,
    usePlanetDensity: true,
    deckHeightFraction: 0.4,
    heightFraction: 0.4,
    sampleAltM: 2000,
    deckTop: 4000,
    cellWeight: 1,
    clipmapSample: { weight: 1, density: 0.6 },
    stormSample: { densityAdd: 0, overrideWeight: 0 },
    __functions: {
      rotate,
      highPrecisionEnabled: () => true,
      cloudSampleWindNoise: wind,
      textureSampleLevel: texture,
      curlNoise3: () => vec(0.31, -0.19, 0.41),
      copyOut: (target, value) => Object.assign(target, value),
      CloudDensityCoordinates: (canonical, shape, warp, detail) => ({
        canonical,
        shape,
        warp,
        detail,
      }),
    },
  };
  // Keep the actual lookup statements, their enclosing guards and passed arguments.
  const erosion = between(
    march,
    "fn cloudDensityFromMacroClipmap(",
    "let billowFbm =",
  );
  const view =
    between(march, "let stampInfluence =", "let towerWeight =") +
    between(march, "var surfaceDetail =", "localCauliFbm = mix(");
  const call = one(
    march,
    /density = (cloudDensityFromMacroClipmap\([^;]+\));/g,
  );
  const direction = between(
    march,
    "let lunar = directSource.w",
    "let lightCosine =",
  );
  const taps = direction + between(march, "let shBase =", "let fbm0 =");
  const code = [
    domain,
    between(
      transport,
      "fn cloudTurretSurfaceCoordinate(",
      "fn cloudTurretFbm(",
    ),
    `${erosion}return detail; }`,
    `fn viewTap() {${view}} return ${call};}`,
    `fn sunlight() {${taps}}`,
  ].join("\n");
  // Bridge the evaluator's two unsupported operations: mat3 multiply and WGSL's out pointer.
  const executable = code
    .replace(/(CLOUD_DENSITY_\w+_ROTATION)\s*\*\s*\(/g, "rotate($1, ")
    .replace("*surfaceDetail = detail;", "copyOut(surfaceDetail, detail);")
    .replace("&surfaceDetail", "surfaceDetail")
    // The extracted texture read ends before the output scale is written.
    .replace("viewScale: ptr<function, vec2<f32>>,", "")
    .replace("&viewScale,", "");
  // Each shader has its own function table and observes the current test inputs.
  const compile = (source) =>
    runtime(
      source,
      Object.assign(Object.create(env), {
        __functions: { ...env.__functions },
      }),
      [
        "wrapCloudDensityDomain",
        "advanceCloudDensityCoordinates",
        "cloudTurretSurfaceCoordinate",
        "cloudTurretShapeSample",
        "cloudTurretSunDetailOffset",
        "cloudTurretSunDetailPhase",
        "cloudDensityFromMacroClipmap",
        "viewTap",
        "sunlight",
      ],
    );
  const f = compile(executable);
  function sampleAt(metres, direction = sunDir) {
    const pos = scale(direction, metres);
    const physical = f.advanceCloudDensityCoordinates(
      origin,
      scale(pos, constants.CLOUD_DENSITY_WORLD_TO_NOISE),
      cloud.puffSize,
    );
    return f.advanceCloudDensityCoordinates(
      physical,
      wind(pos),
      cloud.puffSize,
    );
  }
  function same(a, b) {
    for (const k of channels) {
      near(a[k], b[k]);
    }
  }
  // Black, neutral and white detail attain both half-cell limits, including a periodic seam.
  for (const detail of [vec4(0, 1, 0.5, 0), vec4(1, 0, 0.5, 1)]) {
    same(
      f.cloudTurretSurfaceCoordinate(origin.shape, detail),
      map(origin.shape, (x, k) => wrap(x + (detail[k] - 0.5) / 16)),
    );
  }
  for (const [activeFrontDeck, deckBillows] of [
    [false, 0],
    [true, 0],
    [false, 1],
    [false, 0.5],
  ]) {
    env.activeFrontDeck = activeFrontDeck;
    env.deckBillows = deckBillows;
    env.surfaceWeight = activeFrontDeck ? 1 : deckBillows;
    const resolved = env.surfaceWeight > 0;
    env.macroSample = {
      coordinates: sampleAt(0),
      detailMipLevel: 0.7,
      preErosion: 0.5,
      morphologyCoordinate: vec(0.1, 0.4, 0.8),
    };
    for (const amplitude of [0, 0.5]) {
      cloud.curlAmplitude = amplitude;
      reads.length = 0;
      const erosionDetail = f.viewTap();
      const coords = env.macroSample.coordinates;
      const erosionPhase = map(
        coords.detail,
        (x, k) => x + env.__functions.curlNoise3()[k] * 2 * amplitude,
      );
      const expectedReads = resolved
        ? ["detail", "shape", ...(amplitude ? ["detail"] : [])]
        : ["detail"];
      assert.deepEqual(
        reads.map((r) => r.kind),
        expectedReads,
      );
      for (const read of reads) {
        near(
          read.mip,
          read.kind === "shape"
            ? env.turretMip
            : env.macroSample.detailMipLevel,
        );
      }
      const returned = texel(erosionPhase);
      same(erosionDetail, returned);
      near(erosionDetail.w, returned.w);
      if (!resolved || amplitude > 0) {
        same(reads.at(-1).phase, erosionPhase);
      }
      if (resolved) {
        same(reads[0].phase, coords.detail);
        same(
          reads[1].phase,
          f.cloudTurretSurfaceCoordinate(
            scale(coords.shape, env.turretScale),
            texel(coords.detail),
          ),
        );
      }
    }
    function verifyLightTaps(shader) {
      for (const lunar of [false, true]) {
        env.directSource = vec4(1, 1, 1, lunar ? 1 : 0);
        reads.length = 0;
        shader.sunlight();
        const actual = reads.slice();
        assert.deepEqual(
          actual.map((r) => r.kind),
          resolved
            ? ["detail", "detail", "shape", "shape"]
            : ["shape", "shape"],
        );
        for (const [i, metres] of [190, 880].entries()) {
          const coords = sampleAt(metres, lunar ? cloud.moonDirection : sunDir);
          let shape = map(scale(coords.shape, env.turretScale), wrap);
          if (resolved) {
            same(actual[i].phase, coords.detail);
            near(actual[i].mip, env.macroSample.detailMipLevel);
            const detail = texel(coords.detail);
            shape = map(shape, (x, k) =>
              wrap(x + ((detail[k] - 0.5) * env.surfaceWeight) / 16),
            );
          }
          same(actual.at(i - 2).phase, shape);
          near(actual.at(i - 2).mip, env.sunMip + 0.5 * i);
        }
      }
    }
    verifyLightTaps(f);
    if (resolved) {
      // Pin both physical offsets when the selected source changes.
      for (const metres of [190, 880]) {
        const lookup = `cloudTurretSunDetailOffset(lightDirection, ${metres}.0)`;
        const fixedSun = executable.replace(
          lookup,
          lookup.replace("lightDirection", "sunDir"),
        );
        const mutant = compile(fixedSun);
        assert.throws(() => verifyLightTaps(mutant), assert.AssertionError);
      }
    }
  }
});

test("the bounce estimate respects column support and keeps the near depth nonnegative", async () => {
  const { runtime } =
    await import("../../../../../Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs");
  const verify = (src) => {
    const local = between(
      src,
      "var localColumn = cloudLocalColumnDepth(",
      "let curlFade =",
    );
    const scatter = between(
      src,
      "let halfInterval =",
      "let localFill = scatteredCell",
    );
    const combine = one(
      src,
      /(let columnDepth = cauliSunTau[^;]+;\s*lightOpticalDepth = mix[^;]+;)/g,
    );
    const bounce = one(src, /let bounceDepth = ([^;]+);/g);
    const f = runtime(
      `${
        transport
      }\nfn check(columnWeight: f32, resolvedCell: f32, nearDepth: f32, transmittance: f32, t: f32) -> f32 {` +
        `var bounceCorrection = 0.0; var lightOpticalDepth = 0.0;${
          scatter
        }${local}${combine}return ${bounce}; }`,
      {
        curFineStep: 95,
        clipmapSample: { density: 0.75 },
        minColumnFactor: 0.8,
        core: 1,
        exposed: 0,
        cauliSunTau: 0,
        clipMacroTau: 0,
        __functions: { effectiveAbsorption: () => 0.03 },
      },
      ["cloudLocalColumnDepth", "check"],
    );
    // The supported fraction of a local shadow survives at every eye depth.
    for (const weight of [0, 0.5, 1]) {
      for (const resolved of [0, 0.5, 1]) {
        for (const mass of [0, 1, 8, 48, 150]) {
          for (const through of [0, 0.5, 1]) {
            for (const t of [0, 47.5, 190]) {
              const value = f.check(weight, resolved, mass, through, t);
              near(value, (weight * mass) / (1 + 0.03 * mass));
              assert.ok(value >= 0);
            }
          }
        }
      }
    }
  };
  verify(march);
  assert.throws(() =>
    verify(
      march.replace(
        "clipMacroTau + localColumn;",
        "clipMacroTau + 0.0 * localColumn;",
      ),
    ),
  );
});

test("only an exposed tower shortens the first sun interval", () => {
  function verify(src) {
    const extent = expression(one(src, /let tower = ([^;]+);/g));
    const branch = between(
      src,
      "var localColumn = cloudLocalColumnDepth(",
      "let columnDepth = cauliSunTau",
    );
    const gate = expression(
      one(branch, /if \(([^{}]+)\) \{\s*localColumn \*=/g).replace(
        "!lunar",
        "(lunar == false)",
      ),
    );
    const remaining = expression(one(branch, /localColumn \*= ([^;]+);/g));
    const apply = (facing, extension, overrides = {}) => {
      const env = {
        tower: extent({ effDeckTop: 4000 + extension, deckTop: 4000 }),
        towerWeight: 1,
        cauliDomeFacing: facing,
        activeFrontDeck: true,
        lunar: false,
        ...overrides,
      };
      return gate(env) ? remaining(env) : 1;
    };
    for (const facing of [0, 0.25, 0.5, 0.75, 1]) {
      near(apply(facing, 500), 1);
      near(apply(facing, 1200, { lunar: true }), 1);
      near(apply(facing, 1200, { activeFrontDeck: false }), 1);
      near(apply(facing, 1200, { towerWeight: 0 }), 1);
    }
    for (const facing of [0, 0.25, 0.5]) {
      near(apply(facing, 1200), 1);
    }
    near(apply(1, 750), 0.5);
    near(apply(1, 1200), 0);
    near(apply(0.75, 1200), 0.5);
    near(apply(0.75, 1200, { towerWeight: 0.5 }), 0.75);
    assert.match(
      src,
      /let columnDepth = cauliSunTau \+ clipMacroTau \+ localColumn;/,
    );
  }
  for (const bits of [
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET,
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET |
      shaderDefines.ShaderDefineExt2.CLOUD_RESOLVED_COLUMN,
  ]) {
    const src = stripComments(preprocess(rawMarch, 0, 784, 0, bits));
    verify(src);
    assert.throws(
      () =>
        verify(
          src.replace("localColumn *= 1.0 -", "localColumn *= 1.0 - 0.0 *"),
        ),
      assert.AssertionError,
    );
  }
});

test("resolved front light uses the surrounding column without changing extinction", async () => {
  const { runtime } =
    await import("../../../../../Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs");
  const absorption = 0.04;
  const f = runtime(
    transport,
    { __functions: { effectiveAbsorption: () => absorption } },
    ["cloudLocalColumnDepth", "cloudCellIncidentMass"],
  );
  function check(src) {
    const apply = assignments(
      between(
        src,
        "let core = smoothstep(0.12, 0.74, clipmapSample.density);",
        "var localColumn = cloudLocalColumnDepth(",
      ),
    );
    function depth(density, change = {}) {
      const env = {
        density,
        halfInterval: 95,
        clipmapSample: { density: 0.8 },
        cloud: { densityMultiplier: 0.92 },
        dClip1: 0.6,
        resolvedCell: 1,
        viewScale: vec2(1, 1),
        unstamped: 1,
        stampInfluence: 0,
        lunar: false,
        __functions: { mix, ...f },
        ...change,
      };
      env.cloud.curlAmplitude ??= 0;
      apply(env);
      near(env.density, density);
      return env.nearDepth;
    }
    const column = 95 * 0.8 * 0.92;
    const original = column / (1 + absorption * column);
    const bounded = -Math.expm1(-absorption * column) / absorption;
    for (const density of [0.1, 0.7]) {
      near(depth(density), bounded);
      near(depth(density, { lunar: true }), original);
      near(depth(density, { stampInfluence: 0.01 }), original);
      near(
        depth(density, {
          cloud: { densityMultiplier: 0.92, curlAmplitude: 0.01 },
        }),
        original,
      );
      near(depth(density, { viewScale: vec2(0, 1) }), original);
      near(depth(density, { resolvedCell: 0 }), 95 * density);
      near(depth(density, { unstamped: 0 }), 95 * density);
      near(
        depth(density, { resolvedCell: 0.5 }),
        mix(95 * density, bounded, 0.5),
      );
      near(depth(density, { clipmapSample: { density: 0 } }), 0);
      for (const load of [0.35, 1.65]) {
        near(depth(density, { viewScale: vec2(1, load) }), load * bounded);
      }
    }
  }
  for (const bits of [
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET,
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET |
      shaderDefines.ShaderDefineExt2.CLOUD_RESOLVED_COLUMN,
  ]) {
    const src = stripComments(preprocess(rawMarch, 0, 784, 0, bits));
    check(src);
    assert.throws(
      () =>
        check(
          src.replace(
            "viewScale.y * cloudCellIncidentMass",
            "1.0 * cloudCellIncidentMass",
          ),
        ),
      assert.AssertionError,
    );
    assert.throws(
      () =>
        check(src.replace("let resolvedSun =", "let resolvedSun = false &&")),
      assert.AssertionError,
    );
  }
});

test("the short solar path replaces only the resolved cell mass", async () => {
  const { runtime } =
    await import("../../../../../Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs");
  function verify(src) {
    const body = between(src, "if (resolvedSun", "let columnDepth =");
    const condition = one(src, /let resolvedSun = ([^;]+);/g);
    const enabled = expression(condition);
    const gate = expression(one(body, /^if \(([^{}]+?)\) \{/g));
    const update = assignments(
      between(body, "let solarColumn =", "\n              }"),
    );
    const f = runtime(
      transport,
      { __functions: { effectiveAbsorption: () => 0.03 } },
      ["cloudLocalColumnDepth", "cloudCellMassScale", "cloudCellSunDepth"],
    );
    const evaluateDepth = (view, sun, weight, fraction, control = {}) => {
      const scale = f.cloudCellMassScale(view, weight);
      const env = {
        lunar: false,
        cloud: { curlAmplitude: 0 },
        stampInfluence: 0,
        nearDepth: 10 * scale,
        exposed: 0,
        viewScale: vec2(weight, scale),
        localColumn: (10 * scale) / (1 + 0.3 * scale),
        resolvedCell: fraction,
        solarBillow: sun,
        localFill: 0,
        __functions: f,
        ...control,
      };
      env.resolvedSun = enabled(env);
      if (gate(env)) {
        update(env);
      }
      return env.localColumn;
    };
    const plain = 10 / 1.3;
    for (const view of [0, 0.5, 1]) {
      for (const [sun, load] of [
        [0, 0.35],
        [0.5, 1],
        [1, 1.65],
      ]) {
        near(evaluateDepth(view, sun, 1, 1), (10 * load) / (1 + 0.3 * load));
        near(evaluateDepth(view, sun, 0, 1), plain);
        near(evaluateDepth(view, sun, 1, 1, { localFill: 1 }), plain);
        near(
          evaluateDepth(view, sun, 1, 1, { localFill: 0.25 }),
          mix((10 * load) / (1 + 0.3 * load), plain, 0.25),
        );
      }
    }
    near(evaluateDepth(0.5, 1, 1, 0.5), mix(plain, 16.5 / 1.495, 0.5));
    for (const flag of [
      { lunar: true },
      { cloud: { curlAmplitude: 0.05 } },
      { stampInfluence: 0.01 },
    ]) {
      near(evaluateDepth(0.5, 1, 1, 1, flag), plain);
    }
  }
  verify(march);
  assert.throws(
    () =>
      verify(march.replace("if (resolvedSun)", "if (resolvedSun && false)")),
    assert.AssertionError,
  );
});

test("the ambient source is independent of the solar footprint in a filled cell", () => {
  const verify = (src) => {
    const fromCell = assignments(one(src, /(ambientFill = resolvedCell;)/g));
    const lighting = assignments(
      between(src, "let cellLight =", "let scatteredLight ="),
    );
    const ambient = expression(
      one(src, /(ambient \* dimAo \* [^+]+)\+ nocturnalAirglow/g),
    );
    for (const resolvedCell of [0, 0.5, 1]) {
      for (const localIrradiance of [0.4, 1, 1.5]) {
        const state = {
          __functions: { mix },
          localIrradiance,
          interiorGain: 1.2,
          embeddedScatter: 0.5,
          resolvedCell,
          ambientFill: 0,
          ambient: 0.7,
          dimAo: 0.82,
          localDaylight: 0.91,
        };
        const value = mix(1, localIrradiance, 0.5);
        lighting(state);
        const gain = 0.7 * 0.82 * 1.1 * 0.91;
        near(ambient(state), gain * value);
        fromCell(state);
        lighting(state);
        near(ambient(state), gain * mix(value, 1, resolvedCell));
        near(state.diffuseGain, 1.1 * value);
        near(ambient({ ...state, ambient: 0 }), 0);
      }
    }
  };
  for (const bits of [
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET,
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET |
      shaderDefines.ShaderDefineExt2.CLOUD_RESOLVED_COLUMN,
  ]) {
    const src = stripComments(preprocess(rawMarch, 0, 784, 0, bits));
    verify(src);
    assert.throws(
      () =>
        verify(
          src.replace(
            "cellLight, 1.0, ambientFill",
            "cellLight, 1.0, 0.0 * ambientFill",
          ),
        ),
      assert.AssertionError,
    );
  }
});

test("subdivision rejoins the original interval and reserves the far budget", () => {
  const sampling = shader("CloudMarchSampling");
  function check(src, helpers = sampling) {
    const cloudSplitFrontStep = compileFunction(helpers, "cloudSplitFrontStep");
    const step = between(src, "var fineStepFrac =", "let fineBoundary =");
    const initial = assignments(one(step, /(var fineStepFrac = [^;]+;)/g));
    const resume = expression(one(step, /if \((splitEnd > interval)\)/g));
    // The scalar evaluator supports equality but lacks unary negation.
    const bisect = expression(
      one(step, /else if \(([\s\S]+?)\) \{/g).replace(
        "!inStormSpan",
        "(inStormSpan == false)",
      ),
    );
    const finish = assignments(
      one(step, /if \(splitEnd > interval\) \{([^}]+)\}/g),
    );
    const start = assignments(one(step, /else if [^{]+\{([^}]+)\}/g));
    const advance = (env) => {
      initial(env);
      if (resume(env)) {
        finish(env);
      } else if (bisect(env)) {
        start(env);
      }
      env.interval += env.fineStepFrac;
    };
    const base = {
      fine: true,
      high: true,
      activeFrontDeck: true,
      inStormSpan: false,
      maxIter: 80,
      guard: 7,
      stepsLeft: 64,
      splitEnd: 0,
      interval: 1.25,
      t: 220,
      steps: 64,
      requestedStep: 0.54,
      columnSunWeight: 1,
      wallSplit: false,
      transmittance: 1,
      emptyRun: 0,
    };
    function run(change, expected, end = expected) {
      const env = { ...base, ...change };
      env.__functions = {
        highPrecisionEnabled: () => env.high,
        cloudSplitFrontStep,
      };
      advance(env);
      near(env.interval, base.interval + expected);
      if (end !== expected) {
        near(env.splitEnd, base.interval + end);
        env.guard++;
        // The second half must survive even a range or budget change.
        env.t = 16100;
        env.transmittance = 0.1;
        env.emptyRun = 2;
        env.requestedStep = 0.48;
        advance(env);
        near(env.interval, base.interval + end);
      }
      near(env.splitEnd, 0);
    }
    run({}, 0.27, 0.54);
    run({ steps: 24 }, 0.27, 0.54);
    for (const t of [320, 479, 480, 720, 1439, 1440, 4000, 8300, 15999]) {
      run({ t }, 0.27, 0.54);
      run({ t, steps: 48 }, 0.54);
      run({ t, guard: 8 }, 0.54);
      run({ t, inStormSpan: true }, 0.54);
    }
    // A visible wall still gets both halves on the first empty step.
    // Inside the near field, even a dense pocket keeps its resolution.
    run({ t: 1439, transmittance: 0.1, emptyRun: 2 }, 0.27, 0.54);
    for (const t of [1440, 4200, 15999]) {
      run({ t, transmittance: 0.65, emptyRun: 1 }, 0.27, 0.54);
      run({ t, transmittance: 0.649 }, 0.54);
      run({ t, emptyRun: 2 }, 0.54);
      run({ t, emptyRun: 3, transmittance: 0.1 }, 0.54);
    }
    run({ t: 16000 }, 0.54);
    run({ t: 5000, requestedStep: 0.27 }, 0.27);
    run({ t: 5000, steps: 63 }, 0.54);
    run({ requestedStep: 0.32 }, 0.16, 0.32);
    run({ requestedStep: 0.18 }, 0.18);
    // The first two samples together cover exactly the previous first
    // interval. A ray entering from outside keeps its original spacing.
    run({ t: 0, requestedStep: 0.18 }, 0.09, 0.18);
    for (const change of [
      { t: 0.01 },
      { steps: 63 },
      { high: false },
      { columnSunWeight: 0 },
      { inStormSpan: true },
      { activeFrontDeck: false },
      { guard: 8 },
    ]) {
      run({ t: 0, requestedStep: 0.18, ...change }, 0.18);
    }
    run({ guard: 8 }, 0.54);
    run({ guard: 9 }, 1);
    run({ fine: false }, 1);
    for (const change of [
      { t: 320, steps: 48 },
      { high: false },
      { activeFrontDeck: false },
      { inStormSpan: true },
      { columnSunWeight: 0 },
    ]) {
      run(change, 0.54);
    }
  }
  check(march);
  assert.throws(() =>
    check(march.replace("splitEnd - interval;", "requestedStep;")),
  );
  assert.throws(() => check(march.replace("stepsLeft + 9", "stepsLeft + 8")));
  assert.throws(() =>
    check(
      march.replace("cloudSplitFrontStep(", "false && cloudSplitFrontStep("),
    ),
  );
  assert.throws(
    () => check(march, sampling.replace("t == 0.0", "false && t == 0.0")),
    assert.AssertionError,
  );
  for (const inert of [
    "true",
    "false",
    "emptyRun < 2",
    "transmittance >= 0.65",
  ]) {
    assert.throws(
      () =>
        check(
          march,
          sampling.replace("transmittance >= 0.65 && emptyRun < 2", inert),
        ),
      assert.AssertionError,
    );
  }
  assert.throws(
    () =>
      check(
        march,
        sampling.replace(
          "steps >= 64 && t < 16000.0",
          "false && steps >= 64 && t < 16000.0",
        ),
      ),
    assert.AssertionError,
  );
  assert.throws(
    () => check(march, sampling.replace("t < 16000.0", "t < 1440.0")),
    assert.AssertionError,
  );
});

test("subdivision keeps the powder scattering distance in resolved cells", () => {
  function check(src) {
    const apply = assignments(
      [
        one(src, /(let halfInterval = [^;]+;)/g),
        one(src, /(var powderSpan = [^;]+;)/g),
        one(src, /(powderSpan = mix[^;]+;)/g),
        one(src, /(let nubisPowderDarken = [^;]+;)/g),
      ].join("\n"),
    );
    for (const resolvedCell of [0, 0.5, 1]) {
      for (const [curFineStep, wallSplit] of [
        [25, false],
        [50, false],
        [100, false],
        [55, true],
        [64, true],
      ]) {
        const env = {
          resolvedCell,
          curFineStep,
          wallSplit,
          density: 0.22,
          __functions: { mix, exp: Math.exp },
        };
        apply(env);
        const span = wallSplit ? 95 : mix(curFineStep, 95, resolvedCell);
        near(
          env.nubisPowderDarken,
          1 - 0.36 * Math.exp(-env.density * span * 0.055),
        );
      }
    }
  }
  check(march);
  assert.throws(() =>
    check(march.replace("density * powderSpan", "density * curFineStep")),
  );
  assert.throws(() =>
    check(march.replace("1.0, wallSplit)", "1.0, false && wallSplit)")),
  );
});

test("the eye path attenuates the near solar difference once", () => {
  const verify = (src) => {
    const apply = assignments(
      [
        one(src, /(let footprint = [^;]+;)/g),
        one(src, /(let throughStep = [^;]+;)/g),
        one(src, /(localIrradiance = mix[^;]+;)/g),
        one(src, /(let cellLight = [^;]+;)/g),
        one(src, /(let sampleWeight = [^;]+;)/g),
      ].join("\n"),
    );
    function check(centre, visible, influence = 1, embeddedScatter = 1) {
      for (const response of [0.5, 1, 1.5]) {
        for (const transmittance of [0, 0.1, 0.5, 0.9, 1]) {
          for (const sampleTransmittance of [0, 0.1, 0.5, 0.9, 1]) {
            const env = {
              __functions: { mix },
              transmittance,
              response,
              centre,
              halfInterval: 95,
              influence,
              embeddedScatter,
              sampleTransmittance,
              bankContrast: 1,
            };
            apply(env);
            const front = mix(1, response, visible);
            const rear = mix(1, response, visible * sampleTransmittance);
            const mean = (front + rear) / 2;
            near(env.cellLight, mean);
            near(
              env.cellLight * env.sampleWeight,
              mean * transmittance * (1 - sampleTransmittance),
            );
          }
        }
      }
    }
    check(95, 1);
    check(47.5, 0.5);
    check(0, 0);
    check(95, 0, 0);
    check(95, 0, 1, 0);
    check(95, 0.25, 0.5, 0.5);
  };
  verify(march);
  const double = march.replace(
    "influence * footprint",
    "influence * transmittance * footprint",
  );
  const frontOnly = march.replace("* throughStep);", "* 1.0);");
  assert.throws(() => verify(double), assert.AssertionError);
  assert.throws(() => verify(frontOnly), assert.AssertionError);
});

test("the same geographic group drives billows and ridge light from the grid through orbit", async () => {
  const { runtime, vec4 } =
    await import("../../../../../Tools/visual-regression/cloud-spatial-proxy-consumer-wgsl-eval.mjs");
  function verify(src, light) {
    const projected = expression(one(light, /projected\[tap\] = ([^;]+);/g));
    const block = between(src, "let sculptedShape = clamp(", "\n}");
    const body = block.slice(block.indexOf(";") + 1);
    const run = (
      level,
      sample,
      offset = 0,
      resolved = 0.64,
      shift = 0.5,
      layerDepth = 9000,
      warpMip = 0,
    ) => {
      const reads = [];
      const env = {
        noise: 1,
        noiseSampler: 2,
        column: vec(4 + offset, 0, 0),
        layerDepth,
        domains: { warp: vec(-1, 0, 0) },
        warp: vec(warpMip > 0 ? 0.2 : shift, 0.5, 0.5),
        mip: vec(warpMip, level, 0),
        baseShape: 0.23,
        sculptedShape: resolved,
        s1: vec(0, 0, 0.78),
        __functions: {
          cloudDensityCoordinatesFromWorldNoise: (column, size) => ({
            shape: vec(column.x * size, 0, 0),
          }),
          textureSampleLevel: (tex, sampler, pos, lod) => {
            assert.equal(tex, 1);
            assert.equal(sampler, 2);
            reads.push([pos.x, lod]);
            if (pos.x === -1) {
              return vec4(shift, 0.5, 0.5, 1);
            }
            return vec4(sample, 0, 0, 1);
          },
        },
      };
      const f = runtime(`fn evaluateBank() -> vec4<f32> {${body}}`, env, [
        "evaluateBank",
      ]);
      const shape = f.evaluateBank();
      near(shape.y, 0.23);
      near(shape.z, 0.78);
      return { shape, reads, relief: projected({ shape }) };
    };
    // Compare two groups with identical local billows, then two billows in
    // one group. Isolate distance filtering by holding the sample values fixed.
    const contrast = (level) =>
      run(level, 0.6, 0, 0.431).shape.x - run(level, 0.26, 0, 0.431).shape.x;
    const detail = (level) =>
      run(level, 0.48, 0, 0.7).shape.x - run(level, 0.48, 0, 0.2).shape.x;
    assert.ok(contrast(0) > 0.15, "the resolved grid carries the parent group");
    assert.ok(detail(0) > 0.18, "preserve billows within a group");
    const grid = run(0, 0.6);
    const shallow = run(0, 0.6, 0, 0.64, 0.5, 1290);
    near(shallow.shape.x, 0.64);
    near(shallow.shape.w, 0.5);
    assert.deepEqual(shallow.reads, []);
    const partial = run(0, 0.6, 0, 0.64, 0.5, 3000);
    assert.ok(
      partial.shape.x < grid.shape.x && partial.shape.x > shallow.shape.x,
    );
    const filtered = run(2.65, 0.6, 0, 0.64, 0.5, 9000, 1);
    assert.deepEqual(filtered.reads, [[-1, 0], ...grid.reads]);
    near(filtered.shape.w, grid.shape.w);
    assert.ok(
      grid.shape.w > run(0, 0.26).shape.w,
      "ridge light follows its parent",
    );
    assert.deepEqual(grid.reads, [[0.4, 0]]);
    let previous = detail(0);
    for (let i = 1; i <= 65; i++) {
      const level = i * 0.06;
      near(contrast(level), contrast(0));
      near(run(level, 0.6).shape.w, grid.shape.w);
      const current = detail(level);
      assert.ok(
        previous - current <= 0.012 && current <= previous + 1e-6,
        "billow contribution changes gradually across adjacent footprints",
      );
      previous = current;
    }
    const phase = (shift) => run(2, 0.48, 0, 0.64, shift).reads[0][0];
    const bend = phase(0.75) - phase(0.25);
    assert.ok(bend > 0.005 && bend < 0.02);
    assert.ok(previous > 0.04 && previous < detail(0) * 0.4);
    const spread = expression(one(src, /let spread = ([^;]+);/g));
    const edge = expression(one(src, /let edge = ([^;]+);/g));
    const gate = (level) => {
      const env = { mip: vec(0, level, 0), covThreshold: 0.37 };
      return [spread(env), edge(env)];
    };
    let last = gate(0);
    near(last[0], 0);
    near(last[1], 0.59);
    for (let i = 1; i <= 60; i++) {
      const next = gate(i * 0.06);
      for (const [j, value] of next.entries()) {
        assert.ok(value >= last[j] && value - last[j] < 0.0015);
      }
      last = next;
    }
    assert.ok(last[0] > 0.01 && last[0] < 0.05);
    assert.ok(last[1] > 0.62 && last[1] < 0.65);
    near(edge({ covThreshold: 0.88, mip: vec(0, 4, 0) }), 0.98);
    const lightCell = run(2.65, 0.7),
      darkCell = run(2.65, 0.2);
    assert.deepEqual(lightCell.reads, [[0.4, 0]]);
    const moved = run(5, 0.7, 2).reads;
    assert.equal(moved.length, 1);
    near(moved[0][0], 0.6);
    near(moved[0][1], 5 + Math.log2(0.1));
    assert.ok(lightCell.shape.x > darkCell.shape.x);
    near(run(0, 0.431, 0, 0.431, 0.431).shape.x, 0.431);
    for (const { shape, relief } of [lightCell, darkCell]) {
      near(relief, 0.48 * shape.x + 0.68 * shape.w);
      assert.ok(shape.x > 0 && shape.x < 1);
    }
  }
  verify(profile, transport);
  assert.throws(
    () =>
      verify(
        profile.replace("mix(warp.r, bank, developed)", "warp.r"),
        transport,
      ),
    assert.AssertionError,
  );
  assert.throws(
    () =>
      verify(
        profile.replace("if (mip.x > 0.0)", "if (false && mip.x > 0.0)"),
        transport,
      ),
    assert.AssertionError,
  );
  assert.throws(
    () =>
      verify(
        profile.replace(
          "if (developed <= 0.0)",
          "if (false && developed <= 0.0)",
        ),
        transport,
      ),
    assert.AssertionError,
  );
  const rapid = profile.replace(
    "smoothstep(0.0, 3.1, mip.y)",
    "smoothstep(0.5, 1.05, mip.y)",
  );
  assert.throws(
    () => verify(rapid, transport),
    /billow contribution changes gradually/,
  );
  assert.throws(
    () =>
      verify(
        profile.replace("bank + (sculptedShape", "0.431 + (sculptedShape"),
        transport,
      ),
    /parent group/,
  );
  assert.throws(
    () =>
      verify(
        profile.replace("sculptedShape - 0.431", "0.431 - 0.431"),
        transport,
      ),
    /preserve billows/,
  );
  assert.throws(
    () =>
      verify(
        profile.replace(/let spread = [^;]+;/, "let spread = 0.0;"),
        transport,
      ),
    assert.AssertionError,
  );
  assert.throws(
    () =>
      verify(
        profile.replace(
          /let edge = [^;]+;/,
          "let edge = min(covThreshold + 0.22, 0.98);",
        ),
        transport,
      ),
    assert.AssertionError,
  );
  assert.throws(
    () => verify(profile.replace("* 0.025;", "* 0.10;"), transport),
    assert.AssertionError,
  );
  assert.throws(
    () => verify(profile, transport.replace("0.68 * shape.w", "0.0 * shape.w")),
    assert.AssertionError,
  );
});

test("a resolved distant tower shares its light footprint without blurring the near view or shallow deck", () => {
  function verify(src) {
    const apply = assignments(
      between(src, "let wall = select(", "var localCauliFbm"),
    );
    const run = (
      sampleDistance,
      activeFrontDeck = true,
      unstamped = 1,
      precise = true,
    ) => {
      const state = {
        __functions: { mix, highPrecisionEnabled: () => precise },
        sampleDistance,
        macroSample: { detailMipLevel: 0.35 },
        towerWeight: 0.8,
        activeFrontDeck,
        unstamped,
      };
      apply(state);
      return state;
    };
    near(run(1500).turretMip, 0);
    near(run(8200).turretMip, Math.log2(8200 * 0.00048));
    near(run(50000).turretMip, 3.5);
    near(run(8200).wallWeight, 0.8);
    // The view and both solar taps read this shared mip. Retain the pixel
    // footprint up close and bound the additional erosion filter at range.
    near(run(1500).macroSample.detailMipLevel, 0.35);
    near(run(3125).macroSample.detailMipLevel, 1.5 * Math.log2(1.5));
    near(run(8200).macroSample.detailMipLevel, 2.75);
    near(run(50000).macroSample.detailMipLevel, 2.75);
    const facing = assignments(
      one(src, /(cauliDomeFacing = 0\.5 \+ columnWeight[^;]+;)/g),
    );
    const slope = (distance, delta) => {
      const cell = Object.assign(run(distance), {
        columnWeight: 1,
        relief: 1,
        localCauliFbm: 0.5,
        fbm0: 0.5 - delta,
      });
      facing(cell);
      return cell.cauliDomeFacing;
    };
    near(slope(1500, 0.1), 0.5 + 0.1 * mix(4.2, 2.1, 0.8));
    near(slope(8200, 0.1), 0.5 + 0.1 * mix(4.2, 2.1, 0.2));
    near(slope(8200, -0.2), 0);
    near(slope(8200, 0.2), 1);
    for (const s of [
      run(8200, false),
      run(8200, true, 0),
      run(8200, true, 1, false),
    ]) {
      near(s.turretMip, 0);
      near(s.wallWeight, 0);
      near(s.macroSample.detailMipLevel, 0.35);
    }
  }
  for (const bits of [
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET,
    shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      shaderDefines.ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      shaderDefines.ShaderDefineExt2.CLOUD_SINGLE_PLANET |
      shaderDefines.ShaderDefineExt2.CLOUD_RESOLVED_COLUMN,
  ]) {
    const src = stripComments(preprocess(rawMarch, 0, 784, 0, bits));
    verify(src);
    assert.throws(
      () =>
        verify(
          src.replace(
            "0.0, unstamped, activeFrontDeck",
            "0.0, unstamped, false && activeFrontDeck",
          ),
        ),
      assert.AssertionError,
    );
    assert.throws(
      () =>
        verify(
          src.replace(
            "wall * min(1.5 * turretMip",
            "0.0 * min(1.5 * turretMip",
          ),
        ),
      assert.AssertionError,
    );
    assert.throws(
      () => verify(src.replace("0.75 * min(turretMip", "0.0 * min(turretMip")),
      assert.AssertionError,
    );
  }
});

test("dense cells soften the same facing change in shadow, bounce and tint", () => {
  const evaluateCell = (body, light) => {
    const helpers = { mix };
    helpers.cloudLobeOcclusion = compileFunction(light, "cloudLobeOcclusion", {
      __functions: helpers,
    });
    const apply = assignments(
      [
        between(body, "let halfInterval =", "let localFill = scatteredCell"),
        one(body, /(let localFill = [^;]*clipmapSample\.density[^;]*;)/g),
        one(body, /(let slopeOcc0 = [^;]+;)/g),
        one(body, /(let reliefWeight = [^;]+;)/g),
        one(body, /(cauliLobeRelief = mix[^;]+;)/g),
        one(body, /(frontLobeContrast = reliefWeight[^;]+;)/g),
      ].join("\n"),
    );
    return (
      density,
      resolvedCell,
      slope,
      column,
      facing = 0.25,
      transmittance = 0,
      t = 95,
    ) => {
      const env = {
        __functions: helpers,
        resolvedCell,
        transmittance,
        t,
        curFineStep: 95,
        clipmapSample: { density },
        surfaceWeight: 1,
        wallWeight: 0,
        localCauliFbm: 0.44,
        fbm0: 0.44 + slope,
        dClip1: column,
        cauliDomeFacing: facing,
        relief: 0.6,
      };
      apply(env);
      return [env.slopeOcc0, env.cauliLobeRelief, env.frontLobeContrast];
    };
  };
  const sample = evaluateCell(march, transport);
  const check = (run) => {
    const open = run(0.0, 1, 0.25, 0);
    const dense = run(0.6, 1, 0.25, 0);
    near(open[0], 1);
    near(open[1], 0.6);
    near(open[2], -0.11);
    assert.ok(dense[0] > 0 && dense[0] < open[0]);
    assert.ok(dense[1] > open[1] && dense[1] < 1);
    assert.ok(dense[2] > open[2] && dense[2] < 0);
    assert.ok(run(0.6, 1, 0.25, 1)[0] > dense[0]);
    assert.ok(run(0.6, 1, -0.25, 0)[0] < dense[0]);
    // A sun-facing sample keeps its direct bounce and carries no flank shadow.
    const exposed = run(0.6, 1, -0.25, 1, 1);
    near(exposed[0], 0);
    near(exposed[1], 0.6);
    near(exposed[2], 0.22);
  };
  check(sample);
  const inert = evaluateCell(
    march.replace(
      "localFill = scatteredCell *",
      "localFill = scatteredCell * 0.0 *",
    ),
    transport,
  );
  assert.throws(() => check(inert), assert.AssertionError);
  for (const slope of [-0.25, 0.05, 0.25]) {
    for (const column of [0, 0.33, 1]) {
      const base = sample(0.6, 0, slope, column);
      const lit = sample(0.6, 1, slope, column);
      const half = sample(0.25, 1, slope, column);
      const partial = sample(0.6, 0.5, slope, column);
      const first = sample(0.6, 1, slope, column, 0.25, 1);
      const behind = sample(0.6, 1, slope, column, 0.25, 0.5);
      const nearby = sample(0.6, 1, slope, column, 0.25, 1, 0);
      near(base[0], Math.max(0, Math.min(1, 5.4 * slope)));
      assert.ok(lit[0] >= 0 && lit[0] <= 1);
      for (let i = 0; i < 3; ++i) {
        near(first[i], base[i]);
        near(behind[i], half[i]);
        near(nearby[i], half[i]);
        near(half[i], (base[i] + lit[i]) / 2);
        near(partial[i], half[i]);
      }
    }
  }
});

test("the wind-filtered base recesses into the layer in sky and water", () => {
  const shared = shader("CloudCachedColumn");
  const fieldSource = stripComments(
    preprocess(
      readFileSync(
        new URL(
          "../../../Source/Shaders/WebGPU/Environment/CloudFieldAndStamps.wgsl",
          import.meta.url,
        ),
        "utf8",
      ),
      0,
      0,
      0,
      shaderDefines.ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP,
    ),
  );
  const oceanSource = readFileSync(
    new URL(
      "../../../Source/Renderer/WebGPU/WebGPUOceanReflectionProbe.ts",
      import.meta.url,
    ),
    "utf8",
  );
  const gate = compileFunction(shared, "cloudBaseMass", {
    __functions: { mix },
  });
  const inSky = (source, multiple = false) =>
    compileFunction(source, "cloudColumnAtOffset", {
      cloud: { cloudLayerBottom: 9600, cloudLayerTop: 12200 },
      __functions: {
        cloudBaseMass: gate,
        cloudUncarvedColumn: (point) => point,
        multiDeckEnabled: () => multiple,
        CloudClipmapSample: (density, weight, detailMask, wispiness) => ({
          density,
          weight,
          detailMask,
          wispiness,
        }),
      },
    });
  const inWater = (source) =>
    assignments(
      between(
        source,
        "let column = cloudReadCachedColumn(hit, shellAlt, cfg.grid, cloudAtlas3D, repeatSampler);",
        "accDensity += mass;",
      )
        .split("repeatSampler);")
        .at(-1),
    );
  const sample = (mask, density = 0.8) => ({
    density,
    weight: 0.65,
    detailMask: mask,
    wispiness: 0.4,
  });
  function check(sky, water) {
    const measure = (c, altitude, multiple = false) => {
      const env = {
        column: c,
        shellAlt: altitude,
        __functions: { cloudBaseMass: gate },
        cfg: {
          deckAndDims: { x: 9600, y: 12200 },
          lightControl: { z: Number(multiple) },
        },
      };
      water(env);
      return env.mass / (0.275 * c.weight);
    };
    let total = 0;
    for (const mask of [0.55, 0.645, 0.71, 0.76, 0.84, 0.95]) {
      const c = sample(mask);
      let last = 0;
      for (let h = 9600; h <= 10200; h += 10) {
        const cell = sky(c, h, 0);
        assert.ok(cell.density >= last && cell.density <= c.density);
        assert.deepEqual({ ...cell, density: c.density }, c);
        near(cell.density, measure(c, h));
        near(measure(c, h, true), c.density);
        last = cell.density;
      }
      near(last, c.density);
      near(sky(sample(mask, 0), 9800, 0).density, 0);
      near(sky(c, 8200, 0).density, c.density);
      near(sky(c, 11700, 0).density, c.density);
      total += sky(c, 9800, 0).density;
    }
    assert.ok(total > 0 && total < 4.8);
    assert.ok(
      sky(sample(0.6), 9800, 0).density >
        sky(sample(0.84), 9800, 0).density + 0.4,
    );
    near(gate(0.8, 0.8, 860, 860, 860), 0.8);
    near(gate(0.8, 0.8, 1200, 860, 2150), 0.8);
    near(gate(0.8, 0.8, 2000, 1350, 10800), 0.8);
  }
  assert.deepEqual(
    inSky(fieldSource, true)(sample(0.83), 9660, 0),
    sample(0.83),
  );
  check(inSky(fieldSource), inWater(oceanSource));
  assert.throws(() =>
    check(
      inSky(fieldSource.replace("column.weight > 0.0", "false")),
      inWater(oceanSource),
    ),
  );
  assert.throws(() =>
    check(
      inSky(fieldSource),
      inWater(oceanSource.replace("cfg.lightControl.z > 0.5", "true")),
    ),
  );
});

test("a grazing ray resumes only beyond the lower shell and before scene depth", () => {
  const probe = (source) => {
    const resume = compileFunction(source, "cloudHasReturnInterval", {
      __functions: { multiDeckEnabled: () => false },
    });
    // Intersections in metres for a 9,830 m camera looking just below horizontal.
    const inner = vec2(22000, 131000);
    assert.equal(resume(inner, 22000, 180000), true);
    assert.equal(resume(inner, 22000, 131001), true);
    assert.equal(resume(inner, 22000, 131000), false);
    assert.equal(resume(inner, 22000, 81000), false);
    assert.equal(resume(inner, 15000, 180000), false);
    assert.equal(resume(vec2(-1, -1), 22000, 180000), false);
    assert.equal(resume(vec2(-10, 22000), 22000, 180000), false);
    assert.equal(resume(inner, 180000, 180000), false);
    assert.equal(resume(vec2(22000, 22000), 22000, 180000), false);
  };
  probe(march);
  const stacked = compileFunction(march, "cloudHasReturnInterval", {
    __functions: { multiDeckEnabled: () => true },
  });
  assert.equal(stacked(vec2(22000, 131000), 22000, 180000), false);
  const weight = compileFunction(march, "cloudBankContrast", {
    CLOUD_AERIAL_MAX: 0.85,
    __functions: { exp: Math.exp },
  });
  near(weight(0), 1);
  near(weight(0.8), 1);
  near(weight(-Math.log(0.15)), 1);
  near(weight(-Math.log(0.075)), 0.5);
  assert.ok(weight(12) < 0.00005);
  const integrate = expression(one(march, /let sampleWeight = ([^;]+);/g));
  const finish = expression(
    one(march, /transmittance = (mix\(beforeGap,[^;]+\));/g),
  );
  for (const bankContrast of [0, 0.03, 0.35, 1]) {
    const beforeGap = 0.65;
    let transmittance = beforeGap;
    let opacity = 1 - beforeGap;
    for (const sampleTransmittance of [0.92, 0.42, 0.16]) {
      opacity += integrate({
        sampleTransmittance,
        transmittance,
        bankContrast,
      });
      transmittance *= sampleTransmittance;
    }
    const through = finish({
      transmittance,
      beforeGap,
      bankContrast,
      __functions: { mix },
    });
    near(opacity, 1 - through);
    near(through, beforeGap - bankContrast * (beforeGap - transmittance));
  }
  assert.throws(() => probe(march.replace("inner.y < limit", "true")));
  const loop = between(march, "if (t >= tEnd)", "guard = guard + 1;");
  assert.match(loop, /cloudHasReturnInterval\(tInner, tEnd, rayLimit\)/);
  assert.match(loop, /ground\.y > 0\.0/);
  // A layer already using spectral transmittance has no heuristic cap.
  assert.match(
    loop,
    /let cappedAir = \(u32\(cloud\.qualityFlags\) & QF_AERIAL_LUT\) == 0u;/,
  );
  const eligible = expression(one(loop, /if \((sky && [^)]*)\) \{/g));
  for (const sky of [false, true]) {
    for (const cappedAir of [false, true]) {
      for (const aerialStrength of [0, 1]) {
        assert.equal(
          eligible({ sky, cappedAir, cloud: { aerialStrength } }),
          sky && cappedAir && aerialStrength > 0,
        );
      }
    }
  }
  // Preserve the selected interval family on both sides of the gap.
  assert.doesNotMatch(loop, /\b(growthExponent|effectiveSteps)\s*[*+/-]?=/);
  assert.match(loop, /tStart = tInner\.y;\s*tEnd = rayLimit;/);
  assert.match(loop, /tProcessed = t;/);
  assert.doesNotMatch(
    loop,
    /\b(transmittance|guard|weightedColor|visibleDistanceSum)\s*=/,
  );
  assert.match(
    march,
    /cloudResolveDeck\(\s*rayOrigin, rayDir, sunDir, firstEntry, tEnd/,
  );
});
