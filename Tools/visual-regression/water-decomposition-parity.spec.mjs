// @purpose Verifies < 950-line structural ceilings, 0 async/await tokens in extracted engine modules, 100% runtime export and prototype parity, behavioral execution of all 5 water classification providers (including .then() Promise-chain prefetchTile/prefetchCell) and both WebGPU globe CameraUniforms/TileUniforms packers across 3D/2D/Columbus/atmosphere/clipping/translucency/imagery/water/vector modes, and 6 adversarial inertness mutants across every extracted companion module.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

globalThis.GPUBufferUsage ??= { UNIFORM: 0x0040, COPY_DST: 0x0008 };

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const engineSource = path.join(root, "packages", "engine", "Source");
const sceneDir = path.join(engineSource, "Scene");
const webgpuDir = path.join(engineSource, "Renderer", "WebGPU");
const coreDir = path.join(engineSource, "Core");

const PLAN_NAMED_FILES =
  "Renderer/WebGPU/WebGPUGlobeSurfaceCameraUB.ts Renderer/WebGPU/WebGPUGlobeSurfaceTileUB.ts Renderer/WebGPU/WebGPUOceanRenderer.ts Scene/WaterClassificationProvider.ts Scene/BathymetryTensorMap.ts".split(
    " ",
  );

const COMPANION_FILES =
  "Renderer/WebGPU/WebGPUGlobeSurfaceCameraBlocksUB.ts Renderer/WebGPU/WebGPUGlobeSurfaceTileBlocksUB.ts Scene/LakeWaterClassificationProvider.ts Scene/RiverWaterClassificationProvider.ts Scene/PMTilesWaterAndBathymetryProvider.ts Scene/CloudTiledWaterAndBathymetryProvider.ts".split(
    " ",
  );

const ALL_ELEVEN_FILES = [...PLAN_NAMED_FILES, ...COMPANION_FILES];

function stripCommentsAndStrings(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/.*$/gm, " ")
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
}

function swapOnce(basename, anchor, replacement, label) {
  return {
    basename,
    label,
    mutate(source) {
      const occurrences = source.split(anchor).length - 1;
      assert.equal(
        occurrences,
        1,
        `mutant ${label}: expected exact single anchor in ${basename}, got ${occurrences}`,
      );
      return source.replace(anchor, () => replacement);
    },
  };
}

function buildLwm2LakeBuffer(
  magicLwm2,
  { west, south, east, north, waterTypeCode = 1, sqrtMaxDepthQ8 = 96 },
) {
  const buf = new ArrayBuffer(48);
  const view = new DataView(buf);
  view.setUint32(0, magicLwm2, true);
  view.setUint32(4, 1, true);
  view.setFloat32(8, west, true);
  view.setFloat32(12, south, true);
  view.setFloat32(16, east, true);
  view.setFloat32(20, north, true);
  view.setUint8(24, waterTypeCode);
  view.setUint8(25, sqrtMaxDepthQ8);
  view.setUint16(26, 1, true);
  view.setUint32(28, 4, true);
  const corners = [
    [16384, 16384],
    [49152, 16384],
    [49152, 49152],
    [16384, 49152],
  ];
  let o = 32;
  for (const [u, v] of corners) {
    view.setUint16(o, u, true);
    view.setUint16(o + 2, v, true);
    o += 4;
  }
  return buf;
}

function buildNe1rRiverBuffer(
  magicNe1r,
  { west, south, east, north, halfWidthRad = 0.0008, strahler = 9 },
) {
  const buf = new ArrayBuffer(60);
  const view = new DataView(buf);
  view.setUint32(0, magicNe1r, true);
  view.setUint32(4, 1, true);
  view.setFloat64(8, west, true);
  view.setFloat64(16, south, true);
  view.setFloat64(24, east, true);
  view.setFloat64(32, north, true);
  view.setFloat32(40, halfWidthRad, true);
  view.setUint32(44, ((strahler & 0x0f) << 28) | 2, true);
  view.setUint16(48, 8192, true);
  view.setUint16(50, 32768, true);
  view.setUint16(52, 65535, true);
  view.setUint16(54, 57344, true);
  view.setUint16(56, 32768, true);
  view.setUint16(58, 65535, true);
  return buf;
}

function buildCwt1Fixtures(magicCwt1, lakeBuf, riverBuf, col, row) {
  const bathyBytesLen = 12 + 2 * 2 * 4;
  const payload = new Uint8Array(
    16 + lakeBuf.byteLength + riverBuf.byteLength + bathyBytesLen,
  );
  const pView = new DataView(payload.buffer);
  pView.setUint32(0, 0, true);
  pView.setUint32(4, lakeBuf.byteLength, true);
  pView.setUint32(8, riverBuf.byteLength, true);
  pView.setUint32(12, bathyBytesLen, true);

  let pOff = 16;
  payload.set(new Uint8Array(lakeBuf), pOff);
  pOff += lakeBuf.byteLength;
  payload.set(new Uint8Array(riverBuf), pOff);
  pOff += riverBuf.byteLength;

  pView.setUint32(pOff, 0x31544247, true);
  pView.setUint16(pOff + 4, 2, true);
  pView.setUint16(pOff + 6, 2, true);
  pView.setUint32(pOff + 8, 0, true);
  const bData = payload.subarray(pOff + 12);
  for (let i = 0; i < 4; i++) {
    bData[i * 4 + 0] = 150;
    bData[i * 4 + 1] = 2;
    bData[i * 4 + 2] = 1;
    bData[i * 4 + 3] = 75;
  }

  const cols = 36;
  const rows = 18;
  const totalCells = cols * rows;
  const dirBytes = 16 + totalCells * 16;
  const directoryBuf = new ArrayBuffer(dirBytes);
  const dView = new DataView(directoryBuf);
  dView.setUint32(0, magicCwt1, true);
  dView.setUint16(4, cols, true);
  dView.setUint16(6, rows, true);
  dView.setUint32(8, 16, true);
  dView.setUint32(12, totalCells, true);

  const dOff = 16 + (row * cols + col) * 16;
  dView.setUint32(dOff + 0, dirBytes, true);
  dView.setUint32(dOff + 4, payload.byteLength, true);
  dView.setUint32(dOff + 8, 1, true);
  dView.setUint32(dOff + 12, 2, true);

  return { directoryBuf, payload, payloadOffset: dirBytes };
}

// The math modules live in `@cesium/core`; the geoid, transform and datum
// modules are still in the engine's own `Core/`.
const CORE_DEFAULTS = [
  ..."Cartesian3 Cartographic Ellipsoid EncodedCartesian3 Matrix3 Matrix4 Rectangle WebMercatorProjection"
    .split(" ")
    .map((n) => `export { ${n} } from '@cesium/core';`),
  ..."GeoidUndulationGrid Transforms VerticalDatum"
    .split(" ")
    .map((n) => `export { default as ${n} } from '../../Core/${n}.js';`),
];

const WEBGPU_ENTRY_SOURCE = [
  "export * from './WebGPUGlobeSurfaceTypes.js';",
  "export * as CameraUB from './WebGPUGlobeSurfaceCameraUB.js';",
  "export * as CameraBlocksUB from './WebGPUGlobeSurfaceCameraBlocksUB.js';",
  "export * as TileUB from './WebGPUGlobeSurfaceTileUB.js';",
  "export * as TileBlocksUB from './WebGPUGlobeSurfaceTileBlocksUB.js';",
  "export * as OceanRenderer from './WebGPUOceanRenderer.js';",
  "export { default as OceanRendererDefault } from './WebGPUOceanRenderer.js';",
  "export { default as SceneMode } from '../../Scene/SceneMode.js';",
  ...CORE_DEFAULTS,
].join("\n");

// WebGPUOceanWeatherCoupling.ts is real: the camera-blocks packer reads its
// storm lightning bounce (0 with no storm). WebGPUOceanComputeChain.ts is
// real: the ocean renderer builds its twiddle scratch from N and LOG2N when
// the module loads.
const WEBGPU_REAL =
  "WebGPUGlobeSurfaceTypes.ts WebGPUGlobeSurfaceWaterUB.ts WebGPUGlobeSurfaceCameraUB.ts WebGPUGlobeSurfaceCameraBlocksUB.ts WebGPUOceanWeatherCoupling.ts WebGPUGlobeSurfaceTileUB.ts WebGPUGlobeSurfaceTileBlocksUB.ts GlobeSurfaceWeathering.ts WebGPUGlobeTunables.ts WebGPUVectorTileResources.ts WebGPUGlobeLightingFade.ts WebGPUGlobeFragmentDebug.ts WebGPUCloudShadowFrame.ts WebGPUOceanRenderer.ts WebGPUOceanComputeChain.ts WebGPUOceanLifecycle.ts WebGPUOceanDrawUniforms.ts webgpuTypeHelpers.ts CelestialWaterReflection.js GlobeNightImagery.js GlobeOceanWaveClock.js resolveImageryLayerValue.js SceneMode.js ShadowMode.js SplitDirection.js".split(
    " ",
  );

const WEBGPU_STUBS = {
  "../../Scene/GlobeSurfaceTileProviderRendering.js": `
    export const isUndergroundVisible = (_tp, fs) => Boolean(fs?.cameraUnderground);
    export const clipRectangleAntimeridian = (_tileRect, transRect) => transRect;
  `,
  "./WebGPURTEAssertions.js":
    "export const assertCameraRTERoundTrip = () => {};",
  "./WebGPULogDepth.js":
    "export const recordLogDepthEncoder = () => {}; export const isWebGPULogDepthActive = () => false;",
  "./WebGPUGlobeSurfaceTextures.js":
    "export const resolveImageryProjection = (_h, ti) => ({ isMercator: Boolean(ti?.useWebMercatorT) });",
  "../../Core/TideModel.js":
    "export default { computeTideHeight: () => 0.25 };",
  "../../Shaders/WebGPU/Ocean/OceanSurface.js":
    "export default 'alias OceanHalf = f32;\\nalias OceanHalf3 = vec3<f32>;\\nfn main() {}';",
};

const WEBGPU_PRESEED =
  "WebGPUGlobeSurfaceCameraUB.ts WebGPUGlobeSurfaceCameraBlocksUB.ts WebGPUGlobeSurfaceTileUB.ts WebGPUGlobeSurfaceTileBlocksUB.ts WebGPUGlobeSurfaceWaterUB.ts WebGPUOceanRenderer.ts"
    .split(" ")
    .map((f) => path.join(webgpuDir, f));

const loadWebgpuBundle = (overrides = []) =>
  bundle({
    path: path.join(webgpuDir, "__water-decomposition-parity-webgpu.ts"),
    source: WEBGPU_ENTRY_SOURCE,
    real: WEBGPU_REAL,
    realDir: coreDir,
    preseed: WEBGPU_PRESEED,
    stubSources: WEBGPU_STUBS,
    overrides,
  });

const SCENE_PROVIDERS_ENTRY = [
  "export * as EntryProviders from './WaterClassificationProvider.js';",
  "export { default as EntryDefault } from './WaterClassificationProvider.js';",
  "export * as LakeMod from './LakeWaterClassificationProvider.js';",
  "export * as RiverMod from './RiverWaterClassificationProvider.js';",
  "export * as PMTilesMod from './PMTilesWaterAndBathymetryProvider.js';",
  "export * as CloudMod from './CloudTiledWaterAndBathymetryProvider.js';",
].join("\n");

const SCENE_PROVIDERS_REAL =
  "WaterClassificationProvider.ts LakeWaterClassificationProvider.ts RiverWaterClassificationProvider.ts PMTilesWaterAndBathymetryProvider.ts CloudTiledWaterAndBathymetryProvider.ts GlobalCoastlineWaterClassificationProvider.ts BathymetryTensorMap.ts BathymetryOceanographicOptics.ts BathymetryWmtsTileProvider.ts WeatherFieldGrid.js".split(
    " ",
  );

const loadSceneProvidersBundle = (overrides = []) =>
  bundle({
    path: path.join(sceneDir, "__water-decomposition-parity-scene.ts"),
    source: SCENE_PROVIDERS_ENTRY,
    real: SCENE_PROVIDERS_REAL,
    realDir: coreDir,
    preseed:
      "WaterClassificationProvider.ts LakeWaterClassificationProvider.ts RiverWaterClassificationProvider.ts PMTilesWaterAndBathymetryProvider.ts CloudTiledWaterAndBathymetryProvider.ts"
        .split(" ")
        .map((f) => path.join(sceneDir, f)),
    stubSources: {
      "./WasmHydroBridge.js":
        "export default { isReady: () => false, sampleTensorBatch: () => false };",
      "./PMTilesHydroArchive.js":
        "export class PMTilesHydroArchive { getTileZxy() { return Promise.resolve(null); } }",
    },
    overrides,
  });

// ---------------------------------------------------------------------------
// 1. Line-Count Ceiling Gate (< 950 lines) & Code Hygiene
// ---------------------------------------------------------------------------

test("1. All 5 plan-named files and all 6 extracted companion modules stay strictly < 950 lines with LF line endings and 0 async/await tokens in extracted modules", () => {
  for (const rel of ALL_ELEVEN_FILES) {
    const abs = path.join(engineSource, rel);
    assert.ok(fs.existsSync(abs), `expected engine file to exist: ${rel}`);
    const buf = fs.readFileSync(abs);
    // The committed blob is LF. A checkout with `core.autocrlf=true` turns
    // every line ending into CRLF, so a uniformly CRLF file is that same
    // blob; a lone CR, or a mix of the two endings, is refused everywhere.
    const crCount = buf.filter((b) => b === 13).length;
    const lfCount = buf.filter((b) => b === 10).length;
    const crlfCount = buf.filter(
      (b, i) => b === 13 && buf[i + 1] === 10,
    ).length;
    assert.equal(crlfCount, crCount, `${rel} must contain no lone CR byte`);
    assert.ok(
      crCount === 0 || crCount === lfCount,
      `${rel} must not mix LF and CRLF line endings (${crCount} CR, ${lfCount} LF)`,
    );
    assert.equal(buf[buf.length - 1], 10, `${rel} must end with trailing LF`);
    const wcLines = buf.filter((b) => b === 10).length;
    assert.ok(
      wcLines < 950,
      `${rel} must stay < 950 lines (got ${wcLines} lines)`,
    );
  }

  for (const rel of COMPANION_FILES) {
    const stripped = stripCommentsAndStrings(
      fs.readFileSync(path.join(engineSource, rel), "utf8"),
    );
    assert.equal(
      /\basync\b/.test(stripped),
      false,
      `${rel} must contain 0 async tokens`,
    );
    assert.equal(
      /\bawait\b/.test(stripped),
      false,
      `${rel} must contain 0 await tokens`,
    );
    assert.equal(
      /\bexport\s*\{[^}]*\}\s*from\b/.test(stripped),
      false,
      `${rel} must not use single-statement export-from shorthand`,
    );
  }

  for (const rel of [
    "Scene/WaterClassificationProvider.ts",
    "Renderer/WebGPU/WebGPUGlobeSurfaceCameraUB.ts",
    "Renderer/WebGPU/WebGPUGlobeSurfaceTileUB.ts",
  ]) {
    const stripped = stripCommentsAndStrings(
      fs.readFileSync(path.join(engineSource, rel), "utf8"),
    );
    assert.equal(
      /\bexport\s*\{[^}]*\}\s*from\b/.test(stripped),
      false,
      `${rel} must use two-statement import + export re-exports`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. Full Runtime Export & Prototype Identity Parity
// ---------------------------------------------------------------------------

test("2. Runtime exports, default exports, and class prototypes match identically across entry and companion modules", async () => {
  const [
    entryWater,
    lakeMod,
    riverMod,
    pmtilesMod,
    cloudMod,
    bathyEntry,
    bathyOptics,
    bathyWmts,
    wgpu,
  ] = await Promise.all([
    import("../../packages/engine/Source/Scene/WaterClassificationProvider.js"),
    import("../../packages/engine/Source/Scene/LakeWaterClassificationProvider.js"),
    import("../../packages/engine/Source/Scene/RiverWaterClassificationProvider.js"),
    import("../../packages/engine/Source/Scene/PMTilesWaterAndBathymetryProvider.js"),
    import("../../packages/engine/Source/Scene/CloudTiledWaterAndBathymetryProvider.js"),
    import("../../packages/engine/Source/Scene/BathymetryTensorMap.js"),
    import("../../packages/engine/Source/Scene/BathymetryOceanographicOptics.js"),
    import("../../packages/engine/Source/Scene/BathymetryWmtsTileProvider.js"),
    loadWebgpuBundle(),
  ]);

  const identicalPairs = [
    [entryWater.default, lakeMod.LakeWaterClassificationProvider],
    [
      entryWater.LakeWaterClassificationProvider,
      lakeMod.LakeWaterClassificationProvider,
    ],
    [
      entryWater.LakeWaterClassificationProvider.prototype,
      lakeMod.LakeWaterClassificationProvider.prototype,
    ],
    [entryWater.getPaddedLakeScratchBytes, lakeMod.getPaddedLakeScratchBytes],
    [entryWater.rasterizePolygon, lakeMod.rasterizePolygon],
    [
      entryWater.RiverWaterClassificationProvider,
      riverMod.RiverWaterClassificationProvider,
    ],
    [
      entryWater.RiverWaterClassificationProvider.prototype,
      riverMod.RiverWaterClassificationProvider.prototype,
    ],
    [entryWater.rasterizeRiverPolyline, riverMod.rasterizeRiverPolyline],
    [entryWater.MAGIC_NE1R, riverMod.MAGIC_NE1R],
    [entryWater.SpatialBoundingGridIndex, riverMod.SpatialBoundingGridIndex],
    [
      entryWater.PMTilesWaterAndBathymetryProvider,
      pmtilesMod.PMTilesWaterAndBathymetryProvider,
    ],
    [
      entryWater.PMTilesWaterAndBathymetryProvider.prototype,
      pmtilesMod.PMTilesWaterAndBathymetryProvider.prototype,
    ],
    [
      entryWater.CloudTiledWaterAndBathymetryProvider,
      cloudMod.CloudTiledWaterAndBathymetryProvider,
    ],
    [
      entryWater.CloudTiledWaterAndBathymetryProvider.prototype,
      cloudMod.CloudTiledWaterAndBathymetryProvider.prototype,
    ],
    [entryWater.MAGIC_CWT1, cloudMod.MAGIC_CWT1],
    [
      bathyEntry.evaluateUnderwaterVerticalProfile,
      bathyOptics.evaluateUnderwaterVerticalProfile,
    ],
    [
      bathyEntry.WMTSBathymetryTensorTileProvider,
      bathyWmts.WMTSBathymetryTensorTileProvider,
    ],
    [wgpu.CameraUB.writeUniformSlice, wgpu.CameraBlocksUB.writeUniformSlice],
    [
      wgpu.CameraUB.computeModifiedModelView,
      wgpu.CameraBlocksUB.computeModifiedModelView,
    ],
    [
      wgpu.OceanRendererDefault.updateWebGPUOcean,
      wgpu.OceanRenderer.updateWebGPUOcean,
    ],
    [
      wgpu.OceanRendererDefault.destroyWebGPUOceanResources,
      wgpu.OceanRenderer.destroyWebGPUOceanResources,
    ],
  ];
  for (const [actual, expected] of identicalPairs) {
    assert.equal(actual, expected);
  }
  for (const fn of [
    entryWater.CompositeWaterClassificationProvider,
    bathyEntry.parseBundledBathymetryTensor,
    wgpu.CameraUB.createCameraUniformBuffer,
    wgpu.CameraUB.writeEyeCartographicTail,
    wgpu.CameraUB.writeCelestialWaterTail,
    wgpu.TileUB.createTileUniformBuffer,
    wgpu.TileUB.fractionalPart,
    wgpu.TileBlocksUB.packImageryLayerParameters,
    wgpu.OceanRenderer.updateWebGPUOcean,
    wgpu.OceanRenderer.destroyWebGPUOceanResources,
  ]) {
    assert.equal(typeof fn, "function");
  }
  assert.equal(wgpu.CameraUB.CELESTIAL_WATER_FLOATS, 12);
  assert.equal(wgpu.CameraUB.EYE_CARTOGRAPHIC_FLOATS, 20);
});

// ---------------------------------------------------------------------------
// 3. Behavioral Execution of All 5 Water Classification Providers
// ---------------------------------------------------------------------------

async function runAllFiveWaterProvidersScenario(mod) {
  const {
    MAGIC_LWM2,
    MAGIC_NE1R,
    MAGIC_CWT1,
    LakeWaterClassificationProvider,
    RiverWaterClassificationProvider,
    PMTilesWaterAndBathymetryProvider,
    CloudTiledWaterAndBathymetryProvider,
    CompositeWaterClassificationProvider,
  } = mod.EntryProviders;

  const deg = Math.PI / 180;
  const tileRect = {
    west: 10.0 * deg,
    south: 45.0 * deg,
    east: 11.0 * deg,
    north: 46.0 * deg,
  };
  const centerIdx = 16 * 32 + 16;

  const lakeBuf = buildLwm2LakeBuffer(MAGIC_LWM2, {
    west: 10.1 * deg,
    south: 45.1 * deg,
    east: 10.9 * deg,
    north: 45.9 * deg,
    waterTypeCode: 1,
    sqrtMaxDepthQ8: 96,
  });
  const lakeProvider = new LakeWaterClassificationProvider(lakeBuf);
  const lakeMask = lakeProvider.augmentWaterMask(
    new Uint8Array([0]),
    tileRect,
    32,
  );
  assert.ok(
    lakeMask && lakeMask.length === 32 * 32 && lakeMask[centerIdx] > 180,
  );
  assert.equal(lakeMask._rgbaHydroData[centerIdx * 4 + 1] & 0x0f, 1);

  const riverBuf = buildNe1rRiverBuffer(MAGIC_NE1R, {
    west: 10.05 * deg,
    south: 45.45 * deg,
    east: 10.95 * deg,
    north: 45.55 * deg,
    halfWidthRad: 0.0012,
    strahler: 9,
  });
  const riverProvider = new RiverWaterClassificationProvider(riverBuf);
  const riverMask = riverProvider.augmentWaterMask(
    new Uint8Array([0]),
    tileRect,
    32,
  );
  assert.ok(riverMask && riverMask.reduce((m, v) => (v > m ? v : m), 0) > 120);
  assert.ok(riverMask._rgbaHydroData instanceof Uint8Array);

  const tileSize = 16;
  const syntheticRgba = new Uint8Array(tileSize * tileSize * 4);
  for (let i = 0; i < tileSize * tileSize; i++) {
    syntheticRgba[i * 4 + 0] = 220;
    syntheticRgba[i * 4 + 1] = 3;
    syntheticRgba[i * 4 + 2] = 110;
    syntheticRgba[i * 4 + 3] = 80;
  }
  let fetchedCount = 0;
  const pmtilesProvider = new PMTilesWaterAndBathymetryProvider({
    tileSize,
    minStreamingLevel: 8,
    maxStreamingLevel: 12,
    tileFetcher: (level, x, y) =>
      Promise.resolve().then(() => {
        fetchedCount++;
        return level === 8 && x === 270 && y === 63 ? syntheticRgba : undefined;
      }),
  });
  const prefetched = await pmtilesProvider.prefetchTile(270, 63, 8);
  assert.ok(prefetched && fetchedCount === 1);
  assert.equal(prefetched.mask[0], 220);
  assert.equal(prefetched.rgbaHydroData[1], 3);
  const childUpsampled = pmtilesProvider.upsampleParentTile(
    prefetched,
    540,
    126,
    9,
  );
  assert.equal(childUpsampled.upsampledFromParent, true);
  assert.equal(childUpsampled.mask[0], 220);

  const midLon = (tileRect.west + tileRect.east) * 0.5;
  const midLat = (tileRect.south + tileRect.north) * 0.5;
  const col = Math.floor(((midLon + Math.PI) / (2 * Math.PI)) * 36);
  const row = Math.floor(((Math.PI * 0.5 - midLat) / Math.PI) * 18);
  const { directoryBuf, payload, payloadOffset } = buildCwt1Fixtures(
    MAGIC_CWT1,
    lakeBuf,
    riverBuf,
    col,
    row,
  );
  let rangeCalls = 0;
  const cloudProvider = new CloudTiledWaterAndBathymetryProvider({
    directoryOrArchiveBuffer: directoryBuf,
    rangeFetcher: (offset, length) =>
      Promise.resolve().then(() => {
        rangeCalls++;
        assert.equal(offset, payloadOffset);
        assert.equal(length, payload.byteLength);
        return payload.slice();
      }),
  });
  const [cellA, cellB] = await Promise.all([
    cloudProvider.prefetchCell(col, row),
    cloudProvider.prefetchCell(col, row),
  ]);
  assert.equal(rangeCalls, 1);
  assert.ok(cellA && cellA === cellB);
  const cloudMask = cloudProvider.generateWaterMask(tileRect, 32);
  assert.ok(cloudMask && cloudMask[centerIdx] > 180);
  assert.ok(cloudMask._rgbaHydroData[centerIdx * 4 + 2] > 0);

  const compEntry = new CompositeWaterClassificationProvider([
    new LakeWaterClassificationProvider(lakeBuf),
    new RiverWaterClassificationProvider(riverBuf),
  ]);
  const compCompanion = new CompositeWaterClassificationProvider([
    new mod.LakeMod.LakeWaterClassificationProvider(lakeBuf),
    new mod.RiverMod.RiverWaterClassificationProvider(riverBuf),
  ]);
  const maskEntry = compEntry.generateWaterMask(tileRect, 32);
  const maskCompanion = compCompanion.generateWaterMask(tileRect, 32);
  assert.deepEqual(maskEntry, maskCompanion);
  assert.deepEqual(maskEntry._rgbaHydroData, maskCompanion._rgbaHydroData);
}

test("3. All 5 water classification providers execute and match bit-for-bit across entry and companion modules", async () => {
  const sceneBundle = await loadSceneProvidersBundle();
  await runAllFiveWaterProvidersScenario(sceneBundle);
});

// ---------------------------------------------------------------------------
// 4. Behavioral Execution of CameraUB & TileUB Packers (3D + 2D + Full Tails)
// ---------------------------------------------------------------------------

function makeIdentityMat4(diag = 1.0) {
  const m = new Float64Array(16);
  m[0] = diag;
  m[5] = diag;
  m[10] = diag;
  m[15] = 1.0;
  return m;
}

function runCameraAndTilePackersScenario(wgpu) {
  const uploads = [];
  const device = {
    createBuffer: ({ label, size, usage }) => ({ label, size, usage }),
    queue: {
      writeBuffer: (_buf, _off, arrayBuf, byteOffset, byteLength) => {
        uploads.push(
          new Float32Array(arrayBuf.slice(byteOffset, byteOffset + byteLength)),
        );
      },
    },
  };

  const deg = Math.PI / 180;
  const tileRect = new wgpu.Rectangle(
    10.0 * deg,
    45.0 * deg,
    12.0 * deg,
    47.0 * deg,
  );
  const center3D = new wgpu.Cartesian3(4190000.25, 740000.5, 4480000.75);
  const scaleBias = makeIdentityMat4(2.0);
  scaleBias[12] = 12.5;
  const mesh = {
    center: center3D,
    encoding: { center: center3D, matrix: scaleBias, quantization: 1 },
  };
  const surfaceTile = {
    renderedMesh: mesh,
    mesh,
    waterMaskTexture: { id: "wm-tex" },
    waterMaskTranslationAndScale: { x: 0.125, y: 0.25, z: 0.5, w: 0.5 },
  };
  const tile = { level: 9, x: 540, y: 126, rectangle: tileRect };

  const view = makeIdentityMat4(1.0);
  const proj = makeIdentityMat4(1.0);
  const uniformState = {
    view,
    projection: proj,
    infiniteProjection: proj,
    modelViewProjectionRelativeToEye: makeIdentityMat4(1.0),
    previousViewProjection: makeIdentityMat4(1.5),
    encodedCameraPositionMCHigh: new wgpu.Cartesian3(4200000, 750000, 4490000),
    encodedCameraPositionMCLow: new wgpu.Cartesian3(0.125, -0.25, 0.5),
    cameraPosition: new wgpu.Cartesian3(4200000.125, 749999.75, 4490000.5),
    lightDirectionEC: new wgpu.Cartesian3(0.0, 0.6, 0.8),
    sunDirectionWC: new wgpu.Cartesian3(0.0, 0.70710678, 0.70710678),
    sunDirectionEC: new wgpu.Cartesian3(0.0, 0.6, 0.8),
    moonDirectionEC: new wgpu.Cartesian3(0.0, -0.6, 0.8),
    lightColor: { x: 1.0, y: 0.95, z: 0.9 },
    currentFrustum: { x: 1.0, y: 1.0e7 },
    oneOverLog2FarDepthFromNearPlusOne: 0.042,
    eyeHeight: 1500.0,
    gamma: 2.2,
    fogVisualDensityScalar: 0.22,
  };

  const tileProvider = {
    ellipsoid: wgpu.Ellipsoid.WGS84,
    enableLighting: true,
    showGroundAtmosphere: true,
    dynamicAtmosphereLighting: true,
    dynamicAtmosphereLightingFromSun: true,
    atmosphereLightIntensity: 14.0,
    atmosphereMieAnisotropy: 0.85,
    lambertDiffuseMultiplier: 0.88,
    vertexShadowDarkness: 0.25,
    hasWaterMask: true,
    terrainProvider: { hasVertexNormals: true },
    _webgpuGlobePickColor: { red: 0.25, green: 0.5, blue: 0.75, alpha: 1.0 },
    undergroundColor: { red: 0.2, green: 0.3, blue: 0.4, alpha: 1.0 },
    cartographicLimitRectangle: new wgpu.Rectangle(
      10.5 * deg,
      45.5 * deg,
      11.5 * deg,
      46.5 * deg,
    ),
    nightFadeOutDistance: 9.0e6,
    nightFadeInDistance: 4.5e7,
    hueShift: 0.1,
    saturationShift: -0.2,
    brightnessShift: 0.05,
    nightDarkness: 0.35,
    baseColor: { red: 0.1, green: 0.2, blue: 0.3, alpha: 1.0 },
    showWaterEffect: true,
  };

  const nearFar = (near, nearValue, far, farValue) => ({
    near,
    nearValue,
    far,
    farValue,
  });
  const cameraHost = {
    _cameraUniformData: new Float32Array(wgpu.CAMERA_UNIFORM_FLOATS),
    _cameraMvpScratch: new Float64Array(16),
    _diagShouldLog: () => false,
  };
  const frameState3D = {
    mode: wgpu.SceneMode.SCENE3D,
    morphTime: 1.0,
    frameNumber: 10,
    cameraUnderground: true,
    useHDR: true,
    fog: { enabled: true, density: 0.0002, minimumBrightness: 0.05 },
    camera: {
      positionWC: new wgpu.Cartesian3(4200000.0, 750000.0, 4490000.0),
      positionCartographic: new wgpu.Cartographic(11 * deg, 46 * deg, 1500.0),
    },
    globeTranslucencyState: {
      translucent: true,
      frontFaceAlphaByDistance: nearFar(50, 0.4, 2000, 0.8),
      backFaceAlphaByDistance: nearFar(50, 0.1, 2000, 0.3),
      rectangle: new wgpu.Rectangle(
        10.2 * deg,
        45.2 * deg,
        11.8 * deg,
        46.8 * deg,
      ),
    },
    verticalExaggeration: 1.5,
    verticalExaggerationRelativeHeight: 100.0,
    splitPosition: 0.4,
    context: { drawingBufferWidth: 1000, uniformState },
  };
  tileProvider.undergroundColorAlphaByDistance = nearFar(100, 0.2, 5000, 0.9);

  const slice3D = wgpu.CameraUB.createCameraUniformBuffer(
    cameraHost,
    device,
    uniformState,
    surfaceTile,
    tileProvider,
    mesh,
    frameState3D,
    tile,
  );
  assert.equal(slice3D.size, wgpu.CAMERA_UNIFORM_BYTES);
  const cam3D = uploads[uploads.length - 1];
  assert.equal(cam3D.length, 272);
  assert.equal(cam3D[68], 2.0, "quantized scaleAndBias[0] packed");
  assert.equal(cam3D[80], 12.5, "quantized scaleAndBias[12] packed");
  assert.equal(cam3D[96], 3.0, "sceneMode === SCENE3D");
  assert.equal(cam3D[119], 14.0, "atmosphereLightIntensity packed");
  assert.equal(cam3D[131], 2.0, "atmosphere dynamic sun lighting mode === 2");
  assert.equal(cam3D[145], 0.5, "globe pickColor.green packed");
  assert.equal(cam3D[176], 1.0, "undergroundControl.x active in SCENE3D");
  assert.equal(cam3D[188], 1.0, "translucencyControl.x active");
  assert.equal(cam3D[192], 1.0, "hdrControl.x useHDR active");
  assert.ok(uniformState._logDepthEncodeNearFar instanceof Float32Array);

  const webMercProj = new wgpu.WebMercatorProjection(wgpu.Ellipsoid.WGS84);
  const frameState2D = {
    ...frameState3D,
    mode: wgpu.SceneMode.SCENE2D,
    morphTime: 0.0,
    fog: { enabled: false, density: 0.0, minimumBrightness: 0.05 },
    mapProjection: webMercProj,
  };
  wgpu.CameraUB.createCameraUniformBuffer(
    cameraHost,
    device,
    uniformState,
    surfaceTile,
    tileProvider,
    mesh,
    frameState2D,
    tile,
  );
  const cam2D = uploads[uploads.length - 1];
  assert.equal(cam2D[96], 2.0, "sceneMode === SCENE2D");
  assert.equal(cam2D[98], 1.0, "useWebMercator === 1.0");
  assert.ok(
    Math.abs(cam2D[88]) > 1000.0 && cam2D[88] < 0.0,
    "planar 2D tileRectangle.west is RTC-centered projected meters",
  );
  assert.ok(
    Math.abs(cam2D[45]) > 100000.0,
    "planar 2D modifiedModelViewProjection bakes projected RTC center",
  );
  assert.equal(cam2D[131], 0.0, "ground atmosphere gated off in SCENE2D");
  assert.equal(cam2D[176], 0.0, "underground tint gated off in SCENE2D");

  const tileHost = {
    _tileUniformData: new Float32Array(wgpu.TILE_UNIFORM_FLOATS),
    _tileUniformU32View: new Uint32Array(wgpu.TILE_UNIFORM_FLOATS),
    _diagLastLayerCountLogMs: 0,
    _diagLastFogLogMs: 0,
    _diagFogMissingLogged: false,
  };
  const passLayers = [
    {
      useWebMercatorT: true,
      textureTranslationAndScale: { x: 0.25, y: 0.5, z: 0.5, w: 0.5 },
      textureCoordinateRectangle: { x: 0.1, y: 0.2, z: 0.9, w: 0.8 },
      readyImagery: {
        imageryLayer: {
          alpha: () => 0.75,
          brightness: 1.2,
          contrast: 1.1,
          saturation: 0.9,
          hue: 0.15,
          gamma: 2.0,
          splitDirection: -1.0,
          dayAlpha: 0.8,
          nightAlpha: 0.4,
          colorToAlpha: { red: 0.1, green: 0.2, blue: 0.3 },
          colorToAlphaThreshold: 0.05,
          cutoutRectangle: new wgpu.Rectangle(
            10.5 * deg,
            45.5 * deg,
            11.5 * deg,
            46.5 * deg,
          ),
        },
      },
    },
  ];
  const tileSlice = wgpu.TileUB.createTileUniformBuffer(
    tileHost,
    device,
    surfaceTile,
    tileProvider,
    frameState3D,
    tile,
    passLayers,
    false,
  );
  assert.equal(tileSlice.size, wgpu.TILE_UNIFORM_BYTES);
  const tileData = uploads[uploads.length - 1];
  assert.equal(tileData.length, 500);
  assert.equal(tileData[wgpu.LAYERS_OFFSET + 0], 0.25);
  assert.ok(Math.abs(tileData[wgpu.LAYERS_OFFSET + 11] - 0.05) < 1e-6);
  assert.ok(Math.abs(tileData[wgpu.LAYERS_OFFSET + 12] - 0.25) < 1e-5);
  assert.ok(Math.abs(tileData[wgpu.LAYERS_OFFSET + 16] - 0.75) < 1e-6);
  assert.ok(Math.abs(tileData[wgpu.LAYERS_OFFSET + 21] - 0.5) < 1e-6);
  assert.equal(tileData[wgpu.WATER_MASK_TS_OFFSET + 2], 0.5);
  assert.ok(Math.abs(tileData[wgpu.CART_LIMIT_RECT_OFFSET + 0] - 0.25) < 1e-5);
  assert.equal(tileData[wgpu.VERT_EXAG_OFFSET], 1.5);
  assert.ok(Math.abs(tileData[wgpu.SPLIT_POSITION_OFFSET] - 400.0) < 1e-4);
  assert.ok(Math.abs(tileData[wgpu.HSB_SHIFT_OFFSET + 0] - 0.1) < 1e-6);
  assert.ok(Math.abs(tileData[wgpu.HSB_SHIFT_OFFSET + 3] - 0.35) < 1e-6);
  assert.ok(Math.abs(tileData[wgpu.INITIAL_COLOR_OFFSET + 2] - 0.3) < 1e-6);
  assert.ok(
    Math.abs(tileData[wgpu.LOCALIZED_TRANSLUCENCY_RECT_OFFSET + 0] - 0.1) <
      1e-5,
  );
  assert.equal(tileData[wgpu.HAS_RAW_WATER_MASK_OFFSET], 1.0);
}

test("4. createCameraUniformBuffer and createTileUniformBuffer pack exact 3D, planar 2D/WebMercator, atmosphere, translucency, imagery, water, and vector slots", async () => {
  const wgpu = await loadWebgpuBundle();
  runCameraAndTilePackersScenario(wgpu);
});

// ---------------------------------------------------------------------------
// 5. Adversarial Inertness Mutants (>= 6 mutants across all 6 companions)
// ---------------------------------------------------------------------------

test("5. Six adversarial inertness mutants across all 6 extracted companion modules are 100% killed", async () => {
  const webgpuMutants = [
    swapOnce(
      "WebGPUGlobeSurfaceCameraBlocksUB.ts",
      "  if (isPlanarMode && mapProjection && tileRect) {",
      "  if (false && isPlanarMode && mapProjection && tileRect) {",
      "M1-camera-planar-projection-inert",
    ),
    swapOnce(
      "WebGPUGlobeSurfaceTileBlocksUB.ts",
      "  if (cutoutRect && tile.rectangle) {",
      "  if (false && cutoutRect && tile.rectangle) {",
      "M2-tile-cutout-rect-inert",
    ),
  ];

  for (const mutant of webgpuMutants) {
    const mutatedWgpu = await loadWebgpuBundle([mutant]);
    assert.throws(
      () => runCameraAndTilePackersScenario(mutatedWgpu),
      assert.AssertionError,
      `expected ${mutant.label} to be killed by AssertionError`,
    );
  }

  const sceneMutants = [
    swapOnce(
      "LakeWaterClassificationProvider.ts",
      "        if (out[idx] !== 255) {",
      "        if (false && out[idx] !== 255) {",
      "M3-lake-scanline-fill-inert",
    ),
    swapOnce(
      "RiverWaterClassificationProvider.ts",
      "          if (byteVal > out[idx]) {",
      "          if (false && byteVal > out[idx]) {",
      "M4-river-polyline-sdf-inert",
    ),
    swapOnce(
      "PMTilesWaterAndBathymetryProvider.ts",
      "        if (!payload) {",
      "        if (true || !payload) {",
      "M5-pmtiles-prefetch-then-inert",
    ),
    swapOnce(
      "CloudTiledWaterAndBathymetryProvider.ts",
      "            return this._decodeCellPayload(col, row, bytes);",
      "            return undefined;",
      "M6-cloud-cwt1-prefetch-then-inert",
    ),
  ];

  for (const mutant of sceneMutants) {
    const mutatedScene = await loadSceneProvidersBundle([mutant]);
    await assert.rejects(
      () => runAllFiveWaterProvidersScenario(mutatedScene),
      assert.AssertionError,
      `expected ${mutant.label} to be killed by AssertionError`,
    );
  }
});
