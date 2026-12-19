// wave9-to-11-orbital-and-beach.spec.mjs — Wave 9A-11C contract & Naga v27 verification suite.
// @purpose Pins: (9A) beach checkerboard elimination (edgeClampedDepthFloor deleted, tile-crease
// waterMask guard, oceanFftActive fast-path hash, dry-sand colDepth gate, ShoreRibbons per-slice
// UBO/frag_depth/geodetic-lattice, fetchNibble CPU/GPU parity); (9B) 1024^2 planetary shadow map
// preserving CLOUD_SHADOW_SIZE = 512, 1-step analytic shadow fast path, orbital upscale sharp mode;
// (9C) VolumetricFog godRaysActive decoupling; (10A/11) dual-layer 1440x721x2 ProceduralWeatherMap
// Layer-1 flow/height/cirrus atlas, native-1080p orbital integrator, 4-tap topographic self-shadow,
// and flow-aligned jet cirrus — all validated through Naga v27.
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
import { composeRendererTemplate } from "./lib/engine-shader-source.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, ShaderDefine, ShaderDefineHi } =
  await loadNagaAndPreprocess();
const { ShaderDefineExt2 } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);

describe("Wave 9A: Beach Checkerboard Elimination & Shorebreak Contracts", () => {
  it("deletes edgeClampedDepthFloor, gates tile crease on waterMask, and keeps main's FFT lid discard", () => {
    const globe = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Globe/GlobeTerrain.wgsl"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    assert.ok(
      !globe.includes("edgeClampedDepthFloor"),
      "edgeClampedDepthFloor must be deleted to prevent 90-deg tile-border seams",
    );
    assert.match(
      globe,
      /let\s+isWaterTileCrease\s*=\s*isWaterSkirtWall\s*&&\s*rawWaterMask\s*>\s*0\.50/,
    );
    // Main's lid: inside the FFT core, within 2 m of the sea-level datum, the
    // globe drops its own sea on an open-ocean texel (mask > 0.97, no more than
    // 2 m below the datum, within 650 m of the eye) and a skirt wall on a
    // water texel (mask > 0.80). water-globe-camera-tail-ub.spec.mjs evaluates
    // the same predicate case by case.
    assert.match(
      globe,
      /let deepOpenOceanDiscard =\s*\(waterMask > 0\.97 && lidHeightAboveDatum > -2\.0 && input\.v_distance < 650\.0\) \|\|\s*\(waterMask > 0\.80 && lidSkirtWall\);\s*if \(\s*OVR_GLOBE_ALLOW_DISCARD &&\s*camera\.waterCameraControl\.z > 0\.0 &&\s*lidHeightAboveDatum < 2\.0 &&\s*deepOpenOceanDiscard\s*\) \{/,
      "the lid discard must be main's open-ocean and skirt gates",
    );
    assert.match(
      globe,
      /let insideFftLid =\s*camera\.waterCameraControl\.z > 0\.0 &&\s*\(input\.v_height - camera\.waterCameraControl\.w\) < 2\.0 &&\s*fftHorizontalDist < camera\.waterCameraControl\.z;/,
      "the FFT lid blend must use main's core test and 2 m band",
    );
    // The tree's full-core lid did not land.
    assert.ok(
      !/lidHeightAboveDatum\s*<\s*2\.0\s*&&\s*\(lidHeightAboveDatum\s*>\s*-2\.0\s*\|\|\s*lidSkirtWall\)/.test(
        globe,
      ) && !/camera\.waterCameraControl\.z\s*>=\s*1\.0/.test(globe),
      "the full-core lid predicate must be absent",
    );

    // SFU ceiling <= 245
    const stripped = globe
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

  it("wires frameState.oceanFftActive in fast path, hydro.r < 0.64 near-field shoreline gate, and fetchNibble CPU/GPU parity", () => {
    const fastPath = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUGlobeTileFastPath.ts"),
      "utf8",
    );
    assert.ok(!fastPath.includes("_oceanFftState"));
    assert.match(fastPath, /oceanFftActive/);
    assert.match(fastPath, /coastalSweSwashRunupM/);

    const ocean = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanSurface.wgsl"),
      "utf8",
    );
    assert.match(
      ocean,
      /if\s*\(toroidalClip\.covered\s*&&\s*toroidalClip\.hydro\.r\s*<\s*0\.64\s*&&\s*eyeDist\s*<\s*1200\.0\s*&&\s*ocean\.refractionParams\.x\s*>\s*0\.5\)/,
    );

    const cpuKernel = readFileSync(
      path.join(engineSourceDir, "Core/rasterizeWaterMaskTileKernel.ts"),
      "utf8",
    );
    // The clipmap baker's input preparation, which repacks the hydro byte for
    // the GPU, lives in WebGPUWaterClipmapInputs.ts; the baker calls it.
    const gpuBaker = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUWaterClipmapCompute.ts",
      ),
      "utf8",
    );
    assert.match(
      gpuBaker,
      /import\s*\{[^}]*\bprepareWaterClipmapGpuInputs\b[^}]*\}\s*from\s*"\.\/WebGPUWaterClipmapInputs\.js";/,
    );
    assert.match(gpuBaker, /=\s*prepareWaterClipmapGpuInputs\(job\.params\);/);
    const gpuClip = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUWaterClipmapInputs.ts"),
      "utf8",
    );
    assert.match(cpuKernel, /g\s*&\s*0xf0/);
    assert.match(gpuClip, /g\s*&\s*0xf0/);
    // Parity: both keep the type nibble and fill an empty class the same way.
    const nibble = /\(g & 0xf0\) \| \(g & 15 \|\| defCode \|\| 1\)/;
    assert.match(cpuKernel, nibble);
    assert.match(gpuClip, nibble);
  });

  it("validates ShoreRibbons per-slice UBO, frag_depth, eye-space MRT, and geodetic lattice via Naga v27", async () => {
    const ribbonsSrc = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUOceanShoreRibbons.ts"),
      "utf8",
    );
    const ribbonsWgsl = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Ocean/OceanShoreRibbons.wgsl"),
      "utf8",
    );
    assert.match(ribbonsSrc, /MAX_RIBBON_SLICES\s*=\s*8/);
    assert.match(ribbonsWgsl, /@builtin\(frag_depth\)/);
    assert.match(ribbonsWgsl, /fn\s+ribbonFragDepth/);
    assert.match(ribbonsSrc, /isOceanGlobeDepthKept/);
    assert.match(ribbonsWgsl, /let\s+normalEC\s*=/);
    assert.ok(
      !/\b(tide|geoid|undulation|datum)\b/i.test(ribbonsSrc) &&
        !/\b(tide|geoid|undulation|datum)\b/i.test(ribbonsWgsl),
      "ShoreRibbons must not contain forbidden tokens",
    );

    const { OCEAN_SHORE_RIBBON_WGSL } = await importBundledTs(
      "Renderer/WebGPU/WebGPUOceanShoreRibbons.ts",
    );
    for (const lo of [
      0,
      ShaderDefine.LOG_DEPTH,
      ShaderDefine.CAPTURE_MODE,
      ShaderDefine.LOG_DEPTH | ShaderDefine.CAPTURE_MODE,
    ]) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(preprocess(OCEAN_SHORE_RIBBON_WGSL, lo, 0, 0)),
        `Naga failed OCEAN_SHORE_RIBBON_WGSL lo=${lo}`,
      );
    }
  });
});

describe("Wave 9B-9C & Wave 10-11: Orbital Shadows, Fog Decoupling, Dual-Layer Weather Atlas & Full-Res Orbital Integrator", () => {
  it("preserves CLOUD_SHADOW_SIZE = 512, adds 1024^2 planetary shadow map, and decouples god rays in VolumetricFog", () => {
    const cacheTypes = readFileSync(
      path.join(engineSourceDir, "Renderer/WebGPU/WebGPUCloudCacheTypes.ts"),
      "utf8",
    );
    assert.match(cacheTypes, /export\s+const\s+CLOUD_SHADOW_SIZE\s*=\s*512/);
    assert.match(
      cacheTypes,
      /export\s+const\s+CLOUD_PLANETARY_SHADOW_SIZE\s*=\s*1024/,
    );

    const fog = readFileSync(
      path.join(engineSourceDir, "Shaders/WebGPU/Compute/VolumetricFog.wgsl"),
      "utf8",
    );
    assert.match(
      fog,
      /let\s+godRaysActive\s*=\s*u\.cloudShadowHiFi\.w\s*>\s*0\.5/,
    );

    const weatherCompute = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUProceduralWeatherMapCompute.ts",
      ),
      "utf8",
    );
    assert.match(weatherCompute, /POLAR_LAT_THRESHOLD_RAD\s*=\s*1\.28/);
    assert.match(weatherCompute, /depthOrArrayLayers/);

    const packer = readFileSync(
      path.join(
        engineSourceDir,
        "Renderer/WebGPU/WebGPUCloudFrameUniformPacker.ts",
      ),
      "utf8",
    );
    assert.match(packer, /orbitalNativeFullRes/);
    assert.ok(
      packer.split(/\r?\n/).length <= 1000,
      "WebGPUCloudFrameUniformPacker.ts must stay <= 1000 lines",
    );
  });

  it("validates ProceduralClouds (multiple define matrices), CloudUpscale, ProceduralWeatherMap, and VolumetricFogIntegration via Naga v27", () => {
    const cloudsSrc = composeRendererTemplate(
      "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
      "PROCEDURAL_CLOUDS_SOURCE",
    );
    assert.match(cloudsSrc, /sunDirAndSteps\.w\s*<=\s*1\.5/);
    assert.match(
      cloudsSrc,
      /orbitalBlend\s*>=\s*0\.99\s*\|\|\s*cloud\.cameraGeodeticHeight\s*>=\s*210000\.0/,
    );
    assert.match(cloudsSrc, /let\s+selfShadow\s*=\s*exp\(/);

    const cloudMatrices = [
      [0, 0, 0],
      [0, ShaderDefineHi.CLOUD_SHADOW, 0],
      [0, 0, ShaderDefineExt2.CLOUD_WEATHER_VERTICAL],
      [0, 0, ShaderDefineExt2.CLOUD_WEATHER_POPULATIONS],
      [0, ShaderDefineHi.CLOUD_SHADOW, ShaderDefineExt2.CLOUD_WEATHER_VERTICAL],
      [
        0,
        ShaderDefineHi.CLOUD_SHADOW,
        ShaderDefineExt2.CLOUD_WEATHER_POPULATIONS,
      ],
    ];
    for (const [lo, hi, ext2] of cloudMatrices) {
      assert.doesNotThrow(
        () => naga.validate_wgsl(preprocess(cloudsSrc, lo, hi, ext2)),
        `Naga failed ProceduralClouds lo=${lo} hi=${hi} ext2=${ext2}`,
      );
    }

    const upscaleSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Environment/CloudUpscale.wgsl",
      ),
      "utf8",
    );
    assert.match(upscaleSrc, /orbitalSharpMode/);
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(upscaleSrc, 0, 0, 0)),
      "Naga failed CloudUpscale.wgsl",
    );

    const weatherSrc = readFileSync(
      path.join(
        engineSourceDir,
        "Shaders/WebGPU/Compute/ProceduralWeatherMap.wgsl",
      ),
      "utf8",
    );
    assert.match(weatherSrc, /texture_storage_2d_array<rgba8unorm,\s*write>/);
    assert.doesNotThrow(
      () => naga.validate_wgsl(weatherSrc),
      "Naga failed ProceduralWeatherMap.wgsl",
    );

    const fogComposedSrc = composeRendererTemplate(
      "Renderer/WebGPU/WebGPUVolumetricFogResources.ts",
      "VOLUMETRIC_FOG_COMPUTE_SOURCE",
    );
    assert.doesNotThrow(
      () => naga.validate_wgsl(preprocess(fogComposedSrc, 0, 0, 0)),
      "Naga failed composed VOLUMETRIC_FOG_COMPUTE_SOURCE",
    );
  });
});
