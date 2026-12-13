// WebGPUShaderPreprocessorIncludeSpec.mjs — Verifies //>>include expansion
// in WebGPUShaderPreprocessor (chunk lookup, once-only dedup, cycle detection,
// unknown chunk error, //>>ifdef interaction, and atmosphere compute shaders).
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  engineSourceDir,
  importBundledTs,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

const { naga, defaultVariant } = await loadNagaAndPreprocess();
const { ShaderDefine } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { preprocess } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const {
  getWgslIncludeVersion,
  registerWgslIncludeChunk,
  resolveWgslIncludeChunk,
} = await importBundledTs("Renderer/WebGPU/WebGPUWgslIncludeChunks.ts");

describe("WebGPUShaderPreprocessor //>>include directive", () => {
  it("expands registered chunks and supports single-quote + indented syntax", () => {
    const srcDouble = [
      "const PI: f32 = 3.141592653589793;",
      '//>>include "chunks/functions/csm_atmosphereCommon"',
      "fn mainFn() -> f32 { return rayleighPhase(0.0); }",
    ].join("\n");
    const outDouble = preprocess(srcDouble, 0);
    assert.ok(outDouble.includes("fn raySphereIntersect("));
    assert.ok(outDouble.includes("fn rayleighPhase("));
    assert.ok(!outDouble.includes("//>>include"));

    const srcSingle = [
      "const PI: f32 = 3.141592653589793;",
      "  //>>include 'chunks/functions/csm_atmosphereCommon'",
    ].join("\n");
    const outSingle = preprocess(srcSingle, 0);
    assert.ok(outSingle.includes("fn miePhase("));
    assert.ok(!outSingle.includes("//>>include"));
  });

  it("deduplicates repeated includes (once-only semantics)", () => {
    const src = [
      "const PI: f32 = 3.141592653589793;",
      '//>>include "chunks/functions/csm_atmosphereCommon"',
      '//>>include "chunks/functions/csm_atmosphereCommon"',
    ].join("\n");
    const out = preprocess(src, 0);
    const occurrences = out.split("fn raySphereIntersect(").length - 1;
    assert.equal(occurrences, 1);
  });

  it("deduplicates diamond transitive includes cleanly", () => {
    registerWgslIncludeChunk(
      "test/diamondBase",
      "fn diamondBaseHelper() -> f32 { return 1.0; }",
    );
    registerWgslIncludeChunk(
      "test/diamondLeft",
      '//>>include "test/diamondBase"\nfn leftHelper() -> f32 { return diamondBaseHelper(); }',
    );
    registerWgslIncludeChunk(
      "test/diamondRight",
      '//>>include "test/diamondBase"\nfn rightHelper() -> f32 { return diamondBaseHelper(); }',
    );
    const out = preprocess(
      '//>>include "test/diamondLeft"\n//>>include "test/diamondRight"',
      0,
    );
    assert.equal(out.split("fn diamondBaseHelper(").length - 1, 1);
    assert.ok(out.includes("fn leftHelper("));
    assert.ok(out.includes("fn rightHelper("));
  });

  it("throws an explicit error on unknown include chunks", () => {
    const src = '//>>include "chunks/functions/does_not_exist"';
    assert.throws(
      () => preprocess(src, 0),
      /unknown \/\/>>include "chunks\/functions\/does_not_exist"/,
    );
  });

  it("detects cyclic include graphs with chain diagnostics", () => {
    registerWgslIncludeChunk("test/cycleA", '//>>include "test/cycleB"');
    registerWgslIncludeChunk("test/cycleB", '//>>include "test/cycleA"');
    assert.throws(
      () => preprocess('//>>include "test/cycleA"', 0),
      /cyclic \/\/>>include "test\/cycleA"/,
    );
  });

  it("supports //>>ifdef directives both inside included chunks and around call sites", () => {
    registerWgslIncludeChunk(
      "test/conditionalChunk",
      [
        "fn alwaysHere() -> f32 { return 1.0; }",
        "//>>ifdef LOG_DEPTH",
        "fn logDepthExtra() -> f32 { return 2.0; }",
        "//>>else",
        "fn linearDepthFallback() -> f32 { return 3.0; }",
        "//>>endif",
      ].join("\n"),
    );

    const withBit = preprocess(
      '//>>include "test/conditionalChunk"',
      ShaderDefine.LOG_DEPTH,
    );
    assert.ok(withBit.includes("fn logDepthExtra("));
    assert.ok(!withBit.includes("fn linearDepthFallback("));

    const withoutBit = preprocess('//>>include "test/conditionalChunk"', 0);
    assert.ok(!withoutBit.includes("fn logDepthExtra("));
    assert.ok(withoutBit.includes("fn linearDepthFallback("));
  });

  it("bumps chunk version when chunks are re-registered so cache never serves stale text", () => {
    const v0 = getWgslIncludeVersion();
    registerWgslIncludeChunk("test/mutable", "fn ver() -> u32 { return 1u; }");
    const v1 = getWgslIncludeVersion();
    assert.ok(v1 > v0);
    assert.ok(resolveWgslIncludeChunk("test/mutable").includes("return 1u;"));
    assert.ok(
      preprocess('//>>include "test/mutable"', 0).includes("return 1u;"),
    );

    registerWgslIncludeChunk("test/mutable", "fn ver() -> u32 { return 2u; }");
    assert.ok(
      preprocess('//>>include "test/mutable"', 0).includes("return 2u;"),
    );
  });

  it("expands csm_atmosphereCommon cleanly in AtmosphereLUT and AerialPerspectiveFroxel and validates in Naga", () => {
    for (const rel of [
      "Shaders/WebGPU/Compute/AtmosphereLUT.wgsl",
      "Shaders/WebGPU/Compute/AerialPerspectiveFroxel.wgsl",
    ]) {
      const raw = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.ok(raw.includes("csm_atmosphereCommon"));
      const wgsl = defaultVariant(raw);
      assert.ok(!wgsl.includes("//>>include"));
      assert.ok(wgsl.includes("fn raySphereIntersect("));
      assert.ok(wgsl.includes("fn ozoneDensity("));
      assert.doesNotThrow(
        () => naga.validate_wgsl(wgsl),
        `${rel} failed Naga v27 validation after //>>include expansion`,
      );
    }
  });

  it("expands csm_postDepth / csm_loadDepthUv in the 7 PostProcess shaders and validates in Naga", () => {
    for (const rel of [
      "Shaders/WebGPU/PostProcess/AmbientOcclusionGenerate.wgsl",
      "Shaders/WebGPU/PostProcess/BilateralBlur1D.wgsl",
      "Shaders/WebGPU/PostProcess/ContactShadows.wgsl",
      "Shaders/WebGPU/PostProcess/DepthOfField.wgsl",
      "Shaders/WebGPU/PostProcess/GTAOGenerate.wgsl",
      "Shaders/WebGPU/PostProcess/GodRayGenerate.wgsl",
      "Shaders/WebGPU/PostProcess/SSGIGenerate.wgsl",
    ]) {
      const raw = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.ok(raw.includes("csm_postDepth"));
      const wgsl = defaultVariant(raw);
      assert.ok(!wgsl.includes("//>>include"));
      assert.ok(wgsl.includes("fn logDepthReverse("));
      assert.doesNotThrow(
        () => naga.validate_wgsl(wgsl),
        `${rel} failed Naga v27 validation after //>>include expansion`,
      );
    }
  });

  it("expands csm_fullscreenQuadVS cleanly across all 9 migrated PostProcess shaders (including f16 variants) and validates in Naga", () => {
    for (const rel of [
      "Shaders/WebGPU/PostProcess/AmbientOcclusionModulate.wgsl",
      "Shaders/WebGPU/PostProcess/BilateralBlur1D.wgsl",
      "Shaders/WebGPU/PostProcess/BloomComposite.wgsl",
      "Shaders/WebGPU/PostProcess/BrightPass.wgsl",
      "Shaders/WebGPU/PostProcess/DepthOfField.wgsl",
      "Shaders/WebGPU/PostProcess/GaussianBlur1D.wgsl",
      "Shaders/WebGPU/PostProcess/GodRayComposite.wgsl",
      "Shaders/WebGPU/PostProcess/SSGIComposite.wgsl",
      "Shaders/WebGPU/PostProcess/SunBrightPass.wgsl",
    ]) {
      const raw = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.ok(raw.includes("csm_fullscreenQuadVS"));
      const wgsl = defaultVariant(raw);
      assert.ok(!wgsl.includes("//>>include"));
      assert.ok(wgsl.includes("fn vertexMain("));
      assert.ok(wgsl.includes("struct VertexOutput"));
      assert.doesNotThrow(
        () => naga.validate_wgsl(wgsl),
        `${rel} failed Naga v27 validation after csm_fullscreenQuadVS expansion`,
      );
    }
  });
});
