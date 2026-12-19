// wave8-all-pillars-and-reversez.spec.mjs — Wave 8A-8E verification suite.
// @purpose Pins: (8A) Reverse-Z PrimitiveMat*Lit logDepth struct + matte 0.90 roughness +
// GlobeTerrain dead-ocean skip under FFT lid; (8B) OceanSurface depth-softened shoreline +
// GlobeTerrain smooth +/-22 m coastal SDF wet-sand mirror + 32/32 default-variant byte identity;
// (8C) ProceduralWeatherMap Naga + CloudCirrusDeck orbital outflow + planetary shadow absorption;
// (8D/8E) Lunar cloud silver-blue direct scatter + OceanSurface non-black nocturnal ocean floor.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  loadNagaAndPreprocess,
} from "../../packages/engine/Specs/Renderer/WebGPU/wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, ShaderDefine, ShaderDefineHi } =
  await loadNagaAndPreprocess();

describe("Wave 8A: Reverse-Z PrimitiveMat*Lit, Matte 0.90 & FFT Dead-Ocean Skip", () => {
  it("declares logDepth unconditionally in all 7 PrimitiveMat*Lit shaders and emits 0.90 matte roughness", () => {
    const files = [
      "PrimitiveMatImageLit.wgsl",
      "PrimitiveMatColorLit.wgsl",
      "PrimitiveMatCheckerLit.wgsl",
      "PrimitiveMatDotLit.wgsl",
      "PrimitiveMatFadeLit.wgsl",
      "PrimitiveMatGridLit.wgsl",
      "PrimitiveMatStripeLit.wgsl",
    ];
    for (const f of files) {
      const raw = readFileSync(
        path.join(engineSourceDir, "Shaders/WebGPU/Primitive", f),
        "utf8",
      );
      const revZ = preprocess(raw, 0, 0, 0);
      const logD = preprocess(raw, ShaderDefine.LOG_DEPTH, 0, 0);
      assert.match(
        revZ,
        /logDepth:\s*vec4<f32>/,
        `${f} must retain logDepth member when LOG_DEPTH is off (Reverse-Z)`,
      );
      assert.match(
        logD,
        /logDepth:\s*vec4<f32>/,
        `${f} must retain logDepth member when LOG_DEPTH is on`,
      );
    }
    const imgLit = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Primitive/PrimitiveMatImageLit.wgsl",
      ),
      "utf8",
    );
    const colLit = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Primitive/PrimitiveMatColorLit.wgsl",
      ),
      "utf8",
    );
    assert.match(
      imgLit,
      /mrtOut\.normalRoughness\s*=\s*vec4<f32>\(normalize\(input\.worldNormal\),\s*0\.90\)/,
    );
    assert.match(
      colLit,
      /mrtOut\.normalRoughness\s*=\s*vec4<f32>\(normalize\(input\.worldNormal\),\s*0\.90\)/,
    );
  });

  // The enhanced ocean block runs on every water fragment, as on main: a skip
  // on a small mix weight would also skip the weighted colour, coverage and
  // G-buffer normal writes on anti-aliased coast edges.
  it("blends the enhanced ocean by the FFT lid weight with no skip gate while keeping 32 default variants clean", () => {
    const globe = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    assert.match(
      globe,
      /let\s+oceanMixWeight\s*=\s*coastCoverage\s*\*\s*fftCoastalSeabedBlend;/,
    );
    assert.ok(
      !/if\s*\(\s*oceanMixWeight\s*>/.test(globe),
      "no skip gate on the ocean mix weight",
    );
    const enhanced = preprocess(
      globe,
      0,
      ShaderDefineHi.ENHANCED_OCEAN,
      0,
    ).replace(/\/\/.*$/gm, "");
    const blockStart = enhanced.indexOf(
      "let skirtSafeFloor = vec3<f32>(0.012, 0.042, 0.068);",
    );
    const blockEnd = enhanced.indexOf(
      "color = mix(color, shadedOceanColor, oceanMixWeight);",
    );
    assert.ok(blockStart >= 0 && blockEnd > blockStart, "enhanced ocean block");
    const block = enhanced.slice(blockStart, blockEnd);
    assert.match(block, /let oceanColor = computeEnhancedOcean\(/);
    assert.ok(!/\bif\s*\(/.test(block), "the ocean block runs unconditionally");
    assert.match(
      block,
      /enhancedWaterSkyKeep =\s*oceanMixWeight \*[\s\S]*?g_enhancedWaterCoverage = oceanMixWeight;\s*shadedWaterCoverage = oceanMixWeight;\s*$/,
      "the sky keep, G-buffer coverage and shaded coverage take the mix weight",
    );
    // Ensure default variant (definesHi == 0) never contains Wave 8A/8B enhanced-only code
    const defVariant = preprocess(globe, 0, 0, 0);
    assert.ok(!defVariant.includes("oceanMixWeight"));
    assert.ok(!defVariant.includes("beachHydro"));
  });
});

describe("Wave 8B-8E: Smooth Beach SDF, Orbital Cirrus/Shadows & Lunar Night Sea", () => {
  it("validates ProceduralWeatherMap, OceanSurface, ShoreRibbons, and GlobeTerrain via Naga v27", async () => {
    const weatherSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/ProceduralWeatherMap.wgsl",
      ),
      "utf8",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(weatherSrc),
      "Naga failed ProceduralWeatherMap.wgsl",
    );

    const oceanSrc = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    );
    assert.match(
      oceanSrc,
      /let\s+colDepth\s*=\s*shoreSceneZ\s*-\s*shoreWaterZ/,
    );
    assert.match(oceanSrc, /let\s+nightNavyFloor\s*=/);
    for (const [lo, hi] of [
      [0, 0],
      [ShaderDefine.LOG_DEPTH, 0],
      [0, ShaderDefineHi.OCEAN_WHOLE_EARTH_CDLOD],
      [ShaderDefine.LOG_DEPTH, ShaderDefineHi.OCEAN_WHOLE_EARTH_CDLOD],
    ]) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(preprocess(oceanSrc, lo, hi, 0)),
        `Naga failed OceanSurface lo=${lo} hi=${hi}`,
      );
    }

    const { OCEAN_SHORE_RIBBON_WGSL } = await importBundledTs(
      "Renderer/WebGPU/WebGPUOceanShoreRibbons.ts",
    );
    for (const lo of [0, ShaderDefine.LOG_DEPTH, ShaderDefine.CAPTURE_MODE]) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(preprocess(OCEAN_SHORE_RIBBON_WGSL, lo, 0, 0)),
        `Naga failed OCEAN_SHORE_RIBBON_WGSL lo=${lo}`,
      );
    }

    const globeSrc = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const enhHi =
      ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.WATER_TOROIDAL_CLIPMAP;
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(globeSrc, 0, enhHi, 0)),
      "Naga failed GlobeTerrain ENHANCED_OCEAN+CLIPMAP",
    );
    const stripped = globeSrc
      .replace(/\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const sfus =
      stripped.match(
        /\b(exp|pow|sin|cos|atan2|asin|acos|log|log2|sqrt)\s*\(/g,
      ) || [];
    assert.ok(
      sfus.length <= 245,
      `GlobeTerrain SFU cap exceeded: ${sfus.length}`,
    );
  });

  it("wires Wave 8C orbital cirrus/shadow boosts and Wave 8E lunar rim scatter", () => {
    const cirrus = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Environment/CloudCirrusDeck.wgsl",
      ),
      "utf8",
    );
    assert.match(
      cirrus,
      /let\s+orbitFeatheryBoost\s*=\s*mix\(1\.0,\s*1\.48,\s*orbitalCirrusScale\)/,
    );

    const shadowSched = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUCloudShadowScheduled.ts",
      ),
      "utf8",
    );
    assert.match(shadowSched, /planetaryShadowMode\s*\?\s*0\.075\s*:\s*0\.04/);

    const cloudLight = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Environment/CloudLightingAndTransport.wgsl",
      ),
      "utf8",
    );
    assert.match(
      cloudLight,
      /vec3<f32>\(0\.68,\s*0\.80,\s*1\.0\)\s*\*\s*\(scale\s*\*\s*0\.58\)/,
    );
  });
});
