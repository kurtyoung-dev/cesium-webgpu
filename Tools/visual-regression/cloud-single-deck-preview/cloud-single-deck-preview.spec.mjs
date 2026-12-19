import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  loadSubject,
  sourceReader,
  VIEW,
  hash,
  caseFor,
  evaluateIntegration,
  expectedMarchArgs,
  prepareMutation,
  undoSingleDeckSpecialization,
} from "./cloud-single-deck-preview-test-support.mjs";

const subject = await loadSubject();
const pins = JSON.parse(
  fs.readFileSync(
    new URL(
      "./fixtures/cloud-single-deck-preview-off-hashes.json",
      import.meta.url,
    ),
    "utf8",
  ),
);

function independentResult(sample) {
  const f = Math.fround,
    a = sample.deck.alpha;
  if (a <= 0) return { radiance: subject.runtime.vec(0, 0, 0), alpha: 0 };
  const weightedAlpha = f(f(1) * a);
  return {
    radiance: subject.runtime.vec(
      ...subject.runtime
        .laneValues(sample.deck.hazed)
        .map((lane) => f(f(0) + f(weightedAlpha * lane))),
    ),
    alpha: f(f(0) + weightedAlpha),
  };
}
function equivalenceOracle(
  compiled = subject.on,
  samples = [caseFor(subject)],
) {
  for (const sample of samples) {
    const before = evaluateIntegration(subject, subject.off, sample);
    const after = evaluateIntegration(subject, compiled, sample);
    assert.equal(before.calls.length, 1, "generic single-deck march count");
    assert.equal(after.calls.length, 1, "compiled single-deck march count");
    assert.deepEqual(
      before.calls[0],
      expectedMarchArgs(sample),
      "generic detailed-march boundary",
    );
    assert.deepEqual(
      after.calls[0],
      expectedMarchArgs(sample),
      "specialized detailed-march boundary",
    );
    assert.deepEqual(
      before.result,
      independentResult(sample),
      "independent f32 accumulation",
    );
    assert.deepEqual(
      after.result,
      before.result,
      "actual-source old/new result equivalence",
    );
    assert.deepEqual(before.queries, ["multiDeckEnabled"]);
    assert.deepEqual(
      after.queries,
      [],
      "compiled specialization avoids runtime multi-deck selection",
    );
  }
}

test("all 16 historical specialization-OFF preprocessing hashes stay exact", () => {
  assert.equal(pins.sha256BySubset.length, 16);
  for (let mask = 0; mask < 16; mask++) {
    const hi = pins.flags.reduce(
      (value, name, bit) =>
        value | (mask & (1 << bit) ? subject.registry.ShaderDefineHi[name] : 0),
      0,
    );
    assert.equal(
      hash(subject.preprocess(subject.shader, 0, hi, 0)),
      pins.sha256BySubset[mask],
    );
  }
});

test("narrow historical undo reconstructs the independently pinned old module and refuses changed generic law", () => {
  const historical = undoSingleDeckSpecialization(subject.shader);
  assert.equal(hash(historical), pins.rawLfSha256);
  const changed = subject.shader.replace(
    "var deckCount = 1;",
    "var deckCount = 2;",
  );
  assert.notEqual(changed, subject.shader);
  assert.throws(
    () => undoSingleDeckSpecialization(changed),
    /independent raw LF pin/,
  );
  assert.throws(
    () => undoSingleDeckSpecialization(historical),
    /one explicit single-deck/,
  );
});

test("336 finite alpha/phase/octave/depth cases preserve actual f32 outputs and exact calls", () => {
  const samples = [];
  for (const alpha of [-0.5, -0, 0, 2 ** -24, 0.37, 1, 1.25])
    for (const phase of [0, 0.125, 0.5, 1])
      for (const octaves of [0, 1, 3, 7])
        for (const depth of [0, 0.999999, 1])
          samples.push(caseFor(subject, { alpha, phase, octaves, depth }));
  assert.equal(samples.length, 336);
  equivalenceOracle(subject.on, samples);
});

test("layer bounds, signed RTE centers, rays and HDR radiance cross the unchanged march boundary", () => {
  equivalenceOracle(subject.on, [
    caseFor(subject, {
      bottom: 0,
      top: 1,
      rayOrigin: [0, 0, 0],
      rayDir: [-1, 0.5, -0.25],
    }),
    caseFor(subject, {
      bottom: 65536.125,
      top: 65537.125,
      centerHigh: [-6378136, 4194304, -2097152],
      centerLow: [-0.125, 0.25, -0.5],
      hazed: [1e8, 1e-4, -0.125],
      alpha: 0.37,
    }),
  ]);
});

test("NaN alpha preserves historical <=0 semantics and propagates through accumulation", () => {
  const sample = caseFor(subject, { alpha: NaN });
  equivalenceOracle(subject.on, [sample]);
  const output = evaluateIntegration(subject, subject.on, sample).result;
  assert(Number.isNaN(output.alpha));
  assert(subject.runtime.laneValues(output.radiance).every(Number.isNaN));
});

test("argument, guard, radiance and alpha mutants fail executable behavioral oracles", () => {
  const replace = (text, from, to) => {
    assert.equal(
      text.split(from).length,
      2,
      "one compiled function mutation anchor",
    );
    return text.replace(from, to);
  };
  const cases = [
    [
      "forced scene depth",
      "rayOrigin, rayDir, sceneDepth, cloud.cloudLayerBottom",
      "rayOrigin, rayDir, 1.0, cloud.cloudLayerBottom",
    ],
    [
      "wrong deck bottom",
      "cloud.cloudLayerBottom, cloud.cloudLayerTop",
      "cloud.cloudLayerTop, cloud.cloudLayerTop",
    ],
    [
      "lost octave selection",
      "    msOctaves, centerHigh, centerLow, marchSamplePhase",
      "    0, centerHigh, centerLow, marchSamplePhase",
    ],
    [
      "swapped RTE halves",
      "msOctaves, centerHigh, centerLow, marchSamplePhase",
      "msOctaves, centerLow, centerHigh, marchSamplePhase",
    ],
    [
      "forced phase",
      "centerHigh, centerLow, marchSamplePhase,",
      "centerHigh, centerLow, 0.5,",
    ],
    [
      "unreachable alpha guard",
      "if (deck.alpha <= 0.0)",
      "if (false && deck.alpha <= 0.0)",
    ],
    [
      "missing radiance opacity",
      "transmittance * deck.alpha * deck.hazed",
      "transmittance * deck.hazed",
    ],
    [
      "wrong alpha arithmetic",
      "(*result).alpha += transmittance * deck.alpha;",
      "(*result).alpha += transmittance * (1.0 - deck.alpha);",
    ],
  ];
  const samples = [
    caseFor(subject),
    caseFor(subject, { alpha: -0.5 }),
    caseFor(subject, { alpha: 2 ** -24, octaves: 7, phase: 0.125 }),
  ];
  for (const [label, from, to] of cases) {
    const mutant = prepareMutation(subject, (text) => replace(text, from, to));
    assert.throws(
      () => equivalenceOracle(mutant, samples),
      { name: "AssertionError" },
      label,
    );
  }
});

test("strict-positive alpha rewrite fails the historical NaN oracle", () => {
  const mutant = prepareMutation(subject, (text) => {
    const from = "if (deck.alpha <= 0.0)";
    assert.equal(text.split(from).length, 2);
    return text.replace(from, "if (!(deck.alpha > 0.0))");
  });
  assert.throws(
    () => equivalenceOracle(mutant, [caseFor(subject, { alpha: NaN })]),
    { name: "AssertionError" },
  );
});

test("inert specialization restored to actual generic body fails its executed selection-work oracle", () => {
  const generic = subject.mini.extractFunction(
    subject.off,
    "integrateCloudView",
  ).body;
  const mutant = prepareMutation(subject, (text) =>
    subject.replaceFunctionBody(text, "integrateCloudView", generic),
  );
  assert.throws(() => equivalenceOracle(mutant), { name: "AssertionError" });
});

test("reader defaults to live Source and refuses malformed or missing explicit overrides", () => {
  const live = sourceReader({ repoRoot: subject.root, overrides: {} });
  const text = live.read(VIEW);
  assert.equal(
    text,
    fs
      .readFileSync(path.join(subject.root, VIEW), "utf8")
      .replace(/\r\n/g, "\n"),
  );
  assert.equal(
    live.dependencies.get(VIEW).target,
    path.resolve(subject.root, VIEW),
  );
  assert.throws(() =>
    sourceReader({ repoRoot: subject.root, overrides: { [VIEW]: "" } }),
  );
  const missing = sourceReader({
    repoRoot: subject.root,
    overrides: { [VIEW]: "missing-cloud-single-deck-source.wgsl" },
  });
  assert.throws(() => missing.read(VIEW), { code: "ENOENT" });
});

export { equivalenceOracle };
