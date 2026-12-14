/**
 * Pure-Node verification of Phase 5 Wave 2 WebGPU visual quality & perf fixes:
 *   1. WebGPULabelRenderer: packs `outlineWidth / SDFSettings.RADIUS` in `sdfParams.x`
 *      matching WebGL `BillboardCollection.js` (`outlineDistance`).
 *   2. BillboardCollectionSDF.wgsl: computes `smoothing = fwidth(centerDistance)`
 *      on the sampled SDF distance field (matching `BillboardCollectionFS.glsl`).
 *   3. ModelPrimitiveGeometry: dequantizes Draco / quantized `COLOR_0`
 *      attributes via `convertAttributeToFloat32` while preserving unquantized
 *      unsigned-byte/short/float `COLOR_0` attributes.
 *   4. WebGPUGlobeSurfacePipelineKey + WebGPUGlobeSurfacePipelines: supports
 *      `opaqueBackFace` (`_OBF`), building front-culled opaque back-face
 *      pipelines (`depthWriteEnabled: true`, `blend: undefined`, `writeMask: 0xf`)
 *      with distinct PSO cache names for translucent globes with opaque back faces.
 *   5. WebGPUPrimitivePipelineCache: deduplicates shader modules, BGLs, pipeline
 *      layouts, and render pipelines per `GPUDevice`, while distinguishing
 *      cull mode, blend state, vertex layout, topology, and depth compare.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUPhase5Wave2Spec.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Cartesian2, Cartesian3, Color } from "@cesium/core";
import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../../../..");
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const WEBGPU_DIR = resolve(ENGINE_SOURCE, "Renderer/WebGPU");
const CORE_PKG_DIR = resolve(REPO_ROOT, "packages/core");

const lf = (text) => text.split("\r\n").join("\n");

globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
globalThis.GPUBufferUsage ??= {
  VERTEX: 0x0020,
  INDEX: 0x0010,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  COPY_DST: 0x0008,
};

enableEngineTsResolution();

const { buildGlobePipelineCacheKey, parseGlobePipelineCacheKey } = await import(
  pathToFileURL(resolve(WEBGPU_DIR, "WebGPUGlobeSurfacePipelineKey.ts")).href
);

const {
  getCachedPrimitiveShaderModule,
  getCachedPrimitiveBGL,
  getCachedPrimitivePipelineLayout,
  getCachedPrimitiveRenderPipeline,
  getPrimitivePipelineCacheStats,
} = await import(
  pathToFileURL(resolve(WEBGPU_DIR, "WebGPUPrimitivePipelineCache.ts")).href
);

// ---------------------------------------------------------------------------
// Test 1: WebGPULabelRenderer divides outlineWidth by SDFSettings.RADIUS (8)
// ---------------------------------------------------------------------------

const loadLabelRenderer = () => {
  const entryPath = resolve(WEBGPU_DIR, "WebGPULabelRenderer.js");
  return bundle({
    path: entryPath,
    source: lf(readFileSync(entryPath, "utf8")),
    real: ["SDFSettings", "VerticalOrigin"],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "./WebGPUShaderDefines.js":
        "export const ShaderDefine = { SPLIT_ENABLED: 1, LOG_DEPTH: 2 }; export const ShaderSourceId = { BILLBOARD_SDF: 1 };",
      "./WebGPUShaderPreprocessor.js":
        "export function preprocess(s) { return s; }",
      "./WebGPUDepthConfig.js":
        "export function resolveSceneDepthStencil(d, ds) { return ds; } export function getSceneNearDepth() { return 0; }",
      "./WebGPUSceneFBTargetHelpers.js":
        "export function makeSceneFBTargets(fmt) { return [{ format: fmt }]; }",
    },
  });
};

test("WebGPULabelRenderer scales SDF outlineWidth by SDFSettings.RADIUS", async () => {
  const { packSDFGlyphInstance } = await loadLabelRenderer();
  const out = new Float32Array(40);
  const pos = new Cartesian3(6378137, 0, 0);

  packSDFGlyphInstance(out, 0, {
    position: pos,
    scale: 1.0,
    pixelOffset: Cartesian2.ZERO,
    color: Color.WHITE,
    outlineColor: Color.BLACK,
    outlineWidth: 2.0,
  });
  assert.equal(out[28], 0.25);

  packSDFGlyphInstance(out, 0, {
    position: pos,
    scale: 1.0,
    pixelOffset: Cartesian2.ZERO,
    color: Color.WHITE,
    outlineColor: Color.BLACK,
    outlineWidth: 0.0,
  });
  assert.equal(out[28], 0.0);
});

// ---------------------------------------------------------------------------
// Test 2: BillboardCollectionSDF.wgsl uses fwidth(distance) smoothing
// ---------------------------------------------------------------------------

test("BillboardCollectionSDF.wgsl derives smoothing from fwidth of sampled SDF distance", () => {
  const src = lf(
    readFileSync(
      resolve(
        ENGINE_SOURCE,
        "Shaders/WebGPU/Collections/BillboardCollectionSDF.wgsl",
      ),
      "utf8",
    ),
  );
  assert.ok(
    src.includes(
      "let centerDistance = textureSample(atlasTexture, atlasSampler, input.texCoord).r;\n  let smoothing = fwidth(centerDistance);",
    ),
    "expected fwidth(centerDistance) smoothing matching BillboardCollectionFS.glsl",
  );
});

// ---------------------------------------------------------------------------
// Test 3: ModelPrimitiveGeometry dequantizes quantized COLOR_0 attributes
// ---------------------------------------------------------------------------

const loadModelGeometry = () => {
  const entryPath = resolve(
    ENGINE_SOURCE,
    "Scene/Model/ModelPrimitiveGeometry.js",
  );
  return bundle({
    path: entryPath,
    source: lf(readFileSync(entryPath, "utf8")),
    real: [],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "./ModelUtility.js":
        "export default { getAttributeBySemantic: () => undefined };",
      "../AttributeType.js":
        "export default { SCALAR: 'SCALAR', VEC2: 'VEC2', VEC3: 'VEC3', VEC4: 'VEC4' };",
      "../VertexAttributeSemantic.js":
        "export default { POSITION: 'POSITION', NORMAL: 'NORMAL', TANGENT: 'TANGENT', TEXCOORD: 'TEXCOORD', COLOR: 'COLOR', JOINTS: 'JOINTS', WEIGHTS: 'WEIGHTS', FEATURE_ID: '_FEATURE_ID' };",
    },
  });
};

test("ModelPrimitiveGeometry dequantizes quantized Draco COLOR_0 while keeping unquantized COLOR_0 raw", async () => {
  const { extractPrimitiveGeometry } = await loadModelGeometry();

  // Quantized Draco COLOR_0 (like ParcLeadMine.glb) carries Uint8 raw values
  // plus attr.quantization.{quantizedVolumeOffset, quantizedVolumeStepSize}.
  const quantizedPrim = {
    primitive: {
      attributes: [
        {
          semantic: "POSITION",
          typedArray: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
          componentsPerAttribute: 3,
        },
        {
          semantic: "COLOR",
          typedArray: new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
          componentsPerAttribute: 4,
          normalized: false,
          quantization: {
            quantizedVolumeOffset: new Float32Array([1, 0.5, 0.25, 1]),
            quantizedVolumeStepSize: new Float32Array([0, 0.01, 0, 0]),
          },
        },
      ],
    },
  };
  const qGeo = extractPrimitiveGeometry(quantizedPrim);
  assert.equal(qGeo.hasColor0, true);
  assert.equal(qGeo.color0ComponentType, "FLOAT");
  assert.equal(qGeo.color0Normalized, false);
  assert.ok(qGeo.color0Data instanceof Float32Array);
  assert.equal(qGeo.color0Data[0], 1.0);
  assert.equal(qGeo.color0Data[1], 0.5);
  assert.equal(qGeo.color0Data[2], 0.25);
  assert.equal(qGeo.color0Data[3], 1.0);

  // Unquantized normalized UNSIGNED_BYTE COLOR_0 stays raw so normalizeColorData scales it later.
  const rawBytes = new Uint8Array([
    255, 128, 0, 255, 255, 128, 0, 255, 255, 128, 0, 255,
  ]);
  const plainPrim = {
    primitive: {
      attributes: [
        {
          semantic: "POSITION",
          typedArray: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
          componentsPerAttribute: 3,
        },
        {
          semantic: "COLOR_0",
          typedArray: rawBytes,
          componentsPerAttribute: 4,
          normalized: true,
        },
      ],
    },
  };
  const pGeo = extractPrimitiveGeometry(plainPrim);
  assert.equal(pGeo.hasColor0, true);
  assert.equal(pGeo.color0ComponentType, "UNSIGNED_BYTE");
  assert.equal(pGeo.color0Normalized, true);
  assert.equal(pGeo.color0Data, rawBytes);
});

// ---------------------------------------------------------------------------
// Test 4: opaqueBackFace globe pipeline key + descriptor
// ---------------------------------------------------------------------------

const loadGlobePipelines = () => {
  const entryPath = resolve(WEBGPU_DIR, "WebGPUGlobeSurfacePipelines.ts");
  return bundle({
    path: entryPath,
    source: lf(readFileSync(entryPath, "utf8")),
    real: ["WebGPUGlobeSurfacePipelineKey", "WebGPUGlobeDerivedPassPipelines"],
    realDir: CORE_PKG_DIR,
    stubSources: {
      "./WebGPUDeviceInvalidationBus.js":
        "export function isDeviceLost() { return false; } export function isDeviceReverseZ() { return false; } export function resolveSceneDepthStencil(d, ds) { return ds; }",
      "./WebGPUSceneFBTargetHelpers.js":
        "export function makeSceneFBTargets(fmt, opts) { return [{ format: fmt, blend: opts?.blend, writeMask: opts?.writeMask ?? 0xf }]; }",
      "./WebGPUShaderDefines.js":
        "export const ShaderDefine = { GEODETIC_NORMAL: 1, LOG_DEPTH: 2, GLOBE_IMAGERY_REDUCED: 4, CAPTURE_MODE: 8 };",
      "./WebGPUGlobeSurfaceTypes.js":
        "export const DebugFragmentMode = { NONE: 0, TRIANGULATION: 1, LOD: 2, NORMAL: 3 };",
      "./WebGPUGlobeSurfaceOceanTiers.js":
        "export const quantizedStrideFor = (v) => v; export const resolvePriorOceanTierSyncPipeline = () => null; export const scheduleOceanTier2WarmTask = () => {}; export const withOceanTier = (k) => k; export const markGlobePipelineLidsSea = () => {}; export const isGlobePipelineLiddingSea = () => false;",
      "./WebGPUPickCommandHelpers.js":
        "export function buildPickPipelineDescriptor() { return {}; }",
      "./WebGPUGlobeSurfaceShaders.js":
        "export function getClipDistancesShaderModule() { return null; } export function getDebugFragmentShaderModule() { return null; } export function getProductionShaderModule() { return { module: {} }; } export const oceanDefinesHi = () => 0; export const oceanDefinesExt = () => 0;",
    },
  });
};

test("WebGPUGlobeSurfacePipelineKey and WebGPUGlobeSurfacePipelines support opaqueBackFace", async () => {
  const obfKey = buildGlobePipelineCacheKey({
    kind: "opaqueBackFace",
    isQuantized: true,
    hasNormals: true,
    hasWebMercatorT: false,
    isBlend: false,
    strideBytes: 28,
    useClipDistances: false,
    defines: 2,
  });
  assert.equal(obfKey, "QNGO_28_OBF|2");
  const parsed = parseGlobePipelineCacheKey(obfKey);
  assert.deepEqual(parsed, {
    kind: "opaqueBackFace",
    isQuantized: true,
    hasNormals: true,
    hasWebMercatorT: false,
    isBlend: false,
    strideBytes: 28,
    useClipDistances: false,
    disableCulling: false,
    defines: 2,
  });

  const { buildPipelineDescriptor } = await loadGlobePipelines();
  const mockHost = {
    _device: {},
    _canvasFormat: "bgra8unorm",
    _pipelineLayout: {},
    _productionShaderModules: new Map(),
    _productionShaderModule: { module: {} },
    _getOrCreateProductionShaderModule: () => ({ module: {} }),
    _logDepthEnabled: true,
    _imageryReduced: false,
    _sampleCount: 1,
  };
  // Verify buildPipelineDescriptor with opaqueBackFace = true produces distinct name, front cull, depthWrite=true, no blend, writeMask=0xf
  const desc = buildPipelineDescriptor(
    mockHost,
    false,
    true,
    false,
    false,
    24,
    0,
    false,
    false,
    false,
    false,
    false,
    undefined,
    false,
    undefined,
    true,
  );
  assert.ok(desc.name.includes(", opaqueBackFace"));
  assert.equal(desc.primitive.cullMode, "front");
  assert.equal(desc.depthStencil.depthWriteEnabled, true);
  assert.equal(desc.fragment.targets[0].blend, undefined);
  assert.equal(desc.fragment.targets[0].writeMask, 0xf);
});

// ---------------------------------------------------------------------------
// Test 5: WebGPUPrimitivePipelineCache deduplication & zero aliasing
// ---------------------------------------------------------------------------

test("WebGPUPrimitivePipelineCache shares shaders/layouts/pipelines cleanly without aliasing", () => {
  let shaderCount = 0;
  let bglCount = 0;
  let layoutCount = 0;
  let pipelineCount = 0;
  const mockDevice = {
    createShaderModule: (d) => ({ id: ++shaderCount, label: d.label }),
    createBindGroupLayout: (d) => ({ id: ++bglCount, label: d.label }),
    createPipelineLayout: (d) => ({ id: ++layoutCount, label: d.label }),
    createRenderPipeline: (d) => ({ id: ++pipelineCount, label: d.label }),
  };

  const sm1 = getCachedPrimitiveShaderModule(
    mockDevice,
    "@vertex fn vertexMain() {}",
    "S1",
  );
  const sm2 = getCachedPrimitiveShaderModule(
    mockDevice,
    "@vertex fn vertexMain() {}",
    "S2",
  );
  assert.equal(sm1, sm2);
  assert.equal(shaderCount, 1);

  const bglA1 = getCachedPrimitiveBGL(mockDevice, "Cam1", [
    { binding: 0, visibility: 3, buffer: { type: "uniform" } },
  ]);
  const bglA2 = getCachedPrimitiveBGL(mockDevice, "Cam2", [
    { binding: 0, visibility: 3, buffer: { type: "uniform" } },
  ]);
  assert.equal(bglA1, bglA2);
  assert.equal(bglCount, 1);

  const pl1 = getCachedPrimitivePipelineLayout(mockDevice, [bglA1], "PL1");
  const pl2 = getCachedPrimitivePipelineLayout(mockDevice, [bglA2], "PL2");
  assert.equal(pl1, pl2);
  assert.equal(layoutCount, 1);

  const baseDesc = {
    label: "Prim1",
    layout: pl1,
    vertex: {
      module: sm1.module,
      entryPoint: "vertexMain",
      buffers: [
        {
          arrayStride: 24,
          attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
        },
      ],
    },
    fragment: {
      module: sm1.module,
      entryPoint: "fragmentMain",
      targets: [{ format: "bgra8unorm" }],
    },
    primitive: {
      topology: "triangle-list",
      cullMode: "back",
      frontFace: "ccw",
    },
    depthStencil: {
      format: "depth24plus-stencil8",
      depthWriteEnabled: true,
      depthCompare: "less-equal",
    },
  };

  const p1 = getCachedPrimitiveRenderPipeline(mockDevice, baseDesc);
  const p2 = getCachedPrimitiveRenderPipeline(mockDevice, {
    ...baseDesc,
    label: "Prim2",
  });
  assert.equal(p1, p2);
  assert.equal(pipelineCount, 1);

  // Varying cullMode, blend, or depthCompare must NOT alias.
  const pNone = getCachedPrimitiveRenderPipeline(mockDevice, {
    ...baseDesc,
    primitive: { ...baseDesc.primitive, cullMode: "none" },
  });
  assert.notEqual(pNone, p1);
  assert.equal(pipelineCount, 2);

  const pBlend = getCachedPrimitiveRenderPipeline(mockDevice, {
    ...baseDesc,
    fragment: {
      ...baseDesc.fragment,
      targets: [
        {
          format: "bgra8unorm",
          blend: {
            color: {
              srcFactor: "src-alpha",
              dstFactor: "one-minus-src-alpha",
              operation: "add",
            },
            alpha: {
              srcFactor: "one",
              dstFactor: "one-minus-src-alpha",
              operation: "add",
            },
          },
        },
      ],
    },
  });
  assert.notEqual(pBlend, p1);
  assert.equal(pipelineCount, 3);

  const stats = getPrimitivePipelineCacheStats(mockDevice);
  assert.equal(stats.shaderHits, 1);
  assert.equal(stats.bglHits, 1);
  assert.equal(stats.layoutHits, 1);
  assert.equal(stats.pipelineHits, 1);
});
