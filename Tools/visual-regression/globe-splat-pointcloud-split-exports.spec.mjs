// globe-splat-pointcloud-split-exports.spec.mjs
// @purpose Every export of the nine companion modules that split the globe surface tile and camera uniform-buffer packers, the globe surface pipelines, the Gaussian splat renderer and the point-cloud renderer has a reading: the engine files that import it, or, for one only its own module uses, that use; an export nobody listed fails by name.
// @status ACTIVE
//
// WHAT THE READING SHOWS. For each export: the sorted list of engine files that
// import it by name, or "(own module)" when no other file imports it and its
// own module uses it. A moved function is therefore read where the split put
// its call, and an export that nothing reads at all fails.
//
// WHAT IT DOES NOT SHOW. It does not execute the moved code: the export lists
// are read from the modules' source with the TypeScript parser (Node cannot
// load these modules' const enums in an unbuilt clone), and the moved code's
// behaviour is pinned by the specs that read or bundle it and by the pixel
// check of the landing.
//
// Run: node --test Tools/visual-regression/globe-splat-pointcloud-split-exports.spec.mjs

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { registerExportCompleteness } from "./lib/export-completeness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const SOURCE = path.join(ROOT, "packages/engine/Source");
const WEBGPU = path.join(SOURCE, "Renderer/WebGPU");
const ts = createRequire(path.join(ROOT, "package.json"))("typescript");

const OWN = "(own module)";

function parse(file) {
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
}

const isExported = (node) =>
  (node.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** The module's export table, read from its source: name -> "value" | "type". */
function exportTable(stem) {
  const out = {};
  for (const st of parse(path.join(WEBGPU, `${stem}.ts`)).statements) {
    if (
      ts.isExportDeclaration(st) &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    ) {
      for (const e of st.exportClause.elements) {
        out[e.name.text] = st.isTypeOnly || e.isTypeOnly ? "type" : "value";
      }
    } else if (isExported(st)) {
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          out[d.name.text] = "value";
        }
      } else if (st.name) {
        out[st.name.text] =
          ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)
            ? "type"
            : "value";
      }
    }
  }
  return out;
}

function engineFiles(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!["ThirdParty", "Assets", "Shaders"].includes(e.name)) {
        engineFiles(p, acc);
      }
    } else if (/\.(ts|js)$/.test(e.name) && !e.name.endsWith(".d.ts")) {
      acc.push(p);
    }
  }
  return acc;
}

let importIndex;

/** `${module stem}|${imported name}` -> the set of importing file names. */
function imports() {
  if (importIndex) {
    return importIndex;
  }
  importIndex = new Map();
  for (const file of engineFiles(SOURCE)) {
    const text = fs.readFileSync(file, "utf8");
    if (
      !/WebGPU(GlobeSurface|GlobeDerived|GaussianSplat|PointCloud)/.test(text)
    ) {
      continue;
    }
    for (const st of parse(file).statements) {
      if (
        !ts.isImportDeclaration(st) ||
        !ts.isStringLiteral(st.moduleSpecifier)
      ) {
        continue;
      }
      const bindings = st.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) {
        continue;
      }
      const stem = path.basename(st.moduleSpecifier.text).replace(/\.js$/, "");
      for (const el of bindings.elements) {
        const key = `${stem}|${(el.propertyName ?? el.name).text}`;
        const set = importIndex.get(key) ?? new Set();
        set.add(path.basename(file));
        importIndex.set(key, set);
      }
    }
  }
  return importIndex;
}

/** Uses of `name` in its own module that are neither its declaration nor an export specifier. */
function ownUses(stem, name) {
  let uses = 0;
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === name) {
      const parent = node.parent;
      const declares =
        (parent &&
          "name" in parent &&
          parent.name === node &&
          (ts.isFunctionDeclaration(parent) ||
            ts.isVariableDeclaration(parent) ||
            ts.isInterfaceDeclaration(parent) ||
            ts.isTypeAliasDeclaration(parent))) ||
        ts.isExportSpecifier(parent);
      if (!declares) {
        uses++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(path.join(WEBGPU, `${stem}.ts`)));
  return uses;
}

/** The reading: who imports the export, or OWN when only its module uses it. */
function readExport(stem, name) {
  const importers = [...(imports().get(`${stem}|${name}`) ?? [])].sort();
  if (importers.length > 0) {
    return importers.join(",");
  }
  return ownUses(stem, name) > 0 ? OWN : "";
}

const H = {
  tile: "WebGPUGlobeSurfaceTileUB.ts",
  camera: "WebGPUGlobeSurfaceCameraUB.ts",
  pipelines: "WebGPUGlobeSurfacePipelines.ts",
  splat: "WebGPUGaussianSplatRenderer.ts",
  pc: "WebGPUPointCloudRenderer.ts",
};

/** Companion stem -> export name -> the expected reading. */
const EXPECTED = {
  WebGPUGlobeSurfaceTileBlocksUB: {
    TileDiagnosticsState: OWN,
    packImageryLayerParameters: H.tile,
    logDebugTileLayerCount: H.tile,
    logDebugTileFog: H.tile,
    logDebugTileFogMissing: H.tile,
    packTileWaterMaskClipNightFadeExaggeration: H.tile,
    packTileFogVisualDensityAndSplit: H.tile,
    packTileHsbShiftRgb: H.tile,
    packTileInitialColorAndTranslucencyRect: H.tile,
  },
  WebGPUGlobeSurfaceCameraBlocksUB: {
    PlanarModifiedViewState: OWN,
    ResolvedGlobeEllipsoid: OWN,
    preparePlanarAndModifiedView: H.camera,
    resolveGlobeEllipsoid: H.camera,
    logDebugTileCenter3D: H.camera,
    splitCenter3DFloat64: H.camera,
    packMeshScaleAndBias: H.camera,
    packTileRectangleAndPlanarMode: H.camera,
    packGroundAtmosphereAndLighting: H.camera,
    packGlobePickColor: H.camera,
    packUndergroundTranslucencyAndHdr: H.camera,
    stashGlobeLogDepthEncode: H.camera,
    writeUniformSlice: H.camera,
    computeModifiedModelView: H.camera,
  },
  WebGPUGlobeDerivedPassPipelines: {
    BuildGlobeDescriptorFn: OWN,
    PipelineHost:
      "WebGPUGlobeSurfacePipelineDescriptor.ts,WebGPUGlobeSurfacePipelines.ts",
    GlobePipelineResolveHost: H.pipelines,
    ResolveGlobeEntryFn: OWN,
    descriptorToGPU: H.pipelines,
    resolveCapturePipelineEntrySync: H.pipelines,
    selectCapturePipelineWithDefines: H.pipelines,
    selectDebugFragmentPipelineWithDefines: H.pipelines,
  },
  WebGPUGaussianSplatDataAndSort: {
    createQuadVB: H.splat,
    SPLAT_VERTEX_BUFFERS: "WebGPUGaussianSplatPipelines.ts",
    SORT_MIN_ANGLE_COS: OWN,
    COMPARATOR_STALL_SPLATS: OWN,
    splatModelMatrix: H.splat,
    maybeSortSplats: OWN,
    destroyGpuSplatRadixSort: H.splat,
    sortGaussianSplatsForFrame: H.splat,
    PACKED_SPLAT_RECORD_BYTES: H.splat,
    LEGACY_SPLAT_RECORD_BYTES: H.splat,
    PACKED_SPLAT_RECORD_WORDS: OWN,
    LEGACY_SPLAT_RECORD_FLOATS: OWN,
    resolveSplatSource: H.splat,
    splatShBandCount: OWN,
    SH_COEFFICIENT_WORDS: OWN,
    resolveSplatShSource: H.splat,
    computeLocalSplatBoundingSphere: H.splat,
    uploadProvidedSortOrder: OWN,
    GaussianSplatCache: `WebGPUGaussianSplatPipelines.ts,${H.splat}`,
    PackedSplatTextureData: OWN,
  },
  WebGPUGaussianSplatPipelines: {
    buildSplatPipelineResources: H.splat,
    descriptorToGPU: OWN,
    tryResolveSplatPipelines: H.splat,
    attachSplatVelocityCommand: H.splat,
    SplatPipelineResources: `WebGPUGaussianSplatDataAndSort.ts,${H.splat}`,
  },
  WebGPUGaussianSplatShader: {
    SPLAT_WGSL: "WebGPUGaussianSplatPipelines.ts",
    getSplatModuleCache: "WebGPUGaussianSplatPipelines.ts",
  },
  WebGPUPointCloudLodAndVelocity: {
    POINT_COUNT_LOD_THRESHOLD: H.pc,
    updatePointCloudLodLocalParams: OWN,
    ensurePointCloudLodOwnerStream: H.pc,
    attachPointCloudVelocityCommand: H.pc,
    _runGPULODPath: H.pc,
    attachLODPointCloudVelocityCommand: OWN,
    _buildLODPipelineDescriptor: OWN,
    _buildLODVelocityPipelineDescriptor: OWN,
  },
  WebGPUPointCloudPipelinesAndBuffers: {
    PointCloudEDLSource: `WebGPUPointCloudLodAndVelocity.ts,${H.pc}`,
    copyPointCloudBuffer: "WebGPUPointCloudLodAndVelocity.ts",
    createQuadVB: H.pc,
    buildPipelineDescriptor: H.pc,
    buildVelocityPipelineDescriptor: "WebGPUPointCloudLodAndVelocity.ts",
    _pcDescriptorToGPU: OWN,
    tryResolvePointCloudPipeline: `WebGPUPointCloudLodAndVelocity.ts,${H.pc}`,
    throwUnreportedPointCloudPipelineError: H.pc,
    buildInstanceBuffer: H.pc,
    packUniforms: H.pc,
    isPointCloudTranslucent: H.pc,
    updatePointCloudBoundingVolume: H.pc,
    PointCloudParsedContent: "WebGPUPointCloudPickAndStyle.ts",
    PointCloudLike: `WebGPUModelPointCloudBridge.ts,WebGPUPointCloudLodAndVelocity.ts,WebGPUPointCloudPickAndStyle.ts,${H.pc}`,
    PointCloudPipelineEntry: OWN,
    PointCloudCache: `WebGPUPointCloudLodAndVelocity.ts,WebGPUPointCloudPickAndStyle.ts,${H.pc}`,
  },
  WebGPUPointCloudShaders: {
    POINT_CLOUD_PICK_WGSL: "WebGPUPointCloudPickAndStyle.ts",
    POINT_CLOUD_WGSL:
      "WebGPUPointCloudEDLReplay.ts,WebGPUPointCloudPipelinesAndBuffers.ts",
    POINT_CLOUD_LOD_WGSL: "WebGPUPointCloudLodAndVelocity.ts",
    getPointCloudShaderModuleCache:
      "WebGPUPointCloudLodAndVelocity.ts,WebGPUPointCloudPickAndStyle.ts,WebGPUPointCloudPipelinesAndBuffers.ts",
    preprocessPointCloudWGSL: "WebGPUPointCloudPipelinesAndBuffers.ts",
  },
};

const readings = {};
for (const [stem, expected] of Object.entries(EXPECTED)) {
  const names = {};
  for (const [name, value] of Object.entries(expected)) {
    names[name] = { row: () => readExport(stem, name), tree: value };
  }
  readings[stem] = { module: exportTable(stem), names };
}

registerExportCompleteness({
  test,
  readings,
  variants: [
    { key: "tree", shown: "in the working tree", fixture: () => null },
  ],
  readingTitle: (moduleName, name) =>
    `${moduleName}.${name} is read where the split put it`,
});
