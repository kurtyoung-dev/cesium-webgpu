/** @purpose Pin the zero-coverage stage in actual main cloud callers without prototype-only helpers. @status ACTIVE */
import test from "node:test";
import {
  assert,
  f,
  fixture,
  smooth,
  zeroOracle,
  inertGuard,
  bypassCaller,
  adapterCalibration,
  subjects,
} from "./fixtures/cloud-zero-coverage-density-support.mjs";
import {
  preprocess,
  readEngineShader,
  shaderDefines,
} from "./lib/wgsl-variant.mjs";
import { laneValues, vec } from "./lib/wgsl-mini-eval.mjs";
test(
  "main arithmetic adapter is calibrated and rejects unsupported control flow",
  adapterCalibration,
);
// The macro shifts its noise by the material offset cloudSampleWindNoise
// returns, run here from the shader with the ENU basis it reads. Worked by
// hand (wind direction (0.6, 0.8), 10 m/s for 100 s, 0.0003 noise units per
// metre, so a scale of 0.3): a camera at (2, 0, 0) has east (0, 1, 0) and north
// (0, 0, 1). A point at (0, 3, 0) has east (-1, 0, 0) and the same north, so the
// shift is (-1, -1, 0) * 0.6 * 0.3 = (-0.18, -0.18, 0). A point at (0, 0, 3) sits
// on the pole, where east falls back to (1, 0, 0) and north is (0, 1, 0): the
// shift is ((1, -1, 0) * 0.6 + (0, 1, -1) * 0.8) * 0.3 = (0.18, 0.06, -0.24).
// Within a metre of the origin the flat basis applies at both ends, so a
// fixture with its camera and sample there has no shift whatever the wind.
test("the material shift the macro applies matches the wind worked by hand", () => {
  const wind = {
    camera: [2, 0, 0],
    direction: [0.6, 0.8],
    speed: 10,
    time: 100,
  };
  const scale = f(f(10 * 100) * f(0.0003000000142492354));
  const shift = (position, options = { wind }) =>
    laneValues(fixture(options).api.cloudSampleWindNoise(vec(...position)));
  const cases = [
    [
      [0, 3, 0],
      [-0.18, -0.18, 0],
      [-f(0.6), -f(0.6), 0],
    ],
    [
      [0, 0, 3],
      [0.18, 0.06, -0.24],
      [f(0.6), f(-f(0.6) + f(0.8)), -f(0.8)],
    ],
  ];
  for (const [position, byHand, delta] of cases) {
    const value = shift(position);
    assert.deepEqual(
      value,
      delta.map((lane) => f(lane * scale)),
      "f32 shift at " + position,
    );
    value.forEach((lane, i) =>
      assert(Math.abs(lane - byHand[i]) < 1e-6, "hand value at " + position),
    );
  }
  for (const lane of shift([0, 0, 0], { wind: { ...wind, camera: [0, 0, 0] } }))
    assert.equal(lane, 0, "flat fixtures have no shift");
});
for (const name of ["macro", "densityAt", "legacy", "base", "ibl"])
  test(
    "actual main " +
      name +
      " has defined zero coverage even after f32 threshold rounding",
    () => {
      for (const coverage of [-1, 0, f(2 ** -149)])
        for (const noise of [-3, -0, 0, 0.5, 1, 2, f(3.4e38)])
          zeroOracle(fixture({ coverage, noise }), name);
    },
  );
test("actual main live-noise and weather-map routes keep the same zero stage", () => {
  for (const name of ["macro", "densityAt", "legacy", "base"])
    for (const options of [
      { bakedOnly: false, baked: false },
      { weather: true },
    ])
      for (const coverage of [0, -1, f(2 ** -149)])
        zeroOracle(fixture({ ...options, coverage }), name);
});
test("actual main moments and genus pivot preserve zero under directional species", () => {
  for (const moments of [false, true])
    for (const strength of [0, 0.5, 1])
      for (const aspect of [1, 2, 32]) {
        zeroOracle(fixture({ moments, strength, aspect }), "macro");
        zeroOracle(fixture({ moments, strength, aspect }), "genus");
      }
});
test("actual main population branches consume all three finite control boundaries and preserve zero", () => {
  for (const population of [0, 1, 2])
    for (const moments of [false, true])
      for (const coverage of [0, -1, f(2 ** -149)]) {
        const s = fixture({
          population,
          moments,
          coverage,
          strength: 1,
          aspect: 32,
        });
        zeroOracle(s, "macro");
        assert.deepEqual(s.boundary.populations, [population]);
      }
});
test("actual main Fog retains its existing lawful zero early-return without builtin calls", () => {
  for (const coverage of [-1, 0, f(2 ** -149), 0.001])
    zeroOracle(fixture({ coverage }), "fog");
});
test("ordinary positive coverage preserves the old smoothstep expression with modeled f32 equality", () => {
  for (const coverage of [0.01, 0.08, 0.35, 0.55, 1])
    for (const noise of [-1, 0, 0.25, 0.5, 0.75, 1, 2])
      for (const name of ["macro", "densityAt", "legacy", "base", "ibl"]) {
        const s = fixture({ coverage, noise });
        assert.equal(s.run(name), smooth(s.threshold(), 1, f(noise)));
        assert.equal(s.calls.filter((c) => c.equal).length, 0);
      }
});
test("ordinary directional genus preserves the existing budget expression", () => {
  for (const coverage of [0.01, 0.35, 0.55, 1])
    for (const strength of [0, 0.5, 1])
      for (const aspect of [1, 2, 32])
        for (const raw of [0, 0.2, 0.7, 1]) {
          const s = fixture({ coverage, strength, aspect }),
            density = f(raw),
            pivot = smooth(s.threshold(), 1, f(0.484375)),
            direction = f(1 - f(1 / f(Math.max(aspect, 1)))),
            budget = f(
              Math.min(Math.max(f(f(0.55) * f(strength)) * direction, 0), 1),
            ),
            weight = pivot < density ? f(budget * f(0.25)) : budget,
            expected = f(density + f(f(pivot - density) * weight));
          assert.equal(
            s.api.applyGenusBaseVarianceBudget(density, s.threshold()),
            expected,
          );
        }
});
test("ordinary main Fog preserves its normalization and Beer result", () => {
  for (const coverage of [0.01, 0.35, 0.55, 1])
    for (const noise of [0, 0.5, 1]) {
      const s = fixture({ coverage, noise }),
        n = f(f(f(noise * 2 - 1) * 0.5) + 0.5),
        density = smooth(
          s.threshold(),
          1,
          s.api.normalizeFogCheapCloudField(n),
        );
      assert.equal(s.run("fog"), f(Math.exp(-f(density * 2))));
    }
});
for (const [name, mutate] of [
  ["guard-inert", inertGuard],
  ["caller-bypass", bypassCaller],
])
  test(
    name +
      " loses the SAME zero oracle while the positive inverse remains healthy",
    () => {
      zeroOracle(fixture(), "macro");
      const mutant = fixture({ mutate });
      assert.throws(() => zeroOracle(mutant, "macro"), /structural-zero law/);
      assert.equal(mutant.calls.filter((c) => c.equal).length, 1);
      const positive = fixture({ coverage: 0.55, noise: 0.75, mutate });
      assert.equal(
        positive.run("macro"),
        smooth(positive.threshold(), 1, f(0.75)),
      );
    },
  );
// The realized preview declares its own macro evaluator; composed ahead of the
// ordinary march, its evaluator is the one the fixture runs as "macro".
function realizedSources() {
  const sources = subjects();
  const H = shaderDefines.ShaderDefineHi,
    E = shaderDefines.ShaderDefineExt;
  const realized = preprocess(
    readEngineShader(
      "Shaders/WebGPU/Environment/CloudRealizedPreviewDensity.wgsl",
    ),
    0,
    H.CLOUD_NOISE_BAKED_ONLY,
    E.CLOUD_REALIZED_PREVIEW,
  );
  assert(
    realized.includes("fn cloudMacroSampleAt("),
    "the realized preview declares its macro evaluator",
  );
  return { ...sources, clouds: realized + "\n" + sources.clouds };
}
test("the realized preview's macro evaluator has defined zero coverage and keeps the positive expression", () => {
  const sources = realizedSources();
  for (const coverage of [-1, 0, f(2 ** -149)])
    for (const noise of [-3, 0, 0.5, 1, f(3.4e38)])
      zeroOracle(fixture({ coverage, noise, sources }), "macro");
  const positive = fixture({ coverage: 0.55, noise: 0.75, sources });
  assert.equal(positive.run("macro"), smooth(positive.threshold(), 1, f(0.75)));
});
test("the realized preview's caller-bypass loses the same zero oracle", () => {
  const mutant = fixture({ sources: realizedSources(), mutate: bypassCaller });
  assert.throws(() => zeroOracle(mutant, "macro"), /structural-zero law/);
  assert.equal(mutant.calls.filter((c) => c.equal).length, 1);
});
test("ordinary positive macro remains live in every tested moments, population, noise and weather route", () => {
  const variants = [
    { moments: false },
    { moments: true },
    { bakedOnly: false, baked: false },
    { weather: true },
    ...[0, 1, 2].flatMap((population) =>
      [false, true].map((moments) => ({ population, moments })),
    ),
  ];
  for (const options of variants) {
    const subject = fixture({ ...options, coverage: 0.55, noise: 0.75 });
    assert.equal(subject.run("macro"), smooth(subject.threshold(), 1, f(0.75)));
    if (options.population !== undefined)
      assert.deepEqual(subject.boundary.populations, [options.population]);
  }
});
