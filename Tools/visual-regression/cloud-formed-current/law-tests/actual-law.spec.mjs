// @purpose Tests the actual selected detailed formed-column law over explicit external GPU resource seams.
// @status ACTIVE
import assert from "node:assert/strict";
import test, { after } from "node:test";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { witness, vec2, vec4, laneValues } from "./law-witness.mjs";
import {
  engine,
  renderer,
  mutateOnce,
  dependencies,
  root,
} from "./source-support.mjs";
import { runtime } from "./runtime-support.mjs";
const observations = [];
const near = (a, b, e = 4e-6) =>
  assert(
    Math.abs(a - b) <= e,
    JSON.stringify({
      actual: a,
      expected: b,
      error: Math.abs(a - b),
      bound: e,
    }),
  );
const lanesNear = (a, b, e) =>
  laneValues(a).forEach((x, i) => near(x, b[i], e));
const add = (a, b) =>
  vec4(...laneValues(a).map((x, i) => x + laneValues(b)[i]));
const finite = (v) =>
  typeof v === "number"
    ? Number.isFinite(v)
    : v && typeof v === "object"
      ? Object.values(v).every(finite)
      : typeof v === "boolean";
function nodeOracle(state) {
  const actual = state.run(),
    columns = state.trace.filter(
      (x) => x.name === "cloudSpatialProxyMaterialColumn",
    );
  observations.push({
    kind: "node",
    populations: columns.map((x) => x.args[2]),
    means: columns.map((x) => x.value.density),
    moments: laneValues(actual.moments),
  });
  assert.equal(columns.length, 3);
  assert.deepEqual(
    columns.map((x) => x.args[2]),
    [0, 1, 2],
    "each independent population epoch is formed exactly once",
  );
  const means = columns.map((x) => x.value.density),
    sum = Math.fround(Math.fround(means[0] + means[1]) + means[2]);
  assert(
    means.every((x) => x > 0),
    "all three independently formed population columns contribute",
  );
  assert(
    new Set(means.map((x) => x.toFixed(5))).size >= 2,
    "heterogeneous material/profile populations differ",
  );
  lanesNear(actual.moments, [
    sum,
    Math.fround(sum * sum),
    Math.fround(Math.fround(sum * sum) * sum),
    1,
  ]);
  assert(
    Math.abs(actual.moments.y - means.reduce((s, x) => s + x * x, 0)) > 0.01,
    "population cross terms are observable",
  );
  return { actual, means, sum };
}
function columnOracle(state, count = 4) {
  const result = nodeOracle(state),
    samples = state.trace.filter((x) => x.name === "cloudDensityFromMacro");
  assert.equal(
    samples.length,
    3 * count,
    "the actual column retains requested height work",
  );
  for (let p = 0; p < 3; p++) {
    const group = samples.filter((x) => x.args[0].coordinates.population === p);
    assert.equal(group.length, count);
    const sum = group.reduce((a, x) => Math.fround(a + x.value), 0),
      expected = Math.fround(sum * Math.fround(1 / count));
    near(result.means[p], expected, 0);
  }
  return result;
}
test("actual macro/material/DFM/column/node chain executes all requested population samples", () => {
  const w = witness(),
    { actual } = nodeOracle(w);
  for (const n of [
    "cloudPopulationMacro",
    "cloudMacroSampleAt",
    "cloudDensityFromMacro",
    "cloudWeatherMaterialAt",
  ])
    assert.equal(w.trace.filter((x) => x.name === n).length, 12, n);
  const samples = w.trace.filter((x) => x.name === "cloudDensityFromMacro");
  for (let p = 0; p < 3; p++)
    assert.equal(
      samples.filter((x) => x.args[0].coordinates.population === p).length,
      4,
    );
  assert(finite(actual));
  assert.equal(
    w.prepared.input.definesHi & w.prepared.H.CLOUD_DENSITY_MOMENTS,
    0,
  );
  for (const row of samples) {
    const m = row.args[0],
      h = m.profileHeight,
      fibre = Math.max(0, Math.min(1, m.material.fibrePhase.x));
    const weight = (1 - 0.6 * fibre) * (1 - h + (1 - (1 - h)) * fibre);
    const low = (1 - Math.fround(0.72)) * 0.18 * weight;
    const expected =
      Math.max(0, Math.min(1, (m.preErosion - low) / (1 - low))) *
      m.densityFactor;
    near(row.value, expected, 3e-6);
  }
});
test("the actual column retains the requested sixteen height samples", () => {
  const w = witness({ samples: 16 }),
    actual = w.run(),
    samples = w.trace.filter((x) => x.name === "cloudDensityFromMacro");
  assert.equal(samples.length, 48);
  for (let p = 0; p < 3; p++)
    assert.equal(
      samples.filter((x) => x.args[0].coordinates.population === p).length,
      16,
    );
  assert(finite(actual) && actual.moments.x > 0);
  observations.push({
    kind: "sixteen-height",
    DFM: samples.length,
    moments: laneValues(actual.moments),
  });
});
test("executed column-normalization and height-work mutants fail the same actual column oracle", () => {
  columnOracle(witness());
  for (const mutation of [
    (text) =>
      mutateOnce(text, "result.density *= inverse;", "result.density *= 1.0;"),
    (text) =>
      mutateOnce(
        text,
        "let samples = clamp(cloudSpatialProxyBuild.samples.y, 1u, 16u);",
        "let samples = 1u;",
      ),
  ])
    assert.throws(
      () => columnOracle(witness({ mutateShader: mutation })),
      assert.AssertionError,
    );
});
test("actual formed population sum rejects an omitted or duplicated population", () => {
  const mutant = (text) =>
    mutateOnce(
      text,
      "let middle = cloudSpatialProxyMaterialColumn(direction, bounds, 1);",
      "let middle = cloudSpatialProxyMaterialColumn(direction, bounds, 0);",
    );
  assert.throws(
    () => nodeOracle(witness({ mutateShader: mutant })),
    assert.AssertionError,
  );
});
function areaOracle(mutateShader) {
  const cloudy = witness({ mutateShader }),
    clear = witness({ clear: true });
  const a = cloudy.run(),
    z = clear.run();
  lanesNear(z.moments, [0, 0, 0, 0], 0);
  const ac = cloudy.f.cloudFormedNodeAreaContribution(a, 0.25),
    zc = cloudy.f.cloudFormedNodeAreaContribution(z, 0.75);
  const result = cloudy.f.cloudFormedNodeAreaFinish(
    add(ac.moments, zc.moments),
    add(ac.material, zc.material),
    add(ac.motion, zc.motion),
    1,
  );
  lanesNear(
    result.moments,
    laneValues(a.moments).map((x) => x * 0.25),
  );
  observations.push({
    kind: "area",
    cloudy: laneValues(a.moments),
    clear: laneValues(z.moments),
    result: laneValues(result.moments),
    weights: [0.25, 0.75],
  });
  near(result.moments.w, 0.25, 0);
  assert(
    Math.abs(result.moments.y - result.moments.x * result.moments.x) > 0.01,
    "forming after spatial averaging would lose unresolved variance",
  );
  return { cloudy, result };
}
test("actual formed moments are area averaged with clear mass intact", () =>
  areaOracle());
test("the actual macro-to-formed-area output feeds the actual regional midpoint mip", () => {
  const { cloudy, result } = areaOracle(),
    row = 18,
    rows = 64,
    zero = vec4(0, 0, 0, 0);
  const actual = cloudy.f.cloudSpatialProxyMipCombine(
    result.moments,
    result.moments,
    zero,
    zero,
    rows,
    row,
  );
  const mipDomain = laneValues(cloudy.g.cloudFormedNodeMipDomain.domain);
  const edge = (y) =>
      Math.sin(Math.PI * (0.5 - mipDomain[1] - (y / rows) * mipDomain[3])),
    top = edge(row) - edge(row + 1),
    bottom = edge(row + 1) - edge(row + 2);
  const means = cloudy.trace
      .filter((x) => x.name === "cloudSpatialProxyMaterialColumn")
      .map((x) => x.value.density),
    density = means.reduce((s, x) => s + x, 0),
    factor = (0.25 * top) / (top + bottom);
  const expected = [
    density * factor,
    density * density * factor,
    density * density * density * factor,
    factor,
  ];
  lanesNear(actual, expected, 5e-6);
  observations.push({
    kind: "connected-chain",
    means,
    density,
    areaWeight: 0.25,
    radialWeights: [top, bottom],
    moments: laneValues(actual),
    expected,
  });
});
test("executed form-after-average and cloudy-only normalization mutants fail the same area oracle", () => {
  for (const mutateShader of [
    (text) =>
      mutateOnce(
        text,
        "moments / max(total, 1e-12)",
        "vec4<f32>(moments.x, moments.x * moments.x, moments.x * moments.x * moments.x, moments.w) / max(total, 1e-12)",
      ),
    (text) =>
      mutateOnce(
        text,
        "moments / max(total, 1e-12)",
        "moments / max(moments.w, 1e-12)",
      ),
    (text) => mutateOnce(text, "value.moments * weight", "value.moments * 0.0"),
  ])
    assert.throws(() => areaOracle(mutateShader), assert.AssertionError);
});
function mipOracle(mutateShader) {
  const w = witness({ mutateShader }),
    domain = Array.from(new Float32Array([0.92, 0.24, 0.12, 0.1])),
    rows = 64,
    row = 18;
  w.g.cloudFormedNodeMipDomain.domain = vec4(...new Float32Array(domain));
  const a = vec4(0.2, 0.4, 0.6, 0.1),
    b = vec4(0.3, 0.5, 0.7, 0.2),
    c = vec4(0.8, 1.4, 2, 0.7),
    d = vec4(0.9, 1.5, 2.1, 0.8);
  const out = w.f.cloudSpatialProxyMipCombine(a, b, c, d, rows, row);
  const north = Math.sin(
      Math.PI * (0.5 - domain[1] - (row / rows) * domain[3]),
    ),
    mid = Math.sin(
      Math.PI * (0.5 - domain[1] - ((row + 1) / rows) * domain[3]),
    ),
    south = Math.sin(
      Math.PI * (0.5 - domain[1] - ((row + 2) / rows) * domain[3]),
    );
  const top = north - mid,
    bottom = mid - south;
  lanesNear(
    out,
    laneValues(a).map(
      (x, i) =>
        ((x + laneValues(b)[i]) * top +
          (laneValues(c)[i] + laneValues(d)[i]) * bottom) /
        (2 * (top + bottom)),
    ),
  );
  observations.push({
    kind: "midpoint",
    domain,
    rows,
    row,
    radialWeights: [top, bottom],
    moments: laneValues(out),
  });
  return out;
}
test("actual midpoint mip combination preserves the independent radial-area ratio", () =>
  mipOracle());
test("using global geometry or an unreachable regional midpoint law fails the same mip oracle", () => {
  const wrong = (text) =>
    text
      .replaceAll("cloudFormedNodeMipDomain.domain.y", "0.0")
      .replaceAll("cloudFormedNodeMipDomain.domain.w", "1.0");
  assert.throws(() => mipOracle(wrong), assert.AssertionError);
  const inert = (text) =>
    mutateOnce(
      text,
      "return vec2<f32>(cos(3.141592653589793 * (0.5 - north)), cos(3.141592653589793 * (0.5 - south)));",
      "if (false) { return vec2<f32>(cos(3.141592653589793 * (0.5 - north)), cos(3.141592653589793 * (0.5 - south))); } return vec2<f32>(1.0, 1.0);",
    );
  assert.throws(() => mipOracle(inert), assert.AssertionError);
});
function fullLawOracle(mutations = {}) {
  const full = witness({ mutations }),
    base = witness({ base: true }),
    a = full.run(),
    b = base.run();
  assert(
    full.trace.some((x) => x.name === "speciesFactor" && x.value < 0.99),
    "actual nontrivial species law executes",
  );
  assert(
    a.moments.x < b.moments.x - 0.01,
    "selected full morphology changes numerical column density",
  );
  observations.push({
    kind: "full-vs-base",
    full: laneValues(a.moments),
    base: laneValues(b.moments),
    fullSourceSha256: createHash("sha256")
      .update(full.prepared.selected.source)
      .digest("hex"),
    baseSourceSha256: createHash("sha256")
      .update(base.prepared.selected.source)
      .digest("hex"),
  });
  assert.notEqual(full.prepared.selected.source, base.prepared.selected.source);
  return { full, base };
}
test("production Program selects actual full morphology rather than its base-only body", () =>
  fullLawOracle());
test("forcing BASE in the actual production selector fails the numerical full-law oracle", () => {
  const key = renderer + "WebGPUCloudFormedNodeProgram.ts";
  const mutations = {
    [key]: (s) =>
      mutateOnce(
        s,
        "const flags = inputs.definesHi | ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY;",
        "const flags = inputs.definesHi | ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY | ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;",
      ),
  };
  assert.throws(() => fullLawOracle(mutations), assert.AssertionError);
});
test("actual weather inverse and forward registration retain wrapped texel centres on the ellipsoid", () => {
  const w = witness();
  for (const [x, y] of [
    [-1, 20],
    [0, 0],
    [99, 50],
    [1439, 720],
  ]) {
    const size = vec2(1440, 721),
      direction = w.f.cloudFormedWeatherNodeDirection(vec2(x, y), size),
      uv = w.f.worldToWeatherUV(direction);
    near(uv.x, ((((x + 0.5) / 1440) % 1) + 1) % 1, 5e-7);
    near(uv.y, (Math.max(0, Math.min(720, y)) + 0.5) / 721, 5e-7);
  }
});
test("actual texture calls retain noise/sampler identity and puff/time coordinate provenance", () => {
  const a = witness(),
    b = witness({ puff: 0.6 }),
    c = witness({ time: 57 });
  a.run();
  b.run();
  c.run();
  const bundle = (w) => w.trace.find((x) => x.name === "bakedBase").args[0];
  assert.notDeepEqual(
    bundle(a).shape,
    bundle(b).shape,
    "puff changes actual shape coordinates",
  );
  assert.notDeepEqual(
    bundle(a).warp,
    bundle(b).warp,
    "puff changes actual slow-warp coordinates",
  );
  assert.deepEqual(
    bundle(a).detail,
    bundle(b).detail,
    "detail ratio remains independent of puff",
  );
  assert.notDeepEqual(
    bundle(a).shape,
    bundle(c).shape,
    "CPU-f64 advected origin reaches actual sampling",
  );
  const calls = a.trace.filter(
    (x) =>
      x.name === "textureSampleLevel" && ["shape", "detail"].includes(x.kind),
  );
  assert(
    calls.some((x) => x.kind === "shape") &&
      calls.some((x) => x.kind === "detail"),
  );
  assert(
    calls.every((x) => x.sampler === "noiseSampler" && x.mip === 0),
    "zero-footprint columns read the exact level-zero resources",
  );
  const relative = a.trace.find((x) => x.name === "cloudPopulationMacro")
    .args[0];
  assert(
    Math.abs(relative.x) < 2000 &&
      Math.abs(relative.y) < 1 &&
      Math.abs(relative.z) < 1,
    "captured camera origin reaches actual RTE relative call",
  );
});
test("actual geographic flow backtrace and tangent motion reach all population columns", () => {
  const w = witness({ wind: true }),
    z = witness({ wind: true, flowZero: true }),
    a = w.run(),
    zero = z.run();
  const offsets = w.trace.filter((x) => x.name === "cloudMaterialNoiseOffset");
  assert.equal(offsets.length, 12);
  assert(
    offsets.every((x) => laneValues(x.value).some((v) => Math.abs(v) > 1e-7)),
    "actual storage-field backtrace is nonzero",
  );
  const zeroOffsets = z.trace.filter(
    (x) => x.name === "cloudMaterialNoiseOffset",
  );
  assert.equal(zeroOffsets.length, 12);
  assert(zeroOffsets.every((x) => laneValues(x.value).every((v) => v === 0)));
  lanesNear(
    a.motion,
    [0, 4 * a.moments.x, -2 * a.moments.x, Math.sqrt(20)],
    2e-5,
  );
  lanesNear(zero.motion, [0, 0, 0, 0], 0);
  observations.push({
    kind: "geographic",
    offsets: offsets.map((x) => laneValues(x.value)),
    moments: laneValues(a.moments),
    motion: laneValues(a.motion),
    zeroMotion: laneValues(zero.motion),
  });
});
test("formed-only production packing preserves camera/phases while ordinary packing keeps its old origin", () => {
  const a = witness(),
    api = a.prepared.api.load(renderer + "WebGPUCloudSpatialProxyMaterial.ts"),
    wind = [17, 0, 23];
  const formed = api.packCloudSpatialProxyMaterial(a.data, wind, true),
    ordinary = api.packCloudSpatialProxyMaterial(a.data, wind, false);
  for (const [first, last] of [
    [120, 128],
    [148, 168],
  ])
    assert.deepEqual(formed.slice(first, last), a.data.slice(first, last));
  assert(ordinary.slice(120, 128).every((x) => x === 0));
  const before = api.cloudSpatialProxyMaterialKey(a.data, true),
    changed = a.data.slice();
  changed[148] = Math.fround(changed[148] + 0.1);
  assert.notDeepEqual(api.cloudSpatialProxyMaterialKey(changed, true), before);
  const key = renderer + "WebGPUCloudSpatialProxyMaterial.ts",
    bad = engine({
      [key]: (s) =>
        mutateOnce(
          s,
          "if (formed) {\n    return result;\n  }",
          "if (false && formed) {\n    return result;\n  }",
        ),
    }).load(key);
  assert.throws(
    () =>
      assert.deepEqual(
        bad.packCloudSpatialProxyMaterial(a.data, wind, true).slice(120, 128),
        a.data.slice(120, 128),
      ),
    assert.AssertionError,
  );
});
test("actual portable phase admission and its executed inert guard distinguish the unresolved centre", () => {
  const key = renderer + "WebGPUCloudFormedNodePrecision.ts",
    api = engine().load(key);
  assert.equal(
    api.cloudFormedNodeCenterIsRepresentable(8388607, 0, 8388608, false),
    false,
  );
  const bad = engine({
    [key]: (s) =>
      mutateOnce(
        s,
        "return Math.max(5 * quotientUlp, 2 ** -22) * size < 0.5;",
        "return true || Math.max(5 * quotientUlp, 2 ** -22) * size < 0.5;",
      ),
  }).load(key);
  assert.throws(
    () =>
      assert.equal(
        bad.cloudFormedNodeCenterIsRepresentable(8388607, 0, 8388608, false),
        false,
      ),
    assert.AssertionError,
  );
});
test("the scoped evaluator fails closed on an unsupported shader statement", () => {
  const g = { __functions: {} },
    f = runtime(
      "fn unsupported() -> f32 { switch (1) { default: { return 1.0; } } }",
      g,
      ["unsupported"],
    );
  assert.throws(
    () => f.unsupported(),
    /unexpected token|unbound identifier|unsupported|expression remainder/,
  );
});

test("the selected f32 evaluator rounds compound assignments rather than retaining host integer precision", () => {
  const g = { __round: Math.fround, __functions: {} },
    f = runtime(
      "fn rounding() -> f32 { var value = 16777216.0; value += 1.0; return value; }",
      g,
      ["rounding"],
    );
  assert.equal(f.rounding(), 16777216);
});

after(() => {
  const rows = [...dependencies.values()]
    .map((r) => ({
      path: r.path,
      readPath: r.readPath,
      bytes: r.bytes.length,
      sha256: createHash("sha256").update(r.bytes).digest("hex"),
      stable: fs.readFileSync(r.readPath).equals(r.bytes),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  assert(
    rows.every((r) => r.stable),
    "every loaded physical input remains exact",
  );
  if (process.env.CLOUD_R6_LAW_OBSERVATIONS)
    fs.writeFileSync(
      process.env.CLOUD_R6_LAW_OBSERVATIONS,
      JSON.stringify(
        {
          observations,
          limits:
            "actual selected function execution with explicit external GPU resource seams; scalar/vector model, not Native/coverage/performance",
        },
        null,
        2,
      ) + "\n",
    );
  if (process.env.CLOUD_R6_LAW_CENSUS)
    fs.writeFileSync(
      process.env.CLOUD_R6_LAW_CENSUS,
      JSON.stringify(
        {
          node: process.version,
          root,
          inputs: rows,
          stable: true,
          scope:
            "actual scalar/vector selected execution; external GPU resources only; no Native claim",
        },
        null,
        2,
      ) + "\n",
    );
});
