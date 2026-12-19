// RUNNER REQUIREMENT: Node >= 22.18. This spec's model imports a `.ts` module
// (WebGPUCloudDensityDomain.ts) and relies on Node's built-in type stripping,
// which is on by default only from 22.18 onward; on 22.6-22.17 add
// `--experimental-strip-types`.
// @purpose Pins the fog cheap-path cloud-shadow coverage gate: samples standardised onto the baked field's moments, with mutants and byte-neutrality.
// @status ACTIVE
//
// CLOUD-LOW-COVERAGE-CUTOFF — THE FOG CHEAP-PATH ARM.
//
// The volumetric fog's CHEAP (non-hi-fi) cloud shadow approximates the visible
// cloud deck with its own local 3-octave value fBM and gates it on cloud
// coverage. When `cloudEffectiveCoverage` re-derived the coverage response for
// the visible march and the IBL cube, this gate was left reading the RAW
// `1.0 - coverage` threshold. It was the last raw threshold in the
// cloud-density family.
//
// Routing it through the shared response is necessary but NOT sufficient, and
// that is the finding this file exists to pin: a coverage threshold is only
// transferable between two density fields when the fields share a
// distribution. They do not. The baked shape channel is a narrow near-Gaussian
// centred well below 0.5; the fog's local field is symmetric about 0.5 by
// construction and about 35% wider. So the fix STANDARDISES the fog sample
// onto the baked field's first two moments and then applies the shared
// response unmodified.
//
// What is pinned here:
//
//   1. the ROOT CAUSE as a checkable fact about the two real fields, measured
//      with the shipped arithmetic, not as prose;
//   2. the historical gate reproduced and shown to BE the defect, in both
//      directions (too little shadow when fair, too much when scattered);
//   3. the shipped gate's SUPPORT tracking the visible march's, and its
//      smoothstep RAMP tracking it too — the ramp is why the sample is
//      normalised instead of the threshold being moved;
//   4. MUTATION: four separate ways to un-fix it, each required to be caught
//      by the same measurement that passes the shipped tree;
//   5. the WGSL and its CPU twin pinned as one definition, and the composition
//      that gives the fog module access to the shared response;
//   6. byte-neutrality of every path that does not reach the gate, with
//      `assert.equal` and no tolerances.
//
// MEASUREMENT TRAP (recorded for this subsystem): faint wide-band changes are
// invisible to band-mean statistics. Every metric here is banded (exceedance
// of a threshold) or a point metric (the gate evaluated at one order
// statistic) — never a field mean.

import {
  runtime,
  vec,
  vec4,
} from "./cloud-spatial-proxy-consumer-wgsl-eval.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { compileFunction } from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CLOUD_SHAPE_FIELD_MEAN,
  FOG_CHEAP_FIELD_MEAN,
  FOG_CHEAP_FIELD_SIGMA_RATIO,
  SWEEP_COVERAGES,
  cloudEffectiveCoverage,
  gateAmplitudeAtQuantiles,
  gateTrackingSweep,
  historicalResponse,
  identityNormalization,
  normalizeFogCheapCloudField,
  sampleBakedShapeField,
  sampleFogCheapField,
  summarize,
  worstTrackingError,
} from "./lib/fog-cheap-coverage-model.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
// Line endings are normalised because this repository checks these files out
// with CRLF on Windows; the structural assertions below are about code shape,
// never about which line terminator the working tree happens to carry.
const read = (relative) =>
  fs.readFileSync(path.join(root, relative), "utf8").replace(/\r\n/g, "\n");

const FOG_WGSL =
  "packages/engine/Source/Shaders/WebGPU/Compute/VolumetricFog.wgsl";
const DOMAIN_WGSL =
  "packages/engine/Source/Shaders/WebGPU/Environment/CloudDensityDomain.wgsl";
const RESOURCES_TS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUVolumetricFogResources.ts";
const TWIN_TS =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudDensityDomain.ts";

const fogSource =
  read(FOG_WGSL) +
  "\n" +
  readEngineShader("Shaders/WebGPU/Compute/VolumetricFogIntegration.wgsl");
const domainSource = read(DOMAIN_WGSL);
const solarSource = read(
  "packages/engine/Source/Shaders/WebGPU/Environment/CloudSolarLighting.wgsl",
);
const ellipsoidSource = read(
  "packages/engine/Source/Shaders/WebGPU/Environment/CloudRayEllipsoid.wgsl",
);
const resourcesSource = read(RESOURCES_TS);
const twinSource = read(TWIN_TS);

// One build of each field serves every case in this file.
const fields = {
  fog: summarize(sampleFogCheapField()),
  cloud: summarize(sampleBakedShapeField()),
};

// The shipped gate must track the visible march this closely, and every mutant
// must miss by at least this much. The gap between the two is the margin.
const TRACKING_CONTRACT = 0.02;
const MUTANT_FLOOR = 0.05;

// ── 1. Root cause, as a checkable fact about the two real fields ───────────

test("the two density fields do not share a distribution", () => {
  // If they did, one threshold would serve both and there would be no defect.
  const meanGap = fields.fog.mean - fields.cloud.mean;
  assert.ok(
    meanGap > 0.05,
    `fog mean ${fields.fog.mean} vs baked ${fields.cloud.mean} — the gap that ` +
      `makes a shared raw threshold wrong has closed`,
  );
  const sigmaRatio = fields.fog.sigma / fields.cloud.sigma;
  assert.ok(
    sigmaRatio > 1.2,
    `sigma ratio ${sigmaRatio} — the fog field is expected to be materially wider`,
  );

  // The fog field is symmetric about 0.5 by construction (a value fBM of
  // uniform hashes); the baked one is not. That asymmetry is the whole story.
  assert.ok(Math.abs(fields.fog.mean - 0.5) < 0.005, `${fields.fog.mean}`);
  assert.ok(fields.cloud.mean < 0.47, `${fields.cloud.mean}`);

  // And the fog field reaches much further into the upper tail, which is why
  // the raw gate over-admits once the threshold drops into its bulk.
  assert.ok(fields.fog.max > 0.85, `fog max ${fields.fog.max}`);
  assert.ok(fields.cloud.max < 0.75, `baked max ${fields.cloud.max}`);
});

test("the constants the engine ships are the measured ones", () => {
  // Derived, not tuned: each shipped constant must reproduce what sampling the
  // real field with the shipped arithmetic actually finds.
  assert.ok(
    Math.abs(CLOUD_SHAPE_FIELD_MEAN - fields.cloud.mean) < 0.005,
    `shipped ${CLOUD_SHAPE_FIELD_MEAN} vs measured ${fields.cloud.mean}`,
  );
  assert.ok(
    Math.abs(FOG_CHEAP_FIELD_MEAN - fields.fog.mean) < 0.005,
    `shipped ${FOG_CHEAP_FIELD_MEAN} vs measured ${fields.fog.mean}`,
  );
  const measuredRatio = fields.fog.sigma / fields.cloud.sigma;
  assert.ok(
    Math.abs(FOG_CHEAP_FIELD_SIGMA_RATIO - measuredRatio) < 0.02,
    `shipped ${FOG_CHEAP_FIELD_SIGMA_RATIO} vs measured ${measuredRatio}`,
  );
  // The mean is the structural value, not a fit, so it is exact.
  assert.equal(FOG_CHEAP_FIELD_MEAN, 0.5);
});

// ── 2. The historical gate, reproduced, and shown to be the defect ─────────

test("the historical raw gate mistracks the visible deck in both directions", () => {
  const sweep = gateTrackingSweep(fields, {
    normalize: identityNormalization,
    response: historicalResponse,
  });
  const worst = worstTrackingError(sweep);
  assert.ok(
    worst > 0.2,
    `historical worst tracking error ${worst} — this file's premise is that it ` +
      `was catastrophic, not marginal`,
  );

  const at = (coverage) => sweep.find((row) => row.coverage === coverage);

  // Fair weather: the fog cast almost no shadow under a visibly clouded sky.
  const fair = at(0.15);
  assert.ok(
    fair.fogAdmitted < 0.2 * fair.cloudAdmitted,
    `0.15 fog ${fair.fogAdmitted} vs deck ${fair.cloudAdmitted}`,
  );
  // Scattered/broken: it cast a near-overcast one.
  const anchor = at(0.55);
  assert.ok(
    anchor.fogAdmitted > 1.3 * anchor.cloudAdmitted,
    `0.55 fog ${anchor.fogAdmitted} vs deck ${anchor.cloudAdmitted}`,
  );
});

test("routing through the shared response alone would NOT have fixed it", () => {
  // The obvious one-line fix — swap `coverage` for `cloudEffectiveCoverage(
  // coverage)` and leave the sample alone — is worse than doing nothing at the
  // sparse end, because the lifted threshold lands inside this field's bulk.
  const sweep = gateTrackingSweep(fields, { normalize: identityNormalization });
  const worst = worstTrackingError(sweep);
  assert.ok(
    worst > 0.2,
    `response-only worst tracking error ${worst} — the normalisation is ` +
      `load-bearing and this is what proves it`,
  );
});

// ── 3. The shipped gate: support AND ramp ─────────────────────────────────

test("the shipped gate admits the same fraction of deck as the visible march", () => {
  const sweep = gateTrackingSweep(fields);
  const worst = worstTrackingError(sweep);
  assert.ok(
    worst <= TRACKING_CONTRACT,
    `worst tracking error ${worst} exceeds ${TRACKING_CONTRACT}:\n` +
      sweep
        .map(
          (row) =>
            `  c=${row.coverage} deck=${row.cloudAdmitted.toFixed(4)} ` +
            `fog=${row.fogAdmitted.toFixed(4)}`,
        )
        .join("\n"),
  );
  assert.equal(sweep.length, SWEEP_COVERAGES.length);
});

test("the shipped gate's threshold is strictly monotone in coverage", () => {
  const sweep = gateTrackingSweep(fields);
  for (let i = 1; i < sweep.length; i++) {
    assert.ok(
      sweep[i].fogThreshold < sweep[i - 1].fogThreshold,
      `threshold not decreasing ${sweep[i - 1].coverage} -> ${sweep[i].coverage}`,
    );
  }
  // Denser sweep on the response itself: more coverage can never admit less.
  let previous = Infinity;
  for (let step = 1; step <= 1000; step++) {
    const coverage = step / 1000;
    const threshold = 1 - cloudEffectiveCoverage(coverage);
    assert.ok(threshold <= previous + 1e-7, `not monotone at ${coverage}`);
    previous = threshold;
  }
});

test("the smoothstep RAMP tracks too, not just the support", () => {
  // This is why the SAMPLE is normalised rather than the THRESHOLD moved: an
  // equivalent threshold shift would match the support and leave the ramp
  // width wrong, so the same fraction of deck would shadow at the wrong
  // density. Point metrics — the gate evaluated at fixed order statistics.
  const normalizedFog = {
    quantile: (p) => normalizeFogCheapCloudField(fields.fog.quantile(p)),
  };
  for (const coverage of [0.35, 0.55, 0.8]) {
    const threshold = Math.fround(1 - cloudEffectiveCoverage(coverage));
    const deck = gateAmplitudeAtQuantiles(fields.cloud, threshold);
    const fog = gateAmplitudeAtQuantiles(normalizedFog, threshold);
    const historical = gateAmplitudeAtQuantiles(
      fields.fog,
      Math.fround(1 - coverage),
    );
    for (let i = 0; i < deck.length; i++) {
      assert.ok(
        Math.abs(deck[i] - fog[i]) < 0.03,
        `coverage ${coverage} quantile ${i}: deck ${deck[i]} vs fog ${fog[i]}`,
      );
    }
    // ... and the historical ramp did not, or there was nothing to fix.
    const historicalWorst = Math.max(
      ...deck.map((value, i) => Math.abs(value - historical[i])),
    );
    assert.ok(
      historicalWorst > 0.1,
      `coverage ${coverage}: historical ramp error ${historicalWorst}`,
    );
  }
});

test("a clear sky stays clear and an overcast one stays overcast", () => {
  const sweep = gateTrackingSweep(fields);
  const at = (coverage) => sweep.find((row) => row.coverage === coverage);
  // The negative-space control the cloud tour depends on: 0.05 must not grow
  // fog shadow just because the low end was lifted.
  assert.ok(at(0.05).fogAdmitted < 0.002, `${at(0.05).fogAdmitted}`);
  // The shader's own short-circuit keeps the gate away from smoothstep's
  // degenerate `edge0 == edge1`, so an exactly-zero coverage never reaches it.
  assert.match(
    fogSource,
    /if \(coverage <= 1e-3\) \{\n {4}return 1\.0;\n {2}\}/,
  );
  // Full coverage still shadows everything.
  assert.equal(at(1).fogAdmitted, 1);
  assert.equal(at(1).cloudAdmitted, 1);
});

// ── 4. MUTATION — four ways to un-fix it, all required to be caught ────────

test("MUTATION: each way of re-introducing the defect is detected", () => {
  const mutants = [
    {
      name: "the historical raw gate (the original defect)",
      options: {
        normalize: identityNormalization,
        response: historicalResponse,
      },
    },
    {
      name: "shared response, but the normalisation deleted",
      options: { normalize: identityNormalization },
    },
    {
      name: "normalisation kept, but the shared response reverted",
      options: { response: historicalResponse },
    },
    {
      name: "the sigma ratio flattened to 1 (mean-shift only)",
      options: {
        normalize: (value) =>
          Math.fround(CLOUD_SHAPE_FIELD_MEAN + (value - FOG_CHEAP_FIELD_MEAN)),
      },
    },
  ];

  for (const mutant of mutants) {
    const worst = worstTrackingError(gateTrackingSweep(fields, mutant.options));
    assert.ok(
      worst > MUTANT_FLOOR,
      `MUTANT NOT DETECTED — "${mutant.name}" scored ${worst}, which the ` +
        `contract (${TRACKING_CONTRACT}) would have accepted. The measurement ` +
        `is not sensitive enough to protect the fix.`,
    );
  }

  // The clean tree must sit on the other side of the same measurement, or the
  // mutants above prove nothing.
  assert.ok(worstTrackingError(gateTrackingSweep(fields)) <= TRACKING_CONTRACT);
});

// ── 5. One definition: WGSL, its CPU twin, and the composition ────────────

test("the WGSL gate routes through the shared response and the normalisation", () => {
  const gates = [
    ...fogSource.matchAll(
      /cloudCoverageGate\(\s*normalizeFogCheapCloudField\(n\),\s*1\.0 - ([^\n]+)\s*\);/g,
    ),
  ];
  assert.equal(gates.length, 1, "the fog has exactly one coverage gate");
  assert.equal(gates[0][1].trim(), "cloudEffectiveCoverage(coverage)");
  assert.match(
    fogSource,
    /cloudCoverageGate\(\s*normalizeFogCheapCloudField\(n\),/,
  );

  // A raw `1.0 - coverage` threshold anywhere in this shader is the defect
  // returning. This is the assertion `cloud-coverage-response.spec.mjs` makes
  // for the march and the IBL cube; the fog was the file it did not cover.
  assert.doesNotMatch(
    fogSource,
    /(?:smoothstep\(1\.0 - coverage|cloudCoverageGate\(\s*normalizeFogCheapCloudField\(n\),\s*1\.0 - coverage)/,
  );

  // The normalisation is applied exactly once, at the gate — not sprinkled.
  assert.equal(
    fogSource.split("normalizeFogCheapCloudField(").length - 1,
    2, // the declaration plus the single call site
  );
});

test("the WGSL constants and the CPU twin are one definition", () => {
  assert.match(fogSource, /const CLOUD_SHAPE_FIELD_MEAN: f32 = 0\.4307;/);
  assert.match(fogSource, /const FOG_CHEAP_FIELD_MEAN: f32 = 0\.5;/);
  assert.match(fogSource, /const FOG_CHEAP_FIELD_SIGMA_RATIO: f32 = 1\.3459;/);
  assert.equal(CLOUD_SHAPE_FIELD_MEAN, 0.4307);
  assert.equal(FOG_CHEAP_FIELD_MEAN, 0.5);
  assert.equal(FOG_CHEAP_FIELD_SIGMA_RATIO, 1.3459);

  // Same spelling in both, so the f32 rounding sequence matches.
  assert.match(
    fogSource,
    /CLOUD_SHAPE_FIELD_MEAN \+\n\s*\(value - FOG_CHEAP_FIELD_MEAN\) \/ FOG_CHEAP_FIELD_SIGMA_RATIO;/,
  );
  assert.match(twinSource, /export function normalizeFogCheapCloudField/);
  assert.match(
    twinSource,
    /export const FOG_CHEAP_FIELD_SIGMA_RATIO = 1\.3459;/,
  );

  // The twin's fixed point is exact, not approximate: the field mean maps to
  // the baked field mean with no tolerance.
  assert.equal(
    normalizeFogCheapCloudField(FOG_CHEAP_FIELD_MEAN),
    Math.fround(CLOUD_SHAPE_FIELD_MEAN),
  );
  // Unclamped, exactly like the shader — `smoothstep` clamps its own
  // interpolant and clamping here would fold the tails the match preserves.
  assert.ok(normalizeFogCheapCloudField(1) > 0.7);
  assert.ok(normalizeFogCheapCloudField(0) < 0.1);
  assert.doesNotMatch(
    twinSource,
    /normalizeFogCheapCloudField[\s\S]{0,700}?Math\.min\(/,
  );
});

test("the fog compute module is composed with the shared domain chunk", () => {
  // `cloudEffectiveCoverage` lives in one place. The fog module gets it the
  // same way the visible march and the IBL cube do.
  assert.match(
    resourcesSource,
    /import CloudDensityDomainWGSL from "\.\.\/\.\.\/Shaders\/WebGPU\/Environment\/CloudDensityDomain\.js";/,
  );
  assert.match(
    resourcesSource,
    /const VOLUMETRIC_FOG_COMPUTE_SOURCE = `\$\{CloudDensityDomainWGSL\}\\n\$\{CloudRayEllipsoidWGSL\}\\n\$\{CloudSolarLightingWGSL\}\\n\$\{VolumetricFogComputeSource\}\\n\$\{VolumetricFogIntegrationSource\}`;/,
  );
  // ... and the composed string, not the bare one, is what reaches the cache.
  assert.match(
    resourcesSource,
    /ShaderSourceId\.VOLUMETRIC_FOG_COMPUTE,\n\s*VOLUMETRIC_FOG_COMPUTE_SOURCE,/,
  );

  // Composed at module scope: `WebGPUShaderModuleCache` keys on
  // `(sourceId, defines)` and never on the source text, so one source ID must
  // always mean one string. A per-call template would still be correct today
  // but would make that invariant depend on the caller.
  const compositionIndex = resourcesSource.indexOf(
    "const VOLUMETRIC_FOG_COMPUTE_SOURCE",
  );
  const builderIndex = resourcesSource.indexOf(
    "export function buildVolumetricFogResources",
  );
  assert.ok(compositionIndex > 0 && compositionIndex < builderIndex);

  // The chunk must stay binding-free or prepending it would fork the fog's
  // bind-group layouts.
  assert.doesNotMatch(
    domainSource,
    /@group|@binding|textureSample|textureStore/,
  );
});

test("the composed source validates under naga, and the bare one does not", () => {
  // The second half is what proves the composition is load-bearing rather than
  // decorative: if the fog shader still validated alone, the gate would not be
  // reading the shared definition.
  return (async () => {
    const nagaDirectory = path.join(
      root,
      "Tools/shader-pipeline/naga-wasm-tools",
    );
    const naga = await import(
      pathToFileURL(path.join(nagaDirectory, "naga_wasm_tools.js")).href
    );
    await naga.default({
      module_or_path: fs.readFileSync(
        path.join(nagaDirectory, "naga_wasm_tools_bg.wasm"),
      ),
    });
    assert.doesNotThrow(() =>
      naga.validate_wgsl(
        `${domainSource}\n${ellipsoidSource}\n${solarSource}\n${fogSource}`,
      ),
    );
    assert.throws(() =>
      naga.validate_wgsl(`${ellipsoidSource}\n${solarSource}\n${fogSource}`),
    );
    assert.throws(
      () =>
        naga.validate_wgsl(`${domainSource}\n${ellipsoidSource}\n${fogSource}`),
      /cloudSunVisibility/,
    );
    const gate = /\bfn\s+cloudCoverageGate\s*\(/gu;
    assert.equal([...domainSource.matchAll(gate)].length, 1);
    // Keep the other domain helpers available so Naga reaches the actual gate.
    const withoutGate = domainSource.replace(gate, "fn absentCoverageGate(");
    assert.throws(
      () =>
        naga.validate_wgsl(
          `${withoutGate}\n${ellipsoidSource}\n${solarSource}\n${fogSource}`,
        ),
      /cloudCoverageGate/,
    );
  })();
});

// ── 6. Byte-neutrality of every path that does not reach the gate ─────────

test("no path that skips the gate can observe the change", () => {
  const body = fogSource.slice(
    fogSource.indexOf("fn sampleCloudShadow("),
    fogSource.indexOf("// ─────", fogSource.indexOf("fn sampleCloudShadow(")),
  );

  // The three early returns that stand between a frame and this gate, in the
  // order they must keep. Exact text, no tolerances.
  const hiFi = body.indexOf("if (u.cloudShadowHiFi.x >= 0.5) {");
  const enable = body.indexOf("if (cloudShadowEnable < 0.5) {");
  const epsilon = body.indexOf("if (coverage <= 1e-3) {");
  const gate = body.indexOf("cloudEffectiveCoverage(coverage)");
  assert.ok(hiFi > 0 && enable > hiFi && epsilon > enable && gate > epsilon);

  assert.match(
    body,
    /let cloudShadowEnable = u\.cloudShadow\.x;\n {2}if \(cloudShadowEnable < 0\.5\) \{\n {4}return 1\.0;\n {2}\}/,
  );

  // The hi-fi path samples the real beer shadow map and returns before the
  // cheap field is ever built, so it is untouched.
  const hiFiBranch = body.slice(hiFi, enable);
  assert.doesNotMatch(hiFiBranch, /normalizeFogCheapCloudField|fbm3d/);

  // Nothing outside `sampleCloudShadow` changed shape: the normalisation is
  // not referenced by the density, scattering, integrate, or temporal kernels.
  const afterBody = fogSource.slice(fogSource.indexOf("@compute"));
  assert.doesNotMatch(afterBody, /normalizeFogCheapCloudField/);
});

test("the fog's cloud-shadow enable predicate is unchanged", () => {
  // The renderer-side gate that makes "no volumetric clouds" byte-identical.
  const rendererSource = read(
    "packages/engine/Source/Renderer/WebGPU/WebGPUVolumetricFogUniforms.ts",
  );
  assert.match(
    rendererSource,
    /const cloudsEnabled =\n\s*volColl\?\.renderMode === 1 &&\n\s*vol\?\.enabled === true &&\n\s*\(vol\?\.cloudCoverage \?\? 0\) > 0;/,
  );
  assert.match(rendererSource, /r\.paramsData\[72\] = cloudShadowEnable;/);
});

test("fog packs WGS84 cloud axes or the custom globe's inscribed sphere", () => {
  const source = read(
    "packages/engine/Source/Renderer/WebGPU/WebGPUVolumetricFogUniforms.ts",
  );
  const range = (start, end) => {
    const a = source.indexOf(start),
      b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a);
    return source.slice(a, b + end.length);
  };
  const pack = compileFunction(
    [
      range("const innerRadius =", "r.paramsData[47] = innerRadius;"),
      range(
        "const cloudShellRadii =",
        "r.paramsData[71] = customCloudRadius ?? CLOUD_SHADOW_WGS84_B;",
      ),
      range("r.paramsData[127] =", "CLOUD_SHADOW_WGS84_A;"),
    ].join("\n"),
    [
      "scene",
      "globeEllipsoid",
      "r",
      "CLOUD_SHADOW_WGS84_A",
      "CLOUD_SHADOW_WGS84_B",
    ],
  );
  const earth = { x: 6378137, y: 6378137, z: 6356752.3142451793 };
  const oblate = { x: 2000000, y: 2000000, z: 1700000 };
  const triaxial = { x: 2200000, y: 1300000, z: 1700000 };
  const sphere = { x: 1500000, y: 1500000, z: 1500000 };
  const globeAt = (radii) => ({ globe: { ellipsoid: { radii } } });
  for (const [scene, oldGlobe, expected] of [
    [globeAt(earth), { radii: earth }, [earth.x, earth.z]],
    [undefined, undefined, [earth.x, earth.z]],
    [{ ellipsoid: { radii: triaxial } }, undefined, [earth.x, earth.z]],
    [globeAt(oblate), { radii: oblate }, [oblate.z, oblate.z]],
    [globeAt(triaxial), { radii: triaxial }, [triaxial.y, triaxial.y]],
    [globeAt(sphere), { radii: sphere }, [sphere.x, sphere.x]],
    [globeAt(triaxial), undefined, [triaxial.y, triaxial.y]],
    [
      { globe: {}, ellipsoid: { radii: oblate } },
      undefined,
      [oblate.z, oblate.z],
    ],
  ]) {
    const paramsData = new Float32Array(128);
    pack(scene, oldGlobe, { paramsData }, earth.x, earth.z);
    assert.deepEqual(
      [paramsData[127], paramsData[71]],
      expected.map(Math.fround),
    );
  }
});

test("a cloud opening transmits the same direct fraction to haze and water", () => {
  function check(source) {
    const { fogBeamTransmission, fogBeamScale } = runtime(
      source,
      { FOG_LINEAR_EXPOSURE: 0.2 },
      ["fogBeamTransmission", "fogBeamScale"],
    );
    for (const t of [1, 0.9, 0.5, 0.4425, 0.25, 0.01]) {
      const depth = -Math.log(t) / 0.04;
      assert.ok(Math.abs(fogBeamTransmission(depth, 0.04, true) - t) < 1e-6);
      assert.ok(
        Math.abs(fogBeamTransmission(depth, 0.04, false) - Math.max(t, 0.35)) <
          1e-6,
      );
    }
    assert.equal(fogBeamScale(-1), 1);
    assert.equal(fogBeamScale(0), 0);
    assert.ok(Math.abs(fogBeamScale(22) - 4.4) < 1e-6);
  }
  check(fogSource);
  for (const [term, mutant] of [
    ["exp(-depth * absorption)", "exp(-depth * absorption * 2.25)"],
    ["beam, shafts);", "beam, false && shafts);"],
    ["intensity >= 0.0", "false && intensity >= 0.0"],
  ]) {
    const altered = fogSource.replace(term, mutant);
    assert.notEqual(altered, fogSource);
    assert.throws(() => check(altered));
  }
});

test("fog preserves available highlight detail and passes HDR through", () => {
  const composite = readEngineShader(
    "Shaders/WebGPU/PostProcess/VolumetricFogComposite.wgsl",
  );
  function check(source) {
    const u = { screenSize: vec4(1920, 1080, 1, 1) };
    const { fogDisplayLight } = runtime(source, { u }, ["fogDisplayLight"]);
    const out = (scene, scatter, t) => {
      const x = scene * t + scatter;
      const color = fogDisplayLight(
        vec(x, x, x),
        vec(scatter, scatter, scatter),
      );
      return color.x;
    };
    for (const t of [0, 0.1, 0.5, 0.9, 1]) {
      for (const scene of [0, 0.3, 0.8, 1]) {
        let prior = -1;
        for (const f of [0, 0.5, 1, 1.25, 2, 5, 22]) {
          const light = f * (1 - t);
          const result = out(scene, light, t);
          assert.ok(result >= prior - 1e-6 && result <= 1 + 1e-6);
          if (scene * t + light <= 0.8 || light === 0) {
            assert.ok(Math.abs(result - (scene * t + light)) < 1e-6);
          }
          assert.ok(result >= scene * t - 1e-6);
          prior = result;
        }
      }
    }
    // Bright foreground and distant haze both retain highlight detail.
    assert.ok(Math.abs(out(1, 0.1, 0.9) - 0.95) < 1e-6);
    assert.ok(Math.abs(out(0, 1, 0) - 0.9) < 1e-6);
    assert.ok(out(0.3, 0.9, 0.5) > out(0.3, 0.8, 0.5));
    u.screenSize = vec4(1920, 1080, 1, 0);
    assert.equal(out(4, 8, 0.5), 10);
  }
  check(composite);
  const inert = composite.replace(
    "if (u.screenSize.w",
    "if (true || u.screenSize.w",
  );
  assert.notEqual(inert, composite);
  assert.throws(() => check(inert));
});

// Hold phase, shadow and MS inputs fixed. Execute the actual fog bindings from
// the camera-relative offset through each direct light, without sampling maps.
test("each fog cell sees its own oblate horizon for both direct lights", () => {
  const a = 6378137,
    b = 6356752.314245179;
  const f = Math.fround;
  const u = {
    cameraAndPlanet: vec4(a + 2500, 0, 0, f(b)),
    cloudShellRTE: vec4(0, 0, 0, a),
    altitudeCurvature: vec4(0, 0, 0, f(b)),
  };
  const globals = {
    u,
    __round: f,
    __functions: { acos: Math.acos },
    PI: f(Math.PI),
    effectivePhaseSun: 0.5,
    shaftContrast: 0.75,
    sunMSGain: 2,
    phaseMoon: 0.25,
    moonMSGain: 2,
  };
  const scatter = fogSource
    .split("fn lightScattering(")[1]
    .split("var sourceRadiance")[0];
  const bindings = [
    "worldPos",
    "sunDir",
    "sunIntensity",
    "sunVisibility",
    "sunScatter",
    "moonDir",
    "moonScale",
    "moonVisibility",
    "moonScatter",
  ]
    .map((name) => {
      const matches = scatter.match(
        new RegExp("\\blet\\s+" + name + "\\s*=[^;]+;", "g"),
      );
      assert.equal(matches?.length, 1, name);
      return matches[0];
    })
    .join("\n");
  function program(body) {
    const probe =
      "fn fogDirect(froxelOffset: vec3<f32>) -> vec3<f32> {\n" +
      body +
      "\nreturn vec3<f32>(sunScatter, moonScatter, 0.0);\n}";
    return runtime([solarSource, fogSource, probe].join("\n"), globals, [
      "cloudShellAxes",
      "cloudSolarDiskVisibility",
      "cloudSunVisibility",
      "fogDirect",
    ]);
  }
  const { cloudSunVisibility } = program(bindings);
  // Double-precision tangent to the ellipse in the plane of the local normal
  // and the east axis. A high froxel still sees a light below horizontal.
  for (const [polar, height] of [
    [false, 1],
    [true, 5],
    [false, 5300],
    [true, 12000],
  ]) {
    const r = polar ? b : a;
    const point = polar ? vec(0, 0, f(r + height)) : vec(f(r + height), 0, 0);
    const tangent = -Math.atan(Math.sqrt(height * (2 * r + height)) / a);
    const at = (offset) => {
      const s = f(Math.sin(tangent + offset)),
        c = f(Math.cos(tangent + offset));
      return cloudSunVisibility(point, polar ? vec(0, c, s) : vec(s, c, 0));
    };
    assert.equal(at(-0.006), 0);
    assert.ok(Math.abs(at(0) - 0.5) < 0.06);
    assert.ok(Math.abs(at(0.002325) - 0.8045) < 0.06);
    assert.equal(at(0.006), 1);
  }
  function check(body) {
    const { fogDirect } = program(body);
    // Same camera and light directions for both froxels. Only the offset changes.
    const low = f(Math.sin(-Math.PI / 180)),
      east = f(Math.cos(Math.PI / 180));
    for (const dark of ["sun", "moon"]) {
      u.sunDirectionAndIntensity = vec4(
        dark === "sun" ? low : -low,
        east,
        0,
        2,
      );
      u.moonDirectionAndScale = vec4(dark === "moon" ? low : -low, east, 0, 3);
      const near = fogDirect(vec(10 - 2500, 0, 0));
      const high = fogDirect(vec(5300 - 2500, 0, 0));
      assert.deepEqual([high.x, high.y], [1.5, 1.5]);
      assert.deepEqual(
        [near.x, near.y],
        dark === "sun" ? [0, 1.5] : [1.5, 0],
        dark + " occlusion",
      );
    }
  }
  check(bindings);
  for (const light of ["sun", "moon"]) {
    const call = new RegExp(
      "cloudSunVisibility\\(\\s*worldPos\\s*,\\s*" + light + "Dir\\s*\\)",
    );
    const inert = bindings.replace(
      call,
      (x) => "select(1.0, " + x + ", false)",
    );
    assert.throws(() => check(inert), new RegExp(light + " occlusion"));
  }
});

test("cheap fog shadow meets the same oblate midpoint at the sunward crossing", () => {
  const major = 6378137.0,
    minor = 6356752.314245179;
  const surfaces = [];
  function verify(
    name,
    latDegrees,
    lonDegrees,
    altitude,
    deck,
    sun,
    axes = [major, minor],
    offset = [0, 0, 0],
  ) {
    const [a, b] = axes,
      lat = (latDegrees * Math.PI) / 180,
      lon = (lonDegrees * Math.PI) / 180;
    const height = (deck[0] + deck[1]) / 2;
    const n = a / Math.sqrt(1 - (1 - (b * b) / (a * a)) * Math.sin(lat) ** 2);
    const camera = [
      (n + altitude) * Math.cos(lat) * Math.cos(lon),
      (n + altitude) * Math.cos(lat) * Math.sin(lon),
      ((n * b * b) / (a * a) + altitude) * Math.sin(lat),
    ];
    const high = camera.map(Math.fround),
      low = camera.map((v, i) => Math.fround(v - high[i]));
    const observer = {
      __round: Math.fround,
      u: {
        cameraAndPlanet: vec4(...high, Math.fround(b)),
        cloudShellRTE: vec4(...low, Math.fround(a)),
        altitudeCurvature: vec4(0, 0, 0, Math.fround(b)),
      },
    };
    const program = runtime(ellipsoidSource + "\n" + fogSource, observer, [
      "cloudShellAxes",
      "rayEllipsoidIntersectRTE",
      "fogCloudMidpointDistance",
    ]);
    const ray = sun.map(Math.fround);
    const t = program.fogCloudMidpointDistance(
      vec(...offset),
      vec(...ray),
      height,
    );
    // Independent f64 quadratic in ECEF. Negative discriminants and behind-eye roots are daylight.
    const solve = (shellA, shellB) => {
      const radii = [shellA + height, shellA + height, shellB + height];
      const o = camera.map((v, i) => (v + offset[i]) / radii[i]),
        d = ray.map((v, i) => v / radii[i]);
      const dot = (x, y) => x.reduce((sum, v, i) => sum + v * y[i], 0);
      const A = dot(d, d),
        B = dot(o, d),
        C = dot(o, o) - 1,
        disc = B * B - A * C;
      if (disc < 0) return -1;
      const roots = [(-B - Math.sqrt(disc)) / A, (-B + Math.sqrt(disc)) / A];
      return roots.find((v) => v > 0) ?? -1;
    };
    const expected = solve(a, b);
    assert.equal(t > 0, expected > 0, name + " forward hit");
    if (t > 0)
      assert.ok(
        Math.abs(t - expected) < 6,
        name + " ray distance " + t + " vs " + expected,
      );
    surfaces.push({ name, t, polarSphere: solve(b, b) });
    return t;
  }
  const lat = 46.89654676258993,
    lon = -11.313192016079402;
  const suns = [
    [0.10698021203279495, -0.9112369418144226, 0.3977468013763428],
    [0.10499224811792374, -0.9114680886268616, 0.3977467715740204],
  ];
  for (const sun of suns)
    for (const top of [4600, 10800]) {
      assert.ok(verify("Irish wall", lat, lon, 650, [1350, top], sun) > 0);
      assert.ok(
        surfaces.at(-1).polarSphere < 0,
        "the former polar sphere must miss the measured Irish sun rays",
      );
    }
  assert.ok(
    verify("above and outward", 90, 0, 9000, [1350, 4600], [0, 0, 1]) < 0,
  );
  assert.ok(
    verify("above and inward", 90, 0, 9000, [1350, 4600], [0, 0, -1]) > 0,
  );
  assert.ok(verify("polar surface", 90, 0, 350, [1350, 4600], [0, 0, 1]) > 0);
  assert.ok(
    verify(
      "grazing inbound",
      0,
      0,
      3300,
      [1350, 4600],
      [-0.02, Math.sqrt(1 - 0.02 ** 2), 0],
    ) > 0,
  );
  assert.ok(
    verify(
      "grazing miss",
      0,
      0,
      3300,
      [1350, 4600],
      [-0.005, Math.sqrt(1 - 0.005 ** 2), 0],
    ) < 0,
  );
  assert.ok(
    verify(
      "spherical fixture",
      48,
      -11,
      350,
      [1350, 4600],
      suns[0],
      [6000000, 6000000],
      [1200, -50, 220],
    ) > 0,
  );
});
