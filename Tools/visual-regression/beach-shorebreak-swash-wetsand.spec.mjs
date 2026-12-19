// beach-shorebreak-swash-wetsand.spec.mjs — Wave 6 (6A+6B) & Wave 7 verification suite.
// @purpose Pins Naga v27 WGSL validity across all Wave 6-7 shaders, GlobeTerrain SFU <= 245,
// zero forbidden datum/tide tokens in ocean shaders, default-OFF enableShorebreakRibbons on
// OceanSurfacePrimitive & GlobeWaterOcean, SWE real bathymetry ingest, dry 0.90 G-buffer
// roughness, Karis/Reinhard linear-HDR SSR weights, and WebGPUOceanRenderer < 950L cap.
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
const { ShaderDefineExt } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);

describe("Wave 6 & Wave 7 Naga WGSL Validation and Shader Contracts", () => {
  it("validates OceanSurface, ShoreRibbons, Spindrift, GlobeTerrain, ModelPBR, and HDR SSR with Naga v27", async () => {
    const oceanRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    );
    const oceanVariants = [
      [0, 0],
      [ShaderDefine.LOG_DEPTH, 0],
      [0, ShaderDefineHi.OCEAN_WHOLE_EARTH_CDLOD],
      [ShaderDefine.LOG_DEPTH, ShaderDefineHi.OCEAN_WHOLE_EARTH_CDLOD],
    ];
    for (const [lo, hi] of oceanVariants) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(preprocess(oceanRaw, lo, hi, 0)),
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

    const spindriftRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSpindrift.wgsl"),
      "utf8",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(spindriftRaw),
      "Naga failed OceanSpindrift.wgsl",
    );

    const ssrRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      ),
      "utf8",
    );
    for (const lo of [0, ShaderDefine.LOG_DEPTH]) {
      for (const ext of [0, ShaderDefineExt.SHADER_F16]) {
        assert.doesNotThrow(
          () => naga.validate_wgsl(preprocess(ssrRaw, lo, 0, ext)),
          `Naga failed ScreenSpaceReflections lo=${lo} ext=${ext}`,
        );
      }
    }

    const ssrTempRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/SSRTemporalFilter.wgsl",
      ),
      "utf8",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(ssrTempRaw),
      "Naga failed SSRTemporalFilter.wgsl",
    );

    const clChunk = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/chunks/structs/ClusteredLighting.wgsl",
      ),
      "utf8",
    )
      .split("__CL_GROUP__")
      .join("3");
    const modelRaw = `${clChunk}\n${readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
      "utf8",
    )}`;
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(modelRaw, 0, 0, 0)),
      "Naga failed ModelPBRComplete base",
    );
    assert.doesNotThrow(
      () =>
        naga.validate_wgsl(
          preprocess(
            modelRaw,
            ShaderDefine.LOG_DEPTH,
            ShaderDefineHi.MODEL_HAS_COLOR,
            0,
          ),
        ),
      "Naga failed ModelPBRComplete LOG_DEPTH+COLOR",
    );

    const globeRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const enhHi =
      ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.WATER_TOROIDAL_CLIPMAP;
    for (const lo of [0, ShaderDefine.LOG_DEPTH, ShaderDefine.CAPTURE_MODE]) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(preprocess(globeRaw, lo, enhHi, 0)),
        `Naga failed GlobeTerrain ENHANCED_OCEAN+CLIPMAP lo=${lo}`,
      );
    }
  });

  it("enforces GlobeTerrain SFU <= 245, marine inland-water exclusion, and wet-sand Slot-1 SSR mirror", () => {
    const globeRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const stripped = globeRaw
      .replace(/\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const sfuMatches =
      stripped.match(
        /\b(exp|pow|sin|cos|atan2|asin|acos|log|log2|sqrt)\s*\(/g,
      ) || [];
    assert.ok(
      sfuMatches.length <= 245,
      `GlobeTerrain SFU cap exceeded: ${sfuMatches.length} > 245`,
    );
    // Clipmap ocean typeCode == 1u must NOT be misclassified as inland water
    assert.match(
      globeRaw,
      /clipSample\.waterTypeCode\s*>=\s*2u\s*&&\s*clipSample\.waterTypeCode\s*<=\s*4u/,
    );
    // Swash & wet-sand mirror must exclude inland water and altitudes > 12 m
    assert.match(
      globeRaw,
      /if\s*\(!dryLandFastExit\s*&&\s*!isFragInlandWater\s*&&\s*safeFragHeight\s*<=\s*12\.0\)/,
    );
    // Wet sand must write glossy mirror roughness (0.045) & terrain normal to Slot-1 G-buffer
    assert.match(globeRaw, /let\s+wetTargetRough\s*=\s*mix\(0\.42,\s*0\.045/);
    assert.match(
      globeRaw,
      /g_enhancedWaterRoughness\s*=\s*mix\(wetTargetRough/,
    );
    assert.match(globeRaw, /g_enhancedWaterCoverage\s*=\s*mergedCov/);
  });

  it("forbids datum/tide tokens in ocean shaders & chunks and pins Snell's window + Slot-1 alpha gate", () => {
    const forbidden = /\b(tide|geoid|undulation|datum)\b/i;
    const files = [
      "Shaders/WebGPU/Ocean/OceanSurface.wgsl",
      "Shaders/WebGPU/Ocean/OceanShoreRibbons.wgsl",
      "Renderer/WebGPU/WebGPUWgslBeachSurfChunks.ts",
      "Renderer/WebGPU/WebGPUOceanShoreRibbons.ts",
    ];
    for (const rel of files) {
      const src = readFileSync(path.join(engineSourceDir, rel), "utf8");
      const m = src.match(forbidden);
      assert.equal(
        m,
        null,
        `Forbidden datum/tide token ${m?.[0]} found in ${rel}`,
      );
    }
    const oceanSrc = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    );
    assert.match(oceanSrc, /let\s+cameraSubmerged\s*=/);
    assert.match(
      oceanSrc,
      /mix\(0\.90,\s*rawWaterRoughness,\s*smoothstep\(0\.15,\s*0\.55,\s*surfaceAlpha\)\)/,
    );
  });

  it("enforces dry 0.90 G-buffer roughness, Karis/Reinhard HDR SSR weights, and renderer line cap", () => {
    const modelSrc = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Model/ModelPBRComplete.wgsl"),
      "utf8",
    );
    assert.match(
      modelSrc,
      /out\.normalRoughness\s*=\s*vec4<f32>\(geomNormalEC,\s*0\.90\)/,
    );
    assert.match(
      modelSrc,
      /silhouetteOut\.normalRoughness\s*=\s*vec4<f32>\(geomNormalEC,\s*0\.90\)/,
    );
    assert.match(
      modelSrc,
      /select\(0\.90,\s*mix\(0\.90,\s*0\.08,\s*waterSceneSample\.wetness\),\s*waterSceneSample\.enabled\)/,
    );

    const ellipSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUEllipsoidPrimitiveRenderer.ts",
      ),
      "utf8",
    );
    assert.match(
      ellipSrc,
      /out\.normalRoughness\s*=\s*vec4<f32>\(n,\s*0\.90\)/,
    );

    const ssrSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
      ),
      "utf8",
    );
    assert.match(
      ssrSrc,
      /let\s+karisW\s*=\s*1\.0\s*\/\s*\(1\.0\s*\+\s*sLumaRaw\)/,
    );
    assert.match(
      ssrSrc,
      /let\s+cLumaTm\s*=\s*cLumaRaw\s*\/\s*\(1\.0\s*\+\s*cLumaRaw\)/,
    );

    const ssrTempSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/PostProcess/SSRTemporalFilter.wgsl",
      ),
      "utf8",
    );
    assert.match(
      ssrTempSrc,
      /let\s+relStd\s*=\s*length\(stddev\)\s*\/\s*\(1\.0\s*\+\s*meanLuma\)/,
    );
    assert.match(
      ssrTempSrc,
      /let\s+sceneLumaTm\s*=\s*sceneLuma\s*\/\s*\(1\.0\s*\+\s*sceneLuma\)/,
    );

    const oceanRendererLines = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUOceanRenderer.ts"),
      "utf8",
    ).split(/\r?\n/).length;
    assert.ok(
      oceanRendererLines <= 950,
      `WebGPUOceanRenderer.ts exceeds 950L cap: ${oceanRendererLines}`,
    );
  });
});

describe("Wave 6A Neutral Defaults & Real Bathymetry SWE Wiring", () => {
  it("keeps enableShorebreakRibbons OFF by default on OceanSurfacePrimitive and GlobeWaterOcean", () => {
    const primSrc = readFileSync(
      path.join(engineSourceDir, "Scene/OceanSurfacePrimitive.js"),
      "utf8",
    );
    assert.match(
      primSrc,
      /this\.enableShorebreakRibbons\s*=\s*options\.enableShorebreakRibbons\s*\?\?\s*false/,
    );
    const facadeSrc = readFileSync(
      path.join(engineSourceDir, "Scene/GlobeWaterOcean.js"),
      "utf8",
    );
    assert.match(facadeSrc, /this\._enableShorebreakRibbons\s*=\s*false/);
    assert.match(
      facadeSrc,
      /enableShorebreakRibbons:\s*this\._enableShorebreakRibbons/,
    );
  });

  it("ingests real augmentWaterMask bathymetry into CoastalShallowWaterSolver.rebuildBathymetryFromClipmap", async () => {
    const { CoastalShallowWaterSolver } = await importBundledTs(
      "Scene/CoastalShallowWaterSolver.ts",
    );
    const solver = new CoastalShallowWaterSolver({
      gridSize: 16,
      cellSizeMeters: 5.0,
    });
    const fakeProvider = {
      augmentWaterMask(_base, _rect, size) {
        const rgba = new Uint8Array(size * size * 4);
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            const idx = (y * size + x) * 4;
            const isSea = x >= size / 2;
            rgba[idx] = isSea ? 255 : 0; // water mask
            rgba[idx + 1] = isSea ? 1 : 0; // ocean typeCode
            // Encode shallow shelf to deeper water in sqrt(depth / 11000) blue channel
            rgba[idx + 2] = isSea ? Math.min(255, 6 + (x - size / 2) * 3) : 0;
            rgba[idx + 3] = 255;
          }
        }
        const result = new Uint8Array(size * size);
        result._rgbaHydroData = rgba;
        return result;
      },
    };
    solver.rebuildBathymetryFromClipmap(fakeProvider, -2.78, 0.387);
    let hasLand = false;
    let hasSea = false;
    const depths = new Set();
    const bed = solver.bed ?? solver._bed;
    for (let i = 0; i < bed.length; i++) {
      const z = bed[i];
      if (z > 0.0) hasLand = true;
      if (z < -0.5) hasSea = true;
      depths.add(Math.round(z * 10));
    }
    assert.equal(
      hasLand,
      true,
      "SWE bathymetry should represent dry beach (> 0)",
    );
    assert.equal(
      hasSea,
      true,
      "SWE bathymetry should represent submerged shelf (< -0.5)",
    );
    assert.ok(
      depths.size >= 4,
      `SWE bathymetry should vary across shelf instead of constant -4 m (got ${depths.size} distinct depths)`,
    );
  });
});
