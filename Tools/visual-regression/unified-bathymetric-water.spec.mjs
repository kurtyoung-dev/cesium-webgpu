// unified-bathymetric-water.spec.mjs — Behavioral & mutant-backed regression suite
// pinning Track C (WorldTerrainWaterMaskProvider 30 m coastlines, 15 km CDLOD sleep,
// McCowan/Miche coastal shoaling & dry-land clamp, Globe G-buffer SSR emitsGBuffer,
// and ENHANCED_OCEAN water normal/roughness emission).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importMutatedModule,
  loadNagaAndPreprocess,
} from "../../packages/engine/Specs/Renderer/WebGPU/wave11SpecHarness.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, ShaderDefine, ShaderDefineHi } =
  await loadNagaAndPreprocess();
const { ShaderDefineExt } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
await importBundledTs("Renderer/WebGPU/WebGPUWgslIncludeChunks.ts");

function readSrc(rel) {
  return readFileSync(path.join(engineSourceDir, rel), "utf8");
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Mirror of CSM_OCEAN_SHORELINE depth + McCowan/Miche fetch scale law.
function jsCoastalDepth(
  hydroR,
  depthMeters,
  activeRingTexelRad,
  covered,
  fallbackDepthM,
) {
  const baseDepth =
    covered && depthMeters > 0.01
      ? fallbackDepthM > 0.01
        ? Math.min(fallbackDepthM, depthMeters)
        : depthMeters
      : fallbackDepthM;
  if (!covered) return baseDepth;
  if (hydroR <= 0.5) return 0.0;
  const sdfBandM = Math.max(activeRingTexelRad * 6378137.0 * 6.0, 30.0);
  const shoreDistM = Math.max(hydroR - 0.5, 0.0) * 2.0 * sdfBandM;
  const coastalShelfDepth = shoreDistM * 0.048;
  const shelfWeight = 1.0 - smoothstep(0.84, 0.98, hydroR);
  const validBase =
    baseDepth > 0.01 ? baseDepth : Math.max(coastalShelfDepth, 25.0);
  return (
    validBase * (1 - shelfWeight) +
    Math.min(validBase, coastalShelfDepth) * shelfWeight
  );
}

function jsBasinFetchScale(
  hydroR,
  depthMeters,
  activeRingTexelRad,
  covered,
  code = 1,
) {
  if (!covered) return 1.0;
  const dryLandClamp = smoothstep(0.46, 0.58, hydroR);
  if (dryLandClamp <= 1e-4) return 0.0;
  if (code === 9) return 0.1 * dryLandClamp;
  const d = jsCoastalDepth(
    hydroR,
    depthMeters,
    activeRingTexelRad,
    covered,
    35.0,
  );
  const shoalBoost =
    d > 0.5 && d < 22.0
      ? Math.min(Math.pow(22.0 / Math.max(d, 1.5), 0.14), 1.24)
      : 1.0;
  const breakLimit = (0.78 * d) / 1.8;
  const swashDecay = smoothstep(0.0, 2.5, d);
  return clamp(
    dryLandClamp * Math.min(shoalBoost * swashDecay, breakLimit),
    0.0,
    1.18,
  );
}

const PROVIDER_TS = "Scene/WorldTerrainWaterMaskProvider.ts";

/**
 * What the water-mask provider does with a tile whose northern half is water:
 * it syncs once, invalidates the clipmap once, samples row 0 as north, and
 * treats a second sync of the same buffer as a no-op. Run against the shipped
 * module and against a mutant of it.
 */
function assertProviderOrientation({ WorldTerrainWaterMaskProvider }) {
  const provider = new WorldTerrainWaterMaskProvider();

  // 4x4 water mask where NORTHERN half (rows 0..1) is water (255) and SOUTHERN half (rows 2..3) is land (0).
  const bytes = new Uint8Array(16);
  bytes.fill(255, 0, 8);
  bytes.fill(0, 8, 16);
  const tileRect = { west: -2.8, south: 0.38, east: -2.78, north: 0.4 };
  const invalidated = [];
  const fakeSurface = {
    _tilesToRender: [
      {
        level: 12,
        x: 100,
        y: 200,
        rectangle: tileRect,
        data: { terrainData: { waterMask: bytes } },
      },
    ],
  };
  const fakeClipmap = {
    invalidateRectangle(rect) {
      invalidated.push(rect);
      return 1;
    },
  };

  const added = provider.syncFromQuadtree(fakeSurface, fakeClipmap);
  assert.equal(added, 1);
  assert.equal(provider.ready, true);
  assert.equal(invalidated.length, 1);

  // Augment a 16x16 mask over the exact same rectangle: row 0 (north) must be 255, row 15 (south) must be 0!
  const out = provider.augmentWaterMask(null, tileRect, 16);
  assert.ok(out && out.length === 256);
  assert.equal(out[0], 255, "north row (row 0) must sample water (255)");
  assert.equal(out[15 * 16], 0, "south row (row 15) must sample dry land (0)");
  assert.ok(out._rgbaHydroData && out._rgbaHydroData.length === 256 * 4);
  assert.equal(
    out._rgbaHydroData[1],
    1,
    "open ocean pixel must carry waterTypeCode=1",
  );
  assert.equal(
    out._rgbaHydroData[15 * 16 * 4 + 1],
    0,
    "land pixel must carry waterTypeCode=0",
  );

  // Re-sync with identical tile buffer must be a 0-invalidation no-op.
  const added2 = provider.syncFromQuadtree(fakeSurface, fakeClipmap);
  assert.equal(added2, 0);
  assert.equal(invalidated.length, 1);
}

describe("Track C: Unified Global Bathymetric Water & SSR G-Buffer (Waves C1-C3)", () => {
  it("C1a: WorldTerrainWaterMaskProvider is backend-agnostic, preserves row-0 = north orientation, and invalidates toroidal clipmap on tile load", async () => {
    const providerSrc = readSrc("Scene/WorldTerrainWaterMaskProvider.ts");
    assert.doesNotMatch(
      providerSrc,
      /Renderer\/WebGPU/,
      "WorldTerrainWaterMaskProvider must live in Scene/ with zero WebGPU imports",
    );

    assert.match(providerSrc, /\(entry\.north - lat\) \/ spanLat/);
    assertProviderOrientation(await importBundledTs(PROVIDER_TS));

    // Mutant of behaviour: with the north/south sampling flipped, row 0 of the
    // augmented mask is land and the orientation assertion goes red.
    const flipped = await importMutatedModule(
      PROVIDER_TS,
      /WorldTerrainWaterMaskProvider\.ts$/,
      (src) =>
        src.replace(
          /\(entry\.north - lat\) \/ spanLat/,
          "(lat - entry.south) / spanLat",
        ),
    );
    assert.throws(
      () => assertProviderOrientation(flipped),
      assert.AssertionError,
    );
  });

  it("C1b: Ocean-only ToroidalHydroClipmap never toggles WATER_TOROIDAL_CLIPMAP on GlobeTerrain, CDLOD sleeps >15 km, and submerged ceiling keeps Reverse-Z depthStencil", async () => {
    const { default: ToroidalHydroClipmap } = await importBundledTs(
      "Scene/ToroidalHydroClipmap.ts",
    );
    const cm = new ToroidalHydroClipmap({ oceanOnly: true });
    assert.equal(cm.oceanOnly, true);
    cm.destroy();

    const frameEffectsSrc = readSrc(
      "Renderer/WebGPU/WebGPUGlobeFrameEffectsBindGroups.ts",
    );
    assert.match(frameEffectsSrc, /clipmap\?\.oceanOnly\s*!==\s*true/);

    const oceanPrimSrc = readSrc("Scene/OceanSurfacePrimitive.js");
    assert.match(oceanPrimSrc, /OCEAN_SLEEP_MAX_HEIGHT_M\s*=\s*15000\.0/);
    assert.match(
      oceanPrimSrc,
      /heightAboveSeaM\s*>\s*OCEAN_SLEEP_MAX_HEIGHT_M/,
    );

    const lifecycleSrc = readSrc("Renderer/WebGPU/WebGPUOceanLifecycle.ts");
    assert.match(
      lifecycleSrc,
      /depthStencil:\s*\{\s*\.\.\.baseDepthStencil,\s*depthWriteEnabled:\s*true,?\s*\}/,
    );
    assert.match(lifecycleSrc, /frontFace:\s*"cw",\s*cullMode:\s*"front"/);
  });

  it("C2: Bathymetric shoaling obeys dry-land zero-wave clamp, McCowan H<=0.78 d decay, open-ocean parity, and Naga v27 validation (<950 L)", () => {
    const ring0TexelRad = 19.5 / 6378137.0;
    // Dry land (hydro.r <= 0.46) -> strictly 0.0 depth and 0.0 wave amplitude!
    assert.equal(jsCoastalDepth(0.45, 85.0, ring0TexelRad, true, 85.0), 0.0);
    assert.equal(jsBasinFetchScale(0.45, 85.0, ring0TexelRad, true), 0.0);
    assert.equal(jsBasinFetchScale(0.5, 85.0, ring0TexelRad, true), 0.0);

    // Very shallow surf zone (hydro.r = 0.56) -> small wave amplitude bounded by McCowan breaking.
    const shallowD = jsCoastalDepth(0.56, 85.0, ring0TexelRad, true, 85.0);
    const shallowScale = jsBasinFetchScale(0.56, 85.0, ring0TexelRad, true);
    assert.ok(
      shallowD > 0.2 && shallowD < 2.0,
      `expected shallow coastal depth, got ${shallowD}`,
    );
    assert.ok(
      shallowScale > 0.01 && shallowScale < 0.65,
      `expected damped breaking wave, got ${shallowScale}`,
    );

    // Deep open ocean (hydro.r = 1.0, d = 85 m) -> exact 1.0 open-ocean parity!
    assert.equal(jsBasinFetchScale(1.0, 85.0, ring0TexelRad, true), 1.0);

    const chunksSrc =
      readSrc("Renderer/WebGPU/WebGPUWgslIncludeChunks.ts") +
      "\n" +
      readSrc("Renderer/WebGPU/WebGPUWgslBeachSurfChunks.ts");
    assert.match(chunksSrc, /fn evaluateOceanCoastalDepthMeters\(/);
    assert.match(chunksSrc, /0\.78 \* d/);
    assert.match(chunksSrc, /smoothstep\(0\.46,\s*0\.58,\s*clip\.hydro\.r\)/);

    const oceanRaw = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
    assert.ok(
      oceanRaw.split(/\r?\n/).length < 950,
      `OceanSurface.wgsl must stay < 950 lines (got ${oceanRaw.split(/\r?\n/).length})`,
    );
    assert.match(oceanRaw, /evaluateOceanCoastalDepthMeters\(toroidalClip/);
    assert.match(oceanRaw, /smoothstep\(6000\.0,\s*14000\.0,\s*camAltCdlodM\)/);
    assert.match(
      oceanRaw,
      /smoothstep\(0\.47,\s*0\.62,\s*toroidalClip\.hydro\.r\)/,
    );

    for (const [d0, dExt] of [
      [0, 0],
      [ShaderDefine.LOG_DEPTH, 0],
      [0, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD],
      [ShaderDefine.LOG_DEPTH, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD],
    ]) {
      const code = preprocess(oceanRaw, d0, 0, dExt);
      assert.doesNotThrow(
        () => naga.validate_wgsl(code),
        `OceanSurface perm (${d0}, ${dExt}) must validate under Naga v27`,
      );
    }
  });

  it("C3: Globe opaque pipelines emit G-buffer (emitsGBuffer writeMask: 0xf), ENHANCED_OCEAN writes water normal/roughness, and ocean-tier-coupling drops syntheticHydroTile", async () => {
    // The color targets are built in the descriptor builder, a companion of the
    // selectors' module; the two are read as one source.
    const pipelinesSrc = [
      "Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts",
      "Renderer/WebGPU/WebGPUGlobeSurfacePipelineDescriptor.ts",
    ]
      .map((rel) => readSrc(rel))
      .join("\n");
    // Every non-capture variant of the globe fragment entry points writes the
    // G-buffer slot; the depth-only variants mask slot 0 only.
    assert.match(pipelinesSrc, /emitsGBuffer:\s*true,/);

    const { makeSceneFBTargets, setSceneFBMrtMode } = await importBundledTs(
      "Renderer/WebGPU/WebGPUSceneFBTargetHelpers.ts",
    );
    setSceneFBMrtMode(true);
    const opaqueTargets = makeSceneFBTargets("rgba16float", {
      writeMask: 0xf,
      emitsGBuffer: true,
    });
    assert.equal(opaqueTargets.length, 2);
    assert.equal(opaqueTargets[1].writeMask, 0xf);
    const depthOnlyTargets = makeSceneFBTargets("rgba16float", {
      writeMask: 0,
      emitsGBuffer: false,
    });
    assert.equal(depthOnlyTargets[1].writeMask, 0);

    // Naga v27 validation across GlobeTerrain variants (default, ENHANCED_OCEAN, WATER_TOROIDAL_CLIPMAP, CAPTURE_MODE, LOG_DEPTH).
    const globeRaw = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
    assert.match(globeRaw, /var<private> g_enhancedWaterNormalEC/);
    for (const [d0, dHi, dExt] of [
      [0, 0, 0],
      [ShaderDefine.LOG_DEPTH, 0, 0],
      [0, ShaderDefineHi.HAS_WATER_MASK | ShaderDefineHi.ENHANCED_OCEAN, 0],
      [
        ShaderDefine.LOG_DEPTH,
        ShaderDefineHi.HAS_WATER_MASK | ShaderDefineHi.ENHANCED_OCEAN,
        ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
      ],
      [ShaderDefine.CAPTURE_MODE, ShaderDefineHi.ENHANCED_OCEAN, 0],
    ]) {
      const code = preprocess(globeRaw, d0, dHi, dExt);
      assert.doesNotThrow(
        () => naga.validate_wgsl(code),
        `GlobeTerrain perm (${d0}, ${dHi}, ${dExt}) must pass Naga v27`,
      );
    }
    // Verify default variant (ENHANCED_OCEAN OFF) never sees g_enhancedWaterNormalEC!
    const defaultCode = preprocess(globeRaw, 0, 0, 0);
    assert.doesNotMatch(
      defaultCode,
      /g_enhancedWaterNormalEC/,
      "Default GlobeTerrain variant must remain completely untouched by ENHANCED_OCEAN G-buffer output",
    );

    // Sandcastle unification checks.
    const scMain = readFileSync(
      path.join(
        engineSourceDir,
        "../../sandcastle/gallery/webgpu-ocean-tier-coupling/main.js",
      ),
      "utf8",
    );
    assert.doesNotMatch(scMain, /syntheticHydroTile/);
    assert.match(scMain, /wholeEarthCdlod\s*=\s*true/);
    const scHtml = readFileSync(
      path.join(
        engineSourceDir,
        "../../sandcastle/gallery/webgpu-ocean-tier-coupling/index.html",
      ),
      "utf8",
    );
    assert.match(scHtml, /top:\s*90px/);

    // Validate ScreenSpaceReflections.wgsl (log-depth viewPos reconstruction + march) via Naga v27.
    const ssrWgsl = readEngineShader(
      "Shaders/WebGPU/PostProcess/ScreenSpaceReflections.wgsl",
    );
    const ssrProcessed = preprocess(ssrWgsl, 0, 0, 0);
    assert.doesNotThrow(
      () => naga.validate_wgsl(ssrProcessed),
      "ScreenSpaceReflections.wgsl (f32) must pass Naga v27",
    );
  });
});
