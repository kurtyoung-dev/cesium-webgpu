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
    "Renderer/WebGPU/WebGPUCloudBindGroupFactory.ts",
    "Renderer/WebGPU/WebGPUCloudCacheTypes.ts",
    "Renderer/WebGPU/WebGPUCloudCompositeAndMaskPass.ts",
    "Renderer/WebGPU/WebGPUCloudDestroyLifecycle.ts",
    "Renderer/WebGPU/WebGPUCloudRegionalAndWeatherTextures.ts",
    "Renderer/WebGPU/WebGPUCloudShadowDispatch.ts",
    "Renderer/WebGPU/WebGPUCloudTemporalAndAttachments.ts",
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
  WebGPUCloudBindGroupFactory: {
    beginCloudFrameAttempt:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    ensureCloudCache:
      "imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    getOrCreateCloudMainBindGroup:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    getOrCreateCloudUpscaleBindGroup:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudCacheTypes: {
    CLOUD_HALF_FORMAT:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_MARCH_EMITTED_FORMAT: "imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_MARCH_EMIT_DEFINES_HI:
      "imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_RECONSTRUCTION_CONSUME_DEFINES_HI:
      "imported by WebGPUCloudTemporalAndAttachments.ts",
    CLOUD_SHADOW_CASCADE_COUNT:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_CASCADE_FOOTPRINTS_M:
      "imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_CASCADE_STEPS: "imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_CASCADE_STRIDE_BYTES:
      "imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_CASCADE_STRIDE_FLOATS:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_FOOTPRINT_M: "imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_FORMAT: "imported by WebGPUCloudShadowDispatch.ts",
    CLOUD_SHADOW_LIGHT_STEPS: "imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_SIZE:
      "imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_UNIFORM_BYTES:
      "imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_SHADOW_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    CLOUD_TEMPORAL_FORMAT: "imported by WebGPUCloudTemporalAndAttachments.ts",
    CLOUD_UNIFORM_BYTES: "imported by WebGPUProceduralCloudRenderer.ts",
    CLOUD_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    CLOUD_UPSCALE_DEPTH_SIGMA: "imported by WebGPUProceduralCloudRenderer.ts",
    TEMPORAL_UNIFORM_BYTES: "imported by WebGPUCloudTemporalAndAttachments.ts",
    TEMPORAL_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    UPSCALE_UNIFORM_BYTES: "imported by WebGPUCloudTemporalAndAttachments.ts",
    UPSCALE_UNIFORM_FLOATS: "imported by WebGPUCloudBindGroupFactory.ts",
    WEATHER_TEX_H:
      "imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUProceduralCloudRenderer.ts",
    WEATHER_TEX_W:
      "imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUProceduralCloudRenderer.ts",
    WGS84_EQUATORIAL_RADIUS: "imported by WebGPUProceduralCloudRenderer.ts",
    WGS84_POLAR_RADIUS: "imported by WebGPUProceduralCloudRenderer.ts",
    cloudAttemptBrand:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudCompositeAndMaskPass.ts",
    cloudCameraPairIsFinite: "imported by WebGPUProceduralCloudRenderer.ts",
    cloudFrameAttempts:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUProceduralCloudRenderer.ts",
    cloudMaskReceiptBrand:
      "imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts",
    cloudResourceGeneration:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUProceduralCloudRenderer.ts",
    createCloudAttachmentUniformInputs:
      "imported by WebGPUCloudBindGroupFactory.ts",
    currentCloudEncoder:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUProceduralCloudRenderer.ts",
    matrix4IsFinite: "imported by WebGPUProceduralCloudRenderer.ts",
    openCloudFrameAttempts:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUCloudTemporalAndAttachments.ts",
    openCloudPreparationLeases:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudDestroyLifecycle.ts; imported by WebGPUProceduralCloudRenderer.ts",
    preparedCloudFrameBrand:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUProceduralCloudRenderer.ts",
    publishedCloudFrameOutcomes:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUProceduralCloudRenderer.ts",
    resolveCloudInverseCurrentVpRte:
      "imported by WebGPUProceduralCloudRenderer.ts",
    scratchEncodedCamera: "imported by WebGPUProceduralCloudRenderer.ts",
    scratchInverseCurrentViewProjectionRelativeToEye:
      "imported by WebGPUProceduralCloudRenderer.ts",
    timedCloudPass: "imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudCompositeAndMaskPass: {
    cancelPreparedCloudFrame:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    completePreparedCloudMask:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    ensureCloudMaskResources: "imported by WebGPUProceduralCloudRenderer.ts",
    executePreparedCloudFrame:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    isPreparedCloudFrame: "re-exported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudDestroyLifecycle: {
    beginCloudPreparationLease: "imported by WebGPUProceduralCloudRenderer.ts",
    cancelCloudPreparationLease:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUProceduralCloudRenderer.ts",
    clearCloudCompositeBindGroupCaches:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    destroyCloudContextResources:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    destroyCloudGpuResource:
      "imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUProceduralCloudRenderer.ts",
    destroyProceduralCloudResources:
      "imported by WebGPUCloudBindGroupFactory.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    endCloudAttemptTotal: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    enrollCloudPreparationEncoder:
      "imported by WebGPUCloudCompositeAndMaskPass.ts",
    finishNegativeCloudFrameAttempt:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    invalidateCloudFrameMask:
      "imported by WebGPUProceduralCloudRenderer.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    negativeCloudFrameOutcome: "imported by WebGPUProceduralCloudRenderer.ts",
    releaseCloudAttachmentResources:
      "imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts",
    releaseCloudViewResources:
      "re-exported by WebGPUProceduralCloudRenderer.ts",
    reportCloudLifecycleError:
      "imported by WebGPUCloudCompositeAndMaskPass.ts; re-exported by WebGPUProceduralCloudRenderer.ts",
    tryRetireCloudPreparation: "imported by WebGPUCloudCompositeAndMaskPass.ts",
    verifyCloudMutationLease:
      "imported by WebGPUCloudBindGroupFactory.ts; imported by WebGPUCloudCompositeAndMaskPass.ts; imported by WebGPUCloudRegionalAndWeatherTextures.ts; imported by WebGPUCloudShadowDispatch.ts; imported by WebGPUCloudTemporalAndAttachments.ts; imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudRegionalAndWeatherTextures: {
    cloudWeatherMapBound: "imported by WebGPUProceduralCloudRenderer.ts",
    ensureCloudLutViews: "imported by WebGPUProceduralCloudRenderer.ts",
    ensureWeatherView: "imported by WebGPUProceduralCloudRenderer.ts",
    publishCloudIblCoverage: "re-exported by WebGPUProceduralCloudRenderer.ts",
    publishCloudRealization: "imported by WebGPUProceduralCloudRenderer.ts",
    resolveCloudTimeSeconds: "imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudResourcesAndVelocity: {
    attachCloudVelocityCommand: "imported by WebGPUCloudRenderer.ts",
    buildInstanceBuffer: "imported by WebGPUCloudRenderer.ts",
    createNoiseTexture: "imported by WebGPUCloudRenderer.ts",
    createQuadVB: "imported by WebGPUCloudRenderer.ts",
    scratchEncoded: "imported by WebGPUCloudRenderer.ts",
    tryResolveCloudPipeline: "imported by WebGPUCloudRenderer.ts",
  },
  WebGPUCloudShadowDispatch: {
    ensureCascadeResources: "imported by WebGPUProceduralCloudRenderer.ts",
    ensureShadowResources: "imported by WebGPUProceduralCloudRenderer.ts",
  },
  WebGPUCloudTemporalAndAttachments: {
    cloudReconstructionVariantReady:
      "imported by WebGPUProceduralCloudRenderer.ts",
    ensureCloudAttachmentResources:
      "imported by WebGPUProceduralCloudRenderer.ts",
    ensureCloudTemporalConsumeBindGroups:
      "imported by WebGPUProceduralCloudRenderer.ts",
    ensureHalfResResources: "imported by WebGPUProceduralCloudRenderer.ts",
    ensureTemporalResources: "imported by WebGPUProceduralCloudRenderer.ts",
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
  },
  WebGPUVolumetricFogBindGroups: {
    COMPOSITE_UNIFORMS_BYTES: "re-exported by WebGPUVolumetricFogRenderer.ts",
    COMPOSITE_UNIFORMS_FLOATS: "re-exported by WebGPUVolumetricFogRenderer.ts",
    FOG_TEMPORAL_BLEND_ALPHA:
      "imported by WebGPUVolumetricFogRenderer.ts; re-exported by WebGPUVolumetricFogRenderer.ts",
    FOG_TEMPORAL_UNIFORMS_BYTES:
      "re-exported by WebGPUVolumetricFogRenderer.ts",
    FOG_TEMPORAL_UNIFORMS_FLOATS:
      "re-exported by WebGPUVolumetricFogRenderer.ts",
    QUALITY_RESOLUTIONS: "re-exported by WebGPUVolumetricFogRenderer.ts",
    VOLUMETRIC_FOG_PARAMS_BYTES:
      "re-exported by WebGPUVolumetricFogRenderer.ts",
    VOLUMETRIC_FOG_PARAMS_FLOATS:
      "re-exported by WebGPUVolumetricFogRenderer.ts",
    clearFogCompositeBindGroupCache:
      "imported by WebGPUVolumetricFogRenderer.ts; re-exported by WebGPUVolumetricFogRenderer.ts",
    clearFogTemporalResolveBindGroupCache:
      "imported by WebGPUVolumetricFogRenderer.ts; re-exported by WebGPUVolumetricFogRenderer.ts",
    getOrCreateFogCompositeBindGroup:
      "imported by WebGPUVolumetricFogRenderer.ts; re-exported by WebGPUVolumetricFogRenderer.ts",
    getOrCreateFogTemporalResolveBindGroup:
      "imported by WebGPUVolumetricFogRenderer.ts; re-exported by WebGPUVolumetricFogRenderer.ts",
    getVolumetricFogShaderModuleCache:
      "re-exported by WebGPUVolumetricFogRenderer.ts",
  },
  CloudCollectionHelpers: {
    BRIGHTNESS_INDEX: "imported by CloudCollection.js",
    COLOR_INDEX: "imported by CloudCollection.js",
    MAXIMUM_SIZE_INDEX: "imported by CloudCollection.js",
    NUMBER_OF_PROPERTIES: "imported by CloudCollection.js",
    POSITION_INDEX: "imported by CloudCollection.js",
    SCALE_INDEX: "imported by CloudCollection.js",
    SHOW_INDEX: "imported by CloudCollection.js",
    SLICE_INDEX: "imported by CloudCollection.js",
    attributeLocationsBatched: "imported by CloudCollection.js",
    attributeLocationsInstanced: "imported by CloudCollection.js",
    createDrawCommands: "imported by CloudCollection.js",
    createNoiseTexture: "imported by CloudCollection.js",
    default: null,
    destroyClouds: "imported by CloudCollection.js",
    getIndexBufferBatched: "imported by CloudCollection.js",
    getIndexBufferInstanced: "imported by CloudCollection.js",
    getNoiseTextureDimensions: "imported by CloudCollection.js",
    getVertexBufferInstanced: "imported by CloudCollection.js",
    removeClouds: "imported by CloudCollection.js",
  },
};
const REASONS = {
  CloudCollectionHelpers: {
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
