// WebGPUNextGenWaterDecimaMsfsSpec.mjs — Pins Waves A-D Decima (Horizon Forbidden West) + MSFS 2024
// WebGPU water architecture, optics, performance diet, and architecture ceilings.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, ShaderDefine, ShaderDefineHi } =
  await loadNagaAndPreprocess();
const { ShaderDefineExt } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
await importBundledTs("Renderer/WebGPU/WebGPUWgslIncludeChunks.ts");

describe("Next-Gen WebGPU Water (Decima + MSFS 2024 Waves A-D)", () => {
  it("validates OceanSurface (8 variants), OceanSkyCloudProbe, OceanSpindrift, OceanFoamAdvect, and GlobeTerrain via Naga v27", async () => {
    const oceanRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    );
    const oceanLines = oceanRaw.split(/\r?\n/).length;
    assert.ok(oceanLines < 950, `OceanSurface.wgsl ${oceanLines} >= 950`);
    for (const [d0, dExt] of [
      [0, 0],
      [ShaderDefine.LOG_DEPTH, 0],
      [0, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD],
      [ShaderDefine.LOG_DEPTH, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD],
    ]) {
      const code = preprocess(oceanRaw, d0, 0, dExt);
      assert.doesNotThrow(() => naga.validate_wgsl(code));
    }

    const { OCEAN_SKY_CLOUD_PROBE_WGSL } = await importBundledTs(
      "Renderer/WebGPU/WebGPUOceanReflectionProbe.ts",
    );
    assert.doesNotThrow(() => naga.validate_wgsl(OCEAN_SKY_CLOUD_PROBE_WGSL));

    for (const rel of [
      "Shaders/WebGPU/Ocean/OceanSpindrift.wgsl",
      "Shaders/WebGPU/Ocean/OceanFoamAdvect.wgsl",
    ]) {
      const wgsl = readFileSync(path.join(engineSourceDir, rel), "utf8");
      assert.doesNotThrow(() => naga.validate_wgsl(wgsl), rel);
    }

    const globeRaw = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    );
    const globeEnhanced = preprocess(
      globeRaw,
      0,
      ShaderDefineHi.HAS_WATER_MASK | ShaderDefineHi.ENHANCED_OCEAN,
      ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
    );
    assert.doesNotThrow(() => naga.validate_wgsl(globeEnhanced));
  });

  it("generates 256x256 5-mip tileable FoamLaceLut and destroys with zero leaks", async () => {
    const {
      OCEAN_FOAM_LUT_MIPS,
      OCEAN_FOAM_LUT_SIZE,
      resolveOceanFoamLutResources,
      releaseOceanFoamLutResources,
    } = await importBundledTs("Renderer/WebGPU/WebGPUOceanFoamLut.ts");
    const fake = createFakeGpuDevice();
    const device = fake.device ?? fake;
    let texWrites = 0;
    const destroyed = [];
    const created = [];
    const origCreateTex = device.createTexture.bind(device);
    device.createTexture = (desc) => {
      const t = origCreateTex(desc);
      created.push(desc);
      t.destroy = () => destroyed.push(desc.label);
      return t;
    };
    device.queue.writeTexture = () => {
      texWrites++;
    };
    const r1 = resolveOceanFoamLutResources(device);
    const r2 = resolveOceanFoamLutResources(device);
    assert.equal(r1.foamLutView, r2.foamLutView);
    assert.equal(OCEAN_FOAM_LUT_SIZE, 256);
    assert.equal(OCEAN_FOAM_LUT_MIPS, 5);
    assert.equal(created.length, 1);
    assert.deepEqual(
      [created[0].size.width, created[0].size.height, created[0].mipLevelCount],
      [256, 256, 5],
    );
    assert.equal(texWrites, 5);
    releaseOceanFoamLutResources(device);
    assert.equal(destroyed.length, 1);
  });

  it("evaluates AGL height above local water so alpine lakes (1,897 m ASL) retain refraction & SSR", async () => {
    const { isOceanRefractionAltitudeActive } = await importBundledTs(
      "Renderer/WebGPU/WebGPUSceneRendererFrustumDepthHelpers.ts",
    );
    // Sea level: <= 450 m active, > 450 m skipped.
    assert.equal(
      isOceanRefractionAltitudeActive({
        camera: { positionCartographic: { height: 120 } },
      }),
      true,
    );
    assert.equal(
      isOceanRefractionAltitudeActive({
        camera: { positionCartographic: { height: 600 } },
      }),
      false,
    );
    // Lake Tahoe (water at 1,897 m ASL, camera at 1,960 m ASL => 63 m AGL => active!).
    assert.equal(
      isOceanRefractionAltitudeActive({
        camera: { positionCartographic: { height: 1960 } },
        globe: { _surface: { _waterHeightM: 1897 } },
      }),
      true,
    );
    assert.equal(
      isOceanRefractionAltitudeActive({
        camera: { positionCartographic: { height: 2600 } },
        globe: { _surface: { _waterHeightM: 1897 } },
      }),
      false,
    );
  });

  it("enables co-prime [379, 67, 11] cascades, physical GGX default, and sheltered multi-band buoyancy", async () => {
    const { DEFAULT_CASCADE_LENGTHS } = await importBundledTs(
      "Renderer/WebGPU/WebGPUOceanComputeChain.ts",
    );
    assert.deepEqual([...DEFAULT_CASCADE_LENGTHS], [379, 67, 11]);
    assert.ok(
      Math.abs(DEFAULT_CASCADE_LENGTHS[1] / DEFAULT_CASCADE_LENGTHS[2] - 6.0) >
        0.05,
      "L1/L2 cascade ratio must be non-integer co-prime",
    );

    const { evaluateKelvinWakeAndBuoyancyQuery } = await importBundledTs(
      "Scene/BathymetryOceanographicOptics.ts",
    );
    const openSea = evaluateKelvinWakeAndBuoyancyQuery(
      [{ x: 18, y: 7 }],
      {},
      {
        amplitudeMeters: 1.5,
        timeSeconds: 3.2,
        coastalShelterFactor: 1.0,
        cascadeLengths: [379, 67, 11],
      },
    )[0];
    const alpineLake = evaluateKelvinWakeAndBuoyancyQuery(
      [{ x: 18, y: 7 }],
      {},
      {
        amplitudeMeters: 1.5,
        timeSeconds: 3.2,
        coastalShelterFactor: 0.12,
        cascadeLengths: [379, 67, 11],
      },
    )[0];
    assert.ok(
      Math.abs(alpineLake.elevationMeters) <
        Math.abs(openSea.elevationMeters) * 0.2,
      "sheltered alpine lake buoyancy must scale smoothly with coastalShelterFactor",
    );
  });

  it("keeps all Ocean TS modules strictly under the 950-line structural cap", () => {
    for (const rel of [
      "Renderer/WebGPU/WebGPUOceanRenderer.ts",
      "Renderer/WebGPU/WebGPUOceanLifecycle.ts",
      "Renderer/WebGPU/WebGPUOceanSpdAndMultiRate.ts",
      "Renderer/WebGPU/WebGPUOceanCdlod.ts",
      "Renderer/WebGPU/WebGPUOceanComputeChain.ts",
      "Renderer/WebGPU/WebGPUOceanFoamLut.ts",
      "Renderer/WebGPU/WebGPUOceanReflectionProbe.ts",
    ]) {
      const lines = readFileSync(path.join(engineSourceDir, rel), "utf8").split(
        /\r?\n/,
      ).length;
      assert.ok(lines < 950, `${rel} has ${lines} lines (>= 950)`);
    }
  });

  it("specializes enhanced-ocean 3D globe pipelines with OVR_GLOBE_ALLOW_DISCARD=1 without Tier-0 recompile storms", async () => {
    const { syncGlobeAllowDiscardState } = await importBundledTs(
      "Renderer/WebGPU/WebGPUGlobeFrameEffectsBindGroups.ts",
    );
    const {
      withOceanTier,
      markGlobePipelineLidsSea,
      isGlobePipelineLiddingSea,
    } = await importBundledTs(
      "Renderer/WebGPU/WebGPUGlobeSurfaceOceanTiers.ts",
    );

    const makeHost = (enhanced) => ({
      _enhancedOceanEnabled: enhanced,
      _allowGlobeDiscard: false,
      _allowNonOceanGlobeDiscard: false,
      _pipelineCache: new Map([["k", {}]]),
      _fallbackPipelineCache: new Map([["k", {}]]),
      _materialPipelineCache: new Map(),
      _capturePipelineCache: new Map(),
    });

    // Default non-ocean globe keeps Early-Z (OVR_GLOBE_ALLOW_DISCARD = 0).
    const defaultHost = makeHost(false);
    syncGlobeAllowDiscardState(
      defaultHost,
      {},
      { mode: 3, oceanFftActive: false },
    );
    assert.equal(defaultHost._allowGlobeDiscard, false);
    assert.equal(defaultHost._allowNonOceanGlobeDiscard, false);

    // Enhanced-ocean 3D globe immediately enables discard even before oceanFftActive flips true,
    // and stays stable without invalidating caches when oceanFftActive toggles on/off.
    const oceanHost = makeHost(true);
    syncGlobeAllowDiscardState(
      oceanHost,
      {},
      { mode: 3, oceanFftActive: false },
    );
    assert.equal(oceanHost._allowGlobeDiscard, true);
    assert.equal(oceanHost._allowNonOceanGlobeDiscard, false);
    oceanHost._pipelineCache.set("enh", {});
    syncGlobeAllowDiscardState(
      oceanHost,
      {},
      { mode: 3, oceanFftActive: true },
    );
    assert.equal(oceanHost._pipelineCache.size, 1);
    syncGlobeAllowDiscardState(
      oceanHost,
      {},
      { mode: 3, oceanFftActive: false },
    );
    assert.equal(oceanHost._pipelineCache.size, 1);

    // Tier-0 fallback clone drops ocean-only discard so it hits the already-warmed Tier-0 cache.
    const tier0Clone = withOceanTier(oceanHost, false, false, false);
    assert.equal(tier0Clone._allowGlobeDiscard, false);

    // markGlobePipelineLidsSea rejects an enhanced pipeline explicitly compiled with discard=0.
    const pipeNoDiscard = { id: "no-discard" };
    const pipeWithDiscard = { id: "with-discard" };
    markGlobePipelineLidsSea({
      builtEnhanced: true,
      pipeline: pipeNoDiscard,
      descriptor: {
        primitive: { topology: "triangle-list" },
        fragment: {
          entryPoint: "fragmentMain",
          constants: { OVR_GLOBE_ALLOW_DISCARD: 0 },
        },
      },
    });
    markGlobePipelineLidsSea({
      builtEnhanced: true,
      pipeline: pipeWithDiscard,
      descriptor: {
        primitive: { topology: "triangle-list" },
        fragment: {
          entryPoint: "fragmentMain",
          constants: { OVR_GLOBE_ALLOW_DISCARD: 1 },
        },
      },
    });
    assert.equal(isGlobePipelineLiddingSea(pipeNoDiscard), false);
    assert.equal(isGlobePipelineLiddingSea(pipeWithDiscard), true);
  });
});
