// @ts-check

import { readFile, writeFile } from "node:fs/promises";
import { existsSync, globSync, statSync } from "node:fs";
import { EOL } from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";

import esbuild from "esbuild";
// @ts-expect-error Types unavailable.
import glslStripComments from "glsl-strip-comments";
import { globby } from "globby";
import gulp from "gulp";
import { mkdirp } from "mkdirp";
import { rimraf } from "rimraf";

import { escapeCharacters } from "../Tools/rollup-plugin-strip-pragma/regex.js";
import { bundleVariantPlugin } from "./bundleVariantPlugin.js";
import {
  OUTPUT_MANIFEST_FILENAME,
  engineWorkersRecord,
  outputRecord,
  runStampedBuild,
  specRecord,
  testWorkersRecord,
} from "./specBundleFreshness.js";
import {
  bundleSpecs,
  defaultESBuildOptions,
  filePathToModuleId,
  getCopyrightHeader,
  getVersion,
  getWorkspaces,
  handleBuildWarnings,
  inlineWorkerPath,
  stripPragmaPlugin,
} from "./build-utilities.js";
import { readNeedsShimList } from "./readNeedsShimList.js";

import assert from "node:assert";

/** @import { CesiumBundles, Workspace } from "./build-utilities.js"; */

export { defaultESBuildOptions, getVersion, getWorkspaces };

// Determines the scope of the workspace packages. If the scope is set to cesium, the workspaces should be @cesium/engine.
// This should match the scope of the dependencies of the root level package.json.
const scope = "cesium";

/**
 * Re-exports every published workspace. Names that @cesium/engine also exports as deprecated
 * shims are re-exported explicitly from @cesium/core, since <code>export *</code> drops names
 * that two modules export.
 * @returns {string} The export statements.
 */
export function getCesiumReexports() {
  let contents = "";
  for (const workspace of getWorkspaces(true)) {
    contents += `export * from "@${scope}/${workspace}";\n`;
  }

  if (existsSync("scripts/core-reexport-shim-candidates.txt")) {
    const shimNames = readNeedsShimList(
      "scripts/core-reexport-shim-candidates.txt",
    );
    contents += "export {\n";
    for (const name of shimNames) {
      contents += `  ${name},\n`;
    }
    contents += `} from "@${scope}/core";\n`;
  }

  return contents;
}

/**
 * @param {string} pragma
 * @param {boolean} exclusive
 */
export function constructRegex(pragma, exclusive) {
  const prefix = exclusive ? "exclude" : "include";
  pragma = escapeCharacters(pragma);

  const s =
    `[\\t ]*\\/\\/>>\\s?${prefix}Start\\s?\\(\\s?(["'])${pragma}\\1\\s?,\\s?pragmas\\.${pragma}\\s?\\)\\s?;?` +
    // multiline code block
    `[\\s\\S]*?` +
    // end comment
    `[\\t ]*\\/\\/>>\\s?${prefix}End\\s?\\(\\s?(["'])${pragma}\\2\\s?\\)\\s?;?\\s?[\\t ]*\\n?`;

  return new RegExp(s, "gm");
}

/** @type {Record<string, boolean>} */
export const pragmas = { debug: false };

/**
 * @typedef {CesiumBundles & {
 *   specs?: esbuild.BuildResult|esbuild.BuildContext|null,
 *   workers?: esbuild.BuildResult|esbuild.BuildContext|void|null,
 *   testWorkers?: esbuild.BuildResult|esbuild.BuildContext|null,
 * }} FullCesiumBundles
 */

/**
 * Bundles all individual modules, optionally minifying and stripping out debug pragmas.
 * @param {object} options
 * @param {string} options.path Directory where build artifacts are output
 * @param {boolean} [options.minify=false] true if the output should be minified
 * @param {boolean} [options.removePragmas=false] true if the output should have debug pragmas stripped out
 * @param {boolean} [options.sourcemap=false] true if an external sourcemap should be generated
 * @param {boolean} [options.iife=false] true if an IIFE style module should be built
 * @param {boolean} [options.node=false] true if a CJS style node module should be built
 * @param {boolean} [options.incremental=false] true if build output should be cached for repeated builds
 * @param {boolean} [options.write=true] true if build output should be written to disk. If false, the files that would have been written as in-memory buffers
 * @param {BundleVariant} [options.variant="dual"] Build variant — see entryFileForVariant
 * @param {string} [options.entryPoint] Override entry file (defaults to variant's entry)
 * @param {boolean} [options.metafile=false] When true, write `metafile.json` next to the bundle for analyzeBuild.js
 * @param {boolean} [options.splitting=false] Enable ESM code splitting (chunks/ subdir). Disabled for dev builds.
 * @param {boolean} [options.externalWorkers=false] When true, build IIFE Cesium.js without inline embedded workers.
 * @returns {Promise<CesiumBundles>}
 */
export async function bundleCesiumJs(options) {
  /** @type {BundleVariant} */
  const variant = options.variant ?? "dual";
  const entryPoint = options.entryPoint ?? entryFileForVariant(variant);

  const buildConfig = defaultESBuildOptions();
  buildConfig.entryPoints = [entryPoint];
  buildConfig.minify = options.minify;
  buildConfig.sourcemap = options.sourcemap;
  // Emit a metafile so `scripts/analyzeBuild.js` can identify top
  // contributors to the bundle without re-running the build. The file
  // is small (~few MB JSON) and only written when the caller explicitly
  // asks via `metafile: true` — buildAllVariants leaves it off by
  // default to avoid the disk-write overhead on the hot path.
  if (options.metafile) {
    buildConfig.metafile = true;
  }
  // Compose plugins: stripPragma (debug pragma removal in release) + the
  // variant alias plugin that redirects backend-specific imports to empty
  // stubs. The variant plugin returns null for "dual" so we filter falsy.
  /** @type {esbuild.Plugin[]} */
  const plugins = [];
  if (options.removePragmas) {
    plugins.push(stripPragmaPlugin);
  }
  const variantPlugin = bundleVariantPlugin(variant);
  if (variantPlugin) {
    plugins.push(variantPlugin);
  }
  buildConfig.plugins = plugins;
  buildConfig.write = options.write;
  buildConfig.banner = {
    js: await getCopyrightHeader(),
  };
  // print errors immediately, and collect warnings so we can filter out known ones
  buildConfig.logLevel = "info";

  /** @type {CesiumBundles} */
  const contexts = {};
  const incremental = options.incremental;
  const build = incremental ? esbuild.context : esbuild.build;

  // Build ESM. Code splitting is opt-in via `options.splitting` (default
  // false). When enabled, the dynamic `await import("./WebGPU/WebGPUContext.js")`
  // in ContextFactory creates a separate chunk that loads on demand. The
  // dual variant benefits the most: WebGPU code lives in its own chunk
  // and only downloads when the user actually picks WebGPU.
  //
  // Splitting is DISABLED for dev builds (`gulp build` / `npm run restart`)
  // because the dev server doesn't serve the chunk sub-directory correctly
  // (NS_ERROR_CORRUPTED_CONTENT on Firefox, MIME issues on some setups).
  // Release and variant builds enable it explicitly.
  //
  // When splitting is ON: output is outdir/index.js + outdir/chunks/*.js
  // When splitting is OFF: output is a single outdir/index.js (outfile)
  const useSplitting = options.splitting ?? false;
  /** @type {esbuild.BuildOptions} */
  const esmConfig = {
    ...buildConfig,
    format: /** @type {esbuild.Format} */ ("esm"),
  };
  if (useSplitting) {
    esmConfig.splitting = true;
    esmConfig.outdir = options.path;
    esmConfig.entryNames = "index";
    esmConfig.chunkNames = "chunks/[name]-[hash]";
  } else {
    esmConfig.outfile = path.join(options.path, "index.js");
  }
  const esm = await build(esmConfig);

  if (incremental) {
    contexts.esm = esm;
  } else {
    handleBuildWarnings(/** @type {esbuild.BuildResult} */ (esm));
  }

  // Persist the metafile alongside the bundle so analyzeBuild.js can
  // open it without re-bundling. Only the ESM build's metafile is kept
  // — the IIFE/CJS variants share the same module graph and would
  // overwrite each other anyway.
  if (options.metafile && !incremental) {
    const metafileResult = /** @type {esbuild.BuildResult} */ (esm);
    if (metafileResult.metafile) {
      await writeFile(
        path.join(options.path, "metafile.json"),
        JSON.stringify(metafileResult.metafile, null, 2),
        "utf8",
      );
    }
  }

  const iife = options.iife && !options.externalWorkers;
  // Build IIFE
  if (iife) {
    const iifeWorkers = await bundleWorkers({
      iife: true,
      minify: options.minify,
      sourcemap: false,
      path: options.path,
      removePragmas: options.removePragmas,
      incremental: incremental,
      write: options.write,
    });

    const iifeRes = await build({
      ...buildConfig,
      format: "iife",
      inject: [inlineWorkerPath],
      globalName: "Cesium",
      outfile: path.join(options.path, "Cesium.js"),
      logOverride: {
        "empty-import-meta": "silent",
      },
    });

    if (incremental) {
      contexts.iife = iifeRes;
      contexts.iifeWorkers = /** @type {esbuild.BuildContext} */ (iifeWorkers);
    } else {
      handleBuildWarnings(/** @type {esbuild.BuildResult} */ (iifeRes));
      rimraf.sync(inlineWorkerPath);
    }
  } else if (options.iife && options.externalWorkers) {
    const iifeRes = await build({
      ...buildConfig,
      format: "iife",
      globalName: "Cesium",
      outfile: path.join(options.path, "Cesium.js"),
      logOverride: {
        "empty-import-meta": "silent",
      },
    });
    if (incremental) {
      contexts.iife = iifeRes;
    } else {
      handleBuildWarnings(/** @type {esbuild.BuildResult} */ (iifeRes));
    }
  }

  if (options.node) {
    const node = await build({
      ...buildConfig,
      format: "cjs",
      platform: "node",
      logOverride: {
        "empty-import-meta": "silent",
      },
      define: {
        // TransformStream is a browser-only implementation depended on by zip.js
        TransformStream: "null",
      },
      outfile: path.join(options.path, "index.cjs"),
    });

    if (incremental) {
      contexts.node = node;
    } else {
      handleBuildWarnings(/** @type {esbuild.BuildResult} */ (node));
    }
  }

  return contexts;
}

/** @typedef {'core'|'gltf'|'engine'|'widgets'} Workspace */

/** @type {Record<string, string[]>} */
const workspaceSourceFiles = {
  core: [
    "packages/core/Source/*.js",
    "!packages/core/Source/typedArrayTypes.js",
  ],
  gltf: ["packages/gltf/Source/*.js"],
  engine: [
    "packages/engine/Source/**/*.js",
    "!packages/engine/Source/*.js",
    "!packages/engine/Source/Core/globalTypes.js",
    "!packages/engine/Source/Core/Deprecated/_deprecatedCoreExport.js",
    // Internal named-export helpers; not part of the public engine barrel.
    "!packages/engine/Source/Scene/ClippingPolygonSdfPack.js",
    "!packages/engine/Source/Scene/ViewTemporalHistory.js",
    "!packages/engine/Source/Scene/ViewFeatureResources.js",
    "!packages/engine/Source/Scene/GlobeNightImagery.js",
    "!packages/engine/Source/Scene/CelestialWaterReflection.js",
    "!packages/engine/Source/Scene/GlobeOceanWaveClock.js",
    "!packages/engine/Source/Scene/OceanSurfaceAnchor.js",
    "!packages/engine/Source/Scene/CloudWeatherState.js",
    "!packages/engine/Source/Scene/Weather/CloudWeatherOctree.js",
    // Deprecated zero-importer WebGPU stubs; files stay on disk for direct spec/internal imports.
    "!packages/engine/Source/Renderer/WebGPU/WebGPUAutoUniforms.js",
    "!packages/engine/Source/Renderer/WebGPU/WGSLShaderBuilder.js",
    "!packages/engine/Source/Renderer/WebGPU/WebGPUShaderCache.js",
    "!packages/engine/Source/Workers/**",
    "packages/engine/Source/Workers/createTaskProcessorWorker.js",
    "!packages/engine/Source/ThirdParty/Workers/**.js",
    "!packages/engine/Source/ThirdParty/google-earth-dbroot-parser.js",
    "!packages/engine/Source/ThirdParty/_*",
  ],
  widgets: ["packages/widgets/Source/**/*.js"],
};

/**
 * The source files a workspace's generated barrels list, in a fixed order: a
 * glob returns them as the file system answers, so two builds of one source
 * would otherwise differ in bytes and in the order their modules run.
 *
 * @param {string} workspace The workspace directory name, e.g. "engine".
 * @returns {Promise<string[]>} Paths from the repository root, sorted.
 */
async function workspaceSources(workspace) {
  const globs = workspaceSourceFiles[workspace];
  if (!globs) {
    throw new Error(`Unable to find source files for workspace: ${workspace}`);
  }
  return (await globby(globs)).sort();
}

/**
 * Generates export declaration from a file from a workspace.
 *
 * @param {string} workspace The workspace the file belongs to.
 * @param {string} file The file.
 * @returns {string} The export declaration.
 */
function generateDeclaration(workspace, file) {
  let assignmentName = path.basename(file, path.extname(file));

  let moduleId = file;
  moduleId = filePathToModuleId(moduleId);

  if (moduleId.indexOf("Source/Shaders") > -1) {
    // For WebGPU shaders, include parent directory to avoid name collisions
    if (moduleId.indexOf("Source/Shaders/WebGPU/") > -1) {
      const parts = moduleId.split("/");
      const parentDir = parts[parts.length - 2];
      if (parentDir !== "WebGPU" && parentDir !== "chunks") {
        assignmentName = `_shaders${parentDir}_${assignmentName}`;
      } else {
        assignmentName = `_shaders${assignmentName}`;
      }
    } else {
      assignmentName = `_shaders${assignmentName}`;
    }
  }
  assignmentName = assignmentName.replace(/(\.|-)/g, "_");
  return `export { ${assignmentName} } from '@${scope}/${workspace}';`;
}

/**
 * Returns true if a generated barrel file path should be excluded for the
 * given build variant. The variant filter only changes which entries are
 * exposed on the synthesized barrel — the actual size shrinkage comes
 * from `bundleVariantPlugin` aliasing imports to empty stubs at bundle
 * time. Filtering the barrel here is still useful because it removes the
 * `Cesium.<name>` global namespace entries that would otherwise point at
 * empty stubs (which would be confusing for users introspecting the API).
 *
 * @param {string} file Source file path
 * @param {BundleVariant} variant
 */
function shouldExcludeFromVariantBarrel(file, variant) {
  const p = file.replace(/\\/g, "/");
  if (variant === "webgpu-only") {
    // GLSL string modules under Source/Shaders/ (not under WebGPU/)
    return (
      p.includes("/Source/Shaders/") && !p.includes("/Source/Shaders/WebGPU/")
    );
  }
  if (variant === "webgl-only") {
    return (
      p.includes("/Source/Renderer/WebGPU/") ||
      p.includes("/Source/Shaders/WebGPU/")
    );
  }
  return false;
}

/** @typedef {"dual" | "webgl-only" | "webgpu-only"} BundleVariant */

/**
 * Maps a build variant to the source-side entry-point filename it
 * generates under `Source/`. The IIFE/ESM bundlers consume the file
 * at this path. The "dual" variant keeps the historical `Source/Cesium.js`
 * filename so existing build paths and downstream tooling don't break.
 *
 * @param {BundleVariant} variant
 */
function entryFileForVariant(variant) {
  switch (variant) {
    case "webgl-only":
      return "Source/CesiumWebGLOnly.js";
    case "webgpu-only":
      return "Source/CesiumWebGPUOnly.js";
    case "dual":
    default:
      return "Source/Cesium.js";
  }
}

/**
 * Creates a single entry point file (Source/Cesium.js or a variant-named
 * sibling), which imports all individual modules exported from the
 * Cesium API. The dual webgpu-first entry is the historical default;
 * webgl-only / webgpu-only variants exclude the irrelevant backend's
 * modules from the export list. Renderer availability is supplied by the
 * variant plugin's immutable RendererBuildCapabilities alias.
 *
 * @param {BundleVariant} [variant="dual"] Build variant
 * @param {object} [options]
 * @param {boolean} [options.write=true] False to return the contents without writing the file.
 * @returns {Promise<string>} contents
 */
export async function createCesiumJs(variant = "dual", options = {}) {
  const version = await getVersion();
  let contents = `export const VERSION = '${version}';\n`;

  const workspaces = getWorkspaces(true);
  for (const workspace of workspaces) {
    if (workspace === "core" || workspace === "gltf") {
      contents += `export * from "@${scope}/${workspace}";\n`;
      continue;
    }
    const files = await workspaceSources(workspace);
    const declarations = files
      .filter((file) => !shouldExcludeFromVariantBarrel(file, variant))
      // The engine wraps the names that moved to @cesium/core in a deprecation
      // warning; here the export * above supplies the plain objects.
      .filter((file) => !file.includes("/Source/Core/Deprecated/"))
      .map((file) => generateDeclaration(workspace, file));
    contents += declarations.join(`${EOL}`);
    contents += "\n";
  }

  // Batch 142 — Slice 5d step 2 public API. LightTypes.ts defines the
  // multi-light classes (PointLight / SpotLight / LightCollection /
  // LightType) but the workspace `.js` glob doesn't pick up .ts files.
  // Re-export explicitly so users can do `new Cesium.PointLight(...)`
  // from the main bundle. Always-on (not variant-gated) — these
  // classes are backend-agnostic.
  //
  // The base `Light` class is intentionally NOT re-exported here — the
  // upstream `Scene/Light.js` already occupies that name and serves as
  // an abstract type marker. Users construct concrete subclasses; they
  // don't reference the base directly.
  // Re-export via the BARE '@scope/engine' specifier (not a deep
  // '@scope/engine/Source/...' path): the engine package main already re-exports
  // all of these, esbuild resolves the bare form identically when bundling the
  // variant barrels (byte-identical output — it dedupes to the same module), AND
  // the Sandcastle dev runner loads Source/Cesium.js raw via an import map that
  // maps the exact '@cesium/engine' but NOT deep subpaths, so a deep specifier
  // here throws "Failed to resolve module specifier" in the browser. The only
  // deep specifier that MUST stay deep is '@cesium/engine/index-wgsl.js' below
  // (variant-gated WebGPU exports the main barrel can't carry).
  contents +=
    `\n// Slice 5d step 2 — multi-light public API (Batch 142).\n` +
    `export { LightCollection, PointLight, SpotLight, LightType, RectAreaLight, DiskAreaLight } from '@${scope}/engine';\n`;
  contents +=
    `\n// Renderer-selection + graphics-context public surface (TS-backed; mirrors createIndexJs).\n` +
    `export { RendererType, setGlobalDefaultRenderer, getGlobalDefaultRenderer, getDefaultRendererType, getRendererAttemptPlan, getSynchronousRendererType, isWebGPUSupported, isValidRendererType, ContextFactory, GraphicsContext, ContextRegistry } from '@${scope}/engine';\n`;
  // Weather ingest public API (Phase 1) — real EDR/etc. weather -> the WebGPU
  // procedural-cloud weather map. See WEATHER_DATA_INGEST_ROADMAP.md.
  contents +=
    `\n// Weather data ingest public API (Batch 410).\n` +
    `export { WeatherProvider, EdrWeatherSource, SyntheticWeatherSource, MetarWeatherSource, WcsCoveragesWeatherSource, packWeatherField, CLOUD_BASE_NORM_METERS, GLOBAL_WEATHER_BOUNDS } from '@${scope}/engine';\n` +
    // C13-08 — bounds/no-data packer contract: the detailed pack (observed vs
    // filled texel counts) and the texel<->lon/lat convention a probe needs to
    // prove a regional field was PLACED rather than stretched.
    `export { packWeatherFieldDetailed, PROCEDURAL_NO_DATA_FILL, DEFAULT_WEATHER_GRID_REGISTRATION, weatherTexelCenterLonLat } from '@${scope}/engine';\n` +
    `export { computeAtmosphericKnobs, computeAtmosphericEffects, applyAtmosphericConditions } from '@${scope}/engine';\n` +
    // Phase E (Batch 423) — precipitation-type enum + index↔string mapping that
    // drives the WebGPU weather particles through the effects hierarchy.
    `export { PrecipitationType, precipitationTypeToString } from '@${scope}/engine';\n` +
    // PRECIP-DATA (Batch 444) — data-driven precip pure helpers (WMO ww→type/
    // intensity, snow-accumulation integrator, visibility→density coupling).
    `export { precipFromWmoCode, updateSnowAccumulation, densityScaleFromVisibility } from '@${scope}/engine';\n` +
    `export { CesiumServiceWorkerManager, YieldScheduler, TileJsonIngestClient, DataSourceIngestClient, compileTileStyleToWGSL, updateTileStyleUniforms } from '@${scope}/engine';\n` +
    `export { FlightDynamicsController, isaAtmosphereAtAltitudeMeters, computeAerodynamicForces, stepFlightDynamicsRk4, MaritimeBuoyancyController, MARITIME_FIXED_DT, evaluateAnalyticalOceanSurfaceHeight, computeBuoyancyPontoonForces, createMaritimeWakeEmitter, VolumetricPlumePrimitive, AmbientProbeVolume, HtmlBillboardCollection, BiomeVisualPresets, BIOME_VISUAL_PRESETS, getBiomeVisualPreset, applyBiomeVisualPreset, listBiomeVisualPresetIds, WasmTilesetObbCuller, cullTilesetObbBatchJs, WasmProjectionBridge, WasmTerrainMeshEncodeBridge, QUALITY_PRESETS, QUALITY_PRESET_TABLE, isValidQualityPreset, resolveViewerReverseZForPreset, applySceneQualityPreset } from '@${scope}/engine';\n` +
    `export { VegetationScatterCollection, VEGETATION_MAX_INSTANCES, VEGETATION_INSTANCE_STRIDE_BYTES, VEGETATION_INSTANCE_FLOATS, computeGeodeticEnuFrame, encodeRteHighLow, evaluateCrysisMainBend } from '@${scope}/engine';\n` +
    `export { AuroralOvalModel, auroralActivityIndex, AuroralOvalHemisphere } from '@${scope}/engine';\n` +
    `export { VIIRS_NIGHT_PERMISSIVE_SOURCES, extractViirsSkyGlowContributors, packViirsSkyGlowUniformsRTE, evaluateViirsSurfaceEmission } from '@${scope}/engine';\n`;
  // NOTE: the WebGPU cluster renderer + lighting re-exports (Slice 5d,
  // Batches 147–150) are now gated below with the other WebGPU-source
  // re-exports — they import from `index-wgsl.js` and are skipped for the
  // webgl-only variant (whose alias plugin strips Source/Renderer/WebGPU/* to
  // empty stubs, which would fail ESM's static named-re-export check).
  // (NEW-WEBGL-ONLY-CLUSTER-EXPORT-GATING.)

  // FORK-16: Re-export TypeScript-only WGSL preprocessor + library
  // surface that the .js glob in workspaceSourceFiles can't pick up.
  // The webgpu-only and dual variants both need it; webgl-only does
  // not because the WGSL preprocessor is dead code in that build.
  //
  // We import from `@cesium/engine/index-wgsl.js` rather than the main
  // `@cesium/engine` barrel so that the webgl-only bundle doesn't even
  // see the WebGPU-source re-exports in its module graph. That avoids
  // the esbuild "No matching export" error when the alias plugin
  // rewrites those paths to the empty-module stub in webgl-only mode.
  if (variant !== "webgl-only") {
    contents +=
      `\n// Slice 5d cluster renderer + lighting public API (Batches 147–150).\n` +
      `// Imported from index-wgsl.js (not the WebGPU source directly) so this\n` +
      `// block shares the same webgl-only gating as the WGSL re-exports below.\n` +
      `export { WebGPUClusterBoundsRenderer, CLUSTER_TILE_COUNT_X, CLUSTER_TILE_COUNT_Y, CLUSTER_SLICE_COUNT_Z, CLUSTER_TOTAL_COUNT, CLUSTER_BOUNDS_STORAGE_BYTES } from '@${scope}/engine/index-wgsl.js';\n` +
      `export { WebGPUClusterAssignRenderer, CLUSTER_MAX_LIGHTS, CLUSTER_MAX_LIGHTS_PER_CLUSTER, CLUSTER_LIGHT_STORAGE_BYTES, CLUSTER_LIGHT_COUNT_STORAGE_BYTES, CLUSTER_LIGHT_INDICES_STORAGE_BYTES } from '@${scope}/engine/index-wgsl.js';\n` +
      `export { WebGPUClusterDebugRenderer } from '@${scope}/engine/index-wgsl.js';\n` +
      `export { WebGPUClusteredLightingDispatcher } from '@${scope}/engine/index-wgsl.js';\n` +
      `\n// TypeScript-only WGSL preprocessor exports — needed by wgsl-import-test.html\n` +
      `export { WGSLShaderPreprocessor, WGSLShaderLibrary } from '@${scope}/engine/index-wgsl.js';\n` +
      `export { createDefaultWGSLLibrary, WGSLBuiltinChunks } from '@${scope}/engine/index-wgsl.js';\n` +
      // WebGL compat stub helpers live on index-wgsl.js too so apps
      // that register a shader translator or consume
      // extractPipelineStateFromStub don't have to reach into
      // private WebGPU/ paths. Same webgl-only gating as the WGSL
      // preprocessor above — webgl-only doesn't need the stub.
      `export { registerShaderTranslator, getActiveShaderTranslator, subscribeToShaderTranslatorChange, registerShaderPreprocessor, getActiveShaderPreprocessor, parseNagaReflection, buildBindGroupLayoutDescriptors, buildBindGroupLayoutsFromProgram, WGSLPassthroughTranslator, NotSupportedTranslator, NagaShaderTranslator, nagaTranspileGLSL, isNagaReady, isNagaUnavailable, extractPipelineStateFromStub, extractRenderPassStateFromStub, applyStubVariantToBuilder, getCompiledShaderForProgram } from '@${scope}/engine/index-wgsl.js';\n` +
      `export { WebGPUTwoPhaseOcclusionDispatcher, WebGPURadixSortDispatcher, WebGPUModelDeformDispatcher, WebGPUParticleComputeDispatcher, WebGPUPointCloudSplatDispatcher } from '@${scope}/engine/index-wgsl.js';\n`;
  }

  if (options.write ?? true) {
    const outFile = entryFileForVariant(variant);
    await writeFile(outFile, contents, { encoding: "utf-8" });
  }

  return contents;
}

/**
 * Bundles all individual modules, optionally minifying and stripping out debug pragmas.
 * @param {object} options
 * @param {string} options.outputDirectory Directory where build artifacts are output
 * @param {string} options.entryPoint script to bundle
 * @param {boolean} [options.minify=false] true if the output should be minified
 * @param {boolean} [options.removePragmas=false] true if the output should have debug pragmas stripped out
 * @param {boolean} [options.sourcemap=false] true if an external sourcemap should be generated
 * @param {boolean} [options.incremental=false] true if build output should be cached for repeated builds
 * @param {boolean} [options.write=true] true if build output should be written to disk. If false, the files that would have been written as in-memory buffers
 * @param {string} [options.outFileName="index.js"] output file name within outputDirectory (lets one workspace emit a second entry, e.g. index-wgsl.js)
 * @param {string[]} [options.external] esbuild `external` overrides; defaults to externalizing @cesium/engine for non-engine entries
 */
export async function bundleIndexJs(options) {
  const buildConfig = defaultESBuildOptions();
  buildConfig.entryPoints = [options.entryPoint];
  buildConfig.minify = options.minify;
  buildConfig.sourcemap = options.sourcemap;
  buildConfig.plugins = options.removePragmas ? [stripPragmaPlugin] : [];
  buildConfig.write = options.write;
  buildConfig.banner = {
    js: await getCopyrightHeader(),
  };
  buildConfig.logLevel = "info";

  const incremental = options.incremental;
  const build = incremental ? esbuild.context : esbuild.build;

  const currentWorkspace =
    options.entryPoint.match(/^packages\/([^/]+)\//)?.[1];
  const external =
    options.external ??
    getWorkspaces(true)
      .filter((workspace) => workspace !== currentWorkspace)
      .map((workspace) => `@${scope}/${workspace}`);

  const esm = await build({
    ...buildConfig,
    format: "esm",
    outfile: path.join(
      options.outputDirectory,
      options.outFileName ?? "index.js",
    ),
    external,
  });

  if (incremental) {
    return { esm };
  }

  handleBuildWarnings(/** @type {esbuild.BuildResult} */ (esm));
  return {};
}

/**
 * Creates a single entry point file, Specs/SpecList.js, which imports all individual spec files.
 * @returns {Promise<string>} contents
 */
export async function createCombinedSpecList() {
  const version = await getVersion();
  let contents = `export const VERSION = '${version}';\n`;

  const workspaces = getWorkspaces(true);
  for (const workspace of workspaces) {
    const specFiles = await globby([`packages/${workspace}/Specs/**/*Spec.js`]);
    const moduleIds = specFiles.map(filePathToModuleId).sort();
    for (const moduleId of moduleIds) {
      contents += `import '../${moduleId}.js';\n`;
    }
  }

  await writeFile(path.join("Specs", "SpecList.js"), contents, {
    encoding: "utf-8",
  });

  return contents;
}

/**
 * The worker builds running or waiting for each output folder, by the
 * folder's resolved path: the settling of the last one given that folder.
 *
 * @type {Map<string, Promise<void>>}
 */
const outputFolderTurns = new Map();

/**
 * Runs `task` once every task given the same output folder before it has
 * settled, and returns what `task` returns. Tasks for different folders do
 * not wait for each other, and a task that throws does not stop the ones
 * after it.
 *
 * @template T
 * @param {string} folder The output folder, relative to the working directory or absolute.
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
export function oneBuildAtATime(folder, task) {
  const key = path.resolve(folder);
  const run = (outputFolderTurns.get(key) ?? Promise.resolve()).then(task);
  const turn = run.then(
    () => {},
    () => {},
  );
  outputFolderTurns.set(key, turn);
  turn.then(() => {
    if (outputFolderTurns.get(key) === turn) {
      outputFolderTurns.delete(key);
    }
  });
  return run;
}

/**
 * Bundles the workers into `options.path`, as `bundleWorkersInFolder` below
 * does, one call a folder at a time. When it writes its ESM output, that build
 * removes the `Workers` folder of its output first, so two calls that
 * overlapped on one folder would each remove what the other is writing; on
 * Windows the later removal is then refused (`EPERM` on `scandir`). Calling
 * a rebuild of `startCesiumWatchBuild` again before its last call has settled
 * makes such calls.
 *
 * @param {Parameters<typeof bundleWorkersInFolder>[0]} options
 * @returns {ReturnType<typeof bundleWorkersInFolder>}
 */
export function bundleWorkers(options) {
  return oneBuildAtATime(options.path, () => bundleWorkersInFolder(options));
}

/**
 * Builds the workers into `options.path` without waiting for other calls
 * into the same folder; callers use `bundleWorkers`.
 *
 * @param {object} options
 * @param {string} options.path output directory
 * @param {boolean} [options.iife=false] true if the worker output should be inlined into a top-level iife file, ie. in Cesium.js
 * @param {boolean} [options.minify=false] true if the worker output should be minified
 * @param {boolean} [options.removePragmas=false] true if debug pragma should be removed
 * @param {boolean} [options.sourcemap=false] true if an external sourcemap should be generated
 * @param {boolean} [options.incremental=false] true if build output should be cached for repeated builds
 * @param {boolean} [options.write=true] true if build output should be written to disk. If false, the files that would have been written as in-memory buffers
 */
async function bundleWorkersInFolder(options) {
  // Copy ThirdParty workers
  const thirdPartyWorkers = await globby([
    "packages/engine/Source/ThirdParty/Workers/**.js",
    "!packages/engine/Source/ThirdParty/Workers/basis_transcoder.js",
  ]);

  const thirdPartyWorkerConfig = defaultESBuildOptions();
  thirdPartyWorkerConfig.bundle = false;
  thirdPartyWorkerConfig.entryPoints = thirdPartyWorkers;
  thirdPartyWorkerConfig.outdir = options.path;
  thirdPartyWorkerConfig.minify = options.minify;
  thirdPartyWorkerConfig.outbase = "packages/engine/Source";
  await esbuild.build(thirdPartyWorkerConfig);

  // Bundle Cesium workers. RendererWorker pulls Scene/engine code and must
  // stay decoupled from the shared splitting worker chunks so WebGL builds
  // never receive WebGPU chunks in `Workers/`.
  const workers = await globby([
    "packages/engine/Source/Workers/**",
    "!packages/engine/Source/Workers/RendererWorker.js",
    "!packages/engine/Source/Workers/cesiumServiceWorker.js",
  ]);
  const workerConfig = defaultESBuildOptions();
  workerConfig.bundle = true;
  workerConfig.external = ["fs", "path", "node:fs", "node:path"];

  // ── IIFE-inline exclusion list ──────────────────────────────────────
  // Workers that dynamically import `@cesium/engine` (scene-in-worker
  // renderer threads) pull the ENTIRE engine into the worker bundle.
  // Inlining that bundle into the IIFE Cesium.js via base64 injection
  // doubled the main bundle's size in prior builds (6.8 MB → 13.3 MB
  // minified). Such workers also require `import.meta.url` at the call
  // site, which is undefined in IIFE context — so they aren't usable
  // from IIFE consumers anyway. We keep them as separate files in
  // `Build/<variant>/Workers/` (emitted by the non-IIFE pass) and
  // skip them in the base64-inline pass.
  const IIFE_WORKER_EXCLUDE_PATTERNS = [
    /RendererWorker\.js$/, // Scene-in-worker renderer thread entry
    /cesiumServiceWorker\.js$/, // Standalone Service Worker global-scope script
  ];
  /** @param {string} file */
  const isExcludedFromIIFE = (file) =>
    IIFE_WORKER_EXCLUDE_PATTERNS.some((re) =>
      re.test(file.replace(/\\/g, "/")),
    );

  // Debug pragmas are stripped for both worker output shapes: the IIFE
  // inline bundle and the ESM files under `<path>/Workers/`. A release build
  // therefore ships no `Check`/`DeveloperError` block in a worker, and a
  // debug build (`removePragmas` false) keeps every one of them.
  workerConfig.plugins = options.removePragmas ? [stripPragmaPlugin] : [];

  if (options.iife) {
    let contents = ``;
    const files = (await globby(workers)).filter((f) => !isExcludedFromIIFE(f));
    const declarations = files.map((file) => {
      let assignmentName = path.basename(file, path.extname(file));
      assignmentName = assignmentName.replace(/(\.|-)/g, "_");
      return `export const ${assignmentName} = () => { import('./${file}'); };`;
    });
    contents += declarations.join(`${EOL}`);
    contents += "\n";

    workerConfig.globalName = "CesiumWorkers";
    workerConfig.format = "iife";
    workerConfig.stdin = {
      contents: contents,
      resolveDir: ".",
    };
    workerConfig.minify = options.minify;
    workerConfig.write = false;
    workerConfig.logOverride = {
      "empty-import-meta": "silent",
    };

    // Plugin: redirect excluded workers (e.g. RendererWorker) to an
    // empty stub in the IIFE worker bundle. The top-level exclusion
    // above only removes them from the stdin wrappers; esbuild still
    // pulls them in via `createGeometry`'s template-literal dynamic
    // imports (`import('./${name}.js')`), which esbuild resolves by
    // bundling every sibling. This plugin fires during resolve and
    // sends any RendererWorker candidate to the empty-shader stub,
    // dropping ~6 MB of transitively-pulled engine code.
    //
    // esbuild's template-literal dynamic import (e.g. `import(./${x}.js)`
    // in `createGeometry.js`) walks the directory and bundles every
    // matching sibling WITHOUT going through onResolve — so a filter on
    // the import path string never fires for those. We have to intercept
    // at `onLoad` instead, replacing the file contents with an empty
    // export before esbuild parses it.
    /** @type {esbuild.Plugin} */
    const excludeWorkerStubPlugin = {
      name: "cesium-exclude-iife-workers",
      setup(build) {
        build.onLoad(
          { filter: /(?:RendererWorker|cesiumServiceWorker)\.js$/ },
          () => ({
            contents: "export default {};\n",
            loader: "js",
          }),
        );
      },
    };
    // The stub has to be consulted before the pragma plugin: esbuild takes the
    // first onLoad result and the pragma filter matches every .js/.ts file, so
    // a stub registered after it would never see RendererWorker.js.
    workerConfig.plugins.unshift(excludeWorkerStubPlugin);
  } else {
    workerConfig.format = "esm";
    workerConfig.splitting = true;
    workerConfig.banner = {
      js: await getCopyrightHeader(),
    };
    workerConfig.entryPoints = workers;
    workerConfig.outdir = path.join(options.path, "Workers");
    workerConfig.minify = options.minify;
    workerConfig.write = options.write;
    // Hash-orphan cleanup: esbuild's `splitting: true` mode emits
    // content-hashed chunk filenames (e.g. `WebGPUContext-2BFCGMXC.js`).
    // Each build with code changes produces new hashes; the old hash
    // files are NOT removed unless we clean the outdir first. Without
    // this cleanup, `Build/Workers/` accumulates duplicate WebGPUContext
    // copies forever — observed at 3.2 GB / 249 copies after enough
    // dev cycles. Skip when `options.write === false` (incremental
    // mode keeps results in memory and the user manages outdir).
    if (options.write !== false) {
      await rimraf(workerConfig.outdir);
    }
  }

  const incremental = options.incremental;
  const build = incremental ? esbuild.context : esbuild.build;

  if (!options.iife) {
    const serviceWorkerEntry =
      "packages/engine/Source/Workers/cesiumServiceWorker.js";
    if (options.write !== false && existsSync(serviceWorkerEntry)) {
      await esbuild.build({
        ...defaultESBuildOptions(),
        bundle: true,
        format: "iife",
        minify: options.minify,
        entryPoints: [serviceWorkerEntry],
        outfile: path.join(options.path, "cesiumServiceWorker.js"),
        banner: {
          js: await getCopyrightHeader(),
        },
        plugins: options.removePragmas ? [stripPragmaPlugin] : [],
      });
    }
    const rendererWorkerEntry =
      "packages/engine/Source/Workers/RendererWorker.js";
    if (options.write !== false && existsSync(rendererWorkerEntry)) {
      await esbuild.build({
        ...defaultESBuildOptions(),
        bundle: true,
        format: "esm",
        splitting: false,
        minify: options.minify,
        entryPoints: [rendererWorkerEntry],
        outfile: path.join(options.path, "Workers/RendererWorker.js"),
        banner: {
          js: await getCopyrightHeader(),
        },
        plugins: options.removePragmas ? [stripPragmaPlugin] : [],
      });
    }
    return build(workerConfig);
  }

  /**
   * if iife, write this output to it's own file in which the script content is exported
   * @param {esbuild.BuildResult} result
   */
  const writeInjectionCode = (result) => {
    assert(result.outputFiles, "Missing BuildResult.outputFiles");
    const bundle = result.outputFiles[0].contents;
    const base64 = Buffer.from(bundle).toString("base64");
    const contents = `globalThis.CESIUM_WORKERS = atob("${base64}");`;
    return writeFile(inlineWorkerPath, contents);
  };

  if (incremental) {
    const context = /** @type {esbuild.BuildContext} */ (
      await build(workerConfig)
    );
    const rebuild = context.rebuild;
    context.rebuild = async () => {
      const result = await rebuild();
      if (result) {
        await writeInjectionCode(result);
      }
      return result;
    };
    return context;
  }

  const result = await build(workerConfig);
  return writeInjectionCode(/** @type {esbuild.BuildResult} */ (result));
}

const shaderFiles = [
  "packages/engine/Source/Shaders/**/*.glsl",
  "packages/engine/Source/ThirdParty/Shaders/*.glsl",
];

const wgslShaderFiles = ["packages/engine/Source/Shaders/WebGPU/**/*.wgsl"];

/**
 * Remove comments and blank lines from WGSL without erasing build directives.
 *
 * Directive lines bypass every transformation because the runtime preprocessor
 * and pragma stripper consume their exact bytes. Other line comments are
 * removed only after a small lexical scan proves the marker is outside a
 * quoted literal. Unterminated quotes keep the original line because guessing
 * would risk changing shader source.
 *
 * @param {string} source WGSL source text.
 * @returns {string} Source with comments and blank lines removed.
 */
// The directive whitelist is consulted before the block-comment state, so a
// `//>>` line inside a `/* ... */` block would be emitted as a live directive.
// No shipped shader does that; the precedence is deliberate so a directive
// can never be swallowed by an unbalanced block comment around it.
export function stripWgslComments(source) {
  const lineParts = source.split(/(\r\n|\n|\r)/u);
  let inBlockComment = false;
  let result = "";

  for (let partIndex = 0; partIndex < lineParts.length; partIndex += 2) {
    const line = lineParts[partIndex];
    const lineEnding = lineParts[partIndex + 1] ?? "";
    if (line.length === 0 && lineEnding.length === 0) {
      continue;
    }

    if (line.trimStart().startsWith("//>>")) {
      result += line + lineEnding;
      continue;
    }

    let strippedLine = "";
    let quote;
    let escaped = false;

    for (let column = 0; column < line.length; column++) {
      const character = line[column];
      const nextCharacter = line[column + 1];

      if (inBlockComment) {
        if (character === "*" && nextCharacter === "/") {
          inBlockComment = false;
          column++;
        }
        continue;
      }

      if (quote !== undefined) {
        strippedLine += character;
        if (escaped) {
          escaped = false;
        } else if (character === "\\") {
          escaped = true;
        } else if (character === quote) {
          quote = undefined;
        }
        continue;
      }

      if (character === '"' || character === "'") {
        quote = character;
        strippedLine += character;
        continue;
      }

      if (character === "/" && nextCharacter === "/") {
        break;
      }

      if (character === "/" && nextCharacter === "*") {
        if (strippedLine.length > 0 && !/\s$/u.test(strippedLine)) {
          strippedLine += " ";
        }
        inBlockComment = true;
        column++;
        continue;
      }

      strippedLine += character;
    }

    if (quote !== undefined) {
      result += line + lineEnding;
      continue;
    }

    strippedLine = strippedLine.trim();
    if (strippedLine.length > 0) {
      result += strippedLine + lineEnding;
    }
  }

  return result;
}

/**
 * Serialize normalized shader source as an ES module without allowing
 * JavaScript string escapes to change the shader's runtime bytes.
 *
 * Callers normalize CRLF before license extraction and minification. The
 * normalization here also makes that boundary explicit for direct callers.
 * Backslashes must be escaped before carriage returns, quotes, and newlines so
 * source text such as a literal `\\u2014` remains those six characters after
 * module evaluation. Any lone carriage return remaining after CRLF
 * normalization is escaped so it cannot terminate the JavaScript string.
 *
 * @param {string} contents Shader source after optional minification.
 * @param {string} [copyrightComments=""] License comments emitted outside the
 * exported string.
 * @returns {string} JavaScript module source.
 */
export function shaderSourceToJavaScript(contents, copyrightComments = "") {
  const escapedContents = contents
    .replace(/\r\n/gm, "\n")
    .replace(/\\/g, "\\\\")
    .replace(/\r/g, "\\r")
    .replace(/"/g, '\\"')
    .replace(/\n/gm, "\\n\\\n");
  return `${copyrightComments}\
//This file is automatically rebuilt by the Cesium build process.\n\
export default "${escapedContents}";\n`;
}

/**
 * @param {boolean} minify
 * @param {string} minifyStateFilePath
 * @param {Workspace} workspace
 * @param {object} [options]
 * @param {boolean} [options.force=false] Regenerate every module, whatever the
 *   mtimes say (a build that stamps a freshness record).
 */
export async function glslToJavaScript(
  minify,
  minifyStateFilePath,
  workspace,
  options = {},
) {
  // Ensure the directory for the state file exists. On a fresh CI
  // checkout `Build/` does not exist yet; the original ordering ran
  // `wgslToJavaScript` first (which only reads this path), and the
  // bundle steps below were what eventually created `Build/`. Now
  // that `glslToJavaScript` runs before any bundler step (per the
  // gulpfile `build()` order so tsc can resolve the .js shader
  // imports), this function has to create its own parent dir or it
  // fails with ENOENT immediately on a clean checkout.
  await mkdirp(path.dirname(minifyStateFilePath));
  await writeFile(minifyStateFilePath, minify.toString());
  const minifyStateFileLastModified = existsSync(minifyStateFilePath)
    ? statSync(minifyStateFilePath).mtime.getTime()
    : 0;

  // collect all currently existing JS files into a set, later we will remove the ones
  // we still are using from the set, then delete any files remaining in the set.
  // EXCLUDE `Shaders/WebGPU/**/*.js` — those are WGSL-derived mirrors managed
  // by `wgslToJavaScript`. Without the exclusion, this function deletes them
  // as "leftovers" because no .glsl source corresponds to them, breaking the
  // bundle on every dev-server `glslToJavaScript` invocation triggered by a
  // .glsl edit.
  /** @type {Record<string, boolean>} */
  const leftOverJsFiles = {};

  const files = await globby([
    `packages/${workspace}/Source/Shaders/**/*.js`,
    `packages/${workspace}/Source/ThirdParty/Shaders/*.js`,
    `!packages/${workspace}/Source/Shaders/WebGPU/**/*.js`,
  ]);
  files.forEach(function (file) {
    leftOverJsFiles[path.normalize(file)] = true;
  });

  /** @type {string[]} */
  const builtinFunctions = [];
  /** @type {string[]} */
  const builtinConstants = [];
  /** @type {string[]} */
  const builtinStructs = [];

  const glslFiles = (await globby(shaderFiles)).sort();
  await Promise.all(
    glslFiles.map(async function (glslFile) {
      glslFile = path.normalize(glslFile);
      const baseName = path.basename(glslFile, ".glsl");
      const jsFile = `${path.join(path.dirname(glslFile), baseName)}.js`;

      // identify built in functions, structs, and constants
      const baseDir = path.join(
        `packages/${workspace}/`,
        "Source",
        "Shaders",
        "Builtin",
      );
      if (
        glslFile.indexOf(path.normalize(path.join(baseDir, "Functions"))) === 0
      ) {
        builtinFunctions.push(baseName);
      } else if (
        glslFile.indexOf(path.normalize(path.join(baseDir, "Constants"))) === 0
      ) {
        builtinConstants.push(baseName);
      } else if (
        glslFile.indexOf(path.normalize(path.join(baseDir, "Structs"))) === 0
      ) {
        builtinStructs.push(baseName);
      }

      delete leftOverJsFiles[jsFile];

      const jsFileExists = existsSync(jsFile);
      const jsFileModified = jsFileExists
        ? statSync(jsFile).mtime.getTime()
        : 0;
      const glslFileModified = statSync(glslFile).mtime.getTime();

      if (
        !options.force &&
        jsFileExists &&
        jsFileModified > glslFileModified &&
        jsFileModified > minifyStateFileLastModified
      ) {
        return;
      }

      let contents = await readFile(glslFile, { encoding: "utf8" });
      contents = contents.replace(/\r\n/gm, "\n");

      let copyrightComments = "";
      const extractedCopyrightComments = contents.match(
        /\/\*\*(?:[^*\/]|\*(?!\/)|\n)*?@license(?:.|\n)*?\*\//gm,
      );
      if (extractedCopyrightComments) {
        copyrightComments = `${extractedCopyrightComments.join("\n")}\n`;
      }

      if (minify) {
        contents = glslStripComments(contents);
        contents = contents
          .replace(/\s+$/gm, "")
          .replace(/^\s+/gm, "")
          .replace(/\n+/gm, "\n");
        contents += "\n";
      }

      return writeFile(
        jsFile,
        shaderSourceToJavaScript(contents, copyrightComments),
      );
    }),
  );

  // delete any left over JS files from old shaders
  Object.keys(leftOverJsFiles).forEach(function (filepath) {
    rimraf.sync(filepath);
  });

  /**
   * @param {typeof contents} contents
   * @param {string[]} builtins
   * @param {string} path
   */
  const generateBuiltinContents = function (contents, builtins, path) {
    for (let i = 0; i < builtins.length; i++) {
      const builtin = builtins[i];
      contents.imports.push(
        `import czm_${builtin} from './${path}/${builtin}.js'`,
      );
      contents.builtinLookup.push(`czm_${builtin} : ` + `czm_${builtin}`);
    }
  };

  //generate the JS file for Built-in GLSL Functions, Structs, and Constants
  const contents = {
    imports: /** @type {string[]} */ ([]),
    builtinLookup: /** @type {string[]} */ ([]),
  };
  generateBuiltinContents(contents, builtinConstants, "Constants");
  generateBuiltinContents(contents, builtinStructs, "Structs");
  generateBuiltinContents(contents, builtinFunctions, "Functions");

  const fileContents = `//This file is automatically rebuilt by the Cesium build process.\n${contents.imports.join(
    "\n",
  )}\n\nexport default {\n    ${contents.builtinLookup.join(",\n    ")}\n};\n`;

  return writeFile(
    path.join(
      `packages/${workspace}/`,
      "Source",
      "Shaders",
      "Builtin",
      "CzmBuiltins.js",
    ),
    fileContents,
  );
}

/**
 * The single decision the minify branch makes, exposed so a spec can prove
 * both that the strip is wired into the build and that unminified modules
 * pass through byte-for-byte.
 *
 * @param {string} source The WGSL module source, line endings already normalized.
 * @param {boolean} minify Whether the build is a minified one.
 * @returns {string} The module contents to write.
 */
export function wgslModuleContents(source, minify) {
  if (!minify) {
    return source;
  }
  const stripped = stripWgslComments(source);
  return stripped.endsWith("\n") ? stripped : `${stripped}\n`;
}

/**
 * Converts WGSL shader files to JavaScript modules, similar to glslToJavaScript.
 * Each .wgsl file becomes a .js module exporting its source as a string.
 * Also generates CsmBuiltins.js index for WebGPU shader chunks.
 * @param {boolean} minify
 * @param {string} minifyStateFilePath
 * @param {Workspace} workspace
 * @param {object} [options]
 * @param {boolean} [options.force=false] Regenerate every module, whatever the
 *   mtimes say (a build that stamps a freshness record).
 * @returns {Promise<void>}
 */
export async function wgslToJavaScript(
  minify,
  minifyStateFilePath,
  workspace,
  options = {},
) {
  const expectedMinifyState = minify.toString();
  const currentMinifyState = existsSync(minifyStateFilePath)
    ? await readFile(minifyStateFilePath, { encoding: "utf8" })
    : undefined;
  if (currentMinifyState !== expectedMinifyState) {
    await mkdirp(path.dirname(minifyStateFilePath));
    await writeFile(minifyStateFilePath, expectedMinifyState);
  }
  const minifyStateFileLastModified = existsSync(minifyStateFilePath)
    ? statSync(minifyStateFilePath).mtime.getTime()
    : 0;

  /** @type {Record<string, boolean>} */
  const leftOverJsFiles = {};
  const existingJsFiles = await globby([
    `packages/${workspace}/Source/Shaders/WebGPU/**/*.js`,
  ]);
  existingJsFiles.forEach(function (file) {
    leftOverJsFiles[path.normalize(file)] = true;
  });

  /** @type {string[]} */
  const builtinFunctions = [];
  /** @type {string[]} */
  const builtinStructs = [];

  const wgslFiles = (await globby(wgslShaderFiles)).sort();
  await Promise.all(
    wgslFiles.map(async function (wgslFile) {
      wgslFile = path.normalize(wgslFile);
      const baseName = path.basename(wgslFile, ".wgsl");
      const jsFile = `${path.join(path.dirname(wgslFile), baseName)}.js`;

      const chunkBase = path.join(
        `packages/${workspace}/`,
        "Source",
        "Shaders",
        "WebGPU",
        "chunks",
      );
      const funcDir = path.normalize(path.join(chunkBase, "functions"));
      const structDir = path.normalize(path.join(chunkBase, "structs"));

      if (wgslFile.indexOf(funcDir) === 0) {
        builtinFunctions.push(baseName);
      } else if (wgslFile.indexOf(structDir) === 0) {
        builtinStructs.push(baseName);
      }

      delete leftOverJsFiles[jsFile];

      const jsFileExists = existsSync(jsFile);
      const jsFileModified = jsFileExists
        ? statSync(jsFile).mtime.getTime()
        : 0;
      const wgslFileModified = statSync(wgslFile).mtime.getTime();

      if (
        !options.force &&
        jsFileExists &&
        jsFileModified > wgslFileModified &&
        jsFileModified > minifyStateFileLastModified
      ) {
        return;
      }

      let contents = await readFile(wgslFile, { encoding: "utf8" });
      contents = contents.replace(/\r\n/gm, "\n");

      // Mirror glslToJavaScript: an @license docblock must survive minification
      // into the generated module, or a notice-bearing shader would silently
      // ship stripped of its required attribution.
      let copyrightComments = "";
      const extractedCopyrightComments = contents.match(
        /\/\*\*(?:[^*\/]|\*(?!\/)|\n)*?@license(?:.|\n)*?\*\//gm,
      );
      if (extractedCopyrightComments) {
        copyrightComments = `${extractedCopyrightComments.join("\n")}\n`;
      }

      contents = wgslModuleContents(contents, minify);

      return writeFile(
        jsFile,
        shaderSourceToJavaScript(contents, copyrightComments),
      );
    }),
  );

  Object.keys(leftOverJsFiles).forEach(function (filepath) {
    rimraf.sync(filepath);
  });

  /** @type {string[]} */
  const builtinImports = [];
  /** @type {string[]} */
  const builtinLookup = [];

  builtinStructs.forEach((name) => {
    builtinImports.push(`import ${name} from './structs/${name}.js'`);
    builtinLookup.push(`${name} : ${name}`);
  });
  builtinFunctions.forEach((name) => {
    builtinImports.push(`import ${name} from './functions/${name}.js'`);
    builtinLookup.push(`${name} : ${name}`);
  });

  const builtinsContent = `\
//This file is automatically rebuilt by the Cesium build process.\n\
${builtinImports.join("\n")}\n\n\
export default {\n    ${builtinLookup.join(",\n    ")}\n};\n`;

  const chunksDir = path.join(
    `packages/${workspace}/`,
    "Source",
    "Shaders",
    "WebGPU",
    "chunks",
  );
  await mkdirp(chunksDir);
  return writeFile(path.join(chunksDir, "CsmBuiltins.js"), builtinsContent);
}

/** @type {esbuild.Plugin} */
const externalResolvePlugin = {
  name: "external-cesium",
  setup: (build) => {
    // In Specs, when we import files from the source files, we import
    // them from the index.js files. This plugin replaces those imports
    // with the IIFE Cesium.js bundle that's loaded in the browser
    // in SpecRunner.html.
    build.onResolve({ filter: new RegExp(`index\.js$`) }, () => {
      return {
        path: "Cesium",
        namespace: "external-cesium",
      };
    });

    build.onResolve({ filter: /@cesium/ }, () => {
      return {
        path: "Cesium",
        namespace: "external-cesium",
      };
    });

    build.onLoad(
      {
        filter: new RegExp(`^Cesium$`),
        namespace: "external-cesium",
      },
      () => {
        const contents = `module.exports = Cesium`;
        return {
          contents,
        };
      },
    );
  },
};

/** @typedef {{name: string, isNew: boolean, img?: string}} DemoObject */

/**
 * Helper function to copy files.
 *
 * @param {string[]} globs The file globs to be copied.
 * @param {string} destination The path to copy the files to.
 * @param {string} base The base path to omit from the globs when files are copied. Defaults to "".
 * @returns {Promise<NodeJS.ReadWriteStream>} A promise resolving to the stream.
 */
export async function copyFiles(globs, destination, base) {
  const stream = gulp
    .src(globs, { base: base ?? "", encoding: false })
    .pipe(gulp.dest(destination));

  await finished(stream);
  return stream;
}

/**
 * Copy assets from engine.
 *
 * @param {string} destination The path to copy files to.
 * @returns {Promise<void>} A promise that completes when all assets are copied to the destination.
 */
export async function copyEngineAssets(destination) {
  const engineStaticAssets = [
    "packages/engine/Source/**",
    "!packages/engine/Source/**/*.js",
    "!packages/engine/Source/**/*.ts",
    "!packages/engine/Source/**/*.glsl",
    "!packages/engine/Source/**/*.wgsl",
    "!packages/engine/Source/**/*.slang",
    "!packages/engine/Source/**/*.css",
    "!packages/engine/Source/**/*.md",
  ];

  await copyFiles(engineStaticAssets, destination, "packages/engine/Source");

  // Since the CesiumWidget was part of the Widgets folder, the files must be manually
  // copied over to the right directory.

  await copyFiles(
    ["packages/engine/Source/Widget/**", "!packages/engine/Source/Widget/*.js"],
    path.join(destination, "Widgets/CesiumWidget"),
    "packages/engine/Source/Widget",
  );

  if (existsSync("packages/engine/Source/ThirdParty/naga-wasm")) {
    await copyFiles(
      ["packages/engine/Source/ThirdParty/naga-wasm/*.js"],
      path.join(destination, "ThirdParty/naga-wasm"),
      "packages/engine/Source/ThirdParty/naga-wasm",
    );
  }
}

/**
 * Map a build variant name to the directory suffix used by `buildCesium`
 * (`Build/Cesium${suffix}` and `Build/Cesium${suffix}Unminified`).
 *
 * @param {BundleVariant} variant
 */
function variantDirSuffix(variant) {
  if (variant === "webgl-only") {
    return "WebGL";
  }
  if (variant === "webgpu-only") {
    return "WebGPU";
  }
  return "";
}

/**
 * Copy variant-independent build artifacts (Workers, ThirdParty, Widgets,
 * Assets, CSS) from one variant's output directory into another's. Used
 * by the `buildAllVariants` task to avoid rebuilding the same workers /
 * CSS / static assets for every variant — the dual variant builds them
 * once into `Build/Cesium{Unminified}/`, and the other variants pick up
 * the result instead of rerunning bundleWorkers, bundleCSS, etc.
 *
 * The bundle entry files themselves (`index.js`, `Cesium.js`, `index.cjs`,
 * and the `chunks/` directory) are deliberately NOT copied — those are
 * variant-specific and the variant build will have already produced them.
 *
 * Both the unminified and minified output dirs are mirrored.
 *
 * @param {BundleVariant} fromVariant The source variant (typically "dual")
 * @param {BundleVariant} toVariant   The destination variant
 */
export async function copyVariantSharedAssets(fromVariant, toVariant) {
  const fromSuffix = variantDirSuffix(fromVariant);
  const toSuffix = variantDirSuffix(toVariant);

  // Mirror both flavours of the build dir.
  for (const buildSuffix of ["", "Unminified"]) {
    const fromDir = path.join("Build", `Cesium${fromSuffix}${buildSuffix}`);
    const toDir = path.join("Build", `Cesium${toSuffix}${buildSuffix}`);

    if (!existsSync(fromDir)) {
      continue;
    }
    if (!existsSync(toDir)) {
      mkdirp.sync(toDir);
    }

    // Glob everything under fromDir EXCEPT the variant-specific bundle
    // entries. The exclusions cover ESM (index.js + sourcemap), IIFE
    // (Cesium.js + sourcemap), CJS (index.cjs + sourcemap), the split
    // chunks subdir, and the package.json shim that buildCesium writes
    // for CJS interop.
    // The source record is left out too: it names the directory it vouches
    // for, and the variant directory's own build removes it.
    const fromSlash = fromDir.replace(/\\/g, "/");
    const globs = [
      `${fromSlash}/**/*`,
      `!${fromSlash}/${OUTPUT_MANIFEST_FILENAME}`,
      `!${fromSlash}/index.js`,
      `!${fromSlash}/index.js.map`,
      `!${fromSlash}/index.cjs`,
      `!${fromSlash}/index.cjs.map`,
      `!${fromSlash}/Cesium.js`,
      `!${fromSlash}/Cesium.js.map`,
      `!${fromSlash}/chunks/**`,
    ];
    if (toVariant === "webgl-only") {
      globs.push(
        `!${fromSlash}/Shaders/WebGPU/**`,
        `!${fromSlash}/ThirdParty/naga-wasm/**`,
        `!${fromSlash}/Workers/RendererWorker.js`,
        `!${fromSlash}/Workers/*WebGPU*`,
      );
    }

    await copyFiles(globs, toDir, fromDir);
  }
}

/**
 * Copy assets from widgets.
 *
 * @param {string} destination The path to copy files to.
 * @returns {Promise<void>} A promise that completes when all assets are copied to the destination.
 */
export async function copyWidgetsAssets(destination) {
  const widgetsStaticAssets = [
    "packages/widgets/Source/**",
    "!packages/widgets/Source/**/*.js",
    "!packages/widgets/Source/**/*.ts",
    "!packages/widgets/Source/**/*.css",
    "!packages/widgets/Source/**/*.glsl",
    "!packages/widgets/Source/**/*.md",
  ];

  await copyFiles(widgetsStaticAssets, destination, "packages/widgets/Source");
}

/**
 * Bundles spec files for testing in the browser and on the command line with karma.
 * @param {object} options
 * @param {boolean} [options.incremental=false] true if the build should be cached for repeated rebuilds
 * @param {boolean} [options.write=false] true if build output should be written to disk. If false, the files that would have been written as in-memory buffers
 * @returns {Promise<esbuild.BuildResult|esbuild.BuildContext>}
 */
async function bundleCombinedSpecs(options) {
  options = options || {};

  const build = options.incremental ? esbuild.context : esbuild.build;

  return build({
    ...defaultESBuildOptions(),
    entryPoints: [
      "Specs/spec-main.js",
      "Specs/SpecList.js",
      "Specs/karma-main.js",
    ],
    format: "esm",
    sourcemap: true,
    outdir: path.join("Build", "Specs"),
    plugins: [externalResolvePlugin],
    write: options.write,
  });
}

/**
 * Regenerates the ROOT `Specs/SpecList.js` and the shader modules the specs
 * import, rebundles it into `Build/Specs`, and stamps the freshness manifest
 * (C11-132). The narrow counterpart to {@link buildWorkspaceSpecBundle} for
 * the default and `--release` lanes; it does not write the test workers.
 *
 * @param {object} [options]
 * @param {boolean} [options.incremental=false] true if the build should be cached for repeated rebuilds
 * @param {boolean} [options.write=true] true if build output should be written to disk
 * @param {import("./specBundleFreshness.js").SourceSnapshot} [options.snapshot] The
 *   inputs as a freshness check just hashed them; the record is stamped from it.
 */
export async function buildCombinedSpecBundle(options = {}) {
  const write = options.write ?? true;
  const incremental = options.incremental ?? false;
  return runStampedBuild(
    write ? [specRecord("combined")] : [],
    async () => {
      if (write) {
        await regenerateInlinedSources({
          glslMinify: false,
          wgslMinify: false,
          // The combined bundle takes the engine and widgets from the Cesium
          // global through externalResolvePlugin, so it inlines no package
          // barrel and none is regenerated here.
          indexes: [],
        });
      }
      await createCombinedSpecList();
      return bundleCombinedSpecs({
        incremental: incremental,
        write: write,
      });
    },
    { snapshot: options.snapshot, stamp: !incremental },
  );
}

/**
 * Bundles test worker in used specs.
 * @param {object} [options]
 * @param {boolean} [options.incremental=false] true if the build should be cached for repeated rebuilds
 * @param {boolean} [options.write=false] true if build output should be written to disk. If false, the files that would have been written as in-memory buffers
 * @returns {Promise<esbuild.BuildResult|esbuild.BuildContext>}
 */
export async function bundleTestWorkers(options) {
  options = options || {};

  const build = options.incremental ? esbuild.context : esbuild.build;

  const workers = globSync("Specs/TestWorkers/*.js");
  return build({
    ...defaultESBuildOptions(),
    entryPoints: workers,
    format: "esm",
    sourcemap: true,
    outdir: path.join("Build", "Specs", "TestWorkers"),
    external: ["fs", "path", "node:fs", "node:path"],
    write: options.write,
  });
}

/**
 * Bundles the test workers every `gulp test` lane serves into
 * `Build/Specs/TestWorkers` and stamps their record. They import
 * `@cesium/engine`, so the engine shader modules and package barrel are
 * regenerated first. The workspace lanes run it after `buildEngine`.
 *
 * @param {object} [options]
 * @param {import("./specBundleFreshness.js").SourceSnapshot} [options.snapshot] The
 *   inputs as a freshness check just hashed them; the record is stamped from it.
 */
export async function buildTestWorkers(options = {}) {
  return runStampedBuild(
    [testWorkersRecord()],
    async () => {
      await regenerateInlinedSources({
        glslMinify: false,
        wgslMinify: false,
        indexes: ["engine"],
      });
      return bundleTestWorkers({ write: true });
    },
    { snapshot: options.snapshot },
  );
}

/**
 * Creates the index.js for a package.
 *
 * @param {Workspace} workspace The workspace to create the index.js for.
 * @param {object} [options]
 * @param {boolean} [options.write=true] Whether generated files are written.
 * @returns {Promise<string>}
 */
export async function createIndexJs(workspace, options = {}) {
  const write = options.write ?? true;
  const version = await getVersion();
  let contents = `globalThis.CESIUM_VERSION = "${version}";\n`;

  // Iterate over all provided source files for the workspace and export the assignment based on file name.
  const files = await workspaceSources(workspace);
  files.forEach(function (file) {
    file = path.relative(`packages/${workspace}`, file);

    let moduleId = file;
    moduleId = filePathToModuleId(moduleId);

    // Rename shader files, such that ViewportQuadFS.glsl is exported as _shadersViewportQuadFS in JS.

    let assignmentName = path.basename(file, path.extname(file));
    if (moduleId.indexOf(`Source/Shaders/`) === 0) {
      // For WebGPU shaders that collide with WebGL shader names (e.g. FXAA),
      // include the parent directory in the export name to disambiguate.
      if (moduleId.indexOf(`Source/Shaders/WebGPU/`) === 0) {
        const parts = moduleId.split("/");
        const parentDir = parts[parts.length - 2]; // e.g. "PostProcess", "Advanced", etc.
        // Only add parent prefix if it would otherwise collide (i.e., the name
        // is not already unique). We prefix WebGPU sub-directory shaders.
        if (parentDir !== "WebGPU" && parentDir !== "chunks") {
          assignmentName = `_shaders${parentDir}_${assignmentName}`;
        } else {
          assignmentName = `_shaders${assignmentName}`;
        }
      } else {
        assignmentName = `_shaders${assignmentName}`;
      }
    }
    assignmentName = assignmentName.replace(/(\.|-)/g, "_");
    contents += `export { default as ${assignmentName} } from './${moduleId}.js';${EOL}`;
  });

  // Append re-exports for TypeScript-only public API that the file glob
  // above can't pick up (it only matches `.js`).
  //
  // IMPORTANT: we split these into "always-safe" (renderer-type / factory /
  // registry exports, which don't reach into WebGPU source) and "WebGPU-only"
  // (WGSL preprocessor + library). The WebGPU-only re-exports would crash a
  // webgl-only bundle because the alias plugin rewrites their source paths
  // to `emptyModule.js`, which has only a default export — esbuild then
  // can't find the NAMED exports referenced here. They're still safe for
  // the dual and webgpu-only variants, which do include the real WebGPU
  // modules in their graph.
  if (workspace === "engine") {
    contents +=
      `${EOL}// TypeScript-only re-exports — needed by build-variant entry points${EOL}` +
      `export { default as RendererType, setGlobalDefaultRenderer, getGlobalDefaultRenderer, getDefaultRendererType, getRendererAttemptPlan, getSynchronousRendererType, isWebGPUSupported, isValidRendererType } from './Source/Renderer/RendererType.js';${EOL}` +
      `export { default as ContextFactory } from './Source/Renderer/ContextFactory.js';${EOL}` +
      `export { default as GraphicsContext } from './Source/Renderer/GraphicsContext.js';${EOL}` +
      `export { default as ContextRegistry } from './Source/Renderer/ContextRegistry.js';${EOL}` +
      `export { BackendDomain, BackendDomainCapture, BackendDomainScope, BackendKind } from './Source/Renderer/ResourceOwnership/BackendDomain.js';${EOL}` +
      `export { DecodedAssetId, DecodedColorSpace, DecodedComponentType, DecodedGeometryAttribute, DecodedTextureFormat, FeatureTablePayload, FeatureTableProperty, GeometryAttributeSemantic, GeometryPayload, GeometryTopology, ImmutableDecodedBytes, TerrainPayload, TextureMipPayload, TexturePayload } from './Source/Renderer/ResourceOwnership/DecodedPayload.js';${EOL}` +
      `export { RealizationDescriptor, RealizationKind } from './Source/Renderer/ResourceOwnership/RealizationDescriptor.js';${EOL}` +
      `export { RealizationLease } from './Source/Renderer/ResourceOwnership/RealizationLease.js';${EOL}` +
      `export { RealizationEntryState, RealizationIdentity, RealizationShadowCache, StaleBackendDomainError } from './Source/Renderer/ResourceOwnership/RealizationShadowCache.js';${EOL}` +
      `export { RESOURCE_FAMILY_VALUES, isResourceFamily, ResourceFamily, resourceFamilyName } from './Source/Renderer/ResourceOwnership/ResourceFamily.js';${EOL}` +
      `export { NativeCoverageProof, OwnershipDecisionReason, propagateResourceOwnershipToken, RequiredRenderPass, RequiredSceneMode, ResourceCoverageRequirement, ResourceFamilyOwnershipRule, ResourceOwnershipDecision, ResourceOwnershipMode, ResourceOwnershipPolicy, ResourceOwnershipTelemetry, ResourceOwnershipToken } from './Source/Renderer/ResourceOwnership/ResourceOwnershipPolicy.js';${EOL}` +
      `export { ProvisionalEncoderLease, SubmissionSerialAuthority } from './Source/Renderer/ResourceOwnership/SubmissionSerialAuthority.js';${EOL}` +
      // Batch 142 — Slice 5d step 2 multi-light public API.
      // LightTypes.ts defines PointLight / SpotLight / LightCollection /
      // LightType (the `Light` base class is intentionally NOT re-
      // exported under that name — the upstream `Scene/Light.js`
      // already occupies the slot as an abstract type marker). Users
      // construct concrete subclasses (PointLight / SpotLight /
      // DirectionalLight) via `scene.lights.add(...)`. Backend-agnostic
      // so always included regardless of variant.
      `export { LightCollection, PointLight, SpotLight, LightType, RectAreaLight, DiskAreaLight } from './Source/Scene/LightTypes.js';${EOL}` +
      // Weather data ingest public API (Batch 410) — backend-agnostic Scene data.
      `export { WeatherProvider } from './Source/Scene/Weather/WeatherProvider.js';${EOL}` +
      `export { EdrWeatherSource } from './Source/Scene/Weather/EdrWeatherSource.js';${EOL}` +
      `export { SyntheticWeatherSource } from './Source/Scene/Weather/SyntheticWeatherSource.js';${EOL}` +
      `export { MetarWeatherSource } from './Source/Scene/Weather/MetarWeatherSource.js';${EOL}` +
      `export { WcsCoveragesWeatherSource } from './Source/Scene/Weather/WcsCoveragesWeatherSource.js';${EOL}` +
      `export { packWeatherField, packWeatherFieldDetailed, CLOUD_BASE_NORM_METERS } from './Source/Scene/Weather/WeatherTexPacker.js';${EOL}` +
      `export { GLOBAL_WEATHER_BOUNDS } from './Source/Scene/Weather/WeatherTypes.js';${EOL}` +
      // C13-08 — the bounds / coordinate-reference / no-data contract surface.
      `export { PROCEDURAL_NO_DATA_FILL, DEFAULT_WEATHER_GRID_REGISTRATION } from './Source/Scene/Weather/WeatherFieldGrid.js';${EOL}` +
      `export { weatherTexelCenterLonLat } from './Source/Scene/Weather/WeatherMapSeam.js';${EOL}` +
      // Eclipse disc geometry. The file glob above exports only the default
      // (the compute function), which cannot be called without the result
      // factory that allocates its caller-owned storage, nor its result read
      // without the phase enum — so the auto-exported symbol was unusable on
      // its own. Backend-agnostic Core math.
      `export { createEclipseDiscGeometry, EclipseDiscPhase } from './Source/Core/EclipseDiscGeometry.js';${EOL}` +
      `export { computeAtmosphericKnobs, computeAtmosphericEffects, applyAtmosphericConditions } from './Source/Scene/AtmosphericEffects.js';${EOL}` +
      // Phase E (Batch 423) — precipitation-type enum + index↔string mapping.
      `export { PrecipitationType, precipitationTypeToString } from './Source/Scene/AtmosphericEffects.js';${EOL}` +
      // PRECIP-DATA (Batch 444) — data-driven precip helpers: WMO ww→type/intensity
      // mapping, the time-integrated snow-accumulation scalar, and the
      // visibility→particle-density coupling. Backend-agnostic Scene pure functions.
      `export { precipFromWmoCode, updateSnowAccumulation, densityScaleFromVisibility } from './Source/Scene/AtmosphericEffects.js';${EOL}` +
      `export { CesiumServiceWorkerManager, registerCesiumServiceWorker, configureCesiumServiceWorker, getCesiumServiceWorkerStatistics, purgeCesiumServiceWorkerCache, unregisterCesiumServiceWorker } from './Source/Core/CesiumServiceWorkerManager.js';${EOL}` +
      `export { default as YieldScheduler, supportsSchedulerYield, yieldToMainThread, FrameBudgetYielder } from './Source/Core/YieldScheduler.js';${EOL}` +
      `export { default as TileJsonIngestClient, parseJsonPayloadOffThread, loadAndParseTileJson, walkTileHierarchyCooperatively } from './Source/Scene/TileJsonIngestClient.js';${EOL}` +
      `export { default as DataSourceIngestClient, ingestGeoJsonOffThread, ingestCzmlOffThread } from './Source/DataSources/DataSourceIngestClient.js';${EOL}` +
      `export { compileTileStyleToWGSL, updateTileStyleUniforms } from './Source/Scene/Model/TileStyleWGSLCompiler.js';${EOL}` +
      `export { default as FlightDynamicsController, isaAtmosphereAtAltitudeMeters, computeAerodynamicForces, stepFlightDynamicsRk4 } from './Source/Scene/Simulation/FlightDynamicsController.js';${EOL}` +
      `export { default as MaritimeBuoyancyController, MARITIME_FIXED_DT, evaluateAnalyticalOceanSurfaceHeight, computeBuoyancyPontoonForces, createMaritimeWakeEmitter } from './Source/Scene/Simulation/MaritimeBuoyancyController.js';${EOL}` +
      `export { default as VolumetricPlumePrimitive } from './Source/Scene/VolumetricPlumePrimitive.js';${EOL}` +
      `export { default as AmbientProbeVolume } from './Source/Scene/AmbientProbeVolume.js';${EOL}` +
      `export { default as HtmlBillboardCollection } from './Source/Scene/HtmlBillboardCollection.js';${EOL}` +
      `export { default as BiomeVisualPresets, BIOME_VISUAL_PRESETS, getBiomeVisualPreset, applyBiomeVisualPreset, listBiomeVisualPresetIds } from './Source/Scene/BiomeVisualPresets.js';${EOL}` +
      `export { WasmTilesetObbCuller, cullTilesetObbBatchJs } from './Source/Scene/WasmTilesetObbCuller.js';${EOL}` +
      `export { WasmProjectionBridge } from './Source/Scene/WasmProjectionBridge.js';${EOL}` +
      `export { WasmTerrainMeshEncodeBridge } from './Source/Scene/WasmTerrainMeshEncodeBridge.js';${EOL}` +
      `export { QUALITY_PRESETS, QUALITY_PRESET_TABLE, isValidQualityPreset, resolveViewerReverseZForPreset, applySceneQualityPreset } from './Source/Scene/QualityPreset.js';${EOL}` +
      `export { VegetationScatterCollection, VEGETATION_MAX_INSTANCES, VEGETATION_INSTANCE_STRIDE_BYTES, VEGETATION_INSTANCE_FLOATS, computeGeodeticEnuFrame, encodeRteHighLow, evaluateCrysisMainBend } from './Source/Scene/VegetationScatterCollection.js';${EOL}` +
      `export { default as AuroralOvalModel, auroralActivityIndex, AuroralOvalHemisphere } from './Source/Scene/SpaceWeather/AuroralOvalModel.js';${EOL}` +
      `export { VIIRS_NIGHT_PERMISSIVE_SOURCES, extractViirsSkyGlowContributors, packViirsSkyGlowUniformsRTE, evaluateViirsSurfaceEmission } from './Source/Scene/Atmosphere/ViirsBlackMarbleCoupler.js';${EOL}`;
    // NOTE: the WebGPU cluster renderer + lighting re-exports (Slice 5d,
    // Batches 147–150) used to live here in the MAIN index.js, but they
    // reference `Source/Renderer/WebGPU/*` which the webgl-only variant alias
    // plugin rewrites to the empty-module stub — and ESM's static named
    // re-export check then fails the whole webgl-only build ("No matching
    // export in emptyModule.js for WebGPUClusterBoundsRenderer", etc.). They
    // now live in `index-wgsl.js` below (the dual + webgpu-only entry barrels
    // import it; webgl-only deliberately does NOT), exactly like the WGSL
    // preprocessor + WebGL-compat-stub re-exports. (NEW-WEBGL-ONLY-CLUSTER-EXPORT-GATING.)

    // WGSL-adjacent re-exports live in a SEPARATE file (index-wgsl.js)
    // that the webgl-only variant entry barrel deliberately does NOT
    // import. Dual and webgpu-only variants import from here. This is
    // the right home for the WebGL compatibility stub helpers too —
    // they reference files under Source/Renderer/WebGPU/ (the
    // WebGLCompatibilityStub nexus + its per-domain sub-modules)
    // which the webgl-only variant's alias plugin strips to empty
    // stubs. ESM's static named-re-export check would fail if this
    // file were pulled into the webgl-only graph.
    // Emit PRETTIER-STABLE output (NEW-INDEXWGSL-CHURN, Batch 303): this file
    // is tracked + .prettierignore'd, but the commit hook's stash/restore had
    // left the committed copy in prettier's multi-line form while this emitter
    // produced the un-prettified single-line form — so `gulp build` re-dirtied
    // it every time. `prettierExport` reproduces prettier 3.x's exact wrapping
    // (multi-symbol → one symbol per indented line + trailing comma; single
    // symbol → one line; double-quoted module path) so the build output is
    // byte-identical to the committed copy and the churn stops at the source.
    // Keep this in sync with the repo prettier config if the print width changes.
    /**
     * @param {string[]} symbols
     * @param {string} modulePath
     * @returns {string}
     */
    const prettierExport = (symbols, modulePath) => {
      if (symbols.length === 1) {
        return `export { ${symbols[0]} } from "${modulePath}";${EOL}`;
      }
      const body = symbols
        .map((/** @type {string} */ s) => `  ${s},${EOL}`)
        .join("");
      return `export {${EOL}${body}} from "${modulePath}";${EOL}`;
    };
    // Assembled as an array + `.join("")` (not a `+`-chain) so eslint's
    // `prefer-template` rule stays satisfied — `prettierExport()` returns a
    // plain string, and concatenating a template literal with a plain-string
    // function call via `+` trips the rule.
    const wgslContents = [
      `// WebGPU cluster renderer + lighting re-exports (Slice 5d, Batches 147–150).${EOL}`,
      `// They reference Source/Renderer/WebGPU/* which the webgl-only variant strips${EOL}`,
      `// to empty stubs, so they live here (webgl-only does NOT import index-wgsl.js).${EOL}`,
      `// Exposed so the cluster probes + the Clustered Lighting Sandcastle can${EOL}`,
      `// construct + dispatch the renderers standalone. (NEW-WEBGL-ONLY-CLUSTER-EXPORT-GATING.)${EOL}`,
      prettierExport(
        [
          "WebGPUClusterBoundsRenderer",
          "CLUSTER_TILE_COUNT_X",
          "CLUSTER_TILE_COUNT_Y",
          "CLUSTER_SLICE_COUNT_Z",
          "CLUSTER_TOTAL_COUNT",
          "CLUSTER_BOUNDS_STORAGE_BYTES",
        ],
        "./Source/Renderer/WebGPU/WebGPUClusterBoundsRenderer.js",
      ),
      prettierExport(
        [
          "WebGPUClusterAssignRenderer",
          "CLUSTER_MAX_LIGHTS",
          "CLUSTER_MAX_LIGHTS_PER_CLUSTER",
          "CLUSTER_LIGHT_STORAGE_BYTES",
          "CLUSTER_LIGHT_COUNT_STORAGE_BYTES",
          "CLUSTER_LIGHT_INDICES_STORAGE_BYTES",
        ],
        "./Source/Renderer/WebGPU/WebGPUClusterAssignRenderer.js",
      ),
      prettierExport(
        ["WebGPUClusterDebugRenderer"],
        "./Source/Renderer/WebGPU/WebGPUClusterDebugRenderer.js",
      ),
      prettierExport(
        ["WebGPUClusteredLightingDispatcher"],
        "./Source/Renderer/WebGPU/WebGPUClusteredLightingDispatcher.js",
      ),
      `${EOL}// TypeScript-only WGSL preprocessor exports — for wgsl-import-test.html${EOL}`,
      prettierExport(
        ["WGSLShaderPreprocessor", "WGSLShaderLibrary"],
        "./Source/Renderer/WebGPU/WGSLShaderPreprocessor.js",
      ),
      prettierExport(
        ["createDefaultWGSLLibrary", "WGSLBuiltinChunks"],
        "./Source/Renderer/WebGPU/WGSLBuiltins.js",
      ),
      // WebGL compatibility stub helpers — apps on the dual or
      // webgpu-only variant can register a shader translator
      // (naga-wasm adapter, etc.) and build pipelines from tracked
      // gl.* state without reaching into the WebGPU renderer's
      // private directory structure.
      `${EOL}// WebGL compatibility stub — translator registry + pipeline extractor${EOL}`,
      prettierExport(
        [
          "registerShaderTranslator",
          "getActiveShaderTranslator",
          "subscribeToShaderTranslatorChange",
          "registerShaderPreprocessor",
          "getActiveShaderPreprocessor",
          "parseNagaReflection",
          "buildBindGroupLayoutDescriptors",
          "buildBindGroupLayoutsFromProgram",
          "WGSLPassthroughTranslator",
          "NotSupportedTranslator",
          "NagaShaderTranslator",
          "nagaTranspileGLSL",
          "isNagaReady",
          "isNagaUnavailable",
          "extractPipelineStateFromStub",
          "extractRenderPassStateFromStub",
          "applyStubVariantToBuilder",
          "getCompiledShaderForProgram",
        ],
        "./Source/Renderer/WebGPU/WebGLCompatibilityStub.js",
      ),
      prettierExport(
        ["WebGPUTwoPhaseOcclusionDispatcher"],
        "./Source/Renderer/WebGPU/WebGPUTwoPhaseOcclusionDispatcher.js",
      ),
      prettierExport(
        ["WebGPURadixSortDispatcher"],
        "./Source/Renderer/WebGPU/WebGPURadixSortDispatcher.js",
      ),
      prettierExport(
        ["WebGPUModelDeformDispatcher"],
        "./Source/Renderer/WebGPU/WebGPUModelDeformDispatcher.js",
      ),
      prettierExport(
        ["WebGPUParticleComputeDispatcher"],
        "./Source/Renderer/WebGPU/WebGPUParticleComputeDispatcher.js",
      ),
      prettierExport(
        ["WebGPUPointCloudSplatDispatcher"],
        "./Source/Renderer/WebGPU/WebGPUPointCloudSplatDispatcher.js",
      ),
    ].join("");
    if (write) {
      await writeFile(`packages/${workspace}/index-wgsl.js`, wgslContents, {
        encoding: "utf-8",
      });
    }
  }

  if (write) {
    await writeFile(`packages/${workspace}/index.js`, contents, {
      encoding: "utf-8",
    });
  }

  return contents;
}

/**
 * Creates a single entry point file by importing all individual spec files.
 * @param {string[]} files The individual spec files.
 * @param {Workspace} workspace The workspace.
 * @param {string} outputPath The path the file is written to.
 * @returns {Promise<string>}
 */
async function createSpecListForWorkspace(files, workspace, outputPath) {
  let contents = "";
  files.forEach(function (file) {
    contents += `import './${filePathToModuleId(file).replace(
      `packages/${workspace}/Specs/`,
      "",
    )}.js';\n`;
  });

  await writeFile(outputPath, contents, {
    encoding: "utf-8",
  });

  return contents;
}

/**
 * Bundles CSS files.
 *
 * @param {object} options
 * @param {string[]} options.filePaths The file paths to bundle.
 * @param {boolean} [options.sourcemap]
 * @param {boolean} [options.minify]
 * @param {string} options.outdir The output directory.
 * @param {string} options.outbase The
 */
async function bundleCSS(options) {
  await esbuild.build({
    ...defaultESBuildOptions(),
    entryPoints: globSync(options.filePaths),
    loader: {
      ".gif": "text",
      ".png": "text",
    },
    sourcemap: options.sourcemap,
    minify: options.minify,
    outdir: options.outdir,
    outbase: options.outbase,
  });
}

/** The state file the engine build's shader generators share. */
const ENGINE_SHADER_STATE = "packages/engine/Build/minifyShaders.state";

/**
 * Regenerates every generated file a build's bytes inline: all the GLSL and
 * WGSL shader modules (forced, so no module is kept on the strength of its
 * mtime), in the flavour the build serves, and the package index barrels
 * named. A build that stamps a record calls it inside the build it hands
 * `runStampedBuild`, so after the snapshot: a source edited before that point
 * is both hashed and regenerated, and one edited after it leaves the record
 * stale.
 *
 * @param {object} options
 * @param {boolean} options.glslMinify
 * @param {boolean} options.wgslMinify
 * @param {Workspace[]} options.indexes
 */
async function regenerateInlinedSources(options) {
  await glslToJavaScript(options.glslMinify, ENGINE_SHADER_STATE, "engine", {
    force: true,
  });
  await wgslToJavaScript(options.wgslMinify, ENGINE_SHADER_STATE, "engine", {
    force: true,
  });
  for (const workspace of options.indexes) {
    await createIndexJs(workspace);
  }
}

/**
 * Builds the engine workspace: its index bundles, the engine workers and the
 * engine spec bundle. A build that writes stamps the engine workers' record
 * and the engine spec record.
 *
 * @param {object} options
 * @param {boolean} [options.incremental=false] True if builds should be generated incrementally.
 * @param {boolean} [options.minify=false] True if bundles should be minified.
 * @param {boolean} [options.removePragmas=false] True if the workers should have debug pragmas stripped out.
 * @param {boolean} [options.write=true] True if bundles generated are written to files instead of in-memory buffers.
 * @param {import("./specBundleFreshness.js").SourceSnapshot} [options.snapshot] The
 *   inputs as a freshness check just hashed them; the records are stamped from it.
 * @returns {Promise<import("./build-utilities.js").CesiumBundles>} An incremental
 *   build's contexts: `esm` for `index.js`, `wgsl` for `index-wgsl.js`.
 */
export const buildEngine = async (options) => {
  options = options || {};

  const incremental = options.incremental ?? false;
  const minify = options.minify ?? false;
  const write = options.write ?? true;

  return runStampedBuild(
    write
      ? [
          engineWorkersRecord({
            minify,
            removePragmas: options.removePragmas,
          }),
          specRecord("engine"),
        ]
      : [],
    () => buildEngineOutputs(options, { incremental, minify, write }),
    { snapshot: options.snapshot, stamp: !incremental },
  );
};

/**
 * @param {object} options The options `buildEngine` was given.
 * @param {{incremental: boolean, minify: boolean, write: boolean}} resolved
 */
async function buildEngineOutputs(options, { incremental, minify, write }) {
  // Create Build folder to place build artifacts.
  mkdirp.sync("packages/engine/Build");

  // Convert GLSL and WGSL files to JavaScript modules, then create index.js.
  await regenerateInlinedSources({
    glslMinify: minify,
    wgslMinify: minify,
    indexes: ["engine"],
  });

  const outputDirectory = path.join(
    `packages/engine/Build`,
    `${!minify ? "Unminified" : "Minified"}`,
  );

  const contexts = await bundleIndexJs({
    minify: minify,
    incremental: incremental,
    sourcemap: true,
    removePragmas: false,
    outputDirectory,
    write: write,
    entryPoint: `packages/engine/index.js`,
  });

  // Also emit a browser-loadable `index-wgsl.js` ESM bundle. The combined
  // Cesium barrel (createCesiumJs / Source/Cesium.js) re-exports the
  // variant-gated WebGPU cluster + WGSL symbols via `@cesium/engine/index-wgsl.js`
  // (they can't be flattened to the bare package — the webgl-only variant strips
  // them). Sandcastle loads Source/Cesium.js raw with an import map, so that deep
  // specifier needs a real file to resolve to. The file imports the engine's
  // modules by relative path, so this bundle holds its own copies of them.
  const { esm: wgsl } = await bundleIndexJs({
    minify: minify,
    incremental: incremental,
    sourcemap: true,
    removePragmas: false,
    outputDirectory,
    write: write,
    entryPoint: `packages/engine/index-wgsl.js`,
    outFileName: "index-wgsl.js",
  });

  // Build workers.
  await bundleWorkers({
    ...options,
    iife: false,
    path: "packages/engine/Build",
  });

  // Create SpecList.js
  await bundleWorkspaceSpecs("engine", { incremental, write });

  return { ...contexts, wgsl };
}

/**
 * Regenerates a workspace's `SpecList.js`, with the shader modules and package
 * barrels its specs import, rebundles it into the directory Karma serves, and
 * stamps the freshness manifest that certifies which sources the served bundle
 * was built from (C11-132).
 *
 * Deliberately narrow: the spec bundle is a much smaller artifact than the
 * workspace build, so the freshness handshake can refresh it without dragging
 * in a full workspace rebuild.
 *
 * @param {Workspace} workspace The workspace to rebundle specs for.
 * @param {object} [options]
 * @param {boolean} [options.incremental=false] True if builds should be generated incrementally.
 * @param {boolean} [options.write=true] True if bundles generated are written to files.
 * @param {import("./specBundleFreshness.js").SourceSnapshot} [options.snapshot] The
 *   inputs as a freshness check just hashed them; the record is stamped from it.
 */
export async function buildWorkspaceSpecBundle(workspace, options = {}) {
  const incremental = options.incremental ?? false;
  const write = options.write ?? true;
  return runStampedBuild(
    write ? [specRecord(workspace)] : [],
    async () => {
      if (write) {
        await regenerateInlinedSources({
          glslMinify: false,
          wgslMinify: false,
          indexes: workspace === "widgets" ? ["engine", "widgets"] : ["engine"],
        });
      }
      return bundleWorkspaceSpecs(workspace, { incremental, write });
    },
    { snapshot: options.snapshot, stamp: !incremental },
  );
}

/** @type {Record<Workspace, string[]>} */
const workspaceSpecFiles = {
  core: ["packages/core/Specs/*Spec.js"],
  gltf: ["packages/gltf/Specs/*Spec.js"],
  engine: ["packages/engine/Specs/**/*Spec.js"],
  widgets: ["packages/widgets/Specs/**/*Spec.js"],
};

/**
 * Writes a workspace's `SpecList.js` and bundles it. It stamps nothing: the
 * build that calls it owns the record.
 *
 * @param {Workspace} workspace
 * @param {{incremental: boolean, write: boolean}} options
 */
async function bundleWorkspaceSpecs(workspace, { incremental, write }) {
  const specFiles = (await globby(workspaceSpecFiles[workspace])).sort();
  const specListFile = path.join(`packages/${workspace}/Specs`, "SpecList.js");
  await createSpecListForWorkspace(specFiles, workspace, specListFile);

  return bundleSpecs({
    incremental: incremental,
    outbase: `packages/${workspace}/Specs`,
    outdir: `packages/${workspace}/Build/Specs`,
    specListFile: specListFile,
    specMain: `packages/${workspace}/Specs/spec-main.js`,
    karmaMain: `packages/${workspace}/Specs/karma-main.js`,
    write: write,
  });
}

/**
 * Builds the widgets workspace: its index bundle and the widgets spec bundle,
 * whose record a build that writes stamps. It never writes, and so never
 * vouches for, the engine workers the widgets lane serves.
 *
 * @param {object} options
 * @param {boolean} [options.incremental=false] True if builds should be generated incrementally.
 * @param {boolean} [options.minify=false] True if bundles should be minified.
 * @param {boolean} [options.write=true] True if bundles generated are written to files instead of in-memory buffers.
 * @param {import("./specBundleFreshness.js").SourceSnapshot} [options.snapshot] The
 *   inputs as a freshness check just hashed them; the record is stamped from it.
 */
export const buildWidgets = async (options) => {
  options = options || {};

  const incremental = options.incremental ?? false;
  const minify = options.minify ?? false;
  const write = options.write ?? true;

  return runStampedBuild(
    write ? [specRecord("widgets")] : [],
    () => buildWidgetsOutputs({ incremental, minify, write }),
    { snapshot: options.snapshot, stamp: !incremental },
  );
};

/**
 * @param {{incremental: boolean, minify: boolean, write: boolean}} resolved
 */
async function buildWidgetsOutputs({ incremental, minify, write }) {
  // Generate Build folder to place build artifacts.
  mkdirp.sync("packages/widgets/Build");

  // The widgets spec bundle inlines the engine, its shader modules included.
  if (write) {
    await regenerateInlinedSources({
      glslMinify: minify,
      wgslMinify: minify,
      indexes: ["engine"],
    });
  }

  // Create index.js
  await createIndexJs("widgets");

  const contexts = await bundleIndexJs({
    minify: minify,
    incremental: incremental,
    sourcemap: true,
    removePragmas: false,
    outputDirectory: path.join(
      `packages/widgets/Build`,
      `${!minify ? "Unminified" : "Minified"}`,
    ),
    write: write,
    entryPoint: `packages/widgets/index.js`,
  });

  // Create SpecList.js
  await bundleWorkspaceSpecs("widgets", { incremental, write });

  return contexts;
}

/**
 * Q-95 — prepares `outputDirectory` for a `buildCesium` rebuild: wipes it
 * up front when `clean` is true (today's default — every existing caller:
 * `build`, `buildRelease`, `buildAllVariants`, `buildWatch`), or merely
 * ensures it exists when `clean` is false, leaving whatever is already
 * there for the steps that follow to overwrite as each one succeeds.
 *
 * `gulp test`'s combined lane passes `clean: false` because a build that
 * throws partway through (e.g. `bundleCesiumJs`, on a barrel that
 * disagrees with a freshly-regenerated `Source/Cesium.js`) used to leave
 * `outputDirectory` with no `Cesium.js`/`index.js`/`index.js.map` at all —
 * even though the CSS/workers steps that ran earlier in the SAME call had
 * already repopulated `ThirdParty/`, `Widgets/`, `Workers/` into the
 * directory this function had just wiped — so a failed test build left the
 * tree unservable rather than merely red.
 *
 * Kept as small, pure filesystem logic — no esbuild, no network — so it is
 * unit-testable without invoking a real build
 * (`scripts/__tests__/prepareCesiumOutputDirectory.spec.mjs`).
 *
 * @param {string} outputDirectory
 * @param {boolean} clean
 */
export function prepareCesiumOutputDirectory(outputDirectory, clean) {
  if (clean) {
    rimraf.sync(outputDirectory);
  } else {
    mkdirp.sync(outputDirectory);
  }
}

/**
 * The directory `buildCesium` writes. Each variant gets its own output
 * directory under Build/, so the bundles can coexist and be compared
 * side-by-side. The historical `Build/Cesium` / `Build/CesiumUnminified` paths
 * are reserved for the dual (default) variant so existing tooling and
 * downstream consumers don't break.
 *
 * @param {{outputDirectory?: string}} options
 * @param {BundleVariant} variant
 * @param {boolean} minify
 * @returns {string}
 */
function cesiumOutputDirectory(options, variant, minify) {
  const variantDirSuffix =
    variant === "webgl-only"
      ? "WebGL"
      : variant === "webgpu-only"
        ? "WebGPU"
        : "";
  return (
    options.outputDirectory ??
    path.join(
      "Build",
      `Cesium${variantDirSuffix}${!minify ? "Unminified" : ""}`,
    )
  );
}

/**
 * The records of what a `buildCesium` call writes. The output directory's
 * record vouches for the Cesium.js a test lane serves and everything copied
 * beside it, so only an IIFE build that also writes the shared assets stamps
 * it; any other build that writes into the directory removes it. The combined
 * spec bundle and the test workers are written with the shared assets. An
 * incremental call (`startCesiumWatchBuild`) removes them all, and so does
 * every rebuild of its watch; an in-memory call touches nothing.
 *
 * @param {object} resolved
 * @param {string} resolved.outputDirectory
 * @param {BundleVariant} resolved.variant
 * @param {boolean} resolved.minify
 * @param {boolean} resolved.removePragmas
 * @param {boolean} resolved.iife
 * @param {boolean} resolved.skipSharedAssets
 * @param {boolean} resolved.write
 * @returns {import("./specBundleFreshness.js").RecordDescriptor[]}
 */
function cesiumBuildRecords({
  outputDirectory,
  variant,
  minify,
  removePragmas,
  iife,
  skipSharedAssets,
  write,
}) {
  if (!write) {
    return [];
  }
  const output = outputRecord(outputDirectory, {
    variant,
    minify,
    removePragmas,
  });
  return [
    iife && !skipSharedAssets ? output : { ...output, stamp: false },
    ...(skipSharedAssets ? [] : [specRecord("combined"), testWorkersRecord()]),
  ];
}

/**
 * @param {Workspace} workspace The workspace directory name, e.g. "engine".
 * @returns {string[]} CSS file globs for the workspace.
 */
function cssGlobsFor(workspace) {
  return [`packages/${workspace}/Source/**/*.css`];
}

/**
 * Build CesiumJS.
 *
 * @param {object} options
 * @param {boolean} [options.development=true] True if build is targeted for development.
 * @param {boolean} [options.iife=true] True if IIFE bundle should be generated.
 * @param {boolean} [options.incremental=true] True if builds should be generated incrementally.
 * @param {boolean} [options.minify=false] True if bundles should be minified.
 * @param {boolean} [options.node=true] True if CommonJS bundle should be generated.
 * @param {string} [options.outputDirectory] The directory where the output should go.
 * @param {boolean} [options.removePragmas=false] True if debug pragmas should be removed.
 * @param {boolean} [options.sourcemap=true] True if sourcemap should be included in the generated bundles.
 * @param {boolean} [options.write=true] True if bundles generated are written to files instead of in-memory buffers.
 * @param {BundleVariant} [options.variant="dual"] Which backend variant to bundle.
 * @param {boolean} [options.skipSharedAssets=false] When true, skips workers/CSS/specs/static-asset rebuilds — used by `buildAllVariants` after the dual variant has populated the shared output dirs.
 * @param {boolean} [options.externalWorkers=false] When true, build IIFE Cesium.js without inline embedded workers so workers load dynamically.
 * @param {boolean} [options.metafile=false] When true, esbuild emits `metafile.json` next to the ESM bundle for use with `scripts/analyzeBuild.js`.
 * @param {boolean} [options.clean=true] True to delete `outputDirectory` before rebuilding into it. Q-95 — pass `false` to keep the previous successful build's files (and therefore a servable bundle) on disk if this call throws before it finishes writing a replacement; every step that produces output still overwrites same-named files on success, so a clean rebuild still picks up newly added files. The only cost of `false` is that output for a REMOVED source file can linger until the next `clean: true` build.
 * @param {boolean} [options.glslMinify=false] The flavour the GLSL shader modules are regenerated in: the one the task's engine build chose (`gulp build --minify` passes true; the release and variant tasks keep unminified GLSL).
 * @param {import("./specBundleFreshness.js").SourceSnapshot} [options.snapshot] The
 *   inputs as a freshness check just hashed them; the records are stamped from it.
 * @returns {Promise<FullCesiumBundles>}
 */
export async function buildCesium(options) {
  const development = options.development ?? true;
  /** @type {BundleVariant} */
  const variant = options.variant ?? "dual";
  // The non-dual variants exist to feed tree-shaking-aware bundlers
  // IIFE / global-namespace bundle is built for every variant by
  // default because CDN consumers that use `<script src=...>`
  // benefit from the variant-specific tree-shaking (e.g.
  // `CesiumWebGPU.js` skips GLSL shaders). Caller can still force
  // it off explicitly if producing ESM-only distributions.
  const iife = options.iife ?? true;
  const incremental = options.incremental ?? false;
  const minify = options.minify ?? false;
  const node = options.node ?? true;
  const removePragmas = options.removePragmas ?? false;
  const sourcemap = options.sourcemap ?? true;
  const write = options.write ?? true;
  // When `buildAllVariants` runs the dual variant first, the variant-
  // independent steps (CSS bundle, workers, specs, static assets) are
  // already on disk under `Build/Cesium{Unminified}/`. Subsequent
  // variant builds set this flag so they only do the work that DEPENDS
  // on the variant — namely the consolidated JS bundle — and the
  // gulp task copies the shared output dirs after.
  const skipSharedAssets = options.skipSharedAssets ?? false;
  const externalWorkers = options.externalWorkers ?? false;
  const clean = options.clean ?? true;
  const glslMinify = options.glslMinify ?? false;

  const outputDirectory = cesiumOutputDirectory(options, variant, minify);
  const records = cesiumBuildRecords({
    outputDirectory,
    variant,
    minify,
    removePragmas,
    iife,
    skipSharedAssets,
    write,
  });

  return runStampedBuild(
    records,
    () =>
      buildCesiumOutputs({
        development,
        variant,
        iife,
        incremental,
        minify,
        node,
        removePragmas,
        sourcemap,
        write,
        skipSharedAssets,
        externalWorkers,
        clean,
        glslMinify,
        outputDirectory,
        metafile: options.metafile,
      }),
    { snapshot: options.snapshot, stamp: !incremental },
  );
}

/**
 * @typedef {object} CesiumWatchBuild
 * @property {() => Promise<void>} rebuildGlsl Regenerates the GLSL shader
 *   modules and rebuilds the Cesium bundles.
 * @property {() => Promise<void>} rebuildWgsl Regenerates the WGSL shader
 *   modules and rebuilds the Cesium bundles.
 * @property {() => Promise<void>} rebuildSources Rebuilds the Cesium bundles
 *   and the workers of the output directory.
 * @property {() => Promise<void>} rebuildSpecList Regenerates the combined
 *   spec list and rebuilds the combined spec bundle.
 * @property {() => Promise<void>} rebuildSpecs Rebuilds the combined spec
 *   bundle.
 * @property {() => Promise<void>} dispose Frees every build context.
 */

/**
 * Starts the incremental build `gulp buildWatch` keeps alive, and returns the
 * rebuild it runs for each kind of change. The incremental `buildCesium`
 * removes the records of what it writes (the output directory, the combined
 * spec bundle and the test workers) and stamps none, and every rebuild removes
 * the same records again before it writes: a build that stamps while the
 * watch is alive vouches only for bytes the watch has not rewritten since.
 *
 * @param {object} [options]
 * @param {boolean} [options.minify=false] True if bundles should be minified.
 * @param {boolean} [options.removePragmas=false] True if debug pragmas should be removed.
 * @param {boolean} [options.sourcemap=true] True if sourcemap should be included in the generated bundles.
 * @returns {Promise<CesiumWatchBuild>}
 */
export async function startCesiumWatchBuild(options = {}) {
  const minify = options.minify ?? false;
  const removePragmas = options.removePragmas ?? false;
  const sourcemap = options.sourcemap ?? true;
  /** @type {BundleVariant} */
  const variant = "dual";
  const outputDirectory = cesiumOutputDirectory({}, variant, minify);
  const records = cesiumBuildRecords({
    outputDirectory,
    variant,
    minify,
    removePragmas,
    iife: true,
    skipSharedAssets: false,
    write: true,
  });

  const bundles = await buildCesium({
    outputDirectory,
    minify,
    removePragmas,
    sourcemap,
    incremental: true,
    glslMinify: minify,
  });
  const esm = /** @type {esbuild.BuildContext} */ (bundles.esm);
  const iife = /** @type {esbuild.BuildContext|undefined} */ (bundles.iife);
  const cjs = /** @type {esbuild.BuildContext|undefined} */ (bundles.node);
  const specs = /** @type {esbuild.BuildContext} */ (bundles.specs);

  /**
   * Every rewrite removes the records of what the watch writes before it
   * writes, and stamps none.
   *
   * @param {() => Promise<void>} body
   * @returns {() => Promise<void>}
   */
  const rewrite = (body) => () =>
    runStampedBuild(records, body, { stamp: false });

  const rebuildBundles = async () => {
    await esm.rebuild();
    if (iife) {
      await iife.rebuild();
    }
    if (cjs) {
      await cjs.rebuild();
    }
  };

  // The five rebuilds, one body each. `rewrite` wraps every entry of this
  // table below, in one place.
  /** @type {Record<keyof Omit<CesiumWatchBuild, "dispose">, () => Promise<void>>} */
  const rebuilds = {
    rebuildGlsl: async () => {
      await glslToJavaScript(minify, "Build/minifyShaders.state", "engine");
      await rebuildBundles();
    },
    rebuildWgsl: async () => {
      await wgslToJavaScript(minify, "Build/minifyShaders.state", "engine");
      await rebuildBundles();
    },
    rebuildSources: async () => {
      await rebuildBundles();
      await bundleWorkers({
        minify,
        path: outputDirectory,
        removePragmas,
        sourcemap,
      });
    },
    rebuildSpecList: async () => {
      await createCombinedSpecList();
      await specs.rebuild();
    },
    rebuildSpecs: async () => {
      await specs.rebuild();
    },
  };

  return {
    .../** @type {Omit<CesiumWatchBuild, "dispose">} */ (
      Object.fromEntries(
        Object.entries(rebuilds).map(([name, body]) => [name, rewrite(body)]),
      )
    ),
    dispose: async () => {
      for (const value of Object.values(bundles)) {
        const context =
          /** @type {{dispose?: () => Promise<void>}|null|undefined} */ (value);
        if (context && typeof context.dispose === "function") {
          await context.dispose();
        }
      }
    },
  };
}

/**
 * The writes of `buildCesium`, which owns their records.
 *
 * @param {object} resolved The options `buildCesium` resolved.
 * @param {boolean} resolved.development
 * @param {BundleVariant} resolved.variant
 * @param {boolean} resolved.iife
 * @param {boolean} resolved.incremental
 * @param {boolean} resolved.minify
 * @param {boolean} resolved.node
 * @param {boolean} resolved.removePragmas
 * @param {boolean} resolved.sourcemap
 * @param {boolean} resolved.write
 * @param {boolean} resolved.skipSharedAssets
 * @param {boolean} [resolved.externalWorkers]
 * @param {boolean} resolved.clean
 * @param {boolean} resolved.glslMinify
 * @param {string} resolved.outputDirectory
 * @param {boolean} [resolved.metafile]
 */
async function buildCesiumOutputs({
  development,
  variant,
  iife,
  incremental,
  minify,
  node,
  removePragmas,
  sourcemap,
  write,
  skipSharedAssets,
  externalWorkers,
  clean,
  glslMinify,
  outputDirectory,
  metafile,
}) {
  // Generate Build folder to place build artifacts.
  mkdirp.sync("Build");

  if (write && !incremental) {
    await regenerateInlinedSources({
      glslMinify,
      wgslMinify: minify,
      indexes: ["engine", "widgets"],
    });
  } else {
    await wgslToJavaScript(
      minify,
      "packages/engine/Build/minifyWgslBundle.state",
      "engine",
    );
  }

  prepareCesiumOutputDirectory(outputDirectory, clean);

  await writeFile(
    "Build/package.json",
    JSON.stringify({
      type: "commonjs",
    }),
    "utf8",
  );

  // Create the variant-specific entry barrel under Source/. The dual
  // variant continues to write `Source/Cesium.js`; the others write
  // sibling files (CesiumWebGLOnly.js / CesiumWebGPUOnly.js).
  await createCesiumJs(variant);

  // Create SpecList.js — variant-independent.
  if (!skipSharedAssets) {
    await createCombinedSpecList();

    // Bundle ThirdParty files.
    await bundleCSS({
      filePaths: [
        "packages/engine/Source/ThirdParty/google-earth-dbroot-parser.js",
      ],
      minify: minify,
      sourcemap: sourcemap,
      outdir: outputDirectory,
      outbase: "packages/engine/Source",
    });

    // Bundle CSS files.
    await bundleCSS({
      filePaths: cssGlobsFor("engine"),
      outdir: path.join(outputDirectory, "Widgets/CesiumWidget"),
      outbase: "packages/engine/Source/Widget",
    });
    await bundleCSS({
      filePaths: cssGlobsFor("widgets"),
      outdir: path.join(outputDirectory, "Widgets"),
      outbase: "packages/widgets/Source",
    });
  }

  // Workers are also variant-independent — the WGSL/GLSL split has no
  // bearing on terrain workers, polygon tessellation, etc.
  // `bundleWorkers` returns either a build context, a build result, or
  // void (the void path is the IIFE branch which writes the inline
  // worker file directly), so we use `any` rather than re-deriving the
  // union here.
  /** @type {any} */
  let workersContext = null;
  if (!skipSharedAssets) {
    workersContext = await bundleWorkers({
      iife: false,
      minify: minify,
      sourcemap: sourcemap,
      path: outputDirectory,
      removePragmas: removePragmas,
      incremental: incremental,
      write: write,
    });
  }

  // Generate bundles. The variant flows through bundleCesiumJs so the
  // alias plugin can rewrite backend-specific imports to empty stubs.
  // Code splitting is enabled for release builds (minify=true) and
  // variant builds (non-dual), but NOT for dev builds (npm run restart)
  // because the dev server can't serve the chunk sub-directory.
  const useSplitting = !development || variant !== "dual";
  const contexts = await bundleCesiumJs({
    minify: minify,
    iife: iife,
    externalWorkers: externalWorkers,
    incremental: incremental,
    sourcemap: sourcemap,
    removePragmas: removePragmas,
    path: outputDirectory,
    node: node,
    write: write,
    variant: variant,
    entryPoint: entryFileForVariant(variant),
    metafile: metafile,
    splitting: useSplitting,
  });

  /** @type {esbuild.BuildResult | esbuild.BuildContext | null} */
  let specsContext = null;
  /** @type {esbuild.BuildResult | esbuild.BuildContext | null} */
  let testWorkersContext = null;

  if (!skipSharedAssets) {
    // Generate Specs bundle.
    specsContext = await bundleCombinedSpecs({
      incremental: incremental,
      write: write,
    });

    testWorkersContext = await bundleTestWorkers({
      incremental: incremental,
      write: write,
    });

    // Copy static assets to the Build folder.

    await copyEngineAssets(outputDirectory);
    await copyWidgetsAssets(path.join(outputDirectory, "Widgets"));

    // Copy static assets to Source folder. These targets are
    // truly variant-independent (`Source/`, not `Build/`) so they only
    // need to run once across the whole multi-variant pipeline.

    await copyEngineAssets("Source");
    await copyFiles(
      ["packages/engine/Source/ThirdParty/**/*.js"],
      "Source/ThirdParty",
      "packages/engine/Source/ThirdParty",
    );

    await copyWidgetsAssets("Source/Widgets");
    await copyFiles(
      ["packages/widgets/Source/**/*.css"],
      "Source/Widgets",
      "packages/widgets/Source",
    );

    // WORKAROUND:
    // Since CesiumWidget was originally part of the Widgets folder, we need
    // to fix up any references to it when we put it back in the Widgets
    // folder, as expected by the combined CesiumJS structure.
    const widgetsCssBuffer = await readFile("Source/Widgets/widgets.css");
    const widgetsCssContents = widgetsCssBuffer
      .toString()
      .replace("../../engine/Source/Widget", "./CesiumWidget");
    await writeFile("Source/Widgets/widgets.css", widgetsCssContents);

    const lighterCssBuffer = await readFile("Source/Widgets/lighter.css");
    const lighterCssContents = lighterCssBuffer
      .toString()
      .replace("../../engine/Source/Widget", "./CesiumWidget");
    await writeFile("Source/Widgets/lighter.css", lighterCssContents);
  }

  return {
    esm: contexts.esm,
    iife: contexts.iife,
    iifeWorkers: contexts.iifeWorkers,
    node: contexts.node,
    specs: specsContext,
    workers: workersContext,
    testWorkers: testWorkersContext,
  };
}
