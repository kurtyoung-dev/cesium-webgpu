// @purpose Executes population zero-factor guards and shell height ordering from actual current shader sources.
// @status ACTIVE
import { applyPopulationZeroFactor } from "./cloud-population-zero-factor-source.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  source,
  body,
  composed,
  preprocess,
  macro,
  helperRun,
  primaryRun,
  macroRun,
  v,
  finite,
} from "./cloud-population-zero-factor-support.mjs";
const W = "CloudPopulationWeather.wgsl",
  M = "CloudPopulationMarch.wgsl";
const beforeW = source("before", W),
  afterW = source("after", W),
  beforeM = source("before", M),
  afterM = source("after", M);
const dfmCount = (r) => r.trace.filter((x) => x[0] === "DFM").length,
  detailCount = (r) => r.trace.filter((x) => x[0] === "detail").length;
function numericalEqual(a, b) {
  assert(finite(a) && finite(b), "finite-domain oracle");
  assert.deepEqual(a, b);
}
function guardOracle(weather, march) {
  const sample = macro(0.7, 0);
  const secondary = helperRun(weather, true, sample);
  assert.equal(secondary.value, 0);
  assert.equal(dfmCount(secondary), 0, "secondary zero factor bypasses DFM");
  assert.equal(detailCount(secondary), 0);
  const primary = primaryRun(march, true, [
    sample,
    macro(0.7, 0.8),
    macro(0.7, 1.1),
  ]);
  assert.equal(dfmCount(primary), 2, "primary zero factor bypasses DFM");
  assert.equal(detailCount(primary), 2);
  assert.equal(primary.calls, 3);
  for (const sample of [macro(0.7, 1e-8), macro(0, 0.8)]) {
    assert.equal(
      dfmCount(helperRun(weather, true, sample)),
      1,
      "positive factor always enters DFM",
    );
    assert.equal(
      dfmCount(primaryRun(march, true, [sample, sample, sample])),
      3,
      "all positive primary factors enter DFM",
    );
  }
}
test("only the two guards and height movement differ; original bounds and outside construction retained", () => {
  const stripGuard = (s) =>
    s.replace(
      /^\s*if \(macroSample\.densityFactor == 0\.0\) \{ (?:return 0\.0|continue); \}\n/gm,
      "",
    );
  let undo = stripGuard(afterW);
  const start = undo.indexOf("  var height: f32;"),
    end = undo.indexOf("  var coordinates", start),
    block = undo.slice(start, end);
  undo = undo.slice(0, start) + undo.slice(end);
  undo = undo.replace("  let innerScaled", block + "  let innerScaled");
  assert.equal(undo, beforeW);
  assert.equal(stripGuard(afterM), beforeM);
  assert.equal(applyPopulationZeroFactor(beforeW, W), afterW);
  assert.equal(applyPopulationZeroFactor(beforeM, M), afterM);
});
for (const typed of [false, true])
  for (const curl of [0, 0.2]) {
    test(
      "secondary actual-source outputs and call traces typed=" +
        typed +
        " curl=" +
        curl,
      () => {
        for (const sample of [
          macro(0.7, 0),
          macro(0, 0),
          macro(0.7, 1e-8),
          macro(0, 0.8),
          macro(0.7, 0.8),
          macro(0.4, 2),
        ]) {
          const a = helperRun(beforeW, typed, sample, { curl }),
            b = helperRun(afterW, typed, sample, { curl });
          assert(Number.isFinite(a.value) && Number.isFinite(b.value));
          assert.equal(a.value, b.value);
          assert.equal(dfmCount(a), 1);
          assert.equal(detailCount(a), 1);
          assert.equal(dfmCount(b), sample.densityFactor === 0 ? 0 : 1);
          assert.equal(detailCount(b), sample.densityFactor === 0 ? 0 : 1);
          if (sample.densityFactor !== 0) assert.deepEqual(a.trace, b.trace);
        }
      },
    );
    test(
      "primary actual accumulation outputs/call traces typed=" +
        typed +
        " curl=" +
        curl,
      () => {
        const sets = [
          [macro(0.7, 0), macro(0.7, 0), macro(0.7, 0)],
          [macro(0.7, 0), macro(0.7, 0.8), macro(0.7, 1.1)],
          [macro(0.7, 1e-8), macro(0, 0.8), macro(0.4, 2)],
          [macro(0.7, 0.8), macro(0.6, 1.3), macro(0.4, 2)],
        ];
        for (const samples of sets) {
          const a = primaryRun(beforeM, typed, samples, { curl }),
            b = primaryRun(afterM, typed, samples, { curl });
          numericalEqual(a.value, b.value);
          assert.equal(a.calls, 3);
          assert.equal(b.calls, 3);
          assert.equal(dfmCount(a), 3);
          assert.equal(detailCount(a), 3);
          assert.equal(
            dfmCount(b),
            samples.filter((s) => s.densityFactor !== 0).length,
          );
          assert.equal(detailCount(b), dfmCount(b));
          if (samples.every((s) => s.densityFactor !== 0))
            assert.deepEqual(a.trace, b.trace);
        }
        // Fixed finite references keep a shared unrelated change from
        // making both derived shader variants pass as a clear medium.
        const absolute = primaryRun(
          afterM,
          typed,
          [macro(0.7, 0.8), macro(0.6, 1.3), macro(0.4, 2)],
          { curl },
        ).value;
        const sigma = typed ? 1.8776 / 3.744 : 2.0252 / 3.888;
        assert(
          Math.abs(absolute.sigma - sigma) < 2e-7,
          "positive medium extinction reference",
        );
        const solar = [0.585, 0.6, 0.595],
          ambient = [0.162, 0.192, 0.21];
        for (const [index, lane] of ["x", "y", "z"].entries()) {
          assert(
            Math.abs(absolute.solar[lane] - sigma * solar[index]) < 2e-7,
            "positive medium solar reference " + lane,
          );
          assert(
            Math.abs(absolute.ambient[lane] - sigma * ambient[index]) < 2e-7,
            "positive medium ambient reference " + lane,
          );
        }
      },
    );
  }
test("RTE and non-RTE exact shell boundaries, poles and outside returns preserve values; outside height calls eliminated", () => {
  for (const typed of [false, true])
    for (const precision of [false, true])
      for (const point of [
        v(9, 0, 0),
        v(10, 0, 0),
        v(11, 0, 0),
        v(12, 0, 0),
        v(13, 0, 0),
        v(0, 0, 8),
        v(0, 0, 9),
        v(0, 0, 10),
        v(0, 0, 11),
        v(0, 0, 12),
      ]) {
        const a = macroRun(beforeW, typed, precision, point),
          b = macroRun(afterW, typed, precision, point);
        numericalEqual(a.value, b.value);
        const outside = a.value.densityFactor === 0,
          h = precision
            ? "ellipsoidShellHeightFractionRTE"
            : "ellipsoidShellHeightFraction";
        assert.equal(a.trace.filter((x) => x === h).length, 1);
        assert.equal(b.trace.filter((x) => x === h).length, outside ? 0 : 1);
        assert.equal(a.trace.filter((x) => x === "coordinates").length, 1);
        assert.equal(b.trace.filter((x) => x === "coordinates").length, 1);
        assert.equal(
          b.value.densityFactor === 0,
          point.x !== 0
            ? point.x < 10 || point.x > 12
            : point.z < 9 || point.z > 11,
        );
      }
});
test("separate production-site inertness and wrong-field/cutoff mutants fail behavioral assertions", () => {
  guardOracle(afterW, afterM);
  const cases = [
    [
      "secondary unreachable",
      afterW.replace(
        "if (macroSample.densityFactor == 0.0)",
        "if (false && macroSample.densityFactor == 0.0)",
      ),
      afterM,
    ],
    [
      "primary unreachable",
      afterW,
      afterM.replace(
        "if (macroSample.densityFactor == 0.0)",
        "if (false && macroSample.densityFactor == 0.0)",
      ),
    ],
    [
      "secondary wrong field",
      afterW.replace(
        "macroSample.densityFactor == 0.0",
        "macroSample.preErosion == 0.0",
      ),
      afterM,
    ],
    [
      "primary wrong field",
      afterW,
      afterM.replace(
        "macroSample.densityFactor == 0.0",
        "macroSample.preErosion == 0.0",
      ),
    ],
    [
      "secondary threshold",
      afterW.replace(
        "macroSample.densityFactor == 0.0",
        "macroSample.densityFactor <= 0.001",
      ),
      afterM,
    ],
    [
      "primary threshold",
      afterW,
      afterM.replace(
        "macroSample.densityFactor == 0.0",
        "macroSample.densityFactor <= 0.001",
      ),
    ],
  ];
  for (const [name, w, m] of cases)
    assert.throws(() => guardOracle(w, m), { name: "AssertionError" }, name);
  const heightOracle = (w) => {
    const r = macroRun(w, true, true, v(13, 0, 0));
    assert.equal(r.value.densityFactor, 0);
    assert.equal(
      r.trace.filter((x) => x === "ellipsoidShellHeightFractionRTE").length,
      0,
      "outside RTE height work eliminated",
    );
  };
  heightOracle(afterW);
  const heightMutant = afterW.replace(
    body(afterW, "cloudPopulationMacro"),
    body(beforeW, "cloudPopulationMacro"),
  );
  assert.throws(
    () => heightOracle(heightMutant),
    { name: "AssertionError" },
    "height moved back before earlyout",
  );
});
test("default population-OFF actual composed preprocessed source is byte identical", () => {
  assert.equal(
    preprocess(composed("before"), 0, 0, 0),
    preprocess(composed("after"), 0, 0, 0),
  );
});
