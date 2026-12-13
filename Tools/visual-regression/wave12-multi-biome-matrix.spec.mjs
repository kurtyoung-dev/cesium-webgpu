// wave12-multi-biome-matrix.spec.mjs — Pure-Node contract tests for Wave 12 diagnostics and biome matrix.
// @purpose Verifies frame-graph-hash-bisector (NIST SHA-256 vector, O(log N) pass isolation), oklab-region-look-fitter (round-trip accuracy, bounded perceptual look fit), wave12-multi-biome-steps (8 canonical biomes + verdict gating), and Wave 12 WGSL standalone contracts.
// @status ACTIVE

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import {
  bisectFrameGraphHashes,
  hashRgbaSubrect,
  sha256Hex,
} from "./lib/frame-graph-hash-bisector.mjs";
import {
  evaluateOklabRegionParity,
  fitRegionalOklabLook,
  oklabToLinearSrgb,
  srgbToOklab,
} from "./lib/oklab-region-look-fitter.mjs";
import {
  WAVE12_BIOME_STEPS,
  judgeWave12BiomeRecord,
} from "./lib/wave12-multi-biome-steps.mjs";

describe("frame-graph-hash-bisector contracts", () => {
  it("matches NIST FIPS 180-4 SHA-256 test vector and crops RGBA subrects", () => {
    const abc = new TextEncoder().encode("abc");
    assert.equal(
      sha256Hex(abc),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < rgba.length; i++) {
      rgba[i] = i & 255;
    }
    const r = hashRgbaSubrect(rgba, 4, 4, { x: 1, y: 1, width: 2, height: 2 });
    assert.equal(r.byteLength, 16);
    assert.equal(r.sha256.length, 64);
  });

  it("isolates the exact first diverging FrameGraph pass in O(log N) steps", () => {
    const base = Array.from({ length: 16 }, (_, i) => ({
      passId: `Pass-${i}`,
      sha256: `hash-${i}`,
    }));
    const cand = base.map((p, i) =>
      i >= 11 ? { passId: p.passId, sha256: `mut-${i}` } : p,
    );
    const res = bisectFrameGraphHashes(base, cand);
    assert.equal(res.identical, false);
    assert.equal(res.firstDivergentIndex, 11);
    assert.equal(res.firstDivergentPassId, "Pass-11");
    assert.ok(res.stepsInspected <= 6);
  });
});

describe("oklab-region-look-fitter contracts", () => {
  it("preserves Oklab <-> sRGB round-trip and fits bounded regional looks", () => {
    const lab = srgbToOklab(0.35, 0.62, 0.88);
    assert.ok(lab.L > 0.5 && lab.L < 0.8);
    const lin = oklabToLinearSrgb(lab.L, lab.a, lab.b);
    assert.ok(lin.b > lin.g && lin.g > lin.r);

    const a = new Uint8Array(8 * 8 * 4);
    const b = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < 64; i++) {
      a[i * 4] = 90;
      a[i * 4 + 1] = 130;
      a[i * 4 + 2] = 190;
      a[i * 4 + 3] = 255;
      b[i * 4] = 100;
      b[i * 4 + 1] = 140;
      b[i * 4 + 2] = 200;
      b[i * 4 + 3] = 255;
    }
    const parity = evaluateOklabRegionParity(a, b, 8, 8);
    assert.equal(parity.withinGate, true);

    const fit = fitRegionalOklabLook(
      { meanL: 0.42, meanA: -0.02, meanB: -0.05, meanChroma: 0.054 },
      { meanL: 0.56, meanA: -0.03, meanB: -0.07, meanChroma: 0.076 },
    );
    assert.ok(fit.lGain > 1.0 && fit.lGain <= 1.28);
    assert.ok(fit.chromaScale > 1.0 && fit.chromaScale <= 1.3);
  });
});

describe("wave12-multi-biome-steps and shader hygiene", () => {
  it("defines 8 distinct global biomes and enforces syncFallbacks === 0", () => {
    assert.equal(WAVE12_BIOME_STEPS.length, 8);
    const ids = new Set(WAVE12_BIOME_STEPS.map((s) => s.id));
    assert.equal(ids.size, 8);

    const good = judgeWave12BiomeRecord({
      renderer: "webgpu",
      step: "open-ocean-beaufort7",
      frame: { nonBlackFraction: 0.8, colourBuckets: 40 },
      gate: { errors: [] },
      consoleErrors: [],
      stepSyncDelta: 0,
      warmup: {
        backend: "webgpu",
        wrongModuleHits: 0,
        failed: 0,
        syncFallbacks: 0,
      },
    });
    assert.equal(good.pass, true);

    const bad = judgeWave12BiomeRecord({
      renderer: "webgpu",
      step: "arid-desert-dust-mirage",
      frame: { nonBlackFraction: 0.8, colourBuckets: 40 },
      gate: { errors: [] },
      consoleErrors: [],
      stepSyncDelta: 2,
      warmup: {
        backend: "webgpu",
        wrongModuleHits: 0,
        failed: 0,
        syncFallbacks: 2,
      },
    });
    assert.equal(bad.pass, false);
  });

  it("keeps all 4 Wave 12 WGSL shaders free of //>>ifdef macros", () => {
    const sources = [
      readEngineShader("Shaders/WebGPU/Compute/PlumeFluidSim.wgsl"),
      readEngineShader("Shaders/WebGPU/Primitive/VolumetricPlumeRaymarch.wgsl"),
      readEngineShader("Shaders/WebGPU/Compute/AmbientProbeRelight.wgsl"),
      readEngineShader("Shaders/WebGPU/Primitive/AmbientProbeApply.wgsl"),
    ];
    for (const src of sources) {
      assert.ok(
        !src.includes("//>>ifdef"),
        "Wave 12 WGSL must remain standalone",
      );
    }
  });
});
