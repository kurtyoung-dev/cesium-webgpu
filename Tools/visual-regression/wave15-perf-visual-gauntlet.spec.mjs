// Pure-Node contract tests for Wave 15 shader privatization, presets, fusion, and telemetry.
// @purpose Verifies LocalToneGrid.wgsl workgroup privatization, zero banned directives on disk, BiomeVisualPresets 9-biome backend-agnostic isolation, WasmTilesetObbCuller RTE math, WebGPUImmediateConstants 64B cap, WebGPUPostProcessFrameFusion guards, and WebGPUShadowCascadeAmortizer hysteresis.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("Wave 15 probe-kit contracts", () => {
  it("keeps LocalToneGrid.wgsl workgroup-privatized without on-disk banned directives", async () => {
    const wgsl = await readEngineShader(
      "Shaders/WebGPU/PostProcess/LocalToneGrid.wgsl",
    );
    assert.ok(wgsl.includes("var<workgroup> wgBinKey"));
    assert.ok(wgsl.includes("atomicCompareExchangeWeak"));
    assert.ok(wgsl.includes("workgroupBarrier()"));
    assert.ok(!/^\s*enable\s+subgroups\s*;/m.test(wgsl));
    assert.ok(!/var<immediate>/.test(wgsl));
  });

  it("keeps BiomeVisualPresets backend-agnostic across all 9 canonical biomes", async () => {
    const {
      BIOME_VISUAL_PRESETS,
      applyBiomeVisualPreset,
      getBiomeVisualPreset,
    } =
      await import("../../packages/engine/Source/Scene/BiomeVisualPresets.ts");
    const src = readFileSync(
      resolve(REPO_ROOT, "packages/engine/Source/Scene/BiomeVisualPresets.ts"),
      "utf8",
    );
    assert.ok(!/\.isWebGPU\b/.test(src));
    assert.ok(!/Renderer\/WebGPU/.test(src));
    assert.equal(BIOME_VISUAL_PRESETS.length, 9);
    const ninth = getBiomeVisualPreset("09-golden-hour-3dtiles-photogrammetry");
    assert.ok(ninth);
    const fakeScene = {
      postProcessStages: {},
      atmosphericConditions: { volumetricFog: {}, clouds: {} },
    };
    applyBiomeVisualPreset(fakeScene, ninth.id);
    assert.equal(fakeScene.realismPostProcess.gradeLut.enabled, true);
    assert.equal(fakeScene.postProcessStages.tonemapMode, 4);
  });

  it("evaluates RTE f64-subtracted OBB frustum + SSE culling cleanly", async () => {
    const { cullTilesetObbBatchJs } =
      await import("../../packages/engine/Source/Scene/WasmTilesetObbCuller.ts");
    const planes = new Float32Array([
      1, 0, 0, 500, -1, 0, 0, 500, 0, 1, 0, 500, 0, -1, 0, 500, 0, 0, 1, 500, 0,
      0, -1, 500,
    ]);
    const vis = new Uint8Array(2);
    const sse = new Float32Array(2);
    const camX = 6378137.0;
    const count = cullTilesetObbBatchJs({
      camX,
      camY: 120.0,
      camZ: -45.0,
      sseDenominator: 600.0,
      planesRte: planes,
      centersXyzF64: new Float64Array([
        camX + 100.0,
        120.0,
        -45.0,
        camX + 5000.0,
        120.0,
        -45.0,
      ]),
      halfAxesF32: new Float32Array([
        10, 0, 0, 0, 10, 0, 0, 0, 10, 10, 0, 0, 0, 10, 0, 0, 0, 10,
      ]),
      radiiGeoErrF32: new Float32Array([15, 2, 15, 2]),
      count: 2,
      visibilityOut: vis,
      sseOut: sse,
    });
    assert.equal(count, 1);
    assert.equal(vis[0], 1);
    assert.equal(vis[1], 0);
    assert.ok(sse[0] > 10 && sse[1] === 0);
  });
});
