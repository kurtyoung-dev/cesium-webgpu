// effects-water-split-companion-exports.spec.mjs
// @purpose Pins the modules the shadow map renderer, primitive shaders, stub texture, TAA effect, water classification, coastline, CesiumDebug and ocean surface primitive splits add: every runtime export each one has (read from the module by esbuild) is listed with the split files that import or re-export it, or with a stated reason, so an export nobody reads, or one added without a row, fails by name.
// @status ACTIVE
//
// The reading is structural: it shows that each moved declaration a companion
// exports is used where the split put it (by its host or a sibling companion).
// It does NOT re-test the moved code; the readers of each host and the pixel
// identity check against the unsplit files do that.
//
// Run: node --test Tools/visual-regression/effects-water-split-companion-exports.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { registerExportCompleteness } from "./lib/export-completeness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, "../../packages/engine/Source");

// Each split host and the companions it was split into.
const SPLITS = {
  "Renderer/WebGPU/WebGPUShadowMapRenderer.js": [
    "Renderer/WebGPU/WebGPUShadowCastVariants.js",
    "Renderer/WebGPU/WebGPUShadowCastPipelines.js",
  ],
  "Renderer/WebGPU/WebGPUPrimitiveShaders.js": [
    "Renderer/WebGPU/WebGPUPrimitiveVertexLayouts.js",
  ],
  "Renderer/WebGPU/Stubs/WebGLStubTexture.ts": [
    "Renderer/WebGPU/Stubs/WebGLStubTextureUploadHelpers.ts",
  ],
  "Renderer/WebGPU/WebGPUTAAEffect.ts": ["Renderer/WebGPU/WebGPUTAAMath.ts"],
  "Scene/WaterClassificationProvider.ts": [
    "Scene/LakeWaterClassificationProvider.ts",
    "Scene/CloudTiledWaterAndBathymetryProvider.ts",
    "Scene/RiverWaterClassificationProvider.ts",
    "Scene/PMTilesWaterAndBathymetryProvider.ts",
  ],
  "Scene/GlobalCoastlineWaterClassificationProvider.ts": [
    "Scene/GlobalCoastlinePolygonRaster.ts",
    "Scene/GlobalCoastlineEdtShelter.ts",
  ],
  "Scene/CesiumDebug.js": ["Scene/CesiumDebugSubsystems.js"],
  "Scene/OceanSurfacePrimitive.js": ["Scene/OceanSurfacePrimitiveHelpers.js"],
};
const splitFiles = Object.entries(SPLITS).flatMap(([host, companions]) => [
  host,
  ...companions,
]);
const texts = Object.fromEntries(
  splitFiles.map((file) => [
    file,
    fs.readFileSync(path.join(source, file), "utf8").replace(/\r\n/g, "\n"),
  ]),
);
const stemOf = (file) => path.basename(file).replace(/\.(ts|js)$/, "");

/** The runtime export names of one module, as esbuild reads them. */
async function exportNames(file) {
  const result = await build({
    entryPoints: [path.join(source, file)],
    bundle: false,
    write: false,
    metafile: true,
    format: "esm",
    outdir: "out",
  });
  return Object.values(result.metafile.outputs)[0].exports.sort();
}

/** The split files that import or re-export `name` from the module `stem`. */
function usersOf(stem, name) {
  const users = new Set();
  const pattern = new RegExp(
    `^(import|export)\\s+(?:type\\s+)?\\{([^}]*)\\}\\s*from\\s*"\\./${stem}\\.js"`,
    "gm",
  );
  for (const file of splitFiles) {
    for (const match of texts[file].matchAll(pattern)) {
      const listed = match[2]
        .split(",")
        .map(
          (entry) =>
            entry
              .trim()
              .replace(/^type\s+/, "")
              .split(/\s+as\s+/)[0],
        )
        .filter(Boolean);
      if (listed.includes(name)) {
        users.add(
          `${match[1] === "export" ? "re-exported by" : "imported by"} ${path.basename(file)}`,
        );
      }
    }
  }
  return [...users].sort().join("; ") || "NONE";
}

// Per module, per export: the split files that use it; `null` marks an export
// with a stated reason instead (REASONS).
const USERS = {
  WebGPUShadowCastVariants: {
    SHADOW_CAST_VARIANTS:
      "imported by WebGPUShadowCastPipelines.js; imported by WebGPUShadowMapRenderer.js",
    _inferShadowLayoutKey: "imported by WebGPUShadowMapRenderer.js",
    _resetShadowCastVariantRegistryForSpec:
      "imported by WebGPUShadowMapRenderer.js",
    _resetShadowLayoutWarningsForSpec: "imported by WebGPUShadowMapRenderer.js",
    default: null,
    getRegisteredShadowCastVariantKeys:
      "imported by WebGPUShadowMapRenderer.js",
    getShadowCastVariant: "imported by WebGPUShadowMapRenderer.js",
    registerShadowCastVariant: "imported by WebGPUShadowMapRenderer.js",
  },
  WebGPUShadowCastPipelines: {
    DEFAULT_SHADOW_CAST_CULL_MODE: null,
    DEFAULT_SHADOW_CAST_TOPOLOGY: null,
    SHADOW_CAST_BIND_GROUP_PREFIX: null,
    SHADOW_MAP_SIZE: "imported by WebGPUShadowMapRenderer.js",
    SHADOW_UNIFORM_SIZE: "imported by WebGPUShadowMapRenderer.js",
    _getOrCreateCastPipeline: "imported by WebGPUShadowMapRenderer.js",
    computeShadowCastRteMatrix: "imported by WebGPUShadowMapRenderer.js",
    computeWebGPUPointShadowCastRteMatrix:
      "imported by WebGPUShadowMapRenderer.js",
    default: null,
    ensureTerrainShadowCastUniforms: "imported by WebGPUShadowMapRenderer.js",
    getPointLightCubeLayer: "imported by WebGPUShadowMapRenderer.js",
    getPointLightFacePassDescriptor: "imported by WebGPUShadowMapRenderer.js",
    getShadowCastCullMode: "imported by WebGPUShadowMapRenderer.js",
    getShadowCastPipelineCacheKey: "imported by WebGPUShadowMapRenderer.js",
    getShadowCastStripIndexFormat: "imported by WebGPUShadowMapRenderer.js",
    getShadowCastTopology: "imported by WebGPUShadowMapRenderer.js",
    getShadowMapResources: "imported by WebGPUShadowMapRenderer.js",
    getShadowPassDescriptor: "imported by WebGPUShadowMapRenderer.js",
    packShadowCastBias: "imported by WebGPUShadowMapRenderer.js",
    packShadowCastMatrix: "imported by WebGPUShadowMapRenderer.js",
    packShadowCastUniforms: "imported by WebGPUShadowMapRenderer.js",
    resolveShadowCastCameraPosition: "imported by WebGPUShadowMapRenderer.js",
    warmShadowCastPipelineAsync: "imported by WebGPUShadowMapRenderer.js",
  },
  WebGPUPrimitiveVertexLayouts: {
    buildMaterialVertexLayout: "imported by WebGPUPrimitiveShaders.js",
    default: null,
    getMaterialUniformSize: "imported by WebGPUPrimitiveShaders.js",
    getPickUniformSize: "imported by WebGPUPrimitiveShaders.js",
    getPolylineAppearanceVertexLayout: "imported by WebGPUPrimitiveShaders.js",
    getPolylineMaterialVertexLayout: "imported by WebGPUPrimitiveShaders.js",
    getUniformSizeForShader: "imported by WebGPUPrimitiveShaders.js",
    getVertexLayoutForShader: "imported by WebGPUPrimitiveShaders.js",
    isCompressedVertexDecodeEnabled: "imported by WebGPUPrimitiveShaders.js",
    isPBRShader: "imported by WebGPUPrimitiveShaders.js",
    isPBRTexturedShader: "imported by WebGPUPrimitiveShaders.js",
    isPhongShader: "imported by WebGPUPrimitiveShaders.js",
    isTexturedShader: "imported by WebGPUPrimitiveShaders.js",
    setCompressedVertexDecodeEnabled: "imported by WebGPUPrimitiveShaders.js",
    shaderSupportsCompressedVertices: "imported by WebGPUPrimitiveShaders.js",
  },
  WebGLStubTextureUploadHelpers: {
    buildSampler: "imported by WebGLStubTexture.ts",
    compressedBlockBytes: null,
    compressedCopyLayout: null,
    compressedTextureFeature: null,
    createPendingSamplerDesc: "imported by WebGLStubTexture.ts",
    cubeFaceLayerForTarget: "imported by WebGLStubTexture.ts",
    executeCompressedTexImage2D: "imported by WebGLStubTexture.ts",
    executeCompressedTexSubImage2D: "imported by WebGLStubTexture.ts",
    executeGenerateMipmap: "imported by WebGLStubTexture.ts",
    executeTexSubImage2D: "imported by WebGLStubTexture.ts",
    flipYBuffer: "imported by WebGLStubTexture.ts",
    getCompressedTextureFormat: null,
    isCompressedTextureFormat: "imported by WebGLStubTexture.ts",
    isExternalImageSource: "imported by WebGLStubTexture.ts",
    mipLevelsFor: "imported by WebGLStubTexture.ts",
    uploadTexImage2DImmediate: "imported by WebGLStubTexture.ts",
  },
  WebGPUTAAMath: {
    _invertMatrix4: "imported by WebGPUTAAEffect.ts",
    applyProjectionJitterToScratch: "imported by WebGPUTAAEffect.ts",
    default: null,
    halton: "imported by WebGPUTAAEffect.ts",
    ignJitter: "imported by WebGPUTAAEffect.ts",
  },
  LakeWaterClassificationProvider: {
    LakeWaterClassificationProvider:
      "imported by CloudTiledWaterAndBathymetryProvider.ts; imported by PMTilesWaterAndBathymetryProvider.ts; imported by WaterClassificationProvider.ts",
    MAGIC_LWM1: null,
    MAGIC_LWM2: null,
    default: null,
    getPaddedLakeScratchBytes: "imported by WaterClassificationProvider.ts",
    rasterizePolygon: null,
  },
  CloudTiledWaterAndBathymetryProvider: {
    CloudTiledWaterAndBathymetryProvider:
      "imported by WaterClassificationProvider.ts",
    MAGIC_CWT1: "imported by WaterClassificationProvider.ts",
    default: null,
  },
  RiverWaterClassificationProvider: {
    DEFAULT_EXPANDED_SIZE:
      "imported by CloudTiledWaterAndBathymetryProvider.ts; imported by LakeWaterClassificationProvider.ts; imported by PMTilesWaterAndBathymetryProvider.ts; imported by WaterClassificationProvider.ts",
    MAGIC_NE1R: null,
    RiverWaterClassificationProvider:
      "imported by CloudTiledWaterAndBathymetryProvider.ts; imported by WaterClassificationProvider.ts",
    SpatialBoundingGridIndex:
      "imported by LakeWaterClassificationProvider.ts; imported by WaterClassificationProvider.ts",
    default: null,
    rasterizeRiverPolyline: null,
  },
  PMTilesWaterAndBathymetryProvider: {
    PMTilesWaterAndBathymetryProvider:
      "imported by WaterClassificationProvider.ts",
    default: null,
  },
  GlobalCoastlinePolygonRaster: {
    buildRingSubBoxes:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    default: null,
    getCoastRingSubBoxes:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    getPaddedCoastScratch:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    pointInPolygon: "imported by GlobalCoastlineWaterClassificationProvider.ts",
    rasterizeLandPolygon:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
  },
  GlobalCoastlineEdtShelter: {
    COASTAL_SDF_SMOOTHING_RADIUS_TEXELS:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    DEFAULT_COASTAL_SDF_RADIUS_TEXELS:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    applyCoastalSignedDistanceField:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    coastalSdfPadTexels:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    computeCoastalEuclideanDistanceTransform:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    computeDirectionalHeadlandShelter:
      "re-exported by GlobalCoastlineWaterClassificationProvider.ts",
    default: null,
    evaluateProviderHeadlandShelter:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    getCoastalSdfScratchSize:
      "imported by GlobalCoastlineWaterClassificationProvider.ts",
    sampleCoastalShelterAtUv:
      "re-exported by GlobalCoastlineWaterClassificationProvider.ts",
  },
  CesiumDebugSubsystems: {
    createCesiumDebugSubsystemCommands: "imported by CesiumDebug.js",
    default: null,
  },
  OceanSurfacePrimitiveHelpers: {
    applyEnhancedOceanHandover: "imported by OceanSurfacePrimitive.js",
    cloneSimulationEpoch: "imported by OceanSurfacePrimitive.js",
    computeSeaLevelOffset: "imported by OceanSurfacePrimitive.js",
    default: null,
    normalizeIfftKernel: "imported by OceanSurfacePrimitive.js",
    resolveCelestialReflection: "imported by OceanSurfacePrimitive.js",
    resolveEnhancedOceanHandoverState: null,
    resolveOceanSimulationSeconds: "imported by OceanSurfacePrimitive.js",
  },
};
const REASONS = {
  WebGPUShadowCastVariants: {
    default:
      "a new .js module under Source carries a default export for the generated engine index (scripts/build.js); nothing in the split imports it",
  },
  WebGPUShadowCastPipelines: {
    default:
      "a new .js module under Source carries a default export for the generated engine index (scripts/build.js); nothing in the split imports it",
    DEFAULT_SHADOW_CAST_CULL_MODE:
      "read inside this module only (the cast pipeline's default cull mode); main's host did not export it",
    DEFAULT_SHADOW_CAST_TOPOLOGY:
      "read inside this module only (the cast pipeline's default topology); main's host did not export it",
    SHADOW_CAST_BIND_GROUP_PREFIX:
      "read inside this module only (the WGSL prefix of every cast shader); main's host did not export it",
  },
  WebGPUPrimitiveVertexLayouts: {
    default:
      "a new .js module under Source carries a default export for the generated engine index (scripts/build.js); nothing in the split imports it",
  },
  WebGLStubTextureUploadHelpers: {
    compressedBlockBytes:
      "called inside this module only (by compressedCopyLayout); main's host did not export it",
    compressedCopyLayout:
      "called inside this module only by executeCompressedTexImage2D / executeCompressedTexSubImage2D after moving execution helpers out of WebGLStubTexture.ts",
    compressedTextureFeature:
      "called inside this module only by WebGLStubTextureUploadHelpers upload paths",
    getCompressedTextureFormat:
      "called inside this module only by executeCompressedTexImage2D / executeCompressedTexSubImage2D",
  },
  WebGPUTAAMath: {
    default:
      "the module's default export as the split wrote it; nothing in the split imports it",
  },
  LakeWaterClassificationProvider: {
    default:
      "the module's default export as the split wrote it; nothing in the split imports it",
    MAGIC_LWM1:
      "read inside this module only (the lake asset's header check); main's host did not export it",
    MAGIC_LWM2:
      "read inside this module only (the lake asset's header check); main's host did not export it",
    rasterizePolygon:
      "called inside this module only (by the lake provider); main's host did not export it",
  },
  CloudTiledWaterAndBathymetryProvider: {
    default:
      "the module's default export as the split wrote it; nothing in the split imports it",
  },
  RiverWaterClassificationProvider: {
    default:
      "the module's default export as the split wrote it; nothing in the split imports it",
    MAGIC_NE1R:
      "read inside this module only (the river asset's header check); main's host did not export it",
    rasterizeRiverPolyline:
      "called inside this module only (by the river provider); main's host did not export it",
  },
  PMTilesWaterAndBathymetryProvider: {
    default:
      "the module's default export as the split wrote it; nothing in the split imports it",
  },
  GlobalCoastlinePolygonRaster: {
    default:
      "the module's default export as the split wrote it; nothing in the split imports it",
  },
  GlobalCoastlineEdtShelter: {
    default:
      "the module's default export as the split wrote it; nothing in the split imports it",
  },
  CesiumDebugSubsystems: {
    default:
      "a new .js module under Source carries a default export for the generated engine index (scripts/build.js); nothing in the split imports it",
  },
  OceanSurfacePrimitiveHelpers: {
    default:
      "a new .js module under Source carries a default export for the generated engine index (scripts/build.js); nothing in the split imports it",
    resolveEnhancedOceanHandoverState:
      "called inside this module by applyEnhancedOceanHandover and exported for Cycle 3 handover boundary/zero-allocation unit tests in WebGPUCycle1CorrectnessSpec.mjs",
  },
};

test("every module the splits add has a row in the table, and nothing else does", () => {
  const added = Object.values(SPLITS).flat().map(stemOf).sort();
  assert.deepEqual(Object.keys(USERS).sort(), added);
});

// A constant that several files of one split read is declared in exactly one
// of them, and every other file of that split that reads it imports it.
test("each shared constant of a split is declared once and imported elsewhere", () => {
  for (const [host, name, declaredIn] of [
    [
      "Scene/WaterClassificationProvider.ts",
      "DEFAULT_EXPANDED_SIZE",
      "Scene/RiverWaterClassificationProvider.ts",
    ],
    [
      "Scene/GlobalCoastlineWaterClassificationProvider.ts",
      "DEFAULT_COASTAL_SDF_RADIUS_TEXELS",
      "Scene/GlobalCoastlineEdtShelter.ts",
    ],
  ]) {
    const family = [host, ...SPLITS[host]];
    const declaring = family.filter((file) =>
      new RegExp(`^(export )?const ${name} =`, "m").test(texts[file]),
    );
    assert.deepEqual(declaring, [declaredIn], `${name} declared once`);
    for (const file of family.filter((f) => f !== declaredIn)) {
      if (new RegExp(`\\b${name}\\b`).test(texts[file])) {
        assert.match(
          usersOf(stemOf(declaredIn), name),
          new RegExp(`imported by ${path.basename(file).replace(".", "\\.")}`),
          `${file} reads ${name} and must import it`,
        );
      }
    }
  }
});

const readings = {};
for (const file of Object.values(SPLITS).flat()) {
  const stem = stemOf(file);
  const exported = await exportNames(file);
  const names = {};
  for (const [name, users] of Object.entries(USERS[stem] ?? {})) {
    names[name] =
      users === null
        ? { reason: REASONS[stem]?.[name] }
        : { row: () => usersOf(stem, name), split: users };
  }
  readings[stem] = {
    module: Object.fromEntries(exported.map((name) => [name, name])),
    names,
  };
}

registerExportCompleteness({
  test,
  readings,
  variants: [{ key: "split", shown: "in the split tree", fixture: () => null }],
  readingTitle: (moduleName, name) =>
    `reading ${moduleName}.${name}: the split files that use it are the listed ones`,
});
