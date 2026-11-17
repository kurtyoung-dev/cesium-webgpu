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
test("fullmarch96: actual full marchDeck preserves two occupied 96-step RTE rays and texture traces", () => {
  const results = [];
  for (const tangent of [0, 0.025]) {
    const run = (text) => {
      const w = numericWitness(p, text),
        { cloud, vec, vec2 } = w;
      Object.assign(cloud, {
        encodedCameraHigh: vec(6379000, 0, 0),
        encodedCameraLow: vec(137, 0.125, -0.125),
        cameraPosition: vec(6379137, 0.125, -0.125),
        cameraGeodeticHeight: 1000,
        maxSteps: 96,
        marchStepGrowth: 1.01,
        maxRayDistance: 0,
        sunDirection: vec(1, 0.2, 0.1),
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
        absorptionCoeff: 0.0001,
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
        ray = vec(Math.fround(1 / norm), Math.fround(tangent / norm), 0);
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
    };
    const off = run(p.off),
      on = run(p.on);
    assert.deepEqual(
      on,
      off,
      "actual full 96-step march result and texture samples unchanged",
    );
    results.push(on.result);
  }
  assert.equal(results.length, 2);
});
