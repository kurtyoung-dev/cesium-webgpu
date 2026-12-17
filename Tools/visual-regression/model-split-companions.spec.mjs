// model-split-companions.spec.mjs
// @purpose Completeness of the model renderer, model pipeline cache, metadata WGSL stage and model primitive geometry splits: every runtime export of each companion module has a structural reading (its kind and the engine files that import it by name) or a stated reason, the export lists taken from the bundled modules; the kit bundler's SPLIT_COMPANIONS rows, the comment-marker clean list and the tool readers that key a moved sentinel by file all name the files the moved code lives in.
// @status ACTIVE
//
// What this shows: each export the split added is still a module export of
// that kind and is imported by name where the split put its callers, so an
// export nobody listed, a dropped export, or a caller that moved fails by name.
// What it does NOT show: it does not run the moved code. The readers of the
// hosts (the specs that read or bundle them) and the seat's pixel check do.
//
// Run: node --test Tools/visual-regression/model-split-companions.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { bundle, SPLIT_COMPANIONS } from "./lib/engine-stub-bundler.mjs";
import { registerExportCompleteness } from "./lib/export-completeness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const engineSource = path.join(root, "packages/engine/Source");
const webgpu = path.join(engineSource, "Renderer/WebGPU");
const read = (file) => fs.readFileSync(file, "utf8").split("\r\n").join("\n");

// The hosts and the companion modules each split added, by stem.
const SPLITS = {
  WebGPUModelRenderer: [
    "WebGPUModelBuffersAndCustomShaders",
    "WebGPUModelCacheCleanup",
    "WebGPUModelCameraAndCapturePack",
    "WebGPUModelIBLAndInstanceBindGroups",
    "WebGPUModelLightUniformPack",
    "WebGPUModelMaterialAndLightPack",
    "WebGPUModelMaterialTextures",
    "WebGPUModelPrimitiveCacheBuilder",
    "WebGPUModelPrimitiveDerivedAndEdges",
    "WebGPUModelShadowAndCaptureHelpers",
    "WebGPUModelStageTypesAndConstants",
    "WebGPUModelTypes",
  ],
  WebGPUModelPipelineCache: [
    "WebGPUModelVariantStateAndGetters",
    "WebGPUModelDerivedPipelineBuilders",
    "WebGPUModelMaterialBGLAndSamplers",
    "WebGPUModelVertexAndColorBuilders",
    "WebGPUModelShaderComposition",
  ],
  MetadataWGSLPipelineStage: ["MetadataWGSLCodegenHelpers"],
  ModelPrimitiveGeometry: [
    "ModelAttributeConversion",
    "ModelPrimitiveGeometrySignature",
  ],
};
const fileOf = (stem) =>
  stem.startsWith("Metadata") || stem.startsWith("Model")
    ? path.join(engineSource, "Scene/Model", `${stem}.js`)
    : path.join(webgpu, `${stem}.ts`);
const COMPANIONS = Object.values(SPLITS).flat();

// Every engine source file, for the importer readings.
const engineFiles = [];
(function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "ThirdParty" && entry.name !== "Shaders") {
        walk(full);
      }
    } else if (/\.(ts|js)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      engineFiles.push([entry.name, read(full)]);
    }
  }
})(engineSource);

// The engine files that import `name` from `stem` by name, sorted. One import
// statement at a time, from the start of a line, so a clause never spans two.
function importersOf(stem, name) {
  const found = new Set();
  const statement = /^import\b([^;]*?)from\s*"([^"]+)"\s*;/gm;
  const named = new RegExp(
    `(^|[\\s{,])(type\\s+)?${name}(\\s+as\\s+\\w+)?\\s*(,|\\})`,
  );
  for (const [file, text] of engineFiles) {
    for (const match of text.matchAll(statement)) {
      if (match[2].endsWith(`/${stem}.js`) && named.test(match[1])) {
        found.add(file);
      }
    }
  }
  return [...found].sort().join(" ");
}

// The companions bundled with the rest of the engine source real, as Node
// loads them; WebGPU's enum globals are the only stand-ins.
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
const loaded = {};
for (const stem of COMPANIONS) {
  const file = fileOf(stem);
  loaded[stem] = await bundle({
    path: file,
    source: read(file),
    real: [],
    realDir: engineSource,
  });
}

const READINGS = {
  "MetadataWGSLCodegenHelpers.js": {
    componentAccessExpr: { main: "function | MetadataWGSLPipelineStage.js" },
    componentAt: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    constructFromTransport: { main: "function | MetadataWGSLPipelineStage.js" },
    default: {
      reason:
        "the default export the generated engine index names; its members are the named exports read here",
    },
    emitMetadataTypeStructs: {
      main: "function | MetadataWGSLPipelineStage.js",
    },
    firstComponentExpr: { main: "function | MetadataWGSLPipelineStage.js" },
    firstScalar: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    floatLit: { main: "function | MetadataWGSLPipelineStage.js" },
    getAllMetadataFields: { main: "function | MetadataWGSLPipelineStage.js" },
    getPropertyAttributeFields: {
      main: "function | MetadataWGSLPipelineStage.js",
    },
    getPropertyTableFields: { main: "function | MetadataWGSLPipelineStage.js" },
    getPropertyTextureFields: {
      main: "function | MetadataWGSLPipelineStage.js",
    },
    invertValueTransform: { main: "function | MetadataWGSLPipelineStage.js" },
    invertValueTransformComponent: {
      main: "function | MetadataWGSLPipelineStage.js",
    },
    primitiveHasMetadataWGSL: {
      main: "function | MetadataWGSLPipelineStage.js",
    },
    textureSlotForBinding: { main: "function | MetadataWGSLPipelineStage.js" },
    wgslToFloatComponents: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    wgslTypeTag: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    zeroLiteral: { main: "function | MetadataWGSLPipelineStage.js" },
  },
  "ModelAttributeConversion.js": {
    default: {
      reason:
        "the default export the generated engine index names; its members are the named exports read here",
    },
    ensureFloat32: { main: "function | ModelPrimitiveGeometry.js" },
    getComponentTypeName: { main: "function | ModelPrimitiveGeometry.js" },
    normalizeColorData: { main: "function | ModelPrimitiveGeometry.js" },
  },
  "ModelPrimitiveGeometrySignature.js": {
    bumpGeometryRevision: { main: "function | ModelPrimitiveGeometry.js" },
    captureGeometrySignature: { main: "function | ModelPrimitiveGeometry.js" },
    default: {
      reason:
        "the default export the generated engine index names; its members are the named exports read here",
    },
    geometryDeepWalkMatches: { main: "function | ModelPrimitiveGeometry.js" },
    geometryRevisionFastPathMatches: {
      main: "function | ModelPrimitiveGeometry.js",
    },
    getGeometryRevision: { main: "function | ModelPrimitiveGeometry.js" },
    getSourceAttributes: { main: "function | ModelPrimitiveGeometry.js" },
  },
  "WebGPUModelBuffersAndCustomShaders.ts": {
    applyCustomShaderTranslucency: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    applyPrimitiveMetadataToPipelineCache: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    createGPUTextureFromReader: {
      main: "function | WebGPUModelMaterialTextures.ts WebGPUModelPrimitiveCacheBuilder.ts WebGPUModelRenderer.ts",
    },
    createVertexBuffer: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    ensureJointMatricesBuffer: { main: "function | WebGPUModelNodeSetup.ts" },
    ensureModelCustomShaderResources: {
      main: "function | WebGPUModelFrameSetup.ts",
    },
    ensurePrevJointMatricesBuffer: {
      main: "function | WebGPUModelNodeSetup.ts",
    },
    expandColorsToRGBA: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts WebGPUModelPrimitiveDerivedAndEdges.ts",
    },
    getCustomShaderEntries: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    getGeometryAnnotationMask: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts",
    },
    getPrimitiveGeometryView: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts",
    },
    hasMaterialGenerationChanged: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    isTextureOwnedByCompatibilityStub: {
      main: "function | WebGPUModelMaterialTextures.ts WebGPUModelPrimitiveCacheBuilder.ts",
    },
    readerRequestsMipmap: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    resolveCustomShaderAlphaMode: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    shouldPrepareModelCustomShaderResources: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
  },
  "WebGPUModelCacheCleanup.ts": {
    destroyPrimitiveCacheResources: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    destroyWebGPUModelResources: { main: "function | WebGPUModelRenderer.ts" },
    disposeWebGPUModelCache: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelMaterialTextures.ts",
    },
  },
  "WebGPUModelCameraAndCapturePack.ts": {
    acquireModelCameraBinding: {
      main: "function | WebGPUModelNodeSetup.ts WebGPUModelPrimitiveColorAndPick.ts",
    },
    acquireModelLightSlice: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    computeModel2DBoundingVolume: {
      main: "function | WebGPUModelFrameSetup.ts",
    },
    getOrCreateModelCaptureCommands: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
    isIdentityMatrix4: { main: "function | WebGPUModelNodeSetup.ts" },
    overrideProject2DNormalMatrix: {
      main: "function | WebGPUModelPrimitiveColorAndPick.ts",
    },
    packCameraUniforms: {
      main: "function | WebGPUModelNodeSetup.ts WebGPUModelPrimitiveColorAndPick.ts",
    },
    prepareModelViewLightSlice: {
      main: "function | WebGPUModelNodeSetup.ts WebGPUModelPrimitiveColorAndPick.ts",
    },
    preparePackedJointHistoryForFrame: {
      main: "function | WebGPUModelNodeSetup.ts WebGPUModelRenderer.ts",
    },
    resolveModelCameraArenaOwner: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    resolvePreviousMatrixForFrame: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelNodeSetup.ts WebGPUModelRenderer.ts",
    },
    scratchCameraMC: {
      reason:
        "retained as exported scratch object on companion module; tested directly below",
    },
    scratchEncodedCamera: {
      reason:
        "retained as exported scratch object on companion module; tested directly below",
    },
    scratchIdl2DModelMatrix: { main: "object | WebGPUModelNodeSetup.ts" },
    scratchNodeModelMatrix: { main: "object | WebGPUModelNodeSetup.ts" },
    scratchPrevIdl2DModelMatrix: { main: "object | WebGPUModelNodeSetup.ts" },
    scratchProject2DNodeWorld: { main: "object | WebGPUModelNodeSetup.ts" },
    scratchProject2DWorldOrigin: {
      main: "object | WebGPUModelFrameSetup.ts",
    },
  },
  "WebGPUModelIBLAndInstanceBindGroups.ts": {
    brdfLutEntries: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    buildIBLEntriesFromResolved: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    buildMergedMaterialBindGroup: {
      main: "function | WebGPUModelCameraAndCapturePack.ts",
    },
    defaultIBLEntries: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    getOrCreateMergedInstanceBindGroup: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    getOrCreateMergedMaterialBindGroup: {
      main: "function | WebGPUModelPrimitiveDerivedAndEdges.ts WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    getOrCreateModelIBLEntries: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    isModelSceneSHActive: {
      main: "function | WebGPUModelFrameSetup.ts",
    },
    preprocessModelSceneIBLSource: {
      reason: "internal SH preprocessing helper exported for unit coverage",
    },
    resolveModelIBL: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    resolveModelIBLSource: {
      main: "function | WebGPUModelMaterialAndLightPack.ts",
    },
    syncModelSceneIBLSpecialization: {
      main: "function | WebGPUModelFrameSetup.ts",
    },
  },
  "WebGPUModelLightUniformPack.ts": {
    packIBLReferenceFrame: {
      main: "function | WebGPUModelMaterialAndLightPack.ts",
    },
    packModelClipVectorOutlineTail: {
      main: "function | WebGPUModelMaterialAndLightPack.ts",
    },
    packPunctualLights: {
      main: "function | WebGPUModelMaterialAndLightPack.ts",
    },
    packReflectionProxy: {
      main: "function | WebGPUModelMaterialAndLightPack.ts",
    },
  },
  "WebGPUModelMaterialAndLightPack.ts": {
    createPackedMaterialUploadState: {
      main: "function | WebGPUModelPrimitiveDerivedAndEdges.ts WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts WebGPUModelShadowAndCaptureHelpers.ts",
    },
    packActiveWgslTileStyleUniforms: {
      main: "function | WebGPUModelPrimitiveDerivedAndEdges.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    packLightUniforms: {
      main: "function | WebGPUModelCameraAndCapturePack.ts WebGPUModelRenderer.ts",
    },
    packMaterialUniforms: {
      main: "function | WebGPUModelPrimitiveDerivedAndEdges.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    packPunctualLights: {
      reason: "re-exported from WebGPUModelLightUniformPack.ts",
    },
    resolveActiveModelCameraPosition: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    uploadPackedMaterialUniformsIfChanged: {
      main: "function | WebGPUModelPrimitiveDerivedAndEdges.ts WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts WebGPUModelShadowAndCaptureHelpers.ts",
    },
    writeTextureTransform: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
  },
  "WebGPUModelMaterialTextures.ts": {
    createMaterialTextures: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts WebGPUModelRenderer.ts",
    },
    destroyOwnedModelTextureBestEffort: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts",
    },
    disposeStaleWebGPUModelCache: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
    refreshDeferredModelTextures: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    subscribeWebGPUModelCacheInvalidation: {
      main: "function | WebGPUModelFrameSetup.ts",
    },
  },
  "WebGPUModelPrimitiveCacheBuilder.ts": {
    ensurePrimitiveCache: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts WebGPUModelRenderer.ts",
    },
    getModelTextureEntries: {
      main: "function | WebGPUModelPrimitiveResourcePrep.ts",
    },
  },
  "WebGPUModelPrimitiveDerivedAndEdges.ts": {
    emitWebGPUModelPrimitiveDerivedAndEdges: {
      main: "function | WebGPUModelRenderer.ts",
    },
  },
  "WebGPUModelShadowAndCaptureHelpers.ts": {
    getCurrentModelLightShadowMap: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
    getModelCommandShadowFlags: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
    getModelShadowCastLayout: {
      main: "function | WebGPUModelPrimitiveColorAndPick.ts WebGPUModelRenderer.ts",
    },
    getStyledTranslucentModelShadowFlags: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
    isModelShadowCastingActive: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
    isModelShadowPassActive: {
      main: "function | WebGPUModelFrameSetup.ts",
    },
    isModelShadowReceivingActive: {
      main: "function | WebGPUModelFrameSetup.ts WebGPUModelRenderer.ts",
    },
    updateModelShadowCastUniform: {
      main: "function | WebGPUModelPrimitiveColorAndPick.ts WebGPUModelRenderer.ts",
    },
    upsertModelCapturePublishEntry: {
      main: "function | WebGPUModelFrameSetup.ts",
    },
  },
  "WebGPUModelStageTypesAndConstants.ts": {
    CAMERA_UNIFORM_SIZE: {
      reason: "imported through the export * of WebGPUModelTypes, read there",
    },
    FLAG_HAS_INSTANCING: {
      reason: "imported through the export * of WebGPUModelTypes, read there",
    },
    FLAG_HAS_KHR_MASK: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    FLAG_HAS_SKINNING: {
      reason: "imported through the export * of WebGPUModelTypes, read there",
    },
    LIGHT_UNIFORM_SIZE: {
      reason: "imported through the export * of WebGPUModelTypes, read there",
    },
    MATERIAL_UNIFORM_SIZE: {
      reason: "imported through the export * of WebGPUModelTypes, read there",
    },
    computeMaterialDefines: {
      reason: "imported through the export * of WebGPUModelTypes, read there",
    },
  },
  "WebGPUModelTypes.ts": {
    CAMERA_UNIFORM_SIZE: {
      main: "number | WebGPUModelCameraAndCapturePack.ts WebGPUModelNodeSetup.ts WebGPUModelPrimitiveColorAndPick.ts",
    },
    FLAG_HAS_INSTANCING: {
      main: "number | WebGPUModelPrimitiveDerivedAndEdges.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    FLAG_HAS_KHR_MASK: {
      reason: "re-exported from WebGPUModelStageTypesAndConstants, read there",
    },
    FLAG_HAS_SKINNING: { main: "number | WebGPUModelMaterialAndLightPack.ts" },
    LIGHT_UNIFORM_SIZE: { main: "number | WebGPUModelCameraAndCapturePack.ts" },
    MATERIAL_UNIFORM_SIZE: {
      main: "number | WebGPUModelPrimitiveDerivedAndEdges.ts WebGPUModelPrimitiveResourcePrep.ts",
    },
    MERGED_MATERIAL_SLOT_PRIMARY: {
      main: "number | WebGPUModelPrimitiveResourcePrep.ts",
    },
    MERGED_MATERIAL_SLOT_SILHOUETTE: {
      main: "number | WebGPUModelIBLAndInstanceBindGroups.ts WebGPUModelPrimitiveDerivedAndEdges.ts",
    },
    MERGED_MATERIAL_SLOT_TRANSLUCENT: {
      main: "number | WebGPUModelIBLAndInstanceBindGroups.ts WebGPUModelPrimitiveDerivedAndEdges.ts",
    },
    computeMaterialDefines: {
      main: "function | WebGPUModelPrimitiveCacheBuilder.ts",
    },
  },
  "WebGPUModelVariantStateAndGetters.ts": {
    getCaptureVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getClassificationVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getDepthWriteModelPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getOrCreateSharedModelDerivedPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getPickHoverVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getPickMetadataVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getPickPrecisePass1VariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getPickPrecisePass2VariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getPickVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getSilhouetteColorVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getSilhouetteModelVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getVelocityVariantPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    updateModelColorFlag: { main: "function | WebGPUModelPipelineCache.ts" },
    updateModelDiscardGuards: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    updateModelLogDepth: { main: "function | WebGPUModelPipelineCache.ts" },
    updateModelPickLogDepth: { main: "function | WebGPUModelPipelineCache.ts" },
    updateModelSceneFormat: { main: "function | WebGPUModelPipelineCache.ts" },
    updateModelSilhouette: { main: "function | WebGPUModelPipelineCache.ts" },
    updateModelSplit: { main: "function | WebGPUModelPipelineCache.ts" },
    updateModelWaterSceneVolume: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
  },
  "WebGPUModelDerivedPipelineBuilders.ts": {
    clampToPickFormat: {
      main: "function | WebGPUModelPipelineCache.ts WebGPUModelVariantStateAndGetters.ts",
    },
    createCapturePipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createClassificationPipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createPickHoverPipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createPickMetadataPipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createPickPipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createPickPrecisePass1Pipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createPickPrecisePass2Pipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createSnapPipeline: { main: "function | WebGPUModelPipelineCache.ts" },
    createVelocityPipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
  },
  "WebGPUModelMaterialBGLAndSamplers.ts": {
    BGL_FLAG_IMAGERY_DRAPING: { main: "number | WebGPUModelPipelineCache.ts" },
    KHR_BINDING_MANIFEST: {
      reason:
        "used within its own module only; exported as the split laid it out",
    },
    MATERIAL_DEFINE_MASK: { main: "number | WebGPUModelPipelineCache.ts" },
    buildMaterialBGL: { main: "function | WebGPUModelPipelineCache.ts" },
    buildModelPropertyTableEntries: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    buildModelPropertyTextureEntries: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    computeKey: {
      main: "function | WebGPUModelPipelineCache.ts WebGPUModelVariantStateAndGetters.ts",
    },
    resolveModelSamplerForReader: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    topologyVariantKey: {
      main: "function | WebGPUModelPipelineCache.ts WebGPUModelShaderComposition.ts WebGPUModelVariantStateAndGetters.ts",
    },
  },
  "WebGPUModelVertexAndColorBuilders.ts": {
    ALPHA_BLEND: {
      main: "number | WebGPUModelDerivedPipelineBuilders.ts WebGPUModelPipelineCache.ts WebGPUModelVariantStateAndGetters.ts",
    },
    ALPHA_MASK: {
      main: "number | WebGPUModelDerivedPipelineBuilders.ts WebGPUModelPipelineCache.ts",
    },
    ALPHA_OPAQUE: { main: "number | WebGPUModelPipelineCache.ts" },
    buildColorPipelineDescriptor: {
      main: "function | WebGPUModelPipelineCache.ts WebGPUModelShaderComposition.ts",
    },
    createPipeline: { main: "function | WebGPUModelVariantStateAndGetters.ts" },
    createSilhouetteColorPipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createSilhouetteModelPipeline: {
      main: "function | WebGPUModelVariantStateAndGetters.ts",
    },
    createVertexBufferLayout: {
      main: "function | WebGPUModelDerivedPipelineBuilders.ts",
    },
  },
  "WebGPUModelShaderComposition.ts": {
    assignModelPoolDefaultAliases: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    buildModelOITColorConfig: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    composeModelColorShaderSource: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getModelShaderModuleCache: {
      reason:
        "per-device cache helper exported alongside composeModelColorShaderSource",
    },
    getOrCreateModelErrorPipeline: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
    getOrCreateModelShaderModule: {
      main: "function | WebGPUModelPipelineCache.ts",
    },
  },
};

// The object exports, read down to their keys. The scratch objects are read as
// they load: zeroed, not frozen (every call that uses one writes it).
const zeros = (count) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [String(i), { value: 0 }]),
  );
const SCRATCH = "scratch storage every call that uses it writes";
const cartesianZero = () => {
  const prototype = Object.getPrototypeOf(
    loaded.WebGPUModelCameraAndCapturePack.scratchCameraMC,
  );
  return Object.assign(Object.create(prototype), { x: 0, y: 0, z: 0 });
};
const CARTESIAN3 = { x: { value: 0 }, y: { value: 0 }, z: { value: 0 } };
const ENCODED = {
  high: { value: cartesianZero(), notFrozen: SCRATCH },
  low: { value: cartesianZero(), notFrozen: SCRATCH },
};
const KHR_ROWS = [
  [12, "texture"],
  [13, "texture"],
  [14, "texture"],
  [15, "texture"],
  [16, "texture"],
  [17, "texture"],
  [18, "texture"],
  [19, "texture"],
  [20, "texture"],
  [21, "texture"],
  [22, "texture"],
  [23, "sampler"],
  [24, "texture"],
  [25, "texture"],
];
const OBJECT_SHAPES = {
  "WebGPUModelCameraAndCapturePack.ts": {
    scratchCameraMC: CARTESIAN3,
    scratchEncodedCamera: ENCODED,
    scratchIdl2DModelMatrix: zeros(16),
    scratchNodeModelMatrix: zeros(16),
    scratchPrevIdl2DModelMatrix: zeros(16),
    scratchProject2DNodeWorld: zeros(16),
    scratchProject2DWorldOrigin: CARTESIAN3,
  },
};
for (const [moduleName, shapes] of Object.entries(OBJECT_SHAPES)) {
  for (const [name, members] of Object.entries(shapes)) {
    Object.assign(READINGS[moduleName][name], { members, notFrozen: SCRATCH });
  }
}
// The binding manifest: frozen, its rows as main declares them (group 1,
// slots 12 to 25, each gated on MODEL_HAS_KHR_TEXTURES).
Object.assign(
  READINGS["WebGPUModelMaterialBGLAndSamplers.ts"].KHR_BINDING_MANIFEST,
  {
    members: Object.fromEntries(
      KHR_ROWS.map(([binding, type], i) => [
        String(i),
        {
          value: { binding, type, gateDefine: 512 },
          notFrozen: "a manifest row object; the manifest array is frozen",
        },
      ]),
    ),
  },
);
// The metadata stage's default export: the generated engine index's registry
// of the named exports, each read above.
Object.assign(READINGS["MetadataWGSLCodegenHelpers.js"].default, {
  members: Object.fromEntries(
    Object.keys(READINGS["MetadataWGSLCodegenHelpers.js"])
      .filter((name) => name !== "default")
      .map((name) => [
        name,
        { reason: "the named export of the same name, read above" },
      ]),
  ),
});

// The primitive geometry companions' default exports, read the same way.
for (const moduleName of [
  "ModelAttributeConversion.js",
  "ModelPrimitiveGeometrySignature.js",
]) {
  Object.assign(READINGS[moduleName].default, {
    members: Object.fromEntries(
      Object.keys(READINGS[moduleName])
        .filter((name) => name !== "default")
        .map((name) => [
          name,
          { reason: "the named export of the same name, read above" },
        ]),
    ),
  });
}

const stemOfModule = (moduleName) => moduleName.replace(/\.(ts|js)$/, "");
const readings = {};
for (const [moduleName, names] of Object.entries(READINGS)) {
  const stem = stemOfModule(moduleName);
  const module = loaded[stem];
  readings[moduleName] = { module, names: {} };
  for (const [name, entry] of Object.entries(names)) {
    readings[moduleName].names[name] =
      "reason" in entry
        ? entry
        : {
            ...entry,
            row: () => `${typeof module[name]} | ${importersOf(stem, name)}`,
          };
  }
}
assert.deepEqual(
  Object.keys(READINGS).map(stemOfModule).sort(),
  [...COMPANIONS].sort(),
  "every companion module has a reading table",
);

registerExportCompleteness({
  test,
  readings,
  variants: [{ key: "main", shown: "in the tree", fixture: () => ({}) }],
  readingTitle: (moduleName, name) =>
    `${moduleName} ${name}: its kind and the engine files that import it`,
});

test("the kit bundler keeps each host's companions real: SPLIT_COMPANIONS names exactly the split's files", () => {
  for (const [host, companions] of Object.entries(SPLITS)) {
    assert.deepEqual(
      [...(SPLIT_COMPANIONS.get(host) ?? [])].sort(),
      [...companions].sort(),
      host,
    );
    for (const companion of companions) {
      assert.ok(fs.existsSync(fileOf(companion)), `${companion} exists`);
    }
  }
});

test("every companion is imported by its host or by another file of its split", () => {
  for (const [host, companions] of Object.entries(SPLITS)) {
    const family = [host, ...companions].map((stem) => read(fileOf(stem)));
    for (const companion of companions) {
      assert.ok(
        family.some((text) =>
          new RegExp(`from "\\./${companion}\\.js";`).test(text),
        ),
        `${companion} is imported within the ${host} split`,
      );
    }
  }
});

test("the comment-marker clean list certifies every file the moved text lives in", () => {
  const cleanList = new Set(
    read(path.join(root, "Tools/c16/comment-marker-cleanlist.txt"))
      .split("\n")
      .map((line) => line.trim()),
  );
  for (const stem of [...Object.keys(SPLITS), ...COMPANIONS]) {
    const relative = path
      .relative(root, fileOf(stem))
      .split(path.sep)
      .join("/");
    assert.ok(cleanList.has(relative), `${relative} is clean-listed`);
  }
});

// The tool files that key a moved source sentinel by the file holding it.
const BATCH_FILES = new Map(
  [
    ...Object.keys(SPLITS),
    ...COMPANIONS,
    "WebGPUModelFrameSetup",
    "WebGPUModelPrimitiveColorAndPick",
  ].map((stem) => [path.basename(fileOf(stem)), read(fileOf(stem))]),
);
function keyedRows(file, pattern) {
  return [...read(path.join(root, file)).matchAll(pattern)].filter(
    ([, target]) => BATCH_FILES.has(path.basename(target)),
  );
}
const unescape = (literal) => JSON.parse(`"${literal}"`);

test("the eclipse probe's verbatim source slices name the file that holds each marker", () => {
  const rows = keyedRows(
    "Tools/visual-regression/probe-eclipse-scene-dimming.mjs",
    /file:\s*"([^"]+)",\s*marker:\s*"((?:[^"\\]|\\.)*)"/g,
  );
  assert.ok(rows.length >= 2, "the model-renderer slices are found");
  for (const [, target, marker] of rows) {
    assert.ok(
      BATCH_FILES.get(path.basename(target)).includes(unescape(marker)),
      `${target}: ${marker}`,
    );
  }
});

test("the c16 OIT reach table and shader-text readers name the file that holds each site", () => {
  const rows = [
    ...keyedRows(
      "Tools/c16/lib/oit-reach.mjs",
      /\[\s*"([^"]+)",\s*"((?:[^"\\]|\\.)*)",\s*"(?:oit-input|oit-transform|not-oit-input|declaration)"/g,
    ),
    ...keyedRows(
      "Tools/c16/lib/shader-text-readers.mjs",
      /\[\s*"([^"]+)",\s*"((?:[^"\\]|\\.)*)",\s*"(?:exempt|decides)"/g,
    ),
  ];
  assert.ok(rows.length >= 4, "the model-renderer rows are found");
  for (const [, target, site] of rows) {
    assert.ok(
      BATCH_FILES.get(path.basename(target)).includes(unescape(site)),
      `${target}: ${site}`,
    );
  }
});

// The members the model pipeline cache declares as `declare <name>: typeof
// <function>`, read from the host's text (parsed, not typed out), each with the
// Function.prototype.length of the companion function it names: the parameters
// before the first default or rest parameter, a `this` parameter not counted.
function declaredPrototypeMembers(hostFile, className) {
  const parse = (file) =>
    ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
  const declaration = parse(hostFile).statements.find(
    (statement) =>
      ts.isClassDeclaration(statement) && statement.name?.text === className,
  );
  assert.ok(declaration, `${path.basename(hostFile)} declares ${className}`);
  const functions = new Map();
  for (const companion of SPLITS[className]) {
    for (const statement of parse(fileOf(companion)).statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) {
        functions.set(statement.name.text, statement);
      }
    }
  }
  const members = new Map();
  for (const member of declaration.members) {
    const isDeclare = (member.modifiers ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword,
    );
    if (
      !ts.isPropertyDeclaration(member) ||
      !isDeclare ||
      !member.type ||
      !ts.isTypeQueryNode(member.type)
    ) {
      continue;
    }
    const functionName = member.type.exprName.getText();
    const fn = functions.get(functionName);
    assert.ok(
      fn,
      `${member.name.getText()}: ${functionName} is a companion function`,
    );
    const parameters = fn.parameters.filter(
      (parameter) => parameter.name.getText() !== "this",
    );
    const firstUncounted = parameters.findIndex(
      (parameter) => parameter.initializer || parameter.dotDotDotToken,
    );
    members.set(member.name.getText(), {
      functionName,
      length: firstUncounted === -1 ? parameters.length : firstUncounted,
    });
  }
  return members;
}

test("the model pipeline cache's prototype holds class methods only: none enumerable, every function a method's descriptor, every declared member installed with its companion function's parameter count", async () => {
  const host = fileOf("WebGPUModelPipelineCache");
  const { default: WebGPUModelPipelineCache } = await bundle({
    path: host,
    source: read(host),
    real: [],
    realDir: engineSource,
  });
  const prototype = WebGPUModelPipelineCache.prototype;
  const enumerated = [];
  // Unfiltered on purpose: inherited enumerable keys must be absent too.
  // eslint-disable-next-line guard-for-in
  for (const key in prototype) {
    enumerated.push(key);
  }
  assert.deepEqual(
    enumerated,
    [],
    "a for...in over the prototype lists no method",
  );
  for (const name of Object.getOwnPropertyNames(prototype)) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    if (typeof descriptor.value !== "function") {
      continue;
    }
    assert.equal(descriptor.enumerable, false, `${name} is not enumerable`);
    assert.equal(descriptor.writable, true, `${name} is writable`);
    assert.equal(descriptor.configurable, true, `${name} is configurable`);
  }
  const members = declaredPrototypeMembers(host, "WebGPUModelPipelineCache");
  assert.ok(
    members.size >= 16,
    `the class declares its prototype-installed members (${members.size})`,
  );
  for (const [name, { functionName, length }] of members) {
    const value = Object.getOwnPropertyDescriptor(prototype, name)?.value;
    assert.equal(
      typeof value,
      "function",
      `${name} is installed on the prototype`,
    );
    assert.equal(
      value.length,
      length,
      `${name} takes the ${length} parameters of ${functionName}`,
    );
  }
});
