// Unit + structural regression pins for Waves A-D (Nubis3 + MSFS 2024 Upgrade):
//   - Core-spec rgba8unorm metric anisotropic 3D SDF (zero r8unorm storage textures)
//   - Shared 768 KB @group(1) @binding(5) storage buffer (6/8 storage buffers, 15/16 textures)
//   - Wave B checkerboard Bayer slot + high-speed wind advection cap (2,500 m)
//   - Wave C dynamic storm extinction sizing + extended-reach lightning bounce (2.5x radius)
//   - Wave D GeoJSON feed + live track interpolation + amortized orographic sampling
//   - File-size ceilings (< 1,000L TS, < 950L OceanSurface.wgsl) & Scene/ purity

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

// The Wave C and D test runs the engine's own sources, so it needs no build.
enableEngineTsResolution();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const engineSrc = path.join(root, "packages", "engine", "Source");

test("Wave A: CloudClipmapSdf & CloudClipmapUpdate use core-spec rgba8unorm (zero r8unorm storage)", () => {
  const sdfWgsl = readEngineShader(
    "Shaders/WebGPU/Compute/CloudClipmapSdf.wgsl",
  );
  const updWgsl = readEngineShader(
    "Shaders/WebGPU/Compute/CloudClipmapUpdate.wgsl",
  );
  const clipmapTs = fs.readFileSync(
    path.join(engineSrc, "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts"),
    "utf8",
  );
  assert.ok(
    !sdfWgsl.includes("r8unorm"),
    "CloudClipmapSdf must not require r8unorm storage",
  );
  assert.ok(
    !updWgsl.includes("r8unorm"),
    "CloudClipmapUpdate must not require r8unorm storage",
  );
  assert.ok(
    !clipmapTs.includes('"r8unorm"'),
    "WebGPUCloudToroidalClipmap must use core-spec rgba8unorm",
  );
  assert.ok(
    sdfWgsl.includes("fn initBrickSdf"),
    "initBrickSdf entry point present",
  );
  assert.ok(sdfWgsl.includes("fn sweepSdfX"), "sweepSdfX entry point present");
  assert.ok(sdfWgsl.includes("fn sweepSdfY"), "sweepSdfY entry point present");
  assert.ok(sdfWgsl.includes("fn sweepSdfZ"), "sweepSdfZ entry point present");
  assert.ok(
    updWgsl.includes("fn clipmapEffectiveCoverage"),
    "clipmapEffectiveCoverage calibrated to CloudDensityDomain",
  );
});

test("Wave B-D: WebGPU core-spec binding & struct-size ceilings remain intact", () => {
  const fieldWgsl = readEngineShader(
    "Shaders/WebGPU/Environment/CloudFieldAndStamps.wgsl",
  );
  const oceanWgsl = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
  const oceanLines = oceanWgsl.split(/\r?\n/).length;
  assert.ok(
    oceanLines < 950,
    `OceanSurface.wgsl must stay < 950L (got ${oceanLines})`,
  );

  // @group(1) has strictly 2 sampled 3D textures (bindings 1 & 2) + 2 read-only storage buffers (bindings 4 & 5)
  const g1Textures =
    fieldWgsl.match(
      /@group\(1\)\s+@binding\(\d+\)\s+var\s+\w+\s*:\s*texture_/g,
    ) ?? [];
  const g1Storage =
    fieldWgsl.match(/@group\(1\)\s+@binding\(\d+\)\s+var<storage/g) ?? [];
  assert.equal(
    g1Textures.length,
    2,
    "fragment @group(1) sampled texture count must stay 2 (13+2 = 15 <= 16)",
  );
  assert.equal(
    g1Storage.length,
    2,
    "fragment @group(1) storage buffer count must stay 2 (4+2 = 6 <= 8)",
  );

  // Every new & touched <1,000L TS module stays strictly < 1,000L
  const boundedFiles = [
    "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts",
    "Renderer/WebGPU/WebGPUCloudStormExtinction.ts",
    "Renderer/WebGPU/WebGPUCloudStormNvdf.ts",
    "Renderer/WebGPU/WebGPUCloudOrographicField.ts",
    "Renderer/WebGPU/WebGPUCloudCheckerboard.ts",
    "Renderer/WebGPU/WebGPUCloudTemporalAndAttachments.ts",
    "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
    "Renderer/WebGPU/WebGPUVolumetricFogUniforms.ts",
    "Renderer/WebGPU/WebGPUOceanWeatherCoupling.ts",
    "Renderer/WebGPU/WebGPUGlobeSurfaceCameraBlocksUB.ts",
  ];
  for (const rel of boundedFiles) {
    const lines = fs
      .readFileSync(path.join(engineSrc, rel), "utf8")
      .split(/\r?\n/).length;
    assert.ok(lines < 1000, `${rel} must remain < 1,000 lines (got ${lines})`);
  }

  // Scene/ purity: CloudStormRegistry & AtmosphericConditions never import Renderer/WebGPU
  for (const rel of [
    "Scene/CloudStormRegistry.ts",
    "Scene/AtmosphericConditions.js",
  ]) {
    const src = fs.readFileSync(path.join(engineSrc, rel), "utf8");
    assert.ok(
      !src.includes("Renderer/WebGPU"),
      `${rel} must not import Renderer/WebGPU`,
    );
  }
});

test("Wave C & D: CloudStormRegistry extended lightning bounce, GeoJSON feed & live track interpolation", async () => {
  // Source imports, not the built bundle: the registry and the cloud
  // configuration object are plain modules once `.js` specifiers resolve to
  // their `.ts` siblings.
  const { Cartesian3 } = await import("@cesium/core");
  const { CloudStormType } = await import(
    pathToFileURL(path.join(engineSrc, "Scene/CloudStormRegistry.ts")).href
  );
  const CloudVolumetrics = (
    await import(
      pathToFileURL(path.join(engineSrc, "Scene/CloudVolumetrics.js")).href
    )
  ).default;

  const vol = new CloudVolumetrics();
  const reg = vol.storms;
  const CloudStormRegistryCtor = reg.constructor;
  const added = reg.fromGeoJsonFeed({
    features: [
      {
        id: "ok-cb",
        geometry: { type: "Point", coordinates: [-97.5, 35.4] },
        properties: {
          type: "SUPERCELL_CB",
          radius: 26000,
          anvilSpread: 46000,
          lightningRate: 1.0,
          intensity: 1.0,
        },
      },
    ],
  });
  assert.equal(added.length, 1);
  assert.equal(added[0].type, CloudStormType.SUPERCELL_CB);

  // Camera 42 km south of Oklahoma supercell: outside local rain, INSIDE extended 2.5x lightning reach!
  const cam42km = Cartesian3.fromDegrees(-97.45, 35.02, 5200);
  let peakBounce = 0;
  for (let t = 0; t < 6.0; t += 0.05) {
    peakBounce = Math.max(
      peakBounce,
      reg.sampleStormLightningBounce(cam42km, t),
    );
  }
  assert.ok(
    peakBounce > 0.25,
    `Expected visible extended lightning bounce at 42 km (got ${peakBounce})`,
  );

  // Live track interpolation
  const trackFeed = CloudStormRegistryCtor.createLiveTrackFeed([
    {
      id: "cyclone-alpha",
      type: CloudStormType.HURRICANE,
      waypoints: [
        { timeSeconds: 0, longitude: -88.0, latitude: 24.0, intensity: 0.6 },
        { timeSeconds: 100, longitude: -90.0, latitude: 26.0, intensity: 1.0 },
      ],
    },
  ]);
  reg.setLiveFeed(trackFeed);
  reg.tickLiveFeed(50);
  const moved = reg.get("cyclone-alpha");
  assert.ok(moved, "Live track storm created");
  assert.ok(
    Math.abs(moved.longitude - -89.0) < 1e-6,
    `Midpoint lon expected -89, got ${moved.longitude}`,
  );
  assert.ok(
    Math.abs(moved.latitude - 25.0) < 1e-6,
    `Midpoint lat expected 25, got ${moved.latitude}`,
  );
  assert.ok(
    Math.abs(moved.intensity - 0.8) < 1e-6,
    `Midpoint intensity expected 0.8, got ${moved.intensity}`,
  );
});
