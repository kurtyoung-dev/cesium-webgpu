// @purpose Pins numeric equality of actual realized-preview density and ordinary packed weather-OFF density.
import assert from "node:assert/strict";
import test from "node:test";
import {
  prepareNumeric,
  numericWitness,
  observations,
} from "./numeric-support.mjs";
const p = await prepareNumeric();
function equalOracle(text = p.on, options = {}, sample = {}) {
  const a = observations(numericWitness(p, p.off, options), sample),
    b = observations(numericWitness(p, text, options), sample);
  assert.deepEqual(
    b,
    a,
    "actual macro/base/full world and relative shadow-density routes retain f32 values and texture calls",
  );
  return b;
}
test("actual baked planet RTE known-OFF preview density preserves outputs, coordinates, mips and external texture boundary", () => {
  let cases = 0,
    nonzero = 0;
  for (const puff of [0.15, 0.45, 1.25])
    for (const time of [0, 23, 65536.125])
      for (const height of [-0.01, 0, 0.37, 1, 1.01])
        for (const footprint of [0, 125, 50000]) {
          const value = equalOracle(
            p.on,
            { puff, time },
            { height, footprint },
          );
          cases++;
          if (value.density > 0) nonzero++;
        }
  assert.equal(cases, 135);
  assert(nonzero > 0, "nondegenerate occupied density cases");
  equalOracle(p.on, { clear: true });
  equalOracle(
    p.on,
    { erosion: 0, coverage: 0.9 },
    { relative: [-1000.125, 0, 32.5], height: 0.75 },
  );
});
test("actual density-erasure mutant fails the same numeric equality oracle", () => {
  const needle = "return cloudDensityFromMacro(macroSample, heightFraction);";
  assert.equal(p.on.split(needle).length, 2, "one actual full-density return");
  const mutant = p.on.replace(needle, "return 0.0;");
  assert.throws(() => equalOracle(mutant), { name: "AssertionError" });
});
test("actual phase-zero mutant fails texture-coordinate equality without faking density functions", () => {
  const needle = "cloudDensityCoordinatesAtRelative(relativePos)";
  assert(
    p.on.includes(needle),
    "actual relative density coordinate call exists",
  );
  const mutant = p.on.replace(
    needle,
    "cloudDensityCoordinatesAtRelative(vec3<f32>(0.0))",
  );
  assert.throws(() => equalOracle(mutant), { name: "AssertionError" });
});

// Actual full shadow entry executes its real shell intersections, midpoint loop,
// RTE height and density wrappers. Only GPU texture resource sampling is external.
test("fullmarch-shadow: actual full cloudShadowMain preserves six occupied column integrals and texture traces", () => {
  const rows = [];
  for (const steps of [2, 4, 8])
    for (const yOffset of [0, 25]) {
      const run = (text) => {
        const w = numericWitness(p, text),
          { cloud, vec, vec4 } = w;
        cloud.encodedCameraHigh = vec(6386000, 0, 0);
        cloud.encodedCameraLow = vec(137, 0.125, -0.125);
        cloud.cameraPosition = vec(6386137, 0.125, -0.125);
        cloud.cameraGeodeticHeight = Math.fround(8000);
        const data = new Float32Array(196),
          h = cloud.encodedCameraHigh,
          l = cloud.encodedCameraLow;
        p.domain.writeCloudDensityAdvectedOriginPhases(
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
        p.domain.writeCloudMorphologyOriginHighLow(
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
        w.g.cloudShadow = {
          sunViewInvVpRelativeToEye: {
            __mat4: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, yOffset, 0, 1],
          },
          sunDirAndSteps: vec4(1, 0.02, 0, steps),
        };
        // The unit orthographic inverse above spans two units over a
        // 512-square map. Screen y and NDC y run in opposite directions.
        const footprint = (column, x, y) => {
          assert.deepEqual(column, vec(0, yOffset, 0));
          return vec(x, y, 0);
        };
        w.g.__functions.dpdx = (column) => footprint(column, 2 / 512, 0);
        w.g.__functions.dpdy = (column) => footprint(column, 0, -2 / 512);
        const result = w.f.cloudShadowMain({ uv: w.vec2(0.5, 0.5) });
        assert(
          Number.isFinite(result) && result > 0 && result < 8000,
          "occupied finite unsaturated actual shadow integral",
        );
        assert(w.trace.length > 0, "actual shadow reads density textures");
        return { result, trace: w.trace };
      };
      const off = run(p.off),
        on = run(p.on);
      assert.deepEqual(
        on,
        off,
        "actual shadow entry preserves output and every texture sample/mip",
      );
      rows.push(on.result);
    }
  assert.equal(rows.length, 6);
  assert(
    new Set(rows).size > 1,
    "different midpoint budgets produce distinct occupied integrals",
  );
});

test("actual selected family eliminates runtime realization queries and an inert real preprocessor fails the work predicate", async () => {
  const { kit, gpu, source, previewHi, family } = await import("./support.mjs");
  const work = (text) => {
    const w = numericWitness(p, text);
    observations(w);
    assert.equal(
      w.queries.length,
      0,
      "selected density graph has no runtime planet/RTE query",
    );
  };
  const ordinary = numericWitness(p, p.off);
  observations(ordinary);
  assert(ordinary.queries.length > 0);
  work(p.on);
  const bad = kit.makeEngine({
    mutations: {
      [gpu + "WebGPUShaderPreprocessor.ts"]: (s) =>
        s.replace(
          "const extBit = resolveDefineBitExt(flag);",
          'const extBit = flag === "CLOUD_REALIZED_PREVIEW" ? 0 : resolveDefineBitExt(flag);',
        ),
    },
  });
  const text = bad.preprocess(source, 0, previewHi, family);
  assert.equal(
    text,
    p.off,
    "actual inert preprocessor falls back to ordinary body",
  );
  assert.throws(() => work(text), assert.AssertionError);
});

test("fullmarch96: loop interpreter honors break continue return and bounded failure", () => {
  const g = { __round: Math.fround, __functions: {} };
  const code =
    "fn semantics() -> f32 { var n = 0.0; loop { n += 1.0; if (n < 2.0) { continue; } if (n > 3.0) { break; } } return n; }\nfn early() -> f32 { loop { return 7.0; } }\nfn infinite() -> f32 { loop { } }";
  const f = p.rt.runtime(code, g, ["semantics", "early", "infinite"]);
  assert.equal(f.semantics(), 4);
  assert.equal(f.early(), 7);
  assert.throws(() => f.infinite(), /exceeded4096/);
});
function marchRay(
  text,
  {
    height = 1000,
    tangent = 0,
    sun = [1, 0.2, 0.1],
    moon = 0,
    moonUp = 1,
    absorption = 0.0001,
    coverage = 0.55,
  } = {},
) {
  const w = numericWitness(p, text, { coverage }),
    { cloud, vec, vec2 } = w;
  Object.assign(cloud, {
    encodedCameraHigh: vec(6378000 + height, 0, 0),
    encodedCameraLow: vec(137, 0.125, -0.125),
    cameraPosition: vec(6378137 + height, 0.125, -0.125),
    cameraGeodeticHeight: height,
    maxSteps: 96,
    marchStepGrowth: 1.01,
    maxRayDistance: 0,
    sunDirection: vec(...sun),
    moonDirection: vec(moonUp, 0, 0),
    moonStrength: moon,
    sunIntensity: 1,
    cloudBaseColor: vec(0.4, 0.45, 0.5),
    cloudTopColor: vec(0.9, 0.95, 1),
    skyAmbientColor: vec(0.3, 0.4, 0.5),
    groundAmbientColor: vec(0.15, 0.1, 0.05),
    ambientIntensity: 1,
    ambientFloor: 0.01,
    exposure: 1,
    powderStrength: 0.5,
    silverLiningIntensity: 0.1,
    absorptionCoeff: absorption,
    resolution: vec2(1920, 1080),
    nearPlane: 1,
    farPlane: 1e7,
    aerialStrength: 0,
    inverseProjection: {
      __mat4: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
    inverseView: {
      __mat4: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  });
  const data = new Float32Array(196),
    h = cloud.encodedCameraHigh,
    l = cloud.encodedCameraLow;
  p.domain.writeCloudDensityAdvectedOriginPhases(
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
  p.domain.writeCloudMorphologyOriginHighLow(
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
  const norm = Math.hypot(1, tangent),
    ray = vec(
      Math.fround((height > 4900 ? -1 : 1) / norm),
      Math.fround(tangent / norm),
      0,
    );
  const result = w.f.marchDeck(
    cloud.cameraPosition,
    ray,
    1,
    cloud.cloudLayerBottom,
    cloud.cloudLayerTop,
    2,
    vec(-h.x, -h.y, -h.z),
    vec(-l.x, -l.y, -l.z),
    Math.fround(0.125),
  );
  assert(
    Number.isFinite(result.alpha) && result.alpha > 0 && result.alpha < 1,
    "occupied nontrivial actual march opacity",
  );
  assert(
    w.laneValues(result.hazed).every(Number.isFinite),
    "finite actual full-march radiance",
  );
  assert(
    w.laneValues(result.hazed).some((x) => x > 0),
    "nonzero actual full-march radiance",
  );
  assert(w.trace.length > 0, "actual march executes density texture reads");
  return { result, trace: w.trace };
}

test("fullmarch96: actual full marchDeck preserves two occupied 96-step RTE rays and texture traces", () => {
  for (const tangent of [0, 0.025]) {
    assert.deepEqual(
      marchRay(p.on, { tangent }),
      marchRay(p.off, { tangent }),
      "actual full 96-step march result and texture samples unchanged",
    );
  }
});

const night = [-1, 0, 0];
const dusk = [0.03, 1, 0];
const radius = 6378137 + 1000;
const grazing = {
  height: 80000,
  tangent: radius / Math.sqrt((6378137 + 80000) ** 2 - radius ** 2),
  absorption: 0.000003,
};
for (const [scene, options] of [
  ["grazing return bank", grazing],
  ["thin orbital cover", { height: 80000, coverage: 0.34 }],
  ["moonlight", { sun: night, moon: 0.05 }],
  ["sunset", { sun: dusk }],
  ["transition", { height: 55000, tangent: 0.025 }],
  ["orbital day", { height: 80000 }],
  ["orbital twilight", { height: 80000, sun: dusk }],
  ["orbital night", { height: 80000, sun: night, moon: 0.05 }],
]) {
  test("fullmarch: weather-off preview matches " + scene, () => {
    const ordinary = marchRay(p.off, options);
    const preview = marchRay(p.on, options);
    assert.equal(preview.trace.length, ordinary.trace.length);
    assert.deepEqual(preview.result, ordinary.result);
    assert.deepEqual(preview.trace, ordinary.trace);
  });
}

test("fullmarch: lunar and orbital comparisons reject inert lighting, fixed steps and a lost far bank", () => {
  const moonlit = { sun: night, moon: 0.05 };
  const moonless = { sun: night, moon: 0 };
  const lunar = marchRay(p.on, moonlit).result;
  const dark = marchRay(p.on, moonless).result;
  assert.deepEqual(dark, marchRay(p.off, moonless).result);
  assert.equal(lunar.alpha, dark.alpha);
  assert(lunar.hazed.z > dark.hazed.z);

  const under = { ...moonlit, moonUp: -1 };
  const hidden = marchRay(p.on, under).result;
  assert.deepEqual(hidden, marchRay(p.off, under).result);
  assert.equal(hidden.alpha, lunar.alpha);
  assert(hidden.hazed.z > dark.hazed.z);
  assert(lunar.hazed.z > hidden.hazed.z);
  const broken = p.on.replace(
    "cloudLocalSunlight(samplePos, sunDir), sampleSunDot, orbitalBlend, sampleAltM",
    "cloudLocalSunlight(samplePos, sunDir), 1.0, orbitalBlend, sampleAltM",
  );
  assert.notEqual(broken, p.on);
  assert.deepEqual(marchRay(broken, moonlit).result, hidden);

  const forced = p.on.replace(
    "min(steps, select(8, 12, orbitalStormHero))",
    "steps",
  );
  const single = p.on.replace(
    "!cloudHasReturnInterval(tInner, tEnd, rayLimit)",
    "true",
  );
  assert.notEqual(forced, p.on);
  assert.notEqual(single, p.on);
  const orbit = { height: 80000 };
  const ordinary = marchRay(p.off, orbit);
  assert(marchRay(forced, orbit).trace.length > ordinary.trace.length);
  const near = marchRay(single, grazing);
  const both = marchRay(p.off, grazing);
  assert(near.result.alpha < both.result.alpha);
  assert(near.trace.length < both.trace.length);
});

function shadowSamples(text, family, position, translation, axis, steps = 4) {
  const w = numericWitness(p, text);
  const { cloud, vec, vec2, vec4, g } = w;
  cloud.cameraPosition = vec(...position);
  const high = position.map((value) => Math.trunc(value / 65536) * 65536);
  cloud.encodedCameraHigh = vec(...high);
  cloud.encodedCameraLow = vec(...position.map((value, i) => value - high[i]));
  cloud.deckBoundsLow = vec2(1700, 2600);
  cloud.deckBoundsMid = vec2(2100, 3500);
  cloud.deckBoundsHigh = vec2(3200, 4900);
  const sun = [0, 0, 0];
  sun[axis] = 1;
  const offset = sun.map((value) => translation * value);
  g.cloudShadow = {
    sunViewInvVpRelativeToEye: {
      __mat4: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...offset, 1],
    },
    sunDirAndSteps: vec4(...sun, steps),
  };
  const calls = [];
  function density(relative, size) {
    calls.push({ distance: [relative.x, relative.y, relative.z][axis], size });
    return 0.001;
  }
  g.__functions.dpdx = () => vec(0, 1, 0);
  g.__functions.dpdy = () => vec(0, 0, 1);
  g.__functions.cloudPopulationDensity = (relative, population, size) =>
    population === 0 ? density(relative, size) : 0;
  g.__functions.cloudDensityRelativeWithFootprint = (relative, ...args) =>
    density(relative, args.at(-1));
  if (family === "absolute") {
    g.__functions.highPrecisionEnabled = () => false;
    g.__functions.cloudDensityWithFootprint = (point, ...args) =>
      density(
        vec(
          point.x - position[0],
          point.y - position[1],
          point.z - position[2],
        ),
        args.at(-1),
      );
  }
  const depth = w.f.cloudShadowMain({ uv: vec2(0.5, 0.5) });
  return { calls, depth };
}

function checkSunwardSegment(text, family, offset, polar = false) {
  const camera = polar ? [0, 0, 6356752.5 + 8000] : [6378137 + 8000, 0, 0];
  const result = shadowSamples(text, family, camera, offset, polar ? 2 : 0);
  assert.equal(result.calls.length, 4);
  for (const [i, sample] of result.calls.entries()) {
    assert(
      Math.abs(sample.distance + 3500 + 800 * i) < 2,
      "same sunward midpoint in camera-relative metres",
    );
    assert(Math.abs(sample.size - 800) < 1, "same shell step in metres");
  }
  assert(Math.abs(result.depth - 3.2) < 0.004, "same optical depth");
}

const shadowSource = (await import("./support.mjs")).source;
const shadowBits = p.subject.registry.ShaderDefineHi;
const populations = p.subject.preprocess(
  shadowSource,
  0,
  shadowBits.CLOUD_WEATHER_POPULATIONS |
    shadowBits.CLOUD_WEATHER_VERTICAL |
    shadowBits.CLOUD_NOISE_BAKED_ONLY |
    shadowBits.CLOUD_MORPHOLOGY_BASE_ONLY,
  0,
);
for (const [family, text] of [
  ["ordinary", p.off],
  ["absolute", p.off],
  ["preview", p.on],
  ["populations", populations],
]) {
  test(`${family} shadow keeps the sunward segment when the map plane starts inside or below the cloud`, () => {
    for (const offset of [0, -5000, -7100, -132000]) {
      checkSunwardSegment(text, family, offset);
      checkSunwardSegment(text, family, offset, true);
    }
  });

  test(`${family} shadow distinguishes a missed inner shell from a missed column`, () => {
    const radius = 6378137;
    const miss = shadowSamples(text, family, [0, radius + 6000, 0], 0, 0);
    assert.deepEqual(miss, { calls: [], depth: 0 });
    const y = radius + 3200;
    const half = Math.sqrt((radius + 4900) ** 2 - y ** 2);
    for (const origin of [0, -300000, 300000]) {
      const { calls, depth } = shadowSamples(
        text,
        family,
        [0, y, 0],
        origin,
        0,
      );
      assert.equal(calls.length, 4);
      for (const [i, sample] of calls.entries()) {
        assert(Math.abs(sample.distance - half * (0.75 - 0.5 * i)) < 64);
      }
      assert(Math.abs(depth - 0.002 * half) < 0.16, "complete grazing chord");
    }
  });
}
