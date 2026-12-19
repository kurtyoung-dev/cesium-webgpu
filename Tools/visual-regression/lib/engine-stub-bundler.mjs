// engine-stub-bundler.mjs — bundles one engine module with a named allowlist
// of real dependencies and a Proxy stub for everything else, so a spec can
// drive real engine code in Node without a browser, a device or a build.
//
// @purpose Bundles an engine entry module through esbuild with a named allowlist kept real and every other import stubbed, so specs can execute real engine code under fakes.
// @status ACTIVE
//
// The stub is an ES module exporting a Proxy per binding its importer asked
// for. A CommonJS proxy is not usable: esbuild's interop materialises a
// namespace by copying the module's OWN property names, and a Proxy has none,
// so every named import would arrive undefined.
//
// Five specs import this file. Three use `bundle`:
// `globe-cold-start-readiness.spec.mjs` and `globe-pipeline-prewarm.spec.mjs`,
// and for those two sharing keeps their stubbing identical - both build real
// pipeline-cache keys, and a divergence in what each stubs would leave one
// spec asserting a key shape the other, and the runtime, does not produce.
// `translucent-cull-render-pass-bracket.spec.mjs` also calls `bundle`, but on
// a different entry (`WebGPUSceneRenderer.ts`, `real: []`) for an unrelated
// assertion (render-pass ordering, not pipeline-cache keys), so it has no
// stubbing-identity constraint with the other two. The other two importers,
// `webgpu-pick-emission-counters.spec.mjs` and `mutate-or-fail.spec.mjs`,
// import only `mutateOrFail` - the latter is `mutateOrFail`'s own fast,
// dedicated contract proof, kept separate from every `bundle`-driven spec so
// verifying it never pays for an esbuild pass.
// Sharing does not unify module graphs: each `bundle` call on a different
// entry source yields its own copy of the engine modules, so a key from one
// spec is never comparable with a key from the other. A spec that needs its
// warm and its request to share one module cache gets that by bundling both
// through a single entry, not from this file.
//
// A host that was split into companion modules (`SPLIT_COMPANIONS`) keeps its
// companions real whenever the host itself is real, as the entry or through
// `real`, so code that moved out of the host is still the code under test.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CORE_PKG_DIR = resolve(REPO_ROOT, "packages/core");
const CORE_SOURCE_DIR = resolve(CORE_PKG_DIR, "Source");
const GLTF_PKG_DIR = resolve(REPO_ROOT, "packages/gltf");
const GLTF_SOURCE_DIR = resolve(GLTF_PKG_DIR, "Source");

function normalizePathPrefix(p) {
  const s = resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function loadPackageExports(pkgDir) {
  const indexText = readFileSync(resolve(pkgDir, "index.js"), "utf8");
  const map = new Map();
  const re =
    /^export\s+\{\s*default\s+as\s+(\w+)\s*\}\s+from\s+['"](\.\/Source\/[^'"]+)['"]\s*;/gm;
  let m;
  while ((m = re.exec(indexText)) !== null) {
    map.set(m[1], m[2]);
  }
  return map;
}

const PACKAGE_EXPORTS = {
  "@cesium/core": {
    pkgDir: CORE_PKG_DIR,
    sourceDir: normalizePathPrefix(CORE_SOURCE_DIR),
    exports: loadPackageExports(CORE_PKG_DIR),
  },
  "@cesium/gltf": {
    pkgDir: GLTF_PKG_DIR,
    sourceDir: normalizePathPrefix(GLTF_SOURCE_DIR),
    exports: loadPackageExports(GLTF_PKG_DIR),
  },
};

// A stub module exports a Proxy for every binding its importer takes from it.
// A CommonJS proxy is not usable: esbuild's interop materialises a namespace by
// copying the module's OWN property names, and a proxy has none, so every named
// import would arrive undefined.
export const MAKE = [
  "const make = () =>",
  "  new Proxy(function () {}, {",
  "    get: (t, k) => (typeof k === 'symbol' ? undefined : make()),",
  "    apply: () => make(),",
  "    construct: () => make(),",
  "  });",
].join("\n");

/**
 * Maps each imported specifier in a source file to the binding names taken
 * from it, so a stub declares exactly what its importer asks for.
 *
 * @param {string} source Module source.
 * @returns {Map<string, {names: Set<string>, hasDefault: boolean}>} The map.
 */
export function scanImports(source) {
  const imports = new Map();
  // Anchored to the start of a line: these engine files carry prose comments
  // containing the word "import", and an unanchored match runs from inside a
  // comment to the next real specifier, inventing binding names the stub then
  // fails to export. Also scan `export { ... } from "..."` re-exports on
  // decomposed host modules.
  const pattern =
    /^(?:import\b([\s\S]*?)|export\s+(?:type\s+)?(\{[^}]*\}))\s*from\s*"([^"]+)"\s*;/gm;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const [, importClause, exportClause, specifier] = match;
    const rawClause = importClause ?? exportClause ?? "";
    const clause = rawClause.replace(/^\s*type\s+/, "").trim();
    const entry = imports.get(specifier) ?? {
      names: new Set(),
      hasDefault: false,
    };
    const braced = clause.match(/\{([\s\S]*)\}/);
    if (braced) {
      for (const part of braced[1].split(",")) {
        const name = part.replace(/^\s*type\s+/, "").trim();
        if (name.length === 0) {
          continue;
        }
        const exported = name.split(/\s+as\s+/)[0].trim();
        if (exported === "default") {
          entry.hasDefault = true;
        } else {
          entry.names.add(exported);
        }
      }
    }
    const defaultBinding = clause.split("{")[0].replace(/,\s*$/, "").trim();
    if (defaultBinding.length > 0) {
      entry.hasDefault = true;
    }
    imports.set(specifier, entry);
  }
  return imports;
}

/**
 * The value bindings a module exports by name: declarations and `export { }`
 * lists, with `as` renames. Type-only exports and `export *` are not listed.
 *
 * @param {string} source Module source.
 * @param {boolean} [lineStart=true] Only count an `export` that starts a line,
 *   so prose in comments is not read as code. A spec's one-line stub source
 *   passes false.
 * @returns {Set<string>} The exported names.
 */
export function scanExportNames(source, lineStart = true) {
  const names = new Set();
  const at = lineStart ? "^" : "\\b";
  const flags = lineStart ? "gm" : "g";
  const declared = new RegExp(
    `${at}export\\s+(?:declare\\s+)?(?:async\\s+)?(?:function\\*?|const|let|var|class|abstract\\s+class|enum|const\\s+enum)\\s+([A-Za-z_$][\\w$]*)`,
    flags,
  );
  for (const [, name] of source.matchAll(declared)) {
    names.add(name);
  }
  const lists = new RegExp(`${at}export\\s+\\{([^}]*)\\}`, flags);
  for (const [, list] of source.matchAll(lists)) {
    const clean = list
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    for (const part of clean.split(",")) {
      const item = part.trim();
      if (item.length === 0 || /^type\s/.test(item)) {
        continue;
      }
      const [local, renamed] = item.split(/\s+as\s+/);
      names.add((renamed ?? local).trim());
    }
  }
  return names;
}

// The module a named stub stands in for, read from disk; undefined when the
// specifier names no file next to its importer.
function readStubbedModule(importerDir, specifier) {
  if (!importerDir || !specifier.startsWith(".")) {
    return undefined;
  }
  const base = resolve(importerDir, specifier).replace(/\.js$/, "");
  for (const candidate of [`${base}.ts`, `${base}.js`]) {
    try {
      return readFileSync(candidate, "utf8");
    } catch {
      // Try the next extension.
    }
  }
  return undefined;
}

// A spec's named stub source, with each name an importer takes that the stub
// does not declare answered by an inert Proxy, but only when the real module
// exports that name: a name the real module lacks still fails the build.
function namedStubContents(stubSource, requested = [], importerDir, specifier) {
  const declared = scanExportNames(stubSource, false);
  const missing = [...requested].filter((name) => !declared.has(name));
  if (missing.length === 0) {
    return stubSource;
  }
  const realSource = readStubbedModule(importerDir, specifier);
  const realExports = realSource
    ? scanExportNames(realSource.split("\r\n").join("\n"))
    : new Set();
  const fills = missing.filter((name) => realExports.has(name));
  if (fills.length === 0) {
    return stubSource;
  }
  return [
    stubSource,
    MAKE.replace(/\bmake\b/g, "__namedStubFill"),
    ...fills.map((name) => `export const ${name} = __namedStubFill();`),
  ].join("\n");
}

/**
 * The basename of a module path with its extension dropped, so an allowlist
 * written against `Foo.ts` matches the `./Foo.js` specifier that imports it.
 *
 * @param {string} path A module path or specifier.
 * @returns {string} The extensionless basename.
 */
export function stem(path) {
  return path
    .split(/[\\/]/)
    .pop()
    .replace(/\.(ts|js|mjs)$/, "");
}

/**
 * Folds one scan of imports into the running map, so a stub declares the
 * union of every binding any importer in the graph takes from that specifier.
 *
 * @param {Map} into The running map.
 * @param {Map} scanned One file's scan.
 */
function mergeImports(into, scanned) {
  for (const [specifier, entry] of scanned) {
    const existing = into.get(specifier);
    if (existing) {
      for (const name of entry.names) {
        existing.names.add(name);
      }
    } else {
      into.set(specifier, entry);
    }
  }
}

/**
 * Engine files split into a host and companion modules, keyed by the host's
 * stem. The companions hold code that lived in the host, so a bundle that keeps
 * a host real (as its entry or through `real`) keeps its companions real too;
 * otherwise a spec that drives the host would reach Proxy stubs where the moved
 * code now lives. Each companion is listed by stem, beside the host.
 */
export const SPLIT_COMPANIONS = new Map([
  [
    "WebGPUSceneRenderer",
    [
      "WebGPUSceneRendererCommandBatch",
      "WebGPUSceneRendererDiagnostics",
      "WebGPUSceneRendererExecuteCommands",
      "WebGPUSceneRendererFrustumAndOpaquePasses",
      "WebGPUSceneRendererGBufferAndVelocity",
      "WebGPUSceneRendererGpuCulling",
      "WebGPUSceneRendererHiZAndGpuSort",
      "WebGPUSceneRendererPostAndDebugPasses",
    ],
  ],
  ["WebGPUSceneRendererFrustumLoop", ["WebGPUSceneRendererFrustumSlicePlan"]],
  [
    "WebGPUSceneRendererPostFrustumChain",
    [
      "WebGPUSceneRendererGlobePreparation",
      "WebGPUSceneRendererPrepareGlobeClouds",
    ],
  ],
  [
    "WebGPURenderPipelineCache",
    [
      "WebGPURenderPipelineTypes",
      "WebGPURenderPipelineDescriptorBuilder",
      "WebGPURenderPipelineAsyncWarmup",
    ],
  ],
  [
    "WebGPUModelRenderer",
    [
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
  ],
  [
    "WebGPUModelPipelineCache",
    [
      "WebGPUModelVariantStateAndGetters",
      "WebGPUModelDerivedPipelineBuilders",
      "WebGPUModelMaterialBGLAndSamplers",
      "WebGPUModelVertexAndColorBuilders",
      "WebGPUModelShaderComposition",
    ],
  ],
  ["MetadataWGSLPipelineStage", ["MetadataWGSLCodegenHelpers"]],
  [
    "WebGPUProceduralCloudRenderer",
    [
      "WebGPUCloudBindGroupFactory",
      "WebGPUCloudCacheTypes",
      "WebGPUCloudCompositeAndMaskPass",
      "WebGPUCloudDestroyLifecycle",
      "WebGPUCloudPreviewContinuity",
      "WebGPUCloudRegionalAndWeatherTextures",
      "WebGPUCloudScalarZeroMarch",
      "WebGPUCloudShadowDispatch",
      "WebGPUCloudShadowTargets",
      "WebGPUCloudTemporalAndAttachments",
      "WebGPUCloudRegionalResources",
      "WebGPUCloudFrameUniformPacker",
    ],
  ],
  ["WebGPUCloudDestroyLifecycle", ["WebGPUCloudShadowTargets"]],
  [
    "WebGPUCloudShadowDispatch",
    ["WebGPUCloudShadowTargets", "WebGPUCloudAuxiliaryVolumes"],
  ],
  ["WebGPUCloudShadowScheduled", ["WebGPUCloudShadowTargets"]],
  ["WebGPUSkyAtmosphereRenderer", ["WebGPUSkyLutDirection"]],
  ["WebGPUCloudRenderer", ["WebGPUCloudResourcesAndVelocity"]],
  [
    "WebGPUVolumetricFogRenderer",
    ["WebGPUVolumetricFogBindGroups", "WebGPUVolumetricFogUniforms"],
  ],
  ["CloudCollection", ["CloudCollectionHelpers"]],
  [
    "WebGPUComputePipelineCache",
    ["WebGPURenderPipelineTypes", "WebGPURenderPipelineAsyncWarmup"],
  ],
  [
    "WebGPUShadowMapRenderer",
    ["WebGPUShadowCastVariants", "WebGPUShadowCastPipelines"],
  ],
  ["WebGPUPrimitiveShaders", ["WebGPUPrimitiveVertexLayouts"]],
  ["WebGLStubTexture", ["WebGLStubTextureUploadHelpers"]],
  ["WebGPUTAAEffect", ["WebGPUTAAMath"]],
  [
    "WaterClassificationProvider",
    [
      "LakeWaterClassificationProvider",
      "CloudTiledWaterAndBathymetryProvider",
      "RiverWaterClassificationProvider",
      "PMTilesWaterAndBathymetryProvider",
    ],
  ],
  [
    "GlobalCoastlineWaterClassificationProvider",
    ["GlobalCoastlinePolygonRaster", "GlobalCoastlineEdtShelter"],
  ],
  ["CesiumDebug", ["CesiumDebugSubsystems", "CesiumDebugVramLedger"]],
  ["OceanSurfacePrimitive", ["OceanSurfacePrimitiveHelpers"]],
  ["WebGPUGlobeSurfaceCameraUB", ["WebGPUGlobeSurfaceCameraBlocksUB"]],
  [
    "WebGPUGlobeSurfacePipelines",
    ["WebGPUGlobeDerivedPassPipelines", "WebGPUGlobeSurfacePipelineDescriptor"],
  ],
  [
    "WebGPUGlobeSurfaceTileUB",
    ["WebGPUGlobeSurfaceTileBlocksUB", "WebGPUAlignmentAndMathUtils"],
  ],
  [
    "WebGPUGaussianSplatRenderer",
    [
      "WebGPUGaussianSplatDataAndSort",
      "WebGPUGaussianSplatPipelines",
      "WebGPUGaussianSplatShader",
      "WebGPUGaussianSplatCullingAndLod",
    ],
  ],
  [
    "WebGPUPointCloudRenderer",
    [
      "WebGPUPointCloudLodAndVelocity",
      "WebGPUPointCloudPipelinesAndBuffers",
      "WebGPUPointCloudShaders",
      "WebGPUPointCloudPickAndStyle",
    ],
  ],
  ["WebGPUPointCloudEyeDomeLighting", ["WebGPUPointCloudEDLReplay"]],
  ["PickingRayHelpers", ["PickingRayIntersection", "PickingRayDrillPick"]],
  ["WebGPUSceneFramebuffer", ["WebGPUSampleCount", "WebGPUDepthConfig"]],
  ["WebGPURenderTarget", ["WebGPUDepthConfig", "WebGPUDeviceInvalidationBus"]],
  ["WebGPUDepthConfig", ["WebGPUDeviceInvalidationBus"]],
  [
    "WebGPUGlobeSurfaceRenderer",
    [
      "WebGPUGlobeFrameEffectsBindGroups",
      "WebGPUGlobeWaterAndMaterialBindGroups",
      "WebGPUGlobeTilePassBatcher",
      "WebGPUGlobeCaptureAndWireframeCommands",
      "WebGPUGlobeTileUniformSlotPool",
      "WebGPUGlobeTileFramePrep",
    ],
  ],
  ["WebGPUModelMaterialAndLightPack", ["WebGPUModelLightUniformPack"]],
  [
    "WebGPUPostProcessPipeline",
    ["WebGPUPostProcessFrameGraph", "WebGPUPostProcessFrameEntry"],
  ],
  [
    "WebGPUPostProcessFrameChain",
    ["WebGPUPostProcessFrameGraph", "WebGPUPostProcessFrameFusion"],
  ],
  [
    "WebGPUPostProcessRealismChain",
    ["WebGPUPostProcessRealismBindings", "WebGPUWave15ShaderSpecializer"],
  ],
  [
    "WebGPUPostProcessFrameFusion",
    ["WebGPUPostProcessRealismBindings", "WebGPUPostProcessRealismChain"],
  ],
  ["WebGPUCSMCastPass", ["WebGPUShadowCascadeAmortizer"]],
  ["WebGPUGlobeSurfaceShaders", ["WebGPUWave15ShaderSpecializer"]],
  ["WeatherTexPacker", ["WeatherTexDirectGridFastPath"]],
  ["WeatherProvider", ["WeatherRegionalResidency"]],
  ["CloudVolumetrics", ["CloudRegionalControls"]],
  ["WebGPUVolumetricPlumeRenderer", ["WebGPUVolumetricPlumeSimPipelines"]],
  ["WebGPUAmbientProbeVolumeRenderer", ["WebGPUAmbientProbeShResources"]],
  ["WebGPUShaderPreprocessor", ["WebGPUWgslIncludeChunks"]],
  ["WebGPUGlobeDerivedPassPipelines", ["WebGPUPipelineDescriptorUtils"]],
  ["WebGPUEllipsoidPrimitiveRenderer", ["WebGPUPipelineDescriptorUtils"]],
  ["WebGPUGaussianSplatPipelines", ["WebGPUPipelineDescriptorUtils"]],
  ["WebGPUGroundPolylineRenderer", ["WebGPUPipelineDescriptorUtils"]],
  ["WebGPUGroundPrimitiveRenderer", ["WebGPUPipelineDescriptorUtils"]],
  [
    "WebGPUVector3DTileClampedPolylinesRenderer",
    ["WebGPUPipelineDescriptorUtils", "WebGPUVector3DTileCommon"],
  ],
  [
    "WebGPUVector3DTilePolylinesRenderer",
    ["WebGPUPipelineDescriptorUtils", "WebGPUVector3DTileCommon"],
  ],
  [
    "WebGPUVector3DTilePrimitiveRenderer",
    ["WebGPUPipelineDescriptorUtils", "WebGPUVector3DTileCommon"],
  ],
  ["WebGPUGlobeSurfaceLayouts", ["WebGPUPlaceholderTextures"]],
  ["WebGPUContactShadowsEffect", ["WebGPUShaderPreprocessor"]],
  ["WebGPUSceneRendererGpuCulling", ["WebGPUGPUCuller"]],
  ["WebGPUBillboardRenderer", ["WebGPUCollectionPackHelpers"]],
  [
    "WebGPULabelRenderer",
    ["WebGPUCollectionPackHelpers", "WebGPUPipelineDescriptorUtils"],
  ],
  [
    "WebGPUPointPrimitiveRenderer",
    ["WebGPUCollectionPackHelpers", "WebGPUPipelineDescriptorUtils"],
  ],
  [
    "WebGPUPolylineRenderer",
    ["WebGPUCollectionPackHelpers", "WebGPUPipelineDescriptorUtils"],
  ],
  [
    "WebGPUComputeInstanceRenderer",
    ["WebGPUUnitGeometryCache", "WebGPUAlignmentAndMathUtils"],
  ],
  ["WebGPUFlowFieldRenderer", ["WebGPUUnitGeometryCache"]],
  ["WebGPUGaussianSplatDataAndSort", ["WebGPUUnitGeometryCache"]],
  ["WebGPUPointCloudPipelinesAndBuffers", ["WebGPUUnitGeometryCache"]],
  ["WebGPUCloudRegionalResources", ["WebGPUAlignmentAndMathUtils"]],
  ["WebGPUCloudRegionalAndWeatherTextures", ["WebGPUAlignmentAndMathUtils"]],
  ["WebGPUWaterClipmapCompute", ["WebGPUAlignmentAndMathUtils"]],
  ["WebGPUGlobeSurfaceWaterUB", ["WebGPUAlignmentAndMathUtils"]],
  ["WebGPUNagaTranspiler", ["WebGPUAlignmentAndMathUtils"]],
  [
    "EllipsoidalOceanQuadtree",
    ["EllipsoidalOceanQuadtreeSeams", "OceanCdlodBalanceHelper"],
  ],
  [
    "ModelPrimitiveGeometry",
    ["ModelAttributeConversion", "ModelPrimitiveGeometrySignature"],
  ],
]);

/**
 * The stems a bundle keeps real: the allowlist, plus the split companions of
 * the entry and of every allowlisted host.
 *
 * @param {string} entryStem The entry module's stem.
 * @param {string[]} real The allowlist.
 * @returns {Set<string>} The stems kept real.
 */
/** Cross-directory runtime helpers that travel with a host during bundling. */
const CROSS_DIR_REAL_DEPS = new Map([
  ["WebGPUGlobeFrameEffectsBindGroups", ["GlobeSurfaceWeathering"]],
  ["WebGPUGlobeSurfaceTileUB", ["GlobeSurfaceWeathering"]],
  ["GlobeSurfaceWeathering", ["NoaaImsSnowProvider"]],
]);

export function realStems(entryStem, real) {
  const stems = new Set(real.map((entry) => stem(entry)));
  const queue = [entryStem, ...stems];
  while (queue.length > 0) {
    const host = queue.shift();
    for (const companion of [
      ...(SPLIT_COMPANIONS.get(host) ?? []),
      ...(CROSS_DIR_REAL_DEPS.get(host) ?? []),
    ]) {
      if (!stems.has(companion)) {
        stems.add(companion);
        queue.push(companion);
      }
    }
  }
  return stems;
}

/**
 * Applies a rewrite and refuses to continue if it changed nothing.
 *
 * @param {string} original The source to rewrite.
 * @param {Function} rewrite The rewrite.
 * @param {string} name The mutation's name.
 * @returns {string} The rewritten source.
 */
export function mutateOrFail(original, rewrite, name) {
  const rewritten = rewrite(original);
  assert.notEqual(
    rewritten,
    original,
    `the ${name} mutation changed nothing — its anchor text has moved, so ` +
      `this mutation test would pass vacuously and the result it exists to ` +
      `falsify would be unfalsifiable`,
  );
  return rewritten;
}

/**
 * Bundles one entry module, keeping a named allowlist of dependencies real and
 * stubbing every other import, optionally through a source mutation.
 *
 * @param {object} options Bundle options.
 * @param {string} options.path Entry module path.
 * @param {string} options.source Entry module source, LF-normalised.
 * @param {string[]} options.real Basenames kept real, resolved normally.
 * @param {string} [options.realDir] Absolute directory whose contents are all
 *   kept real. Used for `Core/`, where the module under test is a pure
 *   computation over a dozen dependency-free math modules and stubbing them
 *   would replace the computation with Proxies.
 * @param {Function} [options.mutate] Source rewrite.
 * @param {string} [options.label] Name used in the did-it-change assertion.
 * @param {string[]} [options.preseed] Absolute paths whose imports are folded
 *   into the stub map before the build starts. esbuild resolves in parallel,
 *   so a stub can be materialised before the real file that imports the most
 *   from it has been loaded; naming those files here removes the ordering
 *   dependency instead of leaving it to luck.
 * @param {Array} [options.overrides] Rewrites applied to a REAL dependency
 *   rather than to the entry, as `{basename, mutate, label}`. Each carries the
 *   same did-it-change assertion, so a moved anchor fails loudly instead of
 *   producing a mutation test that passes vacuously.
 * @param {Record<string, string>} [options.stubSources] Explicit ESM stub
 *   sources keyed by an import specifier exactly as it occurs in the importer.
 *   These take precedence over `real` and `realDir`, letting a focused spec
 *   replace one dependency with bounded fake exports while keeping its caller
 *   real. A name an importer takes that the stub does not declare becomes an
 *   inert Proxy when the real module next to the importer exports it; a name
 *   the real module lacks still fails the build.
 * @returns {Promise<Record<string, unknown>>} The module namespace.
 */
export async function bundle({
  path,
  source,
  real,
  realDir,
  mutate,
  label,
  overrides = [],
  preseed = [],
  stubSources = {},
}) {
  const namedStubSources = new Map(Object.entries(stubSources));
  for (const [specifier, stubSource] of namedStubSources) {
    assert.equal(
      typeof stubSource,
      "string",
      `stub source for ${specifier} must be an ESM source string`,
    );
  }
  // The entry is LF-normalised like every module loaded from disk below, so a
  // mutation anchor written with `\n` matches on a CRLF checkout too.
  let text = source.split("\r\n").join("\n");
  if (mutate) {
    text = mutateOrFail(text, mutate, label);
  }
  const resolveDir = dirname(path);
  const sourcefile = path.split(/[\\/]/).pop();
  const loader = sourcefile.endsWith(".ts") ? "ts" : "js";
  const entryStem = stem(sourcefile);
  const keptReal = realStems(entryStem, real);
  // A split host's companions import the host back. They must reach the
  // entry itself (mutated or not), not a second copy read from disk, so the
  // entry is served from its own namespace and stdin only re-exports it.
  const entryIsSplitHost = SPLIT_COMPANIONS.has(entryStem);
  const normRealDir = realDir ? normalizePathPrefix(realDir) : undefined;
  const realDirCoversCore = Boolean(
    normRealDir &&
    (normRealDir.endsWith("/packages/engine/source/core") ||
      normRealDir.endsWith("/packages/engine/source") ||
      normRealDir.endsWith("/packages/core/source") ||
      normRealDir.endsWith("/packages/core")),
  );
  const realDirCoversGltf = Boolean(
    normRealDir &&
    (normRealDir.endsWith("/packages/engine/source") ||
      normRealDir.endsWith("/packages/gltf/source") ||
      normRealDir.endsWith("/packages/gltf") ||
      normRealDir.endsWith("/packages/engine/source/scene/gltfpipeline")),
  );
  const ENTRY_ID = `entry:${sourcefile}`;
  // Collected per bundle so a stub declares the bindings ITS importer asked
  // for, not only the entry module's. Seeded from the entry text, which
  // arrives through stdin and so never reaches the loader below.
  const importsBySpecifier = scanImports(text);
  // The kept-real modules and companions are seeded too: esbuild loads in parallel,
  // and a stub shared by the host and its companions or sub-directory helpers must declare all imports.
  const companionSeeds = [];
  for (const base of keptReal) {
    for (const relCandidate of [
      `${base}.ts`,
      `${base}.js`,
      `../WebGPU/${base}.ts`,
      `Stubs/${base}.ts`,
    ]) {
      companionSeeds.push(resolve(resolveDir, relCandidate));
    }
  }
  for (const seed of [...preseed, ...companionSeeds]) {
    let seedSource;
    try {
      seedSource = await readFile(seed, "utf8");
    } catch (error) {
      if (preseed.includes(seed)) {
        throw error;
      }
      // A companion of a host that lives in another directory is seeded by
      // the loader when it is reached.
      continue;
    }
    mergeImports(
      importsBySpecifier,
      scanImports(seedSource.split("\r\n").join("\n")),
    );
  }
  const stdinContents = entryIsSplitHost
    ? `export * from ${JSON.stringify(ENTRY_ID)};\n` +
      (/^export default\b/m.test(text)
        ? `export { default } from ${JSON.stringify(ENTRY_ID)};\n`
        : "")
    : text;
  const result = await build({
    stdin: { contents: stdinContents, resolveDir, sourcefile, loader },
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    logLevel: "silent",
    plugins: [
      {
        name: "stub-dependencies",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === "entry-point") {
              return undefined;
            }
            if (entryIsSplitHost && args.path === ENTRY_ID) {
              return { path: ENTRY_ID, namespace: "entry" };
            }
            if (namedStubSources.has(args.path)) {
              return {
                path: args.path,
                namespace: "stub",
                pluginData: { importerDir: args.resolveDir },
              };
            }
            if (args.path === "@cesium/core") {
              return realDirCoversCore
                ? { path: resolve(CORE_PKG_DIR, "index.js") }
                : { path: "@cesium/core", namespace: "stub" };
            }
            if (args.path === "@cesium/gltf") {
              return realDirCoversGltf
                ? { path: resolve(GLTF_PKG_DIR, "index.js") }
                : { path: "@cesium/gltf", namespace: "stub" };
            }
            // Compared without the extension: TypeScript sources are
            // imported through their emitted `.js` specifier, so an
            // allowlist written against the real filenames would never match
            // and every "real" dependency would silently be stubbed.
            const base = stem(args.path);
            if (
              entryIsSplitHost &&
              base === entryStem &&
              resolve(args.resolveDir, args.path).replace(/\.(ts|js)$/, "") ===
                resolve(resolveDir, sourcefile).replace(/\.(ts|js)$/, "")
            ) {
              return { path: ENTRY_ID, namespace: "entry" };
            }
            if (keptReal.has(base)) {
              return undefined;
            }
            const resolvedNorm = args.resolveDir
              ? normalizePathPrefix(resolve(args.resolveDir, args.path))
              : undefined;
            if (
              resolvedNorm &&
              ((normRealDir && resolvedNorm.startsWith(normRealDir)) ||
                (realDirCoversCore &&
                  resolvedNorm.startsWith(
                    PACKAGE_EXPORTS["@cesium/core"].sourceDir,
                  )) ||
                (realDirCoversGltf &&
                  resolvedNorm.startsWith(
                    PACKAGE_EXPORTS["@cesium/gltf"].sourceDir,
                  )))
            ) {
              return undefined;
            }
            // A package module that is kept real takes its own package's
            // modules real too. The package stub re-exports every kept-real
            // export from one module, so each of them runs its module body in
            // every bundle; a sibling left as a Proxy there (`4 / 3 *
            // CesiumMath.PI` in BoundingSphere) throws while the bundle loads.
            const importerNorm = args.importer
              ? normalizePathPrefix(args.importer)
              : "";
            if (
              resolvedNorm &&
              args.namespace === "file" &&
              Object.values(PACKAGE_EXPORTS).some(
                (pkg) =>
                  importerNorm.startsWith(pkg.sourceDir) &&
                  resolvedNorm.startsWith(pkg.sourceDir),
              )
            ) {
              return undefined;
            }
            return { path: args.path, namespace: "stub" };
          });
          pluginBuild.onLoad({ filter: /.*/ }, async (args) => {
            if (args.namespace === "stub" || args.namespace === "entry") {
              return undefined;
            }
            let contents = (await readFile(args.path, "utf8"))
              .split("\r\n")
              .join("\n");
            const loadedBase = stem(args.path);
            for (const override of overrides) {
              if (stem(override.basename) === loadedBase) {
                contents = mutateOrFail(
                  contents,
                  override.mutate,
                  override.label,
                );
              }
            }
            mergeImports(importsBySpecifier, scanImports(contents));
            return {
              contents,
              loader: args.path.endsWith(".ts") ? "ts" : "js",
            };
          });
          pluginBuild.onLoad({ filter: /.*/, namespace: "entry" }, () => ({
            contents: text,
            loader,
            resolveDir,
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
            const namedStubSource = namedStubSources.get(args.path);
            if (namedStubSource !== undefined) {
              return {
                contents: namedStubContents(
                  namedStubSource,
                  importsBySpecifier.get(args.path)?.names,
                  args.pluginData?.importerDir,
                  args.path,
                ),
                loader: "js",
              };
            }
            const pkgSpec = PACKAGE_EXPORTS[args.path];
            if (pkgSpec) {
              const entry = importsBySpecifier.get(args.path) ?? {
                names: new Set(),
              };
              const names = new Set([
                ...pkgSpec.exports.keys(),
                ...entry.names,
              ]);
              const lines = [MAKE];
              for (const name of names) {
                const relPath = pkgSpec.exports.get(name);
                if (
                  relPath &&
                  (keptReal.has(name) || keptReal.has(stem(relPath)))
                ) {
                  lines.push(
                    `export { default as ${name} } from ${JSON.stringify(relPath)};`,
                  );
                } else {
                  lines.push(`export const ${name} = make();`);
                }
              }
              lines.push("export default make();");
              return {
                contents: lines.join("\n"),
                loader: "js",
                resolveDir: pkgSpec.pkgDir,
              };
            }
            const entry = importsBySpecifier.get(args.path) ?? {
              names: new Set(),
            };
            const lines = [MAKE];
            for (const name of entry.names) {
              lines.push(`export const ${name} = make();`);
            }
            lines.push("export default make();");
            return { contents: lines.join("\n"), loader: "js" };
          });
        },
      },
    ],
  });
  const code = result.outputFiles[0].text;
  return import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );
}
