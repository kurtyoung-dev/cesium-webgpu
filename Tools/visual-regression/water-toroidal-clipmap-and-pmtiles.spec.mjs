// water-toroidal-clipmap-and-pmtiles.spec.mjs — pure-Node behavioral certification for the 5-ring toroidal hydrography/bathymetry clipmap, PMTiles v3 streaming codec/archive, main-thread-safe worker kernel, antimeridian classification wraps, and WATER_TOROIDAL_CLIPMAP WGSL path.
// @purpose Executes rasterizeWaterMaskTileKernel, PMTilesHydroCodec, PMTilesHydroArchive, ToroidalHydroClipmap, WebGPUGlobeToroidalClipmap, WaterClassificationProvider, and GlobeTerrain.wgsl WATER_TOROIDAL_CLIPMAP (ext[21]), validates Naga + derivative uniformity, and kills behavioral mutants with AssertionError.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import esbuild from "esbuild";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { bundle, mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import { analyze as analyzeDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import {
  compileFunction,
  stripComments,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  readEngineShader,
  ShaderDefine,
  shaderDefines,
} from "./lib/wgsl-variant.mjs";

const { ShaderDefineHi, ShaderDefineExt } = shaderDefines;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

const WGSL_FNS = {
  round: (v) => Math.round(v),
  fract: (v) => {
    if (typeof v === "object" && v !== null) {
      return vec2(v.x - Math.floor(v.x), v.y - Math.floor(v.y));
    }
    return v - Math.floor(v);
  },
  sin: (v) => Math.sin(v),
  cos: (v) => Math.cos(v),
};

let globeWgsl = "";

before(async () => {
  await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
  globeWgsl = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
});

test("1. W6B-X1: main-thread import of rasterizeWaterMaskTileKernel + ToroidalHydroClipmap leaves self.onmessage untouched and worker bundle stays < 4 KB", async () => {
  const prevSelf = globalThis.self;
  const sentinelHandler = () => "preserved";
  const mockSelf = { onmessage: sentinelHandler };
  globalThis.self = mockSelf;
  try {
    const kernelMod =
      await import("../../packages/engine/Source/Core/rasterizeWaterMaskTileKernel.ts");
    const clipmapMod =
      await import("../../packages/engine/Source/Scene/ToroidalHydroClipmap.ts");
    assert.equal(
      mockSelf.onmessage,
      sentinelHandler,
      "main-thread import must never clobber globalThis.self.onmessage",
    );

    const out = kernelMod.rasterizeWaterMaskTile({
      width: 32,
      height: 32,
      west: -0.0005,
      south: -0.0005,
      east: 0.0005,
      north: 0.0005,
      oceanDefault: false,
      sdfRadiusTexels: 2,
      polygons: [
        {
          coords: [
            -0.00025, -0.00025, 0.00025, -0.00025, 0.00025, 0.00025, -0.00025,
            0.00025,
          ],
          waterTypeCode: 3,
          opticalClass: 0.5,
        },
      ],
      rivers: [
        {
          coords: [-0.00045, 0.0, 0.00045, 0.0],
          widthMeters: 80,
          waterTypeCode: 9,
          opticalClass: 0.6,
        },
      ],
      bathymetry: {
        width: 4,
        height: 4,
        depthsMeters: new Float32Array([
          2, 8, 16, 24, 4, 22, 48, 60, 4, 28, 72, 90, 2, 10, 20, 30,
        ]),
      },
    });
    const hydro = new Uint8Array(out.hydroBuffer);
    const bathy = new Uint8Array(out.bathyBuffer);
    const centerIdx = (16 * 32 + 16) * 4;
    const cornerIdx = 0;
    assert.ok(hydro[centerIdx] > 200, "interior lake/river texel must be wet");
    assert.equal(hydro[cornerIdx], 0, "exterior land corner must stay dry");
    const centerDepth = ((bathy[centerIdx] << 8) | bathy[centerIdx + 1]) / 5.0;
    assert.ok(
      centerDepth > 20.0 && centerDepth < 80.0,
      `expected interpolated bathymetry depth in (20, 80) m, got ${centerDepth}`,
    );
    assert.ok(
      bathy[centerIdx + 2] > 0,
      "sloped bathymetry interior must encode positive seabed gradient",
    );
    assert.ok(typeof clipmapMod.ToroidalHydroClipmap === "function");
  } finally {
    globalThis.self = prevSelf;
  }

  const splitBuild = esbuild.buildSync({
    entryPoints: [
      path.join(ENGINE_SRC, "Workers/createTaskProcessorWorker.js"),
      path.join(ENGINE_SRC, "Workers/rasterizeWaterMaskTile.js"),
    ],
    bundle: true,
    splitting: true,
    format: "esm",
    minify: true,
    outdir: "out",
    write: false,
  });
  const workerEntry = splitBuild.outputFiles.find((f) =>
    f.path.replaceAll("\\", "/").endsWith("/rasterizeWaterMaskTile.js"),
  );
  assert.ok(workerEntry, "minified worker entry must exist");
  assert.ok(
    workerEntry.contents.byteLength < 4096,
    `minified rasterizeWaterMaskTile.js must stay < 4096 B, got ${workerEntry.contents.byteLength} B`,
  );
});

test(
  "2. W6B-X4: PMTilesHydroCodec Hilbert bijection and >= 64 KiB concurrent streaming gzip decompression without backpressure stall",
  { timeout: 2000 },
  async () => {
    const codec =
      await import("../../packages/engine/Source/Core/PMTilesHydroCodec.ts");
    for (const [z, x, y] of [
      [0, 0, 0],
      [3, 5, 2],
      [8, 255, 128],
      [12, 3190, 1442],
    ]) {
      const id = codec.zxyToTileId(z, x, y);
      assert.deepEqual(codec.tileIdToZxy(id), { z, x, y });
    }

    // 128 KiB non-trivial payload (>= 64 KiB Web Streams HWM threshold).
    const raw = new Uint8Array(131072);
    for (let i = 0; i < raw.length; i++) {
      raw[i] = (i * 73 + (i >>> 7) * 19) & 255;
    }
    const gz = new Uint8Array(zlib.gzipSync(raw));
    const roundTrip = await Promise.race([
      codec.decompressPMTilesBytes(gz, codec.PMTilesCompression.GZIP),
      new Promise((_, reject) => {
        const t = setTimeout(
          () => reject(new Error("DecompressionStream hung on >= 64 KiB")),
          1800,
        );
        t.unref?.();
      }),
    ]);
    assert.equal(roundTrip.byteLength, raw.byteLength);
    assert.equal(Buffer.compare(Buffer.from(roundTrip), Buffer.from(raw)), 0);
  },
);

async function runPmtilesProviderAndClipmapScenario(options = {}) {
  const codec =
    await import("../../packages/engine/Source/Core/PMTilesHydroCodec.ts");
  const archiveMod = options.archiveModule
    ? options.archiveModule
    : await import("../../packages/engine/Source/Scene/PMTilesHydroArchive.ts");
  const providerMod =
    await import("../../packages/engine/Source/Scene/WaterClassificationProvider.ts");
  const clipmapMod =
    await import("../../packages/engine/Source/Scene/ToroidalHydroClipmap.ts");

  // Build a real clustered PMTiles v3 archive with leaf directories + gzipped RGBA hydro tile at (z=1, x=1, y=0).
  const dim = 16;
  const rgbaPayload = new Uint8Array(dim * dim * 4);
  for (let i = 0; i < dim * dim; i++) {
    rgbaPayload[i * 4] = 240;
    rgbaPayload[i * 4 + 1] = 1 | (4 << 4);
    rgbaPayload[i * 4 + 2] = 100;
    rgbaPayload[i * 4 + 3] = 90;
  }
  const archiveBytes = await codec.buildPMTilesArchive({
    tiles: [
      { z: 0, x: 0, y: 0, data: rgbaPayload },
      { z: 1, x: 0, y: 0, data: new Uint8Array(dim * dim * 4) },
      { z: 1, x: 1, y: 0, data: rgbaPayload },
      { z: 2, x: 2, y: 0, data: rgbaPayload },
    ],
    leafSize: 2,
    maxRootEntries: 1,
    internalCompression: codec.PMTilesCompression.GZIP,
    tileCompression: codec.PMTilesCompression.GZIP,
  });

  const rangeCalls = [];
  const archive = new archiveMod.PMTilesHydroArchive({
    url: "https://example.invalid/planetary-hydro.pmtiles",
    rangeFetcher: (start, length) => {
      rangeCalls.push([start, length]);
      return Promise.resolve(archiveBytes.slice(start, start + length));
    },
  });

  const addedCredits = [];
  const frameState = {
    creditDisplay: {
      addCreditToNextFrame(credit) {
        addedCredits.push(credit.html ?? String(credit));
      },
    },
  };

  // Before any fetch resolves, CreditDisplay MUST stay completely silent (Ardgalen §5).
  assert.equal(archive.bytesFetched, 0);
  assert.equal(archive.addCreditsToFrame(frameState), false);
  assert.equal(addedCredits.length, 0);

  const pmtilesProvider = new providerMod.PMTilesWaterAndBathymetryProvider({
    archive,
    tileSize: dim,
    minStreamingLevel: 0,
    maxStreamingLevel: 1,
  });

  // Trigger tile fetch for northeastern hemisphere (z=1, x=1, y=0) via augmentWaterMask.
  const rect = { west: 0.1, south: 0.1, east: 0.4, north: 0.4 };
  pmtilesProvider.augmentWaterMask(new Uint8Array([0]), rect, dim);
  const fetchedTile = await archive.getTileZxy(1, 1, 0);
  assert.ok(fetchedTile, "PMTilesHydroArchive must resolve (1,1,0) payload");
  assert.equal(fetchedTile.byteLength, rgbaPayload.byteLength);
  for (
    let waitIdx = 0;
    waitIdx < 100 && pmtilesProvider.epoch === 0;
    waitIdx++
  ) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.ok(archive.bytesFetched > 0 && rangeCalls.length >= 2);
  assert.equal(archive.addCreditsToFrame(frameState), true);
  assert.equal(addedCredits.length, 1);
  assert.match(addedCredits[0], /HydroSHEDS|GEBCO/);

  const aug = pmtilesProvider.augmentWaterMask(new Uint8Array([0]), rect, dim);
  assert.equal(aug.length, dim * dim);
  assert.ok(
    aug[0] >= 200,
    "PMTilesWaterAndBathymetryProvider must decode wet mask",
  );

  // ToroidalHydroClipmap L-strip updates + water.regions coupling + W6B-X3 invalidation rule.
  const regions = {
    version: 1,
    _regions: [
      {
        west: 0.18,
        south: 0.18,
        east: 0.22,
        north: 0.22,
        waterType: "ANCIENT_RIFT_LAKE",
        jerlovType: 1,
        maxDepthMeters: 350,
      },
    ],
  };
  const uploads = [];
  const sink = {
    uploadToroidalClipmapStrip(u) {
      uploads.push(u);
    },
  };
  const clipmap = new clipmapMod.ToroidalHydroClipmap({
    ringSizeTexels: 32,
    ringCount: 5,
    baseTexelMeters: 500,
    maxStripUploadsPerFrame: 32,
    archive,
    pmtilesProvider,
    waterRegions: regions,
  });

  // Inactive before first camera update -> NEVER skip tile invalidation even when WebGPU upload is attached!
  clipmap._gpuUploadActive = true;
  assert.equal(
    clipmapMod.shouldSkipToroidalTileInvalidation(frameState, clipmap),
    false,
  );

  clipmap.updateForCamera(0.2, 0.2, sink, frameState);
  assert.equal(
    new Set(uploads.map((u) => u.ringIndex)).size,
    5,
    "initial camera seed must upload physical quadrants for all 5 rings",
  );
  assert.ok(
    uploads.every((u) => u.isFullRing === true),
    "initial camera seed sub-rects must all be tagged isFullRing",
  );
  assert.equal(clipmap.getStats().partialStripUploads, 0);

  // Active with WebGPU renderer upload attached -> skip full tile invalidation; on WebGL (_gpuUploadActive = false) -> NEVER skip!
  assert.equal(
    clipmapMod.shouldSkipToroidalTileInvalidation(frameState, clipmap),
    true,
  );
  clipmap._gpuUploadActive = false;
  assert.equal(
    clipmapMod.shouldSkipToroidalTileInvalidation(frameState, clipmap),
    false,
  );
  clipmap._gpuUploadActive = true;

  // Panning by 3 texels on ring 0 emits L-strips (<= 2 world strips, partial uploads only).
  uploads.length = 0;
  const r0 = clipmap.getRingState(0);
  clipmap.updateForCamera(
    0.2 + 3 * r0.texelSizeRadLon,
    0.2 - 2 * r0.texelSizeRadLat,
    sink,
    frameState,
  );
  assert.ok(
    uploads.length >= 2,
    "camera pan must emit partial L-strip uploads",
  );
  assert.ok(
    uploads.every((u) => u.isFullRing === false),
    "small camera pan must emit partial strips rather than full-ring re-uploads",
  );

  // Mutating waterRegions.version invalidates overlapping clipmap sub-rects.
  regions.version = 2;
  uploads.length = 0;
  clipmap.updateForCamera(
    0.2 + 3 * r0.texelSizeRadLon,
    0.2 - 2 * r0.texelSizeRadLat,
    sink,
    frameState,
  );
  assert.ok(
    uploads.length >= 1,
    "water.regions version bump must re-rasterize overlapping toroidal strips",
  );
  clipmap.destroy();
}

test("3. W6B-X5 & W6B-X3: PMTilesHydroArchive Range + CreditDisplay gating, PMTilesWaterAndBathymetryProvider, ToroidalHydroClipmap L-strips, and WebGL invalidation safety", async () => {
  await runPmtilesProviderAndClipmapScenario();
});

test("4. W6B-X2, W4B-1621 & GlobeTerrain.wgsl WATER_TOROIDAL_CLIPMAP: Naga validation, wgsl-mini-eval 5-ring blend, definesExt=0 byte identity, and single deferred-destroy anchor", async () => {
  const waterMasksSrc = fs.readFileSync(
    path.join(ENGINE_SRC, "Renderer/WebGPU/WebGPUGlobeSurfaceWaterMasks.ts"),
    "utf8",
  );
  const toroidalGpuSrc = fs.readFileSync(
    path.join(ENGINE_SRC, "Renderer/WebGPU/WebGPUGlobeToroidalClipmap.ts"),
    "utf8",
  );
  const fnd7Anchor =
    "const isWaterProviderMask = texelSource?.waterProviderMask === true;";
  assert.equal(
    waterMasksSrc.split(fnd7Anchor).length - 1,
    1,
    "W6B-X2: composite-water-classification 22b anchor must remain single-occurrence",
  );
  const deferredCalls =
    waterMasksSrc.match(/context\.scheduleTextureDestroy\(/g) ?? [];
  assert.equal(
    deferredCalls.length,
    1,
    "W6B-X2: single deferred-destroy call in WebGPUGlobeSurfaceWaterMasks.ts",
  );
  assert.ok(
    !toroidalGpuSrc.includes("scheduleTextureDestroy("),
    "WebGPUGlobeToroidalClipmap.ts must route retirement through retireWaterMaskTexture",
  );
  assert.match(toroidalGpuSrc, /retireWaterMaskTexture\(/);

  // Verify definesExt === 0 strips WATER_TOROIDAL_CLIPMAP to 0 bytes.
  for (const [lo, hi] of [
    [0, 0],
    [ShaderDefine.HAS_WATER_MASK, 0],
    [ShaderDefine.HAS_WATER_MASK, ShaderDefineHi.ENHANCED_OCEAN],
  ]) {
    const extZero = preprocess(globeWgsl, lo, hi, 0);
    const legacyTwoArg = preprocess(globeWgsl, lo, hi);
    assert.equal(extZero, legacyTwoArg);
    assert.ok(!extZero.includes("waterClipmapArray"));
    assert.ok(!extZero.includes("GlobeToroidalClipmapUniforms"));
  }

  // Naga + derivative uniformity on WATER_TOROIDAL_CLIPMAP variants.
  for (const [label, lo, hi] of [
    ["WATER_TOROIDAL_CLIPMAP", ShaderDefine.HAS_WATER_MASK, 0],
    [
      "ENHANCED_OCEAN+WATER_TOROIDAL_CLIPMAP",
      ShaderDefine.HAS_WATER_MASK,
      ShaderDefineHi.ENHANCED_OCEAN,
    ],
  ]) {
    const code = preprocess(
      globeWgsl,
      lo,
      hi,
      ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
    );
    assert.ok(code.includes("var waterClipmapArray: texture_2d_array<f32>;"));
    assert.ok(
      code.includes("toroidalClipmap.clipmapControl.w"),
      "W4B-1621: skirt guard must read clipmapControl.w, never isTileSkirtVertex",
    );
    assert.ok(!code.includes("isTileSkirtVertex"));
    assert.doesNotThrow(() => validateWgsl(code), `Naga ${label}`);
    const u = analyzeDerivativeUniformity(code);
    assert.deepEqual(u.violations ?? [], [], `uniformity ${label}`);
  }

  // Execute toroidalEvalRingBlend directly from GlobeTerrain.wgsl via wgsl-mini-eval.
  const stripped = stripComments(
    preprocess(
      globeWgsl,
      ShaderDefine.HAS_WATER_MASK,
      0,
      ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
    ),
  );
  const wrapLon = compileFunction(stripped, "toroidalWrapLonDelta", {
    __functions: WGSL_FNS,
  });
  const evalRing = compileFunction(stripped, "toroidalEvalRingBlend", {
    __functions: {
      ...WGSL_FNS,
      toroidalWrapLonDelta: wrapLon,
    },
  });

  // Ring centered near +179.5 deg wrapped across antimeridian to -179.5 deg.
  const centerLon = (179.5 * Math.PI) / 180.0;
  const queryLon = (-179.5 * Math.PI) / 180.0;
  const spanRad = (4.0 * Math.PI) / 180.0;
  const centerSample = evalRing(
    vec2(centerLon, 0.1),
    vec4(centerLon, 0.1, 1.0 / spanRad, 1.0 / spanRad),
    vec4(0.25, 0.5, 0.001, 0.001),
  );
  assert.ok(Math.abs(centerSample.x - 0.75) < 1e-5);
  assert.equal(
    centerSample.z,
    0.0,
    "ring center must have 0 coarse morph blend",
  );

  const crossDateline = evalRing(
    vec2(queryLon, 0.1),
    vec4(centerLon, 0.1, 1.0 / spanRad, 1.0 / spanRad),
    vec4(0.0, 0.0, 0.001, 0.001),
  );
  assert.ok(
    Math.abs(crossDateline.w - 0.25) < 1e-4,
    `1 deg across antimeridian on 4 deg span must have maxAbs=0.25, got ${crossDateline.w}`,
  );
  assert.equal(crossDateline.z, 0.0);

  const transitionSample = evalRing(
    vec2(centerLon + spanRad * 0.42, 0.1),
    vec4(centerLon, 0.1, 1.0 / spanRad, 1.0 / spanRad),
    vec4(0.0, 0.0, 0.001, 0.001),
  );
  assert.ok(
    Math.abs(transitionSample.z - 0.5) < 1e-3,
    `midpoint of [0.36, 0.48] smoothstep band must blend ~0.5, got ${transitionSample.z}`,
  );

  // Producer -> consumer coupling (N-AZAGHUL-1 / M-AZ-5a): feed real
  // ToroidalHydroClipmap#packUniformFloats() with non-zero toroidal wrap
  // offsets directly into toroidalEvalRingBlend.
  const clipmapMod =
    await import("../../packages/engine/Source/Scene/ToroidalHydroClipmap.ts");
  const liveClipmap = new clipmapMod.ToroidalHydroClipmap({
    ringSizeTexels: 32,
    ringCount: 5,
    baseTexelMeters: 500,
    maxStripUploadsPerFrame: 16,
  });
  liveClipmap.updateForCamera(0.23, -0.17);
  const packedFloats = liveClipmap.packUniformFloats();
  const b0 = 0;
  assert.ok(
    packedFloats[b0 + 4] > 0.02 && packedFloats[b0 + 5] > 0.02,
    `expected non-zero toroidal wrap offsets in out[4..5], got (${packedFloats[b0 + 4]}, ${packedFloats[b0 + 5]})`,
  );
  const packedCenterSpan = vec4(
    packedFloats[b0],
    packedFloats[b0 + 1],
    packedFloats[b0 + 2],
    packedFloats[b0 + 3],
  );
  const packedOffsetTexel = vec4(
    packedFloats[b0 + 4],
    packedFloats[b0 + 5],
    packedFloats[b0 + 6],
    packedFloats[b0 + 7],
  );
  const queryVec = vec2(0.23002, -0.16998);
  const liveShaderSample = evalRing(
    queryVec,
    packedCenterSpan,
    packedOffsetTexel,
  );
  const cpuRingSample = liveClipmap.computeRingUv(0, 0.23002, -0.16998);
  assert.ok(
    Math.abs(liveShaderSample.x - cpuRingSample.u) < 1e-4 &&
      Math.abs(liveShaderSample.y - cpuRingSample.v) < 1e-4,
    "ToroidalHydroClipmap#packUniformFloats() fed into toroidalEvalRingBlend must match CPU toroidal ring UV",
  );
  const zeroOffsetSample = evalRing(
    queryVec,
    packedCenterSpan,
    vec4(0.0, 0.0, packedFloats[b0 + 6], packedFloats[b0 + 7]),
  );
  assert.ok(
    Math.abs(liveShaderSample.x - zeroOffsetSample.x) > 0.02 &&
      Math.abs(liveShaderSample.y - zeroOffsetSample.y) > 0.02,
    "zeroing packed out[b+4]/out[b+5] toroidal wrap offsets must shift sampled ring UVs",
  );
  liveClipmap.destroy();
});

test("5. §8.2 Antimeridian audit: LakeWaterClassificationProvider and CompositeWaterClassificationProvider wrap cleanly across ±180°", async () => {
  const providerMod =
    await import("../../packages/engine/Source/Scene/WaterClassificationProvider.ts");
  // Build minimal LWM2 binary with one lake straddling +179.6°..+180.4° (stored in eastern shift).
  const minLon = (179.6 * Math.PI) / 180.0;
  const maxLon = (180.4 * Math.PI) / 180.0;
  const minLat = (65.0 * Math.PI) / 180.0;
  const maxLat = (65.6 * Math.PI) / 180.0;
  const buf = new ArrayBuffer(8 + 20 + 4 + 4 * 4);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x324d574c, true);
  dv.setUint32(4, 1, true);
  dv.setFloat32(8, minLon, true);
  dv.setFloat32(12, minLat, true);
  dv.setFloat32(16, maxLon, true);
  dv.setFloat32(20, maxLat, true);
  dv.setUint8(24, 1);
  dv.setUint8(25, 45);
  dv.setUint16(26, 1, true);
  dv.setUint32(28, 4, true);
  const verts = [
    [0, 0],
    [65535, 0],
    [65535, 65535],
    [0, 65535],
  ];
  verts.forEach(([u, v], idx) => {
    dv.setUint16(32 + idx * 4, u, true);
    dv.setUint16(34 + idx * 4, v, true);
  });

  const lakeProv = new providerMod.LakeWaterClassificationProvider(buf);

  const westSideTile = {
    west: (-180.0 * Math.PI) / 180.0,
    south: (65.1 * Math.PI) / 180.0,
    east: (-179.7 * Math.PI) / 180.0,
    north: (65.5 * Math.PI) / 180.0,
  };
  assert.equal(
    lakeProv.intersectsRectangle(westSideTile),
    true,
    "western [-180°, -179.7°] tile must detect antimeridian-crossing lake",
  );
  const mask = lakeProv.augmentWaterMask(new Uint8Array([0]), westSideTile, 16);
  assert.equal(mask.length, 256);
  assert.ok(
    mask.some((v) => v > 200),
    "western tile must rasterize wet texels from +179.6°..+180.4° lake",
  );

  // CompositeWaterClassificationProvider antimeridian WaterRegion (west > east).
  const comp = new providerMod.CompositeWaterClassificationProvider([], {
    waterRegions: {
      _regions: [
        {
          id: "chukotka-strait",
          west: (179.5 * Math.PI) / 180.0,
          east: (-179.5 * Math.PI) / 180.0,
          south: (64.0 * Math.PI) / 180.0,
          north: (66.0 * Math.PI) / 180.0,
          show: true,
          waterType: "OCEAN",
        },
      ],
    },
  });
  const eastMask = comp.augmentWaterMask(
    new Uint8Array([0]),
    {
      west: (179.6 * Math.PI) / 180.0,
      east: Math.PI,
      south: (64.5 * Math.PI) / 180.0,
      north: (65.5 * Math.PI) / 180.0,
    },
    8,
  );
  const westMask = comp.augmentWaterMask(
    new Uint8Array([0]),
    {
      west: -Math.PI,
      east: (-179.6 * Math.PI) / 180.0,
      south: (64.5 * Math.PI) / 180.0,
      north: (65.5 * Math.PI) / 180.0,
    },
    8,
  );
  assert.ok(eastMask.every((v) => v === 255));
  assert.ok(westMask.every((v) => v === 255));
});

test("6. BEHAVIOURAL MUTANTS: CreditDisplay pre-fetch leak, broken toroidal longitude wrap, and WebGL invalidation skip all fail with AssertionError", async () => {
  // Mutant A: PMTilesHydroArchive credits frame before any byte is fetched.
  const archivePath = path.join(ENGINE_SRC, "Scene/PMTilesHydroArchive.ts");
  const archiveSrc = fs
    .readFileSync(archivePath, "utf8")
    .replace(/\r\n/g, "\n");
  const mutArchiveMod = await bundle({
    path: archivePath,
    source: archiveSrc,
    real: ["PMTilesHydroCodec.ts"],
    mutate: (t) =>
      t.replace(
        "if (this._isDestroyed || this._unavailable || this.bytesFetched <= 0) {",
        "if (this._isDestroyed || this._unavailable) {",
      ),
    label: "M-W6B-1 pre-fetch credit leak",
  });
  await assert.rejects(
    async () => {
      await runPmtilesProviderAndClipmapScenario({
        archiveModule: mutArchiveMod,
      });
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant B: GlobeTerrain.wgsl toroidalWrapLonDelta omits antimeridian wrap.
  const stripped = stripComments(
    preprocess(
      globeWgsl,
      ShaderDefine.HAS_WATER_MASK,
      0,
      ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
    ),
  );
  const mutatedWgsl = mutateOrFail(
    stripped,
    (s) =>
      s.replace(
        "return delta - round(delta * 0.15915494309) * 6.28318530718;",
        "return delta;",
      ),
    "M-W6B-2 drop toroidal longitude wrap",
  );
  assert.throws(
    () => {
      const wrapLon = compileFunction(mutatedWgsl, "toroidalWrapLonDelta", {
        __functions: WGSL_FNS,
      });
      const evalRing = compileFunction(mutatedWgsl, "toroidalEvalRingBlend", {
        __functions: { ...WGSL_FNS, toroidalWrapLonDelta: wrapLon },
      });
      const centerLon = (179.5 * Math.PI) / 180.0;
      const queryLon = (-179.5 * Math.PI) / 180.0;
      const spanRad = (4.0 * Math.PI) / 180.0;
      const crossDateline = evalRing(
        vec2(queryLon, 0.1),
        vec4(centerLon, 0.1, 1.0 / spanRad, 1.0 / spanRad),
        vec4(0.0, 0.0, 0.001, 0.001),
      );
      assert.ok(Math.abs(crossDateline.w - 0.25) < 1e-4);
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant C: shouldSkipToroidalTileInvalidation skips on WebGL (_gpuUploadActive = false) too, and Scene/ToroidalHydroClipmap.ts stays backend-agnostic (zero isWebGPU).
  const clipmapPath = path.join(ENGINE_SRC, "Scene/ToroidalHydroClipmap.ts");
  const clipmapSrc = fs
    .readFileSync(clipmapPath, "utf8")
    .replace(/\r\n/g, "\n");
  assert.equal(
    /\bisWebGPU\b/.test(clipmapSrc),
    false,
    "Scene/ToroidalHydroClipmap.ts must not branch on isWebGPU (Principle 2)",
  );
  const mutClipmapMod = await bundle({
    path: clipmapPath,
    source: clipmapSrc,
    real: ["rasterizeWaterMaskTileKernel.ts"],
    mutate: (t) =>
      t.replace(
        "return clipmap?._gpuUploadActive === true && Boolean(clipmap?.isActive);",
        "return Boolean(clipmap?.isActive);",
      ),
    label: "M-W6B-3 skip invalidation on WebGL",
  });
  assert.throws(
    () => {
      const fakeClipmap = { isActive: true, _gpuUploadActive: false };
      assert.equal(
        mutClipmapMod.shouldSkipToroidalTileInvalidation({}, fakeClipmap),
        false,
      );
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant D (M-AZ-5a): ToroidalHydroClipmap#packRingUniforms zeroes out[b + 4..5] toroidal wrap offsets.
  const mutZeroOffsetMod = await bundle({
    path: clipmapPath,
    source: clipmapSrc,
    real: [
      "rasterizeWaterMaskTileKernel.ts",
      "ToroidalHydroHelpers.ts",
      "ToroidalHydroClipmapGeometry.ts",
    ],
    mutate: (t) =>
      t
        .replace("out[b + 4] = r.toroidalOffsetU;", "out[b + 4] = 0.0;")
        .replace("out[b + 5] = r.toroidalOffsetV;", "out[b + 5] = 0.0;"),
    label: "M-AZ-5a zero packed toroidal wrap offsets",
  });
  assert.throws(
    () => {
      const wrapLon = compileFunction(stripped, "toroidalWrapLonDelta", {
        __functions: WGSL_FNS,
      });
      const evalRing = compileFunction(stripped, "toroidalEvalRingBlend", {
        __functions: { ...WGSL_FNS, toroidalWrapLonDelta: wrapLon },
      });
      const mutClipmap = new mutZeroOffsetMod.ToroidalHydroClipmap({
        ringSizeTexels: 32,
        ringCount: 5,
        baseTexelMeters: 500,
        maxStripUploadsPerFrame: 16,
      });
      mutClipmap.updateForCamera(0.23, -0.17);
      const out = mutClipmap.packUniformFloats();
      const s = evalRing(
        vec2(0.23002, -0.16998),
        vec4(out[0], out[1], out[2], out[3]),
        vec4(out[4], out[5], out[6], out[7]),
      );
      const zeroRef = evalRing(
        vec2(0.23002, -0.16998),
        vec4(out[0], out[1], out[2], out[3]),
        vec4(0.0, 0.0, out[6], out[7]),
      );
      mutClipmap.destroy();
      assert.ok(
        Math.abs(s.x - zeroRef.x) > 0.02 && Math.abs(s.y - zeroRef.y) > 0.02,
      );
    },
    { code: "ERR_ASSERTION" },
  );
});
