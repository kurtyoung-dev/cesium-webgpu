// @purpose Executes the real cloud quality block and shader phase branch to pin realized-history jitter without changing requested cinematic spatial noise.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { transformSync } from "esbuild";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const presetPath =
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudTierPresets.ts";
const read = (relative) =>
  fs.readFileSync(path.join(root, relative), "utf8").replace(/\r\n/g, "\n");
const presetSource = read(presetPath);

function loadPresets(source = presetSource) {
  const module = { exports: {} };
  const { code } = transformSync(source, {
    loader: "ts",
    format: "cjs",
    target: "es2022",
    sourcefile: presetPath,
  });
  vm.runInNewContext(
    code,
    { module, exports: module.exports },
    {
      filename: presetPath,
    },
  );
  return module.exports;
}

const live = loadPresets();
const historyCases = [
  { halfResActive: false, temporalActive: false, jitter: false },
  { halfResActive: false, temporalActive: true, jitter: false },
  { halfResActive: true, temporalActive: false, jitter: false },
  { halfResActive: true, temporalActive: true, jitter: true },
];

function runtime(history, bakedNoiseResident = true) {
  return Object.freeze({
    bakedNoiseResident,
    halfResActive: history.halfResActive,
    temporalActive: history.temporalActive,
    erosionStrengthOverride: undefined,
  });
}

function hasJitter(engine, block) {
  return (block.qualityFlags & engine.CLOUD_QF_JITTER) !== 0;
}

function assertLowerHistoryContract(engine) {
  for (const tier of [1, 2]) {
    const preset = engine.CLOUD_TIER_PRESETS.find((item) => item.tier === tier);
    assert.ok(preset, "the lower tier exists");
    assert.equal(preset.jitterEnabled, true, "the lower tier requests jitter");
    const before = JSON.stringify(preset);
    for (const history of historyCases) {
      for (const resident of [false, true]) {
        const label =
          "tier " +
          tier +
          ", half=" +
          history.halfResActive +
          ", temporal=" +
          history.temporalActive +
          ", baked=" +
          resident;
        const block = engine.buildCloudQualityBlock(
          preset,
          runtime(history, resident),
        );
        assert.equal(hasJitter(engine, block), history.jitter, label);
        assert.equal(
          (block.qualityFlags & engine.CLOUD_QF_HALF_RES) !== 0,
          history.halfResActive,
          label + ": the actual half-resolution fact is retained",
        );
        assert.equal(
          (block.qualityFlags & engine.CLOUD_QF_TEMPORAL) !== 0,
          history.temporalActive,
          label + ": the actual temporal fact is retained",
        );
        const withoutRequest = engine.buildCloudQualityBlock(
          { ...preset, jitterEnabled: false },
          runtime(history, resident),
        );
        assert.equal(hasJitter(engine, withoutRequest), false, label);
        assert.equal(
          block.qualityFlags & ~engine.CLOUD_QF_JITTER,
          withoutRequest.qualityFlags,
          label + ": jitter changes no other quality bit",
        );
        assert.strictEqual(block.preset, preset);
        for (const key of Object.keys(block)) {
          if (key !== "preset" && key !== "qualityFlags") {
            assert.equal(block[key], withoutRequest[key], label + ": " + key);
          }
        }
        assert.equal(block.maxSteps, preset.primarySteps, label);
        assert.equal(block.lightSteps, preset.lightSteps, label);
      }
    }
    assert.equal(
      JSON.stringify(preset),
      before,
      "the requested preset is unchanged",
    );
  }
}

function assertCinematicContract(engine) {
  const preset = engine.CLOUD_TIER_PRESETS.find((item) => item.tier === 3);
  assert.ok(preset);
  assert.equal(preset.renderResScale, 1);
  assert.equal(preset.temporalEnabled, false);
  assert.equal(preset.jitterEnabled, true);
  for (const history of historyCases) {
    for (const resident of [false, true]) {
      assert.equal(
        hasJitter(
          engine,
          engine.buildCloudQualityBlock(preset, runtime(history, resident)),
        ),
        true,
        "requested cinematic jitter survives actual allocation outcomes",
      );
      assert.equal(
        hasJitter(
          engine,
          engine.buildCloudQualityBlock(
            { ...preset, jitterEnabled: false },
            runtime(history, resident),
          ),
        ),
        false,
        "cinematic still honors an explicit jitter-off preset",
      );
    }
  }
}

function functionBody(source, name) {
  const signature = new RegExp("fn\\s+" + name + "\\s*\\(").exec(source);
  assert.ok(signature, "the shader exports " + name);
  const start = source.indexOf("{", signature.index);
  let depth = 1;
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === "{") depth++;
    if (source[index] === "}" && --depth === 0) {
      return source.slice(start + 1, index);
    }
  }
  assert.fail("unterminated shader function " + name);
}

// This executes the shader's real branch body. The IGN callback records which
// frame the shader requests; its numerical distribution has a separate spec.
function shaderPhase() {
  const source = readEngineShader(
    "Shaders/WebGPU/Environment/ProceduralClouds.wgsl",
  );
  const constant = (name) => {
    const match = new RegExp(
      "const\\s+" + name + ":\\s*u32\\s*=\\s*(\\d+)u;",
    ).exec(source);
    assert.ok(match, "the shader declares " + name);
    return Number(match[1]);
  };
  const body = functionBody(source, "cloudRaySamplePhase")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\blet\b/g, "const")
    .replace(/\bvar\b/g, "let")
    .replace(/\bu32\(/g, "toUint32(")
    .replace(/\b(\d+)u\b/g, "$1");
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const execute = new Function(
    "cloud",
    "pixelCoord",
    "QF_JITTER",
    "QF_TEMPORAL",
    "interleavedGradientNoise",
    "toUint32",
    body,
  );
  assert.equal(constant("QF_JITTER"), live.CLOUD_QF_JITTER);
  assert.equal(constant("QF_TEMPORAL"), live.CLOUD_QF_TEMPORAL);
  return (qualityFlags, frameCounter) => {
    const calls = [];
    const pixel = { x: 37, y: 19 };
    const value = execute(
      { qualityFlags, frameCounter },
      pixel,
      constant("QF_JITTER"),
      constant("QF_TEMPORAL"),
      (position, frame) => {
        assert.strictEqual(position, pixel);
        calls.push(frame);
        return 0.125 + frame / 1000;
      },
      (value) => value >>> 0,
    );
    return { calls, value };
  };
}

test("lower-tier jitter requires both realized half-resolution rendering and temporal history", () => {
  assertLowerHistoryContract(live);
});

test("cinematic retains requested spatial jitter and raw quality retains midpoint sampling", () => {
  assertCinematicContract(live);
  for (const rawCloudQuality of [16, 32, 96, 128]) {
    const preset = live.resolveCloudPreset({
      preset: "high",
      rawCloudQuality,
      cameraHeightMeters: 1200,
      enableAltitudeMeters: 20000,
      disableAltitudeMeters: 100000,
      marchBudget: Number.MAX_SAFE_INTEGER,
    });
    assert.equal(preset.jitterEnabled, false);
    for (const history of historyCases) {
      assert.equal(
        hasJitter(live, live.buildCloudQualityBlock(preset, runtime(history))),
        false,
        "the raw-quality escape does not acquire jitter",
      );
    }
  }
});

test("actual shader phase uses midpoint for lower-tier fallback and frame zero for cinematic", () => {
  const phase = shaderPhase();
  for (const tier of [1, 2]) {
    const preset = live.CLOUD_TIER_PRESETS.find((item) => item.tier === tier);
    for (const history of historyCases) {
      const block = live.buildCloudQualityBlock(preset, runtime(history));
      for (const frame of [0, 1, 17, 63]) {
        const result = phase(block.qualityFlags, frame);
        if (history.jitter) {
          assert.deepEqual(result.calls, [frame]);
        } else {
          assert.deepEqual(
            result.calls,
            [],
            "fallback never asks IGN for a phase",
          );
          assert.equal(result.value, 0.5, "fallback takes the exact midpoint");
        }
      }
    }
  }
  const cinematic = live.CLOUD_TIER_PRESETS.find((item) => item.tier === 3);
  const cinematicFlags = live.buildCloudQualityBlock(
    cinematic,
    runtime(historyCases[0]),
  ).qualityFlags;
  for (const frame of [0, 1, 17, 63]) {
    const result = phase(cinematicFlags, frame);
    assert.deepEqual(
      result.calls,
      [0],
      "cinematic uses deterministic frame-zero IGN",
    );
    assert.equal(result.value, 0.125);
  }
});

test("actual runtime facts govern jitter without altering requested quality or explicit overrides", () => {
  const preset = live.CLOUD_TIER_PRESETS.find((item) => item.tier === 1);
  const differentAsk = { ...preset, renderResScale: 1, temporalEnabled: false };
  assert.equal(
    hasJitter(
      live,
      live.buildCloudQualityBlock(differentAsk, runtime(historyCases[3])),
    ),
    true,
    "active resources, rather than requested resolution/history, govern the bit",
  );
  const fallback = live.buildCloudQualityBlock(
    preset,
    runtime(historyCases[0]),
  );
  const forced = live.resolveCloudRealization(
    preset,
    fallback.qualityFlags,
    { qualityFlagsSet: live.CLOUD_QF_JITTER },
    true,
  );
  assert.equal(
    forced.qualityFlags,
    fallback.qualityFlags | live.CLOUD_QF_JITTER,
  );
  const active = live.buildCloudQualityBlock(preset, runtime(historyCases[3]));
  const cleared = live.resolveCloudRealization(
    preset,
    active.qualityFlags,
    { qualityFlagsClear: live.CLOUD_QF_JITTER },
    true,
  );
  assert.equal(
    cleared.qualityFlags,
    active.qualityFlags & ~live.CLOUD_QF_JITTER,
  );
  assert.equal(forced.primarySteps, preset.primarySteps);
  assert.equal(forced.lightSteps, preset.lightSteps);
});

function mutateJitterGate(change) {
  const declarations = [
    ...presetSource.matchAll(/const jitterBit\s*=[\s\S]*?;/g),
  ];
  assert.equal(declarations.length, 1, "one production jitter gate is mutated");
  const declaration = declarations[0][0];
  const replacement = change(declaration);
  assert.notEqual(replacement, declaration, "the mutant changes the live gate");
  return loadPresets(presetSource.replace(declaration, replacement));
}

const runtimeGate = "runtime.halfResActive && runtime.temporalActive";
const lowerMutants = [
  [
    "restored preset-only gate",
    () => "const jitterBit = preset.jitterEnabled ? CLOUD_QF_JITTER : 0;",
  ],
  [
    "bypassed half-resolution prerequisite",
    (gate) =>
      gate.replace(
        runtimeGate,
        "(true || runtime.halfResActive) && runtime.temporalActive",
      ),
  ],
  [
    "bypassed temporal prerequisite",
    (gate) =>
      gate.replace(
        runtimeGate,
        "runtime.halfResActive && (true || runtime.temporalActive)",
      ),
  ],
  [
    "unreachable lower-tier jitter",
    (gate) =>
      gate.replace(
        runtimeGate,
        "false && runtime.halfResActive && runtime.temporalActive",
      ),
  ],
  [
    "bypassed requested jitter-off",
    (gate) =>
      gate.replace(
        "preset.jitterEnabled &&",
        "(true || preset.jitterEnabled) &&",
      ),
  ],
];

for (const [name, change] of lowerMutants) {
  test("inertness control detects " + name, () => {
    const mutant = mutateJitterGate(change);
    assert.throws(
      () => assertLowerHistoryContract(mutant),
      /tier [12], half=/,
      "the executable allocation contract must reject " + name,
    );
  });
}

test("inertness control detects unreachable cinematic spatial jitter", () => {
  // The cinematic clause names tier 3 exactly: tier 4 (half resolution,
  // temporal) takes jitter only through the runtime clause.
  const mutant = mutateJitterGate((gate) =>
    gate.replace("preset.tier === 3", "false && preset.tier === 3"),
  );
  assert.throws(
    () => assertCinematicContract(mutant),
    /requested cinematic jitter survives actual allocation outcomes/,
  );
});
