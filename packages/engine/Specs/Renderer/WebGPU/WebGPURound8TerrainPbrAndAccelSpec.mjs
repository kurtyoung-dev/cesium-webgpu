// Verifies ENU tangent-space RTE terrain PBR synthesis, TileUniforms layout,
// two-pass compute ProceduralWeatherMap, WASM projection & terrain-mesh bridges,
// and the permissive-license real-GIS showcase manifest.
// @status ACTIVE

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  loadNagaAndPreprocess,
  repoRoot,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, defaultVariant } = await loadNagaAndPreprocess();

const { ShaderDefineExt, ShaderDefineExt2, ShaderSourceId } =
  await importBundledTs("Renderer/WebGPU/WebGPUShaderDefines.ts");
const {
  TILE_UNIFORM_FLOATS,
  HAS_RAW_WATER_MASK_OFFSET,
  TERRAIN_PBR_CONTROL_OFFSET,
  TERRAIN_ENU_PHASE_OFFSET,
} = await importBundledTs("Renderer/WebGPU/WebGPUGlobeSurfaceTypes.ts");
const {
  WORLDCOVER_BIOME_TABLE,
  resolveGlobeTerrainPbrSynthesis,
  evaluateEnuTerrainPbrSynthesis,
} = await importBundledTs("Scene/GlobeSurfaceWeathering.ts");
const { WebGPUProceduralWeatherMapCompute } = await importBundledTs(
  "Renderer/WebGPU/WebGPUProceduralWeatherMapCompute.ts",
);
const { WasmProjectionBridge } = await importBundledTs(
  "Scene/WasmProjectionBridge.ts",
);
const { WasmTerrainMeshEncodeBridge } = await importBundledTs(
  "Scene/WasmTerrainMeshEncodeBridge.ts",
);

describe("WebGPU ENU Terrain PBR, Compute Weather Map & WASM Accelerators", () => {
  it("validates GlobeTerrain.wgsl (Ext2 default and PBR synthesis), ProceduralWeatherMap.wgsl, and WaterClipmapBake.wgsl through Naga v27", () => {
    const globeRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const waterClipRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/WaterClipmapBake.wgsl"),
      "utf8",
    );
    const weatherComputeRaw = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/ProceduralWeatherMap.wgsl",
      ),
      "utf8",
    );

    const cases = [
      ["GlobeTerrain default", preprocess(globeRaw, defaultVariant, 0, 0, 0)],
      [
        "GlobeTerrain + ENU PBR",
        preprocess(
          globeRaw,
          defaultVariant,
          0,
          0,
          ShaderDefineExt2.GLOBE_TERRAIN_PBR_SYNTHESIS,
        ),
      ],
      [
        "GlobeTerrain + Weathering + ENU PBR",
        preprocess(
          globeRaw,
          defaultVariant,
          0,
          ShaderDefineExt.GLOBE_SURFACE_WEATHERING,
          ShaderDefineExt2.GLOBE_TERRAIN_PBR_SYNTHESIS,
        ),
      ],
      ["ProceduralWeatherMap.wgsl", preprocess(weatherComputeRaw, 0)],
      ["WaterClipmapBake.wgsl", preprocess(waterClipRaw, 0)],
    ];

    for (const [label, code] of cases) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(code),
        `${label} failed Naga v27 validation`,
      );
    }
  });

  it("enforces zero-growth TileUniforms layout (500 floats) and default-off ENU terrain PBR behavior", () => {
    assert.equal(TILE_UNIFORM_FLOATS, 500);
    assert.equal(HAS_RAW_WATER_MASK_OFFSET, 496);
    assert.equal(TERRAIN_PBR_CONTROL_OFFSET, 497);
    assert.equal(TERRAIN_ENU_PHASE_OFFSET, 498);

    const offState = resolveGlobeTerrainPbrSynthesis({}, {});
    assert.equal(offState.active, false);
    assert.equal(offState.cliffStrength, 0);

    const onState = resolveGlobeTerrainPbrSynthesis(
      {
        enableTerrainPbrSynthesis: true,
        terrainPbrCliffStrength: 0.7,
        terrainPbrSnowlineMeters: 2200,
        terrainPbrWetShoreWidth: 0.2,
      },
      {},
    );
    assert.equal(onState.active, true);
    assert.ok(Math.abs(onState.cliffStrength - 0.7) < 1e-6);

    assert.ok(WORLDCOVER_BIOME_TABLE[10]);
    assert.ok(WORLDCOVER_BIOME_TABLE[50]);
    assert.ok(WORLDCOVER_BIOME_TABLE[60]);
    assert.ok(WORLDCOVER_BIOME_TABLE[80]);

    const steepRock = evaluateEnuTerrainPbrSynthesis({
      baseColor: [0.4, 0.45, 0.35],
      upDotN: 0.3,
      northAspect: 0.0,
      heightM: 1200,
      waterMask: 0.0,
      cliffStrength: 0.8,
      worldCoverClass: 60,
    });
    const snowyPeak = evaluateEnuTerrainPbrSynthesis({
      baseColor: [0.25, 0.25, 0.25],
      upDotN: 0.92,
      northAspect: 0.5,
      heightM: 3400,
      waterMask: 0.0,
      cliffStrength: 0.8,
      worldCoverClass: 70,
    });
    assert.ok(snowyPeak.color[2] > steepRock.color[2]);
    assert.ok(snowyPeak.roughness < steepRock.roughness);
  });

  it("dispatches 2 compute passes cleanly in WebGPUProceduralWeatherMapCompute and destroys resources", () => {
    assert.equal(ShaderSourceId.PROCEDURAL_WEATHER_MAP, 48);
    const fake = createFakeGpuDevice();
    const baker = new WebGPUProceduralWeatherMapCompute(fake.device);
    const targetTex = fake.device.createTexture({
      label: "WeatherTarget",
      size: [64, 32, 1],
      format: "rgba8unorm",
      usage:
        globalThis.GPUTextureUsage.TEXTURE_BINDING |
        globalThis.GPUTextureUsage.STORAGE_BINDING,
    });
    const ok = baker.generateIntoTexture(targetTex, 64, 32);
    assert.equal(ok, true);
    assert.equal(fake.computePasses.length, 2);
    assert.deepEqual(fake.computePasses[0].dispatches[0], [8, 4, 1]);
    assert.deepEqual(fake.computePasses[1].dispatches[0], [1, 32, 1]);

    const nonStorageTex = fake.device.createTexture({
      label: "NonStorageWeatherTarget",
      size: [64, 32, 1],
      format: "rgba8unorm",
      usage: globalThis.GPUTextureUsage.TEXTURE_BINDING,
    });
    assert.equal(baker.generateIntoTexture(nonStorageTex, 64, 32), false);
    baker.destroy();
  });

  it("verifies cesium_wasm_bg.wasm <= 350 KiB and WASM vs JS fallback parity for projection & terrain-mesh bridges", async () => {
    const pkgWasmPath = path.join(
      repoRoot,
      "packages/wasm/pkg/cesium_wasm_bg.wasm",
    );
    const workerWasmPath = path.join(
      repoRoot,
      "packages/engine/Source/ThirdParty/Workers/cesium_wasm_bg.wasm",
    );
    const workerStat = statSync(workerWasmPath);
    assert.ok(
      workerStat.size <= 358400,
      `cesium_wasm_bg.wasm exceeded 350 KiB ceiling: ${workerStat.size} bytes`,
    );
    const hasPkgWasm = existsSync(pkgWasmPath);
    if (hasPkgWasm) {
      assert.equal(statSync(pkgWasmPath).size, workerStat.size);
    }

    const pkgGluePath = path.join(repoRoot, "packages/wasm/pkg/cesium_wasm.js");
    const wasmPkg = existsSync(pkgGluePath)
      ? await import(pathToFileURL(pkgGluePath).href)
      : await importBundledTs("ThirdParty/Workers/cesium_wasm.js");
    const wasmBytes = readFileSync(hasPkgWasm ? pkgWasmPath : workerWasmPath);
    const exports = wasmPkg.initSync({ module: wasmBytes });
    assert.equal(typeof wasmPkg.batch_web_mercator_project, "function");
    assert.equal(typeof wasmPkg.batch_geodetic_to_ecef, "function");
    assert.equal(typeof wasmPkg.encode_terrain_vertices_rte, "function");
    assert.equal(typeof wasmPkg.compute_enu_tangents_batch, "function");

    // Verify WASM math directly matches WasmProjectionBridge & WasmTerrainMeshEncodeBridge JS fallbacks.
    const projBridge = new WasmProjectionBridge();
    const meshBridge = new WasmTerrainMeshEncodeBridge();
    const n = 4;
    const lonLat = new Float64Array([
      -2.13, 0.66, 0.13, 0.8, -2.78, 0.38, -0.52, 0.84,
    ]);
    const jsXy = new Float64Array(n * 2);
    projBridge.batchWebMercatorProject(lonLat, n, jsXy);

    const pPtr = wasmPkg.alloc_buffer_slot(16, n * 2 * 8 * 2);
    assert.ok(pPtr > 0);
    new Float64Array(exports.memory.buffer, pPtr, n * 2).set(lonLat);
    const pOutPtr = pPtr + n * 2 * 8;
    const pCount = wasmPkg.batch_web_mercator_project(pPtr, pOutPtr, n);
    assert.equal(pCount, n);
    const wasmXy = new Float64Array(exports.memory.buffer, pOutPtr, n * 2);
    for (let i = 0; i < n * 2; i++) {
      assert.ok(Math.abs(wasmXy[i] - jsXy[i]) < 1e-4);
    }
    wasmPkg.free_buffer_slot(16);

    const ecef = new Float64Array([
      6378137.5, 100.25, 250.75, 6378237.5, 200.5, 350.25, 6378337.5, -150.125,
      -400.5, 6378037.25, 420.75, 10.125,
    ]);
    const center = [6378137.0, 0.0, 0.0];
    const jsRtc = new Float32Array(n * 3);
    const jsHi = new Float32Array(n * 3);
    const jsLo = new Float32Array(n * 3);
    meshBridge.encodeTerrainVerticesRte(ecef, center, n, jsRtc, jsHi, jsLo);

    const mPtr = wasmPkg.alloc_buffer_slot(17, n * 3 * 8 + n * 3 * 4 * 3);
    assert.ok(mPtr > 0);
    new Float64Array(exports.memory.buffer, mPtr, n * 3).set(ecef);
    const rtcPtr = mPtr + n * 3 * 8;
    const hiPtr = rtcPtr + n * 3 * 4;
    const loPtr = hiPtr + n * 3 * 4;
    const mCount = wasmPkg.encode_terrain_vertices_rte(
      mPtr,
      center[0],
      center[1],
      center[2],
      rtcPtr,
      hiPtr,
      loPtr,
      n,
    );
    assert.equal(mCount, n);
    const wasmRtc = new Float32Array(exports.memory.buffer, rtcPtr, n * 3);
    for (let i = 0; i < n * 3; i++) {
      assert.ok(Math.abs(wasmRtc[i] - jsRtc[i]) < 1e-5);
    }
    wasmPkg.free_buffer_slot(17);

    assert.equal(projBridge.getDiagnostics().lastUsedWasm, false);
    assert.equal(meshBridge.getDiagnostics().calls, 1);
    projBridge.destroy();
    meshBridge.destroy();
  });

  it("verifies GIS showcase manifest policy (<= 2 MiB, zero ODbL) via offline-verify CLI", async () => {
    const { runFetchShowcaseCli } = await import(
      pathToFileURL(
        path.join(
          repoRoot,
          "Tools/visual-regression/fetch-gis-showcase-pack.mjs",
        ),
      ).href
    );
    assert.equal(runFetchShowcaseCli(["--offline-verify"]), 0);
  });
});
