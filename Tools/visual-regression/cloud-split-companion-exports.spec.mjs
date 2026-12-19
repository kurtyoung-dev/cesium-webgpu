// cloud-split-companion-exports.spec.mjs
// @purpose Pins the modules the cloud renderer, cloud collection and volumetric fog splits add: every runtime export each one has (read from the module by esbuild) is listed with the split files that import or re-export it, or with a stated reason, so an export nobody reads, or one added without a row, fails by name.
// @status ACTIVE
//
// The reading is structural: it shows that each moved declaration a companion
// exports is used where the split put it (by its host or a sibling companion)
// and that a host re-exports what its importers outside the split still take
// from it. It does NOT re-test the moved code; the readers of each host and the
// pixel identity check against the unsplit renderers do that.
//
// Run: node --test Tools/visual-regression/cloud-split-companion-exports.spec.mjs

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
  "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts": [
    // Moved out of the shadow dispatch, which re-exports it.
    "Renderer/WebGPU/WebGPUCloudAuxiliaryVolumes.ts",
    "Renderer/WebGPU/WebGPUCloudBindGroupFactory.ts",
    "Renderer/WebGPU/WebGPUCloudCacheTypes.ts",
    "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
    "Renderer/WebGPU/WebGPUCloudDestroyLifecycle.ts",
    "Renderer/WebGPU/WebGPUCloudPreviewContinuity.ts",
    "Renderer/WebGPU/WebGPUCloudRegionalAndWeatherTextures.ts",
    "Renderer/WebGPU/WebGPUCloudScalarZeroMarch.ts",
    "Renderer/WebGPU/WebGPUCloudShadowDispatch.ts",
    "Renderer/WebGPU/WebGPUCloudTemporalAndAttachments.ts",
    // Moved out of the temporal attachments, which re-export and import it.
    "Renderer/WebGPU/WebGPUCloudTemporalResources.ts",
  ],
  "Renderer/WebGPU/WebGPUCloudRenderer.ts": [
    "Renderer/WebGPU/WebGPUCloudResourcesAndVelocity.ts",
  ],
  "Renderer/WebGPU/WebGPUVolumetricFogRenderer.ts": [
    "Renderer/WebGPU/WebGPUVolumetricFogBindGroups.ts",
  ],
  "Scene/CloudCollection.js": ["Scene/CloudCollectionHelpers.js"],
};
const splitFiles = Object.entries(SPLITS).flatMap(([host, companions]) => [
  host,
  ...companions,
]);
const readerFiles = [
  ...splitFiles,
  "Renderer/WebGPU/WebGPUCloudMarchPipelines.ts",
  "Renderer/WebGPU/WebGPUSceneRendererEnvironmentalEffects.ts",
  "Renderer/WebGPU/WebGPUSceneRendererPostFrustumChain.ts",
];
const texts = Object.fromEntries(
  readerFiles.map((file) => [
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
  for (const file of readerFiles) {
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
  WebGPUCloudAuxiliaryVolumes: {
    prepareCloudAuxiliaryVolumes: "re-exported by WebGPUCloudShadowDispatch.ts",
  },
  WebGPUCloudBindGroupFactory: {
    assembleCloudNonColorBindings:
      "imported by WebGPUProceduralCloudRenderer.ts",
    beginCloudFrameAttempt:
      "imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    clearCloudCompositeBindGroupCaches:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    cloudUpscalePipelineDescriptor:
      "imported by WebGPUCloudTemporalAndAttachments.ts",
    createCloudLateExecutor: "imported by WebGPUProceduralCloudRenderer.ts",
    ensureCloudCache:
      "imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts",
    getOrCreateCloudMainBindGroup:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUProceduralCloudRenderer.ts",
    getOrCreateCloudUpscaleBindGroup:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    initializeCloudPipelineState:
      "imported by WebGPUProceduralCloudRenderer.ts",
    resolveCloudSingleDeckAndReverseZ:
      "imported by WebGPUProceduralCloudRenderer.ts",
    warmCloudTemporalPipelinesAsync:
      "re-exported by WebGPUCloudTemporalAndAttachments.ts",
  },
  WebGPUCloudCacheTypes: {
    CLOUD_GENUS_MORPHOLOGY_FLOATS: null,
    CLOUD_HALF_FORMAT:
      "imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_MARCH_EMITTED_FORMAT:
      "imported by WebGPUCloudMarchPipelines.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_MARCH_EMIT_DEFINES_HI:
      "imported by WebGPUCloudMarchPipelines.ts; imported by WebGPUCloudTemporalAndAttachments.ts",
    CLOUD_PLANETARY_SHADOW_SIZE: null,
    CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI:
      "imported by WebGPUCloudTemporalResources.ts",
    CLOUD_SHADOW_CASCADE_COUNT:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_CASCADE_FOOTPRINTS_M:
      "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_CASCADE_STEPS: "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_CASCADE_STRIDE_BYTES:
      "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_CASCADE_STRIDE_FLOATS:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_FOOTPRINT_M: "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_FORMAT: "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_LIGHT_STEPS: "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_SIZE: "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_UNIFORM_BYTES: "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    CLOUD_TEMPORAL_FORMAT:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudTemporalResources.ts",
    CLOUD_TIER_LIGHTING_FLOATS: null,
    CLOUD_UNIFORM_BYTES: "imported by WebGPUCloudBindGroupFactory.ts",
    CLOUD_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    CLOUD_UPSCALE_DEPTH_SIGMA: null,
    TEMPORAL_UNIFORM_BYTES: "imported by WebGPUCloudTemporalResources.ts",
    TEMPORAL_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    UPSCALE_UNIFORM_BYTES: "imported by WebGPUCloudTemporalAndAttachments.ts",
    UPSCALE_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    WEATHER_TEX_H:
      "imported by WebGPUCloudAuxiliaryVolumes.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts",
    WEATHER_TEX_W:
      "imported by WebGPUCloudAuxiliaryVolumes.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts",
    WGS84_EQUATORIAL_RADIUS: "imported by WebGPUCloudShadowDispatch.ts",
    WGS84_POLAR_RADIUS: "imported by WebGPUCloudShadowDispatch.ts",
    cloudAttemptBrand:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudCompositeAndMaskPass.ts",
    cloudCameraPairIsFinite: "imported by WebGPUCloudTemporalAndAttachments.ts",
    cloudFrameAttempts:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudDestroyLifecycle.ts",
    cloudMaskReceiptBrand:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudTemporalAndAttachments.ts",
    cloudResourceGeneration:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUCloudPreviewContinuity.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUCloudScalarZeroMarch.ts",
    createCloudAttachmentUniformInputs:
      "imported by WebGPUCloudBindGroupFactory.ts",
    currentCloudEncoder:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUCloudPreviewContinuity.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts",
    matrix4HasNonZeroEntry: null,
    matrix4IsFinite: "imported by WebGPUCloudTemporalAndAttachments.ts",
    openCloudFrameAttempts:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUCloudTemporalAndAttachments.ts",
    openCloudPreparationLeases:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudDestroyLifecycle.ts",
    preparedCloudFrameBrand: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    publishedCloudFrameOutcomes:
      "imported by WebGPUCloudCompositeAndMaskPass.ts",
    resolveCloudInverseCurrentVpRte:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudTemporalAndAttachments.ts",
    scratchEncodedCamera: null,
    scratchInverseCurrentViewProjectionRelativeToEye:
      "imported by WebGPUCloudTemporalAndAttachments.ts",
    scratchInverseViewRelativeToEye: null,
    timedCloudPass:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUCloudTemporalAndAttachments.ts",
  },
  WebGPUCloudCompositeAndMaskPass: {
    cancelPreparedCloudFrame:
      "imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    completePreparedCloudMask:
      "imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    encodeCloudMaskAndPublishOutcome:
      "imported by WebGPUProceduralCloudRenderer.ts",
    encodeCloudMaskCapturePass: null,
    encodeCloudVisibleCompositePass: null,
    executePreparedCloudFrame:
      "imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    finalizeCloudPrimaryReuse: "imported by WebGPUProceduralCloudRenderer.ts",
    isPreparedCloudFrame: "re-exported by WebGPUProceduralCloudRenderer.ts",
    resolveCloudPrimaryReuseEligibility:
      "imported by WebGPUProceduralCloudRenderer.ts",
    runCloudLateCompositeAndShadow:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudDestroyLifecycle: {
    acquireCloudPreparationSlot: "imported by WebGPUProceduralCloudRenderer.ts",
    beginCloudPreparationLease: null,
    cancelCloudPreparationLease:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUProceduralCloudRenderer.ts",
    clearCloudCompositeBindGroupCaches:
      "imported by WebGPUCloudBindGroupFactory.ts",
    cloudShellOutsideFrustum: "imported by WebGPUProceduralCloudRenderer.ts",
    destroyCloudContextResources:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    destroyCloudGpuResource:
      "imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUProceduralCloudRenderer.ts",
    destroyProceduralCloudResources:
      "imported by WebGPUCloudBindGroupFactory.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    endCloudAttemptTotal: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    enrollCloudPreparationEncoder:
      "imported by WebGPUCloudCompositeAndMaskPass.ts",
    ensureCloudMaskResources: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    finishNegativeCloudFrameAttempt:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUProceduralCloudRenderer.ts",
    initializeCloudAttemptCacheAndSpatial:
      "imported by WebGPUProceduralCloudRenderer.ts",
    invalidateCloudFrameMask: "imported by WebGPUProceduralCloudRenderer.ts",
    negativeCloudFrameOutcome: null,
    releaseCloudAttachmentResources:
      "imported by WebGPUCloudTemporalAndAttachments.ts",
    releaseCloudRegionalCoverage:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    releaseCloudViewResources:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    reportCloudLifecycleError:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    retireCloudMaskEpoch: null,
    retireRegionalWeatherResource: null,
    tryRetireCloudPreparation: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    verifyCloudMutationLease:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUCloudTemporalResources.ts; imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudPreviewContinuity: {
    attachCloudPreviewPresentation:
      "imported by WebGPUSceneRendererEnvironmentalEffects.ts",
    beginCloudPreviewFrame:
      "imported by WebGPUSceneRendererPostFrustumChain.ts",
    finishCloudPreviewFrame:
      "imported by WebGPUSceneRendererPostFrustumChain.ts",
    recordCloudPreviewDraw: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    releaseCloudPreviewView: "imported by WebGPUCloudDestroyLifecycle.ts",
    requiresOrdinaryCloudMarch: "imported by WebGPUProceduralCloudRenderer.ts",
    selectCloudPreviewDraw: "imported by WebGPUProceduralCloudRenderer.ts",
    stageCloudPreview: "imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudRegionalAndWeatherTextures: {
    cloudWeatherMapBound: null,
    createManagedCloudWeatherCurrentCheck:
      "imported by WebGPUProceduralCloudRenderer.ts",
    ensureCloudLutViews: "imported by WebGPUProceduralCloudRenderer.ts",
    ensureWeatherView: null,
    maybePrefetchCloudWeatherDuringNoiseCompile: null,
    prefetchCloudManagedWeatherIfEligible:
      "imported by WebGPUProceduralCloudRenderer.ts",
    prepareCloudSpatialRootBridgeFrame:
      "imported by WebGPUProceduralCloudRenderer.ts",
    publishCloudIblCoverage: "re-exported by WebGPUProceduralCloudRenderer.ts",
    publishCloudRealization: null,
    requestCloudWeatherPreparation: null,
    resolveCloudTimeSeconds: null,
    tryGenerateProceduralWeatherGpu: null,
  },
  WebGPUCloudShadowDispatch: {
    createCloudProducerSourceProviders:
      "imported by WebGPUProceduralCloudRenderer.ts",
    encodeCloudShadowPasses: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    executeProceduralClouds: "re-exported by WebGPUProceduralCloudRenderer.ts",
    ensureCascadeResources: null,
    ensureShadowResources: null,
    prepareCloudAuxiliaryVolumes:
      "imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudTemporalAndAttachments: {
    cloudReconstructionVariantReady:
      "imported by WebGPUCloudCompositeAndMaskPass.ts",
    encodeCloudAttachmentsAndTemporalResolve:
      "imported by WebGPUCloudCompositeAndMaskPass.ts",
    ensureCloudAttachmentResources:
      "imported by WebGPUCloudCompositeAndMaskPass.ts",
    ensureCloudTemporalConsumeBindGroups: null,
    ensureHalfResResources: null,
    ensureTemporalResources: null,
    getCloudReconstructionAttachmentGeneration:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    getCloudReconstructionAttachmentView:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    getCloudTransmittanceView:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    markCloudTemporalInactive: "imported by WebGPUProceduralCloudRenderer.ts",
    setCloudReconstruction: "re-exported by WebGPUProceduralCloudRenderer.ts",
    setCloudReconstructionAttachments:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    setCloudTransmittanceCapture:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    warmCloudTemporalPipelinesAsync: null,
  },
  WebGPUCloudTemporalResources: {
    ensureTemporalResources:
      "re-exported by WebGPUCloudTemporalAndAttachments.ts",
    getCloudTemporalModuleCache:
      "imported by WebGPUCloudTemporalAndAttachments.ts",
  },
  WebGPUCloudResourcesAndVelocity: {
    attachCloudVelocityCommand: "imported by WebGPUCloudRenderer.ts",
    buildCloudInstanceBuffer: "imported by WebGPUCloudRenderer.ts",
    createCloudNoiseTexture: "imported by WebGPUCloudRenderer.ts",
    createCloudQuadVB: "imported by WebGPUCloudRenderer.ts",
    selectActiveCloudInstanceStream: "imported by WebGPUCloudRenderer.ts",
    tryResolveCloudPipeline: "imported by WebGPUCloudRenderer.ts",
  },
  WebGPUCloudScalarZeroMarch: {
    cloudScalarZeroSource: "imported by WebGPUProceduralCloudRenderer.ts",
    fixedCloudQualitySource: "imported by WebGPUCloudMarchPipelines.ts",
    releaseScalarZeroView: "imported by WebGPUCloudDestroyLifecycle.ts",
    reserveCloudMarchUpgrade: "imported by WebGPUCloudMarchPipelines.ts",
    scalarZeroDraw: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    scalarZeroMarchHi: "imported by WebGPUCloudCompositeAndMaskPass.ts",
  },
  WebGPUVolumetricFogBindGroups: {
    COMPOSITE_UNIFORMS_BYTES: "imported by WebGPUVolumetricFogRenderer.ts",
    COMPOSITE_UNIFORMS_FLOATS: "imported by WebGPUVolumetricFogRenderer.ts",
    FOG_TEMPORAL_BLEND_ALPHA: "imported by WebGPUVolumetricFogRenderer.ts",
    FOG_TEMPORAL_UNIFORMS_BYTES: "imported by WebGPUVolumetricFogRenderer.ts",
    FOG_TEMPORAL_UNIFORMS_FLOATS: "imported by WebGPUVolumetricFogRenderer.ts",
    QUALITY_RESOLUTIONS: "imported by WebGPUVolumetricFogRenderer.ts",
    VOLUMETRIC_FOG_PARAMS_BYTES: "imported by WebGPUVolumetricFogRenderer.ts",
    VOLUMETRIC_FOG_PARAMS_FLOATS: "imported by WebGPUVolumetricFogRenderer.ts",
    clearFogCompositeBindGroupCache:
      "imported by WebGPUVolumetricFogRenderer.ts",
    clearFogTemporalResolveBindGroupCache:
      "imported by WebGPUVolumetricFogRenderer.ts",
    getOrCreateFogCompositeBindGroup:
      "imported by WebGPUVolumetricFogRenderer.ts",
    getOrCreateFogTemporalResolveBindGroup:
      "imported by WebGPUVolumetricFogRenderer.ts",
    getVolumetricFogShaderModuleCache:
      "imported by WebGPUVolumetricFogRenderer.ts",
  },
  CloudCollectionHelpers: {
    BRIGHTNESS_INDEX: null,
    COLOR_INDEX: null,
    MAXIMUM_SIZE_INDEX: null,
    NUMBER_OF_PROPERTIES: null,
    POSITION_INDEX: null,
    SCALE_INDEX: null,
    SHOW_INDEX: null,
    SLICE_INDEX: null,
    attributeLocationsBatched: "imported by CloudCollection.js",
    attributeLocationsInstanced: "imported by CloudCollection.js",
    createDrawCommands: "imported by CloudCollection.js",
    createNoiseTexture: "imported by CloudCollection.js",
    createShaderProgram: "imported by CloudCollection.js",
    createVertexArray: "imported by CloudCollection.js",
    default: null,
    destroyClouds: "imported by CloudCollection.js",
    getIndexBufferBatched: "imported by CloudCollection.js",
    getIndexBufferInstanced: "imported by CloudCollection.js",
    removeClouds: "imported by CloudCollection.js",
    updateClouds: "imported by CloudCollection.js",
  },
};
const REASONS = {
  WebGPUCloudCacheTypes: {
    CLOUD_GENUS_MORPHOLOGY_FLOATS:
      "retained constant export in WebGPUCloudCacheTypes.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
    CLOUD_TIER_LIGHTING_FLOATS:
      "retained constant export in WebGPUCloudCacheTypes.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
    matrix4HasNonZeroEntry:
      "retained helper export in WebGPUCloudCacheTypes.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
    CLOUD_UPSCALE_DEPTH_SIGMA:
      "imported by companion WebGPUCloudCheckerboard.ts, which writes the upscale uniforms",
    CLOUD_PLANETARY_SHADOW_SIZE:
      "imported by companion WebGPUCloudShadowScheduled.ts, which sizes the planetary shadow map of the scheduled shadow passes",
    scratchEncodedCamera:
      "imported by companion WebGPUCloudFrameUniformPacker.ts",
    scratchInverseViewRelativeToEye:
      "retained scratch matrix export in WebGPUCloudCacheTypes.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
  },
  WebGPUCloudCompositeAndMaskPass: {
    encodeCloudMaskCapturePass:
      "retained helper export in WebGPUCloudCompositeAndMaskPass.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
    encodeCloudVisibleCompositePass:
      "retained helper export in WebGPUCloudCompositeAndMaskPass.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
  },
  WebGPUCloudDestroyLifecycle: {
    beginCloudPreparationLease:
      "exported preparation lease helper in WebGPUCloudDestroyLifecycle.ts (superseded internally by acquireCloudPreparationSlot)",
    negativeCloudFrameOutcome:
      "exported negative-outcome builder in WebGPUCloudDestroyLifecycle.ts (used internally by finishNegativeCloudFrameAttempt)",
    retireCloudMaskEpoch:
      "retained epoch-retirement export in WebGPUCloudDestroyLifecycle.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
    retireRegionalWeatherResource:
      "retained regional-retirement export in WebGPUCloudDestroyLifecycle.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
  },
  WebGPUCloudRegionalAndWeatherTextures: {
    cloudWeatherMapBound:
      "imported by companion WebGPUCloudFrameUniformPacker.ts",
    ensureWeatherView: "imported by companion WebGPUCloudFrameUniformPacker.ts",
    maybePrefetchCloudWeatherDuringNoiseCompile:
      "tested by packages/engine/Specs/Renderer/WebGPU/WebGPUCloudRegionalWeatherSpec.mjs",
    publishCloudRealization:
      "imported by companion WebGPUCloudFrameUniformPacker.ts",
    requestCloudWeatherPreparation:
      "retained weather-prep helper export in WebGPUCloudRegionalAndWeatherTextures.ts (unreferenced outside module in Wave 15+16; cleanup candidate)",
    resolveCloudTimeSeconds:
      "imported by companion WebGPUCloudFrameUniformPacker.ts",
    tryGenerateProceduralWeatherGpu:
      "GPU procedural weather map baker used internally by ensureWeatherView in WebGPUCloudRegionalAndWeatherTextures.ts",
  },
  WebGPUCloudShadowDispatch: {
    ensureCascadeResources:
      "exported cascade resource helper used by internal shadow path",
    ensureShadowResources:
      "tested by packages/engine/Specs/Renderer/WebGPU/WebGPUCloudRegionalCouplingSpec.mjs",
  },
  WebGPUCloudTemporalAndAttachments: {
    ensureCloudTemporalConsumeBindGroups:
      "exercised directly by Tools/visual-regression/cloud-march-emission.spec.mjs",
    ensureHalfResResources:
      "imported by companion WebGPUCloudFrameUniformPacker.ts and Tools/visual-regression/cloud-reconstruction-attachments.spec.mjs",
    ensureTemporalResources:
      "imported by companion WebGPUCloudFrameUniformPacker.ts",
    warmCloudTemporalPipelinesAsync:
      "unreferenced pipeline prewarm re-export on WebGPUCloudTemporalAndAttachments.ts (cleanup candidate)",
  },
  CloudCollectionHelpers: {
    BRIGHTNESS_INDEX:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    COLOR_INDEX:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    MAXIMUM_SIZE_INDEX:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    NUMBER_OF_PROPERTIES:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    POSITION_INDEX:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    SCALE_INDEX:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    SHOW_INDEX:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    SLICE_INDEX:
      "retained layout constant export in CloudCollectionHelpers.js (CloudCollection.js reads CumulusCloud directly)",
    default:
      "a new .js module under Source carries a default export for the generated engine index (scripts/build.js); nothing in the split imports it",
  },
};

test("every module the splits add has a row in the table, and nothing else does", () => {
  const added = Object.values(SPLITS).flat().map(stemOf).sort();
  assert.deepEqual(Object.keys(USERS).sort(), added);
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
